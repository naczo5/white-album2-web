// Reader screen: dialogue/narration/choices/stage + backlog + quick menu.

import { audioPreloadStatus, bgmIntroUrl, bgmLoopUrl, bgmSoloUrl, imageUrl, movieUrl, preloadAudio, preloadImage, resolveAudioUrl, seUrl, subtitleUrl, voiceUrl, voiceUrlByKey } from "../engine/assets";
import { clearCaptionForAudio, clearCaptions, seCaptionCues, setCaptionBar, showCaption, voiceCaptionCues } from "../engine/captions";
import { isEventInExecutedRanges } from "../engine/cfg-vm";
import { Router, chapterOfScript } from "../engine/router";
import { displayDate, plainText, renderText, spanize, type TextSpan } from "../engine/text";
import type { BgmData, BnrData, BnrRec, CaptionData, Flags, Position, SaveData, ScenarioEvent } from "../engine/types";
import { effectiveChannelGain, getBrowserStorage, storageKey, writeAutosave } from "../engine/save";
import { newWheelState, normalizeWheelDelta, wheelDirectionGesture, type WheelState } from "../engine/wheel";
import { createTouchTracker, type TouchAction } from "../engine/touch";
import { isFullscreenAvailable, syncWakeLock } from "../engine/pwa";
import { t, type UiKey } from "./i18n";
import { movieCanSkip, moviePlaying, openMovie, preloadMovieAhead } from "./movie";
import { calendarPopupAction, applyShake, clearShake, disposeWeather, hasShakeStop, hasWeatherBackdropReset, hasWeatherStop, hideCalendar, mountWeather, pauseWeather, resolveActiveShake, resolveCalendar, resolveShakeCue, resolveWeather, setWeatherLive, showCalendar } from "./weather";
import { clearBmp, paintBmp, paintBmpPhase, pauseBmp, stageWorldZ } from "./bmp";
import {
  collectTransitionSlice,
  decodeMaskEffect,
  evaluateBackgroundEffect,
  hasUninterruptiblePhase,
  isPhaseUninterruptible,
  maskBiasAndGain,
  needsTransitionSequence,
  planTransitionPhases,
  resolveOverlayClearFadeMs,
  type TransitionPhase,
} from "./transition";
import {
  advanceSceneCamera,
  advanceSceneColour,
  applySceneVfxPhase,
  chromaMatrix,
  DEFAULT_CHROMA,
  reconcileSceneVfx,
  resolveChromaAt,
  sceneCameraBusy,
  sceneColourBlocksAdvance,
  SCENE_FRAME_MS,
  sceneColourMatrix,
  settleSceneCamera,
  settleSceneColour,
  type SceneCameraPose,
  type SceneVfxPlayback,
} from "./scene-vfx";

export interface ReaderSettings {
  textSpeed: number; // chars per second, 0 = instant
  autoDelay: number; // ms after line completes, 0 = off
  voiceVol: number; // 0..1
  /** Sound-effect/ambience gain; engine default se_vol = 195/255. */
  seVol?: number; // 0..1
  bgmVol: number;
  /** Engine master volume `all_vol`; optional in unit test callers (defaults to 1). */
  allVol?: number;
  /** Native movie stream tier (0=720p, 1=480p, 2=360p). */
  movieQuality?: 0 | 1 | 2;
  /** Original `ero_voice` setting: true = play every voice during an
   * EroMode scene; false = mute protagonist in EroMode. Default true. */
  eroVoice?: boolean; // 0..1
  /** Skip mode: "all" skips everything, "read" stops at unread lines. */
  skipRead: boolean;
  /** Developer mode: mechanical labels, tooltips, scene ids. */
  dev?: boolean;
}

let autoTimer: number | null = null;
let typeTimer: number | null = null;

function clearTimers(): void {
  if (autoTimer !== null) {
    clearTimeout(autoTimer);
    autoTimer = null;
  }
  if (typeTimer !== null) {
    clearInterval(typeTimer);
    typeTimer = null;
  }
}

/** True while the reader is the live screen. main.ts flips this on every
 * screen change so Auto/skip can never advance behind a menu. */
let readerLive = false;
export function setReaderLive(live: boolean): void {
  readerLive = live;
  setWeatherLive(live);
  if (!live) {
    cancelActiveTransition();
    transitionCursor = null;
    transitionCompletedFor = null;
    stopSceneColourTimer();
    stopSceneCameraTimer();
    cancelAllLayerEffects();
    sceneVfxDefs?.svg.remove();
    sceneVfxDefs = null;
    // The reader DOM is about to be replaced: stop every presentation loop
    // and drop the (soon-detached) weather canvas.
    cancelTouchGesture();
    syncWakeLock(false);
    clearCaptions();
    captionLineKey = null;
    hideCalendar(typeof document !== "undefined"
      ? document.querySelector(".reader") as HTMLElement | null
      : null);
    clearShake();
    clearBmp();
    disposeWeather();
  }
}

/** Pause Auto and release skip: called when an overlay (backlog, saves,
 * chart, guide, settings) or the title takes the screen. A re-render on
 * return must not resume a half-finished auto-advance. */
export function pauseReader(): void {
  if (activeTransition) {
    const tr = activeTransition;
    const remaining = tr.phases.slice(Math.max(0, tr.phaseIndex - 1));
    cancelActiveTransition();
    stopSettledTransitionAudio(tr, remaining);
    settleRemainingSceneVfx(tr);
    settledBakResetPending = settledBakResetPending || hasRemainingBakWeatherReset(remaining);
    transitionCursor = { script: tr.script, ev: tr.ev };
    transitionCompletedFor = { script: tr.script, ev: tr.ev };
    ambCursor = { script: tr.script, ev: tr.ev };
    seCursor = { script: tr.script, ev: tr.ev };
    vxCursor = { script: tr.script, ev: tr.ev };
    presentationCursor = { script: tr.script, ev: tr.ev };
    stageSeekPending = true;
  }
  stopSceneCameraTimer();
  cancelAllLayerEffects();
  clearAuto();
  if (curHooks && curHooks.skip.active) {
    curHooks.skip.active = false;
    curHooks.onSkipStop();
  }
  // A finger still down when the screen changes must not keep skipping (or
  // fire its release into the next screen).
  cancelTouchGesture();
  syncWakeLock(false);
  // Presentation loops pause with the reader; the next render remounts the
  // weather layer / captions from the loaded position.
  pauseWeather();
  pauseBmp();
  clearCaptions();
  hideCalendar(typeof document !== "undefined"
    ? document.querySelector(".reader") as HTMLElement | null
    : null);
  clearShake();
  continuousShakeKey = null;
}

/** Reset skip state and stop a running typewriter without losing the line
 * (the text is completed in place by the next render's identity check). */
export function resetSkip(): void {
  if (curHooks) curHooks.skip.active = false;
  syncSkipButton(typeof document === "undefined"
    ? null
    : document.querySelector('.reader [data-act="skip"]'), false);
  clearAuto();
}

/** Last (script, event) pair fully painted in the box, plus the HTML used.
 * Re-renders triggered by overlays/settings reuse it so a completed line is
 * never re-typed from character 0 (the "back from backlog retypes" bug). */
let lastPainted: { key: string; full: string; done: boolean } | null = null;

/** Captions / presentation state for the current render. The caption line
 * key distinguishes a re-render of the same line (keep the playing caption)
 * from a line change (clear). */
let currentCaptions: CaptionData | null = null;
let captionLineKey: string | null = null;
/** Last rendered script:event, used to fire transient presentation records
 * (shake) exactly once on a forward step and never on load/backlog re-entry. */
let presentationCursor: { script: string; ev: number } | null = null;
let stageSeekPending = true;
let calendarCursor: { script: string; ev: number; seq: number } | null = null;
let transitionCursor: { script: string; ev: number } | null = null;
let transitionCompletedFor: { script: string; ev: number } | null = null;
interface ActiveTransition {
  script: string;
  ev: number;
  el: HTMLElement;
  hooks: ReaderHooks;
  fullRecs: BnrRec[];
  phases: TransitionPhase[];
  phaseIndex: number;
  timer: number | null;
  waitCleanup: (() => void) | null;
  startedOneShots: Set<number>;
  startedVoiceOneShots: Set<number>;
  prepared: Map<number, AmbCue>;
  hadInlineBgm: boolean;
  /** True when `fullRecs` has no inline `bgm` cues (legacy v1/v2 packs),
   * so `paintBgm` fires on phase 0 instead of waiting until the end. */
  legacyBgm: boolean;
  legacyBgmApplied: boolean;
  /** Index of the first `NB` (`novelHide: hide`) phase, if any, so prior phases
   * preserve the outgoing prose up to and throughout the fade-out. */
  firstHidePhaseIdx: number;
}
let activeTransition: ActiveTransition | null = null;
let settledBakResetPending = false;
let sceneVfxPlayback: SceneVfxPlayback | null = null;
let sceneColourTimer: number | null = null;
let sceneColourStage: HTMLElement | null = null;
let sceneColourOnDone: (() => void) | null = null;
let sceneCameraTimer: number | null = null;
let sceneCameraStage: HTMLElement | null = null;
let sceneCameraOnDone: (() => void) | null = null;
let sceneAmpFilter = "";
let sceneVfxDefs: {
  svg: SVGSVGElement;
  defs: SVGDefsElement;
  backgroundColour: SVGFEColorMatrixElement;
  environmentColour: SVGFEColorMatrixElement;
  chroma: Map<number, SVGFEColorMatrixElement>;
} | null = null;
/** Latest high-confidence EroMode & DemoMode state. */
let currentEro = false;
let currentDemoMode = false;
let currentDemoTicks = 0;
let continuousShakeKey: string | null = null;

/** Forget the painted line (new game, save load, screen jump): the next
 * render must type the line even if the position string repeats. */
export function resetPaintState(): void {
  cancelActiveTransition();
  settledBakResetPending = false;
  transitionCursor = null;
  transitionCompletedFor = null;
  stopSceneColourTimer();
  stopSceneCameraTimer();
  cancelAllLayerEffects();
  sceneVfxPlayback = null;
  currentDemoMode = false;
  currentDemoTicks = 0;
  lastPainted = null;
  textHidden = false;
  novelShowPrePopulatedKey = null;
  warmCursor = null;
  blockedVoice = null;
  clearVoiceGate();
  clearCaptions();
  captionLineKey = null;
  presentationCursor = null;
  stageSeekPending = true;
  calendarCursor = null;
  continuousShakeKey = null;
  clearShake();
  clearBmp();
  hideCalendar(typeof document !== "undefined"
    ? document.querySelector(".reader") as HTMLElement | null
    : null);
}

/** Hide-text ("immersion") state: the dialogue plate and chrome fade out so
 * only the art is visible; any tap/H reveals them again. */
let textHidden = false;
let idleTimer: number | null = null;

/** Trackpad-safe backlog gesture state (one per reader). */
let wheelState: WheelState = newWheelState();

/** The current click/keyboard advance action for the displayed event. */
let advanceHandler: (() => void) | null = null;

/** Frame-size observer (one per reader skeleton). */
let observer: ResizeObserver | null = null;

/** Touch gesture classifier. One instance for the session: the reader
 * skeleton is built once and reused, and only one surface is live at a
 * time. Mouse and pen samples never reach it (see `wireTouchGestures`). */
const touchTracker = createTouchTracker();
/** Pending hold-skip timer, armed from `nextHoldDeadline()`. */
let touchHoldTimer: number | null = null;
/** Track active/recent touch pointers so mobile long-press `contextmenu`
 * suppresses the OS menu without triggering desktop right-click hide-text. */
let activeTouchPointers = new Set<number>();
let lastTouchAt = -Infinity;

// .AMP color-grade LUTs (sepia/nega/night/...) mapped to CSS filters.
// Unknown filters render unfiltered (logged once in console).
const FILTER_CSS: Record<string, string> = {
  sepia: "sepia(1)",
  sepia2: "sepia(0.7)",
  nega: "invert(1)",
  night: "brightness(0.65) saturate(0.8)",
  evening: "sepia(0.45) hue-rotate(-15deg)",
  indoor: "sepia(0.2)",
  blue: "hue-rotate(190deg) saturate(0.7)",
  blue2: "hue-rotate(190deg) saturate(0.5)",
  green: "hue-rotate(90deg) saturate(0.6)",
  red: "hue-rotate(-50deg) saturate(0.8)",
};

export interface ReaderHooks {
  router: Router;
  save: SaveData;
  /** Asset-free demo: draw the original snow scene behind the placeholder
   * script instead of an empty "no backdrop" stage. */
  demo?: boolean;
  settings: ReaderSettings;
  /** Shared mutable skip state: main.ts flips `active` on Ctrl down/up and
   * the reader reads it live — a snapshot boolean went stale between
   * renders and made Ctrl-skip a no-op (and forced re-renders that
   * restarted the typewriter mid-line = the "flicker"). */
  skip: { active: boolean };
  /** BYOA timed captions (voice by manifest key, SE by numeric id). Optional:
   * a pack without captions compiles and plays exactly as before. */
  captions?: CaptionData | null;
  /** Gallery unlock hook: the CG id of a shown grp/v overlay (`h` ids are
   * stored as `1_000_000 + cgId`, the Sys.sav Region B index). Idempotent. */
  onCg?: (id: number) => void;
  movieSeen?: (flag: number) => boolean;
  onMovieComplete?: (flag: number) => void;
  onChange(): void;
  open(screen: string): void;
  notify(msg: string): void;
  /** Explicit quick-save / quick-load actions (Q.Save / Q.Load). */
  quickSave?(): void;
  quickLoad?(): void;
  /** Called when read-mode skip halts on an unread line (main clears Ctrl). */
  onSkipStop(): void;
  /** Called on manual reader input (click, wheel-down, right-click) so
   * toggle-skip can be cancelled like the original engine. */
  onManualInput?(): void;
  /** Mobile long-press hold-to-skip: `true` when a stationary touch started
   * skipping, `false` when it ended (lift, drag, second finger, teardown).
   * main.ts folds this into the same skip state Ctrl/Shift drive. */
  onTouchHoldSkip?(active: boolean): void;
}

export interface ReaderKeyInput {
  key: string;
  code: string;
  repeat: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  movieMode: boolean;
  textHidden: boolean;
  hasChoices: boolean;
  /** Focus is inside a text input / select / textarea. */
  focusedInput: boolean;
  /** Focus is on any button, link, input, select, textarea, or [role='button']. */
  focusedControl: boolean;
  /** Focus is specifically on a `.choices .choice-btn` element. */
  focusedChoice: boolean;
}

export type ReaderKeyAction =
  | { type: "fullscreen" }
  | { type: "toggle-text" }
  | { type: "restore-text" }
  | { type: "skip-hold-on" }
  | { type: "skip-toggle" }
  | { type: "advance" }
  | { type: "backlog" }
  | { type: "choice-pick"; index: number }
  | { type: "choice-move"; delta: -1 | 1 };

/** Map `1`–`9` (top row or numpad) to a 0-based choice index, or `null`. */
export function choiceIndexForKey(key: string, code: string): number | null {
  const m = /^(?:Digit|Numpad)([1-9])$/.exec(code);
  if (m) return Number(m[1]) - 1;
  if (/^[1-9]$/.test(key)) return Number(key) - 1;
  return null;
}

/** Pure reader keyboard action resolver (test-pinned, DOM-free). Mirrors
 * WA2_jp.exe keybindings (Enter/Space/PageDown advance, Ctrl hold / Shift
 * toggle skip, H/Esc/Backspace hide text, PageUp backlog, 1–9 and Up/Down
 * for choices, Alt+Enter fullscreen). */
export function resolveReaderKey(input: ReaderKeyInput): ReaderKeyAction | null {
  const { key, code, repeat, altKey, ctrlKey, metaKey, movieMode, textHidden, hasChoices, focusedInput, focusedControl, focusedChoice } = input;
  const isEnter = code === "Enter" || key === "Enter";
  if (altKey && isEnter && !repeat && !ctrlKey && !metaKey) {
    return { type: "fullscreen" };
  }
  if (movieMode || repeat) return null;

  const noMod = !altKey && !ctrlKey && !metaKey;
  const isSpace = code === "Space" || key === " ";
  const isHideKey = (key === "h" || key === "H" || key === "Escape" || key === "Backspace") && noMod;

  if (textHidden) {
    if (!focusedInput && noMod && (isHideKey || isEnter || isSpace)) {
      return { type: "restore-text" };
    }
    return null;
  }

  if (key === "Control" && !focusedInput) return { type: "skip-hold-on" };
  if (key === "Shift" && noMod && !focusedInput) return { type: "skip-toggle" };
  if (isHideKey && !focusedInput) return { type: "toggle-text" };
  if ((code === "PageUp" || key === "PageUp") && noMod && !focusedInput) {
    return { type: "backlog" };
  }

  if (hasChoices && noMod && !focusedInput) {
    const idx = choiceIndexForKey(key, code);
    if (idx !== null) return { type: "choice-pick", index: idx };
    if ((key === "ArrowDown" || key === "ArrowUp") && (!focusedControl || focusedChoice)) {
      return { type: "choice-move", delta: key === "ArrowDown" ? 1 : -1 };
    }
  }

  if ((code === "PageDown" || key === "PageDown") && noMod && !focusedInput) {
    return { type: "advance" };
  }
  if ((isEnter || isSpace) && noMod && !focusedControl) {
    return { type: "advance" };
  }
  return null;
}

// ---- Read-text tracking (for "skip read text only") -----------------------
// Keys are "script:event" for every line that has ever been displayed.
const READ_KEY = "read";
function readStorageKey(): string {
  return storageKey(READ_KEY);
}
let readSet: Set<string> | null = null;
/** Namespace the cached set was loaded for: switching packs/demo must not
 * reuse another namespace's read lines (the key is namespace-derived). */
let readSetFor: string | null = null;
/** Whether the currently displayed line had been read before this render
 * (skip-read gate; see scheduleAuto). */
let currentWasRead = true;

function loadRead(): Set<string> {
  const key = readStorageKey();
  if (readSet && readSetFor === key) return readSet;
  try {
    readSet = new Set(JSON.parse(localStorage.getItem(key) ?? "[]") as string[]);
  } catch {
    readSet = new Set();
  }
  readSetFor = key;
  return readSet!;
}

// Read-set persistence is debounced: rewriting the whole ~46k-key array on
// every displayed line is O(n^2) late in a playthrough and shows up as a
// visible hitch on advance. The in-memory Set stays authoritative for
// skip-read; storage catches up shortly after (and on pagehide).
let readPersistTimer: number | null = null;
let readPersistDirty = false;

function persistRead(): boolean {
  if (!readPersistDirty || !readSet) return true;
  readPersistDirty = false;
  try {
    // Write to the namespace the set was loaded for: a namespace switch
    // must never copy one pack's read lines into another pack's key.
    localStorage.setItem(readSetFor ?? readStorageKey(), JSON.stringify([...readSet]));
    return true;
  } catch {
    /* quota/disabled storage: skip-read degrades to skip-all for this
     * session, but the caller must know the write failed so a profile
     * import is never reported as persisted when it was not. Stay dirty so
     * the next flush (or the pagehide writer) tries again once the caller
     * has freed space. */
    readPersistDirty = true;
    return false;
  }
}

function scheduleReadPersist(): void {
  readPersistDirty = true;
  if (readPersistTimer !== null) return;
  if (typeof window === "undefined") {
    persistRead();
    return;
  }
  readPersistTimer = window.setTimeout(() => {
    readPersistTimer = null;
    persistRead();
  }, 750);
}

function markRead(save: SaveData): void {
  const key = `${save.position.script}:${save.position.event}`;
  const set = loadRead();
  if (set.has(key)) return;
  set.add(key);
  scheduleReadPersist();
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", persistRead);
}

function isRead(save: SaveData): boolean {
  return loadRead().has(`${save.position.script}:${save.position.event}`);
}

/** Merge imported read keys (a `Sys.sav` profile) into the read set and
 * persist right away: the import must survive a page switch or reload
 * without waiting for the debounced writer.
 *
 * `added` = how many keys were new; `persisted` = whether the flush
 * actually reached `localStorage`. A full/disabled browser storage leaves
 * the in-memory set (and therefore skip-read for this session) working, but
 * the caller must not claim the import was saved. */
export function ingestReadKeys(keys: Iterable<string>): { added: number; persisted: boolean } {
  const set = loadRead();
  let added = 0;
  for (const key of keys) {
    if (typeof key !== "string" || set.has(key)) continue;
    set.add(key);
    added++;
  }
  let persisted = true;
  if (added > 0) {
    // Flush synchronously: a profile import can add tens of thousands of
    // keys, and losing them to a navigation would look like a failed import.
    readPersistDirty = true;
    persisted = persistRead();
    // Repaint the skip-read gate for any line already on screen.
    currentWasRead = true;
  }
  return { added, persisted };
}

/** Synchronously flush any debounced read-line updates to localStorage. */
export function flushReadKeys(): boolean {
  if (readPersistTimer !== null) {
    clearTimeout(readPersistTimer);
    readPersistTimer = null;
  }
  return persistRead();
}

/** Snapshot of all read "script:event" keys in the active namespace (flushes
 * pending writes first so exports never miss recently read lines). */
export function getReadKeys(): string[] {
  flushReadKeys();
  return [...loadRead()];
}

/** Replace the active namespace's in-memory + stored read-line set (used when
 * restoring a full backup so stale pre-restore lines do not linger in cache). */
export function replaceReadKeys(keys: Iterable<string>): boolean {
  if (readPersistTimer !== null) {
    clearTimeout(readPersistTimer);
    readPersistTimer = null;
  }
  const clean = new Set<string>();
  for (const k of keys) {
    if (typeof k === "string") clean.add(k);
  }
  const key = readStorageKey();
  readSet = clean;
  readSetFor = key;
  readPersistDirty = false;
  try {
    if (clean.size === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify([...clean]));
    return true;
  } catch {
    readPersistDirty = true;
    return false;
  }
}

let autosaveWarned = false;
function persistAutosave(save: SaveData, notify?: (msg: string) => void): boolean {
  const replay = curHooks?.router.replay;
  const ok = writeAutosave(getBrowserStorage(), save, { replay });
  if (replay) return false;
  if (ok) {
    autosaveWarned = false;
  } else if (!autosaveWarned && notify) {
    autosaveWarned = true;
    notify(t("autosaveFail"));
  }
  return ok;
}

/** Hide/show the dialogue plate + chrome ("immersion" mode). Returns the
 * new state. Clicking an already-hidden stage restores the text via the
 * same path — never as an advance. */
export function toggleText(reader: HTMLElement | null, force?: boolean): boolean {
  if (!reader) return false;
  textHidden = force === undefined ? !textHidden : force;
  reader.classList.toggle("text-hidden", textHidden);
  if (textHidden) {
    clearAuto();
    const active = typeof document !== "undefined" ? document.activeElement as HTMLElement | null : null;
    if (active && reader.contains(active) && typeof active.blur === "function") active.blur();
  } else if (curHooks) {
    scheduleAuto(curHooks);
  }
  return textHidden;
}

/** Arm the reader's wheel-gesture cooldown (e.g. when returning from Backlog
 * via trackpad downward flick so trailing inertia events do not advance). */
export function armWheelCooldown(now = performance.now()): void {
  wheelState.acc = 0;
  wheelState.lastAt = now;
  wheelState.firedAt = now;
}

export function setTextHidden(v: boolean): void {
  textHidden = v;
}

/** Idle cursor hiding: after 3 s without pointer/key activity the reader
 * hides the cursor and dims the HUD, leaving the frame alone. */
function trackIdle(el: HTMLElement): void {
  const bump = () => {
    const reader = el.querySelector(".reader") as HTMLElement | null;
    if (!reader) return;
    reader.classList.remove("stage-idle");
    if (idleTimer !== null) clearTimeout(idleTimer);
    idleTimer = window.setTimeout(() => {
      idleTimer = null;
      const r = el.querySelector(".reader") as HTMLElement | null;
      if (!r) return;
      // Never hide the cursor over a choice or an open overlay.
      if (r.querySelector(".choices .choice-btn")) return;
      if (r.classList.contains("movie-mode")) return;
      r.classList.add("stage-idle");
    }, 3000);
  };
  el.addEventListener("pointermove", bump, { passive: true });
  el.addEventListener("pointerdown", bump, { passive: true });
  el.addEventListener("keydown", bump);
}

// ---- HUD "More" dropdown ------------------------------------------------
// A popover has three ways out: pick an item, press Escape, or click
// anywhere outside it. All three run through the same close so the
// `aria-expanded` state can never drift from the visible menu.

function setMoreOpen(wrap: HTMLElement | null, toggle: HTMLElement | null, open: boolean): void {
  wrap?.classList.toggle("more-open", open);
  toggle?.setAttribute("aria-expanded", String(open));
}

function closeMoreMenu(dock: HTMLElement | null): void {
  if (!dock) return;
  const toggle = dock.querySelector(".hud-expand") as HTMLElement | null;
  // The class lives on the dock itself (`.hud-btns.more-open > .hud-more`).
  setMoreOpen(dock, toggle, false);
}

/** Document-level dismissal, installed exactly once for the page. The dock
 * is resolved from the live document on each event (never captured), so
 * leaving and re-entering the reader — which rebuilds `#reader` — cannot
 * stack listeners or leave one pointing at a detached element. */
let dismissBound = false;
function wireDismissListeners(): void {
  if (dismissBound || typeof document === "undefined") return;
  dismissBound = true;
  const openDock = (): HTMLElement | null => {
    const dock = document.querySelector(".reader .hud-btns") as HTMLElement | null;
    return dock?.classList.contains("more-open") ? dock : null;
  };
  document.addEventListener("pointerdown", (e) => {
    const dock = openDock();
    if (!dock) return;
    const t = e.target as HTMLElement | null;
    if (t?.closest(".hud-btns")) return; // inside the dock: its own handlers decide
    closeMoreMenu(dock);
  }, true);
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const dock = openDock();
    if (!dock) return;
    // Escape closes the menu and nothing else (an open menu is the
    // innermost layer, even over the reader's own Esc-to-hide binding).
    e.preventDefault();
    e.stopPropagation();
    closeMoreMenu(dock);
    dock.querySelector<HTMLButtonElement>(".hud-expand")?.focus({ preventScroll: true });
  }, true);
}

// ---- Click-vs-scroll/selection guard -----------------------------------
// A click inside an overflowing dialogue plate must not count as "advance"
// while the reader is dragging a selection or has not scrolled to the end
// of the visible text. Clicks on plates that fit (the normal case) always
// advance, exactly as before.

let pointerDownAt: { x: number; y: number; scrollTop: number } | null = null;
let pointerMoved = false;
const DRAG_SLOP_PX = 6;

function wirePointerTracking(el: HTMLElement): void {
  if (el.dataset.pointerTrack === "1") return;
  el.dataset.pointerTrack = "1";
  el.addEventListener("pointerdown", (e) => {
    pointerMoved = false;
    const t = e.target as HTMLElement | null;
    const scroller = t?.closest(".textbox-scroll") as HTMLElement | null;
    pointerDownAt = { x: e.clientX, y: e.clientY, scrollTop: scroller?.scrollTop ?? 0 };
  }, { passive: true });
  el.addEventListener("pointermove", (e) => {
    if (!pointerDownAt) return;
    const dx = e.clientX - pointerDownAt.x;
    const dy = e.clientY - pointerDownAt.y;
    if (dx * dx + dy * dy > DRAG_SLOP_PX * DRAG_SLOP_PX) pointerMoved = true;
  }, { passive: true });
}

/** Pure decision for a click inside the dialogue plate (test-pinned).
 * Advancing is fine when the text fits, when it is scrolled to the end, or
 * while it is still typing (that click must complete the line). It is NOT
 * fine while the reader is dragging a selection, has scrolled the plate
 * under the pointer, or has not reached the end of a clipped line. */
export interface ClickGesture {
  /** Content is taller than the plate (`.textbox-scroll` scrolls). */
  overflowing: boolean;
  /** The reader dragged more than the slop distance while the button was
   * down (text selection). */
  moved: boolean;
  /** The scroller's `scrollTop` changed during the gesture. */
  scrolled: boolean;
  /** The scroller is at (or within a few px of) its end. */
  atBottom: boolean;
  /** The typewriter is still revealing this line. */
  typing: boolean;
}

export function advanceBlockedByGesture(g: ClickGesture): boolean {
  // A click on a half-typed line completes it; it never advances.
  if (g.typing) return false;
  // Text that fits needs no scroll: clicking anywhere advances, as always.
  if (!g.overflowing) return false;
  // Selection drag / wheel scroll inside the plate: not an advance.
  if (g.moved || g.scrolled) return true;
  // Still clipped: the reader has not read to the end of this line yet.
  return !g.atBottom;
}

/** Should this click be swallowed instead of advancing? Reads the gesture
 * state captured by `wirePointerTracking`. */
export function clickBlockedByTextGesture(target: HTMLElement | null): boolean {
  return textGestureVerdict(target) !== "advance";
}

export type TextClickVerdict = "advance" | "reveal" | "none";

/** What a click on the dialogue plate should do:
 *  - "advance": the line fits / is at its end / is still typing,
 *  - "reveal":  the line is clipped and unread, so scroll the plate a page
 *               forward instead of skipping unread text,
 *  - "none":    the pointer already dragged/scrolled the plate; the reader
 *               is positioning the view, not asking to move on. */
export function textGestureVerdict(target: HTMLElement | null): TextClickVerdict {
  const scroller = target?.closest(".textbox-scroll") as HTMLElement | null;
  const downAt = pointerDownAt;
  const moved = pointerMoved;
  pointerDownAt = null;
  pointerMoved = false;
  if (!scroller) return "advance";
  const scrolled = !!downAt && Math.abs(scroller.scrollTop - downAt.scrollTop) > 2;
  const blocked = advanceBlockedByGesture({
    overflowing: scroller.scrollHeight > scroller.clientHeight + 2,
    moved,
    scrolled,
    atBottom: scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4,
    typing: !!scroller.dataset.typing,
  });
  if (!blocked) return "advance";
  // A drag or an in-flight scroll already moved the view: never move it
  // again, the reader is in control of the position.
  return moved || scrolled ? "none" : "reveal";
}

/** The live reader shell (`.reader`), resolved lazily so a rebuilt skeleton
 * is never answered from a stale reference. */
function readerShell(): HTMLElement | null {
  return typeof document === "undefined"
    ? null
    : document.querySelector(".reader") as HTMLElement | null;
}

/** Run the reader actions a touch gesture resolved to. The tracker decides,
 * this switch acts: hold-to-skip, backlog, hide-text and advance all reuse
 * the same paths the mouse/keyboard handlers call. */
function dispatchTouchActions(actions: readonly TouchAction[]): void {
  for (const action of actions) {
    switch (action) {
      case "hold-skip-start":
        curHooks?.onTouchHoldSkip?.(true);
        break;
      case "hold-skip-end":
        curHooks?.onTouchHoldSkip?.(false);
        break;
      case "backlog":
        if (!textHidden) curHooks?.open("log");
        break;
      case "hide-text":
        curHooks?.onManualInput?.();
        toggleText(readerShell());
        break;
      case "advance":
        if (!textHidden) {
          curHooks?.onManualInput?.();
          // A cold/deep-link render can have its voice blocked by autoplay:
          // the swipe starts that clip instead of skipping past it.
          if (!retryBlockedVoice()) advanceHandler?.();
        }
        break;
    }
  }
}

/** Arm exactly one hold-skip timer (or none, when the tracker says the
 * gesture can no longer become a hold: it moved, gained a finger, ended). */
function armTouchHold(): void {
  clearTouchHoldTimer();
  const deadline = touchTracker.nextHoldDeadline();
  if (deadline === null || typeof window === "undefined") return;
  // A timer fires on the millisecond boundary, which can be a hair *before*
  // the deadline; `tick()` is a no-op then, so wait slightly past it and
  // re-arm if the hold still did not start (the finger is still down).
  touchHoldTimer = window.setTimeout(() => {
    touchHoldTimer = null;
    const actions = touchTracker.tick(performance.now());
    dispatchTouchActions(actions);
    if (actions.length === 0) armTouchHold();
  }, Math.max(0, deadline - performance.now()) + 20);
}

function clearTouchHoldTimer(): void {
  if (touchHoldTimer === null) return;
  clearTimeout(touchHoldTimer);
  touchHoldTimer = null;
}

/** Drop the gesture in flight (screen change, pause, window blur, a film
 * taking over). A running or pending hold-skip is ended here, so main.ts can
 * never be left skipping or with a leaked pointer. */
export function cancelTouchGesture(): void {
  clearTouchHoldTimer();
  activeTouchPointers.clear();
  dispatchTouchActions(touchTracker.onCancel());
}

/** Global fallback for uncaptured touches (e.g. `.textbox-scroll`, `.hud-btns`,
 * `.choices`) that slide off `#reader` onto letterbox bars before lifting. */
let touchWindowCleanupBound = false;
function wireTouchWindowCleanup(): void {
  if (touchWindowCleanupBound || typeof window === "undefined") return;
  touchWindowCleanupBound = true;
  const finish = (e: PointerEvent, canceled: boolean) => {
    if (e.pointerType !== "touch" || !activeTouchPointers.has(e.pointerId)) return;
    activeTouchPointers.delete(e.pointerId);
    lastTouchAt = performance.now();
    if (canceled || moviePlaying()) {
      cancelTouchGesture();
      return;
    }
    const reader = readerShell();
    const topOffset = reader ? Math.max(0, reader.getBoundingClientRect().top) : 0;
    dispatchTouchActions(touchTracker.onUp({
      pointerId: e.pointerId,
      x: e.clientX,
      y: e.clientY - topOffset,
      timeMs: performance.now(),
    }));
    armTouchHold();
  };
  window.addEventListener("pointerup", (e) => finish(e, false), { passive: true });
  window.addEventListener("pointercancel", (e) => finish(e, true), { passive: true });
}

/** Feed touch samples into the tracker. Only `pointerType === "touch"` is
 * classified: mouse and pen keep the existing click/wheel behavior. */
function wireTouchGestures(el: HTMLElement): void {
  if (el.dataset.touchTrack === "1") return;
  el.dataset.touchTrack = "1";
  // The reader owns its gestures. Without this the browser claims any drag as
  // a page pan and sends `pointercancel` after the first move, so the tracker
  // never sees the release and every swipe silently does nothing. Scrollable
  // panes inside (the dialogue plate, `.reader-bottom`) keep their own
  // `touch-action`, so a long line is still scrolled by finger.
  el.style.touchAction = "none";
  // The bottom stack (dialogue plate + hint/choices) is a vertical scroller,
  // and a horizontal swipe can never scroll it (`overflow-x: hidden`):
  // `pan-y` keeps finger scrolling while letting swipe-left/right reach the
  // tracker. Vertical swipes over those panes stay browser-owned, which is
  // what `inScrollableOverflow` already assumes.
  for (const pane of el.querySelectorAll(".textbox-scroll, .reader-bottom")) {
    (pane as HTMLElement).style.touchAction = "pan-y";
  }
  wireTouchWindowCleanup();
  const sample = (e: PointerEvent) => {
    const topOffset = Math.max(0, el.getBoundingClientRect().top);
    return {
      pointerId: e.pointerId,
      x: e.clientX,
      y: e.clientY - topOffset,
      timeMs: performance.now(),
    };
  };
  el.addEventListener("pointerdown", (e) => {
    if (e.pointerType !== "touch") return;
    activeTouchPointers.add(e.pointerId);
    lastTouchAt = performance.now();
    if (moviePlaying()) {
      cancelTouchGesture();
      return;
    }
    const target = e.target as HTMLElement | null;
    const inInteractive = !!target?.closest(
      "button, a, input, select, textarea, [role='button'], .hud-btns, .choices",
    );
    const scrollBox = target?.closest(".textbox-scroll") as HTMLElement | null;
    // Never capture pointers inside `.textbox-scroll`: pointer capture on `#reader`
    // retargets the trailing synthetic `click` away from `.textbox-scroll` (so
    // `textGestureVerdict` would advance past unread clipped text instead of paging).
    if (!inInteractive && !scrollBox) {
      try {
        el.setPointerCapture?.(e.pointerId);
      } catch {
        /* pointer capture unsupported or synthetic event */
      }
    }
    dispatchTouchActions(touchTracker.onDown({
      ...sample(e),
      // `e.clientX` is viewport-relative, so compare against viewport width for
      // OS side-edge exclusion even when `.reader` is horizontally letterboxed.
      viewportWidth: typeof window === "undefined" ? el.clientWidth : window.innerWidth,
      viewportHeight: el.clientHeight || (typeof window === "undefined" ? 0 : window.innerHeight),
      // A finger that lands on chrome or a choice owns its own click; a
      // vertical drag belongs to the plate once it actually overflows.
      inInteractive,
      inScrollableOverflow: !!scrollBox && scrollBox.scrollHeight > scrollBox.clientHeight + 2,
    }));
    armTouchHold();
  }, { passive: true });
  el.addEventListener("pointermove", (e) => {
    if (e.pointerType !== "touch" || moviePlaying()) return;
    dispatchTouchActions(touchTracker.onMove(sample(e)));
    // Travel past the slop kills the hold: this drops the pending timer.
    armTouchHold();
  }, { passive: true });
  el.addEventListener("pointerup", (e) => {
    if (e.pointerType !== "touch" || !activeTouchPointers.has(e.pointerId)) return;
    activeTouchPointers.delete(e.pointerId);
    lastTouchAt = performance.now();
    // A film owns the stage: close the gesture without a reader action, but
    // a hold-skip that is still running must still receive its end.
    if (moviePlaying()) {
      cancelTouchGesture();
      return;
    }
    dispatchTouchActions(touchTracker.onUp(sample(e)));
    armTouchHold();
  }, { passive: true });
  el.addEventListener("pointercancel", (e) => {
    if (e.pointerType !== "touch" || !activeTouchPointers.has(e.pointerId)) return;
    cancelTouchGesture();
  }, { passive: true });
}

/** Skip dock button: on/off is state, not a re-render (a render restarted
 * the typewriter mid-line; see setSkipping). */
function syncSkipButton(btn: HTMLElement | null, active: boolean): void {
  if (!btn) return;
  btn.setAttribute("aria-pressed", String(active));
  btn.classList.toggle("active", active);
  btn.classList.toggle("skip-active", active);
}

/** Next page offset for a clipped line (pure: test-pinned). One page is
 * 85% of the plate, so a line of prose never jumps past a whole screenful. */
export function nextTextPage(scrollTop: number, clientHeight: number, scrollHeight: number): number {
  const page = Math.max(40, Math.round(Math.max(0, clientHeight) * 0.85));
  const max = Math.max(0, scrollHeight - clientHeight);
  return Math.min(Math.max(0, scrollTop) + page, max);
}

/** Reveal the next page of a clipped line (click on hidden text). */
export function revealNextTextPage(scroller: HTMLElement): void {
  scroller.scrollTop = nextTextPage(
    scroller.scrollTop,
    scroller.clientHeight,
    scroller.scrollHeight,
  );
  syncOverflowEdges(scroller);
}

/** Loading gate for a line whose voice clip is a packed range. The text is
 * painted only once the clip is playable (or the gate times out), so a slow
 * connection cannot silently swallow a voiced line and click-through cannot
 * outrun the audio. */
const VOICE_GATE_TIMEOUT_MS = 5000;
let voiceGate: {
  script: string;
  event: number;
  url: string;
  started: number;
  failed: boolean;
  timer: number | null;
} | null = null;

function clearVoiceGate(): void {
  if (voiceGate?.timer != null) {
    clearTimeout(voiceGate.timer);
    voiceGate.timer = null;
  }
  voiceGate = null;
}

function positionIs(save: SaveData, script: string, event: number): boolean {
  return save.position.script === script && save.position.event === event;
}

/** Original `ero_voice` filter (pure, test-pinned). `playAll` = true is
 * 通常再生; false mutes speaker 0 during EroMode. Unknown ids stay
 * audible (never guess). */
export function eroVoiceAllowed(
  chr: number | undefined,
  ero: boolean,
  playAll: boolean,
): boolean {
  if (!ero || playAll || chr === undefined) return true;
  return chr !== 0;
}

function eroSuppressed(script: string, event: number): boolean {
  return !eroVoiceAllowed(
    voiceChrLookup?.(script, event),
    currentEro,
    curHooks?.settings.eroVoice !== false,
  );
}

/** Decide whether a voiced line may paint now. Returns "wait" when the
 * caller must show the loading plate instead. */
function gateVoice(h: ReaderHooks, save: SaveData, url: string | null): "paint" | "wait" {
  if (!url || !url.includes("#")) return "paint";
  if (audioPreloadStatus(url) === "ready") {
    if (voiceGate?.url === url) clearVoiceGate();
    return "paint";
  }
  const script = save.position.script;
  const event = save.position.event;
  const now = performance.now();
  const same = voiceGate && voiceGate.script === script &&
    voiceGate.event === event && voiceGate.url === url;
  if (same) {
    if (voiceGate!.failed || now - voiceGate!.started >= VOICE_GATE_TIMEOUT_MS) {
      return "paint";
    }
    return "wait";
  }
  clearVoiceGate();
  const gate = {
    script,
    event,
    url,
    started: now,
    failed: false,
    timer: null as number | null,
  };
  voiceGate = gate;
  const finish = (failed: boolean) => {
    if (voiceGate !== gate) return;
    gate.failed = failed;
    if (gate.timer != null) {
      clearTimeout(gate.timer);
      gate.timer = null;
    }
    if (!readerLive || !curHooks || !positionIs(curHooks.save, script, event)) return;
    curHooks.onChange();
  };
  void preloadAudio(url).then((resolved) => finish(!resolved));
  gate.timer = window.setTimeout(() => finish(false), VOICE_GATE_TIMEOUT_MS);
  return "wait";
}

/** The gate blocks story advancement while the current line's voice is still
 * being fetched. Auto/skip call stepForward directly, so this guard is the
 * real stop line, not just a disabled click handler. Skip deliberately opts
 * out of audio sync: holding Ctrl means "go fast", not "wait for sound". */
function voiceGateBlocking(h: ReaderHooks): boolean {
  if (h.skip.active) return false;
  const g = voiceGate;
  return !!g && !g.failed && positionIs(h.save, g.script, g.event) &&
    performance.now() - g.started < VOICE_GATE_TIMEOUT_MS;
}

/** Warm the next stretch of the script: voice clips, scene art, overlays,
 * sprites and SE ranges. Bounded, and only re-run every few events. */
let warmCursor: { script: string; ev: number } | null = null;
function warmAhead(h: ReaderHooks, pos: Position): void {
  const sc = h.router.scripts.get(pos.script);
  if (!sc) return;
  if (warmCursor && warmCursor.script === pos.script &&
    pos.event >= warmCursor.ev && pos.event <= warmCursor.ev + 6) return;
  warmCursor = { script: pos.script, ev: pos.event };
  const ch = chapterOfScript(pos.script);
  const textEnd = Math.min(sc.events.length, pos.event + 10);
  let images = 0;
  for (let i = pos.event + 1; i < textEnd; i++) {
    const e = sc.events[i];
    if (e.t === "say" || e.t === "narrate") {
      if (h.settings.voiceVol <= 0) continue;
      const u = voiceUrlFor(pos.script, i, e);
      if (u) void preloadAudio(u);
    } else if (e.t === "image" && images < 5) {
      const u = imageUrl(e.file, ch);
      if (u) {
        images++;
        void preloadImage(u);
      }
    }
  }
  const recs = bnrLookup?.(pos.script) ?? [];
  let cueImages = 0;
  let sounds = 0;
  for (const r of recs) {
    if (r.ev <= pos.event) continue;
    if (r.ev > pos.event + 14) continue;
    if (r.stems?.length && cueImages < 3) {
      for (const stem of r.stems) {
        const f = r.layer === "grp" ? `v${stem}.tga` : `b${stem}.tga`;
        const u = imageUrl(f, ch);
        if (u) {
          cueImages++;
          void preloadImage(u);
          break;
        }
      }
    }
    // Channel beds can be multi-megabyte; only warm one that is about to
    // play. One-shots and small SEs are fetched when they fire.
    if (r.amb?.loop && sounds < 1 && r.ev <= pos.event + 6) {
      const u = seUrl(r.amb.se, ch);
      if (u) {
        sounds++;
        void preloadAudio(u);
      }
    }
    if (r.spr && cueImages < 4) {
      const u = imageUrl(`${r.spr.stem}.tga`, ch);
      if (u) {
        cueImages++;
        void preloadImage(u);
      }
    }
  }
}

/** Resolve a voice URL for an arbitrary event (preload/gate use). */
function voiceUrlFor(script: string, index: number, ev: ScenarioEvent): string | null {
  if (ev.t !== "say" && ev.t !== "narrate") return null;
  const mapped = voiceLookup?.(script, index);
  const ref = resolveVoiceRef(mapped, ev.tok);
  if (ref === null) return null;
  const chapter = chapterOfScript(script);
  return typeof ref === "string"
    ? voiceUrlByKey(ref, chapter)
    : voiceUrl(script, ref, chapter);
}

/** Caption key for the line's voice clip: the exact manifest voice key
 * (voicemap v2 strings). Legacy numeric refs have no key and stay uncaptioned. */
function voiceKeyFor(script: string, index: number, ev: ScenarioEvent): string | null {
  if (ev.t !== "say" && ev.t !== "narrate") return null;
  const mapped = voiceLookup?.(script, index);
  const ref = resolveVoiceRef(mapped, ev.tok);
  return typeof ref === "string" ? ref : null;
}

/** Rebind the caption bar to an already-playing voice clip after a re-render
 * (settings, Auto toggle, overlay return). A missing/stale source is ignored. */
function syncVoiceCaption(script: string, event: number, ev: ScenarioEvent): void {
  const cues = voiceCaptionCues(currentCaptions, voiceKeyFor(script, event, ev));
  if (!cues) return;
  const audio = document.getElementById("voice") as HTMLAudioElement | null;
  if (!audio || !audio.dataset.cur) return;
  const url = voiceUrlFor(script, event, ev);
  if (!url || audio.dataset.cur !== url) return;
  showCaption(audio, cues);
}

function renderDialogueMarkup(
  save: SaveData,
  ev: Extract<ScenarioEvent, { t: "say" | "narrate" }>,
): { who: string; outer: string; full: string } {
  const cls = ev.t === "say" ? "say" : "narrate";
  const who = ev.t === "say" && displaySpeaker(save, ev)
    ? `<div class="speaker">${escapeAttr(displaySpeaker(save, ev))}</div>` : "";
  const outer = `${cls}${ev.style === "whisper" ? " whisper" : ""}`;
  return { who, outer, full: `${who}<div class="${outer}">${renderText(ev.text)}</div>` };
}

let novelShowPrePopulatedKey: string | null = null;

/** Reader HUD dock. `renderReader` builds this markup once and reuses the node
 * for later lines, so every string has to be (re)applied on each render or a
 * language change leaves the dock in the previous language. */
function localizeReaderHud(reader: HTMLElement): void {
  const set = (sel: string, text: string, attr?: "title" | "aria-label") => {
    const node = reader.querySelector(sel) as HTMLElement | null;
    if (!node) return;
    if (attr) node.setAttribute(attr, text);
    else node.textContent = text;
  };
  set(".hud-btns", t("hudGroup"), "aria-label");
  set('[data-act="auto"]', t("hudAuto"), "title");
  set('[data-act="skip"]', t("hudSkip"));
  set('[data-act="skip"]', t("hudSkipTitle"), "title");
  set('[data-act="log"]', t("hudLog"));
  set('.hud-quick[data-quick="save"]', t("hudQuickSave"));
  set('.hud-quick[data-quick="save"]', t("hudQuickSaveTitle"), "title");
  set('.hud-quick[data-quick="load"]', t("hudQuickLoad"));
  set('.hud-quick[data-quick="load"]', t("hudQuickLoadTitle"), "title");
  set('[data-act="saves"]', t("hudSave"));
  set('[data-act="saves"]', t("menuSaves"), "title");
  set(".hud-more", t("hudMoreActions"), "aria-label");
  set('[data-act="settings"]', t("menuSettings"));
  set('.hud-more [data-act="flow"]', t("hudChart"));
  set('.hud-more [data-act="guide"]', t("hudGuide"));
  set('.hud-more-quick[data-quick="save"]', t("hudQuickSaveTitle"));
  set('.hud-more-quick[data-quick="save"]', t("hudQuickSaveTitle"), "title");
  set('.hud-more-quick[data-quick="load"]', t("hudQuickLoadTitle"));
  set('.hud-more-quick[data-quick="load"]', t("hudQuickLoadTitle"), "title");
  set('.hud-more [data-act="hide"]', t("hudHide"));
  set('.hud-more [data-act="hide"]', t("hudHideTitle"), "title");
  set('.hud-more [data-act="fullscreen"]', t("hudFullscreen"));
  set('.hud-more [data-act="title"]', t("hudTitle"));
  set('[data-act="more"]', t("hudMore"));
  set('[data-act="more"]', t("hudMoreMenu"), "aria-label");
}
export function renderReader(el: HTMLElement, h: ReaderHooks): void {
  clearTimers();
  curHooks = h;
  readerLive = true;
  setWeatherLive(true);
  // Keep the phone awake only while something advances on its own (Auto, or
  // a film). A still line is read at the player's own pace.
  syncWakeLock(h.settings.autoDelay > 0 || moviePlaying());
  currentCaptions = h.captions ?? null;
  const { router, save } = h;
  const pos = save.position;
  const ev = router.at(pos);
  const sc = router.scripts.get(pos.script);
  // A new line/scene owns a new caption track. Re-rendering the same line
  // (settings, auto toggle, returning from an overlay) keeps the one that is
  // already running.
  const lineKey = `${pos.script}:${pos.event}`;
  if (lineKey !== captionLineKey) {
    clearCaptions();
    captionLineKey = lineKey;
  }

  const total = sc ? sc.events.length : 1;
  const pct = sc && total > 0
    ? Math.max(0, Math.min(100, Math.round((pos.event / total) * 100)))
    : 0;
  const where = sc
    ? `${chapterOfScript(pos.script)} · ${pos.script} · ${pct}%`
    : `unknown position ${pos.script}:${pos.event}`;
  const sceneDate = displayDate(router.flowNode(pos)?.date, !!h.settings.dev);

  const chapter = pos.script.startsWith("demo") ? t("chDemo") : {
    intro: t("chIntro"),
    closing: t("chClosing"),
    coda: t("chCoda"),
    special: t("chSpecial"),
  }[chapterOfScript(pos.script)] ?? t("chSpecial");

  if (!el.firstElementChild?.classList.contains("reader")) {
    el.innerHTML = `
      <div class="reader">
        <div class="reader-progress" aria-hidden="true"><i></i></div>
        <div class="stage" id="stage"></div>
        <div class="reader-top">
          <div class="reader-where">
            <span class="chapter"></span>
            <span class="place"></span>
          </div>
          <span class="hud-btns" role="group">
            <button data-act="auto"></button>
            <button data-act="skip" title="Skip (Ctrl / Shift)">Skip</button>
            <button data-act="log"></button>
            <button data-quick="save" class="hud-quick"></button>
            <button data-quick="load" class="hud-quick"></button>
            <button data-act="saves"></button>
            <button data-act="settings"></button>
            <button data-act="more" class="hud-expand" aria-expanded="false" aria-controls="reader-more"></button>
            <span class="hud-more" id="reader-more" role="group">
              <button data-act="flow"></button>
              <button data-act="guide"></button>
              <button data-quick="save" class="hud-more-quick"></button>
              <button data-quick="load" class="hud-more-quick"></button>
              <button data-act="hide"></button>
              <button data-act="fullscreen" hidden>Fullscreen</button>
              <button data-act="title"></button>
            </span>
          </span>
        </div>
        <div class="reader-bottom">
          <div class="reader-caption" id="caption" aria-live="polite" aria-atomic="true" hidden></div>
          <div class="textbox" id="textplate"><div class="textbox-scroll" id="textbox"></div></div>
          <div class="choices" id="choices"></div>
          <div class="advance-hint" id="hint">Click, Enter or Space to continue · Ctrl / Shift to skip · H / Right-click hides text · Scroll up / PgUp for backlog</div>
        </div>
      </div>`;
    el.querySelectorAll("[data-act]").forEach((b) =>
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        const act = (b as HTMLElement).dataset.act as string;
        if (act === "more") {
          // CSS shows the menu via `.hud-btns.more-open > .hud-more`, so the
          // state lives on the dock (toggling the inner span did nothing).
          const dock = b.closest(".hud-btns") as HTMLElement | null;
          const open = !dock?.classList.contains("more-open");
          setMoreOpen(dock, b as HTMLElement, open);
          return;
        }
        // Any picked action folds the dropdown behind it.
        const dock = b.closest(".hud-btns") as HTMLElement | null;
        closeMoreMenu(dock);
        if (act === "hide") {
          curHooks?.onManualInput?.();
          toggleText(el.querySelector(".reader") as HTMLElement, true);
          return;
        }
        curHooks?.open(act);
      }),
    );
    el.querySelectorAll("[data-quick]").forEach((b) =>
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        closeMoreMenu(el.querySelector(".hud-btns") as HTMLElement | null);
        if ((b as HTMLElement).dataset.quick === "save") curHooks?.quickSave?.();
        else curHooks?.quickLoad?.();
      }),
    );
    wireDismissListeners();
    wirePointerTracking(el);
    wireTouchGestures(el);
    // Overflow fades follow the scroll position, not just the paint: at
    // scrollTop 0 the top fade must go away so the first line is not grey.
    el.addEventListener("scroll", (e) => {
      const t = e.target as HTMLElement | null;
      if (t?.classList.contains("textbox-scroll")) syncOverflowEdges(t);
    }, true);
    // Capture-phase click suppression: if a swipe, two-finger tap, or
    // hold-skip release just completed, swallow the trailing synthetic click
    // BEFORE it can reach a `.choice-btn` or other button that appeared
    // underneath the finger during skip.
    el.addEventListener("click", (e) => {
      if (touchTracker.consumeClickSuppression(performance.now())) {
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);
    el.addEventListener("click", (e) => {
      const t = e.target as HTMLElement | null;
      // Chrome and choices own their own clicks.
      if (t?.closest(".hud-btns, button, a, input, select, textarea, [role='button']")) return;
      if (moviePlaying()) return;
      const verdict = textGestureVerdict(t);
      if (verdict === "none") return;
      const reader = el.querySelector(".reader") as HTMLElement;
      curHooks?.onManualInput?.();
      if (textHidden) {
        toggleText(reader, false);
        return;
      }
      if (verdict === "reveal") {
        // Clipped line: the click turns the page of text instead of
        // skipping prose the reader has not seen yet.
        const scroller = t?.closest(".textbox-scroll") as HTMLElement | null;
        if (scroller) revealNextTextPage(scroller);
        return;
      }
      // A cold/deep-link render can have its voice blocked by autoplay.
      // Spend this click on starting that clip, not advancing past it.
      if (retryBlockedVoice()) return;
      advanceHandler?.();
    });
    // Right-click hides/shows the dialogue plate (original default Right-Click
    // Action = Hide Text), cancelling any active skip toggle. Mobile browsers
    // also synthesize `contextmenu` on long-press (~500 ms): suppress the OS
    // menu there, but never toggle hide-text so hold-to-skip can fire cleanly.
    el.addEventListener("contextmenu", (e) => {
      if (moviePlaying()) return;
      const t = e.target as HTMLElement | null;
      if (t?.closest("input, select, textarea")) return;
      e.preventDefault();
      const pointerType = (e as MouseEvent & { pointerType?: string }).pointerType;
      if (pointerType === "touch" || activeTouchPointers.size > 0 || performance.now() - lastTouchAt < 800) {
        return;
      }
      curHooks?.onManualInput?.();
      toggleText(el.querySelector(".reader") as HTMLElement);
    });
    // Middle-click hides the text (mouse-only convenience) without
    // advancing, so the art can be looked at whole.
    el.addEventListener("auxclick", (e) => {
      if (e.button !== 1 || moviePlaying()) return;
      e.preventDefault();
      curHooks?.onManualInput?.();
      toggleText(el.querySelector(".reader") as HTMLElement, !textHidden);
    });
    // Standard VN convention: wheel-up opens the backlog, wheel-down advances
    // — once per deliberate notch, never from trackpad inertia, never over
    // a scrolling pane. `deltaMode` matters: Firefox reports DOM_DELTA_LINE.
    el.addEventListener("wheel", (e) => {
      if (moviePlaying() || textHidden) return;
      const t = e.target as HTMLElement | null;
      const scrollBox = t?.closest(".textbox-scroll") as HTMLElement | null;
      if (scrollBox?.dataset.overflow) return;
      if (t?.closest(".hud-btns, .choices, .log, .fc-wrap, .slots, .settings, .movie-layer")) return;
      const dy = normalizeWheelDelta(e.deltaY, e.deltaMode);
      const dir = wheelDirectionGesture(wheelState, dy, performance.now());
      if (dir === "up") {
        e.preventDefault();
        curHooks?.open("log");
      } else if (dir === "down") {
        e.preventDefault();
        curHooks?.onManualInput?.();
        if (retryBlockedVoice()) return;
        advanceHandler?.();
      }
    }, { passive: false });
    trackIdle(el);
    // The plate's height cap is relative to the actual frame (portrait
    // readers are not 16:9), so publish it as a custom property.
    const readerEl = el.querySelector(".reader") as HTMLElement;
    const publishHeight = () => {
      readerEl.style.setProperty("--reader-h", `${readerEl.clientHeight}px`);
    };
    publishHeight();
    if (typeof ResizeObserver !== "undefined") {
      // One observer per reader element: the skeleton is built once and
      // reused, so this never stacks.
      observer?.disconnect();
      observer = new ResizeObserver(publishHeight);
      observer.observe(readerEl);
    }
  }

  // The skeleton is built once; point the caption controller at its bar on
  // every render (a no-op while the element is unchanged).
  setCaptionBar(el.querySelector("#caption") as HTMLElement | null);

  const prog = el.querySelector(".reader-progress > i") as HTMLElement;
  prog.style.width = `${pct}%`;
  const whereEl = el.querySelector(".reader-where") as HTMLElement;
  // Script ids are a build artifact, not story text: only tooltip them in
  // dev mode (a hover revealing "2012_020:1171" breaks the fiction).
  if (h.settings.dev) whereEl.title = where;
  else whereEl.removeAttribute("title");
  (whereEl.querySelector(".chapter") as HTMLElement).textContent = chapter;
  (whereEl.querySelector(".place") as HTMLElement).textContent =
    `${sceneDate ? `${sceneDate} · ` : ""}${pct}%`;
  localizeReaderHud(el);
  const autoBtn = el.querySelector('[data-act="auto"]') as HTMLButtonElement;
  const autoOn = h.settings.autoDelay > 0;
  autoBtn.setAttribute("aria-pressed", String(autoOn));
  autoBtn.classList.toggle("active", autoOn);
  // Short constant label: the gold .active state plus aria-pressed carry the
  // on/off meaning, and the dock stays narrow on phones.
  autoBtn.textContent = t("hudAutoLabel");
  autoBtn.title = autoOn ? t("autoOnTitle") : t("autoOffTitle");

  // Skip is a state chip: the dock reflects Ctrl/Shift/touch hold live (see
  // setSkipping, which updates it without re-rendering the line).
  syncSkipButton(el.querySelector('[data-act="skip"]'), h.skip.active);
  // Fullscreen is a browser capability, not a reader setting: the menu item
  // only exists where the API can take the document fullscreen. An installed
  // PWA is already fullscreen, so it stays hidden there too. The inline
  // display is required: the compact HUD gives its menu items
  // `display: block`, which outranks the `hidden` attribute.
  const fsBtn = el.querySelector('[data-act="fullscreen"]') as HTMLButtonElement | null;
  if (fsBtn) {
    const fsAvailable = isFullscreenAvailable();
    fsBtn.hidden = !fsAvailable;
    fsBtn.style.display = fsAvailable ? "" : "none";
  }

  const allVol = h.settings.allVol ?? 1;
  const seVol = effectiveChannelGain(allVol, h.settings.seVol ?? 0.765);
  const voiceVol = effectiveChannelGain(allVol, h.settings.voiceVol);
  const bgmVol = effectiveChannelGain(allVol, h.settings.bgmVol);
  const movieQuality = h.settings.movieQuality ?? 0;
  voiceMixLevel = voiceVol;
  const stage = el.querySelector("#stage") as HTMLElement;
  const shell = el.querySelector(".reader") as HTMLElement;
  const plate = el.querySelector("#textplate") as HTMLElement;
  const box = el.querySelector("#textbox") as HTMLElement;
  const ch = el.querySelector("#choices") as HTMLElement;
  const hint = el.querySelector("#hint") as HTMLElement;

  // Sequenced inter-event transitions (Wait (4,194), WaitSE (4,168), blocking
  // colour/backdrop fades, and multi-phase BGM/SE cues between lines). Only
  // runs on forward play (never on save load, seek, or same-line re-render).
  if (activeTransition) {
    if (activeTransition.script === pos.script && activeTransition.ev === pos.event) {
      activeTransition.el = el;
      activeTransition.hooks = h;
      const curPhase = activeTransition.phases[Math.max(0, activeTransition.phaseIndex - 1)];
      if (h.skip.active && (!curPhase || !isPhaseUninterruptible(curPhase))) {
        settleActiveTransition(true);
        return;
      }
      shell.classList.toggle("text-hidden", textHidden);
      if (!curPhase?.waitKey) {
        advanceHandler = () => settleActiveTransition(false);
      }
      return;
    }
    cancelActiveTransition();
  }

  if (!stageSeekPending && transitionCursor) {
    const sameScriptForward = transitionCursor.script === pos.script && pos.event > transitionCursor.ev;
    const freshScriptEntry = transitionCursor.script !== pos.script && pos.event <= 2;
    if (sameScriptForward || freshScriptEntry) {
      const callWaits = freshScriptEntry ? waitsBeforeScriptCall(router, transitionCursor, pos.script) : [];
      const fullRecs = bnrLookup?.(pos.script) ?? [];
      if (fullRecs.length || callWaits.length) {
        const ranges = activeExecutedRanges(save);
        let afterMovieEv = -1;
        for (let i = 0; sc?.events && i < pos.event; i++) {
          if (sc.events[i]?.t === "movie" && cueInExecutedRanges(ranges, i, pos.event)) {
            afterMovieEv = i;
          }
        }
        const fromEv = sameScriptForward ? transitionCursor.ev : -1;
        const slice = collectTransitionSlice(fullRecs, fromEv, pos.event, ranges, afterMovieEv);
        const phases = planTransitionPhases([...callWaits, ...slice], bnrVersion);
        const canRunUnderSkip = !h.skip.active || hasUninterruptiblePhase(phases);
        const only = phases.length === 1 ? phases[0]! : null;
        const onlyIdleWait = !!only && only.waitMs === 0 &&
          !only.waitsForImage && !only.waitsForColour && !only.waitKey &&
          ((only.waitAmbCh !== undefined && !only.startsWaitedAmb && !(seVol > 0 && isAmbChannelActive(only.waitAmbCh))) ||
           (only.waitVoiceCh !== undefined && !only.startsWaitedVoice && !(voiceVol > 0 && isVoiceChannelActive(only.waitVoiceCh))) ||
           (only.waitsForCamera && !only.startsWaitedCamera && !sceneCameraBusy(sceneVfxPlayback?.camera) && !sceneVfxPlayback?.camera.paused));
        if (canRunUnderSkip && needsTransitionSequence(phases) && !onlyIdleWait) {
          startActiveTransition(el, h, fullRecs, fromEv, phases);
          return;
        }
      }
    }
  }
  const justCompletedTransition = transitionCompletedFor?.script === pos.script &&
    transitionCompletedFor.ev === pos.event;
  transitionCompletedFor = null;
  transitionCursor = { script: pos.script, ev: pos.event };

  sceneVfxPlayback = reconcileSceneVfx(
    sceneVfxPlayback,
    pos.script,
    pos.event,
    bnrLookup?.(pos.script) ?? null,
    activeExecutedRanges(save),
    h.skip.active,
    knownLuts,
  );
  const waitingForColour = sceneColourBlocksAdvance(sceneVfxPlayback.colour, h.skip.active);
  const movieNext = ev?.t === "movie" && !waitingForColour;
  if (movieNext && sceneVfxPlayback.colour.active) {
    sceneVfxPlayback = {
      ...sceneVfxPlayback,
      colour: settleSceneColour(sceneVfxPlayback.colour),
    };
  }
  if (movieNext && sceneCameraBusy(sceneVfxPlayback.camera)) {
    sceneVfxPlayback = {
      ...sceneVfxPlayback,
      camera: settleSceneCamera(sceneVfxPlayback.camera),
    };
  }
  const sceneVfx = sceneVfxPlayback;

  paintStage(stage, save, bgmVol, !!h.demo, !!h.settings.dev, movieNext, sceneVfx, undefined, undefined, justCompletedTransition);
  syncSceneColourTimer(stage, movieNext);
  syncSceneCameraTimer(stage, movieNext);
  paintPresentation(shell, save, ev);
  fireSe(save, seVol);
  updateAmbient(save, seVol, movieNext, sc?.events);
  const dialogueEvent = ev?.t === "say" || ev?.t === "narrate";
  const destSameLine = dialogueEvent && lastPainted?.key === `${pos.script}:${pos.event}`;
  const destWasRead = dialogueEvent
    ? (destSameLine ? currentWasRead : isRead(save))
    : false;
  const effectiveVoiceSkip = dialogueEvent
    ? skipSuppressesVoice(h.skip.active, h.settings.skipRead, destWasRead)
    : h.skip.active;
  if (dialogueEvent) currentWasRead = destWasRead;
  updateExternalVoices(save, voiceVol, movieNext, sc?.events, effectiveVoiceSkip);
  // Hide-text state survives a re-render (Auto toggle, settings) but never
  // leaks in from another screen with no visible way to undo it.
  shell.classList.toggle("text-hidden", textHidden);
  shell.querySelectorAll<HTMLButtonElement>('[data-quick], [data-act="saves"]').forEach(button => {
    button.disabled = router.replay !== 0;
  });
  box.classList.remove("prompt-only");
  plate.classList.remove("prompt-only", "movie-host", "transition-hidden");
  delete box.dataset.typing;
  // A previous long line's overflow flags must not mask the next paint
  // (a choice prompt is short, but it inherited the old fade).
  delete box.dataset.overflow;
  delete box.dataset.fadeTop;
  delete box.dataset.fadeBottom;
  ch.innerHTML = "";
  hint.style.display = "";
  hint.classList.remove("loading");
  hint.textContent = t("readerHint");
  advanceHandler = null;

  if (waitingForColour) {
    box.innerHTML = `<div class="narrate dim beat"></div>`;
    hint.textContent = t("finishingTransition");
    hint.classList.add("loading");
    return;
  }

  const recordEndings = (unlocked?: readonly string[], ending?: string, verbKey: UiKey = "endingRecorded"): boolean => {
    if (router.replay !== 0) return false;
    const ids = [...(unlocked ?? []), ...(ending ? [ending] : [])];
    let added = false;
    for (const id of ids) {
      if (!id || save.endings.includes(id)) continue;
      save.endings.push(id);
      h.notify(t(verbKey, { id }));
      added = true;
    }
    return added;
  };

  if (!ev) {
    // Past the end of a script: try to keep going (heals stale saves),
    // else offer wayfinding instead of stranding the player.
    const cont = router.advance(pos, save.flags);
    const added = recordEndings(cont.unlockedEndings, cont.ending);
    if (!cont.ended) {
      save.position = skipLatches(router, cont.pos, save.flags, (id) => recordEndings([id]));
      if (!save.visited.includes(save.position.script)) save.visited.push(save.position.script);
      pushLog(router, save);
      persistAutosave(save, h.notify);
      h.onChange();
      return;
    }
    if (added) persistAutosave(save, h.notify);
    box.innerHTML = `<div class="narrate">${escapeAttr(t("endOfScript", { script: pos.script }))}</div>
      <div class="dim">${escapeAttr(t("endOfScriptNote"))}</div>`;
    hint.style.display = "none";
    const back = document.createElement("button");
    back.className = "choice-btn";
    back.textContent = t("backToTitle");
    back.onclick = (e) => {
      e.stopPropagation();
      h.open("title");
    };
    ch.appendChild(back);
    advanceHandler = null;
    return;
  }

  if (ev.t === "choice") {
    hint.style.display = "none";
    plate.classList.add("prompt-only");
    box.classList.add("prompt-only");
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    el.querySelector(".reader")?.classList.remove("stage-idle");
    const node = router.flowNode(pos);
    const choiceDate = displayDate(node?.date, !!h.settings.dev);
    box.innerHTML = `<div class="narrate choice-prompt">${escapeAttr(t("choicePrompt"))}${
      choiceDate ? ` <span class="dim">${escapeAttr(choiceDate)}</span>` : ""
    }</div>`;
    const optStates = new Map(router.choiceOptions(pos, save.flags).map((s) => [s.n, s]));
    for (const o of ev.options) {
      const st = optStates.get(o.n);
      if (st && !st.visible) continue;
      const locked = st ? !st.unlocked : false;
      const gate = node?.gated?.[String(o.n)] ?? null;
      const b = document.createElement("button");
      b.className = locked ? "choice-btn locked" : "choice-btn";
      if (locked) b.disabled = true;
      // `(needs ...)` is a flow-annotation gate string: mechanics, not
      // story. Hidden unless dev mode is on.
      const lockHtml = locked
        ? ` <span class="lock">(${escapeAttr(t("exLocked"))}${gate && h.settings.dev ? ` · ${escapeAttr(gate)}` : ""})</span>`
        : gate && h.settings.dev
          ? ` <span class="lock">(${escapeAttr(gate)})</span>`
          : "";
      b.innerHTML = renderText(o.text) + lockHtml;
      b.onclick = (e) => {
        e.stopPropagation();
        if (locked) return;
        if (sceneColourBlocksAdvance(sceneVfxPlayback?.colour, h.skip.active)) return;
        if (h.skip.active) settleSceneColourForSkip();
        h.onManualInput?.();
        cutVoice();
        const r = router.pick(pos, o.n, save.flags);
        save.picks[node?.id ?? `${pos.script}:${pos.event}`] = o.n;
        recordEndings(r.unlockedEndings, r.ending);
        if (r.ended) {
          persistAutosave(save, h.notify);
          if (router.replay === 0) h.notify(r.ending ? t("endingReached", { id: r.ending }) : t("routeEnd"));
          h.open("title");
          return;
        }
        save.position = skipLatches(router, r.next, save.flags, (id) => recordEndings([id]));
        if (!save.visited.includes(save.position.script)) save.visited.push(save.position.script);
        pushLog(router, save);
        persistAutosave(save, h.notify);
        h.onChange();
      };
      ch.appendChild(b);
    }
    advanceHandler = null;
    return;
  }

  if (ev.t === "say" || ev.t === "narrate") {
    const key = `${pos.script}:${pos.event}`;
    const sameLine = lastPainted?.key === key;
    // A re-render from the backlog/settings/chart, or an Auto toggle, must
    // not re-type a line that was already fully shown.
    const alreadyDone = sameLine && lastPainted!.done;
    const wasRead = sameLine ? currentWasRead : isRead(save);
    const skippingLine = skipSuppressesVoice(h.skip.active, h.settings.skipRead, wasRead);
    if (!alreadyDone) {
      const voice = voiceUrlFor(pos.script, pos.event, ev);
      // A muted player must not be held on the loading plate for audio they
      // cannot hear; the text is the whole line then.
      if (voiceVol > 0 && !skippingLine &&
        !eroSuppressed(pos.script, pos.event) &&
        gateVoice(h, save, voice) === "wait") {
        // Keep the stage and chrome, but do not show text whose voice has
        // not arrived: the user cannot read past a silent line by clicking.
        lastPainted = null;
        const who = ev.t === "say" && displaySpeaker(save, ev)
          ? `<div class="speaker">${escapeAttr(displaySpeaker(save, ev))}</div>` : "";
        box.innerHTML = `${who}<div class="narrate line-loading" role="status" aria-live="polite"><i class="spinner" aria-hidden="true"></i> ${t("loadingVoice")}</div>`;
        plate.setAttribute("aria-busy", "true");
        advanceHandler = null;
        hint.textContent = t("loadingVoice");
        hint.classList.add("loading");
        return;
      }
    }
    plate.removeAttribute("aria-busy");
    if (skippingLine) cutVoice();
    else if (!alreadyDone) playVoice(save, ev, voiceVol);
    // Capture whether this line was read BEFORE this display: markRead()
    // runs now, so checking isRead() later in scheduleAuto() always said
    // "read" and Ctrl-skip ignored the read-only setting entirely.
    currentWasRead = wasRead;
    markRead(save);
    const { who, outer, full } = renderDialogueMarkup(save, ev);
    const wasPrePopulated = novelShowPrePopulatedKey === key;
    if (wasPrePopulated) novelShowPrePopulatedKey = null;
    const reduceMotion = typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const speed = h.skip.active || reduceMotion || wasPrePopulated ? 0 : h.settings.textSpeed;
    if (speed > 0 && !alreadyDone) {
      lastPainted = { key, full, done: false };
      startTypewriter(box, full, ev.text, who, outer, speed, () => {
        lastPainted = { key, full, done: true };
        resetBoxScroll(box);
        scheduleAuto(h);
      });
      resetBoxScroll(box);
    } else {
      // Instant reveal (speed 0) or a previously completed line.
      box.innerHTML = full;
      lastPainted = { key, full, done: true };
      resetBoxScroll(box);
      scheduleAuto(h);
    }
    advanceHandler = () => {
      if (!alreadyDone && completeTypewriter(box, full)) {
        // A manual completion must still arm auto/skip, or the line sits
        // forever in auto mode until another event re-renders.
        lastPainted = { key, full, done: true };
        scheduleAuto(h);
        return; // first click completes
      }
      stepForward(h);
    };
    // Returning from an overlay re-renders the same line without starting a
    // new clip: restore its caption from the still-playing element.
    syncVoiceCaption(pos.script, pos.event, ev);
    preloadMovieAhead(nextMovieUrl(h, pos));
    warmAhead(h, pos);
    return;
  }

  if (ev.t === "movie") {
    lastPainted = null;
    // The film owns the stage: hide the dialogue plate entirely and let
    // the movie layer render its own chrome (subtitles + HUD).
    clearCaptions();
    plate.classList.add("movie-host");
    box.innerHTML = "";
    hint.style.display = "none";
    const movieKey = { script: pos.script, event: pos.event };
    // P0/P1-1: capture the *save object* the film opened on, not just its
    // position. `loadSaveIntoGame()` swaps `save` wholesale, and a save that
    // happens to stand on the same script:event would still let a stale
    // onended advance the newly loaded story one line.
    const movieSave = save;
    const url = movieUrl(ev.id, movieQuality);
    openMovie(el.querySelector(".reader") as HTMLElement, {
      id: ev.id,
      url,
      subtitleUrl: url ? subtitleUrl(ev.id, movieQuality) : null,
      volume: bgmVol,
      canSkip: movieCanSkip(ev.movieFlag, ev.movieFlagConf, flag => !!h.movieSeen?.(flag)),
      hooks: {
        onOpen: () => {
          duckForMovie(true);
          // A Ctrl held into the movie must stop here: releasing skip means
          // it cannot blast through the first post-film line when the film
          // ends and the reader re-renders. main.ts clears its own flag via
          // onSkipStop, so a still-held Ctrl needs a fresh keydown.
          if (h.skip.active) {
            h.skip.active = false;
            h.onSkipStop();
          }
          clearAuto();
        },
        onClose: (advancing) => duckForMovie(false, advancing),
        onFinish: (completed) => {
          // Idempotent inside the module, but a screen change (save load,
          // backlog jump) may have moved the story on meanwhile: only
          // advance if this is still the same save standing on the same
          // movie event.
          if (!currentSaveMatches(movieSave, save, movieKey)) return;
          if (completed && ev.movieFlagConf === "high" && ev.movieFlag !== undefined && ev.movieFlag >= 200) h.onMovieComplete?.(ev.movieFlag);
          stepForward(h);
        },
      },
    });
    advanceHandler = null;
    return;
  }

  lastPainted = null;
  plate.classList.remove("movie-host");
  // Directives / latches auto-advance on click.
  const label =
    ev.t === "image" ? `Image ${ev.file} [${ev.layer ?? "?"}]` :
    ev.t === "filter" ? `Colour grade ${ev.file}` :
    ev.t === "anim" ? `Animation ${ev.file} [${ev.layer ?? "?"}]` :
    ev.t === "bgm" ? `Music ${ev.file}` :
    ev.t === "latch" ? `Flag ${ev.name}` :
    ev.t === "jump" ? `Branch ${ev.kind} ${ev.targets.join(" ")}` :
    ev.t === "layer" ? `Layer ${ev.layer}` : "…";
  // Mechanical labels are dev-only; for players the beat is instantaneous
  // and silent, so an empty plate that fades is friendlier than jargon.
  box.innerHTML = h.settings.dev
    ? `<div class="narrate dim">${escapeAttr(label)}</div>`
    : `<div class="narrate dim beat"></div>`;
  advanceHandler = () => stepForward(h);
  preloadMovieAhead(nextMovieUrl(h, pos));
  warmAhead(h, pos);
}

/** Scroll a freshly painted line back to its first line, and flag whether
 * the content overflows so the plate can show its subtle top/bottom fade.
 * Long lines (400–1000+ chars) scroll inside the plate; the opening must
 * always be visible, never clipped above the frame. Both the inner scroller
 * and its portrait parent (`.reader-bottom` scrolls in flow layout) are
 * reset, or a portrait reader keeps the previous line's offset. */
function resetBoxScroll(box: HTMLElement): void {
  box.scrollTop = 0;
  const bottom = box.closest(".reader-bottom") as HTMLElement | null;
  if (bottom) bottom.scrollTop = 0;
  updateOverflowFlag(box);
}

function updateOverflowFlag(box: HTMLElement): void {
  // Measured after layout: a synchronous read here forces one reflow per
  // painted line, which is cheaper than a scrollbar that lies.
  requestAnimationFrame(() => {
    if (!box.isConnected) return;
    const over = box.scrollHeight - box.clientHeight > 4;
    if (over) box.dataset.overflow = "1";
    else delete box.dataset.overflow;
    syncOverflowEdges(box);
  });
}

/** Publish which edges are actually clipped: the top fade must disappear at
 * scrollTop 0 (otherwise the first line reads as greyed out) and the bottom
 * fade at the end of the text. */
function syncOverflowEdges(box: HTMLElement): void {
  const data = box.dataset;
  if (!data) return; // plain test double / exotic DOM: nothing to publish
  if (!data.overflow) {
    delete data.fadeTop;
    delete data.fadeBottom;
    return;
  }
  const top = box.scrollTop > 1;
  const bottom = box.scrollTop + box.clientHeight < box.scrollHeight - 2;
  if (top) data.fadeTop = "1";
  else delete data.fadeTop;
  if (bottom) data.fadeBottom = "1";
  else delete data.fadeBottom;
}

/** Position guard for the movie finish hook. */
export function currentPositionMatches(save: SaveData, at: { script: string; event: number }): boolean {
  return save.position.script === at.script && save.position.event === at.event;
}

/** Full identity guard for a hook captured at render time: the same object
 * must still be the live save AND still stand on the same script:event.
 * `loadSaveIntoGame()` replaces the save object (even when the new save
 * stands on the identical position), so reference equality is required to
 * prove a stale movie/branch hook cannot advance a freshly loaded story. */
export function currentSaveMatches(
  captured: SaveData,
  live: SaveData,
  at: { script: string; event: number },
): boolean {
  return captured === live && currentPositionMatches(live, at);
}

/** Look ahead from the current position for the next movie cue and warm
 * its metadata while the player reads. Bounded scan: a movie is usually a
 * handful of events away, and a full-script scan on every render would
 * cost more than the buffer it saves. The default window covers the longest
 * directive run between two films (a scene change can be ~90 events), so a
 * back-to-back chain (1013, mv08 -> mv09) still warms its second film. */
export function nextMovieUrl(
  h: { router: Router; save: SaveData; settings?: { movieQuality?: 0 | 1 | 2 } },
  pos: Position,
  lookahead = 120,
): string | null {
  const sc = h.router.scripts.get(pos.script);
  if (!sc) return null;
  const from = pos.event + 1;
  const to = Math.min(sc.events.length, from + Math.max(0, lookahead));
  const quality = h.settings?.movieQuality ?? 0;
  for (let i = from; i < to; i++) {
    const e = sc.events[i];
    if (e.t === "movie") return movieUrl(e.id, quality);
  }
  return null;
}

/** Progressive typewriter that preserves markup: reveal span by span. */
function startTypewriter(box: HTMLElement, full: string, raw: string, who: string, outer: string, cps: number, onDone: () => void): void {
  if (typeTimer !== null) {
    clearInterval(typeTimer);
    typeTimer = null;
  }
  const spans = spanize(raw);
  const total = spans.reduce((a, s) => a + plainLength(s.text), 0);
  if (total === 0) {
    box.innerHTML = full;
    onDone();
    return;
  }
  // Place the partial line and an inaccessible sizing copy in one grid
  // cell. Finishing or interrupting the line replaces both in one paint.
  const visible = document.createElement("div");
  const space = document.createElement("div");
  space.className = "typing-space";
  space.setAttribute("aria-hidden", "true");
  space.innerHTML = full;
  box.innerHTML = "";
  box.appendChild(visible);
  box.appendChild(space);
  const t0 = performance.now();
  const render = (shown: number) => {
    let rest = shown;
    let html = "";
    for (const sp of spans) {
      const len = plainLength(sp.text);
      const take = Math.max(0, Math.min(len, rest));
      rest -= take;
      html += renderSpanPartial(sp, take);
      if (rest <= 0 && take < len) break;
    }
    // Same wrapper shape as the finished line: speaker label + style div.
    visible.innerHTML = `${who}<div class="${outer}">${html}</div>`;
  };
  box.dataset.typing = "1";
  const tick = () => {
    const shown = Math.floor(((performance.now() - t0) / 1000) * cps);
    if (shown >= total) {
      // STOP THE INTERVAL before onDone: leaving it running re-fired
      // onDone -> scheduleAuto every 30 ms, which perpetually cleared the
      // pending auto-advance/skip timer (Ctrl-skip and auto mode never
      // fired) and re-rendered the finished box 30x/s (visible flicker).
      if (typeTimer !== null) {
        clearInterval(typeTimer);
        typeTimer = null;
      }
      box.innerHTML = full;
      delete box.dataset.typing;
      onDone();
      return;
    }
    render(shown);
  };
  typeTimer = window.setInterval(tick, 30);
  tick();
}

function plainLength(s: string): number {
  return s.replace(/\\k/g, "  ").replace(/\\n/g, " ").length;
}

/** Partial-span renderer for the typewriter (exported for unit tests).
 * Mirrors renderText(): escape first, then convert breaks. */
export function renderSpanPartial(sp: TextSpan, take: number): string {
  const esc = (x: string) => x.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  // Mirror renderText(): escape first, THEN convert breaks (never the reverse).
  let t = esc(sp.text).replace(/\\k/g, "<br><br>").replace(/\\n/g, "<br>");
  // cut visible chars (approximate on escaped text; fine for latin + JP)
  const cut = (html: string, n: number) => {
    let out = "", count = 0, i = 0;
    while (i < html.length && count < n) {
      if (html.startsWith("<br>", i)) { out += "<br>"; i += 4; continue; }
      if (html[i] === "&") {
        const semi = html.indexOf(";", i);
        if (semi > 0) { out += html.slice(i, semi + 1); i = semi + 1; count++; continue; }
      }
      out += html[i]; i++; count++;
    }
    return out;
  };
  t = cut(t, take);
  if (sp.rubyBase) {
    let remaining = take;
    t = "";
    for (const part of sp.rubyBase) {
      if (remaining <= 0) break;
      t += renderSpanPartial({ text: part.text, whisper: part.whisper }, remaining);
      remaining -= plainLength(part.text);
    }
  }
  if (sp.ruby !== undefined) {
    t = `<ruby>${t}<rt>${esc(sp.ruby)}</rt></ruby>`;
  }
  return `<span${sp.whisper ? ' class="whisper"' : ""}>${t}</span>`;
}

/** Complete in-progress typing; returns true if it was typing. */
function completeTypewriter(box: HTMLElement, full: string): boolean {
  if (!box.dataset.typing) return false;
  if (typeTimer !== null) {
    clearInterval(typeTimer);
    typeTimer = null;
  }
  box.innerHTML = full;
  delete box.dataset.typing;
  return true;
}

/** Pure skip-read gate (test-pinned): read-only skip must stop at a line
 * that had not been displayed before this render. */
export function skipBlocked(active: boolean, skipRead: boolean, wasRead: boolean): boolean {
  return active && skipRead && !wasRead;
}

/** Ordinary voiced lines play when skip is idle or read-only skip is stopped
 * on unread text. Fast-forward suppresses voice only while it can advance. */
export function skipSuppressesVoice(active: boolean, skipRead: boolean, wasRead: boolean): boolean {
  return active && !skipBlocked(true, skipRead, wasRead);
}

/** Auto-advance scheduling (auto mode + Ctrl-held skip mode).
 * Read-mode skip halts on the first unread line (never advances past it). */
function scheduleAuto(h: ReaderHooks): void {
  clearAuto();
  if (!readerLive || textHidden || activeTransition) return;
  const isDemoAuto = !h.skip.active && h.settings.autoDelay <= 0 && currentDemoMode;
  const delay = h.skip.active
    ? 120
    : h.settings.autoDelay > 0
      ? h.settings.autoDelay
      : isDemoAuto
        ? Math.max(SCENE_FRAME_MS, Math.round((Math.max(0, currentDemoTicks) * 1000) / 60))
        : 0;
  if (!isDemoAuto && delay <= 0) return;
  const ev = h.router.at(h.save.position);
  if (!ev || ev.t === "choice") return; // never auto-pick
  // A playing film advances on its own `ended` (its own duration), and a
  // missing-movie card waits for Continue. Auto must not skip past it.
  if (ev.t === "movie" || moviePlaying()) return;
  if (skipBlocked(h.skip.active, h.settings.skipRead, currentWasRead)) {
    h.skip.active = false;
    h.onSkipStop();
    return;
  }
  if (sceneColourBlocksAdvance(sceneVfxPlayback?.colour, h.skip.active)) return;
  autoTimer = window.setTimeout(() => {
    autoTimer = null;
    if (!readerLive) return;
    if (skipBlocked(h.skip.active, h.settings.skipRead, currentWasRead)) {
      h.skip.active = false;
      h.onSkipStop();
      return;
    }
    if (h.skip.active) {
      const cur = h.router.at(h.save.position);
      if (cur && cur.t !== "choice") stepForward(h);
      return;
    }
    stepForward(h);
  }, delay);
}

/** Live skip control from main.ts (Ctrl down/up, window blur). Mutates the
 * shared state and (re)starts the 120 ms advance loop without re-rendering
 * — a re-render would restart the typewriter mid-line (the flicker bug). */
let curHooks: ReaderHooks | null = null;
export function setSkipping(active: boolean): void {
  if (!curHooks) return;
  curHooks.skip.active = active;
  // Paint the dock chip from the same call: a re-render would restart the
  // typewriter mid-line, and the button would lie about the live state.
  syncSkipButton(typeof document === "undefined"
    ? null
    : document.querySelector('.reader [data-act="skip"]'), active);
  if (active) {
    if (activeTransition) {
      const curPhase = activeTransition.phases[Math.max(0, activeTransition.phaseIndex - 1)];
      if (!curPhase || !isPhaseUninterruptible(curPhase)) {
        settleActiveTransition(true);
      }
      return;
    }
    if (!skipBlocked(true, curHooks.settings.skipRead, currentWasRead)) {
      cutVoice();
      stopAllNonLoopVoiceChannels();
    }
    // Ctrl pressed while a voiced line is still on the loading plate:
    // repaint immediately with the gate bypassed, then let skip run.
    if (voiceGate) {
      clearVoiceGate();
      curHooks.onChange();
      return;
    }
    scheduleAuto(curHooks);
  } else {
    clearAuto();
  }
}

function clearAuto(): void {
  if (autoTimer !== null) {
    clearTimeout(autoTimer);
    autoTimer = null;
  }
}

export function stepForward(h: ReaderHooks): void {
  const { router, save } = h;
  // Never advance past an active inter-event transition (Auto or hide/reveal
  // re-arming scheduleAuto must not skip the pending destination line).
  if (activeTransition) return;
  // Ctrl-skip must never blast through a movie: a 5-minute film would be
  // over in 120 ms. The viewer presses Skip explicitly instead.
  if (moviePlaying()) return;
  // Nor may auto outrun a voice clip that is still loading; Ctrl-skip opts
  // out of the gate (see voiceGateBlocking).
  if (voiceGateBlocking(h)) return;
  if (sceneColourBlocksAdvance(sceneVfxPlayback?.colour, h.skip.active)) return;
  if (h.skip.active) settleSceneColourForSkip();
  if (h.skip.active) {
    cutVoice();
    stopAllNonLoopVoiceChannels();
  }
  lastPainted = null;
  const recordEnding = (id: string, verbKey: UiKey = "endingRecorded") => {
    if (router.replay !== 0 || !id || save.endings.includes(id)) return;
    save.endings.push(id);
    h.notify(t(verbKey, { id }));
  };
  const r = router.advance(save.position, save.flags);
  if (r.ended) {
    for (const id of r.unlockedEndings ?? []) recordEnding(id, "endingReached");
    if (router.replay === 0 && r.ending && !save.endings.includes(r.ending)) {
      save.endings.push(r.ending);
    }
    persistAutosave(save, h.notify);
    if (router.replay === 0) h.notify(r.ending ? t("endingReached", { id: r.ending }) : t("routeEnd"));
    h.open("title");
    return;
  }
  for (const id of r.unlockedEndings ?? []) recordEnding(id);
  save.position = skipLatches(router, r.pos, save.flags, (id) => recordEnding(id));
  if (!save.visited.includes(save.position.script)) save.visited.push(save.position.script);
  pushLog(router, save);
  persistAutosave(save, h.notify);
  h.onChange();
}

function waitsBeforeScriptCall(
  router: Router, caller: { script: string; ev: number }, callee: string,
) {
  const event = caller.ev + 1;
  const jump = router.at({ script: caller.script, event });
  if (jump?.t !== "jump" || jump.kind !== "bare" || !jump.targets.includes(callee)) return [];
  return (bnrLookup?.(caller.script) ?? [])
    .filter((rec) => rec.ev === event && rec.conf === "high" && rec.beforeCall && rec.wait !== undefined)
    .map((rec) => ({ rec, recordIndex: -1 }));
}

/** Skip consecutive latch/directive events so the box shows text first. */
export function skipLatches(
  router: Router,
  pos: Position,
  flags: Flags,
  onEnding?: (ending: string) => void,
): Position {
  let p = { ...pos };
  for (let i = 0; i < 200; i++) {
    const ev = router.at(p);
    if (!ev) break;
    if (
      ev.t === "latch" ||
      ev.t === "image" ||
      ev.t === "filter" ||
      ev.t === "bgm" ||
      ev.t === "anim" ||
      ev.t === "layer" ||
      ev.t === "jump"
    ) {
      const r = router.advance(p, flags);
      for (const id of r.unlockedEndings ?? []) onEnding?.(id);
      if (r.ending) onEnding?.(r.ending);
      if (r.ended) break;
      if (r.pos.script === p.script && r.pos.event === p.event) break;
      p = r.pos;
      continue;
    }
    break;
  }
  return p;
}

export function pushLog(router: Router, save: SaveData): void {
  const ev: ScenarioEvent | null = router.at(save.position);
  if (ev && (ev.t === "say" || ev.t === "narrate")) {
    const text = plainText(ev.text);
    const speaker = ev.t === "say" ? displaySpeaker(save, ev) : "";
    const key = `${save.position.script}:${save.position.event}`;
    if (save.lastLogged !== key) {
      save.lastLogged = key;
      save.log.push({
        speaker,
        text,
        at: { script: save.position.script, event: save.position.event },
      });
      if (save.log.length > 500) save.log.shift();
    }
  }
}

function paintStage(
  stage: HTMLElement,
  save: SaveData,
  bgmVol: number,
  demo: boolean,
  dev: boolean,
  /** Clear bitmap overlays and suspend stage colour updates for movie cues. */
  movieNext = false,
  vfx?: SceneVfxPlayback,
  recsOverride?: BnrRec[] | null,
  transitionPhaseRecs?: readonly BnrRec[],
  justCompletedTransition = false,
  onImageReady?: () => void,
): void {
  const chromaBase = vfx?.chromaBase;
  const seeking = stageSeekPending;
  const st = stageImageState(save, chromaBase, recsOverride);
  let lastImageLayer: "bak" | "grp" | null = null;
  if (transitionPhaseRecs) {
    for (const r of transitionPhaseRecs) {
      if ((r.layer === "bak" || r.layer === "grp") && !r.clear && !r.bgReuse && r.stems?.length) {
        lastImageLayer = r.layer;
      }
    }
  }
  paintBackdrop(
    stage,
    st,
    stageTransitionMs(st.fadeMs, stageSeekPending),
    lastImageLayer === "bak" ? onImageReady : undefined,
    chapterOfScript(save.position.script),
  );
  // The demo has no game assets; draw an original placeholder scene rather
  // than an empty stage. It is removed as soon as a real backdrop or an
  // engine clear takes over.
  const demoScene = stage.querySelector(":scope > .demo-scene");
  if (demo && !st.url && !st.cleared) {
    stage.style.backgroundImage = "none";
    stage.style.backgroundColor = "#000";
    if (!demoScene) {
      stage.insertAdjacentHTML("afterbegin", `<div class="demo-scene" aria-hidden="true">
        <div class="demo-moon"></div>
        <div class="demo-skyline"></div>
        <div class="demo-snowfield"></div>
      </div>`);
    }
  } else {
    demoScene?.remove();
  }
  // No cue at all (or an engine clear) is the game's own answer: a black
  // screen. Nothing is written across it — a "no backdrop" label was the
  // most immersion-breaking thing the old reader did. A missing install is
  // only ever a tiny corner tag, and only in dev mode.
  stage.classList.toggle("stage-black", !st.url && !(demo && !st.cleared));
  const tag = stage.querySelector(":scope > .stage-tag") as HTMLElement | null;
  const tagText = st.missingFile && dev ? `Missing ${st.missingFile}` : "";
  if (tagText) {
    if (tag) tag.textContent = tagText;
    else {
      const div = document.createElement("div");
      div.className = "stage-tag";
      div.textContent = tagText;
      stage.appendChild(div);
    }
  } else {
    tag?.remove();
  }
  // Art filters run in order: chroma, AMP grade, then scene tint.
  // BMP AMP scope is still unresolved, so the stage itself has no filter.
  stage.style.removeProperty("filter");
  const overlay = paintOverlay(
    stage,
    save,
    stageSeekPending,
    chromaBase,
    recsOverride,
    st.url,
    lastImageLayer === "grp" ? onImageReady : undefined,
  );
  if (onImageReady && !lastImageLayer) onImageReady();
  stageSeekPending = false;
  // Gallery unlock: the overlay filename is the engine CG id (v%06d; h%06d
  // is Region B part 1 = 1_000_000 + id). Fire on every paint; the parent
  // hook is idempotent and only writes when the profile actually grows.
  const cg = overlay ? /\/(tv|[vh])(\d{6})\.(?:png|webp|tga)$/i.exec(overlay) : null;
  if (cg) {
    const id = Number(cg[2]);
    curHooks?.onCg?.(cg[1]!.toLowerCase() === "h" ? 1_000_000 + id : id);
  }
  const spriteRetireSet = transitionPhaseRecs !== undefined
    ? new Set(transitionPhaseRecs)
    : justCompletedTransition
      ? new Set<BnrRec>()
      : undefined;
  if (!movieNext) paintSprites(stage, save, seeking, recsOverride, spriteRetireSet, transitionPhaseRecs !== undefined);
  else resetStageSprites(stage);
  if (movieNext) clearBmp(stage);
  else if (transitionPhaseRecs !== undefined) {
    paintBmpPhase(
      stage,
      recsOverride ?? bnrLookup?.(save.position.script) ?? null,
      transitionPhaseRecs,
      save.position.event,
      chapterOfScript(save.position.script),
      activeExecutedRanges(save),
      record => stageTransitionMs(imageFadeMs(record, bnrVersion), seeking),
    );
  } else {
    paintBmp(
      stage,
      save.position.script,
      save.position.event,
      bnrLookup?.(save.position.script) ?? null,
      chapterOfScript(save.position.script),
      activeExecutedRanges(save),
      record => stageTransitionMs(imageFadeMs(record, bnrVersion), seeking),
      justCompletedTransition,
    );
  }
  sceneAmpFilter = stageFilter(save);
  if (vfx) {
    paintSceneVfx(stage, vfx, movieNext, sceneAmpFilter);
    applySceneCameraOnStage(stage, vfx.camera, movieNext, recsOverride ?? bnrLookup?.(save.position.script) ?? null, transitionPhaseRecs ? undefined : save.position.event, activeExecutedRanges(save), transitionPhaseRecs);
  }
  if (transitionPhaseRecs === undefined) paintBgm(save, bgmVol);
}

function addVfxMatrixFilter(defs: SVGDefsElement, id: string): SVGFEColorMatrixElement {
  const filter = document.createElementNS("http://www.w3.org/2000/svg", "filter");
  filter.setAttribute("id", id);
  filter.setAttribute("color-interpolation-filters", "sRGB");
  const matrix = document.createElementNS("http://www.w3.org/2000/svg", "feColorMatrix");
  matrix.setAttribute("type", "matrix");
  filter.appendChild(matrix);
  defs.appendChild(filter);
  return matrix;
}

function ensureSceneVfxDefs(): NonNullable<typeof sceneVfxDefs> {
  if (sceneVfxDefs) return sceneVfxDefs;
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", "0");
  svg.setAttribute("height", "0");
  svg.setAttribute("aria-hidden", "true");
  svg.style.position = "absolute";
  const defs = document.createElementNS("http://www.w3.org/2000/svg", "defs");
  const backgroundColour = addVfxMatrixFilter(defs, "wa2-scene-colour-background");
  const environmentColour = addVfxMatrixFilter(defs, "wa2-scene-colour-environment");
  svg.appendChild(defs);
  document.body.appendChild(svg);
  sceneVfxDefs = { svg, defs, backgroundColour, environmentColour, chroma: new Map() };
  return sceneVfxDefs;
}

function matrixValues(matrix: readonly number[]): string {
  return matrix.map((value) => Number(value.toFixed(8)).toString()).join(" ");
}

function chromaFilterUrl(value: number, defs: NonNullable<typeof sceneVfxDefs>): string {
  const chroma = Math.max(0, Math.min(256, Math.trunc(value)));
  if (chroma === DEFAULT_CHROMA) return "";
  let matrix = defs.chroma.get(chroma);
  if (!matrix) {
    matrix = addVfxMatrixFilter(defs.defs, `wa2-image-chroma-${chroma}`);
    matrix.setAttribute("values", matrixValues(chromaMatrix(chroma)));
    defs.chroma.set(chroma, matrix);
  }
  return `url(#wa2-image-chroma-${chroma})`;
}

function resolveLutFilterCss(stem: string): string {
  const low = stem.trim().toLowerCase();
  if (!low) return "";
  if (lutAvailable(low)) return `url(#wa2lut-${low})`;
  return FILTER_CSS[low] ?? "";
}

function paintSceneVfx(
  stage: HTMLElement,
  state: SceneVfxPlayback,
  movieNext: boolean,
  ampFilter = "",
): void {
  if (movieNext) return;
  const defs = ensureSceneVfxDefs();
  defs.backgroundColour.setAttribute("values", matrixValues(sceneColourMatrix(state.colour.current, true)));
  defs.environmentColour.setAttribute("values", matrixValues(sceneColourMatrix(state.colour.current, false)));
  const background = "url(#wa2-scene-colour-background)";
  const environment = "url(#wa2-scene-colour-environment)";
  const hasEffctState = !!state.effctTouched?.bg || !!state.effctTouched?.char;
  const bgEffct = state.effctTouched?.bg
    ? resolveLutFilterCss(state.effct.background)
    : (hasEffctState ? "" : ampFilter);
  const charEffct = state.effctTouched?.char
    ? resolveLutFilterCss(state.effct.character)
    : (hasEffctState ? "" : ampFilter);
  const autoEffct = state.effct?.autoCharacter ? resolveLutFilterCss(state.effct.autoCharacter) : "";
  stage
    .querySelectorAll<HTMLElement>(":scope > img.stage-bg, :scope > img.stage-ov, :scope > canvas.stage-wipe-canvas")
    .forEach((el) => {
      const chroma = chromaFilterUrl(Number(el.dataset.chroma ?? DEFAULT_CHROMA), defs);
      el.style.filter = [chroma, bgEffct, background].filter(Boolean).join(" ");
    });
  stage.querySelectorAll<HTMLImageElement>(":scope > img:is(.stage-spr, .stage-spr-outgoing)").forEach((img) => {
    img.dataset.chroma = String(state.chroma.character);
    const chroma = chromaFilterUrl(state.chroma.character, defs);
    img.style.filter = [chroma, autoEffct, charEffct, environment].filter(Boolean).join(" ");
  });
  const envChain = [autoEffct, charEffct, environment].filter(Boolean).join(" ") || environment;
  (stage.closest(".reader") as HTMLElement | null)?.style.setProperty("--scene-environment-filter", envChain);
}

function stopSceneColourTimer(): void {
  if (sceneColourTimer !== null && typeof window !== "undefined") {
    window.clearInterval(sceneColourTimer);
  }
  sceneColourTimer = null;
  sceneColourStage = null;
  sceneColourOnDone = null;
}

function stopSceneCameraTimer(): void {
  if (sceneCameraTimer !== null && typeof window !== "undefined") {
    window.clearInterval(sceneCameraTimer);
  }
  sceneCameraTimer = null;
  sceneCameraStage = null;
  sceneCameraOnDone = null;
}

function stageHasDynamicCamera(
  recs: readonly BnrRec[] | null | undefined,
  cueEv: number | undefined,
  event: number | undefined,
  ranges?: readonly [number, number][],
  phaseRecs?: readonly BnrRec[],
): boolean {
  if (phaseRecs?.some((r) => !!r.bgCam)) return true;
  if (!recs?.length || cueEv === undefined) return false;
  const limit = event ?? Infinity;
  for (const r of recs) {
    if (r.conf !== "high" || !r.bgCam) continue;
    if (r.ev < cueEv || r.ev > limit) continue;
    if (event !== undefined && !cueInExecutedRanges(ranges, r.ev, event)) continue;
    return true;
  }
  return false;
}

function findActiveOverlayEl(stage: HTMLElement): HTMLImageElement | null {
  const els = [...stage.querySelectorAll(":scope > img.stage-ov")] as HTMLImageElement[];
  return els.find((el) => el.dataset.retiring !== "1" && el.dataset.pending !== "1") ?? null;
}

function reapplyStageCameraAfterReveal(stage: HTMLElement): void {
  if (!readerLive || !stage.isConnected || moviePlaying() || !sceneVfxPlayback) return;
  const vfxNow = sceneVfxPlayback;
  const curSave = curHooks?.save;
  const curRanges = curSave && curSave.position.script === vfxNow.cursor.script
    ? activeExecutedRanges(curSave)
    : undefined;
  if (activeTransition && activeTransition.script === vfxNow.cursor.script && activeTransition.ev === vfxNow.cursor.event) {
    const curPhase = activeTransition.phases[Math.max(0, activeTransition.phaseIndex - 1)];
    const recs = curPhase ? activeTransition.fullRecs.slice(0, curPhase.cutoffIndex + 1) : undefined;
    applySceneCameraOnStage(stage, vfxNow.camera, false, recs, vfxNow.cursor.event, curRanges, curPhase?.recs);
    return;
  }
  applySceneCameraOnStage(
    stage,
    vfxNow.camera,
    false,
    bnrLookup?.(vfxNow.cursor.script) ?? null,
    vfxNow.cursor.event,
    curRanges,
  );
}

function applySceneCameraOnStage(
  stage: HTMLElement,
  camera: SceneVfxPlayback["camera"] | undefined,
  movieNext: boolean,
  recs?: readonly BnrRec[] | null,
  event?: number,
  ranges?: readonly [number, number][],
  phaseRecs?: readonly BnrRec[],
  force = false,
): void {
  if (movieNext || !camera) return;
  const ov = findActiveOverlayEl(stage);
  const bg = stage.querySelector(':scope > img.stage-bg[data-active="1"]') as HTMLImageElement | null;
  const busy = sceneCameraBusy(camera) || camera.paused;
  const target = ov ?? bg;
  if (!target) return;
  const cueEvStr = target.dataset.cueEv;
  const cueEv = cueEvStr ? Number(cueEvStr) : undefined;
  const active = force || busy || stageHasDynamicCamera(recs, Number.isFinite(cueEv) ? cueEv : undefined, event, ranges, phaseRecs);
  if (!active) return;
  const pose = camera.pose;
  setStageImageTransform(target, {
    x: pose.x,
    y: pose.y,
    scaleX: pose.scaleX,
    scaleY: pose.scaleY,
    angle: pose.angle,
  }, pose.pivotX, pose.pivotY);
}

function syncSceneCameraTimer(
  stage: HTMLElement,
  movieNext: boolean,
  onDone?: () => void,
): void {
  sceneCameraStage = stage;
  sceneCameraOnDone = onDone ?? null;
  if (movieNext || !readerLive || !sceneVfxPlayback ||
      (!sceneCameraBusy(sceneVfxPlayback.camera) && !sceneVfxPlayback.camera.paused) ||
      typeof window === "undefined") {
    const done = sceneCameraOnDone;
    stopSceneCameraTimer();
    done?.();
    return;
  }
  if (sceneCameraTimer !== null) return;
  sceneCameraTimer = window.setInterval(() => {
    const target = sceneCameraStage;
    const state = sceneVfxPlayback;
    if (!readerLive || !target?.isConnected || !state || moviePlaying()) {
      stopSceneCameraTimer();
      return;
    }
    const nextCam = curHooks?.skip.active
      ? settleSceneCamera(state.camera)
      : advanceSceneCamera(state.camera);
    sceneVfxPlayback = { ...state, camera: nextCam };
    applySceneCameraOnStage(target, nextCam, false, undefined, undefined, undefined, undefined, true);
    if (!sceneCameraBusy(nextCam) && !nextCam.paused) {
      const done = sceneCameraOnDone;
      stopSceneCameraTimer();
      done?.();
    }
  }, SCENE_FRAME_MS);
}

function syncSceneColourTimer(
  stage: HTMLElement,
  movieNext: boolean,
  onDone?: () => void,
): void {
  sceneColourStage = stage;
  sceneColourOnDone = onDone ?? null;
  if (movieNext || !readerLive || !sceneVfxPlayback?.colour.active || typeof window === "undefined") {
    const done = sceneColourOnDone;
    stopSceneColourTimer();
    done?.();
    return;
  }
  if (sceneColourTimer !== null) return;
  sceneColourTimer = window.setInterval(() => {
    const target = sceneColourStage;
    const state = sceneVfxPlayback;
    if (!readerLive || !target?.isConnected || !state || moviePlaying()) {
      stopSceneColourTimer();
      return;
    }
    sceneVfxPlayback = {
      ...state,
      colour: curHooks?.skip.active
        ? settleSceneColour(state.colour)
        : advanceSceneColour(state.colour),
    };
    paintSceneVfx(target, sceneVfxPlayback, false, sceneAmpFilter);
    if (!sceneVfxPlayback.colour.active) {
      const done = sceneColourOnDone;
      stopSceneColourTimer();
      if (done) {
        done();
        return;
      }
      const hooks = curHooks;
      if (hooks && !hooks.router.at(hooks.save.position)) {
        if (hooks.skip.active) {
          clearAuto();
          stepForward(hooks);
        } else {
          hooks.onChange();
        }
      } else {
        hooks?.onChange();
      }
    }
  }, SCENE_FRAME_MS);
}

/** Skip owns the whole pending native command sequence and settles it once. */
function settleSceneColourForSkip(): void {
  if (!sceneVfxPlayback?.colour.active) return;
  sceneVfxPlayback = {
    ...sceneVfxPlayback,
    colour: settleSceneColour(sceneVfxPlayback.colour),
  };
  stopSceneColourTimer();
}

/** NovelMode/EroMode/DemoMode state at `event`: persistent script toggles. EroMode
 * feeds `eroVoiceAllowed` (the original `ero_voice` filter using
 * `voicemap.chars`); the CSS class is also available for presentation. */
export function resolveModes(
  recs: BnrData["recs"][string] | null | undefined,
  event: number,
  ranges?: readonly [number, number][],
): { novel: boolean; ero: boolean; novelHidden?: boolean; novelHideMs?: number; demo?: boolean; demoTicks?: number } {
  let novel = false;
  let ero = false;
  let novelHidden = false;
  let novelHideMs = 0;
  let demo = false;
  let demoTicks = 0;
  // Persistent state at/before the line. When a seek provides executed
  // ranges, ignore setters in untaken branches; an empty ranges list (demo/
  // legacy packs) falls back to replaying every record.
  for (const r of recs ?? []) {
    if (r.conf !== "high" || r.ev > event) continue;
    if (ranges && ranges.length > 0 &&
      !isEventInExecutedRanges(ranges, Math.floor(r.ev))) continue;
    if (r.novel !== undefined) {
      novel = r.novel;
      if (!novel) novelHidden = false;
    }
    if (r.novelHide !== undefined) {
      novelHidden = r.novelHide.hide;
      const frames = r.novelHide.frames === -1 ? 15 : r.novelHide.frames === -2 ? 30 : Math.max(0, r.novelHide.frames);
      novelHideMs = Math.round((frames * 1000) / 60);
    }
    if (r.ero !== undefined) ero = r.ero;
    if (r.demoMode !== undefined) {
      demo = r.demoMode.mode !== 0;
      demoTicks = r.demoMode.ticks;
    }
  }
  return {
    novel,
    ero,
    ...(novelHidden ? { novelHidden: true, novelHideMs } : novelHideMs > 0 ? { novelHideMs } : {}),
    ...(demo ? { demo: true, demoTicks } : {}),
  };
}

/** Presentation records for the current position: weather state (persistent
 * timeline), calendar badge and shake (transient, forward-step only). All
 * resolvers are conf:"high"-gated. */
/** Pure forward-step decision for transient presentation (calendar/shake):
 * a script change is forward as long as a previous cursor exists (scene
 * openings put the date at/before the first line); same-script steps need a
 * strictly later event. Exported for the regression test. */
export function isForwardPresentationStep(
  prev: { script: string; ev: number } | null,
  script: string,
  event: number,
): boolean {
  return !!prev && (prev.script !== script || event > prev.ev);
}

function applyReaderModes(
  reader: HTMLElement,
  modes: ReturnType<typeof resolveModes>,
  animateNovelFade: boolean,
  hideNovelPlate: boolean,
): void {
  currentEro = modes.ero;
  currentDemoMode = !!modes.demo;
  currentDemoTicks = modes.demoTicks ?? 0;
  reader.classList.toggle("novel-mode", modes.novel);
  reader.classList.toggle("ero-mode", modes.ero);
  reader.classList.toggle("demo-mode", currentDemoMode);
  const backingFadeMs = animateNovelFade && modes.novelHideMs ? `${modes.novelHideMs}ms` : "0ms";
  // When opening a settled message (`hideNovelPlate=false`) after NB (`novelHidden=true`),
  // lift `.novel-hidden` immediately so new prose does not fade in using NB's hide duration.
  const plateFadeMs = (hideNovelPlate || !modes.novelHidden) && animateNovelFade && modes.novelHideMs
    ? `${modes.novelHideMs}ms`
    : "0ms";
  reader.style.setProperty("--novel-fade-ms", plateFadeMs);
  reader.style.setProperty("--novel-backing-fade-ms", backingFadeMs);
  reader.classList.toggle("novel-hidden", modes.novel && hideNovelPlate && !!modes.novelHidden);
  reader.classList.toggle("novel-backing-hidden", modes.novel && !!modes.novelHidden);
}

function paintPresentation(
  reader: HTMLElement,
  save: SaveData,
  ev: ScenarioEvent | null,
): void {
  const script = save.position.script;
  const event = save.position.event;
  const prev = presentationCursor;
  presentationCursor = { script, ev: event };
  const recs = bnrLookup?.(script) ?? null;
  const ranges = activeExecutedRanges(save);
  const newScene = !!prev && prev.script !== script;
  const sameLine = !!prev && prev.script === script && prev.ev === event;
  const forward = isForwardPresentationStep(prev, script, event);
  const modes = resolveModes(recs, event, ranges);
  applyReaderModes(reader, modes, forward, false);
  const stamp = recs ? resolveCalendar(recs, event, ranges) : null;
  if (stamp) {
    const newRecord = !calendarCursor ||
      calendarCursor.script !== script ||
      calendarCursor.ev !== stamp.ev ||
      calendarCursor.seq !== stamp.seq;
    // Seed silently on the first render / load / backward jump: the badge is
    // a transient popup, not persistent state. A film owns the frame, so its
    // anchor is recorded without painting over the film.
    if (newRecord && forward && ev?.t !== "movie") {
      const action = calendarPopupAction(stamp);
      if (action === "hide") hideCalendar(reader);
      else if (action === "show") showCalendar(reader, stamp);
    }
    calendarCursor = { script, ev: stamp.ev, seq: stamp.seq };
  } else {
    calendarCursor = null;
  }
  const chName = chapterOfScript(script);
  if (!recs || !ev || ev.t === "movie") {
    // A film owns the frame; no weather state is painted behind it.
    settledBakResetPending = false;
    mountWeather(reader, null, { gradual: false, force: true, chapter: chName });
    continuousShakeKey = null;
    clearShake();
    return;
  }
  const settledBakReset = settledBakResetPending;
  settledBakResetPending = false;
  const from = newScene ? -1 : prev ? prev.ev : -1;
  const nextWeather = resolveWeather(recs, event, ranges);
  const gradualStop = !nextWeather && forward && hasWeatherStop(recs, from, event, ranges);
  const isSeek = !prev || (!forward && !sameLine);
  const bakReset = !nextWeather && !gradualStop &&
    ((forward && hasWeatherBackdropReset(recs, from, event, ranges)) || settledBakReset);
  mountWeather(reader, nextWeather, { gradual: gradualStop, force: isSeek, bakReset, chapter: chName });
  const activeContShake = resolveActiveShake(recs, event, ranges);
  if (forward) {
    const shake = resolveShakeCue(recs, from, event, ranges);
    if (shake) {
      continuousShakeKey = shake.frames === 0 ? `${script}:${shake.ev}` : null;
      applyShake(reader, shake);
    } else if (hasShakeStop(recs, from, event, ranges)) {
      continuousShakeKey = null;
      clearShake();
    }
  } else if (activeContShake) {
    const key = `${script}:${activeContShake.ev}`;
    if (continuousShakeKey !== key) {
      continuousShakeKey = key;
      applyShake(reader, activeContShake);
    }
  } else if (!sameLine) {
    continuousShakeKey = null;
    clearShake();
  }
}

const stageBusyTimers = new WeakMap<HTMLElement, number>();
let stageBusySeq = 0;

/** Show (or clear) the stage's "Loading scene…" card. The returned token lets
 * an older image load finish without clearing a newer card. */
function setStageBusy(
  stage: HTMLElement,
  busy: boolean,
  label = t("loadingScene"),
  delay = 0,
): string | null {
  const pending = stageBusyTimers.get(stage);
  if (pending !== undefined) {
    clearTimeout(pending);
    stageBusyTimers.delete(stage);
  }
  if (!busy) {
    stage.querySelector(":scope > .stage-loading")?.remove();
    delete stage.dataset.busy;
    return null;
  }
  const token = `${++stageBusySeq}`;
  stage.dataset.busy = token;
  const show = () => {
    if (!stage.isConnected || stage.dataset.busy !== token) return;
    let el = stage.querySelector(":scope > .stage-loading") as HTMLElement | null;
    if (!el) {
      el = document.createElement("div");
      el.className = "stage-loading";
      el.setAttribute("role", "status");
      el.innerHTML = `<i class="spinner" aria-hidden="true"></i><span></span>`;
      stage.appendChild(el);
    }
    (el.querySelector("span") as HTMLElement).textContent = label;
  };
  if (delay > 0) {
    stageBusyTimers.set(stage, window.setTimeout(show, delay));
  } else {
    show();
  }
  return token;
}

function clearStageBusy(stage: HTMLElement, token: string | null): void {
  if (!token || stage.dataset.busy !== token) return;
  setStageBusy(stage, false);
}

// A layer that is fading out is still reusable for the next cue. Track its
// removal timer so reusing it cancels the delete (otherwise a rapid
// A -> B -> C change could remove the C layer before it loads).
const layerRemovalTimers = new WeakMap<HTMLImageElement, number>();

function cancelLayerRemoval(l: HTMLImageElement): void {
  const t = layerRemovalTimers.get(l);
  if (t !== undefined) {
    clearTimeout(t);
    layerRemovalTimers.delete(l);
  }
}

function scheduleLayerRemoval(l: HTMLImageElement, ms: number): void {
  cancelLayerRemoval(l);
  const t = window.setTimeout(() => {
    layerRemovalTimers.delete(l);
    if (l.dataset.active !== "1") l.remove();
  }, ms);
  layerRemovalTimers.set(l, t);
}

/** Crossfade the backdrop with a two-layer <img> pair.
 *
 * `background-image` cannot animate (the old `transition-duration` on the
 * stage was inert), and replacing a single <img> pops. Two layers let the
 * outgoing art fade under the incoming art; the engine's .bnr fade duration
 * is the transition time.
 *
 * A new layer stays hidden until it has actually loaded (`onload`), so the
 * previous scene never fades to black while the next JPEG/WebP is still on
 * the wire. When there is no previous scene, a "Loading scene…" card holds
 * the frame instead of leaving an unexplained black rectangle.
 *
 * A clear fades the last frame out to black over that same duration (the
 * engine's own dissolve), then drops the element: hard-removing the <img>
 * popped the stage to black in one frame on every spotlight scene.
 */
function paintPresentationPhase(
  reader: HTMLElement,
  save: SaveData,
  recsUpTo: readonly BnrRec[],
  phaseRecs: readonly BnrRec[],
): boolean {
  const script = save.position.script;
  const event = save.position.event;
  const ranges = activeExecutedRanges(save);
  const modes = resolveModes(recsUpTo as BnrData["recs"][string], event, ranges);
  applyReaderModes(reader, modes, true, true);
  if (phaseRecs.some((r) => r.cal !== undefined)) {
    const stamp = resolveCalendar(recsUpTo as BnrData["recs"][string], event, ranges);
    if (stamp) {
      const newRecord = !calendarCursor ||
        calendarCursor.script !== script ||
        calendarCursor.ev !== stamp.ev ||
        calendarCursor.seq !== stamp.seq;
      if (newRecord) {
        const action = calendarPopupAction(stamp);
        if (action === "hide") hideCalendar(reader);
        else if (action === "show") showCalendar(reader, stamp);
      }
      calendarCursor = { script, ev: stamp.ev, seq: stamp.seq };
    }
  }
  if (phaseRecs.some((r) => r.weather !== undefined || r.weatherStop || r.layer === "bak")) {
    const nextPhaseWeather = resolveWeather(recsUpTo as BnrData["recs"][string], event, ranges);
    const hasStop = phaseRecs.some((r) => !!r.weatherStop);
    const hasBakReset = !hasStop && phaseRecs.some((r) => r.layer === "bak");
    mountWeather(reader, nextPhaseWeather, {
      gradual: hasStop,
      bakReset: hasBakReset,
      chapter: chapterOfScript(script),
    });
  }
  for (const r of phaseRecs) {
    if (r.shakeStop) {
      continuousShakeKey = null;
      clearShake();
    } else if (r.shake) {
      continuousShakeKey = r.shake.frames === 0 ? `${script}:${r.ev}` : null;
      applyShake(reader, r.shake);
    }
  }
  return modes.novel;
}

type LayerKind = "bg" | "ov";
const stageEffectCleanups = new Map<LayerKind, () => void>();
const stageMaskPendingTargets = new Map<LayerKind, HTMLImageElement>();
const stageMaskReadyCallbacks = new Map<LayerKind, Set<() => void>>();

function flushMaskReadyCallbacks(kind: LayerKind): void {
  const cbs = stageMaskReadyCallbacks.get(kind);
  if (!cbs) return;
  stageMaskReadyCallbacks.delete(kind);
  for (const cb of cbs) cb();
}

function cancelLayerEffect(kind: LayerKind): void {
  const clean = stageEffectCleanups.get(kind);
  if (clean) {
    stageEffectCleanups.delete(kind);
    clean();
  }
  stageMaskPendingTargets.delete(kind);
  flushMaskReadyCallbacks(kind);
}

function cancelAllLayerEffects(): void {
  for (const kind of [...stageEffectCleanups.keys()]) cancelLayerEffect(kind);
}

function drawTransformedMaskTarget(
  nCtx: CanvasRenderingContext2D,
  nextImg: HTMLImageElement,
  entry: { transform: StageImageTransform; pivotX?: number; pivotY?: number } | undefined,
  width: number,
  height: number,
): void {
  const natW = nextImg.naturalWidth || 1280;
  const natH = nextImg.naturalHeight || 720;
  const sx = width / 1280;
  const sy = height / 720;
  const canTransform = typeof nCtx.save === "function" &&
    typeof nCtx.translate === "function" &&
    typeof nCtx.scale === "function" &&
    typeof nCtx.rotate === "function" &&
    typeof nCtx.restore === "function";
  if (!canTransform) {
    nCtx.drawImage(nextImg, 0, 0, width, height);
    return;
  }
  if (typeof nCtx.fillRect === "function") {
    nCtx.fillStyle = "#000";
    nCtx.fillRect(0, 0, width, height);
  }
  nCtx.save();
  const t = entry?.transform;
  const validTransform = !!t &&
    [t.x, t.y, t.scaleX, t.scaleY, t.angle].every(Number.isFinite) &&
    Math.abs(t.x) <= 1_000_000_000 && Math.abs(t.y) <= 1_000_000_000 &&
    t.scaleX > 0 && t.scaleX <= 10000 && t.scaleY > 0 && t.scaleY <= 10000 &&
    Math.abs(t.angle) <= 1_000_000_000 &&
    t.x !== 10000 && t.y !== 10000 && t.scaleX !== 10000 && t.scaleY !== 10000 && t.angle !== 10000;
  if (validTransform && t) {
    const px = (entry.pivotX ?? 640) * sx;
    const py = (entry.pivotY ?? 360) * sy;
    nCtx.translate(px, py);
    nCtx.scale(t.scaleX, t.scaleY);
    nCtx.rotate((-t.angle * Math.PI) / 180);
    nCtx.translate(-t.x * sx - px, -t.y * sy - py);
  }
  nCtx.drawImage(nextImg, ((1280 - natW) / 2) * sx, ((720 - natH) / 2) * sy, natW * sx, natH * sy);
  nCtx.restore();
}

function readMaskLuminance(
  maskImg: HTMLImageElement,
  nextImg: HTMLImageElement,
  entry?: { transform: StageImageTransform; pivotX?: number; pivotY?: number },
  width = 640,
  height = 360,
): { maskLuma: Float32Array; nextRgba: Uint8ClampedArray; width: number; height: number } | null {
  try {
    const offMask = document.createElement("canvas");
    offMask.width = width;
    offMask.height = height;
    const mCtx = offMask.getContext("2d");
    const offNext = document.createElement("canvas");
    offNext.width = width;
    offNext.height = height;
    const nCtx = offNext.getContext("2d");
    if (!mCtx || !nCtx) return null;
    mCtx.drawImage(maskImg, 0, 0, width, height);
    drawTransformedMaskTarget(nCtx, nextImg, entry, width, height);
    const mData = mCtx.getImageData(0, 0, width, height).data;
    const nData = nCtx.getImageData(0, 0, width, height).data;
    const total = width * height;
    let alphaVaries = false;
    const firstA = mData[3] ?? 255;
    for (let i = 3; i < mData.length; i += 4) {
      if (mData[i] !== firstA) {
        alphaVaries = true;
        break;
      }
    }
    const maskLuma = new Float32Array(total);
    for (let p = 0, i = 0; p < total; p++, i += 4) {
      maskLuma[p] = alphaVaries
        ? (mData[i + 3]! / 255)
        : ((mData[i]! * 77 + mData[i + 1]! * 150 + mData[i + 2]! * 29) / 65280);
    }
    return { maskLuma, nextRgba: nData, width, height };
  } catch {
    return null;
  }
}

function resetStageEffectStyles(img: HTMLElement | null): void {
  if (!img) return;
  img.style.removeProperty("translate");
  img.style.removeProperty("scale");
}

function finishLayerReveal(
  kind: LayerKind,
  next: HTMLImageElement,
  active: HTMLImageElement | null,
  duration: number,
  clearBusy: () => void,
  notifyReady: () => void,
  chapter: string,
  effect?: number,
  maskMode?: number,
): void {
  const overlayFadeIn = kind === "ov";
  const zoomSlide = duration > 0 && effect !== undefined && evaluateBackgroundEffect(effect, 0) !== null;
  const maskSpec = duration > 0 && effect !== undefined ? decodeMaskEffect(effect, maskMode ?? 0) : null;
  const maskUrl = maskSpec ? imageUrl(maskSpec.maskFile, chapter) : null;

  const notifyLayerReady = () => {
    notifyReady();
    flushMaskReadyCallbacks(kind);
  };

  const fallbackCrossfade = () => {
    cancelLayerEffect(kind);
    if (active && active.isConnected && active !== next) {
      if (kind === "bg") {
        active.dataset.active = "";
        active.style.transitionDuration = `${duration}ms`;
        active.style.opacity = "0";
        active.style.zIndex = "0";
        scheduleLayerRemoval(active, duration + 60);
      } else {
        active.onload = null;
        active.onerror = null;
        active.remove();
      }
    }
    if (kind === "bg") next.dataset.active = "1";
    next.style.transitionDuration = `${duration}ms`;
    if (overlayFadeIn && duration === 0) {
      next.style.opacity = "1";
    } else if (duration === 0) {
      next.style.opacity = "1";
    } else {
      requestAnimationFrame(() => {
        if (next.isConnected) next.style.opacity = "1";
      });
    }
    clearBusy();
    notifyLayerReady();
  };

  if (zoomSlide && effect !== undefined && typeof window !== "undefined") {
    cancelLayerEffect(kind);
    next.style.transitionDuration = "0ms";
    if (active && active !== next) {
      active.style.transitionDuration = "0ms";
      active.style.zIndex = kind === "bg" ? "0" : "2";
      if (kind === "ov") active.dataset.retiring = "1";
      else active.dataset.active = "";
    }
    if (kind === "bg") next.dataset.active = "1";
    next.style.zIndex = kind === "bg" ? "1" : "3";
    const startMs = typeof performance !== "undefined" ? performance.now() : Date.now();
    let timer: number | null = null;
    let settled = false;
    const applyFrame = (p: number) => {
      const f = evaluateBackgroundEffect(effect, p);
      if (!f) return;
      next.style.opacity = String(f.curOpacity);
      next.style.scale = String(f.curScale);
      next.style.translate = `calc(-50% + ${(f.curX / 1280) * 100}%) calc(-50% + ${(f.curY / 720) * 100}%)`;
      if (active && active.isConnected && active !== next) {
        active.style.opacity = String(f.prevOpacity);
        active.style.scale = String(f.prevScale);
        active.style.translate = `calc(-50% + ${(f.prevX / 1280) * 100}%) calc(-50% + ${(f.prevY / 720) * 100}%)`;
      }
    };
    const cleanup = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
      resetStageEffectStyles(next);
      next.style.opacity = "1";
      next.style.zIndex = kind === "bg" ? "1" : "";
      if (active && active !== next) {
        cancelLayerRemoval(active);
        active.remove();
      }
      if (stageEffectCleanups.get(kind) === cleanup) stageEffectCleanups.delete(kind);
    };
    stageEffectCleanups.set(kind, cleanup);
    applyFrame(0);
    timer = window.setInterval(() => {
      if (!next.isConnected) {
        cleanup();
        return;
      }
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      const p = Math.min(1, (now - startMs) / Math.max(1, duration));
      if (p >= 1) cleanup();
      else applyFrame(p);
    }, SCENE_FRAME_MS);
    clearBusy();
    notifyReady();
    return;
  }

  const noCorsMaskNeeded =
    hasNoCorsOrigin(next.currentSrc || next.src || next.dataset.cur) ||
    hasNoCorsOrigin(maskUrl);
  if (maskSpec && maskUrl && !noCorsMaskNeeded && typeof Image !== "undefined" && typeof window !== "undefined") {
    cancelLayerEffect(kind);
    const maskImg = new Image();
    let cancelled = false;
    let maskStarted = false;
    const stage = next.parentElement as HTMLElement | null;
    let wipeCanvas: HTMLCanvasElement | null = null;
    let timer: number | null = null;
    const cleanup = () => {
      if (cancelled) return;
      cancelled = true;
      maskImg.onload = null;
      maskImg.onerror = null;
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
      wipeCanvas?.remove();
      wipeCanvas = null;
      next.style.removeProperty("transition");
      next.style.transitionDuration = "0ms";
      void next.offsetWidth;
      next.style.opacity = "1";
      if (kind === "bg" && next.isConnected) next.dataset.active = "1";
      if (active && active !== next) {
        cancelLayerRemoval(active);
        active.remove();
      }
      if (stageMaskPendingTargets.get(kind) === next) stageMaskPendingTargets.delete(kind);
      if (stageEffectCleanups.get(kind) === cleanup) stageEffectCleanups.delete(kind);
      flushMaskReadyCallbacks(kind);
    };
    stageEffectCleanups.set(kind, cleanup);
    stageMaskPendingTargets.set(kind, next);
    const startMaskLoop = () => {
      if (cancelled || maskStarted) return;
      maskStarted = true;
      maskImg.onload = null;
      maskImg.onerror = null;
      if (!stage?.isConnected || !next.isConnected) {
        cleanup();
        return;
      }
      const buf = readMaskLuminance(maskImg, next, stageImageTransforms.get(next));
      if (!buf) {
        if (stageMaskPendingTargets.get(kind) === next) stageMaskPendingTargets.delete(kind);
        if (stageEffectCleanups.get(kind) === cleanup) stageEffectCleanups.delete(kind);
        cancelled = true;
        fallbackCrossfade();
        return;
      }
      wipeCanvas = document.createElement("canvas");
      wipeCanvas.className = "stage-wipe-canvas";
      wipeCanvas.dataset.layer = kind;
      wipeCanvas.dataset.chroma = next.dataset.chroma ?? String(DEFAULT_CHROMA);
      wipeCanvas.style.filter = next.style.filter;
      wipeCanvas.width = buf.width;
      wipeCanvas.height = buf.height;
      wipeCanvas.style.zIndex = kind === "bg" ? "1" : "3";
      const outCtx = wipeCanvas.getContext("2d");
      if (!outCtx || typeof ImageData === "undefined") {
        wipeCanvas.remove();
        if (stageMaskPendingTargets.get(kind) === next) stageMaskPendingTargets.delete(kind);
        if (stageEffectCleanups.get(kind) === cleanup) stageEffectCleanups.delete(kind);
        cancelled = true;
        fallbackCrossfade();
        return;
      }
      if (stageMaskPendingTargets.get(kind) === next) stageMaskPendingTargets.delete(kind);
      if (kind === "bg") next.dataset.active = "1";
      next.style.opacity = "0";
      if (active && active !== next) {
        active.style.opacity = "1";
        active.style.zIndex = kind === "bg" ? "0" : "2";
        if (kind === "ov") active.dataset.retiring = "1";
        else active.dataset.active = "";
      }
      stage.appendChild(wipeCanvas);
      const frameImg = outCtx.createImageData(buf.width, buf.height);
      const startMs = typeof performance !== "undefined" ? performance.now() : Date.now();
      const renderProgress = (p: number) => {
        const { bias, gain } = maskBiasAndGain(p, maskSpec.mode);
        const dst = frameImg.data;
        const src = buf.nextRgba;
        const luma = buf.maskLuma;
        const w = buf.width;
        const h = buf.height;
        for (let y = 0; y < h; y++) {
          const my = maskSpec.flipY ? h - 1 - y : y;
          const rowOff = y * w;
          const mRowOff = my * w;
          for (let x = 0; x < w; x++) {
            const mx = maskSpec.flipX ? w - 1 - x : x;
            const dIdx = (rowOff + x) * 4;
            let a = luma[mRowOff + mx]!;
            if (maskSpec.invert) a = 1 - a;
            const outA = Math.max(0, Math.min(1, (a + bias) * gain));
            dst[dIdx] = src[dIdx]!;
            dst[dIdx + 1] = src[dIdx + 1]!;
            dst[dIdx + 2] = src[dIdx + 2]!;
            dst[dIdx + 3] = Math.round(outA * src[dIdx + 3]!);
          }
        }
        outCtx.putImageData(frameImg, 0, 0);
      };
      renderProgress(0);
      timer = window.setInterval(() => {
        if (cancelled || !next.isConnected) {
          cleanup();
          return;
        }
        const now = typeof performance !== "undefined" ? performance.now() : Date.now();
        const p = Math.min(1, (now - startMs) / Math.max(1, duration));
        if (p >= 1) cleanup();
        else renderProgress(p);
      }, SCENE_FRAME_MS);
      clearBusy();
      notifyLayerReady();
    };
    maskImg.onload = startMaskLoop;
    maskImg.onerror = () => {
      if (cancelled || maskStarted) return;
      maskStarted = true;
      maskImg.onload = null;
      maskImg.onerror = null;
      if (stageMaskPendingTargets.get(kind) === next) stageMaskPendingTargets.delete(kind);
      if (stageEffectCleanups.get(kind) === cleanup) stageEffectCleanups.delete(kind);
      cancelled = true;
      fallbackCrossfade();
    };
    applyImageCorsPolicy(maskImg, maskUrl);
    maskImg.src = maskUrl;
    if (maskImg.complete && maskImg.naturalWidth > 0) startMaskLoop();
    return;
  }

  fallbackCrossfade();
}

/** Cross-origin origins whose images failed CORS once during this session; subsequent
 * image paints to those origins skip `crossOrigin="anonymous"` so each image loads
 * in a single request instead of failing CORS before retrying. */
const noCorsImageOrigins = new Set<string>();

export function clearImageCorsCache(): void {
  noCorsImageOrigins.clear();
}

function crossOriginAssetOrigin(url: string | null | undefined): string | null {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  try {
    const parsed = typeof window !== "undefined" && window.location?.href
      ? new URL(url, window.location.href)
      : new URL(url);
    if (typeof window !== "undefined" && window.location?.origin && parsed.origin === window.location.origin) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function hasNoCorsOrigin(url: string | null | undefined): boolean {
  const origin = crossOriginAssetOrigin(url);
  return origin !== null && noCorsImageOrigins.has(origin);
}

function applyImageCorsPolicy(img: HTMLImageElement, url: string): string | null {
  const origin = crossOriginAssetOrigin(url);
  if (origin && noCorsImageOrigins.has(origin)) {
    img.crossOrigin = null;
    if (typeof img.removeAttribute === "function") img.removeAttribute("crossorigin");
    return origin;
  }
  img.crossOrigin = "anonymous";
  return origin;
}

function paintBackdrop(
  stage: HTMLElement,
  st: StageImageState,
  ms: number | null,
  onReady?: () => void,
  chapter = "",
): void {
  const layers = [...stage.querySelectorAll(":scope > img.stage-bg")] as HTMLImageElement[];
  let active = layers.find((l) => l.dataset.active === "1") ?? null;
  // A cold load or seek with no painted backdrop reconstructs state immediately;
  // a forward fade-in from a cleared black stage still dissolves in over `ms`.
  const duration = (active || stage.classList.contains("stage-black")) ? Math.max(0, ms ?? 0) : 0;
  if (!st.url) {
    cancelLayerEffect("bg");
    setStageBusy(stage, false);
    if (duration === 0) {
      for (const l of layers) {
        cancelLayerRemoval(l);
        l.remove();
      }
      stage.style.backgroundImage = "none";
      stage.style.backgroundColor = "#000";
      onReady?.();
      return;
    }
    // Dissolve to black: keep the frame visible while it fades.
    for (const l of layers) {
      if (l.dataset.active !== "1") {
        cancelLayerRemoval(l);
        l.remove();
        continue;
      }
      l.dataset.active = "";
      l.style.transitionDuration = `${duration}ms`;
      l.style.opacity = "0";
      scheduleLayerRemoval(l, duration + 60);
    }
    onReady?.();
    return;
  }
  // A backdrop arriving after a clear: the old layers are already gone.
  if (active?.dataset.cur === st.url) {
    active.dataset.chroma = String(st.backgroundChroma ?? DEFAULT_CHROMA);
    active.dataset.cueEv = String(st.cueEv ?? "");
    setStageImageTransform(active, st.bgTransform);
    if (active.complete && active.naturalWidth > 0) setStageBusy(stage, false);
    onReady?.();
    return;
  }
  const pendingMask = duration > 0 ? stageMaskPendingTargets.get("bg") : undefined;
  if (pendingMask && pendingMask.isConnected && pendingMask.dataset.cur === st.url) {
    pendingMask.dataset.chroma = String(st.backgroundChroma ?? DEFAULT_CHROMA);
    pendingMask.dataset.cueEv = String(st.cueEv ?? "");
    setStageImageTransform(pendingMask, st.bgTransform);
    if (onReady) {
      let cbs = stageMaskReadyCallbacks.get("bg");
      if (!cbs) {
        cbs = new Set();
        stageMaskReadyCallbacks.set("bg", cbs);
      }
      cbs.add(onReady);
    }
    return;
  }
  cancelLayerEffect("bg");
  // Re-query live DOM layers after cancelling any running effect whose cleanup
  // may have detached the previous incoming/outgoing node (H1).
  const liveLayers = [...stage.querySelectorAll(":scope > img.stage-bg")] as HTMLImageElement[];
  active = liveLayers.find((l) => l.dataset.active === "1") ?? null;
  let next = liveLayers.find((l) => l !== active && l.isConnected) ?? null;
  if (!next) {
    next = document.createElement("img");
    next.className = "stage-bg";
    next.alt = "";
    stage.prepend(next);
  }
  cancelLayerRemoval(next);
  resetStageEffectStyles(next);
  next.dataset.cur = st.url;
  next.dataset.chroma = String(st.backgroundChroma ?? DEFAULT_CHROMA);
  next.dataset.cueEv = String(st.cueEv ?? "");
  setStageImageTransform(next, st.bgTransform);
  next.style.transitionDuration = `${duration}ms`;
  next.style.opacity = "0";
  next.style.zIndex = "1";
  let busyToken: string | null = null;
  let notifiedReady = false;
  let revealed = false;
  const notifyReady = () => {
    if (notifiedReady) return;
    notifiedReady = true;
    onReady?.();
  };
  let corsOrigin: string | null = null;
  let corsRetried = false;
  const reveal = () => {
    if (revealed) return;
    revealed = true;
    next!.onload = null;
    next!.onerror = null;
    if (corsRetried && corsOrigin) noCorsImageOrigins.add(corsOrigin);
    if (next!.dataset.cur !== st.url) {
      notifyReady();
      return;
    }
    fitStageImage(next!);
    cancelLayerRemoval(next!);
    finishLayerReveal(
      "bg",
      next!,
      active,
      duration,
      () => clearStageBusy(stage, busyToken),
      notifyReady,
      chapter,
      st.effect,
      st.maskMode,
    );
    reapplyStageCameraAfterReveal(stage);
  };
  next.onload = reveal;
  next.onerror = () => {
    if (revealed) return;
    if (!corsRetried && next!.crossOrigin === "anonymous" && corsOrigin) {
      corsRetried = true;
      next!.crossOrigin = null;
      if (typeof next!.removeAttribute === "function") next!.removeAttribute("crossorigin");
      if (next!.dataset.cur === st.url) {
        next!.src = st.url;
        if (next!.complete && next!.naturalWidth > 0) reveal();
      }
      return;
    }
    revealed = true;
    next!.onload = null;
    next!.onerror = null;
    if (next!.dataset.cur !== st.url) {
      notifyReady();
      return;
    }
    clearStageBusy(stage, busyToken);
    next!.remove();
    notifyReady();
  };
  corsOrigin = applyImageCorsPolicy(next, st.url);
  if (next.getAttribute("src") !== st.url) next.src = st.url;
  if (next.complete && next.naturalWidth > 0) {
    // Memory-cache hit: reveal in the same frame, and cancel any delayed
    // "Loading scene…" timer a previous cue may have left behind.
    setStageBusy(stage, false);
    reveal();
  } else {
    busyToken = setStageBusy(
      stage, true, active ? t("loadingNext") : t("loadingScene"), active ? 350 : 0,
    );
  }
}

// These walk the loaded scenarios via a module-level ref set by main.ts.
let scenarioLookup: ((script: string) => { events: ScenarioEvent[] } | undefined) | null = null;
export function setScenarioLookup(fn: typeof scenarioLookup): void {
  scenarioLookup = fn;
}

export function activeExecutedRanges(save: SaveData): [number, number][] | undefined {
  return save.flags.cfg && save.flags.cfg.script === save.position.script
    ? save.flags.cfg.executedRanges
    : undefined;
}

function cueInExecutedRanges(
  ranges: readonly [number, number][] | undefined,
  ev: number,
  curEvent: number,
): boolean {
  if (!ranges) return true;
  const idx = Math.floor(ev);
  return idx === curEvent || isEventInExecutedRanges(ranges, idx);
}

function eventsBefore(save: SaveData): ScenarioEvent[] {
  const sc = scenarioLookup?.(save.position.script);
  if (!sc) return [];
  return sc.events.slice(0, save.position.event);
}

function indexedEventsBefore(save: SaveData): { e: ScenarioEvent; i: number }[] {
  const ranges = activeExecutedRanges(save);
  return eventsBefore(save)
    .map((e, i) => ({ e, i }))
    .filter(({ i }) => !ranges || isEventInExecutedRanges(ranges, i));
}

function stageImageState(
  save: SaveData,
  chromaBase?: SceneVfxPlayback["chromaBase"],
  recsOverride?: BnrRec[] | null,
): StageImageState {
  const recs = recsOverride !== undefined ? recsOverride : (bnrLookup?.(save.position.script) ?? null);
  const ranges = activeExecutedRanges(save);
  const state = resolveStageImageEx(
    indexedEventsBefore(save),
    recs,
    save.position.event,
    chapterOfScript(save.position.script),
    ranges,
    bnrVersion,
  );
  if (state.cueEv === undefined) return state;
  return {
    ...state,
    backgroundChroma: resolveChromaAt(
      recs, state.cueEv, "background", ranges,
      chromaBase ?? { background: DEFAULT_CHROMA, character: DEFAULT_CHROMA },
      state.cueRecordIndex,
    ),
  };
}

/** Pure merged stage resolver (DOM-free; test-pinned).
 * Timeline = txt image events (exact indices) + .bnr bak records
 * (fractional indices). Latest resolvable cue at/before `event` wins;
 * a clear is a barrier (stage wiped — nothing older shows). Unresolvable
 * cues (assets not installed) fall through to older backdrops — that is
 * engine-true: ops (4,146)/(4,147) build "B%04d%1d%1d.tga" (arg3=0 in
 * primitive 0x4167e0, .rdata 0x4a2a00; tod digit from ds:0x5218ac via
 * (4,170)), so a missing b*-file leaves the
 * previous backdrop standing. Same-event cues apply in statement order:
 * the LAST statement at an event wins (handlers run sequentially).
 * resolveStageImageEx additionally reports WHY the stage is empty:
 * cleared (engine clear-to-black) vs missing (asset not installed). */
export type StageImageState = {
  url: string | null;
  cleared: boolean;
  /** Source cue location, used to retain the chroma active when it loaded. */
  cueEv?: number;
  cueRecordIndex?: number;
  backgroundChroma?: number;
  /** Extended BNR camera values belonging to the selected resolvable image. */
  bgTransform?: StageImageTransform;
  /** Last unresolvable cue's filename (install hint), if that's why. */
  missingFile?: string;
  fadeMs?: number;
  effect?: number;
  maskMode?: number;
};

export type StageImageTransform = NonNullable<BnrRec["bgTransform"]>;

/** CSS mapping for the native source-pan, frame scale, and angle transform.
 * Native geometry crops source at (x,y), then rotates and scales around the
 * 1280x720 frame center. CSS applies the equivalent operations right to left. */
export function stageImageTransformCss(
  transform?: StageImageTransform, imageWidth = 1280, imageHeight = 720,
): string {
  if (!transform) return "";
  const { x, y, scaleX, scaleY, angle } = transform;
  if (![x, y, scaleX, scaleY, angle].every(Number.isFinite) ||
      Math.abs(x) > 1_000_000_000 || Math.abs(y) > 1_000_000_000 ||
      scaleX <= 0 || scaleX > 10000 || scaleY <= 0 || scaleY > 10000 ||
      Math.abs(angle) > 1_000_000_000 ||
      x === 10000 || y === 10000 || scaleX === 10000 || scaleY === 10000 || angle === 10000) {
    return "";
  }
  // CSS centers the full raster. Camera coordinates on a panorama are
  // measured from its top left, so undo the overscan offset before panning.
  // An explicit (0,0) shows the first frame, unlike an absent camera.
  const dx = Math.max(0, imageWidth - 1280) / 2 - x;
  const dy = Math.max(0, imageHeight - 720) / 2 - y;
  if (dx === 0 && dy === 0 && scaleX === 1 && scaleY === 1 && angle === 0) return "";
  return `scale(${scaleX}, ${scaleY}) rotate(${-angle}deg) translate(${dx / imageWidth * 100}%, ${dy / imageHeight * 100}%)`;
}

const stageImageTransforms = new WeakMap<HTMLImageElement, { transform: StageImageTransform; pivotX?: number; pivotY?: number }>();

function fitStageImage(img: HTMLImageElement): void {
  const width = img.naturalWidth || 1280;
  const height = img.naturalHeight || 720;
  img.style.width = `${width / 1280 * 100}%`;
  img.style.height = `${height / 720 * 100}%`;
  const entry = stageImageTransforms.get(img);
  img.style.transform = stageImageTransformCss(entry?.transform, width, height);
  if (entry && (entry.pivotX !== undefined || entry.pivotY !== undefined) &&
      (entry.pivotX !== 640 || entry.pivotY !== 360)) {
    const ox = (width - 1280) / 2 + (entry.pivotX ?? 640);
    const oy = (height - 720) / 2 + (entry.pivotY ?? 360);
    img.style.transformOrigin = `${(ox / width) * 100}% ${(oy / height) * 100}%`;
  } else {
    img.style.removeProperty("transform-origin");
  }
}

function setStageImageTransform(img: HTMLImageElement, transform?: StageImageTransform, pivotX?: number, pivotY?: number): void {
  if (transform) stageImageTransforms.set(img, { transform, pivotX, pivotY });
  else stageImageTransforms.delete(img);
  if (img.complete) fitStageImage(img);
}

export function resolveStageImageEx(
  txt: { e: ScenarioEvent; i: number }[],
  bnr: BnrData["recs"][string] | null | undefined,
  event: number,
  chapter: string,
  executedRanges?: readonly [number, number][],
  version = 1,
): StageImageState {
  type Cue = { ev: number; file?: string; stems?: string[]; clear?: boolean; fadeMs?: number; effect?: number; maskMode?: number; bgTransform?: StageImageTransform; rank: number; seq: number; recordIndex?: number };
  const cues: Cue[] = [];
  let seq = 0;
  for (const { e, i } of txt) {
    if (executedRanges && !isEventInExecutedRanges(executedRanges, i)) continue;
    if (e.t === "image" && e.layer !== "grp") {
      cues.push({ ev: i, file: e.file, rank: 0, seq: seq++ });
    }
  }
  for (const [recordIndex, r] of (bnr ?? []).entries()) {
    if (r.conf !== "high" || r.ev > event) continue;
    if (!cueInExecutedRanges(executedRanges, r.ev, event)) continue;
    if (r.layer !== "bak") continue;
    const fadeMs = imageFadeMs(r, version);
    if (r.clear) cues.push({ ev: r.ev, clear: true, fadeMs, ...(r.effect !== undefined && { effect: r.effect }), ...(r.maskMode !== undefined && { maskMode: r.maskMode }), rank: 1, seq: seq++, recordIndex });
    else if (r.stems?.length) cues.push({ ev: r.ev, stems: r.stems, fadeMs,
      ...(r.effect !== undefined && { effect: r.effect }),
      ...(r.maskMode !== undefined && { maskMode: r.maskMode }),
      ...(version >= 2 && r.bgTransform && { bgTransform: r.bgTransform }),
      rank: 1, seq: seq++, recordIndex });
  }
  cues.sort((a, b) => b.ev - a.ev || a.rank - b.rank || b.seq - a.seq);
  let missingFile: string | undefined;
  for (const c of cues) {
    if (c.ev > event) continue;
    if (c.clear) return { url: null, cleared: true, ...(c.fadeMs !== undefined && { fadeMs: c.fadeMs }) };
    if (c.file) {
      const url = imageUrl(c.file, chapter);
      if (url) return { url, cleared: false, cueEv: c.ev, cueRecordIndex: c.recordIndex };
      missingFile = c.file;
    } else if (c.stems) {
      for (const stem of c.stems) {
        const url = imageUrl(`b${stem}.tga`, chapter);
        if (url) return { url, cleared: false, cueEv: c.ev, cueRecordIndex: c.recordIndex, fadeMs: c.fadeMs,
          ...(c.effect !== undefined && { effect: c.effect }),
          ...(c.maskMode !== undefined && { maskMode: c.maskMode }),
          ...(c.bgTransform && { bgTransform: c.bgTransform }) };
      }
      missingFile = `b${c.stems[0]}.tga`;
    }
  }
  return { url: null, cleared: false, missingFile };
}

export function resolveStageImage(
  txt: { e: ScenarioEvent; i: number }[],
  bnr: BnrData["recs"][string] | null | undefined,
  event: number,
  chapter: string,
  executedRanges?: readonly [number, number][],
): string | null {
  return resolveStageImageEx(txt, bnr, event, chapter, executedRanges).url;
}

/** Latest grp-layer overlay at/before position (event CGs, spotlights).
 * Merged timeline like the background: txt grp images + .bnr grp records;
 * any bak cue (txt or .bnr) or clear resets the overlay slate. */
export type StageOverlayState = { url: string; fadeMs?: number; effect?: number; maskMode?: number; cueEv?: number; cueRecordIndex?: number; backgroundChroma?: number; bgTransform?: StageImageTransform };

function stageOverlayHint(
  save: SaveData,
  chromaBase?: SceneVfxPlayback["chromaBase"],
  recsOverride?: BnrRec[] | null,
): StageOverlayState | null {
  const recs = recsOverride !== undefined ? recsOverride : (bnrLookup?.(save.position.script) ?? null);
  const ranges = activeExecutedRanges(save);
  const state = resolveStageOverlayEx(
    indexedEventsBefore(save),
    recs,
    save.position.event,
    chapterOfScript(save.position.script),
    ranges,
    bnrVersion,
  );
  if (!state || state.cueEv === undefined) return state;
  return {
    ...state,
    backgroundChroma: resolveChromaAt(
      recs, state.cueEv, "background", ranges,
      chromaBase ?? { background: DEFAULT_CHROMA, character: DEFAULT_CHROMA },
      state.cueRecordIndex,
    ),
  };
}

export function resolveStageOverlay(
  txt: { e: ScenarioEvent; i: number }[],
  bnr: BnrData["recs"][string] | null | undefined,
  event: number,
  chapter: string,
  executedRanges?: readonly [number, number][],
): string | null {
  return resolveStageOverlayEx(txt, bnr, event, chapter, executedRanges)?.url ?? null;
}

export function resolveStageOverlayEx(
  txt: { e: ScenarioEvent; i: number }[],
  bnr: BnrData["recs"][string] | null | undefined,
  event: number, chapter: string,
  executedRanges?: readonly [number, number][], version = 1,
): StageOverlayState | null {
  type Cue = { ev: number; file?: string; stems?: string[]; reset?: boolean; fadeMs?: number; effect?: number; maskMode?: number; bgTransform?: StageImageTransform; rank: number; seq: number; recordIndex?: number };
  const cues: Cue[] = [];
  let seq = 0;
  for (const { e, i } of txt) {
    if (executedRanges && !isEventInExecutedRanges(executedRanges, i)) continue;
    if (e.t !== "image") continue;
    if (e.layer === "bak") cues.push({ ev: i, reset: true, rank: 0, seq: seq++ });
    else if (e.layer === "grp") cues.push({ ev: i, file: e.file, rank: 0, seq: seq++ });
  }
  for (const [recordIndex, r] of (bnr ?? []).entries()) {
    if (r.conf !== "high" || r.ev > event) continue;
    if (!cueInExecutedRanges(executedRanges, r.ev, event)) continue;
    if (r.layer === "bak" && !r.bgReuse) cues.push({ ev: r.ev, reset: true, rank: 1, seq: seq++, recordIndex });
    else if (r.layer === "grp") {
      if (r.clear) cues.push({ ev: r.ev, reset: true, rank: 1, seq: seq++, recordIndex });
      else if (r.stems?.length) cues.push({ ev: r.ev, stems: r.stems, fadeMs: imageFadeMs(r, version),
        ...(r.effect !== undefined && { effect: r.effect }),
        ...(r.maskMode !== undefined && { maskMode: r.maskMode }),
        ...(version >= 2 && r.bgTransform && { bgTransform: r.bgTransform }),
        rank: 1, seq: seq++, recordIndex });
    }
  }
  // Same ordering as the backdrop resolver (newest ev; last statement
  // wins within an event; txt keeps priority over bnr at one event).
  cues.sort((a, b) => b.ev - a.ev || a.rank - b.rank || b.seq - a.seq);
  for (const c of cues) {
    if (c.ev > event) continue;
    if (c.reset) return null;
    const files = c.file
      ? [c.file]
      : (c.stems ?? []).flatMap((s) => [`v${s}.tga`, `tv${s}.tga`]);
    for (const f of files) {
      const url = imageUrl(f, chapter);
      if (url) return { url, cueEv: c.ev, cueRecordIndex: c.recordIndex, fadeMs: c.fadeMs,
        ...(c.effect !== undefined && { effect: c.effect }),
        ...(c.maskMode !== undefined && { maskMode: c.maskMode }),
        ...(c.bgTransform && { bgTransform: c.bgTransform }) };
    }
  }
  return null;
}

const overlayReadyCallbacks = new WeakMap<HTMLImageElement, Set<() => void>>();

function paintOverlay(
  stage: HTMLElement,
  save: SaveData,
  seeking: boolean,
  chromaBase?: SceneVfxPlayback["chromaBase"],
  recsOverride?: BnrRec[] | null,
  backdropUrl?: string | null,
  onReady?: () => void,
): string | null {
  if (seeking) {
    cancelLayerEffect("ov");
    stage.querySelectorAll(':scope > img.stage-ov[data-retiring="1"]').forEach((el) => {
      cancelLayerRemoval(el as HTMLImageElement);
      el.remove();
    });
  }
  const recs = recsOverride !== undefined ? recsOverride : (bnrLookup?.(save.position.script) ?? null);
  const hint = stageOverlayHint(save, chromaBase, recs);
  const targetUrl = hint?.url ?? null;
  const allOverlays = [...stage.querySelectorAll(":scope > img.stage-ov")] as HTMLImageElement[];
  let reusedPending: HTMLImageElement | null = null;
  for (const el of allOverlays) {
    if (el.dataset.retiring === "1" || el.dataset.pending !== "1") continue;
    if (targetUrl && !seeking && el.dataset.cur === targetUrl && !reusedPending) {
      reusedPending = el;
      continue;
    }
    el.onload = null;
    el.onerror = null;
    el.dataset.retiring = "1";
    delete el.dataset.pending;
    overlayReadyCallbacks.delete(el);
    el.remove();
  }
  const prev = findActiveOverlayEl(stage);
  if (!hint) {
    cancelLayerEffect("ov");
    if (prev) {
      const clearMs = stageTransitionMs(
        resolveOverlayClearFadeMs(recs, save.position.event, activeExecutedRanges(save), bnrVersion),
        seeking,
      );
      if (clearMs > 0) {
        if (!backdropUrl) {
          stage.querySelectorAll(":scope > img.stage-bg").forEach((el) => {
            cancelLayerRemoval(el as HTMLImageElement);
            el.remove();
          });
        }
        prev.dataset.retiring = "1";
        prev.onload = null;
        prev.onerror = null;
        prev.style.transitionDuration = `${clearMs}ms`;
        prev.style.transitionProperty = "opacity";
        void prev.offsetWidth;
        prev.style.opacity = "0";
        scheduleLayerRemoval(prev, clearMs + 60);
      } else {
        prev.onload = null;
        prev.onerror = null;
        prev.remove();
      }
    }
    onReady?.();
    return null;
  }
  const { url } = hint;
  if (reusedPending) {
    reusedPending.dataset.chroma = String(hint.backgroundChroma ?? DEFAULT_CHROMA);
    reusedPending.dataset.cueEv = String(hint.cueEv ?? "");
    setStageImageTransform(reusedPending, hint.bgTransform);
    if (onReady) overlayReadyCallbacks.get(reusedPending)?.add(onReady);
    return url;
  }
  if (prev && prev.dataset.cur === url) {
    prev.dataset.chroma = String(hint.backgroundChroma ?? DEFAULT_CHROMA);
    prev.dataset.cueEv = String(hint.cueEv ?? "");
    setStageImageTransform(prev, hint.bgTransform);
    onReady?.();
    return url;
  }
  cancelLayerEffect("ov");
  const ms = stageTransitionMs(hint.fadeMs, seeking);
  const keepPrevForEffect = !!prev && ms > 0 && hint.effect !== undefined &&
    (evaluateBackgroundEffect(hint.effect, 0) !== null || decodeMaskEffect(hint.effect, hint.maskMode ?? 0) !== null);
  if (prev && !keepPrevForEffect) {
    prev.onload = null;
    prev.onerror = null;
    prev.remove();
  }
  const img = document.createElement("img");
  img.className = "stage-ov";
  img.dataset.cur = url;
  img.dataset.pending = "1";
  img.dataset.chroma = String(hint.backgroundChroma ?? DEFAULT_CHROMA);
  img.dataset.cueEv = String(hint.cueEv ?? "");
  setStageImageTransform(img, hint.bgTransform);
  img.alt = "";
  if (ms > 0) {
    img.style.opacity = "0";
    img.style.transition = `opacity ${ms}ms`;
  }
  const readySet = new Set<() => void>();
  if (onReady) readySet.add(onReady);
  overlayReadyCallbacks.set(img, readySet);
  let notifiedReady = false;
  let revealed = false;
  const notifyReady = () => {
    if (notifiedReady) return;
    notifiedReady = true;
    const cbs = overlayReadyCallbacks.get(img);
    overlayReadyCallbacks.delete(img);
    if (cbs) for (const cb of cbs) cb();
  };
  const chName = chapterOfScript(save.position.script);
  let corsOrigin: string | null = null;
  let corsRetried = false;
  const reveal = () => {
    if (revealed) return;
    revealed = true;
    img.onload = null;
    img.onerror = null;
    if (corsRetried && corsOrigin) noCorsImageOrigins.add(corsOrigin);
    delete img.dataset.pending;
    if (!img.isConnected || img.dataset.cur !== url || img.dataset.retiring === "1") {
      notifyReady();
      return;
    }
    fitStageImage(img);
    finishLayerReveal(
      "ov",
      img,
      keepPrevForEffect ? prev : null,
      ms,
      () => {},
      notifyReady,
      chName,
      hint.effect,
      hint.maskMode,
    );
    reapplyStageCameraAfterReveal(stage);
  };
  img.onload = reveal;
  img.onerror = () => {
    if (revealed) return;
    if (!corsRetried && img.crossOrigin === "anonymous" && corsOrigin) {
      corsRetried = true;
      img.crossOrigin = null;
      if (typeof img.removeAttribute === "function") img.removeAttribute("crossorigin");
      if (img.isConnected && img.dataset.cur === url && img.dataset.retiring !== "1") {
        img.src = url;
        if (img.complete && img.naturalWidth > 0) reveal();
      }
      return;
    }
    revealed = true;
    img.onload = null;
    img.onerror = null;
    delete img.dataset.pending;
    img.remove();
    notifyReady();
  };
  stage.appendChild(img);
  corsOrigin = applyImageCorsPolicy(img, url);
  img.src = url;
  if (img.complete && img.naturalWidth > 0) reveal();
  return url;
}

/** BGM timeline state at the current position (data/bgm.json, .bnr (4,158)/(4,159)/(4,161)).
 * Latest cue at/before the event wins; files with no cue inherit prior BGM
 * (sustain); `missing` tracks (no file in BGM.PAKs) also sustain — the
 * player never inserts silence except on explicit stops. */
type ResolvedBgmCue =
  | { kind: "play"; url: string; loopUrl?: string; track?: number; vol?: number; cueEv?: number; fadeMs?: number; outgoingFadeMs?: number }
  | { kind: "stop"; cueEv?: number; fadeMs?: number }
  | { kind: "sustain"; vol?: number; cueEv?: number; fadeMs?: number };

/** Convert positive 60 Hz durations. Callers handle opcode-specific sentinel values. */
export function logicFramesToAudioMs(frames: number | null | undefined): number | undefined {
  return typeof frames === "number" && Number.isFinite(frames) && frames > 0
    ? Math.round(frames * 1000 / 60)
    : undefined;
}

export function audioCueCrossed(
  previous: { script: string; ev: number } | null,
  current: { script: string; ev: number },
  cueEv: number | undefined,
): boolean {
  if (!previous || cueEv === undefined) return false;
  return previous.script === current.script
    ? cueEv > previous.ev && cueEv <= current.ev
    : true;
}

type AudioRampValue = { gain: number; done: boolean };
type AudioRampState = { from: number; to: number; start: number; duration: number };

/** Small clock model used by the DOM scheduler and pinned independently so
 * replacement/seek cancellations cannot let a stale RAF callback win. */
export class AudioGainRamp {
  private sequence = 0;
  private state: AudioRampState | null = null;
  private value = 0;

  start(from: number, to: number, durationMs: number, nowMs: number): number {
    const seq = ++this.sequence;
    this.value = clamp01(from);
    const duration = Math.max(0, durationMs);
    if (duration === 0) {
      this.value = clamp01(to);
      this.state = null;
    } else {
      this.state = { from: this.value, to: clamp01(to), start: nowMs, duration };
    }
    return seq;
  }

  sample(nowMs: number, seq: number): AudioRampValue | null {
    if (seq !== this.sequence) return null;
    const state = this.state;
    if (!state) return { gain: this.value, done: true };
    const progress = Math.max(0, Math.min(1, (nowMs - state.start) / state.duration));
    this.value = state.from + (state.to - state.from) * progress;
    if (progress === 1) this.state = null;
    return { gain: this.value, done: progress === 1 };
  }

  cancel(value = this.value): void {
    this.sequence++;
    this.state = null;
    this.value = clamp01(value);
  }

  targets(value: number): boolean {
    return !!this.state && Math.abs(this.state.to - clamp01(value)) < 0.000001;
  }
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
}

const audioRamps = new WeakMap<HTMLAudioElement, AudioGainRamp>();
const audioRampFor = (audio: HTMLAudioElement): AudioGainRamp => {
  let ramp = audioRamps.get(audio);
  if (!ramp) {
    ramp = new AudioGainRamp();
    audioRamps.set(audio, ramp);
  }
  return ramp;
};

const audioClockNow = (): number => typeof performance !== "undefined" ? performance.now() : Date.now();

function setAudioGain(audio: HTMLAudioElement, gain: number, mix: () => number): void {
  const ramp = audioRampFor(audio);
  const target = clamp01(gain);
  ramp.cancel(target);
  delete audio.dataset.fadeTarget;
  audio.dataset.vol = String(target);
  audio.volume = clamp01(target * mix());
}

function fadeAudioGain(
  audio: HTMLAudioElement,
  targetGain: number,
  durationMs: number,
  mix: () => number,
  done?: () => void,
): void {
  const ramp = audioRampFor(audio);
  const target = clamp01(targetGain);
  const current = clamp01(Number(audio.dataset.vol ?? audio.volume));
  const start = audioClockNow();
  const seq = ramp.start(current, target, durationMs, start);
  if (durationMs <= 0) {
    setAudioGain(audio, target, mix);
    done?.();
    return;
  }
  audio.dataset.fadeTarget = String(target);
  const tick = (now: number) => {
    const sample = ramp.sample(now, seq);
    if (!sample) return;
    audio.dataset.vol = String(sample.gain);
    audio.volume = clamp01(sample.gain * mix());
    if (sample.done) {
      delete audio.dataset.fadeTarget;
      done?.();
    } else {
      requestAnimationFrame(tick);
    }
  };
  requestAnimationFrame(tick);
}

function audioRampTargets(audio: HTMLAudioElement, gain: number): boolean {
  return audioRampFor(audio).targets(gain);
}

function audioFadeForCue(cue: { fade?: number | null; fadeMs?: number }): number | undefined {
  if (typeof cue.fadeMs === "number") {
    return Number.isFinite(cue.fadeMs) && cue.fadeMs > 0 ? cue.fadeMs : undefined;
  }
  return logicFramesToAudioMs(cue.fade);
}

export function bgmCueAt(save: SaveData): ResolvedBgmCue {
  const cues = bgmLookup?.(save.position.script);
  if (!cues || cues.length === 0) return { kind: "sustain" };
  const ch = chapterOfScript(save.position.script);
  let track: number | null = null;
  const cue = resolveBgmCue(
    cues,
    save.position.event,
    (t) => {
      const intro = bgmIntroUrl(t, ch);
      const loop = bgmLoopUrl(t, ch);
      const solo = intro || loop ? null : bgmSoloUrl(t, ch);
      if (!intro && !loop && !solo) return null;
      track = t;
      return { url: intro ?? loop ?? solo!, loopUrl: intro ? (loop ?? intro) : (loop ?? solo!) };
    },
    activeExecutedRanges(save),
  );
  if (cue.kind === "play" && track !== null) {
    return { ...cue, track };
  }
  return cue;
}

/** Pure BGM cue resolver with loop-pair and volume support (DOM-free; test-pinned).
 * The engine plays `_A` (intro) once and then loops `_B`; when only one part
 * exists it loops that. Missing/unresolvable tracks sustain the previous
 * BGM exactly like resolveBgmTimeline. `(4,161)` volume-only cues (`vol`
 * without `track`/`stop`) update the effective track volume (`0..255`); a
 * subsequent play cue resets volume to its own `vol ?? 255`. */
export function resolveBgmCue(
  cues: { ev: number; track?: number; stop?: boolean; vol?: number; missing?: boolean; fade?: number | null; fadeMs?: number }[],
  event: number,
  resolve: (track: number) => { url: string; loopUrl?: string } | null,
  executedRanges?: readonly [number, number][],
): ResolvedBgmCue {
  let pending: { kind: "play"; url: string; loopUrl?: string } | { kind: "stop" } | null = null;
  let transition: { cueEv?: number; fadeMs?: number; outgoingFadeMs?: number } = {};
  let vol: number | undefined;
  for (const c of cues) {
    if (c.ev > event) break;
    if (!cueInExecutedRanges(executedRanges, c.ev, event)) continue;
    if (c.stop) {
      pending = { kind: "stop" };
      const fadeMs = audioFadeForCue(c);
      transition = fadeMs !== undefined ? { cueEv: c.ev, fadeMs } : {};
      vol = undefined;
    } else if (c.track !== undefined && !c.missing) {
      const r = resolve(c.track);
      if (r) {
        pending = { kind: "play", ...r };
        const fadeMs = audioFadeForCue(c);
        transition = c.fade === -2
          ? { cueEv: c.ev, outgoingFadeMs: 250 }
          : fadeMs !== undefined ? { cueEv: c.ev, fadeMs } : {};
        vol = c.vol !== undefined ? Math.max(0, Math.min(255, c.vol)) : 255;
      }
    } else if (c.track === undefined && c.vol !== undefined) {
      if (pending?.kind !== "stop") {
        vol = Math.max(0, Math.min(255, c.vol));
        const fadeMs = audioFadeForCue(c);
        transition = fadeMs !== undefined ? { cueEv: c.ev, fadeMs } : {};
      }
    }
  }
  const volProp = vol !== undefined && (vol !== 255 || !pending) ? { vol } : {};
  if (!pending) return { kind: "sustain", ...volProp, ...transition };
  if (pending.kind === "stop") return { kind: "stop", ...transition };
  return { ...pending, ...volProp, ...transition };
}

/** Pure BGM timeline resolver (DOM-free; test-pinned).
 * Latest cue at/before `event` wins; stops silence; missing tracks and
 * unresolvable files sustain previous BGM (never silence for a play cue). */
export function resolveBgmTimeline(
  cues: { ev: number; track?: number; stop?: boolean; vol?: number; missing?: boolean; fade?: number | null; fadeMs?: number }[],
  event: number,
  resolve: (track: number) => string | null,
  executedRanges?: readonly [number, number][],
): { kind: "play"; url: string; vol?: number } | { kind: "stop" } | { kind: "sustain"; vol?: number } {
  const cue = resolveBgmCue(
    cues,
    event,
    (t) => {
      const url = resolve(t);
      return url ? { url } : null;
    },
    executedRanges,
  );
  if (cue.kind === "stop") return { kind: "stop" };
  if (cue.kind === "sustain") return { kind: "sustain", ...(cue.vol !== undefined ? { vol: cue.vol } : {}) };
  return { kind: "play", url: cue.url, ...(cue.vol !== undefined ? { vol: cue.vol } : {}) };
}

type BgmLookup = (script: string) => BgmData["cues"][string] | undefined;
let bgmLookup: BgmLookup | null = null;
export function setBgmLookup(fn: BgmLookup | null): void {
  bgmLookup = fn;
}

/** Resolve a cue's effective volume, preserving the saved gain on sustain. */
export function bgmTrackVolume(
  cue: { kind: "play" | "stop" | "sustain"; vol?: number },
  bgm: SaveData["bgm"],
): number {
  return cue.kind === "stop" ? 255 :
    cue.kind === "play" ? (cue.vol ?? 255) : (cue.vol ?? bgm?.vol ?? 255);
}

let bgmMixLevel = 1;
let bgmOutgoing: HTMLAudioElement | null = null;

function installBgmEnded(audio: HTMLAudioElement): void {
  audio.onended = () => {
    const loop = audio.dataset.loopUrl;
    if (loop && audio.dataset.cur !== loop) {
      audio.dataset.cur = loop;
      audio.loop = true;
      audio.src = loop;
      audio.play().catch(() => undefined);
    }
  };
}

function releaseBgmAudio(audio: HTMLAudioElement): void {
  setAudioGain(audio, 0, () => bgmMixLevel);
  audio.pause();
  audio.removeAttribute("src");
  audio.loop = false;
  audio.onended = null;
  delete audio.dataset.cue;
  delete audio.dataset.cur;
  delete audio.dataset.loopUrl;
  delete audio.dataset.lastBgmTransition;
  delete audio.dataset.fadeId;
  delete audio.dataset.stopCue;
  delete audio.dataset.wasPlaying;
}

function releaseBgmOutgoing(): void {
  const outgoing = bgmOutgoing;
  bgmOutgoing = null;
  if (outgoing) releaseBgmAudio(outgoing);
}

function fadeBgmAudio(
  audio: HTMLAudioElement,
  target: number,
  durationMs: number,
  identity: string,
  done?: () => void,
): void {
  audio.dataset.lastBgmTransition = identity;
  audio.dataset.fadeId = identity;
  fadeAudioGain(audio, target, durationMs, () => bgmMixLevel, () => {
    if (audio.dataset.fadeId === identity) delete audio.dataset.fadeId;
    done?.();
  });
}

function startBgmOutgoing(audio: HTMLAudioElement, durationMs: number): void {
  releaseBgmOutgoing();
  const source = audio.currentSrc || audio.getAttribute("src");
  if (!source || audio.paused || Number(audio.dataset.vol ?? 0) <= 0) return;
  const outgoing = document.createElement("audio");
  outgoing.preload = "auto";
  outgoing.src = source;
  outgoing.loop = audio.loop;
  outgoing.dataset.cue = audio.dataset.cue ?? source;
  outgoing.dataset.cur = audio.dataset.cur ?? source;
  outgoing.dataset.loopUrl = audio.dataset.loopUrl ?? "";
  outgoing.dataset.vol = audio.dataset.vol ?? "1";
  installBgmEnded(outgoing);
  const position = audio.currentTime;
  const seekClone = () => {
    try { outgoing.currentTime = position; } catch { /* metadata may not be ready */ }
  };
  outgoing.addEventListener("loadedmetadata", seekClone, { once: true });
  seekClone();
  outgoing.volume = clamp01(Number(outgoing.dataset.vol) * bgmMixLevel);
  bgmOutgoing = outgoing;
  outgoing.play().catch(() => undefined);
  fadeBgmAudio(outgoing, 0, durationMs, `out:${audio.dataset.lastBgmTransition ?? source}`, () => {
    if (bgmOutgoing === outgoing) releaseBgmOutgoing();
  });
}

function bgmTransitionId(
  script: string,
  cueEv: number | undefined,
  kind: "play" | "stop" | "sustain",
  track?: number,
  vol?: number,
): string | undefined {
  if (cueEv === undefined) return undefined;
  return `${script}:${cueEv}:${kind}:${kind === "play" ? track ?? "" : ""}:${kind === "stop" ? "" : vol ?? ""}`;
}

function setBgmGainForCue(
  audio: HTMLAudioElement,
  target: number,
  fadeMs: number | undefined,
  identity: string | undefined,
  allowTransition: boolean,
): void {
  const normalized = clamp01(target);
  const eligible = allowTransition && identity !== undefined && fadeMs !== undefined;
  if (eligible && audio.dataset.lastBgmTransition !== identity) {
    fadeBgmAudio(audio, normalized, fadeMs, identity);
    return;
  }
  // Preserve an active ramp heading to the exact same target gain across
  // transition handoffs and same-line re-renders (rewinds clear fade state
  // explicitly in paintBgm before reaching this helper).
  if (audioRampTargets(audio, normalized) &&
      (!allowTransition || identity === undefined || audio.dataset.lastBgmTransition === identity)) return;
  if (eligible && identity) audio.dataset.lastBgmTransition = identity;
  setAudioGain(audio, normalized, () => bgmMixLevel);
}

function paintBgm(save: SaveData, bgmVol: number): void {
  const audio = document.getElementById("bgm") as HTMLAudioElement | null;
  if (!audio) return;
  applyBgmVolume(bgmVol);
  // Menus suspend BGM; movies leave it playing.
  if (audioSuspended) {
    audio.pause();
    bgmOutgoing?.pause();
    return;
  }
  installBgmEnded(audio);
  const trackParts = (track: number) => {
    const ch = chapterOfScript(save.position.script);
    const intro = bgmIntroUrl(track, ch);
    const loop = bgmLoopUrl(track, ch);
    const solo = intro || loop ? null : bgmSoloUrl(track, ch);
    const url = intro ?? loop ?? solo;
    return url
      ? { url, loopUrl: intro ? (loop ?? intro) : (loop ?? solo ?? url) }
      : null;
  };
  const cue0 = bgmCueAt(save);
  let cue = cue0;
  const previous = bgmCursor;
  const rewound = previous?.script === save.position.script && previous.ev > save.position.event;
  if (rewound) {
    releaseBgmOutgoing();
    setAudioGain(audio, Number(audio.dataset.vol ?? 1), () => bgmMixLevel);
    delete audio.dataset.lastBgmTransition;
    delete audio.dataset.fadeId;
    delete audio.dataset.stopCue;
  }
  const trackVol = bgmTrackVolume(cue, save.bgm);
  const trackScale = Math.max(0, Math.min(255, trackVol)) / 255;
  const cueCrossed = audioCueCrossed(previous,
    { script: save.position.script, ev: save.position.event }, cue.cueEv);
  const transitionId = bgmTransitionId(
    save.position.script,
    cue.cueEv,
    cue.kind,
    cue.kind === "play" ? cue.track : undefined,
    cue.kind === "stop" ? undefined : cue.vol,
  );
  if (cue.kind === "sustain") {
    // The engine inherits BGM across files. On a fresh page / save load the
    // audio element has no state, and after jumping to another script it may
    // still hold an unrelated track; reconcile it with the save's last track
    // (undefined = legacy save, null = explicit stop).
    if (save.bgm === null && !(audio.dataset.stopCue && audioRampTargets(audio, 0))) {
      releaseBgmOutgoing();
      releaseBgmAudio(audio);
    } else if (save.bgm && typeof save.bgm.track === "number") {
      const target = trackParts(save.bgm.track);
      if (target && (audio.dataset.cue !== target.url || audio.dataset.stopCue)) {
        releaseBgmOutgoing();
        setAudioGain(audio, (save.bgm.vol ?? 255) / 255, () => bgmMixLevel);
        audio.dataset.cue = target.url;
        audio.dataset.cur = target.url;
        audio.dataset.loopUrl = target.loopUrl ?? "";
        delete audio.dataset.stopCue;
        audio.loop = !target.loopUrl || target.loopUrl === target.url;
        audio.src = target.url;
        installBgmEnded(audio);
        audio.play().catch(() => undefined);
        cue = { ...cue, kind: "play", track: save.bgm.track, ...target };
      }
    }
  }
  if (cue.kind === "play") {
    const fadeMs = cueCrossed ? cue.fadeMs : undefined;
    if (audio.dataset.cue !== cue.url || audio.dataset.stopCue) {
      const outgoingFadeMs = cueCrossed ? cue.outgoingFadeMs ?? fadeMs : undefined;
      if (outgoingFadeMs !== undefined && !audio.dataset.stopCue) startBgmOutgoing(audio, outgoingFadeMs);
      else releaseBgmOutgoing();
      setAudioGain(audio, fadeMs !== undefined ? 0 : trackScale, () => bgmMixLevel);
      audio.dataset.cue = cue.url;
      audio.dataset.cur = cue.url;
      audio.dataset.loopUrl = cue.loopUrl ?? "";
      delete audio.dataset.stopCue;
      audio.loop = !cue.loopUrl || cue.loopUrl === cue.url;
      audio.src = cue.url;
      installBgmEnded(audio);
      audio.play().catch(() => undefined);
      if (fadeMs !== undefined && transitionId) {
        // The new track fades up while the outgoing slot fades down.
        fadeBgmAudio(audio, trackScale, fadeMs, transitionId);
      }
    } else {
      setBgmGainForCue(audio, trackScale, fadeMs, transitionId, cueCrossed);
    }
    if (cue.track !== undefined && (save.bgm?.track !== cue.track || (save.bgm?.vol ?? 255) !== trackVol)) {
      save.bgm = { track: cue.track, ...(trackVol !== 255 ? { vol: trackVol } : {}) };
      persistAutosave(save);
    }
  } else if (cue.kind === "sustain" && save.bgm) {
    if (cue.vol !== undefined && (save.bgm.vol ?? 255) !== trackVol) {
      save.bgm = { track: save.bgm.track, ...(trackVol !== 255 ? { vol: trackVol } : {}) };
      persistAutosave(save);
    }
    const target = trackParts(save.bgm.track);
    if (target && audio.dataset.cue === target.url) {
      setBgmGainForCue(audio, trackScale,
        cue.vol !== undefined ? cue.fadeMs : undefined,
        transitionId, cueCrossed);
    }
  } else if (cue.kind === "stop") {
    const identity = transitionId ?? `${save.position.script}:${save.position.event}:stop`;
    if (audio.dataset.stopCue && audioRampTargets(audio, 0) &&
        (!cueCrossed || audio.dataset.stopCue === identity)) {
      // Continue an in-flight fade-out across transition handoffs, line
      // advances, and same-line re-renders instead of hard-cutting it.
    } else if (cueCrossed && cue.fadeMs !== undefined && audio.dataset.cue &&
               audio.dataset.lastBgmTransition !== identity) {
      audio.dataset.stopCue = identity;
      fadeBgmAudio(audio, 0, cue.fadeMs, identity, () => {
        if (audio.dataset.stopCue === identity) releaseBgmAudio(audio);
      });
    } else {
      releaseBgmOutgoing();
      releaseBgmAudio(audio);
    }
    if (save.bgm !== null) {
      save.bgm = null;
      persistAutosave(save);
    }
  }
  // sustain: leave the current track playing (engine inherits BGM across
  // files; only explicit stops silence it).
  //
  // Autoplay retry: a cold load (e.g. deep link or save resume without a
  // user gesture) rejects play(); the cue URL stays current, so retry on
  // every render — the next advance is a user gesture and starts the track
  // instead of leaving the session silent forever.
  if (audio.dataset.cur && audio.paused) {
    if (!audioSuspended) audio.play().catch(() => undefined);
  }
  if (bgmOutgoing?.paused && !audioSuspended && bgmOutgoing.src) {
    bgmOutgoing.play().catch(() => undefined);
  }
  bgmCursor = { script: save.position.script, ev: save.position.event };
}

/** Fire-and-forget high-confidence SE triggers (data/bnr.json).
 * Hypothesis-confidence records are deliberately ignored (docs/QA.md). */
export function seCueAt(save: SaveData): string | null {
  const recs = bnrLookup?.(save.position.script);
  if (!recs) return null;
  const ch = chapterOfScript(save.position.script);
  const id = resolveSeRec(recs, save.position.event);
  return id === null ? null : seUrl(id, ch);
}

/** Pure SE trigger resolver (DOM-free; test-pinned). Only high-confidence
 * records fire; hypothesis records are ignored by design. Returns every SE
 * id anchored in `(from, to]` in statement order: a step may skip directive
 * events (skipLatches), and two statements can share one anchor event. */
export function resolveSeIds(
  recs: { ev: number; se?: number[]; conf: string }[],
  from: number,
  to: number,
  executedRanges?: readonly [number, number][],
): number[] {
  const out: number[] = [];
  for (const r of recs) {
    if (r.conf !== "high" || !r.se?.length) continue;
    if (!cueInExecutedRanges(executedRanges, r.ev, to)) continue;
    if (r.ev > from && r.ev <= to) out.push(...r.se);
  }
  return out;
}

export function resolveSeRec(
  recs: { ev: number; se?: number[]; conf: string }[],
  event: number,
): number | null {
  for (const r of recs) {
    if (r.ev === event && r.conf === "high" && r.se?.length) {
      return r.se[0];
    }
  }
  return null;
}

/** Reconstructing a saved position must not replay its historical transition. */
export function stageTransitionMs(fadeMs: number | undefined, seeking: boolean): number {
  return seeking ? 0 : fadeMs ?? 0;
}

/** Version 1 image timing fields were native frames; version 2 uses ms. */
export function imageFadeMs(r: { fade?: number | null; fadeMs?: number }, version: number): number | undefined {
  const value = version >= 2 ? r.fadeMs : (r.fade ?? r.fadeMs);
  if (value == null || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.min(60_000, Math.round(value * (version >= 2 ? 1 : 1000 / 60))));
}

let bnrVersion = 1;
type BnrLookup = (script: string) => BnrData["recs"][string] | undefined;
let bnrLookup: BnrLookup | null = null;
export function setBnrLookup(fn: BnrLookup | null, version = 1): void {
  bnrLookup = fn;
  bnrVersion = version;
}

// Last position whose SEs have fired. A render only fires the events
// crossed since the previous render: re-rendering the same line (open/close
// backlog, settings) must not replay its sound, while stepping over skipped
// directive events must still fire theirs.
let seCursor: { script: string; ev: number } | null = null;
let seGeneration = 0;
const extraSe = new Set<HTMLAudioElement>();
function stopOrdinarySe(): void {
  seGeneration++;
  for (const audio of extraSe) audio.pause();
  extraSe.clear();
  (document.getElementById("se") as HTMLAudioElement | null)?.pause();
}

function playSeUrl(url: string, volume: number, captionId?: number): void {
  seMixLevel = Math.max(0, Math.min(1, volume));
  const generation = seGeneration;
  const start = (src: string) => {
    if (generation !== seGeneration) return;
    const level = seMixLevel;
    const audio = document.getElementById("se") as HTMLAudioElement | null;
    if (!audio) return;
    if (!audio.paused) {
      // Two SEs can share one anchor event. Keep the shared element for the
      // first and play overlaps on a transient element instead of cutting.
      const extra = new Audio(src);
      extra.volume = level;
      extraSe.add(extra);
      const dropExtra = () => extraSe.delete(extra);
      extra.onended = dropExtra;
      extra.onerror = dropExtra;
      extra.play().catch(dropExtra);
      return;
    }
    audio.volume = level;
    audio.src = src;
    const cues = captionId !== undefined
      ? seCaptionCues(currentCaptions, captionId)
      : null;
    if (cues) showCaption(audio, cues);
    else clearCaptionForAudio(audio);
    audio.play().catch(() => undefined);
  };
  if (!url.includes("#")) {
    start(url);
    return;
  }
  void resolveAudioUrl(url).then((resolved) => {
    if (resolved) start(resolved);
  });
}

function fireSe(save: SaveData, seVol = 0.765): void {
  seMixLevel = Math.max(0, Math.min(1, seVol));
  const script = save.position.script;
  const ev = save.position.event;
  const cur = seCursor;
  if (cur && cur.script === script && cur.ev === ev) return;
  seCursor = { script, ev };
  const recs = bnrLookup?.(script);
  if (!recs) return;
  // Forward inside one script: fire the crossed range. First render / save
  // load / backward seek: fire only the current event.
  const from = cur && cur.script === script && ev > cur.ev ? cur.ev : ev - 1;
  const ch = chapterOfScript(script);
  for (const id of resolveSeIds(recs, from, ev, activeExecutedRanges(save))) {
    const url = seUrl(id, ch);
    if (url) playSeUrl(url, seVol, id);
  }
}

/** Pure ambient-channel resolvers (DOM-free; test-pinned). Only
 * high-confidence records drive playback (docs/QA.md). */
export interface AmbCue { se: number; ch: number; vol: number; loop: boolean; fadeMs?: number }
export function resolveAmbCue(
  recs: { ev: number; amb?: AmbCue; ambStop?: number; conf: string }[],
  event: number,
): AmbCue | null {
  for (const r of recs) {
    if (r.ev === event && r.conf === "high" && r.amb) return r.amb;
  }
  return null;
}
export function resolveAmbStop(
  recs: { ev: number; amb?: AmbCue; ambStop?: number; conf: string }[],
  event: number,
): number | null {
  for (const r of recs) {
    if (r.ev === event && r.conf === "high" && r.ambStop !== undefined) {
      return r.ambStop;
    }
  }
  return null;
}

/** Ordered play/stop events for a step across one or more channels.
 * Volume end records (4,166) are stops. Keeping this ordered matters:
 * a stop after a play at the same event cuts it, while a play after a stop
 * starts; applying all plays and all stops in separate passes would invert
 * those 114+ same-event cases. */
export type AmbChannelEvent =
  | { kind: "play"; cue: AmbCue }
  | { kind: "stop"; ch: number; fadeMs?: number }
  | { kind: "volume"; ch: number; vol: number; fadeMs?: number };

type AmbientRecord = { ev: number; amb?: AmbCue; ambPrepare?: AmbCue;
  ambStart?: { ch: number; vol: number; loop: boolean; fadeMs?: number };
  ambStop?: number; ambStopFadeMs?: number;
  ambVol?: { ch: number; vol: number; fadeMs?: number }; conf: string };

export function resolveAmbientEvents(
  recs: AmbientRecord[], from: number, to: number,
  executedRanges?: readonly [number, number][],
): AmbChannelEvent[] {
  const out: AmbChannelEvent[] = [];
  const prepared = new Map<number, AmbCue>();
  for (const r of [...recs].sort((a, b) => a.ev - b.ev)) {
    if (r.ev > to) break;
    if (r.conf !== "high" || !cueInExecutedRanges(executedRanges, r.ev, to)) continue;
    let action: AmbChannelEvent | undefined;
    if (r.ambPrepare) {
      prepared.set(r.ambPrepare.ch, r.ambPrepare);
      action = { kind: "stop", ch: r.ambPrepare.ch };
    } else if (r.ambStart) {
      const cue = prepared.get(r.ambStart.ch);
      prepared.delete(r.ambStart.ch);
      // A start has no sound of its own. Reject an absent handle or loop
      // mismatch instead of playing an unrelated sound.
      if (cue && cue.loop === r.ambStart.loop)
        action = { kind: "play", cue: { ...cue, vol: r.ambStart.vol,
          ...(r.ambStart.fadeMs !== undefined ? { fadeMs: r.ambStart.fadeMs } : {}) } };
    } else if (r.amb) {
      prepared.delete(r.amb.ch);
      action = { kind: "play", cue: r.amb };
    } else if (r.ambStop !== undefined) {
      prepared.delete(r.ambStop);
      action = { kind: "stop", ch: r.ambStop,
        ...(r.ambStopFadeMs !== undefined ? { fadeMs: r.ambStopFadeMs } : {}) };
    } else if (r.ambVol) action = { kind: "volume", ...r.ambVol };
    if (action && r.ev > from) out.push(action);
  }
  return out;
}

/** Resolve persistent loops, including prepared channels started later. */
export type AmbTimelineEntry = { kind: "play"; cue: AmbCue };
export function resolveAmbientTimeline(
  recs: AmbientRecord[], event: number,
  executedRanges?: readonly [number, number][],
): Map<number, AmbTimelineEntry> {
  const out = new Map<number, AmbTimelineEntry>();
  for (const action of resolveAmbientEvents(recs, -1, event, executedRanges)) {
    if (action.kind === "play") {
      if (action.cue.loop) out.set(action.cue.ch, { kind: "play", cue: action.cue });
      else out.delete(action.cue.ch);
    } else if (action.kind === "stop") out.delete(action.ch);
    else {
      const cur = out.get(action.ch);
      if (cur) {
        const cue = { ...cur.cue, vol: action.vol };
        // Timeline reconstruction is settled state; do not replay a past ramp.
        delete cue.fadeMs;
        out.set(action.ch, { kind: "play", cue });
      }
    }
  }
  return out;
}

// Ambient channel state (engine .bnr (4,165)/(4,166)/(4,167)): looping channel
// players plus one-shot channel players. The engine keeps one record per
// channel (0..15; the corpus uses 0..6), so a new cue replaces whatever that
// channel was playing and a finished one-shot frees it. A script switch cuts
// every channel (engine channel state does not carry across scripts).
const ambEls = new Map<number, HTMLAudioElement>();
const ambSeq = new Map<number, number>();
const oneShotEls = new Map<number, HTMLAudioElement>();
const oneShotSeq = new Map<number, number>();
const oneShotActive = new Map<number, number>();
const ambWaiters = new Map<number, Set<() => void>>();
const pendingOneShotGains = new Map<number, { from: number; target: number; fadeMs: number }>();
let ambScript: string | null = null;
let seMixLevel = 0.765;
let voiceMixLevel = 0.765;

const extVoiceEls = new Map<number, HTMLAudioElement>();
const extVoiceSeq = new Map<number, number>();
const extVoiceActive = new Map<number, number>();
const extVoiceOwned = new Set<number>();
const extVoiceWaiters = new Map<number, Set<() => void>>();
const voiceStopping = new Set<number>();
const pendingVoiceGains = new Map<
  number,
  { from: number; target: number; fadeMs: number; loop?: boolean; url?: string }
>();
let vxCursor: { script: string; ev: number } | null = null;

function notifyVoiceWaiters(ch: number): void {
  const set = extVoiceWaiters.get(ch);
  if (!set?.size) return;
  extVoiceWaiters.delete(ch);
  for (const fn of set) fn();
}

export function isVoiceChannelActive(ch: number): boolean {
  return extVoiceActive.has(ch);
}

function addVoiceWaiter(ch: number, fn: () => void): () => void {
  let set = extVoiceWaiters.get(ch);
  if (!set) {
    set = new Set();
    extVoiceWaiters.set(ch, set);
  }
  set.add(fn);
  return () => {
    const s = extVoiceWaiters.get(ch);
    if (!s) return;
    s.delete(fn);
    if (s.size === 0) extVoiceWaiters.delete(ch);
  };
}

function voiceElementForChannel(ch: number, create = false): HTMLAudioElement | null {
  if (ch === 0) return typeof document !== "undefined" ? document.getElementById("voice") as HTMLAudioElement | null : null;
  let el = extVoiceEls.get(ch) ?? null;
  if (!el && create && typeof document !== "undefined") {
    el = document.createElement("audio");
    el.dataset.vch = String(ch);
    extVoiceEls.set(ch, el);
  }
  return el;
}

function stopVoiceChannel(ch: number): void {
  if (ch < 0 || ch > 3) return;
  nextAudioSequence(extVoiceSeq, ch);
  extVoiceActive.delete(ch);
  voiceStopping.delete(ch);
  pendingVoiceGains.delete(ch);
  if (ch === 0) {
    ++voicePlaySeq;
    blockedVoice = null;
  }
  extVoiceOwned.delete(ch);
  const a = voiceElementForChannel(ch, false);
  if (a) {
    a.onended = null;
    a.onerror = null;
    a.loop = false;
    setAudioGain(a, 0, () => voiceMixLevel);
    clearCaptionForAudio(a);
    a.pause();
    a.removeAttribute("src");
    delete a.dataset.cur;
    delete a.dataset.loop;
    delete a.dataset.stopAfterFade;
    delete a.dataset.wasPlaying;
  }
  notifyVoiceWaiters(ch);
}

function fadeStopVoiceChannel(ch: number, fadeMs: number): void {
  if (ch < 0 || ch > 3) return;
  const a = voiceElementForChannel(ch, false);
  if (fadeMs > 0 && a?.dataset.cur) {
    voiceStopping.add(ch);
    a.dataset.stopAfterFade = "1";
    const seq = extVoiceSeq.get(ch) ?? 0;
    fadeAudioGain(a, 0, fadeMs, () => voiceMixLevel, () => {
      if (audioSequenceIsCurrent(extVoiceSeq, ch, seq)) stopVoiceChannel(ch);
    });
    return;
  }
  stopVoiceChannel(ch);
}

function setVoiceChannelGain(ch: number, vol: number, fadeMs = 0): void {
  if (ch < 0 || ch > 3 || voiceStopping.has(ch)) return;
  const gain = clamp01(vol / 255);
  const pending = pendingVoiceGains.get(ch);
  if (pending) {
    if (fadeMs > 0) {
      pending.target = gain;
      pending.fadeMs = fadeMs;
    } else {
      pending.from = gain;
      pending.target = gain;
      pending.fadeMs = 0;
    }
    return;
  }
  const a = voiceElementForChannel(ch, false);
  if (!a?.dataset.cur) return;
  if (fadeMs > 0) fadeAudioGain(a, gain, fadeMs, () => voiceMixLevel);
  else setAudioGain(a, gain, () => voiceMixLevel);
}

function stopAllNonLoopVoiceChannels(): void {
  for (let ch = 0; ch <= 3; ch++) {
    if (ch === 0 && !extVoiceOwned.has(0) && !pendingVoiceGains.has(0)) continue;
    const a = voiceElementForChannel(ch, false);
    const p = pendingVoiceGains.get(ch);
    if (p ? !p.loop : a?.dataset.loop !== "1") stopVoiceChannel(ch);
  }
}

function stopAllExternalVoices(): void {
  for (let ch = 0; ch <= 3; ch++) {
    if (ch === 0 && !extVoiceOwned.has(0) && !pendingVoiceGains.has(0)) continue;
    stopVoiceChannel(ch);
  }
}

function playExternalVoiceCue(
  cue: NonNullable<BnrRec["vx"]>,
  skipping: boolean,
  chapter?: string,
): void {
  const ch = cue.ch;
  if (ch < 0 || ch > 3) return;
  if (!eroVoiceAllowed(cue.sp, currentEro, curHooks?.settings.eroVoice !== false)) return;
  if (skipping && !cue.loop) {
    stopVoiceChannel(ch);
    return;
  }
  const url = voiceUrlByKey(cue.key, chapter);
  if (!url) {
    stopVoiceChannel(ch);
    return;
  }
  stopVoiceChannel(ch);
  const seq = nextAudioSequence(extVoiceSeq, ch);
  extVoiceActive.set(ch, seq);
  extVoiceOwned.add(ch);
  const targetGain = clamp01(cue.vol / 255);
  pendingVoiceGains.set(ch, { from: targetGain, target: targetGain, fadeMs: 0, loop: cue.loop, url });
  const finish = () => {
    if (extVoiceActive.get(ch) === seq) {
      extVoiceActive.delete(ch);
      extVoiceOwned.delete(ch);
      voiceStopping.delete(ch);
      const a = voiceElementForChannel(ch, false);
      if (a) {
        audioRampFor(a).cancel(0);
        clearCaptionForAudio(a);
        delete a.dataset.cur;
        delete a.dataset.loop;
      }
      notifyVoiceWaiters(ch);
    }
  };
  const start = (src: string) => {
    if (!audioSequenceIsCurrent(extVoiceSeq, ch, seq)) return;
    const p = pendingVoiceGains.get(ch);
    pendingVoiceGains.delete(ch);
    const a = voiceElementForChannel(ch, true);
    if (!a) {
      finish();
      return;
    }
    const startGain = p ? p.from : targetGain;
    const endGain = p ? p.target : targetGain;
    const fadeMs = p ? p.fadeMs : 0;
    a.pause();
    a.loop = cue.loop;
    a.dataset.loop = cue.loop ? "1" : "0";
    a.dataset.cur = url;
    a.onended = cue.loop ? null : finish;
    a.onerror = finish;
    setAudioGain(a, startGain, () => voiceMixLevel);
    a.src = src;
    const cues = voiceCaptionCues(currentCaptions, cue.key);
    if (cues) showCaption(a, cues);
    else clearCaptionForAudio(a);
    // Defer packed loop playback when suspended/under a movie so async fetches
    // never leak audio over Title/Extras/overlays; drop non-looping cues cleanly
    // when Skip became active while the `.vpk` slice was still resolving (M-E).
    const skipSuppress = !cue.loop && !!curHooks?.skip.active &&
      !skipBlocked(true, curHooks.settings.skipRead, currentWasRead);
    if (audioSuspended || moviePlaying() || skipSuppress) {
      if (cue.loop && ch > 0 && !skipSuppress) {
        if (fadeMs > 0) setAudioGain(a, endGain, () => voiceMixLevel);
        a.dataset.wasPlaying = "1";
      } else {
        finish();
      }
      return;
    }
    if (fadeMs > 0) fadeAudioGain(a, endGain, fadeMs, () => voiceMixLevel);
    const pr = a.play();
    if (pr && typeof pr.catch === "function") pr.catch(() => finish());
  };
  if (!url.includes("#")) {
    start(url);
    return;
  }
  void resolveAudioUrl(url).then((resolved) => {
    if (resolved) start(resolved);
    else if (audioSequenceIsCurrent(extVoiceSeq, ch, seq)) {
      pendingVoiceGains.delete(ch);
      finish();
    }
  });
}

function resolveActiveVoiceLoops(
  recs: readonly BnrRec[] | null | undefined,
  event: number,
  ranges?: readonly [number, number][],
): Map<number, NonNullable<BnrRec["vx"]>> {
  const loops = new Map<number, NonNullable<BnrRec["vx"]>>();
  if (!recs?.length) return loops;
  const ordered = recs
    .map((r, i) => ({ r, i }))
    .sort((a, b) => a.r.ev - b.r.ev || a.i - b.i);
  for (const { r } of ordered) {
    if (r.conf !== "high" || r.ev > event) continue;
    if (!cueInExecutedRanges(ranges, r.ev, event)) continue;
    if (r.vx) {
      if (r.vx.loop) loops.set(r.vx.ch, r.vx);
      else loops.delete(r.vx.ch);
    } else if (r.vs) {
      loops.delete(r.vs.ch);
    } else if (r.vxv) {
      const existing = loops.get(r.vxv.ch);
      if (existing) loops.set(r.vxv.ch, { ...existing, vol: r.vxv.vol });
    }
  }
  return loops;
}

function updateExternalVoices(
  save: SaveData,
  voiceVol: number,
  movieNext: boolean,
  events?: ScenarioEvent[],
  skipping = false,
): void {
  voiceMixLevel = clamp01(voiceVol);
  const script = save.position.script;
  const ev = save.position.event;
  if (movieNext) {
    stopAllExternalVoices();
    vxCursor = { script, ev };
    return;
  }
  const recs = bnrLookup?.(script) ?? null;
  if (!recs?.length) {
    stopAllExternalVoices();
    vxCursor = { script, ev };
    return;
  }
  const ranges = activeExecutedRanges(save);
  const effectRecs = effectsAfterMovie(recs, events, ev, ranges);
  const sameScriptForward = vxCursor !== null && vxCursor.script === script && ev > vxCursor.ev;
  const sameLine = vxCursor !== null && vxCursor.script === script && vxCursor.ev === ev;
  const rewound = !sameScriptForward && !sameLine;
  if (rewound) {
    stopAllNonLoopVoiceChannels();
    vxCursor = { script, ev };
  }
  if (!sameLine && !rewound) {
    const fromEv = vxCursor!.ev;
    const crossed = effectRecs
      .map((r, i) => ({ r, i }))
      .filter(({ r }) => r.conf === "high" && r.ev > fromEv && r.ev <= ev && cueInExecutedRanges(ranges, r.ev, ev))
      .sort((a, b) => a.r.ev - b.r.ev || a.i - b.i);
    for (const { r } of crossed) {
      if (r.vx && !r.vx.loop) playExternalVoiceCue(r.vx, skipping, chapterOfScript(script));
      else if (r.vs) fadeStopVoiceChannel(r.vs.ch, r.vs.fadeMs ?? 0);
      else if (r.vxv) setVoiceChannelGain(r.vxv.ch, r.vxv.vol, r.vxv.fadeMs ?? 0);
    }
    vxCursor = { script, ev };
  }
  const loops = resolveActiveVoiceLoops(effectRecs, ev, ranges);
  const activeVoiceChs = new Set<number>([...extVoiceEls.keys(), ...pendingVoiceGains.keys()]);
  if (extVoiceOwned.has(0)) activeVoiceChs.add(0);
  for (const ch of activeVoiceChs) {
    const a = voiceElementForChannel(ch, false);
    const p = pendingVoiceGains.get(ch);
    if ((a?.dataset.loop === "1" || p?.loop) && !loops.has(ch)) {
      if (!rewound && (voiceStopping.has(ch) || a?.dataset.stopAfterFade === "1") && a && audioRampTargets(a, 0)) {
        continue;
      }
      stopVoiceChannel(ch);
    }
  }
  const chName = chapterOfScript(script);
  for (const [ch, cue] of loops) {
    const url = voiceUrlByKey(cue.key, chName);
    if (!url) continue;
    const cur = voiceElementForChannel(ch, false)?.dataset.cur;
    const pending = pendingVoiceGains.get(ch);
    const desiredGain = clamp01(cue.vol / 255);
    if (pending) {
      if (pending.url === url) {
        const matchesRamp = pending.fadeMs > 0 && Math.abs(pending.target - desiredGain) <= 1e-4;
        const matchesSteady = pending.fadeMs === 0 &&
          Math.abs(pending.from - desiredGain) <= 1e-4 &&
          Math.abs(pending.target - desiredGain) <= 1e-4;
        if (!matchesRamp && !matchesSteady) {
          setVoiceChannelGain(ch, cue.vol, 0);
        }
        continue;
      }
      // Invalidate stale in-flight packed loop when the desired loop changes (NM3).
      stopVoiceChannel(ch);
    } else if (cur === url) {
      const a = voiceElementForChannel(ch, false);
      if (a && !voiceStopping.has(ch) && !audioRampTargets(a, desiredGain)) {
        const curGain = Number(a.dataset.vol ?? "1");
        if (a.dataset.fadeTarget !== undefined || Math.abs(curGain - desiredGain) > 1e-4) {
          setVoiceChannelGain(ch, cue.vol, 0);
        }
      }
      continue;
    }
    playExternalVoiceCue(cue, false, chName);
  }
}

function notifyAmbWaiters(ch: number): void {
  const set = ambWaiters.get(ch);
  if (!set?.size) return;
  ambWaiters.delete(ch);
  for (const fn of set) fn();
}

export function isAmbChannelActive(ch: number): boolean {
  return oneShotActive.has(ch);
}

function addAmbWaiter(ch: number, fn: () => void): () => void {
  let set = ambWaiters.get(ch);
  if (!set) {
    set = new Set();
    ambWaiters.set(ch, set);
  }
  set.add(fn);
  return () => {
    const s = ambWaiters.get(ch);
    if (!s) return;
    s.delete(fn);
    if (s.size === 0) ambWaiters.delete(ch);
  };
}

export function nextAudioSequence(sequences: Map<number, number>, channel: number): number {
  const next = (sequences.get(channel) ?? 0) + 1;
  sequences.set(channel, next);
  return next;
}

export function audioSequenceIsCurrent(
  sequences: Map<number, number>, channel: number, sequence: number,
): boolean {
  return (sequences.get(channel) ?? 0) === sequence;
}

function setAmbientGain(audio: HTMLAudioElement, gain: number, fadeMs?: number): void {
  if (fadeMs !== undefined && fadeMs > 0) fadeAudioGain(audio, gain, fadeMs, () => seMixLevel);
  else setAudioGain(audio, gain, () => seMixLevel);
  delete audio.dataset.stopAfterFade;
}

export function setOneShotChannelGain(ch: number, vol: number, fadeMs = 0): boolean {
  const pending = pendingOneShotGains.get(ch);
  const target = vol / 255;
  if (pending) {
    pending.target = target;
    pending.fadeMs = fadeMs;
    if (fadeMs <= 0) pending.from = target;
    return true;
  }
  const audio = oneShotEls.get(ch);
  if (!audio?.dataset.cur) return false;
  setAmbientGain(audio, target, fadeMs);
  return true;
}

function stopAmbChannel(ch: number): void {
  nextAudioSequence(ambSeq, ch);
  const a = ambEls.get(ch);
  if (a) {
    setAudioGain(a, 0, () => seMixLevel);
    clearCaptionForAudio(a);
    a.pause();
    a.removeAttribute("src");
    delete a.dataset.cur;
    delete a.dataset.stopAfterFade;
    delete a.dataset.pendingGain;
    delete a.dataset.pendingFadeMs;
    delete a.dataset.wasPlaying;
  }
}

function stopOneShotChannel(ch: number): void {
  nextAudioSequence(oneShotSeq, ch);
  oneShotActive.delete(ch);
  pendingOneShotGains.delete(ch);
  const a = oneShotEls.get(ch);
  if (a) {
    a.onended = null;
    a.onerror = null;
    setAudioGain(a, 0, () => seMixLevel);
    clearCaptionForAudio(a);
    a.pause();
    a.removeAttribute("src");
    delete a.dataset.cur;
    delete a.dataset.stopAfterFade;
  }
  notifyAmbWaiters(ch);
}

function fadeStopAmbChannel(ch: number, fadeMs: number): void {
  const looping = ambEls.get(ch);
  if (looping?.dataset.cur) {
    const seq = ambSeq.get(ch) ?? 0;
    looping.dataset.stopAfterFade = "1";
    fadeAudioGain(looping, 0, fadeMs, () => seMixLevel, () => {
      if (audioSequenceIsCurrent(ambSeq, ch, seq) && ambEls.get(ch) === looping) stopAmbChannel(ch);
    });
    return;
  }
  const oneShot = oneShotEls.get(ch);
  if (oneShot?.dataset.cur) {
    const seq = oneShotSeq.get(ch) ?? 0;
    oneShot.dataset.stopAfterFade = "1";
    fadeAudioGain(oneShot, 0, fadeMs, () => seMixLevel, () => {
      if (audioSequenceIsCurrent(oneShotSeq, ch, seq) && oneShotEls.get(ch) === oneShot) stopOneShotChannel(ch);
    });
    return;
  }
  // A not-yet-resolved asset has no audible channel to fade; invalidate its
  // pending promise so it cannot start after this end command.
  stopAmbChannel(ch);
  stopOneShotChannel(ch);
}

function stopAllAmb(): void {
  for (const ch of [...ambEls.keys()]) stopAmbChannel(ch);
}

function stopAllOneShots(): void {
  // Iterate the sequence map too: a cue whose blob is still resolving has a
  // sequence entry but no element yet. Bumping it makes the late `start()`
  // a no-op, so a load/title/movie can never resurrect that sound.
  for (const ch of new Set([...oneShotSeq.keys(), ...oneShotEls.keys()])) {
    stopOneShotChannel(ch);
  }
}

/** Play a one-shot channel cue, replacing whatever the channel played.
 * The resolved blob may arrive after the story moved on; the per-channel
 * sequence makes that stale result a no-op. */
export function playChannelOneShot(cue: AmbCue, url: string): void {
  const ch = cue.ch;
  stopOneShotChannel(ch);
  const seq = nextAudioSequence(oneShotSeq, ch);
  oneShotActive.set(ch, seq);
  const fadeMs = cue.fadeMs ?? 0;
  const target = cue.vol / 255;
  const gain = { from: fadeMs > 0 ? 0 : target, target, fadeMs };
  pendingOneShotGains.set(ch, gain);
  const finish = () => {
    if (oneShotActive.get(ch) === seq) {
      oneShotActive.delete(ch);
      notifyAmbWaiters(ch);
    }
  };
  const start = (src: string) => {
    if (!audioSequenceIsCurrent(oneShotSeq, ch, seq)) return;
    pendingOneShotGains.delete(ch);
    let a = oneShotEls.get(ch);
    if (!a) {
      a = document.createElement("audio");
      a.dataset.ch = String(ch);
      oneShotEls.set(ch, a);
    }
    a.pause();
    a.loop = false;
    a.onended = finish;
    a.onerror = finish;
    setAudioGain(a, gain.from, () => seMixLevel);
    a.dataset.cur = url;
    a.src = src;
    const cues = seCaptionCues(currentCaptions, cue.se);
    if (cues) showCaption(a, cues);
    else clearCaptionForAudio(a);
    const playPromise = a.play();
    if (playPromise && typeof playPromise.catch === "function") {
      playPromise.catch(() => finish());
    }
    if (gain.fadeMs > 0) fadeAudioGain(a, gain.target, gain.fadeMs, () => seMixLevel);
  };
  if (!url.includes("#")) {
    start(url);
    return;
  }
  void resolveAudioUrl(url).then((resolved) => {
    if (resolved) start(resolved);
    else if (audioSequenceIsCurrent(oneShotSeq, ch, seq)) {
      pendingOneShotGains.delete(ch);
      finish();
    }
  });
}

// Last position whose ambient one-shots have fired. Re-rendering the same
// line must not ring a bell again; stepping over skipped directive events
// must still fire the cues crossed on the way.
let ambCursor: { script: string; ev: number } | null = null;

export function resetAudioCursors(): void {
  cancelActiveTransition();
  seCursor = null;
  ambCursor = null;
  vxCursor = null;
  bgmCursor = null;
  oneShotActive.clear();
  ambWaiters.clear();
  extVoiceActive.clear();
  extVoiceOwned.clear();
  extVoiceWaiters.clear();
  voiceStopping.clear();
  pendingVoiceGains.clear();
  releaseBgmOutgoing();
  const bgm = document.getElementById("bgm") as HTMLAudioElement | null;
  if (bgm) {
    setAudioGain(bgm, Number(bgm.dataset.vol ?? 1), () => bgmMixLevel);
    delete bgm.dataset.lastBgmTransition;
    delete bgm.dataset.stopCue;
  }
  // A save load/new game starts a different channel scene: never leave the
  // previous scene's ambience or a one-shot ringing under it. updateAmbient
  // rebuilds the loops from the loaded position.
  stopAllAmb();
  stopAllOneShots();
  stopVoiceChannel(0);
  stopAllExternalVoices();
  extVoiceEls.clear();
  ambEls.clear();
  oneShotEls.clear();
  ambScript = null;
  stopOrdinarySe();
}

/** Drop effects cleared by the latest executed movie, including on save load. */
export function effectsAfterMovie<T extends { ev: number }>(
  recs: T[],
  events: ScenarioEvent[] | undefined,
  event: number,
  ranges?: readonly [number, number][],
): T[] {
  let afterMovie = -1;
  for (let i = 0; events && i < event; i++) {
    if (events[i]?.t === "movie" && cueInExecutedRanges(ranges, i, event)) afterMovie = i;
  }
  return recs.filter(r => r.ev > afterMovie);
}

function updateAmbient(save: SaveData, seVol = 0.765, movieNext = false, events?: ScenarioEvent[]): void {
  seMixLevel = Math.max(0, Math.min(1, seVol));
  if (audioSuspended || moviePlaying() || movieNext) {
    for (const a of ambElsPlaying()) if (!a.paused) a.pause();
    return;
  }
  if (ambScript !== null && ambScript !== save.position.script) {
    stopAllAmb();
    stopAllOneShots();
  }
  ambScript = save.position.script;
  const recs = bnrLookup?.(save.position.script);
  if (!recs) return;
  const script = save.position.script;
  const ev = save.position.event;
  const ch = chapterOfScript(script);
  const ranges = activeExecutedRanges(save);
  const effectRecs = effectsAfterMovie(recs, events, ev, ranges);
  const prev = ambCursor;
  const sameEvent = prev !== null && prev.script === script && prev.ev === ev;
  const rewound = prev?.script === script && prev.ev > ev;
  const startFadeByChannel = new Map<number, number | undefined>();
  if (!sameEvent) {
    if (rewound) stopAllOneShots();
    // Forward inside one script: fire the crossed range. First render /
    // save load / backward seek: fire only the current event.
    const from = prev && prev.script === script && ev > prev.ev ? prev.ev : ev - 1;
    for (const item of resolveAmbientEvents(effectRecs, from, ev, ranges)) {
      if (item.kind === "stop") {
        if (!rewound && item.fadeMs !== undefined && item.fadeMs > 0) {
          fadeStopAmbChannel(item.ch, item.fadeMs);
        } else {
          stopAmbChannel(item.ch);
          stopOneShotChannel(item.ch);
        }
        continue;
      }
      if (item.kind === "volume") {
        const fadeMs = rewound ? undefined : item.fadeMs;
        if (fadeMs !== undefined) startFadeByChannel.set(item.ch, fadeMs);
        if (!setOneShotChannelGain(item.ch, item.vol, fadeMs)) {
          const a = ambEls.get(item.ch);
          if (a?.dataset.pendingGain !== undefined) {
            a.dataset.pendingGain = String(item.vol / 255);
            a.dataset.pendingFadeMs = String(fadeMs ?? 0);
          } else if (a?.dataset.cur) setAmbientGain(a, item.vol / 255, fadeMs);
        }
        continue;
      }
      const cue = rewound ? { ...item.cue, fadeMs: undefined } : item.cue;
      // A loop is started by the persistent timeline below; it still claims
      // the channel now, so a one-shot that is resolving must be cancelled.
      if (cue.loop) {
        stopOneShotChannel(cue.ch);
        stopAmbChannel(cue.ch);
        startFadeByChannel.set(cue.ch, cue.fadeMs);
        continue;
      }
      const url = seUrl(cue.se, ch);
      // The engine keeps one record per channel: the one-shot takes the
      // slot, so a loop that was running there is gone (0x40f400 closes
      // the old handle before starting the new one).
      stopAmbChannel(cue.ch);
      if (!url) {
        stopOneShotChannel(cue.ch);
        continue;
      }
      playChannelOneShot(cue, url);
    }
    ambCursor = { script, ev };
  }
  // A crossed movie clears effect channels, including after loading a save.
  const timeline = resolveAmbientTimeline(effectRecs, ev, ranges);
  // A backward seek/load may land before a channel's cue: anything the
  // timeline does not keep alive must stop (engine channel state is
  // positional, not "whatever was playing last").
  for (const activeCh of [...ambEls.keys()]) {
    if (!timeline.has(activeCh)) {
      const audio = ambEls.get(activeCh);
      if (!rewound && audio?.dataset.stopAfterFade === "1" && audioRampTargets(audio, 0)) continue;
      stopAmbChannel(activeCh);
    }
  }
  for (const [chan, state] of timeline) {
    const cue = state.cue;
    const url = seUrl(cue.se, ch);
    let a = ambEls.get(chan);
    if (!a) {
      a = document.createElement("audio");
      a.dataset.ch = String(chan);
      ambEls.set(chan, a);
    }
    if (!url) {
      // missing asset: silence the channel rather than replay a stale cue
      stopAmbChannel(chan);
      stopOneShotChannel(chan);
      continue;
    }
    if (a.dataset.cur === url) {
      // Same loop still active: re-renders do not restart playback or an
      // in-flight ramp. A new play event does replace it above.
      a.loop = true;
      if (a.dataset.pendingGain !== undefined) continue;
      const target = clamp01(cue.vol / 255);
      const requestedFade = startFadeByChannel.get(chan);
      if (requestedFade !== undefined && requestedFade > 0) setAmbientGain(a, target, requestedFade);
      else if (!audioRampTargets(a, target)) setAmbientGain(a, target);
      if (a.paused && a.src) a.play().catch(() => undefined);
      continue;
    }
    // The engine closes whatever the channel was playing before a new
    // play (0x40f400), including a one-shot that may still be resolving.
    stopOneShotChannel(chan);
    const seq = nextAudioSequence(ambSeq, chan);
    a.dataset.cur = url;
    a.loop = true;
    const target = clamp01(cue.vol / 255);
    const requestedFade = startFadeByChannel.get(chan);
    const fadeMs = requestedFade !== undefined && requestedFade > 0 ? requestedFade : undefined;
    setAmbientGain(a, fadeMs !== undefined ? 0 : target);
    if (!url.includes("#")) {
      a.src = url;
      a.play().catch(() => undefined);
      if (fadeMs !== undefined) fadeAudioGain(a, target, fadeMs, () => seMixLevel);
    } else {
      a.pause();
      a.removeAttribute("src");
      a.dataset.pendingGain = String(target);
      a.dataset.pendingFadeMs = String(fadeMs ?? 0);
      const elAudio = a;
      void resolveAudioUrl(url).then((resolved) => {
        if (elAudio.dataset.cur !== url || !audioSequenceIsCurrent(ambSeq, chan, seq)) return;
        if (!resolved) {
          stopAmbChannel(chan);
          return;
        }
        const gain = Number(elAudio.dataset.pendingGain ?? target);
        const duration = Number(elAudio.dataset.pendingFadeMs ?? 0);
        delete elAudio.dataset.pendingGain;
        delete elAudio.dataset.pendingFadeMs;
        if (duration > 0) fadeAudioGain(elAudio, gain, duration, () => seMixLevel);
        else setAmbientGain(elAudio, gain);
        elAudio.src = resolved;
        if (audioSuspended || moviePlaying()) elAudio.dataset.wasPlaying = "1";
        else elAudio.play().catch(() => undefined);
      });
    }
  }
}

// ---- Inter-event transition sequencer ------------------------------------

function cancelActiveTransition(): void {
  settledBakResetPending = false;
  if (!activeTransition) return;
  novelShowPrePopulatedKey = null;
  if (activeTransition.timer !== null) {
    clearTimeout(activeTransition.timer);
    activeTransition.timer = null;
  }
  activeTransition.waitCleanup?.();
  activeTransition.waitCleanup = null;
  activeTransition = null;
}

function phaseNovelHideAction(phase: TransitionPhase | undefined): "hide" | "show" | null {
  if (!phase) return null;
  let action: "hide" | "show" | null = null;
  for (const r of phase.recs) {
    if (r.novelHide !== undefined) action = r.novelHide.hide ? "hide" : "show";
  }
  return action;
}

function startTransitionLoopCue(cue: AmbCue, chName: string): void {
  const chan = cue.ch;
  const url = seUrl(cue.se, chName);
  let a = ambEls.get(chan);
  if (!a) {
    a = document.createElement("audio");
    a.dataset.ch = String(chan);
    ambEls.set(chan, a);
  }
  if (!url) {
    stopAmbChannel(chan);
    stopOneShotChannel(chan);
    return;
  }
  stopOneShotChannel(chan);
  const seq = nextAudioSequence(ambSeq, chan);
  a.dataset.cur = url;
  a.loop = true;
  const target = clamp01(cue.vol / 255);
  const fadeMs = cue.fadeMs !== undefined && cue.fadeMs > 0 ? cue.fadeMs : undefined;
  setAmbientGain(a, fadeMs !== undefined ? 0 : target);
  if (!url.includes("#")) {
    a.src = url;
    if (!audioSuspended && !moviePlaying()) a.play().catch(() => undefined);
    if (fadeMs !== undefined) fadeAudioGain(a, target, fadeMs, () => seMixLevel);
  } else {
    a.pause();
    a.removeAttribute("src");
    a.dataset.pendingGain = String(target);
    a.dataset.pendingFadeMs = String(fadeMs ?? 0);
    const elAudio = a;
    void resolveAudioUrl(url).then((resolved) => {
      if (elAudio.dataset.cur !== url || !audioSequenceIsCurrent(ambSeq, chan, seq)) return;
      if (!resolved) {
        stopAmbChannel(chan);
        return;
      }
      const gain = Number(elAudio.dataset.pendingGain ?? target);
      const duration = Number(elAudio.dataset.pendingFadeMs ?? 0);
      delete elAudio.dataset.pendingGain;
      delete elAudio.dataset.pendingFadeMs;
      if (duration > 0) fadeAudioGain(elAudio, gain, duration, () => seMixLevel);
      else setAmbientGain(elAudio, gain);
      elAudio.src = resolved;
      if (audioSuspended || moviePlaying()) elAudio.dataset.wasPlaying = "1";
      else elAudio.play().catch(() => undefined);
    });
  }
}

function applyInlineBgmCue(
  rawCue: NonNullable<BnrRec["bgm"]>,
  rawCueEv: number,
  save: SaveData,
  bgmVol: number,
): void {
  const audio = document.getElementById("bgm") as HTMLAudioElement | null;
  if (!audio) return;
  applyBgmVolume(bgmVol);
  if (audioSuspended) {
    audio.pause();
    bgmOutgoing?.pause();
    return;
  }
  installBgmEnded(audio);
  const fadeMs = audioFadeForCue(rawCue);
  if (rawCue.stop) {
    const identity = bgmTransitionId(save.position.script, rawCueEv, "stop") ??
      `${save.position.script}:${rawCueEv}:stop`;
    if (fadeMs !== undefined && fadeMs > 0 && audio.dataset.cue) {
      audio.dataset.stopCue = identity;
      fadeBgmAudio(audio, 0, fadeMs, identity, () => {
        if (audio.dataset.stopCue === identity) releaseBgmAudio(audio);
      });
    } else {
      releaseBgmOutgoing();
      releaseBgmAudio(audio);
    }
    if (save.bgm !== null) {
      save.bgm = null;
      persistAutosave(save);
    }
    return;
  }
  if (rawCue.track !== undefined) {
    const ch = chapterOfScript(save.position.script);
    const intro = bgmIntroUrl(rawCue.track, ch);
    const loop = bgmLoopUrl(rawCue.track, ch);
    const solo = intro || loop ? null : bgmSoloUrl(rawCue.track, ch);
    const url = intro ?? loop ?? solo;
    if (!url) return; // Missing track sustains previous BGM.
    const loopUrl = intro ? (loop ?? intro) : (loop ?? solo ?? url);
    const vol = rawCue.vol !== undefined ? Math.max(0, Math.min(255, rawCue.vol)) : 255;
    const scale = vol / 255;
    const volTag = vol !== 255 ? vol : undefined;
    const identity = bgmTransitionId(save.position.script, rawCueEv, "play", rawCue.track, volTag) ??
      `${save.position.script}:${rawCueEv}:play:${rawCue.track}:${volTag ?? ""}`;
    const outgoingFadeMs = rawCue.fade === -2 ? 250 : fadeMs;
    if (audio.dataset.cue !== url || audio.dataset.stopCue) {
      if (outgoingFadeMs !== undefined && !audio.dataset.stopCue) startBgmOutgoing(audio, outgoingFadeMs);
      else releaseBgmOutgoing();
      setAudioGain(audio, fadeMs !== undefined ? 0 : scale, () => bgmMixLevel);
      audio.dataset.cue = url;
      audio.dataset.cur = url;
      audio.dataset.loopUrl = loopUrl ?? "";
      delete audio.dataset.stopCue;
      audio.loop = !loopUrl || loopUrl === url;
      audio.src = url;
      installBgmEnded(audio);
      audio.play().catch(() => undefined);
      if (fadeMs !== undefined) fadeBgmAudio(audio, scale, fadeMs, identity);
    } else {
      setBgmGainForCue(audio, scale, fadeMs, identity, true);
    }
    if (save.bgm?.track !== rawCue.track || (save.bgm?.vol ?? 255) !== vol) {
      save.bgm = { track: rawCue.track, ...(vol !== 255 ? { vol } : {}) };
      persistAutosave(save);
    }
    return;
  }
  if (rawCue.vol !== undefined && save.bgm !== null && audio.dataset.cue) {
    const vol = Math.max(0, Math.min(255, rawCue.vol));
    const identity = bgmTransitionId(save.position.script, rawCueEv, "sustain", undefined, vol) ??
      `${save.position.script}:${rawCueEv}:sustain::${vol}`;
    setBgmGainForCue(audio, vol / 255, fadeMs, identity, true);
    if (save.bgm && (save.bgm.vol ?? 255) !== vol) {
      save.bgm = { track: save.bgm.track, ...(vol !== 255 ? { vol } : {}) };
      persistAutosave(save);
    }
  }
}

function hasRemainingBakWeatherReset(phases: readonly TransitionPhase[]): boolean {
  let reset = false;
  for (const p of phases) {
    for (const r of p.recs) {
      if (r.weather !== undefined || r.weatherStop) reset = false;
      else if (r.layer === "bak") reset = true;
    }
  }
  return reset;
}

function seedPreparedAmb(
  recs: readonly BnrRec[],
  upToEv: number,
  ranges?: readonly [number, number][],
): Map<number, AmbCue> {
  const prepared = new Map<number, AmbCue>();
  for (const r of recs) {
    if (r.conf !== "high" || r.ev > upToEv) continue;
    if (!cueInExecutedRanges(ranges, r.ev, upToEv)) continue;
    if (r.ambPrepare) prepared.set(r.ambPrepare.ch, r.ambPrepare);
    else if (r.ambStart) prepared.delete(r.ambStart.ch);
    else if (r.amb) prepared.delete(r.amb.ch);
    else if (r.ambStop !== undefined) prepared.delete(r.ambStop);
  }
  return prepared;
}

function stopSettledTransitionAudio(
  tr: ActiveTransition,
  remaining: readonly TransitionPhase[],
): void {
  const oneShotsToStop = new Set<number>();
  const loopsToStop = new Set<number>();
  for (const p of remaining) {
    if (p.waitAmbCh !== undefined) oneShotsToStop.add(p.waitAmbCh);
    for (const r of p.recs) {
      if (r.ambStop !== undefined) {
        oneShotsToStop.add(r.ambStop);
        loopsToStop.add(r.ambStop);
      }
      if (r.amb) {
        oneShotsToStop.add(r.amb.ch);
        if (!r.amb.loop) loopsToStop.add(r.amb.ch);
      }
      if (r.ambPrepare) {
        oneShotsToStop.add(r.ambPrepare.ch);
        loopsToStop.add(r.ambPrepare.ch);
      }
      if (r.ambStart) {
        oneShotsToStop.add(r.ambStart.ch);
      }
    }
  }
  // Stop every affected one-shot (both inherited from earlier lines and
  // started by earlier phases of this transition), invalidating any pending
  // packed `.vpk` resolution promises via `stopOneShotChannel`.
  for (const ch of oneShotsToStop) stopOneShotChannel(ch);
  for (const ch of loopsToStop) stopAmbChannel(ch);
  // Also cancel any intermediate one-shot started by this transition that
  // would otherwise linger after fast-forwarding past a multi-phase sequence.
  for (const ch of tr.startedOneShots) {
    if (remaining.length > 1) stopOneShotChannel(ch);
  }
  const voicesToStop = new Set<number>();
  for (const p of remaining) {
    if (p.waitVoiceCh !== undefined) voicesToStop.add(p.waitVoiceCh);
    for (const r of p.recs) {
      if (r.vs) voicesToStop.add(r.vs.ch);
      if (r.vx && !r.vx.loop) voicesToStop.add(r.vx.ch);
    }
  }
  for (const ch of voicesToStop) stopVoiceChannel(ch);
  for (const ch of tr.startedVoiceOneShots) {
    if (remaining.length > 1) stopVoiceChannel(ch);
  }
  const settledVxv = new Map<number, number>();
  const replacedLoopChs = new Set<number>();
  for (let idx = 0; idx < remaining.length; idx++) {
    for (const r of remaining[idx]!.recs) {
      if (r.vs) {
        settledVxv.delete(r.vs.ch);
      } else if (r.vx) {
        settledVxv.delete(r.vx.ch);
        if (r.vx.loop && idx > 0) replacedLoopChs.add(r.vx.ch);
        else replacedLoopChs.delete(r.vx.ch);
      } else if (r.vxv && !voicesToStop.has(r.vxv.ch) && !replacedLoopChs.has(r.vxv.ch)) {
        settledVxv.set(r.vxv.ch, r.vxv.vol);
      }
    }
  }
  for (const [ch, vol] of settledVxv) {
    setVoiceChannelGain(ch, vol, 0);
  }
}

function phasesPreserveExistingVoiceChannel(phases: readonly TransitionPhase[], ch: number): boolean {
  for (const p of phases) {
    for (const r of p.recs) {
      if (r.vx?.ch === ch) return false;
      if (r.vs?.ch === ch || r.vxv?.ch === ch) return true;
    }
    if (p.waitVoiceCh === ch && !p.startsWaitedVoice) return true;
  }
  return false;
}

function startActiveTransition(
  el: HTMLElement,
  h: ReaderHooks,
  fullRecs: BnrRec[],
  fromEv: number,
  phases: TransitionPhase[],
): void {
  cancelActiveTransition();
  if (!phasesPreserveExistingVoiceChannel(phases, 0)) cutVoice();
  const { save } = h;
  const pos = save.position;
  if (ambScript !== null && ambScript !== pos.script) {
    stopAllAmb();
    stopAllOneShots();
    stopAllExternalVoices();
  }
  ambScript = pos.script;
  const ranges = activeExecutedRanges(save);
  const legacyBgm = !fullRecs.some((r) => r.conf === "high" && r.bgm !== undefined);
  const firstHidePhaseIdx = phases.findIndex((p) => phaseNovelHideAction(p) === "hide");
  const tr: ActiveTransition = {
    script: pos.script,
    ev: pos.event,
    el,
    hooks: h,
    fullRecs,
    phases,
    phaseIndex: 0,
    timer: null,
    waitCleanup: null,
    startedOneShots: new Set(),
    startedVoiceOneShots: new Set(),
    prepared: fromEv >= 0 ? seedPreparedAmb(fullRecs, fromEv, ranges) : new Map(),
    hadInlineBgm: false,
    legacyBgm,
    legacyBgmApplied: false,
    firstHidePhaseIdx,
  };
  activeTransition = tr;
  const shell = el.querySelector(".reader") as HTMLElement;
  const plate = el.querySelector("#textplate") as HTMLElement;
  const box = el.querySelector("#textbox") as HTMLElement;
  const ch = el.querySelector("#choices") as HTMLElement;
  const hint = el.querySelector("#hint") as HTMLElement;
  const initialNovelAction = phaseNovelHideAction(phases[0]);
  shell.classList.toggle("text-hidden", textHidden);
  plate.classList.remove("prompt-only", "movie-host");
  box.classList.remove("prompt-only");
  if (!initialNovelAction && firstHidePhaseIdx < 0) {
    plate.classList.add("transition-hidden");
    box.innerHTML = "";
  }
  ch.innerHTML = "";
  hint.style.display = "";
  hint.classList.add("loading");
  hint.textContent = t("trWaitClickOrSkip");
  advanceHandler = () => settleActiveTransition(false);
  runTransitionPhase(tr);
}

function runTransitionPhase(tr: ActiveTransition): void {
  while (activeTransition === tr && tr.phaseIndex < tr.phases.length) {
    const idx = tr.phaseIndex++;
    const phase = tr.phases[idx]!;
    const { el, hooks } = tr;
    const { save } = hooks;
    const skippingNow = hooks.skip.active;
    const phaseUninterruptible = isPhaseUninterruptible(phase);
    const allVol = hooks.settings.allVol ?? 1;
    const seVol = effectiveChannelGain(allVol, hooks.settings.seVol ?? 0.765);
    const voiceVol = effectiveChannelGain(allVol, hooks.settings.voiceVol);
    const bgmVol = effectiveChannelGain(allVol, hooks.settings.bgmVol);
    seMixLevel = Math.max(0, Math.min(1, seVol));
    voiceMixLevel = Math.max(0, Math.min(1, voiceVol));
    const shell = el.querySelector(".reader") as HTMLElement;
    const stage = el.querySelector("#stage") as HTMLElement;
    const plate = el.querySelector("#textplate") as HTMLElement;
    const box = el.querySelector("#textbox") as HTMLElement;
    const hint = el.querySelector("#hint") as HTMLElement;
    const chName = chapterOfScript(tr.script);
    const recsUpTo = tr.fullRecs.slice(0, phase.cutoffIndex + 1);
    advanceHandler = () => settleActiveTransition(false);

    // The pre-call wait has no destination records to paint yet.
    if (phase.cutoffIndex < 0) {
      if (skippingNow) continue;
      delayTransitionPhase(tr, hint, phase.waitMs, false);
      return;
    }

    // M-D & M2: During NB/NBR (and any pre-NB wait/camera phases leading up to it),
    // preserve existing prose (hide) or populate destination prose (show) and clear
    // `.transition-hidden` so `.novel-hidden` fades real text over `--novel-fade-ms`.
    const novelAction = phaseNovelHideAction(phase);
    const destKey = `${tr.script}:${tr.ev}`;
    const keepBeforeFirstNb = tr.firstHidePhaseIdx >= 0 && idx < tr.firstHidePhaseIdx;
    if (novelAction === "hide" || keepBeforeFirstNb) {
      plate.classList.remove("transition-hidden");
    } else if (novelAction === "show") {
      const destEv = scenarioLookup?.(tr.script)?.events[tr.ev];
      if (destEv && (destEv.t === "say" || destEv.t === "narrate")) {
        const { full } = renderDialogueMarkup(save, destEv);
        box.innerHTML = full;
        resetBoxScroll(box);
        novelShowPrePopulatedKey = destKey;
      }
      plate.classList.remove("transition-hidden");
    } else if (novelShowPrePopulatedKey !== destKey) {
      plate.classList.add("transition-hidden");
      box.innerHTML = "";
    }

    // Apply this phase's chroma, effct, colour & camera incrementally.
    sceneVfxPlayback = applySceneVfxPhase(
      sceneVfxPlayback,
      tr.script,
      tr.ev,
      phase.recs,
      skippingNow && !phaseUninterruptible,
      knownLuts,
    );

    let imageReady = !phase.waitsForImage || (skippingNow && !phaseUninterruptible);
    let onImageReadyCallback: (() => void) | null = null;
    const markImageReady = () => {
      if (imageReady) return;
      imageReady = true;
      const cb = onImageReadyCallback;
      onImageReadyCallback = null;
      cb?.();
    };

    paintStage(
      stage,
      save,
      bgmVol,
      !!hooks.demo,
      !!hooks.settings.dev,
      false,
      sceneVfxPlayback ?? undefined,
      recsUpTo,
      phase.recs,
      false,
      phase.waitsForImage && !imageReady ? markImageReady : undefined,
    );
    const phaseNovelEnabled = paintPresentationPhase(shell, save, recsUpTo, phase.recs);

    // Legacy v1/v2 packs without inline `bgm` cues still apply `bgm.json`
    // immediately on phase 0 instead of delaying until the final render.
    if (tr.legacyBgm && !tr.legacyBgmApplied) {
      tr.legacyBgmApplied = true;
      paintBgm(save, bgmVol);
    }

    for (const r of phase.recs) {
      if (r.se?.length && !audioSuspended && !moviePlaying()) {
        for (const id of r.se) {
          const url = seUrl(id, chName);
          if (url) playSeUrl(url, seVol, id);
        }
      }
      if (r.vx && !audioSuspended && !moviePlaying()) {
        if (!r.vx.loop) tr.startedVoiceOneShots.add(r.vx.ch);
        playExternalVoiceCue(r.vx, skippingNow, chName);
      } else if (r.vs) {
        fadeStopVoiceChannel(r.vs.ch, r.vs.fadeMs ?? 0);
      } else if (r.vxv) {
        setVoiceChannelGain(r.vxv.ch, r.vxv.vol, r.vxv.fadeMs ?? 0);
      }
      if (r.ambPrepare) {
        tr.prepared.set(r.ambPrepare.ch, r.ambPrepare);
        stopAmbChannel(r.ambPrepare.ch);
        stopOneShotChannel(r.ambPrepare.ch);
      } else if (r.ambStart) {
        const cue = tr.prepared.get(r.ambStart.ch);
        tr.prepared.delete(r.ambStart.ch);
        if (cue && cue.loop === r.ambStart.loop) {
          const started: AmbCue = {
            ...cue,
            vol: r.ambStart.vol,
            ...(r.ambStart.fadeMs !== undefined ? { fadeMs: r.ambStart.fadeMs } : {}),
          };
          if (started.loop) startTransitionLoopCue(started, chName);
          else {
            stopAmbChannel(started.ch);
            const url = seUrl(started.se, chName);
            if (url) {
              tr.startedOneShots.add(started.ch);
              playChannelOneShot(started, url);
            } else {
              stopOneShotChannel(started.ch);
            }
          }
        }
      } else if (r.amb) {
        tr.prepared.delete(r.amb.ch);
        if (r.amb.loop) {
          startTransitionLoopCue(r.amb, chName);
        } else {
          stopAmbChannel(r.amb.ch);
          const url = seUrl(r.amb.se, chName);
          if (url) {
            tr.startedOneShots.add(r.amb.ch);
            playChannelOneShot(r.amb, url);
          } else {
            stopOneShotChannel(r.amb.ch);
          }
        }
      } else if (r.ambStop !== undefined) {
        tr.prepared.delete(r.ambStop);
        if (r.ambStopFadeMs !== undefined && r.ambStopFadeMs > 0) {
          fadeStopAmbChannel(r.ambStop, r.ambStopFadeMs);
        } else {
          stopAmbChannel(r.ambStop);
          stopOneShotChannel(r.ambStop);
        }
      } else if (r.ambVol) {
        const fadeMs = r.ambVol.fadeMs;
        if (!setOneShotChannelGain(r.ambVol.ch, r.ambVol.vol, fadeMs)) {
          const a = ambEls.get(r.ambVol.ch);
          if (a?.dataset.pendingGain !== undefined) {
            a.dataset.pendingGain = String(r.ambVol.vol / 255);
            a.dataset.pendingFadeMs = String(fadeMs ?? 0);
          } else if (a?.dataset.cur) {
            setAmbientGain(a, r.ambVol.vol / 255, fadeMs);
          }
        }
      }
      if (r.bgm) {
        tr.hadInlineBgm = true;
        applyInlineBgmCue(r.bgm, r.ev, save, bgmVol);
      }
    }

    // Under Skip, interruptible phases settle without sleeping; uninterruptible
    // waits (`arg2!=0`) still run to completion.
    if (skippingNow && !phaseUninterruptible) {
      if (phase.waitAmbCh !== undefined) stopOneShotChannel(phase.waitAmbCh);
      if (phase.waitVoiceCh !== undefined) {
        const vEl = voiceElementForChannel(phase.waitVoiceCh, false);
        if (vEl?.dataset.loop !== "1") stopVoiceChannel(phase.waitVoiceCh);
      }
      continue;
    }

    // Tick active nonblocking/paused camera motion immediately during timed waits (M14).
    if (!phase.waitsForCamera && (sceneCameraBusy(sceneVfxPlayback?.camera) || sceneVfxPlayback?.camera.paused)) {
      syncSceneCameraTimer(stage, false);
    }

    // Blocking scene colour command in this phase: tick at 60 Hz until done.
    if (phase.waitsForColour && sceneVfxPlayback?.colour.active) {
      hint.textContent = t("trWaitClickOrSkip");
      syncSceneColourTimer(stage, false, () => {
        if (activeTransition === tr) runTransitionPhase(tr);
      });
      return;
    }

    if (phase.waitsForCamera && (sceneCameraBusy(sceneVfxPlayback?.camera) || sceneVfxPlayback?.camera.paused)) {
      hint.textContent = t("trWaitClickOrSkip");
      syncSceneCameraTimer(stage, false, () => {
        if (activeTransition === tr) runTransitionPhase(tr);
      });
      return;
    }

    if (phase.waitVoiceCh !== undefined && voiceMixLevel > 0 && isVoiceChannelActive(phase.waitVoiceCh)) {
      hint.textContent = t("trWaitVoice");
      const waitVCh = phase.waitVoiceCh;
      let woken = false;
      const wake = () => {
        if (woken || activeTransition !== tr) return;
        woken = true;
        tr.waitCleanup?.();
        tr.waitCleanup = null;
        if (tr.timer !== null) {
          clearTimeout(tr.timer);
          tr.timer = null;
        }
        runTransitionPhase(tr);
      };
      const removeWaiter = addVoiceWaiter(waitVCh, wake);
      const vEl = voiceElementForChannel(waitVCh, false);
      const remainingMs = vEl && Number.isFinite(vEl.duration) && vEl.duration > 0
        ? Math.max(2000, Math.round((vEl.duration - (vEl.currentTime || 0)) * 1000) + 2500)
        : 65_000;
      const safetyTimer = window.setTimeout(wake, remainingMs);
      tr.timer = safetyTimer;
      tr.waitCleanup = () => {
        removeWaiter();
        clearTimeout(safetyTimer);
      };
      return;
    }

    if (phase.waitKey) {
      hint.textContent = t("trWaitKey");
      let advanced = false;
      const stepKey = () => {
        if (advanced || activeTransition !== tr) return;
        advanced = true;
        tr.waitCleanup?.();
        tr.waitCleanup = null;
        if (tr.timer !== null) {
          clearTimeout(tr.timer);
          tr.timer = null;
        }
        advanceHandler = () => settleActiveTransition(false);
        runTransitionPhase(tr);
      };
      advanceHandler = stepKey;
      let autoKeyTimer: number | null = null;
      const autoKeyDelay = hooks.settings.autoDelay > 0
        ? hooks.settings.autoDelay
        : currentDemoMode
          ? Math.max(SCENE_FRAME_MS, Math.round((Math.max(0, currentDemoTicks) * 1000) / 60))
          : 0;
      if (autoKeyDelay > 0) {
        autoKeyTimer = window.setTimeout(stepKey, autoKeyDelay);
        tr.timer = autoKeyTimer;
      }
      tr.waitCleanup = () => {
        advanced = true;
        if (autoKeyTimer !== null) clearTimeout(autoKeyTimer);
      };
      return;
    }

    if (phase.waitAmbCh !== undefined && seMixLevel > 0 && isAmbChannelActive(phase.waitAmbCh)) {
      hint.textContent = t("trWaitAudio");
      const waitCh = phase.waitAmbCh;
      let woken = false;
      const wake = () => {
        if (woken || activeTransition !== tr) return;
        woken = true;
        tr.waitCleanup?.();
        tr.waitCleanup = null;
        if (tr.timer !== null) {
          clearTimeout(tr.timer);
          tr.timer = null;
        }
        runTransitionPhase(tr);
      };
      const removeWaiter = addAmbWaiter(waitCh, wake);
      // Safety ceiling so a dropped media `ended` event can never hang playback.
      const a = oneShotEls.get(waitCh);
      const remainingMs = a && Number.isFinite(a.duration) && a.duration > 0
        ? Math.max(2000, Math.round((a.duration - (a.currentTime || 0)) * 1000) + 2500)
        : 65_000;
      const safetyTimer = window.setTimeout(wake, remainingMs);
      tr.timer = safetyTimer;
      tr.waitCleanup = () => {
        removeWaiter();
        clearTimeout(safetyTimer);
      };
      return;
    }

    const effectiveWaitMs = phase.novelHideOnly && !phaseNovelEnabled ? 0 : phase.waitMs;
    const waitReadKey = `${tr.script}:${phase.waitReadableEvent ?? tr.ev}`;
    const readableClickLocked =
      !!phase.waitReadable && hooks.router.replay === 0 && !loadRead().has(waitReadKey);
    const startPhaseDelay = () => {
      if (activeTransition !== tr) return;
      if (effectiveWaitMs > 0) {
        delayTransitionPhase(tr, hint, effectiveWaitMs, readableClickLocked);
      } else {
        runTransitionPhase(tr);
      }
    };

    if (!imageReady) {
      hint.textContent = t("loadingNext");
      let readyFired = false;
      const onReady = () => {
        if (readyFired || activeTransition !== tr) return;
        readyFired = true;
        tr.waitCleanup?.();
        tr.waitCleanup = null;
        if (tr.timer !== null) {
          clearTimeout(tr.timer);
          tr.timer = null;
        }
        startPhaseDelay();
      };
      onImageReadyCallback = onReady;
      const loadSafety = window.setTimeout(onReady, 12_000);
      tr.timer = loadSafety;
      tr.waitCleanup = () => {
        onImageReadyCallback = null;
        clearTimeout(loadSafety);
      };
      return;
    }

    if (effectiveWaitMs > 0) {
      startPhaseDelay();
      return;
    }
  }

  if (activeTransition === tr) {
    activeTransition = null;
    transitionCursor = { script: tr.script, ev: tr.ev };
    transitionCompletedFor = { script: tr.script, ev: tr.ev };
    ambCursor = { script: tr.script, ev: tr.ev };
    seCursor = { script: tr.script, ev: tr.ev };
    vxCursor = { script: tr.script, ev: tr.ev };
    presentationCursor = { script: tr.script, ev: tr.ev };
    if (tr.hadInlineBgm) bgmCursor = { script: tr.script, ev: tr.ev };
    if (readerLive) renderReader(tr.el, tr.hooks);
  }
}

function delayTransitionPhase(
  tr: ActiveTransition, hint: HTMLElement, waitMs: number, readableClickLocked: boolean,
): void {
  advanceHandler = readableClickLocked ? null : () => settleActiveTransition(false);
  hint.textContent = readableClickLocked
    ? t("trWaitCtrlSkip")
    : t("trWaitClickOrSkip");
  tr.timer = window.setTimeout(() => {
    tr.timer = null;
    if (activeTransition === tr) runTransitionPhase(tr);
  }, waitMs);
}

function settleRemainingSceneVfx(tr: ActiveTransition): void {
  if (sceneVfxPlayback) {
    if (sceneVfxPlayback.colour.active) {
      sceneVfxPlayback = {
        ...sceneVfxPlayback,
        colour: settleSceneColour(sceneVfxPlayback.colour),
      };
    }
    if (sceneCameraBusy(sceneVfxPlayback.camera) || sceneVfxPlayback.camera.paused) {
      sceneVfxPlayback = {
        ...sceneVfxPlayback,
        camera: settleSceneCamera(sceneVfxPlayback.camera),
      };
    }
  }
  for (const p of tr.phases.slice(tr.phaseIndex)) {
    sceneVfxPlayback = applySceneVfxPhase(
      sceneVfxPlayback,
      tr.script,
      tr.ev,
      p.recs,
      true,
      knownLuts,
    );
  }
}

function settleActiveTransition(fromSkip = false): void {
  if (!activeTransition) return;
  const tr = activeTransition;
  // When triggered by Skip, honor any upcoming uninterruptible Wait/WaitSE by
  // fast-forwarding only up to the uninterruptible phase instead of dropping it.
  if (fromSkip && hasUninterruptiblePhase(tr.phases, Math.max(0, tr.phaseIndex - 1))) {
    const curPhase = tr.phases[Math.max(0, tr.phaseIndex - 1)];
    if (curPhase && isPhaseUninterruptible(curPhase)) return;
    if (tr.timer !== null) {
      clearTimeout(tr.timer);
      tr.timer = null;
    }
    tr.waitCleanup?.();
    tr.waitCleanup = null;
    if (curPhase?.waitAmbCh !== undefined) stopOneShotChannel(curPhase.waitAmbCh);
    if (curPhase?.waitVoiceCh !== undefined) stopVoiceChannel(curPhase.waitVoiceCh);
    runTransitionPhase(tr);
    return;
  }
  const remaining = tr.phases.slice(Math.max(0, tr.phaseIndex - 1));
  cancelActiveTransition();
  cancelAllLayerEffects();
  stopSceneCameraTimer();
  stopSettledTransitionAudio(tr, remaining);
  if (fromSkip) stopAllNonLoopVoiceChannels();
  settleRemainingSceneVfx(tr);
  settledBakResetPending = settledBakResetPending || hasRemainingBakWeatherReset(tr.phases.slice(tr.phaseIndex));
  transitionCursor = { script: tr.script, ev: tr.ev };
  transitionCompletedFor = { script: tr.script, ev: tr.ev };
  ambCursor = { script: tr.script, ev: tr.ev };
  seCursor = { script: tr.script, ev: tr.ev };
  vxCursor = { script: tr.script, ev: tr.ev };
  presentationCursor = { script: tr.script, ev: tr.ev };
  stageSeekPending = true;
  if (readerLive) renderReader(tr.el, tr.hooks);
}

/** Latest .AMP color-grade filter at/before position.
 * Exact engine LUTs via SVG feComponentTransfer when available
 * (data/luts.json), else the CSS approximation table. */
function stageFilter(save: SaveData): string {
  const evs = indexedEventsBefore(save);
  for (let i = evs.length - 1; i >= 0; i--) {
    const e = evs[i]!.e;
    if (e.t === "filter") {
      const stem = e.file.replace(/\.[^.]+$/, "").toLowerCase();
      if (lutAvailable(stem)) return `url(#wa2lut-${stem})`;
      return FILTER_CSS[stem] ?? "";
    }
  }
  return "";
}

const knownLuts = new Set<string>();
let lutDefsInstalled = false;

export function setLuts(luts: Record<string, unknown>): void {
  for (const k of Object.keys(luts ?? {})) knownLuts.add(k.toLowerCase());
}

function lutAvailable(stem: string): boolean {
  return knownLuts.has(stem);
}

/** Inject hidden SVG defs with one feComponentTransfer filter per LUT. */
export function installLutFilters(luts: Record<string, { r: number[]; g: number[]; b: number[] }>): void {
  if (lutDefsInstalled) return;
  lutDefsInstalled = true;
  setLuts(luts);
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("width", "0");
  svg.setAttribute("height", "0");
  svg.style.position = "absolute";
  const defs = document.createElementNS(NS, "defs");
  const table = (ch: number[]) => ch.map((v) => (v / 255).toFixed(4)).join(" ");
  for (const [name, lut] of Object.entries(luts)) {
    const f = document.createElementNS(NS, "filter");
    f.setAttribute("id", `wa2lut-${name.toLowerCase()}`);
    f.setAttribute("color-interpolation-filters", "sRGB");
    const t = document.createElementNS(NS, "feComponentTransfer");
    for (const [tag, ch] of [["feFuncR", lut.r], ["feFuncG", lut.g], ["feFuncB", lut.b]] as const) {
      const fn = document.createElementNS(NS, tag);
      fn.setAttribute("type", "table");
      fn.setAttribute("tableValues", table(ch));
      t.appendChild(fn);
    }
    f.appendChild(t);
    defs.appendChild(f);
  }
  svg.appendChild(defs);
  document.body.appendChild(svg);
}

/** Pure voice resolver (DOM-free; test-pinned). The voicemap decides
 * when present: a string is an exact archive key (voicemap v2), a number
 * is a legacy bnr NNN (played via the script_token path); null = unvoiced
 * step. Comma-tok is only a fallback for scripts with no map. */
export type VoiceRef = string | number;
export function resolveVoiceRef(
  mapped: VoiceRef | null | undefined,
  tok: number | undefined,
): VoiceRef | null {
  if (mapped !== undefined) return mapped;
  return tok ?? null;
}

type VoiceLookup = (
  script: string,
  ev: number,
) => VoiceRef | null | undefined;
let voiceLookup: VoiceLookup | null = null;
export function setVoiceLookup(fn: VoiceLookup | null): void {
  voiceLookup = fn;
}

/** Engine character slot and line volume scale for a voiced event (`voicemap.{chars,vols}`). */
type VoiceChrLookup = (script: string, ev: number) => number | undefined;
let voiceChrLookup: VoiceChrLookup | null = null;
export function setVoiceChrLookup(fn: VoiceChrLookup | null): void {
  voiceChrLookup = fn;
}

type VoiceVolLookup = (script: string, ev: number) => number | undefined;
let voiceVolLookup: VoiceVolLookup | null = null;
export function setVoiceVolLookup(fn: VoiceVolLookup | null): void {
  voiceVolLookup = fn;
}

/** Display-name overrides (data/speakers.json, built from the MAO
 * manuscript's speakerEn): JP speaker labels map to EN names by
 * script-scoped name votes. DOM-free. */
type SpeakerLookup = (script: string, ev: number) => string | undefined;
let speakerLookup: SpeakerLookup | null = null;
export function setSpeakerLookup(fn: SpeakerLookup | null): void {
  speakerLookup = fn;
}

function displaySpeaker(save: SaveData, ev: ScenarioEvent): string {
  if (ev.t !== "say" || !ev.speaker) return "";
  return speakerLookup?.(save.position.script, save.position.event) ??
    ev.speaker;
}

/** Engine-faithful standing sprites: (4,154)/(4,155) shows + (4,156)/(4,157)
 * hides decoded by tools/decode_bnr.py. Slot records are keyed by character
 * id (exe 0x402220 scans the 8 slot records by id): a show of the same char
 * replaces its pose/position; dedicated hide ops clear that id. The raw
 * 4000 value in 1008_030 is not a hide sentinel.
 * Current cue mapping treats (4,146)/(4,148) as wipes and (4,147) as keep.
 * WA2.exe gates clear-all through 0x437db0(); see PARSING.md SPR-4. Recs carry
 * sprClear and are applied in
 * statement order so same-event
 * re-shows after the wipe survive. Draw order = show order (Map insertion
 * order), matching the engine's slot-allocation draw order.
 * Hypothesis-confidence recs are ignored. DOM-free; test-pinned. */
export function resolveSprites(
  recs: BnrData["recs"][string] | null | undefined,
  event: number,
  executedRanges?: readonly [number, number][],
): { id: number; stem: string; pos: number | null; style?: { layer: number; alpha: number }; transition?: { effect: number; durationMs: number } }[] {
  return resolveSpriteFrame(recs, event, executedRanges).sprites;
}

/** Timed retirements are returned only on their cue event. A seek into a
 * later event reconstructs the settled stage instead of replaying a fade. */
export function resolveSpriteFrame(
  recs: BnrData["recs"][string] | null | undefined,
  event: number,
  executedRanges?: readonly [number, number][],
  version = 1,
  retireRecs?: ReadonlySet<BnrRec>,
): {
  sprites: { id: number; stem: string; pos: number | null; style?: { layer: number; alpha: number }; transition?: { effect: number; durationMs: number } }[];
  retiring: { id: number; stem: string; pos: number | null; style?: { layer: number; alpha: number }; transition: { effect: number; durationMs: number } }[];
} {
  type Sprite = { stem: string; pos: number | null; style?: { layer: number; alpha: number }; transition?: { effect: number; durationMs: number } };
  const active = new Map<number, Sprite>();
  const retiring: { id: number; stem: string; pos: number | null; style?: { layer: number; alpha: number }; transition: { effect: number; durationMs: number } }[] = [];
  // Event numbers are non-decreasing in statement order (engine invariant,
  // enforced by decode_bnr's stream clamp); stable-sort guards against any
  // out-of-order input so a late-listed sprClear can't wipe every scene.
  const ordered = [...(recs ?? [])].sort((a, b) => a.ev - b.ev);
  for (const r of ordered) {
    if (r.conf !== "high" || r.ev > event) continue;
    if (!cueInExecutedRanges(executedRanges, r.ev, event)) continue;
    const mayRetire = retireRecs !== undefined ? retireRecs.has(r) : r.ev === event;
    if (r.sprClear) {
      const durationMs = imageFadeMs(r, version) ?? 0;
      if (mayRetire && durationMs > 0) {
        for (const [id, sprite] of active) retiring.push({ ...sprite, id,
          transition: { effect: 0, durationMs } });
      }
      active.clear();
    }
    if (r.spr) active.set(r.spr.id, { stem: r.spr.stem, pos: r.spr.pos ?? null,
      ...(r.sprStyle ? { style: r.sprStyle } : {}),
      ...(r.sprTransition ? { transition: r.sprTransition } : {}) });
    else if (r.sprHide !== undefined) {
      const sprite = active.get(r.sprHide);
      if (sprite && mayRetire && r.sprHideTransition?.durationMs) {
        retiring.push({ ...sprite, id: r.sprHide, transition: r.sprHideTransition });
      }
      active.delete(r.sprHide);
    }
  }
  const byLayer = (a: Sprite, b: Sprite): number =>
    (a.style?.layer ?? 0) - (b.style?.layer ?? 0);
  // Never emit a retirement for a sprite that was reintroduced in the same phase.
  const finalRetiring = retiring.filter((r) => !active.has(r.id));
  return {
    sprites: [...active.entries()].map(([id, s]) => ({ id, ...s })).sort(byLayer),
    retiring: finalRetiring.sort(byLayer),
  };
}

/** Sprite screen-x table (exe 0x4be0bc): px offsets from centre on the
 * 1280-wide stage, indexed by the statement's position arg (0..10). */
export const SPRITE_POS_X = [-288, 0, 288, -384, 384, -480, 480, -480, -160, 160, 480];

/** Pure position resolver (DOM-free; test-pinned): stage-% left coordinate
 * for a sprite position index, null -> centred. */
export function spriteLeftPct(pos: number | null): number {
  if (pos === null || pos < 0 || pos >= SPRITE_POS_X.length) return 50;
  return ((640 + SPRITE_POS_X[pos]) / 1280) * 100;
}

/** Paint standing sprites below the grp overlay, reconciled per character
 * id so advance/rollback never flickers. Position: engine x-table; sprites
 * are exactly stage-height and bottom-anchored (720px art on 720px stage). */
function resetStageSprites(stage: HTMLElement): void {
  delete stage.dataset.spriteScript;
  delete stage.dataset.spriteEvent;
  stage.querySelectorAll(":scope > img:is(.stage-spr, .stage-spr-outgoing)").forEach(img => img.remove());
}

function paintSprites(
  stage: HTMLElement,
  save: SaveData,
  seeking: boolean,
  recsOverride?: BnrRec[] | null,
  retireRecs?: ReadonlySet<BnrRec>,
  inTransitionPhase = false,
): void {
  if (seeking) resetStageSprites(stage);
  const frame = resolveSpriteFrame(
    recsOverride !== undefined ? recsOverride : bnrLookup?.(save.position.script),
    save.position.event,
    activeExecutedRanges(save),
    bnrVersion,
    retireRecs,
  );
  const active = frame.sprites;
  const chapter = chapterOfScript(save.position.script);
  const previousEvent = Number(stage.dataset.spriteEvent);
  const sameScript = stage.dataset.spriteScript === save.position.script;
  const canAnimate = (inTransitionPhase || (stage.dataset.spriteScript === save.position.script &&
    Number.isFinite(previousEvent) && save.position.event >= previousEvent &&
    save.position.event - previousEvent <= 1)) && !curHooks?.skip.active;
  const discontinuity = stage.dataset.spriteScript !== undefined &&
    (!sameScript || save.position.event < previousEvent ||
      save.position.event - previousEvent > 1 || !!curHooks?.skip.active);
  if (discontinuity) {
    stage.querySelectorAll(":scope > img.stage-spr-outgoing").forEach((el) => el.remove());
  }
  const seen = new Set<number>();
  const fadeOut = (img: HTMLImageElement, effect: number, durationMs: number): void => {
    // WA2's common corpus mode is 0. Other effect values carry timed state,
    // but their native spatial behavior has not been recovered yet.
    if (effect !== 0 || !canAnimate || durationMs <= 0) return;
    const outgoing = img.cloneNode(false) as HTMLImageElement;
    outgoing.className = "stage-spr-outgoing";
    outgoing.removeAttribute("data-id");
    outgoing.setAttribute("aria-hidden", "true");
    outgoing.style.opacity = window.getComputedStyle(img).opacity;
    outgoing.style.transition = `opacity ${durationMs}ms ease`;
    stage.appendChild(outgoing);
    // Commit the starting opacity before the next animation frame.
    outgoing.getBoundingClientRect();
    requestAnimationFrame(() => { outgoing.style.opacity = "0"; });
    window.setTimeout(() => outgoing.remove(), durationMs + 50);
  };
  for (const sprite of frame.retiring) {
    const img = stage.querySelector(
      `:scope > img.stage-spr[data-id="${sprite.id}"]`,
    ) as HTMLImageElement | null;
    if (img) {
      fadeOut(img, sprite.transition.effect, sprite.transition.durationMs);
      img.remove();
    }
  }
  active.forEach((s, i) => {
    const url = imageUrl(`${s.stem}.tga`, chapter);
    let img = stage.querySelector(
      `:scope > img.stage-spr[data-id="${s.id}"]`,
    ) as HTMLImageElement | null;
    if (!url) {
      img?.remove();
      return;
    }
    let fresh = !img;
    if (img && img.getAttribute("src") !== url &&
        s.transition?.effect === 0 && s.transition.durationMs > 0 && canAnimate) {
      fadeOut(img, s.transition.effect, s.transition.durationMs);
      img.remove();
      img = null;
      fresh = true;
    }
    if (!img) {
      img = document.createElement("img");
      img.className = "stage-spr";
      img.alt = "";
      img.dataset.id = String(s.id);
      const ov = stage.querySelector(":scope > img.stage-ov");
      if (ov) stage.insertBefore(img, ov);
      else stage.appendChild(img);
    }
    if (img.getAttribute("src") !== url) img.setAttribute("src", url);
    if (s.transition?.effect === 0 && s.transition.durationMs > 0) {
      img.style.transition = canAnimate
        ? `opacity ${s.transition.durationMs}ms ease`
        : "none";
    } else if (s.style || s.transition || !canAnimate) {
      img.style.transition = "none";
    } else {
      img.style.transition = "";
    }
    img.style.left = `${spriteLeftPct(s.pos)}%`;
    img.style.zIndex = String(stageWorldZ(2 + (s.style?.layer ?? 0), 64 + i));
    img.dataset.spriteStyled = s.style ? "1" : "0";
    if (fresh && !s.style && !s.transition && canAnimate) {
      // Fade/rise in like the engine's sprite entrance.
      img.style.opacity = "0";
      img.style.translate = "0 2%";
      requestAnimationFrame(() => {
        if (img!.dataset.spriteStyled === "0") img!.style.opacity = "";
        img!.style.translate = "";
      });
    }
    const targetOpacity = s.style ? String(s.style.alpha / 255) : "";
    if (fresh && s.transition?.effect === 0 && s.transition.durationMs > 0 && canAnimate) {
      img.style.opacity = "0";
      requestAnimationFrame(() => {
        img!.style.opacity = targetOpacity;
        img!.style.translate = "";
      });
    } else img.style.opacity = targetOpacity;
    seen.add(s.id);
  });
  stage.querySelectorAll(":scope > img.stage-spr").forEach((el) => {
    const id = Number((el as HTMLElement).dataset.id);
    if (!seen.has(id)) el.remove();
  });
  stage.dataset.spriteScript = save.position.script;
  stage.dataset.spriteEvent = String(save.position.event);
}

let voicePlaySeq = 0;
let bgmCursor: { script: string; ev: number } | null = null;

/** ---- Global audio coordination ---------------------------------------- */
// Movies leave BGM running and stop the main voice and effect channels.
// Returning to the title must silence everything, and
// returning to the reader must restore exactly what the save says belongs
// on stage (never "whatever was playing before the menus").

let audioSuspended = false;

function ambElsPlaying(): HTMLAudioElement[] {
  return [...ambEls.values()];
}

/** Apply a new BGM gain to the active track, preserving any per-cue
 * `(4,161)` volume ducking stored in `data-vol`. */
export function applyBgmVolume(vol: number): void {
  const level = Math.max(0, Math.min(1, vol));
  bgmMixLevel = level;
  const bgm = document.getElementById("bgm") as HTMLAudioElement | null;
  if (!bgm) return;
  for (const audio of bgmOutgoing ? [bgm, bgmOutgoing] : [bgm]) {
    const base = Number(audio.dataset.vol ?? 1);
    audio.volume = Math.max(0, Math.min(1, (Number.isFinite(base) ? base : 1) * level));
  }
}

/** Apply a new sound-effect gain to everything already playing. Each
 * element stores its cue's base gain in data-vol, so moving the SE slider
 * scales the current mix without losing per-cue volume. */
export function applySeVolume(vol: number): void {
  const level = Math.max(0, Math.min(1, vol));
  seMixLevel = level;
  const se = document.getElementById("se") as HTMLAudioElement | null;
  if (se) se.volume = level;
  for (const a of extraSe) a.volume = level;
  for (const a of [...ambEls.values(), ...oneShotEls.values()]) {
    const base = Number(a.dataset.vol ?? 1);
    a.volume = Math.max(0, Math.min(1, (Number.isFinite(base) ? base : 1) * level));
  }
}

/** Apply an updated master*voice gain to active main and external voice channels. */
export function applyVoiceVolume(vol: number): void {
  const level = clamp01(vol);
  voiceMixLevel = level;
  const main = voiceElementForChannel(0, false);
  if (main) {
    const base = Number(main.dataset.vol ?? 1);
    main.volume = clamp01((Number.isFinite(base) ? base : 1) * level);
  }
  for (const a of extVoiceEls.values()) {
    const base = Number(a.dataset.vol ?? 1);
    a.volume = clamp01((Number.isFinite(base) ? base : 1) * level);
  }
}

/** Pause every music/voice/ambience element, remembering which were live. */
export function suspendAudio(): void {
  audioSuspended = true;
  const bgm = document.getElementById("bgm") as HTMLAudioElement | null;
  if (bgm && !bgm.paused) bgm.dataset.wasPlaying = "1";
  bgm?.pause();
  if (bgmOutgoing && !bgmOutgoing.paused) bgmOutgoing.dataset.wasPlaying = "1";
  bgmOutgoing?.pause();
  const ch0OwnedLoop = extVoiceOwned.has(0) && voiceElementForChannel(0, false)?.dataset.loop === "1";
  if (!ch0OwnedLoop) cutVoice();
  stopAllNonLoopVoiceChannels();
  for (let ch = 0; ch <= 3; ch++) {
    if (ch === 0 && !ch0OwnedLoop) continue;
    const a = voiceElementForChannel(ch, false);
    if (a && a.dataset.loop === "1" && !a.paused) {
      a.dataset.wasPlaying = "1";
      a.pause();
    }
  }
  stopAllOneShots();
  stopOrdinarySe();
  for (const a of ambElsPlaying()) {
    if (!a.paused) a.dataset.wasPlaying = "1";
    a.pause();
  }
}

/** Discard the detached scene mix before returning to Extras. */
export function stopSceneAudio(): void {
  suspendAudio();
  resetAudioCursors();
  const bgm = document.getElementById("bgm") as HTMLAudioElement | null;
  if (bgm) releaseBgmAudio(bgm);
}

/** Resume what suspendAudio() paused (BGM re-syncs via paintBgm anyway). */
export function resumeAudio(): void {
  audioSuspended = false;
  const bgm = document.getElementById("bgm") as HTMLAudioElement | null;
  if (bgm?.dataset.wasPlaying) {
    delete bgm.dataset.wasPlaying;
    if (bgm.src) bgm.play().catch(() => undefined);
  }
  if (bgmOutgoing?.dataset.wasPlaying) {
    delete bgmOutgoing.dataset.wasPlaying;
    if (bgmOutgoing.src) bgmOutgoing.play().catch(() => undefined);
  }
  for (const a of ambElsPlaying()) {
    if (a.dataset.wasPlaying) {
      delete a.dataset.wasPlaying;
      if (a.src) a.play().catch(() => undefined);
    }
  }
  for (let ch = 0; ch <= 3; ch++) {
    if (ch === 0 && !extVoiceOwned.has(0)) continue;
    const a = voiceElementForChannel(ch, false);
    if (a?.dataset.wasPlaying) {
      delete a.dataset.wasPlaying;
      if (a.src) a.play().catch(() => undefined);
    }
  }
}

export function audioIsSuspended(): boolean {
  return audioSuspended;
}

/** Native SetMovie stops the main voice and all effect channels; BGM stays live. */
function duckForMovie(enter: boolean, _advancing = false): void {
  if (!enter) return;
  cutVoice();
  stopAllExternalVoices();
  stopAllOneShots();
  stopAllAmb();
  stopOrdinarySe();
}

/** Play the voice clip for a displayed line, if the archive has it. */
function playVoice(save: SaveData, ev: ScenarioEvent, vol: number): void {
  voiceMixLevel = clamp01(vol);
  const audio = document.getElementById("voice") as HTMLAudioElement | null;
  if (!audio) return;
  if (moviePlaying()) {
    cutVoice();
    return;
  }
  if (eroSuppressed(save.position.script, save.position.event)) return;
  const url = voiceUrlFor(save.position.script, save.position.event, ev);
  const cues = voiceCaptionCues(
    currentCaptions,
    voiceKeyFor(save.position.script, save.position.event, ev),
  );
  if (url) {
    if (audio.dataset.cur !== url) {
      const rawLineVol = voiceVolLookup?.(save.position.script, save.position.event);
      const lineGain = rawLineVol !== undefined && Number.isFinite(rawLineVol)
        ? clamp01(rawLineVol / 256)
        : 1;
      setAudioGain(audio, lineGain, () => voiceMixLevel);
      const seq = ++voicePlaySeq;
      const chSeq = nextAudioSequence(extVoiceSeq, 0);
      extVoiceActive.set(0, chSeq);
      extVoiceOwned.delete(0);
      voiceStopping.delete(0);
      audio.dataset.cur = url;
      audio.loop = false;
      delete audio.dataset.loop;
      const onFinish = () => {
        if (extVoiceActive.get(0) === chSeq) {
          extVoiceActive.delete(0);
          voiceStopping.delete(0);
          notifyVoiceWaiters(0);
        }
      };
      audio.onended = onFinish;
      audio.onerror = onFinish;
      const bindCaption = () => {
        if (cues) showCaption(audio, cues);
        else clearCaptionForAudio(audio);
      };
      const startClip = (src: string) => {
        audio.src = src;
        bindCaption();
        audio.play().catch((err) => {
          // Release VW(0) waiter on playback rejection (incl. autoplay block)
          // while keeping blockedVoice available for a gesture retry (NM1).
          onFinish();
          rememberBlockedVoice(err, url, seq, chSeq, save, onFinish);
        });
      };
      if (!url.includes("#")) {
        startClip(url);
      } else {
        audio.pause();
        audio.removeAttribute("src");
        clearCaptionForAudio(audio);
        void resolveAudioUrl(url).then((resolved) => {
          if (seq !== voicePlaySeq || !audioSequenceIsCurrent(extVoiceSeq, 0, chSeq) || !resolved || audio.dataset.cur !== url) {
            if (!resolved && audioSequenceIsCurrent(extVoiceSeq, 0, chSeq)) onFinish();
            return;
          }
          startClip(resolved);
        });
      }
    }
  }
}

// Autoplay policy: a cold boot/deep-link render is not a user gesture, so
// the first play() can be rejected. Remember the clip and retry on the next
// click/keypress instead of leaving that line permanently silent. Only a
// NotAllowedError is recoverable; a decode/unsupported error must not wedge
// advancement by consuming every click.
let blockedVoice: { url: string; seq: number; chSeq: number; script: string; event: number; onFinish: () => void } | null = null;

function isAutoplayBlock(err: unknown): boolean {
  return !!err && (err as { name?: string }).name === "NotAllowedError";
}

function rememberBlockedVoice(
  err: unknown, url: string, seq: number, chSeq: number, save: SaveData, onFinish: () => void,
): void {
  if (!isAutoplayBlock(err)) return;
  blockedVoice = {
    url,
    seq,
    chSeq,
    script: save.position.script,
    event: save.position.event,
    onFinish,
  };
}

function retryBlockedVoice(): boolean {
  const pending = blockedVoice;
  if (!pending) return false;
  if (!curHooks || !positionIs(curHooks.save, pending.script, pending.event)) {
    blockedVoice = null;
    return false;
  }
  const audio = document.getElementById("voice") as HTMLAudioElement | null;
  if (!audio || audio.dataset.cur !== pending.url || pending.seq !== voicePlaySeq) {
    blockedVoice = null;
    return false;
  }
  blockedVoice = null;
  if (audioSequenceIsCurrent(extVoiceSeq, 0, pending.chSeq) && !audio.ended) {
    extVoiceActive.set(0, pending.chSeq);
  }
  audio.play().catch((err) => {
    pending.onFinish();
    // Still blocked: let the next click try again instead of losing it.
    if (isAutoplayBlock(err) && audio.dataset.cur === pending.url &&
      pending.seq === voicePlaySeq) {
      blockedVoice = pending;
    }
  });
  return true;
}

/** Stop active/pending channel-0 line voice cleanly (incl. VW(0) waiters). */
export function stopLineVoice(): void {
  cutVoice();
}

function cutVoice(): void {
  stopVoiceChannel(0);
}

function escapeAttr(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
