// Baby Lock for the web build: every lock, fullscreen and "keep the baby in" API call lives
// here. app.js only renders the status this module reports.
//
// A web page cannot block everything, so the controller does three things:
//   1. asks for the strongest lock the browser has (feature detection, never UA sniffing),
//   2. reports the level it actually got, and lowers it the moment the browser takes it away,
//   3. never traps the parent: unlocking is synchronous and waits on no browser API.
//
// State machine (see createBabyLock):
//   unlocked --lock()/restore()--> locked --unlock(), once--> unlocked
//   While locked, fullscreen is: waiting -> requesting -> active -> lost -> requesting ...
//   A refused fullscreen is asked for again on the next key press or tap. A lost one too, but
//   only after REENGAGE_QUIET_MS: in plain fullscreen the browser swallows the Esc that leaves
//   it (Chrome and Safari never dispatch it; Firefox hides Esc while fullscreen), so the
//   parent unlocks with "tap Esc, then hold it", and the hold must find the page still out of
//   fullscreen. Esc itself never asks for fullscreen.
//   Unlock paths: Esc held for UNLOCK_HOLD_MS (not with Cmd, see metaRule); the corner button held as long;
//   the corner button pressed and then the Unlock button that appears (for switch and
//   screen-reader users, who cannot press and hold); or the browser leaving fullscreen while
//   Esc is down and has been for BROWSER_ESC_MIN_MS (its own long-Esc exit under keyboard
//   lock). All end in unlock(), which runs at most once per lock.
//
// Everything the controller touches is injected (window, document, navigator, clock), so
// web/test/lock.test.mjs can drive it without a browser.

/** How long the parent holds Esc or the corner button to unlock. */
export const UNLOCK_HOLD_MS = 2000;
/**
 * With Esc under keyboard lock, the browser leaves fullscreen by itself after a long Esc hold
 * (1.5s in Chromium), which is before our own timer. A fullscreen exit while Esc is down and
 * has been for at least this long is therefore the parent unlocking, not the baby escaping.
 * Once Esc is released the exit no longer counts: nothing then tells it from any other loss.
 */
export const BROWSER_ESC_MIN_MS = 1000;
/**
 * After fullscreen or pointer lock is lost without an unlock, nothing asks for them again for
 * this long, whatever the baby presses. It is the parent's window to press Esc again, with
 * the page out of fullscreen so that the key reaches it.
 */
export const REENGAGE_QUIET_MS = 4000;
/** After a press on the corner button, the Unlock button appears this much later... */
export const CONFIRM_WAIT_MS = 2500;
/** ...and stays this long, unless a key or a touch elsewhere takes it away first. */
export const CONFIRM_WINDOW_MS = 15000;
/**
 * A locked pointer hides the corner button, which leaves Esc as the only way out. With no real
 * key event for this long there may be no keyboard in reach any more: the pointer is released
 * and the corner button comes back, until a key is pressed again.
 */
export const KEY_IDLE_MS = 20000;
/** How long status.metaInTheWay stays up after Cmd got in the way of an Esc hold. */
export const META_NOTICE_MS = 4000;
/** A fullscreen or pointer lock request that has not settled after this long may be retried. */
export const REQUEST_STALE_MS = 3000;
/** sessionStorage key for the lock intent, so a reload comes back locked. */
export const LOCK_STORAGE_KEY = "babysmash-baby-lock";

/** Marks the history entry that absorbs the Back button while locked. */
const TRAP_KEY = "babysmashLock";

/** Events with a default action that would let the baby out of, or mess up, the page. */
const BLOCKED_EVENTS = [
  "contextmenu",
  "wheel", // ctrl+wheel and pinch zoom, and two-finger swipe navigation
  "gesturestart", // Safari pinch and rotate
  "gesturechange",
  "gestureend",
  "dragstart",
  "selectstart",
  "touchmove", // scrolling, pull-to-refresh, pinch zoom
];

/**
 * @typedef {"strong" | "partial" | "play-only"} LockLevel
 * @typedef {"unsupported" | "waiting" | "requesting" | "refused" | "lost"} FullscreenReason
 * @typedef {"esc-hold" | "touch-hold" | "browser-esc" | "confirm" | "api"} UnlockReason
 * @typedef {{
 *   locked: boolean,
 *   level: LockLevel | null,          // what is in force right now; null while unlocked
 *   expected: LockLevel,              // the best this browser can do, from feature detection
 *   fullscreen: boolean,
 *   fullscreenSupported: boolean,
 *   keyboard: "api" | "fullscreen" | "pending" | "none",
 *   keyboardSupported: boolean,
 *   secure: boolean,
 *   reason: FullscreenReason | null,  // why a locked page is not fullscreen
 *   pointerLocked: boolean,
 *   wakeLock: boolean,
 *   hold: { source: "esc" | "touch", startedAt: number, durationMs: number } | null,
 *   confirm: { ready: boolean } | null, // corner button pressed; ready: Unlock button is live
 *   metaInTheWay: boolean,            // Cmd just refused or cancelled an Esc hold
 * }} LockStatus
 */

/** Runs fn, swallowing a synchronous throw and a rejected promise alike. */
function quiet(fn) {
  try {
    const result = fn();
    if (result && typeof result.then === "function") result.then(undefined, () => undefined);
    return result;
  } catch {
    return undefined;
  }
}

function isEscape(event) {
  return event.key === "Escape" || event.key === "Esc" || event.code === "Escape";
}

function isMetaKey(event) {
  return event.key === "Meta" || event.key === "OS";
}

/**
 * @param {{
 *   window?: any, document?: any, navigator?: any, storage?: any,
 *   now?: () => number,
 *   setTimeout?: (fn: () => void, ms: number) => any,
 *   clearTimeout?: (id: any) => void,
 *   systemKeys?: boolean | (() => boolean),
 *   metaRule?: boolean | (() => boolean),
 *   onChange?: (status: LockStatus) => void,
 *   onUnlock?: (why: UnlockReason) => void,
 * }} [options] systemKeys: a granted keyboard lock captures system keys on this platform
 *   (platform.js capturesSystemKeys). Without it the level never reads Strong. A function is
 *   asked each time, for a platform that is refined after start.
 *   metaRule: the Cmd key spoils an Esc hold on this platform (platform.js metaSpoilsEscHold):
 *   macOS delivers no key-up for other keys while Cmd is down. Defaults to true, the safe side.
 */
export function createBabyLock(options = {}) {
  const win = options.window ?? globalThis.window;
  const doc = options.document ?? win.document;
  const nav = options.navigator ?? win.navigator;
  const storage = "storage" in options ? options.storage : quiet(() => win.sessionStorage);
  const now = options.now ?? (() => win.performance.now());
  const setTimer = options.setTimeout ?? ((fn, ms) => win.setTimeout(fn, ms));
  const clearTimer = options.clearTimeout ?? ((id) => win.clearTimeout(id));
  const systemKeys = () =>
    Boolean(typeof options.systemKeys === "function" ? quiet(options.systemKeys) : options.systemKeys);
  const metaRule = () =>
    (typeof options.metaRule === "function" ? quiet(options.metaRule) : options.metaRule) !== false;
  const onChange = options.onChange ?? (() => undefined);
  const onUnlock = options.onUnlock ?? (() => undefined);

  let locked = false;
  /** Bumped on every lock and unlock; async work from an older session must not touch state. */
  let session = 0;

  /** @type {FullscreenReason} */
  let reason = "waiting";
  /** Fullscreen state as last observed, to tell a change from a repeated event. */
  let fsSeen = false;
  /** @type {{ startedAt: number, optionRead: boolean, promised: boolean } | null} the request in flight */
  let fsRequest = null;
  /** @type {{ startedAt: number, optionRead: boolean, promised: boolean } | null} most recent request */
  let fsLastRequest = null;
  /** Every request with no answer yet, including stale ones a newer request replaced. */
  const fsOpen = new Set();
  /** A fullscreen that arrives now was asked for by a lock that has ended: leave it again. */
  let fsStray = false;
  /** False once { keyboardLock: "browser" } has proved to make requests fail, for this lock. */
  let fsOptionUsable = true;
  /** The last request carrying the option failed, and no plain request has answered since. */
  let fsOptionFailed = false;
  /** The current fullscreen was entered by a request whose keyboardLock option the browser read. */
  let fsOptionActive = false;
  /** No fullscreen or pointer lock request before this time (see REENGAGE_QUIET_MS). */
  let quietUntil = 0;

  /** @type {"none" | "pending" | "granted" | "denied"} navigator.keyboard.lock() outcome */
  let kbApi = "none";
  let kbCall = 0;

  /**
   * source "touch" is the corner button, whatever kind of pointer presses it.
   * @type {{ source: "esc" | "touch", pointerId: any, pointerType: any, startedAt: number, timer: any } | null}
   */
  let hold = null;
  /** @type {{ timer: any } | null} up while status.metaInTheWay is, with the timer that ends it */
  let metaNotice = null;
  /** @type {{ ready: boolean, timer: any } | null} corner button pressed, Unlock button due */
  let confirm = null;
  /** @type {any} the corner button and the Unlock button, once app.js has handed them over */
  let corner = null;
  /** @type {any} */
  let confirmButton = null;
  /** pointerId -> pointerType of the pointers that are down, as seen by the window. */
  const downTypes = new Map();

  /** @type {any} WakeLockSentinel */
  let wake = null;
  /** @type {object | null} */
  let wakeRequest = null;

  /** A mouse has been used since locking. */
  let mouseSeen = false;
  /** A real key press has been seen on this page, so there is a keyboard to press Esc on. */
  let keySeen = false;
  /** When the last real key event arrived (see KEY_IDLE_MS). */
  let lastKeyAt = -Infinity;
  /** When the pointer was last locked: the idle time counts from there at the earliest. */
  let ptrSince = 0;
  /** @type {any} */
  let idleTimer;
  /** Pointer lock state as last observed, to tell a loss from a repeated event. */
  let ptrSeen = false;
  /** @type {{ startedAt: number } | null} */
  let pointerRequest = null;

  /** @type {Array<[any, string, Function, any]>} listeners that exist only while locked */
  let layers = [];

  // ---- Feature detection. Getters are wrapped: a hostile or half-implemented API must not
  // ---- break unlock.

  const root = () => doc.documentElement;
  const fsSupported = () =>
    Boolean(quiet(() => typeof root().requestFullscreen === "function" && doc.fullscreenEnabled !== false));
  const fsActive = () => Boolean(quiet(() => doc.fullscreenElement));
  const kbSupported = () => Boolean(quiet(() => typeof nav.keyboard.lock === "function"));
  const pointerLocked = () => Boolean(quiet(() => doc.pointerLockElement));
  const secure = () => quiet(() => win.isSecureContext) !== false;
  const hidden = () => quiet(() => doc.visibilityState) === "hidden";
  /**
   * False only when the browser says outright that there is no user activation. Asking for
   * fullscreen without it fails, and Chromium logs a console error each time.
   */
  const activationOk = () => quiet(() => nav.userActivation?.isActive) !== false;
  const inQuiet = () => now() < quietUntil;
  const within = (element, node) => Boolean(element && node && quiet(() => element.contains(node)));
  const inCorner = (node) => within(corner, node);

  fsSeen = fsActive();
  ptrSeen = pointerLocked();

  // ---- Status

  /** @returns {LockStatus} */
  function status() {
    const fullscreen = fsActive();
    const fullscreenSupported = fsSupported();
    const keyboardSupported = kbSupported();
    const captures = systemKeys();
    /** @type {LockStatus["keyboard"]} */
    let keyboard = "none";
    if (locked) {
      if (kbApi === "granted") keyboard = "api";
      else if (fullscreen && fsOptionActive) keyboard = "fullscreen";
      else if (kbApi === "pending") keyboard = "pending";
    }
    /** @type {LockLevel | null} */
    let level = null;
    if (locked) {
      // Strong needs all three: the lock was granted, fullscreen is really on (keyboard lock
      // does nothing outside it), and the OS lets the browser see system keys.
      if (!fullscreen) level = "play-only";
      else level = keyboard === "api" && captures ? "strong" : "partial";
    }
    return {
      locked,
      level,
      expected: !fullscreenSupported ? "play-only" : keyboardSupported && captures ? "strong" : "partial",
      fullscreen,
      fullscreenSupported,
      keyboard,
      keyboardSupported,
      secure: secure(),
      reason: locked && !fullscreen ? (fullscreenSupported ? reason : "unsupported") : null,
      pointerLocked: pointerLocked(),
      wakeLock: Boolean(wake),
      hold: hold
        ? { source: hold.source, startedAt: hold.startedAt, durationMs: UNLOCK_HOLD_MS }
        : null,
      confirm: confirm ? { ready: confirm.ready } : null,
      metaInTheWay: locked && metaNotice !== null,
    };
  }

  function report(error) {
    quiet(() => (win.reportError ? win.reportError(error) : win.console?.error?.(error)));
  }

  /** A failing renderer must never stop the state machine, least of all during unlock. */
  function emit() {
    try {
      onChange(status());
    } catch (error) {
      report(error);
    }
  }

  // ---- Lock intent across reloads

  function remember(on) {
    quiet(() => (on ? storage.setItem(LOCK_STORAGE_KEY, "1") : storage.removeItem(LOCK_STORAGE_KEY)));
  }

  function remembered() {
    return quiet(() => storage.getItem(LOCK_STORAGE_KEY)) === "1";
  }

  // ---- Keyboard lock and fullscreen

  /**
   * navigator.keyboard.lock() (Chromium). Never awaited: it can sit behind a permission prompt,
   * and waiting would spend the user gesture that requestFullscreen() needs.
   */
  function requestKeyboardLock() {
    if (!kbSupported()) return;
    const call = ++kbCall;
    const mine = session;
    const current = () => call === kbCall && mine === session && locked;
    // A second lock() replaces the first, so a grant we already hold stays reported until
    // the new call says otherwise.
    if (kbApi !== "granted") kbApi = "pending";
    const denied = () => {
      kbApi = "denied";
      // Without keyboard lock, pointer lock would hide Esc from the page (see requestPointerLock).
      dropPointerLock();
    };
    let promise;
    try {
      // No key list: lock every key, Esc included, so one Esc press no longer leaves
      // fullscreen and the browser asks for a long hold instead.
      promise = nav.keyboard.lock();
    } catch {
      denied();
      return;
    }
    Promise.resolve(promise).then(
      () => {
        if (!current()) return;
        kbApi = "granted";
        emit();
      },
      () => {
        if (!current()) return;
        denied();
        emit();
      },
    );
  }

  function requestFullscreen(withOption) {
    const request = { startedAt: now(), optionRead: false, promised: false };
    /** @type {any} */
    const fsOptions = { navigationUI: "hide" };
    if (withOption) {
      // Safari 26.4+ and Firefox 151+ take { keyboardLock: "browser" }. A browser converts
      // only the dictionary members it knows, so whether this getter runs tells us if the
      // option exists. Chromium ignores it; there navigator.keyboard.lock() did the job.
      Object.defineProperty(fsOptions, "keyboardLock", {
        enumerable: true,
        get() {
          request.optionRead = true;
          return "browser";
        },
      });
    }
    fsRequest = request;
    fsLastRequest = request;
    fsOpen.add(request);
    // Bounded: requests that never answer must not pile up over a long session.
    if (fsOpen.size > 16) fsOpen.delete(fsOpen.values().next().value);
    reason = "requesting";
    let promise;
    try {
      promise = root().requestFullscreen(fsOptions);
    } catch (error) {
      promise = Promise.reject(error);
    }
    // No promise (very old engines): fullscreenchange, or staleness, ends the request.
    if (!promise || typeof promise.then !== "function") return;
    request.promised = true;
    promise.then(
      () => settleFullscreen(request, null),
      (error) => settleFullscreen(request, error ?? new Error("fullscreen refused")),
    );
  }

  function settleFullscreen(request, error) {
    fsOpen.delete(request);
    // Only the request in flight may change anything. lock(), unlock(), a newer request and
    // an arriving fullscreen all clear or replace fsRequest, so a late answer stops here.
    if (fsRequest !== request) return;
    fsRequest = null;
    if (!error) {
      // fullscreenchange normally got here first; this covers a browser that resolves early.
      fullscreenChanged();
      // Resolved, yet not fullscreen: believe the document, not the promise.
      if (locked && !fsActive()) reason = "refused";
      emit();
      return;
    }
    if (request.optionRead) {
      // The option may be the problem, or fullscreen as such: every fullscreen failure is a
      // TypeError, so the error cannot say. Ask without the option next; fullscreenChanged()
      // drops the option, for this lock, if that works.
      fsOptionFailed = true;
      // Fall through at once. The rejection came back within the same gesture, so user
      // activation is normally still there; if not, the next key or tap asks.
      if (!fsActive() && activationOk() && !inQuiet()) {
        requestFullscreen(false);
        emit();
        return;
      }
    } else {
      // Plain fullscreen failed too, so the option was not the problem. It gets another go.
      fsOptionFailed = false;
    }
    if (!fsActive()) reason = "refused";
    emit();
  }

  /** Needs user activation: call only from a gesture handler (or lock(), which is one). */
  function engage(force) {
    if (!locked || !fsSupported()) return;
    if (fsActive() && !force) return;
    // One request at a time, but a request that never settles must not block the next try.
    if (fsRequest && now() - fsRequest.startedAt < REQUEST_STALE_MS) return;
    if (!activationOk()) return;
    // Order from the Keyboard Lock spec: lock first, then fullscreen, both in this same task.
    requestKeyboardLock();
    requestFullscreen(fsOptionUsable && !fsOptionFailed);
    emit();
  }

  /** Self-healing: a key press or tap while locked brings a lost fullscreen back. */
  function reengage() {
    // Not during an unlock hold: the parent is on the way out, and re-entering fullscreen
    // under a held Esc would only fight them. And not right after a loss: see quietUntil.
    if (!locked || hold || inQuiet()) return;
    engage(false);
  }

  /**
   * The browser's own long-Esc exit, as far as a page can tell: fullscreen ended while an
   * unmodified Esc is down, has been for a second, and the page is visible. A hold that has
   * ended (key-up, blur, a Meta key) proves nothing any more, so a later exit keeps the lock.
   */
  function browserHeldEsc() {
    return Boolean(
      hold && hold.source === "esc" && now() - hold.startedAt >= BROWSER_ESC_MIN_MS && !hidden(),
    );
  }

  function fullscreenChanged() {
    const active = fsActive();
    if (active === fsSeen) return;
    fsSeen = active;
    if (active) {
      // Engines that return no promise answer with this event only.
      for (const request of fsOpen) if (!request.promised) fsOpen.delete(request);
    }
    if (!locked) {
      // A request from a lock that has ended was granted late. Nobody is asking for
      // fullscreen now, unless the parent pressed Fullscreen since (then fsStray is off).
      if (active && fsStray) quiet(() => doc.exitFullscreen());
      emit();
      return;
    }
    if (active) {
      fsRequest = null;
      // Firefox hides the Esc key-up while fullscreen (unless keys are locked), so an Esc
      // hold could no longer be seen to end.
      if (hold && hold.source === "esc" && kbApi !== "granted") endHold("esc");
      if (inQuiet()) {
        // Nothing is asked for during the quiet time, so this is an old request granted
        // late. Leave again: the parent's Esc must find the page out of fullscreen. That
        // exit is then a loss like any other, with its own quiet time. It cannot go round
        // for ever: a request is granted once, and none is made while it is quiet.
        quiet(() => doc.exitFullscreen());
        emit();
        return;
      }
      // Only a real change gets here. Locking a page that was already fullscreen proves
      // nothing about the option, and leaves this false.
      fsOptionActive = Boolean(fsLastRequest?.optionRead);
      if (fsOptionFailed) {
        // Fullscreen failed with the option and worked without it: the option is the problem.
        fsOptionFailed = false;
        if (!fsOptionActive) fsOptionUsable = false;
      }
      emit();
      return;
    }
    fsOptionActive = false;
    if (browserHeldEsc()) {
      // The browser's long-Esc exit beat our timer. That was the parent: unlock, or they
      // would be left in a locked page that the next key press drags back to fullscreen.
      unlock("browser-esc");
      return;
    }
    // Anything else (a short Esc tap, a swipe, F11, the browser's own reasons) is not an
    // unlock. Stay locked, report the lower level, and leave the parent time to press Esc.
    reason = "lost";
    quietUntil = now() + REENGAGE_QUIET_MS;
    // Chromium drops pointer lock together with fullscreen. Anywhere else, do it here:
    // outside fullscreen a locked pointer would hide Esc from the page.
    dropPointerLock();
    emit();
  }

  // ---- Unlock holds (Esc, or the corner button)

  /**
   * @param {"esc" | "touch"} source "touch" is the corner button
   * @param {any} [pointerId] corner: only the same pointer can end the hold
   * @param {string} [pointerType] corner: defaults to the type the window saw go down
   */
  function beginHold(source, pointerId = null, pointerType = undefined) {
    if (!locked || hold) return false;
    clearMetaNotice();
    const mine = {
      source,
      pointerId,
      pointerType: pointerType || downTypes.get(pointerId) || null,
      startedAt: now(),
      timer: undefined,
    };
    hold = mine;
    mine.timer = setTimer(() => {
      if (hold === mine) unlock(source === "esc" ? "esc-hold" : "touch-hold");
    }, UNLOCK_HOLD_MS);
    emit();
    return true;
  }

  /**
   * Ends the hold without unlocking. With a source, only a hold of that source ends, and a
   * corner hold only for the pointer that began it, so other fingers cannot cancel it.
   * @param {"esc" | "touch"} [source]
   * @param {any} [pointerId]
   */
  function endHold(source, pointerId = null) {
    const ending = hold;
    if (!ending) return false;
    if (source && ending.source !== source) return false;
    if (source === "touch" && pointerId !== null && ending.pointerId !== pointerId) return false;
    hold = null;
    quiet(() => clearTimer(ending.timer));
    emit();
    return true;
  }

  function clearMetaNotice() {
    const was = metaNotice;
    if (!was) return false;
    metaNotice = null;
    quiet(() => clearTimer(was.timer));
    return true;
  }

  /** Cmd got in the way of an Esc hold: say so for a while (the UI's live region shows it). */
  function noteMetaInTheWay() {
    clearMetaNotice();
    const mine = { timer: undefined };
    metaNotice = mine;
    mine.timer = setTimer(() => {
      if (metaNotice === mine && clearMetaNotice()) emit();
    }, META_NOTICE_MS);
    emit();
  }

  // ---- Corner button, then Unlock button (switch and screen-reader users cannot press and hold)

  function disarm() {
    const was = confirm;
    if (!was) return false;
    confirm = null;
    quiet(() => clearTimer(was.timer));
    return true;
  }

  /**
   * One discrete activation of the corner button (a click, however it was produced). The
   * Unlock button appears CONFIRM_WAIT_MS later, somewhere else on the screen, and stays for
   * CONFIRM_WINDOW_MS. Any key press, and any touch or click outside the two buttons, takes
   * it away again. Unlocking this way therefore takes two different targets hit in order
   * with nothing in between, which mashing hands do not produce.
   * @returns {boolean} true if the lock is on and the Unlock button is on its way
   */
  function pressCorner() {
    if (!locked) return false;
    disarm();
    const mine = { ready: false, timer: undefined };
    confirm = mine;
    mine.timer = setTimer(() => {
      if (confirm !== mine) return;
      mine.ready = true;
      mine.timer = setTimer(() => {
        if (confirm === mine && disarm()) emit();
      }, CONFIRM_WINDOW_MS);
      emit();
    }, CONFIRM_WAIT_MS);
    emit();
    return true;
  }

  /**
   * One activation of the Unlock button.
   * @returns {boolean} true if this unlocked
   */
  function confirmUnlock() {
    if (!locked || !confirm?.ready) return false;
    return unlock("confirm");
  }

  /**
   * Hands over the corner button and the Unlock button. A hold on the corner ends when the
   * pointer lifts, is cancelled, or leaves the button. Touch pointers are captured by the
   * element they land on, so without releasing that capture no pointerleave would fire for a
   * finger that slides away; moves are hit-tested as well (see onPointerMove), for browsers
   * that keep the capture anyway.
   */
  function wireCorner(cornerElement, confirmElement = null) {
    corner = cornerElement;
    confirmButton = confirmElement;
    const on = (element, type, handler) => quiet(() => element.addEventListener(type, handler));
    on(cornerElement, "pointerdown", (event) => {
      if (event.button > 0) return;
      quiet(() => event.preventDefault());
      quiet(() => cornerElement.releasePointerCapture(event.pointerId));
      beginHold("touch", event.pointerId, event.pointerType);
    });
    // A lift or a cancel is seen by the window (endPointer), wherever it lands.
    on(cornerElement, "pointerleave", (event) => endHold("touch", event.pointerId));
    on(cornerElement, "click", () => pressCorner());
    if (confirmElement) on(confirmElement, "click", () => confirmUnlock());
  }

  // ---- Optional layers. Each one fails quietly and is released on unlock.

  function requestWakeLock() {
    if (!locked || wakeRequest) return;
    if (wake && !wake.released) return;
    wake = null;
    if (hidden()) return;
    if (!quiet(() => typeof nav.wakeLock.request === "function")) return;
    const mine = session;
    const request = {};
    wakeRequest = request;
    const done = () => {
      if (wakeRequest === request) wakeRequest = null;
    };
    let promise;
    try {
      promise = nav.wakeLock.request("screen");
    } catch {
      done();
      return;
    }
    Promise.resolve(promise).then((sentinel) => {
      done();
      if (!sentinel) return;
      if (!locked || mine !== session) {
        // Unlocked while the request was pending: do not keep the screen awake.
        quiet(() => sentinel.release());
        return;
      }
      wake = sentinel;
      // The browser releases the lock itself when the tab is hidden.
      quiet(() =>
        sentinel.addEventListener("release", () => {
          if (wake !== sentinel) return;
          wake = null;
          emit();
        }),
      );
      emit();
    }, done);
  }

  function releaseWakeLock() {
    const sentinel = wake;
    wake = null;
    wakeRequest = null;
    if (sentinel) quiet(() => sentinel.release());
  }

  /**
   * Pointer lock keeps a mouse cursor off browser menus, tabs and OS hot corners. It also
   * costs the parent the mouse, and in most browsers the Esc key: Esc then leaves pointer
   * lock and the page never sees it. So the pointer is locked only while all of this holds:
   *   - a mouse has been used since locking;
   *   - a real key press has been seen on this page, so there is a keyboard to unlock with
   *     (a mouse-only parent keeps the cursor, and the corner button it can reach);
   *   - navigator.keyboard.lock() was granted and the page is fullscreen: only then does
   *     Esc still reach the page while the pointer is locked.
   */
  const pointerWanted = () => locked && mouseSeen && keySeen && kbApi === "granted" && fsActive();

  /** Needs user activation (Chromium), and not the one requestFullscreen() just used up. */
  function requestPointerLock() {
    if (!pointerWanted() || pointerLocked() || inQuiet() || hold) return;
    if (!quiet(() => typeof root().requestPointerLock === "function")) return;
    if (pointerRequest && now() - pointerRequest.startedAt < REQUEST_STALE_MS) return;
    if (!activationOk()) return;
    const request = { startedAt: now() };
    pointerRequest = request;
    const done = () => {
      if (pointerRequest === request) pointerRequest = null;
    };
    try {
      const promise = root().requestPointerLock();
      if (promise && typeof promise.then === "function") promise.then(done, done);
    } catch {
      done();
    }
  }

  /**
   * Runs while the pointer is locked. Without a real key event for KEY_IDLE_MS the pointer is
   * given back, so the corner button shows again, and is not taken until a key is pressed.
   * Our own release: no quiet time, and fullscreen and the level stay as they are.
   */
  function watchKeys() {
    quiet(() => clearTimer(idleTimer));
    idleTimer = undefined;
    if (!locked || !pointerLocked()) return;
    const left = Math.max(lastKeyAt, ptrSince) + KEY_IDLE_MS - now();
    if (left > 0) {
      idleTimer = setTimer(watchKeys, left);
      return;
    }
    keySeen = false;
    dropPointerLock();
    emit();
  }

  /** Our own release: not a loss, so no quiet time follows. */
  function dropPointerLock() {
    if (!pointerLocked()) return;
    ptrSeen = false;
    quiet(() => doc.exitPointerLock());
  }

  function pointerLockChanged() {
    pointerRequest = null;
    const lockedNow = pointerLocked();
    const was = ptrSeen;
    ptrSeen = lockedNow;
    // The parent is on the corner button (holding it, by mouse or finger) or on the way to
    // the Unlock button. A locked pointer would hide the one and put the other out of reach.
    const unlocking = Boolean((hold && hold.source === "touch") || confirm);
    if (lockedNow && (!pointerWanted() || unlocking)) {
      // Granted late: asked for by a lock that has ended (the page never wants pointer lock
      // while unlocked), or its conditions have gone since, or the parent is unlocking.
      // Hand the cursor straight back; the hold goes on. No emit before the browser has
      // answered: for this moment the status would read "pointer locked" and the UI would
      // take the corner button from under the pointer that holds it.
      dropPointerLock();
      if (!pointerLocked()) emit();
      return;
    }
    if (!locked) {
      emit();
      return;
    }
    if (lockedNow) {
      if (!was) ptrSince = now();
      watchKeys();
    }
    // Lost (the browser took it, with or without fullscreen): leave the parent time to
    // press Esc again without a click taking the pointer back first.
    if (was && !lockedNow) quietUntil = now() + REENGAGE_QUIET_MS;
    emit();
  }

  /**
   * One extra history entry absorbs the Back button. The entry is flagged rather than
   * removed on unlock: history.back() is asynchronous and could leave the page, so unlock
   * only clears the flag and the next lock reuses the entry.
   */
  function trapHistory() {
    quiet(() => {
      const history = win.history;
      const state = history.state;
      if (state && typeof state === "object" && TRAP_KEY in state) {
        if (state[TRAP_KEY] !== true) history.replaceState({ ...state, [TRAP_KEY]: true }, "");
      } else {
        history.pushState({ [TRAP_KEY]: true }, "");
      }
    });
  }

  function releaseHistory() {
    quiet(() => {
      const history = win.history;
      const state = history.state;
      if (state && typeof state === "object" && state[TRAP_KEY] === true) {
        history.replaceState({ ...state, [TRAP_KEY]: false }, "");
      }
    });
  }

  // ---- Event handlers (attached only while locked, unless noted)

  /** Permanent, for key-down and key-up. Synthetic events do not count: they prove no keyboard. */
  function noteKey(event) {
    if (event.isTrusted === false) return;
    lastKeyAt = now();
    if (event.type !== "keyup") keySeen = true;
  }

  function onKeyDown(event) {
    if (!locked) return;
    // Swallow whatever the browser lets a page swallow (reload, find, zoom, F-keys...).
    quiet(() => event.preventDefault());
    if (disarm()) emit();
    // macOS delivers no key-up for other keys while Cmd is down, so with Cmd in play an Esc
    // hold could outlive the finger on Esc. End it, and do not start one. Elsewhere the Meta
    // key changes nothing, and Ctrl and Alt never do: a hold is a hold.
    const meta = metaRule() && (isMetaKey(event) || Boolean(event.metaKey));
    if (meta && endHold("esc")) noteMetaInTheWay();
    if (isEscape(event)) {
      if (meta) {
        noteMetaInTheWay();
        return;
      }
      if (hold && hold.source === "esc") {
        // Key repeat. Also a fallback if the timer was throttled.
        if (now() - hold.startedAt >= UNLOCK_HOLD_MS) unlock("esc-hold");
      } else {
        beginHold("esc");
      }
      return; // Esc must never ask for fullscreen.
    }
    reengage();
  }

  function onKeyUp(event) {
    if (!locked) return;
    // Key-up defaults matter too: Alt opens the menu bar, Space clicks a focused button.
    quiet(() => event.preventDefault());
    if (isEscape(event)) endHold("esc");
    else if (metaRule() && (isMetaKey(event) || event.metaKey) && endHold("esc")) noteMetaInTheWay();
  }

  // User activation starts at pointerdown for a mouse, but only at pointerup for touch and
  // pen, so each pointer type asks for fullscreen on the event where it can succeed.
  function onPointerDown(event) {
    if (!locked) return;
    downTypes.set(event.pointerId, event.pointerType);
    const onCorner = inCorner(event.target);
    // A touch anywhere but the two buttons is the baby, or at least not a deliberate unlock.
    if (!onCorner && !within(confirmButton, event.target) && disarm()) emit();
    if (event.pointerType !== "mouse") return;
    mouseSeen = true;
    // A press that starts on the corner or Unlock button is the parent unlocking: taking
    // the pointer or the screen back now would pull the button from under the cursor.
    if (onCorner || within(confirmButton, event.target)) return;
    reengage();
    requestPointerLock();
  }

  /** The window sees every pointer end, also when the corner button no longer does. */
  function endPointer(event) {
    const type = event.pointerType;
    if (
      hold &&
      hold.source === "touch" &&
      hold.pointerId === event.pointerId &&
      (!hold.pointerType || !type || hold.pointerType === type)
    ) {
      endHold("touch", event.pointerId);
    }
    if (downTypes.get(event.pointerId) === type) downTypes.delete(event.pointerId);
  }

  function onPointerUp(event) {
    if (!locked) return;
    endPointer(event);
    if (event.pointerType === "mouse") return;
    if (inCorner(event.target) || within(confirmButton, event.target)) return;
    reengage();
  }

  function onPointerCancel(event) {
    if (locked) endPointer(event);
  }

  /** A pointer holding the corner button that is no longer over it ends the hold. */
  function onPointerMove(event) {
    if (!hold || hold.source !== "touch" || hold.pointerId !== event.pointerId || !corner) return;
    // Under pointer lock the coordinates are frozen and say nothing.
    if (pointerLocked() || typeof event.clientX !== "number") return;
    const under = quiet(() => doc.elementFromPoint(event.clientX, event.clientY));
    if (under === undefined) return;
    if (!inCorner(under)) endHold("touch", event.pointerId);
  }

  function onBlur() {
    // Focus loss also loses the key-up or pointer-up that would end the hold.
    const ended = disarm();
    if (!endHold() && ended) emit();
  }

  function onVisibility() {
    if (hidden()) onBlur();
    else requestWakeLock();
  }

  function onPointerLockError() {
    pointerRequest = null;
  }

  function onBeforeUnload(event) {
    if (!locked) return;
    quiet(() => event.preventDefault());
    quiet(() => {
      event.returnValue = true; // older browsers only prompt when this is set
    });
  }

  function onPopState() {
    if (locked) trapHistory();
  }

  function block(event) {
    quiet(() => event.preventDefault());
  }

  function listen(target, type, handler, listenerOptions) {
    if (!quiet(() => target.addEventListener(type, handler, listenerOptions) ?? true)) return;
    layers.push([target, type, handler, listenerOptions]);
  }

  function attachLayers() {
    // passive: false, because browsers default touch and wheel listeners on the window to
    // passive and would then ignore preventDefault().
    const active = { capture: true, passive: false };
    listen(win, "keydown", onKeyDown, active);
    listen(win, "keyup", onKeyUp, active);
    listen(win, "pointerdown", onPointerDown, true);
    listen(win, "pointerup", onPointerUp, true);
    listen(win, "pointercancel", onPointerCancel, true);
    listen(win, "pointermove", onPointerMove, true);
    // Not capturing: only the window's own blur, not every element's.
    listen(win, "blur", onBlur, false);
    listen(win, "beforeunload", onBeforeUnload, false);
    listen(win, "popstate", onPopState, false);
    listen(doc, "visibilitychange", onVisibility, false);
    listen(doc, "pointerlockerror", onPointerLockError, false);
    for (const type of BLOCKED_EVENTS) listen(win, type, block, active);
  }

  function detachLayers() {
    const attached = layers;
    layers = [];
    for (const [target, type, handler, listenerOptions] of attached) {
      quiet(() => target.removeEventListener(type, handler, listenerOptions));
    }
  }

  // ---- Public transitions

  function begin() {
    locked = true;
    session += 1;
    reason = "waiting";
    kbApi = "none";
    fsOptionActive = false;
    fsOptionFailed = false;
    // A rejection in an earlier lock may have been a one-off: the option gets a fresh start.
    fsOptionUsable = true;
    fsRequest = null;
    mouseSeen = false;
  }

  /**
   * Lock from a user gesture (the Baby Lock button). Fullscreen is requested synchronously,
   * before anything that could use up the gesture.
   * @param {{ pointerType?: string }} [gesture] the click: a mouse click counts as "a mouse is in use"
   */
  function lock(gesture = {}) {
    if (locked) return false;
    begin();
    mouseSeen = gesture?.pointerType === "mouse";
    engage(true);
    remember(true);
    attachLayers();
    trapHistory();
    requestWakeLock();
    emit();
    return true;
  }

  /**
   * After a reload: come back locked if the page was locked. There is no user gesture here,
   * so fullscreen has to wait for the first key press or tap.
   */
  function restore() {
    if (locked || !remembered()) return false;
    begin();
    attachLayers();
    trapHistory();
    requestWakeLock();
    emit();
    return true;
  }

  /**
   * The single way out, for every unlock path. Flips the state first and synchronously, so a
   * second caller (our timer racing the browser's long-Esc exit, or the fullscreenchange that
   * our own exitFullscreen() causes) finds the lock already off. Nothing here is awaited and
   * every browser call is wrapped: a throwing or hanging API cannot keep the page locked.
   * @param {UnlockReason} [why]
   * @returns {boolean} false if the page was not locked
   */
  function unlock(why = "api") {
    if (!locked) return false;
    locked = false;
    session += 1;

    const held = hold;
    hold = null;
    if (held) quiet(() => clearTimer(held.timer));
    disarm();
    clearMetaNotice();
    quiet(() => clearTimer(idleTimer));
    idleTimer = undefined;
    downTypes.clear();
    reason = "waiting";
    fsRequest = null;
    fsOptionActive = false;
    // A request still without an answer may be granted after this. Nobody wants that
    // fullscreen any more (see fullscreenChanged), nor that pointer lock (pointerLockChanged).
    fsStray = fsOpen.size > 0;
    kbApi = "none";
    pointerRequest = null;
    mouseSeen = false;
    quietUntil = 0;

    remember(false);
    detachLayers();
    // Leave fullscreen before dropping the keyboard lock (the order the spec advises), so
    // there is no moment of fullscreen with the keys already free.
    if (fsActive()) quiet(() => doc.exitFullscreen());
    quiet(() => nav.keyboard.unlock());
    dropPointerLock();
    releaseWakeLock();
    releaseHistory();

    emit();
    try {
      onUnlock(why);
    } catch (error) {
      report(error);
    }
    return true;
  }

  /** The parent's plain Fullscreen button. Does nothing while locked. */
  async function setFullscreen(on) {
    if (locked) return fsActive();
    // The parent now decides about fullscreen; a late grant is no longer a stray one.
    fsStray = false;
    try {
      if (on && !fsActive()) await root().requestFullscreen();
      else if (!on && fsActive()) await doc.exitFullscreen();
    } catch {
      // Refused or unsupported: the caller shows the real state, which did not change.
    }
    return fsActive();
  }

  // Permanent listeners. fullscreenchange: the parent's Fullscreen button needs it while
  // unlocked. Both change events: a grant can arrive after unlock and must be handed back.
  quiet(() => doc.addEventListener("fullscreenchange", fullscreenChanged));
  quiet(() => doc.addEventListener("pointerlockchange", pointerLockChanged));
  quiet(() => win.addEventListener("keydown", noteKey, true));
  quiet(() => win.addEventListener("keyup", noteKey, true));

  return {
    status,
    lock,
    restore,
    unlock,
    beginHold,
    endHold,
    pressCorner,
    confirmUnlock,
    wireCorner,
    setFullscreen,
  };
}

// ---------------------------------------------------------------------------
// Wording. Says what the status means for a parent, and never more than the status proves.

const TITLES = { strong: "Strong lock", partial: "Partial lock", "play-only": "Play only" };

/** Phones and tablets, by name or by behaviour (platform.js touchFirst). */
function handheld(platform) {
  return platform.os === "ios" || platform.os === "ipados" || platform.os === "android" || Boolean(platform.touchFirst);
}

const isApple = (os) => os === "ios" || os === "ipados";

function fullscreenMissing(os) {
  if (isApple(os)) {
    return "This browser cannot make a page fullscreen, so swipes, the Home gesture and other apps are not blocked.";
  }
  return "This browser cannot make a page fullscreen, so nothing outside the page is blocked.";
}

function playOnlyDetail(statusReason, os) {
  switch (statusReason) {
    case "unsupported":
      return fullscreenMissing(os);
    case "requesting":
      return "Asking the browser for fullscreen…";
    case "refused":
      return "The browser refused fullscreen. The next key press or tap asks again.";
    case "lost":
      // Not "the next key": nothing asks again for REENGAGE_QUIET_MS after a loss.
      return "Fullscreen was closed. A key press or tap brings it back after a few seconds.";
    default:
      return "Press any key or tap to go fullscreen.";
  }
}

function systemShortcuts(os) {
  switch (os) {
    case "mac":
      return "Cmd+Tab, Spotlight and Mission Control";
    case "windows":
      return "Alt+Tab and the Windows key";
    case "chromeos":
      return "the Overview and Launcher keys";
    default:
      return "Alt+Tab and the Super key";
  }
}

function fullscreenOnlyDetail(platform) {
  const os = platform.os;
  if (isApple(os)) {
    return "Fullscreen only. A swipe down closes it (a tap brings it back after a few seconds), and the Home gesture and app switcher still work.";
  }
  if (handheld(platform)) {
    return "Fullscreen only. A swipe from the edge brings back the system buttons, and they still work.";
  }
  const close = os === "mac" ? "Cmd+W" : "Ctrl+W";
  return `Fullscreen only. One Esc press leaves fullscreen (a key press or tap brings it back after a few seconds), and shortcuts such as ${close}, ${systemShortcuts(os)} still work.`;
}

function strongDetail(os, granted) {
  // "Should": the browser reports the lock as granted; nobody has pressed the keys for us.
  const lead = granted ? "The browser granted keyboard lock" : "This browser can lock the keyboard";
  if (os === "windows") {
    return `${lead}, so Alt+Tab and the Windows key should stay in the page. Ctrl+Alt+Del and the power button still work.`;
  }
  if (os === "chromeos") {
    return `${lead}, so most shortcuts should stay in the page. The power button and some system keys still work.`;
  }
  return `${lead}, so Alt+Tab and the Super key should stay in the page. Some desktop shortcuts and the power button still work.`;
}

function lockedDetail(status, platform) {
  const os = platform.os;
  if (status.level === "play-only") return playOnlyDetail(status.reason, os);
  if (status.level === "strong") return strongDetail(os, status.locked);
  switch (status.keyboard) {
    case "api":
      if (os === "mac") {
        return "Browser shortcuts are captured, but macOS still handles Cmd+Tab, Spotlight and Mission Control.";
      }
      if (handheld(platform)) {
        return "Keyboard shortcuts are captured, but system gestures and buttons still work.";
      }
      return `Browser shortcuts are captured, but system shortcuts such as ${systemShortcuts(os)} may still get through.`;
    case "fullscreen":
      // The fullscreen keyboardLock option. All a page knows is that the browser took the
      // option; what it then holds back differs per browser and version.
      if (handheld(platform)) return fullscreenOnlyDetail(platform);
      return "Leaving fullscreen takes a held Esc in this browser. Which other shortcuts it keeps in the page varies.";
    case "pending":
      return `Waiting for the browser to allow keyboard lock. Until then this is fullscreen only: one Esc press leaves it, and ${systemShortcuts(os)} still work.`;
    default:
      return fullscreenOnlyDetail(platform);
  }
}

/**
 * How to unlock right now. "Hold Esc" is only true where Esc is known to reach the page:
 * outside fullscreen, or in fullscreen under a granted navigator.keyboard.lock(). In any
 * other fullscreen the browser takes the first Esc press to leave fullscreen and the page
 * never sees it, and right after a loss the parent may still be holding that Esc. "Tap, then
 * hold" works in every case.
 */
function unlockHow(status, platform) {
  const escReachesPage = status.fullscreen ? status.keyboard === "api" : status.reason !== "lost";
  let esc = escReachesPage ? "hold Esc for 2 seconds" : "tap Esc, then hold it for 2 seconds";
  // The fullscreen keyboardLock option: a tap does not leave this fullscreen (the detail text
  // says so), and whether the page sees the held Esc differs per browser. If it does not,
  // the hold only closes fullscreen, and a second one unlocks.
  if (status.fullscreen && status.keyboard === "fullscreen") {
    esc = "hold Esc for 2 seconds, and once more if that only closes fullscreen";
  }
  // Cmd spoiled the last try (createBabyLock metaRule): that is what the parent needs to hear.
  if (status.metaInTheWay) return `Let go of Cmd, then ${esc}.`;
  // The corner button is hidden while the pointer is locked: the cursor could not reach it.
  if (status.pointerLocked) return `To unlock: ${esc}.`;
  if (handheld(platform)) {
    return `To unlock: hold the button in the top right corner for 2 seconds. With a keyboard: ${esc}.`;
  }
  return `To unlock: ${esc}, or hold the button in the top right corner for 2 seconds.`;
}

function tipFor(level, status, platform) {
  const os = platform.os;
  if (isApple(os)) {
    return "Tip: Guided Access (Settings, Accessibility) pins this page until you triple-click the side or Home button.";
  }
  if (os === "android") {
    return "Tip: app pinning (Settings, Security) stops Home and Recents from leaving this page.";
  }
  if (platform.touchFirst && (os === "linux" || os === "unknown")) {
    // A phone or tablet that does not say what it is: Android's desktop mode reports itself
    // as Linux. Not for Chrome OS, where a tablet has no app pinning to offer.
    return "Tip: on Android, app pinning (Settings, Security) stops Home and Recents from leaving this page.";
  }
  if (os === "mac") {
    return "Tip: the BabySmash desktop app also blocks Cmd+Tab and Spotlight.";
  }
  const desktop = os === "windows" || os === "linux" || os === "chromeos";
  if (desktop && !platform.touchFirst && level !== "strong" && status.secure && !status.keyboardSupported) {
    return "Tip: Chrome and Edge can capture more keys on this system.";
  }
  return "";
}

/**
 * HTTPS is worth mentioning only where it would add something: a desktop Chromium, which has
 * navigator.keyboard.lock() but only shows it to pages loaded securely.
 */
function httpsWouldHelp(status, platform) {
  if (status.secure || status.keyboardSupported || !status.fullscreenSupported) return false;
  if (platform.engine !== "chromium" || handheld(platform)) return false;
  return ["windows", "linux", "chromeos", "mac"].includes(platform.os);
}

/**
 * Text for the UI. While locked it describes the level in force; while unlocked, the level
 * this browser is expected to reach (a lower bound from feature detection, labelled as such
 * by the caller).
 * @param {LockStatus} status
 * @param {{ os?: string, engine?: string, touchFirst?: boolean }} [platform]
 * @returns {{ level: LockLevel, title: string, detail: string, tip: string, how: string }}
 *   how: the way to unlock, for the live region; while unlocked, what it will be once locked
 */
export function describeLock(status, platform = {}) {
  const os = platform.os ?? "unknown";
  const where = { os, engine: platform.engine ?? "unknown", touchFirst: Boolean(platform.touchFirst) };
  /** @type {LockStatus} */
  const shown = status.locked
    ? status
    : {
        ...status,
        locked: false,
        level: status.expected,
        fullscreen: status.fullscreenSupported,
        keyboard: status.keyboardSupported ? "api" : "none",
        reason: status.fullscreenSupported ? null : "unsupported",
        pointerLocked: false,
      };
  const level = shown.level ?? "play-only";
  let detail = !status.locked && level === "play-only" ? fullscreenMissing(os) : lockedDetail(shown, where);
  if (httpsWouldHelp(status, where)) {
    detail += " Over HTTPS this browser can also lock the keyboard; this page was loaded over plain HTTP.";
  }
  return { level, title: TITLES[level], detail, tip: tipFor(level, shown, where), how: unlockHow(shown, where) };
}
