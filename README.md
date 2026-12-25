# BabySmash

A free game for babies and toddlers: every keyboard smash or screen poke bursts into colourful
shapes and playful sounds, and **Baby Lock** keeps little hands from leaving the app.

- **Play in the browser:** <https://babysmash.fun> (nothing to install, works offline once installed)
- **Desktop app for macOS, Windows and Linux:** [latest release](https://github.com/juharistolainen/BabySmash/releases/latest),
  with the strongest Baby Lock

Cross-platform desktop play app for babies: every keyboard smash (and screen poke) bursts colorful shapes and playful tones. Built with **Tauri 2**, **SvelteKit**, and **TypeScript**.

[![BabySmash demo: key smashes and taps bursting into shapes, animals, sea creatures and space emoji](docs/media/demo.gif)](docs/media/demo.mp4)

## Features (first slice)

- **Smash feedback** — keys and pointer taps spawn animated shapes/letters with Web Audio tones
- **Fullscreen** — one click (or Baby Lock) fills the display
- **Baby Lock** — exclusive play mode that:
  - enters fullscreen
  - keeps the window always on top
  - disables webview/browser shortcuts (reload, find, print, DevTools chords, etc.) via `tauri-plugin-prevent-default`
  - on **macOS**, applies AppKit kiosk presentation options and an active `CGEventTap` to block OS shortcuts (Spotlight, Mission Control, Cmd+Q/Tab, screenshots, …) — requires **Accessibility** permission
  - swallows key events in the UI while locked
  - hides parent controls (unlock by holding `Esc`)
- **Parent unlock** — hold `Esc` for **2 seconds**

## Requirements

- Node.js 20+ and npm
- Rust **1.90+** (stable) — see [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/)
- OS-specific Tauri deps (WebView2 on Windows, WebKitGTK on Linux, Xcode CLT on macOS)

## Run locally

```bash
npm install

# UI only (Vite) — useful for layout/sound iteration in a browser
npm run dev

# Full desktop app (recommended)
npm run tauri:dev
```

Vite defaults to Tauri’s `http://localhost:1420` when launched through `tauri:dev`.

Production build:

```bash
npm run tauri:build
```

Typecheck the frontend:

```bash
npm run check
```

## Trying Baby Lock + fullscreen

1. Start with `npm run tauri:dev`
2. Smash keys / poke the window — shapes and sounds should appear immediately
3. Click **Fullscreen** to toggle display mode without locking
4. Click **Baby Lock** — UI controls hide; window goes fullscreen + always-on-top
5. Hold **Esc** for ~2 seconds to unlock (progress bar appears)

Browser-only `npm run dev` can preview smash graphics/sound and the Fullscreen API, but Baby Lock’s always-on-top / webview-shortcut blocking need the Tauri shell.

## Platform caveats (shortcut capture)

Baby Lock **does** block in-app / webview shortcuts (for example `Ctrl/Cmd+R`, `Ctrl/Cmd+W`, `Ctrl/Cmd+F`, `F5`, `F12`, context menu) so accidental baby chords don’t reload or close the webview UI.

### macOS (implemented)

When Baby Lock arms on macOS it:

1. Sets AppKit kiosk `presentationOptions` (hides Dock/menu bar; disables Cmd+Tab / Exposé, Force Quit panel, session-termination UI, Apple menu, Hide).
2. Installs an **active** `CGEventTap` that passes only plain smash keys and Esc (for unlock). Cmd/Ctrl/Opt/Globe chords, lone modifiers, function keys, and media/volume/brightness keys are dropped before system handlers see them.

Blocked special keys still make shapes and sounds when macOS reports them.

3. Pauses **Logi Options+** if it is running, because it handles Logitech special keys itself, out of the tap's reach. It restarts on unlock, or if BabySmash quits or crashes. Until then, Options+ customisations on Logitech mice are off too.

**You must grant Accessibility** (System Settings → Privacy & Security → Accessibility) for the tap. Without it, Baby Lock fails closed and the UI offers **Open System Settings**. After rebuilding/re-signing, you may need to toggle the permission again.

**Distribution:** ship as a notarized Developer ID app **without App Sandbox**. Active filter taps are not reliable in the sandbox / Mac App Store.

**Still not blockable:** hardware power-button hold; Secure Event Input (password fields in other apps — the tap goes deaf; status warns when detected). Mouse stays usable for recovery.

See `docs/macos-keyboard-lock.md`, `docs/macos-keyboard-lock-plan.md`, and the manual QA list in `docs/macos-keyboard-lock-qa.md`.

### Windows / Linux

OS-reserved shortcuts are **not** fully suppressed yet:

| Platform | Typically still available to the OS |
| -------- | ----------------------------------- |
| Windows  | `Alt+Tab`, `Ctrl+Alt+Del`, `Win` key, some `Alt+F4` paths |
| Linux    | Desktop environment shortcuts (`Alt+Tab`, system overlays); Wayland especially limits global grabs |

## Web version

`web/` holds a browser version of the game: plain HTML, CSS and JavaScript with no runtime dependencies. It reuses the smash, theme, sound and preference modules from `src/lib`, can be installed as an app, and plays offline.

Play it at **https://babysmash.fun**. It runs on Cloudflare Workers (`web/cloudflare/`), and the Release workflow publishes a new version for every pushed `v*` tag.

```bash
npm run web:dev             # build into dist-web/ and serve http://127.0.0.1:5180
npm run web:dev -- --sw     # the same with the real service worker (offline and updates)
npm run web:build           # build only
npm run web:test            # unit tests
```

Container: a hardened, unprivileged nginx image that serves the static build on `127.0.0.1:8080`.

```bash
docker compose -f web/compose.yaml up -d --build
web/test/container.sh --require-pwa     # build, run and check the image
```

Each release also publishes the image for Intel/AMD and ARM as `ghcr.io/juharistolainen/babysmash-web`, tagged with the version (for example `1.0.3`) and `latest`. To run it with the same restrictions instead of building it:

```bash
BABYSMASH_IMAGE=ghcr.io/juharistolainen/babysmash-web:latest \
  docker compose -f web/compose.yaml up -d --no-build
```

**HTTPS:** keyboard lock and offline install only work over HTTPS, or on `localhost` / `127.0.0.1`. The container speaks plain HTTP, so put a TLS-terminating proxy in front of it to reach it from other devices.

**Limits:** no web page can block everything. Baby Lock shows the level it really got (Strong, Partial or Play only) and what still gets through. Chrome and Edge on Windows, Linux and ChromeOS come closest; on a Mac, expect Cmd+Tab and Spotlight to get through (the desktop app blocks them); on Windows, Ctrl+Alt+Del always works; an iPhone, which has no fullscreen for web pages, gets Play only. Unlock by holding Esc for 2 seconds, or by holding the button in the top right corner.

To check the lock on real devices, follow [docs/web-lock-qa.md](docs/web-lock-qa.md).

## Project layout

- `src/` — SvelteKit UI (smash canvas, audio, lock controls)
- `src-tauri/` — Tauri/Rust shell (`set_baby_lock`, `set_fullscreen`, `macos_keyboard_lock`, prevent-default plugin)
- `web/` — browser version: page sources, build and dev server scripts, service worker, container files, tests
- `docs/` — macOS keyboard-lock research and implementation plan, and the QA checklists

## License

MIT
