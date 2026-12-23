// Browser and OS detection for the web build.
//
// Use this for wording and tips only ("Cmd" or "Ctrl", Guided Access or app pinning) and
// for the one fact no API reports: whether the OS lets a keyboard lock see system keys.
// Which lock API to call is decided by feature detection in lock.js, never from here.

/**
 * @typedef {"mac" | "windows" | "linux" | "chromeos" | "android" | "ios" | "ipados" | "unknown"} Os
 * @typedef {"chrome" | "edge" | "opera" | "samsung" | "firefox" | "safari" | "other"} Browser
 * @typedef {"chromium" | "gecko" | "webkit" | "unknown"} Engine
 * @typedef {{
 *   os: Os, browser: Browser, engine: Engine,
 *   touch: boolean,       // has a touch screen at all
 *   touchFirst: boolean,  // a phone or tablet: touch is the main input, a keyboard is a guest
 * }} Platform
 */

/** @returns {Os | null} */
function osFromUaData(platformName) {
  switch (String(platformName ?? "").toLowerCase()) {
    case "macos":
      return "mac";
    case "windows":
      return "windows";
    case "linux":
      return "linux";
    case "chrome os":
    case "chromium os":
      return "chromeos";
    case "android":
      return "android";
    case "ios":
      return "ios";
    default:
      return null;
  }
}

/** @returns {Os} */
function osFromUa(ua, touchPoints) {
  // Order matters: iPhone UAs say "like Mac OS X", Android and ChromeOS UAs say "Linux".
  if (/\b(?:iPhone|iPod)\b/.test(ua)) return "ios";
  if (/\biPad\b/.test(ua)) return "ipados";
  if (/\bAndroid\b/.test(ua)) return "android";
  if (/\bWindows\b/.test(ua)) return "windows";
  if (/\bCrOS\b/.test(ua)) return "chromeos";
  if (/\bMacintosh\b|\bMac OS X\b/.test(ua)) {
    // iPadOS Safari asks for desktop sites by default and then sends a Mac user agent.
    // No Mac has a touch screen, so more than one touch point gives the iPad away.
    return touchPoints > 1 ? "ipados" : "mac";
  }
  if (/\bLinux\b|\bX11\b/.test(ua)) return "linux";
  return "unknown";
}

/** @returns {{ browser: Browser, engine: Engine } | null} */
function browserFromUaData(brands) {
  if (!Array.isArray(brands) || brands.length === 0) return null;
  const names = brands.map((b) => String(b?.brand ?? "").toLowerCase());
  const has = (needle) => names.some((n) => n.includes(needle));
  /** @type {Browser | null} */
  let browser = null;
  if (has("edge")) browser = "edge";
  else if (has("opera")) browser = "opera";
  else if (has("samsung")) browser = "samsung";
  else if (has("google chrome")) browser = "chrome";
  if (!browser && !has("chromium")) return null;
  // Only Chromium ships userAgentData; unknown brands (Brave, Vivaldi) are still Chromium.
  return { browser: browser ?? "other", engine: "chromium" };
}

/** @returns {{ browser: Browser, engine: Engine }} */
function browserFromUa(ua, os) {
  if (os === "ios" || os === "ipados") {
    // Every browser on iOS and iPadOS is WebKit underneath, whatever its name.
    /** @type {Browser} */
    let browser = "other";
    if (/\bCriOS\//.test(ua)) browser = "chrome";
    else if (/\bFxiOS\//.test(ua)) browser = "firefox";
    else if (/\bEdgiOS\//.test(ua)) browser = "edge";
    else if (/\bSafari\//.test(ua)) browser = "safari";
    return { browser, engine: "webkit" };
  }
  if (/\bEdg(?:A|e)?\//.test(ua)) return { browser: "edge", engine: "chromium" };
  if (/\bOPR\//.test(ua)) return { browser: "opera", engine: "chromium" };
  if (/\bSamsungBrowser\//.test(ua)) return { browser: "samsung", engine: "chromium" };
  if (/\bFirefox\//.test(ua)) return { browser: "firefox", engine: "gecko" };
  if (/\b(?:Chrome|Chromium)\//.test(ua)) return { browser: "chrome", engine: "chromium" };
  if (/\bSafari\//.test(ua)) return { browser: "safari", engine: "webkit" };
  if (/\bAppleWebKit\//.test(ua)) return { browser: "other", engine: "webkit" };
  return { browser: "other", engine: "unknown" };
}

/** Form factors (userAgentData high-entropy "formFactors") that are not a desk or a lap. */
function handheldFormFactor(formFactors) {
  if (!Array.isArray(formFactors) || formFactors.length === 0) return false;
  const names = formFactors.map((f) => String(f).toLowerCase());
  return names.includes("mobile") || names.includes("tablet") || !names.includes("desktop");
}

function coarsePrimaryPointer(matchMedia) {
  try {
    return typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches === true;
  } catch {
    return false;
  }
}

/**
 * Never throws: a hostile or half-filled navigator gives "unknown", not an exception.
 * @param {any} [nav] navigator, or a stand-in with userAgent, userAgentData, maxTouchPoints
 * @param {{ matchMedia?: ((query: string) => any) | null, formFactors?: string[] }} [hints]
 *   matchMedia: defaults to the window's. formFactors: from readFormFactors(), once it answers.
 * @returns {Platform}
 */
export function detectPlatform(nav = globalThis.navigator, hints = {}) {
  try {
    return detect(nav, hints);
  } catch {
    return { os: "unknown", browser: "other", engine: "unknown", touch: false, touchFirst: false };
  }
}

function detect(nav, hints) {
  const ua = String(nav?.userAgent ?? "");
  const touchPoints = Number(nav?.maxTouchPoints) || 0;
  const uaData = nav?.userAgentData;
  const os = osFromUaData(uaData?.platform) ?? osFromUa(ua, touchPoints);
  const { browser, engine } = browserFromUaData(uaData?.brands) ?? browserFromUa(ua, os);
  const matchMedia =
    "matchMedia" in hints
      ? hints.matchMedia
      : typeof globalThis.matchMedia === "function"
        ? (query) => globalThis.matchMedia(query)
        : null;
  // The OS name alone is not enough: Android Chrome asking for desktop sites sends
  // "X11; Linux x86_64", and its desktop mode reports the platform as Linux or Chrome OS.
  // So also ask how the device is used. A laptop with a touch screen keeps a fine primary
  // pointer (trackpad or mouse); a phone or tablet has a coarse one.
  const touchFirst =
    os === "ios" ||
    os === "ipados" ||
    os === "android" ||
    uaData?.mobile === true ||
    handheldFormFactor(hints.formFactors) ||
    (touchPoints > 0 && coarsePrimaryPointer(matchMedia));
  return { os, browser, engine, touch: touchPoints > 0, touchFirst };
}

/**
 * The device's form factors ("Desktop", "Mobile", "Tablet", ...), where the browser tells:
 * Chromium only, and only asynchronously. Resolves to [] anywhere else; never rejects.
 * @param {any} [nav]
 * @returns {Promise<string[]>}
 */
export async function readFormFactors(nav = globalThis.navigator) {
  try {
    const values = await nav.userAgentData.getHighEntropyValues(["formFactors"]);
    const list = values?.formFactors;
    return Array.isArray(list) ? list.map(String) : [];
  } catch {
    return [];
  }
}

/**
 * True where a granted navigator.keyboard.lock() is expected to capture system keys such as
 * Alt+Tab: Chromium installs a low-level hook on Windows, Linux and ChromeOS. Its macOS hook
 * is a stub, so Cmd+Tab and Spotlight get through there. Never on a phone or tablet, whatever
 * OS it claims to be: the keys that matter there are gestures and buttons no page sees.
 * Anything unknown counts as false.
 * @param {Platform} platform
 */
export function capturesSystemKeys(platform) {
  return (
    platform.engine === "chromium" &&
    !platform.touchFirst &&
    (platform.os === "windows" || platform.os === "linux" || platform.os === "chromeos")
  );
}

/**
 * True where a held Cmd key spoils an Esc hold (lock.js metaRule): Apple's systems deliver no
 * key-up for other keys while Cmd is down, so a hold could seem to go on after Esc is let go.
 * iOS is included: it takes the same keyboards as iPadOS. Elsewhere the Windows or Super key
 * does not do this, and is ignored.
 * @param {Platform} platform
 */
export function metaSpoilsEscHold(platform) {
  return platform.os === "mac" || platform.os === "ipados" || platform.os === "ios";
}

/** @type {Record<Os, string>} */
const OS_NAMES = {
  mac: "macOS",
  windows: "Windows",
  linux: "Linux",
  chromeos: "ChromeOS",
  android: "Android",
  ios: "iOS",
  ipados: "iPadOS",
  unknown: "unknown",
};

/** @type {Record<Browser, [name: string, version: RegExp | null]>} */
const BROWSERS = {
  chrome: ["Chrome", /\b(?:Chrome|CriOS)\/(\d+)/],
  edge: ["Edge", /\bEdg(?:A|e|iOS)?\/(\d+)/],
  opera: ["Opera", /\bOPR\/(\d+)/],
  samsung: ["Samsung Internet", /\bSamsungBrowser\/(\d+)/],
  firefox: ["Firefox", /\b(?:Firefox|FxiOS)\/(\d+)/],
  safari: ["Safari", /\bVersion\/(\d+(?:\.\d+)?)/],
  other: ["", null],
};

const ENGINE_NAMES = { chromium: "Chromium", gecko: "Gecko", webkit: "WebKit", unknown: "" };

/**
 * The About dialog's "Running on" values, such as "macOS" and "Safari 26.1 (WebKit)".
 * @param {Platform} platform
 * @param {any} [nav]
 * @returns {{ system: string, browser: string }}
 */
export function describePlatform(platform, nav = globalThis.navigator) {
  const [name, pattern] = BROWSERS[platform.browser];
  const version = pattern?.exec(String(nav?.userAgent ?? ""))?.[1];
  const engine = ENGINE_NAMES[platform.engine];
  let browser = name && version ? `${name} ${version}` : name;
  if (engine) browser = browser ? `${browser} (${engine})` : `${engine}-based browser`;
  return { system: OS_NAMES[platform.os], browser: browser || "unknown" };
}
