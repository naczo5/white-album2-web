// Reader presentation: weather particles, screen shake, calendar stamps.
//
// The pure resolvers are DOM-free (unit-pinned); the DOM layer below owns at
// most one canvas per reader and one rAF loop. Everything here is driven by
// high-confidence .bnr presentation records only (docs/QA.md).

import "./effects.css";
import { animationSpec, imageUrl } from "../engine/assets";
import { isEventInExecutedRanges } from "../engine/cfg-vm";
import type { InasAnimation } from "../engine/types";
import { advanceInasPlayer, createInasPlayer, type InasPlayerState } from "./bmp";

const UNCHANGED = -1000;
const WEATHER_CURVE = Array.from({ length: 256 }, (_, i) => Math.round(Math.sin((i * Math.PI) / 128) * 4096));
const PROVEN_SHAKE_TYPES = new Set([0, 1, 2, 9, 12, 13, 15]);

/** Shake `frames` are engine frames at 60 Hz. The peer's
 * `AddShakeAnimation` builds `frame/2` two-segment tweens of `FrameTime`
 * (1/60 s), so the total is `frames * 1000/60` ms — a 30-frame shake is
 * 0.5 s, not 1 s. */
export const SCRIPT_FRAME_MS = 1000 / 60;
export const CALENDAR_HIDE_MS = 2500;

export type WeatherMode = 0 | 1 | 3 | 4 | 6;

export interface WeatherState {
  mode: WeatherMode;
  /** Engine pixel speeds per script tick (renderer scales them to the frame). */
  sx: number;
  sy: number;
  count: number;
  turb?: number;
  /** Native weather layer priority (`0 | 1 | 2`). Controls z-ordering
   * relative to overlays and the text window when specified. */
  flag2?: number;
  /** High bits (`code & 0xe00`) from SetWeather/SetWeather2 (perspective/mixed snow). */
  flags?: number;
  /** Native weather scope (0/1/2). Selects the tint group, while depth
   * ordering still uses one canvas above the stage. */
  index?: number;
}

export interface WeatherRec {
  ev: number;
  layer?: "bak" | "grp";
  weather?: {
    mode?: number;
    sx?: number;
    sy?: number;
    count?: number;
    turb?: number;
    flag2?: number;
    index?: number;
  };
  weatherStop?: boolean;
  conf: string;
}

export interface CalendarRec {
  ev: number;
  cal?: { year: number; month: number; day: number; dow: number; mode?: number; display?: boolean };
  conf: string;
}

export interface ShakeCue {
  type: number;
  strength: number;
  frames: number;
  direction?: number;
  speed?: number;
  scope?: number;
  wait?: boolean;
}

export interface ShakeRec {
  ev: number;
  shake?: ShakeCue;
  shakeStop?: boolean;
  conf: string;
}

export interface CalendarStamp {
  year: number;
  month: number;
  day: number;
  dow: number;
  mode?: number;
  display?: boolean;
  /** Statement anchor (for the "is this a new record?" cursor). */
  ev: number;
  /** Stable source index, so two records at one event can still be told apart. */
  seq: number;
}

export function isWeatherMode(mode: number): mode is WeatherMode {
  // Engine mapping (Wa2EngineMain.SetWeather switches on the low byte):
  // 0 = rain (legacy), 1 = sakura petals, 3 = snow, 4 = rain,
  // 6 = snow with turbulence (heavier). SetWeather carries visual flag bits
  // in 0x100/0x200/0x400/0x800 (corpus modes are 257/259/260), so callers
  // compare the byte, not the raw argument.
  return mode === 0 || mode === 1 || mode === 3 || mode === 4 || mode === 6;
}

/** SetWeather's first argument packs the mode in its low byte and visual
 * variant flags above it. Only the proven low-byte modes are rendered. */
export function normalizeWeatherMode(raw: number): WeatherMode | null {
  const mode = raw & 0xff;
  return isWeatherMode(mode) ? mode : null;
}

function inExecutedRanges(
  ranges: readonly [number, number][] | undefined,
  ev: number,
  current: number,
): boolean {
  // Same guard as the reader's visual timelines: the event being displayed is
  // live even when cfg replay ranges only cover earlier statements.
  const idx = Math.floor(ev);
  return idx === current || isEventInExecutedRanges(ranges, idx);
}

function mergedNumber(v: number | undefined, fallback: number): number {
  if (v === undefined || v === UNCHANGED || !Number.isFinite(v)) return fallback;
  return v;
}

function mergedOptional(v: number | undefined, fallback: number | undefined): number | undefined {
  if (v === undefined || v === UNCHANGED || !Number.isFinite(v)) return fallback;
  return v;
}

function clampSpeed(v: number): number {
  return Math.max(-1200, Math.min(1200, v));
}

function mergeWeather(
  prev: WeatherState | null,
  w: NonNullable<WeatherRec["weather"]>,
): WeatherState | null {
  const rawMode = w.mode === undefined || w.mode === UNCHANGED ? null : w.mode;
  const mode = rawMode === null ? null : normalizeWeatherMode(rawMode);
  // Unknown low byte: keep the previous system (confidence gate), never guess.
  if (rawMode !== null && mode === null) return prev;
  const prevMode: WeatherMode | null = prev ? prev.mode : null;
  if (prevMode === null && mode === null) return null;
  const next: WeatherState = {
    mode: mode ?? prevMode!,
    sx: mergedNumber(w.sx, prev ? prev.sx : 0),
    sy: mergedNumber(w.sy, prev ? prev.sy : 12),
    count: mergedNumber(w.count, prev ? prev.count : 120),
  };
  const turb = mergedOptional(w.turb, mode === null ? prev?.turb : prev?.turb === undefined ? undefined : 0);
  if (turb !== undefined) next.turb = turb;
  const flag2 = mergedOptional(w.flag2, prev?.flag2);
  if (flag2 !== undefined) next.flag2 = flag2;
  const rawFlags = rawMode === null ? prev?.flags : ((rawMode & 0xe00) || undefined);
  if (rawFlags !== undefined && rawFlags !== 0) next.flags = rawFlags;
  const index = mergedOptional(w.index, prev?.index);
  if (index !== undefined) next.index = index;
  return next;
}

/** Latest weather state at/before `event` (ChangeWeather + BG-clear semantics).
 *
 * A full SetWeather/SetWeather2 record starts a system. ChangeWeather records
 * may carry only some fields; `-1000` (and an absent field) keeps the previous
 * value, exactly like the engine's ChangeWeather. A change with no active
 * system is a no-op. ResetWeather (`weatherStop`) clears weather, and — matching
 * WA2.exe 0x40b8fe-0x40b914 -> 0x406db0(1) — completing an ordinary background
 * transition (`layer === "bak"`, not an event CG `layer === "grp"`) also clears
 * weather whose scope (`index`) is 0 (default). Unknown modes are ignored
 * rather than guessed. */
export function resolveWeather(
  recs: readonly WeatherRec[] | null | undefined,
  event: number,
  executedRanges?: readonly [number, number][],
): WeatherState | null {
  if (!recs?.length) return null;
  const ordered = recs
    .map((r, i) => ({ r, i }))
    .sort((a, b) => a.r.ev - b.r.ev || a.i - b.i);
  let state: WeatherState | null = null;
  for (const { r } of ordered) {
    if (r.conf !== "high" || r.ev > event) continue;
    if (!inExecutedRanges(executedRanges, r.ev, event)) continue;
    if (r.layer === "bak" && state && (state.index ?? 0) === 0) {
      state = null;
    }
    if (r.weatherStop) state = null;
    if (r.weather) state = mergeWeather(state, r.weather);
  }
  if (!state) return null;
  return {
    ...state,
    sx: clampSpeed(state.sx),
    sy: clampSpeed(state.sy),
    count: Math.max(0, Math.min(1200, Math.round(state.count))),
  };
}

/** Whether a `ResetWeather` `(4,175)` high-confidence record crosses `(from, to]`. */
export function hasWeatherStop(
  recs: readonly WeatherRec[] | null | undefined,
  from: number,
  to: number,
  executedRanges?: readonly [number, number][],
): boolean {
  if (!recs?.length || to <= from) return false;
  for (const r of recs) {
    if (r.conf !== "high" || !r.weatherStop) continue;
    if (r.ev <= from || r.ev > to) continue;
    if (!inExecutedRanges(executedRanges, r.ev, to)) continue;
    return true;
  }
  return false;
}

/** Whether a backdrop cut `(4,146)`/`(4,148)` crossed `(from, to]` after any `ResetWeather`. */
export function hasWeatherBackdropReset(
  recs: readonly WeatherRec[] | null | undefined,
  from: number,
  to: number,
  executedRanges?: readonly [number, number][],
): boolean {
  if (!recs?.length || to <= from) return false;
  let lastReset = -1;
  let lastBak = -1;
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i]!;
    if (r.conf !== "high" || r.ev <= from || r.ev > to) continue;
    if (!inExecutedRanges(executedRanges, r.ev, to)) continue;
    const ord = r.ev * 10_000 + i;
    if (r.weatherStop) lastReset = Math.max(lastReset, ord);
    else if (r.layer === "bak") lastBak = Math.max(lastBak, ord);
  }
  return lastBak > lastReset;
}

/** Latest calendar stamp at/before the event. The reader only shows a stamp
 * when this record is *new* (forward step / skip), never on a re-render or a
 * loaded save, so the badge behaves like the transient engine popup. */
export function resolveCalendar(
  recs: readonly CalendarRec[] | null | undefined,
  event: number,
  executedRanges?: readonly [number, number][],
): CalendarStamp | null {
  if (!recs?.length) return null;
  let out: CalendarStamp | null = null;
  const ordered = recs
    .map((r, i) => ({ r, i }))
    .sort((a, b) => a.r.ev - b.r.ev || a.i - b.i);
  for (const { r, i } of ordered) {
    if (r.conf !== "high" || r.ev > event) continue;
    if (!inExecutedRanges(executedRanges, r.ev, event)) continue;
    if (!r.cal) continue;
    out = { ...r.cal, ev: r.ev, seq: i };
  }
  return out;
}

/** Legacy records have no display bit and cannot safely drive the popup. */
export function calendarPopupAction(stamp: CalendarStamp): "show" | "hide" | null {
  return stamp.display === true ? "show" : stamp.display === false ? "hide" : null;
}

const WEEKDAYS = [
  "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday",
];

/** "2012.11.14 · Wednesday". `dow` is the engine's 0..6 weekday index
 * (0 = Sunday, the C# DateTime.DayOfWeek order used by the PC build). */
export function formatCalendar(c: { year: number; month: number; day: number; dow: number }): string {
  const date = `${c.year}.${String(c.month).padStart(2, "0")}.${String(c.day).padStart(2, "0")}`;
  const weekday = Number.isInteger(c.dow) && c.dow >= 0 && c.dow < WEEKDAYS.length
    ? WEEKDAYS[c.dow]
    : "";
  return weekday ? `${date} · ${weekday}` : date;
}

/** Native shake frame count after resolving -1 (15f) / -2 (30f) sentinels. */
export function normalizeShakeFrames(frames: number): number {
  if (!Number.isFinite(frames)) return 0;
  if (frames === -1) return 15;
  if (frames === -2) return 30;
  return frames > 0 ? Math.min(600, Math.round(frames)) : 0;
}

/** Shake duration in ms: `frames * 1000/60` (engine 60 Hz frame).
 * Capped so a corrupt frame count cannot wedge the frame. */
export function shakeDurationMs(frames: number): number {
  if (!Number.isFinite(frames) || (frames <= 0 && frames !== -1 && frames !== -2)) return 0;
  const norm = normalizeShakeFrames(frames);
  if (norm <= 0) return 0;
  return Math.min(10_000, Math.round(norm * SCRIPT_FRAME_MS));
}

export function isValidShakeCue(cue: ShakeCue | undefined): cue is ShakeCue {
  if (!cue || !PROVEN_SHAKE_TYPES.has(cue.type)) return false;
  if (cue.scope !== undefined && cue.scope !== 0 && cue.scope !== 0x100 && cue.scope !== 0x200) return false;
  if ((cue.type === 2 || cue.type === 15) && cue.strength === 0) return false;
  return true;
}

/** Latest valid shake crossing `(from, to]`. Same-step re-renders pass
 * from === to and never replay; skipped directive events are crossed, so their
 * shake still fires once. `shakeStop` cancels prior crossed cues. */
export function resolveShakeCue(
  recs: readonly ShakeRec[] | null | undefined,
  from: number,
  to: number,
  executedRanges?: readonly [number, number][],
): (ShakeCue & { ev: number }) | null {
  if (!recs?.length || to <= from) return null;
  let out: (ShakeCue & { ev: number }) | null = null;
  const ordered = recs
    .map((r, i) => ({ r, i }))
    .sort((a, b) => a.r.ev - b.r.ev || a.i - b.i);
  for (const { r } of ordered) {
    if (r.conf !== "high") continue;
    if (r.ev <= from || r.ev > to) continue;
    if (!inExecutedRanges(executedRanges, r.ev, to)) continue;
    if (r.shakeStop) {
      out = null;
      continue;
    }
    if (!isValidShakeCue(r.shake)) continue;
    out = { ...r.shake, ev: r.ev };
  }
  return out;
}

/** Whether a `StopShake` `(4,151)` high-confidence record crosses `(from, to]`. */
export function hasShakeStop(
  recs: readonly ShakeRec[] | null | undefined,
  from: number,
  to: number,
  executedRanges?: readonly [number, number][],
): boolean {
  if (!recs?.length || to <= from) return false;
  for (const r of recs) {
    if (r.conf !== "high" || !r.shakeStop) continue;
    if (r.ev <= from || r.ev > to) continue;
    if (!inExecutedRanges(executedRanges, r.ev, to)) continue;
    return true;
  }
  return false;
}

/** Active continuous (`frames === 0`) shake at `event`, if any, for load/seek parity. */
export function resolveActiveShake(
  recs: readonly ShakeRec[] | null | undefined,
  event: number,
  executedRanges?: readonly [number, number][],
): (ShakeCue & { ev: number; seq: number }) | null {
  if (!recs?.length) return null;
  let active: (ShakeCue & { ev: number; seq: number }) | null = null;
  const ordered = recs
    .map((r, i) => ({ r, i }))
    .sort((a, b) => a.r.ev - b.r.ev || a.i - b.i);
  for (const { r, i } of ordered) {
    if (r.conf !== "high" || r.ev > event) continue;
    if (!inExecutedRanges(executedRanges, r.ev, event)) continue;
    if (r.shakeStop) {
      active = null;
      continue;
    }
    if (!isValidShakeCue(r.shake)) continue;
    active = r.shake.frames === 0 ? { ...r.shake, ev: r.ev, seq: i } : null;
  }
  return active;
}

// ---- Weather canvas layer ------------------------------------------------

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  len: number;
  alpha: number;
  angle: number;
  spin: number;
  sway: number;
  swayAmp: number;
  phase: number;
}

class WeatherLayer {
  readonly reader: HTMLElement;
  readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D | null;
  private state: WeatherState | null = null;
  private renderState: WeatherState | null = null;
  private stopping = false;
  private chapter = "";
  private rainAni: { file: string; spec: InasAnimation; textures: (HTMLImageElement | null)[]; player: InasPlayerState; elapsed: number } | null = null;
  private particles: Particle[] = [];
  private w = 1280;
  private h = 720;
  private dpr = 1;
  private measured = false;
  private raf: number | null = null;
  private last = 0;
  private time = 0;
  private ro: ResizeObserver | null = null;
  private reduced = false;
  private readonly mq: MediaQueryList | null;
  live = false;

  private readonly onVisibility = () => {
    if (typeof document !== "undefined" && document.hidden) this.stop();
    else this.sync();
  };

  private readonly onResize = () => {
    if (this.measure()) {
      this.seed();
      this.draw();
    }
  };

  private readonly onMotion = () => {
    this.reduced = this.mq?.matches ?? false;
    if (this.reduced) {
      this.stop();
      // A lighter static field, not the full animated density.
      this.seed();
      this.draw();
    } else {
      // Turning reduced-motion off must restore the full count; `sync()`
      // alone kept the reduced cap of 120.
      this.seed();
      this.draw();
      this.sync();
    }
  };

  constructor(reader: HTMLElement) {
    this.reader = reader;
    this.canvas = document.createElement("canvas");
    this.canvas.className = "weather-layer";
    this.canvas.hidden = true;
    this.canvas.setAttribute("aria-hidden", "true");
    // Exactly one weather layer per reader: a rebuilt skeleton must not leave
    // a stale canvas behind.
    reader.querySelectorAll(":scope > .weather-layer").forEach((el) => el.remove());
    reader.appendChild(this.canvas);
    this.ctx = this.canvas.getContext("2d");
    this.mq = typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)")
      : null;
    this.reduced = this.mq?.matches ?? false;
    if (this.mq) {
      if (typeof this.mq.addEventListener === "function") {
        this.mq.addEventListener("change", this.onMotion);
      } else {
        // Safari < 14
        (this.mq as MediaQueryList & { addListener?: (fn: () => void) => void })
          .addListener?.(this.onMotion);
      }
    }
    if (typeof ResizeObserver !== "undefined") {
      this.ro = new ResizeObserver(this.onResize);
      this.ro.observe(reader);
      const stage = reader.querySelector(":scope > .stage");
      if (stage) this.ro.observe(stage);
    }
    if (typeof window !== "undefined") window.addEventListener("resize", this.onResize);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.onVisibility);
    }
    this.measure();
  }

  private measure(): boolean {
    const stage = this.reader.querySelector(":scope > .stage") as HTMLElement | null;
    // Use clientWidth/clientHeight on .stage so active shake transforms never
    // skew the backing canvas buffer size.
    const sw = stage?.clientWidth ?? 0;
    const sh = stage?.clientHeight ?? 0;
    const rect = sw > 0 && sh > 0 ? null : this.reader.getBoundingClientRect();
    const w = Math.max(1, Math.round(sw > 0 && sh > 0 ? sw : (rect?.width || this.canvas.clientWidth || 1280)));
    const h = Math.max(1, Math.round(sw > 0 && sh > 0 ? sh : (rect?.height || this.canvas.clientHeight || 720)));
    const dpr = Math.min(2, Math.max(1, (typeof window !== "undefined" && window.devicePixelRatio) || 1));
    if (this.measured && w === this.w && h === this.h && dpr === this.dpr) return false;
    this.measured = true;
    this.w = w;
    this.h = h;
    this.dpr = dpr;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
    return true;
  }

  private sameState(a: WeatherState | null, b: WeatherState | null): boolean {
    if (!a || !b) return a === b;
    // `index` / `flag2` are layer/z-order hints, not a particle identity:
    // index/priority-only ChangeWeather calls must not reseed the field.
    return a.mode === b.mode && a.sx === b.sx && a.sy === b.sy &&
      a.count === b.count && a.turb === b.turb && (a.flags ?? 0) === (b.flags ?? 0);
  }

  private syncLayerOrder(cfg: WeatherState | null): void {
    if (!cfg) {
      this.canvas.classList.remove("weather-environment");
      this.canvas.style.removeProperty("z-index");
      return;
    }
    this.canvas.classList.toggle("weather-environment", cfg.mode !== 0 && !cfg.index);
    if (cfg.flag2 === 0) this.canvas.style.zIndex = "10";
    else if (cfg.flag2 === 1) this.canvas.style.zIndex = "65";
    else if (cfg.flag2 === 2) this.canvas.style.zIndex = "82";
    else this.canvas.style.removeProperty("z-index");
  }

  private loadRainAnimation(chapter: string): void {
    const spec = animationSpec("雨640x360.ani", chapter);
    if (!spec || typeof Image === "undefined") {
      this.rainAni = null;
      return;
    }
    const key = `${chapter}:雨640x360.ani`;
    if (this.rainAni?.file === key) return;
    const entry = {
      file: key,
      spec,
      textures: new Array<HTMLImageElement | null>(spec.textures.length).fill(null),
      player: advanceInasPlayer(createInasPlayer(), spec, 60),
      elapsed: 0,
    };
    this.rainAni = entry;
    spec.textures.forEach((texName, idx) => {
      const url = imageUrl(texName, chapter);
      if (!url) return;
      const img = new Image();
      img.decoding = "async";
      img.onload = () => {
        if (this.rainAni === entry) entry.textures[idx] = img;
      };
      img.src = url;
    });
  }

  setState(next: WeatherState | null, opts?: { gradual?: boolean; force?: boolean; bakReset?: boolean; chapter?: string }): void {
    const chapter = opts?.chapter ?? this.chapter;
    this.chapter = chapter;
    const forcedClear = !!opts?.force || (!!opts?.bakReset && (this.renderState?.index ?? 0) === 0);
    const activeBefore = this.state ?? (this.stopping ? this.renderState : null);
    const keepRetiring = !next && !forcedClear && (this.stopping || (!!opts?.gradual && !!this.state));
    if (keepRetiring && !this.reduced && this.particles.length > 0 && activeBefore?.mode !== 0) {
      // Forward ResetWeather (4,175): retire active particles naturally off-screen
      // and preserve that retirement across subsequent null-state renders until
      // particles drain, a seek/movie, or an explicit backdrop clear occurs.
      this.stopping = true;
      if (this.state) {
        this.renderState = { ...this.state };
        this.state = null;
      }
      this.sync();
      return;
    }
    if (this.sameState(this.state, next) && !this.stopping) {
      if (next && this.state) {
        this.state.index = next.index;
        this.state.flag2 = next.flag2;
        if (this.renderState) {
          this.renderState.index = next.index;
          this.renderState.flag2 = next.flag2;
        }
        this.syncLayerOrder(this.state);
        if (next.mode === 0) this.loadRainAnimation(chapter);
      }
      this.sync();
      return;
    }
    this.stopping = false;
    this.state = next ? { ...next } : null;
    this.renderState = this.state ? { ...this.state } : null;
    this.time = 0;
    if (!this.state) {
      this.rainAni = null;
      this.particles = [];
      this.syncLayerOrder(null);
      this.stop();
      this.canvas.hidden = true;
      this.clear();
      return;
    }
    if (this.state.mode === 0) this.loadRainAnimation(chapter);
    else this.rainAni = null;
    this.canvas.hidden = false;
    this.syncLayerOrder(this.state);
    this.measure();
    this.seed();
    this.draw();
    this.sync();
  }

  setLive(live: boolean): void {
    this.live = live;
    this.sync();
  }

  private sync(): void {
    const active = this.state ?? (this.stopping ? this.renderState : null);
    if (!active) {
      this.stop();
      this.canvas.hidden = true;
      return;
    }
    this.canvas.hidden = false;
    if (!this.stopping && active.count <= 0 && active.mode !== 0) {
      this.clear();
      this.stop();
      return;
    }
    if (!this.live || this.reduced || this.canvas.isConnected === false ||
      (typeof document !== "undefined" && document.hidden)) {
      this.stop();
      return;
    }
    if (this.raf === null) {
      this.last = 0;
      this.raf = requestAnimationFrame(this.frame);
    }
  }

  private readonly frame = (now: number) => {
    this.raf = null;
    const active = this.state ?? (this.stopping ? this.renderState : null);
    if (!active || !this.live || this.reduced ||
      (typeof document !== "undefined" && document.hidden) ||
      this.canvas.isConnected === false) {
      return;
    }
    const dt = this.last > 0 ? Math.min(0.1, (now - this.last) / 1000) : 1 / 60;
    this.last = now;
    this.step(dt);
    this.draw();
    if (this.state || (this.stopping && this.particles.length > 0)) {
      this.raf = requestAnimationFrame(this.frame);
    } else if (this.stopping) {
      this.stopping = false;
      this.renderState = null;
      this.syncLayerOrder(null);
      this.canvas.hidden = true;
      this.clear();
    }
  };

  private stop(): void {
    if (this.raf !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.raf);
    }
    this.raf = null;
  }

  private clear(): void {
    this.ctx?.clearRect(0, 0, this.w, this.h);
  }

  private seed(): void {
    const cfg = this.state ?? (this.stopping ? this.renderState : null);
    this.particles = [];
    if (!cfg) return;
    const scale = this.h / 720;
    const baseVx = clampSpeed(cfg.sx) * 3 * scale;
    const baseVy = clampSpeed(cfg.sy) * 6 * scale;
    const isRain = cfg.mode === 4 || cfg.mode === 0;
    const cap = isRain ? 420 : cfg.mode === 1 ? 260 : 520;
    const maxCount = this.reduced ? Math.min(120, cap) : cap;
    const rawCount = cfg.mode === 0 && cfg.count <= 0 ? 180 : cfg.count;
    const count = Math.min(maxCount, Math.max(0, Math.round(rawCount)));
    const turb = Math.max(0, Math.min(100, cfg.turb ?? 0));
    const flags = cfg.flags ?? 0;
    for (let i = 0; i < count; i++) {
      const rand = Math.random;
      const snow = cfg.mode === 3 || cfg.mode === 6;
      const petal = cfg.mode === 1;
      const snowTier = snow && (flags & 0x600) ? rand() : 1;
      const size = petal
        ? 2.4 + rand() * 3.2
        : snow
          ? snowTier < 0.08 && (flags & 0x200)
            ? 3.2 + rand() * 2.2
            : snowTier < 0.22 && (flags & 0x400)
              ? 2.0 + rand() * 1.8
              : (cfg.mode === 6 ? 1.6 : 1) + rand() * (cfg.mode === 6 ? 2.4 : 1.5)
          : 1;
      this.particles.push({
        x: rand() * this.w,
        y: rand() * this.h,
        vx: baseVx + (rand() - 0.5) * (isRain ? 18 : 10) * scale,
        vy: (baseVy === 0 ? 0 : baseVy) * (0.62 + rand() * 0.76),
        size,
        len: isRain ? 8 + rand() * 14 : 0,
        alpha: isRain ? 0.25 + rand() * 0.3 : snow && (flags & 0x800) ? 0.55 + rand() * 0.3 : 0.35 + rand() * 0.5,
        angle: rand() * Math.PI * 2,
        spin: (rand() - 0.5) * 2.6,
        sway: 0.5 + rand() * 1.6,
        swayAmp: petal
          ? 20 + rand() * 24
          : snow
            ? (cfg.mode === 6 ? 12 : 5) + rand() * 12 + turb * 0.25
            : 0,
        phase: rand() * Math.PI * 2,
      });
    }
  }

  private step(dt: number): void {
    const cfg = this.state ?? (this.stopping ? this.renderState : null);
    if (!cfg) return;
    if (cfg.mode === 0 && this.rainAni && this.rainAni.spec.frames.length > 0 && this.rainAni.spec.clips.length > 0) {
      this.rainAni.elapsed += dt * 60;
      while (this.rainAni.elapsed >= 1) {
        this.rainAni.elapsed -= 1;
        this.rainAni.player = advanceInasPlayer(this.rainAni.player, this.rainAni.spec, 60);
      }
    }
    this.time += dt;
    const persp = cfg.mode === 3 && ((cfg.flags ?? 0) & 0x800) !== 0;
    const keep: Particle[] = this.stopping ? [] : this.particles;
    for (const p of this.particles) {
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      if (persp) {
        p.x += ((p.x - this.w * 0.5) / Math.max(1, this.w * 0.5)) * 18 * (p.size / 2) * dt;
      }
      if (p.swayAmp > 0) {
        p.x += Math.sin(this.time * p.sway + p.phase) * p.swayAmp * dt;
      }
      if (cfg.mode === 1) p.angle += p.spin * dt;
      const outY = p.y > this.h + 48 || p.y < -48;
      const outX = p.x > this.w + 48 || p.x < -48;
      if (this.stopping) {
        if (!outY && !outX) keep.push(p);
        continue;
      }
      // Wrap with a small margin so particles re-enter rather than pop at an
      // edge. Upward-moving systems (negative sy) wrap the other way too.
      if (p.y > this.h + 48) {
        p.y = -48;
        p.x = Math.random() * this.w;
      } else if (p.y < -48) {
        p.y = this.h + 48;
        p.x = Math.random() * this.w;
      }
      if (p.x > this.w + 48) p.x = -48;
      else if (p.x < -48) p.x = this.w + 48;
    }
    if (this.stopping) this.particles = keep;
  }

  private draw(): void {
    const ctx = this.ctx;
    const cfg = this.state ?? (this.stopping ? this.renderState : null);
    if (!ctx || !cfg) return;
    ctx.clearRect(0, 0, this.w, this.h);
    if (cfg.mode === 0 && this.rainAni && this.rainAni.spec.frames.length > 0 && this.rainAni.player.frame !== null) {
      const framePieces = this.rainAni.spec.frames[this.rainAni.player.frame];
      if (framePieces && framePieces.some((pc) => this.rainAni!.textures[pc[0]!]?.complete)) {
        const sx = this.w / 1280;
        const sy = this.h / 720;
        for (const pc of framePieces) {
          const [texIdx = 0, srcX = 0, srcY = 0, pw = 0, ph = 0, px = 0, py = 0] = pc;
          const tex = this.rainAni.textures[texIdx];
          if (!tex || !tex.complete || pw <= 0 || ph <= 0) continue;
          const dx = (640 + px * 2) * sx;
          const dy = (360 + py * 2) * sy;
          ctx.drawImage(tex, srcX, srcY, pw, ph, dx, dy, pw * 2 * sx, ph * 2 * sy);
        }
        return;
      }
    }
    if (cfg.mode === 4 || cfg.mode === 0) {
      ctx.lineCap = "round";
      ctx.lineWidth = 1.1;
      for (const p of this.particles) {
        ctx.strokeStyle = `rgba(196, 232, 248, ${p.alpha})`;
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(p.x - p.vx * 0.018, p.y - (p.len + Math.abs(p.vy) * 0.016));
        ctx.stroke();
      }
      return;
    }
    if (cfg.mode === 1) {
      for (const p of this.particles) {
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.angle);
        ctx.fillStyle = `rgba(243, 182, 207, ${p.alpha})`;
        ctx.beginPath();
        ctx.ellipse(0, 0, p.size, p.size * 0.55, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
      return;
    }
    // Snow: light (3) is small/faint, heavy (6) is larger/brighter.
    for (const p of this.particles) {
      ctx.fillStyle = cfg.mode === 6
        ? `rgba(240, 252, 255, ${Math.min(0.9, p.alpha + 0.15)})`
        : `rgba(222, 246, 252, ${p.alpha * 0.85})`;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  dispose(): void {
    this.stop();
    this.ro?.disconnect();
    this.ro = null;
    if (typeof window !== "undefined") window.removeEventListener("resize", this.onResize);
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.onVisibility);
    }
    if (this.mq) {
      if (typeof this.mq.removeEventListener === "function") {
        this.mq.removeEventListener("change", this.onMotion);
      } else {
        (this.mq as MediaQueryList & { removeListener?: (fn: () => void) => void })
          .removeListener?.(this.onMotion);
      }
    }
    this.canvas.remove();
  }
}

let activeWeather: WeatherLayer | null = null;
let weatherLive = false;

/** Mount/update the one weather layer for `reader`. A null state clears it
 * (weather stop, movie, or a script with no cue). Re-renders with the same
 * state do not recreate the canvas or restart the rAF loop. */
export function mountWeather(
  reader: HTMLElement,
  state: WeatherState | null,
  opts?: { gradual?: boolean; force?: boolean; bakReset?: boolean; chapter?: string },
): void {
  if (typeof document === "undefined") return;
  if (activeWeather && (activeWeather.reader !== reader || !activeWeather.canvas.isConnected)) {
    activeWeather.dispose();
    activeWeather = null;
  }
  if (!activeWeather) activeWeather = new WeatherLayer(reader);
  activeWeather.live = weatherLive;
  activeWeather.setState(state, opts);
}

/** Reader live state (main.ts screen changes). Hiding the document pauses on
 * its own; this pauses when an overlay/title owns the screen. */
export function setWeatherLive(live: boolean): void {
  weatherLive = live;
  activeWeather?.setLive(live);
}

export function pauseWeather(): void {
  activeWeather?.setLive(false);
}

export function disposeWeather(): void {
  activeWeather?.dispose();
  activeWeather = null;
}

// ---- Calendar badge ------------------------------------------------------

let calendarTimer: number | null = null;

/** Show the date badge and restart its auto-hide timer. A new record resets
 * the animation + timer; re-renders never call this without a new record. */
export function showCalendar(reader: HTMLElement, stamp: CalendarStamp): void {
  if (typeof document === "undefined") return;
  let el = reader.querySelector(":scope > .calendar-stamp") as HTMLElement | null;
  if (!el) {
    el = document.createElement("div");
    el.className = "calendar-stamp";
    // Date changes are useful context, not decoration: expose the stamp as
    // a polite status instead of hiding it from assistive tech.
    el.setAttribute("role", "status");
    el.setAttribute("aria-live", "polite");
    reader.appendChild(el);
  }
  el.textContent = formatCalendar(stamp);
  el.classList.remove("show");
  // Force a style flush so a second stamp fades in again instead of being a
  // no-op class toggle.
  void el.offsetWidth;
  el.classList.add("show");
  if (calendarTimer !== null) clearTimeout(calendarTimer);
  const shown = el;
  calendarTimer = window.setTimeout(() => {
    calendarTimer = null;
    shown.classList.remove("show");
  }, CALENDAR_HIDE_MS);
}

export function hideCalendar(reader?: HTMLElement | null): void {
  if (calendarTimer !== null) {
    clearTimeout(calendarTimer);
    calendarTimer = null;
  }
  reader?.querySelector(":scope > .calendar-stamp")?.classList.remove("show");
}

// ---- Screen shake --------------------------------------------------------

/** Screen shake engine matching `SceneShake::update` at 60 Hz across all 7
 * proven types `{0, 1, 2, 9, 12, 13, 15}`, scopes `{0, 0x100, 0x200}`,
 * `frames == 0` continuous shakes, and `-1=15f`/`-2=30f` sentinels. Uses the
 * independent CSS `translate`/`scale`/`rotate` properties so `transform` camera
 * animations on child elements stay intact. */
let shakeCleanup: (() => void) | null = null;
let shakeTimer: number | null = null;
let shakeRandomDir = 0;
let shakeRandomHalf = false;

/** Native compass vectors; older decoded records default to horizontal. */
export function shakeDirection(direction?: number): [number, number] {
  const vectors: [number, number][] = [[0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1], [1, 0], [1, 1]];
  return direction !== undefined && Number.isInteger(direction) && direction >= 0 && direction < 8
    ? vectors[direction] : [1, 0];
}

export interface ShakePose {
  x: number;
  y: number;
  scale: number;
  angle: number;
}

/** Pure single-tick `SceneShake::update` evaluator for unit & runtime use. */
export function computeShakePose(
  cue: ShakeCue,
  elapsed: number,
  ticks: number,
  state: { dir: number; randomHalf: boolean },
): ShakePose {
  const amp = Math.max(0, Math.min(46340, Math.abs(Math.round(cue.strength))));
  const speed = cue.speed ?? 128;
  const pose: ShakePose = { x: 0, y: 0, scale: 1, angle: 0 };
  const wave = (): number => {
    const phase = Math.trunc((speed * elapsed) / 8);
    let amount = Math.trunc((WEATHER_CURVE[phase & 255] * amp) / 4096);
    if (ticks !== 0) amount = Math.trunc((amount * (ticks - elapsed)) / ticks);
    return amount;
  };
  if (cue.type === 0) {
    const [dx, dy] = shakeDirection(state.dir);
    const amount = wave();
    pose.x = amount * dx;
    pose.y = amount * dy;
  } else if (cue.type === 1) {
    const [dx, dy] = shakeDirection(cue.direction);
    const amount = (elapsed % 8) >= 4 ? 1 : -1;
    pose.x = amount * amp * dx;
    pose.y = amount * amp * dy;
  } else if (cue.type === 9) {
    if (!state.randomHalf) {
      let nextDir = Math.floor(Math.random() * 8);
      for (let i = 0; i < 8 && nextDir === state.dir; i++) nextDir = (nextDir + 1) % 8;
      state.dir = nextDir;
    }
    state.randomHalf = !state.randomHalf;
    const [dx, dy] = shakeDirection(state.dir);
    pose.x = amp * dx;
    pose.y = amp * dy;
  } else if (cue.type === 2 || cue.type === 15) {
    if (amp > 0) {
      let tri = (elapsed * 2) % (amp * 2);
      if (tri >= amp) tri = amp * 2 - tri;
      const gain = cue.type === 2 ? 1 : (speed - 100) / 100;
      pose.scale = Math.max(0.05, 1 + gain * ((tri * tri) / (amp * amp)));
    }
  } else if (cue.type === 12) {
    const dirOdd = (state.dir % 2) !== 0;
    if (ticks !== 0) {
      const remaining = 360 - Math.trunc((elapsed * 360) / ticks);
      const phase = 360 - Math.trunc((remaining * remaining) / 360);
      const angle = Math.trunc((phase * amp) / 2) % 360;
      pose.angle = dirOdd ? angle : 360 - angle;
    } else {
      pose.angle = ((elapsed * amp) * (dirOdd ? 1 : -1)) / 100;
      if (cue.speed !== undefined && cue.speed > 0) pose.scale = cue.speed / 4096;
    }
  } else if (cue.type === 13) {
    pose.angle = -wave();
  }
  return pose;
}

function setPoseOnElement(el: HTMLElement | null, pose: ShakePose | null, pxScale: number): void {
  if (!el) return;
  if (!pose) {
    el.style.removeProperty("translate");
    el.style.removeProperty("scale");
    el.style.removeProperty("rotate");
    return;
  }
  const tx = pose.x * pxScale;
  const ty = pose.y * pxScale;
  if (tx !== 0 || ty !== 0) el.style.translate = `${tx.toFixed(2)}px ${ty.toFixed(2)}px`;
  else el.style.removeProperty("translate");
  if (pose.scale !== 1) el.style.scale = String(Number(pose.scale.toFixed(4)));
  else el.style.removeProperty("scale");
  if (pose.angle !== 0) el.style.rotate = `${pose.angle.toFixed(2)}deg`;
  else el.style.removeProperty("rotate");
}

export function applyShake(reader: HTMLElement, cue: ShakeCue): void {
  if (typeof document === "undefined") return;
  if (!isValidShakeCue(cue)) return;
  const stage = reader.querySelector(".stage") as HTMLElement | null;
  const bottom = reader.querySelector(".reader-bottom") as HTMLElement | null;
  if (!stage && !bottom) return;
  const isContinuous = cue.frames === 0;
  const ticks = isContinuous ? 0 : normalizeShakeFrames(cue.frames);
  if (!isContinuous && ticks <= 0) return;

  shakeCleanup?.();

  const reduced = typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
    : false;
  const scope = cue.scope ?? 0;
  const affectWorld = scope === 0 || scope === 0x200;
  const affectDialogue = scope === 0x100 || scope === 0x200;

  if (reduced) {
    // Still honor timing cleanup boundary without vestibular motion.
    if (!isContinuous) {
      shakeTimer = window.setTimeout(() => {
        shakeCleanup?.();
      }, Math.round(ticks * SCRIPT_FRAME_MS));
    }
    shakeCleanup = () => {
      if (shakeTimer !== null) {
        clearInterval(shakeTimer);
        clearTimeout(shakeTimer);
        shakeTimer = null;
      }
      shakeCleanup = null;
    };
    return;
  }

  let elapsed = 0;
  shakeRandomDir = cue.direction !== undefined && Number.isInteger(cue.direction) && cue.direction >= 0 && cue.direction < 8
    ? cue.direction
    : 6;
  const state = { dir: shakeRandomDir, randomHalf: shakeRandomHalf };
  const pxScale = Math.max(0.25, Math.min(2, ((stage?.clientHeight || reader.clientHeight || 720) / 720)));
  if (affectWorld) stage?.classList.add("stage-shaking");
  if (affectDialogue) bottom?.classList.add("stage-shaking");

  const tick = () => {
    elapsed += 1;
    if (ticks !== 0 && elapsed >= ticks) {
      cleanup();
      return;
    }
    const pose = computeShakePose(cue, elapsed, ticks, state);
    shakeRandomDir = state.dir;
    shakeRandomHalf = state.randomHalf;
    if (affectWorld) setPoseOnElement(stage, pose, pxScale);
    if (affectDialogue) setPoseOnElement(bottom, pose, pxScale);
  };

  let done = false;
  const cleanup = () => {
    if (done) return;
    done = true;
    stage?.classList.remove("stage-shaking");
    bottom?.classList.remove("stage-shaking");
    setPoseOnElement(stage, null, 1);
    setPoseOnElement(bottom, null, 1);
    if (shakeTimer !== null) {
      clearInterval(shakeTimer);
      clearTimeout(shakeTimer);
      shakeTimer = null;
    }
    if (shakeCleanup === cleanup) shakeCleanup = null;
  };

  shakeCleanup = cleanup;
  tick();
  if (!done) {
    shakeTimer = window.setInterval(tick, SCRIPT_FRAME_MS);
  }
}

export function clearShake(): void {
  shakeCleanup?.();
}
