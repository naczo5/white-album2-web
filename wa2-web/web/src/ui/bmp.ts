// BMP overlay layers (engine opcode family 0xb0..0xbf).
//
// The script loads a bitmap into a numbered slot, fades it with
// SetBmpParam, moves/zooms it, then releases it. Records between text lines
// share one IR event, so the renderer replays the event's records as a short
// clock: Wait (4,194) supplies the pauses and each SetBmpParam fade uses the
// engine 60 Hz frame. Only conf:"high" records drive playback.
//
// Pure state helpers are exported for tests; the DOM layer owns at most one
// timer chain and one <img> per BMP slot.

import { animationSpec, imageUrl } from "../engine/assets";
import type { BnrData, BnrRec, InasAnimation } from "../engine/types";
import { isEventInExecutedRanges } from "../engine/cfg-vm";

export interface BmpLayer {
  id: number;
  file: string;
  folder?: string;
  z: number;
  independent?: boolean;
  /** True when loaded by `(4,177)` LoadBmpAnime (`.ani` INAS spritesheet). */
  anime?: true;
  alpha: number; // 0..255
  /** SetBmpParam blend mode. */
  mode?: number;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  scale?: number;
  pivotX?: number;
  pivotY?: number;
}

export interface InasPlayerState {
  cursor: number;
  elapsed: number;
  fraction: number;
  frame: number | null;
  finished: boolean;
  loops: { start: number; remaining: number }[];
}

export function createInasPlayer(): InasPlayerState {
  return { cursor: 0, elapsed: 0, fraction: 0, frame: null, finished: false, loops: [] };
}

/** One 60 Hz logic step of `INAS::AnimationPlayer::tick()` (`sprite_animation.cpp`). */
export function advanceInasPlayer(player: InasPlayerState, spec: InasAnimation, logicRate = 60): InasPlayerState {
  if (player.finished || !spec.clips.length) return player;
  const steps = spec.clips[0]!;
  let { cursor, elapsed, fraction, frame } = player;
  let finished: boolean = player.finished;
  const loops = player.loops.map((l) => ({ ...l }));
  fraction += spec.rate;
  while (fraction >= logicRate && !finished) {
    fraction -= logicRate;
    for (let guard = 0; guard < 1024; guard++) {
      const step = steps[cursor];
      if (!step) {
        finished = true;
        break;
      }
      const [op, arg, dur] = step;
      if (op === 0) {
        cursor = 0;
        elapsed = 0;
        loops.length = 0;
        continue;
      }
      if (op === 1) {
        if (elapsed < dur) {
          elapsed += 1;
          frame = arg ?? null;
          break;
        }
        elapsed = 0;
        cursor += 1;
      } else if (op === 2) {
        loops.push({ start: cursor, remaining: arg ? arg + 1 : 0 });
        cursor += 1;
      } else if (op === 3) {
        const top = loops[loops.length - 1];
        if (!top) {
          cursor += 1;
          continue;
        }
        if (top.remaining === 0 || --top.remaining > 0) {
          cursor = top.start + 1;
        } else {
          loops.pop();
          cursor += 1;
        }
      } else {
        finished = true;
        break;
      }
    }
  }
  return { cursor, elapsed, fraction, frame, finished, loops };
}

export type BmpRec = BnrRec;
export type BmpLookup = BnrData["recs"][string] | null | undefined;

export const SCRIPT_FRAME_MS = 1000 / 60;

function executed(
  ranges: readonly [number, number][] | undefined,
  ev: number,
  current: number,
): boolean {
  const idx = Math.floor(ev);
  return idx === current || isEventInExecutedRanges(ranges, idx);
}

/** State before `event`: every BMP action at an earlier event is settled;
 * records are applied in stream order, so a later load/release wins. */
export function resolveBmpBase(
  recs: BmpLookup,
  event: number,
  ranges?: readonly [number, number][],
): Map<number, BmpLayer> {
  const state = new Map<number, BmpLayer>();
  for (const r of recs ?? []) {
    if (r.conf !== "high" || r.ev >= event) continue;
    if (!executed(ranges, r.ev, event)) continue;
    applyBmpRecord(state, r);
  }
  return state;
}

/** Records at exactly `event`, in source order (load → alpha → wait →
 * release). */
export function bmpActionsAt(
  recs: BmpLookup,
  event: number,
  ranges?: readonly [number, number][],
): BmpRec[] {
  return (recs ?? []).filter((r) =>
    r.conf === "high" && r.ev === event && executed(ranges, r.ev, event) &&
    (r.bmp !== undefined || r.bmpAnime !== undefined ||
      r.bmpRelease !== undefined ||
      r.bmpAlpha !== undefined || r.bmpMove !== undefined ||
      r.bmpRect !== undefined || r.bmpScale !== undefined ||
      r.wait !== undefined || r.layer !== undefined));
}

/** Apply one BMP record to a layer map (pure). */
export function applyBmpRecord(
  state: Map<number, BmpLayer>,
  r: BmpRec,
): void {
  if (r.layer !== undefined) {
    // Both new images and reuse enter the native background lifecycle.
    // Old records do not distinguish independent slots from scene slots.
    for (const [id, layer] of state) {
      if (layer.independent === false) state.delete(id);
    }
  }
  const load = r.bmp ?? r.bmpAnime;
  if (load) {
    state.set(load.id, {
      id: load.id,
      file: load.file,
      ...(load.folder ? { folder: load.folder } : {}),
      z: load.z,
      ...(load.independent !== undefined && { independent: load.independent }),
      ...(r.bmpAnime ? { anime: true as const } : {}),
      alpha: 255,
    });
    return;
  }
  if (r.bmpRelease !== undefined) {
    state.delete(r.bmpRelease);
    return;
  }
  if (r.bmpAlpha) {
    const layer = state.get(r.bmpAlpha.id);
    if (layer) {
      layer.alpha = Math.max(0, Math.min(255, r.bmpAlpha.alpha));
      layer.mode = r.bmpAlpha.mode;
    }
    return;
  }
  if (r.bmpMove) {
    const layer = state.get(r.bmpMove.id);
    if (layer) {
      layer.x = r.bmpMove.x;
      layer.y = r.bmpMove.y;
    }
    return;
  }
  if (r.bmpRect) {
    const layer = state.get(r.bmpRect.id);
    if (layer) {
      layer.x = r.bmpRect.x;
      layer.y = r.bmpRect.y;
      layer.w = r.bmpRect.w;
      layer.h = r.bmpRect.h;
    }
    return;
  }
  if (r.bmpScale) {
    const layer = state.get(r.bmpScale.id);
    if (layer) {
      layer.pivotX = r.bmpScale.x;
      layer.pivotY = r.bmpScale.y;
      layer.scale = r.bmpScale.scale;
    }
  }
}

/** Delay after one event action: explicit Wait wins; an opacity fade keeps
 * running through its CSS transition and does not block the next action. */
export function bmpActionDelayMs(r: BmpRec): number {
  if (r.wait === undefined) return 0;
  return Math.max(0, Math.min(10_000, Math.round(r.wait * SCRIPT_FRAME_MS)));
}

/** Test-pinned transition duration for a SetBmpParam fade. */
export function bmpFadeMs(frames: number): number {
  if (!Number.isFinite(frames) || frames <= 0) return 0;
  return Math.min(10_000, Math.round(frames * SCRIPT_FRAME_MS));
}

// ---- DOM -----------------------------------------------------------------

let cursor: { script: string; event: number; stage: HTMLElement } | null = null;
let timers: number[] = [];
let ro: ResizeObserver | null = null;
let roStage: HTMLElement | null = null;

function stopTimers(): void {
  for (const t of timers) clearTimeout(t);
  timers = [];
}

function spaceFor(stage: HTMLElement, independent = false): HTMLElement {
  const host = independent ? ((stage.closest(".reader") as HTMLElement | null) ?? stage) : stage;
  const cls = independent && host !== stage ? "stage-bmp-space-fg" : "stage-bmp-space";
  let space = host.querySelector(`:scope > .${cls}`) as HTMLElement | null;
  if (!space) {
    space = document.createElement("div");
    space.className = cls;
    space.setAttribute("aria-hidden", "true");
    host.appendChild(space);
  }
  // `zoom` scales geometry but does NOT create a stacking context or a
  // blend-isolation group, unlike `transform: scale()`. Per-layer z-index
  // and mix-blend-mode therefore act against the container, matching the
  // engine's world vs independent foreground layer separation (BMP-5).
  const w = stage.clientWidth;
  const h = stage.clientHeight;
  const s = w > 0 && h > 0 ? Math.min(w / 1280, h / 720) : 1;
  space.style.zoom = String(s);
  return space;
}

type BmpEl = HTMLImageElement | HTMLCanvasElement;

/** Clone a BMP layer node for a departing world fade, copying canvas pixels
 * because `cloneNode(false)` leaves cloned `<canvas>` bitmaps empty (M1). */
function cloneWorldLayerNode(image: BmpEl): BmpEl {
  const clone = image.cloneNode(false) as BmpEl;
  if (typeof HTMLCanvasElement !== "undefined" && image instanceof HTMLCanvasElement && clone instanceof HTMLCanvasElement) {
    clone.width = image.width;
    clone.height = image.height;
    try {
      clone.getContext("2d")?.drawImage(image, 0, 0);
    } catch {
      // Zero-sized or mock canvas without 2d drawImage support.
    }
  }
  return clone;
}

interface AnimeRuntime {
  spec: InasAnimation;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D | null;
  player: InasPlayerState;
  textures: (HTMLImageElement | null)[];
  drawnFrame: number | null;
}

const activeAnimes = new Map<string, AnimeRuntime>();
let animeTimer: number | null = null;

function stopAnimeTimer(): void {
  if (animeTimer !== null && typeof window !== "undefined") {
    window.clearInterval(animeTimer);
  }
  animeTimer = null;
}

function drawAnimeFrame(rt: AnimeRuntime): void {
  const { ctx, canvas, spec, player, textures } = rt;
  if (!ctx || player.frame === null) return;
  if (rt.drawnFrame === player.frame) return;
  const pieces = spec.frames[player.frame];
  if (!pieces) return;
  // Wait until all referenced piece textures are loaded.
  for (const [ti] of pieces) {
    const img = textures[ti];
    if (!img || !img.complete || img.naturalWidth <= 0) return;
  }
  rt.drawnFrame = player.frame;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  for (const [ti, sx, sy, w, h, x, y] of pieces) {
    const img = textures[ti];
    if (img) ctx.drawImage(img, sx, sy, w, h, x, y, w, h);
  }
}

function syncAnimeTimer(): void {
  if (activeAnimes.size === 0) {
    stopAnimeTimer();
    return;
  }
  if (animeTimer !== null || typeof window === "undefined") return;
  animeTimer = window.setInterval(() => {
    for (const [key, rt] of [...activeAnimes]) {
      if (!rt.canvas.isConnected) {
        activeAnimes.delete(key);
        continue;
      }
      rt.player = advanceInasPlayer(rt.player, rt.spec);
      drawAnimeFrame(rt);
    }
    if (activeAnimes.size === 0) stopAnimeTimer();
  }, SCRIPT_FRAME_MS);
}

function ensureAnimeRuntime(
  canvas: HTMLCanvasElement,
  layer: BmpLayer,
  chapter: string,
  spec: InasAnimation,
): void {
  const key = `${layer.id}:${layer.file}:${chapter}`;
  if (canvas.dataset.animeKey === key && activeAnimes.has(key)) {
    syncAnimeTimer();
    return;
  }
  const textures = spec.textures.map((t) => {
    const url = imageUrl(t, chapter);
    if (!url || typeof Image === "undefined") return null;
    const im = new Image();
    im.onload = () => drawAnimeFrame(rt);
    im.src = url;
    return im;
  });
  const rt: AnimeRuntime = {
    spec,
    canvas,
    ctx: typeof canvas.getContext === "function" ? canvas.getContext("2d") : null,
    player: advanceInasPlayer(createInasPlayer(), spec),
    textures,
    drawnFrame: null,
  };
  canvas.dataset.animeKey = key;
  activeAnimes.set(key, rt);
  drawAnimeFrame(rt);
  syncAnimeTimer();
}

function elFor(stage: HTMLElement, id: number): BmpEl | null {
  const world = stage.querySelector(
    `:scope > .stage-bmp-space > .stage-bmp[data-id="${id}"]`,
  ) as BmpEl | null;
  if (world) return world;
  const reader = stage.closest(".reader") as HTMLElement | null;
  return (reader ?? stage).querySelector(
    `:scope > .stage-bmp-space-fg > .stage-bmp[data-id="${id}"]`,
  ) as BmpEl | null;
}

function allSpaceEls(stage: HTMLElement): BmpEl[] {
  const reader = stage.closest(".reader") as HTMLElement | null;
  const worldEls = [...stage.querySelectorAll<BmpEl>(
    ":scope > .stage-bmp-space > .stage-bmp:not(.stage-bmp-retiring)",
  )];
  const fgHost = reader && reader !== stage ? reader : stage;
  const fgEls = [...fgHost.querySelectorAll<BmpEl>(
    ":scope > .stage-bmp-space-fg > .stage-bmp:not(.stage-bmp-retiring)",
  )];
  return [...worldEls, ...fgEls];
}

export interface BmpStylePlan {
  zIndex: string;
  mixBlendMode: string;
  objectFit: "fill" | "contain";
  /** Absent when a non-alpha action must leave the in-flight fade alone. */
  opacity?: string;
  transition?: string;
}

/** Image coordinates are top-left based; CSS needs a pivot relative to it. */
export function bmpGeometry(layer: BmpLayer) {
  const x = layer.x ?? 0;
  const y = layer.y ?? 0;
  return {
    left: `${x}px`, top: `${y}px`,
    width: layer.w === undefined ? "auto" : `${layer.w}px`,
    height: layer.h === undefined ? "auto" : `${layer.h}px`,
    transformOrigin: `${(layer.pivotX ?? 0) - x}px ${(layer.pivotY ?? 0) - y}px`,
    transform: `scale(${layer.scale ?? 1})`,
  };
}

/** Stable native world layer order, with room for bitmap IDs and sprite ties. */
export function stageWorldZ(layer: number, order: number): number {
  return 3 + layer * 128 + order;
}

/** Pure style plan for one BMP layer. `updateAlpha:false` is what prevents
 * a following Wait/Move from resetting an in-flight CSS fade. */
export function bmpStylePlan(
  layer: BmpLayer,
  fadeMs = 0,
  updateAlpha = true,
): BmpStylePlan {
  const plan: BmpStylePlan = {
    zIndex: String(layer.independent === false
      ? stageWorldZ(layer.z, layer.id)
      : 34000 + Math.max(0, Math.min(255, layer.z)) * 32 + layer.id),
    mixBlendMode: layer.mode === 3 ? "plus-lighter"
      : layer.mode === 4 ? "screen"
      : layer.mode === 6 ? "multiply" : "normal",
    objectFit: layer.w !== undefined && layer.h !== undefined ? "fill" : "contain",
  };
  if (updateAlpha) {
    plan.transition = fadeMs > 0 ? `opacity ${fadeMs}ms linear` : "none";
    plan.opacity = String(layer.alpha / 255);
  }
  return plan;
}

function styleLayer(
  el: BmpEl,
  layer: BmpLayer,
  fadeMs = 0,
  updateAlpha = true,
): void {
  const plan = bmpStylePlan(layer, fadeMs, updateAlpha);
  el.classList.toggle("stage-bmp-environment", layer.independent === false);
  el.style.zIndex = plan.zIndex;
  el.style.mixBlendMode = plan.mixBlendMode;
  el.style.objectFit = plan.objectFit;
  if (plan.transition !== undefined) el.style.transition = plan.transition;
  if (plan.opacity !== undefined) {
    // Flush the transition declaration before changing opacity; setting both
    // in one style recalculation can skip the animation.
    if (fadeMs > 0) void el.offsetWidth;
    el.style.opacity = plan.opacity;
  }
  const geom = bmpGeometry(layer);
  if (layer.anime) {
    el.style.left = geom.left;
    el.style.top = geom.top;
    el.style.width = "1280px";
    el.style.height = "720px";
    el.style.transformOrigin = geom.transformOrigin;
    el.style.transform = geom.transform;
  } else {
    Object.assign(el.style, geom);
  }
}

function upsertLayerEl(
  stage: HTMLElement,
  layer: BmpLayer,
  chapter: string,
  fadeMs: number,
  updateAlpha: boolean,
  preserveCreatedAlpha = false,
): boolean {
  const ind = layer.independent !== false;
  const targetSpace = spaceFor(stage, ind);
  let el = elFor(stage, layer.id);
  const created = !el;
  if (layer.anime) {
    const spec = animationSpec(layer.file, chapter);
    if (!spec) return false;
    if (!el || el.tagName !== "CANVAS") {
      el?.remove();
      const canvas = document.createElement("canvas");
      canvas.width = 1280;
      canvas.height = 720;
      canvas.className = "stage-bmp stage-bmp-anime";
      canvas.dataset.id = String(layer.id);
      targetSpace.appendChild(canvas);
      el = canvas;
    } else if (el.parentElement !== targetSpace) {
      targetSpace.appendChild(el);
    }
    ensureAnimeRuntime(el as HTMLCanvasElement, layer, chapter, spec);
  } else {
    const url = imageUrl(layer.file, chapter);
    if (!url) return false;
    if (!el || el.tagName !== "IMG") {
      el?.remove();
      const img = document.createElement("img");
      img.className = "stage-bmp";
      img.dataset.id = String(layer.id);
      img.alt = "";
      targetSpace.appendChild(img);
      el = img;
    } else if (el.parentElement !== targetSpace) {
      targetSpace.appendChild(el);
    }
    if (el.getAttribute("src") !== url) (el as HTMLImageElement).src = url;
  }
  styleLayer(el, layer, fadeMs, preserveCreatedAlpha ? created || updateAlpha : updateAlpha);
  return true;
}

function syncStage(
  stage: HTMLElement,
  state: Map<number, BmpLayer>,
  chapter: string,
  fadeFor?: (id: number) => number,
  updateAlpha = true,
): void {
  spaceFor(stage, false);
  spaceFor(stage, true);
  const keep = new Set<number>();
  for (const layer of state.values()) {
    if (upsertLayerEl(stage, layer, chapter, fadeFor?.(layer.id) ?? 0, updateAlpha)) {
      keep.add(layer.id);
    }
  }
  for (const el of allSpaceEls(stage)) {
    if (!keep.has(Number(el.dataset.id))) {
      if (el.dataset.animeKey) activeAnimes.delete(el.dataset.animeKey);
      el.remove();
    }
  }
}

function watchStage(stage: HTMLElement): void {
  if (roStage === stage) return;
  ro?.disconnect();
  roStage = stage;
  if (typeof ResizeObserver === "undefined") return;
  ro = new ResizeObserver(() => {
    const w = stage.clientWidth;
    const h = stage.clientHeight;
    const s = String(w > 0 && h > 0 ? Math.min(w / 1280, h / 720) : 1);
    const space = stage.querySelector(":scope > .stage-bmp-space") as HTMLElement | null;
    if (space) space.style.zoom = s;
    const reader = stage.closest(".reader") as HTMLElement | null;
    const fgSpace = (reader ?? stage).querySelector(":scope > .stage-bmp-space-fg") as HTMLElement | null;
    if (fgSpace) fgSpace.style.zoom = s;
  });
  ro.observe(stage);
}

/** Apply a sequenced transition slice of BMP records synchronously (without
 * starting an independent BMP wait timer — the inter-event sequencer drives
 * the clock). Existing unchanged layers keep their live CSS opacity/fade
 * transitions instead of snapping to target on every phase. */
export function paintBmpPhase(
  stage: HTMLElement,
  recsUpToPhase: BmpLookup,
  phaseRecs: readonly BmpRec[],
  event: number,
  chapter: string,
  ranges?: readonly [number, number][],
  transitionMs: (record: BmpRec) => number = () => 0,
): void {
  stopTimers();
  watchStage(stage);
  cursor = null;
  const phaseSet = new Set(phaseRecs);
  const state = new Map<number, BmpLayer>();
  for (const r of recsUpToPhase ?? []) {
    if (r.conf !== "high" || r.ev > event) continue;
    if (!executed(ranges, r.ev, event)) continue;
    if (phaseSet.has(r)) continue;
    applyBmpRecord(state, r);
  }
  // Sync prior base without clobbering in-flight opacity transitions on
  // layers already mounted by an earlier phase.
  spaceFor(stage, false);
  spaceFor(stage, true);
  const baseKeep = new Set<number>();
  for (const layer of state.values()) {
    if (upsertLayerEl(stage, layer, chapter, 0, false, true)) {
      baseKeep.add(layer.id);
    }
  }
  for (const el of allSpaceEls(stage)) {
    if (!baseKeep.has(Number(el.dataset.id))) {
      if (el.dataset.animeKey) activeAnimes.delete(el.dataset.animeKey);
      el.remove();
    }
  }
  for (const r of phaseRecs) {
    const fade = r.bmpAlpha ? bmpFadeMs(r.bmpAlpha.frames) : 0;
    if (r.layer !== undefined) {
      stage.querySelectorAll(".stage-bmp-retiring").forEach(img => img.remove());
      const duration = transitionMs(r);
      if (duration > 0) {
        for (const layer of state.values()) {
          if (layer.independent !== false) continue;
          const image = elFor(stage, layer.id);
          if (!image) continue;
          const outgoing = cloneWorldLayerNode(image);
          outgoing.classList.add("stage-bmp-retiring");
          outgoing.removeAttribute("data-id");
          outgoing.style.opacity = window.getComputedStyle(image).opacity;
          outgoing.style.transition = `opacity ${duration}ms linear`;
          image.after(outgoing);
          void outgoing.offsetWidth;
          outgoing.style.opacity = "0";
          window.setTimeout(() => outgoing.remove(), duration + 50);
        }
      }
    }
    const touchedId = r.bmp?.id ?? r.bmpAnime?.id ?? r.bmpAlpha?.id ?? r.bmpMove?.id ?? r.bmpRect?.id ?? r.bmpScale?.id;
    applyBmpRecord(state, r);
    const alpha = !!(r.bmp || r.bmpAnime) || !!r.bmpAlpha;
    const keep = new Set<number>();
    for (const layer of state.values()) {
      const updateAlpha = alpha && layer.id === touchedId;
      if (upsertLayerEl(stage, layer, chapter, r.bmpAlpha && layer.id === touchedId ? fade : 0, updateAlpha, true)) {
        keep.add(layer.id);
      }
    }
    for (const el of allSpaceEls(stage)) {
      if (!keep.has(Number(el.dataset.id))) {
        if (el.dataset.animeKey) activeAnimes.delete(el.dataset.animeKey);
        el.remove();
      }
    }
  }
}

/** Render the BMP timeline for the current event. Re-renders of the same
 * event keep the live DOM (and do not restart fades); a new event/script
 * settles earlier records and replays the new event's short sequence. */
export function paintBmp(
  stage: HTMLElement,
  script: string,
  event: number,
  recs: BmpLookup,
  chapter: string,
  ranges?: readonly [number, number][],
  transitionMs: (record: BmpRec) => number = () => 0,
  settled = false,
): void {
  if (cursor?.stage === stage && cursor.script === script &&
    cursor.event === event) return;
  if (!settled && (!cursor || cursor.stage !== stage || cursor.script !== script || event < cursor.event)) {
    stage.querySelectorAll(".stage-bmp-retiring").forEach(img => img.remove());
  }
  stopTimers();
  watchStage(stage);
  cursor = { script, event, stage };
  const base = resolveBmpBase(recs, event, ranges);
  const actions = bmpActionsAt(recs, event, ranges);
  if (settled) {
    for (const r of actions) applyBmpRecord(base, r);
    const keep = new Set<number>();
    for (const layer of base.values()) {
      if (upsertLayerEl(stage, layer, chapter, 0, false, true)) {
        keep.add(layer.id);
      }
    }
    for (const el of allSpaceEls(stage)) {
      if (!keep.has(Number(el.dataset.id))) {
        if (el.dataset.animeKey) activeAnimes.delete(el.dataset.animeKey);
        el.remove();
      }
    }
    return;
  }
  syncStage(stage, base, chapter);
  if (actions.length === 0) return;

  let index = 0;
  const step = (): void => {
    while (index < actions.length) {
      const r = actions[index++]!;
      const fade = r.bmpAlpha ? bmpFadeMs(r.bmpAlpha.frames) : 0;
      if (r.layer !== undefined) {
        stage.querySelectorAll(".stage-bmp-retiring").forEach(img => img.remove());
        const duration = transitionMs(r);
        if (duration > 0) {
          for (const layer of base.values()) {
            if (layer.independent !== false) continue;
            const image = elFor(stage, layer.id);
            if (!image) continue;
            const outgoing = cloneWorldLayerNode(image);
            outgoing.classList.add("stage-bmp-retiring");
            outgoing.removeAttribute("data-id");
            outgoing.style.opacity = window.getComputedStyle(image).opacity;
            outgoing.style.transition = `opacity ${duration}ms linear`;
            image.after(outgoing);
            void outgoing.offsetWidth;
            outgoing.style.opacity = "0";
            window.setTimeout(() => outgoing.remove(), duration + 50);
          }
        }
      }
      applyBmpRecord(base, r);
      // Only load/alpha touch opacity; a wait/move must not reset the
      // in-flight CSS transition to `none` before it commits.
      const alpha = !!(r.bmp || r.bmpAnime) || !!r.bmpAlpha;
      syncStage(stage, base, chapter, r.bmpAlpha ? () => fade : undefined,
        alpha);
      const delay = bmpActionDelayMs(r);
      if (delay > 0) {
        const t = window.setTimeout(() => {
          timers = timers.filter((x) => x !== t);
          if (cursor?.stage === stage) step();
        }, delay);
        timers.push(t);
        return;
      }
      // A fade continues in CSS; the next action is immediate unless a
      // Wait record follows. Do not block here.
    }
  };
  step();
}

/** Stop queued BMP animation without removing the visible layers (used when
 * the reader is paused behind an overlay). Clear the cursor so returning to
 * the same event replays its remaining sequence instead of freezing it at a
 * half-applied alpha. */
export function pauseBmp(): void {
  stopTimers();
  stopAnimeTimer();
  cursor = null;
}

/** Remove every BMP layer and reset the cursor (new game/load/screen). */
export function clearBmp(stage?: HTMLElement | null): void {
  stopTimers();
  stopAnimeTimer();
  activeAnimes.clear();
  cursor = null;
  ro?.disconnect();
  ro = null;
  stage ??= roStage;
  roStage = null;
  stage?.querySelectorAll(":scope > .stage-bmp-space").forEach((el) => el.remove());
  stage?.querySelectorAll(":scope > img.stage-bmp").forEach((el) => el.remove());
  const reader = (stage?.closest?.(".reader") as HTMLElement | null) ?? stage;
  reader?.querySelectorAll(":scope > .stage-bmp-space-fg").forEach((el) => el.remove());
}
