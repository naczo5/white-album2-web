import { describe, expect, it, vi } from "vitest";
import type { BnrRec } from "../engine/types";
import { isAmbChannelActive, playChannelOneShot, resetAudioCursors } from "./reader";
import {
  collectTransitionSlice,
  needsTransitionSequence,
  planTransitionPhases,
  resolveOverlayClearFadeMs,
} from "./transition";

describe("inter-event transition sequencer planner", () => {
  it("splits 1002 ev 229 (Kazusa desk -> outside classroom) into exact native phases", () => {
    // Mirrors 1002.bnr statements 579..597
    const scriptRecs: BnrRec[] = [
      { ev: 228, layer: "grp", stems: ["100100"], fadeMs: 1000, sprClear: true, conf: "high" },
      { ev: 229, bgm: { stop: true, fade: 240, fadeMs: 4000 }, conf: "high" },
      { ev: 229, amb: { ch: 0, se: 2900, vol: 255, loop: false }, conf: "high" },
      { ev: 229, layer: "bak", clear: true, fadeMs: 4000, sprClear: true, conf: "high" },
      { ev: 229, wait: 90, conf: "high" },
      { ev: 229, ambStop: 0, ambStopFadeMs: 2000, conf: "high" },
      { ev: 229, wait: 240, conf: "high" },
      { ev: 229, amb: { ch: 0, se: 2912, vol: 255, loop: false }, conf: "high" },
      { ev: 229, ambWait: 0, conf: "high" },
      { ev: 229, bgm: { track: 14, fade: -2 }, conf: "high" },
      { ev: 229, wait: 30, conf: "high" },
      { ev: 229, spr: { id: 2, stem: "set001210", pos: 2 }, conf: "high" },
      { ev: 229, spr: { id: 12, stem: "chi001101", pos: 0 }, conf: "high" },
      { ev: 229, layer: "bak", stems: ["100700"], fadeMs: 500, sprClear: false, conf: "high" },
    ];

    const slice = collectTransitionSlice(scriptRecs, 228, 230);
    const phases = planTransitionPhases(slice, 2);

    expect(needsTransitionSequence(phases)).toBe(true);
    expect(phases.map((p) => ({
      cutoff: p.cutoffIndex,
      waitMs: p.waitMs,
      waitAmbCh: p.waitAmbCh,
      count: p.recs.length,
    }))).toEqual([
      // Phase 0: bgm stop + school bell 2900 + 4s fade to black
      { cutoff: 3, waitMs: 4000, waitAmbCh: undefined, count: 3 },
      // Phase 1: wait 90 frames (1.5s) in darkness
      { cutoff: 4, waitMs: 1500, waitAmbCh: undefined, count: 1 },
      // Phase 2: fade out bell + wait 240 frames (4s)
      { cutoff: 6, waitMs: 4000, waitAmbCh: undefined, count: 2 },
      // Phase 3: camera shutter 2912 + wait for ch 0 to finish
      { cutoff: 8, waitMs: 0, waitAmbCh: 0, count: 2 },
      // Phase 4: BGM 14 + wait 30 frames (0.5s)
      { cutoff: 10, waitMs: 500, waitAmbCh: undefined, count: 2 },
      // Phase 5: Setsuna + Chikashi + hallway backdrop fade in with dialogue
      { cutoff: 13, waitMs: 0, waitAmbCh: undefined, count: 3 },
    ]);
  });

  it("splits 1002 ev 201 (roll call wait -> BGM duck -> teacher lecture -> BGM restore)", () => {
    const scriptRecs: BnrRec[] = [
      { ev: 201, ambVol: { ch: 2, vol: 120 }, conf: "high" },
      { ev: 201, ambWait: 2, conf: "high" },
      { ev: 201, bgm: { vol: 0, fade: 60, fadeMs: 1000 }, conf: "high" },
      { ev: 201, sprHide: 12, conf: "high" },
      { ev: 201, amb: { ch: 2, se: 9764, vol: 255, loop: false }, conf: "high" },
      { ev: 201, wait: 180, conf: "high" },
      { ev: 201, bgm: { vol: 255, fade: 120, fadeMs: 2000 }, conf: "high" },
    ];
    const phases = planTransitionPhases(collectTransitionSlice(scriptRecs, 200, 201), 2);
    expect(needsTransitionSequence(phases)).toBe(true);
    expect(phases).toHaveLength(3);
    expect(phases[0]?.waitAmbCh).toBe(2);
    expect(phases[1]?.waitMs).toBe(3000);
    expect(phases[1]?.recs.some((r) => r.bgm?.vol === 0)).toBe(true);
    expect(phases[2]?.waitMs).toBe(0);
    expect(phases[2]?.recs.some((r) => r.bgm?.vol === 255)).toBe(true);
  });

  it("flags a lone ambWait (1002 ev 215 waiting for SE_9764) as needing sequence", () => {
    const scriptRecs: BnrRec[] = [
      { ev: 215, ambWait: 2, conf: "high" },
    ];
    const phases = planTransitionPhases(collectTransitionSlice(scriptRecs, 214, 215), 2);
    expect(needsTransitionSequence(phases)).toBe(true);
    expect(phases).toEqual([
      { cutoffIndex: 0, recs: [scriptRecs[0]!], waitMs: 0, waitAmbCh: 2 },
    ]);
  });

  it("keeps ordinary single-step lines on the synchronous fast path", () => {
    const scriptRecs: BnrRec[] = [
      { ev: 10, spr: { id: 1, stem: "kaz001101", pos: 1 }, conf: "high" },
      { ev: 10, layer: "bak", stems: ["100820"], fadeMs: 500, sprClear: false, conf: "high" },
    ];
    const phases = planTransitionPhases(collectTransitionSlice(scriptRecs, 9, 10), 2);
    expect(needsTransitionSequence(phases)).toBe(false);
  });

  it("respects executedRanges and afterMovieEv filtering", () => {
    const scriptRecs: BnrRec[] = [
      { ev: 1, wait: 60, conf: "high" },
      { ev: 3, wait: 60, conf: "high" },
      { ev: 4, wait: 60, conf: "high" },
      { ev: 5, wait: 60, conf: "high" },
    ];
    // Ranges are half-open [start, end). Movie at ev 2 drops ev 1;
    // executedRanges [[0, 4], [5, 10]] excludes ev 4 and keeps ev 3 & 5.
    const slice = collectTransitionSlice(scriptRecs, 0, 5, [[0, 4], [5, 10]], 2);
    expect(slice.map((e) => e.rec.ev)).toEqual([3, 5]);
  });

  it("resolves clearing backdrop fade duration for smooth CG overlay fade-out", () => {
    const scriptRecs: BnrRec[] = [
      { ev: 228, layer: "grp", stems: ["100100"], fadeMs: 1000, sprClear: true, conf: "high" },
      { ev: 229, layer: "bak", clear: true, fadeMs: 4000, sprClear: true, conf: "high" },
    ];
    expect(resolveOverlayClearFadeMs(scriptRecs, 229, undefined, 2)).toBe(4000);
    // Cutoff before bak clear returns 0.
    expect(resolveOverlayClearFadeMs(scriptRecs.slice(0, 1), 228, undefined, 2)).toBe(0);
    // bgReuse does not clear overlays.
    const reuseRecs: BnrRec[] = [
      { ev: 1, layer: "grp", stems: ["100100"], fadeMs: 1000, conf: "high" },
      { ev: 2, layer: "bak", bgReuse: true, fadeMs: 2000, conf: "high" },
    ];
    expect(resolveOverlayClearFadeMs(reuseRecs, 2, undefined, 2)).toBe(0);
    // Legacy v1 frame-based fade converts at 60 Hz.
    const v1Recs: BnrRec[] = [
      { ev: 1, layer: "grp", stems: ["100100"], fade: 60, conf: "high" },
      { ev: 2, layer: "bak", clear: true, fade: 240, conf: "high" },
    ];
    expect(resolveOverlayClearFadeMs(v1Recs, 2, undefined, 1)).toBe(4000);
  });

  it("splits 1002 ev 184 (school exterior 8s establishing shot -> classroom -> roll call)", () => {
    const recs: BnrRec[] = [
      { ev: 184, wait: 120, conf: "high" },
      { ev: 184, amb: { ch: 0, se: 9703, vol: 255, loop: false }, conf: "high" },
      { ev: 184, layer: "bak", stems: ["100600"], fadeMs: 2000, sprClear: true, conf: "high" },
      { ev: 184, wait: 480, conf: "high" },
      { ev: 184, ambStop: 0, ambStopFadeMs: 3000, conf: "high" },
      { ev: 184, amb: { ch: 1, se: 2900, vol: 255, loop: false }, conf: "high" },
      { ev: 184, layer: "bak", stems: ["100820"], fadeMs: 500, sprClear: true, conf: "high" },
      { ev: 184, wait: 120, conf: "high" },
      { ev: 184, bgm: { track: 3, fade: -2 }, conf: "high" },
      { ev: 184, wait: 120, conf: "high" },
      { ev: 184, amb: { ch: 2, se: 9763, vol: 128, loop: false }, conf: "high" },
      { ev: 184, wait: 60, conf: "high" },
      { ev: 184, spr: { id: 12, stem: "chi001103", pos: 1 }, conf: "high" },
    ];
    const phases = planTransitionPhases(collectTransitionSlice(recs, 182, 184), 2);
    expect(needsTransitionSequence(phases)).toBe(true);
    // School exterior (b100600) gets its own 2s fade + 8s hold before classroom (b100820).
    expect(phases.map((p) => p.waitMs)).toEqual([2000, 2000, 8000, 500, 2000, 2000, 1000, 0]);
  });
});

describe("one-shot channel active tracking for WaitSE (4,168)", () => {
  it("tracks active one-shot until ended, error, autoplay rejection, or reset", async () => {
    const audios: Record<string, unknown>[] = [];
    const makeAudio = (rejectPlay = false) => {
      const a: Record<string, unknown> = {
        dataset: {} as Record<string, string>,
        loop: false,
        volume: 1,
        src: "",
        onended: null as (() => void) | null,
        onerror: null as (() => void) | null,
        pause: vi.fn(),
        removeAttribute: vi.fn(),
        play: vi.fn(() => (rejectPlay ? Promise.reject(new Error("autoplay")) : Promise.resolve())),
      };
      audios.push(a);
      return a;
    };
    let nextReject = false;
    vi.stubGlobal("document", {
      createElement: vi.fn(() => makeAudio(nextReject)),
      getElementById: vi.fn(() => null),
    });
    try {
      resetAudioCursors();
      expect(isAmbChannelActive(2)).toBe(false);

      // Normal play stays active until ended fires.
      playChannelOneShot({ ch: 2, se: 9764, vol: 255, loop: false }, "assets/sfx/SE_9764.ogg");
      expect(isAmbChannelActive(2)).toBe(true);
      (audios[0]!.onended as () => void)();
      expect(isAmbChannelActive(2)).toBe(false);

      // Autoplay rejection clears active immediately so WaitSE can never hang.
      nextReject = true;
      playChannelOneShot({ ch: 0, se: 2912, vol: 255, loop: false }, "assets/sfx/SE_2912.wav");
      await Promise.resolve();
      await Promise.resolve();
      expect(isAmbChannelActive(0)).toBe(false);

      // Error event also clears active.
      nextReject = false;
      playChannelOneShot({ ch: 1, se: 2900, vol: 255, loop: false }, "assets/sfx/SE_2900.wav");
      expect(isAmbChannelActive(1)).toBe(true);
      (audios[2]!.onerror as () => void)();
      expect(isAmbChannelActive(1)).toBe(false);
    } finally {
      resetAudioCursors();
      vi.unstubAllGlobals();
    }
  });
});
