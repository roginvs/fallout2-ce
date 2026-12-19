import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { gzipSync, gunzipSync, deflateSync, crc32 } from "node:zlib";
import { relativePath, Paths } from "../lib/archive-paths.mjs";
import { FileSource } from "../lib/archive-source.mjs";
import { openDat } from "../lib/fallout-dat.mjs";
import { hashStream, copyStream } from "../lib/update-streams.mjs";
import { prepareGame } from "../server/prepare-game.mjs";
import {
    versionField,
    bootstrapScript,
    releaseConfig,
    releaseDisplayName,
} from "../update-game.mjs";
import redwell from "../games/redwell.mjs";

const sha = (data) => createHash("sha256").update(data).digest("hex");
const profile = {
    ...redwell,
    folder: "FalloutRedwellDemo",
    maxUnpackedBytes: 64 * 1024,
    minFreeBytes: 0,
    unpackDatThreshold: 1,
};
function dat(records) {
    const bodies = [],
        trees = [];
    let position = 0;
    for (const [name, content, compressed = true] of records) {
        const bytes = Buffer.from(content),
            stored = compressed ? deflateSync(bytes) : bytes;
        const n = Buffer.from(name),
            tree = Buffer.alloc(4 + n.length + 13);
        tree.writeUInt32LE(n.length);
        n.copy(tree, 4);
        tree[4 + n.length] = +compressed;
        tree.writeUInt32LE(bytes.length, 5 + n.length);
        tree.writeUInt32LE(stored.length, 9 + n.length);
        tree.writeUInt32LE(position, 13 + n.length);
        trees.push(tree);
        bodies.push(stored);
        position += stored.length;
    }
    const count = Buffer.alloc(4);
    count.writeUInt32LE(records.length);
    const tree = Buffer.concat([count, ...trees]),
        footer = Buffer.alloc(8);
    footer.writeUInt32LE(tree.length);
    footer.writeUInt32LE(position + tree.length + 8, 4);
    return Buffer.concat([...bodies, tree, footer]);
}
function zip(records) {
    const local = [],
        central = [];
    let offset = 0;
    for (const [name, data, mode = 0x81a4, declared = null] of records) {
        const bytes = Buffer.from(data),
            n = Buffer.from(name);
        const h = Buffer.alloc(30);
        h.writeUInt32LE(0x04034b50);
        h.writeUInt16LE(20, 4);
        h.writeUInt16LE(0x800, 6);
        h.writeUInt32LE(crc32(bytes), 14);
        h.writeUInt32LE(bytes.length, 18);
        h.writeUInt32LE(declared ?? bytes.length, 22);
        h.writeUInt16LE(n.length, 26);
        local.push(h, n, bytes);
        const c = Buffer.alloc(46);
        c.writeUInt32LE(0x02014b50);
        c.writeUInt16LE(0x314, 4);
        c.writeUInt16LE(20, 6);
        c.writeUInt16LE(0x800, 8);
        c.writeUInt32LE(crc32(bytes), 16);
        c.writeUInt32LE(bytes.length, 20);
        c.writeUInt32LE(declared ?? bytes.length, 24);
        c.writeUInt16LE(n.length, 28);
        c.writeUInt32LE((mode * 65536) >>> 0, 38);
        c.writeUInt32LE(offset, 42);
        central.push(c, n);
        offset += h.length + n.length + bytes.length;
    }
    const table = Buffer.concat(central),
        end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50);
    end.writeUInt16LE(records.length, 8);
    end.writeUInt16LE(records.length, 10);
    end.writeUInt32LE(table.length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...local, table, end]);
}
async function fixture(t) {
    const games = await fs.mkdtemp(path.join(os.tmpdir(), "redwell-test-"));
    t.after(() => fs.rm(games, { recursive: true, force: true }));
    const other = path.join(games, "Neighbor");
    await fs.mkdir(other);
    const shared = path.join(other, "shared.gz");
    await fs.writeFile(shared, gzipSync("reused asset"), { mode: 0o644 });
    // Legacy sibling names can contain raw Windows-1251 bytes, not UTF-8.
    const rawName = Buffer.concat([
        Buffer.from(other + "/"),
        Buffer.from([0xe8, 0xe3, 0xf0, 0xe0]),
        Buffer.from(".gz"),
    ]);
    await fs.link(shared, rawName);
    const unsafe = path.join(other, "private.gz");
    await fs.writeFile(unsafe, gzipSync("private asset"), { mode: 0o600 });
    const root = path.join(games, profile.folder);
    await fs.mkdir(root);
    await fs.writeFile(path.join(root, "old.gz"), gzipSync("old data"));
    return { games, root, shared, unsafe };
}
function request(games, bytes) {
    return {
        profile: "redwell",
        gamesDir: games,
        url: "data:application/zip;base64," + bytes.toString("base64"),
        size: bytes.length,
        sha256: sha(bytes),
    };
}
const options = (overrides) => ({
    profile: { ...profile, ...overrides },
    log() {},
});

test("paths reject escapes, control characters, reserved paths and case/file collisions", () => {
    for (const name of [
        "../escape",
        "/absolute",
        "C:\\escape",
        "\\\\server\\x",
        "x/../y",
        "x//y",
        "x\ny",
        "_TMP/a",
        "index.txt",
        "INDEX.TXT.gz",
    ])
        assert.throws(() => relativePath(name));
    assert.equal(relativePath("art\\critters\\a.frm"), "art/critters/a.frm");
    const paths = new Paths();
    paths.register("Art/file");
    assert.throws(() => paths.register("art/other"));
    assert.throws(() => paths.register("Art/file/child"));
    assert.throws(() => paths.register("Art/file"));
});

test("DAT reads compressed and raw records; rejects traversal and invalid bounds", async (t) => {
    const f = await fixture(t);
    const file = path.join(f.games, "fixture.dat");
    await fs.writeFile(
        file,
        dat([
            ["ART\\A.FRM", "compressed"],
            ["text/a.msg", "raw", false],
        ]),
    );
    const archive = await openDat(await FileSource.open(file), profile);
    assert.deepEqual(
        archive.entries.map((e) => e.name),
        ["art/a.frm", "text/a.msg"],
    );
    for (const [i, expected] of ["compressed", "raw"].entries()) {
        const value = await hashStream(archive.stream(archive.entries[i]), {
            size: expected.length,
        });
        assert.equal(value.sha256, sha(expected));
    }
    await fs.writeFile(file, dat([["../bad", "x"]]));
    await assert.rejects(openDat(await FileSource.open(file), profile));
    const bad = dat([["a", "x"]]);
    bad.writeUInt32LE(0xffffffff, bad.length - 8);
    await fs.writeFile(file, bad);
    await assert.rejects(openDat(await FileSource.open(file), profile));
});

test("complete preparation deduplicates by inode, preserves neighbors and configs, removes shipped saves", async (t) => {
    const f = await fixture(t),
        before = await fs.stat(f.shared);
    const cfg = Buffer.from("[system]\r\nmaster_dat=master.dat\r\n");
    const bytes = zip([
        ["FOC Demo/fallout2.cfg", cfg],
        [
            "FOC Demo/master.dat",
            dat([
                ["art/a.frm", "reused asset"],
                ["art/b.frm", "reused asset"],
                ["text/a.msg", "new text"],
            ]),
        ],
        ["FOC Demo/data/SAVEGAME/SLOT01/SAVE.DAT", "discard"],
        ["FOC Demo/fallout2-ce.exe", "do not run"],
        ["FOC Demo/private.txt", "private asset"],
    ]);
    const result = await prepareGame(request(f.games, bytes), options());
    assert.equal(result.datArchives, 1);
    assert.equal(result.skippedFiles, 2);
    assert.equal(result.existingReusedFiles, 2);
    assert.equal(result.candidateFiles, 3);
    assert.equal(result.candidateInodes, 2);
    const a = await fs.stat(path.join(f.root, "master.dat/art/a.frm.gz"));
    const b = await fs.stat(path.join(f.root, "master.dat/art/b.frm.gz"));
    assert.equal(a.ino, before.ino);
    assert.equal(b.ino, before.ino);
    const after = await fs.stat(f.shared);
    for (const key of ["size", "mode", "uid", "gid", "mtimeMs"])
        assert.equal(after[key], before[key]);
    assert.equal(
        gunzipSync(await fs.readFile(f.shared)).toString(),
        "reused asset",
    );
    assert.deepEqual(
        gunzipSync(await fs.readFile(path.join(f.root, "fallout2.cfg.gz"))),
        cfg,
    );
    assert.notEqual(
        (await fs.stat(path.join(f.root, "private.txt.gz"))).ino,
        (await fs.stat(f.unsafe)).ino,
    );
    assert.equal(
        (await fs.stat(path.join(f.root, "private.txt.gz"))).mode & 0o777,
        0o644,
    );
    assert.equal(
        (await fs.stat(path.join(f.root, "_tmp"))).mode & 0o777,
        0o700,
    );
    assert.deepEqual(await fs.readdir(path.join(f.root, "data/SAVEGAME")), [
        ".empty.gz",
    ]);
    const index = gunzipSync(
        await fs.readFile(path.join(f.root, "index.txt.gz")),
    ).toString();
    assert.match(
        index,
        new RegExp(`${cfg.length} ${sha(cfg)}  ./fallout2.cfg`),
    );
    assert.ok(!index.includes("SAVE.DAT"));
    assert.ok(!index.includes(".exe"));
    assert.equal(result.newAllocatedBytes % 512, 0);
    assert.ok(result.directoryAllocatedBytes > 0);
    assert.deepEqual(await fs.readdir(path.join(f.root, "_tmp")), []);
    await assert.rejects(fs.access(path.join(f.root, "old.gz")));
});

for (const [name, records, override] of [
    ["traversal", [["FOC Demo/../outside", "bad"]]],
    ["symlink", [["FOC Demo/link", "../../Neighbor/shared.gz", 0xa1ff]]],
    ["reserved", [["FOC Demo/_tmp/node", "bad"]]],
    [
        "case collision",
        [
            ["FOC Demo/a.txt", "one"],
            ["FOC Demo/A.txt", "two"],
        ],
    ],
    ["size mismatch", [["FOC Demo/a.txt", "one", 0x81a4, 99]]],
    [
        "unpacked budget",
        [
            ["FOC Demo/a.txt", "one"],
            ["FOC Demo/b.txt", "two"],
        ],
        { maxUnpackedBytes: 5 },
    ],
    ["invalid DAT", [["FOC Demo/master.dat", "not a DAT archive"]]],
])
    test(`failed ${name} cleans work, retains old game and never changes neighboring files`, async (t) => {
        const f = await fixture(t),
            before = await fs.readFile(f.shared);
        await assert.rejects(
            prepareGame(request(f.games, zip(records)), options(override)),
        );
        assert.deepEqual(await fs.readFile(f.shared), before);
        assert.equal(
            gunzipSync(
                await fs.readFile(path.join(f.root, "old.gz")),
            ).toString(),
            "old data",
        );
        assert.deepEqual(await fs.readdir(path.join(f.root, "_tmp")), []);
        await assert.rejects(fs.access(path.join(f.games, "outside")));
    });

test("download hash mismatch and cancellation retain old data", async (t) => {
    const f = await fixture(t),
        req = request(f.games, zip([["FOC Demo/a", "a"]]));
    await assert.rejects(
        prepareGame({ ...req, sha256: "0".repeat(64) }, options()),
        /SHA-256/,
    );
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
        prepareGame(req, { ...options(), signal: controller.signal }),
    );
    assert.deepEqual(await fs.readdir(path.join(f.root, "_tmp")), []);
    await fs.access(path.join(f.root, "old.gz"));
});

test("exclusive temporary creation never deletes an existing file", async (t) => {
    const f = await fixture(t);
    const file = path.join(f.root, "existing");
    await fs.writeFile(file, "keep");
    await assert.rejects(
        copyStream(Readable.from(["new"]), file, { size: 3 }, f.root, profile),
    );
    assert.equal(await fs.readFile(file, "utf8"), "keep");
});

test("version replacement only touches Redwell and accepts arbitrary reset strings", async () => {
    const text = await fs.readFile(
        new URL("../../../os/web/config.mjs", import.meta.url),
        "utf8",
    );
    const field = versionField(text),
        updated = field.replace("a".repeat(64));
    assert.equal(versionField(updated).value, "a".repeat(64));
    assert.equal(
        versionField(versionField(updated).replace("rerun")).value,
        "rerun",
    );
    assert.equal(versionField(updated).replace(field.value), text);
    const bootstrap = bootstrapScript("/var/www/html/game/FalloutRedwellDemo");
    assert.ok(!bootstrap.includes("/tmp/"));
    assert.match(bootstrap, /sha256sum --check/);
    assert.match(bootstrap, /flock -n/);
});

test("corrupt candidate is not linked or inflated repeatedly; final files remain valid", async (t) => {
    const f = await fixture(t);
    const content = Buffer.from("reused asset");
    const corrupt = gzipSync("wrong asset!");
    corrupt.writeUInt32LE(crc32(content), corrupt.length - 8);
    corrupt.writeUInt32LE(content.length, corrupt.length - 4);
    await fs.writeFile(
        path.join(f.games, "Neighbor", "000-corrupt.gz"),
        corrupt,
        { mode: 0o644 },
    );
    const result = await prepareGame(
        request(
            f.games,
            zip([
                ["FOC Demo/one", content],
                ["FOC Demo/two", content],
            ]),
        ),
        options(),
    );
    assert.equal(result.existingReusedFiles, 2);
    // One corrupt candidate, one good shared inode, the empty marker and index.
    assert.equal(result.candidatesHashed, 4);
    for (const name of ["one", "two"]) {
        const file = path.join(f.root, name + ".gz");
        assert.deepEqual(gunzipSync(await fs.readFile(file)), content);
        assert.equal((await fs.stat(file)).ino, (await fs.stat(f.shared)).ino);
    }
});

test("symlinked target/private folder is rejected without following it", async (t) => {
    const f = await fixture(t);
    const before = await fs.readdir(path.join(f.games, "Neighbor"), {
        encoding: "buffer",
    });
    await fs.symlink(path.join(f.games, "Neighbor"), path.join(f.root, "_tmp"));
    await assert.rejects(
        prepareGame(request(f.games, zip([["FOC Demo/a", "a"]])), options()),
        /safe directory/,
    );
    assert.deepEqual(
        await fs.readdir(path.join(f.games, "Neighbor"), {
            encoding: "buffer",
        }),
        before,
    );
});

test("missing version field cannot accidentally select the next game", () => {
    assert.throws(() =>
        versionField(
            '{ folder: "FalloutRedwellDemo", lang: "en" }, { folder: "Other", filesVersion: "1" }',
        ),
    );
});

test("release title preserves the exact tag, including case and suffixes", () => {
    assert.equal(releaseDisplayName("v0.8-demo"), "Fallout: Redwell v0.8-demo");
    assert.equal(
        releaseDisplayName("v0.9-rc.2-demo"),
        "Fallout: Redwell v0.9-rc.2-demo",
    );
    assert.equal(releaseDisplayName("1.0"), "Fallout: Redwell 1.0");
    assert.equal(releaseDisplayName("V08 Demo"), "Fallout: Redwell V08 Demo");
    for (const tag of ["", "v0.9<script>", 'v0.9"', "v0.9\n"]) {
        assert.throws(() => releaseDisplayName(tag));
    }
});

test("release update changes only the selected game's name and filesVersion", async () => {
    const original = await fs.readFile(
        new URL("../../../os/web/config.mjs", import.meta.url),
        "utf8",
    );
    const release = { tag: "v0.9-demo", sha256: "b".repeat(64) };
    const updated = releaseConfig(original, release);
    const before = (
        await import("data:text/javascript," + encodeURIComponent(original))
    ).configuration;
    const after = (
        await import("data:text/javascript," + encodeURIComponent(updated))
    ).configuration;
    const game = after.games.find((g) => g.folder === redwell.folder);
    assert.equal(game.name, "Fallout: Redwell v0.9-demo");
    assert.equal(game.filesVersion, release.sha256);
    assert.deepEqual(after, {
        ...before,
        games: before.games.map((g) =>
            g.folder === redwell.folder
                ? { ...g, name: game.name, filesVersion: release.sha256 }
                : g,
        ),
    });
    assert.equal(releaseConfig(updated, release), updated);
    const unrelated = updated.replace(
        'folder: "FalloutNevadaFoxx070925"',
        'folder: "OtherFolder"',
    );
    assert.notEqual(releaseConfig(original, release), unrelated);
});

test("a matching archive can update only the display name; missing/duplicate fields fail safely", () => {
    const hash = "c".repeat(64);
    const original = `{ name: "Fallout: Redwell Demo", folder: "FalloutRedwellDemo", filesVersion: "${hash}" }`;
    const release = { tag: "v0.8-demo", sha256: hash };
    assert.equal(
        releaseConfig(original, release),
        original.replace('Redwell Demo"', 'Redwell v0.8-demo"'),
    );
    assert.throws(() =>
        releaseConfig(original.replace("name:", "other:"), release),
    );
    assert.throws(() => releaseConfig(original + original, release));
    assert.throws(() =>
        releaseConfig(original, { ...release, sha256: 'bad"' }),
    );
});
