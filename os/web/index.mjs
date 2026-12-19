import "./debugLogs.mjs";
import {
    addBackquoteAsEscape,
    addPointerLockWorkaround,
    addRightMouseButtonWorkaround,
} from "./hotkeys_and_workarounds.mjs";
import "./pako.mjs";
import "./onscreen_keyboard.mjs";
import { setErrorState } from "./setErrorState.mjs";
import { renderMenu } from "./mainmenu.mjs";
import { loadEmscripten } from "./wasm.mjs";
import { removeOldCache } from "./gamecache.mjs";
import { registerServiceWorker } from "./service_worker_manager.mjs";

window.addEventListener("error", (err) => {
    console.info("error", err, err?.error);
    console.info(
        `Error is: ${err?.error?.name}: ${err?.error?.message} ${err?.error?.stack}`,
    );
    setErrorState(err?.error);
});
window.addEventListener("unhandledrejection", (err) => {
    console.info("unhandledrejection", err);
    console.info(
        `Reason is: ${err.reason?.name}: ${err.reason?.message} ${err.reason?.stack}`,
    );
});

// Load site integrations after debug capture is installed, before the engine.
const customScript = document.createElement("script");
customScript.src = "./custom.js";
customScript.async = true;
customScript.crossOrigin = "anonymous";
document.head.append(customScript);

await loadEmscripten();

addRightMouseButtonWorkaround();
addBackquoteAsEscape();
// addPointerLockWorkaround();

renderMenu();

removeOldCache();

registerServiceWorker();
