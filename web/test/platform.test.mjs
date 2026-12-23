// web/platform.js: OS and browser detection from userAgentData, falling back to the user
// agent string. Used for wording only, so a wrong answer costs a wrong tip, not a wrong lock.
//   npm run web:test

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  capturesSystemKeys,
  describePlatform,
  detectPlatform,
  metaSpoilsEscHold,
  readFormFactors,
} from "../platform.js";

const UA = {
  chromeMac:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36",
  chromeWindows:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36",
  chromeLinux:
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36",
  chromeOs:
    "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36",
  chromeAndroid:
    "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Mobile Safari/537.36",
  edgeWindows:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36 Edg/146.0.0.0",
  operaWindows:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36 OPR/130.0.0.0",
  samsungAndroid:
    "Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/29.0 Chrome/136.0.0.0 Mobile Safari/537.36",
  firefoxWindows: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:151.0) Gecko/20100101 Firefox/151.0",
  firefoxLinux: "Mozilla/5.0 (X11; Linux x86_64; rv:151.0) Gecko/20100101 Firefox/151.0",
  firefoxMac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:151.0) Gecko/20100101 Firefox/151.0",
  firefoxAndroid: "Mozilla/5.0 (Android 15; Mobile; rv:151.0) Gecko/151.0 Firefox/151.0",
  safariMac:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.4 Safari/605.1.15",
  safariIphone:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.4 Mobile/15E148 Safari/604.1",
  safariIpadMobileSite:
    "Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.4 Mobile/15E148 Safari/604.1",
  chromeIphone:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/146.0.0.0 Mobile/15E148 Safari/604.1",
  firefoxIpad:
    "Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/151.0 Mobile/15E148 Safari/605.1.15",
  edgeIphone:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 EdgiOS/146.0.0.0 Mobile/15E148 Safari/605.1.15",
};

const uaOnly = (userAgent, maxTouchPoints = 0) => ({ userAgent, maxTouchPoints });
const brands = (...names) => names.map((brand) => ({ brand, version: "146" }));

describe("user agent string fallback", () => {
  const cases = [
    ["chromeMac", 0, { os: "mac", browser: "chrome", engine: "chromium", touch: false, touchFirst: false }],
    ["chromeWindows", 0, { os: "windows", browser: "chrome", engine: "chromium", touch: false, touchFirst: false }],
    ["chromeWindows", 10, { os: "windows", browser: "chrome", engine: "chromium", touch: true, touchFirst: false }],
    ["chromeLinux", 0, { os: "linux", browser: "chrome", engine: "chromium", touch: false, touchFirst: false }],
    ["chromeOs", 0, { os: "chromeos", browser: "chrome", engine: "chromium", touch: false, touchFirst: false }],
    ["chromeAndroid", 5, { os: "android", browser: "chrome", engine: "chromium", touch: true, touchFirst: true }],
    ["edgeWindows", 0, { os: "windows", browser: "edge", engine: "chromium", touch: false, touchFirst: false }],
    ["operaWindows", 0, { os: "windows", browser: "opera", engine: "chromium", touch: false, touchFirst: false }],
    ["samsungAndroid", 5, { os: "android", browser: "samsung", engine: "chromium", touch: true, touchFirst: true }],
    ["firefoxWindows", 0, { os: "windows", browser: "firefox", engine: "gecko", touch: false, touchFirst: false }],
    ["firefoxLinux", 0, { os: "linux", browser: "firefox", engine: "gecko", touch: false, touchFirst: false }],
    ["firefoxMac", 0, { os: "mac", browser: "firefox", engine: "gecko", touch: false, touchFirst: false }],
    ["firefoxAndroid", 5, { os: "android", browser: "firefox", engine: "gecko", touch: true, touchFirst: true }],
    ["safariMac", 0, { os: "mac", browser: "safari", engine: "webkit", touch: false, touchFirst: false }],
    ["safariIphone", 5, { os: "ios", browser: "safari", engine: "webkit", touch: true, touchFirst: true }],
    ["safariIpadMobileSite", 5, { os: "ipados", browser: "safari", engine: "webkit", touch: true, touchFirst: true }],
  ];
  for (const [name, touchPoints, expected] of cases) {
    test(`${name}, ${touchPoints} touch points`, () => {
      assert.deepEqual(detectPlatform(uaOnly(UA[name], touchPoints)), expected);
    });
  }
});

describe("iPad posing as a Mac", () => {
  test("a Mac user agent with a touch screen is an iPad", () => {
    assert.deepEqual(detectPlatform(uaOnly(UA.safariMac, 5)), {
      os: "ipados",
      browser: "safari",
      engine: "webkit",
      touch: true,
      touchFirst: true,
    });
  });

  test("a real Mac reports no touch points and stays a Mac", () => {
    assert.equal(detectPlatform(uaOnly(UA.safariMac, 0)).os, "mac");
    assert.equal(detectPlatform({ userAgent: UA.safariMac }).os, "mac");
    assert.equal(detectPlatform(uaOnly(UA.safariMac, 1)).os, "mac", "one touch point is not an iPad");
  });

  test("Chrome's desktop-site user agent on an iPad is still WebKit on iPadOS", () => {
    const chromeDesktopSite =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/146.0.0.0 Version/26.4 Safari/605.1.15";
    assert.deepEqual(detectPlatform(uaOnly(chromeDesktopSite, 5)), {
      os: "ipados",
      browser: "chrome",
      engine: "webkit",
      touch: true,
      touchFirst: true,
    });
  });

  test("an iPad never counts as capturing system keys, whatever it calls itself", () => {
    assert.equal(capturesSystemKeys(detectPlatform(uaOnly(UA.safariMac, 5))), false);
    assert.equal(capturesSystemKeys(detectPlatform(uaOnly(UA.chromeIphone, 5))), false);
  });
});

describe("every iOS and iPadOS browser is WebKit", () => {
  for (const [name, os, browser] of [
    ["chromeIphone", "ios", "chrome"],
    ["firefoxIpad", "ipados", "firefox"],
    ["edgeIphone", "ios", "edge"],
  ]) {
    test(name, () => {
      const platform = detectPlatform(uaOnly(UA[name], 5));
      assert.deepEqual(platform, { os, browser, engine: "webkit", touch: true, touchFirst: true });
    });
  }
});

describe("userAgentData takes priority", () => {
  test("platform and brands win over a misleading user agent string", () => {
    const platform = detectPlatform({
      userAgent: UA.chromeLinux, // reduced or spoofed
      maxTouchPoints: 0,
      userAgentData: {
        platform: "Windows",
        mobile: false,
        brands: brands("Not;A=Brand", "Chromium", "Microsoft Edge"),
      },
    });
    assert.deepEqual(platform, { os: "windows", browser: "edge", engine: "chromium", touch: false, touchFirst: false });
  });

  for (const [platformName, os] of [
    ["macOS", "mac"],
    ["Windows", "windows"],
    ["Linux", "linux"],
    ["Chrome OS", "chromeos"],
    ["Chromium OS", "chromeos"],
    ["Android", "android"],
  ]) {
    test(`platform "${platformName}"`, () => {
      const platform = detectPlatform({
        userAgent: "",
        userAgentData: { platform: platformName, brands: brands("Chromium", "Google Chrome") },
      });
      assert.equal(platform.os, os);
      assert.equal(platform.browser, "chrome");
      assert.equal(platform.engine, "chromium");
    });
  }

  test("a Chromium Mac with userAgentData is a Mac even with touch points", () => {
    // userAgentData exists only in Chromium, which is not what runs on an iPad.
    const platform = detectPlatform({
      userAgent: UA.chromeMac,
      maxTouchPoints: 5,
      userAgentData: { platform: "macOS", brands: brands("Chromium", "Google Chrome") },
    });
    assert.equal(platform.os, "mac");
  });

  test("unknown Chromium brands (Brave, Vivaldi) are still Chromium", () => {
    const platform = detectPlatform({
      userAgent: UA.chromeWindows,
      userAgentData: { platform: "Windows", brands: brands("Not;A=Brand", "Chromium", "Brave") },
    });
    assert.deepEqual(platform, { os: "windows", browser: "other", engine: "chromium", touch: false, touchFirst: false });
  });

  test("an empty or unknown userAgentData falls back to the user agent string", () => {
    for (const userAgentData of [{}, { platform: "", brands: [] }, { platform: "Unknown", brands: brands("Not;A=Brand") }]) {
      const platform = detectPlatform({ userAgent: UA.firefoxWindows, userAgentData });
      assert.deepEqual(platform, { os: "windows", browser: "firefox", engine: "gecko", touch: false, touchFirst: false });
    }
  });
});

describe("nothing to go on", () => {
  test("missing or empty navigator gives unknowns instead of throwing", () => {
    const unknown = { os: "unknown", browser: "other", engine: "unknown", touch: false, touchFirst: false };
    assert.deepEqual(detectPlatform({}), unknown);
    assert.deepEqual(detectPlatform(null), unknown);
    assert.deepEqual(detectPlatform({ userAgent: "curl/8.0" }), unknown);
    assert.equal(capturesSystemKeys(unknown), false);
  });
});

describe("capturesSystemKeys", () => {
  const captures = (name, touchPoints = 0) => capturesSystemKeys(detectPlatform(uaOnly(UA[name], touchPoints)));

  test("Chromium on Windows, Linux and ChromeOS", () => {
    assert.equal(captures("chromeWindows"), true);
    assert.equal(captures("edgeWindows"), true);
    assert.equal(captures("chromeLinux"), true);
    assert.equal(captures("chromeOs"), true);
  });

  test("not Chromium on macOS or Android: the system keeps its own shortcuts there", () => {
    assert.equal(captures("chromeMac"), false);
    assert.equal(captures("chromeAndroid", 5), false);
  });

  test("not other engines, which have no system keyboard lock", () => {
    assert.equal(captures("firefoxWindows"), false);
    assert.equal(captures("firefoxLinux"), false);
    assert.equal(captures("safariMac"), false);
  });
});

describe("touch-first devices: a phone or tablet, whatever OS it says it is", () => {
  const coarse = (query) => ({ matches: query === "(pointer: coarse)" });
  const fine = () => ({ matches: false });
  const chromium = (platform, extra = {}) => ({ platform, brands: brands("Chromium", "Google Chrome"), ...extra });
  /** Android Chrome asking for desktop sites: a desktop Linux user agent, with a touch screen. */
  const androidDesktopSite = { userAgent: UA.chromeLinux, maxTouchPoints: 5 };

  test("Android Chrome sending the desktop Linux user agent: coarse primary pointer, so no Strong", () => {
    const p = detectPlatform(androidDesktopSite, { matchMedia: coarse });
    assert.deepEqual(p, { os: "linux", browser: "chrome", engine: "chromium", touch: true, touchFirst: true });
    assert.equal(capturesSystemKeys(p), false);
  });

  test("the same when userAgentData says Linux or Chrome OS (Android's desktop mode)", () => {
    for (const name of ["Linux", "Chrome OS"]) {
      const nav = { ...androidDesktopSite, userAgentData: chromium(name, { mobile: false }) };
      const p = detectPlatform(nav, { matchMedia: coarse });
      assert.equal(p.touchFirst, true, name);
      assert.equal(capturesSystemKeys(p), false, name);
    }
  });

  test("userAgentData.mobile says phone even when nothing else does", () => {
    const nav = { userAgent: UA.chromeLinux, maxTouchPoints: 0, userAgentData: chromium("Linux", { mobile: true }) };
    const p = detectPlatform(nav, { matchMedia: fine });
    assert.equal(p.touchFirst, true);
    assert.equal(capturesSystemKeys(p), false);
    // Only a real true counts.
    for (const mobile of [false, undefined, "true", 1]) {
      const other = { ...nav, userAgentData: chromium("Linux", { mobile }) };
      assert.equal(detectPlatform(other, { matchMedia: fine }).touchFirst, false, String(mobile));
    }
  });

  test("form factors, once the browser has told them", () => {
    const nav = { userAgent: UA.chromeLinux, maxTouchPoints: 5 };
    for (const [formFactors, expected] of [
      [["Mobile"], true],
      [["Tablet"], true],
      [["tablet"], true],
      [["Desktop", "Tablet"], true],
      [["Desktop", "Mobile"], true],
      [["XR"], true],
      [["Desktop"], false],
      [["Desktop", "XR"], false],
      [[], false],
      [undefined, false],
      ["Mobile", false], // not a list: ignored
    ]) {
      const p = detectPlatform(nav, { matchMedia: fine, formFactors });
      assert.equal(p.touchFirst, expected, JSON.stringify(formFactors));
      assert.equal(capturesSystemKeys(p), !expected, JSON.stringify(formFactors));
    }
  });

  test("ChromeOS, Linux and Windows laptops with a touch screen keep a fine primary pointer and stay Strong", () => {
    for (const name of ["chromeOs", "chromeLinux", "chromeWindows"]) {
      const p = detectPlatform(uaOnly(UA[name], 10), { matchMedia: fine });
      assert.equal(p.touch, true, name);
      assert.equal(p.touchFirst, false, name);
      assert.equal(capturesSystemKeys(p), true, name);
    }
  });

  test("the same laptop folded into a tablet (coarse primary pointer) does not", () => {
    for (const name of ["chromeOs", "chromeWindows"]) {
      const p = detectPlatform(uaOnly(UA[name], 10), { matchMedia: coarse });
      assert.equal(p.touchFirst, true, name);
      assert.equal(capturesSystemKeys(p), false, name);
    }
  });

  test("with no hint given the window's own matchMedia is asked; an explicit null asks nothing", () => {
    const nav = uaOnly(UA.chromeLinux, 5);
    assert.equal(detectPlatform(nav).touchFirst, false, "node has no matchMedia");
    globalThis.matchMedia = coarse;
    try {
      assert.equal(detectPlatform(nav).touchFirst, true);
      assert.equal(detectPlatform(nav, { formFactors: ["Desktop"] }).touchFirst, true);
      assert.equal(detectPlatform(nav, { matchMedia: null }).touchFirst, false);
    } finally {
      delete globalThis.matchMedia;
    }
  });

  test("a coarse pointer without a touch screen (a TV remote, a games console) is not touch-first", () => {
    const p = detectPlatform(uaOnly(UA.chromeLinux, 0), { matchMedia: coarse });
    assert.equal(p.touchFirst, false);
  });

  test("iOS, iPadOS and Android are touch-first by name, with or without a matchMedia to ask", () => {
    const named = [
      ["safariIphone", 5],
      ["safariIpadMobileSite", 5],
      ["chromeAndroid", 5],
      ["safariMac", 5], // an iPad posing as a Mac
      ["firefoxAndroid", 0],
    ];
    for (const [name, points] of named) {
      for (const hints of [{}, { matchMedia: fine }, { matchMedia: null }]) {
        assert.equal(detectPlatform(uaOnly(UA[name], points), hints).touchFirst, true, name);
      }
    }
  });

  test("a matchMedia that is missing, throws or answers nonsense counts as not coarse", () => {
    const nav = uaOnly(UA.chromeLinux, 5);
    const broken = [
      null,
      undefined,
      "yes",
      () => {
        throw new Error("boom");
      },
      () => null,
      () => ({}),
      () => ({ matches: "true" }),
    ];
    for (const matchMedia of broken) {
      let p;
      assert.doesNotThrow(() => {
        p = detectPlatform(nav, { matchMedia });
      });
      assert.equal(p.touchFirst, false);
      assert.equal(capturesSystemKeys(p), true);
    }
  });

  test("a navigator whose getters throw gives unknowns, not an exception", () => {
    const hostile = {
      get userAgent() {
        throw new Error("boom");
      },
    };
    assert.deepEqual(detectPlatform(hostile), {
      os: "unknown",
      browser: "other",
      engine: "unknown",
      touch: false,
      touchFirst: false,
    });
    const halfHostile = {
      userAgent: UA.chromeWindows,
      get userAgentData() {
        throw new Error("boom");
      },
    };
    assert.equal(detectPlatform(halfHostile).os, "unknown");
  });
});

describe("readFormFactors", () => {
  const withValues = (values) => ({
    userAgentData: {
      getHighEntropyValues(hints) {
        assert.deepEqual(hints, ["formFactors"]);
        return typeof values === "function" ? values() : Promise.resolve(values);
      },
    },
  });

  test("returns what the browser reports", async () => {
    assert.deepEqual(await readFormFactors(withValues({ formFactors: ["Tablet"] })), ["Tablet"]);
    assert.deepEqual(await readFormFactors(withValues({ formFactors: ["Desktop", 7] })), ["Desktop", "7"]);
  });

  test("resolves to an empty list wherever the answer is missing, odd, rejected or thrown", async () => {
    const cases = [
      null,
      {},
      { userAgentData: {} },
      withValues({}),
      withValues(null),
      withValues({ formFactors: "Tablet" }),
      withValues(() => Promise.reject(new Error("NotAllowedError"))),
      withValues(() => {
        throw new Error("boom");
      }),
    ];
    for (const nav of cases) assert.deepEqual(await readFormFactors(nav), []);
  });
});

describe("metaSpoilsEscHold: where a held Cmd hides key-ups", () => {
  test("Apple systems only; the Windows and Super keys are ignored, and so is anything unknown", () => {
    for (const os of ["mac", "ipados", "ios"]) assert.equal(metaSpoilsEscHold({ os }), true, os);
    for (const os of ["windows", "linux", "chromeos", "android", "unknown"]) {
      assert.equal(metaSpoilsEscHold({ os }), false, os);
    }
  });

  test("as detected: a Mac and an iPad that calls itself a Mac, but not Windows", () => {
    assert.equal(metaSpoilsEscHold(detectPlatform(uaOnly(UA.safariMac, 0))), true);
    assert.equal(metaSpoilsEscHold(detectPlatform(uaOnly(UA.safariMac, 5))), true);
    assert.equal(metaSpoilsEscHold(detectPlatform(uaOnly(UA.chromeWindows, 0))), false);
  });
});

describe("describePlatform: the About dialog's wording", () => {
  const CASES = [
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36", "Windows", "Chrome 146 (Chromium)"],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36 Edg/145.0.0.0", "Windows", "Edge 145 (Chromium)"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15", "macOS", "Safari 26.1 (WebKit)"],
    ["Mozilla/5.0 (X11; Linux x86_64; rv:145.0) Gecko/20100101 Firefox/145.0", "Linux", "Firefox 145 (Gecko)"],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/146.0.0.0 Mobile/15E148 Safari/604.1", "iOS", "Chrome 146 (WebKit)"],
    ["", "unknown", "unknown"],
  ];
  for (const [userAgent, system, browser] of CASES) {
    test(`${system}: ${browser}`, () => {
      const nav = { userAgent, maxTouchPoints: 0 };
      assert.deepEqual(describePlatform(detectPlatform(nav, { matchMedia: null }), nav), { system, browser });
    });
  }

  test("a Chromium browser that hides its name", () => {
    const nav = { userAgent: "x", userAgentData: { platform: "macOS", brands: [{ brand: "Chromium" }] } };
    assert.deepEqual(describePlatform(detectPlatform(nav, { matchMedia: null }), nav), {
      system: "macOS",
      browser: "Chromium-based browser",
    });
  });
});
