// Read-only export for localization. No game code is executed.
// Usage: node export-redwell-text.mjs [GAMES_DIR] > export.json
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
const games = process.argv[2] ?? "/var/www/html/game",
    root = path.join(games, "FalloutRedwellDemo");
const sha = (b) => createHash("sha256").update(b).digest("hex");
const index = gunzipSync(await fs.readFile(path.join(root, "index.txt.gz")));
const files = {};
for (const line of new TextDecoder("windows-1251")
    .decode(index)
    .trimEnd()
    .split("\n")) {
    const m = /^(\d+) ([a-f0-9]{64})  \.\/(.*)$/.exec(line);
    if (!m) throw Error("Invalid English index");
    const rel = m[3];
    if (!/\/text\/(?:english|russian)\/.+\.(msg|txt|sve)$/i.test(rel)) continue;
    if (rel.split("/").some((s) => s === ".." || s === "."))
        throw Error("Unsafe source path");
    const bytes = gunzipSync(await fs.readFile(path.join(root, rel + ".gz")));
    if (bytes.length !== +m[1] || sha(bytes) !== m[2])
        throw Error("English file changed: " + rel);
    files[rel] = bytes.toString("base64");
}
if (
    sha(gunzipSync(await fs.readFile(path.join(root, "index.txt.gz")))) !==
    sha(index)
)
    throw Error("English export changed during read");
console.log(JSON.stringify({ sourceIndexSha256: sha(index), files }));
