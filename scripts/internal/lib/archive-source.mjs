import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import yauzl from "yauzl";

// The DAT reader consumes this interface, not a mandatory fully extracted tree.
// A remote range-backed source can implement size/read/stream later (see plan).
export class FileSource {
    constructor(file, size) {
        this.file = file;
        this.size = size;
    }
    static async open(file) {
        const st = await fs.lstat(file);
        if (!st.isFile() || st.isSymbolicLink())
            throw new Error(`Not a regular archive: ${file}`);
        return new FileSource(file, st.size);
    }
    check(offset, length) {
        if (
            !Number.isSafeInteger(offset) ||
            !Number.isSafeInteger(length) ||
            offset < 0 ||
            length < 0 ||
            offset + length > this.size
        ) {
            throw new Error("Archive range out of bounds");
        }
    }
    async read(offset, length) {
        this.check(offset, length);
        const fd = await fs.open(this.file, "r");
        try {
            const out = Buffer.alloc(length);
            let done = 0;
            while (done < length) {
                const { bytesRead } = await fd.read(
                    out,
                    done,
                    length - done,
                    offset + done,
                );
                if (!bytesRead) throw new Error("Truncated archive");
                done += bytesRead;
            }
            return out;
        } finally {
            await fd.close();
        }
    }
    stream(offset, length) {
        this.check(offset, length);
        return length
            ? createReadStream(this.file, {
                  start: offset,
                  end: offset + length - 1,
              })
            : Readable.from([]);
    }
}

export async function openZip(file) {
    const zip = await new Promise((resolve, reject) => {
        yauzl.open(
            file,
            { lazyEntries: true, autoClose: false, validateEntrySizes: true },
            (err, result) => (err ? reject(err) : resolve(result)),
        );
    });
    let pending = null;
    let ended = false;
    let failure = null;
    zip.on("entry", (entry) => {
        const p = pending;
        pending = null;
        p?.resolve(entry);
    });
    zip.on("end", () => {
        ended = true;
        const p = pending;
        pending = null;
        p?.resolve(null);
    });
    zip.on("error", (err) => {
        failure = err;
        const p = pending;
        pending = null;
        p?.reject(err);
    });
    return {
        async next() {
            if (failure) throw failure;
            if (ended) return null;
            return new Promise((resolve, reject) => {
                pending = { resolve, reject };
                zip.readEntry();
            });
        },
        stream(entry) {
            return new Promise((resolve, reject) => {
                zip.openReadStream(entry, (err, stream) =>
                    err ? reject(err) : resolve(stream),
                );
            });
        },
        close() {
            zip.close();
        },
    };
}
