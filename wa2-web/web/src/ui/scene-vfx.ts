import type { BnrRec } from "../engine/types";
import { isEventInExecutedRanges } from "../engine/cfg-vm";

export const SCENE_FRAME_MS = 1000 / 60;
export const NEUTRAL_SCENE_COLOUR = [128, 128, 128] as const;
export const DEFAULT_CHROMA = 256;

export type Rgb = [number, number, number];
export interface SceneColourState {
  current: Rgb;
  from: Rgb;
  target: Rgb;
  frames: number;
  returnFrames: number;
  elapsed: number;
  active: boolean;
  returning: boolean;
  /** Later commands at the same or subsequent anchor wait for this one. */
  pending: NonNullable<SceneVfxRecord["colour"]>[];
}
export interface SceneChromaState {
  background: number;
  character: number;
}
export interface SceneVfxPlayback {
  cursor: { script: string; event: number };
  /** Chroma values at entry to cursor.script, for load-time image styles. */
  chromaBase: SceneChromaState;
  chroma: SceneChromaState;
  /** Scene tint inherited at entry to cursor.script, retained for rewinds. */
  colourBase: SceneColourState;
  colour: SceneColourState;
}
export type SceneVfxRecord = Pick<BnrRec, "ev" | "conf" | "colour" | "chroma">;

export function neutralSceneColour(): SceneColourState {
  const c: Rgb = [...NEUTRAL_SCENE_COLOUR];
  return {
    current: [...c], from: [...c], target: [...c],
    frames: 0, returnFrames: 0, elapsed: 0, active: false, returning: false,
    pending: [],
  };
}

function safeRgb(rgb: readonly number[]): Rgb {
  return [0, 1, 2].map((i) => Math.max(0, Math.min(255, Math.trunc(rgb[i] ?? 128)))) as Rgb;
}

function sceneColourFrames(frames: number): number {
  return frames === -1 ? 15 : frames === -2 ? 30 : Math.max(0, Math.trunc(frames));
}

/** Begin a proven `(4,152)` flash or `(4,153)` hold from the current colour. */
export function beginSceneColour(
  state: SceneColourState,
  record: NonNullable<SceneVfxRecord["colour"]>,
): SceneColourState {
  const rgb = safeRgb(record.rgb);
  return {
    current: [...state.current], from: [...state.current], target: rgb,
    frames: sceneColourFrames(record.frames),
    returnFrames: record.returnFrames === null
      ? 0 : sceneColourFrames(record.returnFrames),
    elapsed: 0, active: true, returning: record.returnFrames !== null,
    pending: [...state.pending],
  };
}

function beginNextSceneColour(state: SceneColourState): SceneColourState {
  const [next, ...pending] = state.pending;
  if (!next) return { ...state, active: false, pending: [] };
  return beginSceneColour({ ...state, pending }, next);
}

/** One native 60 Hz `SceneColour::update` step, including its phase boundary. */
export function advanceSceneColour(state: SceneColourState): SceneColourState {
  if (!state.active) return state;
  if (state.elapsed < state.frames) {
    const elapsed = state.elapsed + 1;
    const current = state.from.map((from, i) =>
      Math.trunc((state.frames - elapsed) * from / state.frames) +
      Math.trunc(elapsed * state.target[i]! / state.frames),
    ) as Rgb;
    return { ...state, current, elapsed };
  }

  const current = [...state.target] as Rgb;
  if (state.returning) {
    return {
      ...state, current, from: [...current], target: [...NEUTRAL_SCENE_COLOUR],
      frames: state.returnFrames, elapsed: 0, returning: false,
    };
  }
  return beginNextSceneColour({ ...state, current, from: [...current], active: false, elapsed: 0 });
}

/** Finish the active command and all queued commands as skip/seek does. */
export function settleSceneColour(state: SceneColourState): SceneColourState {
  let current = state.returning
    ? [...NEUTRAL_SCENE_COLOUR] as Rgb
    : [...state.target] as Rgb;
  for (const command of state.pending) {
    current = command.returnFrames === null
      ? safeRgb(command.rgb)
      : [...NEUTRAL_SCENE_COLOUR] as Rgb;
  }
  return {
    ...state, current, from: [...current], target: [...current],
    frames: 0, returnFrames: 0, elapsed: 0, active: false, returning: false, pending: [],
  };
}

/** Manual and Auto progression wait for a live native colour command;
 * fast-forward settles the full sequence before it advances. */
export function sceneColourBlocksAdvance(state: SceneColourState | null | undefined, skipping: boolean): boolean {
  return !!state?.active && !skipping;
}

function copySceneColour(state: SceneColourState): SceneColourState {
  return {
    ...state,
    current: [...state.current], from: [...state.from], target: [...state.target],
    pending: state.pending.map((command) => ({ ...command, rgb: [...command.rgb] })),
  };
}

function recordExecuted(
  ranges: readonly [number, number][] | undefined,
  ev: number,
  current: number,
): boolean {
  if (!ranges) return true;
  const index = Math.floor(ev);
  return index === current || isEventInExecutedRanges(ranges, index);
}

function orderedHighRecords(records: readonly SceneVfxRecord[] | null | undefined) {
  return (records ?? []).map((record, index) => ({ record, index }))
    .filter(({ record }) => record.conf === "high")
    .sort((a, b) => a.record.ev - b.record.ev || a.index - b.index);
}

function applyChroma(
  state: SceneChromaState,
  chroma: NonNullable<SceneVfxRecord["chroma"]>,
): SceneChromaState {
  const value = Math.max(0, Math.min(256, Math.trunc(chroma.value)));
  if (chroma.selector === 0) return { background: value, character: value };
  if (chroma.selector === 1) return { ...state, background: value };
  if (chroma.selector === 2) return { ...state, character: value };
  return state;
}

/** Chroma mode at an image load point. Records at the same event are ordered
 * by the decoder's stable BNR array; `beforeRecordIndex` excludes later ops. */
export function resolveChromaAt(
  records: readonly SceneVfxRecord[] | null | undefined,
  event: number,
  layer: keyof SceneChromaState,
  ranges?: readonly [number, number][],
  seed: SceneChromaState = { background: DEFAULT_CHROMA, character: DEFAULT_CHROMA },
  beforeRecordIndex?: number,
): number {
  let state = { ...seed };
  for (const { record, index } of orderedHighRecords(records)) {
    if (!record.chroma || record.ev > event) continue;
    if (record.ev === event && beforeRecordIndex !== undefined && index >= beforeRecordIndex) continue;
    if (!recordExecuted(ranges, record.ev, event)) continue;
    state = applyChroma(state, record.chroma);
  }
  return state[layer];
}

function settledColourAt(
  records: readonly SceneVfxRecord[] | null | undefined,
  event: number,
  ranges?: readonly [number, number][],
  seed: SceneColourState = neutralSceneColour(),
): SceneColourState {
  let state = settleSceneColour(copySceneColour(seed));
  for (const { record } of orderedHighRecords(records)) {
    if (!record.colour || record.ev > event || !recordExecuted(ranges, record.ev, event)) continue;
    state = beginSceneColour(state, record.colour);
    state = settleSceneColour(state);
  }
  return state;
}

/** Reconcile the current cursor with high-confidence records. First paint and
 * backward seeks reconstruct settled state; ordinary forward steps preserve
 * active fades and start only newly encountered records. */
export function reconcileSceneVfx(
  previous: SceneVfxPlayback | null,
  script: string,
  event: number,
  records: readonly SceneVfxRecord[] | null | undefined,
  ranges?: readonly [number, number][],
  skip = false,
): SceneVfxPlayback {
  const sameScript = previous?.cursor.script === script;
  const seeking = !previous || (sameScript && event < previous.cursor.event);
  if (seeking) {
    const chromaBase = sameScript && previous
      ? { ...previous.chromaBase }
      : { background: DEFAULT_CHROMA, character: DEFAULT_CHROMA };
    const chroma = { ...chromaBase };
    for (const { record } of orderedHighRecords(records)) {
      if (!record.chroma || record.ev > event || !recordExecuted(ranges, record.ev, event)) continue;
      Object.assign(chroma, applyChroma(chroma, record.chroma));
    }
    const colourBase = sameScript && previous
      ? copySceneColour(previous.colourBase)
      : neutralSceneColour();
    return {
      cursor: { script, event }, chromaBase, chroma, colourBase,
      colour: settledColourAt(records, event, ranges, colourBase),
    };
  }

  const chromaBase = sameScript ? previous.chromaBase : { ...previous.chroma };
  const colourBase = sameScript ? copySceneColour(previous.colourBase) : copySceneColour(previous.colour);
  let chroma = sameScript ? { ...previous.chroma } : { ...chromaBase };
  let colour = copySceneColour(previous.colour);
  for (const { record } of orderedHighRecords(records)) {
    if (record.ev > event || !recordExecuted(ranges, record.ev, event)) continue;
    if (sameScript && record.ev <= previous.cursor.event) continue;
    if (record.chroma) chroma = applyChroma(chroma, record.chroma);
    if (record.colour) {
      colour = colour.active
        ? { ...colour, pending: [...colour.pending, { ...record.colour, rgb: [...record.colour.rgb] }] }
        : beginSceneColour(colour, record.colour);
      if (skip) colour = settleSceneColour(colour);
    }
  }
  if (skip && colour.active) colour = settleSceneColour(colour);
  return { cursor: { script, event }, chromaBase, chroma, colourBase, colour };
}

/** Apply a single inter-event transition phase's chroma and colour cues
 * without advancing past later phases at the same event. */
export function applySceneVfxPhase(
  previous: SceneVfxPlayback | null,
  script: string,
  event: number,
  phaseRecs: readonly SceneVfxRecord[],
  skip = false,
): SceneVfxPlayback {
  const sameScript = previous?.cursor.script === script;
  const chromaBase = sameScript && previous
    ? { ...previous.chromaBase }
    : previous
      ? { ...previous.chroma }
      : { background: DEFAULT_CHROMA, character: DEFAULT_CHROMA };
  const colourBase = sameScript && previous
    ? copySceneColour(previous.colourBase)
    : previous
      ? copySceneColour(previous.colour)
      : neutralSceneColour();
  let chroma = sameScript && previous ? { ...previous.chroma } : { ...chromaBase };
  let colour = previous ? copySceneColour(previous.colour) : copySceneColour(colourBase);
  for (const record of phaseRecs) {
    if (record.conf !== "high") continue;
    if (record.chroma) chroma = applyChroma(chroma, record.chroma);
    if (record.colour) {
      colour = colour.active
        ? { ...colour, pending: [...colour.pending, { ...record.colour, rgb: [...record.colour.rgb] }] }
        : beginSceneColour(colour, record.colour);
      if (skip) colour = settleSceneColour(colour);
    }
  }
  if (skip && colour.active) colour = settleSceneColour(colour);
  return { cursor: { script, event }, chromaBase, chroma, colourBase, colour };
}

/** SVG matrix matching native image chroma's RGB-weighted grayscale blend.
 * Browser filter quantization can differ by one level from integer raster math. */
export function chromaMatrix(value: number): number[] {
  const chroma = Math.max(0, Math.min(256, Math.trunc(value)));
  if (chroma === 256) return [
    1, 0, 0, 0, 0,
    0, 1, 0, 0, 0,
    0, 0, 1, 0, 0,
    0, 0, 0, 1, 0,
  ];
  // The native routine takes the direct weighted-grey path at 0; for 1..255
  // it blends the original channel with its integer weighted-grey value.
  const mix = chroma === 0 ? 1 : (255 - chroma) / 256;
  const weights = [77 / 256, 151 / 256, 28 / 256];
  const rows = [0, 1, 2].map((channel) => [0, 1, 2].map((input) =>
    (channel === input ? chroma / 256 : 0) + mix * weights[input]!,
  ));
  return [
    ...rows[0]!, 0, 0,
    ...rows[1]!, 0, 0,
    ...rows[2]!, 0, 0,
    0, 0, 0, 1, 0,
  ];
}

/** Native background tint: multiply below 128, then add a specular pass above
 * 128. Environment sprites use the same multiply stage without specular. */
export function sceneColourMatrix(rgb: readonly number[], background: boolean): number[] {
  const channels = safeRgb(rgb);
  const rows = channels.map((channel, index) => {
    const doubled = channel * 2;
    const multiplier = Math.min(doubled, 255) / 255;
    const additive = background && channel > 128 ? (doubled - 256) / 255 : 0;
    const row = [0, 0, 0, 0, additive];
    row[index] = multiplier;
    return row;
  });
  return [...rows[0]!, ...rows[1]!, ...rows[2]!, 0, 0, 0, 1, 0];
}
