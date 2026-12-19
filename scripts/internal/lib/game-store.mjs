import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { createGzip, createGunzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import { makeDirectories } from "./archive-paths.mjs";
import {
    allocated,
    inode,
    signature,
    meter,
    diskGuard,
    hashStream,
    checkFree,
} from "./update-streams.mjs";

const joinBytes = (root, name) =>
    Buffer.concat([Buffer.from(root), Buffer.from("/"), Buffer.from(name)]);
const isTmp = (name) => Buffer.from(name).equals(Buffer.from("_tmp"));

async function* walk(root, readable = true) {
    const entries = await fs.readdir(root, {
        withFileTypes: true,
        encoding: "buffer",
    });
    entries.sort((a, b) => Buffer.compare(a.name, b.name));
    for (const entry of entries) {
        const file = joinBytes(root, entry.name);
        const st = await fs.lstat(file, { bigint: true });
        const access =
            readable &&
            (Number(st.mode) & (st.isDirectory() ? 5 : 4)) ===
                (st.isDirectory() ? 5 : 4);
        yield { file, st, readable: access };
        if (st.isDirectory() && !isTmp(entry.name)) yield* walk(file, access);
    }
}

// Metadata baseline excludes link count/ctime/atime: creating a hardlink changes
// those fields, but never changes the source inode's data, mode, owner or mtime.
export async function neighborSnapshot(games, target) {
    const hash = createHash("sha256");
    let files = 0;
    for (const name of (await fs.readdir(games, { encoding: "buffer" })).sort(
        Buffer.compare,
    )) {
        if (name.equals(Buffer.from(target))) continue;
        const root = joinBytes(games, name);
        const st = await fs.lstat(root, { bigint: true });
        hash.update(root).update(`\0${signature(st)}\n`);
        if (!st.isDirectory()) continue;
        for await (const item of walk(root)) {
            hash.update(item.file).update(`\0${signature(item.st)}\n`);
            files++;
        }
    }
    return { sha256: hash.digest("hex"), files };
}

export class GameStore {
    constructor({ root, stage, work, profile, signal, log = console.error }) {
        Object.assign(this, { root, stage, work, profile, signal, log });
        this.candidates = new Map();
        this.seen = new Set();
        this.hashes = new Map();
        this.invalidCandidates = new Set();
        this.reusedExisting = new Set();
        this.records = [];
        this.verifyRecords = [];
        this.stats = {
            files: 0,
            unpackedBytes: 0,
            newUniqueFiles: 0,
            newCompressedBytes: 0,
            newAllocatedBytes: 0,
            reusedFiles: 0,
            reusedCompressedBytes: 0,
            avoidedAllocatedBytes: 0,
            distinctExistingReusedBytes: 0,
            existingReusedFiles: 0,
            candidateFiles: 0,
            candidateInodes: 0,
            candidatesHashed: 0,
        };
    }
    key(crc, size) {
        return `${crc}:${size >>> 0}`;
    }
    register(candidate) {
        const key = this.key(candidate.crc, candidate.size);
        const group = this.candidates.get(key) ?? [];
        group.push(candidate);
        this.candidates.set(key, group);
    }
    async scan(games) {
        const device = (await fs.stat(this.root, { bigint: true })).dev;
        for (const name of (
            await fs.readdir(games, { encoding: "buffer" })
        ).sort(Buffer.compare)) {
            const base = joinBytes(games, name);
            const st = await fs.lstat(base);
            if (!st.isDirectory() || st.isSymbolicLink()) continue;
            for await (const item of walk(base)) {
                if (
                    !item.st.isFile() ||
                    !item.readable ||
                    item.st.dev !== device ||
                    !item.file.subarray(-3).equals(Buffer.from(".gz"))
                )
                    continue;
                this.stats.candidateFiles++;
                const id = inode(item.st);
                if (this.seen.has(id)) continue;
                this.seen.add(id);
                if (item.st.size < 18n) continue;
                const fd = await fs.open(item.file, "r");
                let header, footer;
                try {
                    header = Buffer.alloc(2);
                    footer = Buffer.alloc(8);
                    await fd.read(header, 0, 2, 0);
                    await fd.read(footer, 0, 8, Number(item.st.size) - 8);
                } finally {
                    await fd.close();
                }
                if (header[0] !== 0x1f || header[1] !== 0x8b) continue;
                this.register({
                    file: item.file,
                    st: item.st,
                    crc: footer.readUInt32LE(0),
                    size: footer.readUInt32LE(4),
                    existing: true,
                });
                this.stats.candidateInodes++;
                if (this.stats.candidateInodes % 5000 === 0)
                    this.log(
                        `Indexed ${this.stats.candidateInodes} unique gzip inodes`,
                    );
            }
        }
        this.log(
            `Candidates: ${this.stats.candidateFiles} paths, ${this.stats.candidateInodes} distinct inodes`,
        );
    }
    async candidateHash(candidate, size) {
        const now = await fs.lstat(candidate.file, { bigint: true });
        if (!now.isFile() || signature(now) !== signature(candidate.st))
            throw new Error("Candidate changed during run");
        const id = inode(now);
        if (this.invalidCandidates.has(id)) return null;
        if (!this.hashes.has(id)) {
            this.stats.candidatesHashed++;
            const input = createReadStream(candidate.file);
            const gunzip = createGunzip();
            // Forward errors and abort in both directions, including bad gzip CRC.
            const promise = hashStream(
                gunzip,
                { limit: this.profile.maxUnpackedBytes },
                { signal: this.signal },
            );
            const pumping = pipeline(input, gunzip, { signal: this.signal });
            let results;
            try {
                results = await Promise.all([promise, pumping]);
            } catch (e) {
                this.invalidCandidates.add(id);
                throw e;
            }
            const after = await fs.lstat(candidate.file, { bigint: true });
            if (signature(after) !== signature(candidate.st))
                throw new Error("Candidate changed while hashing");
            this.hashes.set(id, results[0]);
        }
        const value = this.hashes.get(id);
        return value.size === size ? value : null;
    }
    async add(rel, input, expected, { index = false } = {}) {
        this.signal?.throwIfAborted();
        if (
            !Number.isSafeInteger(expected.size) ||
            expected.size < 0 ||
            this.stats.unpackedBytes + expected.size >
                this.profile.maxUnpackedBytes ||
            this.stats.files >= this.profile.maxEntries
        )
            throw new Error("Game unpacked size/entry limit exceeded");
        await checkFree(this.root, this.profile.minFreeBytes);
        const final = path.join(this.stage, rel + ".gz");
        await makeDirectories(
            this.stage,
            path.posix.dirname(rel) === "." ? "" : path.posix.dirname(rel),
        );
        const temporary = path.join(this.work, "current.gz.part");
        const measured = meter(expected);
        const fd = await fs.open(temporary, "wx", 0o644);
        try {
            await fd.chmod(0o644);
            await pipeline(
                input,
                measured.stream,
                createGzip({ level: 9 }),
                diskGuard(this.root, this.profile.minFreeBytes),
                fd.createWriteStream(),
                { signal: this.signal },
            );
        } finally {
            await fd.close();
        }
        const value = measured.result();
        let match = null;
        for (const candidate of this.candidates.get(
            this.key(value.crc, value.size),
        ) ?? []) {
            if (candidate.noLink) continue;
            try {
                const hash = await this.candidateHash(candidate, value.size);
                if (hash?.sha256 === value.sha256) {
                    try {
                        await fs.link(candidate.file, final);
                    } catch (e) {
                        if (
                            ![
                                "EPERM",
                                "EACCES",
                                "EXDEV",
                                "EMLINK",
                                "ENOENT",
                            ].includes(e.code)
                        )
                            throw e;
                        candidate.noLink = true;
                        this.log(
                            `Cannot hardlink candidate ${candidate.file}: ${e.code}; trying another or keeping independent gzip`,
                        );
                        continue;
                    }
                    match = candidate;
                    break;
                }
            } catch (e) {
                this.signal?.throwIfAborted();
                this.log(
                    `Skipping unreadable/changed candidate ${candidate.file}: ${e.message}`,
                );
            }
        }
        if (match) {
            // Never open, truncate, chmod or chown this newly linked inode.
            await fs.rm(temporary);
            this.stats.reusedFiles++;
            this.stats.reusedCompressedBytes += Number(match.st.size);
            this.stats.avoidedAllocatedBytes += allocated(match.st);
            if (match.existing) {
                this.stats.existingReusedFiles++;
                const id = inode(match.st);
                if (!this.reusedExisting.has(id)) {
                    this.reusedExisting.add(id);
                    this.stats.distinctExistingReusedBytes += allocated(
                        match.st,
                    );
                }
            }
        } else {
            await fs.rename(temporary, final);
            const st = await fs.lstat(final, { bigint: true });
            this.register({ file: final, st, ...value, existing: false });
            this.stats.newUniqueFiles++;
            this.stats.newCompressedBytes += Number(st.size);
            this.stats.newAllocatedBytes += allocated(st);
        }
        this.stats.files++;
        this.stats.unpackedBytes += value.size;
        this.verifyRecords.push({ rel, ...value });
        if (!index) this.records.push({ rel, ...value });
        if (this.stats.files % 1000 === 0)
            this.log(
                `Prepared ${this.stats.files} files: ${this.stats.newUniqueFiles} new, ${this.stats.reusedFiles} reused`,
            );
        return value;
    }
    async verify() {
        const seen = new Set();
        for (const record of this.verifyRecords) {
            const file = path.join(this.stage, record.rel + ".gz");
            const st = await fs.lstat(file, { bigint: true });
            const id = inode(st);
            if (seen.has(id)) continue;
            seen.add(id);
            const value = await this.candidateHash({ file, st }, record.size);
            if (value?.sha256 !== record.sha256)
                throw new Error(
                    `Final gzip verification failed: ${record.rel}`,
                );
        }
    }
}

export async function treeUsage(root) {
    const seen = new Set();
    let bytes = 0,
        inodes = 0;
    const add = (st) => {
        const id = inode(st);
        if (!seen.has(id)) {
            seen.add(id);
            bytes += allocated(st);
            inodes++;
        }
    };
    add(await fs.lstat(root, { bigint: true }));
    for await (const { st } of walk(root)) add(st);
    return { allocatedBytes: bytes, inodes };
}
