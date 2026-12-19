import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32 } from "node:zlib";

export async function checkFree(root, reserve, required = 0) {
    const st = await fs.statfs(root, { bigint: true });
    const available = st.bavail * st.bsize;
    if (available < BigInt(reserve + required))
        throw new Error(`Not enough free disk space: ${available} bytes`);
    return Number(available);
}

export function meter(expected = {}) {
    const hash = createHash("sha256");
    let size = 0,
        crc = 0,
        nextProgress = 64 * 1024 ** 2;
    const stream = new Transform({
        transform(chunk, _encoding, callback) {
            size += chunk.length;
            if (size > (expected.size ?? expected.limit ?? Infinity)) {
                callback(
                    new Error("Unpacked stream exceeds expected size/limit"),
                );
                return;
            }
            if (expected.onProgress && size >= nextProgress) {
                expected.onProgress(size);
                nextProgress = size + 64 * 1024 ** 2;
            }
            crc = crc32(chunk, crc);
            hash.update(chunk);
            callback(null, chunk);
        },
        flush(callback) {
            if (expected.size !== undefined && size !== expected.size)
                callback(new Error("Unpacked size mismatch"));
            else if (expected.crc !== undefined && crc !== expected.crc)
                callback(new Error("CRC32 mismatch"));
            else callback();
        },
    });
    return {
        stream,
        result: () => ({ size, crc, sha256: hash.digest("hex") }),
    };
}

export function diskGuard(root, reserve) {
    let written = 0;
    return new Transform({
        transform(chunk, _encoding, callback) {
            written += chunk.length;
            if (written < 8 * 1024 ** 2) {
                callback(null, chunk);
                return;
            }
            written = 0;
            checkFree(root, reserve).then(
                () => callback(null, chunk),
                callback,
            );
        },
    });
}

export async function hashStream(input, expected = {}, options = {}) {
    const measured = meter(expected);
    await pipeline(
        input,
        measured.stream,
        new Writable({
            write(_c, _e, cb) {
                cb();
            },
        }),
        options,
    );
    return measured.result();
}

export async function copyStream(
    input,
    file,
    expected,
    root,
    profile,
    options = {},
) {
    const measured = meter(expected);
    const fd = await fs.open(file, "wx", 0o600);
    try {
        await pipeline(
            input,
            measured.stream,
            diskGuard(root, profile.minFreeBytes),
            fd.createWriteStream(),
            options,
        );
        return measured.result();
    } catch (e) {
        await fs.rm(file, { force: true });
        throw e;
    } finally {
        await fd.close();
    }
}

export function inode(st) {
    return `${st.dev}:${st.ino}`;
}
export function signature(st) {
    return `${inode(st)}:${st.size}:${st.mtimeNs}:${st.mode}:${st.uid}:${st.gid}`;
}
export function allocated(st) {
    return Number(st.blocks) * 512;
}
