// BabySmash service worker: the whole site, offline, one version at a time.
//
// web/build.mjs fills in VERSION (a hash over every shipped file) and FILES (every file
// of the build except this one), so any change to the site gives a new worker.
//
// Update rules: no skipWaiting() and no clients.claim(). A new version installs in the
// background and waits until every BabySmash window is closed; the next launch uses it.
// Nothing swaps under a playing baby or a Baby Lock.

const VERSION = "__SW_VERSION__";
const FILES = ["__SW_FILES__"];

const PREFIX = "babysmash-";
const CACHE = `${PREFIX}${VERSION}`;

// Paths are relative to this script, which sits at the site root.
const BASE = new URL("./", self.location.href);
const INDEX = new URL("index.html", BASE).href;
const PRECACHE = FILES.map((file) => new URL(file, BASE).href);
const PRECACHED = new Set(PRECACHE);
// Must always reach the server: a cached health check would lie.
const NEVER_CACHED = new Set([new URL("healthz", BASE).href]);

self.addEventListener("install", (event) => {
  event.waitUntil(precache());
});

/**
 * Fetches every file, bypassing the HTTP cache, into this version's cache. If one fails
 * the install fails, the half-filled cache is removed, and the old version stays. Nothing
 * reads this cache before activation, so a partial one is never served.
 *
 * Each response is stored as it arrives: holding unread responses until all had arrived
 * would keep their connections busy and stall the rest (six per host over HTTP/1.1).
 */
async function precache() {
  const existed = await caches.has(CACHE);
  try {
    const cache = await caches.open(CACHE);
    await Promise.all(
      PRECACHE.map(async (url) => {
        const response = await fetch(url, { cache: "reload", credentials: "same-origin" });
        if (!response.ok) throw new Error(`precache: ${url} answered ${response.status}`);
        await cache.put(url, response);
      }),
    );
  } catch (error) {
    if (!existed) await caches.delete(CACHE);
    throw error;
  }
}

self.addEventListener("activate", (event) => {
  // Only BabySmash caches, and only older versions of them.
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(
          names
            .filter((name) => name.startsWith(PREFIX) && name !== CACHE)
            .map((name) => caches.delete(name)),
        ),
      ),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (NEVER_CACHED.has(url.href)) return;

  let key = null;
  if (
    request.mode === "navigate" &&
    (url.pathname === BASE.pathname || url.pathname === `${BASE.pathname}index.html`)
  ) {
    key = INDEX;
  } else if (PRECACHED.has(url.href)) {
    key = url.href;
  }
  // Anything this version did not ship goes to the network untouched.
  if (key === null) return;

  event.respondWith(fromCache(key, request));
});

/** Cache first, from this version's cache only; the network if the entry is gone. */
async function fromCache(key, request) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(key);
  return hit ?? fetch(request);
}
