# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

BabySmash: a Tauri 2 desktop app with a SvelteKit 5 + TypeScript frontend. When a baby presses keys or taps the screen, the app draws shapes and plays tones. The interesting part is **Baby Lock**, a kiosk mode that tries to stop the baby from leaving the app.

## Commands

```bash
npm install
npm run tauri:dev     # full desktop app (Vite on fixed port 1420, strictPort)
npm run dev           # browser-only UI; no always-on-top, shortcut blocking, or macOS capture
npm run tauri:build   # production bundle
npm run check         # svelte-kit sync + svelte-check (the only frontend type/lint gate)

# Rust side (run from src-tauri/)
cargo check
cargo clippy

# Web version (web/)
npm run web:build     # dist-web/: static site, no bundler
npm run web:dev       # build + serve http://127.0.0.1:5180 (PORT=...); service worker stubbed out
npm run web:dev -- --sw   # same with the real service worker (offline and update testing)
npm run web:test      # node --test web/test/*.test.mjs
web/test/container.sh --require-pwa   # build and check the container (needs Docker)
web/test/container-adversarial.sh     # edge-case container checks (needs Docker)
```

The desktop app's only tests are the key-filter unit tests in `macos_keyboard_lock.rs` and `logi_options.rs` (`cargo test`, macOS only; `-- --ignored` also runs the launchd test against a throwaway agent). The web version has its own tests (`npm run web:test`, plus the container scripts); its real-device check is `docs/web-lock-qa.md`. You can only verify macOS Baby Lock by hand, using `docs/macos-keyboard-lock-qa.md`. That check needs a signed build with Accessibility permission granted, and you may have to re-toggle the permission after each rebuild. Requirements: Node 20+ and Rust 1.90+.

## Architecture

**Frontend (`src/`)**: SvelteKit runs as an SPA. `adapter-static` serves `index.html` as the fallback, and `+layout.ts` sets `ssr = false`. Almost all UI state and key handling is in `src/routes/+page.svelte`, which uses Svelte 5 runes (`$state`). Key listeners are registered in the capture phase. `src/lib/` holds:
- `smash.ts`: generates bursts (shape, color, position)
- `audio.ts`: a Web Audio synth with no asset files. Everything routes through a master gain (the volume preference) and a compressor. `playSmash` caps concurrent oscillators so key mashing can't clip. The `AudioContext` is resumed on the first user gesture, and the ambient bed (`setAmbient`) only starts after that; it pauses while the document is hidden.
- `soundscapes.ts`: per-theme sound as data, `Record<ThemeId, Soundscape>` (a smash `VoiceSpec` plus an optional `AmbientSpec` bed). Adding a theme without a soundscape fails `npm run check`.
- `babyLock.ts`: the only bridge to Rust. Each call checks `isTauri()` (looks for `__TAURI_INTERNALS__`) and falls back to the browser Fullscreen API when Tauri is absent.

**Backend (`src-tauri/src/`)**:
- `lib.rs`: Tauri commands `set_baby_lock`, `set_fullscreen`, `macos_keyboard_lock_status`, `open_accessibility_settings`, plus the `tauri-plugin-prevent-default` setup. Debug builds keep DevTools and reload available; release builds block every webview shortcut.
- `macos_keyboard_lock.rs`: a `Mutex<KeyboardLockState>` held in Tauri managed state. All platform code sits in a `#[cfg(target_os = "macos")] mod platform` that calls CoreGraphics/CoreFoundation over hand-written FFI. On other OSes the public functions do nothing and report `supported: false`.

**Adding a command** takes three edits: write the `#[tauri::command]` function and register it in `generate_handler!` in `lib.rs`, add a `[[permission]]` and include it in the `babysmash-commands` set in `src-tauri/permissions/babysmash.toml`, and add an `invoke` wrapper in `babyLock.ts`. If you skip the permission, the call fails at runtime.

### Baby Lock invariants

- **Fail closed when locking.** `set_baby_lock(true)` arms macOS capture *before* it touches the window, and rolls the capture back if the window operations fail. Unlocking always tears down capture, even when the window operations error.
- **Main-thread requirement.** Changes to AppKit `presentationOptions` must happen on the main thread. `run_lock_on_main` sends the work through `app.run_on_main_thread` and waits on an mpsc channel for the result. Kiosk options are re-applied whenever the window regains focus (`reassert_if_armed`).
- **macOS has two layers:** (1) kiosk `presentationOptions`, which need no permission, and (2) an active `CGEventTap` running on its own thread with a CFRunLoop. The tap is an allowlist: plain keys and bare Esc get through; chords (including Globe), lone modifiers, function keys, and media/special keys (`NX_SYSDEFINED`, keycodes 0x80 and up) are dropped. If you change `should_drop`, Esc without modifiers must still reach the webview, or the parent can no longer unlock, and Esc key-up must always pass, or a tap looks like a hold. The tap callback re-enables the tap when macOS disables it after a timeout.
- **Logi Options+ is paused while locked** (`logi_options.rs`). It handles Logitech special keys over a private channel the tap can't see. A helper shell process stops its launchd agent and restarts it when our stdin pipe closes, so a crash also restores it.
- **Blocked keys still smash.** The tap emits `blocked-key` to the webview. The callback must only hand work off; a slow callback makes macOS disable the tap.
- **Accessibility errors.** When Accessibility is missing, the backend returns the string code `needs_accessibility`. The UI matches it with `isNeedsAccessibility()` and offers to open System Settings.
- **Revoke path.** While locked, the UI polls `macos_keyboard_lock_status` every 3s. If Accessibility has been revoked, the UI unlocks (fails open) so the keyboard doesn't get stuck. The status check uses the cheap IOHID check, not a probe tap.
- **Unlock** means holding Esc for 2s (`UNLOCK_HOLD_MS` in `+page.svelte`). While locked, the UI swallows other key events.
- **Lock intent survives remounts.** It is stored in `sessionStorage`, because fullscreen changes can remount the webview. Window locking sets always-on-top *before* fullscreen (this order matters on Linux) and never toggles decorations, because toggling them remounts the webview.
- **No native fullscreen on macOS while locked.** AppKit aborts the `toggleFullScreen:` Spaces transition when kiosk options (`DisableProcessSwitching`, `HideDock`) are set, so the window bounces back. Instead, `arm()` makes the `NSWindow` borderless and sizes it to the screen, and `disarm()` restores the saved frame and style mask. It restores the first responder after `setStyleMask`, because otherwise key events stop reaching the webview.
- Windows and Linux get only fullscreen, always-on-top, and webview-shortcut blocking. OS-reserved shortcuts still work there.

**Web version (`web/`)**: the same game as plain HTML, CSS and JS for browsers, with no Svelte, bundler or runtime npm dependencies. `web/build.mjs` writes `dist-web/`: `index.html`, `manifest.webmanifest`, `icons/` and `sw.js` at stable URLs, and everything else in one hashed `assets/<hash>/` folder. `app.js` is the plain-DOM port of `+page.svelte`; `lock.js` is the web Baby Lock (every lock and fullscreen API call, and `describeLock` for the wording); `platform.js` detects OS and browser; `pwa.js` and `sw.js` handle install and offline play. `web/Dockerfile` and `web/compose.yaml` serve it from an unprivileged, read-only nginx on `127.0.0.1:8080` (`web/nginx.conf` sets a strict CSP, so no inline scripts or style attributes).
- **Shared `src/lib`.** `smash`, `themes`, `soundscapes`, `audio` and `preferences` are type-stripped by `tsc` (`web/tsconfig.json`) and loaded by the browser as native modules. Keep them free of Svelte and SvelteKit imports, and give relative value imports a `.js` extension (`./themes.js`), because browsers don't resolve bare paths. Adding a shared module means adding it to `web/tsconfig.json`.

### Web Baby Lock rules

- **Feature detection picks the API; `platform.js` only picks wording and tips.** `lock.js` tries `navigator.keyboard.lock()` plus fullscreen, then `requestFullscreen({ keyboardLock: "browser" })`, then plain fullscreen, then play only.
- **Never claim more than the browser granted.** The level (Strong, Partial, Play only) comes from `status()`: Strong needs fullscreen on, keyboard lock granted, and `capturesSystemKeys` (Chromium on Windows, Linux or ChromeOS, not a phone or tablet).
- **Never trap the parent.** `unlock()` is synchronous, runs once per lock and awaits no browser API. Ways out: Esc held for 2s (Cmd cancels it on Apple systems, see `metaSpoilsEscHold`), the browser's own long-Esc exit, the corner button held for 2s, or the corner button followed by the Unlock button (for screen reader and switch users).
- **Self-healing with a quiet time.** A lost fullscreen is asked for again on the next key or tap, but only after `REENGAGE_QUIET_MS` (4s), so the parent's Esc can reach the page. Esc itself never asks for fullscreen.
- **Pointer lock only when Esc still reaches the page** (keyboard lock granted, fullscreen on, a key and a mouse seen), and it is released after 20s without a key so the corner button comes back.
- **Lock intent survives reloads** in `sessionStorage`; the page comes back locked and asks for fullscreen on the first gesture.
- **Updates never swap mid-play.** `sw.js` has no `skipWaiting()` or `clients.claim()`; a new build applies on the next launch.

### macOS distribution constraint

Ship the app as a notarized Developer ID build **without App Sandbox**. Active event taps are unreliable inside the sandbox. Background and design reasoning are in `docs/macos-keyboard-lock.md` and `docs/macos-keyboard-lock-plan.md`.
