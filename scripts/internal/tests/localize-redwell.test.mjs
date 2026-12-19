import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { localizeRedwell } from "../server/localize-redwell.mjs";
import { encodeWindows1251 } from "../lib/fallout-text.mjs";
const sha = (b) => createHash("sha256").update(b).digest("hex");
async function fixture(t) {
    const games = await fs.mkdtemp(path.join(os.tmpdir(), "redwell-ru-"));
    t.after(() => fs.rm(games, { recursive: true, force: true }));
    const root = path.join(games, "FalloutRedwellDemo");
    const rel = "mods/foc/text/english/dialog/test.msg";
    const text = Buffer.from("# comment\r\n{100}{voice001}{Hello %s.}\r\n");
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await fs.writeFile(path.join(root, rel + ".gz"), gzipSync(text), {
        mode: 0o644,
    });
    await fs.writeFile(
        path.join(root, "image.frm.gz"),
        gzipSync("unchanged image"),
        { mode: 0o644 },
    );
    const index = Buffer.from(
        `${text.length} ${sha(text)}  ./${rel}\n15 ${sha("unchanged image")}  ./image.frm\n`,
    );
    await fs.writeFile(path.join(root, "index.txt.gz"), gzipSync(index));
    const out = Buffer.concat([
        Buffer.from("# comment\r\n{100}{voice001}{"),
        encodeWindows1251("Привет, %s."),
        Buffer.from("}\r\n"),
    ]);
    const entries = [rel, rel.replace("/english/", "/russian/")].map((p) => ({
        source: rel,
        path: p,
        sourceSha256: sha(text),
        content: out.toString("base64"),
    }));
    return {
        games,
        root,
        rel,
        text,
        out,
        bundle: { sourceIndexSha256: sha(index), files: entries, fonts: [] },
    };
}

test("Russian copy shares assets but never overwrites the English text inode", async (t) => {
    const f = await fixture(t);
    const original = await fs.stat(path.join(f.root, f.rel + ".gz"));
    const result = await localizeRedwell(f.games, f.bundle, { log() {} });
    const ru = path.join(f.games, result.folder);
    assert.equal(
        gunzipSync(
            await fs.readFile(path.join(f.root, f.rel + ".gz")),
        ).toString(),
        f.text.toString(),
    );
    const changed = await fs.stat(path.join(ru, f.rel + ".gz"));
    const counterpart = await fs.stat(
        path.join(ru, f.rel.replace("/english/", "/russian/") + ".gz"),
    );
    assert.notEqual(changed.ino, original.ino);
    assert.equal(counterpart.ino, changed.ino);
    assert.deepEqual(
        gunzipSync(await fs.readFile(path.join(ru, f.rel + ".gz"))),
        f.out,
    );
    assert.equal(
        (await fs.stat(path.join(ru, "image.frm.gz"))).ino,
        (await fs.stat(path.join(f.root, "image.frm.gz"))).ino,
    );
    assert.equal(result.translatedPaths, 2);
    const index = gunzipSync(await fs.readFile(path.join(ru, "index.txt.gz")));
    assert.equal(result.filesVersion, sha(index));
    assert.equal(result.indexRecords, 3);
    assert.deepEqual(await fs.readdir(path.join(ru, "_tmp")), []);
});

test("Russian staging rejects gameplay changes, path escapes and mismatched message IDs", async (t) => {
    const f = await fixture(t);
    for (const entry of [
        { ...f.bundle.files[0], path: "../escape" },
        { ...f.bundle.files[0], path: "scripts/test.int" },
        {
            ...f.bundle.files[0],
            content: Buffer.from("{999}{}{bad}").toString("base64"),
        },
    ]) {
        await assert.rejects(
            localizeRedwell(
                f.games,
                { ...f.bundle, files: [entry] },
                { log() {} },
            ),
        );
        assert.deepEqual(
            gunzipSync(await fs.readFile(path.join(f.root, f.rel + ".gz"))),
            f.text,
        );
    }
    await assert.rejects(fs.access(path.join(f.games, "escape")));
});

test("changed English release aborts localization before publishing", async (t) => {
    const f = await fixture(t);
    await assert.rejects(
        localizeRedwell(
            f.games,
            { ...f.bundle, sourceIndexSha256: "0".repeat(64) },
            { log() {} },
        ),
        /index changed/,
    );
    assert.deepEqual(
        gunzipSync(await fs.readFile(path.join(f.root, f.rel + ".gz"))),
        f.text,
    );
});
