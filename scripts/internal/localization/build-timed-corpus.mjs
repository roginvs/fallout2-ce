// Retain English timing; lookup translated subtitle segments only. See scripts/AGENTS.md.
import fs from "node:fs/promises";
const dir = (process.argv[2] ?? ".").replace(/\/$/, "") + "/";
const source = JSON.parse(await fs.readFile(dir + "text-files.json", "utf8")),
    ref = JSON.parse(await fs.readFile(dir + "rpu-reference.json", "utf8"));
const decode = (b, language = "english") => {
    try {
        return new TextDecoder("utf-8", { fatal: true }).decode(b);
    } catch {
        return new TextDecoder(
            language === "russian" ? "windows-1251" : "windows-1252",
        ).decode(b);
    }
};
const parse = (b, language = "english") =>
    [...b.toString("latin1").matchAll(/^(\s*\d+:)([^\r\n]*)/gm)].map((m) => ({
        id: m[1].trim().slice(0, -1),
        text: decode(Buffer.from(m[2], "latin1"), language),
    }));
const key = (t) => t.trim().replace(/\s+/g, " "),
    dictionary = {};
for (const [p, b] of Object.entries(ref)) {
    if (!p.includes("/english/") || !p.match(/\.(txt|sve)$/i)) continue;
    const r = ref[p.replace("/english/", "/russian/")];
    if (!r) continue;
    const en = parse(Buffer.from(b, "base64")),
        ru = new Map(
            parse(Buffer.from(r, "base64"), "russian").map((r) => [
                r.id,
                r.text,
            ]),
        );
    for (const row of en) {
        if (ru.has(row.id)) dictionary[key(row.text)] = ru.get(row.id);
    }
}
const pending = {};
let count = 0;
for (const [p, b] of Object.entries(source)) {
    if (!/\/text\/english\/.+\.(txt|sve)$/i.test(p)) continue;
    for (const row of parse(Buffer.from(b, "base64"))) {
        if (!dictionary[key(row.text)] && /[a-z]/i.test(row.text)) {
            (pending[p] ??= []).push(row);
            count++;
        }
    }
}
await fs.writeFile(dir + "timed-dictionary.json", JSON.stringify(dictionary));
await fs.writeFile(dir + "pending-timed.json", JSON.stringify(pending));
console.log(
    "timed pending",
    count,
    Object.entries(pending).map(([p, rs]) => [p, rs.length]),
);
