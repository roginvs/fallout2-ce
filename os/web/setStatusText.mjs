/**
 * @param {string | null} text
 * @param {{ log?: boolean }} [options] - set log=false to update UI only (no console.info)
 */
export function setStatusText(text, { log = true } = {}) {
    if (log) {
        console.info(`Status: ${text}`);
    }
    const statusTextEl = document.getElementById("status_text");
    if (!statusTextEl) {
        throw new Error(`Element not found`);
    }
    statusTextEl.innerHTML = text || "";
    statusTextEl.style.opacity = `${text ? 1 : 0}`;
}
