import test from "node:test";
import assert from "node:assert/strict";
import {
    translateMessages,
    validateMessageTranslation,
    translateTimedText,
    encodeWindows1251,
} from "../lib/fallout-text.mjs";

test("MSG translation preserves original comments, IDs, audio names and placeholders byte for byte", () => {
    const source = Buffer.from(
        "# legacy byte \x92\r\n{100}{elder01}{ Hi, %s. You have %d caps. }\r\n{105}{}{Bye.}\r\n",
        "latin1",
    );
    const result = translateMessages(source, (e) =>
        e.id === "100" ? "Привет, %s. У тебя %d крышек." : "Пока.",
    );
    const expected = Buffer.concat([
        Buffer.from("# legacy byte \x92\r\n{100}{elder01}{ ", "latin1"),
        encodeWindows1251("Привет, %s. У тебя %d крышек."),
        Buffer.from(" }\r\n{105}{}{"),
        encodeWindows1251("Пока."),
        Buffer.from("}\r\n"),
    ]);
    assert.deepEqual(result, expected);
    assert.throws(
        () => translateMessages(source, () => "Без аргументов"),
        /placeholders/,
    );
    assert.throws(
        () => translateMessages(source, () => undefined),
        /Missing translation/,
    );
    assert.throws(
        () => validateMessageTranslation(source, Buffer.from("{101}{}{oops}")),
        /record count/,
    );
});

test("timed subtitles retain frame numbers, order, CRLF and blank lines", () => {
    const source = Buffer.from("20:Hello\r\n70:Goodbye\r\n\r\n");
    assert.deepEqual(
        translateTimedText(source, (e) =>
            e.id === "20" ? "Привет" : "До свидания",
        ),
        Buffer.concat([
            Buffer.from("20:"),
            encodeWindows1251("Привет"),
            Buffer.from("\r\n70:"),
            encodeWindows1251("До свидания"),
            Buffer.from("\r\n\r\n"),
        ]),
    );
    assert.throws(
        () => translateTimedText(source, () => "bad\nline"),
        /invalid timed/,
    );
});

test("Russian font fallback fixes missing yo without changing the source bitmap or layout", async () => {
    const { russianFont } = await import("../lib/fallout-text.mjs");
    const font = Buffer.alloc(2061);
    font.write("AAFF");
    font.writeUInt16BE(9, 4);
    for (let i = 0xc0; i <= 0xff; i++) {
        font.writeUInt16BE(1, 12 + i * 8);
        font.writeUInt16BE(1, 14 + i * 8);
    }
    font[2060] = 8;
    const before = Buffer.from(font);
    const fixed = russianFont(font, "aaf");
    assert.deepEqual(font, before);
    assert.equal(font.readUInt16BE(12 + 0xa8 * 8), 0);
    assert.deepEqual(
        fixed.subarray(12 + 0xa8 * 8, 20 + 0xa8 * 8),
        font.subarray(12 + 0xc5 * 8, 20 + 0xc5 * 8),
    );
    assert.equal(fixed.length, font.length);
    assert.equal(fixed[2060], 8);
});
