// Local coordinator. Status, safety decisions and deferred Yesterday/Range work:
// ../README.md and ../../docs/redwell-web-update-plan.md. Same manual-deploy.sh
// is used for every publication; --prepare-only never commits/pushes/deploys.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { createInterface } from "node:readline/promises";
import { randomUUID } from "node:crypto";
import redwell from "./games/redwell.mjs";

const internal = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(internal, "../..");
const config = path.join(repo, "os/web/config.mjs");
export const runtime = {
    version: "24.24.0",
    archive: "node-v24.24.0-linux-x64.tar.xz",
    // Official https://nodejs.org/dist/v24.24.0/SHASUMS256.txt, pinned deliberately.
    sha256: "e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17",
};
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

function configField(text, property, folder = redwell.folder) {
    const escaped = folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const entries = [
        ...text.matchAll(
            new RegExp(
                `\\{[^{}]*\\bfolder:\\s*["']${escaped}["'][^{}]*\\}`,
                "g",
            ),
        ),
    ];
    if (entries.length !== 1)
        throw new Error("Expected exactly one Redwell config entry");
    const entry = entries[0];
    const fields = [
        ...entry[0].matchAll(
            new RegExp(`(\\b${property}:\\s*)(["'])([^"']*)(\\2)`, "g"),
        ),
    ];
    if (fields.length !== 1)
        throw new Error(`Expected exactly one Redwell ${property} field`);
    const field = fields[0];
    const start = entry.index + field.index + field[1].length + 1;
    return {
        value: field[3],
        replace: (value) =>
            text.slice(0, start) + value + text.slice(start + field[3].length),
    };
}

export function versionField(text, folder = redwell.folder) {
    return configField(text, "filesVersion", folder);
}

export function releaseDisplayName(tag) {
    // The title is rendered as HTML by the menu; accept version characters only.
    if (typeof tag !== "string" || !/^[0-9a-z._+ /-]+$/i.test(tag)) {
        throw new Error("Unsupported release version tag");
    }
    return `${redwell.displayName} ${tag}`;
}

export function releaseConfig(text, release) {
    if (!/^[a-f0-9]{64}$/.test(release.sha256))
        throw new Error("Invalid release SHA-256");
    const title = releaseDisplayName(release.tag);
    const versioned = versionField(text).replace(release.sha256);
    return configField(versioned, "name").replace(title);
}

export async function releaseMetadata(tag) {
    const endpoint = `https://api.github.com/repos/${redwell.repository}/releases/${tag ? "tags/" + encodeURIComponent(tag) : "latest"}`;
    const response = await fetch(endpoint, {
        headers: {
            Accept: "application/vnd.github+json",
            "User-Agent": "fallout-game-updater",
        },
        signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok)
        throw new Error(`Release lookup: HTTP ${response.status}`);
    const release = await response.json();
    const assets = release.assets.filter((a) =>
        redwell.assetPattern.test(a.name),
    );
    if (assets.length !== 1)
        throw new Error("Expected exactly one Redwell ZIP release asset");
    const asset = assets[0];
    if (!/^sha256:[a-f0-9]{64}$/.test(asset.digest ?? ""))
        throw new Error(
            "GitHub has no SHA-256 for this asset; refusing unreliable no-op detection",
        );
    const url = new URL(asset.browser_download_url);
    if (
        url.protocol !== "https:" ||
        url.hostname !== "github.com" ||
        !url.pathname.startsWith(`/${redwell.repository}/releases/download/`)
    )
        throw new Error("Unexpected asset URL");
    return {
        tag: release.tag_name,
        name: asset.name,
        url: url.href,
        size: asset.size,
        sha256: asset.digest.slice(7),
    };
}

function child(command, args, { input, capture = false, ...options } = {}) {
    const process = spawn(command, args, {
        cwd: repo,
        stdio: [
            input === undefined ? "inherit" : "pipe",
            capture ? "pipe" : "inherit",
            "inherit",
        ],
        ...options,
    });
    let output = "";
    if (capture)
        process.stdout.on("data", (chunk) => {
            output += chunk;
            if (output.length > 1024 ** 2) process.kill();
        });
    if (input !== undefined) {
        process.stdin.on("error", () => {});
        process.stdin.end(input);
    }
    const done = new Promise((resolve, reject) => {
        process.on("error", reject);
        process.on("exit", (code, signal) =>
            code === 0
                ? resolve(output)
                : reject(new Error(`${command} failed (${code ?? signal})`)),
        );
    });
    return { process, done };
}
const sshArgs = (server) => [
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "ConnectTimeout=15",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=4",
    server,
];

export function bootstrapScript(root) {
    const tmp = root + "/_tmp";
    return `set -euo pipefail
umask 022
root=${quote(root)}
tmp=${quote(tmp)}
[ "$(uname -m)" = x86_64 ] || { echo 'Only Linux x86_64 runtime is pinned' >&2; exit 1; }
parent=$(dirname "$root")
[ -d "$parent" ] && [ "$(readlink -f "$parent")" = "$parent" ]
[ ! -L "$root" ] && { [ ! -e "$root" ] || [ -d "$root" ]; }
mkdir -p -- "$root"
[ "$(readlink -f "$root")" = "$root" ]
[ ! -L "$tmp" ] && { [ ! -e "$tmp" ] || [ -d "$tmp" ]; }
mkdir -m 700 -p -- "$tmp"
[ "$(stat -c %u "$tmp")" = "$(id -u)" ]
[ "$(stat -c %a "$tmp")" = 700 ]
[ "$(id -u)" != "$(id -u www-data)" ]
# Lock itself must not be a symlink or an inode shared with game data.
[ ! -L "$tmp/update.lock" ]
if [ -e "$tmp/update.lock" ]; then [ -f "$tmp/update.lock" ] && [ "$(stat -c %h "$tmp/update.lock")" = 1 ]; fi
exec 9>"$tmp/update.lock"
flock -n 9 || { echo 'Another update is running' >&2; exit 1; }
[ ! -L "$tmp/runtime" ] && { [ ! -e "$tmp/runtime" ] || [ -d "$tmp/runtime" ]; }
mkdir -m 700 -p -- "$tmp/runtime"
node="$tmp/runtime/node-v${runtime.version}-linux-x64/bin/node"
if [ ! -x "$node" ]; then
  archive="$tmp/runtime/${runtime.archive}"
  [ ! -e "$archive" ] && [ ! -L "$archive" ]
  trap 'rm -f -- "$archive"' EXIT
  curl --fail --location --silent --show-error --connect-timeout 20 --max-time 900 --output "$archive" ${quote(`https://nodejs.org/dist/v${runtime.version}/${runtime.archive}`)}
  printf '%s  %s\\n' ${quote(runtime.sha256)} "$archive" | sha256sum --check --status
  tar -xJf "$archive" -C "$tmp/runtime" --no-same-owner
  rm -- "$archive"
fi
"$node" --version
`;
}

export function printStats(result) {
    const mib = (value) => (value / 1024 ** 2).toFixed(2) + " MiB";
    console.log(
        `\n${result.folder}: ${result.indexRecords} indexed files, ${result.datArchives} DAT archives expanded, ${result.skippedFiles} files skipped.`,
    );
    console.log(
        `New unique gzip files (including index): ${result.newUniqueFiles}; ${mib(result.newCompressedBytes)} compressed, ${mib(result.newAllocatedBytes)} allocated.`,
    );
    console.log(
        `Hardlinks: ${result.reusedFiles} (${result.existingReusedFiles} to pre-existing files); avoided copies: ${mib(result.reusedCompressedBytes)} compressed / ${mib(result.avoidedAllocatedBytes)} allocated.`,
    );
    console.log(
        `Distinct pre-existing referenced blocks: ${mib(result.distinctExistingReusedBytes)}. This counts each source inode once.`,
    );
    console.log(
        `Directory overhead: ${mib(result.directoryAllocatedBytes)}; private runtime/runner/lock: ${mib(result.toolingAllocatedBytes)}.`,
    );
    console.log(
        `Neighbor metadata unchanged: ${result.neighborFilesChecked} entries checked. Candidate hashes read lazily: ${result.candidatesHashed}.`,
    );
    console.log(`RESULT ${JSON.stringify(result)}`);
}

async function updateLocalConfig(options, release, initial) {
    const current = await fs.readFile(config, "utf8");
    const currentVersion = versionField(current);
    if (
        currentVersion.value !== versionField(initial).value ||
        configField(current, "name").value !==
            configField(initial, "name").value
    )
        throw new Error(
            "Local Redwell name/filesVersion changed during update; not overwriting them",
        );
    await fs.writeFile(config, releaseConfig(current, release));
    console.log(
        `Updated ${config} → ${redwell.folder}.name = ${releaseDisplayName(release.tag)}, filesVersion = ${release.sha256}. Browser saves are retained; older saves may be incompatible with this demo.`,
    );
    if (options["prepare-only"]) {
        console.log(
            "Prepare-only: review the local config; commit, push and deploy remain manual.",
        );
        return;
    }
    const rl = createInterface({
        input: process.stdin,
        output: process.stdout,
    });
    let answer;
    try {
        answer = await rl.question(
            "Commit game name/filesVersion, push and deploy debug + beta + production with manual-deploy.sh? [y/N] ",
        );
    } finally {
        rl.close();
    }
    if (!/^y(?:es)?$/i.test(answer.trim())) return;
    const status = await child("git", ["status", "--porcelain"], {
        capture: true,
    }).done;
    if (
        status
            .split("\n")
            .filter(Boolean)
            .some((line) => line !== " M os/web/config.mjs")
    )
        throw new Error(
            "Automatic commit requires only an unstaged config change; review other changes and publish manually",
        );
    // Only the Redwell name and filesVersion may enter the automatic commit.
    // Refuse to include unrelated config edits in the automatic commit.
    const head = await child("git", ["show", "HEAD:os/web/config.mjs"], {
        capture: true,
    }).done;
    if (releaseConfig(head, release) !== (await fs.readFile(config, "utf8")))
        throw new Error(
            "Config contains changes besides Redwell name/filesVersion; commit and deploy manually",
        );
    if (status.trim()) {
        await child("git", ["add", "--", "os/web/config.mjs"]).done;
        await child("git", [
            "commit",
            "-m",
            `Update Redwell demo to ${release.tag}`,
        ]).done;
        await child("git", ["push"]).done;
    } else
        console.log(
            "Game name/filesVersion are already committed; no new commit/push needed",
        );
    await child(path.join(repo, "manual-deploy.sh"), [
        "--non-interactive",
        "--targets",
        "debug,beta,production",
        "--checks",
        "skip",
        "--server",
        options.server,
    ]).done;
}

export async function main(argv = process.argv.slice(2)) {
    const options = {
        server: "root@fallout-nevada.ru",
        gamesDir: "/var/www/html/game",
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (["--prepare-only", "--check"].includes(arg))
            options[arg.slice(2)] = true;
        else if (["--server", "--games-dir", "--release"].includes(arg)) {
            if (!argv[i + 1] || argv[i + 1].startsWith("--"))
                throw new Error(`Missing value: ${arg}`);
            options[arg === "--games-dir" ? "gamesDir" : arg.slice(2)] =
                argv[++i];
        } else if (arg === "--help" || arg === "-h") {
            console.log(
                "update-redwell.sh [--prepare-only | --check] [--release TAG] [--server SSH_DEST] [--games-dir ABS_PATH]\nDefault: prepare files, update game name/filesVersion, then ask once to commit, push and run the shared deploy for all environments.\n--prepare-only: prepare and update local config, never commit/push/deploy. --check: release metadata only, no SSH/writes.\nNo --force: change Redwell filesVersion in os/web/config.mjs to reprocess. See scripts/README.md.",
            );
            return;
        } else throw new Error(`Unknown option: ${arg}`);
    }
    if (!process.stdin.isTTY && !options["prepare-only"] && !options.check)
        throw new Error(
            "Use a terminal, --check or --prepare-only; no implicit automated publication",
        );
    if (options.server.startsWith("-") || /[\r\n\0]/.test(options.server))
        throw new Error("Invalid SSH destination");
    if (
        !path.isAbsolute(options.gamesDir) ||
        path.resolve(options.gamesDir) !== options.gamesDir
    )
        throw new Error("games-dir must be a normalized absolute path");
    const initial = await fs.readFile(config, "utf8");
    const version = versionField(initial);
    const release = await releaseMetadata(options.release);
    const expectedName = releaseDisplayName(release.tag);
    console.log(
        `${release.tag}: ${release.name} (${release.size} bytes), SHA-256 ${release.sha256}`,
    );
    if (version.value === release.sha256) {
        if (configField(initial, "name").value !== expectedName) {
            console.log(
                `Hash matches ${config} → ${redwell.folder}.filesVersion; only the display name needs updating. No SSH or game download.`,
            );
            if (options.check)
                console.log(
                    `Expected name: ${releaseDisplayName(release.tag)}. No changes.`,
                );
            else await updateLocalConfig(options, release, initial);
            return;
        }
        console.log(
            `Hash matches ${config} → ${redwell.folder}.filesVersion. Exiting before SSH, no changes.\nTo reprocess, replace this field with any different string and run again.`,
        );
        return;
    }
    if (options.check) {
        console.log(
            `Update available; current ${config} → ${redwell.folder}.filesVersion = ${JSON.stringify(version.value)}. No changes.`,
        );
        return;
    }
    if (release.size > redwell.maxDownloadBytes)
        throw new Error("Release ZIP exceeds profile download limit");
    await fs
        .access(path.join(internal, "node_modules/yauzl/index.js"))
        .catch(async () => {
            console.log(
                "Installing pinned helper dependencies without lifecycle scripts",
            );
            await child(
                "npm",
                ["ci", "--ignore-scripts", "--no-audit", "--no-fund"],
                { cwd: internal },
            ).done;
        });
    const root = path.join(options.gamesDir, redwell.folder);
    await child("ssh", [...sshArgs(options.server), "bash -s"], {
        input: bootstrapScript(root),
    }).done;
    const runner = root + "/_tmp/runner-" + randomUUID();
    await child("ssh", [
        ...sshArgs(options.server),
        `mkdir -m 700 -- ${quote(runner)}`,
    ]).done;
    const sender = child(
        "tar",
        [
            "-C",
            internal,
            "-cf",
            "-",
            "server",
            "lib",
            "games",
            "package.json",
            "package-lock.json",
            "node_modules",
        ],
        { stdio: ["ignore", "pipe", "inherit"] },
    );
    const receiver = child(
        "ssh",
        [
            ...sshArgs(options.server),
            `tar -xf - -C ${quote(runner)} --no-same-owner`,
        ],
        { stdio: ["pipe", "inherit", "inherit"] },
    );
    await Promise.all([
        pipeline(sender.process.stdout, receiver.process.stdin),
        sender.done,
        receiver.done,
    ]);
    const node =
        root + `/_tmp/runtime/node-v${runtime.version}-linux-x64/bin/node`;
    const request = {
        ...release,
        gamesDir: options.gamesDir,
        profile: redwell.id,
    };
    const output = await child(
        "ssh",
        [
            ...sshArgs(options.server),
            `umask 022; flock -n ${quote(root + "/_tmp/update.lock")} ${quote(node)} --max-old-space-size=320 ${quote(runner + "/server/prepare-game.mjs")}`,
        ],
        { input: JSON.stringify(request), capture: true },
    ).done;
    const result = JSON.parse(output.trim());
    if (
        result.status !== "prepared" ||
        result.sha256 !== release.sha256 ||
        result.folder !== redwell.folder
    )
        throw new Error("Invalid server result; config unchanged");
    printStats(result);
    await updateLocalConfig(options, release, initial);
}

if (
    process.argv[1] &&
    import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
    main().catch((e) => {
        console.error(e.stack);
        process.exitCode = 1;
    });
}
