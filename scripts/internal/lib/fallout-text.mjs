// Localization operates on message bodies, never IDs/audio names or scripts.
// Reproduction workflow: scripts/AGENTS.md (Redwell Russian translation).
import { encodeIndex } from "./archive-paths.mjs";

export const encodeWindows1251 = encodeIndex;

export function decodeText(bytes, language = "english") {
    try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
        return new TextDecoder(
            language === "russian" ? "windows-1251" : "windows-1252",
        ).decode(bytes);
    }
}

export function placeholders(text) {
    return (
        text.match(
            /%(?:\d+\$)?[-+#0]*(?:\d+|\*)?(?:\.(?:\d+|\*))?[hlLzjt]*[diuoxXfFeEgGaAcspn%](?![A-Za-z])|<(?:player|dude|npc|name)[^>]*>/g,
        ) ?? []
    );
}

export function assertPlaceholders(source, translated) {
    if (
        JSON.stringify(placeholders(source)) !==
        JSON.stringify(placeholders(translated))
    ) {
        throw new Error("Translation changes format placeholders");
    }
    if (/[{}\0]/.test(translated))
        throw new Error("Translation contains MSG delimiters/NUL");
}

export function parseMessages(bytes, { language = "english", encoding } = {}) {
    const latin = bytes.toString("latin1");
    return [...latin.matchAll(/\{(-?\d+)\}\s*\{([^}]*)\}\s*\{([^}]*)\}/g)].map(
        (match) => {
            const body = Buffer.from(match[3], "latin1");
            const start = match.index + match[0].length - 1 - body.length;
            return {
                id: match[1],
                audio: match[2],
                start,
                end: start + body.length,
                text: encoding
                    ? new TextDecoder(encoding).decode(body)
                    : decodeText(body, language),
            };
        },
    );
}

export function translateMessages(bytes, lookup) {
    const chunks = [];
    let offset = 0;
    for (const entry of parseMessages(bytes)) {
        const translated = lookup(entry);
        if (typeof translated !== "string")
            throw new Error(
                `Missing translation for MSG ${entry.id}: ${entry.text}`,
            );
        assertPlaceholders(entry.text, translated);
        const leading = entry.text.match(/^\s*/)[0],
            trailing = entry.text.match(/\s*$/)[0];
        chunks.push(
            bytes.subarray(offset, entry.start),
            encodeWindows1251(leading + translated.trim() + trailing),
        );
        offset = entry.end;
    }
    chunks.push(bytes.subarray(offset));
    const output = Buffer.concat(chunks);
    validateMessageTranslation(bytes, output);
    return output;
}

export function validateMessageTranslation(source, translated) {
    const before = parseMessages(source),
        after = parseMessages(translated, { encoding: "windows-1251" });
    if (before.length !== after.length)
        throw new Error("Translation changes MSG record count");
    for (let i = 0; i < before.length; i++) {
        if (before[i].id !== after[i].id || before[i].audio !== after[i].audio)
            throw new Error("Translation changes MSG IDs/audio names");
        assertPlaceholders(before[i].text, after[i].text);
    }
}

export function translateTimedText(bytes, lookup) {
    const original = bytes.toString("latin1");
    const changed = original.replace(
        /(^|\n)([^\r\n]*)(\r?)(?=\n|$)/g,
        (all, newline, line, cr) => {
            const match = /^(\s*\d+:)(.*)$/.exec(line);
            if (!match) return all;
            const text = decodeText(Buffer.from(match[2], "latin1"));
            const translated = lookup({
                id: match[1].trim().slice(0, -1),
                text,
            });
            if (typeof translated !== "string" || /[\r\n\0]/.test(translated))
                throw new Error(`Missing/invalid timed text: ${text}`);
            assertPlaceholders(text, translated);
            return (
                newline +
                match[1] +
                encodeWindows1251(translated).toString("latin1") +
                cr
            );
        },
    );
    return Buffer.from(changed, "latin1");
}

// Several classic Russian font banks omit Ё/ё. Alias only missing entries to
// Е/е, keeping the original dimensions/bitmap data and legible player names.
// This affects the RU font copy only; the UTF-8/CP1251 translations retain ё.
export function russianFont(bytes, extension) {
    const out = Buffer.from(bytes);
    const aaf = extension.toLowerCase() === "aaf";
    const header = aaf ? 12 : 20;
    if (
        out.length < header + 256 * 8 ||
        (aaf
            ? out.toString("ascii", 0, 4) !== "AAFF"
            : out.readUInt32LE(0) < 256)
    )
        throw new Error("Unsupported Russian font bank");
    const width = (index) =>
        aaf
            ? out.readUInt16BE(header + index * 8)
            : out.readUInt32LE(header + index * 8);
    for (let char = 0xc0; char <= 0xff; char++)
        if (!width(char))
            throw new Error(`Font lacks CP1251 Cyrillic glyph ${char}`);
    for (const [missing, replacement] of [
        [0xa8, 0xc5],
        [0xb8, 0xe5],
    ]) {
        if (!width(missing))
            out.copy(
                out,
                header + missing * 8,
                header + replacement * 8,
                header + replacement * 8 + 8,
            );
    }
    return out;
}
