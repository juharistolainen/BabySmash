# macOS Baby Lock — manual QA checklist

Use a **signed** `tauri:dev` or `tauri:build` binary on a real Mac. Unsigned builds may not get reliable TCC prompts.

Prereq: System Settings → Privacy & Security → **Accessibility** → enable BabySmash (re-toggle after rebuilds).

| # | Case | Expect |
|---|------|--------|
| 1 | Arm Baby Lock **without** Accessibility | UI fails closed; error + **Open System Settings**; not left locked |
| 2 | Grant Accessibility, relaunch, arm | Lock succeeds; Dock/menu hidden |
| 3 | ⌘Space, ⌘Tab, ⌘Q, ⌘⇧4, Ctrl+↑ | No Spotlight / Mission Control / quit / screenshot UI |
| 3a | Volume, brightness, play/pause, F3/F4, Globe, Globe+F, Caps Lock, Shift ×5 | Nothing happens outside BabySmash |
| 3b | Tap Esc, releasing it while ⌘ is held; wait 3s | Stays locked |
| 3c | Logitech keyboard with Logi Options+ running: screenshot, mic mute, Do Not Disturb, dictation, emoji, volume | No system action |
| 3d | Unlock, and separately force quit while locked | `logioptionsplus_agent` is running again within a few seconds |
| 4 | Letters / Space / digits | Smash bursts + tones still work |
| 5 | Hold Esc ~2s | Unlocks; chrome returns; shortcuts work again |
| 6 | Mouse move / click while locked | Works (pointer not captured) |
| 7 | Revoke Accessibility while locked | Within a few seconds: unlock + error (input not wedged) |
| 8 | Focus a password field in another app (Secure Input) | Status warns; mouse still usable to unlock via Force Quit if needed |
| 9 | Linux / Windows smoke | Baby Lock still does fullscreen + always-on-top + webview shortcut block only |

See also [macos-keyboard-lock.md](./macos-keyboard-lock.md) and [macos-keyboard-lock-plan.md](./macos-keyboard-lock-plan.md).
