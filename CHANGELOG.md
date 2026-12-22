# Changelog

## 1.0.2 — 2026-12-22

Baby Lock fixes for macOS.

- Only plain keys and Esc get through: media, volume, brightness, Globe, Caps Lock and other special keys are now blocked
- Logi Options+ is paused while locked, so Logitech special keys can't trigger actions; it restarts on unlock
- Blocked special keys make shapes and sounds when macOS reports them
- A quick Esc tap combined with Cmd/Ctrl/Opt no longer counts as the 2-second unlock hold
- Fixed the permission check that looked at Input Monitoring instead of Accessibility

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
