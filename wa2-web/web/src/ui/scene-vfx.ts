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
export interface SceneEffctState {
  background: string;
  character: string;
  autoCharacter: string;
}
export interface SceneEffctTouched {
  bg: boolean;
  char: boolean;
}

function applyEffctTouched(
  prev: SceneEffctTouched,
  rec: NonNullable<SceneVfxRecord["effct"]>,
): SceneEffctTouched {
  return {
    bg: prev.bg || rec.selector === 0 || rec.selector === 1,
    char: prev.char || rec.selector === 0 || rec.selector === 2,
  };
}
export interface CameraTweenState {
  from: [number, number];
  target: [number, number];
  current: [number, number];
  duration: number;
  easing: number;
  elapsed: number;
  active: boolean;
}
export interface SceneCameraPose {
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  angle: number;
  pivotX: number;
  pivotY: number;
}
export interface SceneCameraState {
  pose: SceneCameraPose;
  pan: CameraTweenState;
  zoom: CameraTweenState;
  rot: CameraTweenState;
  paused: boolean;
  pauseTicks: number;
  pauseElapsed: number;
}
export interface SceneVfxPlayback {
  cursor: { script: string; event: number };
  /** Chroma values at entry to cursor.script, for load-time image styles. */
  chromaBase: SceneChromaState;
  chroma: SceneChromaState;
  /** Per-layer .AMP palette state (effct + TOD auto character palette). */
  effctBase: SceneEffctState;
  effct: SceneEffctState;
  /** Tracks whether SetEffctMode (4,172) explicitly set or cleared each layer. */
  effctTouchedBase?: SceneEffctTouched;
  effctTouched?: SceneEffctTouched;
  todBase: number;
  tod: number;
  /** Scene tint inherited at entry to cursor.script, retained for rewinds. */
  colourBase: SceneColourState;
  colour: SceneColourState;
  /** Dynamic 60 Hz camera S(210)/Z(211)/R(212) state. */
  cameraBase: SceneCameraState;
  camera: SceneCameraState;
}
export type SceneVfxRecord = Pick<
  BnrRec,
  | "ev"
  | "conf"
  | "colour"
  | "chroma"
  | "effct"
  | "tod"
  | "layer"
  | "clear"
  | "bgReuse"
  | "stems"
  | "bgTransform"
  | "bgCam"
  | "bgCamStop"
>;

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

const TOD_AUTO_LUTS = ["", "evening", "night", "indoor"] as const;

export function neutralSceneEffct(): SceneEffctState {
  return { background: "", character: "", autoCharacter: "" };
}

function todAutoLut(tod: number): string {
  return TOD_AUTO_LUTS[tod] ?? "";
}

export function resolveAutoPalette(
  record: SceneVfxRecord,
  tod: number,
  knownLuts?: ReadonlySet<string>,
): { tod: number; autoCharacter: string } {
  let nextTod = tod;
  const hasTod = record.tod !== undefined && record.tod >= 0 && record.tod <= 3;
  if (hasTod) nextTod = record.tod!;
  if (record.layer === "bak" && !record.bgReuse) {
    if (record.clear) {
      return { tod: nextTod, autoCharacter: todAutoLut(nextTod) };
    }
    const stem = record.stems?.[0];
    if (stem) {
      const perBg = `b${stem.toLowerCase()}`;
      if (knownLuts?.has(perBg)) return { tod: nextTod, autoCharacter: perBg };
      const digit = stem.length >= 6 ? Number(stem.at(-1)) : NaN;
      const d = Number.isInteger(digit) && digit >= 0 && digit <= 3 ? digit : nextTod;
      return { tod: d, autoCharacter: todAutoLut(d) };
    }
  }
  return hasTod ? { tod: nextTod, autoCharacter: todAutoLut(nextTod) } : { tod: nextTod, autoCharacter: "" };
}

function applyEffct(
  state: SceneEffctState,
  effct: NonNullable<SceneVfxRecord["effct"]>,
): SceneEffctState {
  const file = effct.file.trim().replace(/\.[^.]+$/, "").toLowerCase();
  if (effct.selector === 0) return { ...state, background: file, character: file };
  if (effct.selector === 1) return { ...state, background: file };
  if (effct.selector === 2) return { ...state, character: file };
  return state;
}

function idleCameraTween(): CameraTweenState {
  return { from: [0, 0], target: [0, 0], current: [0, 0], duration: 0, easing: 0, elapsed: 0, active: false };
}

export function neutralSceneCamera(): SceneCameraState {
  return {
    pose: { x: 0, y: 0, scaleX: 1, scaleY: 1, angle: 0, pivotX: 640, pivotY: 360 },
    pan: idleCameraTween(),
    zoom: idleCameraTween(),
    rot: idleCameraTween(),
    paused: false,
    pauseTicks: 0,
    pauseElapsed: 0,
  };
}

function copyTween(t: CameraTweenState): CameraTweenState {
  return { ...t, from: [t.from[0], t.from[1]], target: [t.target[0], t.target[1]], current: [t.current[0], t.current[1]] };
}

function copySceneCamera(cam: SceneCameraState): SceneCameraState {
  return {
    pose: { ...cam.pose },
    pan: copyTween(cam.pan),
    zoom: copyTween(cam.zoom),
    rot: copyTween(cam.rot),
    paused: cam.paused,
    pauseTicks: cam.pauseTicks,
    pauseElapsed: cam.pauseElapsed,
  };
}

/** Easing curve matching `WA2.exe 0x401920` and `SceneCamera::ease`. */
export function easeSceneCamera(mode: number, t: number): number {
  const u = Math.max(0, Math.min(1, t));
  switch (mode) {
    case 1: return u * u;
    case 2: return 1 - (1 - u) * (1 - u);
    case 3: return u < 0.5 ? 2 * u * u : 0.5 + 0.5 * (1 - (2 - 2 * u) ** 2);
    case 4: return u < 0.5 ? 0.5 * (1 - (1 - 2 * u) ** 2) : 0.5 + 2 * (u - 0.5) ** 2;
    default: return u;
  }
}

function cameraTicks(frames: number): number {
  return frames === -1 ? 15 : frames === -2 ? 30 : Math.max(0, Math.trunc(frames));
}

function stepCameraTween(tween: CameraTweenState): CameraTweenState {
  if (!tween.active) return tween;
  const elapsed = tween.elapsed + 1;
  const ticks = cameraTicks(tween.duration);
  if (ticks <= 0 || elapsed >= ticks) {
    return { ...tween, current: [tween.target[0], tween.target[1]], elapsed, active: false };
  }
  const u = easeSceneCamera(tween.easing, elapsed / ticks);
  return {
    ...tween,
    elapsed,
    current: [
      tween.from[0] * (1 - u) + tween.target[0] * u,
      tween.from[1] * (1 - u) + tween.target[1] * u,
    ],
  };
}

export function advanceSceneCamera(cam: SceneCameraState): SceneCameraState {
  let { paused, pauseTicks, pauseElapsed } = cam;
  if (paused) {
    pauseElapsed += 1;
    if (pauseElapsed >= pauseTicks) {
      paused = false;
      pauseTicks = 0;
      pauseElapsed = 0;
    } else {
      return { ...cam, paused, pauseTicks, pauseElapsed };
    }
  }
  const pan = stepCameraTween(cam.pan);
  const zoom = stepCameraTween(cam.zoom);
  const rot = stepCameraTween(cam.rot);
  const pose: SceneCameraPose = {
    ...cam.pose,
    ...(cam.pan.active ? { x: pan.current[0], y: pan.current[1] } : {}),
    ...(cam.zoom.active ? { scaleX: zoom.current[0], scaleY: zoom.current[1] } : {}),
    ...(cam.rot.active ? { angle: rot.current[0] } : {}),
  };
  return { pose, pan, zoom, rot, paused, pauseTicks, pauseElapsed };
}

export function settleSceneCamera(cam: SceneCameraState): SceneCameraState {
  const pose: SceneCameraPose = {
    ...cam.pose,
    ...(cam.pan.active ? { x: cam.pan.target[0], y: cam.pan.target[1] } : {}),
    ...(cam.zoom.active ? { scaleX: cam.zoom.target[0], scaleY: cam.zoom.target[1] } : {}),
    ...(cam.rot.active ? { angle: cam.rot.target[0] } : {}),
  };
  return {
    pose,
    pan: { ...idleCameraTween(), from: [pose.x, pose.y], target: [pose.x, pose.y], current: [pose.x, pose.y] },
    zoom: { ...idleCameraTween(), from: [pose.scaleX, pose.scaleY], target: [pose.scaleX, pose.scaleY], current: [pose.scaleX, pose.scaleY] },
    rot: { ...idleCameraTween(), from: [pose.angle, 0], target: [pose.angle, 0], current: [pose.angle, 0] },
    paused: false,
    pauseTicks: 0,
    pauseElapsed: 0,
  };
}

export function sceneCameraBusy(cam: SceneCameraState | null | undefined): boolean {
  return !!cam && (cam.pan.active || cam.zoom.active || cam.rot.active);
}

function applyCameraRecord(cam: SceneCameraState, record: SceneVfxRecord): SceneCameraState {
  let next = copySceneCamera(cam);
  if ((record.layer === "bak" || record.layer === "grp") && !record.bgReuse) {
    const t = record.bgTransform;
    next = neutralSceneCamera();
    if (t) {
      next.pose = {
        x: t.x, y: t.y, scaleX: t.scaleX, scaleY: t.scaleY, angle: t.angle,
        pivotX: 640, pivotY: 360,
      };
    }
  }
  if (record.bgCam) {
    const op = record.bgCam;
    if (op.kind === "pan") {
      const from: [number, number] = [Math.trunc(next.pose.x), Math.trunc(next.pose.y)];
      const target: [number, number] = [op.x, op.y];
      next.pan = { from, target, current: [...from], duration: op.frames, easing: op.easing, elapsed: 0, active: true };
    } else if (op.kind === "zoom") {
      const from: [number, number] = [next.pose.scaleX, next.pose.scaleY];
      const target: [number, number] = [op.scaleX, op.scaleY];
      next.pose.pivotX = op.px;
      next.pose.pivotY = op.py;
      next.zoom = { from, target, current: [...from], duration: op.frames, easing: op.easing, elapsed: 0, active: true };
    } else if (op.kind === "rot") {
      const from: [number, number] = [next.pose.angle, 0];
      const target: [number, number] = [op.angle, 0];
      next.pose.pivotX = op.px;
      next.pose.pivotY = op.py;
      next.rot = { from, target, current: [...from], duration: op.frames, easing: op.easing, elapsed: 0, active: true };
    }
  }
  if (record.bgCamStop) {
    next.paused = record.bgCamStop.paused;
    next.pauseTicks = Math.max(0, record.bgCamStop.frames);
    next.pauseElapsed = 0;
  }
  return next;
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
  knownLuts?: ReadonlySet<string>,
): SceneVfxPlayback {
  const sameScript = previous?.cursor.script === script;
  const seeking = !previous || (sameScript && event < previous.cursor.event);
  if (seeking) {
    const chromaBase = sameScript && previous
      ? { ...previous.chromaBase }
      : { background: DEFAULT_CHROMA, character: DEFAULT_CHROMA };
    const chroma = { ...chromaBase };
    const effctBase = sameScript && previous
      ? { ...previous.effctBase }
      : neutralSceneEffct();
    let effct = { ...effctBase };
    const effctTouchedBase: SceneEffctTouched = sameScript && previous?.effctTouchedBase
      ? { ...previous.effctTouchedBase }
      : { bg: false, char: false };
    let effctTouched: SceneEffctTouched = { ...effctTouchedBase };
    const todBase = sameScript && previous ? previous.todBase : 0;
    let tod = todBase;
    const cameraBase = sameScript && previous
      ? copySceneCamera(previous.cameraBase)
      : neutralSceneCamera();
    let camera = settleSceneCamera(cameraBase);
    for (const { record } of orderedHighRecords(records)) {
      if (record.ev > event || !recordExecuted(ranges, record.ev, event)) continue;
      if (record.chroma) Object.assign(chroma, applyChroma(chroma, record.chroma));
      if (record.effct) {
        effct = applyEffct(effct, record.effct);
        effctTouched = applyEffctTouched(effctTouched, record.effct);
      }
      if (record.tod !== undefined || (record.layer === "bak" && !record.bgReuse)) {
        const auto = resolveAutoPalette(record, tod, knownLuts);
        tod = auto.tod;
        effct = { ...effct, autoCharacter: auto.autoCharacter };
      }
      if (record.layer || record.bgCam || record.bgCamStop) {
        camera = settleSceneCamera(applyCameraRecord(camera, record));
      }
    }
    const colourBase = sameScript && previous
      ? copySceneColour(previous.colourBase)
      : neutralSceneColour();
    return {
      cursor: { script, event }, chromaBase, chroma, effctBase, effct,
      effctTouchedBase, effctTouched,
      todBase, tod, colourBase,
      colour: settledColourAt(records, event, ranges, colourBase),
      cameraBase, camera,
    };
  }

  const chromaBase = sameScript ? previous.chromaBase : { ...previous.chroma };
  const effctBase = sameScript ? previous.effctBase : { ...previous.effct };
  const effctTouchedBase: SceneEffctTouched = sameScript && previous.effctTouchedBase
    ? { ...previous.effctTouchedBase }
    : (previous.effctTouched ? { ...previous.effctTouched } : { bg: false, char: false });
  const todBase = sameScript ? previous.todBase : previous.tod;
  const colourBase = sameScript ? copySceneColour(previous.colourBase) : copySceneColour(previous.colour);
  const cameraBase = sameScript ? copySceneCamera(previous.cameraBase) : copySceneCamera(previous.camera);
  let chroma = sameScript ? { ...previous.chroma } : { ...chromaBase };
  let effct = sameScript ? { ...previous.effct } : { ...effctBase };
  let effctTouched: SceneEffctTouched = sameScript && previous.effctTouched
    ? { ...previous.effctTouched }
    : { ...effctTouchedBase };
  let tod = sameScript ? previous.tod : todBase;
  let colour = copySceneColour(previous.colour);
  let camera = copySceneCamera(previous.camera);
  for (const { record } of orderedHighRecords(records)) {
    if (record.ev > event || !recordExecuted(ranges, record.ev, event)) continue;
    if (sameScript && record.ev <= previous.cursor.event) continue;
    if (record.chroma) chroma = applyChroma(chroma, record.chroma);
    if (record.effct) {
      effct = applyEffct(effct, record.effct);
      effctTouched = applyEffctTouched(effctTouched, record.effct);
    }
    if (record.tod !== undefined || (record.layer === "bak" && !record.bgReuse)) {
      const auto = resolveAutoPalette(record, tod, knownLuts);
      tod = auto.tod;
      effct = { ...effct, autoCharacter: auto.autoCharacter };
    }
    if (record.colour) {
      colour = colour.active
        ? { ...colour, pending: [...colour.pending, { ...record.colour, rgb: [...record.colour.rgb] }] }
        : beginSceneColour(colour, record.colour);
      if (skip) colour = settleSceneColour(colour);
    }
    if (record.layer || record.bgCam || record.bgCamStop) {
      camera = applyCameraRecord(camera, record);
      if (skip) camera = settleSceneCamera(camera);
    }
  }
  if (skip && colour.active) colour = settleSceneColour(colour);
  if (skip && sceneCameraBusy(camera)) camera = settleSceneCamera(camera);
  return {
    cursor: { script, event }, chromaBase, chroma, effctBase, effct,
    effctTouchedBase, effctTouched,
    todBase, tod, colourBase, colour, cameraBase, camera,
  };
}

/** Apply a single inter-event transition phase's chroma, effct, colour and
 * camera cues without advancing past later phases at the same event. */
export function applySceneVfxPhase(
  previous: SceneVfxPlayback | null,
  script: string,
  event: number,
  phaseRecs: readonly SceneVfxRecord[],
  skip = false,
  knownLuts?: ReadonlySet<string>,
): SceneVfxPlayback {
  const sameScript = previous?.cursor.script === script;
  const chromaBase = sameScript && previous
    ? { ...previous.chromaBase }
    : previous
      ? { ...previous.chroma }
      : { background: DEFAULT_CHROMA, character: DEFAULT_CHROMA };
  const effctBase = sameScript && previous
    ? { ...previous.effctBase }
    : previous
      ? { ...previous.effct }
      : neutralSceneEffct();
  const effctTouchedBase: SceneEffctTouched = sameScript && previous?.effctTouchedBase
    ? { ...previous.effctTouchedBase }
    : previous?.effctTouched
      ? { ...previous.effctTouched }
      : { bg: false, char: false };
  const todBase = sameScript && previous ? previous.todBase : previous ? previous.tod : 0;
  const colourBase = sameScript && previous
    ? copySceneColour(previous.colourBase)
    : previous
      ? copySceneColour(previous.colour)
      : neutralSceneColour();
  const cameraBase = sameScript && previous
    ? copySceneCamera(previous.cameraBase)
    : previous
      ? copySceneCamera(previous.camera)
      : neutralSceneCamera();
  let chroma = sameScript && previous ? { ...previous.chroma } : { ...chromaBase };
  let effct = sameScript && previous ? { ...previous.effct } : { ...effctBase };
  let effctTouched: SceneEffctTouched = sameScript && previous?.effctTouched
    ? { ...previous.effctTouched }
    : { ...effctTouchedBase };
  let tod = sameScript && previous ? previous.tod : todBase;
  let colour = previous ? copySceneColour(previous.colour) : copySceneColour(colourBase);
  let camera = previous ? copySceneCamera(previous.camera) : copySceneCamera(cameraBase);
  for (const record of phaseRecs) {
    if (record.conf !== "high") continue;
    if (record.chroma) chroma = applyChroma(chroma, record.chroma);
    if (record.effct) {
      effct = applyEffct(effct, record.effct);
      effctTouched = applyEffctTouched(effctTouched, record.effct);
    }
    if (record.tod !== undefined || (record.layer === "bak" && !record.bgReuse)) {
      const auto = resolveAutoPalette(record, tod, knownLuts);
      tod = auto.tod;
      effct = { ...effct, autoCharacter: auto.autoCharacter };
    }
    if (record.colour) {
      colour = colour.active
        ? { ...colour, pending: [...colour.pending, { ...record.colour, rgb: [...record.colour.rgb] }] }
        : beginSceneColour(colour, record.colour);
      if (skip) colour = settleSceneColour(colour);
    }
    if (record.layer || record.bgCam || record.bgCamStop) {
      camera = applyCameraRecord(camera, record);
      if (skip) camera = settleSceneCamera(camera);
    }
  }
  if (skip && colour.active) colour = settleSceneColour(colour);
  if (skip && sceneCameraBusy(camera)) camera = settleSceneCamera(camera);
  return {
    cursor: { script, event }, chromaBase, chroma, effctBase, effct,
    effctTouchedBase, effctTouched,
    todBase, tod, colourBase, colour, cameraBase, camera,
  };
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
