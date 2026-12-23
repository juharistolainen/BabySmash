#!/usr/bin/env node
// Tiny dependency-free static server for dist-web, for local development only.
// Binds to 127.0.0.1 and sends the same strict CSP the container is meant to, so
// inline script or style mistakes show up as console errors during development.
//
//   node web/serve.mjs [dir] [--sw]        PORT=5180 by default
//   npm run web:dev -- --sw                same, through the dev script
//
// Offline cache: by default the real sw.js is NOT served, so every reload shows the files
// just built instead of a cached copy. In its place /sw.js is a stub that deletes the
// BabySmash caches and unregisters itself, which also clears out a worker left behind by
// an earlier --sw run. Pass --sw to serve the real service worker and try offline play
// and updates (then close every BabySmash tab to pick up a new build).

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const WEB_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(WEB_DIR, "..", "dist-web");

export const CSP =
  "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

/** Served as /sw.js without --sw: removes any BabySmash service worker and its caches. */
export const DEV_SW_STUB = `// Development stub (web/serve.mjs without --sw): no offline cache.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) => Promise.all(names.filter((n) => n.startsWith("babysmash-")).map((n) => caches.delete(n))))
      .then(() => self.registration.unregister()),
  );
});
`;

/**
 * Returns an http.Server serving files under root (not yet listening).
 * serviceWorker: serve the built sw.js (true) or the development stub (false).
 */
export function createStaticServer(root = DEFAULT_ROOT, { serviceWorker = true } = {}) {
  const base = path.resolve(root);
  return http.createServer((req, res) => {
    const headers = {
      "Content-Security-Policy": CSP,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
    };
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { ...headers, Allow: "GET, HEAD" });
      return res.end();
    }
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
    } catch {
      res.writeHead(400, headers);
      return res.end();
    }
    if (pathname === "/sw.js" && !serviceWorker) {
      res.writeHead(200, { ...headers, "Content-Type": TYPES[".js"] });
      return res.end(req.method === "HEAD" ? undefined : DEV_SW_STUB);
    }
    if (pathname.endsWith("/")) pathname += "index.html";
    const file = path.resolve(base, `.${pathname}`);
    // No escaping the root, no dotfiles.
    if (!file.startsWith(base + path.sep) || pathname.split("/").some((p) => p.startsWith("."))) {
      res.writeHead(404, headers);
      return res.end();
    }
    fs.stat(file, (err, stat) => {
      if (err || !stat.isFile()) {
        res.writeHead(404, { ...headers, "Content-Type": "text/plain; charset=utf-8" });
        return res.end("Not found");
      }
      res.writeHead(200, {
        ...headers,
        "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream",
        "Content-Length": stat.size,
      });
      if (req.method === "HEAD") return res.end();
      fs.createReadStream(file).pipe(res);
    });
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  const serviceWorker = args.includes("--sw");
  const dir = args.find((a) => !a.startsWith("--"));
  const root = dir ? path.resolve(dir) : DEFAULT_ROOT;
  const port = Number(process.env.PORT ?? 5180);
  const server = createStaticServer(root, { serviceWorker });
  server.listen(port, "127.0.0.1", () => {
    console.log(`Serving ${path.relative(process.cwd(), root) || "."} at http://127.0.0.1:${port}/`);
    console.log(
      serviceWorker
        ? "Service worker on: offline cache active; close every BabySmash tab to load a new build."
        : "Service worker off (development): reloads always show the latest build. Add --sw to test offline.",
    );
  });
}
