// Adversarial tests for web/lock.js and web/platform.js: hand-written attack sequences, a
// seeded state-machine fuzzer, and a measurement of how often mashing gets through the corner
// button's two-step unlock. A fake browser models what real ones do (Esc leaving plain
// fullscreen, the long-Esc exit under keyboard lock, Esc leaving pointer lock, late or hostile
// API answers, reloads, hit-testing of the corner and Unlock buttons), and an oracle written
// from the parent-safety rules checks every step:
//   R1 an unmodified Esc held 2s, the corner held 2s, or corner-then-Unlock always unlocks,
//      exactly once, and locking again works
//   R2 nothing else unlocks: mashing, short Esc, repeats, multi-touch, sliding fingers.
//      Ctrl+Esc and Alt+Esc are ordinary holds; on macOS, iPadOS and iOS Meta refuses or ends
//      an Esc hold, elsewhere it is ignored. An Esc hold ends when fullscreen turns on while
//      keyboard lock is not granted (pending counts as not), and holding again works
//   R3 a fullscreen loss unlocks exactly when an unmodified Esc hold seen by the page is still
//      on, is at least 1s old, and the page is visible
//   R4 after a fullscreen or pointer-lock loss without unlock nothing is requested for 4s;
//      after that the next key or tap asks again; Esc never asks. A fullscreen grant landing
//      in the quiet time is handed back (it may count as a loss) and never loops
//   R5 the level shown is the level achieved; never Strong on a touch-first device
//   R6 every layer is released on unlock, and late fullscreen or pointer-lock grants are given
//      back unless the parent has since asked for fullscreen or locked again
//   R7 a reload while locked comes back locked and unlockable
//   R8 pointer lock only after keyboard lock was granted and a real key press was seen, in
//      fullscreen, and never from a press that starts on the corner or Unlock button. A grant
//      during a corner hold or while the Unlock button is due or showing is handed back and
//      the hold goes on. 20s without a trusted key event releases it (no quiet time), and it
//      is not asked for again before a new real key press
//   R9 platform detection never throws
// Reproduce a fuzz failure: FUZZ_PROFILE=<name> FUZZ_SEED=<seed> npm run web:test
// Search wider: FUZZ_RUNS, FUZZ_STEPS, FUZZ_IGNORE=<rule,rule>, MASH_HOURS.
// Mutation runs: LOCK_JS=/path/to/copy/of/lock.js (and PLATFORM_JS) point the suite elsewhere.
//   npm run web:test

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";

const lockModule = process.env.LOCK_JS ? pathToFileURL(process.env.LOCK_JS).href : "../lock.js";
const platformModule = process.env.PLATFORM_JS ? pathToFileURL(process.env.PLATFORM_JS).href : "../platform.js";
const { createBabyLock, LOCK_STORAGE_KEY } = await import(lockModule);
const { capturesSystemKeys, detectPlatform, metaSpoilsEscHold } = await import(platformModule);

// The rules' numbers, written down here rather than read from the code under test.
const HOLD_MS = 2000;
const BROWSER_ESC_MIN = 1000;
const QUIET_MS = 4000;
const CONFIRM_WAIT = 2500;
const KEY_IDLE = 20000;
const CONFIRM_WINDOW = 15000;
const STALE_MS = 3000;

// ---------------------------------------------------------------------------
// Deterministic randomness

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (rng, list) => list[Math.floor(rng() * list.length)];
const int = (rng, lo, hi) => lo + Math.floor(rng() * (hi - lo + 1));
const flush = () => new Promise((resolve) => setImmediate(resolve));

function named(name) {
  const error = new Error(name);
  error.name = name;
  return error;
}

// ---------------------------------------------------------------------------
// Fake DOM

class FakeTarget {
  listeners = [];
  static capture(opts) {
    return typeof opts === "boolean" ? opts : Boolean(opts?.capture);
  }
  addEventListener(type, fn, opts) {
    const capture = FakeTarget.capture(opts);
    if (this.listeners.some((l) => l.type === type && l.fn === fn && l.capture === capture)) return;
    this.listeners.push({ type, fn, capture, opts });
  }
  removeEventListener(type, fn, opts) {
    const capture = FakeTarget.capture(opts);
    this.listeners = this.listeners.filter((l) => !(l.type === type && l.fn === fn && l.capture === capture));
  }
  dispatch(type, props = {}) {
    const event = {
      type,
      isTrusted: true,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      ...props,
    };
    for (const l of [...this.listeners]) if (l.type === type) l.fn(event);
    return event;
  }
}

class FakeEl extends FakeTarget {
  constructor(name, parent) {
    super();
    this.name = name;
    this.parent = parent;
  }
  contains(node) {
    for (let n = node; n; n = n.parent) if (n === this) return true;
    return false;
  }
  releasePointerCapture() {}
}

function makeClock(start = 10_000) {
  let t = start;
  let id = 0;
  const q = new Map();
  return {
    now: () => t,
    setTimeout(fn, ms) {
      q.set(++id, { at: t + Math.max(0, Number(ms) || 0), fn, seq: id });
      return id;
    },
    clearTimeout: (i) => void q.delete(i),
    advance(ms) {
      const end = t + ms;
      // A timer that keeps rescheduling itself at the same instant would hang the suite.
      let fired = 0;
      for (;;) {
        if (++fired > 100_000) throw new Error(`timer storm: over 100000 timers fired at t=${t}`);
        let n = null;
        for (const [i, x] of q) {
          if (x.at <= end && (!n || x.at < n.x.at || (x.at === n.x.at && x.seq < n.x.seq))) n = { i, x };
        }
        if (!n) break;
        q.delete(n.i);
        t = n.x.at;
        n.x.fn();
      }
      t = end;
    },
  };
}

function makeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => void map.set(k, String(v)),
    removeItem: (k) => void map.delete(k),
  };
}

/** Screen layouts, from style.css: corner 4rem at 1rem from top right; Unlock button left. */
const SCREENS = {
  desktop: { w: 1280, h: 800, corner: [1280 - 16 - 64, 16, 64, 64], confirm: [16, 400 - 28, 88, 56] },
  phone: { w: 390, h: 844, corner: [390 - 16 - 64, 16, 64, 64], confirm: [16, 278 - 28, 88, 56] },
  tablet: { w: 1024, h: 1366, corner: [1024 - 16 - 64, 16, 64, 64], confirm: [16, 683 - 28, 88, 56] },
};
const inRect = ([x, y, w, h], px, py) => px >= x && px < x + w && py >= y && py < y + h;

const UAS = {
  chromeWin:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36",
  chromeMac:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36",
  chromeOs:
    "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36",
  chromeLinux:
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36",
  safariMac:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.4 Safari/605.1.15",
  firefoxLinux: "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0",
  iphone:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.4 Mobile/15E148 Safari/604.1",
};
const chromeBrands = [{ brand: "Chromium", version: "146" }, { brand: "Google Chrome", version: "146" }];

/**
 * Browser profiles. Modes per API: grant | reject | throw | hang | late (a later step settles
 * it) | none (no promise) | missing | random (a mode per call).
 * longEsc: ms of Esc hold after which a keyboard-locked fullscreen leaves by itself.
 * truthCaptures: whether the device really lets a keyboard lock take system keys (the fact
 * Strong rests on), decided here from what the device is, not from platform.js.
 */
const PROFILES = {
  chromeWin: { ua: UAS.chromeWin, uaData: { platform: "Windows", brands: chromeBrands, mobile: false }, touchPoints: 0, screen: "desktop", kb: "grant", fs: "grant", pointer: "grant", wake: "grant", longEsc: 1500, truthCaptures: true, truthMetaSpoils: false },
  chromeMac: { ua: UAS.chromeMac, uaData: { platform: "macOS", brands: chromeBrands, mobile: false }, touchPoints: 0, screen: "desktop", kb: "grant", fs: "grant", pointer: "grant", wake: "grant", longEsc: 1500, truthCaptures: false, truthMetaSpoils: true },
  chromebookTouch: { ua: UAS.chromeOs, uaData: { platform: "Chrome OS", brands: chromeBrands, mobile: false }, touchPoints: 10, screen: "desktop", kb: "late", fs: "grant", pointer: "late", wake: "late", longEsc: 1500, truthCaptures: true, truthMetaSpoils: false },
  safariNew: { ua: UAS.safariMac, touchPoints: 0, screen: "desktop", kb: "missing", fs: "grant", knowsOption: true, pointer: "grant", wake: "grant", longEsc: 1500, truthCaptures: false, truthMetaSpoils: true },
  firefoxOld: { ua: UAS.firefoxLinux, touchPoints: 0, screen: "desktop", kb: "missing", fs: "grant", pointer: "grant", wake: "missing", truthCaptures: false, truthMetaSpoils: false },
  ipadAsMac: { ua: UAS.safariMac, touchPoints: 5, coarse: true, screen: "tablet", kb: "missing", fs: "grant", knowsOption: true, pointer: "missing", wake: "grant", longEsc: 1500, truthCaptures: false, truthMetaSpoils: true },
  iphone: { ua: UAS.iphone, touchPoints: 5, coarse: true, screen: "phone", kb: "missing", fs: "missing", pointer: "missing", wake: "missing", truthCaptures: false, truthMetaSpoils: true },
  // Android Chrome in desktop mode says Linux; the keyboard API is there and grants.
  androidDesktopLinux: { ua: UAS.chromeLinux, uaData: { platform: "Linux", brands: chromeBrands, mobile: false }, touchPoints: 5, coarse: true, screen: "tablet", kb: "grant", fs: "grant", pointer: "missing", wake: "grant", longEsc: 1500, truthCaptures: false, truthMetaSpoils: false },
  // Same tablet with a mouse paired (fine primary pointer); only the form factor tells.
  androidTabletMouse: { ua: UAS.chromeOs, uaData: { platform: "Chrome OS", brands: chromeBrands, mobile: false }, formFactors: ["Tablet"], touchPoints: 5, coarse: false, screen: "tablet", kb: "grant", fs: "grant", pointer: "grant", wake: "grant", longEsc: 1500, truthCaptures: false, truthMetaSpoils: false },
  hostile: { ua: UAS.chromeWin, uaData: { platform: "Windows", brands: chromeBrands, mobile: false }, touchPoints: 10, screen: "desktop", kb: "random", fs: "random", pointer: "random", wake: "random", knowsOption: "random", longEsc: 1500, hostile: true, truthCaptures: true, truthMetaSpoils: false },
};
const HOSTILE_MODES = ["grant", "grant", "reject", "throw", "hang", "late", "late", "none"];

/** Rules to leave out while hunting past known defects: FUZZ_IGNORE=a,b */
const FUZZ_IGNORE = (process.env.FUZZ_IGNORE ?? "").split(",").filter(Boolean);

// ---------------------------------------------------------------------------
// One page load of the fake browser

function loadPage(world) {
  const { profile, clock, model } = world;
  const brng = mulberry32((Math.imul(world.seed, 2654435761) ^ Math.imul(world.pageCount + 1, 7919)) >>> 0);
  world.pageCount += 1;
  const page = { dead: false, exiting: null };
  const mode = (kind) => (profile[kind] === "random" ? pick(brng, HOSTILE_MODES) : profile[kind]);
  const geo = SCREENS[profile.screen];
  const win = new FakeTarget();
  const doc = new FakeTarget();
  const root = new FakeEl("html", null);
  const stage = new FakeEl("stage", root);
  const corner = new FakeEl("corner", stage);
  const confirm = new FakeEl("confirm", stage);
  doc.documentElement = root;
  doc.fullscreenElement = null;
  doc.pointerLockElement = null;
  doc.visibilityState = "visible";
  const knowsOption = profile.knowsOption === "random" ? brng() < 0.5 : Boolean(profile.knowsOption);
  const optionValues = profile.hostile && brng() < 0.3 ? ["system"] : ["browser"];
  const activationApi = profile.hostile ? brng() < 0.8 : true;
  // Some browsers keep the implicit touch capture: no pointerleave, only moves.
  const keepsCapture = brng() < 0.5;
  const activation = { isActive: false };
  const b = {
    win, doc, root, stage, corner, confirm, geo, activation,
    fsCalls: [], ptrCalls: [],
    pendingFs: [], pendingKb: [], pendingPointer: [], pendingWake: [],
    fsEnters: 0, fsEnteredInQuiet: false, ptrSince: 0, ptrGrantWhileUnlocking: false,
    kbLocked: false, kbEpoch: 0, fsOptionLock: false, fsGen: 0, sentinels: [],
    trustedKeySeen: false, press: null, exitThrew: false, pageExitingPointer: false,
  };
  page.browser = b;
  b.keepsCapture = keepsCapture;
  page.browserTimer = (fn, ms) => clock.setTimeout(() => page.dead || fn(), ms);

  /** What a pointer at (x, y) lands on: the rendering rules of app.js. */
  b.hitTest = (x, y) => {
    const s = page.lock.status();
    if (s.locked && s.confirm?.ready && inRect(geo.confirm, x, y)) return confirm;
    if (s.locked && !s.pointerLocked && inRect(geo.corner, x, y)) return corner;
    return stage;
  };
  doc.elementFromPoint = (x, y) => b.hitTest(x, y);

  /** A loss the browser caused (not the page): starts the quiet time if the lock is still on. */
  const lossHappened = () => {
    if (world.model.locked) world.model.quietUntil = clock.now() + QUIET_MS;
  };

  b.dropPointer = () => {
    if (!doc.pointerLockElement) return;
    doc.pointerLockElement = null;
    b.ptrGrantWhileUnlocking = false;
    doc.dispatch("pointerlockchange");
    lossHappened();
  };

  b.enterFullscreen = (optionLock) => {
    if (doc.fullscreenElement) return;
    b.fsOptionLock = optionLock;
    b.fsGen += 1;
    const m = world.model;
    const kbGranted = page.lock.status().keyboard === "api";
    b.fsEnteredInQuiet = m.locked && clock.now() < m.quietUntil;
    b.fsEnters += 1;
    doc.fullscreenElement = root;
    b.exitThrew = false;
    doc.dispatch("fullscreenchange");
    // The page can no longer see that Esc's key-up: the hold ends; holding again must work.
    if (m.locked && !kbGranted) m.escT = null;
  };
  /** why: "browser-esc" | "esc-tap" | "other" | "hidden" | "page" */
  b.exitFullscreen = (why) => {
    if (!doc.fullscreenElement) return;
    const now = clock.now();
    const m = world.model;
    const wasLocked = m.locked;
    const visible = doc.visibilityState === "visible";
    // R3, from the page's side: the Esc hold it can see, its age, and visibility.
    const mustUnlock = wasLocked && m.escT !== null && now - m.escT >= BROWSER_ESC_MIN && visible;
    doc.fullscreenElement = null;
    b.fsOptionLock = false;
    b.fsEnteredInQuiet = false;
    // Chromium drops pointer lock together with fullscreen.
    b.dropPointer();
    const prev = page.exiting;
    page.exiting = why;
    doc.dispatch("fullscreenchange");
    page.exiting = prev;
    if (wasLocked) {
      if (mustUnlock) world.expect(!m.locked, "R3-held-esc-exit-did-not-unlock", `fullscreen lost (${why}) with Esc held ${now - m.escT}ms, still locked`);
      // Any exit that leaves the page locked is a loss, also a late one from our own
      // exitFullscreen() that lands after the parent has locked again.
      lossHappened();
    }
  };

  /** Every fullscreen request: R4 (quiet, never on Esc) and the fake's own answer. */
  if (profile.fs !== "missing") {
    root.requestFullscreen = (opts) => {
      const req = { at: clock.now(), settled: false, optionLock: false };
      b.fsCalls.push(req);
      if (world.model.locked && !world.model.parentFs) {
        world.expect(clock.now() >= world.model.quietUntil, "R4-request-during-quiet", `fullscreen requested ${world.model.quietUntil - clock.now()}ms before the quiet time ends`);
        world.expect(!world.model.inEsc, "R4-esc-requests", "Esc asked for fullscreen");
      }
      if (knowsOption && opts) {
        const v = opts.keyboardLock;
        if (v !== undefined && !optionValues.includes(v)) {
          req.settled = true;
          return Promise.reject(new TypeError("invalid keyboardLock"));
        }
        req.optionLock = v !== undefined;
      }
      const m = mode("fs");
      if (m === "throw") {
        req.settled = true;
        throw named("NotAllowedError");
      }
      if (activationApi && !activation.isActive) {
        req.settled = true;
        return Promise.reject(named("NotAllowedError"));
      }
      activation.isActive = false;
      const grant = () => {
        req.settled = true;
        if (!page.dead) b.enterFullscreen(req.optionLock);
      };
      switch (m) {
        case "grant":
          return Promise.resolve().then(grant);
        case "reject":
          req.settled = true;
          return Promise.reject(named("NotAllowedError"));
        case "hang":
          return new Promise(() => undefined);
        case "none":
          Promise.resolve().then(grant);
          return undefined;
        default: {
          let settle;
          const p = new Promise((res, rej) => {
            settle = (ok) => {
              if (ok) {
                grant();
                res();
              } else {
                req.settled = true;
                rej(named("NotAllowedError"));
              }
            };
          });
          b.pendingFs.push(settle);
          return p;
        }
      }
    };
  }
  doc.fullscreenEnabled = profile.fs !== "missing";
  doc.exitFullscreen = () => {
    if (profile.hostile && brng() < 0.2) {
      b.exitThrew = true;
      throw named("InvalidStateError");
    }
    return Promise.resolve().then(() => page.dead || b.exitFullscreen("page"));
  };

  if (profile.pointer !== "missing") {
    root.requestPointerLock = () => {
      const now = clock.now();
      const req = { at: now, settled: false };
      b.ptrCalls.push(req);
      const m0 = world.model;
      // R8: only with keyboard lock granted, a real key seen, in fullscreen, off the buttons.
      world.expect(b.kbLocked, "R8-pointer-without-keyboard-lock", "pointer lock asked for without a granted keyboard lock");
      world.expect(b.trustedKeySeen, "R8-pointer-without-key", "pointer lock asked for before any real key press");
      world.expect(Boolean(doc.fullscreenElement), "R8-pointer-outside-fullscreen", "pointer lock asked for outside fullscreen");
      world.expect(!(b.press && (b.press === corner || b.press === confirm)), "R8-pointer-from-corner", "pointer lock asked for by a press on the corner or Unlock button");
      world.expect(m0.locked, "R8-pointer-while-unlocked", "pointer lock asked for while unlocked");
      world.expect(!m0.needKey, "R8-pointer-after-idle-without-key", "pointer lock asked for again after the idle release, with no new key press");
      if (m0.locked) world.expect(now >= m0.quietUntil, "R4-request-during-quiet", `pointer lock requested ${m0.quietUntil - now}ms before the quiet time ends`);
      const md = mode("pointer");
      if (md === "throw") {
        req.settled = true;
        throw named("NotAllowedError");
      }
      const allowed = !activationApi || activation.isActive || (profile.pointerInFullscreen && doc.fullscreenElement);
      if (!allowed || md === "reject") {
        req.settled = true;
        return Promise.reject(named("NotAllowedError"));
      }
      const grant = () => {
        req.settled = true;
        if (page.dead || doc.pointerLockElement) return;
        const m = world.model;
        const t = clock.now();
        b.ptrGrantWhileUnlocking =
          m.locked && (m.touchT !== null || (m.confirmAt !== null && t - m.confirmAt <= CONFIRM_WAIT + CONFIRM_WINDOW));
        b.ptrSince = t;
        doc.pointerLockElement = root;
        doc.dispatch("pointerlockchange");
      };
      if (md === "hang") return new Promise(() => undefined);
      if (md === "none") {
        Promise.resolve().then(grant);
        return undefined;
      }
      if (md === "late") {
        let settle;
        const p = new Promise((res, rej) => {
          settle = (ok) => {
            if (ok) {
              grant();
              res();
            } else {
              req.settled = true;
              rej(named("NotAllowedError"));
            }
          };
        });
        b.pendingPointer.push(settle);
        return p;
      }
      return Promise.resolve().then(grant);
    };
  }
  doc.exitPointerLock = () => {
    if (!doc.pointerLockElement) return;
    const m = world.model;
    // Released by the page for key idleness: no new request before a real key press.
    if (m.locked && clock.now() - Math.max(m.lastKeyAt, b.ptrSince) >= KEY_IDLE) m.needKey = true;
    doc.pointerLockElement = null;
    b.ptrGrantWhileUnlocking = false;
    doc.dispatch("pointerlockchange");
  };

  const nav = { userAgent: profile.ua, maxTouchPoints: profile.touchPoints };
  if (profile.uaData) nav.userAgentData = profile.uaData;
  if (activationApi) nav.userActivation = activation;
  if (profile.kb !== "missing") {
    nav.keyboard = {
      lock() {
        const m = mode("kb");
        if (m === "throw") throw named("InvalidStateError");
        let settle;
        let done = false;
        const epoch = b.kbEpoch + 1;
        const p = new Promise((res, rej) => {
          settle = (ok) => {
            // unlock() cancelled it, or it has answered already.
            if (done) return;
            if (epoch !== b.kbEpoch) {
              done = true;
              rej(named("AbortError"));
              return;
            }
            done = true;
            b.pendingKb = b.pendingKb.filter((s) => s !== settle);
            if (ok) {
              b.kbLocked = true;
              res();
            } else {
              b.kbLocked = false;
              rej(named("NotAllowedError"));
            }
          };
        });
        // Spec: a newer lock() aborts a pending older one (AbortError, no change of state).
        const older = b.pendingKb;
        b.kbEpoch += 1;
        for (const o of older) o(false);
        b.pendingKb = [settle];
        if (m === "grant" || m === "none") Promise.resolve().then(() => settle(true));
        else if (m === "reject") Promise.resolve().then(() => settle(false));
        return p;
      },
      unlock() {
        // Spec: unlock() also cancels a pending lock(), which then never takes effect.
        b.kbLocked = false;
        b.kbEpoch += 1;
        for (const o of b.pendingKb) o(false);
        b.pendingKb = [];
        if (profile.hostile && brng() < 0.2) throw named("InvalidStateError");
      },
    };
  }
  if (profile.wake !== "missing") {
    nav.wakeLock = {
      request() {
        const m = mode("wake");
        if (m === "throw") throw named("NotAllowedError");
        const sentinel = new FakeTarget();
        sentinel.released = false;
        sentinel.release = () => {
          if (!sentinel.released) {
            sentinel.released = true;
            sentinel.dispatch("release");
          }
          return Promise.resolve();
        };
        const grant = () => {
          b.sentinels.push(sentinel);
          return sentinel;
        };
        if (m === "reject") return Promise.reject(named("NotAllowedError"));
        if (m === "hang") return new Promise(() => undefined);
        if (m === "late") {
          let settle;
          const p = new Promise((res, rej) => {
            settle = (ok) => (ok ? res(grant()) : rej(named("NotAllowedError")));
          });
          b.pendingWake.push(settle);
          return p;
        }
        return Promise.resolve(grant());
      },
    };
  }

  win.isSecureContext = true;
  win.history = { state: null, pushState(s) { this.state = s; }, replaceState(s) { this.state = s; } };
  win.console = { error: () => undefined };
  win.reportError = () => undefined;
  b.nav = nav;

  // As app.js: the platform, refined by matchMedia and form factors, decides systemKeys.
  const matchMedia = (q) => ({ matches: q === "(pointer: coarse)" && Boolean(profile.coarse) });
  const platform = detectPlatform(nav, { matchMedia, formFactors: profile.formFactors ?? [] });
  page.platform = platform;
  page.lock = createBabyLock({
    window: win,
    document: doc,
    navigator: nav,
    // A reloaded page's JS is gone: its timers never fire and it cannot touch storage.
    storage: {
      getItem: (k) => (page.dead ? null : world.storage.getItem(k)),
      setItem: (k, v) => void (page.dead || world.storage.setItem(k, v)),
      removeItem: (k) => void (page.dead || world.storage.removeItem(k)),
    },
    now: clock.now,
    setTimeout: (fn, ms) => clock.setTimeout(() => page.dead || fn(), ms),
    clearTimeout: clock.clearTimeout,
    systemKeys: () => capturesSystemKeys(platform),
    metaRule: () => metaSpoilsEscHold(platform),
    onUnlock: (why) => world.onUnlock(page, why),
  });
  page.lock.wireCorner(corner, confirm);
  page.baseline = { win: win.listeners.length, doc: doc.listeners.length };
  void model;
  return page;
}

// ---------------------------------------------------------------------------
// World: oracle model, actions, invariants

function freshModel() {
  return {
    locked: false,
    escDownAt: null, // physical
    escPressId: 0,
    escT: null, // the page has seen an unmodified Esc down, unbroken, since
    touchT: null, // { id, at }: the corner hold the rules say is running
    cornerSince: new Map(), // pointerId -> time it went down on the corner, while still on it
    down: new Map(), // pointerId -> { ptype, x, y, target }
    confirmAt: null, // corner activated at, nothing in between since
    quietUntil: 0,
    mouseSeen: false,
    parentFs: false, // the parent asked for fullscreen since the last unlock
    metaDown: false,
    lastKeyAt: -Infinity, // last trusted key event
    needKey: false, // pointer lock released for key idleness: a new real key press is due
    flushedBefore: true,
    inEsc: false,
  };
}

function makeWorld(profileName, seed) {
  const profile = PROFILES[profileName];
  const world = {
    profileName,
    profile,
    seed,
    clock: makeClock(),
    storage: makeStorage(),
    pageCount: 0,
    violations: [],
    trace: [],
    unlocks: [],
    model: freshModel(),
  };
  world.expect = (ok, rule, detail) => {
    if (!ok && !FUZZ_IGNORE.includes(rule)) {
      world.violations.push({ rule, detail, step: world.trace.length, t: world.clock.now() });
    }
  };
  world.onUnlock = (page, why) => {
    if (page.dead) return;
    const m = world.model;
    const now = world.clock.now();
    world.unlocks.push(why);
    world.expect(m.locked, "R1-unlock-more-than-once", `onUnlock(${why}) while already unlocked`);
    let ok = false;
    if (why === "esc-hold") ok = m.escT !== null && now - m.escT >= HOLD_MS;
    else if (why === "touch-hold") ok = m.touchT !== null && now - m.touchT.at >= HOLD_MS;
    else if (why === "browser-esc") {
      ok = page.exiting !== null && m.escT !== null && now - m.escT >= BROWSER_ESC_MIN && page.browser.doc.visibilityState === "visible";
    } else if (why === "confirm") {
      ok = m.confirmAt !== null && now - m.confirmAt >= CONFIRM_WAIT && now - m.confirmAt <= CONFIRM_WAIT + CONFIRM_WINDOW;
    }
    const rule = why === "browser-esc" ? "R3-loss-unlocked-without-held-esc" : "R2-accidental-unlock";
    world.expect(ok, rule, `unlocked by ${why} at t=${now}; Esc hold ${m.escT === null ? "none" : now - m.escT + "ms"}, corner hold ${m.touchT === null ? "none" : now - m.touchT.at + "ms"}, corner pressed ${m.confirmAt === null ? "never" : now - m.confirmAt + "ms ago"}, exit ${page.exiting}`);
    m.locked = false;
    m.escT = null;
    m.touchT = null;
    m.confirmAt = null;
    m.quietUntil = 0;
    m.mouseSeen = false;
    // A Fullscreen request of the parent's own that is still unanswered stays theirs.
    m.parentFs = page.browser.fsCalls.some((r) => r.parent && !r.settled);
  };
  world.page = loadPage(world);
  world.page.lock.restore();
  return world;
}

function releaseAll(world) {
  // Focus or visibility loss: the page will not see the key-ups and pointer-ups.
  const m = world.model;
  m.escDownAt = null;
  m.escT = null;
  m.down.clear();
  m.cornerSince.clear();
  m.touchT = null;
  m.confirmAt = null;
  m.metaDown = false;
}

function pageKeyUpOnly(world, key) {
  pageKey(world, "keyup", key);
}

function pageKey(world, type, key, mods = {}) {
  const { page, model, clock } = world;
  const b = page.browser;
  if (type === "keydown" && key !== "Escape") b.activation.isActive = true;
  if (type === "keydown" && mods.isTrusted !== false) b.trustedKeySeen = true;
  if (model.metaDown) mods = { ...mods, metaKey: true };
  if (mods.isTrusted !== false) {
    model.lastKeyAt = clock.now();
    if (type === "keydown") model.needKey = false;
  }
  b.win.dispatch(type, { key, code: key === " " ? "Space" : key, repeat: false, metaKey: false, ctrlKey: false, altKey: false, ...mods });
  if (!model.locked) return;
  const spoils = world.profile.truthMetaSpoils;
  const meta = spoils && (key === "Meta" || Boolean(mods.metaKey));
  if (meta) model.escT = null;
  if (type === "keydown") {
    model.confirmAt = null;
    const plain = !meta && mods.isTrusted !== false;
    if (key === "Escape" && plain && model.escT === null && model.touchT === null) model.escT = clock.now();
  }
  if (type === "keyup" && key === "Escape") model.escT = null;
}

/** R4 liveness: a non-Esc gesture while locked and out of fullscreen, past the quiet time. */
function fsAskExpected(world) {
  const { page, model, clock } = world;
  const b = page.browser;
  if (!model.locked || !model.flushedBefore || !b.root.requestFullscreen) return false;
  if (b.doc.fullscreenElement || clock.now() < model.quietUntil) return false;
  if (page.lock.status().hold) return false;
  const last = b.fsCalls.at(-1);
  return !(last && !last.settled && clock.now() - last.at < STALE_MS);
}

function ptrAskExpected(world) {
  const { page, model, clock } = world;
  const b = page.browser;
  if (!model.locked || !model.flushedBefore || !b.root.requestPointerLock) return false;
  const s = page.lock.status();
  if (!b.doc.fullscreenElement || b.doc.pointerLockElement || s.hold || s.keyboard !== "api") return false;
  if (!b.trustedKeySeen || model.needKey || clock.now() < model.quietUntil) return false;
  const last = b.ptrCalls.at(-1);
  return !(last && !last.settled && clock.now() - last.at < STALE_MS);
}

function position(rng01x, rng01y, where, geo) {
  const [cx, cy, cw, ch] = geo.corner;
  const [fx, fy, fw, fh] = geo.confirm;
  switch (where) {
    case "corner":
      return [cx + 1 + rng01x * (cw - 2), cy + 1 + rng01y * (ch - 2)];
    case "confirm":
      return [fx + 1 + rng01x * (fw - 2), fy + 1 + rng01y * (fh - 2)];
    case "near-corner":
      return [cx - 40 + rng01x * 30, cy + ch + 5 + rng01y * 30];
    default:
      return [rng01x * geo.w, rng01y * geo.h];
  }
}

function dispatchPointer(world, type, target, props) {
  const b = world.page.browser;
  b.win.dispatch(type, { ...props, target });
  for (let el = target; el; el = el.parent) el.dispatch(type, { ...props, target });
}

const isButton = (b, el) => el === b.corner || el === b.confirm;

const ACTIONS = {
  key(world, a) {
    const ask = fsAskExpected(world);
    const before = world.page.browser.fsCalls.length;
    const mods = { metaKey: Boolean(a.meta), ctrlKey: Boolean(a.ctrl), isTrusted: a.synthetic ? false : true, repeat: Boolean(a.repeat) };
    pageKey(world, "keydown", a.key, mods);
    pageKey(world, "keyup", a.key, mods);
    if (ask) world.expect(world.page.browser.fsCalls.length > before, "R4-no-rerequest-after-quiet", `key ${a.key} while locked, out of fullscreen and past the quiet time asked for nothing`);
  },
  meta(world) {
    pageKey(world, "keydown", "Meta", { metaKey: true });
    pageKey(world, "keyup", "Meta", { metaKey: false });
  },
  metaDown(world) {
    if (world.model.metaDown) return;
    pageKey(world, "keydown", "Meta", { metaKey: true });
    world.model.metaDown = true;
  },
  metaUp(world) {
    if (!world.model.metaDown) return;
    world.model.metaDown = false;
    pageKey(world, "keyup", "Meta", { metaKey: false });
  },
  escDown(world, a) {
    const { page, model, clock } = world;
    const b = page.browser;
    const mods = { metaKey: a.mod === "meta", ctrlKey: a.mod === "ctrl", altKey: a.mod === "alt" };
    model.inEsc = true;
    try {
      if (model.escDownAt !== null) {
        pageKey(world, "keydown", "Escape", { repeat: true });
        return;
      }
      model.escDownAt = clock.now();
      model.escPressId += 1;
      const fs = Boolean(b.doc.fullscreenElement);
      const keyLocked = fs && (b.kbLocked || b.fsOptionLock);
      if (b.doc.pointerLockElement && !b.kbLocked) {
        // Esc leaves pointer lock, and the page never sees it.
        b.dropPointer();
        return;
      }
      if (fs && !keyLocked) {
        // Plain fullscreen: one Esc press leaves it; mostly the page never sees that Esc.
        if (a.order === "key-first") {
          pageKey(world, "keydown", "Escape", mods);
          b.exitFullscreen("esc-tap");
        } else if (a.order === "exit-first") {
          b.exitFullscreen("esc-tap");
          pageKey(world, "keydown", "Escape", mods);
        } else {
          b.exitFullscreen("esc-tap");
        }
        return;
      }
      pageKey(world, "keydown", "Escape", mods);
      if (keyLocked && world.profile.longEsc && !a.mod) {
        const id = model.escPressId;
        const gen = b.fsGen;
        page.browserTimer(() => {
          if (model.escPressId !== id || model.escDownAt === null) return;
          if (b.fsGen !== gen || !b.doc.fullscreenElement) return;
          const deliver = () => {
            if (b.fsGen === gen) b.exitFullscreen("browser-esc");
          };
          if (a.lateExit) page.browserTimer(deliver, a.lateExit);
          else deliver();
        }, world.profile.longEsc);
      }
    } finally {
      model.inEsc = false;
    }
  },
  escUp(world) {
    const { model } = world;
    if (model.escDownAt === null) return;
    model.escDownAt = null;
    model.inEsc = true;
    pageKey(world, "keyup", "Escape");
    model.inEsc = false;
  },
  wait(world, a) {
    world.clock.advance(a.ms);
  },
  down(world, a) {
    const { page, model, clock } = world;
    const b = page.browser;
    if (model.down.has(a.id)) return;
    const ptype = a.ptype;
    let x, y, target;
    if (ptype === "mouse" && b.doc.pointerLockElement) {
      [x, y, target] = [640, 400, b.root];
    } else {
      [x, y] = position(a.rx, a.ry, a.where, b.geo);
      target = b.hitTest(x, y);
    }
    if (ptype === "mouse") b.activation.isActive = true;
    const askFs = ptype === "mouse" && !isButton(b, target) && fsAskExpected(world);
    if (ptype === "mouse" && model.locked) model.mouseSeen = true;
    const askPtr = ptype === "mouse" && !isButton(b, target) && model.mouseSeen && ptrAskExpected(world);
    const fsBefore = b.fsCalls.length;
    const ptrBefore = b.ptrCalls.length;
    b.press = target;
    dispatchPointer(world, "pointerdown", target, { pointerId: a.id, pointerType: ptype, button: 0, clientX: x, clientY: y });
    b.press = null;
    model.down.set(a.id, { ptype, x, y, target });
    if (model.locked) {
      if (!isButton(b, target)) model.confirmAt = null;
      if (target === b.corner) {
        model.cornerSince.set(a.id, clock.now());
        if (model.escT === null && model.touchT === null && page.lock.status().locked) model.touchT = { id: a.id, at: clock.now() };
      }
    }
    if (askFs) world.expect(b.fsCalls.length > fsBefore, "R4-no-rerequest-after-quiet", "mouse press while locked, out of fullscreen and past the quiet time asked for nothing");
    if (askPtr) world.expect(b.ptrCalls.length > ptrBefore, "R4-no-pointer-rerequest-after-quiet", "mouse press with keyboard lock, fullscreen, a key seen and past the quiet time did not ask for pointer lock");
  },
  move(world, a) {
    const { page, model } = world;
    const b = page.browser;
    const d = model.down.get(a.id);
    if (!d) return;
    if (d.ptype === "mouse" && b.doc.pointerLockElement) return;
    const [x, y] = position(a.rx, a.ry, a.where, b.geo);
    const under = b.hitTest(x, y);
    const wasOnCorner = b.hitTest(d.x, d.y) === b.corner;
    d.x = x;
    d.y = y;
    dispatchPointer(world, "pointermove", under, { pointerId: a.id, pointerType: d.ptype, clientX: x, clientY: y });
    if (wasOnCorner && under !== b.corner && !b.keepsCapture) b.corner.dispatch("pointerleave", { pointerId: a.id, pointerType: d.ptype, target: b.corner });
    if (under !== b.corner) {
      model.cornerSince.delete(a.id);
      if (model.touchT?.id === a.id) model.touchT = null;
    }
  },
  up(world, a) {
    const { page, model, clock } = world;
    const b = page.browser;
    const d = model.down.get(a.id);
    if (!d) return;
    model.down.delete(a.id);
    model.cornerSince.delete(a.id);
    if (model.touchT?.id === a.id) model.touchT = null;
    const target = d.ptype === "mouse" && b.doc.pointerLockElement ? b.root : b.hitTest(d.x, d.y);
    if (d.ptype !== "mouse") b.activation.isActive = true;
    const askFs = d.ptype !== "mouse" && !isButton(b, target) && fsAskExpected(world);
    const fsBefore = b.fsCalls.length;
    dispatchPointer(world, "pointerup", target, { pointerId: a.id, pointerType: d.ptype, button: 0, clientX: d.x, clientY: d.y });
    if (askFs) world.expect(b.fsCalls.length > fsBefore, "R4-no-rerequest-after-quiet", "tap while locked, out of fullscreen and past the quiet time asked for nothing");
    if (target === d.target && isButton(b, target)) {
      const armedFor = model.confirmAt === null ? null : clock.now() - model.confirmAt;
      const wasLocked = model.locked;
      dispatchPointer(world, "click", target, { pointerId: a.id, pointerType: d.ptype, detail: 1 });
      if (target === b.corner && model.locked) model.confirmAt = clock.now();
      if (target === b.confirm && wasLocked && armedFor !== null && armedFor >= CONFIRM_WAIT && armedFor < CONFIRM_WAIT + CONFIRM_WINDOW) {
        world.expect(!model.locked, "R1-confirm-did-not-unlock", `Unlock button pressed ${armedFor}ms after the corner, nothing in between, still locked`);
      }
    }
  },
  cancel(world, a) {
    const { model } = world;
    const d = model.down.get(a.id);
    if (!d) return;
    model.down.delete(a.id);
    model.cornerSince.delete(a.id);
    if (model.touchT?.id === a.id) model.touchT = null;
    dispatchPointer(world, "pointercancel", world.page.browser.stage, { pointerId: a.id, pointerType: d.ptype });
  },
  blur(world) {
    releaseAll(world);
    world.page.browser.win.dispatch("blur");
  },
  hide(world, a) {
    const doc = world.page.browser.doc;
    doc.visibilityState = "hidden";
    // Switching tabs or apps usually takes fullscreen away as well, and the exit may be
    // dispatched before visibilitychange is.
    if (a.exitFs === "before") world.page.browser.exitFullscreen("hidden");
    releaseAll(world);
    for (const s of world.page.browser.sentinels) s.release();
    doc.dispatch("visibilitychange");
    if (a.exitFs && a.exitFs !== "before") world.page.browser.exitFullscreen("hidden");
    doc.visibilityState = "visible";
    doc.dispatch("visibilitychange");
  },
  dropFullscreen(world) {
    world.page.browser.exitFullscreen("other");
  },
  dropPointer(world) {
    world.page.browser.dropPointer();
  },
  lockClick(world, a) {
    const { page, model } = world;
    if (model.locked) return;
    page.browser.activation.isActive = true;
    const ok = page.lock.lock({ pointerType: a.pointerType });
    world.expect(ok === true && page.lock.status().locked, "R1-relock-fails", "lock() while unlocked did not lock");
    model.locked = page.lock.status().locked;
    model.quietUntil = 0;
    model.mouseSeen = a.pointerType === "mouse";
    model.escT = null;
    model.touchT = null;
    model.confirmAt = null;
  },
  fsToggle(world) {
    // The parent's Fullscreen button (or Esc while unlocked and fullscreen).
    const { page, model } = world;
    if (model.locked) return;
    page.browser.activation.isActive = true;
    const on = !page.lock.status().fullscreen;
    if (on) model.parentFs = true;
    const before = page.browser.fsCalls.length;
    void page.lock.setFullscreen(on);
    for (const r of page.browser.fsCalls.slice(before)) r.parent = true;
  },
  parentConfirm(world, a) {
    const id = a.ptype === "mouse" ? 100 : 7;
    ACTIONS.down(world, { id, ptype: a.ptype, where: "corner", rx: 0.5, ry: 0.5 });
    ACTIONS.up(world, { id });
    world.clock.advance(a.wait);
    ACTIONS.down(world, { id, ptype: a.ptype, where: "confirm", rx: 0.5, ry: 0.5 });
    ACTIONS.up(world, { id });
  },
  parentCornerHold(world, a) {
    const id = a.ptype === "mouse" ? 100 : 7;
    ACTIONS.down(world, { id, ptype: a.ptype, where: "corner", rx: 0.5, ry: 0.5 });
    world.clock.advance(a.ms);
    ACTIONS.up(world, { id });
  },
  parentEscHold(world, a) {
    ACTIONS.escDown(world, { order: "hidden", lateExit: 0, mod: null });
    world.clock.advance(a.ms);
    ACTIONS.escUp(world);
  },
  settle(world, a) {
    const list = world.page.browser[a.kind];
    if (!list.length) return;
    list.splice(a.index % list.length, 1)[0](a.ok);
  },
  reload(world) {
    const wasLocked = world.model.locked;
    world.page.dead = true;
    releaseAll(world);
    world.model.quietUntil = 0;
    world.model.mouseSeen = false;
    world.model.parentFs = false;
    world.page = loadPage(world);
    world.page.lock.restore();
    world.model.locked = world.page.lock.status().locked;
    world.expect(world.model.locked === wasLocked, "R7-reload-changes-lock", `locked ${wasLocked} before reload, ${world.model.locked} after`);
  },
};

function genAction(rng, profile) {
  const touch = profile.touchPoints > 0;
  const where = () => pick(rng, ["corner", "corner", "confirm", "near-corner", "any", "any"]);
  const ptype = () => (touch ? pick(rng, ["touch", "touch", "touch", "pen", "mouse"]) : "mouse");
  const id = (t) => (t === "mouse" ? 100 : int(rng, 1, 4));
  const choices = [
    [10, () => ({ t: "key", key: pick(rng, ["a", "b", "Shift", "F5", " ", "Tab", "w", "Alt"]), meta: rng() < 0.1, ctrl: rng() < 0.1, synthetic: rng() < 0.05 })],
    [2, () => ({ t: "meta" })],
    [8, () => ({ t: "escDown", order: pick(rng, ["hidden", "hidden", "key-first", "exit-first"]), lateExit: rng() < 0.3 ? int(rng, 1, 400) : 0, mod: rng() < 0.12 ? pick(rng, ["meta", "ctrl", "alt"]) : null })],
    [7, () => ({ t: "escUp" })],
    [16, () => ({ t: "wait", ms: pick(rng, [int(rng, 1, 120), int(rng, 100, 700), int(rng, 900, 1600), int(rng, 1900, 2300), int(rng, 3500, 4500)]) })],
    [1, () => ({ t: "wait", ms: int(rng, 15000, 25000) })],
    [7, () => { const p = ptype(); return { t: "down", id: id(p), ptype: p, where: where(), rx: rng(), ry: rng() }; }],
    [3, () => { const p = ptype(); return { t: "move", id: id(p), where: where(), rx: rng(), ry: rng() }; }],
    [7, () => { const p = ptype(); return { t: "up", id: id(p) }; }],
    [1, () => { const p = ptype(); return { t: "cancel", id: id(p) }; }],
    [1, () => ({ t: "blur" })],
    [1, () => ({ t: "hide", exitFs: pick(rng, [false, "after", "before"]) })],
    [1, () => ({ t: "metaDown" })],
    [1, () => ({ t: "metaUp" })],
    // The parent's ways out, whole, so that the liveness rules get exercised.
    [2, () => ({ t: "parentConfirm", wait: pick(rng, [int(rng, 2300, 2700), int(rng, 2400, 18000)]), ptype: ptype() })],
    [1, () => ({ t: "parentCornerHold", ms: int(rng, 1800, 2200), ptype: ptype() })],
    [1, () => ({ t: "parentEscHold", ms: int(rng, 900, 2200) })],
    [3, () => ({ t: "dropFullscreen" })],
    [2, () => ({ t: "dropPointer" })],
    [4, () => ({ t: "lockClick", pointerType: touch ? pick(rng, ["touch", "mouse"]) : "mouse" })],
    [1, () => ({ t: "fsToggle" })],
    [1, () => ({ t: "reload" })],
    [3, () => ({ t: "settle", kind: pick(rng, ["pendingFs", "pendingKb", "pendingPointer", "pendingWake"]), index: int(rng, 0, 9), ok: rng() < 0.7 })],
  ];
  const total = choices.reduce((s, [w]) => s + w, 0);
  let r = rng() * total;
  for (const [w, make] of choices) {
    r -= w;
    if (r < 0) return { ...make(), flush: rng() < 0.85 };
  }
  return { t: "wait", ms: 10, flush: true };
}

/** Invariants checked after every step. */
function checkInvariants(world, flushed) {
  const { page, model, clock, profile } = world;
  const b = page.browser;
  const s = page.lock.status();
  const now = clock.now();
  world.expect(s.locked === model.locked, "R1-model-disagrees", `status.locked=${s.locked}, model=${model.locked}`);
  if (model.escT !== null && now - model.escT >= HOLD_MS) {
    world.expect(!s.locked, "R1-esc-hold-did-not-unlock", `unmodified Esc held ${now - model.escT}ms, still locked`);
  }
  if (model.touchT !== null && now - model.touchT.at >= HOLD_MS) {
    world.expect(!s.locked, "R1-corner-hold-did-not-unlock", `corner held ${now - model.touchT.at}ms, still locked`);
  }
  const fs = Boolean(b.doc.fullscreenElement);
  if (s.locked && b.doc.pointerLockElement && now - Math.max(model.lastKeyAt, b.ptrSince) > KEY_IDLE) {
    world.expect(false, "R8-idle-pointer-kept", `pointer locked with no key event for ${now - Math.max(model.lastKeyAt, b.ptrSince)}ms`);
  }
  if (flushed && s.locked && b.doc.pointerLockElement && b.ptrGrantWhileUnlocking) {
    world.expect(false, "R8-pointer-kept-while-unlocking", "pointer lock granted during a corner hold or with the Unlock button due, and kept");
  }
  if (flushed && s.locked && fs && b.fsEnteredInQuiet && !b.exitThrew) {
    world.expect(false, "R4-quiet-grant-kept", "a fullscreen grant that landed in the quiet time was kept");
  }
  world.expect(b.fsEnters - (world.lastEnters ?? 0) <= 4, "R4-fullscreen-loop", `${b.fsEnters - (world.lastEnters ?? 0)} fullscreen entries in one step`);
  world.lastEnters = b.fsEnters;
  if (s.locked) {
    world.expect(s.fullscreen === fs, "R5-fullscreen-misreported", `status ${s.fullscreen}, document ${fs}`);
    if (!fs) world.expect(s.level === "play-only", "R5-level-without-fullscreen", `level ${s.level} while not fullscreen`);
    else world.expect(s.level !== "play-only", "R5-level-too-low", "play-only while fullscreen");
    if (s.level === "strong" && flushed) {
      world.expect(b.kbLocked && fs && profile.truthCaptures, "R5-strong-unearned", `strong with kbLocked=${b.kbLocked} fs=${fs} device captures system keys=${profile.truthCaptures}`);
    }
    if (flushed) {
      world.expect(world.storage.getItem(LOCK_STORAGE_KEY) === "1", "R7-flag-missing-while-locked", "stored flag missing while locked");
      world.expect(b.win.dispatch("beforeunload").defaultPrevented, "R6-beforeunload-missing-while-locked", "beforeunload not guarded while locked");
    }
  } else if (flushed) {
    world.expect(s.level === null && s.hold === null && !s.confirm, "R6-status-after-unlock", JSON.stringify({ level: s.level, hold: s.hold, confirm: s.confirm }));
    world.expect(b.win.listeners.length === page.baseline.win && b.doc.listeners.length === page.baseline.doc, "R6-listeners-left", `win ${b.win.listeners.length}/${page.baseline.win}, doc ${b.doc.listeners.length}/${page.baseline.doc}`);
    world.expect(world.storage.getItem(LOCK_STORAGE_KEY) === null, "R6-flag-left", "stored lock flag left after unlock");
    world.expect(!b.kbLocked, "R6-keyboard-lock-left", "keyboard still locked after unlock");
    world.expect(!b.doc.pointerLockElement, "R6-pointer-lock-left", "pointer still locked after unlock");
    world.expect(!b.sentinels.some((x) => !x.released), "R6-wake-lock-left", "wake lock held after unlock");
    world.expect(!b.win.dispatch("beforeunload").defaultPrevented, "R6-beforeunload-left", "beforeunload still guarded after unlock");
    if (!model.parentFs && !b.exitThrew) world.expect(!fs, "R6-fullscreen-left", "fullscreen on after unlock without the parent asking for it");
  }
}

async function runActions(profileName, seed, actions, { stopAtFirst = true } = {}) {
  const world = makeWorld(profileName, seed);
  let flushed = true;
  for (const a of actions) {
    world.trace.push(a);
    world.model.flushedBefore = flushed;
    ACTIONS[a.t](world, a);
    flushed = a.flush !== false;
    if (flushed) await flush();
    checkInvariants(world, flushed);
    if (stopAtFirst && world.violations.length) break;
  }
  return world;
}

function generate(profileName, seed, steps) {
  const rng = mulberry32(seed);
  return Array.from({ length: steps }, () => genAction(rng, PROFILES[profileName]));
}

/** Greedy delta-debugging: drop actions while the same rule still fails. */
async function shrink(profileName, seed, actions, rule) {
  const fails = async (list) => (await runActions(profileName, seed, list)).violations.some((v) => v.rule === rule);
  let cur = actions;
  for (let chunk = Math.max(1, cur.length >> 1); chunk >= 1; chunk >>= 1) {
    let i = 0;
    while (i < cur.length) {
      const next = [...cur.slice(0, i), ...cur.slice(i + chunk)];
      if (next.length && (await fails(next))) cur = next;
      else i += chunk;
    }
  }
  return cur;
}

const fmt = (a) => {
  const { t, flush: f, rx, ry, ...rest } = a;
  const args = Object.entries(rest).filter(([, v]) => v !== undefined && v !== null && v !== 0 && v !== false);
  return `${t}${args.length ? "(" + args.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(",") + ")" : ""}${f === false ? "!noflush" : ""}`;
};

// ---------------------------------------------------------------------------
// Hand-written attacks

async function scenario(profileName, seed = 1) {
  const world = makeWorld(profileName, seed);
  const run = async (...actions) => {
    for (const a of actions) {
      world.trace.push(a);
      world.model.flushedBefore = true;
      ACTIONS[a.t](world, a);
      await flush();
      checkInvariants(world, true);
    }
  };
  return { world, run, status: () => world.page.lock.status(), b: () => world.page.browser };
}
const A = {
  lock: (pointerType = "mouse") => ({ t: "lockClick", pointerType }),
  key: (key = "a", extra = {}) => ({ t: "key", key, ...extra }),
  meta: () => ({ t: "meta" }),
  escDown: (extra = {}) => ({ t: "escDown", order: "hidden", lateExit: 0, ...extra }),
  escUp: () => ({ t: "escUp" }),
  wait: (ms) => ({ t: "wait", ms }),
  dropFs: () => ({ t: "dropFullscreen" }),
  dropPointer: () => ({ t: "dropPointer" }),
  down: (id, where, ptype = "touch", rx = 0.5, ry = 0.5) => ({ t: "down", id, ptype, where, rx, ry }),
  move: (id, where, rx = 0.5, ry = 0.5) => ({ t: "move", id, where, rx, ry }),
  up: (id) => ({ t: "up", id }),
  tap: (id, where, ptype = "touch") => [A.down(id, where, ptype), A.up(id)],
  settle: (kind, ok = true) => ({ t: "settle", kind, index: 0, ok }),
  reload: () => ({ t: "reload" }),
  blur: () => ({ t: "blur" }),
  hide: (exitFs = true) => ({ t: "hide", exitFs }),
  fsToggle: () => ({ t: "fsToggle" }),
};
const rulesOf = (world) => [...new Set(world.violations.map((v) => `${v.rule}: ${v.detail}`))];

describe("adversarial R3: fullscreen loss and the Esc key", () => {
  test("loss after a 1.2s Esc hold that was released, however soon, keeps the lock", async () => {
    for (const gap of [0, 1, 50, 400]) {
      const { world, run, status } = await scenario("chromeWin");
      await run(A.lock(), A.escDown(), A.wait(1200), A.escUp(), A.wait(gap), A.dropFs());
      assert.equal(status().locked, true, `gap ${gap}ms`);
      assert.deepEqual(rulesOf(world), []);
    }
  });

  test("loss while an unmodified Esc has been held 1s unlocks; at 999ms it does not", async () => {
    const a = await scenario("chromeWin");
    await a.run(A.lock(), A.key("x"), A.escDown(), A.wait(BROWSER_ESC_MIN), A.dropFs());
    assert.equal(a.status().locked, false);
    const c = await scenario("chromeWin");
    await c.run(A.lock(), A.escDown(), A.wait(BROWSER_ESC_MIN - 1), A.dropFs());
    assert.equal(c.status().locked, true);
    assert.deepEqual([...rulesOf(a.world), ...rulesOf(c.world)], []);
  });

  test("Ctrl+Esc and Alt+Esc are ordinary holds: 2s unlocks, and a loss after 1s unlocks", async () => {
    for (const p of ["chromeWin", "chromeMac"]) {
      for (const mod of ["ctrl", "alt"]) {
        const a = await scenario(p);
        await a.run(A.lock(), A.escDown({ mod }), A.wait(HOLD_MS));
        assert.equal(a.status().locked, false, `${p} ${mod}+Esc held 2s`);
        const c = await scenario(p);
        await c.run(A.lock(), A.escDown({ mod }), A.wait(BROWSER_ESC_MIN + 100), A.dropFs());
        assert.equal(c.status().locked, false, `${p} ${mod}+Esc held 1.1s, then a loss`);
        assert.deepEqual([...rulesOf(a.world), ...rulesOf(c.world)], []);
      }
    }
  });

  test("Meta+Esc: no hold on macOS, iPadOS and iOS; an ordinary hold elsewhere", async () => {
    for (const [p, spoils] of [["chromeMac", true], ["safariNew", true], ["ipadAsMac", true], ["chromeWin", false], ["firefoxOld", false], ["androidDesktopLinux", false]]) {
      const { world, run, status } = await scenario(p);
      // Meta held, Esc pressed and repeating (a plain fullscreen swallows the first press).
      await run(A.lock(), { t: "metaDown" }, A.escDown(), A.escDown(), A.wait(HOLD_MS + 500));
      assert.equal(status().locked, spoils, `${p}: Meta+Esc held 2.5s`);
      assert.deepEqual(rulesOf(world), []);
    }
  });

  test("loss while the page is hidden, Esc held 1.5s, keeps the lock", async () => {
    const { world, run, status } = await scenario("chromeWin");
    // The exit is dispatched while the document is already hidden, before visibilitychange.
    await run(A.lock(), A.escDown(), A.wait(1200), A.hide("before"));
    assert.equal(status().locked, true);
    assert.deepEqual(rulesOf(world), []);
  });

  test("the browser's own long-Esc exit unlocks exactly once, also when the event lands late", async () => {
    for (const lateExit of [0, 1, 300]) {
      const { world, run, status } = await scenario("chromeWin");
      await run(A.lock(), A.escDown({ lateExit }), A.wait(1500 + lateExit), A.wait(HOLD_MS));
      assert.equal(status().locked, false);
      assert.equal(world.unlocks.length, 1, `late ${lateExit}`);
      assert.deepEqual(rulesOf(world), []);
    }
  });

  test("macOS: Meta pressed during an Esc hold ends it; no unlock at 2s, none from a loss after", async () => {
    const { world, run, status } = await scenario("chromeMac");
    await run(A.lock(), A.escDown(), A.wait(1200), A.meta(), A.wait(1000), A.dropFs());
    assert.equal(status().locked, true);
    assert.deepEqual(rulesOf(world), []);
  });

  test("macOS: Meta held down, Esc repeats carry it: never unlocks; after Meta goes, a fresh hold does", async () => {
    const { world, run, status } = await scenario("chromeMac");
    await run(A.lock(), A.escDown(), A.wait(500), { t: "metaDown" }, A.escDown(), A.wait(1000), A.escDown(), A.wait(1500));
    assert.equal(status().locked, true);
    await run({ t: "metaUp" }, A.escDown(), A.wait(HOLD_MS));
    assert.equal(status().locked, false);
    assert.deepEqual(rulesOf(world), []);
  });

  test("Windows: Meta pressed or held during an Esc hold changes nothing", async () => {
    const { world, run, status } = await scenario("chromeWin");
    await run(A.lock(), A.escDown(), A.wait(500), A.meta(), { t: "metaDown" }, A.wait(800));
    assert.equal(status().locked, true);
    assert.equal(status().hold?.source, "esc", "the hold goes on");
    await run(A.wait(700));
    assert.equal(status().locked, false, "unlocked by 2s (the browser's own exit or the timer)");
    assert.deepEqual(rulesOf(world), []);
  });

  test("an Esc hold ends when fullscreen turns on with keyboard lock pending; holding again works", async () => {
    // Firefox: plain fullscreen hides Esc's key-up. The Esc pressed during the request.
    const { world, run, status, b } = await scenario("chromebookTouch");
    let settle;
    b().root.requestFullscreen = () => {
      b().fsCalls.push({ at: world.clock.now(), settled: false });
      return new Promise((res) => {
        settle = () => {
          b().enterFullscreen(false);
          res();
        };
      });
    };
    await run(A.lock(), A.escDown(), A.wait(500));
    settle();
    await flush();
    await run(A.wait(1700));
    assert.equal(status().locked, true, "the hold that began before fullscreen ended with it");
    assert.equal(status().hold, null);
    // Plain fullscreen now: one Esc press leaves it, then the hold works.
    await run(A.escUp(), A.escDown(), A.escUp(), A.escDown(), A.wait(HOLD_MS));
    assert.equal(status().locked, false, "holding again unlocks");
    assert.deepEqual(rulesOf(world), []);
  });

  test("an Esc hold goes on when fullscreen turns on with keyboard lock granted", async () => {
    const { world, run, status, b } = await scenario("chromeWin");
    await run(A.lock(), A.key("x"), A.dropFs(), A.wait(QUIET_MS), A.escDown(), A.wait(300));
    // Fullscreen turns on mid-hold (a late grant), keyboard lock still granted.
    b().enterFullscreen(false);
    await run(A.wait(HOLD_MS - 300));
    assert.equal(status().locked, false);
    assert.deepEqual(rulesOf(world), []);
  });
});

describe("adversarial R4: quiet time after a loss", () => {
  test("tap Esc (plain fullscreen leaves, Esc unseen), then hold Esc 2s: unlocks while keys still mash", async () => {
    const { world, run, status, b } = await scenario("firefoxOld");
    await run(A.lock(), A.key("x"), A.escDown(), A.escUp());
    assert.equal(status().fullscreen, false);
    const asked = b().fsCalls.length;
    await run(A.key("q"), ...A.tap(1, "any", "mouse"), A.wait(500), A.key("w"));
    assert.equal(b().fsCalls.length, asked, "nothing asked during the quiet time");
    await run(A.escDown(), A.wait(HOLD_MS));
    assert.equal(status().locked, false);
    assert.deepEqual(rulesOf(world), []);
  });

  test("after the quiet time the next key asks; Esc does not", async () => {
    const { world, run, b } = await scenario("chromeWin");
    await run(A.lock(), A.dropFs(), A.wait(QUIET_MS - 1), A.key("q"));
    const asked = b().fsCalls.length;
    await run(A.wait(1), A.escDown(), A.escUp());
    assert.equal(b().fsCalls.length, asked);
    await run(A.key("q"));
    assert.equal(b().fsCalls.length, asked + 1);
    assert.deepEqual(rulesOf(world), []);
  });

  test("a corner hold started inside the quiet time unlocks", async () => {
    const { world, run, status } = await scenario("ipadAsMac");
    await run(A.lock("touch"), A.dropFs(), A.wait(500), A.down(1, "corner"), A.wait(HOLD_MS));
    assert.equal(status().locked, false);
    assert.deepEqual(rulesOf(world), []);
  });

  test("a pointer-lock loss starts the quiet time too", async () => {
    const { world, run, status, b } = await scenario("chromeWin");
    await run(A.lock(), A.key("x"), A.down(100, "any", "mouse"), A.up(100));
    assert.equal(status().pointerLocked, true, "pointer locked after a key and a click");
    await run(A.dropPointer());
    const asked = b().ptrCalls.length;
    await run(A.down(100, "any", "mouse"), A.up(100));
    assert.equal(b().ptrCalls.length, asked, "no pointer lock request in the quiet time");
    await run(A.wait(QUIET_MS), A.down(100, "any", "mouse"), A.up(100));
    assert.equal(b().ptrCalls.length, asked + 1, "the next click after it asks");
    assert.deepEqual(rulesOf(world), []);
  });
});

describe("adversarial R4: a fullscreen grant inside the quiet time", () => {
  test("is handed back, counts at most as a new loss, and does not loop", async () => {
    const { world, run, status, b } = await scenario("chromebookTouch");
    const settles = [];
    b().root.requestFullscreen = () => {
      b().fsCalls.push({ at: world.clock.now(), settled: false });
      return new Promise((res) => settles.push(() => { b().enterFullscreen(false); res(); }));
    };
    // The lock's own request hangs; a key after it went stale asks again, and that is granted.
    await run(A.lock(), A.settle("pendingKb"), A.wait(STALE_MS), A.key("x"));
    assert.equal(settles.length, 2);
    settles[1]();
    await flush();
    assert.equal(status().fullscreen, true);
    // Fullscreen lost: quiet time. Then the first, stale request is granted after all.
    await run(A.dropFs(), A.wait(1000));
    const calls = b().fsCalls.length;
    settles[0]();
    await flush();
    await flush();
    assert.equal(status().fullscreen, false, "handed back");
    assert.equal(status().locked, true);
    await run(A.key("z"), A.wait(1000), A.key("z"));
    assert.equal(b().fsCalls.length, calls, "nothing asked for in the quiet time that follows");
    await run(A.escDown(), A.wait(HOLD_MS));
    assert.equal(status().locked, false, "the parent's Esc hold works in it");
    assert.deepEqual(rulesOf(world), []);
  });
});

describe("adversarial R8: idle pointer lock", () => {
  test("20s without a key releases the pointer, without quiet time; only a new key press re-arms it", async () => {
    const { world, run, status, b } = await scenario("chromeWin");
    await run(A.lock(), A.key("a"), A.down(100, "any", "mouse"), A.up(100));
    assert.equal(status().pointerLocked, true);
    const level = status().level;
    await run(A.wait(KEY_IDLE - 1));
    assert.equal(status().pointerLocked, true, "not before 20s");
    await run(A.wait(2));
    assert.equal(status().pointerLocked, false, "released at 20s");
    assert.equal(status().level, level, "level unchanged");
    const asked = b().ptrCalls.length;
    await run(A.down(100, "any", "mouse"), A.up(100), A.key("b", { synthetic: true }), A.down(100, "any", "mouse"), A.up(100));
    assert.equal(b().ptrCalls.length, asked, "no request without a new real key");
    await run(A.key("c"), A.down(100, "any", "mouse"), A.up(100));
    assert.equal(b().ptrCalls.length, asked + 1, "a real key, then a click, asks at once (no quiet time)");
    assert.deepEqual(rulesOf(world), []);
  });

  test("key-ups also count as key activity", async () => {
    const { world, run, status } = await scenario("chromeWin");
    await run(A.lock(), A.key("a"), A.down(100, "any", "mouse"), A.up(100), A.wait(15000));
    pageKeyUpOnly(world, "Shift");
    await run(A.wait(15000));
    assert.equal(status().pointerLocked, true);
    assert.deepEqual(rulesOf(world), []);
  });
});

describe("adversarial R8: pointer lock granted while the parent is unlocking", () => {
  test("granted while the Unlock button is due: handed back, the button still works", async () => {
    const { world, run, status, b } = await scenario("chromebookTouch");
    await run(A.lock("mouse"), A.settle("pendingKb"), A.key("a"), A.down(100, "any", "mouse"), A.up(100));
    assert.equal(b().pendingPointer.length, 1);
    await run(...A.tap(1, "corner"), A.settle("pendingPointer"));
    assert.equal(status().pointerLocked, false, "handed back");
    await run(A.wait(CONFIRM_WAIT), ...A.tap(2, "confirm"));
    assert.equal(status().locked, false);
    assert.deepEqual(rulesOf(world), []);
  });

  test("granted during a finger hold on the corner: handed back, the hold unlocks at 2s", async () => {
    const { world, run, status, b } = await scenario("chromebookTouch");
    await run(A.lock("mouse"), A.settle("pendingKb"), A.key("a"), A.down(100, "any", "mouse"), A.up(100));
    await run(A.down(1, "corner"), A.settle("pendingPointer"), A.wait(HOLD_MS));
    assert.equal(status().locked, false);
    assert.equal(b().doc.pointerLockElement, null);
    assert.deepEqual(rulesOf(world), []);
  });
});

describe("adversarial R8: pointer lock", () => {
  test("no pointer lock from a mouse-only parent: clicks alone never take the cursor", async () => {
    const { world, run, b } = await scenario("chromeWin");
    await run(A.lock("mouse"));
    for (let i = 0; i < 5; i++) await run(A.down(100, "any", "mouse"), A.up(100));
    assert.equal(b().ptrCalls.length, 0);
    assert.deepEqual(rulesOf(world), []);
  });

  test("synthetic key events do not count as a keyboard", async () => {
    const { world, run, b } = await scenario("chromeWin");
    await run(A.lock("mouse"), A.key("a", { synthetic: true }), A.down(100, "any", "mouse"), A.up(100));
    assert.equal(b().ptrCalls.length, 0);
    assert.deepEqual(rulesOf(world), []);
  });

  test("no pointer lock without a keyboard lock grant (Safari, Firefox)", async () => {
    for (const p of ["safariNew", "firefoxOld"]) {
      const { world, run, b } = await scenario(p);
      await run(A.lock("mouse"), A.key("a"), A.down(100, "any", "mouse"), A.up(100));
      assert.equal(b().ptrCalls.length, 0, p);
      assert.deepEqual(rulesOf(world), []);
    }
  });

  test("a mouse press on the corner asks for neither pointer lock nor fullscreen", async () => {
    const { world, run, b } = await scenario("chromeWin");
    await run(A.lock("mouse"), A.key("a"), A.dropFs(), A.wait(QUIET_MS));
    const fsAsked = b().fsCalls.length;
    await run(A.down(100, "corner", "mouse"), A.up(100));
    assert.equal(b().fsCalls.length, fsAsked);
    assert.equal(b().ptrCalls.length, 0);
    assert.deepEqual(rulesOf(world), []);
  });
});

describe("adversarial R6: late grants after unlock", () => {
  test("a pointer lock granted after unlock is handed back", async () => {
    const { world, run, b } = await scenario("chromebookTouch");
    await run(A.lock("mouse"), A.settle("pendingKb"), A.key("a"), A.down(100, "any", "mouse"), A.up(100));
    assert.equal(b().pendingPointer.length, 1);
    await run(A.escDown(), A.wait(HOLD_MS), A.escUp(), A.settle("pendingPointer"));
    assert.equal(b().doc.pointerLockElement, null);
    assert.deepEqual(rulesOf(world), []);
  });

  test("a fullscreen granted after unlock is handed back", async () => {
    const { world: w2, run: run2, b: b2 } = await scenario("chromebookTouch");
    // chromebookTouch grants fullscreen at once; drive a late one by hand.
    let settle;
    b2().root.requestFullscreen = () => {
      b2().fsCalls.push({ at: w2.clock.now(), settled: false });
      return new Promise((res) => {
        settle = () => {
          b2().enterFullscreen(false);
          res();
        };
      });
    };
    await run2(A.lock("touch"), A.escDown(), A.wait(HOLD_MS), A.escUp());
    assert.equal(w2.model.locked, false);
    settle();
    await flush();
    await flush();
    assert.equal(b2().doc.fullscreenElement, null, "the stray fullscreen is handed back");
    assert.deepEqual(rulesOf(w2), []);
  });
});

describe("adversarial: corner and Unlock button", () => {
  test("a finger that slides off the corner and stays down does not unlock", async () => {
    const { world, run, status } = await scenario("ipadAsMac");
    await run(A.lock("touch"), A.down(2, "corner"), A.wait(500), A.move(2, "near-corner"), A.wait(2000));
    assert.equal(status().locked, true);
    assert.deepEqual(rulesOf(world), []);
  });

  test("a finger that slides onto the corner and stays there does not unlock", async () => {
    const { world, run, status } = await scenario("ipadAsMac");
    await run(A.lock("touch"), A.down(2, "any", "touch", 0.1, 0.9), A.move(2, "corner"), A.wait(2500), A.up(2));
    assert.equal(status().locked, true);
    assert.deepEqual(rulesOf(world), []);
  });

  test("corner, wait 1s, Unlock: unlocks; any touch, click or key in between stops it", async () => {
    const ok = await scenario("iphone");
    await ok.run(A.lock("touch"), ...A.tap(1, "corner"), A.wait(CONFIRM_WAIT), ...A.tap(2, "confirm"));
    assert.equal(ok.status().locked, false);
    for (const between of [[...A.tap(3, "any")], [A.key("a")], [A.escDown(), A.escUp()]]) {
      const s = await scenario("iphone");
      await s.run(A.lock("touch"), ...A.tap(1, "corner"), A.wait(CONFIRM_WAIT + 10), ...between, ...A.tap(2, "confirm"));
      assert.equal(s.status().locked, true, JSON.stringify(between));
      assert.deepEqual(rulesOf(s.world), []);
    }
    assert.deepEqual(rulesOf(ok.world), []);
  });

  test("Unlock pressed too early or after the window does nothing", async () => {
    const early = await scenario("iphone");
    await early.run(A.lock("touch"), ...A.tap(1, "corner"), A.wait(CONFIRM_WAIT - 1), ...A.tap(2, "confirm"), A.wait(5), ...A.tap(2, "confirm"));
    assert.equal(early.status().locked, true, "the early tap went to the stage and disarmed");
    const late = await scenario("iphone");
    await late.run(A.lock("touch"), ...A.tap(1, "corner"), A.wait(CONFIRM_WAIT + CONFIRM_WINDOW + 1), ...A.tap(2, "confirm"));
    assert.equal(late.status().locked, true);
    assert.deepEqual([...rulesOf(early.world), ...rulesOf(late.world)], []);
  });

  test("the corner is offered while the pointer is not locked, on every profile", async () => {
    for (const p of Object.keys(PROFILES)) {
      const { run, b } = await scenario(p);
      await run(A.lock("touch"));
      const [x, y] = position(0.5, 0.5, "corner", b().geo);
      assert.equal(b().hitTest(x, y), b().corner, p);
    }
  });
});

describe("adversarial R1: a corner hold under late pointer lock", () => {
  test("a pointer lock granted late, while the mouse holds the corner, does not cancel the hold", async () => {
    // The click elsewhere asked for pointer lock (keyboard lock granted, a key seen); the
    // browser answers only once the parent is already holding the corner with the mouse.
    const { world, run, status, b } = await scenario("chromebookTouch");
    await run(A.lock("mouse"), A.settle("pendingKb"), A.key("a"), A.down(100, "any", "mouse"), A.up(100));
    assert.equal(b().pendingPointer.length, 1, "pointer lock request in flight");
    await run(A.down(100, "corner", "mouse"), A.settle("pendingPointer"), A.wait(HOLD_MS));
    assert.equal(status().locked, false, "a 2s corner hold unlocks, whatever the browser answers meanwhile");
    assert.deepEqual(rulesOf(world), []);
  });
});

describe("adversarial R5: touch-first devices", () => {
  for (const p of ["androidDesktopLinux", "androidTabletMouse", "ipadAsMac", "iphone"]) {
    test(`${p}: never Strong, even with every lock granted`, async () => {
      const { world, run, status } = await scenario(p);
      await run(A.lock("touch"), A.key("a"));
      assert.notEqual(status().level, "strong");
      assert.notEqual(status().expected, "strong");
      assert.deepEqual(rulesOf(world), []);
    });
  }
});

describe("adversarial R7: reload", () => {
  test("reload during an Esc hold comes back locked and unlocks with a fresh hold", async () => {
    const { world, run, status } = await scenario("chromeWin");
    await run(A.lock(), A.escDown(), A.wait(900), A.reload());
    assert.equal(status().locked, true);
    await run(A.escDown(), A.wait(HOLD_MS));
    assert.equal(status().locked, false);
    assert.deepEqual(rulesOf(world), []);
  });

  test("reload while armed for the Unlock button does not keep it armed", async () => {
    const { world, run, status } = await scenario("iphone");
    await run(A.lock("touch"), ...A.tap(1, "corner"), A.reload(), A.wait(CONFIRM_WAIT));
    assert.equal(status().confirm, null);
    assert.equal(status().locked, true);
    assert.deepEqual(rulesOf(world), []);
  });
});

// ---------------------------------------------------------------------------
// State-machine fuzzing

const FUZZ_STEPS = Number(process.env.FUZZ_STEPS) || 90;
const FUZZ_RUNS = Number(process.env.FUZZ_RUNS) || 300;
const ONLY_SEED = process.env.FUZZ_SEED ? Number(process.env.FUZZ_SEED) : null;
const ONLY_PROFILE = process.env.FUZZ_PROFILE ?? null;

describe("state-machine fuzzing", () => {
  for (const profileName of Object.keys(PROFILES)) {
    if (ONLY_PROFILE && ONLY_PROFILE !== profileName) continue;
    test(`${profileName}: ${ONLY_SEED ?? FUZZ_RUNS + " seeds"} x ${FUZZ_STEPS} steps`, async () => {
      const seeds = ONLY_SEED !== null ? [ONLY_SEED] : Array.from({ length: FUZZ_RUNS }, (_, i) => 1000 + i);
      const found = new Map();
      for (const seed of seeds) {
        const actions = generate(profileName, seed, FUZZ_STEPS);
        const world = await runActions(profileName, seed, actions);
        const v = world.violations[0];
        if (!v) continue;
        const prefix = actions.slice(0, v.step);
        const prev = found.get(v.rule);
        if (!prev || prefix.length < prev.actions.length) found.set(v.rule, { seed, actions: prefix, detail: v.detail });
      }
      const report = [];
      for (const [rule, f] of found) {
        const small = await shrink(profileName, f.seed, f.actions, rule);
        const again = await runActions(profileName, f.seed, small);
        const detail = again.violations.find((v) => v.rule === rule)?.detail ?? f.detail;
        report.push(`${rule} [profile ${profileName}, seed ${f.seed}]: ${detail}\n    ${small.map(fmt).join(" -> ")}`);
      }
      assert.equal(report.length, 0, `\n  ${report.join("\n  ")}\n  Rerun: FUZZ_PROFILE=${profileName} FUZZ_SEED=<seed> npm run web:test`);
    });
  }

  test("the oracle's re-request rule is reachable (guards against a dead check)", async () => {
    // A key past the quiet time after a loss must be evaluated, not skipped.
    const { world, run } = await scenario("chromeWin");
    await run(A.lock(), A.dropFs(), A.wait(QUIET_MS));
    world.model.flushedBefore = true;
    assert.equal(fsAskExpected(world), true);
  });
});

// ---------------------------------------------------------------------------
// How often does mashing get through corner-then-Unlock? (measured, with a stated tap model)
//
// Tap model: taps arrive as a Poisson process at `rate` taps per second; each is one finger
// (or mouse click) down for 60-200ms, then up, with no keys pressed. Position: "uniform" over
// the whole screen, or "clustered" (60%: near the previous tap, Gaussian 80px; else uniform).
// The page is locked again after each unlock. Reported: unlocks per hour of mashing.

const MASH_HOURS = Number(process.env.MASH_HOURS) || 6;

function gauss(rng) {
  return Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());
}

async function mash({ profileName, rate, model: posModel, ptype, hours, seed }) {
  const world = makeWorld(profileName, seed);
  const rng = mulberry32(seed);
  const geo = SCREENS[PROFILES[profileName].screen];
  ACTIONS.lockClick(world, { pointerType: ptype });
  let px = geo.w / 2;
  let py = geo.h / 2;
  const end = world.clock.now() + hours * 3600_000;
  let taps = 0;
  const byWhy = {};
  while (world.clock.now() < end) {
    const gap = -Math.log(1 - rng()) * (1000 / rate);
    world.clock.advance(gap);
    if (posModel === "clustered" && rng() < 0.6) {
      px = Math.min(geo.w - 1, Math.max(0, px + gauss(rng) * 80));
      py = Math.min(geo.h - 1, Math.max(0, py + gauss(rng) * 80));
    } else {
      px = rng() * geo.w;
      py = rng() * geo.h;
    }
    const before = world.unlocks.length;
    const id = ptype === "mouse" ? 100 : 1;
    ACTIONS.down(world, { id, ptype, where: "xy", rx: px / geo.w, ry: py / geo.h });
    world.clock.advance(60 + rng() * 140);
    ACTIONS.up(world, { id });
    taps += 1;
    if (world.unlocks.length > before) {
      const why = world.unlocks.at(-1);
      byWhy[why] = (byWhy[why] ?? 0) + 1;
      ACTIONS.lockClick(world, { pointerType: ptype });
    }
    if (taps % 2000 === 0) await flush();
  }
  const unlocks = Object.values(byWhy).reduce((s, n) => s + n, 0);
  return { taps, unlocks, perHour: unlocks / hours, byWhy, violations: world.violations };
}

describe("mashing through the corner and Unlock button", () => {
  const cases = [
    ["iphone", 1, "uniform", "touch"],
    ["iphone", 3, "uniform", "touch"],
    ["iphone", 1, "clustered", "touch"],
    ["ipadAsMac", 2, "uniform", "touch"],
    ["chromeWin", 2, "uniform", "mouse"],
  ];
  for (const [profileName, rate, posModel, ptype] of cases) {
    test(`${profileName}, ${rate} taps/s, ${posModel}: measured over ${MASH_HOURS}h of mashing`, async (t) => {
      const r = await mash({ profileName, rate, model: posModel, ptype, hours: MASH_HOURS, seed: 77 });
      t.diagnostic(`${r.taps} taps, ${r.unlocks} unlocks (${JSON.stringify(r.byWhy)}), ${r.perHour.toFixed(3)} per hour`);
      console.log(`  mash ${profileName} ${rate}/s ${posModel}: ${r.taps} taps, ${r.unlocks} unlocks ${JSON.stringify(r.byWhy)} = ${r.perHour.toFixed(3)}/h`);
      assert.deepEqual(r.violations.map((v) => v.rule), [], "every unlock went through a rule's path");
      // Stated bound for "rarely": under one accidental unlock per hour of continuous mashing.
      assert.ok(r.perHour < 1, `${r.perHour.toFixed(2)} unlocks per hour`);
    });
  }
});

// ---------------------------------------------------------------------------
// Platform detection

describe("adversarial: platform detection", () => {
  const OSES = ["mac", "windows", "linux", "chromeos", "android", "ios", "ipados", "unknown"];
  const BROWSERS = ["chrome", "edge", "opera", "samsung", "firefox", "safari", "other"];
  const ENGINES = ["chromium", "gecko", "webkit", "unknown"];
  const coarse = (q) => ({ matches: q === "(pointer: coarse)" });
  const fine = () => ({ matches: false });

  const cases = [
    ["iPad Safari posing as a Mac", { userAgent: UAS.safariMac, maxTouchPoints: 5 }, {}, { os: "ipados", engine: "webkit", captures: false, touchFirst: true }],
    ["Chrome on iOS", { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/146.0.0.0 Mobile/15E148 Safari/604.1", maxTouchPoints: 5 }, {}, { os: "ios", browser: "chrome", engine: "webkit", captures: false }],
    ["Edge on Windows via brands", { userAgent: UAS.chromeWin, userAgentData: { platform: "Windows", brands: [{ brand: "Not)A;Brand" }, { brand: "Chromium" }, { brand: "Microsoft Edge" }] } }, { matchMedia: fine }, { os: "windows", browser: "edge", captures: true }],
    ["Opera on Linux", { userAgent: UAS.chromeLinux + " OPR/130.0.0.0" }, { matchMedia: fine }, { os: "linux", browser: "opera", engine: "chromium", captures: true }],
    ["Samsung Internet", { userAgent: "Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/29.0 Chrome/136.0.0.0 Mobile Safari/537.36", maxTouchPoints: 5 }, {}, { os: "android", browser: "samsung", captures: false }],
    ["Samsung Internet desktop mode (says Linux)", { userAgent: UAS.chromeLinux.replace("Chrome/", "SamsungBrowser/29.0 Chrome/"), maxTouchPoints: 5 }, { matchMedia: coarse }, { browser: "samsung", captures: false, touchFirst: true }],
    ["Firefox Android", { userAgent: "Mozilla/5.0 (Android 15; Mobile; rv:151.0) Gecko/151.0 Firefox/151.0", maxTouchPoints: 5 }, {}, { os: "android", browser: "firefox", captures: false }],
    ["Android Chrome desktop mode, says Linux, coarse pointer", { userAgent: UAS.chromeLinux, userAgentData: { platform: "Linux", brands: chromeBrands, mobile: false }, maxTouchPoints: 5 }, { matchMedia: coarse }, { captures: false, touchFirst: true }],
    ["Android Chrome desktop mode, says Chrome OS, tablet form factor", { userAgent: UAS.chromeOs, userAgentData: { platform: "Chrome OS", brands: chromeBrands, mobile: false }, maxTouchPoints: 5 }, { matchMedia: fine, formFactors: ["Tablet"] }, { captures: false, touchFirst: true }],
    ["Android phone, mobile flag, says Linux", { userAgent: UAS.chromeLinux, userAgentData: { platform: "Linux", brands: chromeBrands, mobile: true }, maxTouchPoints: 5 }, { matchMedia: fine }, { captures: false, touchFirst: true }],
    ["Windows touch laptop (fine pointer) keeps Strong", { userAgent: UAS.chromeWin, userAgentData: { platform: "Windows", brands: chromeBrands, mobile: false }, maxTouchPoints: 10 }, { matchMedia: fine, formFactors: ["Desktop"] }, { captures: true, touchFirst: false }],
    ["Chromebook in tablet mode (coarse) loses Strong", { userAgent: UAS.chromeOs, userAgentData: { platform: "Chrome OS", brands: chromeBrands }, maxTouchPoints: 10 }, { matchMedia: coarse }, { captures: false, touchFirst: true }],
    ["empty UA", { userAgent: "" }, {}, { os: "unknown", browser: "other", engine: "unknown", captures: false }],
    ["no navigator", null, {}, { os: "unknown", engine: "unknown", captures: false }],
    ["matchMedia throws", { userAgent: UAS.chromeWin, maxTouchPoints: 10 }, { matchMedia: () => { throw new Error("no"); } }, { os: "windows", captures: true }],
    ["formFactors junk", { userAgent: UAS.chromeWin }, { formFactors: "Tablet", matchMedia: fine }, { os: "windows", captures: true }],
  ];
  for (const [name, nav, hints, expected] of cases) {
    test(name, () => {
      const p = detectPlatform(nav, hints);
      for (const [k, v] of Object.entries(expected)) {
        if (k === "captures") assert.equal(capturesSystemKeys(p), v, `${name}: capturesSystemKeys`);
        else assert.equal(p[k], v, `${name}: ${k}`);
      }
    });
  }

  test("random junk in every field, getters that throw: never throws, known values", () => {
    const rng = mulberry32(4242);
    const junk = () =>
      pick(rng, [undefined, null, "", 0, NaN, Infinity, true, [], {}, "Macintosh", "iPad", "CrOS Android", [{ brand: "Chromium" }], [{}, null, 3], { platform: "macOS" }, ["Tablet"], ["Desktop", "Mobile"], pick(rng, Object.values(UAS)).slice(0, int(rng, 0, 120))]);
    const hostile = () => {
      const o = {};
      for (const k of ["userAgent", "maxTouchPoints", "userAgentData", "platform", "brands", "mobile"]) {
        if (rng() < 0.3) Object.defineProperty(o, k, { get() { throw new Error("hostile"); } });
        else o[k] = junk();
      }
      return o;
    };
    for (let i = 0; i < 5000; i++) {
      const nav = rng() < 0.2 ? hostile() : { userAgent: junk(), maxTouchPoints: junk(), userAgentData: rng() < 0.5 ? junk() : { platform: junk(), brands: junk(), mobile: junk() } };
      const hints = { matchMedia: rng() < 0.5 ? junk() : (q) => ({ matches: rng() < 0.5 }), formFactors: junk() };
      let p;
      assert.doesNotThrow(() => {
        p = detectPlatform(nav, hints);
      }, `iteration ${i}`);
      assert.ok(OSES.includes(p.os), `os ${p.os}`);
      assert.ok(BROWSERS.includes(p.browser), `browser ${p.browser}`);
      assert.ok(ENGINES.includes(p.engine), `engine ${p.engine}`);
      assert.equal(typeof capturesSystemKeys(p), "boolean");
      if (p.touchFirst) assert.equal(capturesSystemKeys(p), false, "touch-first never captures");
    }
  });
});
