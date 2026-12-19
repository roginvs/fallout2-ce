// Compile reviewed translations into a validated, text-only server bundle.
// Dataset inputs and next-release steps: scripts/AGENTS.md.
import fs from "node:fs/promises";
import { configuration } from "../../../os/web/config.mjs";
import redwell from "../games/redwell.mjs";
import path from "node:path";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import {
    translateMessages,
    translateTimedText,
    encodeWindows1251,
    decodeText,
    russianFont,
} from "../lib/fallout-text.mjs";
const work = path.resolve(process.argv[2] ?? "."),
    games = process.argv[3] ?? "/home/vasilii/fallout2-ce-website-games";
const read = async (n) =>
    JSON.parse(await fs.readFile(path.join(work, n), "utf8"));
const files = await read("text-files.json"),
    reference = await read("rpu-reference.json"),
    dictionary = await read("dictionary.json"),
    direct = await read("direct.json"),
    manual = await read("manual.json"),
    timed = await read("timed-dictionary.json");
const timedManual = {};
for (const file of ["agent_timed_base.json", "agent_timed_foc.json"])
    Object.assign(timedManual, await read(file));
const plain = await read("agent_plain.json");
const key = (text) =>
    text
        .trim()
        .replaceAll("\r", "")
        .replace(/[‘’\u0091\u0092]/g, "'")
        .replace(/[“”\u0093\u0094]/g, '"')
        .replace(/\u0085/g, "...")
        .replace(/[\u0096\u0097–—]/g, "-")
        .replace(/\s+/g, " ");
const hash = (b) => createHash("sha256").update(b).digest("hex");
const bundle = {
    ...(await read("source-index-info.json")),
    language: "russian",
    sourceRelease: configuration.games
        .find((game) => game.folder === redwell.folder)
        .name.slice((redwell.displayName + " ").length),
    files: [],
    fonts: [],
};
const failures = [];
const counts = { msg: 0, timed: 0, plain: 0, msgRows: 0 };
for (const [p, b64] of Object.entries(files)) {
    if (!/\/text\/english\/.+\.(msg|txt|sve)$/i.test(p)) continue;
    const bytes = Buffer.from(b64, "base64");
    let output;
    try {
        if (/\.msg$/i.test(p)) {
            output = translateMessages(bytes, (entry) => {
                counts.msgRows++;
                const special = p.startsWith("mods/foc/")
                    ? manual[p.split("/").pop()]?.[entry.id]
                    : undefined;
                const translated =
                    special ??
                    direct[p]?.[entry.id] ??
                    dictionary[key(entry.text)];
                if (translated !== undefined) return translated;
                if (!/[a-z]/i.test(entry.text)) return entry.text;
                throw new Error("Missing MSG " + entry.id + ": " + entry.text);
            });
            counts.msg++;
        } else if (/^\s*\d+:/m.test(bytes.toString("latin1"))) {
            output = translateTimedText(bytes, (entry) => {
                const translated =
                    timedManual[p]?.[entry.id] ??
                    timed[entry.text.trim().replace(/\s+/g, " ")];
                if (translated !== undefined) return translated;
                if (!/[a-z]/i.test(entry.text)) return entry.text;
                throw new Error(
                    "Missing timed segment " + entry.id + ": " + entry.text,
                );
            });
            counts.timed++;
        } else {
            const ru =
                reference["data/text/russian/" + p.split("/text/english/")[1]];
            const translated = ru
                ? decodeText(Buffer.from(ru, "base64"), "russian")
                : plain[p.split("/").pop()];
            if (translated === undefined) throw new Error("Missing plain text");
            output = encodeWindows1251(translated);
            counts.plain++;
        }
        for (const target of [p, p.replace("/english/", "/russian/")])
            bundle.files.push({
                source: p,
                path: target,
                sourceSha256: hash(bytes),
                content: output.toString("base64"),
            });
    } catch (error) {
        failures.push({ file: p, error: error.message });
    }
}
const fontGame = "FalloutNevadaFoxx070925",
    fontDir = path.join(games, fontGame, "master.dat");
for (const name of (await fs.readdir(fontDir)).filter((n) =>
    /^font[0-5]\.(aaf|fon)\.gz$/i.test(n),
)) {
    const raw = gunzipSync(await fs.readFile(path.join(fontDir, name)));
    const rel = "data/text/russian/" + name.toLowerCase().replace(/\.gz$/, "");
    russianFont(raw, path.extname(rel).slice(1)); // fail early if Cyrillic bank is incomplete
    bundle.fonts.push({
        source: fontGame + "/master.dat/" + name,
        path: rel,
        sha256: hash(raw),
    });
}
await fs.writeFile(
    path.join(work, "compile-errors.json"),
    JSON.stringify(failures, null, 2),
);
if (failures.length)
    throw new Error(
        `${failures.length} text files failed. See ${path.join(work, "compile-errors.json")}`,
    );
bundle.report = {
    ...counts,
    corpus: "BGforgeNet/Fallout2_Restoration_Project",
    corpusTag: "v2.4.33",
    corpusCommit: "91cc8126264ad12473b400ed7c1eebf51c5b0288",
    fontSourceGame: fontGame,
    manualFiles: Object.keys(manual).length,
};
await fs.writeFile(
    path.join(work, "translation-bundle.json"),
    JSON.stringify(bundle),
);
console.log(
    JSON.stringify({
        files: bundle.files.length,
        fonts: bundle.fonts.length,
        ...bundle.report,
    }),
);
