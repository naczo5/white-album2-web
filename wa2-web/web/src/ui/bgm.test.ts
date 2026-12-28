import { beforeAll, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { AudioGainRamp, audioCueCrossed, audioSequenceIsCurrent, bgmTrackVolume, effectsAfterMovie, logicFramesToAudioMs, nextAudioSequence, resolveAmbCue, resolveAmbientEvents, resolveAmbientTimeline, resolveAmbStop, resolveBgmCue, resolveBgmTimeline, imageFadeMs, installLutFilters, stageImageTransformCss, stageTransitionMs, resolveSeIds, resolveSeRec, resolveSpriteFrame, resolveSprites, resolveVoiceRef, renderSpanPartial, resolveStageImage, resolveStageImageEx, resolveStageOverlay, resolveStageOverlayEx, skipBlocked, skipSuppressesVoice, spriteLeftPct } from "./reader";
import * as assets from "../engine/assets";
import { playChannelOneShot, resetAudioCursors, setOneShotChannelGain } from "./reader";
import type { BnrRec } from "../engine/types";

describe("sprite timeline (bnr (4,154)/(4,155) shows + (4,156)/(4,157) hides)", () => {
  it("preserves decoded sprite alpha and orders layers, including legacy cues", () => {
    const rs: BnrRec[] = [
      { ev: 1, spr: { id: 1, stem: "a", pos: 1 }, sprStyle: { layer: 5, alpha: 96 }, conf: "high" },
      { ev: 2, spr: { id: 2, stem: "b", pos: 1 }, conf: "high" },
      { ev: 3, spr: { id: 3, stem: "c", pos: 1 }, sprStyle: { layer: 2, alpha: 255 }, conf: "high" },
    ];
    expect(resolveSprites(rs, 3).map(s => [s.id, s.style?.alpha])).toEqual([[2, undefined], [3, 255], [1, 96]]);
  });
  it("keeps show timing and only returns retirements at the live cue event", () => {
    const rs: BnrRec[] = [
      { ev: 1, spr: { id: 1, stem: "kaz001101", pos: 1 }, sprStyle: { layer: 0, alpha: 255 }, sprTransition: { effect: 0, durationMs: 250 }, conf: "high" },
      { ev: 3, sprHide: 1, sprHideTransition: { effect: 2, durationMs: 250 }, conf: "high" },
    ];
    expect(resolveSprites(rs, 1)[0]?.transition).toEqual({ effect: 0, durationMs: 250 });
    expect(resolveSpriteFrame(rs, 3).retiring).toEqual([
      { id: 1, stem: "kaz001101", pos: 1, style: { layer: 0, alpha: 255 }, transition: { effect: 2, durationMs: 250 } },
    ]);
    expect(resolveSpriteFrame(rs, 4).retiring).toEqual([]);
    // Legacy generated records retain their immediate-hide behavior.
    expect(resolveSpriteFrame([
      { ev: 1, spr: { id: 1, stem: "kaz001101" }, conf: "high" },
      { ev: 3, sprHide: 1, conf: "high" },
    ], 3)).toEqual({ sprites: [], retiring: [] });
  });
  it("uses the backdrop duration for sprite retirement in both BNR versions", () => {
    const show = { ev: 1, spr: { id: 1, stem: "kaz001101" }, conf: "high" } as const;
    const wipe = { ev: 2, layer: "bak", sprClear: true, conf: "high" } as const;
    const v1 = resolveSpriteFrame([show, { ...wipe, fade: 30 }], 2);
    const v2 = resolveSpriteFrame([show, { ...wipe, fadeMs: 500 }], 2, undefined, 2);
    expect(v1.retiring[0]?.transition.durationMs).toBe(500);
    expect(v2.retiring[0]?.transition.durationMs).toBe(500);
  });
  const recs: BnrRec[] = [
    { ev: 3, spr: { id: 1, stem: "kaz001101", pos: 1 }, conf: "high" },
    { ev: 7, spr: { id: 2, stem: "set001101", pos: 0 }, conf: "high" },
    { ev: 9, sprHide: 1, conf: "high" },
    { ev: 11, spr: { id: 1, stem: "kaz001104", pos: 2 }, conf: "hypothesis" },
    { ev: 12, spr: { id: 1, stem: "kaz001104", pos: 2 }, conf: "high" },
  ];
  it("latest show per character id at/before the event wins", () => {
    expect(resolveSprites(recs, 0)).toEqual([]);
    expect(resolveSprites(recs, 3)).toEqual([{ id: 1, stem: "kaz001101", pos: 1 }]);
    expect(resolveSprites(recs, 7)).toEqual([
      { id: 1, stem: "kaz001101", pos: 1 },
      { id: 2, stem: "set001101", pos: 0 },
    ]);
  });
  it("hide clears the character; hypothesis recs are ignored; draw order kept", () => {
    expect(resolveSprites(recs, 9)).toEqual([{ id: 2, stem: "set001101", pos: 0 }]);
    expect(resolveSprites(recs, 11)).toEqual([{ id: 2, stem: "set001101", pos: 0 }]);
    expect(resolveSprites(recs, 12)).toEqual([
      { id: 2, stem: "set001101", pos: 0 },
      { id: 1, stem: "kaz001104", pos: 2 },
    ]);
  });
  it("a show of the same char replaces pose+position in place", () => {
    const rs: BnrRec[] = [
      { ev: 1, spr: { id: 10, stem: "tak001102", pos: 0 }, conf: "high" },
      { ev: 2, spr: { id: 2, stem: "set001106", pos: 1 }, conf: "high" },
      { ev: 3, spr: { id: 10, stem: "tak001104", pos: 2 }, conf: "high" },
    ];
    expect(resolveSprites(rs, 3)).toEqual([
      { id: 10, stem: "tak001104", pos: 2 },
      { id: 2, stem: "set001106", pos: 1 },
    ]);
  });
  it("a backdrop show/clear wipes all sprites (sprClear), keeping same-ev re-shows", () => {
    const rs: BnrRec[] = [
      { ev: 1, spr: { id: 1, stem: "kaz001101", pos: 1 }, conf: "high" },
      { ev: 5, layer: "bak", stems: ["100700"], sprClear: true, conf: "high" },
      { ev: 6, spr: { id: 10, stem: "tak001106", pos: 1 }, conf: "high" },
    ];
    expect(resolveSprites(rs, 4)).toEqual([{ id: 1, stem: "kaz001101", pos: 1 }]);
    expect(resolveSprites(rs, 6)).toEqual([{ id: 10, stem: "tak001106", pos: 1 }]);
    // same-event re-show after the wipe survives (statement order)
    const rs2: BnrRec[] = [
      { ev: 1, spr: { id: 1, stem: "kaz001101", pos: 1 }, conf: "high" },
      { ev: 5, layer: "bak", stems: ["100700"], sprClear: true, conf: "high" },
      { ev: 5, spr: { id: 2, stem: "set001210", pos: 2 }, conf: "high" },
    ];
    expect(resolveSprites(rs2, 5)).toEqual([{ id: 2, stem: "set001210", pos: 2 }]);
  });
  it("bak cue with sprClear:false (op 147) keeps standing sprites", () => {
    const rs: BnrRec[] = [
      { ev: 1, spr: { id: 1, stem: "kaz001101", pos: 1 }, conf: "high" },
      { ev: 3, layer: "bak", stems: ["100400"], sprClear: false, conf: "high" },
    ];
    expect(resolveSprites(rs, 3)).toEqual([{ id: 1, stem: "kaz001101", pos: 1 }]);
  });
  it("an out-of-order (late-listed) sprClear is applied at its event, not list position", () => {
    // decode regression: tail statements were anchored to ev 0 at the END of
    // the rec list, wiping sprites at every event (1004 showed none). The
    // resolver stable-sorts by ev so list position can't reorder time.
    const rs: BnrRec[] = [
      { ev: 0, spr: { id: 10, stem: "tak001111", pos: 0 }, conf: "high" },
      { ev: 6, spr: { id: 2, stem: "set001113", pos: 2 }, conf: "high" },
      // buggy decode shape: tail statement anchored to ev 0, listed at the end
      { ev: 0, layer: "bak", stems: ["990000"], sprClear: true, conf: "high" },
      { ev: 0, fadeMs: 180, conf: "high" },
    ];
    expect(resolveSprites(rs, 6)).toEqual([{ id: 2, stem: "set001113", pos: 2 }]);
    expect(resolveSprites(rs, 540)).toEqual([{ id: 2, stem: "set001113", pos: 2 }]);
  });
});

describe("sprite screen positions (exe 0x4be0bc table)", () => {
  it("maps position indices to stage-% left coordinates", () => {
    expect(spriteLeftPct(null)).toBe(50);
    expect(spriteLeftPct(1)).toBe(50); // 0 offset = centre
    expect(spriteLeftPct(0)).toBeCloseTo((640 - 288) / 1280 * 100, 5);
    expect(spriteLeftPct(2)).toBeCloseTo((640 + 288) / 1280 * 100, 5);
    expect(spriteLeftPct(5)).toBeCloseTo((640 - 480) / 1280 * 100, 5);
    expect(spriteLeftPct(9)).toBeCloseTo((640 + 160) / 1280 * 100, 5);
    expect(spriteLeftPct(11)).toBe(50); // out of table -> centred
    expect(spriteLeftPct(-1)).toBe(50);
  });
});

const RESOLVE = (t: number) => `bgm/BGM_${String(t).padStart(3, "0")}_B.OGG`;

describe("BGM timeline (bnr (4,158) cues)", () => {
  it("plays the latest cue at/before the event", () => {
    const cues = [{ ev: 3, track: 7 }, { ev: 60, track: 1 }];
    expect(resolveBgmTimeline(cues, 0, RESOLVE)).toEqual({ kind: "sustain" });
    expect(resolveBgmTimeline(cues, 3, RESOLVE)).toEqual({
      kind: "play", url: "bgm/BGM_007_B.OGG",
    });
    expect(resolveBgmTimeline(cues, 100, RESOLVE)).toEqual({
      kind: "play", url: "bgm/BGM_001_B.OGG",
    });
  });

  it("stops silence; files without cues inherit (sustain)", () => {
    const cues = [{ ev: 3, track: 7 }, { ev: 60, stop: true }];
    expect(resolveBgmTimeline(cues, 59, RESOLVE).kind).toBe("play");
    expect(resolveBgmTimeline(cues, 60, RESOLVE)).toEqual({ kind: "stop" });
    expect(resolveBgmTimeline([], 10, RESOLVE)).toEqual({ kind: "sustain" });
  });

  it("missing tracks sustain instead of cutting to silence", () => {
    const cues = [{ ev: 3, track: 7 }, { ev: 60, track: 5, missing: true }];
    expect(resolveBgmTimeline(cues, 61, RESOLVE)).toEqual({
      kind: "play", url: "bgm/BGM_007_B.OGG",
    });
  });

  it("unresolvable files (assets not installed) sustain", () => {
    const cues = [{ ev: 3, track: 7 }];
    expect(resolveBgmTimeline(cues, 3, () => null)).toEqual({ kind: "sustain" });
  });

  it("a later stop beats an earlier play and vice versa", () => {
    const cues = [{ ev: 3, stop: true }, { ev: 60, track: 1 }];
    expect(resolveBgmTimeline(cues, 10, RESOLVE)).toEqual({ kind: "stop" });
    expect(resolveBgmTimeline(cues, 60, RESOLVE).kind).toBe("play");
  });

  it("returns the A->B loop pair for the player", () => {
    const cues = [{ ev: 3, track: 7 }];
    const resolved = resolveBgmCue(cues, 3, (t) => ({
      url: `bgm/BGM_${t}_A.OGG`, loopUrl: `bgm/BGM_${t}_B.OGG`,
    }));
    expect(resolved).toEqual({
      kind: "play", url: "bgm/BGM_7_A.OGG", loopUrl: "bgm/BGM_7_B.OGG",
    });
    // solo track: loop itself
    expect(resolveBgmCue(cues, 3, (t) => ({
      url: `bgm/BGM_${t}.OGG`, loopUrl: `bgm/BGM_${t}.OGG`,
    }))).toEqual({ kind: "play", url: "bgm/BGM_7.OGG", loopUrl: "bgm/BGM_7.OGG" });
    // missing/unresolvable still sustains
    expect(resolveBgmCue(cues, 3, () => null)).toEqual({ kind: "sustain" });
  });

  it("inherits saved ducking across scripts and distinguishes an explicit reset", () => {
    const saved = { track: 3, vol: 40 };
    expect(bgmTrackVolume(resolveBgmTimeline([], 0, RESOLVE), saved)).toBe(40);
    expect(bgmTrackVolume(resolveBgmTimeline([{ ev: 0, vol: 255 }], 0, RESOLVE), saved)).toBe(255);
    expect(bgmTrackVolume(resolveBgmTimeline([{ ev: 0, track: 3 }], 0, RESOLVE), saved)).toBe(255);
    expect(bgmTrackVolume({ kind: "sustain" }, { track: 3 })).toBe(255);
    expect(bgmTrackVolume({ kind: "stop" }, saved)).toBe(255);
  });

  it("applies (4,161) BGM volume ducking and resets on a new play or stop", () => {
    const cues = [
      { ev: 0, track: 3 },
      { ev: 51, vol: 40, fade: 60 },
      { ev: 61, vol: 255, fade: 120 },
      { ev: 81, track: 1 },
      { ev: 124, vol: 40, fade: 60 },
      { ev: 166, stop: true, fade: 180 },
      { ev: 168, track: 9, vol: 128 },
    ];
    expect(resolveBgmTimeline(cues, 10, RESOLVE)).toEqual({ kind: "play", url: "bgm/BGM_003_B.OGG" });
    expect(resolveBgmTimeline(cues, 55, RESOLVE)).toEqual({ kind: "play", url: "bgm/BGM_003_B.OGG", vol: 40 });
    expect(resolveBgmTimeline(cues, 65, RESOLVE)).toEqual({ kind: "play", url: "bgm/BGM_003_B.OGG" });
    expect(resolveBgmTimeline(cues, 124, RESOLVE)).toEqual({ kind: "play", url: "bgm/BGM_001_B.OGG", vol: 40 });
    expect(resolveBgmTimeline(cues, 166, RESOLVE)).toEqual({ kind: "stop" });
    expect(resolveBgmTimeline(cues, 168, RESOLVE)).toEqual({ kind: "play", url: "bgm/BGM_009_B.OGG", vol: 128 });
    // volume-only cue on inherited BGM (before any play in the script)
    expect(resolveBgmTimeline([{ ev: 5, vol: 40 }], 5, RESOLVE)).toEqual({ kind: "sustain", vol: 40 });
    expect(resolveBgmTimeline([], 5, RESOLVE)).toEqual({ kind: "sustain" });
    expect(resolveBgmTimeline([{ ev: 5, vol: 255 }], 5, RESOLVE)).toEqual({ kind: "sustain", vol: 255 });
    // volume-only cue after an explicit stop stays stopped
    expect(resolveBgmTimeline([{ ev: 1, track: 3 }, { ev: 5, stop: true }, { ev: 6, vol: 40 }], 6, RESOLVE)).toEqual({
      kind: "stop",
    });
  });

  it("projects positive native fade frames and leaves sentinels unresolved", () => {
    expect(logicFramesToAudioMs(60)).toBe(1000);
    expect(logicFramesToAudioMs(120)).toBe(2000);
    expect(logicFramesToAudioMs(0)).toBeUndefined();
    expect(logicFramesToAudioMs(-2)).toBeUndefined();
    const resolve = (track: number) => ({ url: `bgm/${track}.ogg` });
    expect(resolveBgmCue([
      { ev: 2, track: 7, fade: 120 },
      { ev: 3, vol: 40, fade: 60 },
    ], 2, resolve)).toMatchObject({ kind: "play", cueEv: 2, fadeMs: 2000 });
    expect(resolveBgmCue([{ ev: 1, track: 7, fade: -2 }], 1, resolve)).toEqual({
      kind: "play", url: "bgm/7.ogg", cueEv: 1, outgoingFadeMs: 250,
    });
    expect(resolveBgmCue([
      { ev: 2, track: 7, fade: 120 },
      { ev: 3, vol: 40, fade: 60 },
    ], 3, resolve)).toMatchObject({ kind: "play", cueEv: 3, fadeMs: 1000, vol: 40 });
    expect(resolveBgmCue([{ ev: 4, stop: true, fade: 180 }], 4, resolve))
      .toMatchObject({ kind: "stop", cueEv: 4, fadeMs: 3000 });
    expect(resolveBgmCue([{ ev: 5, stop: true, fade: -2 }], 5, resolve))
      .toEqual({ kind: "stop" });
  });

  it("cancels stale ramps on replacement or seek", () => {
    const ramp = new AudioGainRamp();
    const first = ramp.start(0, 1, 1000, 0);
    expect(ramp.sample(500, first)).toEqual({ gain: 0.5, done: false });
    const replacement = ramp.start(0.5, 0.2, 600, 500);
    expect(ramp.sample(750, first)).toBeNull();
    expect(ramp.sample(800, replacement)).toEqual({ gain: 0.35, done: false });
    ramp.cancel(0.35); // seeking reconstructs settled audio state
    expect(ramp.sample(1100, replacement)).toBeNull();
    const afterSeek = ramp.start(0.35, 0, 1000, 1100);
    expect(ramp.sample(1600, afterSeek)).toEqual({ gain: 0.175, done: false });
  });

  it("applies a channel volume fade after a packed one-shot finishes loading", async () => {
    let resolveUrl!: (url: string) => void;
    const pending = new Promise<string>(resolve => { resolveUrl = resolve; });
    const resolveMock = vi.spyOn(assets, "resolveAudioUrl").mockReturnValue(pending);
    const audio = {
      dataset: {} as DOMStringMap, volume: 0, pause: vi.fn(),
      play: vi.fn().mockResolvedValue(undefined), removeAttribute: vi.fn(),
    };
    const createElement = vi.fn().mockReturnValue(audio);
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("document", { createElement, getElementById: () => null });
    vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => frames.push(frame));
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      playChannelOneShot({ se: 9775, ch: 2, vol: 30, loop: false }, "se.vpk#0-64:ogg");
      expect(resolveMock).toHaveBeenCalledWith("se.vpk#0-64:ogg");
      expect(setOneShotChannelGain(2, 120, 1000)).toBe(true);
      expect(createElement).not.toHaveBeenCalled();

      resolveUrl("blob:packed-effect");
      await pending;
      expect(audio.play).toHaveBeenCalledOnce();
      expect(Number(audio.dataset.vol)).toBeCloseTo(30 / 255);
      frames.shift()!(500);
      expect(Number(audio.dataset.vol)).toBeCloseTo(75 / 255);
      frames.shift()!(1000);
      expect(Number(audio.dataset.vol)).toBeCloseTo(120 / 255);
    } finally {
      resetAudioCursors();
      clock.mockRestore();
      resolveMock.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("only starts a BGM transition when playback crosses its cue, not on seek/load", () => {
    expect(audioCueCrossed(null, { script: "1002", ev: 5 }, 5)).toBe(false);
    expect(audioCueCrossed({ script: "1002", ev: 4 }, { script: "1002", ev: 5 }, 5)).toBe(true);
    expect(audioCueCrossed({ script: "1002", ev: 8 }, { script: "1002", ev: 5 }, 5)).toBe(false);
    expect(audioCueCrossed({ script: "1002", ev: 8 }, { script: "2001", ev: 0 }, 0)).toBe(true);
  });

  it("ignores an async audio result after channel replacement or stop", async () => {
    const sequences = new Map<number, number>();
    let resolveOld!: (value: string) => void;
    const pending = new Promise<string>((resolve) => { resolveOld = resolve; });
    let started: string | null = null;
    const oldSeq = nextAudioSequence(sequences, 2);
    const oldStart = pending.then((url) => {
      if (audioSequenceIsCurrent(sequences, 2, oldSeq)) started = url;
    });
    const replacementSeq = nextAudioSequence(sequences, 2);
    expect(audioSequenceIsCurrent(sequences, 2, oldSeq)).toBe(false);
    expect(audioSequenceIsCurrent(sequences, 2, replacementSeq)).toBe(true);
    nextAudioSequence(sequences, 2); // stop invalidates the replacement too
    resolveOld("stale.ogg");
    await oldStart;
    expect(started).toBeNull();
  });
});

describe("ambient channel resolvers (4,165 cue / 4,166 stop)", () => {
  const RECS = [
    { ev: 5, amb: { se: 3019, ch: 0, vol: 128, loop: true }, conf: "high" },
    { ev: 9, ambStop: 0, conf: "high" },
    { ev: 12, amb: { se: 7, ch: 2, vol: 60, loop: false }, conf: "hypothesis" },
  ];

  it("fires only high-confidence cues at the exact event", () => {
    expect(resolveAmbCue(RECS, 5)).toEqual({ se: 3019, ch: 0, vol: 128, loop: true });
    expect(resolveAmbCue(RECS, 12)).toBeNull(); // hypothesis: ignored
    expect(resolveAmbCue(RECS, 6)).toBeNull();
  });

  it("resolves channel stops", () => {
    expect(resolveAmbStop(RECS, 9)).toBe(0);
    expect(resolveAmbStop(RECS, 5)).toBeNull();
  });

  it("timeline keeps only looping channels and clears a channel on a one-shot", () => {
    const recs = [
      { ev: 3, amb: { se: 1, ch: 0, vol: 100, loop: true }, conf: "high" },
      { ev: 5, amb: { se: 2, ch: 1, vol: 50, loop: false }, conf: "high" },
      { ev: 5, amb: { se: 3, ch: 2, vol: 60, loop: true }, conf: "high" },
      { ev: 6, amb: { se: 4, ch: 0, vol: 40, loop: true }, conf: "high" },
      { ev: 7, amb: { se: 5, ch: 0, vol: 80, loop: false }, conf: "high" },
      { ev: 8, ambStop: 0, conf: "high" },
      { ev: 9, amb: { se: 6, ch: 3, vol: 80, loop: true }, conf: "hypothesis" },
    ];
    const at5 = resolveAmbientTimeline(recs, 5);
    expect(at5.get(0)).toEqual({ kind: "play", cue: { se: 1, ch: 0, vol: 100, loop: true } });
    // A one-shot is fired once by resolveAmbientEvents, never held as state.
    expect(at5.has(1)).toBe(false);
    expect(at5.get(2)).toEqual({ kind: "play", cue: { se: 3, ch: 2, vol: 60, loop: true } });
    // A later loop replaces the earlier one on the same channel.
    expect(resolveAmbientTimeline(recs, 6).get(0)).toEqual({
      kind: "play", cue: { se: 4, ch: 0, vol: 40, loop: true },
    });
    // A one-shot claims the channel and frees it (engine 0x40f400 +
    // channel updater 0x40f8f0 -> 0x40fa54).
    expect(resolveAmbientTimeline(recs, 7).has(0)).toBe(false);
    expect(resolveAmbientTimeline(recs, 8).has(0)).toBe(false);
    expect(resolveAmbientTimeline(recs, 8).get(2)?.kind).toBe("play");
    expect(resolveAmbientTimeline(recs, 100).has(3)).toBe(false); // hypothesis
    // stepping over the background-change events still yields their cues
    expect(resolveAmbientTimeline(recs, 100).size).toBe(1);
  });

  it("prepares silently and starts the prepared sound, including after a seek", () => {
    const recs = [
      { ev: 1, amb: { ch: 2, se: 1, vol: 255, loop: true }, conf: "high" },
      { ev: 2, ambPrepare: { ch: 2, se: 17, vol: 12, loop: true }, conf: "high" },
      { ev: 4, ambStart: { ch: 2, vol: 150, loop: true, fadeMs: 1000 }, conf: "high" },
    ];
    expect(resolveAmbientTimeline(recs, 2).has(2)).toBe(false);
    expect(resolveAmbientEvents(recs, 1, 2)).toEqual([{ kind: "stop", ch: 2 }]);
    expect(resolveAmbientEvents(recs, 3, 4)).toEqual([
      { kind: "play", cue: { ch: 2, se: 17, vol: 150, loop: true, fadeMs: 1000 } },
    ]);
    expect(resolveAmbientTimeline(recs, 5).get(2)?.cue.se).toBe(17);
    expect(resolveAmbientEvents(recs, 3, 4, [[3, 4]])).toEqual([]);
    expect(resolveAmbientEvents([{ ...recs[2], ambStart: { ch: 2, vol: 1, loop: false } }], 3, 4)).toEqual([]);
  });

  it("starts prepared one-shots once and cancels replaced preparations", () => {
    const prep = { ev: 1, ambPrepare: { ch: 1, se: 42, vol: 9, loop: false }, conf: "high" };
    const start = { ev: 3, ambStart: { ch: 1, vol: 80, loop: false }, conf: "high" };
    expect(resolveAmbientEvents([prep, start], 2, 3)).toEqual([
      { kind: "play", cue: { ch: 1, se: 42, vol: 80, loop: false } },
    ]);
    expect(resolveAmbientEvents([prep, start], 3, 4)).toEqual([]);
    expect(resolveAmbientEvents([prep, start], 1, 2)).toEqual([]);
    expect(resolveAmbientTimeline([prep, start], 3).has(1)).toBe(false);
    expect(resolveAmbientEvents([prep, { ev: 2, ambStop: 1, conf: "high" }, start], 2, 3)).toEqual([]);
    expect(resolveAmbientEvents([prep, { ev: 2, amb: { ch: 1, se: 3, vol: 5, loop: false }, conf: "high" }, start], 2, 3)).toEqual([]);
  });

  it("emits volume changes in channel order for active one-shots", () => {
    const recs = [
      { ev: 1, amb: { ch: 2, se: 17, vol: 255, loop: false }, conf: "high" },
      { ev: 2, ambVol: { ch: 2, vol: 64 }, conf: "high" },
      { ev: 3, ambVol: { ch: 2, vol: 9 }, conf: "hypothesis" },
    ];
    expect(resolveAmbientEvents(recs, 0, 3)).toEqual([
      { kind: "play", cue: recs[0].amb },
      { kind: "volume", ch: 2, vol: 64 },
    ]);
  });

  it("applies (4,167) ambVol updates to active looping channels without dropping them", () => {
    const recs = [
      { ev: 170, amb: { se: 9700, ch: 2, vol: 0, loop: true }, conf: "high" },
      { ev: 181, ambVol: { ch: 2, vol: 150 }, conf: "high" },
      { ev: 181, ambVol: { ch: 5, vol: 120 }, conf: "high" },
      { ev: 182, ambStop: 2, conf: "high" },
    ];
    expect(resolveAmbientTimeline(recs, 170).get(2)).toEqual({
      kind: "play", cue: { se: 9700, ch: 2, vol: 0, loop: true },
    });
    const at181 = resolveAmbientTimeline(recs, 181);
    expect(at181.get(2)).toEqual({
      kind: "play", cue: { se: 9700, ch: 2, vol: 150, loop: true },
    });
    expect(at181.has(5)).toBe(false);
    expect(resolveAmbientTimeline(recs, 182).has(2)).toBe(false);
  });

  it("keeps positive channel stop/volume durations and settles reconstructed timelines", () => {
    const recs = [
      { ev: 1, amb: { se: 3, ch: 2, vol: 255, loop: true, fadeMs: 500 }, conf: "high" },
      { ev: 2, ambVol: { ch: 2, vol: 150, fadeMs: 1000 }, conf: "high" },
      { ev: 3, ambStop: 2, ambStopFadeMs: 2000, conf: "high" },
    ];
    expect(resolveAmbientEvents(recs, 1, 2)).toEqual([
      { kind: "volume", ch: 2, vol: 150, fadeMs: 1000 },
    ]);
    expect(resolveAmbientTimeline(recs, 2).get(2)).toEqual({
      kind: "play", cue: { se: 3, ch: 2, vol: 150, loop: true },
    });
    expect(resolveAmbientEvents(recs, 2, 3)).toEqual([
      { kind: "stop", ch: 2, fadeMs: 2000 },
    ]);
  });

  it("fires only the one-shots crossed by a step, in order, high confidence only", () => {
    const recs = [
      { ev: 3, amb: { se: 1, ch: 0, vol: 100, loop: true }, conf: "high" },
      { ev: 5, amb: { se: 2, ch: 1, vol: 50, loop: false }, conf: "high" },
      { ev: 6, amb: { se: 3, ch: 1, vol: 60, loop: false }, conf: "high" },
      { ev: 6, amb: { se: 4, ch: 2, vol: 70, loop: false }, conf: "high" },
      { ev: 7, amb: { se: 5, ch: 3, vol: 80, loop: false }, conf: "hypothesis" },
      { ev: 8, amb: { se: 6, ch: 0, vol: 90, loop: false }, conf: "high" },
    ];
    const oneShots = (from: number, to: number) =>
      resolveAmbientEvents(recs, from, to)
        .flatMap((e) => e.kind === "play" && !e.cue.loop ? [e.cue.se] : []);
    expect(oneShots(4, 6)).toEqual([2, 3, 4]);
    expect(oneShots(5, 8)).toEqual([3, 4, 6]);
    // Re-rendering at one event (from == to) fires nothing.
    expect(oneShots(6, 6)).toEqual([]);
    // A segment boundary excludes the cue that belongs to the previous step.
    expect(oneShots(6, 7)).toEqual([]); // only hypothesis at 7
  });

  it("keeps play/stop order within one event (engine statement order)", () => {
    const recs = [
      { ev: 5, amb: { se: 1, ch: 0, vol: 100, loop: true }, conf: "high" },
      { ev: 6, amb: { se: 2, ch: 0, vol: 80, loop: false }, conf: "high" },
      { ev: 6, ambStop: 0, conf: "high" },
      { ev: 6, amb: { se: 3, ch: 0, vol: 90, loop: false }, conf: "high" },
    ];
    expect(resolveAmbientEvents(recs, 5, 6).map((e) => e.kind)).toEqual([
      "play", "stop", "play",
    ]);
    expect(resolveAmbientEvents(recs, 5, 6)[2]).toMatchObject({
      kind: "play", cue: { se: 3 },
    });
  });
});

/** The reported regression (closing chapter, 2003): the last one-shot
 * SE 8258 in the scene used to be kept as live channel state, so every line
 * after it restarted the bell. Event numbers differ between JP-spine and
 * special-pak builds, so locate the cue instead of pinning an ev. */
const BYOA_DATA = process.env.WA2_DATA_DIR;
const BYOA_BNR = BYOA_DATA ? `${BYOA_DATA.replace(/\/+$/, "")}/bnr.json` : "";
const HAS_BNR = !!BYOA_BNR && fs.existsSync(BYOA_BNR);

describe.skipIf(!HAS_BNR)("2003 ambience regression (BYOA bnr.json)", () => {
  it("does not resurrect the last SE 8258 one-shot later in the scene", () => {
    const bnr = JSON.parse(fs.readFileSync(BYOA_BNR, "utf8")) as {
      recs: Record<string, { ev: number; amb?: { se: number; ch: number; vol: number; loop: boolean }; ambStop?: number; conf: string }[]>;
    };
    const recs = bnr.recs["2003"];
    expect(recs).toBeTruthy();
    const last = recs.filter((r) => r.amb?.se === 8258 && !r.amb.loop).pop();
    expect(last).toBeTruthy();
    const ev = last!.ev;
    const fired = resolveAmbientEvents(recs, ev - 1, ev)
      .some((e) => e.kind === "play" && e.cue.se === 8258);
    expect(fired).toBe(true);
    // The very next render must not fire it again, and the loop timeline
    // must not retain it as channel state.
    const replayed = resolveAmbientEvents(recs, ev, ev + 1)
      .some((e) => e.kind === "play" && e.cue.se === 8258);
    expect(replayed).toBe(false);
    const timeline = resolveAmbientTimeline(recs, ev + 1);
    expect([...timeline.values()].some((v) =>
      v.kind === "play" && v.cue.se === 8258)).toBe(false);
  });

  it("merges MAO split H-scene CG records onto the base script", () => {
    const bnr = JSON.parse(fs.readFileSync(BYOA_BNR, "utf8")) as {
      recs: Record<string, { ev: number; layer?: string; stems?: string[] }[]>;
    };
    const recs = bnr.recs["2504"];
    expect(recs).toBeTruthy();
    const grp = recs.filter((r) => r.layer === "grp");
    expect(grp.some((r) => r.stems?.includes("204900"))).toBe(true);
    expect(grp.some((r) => r.stems?.includes("205000"))).toBe(true);
    expect(grp.some((r) => r.stems?.includes("205001"))).toBe(true);
  });
});

describe("read-only skip gate", () => {
  it("stops at a line that was unread before this render", () => {
    expect(skipBlocked(true, true, false)).toBe(true);
    expect(skipBlocked(true, true, true)).toBe(false);
    expect(skipBlocked(false, true, false)).toBe(false); // not skipping
    expect(skipBlocked(true, false, false)).toBe(false); // skip-all setting
    expect(skipSuppressesVoice(false, false, false)).toBe(false); // ordinary playback
    expect(skipSuppressesVoice(true, true, false)).toBe(false); // unread line halts read-skip
    expect(skipSuppressesVoice(true, true, true)).toBe(true); // advancing read line
    expect(skipSuppressesVoice(true, false, false)).toBe(true); // skip all
  });
});

describe("voice resolver (archive-key/NNN map + tok fallback)", () => {
  it("prefers the map; null map entry means unvoiced", () => {
    expect(resolveVoiceRef(12, 99)).toBe(12);
    expect(resolveVoiceRef(null, 99)).toBeNull();
  });

  it("passes exact archive keys through (voicemap v2)", () => {
    expect(resolveVoiceRef("1008_0199", 199)).toBe("1008_0199");
    expect(resolveVoiceRef("ic/1002_0000", undefined)).toBe("ic/1002_0000");
  });

  it("falls back to comma-tok only with no map", () => {
    expect(resolveVoiceRef(undefined, 99)).toBe(99);
    expect(resolveVoiceRef(undefined, undefined)).toBeNull();
  });
});

describe("typewriter partial rendering (escape-before-break)", () => {
  it("converts engine breaks without leaking literal tags", () => {
    expect(renderSpanPartial({ text: "a\\nb" }, 10)).toBe("<span>a<br>b</span>");
    expect(renderSpanPartial({ text: "a\\kb" }, 10)).toBe("<span>a<br><br>b</span>");
  });

  it("escapes HTML in the source text", () => {
    const html = renderSpanPartial({ text: "<F16 hi>" }, 10);
    expect(html).not.toContain("<F16");
  });

  it("reveals prefixes without breaking entities", () => {
    const full = renderSpanPartial({ text: "ab&cd" }, 99);
    const part = renderSpanPartial({ text: "ab&cd" }, 3);
    expect(full).toBe("<span>ab&amp;cd</span>");
    expect(part).toBe("<span>ab&amp;</span>");
  });
});

describe("merged stage timeline (txt images + bnr backdrops)", () => {
  const MANIFEST = {
    version: 1,
    images: {
      "ic/b100400.tga": "ic/bg/b100400.png",
      "b200101.tga": "bg/b200101.png",
      "g.tga": "cg/g.png",
      "v200200.tga": "cg/v200200.png",
    },
    bgm: {},
    sfx: {},
    voice: {},
    movies: {},
  };
  const origFetch = globalThis.fetch;
  beforeAll(async () => {
    globalThis.fetch = (async () => ({
      ok: true, json: async () => MANIFEST,
    })) as unknown as typeof fetch;
    await assets.loadManifest("assets/manifest.json");
    globalThis.fetch = origFetch;
  });

  const txtEv = (e: { t: string; file?: string; layer?: string }, i: number) => ({
    e: e as { t: "image"; file: string; layer: "bak" | "grp" | null },
    i,
  });

  it("bnr classroom shows long before the first txt image (1002 early game)", () => {
    const txt = [txtEv({ t: "image", file: "g.tga", layer: "grp" }, 432)];
    const bnr = [{ ev: 6, layer: "bak" as const, stems: ["100400"], fade: 30, conf: "high" as const }];
    expect(resolveStageImage(txt, bnr, 34, "intro")).toBe("assets/ic/bg/b100400.png");
  });

  it("later txt backdrops win; clear is a barrier", () => {
    const txt = [txtEv({ t: "image", file: "b200101.tga", layer: "bak" }, 500)];
    const bnr = [{ ev: 6, layer: "bak" as const, stems: ["100400"], conf: "high" as const }];
    expect(resolveStageImage(txt, bnr, 600, "closing")).toBe("assets/bg/b200101.png");
    const cleared = [{ ev: 550, layer: "bak" as const, clear: true, conf: "high" as const }];
    expect(resolveStageImage(txt, cleared, 600, "closing")).toBeNull();
  });

  it("same-event bak cues apply in statement order: last wins (1002 ev0)", () => {
    // Real 1002 start: evening rooftop 100101 (tod=1) can precede daytime
    // 100400 in raw decode order; statement order still picks the last cue.
    const bnr = [
      { ev: 0, layer: "bak" as const, stems: ["100100"], fade: 60, conf: "high" as const },
      { ev: 0, layer: "bak" as const, stems: ["100400"], fade: 60, conf: "high" as const },
    ];
    expect(resolveStageImage([], bnr, 8, "intro")).toBe("assets/ic/bg/b100400.png");
  });

  it("keeps extended transforms on the selected resolvable v2 image cue", () => {
    const first = { x: -80, y: 10, scaleX: 1.25, scaleY: 1.5, angle: 12.5 };
    const laterMissing = { x: 120, y: -30, scaleX: 2, scaleY: 2, angle: 0 };
    const bnr: BnrRec[] = [
      { ev: 1, layer: "bak", stems: ["100400"], fadeMs: 500, bgTransform: first, conf: "high" },
      { ev: 2, layer: "bak", stems: ["999999"], fadeMs: 900, bgTransform: laterMissing, conf: "high" },
    ];
    expect(resolveStageImageEx([], bnr, 2, "intro", undefined, 2)).toEqual({
      url: "assets/ic/bg/b100400.png", cleared: false, cueEv: 1,
      cueRecordIndex: 0, fadeMs: 500, bgTransform: first,
    });

    const overlay: BnrRec[] = [
      { ev: 3, layer: "grp", stems: ["200200"], bgTransform: first, conf: "high" },
    ];
    expect(resolveStageOverlayEx([], overlay, 3, "intro", undefined, 2)).toEqual({
      url: "assets/cg/v200200.png", cueEv: 3, cueRecordIndex: 0,
      fadeMs: undefined, bgTransform: first,
    });
  });

  it("gates camera values on v2 and leaves legacy and hypothesis cues unchanged", () => {
    const transform = { x: 0, y: 0, scaleX: 1.5, scaleY: 1.5, angle: 0 };
    const cue: BnrRec = {
      ev: 1, layer: "bak", stems: ["100400"], fade: 30,
      bgTransform: transform, conf: "high",
    };
    expect(resolveStageImageEx([], [cue], 1, "intro", undefined, 1)).toEqual({
      url: "assets/ic/bg/b100400.png", cleared: false, cueEv: 1,
      cueRecordIndex: 0, fadeMs: 500,
    });
    expect(resolveStageImageEx([], [{ ...cue, conf: "hypothesis" }], 1, "intro", undefined, 2)).toEqual({
      url: null, cleared: false, missingFile: undefined,
    });
  });

  it("maps native source pan, scale, and angle into CSS and rejects retain sentinels", () => {
    expect(stageImageTransformCss({
      x: 160, y: -72, scaleX: 1.5, scaleY: 2, angle: 90,
    })).toBe("scale(1.5, 2) rotate(-90deg) translate(-12.5%, 10%)");
    expect(stageImageTransformCss({
      x: 10000, y: 0, scaleX: 1, scaleY: 1, angle: 0,
    })).toBe("");
    expect(stageImageTransformCss({
      x: 0, y: 0, scaleX: Number.NaN, scaleY: 1, angle: 0,
    })).toBe("");
  });

  it("crops a wide CG from the left edge to the right while legacy stills stay centered", () => {
    const pose = { x: 0, y: 0, scaleX: 1, scaleY: 1, angle: 0 };
    const half = 349.5 / 1979 * 100;
    expect(stageImageTransformCss(undefined, 1979, 720)).toBe("");
    expect(stageImageTransformCss(pose, 1979, 720)).toContain(`translate(${half}%, 0%)`);
    expect(stageImageTransformCss({ ...pose, x: 699 }, 1979, 720)).toContain(`translate(-${half}%, 0%)`);
  });

  it("bak stems never fall through to v* CGs (op 146 = B%04d%1d%1d.tga)", () => {
    // Only the CG v100100 exists; the bak cue must NOT show it. The
    // previous backdrop (older cue) stays, matching the engine's failed
    // image load.
    const bnr = [
      { ev: 0, layer: "bak" as const, stems: ["100400"], conf: "high" as const },
      { ev: 5, layer: "bak" as const, stems: ["100100"], conf: "high" as const },
    ];
    expect(resolveStageImage([], bnr, 8, "intro")).toBe("assets/ic/bg/b100400.png");
  });

  it("grp stems never fall through to b* backdrops (op 148 = v%06d.tga)", () => {
    const bnr = [{ ev: 460, layer: "grp" as const, stems: ["200101"], conf: "high" as const }];
    const txt = [txtEv({ t: "image", file: "g.tga", layer: "grp" }, 432)];
    // b200101 exists but a grp cue must not load it: older overlay wins.
    expect(resolveStageOverlay(txt, bnr, 470, "intro")).toBe("assets/cg/g.png");
  });

  it("txt grp images are overlays, never stage backdrops", () => {
    // The txt image driver routes `grp` to the overlay layer. Treating it
    // as a backdrop made a CG become the floor after the overlay cleared.
    const txt = [txtEv({ t: "image", file: "g.tga", layer: "grp" }, 10)];
    expect(resolveStageImage(txt, null, 20, "closing")).toBeNull();
    expect(resolveStageOverlay(txt, null, 20, "closing")).toBe("assets/cg/g.png");
  });

  it("bgReuse (X=-2) keeps the current backdrop and overlay intact", () => {
    const bnr = [
      { ev: 6, layer: "bak" as const, stems: ["100400"], fade: 30, conf: "high" as const },
      { ev: 10, layer: "bak" as const, bgReuse: true, fadeMs: 30, sprClear: false, conf: "high" as const },
    ];
    expect(resolveStageImage([], bnr, 12, "intro")).toBe("assets/ic/bg/b100400.png");
    const txt = [txtEv({ t: "image", file: "g.tga", layer: "grp" }, 8)];
    expect(resolveStageOverlay(txt, bnr, 12, "intro")).toBe("assets/cg/g.png");
  });

  it("overlays show grp art and reset on backdrops", () => {
    const txt = [
      txtEv({ t: "image", file: "g.tga", layer: "grp" }, 432),
      txtEv({ t: "image", file: "b200101.tga", layer: "bak" }, 500),
    ];
    expect(resolveStageOverlay(txt, null, 450, "intro")).toBe("assets/cg/g.png");
    expect(resolveStageOverlay(txt, null, 550, "intro")).toBeNull();
    const bnr = [{ ev: 460, layer: "grp" as const, stems: ["v100100"], conf: "high" as const }];
    // v100100 not installed here: falls through to the older overlay
    expect(resolveStageOverlay(txt, bnr, 470, "intro")).toBe("assets/cg/g.png");
  });
});

describe("SE trigger gate (bnr confidence)", () => {
  it("fires only high-confidence records", () => {
    const recs = [
      { ev: 5, se: [447], conf: "hypothesis" },
      { ev: 6, se: [448], conf: "high" },
    ];
    expect(resolveSeRec(recs, 5)).toBeNull();
    expect(resolveSeRec(recs, 6)).toBe(448);
    expect(resolveSeRec(recs, 7)).toBeNull();
  });

  it("range resolver fires every cue crossed by a step, in order", () => {
    const recs = [
      { ev: 4, se: [1], conf: "high" },
      { ev: 6, se: [2, 3], conf: "high" },
      { ev: 8, se: [9], conf: "hypothesis" },
    ];
    expect(resolveSeIds(recs, 3, 6)).toEqual([1, 2, 3]);
    expect(resolveSeIds(recs, 3, 5)).toEqual([1]);
    expect(resolveSeIds(recs, 6, 6)).toEqual([]); // re-render: nothing replayed
    expect(resolveSeIds(recs, 7, 9)).toEqual([]); // hypothesis ignored
  });
});

describe("image timing compatibility", () => {
  it("converts version 1 frames and reads version 2 milliseconds", () => {
    expect(imageFadeMs({ fade: 30 }, 1)).toBe(500);
    expect(imageFadeMs({ fadeMs: 60 }, 1)).toBe(1000);
    expect(imageFadeMs({ fadeMs: 500 }, 2)).toBe(500);
    expect(imageFadeMs({ fadeMs: 0 }, 2)).toBe(0);
    expect(stageTransitionMs(500, true)).toBe(0);
    expect(stageTransitionMs(500, false)).toBe(500);
  });
});

describe("CFG executedRanges branch filtering", () => {
  const MANIFEST = {
    version: 1,
    images: {
      "ic/b100400.tga": "ic/bg/b100400.png",
      "b200101.tga": "bg/b200101.png",
      "g.tga": "cg/g.png",
      "v123457.tga": "cg/v123457.png",
    },
    bgm: {},
    sfx: {},
    voice: {},
    movies: {},
  };
  const origFetch = globalThis.fetch;
  beforeAll(async () => {
    globalThis.fetch = (async () => ({
      ok: true, json: async () => MANIFEST,
    })) as unknown as typeof fetch;
    await assets.loadManifest("assets/manifest.json");
    globalThis.fetch = origFetch;
  });

  it("excludes skipped-branch stage backdrops, overlays, and fades", () => {
    const ranges: [number, number][] = [[0, 10], [30, 50]];
    const txt = [
      { e: { t: "image" as const, file: "b200101.tga", layer: "bak" as const }, i: 15 },
      { e: { t: "image" as const, file: "g.tga", layer: "grp" as const }, i: 20 },
    ];
    const bnr: BnrRec[] = [
      { ev: 5, layer: "bak", stems: ["100400"], fadeMs: 400, conf: "high" },
      { ev: 20, layer: "bak", clear: true, fadeMs: 900, conf: "high" },
    ];
    // Event 15/20 were never executed, so b100400 and fade 400 stay active at event 40
    expect(resolveStageImage(txt, bnr, 40, "intro", ranges)).toBe("assets/ic/bg/b100400.png");
    expect(resolveStageOverlay(txt, bnr, 40, "closing", ranges)).toBeNull();
    expect(resolveStageImageEx(txt, bnr, 40, "intro", ranges, 2).fadeMs).toBe(400);
  });

  it("keeps the active overlay timing when a newer overlay asset is missing", () => {
    const recs: BnrRec[] = [
      { ev: 1, layer: "grp", stems: ["123457"], fadeMs: 400, conf: "high" },
      { ev: 2, layer: "grp", stems: ["999999"], fadeMs: 1200, conf: "high" },
    ];
    expect(resolveStageOverlayEx([], recs, 2, "closing", undefined, 2)).toEqual({
      url: "assets/cg/v123457.png",
      cueEv: 1,
      cueRecordIndex: 0,
      fadeMs: 400,
    });
  });

  it("excludes skipped-branch BGM, SE, ambient, and standing sprite cues", () => {
    const ranges: [number, number][] = [[0, 10], [30, 50]];
    const bgmCues = [
      { ev: 4, track: 10 },
      { ev: 20, stop: true },
      { ev: 35, track: 22 },
    ];
    expect(resolveBgmCue(bgmCues, 31, (t) => ({ url: `bgm/${t}.ogg` }), ranges)).toEqual({
      kind: "play",
      url: "bgm/10.ogg",
    });
    expect(resolveBgmTimeline(bgmCues, 31, (t) => `bgm/${t}.ogg`, ranges)).toEqual({
      kind: "play",
      url: "bgm/10.ogg",
    });
    expect(resolveBgmTimeline(bgmCues, 35, (t) => `bgm/${t}.ogg`, ranges)).toEqual({
      kind: "play",
      url: "bgm/22.ogg",
    });

    const bnr: BnrRec[] = [
      { ev: 4, se: [100], amb: { se: 50, ch: 0, vol: 128, loop: true }, spr: { id: 1, stem: "kaz001101", pos: 1 }, conf: "high" },
      { ev: 20, se: [999], ambStop: 0, sprHide: 1, conf: "high" },
      { ev: 32, se: [200], spr: { id: 2, stem: "set001101", pos: 0 }, conf: "high" },
    ];
    expect(resolveSeIds(bnr, 3, 40, ranges)).toEqual([100, 200]);
    expect(resolveAmbientTimeline(bnr, 40, ranges).get(0)).toEqual({
      kind: "play",
      cue: { se: 50, ch: 0, vol: 128, loop: true },
    });
    expect(resolveSprites(bnr, 40, ranges)).toEqual([
      { id: 1, stem: "kaz001101", pos: 1 },
      { id: 2, stem: "set001101", pos: 0 },
    ]);
  });
});



it("uses timing from the selected resolvable image and ignores standalone and grp cues", () => {
  const recs: BnrRec[] = [
    { ev: 1, layer: "bak", stems: ["100400"], fade: 30, conf: "high" },
    { ev: 2, layer: "bak", stems: ["999999"], fade: 90, conf: "high" },
    { ev: 3, fadeMs: 1000, conf: "high" },
    { ev: 4, layer: "grp", stems: ["123456"], fade: 180, conf: "high" },
  ];
  expect(resolveStageImageEx([], recs, 4, "intro").fadeMs).toBe(500);
  expect(resolveStageImageEx([], [...recs, { ev: 5, layer: "bak", clear: true, fadeMs: 0, conf: "high" }], 5, "intro")).toEqual({ url: null, cleared: true, fadeMs: 0 });
  expect(resolveStageOverlayEx([], recs, 4, "intro")).toBeNull();
});


it("installs LUT component transfer in sRGB", () => {
  const nodes: { tag: string; attrs: Record<string, string>; style: Record<string, string>; children: unknown[]; setAttribute: (k: string, v: string) => void; appendChild: (child: unknown) => void }[] = [];
  const makeNode = (_ns: string, tag: string) => {
    const node = { tag, attrs: {} as Record<string, string>, style: {} as Record<string, string>, children: [] as unknown[],
      setAttribute(k: string, v: string) { this.attrs[k] = v; },
      appendChild(child: unknown) { this.children.push(child); } };
    nodes.push(node);
    return node;
  };
  vi.stubGlobal("document", { createElementNS: makeNode, body: { appendChild: () => {} } });
  try {
    installLutFilters({ test: { r: [0, 255], g: [0, 255], b: [0, 255] } });
    expect(nodes.find((node) => node.tag === "filter")?.attrs["color-interpolation-filters"]).toBe("sRGB");
  } finally { vi.unstubAllGlobals(); }
});


describe("movie effect reset", () => {
  it("drops effects before a crossed movie but keeps later cues and ignores unexecuted branches", () => {
    const events = [
      { t: "narrate", text: "" },
      { t: "movie", id: "mv01" },
      { t: "narrate", text: "" },
    ] as const;
    const recs = [{ ev: 0 }, { ev: 2 }];
    expect(effectsAfterMovie(recs, [...events], 2)).toEqual([{ ev: 2 }]);
    expect(effectsAfterMovie(recs, [...events], 2, [[0, 0], [2, 2]])).toEqual(recs);
  });
});
