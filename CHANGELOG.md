# Changelog

## 1.0.5 — 2026-12-24

The website now says what BabySmash is, for search engines, AI assistants and shared links.

- The page has a descriptive title and description, and a short introduction under the name (hidden while Baby Lock is on)
- Links shared in chats and on social sites show a title, a description and a preview image
- The web About box explains what BabySmash is and links to the desktop download
- `robots.txt` and `sitemap.xml` on babysmash.fun, and structured data in the page
- `SEO.md` lists the remaining steps that need an account (Search Console, Bing, GitHub, listing sites)

## 1.0.4 — 2026-12-24

- Web: the on-screen unlock instructions fade out 5 seconds after Baby Lock turns on

## 1.0.3 — 2026-12-23

BabySmash is online at https://babysmash.fun.

- The web version is hosted on Cloudflare; each release publishes a new version
- Each release also publishes the web container image for Intel/AMD and ARM: `ghcr.io/juharistolainen/babysmash-web`
- The web About box shows the copyright, build, technology, system and browser, with a Copy details button like the desktop app's
- Release workflow: a manual run without a tag only builds, and releases always use the pushed tag
- MIT license, and a demo video in the README

## 1.0.2 — 2026-12-22

Baby Lock fixes for macOS, and BabySmash in the browser.

- Only plain keys and Esc get through: media, volume, brightness, Globe, Caps Lock and other special keys are now blocked
- Logi Options+ is paused while locked, so Logitech special keys can't trigger actions; it restarts on unlock
- Blocked special keys make shapes and sounds when macOS reports them
- A quick Esc tap combined with Cmd/Ctrl/Opt no longer counts as the 2-second unlock hold
- Fixed the permission check that looked at Input Monitoring instead of Accessibility
- Web version in `web/`: plain HTML, CSS and JS that reuses the smash, theme, sound and preference code, with self-hosted fonts and a strict CSP
- Web Baby Lock: uses the strongest lock the browser offers (keyboard lock, fullscreen, or play only), shows the level it really got, and unlocks with a 2-second Esc hold or by holding the corner button
- Installable as an app and playable offline; new versions apply on the next launch, never mid-play
- Hardened nginx container for the web build (unprivileged, read-only, localhost only)
- CI builds and tests the web version, checks the container and scans its image for fixable high and critical CVEs; Dependabot keeps base images and actions up to date
- Real-device checklist for the web lock: `docs/web-lock-qa.md`

## 1.0.1 — 2026-10-27

Patch release since 1.0.0.

- Per-theme soundscapes: smash voices plus optional ambient beds (opt-in ambience preference)
- Baby Lock permissions UI / Preferences polish for Accessibility
- Minimise confirmation for the on-screen controls panel (reopen via small button)

## 1.0.0 — 2026-10-16

First public release of BabySmash.

- SvelteKit 5 + Tauri 2 desktop app: smash keys / poke the screen for shapes and tones
- Themes, About dialog, Preferences
- Baby Lock kiosk mode (macOS): fullscreen, always-on-top, webview shortcut blocking, Accessibility-backed keyboard capture via `CGEventTap`
- Unlock by holding Esc for 2 seconds; fails open if Accessibility is revoked while locked
- CI builds for macOS (aarch64 + x86_64), Linux (deb/AppImage), and Windows (NSIS/MSI)
