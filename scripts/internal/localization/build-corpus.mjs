// Build reusable reference matches and the remaining MSG translation list.
// Workflow and provenance: scripts/AGENTS.md. All dataset files stay in WORK_DIR.
import path from "node:path";
const workDir = path.resolve(process.argv[2] ?? ".");
import fs from "node:fs/promises";
export function decode(buffer, language = "english") {
    try {
        return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    } catch {
        return new TextDecoder(
            language === "russian" ? "windows-1251" : "windows-1252",
        ).decode(buffer);
    }
}
export function messages(buffer, language = "english") {
    return [
        ...buffer
            .toString("latin1")
            .matchAll(/\{(-?\d+)\}\s*\{([^}]*)\}\s*\{([^}]*)\}/g),
    ].map((m) => ({
        id: m[1],
        sound: m[2],
        text: decode(Buffer.from(m[3], "latin1"), language),
    }));
}
export const key = (text) =>
    text
        .trim()
        .replaceAll("\r", "")
        .replace(/[‘’\u0091\u0092]/g, "'")
        .replace(/[“”\u0093\u0094]/g, '"')
        .replace(/\u0085/g, "...")
        .replace(/[\u0096\u0097–—]/g, "-")
        .replace(/\s+/g, " ");
export const slots = (text) =>
    text.match(
        /%(?:\d+\$)?[-+#0]*(?:\d+|\*)?(?:\.(?:\d+|\*))?[hlLzjt]*[diuoxXfFeEgGaAcspn%](?![A-Za-z])|<(?:player|dude|npc|name)[^>]*>/g,
    ) ?? [];
const files = JSON.parse(
    await fs.readFile(`${workDir}/text-files.json`, "utf8"),
);
const ref = JSON.parse(
    await fs.readFile(`${workDir}/rpu-reference.json`, "utf8"),
);
const manual = JSON.parse(await fs.readFile(`${workDir}/manual.json`, "utf8"));
const dictionary = new Map();
let mismatch = 0;
const grouped = (rows) => {
    const out = new Map();
    for (const m of rows) {
        const a = out.get(m.id) ?? [];
        a.push(m.text);
        out.set(m.id, a);
    }
    return out;
};
for (const [p, b64] of Object.entries(ref)) {
    if (!p.includes("/english/") || !p.endsWith(".msg")) continue;
    const counterpart = ref[p.replace("/english/", "/russian/")];
    if (!counterpart) continue;
    const ru = grouped(messages(Buffer.from(counterpart, "base64"), "russian"));
    const en = grouped(messages(Buffer.from(b64, "base64")));
    for (const [id, values] of en) {
        const targets = ru.get(id);
        if (!targets || targets.length !== values.length) continue;
        for (let i = 0; i < values.length; i++) {
            const text = values[i],
                v = targets[i];
            if (JSON.stringify(slots(text)) !== JSON.stringify(slots(v))) {
                mismatch++;
                continue;
            }
            dictionary.set(key(text), v);
        }
    }
}
for (const [en, ru] of JSON.parse(
    await fs
        .readFile(`${workDir}/local-reference.json`, "utf8")
        .catch(() => "[]"),
)) {
    if (
        !dictionary.has(key(en)) &&
        JSON.stringify(slots(en)) === JSON.stringify(slots(ru))
    )
        dictionary.set(key(en), ru);
}
// Hand-written translations for Redwell take precedence and also seed reuse.
for (const [p, b64] of Object.entries(files)) {
    if (!p.startsWith("mods/foc/text/english/") || !p.endsWith(".msg"))
        continue;
    for (const m of messages(Buffer.from(b64, "base64"))) {
        const v = manual[p.split("/").pop()]?.[m.id];
        if (v !== undefined) {
            if (JSON.stringify(slots(m.text)) !== JSON.stringify(slots(v)))
                throw Error("Placeholder mismatch " + p + ":" + m.id);
            dictionary.set(key(m.text), v);
        }
    }
}
const namedRu = new Map();
for (const [p, b64] of Object.entries(ref)) {
    if (p.includes("/russian/") && p.endsWith(".msg"))
        namedRu.set(
            p.toLowerCase(),
            new Map(
                messages(Buffer.from(b64, "base64"), "russian").map((m) => [
                    m.id,
                    m.text,
                ]),
            ),
        );
}
const direct = {};
for (const [p, b64] of Object.entries(files)) {
    if (!p.includes("/text/english/") || !p.endsWith(".msg")) continue;
    const localRu = files[p.replace("/english/", "/russian/")];
    const ru = localRu
        ? new Map(
              messages(Buffer.from(localRu, "base64"), "russian").map((m) => [
                  m.id,
                  m.text,
              ]),
          )
        : namedRu.get(
              (
                  "data/text/russian/" + p.split("/text/english/")[1]
              ).toLowerCase(),
          );
    if (!ru || p.startsWith("mods/foc/")) continue;
    const parsed = messages(Buffer.from(b64, "base64"));
    const counts = grouped(parsed);
    for (const m of parsed) {
        if (counts.get(m.id).length > 1 || (Number(m.id) === 0 && !localRu))
            continue;
        const v = ru.get(m.id);
        if (
            v !== undefined &&
            JSON.stringify(slots(m.text)) === JSON.stringify(slots(v))
        )
            (direct[p] ??= {})[m.id] = v;
    }
}
await fs.writeFile(`${workDir}/direct.json`, JSON.stringify(direct));
const captions = new Map();
const captionKey = (t) =>
    key(t)
        .toLowerCase()
        .replace(/^(?:a|an|the) /, "")
        .replace(/[.!]$/, "");
for (const [en, ru] of dictionary) {
    if (en.length <= 75 && en.split(/\s+/).length <= 10)
        captions.set(captionKey(en), ru);
}
for (const [p, b64] of Object.entries(files)) {
    if (!/\/game\/(?:pro_|map\.|worldmap\.)/i.test(p)) continue;
    for (const m of messages(Buffer.from(b64, "base64"))) {
        if (dictionary.has(key(m.text))) continue;
        let v = captions.get(captionKey(m.text));
        if (!v) {
            const look = /^You see (.+?)[.]?$/i.exec(m.text.trim());
            if (look) {
                const name = captions.get(captionKey(look[1]));
                if (name) v = "Перед вами: " + name.replace(/[.!]$/, "") + ".";
            }
        }
        if (v && JSON.stringify(slots(m.text)) === JSON.stringify(slots(v)))
            dictionary.set(key(m.text), v);
    }
}
for (const row of JSON.parse(
    await fs.readFile(`${workDir}/agent_legacy.json`, "utf8").catch(() => "[]"),
))
    dictionary.set(key(row.source), row.target);
const pending = {};
let total = 0,
    translated = 0;
for (const [p, b64] of Object.entries(files)) {
    if (!p.includes("/text/english/") || !p.endsWith(".msg")) continue;
    for (const m of messages(Buffer.from(b64, "base64"))) {
        if (!/[a-z]/i.test(m.text)) continue;
        total++;
        if (direct[p]?.[m.id] !== undefined || dictionary.has(key(m.text)))
            translated++;
        else (pending[p] ??= []).push(m);
    }
}
await fs.writeFile(
    `${workDir}/dictionary.json`,
    JSON.stringify(Object.fromEntries(dictionary), null, 2),
);
await fs.writeFile(
    `${workDir}/pending-msg.json`,
    JSON.stringify(pending, null, 2),
);
console.log({
    reference: Object.keys(ref).length,
    strings: dictionary.size,
    sourceMessages: total,
    translated,
    pending: total - translated,
    referencePlaceholderMismatches: mismatch,
});
console.log(
    Object.entries(pending)
        .filter(([p]) => p.startsWith("mods/foc/"))
        .map(([p, m]) => [
            p,
            m.length,
            m.reduce((n, x) => n + x.text.length, 0),
        ]),
);
console.log(
    "Other pending",
    Object.entries(pending)
        .filter(([p]) => !p.startsWith("mods/foc/"))
        .map(([p, m]) => [p, m.length])
        .slice(0, 20),
);
