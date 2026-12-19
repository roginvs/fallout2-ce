import { expect, test } from "@playwright/test";

// These tests exercise the real menu and IndexedDB without loading WASM/game data.
const hidden = {
    name: "Hidden demo",
    folder: "HiddenDemo",
    lang: "en",
    gameType: "demo",
    links: [],
    filesVersion: "",
    hiddenFromMainList: true,
};
const publicGame = {
    name: "Public demo",
    folder: "PublicDemo",
    lang: "en",
    gameType: "demo",
    links: [],
    filesVersion: "1",
};

async function setup(
    page,
    { saved = false, lookup = "normal", older = false } = {},
) {
    await page.goto("/tests/harness.html");
    await page.evaluate(
        async ({ hidden, publicGame, saved, lookup, older }) => {
            // loadJs resolves injected scripts against the document URL.
            document.head.insertAdjacentHTML("beforeend", '<base href="/">');
            document.body.innerHTML = '<div id="menu_content"></div>';
            const { configuration } = await import("/config.mjs");
            configuration.games.splice(
                0,
                configuration.games.length,
                hidden,
                publicGame,
                ...(older ? [{ ...publicGame, folder: "OlderDemo" }] : []),
            );
            if (saved) {
                await new Promise((resolve, reject) => {
                    const req = indexedDB.open("/HiddenDemo/data/SAVEGAME", 21);
                    req.onupgradeneeded = () =>
                        req.result.createObjectStore("FILE_DATA");
                    req.onerror = () => reject(req.error);
                    req.onsuccess = () => {
                        const db = req.result;
                        const tx = db.transaction("FILE_DATA", "readwrite");
                        const bytes = new Int8Array(100);
                        bytes.set(
                            new TextEncoder().encode("FALLOUT SAVE FILE"),
                        );
                        bytes.set(new TextEncoder().encode("Demo save"), 0x3d);
                        tx.objectStore("FILE_DATA").put(
                            {
                                contents: bytes,
                                timestamp: new Date(),
                                mode: 0o100644,
                            },
                            "/HiddenDemo/data/SAVEGAME/SLOT01/SAVE.DAT",
                        );
                        tx.oncomplete = () => {
                            db.close();
                            resolve();
                        };
                        tx.onerror = () => reject(tx.error);
                    };
                });
            }
            if (lookup !== "normal") {
                const realOpen = indexedDB.open.bind(indexedDB);
                indexedDB.open = (name, version) => {
                    if (name !== "/HiddenDemo/data/SAVEGAME")
                        return realOpen(name, version);
                    const proxy = {
                        result: null,
                        error: null,
                        onerror: null,
                        onsuccess: null,
                        onupgradeneeded: null,
                    };
                    window.releaseHiddenLookup = () => {
                        if (lookup === "fail") {
                            proxy.error = new DOMException(
                                "Test save lookup failure",
                                "UnknownError",
                            );
                            proxy.onerror();
                            return;
                        }
                        const req = realOpen(name, version);
                        req.onupgradeneeded = (event) => {
                            proxy.result = req.result;
                            proxy.onupgradeneeded?.(event);
                        };
                        req.onerror = () => {
                            proxy.error = req.error;
                            proxy.onerror();
                        };
                        req.onsuccess = () => {
                            proxy.result = req.result;
                            proxy.onsuccess();
                        };
                    };
                    return proxy;
                };
            }
            window.testMenu = await import("/mainmenu.mjs");
        },
        { hidden, publicGame, saved, lookup, older },
    );
}

async function render(page, hash = "#/en") {
    await page.evaluate((hash) => {
        window.location.hash = hash;
        document.getElementById("menu_content").innerHTML = "";
        window.testMenu.renderMenu();
    }, hash);
}

const card = (page) =>
    page
        .locator(".game_menu")
        .filter({ has: page.locator("#start_HiddenDemo") });

test("unknown/empty saves never reveal a hidden game or displace its public version", async ({
    page,
}) => {
    await setup(page, { lookup: "delay" });
    await page.evaluate(() => {
        window.hiddenFlashed = false;
        new MutationObserver(() => {
            const button = document.getElementById("start_HiddenDemo");
            if (
                button &&
                getComputedStyle(button.closest(".game_menu")).display !==
                    "none"
            ) {
                window.hiddenFlashed = true;
            }
        }).observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
        });
    });
    await render(page);
    await expect(page.locator("#start_PublicDemo")).toBeVisible();
    await expect(card(page)).toBeHidden();
    await expect(page.locator("#show_all_games")).toHaveCount(0);
    await page.evaluate(() => window.releaseHiddenLookup());
    await expect(page.locator("#game_slots_HiddenDemo .game_slot")).toHaveCount(
        10,
    );
    await expect(card(page)).toBeHidden();
    expect(await page.evaluate(() => window.hiddenFlashed)).toBe(false);
});

test("all versions preserves hidden status while showing public older versions", async ({
    page,
}) => {
    await setup(page, { older: true });
    await render(page);
    await expect(page.locator("#start_PublicDemo")).toBeVisible();
    await expect(page.locator("#start_OlderDemo")).toBeHidden();
    await expect(page.locator("#show_all_games")).toBeVisible();
    await render(page, "#/en/all");
    await expect(page.locator("#start_OlderDemo")).toBeVisible();
    await expect(page.locator("#game_slots_HiddenDemo .game_slot")).toHaveCount(
        10,
    );
    await expect(card(page)).toBeHidden();
});

test("a real save reveals the hidden game in both lists; deleting it hides it again", async ({
    page,
}) => {
    await setup(page, { saved: true });
    for (const hash of ["#/en", "#/en/all"]) {
        await render(page, hash);
        await expect(card(page)).toBeVisible();
        await expect(page.locator("#game_slots_HiddenDemo")).toContainText(
            "Demo save",
        );
    }
    await page.evaluate(
        () =>
            new Promise((resolve, reject) => {
                const req = indexedDB.open("/HiddenDemo/data/SAVEGAME", 21);
                req.onsuccess = () => {
                    const db = req.result;
                    const tx = db.transaction("FILE_DATA", "readwrite");
                    tx.objectStore("FILE_DATA").clear();
                    tx.oncomplete = () => {
                        db.close();
                        resolve();
                    };
                    tx.onerror = () => reject(tx.error);
                };
                req.onerror = () => reject(req.error);
            }),
    );
    await render(page, "#/en/all");
    await expect(page.locator("#game_slots_HiddenDemo .game_slot")).toHaveCount(
        10,
    );
    await expect(card(page)).toBeHidden();
});

test("direct link works without saves, then the ordinary list hides the game", async ({
    page,
}) => {
    await setup(page);
    await render(page, "#/HiddenDemo");
    await expect(card(page)).toBeVisible();
    await expect(page.locator("#start_PublicDemo")).toHaveCount(0);
    await render(page);
    await expect(page.locator("#start_PublicDemo")).toBeVisible();
    await expect(page.locator("#game_slots_HiddenDemo .game_slot")).toHaveCount(
        10,
    );
    await expect(card(page)).toBeHidden();
});

test("save lookup errors keep the card hidden without an unhandled rejection", async ({
    page,
}) => {
    const errors = [];
    const warnings = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (msg) => {
        if (msg.type() === "warning") warnings.push(msg.text());
    });
    await setup(page, { lookup: "fail" });
    await render(page);
    await expect(page.locator("#start_PublicDemo")).toBeVisible();
    await page.evaluate(() => window.releaseHiddenLookup());
    await expect
        .poll(() =>
            warnings.some((text) =>
                text.includes("Unable to read saves for HiddenDemo"),
            ),
        )
        .toBe(true);
    await expect(card(page)).toBeHidden();
    expect(errors).toEqual([]);
});
