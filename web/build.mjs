#!/usr/bin/env node
// Builds the static web version into dist-web/ with no bundler and no runtime deps.
//
//   dist-web/index.html             templated: __NAME__ slots substituted
//   dist-web/manifest.webmanifest   web app manifest (stable URL)
//   dist-web/icons/...              app icons (stable URLs: the manifest and home screens keep them)
//   dist-web/sw.js                  service worker; the build fills in its version and file list
//   dist-web/assets/<hash>/...      everything else, immutable and cache-busted together
//
// The shared src/lib modules are type-stripped by tsc (web/tsconfig.json) into
// assets/<hash>/lib/. All assets live in one hashed folder, so relative imports and
// url() references between them never need rewriting.
//
// index.html also gets the About details: __VERSION__, __COPYRIGHT__ (from
// src-tauri/tauri.conf.json, shared with the desktop app), __BUILD__ and __TYPESCRIPT__.
//
// To add files: put immutable assets in ASSET_SOURCES, and files that must keep a
// stable URL at the site root in ROOT_FILES. sw.js is written last and precaches every
// other file of the build, so new files go offline without further changes.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);

export const WEB_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(WEB_DIR, "..");
export const DEFAULT_OUT_DIR = path.join(REPO_ROOT, "dist-web");

/**
 * @typedef {{
 *   transform?: (buf: Buffer) => Buffer,  // applied to each file's contents
 *   include?: RegExp,                      // directories: only file names matching this ship
 *   template?: boolean,                    // root files: substitute the __NAME__ slots
 * }} SourceOptions
 */

/**
 * Hashed assets: [path under assets/<hash>/, source file or directory, options].
 * @type {[string, string, SourceOptions?][]}
 */
const ASSET_SOURCES = [
  ["app.js", "web/app.js"],
  ["lock.js", "web/lock.js"],
  ["platform.js", "web/platform.js"],
  ["pwa.js", "web/pwa.js"],
  ["prepaint.js", "web/prepaint.js"],
  ["style.css", "web/style.css"],
  ["app.css", "src/app.css", { transform: stripRemoteImports }],
  // Only the fonts, their stylesheet and licences: a stray file in web/fonts never ships.
  ["fonts", "web/fonts", { include: /\.(?:woff2|css|txt)$/ }],
  ["favicon.png", "static/favicon.png"],
];

/**
 * Root files with stable URLs: [path under outDir, source file or directory, options].
 * @type {[string, string, SourceOptions?][]}
 */
const ROOT_FILES = [
  ["index.html", "web/index.html", { template: true }],
  ["manifest.webmanifest", "web/manifest.webmanifest", { transform: checkJson }],
  ["icons", "web/icons", { include: /\.png$/ }],
];

/** The service worker template; written last, after every file it precaches. */
const SERVICE_WORKER = ["sw.js", "web/sw.js"];
const SW_VERSION_SLOT = '"__SW_VERSION__"';
const SW_FILES_SLOT = '["__SW_FILES__"]';

/** src/app.css pulls fonts from Google; the web build self-hosts them (web/fonts). */
function stripRemoteImports(buf) {
  const css = buf
    .toString("utf8")
    .replace(/^@import\s+url\(\s*["']?https?:\/\/[^)]*\)\s*;?[ \t]*\r?\n?/gm, "");
  if (/@import/.test(css)) throw new Error("src/app.css has an @import the web build can't serve");
  return Buffer.from(css, "utf8");
}

/** Fails the build on a manifest that is not valid JSON, instead of shipping it. */
function checkJson(buf) {
  JSON.parse(buf.toString("utf8"));
  return buf;
}

function escapeHtml(text) {
  return String(text).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
}

/** Recursively list files under dir, as [relative path, absolute path]. */
function walk(dir, prefix = "") {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(abs, rel));
    else out.push([rel, abs]);
  }
  return out;
}

/** [relative path, absolute path] pairs for a source file or directory under root. */
function sourceEntries(root, dest, src, opts) {
  const abs = path.join(root, src);
  if (!fs.statSync(abs).isDirectory()) return [[dest, abs]];
  return walk(abs)
    .filter(([rel]) => !opts?.include || opts.include.test(path.posix.basename(rel)))
    .map(([rel, file]) => [`${dest}/${rel}`, file]);
}

/** Type-strip the shared src/lib modules into a temp dir; returns [relative, absolute] pairs. */
function compileSharedLib(root, tmpDir) {
  const tsc = require.resolve("typescript/bin/tsc");
  const result = spawnSync(
    process.execPath,
    [tsc, "-p", path.join(root, "web", "tsconfig.json"), "--outDir", tmpDir],
    { cwd: root, encoding: "utf8" },
  );
  if (result.status !== 0) {
    throw new Error(`tsc failed:\n${result.stdout}${result.stderr}`);
  }
  return walk(tmpDir).map(([rel, abs]) => [`lib/${rel}`, abs]);
}

function readPackageVersion(root) {
  return JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
}

/** The one copyright line, also used by the desktop app's About dialog and bundles. */
function readCopyright(root) {
  const conf = JSON.parse(fs.readFileSync(path.join(root, "src-tauri", "tauri.conf.json"), "utf8"));
  const copyright = conf.bundle?.copyright;
  if (!copyright) throw new Error("src-tauri/tauri.conf.json has no bundle.copyright");
  return copyright;
}

/**
 * The service worker's version: a hash over every file it precaches (path and contents)
 * and over its own template, so any change to anything shipped gives a new version.
 * @param {Map<string, Buffer>} shipped  path under outDir -> contents, sw.js excluded
 * @param {Buffer} swTemplate
 */
export function serviceWorkerVersion(shipped, swTemplate) {
  const digest = createHash("sha256");
  for (const rel of [...shipped.keys()].sort()) {
    digest.update(rel).update("\0").update(shipped.get(rel)).update("\0");
  }
  digest.update("sw.js\0").update(swTemplate);
  return digest.digest("hex").slice(0, 16);
}

/** Fills in the service worker template. Throws if a slot is missing. */
function renderServiceWorker(template, version, files) {
  let text = template.toString("utf8");
  for (const slot of [SW_VERSION_SLOT, SW_FILES_SLOT]) {
    if (text.split(slot).length !== 2) throw new Error(`web/sw.js must contain ${slot} exactly once`);
  }
  text = text.replace(SW_VERSION_SLOT, () => JSON.stringify(version));
  text = text.replace(SW_FILES_SLOT, () => JSON.stringify(files));
  return Buffer.from(text, "utf8");
}

/**
 * Build the site. Returns { outDir, hash, assetsPath, version, files } where files lists
 * every written path relative to outDir and version is the service worker's version.
 * root defaults to the repository; tests point it at a copy.
 */
export function build({ outDir = DEFAULT_OUT_DIR, root = REPO_ROOT } = {}) {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(outDir, ".tsc-"));

  try {
    /** @type {Map<string, Buffer>} */
    const assets = new Map();
    for (const [rel, abs] of compileSharedLib(root, tmpDir)) assets.set(rel, fs.readFileSync(abs));
    for (const [dest, src, opts] of ASSET_SOURCES) {
      for (const [rel, file] of sourceEntries(root, dest, src, opts)) {
        const buf = fs.readFileSync(file);
        assets.set(rel, opts?.transform ? opts.transform(buf) : buf);
      }
    }

    // One hash over every asset (path + content), so any change moves the whole folder.
    const sorted = [...assets.keys()].sort();
    const digest = createHash("sha256");
    for (const rel of sorted) digest.update(rel).update("\0").update(assets.get(rel)).update("\0");
    const hash = digest.digest("hex").slice(0, 12);
    const assetsPath = `assets/${hash}`;

    /** @type {Map<string, Buffer>} every file but sw.js, by path under outDir */
    const shipped = new Map();
    for (const rel of sorted) shipped.set(`${assetsPath}/${rel}`, assets.get(rel));

    const vars = {
      __ASSETS__: assetsPath,
      __VERSION__: escapeHtml(readPackageVersion(root)),
      __COPYRIGHT__: escapeHtml(readCopyright(root)),
      // The content hash, not a time: the same source must give the same files.
      __BUILD__: hash,
      __TYPESCRIPT__: escapeHtml(require("typescript/package.json").version),
    };
    for (const [dest, src, opts] of ROOT_FILES) {
      for (const [rel, file] of sourceEntries(root, dest, src, opts)) {
        let buf = fs.readFileSync(file);
        if (opts?.transform) buf = opts.transform(buf);
        if (opts?.template) {
          let text = buf.toString("utf8");
          for (const [key, value] of Object.entries(vars)) text = text.replaceAll(key, value);
          buf = Buffer.from(text, "utf8");
        }
        shipped.set(rel, buf);
      }
    }

    const files = [];
    for (const [rel, buf] of shipped) {
      const target = path.join(outDir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, buf);
      files.push(rel);
    }

    const [swDest, swSrc] = SERVICE_WORKER;
    const swTemplate = fs.readFileSync(path.join(root, swSrc));
    const version = serviceWorkerVersion(shipped, swTemplate);
    const precache = [...shipped.keys()].sort();
    fs.writeFileSync(path.join(outDir, swDest), renderServiceWorker(swTemplate, version, precache));
    files.push(swDest);

    return { outDir, hash, assetsPath, version, files };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const outArg = process.argv[2];
  const result = build(outArg ? { outDir: path.resolve(outArg) } : {});
  console.log(
    `web build: ${result.files.length} files -> ${path.relative(process.cwd(), result.outDir) || "."} (${result.assetsPath})`,
  );
}
