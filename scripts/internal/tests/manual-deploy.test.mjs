import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repo = fileURLToPath(new URL("../../../", import.meta.url));

function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fallout-deploy-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (const sub of [
        "os/web",
        ".github/workflows",
        "bin",
        "build/web",
        "build.debug/web",
    ]) {
        fs.mkdirSync(path.join(dir, sub), { recursive: true });
    }
    fs.copyFileSync(
        path.join(repo, "manual-deploy.sh"),
        path.join(dir, "manual-deploy.sh"),
    );
    fs.copyFileSync(
        path.join(repo, "os/web/emsdk-version.sh"),
        path.join(dir, "os/web/emsdk-version.sh"),
    );
    fs.chmodSync(path.join(dir, "os/web/emsdk-version.sh"), 0o755);
    fs.writeFileSync(
        path.join(dir, ".github/workflows/ci-build-web.yml"),
        "env:\n  EMSDK_VERSION: 3.1.74\n",
    );
    const log = path.join(dir, "commands.jsonl");
    // All external build, checks and deployment commands are replaced.
    const mock = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const tool = path.basename(process.argv[1]);
const args = process.argv.slice(2);
fs.appendFileSync(process.env.DEPLOY_TEST_LOG, JSON.stringify({tool, args, cwd: process.cwd()}) + "\\n");
if (process.env.DEPLOY_TEST_FAIL === tool) process.exit(17);
if (process.env.DEPLOY_TEST_FAIL === "beta-deploy" && tool === "rsync" &&
    !args.includes("--dry-run") && args.at(-1).endsWith("/htmlbeta/")) process.exit(17);
`;
    for (const tool of ["docker", "rsync", "npx"]) {
        fs.writeFileSync(path.join(dir, "bin", tool), mock, { mode: 0o755 });
    }
    const env = {
        ...process.env,
        PATH: `${path.join(dir, "bin")}:${process.env.PATH}`,
        DEPLOY_TEST_LOG: log,
    };
    return {
        dir,
        env,
        commands: () =>
            fs.existsSync(log)
                ? fs
                      .readFileSync(log, "utf8")
                      .trim()
                      .split("\n")
                      .map(JSON.parse)
                : [],
        run: (args, extraEnv = {}) =>
            spawnSync("bash", [path.join(dir, "manual-deploy.sh"), ...args], {
                cwd: os.tmpdir(),
                env: { ...env, ...extraEnv },
                encoding: "utf8",
                timeout: 10_000,
            }),
    };
}

const automated = [
    "--non-interactive",
    "--targets",
    "debug,beta,production",
    "--checks",
    "skip",
];

test("non-interactive all-target deploy keeps shared filters, dry-runs and order", (t) => {
    const f = fixture(t);
    const result = f.run(automated);
    assert.equal(result.status, 0, result.stderr);
    const calls = f.commands();
    assert.equal(calls.filter((c) => c.tool === "docker").length, 2);
    const sync = calls.filter((c) => c.tool === "rsync");
    assert.equal(sync.length, 6);
    const destinations = ["htmldebug", "htmlbeta", "html"];
    for (let i = 0; i < sync.length; i++) {
        assert.equal(sync[i].args.includes("--dry-run"), i < 3);
        assert.equal(
            sync[i].args.at(-1),
            `root@fallout-nevada.ru:/var/www/${destinations[i % 3]}/`,
        );
        assert(sync[i].args.includes("--checksum"));
        assert(sync[i].args.includes("+ *.wasm.map"));
        assert(sync[i].args.includes("- *"));
        assert.equal(
            sync[i].cwd,
            path.join(f.dir, i % 3 === 0 ? "build.debug/web" : "build/web"),
        );
    }
});

test("selected targets build only the needed type and use the explicit SSH server", (t) => {
    const f = fixture(t);
    const result = f.run([
        "--non-interactive",
        "--targets=beta",
        "--checks=run",
        "--server",
        "deploy@example.test",
    ]);
    assert.equal(result.status, 0, result.stderr);
    const calls = f.commands();
    assert.deepEqual(
        calls.filter((c) => c.tool === "npx").map((c) => c.args),
        [
            ["prettier", "-w", "."],
            ["-p", "typescript", "tsc"],
        ],
    );
    assert.equal(calls.filter((c) => c.tool === "docker").length, 1);
    assert(calls.find((c) => c.tool === "docker").args.includes("Release"));
    assert.deepEqual(
        calls.filter((c) => c.tool === "rsync").map((c) => c.args.at(-1)),
        [
            "deploy@example.test:/var/www/htmlbeta/",
            "deploy@example.test:/var/www/htmlbeta/",
        ],
    );
});

test("invalid or incomplete choices fail before any build or deployment", (t) => {
    for (const args of [
        ["--non-interactive"],
        ["--non-interactive", "--targets", "debug"],
        [...automated, "--checks", "maybe"],
        [...automated, "--targets", "unknown"],
        [...automated, "--targets", "debug,"],
        [...automated, "--server="],
        [...automated, "--unexpected"],
        [...automated, "--checks"],
        [],
    ]) {
        const f = fixture(t);
        const result = f.run(args);
        assert.notEqual(result.status, 0, JSON.stringify(args));
        assert.deepEqual(f.commands(), []);
    }
});

test("help is usable without a terminal or build dependencies", (t) => {
    const f = fixture(t);
    const result = f.run(["--help"]);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /--non-interactive/);
    assert.deepEqual(f.commands(), []);
});

test("build and rsync errors stop subsequent deployments and preserve failure", (t) => {
    for (const failure of ["docker", "beta-deploy"]) {
        const f = fixture(t);
        const result = f.run(automated, { DEPLOY_TEST_FAIL: failure });
        assert.equal(result.status, 17, result.stderr);
        const calls = f.commands();
        if (failure === "docker") {
            assert.equal(calls.filter((c) => c.tool === "rsync").length, 0);
        } else {
            assert.deepEqual(
                calls
                    .filter(
                        (c) =>
                            c.tool === "rsync" && !c.args.includes("--dry-run"),
                    )
                    .map((c) => c.args.at(-1)),
                [
                    "root@fallout-nevada.ru:/var/www/htmldebug/",
                    "root@fallout-nevada.ru:/var/www/htmlbeta/",
                ],
            );
        }
    }
});

test("interactive and explicit choices execute the same command sequence", async (t) => {
    const f = fixture(t);
    const scripted = f.run(automated);
    assert.equal(scripted.status, 0, scripted.stderr);
    const expected = f.commands();
    fs.rmSync(path.join(f.dir, "commands.jsonl"));
    const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
    const child = spawn(
        "script",
        [
            "-q",
            "-e",
            "-c",
            `bash ${quote(path.join(f.dir, "manual-deploy.sh"))}`,
            "/dev/null",
        ],
        {
            cwd: os.tmpdir(),
            env: f.env,
            stdio: ["pipe", "pipe", "pipe"],
        },
    );
    let output = "";
    let next = 0;
    const answers = [
        ["Check prettier and typescript?", "n\n"],
        ["Deploy debug build", "y\n"],
        ["Deploy beta build", "y\n"],
        ["Deploy RELEASE build to PRODUCTION", "yes\n"],
    ];
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
    child.stdout.on("data", (chunk) => {
        output += chunk;
        if (next < answers.length && output.includes(answers[next][0])) {
            child.stdin.write(answers[next++][1]);
        }
    });
    child.stderr.on("data", (chunk) => {
        output += chunk;
    });
    const status = await new Promise((resolve, reject) => {
        child.on("error", reject);
        child.on("close", resolve);
    }).finally(() => clearTimeout(timer));
    assert.equal(status, 0, output);
    assert.equal(next, answers.length, output);
    assert.deepEqual(f.commands(), expected);
});
