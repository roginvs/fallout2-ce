import { DEBUG_BUILD, WEB_COMMIT_HASH } from "./buildinfo.mjs";

const COPY_LIMIT_BYTES = 1024 * 1024;

/** Snapshot values as text so the log does not retain game objects. */
function formatValue(/** @type {any} */ value) {
    if (typeof value === "string") return value;
    if (value instanceof Error) return value.stack || String(value);
    const seen = new WeakSet();
    try {
        return (
            JSON.stringify(value, (_key, item) => {
                if (item instanceof Error) return item.stack || String(item);
                if (typeof item === "bigint") return `${item}n`;
                if (item && typeof item === "object") {
                    if (seen.has(item)) return "[Circular]";
                    seen.add(item);
                }
                return item;
            }) ?? String(value)
        );
    } catch {
        return "[Unserializable value]";
    }
}

function installDebugLogs() {
    /** @type {string[]} */
    const entries = [];
    const timers = new Map();
    const counters = new Map();
    let recording = false;
    function record(/** @type {string} */ level, /** @type {any[]} */ args) {
        if (recording) return;
        recording = true;
        try {
            entries.push(
                `[${new Date().toISOString()}] [${level}] ${args.map(formatValue).join(" ")}\n`,
            );
        } finally {
            recording = false;
        }
    }

    for (const method of [
        "log",
        "debug",
        "info",
        "warn",
        "error",
        "trace",
        "assert",
        "dir",
        "dirxml",
        "table",
        "group",
        "groupCollapsed",
        "groupEnd",
        "clear",
        "time",
        "timeLog",
        "timeEnd",
        "count",
        "countReset",
    ]) {
        const output = /** @type {any} */ (console);
        const original = output[method];
        if (typeof original !== "function") continue;
        /** @param {...any} args */
        const wrapped = (...args) => {
            if (method === "assert") {
                if (!args[0]) record(method, args.slice(1));
            } else if (method === "trace") {
                record(method, [...args, new Error("console.trace").stack]);
            } else if (method.startsWith("time")) {
                const label = String(args[0] ?? "default");
                if (method === "time") {
                    if (!timers.has(label))
                        timers.set(label, performance.now());
                } else {
                    const start = timers.get(label);
                    record(method, [
                        label,
                        start === undefined
                            ? "Timer does not exist"
                            : `${(performance.now() - start).toFixed(3)} ms`,
                        ...args.slice(1),
                    ]);
                    if (method === "timeEnd") timers.delete(label);
                }
            } else if (method === "count" || method === "countReset") {
                const label = String(args[0] ?? "default");
                const count =
                    method === "countReset"
                        ? 0
                        : (counters.get(label) ?? 0) + 1;
                counters.set(label, count);
                record(method, [`${label}: ${count}`]);
            } else {
                // console.clear only clears DevTools, never this session's log.
                record(method, args);
            }
            return original.apply(console, args);
        };
        output[method] = wrapped;
    }

    window.addEventListener(
        "error",
        (/** @type {Event} */ event) => {
            if (event instanceof ErrorEvent) {
                record("uncaught", [
                    event.error || event.message,
                    `${event.filename}:${event.lineno}:${event.colno}`,
                ]);
            } else if (event.target instanceof Element) {
                record("resource error", [
                    event.target.tagName,
                    event.target.getAttribute("src") ||
                        event.target.getAttribute("href"),
                ]);
            }
        },
        true,
    );
    window.addEventListener("unhandledrejection", (event) => {
        record("unhandledrejection", [event.reason]);
    });
    navigator.serviceWorker?.addEventListener("message", (event) => {
        try {
            const data = JSON.parse(event.data);
            if (data.type === "debug-log") {
                record(`service worker ${data.level}`, [data.message]);
            }
        } catch {
            // Other service worker messages have their own handlers.
        }
    });

    function buildLogText() {
        let engineLog = "[debug.log is not available yet]";
        try {
            if (typeof FS !== "undefined") {
                engineLog = FS.readFile("debug.log", { encoding: "utf8" });
            }
        } catch {
            // The engine may not have created its file yet. Console logs still work.
        }
        return `Fallout web debug log\nBuild: ${WEB_COMMIT_HASH}\nURL: ${location.href}\nBrowser: ${navigator.userAgent}\nExported: ${new Date().toISOString()}\n\n=== Console / JavaScript ===\n${entries.join("")}\n=== Engine debug.log ===\n${engineLog}\n`;
    }

    function downloadLog(/** @type {Blob} */ blob) {
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = `fallout-debug-${new Date().toISOString().replace(/[:.]/g, "-")}.log`;
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
    }

    const panel = document.createElement("div");
    panel.id = "debug_logs_buttons";
    // Keep the controls inside the element used for fullscreen.
    (document.getElementById("container") || document.body).append(panel);

    /**
     * @param {string} id
     * @param {string} label
     * @param {string} title
     * @param {(blob: Blob, text: string) => Promise<string>} action returns feedback text
     */
    function addButton(id, label, title, action) {
        const button = document.createElement("button");
        button.id = id;
        button.type = "button";
        button.textContent = label;
        button.title = title;
        button.setAttribute("aria-live", "polite");
        panel.append(button);
        for (const name of [
            "pointerdown",
            "pointerup",
            "mousedown",
            "mouseup",
            "keydown",
            "keyup",
        ]) {
            button.addEventListener(name, (event) => event.stopPropagation());
        }
        button.addEventListener("click", async (event) => {
            event.stopPropagation();
            button.disabled = true;
            try {
                const text = buildLogText();
                const blob = new Blob([text], {
                    type: "text/plain;charset=utf-8",
                });
                button.textContent = await action(blob, text);
            } catch (error) {
                console.error("Unable to export debug logs", error);
                button.textContent = "Не удалось сохранить логи";
            } finally {
                button.disabled = false;
                setTimeout(() => {
                    button.textContent = label;
                }, 2500);
            }
        });
    }

    addButton(
        "debug_copy_logs",
        "Скопировать логи",
        "До 1 МиБ — в буфер обмена, больше — скачать .log",
        async (blob, text) => {
            if (
                blob.size <= COPY_LIMIT_BYTES &&
                navigator.clipboard?.writeText
            ) {
                try {
                    await navigator.clipboard.writeText(text);
                    return "Логи скопированы";
                } catch {
                    // Clipboard permission can be denied; download the same full log.
                }
            }
            downloadLog(blob);
            return "Логи скачаны";
        },
    );
    addButton(
        "debug_download_logs",
        "Скачать логи",
        "Скачать логи файлом .log",
        async (blob) => {
            downloadLog(blob);
            return "Логи скачаны";
        },
    );
}

// Match the other URL overrides: the build type supplies the default.
const logParams = new URLSearchParams(window.location.search);
const logsEnabled =
    (logParams.get("debug_logs") ?? (DEBUG_BUILD ? "1" : "0")) === "1";
if (logsEnabled) installDebugLogs();
