import { loadManifest, movieUrl, subtitleUrl, voiceUrl, voiceUrlByKey } from "./engine/assets";
import { Router, chapterOfScript } from "./engine/router";
import {
  clampFont,
  clampWindowOpacity,
  DEFAULT_WINDOW_OPACITY,
  effectiveChannelGain,
  formatBytes,
  getBrowserStorage,
  newSave,
  readAutosave,
  readProfile,
  readQuicksave,
  readStoredSettings,
  readStoredUiLang,
  sanitizeUiLang,
  setSaveNamespace,
  writeAutosave,
  writeProfile,
  writeQuicksave,
  writeStoredSettings,
  type RestoreBackupResult,
} from "./engine/save";
import {
  applyServiceWorkerUpdate,
  cacheStoryDataForOffline,
  canInstall,
  clearOfflineDataCache,
  collectStoryDataUrls,
  getOfflineCacheStats,
  initInstallPrompt,
  isIosSafari,
  isStandalone,
  promptInstall,
  registerServiceWorker,
  releaseWakeLock,
  type OfflineCacheProgress,
} from "./engine/pwa";
import type { FullBackupData, SaveData, SysProfile, UiLang } from "./engine/types";
import { detectBrowserUiLang, setUiLang, t, UI_LANGS, type UiKey } from "./ui/i18n";
import {
  activeTranslationId,
  loadGameData,
  loadNativePos,
  loadTranslationScenario,
  loadTranslations,
  overlayTranslationId,
  resolvePackBase,
  shouldAskTranslation,
  type GameData,
  type TranslationInfo,
} from "./ui/data";
import { renderFlowchart, sceneLabel } from "./ui/flowchart";
import { playPreviewAudio, previewPlayingUrl, renderExtras, stopPreviewAudio, type MovieSlot } from "./ui/gallery";
import { renderGuide, type GuideData } from "./ui/guide";
import { specialEntries, specialEntrySeen, specialProgress, type SpecialEntry } from "./ui/special";
import { isSpoilerBlurred, revealSpoiler, spoilerVisible } from "./ui/spoiler";
import { newWheelState, normalizeWheelDelta, wheelDirectionGesture } from "./engine/wheel";
import { applyBgmVolume, applySeVolume, applyVoiceVolume, armWheelCooldown, cancelTouchGesture, ingestReadKeys, installLutFilters, pauseReader, pushLog, renderReader, replaceReadKeys, resetAudioCursors, resetPaintState, resetSkip, resolveReaderKey, resumeAudio, setBgmLookup, setBnrLookup, setReaderLive, setScenarioLookup, setSpeakerLookup, setSkipping, setTextHidden, setVoiceChrLookup, setVoiceLookup, setVoiceVolLookup, skipLatches, stopLineVoice, stopSceneAudio, suspendAudio, toggleText } from "./ui/reader";
import { closeOverlayMovie, hasOverlayMovie, openOverlayMovie, setMovieVolume, stopMovie } from "./ui/movie";
import { applyProfileToRun, exportFullBackupAction, handleJsonImportFile, renderSaves, type BackupRestoredInfo } from "./ui/saves";
import { installInterfaceArt } from "./ui/skin";
import "./style.css";

type Screen = "title" | "read" | "flow" | "guide" | "special" | "extras" | "saves" | "log" | "settings";

interface Settings {
  spoiler: boolean;
  fontSize: number;
  windowOpacity?: number;
  textSpeed: number; // chars/sec, 0 = instant
  autoDelay: number; // ms, 0 = off
  voiceVol: number; // 0..1
  seVol: number; // 0..1; engine default se_vol = 195/255
  bgmVol: number; // 0..1
  allVol: number; // 0..1; engine default all_vol = 195/255
  movieQuality: 0 | 1 | 2;
  /** Original `ero_voice`: play non-heroine voices during EroMode scenes. */
  eroVoice: boolean;
  skipRead: boolean; // true: Ctrl skips only already-read lines
  dev: boolean; // dev mode: scene-jump buttons in the flowchart
  unlockAllChoices: boolean; // bypass choice flag locks (e.g. Chiaki True)
  /** Flowchart: unreached scene cards show a black plate instead of a
   * blurred still (default on = no visual spoilers at all). */
  hideUnrevealed: boolean;
  /** Active alternative translation id ("" = pack default). Persisted;
   * changing it reloads the page so the alternate script set loads. */
  translation: string;
  /** Interface / UI language (`wa2web.uiLang`, default "en"). */
  uiLang: UiLang;
}

const initialSettings = readStoredSettings(getBrowserStorage());
// `wa2web.uiLang` is written by every settings save, so its absence means the
// player has never chosen a language: seed from the browser locale instead of
// pretending the sanitized default ("en") was a choice. Fall back to
// `navigator.language` when `navigator.languages` is empty or unavailable.
const storedUiLang = readStoredUiLang(getBrowserStorage());
const bootUiLang: UiLang = storedUiLang ?? detectBrowserUiLang(
  typeof navigator !== "undefined" ? navigator : null,
);

const settings: Settings = {
  spoiler: initialSettings.spoiler,
  fontSize: initialSettings.fontSize,
  windowOpacity: initialSettings.windowOpacity,
  textSpeed: initialSettings.textSpeed,
  autoDelay: initialSettings.autoDelay,
  voiceVol: initialSettings.voiceVol,
  seVol: initialSettings.seVol,
  bgmVol: initialSettings.bgmVol,
  allVol: initialSettings.allVol,
  movieQuality: initialSettings.movieQuality,
  eroVoice: initialSettings.eroVoice,
  skipRead: initialSettings.skipRead,
  dev: initialSettings.dev,
  unlockAllChoices: initialSettings.unlockAllChoices,
  hideUnrevealed: initialSettings.hideUnrevealed,
  translation: initialSettings.translation,
  uiLang: bootUiLang,
};

function changeUiLang(lang: UiLang): void {
  const storage = getBrowserStorage();
  // Keep the story language of an existing run, including the pack default.
  // Otherwise the next boot could auto-select JP solely from the new UI.
  if (
    !data.demo &&
    !settings.translation &&
    !translationPicked &&
    activeTranslation &&
    readAutosave(storage) !== null
  ) {
    settings.translation = activeTranslation;
  }
  applyUiLang(lang);
  persistSettings();
}

/** Propagate the interface language to the i18n module state, the document
 * `lang` attribute (screen readers, font selection) and re-render. */
function applyUiLang(lang: UiLang, rerender = true): void {
  settings.uiLang = sanitizeUiLang(lang);
  setUiLang(settings.uiLang);
  document.documentElement.lang = settings.uiLang;
  if (rerender) render();
}

applyUiLang(bootUiLang, false);

let skipState = { active: false };
let skipHold = false;
let skipToggle = false;
/** Mobile long-press hold-to-skip, owned by the reader's touch tracker. */
let skipTouchHold = false;
/** A newer service worker is installed and waiting for this page to reload. */
let swUpdateReady = false;
/** Active offline-cache download (module-scoped so re-renders never orphan it). */
let cacheRun: AbortController | null = null;
let cacheRunProgress: OfflineCacheProgress | null = null;
const logWheelState = newWheelState();
let toastTimer: number | null = null;

function clearSkipFlags(): void {
  skipHold = false;
  skipToggle = false;
  skipTouchHold = false;
  skipState.active = false;
}

function syncSkip(): void {
  const next = skipHold || skipToggle || skipTouchHold;
  if (next !== skipState.active) setSkipping(next);
}

/** Drop every skip source when the window loses focus or the tab is
 * backgrounded: a still-held Ctrl cannot deliver its keyup there, and a
 * finger's pointerup never arrives either. */
function releaseSkipOnBackground(): void {
  // Always cancel any in-flight touch gesture/hold timer, even before the
  // 600 ms hold deadline has fired, so it cannot trigger in the background.
  cancelTouchGesture();
  if (!(skipHold || skipToggle || skipTouchHold || skipState.active)) return;
  skipHold = false;
  skipToggle = false;
  skipTouchHold = false;
  syncSkip();
}

function toggleFullscreen(): void {
  if (typeof document === "undefined") return;
  if (document.fullscreenElement) {
    document.exitFullscreen?.().catch(() => {});
  } else {
    document.documentElement.requestFullscreen?.().catch(() => {});
  }
}

function persistSettings(): void {
  writeStoredSettings(getBrowserStorage(), { ...settings, translationPicked });
}

function syncAudioGains(): void {
  applySeVolume(effectiveChannelGain(settings.allVol, settings.seVol));
  applyVoiceVolume(effectiveChannelGain(settings.allVol, settings.voiceVol));
  const bgmEff = effectiveChannelGain(settings.allVol, settings.bgmVol);
  applyBgmVolume(bgmEff);
  setMovieVolume(bgmEff);
}

function openExtrasMovie(mv: MovieSlot): void {
  const q = settings.movieQuality;
  const url = movieUrl(mv.id, q);
  openOverlayMovie({
    id: mv.id,
    url,
    subtitleUrl: url ? subtitleUrl(mv.id, q) : null,
    volume: effectiveChannelGain(settings.allVol, settings.bgmVol),
    canSkip: true,
  });
}

let data: GameData;
let router: Router;
let save: SaveData;
// Browser storage can be blocked or full. Keep Continue and New game
// distinct for the live run even when it cannot be written to disk.
let hasRun = false;
/** Global progress imported from `Sys.sav` (read lines, endings, unlocks).
 * Lives outside `save` so a new game or a slot load never erases it. */
let profile: SysProfile | null = null;
let screen: Screen = "title";
let settingsSection = "reading";
/** External BYOA pack root configured via VITE_PACK_URL (main path for
 * decoupled hosting) or overridden via `?pack=`. Nothing copyrighted is
 * committed to this repo. See docs/BYOA.md. */
let packBase = "";
let packFromQuery = false;
/** Data loaded from a configured pack root, but assets/manifest.json did
 * not. Surfaced as a title warning so a pack/CORS misconfiguration is
 * diagnosable. */
let assetsMissing = false;
let backTo: Screen = "title";
/** Translation catalog published by the pack ("" entries: only the default).
 * Populated at boot; drives the new-game choice and the settings entry. */
let translations: TranslationInfo[] = [];
/** Active translation id ("" = pack default / demo). */
let activeTranslation = "";
/** Whether the player has already chosen a translation (ask once). */
let translationPicked = initialSettings.translationPicked;

function markTranslationPicked(): void {
  translationPicked = true;
  writeStoredSettings(getBrowserStorage(), { translationPicked: true });
}

/** Scene replay uses a detached run and never writes an ordinary save. */
let replaySaveSnapshot: SaveData | null = null;

function endReplay(restore = true): void {
  const snapshot = replaySaveSnapshot;
  if (!snapshot) return;
  replaySaveSnapshot = null;
  router.setReplay(0);
  if (restore) save = snapshot;
}

/** Re-sync live in-memory state (profile, read set, settings, autosave) after
 * restoring a full backup without forcing the player out of the current menu. */
function handleBackupRestored(
  backup: FullBackupData,
  _result: RestoreBackupResult,
): BackupRestoredInfo {
  endReplay(false);

  // Sync live global profile and router flags.
  const storage = getBrowserStorage();
  profile = readProfile(storage) ?? backup.profile;
  router.setProfileGameFlags(profile?.gameFlags);
  router.setProfileChoiceHistory(profile?.seenPicks);

  // Sync live skip-read set (replace cache so pre-restore lines do not linger).
  const mergedRead = new Set<string>(backup.readKeys);
  if (profile) {
    for (const k of profile.readKeys) mergedRead.add(k);
  }
  replaceReadKeys(mergedRead);

  // Sync live settings and apply immediate DOM/audio effects.
  const nextLang = backup.uiLangKnown ? backup.settings.uiLang : settings.uiLang;
  const nextAutoLang = !backup.settings.translation && !backup.settings.translationPicked ? nextLang : null;
  const nextTx = activeTranslationId(translations, backup.settings.translation, nextAutoLang);
  const hadBackupMatch = backup.settings.translation !== "" && translations.some((tx) => tx.id === backup.settings.translation);
  const translationChanged = nextTx !== activeTranslation && translations.length > 1;
  settings.spoiler = backup.settings.spoiler;
  settings.fontSize = backup.settings.fontSize;
  settings.windowOpacity = backup.settings.windowOpacity ?? settings.windowOpacity;
  settings.textSpeed = backup.settings.textSpeed;
  settings.autoDelay = backup.settings.autoDelay;
  settings.voiceVol = backup.settings.voiceVol;
  settings.seVol = backup.settings.seVol;
  settings.bgmVol = backup.settings.bgmVol;
  settings.allVol = backup.settings.allVol;
  settings.movieQuality = backup.settings.movieQuality;
  settings.eroVoice = backup.settings.eroVoice;
  settings.skipRead = backup.settings.skipRead;
  settings.dev = backup.settings.dev;
  settings.unlockAllChoices = backup.settings.unlockAllChoices;
  // Only adopt the backup's interface language when the backup actually
  // carried one; `restoreFullBackup` leaves the stored key untouched for a
  // pre-i18n backup, so a zh/ja player is never reset to English.
  if (backup.uiLangKnown) {
    applyUiLang(backup.settings.uiLang, false);
    updateDocumentTitle();
  }
  settings.hideUnrevealed = backup.settings.hideUnrevealed;
  settings.translation = hadBackupMatch ? backup.settings.translation : "";
  translationPicked = backup.settings.translationPicked;
  if (backup.settings.translation !== "" && !hadBackupMatch) {
    // Keep stored translation honest if the target pack does not offer the old id.
    writeStoredSettings(storage, { translation: "" });
  }
  applySettings();
  router.setUnlockAllChoices(settings.unlockAllChoices);
  syncAudioGains();

  // Sync live `save` with the restored autosave (without jumping into reader).
  const auto = data.demo ? null : (readAutosave(storage) ?? backup.autosave);
  hasRun = false;
  if (auto) {
    const sc = router.scripts.get(auto.position.script);
    if (sc && auto.position.event < sc.events.length) {
      save = auto;
      hasRun = true;
    } else {
      save = freshStart();
    }
  } else {
    save = freshStart();
  }
  if (!save.visited.includes(save.position.script)) save.visited.push(save.position.script);
  applyProfileToRun(save, profile);
  if (!save.flags.cfg || save.flags.cfg.script !== save.position.script) {
    save.position = router.seek(save.position, save.flags, save.picks);
  }
  save.position = skipLatches(router, save.position, save.flags, recordRunEnding);
  pushLog(router, save);
  stopMovie();
  resetSkip();
  resetPaintState();
  resetAudioCursors();
  clearSkipFlags();

  return { translationChanged };
}

/** Stable short id for save-key namespacing (FNV-1a). */
function dataNamespace(): string {
  if (data.demo) return "demo";
  if (!packBase) return "";
  let h = 0x811c9dc5;
  for (let i = 0; i < packBase.length; i++) {
    h ^= packBase.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `pack-${h.toString(16)}`;
}
const app = document.getElementById("app")!;
app.addEventListener("click", (event) => {
  if (event.target instanceof Element && event.target.closest("[data-screen-return]")) go(backTo);
});

const GATE_SLOT_NAMES: Record<string, string> = {
  icClearSlot: "icClear",
  replaySlot: "replay",
  chiakiNormalSlot: "chiakiNormal",
  ccClearSlot: "ccClear",
  codaClearSlot: "codaClear",
  codaEnteredSlot: "codaEntered",
  setsunaCcSlot: "setsunaCc",
  codaSetsunaTrueSlot: "codaSetsunaTrue",
};

function recordRunEnding(id: string): void {
  if (!id || router.replay !== 0) return;
  if (save && !save.endings.includes(id)) save.endings.push(id);
  if (!data?.demo) {
    const p = ensureProfile();
    if (!p.endings.includes(id)) {
      p.endings.push(id);
      writeProfile(getBrowserStorage(), p);
    }
  }
}

/** Lazily materialize the global profile. A run can unlock endings, CGs,
 * music and scene flags before any `Sys.sav` is imported. */
function ensureProfile(): SysProfile {
  if (!profile) {
    profile = {
      version: 1,
      importedAt: new Date().toISOString(),
      readKeys: [],
      visited: [],
      endings: [],
      seenPicks: {},
      cg: [],
      music: [],
      movies: [],
      ero: [],
      gates: {},
      gameFlags: {},
    };
  }
  return profile;
}

function recordGameFlag(id: number, val: number): void {
  if (val === 0) return;
  const p = ensureProfile();
  const isMovieFlag = id >= 200 && id <= 224;
  const key = String(id);
  p.gameFlags = { ...(p.gameFlags ?? {}), [key]: val };
  const endingId = data.sysSlots?.endingSlots?.[key];
  if (endingId) {
    if (!p.endings.includes(endingId)) p.endings.push(endingId);
    recordRunEnding(endingId);
    if (endingId === "coda-setsuna-true" && data.sysSlots?.endingSlotsConfidence?.[key] === "high") {
      p.gates.codaSetsunaTrue = val;
    }
  }
  if (data.sysSlots?.gateSlots) {
    for (const [slotKey, slotIdx] of Object.entries(data.sysSlots.gateSlots)) {
      if (slotIdx === id && GATE_SLOT_NAMES[slotKey]) {
        p.gates[GATE_SLOT_NAMES[slotKey]] = val;
      }
    }
  }
  // Region C unlock bands. Sys.sav import fills these from a file; a live
  // run must grow them too or the Extras menus stay empty until an import.
  if (id >= 101 && id <= 199) {
    const track = id - 100;
    if (!p.music.includes(track)) p.music.push(track);
  } else if (isMovieFlag) {
    const movie = id - 200;
    if (!p.movies.includes(movie)) p.movies.push(movie);
  } else if (id === 80) {
    if (!p.ero.includes(80)) p.ero.push(80);
  } else if (id >= 300 && id <= 322) {
    const ero = id - 300;
    if (!p.ero.includes(ero)) p.ero.push(ero);
  }
  if (!writeProfile(getBrowserStorage(), p) && isMovieFlag) {
    notify(t("movieProgressSaveFail"));
  }
  router.setProfileGameFlags(p.gameFlags);
}

/** Choice history is shared progress, matching the native 900+ GFlag band.
 * Per-run masks are written by CFG pickCfg into SaveData.flags.gflags; this
 * profile copy keeps the history available to new runs and Extras. */
function recordChoiceHistory(script: string, event: number, option: number): void {
  if (router.replay !== 0 || !Number.isInteger(option) || option < 1) return;
  const p = ensureProfile();
  const id = `${script}-${event}`;
  const old = p.seenPicks[id] ?? [];
  if (old.includes(option)) return;
  p.seenPicks = { ...p.seenPicks, [id]: [...old, option].sort((a, b) => a - b) };
  writeProfile(getBrowserStorage(), p);
  router.setProfileChoiceHistory(p.seenPicks);
}

/** Gallery unlock for a shown grp/v overlay. `h` CGs are stored as Region B
 * part 1 (`1_000_000 + cgId`), matching `SysProfile.cg`/`Sys.sav`. */
function recordCg(id: number): void {
  if (!Number.isFinite(id) || id <= 0) return;
  const p = ensureProfile();
  if (p.cg.includes(id)) return;
  p.cg.push(id);
  writeProfile(getBrowserStorage(), p);
}

async function boot(): Promise<void> {
  applySettings();
  // PWA shell: capture the deferred install prompt (Chromium) and register
  // the service worker. The update is never applied on its own — a reload
  // mid-scene loses narration state, so Settings offers the button instead.
  initInstallPrompt(() => {
    if (screen === "settings") render();
  });
  void registerServiceWorker(() => {
    swUpdateReady = true;
    notify(t("pwaUpdateToast"));
    if (screen === "settings") render();
  });
  // Backgrounding or closing the page must release the screen lock: a
  // wake lock left behind keeps a phone awake for nothing.
  window.addEventListener("pagehide", () => {
    releaseWakeLock();
    cacheRun?.abort();
  });
  const setBootStatus = (text: string) => {
    const el = document.getElementById("boot-status");
    if (el) el.textContent = text;
  };
  setBootStatus(t("bootData"));
  const q = new URLSearchParams(location.search);
  const resolved = resolvePackBase(import.meta.env.VITE_PACK_URL, location.search, location.href);
  packBase = resolved.packBase;
  packFromQuery = resolved.fromQuery;
  translations = await loadTranslations(packBase);
  const hadStoredMatch = settings.translation !== "" && translations.some((tx) => tx.id === settings.translation);
  const autoLang = !settings.translation && !translationPicked ? bootUiLang : null;
  activeTranslation = activeTranslationId(translations, settings.translation, autoLang);
  const autoSelected = !hadStoredMatch && overlayTranslationId(translations, activeTranslation) !== "";
  if (hadStoredMatch && overlayTranslationId(translations, activeTranslation) !== "") {
    markTranslationPicked();
  }
  if (!hadStoredMatch && settings.translation !== "") {
    // Stored id not offered by this pack (e.g. removed/renamed): clear it
    // without touching wa2web.uiLang or other settings.
    settings.translation = "";
    writeStoredSettings(getBrowserStorage(), { translation: "" });
  }
  // The pack default is the base file set; only alternatives overlay.
  data = await loadGameData(packBase, overlayTranslationId(translations, activeTranslation));
  if (autoSelected && data.translationFallback) {
    // Auto-selected overlay failed to load: fall back to the pack default in
    // memory without persisting an unchosen/broken translation id.
    activeTranslation = activeTranslationId(translations, "");
  }
  setBootStatus(t("bootAssets"));
  setSaveNamespace(dataNamespace());
  // Global progress (Sys.sav import) is stored under the same namespace and
  // is independent of any run save: load it once, seed the read set so
  // skip-read honours imported lines, and keep it live for the screens.
  profile = readProfile(getBrowserStorage());
  if (profile && profile.readKeys.length > 0) ingestReadKeys(profile.readKeys);
  router = new Router(data.scenarios, data.flow, data.links, data.terminals, {
    cfg: data.cfg,
    profileGameFlags: profile?.gameFlags,
    profileChoiceHistory: profile?.seenPicks,
    choiceTable: data.sysSlots?.choiceTable,
    endingSlots: data.sysSlots?.endingSlots,
    unlockAllChoices: settings.unlockAllChoices,
    onGameFlag: recordGameFlag,
    onChoiceHistory: (script, event, option) => recordChoiceHistory(script, event, option),
  });
  setScenarioLookup((script) => router.scripts.get(script));
  setBgmLookup((script) => data.bgm?.cues[script]);
  setBnrLookup((script) => data.bnr?.recs[script], data.bnr?.version ?? 1);
  // Map hit (even null = unvoiced step) beats comma-tok; scripts without
  // a map fall back to tok via undefined.
  setVoiceChrLookup((script, ev) =>
    data.voicemap?.chars?.[script]?.[String(ev)]);
  setVoiceVolLookup((script, ev) =>
    data.voicemap?.vols?.[script]?.[String(ev)]);
  setVoiceLookup((script, ev) => {
    const m = data.voicemap?.map[script];
    if (!m) return undefined;
    const v = m[String(ev)];
    return v === undefined ? null : v;
  });
  // JP speaker labels -> EN names (MAO manuscript, name-vote based)
  setSpeakerLookup((script, ev) => data.speakers?.speakers[script]?.[String(ev)]);
  const manifest = data.demo
    ? null
    : await loadManifest(packBase ? `${packBase}/assets/manifest.json` : "assets/manifest.json");
  if (manifest) installInterfaceArt(app);
  assetsMissing = !data.demo && !!packBase && !manifest;
  setBootStatus(t("bootStage"));
  if (data.luts) {
    installLutFilters(data.luts);
  } else if (!data.demo) {
    try {
      const lutRes = await fetch(packBase ? `${packBase}/data/luts.json` : "data/luts.json");
      if (lutRes.ok) {
        const lutData = (await lutRes.json()) as {
          luts: Record<string, { r: number[]; g: number[]; b: number[] }>;
        };
        installLutFilters(lutData.luts ?? {});
      }
    } catch {
      /* LUTs optional: CSS fallback covers named filters */
    }
  }
  const auto = data.demo ? null : readAutosave(getBrowserStorage());
  if (auto) {
    const autoScript = router.scripts.get(auto.position.script);
    if (autoScript && auto.position.event < autoScript.events.length) {
      save = auto;
      hasRun = true;
    } else {
      save = freshStart();
    }
  } else {
    save = freshStart();
  }
  if (!save.visited.includes(save.position.script)) save.visited.push(save.position.script);
  // Global progress also feeds this run's visited/endings sets (the
  // flowchart and guide read them), never the position, backlog or picks.
  // No autosave write here: boot must not fabricate a "Continue" entry.
  applyProfileToRun(save, profile);
  // Normalize boot position past any directive/latch runs so the first
  // paint shows text, then log the arrival line for the backlog.
  // Debug/deep-link: ?pos=script:event jumps straight into the reader.
  const p = q.get("pos");
  if (p) {
    const [sc, ev] = p.split(":");
    if (router.scripts.has(sc)) {
      save = newSave("debug", { script: sc, event: Number(ev) || 0 });
      screen = "read";
    }
  }
  const scr = q.get("screen");
  // `read` is the manifest shortcut target (`./?screen=read`): it resumes the
  // autosave straight into the reader instead of stopping on the title.
  if (scr && ["read", "flow", "guide", "settings", "saves", "special", "extras", "log"].includes(scr)) {
    screen = scr as Screen;
  }
  if (!save.flags.cfg || save.flags.cfg.script !== save.position.script) {
    save.position = router.seek(save.position, save.flags, save.picks);
  }
  save.position = skipLatches(router, save.position, save.flags, recordRunEnding);
  pushLog(router, save);
  // A translation picked on the new-game chooser persists the choice and
  // reloads the page (the alternate script set loads at boot). Pick the
  // intended New game back up here, once the chosen translation is live.
  try {
    if (sessionStorage.getItem("wa2web.pendingNew") === "1") {
      sessionStorage.removeItem("wa2web.pendingNew");
      if (!data.demo && !data.translationFallback) beginNewGame();
    }
  } catch {
    /* storage blocked: fall through to the title screen */
  }
  render();
  // Enter/Space/PageDown/click = advance (first press completes typing
  // instantly, next advances); hold Ctrl or toggle Shift = skip (Shift
  // cancels on manual advance, hide-text, choice, movie, or unread stop).
  // Key repeat is ignored so holding Enter never fast-forwards. Skip state
  // is a shared mutable object read live by the reader hooks — setSkipping
  // starts/stops the reader's 120 ms advance loop WITHOUT re-rendering.
  window.addEventListener("keydown", (e) => {
    const txModal = document.querySelector(".tx-modal");
    if (e.key === "Escape" && txModal) {
      e.preventDefault();
      txModal.remove();
      return;
    }
    const active = document.activeElement as HTMLElement | null;
    const focusedInput = !!(active && active.closest("input, select, textarea"));
    const focusedControl = !!(active && active !== document.body &&
      active.closest("button, a, input, select, textarea, [role='button']"));
    const focusedChoice = !!(active && active.closest(".choices .choice-btn"));

    if (e.altKey && (e.code === "Enter" || e.key === "Enter") && !e.repeat && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      toggleFullscreen();
      return;
    }

    // Esc or Backspace closes any overlay back to where it was opened.
    if (screen !== "title" && screen !== "read") {
      if (e.key === "Escape") {
        e.preventDefault();
        go(backTo);
        return;
      }
      if (e.key === "Backspace" && !e.repeat && !focusedInput &&
        !e.altKey && !e.ctrlKey && !e.metaKey &&
        !document.querySelector(".cg-overlay, .tx-modal")) {
        e.preventDefault();
        go(backTo);
        return;
      }
      return;
    }
    if (screen !== "read") return;

    const reader = document.querySelector(".reader") as HTMLElement | null;
    if (!reader) return;
    const choiceButtons = Array.from(document.querySelectorAll<HTMLButtonElement>(".choices .choice-btn"));
    const action = resolveReaderKey({
      key: e.key,
      code: e.code,
      repeat: e.repeat,
      altKey: e.altKey,
      ctrlKey: e.ctrlKey,
      metaKey: e.metaKey,
      movieMode: !!document.querySelector(".movie-mode"),
      textHidden: reader.classList.contains("text-hidden"),
      hasChoices: choiceButtons.length > 0,
      focusedInput,
      focusedControl,
      focusedChoice,
    });
    if (!action) return;
    e.preventDefault();

    switch (action.type) {
      case "fullscreen":
        toggleFullscreen();
        break;
      case "restore-text":
        setTextHidden(false);
        toggleText(reader, false);
        break;
      case "toggle-text":
        if (skipToggle) {
          skipToggle = false;
          syncSkip();
        }
        toggleText(reader);
        break;
      case "skip-hold-on":
        skipHold = true;
        syncSkip();
        break;
      case "skip-toggle":
        skipToggle = !skipToggle;
        syncSkip();
        break;
      case "backlog":
        hooks.open("log");
        break;
      case "advance":
        if (skipToggle) {
          skipToggle = false;
          syncSkip();
        }
        reader.click();
        break;
      case "choice-pick": {
        const btn = choiceButtons[action.index];
        if (btn && !btn.disabled) {
          skipToggle = false;
          syncSkip();
          btn.click();
        }
        break;
      }
      case "choice-move": {
        const enabled = choiceButtons.filter((b) => !b.disabled);
        if (enabled.length === 0) break;
        const cur = active ? enabled.indexOf(active as HTMLButtonElement) : -1;
        const nextIdx = cur === -1
          ? (action.delta > 0 ? 0 : enabled.length - 1)
          : (cur + action.delta + enabled.length) % enabled.length;
        enabled[nextIdx]?.focus();
        break;
      }
    }
  });
  window.addEventListener("keyup", (e) => {
    if (e.key === "Control" && skipHold) {
      skipHold = false;
      syncSkip();
    }
  });
  window.addEventListener("blur", releaseSkipOnBackground);
  // A backgrounded tab also stops the reader: its timers are throttled, and
  // a held Ctrl / finger / toggled Shift must not resume skipping on return.
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) releaseSkipOnBackground();
  });
  setReaderLive(screen === "read");
}

/** Start a fresh run. Shared by the title menu, the translation chooser and
 * the post-reload handoff (a translation change reloads the page). */
function beginNewGame(): void {
  endReplay(false);
  save = freshStart();
  save.position = skipLatches(router, save.position, save.flags, recordRunEnding);
  writeAutosave(getBrowserStorage(), save);
  resetPaintState();
  resetAudioCursors();
  backTo = "title";
  go("read");
}

/** First-choice overlay: which translation to read this playthrough with.
 * Only shown when the pack publishes more than one. The pick persists; when
 * it is not the active one the page reloads so the alternate scripts load,
 * and boot re-enters `beginNewGame` via the pendingNew flag. */
function showTranslationChoice(confirmReset = true): void {
  const esc = escapeAttr;
  const cards = translations.map((tx) => `
      <div class="tx-card" data-tx="${esc(tx.id)}">
        <div class="tx-card-head">
          <b>${escapeHtml(tx.name ?? tx.id)}</b>
          ${tx.label ? `<span class="tx-label">${escapeHtml(tx.label)}</span>` : ""}
        </div>
        ${tx.desc ? `<p class="tx-desc">${escapeHtml(tx.desc)}</p>` : ""}
        ${tx.repo ? `<a class="tx-repo" href="${esc(tx.repo)}" target="_blank" rel="noopener noreferrer">${escapeHtml(tx.repo.replace(/^https?:\/\/(www\.)?/, ""))}</a>` : ""}
        <button class="tx-pick" data-pick="${esc(tx.id)}">${escapeHtml(tx.id === activeTranslation ? t("txUseCurrent") : t("txSwitchTo"))}</button>
      </div>`).join("");
  const box = document.createElement("div");
  box.className = "tx-modal";
  box.innerHTML = `
    <div class="tx-panel" role="dialog" aria-modal="true" aria-labelledby="tx-title">
      <h2 id="tx-title">${escapeHtml(t("txModalTitle"))}</h2>
      <p class="tx-hint">${escapeHtml(t("txModalHint"))}</p>
      <div class="tx-cards">${cards}</div>
      <button class="back tx-cancel">${escapeHtml(t("cancel"))}</button>
    </div>`;
  app.appendChild(box);
  box.querySelector(".tx-cancel")?.addEventListener("click", () => box.remove());
  box.addEventListener("click", (e) => {
    if (e.target === box) box.remove();
  });
  box.querySelectorAll<HTMLButtonElement>("[data-pick]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.pick ?? "";
      if (confirmReset && !confirm(t("confirmNewGame"))) return;
      markTranslationPicked();
      settings.translation = id;
      persistSettings();
      if (id === activeTranslation) {
        box.remove();
        beginNewGame();
        return;
      }
      try {
        sessionStorage.setItem("wa2web.pendingNew", "1");
      } catch {
        /* storage blocked: the reload still applies the pick */
      }
      location.reload();
    });
  });
}

function freshStart(): SaveData {
  const first = data.scenarios[0]?.script ?? "demo-1";
  const s = newSave("Haruki", { script: first, event: 0 });
  // Record the translation this run was started with (display metadata;
  // playback itself follows the active setting, and event anchors are
  // translation-independent).
  if (activeTranslation) s.translation = activeTranslation;
  s.visited.push(first);
  s.position = router.seek(s.position, s.flags, s.picks);
  // Global progress survives a new game: the flowchart still shows what the
  // player has already read in the original build.
  applyProfileToRun(s, profile);
  return s;
}

function applySettings(): void {
  document.documentElement.style.setProperty("--window-opacity", String((settings.windowOpacity ?? DEFAULT_WINDOW_OPACITY) / 100));
  document.documentElement.style.setProperty("--fontsize", `${settings.fontSize}px`);
}

function notify(msg: string): void {
  // Not `t`: that name is the i18n lookup used at every call site.
  const toast = document.getElementById("toast")!;
  toast.textContent = msg;
  toast.classList.add("show");
  // One owner per toast: rapid messages (Q.Save spam, ending + autosave)
  // must not have an older timeout cut the newer message short.
  if (toastTimer !== null) clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastTimer = null;
    toast.classList.remove("show");
  }, 2500);
}

/** Shared load path for slots, autosave, quick save and native imports. */
function loadSaveIntoGame(next: SaveData): void {
  if (router.replay) return;
  const sc = router.scripts.get(next.position.script);
  if (!sc) {
    notify(t("saveUnknownScript", { script: next.position.script }));
    return;
  }
  if (next.position.event >= sc.events.length) {
    notify(t("savePastBuild", { script: next.position.script, event: next.position.event }));
    return;
  }
  save = next;
  if (!save.flags.cfg || save.flags.cfg.script !== save.position.script) {
    save.position = router.seek(save.position, save.flags, save.picks);
  }
  save.position = skipLatches(router, save.position, save.flags, recordRunEnding);
  if (!save.visited.includes(save.position.script)) save.visited.push(save.position.script);
  // A loaded run still sees the global profile's visited/endings union.
  applyProfileToRun(save, profile);
  pushLog(router, save);
  writeAutosave(getBrowserStorage(), save);
  stopMovie();
  resetSkip();
  resetPaintState();
  resetAudioCursors();
  clearSkipFlags();
  backTo = "title";
  go("read");
}

function quickSave(): void {
  if (router.replay) return;
  if (writeQuicksave(getBrowserStorage(), save, { replay: router.replay })) notify(t("tQuickSaved"));
  else notify(t("tQuickFail"));
}

function quickLoad(): void {
  if (router.replay) return;
  const q = readQuicksave(getBrowserStorage());
  if (!q) {
    notify(t("tNoQuick"));
    return;
  }
  loadSaveIntoGame(q);
}

const hooks = {
  onChange: () => render(),
  open: (s: string) => {
    if (s === "auto") {
      settings.autoDelay = settings.autoDelay > 0 ? 0 : 2500;
      persistSettings();
      render();
      return;
    }
    if (s === "skip") {
      // The dock chip: same state Ctrl-hold and Shift-toggle drive, so the
      // button, the key and the touch hold can never disagree.
      skipToggle = !skipToggle;
      syncSkip();
      return;
    }
    if (s === "fullscreen") {
      toggleFullscreen();
      return;
    }
    if (s === "title" && router.replay !== 0) {
      backTo = "title";
      go("extras");
      return;
    }
    backTo = screen;
    go(s as Screen);
  },
  notify,
  quickSave,
  quickLoad,
  onCg: recordCg,
  // Legacy profiles also used movies[0] for slot 80. Flag 200 is authoritative.
  movieSeen: (flag: number) => !!profile?.gameFlags?.[String(flag)] || (flag > 200 && flag <= 224 && !!profile?.movies.includes(flag - 200)),
  onMovieComplete: (flag: number) => recordGameFlag(flag, 1),
  onSkipStop: () => {
    clearSkipFlags();
  },
  onTouchHoldSkip: (active: boolean) => {
    skipTouchHold = active;
    syncSkip();
  },
  onManualInput: () => {
    if (skipToggle) {
      skipToggle = false;
      syncSkip();
    }
  },
};

const CHAPTER_LABEL: Record<string, UiKey> = {
  intro: "chIntro",
  closing: "chClosing",
  coda: "chCoda",
  special: "chSpecial",
};

function chapterLabel(script: string): string {
  if (script.startsWith("demo")) return t("chDemo");
  return CHAPTER_LABEL[chapterOfScript(script)] ? t(CHAPTER_LABEL[chapterOfScript(script)]) : t("chSpecial");
}

// Keep the inline loading screen ornament for the asset-free title.
const snowflake = document.querySelector("#boot .snowflake-mark")?.outerHTML ?? "";

/** `<kbd>` chips for the Controls list. Key names are escaped here, so the
 * dictionary templates above can place them in any order (word order differs
 * between English, Japanese and Chinese). */
function kbds(...keys: string[]): string {
  return keys.map((k) => `<kbd>${escapeHtml(k)}</kbd>`).join(" ");
}

/** Escapes here, so call sites pass raw localized text. */
function screenHead(title: string, sub: string): string {
  return `<div class="screen-nav"><button type="button" class="screen-return" data-screen-return>${escapeHtml(t("back"))}</button></div><header class="screen-head"><div>
    <h2>${escapeHtml(title)}</h2>
    <p class="screen-sub">${escapeHtml(sub)}</p>
  </div></header>`;
}

/** Install / update row of the App & offline settings group. The browser
 * decides which single action is even possible: a waiting update, a deferred
 * install prompt, an installed app, iOS's manual add-to-home-screen, or
 * nothing at all. */
function pwaInstallBlock(): string {
  if (swUpdateReady) {
    return `<div class="pwa-status"><b class="pwa-ok">${escapeHtml(t("pwaUpdateReady"))}</b><span>${escapeHtml(t("pwaUpdateNote"))}</span></div>
      <div class="pwa-actions"><button type="button" id="pwa-update" class="primary">${escapeHtml(t("pwaReloadUpdate"))}</button></div>`;
  }
  if (canInstall()) {
    return `<div class="pwa-status"><b>${escapeHtml(t("pwaInstallTitle"))}</b><span>${escapeHtml(t("pwaInstallNote"))}</span></div>
      <div class="pwa-actions"><button type="button" id="pwa-install" class="primary">${escapeHtml(t("pwaInstallBtn"))}</button></div>`;
  }
  if (isStandalone()) {
    return `<div class="pwa-status"><b class="pwa-ok">${escapeHtml(t("pwaRunningStandalone"))}</b></div>`;
  }
  if (isIosSafari()) {
    return `<p class="setting-note pwa-ios-note">${escapeHtml(t("pwaIosNote"))}</p>`;
  }
  return `<div class="pwa-status"><span>${t("pwaNoPrompt", { menu: `<b>⋮ → ${escapeHtml(t("pwaInstallBtn"))}</b>` })}</span></div>`;
}

/** Every screen change goes through here: leaving the reader pauses Auto,
 * releases skip, stops a playing film and silences the mix for Title and Extras
 * so nothing keeps advancing or playing behind a menu. Entering the reader
 * restores the mix and re-syncs BGM from the save. */
function go(next: Screen): void {
  if (router.replay && next === "saves") return;
  const exitingReplay = router.replay !== 0 && (next === "title" || next === "extras");
  if (next === "title" || next === "extras") endReplay();
  // Extras music and backlog voice previews share one element; never let a
  // menu clip keep playing behind the reader or the title.
  if (next !== screen) stopPreviewAudio();
  const leavingRead = screen === "read" && next !== "read";
  if (leavingRead) {
    pauseReader();
    resetSkip();
    clearSkipFlags();
  }
  // Suspend before closing the film, which can restore the scene's BGM.
  if (exitingReplay) stopSceneAudio();
  else if (next !== screen && (next === "title" || next === "extras")) suspendAudio();
  if (leavingRead || hasOverlayMovie()) {
    stopMovie();
    closeOverlayMovie();
  }
  if (next === "read" && screen !== "read") resumeAudio();
  screen = next;
  setReaderLive(next === "read");
  render();
}

/** Per-screen leading word for the document title (title screen uses the
 * full docWordTitle string; every other screen appends the doc suffix). */
const DOC_WORD: Record<Screen, UiKey> = {
  title: "docWordTitle",
  read: "docWordRead",
  flow: "docWordFlow",
  guide: "docWordGuide",
  extras: "docWordExtras",
  special: "docWordSpecial",
  saves: "docWordSaves",
  log: "docWordLog",
  settings: "docWordSettings",
};

function updateDocumentTitle(): void {
  document.title = screen === "title"
    ? t("docWordTitle")
    : `${t(DOC_WORD[screen])}${t("docSuffix")}`;
}

function render(): void {
  updateDocumentTitle();
  if (screen === "title") {
    const hasContinue = !data.demo && hasRun;
    const primary = data.demo ? t("menuStartDemo") : hasContinue ? t("menuContinue") : t("menuNewGame");
    const primarySub = data.demo
      ? escapeHtml(t("menuDemoSub"))
      : hasContinue
        ? (settings.dev
          ? `${escapeHtml(chapterLabel(save.position.script))} · ${escapeHtml(save.position.script)}:${save.position.event}`
          : `${escapeHtml(sceneLabel(save.position.script, data.flow, {
            spoiler: true, visited: true,
            bnr: data.bnr?.recs?.[save.position.script],
          }))} · ${escapeHtml(t("menuContinueSub"))}`)
        : escapeHtml(t("menuStartSub"));
    app.innerHTML = `
      <div class="title">
        <div class="title-snow" aria-hidden="true"></div>
        <div class="title-lang">
          <label for="uilang-corner" class="sr-only">${escapeHtml(t("langAria"))}</label>
          <select id="uilang-corner">
            ${UI_LANGS.map((u) => `<option value="${escapeAttr(u.id)}" ${u.id === settings.uiLang ? "selected" : ""}>${escapeHtml(u.name)}</option>`).join("")}
          </select>
        </div>
        <div class="title-main">
          <div class="title-logo">
            <span class="title-over">ホワイトアルバム2</span>
            <h1><span>WHITE</span><span>ALBUM</span><b>2</b></h1>
            <div class="title-sub">Extended Edition <span class="web">· web port${data.demo ? escapeHtml(t("chDemoSuffix")) : ""}</span></div>
          </div>
          ${data.demo && packBase ? `<div class="warn-box">${escapeHtml(t("warnPackNotLoaded", { path: packBase }))}</div>` : ""}
          ${data.demo && !packBase ? `<div class="warn-box">${escapeHtml(t("warnEngineDemo"))}</div>` : ""}
          ${!data.demo && packBase && assetsMissing ? `<div class="warn-box">${escapeHtml(t("warnAssetsMissing"))}</div>` : ""}
          ${!data.demo && data.translationFallback ? `<div class="warn-box">${escapeHtml(t("warnTranslationFallback"))}</div>` : ""}
          ${!data.demo && data.incomplete.length > 0 ? `<div class="warn-box">${escapeHtml(t("warnDataIncomplete", { n: data.incomplete.length, list: data.incomplete.slice(0, 5).join(", ") }))}</div>` : ""}
          <nav class="menu" aria-label="${escapeAttr(t("mainMenu"))}">
            ${hasContinue ? `<button data-m="new">${escapeHtml(t("menuNewGame"))}</button>` : ""}
            <button data-m="${hasContinue || data.demo ? "read" : "new"}" class="primary">${escapeHtml(primary)}<span class="mi-sub">${primarySub}</span></button>
            <button data-m="saves">${escapeHtml(t("menuSaves"))}</button>
            <button data-m="settings">${escapeHtml(t("menuSettings"))}</button>
            <button data-m="extras">${escapeHtml(t("menuExtras"))}</button>
            <button data-m="special">${escapeHtml(t("menuSpecial"))}</button>
            <div class="route-tools">
              <button data-m="flow">${escapeHtml(t("menuFlowchart"))}</button>
              <button data-m="guide">${escapeHtml(t("menuGuide"))}</button>
              ${data.demo ? `<button data-m="new">${escapeHtml(t("menuRestartDemo"))}</button>` : ""}
            </div>
          </nav>
        </div>
        <div class="title-art">${snowflake}</div>
        <div class="title-foot">
          <span>${escapeHtml(t("titleFooterLeft"))}${!data.demo && packFromQuery ? escapeHtml(t("chExternalPackSuffix")) : ""}</span>
          <span>${escapeHtml(t("footerRight"))} · <a href="https://github.com/naczo5/white-album2-web" target="_blank" rel="noopener noreferrer">GitHub</a></span>
        </div>
      </div>`;
    app.querySelector("#uilang-corner")?.addEventListener("change", (e) => {
      changeUiLang((e.target as HTMLSelectElement).value as UiLang);
    });
    app.querySelectorAll("[data-m]").forEach((b) =>
      b.addEventListener("click", () => {
        const m = (b as HTMLElement).dataset.m!;
        if (m === "new") {
          if (shouldAskTranslation(translations, data.demo, translationPicked)) {
            showTranslationChoice(hasContinue);
            return;
          }
          if (!hasContinue || confirm(t("confirmNewGame"))) {
            beginNewGame();
          }
          return;
        }
        backTo = "title";
        go(m as Screen);
      }),
    );
    return;
  }
  if (screen === "read") {
    if (!router.replay) hasRun = true;
    let readerEl = app.firstElementChild as HTMLElement | null;
    if (!readerEl || readerEl.id !== "reader") {
      app.innerHTML = `<div id="reader"></div>`;
      readerEl = app.firstElementChild as HTMLElement;
    }
    // Optional data side files: absent in older packs and the demo.
    const captions = data.captions ?? null;
    renderReader(readerEl, {
      router, save,
      demo: data.demo,
      settings: {
        textSpeed: settings.textSpeed,
        autoDelay: settings.autoDelay,
        voiceVol: settings.voiceVol,
        seVol: settings.seVol,
        bgmVol: settings.bgmVol,
        allVol: settings.allVol,
        movieQuality: settings.movieQuality,
        eroVoice: settings.eroVoice,
        skipRead: settings.skipRead,
        dev: settings.dev,
      },
      skip: skipState,
      captions,
      ...hooks,
    });
    return;
  }
  if (screen === "flow") {
    app.innerHTML = `<div class="screen"></div>`;
    const s = app.querySelector(".screen") as HTMLElement;
    renderFlowchart(s, {
      flow: data.flow, save, spoiler: settings.spoiler,
      spine: router.spine,
      links: data.links.links,
      terminals: data.terminals.terminals,
      cfg: data.cfg,
      dev: settings.dev,
      scenarios: router.scripts,
      bnr: data.bnr,
      hideUnrevealed: settings.hideUnrevealed,
      profile,
      onJump: (script) => {
        endReplay(false);
        save = newSave("debug", { script, event: 0 });
        save.visited.push(script);
        save.position = router.seek(save.position, save.flags, save.picks);
        save.position = skipLatches(router, save.position, save.flags, recordRunEnding);
        writeAutosave(getBrowserStorage(), save);
        resetPaintState();
        resetAudioCursors();
        backTo = "flow";
        go("read");
      },
      onBack: () => go(backTo),
    });
    return;
  }
  if (screen === "guide") {
    app.innerHTML = `<div class="screen"></div>`;
    renderGuide(
      app.querySelector(".screen") as HTMLElement,
      data.flow, data.endings as unknown as GuideData, save,
      settings.spoiler,
      () => go(backTo),
      { profile, dev: settings.dev, scenarios: router.scripts },
    );
    return;
  }
  if (screen === "extras") {
    app.innerHTML = `<div class="screen">
      ${screenHead(t("extrasTitle"), t("extrasSub"))}
      <div id="extras-body"></div>
      <button class="back" data-back>${escapeHtml(t("back"))}</button>
    </div>`;
    renderExtras(app.querySelector("#extras-body") as HTMLElement, {
      profile,
      cgRows: data.sysSlots.cgRows,
      sceneSlots: data.sysSlots.sceneSlots,
      introAvailable: router.scripts.has("1001"),
      replayAvailable: scene => data.sysSlots.sceneReplayVersion === 1 &&
        Number.isInteger(scene.replay) && scene.replay >= 1 && scene.replay <= 24 &&
        !!data.cfg?.scripts[scene.script]?.["0"] && router.scripts.has(scene.script),
      settings: {
        dev: settings.dev,
        bgmVol: effectiveChannelGain(settings.allVol, settings.bgmVol),
        movieQuality: settings.movieQuality,
      },
      onPlayMovie: openExtrasMovie,
      onReplay: (scene, replayMode) => {
        if (!router.scripts.has(scene.script)) {
          notify(t("replayMissing"));
          return;
        }
        if (!data.cfg?.scripts[scene.script]?.["0"]) {
          notify(t("replayNeedsCompiled"));
          return;
        }
        // The native 9999.bnr switch maps this 1-based selector to this
        // script at entry 0. Start at that proven target directly while
        // keeping the exact selector for GetReplayMode() and replay guards.
        if (scene.replay !== replayMode) return;
        stopSceneAudio();
        replaySaveSnapshot = save;
        save = newSave(`replay-${scene.cg}`, { script: scene.script, event: 0 });
        save.position = router.startReplay(scene.script, replayMode, save.flags);
        save.position = skipLatches(router, save.position, save.flags, recordRunEnding);
        resetPaintState();
        resetAudioCursors();
        backTo = "extras";
        go("read");
      },
    });
    app.querySelector("[data-back]")?.addEventListener("click", () => go(backTo));
    return;
  }
  if (screen === "special") {
    const novelBase = packBase ? `${packBase}/data/novels/` : "data/novels/";
    const novelDir = packBase ? `${packBase}/data/novels/` : "data/novels/";
    // The two PDF novels are the 5000 / 5100 script stories as documents;
    // their script ids double as the visited markers for spoiler blur.
    const novels = [
      { name: "The Idol Who Forgot How to Sing.pdf", script: "5100" },
      { name: "The Snow Melts, and Until the Snow Falls.pdf", script: "5000" },
    ];
    const progress = specialProgress(save, profile);
    const groups = specialEntries(data.scenarios.map((s) => s.script));
    const groupOf = (category: string) => groups.find((g) => g.category === category);
    const blurNote = settings.spoiler
      ? ""
      : t("specialBlurNote");
    const section = (category: string, extraHtml = "", heading = category): string => {
      const g = groupOf(category);
      if (!g && !extraHtml) return "";
      const grid = g
        ? `<ul class="novel-list novel-grid" data-spec-grid="${escapeAttr(category)}"></ul>`
        : "";
      return `<h3>${escapeHtml(heading)}</h3>${extraHtml}${grid}`;
    };
    const novelList = data.demo
      ? `<p class="dim">${escapeHtml(t("demoNoNovels"))}</p>`
      : `<ul class="novel-list">${novels.map(({ name, script }) => {
        const blurred = !spoilerVisible(
          settings.spoiler,
          progress.visited.has(script),
        );
        const title = escapeHtml(name.replace(/\.pdf$/, ""));
        const inner = blurred
          ? `<span class="spoiler-body" aria-hidden="true" inert>${title}</span>`
          : title;
        return `<li><a href="${escapeAttr(novelBase + name)}" target="_blank" rel="noopener" data-novel-script="${script}"${blurred ? ` data-spoiler aria-expanded="false" aria-label="${escapeAttr(t("specialHiddenNovelAria"))}"` : ""}>${inner}</a></li>`;
      }).join("")}</ul>`;
    const hasPlayable = groups.length > 0;
    app.innerHTML = `<div class="screen">
      ${screenHead(
        t("specialTitle"),
        data.demo
          ? t("specialSubDemo")
          : `${t("specialSubPack", { dir: novelDir })}${blurNote}`,
      )}
      ${section("Mini AfterStory", "", t("specialMini"))}
      ${section("Extra Episode", "", t("specialEpisode"))}
      ${section("Digital novels", novelList, t("novelsHeading"))}
      ${section("More extra scenarios", "", t("specialMoreHeading"))}
      ${!hasPlayable ? `<p class="dim">${escapeHtml(t("noExtraScenarios"))}</p>` : ""}
      <button class="back" data-back>${escapeHtml(t("back"))}</button>
    </div>`;
    // PDF novels: first plain click on a blurred title reveals it, second
    // opens it. Opening (including Ctrl/Cmd/Alt/middle click, which bypass
    // the reveal) records the novel's script id as visited — same marker
    // the blur check reads — so the title stays clear afterwards.
    if (!data.demo) {
      const recordNovelOpened = (script: string) => {
        if (save.visited.includes(script)) return;
        save.visited.push(script);
        // Persist only into an existing autosave: writing a fresh one here
        // for a player who has never started a game would fabricate a
        // "Continue" entry on the title screen. The in-memory marker still
        // unblurs the title for this session.
        if (readAutosave(getBrowserStorage())) writeAutosave(getBrowserStorage(), save);
      };
      app.querySelectorAll<HTMLAnchorElement>("a[data-novel-script]").forEach((a) => {
        const script = a.getAttribute("data-novel-script")!;
        a.addEventListener("click", (ev) => {
          if (isSpoilerBlurred(a) && ev.button === 0 && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey && !ev.altKey) {
            ev.preventDefault();
            revealSpoiler(a);
            return;
          }
          recordNovelOpened(script);
        });
        // Middle-click only: auxclick also fires for right-click (button 2),
        // which opens the context menu without opening the link.
        a.addEventListener("auxclick", (ev) => {
          if (ev.button === 1) recordNovelOpened(script);
        });
      });
    }
    const launchSpecial = (entry: SpecialEntry) => {
      endReplay(false);
      save = newSave(`special-${entry.launchId}`, { script: entry.launchId, event: 0 });
      save.visited.push(entry.launchId);
      save.position = router.seek(save.position, save.flags, save.picks);
      save.position = skipLatches(router, save.position, save.flags, recordRunEnding);
      writeAutosave(getBrowserStorage(), save);
      resetPaintState();
      resetAudioCursors();
      backTo = "special";
      go("read");
    };
    for (const g of groups) {
      const list = app.querySelector(
        `[data-spec-grid="${g.category}"]`,
      ) as HTMLElement | null;
      if (!list) continue;
      for (const entry of g.entries) {
        const seen = specialEntrySeen(entry, progress);
        const blurred = !spoilerVisible(settings.spoiler, seen);
        const ids = entry.parts.length > 1
          ? `${entry.parts[0]}–${entry.parts[entry.parts.length - 1]}`
          : entry.launchId;
        const devIds = settings.dev && entry.known
          ? ` <small class="spec-ids dim">${escapeHtml(ids)}</small>`
          : "";
        const played = seen ? ` <span class="badge ok">${escapeHtml(t("specialPlayed"))}</span>` : "";
        const hint = entry.hint
          ? `<small class="spec-hint dim">${escapeHtml(entry.hint)}</small>`
          : "";
        const titleHtml =
          `<span class="spec-title">${escapeHtml(entry.title)}</span>${devIds}${played}${hint}`;
        const li = document.createElement("li");
        const b = document.createElement("button");
        if (blurred) {
          b.innerHTML =
            `<span class="spoiler-body" aria-hidden="true" inert>${titleHtml}</span>`;
          b.setAttribute("data-spoiler", "");
          b.setAttribute("aria-expanded", "false");
          b.setAttribute("aria-label", t("specialHiddenStoryAria"));
        } else {
          b.innerHTML = titleHtml;
        }
        // First click on a blurred title reveals it; second click plays.
        b.onclick = () => {
          if (isSpoilerBlurred(b)) {
            revealSpoiler(b);
            return;
          }
          launchSpecial(entry);
        };
        li.appendChild(b);
        list.appendChild(li);
      }
    }
    app.querySelector("[data-back]")?.addEventListener("click", () => go(backTo));
    return;
  }
  if (screen === "saves") {
    app.innerHTML = `<div class="screen"></div>`;
    renderSaves(app.querySelector(".screen") as HTMLElement, {
      router,
      save,
      demo: data.demo,
      sysSlots: data.sysSlots,
      flow: data.flow,
      bnr: data.bnr,
      profile,
      nativePos: data.nativePos,
      loadNativePos: async () => {
        const np = await loadNativePos(packBase);
        if (np) data.nativePos = np;
        return np;
      },
      altTranslations: data.demo
        ? undefined
        : translations
            .map((t) => ({ t, ov: overlayTranslationId(translations, t.id) }))
            .filter(({ ov }) => ov !== data.translation)
            .map(({ t, ov }) => ({
              id: t.id,
              label: t.name ?? t.id,
              loadScript: (sid: string) => loadTranslationScenario(packBase, ov, sid),
            })),
      dev: settings.dev,
      onBackupRestored: handleBackupRestored,
      onProfileChange: (p) => {
        profile = p;
        router.setProfileGameFlags(profile?.gameFlags);
        router.setProfileChoiceHistory(profile?.seenPicks);
        if (applyProfileToRun(save, profile)) writeAutosave(getBrowserStorage(), save);
      },
      onLoad: loadSaveIntoGame,
      onBack: () => go(backTo),
      notify,
    });
    return;
  }
  if (screen === "log") {
    app.innerHTML = `<div class="screen">
      ${screenHead(t("logTitle"), t("logSub"))}
      <ol class="log" id="log">${save.log.map((l, i) => {
        const canPlay = !!(l.at && logVoiceUrl(l.at));
        const btn = canPlay
          ? `<button type="button" class="log-voice" data-log-voice="${i}" aria-label="${escapeAttr(t("playVoiceAria"))}" aria-pressed="false">▶</button>`
          : "";
        return `<li${canPlay ? ` class="has-voice"` : ""}>${btn}${l.speaker ? `<b>${escapeHtml(l.speaker)}</b> ` : ""}${escapeHtml(l.text)}</li>`;
      }).join("")}
      </ol>
      <button class="back" id="back">${escapeHtml(t("back"))}</button>
    </div>`;
    // The backlog exists to re-read the last line: open at the newest
    // entry, not at the top of a 500-line scroll.
    const logEl = app.querySelector("#log") as HTMLElement | null;
    if (logEl) logEl.scrollTop = logEl.scrollHeight;
    app.querySelector("#back")?.addEventListener("click", () => go(backTo));
    // Esc / Backspace / Right-click / wheel-down at bottom / a tap outside
    // the list returns to the story too.
    app.querySelector(".screen")?.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      go(backTo);
    });
    logEl?.addEventListener("wheel", (e) => {
      if (!logEl) return;
      const atBottom = logEl.scrollTop + logEl.clientHeight >= logEl.scrollHeight - 2;
      if (!atBottom) return;
      const dy = normalizeWheelDelta(e.deltaY, e.deltaMode);
      const now = performance.now();
      if (dy > 0 && wheelDirectionGesture(logWheelState, dy, now) === "down") {
        e.preventDefault();
        armWheelCooldown(now);
        go(backTo);
      }
    }, { passive: false });
    logEl?.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest("[data-log-voice]") as HTMLButtonElement | null;
      if (btn) {
        e.stopPropagation();
        const entry = save.log[Number(btn.dataset.logVoice)];
        const url = entry?.at ? logVoiceUrl(entry.at) : null;
        if (!url) return;
        if (previewPlayingUrl() === url) {
          stopPreviewAudio();
        } else {
          pauseLineVoice();
          playPreviewAudio(url, effectiveChannelGain(settings.allVol, settings.voiceVol), { onStop: syncLogVoiceButtons });
        }
        syncLogVoiceButtons();
        return;
      }
      if (e.target === logEl) go(backTo);
    });
    return;
  }
  if (screen === "settings") {
    const opacity = settings.windowOpacity ?? DEFAULT_WINDOW_OPACITY;
    app.innerHTML = `<div class="screen settings-screen">
      ${screenHead(t("settingsTitle"), t("settingsSub"))}
      <nav class="settings-nav" aria-label="${escapeAttr(t("settingsTitle"))}"></nav>
      <div class="settings">
        <section class="settings-group" id="settings-language">
          <h3>${escapeHtml(t("settingsLanguageGroup"))}</h3>
          <label class="setting">
            <span class="setting-label">${escapeHtml(t("settingsUiLang"))}<small>${escapeHtml(t("settingsUiLangDesc"))}</small></span>
            <select id="uilang">
              ${UI_LANGS.map((u) => `<option value="${escapeAttr(u.id)}" ${u.id === settings.uiLang ? "selected" : ""}>${escapeHtml(u.name)}</option>`).join("")}
            </select>
          </label>
          ${translations.length > 1 ? `
          <label class="setting">
            <span class="setting-label">${escapeHtml(t("settingsGameLang"))}<small>${escapeHtml(t("settingsGameLangDesc"))}</small></span>
            <select id="txsel">
              ${translations.map((tx) => `<option value="${escapeAttr(tx.id)}" ${tx.id === activeTranslation ? "selected" : ""}>${escapeHtml((tx.name ?? tx.id) + (tx.label ? " — " + tx.label : ""))}</option>`).join("")}
            </select>
          </label>
          ${(() => { const cur = translations.find((tx) => tx.id === activeTranslation); return cur?.repo ? `<p class="setting-note">${escapeHtml(cur.desc ?? "")} <a href="${escapeAttr(cur.repo)}" target="_blank" rel="noopener noreferrer">${escapeHtml(t("settingsSourceRepo"))}</a></p>` : cur?.desc ? `<p class="setting-note">${escapeHtml(cur.desc)}</p>` : ""; })()}` : ""}
        </section>
        <section class="settings-group" id="settings-reading">
          <h3>${escapeHtml(t("settingsReadingGroup"))}</h3>
          <label class="setting">
            <span class="setting-label">${escapeHtml(t("settingsTextSize"))}<small>${escapeHtml(t("settingsTextSizeDesc"))}</small></span>
            <span class="range-row"><input type="range" id="fs" min="14" max="26" value="${settings.fontSize}"><span class="range-out" id="fs-val">${settings.fontSize}px</span></span>
          </label>
          <label class="setting">
            <span class="setting-label">${escapeHtml(t("settingsTextSpeed"))}<small>${escapeHtml(t("settingsTextSpeedDesc"))}</small></span>
            <span class="range-row"><input type="range" id="ts" min="0" max="120" step="5" value="${settings.textSpeed}"> <span class="range-out" id="ts-val">${settings.textSpeed === 0 ? escapeHtml(t("instant")) : t("cps", { n: settings.textSpeed })}</span></span>
          </label>
          <label class="setting">
            <span class="setting-label">${escapeHtml(t("settingsAutoDelay"))}<small>${escapeHtml(t("settingsAutoDelayDesc"))}</small></span>
            <span class="range-row"><input type="range" id="ad" min="0" max="8000" step="500" value="${settings.autoDelay}"> <span class="range-out" id="ad-val">${settings.autoDelay === 0 ? escapeHtml(t("off")) : t("delaySec", { n: settings.autoDelay / 1000 })}</span></span>
          </label>
          <label class="setting">
            <span class="setting-label">${escapeHtml(t("settingsSkipRead"))}<small>${escapeHtml(t("settingsSkipReadDesc"))}</small></span>
            <input type="checkbox" id="sr" ${settings.skipRead ? "checked" : ""}>
          </label>
          <label class="setting">
            <span class="setting-label">${escapeHtml(t("settingsOpacity"))}</span>
            <span class="range-row"><input type="range" id="opacity" min="20" max="100" step="5" value="${opacity}"><span class="range-out" id="opacity-val">${t("pct", { n: opacity })}</span></span>
          </label>
          <div class="reading-sample">${escapeHtml(t("settingsSample"))}</div>
        </section>

        <section class="settings-group" id="settings-audio">
          <h3>${escapeHtml(t("settingsAudioGroup"))}</h3>
          <label class="setting">
            <span class="setting-label">${escapeHtml(t("settingsMasterVol"))}<small>${escapeHtml(t("settingsMasterVolDesc"))}</small></span>
            <span class="range-row"><input type="range" id="mv" min="0" max="100" value="${Math.round(settings.allVol * 100)}"> <span class="range-out" id="mv-val">${t("pct", { n: Math.round(settings.allVol * 100) })}</span></span>
          </label>
          <label class="setting">
            <span class="setting-label">${escapeHtml(t("settingsVoiceVol"))}<small>${escapeHtml(t("settingsVoiceVolDesc"))}</small></span>
            <span class="range-row"><input type="range" id="vv" min="0" max="100" value="${Math.round(settings.voiceVol * 100)}"> <span class="range-out" id="vv-val">${t("pct", { n: Math.round(settings.voiceVol * 100) })}</span></span>
          </label>
          <label class="setting">
            <span class="setting-label">${escapeHtml(t("settingsSeVol"))}<small>${escapeHtml(t("settingsSeVolDesc"))}</small></span>
            <span class="range-row"><input type="range" id="sv" min="0" max="100" value="${Math.round(settings.seVol * 100)}"> <span class="range-out" id="sv-val">${t("pct", { n: Math.round(settings.seVol * 100) })}</span></span>
          </label>
          <label class="setting">
            <span class="setting-label">${escapeHtml(t("settingsBgmVol"))}<small>${escapeHtml(t("settingsBgmVolDesc"))}</small></span>
            <span class="range-row"><input type="range" id="bv" min="0" max="100" value="${Math.round(settings.bgmVol * 100)}"> <span class="range-out" id="bv-val">${t("pct", { n: Math.round(settings.bgmVol * 100) })}</span></span>
          </label>
          <label class="setting">
            <span class="setting-label">${escapeHtml(t("settingsMovieQuality"))}<small>${escapeHtml(t("settingsMovieQualityDesc"))}</small></span>
            <select id="mq">
              <option value="0" ${settings.movieQuality === 0 ? "selected" : ""}>${escapeHtml(t("movieQualityHigh"))}</option>
              <option value="2" ${settings.movieQuality === 2 ? "selected" : ""}>${escapeHtml(t("movieQualityMed"))}</option>
              <option value="1" ${settings.movieQuality === 1 ? "selected" : ""}>${escapeHtml(t("movieQualityLow"))}</option>
            </select>
          </label>
          <label class="setting">
            <span class="setting-label">${escapeHtml(t("eroVoiceTitle"))}<small>${escapeHtml(t("eroVoiceDesc"))}</small></span>
            <input type="checkbox" id="ev" ${settings.eroVoice ? "" : "checked"}>
          </label>
        </section>

        <section class="settings-group" id="settings-flow">
          <h3>${escapeHtml(t("flowGroup"))}</h3>
          <label class="setting">
            <span class="setting-label">${escapeHtml(t("spoilerTitle"))}<small>${escapeHtml(t("spoilerDesc"))}</small></span>
            <input type="checkbox" id="sp" ${settings.spoiler ? "checked" : ""}>
          </label>
          <label class="setting">
            <span class="setting-label">${escapeHtml(t("hideUnrevealedTitle"))}<small>${escapeHtml(t("hideUnrevealedDesc"))}</small></span>
            <input type="checkbox" id="hu" ${settings.hideUnrevealed ? "checked" : ""}>
          </label>
          <label class="setting">
            <span class="setting-label">${escapeHtml(t("unlockTitle"))}<small>${escapeHtml(t("unlockDesc"))}</small></span>
            <input type="checkbox" id="ul" ${settings.unlockAllChoices ? "checked" : ""}>
          </label>
          <label class="setting">
            <span class="setting-label">${escapeHtml(t("devTitle"))}<small>${escapeHtml(t("devDesc"))}</small></span>
            <input type="checkbox" id="dv" ${settings.dev ? "checked" : ""}>
          </label>
        </section>

        <section class="settings-group" id="settings-data">
          <h3>${escapeHtml(t("dataGroup"))}</h3>
          <p class="setting-note">${escapeHtml(t("backupNote"))}</p>
          <div class="save-row settings-backup-row">
            <button type="button" id="set-backup-exp" class="primary">${escapeHtml(t("exportBackup"))}</button>
            <button type="button" id="set-backup-imp-trigger">${escapeHtml(t("importBackupJson"))}</button>
            <input type="file" id="set-backup-imp" accept="application/json,.json" hidden>
          </div>
        </section>

        <section class="settings-group" id="settings-app">
          <h3>${escapeHtml(t("pwaGroup"))}</h3>
          ${pwaInstallBlock()}
          ${data.demo ? `<p class="setting-note">${escapeHtml(t("pwaDemoNoCache"))}</p>` : `
          <div class="pwa-status" id="pwa-cache-status"><span>${escapeHtml(t("pwaCheckingCache"))}</span></div>
          <div class="pwa-actions">
            <button type="button" id="pwa-cache-data">${escapeHtml(t("pwaCacheBtn"))}</button>
            <button type="button" id="pwa-cache-clear">${escapeHtml(t("pwaClearCacheBtn"))}</button>
          </div>
          <div class="pwa-progress" id="pwa-cache-progress" hidden aria-hidden="true"><i></i></div>
          <p class="setting-note">${escapeHtml(t("pwaCacheNote"))}</p>`}
        </section>

        <section class="settings-group" id="settings-controls">
          <h3>${escapeHtml(t("controlsGroup"))}</h3>
          <dl class="controls-list">
            <div class="control-row">
              <dt>${escapeHtml(t("ctlAdvance"))}</dt>
              <dd>${kbds(t("kbdClick"), "Enter", "Space", "PgDn", t("kbdScrollDown"))}</dd>
            </div>
            <div class="control-row">
              <dt>${escapeHtml(t("ctlHide"))}</dt>
              <dd>${kbds("H", "Esc", "Backspace", t("kbdRightClick"), t("kbdMiddleClick"))}</dd>
            </div>
            <div class="control-row">
              <dt>${escapeHtml(t("ctlSkip"))}</dt>
              <dd>${t("ctlSkipDesc", { ctrl: kbds("Ctrl"), hold: t("kbdHold"), shift: kbds("Shift"), toggle: t("kbdToggle") })}</dd>
            </div>
            <div class="control-row">
              <dt>${escapeHtml(t("ctlBacklog"))}</dt>
              <dd>${t("ctlBacklogDesc", { open: kbds(t("kbdScrollUp"), "PgUp"), close: kbds("Esc", "Backspace", t("kbdRightClick")), end: kbds(t("kbdScrollDown")) })}</dd>
            </div>
            <div class="control-row">
              <dt>${escapeHtml(t("ctlChoices"))}</dt>
              <dd>${t("ctlChoicesDesc", { range: `${kbds("1")}–${kbds("9")}`, arrows: kbds("↑", "↓"), enter: kbds("Enter") })}</dd>
            </div>
            <div class="control-row">
              <dt>${escapeHtml(t("ctlMovie"))}</dt>
              <dd>${t("ctlMovieDesc", { esc: kbds("Esc"), hud: t("kbdRevealHud"), m: kbds("M"), mute: t("kbdMute"), c: kbds("C"), subs: t("kbdSubtitles") })}</dd>
            </div>
            <div class="control-row">
              <dt>${escapeHtml(t("ctlFullscreen"))}</dt>
              <dd>${kbds("Alt")} + ${kbds("Enter")} ${escapeHtml(t("kbdOrF11"))}</dd>
            </div>
            <div class="control-row">
              <dt>${escapeHtml(t("ctlMenus"))}</dt>
              <dd>${kbds("Esc", "Backspace")} ${escapeHtml(t("kbdBack"))} · ${escapeHtml(t("kbdAlsoBacklog"))}</dd>
            </div>
            <div class="control-row">
              <dt>${escapeHtml(t("ctlTouch"))}</dt>
              <dd>${t("ctlTouchDesc", { tap: kbds(t("kbdTap")), hold: kbds(t("kbdHold")), log: kbds(t("kbdSwipeLog")), hide: kbds(t("kbdSwipeHide")), adv: kbds(t("kbdSwipeAdvance")) })}</dd>
            </div>
          </dl>
        </section>
      </div>
      <button class="back" id="back">${escapeHtml(t("back"))}</button>
    </div>`;
    // Switch groups in place: changing tabs must not restart a cache
    // download, replace a file input, or discard the current controls.
    const nav = app.querySelector<HTMLElement>(".settings-nav")!;
    const buttons = new Map<HTMLElement, HTMLButtonElement>();
    const selectSection = (section: string) => {
      settingsSection = section;
      for (const [group, button] of buttons) {
        const active = group.id === `settings-${section}`;
        group.hidden = !active;
        button.setAttribute("aria-pressed", String(active));
      }
    };
    for (const section of ["reading", "audio", "language", "flow", "data", "app", "controls"]) {
      const group = app.querySelector<HTMLElement>(`#settings-${section}`)!;
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = group.querySelector("h3")!.textContent;
      button.setAttribute("aria-controls", group.id);
      button.onclick = () => selectSection(section);
      buttons.set(group, button);
      nav.append(button);
    }
    selectSection(settingsSection);
    app.querySelectorAll<HTMLInputElement>('.settings input[type="range"]').forEach((slider) => {
      const syncFill = () => {
        const fraction = (slider.valueAsNumber - Number(slider.min)) / (Number(slider.max) - Number(slider.min));
        slider.style.setProperty("--fill", `${100 * fraction}%`);
      };
      syncFill();
      slider.addEventListener("input", syncFill);
    });
    const windowOpacity = app.querySelector<HTMLInputElement>("#opacity")!;
    windowOpacity.oninput = () => {
      settings.windowOpacity = clampWindowOpacity(windowOpacity.value);
      app.querySelector("#opacity-val")!.textContent = t("pct", { n: settings.windowOpacity });
      persistSettings();
      applySettings();
    };
    const uilang = app.querySelector("#uilang") as HTMLSelectElement | null;
    if (uilang) {
      uilang.onchange = () => {
        changeUiLang(uilang.value as UiLang);
      };
    }
    const txsel = app.querySelector("#txsel") as HTMLSelectElement | null;
    if (txsel) {
      txsel.onchange = () => {
        markTranslationPicked();
        settings.translation = txsel.value;
        persistSettings();
        // The alternate script set is fetched at boot; a reload applies it.
        location.reload();
      };
    }
    const sp = app.querySelector("#sp") as HTMLInputElement;
    sp.onchange = () => {
      settings.spoiler = sp.checked;
      persistSettings();
    };
    const hu = app.querySelector("#hu") as HTMLInputElement;
    hu.onchange = () => {
      settings.hideUnrevealed = hu.checked;
      persistSettings();
    };
    const ul = app.querySelector("#ul") as HTMLInputElement;
    ul.onchange = () => {
      settings.unlockAllChoices = ul.checked;
      router.setUnlockAllChoices(settings.unlockAllChoices);
      persistSettings();
    };
    const dv = app.querySelector("#dv") as HTMLInputElement;
    dv.onchange = () => {
      settings.dev = dv.checked;
      persistSettings();
    };
    const sr = app.querySelector("#sr") as HTMLInputElement;
    sr.onchange = () => {
      settings.skipRead = sr.checked;
      persistSettings();
    };
    const fs = app.querySelector("#fs") as HTMLInputElement;
    fs.oninput = () => {
      settings.fontSize = clampFont(Number(fs.value));
      const out = app.querySelector("#fs-val");
      if (out) out.textContent = `${settings.fontSize}px`;
      persistSettings();
      applySettings();
    };
    const ts = app.querySelector("#ts") as HTMLInputElement;
    ts.oninput = () => {
      settings.textSpeed = Number(ts.value);
      persistSettings();
      // Update the readout in place: a full render() replaces the slider
      // node mid-drag, which cancels the drag after the first step.
      const out = app.querySelector("#ts-val");
      if (out) out.textContent = settings.textSpeed === 0 ? t("instant") : t("cps", { n: settings.textSpeed });
    };
    const ad = app.querySelector("#ad") as HTMLInputElement;
    ad.oninput = () => {
      settings.autoDelay = Number(ad.value);
      persistSettings();
      const out = app.querySelector("#ad-val");
      if (out) out.textContent = settings.autoDelay === 0 ? t("off") : t("delaySec", { n: settings.autoDelay / 1000 });
    };
    const mv = app.querySelector("#mv") as HTMLInputElement;
    mv.oninput = () => {
      settings.allVol = Number(mv.value) / 100;
      syncAudioGains();
      const out = app.querySelector("#mv-val");
      if (out) out.textContent = t("pct", { n: Math.round(settings.allVol * 100) });
      persistSettings();
    };
    const vv = app.querySelector("#vv") as HTMLInputElement;
    vv.oninput = () => {
      settings.voiceVol = Number(vv.value) / 100;
      syncAudioGains();
      const out = app.querySelector("#vv-val");
      if (out) out.textContent = t("pct", { n: Math.round(settings.voiceVol * 100) });
      persistSettings();
    };
    const sv = app.querySelector("#sv") as HTMLInputElement;
    sv.oninput = () => {
      settings.seVol = Number(sv.value) / 100;
      syncAudioGains();
      const out = app.querySelector("#sv-val");
      if (out) out.textContent = t("pct", { n: Math.round(settings.seVol * 100) });
      persistSettings();
    };
    const bv = app.querySelector("#bv") as HTMLInputElement;
    bv.oninput = () => {
      settings.bgmVol = Number(bv.value) / 100;
      syncAudioGains();
      const out = app.querySelector("#bv-val");
      if (out) out.textContent = t("pct", { n: Math.round(settings.bgmVol * 100) });
      persistSettings();
    };
    const mq = app.querySelector("#mq") as HTMLSelectElement | null;
    if (mq) {
      mq.onchange = () => {
        const q = Number(mq.value);
        settings.movieQuality = q === 1 || q === 2 ? q : 0;
        persistSettings();
      };
    }
    const ev = app.querySelector("#ev") as HTMLInputElement;
    ev.onchange = () => {
      // Checkbox is the original "female voices only" choice; the stored
      // flag is eroVoice=true for normal playback.
      settings.eroVoice = !ev.checked;
      persistSettings();
    };
    app.querySelector("#set-backup-exp")?.addEventListener("click", () => {
      exportFullBackupAction({
        demo: data.demo,
        profile,
        notify,
      });
    });
    const setImp = app.querySelector("#set-backup-imp") as HTMLInputElement | null;
    const importButton = app.querySelector<HTMLButtonElement>("#set-backup-imp-trigger");
    if (importButton) importButton.disabled = router.replay !== 0;
    importButton?.addEventListener("click", () => { if (!router.replay) setImp?.click(); });
    setImp?.addEventListener("change", () => {
      const f = setImp.files?.[0];
      setImp.value = "";
      if (!f || router.replay) return;
      handleJsonImportFile(
        f,
        {
          router,
          demo: data.demo,
          profile,
          onLoad: loadSaveIntoGame,
          onBackupRestored: handleBackupRestored,
          notify,
        },
        () => render(),
      );
    });
    // App & offline: the install/update action and the text-only story
    // cache. Both are optional capabilities; a browser without them simply
    // shows no button.
    app.querySelector("#pwa-install")?.addEventListener("click", () => {
      void promptInstall().then((outcome) => {
        if (outcome === "accepted") notify(t("pwaInstalling"));
        render();
      });
    });
    app.querySelector("#pwa-update")?.addEventListener("click", () => {
      // Activates the waiting worker and reloads once it controls the page.
      void applyServiceWorkerUpdate();
    });
    if (!data.demo) {
      const setCacheBar = (pct: number, opts?: { show?: boolean; done?: boolean }) => {
        const prog = app.querySelector("#pwa-cache-progress") as HTMLElement | null;
        const bar = prog?.querySelector("i") as HTMLElement | null;
        if (!prog || !bar) return;
        const show = opts?.show ?? true;
        prog.hidden = !show;
        prog.setAttribute("aria-hidden", String(!show));
        prog.classList.toggle("done", !!opts?.done);
        bar.style.width = `${pct}%`;
      };
      const syncCacheControls = () => {
        const btn = app.querySelector("#pwa-cache-data") as HTMLButtonElement | null;
        const clear = app.querySelector("#pwa-cache-clear") as HTMLButtonElement | null;
        const status = app.querySelector("#pwa-cache-status") as HTMLElement | null;
        const running = cacheRun !== null;
        if (btn) btn.textContent = running ? t("pwaCancelCache") : t("pwaCacheBtn");
        if (clear) clear.disabled = running;
        if (running && cacheRunProgress) {
          const p = cacheRunProgress;
          const pct = p.total > 0 ? Math.round((p.done / p.total) * 100) : 0;
          setCacheBar(pct, { show: true, done: false });
          if (status) status.innerHTML = `<span>${escapeHtml(t("pwaCachingProgress", { done: p.done, total: p.total }))}</span>`;
        }
      };
      const applyCacheStats = async () => {
        if (cacheRun) {
          syncCacheControls();
          return;
        }
        const status = app.querySelector("#pwa-cache-status") as HTMLElement | null;
        if (!status) return;
        const stats = await getOfflineCacheStats();
        const liveStatus = app.querySelector("#pwa-cache-status") as HTMLElement | null;
        if (!liveStatus || cacheRun) return;
        if (!stats.supported) {
          liveStatus.innerHTML = `<span class="pwa-warn">${escapeHtml(t("pwaUnsupported"))}</span>`;
        } else if (stats.cachedCount === 0) {
          liveStatus.innerHTML = `<span>${escapeHtml(t("pwaNoneCached"))}</span>`;
        } else {
          const usage = stats.usageBytes !== null
            ? (stats.quotaBytes !== null
              ? t("pwaUsageQuotaPart", { used: formatBytes(stats.usageBytes), quota: formatBytes(stats.quotaBytes) })
              : t("pwaUsagePart", { used: formatBytes(stats.usageBytes) }))
            : "";
          const kept = stats.persisted ? t("pwaPersistedPart") : "";
          liveStatus.innerHTML = `${t("pwaCachedFiles", { n: `<b class="pwa-ok">${stats.cachedCount}</b>` })}${escapeHtml(usage)}${escapeHtml(kept)}`;
        }
      };

      const cacheBtn = app.querySelector("#pwa-cache-data") as HTMLButtonElement | null;
      const clearBtn = app.querySelector("#pwa-cache-clear") as HTMLButtonElement | null;

      cacheBtn?.addEventListener("click", () => {
        if (cacheRun) {
          cacheRun.abort();
          return;
        }
        const urls = collectStoryDataUrls(
          packBase,
          data.scenarios.map((s) => s.script),
          overlayTranslationId(translations, activeTranslation),
          { bundled: data.bundled },
        );
        const run = new AbortController();
        cacheRun = run;
        cacheRunProgress = { done: 0, total: urls.length, cached: 0, failed: 0 };
        syncCacheControls();
        void cacheStoryDataForOffline(urls, {
          signal: run.signal,
          onProgress: (p: OfflineCacheProgress) => {
            if (cacheRun !== run) return;
            cacheRunProgress = p;
            syncCacheControls();
          },
        }).then(async (result) => {
          if (cacheRun === run) {
            cacheRun = null;
            cacheRunProgress = null;
          }
          syncCacheControls();
          if (result.aborted) {
            setCacheBar(0, { show: false, done: false });
            notify(t("pwaCacheCancelled"));
          } else if (result.cached === 0) {
            setCacheBar(0, { show: false, done: false });
            notify(t("pwaCacheFailed"));
          } else {
            setCacheBar(100, { show: true, done: true });
            notify(t("pwaCacheDone", { n: result.cached }));
          }
          await applyCacheStats();
        });
      });
      clearBtn?.addEventListener("click", () => {
        if (cacheRun) return;
        void clearOfflineDataCache().then(async (ok) => {
          setCacheBar(0, { show: false, done: false });
          notify(ok ? t("pwaClearDone") : t("pwaClearFail"));
          await applyCacheStats();
        });
      });
      syncCacheControls();
      void applyCacheStats();
    }
    app.querySelector("#back")?.addEventListener("click", () => go(backTo));
    return;
  }
}

function logVoiceUrl(at: { script: string; event: number }): string | null {
  // Mirror the reader's voice lookup exactly: an explicit table entry wins
  // (string = exact manifest key, number = legacy BNR line id); a table hit
  // with no event entry means unvoiced; a script with no table at all falls
  // back to the event's comma token, which is how 32/221 scripts still play
  // voices in the reader.
  const table = data.voicemap?.map[at.script];
  if (table) {
    const mapped = table[String(at.event)];
    if (mapped === undefined) return null;
    if (typeof mapped === "string") return voiceUrlByKey(mapped, chapterOfScript(at.script));
    if (typeof mapped === "number") {
      return voiceUrl(at.script, mapped, chapterOfScript(at.script));
    }
    return null;
  }
  const ev = router.at({ script: at.script, event: at.event });
  if (!ev || (ev.t !== "say" && ev.t !== "narrate")) return null;
  return voiceUrl(at.script, ev.tok, chapterOfScript(at.script));
}

/** Stop the reader's line voice (WaitVoice waiters, packed fetches, and audio
 * element) cleanly so backlog preview never leaves a stale VW(0) waiter. */
function pauseLineVoice(): void {
  stopLineVoice();
}

function syncLogVoiceButtons(): void {
  const current = previewPlayingUrl();
  app.querySelectorAll<HTMLButtonElement>("[data-log-voice]").forEach((btn) => {
    const entry = save.log[Number(btn.dataset.logVoice)];
    const url = entry?.at ? logVoiceUrl(entry.at) : null;
    const on = !!url && current === url;
    btn.textContent = on ? "■" : "▶";
    btn.setAttribute("aria-pressed", String(on));
    btn.setAttribute("aria-label", on ? t("stopVoiceAria") : t("playVoiceAria"));
  });
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

boot().catch((err) => {
  console.error("[wa2] boot failed", err);
  const msg = err instanceof Error ? err.message : String(err);
  const retry = new URL(location.href);
  retry.searchParams.delete("pack");
  app.innerHTML = `<div class="screen">
    ${screenHead(t("bootFailTitle"), t("bootFailSub"))}
    <p class="dim">${escapeHtml(msg)}</p>
    <a class="back" href="${escapeAttr(retry.href)}">${escapeHtml(t("bootRetryDemo"))}</a>
  </div>`;
});
