// Loads the built page (index.html + app.js) into a small fake DOM and drives it with events:
// the wiring between the markup, app.js and lock.js that the unit tests of lock.js cannot see.
// Covers the corner button, the Unlock button, and the live region that says how to unlock.
// No dependencies: the DOM below implements only what app.js uses.
//   npm run web:test

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";

import { build } from "../build.mjs";

const flush = () => new Promise((resolve) => setImmediate(resolve));

// ---------------------------------------------------------------------------
// A DOM just big enough for app.js

/** Errors thrown by listeners: a real browser reports them and carries on, and so do we. */
const listenerErrors = [];

class Target {
  listeners = [];
  addEventListener(type, fn, opts) {
    const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
    if (this.listeners.some((l) => l.type === type && l.fn === fn && l.capture === capture)) return;
    this.listeners.push({ type, fn, capture });
  }
  removeEventListener(type, fn, opts) {
    const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
    this.listeners = this.listeners.filter((l) => !(l.type === type && l.fn === fn && l.capture === capture));
  }
  fire(event, capture) {
    for (const l of [...this.listeners]) {
      if (l.type !== event.type || (capture !== undefined && l.capture !== capture)) continue;
      try {
        l.fn(event);
      } catch (error) {
        listenerErrors.push(error);
      }
    }
  }
}

class Element extends Target {
  parent = null;
  children = [];
  attrs = new Map();
  dataset = {};
  ownText = "";
  focused = 0;
  constructor(tag) {
    super();
    this.tag = tag;
    const classes = () => new Set((this.attrs.get("class") ?? "").split(/\s+/).filter(Boolean));
    this.classList = {
      contains: (name) => classes().has(name),
      toggle: (name, on) => {
        const set = classes();
        if (on ?? !set.has(name)) set.add(name);
        else set.delete(name);
        this.attrs.set("class", [...set].join(" "));
      },
    };
    this.style = { setProperty() {} };
  }
  get id() {
    return this.attrs.get("id") ?? "";
  }
  get hidden() {
    return this.attrs.has("hidden");
  }
  set hidden(on) {
    if (on) this.attrs.set("hidden", "");
    else this.attrs.delete("hidden");
  }
  get className() {
    return this.attrs.get("class") ?? "";
  }
  set className(value) {
    this.attrs.set("class", value);
  }
  get textContent() {
    return this.ownText + this.children.map((c) => c.textContent).join("");
  }
  set textContent(value) {
    this.children = [];
    this.ownText = String(value);
  }
  setAttribute(name, value) {
    this.attrs.set(name, String(value));
  }
  getAttribute(name) {
    return this.attrs.get(name) ?? null;
  }
  append(...nodes) {
    for (const node of nodes) {
      node.parent = this;
      this.children.push(node);
    }
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }
  contains(node) {
    for (let n = node; n; n = n.parent) if (n === this) return true;
    return false;
  }
  /** Selectors app.js uses: [attr] and tag.class. */
  matches(selector) {
    const attr = /^\[([\w-]+)\]$/.exec(selector);
    if (attr) return this.attrs.has(attr[1]);
    const [tag, cls] = selector.split(".");
    return this.tag === tag && (!cls || this.classList.contains(cls));
  }
  closest(selector) {
    for (let n = this; n; n = n.parent) if (n.matches(selector)) return n;
    return null;
  }
  querySelectorAll(selector) {
    const found = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (child.matches(selector)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  focus() {
    this.focused += 1;
    page.document.activeElement = this;
  }
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
  }
  /** Hidden itself, or inside something hidden. */
  get shown() {
    for (let n = this; n; n = n.parent) if (n.hidden) return false;
    return true;
  }
}

const VOID_TAGS = new Set(["meta", "link", "input", "img", "br"]);

/** Parses the well-formed HTML web/build.mjs writes. Not a general parser. */
function parseHtml(html) {
  const root = new Element("#document");
  const stack = [root];
  const token = /<!--[\s\S]*?-->|<!doctype[^>]*>|<\/([\w-]+)\s*>|<([\w-]+)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*\/?>|([^<]+)/gi;
  for (const m of html.matchAll(token)) {
    const top = stack.at(-1);
    if (m[1]) {
      assert.equal(top.tag, m[1].toLowerCase(), `unbalanced </${m[1]}>`);
      stack.pop();
    } else if (m[2]) {
      const el = new Element(m[2].toLowerCase());
      for (const a of m[3].matchAll(/([\w-]+)(?:="([^"]*)")?/g)) {
        el.attrs.set(a[1], a[2] ?? "");
        if (a[1].startsWith("data-")) {
          el.dataset[a[1].slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = a[2] ?? "";
        }
      }
      top.append(el);
      if (!VOID_TAGS.has(el.tag)) stack.push(el);
    } else if (m[4]) {
      // Whitespace matters to :empty, so keep it exactly.
      const text = new Element("#text");
      text.ownText = m[4];
      top.append(text);
    }
  }
  assert.equal(stack.length, 1, "unclosed element");
  return root;
}

/** A value that accepts any use: for Web Audio, which these tests do not care about. */
function blackHole() {
  const hole = new Proxy(function () {}, {
    get: (_, key) => (key === Symbol.toPrimitive ? () => 0 : key === "then" ? undefined : hole),
    set: () => true,
    apply: () => hole,
    construct: () => hole,
  });
  return hole;
}

function makeClock() {
  let t = 1000;
  let nextId = 0;
  const timers = new Map();
  return {
    now: () => t,
    setTimeout(fn, ms = 0) {
      timers.set(++nextId, { at: t + ms, fn });
      return nextId;
    },
    clearTimeout: (id) => void timers.delete(id),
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

/** The page: globals app.js reads, and helpers that deliver input the way a browser does. */
const page = {};

function installPage(html) {
  const clock = makeClock();
  const tree = parseHtml(html);
  const htmlEl = tree.querySelector("html");
  const byId = new Map();
  const index = (node) => {
    if (node.id) byId.set(node.id, node);
    node.children.forEach(index);
  };
  index(tree);

  const document = new Target();
  const window = new Target();
  const calls = [];
  Object.assign(document, {
    documentElement: htmlEl,
    activeElement: null,
    fullscreenElement: null,
    fullscreenEnabled: true,
    pointerLockElement: null,
    visibilityState: "visible",
    hidden: false,
    getElementById: (id) => byId.get(id) ?? null,
    createElement: (tag) => new Element(tag),
    elementFromPoint: () => page.under,
    exitFullscreen() {
      calls.push("exitFullscreen");
      return Promise.resolve().then(() => page.setFullscreen(false));
    },
    exitPointerLock() {
      calls.push("exitPointerLock");
      page.setPointerLock(false);
    },
  });
  htmlEl.requestFullscreen = () => {
    calls.push("requestFullscreen");
    return Promise.resolve().then(() => page.setFullscreen(true));
  };
  htmlEl.requestPointerLock = () => {
    calls.push("requestPointerLock");
    return Promise.resolve().then(() => page.setPointerLock(true));
  };
  const navigator = {
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36",
    maxTouchPoints: 0,
    keyboard: { lock: () => Promise.resolve(), unlock() {} },
  };
  const matchMedia = () => ({ matches: false, addEventListener() {} });
  Object.assign(window, {
    document,
    navigator,
    matchMedia,
    innerWidth: 1280,
    innerHeight: 800,
    isSecureContext: true,
    performance: { now: clock.now },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    sessionStorage: makeStorage(),
    history: {
      state: null,
      pushState(state) {
        this.state = state;
      },
      replaceState(state) {
        this.state = state;
      },
    },
    reportError: (error) => listenerErrors.push(error),
  });

  const globals = {
    window,
    document,
    navigator,
    matchMedia,
    Element,
    localStorage: makeStorage(),
    sessionStorage: window.sessionStorage,
    performance: window.performance,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    AudioContext: blackHole(),
  };
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }

  Object.assign(page, {
    clock,
    calls,
    document,
    window,
    html: htmlEl,
    $: (id) => byId.get(id),
    under: null,
    setFullscreen(on) {
      document.fullscreenElement = on ? htmlEl : null;
      document.fire({ type: "fullscreenchange" });
    },
    setPointerLock(on) {
      document.pointerLockElement = on ? htmlEl : null;
      document.fire({ type: "pointerlockchange" });
    },
    /** Capture on the window, the target's own listeners, then bubbling to the window. */
    send(type, target, props = {}) {
      const event = {
        type,
        target,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        ...props,
      };
      window.fire(event, true);
      if (target !== window) target.fire(event);
      if (props.bubbles !== false) window.fire(event, false);
      return event;
    },
    key(key, props = {}) {
      page.send("keydown", window, { key, code: key, ...props });
    },
    keyUp(key) {
      page.send("keyup", window, { key, code: key });
    },
    press(target, props = {}) {
      return page.send("pointerdown", target, { pointerId: 1, pointerType: "touch", button: 0, clientX: 9, clientY: 9, ...props });
    },
    lift(target, props = {}) {
      return page.send("pointerup", target, { pointerId: 1, pointerType: "touch", button: 0, ...props });
    },
    click(target, props = {}) {
      return page.send("click", target, props);
    },
  });
}

// ---------------------------------------------------------------------------

let tmp;
let html;
let appSource;

const text = (id) => page.$(id).textContent.replace(/\s+/g, " ").trim();
const locked = () => page.html.classList.contains("baby-locked");

async function lockByClick(pointerType = "mouse") {
  page.click(page.$("lock-button"), { pointerType });
  await flush();
  assert.equal(locked(), true, "setup: locked");
}

/** Leaves the page unlocked for the next test, whatever the last one did. */
async function unlockByEsc() {
  page.key("Escape");
  page.clock.advance(2000);
  page.keyUp("Escape");
  await flush();
  assert.equal(locked(), false, "cleanup: unlocked");
  page.clock.advance(10_000);
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "babysmash-app-test-"));
  const result = build({ outDir: path.join(tmp, "out") });
  html = fs.readFileSync(path.join(result.outDir, "index.html"), "utf8");
  const appPath = path.join(result.outDir, result.assetsPath, "app.js");
  appSource = fs.readFileSync(appPath, "utf8");
  installPage(html);
  await import(pathToFileURL(appPath).href);
  await flush();
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("markup that app.js and assistive technology rely on", () => {
  test("every element app.js looks up is in index.html, and the page started without errors", () => {
    const ids = [...appSource.matchAll(/\$\("([\w-]+)"\)/g)].map((m) => m[1]);
    assert.ok(ids.length > 20);
    for (const id of ids) assert.ok(page.$(id), `#${id} missing from index.html`);
    assert.deepEqual(listenerErrors, []);
  });

  test("the corner and Unlock buttons are real buttons with names that say what they do", () => {
    const corner = page.$("unlock-corner");
    const confirm = page.$("unlock-confirm");
    for (const button of [corner, confirm]) {
      assert.equal(button.tag, "button");
      assert.equal(button.getAttribute("type"), "button");
      // Presses on them must not spawn bursts or count as play.
      assert.ok(button.attrs.has("data-controls"));
      // Not reachable by Tab: a mashed Tab and Enter must not find them.
      assert.equal(button.getAttribute("tabindex"), "-1");
      assert.ok(button.attrs.has("hidden"), "hidden until locked");
    }
    const name = corner.getAttribute("aria-label");
    assert.match(name, /^Unlock/);
    assert.match(name, /hold for 2 seconds/);
    assert.match(name, /press once and then press the Unlock button/);
    assert.match(confirm.getAttribute("aria-label"), /^Unlock/);
    assert.match(confirm.textContent, /Unlock/);
  });

  test("the live region is always in the page, empty, and not inside anything hidden", () => {
    const how = page.$("lock-how");
    assert.equal(how.getAttribute("role"), "status");
    assert.match(html, /<p class="lock-how" id="lock-how" role="status"><\/p>/, "no whitespace inside, for :empty");
    for (let n = how; n; n = n.parent) {
      assert.equal(n.attrs.has("hidden"), false, `<${n.tag}> around the live region is hidden`);
      assert.equal(n.attrs.has("aria-hidden"), false);
      // The header is dimmed and the controls are hidden while locked; it must be in neither.
      assert.notEqual(n.id, "brand");
      assert.notEqual(n.id, "controls");
    }
  });
});

describe("unlocked", () => {
  test("no unlock buttons, an empty live region, and the forecast says how unlocking will work", () => {
    assert.equal(locked(), false);
    assert.equal(page.$("unlock-corner").shown, false);
    assert.equal(page.$("unlock-confirm").shown, false);
    assert.equal(page.$("lock-how").textContent, "");
    assert.equal(page.$("lock-facts").shown, false);
    assert.match(text("lock-expect"), /Expected in this browser: Strong lock\./);
    assert.match(text("lock-expect"), /To unlock: hold Esc for 2 seconds, or hold the button in the top right corner/);
  });
});

describe("About", () => {
  test("shows where it runs, and copies everything as text", async () => {
    let copied = "";
    page.window.navigator.clipboard = { writeText: async (value) => void (copied = value) };
    page.click(page.$("about-button"));
    assert.equal(page.$("about-dialog").open, true);
    assert.equal(page.$("about-system").textContent, "Windows");
    assert.equal(page.$("about-browser").textContent, "Chrome 146 (Chromium)");

    page.click(page.$("about-copy"));
    await flush();
    assert.match(copied, /^BabySmash Version \d+\.\d+\.\d+\S* \(web\)\nCopyright \(C\) \d{4} \S.*\n\nBuild:\n {2}Build: [0-9a-f]{12}\n/);
    assert.match(copied, /\n {2}TypeScript: \d+\.\d+/);
    assert.match(copied, /\n {2}System: Windows\n {2}Browser: Chrome 146 \(Chromium\)$/);
    assert.equal(page.$("about-copy").textContent, "Copied!");
    page.clock.advance(1500);
    assert.equal(page.$("about-copy").textContent, "Copy details");
    page.$("about-dialog").close();
  });
});

describe("locked: the live region and the corner button", () => {
  test("locking with a mouse on a device with no touch screen still shows the corner button", async () => {
    await lockByClick("mouse");
    assert.equal(page.$("unlock-corner").shown, true);
    assert.equal(page.$("unlock-confirm").shown, false);
    assert.equal(page.$("controls").classList.contains("hidden"), true);
    assert.equal(text("lock-level"), "Strong lock");
    assert.equal(page.$("lock-facts").shown, true);
  });

  test("the bottom-left lock instructions fade after five seconds but remain accessible", () => {
    const info = page.$("lock-info");
    assert.equal(info.classList.contains("dismissed"), false);
    page.clock.advance(4999);
    assert.equal(info.classList.contains("dismissed"), false);
    page.clock.advance(1);
    assert.equal(info.classList.contains("dismissed"), true);
    assert.equal(info.hidden, false);
    assert.equal(page.$("lock-how").getAttribute("role"), "status");
  });

  test("the live region says how to unlock, and key mashing does not rewrite it", () => {
    const how = page.$("lock-how");
    assert.equal(how.shown, true);
    assert.equal(how.textContent, "Baby Lock is on. To unlock: hold Esc for 2 seconds, or hold the button in the top right corner for 2 seconds.");
    let writes = 0;
    let value = how.ownText;
    Object.defineProperty(how, "ownText", {
      configurable: true,
      get: () => value,
      set(next) {
        writes += 1;
        value = next;
      },
    });
    for (const key of ["a", "b", "F5", " "]) {
      page.key(key);
      page.keyUp(key);
    }
    page.press(page.$("playfield"), { pointerType: "touch" });
    page.lift(page.$("playfield"), { pointerType: "touch" });
    // A short Esc tap starts and ends a hold: two status changes, the same instructions.
    page.key("Escape");
    assert.equal(text("status"), "Keep holding Esc…");
    page.keyUp("Escape");
    assert.equal(writes, 0, "an unchanged announcement must not be written again");
    delete how.ownText;
    how.ownText = value;
    assert.match(text("status"), /^Baby Lock on$/);
  });

  test("on Windows the Meta key is not in the way: app.js hands the platform's rule to the lock", () => {
    page.key("Escape", { metaKey: true });
    assert.equal(text("status"), "Keep holding Esc…");
    page.keyUp("Escape");
    assert.doesNotMatch(text("lock-how"), /Cmd/);
  });

  test("after fullscreen is lost it says to tap Esc, then hold it", async () => {
    page.setFullscreen(false);
    assert.equal(locked(), true);
    assert.equal(text("lock-level"), "Play only");
    assert.match(text("lock-how"), /To unlock: tap Esc, then hold it for 2 seconds, or hold the button in the top right corner/);
    assert.match(text("lock-detail"), /after a few seconds/);
    // Keys in the next 4s do not bring fullscreen back.
    const asked = page.calls.filter((c) => c === "requestFullscreen").length;
    page.key("a");
    assert.equal(page.calls.filter((c) => c === "requestFullscreen").length, asked);
    page.clock.advance(4000);
    page.key("a");
    await flush();
    assert.equal(page.calls.filter((c) => c === "requestFullscreen").length, asked + 1);
    assert.match(text("lock-how"), /To unlock: hold Esc for 2 seconds/);
  });

  test("holding the corner shows progress; sliding off it (pointerleave) cancels", () => {
    const corner = page.$("unlock-corner");
    const event = page.press(corner, { pointerId: 4 });
    assert.equal(event.defaultPrevented, true);
    assert.equal(text("status"), "Keep holding…");
    assert.equal(page.$("unlock-bar").shown, true);
    page.clock.advance(1500);
    page.send("pointerleave", corner, { pointerId: 4, pointerType: "touch", bubbles: false });
    assert.equal(text("status"), "Baby Lock on");
    assert.equal(page.$("unlock-bar").shown, false);
    page.clock.advance(2000);
    assert.equal(locked(), true);
  });

  test("sliding off with no pointerleave (touch capture) cancels as soon as the finger is elsewhere", () => {
    const corner = page.$("unlock-corner");
    page.press(corner, { pointerId: 4 });
    page.under = corner;
    page.send("pointermove", page.window, { pointerId: 4, pointerType: "touch", clientX: 10, clientY: 10 });
    assert.equal(text("status"), "Keep holding…");
    page.under = page.$("playfield");
    page.send("pointermove", page.window, { pointerId: 4, pointerType: "touch", clientX: 400, clientY: 400 });
    assert.equal(text("status"), "Baby Lock on");
    page.clock.advance(2000);
    assert.equal(locked(), true);
  });

  test("a finger lifted anywhere cancels, even when the button never hears of it", () => {
    page.press(page.$("unlock-corner"), { pointerId: 4 });
    page.clock.advance(1900);
    page.lift(page.$("playfield"), { pointerId: 4 });
    assert.equal(text("status"), "Baby Lock on");
    page.clock.advance(2000);
    assert.equal(locked(), true);
  });

  test("a press on the corner spawns no burst and asks the browser for nothing", () => {
    const bursts = page.$("playfield").children.length;
    const calls = page.calls.length;
    page.press(page.$("unlock-corner"), { pointerId: 1, pointerType: "mouse" });
    page.lift(page.$("unlock-corner"), { pointerId: 1, pointerType: "mouse" });
    assert.equal(page.$("playfield").children.length, bursts);
    assert.equal(page.calls.length, calls);
  });

  test("corner, then the Unlock button: announced, focused, taken away by a key, and it unlocks", async () => {
    const corner = page.$("unlock-corner");
    const confirm = page.$("unlock-confirm");
    page.click(corner);
    assert.equal(confirm.shown, false);
    assert.equal(text("lock-how"), "The Unlock button is coming up…");
    page.clock.advance(2400);
    assert.equal(confirm.shown, false, "not after a second or two: slow tapping must not reach it");
    page.clock.advance(100);
    assert.equal(confirm.shown, true);
    assert.equal(page.document.activeElement, confirm);
    assert.equal(text("lock-how"), "Press the Unlock button to unlock.");

    page.key("a"); // the baby
    assert.equal(confirm.shown, false);
    assert.match(text("lock-how"), /^Baby Lock is on\. To unlock:/);
    page.click(confirm);
    assert.equal(locked(), true);

    page.click(corner);
    page.clock.advance(2500);
    page.press(confirm, { pointerId: 2 });
    page.lift(confirm, { pointerId: 2 });
    page.click(confirm);
    await flush();
    assert.equal(locked(), false);
    assert.equal(corner.shown, false);
    assert.equal(confirm.shown, false);
    assert.equal(page.$("controls").classList.contains("hidden"), false);
    assert.equal(text("lock-how"), "Unlocked. Parent controls are back.");
    page.clock.advance(4000);
    assert.equal(page.$("lock-how").textContent, "", "empty again, so the next lock is announced afresh");
  });

  test("holding the corner for 2 seconds unlocks, with fingers tapping elsewhere", async () => {
    await lockByClick("touch");
    page.press(page.$("unlock-corner"), { pointerId: 4 });
    for (let i = 0; i < 19; i++) {
      page.clock.advance(100);
      page.press(page.$("playfield"), { pointerId: 5 });
      page.lift(page.$("playfield"), { pointerId: 5 });
    }
    assert.equal(locked(), true);
    page.clock.advance(100);
    await flush();
    assert.equal(locked(), false);
    page.clock.advance(10_000);
  });

  test("a locked pointer hides the corner button and drops it from the instructions", async () => {
    // Keys were pressed on this page in the tests above, so a keyboard is known to exist
    // (the mouse-only case, where the pointer stays free, is in lock.test.mjs).
    await lockByClick("mouse");
    assert.equal(page.document.pointerLockElement === null, true, "the Baby Lock click itself leaves the pointer free");
    assert.equal(page.$("unlock-corner").shown, true);
    page.press(page.$("playfield"), { pointerId: 1, pointerType: "mouse" });
    await flush();
    assert.equal(page.document.pointerLockElement !== null, true, "the next click locks the pointer");
    assert.equal(page.$("unlock-corner").shown, false);
    assert.equal(text("lock-how"), "Baby Lock is on. To unlock: hold Esc for 2 seconds.");

    page.setPointerLock(false);
    assert.equal(page.$("unlock-corner").shown, true);
    assert.match(text("lock-how"), /corner/);
    await unlockByEsc();
  });

  test("no listener threw along the way", () => {
    assert.deepEqual(listenerErrors, []);
  });
});
