// File-based + localStorage saves & full browser backups.
// A single save is a self-contained SaveData JSON document; a full backup
// bundles every slot, autosave, quick save, global profile, read-line set,
// imported native saves, and all user settings so players can safely back up
// and move all progress across browsers and devices.

import type {
  CfgCallFrame,
  CfgRuntimeState,
  CfgStackFrame,
  Flags,
  FullBackupData,
  Position,
  SaveData,
  StoredSettings,
  SysProfile,
  UiLang,
} from "./types";
import { isUiLang } from "./types";

export const SAVE_VERSION = 1;
export const BACKUP_KIND = "wa2web-backup" as const;
export const BACKUP_VERSION = 1;
export const SLOTS_PER_PAGE = 10;
export const SLOT_PAGES = 10;
export const SLOT_COUNT = SLOTS_PER_PAGE * SLOT_PAGES;
export const NATIVE_IMPORTS_KEY = "native.imports";
export const READ_KEYS_KEY = "read";

/** Safely resolve `localStorage`. Accessing the property itself throws a
 * SecurityError in Firefox with cookies blocked or in sandboxed iframes, so
 * callers (including module-scope boot code) must go through this guard. */
export function getBrowserStorage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

/** Default namespace for a local full build; setSaveNamespace() isolates
 * demo and external-pack progress on the same origin. */
let namespace = "wa2web";

export function setSaveNamespace(id: string): void {
  namespace = id ? `wa2web.${id}` : "wa2web";
}

export function getSaveNamespace(): string {
  return namespace;
}

export function storageKey(name: string): string {
  return `${namespace}.${name}`;
}

export const SLOT_KEY = (i: number) => storageKey(`slot.${i}`);

export type CheckedSaveResult =
  | { ok: true; save: SaveData }
  | { ok: false; corrupt: boolean };

export const DEFAULT_WINDOW_OPACITY = 65;

export function clampWindowOpacity(value: unknown): number {
  return Math.round(clampNumber(value, DEFAULT_WINDOW_OPACITY, 20, 100));
}

export function clampFont(n: number): number {
  if (!Number.isFinite(n)) return 18;
  return Math.max(14, Math.min(26, Math.round(n)));
}

function clampNumber(v: unknown, fallback: number, min: number, max: number): number {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function sanitizeUiLang(v: unknown): UiLang {
  return isUiLang(v) ? v : "en";
}

/** The interface language the player actually chose, or `null` when
 * `wa2web.uiLang` was never written (first run: the caller seeds from the
 * browser locale instead of guessing from a sanitized default). */
export function readStoredUiLang(storage: Storage | null): UiLang | null {
  const raw = safeGet(storage, "wa2web.uiLang");
  return raw === null ? null : sanitizeUiLang(raw);
}

export const SETTINGS_DEFAULTS: StoredSettings = {
  spoiler: false,
  fontSize: 18,
  textSpeed: 45,
  autoDelay: 0,
  voiceVol: 0.9,
  seVol: 195 / 255,
  bgmVol: 0.7,
  allVol: 195 / 255,
  movieQuality: 0,
  eroVoice: true,
  skipRead: false,
  dev: false,
  unlockAllChoices: false,
  hideUnrevealed: true,
  translation: "",
  translationPicked: false,
  cc: true,
  uiLang: "en",
};

const SETTINGS_KEYS = [
  "wa2web.spoiler",
  "wa2web.fontSize",
  "wa2web.windowOpacity",
  "wa2web.textSpeed",
  "wa2web.autoDelay",
  "wa2web.voiceVol",
  "wa2web.seVol",
  "wa2web.bgmVol",
  "wa2web.allVol",
  "wa2web.movieQuality",
  "wa2web.eroVoice",
  "wa2web.skipRead",
  "wa2web.dev",
  "wa2web.unlockAllChoices",
  "wa2web.hideUnrevealed",
  "wa2web.translation",
  "wa2web.translationPicked",
  "wa2web.cc",
  "wa2web.uiLang",
] as const;

/** Native master * channel mixer product (WA2 preferences `all_vol` stage). */
export function effectiveChannelGain(allVol: number, channelVol: number): number {
  const m = Number.isFinite(allVol) ? Math.max(0, Math.min(1, allVol)) : SETTINGS_DEFAULTS.allVol;
  const c = Number.isFinite(channelVol) ? Math.max(0, Math.min(1, channelVol)) : 1;
  return Math.max(0, Math.min(1, m * c));
}

function clampMovieQuality(raw: unknown): 0 | 1 | 2 {
  const n = typeof raw === "string" ? Number(raw) : raw;
  return n === 0 || n === 1 || n === 2 ? n : SETTINGS_DEFAULTS.movieQuality;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

export function newSave(name: string, position: Position): SaveData {
  return {
    version: SAVE_VERSION,
    name,
    updatedAt: new Date().toISOString(),
    position,
    flags: { aff: {}, set: {} },
    picks: {},
    visited: [],
    endings: [],
    log: [],
  };
}

export function serialize(save: SaveData, opts?: { preserveUpdatedAt?: boolean }): string {
  const updatedAt = opts?.preserveUpdatedAt && typeof save.updatedAt === "string" && save.updatedAt
    ? save.updatedAt
    : new Date().toISOString();
  return JSON.stringify({ ...save, updatedAt });
}

function sanitizeRanges(raw: unknown): [number, number][] {
  if (!Array.isArray(raw)) return [];
  const out: [number, number][] = [];
  for (const r of raw) {
    if (Array.isArray(r) && r.length >= 2 &&
      typeof r[0] === "number" && Number.isFinite(r[0]) &&
      typeof r[1] === "number" && Number.isFinite(r[1])) {
      out.push([r[0], r[1]]);
    }
  }
  return out;
}

function sanitizePcStack(raw: unknown): CfgStackFrame[] {
  if (!Array.isArray(raw)) return [];
  const out: CfgStackFrame[] = [];
  for (const f of raw) {
    if (!f || typeof f !== "object") continue;
    const rec = f as { path?: unknown; idx?: unknown };
    if (!Array.isArray(rec.path) || typeof rec.idx !== "number" || !Number.isInteger(rec.idx)) continue;
    const path = rec.path.filter((x): x is number => typeof x === "number" && Number.isInteger(x));
    out.push({ path, idx: rec.idx });
  }
  return out;
}

function sanitizeCallFrame(raw: unknown): CfgCallFrame | null {
  if (!raw || typeof raw !== "object") return null;
  const f = raw as Partial<CfgCallFrame>;
  if (typeof f.script !== "string" || typeof f.entry !== "string") return null;
  const l = Array.isArray(f.l) ? f.l.map((x) => (typeof x === "number" && Number.isFinite(x) ? x : 0)) : [];
  const frame: CfgCallFrame = {
    script: f.script,
    entry: f.entry,
    l,
    pcStack: sanitizePcStack(f.pcStack),
    event: typeof f.event === "number" && Number.isInteger(f.event) ? f.event : 0,
    executedRanges: sanitizeRanges(f.executedRanges),
  };
  if (typeof f.spanEnd === "number" && Number.isFinite(f.spanEnd)) {
    frame.spanEnd = f.spanEnd;
  }
  return frame;
}

function sanitizeCfgState(raw: unknown): CfgRuntimeState | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const c = raw as Partial<CfgRuntimeState>;
  if (typeof c.script !== "string" || typeof c.entry !== "string") return undefined;
  const l = Array.isArray(c.l) ? c.l.map((x) => (typeof x === "number" && Number.isFinite(x) ? x : 0)) : [];
  const callStack = Array.isArray(c.callStack)
    ? c.callStack.map(sanitizeCallFrame).filter((x): x is CfgCallFrame => x !== null)
    : [];
  const state: CfgRuntimeState = {
    script: c.script,
    entry: c.entry,
    l,
    pcStack: sanitizePcStack(c.pcStack),
    callStack,
    executedRanges: sanitizeRanges(c.executedRanges),
  };
  if (typeof c.spanEnd === "number" && Number.isFinite(c.spanEnd)) {
    state.spanEnd = c.spanEnd;
  }
  return state;
}

/** Validate and sanitize a parsed SaveData object without requiring re-stringification. */
export function validateSave(raw: unknown): SaveData {
  if (!isPlainObject(raw)) {
    throw new Error("save must be a JSON object");
  }
  const data = { ...raw } as unknown as SaveData;
  if (data.version !== SAVE_VERSION) {
    throw new Error(`unsupported save version ${String(data.version)}`);
  }
  if (!isPlainObject(data.position) || typeof data.position.script !== "string" || !data.position.script) {
    throw new Error("save has no position.script");
  }
  if (!Number.isInteger(data.position.event) || data.position.event < 0) {
    throw new Error("save has a bad position.event");
  }
  data.position = { script: data.position.script, event: data.position.event };

  const rawFlags = isPlainObject(data.flags) ? (data.flags as Partial<Flags>) : undefined;
  const aff: Record<string, number> = {};
  if (isPlainObject(rawFlags?.aff)) {
    for (const [k, v] of Object.entries(rawFlags.aff)) {
      if (typeof v !== "number" || !Number.isFinite(v)) {
        throw new Error(`bad affection value for ${k}`);
      }
      aff[k] = v;
    }
  }
  const setFlags: Record<string, boolean> = {};
  if (isPlainObject(rawFlags?.set)) {
    for (const [k, v] of Object.entries(rawFlags.set)) {
      if (typeof v === "boolean") setFlags[k] = v;
    }
  }
  const flags: Flags = { aff, set: setFlags };
  if (Array.isArray(rawFlags?.g)) {
    flags.g = rawFlags.g.map((x) => (typeof x === "number" && Number.isFinite(x) ? x : 0));
  }
  if (isPlainObject(rawFlags?.gflags)) {
    const gflags: Record<string, number> = {};
    for (const [k, v] of Object.entries(rawFlags.gflags)) {
      if (typeof v === "number" && Number.isFinite(v)) gflags[k] = v;
    }
    flags.gflags = gflags;
  }
  const cfgState = sanitizeCfgState(rawFlags?.cfg);
  if (cfgState) flags.cfg = cfgState;
  data.flags = flags;

  if (typeof data.name !== "string") data.name = "Haruki";
  if (typeof data.updatedAt !== "string") data.updatedAt = new Date().toISOString();

  const picks: Record<string, number> = {};
  if (isPlainObject(data.picks)) {
    for (const [k, v] of Object.entries(data.picks)) {
      if (typeof v === "number" && Number.isInteger(v)) picks[k] = v;
    }
  }
  data.picks = picks;

  data.visited = Array.isArray(data.visited)
    ? data.visited.filter((x): x is string => typeof x === "string")
    : [];
  data.endings = Array.isArray(data.endings)
    ? data.endings.filter((x): x is string => typeof x === "string")
    : [];
  data.log = Array.isArray(data.log)
    ? data.log
      .filter((l) => l && typeof (l as { text?: unknown }).text === "string")
      .map((l) => {
        const entry: { speaker: string; text: string; at?: { script: string; event: number } } = {
          speaker: typeof l.speaker === "string" ? l.speaker : "",
          text: l.text,
        };
        // Backlog voice replay needs the source position; keep it across
        // reloads, but only as a validated pair (a stale/hand-edited save
        // must not point the player at an arbitrary script).
        const at = (l as { at?: unknown }).at;
        if (at && typeof at === "object") {
          const cand = at as { script?: unknown; event?: unknown };
          if (typeof cand.script === "string" && Number.isInteger(cand.event) &&
            (cand.event as number) >= 0) {
            entry.at = { script: cand.script, event: cand.event as number };
          }
        }
        return entry;
      })
    : [];
  if (data.lastLogged !== undefined && typeof data.lastLogged !== "string") {
    throw new Error("bad lastLogged");
  }
  if (data.bgm !== undefined && data.bgm !== null) {
    if (!isPlainObject(data.bgm) || !Number.isInteger((data.bgm as { track?: unknown }).track)) {
      throw new Error("bad bgm state");
    }
    const bgm = data.bgm as { track: number; vol?: unknown };
    if (bgm.vol !== undefined && (typeof bgm.vol !== "number" || !Number.isFinite(bgm.vol) || bgm.vol < 0 || bgm.vol > 255)) {
      throw new Error("bad bgm volume");
    }
    data.bgm = { track: bgm.track, ...(bgm.vol !== undefined ? { vol: bgm.vol as number } : {}) };
  }
  if (data.translation !== undefined && typeof data.translation !== "string") {
    delete data.translation;
  }
  if (data.native !== undefined) {
    const n = data.native;
    if (!isPlainObject(n) || typeof n.script !== "string") {
      delete data.native;
    } else {
      data.native = {
        file: typeof n.file === "string" ? n.file : undefined,
        script: n.script,
        route: typeof n.route === "string" ? n.route : undefined,
        preview: typeof n.preview === "string" ? n.preview : undefined,
        speaker: typeof n.speaker === "string" ? n.speaker : undefined,
        options: Array.isArray(n.options)
          ? n.options.filter((x): x is string => typeof x === "string")
          : undefined,
        timestamp: typeof n.timestamp === "string" ? n.timestamp : undefined,
        playtime: typeof n.playtime === "number" ? n.playtime : undefined,
        version: typeof n.version === "number" ? n.version : undefined,
        ambiguous: n.ambiguous === true ? true : undefined,
        confidence: n.confidence === "exact" || n.confidence === "fuzzy" || n.confidence === "choice"
          ? n.confidence
          : undefined,
        candidate: Number.isInteger(n.candidate) ? n.candidate : undefined,
        candidateCount: Number.isInteger(n.candidateCount) ? n.candidateCount : undefined,
        scriptPos: Number.isInteger(n.scriptPos) ? n.scriptPos : undefined,
        anchor: n.anchor === "exact" || n.anchor === "fuzzy" || n.anchor === "choice"
          ? n.anchor
          : undefined,
      };
    }
  }
  return data;
}

export function deserialize(json: string): SaveData {
  return validateSave(JSON.parse(json));
}

function readStoredChecked(storage: Storage | null, key: string): CheckedSaveResult {
  if (!storage) return { ok: false, corrupt: false };
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch {
    return { ok: false, corrupt: false };
  }
  if (!raw) return { ok: false, corrupt: false };
  try {
    return { ok: true, save: deserialize(raw) };
  } catch {
    return { ok: false, corrupt: true };
  }
}

/** Slot read that distinguishes corrupt data (reported) from empty. */
export function readSlotChecked(storage: Storage | null, i: number): CheckedSaveResult {
  return readStoredChecked(storage, SLOT_KEY(i));
}

export function readAutosaveChecked(storage: Storage | null): CheckedSaveResult {
  return readStoredChecked(storage, storageKey("autosave"));
}

export function readQuicksaveChecked(storage: Storage | null): CheckedSaveResult {
  return readStoredChecked(storage, storageKey("quicksave"));
}

export function writeSlot(
  storage: Storage | null,
  i: number,
  save: SaveData,
  opts?: { preserveUpdatedAt?: boolean; replay?: number },
): boolean {
  if (!storage || opts?.replay) return false;
  try {
    storage.setItem(SLOT_KEY(i), serialize(save, opts));
    return true;
  } catch {
    return false;
  }
}

export function deleteSlot(storage: Storage | null, i: number): boolean {
  if (!storage) return false;
  try {
    storage.removeItem(SLOT_KEY(i));
    return true;
  } catch {
    return false;
  }
}

export function readSlot(storage: Storage | null, i: number): SaveData | null {
  const res = readSlotChecked(storage, i);
  return res.ok ? res.save : null;
}

/** First slot index `0..SLOT_COUNT-1` that is genuinely empty (never
 * overwrites a slot containing corrupt data). Returns `-1` when all slots
 * are occupied. */
export function findFirstEmptySlot(storage: Storage | null): number {
  if (!storage) return -1;
  for (let i = 0; i < SLOT_COUNT; i++) {
    const r = readSlotChecked(storage, i);
    if (!r.ok && !r.corrupt) return i;
  }
  return -1;
}

export function writeAutosave(
  storage: Storage | null,
  save: SaveData,
  opts?: { preserveUpdatedAt?: boolean; replay?: number },
): boolean {
  if (!storage || opts?.replay) return false;
  try {
    storage.setItem(storageKey("autosave"), serialize(save, opts));
    return true;
  } catch {
    return false;
  }
}

export function writeQuicksave(
  storage: Storage | null,
  save: SaveData,
  opts?: { preserveUpdatedAt?: boolean; replay?: number },
): boolean {
  if (!storage || opts?.replay) return false;
  try {
    storage.setItem(storageKey("quicksave"), serialize(save, opts));
    return true;
  } catch {
    return false;
  }
}

export function readQuicksave(storage: Storage | null): SaveData | null {
  const res = readQuicksaveChecked(storage);
  return res.ok ? res.save : null;
}

export function readAutosave(storage: Storage | null): SaveData | null {
  const res = readAutosaveChecked(storage);
  return res.ok ? res.save : null;
}

// ---- Native imports & read-key persistence --------------------------------

export function readNativeImportsFromStorage(storage: Storage | null): SaveData[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(storageKey(NATIVE_IMPORTS_KEY));
    if (!raw) return [];
    const list = JSON.parse(raw) as unknown;
    if (!Array.isArray(list)) return [];
    const out: SaveData[] = [];
    for (const item of list) {
      try {
        out.push(validateSave(item));
      } catch {
        /* skip malformed entry */
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function writeNativeImportsToStorage(storage: Storage | null, list: SaveData[]): boolean {
  if (!storage) return false;
  try {
    storage.setItem(storageKey(NATIVE_IMPORTS_KEY), JSON.stringify(list.slice(0, 100)));
    return true;
  } catch {
    return false;
  }
}

export function readReadKeysFromStorage(storage: Storage | null): string[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(storageKey(READ_KEYS_KEY));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((x): x is string => typeof x === "string"))];
  } catch {
    return [];
  }
}

export function writeReadKeysToStorage(storage: Storage | null, keys: Iterable<string>): boolean {
  if (!storage) return false;
  const clean = [...new Set([...keys].filter((x): x is string => typeof x === "string"))];
  try {
    storage.setItem(storageKey(READ_KEYS_KEY), JSON.stringify(clean));
    return true;
  } catch {
    return false;
  }
}

// ---- Settings persistence (wa2web.* keys) ---------------------------------

function safeGet(storage: Storage | null, key: string): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

export function sanitizeStoredSettings(raw: unknown): StoredSettings {
  const d = SETTINGS_DEFAULTS;
  if (!isPlainObject(raw)) return { ...d };
  return {
    spoiler: typeof raw.spoiler === "boolean" ? raw.spoiler : d.spoiler,
    fontSize: clampFont(typeof raw.fontSize === "number" ? raw.fontSize : d.fontSize),
    ...(typeof raw.windowOpacity === "number" && { windowOpacity: clampWindowOpacity(raw.windowOpacity) }),
    textSpeed: clampNumber(raw.textSpeed, d.textSpeed, 0, 120),
    autoDelay: clampNumber(raw.autoDelay, d.autoDelay, 0, 8000),
    voiceVol: clampNumber(raw.voiceVol, d.voiceVol, 0, 1),
    seVol: clampNumber(raw.seVol, d.seVol, 0, 1),
    bgmVol: clampNumber(raw.bgmVol, d.bgmVol, 0, 1),
    allVol: clampNumber(raw.allVol, d.allVol, 0, 1),
    movieQuality: clampMovieQuality(raw.movieQuality),
    eroVoice: typeof raw.eroVoice === "boolean" ? raw.eroVoice : d.eroVoice,
    skipRead: typeof raw.skipRead === "boolean" ? raw.skipRead : d.skipRead,
    dev: typeof raw.dev === "boolean" ? raw.dev : d.dev,
    unlockAllChoices: typeof raw.unlockAllChoices === "boolean" ? raw.unlockAllChoices : d.unlockAllChoices,
    hideUnrevealed: typeof raw.hideUnrevealed === "boolean" ? raw.hideUnrevealed : d.hideUnrevealed,
    translation: typeof raw.translation === "string" ? raw.translation : d.translation,
    translationPicked: typeof raw.translationPicked === "boolean" ? raw.translationPicked : d.translationPicked,
    cc: typeof raw.cc === "boolean" ? raw.cc : d.cc,
    uiLang: sanitizeUiLang(raw.uiLang),
  };
}

export function readStoredSettings(storage: Storage | null): StoredSettings {
  const d = SETTINGS_DEFAULTS;
  const opacity = safeGet(storage, "wa2web.windowOpacity");
  const ccRaw = safeGet(storage, "wa2web.cc");
  return {
    spoiler: safeGet(storage, "wa2web.spoiler") === "1",
    fontSize: clampFont(Number(safeGet(storage, "wa2web.fontSize") ?? d.fontSize)),
    ...(opacity !== null && { windowOpacity: clampWindowOpacity(opacity) }),
    textSpeed: clampNumber(safeGet(storage, "wa2web.textSpeed"), d.textSpeed, 0, 120),
    autoDelay: clampNumber(safeGet(storage, "wa2web.autoDelay"), d.autoDelay, 0, 8000),
    voiceVol: clampNumber(safeGet(storage, "wa2web.voiceVol"), d.voiceVol, 0, 1),
    seVol: clampNumber(safeGet(storage, "wa2web.seVol"), d.seVol, 0, 1),
    bgmVol: clampNumber(safeGet(storage, "wa2web.bgmVol"), d.bgmVol, 0, 1),
    allVol: clampNumber(safeGet(storage, "wa2web.allVol"), d.allVol, 0, 1),
    movieQuality: clampMovieQuality(safeGet(storage, "wa2web.movieQuality")),
    eroVoice: safeGet(storage, "wa2web.eroVoice") !== "0",
    skipRead: safeGet(storage, "wa2web.skipRead") === "1",
    dev: safeGet(storage, "wa2web.dev") === "1",
    unlockAllChoices: safeGet(storage, "wa2web.unlockAllChoices") === "1",
    hideUnrevealed: safeGet(storage, "wa2web.hideUnrevealed") !== "0",
    translation: safeGet(storage, "wa2web.translation") ?? d.translation,
    translationPicked: safeGet(storage, "wa2web.translationPicked") === "1",
    cc: ccRaw === null ? d.cc : ccRaw === "1",
    uiLang: sanitizeUiLang(safeGet(storage, "wa2web.uiLang")),
  };
}

export function writeStoredSettings(storage: Storage | null, s: Partial<StoredSettings>): boolean {
  if (!storage) return false;
  try {
    if (s.spoiler !== undefined) storage.setItem("wa2web.spoiler", s.spoiler ? "1" : "0");
    if (s.fontSize !== undefined) storage.setItem("wa2web.fontSize", String(clampFont(s.fontSize)));
    if (s.textSpeed !== undefined) storage.setItem("wa2web.textSpeed", String(clampNumber(s.textSpeed, SETTINGS_DEFAULTS.textSpeed, 0, 120)));
    if (s.autoDelay !== undefined) storage.setItem("wa2web.autoDelay", String(clampNumber(s.autoDelay, SETTINGS_DEFAULTS.autoDelay, 0, 8000)));
    if (s.voiceVol !== undefined) storage.setItem("wa2web.voiceVol", String(clampNumber(s.voiceVol, SETTINGS_DEFAULTS.voiceVol, 0, 1)));
    if (s.seVol !== undefined) storage.setItem("wa2web.seVol", String(clampNumber(s.seVol, SETTINGS_DEFAULTS.seVol, 0, 1)));
    if (s.bgmVol !== undefined) storage.setItem("wa2web.bgmVol", String(clampNumber(s.bgmVol, SETTINGS_DEFAULTS.bgmVol, 0, 1)));
    if (s.allVol !== undefined) storage.setItem("wa2web.allVol", String(clampNumber(s.allVol, SETTINGS_DEFAULTS.allVol, 0, 1)));
    if (s.movieQuality !== undefined) storage.setItem("wa2web.movieQuality", String(clampMovieQuality(s.movieQuality)));
    if (s.eroVoice !== undefined) storage.setItem("wa2web.eroVoice", s.eroVoice ? "1" : "0");
    if (s.skipRead !== undefined) storage.setItem("wa2web.skipRead", s.skipRead ? "1" : "0");
    if (s.dev !== undefined) storage.setItem("wa2web.dev", s.dev ? "1" : "0");
    if (s.unlockAllChoices !== undefined) storage.setItem("wa2web.unlockAllChoices", s.unlockAllChoices ? "1" : "0");
    if (s.hideUnrevealed !== undefined) storage.setItem("wa2web.hideUnrevealed", s.hideUnrevealed ? "1" : "0");
    if (s.translation !== undefined) storage.setItem("wa2web.translation", s.translation);
    if (s.translationPicked !== undefined) {
      if (s.translationPicked) storage.setItem("wa2web.translationPicked", "1");
      else storage.removeItem("wa2web.translationPicked");
    }
    if (s.cc !== undefined) storage.setItem("wa2web.cc", s.cc ? "1" : "0");
    if (s.uiLang !== undefined) storage.setItem("wa2web.uiLang", sanitizeUiLang(s.uiLang));
    if (s.windowOpacity !== undefined) storage.setItem("wa2web.windowOpacity", String(clampWindowOpacity(s.windowOpacity)));
    return true;
  } catch {
    return false;
  }
}

// ---- Global profile (Sys.sav import + live unlocks) -----------------------
// Kept in its own key so a new game, a slot load or an autosave overwrite
// can never erase accumulated read lines, endings or unlock bands.

function stringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

function numberList(v: unknown): number[] {
  return Array.isArray(v)
    ? [...new Set(v.filter((x): x is number => Number.isInteger(x) && (x as number) >= 0))].sort((a, b) => a - b)
    : [];
}

/** Sanitize a stored profile field-by-field; malformed data degrades to an
 * empty (but usable) profile instead of throwing at boot. */
export function sanitizeProfile(raw: unknown): SysProfile | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Partial<SysProfile>;
  if (p.version !== 1) return null;
  const seenPicks: Record<string, number[]> = {};
  if (p.seenPicks && typeof p.seenPicks === "object" && !Array.isArray(p.seenPicks)) {
    for (const [k, v] of Object.entries(p.seenPicks)) {
      const opts = numberList(v).filter((n) => n >= 1);
      if (opts.length > 0) seenPicks[k] = opts;
    }
  }
  const gates: Record<string, number> = {};
  if (p.gates && typeof p.gates === "object" && !Array.isArray(p.gates)) {
    for (const [k, v] of Object.entries(p.gates)) {
      if (typeof v === "number" && Number.isFinite(v)) gates[k] = v;
    }
  }
  let gameFlags: Record<string, number> | undefined;
  if (p.gameFlags && typeof p.gameFlags === "object" && !Array.isArray(p.gameFlags)) {
    gameFlags = {};
    for (const [k, v] of Object.entries(p.gameFlags)) {
      if (typeof v === "number" && Number.isInteger(v)) gameFlags[k] = v;
    }
  }
  return {
    version: 1,
    ...(typeof p.fileName === "string" && p.fileName ? { fileName: p.fileName } : {}),
    importedAt: typeof p.importedAt === "string" ? p.importedAt : new Date().toISOString(),
    readKeys: [...new Set(stringList(p.readKeys))],
    visited: [...new Set(stringList(p.visited))],
    endings: [...new Set(stringList(p.endings))],
    seenPicks,
    cg: numberList(p.cg),
    music: numberList(p.music),
    movies: numberList(p.movies),
    ero: numberList(p.ero),
    gates,
    ...(gameFlags ? { gameFlags } : {}),
  };
}

export function readProfile(storage: Storage | null): SysProfile | null {
  if (!storage) return null;
  let raw: string | null;
  try {
    raw = storage.getItem(storageKey("profile"));
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    return sanitizeProfile(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function writeProfile(storage: Storage | null, p: SysProfile): boolean {
  if (!storage) return false;
  try {
    storage.setItem(storageKey("profile"), JSON.stringify(p));
    return true;
  } catch {
    /* quota: global progress is recoverable by re-importing Sys.sav or backup */
    return false;
  }
}

export function clearProfile(storage: Storage | null): void {
  if (!storage) return;
  try {
    storage.removeItem(storageKey("profile"));
  } catch {
    /* storage unavailable: nothing to clear */
  }
}

// ---- Full backup export / import ------------------------------------------

export interface BuildBackupOptions {
  demo?: boolean;
  /** Override for autosave (used during detached scene replay so the real
   * pre-replay autosave is exported instead of the preview). */
  autosaveOverride?: SaveData | null;
  /** In-memory profile fallback if storage missed a write. */
  profileOverride?: SysProfile | null;
  /** Extra in-memory read keys not yet flushed to storage. */
  extraReadKeys?: Iterable<string>;
}

export function buildFullBackup(
  storage: Storage | null,
  opts: BuildBackupOptions = {},
): { backup: FullBackupData; corruptSkipped: string[] } {
  const corruptSkipped: string[] = [];

  let autosave: SaveData | null;
  if (opts.autosaveOverride !== undefined) {
    autosave = opts.autosaveOverride;
  } else {
    const ar = readAutosaveChecked(storage);
    autosave = ar.ok ? ar.save : null;
    if (!ar.ok && ar.corrupt) corruptSkipped.push("autosave");
  }

  const qr = readQuicksaveChecked(storage);
  const quicksave = qr.ok ? qr.save : null;
  if (!qr.ok && qr.corrupt) corruptSkipped.push("quick save");

  const slots: (SaveData | null)[] = [];
  for (let i = 0; i < SLOT_COUNT; i++) {
    const r = readSlotChecked(storage, i);
    if (r.ok) {
      slots.push(r.save);
    } else {
      slots.push(null);
      if (r.corrupt) corruptSkipped.push(`slot ${String(i + 1).padStart(2, "0")}`);
    }
  }

  const storedProfile = readProfile(storage);
  const profile = storedProfile ?? opts.profileOverride ?? null;

  const readSet = new Set<string>(readReadKeysFromStorage(storage));
  if (opts.extraReadKeys) {
    for (const k of opts.extraReadKeys) {
      if (typeof k === "string") readSet.add(k);
    }
  }
  if (profile) {
    for (const k of profile.readKeys) readSet.add(k);
  }

  const nativeImports = readNativeImportsFromStorage(storage);
  const settings = readStoredSettings(storage);
  const uiLangKnown = readStoredUiLang(storage) !== null;

  const backup: FullBackupData = {
    kind: BACKUP_KIND,
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    source: {
      namespace: getSaveNamespace(),
      ...(opts.demo !== undefined ? { demo: opts.demo } : {}),
    },
    autosave,
    quicksave,
    slots,
    profile,
    readKeys: [...readSet],
    nativeImports,
    settings,
    uiLangKnown,
  };
  return { backup, corruptSkipped };
}

export function serializeBackup(backup: FullBackupData): string {
  const { uiLangKnown, settings, ...rest } = backup;
  if (uiLangKnown === false) {
    // Do not fabricate `uiLang: "en"` when the player never persisted one.
    const { uiLang: _unset, ...withoutUiLang } = settings;
    return JSON.stringify({ ...rest, settings: withoutUiLang });
  }
  return JSON.stringify({ ...rest, settings });
}

export function backupFilename(exportedAt: string = new Date().toISOString()): string {
  const stamp = exportedAt.replace(/[:.]/g, "-").slice(0, 19);
  return `wa2web-backup-${stamp}.json`;
}

export type ParsedJsonImport =
  | { kind: "backup"; backup: FullBackupData }
  | { kind: "save"; save: SaveData };

function validateBackup(raw: Record<string, unknown>): FullBackupData {
  if (raw.version !== BACKUP_VERSION) {
    throw new Error(`unsupported backup version ${String(raw.version)}`);
  }
  const autosave = raw.autosave === null || raw.autosave === undefined
    ? null
    : validateSave(raw.autosave);
  const quicksave = raw.quicksave === null || raw.quicksave === undefined
    ? null
    : validateSave(raw.quicksave);

  const slots: (SaveData | null)[] = new Array(SLOT_COUNT).fill(null);
  if (Array.isArray(raw.slots)) {
    const limit = Math.min(SLOT_COUNT, raw.slots.length);
    for (let i = 0; i < limit; i++) {
      const item = raw.slots[i];
      slots[i] = item === null || item === undefined ? null : validateSave(item);
    }
  } else if (raw.slots !== undefined && raw.slots !== null) {
    throw new Error("backup slots must be an array");
  }

  let profile: SysProfile | null = null;
  if (raw.profile !== null && raw.profile !== undefined) {
    profile = sanitizeProfile(raw.profile);
    if (!profile) throw new Error("backup has an invalid global profile");
  }

  const readKeys = Array.isArray(raw.readKeys)
    ? [...new Set(raw.readKeys.filter((x): x is string => typeof x === "string"))]
    : [];

  const nativeImports: SaveData[] = [];
  if (Array.isArray(raw.nativeImports)) {
    for (const item of raw.nativeImports.slice(0, 100)) {
      nativeImports.push(validateSave(item));
    }
  } else if (raw.nativeImports !== undefined && raw.nativeImports !== null) {
    throw new Error("backup nativeImports must be an array");
  }

  const settings = sanitizeStoredSettings(raw.settings);

  let source: FullBackupData["source"];
  if (isPlainObject(raw.source) && typeof raw.source.namespace === "string") {
    source = {
      namespace: raw.source.namespace,
      ...(typeof raw.source.demo === "boolean" ? { demo: raw.source.demo } : {}),
    };
  }

  return {
    kind: BACKUP_KIND,
    version: BACKUP_VERSION,
    exportedAt: typeof raw.exportedAt === "string" ? raw.exportedAt : new Date().toISOString(),
    ...(source ? { source } : {}),
    autosave,
    quicksave,
    slots,
    profile,
    readKeys,
    nativeImports,
    settings,
    ...(isPlainObject(raw.settings) && isUiLang(raw.settings.uiLang) ? { uiLangKnown: true } : {}),
  };
}

/** Auto-detect and validate either a full backup JSON or a single-save JSON. */
export function parseJsonImport(json: string): ParsedJsonImport {
  const raw: unknown = JSON.parse(json);
  if (isPlainObject(raw) && raw.kind === BACKUP_KIND) {
    return { kind: "backup", backup: validateBackup(raw) };
  }
  return { kind: "save", save: validateSave(raw) };
}

export interface RestoreBackupResult {
  ok: boolean;
  failed: string[];
  counts: {
    slots: number;
    autosave: boolean;
    quicksave: boolean;
    profile: boolean;
    readKeys: number;
    nativeImports: number;
  };
}

function safeRemove(storage: Storage | null, key: string): boolean {
  if (!storage) return false;
  try {
    storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

/** Restore a validated full backup into the active namespace + settings keys.
 * Clears explicitly empty keys first to free quota before writing new data,
 * then writes in priority order and reports any sections storage refused. */
export function restoreFullBackup(storage: Storage | null, backup: FullBackupData): RestoreBackupResult {
  const failed: string[] = [];

  // Merge profile.readKeys + backup.readKeys so skip-read always matches.
  const mergedRead = new Set<string>(backup.readKeys);
  if (backup.profile) {
    for (const k of backup.profile.readKeys) mergedRead.add(k);
  }
  const readKeys = [...mergedRead];

  // Phase 1: remove keys that are empty in the backup to free browser quota.
  if (!backup.autosave) safeRemove(storage, storageKey("autosave"));
  if (!backup.quicksave) safeRemove(storage, storageKey("quicksave"));
  for (let i = 0; i < SLOT_COUNT; i++) {
    if (!backup.slots[i]) safeRemove(storage, SLOT_KEY(i));
  }
  if (!backup.profile) clearProfile(storage);
  if (readKeys.length === 0) safeRemove(storage, storageKey(READ_KEYS_KEY));
  if (backup.nativeImports.length === 0) safeRemove(storage, storageKey(NATIVE_IMPORTS_KEY));

  // Phase 2: write in priority order (settings -> profile -> autosave ->
  // quicksave -> slots -> read lines -> imported PC saves).
  // A pre-i18n backup carries no `uiLang`; writing the sanitized default would
  // silently reset the player's interface language, so leave that key alone.
  const { uiLang: _ignoredUiLang, ...legacySettings } = backup.settings;
  if (!writeStoredSettings(storage, backup.uiLangKnown ? backup.settings : legacySettings)) {
    failed.push("settings");
  }

  let profileOk = false;
  if (backup.profile) {
    profileOk = writeProfile(storage, backup.profile);
    if (!profileOk) failed.push("global profile");
  }

  let autosaveOk = false;
  if (backup.autosave) {
    autosaveOk = writeAutosave(storage, backup.autosave, { preserveUpdatedAt: true });
    if (!autosaveOk) failed.push("autosave");
  }

  let quicksaveOk = false;
  if (backup.quicksave) {
    quicksaveOk = writeQuicksave(storage, backup.quicksave, { preserveUpdatedAt: true });
    if (!quicksaveOk) failed.push("quick save");
  }

  let slotCount = 0;
  for (let i = 0; i < SLOT_COUNT; i++) {
    const s = backup.slots[i];
    if (!s) continue;
    if (writeSlot(storage, i, s, { preserveUpdatedAt: true })) {
      slotCount++;
    } else {
      failed.push(`slot ${String(i + 1).padStart(2, "0")}`);
    }
  }

  let readKeysCount = 0;
  if (readKeys.length > 0) {
    if (writeReadKeysToStorage(storage, readKeys)) {
      readKeysCount = readKeys.length;
    } else {
      failed.push("read history");
    }
  }

  let nativeCount = 0;
  if (backup.nativeImports.length > 0) {
    if (writeNativeImportsToStorage(storage, backup.nativeImports)) {
      nativeCount = Math.min(backup.nativeImports.length, 100);
    } else {
      failed.push("imported PC saves");
    }
  }

  return {
    ok: failed.length === 0,
    failed,
    counts: {
      slots: slotCount,
      autosave: autosaveOk,
      quicksave: quicksaveOk,
      profile: profileOk,
      readKeys: readKeysCount,
      nativeImports: nativeCount,
    },
  };
}

export type BackupSummaryPart =
  | { kind: "slots"; n: number }
  | { kind: "autosave" }
  | { kind: "quicksave" }
  | { kind: "profile" }
  | { kind: "read"; n: number }
  | { kind: "native"; n: number }
  | { kind: "settings" };

/** Structural summary of a backup. The UI layer turns these into text, so the
 * engine never carries display strings that a translation would have to fork. */
export function backupSummaryParts(backup: FullBackupData): BackupSummaryPart[] {
  const slotCount = backup.slots.filter((s) => s !== null).length;
  const readCount = new Set([...backup.readKeys, ...(backup.profile?.readKeys ?? [])]).size;
  const parts: BackupSummaryPart[] = [];
  if (slotCount > 0) parts.push({ kind: "slots", n: slotCount });
  if (backup.autosave) parts.push({ kind: "autosave" });
  if (backup.quicksave) parts.push({ kind: "quicksave" });
  if (backup.profile) parts.push({ kind: "profile" });
  if (readCount > 0) parts.push({ kind: "read", n: readCount });
  if (backup.nativeImports.length > 0) parts.push({ kind: "native", n: backup.nativeImports.length });
  parts.push({ kind: "settings" });
  return parts;
}

export interface StorageSummary {
  slots: number;
  corruptSlots: number;
  hasAutosave: boolean;
  corruptAutosave: boolean;
  hasQuicksave: boolean;
  corruptQuicksave: boolean;
  hasProfile: boolean;
  readLines: number;
  nativeImports: number;
  bytes: number;
  hasAnyProgress: boolean;
  lastBackupAt: string | null;
}

export function storageSummary(
  storage: Storage | null,
  opts: { extraReadKeys?: Iterable<string>; profileOverride?: SysProfile | null } = {},
): StorageSummary {
  let slots = 0;
  let corruptSlots = 0;
  for (let i = 0; i < SLOT_COUNT; i++) {
    const r = readSlotChecked(storage, i);
    if (r.ok) slots++;
    else if (r.corrupt) corruptSlots++;
  }
  const ar = readAutosaveChecked(storage);
  const qr = readQuicksaveChecked(storage);
  const profile = readProfile(storage) ?? opts.profileOverride ?? null;
  const readSet = new Set<string>(readReadKeysFromStorage(storage));
  if (opts.extraReadKeys) {
    for (const k of opts.extraReadKeys) {
      if (typeof k === "string") readSet.add(k);
    }
  }
  if (profile) {
    for (const k of profile.readKeys) readSet.add(k);
  }
  const nativeImports = readNativeImportsFromStorage(storage).length;

  // Estimate UTF-16 byte footprint across active-namespace + settings keys.
  const keysToMeasure: string[] = [
    storageKey("autosave"),
    storageKey("quicksave"),
    storageKey("profile"),
    storageKey(READ_KEYS_KEY),
    storageKey(NATIVE_IMPORTS_KEY),
    ...SETTINGS_KEYS,
  ];
  for (let i = 0; i < SLOT_COUNT; i++) keysToMeasure.push(SLOT_KEY(i));
  let chars = 0;
  for (const key of keysToMeasure) {
    const v = safeGet(storage, key);
    if (v !== null) chars += key.length + v.length;
  }

  return {
    slots,
    corruptSlots,
    hasAutosave: ar.ok,
    corruptAutosave: !ar.ok && ar.corrupt,
    hasQuicksave: qr.ok,
    corruptQuicksave: !qr.ok && qr.corrupt,
    hasProfile: profile !== null,
    readLines: readSet.size,
    nativeImports,
    bytes: chars * 2,
    hasAnyProgress:
      slots > 0 || ar.ok || qr.ok || profile !== null || readSet.size > 0 || nativeImports > 0,
    lastBackupAt: readLastBackupAt(storage),
  };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function readLastBackupAt(storage: Storage | null): string | null {
  const raw = safeGet(storage, storageKey("lastBackupAt"));
  return raw && /^\d{4}-\d{2}-\d{2}T/.test(raw) ? raw : null;
}

export function writeLastBackupAt(storage: Storage | null, iso: string): boolean {
  if (!storage) return false;
  try {
    storage.setItem(storageKey("lastBackupAt"), iso);
    return true;
  } catch {
    return false;
  }
}

export function download(filename: string, text: string): void {
  const blob = new Blob([text], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  document.body?.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function saveFilename(save: SaveData): string {
  const stamp = save.updatedAt.replace(/[:.]/g, "-");
  const pos = `${save.position.script}-${save.position.event}`;
  const rand = Math.random().toString(36).slice(2, 8);
  return `wa2web-${pos}-${stamp}-${rand}.json`;
}

export function freshFlags(): Flags {
  return { aff: {}, set: {} };
}
