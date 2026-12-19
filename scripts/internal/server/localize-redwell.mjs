// Build the Russian text-only edition. Workflow/corpus/glossary: scripts/AGENTS.md.
// Source game is read-only. Replacements always use fresh gzip inodes.
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import {
    assertDirectory,
    makeDirectories,
    relativePath,
    encodeIndex,
} from "../lib/archive-paths.mjs";
import {
    validateMessageTranslation,
    russianFont,
} from "../lib/fallout-text.mjs";
import { publish } from "./prepare-game.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sourceFolder = "FalloutRedwellDemo",
    targetFolder = "FalloutRedwellDemoRus";
const textPath = /\/text\/(?:english|russian)\/[^\0\r\n]+\.(?:msg|txt|sve)$/i;
const timedIds = (bytes) =>
    [...bytes.toString("latin1").matchAll(/^(\s*\d+:)/gm)].map((m) => m[1]);

export async function localizeRedwell(
    gamesDir,
    bundle,
    { log = console.error } = {},
) {
    await assertDirectory(gamesDir);
    const source = path.join(gamesDir, sourceFolder),
        target = path.join(gamesDir, targetFolder);
    await assertDirectory(source);
    await fs.mkdir(target, { mode: 0o755 }).catch((e) => {
        if (e.code !== "EEXIST") throw e;
    });
    await assertDirectory(target);
    const tmp = path.join(target, "_tmp");
    await fs.mkdir(tmp, { mode: 0o700 }).catch((e) => {
        if (e.code !== "EEXIST") throw e;
    });
    const st = await assertDirectory(tmp);
    if (st.uid !== process.getuid() || (st.mode & 0o077) !== 0)
        throw Error("Private _tmp required");
    const original = gunzipSync(
        await fs.readFile(path.join(source, "index.txt.gz")),
    );
    if (hash(original) !== bundle.sourceIndexSha256)
        throw Error(
            "English source index changed; re-export and translate current release",
        );
    const records = new Map();
    for (const line of new TextDecoder("windows-1251")
        .decode(original)
        .trimEnd()
        .split("\n")) {
        const m = /^(\d+) ([a-f0-9]{64})  \.\/(.*)$/.exec(line);
        if (!m) throw Error("Invalid source index");
        const rel = relativePath(m[3]);
        if (records.has(rel)) throw Error("Duplicate source index entry");
        records.set(rel, { size: +m[1], sha256: m[2] });
    }
    const sourceRecords = new Map(records);
    if (!Array.isArray(bundle.files) || bundle.files.length > 12000)
        throw Error("Invalid translation bundle");
    const declaredBytes = bundle.files.reduce(
        (n, f) => n + Math.ceil(((f.content?.length ?? 0) * 3) / 4),
        0,
    );
    if (declaredBytes > 64 * 1024 ** 2)
        throw Error("Translation bundle exceeds 64 MiB limit");
    const work = path.join(tmp, "localize-" + randomUUID());
    await fs.mkdir(work, { mode: 0o700 });
    const stage = path.join(work, "stage");
    await fs.mkdir(stage, { mode: 0o755 });
    const stats = {
        sourceFiles: records.size,
        translatedPaths: 0,
        fontFiles: 0,
        newUniqueGzip: 0,
        newAllocatedBytes: 0,
    };
    const content = new Map(),
        outputs = new Set();
    try {
        let count = 0;
        for (const [rel, record] of records) {
            await makeDirectories(
                stage,
                path.posix.dirname(rel) === "." ? "" : path.posix.dirname(rel),
            );
            const from = path.join(source, rel + ".gz");
            const st = await fs.lstat(from);
            if (!st.isFile() || st.isSymbolicLink() || (st.mode & 4) === 0)
                throw Error(
                    "Source gzip must be regular and public-readable: " + rel,
                );
            const dest = path.join(stage, rel + ".gz");
            await fs.link(from, dest);
            content.set(record.sha256 + ":" + record.size, from);
            if (++count % 10000 === 0)
                log(`Linked ${count}/${records.size} source files`);
        }
        const install = async (rel, bytes, existingGzip) => {
            relativePath(rel);
            const key = hash(bytes) + ":" + bytes.length;
            const dest = path.join(stage, rel + ".gz");
            await makeDirectories(stage, path.posix.dirname(rel));
            if (
                records.get(rel)?.sha256 === hash(bytes) &&
                records.get(rel)?.size === bytes.length
            )
                return;
            if (content.has(key)) {
                await fs.rm(dest, { force: true });
                await fs.link(content.get(key), dest);
            } else if (existingGzip) {
                await fs.rm(dest, { force: true });
                await fs.link(existingGzip, dest);
                content.set(key, existingGzip);
            } else {
                const fresh = path.join(work, "new-" + randomUUID() + ".gz");
                const fd = await fs.open(fresh, "wx", 0o644);
                try {
                    await fd.chmod(0o644);
                    await fd.writeFile(gzipSync(bytes, { level: 9 }));
                } finally {
                    await fd.close();
                }
                // Rename replaces only our name; never truncate/chmod a shared inode.
                await fs.rename(fresh, dest);
                const st = await fs.stat(dest);
                stats.newUniqueGzip++;
                stats.newAllocatedBytes += st.blocks * 512;
                content.set(key, dest);
            }
            records.set(rel, { size: bytes.length, sha256: hash(bytes) });
        };
        for (const entry of bundle.files) {
            const src = relativePath(entry.source),
                rel = relativePath(entry.path);
            if (!textPath.test(src) || !textPath.test(rel))
                throw Error("Only language text files may be translated");
            const permitted = new Set([
                src,
                src.replace(/\/english\//i, "/russian/"),
            ]);
            if (!permitted.has(rel) || outputs.has(rel))
                throw Error("Invalid/duplicate translation path: " + rel);
            outputs.add(rel);
            const baseline = sourceRecords.get(src);
            if (!baseline || entry.sourceSha256 !== baseline.sha256)
                throw Error("Translation source checksum mismatch: " + src);
            const before = gunzipSync(
                await fs.readFile(path.join(source, src + ".gz")),
            );
            if (hash(before) !== entry.sourceSha256)
                throw Error("English text changed: " + src);
            const after = Buffer.from(entry.content, "base64");
            if (after.length > 2 * 1024 ** 2)
                throw Error("Text file too large");
            if (/\.msg$/i.test(src)) validateMessageTranslation(before, after);
            if (
                /\.(?:sve|txt)$/i.test(src) &&
                timedIds(before).length &&
                JSON.stringify(timedIds(before)) !==
                    JSON.stringify(timedIds(after))
            )
                throw Error("Subtitle/slide frame numbers changed: " + src);
            await install(rel, after);
            stats.translatedPaths++;
        }
        for (const font of bundle.fonts ?? []) {
            const rel = relativePath(font.path),
                src = relativePath(font.source, { reserved: false });
            if (
                !/^data\/text\/russian\/font[0-9]\.(aaf|fon)$/i.test(rel) ||
                !/^([^/]+\/)+font[0-9]\.(aaf|fon)\.gz$/i.test(src)
            )
                throw Error("Invalid font path");
            const file = path.join(gamesDir, src);
            if (
                !(await fs.realpath(file)).startsWith(
                    path.resolve(gamesDir) + "/",
                )
            )
                throw Error("Font escapes game collection");
            const st = await fs.lstat(file);
            if (!st.isFile() || st.isSymbolicLink() || (st.mode & 4) === 0)
                throw Error("Font source must be a public regular gzip");
            const bytes = gunzipSync(await fs.readFile(file));
            if (hash(bytes) !== font.sha256) throw Error("Font source changed");
            const localized = russianFont(bytes, path.extname(rel).slice(1));
            await install(
                rel,
                localized,
                localized.equals(bytes) ? file : undefined,
            );
            stats.fontFiles++;
        }
        const index = encodeIndex(
            [...records]
                .sort(([a], [b]) => a.localeCompare(b, "en"))
                .map(([rel, r]) => `${r.size} ${r.sha256}  ./${rel}\n`)
                .join(""),
        );
        // Index is generated separately; source index itself is never linked/written.
        const indexFile = path.join(stage, "index.txt.gz");
        const fd = await fs.open(indexFile, "wx", 0o644);
        try {
            await fd.chmod(0o644);
            await fd.writeFile(gzipSync(index, { level: 9 }));
        } finally {
            await fd.close();
        }
        const indexSt = await fs.stat(indexFile);
        stats.newUniqueGzip++;
        stats.newAllocatedBytes += indexSt.blocks * 512;
        // Verify all changed paths; shared source data already has an audited index.
        for (const rel of [
            ...outputs,
            ...(bundle.fonts ?? []).map((f) => f.path),
        ]) {
            const bytes = gunzipSync(
                await fs.readFile(path.join(stage, rel + ".gz")),
            );
            const r = records.get(rel);
            if (bytes.length !== r.size || hash(bytes) !== r.sha256)
                throw Error("Localized file validation failed: " + rel);
        }
        if (
            hash(
                gunzipSync(
                    await fs.readFile(path.join(source, "index.txt.gz")),
                ),
            ) !== bundle.sourceIndexSha256
        )
            throw Error("English source changed during localization");
        await publish(stage, target, work);
        await fs.rm(work, { recursive: true });
        const result = {
            folder: targetFolder,
            filesVersion: hash(index),
            ...stats,
            indexRecords: records.size,
        };
        log(JSON.stringify(result));
        return result;
    } catch (e) {
        if (!e.keepWork) await fs.rm(work, { recursive: true, force: true });
        throw e;
    }
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
    try {
        const file = process.argv[2];
        if (!file)
            throw Error(
                "Usage: node localize-redwell.mjs TRANSLATION_BUNDLE.json [GAMES_DIR]",
            );
        const bundle = JSON.parse(await fs.readFile(file, "utf8"));
        console.log(
            JSON.stringify(
                await localizeRedwell(
                    process.argv[3] ?? "/var/www/html/game",
                    bundle,
                ),
            ),
        );
    } catch (e) {
        console.error(e.stack);
        process.exitCode = 1;
    }
}
