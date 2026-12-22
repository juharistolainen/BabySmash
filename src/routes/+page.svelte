<script lang="ts">
  import { onMount, tick } from "svelte";
  import {
    unlockAudio,
    playSmash,
    playUnlockChime,
    setAmbient,
    setAmbientPaused,
    setVolume,
  } from "$lib/audio";
  import { burstFromKey, burstFromPointer, keySeed, type SmashBurst } from "$lib/smash";
  import {
    applyBabyLock,
    applyFullscreen,
    fetchMacosKeyboardLockStatus,
    isNeedsAccessibility,
    isTauri,
    lockErrorMessage,
    onBlockedKey,
    onOpenAboutMenu,
    onOpenPreferencesMenu,
    openAccessibilitySettings,
    readStoredBabyLock,
    writeStoredBabyLock,
    type MacosKeyboardLockStatus,
  } from "$lib/babyLock";
  import {
    applyPreferences,
    loadPreferences,
    resolveMode,
    savePreferences,
    type Preferences,
  } from "$lib/preferences";
  import { getTheme } from "$lib/themes";
  import { SOUNDSCAPES } from "$lib/soundscapes";
  import PreferencesDialog from "$lib/PreferencesDialog.svelte";
  import AboutDialog from "$lib/AboutDialog.svelte";

  const MAX_BURSTS = 40;
  const UNLOCK_HOLD_MS = 2000;

  let bursts = $state<SmashBurst[]>([]);
  let babyLocked = $state(false);
  let fullscreen = $state(false);
  let status = $state("Press any key — or poke the screen!");
  let unlockProgress = $state(0);
  let error = $state("");
  let needsAccessibility = $state(false);
  let lockStatus = $state<MacosKeyboardLockStatus | null>(null);
  let inTauri = $state(false);
  let statusPoll: ReturnType<typeof setInterval> | null = null;

  const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");
  let preferences = $state<Preferences>(loadPreferences());
  let systemDark = $state(darkQuery.matches);
  let prefsOpen = $state(false);
  let aboutOpen = $state(false);
  const theme = $derived(getTheme(preferences.theme));
  const resolvedMode = $derived(resolveMode(preferences.mode, systemDark));
  const soundscape = $derived(SOUNDSCAPES[preferences.theme]);

  $effect(() => {
    applyPreferences(preferences, systemDark);
  });

  $effect(() => {
    setVolume(preferences.volume);
  });

  // Takes effect once a gesture has unlocked audio; until then it's just recorded.
  $effect(() => {
    setAmbient(preferences.ambience ? soundscape.ambient : null);
  });

  function updatePreferences(next: Preferences) {
    // Dialog clicks skip the page's pointer handler, so unlock audio here too:
    // this runs inside the click, which satisfies the autoplay policy.
    unlockAudio();
    preferences = next;
    savePreferences(next);
  }

  // The parent can't reach these buttons while locked, but a menu event still could.
  function openPreferences() {
    if (!babyLocked) prefsOpen = true;
  }

  function openAbout() {
    if (!babyLocked) aboutOpen = true;
  }

  let panelEl = $state<HTMLElement | null>(null);
  let reopenEl = $state<HTMLButtonElement | null>(null);
  // A new error re-opens a minimised panel (it may be the parent's only hint);
  // minimising again dismisses that error until a different one appears.
  let dismissedError = $state("");
  const panelOpen = $derived(
    !preferences.panelCollapsed || (error !== "" && error !== dismissedError),
  );

  async function setPanelCollapsed(panelCollapsed: boolean) {
    if (panelCollapsed) dismissedError = error;
    updatePreferences({ ...preferences, panelCollapsed });
    // Move focus with the panel so keyboard users don't land on an inert element.
    await tick();
    if (panelCollapsed) reopenEl?.focus();
    else panelEl?.querySelector<HTMLButtonElement>("button.primary")?.focus();
  }

  let unlockTimer: ReturnType<typeof setTimeout> | null = null;
  let unlockStartedAt = 0;
  let unlockRaf = 0;

  onMount(() => {
    inTauri = isTauri();

    // Fullscreen / decoration changes can remount the webview; restore lock UI.
    if (readStoredBabyLock()) {
      babyLocked = true;
      fullscreen = true;
      status = "Baby Lock on — hold Esc for 2s to unlock";
    }

    void refreshLockStatus();
    statusPoll = setInterval(() => {
      if (babyLocked) void refreshLockStatus();
    }, 3000);

    const onSystemThemeChange = (event: MediaQueryListEvent) => {
      systemDark = event.matches;
    };
    darkQuery.addEventListener("change", onSystemThemeChange);

    const menuUnlisteners: (() => void)[] = [];
    let unmounted = false;
    for (const subscribe of [
      onOpenPreferencesMenu(openPreferences),
      onOpenAboutMenu(openAbout),
      onBlockedKey(smashBlockedKey),
    ]) {
      void subscribe.then((unlisten) => {
        if (unmounted) unlisten();
        else menuUnlisteners.push(unlisten);
      });
    }

    const onKeyDown = (event: KeyboardEvent) => {
      unlockAudio();

      // Let an open dialog handle its own keys (Tab, Space, Esc to close).
      if (prefsOpen || aboutOpen) return;

      // Browser preview has no native menu; mirror its Cmd/Ctrl+, accelerator.
      if (!babyLocked && event.key === "," && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        openPreferences();
        return;
      }

      // Parent unlock: hold Escape for 2 seconds while locked.
      if (event.key === "Escape") {
        if (babyLocked) {
          event.preventDefault();
          event.stopPropagation();
          beginUnlockHold();
          return;
        }
        // Unlocked: Esc toggles fullscreen off if on.
        if (fullscreen) {
          event.preventDefault();
          void toggleFullscreen(false);
        }
        return;
      }

      if (babyLocked) {
        // Swallow chords that would otherwise leave the app / trigger chrome.
        event.preventDefault();
        event.stopPropagation();
      }

      // Ignore lone modifier keys for visuals.
      if (["Shift", "Control", "Alt", "Meta", "CapsLock"].includes(event.key)) {
        return;
      }

      spawnBurst(burstFromKey(event.key, theme));
      playSmash(keySeed(event.key), soundscape.voice);
      status = babyLocked ? "Baby Lock on — hold Esc to unlock" : "Smash!";
    };

    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        cancelUnlockHold();
      }
    };

    const onPointer = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("[data-controls]")) return;
      unlockAudio();
      spawnBurst(burstFromPointer(event.clientX, event.clientY, theme));
      playSmash(Math.floor(event.clientX + event.clientY), soundscape.voice);
      status = "Poke!";
    };

    const onContext = (event: Event) => {
      if (babyLocked) event.preventDefault();
    };

    const onVisibility = () => setAmbientPaused(document.hidden);

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    // Losing focus also loses the Esc release, so end the hold.
    window.addEventListener("blur", cancelUnlockHold);
    window.addEventListener("pointerdown", onPointer);
    window.addEventListener("contextmenu", onContext);
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", cancelUnlockHold);
      window.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("contextmenu", onContext);
      document.removeEventListener("visibilitychange", onVisibility);
      setAmbient(null);
      darkQuery.removeEventListener("change", onSystemThemeChange);
      unmounted = true;
      menuUnlisteners.forEach((unlisten) => unlisten());
      cancelUnlockHold();
      if (statusPoll) clearInterval(statusPoll);
    };
  });

  async function refreshLockStatus() {
    const next = await fetchMacosKeyboardLockStatus();
    lockStatus = next;
    if (!babyLocked || !next?.supported) return;

    // Accessibility revoked mid-lock: fail open so we don't leave a wedged tap.
    if (next.armed && !next.accessibilityGranted) {
      needsAccessibility = true;
      error =
        "Accessibility was turned off — Baby Lock released. Re-enable it in System Settings to lock again.";
      try {
        await applyBabyLock(false);
      } catch {
        // still roll back UI
      }
      writeStoredBabyLock(false);
      babyLocked = false;
      fullscreen = false;
      status = "Press any key — or poke the screen!";
      return;
    }

    if (next.secureInput) {
      status = "Another app is blocking keyboard lock (Secure Input)";
    }
  }

  /** Special keys have no character, so derive a stable look and sound from the code. */
  function smashBlockedKey(code: number) {
    if (!babyLocked) return;
    const key = `${String.fromCharCode(code + 1)} special`;
    spawnBurst(burstFromKey(key, theme));
    playSmash(keySeed(key), soundscape.voice);
  }

  function spawnBurst(burst: SmashBurst) {
    bursts = [...bursts.slice(-(MAX_BURSTS - 1)), burst];
    window.setTimeout(() => {
      bursts = bursts.filter((b) => b.id !== burst.id);
    }, 2200);
  }

  function beginUnlockHold() {
    if (unlockTimer) return;
    unlockStartedAt = performance.now();
    status = "Keep holding Esc…";
    const tick = () => {
      const elapsed = performance.now() - unlockStartedAt;
      unlockProgress = Math.min(1, elapsed / UNLOCK_HOLD_MS);
      if (unlockProgress < 1) {
        unlockRaf = requestAnimationFrame(tick);
      }
    };
    unlockRaf = requestAnimationFrame(tick);
    unlockTimer = setTimeout(() => {
      void setLocked(false);
      playUnlockChime();
      cancelUnlockHold();
      status = "Unlocked — parent controls are back";
    }, UNLOCK_HOLD_MS);
  }

  function cancelUnlockHold() {
    if (unlockTimer) {
      clearTimeout(unlockTimer);
      unlockTimer = null;
    }
    if (unlockRaf) {
      cancelAnimationFrame(unlockRaf);
      unlockRaf = 0;
    }
    unlockProgress = 0;
  }

  async function setLocked(next: boolean) {
    error = "";
    needsAccessibility = false;
    if (next) {
      prefsOpen = false;
      aboutOpen = false;
    }
    // Update UI + persistence before native window ops (webview may remount).
    writeStoredBabyLock(next);
    babyLocked = next;
    fullscreen = next;
    status = next
      ? "Baby Lock on — hold Esc for 2s to unlock"
      : "Unlocked — parent controls are back";
    try {
      await applyBabyLock(next);
      await refreshLockStatus();
    } catch (e) {
      const message = lockErrorMessage(e);
      needsAccessibility = next && isNeedsAccessibility(e);
      error = needsAccessibility
        ? "macOS Accessibility permission is required so Baby Lock can block Spotlight, Mission Control, and quit shortcuts."
        : message;
      // Roll back UI if the shell rejected the lock change.
      writeStoredBabyLock(!next);
      babyLocked = !next;
      fullscreen = !next;
      status = "Press any key — or poke the screen!";
      await refreshLockStatus();
    }
  }

  async function onOpenAccessibilitySettings() {
    error = "";
    try {
      await openAccessibilitySettings();
    } catch (e) {
      error = lockErrorMessage(e);
    }
  }

  async function toggleFullscreen(next = !fullscreen) {
    error = "";
    try {
      await applyFullscreen(next);
      fullscreen = next;
      status = next ? "Fullscreen" : "Windowed";
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }
</script>

<div class="stage" class:locked={babyLocked}>
  <header class="brand" class:dim={babyLocked}>
    <h1>BabySmash</h1>
    <p>{status}</p>
  </header>

  <div class="playfield" aria-label="Smash playfield">
    {#each bursts as burst (burst.id)}
      <div
        class="burst {burst.emoji ? 'shape-emoji' : `shape-${burst.shape}`}"
        style="--x:{burst.x}%; --y:{burst.y}%; --c:{burst.color}; --s:{burst.size}px; --r:{burst.rotate}deg;"
      >
        {#if burst.emoji}
          <span class="emoji">{burst.emoji}</span>
          {#if burst.label}<span class="badge">{burst.label}</span>{/if}
        {:else}
          <span>{burst.label}</span>
        {/if}
      </div>
    {/each}
  </div>

  {#if unlockProgress > 0}
    <div class="unlock-bar" aria-hidden="true">
      <div class="unlock-fill" style="transform: scaleX({unlockProgress})"></div>
      <span class="unlock-icon" style="--p: {unlockProgress}">{theme.unlockIcon}</span>
      <span>Unlocking…</span>
    </div>
  {/if}

  <aside
    bind:this={panelEl}
    class="controls"
    data-controls
    class:hidden={babyLocked || !panelOpen}
    inert={babyLocked || !panelOpen}
    aria-label="Controls"
  >
    <div class="panel-head">
      <span>Grown-up controls</span>
      <button
        type="button"
        class="minimize"
        aria-label="Minimise controls"
        title="Minimise"
        onclick={() => setPanelCollapsed(true)}
      >
        –
      </button>
    </div>
    <button type="button" class="primary" onclick={() => setLocked(true)}>
      Baby Lock
    </button>
    <button type="button" onclick={() => toggleFullscreen()}>
      {fullscreen ? "Exit Fullscreen" : "Fullscreen"}
    </button>
    <div class="row">
      <button type="button" onclick={openPreferences}>Preferences…</button>
      <button type="button" onclick={openAbout}>About</button>
    </div>
    <p class="hint">
      Baby Lock goes fullscreen, stays on top, and blocks OS + webview shortcuts on macOS
      (Accessibility required). Hold <kbd>Esc</kbd> for 2 seconds to unlock.
      {#if !inTauri}
        <br />Browser preview: OS shortcut capture needs `npm run tauri:dev`.
      {/if}
      {#if lockStatus?.supported && !lockStatus.accessibilityGranted}
        <br />Grant <strong>Accessibility</strong> for BabySmash before locking for full shortcut capture.
      {/if}
    </p>
    {#if error}
      <p class="error">{error}</p>
      {#if needsAccessibility}
        <button type="button" class="settings" onclick={() => onOpenAccessibilitySettings()}>
          Open System Settings
        </button>
      {/if}
    {/if}
  </aside>

  <button
    bind:this={reopenEl}
    type="button"
    class="reopen"
    data-controls
    class:hidden={babyLocked || panelOpen}
    inert={babyLocked || panelOpen}
    aria-label="Show controls"
    title="Show controls"
    onclick={() => setPanelCollapsed(false)}
  >
    ⚙️
  </button>
</div>

<PreferencesDialog
  open={prefsOpen}
  {preferences}
  {resolvedMode}
  onchange={updatePreferences}
  onclose={() => (prefsOpen = false)}
/>

<AboutDialog open={aboutOpen} onclose={() => (aboutOpen = false)} />

<style>
  .stage {
    position: fixed;
    inset: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
  }

  .brand {
    position: absolute;
    top: 1.25rem;
    left: 1.5rem;
    z-index: 3;
    pointer-events: none;
    transition: opacity 0.35s ease;
  }

  .brand.dim {
    opacity: 0.35;
  }

  .brand h1 {
    margin: 0;
    font-family: "Fredoka", "Nunito", sans-serif;
    font-size: clamp(2.4rem, 6vw, 4rem);
    font-weight: 700;
    letter-spacing: 0.02em;
    line-height: 1;
    color: var(--ink);
    text-shadow: 0 2px 0 var(--title-shadow);
  }

  .brand p {
    margin: 0.45rem 0 0;
    font-size: 1rem;
    font-weight: 700;
    color: var(--ink-soft);
  }

  .playfield {
    position: absolute;
    inset: 0;
    z-index: 1;
  }

  .burst {
    position: absolute;
    left: var(--x);
    top: var(--y);
    width: var(--s);
    height: var(--s);
    margin-left: calc(var(--s) / -2);
    margin-top: calc(var(--s) / -2);
    display: grid;
    place-items: center;
    color: white;
    font-family: "Fredoka", "Nunito", sans-serif;
    font-size: calc(var(--s) * 0.48);
    font-weight: 700;
    transform: rotate(var(--r)) scale(0.2);
    animation: pop-in 0.45s cubic-bezier(0.2, 1.4, 0.4, 1) forwards,
      drift-out 1.7s ease-in 0.45s forwards;
    filter: drop-shadow(0 8px 14px var(--burst-shadow));
    pointer-events: none;
  }

  .burst span {
    line-height: 1;
  }

  .shape-circle {
    background: var(--c);
    border-radius: 50%;
  }

  .shape-square {
    background: var(--c);
    border-radius: 18%;
  }

  .shape-triangle {
    background: transparent;
    color: var(--c);
    filter: drop-shadow(0 8px 10px var(--burst-shadow));
  }

  .shape-triangle::before {
    content: "";
    position: absolute;
    inset: 8%;
    background: var(--c);
    clip-path: polygon(50% 8%, 92% 88%, 8% 88%);
    border-radius: 8px;
  }

  .shape-triangle span {
    position: relative;
    z-index: 1;
    color: white;
    transform: translateY(12%);
  }

  .shape-star {
    background: var(--c);
    clip-path: polygon(
      50% 4%,
      61% 35%,
      94% 35%,
      67% 57%,
      78% 91%,
      50% 70%,
      22% 91%,
      33% 57%,
      6% 35%,
      39% 35%
    );
  }

  .shape-letter {
    background: var(--c);
    border-radius: 28%;
    box-shadow: inset 0 -6px 0 rgba(0, 0, 0, 0.12);
  }

  .shape-emoji::before {
    content: "";
    position: absolute;
    inset: -6%;
    border-radius: 50%;
    background: radial-gradient(circle, var(--c) 0%, transparent 68%);
    opacity: 0.6;
  }

  .shape-emoji .emoji {
    position: relative;
    font-family: "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif;
    font-size: calc(var(--s) * 0.72);
    font-weight: 400;
  }

  .shape-emoji .badge {
    position: absolute;
    right: -2%;
    bottom: -2%;
    min-width: calc(var(--s) * 0.34);
    height: calc(var(--s) * 0.34);
    padding: 0 0.15em;
    display: grid;
    place-items: center;
    border-radius: 999px;
    background: var(--c);
    box-shadow: inset 0 -3px 0 rgba(0, 0, 0, 0.15);
    font-size: calc(var(--s) * 0.22);
  }

  @keyframes pop-in {
    to {
      transform: rotate(var(--r)) scale(1);
    }
  }

  @keyframes drift-out {
    to {
      opacity: 0;
      transform: rotate(calc(var(--r) + 18deg)) scale(1.15) translateY(-28px);
    }
  }

  .controls {
    position: absolute;
    right: 1.25rem;
    bottom: 1.25rem;
    z-index: 4;
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
    width: min(320px, calc(100vw - 2rem));
    padding: 1rem;
    background: var(--panel);
    border: 2px solid var(--panel-border);
    border-radius: 18px;
    box-shadow: var(--shadow);
    transition: opacity 0.3s ease, transform 0.3s ease;
  }

  .controls.hidden {
    opacity: 0;
    pointer-events: none;
    transform: translateY(12px);
  }

  .panel-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin: -0.25rem -0.25rem 0 0;
    font-size: 0.8rem;
    font-weight: 800;
    color: var(--ink-soft);
  }

  .controls button.minimize {
    width: 2rem;
    height: 2rem;
    padding: 0;
    border-radius: 999px;
    font-size: 1.1rem;
    line-height: 1;
  }

  .reopen {
    position: absolute;
    right: 1.25rem;
    bottom: 1.25rem;
    z-index: 4;
    width: 3rem;
    height: 3rem;
    padding: 0;
    border: 2px solid var(--panel-border);
    border-radius: 999px;
    background: var(--panel);
    box-shadow: var(--shadow);
    font-size: 1.3rem;
    font-family: "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif;
    transition: opacity 0.3s ease, transform 0.3s ease;
  }

  .reopen:hover {
    transform: scale(1.06);
  }

  .reopen.hidden {
    opacity: 0;
    pointer-events: none;
    transform: scale(0.6);
  }

  .controls button {
    border: none;
    border-radius: 12px;
    padding: 0.75rem 1rem;
    font-weight: 800;
    color: var(--ink);
    background: var(--button-bg);
    transition: transform 0.15s ease, background 0.15s ease;
  }

  .controls button:hover {
    transform: translateY(-1px);
    background: var(--button-bg-hover);
  }

  .controls .row {
    display: grid;
    grid-template-columns: 1fr auto;
    gap: 0.65rem;
  }

  .controls button.primary {
    color: white;
    background: linear-gradient(180deg, var(--accent) 0%, var(--accent-deep) 100%);
  }

  .controls button.primary:hover {
    background: linear-gradient(180deg, var(--accent-hover) 0%, var(--accent-deep) 100%);
  }

  .hint {
    margin: 0;
    font-size: 0.82rem;
    line-height: 1.35;
    color: var(--ink-soft);
  }

  .hint kbd {
    display: inline-block;
    padding: 0.05rem 0.35rem;
    border-radius: 6px;
    background: var(--kbd-bg);
    border: 1px solid var(--kbd-border);
    font-family: inherit;
    font-weight: 800;
  }

  .error {
    margin: 0;
    color: var(--danger);
    font-size: 0.85rem;
    font-weight: 700;
  }

  .controls button.settings {
    background: var(--warn-bg);
  }

  .controls button.settings:hover {
    background: var(--warn-bg-hover);
  }

  .unlock-bar {
    position: absolute;
    left: 50%;
    bottom: 2rem;
    z-index: 5;
    transform: translateX(-50%);
    width: min(280px, 70vw);
    padding: 0.75rem 1rem 0.9rem;
    border-radius: 999px;
    background: var(--unlock-bg);
    color: white;
    text-align: center;
    font-weight: 800;
    overflow: hidden;
  }

  .unlock-fill {
    position: absolute;
    inset: 0;
    transform-origin: left center;
    background: linear-gradient(90deg, var(--unlock-a), var(--unlock-b));
    opacity: 0.85;
  }

  .unlock-bar span {
    position: relative;
    z-index: 1;
  }

  /* Inset by 1.1rem each side so the icon isn't clipped by the pill at 0% / 100%. */
  .unlock-bar .unlock-icon {
    position: absolute;
    top: 50%;
    left: calc(1.1rem + var(--p) * (100% - 2.2rem));
    z-index: 2;
    transform: translate(-50%, -50%);
    font-family: "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif;
    font-size: 1.35rem;
    font-weight: 400;
    filter: drop-shadow(0 2px 3px rgba(0, 0, 0, 0.35));
  }

  @media (max-width: 640px) {
    .brand {
      left: 1rem;
      right: 1rem;
    }

    .controls {
      left: 1rem;
      right: 1rem;
      width: auto;
    }
  }
</style>
