// BabySmash web: plain-DOM port of src/routes/+page.svelte and its dialogs.
// Shared logic comes from src/lib (type-stripped into ./lib by web/build.mjs).
// CSP: DOM nodes and textContent only, never HTML strings or style attributes; burst
// variables go through style.setProperty.

import {
  playSmash,
  playUnlockChime,
  setAmbient,
  setAmbientPaused,
  setVolume,
  unlockAudio,
} from "./lib/audio.js";
import { burstFromKey, burstFromPointer, keySeed } from "./lib/smash.js";
import {
  applyPreferences,
  loadPreferences,
  resolveMode,
  savePreferences,
} from "./lib/preferences.js";
import { getTheme, THEMES } from "./lib/themes.js";
import { SOUNDSCAPES } from "./lib/soundscapes.js";
import { createBabyLock, describeLock } from "./lock.js";
import {
  capturesSystemKeys,
  describePlatform,
  detectPlatform,
  metaSpoilsEscHold,
  readFormFactors,
} from "./platform.js";
import { registerServiceWorker, setupInstall } from "./pwa.js";

const MAX_BURSTS = 40;
const BURST_LIFETIME_MS = 2200;
const IDLE_STATUS = "Press any key — or poke the screen!";
const MODIFIER_KEYS = ["Shift", "Control", "Alt", "Meta", "CapsLock"];

/** @param {string} id */
const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));

const el = {
  stage: $("stage"),
  brand: $("brand"),
  status: $("status"),
  playfield: $("playfield"),
  unlockBar: $("unlock-bar"),
  unlockIcon: $("unlock-icon"),
  unlockCorner: $("unlock-corner"),
  unlockConfirm: $("unlock-confirm"),
  lockInfo: $("lock-info"),
  lockHow: $("lock-how"),
  lockFacts: $("lock-facts"),
  lockLevel: $("lock-level"),
  lockDetail: $("lock-detail"),
  lockTip: $("lock-tip"),
  lockExpectLevel: $("lock-expect-level"),
  lockExpectDetail: $("lock-expect-detail"),
  controls: $("controls"),
  minimize: $("minimize"),
  lockButton: $("lock-button"),
  fullscreenButton: $("fullscreen-button"),
  prefsButton: $("prefs-button"),
  aboutButton: $("about-button"),
  error: $("error"),
  installButton: $("install-button"),
  installHint: $("install-hint"),
  reopen: $("reopen"),
  prefsDialog: /** @type {HTMLDialogElement} */ ($("prefs-dialog")),
  aboutDialog: /** @type {HTMLDialogElement} */ ($("about-dialog")),
  aboutVersion: $("about-version"),
  aboutCopyright: $("about-copyright"),
  aboutSystem: $("about-system"),
  aboutBrowser: $("about-browser"),
  aboutCopy: $("about-copy"),
  modeGroup: $("mode-group"),
  themeGroup: $("theme-group"),
  ambienceGroup: $("ambience-group"),
  volume: /** @type {HTMLInputElement} */ ($("volume")),
};

// ---------------------------------------------------------------------------
// State

const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");
let preferences = loadPreferences();
let systemDark = darkQuery.matches;
let error = "";
// A new error re-opens a minimised panel (it may be the parent's only hint);
// minimising again dismisses that error until a different one appears.
let dismissedError = "";


// Baby Lock: lock.js owns the state machine and every browser API; this file renders the
// status it reports. platform only picks wording and tips, never which API is called.
let platform = detectPlatform(navigator);
/** @type {string[]} filled in by readFormFactors(), which only answers asynchronously */
let formFactors = [];
const lock = createBabyLock({
  // A function: the platform is refined after start (see redetectPlatform).
  systemKeys: () => capturesSystemKeys(platform),
  metaRule: () => metaSpoilsEscHold(platform),
  onChange: renderLock,
  onUnlock: onUnlocked,
});
let lockStatus = lock.status();
let babyLocked = lockStatus.locked;
let fullscreen = lockStatus.fullscreen;
// The Install button and Safari steps; hidden while Baby Lock is on (renderPanel).
const install = setupInstall({
  button: el.installButton,
  hint: el.installHint,
  platform: () => platform,
  isLocked: () => babyLocked,
});
/** Shown in the live region for a few seconds after unlocking. */
let unlockNotice = "";
let unlockNoticeTimer = 0;
/** Hide the on-screen lock instructions after the parent has had time to read them. */
const LOCK_INFO_HIDE_MS = 5000;
let lockInfoTimer = 0;

const theme = () => getTheme(preferences.theme);
const soundscape = () => SOUNDSCAPES[preferences.theme];
const panelOpen = () => !preferences.panelCollapsed || (error !== "" && error !== dismissedError);
const dialogOpen = () => el.prefsDialog.open || el.aboutDialog.open;

function setStatus(text) {
  el.status.textContent = text;
}

function setError(text) {
  error = text;
  el.error.textContent = text;
  el.error.hidden = text === "";
  renderPanel();
}

// ---------------------------------------------------------------------------
// Preferences

/** Re-applies everything derived from preferences (the Svelte $effects). */
function renderPreferences() {
  applyPreferences(preferences, systemDark);
  setVolume(preferences.volume);
  // Takes effect once a gesture has unlocked audio; until then it's just recorded.
  setAmbient(preferences.ambience ? soundscape().ambient : null);
  el.unlockIcon.textContent = theme().unlockIcon;
  el.unlockCorner.textContent = theme().unlockIcon;
  renderPrefsDialog();
  renderPanel();
}

function updatePreferences(next) {
  // Dialog clicks skip the page's pointer handler, so unlock audio here too:
  // this runs inside the click, which satisfies the autoplay policy.
  unlockAudio();
  preferences = next;
  savePreferences(next);
  renderPreferences();
}

function setRadio(button, checked) {
  button.setAttribute("aria-checked", String(checked));
  button.classList.toggle("active", checked);
}

function buildThemeCards() {
  for (const t of THEMES) {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "theme-card";
    card.setAttribute("role", "radio");
    card.dataset.theme = t.id;
    card.dataset.themeOption = t.id;
    const preview = document.createElement("span");
    preview.className = "preview";
    preview.setAttribute("aria-hidden", "true");
    preview.textContent = t.preview;
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = t.name;
    card.append(preview, name);
    el.themeGroup.append(card);
  }
}

function renderPrefsDialog() {
  const resolved = resolveMode(preferences.mode, systemDark);
  for (const b of el.modeGroup.querySelectorAll("[data-mode-option]")) {
    setRadio(b, b.dataset.modeOption === preferences.mode);
  }
  for (const b of el.themeGroup.querySelectorAll("[data-theme-option]")) {
    setRadio(b, b.dataset.themeOption === preferences.theme);
    // Cards preview their theme in the current light/dark mode.
    b.dataset.mode = resolved;
  }
  for (const b of el.ambienceGroup.querySelectorAll("[data-ambience-option]")) {
    setRadio(b, (b.dataset.ambienceOption === "on") === preferences.ambience);
  }
  el.volume.value = String(Math.round(preferences.volume * 100));
}

// Lets the parent hear a theme (or a new volume) without leaving the dialog.
function previewSound(themeId = preferences.theme) {
  playSmash(Math.floor(Math.random() * 1000), SOUNDSCAPES[themeId].voice);
}

function wirePrefsDialog() {
  el.modeGroup.addEventListener("click", (event) => {
    const b = event.target.closest("[data-mode-option]");
    if (b) updatePreferences({ ...preferences, mode: b.dataset.modeOption });
  });
  el.themeGroup.addEventListener("click", (event) => {
    const b = event.target.closest("[data-theme-option]");
    if (!b) return;
    updatePreferences({ ...preferences, theme: b.dataset.themeOption });
    previewSound(b.dataset.themeOption);
  });
  el.ambienceGroup.addEventListener("click", (event) => {
    const b = event.target.closest("[data-ambience-option]");
    if (b) updatePreferences({ ...preferences, ambience: b.dataset.ambienceOption === "on" });
  });
  el.volume.addEventListener("input", () => {
    updatePreferences({ ...preferences, volume: Number(el.volume.value) / 100 });
  });
  el.volume.addEventListener("change", () => previewSound());
}

// ---------------------------------------------------------------------------
// Dialogs (native <dialog>: focus trapping, Esc to close, inert backdrop)

function wireDialog(dialog) {
  for (const b of dialog.querySelectorAll("[data-close]")) {
    b.addEventListener("click", () => dialog.close());
  }
  // A click on the backdrop targets the dialog element itself.
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
}

// The parent can't reach these buttons while locked.
function openPreferences() {
  if (!babyLocked && !dialogOpen()) el.prefsDialog.showModal();
}

function openAbout() {
  if (babyLocked || dialogOpen()) return;
  const { system, browser } = describePlatform(detectPlatform());
  el.aboutSystem.textContent = system;
  el.aboutBrowser.textContent = browser;
  el.aboutDialog.showModal();
}

/** Plain-text dump for bug reports, in the same layout as the desktop app's. */
async function copyAboutDetails() {
  const lines = [`BabySmash ${el.aboutVersion.textContent}`, el.aboutCopyright.textContent];
  for (const section of el.aboutDialog.querySelectorAll("section")) {
    lines.push("", `${section.querySelector("h3")?.textContent}:`);
    const values = section.querySelectorAll("dd");
    section.querySelectorAll("dt").forEach((label, i) => {
      lines.push(`  ${label.textContent}: ${values[i].textContent}`);
    });
  }
  try {
    await navigator.clipboard.writeText(lines.join("\n"));
    el.aboutCopy.textContent = "Copied!";
    window.setTimeout(() => (el.aboutCopy.textContent = "Copy details"), 1500);
  } catch {
    // The clipboard can be unavailable (permissions, plain http); ignore.
  }
}

function closeDialogs() {
  if (el.prefsDialog.open) el.prefsDialog.close();
  if (el.aboutDialog.open) el.aboutDialog.close();
}

// ---------------------------------------------------------------------------
// Controls panel

function renderPanel() {
  const open = panelOpen();
  const controlsHidden = babyLocked || !open;
  const reopenHidden = babyLocked || open;
  el.controls.classList.toggle("hidden", controlsHidden);
  el.controls.inert = controlsHidden;
  el.reopen.classList.toggle("hidden", reopenHidden);
  el.reopen.inert = reopenHidden;
  el.stage.classList.toggle("locked", babyLocked);
  el.brand.classList.toggle("dim", babyLocked);
  el.fullscreenButton.textContent = fullscreen ? "Exit Fullscreen" : "Fullscreen";
  install.render();
}

function setPanelCollapsed(panelCollapsed) {
  if (panelCollapsed) dismissedError = error;
  updatePreferences({ ...preferences, panelCollapsed });
  // Move focus with the panel so keyboard users don't land on an inert element.
  if (panelCollapsed) el.reopen.focus();
  else el.controls.querySelector("button.primary")?.focus();
}

// ---------------------------------------------------------------------------
// Bursts

/** @param {import("./lib/smash.js").SmashBurst} burst */
function spawnBurst(burst) {
  const node = document.createElement("div");
  node.className = `burst ${burst.emoji ? "shape-emoji" : `shape-${burst.shape}`}`;
  node.style.setProperty("--x", `${burst.x}%`);
  node.style.setProperty("--y", `${burst.y}%`);
  node.style.setProperty("--c", burst.color);
  node.style.setProperty("--s", `${burst.size}px`);
  node.style.setProperty("--r", `${burst.rotate}deg`);
  if (burst.emoji) {
    const emoji = document.createElement("span");
    emoji.className = "emoji";
    emoji.textContent = burst.emoji;
    node.append(emoji);
    if (burst.label) {
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.textContent = burst.label;
      node.append(badge);
    }
  } else {
    const label = document.createElement("span");
    label.textContent = burst.label;
    node.append(label);
  }
  el.playfield.append(node);
  while (el.playfield.childElementCount > MAX_BURSTS) el.playfield.firstElementChild?.remove();
  window.setTimeout(() => node.remove(), BURST_LIFETIME_MS);
}

// ---------------------------------------------------------------------------
// Baby Lock and fullscreen

let holdRaf = 0;

function setUnlockProgress(progress) {
  el.unlockBar.hidden = progress <= 0;
  el.unlockBar.style.setProperty("--p", String(progress));
}

/** Animates the unlock bar for as long as lock.js reports a hold. */
function renderHold() {
  if (!lockStatus.hold) {
    if (holdRaf) cancelAnimationFrame(holdRaf);
    holdRaf = 0;
    setUnlockProgress(0);
    return;
  }
  if (holdRaf) return;
  const tick = () => {
    const hold = lockStatus.hold;
    if (!hold) {
      holdRaf = 0;
      return;
    }
    // A sliver above zero, so the bar shows from the first frame.
    const progress = (performance.now() - hold.startedAt) / hold.durationMs;
    setUnlockProgress(Math.min(1, Math.max(0.01, progress)));
    holdRaf = requestAnimationFrame(tick);
  };
  tick();
}

/**
 * The live region (#lock-how). It is the one text that says how to unlock, it stays fully
 * visible while locked (the header is dimmed and the controls are hidden), and it is only
 * rewritten when the wording changes, so a screen reader is not interrupted on every key.
 */
function renderLockHow(status, info) {
  let text = unlockNotice;
  if (status.locked) {
    if (status.confirm) {
      text = status.confirm.ready ? "Press the Unlock button to unlock." : "The Unlock button is coming up…";
    } else {
      text = `Baby Lock is on. ${info.how}`;
    }
  }
  if (el.lockHow.textContent !== text) el.lockHow.textContent = text;
}

/** Renders whatever lock.js reports: the level actually in force, never the one hoped for. */
function renderLock(status) {
  const confirmWasReady = Boolean(lockStatus.confirm?.ready);
  const enteredLock = status.locked && !babyLocked;
  const exitedLock = !status.locked && babyLocked;
  lockStatus = status;
  babyLocked = status.locked;
  fullscreen = status.fullscreen;

  if (enteredLock) {
    window.clearTimeout(lockInfoTimer);
    el.lockInfo.classList.toggle("dismissed", false);
    lockInfoTimer = window.setTimeout(() => {
      if (babyLocked) el.lockInfo.classList.toggle("dismissed", true);
    }, LOCK_INFO_HIDE_MS);
  } else if (exitedLock) {
    window.clearTimeout(lockInfoTimer);
    el.lockInfo.classList.toggle("dismissed", false);
  }

  // Stops overscroll, pull-to-refresh and pinch zoom while locked (see style.css).
  document.documentElement.classList.toggle("baby-locked", babyLocked);

  const info = describeLock(status, platform);
  if (babyLocked) {
    el.lockLevel.textContent = info.title;
    el.lockLevel.dataset.level = info.level;
    el.lockDetail.textContent = info.detail;
    el.lockTip.textContent = info.tip;
    el.lockTip.hidden = info.tip === "";
  } else {
    el.lockExpectLevel.textContent = `Expected in this browser: ${info.title}.`;
    el.lockExpectDetail.textContent = [info.detail, info.how, info.tip].filter(Boolean).join(" ");
  }
  el.lockFacts.hidden = !babyLocked;
  renderLockHow(status, info);

  // The corner button is for every device: a parent with only a mouse or only a touch
  // screen has no Esc key. Not while the pointer is locked, when no cursor could reach it.
  el.unlockCorner.hidden = !babyLocked || status.pointerLocked;
  const confirmReady = babyLocked && Boolean(status.confirm?.ready);
  el.unlockConfirm.hidden = !confirmReady;
  // Focus goes to the Unlock button when it appears, so a screen reader or a switch scan
  // starts there. Keys cannot press it: lock.js swallows every key while locked.
  if (confirmReady && !confirmWasReady) el.unlockConfirm.focus({ preventScroll: true });

  if (babyLocked) {
    if (!status.hold) setStatus("Baby Lock on");
    else setStatus(status.hold.source === "esc" ? "Keep holding Esc…" : "Keep holding…");
  }
  renderHold();
  renderPanel();
}

/**
 * Detection again, with whatever has been learned since start: the form factors, or a
 * primary pointer that changed (a tablet docked to a keyboard, a laptop folded flat).
 */
function redetectPlatform() {
  platform = detectPlatform(navigator, { formFactors });
  renderLock(lock.status());
}

function lockNow(event) {
  setError("");
  closeDialogs();
  // Synchronous on purpose: lock.js must ask for fullscreen inside this click.
  lock.lock({ pointerType: event.pointerType });
}

/** Runs once per unlock, whichever path got there first (see lock.js). */
function onUnlocked() {
  playUnlockChime();
  setStatus("Unlocked — parent controls are back");
  // For a screen reader too: the status line above is not a live region.
  unlockNotice = "Unlocked. Parent controls are back.";
  window.clearTimeout(unlockNoticeTimer);
  unlockNoticeTimer = window.setTimeout(() => {
    unlockNotice = "";
    renderLock(lock.status());
  }, 4000);
  renderLock(lock.status());
}

async function toggleFullscreen(next = !fullscreen) {
  setError("");
  const on = await lock.setFullscreen(next);
  renderLock(lock.status());
  if (!babyLocked) setStatus(on ? "Fullscreen" : "Windowed");
}

// ---------------------------------------------------------------------------
// Input

function onKeyDown(event) {
  unlockAudio();

  // Let an open dialog handle its own keys (Tab, Space, Esc to close).
  if (dialogOpen()) return;

  // Mirror the desktop app's Cmd/Ctrl+, Preferences shortcut.
  if (!babyLocked && event.key === "," && (event.metaKey || event.ctrlKey)) {
    event.preventDefault();
    openPreferences();
    return;
  }

  if (event.key === "Escape") {
    // While locked, Esc belongs to the parent: lock.js times the 2 second unlock hold.
    // Unlocked, Esc leaves fullscreen if on.
    if (!babyLocked && fullscreen) {
      event.preventDefault();
      void toggleFullscreen(false);
    }
    return;
  }

  // While locked, lock.js swallows the key's default action (its listeners are attached
  // only then); here the key just smashes.

  // Ignore lone modifier keys for visuals.
  if (MODIFIER_KEYS.includes(event.key)) return;

  spawnBurst(burstFromKey(event.key, theme()));
  playSmash(keySeed(event.key), soundscape().voice);
  if (!babyLocked) setStatus("Smash!");
}

function onPointer(event) {
  if (event.target instanceof Element && event.target.closest("[data-controls]")) return;
  unlockAudio();
  let x = event.clientX;
  let y = event.clientY;
  if (document.pointerLockElement) {
    // Under pointer lock the cursor is frozen, so every click would land on the same spot.
    x = (0.12 + Math.random() * 0.76) * window.innerWidth;
    y = (0.14 + Math.random() * 0.62) * window.innerHeight;
  }
  spawnBurst(burstFromPointer(x, y, theme()));
  playSmash(Math.floor(x + y), soundscape().voice);
  if (!babyLocked) setStatus("Poke!");
}

// ---------------------------------------------------------------------------
// Start

buildThemeCards();
wirePrefsDialog();
wireDialog(el.prefsDialog);
wireDialog(el.aboutDialog);

el.minimize.addEventListener("click", () => setPanelCollapsed(true));
el.reopen.addEventListener("click", () => setPanelCollapsed(false));
el.lockButton.addEventListener("click", lockNow);
el.fullscreenButton.addEventListener("click", () => void toggleFullscreen());
el.prefsButton.addEventListener("click", openPreferences);
el.aboutButton.addEventListener("click", openAbout);
el.aboutCopy.addEventListener("click", () => void copyAboutDetails());

darkQuery.addEventListener("change", (event) => {
  systemDark = event.matches;
  renderPreferences();
});

// The ways out that need no Esc key: hold the corner button for 2 seconds, or press it and
// then the Unlock button. lock.js owns the rules (which pointer ends a hold, what disarms).
lock.wireCorner(el.unlockCorner, el.unlockConfirm);

readFormFactors(navigator).then((list) => {
  if (list.length === 0) return;
  formFactors = list;
  redetectPlatform();
});
window.matchMedia("(pointer: coarse)").addEventListener("change", redetectPlatform);

window.addEventListener("keydown", onKeyDown, true);
window.addEventListener("pointerdown", onPointer);
document.addEventListener("visibilitychange", () => setAmbientPaused(document.hidden));

renderPreferences();
renderLock(lock.status());
// A reload while locked comes back locked. Fullscreen needs a gesture, so lock.js asks for
// it again on the first key press or tap; the Esc hold works straight away.
lock.restore();
// Offline play: sw.js caches this build once the page has loaded.
registerServiceWorker();
