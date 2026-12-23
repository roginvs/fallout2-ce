import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";

async function openLogger(page, debug = true, query = "") {
    await page.route("**/buildinfo.mjs", (route) =>
        route.fulfill({
            contentType: "text/javascript",
            body: `export const DEBUG_BUILD = ${debug}; export const WEB_COMMIT_HASH = "test-build";`,
        }),
    );
    await page.goto("/tests/harness.html" + query);
    await page.evaluate(async () => {
        document.body.innerHTML = '<div id="container"></div>';
        window.originalConsoleLog = console.log;
        window.copiedLogs = [];
        Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: { writeText: async (text) => window.copiedLogs.push(text) },
        });
        await import("/debugLogs.mjs");
    });
}

for (const [debug, query, enabled] of [
    [false, "", false],
    [false, "?debug_logs=0", false],
    [false, "?debug_logs=1", true],
    [true, "", true],
    [true, "?debug_logs=0", false],
    [true, "?debug_logs=1", true],
]) {
    test(`log control: debug=${debug}, query=${query || "default"}`, async ({
        page,
    }) => {
        await openLogger(page, debug, query);
        await expect(page.locator("#debug_copy_logs")).toHaveCount(
            enabled ? 1 : 0,
        );
        expect(
            await page.evaluate(
                () => console.log === window.originalConsoleLog,
            ),
        ).toBe(!enabled);
        if (enabled) {
            await page.evaluate(() => console.info("URL override log probe"));
            await page.locator("#debug_copy_logs").click();
            expect(await page.evaluate(() => window.copiedLogs[0])).toContain(
                "URL override log probe",
            );
        }
    });
}

test("copy retains console snapshots, errors, timers and the latest engine log", async ({
    page,
}) => {
    const forwarded = [];
    page.on("console", (message) => forwarded.push(message.text()));
    await openLogger(page);
    await page.evaluate(() => {
        const object = { state: "before" };
        object.self = object;
        console.log("startup", object, 12n);
        object.state = "after";
        console.debug("debug message");
        console.info("info message");
        console.warn("warning message");
        console.error(new Error("engine stderr"));
        console.trace("trace message");
        console.assert(false, "failed assertion");
        console.assert(true, "successful assertion");
        console.count("ticks");
        console.count("ticks");
        console.time("load");
        console.timeEnd("load");
        console.clear();
        window.dispatchEvent(
            new ErrorEvent("error", {
                message: "uncaught exception",
                error: new Error("uncaught exception"),
                filename: "engine.js",
                lineno: 42,
                colno: 7,
            }),
        );
        window.dispatchEvent(
            new PromiseRejectionEvent("unhandledrejection", {
                reason: new Error("rejected promise"),
                promise: Promise.resolve(),
            }),
        );
        window.FS = { readFile: () => "latest engine file contents" };
        navigator.serviceWorker.dispatchEvent(
            new MessageEvent("message", {
                data: JSON.stringify({
                    type: "debug-log",
                    level: "info",
                    message: "worker startup",
                }),
            }),
        );
        window.gameClicks = 0;
        document.addEventListener("click", () => window.gameClicks++);
    });
    await page
        .getByRole("button", { name: "Скопировать логи", exact: true })
        .click();
    await expect(page.locator("#debug_copy_logs")).toHaveText(
        "Логи скопированы",
    );
    const log = await page.evaluate(() => window.copiedLogs[0]);
    for (const text of [
        "test-build",
        '"state":"before"',
        "[Circular]",
        "12n",
        "debug message",
        "info message",
        "warning message",
        "engine stderr",
        "trace message",
        "failed assertion",
        "ticks: 2",
        "[timeEnd] load",
        "[clear]",
        "uncaught exception",
        "engine.js:42:7",
        "rejected promise",
        "=== Engine debug.log ===\nlatest engine file contents",
        "[service worker info] worker startup",
    ])
        expect(log).toContain(text);
    expect(log).not.toContain('"state":"after"');
    expect(log).not.toContain("successful assertion");
    expect(forwarded.some((text) => text.includes("startup"))).toBe(true);
    expect(await page.evaluate(() => window.gameClicks)).toBe(0);
    await expect(
        page.locator("#debug_logs_buttons > #debug_copy_logs"),
    ).toBeVisible();
    await expect(
        page.locator("#container > #debug_logs_buttons > #debug_download_logs"),
    ).toBeVisible();
});

test("logs can be copied before the engine creates its filesystem", async ({
    page,
}) => {
    await openLogger(page);
    await page.evaluate(() => console.log("early startup failure"));
    await page.locator("#debug_copy_logs").click();
    expect(await page.evaluate(() => window.copiedLogs[0])).toContain(
        "early startup failure",
    );
});

test("the log button remains usable inside the fullscreen game container", async ({
    page,
}) => {
    await openLogger(page);
    await page.evaluate(() => {
        const enter = document.createElement("button");
        enter.id = "enter_fullscreen";
        enter.textContent = "Fullscreen";
        enter.onclick = () => {
            window.fullscreenReady = document
                .getElementById("container")
                .requestFullscreen();
        };
        document.body.append(enter);
    });
    await page.locator("#enter_fullscreen").click();
    await page.evaluate(() => window.fullscreenReady);
    expect(await page.evaluate(() => document.fullscreenElement?.id)).toBe(
        "container",
    );
    await expect(page.locator("#debug_copy_logs")).toBeVisible();
    await page.locator("#debug_copy_logs").click();
    await expect(page.locator("#debug_copy_logs")).toHaveText(
        "Логи скопированы",
    );
});

test("exports larger than 1 MiB download a complete file, measured in UTF-8 bytes", async ({
    page,
}) => {
    await openLogger(page);
    await page.evaluate(() => {
        window.FS = {
            readFile: () => "я".repeat(600_000) + "END-OF-ENGINE-LOG",
        };
        console.log("console before large engine log");
    });
    const downloadReady = page.waitForEvent("download");
    await page.locator("#debug_copy_logs").click();
    const download = await downloadReady;
    expect(download.suggestedFilename()).toMatch(/^fallout-debug-.*\.log$/);
    const file = await readFile(await download.path(), "utf8");
    expect(file).toContain("console before large engine log");
    expect(file).toContain("я".repeat(600_000) + "END-OF-ENGINE-LOG");
    expect(await page.evaluate(() => window.copiedLogs.length)).toBe(0);
    await expect(page.locator("#debug_copy_logs")).toHaveText("Логи скачаны");
});

for (const mode of ["denied", "unavailable"]) {
    test(`clipboard ${mode} falls back to downloading the same log`, async ({
        page,
    }) => {
        await openLogger(page);
        await page.evaluate((mode) => {
            console.log("keep this message");
            Object.defineProperty(navigator, "clipboard", {
                value:
                    mode === "unavailable"
                        ? undefined
                        : {
                              writeText: async () => {
                                  throw new DOMException(
                                      "Denied",
                                      "NotAllowedError",
                                  );
                              },
                          },
            });
        }, mode);
        const downloadReady = page.waitForEvent("download");
        await page.locator("#debug_copy_logs").click();
        const download = await downloadReady;
        expect(await readFile(await download.path(), "utf8")).toContain(
            "keep this message",
        );
        await expect(page.locator("#debug_copy_logs")).toHaveText(
            "Логи скачаны",
        );
    });
}
