// Pure, DOM-free planner for sequenced inter-event transitions.
//
// In the native engine (WA2.exe / whitealbum2-Android), commands between two
// dialogue lines execute sequentially at 60 Hz: background transitions
// (4,146..148) block for their fade duration, Wait (4,194) pauses for N frames,
// and WaitSE (4,168) blocks until an ambient/SE channel finishes playing.
//
// `wa2-web` anchors all inter-line statements to the next dialogue/latch event.
// On a forward step, this module splits the crossed BNR slice into ordered
// phases separated by those blocking boundaries so the reader can play multi-
// beat transitions (e.g. 1002 ev 184, 201, 215, 229, 822) in order instead of
// flattening them to t=0 where the last cue overwrites everything before it.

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
  /** Fixed delay (ms) after executing `recs` before advancing to the next phase. */
  waitMs: number;
  /** Optional ambient/SE channel to wait on (`(4,168)` SEW) before advancing. */
  waitAmbCh?: number;
  /** Whether the bytecode flagged this SE wait as uninterruptible. */
  waitAmbUninterruptible?: boolean;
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

/** True when a trailing record after a blocking backdrop/CG fade represents a
 * staged follow-up action rather than passive metadata. */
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
    r.colour !== undefined ||
    r.shake !== undefined ||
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
 * barriers (`wait`, `ambWait`, or a fading `bak`/`grp` followed by staged work). */
export function planTransitionPhases(
  entries: readonly IndexedBnrRec[],
  bnrVersion = 2,
): TransitionPhase[] {
  if (entries.length === 0) return [];
  const phases: TransitionPhase[] = [];
  let curRecs: BnrRec[] = [];
  let curCutoff = entries[0]!.recordIndex;

  const flush = (
    waitMs: number,
    waitAmbCh?: number,
    waitAmbUninterruptible?: boolean,
  ): void => {
    phases.push({
      cutoffIndex: curCutoff,
      recs: curRecs,
      waitMs,
      ...(waitAmbCh !== undefined ? { waitAmbCh } : {}),
      ...(waitAmbUninterruptible ? { waitAmbUninterruptible: true } : {}),
    });
    curRecs = [];
  };

  for (let i = 0; i < entries.length; i++) {
    const { recordIndex, rec } = entries[i]!;
    curRecs.push(rec);
    curCutoff = Math.max(curCutoff, recordIndex);

    if (rec.wait !== undefined && rec.wait > 0) {
      const ms = Math.min(MAX_WAIT_MS, Math.round(rec.wait * TRANSITION_FRAME_MS));
      flush(ms);
      continue;
    }

    if (rec.ambWait !== undefined) {
      flush(0, rec.ambWait, !!rec.ambWaitUninterruptible);
      continue;
    }

    if (rec.layer === "bak" || rec.layer === "grp") {
      const fadeMs = transitionImageFadeMs(rec, bnrVersion);
      if (fadeMs > 0) {
        let hasFollowUp = false;
        for (let j = i + 1; j < entries.length; j++) {
          if (isStagedFollowUp(entries[j]!.rec)) {
            hasFollowUp = true;
            break;
          }
        }
        if (hasFollowUp) {
          flush(fadeMs);
          continue;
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
  return only.waitMs > 0 || only.waitAmbCh !== undefined;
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
