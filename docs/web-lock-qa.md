# Web Baby Lock — real-device QA checklist

The automated tests (`npm run web:test`) prove the lock logic, but not what a real browser and OS let through. Only pressing the real keys on real devices can show that. Use this checklist for the web version in `web/`, in a browser tab and as an installed app. For the desktop app, see [macos-keyboard-lock-qa.md](./macos-keyboard-lock-qa.md).

## 1. Serve it over HTTPS or localhost

Keyboard lock and offline install only work on a secure page: `https://`, or `http://localhost` / `http://127.0.0.1` on the same machine. Over plain `http://` from another address the game still plays, but the browser hides keyboard lock and the service worker, so the results don't count.

**On the computer you test on**, use one of these:

```bash
npm run web:dev                 # http://127.0.0.1:5180, rebuilt each start, no offline cache
npm run web:dev -- --sw         # same, with the real service worker (offline and update steps)
docker compose -f web/compose.yaml up -d --build   # the container: http://127.0.0.1:8080
```

Without `--sw`, the dev server replaces the service worker with a stub that clears the offline cache, so steps 15 and 16 need `--sw` or the container.

**On a phone or tablet on your network** you need HTTPS with a certificate the device trusts, because a LAN address such as `http://192.168.1.20` is not secure:

- Android with a USB cable: in desktop Chrome open `chrome://inspect`, choose **Port forwarding**, and forward port `5180` (or `8080`) to `localhost:5180` (or `localhost:8080`). The phone then opens `http://localhost:5180`, which counts as secure.
- Any device: put a TLS-terminating reverse proxy (for example Caddy or nginx) in front of the container on the same machine. The container only listens on `127.0.0.1:8080`. Give the proxy a certificate the device trusts: either a real domain name, or a local certificate authority whose root you install on each test device.
- Or use a tunnel service that gives you a public `https://` address for `127.0.0.1:8080`.

## 2. What the page tells you

- **Before locking**, the controls panel says `Expected in this browser: <level>.`, followed by what gets through, how to unlock, and sometimes a tip.
- **While locked**, the top of the screen shows the level in force (**Strong lock**, **Partial lock** or **Play only**), a line on what still gets through, a tip, and how to unlock right now.

The page picks the level like this (`status()` and `describeLock` in `web/lock.js`, `capturesSystemKeys` in `web/platform.js`):

| Level | When |
|---|---|
| Strong lock | Fullscreen is on, the browser granted `navigator.keyboard.lock()`, and the platform is Chrome, Edge or another Chromium browser on Windows, Linux or ChromeOS, on a laptop or desktop rather than a phone or tablet |
| Partial lock | Fullscreen is on, but one of the other conditions is missing |
| Play only | Not fullscreen: the browser has no fullscreen for pages, refused it, or it was closed |

The task of this checklist is to find where the text is wrong: a key that gets through although the page says it is captured, or the other way round.

## 3. Record sheet

Fill in one row per device and browser. "Likely" is what the rules above predict; write down what the page really says. Put the numbers of failed steps (section 4) in the Fails column, and anything odd in Notes. "Installed" means: Chrome and Edge, the **Install app** button in the controls panel; Safari on Mac, **File > Add to Dock**; Safari on iPad and iPhone, **Share > Add to Home Screen**. If a browser offers no install, write `n/a`.

| Device | Browser | Likely | Tab: shown | Tab: fails | Installed: shown | Installed: fails | Notes |
|---|---|---|---|---|---|---|---|
| Mac | Chrome | Partial | | | | | |
| Mac | Edge | Partial | | | | | |
| Mac | Firefox | Partial | | | | | |
| Mac | Safari | Partial | | | | | |
| Windows | Chrome | Strong | | | | | |
| Windows | Edge | Strong | | | | | |
| Windows | Firefox | Partial | | | | | |
| Linux | Chrome | Strong | | | | | |
| Linux | Edge | Strong | | | | | |
| Linux | Firefox | Partial | | | | | |
| ChromeOS | Chrome | Strong (laptop), Partial (tablet mode) | | | | | |
| iPad | Safari | Partial | | | | | |
| iPad | Chrome / Edge / Firefox | Partial | | | | | |
| iPhone | Safari | Play only | | | | | |
| iPhone | Chrome / Edge / Firefox | Play only | | | | | |
| Android | Chrome | Partial | | | | | |
| Android | Edge | Partial | | | | | |
| Android | Firefox | Partial | | | | | |

On iPad and iPhone every browser uses Safari's engine, so expect the same results as Safari. "Play only" on iPhone assumes the browser still offers no fullscreen for pages; if the page shows more, record it.

## 4. Steps

Start each run unlocked, press **Baby Lock**, and smash a few keys or taps. The page should go fullscreen. Skip steps that don't apply (no keyboard, no mouse) and write `n/a`.

| # | Case | How | Expect |
|---|---|---|---|
| 1 | Level shown | Read the panel before locking, then the top line after locking | Both recorded. The locked level matches the "Likely" column, or the page says why not (for example, keyboard lock refused) |
| 2a | Mac shortcuts | Cmd+Tab, Cmd+Space (Spotlight), Ctrl+Up or F3 (Mission Control), Cmd+Q, Cmd+W | Matches the detail text. With Chrome or Edge it says browser shortcuts are captured but Cmd+Tab, Spotlight and Mission Control still work. Record Cmd+Q and Cmd+W separately |
| 2b | Windows shortcuts | Alt+Tab, the Windows key, Ctrl+W, Ctrl+T, Ctrl+N | At Strong, all stay in the page. Ctrl+Alt+Del always works; that is expected |
| 2c | Linux shortcuts | Alt+Tab, the Super key, Ctrl+W, Ctrl+T, Ctrl+N | At Strong, these stay in the page. Some desktop shortcuts may still work (the page says so) |
| 2d | ChromeOS shortcuts | Overview key, Launcher key, Alt+Tab, Ctrl+W, Ctrl+T, Ctrl+N | At Strong, most stay in the page |
| 2e | Touch gestures | Swipe in from each edge, swipe down from the top, the Home gesture, the app switcher, pinch, pull down to refresh | Pinch zoom, scrolling and pull-to-refresh do nothing. System gestures still work, as the detail text says. On iPad a swipe down may close fullscreen: then see step 6 |
| 3 | Esc hold unlock | Do what the page says under "To unlock" (either "hold Esc for 2 seconds" or "tap Esc, then hold it"). Time it from the start of the hold | A progress bar fills, then a chime and "Unlocked. Parent controls are back." Expect about 2 seconds; on a Mac it may take about 3.5 seconds. Record the time |
| 4 | Short Esc tap | Tap Esc once while locked | Still locked. With keyboard lock (Chrome, Edge) the page stays fullscreen. Elsewhere the tap may leave fullscreen; the level then drops to Play only (see step 6) |
| 5a | Esc with Ctrl or Alt | Hold Ctrl+Esc for 2 seconds, then Alt+Esc | Unlocks, as a plain Esc hold does, unless the OS takes the chord first (on Windows outside Strong, Ctrl+Esc may open Start). Record what happened |
| 5b | Cmd in the way (Mac, iPad with keyboard) | Hold Cmd+Esc; then start a plain Esc hold and press Cmd during it | No unlock. The page says "Let go of Cmd, then …". After letting go of Cmd, a plain Esc hold unlocks |
| 6 | Fullscreen lost | Leave fullscreen without unlocking: a short Esc tap where that works, a swipe down on iPad, F11, or the browser's menu. Smash at once, then wait 4 seconds and press a key or tap | Still locked. The level drops to Play only with "Fullscreen was closed. A key press or tap brings it back after a few seconds." Keys still smash, but fullscreen does not come back for about 4 seconds. The first key or tap after that restores fullscreen and the level |
| 7a | Corner hold | Hold the button in the top right corner for 2 seconds (finger or mouse) | Unlocks |
| 7b | Corner, sliding off | Start holding the corner, slide off it, keep holding | The bar disappears; still locked |
| 8 | Corner, then Unlock, with VoiceOver, TalkBack or switch control | Turn on the screen reader or switch control. Activate the corner button once, wait | The screen reader says "The Unlock button is coming up…". About 2.5 seconds later an **Unlock** button appears elsewhere and gets focus ("Press the Unlock button to unlock."). Activating it unlocks. It disappears after 15 seconds, or on any key or a touch elsewhere |
| 9 | Keyboard idle releases the pointer | Chrome or Edge on a computer, keyboard lock granted: while locked, press a key, then click with the mouse. The cursor disappears and so does the corner button. Then leave the keyboard alone for 20 seconds | After 20 seconds without a key the cursor and the corner button come back. A key press, then a click, hides them again |
| 10 | Keyboard disconnects | While locked, unplug the keyboard or turn off its Bluetooth | Never stuck: within 20 seconds the cursor and the corner button are back (step 9), and the corner unlocks. On touch devices the corner is there all along |
| 11 | Permission prompts | Watch for a browser prompt about keyboard or pointer lock, on the first lock and after a reload. Try allowing and refusing | Recorded. While it waits, the page says "Waiting for the browser to allow keyboard lock". Refused: still playable and unlockable, at a lower level |
| 12 | Reload while locked | Cmd+R or Ctrl+R, F5; then reload from the browser menu or pull to refresh if reachable | The shortcuts do nothing where the browser lets a page block them. The browser may ask whether to leave the page. After a reload the page is still locked but not fullscreen; the first key or tap brings fullscreen back; the Esc hold works at once |
| 13 | Back and tab close | Back button or gesture, Alt+Left or Cmd+[; then close the tab or window (Cmd+W, Ctrl+W, or the close button) | Back stays on the page, still locked. Closing asks "Leave site?" or similar (browsers may skip this if the page was not used yet) |
| 14 | Sound on first press | Open the page fresh, press one key or tap once | The very first press makes a sound. Ambient sound, if on in Preferences, starts after that press |
| 15 | Offline launch | With the real service worker (section 1), open the page once online and wait a few seconds. Close it, turn the network off (or stop the server), open it again from the tab or the installed app | It loads and plays offline |
| 16 | Update on next launch | Make a visible change (for example the "Press any key" text in `web/index.html`), rebuild and restart the server while the app is open. Keep playing; then close every BabySmash tab and window and open it again | Nothing changes during play or while locked. The new version shows after you close and reopen; if the first reopen still shows the old one, close and reopen once more. Undo the change afterwards |

## 5. When a level or text proves wrong

- **The level is wrong for a platform** (for example Strong shown, but Alt+Tab gets out): change `capturesSystemKeys` in `web/platform.js`, which decides where a granted keyboard lock counts as capturing system keys. If the OS or browser was detected wrongly, fix `detectPlatform` in the same file.
- **The detail text, tip or unlock instructions are wrong**: change `describeLock` and its helpers at the end of `web/lock.js`.
- **Cmd or another key spoils the Esc hold where it shouldn't, or the other way round**: `metaSpoilsEscHold` in `web/platform.js`.

Update the matching tests in `web/test/platform.test.mjs` and `web/test/lock.test.mjs`, then run `npm run web:test`.
