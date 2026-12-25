// Checks the static output of web/build.mjs: layout, reference integrity, and the
// rules a strict CSP (default-src 'self', no unsafe-inline) depends on.
//   npm run web:test

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";

import { build, REPO_ROOT } from "../build.mjs";

let tmp;
let result;
/** @type {string[]} */
let files;

const read = (rel) => fs.readFileSync(path.join(result.outDir, rel), "utf8");
const exists = (rel) => fs.existsSync(path.join(result.outDir, rel));
const ofType = (ext) => files.filter((f) => f.endsWith(ext));
/** Resolve a reference relative to the file that makes it, as a path under outDir. */
const resolveFrom = (fromRel, ref) =>
  path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), ref.split(/[?#]/)[0]));

const EXTERNAL = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "babysmash-web-test-"));
  result = build({ outDir: path.join(tmp, "out") });
  files = result.files;
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("layout", () => {
  test("stable root files and icons/, everything else in one hashed assets folder", () => {
    assert.match(result.assetsPath, /^assets\/[0-9a-f]{12}$/);
    const ROOT = ["index.html", "manifest.webmanifest", "sw.js"];
    for (const f of files) {
      assert.ok(
        ROOT.includes(f) || /^icons\/[\w-]+\.png$/.test(f) || f.startsWith(`${result.assetsPath}/`),
        `unexpected file ${f}`,
      );
      assert.ok(exists(f), `${f} listed but not written`);
    }
    for (const f of ROOT) assert.ok(files.includes(f), `${f} missing`);
    assert.deepEqual(fs.readdirSync(path.join(result.outDir, "assets")), [
      result.assetsPath.split("/")[1],
    ]);
  });

  test("shared src/lib modules are type-stripped into lib/", () => {
    for (const name of ["smash", "themes", "soundscapes", "audio", "preferences"]) {
      const rel = `${result.assetsPath}/lib/${name}.js`;
      assert.ok(exists(rel), `${rel} missing`);
      assert.doesNotMatch(read(rel), /^\s*import\s+type\b|:\s*(?:string|number|boolean)\b\s*[,)=;]/m);
    }
  });

  test("the build is reproducible (same inputs, same hash)", () => {
    const again = build({ outDir: path.join(tmp, "again") });
    assert.equal(again.hash, result.hash);
  });

  test("fonts ship with their OFL licence texts", () => {
    const fonts = files.filter((f) => f.endsWith(".woff2"));
    assert.ok(fonts.length > 0);
    for (const family of ["Fredoka", "Nunito"]) {
      const licence = `${result.assetsPath}/fonts/${family}-OFL.txt`;
      assert.ok(exists(licence), `${licence} missing`);
      assert.match(read(licence), /SIL Open Font License/);
    }
  });
});

describe("index.html", () => {
  let html;
  before(() => {
    html = read("index.html");
  });

  test("templates are filled in", () => {
    assert.doesNotMatch(html, /__[A-Z]+__/);
    const { version } = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    assert.ok(html.includes(`Version ${version}`), "About shows the package.json version");
  });

  test("About shows the desktop app's copyright, the build and the TypeScript version", () => {
    const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(REPO_ROOT, rel), "utf8"));
    const { copyright } = readJson("src-tauri/tauri.conf.json").bundle;
    assert.ok(copyright);
    assert.ok(html.includes(`>${copyright}</p>`));
    assert.ok(html.includes(`<dd>${result.hash}</dd>`));
    assert.ok(html.includes(`<dd>${readJson("node_modules/typescript/package.json").version}</dd>`));
  });

  test("every src/href outside <a> is local and resolves", () => {
    const tags = html.matchAll(/<([a-z]+)\b([^>]*)>/gi);
    let count = 0;
    for (const [, tag, attrs] of tags) {
      for (const [, name, value] of attrs.matchAll(/\s(src|href)\s*=\s*"([^"]*)"/gi)) {
        if (tag.toLowerCase() === "a") continue;
        // The canonical URL names the official site; the browser loads nothing from it.
        if (tag.toLowerCase() === "link" && /\srel="canonical"/i.test(attrs)) continue;
        assert.doesNotMatch(value, EXTERNAL, `<${tag} ${name}="${value}"> loads a remote URL`);
        assert.ok(exists(resolveFrom("index.html", value)), `<${tag} ${name}="${value}"> missing`);
        count++;
      }
    }
    assert.ok(count >= 5, "expected the stylesheets, scripts and icon to be referenced");
  });

  test("links that leave the site open safely", () => {
    for (const [, attrs] of html.matchAll(/<a\b([^>]*)>/gi)) {
      const href = /href\s*=\s*"([^"]*)"/i.exec(attrs)?.[1] ?? "";
      assert.match(href, /^https:\/\//, `<a href="${href}"> should be an https link`);
      assert.match(attrs, /rel\s*=\s*"[^"]*noopener[^"]*"/i);
    }
  });

  test("no inline script, style or event handlers (strict CSP)", () => {
    for (const [, attrs, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      // A JSON-LD data block is never executed, so the CSP does not apply to it.
      if (/\stype="application\/ld\+json"/i.test(attrs)) {
        assert.doesNotMatch(attrs, /\ssrc=/, "a data block has no src");
        assert.doesNotThrow(() => JSON.parse(body), "the JSON-LD block is valid JSON");
        continue;
      }
      assert.match(attrs, /\ssrc="/, "every <script> has a src");
      assert.equal(body.trim(), "", "no inline script body");
    }
    assert.doesNotMatch(html, /<style\b/i, "no <style> elements");
    assert.doesNotMatch(html, /\sstyle\s*=/i, "no style attributes");
    assert.doesNotMatch(html, /\son[a-z]+\s*=/i, "no inline event handlers");
    assert.doesNotMatch(html, /javascript:/i);
  });
});

describe("search and sharing metadata", () => {
  let html;
  before(() => {
    html = read("index.html");
  });
  const meta = (key) =>
    new RegExp(`<meta\\s+(?:name|property)="${key}"\\s+content="([^"]*)"`).exec(html)?.[1];

  test("the page describes itself without running any script", () => {
    assert.match(/<title>([^<]*)<\/title>/.exec(html)?.[1] ?? "", /BabySmash.*bab/i);
    const description = meta("description") ?? "";
    assert.ok(description.length >= 70 && description.length <= 160, "a snippet-sized description");
    assert.match(html, /<link rel="canonical" href="https:\/\/babysmash\.fun\/"/);
    assert.match(html, /<p class="lede">[^<]*babies and toddlers/);
  });

  test("shared links get a title, a description and an image", () => {
    for (const key of ["og:title", "og:description", "og:url", "og:image", "twitter:card"]) {
      assert.ok(meta(key), `${key} is set`);
    }
    const image = new URL(meta("og:image"));
    assert.equal(image.origin, "https://babysmash.fun");
    const file = path.join(REPO_ROOT, "web/cloudflare", image.pathname);
    assert.ok(fs.existsSync(file), "the shared image is deployed with the site");
  });

  test("the structured data carries the build's version and no ratings", () => {
    const body = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html)?.[1];
    const graph = JSON.parse(body ?? "null")["@graph"];
    const ofType = (type) => graph.find((node) => [node["@type"]].flat().includes(type));
    const ids = new Set(graph.map((node) => node["@id"]));
    assert.equal(ofType("WebSite").name, "BabySmash", "the site name search results show");
    const data = ofType("VideoGame");
    assert.deepEqual(data["@type"], ["VideoGame", "WebApplication"]);
    assert.equal(data.url, "https://babysmash.fun/");
    assert.match(data.softwareVersion, /^\d+\.\d+\.\d+/);
    assert.equal(data.offers.price, "0");
    for (const ref of [data.isPartOf, data.author]) {
      assert.ok(ids.has(ref["@id"]), `${ref["@id"]} is in the graph`);
    }
    // Everything claimed here is also said in the page: the themes come from the code.
    const themes = fs.readFileSync(path.join(REPO_ROOT, "src/lib/themes.ts"), "utf8");
    const listed = /themes: (.*)/.exec(data.featureList.join("\n"))?.[1] ?? "";
    for (const name of listed.split(/, | and /)) {
      assert.ok(themes.includes(`"${name}"`), `theme ${name} exists`);
    }
    assert.equal(listed.split(/, | and /).length, 6);
    assert.equal(data.aggregateRating, undefined, "never ship invented ratings");
  });

  test("robots.txt and the sitemap are deployed and name the site", () => {
    const deploy = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"))
      .scripts["web:build:cloudflare"];
    for (const name of ["robots.txt", "sitemap.xml", "og.png"]) {
      assert.ok(deploy.includes(`web/cloudflare/${name}`), `${name} is copied into the deploy`);
    }
    const robots = fs.readFileSync(path.join(REPO_ROOT, "web/cloudflare/robots.txt"), "utf8");
    assert.match(robots, /^Sitemap: https:\/\/babysmash\.fun\/sitemap\.xml$/m);
    assert.doesNotMatch(robots, /^Disallow:\s*\S/m, "nothing is blocked");
    const sitemap = fs.readFileSync(path.join(REPO_ROOT, "web/cloudflare/sitemap.xml"), "utf8");
    assert.match(sitemap, /<loc>https:\/\/babysmash\.fun\/<\/loc>/);
  });
});

describe("JavaScript", () => {
  const SPEC = [
    /\b(?:import|export)\s[^'"]*?\sfrom\s*["']([^"']+)["']/g,
    /\bimport\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];

  test("every import is relative and resolves", () => {
    let count = 0;
    for (const f of ofType(".js")) {
      const src = read(f);
      for (const re of SPEC) {
        for (const [, spec] of src.matchAll(re)) {
          assert.match(spec, /^\.\.?\//, `${f}: bare or absolute import "${spec}"`);
          assert.ok(exists(resolveFrom(f, spec)), `${f}: import "${spec}" does not resolve`);
          count++;
        }
      }
    }
    assert.ok(count >= 6, "expected app.js and lib/ to import each other");
  });

  test("no HTML injection sinks, inline styles, eval or remote URLs", () => {
    for (const f of ofType(".js")) {
      const src = read(f);
      assert.doesNotMatch(src, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b|document\.write/, f);
      assert.doesNotMatch(src, /setAttribute\(\s*["']style["']|\.style\.cssText|\.style\s*=/, f);
      assert.doesNotMatch(src, /\beval\s*\(|new\s+Function\s*\(/, f);
      assert.doesNotMatch(src, /https?:\/\//, `${f} mentions a remote URL`);
    }
  });

  test("the pre-paint script reads the same storage key as preferences.ts", () => {
    const key = /PREFS_KEY\s*=\s*"([^"]+)"/.exec(
      fs.readFileSync(path.join(REPO_ROOT, "src/lib/preferences.ts"), "utf8"),
    )?.[1];
    assert.ok(key);
    assert.ok(read(`${result.assetsPath}/prepaint.js`).includes(`"${key}"`));
  });
});

describe("CSS", () => {
  test("every url() and @import is local and resolves", () => {
    let count = 0;
    for (const f of ofType(".css")) {
      const css = read(f).replace(/\/\*[\s\S]*?\*\//g, "");
      assert.doesNotMatch(css, /https?:\/\//, `${f} mentions a remote URL`);
      const refs = [
        ...[...css.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)].map((m) => m[1]),
        ...[...css.matchAll(/@import\s+["']([^"']+)["']/g)].map((m) => m[1]),
      ];
      for (const ref of refs) {
        assert.doesNotMatch(ref, EXTERNAL, `${f}: url(${ref}) is not local`);
        assert.ok(exists(resolveFrom(f, ref)), `${f}: url(${ref}) does not resolve`);
        count++;
      }
    }
    assert.ok(count >= 8, "expected the @font-face sources");
  });

  test("the Google Fonts import in src/app.css is stripped", () => {
    assert.match(fs.readFileSync(path.join(REPO_ROOT, "src/app.css"), "utf8"), /fonts\.googleapis/);
    assert.doesNotMatch(read(`${result.assetsPath}/app.css`), /@import|googleapis/);
  });
});
