// Pure, DOM-free planner for sequenced inter-event transitions.
//
// In the native engine (WA2.exe / whitealbum2-Android), commands between two
// dialogue lines execute sequentially at 60 Hz: background transitions
// (4,146..148) block for their fade duration (extended 4,225..227 with arg10=0
// yield only until image load), scene colour commands (4,152)/(4,153) block
// until their colour ramp finishes, Wait (4,194) pauses for N frames, and
// WaitSE (4,168) blocks until an ambient/SE channel finishes playing.
//
// `wa2-web` anchors all inter-line statements to the next dialogue/latch/movie
// event. On a forward step, this module splits the crossed BNR slice into
// ordered phases separated by those blocking boundaries so the reader can play
// multi-beat transitions (e.g. 1002 ev 184, 201, 215, 229, 678, 822) in order
// instead of flattening them to t=0 where the last cue overwrites earlier work.

import type { BnrRec } from "../engine/types";
import { isEventInExecutedRanges } from "../engine/cfg-vm";

export const TRANSITION_FRAME_MS = 1000 / 60;
export const MAX_WAIT_MS = 15_000;

export interface IndexedBnrRec {
  /** Original index in the script's `bnr.recs[script]` array. */
  recordIndex: number;
  rec: BnrRec;
}

export interface TransitionPhase {
  /** Inclusive index into `bnr.recs[script]` up to which state resolvers
   * (backdrop, overlay, sprites, weather, chroma) should be evaluated. */
  cutoffIndex: number;
  /** Records executed when this phase begins, in exact BNR statement order. */
  recs: BnrRec[];
  /** Fixed delay (ms) after executing `recs` (and after image load when
   * `waitsForImage` is set) before advancing to the next phase. */
  waitMs: number;
  /** Whether a `(4,194)`/`(4,236)` Wait barrier in this phase was marked uninterruptible (`arg2 != 0`). */
  waitUninterruptible?: boolean;
  /** Whether a `(4,236)` Wait2 barrier gates click-skip on line read state (`arg3 == 1`). */
  waitReadable?: boolean;
  /** Event index carrying the `(4,236)` Wait2 record (whose read state governs click-skip). */
  waitReadableEvent?: number;
  /** True when the phase wait exists only for `NB`/`NBR` (`novelHide.wait`) and requires `novelMode`. */
  novelHideOnly?: boolean;
  /** Optional ambient/SE channel to wait on (`(4,168)` SEW) before advancing. */
  waitAmbCh?: number;
  /** Whether the bytecode flagged this SE wait as uninterruptible. */
  waitAmbUninterruptible?: boolean;
  /** True when `recs` itself starts a non-looping sound on `waitAmbCh` (so
   * the phase must run before testing whether the channel is active). */
  startsWaitedAmb?: boolean;
  /** Optional external voice channel to wait on (`(4,140)` VW) before advancing. */
  waitVoiceCh?: number;
  /** Whether the VW voice wait was flagged uninterruptible (`arg1 == 0`). */
  waitVoiceUninterruptible?: boolean;
  /** True when `recs` itself starts a non-looping voice on `waitVoiceCh`. */
  startsWaitedVoice?: boolean;
  /** True when the phase ends on a backdrop/CG load whose `onload` must settle
   * before starting `waitMs` (or proceeding for `bgAsync` commands). */
  waitsForImage?: boolean;
  /** True when the phase ends on a blocking scene colour transition (`(4,152)`/`(4,153)`). */
  waitsForColour?: boolean;
  /** True when `(4,213)` WSZ waits for active S/Z/R background camera motion. */
  waitsForCamera?: boolean;
  /** True when `recs` starts camera motion and ends on `(4,213)` WSZ. */
  startsWaitedCamera?: boolean;
  /** True when `(4,135)` K waits for key/click advance mid-sequence. */
  waitKey?: boolean;
}

function recordExecuted(
  ranges: readonly [number, number][] | undefined,
  ev: number,
  current: number,
): boolean {
  if (!ranges) return true;
  const idx = Math.floor(ev);
  return idx === current || isEventInExecutedRanges(ranges, idx);
}

/** Resolve an image record's transition duration in ms (matches reader.ts). */
export function transitionImageFadeMs(r: BnrRec, bnrVersion = 2): number {
  if (bnrVersion >= 2) {
    if (r.fadeMs !== undefined && Number.isFinite(r.fadeMs) && r.fadeMs > 0) {
      return Math.min(MAX_WAIT_MS, Math.round(r.fadeMs));
    }
    return 0;
  }
  if (r.fade !== undefined && r.fade !== null && Number.isFinite(r.fade) && r.fade > 0) {
    return Math.min(MAX_WAIT_MS, Math.round(r.fade * TRANSITION_FRAME_MS));
  }
  if (r.fadeMs !== undefined && Number.isFinite(r.fadeMs) && r.fadeMs > 0) {
    return Math.min(MAX_WAIT_MS, Math.round(r.fadeMs * TRANSITION_FRAME_MS));
  }
  return 0;
}

function colourFrames(frames: number): number {
  return frames === -1 ? 15 : frames === -2 ? 30 : Math.max(0, Math.trunc(frames));
}

/** Total native frames for a scene colour command (`(4,152)`/`(4,153)`). */
export function transitionColourFrames(c: NonNullable<BnrRec["colour"]>): number {
  return colourFrames(c.frames) + (c.returnFrames === null ? 0 : colourFrames(c.returnFrames));
}

/** True when a trailing record after a blocking backdrop/CG/colour op
 * represents a staged follow-up action rather than passive metadata. */
function isStagedFollowUp(r: BnrRec): boolean {
  return (
    r.layer !== undefined ||
    r.wait !== undefined ||
    r.ambWait !== undefined ||
    r.amb !== undefined ||
    r.ambPrepare !== undefined ||
    r.ambStart !== undefined ||
    r.ambStop !== undefined ||
    r.ambVol !== undefined ||
    r.bgm !== undefined ||
    r.se !== undefined ||
    r.spr !== undefined ||
    r.sprHide !== undefined ||
    r.bmp !== undefined ||
    r.bmpAlpha !== undefined ||
    r.bmpRelease !== undefined ||
    r.bmpAnime !== undefined ||
    r.effct !== undefined ||
    r.tod !== undefined ||
    r.bgCam !== undefined ||
    r.bgCamWait !== undefined ||
    r.bgCamStop !== undefined ||
    r.vx !== undefined ||
    r.vw !== undefined ||
    r.vs !== undefined ||
    r.vxv !== undefined ||
    r.colour !== undefined ||
    r.chroma !== undefined ||
    r.weather !== undefined ||
    r.weatherStop !== undefined ||
    r.shake !== undefined ||
    r.shakeStop !== undefined ||
    r.novelHide !== undefined ||
    r.demoMode !== undefined ||
    r.waitKey !== undefined ||
    r.cal !== undefined
  );
}

/** Collect high-confidence records crossed when stepping from `fromEv`
 * (exclusive; use `-1` on fresh script entry) to `toEv` (inclusive), dropping
 * any record at/before `afterMovieEv`. Preserves original BNR array indices. */
export function collectTransitionSlice(
  recs: readonly BnrRec[] | null | undefined,
  fromEv: number,
  toEv: number,
  executedRanges?: readonly [number, number][],
  afterMovieEv = -1,
): IndexedBnrRec[] {
  if (!recs?.length || toEv < 0 || fromEv >= toEv) return [];
  const out: IndexedBnrRec[] = [];
  for (let i = 0; i < recs.length; i++) {
    const rec = recs[i]!;
    if (rec.conf !== "high") continue;
    if (rec.ev <= fromEv || rec.ev > toEv) continue;
    if (rec.ev <= afterMovieEv) continue;
    if (!recordExecuted(executedRanges, rec.ev, toEv)) continue;
    out.push({ recordIndex: i, rec });
  }
  out.sort((a, b) => a.rec.ev - b.rec.ev || a.recordIndex - b.recordIndex);
  return out;
}

/** Split a crossed BNR record slice into ordered phases separated by blocking
 * barriers (`wait`, `ambWait`, blocking `colour`, or a fading/loading `bak`/`grp`
 * followed by staged work). */
export function planTransitionPhases(
  entries: readonly IndexedBnrRec[],
  bnrVersion = 2,
): TransitionPhase[] {
  if (entries.length === 0) return [];
  const phases: TransitionPhase[] = [];
  let curRecs: BnrRec[] = [];
  let curCutoff = entries[0]!.recordIndex;

  const hasFollowUpAfter = (idx: number): boolean => {
    for (let j = idx + 1; j < entries.length; j++) {
      if (isStagedFollowUp(entries[j]!.rec)) return true;
    }
    return false;
  };

  const flush = (
    waitMs: number,
    opts?: {
      waitUninterruptible?: boolean;
      waitAmbCh?: number;
      waitAmbUninterruptible?: boolean;
      waitVoiceCh?: number;
      waitVoiceUninterruptible?: boolean;
      waitReadable?: boolean;
      waitReadableEvent?: number;
      novelHideOnly?: boolean;
      waitsForImage?: boolean;
      waitsForColour?: boolean;
      waitsForCamera?: boolean;
      waitKey?: boolean;
    },
  ): void => {
    const waitAmbCh = opts?.waitAmbCh;
    const startsWaitedAmb = waitAmbCh !== undefined && curRecs.some((r) =>
      (r.amb && !r.amb.loop && r.amb.ch === waitAmbCh) ||
      (r.ambStart && !r.ambStart.loop && r.ambStart.ch === waitAmbCh),
    );
    const waitVoiceCh = opts?.waitVoiceCh;
    const startsWaitedVoice = waitVoiceCh !== undefined && curRecs.some((r) =>
      r.vx && !r.vx.loop && r.vx.ch === waitVoiceCh,
    );
    const startsWaitedCamera = !!opts?.waitsForCamera && curRecs.some((r) => !!r.bgCam);
    phases.push({
      cutoffIndex: curCutoff,
      recs: curRecs,
      waitMs,
      ...(opts?.waitUninterruptible ? { waitUninterruptible: true } : {}),
      ...(opts?.waitReadable ? { waitReadable: true } : {}),
      ...(opts?.waitReadableEvent !== undefined ? { waitReadableEvent: opts.waitReadableEvent } : {}),
      ...(opts?.novelHideOnly ? { novelHideOnly: true } : {}),
      ...(waitAmbCh !== undefined ? { waitAmbCh } : {}),
      ...(opts?.waitAmbUninterruptible ? { waitAmbUninterruptible: true } : {}),
      ...(startsWaitedAmb ? { startsWaitedAmb: true } : {}),
      ...(waitVoiceCh !== undefined ? { waitVoiceCh } : {}),
      ...(opts?.waitVoiceUninterruptible ? { waitVoiceUninterruptible: true } : {}),
      ...(startsWaitedVoice ? { startsWaitedVoice: true } : {}),
      ...(opts?.waitsForImage ? { waitsForImage: true } : {}),
      ...(opts?.waitsForColour ? { waitsForColour: true } : {}),
      ...(opts?.waitsForCamera ? { waitsForCamera: true } : {}),
      ...(startsWaitedCamera ? { startsWaitedCamera: true } : {}),
      ...(opts?.waitKey ? { waitKey: true } : {}),
    });
    curRecs = [];
  };

  for (let i = 0; i < entries.length; i++) {
    const { recordIndex, rec } = entries[i]!;
    curRecs.push(rec);
    curCutoff = Math.max(curCutoff, recordIndex);

    if (rec.wait !== undefined) {
      const waitReadableEvent = rec.waitReadable ? rec.ev : undefined;
      if (rec.waitRelative) {
        if (rec.wait > 0) {
          flush(Math.min(MAX_WAIT_MS, Math.round(rec.wait)), {
            waitUninterruptible: !!rec.waitUninterruptible,
            waitReadable: !!rec.waitReadable,
            waitReadableEvent,
          });
          continue;
        }
      } else {
        const waitFrames = rec.wait === -1 ? 15 : rec.wait === -2 ? 30 : rec.wait;
        if (waitFrames > 0) {
          const ms = Math.min(MAX_WAIT_MS, Math.round(waitFrames * TRANSITION_FRAME_MS));
          flush(ms, {
            waitUninterruptible: !!rec.waitUninterruptible,
            waitReadable: !!rec.waitReadable,
            waitReadableEvent,
          });
          continue;
        }
      }
    }

    if (rec.ambWait !== undefined) {
      flush(0, {
        waitAmbCh: rec.ambWait,
        waitAmbUninterruptible: !!rec.ambWaitUninterruptible,
      });
      continue;
    }

    if (rec.vw !== undefined) {
      flush(0, {
        waitVoiceCh: rec.vw.ch,
        waitVoiceUninterruptible: !rec.vw.interruptible,
      });
      continue;
    }

    if (rec.bgCamWait) {
      flush(0, { waitsForCamera: true });
      continue;
    }

    if (rec.waitKey) {
      flush(0, { waitKey: true });
      continue;
    }

    if (rec.novelHide?.wait) {
      const f = colourFrames(rec.novelHide.frames);
      const ms = f > 0 ? Math.min(MAX_WAIT_MS, Math.round(f * TRANSITION_FRAME_MS)) : 0;
      if (ms > 0) {
        flush(ms, { novelHideOnly: true });
        continue;
      }
    }

    if (rec.shake && rec.shake.frames !== 0 &&
        (rec.shake.wait === true || (rec.shake.wait !== false && hasFollowUpAfter(i)))) {
      const f = colourFrames(rec.shake.frames);
      const ms = f > 0 ? Math.min(MAX_WAIT_MS, Math.round(f * TRANSITION_FRAME_MS)) : 0;
      if (ms > 0) {
        flush(ms);
        continue;
      }
    }

    if (rec.colour && transitionColourFrames(rec.colour) > 0 && hasFollowUpAfter(i)) {
      flush(0, { waitsForColour: true });
      continue;
    }

    if (rec.layer === "bak" || rec.layer === "grp") {
      if (hasFollowUpAfter(i)) {
        const loadsImage = !rec.clear && !rec.bgReuse && !!rec.stems?.length;
        if (rec.bgAsync) {
          // Extended (4,225..227) arg10==0 yields only until the image loads;
          // its fade runs concurrently with any subsequent Wait.
          if (loadsImage) {
            flush(0, { waitsForImage: true });
            continue;
          }
        } else {
          const fadeMs = transitionImageFadeMs(rec, bnrVersion);
          if (fadeMs > 0) {
            flush(fadeMs, { waitsForImage: loadsImage });
            continue;
          }
        }
      }
    }
  }

  if (curRecs.length > 0) {
    flush(0);
  }
  return phases;
}

/** True when a planned phase list actually contains a blocking barrier or
 * multi-step sequence and should run through the inter-event sequencer rather
 * than settling synchronously. */
export function needsTransitionSequence(phases: readonly TransitionPhase[]): boolean {
  if (phases.length === 0) return false;
  if (phases.length > 1) return true;
  const only = phases[0]!;
  return (
    only.waitMs > 0 ||
    only.waitAmbCh !== undefined ||
    only.waitVoiceCh !== undefined ||
    !!only.waitsForImage ||
    !!only.waitsForColour ||
    !!only.waitsForCamera ||
    !!only.waitKey
  );
}

/** True when Skip may not bypass this phase (`(4,194)`, `(4,168)`, or `(4,140)` uninterruptible flags). */
export function isPhaseUninterruptible(phase: TransitionPhase): boolean {
  return !!phase.waitUninterruptible || !!phase.waitAmbUninterruptible || !!phase.waitVoiceUninterruptible;
}

/** True when any remaining phase carries an uninterruptible wait flag. */
export function hasUninterruptiblePhase(phases: readonly TransitionPhase[], fromIndex = 0): boolean {
  for (let i = Math.max(0, fromIndex); i < phases.length; i++) {
    if (isPhaseUninterruptible(phases[i]!)) return true;
  }
  return false;
}

/** Return the fade duration (ms) of the backdrop/clear cue that cleared an
 * active CG overlay at/before `event`, or `0` for an instant clear / no clear. */
export function resolveOverlayClearFadeMs(
  recs: readonly BnrRec[] | null | undefined,
  event: number,
  executedRanges?: readonly [number, number][],
  bnrVersion = 2,
): number {
  if (!recs?.length) return 0;
  let bestEv = -1;
  let bestIdx = -1;
  let bestFade = 0;
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i]!;
    if (r.conf !== "high" || r.ev > event) continue;
    if (!recordExecuted(executedRanges, r.ev, event)) continue;
    const isClear = (r.layer === "bak" && !r.bgReuse) || (r.layer === "grp" && !!r.clear);
    if (!isClear) continue;
    if (r.ev > bestEv || (r.ev === bestEv && i > bestIdx)) {
      bestEv = r.ev;
      bestIdx = i;
      bestFade = transitionImageFadeMs(r, bnrVersion);
    }
  }
  return bestFade;
}

// ---- Background transitions: masked wipes (f0NNN), zooms (11..14), slides (16..19) ----

export const MASK_RAMPS = [2, 1.5, 1.25, 1.125] as const;
export const MASK_GAINS = [1, 2, 4, 32] as const;

export interface MaskEffectSpec {
  maskId: number;
  maskFile: string;
  flipX: boolean;
  flipY: boolean;
  invert: boolean;
  mode: 0 | 1 | 2 | 3;
}

export function isMaskedEffect(effect?: number): boolean {
  return effect !== undefined && effect >= 128 && (effect & ~0x19ff) === 0;
}

export function decodeMaskEffect(effect: number, maskMode = 0): MaskEffectSpec | null {
  if (!isMaskedEffect(effect)) return null;
  const maskId = effect & 0x7f;
  const mode = (maskMode >= 0 && maskMode <= 3 ? Math.trunc(maskMode) : 0) as 0 | 1 | 2 | 3;
  return {
    maskId,
    maskFile: `f0${String(maskId).padStart(3, "0")}.bmp`,
    flipX: (effect & 0x800) !== 0,
    flipY: (effect & 0x1000) !== 0,
    invert: (effect & 0x100) !== 0,
    mode,
  };
}

export function maskBiasAndGain(progress: number, mode: 0 | 1 | 2 | 3): { bias: number; gain: number } {
  const p = Math.max(0, Math.min(1, progress));
  const alphaByte = Math.trunc(p * 255);
  return {
    bias: (alphaByte / 256) * MASK_RAMPS[mode] - 1,
    gain: MASK_GAINS[mode],
  };
}

export interface BackgroundTransitionFrame {
  prevX: number;
  prevY: number;
  prevScale: number;
  prevOpacity: number;
  curX: number;
  curY: number;
  curScale: number;
  curOpacity: number;
}

/** Exact per-frame curve for native zoom (`11..14`) and slide (`16..19`)
 * transitions from `SceneBackground::frame()` (`progress` in `0..1`). */
export function evaluateBackgroundEffect(
  effect: number,
  progress: number,
  width = 1280,
  height = 720,
): BackgroundTransitionFrame | null {
  const p = Math.max(0, Math.min(1, progress));
  const out: BackgroundTransitionFrame = {
    prevX: 0,
    prevY: 0,
    prevScale: 1,
    prevOpacity: 1,
    curX: 0,
    curY: 0,
    curScale: 1,
    curOpacity: p,
  };
  if (effect >= 11 && effect <= 13) {
    const rem = 1 - p;
    const sq = rem * rem;
    if (effect !== 12) out.curScale = 1 + sq;
    if (effect !== 11) out.prevScale = 2 - sq;
    return out;
  }
  if (effect === 14) {
    // `.5 + 2t - 1.5t^2`: expands past 1.0 around t=2/3 and settles to 1.0.
    const c = 2 / 3;
    const c2 = c * c;
    const d = p - c;
    const num = c2 - d * d;
    const tail = 1 - c;
    const ratio = num / (c2 - tail * tail);
    out.curScale = ratio * 0.5 + 0.5;
    return out;
  }
  if (effect >= 16 && effect <= 19) {
    const alphaByte = Math.trunc(p * 255);
    const rem = 256 - alphaByte;
    const extent = effect < 18 ? height : width;
    const distance = extent - Math.trunc((rem * rem * extent) / 65536);
    if (effect === 16) {
      out.prevY = distance;
      out.curY = distance - extent;
    } else if (effect === 17) {
      out.prevY = -distance;
      out.curY = extent - distance;
    } else if (effect === 18) {
      out.prevX = -distance;
      out.curX = extent - distance;
    } else {
      out.prevX = distance;
      out.curX = distance - extent;
    }
    const op = alphaByte / 255;
    out.prevOpacity = op;
    out.curOpacity = op;
    return out;
  }
  return null;
}
