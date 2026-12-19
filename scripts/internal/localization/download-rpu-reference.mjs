// Pinned RPU 2.4.33 text reference. See scripts/AGENTS.md.
import path from "node:path";
const workDir = path.resolve(process.argv[2] ?? ".");
import fs from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { openZip } from "../lib/archive-source.mjs";
const file = path.join(workDir, "rpu-v2.4.33.zip");
const response = await fetch(
    "https://codeload.github.com/BGforgeNet/Fallout2_Restoration_Project/zip/91cc8126264ad12473b400ed7c1eebf51c5b0288",
    { signal: AbortSignal.timeout(600000) },
);
if (!response.ok) throw Error("HTTP " + response.status);
await pipeline(
    Readable.fromWeb(response.body),
    createWriteStream(file, { flags: "wx" }),
);
const zip = await openZip(file);
const files = {};
let e;
while ((e = await zip.next())) {
    const match = /^[^/]+\/(data\/text\/(?:english|russian)\/[^\n]+)$/.exec(
        e.fileName,
    );
    if (!match || e.fileName.endsWith("/")) continue;
    if (e.uncompressedSize > 2 * 1024 ** 2) throw Error("Large text");
    const chunks = [];
    for await (const c of await zip.stream(e)) chunks.push(c);
    files[match[1]] = Buffer.concat(chunks).toString("base64");
}
zip.close();
await fs.writeFile(
    path.join(workDir, "rpu-reference.json"),
    JSON.stringify(files),
);
await fs.rm(file);
console.log("Reference text files: " + Object.keys(files).length);
