// The installable, offline app: the service worker web/build.mjs writes (run here against a
// fake ServiceWorkerGlobalScope), its version, the manifest and icons, the dev server's
// service worker switch, and the Install button logic in web/pwa.js.
//   npm run web:test

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import vm from "node:vm";

import { build, REPO_ROOT, serviceWorkerVersion } from "../build.mjs";
import { isInstalled, registerServiceWorker, safariInstallSteps, setupInstall } from "../pwa.js";
import { createStaticServer, DEV_SW_STUB } from "../serve.mjs";

const ORIGIN = "https://babysmash.test";

let tmp;
let result;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "babysmash-pwa-test-"));
  result = build({ outDir: path.join(tmp, "out") });
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const readOut = (rel) => fs.readFileSync(path.join(result.outDir, rel));

/** Every file under dir, as posix paths relative to it. */
function listFiles(dir, prefix = "") {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(path.join(dir, entry.name), rel));
    else out.push(rel);
  }
  return out;
}

// ---------------------------------------------------------------------------
// A fake service worker global scope

class FakeResponse {
  constructor(url, { status = 200, body = "" } = {}) {
    this.url = url;
    this.status = status;
    this.ok = status >= 200 && status < 300;
    this.body = body;
  }
}

/** CacheStorage: cache name -> Map(url -> response). */
function makeCaches(initial = {}, { failPutAfter = Infinity } = {}) {
  const store = new Map(Object.entries(initial).map(([name, entries]) => [name, new Map(entries)]));
  let puts = 0;
  const cacheFor = (entries) => ({
    put: async (url, response) => {
      if (++puts > failPutAfter) throw new DOMException("quota", "QuotaExceededError");
      entries.set(String(url), response);
    },
    match: async (url) => entries.get(String(url)),
  });
  return {
    store,
    has: async (name) => store.has(name),
    keys: async () => [...store.keys()],
    delete: async (name) => store.delete(name),
    open: async (name) => {
      if (!store.has(name)) store.set(name, new Map());
      return cacheFor(store.get(name));
    },
  };
}

/**
 * Loads a built sw.js. server maps an absolute URL to a response, or to an Error to fail
 * the request; anything else is a 404.
 */
function loadWorker(source, { caches = makeCaches(), server = new Map() } = {}) {
  const listeners = {};
  const fetches = [];
  const calls = [];
  const self = {
    location: new URL(`${ORIGIN}/sw.js`),
    registration: { scope: `${ORIGIN}/` },
    clients: { claim: async () => void calls.push("clients.claim") },
    skipWaiting: async () => void calls.push("skipWaiting"),
    addEventListener: (type, fn) => (listeners[type] ??= []).push(fn),
  };
  const fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    fetches.push({ url, init });
    const answer = server.get(url);
    if (answer instanceof Error) throw answer;
    return answer ?? new FakeResponse(url, { status: 404 });
  };
  vm.runInNewContext(source, { self, caches, fetch, URL, console });

  const lifecycle = async (type) => {
    let waited = Promise.resolve();
    const event = { waitUntil: (p) => void (waited = p) };
    for (const fn of listeners[type] ?? []) fn(event);
    return waited;
  };
  return {
    caches,
    fetches,
    calls,
    install: () => lifecycle("install"),
    activate: () => lifecycle("activate"),
    /** Dispatches a fetch event; resolves to the response, or "network" if not handled. */
    async request(url, { method = "GET", mode = "cors" } = {}) {
      let responded = null;
      const event = { request: { url, method, mode }, respondWith: (p) => void (responded = p) };
      for (const fn of listeners.fetch ?? []) fn(event);
      return responded === null ? "network" : await responded;
    },
  };
}

/** A server that answers every file of the build. */
function serverFor(files) {
  return new Map(files.map((f) => [`${ORIGIN}/${f}`, new FakeResponse(`${ORIGIN}/${f}`, { body: f })]));
}

/** The precache list written into a built sw.js. */
function precacheList(source) {
  const m = /const FILES = (\[[^\n]*\]);/.exec(source);
  assert.ok(m, "FILES not found in sw.js");
  return JSON.parse(m[1]);
}

function versionOf(source) {
  return /const VERSION = "([0-9a-f]+)";/.exec(source)?.[1];
}

// ---------------------------------------------------------------------------

describe("service worker: build output", () => {
  let source;
  before(() => {
    source = readOut("sw.js").toString("utf8");
  });

  test("precaches every shipped file, nothing missing and nothing extra", () => {
    const onDisk = listFiles(result.outDir).filter((f) => f !== "sw.js").sort();
    const listed = precacheList(source);
    assert.deepEqual([...listed].sort(), onDisk);
    assert.deepEqual([...result.files].filter((f) => f !== "sw.js").sort(), onDisk);
    for (const must of ["index.html", "manifest.webmanifest", "icons/icon-512.png"]) {
      assert.ok(listed.includes(must), `${must} not precached`);
    }
    assert.ok(listed.some((f) => f.startsWith(`${result.assetsPath}/lib/`)), "shared lib not precached");
  });

  test("the template slots are filled in and the version is the build's", () => {
    assert.doesNotMatch(source, /__SW_[A-Z]+__/);
    assert.equal(versionOf(source), result.version);
    assert.match(result.version, /^[0-9a-f]{16}$/);
  });

  test("the version is a hash over every shipped file and the template", () => {
    const shipped = new Map(
      listFiles(result.outDir)
        .filter((f) => f !== "sw.js")
        .map((f) => [f, readOut(f)]),
    );
    const template = fs.readFileSync(path.join(REPO_ROOT, "web/sw.js"));
    assert.equal(serviceWorkerVersion(shipped, template), result.version);
    for (const f of shipped.keys()) {
      const changed = new Map(shipped);
      changed.set(f, Buffer.concat([shipped.get(f), Buffer.from(" ")]));
      assert.notEqual(serviceWorkerVersion(changed, template), result.version, `${f} change kept the version`);
    }
    assert.notEqual(serviceWorkerVersion(shipped, Buffer.concat([template, Buffer.from(" ")])), result.version);
  });

  test("never skips waiting or claims open pages", () => {
    const code = source.replace(/\/\/.*$/gm, "");
    assert.doesNotMatch(code, /skipWaiting|clients\.claim/);
  });
});

describe("service worker: install", () => {
  let source;
  let files;
  before(() => {
    source = readOut("sw.js").toString("utf8");
    files = precacheList(source);
  });

  test("caches every file under babysmash-<version>, bypassing the HTTP cache", async () => {
    const sw = loadWorker(source, { server: serverFor(files) });
    await sw.install();
    const cache = sw.caches.store.get(`babysmash-${result.version}`);
    assert.ok(cache, "versioned cache missing");
    assert.deepEqual([...cache.keys()].sort(), files.map((f) => `${ORIGIN}/${f}`).sort());
    assert.equal(sw.fetches.length, files.length);
    for (const { init } of sw.fetches) assert.equal(init?.cache, "reload");
    assert.deepEqual(sw.calls, []);
  });

  for (const [name, failure] of [
    ["a 404", new FakeResponse("x", { status: 404 })],
    ["a 500", new FakeResponse("x", { status: 500 })],
    ["a network error", new Error("offline")],
  ]) {
    test(`fails on ${name} for any one file, and the old version stays`, async () => {
      const old = new Map([[`${ORIGIN}/index.html`, new FakeResponse("old index")]]);
      const caches = makeCaches({ "babysmash-0000000000000000": old, "someone-else": [] });
      const server = serverFor(files);
      const victim = `${ORIGIN}/${files.find((f) => f.endsWith(".woff2"))}`;
      server.set(victim, failure);
      const sw = loadWorker(source, { caches, server });
      await assert.rejects(sw.install());
      assert.deepEqual([...caches.store.keys()].sort(), ["babysmash-0000000000000000", "someone-else"]);
      assert.deepEqual(caches.store.get("babysmash-0000000000000000"), old, "old cache untouched");
    });
  }

  test("a failure while storing (quota) removes the half-filled cache, and the old version stays", async () => {
    const caches = makeCaches({ "babysmash-0000000000000000": [] }, { failPutAfter: 3 });
    const sw = loadWorker(source, { caches, server: serverFor(files) });
    await assert.rejects(sw.install());
    assert.deepEqual([...caches.store.keys()], ["babysmash-0000000000000000"]);
  });
});

describe("service worker: activate", () => {
  test("deletes older BabySmash caches only", async () => {
    const source = readOut("sw.js").toString("utf8");
    const current = `babysmash-${result.version}`;
    const caches = makeCaches({
      "babysmash-0000000000000000": [],
      "babysmash-1111111111111111": [],
      [current]: [],
      "other-app-v1": [],
      "BabySmash-capitalised": [],
    });
    const sw = loadWorker(source, { caches });
    await sw.activate();
    assert.deepEqual([...caches.store.keys()].sort(), ["BabySmash-capitalised", current, "other-app-v1"].sort());
    assert.deepEqual(sw.calls, []);
  });
});

describe("service worker: fetch", () => {
  let source;
  let files;
  let sw;
  const asset = () => files.find((f) => f.endsWith("/app.js"));

  before(async () => {
    source = readOut("sw.js").toString("utf8");
    files = precacheList(source);
    sw = loadWorker(source, { server: serverFor(files) });
    await sw.install();
    sw.fetches.length = 0;
  });

  test("navigations to / and /index.html get the cached index", async () => {
    for (const url of [`${ORIGIN}/`, `${ORIGIN}/index.html`, `${ORIGIN}/?source=homescreen`]) {
      const response = await sw.request(url, { mode: "navigate" });
      assert.equal(response.body, "index.html", url);
    }
    assert.equal(sw.fetches.length, 0, "served from cache, not the network");
  });

  test("shipped files come from the cache first", async () => {
    for (const f of [asset(), "manifest.webmanifest", "icons/icon-192.png", "index.html"]) {
      assert.equal((await sw.request(`${ORIGIN}/${f}`)).body, f);
    }
    assert.equal(sw.fetches.length, 0);
  });

  test("unknown paths, other origins and other methods go to the network untouched", async () => {
    assert.equal(await sw.request(`${ORIGIN}/nope.js`), "network");
    assert.equal(await sw.request(`${ORIGIN}/some/route`, { mode: "navigate" }), "network");
    assert.equal(await sw.request(`${ORIGIN}/assets/0123456789ab/app.js`), "network");
    assert.equal(await sw.request(`${ORIGIN}/${asset()}?v=2`), "network");
    assert.equal(await sw.request(`${ORIGIN}/sw.js`), "network");
    assert.equal(await sw.request(`https://evil.test/${asset()}`), "network");
    assert.equal(await sw.request(`http://babysmash.test/${asset()}`), "network");
    assert.equal(await sw.request(`${ORIGIN}/${asset()}`, { method: "POST" }), "network");
    assert.equal(await sw.request(`${ORIGIN}/`, { method: "HEAD", mode: "navigate" }), "network");
    // "/" outside a navigation is not the index (only navigations are mapped).
    assert.equal(await sw.request(`${ORIGIN}/`), "network");
  });

  test("/healthz is never answered from a cache, even if it were shipped", async () => {
    const withHealth = source.replace(/const FILES = \[/, 'const FILES = ["healthz",');
    const server = serverFor([...files, "healthz"]);
    const worker = loadWorker(withHealth, { server });
    await worker.install();
    assert.equal(await worker.request(`${ORIGIN}/healthz`), "network");
    assert.equal(await worker.request(`${ORIGIN}/healthz`, { mode: "navigate" }), "network");
  });

  test("reads only its own version's cache, and falls back to the network", async () => {
    const own = `babysmash-${result.version}`;
    const f = asset();
    const url = `${ORIGIN}/${f}`;
    const caches = makeCaches({
      "babysmash-0000000000000000": [[url, new FakeResponse(url, { body: "stale" })]],
      [own]: [],
    });
    const server = new Map([[url, new FakeResponse(url, { body: "fresh" })]]);
    const worker = loadWorker(source, { caches, server });
    assert.equal((await worker.request(url)).body, "fresh");
  });
});

// ---------------------------------------------------------------------------

/** A copy of the build inputs, so tests can change them. */
function copyInputs(dest) {
  const copy = (rel, filter) =>
    fs.cpSync(path.join(REPO_ROOT, rel), path.join(dest, rel), { recursive: true, filter });
  copy("package.json");
  copy("src/lib");
  copy("src/app.css");
  copy("static/favicon.png");
  copy("src-tauri/tauri.conf.json");
  copy("web", (src) => !src.startsWith(path.join(REPO_ROOT, "web", "test")));
}

describe("build: inputs that change the version", () => {
  let root;
  let base;
  const rebuild = (name) => build({ root, outDir: path.join(tmp, `v-${name}`) });

  before(() => {
    root = path.join(tmp, "inputs");
    copyInputs(root);
    base = rebuild("base");
  });

  test("the same inputs give the same version", () => {
    assert.equal(base.version, result.version);
    assert.equal(rebuild("again").version, base.version);
  });

  for (const [name, file, change] of [
    ["index.html", "web/index.html", (b) => Buffer.concat([b, Buffer.from("\n")])],
    ["the manifest", "web/manifest.webmanifest", (b) => Buffer.from(b.toString().replace("BabySmash", "BabySmash!"))],
    ["an icon", "web/icons/icon-192.png", (b) => Buffer.concat([b, Buffer.from([0])])],
    ["a page script", "web/app.js", (b) => Buffer.concat([b, Buffer.from("\n")])],
    ["a shared module", "src/lib/smash.ts", (b) => Buffer.concat([b, Buffer.from("\nexport const x = 1;\n")])],
    ["sw.js", "web/sw.js", (b) => Buffer.concat([b, Buffer.from("\n")])],
    ["the package version", "package.json", (b) => Buffer.from(b.toString().replace(/"version": "[^"]+"/, '"version": "9.9.9"'))],
  ]) {
    test(`changing ${name} changes the version`, () => {
      const abs = path.join(root, file);
      const original = fs.readFileSync(abs);
      try {
        fs.writeFileSync(abs, change(original));
        const next = rebuild(name.replace(/\W/g, "-"));
        assert.notEqual(next.version, base.version);
      } finally {
        fs.writeFileSync(abs, original);
      }
    });
  }

  test("a stray file in web/fonts or web/icons is not published", () => {
    const strays = ["web/fonts/notes.md", "web/fonts/source.ttf", "web/icons/draft.svg", "web/icons/README"];
    try {
      for (const f of strays) fs.writeFileSync(path.join(root, f), "stray");
      const out = rebuild("strays");
      assert.equal(out.version, base.version);
      assert.deepEqual(out.files, base.files.map((f) => f.replace(base.assetsPath, out.assetsPath)));
      for (const f of out.files) assert.doesNotMatch(f, /notes\.md|source\.ttf|draft\.svg|README/);
    } finally {
      for (const f of strays) fs.rmSync(path.join(root, f), { force: true });
    }
  });

  test("an invalid manifest fails the build", () => {
    const abs = path.join(root, "web/manifest.webmanifest");
    const original = fs.readFileSync(abs);
    try {
      fs.writeFileSync(abs, "{ not json");
      assert.throws(() => rebuild("bad-manifest"));
    } finally {
      fs.writeFileSync(abs, original);
    }
  });
});

// ---------------------------------------------------------------------------

/** Width, height and PNG colour type (2 = RGB, 6 = RGBA). */
function pngInfo(buf) {
  assert.deepEqual([...buf.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], "not a PNG");
  assert.equal(buf.subarray(12, 16).toString("latin1"), "IHDR");
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), colorType: buf[25] };
}

describe("manifest and icons", () => {
  let manifest;
  let html;
  before(() => {
    manifest = JSON.parse(readOut("manifest.webmanifest").toString("utf8"));
    html = readOut("index.html").toString("utf8");
  });

  test("identity, scope and display", () => {
    assert.equal(manifest.id, "/");
    assert.equal(manifest.start_url, "/");
    assert.equal(manifest.scope, "/");
    assert.equal(manifest.name, "BabySmash");
    assert.equal(manifest.short_name, "BabySmash");
    assert.equal(manifest.display, "fullscreen");
    assert.deepEqual(manifest.display_override, ["fullscreen", "standalone"]);
  });

  test("colours come from src/app.css", () => {
    const css = fs.readFileSync(path.join(REPO_ROOT, "src/app.css"), "utf8").toLowerCase();
    for (const key of ["theme_color", "background_color"]) {
      assert.match(manifest[key], /^#[0-9a-f]{6}$/);
      assert.ok(css.includes(manifest[key]), `${key} ${manifest[key]} not in app.css`);
    }
    assert.equal(manifest.background_color, /--surface:\s*(#[0-9a-f]{6})/.exec(css)?.[1]);
  });

  test("every icon is shipped, a PNG of its declared size", () => {
    assert.ok(manifest.icons.length >= 3);
    for (const icon of manifest.icons) {
      assert.equal(icon.type, "image/png");
      const rel = icon.src.replace(/^\//, "");
      assert.ok(result.files.includes(rel), `${icon.src} not shipped`);
      const { width, height } = pngInfo(readOut(rel));
      assert.equal(`${width}x${height}`, icon.sizes, icon.src);
    }
  });

  test("192 and 512 for any purpose, and an opaque maskable 512", () => {
    const find = (size, purpose) =>
      manifest.icons.find((i) => i.sizes === size && (i.purpose ?? "any").split(" ").includes(purpose));
    assert.ok(find("192x192", "any"));
    assert.ok(find("512x512", "any"));
    const maskable = find("512x512", "maskable");
    assert.ok(maskable);
    assert.equal(pngInfo(readOut(maskable.src.slice(1))).colorType, 2, "maskable icon has an alpha channel");
  });

  test("index.html links the manifest, an opaque 180px apple-touch-icon and the theme colour", () => {
    assert.match(html, /<link rel="manifest" href="manifest\.webmanifest" \/>/);
    const touch = /<link rel="apple-touch-icon" href="([^"]+)"/.exec(html)?.[1];
    assert.ok(touch);
    const info = pngInfo(readOut(touch));
    assert.deepEqual([info.width, info.height, info.colorType], [180, 180, 2]);
    assert.equal(/<meta name="theme-color" content="([^"]+)"/.exec(html)?.[1], manifest.theme_color);
  });
});

// ---------------------------------------------------------------------------

describe("dev server", () => {
  const get = (server, urlPath) =>
    new Promise((resolve, reject) => {
      server.listen(0, "127.0.0.1", () => {
        http
          .get(`http://127.0.0.1:${server.address().port}${urlPath}`, (res) => {
            let body = "";
            res.on("data", (c) => (body += c));
            res.on("end", () => server.close(() => resolve({ res, body })));
          })
          .on("error", reject);
      });
    });

  test("serves the development stub for /sw.js unless asked for the real one", async () => {
    const stub = await get(createStaticServer(result.outDir, { serviceWorker: false }), "/sw.js");
    assert.equal(stub.res.statusCode, 200);
    assert.match(stub.res.headers["content-type"], /^text\/javascript/);
    assert.equal(stub.body, DEV_SW_STUB);
    assert.match(stub.body, /unregister\(\)/);

    const real = await get(createStaticServer(result.outDir, { serviceWorker: true }), "/sw.js");
    assert.equal(real.body, readOut("sw.js").toString("utf8"));
    const index = await get(createStaticServer(result.outDir, { serviceWorker: false }), "/");
    assert.equal(index.res.statusCode, 200);
  });

  test("the stub deletes BabySmash caches only, then unregisters", async () => {
    const caches = makeCaches({ "babysmash-1": [], "babysmash-2": [], other: [] });
    const listeners = {};
    let unregistered = false;
    const self = {
      addEventListener: (type, fn) => (listeners[type] = fn),
      skipWaiting: () => {},
      registration: { unregister: async () => void (unregistered = true) },
    };
    vm.runInNewContext(DEV_SW_STUB, { self, caches });
    let waited;
    listeners.activate({ waitUntil: (p) => void (waited = p) });
    await waited;
    assert.deepEqual([...caches.store.keys()], ["other"]);
    assert.ok(unregistered);
  });
});

// ---------------------------------------------------------------------------

class FakeTarget {
  listeners = [];
  addEventListener(type, fn, opts) {
    this.listeners.push({ type, fn, once: Boolean(opts?.once) });
  }
  dispatch(type, event = {}) {
    for (const l of [...this.listeners]) {
      if (l.type !== type) continue;
      if (l.once) this.listeners = this.listeners.filter((x) => x !== l);
      l.fn(event);
    }
  }
}

function fakeWindow({ secure = true, serviceWorker, modes = [], standalone, readyState = "loading" } = {}) {
  const win = new FakeTarget();
  Object.assign(win, {
    isSecureContext: secure,
    document: { readyState },
    navigator: { serviceWorker, standalone },
    matchMedia: (q) => ({ matches: modes.some((m) => q === `(display-mode: ${m})`) }),
  });
  return win;
}

describe("pwa.js: registering the service worker", () => {
  const container = (impl) => {
    const calls = [];
    return { calls, register: (...args) => (calls.push(args), impl ? impl() : Promise.resolve()) };
  };

  test("registers sw.js at the root scope, only after load", () => {
    const sw = container();
    const win = fakeWindow({ serviceWorker: sw });
    registerServiceWorker(win);
    assert.equal(sw.calls.length, 0, "not before load");
    win.dispatch("load");
    assert.deepEqual(sw.calls, [["sw.js", { scope: "./", updateViaCache: "none" }]]);
    win.dispatch("load");
    assert.equal(sw.calls.length, 1);
  });

  test("registers straight away when the page has already loaded", () => {
    const sw = container();
    registerServiceWorker(fakeWindow({ serviceWorker: sw, readyState: "complete" }));
    assert.equal(sw.calls.length, 1);
  });

  test("does nothing on an insecure origin or without service workers", () => {
    const sw = container();
    const win = fakeWindow({ secure: false, serviceWorker: sw });
    registerServiceWorker(win);
    win.dispatch("load");
    assert.equal(sw.calls.length, 0);
    assert.doesNotThrow(() => registerServiceWorker(fakeWindow({})));
    assert.doesNotThrow(() => registerServiceWorker(undefined));
  });

  test("a failing registration is quiet", async () => {
    const rejects = container(() => Promise.reject(new DOMException("insecure", "SecurityError")));
    registerServiceWorker(fakeWindow({ serviceWorker: rejects, readyState: "complete" }));
    const throws = container(() => {
      throw new TypeError("nope");
    });
    assert.doesNotThrow(() =>
      registerServiceWorker(fakeWindow({ serviceWorker: throws, readyState: "complete" })),
    );
    // An unhandled rejection would fail this test run.
    await new Promise((r) => setImmediate(r));
  });
});

describe("pwa.js: Install button and Safari steps", () => {
  const CHROME = { os: "windows", browser: "chrome", engine: "chromium", touch: false, touchFirst: false };
  const SAFARI_MAC = { os: "mac", browser: "safari", engine: "webkit", touch: false, touchFirst: false };
  const SAFARI_IOS = { os: "ios", browser: "safari", engine: "webkit", touch: true, touchFirst: true };

  function setup({ platform = CHROME, locked = false, ...winOpts } = {}) {
    const state = { locked };
    const win = fakeWindow(winOpts);
    const button = new FakeTarget();
    button.hidden = false;
    button.click = () => button.dispatch("click");
    const hint = { hidden: false, textContent: "" };
    const ui = setupInstall({ button, hint, platform: () => platform, isLocked: () => state.locked, win });
    const lock = (on) => {
      state.locked = on;
      ui.render();
    };
    return { win, button, hint, ui, lock };
  }

  function promptEvent() {
    const event = {
      prevented: 0,
      prompts: 0,
      preventDefault() {
        this.prevented++;
      },
      prompt() {
        this.prompts++;
        return Promise.resolve();
      },
      userChoice: Promise.resolve({ outcome: "accepted" }),
    };
    return event;
  }

  test("hidden until the browser offers installing, then shown", () => {
    const { win, button, hint } = setup();
    assert.equal(button.hidden, true);
    assert.equal(hint.hidden, true);
    const event = promptEvent();
    win.dispatch("beforeinstallprompt", event);
    assert.equal(event.prevented, 1, "the browser's own banner is suppressed");
    assert.equal(button.hidden, false);
  });

  test("Baby Lock hides it, and a prompt arriving while locked shows nothing", () => {
    const { win, button, lock } = setup({ locked: true });
    const event = promptEvent();
    win.dispatch("beforeinstallprompt", event);
    assert.equal(event.prevented, 1);
    assert.equal(button.hidden, true);
    button.click();
    assert.equal(event.prompts, 0, "no prompt while locked");
    lock(false);
    assert.equal(button.hidden, false);
    lock(true);
    assert.equal(button.hidden, true);
  });

  test("a click shows the browser prompt once, then hides the button", async () => {
    const { win, button } = setup();
    const event = promptEvent();
    win.dispatch("beforeinstallprompt", event);
    button.click();
    button.click();
    await new Promise((r) => setImmediate(r));
    assert.equal(event.prompts, 1);
    assert.equal(button.hidden, true);
  });

  test("a refused prompt is quiet", async () => {
    const { win, button } = setup();
    const event = promptEvent();
    event.prompt = () => Promise.reject(new DOMException("no", "NotAllowedError"));
    win.dispatch("beforeinstallprompt", event);
    button.click();
    await new Promise((r) => setImmediate(r));
    assert.equal(button.hidden, true);
  });

  test("hidden once installed", () => {
    const { win, button } = setup();
    win.dispatch("beforeinstallprompt", promptEvent());
    win.dispatch("appinstalled");
    assert.equal(button.hidden, true);
    win.dispatch("beforeinstallprompt", promptEvent());
    assert.equal(button.hidden, true);
  });

  test("Safari gets the manual steps, unless locked or already installed", () => {
    const mac = setup({ platform: SAFARI_MAC });
    assert.equal(mac.hint.hidden, false);
    assert.equal(mac.hint.textContent, "To install: choose File > Add to Dock.");
    assert.equal(mac.button.hidden, true);
    mac.lock(true);
    assert.equal(mac.hint.hidden, true);
    mac.lock(false);
    assert.equal(mac.hint.hidden, false);

    const ios = setup({ platform: SAFARI_IOS });
    assert.equal(ios.hint.textContent, "To install: tap Share, then Add to Home Screen.");
    assert.equal(ios.hint.hidden, false);

    assert.equal(setup({ platform: SAFARI_IOS, standalone: true }).hint.hidden, true);
    assert.equal(setup({ platform: SAFARI_MAC, modes: ["standalone"] }).hint.hidden, true);
    assert.equal(setup({ platform: CHROME }).hint.hidden, true);
  });

  test("safariInstallSteps names only Safari on Apple systems", () => {
    assert.equal(safariInstallSteps(CHROME), "");
    assert.equal(safariInstallSteps({ ...SAFARI_IOS, browser: "chrome" }), "");
    assert.equal(safariInstallSteps({ ...SAFARI_MAC, os: "windows" }), "");
    assert.match(safariInstallSteps({ ...SAFARI_IOS, os: "ipados" }), /Add to Home Screen/);
  });

  test("isInstalled reads display-mode and iOS standalone, and never throws", () => {
    assert.equal(isInstalled(fakeWindow({})), false);
    for (const mode of ["standalone", "fullscreen", "minimal-ui"]) {
      assert.equal(isInstalled(fakeWindow({ modes: [mode] })), true, mode);
    }
    assert.equal(isInstalled(fakeWindow({ standalone: true })), true);
    assert.equal(isInstalled(undefined), false);
    assert.equal(
      isInstalled({
        navigator: {},
        matchMedia: () => {
          throw new Error("x");
        },
      }),
      false,
    );
  });

  test("the install wording never claims a stronger keyboard lock", () => {
    const html = readOut("index.html").toString("utf8");
    const button = /<button[^>]*id="install-button"[^>]*>([^<]*)</.exec(html)?.[1] ?? "";
    for (const text of [button, safariInstallSteps(SAFARI_MAC), safariInstallSteps(SAFARI_IOS)]) {
      assert.doesNotMatch(text, /lock|keyboard|shortcut/i);
    }
  });
});
