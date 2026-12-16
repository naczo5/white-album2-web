import { describe, expect, it } from "vitest";
import {
  advanceSceneCamera,
  advanceSceneColour,
  applySceneVfxPhase,
  beginSceneColour,
  chromaMatrix,
  easeSceneCamera,
  neutralSceneCamera,
  neutralSceneColour,
  reconcileSceneVfx,
  resolveAutoPalette,
  resolveChromaAt,
  sceneCameraBusy,
  sceneColourBlocksAdvance,
  sceneColourMatrix,
  settleSceneCamera,
  settleSceneColour,
  type SceneVfxPlayback,
  type SceneVfxRecord,
} from "./scene-vfx";

const flash: SceneVfxRecord = {
  ev: 1, conf: "high",
  colour: { frames: 2, returnFrames: 2, rgb: [0, 64, 255] },
};

describe("native scene colour state", () => {
  it("plays the full 60 Hz fade, return and completion boundary", () => {
    let state = beginSceneColour(neutralSceneColour(), flash.colour!);
    const observed: number[][] = [];
    for (let frame = 0; frame < 6; frame++) {
      state = advanceSceneColour(state);
      observed.push([...state.current]);
    }
    expect(observed).toEqual([
      [64, 96, 191],
      [0, 64, 255],
      [0, 64, 255],
      [64, 96, 191],
      [128, 128, 128],
      [128, 128, 128],
    ]);
    expect(state.active).toBe(false);
  });

  it("resolves native default durations in both flash phases", () => {
    let state = beginSceneColour(neutralSceneColour(), {
      frames: -1, returnFrames: -2, rgb: [0, 0, 0],
    });
    expect(state.frames).toBe(15);
    for (let frame = 0; frame < 16; frame++) state = advanceSceneColour(state);
    expect(state.frames).toBe(30);
  });

  it("holds a (4,153) target until another command changes it", () => {
    let state = beginSceneColour(neutralSceneColour(), {
      frames: 1, returnFrames: null, rgb: [24, 80, 140],
    });
    state = advanceSceneColour(state);
    expect(state.current).toEqual([24, 80, 140]);
    expect(state.active).toBe(true);
    state = advanceSceneColour(state);
    expect(state.current).toEqual([24, 80, 140]);
    expect(state.active).toBe(false);
  });

  it("preserves a fade over ordinary event and script advances", () => {
    let state: SceneVfxPlayback = reconcileSceneVfx(null, "1001", 0, []);
    state = reconcileSceneVfx(state, "1001", 1, [flash]);
    state = { ...state, colour: advanceSceneColour(state.colour) };
    expect(state.colour.current).toEqual([64, 96, 191]);
    state = reconcileSceneVfx(state, "1001", 2, [flash]);
    expect(state.colour.active).toBe(true);
    expect(state.colour.current).toEqual([64, 96, 191]);
    state = reconcileSceneVfx(state, "1002", 0, [flash]);
    expect(state.colour.active).toBe(true);
    expect(state.colour.current).toEqual([64, 96, 191]);
  });

  it("settles on skip and reconstructs settled state after a backward seek", () => {
    const skipped = reconcileSceneVfx(null, "1001", 1, [flash], undefined, true);
    expect(skipped.colour.active).toBe(false);
    expect(skipped.colour.current).toEqual([128, 128, 128]);

    const held: SceneVfxRecord = {
      ev: 1, conf: "high",
      colour: { frames: 1, returnFrames: null, rgb: [8, 32, 96] },
    };
    const started = reconcileSceneVfx(null, "1001", 0, []);
    const later = reconcileSceneVfx(started, "1001", 1, [held]);
    const rewound = reconcileSceneVfx(later, "1001", 0, [held]);
    expect(rewound.colour.active).toBe(false);
    expect(rewound.colour.current).toEqual([128, 128, 128]);
  });

  it("serializes same-event 90-frame commands and blocks advance until both finish", () => {
    // Regression shape from 2019:59: two native commands share one event.
    const records: SceneVfxRecord[] = [
      { ev: 59, conf: "high", colour: { frames: 90, returnFrames: 90, rgb: [220, 32, 16] } },
      { ev: 59, conf: "high", colour: { frames: 90, returnFrames: 90, rgb: [12, 64, 230] } },
    ];
    let playback = reconcileSceneVfx(null, "2019", 58, records);
    playback = reconcileSceneVfx(playback, "2019", 59, records);

    expect(playback.colour.target).toEqual([220, 32, 16]);
    expect(playback.colour.pending).toHaveLength(1);
    expect(sceneColourBlocksAdvance(playback.colour, false)).toBe(true); // Manual and Auto
    expect(sceneColourBlocksAdvance(playback.colour, true)).toBe(false); // Skip settles and proceeds
    const skipped = settleSceneColour(playback.colour);
    expect(skipped.active).toBe(false);
    expect(skipped.pending).toHaveLength(0);
    expect(skipped.current).toEqual([128, 128, 128]);

    for (let frame = 0; frame < 182; frame++) playback.colour = advanceSceneColour(playback.colour);
    expect(playback.colour.active).toBe(true);
    expect(playback.colour.current).toEqual([128, 128, 128]);
    expect(playback.colour.target).toEqual([12, 64, 230]);
    expect(playback.colour.pending).toHaveLength(0);

    for (let frame = 0; frame < 182; frame++) playback.colour = advanceSceneColour(playback.colour);
    expect(playback.colour.active).toBe(false);
    expect(playback.colour.current).toEqual([128, 128, 128]);
    expect(sceneColourBlocksAdvance(playback.colour, false)).toBe(false);
  });

  it("keeps inherited chroma and scene colour as same-script rewind baselines", () => {
    const inherited: SceneVfxRecord[] = [{
      ev: 1, conf: "high",
      chroma: { value: 32, selector: 0 },
      colour: { frames: 1, returnFrames: null, rgb: [32, 96, 180] },
    }];
    let previous = reconcileSceneVfx(null, "1001", 0, inherited);
    previous = reconcileSceneVfx(previous, "1001", 1, inherited);
    previous = { ...previous, colour: settleSceneColour(previous.colour) };

    const local: SceneVfxRecord[] = [{
      ev: 1, conf: "high",
      chroma: { value: 192, selector: 0 },
      colour: { frames: 1, returnFrames: null, rgb: [220, 40, 60] },
    }];
    let next = reconcileSceneVfx(previous, "1002", 0, local);
    next = reconcileSceneVfx(next, "1002", 1, local);
    const rewound = reconcileSceneVfx(next, "1002", 0, local);

    expect(rewound.chromaBase).toEqual({ background: 32, character: 32 });
    expect(rewound.chroma).toEqual({ background: 32, character: 32 });
    expect(rewound.colourBase.current).toEqual([32, 96, 180]);
    expect(rewound.colour.current).toEqual([32, 96, 180]);
  });

  it("uses native RGB multiply and background additive tint matrices", () => {
    expect(sceneColourMatrix([64, 128, 255], true)).toEqual([
      128 / 255, 0, 0, 0, 0,
      0, 1, 0, 0, 0,
      0, 0, 1, 0, 254 / 255,
      0, 0, 0, 1, 0,
    ]);
    expect(sceneColourMatrix([128, 128, 128], false)).toEqual([
      1, 0, 0, 0, 0,
      0, 1, 0, 0, 0,
      0, 0, 1, 0, 0,
      0, 0, 0, 1, 0,
    ]);
  });
});

describe("native chroma state", () => {
  it("applies both/background/character selectors as persistent state", () => {
    const records: SceneVfxRecord[] = [
      { ev: 1, conf: "high", chroma: { value: 0, selector: 2 } },
      { ev: 2, conf: "high", chroma: { value: 128, selector: 1 } },
      { ev: 3, conf: "high", chroma: { value: 255, selector: 0 } },
    ];
    expect(reconcileSceneVfx(null, "1001", 1, records).chroma)
      .toEqual({ background: 256, character: 0 });
    expect(reconcileSceneVfx(null, "1001", 2, records).chroma)
      .toEqual({ background: 128, character: 0 });
    expect(reconcileSceneVfx(null, "1001", 3, records).chroma)
      .toEqual({ background: 255, character: 255 });
  });

  it("keeps high-confidence gating and same-event image load order", () => {
    const records: SceneVfxRecord[] = [
      { ev: 4, conf: "high", chroma: { value: 0, selector: 1 } },
      { ev: 4, conf: "hypothesis", chroma: { value: 90, selector: 1 } },
      { ev: 4, conf: "high", chroma: { value: 192, selector: 1 } },
    ];
    expect(resolveChromaAt(records, 4, "background", undefined, undefined, 1)).toBe(0);
    expect(resolveChromaAt(records, 4, "background")).toBe(192);
  });

  it("leaves older data with no records at the full-colour defaults", () => {
    const state = reconcileSceneVfx(null, "1001", 99, undefined);
    expect(state.chroma).toEqual({ background: 256, character: 256 });
    expect(state.colour.current).toEqual([128, 128, 128]);
    expect(state.colour.active).toBe(false);
  });

  it("uses the native weighted grayscale matrix at zero chroma", () => {
    const matrix = chromaMatrix(0);
    expect(matrix.slice(0, 5)).toEqual([77 / 256, 151 / 256, 28 / 256, 0, 0]);
    expect(matrix.slice(15)).toEqual([0, 0, 0, 1, 0]);
  });
});

describe("per-layer .AMP palettes (effct) and TOD auto-palettes", () => {
  it("tracks independent background/character effct selectors and TOD autoCharacter", () => {
    const known = new Set(["evening", "night", "b001201"]);
    const records: SceneVfxRecord[] = [
      { ev: 1, conf: "high", effct: { file: "sepia", selector: 1 } },
      { ev: 2, conf: "high", tod: 1 },
      { ev: 2, conf: "high", layer: "bak", stems: ["001201"] },
      { ev: 3, conf: "high", effct: { file: "night", selector: 2 } },
      { ev: 4, conf: "high", effct: { file: "", selector: 0 } },
    ];
    const s1 = reconcileSceneVfx(null, "1001", 1, records, undefined, false, known);
    expect(s1.effct).toEqual({ background: "sepia", character: "", autoCharacter: "" });
    const s2 = reconcileSceneVfx(s1, "1001", 2, records, undefined, false, known);
    expect(s2.tod).toBe(1);
    expect(s2.effct.autoCharacter).toBe("b001201");
    const s3 = reconcileSceneVfx(s2, "1001", 3, records, undefined, false, known);
    expect(s3.effct.character).toBe("night");
    const s4 = reconcileSceneVfx(s3, "1001", 4, records, undefined, false, known);
    expect(s4.effct.background).toBe("");
    expect(s4.effct.character).toBe("");

    // Falls back to "evening"/"night"/"indoor" when specific bXXXXTV LUT is absent.
    const autoOnly = resolveAutoPalette({ ev: 5, conf: "high", layer: "bak", stems: ["99990"] }, 2, known);
    expect(autoOnly).toEqual({ tod: 2, autoCharacter: "night" });
  });

  it("tracks effctTouched across reconcileSceneVfx and applySceneVfxPhase for explicit clears and char-only updates (M8)", () => {
    const records: SceneVfxRecord[] = [
      { ev: 1, conf: "high", effct: { file: "sepia", selector: 2 } },
      { ev: 2, conf: "high", effct: { file: "", selector: 0 } },
    ];
    const untouched = reconcileSceneVfx(null, "1001", 0, records);
    expect(untouched.effctTouched).toEqual({ bg: false, char: false });

    const charOnly = reconcileSceneVfx(untouched, "1001", 1, records);
    expect(charOnly.effctTouched).toEqual({ bg: false, char: true });

    const cleared = applySceneVfxPhase(charOnly, "1001", 2, [records[1]!]);
    expect(cleared.effctTouched).toEqual({ bg: true, char: true });
    expect(cleared.effct.background).toBe("");
    expect(cleared.effct.character).toBe("");

    // Seeking backwards resets effctTouched cleanly to base state.
    const rewound = reconcileSceneVfx(cleared, "1001", 0, records);
    expect(rewound.effctTouched).toEqual({ bg: false, char: false });
  });
});

describe("dynamic 60 Hz camera S/Z/R/StopSZR", () => {
  it("evaluates native easing modes 0..4 and advances pan/zoom/rot/StopSZR pauses cleanly", () => {
    expect(easeSceneCamera(0, 0.5)).toBeCloseTo(0.5, 6);
    expect(easeSceneCamera(1, 0.5)).toBeCloseTo(0.25, 6);
    expect(easeSceneCamera(2, 0.5)).toBeCloseTo(0.75, 6);
    expect(easeSceneCamera(3, 0.25)).toBeCloseTo(0.125, 6);
    expect(easeSceneCamera(4, 0.25)).toBeCloseTo(0.375, 6);

    const records: SceneVfxRecord[] = [
      { ev: 1, conf: "high", layer: "bak", stems: ["000100"] },
      { ev: 2, conf: "high", bgCam: { kind: "pan", x: 100, y: -40, frames: 4, easing: 0 } },
      { ev: 2, conf: "high", bgCam: { kind: "zoom", scaleX: 1.5, scaleY: 1.5, frames: 4, easing: 2, px: 320, py: 180 } },
      { ev: 2, conf: "high", bgCam: { kind: "rot", angle: 12, frames: 4, easing: 1, px: 320, py: 180 } },
    ];
    let vfx = reconcileSceneVfx(null, "1001", 1, records);
    vfx = reconcileSceneVfx(vfx, "1001", 2, records);
    expect(sceneCameraBusy(vfx.camera)).toBe(true);
    expect(vfx.camera.pose.pivotX).toBe(320);

    let cam = vfx.camera;
    for (let i = 0; i < 4; i++) cam = advanceSceneCamera(cam);
    expect(sceneCameraBusy(cam)).toBe(false);
    expect(cam.pose.x).toBe(100);
    expect(cam.pose.y).toBe(-40);
    expect(cam.pose.scaleX).toBeCloseTo(1.5, 5);
    expect(cam.pose.angle).toBeCloseTo(12, 5);

    // StopSZR pause freezes tween progress for pauseTicks before resuming on forward advance, while seek settles.
    const pausedRecs: SceneVfxRecord[] = [
      { ev: 1, conf: "high", bgCam: { kind: "pan", x: 80, y: 0, frames: 2, easing: 0 } },
      { ev: 1, conf: "high", bgCamStop: { paused: true, frames: 2 } },
    ];
    const pStart = reconcileSceneVfx(null, "1001", 0, pausedRecs);
    let pCam = reconcileSceneVfx(pStart, "1001", 1, pausedRecs).camera;
    expect(pCam.paused).toBe(true);
    pCam = advanceSceneCamera(pCam);
    expect(pCam.pose.x).toBe(0);
    pCam = advanceSceneCamera(pCam);
    expect(pCam.paused).toBe(false);
    const settled = settleSceneCamera(pCam);
    expect(settled.pose.x).toBe(80);
    expect(sceneCameraBusy(settled)).toBe(false);
    expect(reconcileSceneVfx(null, "1001", 1, pausedRecs).camera.paused).toBe(false);
    expect(settleSceneCamera(neutralSceneCamera()).paused).toBe(false);
  });
});
