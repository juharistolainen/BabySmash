// Offline support and installing BabySmash as an app.
//
// registerServiceWorker(): registers sw.js once the page has loaded. Quietly does nothing
// where service workers are unavailable (plain http on another host, old browsers).
//
// setupInstall(): the Install button and the Safari steps in the grown-up controls.
// Installing gives BabySmash its own window without tabs or an address bar; Baby Lock
// works the same either way, so nothing here should promise a stronger keyboard lock.

const DISPLAY_MODES = ["fullscreen", "standalone", "minimal-ui", "window-controls-overlay"];

/**
 * True when this page runs as an installed app rather than in a browser tab.
 * @param {any} [win]
 */
export function isInstalled(win = globalThis.window) {
  try {
    // iPhone and iPad home-screen apps.
    if (win?.navigator?.standalone === true) return true;
    if (typeof win?.matchMedia !== "function") return false;
    return DISPLAY_MODES.some((mode) => win.matchMedia(`(display-mode: ${mode})`)?.matches === true);
  } catch {
    return false;
  }
}

/**
 * Registers sw.js after the load event, so it never competes with the first paint.
 * @param {any} [win]
 */
export function registerServiceWorker(win = globalThis.window) {
  const container = win?.navigator?.serviceWorker;
  if (!win?.isSecureContext || typeof container?.register !== "function") return;
  const register = () => {
    try {
      // Relative to the page, which sits at the site root next to sw.js.
      // updateViaCache "none": update checks always ask the server for sw.js.
      Promise.resolve(container.register("sw.js", { scope: "./", updateViaCache: "none" })).catch(
        () => {},
      );
    } catch {
      // Offline support is a bonus; the page works without it.
    }
  };
  if (win.document?.readyState === "complete") register();
  else win.addEventListener("load", register, { once: true });
}

/**
 * The manual steps for Safari, which has no install prompt a page can trigger.
 * @param {import("./platform.js").Platform} platform
 */
export function safariInstallSteps(platform) {
  if (platform?.browser !== "safari") return "";
  if (platform.os === "ios" || platform.os === "ipados") {
    return "To install: tap Share, then Add to Home Screen.";
  }
  if (platform.os === "mac") return "To install: choose File > Add to Dock.";
  return "";
}

/**
 * Wires the Install button and the Safari hint. Call render() whenever Baby Lock turns on
 * or off: nothing install-related shows while it is on.
 * @param {{
 *   button: HTMLElement,
 *   hint: HTMLElement,
 *   platform: () => import("./platform.js").Platform,
 *   isLocked: () => boolean,
 *   win?: any,
 * }} options
 * @returns {{ render: () => void }}
 */
export function setupInstall({ button, hint, platform, isLocked, win = globalThis.window }) {
  let installed = isInstalled(win);
  /** @type {any} the deferred beforeinstallprompt event, usable once */
  let deferred = null;

  function render() {
    const locked = isLocked();
    button.hidden = installed || locked || deferred === null;
    const steps = installed || deferred !== null ? "" : safariInstallSteps(platform());
    if (hint.textContent !== steps) hint.textContent = steps;
    hint.hidden = locked || steps === "";
  }

  win?.addEventListener?.("beforeinstallprompt", (/** @type {any} */ event) => {
    // Always suppress the browser's own banner or mini-infobar: it could pop up over a
    // locked page. The grown-up controls' button is the only way to install.
    event.preventDefault();
    deferred = event;
    render();
  });

  win?.addEventListener?.("appinstalled", () => {
    installed = true;
    deferred = null;
    render();
  });

  button.addEventListener("click", async () => {
    if (deferred === null || isLocked()) return;
    const event = deferred;
    // The prompt can be shown once per event; the browser sends a new event if needed.
    deferred = null;
    render();
    try {
      await event.prompt();
      await event.userChoice;
    } catch {
      // Dismissed or refused: nothing to undo.
    }
  });

  render();
  return { render };
}
