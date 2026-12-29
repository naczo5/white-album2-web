// Save/Load screen: localStorage slots, full browser backups, single-save
// JSON import/export, and native PC `.sav` / `Sys.sav` import.

import {
  SLOTS_PER_PAGE,
  SLOT_COUNT,
  SLOT_PAGES,
  backupFilename,
  backupSummaryParts,
  buildFullBackup,
  clearProfile,
  deleteSlot,
  download,
  findFirstEmptySlot,
  formatBytes,
  getBrowserStorage,
  parseJsonImport,
  readAutosave,
  readAutosaveChecked,
  readNativeImportsFromStorage,
  readProfile,
  readQuicksave,
  readQuicksaveChecked,
  readSlotChecked,
  restoreFullBackup,
  saveFilename,
  serialize,
  serializeBackup,
  storageSummary,
  writeAutosave,
  writeLastBackupAt,
  writeNativeImportsToStorage,
  writeProfile,
  writeQuicksave,
  writeSlot,
  type BackupSummaryPart,
  type CheckedSaveResult,
  type RestoreBackupResult,
} from "../engine/save";
import { chapterOfScript, type Router } from "../engine/router";
import { findNativeCandidates, nativeToSave, parseNativeFile, type NativePosition, type NativeSave, NATIVE_SYS_SIZE } from "../engine/native-save";
import {
  SYS_SIZE,
  buildSysProfile,
  countGalleryRows,
  mergeSysProfile,
  parseSysSave,
} from "../engine/sys-save";
import { activeExecutedRanges, getReadKeys, ingestReadKeys, resolveStageImage, resolveStageOverlay } from "./reader";
import { sceneLabel } from "./flowchart";
import { t, type UiKey } from "./i18n";
import type { BnrData, FlowData, FullBackupData, NativePosData, SaveData, Scenario, SysProfile, SysSlotsTable } from "../engine/types";

/** Engine backup parts → display words. The summary itself lives in
 * `engine/save.ts` so there is exactly one implementation. */
const SUMMARY_KEYS: Record<BackupSummaryPart["kind"], UiKey> = {
  slots: "partSlots",
  autosave: "partAutosave",
  quicksave: "partQuick",
  profile: "partProfile",
  read: "partRead",
  native: "partNative",
  settings: "partSettings",
};

/** Localized backup summary, built from the engine's structural parts. */
function localizedSummaryParts(backup: FullBackupData): string[] {
  return backupSummaryParts(backup).map((part) => {
    const key = SUMMARY_KEYS[part.kind];
    return "n" in part
      ? t(key, { n: part.n.toLocaleString("en-US") })
      : t(key);
  });
}

/** Engine restore-failure ids (`"settings"`, `"slot 03"`, …) → display words. */
const FAILED_KEYS: Record<string, UiKey> = {
  "settings": "failSettings",
  "global profile": "failProfile",
  "autosave": "failAutosave",
  "quick save": "failQuick",
  "read history": "failRead",
  "imported PC saves": "failNative",
};

function localizedFailedParts(failed: readonly string[]): string[] {
  return failed.map((id) => {
    const slot = /^slot (\d+)$/.exec(id);
    if (slot) return t("failSlot", { id: slot[1] });
    const key = FAILED_KEYS[id];
    return key ? t(key) : id;
  });
}

export const MAX_JSON_IMPORT_BYTES = 25 * 1024 * 1024;

export interface BackupRestoredInfo {
  /** True when the restored settings specify a different available translation
   * that takes effect after a page reload. */
  translationChanged?: boolean;
}

export interface AlternateTranslationSource {
  id: string;
  label?: string;
  loadScript(scriptId: string): Promise<Scenario | null>;
}

export interface SaveHooks {
  /** Used to resolve native save script ids and line text. */
  router: Router;
  save: SaveData;
  onLoad(s: SaveData): void;
  onBack(): void;
  notify(msg: string): void;
  /** Whether the active build is the asset-free demo. */
  demo?: boolean;
  /** `Sys.sav` slot map (absent = system saves are recognized but skipped). */
  sysSlots?: SysSlotsTable;
  /** Flow nodes: needed to map choice bitmasks onto node ids. */
  flow?: FlowData;
  /** Presentation records, for calendar dates in slot scene labels. */
  bnr?: BnrData | null;
  /** Global profile currently stored (read lines, endings, unlocks). */
  profile?: SysProfile | null;
  /** Developer mode: display raw script:event ids in slot/import rows. */
  dev?: boolean;
  /** `.bnr` label anchors (`GameData.nativePos`): ranks imported native
   * saves by their exact ScriptPos instead of line text alone. */
  nativePos?: NativePosData | null;
  /** Lazy loader for the import-only `.bnr` anchors; called on the first
   * native import when `nativePos` is null (boot does not fetch the file). */
  loadNativePos?: () => Promise<NativePosData | null>;
  /** Alternate script translations in this pack so native `.sav` files from
   * another translation can still resolve to the shared script spine. */
  altTranslations?: AlternateTranslationSource[];
  /** Called after an import/removal so callers can repaint and re-sync. */
  onProfileChange?(p: SysProfile | null): void;
  /** Called after a full backup is written to storage so callers can sync
   * live profile, read set, settings, and in-memory autosave without leaving
   * the Save / Load screen. */
  onBackupRestored?(backup: FullBackupData, result: RestoreBackupResult): BackupRestoredInfo | void;
}

export type SysImportResult =
  | {
    ok: false;
    reason: "truncated" | "unreadable";
    size: number;
    /** How many slots the table says a full `Sys.sav` occupies. */
    expected: number;
  }
  | {
    ok: true;
    profile: SysProfile;
    readKeys: string[];
    /** The run save after the monotonic visited/endings union. */
    save: SaveData;
    /** Read lines this import added to the browser read set. */
    addedReadKeys: number;
    /** The global profile reached `localStorage` (false = quota/denied). */
    profileSaved: boolean;
    /** The imported read lines reached `localStorage`. */
    readKeysPersisted: boolean;
    gainedVisited: number;
    gainedEndings: number;
    /** The run gained visited/endings entries (autosave refreshed). */
    gained: boolean;
  };

/** In-place union of global progress into the active run. Only the two
 * global arrays grow: position, backlog, flags and picks keep describing
 * *where the player is*, which a `Sys.sav` says nothing about. */
export function applyProfileToRun(save: SaveData, profile: SysProfile | null): boolean {
  if (!profile) return false;
  let gained = false;
  for (const s of profile.visited) {
    if (save.visited.includes(s)) continue;
    save.visited.push(s);
    gained = true;
  }
  for (const e of profile.endings) {
    if (save.endings.includes(e)) continue;
    save.endings.push(e);
    gained = true;
  }
  return gained;
}

/** Parse + merge one `Sys.sav` buffer and persist the global profile.
 *
 * `Sys.sav` carries no reading position at all: this only ever adds read
 * lines, visited scripts, high-confidence endings, seen choices and the
 * gallery/music/movie bands to the stored profile and to the read set. */
export function importSysSave(
  buffer: ArrayBuffer,
  fileName: string,
  table: SysSlotsTable,
  router: Router,
  flow: FlowData,
  save: SaveData,
  storage: Storage | null = getBrowserStorage(),
): SysImportResult {
  if (buffer.byteLength < SYS_SIZE) {
    // A short file is a truncated copy, not a different save: say so with
    // the two sizes so the caller's message can be exact.
    return { ok: false, reason: "truncated", size: buffer.byteLength, expected: SYS_SIZE };
  }
  const sys = parseSysSave(buffer, table);
  if (!sys) {
    return { ok: false, reason: "unreadable", size: buffer.byteLength, expected: SYS_SIZE };
  }
  const built = buildSysProfile(sys, table, router, flow, fileName);
  const existing = readProfile(storage);
  const profile = mergeSysProfile(existing, built.profile);
  // Both writes can fail independently (quota): report each one instead of
  // claiming a durable import that a reload will not see.
  const profileSaved = writeProfile(storage, profile);
  // Seed from the *merged* profile: if the browser read set was cleared but
  // the profile survived, re-importing Sys.sav restores those lines too.
  const readRes = ingestReadKeys(profile.readKeys);
  const addedReadKeys = readRes.added;
  const beforeVisited = save.visited.length;
  const beforeEndings = save.endings.length;
  // The live run object keeps its identity; only the two global arrays grow.
  applyProfileToRun(save, profile);
  const gainedVisited = save.visited.length - beforeVisited;
  const gainedEndings = save.endings.length - beforeEndings;
  const gained = gainedVisited > 0 || gainedEndings > 0;
  // The active run gained global entries; refresh the autosave copy so a
  // reload keeps the wider visited/endings sets. Position and backlog are
  // untouched by construction (applyProfileToRun only pushes into arrays).
  if (gained) writeAutosave(storage, save);
  return {
    ok: true,
    profile,
    readKeys: built.readKeys,
    save,
    addedReadKeys,
    profileSaved,
    readKeysPersisted: readRes.persisted,
    gainedVisited,
    gainedEndings,
    gained,
  };
}

/** Validate and place a single imported JSON save into the first empty manual
 * slot without jumping straight into the reader or clobbering autosave. */
export function importSingleSaveIntoSlot(
  save: SaveData,
  router: Router,
  storage: Storage | null = getBrowserStorage(),
):
  | { ok: true; slot: number }
  | { ok: false; reason: "unknown-script" | "out-of-bounds" | "slots-full" | "storage-full" } {
  const sc = router.scripts.get(save.position.script);
  if (!sc) return { ok: false, reason: "unknown-script" };
  if (save.position.event >= sc.events.length) return { ok: false, reason: "out-of-bounds" };
  if (!storage) return { ok: false, reason: "storage-full" };
  const slot = findFirstEmptySlot(storage);
  if (slot < 0) return { ok: false, reason: "slots-full" };
  if (!writeSlot(storage, slot, save, { preserveUpdatedAt: true })) {
    return { ok: false, reason: "storage-full" };
  }
  return { ok: true, slot };
}

/** Human-readable result banner for a full-backup restore. Never claims a
 * clean restore when browser storage refused any section. */
export function formatBackupRestoreMessage(
  result: RestoreBackupResult,
  info?: BackupRestoredInfo,
): string {
  const parts: string[] = [];
  if (result.counts.slots > 0) {
    parts.push(t("partSlots", { n: result.counts.slots }));
  }
  if (result.counts.autosave) parts.push(t("partAutosave"));
  if (result.counts.quicksave) parts.push(t("partQuick"));
  if (result.counts.profile) parts.push(t("partProfile"));
  if (result.counts.readKeys > 0) {
    parts.push(t("partRead", { n: result.counts.readKeys.toLocaleString("en-US") }));
  }
  if (result.counts.nativeImports > 0) {
    parts.push(t("partNative", { n: result.counts.nativeImports }));
  }
  if (!result.failed.includes("settings")) parts.push(t("partSettings"));

  const base = parts.length > 0
    ? t("restoredWith", { parts: parts.join(t("listSep")) })
    : t("restoredFull");
  const extras: string[] = [];
  if (!result.ok) {
    extras.push(t("refused", { list: localizedFailedParts(result.failed).join(t("listSep")) }));
  }
  if (info?.translationChanged) {
    extras.push(t("reloadTranslation"));
  }
  const tail = extras.length > 0 ? `${t("clauseSep")}${extras.join(t("clauseSep"))}` : "";
  return `${base}${tail}${t("sentenceEnd")}`;
}

/** Build and download a complete browser backup (all slots, autosave, quick
 * save, global profile, read lines, imported PC saves, and settings). */
export function exportFullBackupAction(opts: {
  demo?: boolean;
  profile?: SysProfile | null;
  autosaveOverride?: SaveData | null;
  notify: (msg: string) => void;
}): FullBackupData {
  const storage = getBrowserStorage();
  const extraReadKeys = getReadKeys();
  const { backup, corruptSkipped } = buildFullBackup(storage, {
    demo: opts.demo,
    autosaveOverride: opts.autosaveOverride,
    profileOverride: opts.profile ?? null,
    extraReadKeys,
  });
  download(backupFilename(backup.exportedAt), serializeBackup(backup));
  writeLastBackupAt(storage, backup.exportedAt);
  const parts = localizedSummaryParts(backup);
  opts.notify(corruptSkipped.length > 0
    ? t("exportedFullSkipped", {
      parts: parts.join(t("listSep")),
      list: localizedFailedParts(corruptSkipped).join(t("listSep")),
    })
    : t("exportedFull", { parts: parts.join(t("listSep")) }));
  return backup;
}

function nativeRouteVariants(
  scripts: ReadonlyMap<string, unknown>,
  native: Pick<NativeSave, "script" | "route">,
): string[] {
  const base = native.script;
  const route = native.route.replace(/^0+/, "");
  const variants: string[] = [];
  if (route) {
    for (const id of scripts.keys()) {
      if (id !== base && id.startsWith(`${base}_`) &&
        (id.startsWith(`${base}_${native.route}`) || id.startsWith(`${base}_${route}`))) {
        variants.push(id);
      }
    }
  }
  return variants;
}

/** Prefer a route/variant script when the native save names one; fall back
 * to the base script. Returns every ambiguous line candidate so the user
 * can choose instead of silently landing in the wrong scene. `nativePos`
 * (.bnr label anchors) ranks duplicates by the save's own ScriptPos. */
export function nativeCandidates(
  router: Pick<Router, "scripts">,
  native: NativeSave,
  nativePos?: NativePosData | null,
): NativePosition[] {
  const base = native.script;
  const variants = nativeRouteVariants(router.scripts, native);
  // A route variant wins only on an exact line match; a fuzzy/choice match
  // in a variant is not enough to move the user into another file. Collect
  // exact candidates from every matching variant instead of silently
  // choosing the first one.
  const exact: NativePosition[] = [];
  const seen = new Set<string>();
  for (const id of variants) {
    const scenario = router.scripts.get(id);
    if (!scenario) continue;
    for (const p of findNativeCandidates(native, scenario, nativePos)) {
      if (p.confidence !== "exact") continue;
      const key = `${p.script}:${p.event}`;
      if (seen.has(key)) continue;
      seen.add(key);
      exact.push(p);
    }
  }
  if (exact.length > 0) return exact;
  const scenario = router.scripts.get(base);
  return scenario ? findNativeCandidates(native, scenario, nativePos) : [];
}

function remapAltNativePositions(
  positions: NativePosition[],
  altScripts: ReadonlyMap<string, Scenario>,
  targetScripts: ReadonlyMap<string, Scenario>,
  defaultScript: string,
): NativePosition[] {
  const out: NativePosition[] = [];
  for (const p of positions) {
    const sid = p.script ?? defaultScript;
    const srcSc = altScripts.get(sid);
    const dstSc = targetScripts.get(sid);
    if (!srcSc || !dstSc || srcSc.events.length !== dstSc.events.length || p.event >= dstSc.events.length) {
      continue;
    }
    out.push(p);
  }
  return out;
}

/** Resolve a native `.sav` against the active translation first, then fall back
 * across any alternate pack translations so cross-translation imports work
 * without forcing the player to switch translations first. An exact or choice
 * match always wins over a fuzzy overlap match in the wrong translation. */
export async function findNativeCandidatesAcrossTranslations(
  router: Pick<Router, "scripts">,
  native: NativeSave,
  nativePos?: NativePosData | null,
  altTranslations?: AlternateTranslationSource[],
): Promise<{ positions: NativePosition[]; matchedTranslation?: string }> {
  const direct = nativeCandidates(router, native, nativePos);
  const directExact = direct.some((p) => p.confidence === "exact" || p.confidence === "choice");
  if (directExact || !altTranslations?.length) {
    return { positions: direct };
  }
  const candidateIds = [...new Set([...nativeRouteVariants(router.scripts, native), native.script])];
  let altFallback: { positions: NativePosition[]; matchedTranslation?: string } | null = null;
  for (const source of altTranslations) {
    const loaded = await Promise.all(
      candidateIds.map(async (id) => [id, await source.loadScript(id)] as const),
    );
    const altScripts = new Map<string, Scenario>();
    for (const [id, sc] of loaded) {
      if (sc) altScripts.set(id, sc);
    }
    if (altScripts.size === 0) continue;
    const hits = nativeCandidates({ scripts: altScripts }, native, nativePos);
    if (hits.length === 0) continue;
    const mapped = remapAltNativePositions(hits, altScripts, router.scripts, native.script);
    if (mapped.length === 0) continue;
    const label = source.label || source.id;
    if (mapped.some((p) => p.confidence === "exact" || p.confidence === "choice")) {
      return { positions: mapped, matchedTranslation: label };
    }
    if (!altFallback) {
      altFallback = { positions: mapped, matchedTranslation: label };
    }
  }
  if (direct.length > 0) return { positions: direct };
  return altFallback ?? { positions: [] };
}

const CHAPTER_LABEL: Record<string, () => string> = {
  intro: () => t("chIntro"),
  closing: () => t("chClosing"),
  coda: () => t("chCoda"),
  special: () => t("chSpecial"),
};

/** Human-readable story gates from a `Sys.sav` profile.
 *
 * Region C's gate slots are the engine's own unlock switches (see
 * `gateSlots` in `data/sys-slots.json`): a nonzero value means the gate was
 * passed at some point in that save.
 *  - `replay`      = a second playthrough was started -> New Game+ exists.
 *  - `codaEntered` = the third part was entered -> Coda is open.
 *  - `setsunaCc`   = the CC Setsuna ending cleared, which also opens Coda.
 *  - `ccClear`     = any CC ending cleared, which also opens Coda.
 *  - `codaClear`   = a Coda ending cleared.
 *  - `chiakiNormal`= the CC Chiaki normal end cleared, which unlocks her
 *                    true-end option.
 * Returns an empty list when no gate is set, so the caller can omit the
 * whole line instead of printing a row of zeros. */
export function profileGateLabels(gates: Record<string, number> | null | undefined): string[] {
  if (!gates) return [];
  const out: string[] = [];
  if ((gates.replay ?? 0) > 0) out.push(t("gateReplay"));
  // Three different saves can prove Coda is open (entered it, cleared the
  // Setsuna CC route, or cleared any CC ending): say it once.
  if ((gates.codaEntered ?? 0) > 0 || (gates.setsunaCc ?? 0) > 0 || (gates.ccClear ?? 0) > 0) {
    out.push(t("gateCodaUnlocked"));
  }
  if ((gates.codaClear ?? 0) > 0) out.push(t("gateCodaClear"));
  if ((gates.chiakiNormal ?? 0) > 0) out.push(t("gateChiaki"));
  return out;
}

function profileMovieLabel(profile: SysProfile): string {
  // Old imports used 0 for an unrelated slot. A real movie 0 has GFlag 200.
  const firstMovieSeen = (profile.gameFlags?.["200"] ?? 0) > 0;
  const count = profile.movies.filter(id => id !== 0 || firstMovieSeen).length;
  return t("profileStatMovies", { n: count });
}

export function profileCard(p: SysProfile, cgRows?: number[][]): string {
  const gallery = cgRows && cgRows.length > 0 ? countGalleryRows(new Set(p.cg), cgRows) : null;
  const imported = p.importedAt ? p.importedAt.slice(0, 16).replace("T", " ") : t("profileUnknown");
  // Gate flags are easy to lose in a stat strip; give them their own line
  // so a cleared Coda / Chiaki True route is actually visible.
  const gates = profileGateLabels(p.gates);
  const stats = [
    t("profileStatRead", { n: p.readKeys.length.toLocaleString("en-US") }),
    t("profileStatVisited", { n: p.visited.length }),
    t("profileStatEndings", { n: p.endings.length }),
    gallery ? t("profileStatGallery", { a: gallery.unlocked, b: gallery.total }) : t("profileStatGalleryN", { n: p.cg.length }),
    t("profileStatMusic", { n: p.music.length }),
    profileMovieLabel(p),
  ];
  const origin = p.fileName
    ? escapeHtml(t("profileOriginImported", { file: p.fileName, when: imported }))
    : escapeHtml(t("profileOriginBrowser", { when: imported }));
  return `<ol class="slots profile-card" id="profile-card"><li>
      <span class="slot-no">PRO</span>
      <span class="slot-main"><b>${escapeHtml(t("profileGroup"))}</b>
      <span>${origin}</span>
      <span>${escapeHtml(stats.join(" · "))}</span>
      ${gates.length > 0
        ? `<span class="profile-gates">${gates.map((g) => `<span class="badge ok">${escapeHtml(g)}</span>`).join(" ")}</span>`
        : ""}</span>
      <span class="slot-actions"><button data-profile-remove>${escapeHtml(t("remove"))}</button></span></li></ol>`;
}

export interface SysSkipCounts {
  /** Files whose size rules out a `Sys.sav` (too big, or a `Sys.sav` name
   * at a size that is not the format's). */
  wrongSize: number[];
  /** `Sys.sav` names/copies that stopped short of the full size. */
  truncated: number[];
  unreadable: number;
  unsupported: number;
}

/** Wording for skipped `Sys.sav` candidates. A wrong-size file, a truncated
 * copy and a build that cannot decode the table are three different
 * mistakes; one generic "file(s) skipped" sentence told the player nothing. */
export function sysSkipNote(c: SysSkipCounts, expected: number = NATIVE_SYS_SIZE): string {
  const bytes = expected.toLocaleString("en-US");
  return [
    c.wrongSize.length
      ? t("sysSkipWrongSize", { n: c.wrongSize.length, bytes })
      : "",
    c.truncated.length
      ? t("sysSkipTruncated", { n: c.truncated.length, bytes })
      : "",
    c.unreadable ? t("sysSkipUnreadable", { n: c.unreadable }) : "",
    c.unsupported ? t("sysSkipUnsupported", { n: c.unsupported }) : "",
  ].filter(Boolean).join(t("clauseSep"));
}

/** Storage can reject the profile and/or the read set while the parse itself
 * succeeded: never report a durable import that was not written. */
export function sysStorageNote(profileSaved: boolean, readKeysPersisted: boolean): string {
  const lost = [
    !profileSaved ? t("lostProfile") : "",
    !readKeysPersisted ? t("lostRead") : "",
  ].filter(Boolean);
  if (lost.length === 0) return "";
  return t("sysLost", { list: lost.join(t("and")) });
}

/** Shared JSON file handler for both Save / Load and Settings. Accepts either
 * a full backup JSON or a legacy single-save JSON, and never forces a jump
 * into the reader unless the user explicitly confirms loading a single save
 * when all 8 manual slots are full. */
/** Active manual-slot page (`0 .. SLOT_PAGES - 1`, 10 slots per page). */
let activeSlotPage = 0;

function clampSlotPage(page: number): number {
  if (!Number.isInteger(page)) return 0;
  return Math.max(0, Math.min(SLOT_PAGES - 1, page));
}

export function handleJsonImportFile(
  file: File,
  h: Pick<SaveHooks, "router" | "demo" | "profile" | "onLoad" | "onBackupRestored" | "notify">,
  onDone?: () => void,
): void {
  if (file.size > MAX_JSON_IMPORT_BYTES) {
    h.notify(t("tJsonLarge"));
    return;
  }
  const storage = getBrowserStorage();
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const parsed = parseJsonImport(String(reader.result));
      if (parsed.kind === "backup") {
        const backup = parsed.backup;
        const curSummary = storageSummary(storage, {
          extraReadKeys: getReadKeys(),
          profileOverride: h.profile ?? null,
        });
        const demoMismatch = backup.source?.demo !== undefined && backup.source.demo !== !!h.demo;
        if (curSummary.hasAnyProgress || demoMismatch) {
          const when = backup.exportedAt.slice(0, 16).replace("T", " ");
          const contents = localizedSummaryParts(backup).join(t("listSep"));
          const mismatchWarn = demoMismatch
            ? (backup.source?.demo ? t("warnFromDemo") : t("warnFromFull"))
            : "";
          const prompt = t("restorePrompt", { when, contents, warn: mismatchWarn });
          if (!confirm(prompt)) {
            h.notify(t("tImportCancel"));
            return;
          }
        }
        const res = restoreFullBackup(storage, backup);
        if (res.ok) writeLastBackupAt(storage, backup.exportedAt);
        const info = h.onBackupRestored?.(backup, res);
        h.notify(formatBackupRestoreMessage(res, info ?? undefined));
        onDone?.();
        return;
      }

      // Legacy single-save JSON: place into an empty slot instead of yanking
      // the player straight into the game or clobbering autosave.
      const placed = importSingleSaveIntoSlot(parsed.save, h.router, storage);
      if (placed.ok) {
        activeSlotPage = clampSlotPage(Math.floor(placed.slot / SLOTS_PER_PAGE));
        h.notify(t("importedSingle", { id: String(placed.slot + 1).padStart(2, "0") }));
        onDone?.();
        return;
      }
      if (placed.reason === "unknown-script") {
        h.notify(t("saveUnknownScript", { script: parsed.save.position.script }));
        return;
      }
      if (placed.reason === "out-of-bounds") {
        h.notify(t("savePastBuild", { script: parsed.save.position.script, event: parsed.save.position.event }));
        return;
      }
      if (placed.reason === "storage-full") {
        h.notify(t("tImportWriteFail"));
        return;
      }
      // All manual slots are full: ask explicitly before loading directly.
      if (confirm(t("slotsFullConfirm", { n: SLOT_COUNT }))) {
        h.onLoad(parsed.save);
      } else {
        h.notify(t("importCancelledFull", { n: SLOT_COUNT }));
      }
    } catch (e) {
      h.notify(t("importFailed", { msg: (e as Error).message }));
    }
  };
  reader.onerror = () => {
    h.notify(t("tReadFail"));
  };
  reader.readAsText(file);
}

export interface NativeImportFileLike {
  name: string;
  size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** Serialize native-import batches so rapid selections cannot snapshot stale
 * `native.imports` before a pending network translation lookup writes back. */
let nativeImportQueue: Promise<unknown> = Promise.resolve();
let nativeImportBusy = false;

/** Import a batch of native PC `.sav` / `Sys.sav` files, matching against the
 * active translation first and falling back across alternate pack translations. */
export function importNativeSaveFiles(
  files: readonly NativeImportFileLike[],
  h: Pick<
    SaveHooks,
    "router" | "save" | "sysSlots" | "flow" | "profile" | "nativePos" | "loadNativePos" | "altTranslations" | "onProfileChange" | "notify"
  >,
  storage: Storage | null = getBrowserStorage(),
): Promise<SysProfile | null> {
  const run = nativeImportQueue.then(() => runNativeSaveImportBatch(files, h, storage));
  nativeImportQueue = run.catch(() => undefined);
  return run;
}

async function runNativeSaveImportBatch(
  files: readonly NativeImportFileLike[],
  h: Pick<
    SaveHooks,
    "router" | "save" | "sysSlots" | "flow" | "profile" | "nativePos" | "loadNativePos" | "altTranslations" | "onProfileChange" | "notify"
  >,
  storage: Storage | null,
): Promise<SysProfile | null> {
  const imported = readNativeImportsFromStorage(storage);
  let profile = h.profile ?? readProfile(storage);
  let nativePos = h.nativePos ?? null;
  let loadedNativePos = nativePos !== null;
  let added = 0;
  let systems = 0;
  let sysImported: SysImportResult | null = null;
  const sysWrongSize: number[] = [];
  const sysTruncated: number[] = [];
  let sysUnreadable = 0;
  let sysUnsupported = 0;
  let skipped = 0;
  let japanese = 0;
  const matchedAltTx = new Set<string>();
  let runSave = h.save;
  for (const file of files) {
    try {
      const looksSystem = /^sys\.sav$/i.test(file.name) || file.size === NATIVE_SYS_SIZE;
      if (file.size > NATIVE_SYS_SIZE) {
        if (looksSystem) sysWrongSize.push(file.size);
        else skipped++;
        continue;
      }
      const buffer = await file.arrayBuffer();
      const parsed = parseNativeFile(buffer, file.name);
      if (parsed.kind === "system") {
        systems++;
        if (!h.sysSlots || !h.flow) {
          sysUnsupported++;
          continue;
        }
        const result = importSysSave(
          buffer, file.name, h.sysSlots, h.router, h.flow, runSave, storage,
        );
        if (!result.ok) {
          if (result.reason === "truncated") sysTruncated.push(result.size);
          else sysUnreadable++;
          continue;
        }
        sysImported = result;
        runSave = result.save;
        profile = result.profile;
        h.onProfileChange?.(result.profile);
        continue;
      }
      if (parsed.kind !== "slot") {
        skipped++;
        continue;
      }
      if (!loadedNativePos && h.loadNativePos) {
        nativePos = await h.loadNativePos();
        loadedNativePos = true;
      }
      const resolved = await findNativeCandidatesAcrossTranslations(
        h.router,
        parsed.save,
        nativePos,
        h.altTranslations,
      );
      const positions = resolved.positions;
      if (positions.length === 0) {
        if (/[\u3040-\u30ff\u4e00-\u9fff]/.test(parsed.save.text)) japanese++;
        skipped++;
        continue;
      }
      if (resolved.matchedTranslation) matchedAltTx.add(resolved.matchedTranslation);
      // Preserve the ranking: candidate 1 (the ScriptPos-ranked best)
      // must render first, not last. `unshift(...group)` keeps group order.
      const group = positions.map((pos, i) => nativeToSave(
        parsed.save, pos, file.name, i + 1, positions.length,
        { router: h.router, profileGameFlags: profile?.gameFlags, nativePos },
      ));
      imported.unshift(...group);
      added += group.length;
    } catch {
      skipped++;
    }
  }
  const sysNote = sysImported
    ? t("sysImportedNote", {
      r: t("profileStatRead", { n: sysImported.readKeys.length.toLocaleString("en-US") }),
      n: sysImported.addedReadKeys.toLocaleString("en-US"),
      v: t("profileStatVisited", { n: sysImported.profile.visited.length }),
      e: t("profileStatEndings", { n: sysImported.profile.endings.length }),
      c: t("profileStatGalleryN", { n: sysImported.profile.cg.length }),
      m: t("profileStatMusic", { n: sysImported.profile.music.length }),
      mv: profileMovieLabel(sysImported.profile),
    })
    : "";
  const storageNote = sysImported
    ? sysStorageNote(sysImported.profileSaved, sysImported.readKeysPersisted)
    : "";
  const sysSizeNotes = sysSkipNote({
    wrongSize: sysWrongSize,
    truncated: sysTruncated,
    unreadable: sysUnreadable,
    unsupported: sysUnsupported,
  });
  if (added > 0) {
    const persisted = writeNativeImportsToStorage(storage, imported);
    const extra = [
      !persisted ? t("storageFullNote") : "",
      matchedAltTx.size > 0 ? t("matchedVia", { list: [...matchedAltTx].join(t("listSep")) }) : "",
      storageNote,
      sysNote,
      sysSizeNotes,
      japanese ? t("jpSavesNote", { n: japanese }) : "",
      skipped && !japanese ? t("skippedFiles", { n: skipped }) : "",
    ].filter(Boolean).join(t("clauseSep"));
    h.notify(extra ? t("importedNative", { n: added, extra }) : t("importedNativePlain", { n: added }));
  } else if (sysNote) {
    const trailer = [
      storageNote,
      sysSizeNotes,
      skipped && !japanese ? t("skippedFiles", { n: skipped }) : "",
    ].filter(Boolean).join(t("clauseSep"));
    h.notify(`${sysNote}${trailer ? `${t("clauseSep")}${trailer}` : ""}${t("sentenceEnd")}`);
  } else if (sysWrongSize.length > 0) {
    h.notify(t("sysWrongSizeMsg", {
      got: sysWrongSize[0]!.toLocaleString("en-US"),
      want: NATIVE_SYS_SIZE.toLocaleString("en-US"),
    }));
  } else if (sysTruncated.length > 0) {
    h.notify(t("sysTruncatedMsg", { want: NATIVE_SYS_SIZE.toLocaleString("en-US") }));
  } else if (sysUnreadable > 0) {
    h.notify(t("tNativeDecode"));
  } else if (systems > 0) {
    h.notify(t("tNoSlotTable"));
  } else if (japanese > 0) {
    h.notify(t("tJapaneseSaves"));
  } else {
    h.notify(t("noNativeMatch", { n: skipped }));
  }
  return profile;
}

export function renderSaves(el: HTMLElement, h: SaveHooks): void {
  const storage = getBrowserStorage();
  const nativeImports = readNativeImportsFromStorage(storage);
  let profile = h.profile ?? readProfile(storage);
  const quickRes = readQuicksaveChecked(storage);
  const autoRes = readAutosaveChecked(storage);
  const summary = storageSummary(storage, {
    extraReadKeys: getReadKeys(),
    profileOverride: profile,
  });

  // Count occupied/corrupt slots per page so page tabs show where saves live.
  const pageCounts = new Array<number>(SLOT_PAGES).fill(0);
  const pageCorrupt = new Array<boolean>(SLOT_PAGES).fill(false);
  for (let i = 0; i < SLOT_COUNT; i++) {
    const r = readSlotChecked(storage, i);
    const p = Math.floor(i / SLOTS_PER_PAGE);
    if (r.ok) pageCounts[p]!++;
    else if (r.corrupt) pageCorrupt[p] = true;
  }
  activeSlotPage = clampSlotPage(activeSlotPage);
  const pageStart = activeSlotPage * SLOTS_PER_PAGE;
  const pageEnd = Math.min(SLOT_COUNT, pageStart + SLOTS_PER_PAGE);

  const summaryBits: string[] = [
    t("sumSlots", { a: summary.slots, b: SLOT_COUNT }),
    ...(summary.hasAutosave ? [t("sumAutosave")] : []),
    ...(summary.hasQuicksave ? [t("sumQuick")] : []),
    ...(summary.hasProfile ? [t("sumProfile")] : []),
    ...(summary.readLines > 0 ? [t("sumRead", { n: summary.readLines.toLocaleString("en-US") })] : []),
    ...(summary.nativeImports > 0 ? [t("sumPc", { n: summary.nativeImports })] : []),
    formatBytes(summary.bytes),
  ];
  const backupStatus = summary.lastBackupAt
    ? t("lastBackup", { when: summary.lastBackupAt.slice(0, 16).replace("T", " ") })
    : summary.hasAnyProgress
      ? t("notBackedUp")
      : t("noProgress");
  const corruptCount = summary.corruptSlots + (summary.corruptAutosave ? 1 : 0) + (summary.corruptQuicksave ? 1 : 0);

  // Prefer the active event image over the background. Never peek at
  // future cues, fetch character layers, or put thumbnails in localStorage.
  const thumbnail = (s: SaveData): string => {
    const { script, event } = s.position;
    const sc = h.router.scripts.get(script);
    if (!sc || !sc.events[event] || h.demo) return "";
    const cues = sc.events.slice(0, event).map((e, i) => ({ e, i }));
    const recs = h.bnr?.recs?.[script];
    const chapter = chapterOfScript(script);
    const ranges = activeExecutedRanges(s);
    const url = resolveStageOverlay(cues, recs, event, chapter, ranges)
      ?? resolveStageImage(cues, recs, event, chapter, ranges);
    return url ? `<img class="slot-thumb" loading="lazy" alt="" src="${escapeAttr(url)}">` : "";
  };

  const storedRow = (
    code: string,
    label: string,
    res: CheckedSaveResult,
    saveAttr: string,
    loadAttr: string,
    expAttr: string,
  ): string => {
    if (!res.ok) {
      if (res.corrupt) {
        return `<li class="corrupt"><span class="slot-no">${code}</span>
          <span class="slot-main"><b>${escapeHtml(label)} · ${escapeHtml(t("corruptData"))}</b><span>${escapeHtml(t("corruptStoredBytes"))}</span></span>
          <span class="slot-actions">${saveAttr ? `<button ${saveAttr}>${escapeHtml(t("saveNow"))}</button>` : ""}</span></li>`;
      }
      return `<li class="empty"><span class="slot-no">${code}</span>
        <span class="slot-main"><b>${escapeHtml(label)}</b><span>${escapeHtml(t("noSaveYet"))}</span></span>
        <span class="slot-actions">${saveAttr ? `<button ${saveAttr}>${escapeHtml(t("saveNow"))}</button>` : ""}</span></li>`;
    }
    const s = res.save;
    const posText = h.dev
      ? `${s.position.script}:${s.position.event}`
      : sceneLabel(s.position.script, h.flow, {
          spoiler: true, dev: false, visited: true,
          bnr: h.bnr?.recs?.[s.position.script],
        });
    return `<li><span class="slot-no">${code}</span>${thumbnail(s)}
      <span class="slot-main"><b>${escapeHtml(label)}</b>
      <span>${escapeHtml(posText)} · ${escapeHtml(s.updatedAt.slice(0, 16).replace("T", " "))}</span></span>
      <span class="slot-actions"><button ${loadAttr}>${escapeHtml(t("load"))}</button> <button ${expAttr}>${escapeHtml(t("file"))}</button>${saveAttr ? ` <button ${saveAttr}>${escapeHtml(t("saveNow"))}</button>` : ""}</span></li>`;
  };

  const pageTabs = Array.from({ length: SLOT_PAGES }, (_, p) => {
    const lo = String(p * SLOTS_PER_PAGE + 1).padStart(2, "0");
    const hi = String(Math.min(SLOT_COUNT, (p + 1) * SLOTS_PER_PAGE)).padStart(2, "0");
    const count = pageCounts[p]!;
    const active = p === activeSlotPage;
    const cls = [
      active ? "active" : "",
      count > 0 ? "has-saves" : "",
      pageCorrupt[p] ? "has-corrupt" : "",
    ].filter(Boolean).join(" ");
    const tip = count > 0 ? t("slotsTipSaved", { a: lo, b: hi, n: count }) : t("slotsTipEmpty", { a: lo, b: hi });
    return `<button type="button" role="tab" aria-selected="${active}" class="${cls}" data-slot-page="${p}" title="${escapeAttr(tip)}">${p + 1}</button>`;
  }).join("");
  const rangeLabel = t("slotsRange", { a: String(pageStart + 1).padStart(2, "0"), b: String(pageEnd).padStart(2, "0"), n: SLOT_COUNT });

  let html = `<div class="screen-nav"><button type="button" class="screen-return" data-screen-return>${escapeHtml(t("back"))}</button></div><header class="screen-head"><div><h2>${escapeHtml(t("menuSaves"))}</h2>
    <button type="button" class="save-tools-link" data-save-tools>${escapeHtml(t("dataGroup"))} ↓</button></div></header>
    <h3>${escapeHtml(t("quickAutosaveGroup"))}</h3>
    <ol class="slots">
      ${storedRow("Q", t("quickSave"), quickRes, "data-quick-save", "data-quick-load", "data-quick-exp")}
      ${storedRow("A", t("autosave"), autoRes, "", "data-auto-load", "data-auto-exp")}
    </ol>
    <div class="slots-head">
      <h3>${escapeHtml(t("slotsGroup"))}</h3>
      <span class="slots-range">${rangeLabel}</span>
    </div>
    <div class="slot-pages" role="tablist" aria-label="${escapeHtml(t("slotsPageAria"))}">${pageTabs}</div>
    <ol class="slots manual-slots">`;
  for (let i = pageStart; i < pageEnd; i++) {
    const r = readSlotChecked(storage, i);
    const slotNum = String(i + 1).padStart(2, "0");
    if (r.ok) {
      const s = r.save;
      const chapter = s.position.script.startsWith("demo")
        ? t("chDemo")
        : CHAPTER_LABEL[chapterOfScript(s.position.script)]?.() ?? t("chSpecial");
      const slotPlace = h.dev
        ? `${chapter} · ${s.position.script}:${s.position.event}`
        : sceneLabel(s.position.script, h.flow, {
            spoiler: true, dev: false, visited: true,
            bnr: h.bnr?.recs?.[s.position.script],
          });
      html += `<li>
        <span class="slot-no">${slotNum}</span>${thumbnail(s)}
        <span class="slot-main"><b>${escapeHtml(s.name)}</b>
        <span>${escapeHtml(slotPlace)} · ${escapeHtml(s.updatedAt.slice(0, 10))}</span></span>
        <span class="slot-actions"><button data-load="${i}">${escapeHtml(t("load"))}</button> <button data-exp="${i}">${escapeHtml(t("file"))}</button> <button data-save="${i}">${escapeHtml(t("saveHere"))}</button> <button data-del="${i}" class="slot-del" aria-label="${escapeAttr(t("deleteSlotAria", { id: slotNum }))}" title="${escapeAttr(t("deleteSlotAria", { id: slotNum }))}">×</button></span>`;
    } else if (r.corrupt) {
      html += `<li class="corrupt">
        <span class="slot-no">${slotNum}</span>
        <span class="slot-main"><b>${escapeHtml(t("corruptData"))}</b><span>${escapeHtml(t("corruptSlotMain"))}</span></span>
        <span class="slot-actions"><button data-save="${i}">${escapeHtml(t("saveHere"))}</button> <button data-del-corrupt="${i}">${escapeHtml(t("clear"))}</button></span>`;
    } else {
      html += `<li class="empty">
        <span class="slot-no">${slotNum}</span>
        <span class="slot-main"><b>${escapeHtml(t("noData"))}</b><span>${escapeHtml(t("emptySlot"))}</span></span>
        <span class="slot-actions"><button data-save="${i}">${escapeHtml(t("saveHere"))}</button></span>`;
    }
    html += `</li>`;
  }
  html += `</ol>
    <h3 id="save-tools" tabindex="-1">${escapeHtml(t("dataGroup"))}</h3>
    <p class="screen-sub">${escapeHtml(t("savesSub"))}</p>
    <div class="save-row">
      <button data-backup-exp class="primary">${escapeHtml(t("exportBackup"))}</button>
      <button data-imp-trigger>${escapeHtml(t("importBackupJson"))}</button>
      <input type="file" data-imp accept="application/json,.json" hidden>
      <button data-native-trigger>${escapeHtml(t("importPcSaves"))}</button>
      <input type="file" data-native-imp accept=".sav,.SAV,application/octet-stream" multiple hidden>
    </div>
    <p class="storage-bar">
      <span><b>${escapeHtml(t("storageLabel"))}</b> ${escapeHtml(summaryBits.join(" · "))}</span>
      <span class="${summary.lastBackupAt ? "storage-ok" : summary.hasAnyProgress ? "storage-warn" : ""}">${escapeHtml(backupStatus)}${corruptCount > 0 ? ` · ${escapeHtml(t("corruptEntry", { n: corruptCount }))}` : ""}</span>
    </p>
    <h3>${escapeHtml(t("profileGroup"))}</h3>
    <p class="screen-sub native-note">${escapeHtml(t("profileNote"))}</p>
    ${profile ? profileCard(profile, h.sysSlots?.cgRows) : `<ol class="slots profile-card" id="profile-card">
      <li class="empty"><span class="slot-no">PRO</span>
      <span class="slot-main"><b>${escapeHtml(t("noProfile"))}</b><span>${escapeHtml(t("noProfileSub"))}</span></span></li></ol>`}
    <h3>${escapeHtml(t("importedGroup"))}</h3>
    <p class="screen-sub native-note">${escapeHtml(t("importedNote"))}</p>
    <ol class="slots" id="native-list">`;
  if (nativeImports.length === 0) {
    html += `<li class="empty"><span class="slot-no">--</span>
      <span class="slot-main"><b>${escapeHtml(t("noImports"))}</b><span>${escapeHtml(t("noImportsSub"))}</span></span></li>`;
  } else {
    nativeImports.forEach((s, i) => {
      const n = s.native;
      if (!n) return;
      const line = n.preview || n.speaker || t("importedSave");
      const where = h.dev
        ? `${n.script}:${s.position.event}`
        : sceneLabel(s.position.script, h.flow, {
            spoiler: true, dev: false, visited: true,
            bnr: h.bnr?.recs?.[s.position.script],
          });
      const meta = [
        where,
        n.speaker,
        n.timestamp || s.updatedAt.slice(0, 10),
        n.file,
        n.confidence === "fuzzy" ? t("nativeFuzzyMatch") : n.confidence === "choice" ? t("nativeChoiceMatch") : "",
        n.candidateCount && n.candidateCount > 1 ? t("nativeOption", { a: n.candidate ?? 0, b: n.candidateCount }) : "",
      ].filter(Boolean).map((x) => escapeHtml(String(x))).join(" · ");
      html += `<li>
        <span class="slot-no">N${String(i + 1).padStart(2, "0")}</span>
        <span class="slot-main"><b>${escapeHtml(line)}</b>
        <span>${meta}</span></span>
        <span class="slot-actions"><button data-native-load="${i}">${escapeHtml(t("load"))}</button> <button data-native-remove="${i}">${escapeHtml(t("remove"))}</button></span>
      </li>`;
    });
  }
  html += `</ol><button class="back" data-back>${escapeHtml(t("back"))}</button>`;
  el.innerHTML = html;
  el.querySelector("[data-save-tools]")?.addEventListener("click", () => {
    const tools = el.querySelector<HTMLElement>("#save-tools")!;
    tools.focus({ preventScroll: true });
    tools.scrollIntoView({ block: "start" });
  });
  el.querySelectorAll<HTMLImageElement>(".slot-thumb").forEach((img) => {
    img.onerror = () => img.remove();
  });

  el.querySelectorAll("[data-slot-page]").forEach((b) =>
    b.addEventListener("click", () => {
      activeSlotPage = clampSlotPage(Number((b as HTMLElement).dataset.slotPage));
      renderSaves(el, { ...h, profile });
    }),
  );

  el.querySelector("[data-backup-exp]")?.addEventListener("click", () => {
    exportFullBackupAction({
      demo: h.demo,
      profile,
      notify: h.notify,
    });
    renderSaves(el, { ...h, profile });
  });

  el.querySelectorAll("[data-exp]").forEach((b) =>
    b.addEventListener("click", () => {
      const r = readSlotChecked(storage, Number((b as HTMLElement).dataset.exp));
      if (r.ok) download(saveFilename(r.save), serialize(r.save, { preserveUpdatedAt: true }));
      else h.notify(t("tNothingExp"));
    }),
  );
  el.querySelectorAll("[data-save]").forEach((b) =>
    b.addEventListener("click", () => {
      const ok = writeSlot(storage, Number((b as HTMLElement).dataset.save), h.save, { replay: h.router.replay });
      h.notify(ok ? t("tSlotSaved") : t("tSlotSaveFail"));
      renderSaves(el, h);
    }),
  );
  el.querySelectorAll("[data-load]").forEach((b) =>
    b.addEventListener("click", () => {
      const r = readSlotChecked(storage, Number((b as HTMLElement).dataset.load));
      if (r.ok) h.onLoad(r.save);
      else h.notify(t("tNotLoadable"));
    }),
  );
  el.querySelectorAll("[data-del]").forEach((b) =>
    b.addEventListener("click", () => {
      const idx = Number((b as HTMLElement).dataset.del);
      const label = String(idx + 1).padStart(2, "0");
      if (!confirm(t("confirmDeleteSlot", { id: label }))) return;
      if (deleteSlot(storage, idx)) h.notify(t("tDeletedSlot", { id: label }));
      else h.notify(t("tDeleteFail"));
      renderSaves(el, { ...h, profile });
    }),
  );
  el.querySelectorAll("[data-del-corrupt]").forEach((b) =>
    b.addEventListener("click", () => {
      const idx = Number((b as HTMLElement).dataset.delCorrupt);
      const label = String(idx + 1).padStart(2, "0");
      if (deleteSlot(storage, idx)) h.notify(t("tClearedCorruptSlot", { id: label }));
      else h.notify(t("tClearFail"));
      renderSaves(el, { ...h, profile });
    }),
  );

  el.querySelector("[data-quick-save]")?.addEventListener("click", () => {
    const ok = writeQuicksave(storage, h.save, { replay: h.router.replay });
    h.notify(ok ? t("tQuickSaved") : t("tQuickFail"));
    renderSaves(el, h);
  });
  el.querySelector("[data-quick-load]")?.addEventListener("click", () => {
    const q = readQuicksave(storage);
    if (q) h.onLoad(q);
    else h.notify(t("tNoQuick"));
  });
  el.querySelector("[data-quick-exp]")?.addEventListener("click", () => {
    const q = readQuicksave(storage);
    if (q) download(saveFilename(q), serialize(q, { preserveUpdatedAt: true }));
    else h.notify(t("tNoQuickExp"));
  });
  el.querySelector("[data-auto-load]")?.addEventListener("click", () => {
    const a = readAutosave(storage);
    if (a) h.onLoad(a);
    else h.notify(t("tNoAuto"));
  });
  el.querySelector("[data-auto-exp]")?.addEventListener("click", () => {
    const a = readAutosave(storage);
    if (a) download(saveFilename(a), serialize(a, { preserveUpdatedAt: true }));
    else h.notify(t("tNoAutoExp"));
  });

  const imp = el.querySelector("[data-imp]") as HTMLInputElement | null;
  el.querySelector("[data-imp-trigger]")?.addEventListener("click", () => imp?.click());
  imp?.addEventListener("change", () => {
    const f = imp.files?.[0];
    imp.value = "";
    if (!f) return;
    handleJsonImportFile(f, { ...h, profile }, () => {
      profile = readProfile(storage);
      renderSaves(el, { ...h, profile });
    });
  });

  const nativeImp = el.querySelector("[data-native-imp]") as HTMLInputElement | null;
  const nativeTrigger = el.querySelector("[data-native-trigger]") as HTMLButtonElement | null;
  if (nativeTrigger) nativeTrigger.disabled = nativeImportBusy;
  nativeTrigger?.addEventListener("click", () => { if (!nativeImportBusy) nativeImp?.click(); });
  nativeImp?.addEventListener("change", async () => {
    const files = [...(nativeImp.files ?? [])];
    nativeImp.value = "";
    if (files.length === 0 || nativeImportBusy) return;
    nativeImportBusy = true;
    if (nativeTrigger) nativeTrigger.disabled = true;
    try {
      profile = await importNativeSaveFiles(files, { ...h, profile }, storage);
    } finally {
      nativeImportBusy = false;
      renderSaves(el, { ...h, profile });
    }
  });

  el.querySelector("[data-profile-remove]")?.addEventListener("click", () => {
    clearProfile(storage);
    profile = null;
    h.onProfileChange?.(null);
    h.notify(t("tProfileRemoved"));
    renderSaves(el, { ...h, profile });
  });

  el.querySelectorAll("[data-native-load]").forEach((b) =>
    b.addEventListener("click", () => {
      const s = readNativeImportsFromStorage(storage)[Number((b as HTMLElement).dataset.nativeLoad)];
      if (s) h.onLoad(s);
      else h.notify(t("tNoLonger"));
    }),
  );
  el.querySelectorAll("[data-native-remove]").forEach((b) =>
    b.addEventListener("click", () => {
      const list = readNativeImportsFromStorage(storage);
      list.splice(Number((b as HTMLElement).dataset.nativeRemove), 1);
      if (!writeNativeImportsToStorage(storage, list)) {
        h.notify(t("tImportRemoveFail"));
      }
      renderSaves(el, h);
    }),
  );
  el.querySelector("[data-back]")?.addEventListener("click", h.onBack);
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
