// Server entry point. Never executes game files. All writes stay in target/_tmp
// until publication. Status: scripts/README.md and docs/redwell-web-update-plan.md.
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import redwell from "../games/redwell.mjs";
import {
    assertDirectory,
    makeDirectories,
    Paths,
    relativePath,
    skippedFile,
    encodeIndex,
} from "../lib/archive-paths.mjs";
import { FileSource, openZip } from "../lib/archive-source.mjs";
import { openDat } from "../lib/fallout-dat.mjs";
import { checkFree, copyStream } from "../lib/update-streams.mjs";
import { GameStore, neighborSnapshot, treeUsage } from "../lib/game-store.mjs";

export async function publish(stage, root, work) {
    const previous = path.join(work, "previous");
    await fs.mkdir(previous, { mode: 0o700 });
    const removed = [],
        installed = [];
    try {
        for (const name of (await fs.readdir(root)).filter(
            (n) => n !== "_tmp",
        )) {
            await fs.rename(path.join(root, name), path.join(previous, name));
            removed.push(name);
        }
        const names = (await fs.readdir(stage)).sort(
            (a, b) =>
                (a === "index.txt.gz") - (b === "index.txt.gz") ||
                a.localeCompare(b),
        );
        for (const name of names) {
            await fs.rename(path.join(stage, name), path.join(root, name));
            installed.push(name);
        }
    } catch (e) {
        try {
            for (const name of installed.reverse())
                await fs.rename(path.join(root, name), path.join(stage, name));
            for (const name of removed.reverse())
                await fs.rename(
                    path.join(previous, name),
                    path.join(root, name),
                );
        } catch (rollback) {
            e.keepWork = true;
            e.message += `; rollback failed: ${rollback.message}. Recover previous files from ${previous}`;
        }
        throw e;
    }
}

function zipPath(entry, profile) {
    if (entry.generalPurposeBitFlag & 1)
        throw new Error("Encrypted ZIP entry is not supported");
    const unixType = (entry.externalFileAttributes >>> 16) & 0xf000;
    const directory = entry.fileName.endsWith("/") || unixType === 0x4000;
    if (unixType && unixType !== 0x8000 && unixType !== 0x4000)
        throw new Error("ZIP links/special entries are forbidden");
    const full = relativePath(entry.fileName, { reserved: false });
    if (full === profile.archiveRoot && directory) return null;
    if (!full.startsWith(profile.archiveRoot + "/"))
        throw new Error(`Unexpected ZIP root: ${full}`);
    return {
        rel: relativePath(full.slice(profile.archiveRoot.length + 1)),
        directory,
    };
}

export async function prepareGame(
    request,
    { profile = redwell, signal, log = console.error } = {},
) {
    if (
        request.profile !== profile.id ||
        !/^[a-f0-9]{64}$/.test(request.sha256)
    )
        throw new Error("Invalid worker request");
    if (
        !Number.isSafeInteger(request.size) ||
        request.size > profile.maxDownloadBytes ||
        request.size <= 0
    )
        throw new Error("ZIP download size limit exceeded");
    const games = path.resolve(request.gamesDir);
    await assertDirectory(games);
    const root = path.join(games, profile.folder);
    await fs.mkdir(root, { mode: 0o755 }).catch((e) => {
        if (e.code !== "EEXIST") throw e;
    });
    await assertDirectory(root);
    const tmp = path.join(root, "_tmp");
    await fs.mkdir(tmp, { mode: 0o700 }).catch((e) => {
        if (e.code !== "EEXIST") throw e;
    });
    const privateSt = await assertDirectory(tmp);
    if ((privateSt.mode & 0o077) !== 0 || privateSt.uid !== process.getuid())
        throw new Error("_tmp must be private and owned by the updater");
    const work = path.join(tmp, "work-" + randomUUID());
    await fs.mkdir(work, { mode: 0o700 });
    const stage = path.join(work, "stage");
    await fs.mkdir(stage, { mode: 0o755 });
    let zip;
    try {
        const before = await neighborSnapshot(games, profile.folder);
        const store = new GameStore({
            root,
            work,
            stage,
            profile,
            signal,
            log,
        });
        await store.scan(games);
        await checkFree(root, profile.minFreeBytes, request.size);
        const archive = path.join(work, "release.zip");
        log(`Downloading ${request.size} bytes: ${request.url}`);
        const response = await fetch(request.url, {
            signal: AbortSignal.any([
                signal ?? new AbortController().signal,
                AbortSignal.timeout(30 * 60_000),
            ]),
        });
        if (!response.ok || !response.body)
            throw new Error(`ZIP download HTTP ${response.status}`);
        const downloaded = await copyStream(
            Readable.fromWeb(response.body),
            archive,
            {
                size: request.size,
                onProgress: (bytes) =>
                    log(
                        `Downloaded ${Math.round(bytes / 1024 ** 2)} / ${Math.round(request.size / 1024 ** 2)} MiB`,
                    ),
            },
            root,
            profile,
            { signal },
        );
        if (downloaded.sha256 !== request.sha256)
            throw new Error("Downloaded ZIP SHA-256 mismatch");
        log(`ZIP verified: ${downloaded.sha256}`);
        zip = await openZip(archive);
        const paths = new Paths();
        const zipNames = new Paths();
        let entries = 0,
            skipped = 0,
            datArchives = 0;
        const add = async (rel, input, expected) => {
            try {
                paths.register(rel);
                return await store.add(rel, input, expected);
            } catch (e) {
                input.destroy();
                throw e;
            }
        };
        let entry;
        while ((entry = await zip.next())) {
            signal?.throwIfAborted();
            if (++entries > profile.maxEntries)
                throw new Error("Archive entry limit exceeded");
            const item = zipPath(entry, profile);
            if (!item) continue;
            const { rel, directory } = item;
            zipNames.register(rel, directory);
            if (directory) {
                paths.register(rel, true);
                continue;
            }
            if (skippedFile(rel)) {
                skipped++;
                continue;
            }
            if (
                !Number.isSafeInteger(entry.uncompressedSize) ||
                entry.uncompressedSize > profile.maxUnpackedBytes
            )
                throw new Error("ZIP entry exceeds size limit");
            const expected = { size: entry.uncompressedSize, crc: entry.crc32 };
            const expandDat =
                /^(?:[^/]+\.dat|mods\/[^/]+\.dat)$/i.test(rel) &&
                entry.uncompressedSize >= profile.unpackDatThreshold;
            if (expandDat) {
                paths.register(rel, true);
                const datFile = path.join(work, "current.dat");
                await copyStream(
                    await zip.stream(entry),
                    datFile,
                    expected,
                    root,
                    profile,
                    { signal },
                );
                const dat = await openDat(
                    await FileSource.open(datFile),
                    profile,
                );
                log(`DAT ${rel}: ${dat.entries.length} entries`);
                datArchives++;
                for (const record of dat.entries) {
                    if (++entries > profile.maxEntries)
                        throw new Error("ZIP + DAT entry limit exceeded");
                    const inner = `${rel}/${record.name}`;
                    if (skippedFile(record.name)) {
                        skipped++;
                        continue;
                    }
                    await add(inner, dat.stream(record), { size: record.size });
                }
                await fs.rm(datFile);
            } else {
                await add(rel, await zip.stream(entry), expected);
            }
        }
        zip.close();
        zip = null;
        await fs.rm(archive);
        for (const dir of [
            "data/SAVEGAME",
            "data/MAPS",
            "data/proto/items",
            "data/proto/critters",
        ]) {
            const registered = paths.entries.get(dir.toLowerCase());
            const actual = registered?.name ?? dir;
            const marker = actual + "/.empty";
            if (!paths.entries.has(marker.toLowerCase()))
                await add(marker, Readable.from([]), { size: 0 });
        }
        // ZIP directories with no records must survive in the virtual filesystem.
        const populated = new Set();
        for (const { name } of paths.entries.values()) {
            const parts = name.split("/");
            for (let i = 1; i < parts.length; i++)
                populated.add(parts.slice(0, i).join("/"));
        }
        for (const { name, directory } of [...paths.entries.values()]) {
            if (
                !directory ||
                paths.entries.has((name + "/.empty").toLowerCase())
            )
                continue;
            const hasChild = populated.has(name);
            if (!hasChild && !skippedFile(name + "/.empty"))
                await add(name + "/.empty", Readable.from([]), { size: 0 });
        }
        const index = encodeIndex(
            store.records
                .sort((a, b) => a.rel.localeCompare(b.rel, "en"))
                .map((r) => `${r.size} ${r.sha256}  ./${r.rel}\n`)
                .join(""),
        );
        await store.add(
            "index.txt",
            Readable.from([index]),
            { size: index.length },
            { index: true },
        );
        log(
            "Checking final gzip hashes and neighbor metadata before publication",
        );
        await store.verify();
        const after = await neighborSnapshot(games, profile.folder);
        if (before.sha256 !== after.sha256)
            throw new Error(
                "Neighbor files changed during preparation; publication stopped",
            );
        const stageUsage = await treeUsage(stage);
        await publish(stage, root, work);
        await fs.rm(work, { recursive: true });
        const tooling = await treeUsage(tmp);
        const result = {
            status: "prepared",
            folder: profile.folder,
            sha256: request.sha256,
            ...store.stats,
            skippedFiles: skipped,
            datArchives,
            indexRecords: store.records.length,
            stageAllocatedBytes: stageUsage.allocatedBytes,
            directoryAllocatedBytes:
                stageUsage.allocatedBytes -
                store.stats.newAllocatedBytes -
                store.stats.distinctExistingReusedBytes,
            toolingAllocatedBytes: tooling.allocatedBytes,
            neighborFilesChecked: before.files,
            neighborsUnchanged: true,
        };
        log(
            `Prepared ${profile.folder}: ${store.stats.newUniqueFiles} new physical files, ${store.stats.reusedFiles} reused links`,
        );
        return result;
    } catch (e) {
        zip?.close();
        if (!e.keepWork) await fs.rm(work, { recursive: true, force: true });
        throw e;
    }
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
    const controller = new AbortController();
    for (const event of ["SIGTERM", "SIGINT", "SIGHUP"])
        process.once(event, () =>
            controller.abort(new Error(`Interrupted: ${event}`)),
        );
    try {
        let input = "";
        for await (const chunk of process.stdin) {
            input += chunk;
            if (input.length > 32_768) throw new Error("Request too long");
        }
        const result = await prepareGame(JSON.parse(input), {
            signal: controller.signal,
        });
        console.log(JSON.stringify(result));
    } catch (e) {
        console.error(e.stack);
        process.exitCode = 1;
    }
}
