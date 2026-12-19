import fs from "node:fs/promises";
import path from "node:path";

// Archive names are data, never shell arguments or trusted filesystem paths.
export function relativePath(name, { reserved = true } = {}) {
    if (typeof name !== "string" || /[\x00-\x1f\x7f]/u.test(name)) {
        throw new Error("Invalid control character in archive path");
    }
    const normalized = name.replaceAll("\\", "/").replace(/\/+$/, "");
    if (
        !normalized ||
        normalized.startsWith("/") ||
        /^[a-z]:/i.test(normalized)
    ) {
        throw new Error(`Not a relative archive path: ${JSON.stringify(name)}`);
    }
    const parts = normalized.split("/");
    if (parts.some((p) => !p || p === "." || p === "..")) {
        throw new Error(`Unsafe archive path: ${JSON.stringify(name)}`);
    }
    if (
        reserved &&
        (parts[0].toLowerCase() === "_tmp" ||
            (parts.length === 1 && /^index\.txt(?:\.gz)?$/i.test(parts[0])))
    ) {
        throw new Error(`Reserved archive path: ${normalized}`);
    }
    return parts.join("/");
}

export class Paths {
    entries = new Map();

    register(name, directory = false) {
        const rel = relativePath(name);
        const parts = rel.split("/");
        for (let i = 1; i <= parts.length; i++) {
            const current = parts.slice(0, i).join("/");
            const isDir = i < parts.length || directory;
            const key = current.toLowerCase();
            const old = this.entries.get(key);
            if (old && (old.name !== current || !old.directory || !isDir)) {
                throw new Error(`Duplicate/colliding path: ${rel}`);
            }
            this.entries.set(key, { name: current, directory: isDir });
        }
        return rel;
    }
}

export async function assertDirectory(dir) {
    const st = await fs.lstat(dir);
    if (!st.isDirectory() || st.isSymbolicLink())
        throw new Error(`Not a safe directory: ${dir}`);
    if ((await fs.realpath(dir)) !== path.resolve(dir))
        throw new Error(`Symlink in directory path: ${dir}`);
    return st;
}

export async function makeDirectories(root, rel = "") {
    await assertDirectory(root);
    let current = root;
    for (const part of rel
        ? relativePath(rel, { reserved: false }).split("/")
        : []) {
        current = path.join(current, part);
        try {
            await fs.mkdir(current, { mode: 0o755 });
        } catch (e) {
            if (e.code !== "EEXIST") throw e;
        }
        const st = await fs.lstat(current);
        if (!st.isDirectory() || st.isSymbolicLink())
            throw new Error(`Unsafe parent: ${current}`);
    }
    return current;
}

const cp1251 = new Map(
    Array.from({ length: 256 }, (_, i) => [
        new TextDecoder("windows-1251").decode(Uint8Array.of(i)),
        i,
    ]),
);

export function encodeIndex(text) {
    const out = [];
    for (const char of text) {
        const byte = cp1251.get(char);
        if (byte === undefined || char === "\uFFFD")
            throw new Error(`Index path is not Windows-1251: ${char}`);
        out.push(byte);
    }
    return Buffer.from(out);
}

export function skippedFile(rel) {
    const parts = rel.toLowerCase().split("/");
    return (
        (parts[0] === "data" && parts[1] === "savegame") ||
        /\.(exe|dll|bat|cmd|com|msi|ps1|sh|apk|ipa)$/i.test(rel)
    );
}
