// Drives web/lock.js with fake window, document, navigator and clock: which API each kind of
// browser gets, what happens when requests are refused, reject or never settle, and the
// promises to the parent (unlock always works, and exactly once).
//   npm run web:test

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  BROWSER_ESC_MIN_MS,
  CONFIRM_WAIT_MS,
  CONFIRM_WINDOW_MS,
  createBabyLock,
  describeLock,
  KEY_IDLE_MS,
  LOCK_STORAGE_KEY,
  META_NOTICE_MS,
  REENGAGE_QUIET_MS,
  REQUEST_STALE_MS,
  UNLOCK_HOLD_MS,
} from "../lock.js";

// ---------------------------------------------------------------------------
// Fakes

/** Lets every pending promise callback run. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

function named(name, message = name) {
  const error = new Error(message);
  error.name = name;
  return error;
}

function defer() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeEvent(type, props = {}) {
  return {
    type,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    ...props,
  };
}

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
    this.listeners = this.listeners.filter(
      (l) => !(l.type === type && l.fn === fn && l.capture === capture),
    );
  }
  dispatch(type, props = {}) {
    return this.fire(makeEvent(type, props));
  }
  /** Runs this target's listeners for an event that may already have visited another target. */
  fire(event) {
    for (const l of [...this.listeners]) if (l.type === event.type) l.fn(event);
    return event;
  }
  has(type) {
    return this.listeners.some((l) => l.type === type);
  }
}

/** An element as far as lock.js cares: listeners, containment, pointer capture. */
class FakeElement extends FakeTarget {
  children = [];
  releasedCaptures = [];
  contains(node) {
    return node === this || this.children.some((child) => child.contains(node));
  }
  releasePointerCapture(pointerId) {
    this.releasedCaptures.push(pointerId);
  }
}

function fakeClock() {
  let t = 10_000;
  let nextId = 0;
  const timers = new Map();
  return {
    now: () => t,
    setTimeout(fn, ms) {
      timers.set(++nextId, { at: t + ms, fn });
      return nextId;
    },
    clearTimeout: (id) => void timers.delete(id),
    /** Moves time forward, firing due timers in order. */
    advance(ms) {
      const end = t + ms;
      for (;;) {
        let next = null;
        for (const [id, timer] of timers) {
          if (timer.at <= end && (!next || timer.at < next.timer.at)) next = { id, timer };
        }
        if (!next) break;
        timers.delete(next.id);
        t = next.timer.at;
        next.timer.fn();
      }
      t = end;
    },
    pending: () => timers.size,
  };
}

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => void map.set(k, String(v)),
    removeItem: (k) => void map.delete(k),
  };
}

/**
 * A fake browser. Modes for fullscreen / keyboard / pointer / wake:
 *   "grant" | "reject" | "throw" | "hang" (never settles) | "manual" (test settles it) |
 *   "none" (no promise returned) | "missing" (API absent)
 * fullscreen may also be a function (request, index) => mode.
 */
function makeEnv(o = {}) {
  const calls = [];
  const clock = fakeClock();
  const win = new FakeTarget();
  const doc = new FakeTarget();
  const root = new FakeElement();
  const cfg = {
    fullscreen: "grant",
    keyboard: "grant",
    pointer: "grant",
    wake: "grant",
    exitFullscreen: "grant",
    knowsOption: false, // the browser reads requestFullscreen({ keyboardLock })
    optionValues: ["browser"],
    activationApi: true, // navigator.userActivation exists
    consumesActivation: true, // a fullscreen request uses the gesture up
    pointerInFullscreen: false, // Firefox: pointer lock needs no gesture while fullscreen
    pointerLostOnFullscreen: false, // Firefox: entering fullscreen drops pointer lock
    pointerLostWithFullscreen: true, // Chromium: leaving fullscreen drops pointer lock
    ...o,
  };
  const activation = { isActive: false };

  doc.documentElement = root;
  doc.fullscreenElement = null;
  doc.fullscreenEnabled = cfg.fullscreen !== "missing";
  doc.pointerLockElement = null;
  doc.visibilityState = "visible";

  const env = {
    calls,
    clock,
    win,
    doc,
    cfg,
    activation,
    fsRequests: [],
    kbRequests: [],
    wakeRequests: [],
    sentinels: [],
    changes: [],
    unlocks: [],
    enterFullscreen() {
      if (cfg.pointerLostOnFullscreen && doc.pointerLockElement) {
        doc.pointerLockElement = null;
        doc.dispatch("pointerlockchange");
      }
      doc.fullscreenElement = root;
      doc.dispatch("fullscreenchange");
    },
    /** Fullscreen ends without the page asking: Esc, a swipe, the browser's long-Esc exit. */
    dropFullscreen() {
      if (cfg.pointerLostWithFullscreen && doc.pointerLockElement) env.losePointerLock();
      doc.fullscreenElement = null;
      doc.dispatch("fullscreenchange");
    },
    /** The browser hands out pointer lock (an answer to a request, however late). */
    grantPointerLock() {
      doc.pointerLockElement = root;
      doc.dispatch("pointerlockchange");
    },
    /** The browser takes pointer lock away. */
    losePointerLock() {
      doc.pointerLockElement = null;
      doc.dispatch("pointerlockchange");
    },
    /** Runs fn as the browser would run a handler for a real user gesture. */
    gesture(fn) {
      activation.isActive = true;
      return fn();
    },
    key(key, props = {}) {
      if (key !== "Escape") activation.isActive = true; // Esc is not user activation
      return win.dispatch("keydown", { key, code: key, ...props });
    },
    keyUp(key, props = {}) {
      return win.dispatch("keyup", { key, code: key, ...props });
    },
    pointerDown(pointerType, pointerId = 1) {
      if (pointerType === "mouse") activation.isActive = true;
      return win.dispatch("pointerdown", { pointerType, pointerId });
    },
    pointerUp(pointerType, pointerId = 1) {
      if (pointerType !== "mouse") activation.isActive = true;
      return win.dispatch("pointerup", { pointerType, pointerId });
    },
    /**
     * A pointer event on an element, delivered as a browser does: the window's capturing
     * listeners first, then the element's own.
     */
    pointer(type, target, props = {}) {
      const pointerType = props.pointerType ?? "touch";
      if (type === "pointerdown" && pointerType === "mouse") activation.isActive = true;
      if (type === "pointerup" && pointerType !== "mouse") activation.isActive = true;
      const event = makeEvent(type, { target, pointerType, pointerId: 1, button: 0, clientX: 5, clientY: 5, ...props });
      win.fire(event);
      target.fire(event);
      return event;
    },
    /** A click, however it was produced (finger, mouse, screen reader, switch). */
    click(target) {
      activation.isActive = true;
      return target.fire(makeEvent("click", { target }));
    },
    back() {
      const h = win.history;
      if (h.index === 0) return;
      h.index -= 1;
      h.state = h.entries[h.index];
      win.dispatch("popstate");
    },
  };

  if (cfg.fullscreen !== "missing") {
    root.requestFullscreen = (opts) => {
      calls.push("requestFullscreen");
      const request = { opts, optionSeen: undefined, deferred: defer(), hadActivation: activation.isActive };
      const index = env.fsRequests.push(request) - 1;
      if (cfg.knowsOption && opts) {
        // WebIDL: read the known member; an invalid enum value rejects before anything else.
        request.optionSeen = opts.keyboardLock;
        if (request.optionSeen !== undefined && !cfg.optionValues.includes(request.optionSeen)) {
          return Promise.reject(new TypeError("invalid keyboardLock"));
        }
      }
      const mode = typeof cfg.fullscreen === "function" ? cfg.fullscreen(request, index) : cfg.fullscreen;
      if (mode === "throw") throw named("NotAllowedError");
      if (cfg.activationApi && !activation.isActive) return Promise.reject(named("NotAllowedError"));
      if (cfg.consumesActivation) activation.isActive = false;
      switch (mode) {
        case "grant":
          // Like a browser: the change event fires first, then the promise resolves.
          return Promise.resolve().then(() => env.enterFullscreen());
        case "reject":
          return Promise.reject(named("NotAllowedError"));
        case "hang":
          return new Promise(() => undefined);
        case "manual":
          return request.deferred.promise;
        case "none":
          return undefined;
        default:
          throw new Error(`unknown fullscreen mode ${mode}`);
      }
    };
  }
  doc.exitFullscreen = () => {
    calls.push("exitFullscreen");
    if (cfg.exitFullscreen === "throw") throw named("InvalidStateError");
    if (cfg.exitFullscreen === "hang") return new Promise(() => undefined);
    return Promise.resolve().then(() => env.dropFullscreen());
  };

  if (cfg.pointer !== "missing") {
    root.requestPointerLock = () => {
      calls.push("requestPointerLock");
      if (cfg.pointer === "throw") throw named("NotAllowedError");
      if (cfg.pointer === "reject") return Promise.reject(named("NotAllowedError"));
      // Like Chromium: no user activation, no pointer lock. Asking does not use it up.
      const allowed = !cfg.activationApi || activation.isActive || (cfg.pointerInFullscreen && doc.fullscreenElement);
      if (!allowed) return Promise.reject(named("NotAllowedError", "A user gesture is required"));
      if (cfg.pointer === "hang") return new Promise(() => undefined);
      if (cfg.pointer === "none") return undefined;
      return Promise.resolve().then(() => {
        doc.pointerLockElement = root;
        doc.dispatch("pointerlockchange");
      });
    };
  }
  doc.exitPointerLock = () => {
    calls.push("exitPointerLock");
    if (cfg.exitPointerLock === "throw") throw named("InvalidStateError");
    if (cfg.exitPointerLock === "keep") return; // a browser that ignores the call
    doc.pointerLockElement = null;
    doc.dispatch("pointerlockchange");
  };

  const nav = {};
  if (cfg.activationApi) nav.userActivation = activation;
  if (cfg.keyboard !== "missing") {
    nav.keyboard = {
      lock() {
        calls.push("keyboard.lock");
        const deferred = defer();
        env.kbRequests.push(deferred);
        switch (cfg.keyboard) {
          case "throw":
            throw named("InvalidStateError");
          case "reject":
            return Promise.reject(named("NotAllowedError"));
          case "hang":
            return new Promise(() => undefined);
          case "manual":
            return deferred.promise;
          default:
            return Promise.resolve();
        }
      },
      unlock() {
        calls.push("keyboard.unlock");
        if (cfg.keyboardUnlock === "throw") throw named("InvalidStateError");
      },
    };
  }
  if (cfg.wake !== "missing") {
    nav.wakeLock = {
      request(type) {
        calls.push(`wakeLock.request:${type}`);
        const sentinel = new FakeTarget();
        sentinel.released = false;
        sentinel.release = () => {
          if (cfg.wakeRelease === "throw") throw named("InvalidStateError");
          if (sentinel.released) return Promise.resolve();
          sentinel.released = true;
          sentinel.dispatch("release");
          return Promise.resolve();
        };
        const deferred = defer();
        env.wakeRequests.push({ sentinel, deferred });
        switch (cfg.wake) {
          case "throw":
            throw named("NotAllowedError");
          case "reject":
            return Promise.reject(named("NotAllowedError"));
          case "hang":
            return new Promise(() => undefined);
          case "manual":
            return deferred.promise;
          default:
            env.sentinels.push(sentinel);
            return Promise.resolve(sentinel);
        }
      },
    };
  }

  win.isSecureContext = cfg.secure ?? true;
  win.history = {
    entries: [cfg.historyState ?? null],
    index: 0,
    state: cfg.historyState ?? null,
    pushState(state) {
      if (cfg.history === "throw") throw named("SecurityError");
      this.entries = this.entries.slice(0, this.index + 1);
      this.entries.push(state);
      this.index += 1;
      this.state = state;
    },
    replaceState(state) {
      if (cfg.history === "throw") throw named("SecurityError");
      this.entries[this.index] = state;
      this.state = state;
    },
  };

  // The page around the lock: a stage, the corner button with its icon, the Unlock button.
  env.root = root;
  env.stage = new FakeElement();
  env.corner = new FakeElement();
  env.cornerIcon = new FakeElement();
  env.corner.children.push(env.cornerIcon);
  env.confirmButton = new FakeElement();
  /** What elementFromPoint() answers: the element under the moving pointer. */
  env.under = env.stage;
  doc.elementFromPoint = () => {
    calls.push("elementFromPoint");
    return env.under;
  };
  /** Wires the two buttons the way app.js does. */
  env.wire = () => env.lock.wireCorner(env.corner, env.confirmButton);
  env.count = (name) => calls.filter((c) => c === name).length;

  env.storage = cfg.storage ?? fakeStorage();
  env.nav = nav;
  env.baseline = () => ({ win: win.listeners.length, doc: doc.listeners.length });
  env.create = (extra = {}) =>
    createBabyLock({
      window: win,
      document: doc,
      navigator: nav,
      storage: env.storage,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      systemKeys: cfg.systemKeys ?? false,
      ...("metaRule" in cfg ? { metaRule: cfg.metaRule } : {}),
      onChange: (status) => env.changes.push(status),
      onUnlock: (why) => env.unlocks.push(why),
      ...extra,
    });
  env.lock = env.create();
  /** Lock as the Baby Lock button does: inside a click. */
  env.lockByClick = (pointerType = "mouse") => env.gesture(() => env.lock.lock({ pointerType }));
  return env;
}

/** A locked page that has reached fullscreen. */
async function locked(o = {}, pointerType = "mouse") {
  const env = makeEnv(o);
  env.lockByClick(pointerType);
  await flush();
  return env;
}

/** Locked, fullscreen, and the pointer locked too: a key has been pressed, then a mouse clicked. */
async function pointerLocked(o = CHROMIUM_WINDOWS) {
  const env = await locked(o, "mouse");
  env.key("a");
  env.keyUp("a");
  env.pointerDown("mouse");
  await flush();
  assert.equal(env.lock.status().pointerLocked, true, "setup: pointer lock");
  return env;
}

/** Fullscreen was just lost; this waits out the time in which nothing asks for it again. */
function afterQuiet(env) {
  env.clock.advance(REENGAGE_QUIET_MS);
}

const CHROMIUM_WINDOWS = { systemKeys: true };
const CHROMIUM_MAC = { systemKeys: false };
const SAFARI_NEW = { keyboard: "missing", knowsOption: true };
const FIREFOX_OLD = { keyboard: "missing", knowsOption: false };
const IPHONE = { keyboard: "missing", fullscreen: "missing", pointer: "missing", wake: "missing" };

// ---------------------------------------------------------------------------

describe("API choice per tier", () => {
  test("Chromium: keyboard.lock() first, then fullscreen, in the click itself", () => {
    const env = makeEnv({ ...CHROMIUM_WINDOWS, keyboard: "hang" });
    env.lockByClick("touch");
    // Synchronously, with keyboard.lock() still unsettled: the gesture was not spent on an await.
    assert.deepEqual(env.calls.slice(0, 2), ["keyboard.lock", "requestFullscreen"]);
    assert.equal(env.fsRequests[0].hadActivation, true);
  });

  test("Chromium on Windows: Strong once the lock is granted and fullscreen is on", async () => {
    const env = makeEnv(CHROMIUM_WINDOWS);
    assert.equal(env.lock.status().expected, "strong");
    env.lockByClick();
    const s0 = env.lock.status();
    assert.equal(s0.locked, true);
    assert.notEqual(s0.level, "strong", "nothing is granted yet, so nothing is claimed yet");
    assert.equal(s0.reason, "requesting");
    await flush();
    const s = env.lock.status();
    assert.deepEqual(
      { level: s.level, fullscreen: s.fullscreen, keyboard: s.keyboard, reason: s.reason },
      { level: "strong", fullscreen: true, keyboard: "api", reason: null },
    );
    assert.equal(env.fsRequests.length, 1);
  });

  test("Chromium on macOS: granted and fullscreen, but only Partial", async () => {
    const env = await locked(CHROMIUM_MAC);
    const s = env.lock.status();
    assert.equal(s.keyboard, "api");
    assert.equal(s.level, "partial");
    assert.equal(s.expected, "partial");
  });

  test("Safari 26.4+ / Firefox 151+: fullscreen with keyboardLock, detected by the read", async () => {
    const env = await locked(SAFARI_NEW);
    assert.equal(env.calls.includes("keyboard.lock"), false);
    assert.equal(env.fsRequests.length, 1);
    assert.equal(env.fsRequests[0].optionSeen, "browser");
    assert.equal(env.fsRequests[0].opts.navigationUI, "hide");
    const s = env.lock.status();
    assert.equal(s.keyboard, "fullscreen");
    assert.equal(s.level, "partial");
  });

  test("the fullscreen option never makes Strong, even where system keys could be captured", async () => {
    const env = await locked({ ...SAFARI_NEW, systemKeys: true });
    assert.equal(env.lock.status().keyboard, "fullscreen");
    assert.equal(env.lock.status().level, "partial");
  });

  test("older browsers: the option is ignored, so plain fullscreen and no keyboard claim", async () => {
    const env = await locked(FIREFOX_OLD);
    assert.equal(env.fsRequests.length, 1);
    const s = env.lock.status();
    assert.equal(s.fullscreen, true);
    assert.equal(s.keyboard, "none");
    assert.equal(s.level, "partial");
  });

  test("iPhone: no fullscreen API, so play only, and still unlockable", async () => {
    const env = await locked(IPHONE, "touch");
    const s = env.lock.status();
    assert.deepEqual(
      { locked: s.locked, level: s.level, reason: s.reason, expected: s.expected },
      { locked: true, level: "play-only", reason: "unsupported", expected: "play-only" },
    );
    assert.deepEqual(env.calls, []);
    env.key("a");
    env.pointerUp("touch");
    assert.deepEqual(env.calls, []);
    assert.equal(env.lock.beginHold("touch", 7), true);
    env.clock.advance(UNLOCK_HOLD_MS);
    assert.deepEqual(env.unlocks, ["touch-hold"]);
    assert.equal(env.lock.status().locked, false);
  });

  test("insecure origin: no keyboard API, fullscreen only, and the status says so", async () => {
    const env = await locked({ keyboard: "missing", wake: "missing", secure: false, systemKeys: true });
    const s = env.lock.status();
    assert.equal(s.secure, false);
    assert.equal(s.level, "partial");
    assert.equal(s.expected, "partial");
    assert.match(describeLock(s, { os: "windows", engine: "chromium" }).detail, /HTTPS/);
  });

  test("systemKeys may be a function, asked each time: a platform refined later changes the level", async () => {
    let captures = true;
    const env = makeEnv();
    env.lock = env.create({ systemKeys: () => captures });
    assert.equal(env.lock.status().expected, "strong");
    env.lockByClick();
    await flush();
    assert.equal(env.lock.status().level, "strong");
    captures = false; // the device turned out to be a tablet
    assert.equal(env.lock.status().level, "partial");
    assert.equal(env.lock.status().expected, "partial");
    env.lock = env.create({
      systemKeys: () => {
        throw new Error("boom");
      },
    });
    assert.equal(env.lock.status().expected, "partial", "a throwing function counts as no");
  });

  test("locking while already fullscreen does not claim the fullscreen option took effect", async () => {
    const env = makeEnv(SAFARI_NEW);
    env.gesture(() => void env.lock.setFullscreen(true));
    await flush();
    assert.equal(env.lock.status().fullscreen, true);
    env.lockByClick();
    await flush();
    const s = env.lock.status();
    assert.equal(s.level, "partial");
    assert.equal(s.keyboard, "none");
  });
});

describe("keyboard lock outcomes", () => {
  test("rejected: Partial even where Strong was possible", async () => {
    const env = await locked({ ...CHROMIUM_WINDOWS, keyboard: "reject" });
    const s = env.lock.status();
    assert.equal(s.fullscreen, true);
    assert.equal(s.keyboard, "none");
    assert.equal(s.level, "partial");
  });

  test("never settles (permission prompt left open): pending, Partial, upgraded if granted later", async () => {
    const env = await locked({ ...CHROMIUM_WINDOWS, keyboard: "manual" });
    assert.equal(env.lock.status().keyboard, "pending");
    assert.equal(env.lock.status().level, "partial");
    env.kbRequests[0].resolve();
    await flush();
    assert.equal(env.lock.status().level, "strong");
  });

  test("throws synchronously: fullscreen is still requested in the same gesture", async () => {
    const env = makeEnv({ ...CHROMIUM_WINDOWS, keyboard: "throw" });
    env.lockByClick("touch");
    assert.deepEqual(env.calls.slice(0, 2), ["keyboard.lock", "requestFullscreen"]);
    assert.equal(env.fsRequests[0].hadActivation, true);
    await flush();
    assert.equal(env.lock.status().level, "partial");
  });

  test("a grant that arrives for an earlier lock does not upgrade the current one", async () => {
    const env = await locked({ ...CHROMIUM_WINDOWS, keyboard: "manual" });
    env.key("Escape");
    env.clock.advance(UNLOCK_HOLD_MS);
    await flush();
    assert.equal(env.lock.status().locked, false);
    env.lockByClick();
    await flush();
    assert.equal(env.kbRequests.length, 2);
    env.kbRequests[0].resolve();
    await flush();
    assert.equal(env.lock.status().keyboard, "pending");
    assert.equal(env.lock.status().level, "partial");
    env.kbRequests[1].resolve();
    await flush();
    assert.equal(env.lock.status().level, "strong");
  });

  test("a grant that arrives after unlock changes nothing", async () => {
    const env = await locked({ ...CHROMIUM_WINDOWS, keyboard: "manual" });
    env.lock.unlock();
    env.kbRequests[0].resolve();
    await flush();
    const s = env.lock.status();
    assert.equal(s.locked, false);
    assert.equal(s.level, null);
    assert.equal(s.keyboard, "none");
  });
});

describe("fullscreen refused, rejecting or never settling", () => {
  for (const mode of ["reject", "throw"]) {
    test(`${mode}: stays locked as play only, retries on the next gesture, unlocks`, async () => {
      const env = makeEnv({ ...CHROMIUM_WINDOWS, fullscreen: mode });
      env.lockByClick();
      await flush();
      let s = env.lock.status();
      assert.deepEqual(
        { locked: s.locked, level: s.level, reason: s.reason },
        { locked: true, level: "play-only", reason: "refused" },
      );
      const before = env.fsRequests.length;
      env.cfg.fullscreen = "grant";
      env.key("a");
      assert.equal(env.fsRequests.length, before + 1);
      await flush();
      s = env.lock.status();
      assert.equal(s.level, "strong");
      env.key("Escape");
      env.clock.advance(UNLOCK_HOLD_MS);
      assert.deepEqual(env.unlocks, ["esc-hold"]);
    });
  }

  test("never settles: no pile-up of requests, a retry once stale, and unlock still works", async () => {
    const env = makeEnv({ ...CHROMIUM_WINDOWS, fullscreen: "hang" });
    env.lockByClick();
    await flush();
    assert.equal(env.lock.status().reason, "requesting");
    assert.equal(env.lock.status().level, "play-only");
    env.clock.advance(100);
    env.key("a");
    env.pointerDown("mouse");
    assert.equal(env.fsRequests.length, 1, "one request at a time");
    env.clock.advance(REQUEST_STALE_MS);
    env.key("b");
    assert.equal(env.fsRequests.length, 2, "a hung request must not block the next try forever");
    env.key("Escape");
    env.clock.advance(UNLOCK_HOLD_MS);
    assert.deepEqual(env.unlocks, ["esc-hold"]);
    assert.equal(env.lock.status().locked, false);
  });

  test("never settles but fullscreen arrives: the event, not the promise, sets the level", async () => {
    const env = makeEnv({ ...CHROMIUM_WINDOWS, fullscreen: "hang" });
    env.lockByClick();
    await flush();
    env.enterFullscreen();
    assert.equal(env.lock.status().level, "strong");
    // And the hung promise no longer counts as a request in flight.
    env.dropFullscreen();
    afterQuiet(env);
    env.key("a");
    assert.equal(env.fsRequests.length, 2);
  });

  test("no promise returned (old engines): the change event completes the request", async () => {
    const env = makeEnv({ ...FIREFOX_OLD, fullscreen: "none" });
    env.lockByClick();
    await flush();
    assert.equal(env.lock.status().reason, "requesting");
    env.enterFullscreen();
    assert.equal(env.lock.status().level, "partial");
  });

  test("resolves without going fullscreen: the document is believed, not the promise", async () => {
    const env = makeEnv({ ...CHROMIUM_WINDOWS, fullscreen: "manual" });
    env.lockByClick();
    env.fsRequests[0].deferred.resolve();
    await flush();
    const s = env.lock.status();
    assert.deepEqual({ level: s.level, reason: s.reason }, { level: "play-only", reason: "refused" });
    env.key("a");
    assert.equal(env.fsRequests.length, 2);
  });

  test("resolves only after unlock: the late answer does not re-lock or unlock twice", async () => {
    const env = makeEnv({ ...CHROMIUM_WINDOWS, fullscreen: "manual" });
    env.lockByClick();
    await flush();
    env.key("Escape");
    env.clock.advance(UNLOCK_HOLD_MS);
    assert.deepEqual(env.unlocks, ["esc-hold"]);
    env.enterFullscreen();
    env.fsRequests[0].deferred.resolve();
    await flush();
    assert.equal(env.lock.status().locked, false);
    assert.equal(env.lock.status().level, null);
    assert.deepEqual(env.unlocks, ["esc-hold"]);
  });

  test("rejects after unlock and relock: the old rejection does not mark the new lock refused", async () => {
    const env = makeEnv({ ...CHROMIUM_WINDOWS, fullscreen: "manual" });
    env.lockByClick();
    env.lock.unlock();
    env.cfg.fullscreen = "grant";
    env.lockByClick();
    await flush();
    assert.equal(env.lock.status().level, "strong");
    env.fsRequests[0].deferred.reject(named("NotAllowedError"));
    await flush();
    assert.equal(env.lock.status().level, "strong");
    assert.equal(env.fsRequests.length, 2);
  });

  test("a stale request that fails late does not disturb the newer request in flight", async () => {
    const env = makeEnv({ ...SAFARI_NEW, fullscreen: "manual", consumesActivation: false });
    env.lockByClick();
    env.clock.advance(REQUEST_STALE_MS);
    env.key("a");
    assert.equal(env.fsRequests.length, 2);
    env.fsRequests[0].deferred.reject(named("NotAllowedError"));
    await flush();
    assert.equal(env.fsRequests.length, 2, "no fallthrough request on behalf of the stale one");
    assert.equal(env.lock.status().reason, "requesting");
    env.enterFullscreen();
    env.fsRequests[1].deferred.resolve();
    await flush();
    assert.equal(env.lock.status().keyboard, "fullscreen");
  });

  test("option rejected: plain fullscreen in the same gesture, and the option is dropped once plain works", async () => {
    const env = makeEnv({ ...SAFARI_NEW, optionValues: ["system"] });
    env.lockByClick();
    await flush();
    assert.equal(env.fsRequests.length, 2);
    assert.equal("keyboardLock" in env.fsRequests[1].opts, false);
    let s = env.lock.status();
    assert.equal(s.fullscreen, true);
    assert.equal(s.keyboard, "none");
    assert.equal(s.level, "partial");
    env.dropFullscreen();
    afterQuiet(env);
    env.key("a");
    assert.equal(env.fsRequests.length, 3);
    assert.equal("keyboardLock" in env.fsRequests[2].opts, false);
    await flush();
    s = env.lock.status();
    assert.equal(s.fullscreen, true);
  });

  test("one rejection of the option does not switch it off for good: the next lock asks with it again", async () => {
    // A browser that knows the option but rejects it for now (a transient refusal).
    let rejectOption = true;
    const env = makeEnv({
      ...SAFARI_NEW,
      fullscreen: (request) => (rejectOption && request.optionSeen !== undefined ? "reject" : "grant"),
    });
    env.lockByClick();
    await flush();
    env.key("a"); // the rejection used the click up; the next key asks without the option
    await flush();
    assert.equal(env.fsRequests.length, 2);
    assert.equal(env.fsRequests[1].optionSeen, undefined);
    assert.equal(env.lock.status().fullscreen, true);
    assert.equal(env.lock.status().keyboard, "none");
    env.dropFullscreen();
    afterQuiet(env);
    env.key("a");
    await flush();
    assert.equal(env.fsRequests[2].optionSeen, undefined, "within this lock the option stays off");

    env.lock.unlock();
    await flush();
    rejectOption = false;
    env.lockByClick();
    await flush();
    assert.equal(env.fsRequests[3].optionSeen, "browser", "a new lock gives the option a fresh start");
    assert.equal(env.lock.status().keyboard, "fullscreen");
  });

  test("a rejected option is not followed by a plain request inside the quiet time after a loss", async () => {
    for (const waitedOut of [false, true]) {
      // Locked while already fullscreen: the lock's own request is still open when fullscreen goes.
      const env = makeEnv({
        ...SAFARI_NEW,
        consumesActivation: false,
        fullscreen: (request, index) => (index === 0 ? "grant" : index === 1 ? "manual" : "hang"),
      });
      await env.gesture(() => env.lock.setFullscreen(true));
      env.lockByClick();
      env.dropFullscreen();
      if (waitedOut) afterQuiet(env);
      env.fsRequests[1].deferred.reject(named("TypeError"));
      await flush();
      assert.equal(env.fsRequests.length, waitedOut ? 3 : 2, `quiet time over: ${waitedOut}`);
    }
  });

  test("fullscreen itself refused (with and without the option): the option is not blamed", async () => {
    // Every fullscreen failure is a TypeError, so the error cannot tell the two cases apart.
    const env = makeEnv({ ...SAFARI_NEW, consumesActivation: false, fullscreen: "reject" });
    env.lockByClick();
    await flush();
    assert.equal(env.fsRequests.length, 2, "option request, then the plain fallthrough");
    assert.equal(env.lock.status().reason, "refused");
    env.cfg.fullscreen = "grant";
    env.key("a");
    await flush();
    assert.equal(env.fsRequests.length, 3);
    assert.equal(env.fsRequests[2].optionSeen, "browser", "the option gets another go");
    assert.equal(env.lock.status().keyboard, "fullscreen");
  });

  test("option request rejected and the gesture is gone: no blind second call, plain on the next gesture", async () => {
    const env = makeEnv({ ...SAFARI_NEW, fullscreen: "reject" });
    env.lockByClick();
    await flush();
    assert.equal(env.fsRequests.length, 1);
    assert.equal(env.lock.status().reason, "refused");
    env.cfg.fullscreen = "grant";
    env.key("a");
    assert.equal(env.fsRequests.length, 2);
    // Never two option requests in a row: a browser that spends the gesture on rejecting the
    // option would otherwise never reach fullscreen.
    assert.equal("keyboardLock" in env.fsRequests[1].opts, false);
    await flush();
    assert.equal(env.lock.status().fullscreen, true);
    assert.equal(env.lock.status().keyboard, "none");
  });

  test("option request rejected, then plain rejected on the next gesture: the option is tried again", async () => {
    const env = makeEnv({ ...SAFARI_NEW, fullscreen: "reject" });
    env.lockByClick();
    await flush();
    env.key("a");
    await flush();
    assert.equal("keyboardLock" in env.fsRequests[1].opts, false);
    env.cfg.fullscreen = "grant";
    env.key("b");
    await flush();
    assert.equal(env.fsRequests[2].optionSeen, "browser");
    assert.equal(env.lock.status().keyboard, "fullscreen");
  });

  test("a failed option request in one lock does not carry over to the next lock", async () => {
    const env = makeEnv({ ...SAFARI_NEW, fullscreen: "reject" });
    env.lockByClick();
    await flush();
    env.lock.unlock();
    env.cfg.fullscreen = "grant";
    env.lockByClick();
    await flush();
    assert.equal(env.fsRequests[1].optionSeen, "browser");
    assert.equal(env.lock.status().keyboard, "fullscreen");
  });

  test("without navigator.userActivation the fallthrough still tries plain fullscreen", async () => {
    const env = makeEnv({ ...SAFARI_NEW, activationApi: false, optionValues: [] });
    env.lockByClick();
    await flush();
    assert.equal(env.fsRequests.length, 2);
    assert.equal(env.lock.status().fullscreen, true);
  });
});

describe("fullscreen lost: by itself, or by the browser's long Esc", () => {
  test("lost with no Esc: stays locked, level drops to play only, no unlock", async () => {
    const env = await locked(CHROMIUM_WINDOWS);
    assert.equal(env.lock.status().level, "strong");
    env.dropFullscreen();
    const s = env.lock.status();
    assert.deepEqual(
      { locked: s.locked, level: s.level, reason: s.reason },
      { locked: true, level: "play-only", reason: "lost" },
    );
    assert.deepEqual(env.unlocks, []);
    assert.equal(env.storage.getItem(LOCK_STORAGE_KEY), "1");
    assert.equal(env.changes.at(-1).level, "play-only", "the UI was told");
  });

  test("a short Esc tap that drops fullscreen is not an unlock", async () => {
    const env = await locked(FIREFOX_OLD);
    env.key("Escape");
    env.clock.advance(40);
    env.dropFullscreen();
    env.clock.advance(60);
    env.keyUp("Escape");
    assert.equal(env.lock.status().locked, true);
    assert.equal(env.lock.status().reason, "lost");
    assert.deepEqual(env.unlocks, []);
    env.clock.advance(10_000);
    assert.deepEqual(env.unlocks, []);
  });

  test("Firefox: the Esc that leaves fullscreen never reaches the page, and no repeat follows", async () => {
    // Firefox acts on Esc at key-up and hides both key events from a fullscreen page. A key
    // held on sends nothing either: nothing here depends on auto-repeat.
    const env = await locked(FIREFOX_OLD);
    env.dropFullscreen();
    assert.equal(env.lock.status().hold, null);
    env.clock.advance(60_000);
    assert.deepEqual(env.unlocks, [], "an Esc the page never saw cannot unlock, however long it is held");
    assert.equal(env.lock.status().locked, true);
    assert.equal(env.lock.status().reason, "lost");
  });

  test("tap Esc, then hold it: the second press reaches the page and unlocks after 2s", async () => {
    const env = await locked(FIREFOX_OLD);
    env.dropFullscreen(); // the tap, unseen
    env.clock.advance(600);
    env.key("Escape"); // a fresh press, not a repeat; no key-up and no repeat ever follow
    assert.equal(env.fsRequests.length, 1, "the held Esc must not ask for fullscreen again");
    env.clock.advance(UNLOCK_HOLD_MS - 1);
    assert.deepEqual(env.unlocks, []);
    env.clock.advance(1);
    assert.deepEqual(env.unlocks, ["esc-hold"]);
  });

  test("an Esc key-up with no key-down (the browser swallowed it) changes nothing", async () => {
    const env = await locked(FIREFOX_OLD);
    env.dropFullscreen();
    const event = env.keyUp("Escape");
    assert.equal(event.defaultPrevented, true);
    assert.equal(env.lock.status().hold, null);
    env.clock.advance(10_000);
    assert.deepEqual(env.unlocks, []);
    assert.equal(env.fsRequests.length, 1);
  });

  test("the browser's long-Esc exit (before our 2s) is the parent unlocking, exactly once", async () => {
    const env = await locked(CHROMIUM_WINDOWS);
    env.key("Escape");
    env.clock.advance(1500);
    env.dropFullscreen();
    assert.deepEqual(env.unlocks, ["browser-esc"]);
    assert.equal(env.lock.status().locked, false);
    assert.equal(env.clock.pending(), 0, "our own hold timer was cancelled");
    // Key repeats and the key-up all arrive afterwards.
    env.clock.advance(1000);
    env.key("Escape", { repeat: true });
    env.keyUp("Escape");
    await flush();
    assert.deepEqual(env.unlocks, ["browser-esc"]);
    assert.equal(env.clock.pending(), 0);
    assert.equal(env.calls.filter((c) => c === "keyboard.unlock").length, 1);
  });

  test("the exit counts from 1s of Esc: not a millisecond earlier", async () => {
    const early = await locked(CHROMIUM_WINDOWS);
    early.key("Escape");
    early.clock.advance(BROWSER_ESC_MIN_MS - 1);
    early.dropFullscreen();
    assert.deepEqual(early.unlocks, []);
    assert.equal(early.lock.status().reason, "lost");
    // Esc is still down: our own timer finishes the job.
    early.clock.advance(UNLOCK_HOLD_MS - BROWSER_ESC_MIN_MS + 1);
    assert.deepEqual(early.unlocks, ["esc-hold"]);

    const onTime = await locked(CHROMIUM_WINDOWS);
    onTime.key("Escape");
    onTime.clock.advance(BROWSER_ESC_MIN_MS);
    onTime.dropFullscreen();
    assert.deepEqual(onTime.unlocks, ["browser-esc"]);
  });

  test("Esc held 1.2s and released: fullscreen lost 150ms later keeps the lock", async () => {
    const env = await locked(CHROMIUM_WINDOWS);
    env.key("Escape");
    env.clock.advance(1200);
    env.keyUp("Escape");
    env.clock.advance(150);
    env.dropFullscreen();
    assert.deepEqual(env.unlocks, []);
    const s = env.lock.status();
    assert.deepEqual({ locked: s.locked, level: s.level, reason: s.reason }, { locked: true, level: "play-only", reason: "lost" });
    env.clock.advance(10_000);
    assert.deepEqual(env.unlocks, []);
  });

  test("Esc released one millisecond before the exit: still no unlock", async () => {
    const env = await locked(CHROMIUM_WINDOWS);
    env.key("Escape");
    env.clock.advance(1600);
    env.keyUp("Escape");
    env.clock.advance(1);
    env.dropFullscreen();
    assert.deepEqual(env.unlocks, []);
    assert.equal(env.lock.status().locked, true);
  });

  test("a hold ended by a blur or a hidden page does not turn a later exit into an unlock", async () => {
    for (const end of ["blur", "hidden"]) {
      const env = await locked(CHROMIUM_WINDOWS);
      env.key("Escape");
      env.clock.advance(1550);
      if (end === "blur") env.win.dispatch("blur");
      else {
        env.doc.visibilityState = "hidden";
        env.doc.dispatch("visibilitychange");
        env.doc.visibilityState = "visible";
        env.doc.dispatch("visibilitychange");
      }
      assert.equal(env.lock.status().hold, null, end);
      env.clock.advance(100);
      env.dropFullscreen();
      assert.deepEqual(env.unlocks, [], end);
      assert.equal(env.lock.status().locked, true, end);
    }
  });

  test("a fullscreen exit while the page is hidden is not the parent's Esc", async () => {
    const env = await locked(CHROMIUM_WINDOWS);
    env.key("Escape");
    env.clock.advance(1500);
    env.doc.visibilityState = "hidden"; // hidden, and the exit lands before visibilitychange does
    env.dropFullscreen();
    assert.deepEqual(env.unlocks, []);
    assert.equal(env.lock.status().locked, true);
  });

  test("a blur, a fresh key repeat, then the exit: only the new, short hold counts", async () => {
    const env = await locked(CHROMIUM_WINDOWS);
    env.key("Escape");
    env.clock.advance(1550);
    env.win.dispatch("blur");
    env.clock.advance(100);
    env.key("Escape", { repeat: true }); // Esc is still down: a repeat starts a new hold
    env.clock.advance(100);
    env.dropFullscreen();
    assert.deepEqual(env.unlocks, [], "100ms of Esc is not the browser's long press");
    env.clock.advance(UNLOCK_HOLD_MS - 100);
    assert.deepEqual(env.unlocks, ["esc-hold"], "2s after the repeat, by our own timer");
  });

  test("a touch hold is not an Esc hold: losing fullscreen during it does not unlock early", async () => {
    const env = await locked(FIREFOX_OLD, "touch");
    env.lock.beginHold("touch", 3);
    env.clock.advance(1500);
    env.dropFullscreen();
    assert.deepEqual(env.unlocks, []);
    env.clock.advance(500);
    assert.deepEqual(env.unlocks, ["touch-hold"]);
  });
});

describe("unlock happens exactly once", () => {
  test("Esc held 2s: one unlock, and our own exitFullscreen does not count as a second", async () => {
    const env = await locked(CHROMIUM_WINDOWS);
    env.key("Escape");
    env.clock.advance(UNLOCK_HOLD_MS - 1);
    assert.equal(env.lock.status().locked, true);
    env.clock.advance(1);
    assert.deepEqual(env.unlocks, ["esc-hold"]);
    await flush(); // exitFullscreen settles and fires fullscreenchange
    assert.equal(env.lock.status().fullscreen, false);
    assert.equal(env.lock.status().locked, false);
    env.key("Escape", { repeat: true });
    env.keyUp("Escape");
    env.clock.advance(5000);
    assert.deepEqual(env.unlocks, ["esc-hold"]);
  });

  test("our timer and the browser's exit in the same instant", async () => {
    const env = await locked(CHROMIUM_WINDOWS);
    env.key("Escape");
    env.clock.advance(UNLOCK_HOLD_MS - 1);
    env.dropFullscreen();
    env.clock.advance(1);
    assert.equal(env.unlocks.length, 1);
  });

  test("unlock() called again returns false and does nothing", async () => {
    const env = await locked(CHROMIUM_WINDOWS);
    assert.equal(env.lock.unlock(), true);
    const callsAfter = env.calls.length;
    assert.equal(env.lock.unlock(), false);
    assert.equal(env.calls.length, callsAfter);
    assert.deepEqual(env.unlocks, ["api"]);
  });

  test("lock() while locked returns false and asks for nothing more", async () => {
    const env = await locked(CHROMIUM_WINDOWS);
    const callsAfter = env.calls.length;
    assert.equal(env.gesture(() => env.lock.lock()), false);
    assert.equal(env.calls.length, callsAfter);
  });

  test("key repeat unlocks even if the timer never fires (throttled tab)", async () => {
    const env = makeEnv(CHROMIUM_WINDOWS);
    env.lock = env.create({ setTimeout: () => 1, clearTimeout: () => undefined });
    env.lockByClick();
    await flush();
    env.key("Escape");
    env.clock.advance(UNLOCK_HOLD_MS - 100);
    env.key("Escape", { repeat: true });
    assert.deepEqual(env.unlocks, []);
    env.clock.advance(100);
    env.key("Escape", { repeat: true });
    assert.deepEqual(env.unlocks, ["esc-hold"]);
    env.key("Escape", { repeat: true });
    assert.deepEqual(env.unlocks, ["esc-hold"]);
  });

  test("Esc released, blurred or hidden before 2s cancels the hold", async () => {
    const env = await locked(FIREFOX_OLD);
    for (const cancel of [
      () => env.keyUp("Escape"),
      () => env.win.dispatch("blur"),
      () => {
        env.doc.visibilityState = "hidden";
        env.doc.dispatch("visibilitychange");
        env.doc.visibilityState = "visible";
      },
    ]) {
      env.key("Escape");
      assert.equal(env.lock.status().hold?.source, "esc");
      env.clock.advance(UNLOCK_HOLD_MS - 1);
      cancel();
      assert.equal(env.lock.status().hold, null);
      env.clock.advance(UNLOCK_HOLD_MS);
      assert.deepEqual(env.unlocks, []);
      assert.equal(env.clock.pending(), 0);
    }
    assert.equal(env.lock.status().locked, true);
  });

  test("a cancelled hold cannot unlock later, even if its timer could not be cleared", async () => {
    const env = makeEnv(FIREFOX_OLD);
    env.lock = env.create({ clearTimeout: () => undefined });
    env.lockByClick();
    await flush();
    env.key("Escape");
    env.clock.advance(UNLOCK_HOLD_MS - 100);
    env.keyUp("Escape");
    env.clock.advance(50);
    env.key("Escape"); // a new hold; the first hold's timer is about to fire
    env.clock.advance(50);
    assert.deepEqual(env.unlocks, []);
    assert.equal(env.lock.status().locked, true);
    env.clock.advance(UNLOCK_HOLD_MS - 50);
    assert.deepEqual(env.unlocks, ["esc-hold"]);
  });

  test("a second Esc key-down during a hold does not restart the clock", async () => {
    const env = await locked(FIREFOX_OLD);
    env.key("Escape");
    const startedAt = env.lock.status().hold.startedAt;
    env.clock.advance(1000);
    env.key("Escape", { repeat: true });
    assert.equal(env.lock.status().hold.startedAt, startedAt);
    env.clock.advance(1000);
    assert.deepEqual(env.unlocks, ["esc-hold"]);
  });

  test("an onChange or onUnlock that throws cannot keep the page locked", async () => {
    const env = makeEnv(CHROMIUM_WINDOWS);
    const reported = [];
    env.win.reportError = (e) => reported.push(e);
    let unlockCalls = 0;
    env.lock = env.create({
      onChange: () => {
        throw new Error("render broke");
      },
      onUnlock: () => {
        unlockCalls += 1;
        throw new Error("chime broke");
      },
    });
    const baseline = env.baseline();
    env.lockByClick();
    await flush();
    assert.equal(env.lock.status().level, "strong");
    env.key("Escape");
    env.clock.advance(UNLOCK_HOLD_MS);
    assert.equal(env.lock.status().locked, false);
    assert.equal(unlockCalls, 1);
    assert.ok(reported.length > 0, "the errors are reported, not hidden");
    assert.deepEqual(env.baseline(), baseline);
  });
});

describe("self-healing: re-engage on a gesture, never on Esc", () => {
  test("Esc down, repeat and up never ask for fullscreen; the next real key does", async () => {
    const env = await locked(CHROMIUM_WINDOWS);
    env.dropFullscreen();
    afterQuiet(env);
    assert.equal(env.fsRequests.length, 1);
    env.key("Escape");
    env.key("Escape", { repeat: true });
    env.keyUp("Escape");
    assert.equal(env.fsRequests.length, 1);
    assert.equal(env.count("keyboard.lock"), 1);
    env.key("a");
    assert.equal(env.fsRequests.length, 2);
    // Same order as the first time: keyboard lock, then fullscreen.
    assert.deepEqual(env.calls.slice(-2), ["keyboard.lock", "requestFullscreen"]);
    await flush();
    assert.equal(env.lock.status().level, "strong");
    assert.equal(env.lock.status().reason, null);
  });

  test("Esc does not ask even while an earlier key press still counts as user activation", async () => {
    for (const activationApi of [true, false]) {
      const env = await locked({ ...FIREFOX_OLD, activationApi });
      env.dropFullscreen();
      afterQuiet(env);
      env.activation.isActive = true; // left over from an earlier key press
      env.key("Escape");
      env.keyUp("Escape");
      env.key("Escape", { repeat: true });
      env.keyUp("Escape");
      assert.equal(env.fsRequests.length, 1, `userActivation API: ${activationApi}`);
      assert.equal(env.lock.status().locked, true);
    }
  });

  test("no re-engage while Esc is being held, even if other keys are mashed", async () => {
    const env = await locked(FIREFOX_OLD);
    env.dropFullscreen();
    afterQuiet(env);
    env.key("Escape");
    env.key("a");
    env.pointerDown("mouse");
    env.pointerUp("touch");
    assert.equal(env.fsRequests.length, 1);
    env.clock.advance(UNLOCK_HOLD_MS);
    assert.deepEqual(env.unlocks, ["esc-hold"]);
  });

  test("mouse asks on pointerdown, touch and pen on pointerup (where activation starts)", async () => {
    const env = await locked(FIREFOX_OLD);
    env.dropFullscreen();
    afterQuiet(env);
    env.pointerDown("touch");
    assert.equal(env.fsRequests.length, 1);
    env.pointerUp("touch");
    assert.equal(env.fsRequests.length, 2);
    await flush();
    assert.equal(env.lock.status().fullscreen, true);

    env.dropFullscreen();
    afterQuiet(env);
    env.pointerUp("mouse");
    assert.equal(env.fsRequests.length, 2);
    env.pointerDown("mouse");
    assert.equal(env.fsRequests.length, 3);
    await flush();

    env.dropFullscreen();
    afterQuiet(env);
    env.pointerUp("pen");
    assert.equal(env.fsRequests.length, 4);
  });

  test("nothing is requested while fullscreen is still on", async () => {
    const env = await locked(CHROMIUM_WINDOWS);
    env.key("a");
    env.pointerDown("mouse");
    env.pointerUp("touch");
    assert.equal(env.fsRequests.length, 1);
    assert.equal(env.calls.filter((c) => c === "keyboard.lock").length, 1);
  });

  test("nothing is requested when the browser says there is no user activation", async () => {
    const env = await locked(CHROMIUM_WINDOWS);
    env.dropFullscreen();
    afterQuiet(env);
    env.activation.isActive = false;
    env.win.dispatch("keydown", { key: "a", code: "KeyA" }); // a synthetic, untrusted key
    assert.equal(env.fsRequests.length, 1);
    env.key("a");
    assert.equal(env.fsRequests.length, 2, "and a real one asks");
  });

  test("keys pressed after unlock ask for nothing", async () => {
    const env = await locked(CHROMIUM_WINDOWS);
    env.lock.unlock();
    await flush();
    env.key("a");
    env.pointerDown("mouse");
    assert.equal(env.fsRequests.length, 1);
  });
});

describe("after a loss: 4s in which nothing asks again, so the parent's Esc reaches the page", () => {
  test("keys, clicks and taps inside the quiet time ask for nothing; the first one after it does", async () => {
    const env = await locked(FIREFOX_OLD);
    env.dropFullscreen();
    for (let i = 0; i < 20; i++) {
      env.clock.advance((REENGAGE_QUIET_MS - 1) / 20);
      env.key("a", { repeat: i % 2 === 1 });
      env.keyUp("a");
      env.pointerDown("mouse");
      env.pointerUp("mouse");
      env.pointerDown("touch", 2);
      env.pointerUp("touch", 2);
    }
    assert.equal(env.fsRequests.length, 1);
    assert.equal(env.lock.status().locked, true);
    assert.equal(env.lock.status().reason, "lost");
    env.clock.advance(1); // exactly REENGAGE_QUIET_MS after the loss
    env.key("a");
    assert.equal(env.fsRequests.length, 2);
    await flush();
    assert.equal(env.lock.status().fullscreen, true);
  });

  test("the keys still reach the page (they smash): only their default is swallowed", async () => {
    const env = await locked(FIREFOX_OLD);
    env.dropFullscreen();
    const event = env.key("F5");
    assert.equal(event.defaultPrevented, true);
    assert.equal(env.fsRequests.length, 1);
  });

  test("tap Esc, then hold it, while the baby mashes: unlocked 2s into the hold", async () => {
    const env = await locked(FIREFOX_OLD);
    env.dropFullscreen(); // the tap: the browser left fullscreen and kept the key to itself
    env.clock.advance(300);
    env.key("b");
    env.clock.advance(300);
    env.key("Escape"); // the hold
    for (let i = 0; i < 19; i++) {
      env.clock.advance(100);
      env.key("a", { repeat: i > 0 }); // key repeat now belongs to the baby's key
      env.pointerDown("touch", 3);
      env.pointerUp("touch", 3);
    }
    assert.deepEqual(env.unlocks, []);
    env.clock.advance(100);
    assert.deepEqual(env.unlocks, ["esc-hold"]);
    assert.equal(env.fsRequests.length, 1, "never dragged back to fullscreen on the way");
  });

  test("a hold that starts inside the quiet time and outlasts it is not interrupted", async () => {
    const env = await locked(FIREFOX_OLD);
    env.dropFullscreen();
    env.clock.advance(REENGAGE_QUIET_MS - 500);
    env.key("Escape");
    env.clock.advance(1000); // the quiet time is over, the hold is not
    env.key("a");
    env.pointerDown("mouse");
    assert.equal(env.fsRequests.length, 1);
    env.clock.advance(1000);
    assert.deepEqual(env.unlocks, ["esc-hold"]);
  });

  test("each loss starts the time again", async () => {
    const env = await locked(FIREFOX_OLD);
    env.dropFullscreen();
    afterQuiet(env);
    env.key("a");
    await flush();
    assert.equal(env.lock.status().fullscreen, true);
    env.dropFullscreen();
    env.clock.advance(REENGAGE_QUIET_MS - 1);
    env.key("a");
    assert.equal(env.fsRequests.length, 2);
    env.clock.advance(1);
    env.key("a");
    assert.equal(env.fsRequests.length, 3);
  });

  test("a refusal is not a loss: the next key asks at once", async () => {
    const env = makeEnv({ ...FIREFOX_OLD, fullscreen: "reject" });
    env.lockByClick();
    await flush();
    assert.equal(env.lock.status().reason, "refused");
    env.key("a");
    assert.equal(env.fsRequests.length, 2);
  });

  test("the quiet time ends with the lock: in a new lock the next key asks at once", async () => {
    const env = await locked(FIREFOX_OLD);
    env.dropFullscreen();
    env.lock.unlock();
    env.cfg.fullscreen = "reject";
    env.lockByClick();
    await flush();
    assert.equal(env.fsRequests.length, 2);
    assert.equal(env.lock.status().reason, "refused");
    env.key("a"); // still within 4s of the old lock's loss
    assert.equal(env.fsRequests.length, 3);
  });

  test("a lost pointer lock starts it too", async () => {
    const env = await pointerLocked({ ...CHROMIUM_WINDOWS, pointerLostWithFullscreen: false });
    env.losePointerLock();
    env.doc.fullscreenElement = null; // and fullscreen goes without the page noticing a change yet
    env.key("a");
    assert.equal(env.fsRequests.length, 1, "no request while the parent may be reaching for Esc");
  });
});

describe("Esc with modifiers, and the Meta key", () => {
test("Esc pressed with Cmd starts no hold on a Mac; with Ctrl, Alt or Shift it does", async () => {
    const mac = await locked(CHROMIUM_MAC);
    const event = mac.key("Escape", { metaKey: true });
    assert.equal(event.defaultPrevented, true);
    assert.equal(mac.lock.status().hold, null);
    mac.key("Escape", { metaKey: true, repeat: true });
    mac.clock.advance(UNLOCK_HOLD_MS * 2);
    mac.key("Escape", { metaKey: true, repeat: true });
    assert.deepEqual(mac.unlocks, []);
    assert.equal(mac.fsRequests.length, 1, "Esc never asks for fullscreen either");
    for (const modifier of ["ctrlKey", "altKey", "shiftKey"]) {
      const env = await locked(CHROMIUM_MAC);
      env.key("Escape", { [modifier]: true });
      assert.equal(env.lock.status().hold?.source, "esc", modifier);
      assert.equal(env.lock.status().metaInTheWay, false, modifier);
      env.clock.advance(UNLOCK_HOLD_MS);
      assert.deepEqual(env.unlocks, ["esc-hold"], modifier);
    }
  });

  test("a fullscreen loss while Ctrl+Esc or Alt+Esc is held counts like one under plain Esc", async () => {
    for (const modifier of ["ctrlKey", "altKey"]) {
      const env = await locked(CHROMIUM_WINDOWS);
      env.key("Escape", { [modifier]: true });
      env.clock.advance(BROWSER_ESC_MIN_MS);
      env.dropFullscreen();
      assert.deepEqual(env.unlocks, ["browser-esc"], modifier);
    }
  });

  test("where the Meta key is harmless it is ignored: Win+Esc holds, and no Meta event ends a hold", async () => {
    const OTHER = { ...CHROMIUM_WINDOWS, metaRule: false };
    const chord = await locked(OTHER);
    chord.key("Meta", { metaKey: true });
    chord.key("Escape", { metaKey: true });
    assert.equal(chord.lock.status().hold?.source, "esc");
    chord.clock.advance(UNLOCK_HOLD_MS);
    assert.deepEqual(chord.unlocks, ["esc-hold"]);
    const cases = [
      (env) => env.key("Meta", { metaKey: true }),
      (env) => env.keyUp("Meta"),
      (env) => env.key("OS"),
      (env) => env.key("a", { metaKey: true }),
      (env) => env.keyUp("a", { metaKey: true }),
      (env) => env.key("Escape", { metaKey: true, repeat: true }),
    ];
    for (const [i, act] of cases.entries()) {
      const env = await locked(OTHER);
      env.key("Escape");
      env.clock.advance(1500);
      act(env);
      assert.equal(env.lock.status().hold?.source, "esc", `case ${i}`);
      assert.equal(env.lock.status().metaInTheWay, false, `case ${i}`);
      env.clock.advance(500);
      assert.deepEqual(env.unlocks, ["esc-hold"], `case ${i}`);
    }
  });

  test("the Meta rule is on unless the platform says no; a function is asked each time, and may throw", async () => {
    let answer = () => true;
    const env = makeEnv(CHROMIUM_WINDOWS);
    env.lock = env.create({ metaRule: () => answer() });
    env.lockByClick();
    await flush();
    env.key("Escape", { metaKey: true });
    assert.equal(env.lock.status().hold, null);
    answer = () => {
      throw new Error("platform detection broke");
    };
    env.key("Escape", { metaKey: true });
    assert.equal(env.lock.status().hold, null, "not knowing is the safe side: Cmd spoils the hold");
    answer = () => false;
    env.key("Escape", { metaKey: true });
    assert.equal(env.lock.status().hold?.source, "esc");
  });

  test("Cmd in the way is reported: a refused press, a cancelled hold; it goes after a while, on the next hold, on unlock", async () => {
    const env = await locked(CHROMIUM_MAC);
    assert.equal(env.lock.status().metaInTheWay, false);
    env.key("Meta", { metaKey: true });
    assert.equal(env.lock.status().metaInTheWay, false, "Cmd alone is nobody's try at unlocking");
    env.key("Escape", { metaKey: true });
    assert.equal(env.lock.status().metaInTheWay, true, "a refused press");
    assert.equal(env.changes.at(-1).metaInTheWay, true, "the UI was told");
    env.clock.advance(META_NOTICE_MS - 1);
    assert.equal(env.lock.status().metaInTheWay, true);
    env.clock.advance(1);
    assert.equal(env.lock.status().metaInTheWay, false);
    assert.equal(env.changes.at(-1).metaInTheWay, false, "the UI was told");
    env.keyUp("Meta");
    assert.equal(env.lock.status().metaInTheWay, false, "no hold was running");

    env.key("Escape");
    env.clock.advance(500);
    env.key("Meta", { metaKey: true });
    assert.equal(env.lock.status().metaInTheWay, true, "a cancelled hold");
    env.keyUp("Meta");
    env.key("Escape");
    assert.equal(env.lock.status().metaInTheWay, false, "the next hold takes it down");
    env.keyUp("a", { metaKey: true });
    assert.equal(env.lock.status().metaInTheWay, true, "cancelled on a key-up that says Cmd is down");
    env.lock.unlock();
    assert.equal(env.lock.status().metaInTheWay, false);
    assert.equal(env.clock.pending(), 0);
  });

    test("macOS: Cmd down, Esc down, Esc up (never delivered), Cmd up: no hold is left running", async () => {
    const env = await locked(CHROMIUM_MAC);
    env.key("Meta", { metaKey: true });
    env.key("Escape", { metaKey: true });
    // macOS sends no key-up for Esc while Cmd is down.
    env.keyUp("Meta");
    assert.equal(env.lock.status().hold, null);
    env.clock.advance(60_000);
    assert.deepEqual(env.unlocks, []);
  });

  test("a hold ends on a Meta key-down", async () => {
    const env = await locked(CHROMIUM_MAC);
    env.key("Escape");
    env.clock.advance(1500);
    env.key("Meta", { metaKey: true });
    assert.equal(env.lock.status().hold, null);
    env.clock.advance(UNLOCK_HOLD_MS);
    assert.deepEqual(env.unlocks, []);
    env.clock.advance(META_NOTICE_MS);
    assert.equal(env.clock.pending(), 0);
  });

  test("a hold ends on a Meta key-up, and on any key event that says Meta is down", async () => {
    const cases = [
      (env) => env.keyUp("Meta"),
      (env) => env.keyUp("OS"), // the name older Firefox gives the Windows key
      (env) => env.key("OS"),
      (env) => env.key("a", { metaKey: true }),
      (env) => env.keyUp("a", { metaKey: true }),
      (env) => env.key("Escape", { metaKey: true, repeat: true }),
    ];
    for (const [i, act] of cases.entries()) {
      const env = await locked(CHROMIUM_MAC);
      env.key("Escape");
      env.clock.advance(1500);
      act(env);
      assert.equal(env.lock.status().hold, null, `case ${i}`);
      env.clock.advance(UNLOCK_HOLD_MS);
      assert.deepEqual(env.unlocks, [], `case ${i}`);
    }
  });

  test("after Meta ended the hold, a fullscreen loss is not the parent's long Esc", async () => {
    const env = await locked(CHROMIUM_WINDOWS);
    env.key("Escape");
    env.clock.advance(1400);
    env.key("Meta", { metaKey: true });
    env.keyUp("Meta");
    env.clock.advance(100);
    env.dropFullscreen();
    assert.deepEqual(env.unlocks, []);
    assert.equal(env.lock.status().locked, true);
  });

  test("Esc still down after Meta is released: a key repeat starts a fresh 2s", async () => {
    const env = await locked(CHROMIUM_MAC);
    env.key("Escape");
    env.clock.advance(1500);
    env.key("Meta", { metaKey: true });
    env.keyUp("Meta");
    env.key("Escape", { repeat: true });
    env.clock.advance(UNLOCK_HOLD_MS - 1);
    assert.deepEqual(env.unlocks, []);
    env.clock.advance(1);
    assert.deepEqual(env.unlocks, ["esc-hold"]);
  });

  test("Ctrl, Alt, Shift or any other key pressed during a hold does not end it", async () => {
    const env = await locked(CHROMIUM_WINDOWS);
    env.key("Escape");
    env.clock.advance(500);
    for (const key of ["Control", "Alt", "Shift", "a", "F5", "Tab"]) {
      env.key(key);
      env.keyUp(key);
    }
    // Key repeat for Esc, now reporting the modifier the baby is leaning on.
    env.key("Escape", { repeat: true, ctrlKey: true });
    assert.equal(env.lock.status().hold?.source, "esc");
    env.clock.advance(1500);
    assert.deepEqual(env.unlocks, ["esc-hold"]);
  });

  test("the hold needs no key repeat at all, and survives another key stealing the repeat", async () => {
    const env = await locked(CHROMIUM_WINDOWS);
    env.key("Escape");
    for (let t = 0; t < UNLOCK_HOLD_MS - 100; t += 100) {
      env.clock.advance(100);
      env.key("j", { repeat: t > 0 });
    }
    assert.deepEqual(env.unlocks, []);
    env.clock.advance(100);
    assert.deepEqual(env.unlocks, ["esc-hold"]);
  });
});

describe("touch unlock hold", () => {
  test("held 2s unlocks once; other fingers neither cancel nor restart it", async () => {
    const env = await locked(SAFARI_NEW, "touch");
    assert.equal(env.lock.beginHold("touch", 5), true);
    const startedAt = env.lock.status().hold.startedAt;
    env.clock.advance(700);
    // Mashing elsewhere: other pointers go down and up, on the page and on the corner.
    env.pointerDown("touch", 6);
    env.pointerUp("touch", 6);
    assert.equal(env.lock.endHold("touch", 6), false);
    assert.equal(env.lock.beginHold("touch", 8), false);
    assert.equal(env.lock.status().hold.startedAt, startedAt);
    env.clock.advance(UNLOCK_HOLD_MS - 700 - 1);
    assert.deepEqual(env.unlocks, []);
    env.clock.advance(1);
    assert.deepEqual(env.unlocks, ["touch-hold"]);
    env.lock.endHold("touch", 5);
    env.clock.advance(5000);
    assert.deepEqual(env.unlocks, ["touch-hold"]);
  });

  test("lifting the holding finger cancels; Esc key-up does not", async () => {
    const env = await locked(SAFARI_NEW, "touch");
    env.lock.beginHold("touch", 5);
    env.clock.advance(1000);
    env.keyUp("Escape");
    assert.equal(env.lock.status().hold?.source, "touch");
    assert.equal(env.lock.endHold("touch", 5), true);
    env.clock.advance(UNLOCK_HOLD_MS);
    assert.deepEqual(env.unlocks, []);
    assert.equal(env.lock.status().locked, true);
  });

  test("mashing elsewhere without the corner never starts a hold", async () => {
    const env = await locked(SAFARI_NEW, "touch");
    for (let id = 1; id <= 5; id++) env.pointerDown("touch", id);
    assert.equal(env.lock.status().hold, null);
    env.clock.advance(10_000);
    assert.deepEqual(env.unlocks, []);
  });

  test("no hold while unlocked", () => {
    const env = makeEnv();
    assert.equal(env.lock.beginHold("touch", 1), false);
    assert.equal(env.lock.beginHold("esc"), false);
    assert.equal(env.clock.pending(), 0);
  });

  test("a hold begun through the API takes its pointer type from the pointerdown the window saw", async () => {
    const env = await locked(CHROMIUM_WINDOWS, "touch");
    env.pointerDown("touch", 1);
    assert.equal(env.lock.beginHold("touch", 1), true);
    // A mouse is pointer 1 as well. Its click is not the finger lifting.
    env.pointerDown("mouse", 1);
    env.pointerUp("mouse", 1);
    assert.equal(env.lock.status().hold?.source, "touch");
    env.pointerUp("touch", 1);
    assert.equal(env.lock.status().hold, null);
  });

  test("pointers that were down when the page unlocked are forgotten by the next lock", async () => {
    const env = await locked(CHROMIUM_WINDOWS, "mouse");
    env.pointerDown("mouse", 1); // still down when...
    env.lock.unlock();
    await flush();
    env.lockByClick("touch");
    await flush();
    assert.equal(env.lock.beginHold("touch", 1), true);
    env.pointerUp("touch", 1);
    assert.equal(env.lock.status().hold, null, "not mistaken for the old mouse pointer");
  });
});

describe("the corner button, wired as app.js wires it", () => {
  /** Locked on a touch device, with both buttons wired. */
  async function wired(o = SAFARI_NEW, pointerType = "touch") {
    const env = await locked(o, pointerType);
    env.wire();
    return env;
  }
  const down = (env, props = {}) => env.pointer("pointerdown", env.corner, props);

  test("pointerdown starts the hold, gives up pointer capture, and stops the browser's default", async () => {
    const env = await wired();
    const event = down(env, { pointerId: 7 });
    assert.equal(event.defaultPrevented, true);
    assert.deepEqual(env.corner.releasedCaptures, [7], "or a finger sliding off would send no pointerleave");
    assert.equal(env.lock.status().hold?.source, "touch");
    env.clock.advance(UNLOCK_HOLD_MS);
    assert.deepEqual(env.unlocks, ["touch-hold"]);
  });

  test("works on the icon inside the button too", async () => {
    const env = await wired();
    env.pointer("pointerdown", env.cornerIcon, { pointerId: 7 });
    env.corner.fire(makeEvent("pointerdown", { target: env.cornerIcon, pointerId: 7, pointerType: "touch", button: 0 }));
    assert.equal(env.lock.status().hold?.source, "touch");
  });

  test("a finger that slides off ends the hold: pointerleave", async () => {
    const env = await wired();
    down(env, { pointerId: 7 });
    env.clock.advance(1500);
    env.corner.fire(makeEvent("pointerleave", { target: env.corner, pointerId: 7, pointerType: "touch" }));
    assert.equal(env.lock.status().hold, null);
    env.clock.advance(UNLOCK_HOLD_MS);
    assert.deepEqual(env.unlocks, []);
    assert.equal(env.lock.status().locked, true);
  });

  test("a finger that slides off ends the hold even with no pointerleave: moves are hit-tested", async () => {
    const env = await wired();
    down(env, { pointerId: 7 });
    env.clock.advance(500);
    // Still over the button, or over the icon inside it: the hold goes on.
    env.under = env.corner;
    env.win.dispatch("pointermove", { pointerId: 7, pointerType: "touch", clientX: 6, clientY: 6 });
    env.under = env.cornerIcon;
    env.win.dispatch("pointermove", { pointerId: 7, pointerType: "touch", clientX: 7, clientY: 7 });
    assert.equal(env.lock.status().hold?.source, "touch");
    // Another finger moving somewhere else is not this hold's business, and is not even looked up.
    env.under = env.stage;
    const lookups = env.count("elementFromPoint");
    env.win.dispatch("pointermove", { pointerId: 8, pointerType: "touch", clientX: 300, clientY: 300 });
    assert.equal(env.lock.status().hold?.source, "touch");
    assert.equal(env.count("elementFromPoint"), lookups);
    // Nor is a move that carries no position.
    env.win.dispatch("pointermove", { pointerId: 7, pointerType: "touch" });
    assert.equal(env.lock.status().hold?.source, "touch");
    assert.equal(env.count("elementFromPoint"), lookups);
    // The holding finger, now over the stage.
    env.win.dispatch("pointermove", { pointerId: 7, pointerType: "touch", clientX: 300, clientY: 300 });
    assert.equal(env.lock.status().hold, null);
    env.clock.advance(UNLOCK_HOLD_MS);
    assert.deepEqual(env.unlocks, []);
  });

  test("a finger that slides off the screen edge (nothing under it) ends the hold", async () => {
    const env = await wired();
    down(env, { pointerId: 7 });
    env.under = null;
    env.win.dispatch("pointermove", { pointerId: 7, pointerType: "touch", clientX: -4, clientY: 9 });
    assert.equal(env.lock.status().hold, null);
  });

  test("a move the browser cannot hit-test leaves the hold alone; no moves are tested without a hold", async () => {
    const env = await wired();
    env.win.dispatch("pointermove", { pointerId: 7, pointerType: "touch", clientX: 300, clientY: 300 });
    assert.equal(env.count("elementFromPoint"), 0);
    down(env, { pointerId: 7 });
    env.doc.elementFromPoint = () => {
      throw new Error("boom");
    };
    env.win.dispatch("pointermove", { pointerId: 7, pointerType: "touch", clientX: 300, clientY: 300 });
    assert.equal(env.lock.status().hold?.source, "touch");
  });

  test("the window sees the finger lift or get cancelled even when the button does not", async () => {
    for (const type of ["pointerup", "pointercancel"]) {
      const env = await wired();
      down(env, { pointerId: 7 });
      env.clock.advance(1000);
      // Delivered to the stage (capture released) and so never to the button's own listener.
      env.pointer(type, env.stage, { pointerId: 7 });
      assert.equal(env.lock.status().hold, null, type);
      env.clock.advance(UNLOCK_HOLD_MS);
      assert.deepEqual(env.unlocks, [], type);
    }
  });

  test("other fingers lifting, and a mouse with the same pointer id, do not end the hold", async () => {
    const env = await wired(CHROMIUM_WINDOWS);
    down(env, { pointerId: 1 });
    env.pointer("pointerdown", env.stage, { pointerId: 2 });
    env.pointer("pointerup", env.stage, { pointerId: 2 });
    env.pointer("pointercancel", env.stage, { pointerId: 3 });
    env.pointer("pointerdown", env.stage, { pointerId: 1, pointerType: "mouse" });
    env.pointer("pointerup", env.stage, { pointerId: 1, pointerType: "mouse" });
    assert.equal(env.lock.status().hold?.source, "touch");
    env.clock.advance(UNLOCK_HOLD_MS);
    assert.deepEqual(env.unlocks, ["touch-hold"]);
  });

  test("a second finger on the button neither restarts nor, lifting, ends the first one's hold", async () => {
    const env = await wired();
    down(env, { pointerId: 7 });
    const startedAt = env.lock.status().hold.startedAt;
    env.clock.advance(900);
    down(env, { pointerId: 8 });
    assert.equal(env.lock.status().hold.startedAt, startedAt);
    env.pointer("pointerup", env.corner, { pointerId: 8 });
    env.corner.fire(makeEvent("pointerleave", { target: env.corner, pointerId: 8, pointerType: "touch" }));
    assert.equal(env.lock.status().hold?.startedAt, startedAt);
    env.clock.advance(UNLOCK_HOLD_MS - 900);
    assert.deepEqual(env.unlocks, ["touch-hold"]);
  });

  test("a mouse works the same way, with the main button only", async () => {
    const env = await wired(FIREFOX_OLD, "mouse");
    down(env, { pointerType: "mouse", button: 2 });
    assert.equal(env.lock.status().hold, null, "not the right button");
    down(env, { pointerType: "mouse" });
    assert.equal(env.lock.status().hold?.source, "touch");
    env.clock.advance(1000);
    env.corner.fire(makeEvent("pointerleave", { target: env.corner, pointerId: 1, pointerType: "mouse" }));
    assert.equal(env.lock.status().hold, null, "the cursor left the button");
    down(env, { pointerType: "mouse" });
    env.clock.advance(1000);
    env.pointer("pointerup", env.corner, { pointerType: "mouse" });
    assert.equal(env.lock.status().hold, null, "the button was released");
    down(env, { pointerType: "mouse" });
    env.clock.advance(UNLOCK_HOLD_MS);
    assert.deepEqual(env.unlocks, ["touch-hold"]);
  });

test("a pointer lock granted late, while the corner is held, is handed back and the hold goes on", async () => {
    for (const pointerType of ["mouse", "touch", "pen"]) {
      const env = await wired({ ...CHROMIUM_WINDOWS, pointer: "hang" }, "mouse");
      env.key("a");
      env.keyUp("a");
      env.pointerDown("mouse"); // asks for pointer lock; the answer is slow
      down(env, { pointerId: 7, pointerType });
      env.clock.advance(500);
      env.grantPointerLock();
      assert.equal(env.doc.pointerLockElement, null, "a locked pointer would hide the button under the pointer");
      assert.equal(env.lock.status().hold?.source, "touch", pointerType);
      env.clock.advance(UNLOCK_HOLD_MS - 500);
      assert.deepEqual(env.unlocks, ["touch-hold"], pointerType);
    }
  });

  test("handing it back is not a loss, and the UI never hears 'pointer locked' while the browser lets go", async () => {
    const env = await wired({ ...CHROMIUM_WINDOWS, pointer: "hang", exitPointerLock: "keep" }, "mouse");
    env.key("a");
    env.keyUp("a");
    env.pointerDown("mouse");
    down(env, { pointerType: "mouse" });
    const told = env.changes.length;
    env.grantPointerLock();
    assert.equal(env.count("exitPointerLock"), 1);
    assert.equal(env.changes.length, told, "or app.js would hide the corner button under the mouse that holds it");
    env.losePointerLock(); // the browser's answer to our exit
    assert.equal(env.changes.at(-1).pointerLocked, false);
    assert.equal(env.lock.status().hold?.source, "touch");
    env.pointer("pointerup", env.corner, { pointerType: "mouse" });
    const asked = env.count("requestPointerLock");
    env.clock.advance(REQUEST_STALE_MS);
    env.pointerDown("mouse");
    assert.equal(env.count("requestPointerLock"), asked + 1, "no quiet time after our own release");
  });

  test("a pointer lock granted while the Unlock button is due or showing is handed back too", async () => {
    for (const wait of [0, CONFIRM_WAIT_MS]) {
      const env = await wired({ ...CHROMIUM_WINDOWS, pointer: "hang" }, "mouse");
      env.key("a");
      env.keyUp("a");
      env.pointerDown("mouse");
      env.click(env.corner);
      env.clock.advance(wait);
      env.grantPointerLock();
      assert.equal(env.doc.pointerLockElement, null, `after ${wait}ms: the mouse must reach the Unlock button`);
      env.clock.advance(CONFIRM_WAIT_MS - wait);
      env.click(env.confirmButton);
      assert.deepEqual(env.unlocks, ["confirm"], `after ${wait}ms`);
    }
  });

    test("under pointer lock, moves are not hit-tested (the coordinates are frozen)", async () => {
    const env = await pointerLocked({ ...CHROMIUM_WINDOWS, exitPointerLock: "keep" });
    env.wire();
    down(env, { pointerId: 7, pointerType: "touch" });
    env.under = env.stage;
    env.win.dispatch("pointermove", { pointerId: 7, pointerType: "touch", clientX: 300, clientY: 300 });
    assert.equal(env.count("elementFromPoint"), 0);
    assert.equal(env.lock.status().hold?.source, "touch");
  });

  test("the button's own listeners do nothing once unlocked", async () => {
    const env = await wired();
    env.lock.unlock();
    await flush();
    down(env, { pointerId: 7 });
    env.click(env.corner);
    env.click(env.confirmButton);
    assert.equal(env.lock.status().hold, null);
    assert.equal(env.lock.status().confirm, null);
    assert.equal(env.clock.pending(), 0);
    assert.deepEqual(env.unlocks, ["api"]);
  });

  test("wiring tolerates a missing Unlock button and elements that throw", async () => {
    const env = await locked(SAFARI_NEW, "touch");
    env.corner.releasePointerCapture = () => {
      throw new Error("no such pointer");
    };
    env.lock.wireCorner(env.corner);
    down(env, { pointerId: 7 });
    assert.equal(env.lock.status().hold?.source, "touch");
    env.pointer("pointerdown", env.confirmButton, { pointerId: 9 }); // not wired: just another touch
    assert.equal(env.lock.status().locked, true);
  });
});

describe("corner button, then Unlock button: the way out without pressing and holding", () => {
  async function wired(o = SAFARI_NEW) {
    const env = await locked(o, "touch");
    env.wire();
    return env;
  }

  test("the Unlock button comes 2.5s after the corner, out of reach of slow tapping", async () => {
    assert.equal(CONFIRM_WAIT_MS, 2500);
    const env = await wired();
    env.click(env.corner);
    for (const step of [1000, 1000, 499]) {
      env.clock.advance(step);
      assert.deepEqual(env.lock.status().confirm, { ready: false });
      assert.equal(env.lock.confirmUnlock(), false, "a tap a second or two later finds no Unlock button");
    }
    env.clock.advance(1);
    assert.deepEqual(env.lock.status().confirm, { ready: true });
  });

  test("press the corner, the Unlock button appears 2.5s later, press it: unlocked once", async () => {
    const env = await wired();
    env.click(env.corner);
    assert.deepEqual(env.lock.status().confirm, { ready: false });
    assert.deepEqual(env.changes.at(-1).confirm, { ready: false }, "the UI was told");
    env.clock.advance(CONFIRM_WAIT_MS - 1);
    env.click(env.confirmButton);
    assert.deepEqual(env.unlocks, [], "not before it is shown");
    env.clock.advance(1);
    assert.deepEqual(env.lock.status().confirm, { ready: true });
    assert.deepEqual(env.changes.at(-1).confirm, { ready: true });
    env.click(env.confirmButton);
    assert.deepEqual(env.unlocks, ["confirm"]);
    assert.equal(env.lock.status().locked, false);
    assert.equal(env.lock.status().confirm, null);
    assert.equal(env.clock.pending(), 0, "no timer left behind");
    env.click(env.confirmButton);
    assert.deepEqual(env.unlocks, ["confirm"]);
  });

  test("the Unlock button alone does nothing", async () => {
    const env = await wired();
    env.click(env.confirmButton);
    assert.equal(env.lock.confirmUnlock(), false);
    env.clock.advance(60_000);
    env.click(env.confirmButton);
    assert.deepEqual(env.unlocks, []);
    assert.equal(env.lock.status().confirm, null);
  });

  test("any key press takes the Unlock button away", async () => {
    for (const when of [CONFIRM_WAIT_MS - 100, CONFIRM_WAIT_MS + 100]) {
      for (const key of ["a", "Escape", "Shift", "Enter", " "]) {
        const env = await wired();
        env.click(env.corner);
        env.clock.advance(when);
        env.key(key);
        env.keyUp(key);
        assert.equal(env.lock.status().confirm, null, `${key} at ${when}`);
        env.clock.advance(CONFIRM_WAIT_MS);
        env.click(env.confirmButton);
        assert.deepEqual(env.unlocks, [], `${key} at ${when}`);
      }
    }
  });

  test("a touch or click anywhere but the two buttons takes it away", async () => {
    for (const pointerType of ["touch", "mouse", "pen"]) {
      const env = await wired();
      env.click(env.corner);
      env.clock.advance(CONFIRM_WAIT_MS);
      env.pointer("pointerdown", env.stage, { pointerId: 4, pointerType });
      assert.equal(env.lock.status().confirm, null, pointerType);
      assert.equal(env.changes.at(-1).confirm, null, pointerType);
      env.click(env.confirmButton);
      assert.deepEqual(env.unlocks, [], pointerType);
    }
  });

  test("touching the two buttons themselves does not", async () => {
    const env = await wired();
    env.click(env.corner);
    env.clock.advance(CONFIRM_WAIT_MS);
    env.pointer("pointerdown", env.corner, { pointerId: 4 });
    env.pointer("pointerup", env.corner, { pointerId: 4 });
    env.pointer("pointerdown", env.cornerIcon, { pointerId: 4 });
    env.pointer("pointerup", env.cornerIcon, { pointerId: 4 });
    assert.deepEqual(env.lock.status().confirm, { ready: true });
    env.pointer("pointerdown", env.confirmButton, { pointerId: 4 });
    env.pointer("pointerup", env.confirmButton, { pointerId: 4 });
    env.click(env.confirmButton);
    assert.deepEqual(env.unlocks, ["confirm"]);
  });

  test("a window blur or a hidden page takes it away", async () => {
    for (const how of ["blur", "hidden"]) {
      const env = await wired();
      env.click(env.corner);
      env.clock.advance(CONFIRM_WAIT_MS);
      if (how === "blur") env.win.dispatch("blur");
      else {
        env.doc.visibilityState = "hidden";
        env.doc.dispatch("visibilitychange");
      }
      assert.equal(env.lock.status().confirm, null, how);
      assert.equal(env.changes.at(-1).confirm, null, how);
    }
  });

  test("it goes away by itself after 15s", async () => {
    const env = await wired();
    env.click(env.corner);
    env.clock.advance(CONFIRM_WAIT_MS + CONFIRM_WINDOW_MS - 1);
    assert.deepEqual(env.lock.status().confirm, { ready: true });
    env.clock.advance(1);
    assert.equal(env.lock.status().confirm, null);
    assert.equal(env.changes.at(-1).confirm, null);
    env.click(env.confirmButton);
    assert.deepEqual(env.unlocks, []);
    assert.equal(env.clock.pending(), 0);
  });

  test("pressing the corner again starts the wait again", async () => {
    const env = await wired();
    env.click(env.corner);
    env.clock.advance(CONFIRM_WAIT_MS - 1);
    env.click(env.corner);
    env.clock.advance(CONFIRM_WAIT_MS - 1);
    assert.deepEqual(env.lock.status().confirm, { ready: false });
    env.click(env.confirmButton);
    assert.deepEqual(env.unlocks, []);
    env.clock.advance(1);
    env.click(env.confirmButton);
    assert.deepEqual(env.unlocks, ["confirm"]);
  });

  test("mashing does not get through: hammering the corner, and slapping around it", async () => {
    const env = await wired();
    // The corner alone, at any rhythm, never unlocks: it is not the button that unlocks.
    for (const gap of [50, 400, CONFIRM_WAIT_MS, CONFIRM_WAIT_MS + 500, 5000]) {
      for (let i = 0; i < 10; i++) {
        env.pointer("pointerdown", env.corner, { pointerId: 2 });
        env.pointer("pointerup", env.corner, { pointerId: 2 });
        env.click(env.corner);
        env.clock.advance(gap);
      }
    }
    assert.deepEqual(env.unlocks, []);
    // Corner, then a slap that lands on the stage before it lands on Unlock.
    env.click(env.corner);
    env.clock.advance(CONFIRM_WAIT_MS + 200);
    env.pointer("pointerdown", env.stage, { pointerId: 2 });
    env.pointer("pointerup", env.stage, { pointerId: 2 });
    env.pointer("pointerdown", env.confirmButton, { pointerId: 3 });
    env.pointer("pointerup", env.confirmButton, { pointerId: 3 });
    env.click(env.confirmButton);
    assert.deepEqual(env.unlocks, []);
    assert.equal(env.lock.status().locked, true);
  });

  test("works through the API as well, for a caller with its own buttons", async () => {
    const env = await locked(IPHONE, "touch");
    assert.equal(env.lock.pressCorner(), true);
    env.clock.advance(CONFIRM_WAIT_MS);
    assert.equal(env.lock.confirmUnlock(), true);
    assert.deepEqual(env.unlocks, ["confirm"]);
    assert.equal(env.lock.pressCorner(), false, "not while unlocked");
    assert.equal(env.clock.pending(), 0);
  });

  test("unlocking another way while the Unlock button is up leaves no timer and no second unlock", async () => {
    const env = await wired();
    env.click(env.corner);
    env.clock.advance(CONFIRM_WAIT_MS);
    env.pointer("pointerdown", env.corner, { pointerId: 2 });
    env.clock.advance(UNLOCK_HOLD_MS);
    assert.deepEqual(env.unlocks, ["touch-hold"]);
    assert.equal(env.clock.pending(), 0);
    env.click(env.confirmButton);
    assert.deepEqual(env.unlocks, ["touch-hold"]);
  });
});

describe("layers while locked, and their release", () => {
  const BLOCKED = [
    "contextmenu",
    "wheel",
    "gesturestart",
    "gesturechange",
    "gestureend",
    "dragstart",
    "selectstart",
    "touchmove",
  ];

  test("default actions are swallowed only while locked", async () => {
    const env = makeEnv(CHROMIUM_WINDOWS);
    for (const type of BLOCKED) assert.equal(env.win.dispatch(type).defaultPrevented, false, type);
    env.lockByClick();
    await flush();
    for (const type of BLOCKED) assert.equal(env.win.dispatch(type).defaultPrevented, true, type);
    assert.equal(env.win.dispatch("wheel", { ctrlKey: true }).defaultPrevented, true);
    assert.equal(env.key("r", { metaKey: true }).defaultPrevented, true);
    assert.equal(env.key("Escape").defaultPrevented, true);
    assert.equal(env.keyUp("Escape").defaultPrevented, true);
    assert.equal(env.keyUp("Alt").defaultPrevented, true);
    const unload = env.win.dispatch("beforeunload");
    assert.equal(unload.defaultPrevented, true);
    assert.ok(unload.returnValue);
    env.lock.unlock();
    for (const type of [...BLOCKED, "keydown", "keyup", "beforeunload"]) {
      assert.equal(env.win.dispatch(type, { key: "a" }).defaultPrevented, false, type);
    }
  });

  test("touch and wheel listeners are registered non-passive, or preventDefault would be ignored", async () => {
    const env = await locked(CHROMIUM_WINDOWS);
    for (const type of ["touchmove", "wheel", "keydown", "keyup"]) {
      const listeners = env.win.listeners.filter((l) => l.type === type);
      assert.ok(listeners.some((l) => l.capture && l.opts?.passive === false), type);
    }
    // blur must not capture, or every element's blur would cancel the hold.
    assert.equal(env.win.listeners.find((l) => l.type === "blur").capture, false);
  });

  test("four listeners are permanent: fullscreenchange, pointerlockchange and a key note for down and up", () => {
    const env = makeEnv(CHROMIUM_WINDOWS);
    assert.deepEqual(env.win.listeners.map((l) => l.type), ["keydown", "keyup"]);
    assert.deepEqual(env.doc.listeners.map((l) => l.type).sort(), ["fullscreenchange", "pointerlockchange"]);
    // The permanent key listener swallows nothing.
    assert.equal(env.key("F5").defaultPrevented, false);
  });

  test("unlock releases every layer", async () => {
    const env = makeEnv(CHROMIUM_WINDOWS);
    const baseline = env.baseline();
    env.lockByClick("mouse");
    await flush();
    env.key("a");
    env.keyUp("a");
    env.pointerDown("mouse"); // with a keyboard seen, a mouse click locks the pointer
    await flush();
    const s = env.lock.status();
    assert.deepEqual(
      { level: s.level, pointerLocked: s.pointerLocked, wakeLock: s.wakeLock },
      { level: "strong", pointerLocked: true, wakeLock: true },
    );
    assert.ok(env.win.listeners.length > 10);
    assert.equal(env.storage.getItem(LOCK_STORAGE_KEY), "1");
    assert.equal(env.win.history.state.babysmashLock, true);

    env.key("Escape");
    env.clock.advance(UNLOCK_HOLD_MS);
    assert.deepEqual(env.unlocks, ["esc-hold"]);

    assert.deepEqual(env.baseline(), baseline, "listeners");
    const exitAt = env.calls.indexOf("exitFullscreen");
    const unlockAt = env.calls.indexOf("keyboard.unlock");
    assert.ok(exitAt >= 0 && unlockAt > exitAt, "exitFullscreen() before keyboard.unlock()");
    assert.ok(env.calls.includes("exitPointerLock"));
    assert.equal(env.doc.pointerLockElement, null);
    assert.equal(env.sentinels[0].released, true);
    assert.equal(env.storage.getItem(LOCK_STORAGE_KEY), null);
    assert.equal(env.win.history.state.babysmashLock, false);
    assert.equal(env.clock.pending(), 0, "no timer left behind");
    await flush();
    const after = env.lock.status();
    assert.deepEqual(
      {
        locked: after.locked,
        level: after.level,
        fullscreen: after.fullscreen,
        keyboard: after.keyboard,
        pointerLocked: after.pointerLocked,
        wakeLock: after.wakeLock,
        hold: after.hold,
        reason: after.reason,
      },
      {
        locked: false,
        level: null,
        fullscreen: false,
        keyboard: "none",
        pointerLocked: false,
        wakeLock: false,
        hold: null,
        reason: null,
      },
    );
  });

  test("unlock works when every browser API throws", async () => {
    const env = makeEnv(CHROMIUM_WINDOWS);
    env.lockByClick("mouse");
    await flush();
    Object.assign(env.cfg, {
      exitFullscreen: "throw",
      keyboardUnlock: "throw",
      exitPointerLock: "throw",
      wakeRelease: "throw",
      history: "throw",
    });
    env.storage.removeItem = () => {
      throw named("SecurityError");
    };
    env.win.removeEventListener = () => {
      throw new Error("no");
    };
    env.key("Escape");
    env.clock.advance(UNLOCK_HOLD_MS);
    assert.deepEqual(env.unlocks, ["esc-hold"]);
    assert.equal(env.lock.status().locked, false);
    // The listeners could not be removed, but they are inert once unlocked.
    assert.equal(env.key("a").defaultPrevented, false);
    assert.equal(env.fsRequests.length, 1);
  });

  test("unlock works when exitFullscreen never settles", async () => {
    const env = makeEnv({ ...CHROMIUM_WINDOWS, exitFullscreen: "hang" });
    const baseline = env.baseline();
    env.lockByClick();
    await flush();
    env.key("Escape");
    env.clock.advance(UNLOCK_HOLD_MS);
    assert.deepEqual(env.unlocks, ["esc-hold"]);
    assert.equal(env.lock.status().locked, false);
    assert.equal(env.lock.status().level, null);
    assert.deepEqual(env.baseline(), baseline);
  });

  test("lock works when the optional layers are missing, throw, reject or hang", async () => {
    for (const mode of ["missing", "throw", "reject", "hang", "none"]) {
      const env = makeEnv({
        ...CHROMIUM_WINDOWS,
        pointer: mode,
        wake: mode === "none" ? "missing" : mode,
        history: "throw",
        storage: {
          getItem() {
            throw named("SecurityError");
          },
          setItem() {
            throw named("SecurityError");
          },
          removeItem() {
            throw named("SecurityError");
          },
        },
      });
      env.lockByClick("mouse");
      await flush();
      assert.equal(env.lock.status().level, "strong", mode);
      assert.equal(env.lock.status().wakeLock, false, mode);
      env.key("Escape");
      env.clock.advance(UNLOCK_HOLD_MS);
      assert.deepEqual(env.unlocks, ["esc-hold"], mode);
    }
  });

  test("storage that cannot even be reached is tolerated", async () => {
    const env = makeEnv(CHROMIUM_WINDOWS);
    env.lock = env.create({ storage: undefined });
    assert.equal(env.lock.restore(), false);
    env.lockByClick();
    await flush();
    assert.equal(env.lock.status().level, "strong");
    assert.equal(env.lock.unlock(), true);
  });
});

describe("pointer lock: only where Esc still reaches the page", () => {
  const asked = (env) => env.count("requestPointerLock");

  test("the Baby Lock click itself never locks the pointer", async () => {
    const env = makeEnv(CHROMIUM_WINDOWS);
    env.key("a"); // even with a keyboard already seen
    env.lockByClick("mouse");
    assert.deepEqual(env.calls, ["keyboard.lock", "requestFullscreen", "wakeLock.request:screen"]);
    await flush();
    assert.equal(asked(env), 0);
    assert.equal(env.lock.status().pointerLocked, false);
  });

  test("mouse-only: without a real key press on this page the pointer is never locked", async () => {
    const env = await locked(CHROMIUM_WINDOWS, "mouse");
    for (let i = 0; i < 5; i++) {
      env.pointerDown("mouse");
      env.pointerUp("mouse");
      await flush();
    }
    assert.equal(asked(env), 0);
    // A scripted key event is no keyboard.
    env.win.dispatch("keydown", { key: "a", code: "KeyA", isTrusted: false });
    env.pointerDown("mouse");
    assert.equal(asked(env), 0);
    // A real one is.
    env.key("a");
    assert.equal(asked(env), 0, "a key press alone does not take the pointer");
    env.pointerDown("mouse");
    assert.equal(asked(env), 1);
    await flush();
    assert.equal(env.lock.status().pointerLocked, true);
    assert.equal(env.changes.at(-1).pointerLocked, true, "the UI was told, so it can hide the corner button");
  });

  test("a key pressed before locking counts as a keyboard seen", async () => {
    const env = makeEnv(CHROMIUM_WINDOWS);
    env.key("a");
    env.lockByClick("mouse");
    await flush();
    env.pointerDown("mouse");
    await flush();
    assert.equal(env.lock.status().pointerLocked, true);
  });

  test("a touch or keyboard lock leaves the pointer alone until a mouse is used", async () => {
    const env = await locked(CHROMIUM_WINDOWS, "touch");
    env.key("a");
    env.pointerDown("touch");
    env.pointerUp("touch");
    env.pointerDown("pen");
    env.pointerUp("pen");
    assert.equal(asked(env), 0);
    env.pointerDown("mouse");
    assert.equal(asked(env), 1);
  });

  test("never without navigator.keyboard (Firefox, Safari): there Esc would leave pointer lock unseen", async () => {
    for (const o of [FIREFOX_OLD, SAFARI_NEW, { ...FIREFOX_OLD, pointerInFullscreen: true }]) {
      const env = await locked(o, "mouse");
      env.key("a");
      env.pointerDown("mouse");
      await flush();
      assert.equal(asked(env), 0);
      assert.equal(env.lock.status().pointerLocked, false);
    }
  });

  test("never while keyboard lock is refused or still pending", async () => {
    for (const keyboard of ["reject", "throw", "hang"]) {
      const env = await locked({ ...CHROMIUM_WINDOWS, keyboard }, "mouse");
      env.key("a");
      env.pointerDown("mouse");
      await flush();
      assert.equal(asked(env), 0, keyboard);
    }
  });

  test("never outside fullscreen", async () => {
    const env = makeEnv({ ...CHROMIUM_WINDOWS, fullscreen: "reject" });
    env.key("a");
    env.lockByClick("mouse");
    await flush();
    assert.equal(env.lock.status().fullscreen, false);
    env.cfg.fullscreen = "hang";
    env.pointerDown("mouse");
    await flush();
    assert.equal(asked(env), 0);
  });

  test("no request without user activation", async () => {
    const env = await locked(CHROMIUM_WINDOWS, "mouse");
    env.key("a");
    env.activation.isActive = false;
    env.win.dispatch("pointerdown", { pointerType: "mouse", pointerId: 1 }); // synthetic
    assert.equal(asked(env), 0);
  });

  test("a press that starts on the corner or Unlock button asks for nothing", async () => {
    const env = await locked(CHROMIUM_WINDOWS, "mouse");
    env.wire();
    env.key("a");
    env.keyUp("a");
    for (const target of [env.corner, env.cornerIcon, env.confirmButton]) {
      env.pointer("pointerdown", target, { pointerType: "mouse" });
      env.pointer("pointerup", target, { pointerType: "mouse" });
    }
    assert.equal(asked(env), 0);
    // The same press anywhere else does.
    env.pointer("pointerdown", env.stage, { pointerType: "mouse" });
    assert.equal(asked(env), 1);
  });

  test("a press on the corner button does not bring fullscreen back either", async () => {
    const env = await locked(FIREFOX_OLD, "mouse");
    env.wire();
    env.dropFullscreen();
    afterQuiet(env);
    env.pointer("pointerdown", env.corner, { pointerType: "mouse" });
    env.pointer("pointerup", env.corner, { pointerType: "mouse" });
    env.pointer("pointerdown", env.corner, { pointerType: "touch", pointerId: 2 });
    env.pointer("pointerup", env.corner, { pointerType: "touch", pointerId: 2 });
    assert.equal(env.fsRequests.length, 1);
    env.pointer("pointerdown", env.stage, { pointerType: "touch", pointerId: 2 });
    env.pointer("pointerup", env.stage, { pointerType: "touch", pointerId: 2 });
    assert.equal(env.fsRequests.length, 2);
  });

  test("lost pointer lock is not an unlock; it is taken back by a click, but not for 4s", async () => {
    const env = await pointerLocked();
    env.losePointerLock();
    assert.equal(env.lock.status().locked, true);
    assert.equal(env.lock.status().pointerLocked, false);
    assert.equal(env.changes.at(-1).pointerLocked, false);
    assert.deepEqual(env.unlocks, []);
    env.clock.advance(REENGAGE_QUIET_MS - 1);
    env.pointerDown("mouse");
    assert.equal(asked(env), 1, "not inside the quiet time");
    env.clock.advance(1);
    env.pointerDown("mouse");
    assert.equal(asked(env), 2);
    await flush();
    assert.equal(env.lock.status().pointerLocked, true);
  });

  test("fullscreen lost: the pointer is released with it, even where the browser keeps it", async () => {
    const env = await pointerLocked({ ...CHROMIUM_WINDOWS, pointerLostWithFullscreen: false });
    env.dropFullscreen();
    assert.equal(env.doc.pointerLockElement, null);
    assert.equal(env.count("exitPointerLock"), 1);
    assert.equal(env.lock.status().locked, true);
  });

  test("keyboard lock refused on a later re-engage: the pointer is released", async () => {
    const env = await pointerLocked({ ...CHROMIUM_WINDOWS, pointerLostWithFullscreen: false, exitPointerLock: "keep" });
    // Fullscreen goes; this browser keeps the pointer locked and ignores our release.
    env.dropFullscreen();
    assert.ok(env.doc.pointerLockElement);
    afterQuiet(env);
    env.cfg.exitPointerLock = undefined;
    env.cfg.keyboard = "reject";
    env.key("a");
    await flush();
    assert.equal(env.lock.status().keyboard, "none");
    assert.equal(env.doc.pointerLockElement, null);
  });

  test("a hung pointer lock request is retried on a later mouse click, not hammered", async () => {
    const env = await locked({ ...CHROMIUM_WINDOWS, pointer: "hang" }, "mouse");
    env.key("a");
    env.pointerDown("mouse");
    env.pointerDown("mouse");
    assert.equal(asked(env), 1);
    env.clock.advance(REQUEST_STALE_MS - 1);
    env.pointerDown("mouse");
    assert.equal(asked(env), 1);
    env.clock.advance(1);
    env.pointerDown("mouse");
    assert.equal(asked(env), 2);
  });

  test("a rejected or throwing request is simply asked again on the next click", async () => {
    for (const pointer of ["reject", "throw"]) {
      const env = await locked({ ...CHROMIUM_WINDOWS, pointer }, "mouse");
      env.key("a");
      env.pointerDown("mouse");
      await flush();
      env.pointerDown("mouse");
      assert.equal(asked(env), 2, pointer);
      assert.equal(env.lock.status().locked, true);
    }
  });

  test("no request while the parent is holding Esc or the corner button", async () => {
    const env = await locked(CHROMIUM_WINDOWS, "mouse");
    env.key("a");
    env.keyUp("a");
    env.key("Escape");
    env.pointerDown("mouse");
    assert.equal(asked(env), 0);
    env.keyUp("Escape");
    env.pointerDown("mouse");
    assert.equal(asked(env), 1);
  });
});

describe("grants that land after unlock are handed back", () => {
  test("pointer lock granted after unlock is released", async () => {
    const env = await locked({ ...CHROMIUM_WINDOWS, pointer: "hang" }, "mouse");
    env.key("a");
    env.keyUp("a");
    env.pointerDown("mouse");
    assert.equal(env.count("requestPointerLock"), 1);
    env.key("Escape");
    env.clock.advance(UNLOCK_HOLD_MS);
    assert.deepEqual(env.unlocks, ["esc-hold"]);
    assert.equal(env.count("exitPointerLock"), 0, "nothing to release yet");
    env.grantPointerLock(); // the browser answers now
    assert.equal(env.doc.pointerLockElement, null);
    assert.equal(env.count("exitPointerLock"), 1);
    assert.equal(env.lock.status().pointerLocked, false);
    assert.equal(env.lock.status().locked, false);
  });

  test("pointer lock from an earlier lock is released in the next lock too, until that lock wants it", async () => {
    const env = await locked({ ...CHROMIUM_WINDOWS, pointer: "hang" }, "mouse");
    env.key("a");
    env.keyUp("a");
    env.pointerDown("mouse");
    env.lock.unlock();
    await flush();
    env.lockByClick("touch"); // no mouse in this lock
    await flush();
    env.grantPointerLock();
    assert.equal(env.doc.pointerLockElement, null, "a touch lock never asked for the pointer");
    assert.equal(env.lock.status().locked, true);
    assert.deepEqual(env.unlocks, ["api"]);
  });

  test("a pointer lock that arrives with no fullscreen or no keyboard lock is released", async () => {
    const env = await locked(CHROMIUM_WINDOWS, "mouse");
    env.key("a");
    env.keyUp("a");
    env.pointerDown("mouse"); // asked while fullscreen...
    env.dropFullscreen(); // ...which is gone when the answer comes
    await flush();
    assert.equal(env.doc.pointerLockElement, null);
    assert.equal(env.count("exitPointerLock"), 1);
    assert.equal(env.lock.status().locked, true);
  });

  test("fullscreen granted after unlock is left again", async () => {
    const env = makeEnv({ ...CHROMIUM_WINDOWS, fullscreen: "manual" });
    env.lockByClick();
    await flush();
    env.lock.unlock();
    assert.equal(env.count("exitFullscreen"), 0, "not fullscreen yet, so nothing to leave");
    env.enterFullscreen();
    env.fsRequests[0].deferred.resolve();
    await flush();
    assert.equal(env.count("exitFullscreen"), 1);
    assert.equal(env.doc.fullscreenElement, null);
    const s = env.lock.status();
    assert.deepEqual({ locked: s.locked, fullscreen: s.fullscreen, level: s.level }, { locked: false, fullscreen: false, level: null });
    assert.deepEqual(env.unlocks, ["api"]);
    assert.equal(env.changes.at(-1).fullscreen, false, "the UI was told");
  });

  test("the same for a request with no promise, and for one a newer request had replaced", async () => {
    const old = makeEnv({ ...FIREFOX_OLD, fullscreen: "none" });
    old.lockByClick();
    old.lock.unlock();
    old.enterFullscreen();
    await flush();
    assert.equal(old.doc.fullscreenElement, null);

    const stale = makeEnv({ ...FIREFOX_OLD, fullscreen: "manual", consumesActivation: false });
    stale.lockByClick();
    stale.clock.advance(REQUEST_STALE_MS);
    stale.key("a"); // a second request replaces the first, which never answered
    assert.equal(stale.fsRequests.length, 2);
    stale.fsRequests[1].deferred.reject(named("TypeError"));
    await flush();
    stale.lock.unlock();
    stale.enterFullscreen(); // the first request is granted after all
    stale.fsRequests[0].deferred.resolve();
    await flush();
    assert.equal(stale.doc.fullscreenElement, null);
  });

  test("not when the parent has pressed Fullscreen since", async () => {
    const env = makeEnv({ ...CHROMIUM_WINDOWS, fullscreen: "manual" });
    env.lockByClick();
    await flush();
    env.lock.unlock();
    const asking = env.gesture(() => env.lock.setFullscreen(true));
    env.enterFullscreen(); // whichever request the browser honours
    env.fsRequests[1].deferred.resolve();
    env.fsRequests[0].deferred.resolve();
    assert.equal(await asking, true);
    await flush();
    assert.ok(env.doc.fullscreenElement, "the parent asked for this fullscreen");
    assert.equal(env.count("exitFullscreen"), 0);
  });

  test("not when the parent has locked again since", async () => {
    const env = makeEnv({ ...CHROMIUM_WINDOWS, fullscreen: "manual" });
    env.lockByClick();
    await flush();
    env.lock.unlock();
    env.lockByClick();
    env.enterFullscreen();
    env.fsRequests[0].deferred.resolve();
    await flush();
    assert.ok(env.doc.fullscreenElement);
    assert.equal(env.count("exitFullscreen"), 0);
    assert.equal(env.lock.status().level, "strong");
  });

  test("a fullscreen nobody is waiting for is left alone when every request had been answered", async () => {
    const env = await locked(CHROMIUM_WINDOWS);
    env.lock.unlock();
    await flush();
    assert.equal(env.doc.fullscreenElement, null);
    const exits = env.count("exitFullscreen");
    env.enterFullscreen(); // not ours: no request was open at unlock
    await flush();
    assert.ok(env.doc.fullscreenElement);
    assert.equal(env.count("exitFullscreen"), exits);
  });

  test("a request that never answers does not make the Fullscreen button bounce later", async () => {
    const env = makeEnv({ ...CHROMIUM_WINDOWS, fullscreen: "hang" });
    env.lockByClick();
    env.lock.unlock();
    env.cfg.fullscreen = "grant";
    assert.equal(await env.gesture(() => env.lock.setFullscreen(true)), true);
    await flush();
    assert.ok(env.doc.fullscreenElement);
  });

  test("requests that never answer do not pile up", async () => {
    const env = makeEnv({ ...FIREFOX_OLD, fullscreen: "hang", consumesActivation: false });
    env.lockByClick();
    for (let i = 0; i < 40; i++) {
      env.clock.advance(REQUEST_STALE_MS);
      env.key("a");
    }
    assert.equal(env.fsRequests.length, 41);
    env.lock.unlock();
    assert.equal(env.lock.status().locked, false);
  });

  test("a request with no promise is closed by the fullscreen it brought: nothing is owed after unlock", async () => {
    const env = makeEnv({ ...FIREFOX_OLD, fullscreen: "none" });
    env.lockByClick();
    env.enterFullscreen(); // the answer
    env.lock.unlock();
    await flush();
    assert.equal(env.doc.fullscreenElement, null);
    const exits = env.count("exitFullscreen");
    env.enterFullscreen(); // someone else's fullscreen, later
    await flush();
    assert.ok(env.doc.fullscreenElement);
    assert.equal(env.count("exitFullscreen"), exits);
  });

  test("handing a late pointer lock back is not a loss: no quiet time follows", async () => {
    const env = makeEnv({ ...CHROMIUM_WINDOWS, fullscreen: "reject" });
    env.lockByClick("mouse");
    await flush();
    assert.equal(env.lock.status().reason, "refused");
    env.grantPointerLock(); // not wanted outside fullscreen
    assert.equal(env.doc.pointerLockElement, null);
    env.key("a");
    assert.equal(env.fsRequests.length, 2, "the next key asks for fullscreen at once");
  });
});

describe("screen wake lock", () => {
  test("requested on lock, re-requested when the page is visible again, released on unlock", async () => {
    const env = await locked(CHROMIUM_WINDOWS);
    assert.deepEqual(env.calls.filter((c) => c.startsWith("wakeLock")), ["wakeLock.request:screen"]);
    assert.equal(env.lock.status().wakeLock, true);

    // The browser drops the wake lock when the tab is hidden.
    env.doc.visibilityState = "hidden";
    env.doc.dispatch("visibilitychange");
    void env.sentinels[0].release();
    assert.equal(env.lock.status().wakeLock, false);
    assert.equal(env.wakeRequests.length, 1, "not requested while hidden");

    env.doc.visibilityState = "visible";
    env.doc.dispatch("visibilitychange");
    await flush();
    assert.equal(env.wakeRequests.length, 2);
    assert.equal(env.lock.status().wakeLock, true);

    env.doc.dispatch("visibilitychange");
    await flush();
    assert.equal(env.wakeRequests.length, 2, "not requested twice while held");

    env.lock.unlock();
    assert.equal(env.sentinels[1].released, true);
    assert.equal(env.lock.status().wakeLock, false);
  });

  test("a wake lock granted after unlock is released straight away", async () => {
    const env = await locked({ ...CHROMIUM_WINDOWS, wake: "manual" });
    env.lock.unlock();
    const { sentinel, deferred } = env.wakeRequests[0];
    deferred.resolve(sentinel);
    await flush();
    assert.equal(sentinel.released, true);
    assert.equal(env.lock.status().wakeLock, false);
  });

  test("a wake lock from an earlier lock is not adopted by the next one", async () => {
    const env = await locked({ ...CHROMIUM_WINDOWS, wake: "manual" });
    env.lock.unlock();
    env.lockByClick();
    await flush();
    assert.equal(env.wakeRequests.length, 2);
    env.wakeRequests[0].deferred.resolve(env.wakeRequests[0].sentinel);
    await flush();
    assert.equal(env.wakeRequests[0].sentinel.released, true);
    env.wakeRequests[1].deferred.resolve(env.wakeRequests[1].sentinel);
    await flush();
    assert.equal(env.lock.status().wakeLock, true);
    env.lock.unlock();
    assert.equal(env.wakeRequests[1].sentinel.released, true);
  });
});

describe("Back button trap", () => {
  test("one entry absorbs Back, is re-armed after each Back, and is reused by the next lock", async () => {
    const env = await locked(CHROMIUM_WINDOWS);
    const h = env.win.history;
    assert.equal(h.entries.length, 2);
    assert.equal(h.state.babysmashLock, true);

    env.back();
    assert.equal(h.entries.length, 2, "Back landed on the first entry and the trap was pushed again");
    assert.equal(h.index, 1);
    assert.equal(h.state.babysmashLock, true);
    assert.equal(env.lock.status().locked, true);

    env.lock.unlock();
    assert.equal(h.state.babysmashLock, false);
    assert.equal(h.entries.length, 2);
    env.back(); // after unlock Back is the parent's again
    assert.equal(h.index, 0);

    env.lockByClick();
    env.lock.unlock();
    env.lockByClick();
    assert.equal(h.entries.length, 2, "history does not grow with every lock");
    assert.equal(h.state.babysmashLock, true);
  });

  test("existing history state is kept alongside the flag", async () => {
    const env = makeEnv({ ...CHROMIUM_WINDOWS, historyState: { babysmashLock: false, other: 1 } });
    env.lockByClick();
    assert.deepEqual(env.win.history.state, { babysmashLock: true, other: 1 });
    assert.equal(env.win.history.entries.length, 1);
    env.lock.unlock();
    assert.deepEqual(env.win.history.state, { babysmashLock: false, other: 1 });
  });
});

describe("reload while locked", () => {
  test("comes back locked, asks for nothing without a gesture, re-engages on the first one", async () => {
    const first = await locked(CHROMIUM_WINDOWS);
    assert.equal(first.storage.getItem(LOCK_STORAGE_KEY), "1");

    // The reloaded page: same sessionStorage and history entry, everything else fresh.
    const env = makeEnv({
      ...CHROMIUM_WINDOWS,
      storage: first.storage,
      historyState: first.win.history.state,
    });
    assert.equal(env.lock.status().locked, false);
    assert.equal(env.lock.restore(), true);
    await flush();
    const s = env.lock.status();
    assert.deepEqual(
      { locked: s.locked, level: s.level, reason: s.reason },
      { locked: true, level: "play-only", reason: "waiting" },
    );
    assert.equal(env.fsRequests.length, 0);
    assert.equal(env.calls.includes("keyboard.lock"), false);
    assert.equal(env.win.history.entries.length, 1, "the trap entry survived the reload; no second one");
    assert.equal(env.key("r", { metaKey: true }).defaultPrevented, true, "layers are back on");
    assert.equal(env.fsRequests.length, 1, "and that key was the gesture that re-engaged");
    assert.deepEqual(env.calls.slice(0, 3), ["wakeLock.request:screen", "keyboard.lock", "requestFullscreen"]);
    await flush();
    assert.equal(env.lock.status().level, "strong");
  });

  test("no fullscreen request at restore even where the browser cannot report activation", async () => {
    const env = makeEnv({
      ...FIREFOX_OLD,
      activationApi: false,
      storage: fakeStorage({ [LOCK_STORAGE_KEY]: "1" }),
    });
    assert.equal(env.lock.restore(), true);
    await flush();
    assert.equal(env.fsRequests.length, 0);
    assert.equal(env.calls.includes("requestPointerLock"), false);
    env.key("a");
    await flush();
    assert.equal(env.lock.status().fullscreen, true);
  });

  test("stays unlockable straight after the reload, before any fullscreen", async () => {
    const env = makeEnv({ ...CHROMIUM_WINDOWS, storage: fakeStorage({ [LOCK_STORAGE_KEY]: "1" }) });
    env.lock.restore();
    env.key("Escape");
    assert.equal(env.fsRequests.length, 0);
    env.clock.advance(UNLOCK_HOLD_MS);
    assert.deepEqual(env.unlocks, ["esc-hold"]);
    assert.equal(env.storage.getItem(LOCK_STORAGE_KEY), null);

    // And the reload after that comes back unlocked.
    const next = makeEnv({ ...CHROMIUM_WINDOWS, storage: env.storage });
    const baseline = next.baseline();
    assert.equal(next.lock.restore(), false);
    assert.equal(next.lock.status().locked, false);
    assert.deepEqual(next.baseline(), baseline, "nothing was attached");
  });

  test("touch unlock works after a reload on a device with no fullscreen", () => {
    const env = makeEnv({ ...IPHONE, storage: fakeStorage({ [LOCK_STORAGE_KEY]: "1" }) });
    assert.equal(env.lock.restore(), true);
    env.lock.beginHold("touch", 1);
    env.clock.advance(UNLOCK_HOLD_MS);
    assert.deepEqual(env.unlocks, ["touch-hold"]);
  });

  test("restore() does nothing when not remembered, or when already locked", async () => {
    const env = makeEnv(CHROMIUM_WINDOWS);
    assert.equal(env.lock.restore(), false);
    assert.equal(env.changes.length, 0);
    env.lockByClick();
    await flush();
    const listeners = env.baseline();
    assert.equal(env.lock.restore(), false);
    assert.deepEqual(env.baseline(), listeners);
  });
});

describe("the parent's plain Fullscreen button", () => {
  test("works while unlocked, reports changes, and is ignored while locked", async () => {
    const env = makeEnv(CHROMIUM_WINDOWS);
    assert.equal(await env.gesture(() => env.lock.setFullscreen(true)), true);
    assert.equal(env.changes.at(-1).fullscreen, true);
    assert.equal(env.changes.at(-1).level, null, "fullscreen alone is not a lock");
    assert.equal(env.calls.includes("keyboard.lock"), false);
    assert.equal(await env.lock.setFullscreen(false), false);
    assert.equal(env.changes.at(-1).fullscreen, false);

    env.lockByClick();
    await flush();
    const callsAfter = env.calls.length;
    assert.equal(await env.lock.setFullscreen(false), true);
    assert.equal(env.calls.length, callsAfter);
    assert.equal(env.lock.status().locked, true);
  });

  test("a refusal or a missing API resolves instead of throwing", async () => {
    const refused = makeEnv({ fullscreen: "reject" });
    assert.equal(await refused.gesture(() => refused.lock.setFullscreen(true)), false);
    const missing = makeEnv(IPHONE);
    assert.equal(await missing.lock.setFullscreen(true), false);
  });
});

describe("pointer lock is given back when no key has been pressed for a while", () => {
  const state = (env) => {
    const s = env.lock.status();
    return { pointerLocked: s.pointerLocked, fullscreen: s.fullscreen, level: s.level, reason: s.reason };
  };

  test("after KEY_IDLE_MS the pointer is released: same level, no quiet time, and no new request before a real key", async () => {
    assert.equal(KEY_IDLE_MS, 20000);
    const env = await pointerLocked();
    env.clock.advance(KEY_IDLE_MS - 1);
    assert.deepEqual(state(env), { pointerLocked: true, fullscreen: true, level: "strong", reason: null });
    env.clock.advance(1);
    assert.equal(env.doc.pointerLockElement, null);
    assert.deepEqual(state(env), { pointerLocked: false, fullscreen: true, level: "strong", reason: null });
    assert.equal(env.changes.at(-1).pointerLocked, false, "the UI was told, so the corner button shows again");
    assert.equal(env.count("exitFullscreen"), 0);

    const asked = env.count("requestPointerLock");
    env.pointerDown("mouse");
    env.win.dispatch("keydown", { key: "a", code: "KeyA", isTrusted: false });
    env.pointerDown("mouse");
    env.keyUp("a");
    env.pointerDown("mouse");
    env.clock.advance(REENGAGE_QUIET_MS + REQUEST_STALE_MS);
    env.pointerDown("mouse");
    assert.equal(env.count("requestPointerLock"), asked, "clicks, a synthetic key and a key-up prove no keyboard");

    const env2 = await pointerLocked();
    env2.clock.advance(KEY_IDLE_MS);
    assert.equal(env2.doc.pointerLockElement, null);
    env2.key("a");
    env2.pointerDown("mouse");
    await flush();
    assert.equal(env2.lock.status().pointerLocked, true, "a real key, then a click, at once: this was no loss");
  });

  test("a real key event, down or up, puts it off; a synthetic one does not", async () => {
    const env = await pointerLocked();
    env.clock.advance(KEY_IDLE_MS - 1000);
    env.keyUp("b");
    env.clock.advance(KEY_IDLE_MS - 1);
    assert.equal(env.lock.status().pointerLocked, true, "counted from the key-up");
    env.win.dispatch("keydown", { key: "a", code: "KeyA", isTrusted: false });
    env.clock.advance(1);
    assert.equal(env.lock.status().pointerLocked, false);

    const typing = await pointerLocked();
    for (let i = 0; i < 10; i += 1) {
      typing.clock.advance(KEY_IDLE_MS - 1);
      typing.key("a");
    }
    assert.equal(typing.lock.status().pointerLocked, true);
  });

  test("the time counts from the pointer lock when the last key is older than that", async () => {
    const env = await locked(CHROMIUM_WINDOWS, "mouse");
    env.key("a");
    env.keyUp("a");
    env.clock.advance(KEY_IDLE_MS * 2);
    env.pointerDown("mouse");
    await flush();
    assert.equal(env.lock.status().pointerLocked, true, "a key was seen: the first lock asks for no fresh one");
    env.clock.advance(KEY_IDLE_MS - 1);
    assert.equal(env.lock.status().pointerLocked, true);
    env.clock.advance(1);
    assert.equal(env.lock.status().pointerLocked, false);
  });

  test("a pointer lock granted after the release is handed back, and unlock leaves no timer", async () => {
    const env = await pointerLocked();
    env.clock.advance(KEY_IDLE_MS);
    env.grantPointerLock(); // an old request answered late
    assert.equal(env.doc.pointerLockElement, null);
    const other = await pointerLocked();
    other.lock.unlock();
    assert.equal(other.clock.pending(), 0);
  });
});

describe("fullscreen that arrives during an Esc hold", () => {
  async function heldWhenGranted(o) {
    const env = makeEnv({ ...o, fullscreen: "manual" });
    env.lockByClick();
    await flush();
    env.key("Escape");
    assert.equal(env.lock.status().hold?.source, "esc", "setup: out of fullscreen, Esc reaches the page");
    env.clock.advance(300);
    env.enterFullscreen();
    env.fsRequests[0].deferred.resolve();
    await flush();
    return env;
  }

  test("without keyboard lock the hold ends: Firefox would hide the key-up from the page", async () => {
    for (const o of [FIREFOX_OLD, SAFARI_NEW, { keyboard: "hang" }, { keyboard: "reject" }]) {
      const env = await heldWhenGranted(o);
      assert.equal(env.lock.status().hold, null, JSON.stringify(o));
      env.clock.advance(UNLOCK_HOLD_MS);
      assert.deepEqual(env.unlocks, [], JSON.stringify(o));
      assert.equal(env.lock.status().locked, true);
    }
  });

  test("with keyboard lock granted the hold goes on and unlocks", async () => {
    const env = await heldWhenGranted(CHROMIUM_WINDOWS);
    assert.equal(env.lock.status().hold?.source, "esc");
    env.clock.advance(UNLOCK_HOLD_MS - 300);
    assert.deepEqual(env.unlocks, ["esc-hold"]);
  });

  test("a corner hold is not touched by it", async () => {
    const env = makeEnv({ ...FIREFOX_OLD, fullscreen: "manual" });
    env.lockByClick("touch");
    env.lock.beginHold("touch", 1, "touch");
    env.enterFullscreen();
    env.fsRequests[0].deferred.resolve();
    await flush();
    assert.equal(env.lock.status().hold?.source, "touch");
  });
});

describe("an old fullscreen request granted during the quiet time", () => {
  /** Request 0 never answers; request 1 is granted; then fullscreen is lost at t0. */
  async function lostWithOldRequestOpen(o) {
    const env = makeEnv({ ...o, fullscreen: "manual", consumesActivation: false });
    env.lockByClick();
    env.clock.advance(REQUEST_STALE_MS);
    env.cfg.fullscreen = "grant";
    env.key("a");
    await flush();
    assert.equal(env.lock.status().fullscreen, true, "setup: fullscreen by the second request");
    env.dropFullscreen();
    return env;
  }
  const grantOld = async (env) => {
    env.enterFullscreen();
    env.fsRequests[0].deferred.resolve();
    await flush();
  };

  test("is left again; that exit is one more loss, and 4s after it fullscreen comes back as usual", async () => {
    const env = await lostWithOldRequestOpen(FIREFOX_OLD);
    env.clock.advance(1000);
    const exits = env.count("exitFullscreen");
    await grantOld(env);
    assert.equal(env.count("exitFullscreen"), exits + 1);
    const s = env.lock.status();
    assert.deepEqual(
      { locked: s.locked, fullscreen: s.fullscreen, level: s.level, reason: s.reason },
      { locked: true, fullscreen: false, level: "play-only", reason: "lost" },
    );
    env.clock.advance(REENGAGE_QUIET_MS - 1);
    env.key("b");
    assert.equal(env.fsRequests.length, 2, "quiet for 4s from our own exit: the parent's Esc must reach the page");
    env.clock.advance(1);
    env.key("b");
    await flush();
    assert.equal(env.fsRequests.length, 3, "and then it ends: no request was made meanwhile, so nothing goes round");
    assert.equal(env.lock.status().fullscreen, true);
    assert.equal(env.count("exitFullscreen"), exits + 1);
  });

  test("under an Esc hold: a young hold goes on to unlock; one held 1s unlocks at the exit, as at any loss", async () => {
    const env = await lostWithOldRequestOpen(CHROMIUM_WINDOWS);
    env.key("Escape");
    env.clock.advance(BROWSER_ESC_MIN_MS - 200);
    await grantOld(env);
    assert.deepEqual(env.unlocks, []);
    assert.equal(env.lock.status().fullscreen, false);
    assert.equal(env.lock.status().hold?.source, "esc");
    env.clock.advance(UNLOCK_HOLD_MS - BROWSER_ESC_MIN_MS + 200);
    assert.deepEqual(env.unlocks, ["esc-hold"]);

    const held = await lostWithOldRequestOpen(CHROMIUM_WINDOWS);
    held.key("Escape");
    held.clock.advance(BROWSER_ESC_MIN_MS);
    await grantOld(held);
    assert.deepEqual(held.unlocks, ["browser-esc"], "the parent was on the way out; nothing tells this exit from the browser's");
  });

  test("an exit the browser never carries out does not hide a later real loss", async () => {
    const env = await lostWithOldRequestOpen(FIREFOX_OLD);
    env.cfg.exitFullscreen = "hang";
    await grantOld(env);
    assert.equal(env.lock.status().fullscreen, true);
    env.clock.advance(REENGAGE_QUIET_MS + REQUEST_STALE_MS);
    env.dropFullscreen();
    const asked = env.fsRequests.length;
    env.key("b");
    assert.equal(env.fsRequests.length, asked, "a real loss: quiet again");
    env.clock.advance(REENGAGE_QUIET_MS);
    env.key("b");
    assert.equal(env.fsRequests.length, asked + 1);
  });

  test("after the quiet time a late grant is simply fullscreen again", async () => {
    const env = await lostWithOldRequestOpen(FIREFOX_OLD);
    env.clock.advance(REENGAGE_QUIET_MS);
    const exits = env.count("exitFullscreen");
    await grantOld(env);
    assert.equal(env.count("exitFullscreen"), exits);
    assert.equal(env.lock.status().fullscreen, true);
  });
});

describe("describeLock wording", () => {
  const base = {
    locked: true,
    level: "partial",
    expected: "partial",
    fullscreen: true,
    fullscreenSupported: true,
    keyboard: "none",
    keyboardSupported: false,
    secure: true,
    reason: null,
    pointerLocked: false,
    wakeLock: false,
    hold: null,
    confirm: null,
  };
  const lost = { ...base, level: "play-only", fullscreen: false, reason: "lost" };
  const strong = { ...base, level: "strong", expected: "strong", keyboard: "api", keyboardSupported: true };

  test("titles follow the level in force", () => {
    assert.equal(describeLock(strong, { os: "windows" }).title, "Strong lock");
    assert.equal(describeLock(base, { os: "windows" }).title, "Partial lock");
    assert.equal(describeLock(lost, { os: "windows" }).title, "Play only");
  });

  test("Strong still names what gets through, and does not claim it was verified", () => {
    const { detail } = describeLock(strong, { os: "windows" });
    assert.match(detail, /Ctrl\+Alt\+Del/);
    assert.match(detail, /should/);
    assert.doesNotMatch(detail, /\b(?:all|every|everything)\b/i);
  });

  test("Chromium on macOS names Cmd+Tab and Spotlight and points at the desktop app", () => {
    const d = describeLock({ ...base, keyboard: "api", keyboardSupported: true }, { os: "mac" });
    assert.match(d.detail, /Cmd\+Tab/);
    assert.match(d.detail, /Spotlight/);
    assert.match(d.tip, /desktop app/);
  });

  test("tips: Guided Access on iPad and iPhone, app pinning on Android", () => {
    assert.match(describeLock(base, { os: "ipados" }).tip, /Guided Access/);
    assert.match(describeLock(base, { os: "ipados" }).detail, /swipe down/i);
    assert.match(
      describeLock({ ...base, level: "play-only", fullscreen: false, reason: "unsupported" }, { os: "ios" }).tip,
      /Guided Access/,
    );
    assert.match(describeLock(base, { os: "android" }).tip, /pinning/);
  });

  test("a phone or tablet that calls itself Linux gets the Android tip; a Chrome OS tablet gets touch wording and no tip", () => {
    for (const os of ["linux", "chromeos", "unknown"]) {
      const d = describeLock(base, { os, engine: "chromium", touchFirst: true });
      if (os === "chromeos") assert.equal(d.tip, "", "a Chrome OS tablet has no app pinning");
      else assert.match(d.tip, /on Android, app pinning/, os);
      assert.match(d.detail, /swipe from the edge/i, os);
      assert.doesNotMatch(d.detail, /Alt\+Tab|Ctrl\+W/, os);
      assert.doesNotMatch(d.tip, /Chrome and Edge/, os);
    }
    // A laptop with a touch screen is not one of those.
    const laptop = describeLock(base, { os: "linux", engine: "gecko", touchFirst: false });
    assert.match(laptop.tip, /Chrome and Edge/);
    assert.doesNotMatch(laptop.tip, /Android/);
    // Nor does a Windows tablet get Android advice.
    assert.equal(describeLock(base, { os: "windows", engine: "chromium", touchFirst: true }).tip, "");
  });

  test("HTTPS is mentioned only where it would add keyboard lock: desktop Chromium over plain HTTP", () => {
    const insecure = { ...base, secure: false };
    for (const lockedNow of [true, false]) {
      const s = { ...insecure, locked: lockedNow, level: lockedNow ? "partial" : null };
      for (const os of ["windows", "linux", "chromeos", "mac"]) {
        const d = describeLock(s, { os, engine: "chromium" });
        assert.match(d.detail, /HTTPS/, os);
        assert.match(d.detail, /plain HTTP/, os);
        if (os !== "mac") assert.equal(d.tip, "", "no 'try Chrome' tip: the origin is the problem");
      }
    }
    const never = [
      [insecure, { os: "windows", engine: "gecko" }, "Firefox has no keyboard lock to add"],
      [insecure, { os: "mac", engine: "webkit" }, "nor Safari"],
      [insecure, { os: "linux" }, "an unknown engine"],
      [insecure, { os: "android", engine: "chromium" }, "nor Chrome on Android"],
      [insecure, { os: "ipados", engine: "webkit" }, "nor anything on an iPad"],
      [insecure, { os: "linux", engine: "chromium", touchFirst: true }, "nor a tablet posing as Linux"],
      [base, { os: "windows", engine: "chromium" }, "a secure page"],
      [{ ...insecure, keyboardSupported: true }, { os: "windows", engine: "chromium" }, "keyboard lock is there already"],
      [
        { ...insecure, fullscreenSupported: false, fullscreen: false, level: "play-only", reason: "unsupported" },
        { os: "windows", engine: "chromium" },
        "no fullscreen, so keyboard lock would do nothing",
      ],
    ];
    for (const [s, platform, why] of never) {
      assert.doesNotMatch(describeLock(s, platform).detail, /HTTP/, why);
      assert.doesNotMatch(describeLock({ ...s, locked: false, level: null }, platform).detail, /HTTP/, why);
    }
  });

  test("plain fullscreen on a desktop says one Esc press leaves it", () => {
    const d = describeLock(base, { os: "windows" });
    assert.match(d.detail, /One Esc press leaves fullscreen/);
    assert.match(d.detail, /after a few seconds/);
    assert.match(d.detail, /Alt\+Tab/);
    assert.match(d.tip, /Chrome and Edge/);
  });

  test("the fullscreen keyboardLock option: Esc needs a hold, coverage varies, and no more than that", () => {
    for (const os of ["mac", "windows", "linux"]) {
      const { detail } = describeLock({ ...base, keyboard: "fullscreen" }, { os });
      assert.match(detail, /held Esc/, os);
      assert.match(detail, /varies/, os);
      assert.doesNotMatch(detail, /captured|blocked|stay in the page|Alt\+Tab|Cmd|Ctrl|Spotlight|Super|Windows key/, os);
    }
  });

  test("each reason for not being fullscreen says what happens next", () => {
    const text = (reason) =>
      describeLock({ ...base, level: "play-only", fullscreen: false, reason }, { os: "windows" }).detail;
    assert.match(text("lost"), /after a few seconds/);
    assert.doesNotMatch(text("lost"), /next key/, "not the next key: nothing asks again for 4s");
    assert.match(text("refused"), /next key press or tap/);
    assert.match(text("waiting"), /any key or tap/);
    assert.match(text("unsupported"), /cannot make a page fullscreen/);
    assert.equal(new Set(["lost", "refused", "waiting", "requesting", "unsupported"].map(text)).size, 5);
  });

  test("how to unlock: 'hold Esc' only where Esc is known to reach the page", () => {
    const how = (s, platform = { os: "windows" }) => describeLock(s, platform).how;
    const TAP = /tap Esc, then hold it for 2 seconds/;
    const HOLD = /(?<!then )hold Esc for 2 seconds/;
    // Fullscreen under a granted navigator.keyboard.lock(): Esc reaches the page.
    assert.match(how(strong), HOLD);
    assert.doesNotMatch(how(strong), /tap/);
    assert.match(how({ ...base, keyboard: "api" }, { os: "mac" }), HOLD);
    // Plain fullscreen, or a pending keyboard lock: the first Esc is the browser's.
    for (const keyboard of ["none", "pending"]) {
      assert.match(how({ ...base, keyboard }), TAP, keyboard);
      assert.doesNotMatch(how({ ...base, keyboard }), HOLD, keyboard);
    }
    // The fullscreen keyboardLock option: the detail says leaving takes a held Esc, so the
    // instruction must not say that a tap leaves; a hold may only close fullscreen, though.
    const option = describeLock({ ...base, keyboard: "fullscreen" }, { os: "windows" });
    assert.match(option.detail, /takes a held Esc/);
    assert.match(option.how, /To unlock: hold Esc for 2 seconds, and once more if that only closes fullscreen, or hold the button/);
    assert.doesNotMatch(option.how, /tap Esc/);
    // Once that hold has closed fullscreen, it reads like every other loss.
    assert.match(how({ ...lost, keyboard: "none" }), TAP);
    // Right after a loss the parent may still be holding the Esc that the page never saw.
    assert.match(how(lost), TAP);
    // Not fullscreen for any other reason: Esc reaches the page.
    for (const reason of ["waiting", "requesting", "refused", "unsupported"]) {
      assert.match(how({ ...lost, reason }), HOLD, reason);
      assert.doesNotMatch(how({ ...lost, reason }), /tap/, reason);
    }
  });

  test("Cmd in the way: the instruction starts with letting go of it", () => {
    assert.equal(describeLock({ ...strong, metaInTheWay: true }, { os: "mac" }).how, "Let go of Cmd, then hold Esc for 2 seconds.");
    assert.equal(
      describeLock({ ...lost, metaInTheWay: true }, { os: "mac" }).how,
      "Let go of Cmd, then tap Esc, then hold it for 2 seconds.",
    );
    assert.doesNotMatch(describeLock({ ...strong, metaInTheWay: false }, { os: "mac" }).how, /Cmd/);
  });

  test("how to unlock: the corner button, unless the pointer is locked and cannot reach it", () => {
    const CORNER = /hold the button in the top right corner for 2 seconds/;
    assert.match(describeLock(strong, { os: "windows" }).how, CORNER);
    assert.match(describeLock(lost, { os: "mac" }).how, CORNER);
    const pointerLockedHow = describeLock({ ...strong, pointerLocked: true }, { os: "windows" }).how;
    assert.doesNotMatch(pointerLockedHow, /corner|button/);
    assert.match(pointerLockedHow, /hold Esc for 2 seconds/);
    // On a phone or tablet the button comes first, and Esc is for whoever has a keyboard.
    for (const platform of [{ os: "ipados" }, { os: "android" }, { os: "linux", touchFirst: true }]) {
      const text = describeLock(base, platform).how;
      assert.match(text, CORNER);
      assert.ok(text.indexOf("corner") < text.indexOf("Esc"), JSON.stringify(platform));
      assert.match(text, /With a keyboard: tap Esc, then hold it/);
    }
  });

  test("while unlocked it describes the expected level without claiming a grant", () => {
    const d = describeLock(
      { ...base, locked: false, level: null, fullscreen: false, expected: "strong", keyboardSupported: true },
      { os: "windows" },
    );
    assert.equal(d.level, "strong");
    assert.doesNotMatch(d.detail, /granted/);
    assert.match(d.how, /To unlock: hold Esc for 2 seconds/);
    const plain = describeLock({ ...base, locked: false, level: null, fullscreen: false }, { os: "windows" });
    assert.match(plain.how, /tap Esc, then hold it/, "expected plain fullscreen: say so before locking");
    const none = describeLock(
      { ...base, locked: false, level: null, fullscreen: false, expected: "play-only", fullscreenSupported: false },
      { os: "ios" },
    );
    assert.equal(none.title, "Play only");
    assert.match(none.detail, /cannot make a page fullscreen/);
    assert.match(none.how, /corner/);
    // A page already fullscreen and pointer-locked for some other reason does not change the forecast.
    const odd = describeLock({ ...strong, locked: false, level: null, pointerLocked: true }, { os: "windows" });
    assert.match(odd.how, /corner/);
  });

  test("every status from a real controller produces text", async () => {
    for (const o of [CHROMIUM_WINDOWS, CHROMIUM_MAC, SAFARI_NEW, FIREFOX_OLD, IPHONE]) {
      const env = makeEnv(o);
      env.wire();
      env.lockByClick();
      await flush();
      env.key("a");
      env.pointerDown("mouse");
      await flush();
      env.click(env.corner);
      env.clock.advance(CONFIRM_WAIT_MS);
      env.dropFullscreen?.();
      for (const s of [makeEnv(o).lock.status(), ...env.changes]) {
        for (const os of ["mac", "windows", "linux", "chromeos", "android", "ios", "ipados", "unknown"]) {
          for (const touchFirst of [false, true]) {
            const d = describeLock(s, { os, engine: "chromium", touchFirst });
            assert.ok(d.title && d.detail && d.how, `${os} ${JSON.stringify(s)}`);
            assert.doesNotMatch(`${d.title} ${d.detail} ${d.tip} ${d.how}`, /undefined|null|\[object/);
          }
        }
      }
    }
  });
});
