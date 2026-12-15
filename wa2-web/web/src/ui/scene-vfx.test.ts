import { describe, expect, it } from "vitest";
import {
  advanceSceneColour,
  beginSceneColour,
  chromaMatrix,
  neutralSceneColour,
  reconcileSceneVfx,
  resolveChromaAt,
  sceneColourBlocksAdvance,
  sceneColourMatrix,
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
