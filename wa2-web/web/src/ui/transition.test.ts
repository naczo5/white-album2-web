import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BgmData, BnrData, BnrRec, CfgData, SaveData, Scenario } from "../engine/types";
import { clearAudioPackCache, loadManifest } from "../engine/assets";
import { Router } from "../engine/router";
import { installInterfaceArt } from "./skin";
import { setUiLang, uiLang } from "./i18n";
import { newSave, readQuicksave, writeQuicksave } from "../engine/save";

const openedMovies: {
  id: string;
  canSkip: boolean;
  url: string | null;
  subtitleUrl: string | null;
  volume: number;
  finish: (completed?: boolean) => void;
}[] = [];
let mockMovieActive = false;

vi.mock("./movie", async (importOriginal) => ({
  moviePlaying: () => mockMovieActive,
  movieCanSkip: (await importOriginal<typeof import("./movie")>()).movieCanSkip,
  preloadMovieAhead: () => undefined,
  openMovie: (_reader: HTMLElement, opts: {
    id: string;
    canSkip: boolean;
    url: string | null;
    subtitleUrl: string | null;
    volume: number;
    hooks: { onOpen?: () => void; onClose?: (advancing: boolean) => void; onFinish: (completed: boolean) => void };
  }) => {
    mockMovieActive = true;
    opts.hooks.onOpen?.();
    openedMovies.push({
      id: opts.id,
      canSkip: opts.canSkip,
      url: opts.url,
      subtitleUrl: opts.subtitleUrl,
      volume: opts.volume,
      finish: (completed = true) => {
        mockMovieActive = false;
        opts.hooks.onClose?.(true);
        opts.hooks.onFinish(completed);
      },
    });
  },
}));

import {
  applySeVolume,
  applyVoiceVolume,
  clearImageCorsCache,
  ingestReadKeys,
  isAmbChannelActive,
  isVoiceChannelActive,
  pauseReader,
  playChannelOneShot,
  renderReader,
  resetAudioCursors,
  resetPaintState,
  resetSkip,
  resumeAudio,
  setBgmLookup,
  setBnrLookup,
  setLuts,
  setReaderLive,
  setScenarioLookup,
  setSkipping,
  setVoiceLookup,
  setVoiceVolLookup,
  stepForward,
  stopLineVoice,
  stopSceneAudio,
  suspendAudio,
  type ReaderHooks,
} from "./reader";
import {
  collectTransitionSlice,
  decodeMaskEffect,
  evaluateBackgroundEffect,
  hasUninterruptiblePhase,
  isPhaseUninterruptible,
  maskBiasAndGain,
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
      startsWaitedAmb: p.startsWaitedAmb,
      count: p.recs.length,
    }))).toEqual([
      // Phase 0: bgm stop + school bell 2900 + 4s fade to black
      { cutoff: 3, waitMs: 4000, waitAmbCh: undefined, startsWaitedAmb: undefined, count: 3 },
      // Phase 1: wait 90 frames (1.5s) in darkness
      { cutoff: 4, waitMs: 1500, waitAmbCh: undefined, startsWaitedAmb: undefined, count: 1 },
      // Phase 2: fade out bell + wait 240 frames (4s)
      { cutoff: 6, waitMs: 4000, waitAmbCh: undefined, startsWaitedAmb: undefined, count: 2 },
      // Phase 3: camera shutter 2912 + wait for ch 0 to finish
      { cutoff: 8, waitMs: 0, waitAmbCh: 0, startsWaitedAmb: true, count: 2 },
      // Phase 4: BGM 14 + wait 30 frames (0.5s)
      { cutoff: 10, waitMs: 500, waitAmbCh: undefined, startsWaitedAmb: undefined, count: 2 },
      // Phase 5: Setsuna + Chikashi + hallway backdrop fade in with dialogue
      { cutoff: 13, waitMs: 0, waitAmbCh: undefined, startsWaitedAmb: undefined, count: 3 },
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
    expect(phases[0]?.startsWaitedAmb).toBeUndefined();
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
    expect(phases[1]?.waitsForImage).toBe(true);
    expect(phases[3]?.waitsForImage).toBe(true);
  });

  it("does not sum bgAsync fadeMs with a following Wait (2001:5 shape)", () => {
    const recs: BnrRec[] = [
      { ev: 5, layer: "bak", stems: ["100600"], fadeMs: 2000, bgAsync: true, conf: "high" },
      { ev: 5, wait: 150, conf: "high" },
    ];
    const phases = planTransitionPhases(collectTransitionSlice(recs, 4, 5), 2);
    expect(phases).toHaveLength(2);
    expect(phases[0]?.waitMs).toBe(0);
    expect(phases[0]?.waitsForImage).toBe(true);
    expect(phases[1]?.waitMs).toBe(2500);
  });

  it("preserves waitsForColour and uninterruptible wait flags", () => {
    const recs: BnrRec[] = [
      { ev: 10, colour: { frames: 30, returnFrames: null, rgb: [255, 255, 255, 255, 255, 255] }, conf: "high" },
      { ev: 10, wait: 60, waitUninterruptible: true, conf: "high" },
      { ev: 10, weather: { mode: 0, count: 100 }, conf: "high" },
    ];
    const phases = planTransitionPhases(collectTransitionSlice(recs, 9, 10), 2);
    expect(phases).toHaveLength(3);
    expect(phases[0]?.waitsForColour).toBe(true);
    expect(phases[1]?.waitMs).toBe(1000);
    expect(isPhaseUninterruptible(phases[1]!)).toBe(true);
    expect(hasUninterruptiblePhase(phases)).toBe(true);
    expect(hasUninterruptiblePhase(phases, 2)).toBe(false);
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

// ---- Reader-level fake-clock integration harness --------------------------

class FakeClassList {
  private set = new Set<string>();
  constructor(initial = "") {
    for (const c of initial.split(/\s+/).filter(Boolean)) this.set.add(c);
  }
  add(...cls: string[]): void { for (const c of cls) this.set.add(c); }
  remove(...cls: string[]): void { for (const c of cls) this.set.delete(c); }
  toggle(cls: string, force?: boolean): boolean {
    const on = force !== undefined ? force : !this.set.has(cls);
    if (on) this.set.add(cls);
    else this.set.delete(cls);
    return on;
  }
  contains(cls: string): boolean { return this.set.has(cls); }
  toString(): string { return [...this.set].join(" "); }
}

class FakeStyle {
  private props = new Map<string, string>();
  [key: string]: unknown;
  setProperty(k: string, v: string): void { this.props.set(k, v); }
  getPropertyValue(k: string): string { return this.props.get(k) ?? ""; }
  removeProperty(k: string): void {
    this.props.delete(k);
    delete this[k];
  }
  clone(): FakeStyle {
    const clone = Object.assign(new FakeStyle(), this);
    clone.props = new Map(this.props);
    return clone;
  }
}

class FakeElement {
  tagName: string;
  id = "";
  classList: FakeClassList;
  dataset: Record<string, string> = {};
  attrs = new Map<string, string>();
  style: FakeStyle = new FakeStyle();
  children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  textContent = "";
  title = "";
  hidden = false;
  disabled = false;
  scrollTop = 0;
  scrollHeight = 100;
  clientHeight = 100;
  offsetWidth = 1280;
  alt = "";
  preload = "";
  loop = false;
  volume = 1;
  paused = true;
  ended = false;
  currentTime = 0;
  duration = NaN;
  complete = false;
  naturalWidth = 0;
  naturalHeight = 0;
  crossOrigin: string | null = null;
  crossOriginAtSrcAssign: string | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onended: (() => void) | null = null;
  onclick: ((e: unknown) => void) | null = null;
  private _src = "";
  private _innerHTML = "";
  listeners = new Map<string, ((e: unknown) => void)[]>();

  constructor(tag: string, id = "", className = "") {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.classList = new FakeClassList(className);
  }

  get className(): string { return this.classList.toString(); }
  set className(v: string) { this.classList = new FakeClassList(v); }
  get isConnected(): boolean {
    let p: FakeElement | null = this;
    while (p) {
      if (p.tagName === "BODY" || p.id === "root") return true;
      p = p.parentElement;
    }
    return false;
  }
  get firstElementChild(): FakeElement | null { return this.children[0] ?? null; }
  get currentSrc(): string { return this._src; }
  get src(): string { return this._src; }
  set src(v: string) {
    this.crossOriginAtSrcAssign = this.crossOrigin;
    this._src = v;
    if (v) this.attrs.set("src", v);
    else this.attrs.delete("src");
  }
  get innerHTML(): string { return this._innerHTML; }
  set innerHTML(v: string) {
    this._innerHTML = v;
    if (v.includes("<span></span>")) {
      this.children = [new FakeElement("i", "", "spinner"), new FakeElement("span")];
      for (const c of this.children) c.parentElement = this;
    }
  }

  setAttribute(k: string, v: string): void {
    this.attrs.set(k, v);
    if (k === "id") this.id = v;
    if (k === "class") this.className = v;
    if (k.startsWith("data-")) {
      const prop = k.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
      this.dataset[prop] = v;
    }
  }
  getAttribute(k: string): string | null { return this.attrs.get(k) ?? null; }
  removeAttribute(k: string): void {
    this.attrs.delete(k);
    if (k === "src") this._src = "";
    if (k.startsWith("data-")) {
      const prop = k.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
      delete this.dataset[prop];
    }
  }
  cloneNode(): FakeElement {
    const clone = new FakeElement(this.tagName, this.id, this.className);
    clone.attrs = new Map(this.attrs);
    clone.dataset = { ...this.dataset };
    clone.style = this.style.clone();
    return clone;
  }
  appendChild(child: FakeElement): FakeElement {
    child.remove();
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  prepend(child: FakeElement): void {
    child.remove();
    child.parentElement = this;
    this.children.unshift(child);
  }
  insertBefore(child: FakeElement, ref: FakeElement | null): FakeElement {
    child.remove();
    child.parentElement = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx >= 0) this.children.splice(idx, 0, child);
    else this.children.push(child);
    return child;
  }
  remove(): void {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }
  addEventListener(type: string, fn: (e: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }
  removeEventListener(type: string, fn: (e: unknown) => void): void {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  }
  dispatch(type: string, event: Record<string, unknown> = {}): void {
    const e = { target: this, stopPropagation: () => undefined, preventDefault: () => undefined, ...event };
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(e);
  }
  play = vi.fn(() => {
    this.paused = false;
    return Promise.resolve();
  });
  pause = vi.fn(() => {
    this.paused = true;
  });
  getContext = vi.fn(() => null);
  getBoundingClientRect = vi.fn(() => ({ width: 1280, height: 720, left: 0, top: 0 }));

  matchesSimple(sel: string): boolean {
    const s = sel.trim();
    if (s.includes(":is(")) {
      const m = /^([a-z0-9]*):is\(([^)]+)\)$/i.exec(s);
      if (m) {
        const [, tag, inner] = m;
        if (tag && this.tagName !== tag.toUpperCase()) return false;
        return inner!.split(",").some((part) => this.matchesSimple(part));
      }
    }
    const attrRe = /\[([^\]=]+)(?:=["']([^"']*)["'])?\]/g;
    let m: RegExpExecArray | null;
    while ((m = attrRe.exec(s)) !== null) {
      const attrVal = this.attrs.get(m[1]!) ?? (m[1]!.startsWith("data-") ? this.dataset[m[1]!.slice(5)] : undefined);
      if (attrVal === undefined) return false;
      if (m[2] !== undefined && attrVal !== m[2]) return false;
    }
    const base = s.replace(attrRe, "");
    const tagM = /^([a-z0-9]+)/i.exec(base);
    if (tagM && this.tagName !== tagM[1]!.toUpperCase()) return false;
    const idM = /#([a-z0-9_-]+)/i.exec(base);
    if (idM && this.id !== idM[1]) return false;
    for (const clsM of base.matchAll(/\.([a-z0-9_-]+)/gi)) {
      if (!this.classList.contains(clsM[1]!)) return false;
    }
    return true;
  }

  private descendants(): FakeElement[] {
    const out: FakeElement[] = [];
    for (const c of this.children) {
      out.push(c, ...c.descendants());
    }
    return out;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    for (const rawPart of selector.split(/,(?![^()]*\))/)) {
      const part = rawPart.trim();
      if (part.startsWith(":scope >")) {
        const sub = part.slice(":scope >".length).trim();
        for (const c of this.children) {
          if (c.matchesSimple(sub) && !out.includes(c)) out.push(c);
        }
      } else if (part.includes(">")) {
        const [parentSel, childSel] = part.split(">").map((x) => x.trim());
        for (const p of this.descendants()) {
          if (!p.matchesSimple(parentSel!)) continue;
          for (const c of p.children) {
            if (c.matchesSimple(childSel!) && !out.includes(c)) out.push(c);
          }
        }
      } else if (part.includes(" ")) {
        const tokens = part.split(/\s+/);
        for (const el of this.descendants()) {
          if (!el.matchesSimple(tokens[tokens.length - 1]!)) continue;
          let p = el.parentElement;
          let matched = false;
          while (p) {
            if (p.matchesSimple(tokens[0]!)) { matched = true; break; }
            p = p.parentElement;
          }
          if (matched && !out.includes(el)) out.push(el);
        }
      } else {
        for (const el of this.descendants()) {
          if (el.matchesSimple(part) && !out.includes(el)) out.push(el);
        }
      }
    }
    return out;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  closest(selector: string): FakeElement | null {
    const parts = selector.split(",").map((s) => s.trim());
    let cur: FakeElement | null = this;
    while (cur) {
      if (parts.some((p) => cur!.matchesSimple(p))) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
}

function buildReaderRoot(): FakeElement {
  const root = new FakeElement("div", "root");
  const reader = new FakeElement("div", "", "reader");
  const prog = new FakeElement("div", "", "reader-progress");
  prog.appendChild(new FakeElement("i"));
  const stage = new FakeElement("div", "stage", "stage");
  const top = new FakeElement("div", "", "reader-top");
  const where = new FakeElement("div", "", "reader-where");
  where.appendChild(new FakeElement("span", "", "chapter"));
  where.appendChild(new FakeElement("span", "", "place"));
  const btns = new FakeElement("span", "", "hud-btns");
  const autoBtn = new FakeElement("button"); autoBtn.setAttribute("data-act", "auto");
  const skipBtn = new FakeElement("button"); skipBtn.setAttribute("data-act", "skip");
  const hideBtn = new FakeElement("button"); hideBtn.setAttribute("data-act", "hide");
  const fsBtn = new FakeElement("button"); fsBtn.setAttribute("data-act", "fullscreen");
  const loadBtn = new FakeElement("button"); loadBtn.setAttribute("data-quick", "load");
  btns.appendChild(autoBtn);
  btns.appendChild(skipBtn);
  btns.appendChild(hideBtn);
  btns.appendChild(fsBtn);
  btns.appendChild(loadBtn);
  const settings = new FakeElement("button"); settings.setAttribute("data-act", "settings");
  const more = new FakeElement("button", "", "hud-expand"); more.setAttribute("data-act", "more");
  const menu = new FakeElement("span", "", "hud-more");
  const chart = new FakeElement("button"); chart.setAttribute("data-act", "flow");
  menu.appendChild(chart);
  btns.appendChild(settings);
  btns.appendChild(more);
  btns.appendChild(menu);
  top.appendChild(where);
  top.appendChild(btns);
  const bottom = new FakeElement("div", "", "reader-bottom");
  bottom.appendChild(new FakeElement("div", "caption", "reader-caption"));
  const plate = new FakeElement("div", "textplate", "textbox");
  plate.appendChild(new FakeElement("div", "textbox", "textbox-scroll"));
  bottom.appendChild(plate);
  bottom.appendChild(new FakeElement("div", "choices", "choices"));
  bottom.appendChild(new FakeElement("div", "hint", "advance-hint"));
  reader.appendChild(prog);
  reader.appendChild(stage);
  reader.appendChild(top);
  reader.appendChild(bottom);
  // Seed root with an empty innerHTML setter that populates the real skeleton
  // when renderReader initializes it (so click/hide listeners get wired).
  Object.defineProperty(root, "innerHTML", {
    get: () => "",
    set: () => {
      root.children = [];
      root.appendChild(reader);
    },
  });
  return root;
}

interface ReaderTestEnv {
  root: FakeElement;
  body: FakeElement;
  bgmAudio: FakeElement;
  seAudio: FakeElement;
  voiceAudio: FakeElement;
  createdAudios: FakeElement[];
  createdImages: FakeElement[];
  createdCanvases: FakeElement[];
  createdSvgs: FakeElement[];
  save: SaveData;
  hooks: ReaderHooks;
  render: () => void;
  cleanup: () => void;
}

async function setupReaderEnv(opts: {
  scenarios: Scenario[];
  bnr: Record<string, BnrRec[]>;
  bgm?: BgmData["cues"];
  cfg?: CfgData;
  manifest?: {
    images?: Record<string, string>;
    bgm?: Record<string, string>;
    sfx?: Record<string, string>;
    voices?: Record<string, string>;
    movies?: Record<string, string>;
    subtitles?: Record<string, string>;
  };
  luts?: Record<string, unknown>;
  voiceLookup?: (script: string, ev: number) => string | number | null | undefined;
  voiceVolLookup?: (script: string, ev: number) => number | undefined;
  fetchImpl?: typeof fetch;
  canvasContextFactory?: (el: FakeElement) => unknown;
  settings?: Partial<ReaderHooks["settings"]>;
  start?: { script: string; event: number };
}): Promise<ReaderTestEnv> {
  vi.useFakeTimers();
  openedMovies.length = 0;
  mockMovieActive = false;
  clearAudioPackCache();

  const body = new FakeElement("body");
  const bgmAudio = new FakeElement("audio", "bgm");
  const seAudio = new FakeElement("audio", "se");
  const voiceAudio = new FakeElement("audio", "voice");
  const createdAudios: FakeElement[] = [];
  const createdImages: FakeElement[] = [];
  const createdCanvases: FakeElement[] = [];
  const createdSvgs: FakeElement[] = [];
  const root = buildReaderRoot();
  body.appendChild(root);

  const storageMap = new Map<string, string>();
  const fakeStorage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => void storageMap.set(k, v),
    removeItem: (k: string) => void storageMap.delete(k),
    clear: () => storageMap.clear(),
    key: (i: number) => [...storageMap.keys()][i] ?? null,
    get length() { return storageMap.size; },
  };

  const fakeDocument = {
    body,
    fullscreenEnabled: false,
    fullscreenElement: null,
    getElementById: (id: string) => {
      if (id === "bgm") return bgmAudio;
      if (id === "se") return seAudio;
      if (id === "voice") return voiceAudio;
      return root.querySelector(`#${id}`);
    },
    querySelector: (sel: string) => root.querySelector(sel),
    querySelectorAll: (sel: string) => root.querySelectorAll(sel),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    createElement: (tag: string) => {
      const el = new FakeElement(tag);
      const low = tag.toLowerCase();
      if (low === "audio") createdAudios.push(el);
      if (low === "img") createdImages.push(el);
      if (low === "canvas") {
        createdCanvases.push(el);
        if (opts.canvasContextFactory) {
          el.getContext = vi.fn(() => opts.canvasContextFactory!(el)) as unknown as typeof el.getContext;
        }
      }
      return el;
    },
    createElementNS: (_ns: string, tag: string) => {
      const el = new FakeElement(tag);
      createdSvgs.push(el);
      return el;
    },
  };

  const fakeWindow = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    matchMedia: vi.fn(() => ({ matches: false })),
    getComputedStyle: (el: FakeElement) => ({ opacity: el.style.opacity || "1" }),
    localStorage: fakeStorage,
  };

  vi.stubGlobal("document", fakeDocument);
  vi.stubGlobal("window", fakeWindow);
  vi.stubGlobal("localStorage", fakeStorage);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) =>
    globalThis.setTimeout(() => cb(performance.now()), 16) as unknown as number);
  vi.stubGlobal("cancelAnimationFrame", (id: number) => globalThis.clearTimeout(id));

  let blobSeq = 0;
  const origCreateObj = URL.createObjectURL;
  const origRevokeObj = URL.revokeObjectURL;
  URL.createObjectURL = vi.fn(() => `blob:test-${++blobSeq}`);
  URL.revokeObjectURL = vi.fn();

  const origFetch = globalThis.fetch;
  const manifestBody = {
    version: 1,
    images: opts.manifest?.images ?? {},
    bgm: opts.manifest?.bgm ?? {},
    sfx: opts.manifest?.sfx ?? {},
    voice: opts.manifest?.voices ?? {},
    movies: opts.manifest?.movies ?? {},
    subtitles: opts.manifest?.subtitles ?? {},
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("manifest.json")) {
      return { ok: true, status: 200, json: async () => manifestBody } as Response;
    }
    if (opts.fetchImpl) return opts.fetchImpl(input, init);
    return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) } as Response;
  }) as typeof fetch;

  await loadManifest("assets/manifest.json");

  const router = new Router(opts.scenarios, { version: 1, nodes: [] }, undefined, undefined, { cfg: opts.cfg });
  const start = opts.start ?? { script: opts.scenarios[0]!.script, event: 0 };
  const save = newSave("test", { ...start });
  if (opts.cfg) save.position = router.seek(save.position, save.flags, save.picks);
  const settings: ReaderHooks["settings"] = {
    textSpeed: 0,
    autoDelay: 0,
    voiceVol: 0,
    seVol: 1,
    bgmVol: 1,
    eroVoice: true,
    skipRead: false,
    dev: false,
    ...opts.settings,
  };

  setScenarioLookup((s) => router.scripts.get(s));
  setBnrLookup((s) => opts.bnr[s], 2);
  setBgmLookup((s) => opts.bgm?.[s]);
  if (opts.luts) setLuts(opts.luts);
  if (opts.voiceLookup) setVoiceLookup(opts.voiceLookup);
  if (opts.voiceVolLookup) setVoiceVolLookup(opts.voiceVolLookup);
  resetAudioCursors();
  resumeAudio();
  resetPaintState();
  setReaderLive(true);

  const hooks: ReaderHooks = {
    router,
    save,
    settings,
    skip: { active: false },
    onChange: () => renderReader(root as unknown as HTMLElement, hooks),
    onSkipStop: vi.fn(),
    open: vi.fn(),
    notify: vi.fn(),
  };

  const render = () => renderReader(root as unknown as HTMLElement, hooks);
  const cleanup = () => {
    setReaderLive(false);
    resetAudioCursors();
    resumeAudio();
    resetPaintState();
    setBnrLookup(null);
    setBgmLookup(null);
    setScenarioLookup(null);
    setVoiceLookup(null);
    setVoiceVolLookup(null);
    setLuts({});
    clearAudioPackCache();
    clearImageCorsCache();
    globalThis.fetch = origFetch;
    URL.createObjectURL = origCreateObj;
    URL.revokeObjectURL = origRevokeObj;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  };

  return {
    root,
    body,
    bgmAudio,
    seAudio,
    voiceAudio,
    createdAudios,
    createdImages,
    createdCanvases,
    createdSvgs,
    save,
    hooks,
    render,
    cleanup,
  };
}

describe("reader inter-event sequencer integration (fake clock)", () => {
  let activeCleanup: (() => void) | null = null;
  afterEach(() => {
    activeCleanup?.();
    activeCleanup = null;
  });

  it("reserves the wrapped line while typing and reveals it on the first click without advancing", async () => {
    const env = await setupReaderEnv({
      scenarios: [{ script: "1001", tokens: 2, warnings: [], events: [
        { t: "narrate", text: "A few words before the last word." }, { t: "narrate", text: "Next." },
      ] }],
      bnr: {}, settings: { textSpeed: 10 },
    });
    activeCleanup = env.cleanup;
    env.render();
    const box = env.root.querySelector("#textbox")!;
    const space = box.querySelector(".typing-space")!;
    expect(space.getAttribute("aria-hidden")).toBe("true");
    expect(space.innerHTML).toContain("last word.");
    vi.advanceTimersByTime(600);
    expect(box.firstElementChild!.innerHTML).toContain("A few");
    expect(box.firstElementChild!.innerHTML).not.toContain("last word.");
    env.root.dispatch("click", { target: box });
    expect(box.dataset.typing).toBeUndefined();
    expect(box.innerHTML).toContain("last word.");
    vi.advanceTimersByTime(5000);
    expect(env.save.position.event).toBe(0);
    expect(box.innerHTML).toContain("last word.");
  });

  it("keeps the dock working while optional UI art loads or fails, without advancing the line", async () => {
    const env = await setupReaderEnv({
      scenarios: [{ script: "1001", tokens: 2, warnings: [], events: [
        { t: "narrate", text: "One" }, { t: "narrate", text: "Two" },
      ] }],
      bnr: {}, manifest: { images: { "sys_00010.tga": "ui/dock.webp", "T0011.tga": "missing.png" } },
    });
    activeCleanup = env.cleanup;
    const pending: FakeElement[] = [];
    vi.stubGlobal("Image", class extends FakeElement {
      constructor() { super("img"); pending.push(this); }
    });
    installInterfaceArt(env.root as unknown as HTMLElement);
    env.render();
    const dock = env.root.querySelector(".hud-btns")!;
    const more = dock.querySelector(".hud-expand")!;
    const settings = dock.querySelector('[data-act="settings"]')!;
    expect(settings.textContent).toBeTruthy();
    more.dispatch("click");
    expect(more.getAttribute("aria-expanded")).toBe("true");
    vi.advanceTimersByTime(600);
    expect(env.root.classList.contains("has-dock")).toBe(false);
    const missingImg = pending.find(i => i.src.endsWith("missing.png"))!;
    const dockImg = pending.find(i => i.src.endsWith("dock.webp"))!;
    // skin.ts sets onload only and ignores missing/errored plates: invoking
    // onerror (if registered) must leave logo unset.
    missingImg.onerror?.();
    expect(env.root.classList.contains("has-logo")).toBe(false);
    expect(env.root.style.getPropertyValue("--art-logo")).toBe("");
    dockImg.onload!();
    env.render();
    expect(env.root.classList.contains("has-logo")).toBe(false);
    expect(env.root.classList.contains("has-dock")).toBe(true);
    expect(env.root.style.getPropertyValue("--art-dock")).toContain("dock.webp");
    expect(dock.classList.contains("more-open")).toBe(true);
    env.root.dispatch("wheel", { target: dock, deltaY: 300, deltaMode: 0 });
    env.root.dispatch("click", { target: dock });
    expect(env.save.position.event).toBe(0);
    dock.querySelector('[data-act="flow"]')!.dispatch("click");
    expect(env.hooks.open).toHaveBeenCalledWith("flow");
    expect(more.getAttribute("aria-expanded")).toBe("false");
    settings.dispatch("click");
    expect(env.hooks.open).toHaveBeenCalledWith("settings");
    expect(env.save.position.event).toBe(0);
  });

  it.each([
    ["ja", "選択", "未解放", false],
    ["zh-CN", "选择", "未解锁", true],
  ] as const)("localizes %s replay choice locks and keeps gate details dev-only", async (lang, prompt, lock, dev) => {
    const prev = uiLang();
    const env = await setupReaderEnv({
      scenarios: [{ script: "1001", tokens: 1, warnings: [], events: [
        { t: "choice", options: [{ n: 1, text: "Story option", goto: null }] },
      ] }],
      bnr: {}, settings: { dev },
    });
    activeCleanup = env.cleanup;
    env.hooks.router.setReplay(1);
    env.hooks.router.flow.set("1001:0", {
      id: "1001-0", engine: { script: "1001", event: 0 }, options: [], date: null,
      effects: {}, gated: { "1": "<gate>" }, walkthrough: null, status: "NEEDS_REVIEW",
    });
    try {
      setUiLang(lang);
      env.render();
      expect(env.root.querySelector("#textbox")!.innerHTML).toContain(prompt);
      const button = env.root.querySelector("#choices")!.children[0]!;
      expect(button.innerHTML).toContain("Story option");
      expect(button.innerHTML).toContain(dev ? `(${lock} · &lt;gate&gt;)` : `(${lock})`);
      expect(button.innerHTML).not.toContain("<gate>");
    } finally {
      setUiLang(prev);
    }
  });

  const corpus = process.env.WA2_DATA_DIR;
  const readCorpus = <T>(file: string): T => JSON.parse(readFileSync(join(corpus!, file), "utf8"));
  let corpusBnr: BnrData | undefined;
  const splitScene = (script: string, event: number) => ({
    scenarios: [readCorpus<Scenario>(`scripts/${script}.json`)],
    bnr: (corpusBnr ??= readCorpus<BnrData>("bnr.json")).recs,
    start: { script, event },
  });
  const todokanaiScene = "translations/todokanai/scripts/2033.json";
  it.runIf(corpus && existsSync(join(corpus, todokanaiScene)))(
    "restores the top crop and clean Todokanai dialogue at 2033 tok 150 on a cold load",
    async () => {
      const scene = readCorpus<Scenario>(todokanaiScene);
      const env = await setupReaderEnv({
        ...splitScene("2033", 147),
        scenarios: [scene],
        manifest: { images: { "v201900.tga": "cg/v201900.png" } },
      });
      activeCleanup = env.cleanup;
      env.render();
      const img = env.createdImages.find(im => im.src === "assets/cg/v201900.png")!;
      expect(img.dataset.pending).toBe("1");
      img.complete = true;
      img.naturalWidth = 1280;
      img.naturalHeight = 2160;
      img.onload?.();
      expect(img.style.transform).toContain("translate(0%, 33.333");
      const line = scene.events[147]!;
      expect(line.t).toBe("say");
      if (line.t !== "say") return;
      const box = env.root.querySelector("#textbox")!;
      expect(box.innerHTML).toContain(line.text.replace(/^<s0"|">?$/gi, ""));
      expect(box.innerHTML).not.toMatch(/&lt;s0|&quot;/i);
    },
  );

  it.runIf(!!corpus).each(["forward", "save load", "skip"] as const)(
    "plays the split BGM at 2504:731 after %s",
    async (path) => {
      const env = await setupReaderEnv({
        ...splitScene("2504", path === "save load" ? 731 : 729),
        bgm: readCorpus<BgmData>("bgm.json").cues,
        manifest: { bgm: {
          "BGM_046_A.ogg": "bgm/BGM_046_A.ogg",
          "BGM_046_B.ogg": "bgm/BGM_046_B.ogg",
        } },
      });
      activeCleanup = env.cleanup;
      const intro = "assets/bgm/BGM_046_A.ogg";
      // Saves made while the split was silent can carry an explicit stop.
      if (path === "save load") env.save.bgm = null;
      env.render();
      if (path !== "save load") {
        expect(env.bgmAudio.src).toBe("");
        if (path === "skip") env.hooks.skip.active = true;
        stepForward(env.hooks);
        expect(env.save.position.event).toBe(731);
        if (path === "forward") {
          // 2504_2's restored native entry wait (180 frames) runs before BGM_046.
          vi.advanceTimersByTime(2999);
          expect(env.bgmAudio.src).toBe("");
          vi.advanceTimersByTime(1);
        }
        expect(env.bgmAudio.src).toBe(intro);
        env.hooks.skip.active = false;
        await vi.advanceTimersByTimeAsync(15_000);
      }
      expect(env.bgmAudio.src).toBe(intro);
      expect(env.bgmAudio.dataset.loopUrl).toBe("assets/bgm/BGM_046_B.ogg");
      expect(env.save.bgm?.track).toBe(46);
      env.render();
      expect(env.bgmAudio.src).toBe(intro);
      env.save.position.event = 729;
      env.render();
      expect(env.bgmAudio.src).toBe("");
    },
  );

  it.runIf(!!corpus).each([
    { script: "3907", last: 1591, next: 1592, track: 58, stopDelay: 0 },
    { script: "2312", last: 1036, next: 1038, track: 46, stopDelay: 500, nextTrack: 41 },
  ])("plays the $script split tail after dialogue at $last", async ({ script, last, next, track, stopDelay, nextTrack }) => {
    const musicFile = (n: number) => `BGM_${String(n).padStart(3, "0")}.ogg`;
    const env = await setupReaderEnv({
      ...splitScene(script, last - 1),
      bgm: readCorpus<BgmData>("bgm.json").cues,
      cfg: readCorpus<CfgData>("cfg.json"),
      manifest: { bgm: Object.fromEntries([track, ...(nextTrack === undefined ? [] : [nextTrack])]
        .map((n) => [musicFile(n), `bgm/${musicFile(n)}`])) },
    });
    activeCleanup = env.cleanup;
    env.render();
    const plate = env.root.querySelector("#textplate")!;
    const trackUrl = `assets/bgm/${musicFile(track)}`;

    stepForward(env.hooks);
    expect(env.save.position.event).toBe(last);
    expect(plate.classList.contains("transition-hidden")).toBe(false);
    expect(env.bgmAudio.src).toBe(trackUrl);
    expect(env.bgmAudio.dataset.stopCue).toBeUndefined();

    stepForward(env.hooks);
    expect(env.save.position.event).toBe(next);
    expect(plate.classList.contains("transition-hidden")).toBe(true);
    if (stopDelay > 0) {
      vi.advanceTimersByTime(stopDelay - 1);
      expect(env.bgmAudio.dataset.stopCue).toBeUndefined();
      vi.advanceTimersByTime(1);
    }
    expect(env.bgmAudio.dataset.stopCue).toBeTruthy();
    expect(env.bgmAudio.src).toBe(trackUrl);

    env.root.dispatch("click", { target: env.root.querySelector("#stage") });
    expect(plate.classList.contains("transition-hidden")).toBe(false);
    expect(env.save.bgm?.track ?? null).toBe(nextTrack ?? null);
    env.save.position = env.hooks.router.seek({ script, event: last }, env.save.flags, env.save.picks);
    env.render();
    vi.advanceTimersByTime(12_100);
    expect(env.save.position.event).toBe(last);
    expect(plate.classList.contains("transition-hidden")).toBe(false);
    expect(env.bgmAudio.src).toBe(trackUrl);
    expect(env.bgmAudio.dataset.stopCue).toBeUndefined();
  });

  it.runIf(!!corpus)("starts the continuation audio after one 180-frame wait at 2031:2853", async () => {
    const url = "assets/sfx/SE_4300.ogg";
    const env = await setupReaderEnv({
      ...splitScene("2031", 2852),
      cfg: readCorpus<CfgData>("cfg.json"),
      manifest: { sfx: { "SE_4300.ogg": "sfx/SE_4300.ogg" } },
    });
    activeCleanup = env.cleanup;
    env.render();
    stepForward(env.hooks);
    expect(env.save.position.event).toBe(2853);
    const started = () => env.createdAudios.some((audio) => audio.src === url);
    vi.advanceTimersByTime(2999);
    expect(started()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(started()).toBe(true);
  });

  it.runIf(!!corpus)("clears sepia and chroma at 2031:917 before the CGs at 2031:1026", async () => {
    const env = await setupReaderEnv({
      ...splitScene("2031", 916),
      cfg: readCorpus<CfgData>("cfg.json"),
      luts: { sepia: { r: [0, 255], g: [0, 255], b: [0, 255] } },
      manifest: {
        images: {
          "b201400.tga": "bg/b201400.webp",
          "v200800.tga": "cg/v200800.webp",
          "v200802.tga": "cg/v200802.webp",
          "v201101.tga": "cg/v201101.webp",
        },
        sfx: { "SE_8405.ogg": "sfx/SE_8405.ogg" },
      },
    });
    activeCleanup = env.cleanup;
    env.render();
    const loadAllPendingImages = () => {
      for (const img of env.createdImages) {
        if (img.onload && !img.complete) {
          img.complete = true;
          img.naturalWidth = 1280;
          img.naturalHeight = 720;
          img.onload();
        }
      }
    };
    loadAllPendingImages();
    const bg = () =>
      env.root.querySelector('#stage > img.stage-bg[data-active="1"]')
      ?? env.root.querySelector("#stage > img.stage-bg");
    const stageImg = () =>
      env.root.querySelector('#stage > img.stage-ov[data-active="1"]')
      ?? env.root.querySelector("#stage > img.stage-ov")
      ?? bg();
    expect(bg()?.style.filter).toContain("wa2lut-sepia");
    expect(bg()?.style.filter).toContain("wa2-image-chroma-0");

    // Advance into the 2031_2 split: the re-anchored prelude clears sepia and
    // chroma, waits on SE_8405, then opens v200800 in full color.
    stepForward(env.hooks);
    expect(env.save.position.event).toBe(918);
    // Click settles the current phase until SE_8405 starts and finishes, then
    // loads v200800 in full color.
    for (let i = 0; i < 6 && !env.createdImages.some((img) => img.src.includes("v200800")); i++) {
      env.root.dispatch("click", { target: env.root.querySelector("#stage") });
      const se8405 = env.createdAudios.find((a) => a.src.includes("SE_8405"));
      se8405?.dispatch("ended");
      vi.advanceTimersByTime(2500);
    }
    loadAllPendingImages();
    vi.advanceTimersByTime(2500);
    expect(env.createdImages.map((i) => i.src)).toContain("assets/cg/v200800.webp");
    expect(stageImg()?.src).toContain("v200800.webp");
    expect(stageImg()?.style.filter).not.toContain("wa2lut-sepia");
    expect(stageImg()?.style.filter).not.toContain("wa2-image-chroma-0");

    // Direct jump/load at 2031:1026 (CG 200802) must stay full color.
    env.save.position.event = 1026;
    resetPaintState();
    resetAudioCursors();
    env.render();
    loadAllPendingImages();
    expect(stageImg()?.src).toContain("v200802.webp");
    expect(stageImg()?.style.filter).not.toContain("wa2lut-sepia");
    expect(stageImg()?.style.filter).not.toContain("wa2-image-chroma-0");

    // Post-split continuation at 2031:1445 must also stay full color.
    env.cleanup();
    const postEnv = await setupReaderEnv({
      ...splitScene("2031", 1445),
      cfg: readCorpus<CfgData>("cfg.json"),
      luts: { sepia: { r: [0, 255], g: [0, 255], b: [0, 255] } },
      manifest: {
        images: {
          "b213502.tga": "bg/b213502.webp",
          "v201101.tga": "cg/v201101.webp",
        },
      },
    });
    activeCleanup = postEnv.cleanup;
    postEnv.render();
    for (const img of postEnv.createdImages) {
      if (img.onload && !img.complete) {
        img.complete = true;
        img.naturalWidth = 1280;
        img.naturalHeight = 720;
        img.onload();
      }
    }
    const postImg =
      postEnv.root.querySelector('#stage > img.stage-ov[data-active="1"]')
      ?? postEnv.root.querySelector("#stage > img.stage-ov")
      ?? postEnv.root.querySelector('#stage > img.stage-bg[data-active="1"]')
      ?? postEnv.root.querySelector("#stage > img.stage-bg");
    expect(postImg?.src).toContain("v201101.webp");
    expect(postImg?.style.filter).not.toContain("wa2lut-sepia");
    expect(postImg?.style.filter).not.toContain("wa2-image-chroma-0");

    // Skip through 2031:917 settles the sepia/chroma exit immediately too.
    postEnv.cleanup();
    const skipEnv = await setupReaderEnv({
      ...splitScene("2031", 916),
      cfg: readCorpus<CfgData>("cfg.json"),
      luts: { sepia: { r: [0, 255], g: [0, 255], b: [0, 255] } },
      manifest: {
        images: {
          "b201400.tga": "bg/b201400.webp",
          "v200800.tga": "cg/v200800.webp",
        },
        sfx: { "SE_8405.ogg": "sfx/SE_8405.ogg" },
      },
    });
    activeCleanup = skipEnv.cleanup;
    skipEnv.render();
    skipEnv.hooks.skip.active = true;
    stepForward(skipEnv.hooks);
    skipEnv.hooks.skip.active = false;
    for (const img of skipEnv.createdImages) {
      if (img.onload && !img.complete) {
        img.complete = true;
        img.naturalWidth = 1280;
        img.naturalHeight = 720;
        img.onload();
      }
    }
    const skipImg =
      skipEnv.root.querySelector('#stage > img.stage-ov[data-active="1"]')
      ?? skipEnv.root.querySelector("#stage > img.stage-ov")
      ?? skipEnv.root.querySelector('#stage > img.stage-bg[data-active="1"]')
      ?? skipEnv.root.querySelector("#stage > img.stage-bg");
    expect(skipImg?.src).toContain("v200800.webp");
    expect(skipImg?.style.filter).not.toContain("wa2lut-sepia");
    expect(skipImg?.style.filter).not.toContain("wa2-image-chroma-0");

    // Backward seek back inside the flashback restores sepia + grayscale.
    skipEnv.cleanup();
    const backEnv = await setupReaderEnv({
      ...splitScene("2031", 900),
      cfg: readCorpus<CfgData>("cfg.json"),
      luts: { sepia: { r: [0, 255], g: [0, 255], b: [0, 255] } },
      manifest: { images: { "b201400.tga": "bg/b201400.webp" } },
    });
    activeCleanup = backEnv.cleanup;
    backEnv.render();
    for (const img of backEnv.createdImages) {
      if (img.onload && !img.complete) {
        img.complete = true;
        img.naturalWidth = 1280;
        img.naturalHeight = 720;
        img.onload();
      }
    }
    const backImg =
      backEnv.root.querySelector('#stage > img.stage-bg[data-active="1"]')
      ?? backEnv.root.querySelector("#stage > img.stage-bg");
    expect(backImg?.src).toContain("b201400.webp");
    expect(backImg?.style.filter).toContain("wa2lut-sepia");
    expect(backImg?.style.filter).toContain("wa2-image-chroma-0");
  });

  it.runIf(!!corpus).each(["clock", "click", "menu"] as const)(
    "settles the wait leaving 3015 before showing the called scene on %s",
    async (finish) => {
      const scene = splitScene("3015", 736);
      const track = "BGM_042.ogg";
      const backdrop = "bg/b206702.webp";
      const env = await setupReaderEnv({
        ...scene,
        scenarios: [...scene.scenarios, ...["3014_2", "3014_3"].map(
          (script) => readCorpus<Scenario>(`scripts/${script}.json`))],
        cfg: readCorpus<CfgData>("cfg.json"),
        bgm: readCorpus<BgmData>("bgm.json").cues,
        manifest: { bgm: { [track]: `bgm/${track}` }, images: { "b206702.tga": backdrop } },
      });
      activeCleanup = env.cleanup;
      env.render();
      const plate = env.root.querySelector("#textplate")!;
      const backdropStarted = () => env.createdImages.some((img) => img.src === `assets/${backdrop}`);
      expect(plate.classList.contains("transition-hidden")).toBe(false);
      stepForward(env.hooks);
      expect(env.save.position).toMatchObject({ script: "3014_3", event: 2 });
      expect(plate.classList.contains("transition-hidden")).toBe(true);
      vi.advanceTimersByTime(finish === "clock" ? 5999 : 500);
      expect(env.bgmAudio.src).not.toContain(track);
      expect(backdropStarted()).toBe(false);
      if (finish === "clock") {
        vi.advanceTimersByTime(1);
      } else if (finish === "click") {
        env.root.dispatch("click", { target: env.root.querySelector("#stage") });
      } else {
        pauseReader();
        env.render();
      }
      expect(env.bgmAudio.src).toBe(`assets/bgm/${track}`);
      expect(backdropStarted()).toBe(true);
      vi.advanceTimersByTime(6000);
      expect(env.save.position).toMatchObject({ script: "3014_3", event: 2 });
    },
  );

  it.runIf(!!corpus).each(["load", "error"] as const)(
    "holds the split CG fade and wait at 2504:731 until image %s",
    async (result) => {
      const env = await setupReaderEnv({
        ...splitScene("2504", 729),
        manifest: { images: { "v204900.tga": "cg/v204900.webp" } },
      });
      activeCleanup = env.cleanup;
      env.render();
      const plate = env.root.querySelector("#textplate")!;
      stepForward(env.hooks);
      expect(env.save.position.event).toBe(731);
      // 2504_2's restored native entry wait (180 frames) runs before loading v204900.
      vi.advanceTimersByTime(2999);
      expect(env.createdImages.find((img) => img.src === "assets/cg/v204900.webp")).toBeUndefined();
      vi.advanceTimersByTime(1);
      const cg = env.createdImages.find((img) => img.src === "assets/cg/v204900.webp");
      expect(cg?.onload).toBeTypeOf("function");
      vi.advanceTimersByTime(2500);
      expect(plate.classList.contains("transition-hidden")).toBe(true);

      if (result === "load") {
        cg!.complete = true;
        cg!.naturalWidth = 1280;
        cg!.naturalHeight = 720;
        cg!.onload?.();
      } else {
        cg!.onerror?.();
        expect(cg!.isConnected).toBe(false);
      }
      // The 1500 ms fade and 30-tick wait run after image readiness.
      vi.advanceTimersByTime(1999);
      expect(plate.classList.contains("transition-hidden")).toBe(true);
      vi.advanceTimersByTime(1);
      expect(plate.classList.contains("transition-hidden")).toBe(false);
      expect(env.save.position.event).toBe(731);
    },
  );

  it.runIf(!!corpus)("reconstructs the native time-of-day backdrop when seeking to 1006:2151", async () => {
    const env = await setupReaderEnv({
      ...splitScene("1006", 2151),
      manifest: { images: {
        "b105400.tga": "bg/b105400.webp",
        "b105402.tga": "bg/b105402.webp",
      } },
    });
    activeCleanup = env.cleanup;
    env.render();
    const backdrops = () => env.root.querySelectorAll("#stage > img.stage-bg");
    const url = "assets/bg/b105402.webp";
    const loaded = backdrops().find((img) => img.src === url);
    expect(loaded?.onload).toBeTypeOf("function");
    expect(backdrops().some((img) => img.src === "assets/bg/b105400.webp")).toBe(false);

    env.save.position.event = 2149;
    env.render();
    loaded!.onload?.();
    expect(backdrops().some((img) => img.src === url)).toBe(false);
    stepForward(env.hooks);
    await vi.advanceTimersByTimeAsync(4100);
    expect(env.save.position.event).toBe(2151);
    expect(backdrops().some((img) => img.src === url)).toBe(true);
  });

  it.runIf(!!corpus)("settles split sprite fades and waits on click at 3906:773", async () => {
    // At ev 772, the split hides slot 19 over 15 ticks, waits 20 ticks,
    // then changes slot 10 and waits another 120 ticks before dialogue.
    const env = await setupReaderEnv({
      ...splitScene("3906", 771),
      manifest: { images: {
        "tak026109.tga": "char/tak026109.webp",
        "tak026107.tga": "char/tak026107.webp",
        "tom031012.tga": "char/tom031012.webp",
      } },
    });
    activeCleanup = env.cleanup;
    env.render();
    const stage = env.root.querySelector("#stage")!;
    const plate = env.root.querySelector("#textplate")!;
    const sprite = (id: number) => stage.querySelector(`:scope > img.stage-spr[data-id="${id}"]`);
    expect(sprite(19)?.getAttribute("src")).toBe("assets/char/tom031012.webp");
    expect(sprite(10)?.getAttribute("src")).toBe("assets/char/tak026109.webp");

    stepForward(env.hooks);
    expect(env.save.position.event).toBe(773);
    const outgoing = stage.querySelector(":scope > img.stage-spr-outgoing");
    expect(outgoing?.getAttribute("src")).toBe("assets/char/tom031012.webp");
    expect(outgoing?.style.transition).toBe("opacity 250ms ease");
    expect(sprite(19)).toBeNull();
    expect(sprite(10)?.getAttribute("src")).toBe("assets/char/tak026109.webp");
    vi.advanceTimersByTime(100);
    expect(plate.classList.contains("transition-hidden")).toBe(true);
    expect(outgoing?.isConnected).toBe(true);

    env.root.dispatch("click", { target: stage });
    expect(plate.classList.contains("transition-hidden")).toBe(false);
    expect(outgoing?.isConnected).toBe(false);
    expect(sprite(10)?.getAttribute("src")).toBe("assets/char/tak026107.webp");
    vi.advanceTimersByTime(2500);
    expect(env.save.position.event).toBe(773);
    expect(sprite(19)).toBeNull();
    expect(sprite(10)?.getAttribute("src")).toBe("assets/char/tak026107.webp");

    env.save.position.event = 771;
    env.render();
    expect(sprite(19)?.getAttribute("src")).toBe("assets/char/tom031012.webp");
    expect(stage.querySelector(":scope > img.stage-spr-outgoing")).toBeNull();
  });

  it.runIf(!!corpus)("starts, fades out, and restores the split ambient bed at 3904:322–326", async () => {
    const env = await setupReaderEnv({
      ...splitScene("3904", 320),
      manifest: { sfx: { "SE_3002.wav": "sfx/SE_3002.wav" } },
    });
    activeCleanup = env.cleanup;
    const bed = () => env.createdAudios.find((a) => a.src === "assets/sfx/SE_3002.wav");
    env.render();
    expect(bed()).toBeUndefined();
    stepForward(env.hooks);
    expect(env.save.position.event).toBe(322);
    // 3904_2's restored native entry prelude (bakClear 2500 + wait 60/90/90)
    // runs at ev 321 before SE_3002 starts.
    expect(bed()).toBeUndefined();
    vi.advanceTimersByTime(6499);
    expect(bed()).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(bed()?.loop).toBe(true);
    expect(bed()?.play).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(500);
    expect(bed()?.volume).toBeGreaterThan(0);
    expect(bed()?.volume).toBeLessThan(40 / 255);
    env.render();
    expect(bed()?.play).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(3700);
    expect(bed()?.volume).toBeCloseTo(40 / 255, 3);

    stepForward(env.hooks);
    stepForward(env.hooks);
    stepForward(env.hooks);
    expect(env.save.position.event).toBe(326);
    const fading = bed();
    expect(fading?.dataset.stopAfterFade).toBe("1");
    vi.advanceTimersByTime(1000);
    expect(fading?.volume).toBeGreaterThan(0);
    expect(fading?.volume).toBeLessThan(40 / 255);
    env.render();
    vi.advanceTimersByTime(1050);
    expect(fading?.paused).toBe(true);
    expect(bed()).toBeUndefined();

    env.save.position.event = 322;
    env.render();
    expect(bed()?.volume).toBeCloseTo(40 / 255, 3);
    env.save.position.event = 320;
    env.render();
    vi.advanceTimersByTime(2100);
    expect(bed()).toBeUndefined();
  });

  it.runIf(!!corpus)("preserves the split ambient volume ramp on a same-line render at 2031:1793", async () => {
    const env = await setupReaderEnv({
      ...splitScene("2031", 1791),
      manifest: { sfx: { "SE_8429.wav": "sfx/SE_8429.wav" } },
    });
    activeCleanup = env.cleanup;
    env.render();
    const bed = env.createdAudios.find((a) => a.src === "assets/sfx/SE_8429.wav");
    expect(bed?.volume).toBeCloseTo(70 / 255, 3);
    stepForward(env.hooks);
    expect(env.save.position.event).toBe(1793);
    vi.advanceTimersByTime(1500);
    expect(bed!.volume).toBeCloseTo(45 / 255, 2);
    const midway = bed!.volume;
    env.render();
    expect(bed!.volume).toBe(midway);
    vi.advanceTimersByTime(1550);
    expect(bed!.volume).toBeCloseTo(20 / 255, 3);
    expect(bed!.play).toHaveBeenCalledTimes(1);
  });

  it.runIf(!!corpus).each(["finish", "click", "skip", "menu", "quick load"] as const)(
    "handles packed split ambience and WaitSE at 1006:1389 on %s",
    async (action) => {
      let resolveAudio!: (response: Response) => void;
      const packed = new Promise<Response>((resolve) => { resolveAudio = resolve; });
      const fetchImpl = vi.fn(() => packed);
      const env = await setupReaderEnv({
        ...splitScene("1006", 1387),
        manifest: { sfx: { "ic-SE_1001.WAV": "sfx/ic.vpk#0-8:wav" } },
        fetchImpl,
      });
      activeCleanup = env.cleanup;
      // Exercise the reader's Q.Load control with the real storage round-trip
      // and the same reader resets used by main's save-load path.
      if (action === "quick load") {
        expect(writeQuicksave(localStorage, newSave("loaded", { script: "1006", event: 1391 }))).toBe(true);
        env.hooks.quickLoad = () => {
          env.hooks.save = readQuicksave(localStorage)!;
          resetSkip();
          resetPaintState();
          resetAudioCursors();
          env.render();
        };
      }

      env.render();
      const plate = env.root.querySelector("#textplate")!;
      const stage = env.root.querySelector("#stage")!;
      stepForward(env.hooks);
      expect(env.save.position.event).toBe(1389);
      await vi.advanceTimersByTimeAsync(1050);
      expect(plate.classList.contains("transition-hidden")).toBe(true);
      expect(isAmbChannelActive(0)).toBe(true);
      expect(fetchImpl).toHaveBeenCalledWith("assets/sfx/ic.vpk", expect.objectContaining({
        headers: { Range: "bytes=0-7" },
      }));

      if (action === "finish") {
        env.hooks.settings.autoDelay = 100;
        env.render();
        env.root.querySelector('[data-act="hide"]')!.dispatch("click");
        env.root.dispatch("click", { target: stage });
        vi.advanceTimersByTime(150);
        expect(env.save.position.event).toBe(1389);
        expect(plate.classList.contains("transition-hidden")).toBe(true);
      } else if (action === "click") {
        env.root.dispatch("click", { target: stage });
      } else if (action === "skip") {
        setSkipping(true);
        setSkipping(false);
      } else if (action === "menu") {
        pauseReader();
        setReaderLive(false);
      } else {
        env.root.querySelector('[data-quick="load"]')!.dispatch("click");
      }

      resolveAudio({ status: 206, arrayBuffer: async () => new Uint8Array(8).buffer } as Response);
      await vi.advanceTimersByTimeAsync(0);
      if (action === "menu") {
        expect(isAmbChannelActive(0)).toBe(false);
        expect(env.createdAudios.some((a) => a.src.startsWith("blob:"))).toBe(false);
        setReaderLive(true);
        env.render();
      }
      if (action === "finish") {
        const oneShot = env.createdAudios.find((a) => a.src.startsWith("blob:"));
        expect(oneShot?.play).toHaveBeenCalledTimes(1);
        expect(plate.classList.contains("transition-hidden")).toBe(true);
        oneShot!.onended?.();
        expect(plate.classList.contains("transition-hidden")).toBe(false);
        vi.advanceTimersByTime(110);
        expect(env.save.position.event).toBe(1391);
      } else {
        await vi.advanceTimersByTimeAsync(12_100);
        expect(env.createdAudios.some((a) => a.src.startsWith("blob:"))).toBe(false);
        expect(plate.classList.contains("transition-hidden")).toBe(false);
        expect(env.hooks.save.position.event).toBe(action === "quick load" ? 1391 : 1389);
      }
      expect(isAmbChannelActive(0)).toBe(false);
    },
  );

  it("executes same-phase play + WaitSE (1002:678) including packed .vpk URLs before revealing dialogue", async () => {
    let resolveVpk!: (res: Response) => void;
    const vpkPromise = new Promise<Response>((r) => { resolveVpk = r; });
    const env = await setupReaderEnv({
      scenarios: [{
        script: "1002",
        tokens: 2,
        warnings: [],
        events: [
          { t: "narrate", text: "Line zero" },
          { t: "narrate", text: "After SE 8163" },
        ],
      }],
      bnr: {
        "1002": [
          { ev: 1, amb: { ch: 0, se: 8163, vol: 255, loop: false }, conf: "high" },
          { ev: 1, ambWait: 0, conf: "high" },
        ],
      },
      manifest: {
        sfx: { "ic/SE_8163.wav": "sfx/ic.vpk#0-8:wav" },
      },
      fetchImpl: () => vpkPromise,
    });
    activeCleanup = env.cleanup;

    env.render();
    const plate = env.root.querySelector("#textplate")!;
    const box = env.root.querySelector("#textbox")!;
    expect(box.innerHTML).toContain("Line zero");

    // Step forward into play+WaitSE: must enter transition instead of bypassing
    // via onlyIdleAmbWait, even before the packed .vpk blob resolves.
    stepForward(env.hooks);
    expect(env.save.position.event).toBe(1);
    expect(plate.classList.contains("transition-hidden")).toBe(true);
    expect(box.innerHTML).toBe("");
    expect(isAmbChannelActive(0)).toBe(true);

    // Resolve the packed .vpk Range fetch: audio begins playing, still waiting.
    resolveVpk({ ok: true, status: 206, arrayBuffer: async () => new Uint8Array(8).buffer } as Response);
    await vi.advanceTimersByTimeAsync(0);
    expect(env.createdAudios.length).toBe(1);
    expect(env.createdAudios[0]!.play).toHaveBeenCalled();
    expect(plate.classList.contains("transition-hidden")).toBe(true);

    // Finish playback -> transition completes and reveals the line.
    env.createdAudios[0]!.onended?.();
    expect(plate.classList.contains("transition-hidden")).toBe(false);
    expect(box.innerHTML).toContain("After SE 8163");
  });

  it("does not let Auto + hide/reveal text abandon an active transition or skip the destination line", async () => {
    const env = await setupReaderEnv({
      scenarios: [{
        script: "1002",
        tokens: 3,
        warnings: [],
        events: [
          { t: "narrate", text: "Line zero" },
          { t: "narrate", text: "Target line" },
          { t: "narrate", text: "Line two" },
        ],
      }],
      bnr: {
        "1002": [
          { ev: 1, wait: 240, conf: "high" }, // 4000 ms
        ],
      },
      settings: { autoDelay: 100 },
    });
    activeCleanup = env.cleanup;

    env.render();
    stepForward(env.hooks);
    expect(env.save.position.event).toBe(1);
    const plate = env.root.querySelector("#textplate")!;
    const box = env.root.querySelector("#textbox")!;
    expect(plate.classList.contains("transition-hidden")).toBe(true);

    // Hide text via HUD button, then reveal via clicking the reader while Auto is enabled.
    const reader = env.root.querySelector(".reader")!;
    const hideBtn = env.root.querySelector('[data-act="hide"]')!;
    hideBtn.dispatch("click");
    expect(reader.classList.contains("text-hidden")).toBe(true);
    env.root.dispatch("click", { target: env.root.querySelector("#stage") });
    expect(reader.classList.contains("text-hidden")).toBe(false);
    // Even calling stepForward directly must remain guarded while transitioning.
    stepForward(env.hooks);

    vi.advanceTimersByTime(1500);
    expect(env.save.position.event).toBe(1);
    expect(plate.classList.contains("transition-hidden")).toBe(true);

    // Complete the 4000ms wait (t=4050ms, just before the 100ms autoDelay):
    // lands cleanly on "Target line" (ev 1) instead of skipping ahead.
    vi.advanceTimersByTime(2550);
    expect(env.save.position.event).toBe(1);
    expect(plate.classList.contains("transition-hidden")).toBe(false);
    expect(box.innerHTML).toContain("Target line");

    // Auto then resumes normally after the transition completes.
    vi.advanceTimersByTime(100);
    expect(env.save.position.event).toBe(2);
  });

  it("preserves inline BGM gain ramps and stop fade-outs across the final render and same-line re-renders", async () => {
    const env = await setupReaderEnv({
      scenarios: [{
        script: "1002",
        tokens: 3,
        warnings: [],
        events: [
          { t: "narrate", text: "Line zero" },
          { t: "narrate", text: "Restored line" },
          { t: "narrate", text: "Fadeout stop line" },
        ],
      }],
      bnr: {
        "1002": [
          { ev: 0, bgm: { track: 3, fade: -2 }, conf: "high" },
          // 1002:201 shape: duck to 0, hold 1s, restore to 255 over 2s on final phase
          { ev: 1, bgm: { vol: 0, fade: 30, fadeMs: 500 }, conf: "high" },
          { ev: 1, wait: 60, conf: "high" },
          { ev: 1, bgm: { vol: 255, fade: 120, fadeMs: 2000 }, conf: "high" },
          // Stop-only fade-out with a shorter wait before dialogue appears
          { ev: 2, bgm: { stop: true, fade: 240, fadeMs: 4000 }, conf: "high" },
          { ev: 2, wait: 60, conf: "high" },
        ],
      },
      bgm: {
        "1002": [
          { ev: 0, track: 3, fade: -2 },
          { ev: 1, vol: 0, fade: 30 },
          { ev: 1, vol: 255, fade: 120 },
          { ev: 2, stop: true, fade: 240 },
        ],
      },
      manifest: {
        bgm: { "ic/BGM_003.ogg": "bgm/BGM_003.ogg" },
      },
    });
    activeCleanup = env.cleanup;

    env.render();
    expect(env.bgmAudio.dataset.cue).toBe("assets/bgm/BGM_003.ogg");

    // Step to ev 1: phase 0 ducks to 0 over 500ms while waiting 1000ms.
    stepForward(env.hooks);
    vi.advanceTimersByTime(1000);
    // Final phase starts 2000ms restore to 1.0 and hands off to final renderReader.
    // Volume must NOT have snapped to 1.0 immediately!
    expect(env.bgmAudio.volume).toBeLessThan(0.25);

    // Same-line re-render midway through the 2s ramp must preserve the ramp.
    vi.advanceTimersByTime(500);
    const midVol = env.bgmAudio.volume;
    expect(midVol).toBeGreaterThan(0.1);
    expect(midVol).toBeLessThan(0.75);
    env.render();
    expect(env.bgmAudio.volume).toBeLessThan(0.75);

    // Finish the 2s ramp -> reaches full volume.
    vi.advanceTimersByTime(1700);
    expect(env.bgmAudio.volume).toBeCloseTo(1, 2);

    // Step to ev 2: 4000ms stop fade with 1000ms wait -> at t=1000ms line reveals
    // while BGM is still fading out (must NOT be prematurely released).
    stepForward(env.hooks);
    vi.advanceTimersByTime(1000);
    expect(env.root.querySelector("#textbox")!.innerHTML).toContain("Fadeout stop line");
    expect(env.bgmAudio.dataset.stopCue).toBeTruthy();
    expect(env.bgmAudio.src).toBe("assets/bgm/BGM_003.ogg");
    expect(env.bgmAudio.volume).toBeGreaterThan(0.4);

    // Finish the remaining 3000ms of the fade-out -> audio is released cleanly.
    vi.advanceTimersByTime(3200);
    expect(env.bgmAudio.src).toBe("");
    expect(env.bgmAudio.dataset.stopCue).toBeUndefined();
  });

  it("applies phased scene colour and weather in their own phases (not upfront or only at end)", async () => {
    const env = await setupReaderEnv({
      scenarios: [{
        script: "1001",
        tokens: 2,
        warnings: [],
        events: [
          { t: "narrate", text: "Before" },
          { t: "narrate", text: "After tint and snow" },
        ],
      }],
      bnr: {
        "1001": [
          { ev: 1, layer: "bak", clear: true, fadeMs: 0, conf: "high" },
          { ev: 1, wait: 60, conf: "high" }, // Phase 0: 1000ms wait before tint
          { ev: 1, colour: { frames: 30, returnFrames: null, rgb: [255, 255, 255, 255, 255, 255] }, conf: "high" }, // Phase 1: 500ms colour ramp
          { ev: 1, weather: { mode: 0, count: 80 }, conf: "high" }, // Phase 2: weather + dialogue
        ],
      },
    });
    activeCleanup = env.cleanup;

    env.render();
    stepForward(env.hooks);

    // Phase 0 (t=0): colour must still be neutral and weather layer must remain hidden.
    const bgMatrix = env.createdSvgs.find((s) => s.id === "wa2-scene-colour-background")?.children[0];
    expect(bgMatrix?.getAttribute("values")).toContain("1 0 0 0 0");
    expect(env.root.querySelector(".weather-layer")?.hidden ?? true).toBe(true);

    // Advance 1000ms -> Phase 1 starts blocking colour ramp (30 frames @ 60Hz = 500ms).
    vi.advanceTimersByTime(1000);
    expect(env.root.querySelector("#textplate")!.classList.contains("transition-hidden")).toBe(true);
    expect(env.root.querySelector(".weather-layer")?.hidden ?? true).toBe(true);

    // Complete 30 frames of colour ramp -> Phase 2 applies weather and shows dialogue.
    vi.advanceTimersByTime(600);
    expect(env.root.querySelector("#textplate")!.classList.contains("transition-hidden")).toBe(false);
    expect(env.root.querySelector("#textbox")!.innerHTML).toContain("After tint and snow");
    expect(env.root.querySelector(".weather-layer")?.hidden).toBe(false);
  });

  it("awaits slow blocking image onload before starting fade wait, and does not double-wait bgAsync", async () => {
    const env = await setupReaderEnv({
      scenarios: [{
        script: "2001",
        tokens: 3,
        warnings: [],
        events: [
          { t: "narrate", text: "Start" },
          { t: "narrate", text: "After blocking bg" },
          { t: "narrate", text: "After async bg" },
        ],
      }],
      bnr: {
        "2001": [
          // Blocking 2000ms backdrop + follow-up sprite
          { ev: 1, layer: "bak", stems: ["100600"], fadeMs: 2000, conf: "high" },
          { ev: 1, spr: { id: 1, stem: "kaz001101", pos: 1 }, conf: "high" },
          // Extended async backdrop (2001:5) with 2000ms fade + Wait(150)=2500ms
          { ev: 2, layer: "bak", stems: ["100820"], fadeMs: 2000, bgAsync: true, conf: "high" },
          { ev: 2, wait: 150, conf: "high" },
        ],
      },
      manifest: {
        images: {
          "b100600.tga": "bg/b100600.webp",
          "b100820.tga": "bg/b100820.webp",
        },
      },
    });
    activeCleanup = env.cleanup;

    env.render();
    const plate = env.root.querySelector("#textplate")!;
    const box = env.root.querySelector("#textbox")!;

    // Blocking backdrop: cold fetch takes 1500ms before onload fires.
    stepForward(env.hooks);
    expect(plate.classList.contains("transition-hidden")).toBe(true);
    const bg1 = env.createdImages.find((img) => img.dataset.cur === "assets/bg/b100600.webp")!;
    expect(bg1).toBeTruthy();

    vi.advanceTimersByTime(1500);
    // Still waiting for image load — fade timer has NOT started yet!
    expect(plate.classList.contains("transition-hidden")).toBe(true);

    bg1.complete = true;
    bg1.naturalWidth = 1280;
    bg1.naturalHeight = 720;
    bg1.onload?.();

    // 1900ms after onload: still in the 2000ms dissolve.
    vi.advanceTimersByTime(1900);
    expect(plate.classList.contains("transition-hidden")).toBe(true);

    // 2000ms after onload: completes and reveals dialogue.
    vi.advanceTimersByTime(150);
    expect(plate.classList.contains("transition-hidden")).toBe(false);
    expect(box.innerHTML).toContain("After blocking bg");

    // Now test bgAsync (2001:5): 200ms load + 2500ms Wait(150), NOT +2000ms fade!
    stepForward(env.hooks);
    expect(plate.classList.contains("transition-hidden")).toBe(true);
    const bg2 = env.createdImages.find((img) => img.dataset.cur === "assets/bg/b100820.webp")!;
    vi.advanceTimersByTime(200);
    bg2.complete = true;
    bg2.naturalWidth = 1280;
    bg2.naturalHeight = 720;
    bg2.onload?.();

    vi.advanceTimersByTime(2400);
    expect(plate.classList.contains("transition-hidden")).toBe(true);
    vi.advanceTimersByTime(150);
    expect(plate.classList.contains("transition-hidden")).toBe(false);
    expect(box.innerHTML).toContain("After async bg");
  });

  it.runIf(corpus && existsSync(join(corpus, "translations/jp/scripts/index.json")))(
    "gates the JP opening on first watch and records its native flag only on completion",
    async () => {
      const sc = readCorpus<Scenario>("translations/jp/scripts/1001.json");
      const env = await setupReaderEnv({
        scenarios: [sc],
        bnr: {},
        manifest: { movies: { mv010: "movie/mv010.mp4" } },
      });
      activeCleanup = env.cleanup;
      const seen = new Set<number>();
      env.hooks.movieSeen = flag => seen.has(flag);
      env.hooks.onMovieComplete = flag => seen.add(flag);
      env.render();
      expect(openedMovies[0]).toMatchObject({ id: "mv01", canSkip: false });
      openedMovies[0]!.finish(false);
      expect(seen.size).toBe(0);
      env.save.position = { script: "1001", event: 0 };
      env.render();
      expect(openedMovies[1]?.canSkip).toBe(false);
      openedMovies[1]!.finish(true);
      expect([...seen]).toEqual([201]);
      env.save.position = { script: "1001", event: 0 };
      env.render();
      expect(openedMovies[2]?.canSkip).toBe(true);
    },
  );

  it("runs post-movie Wait(240) between consecutive movies (1013 mv08 -> mv09)", async () => {
    const env = await setupReaderEnv({
      scenarios: [{
        script: "1013",
        tokens: 4,
        warnings: [],
        events: [
          { t: "narrate", text: "Intro" },
          { t: "movie", id: "mv08" },
          { t: "movie", id: "mv09" },
          { t: "narrate", text: "After both films" },
        ],
      }],
      bnr: {
        "1013": [
          // Post-mv08 wait anchored at ev 2 (mv09) thanks to (4,193) boundary
          { ev: 2, wait: 240, conf: "high" },
        ],
      },
      manifest: {
        movies: { mv080: "movie/mv080.mp4", mv090: "movie/mv090.mp4" },
      },
    });
    activeCleanup = env.cleanup;

    env.render();
    stepForward(env.hooks);
    // mv08 opens immediately with zero wait before it.
    expect(openedMovies.map((m) => m.id)).toEqual(["mv08"]);
    expect(openedMovies[0]?.canSkip).toBe(true); // Legacy pack without flags.

    // mv08 finishes -> advances to ev 2 (mv09), which MUST run the 4000ms wait first!
    openedMovies[0]!.finish(true);
    expect(env.save.position.event).toBe(2);
    expect(openedMovies.map((m) => m.id)).toEqual(["mv08"]);

    vi.advanceTimersByTime(3900);
    expect(openedMovies.map((m) => m.id)).toEqual(["mv08"]);

    vi.advanceTimersByTime(150);
    expect(openedMovies.map((m) => m.id)).toEqual(["mv08", "mv09"]);
  });

  it("cancels inherited one-shots and pending packed .vpk audio on menu pauseReader() settlement", async () => {
    let resolvePendingVpk!: (res: Response) => void;
    const pendingVpk = new Promise<Response>((r) => { resolvePendingVpk = r; });
    const env = await setupReaderEnv({
      scenarios: [{
        script: "1002",
        tokens: 2,
        warnings: [],
        events: [
          { t: "narrate", text: "Roll call starts" },
          { t: "narrate", text: "Next line" },
        ],
      }],
      bnr: {
        "1002": [
          // Inherited one-shot on ch 2 from ev 0
          { ev: 0, amb: { ch: 2, se: 9763, vol: 255, loop: false }, conf: "high" },
          // ev 1 starts pending packed .vpk one-shot on ch 0, waits, then stops ch 2
          { ev: 1, amb: { ch: 0, se: 2900, vol: 255, loop: false }, conf: "high" },
          { ev: 1, wait: 180, conf: "high" },
          { ev: 1, ambStop: 2, conf: "high" },
        ],
      },
      manifest: {
        sfx: {
          "ic/SE_9763.wav": "sfx/SE_9763.wav",
          "ic/SE_2900.wav": "sfx/ic.vpk#0-8:wav",
        },
      },
      fetchImpl: () => pendingVpk,
    });
    activeCleanup = env.cleanup;

    env.render();
    expect(isAmbChannelActive(2)).toBe(true);
    const inheritedAudio = env.createdAudios[0]!;

    // Enter transition on ev 1: starts pending .vpk on ch 0 and waits 3000ms.
    stepForward(env.hooks);
    expect(isAmbChannelActive(0)).toBe(true);

    // Open menu (pauseReader) mid-transition: must stop inherited ch 2 AND
    // invalidate pending .vpk ch 0.
    pauseReader();
    expect(isAmbChannelActive(2)).toBe(false);
    expect(inheritedAudio.pause).toHaveBeenCalled();
    expect(isAmbChannelActive(0)).toBe(false);

    // Late resolution of the cancelled .vpk fetch must NOT create or play audio.
    const countBefore = env.createdAudios.length;
    resolvePendingVpk({ ok: true, status: 206, arrayBuffer: async () => new Uint8Array(8).buffer } as Response);
    await vi.advanceTimersByTimeAsync(0);
    expect(env.createdAudios.length).toBe(countBefore);
  });

  it("cancels inherited one-shots and settles destination loops on click settlement", async () => {
    const env = await setupReaderEnv({
      scenarios: [{
        script: "1002",
        tokens: 2,
        warnings: [],
        events: [
          { t: "narrate", text: "Line zero" },
          { t: "narrate", text: "Settled by click" },
        ],
      }],
      bnr: {
        "1002": [
          { ev: 0, amb: { ch: 2, se: 9763, vol: 255, loop: false }, conf: "high" },
          { ev: 1, wait: 240, conf: "high" },
          { ev: 1, ambStop: 2, conf: "high" },
          { ev: 1, amb: { ch: 1, se: 9001, vol: 200, loop: true }, conf: "high" },
        ],
      },
      manifest: {
        sfx: {
          "ic/SE_9763.wav": "sfx/SE_9763.wav",
          "ic/SE_9001.wav": "sfx/SE_9001.wav",
        },
      },
    });
    activeCleanup = env.cleanup;

    env.render();
    expect(isAmbChannelActive(2)).toBe(true);
    const inheritedAudio = env.createdAudios[0]!;

    stepForward(env.hooks);
    expect(env.root.querySelector("#textplate")!.classList.contains("transition-hidden")).toBe(true);

    // Click stage to settle early: inherited ch 2 stops, destination loop ch 1 starts, text reveals.
    env.root.dispatch("click", { target: env.root.querySelector("#stage") });
    expect(isAmbChannelActive(2)).toBe(false);
    expect(inheritedAudio.pause).toHaveBeenCalled();
    expect(env.root.querySelector("#textplate")!.classList.contains("transition-hidden")).toBe(false);
    expect(env.root.querySelector("#textbox")!.innerHTML).toContain("Settled by click");
    const loopAudio = env.createdAudios.find((a) => a.dataset.cur === "assets/sfx/SE_9001.wav");
    expect(loopAudio?.loop).toBe(true);
    expect(loopAudio?.play).toHaveBeenCalled();
  });

  it("honors uninterruptible Wait (2010 arg2!=0) under Skip and fires legacy bgm.json on phase 0", async () => {
    const env = await setupReaderEnv({
      scenarios: [{
        script: "2010",
        tokens: 2,
        warnings: [],
        events: [
          { t: "narrate", text: "Before uninterruptible wait" },
          { t: "narrate", text: "After uninterruptible wait" },
        ],
      }],
      // Legacy pack: NO inline `bgm` records in BNR, only bgm.json cues!
      bnr: {
        "2010": [
          { ev: 1, wait: 120, waitUninterruptible: true, conf: "high" }, // 2000ms
        ],
      },
      bgm: {
        "2010": [
          { ev: 1, track: 14 },
        ],
      },
      manifest: {
        bgm: { "BGM_014.ogg": "bgm/BGM_014.ogg" },
      },
    });
    activeCleanup = env.cleanup;

    env.render();
    stepForward(env.hooks);
    const plate = env.root.querySelector("#textplate")!;
    // Legacy pack without inline bgm must start bgm.json track 14 immediately on Phase 0.
    expect(env.bgmAudio.dataset.cue).toBe("assets/bgm/BGM_014.ogg");
    expect(plate.classList.contains("transition-hidden")).toBe(true);

    // Activating Skip must NOT bypass the uninterruptible wait!
    setSkipping(true);
    vi.advanceTimersByTime(1000);
    expect(plate.classList.contains("transition-hidden")).toBe(true);

    // Completes after the full 2000ms wait.
    vi.advanceTimersByTime(1100);
    expect(plate.classList.contains("transition-hidden")).toBe(false);
    expect(env.root.querySelector("#textbox")!.innerHTML).toContain("After uninterruptible wait");
  });

  it("evaluates mask wipe parameters, zoom/bounce 14, slides 16..19, and extended barriers in planner", () => {
    const mask = decodeMaskEffect(128 | 5 | 0x800 | 0x1000 | 0x100, 2);
    expect(mask).toEqual({ maskId: 5, maskFile: "f0005.bmp", flipX: true, flipY: true, invert: true, mode: 2 });
    expect(maskBiasAndGain(0, 3)).toEqual({ bias: -1, gain: 32 });
    expect(maskBiasAndGain(1, 0)).toEqual({ bias: 255 / 256 * 2 - 1, gain: 1 });

    // Zoom 14 bounce peaks around t=2/3 at 7/6 (>1.0) and settles at 1.0.
    expect(evaluateBackgroundEffect(14, 0)?.curScale).toBeCloseTo(0.5, 4);
    expect(evaluateBackgroundEffect(14, 2 / 3)?.curScale).toBeCloseTo(7 / 6, 4);
    expect(evaluateBackgroundEffect(14, 1)?.curScale).toBeCloseTo(1, 4);

    // Slide 16 pushes previous off downward and enters current from above.
    const slideMid = evaluateBackgroundEffect(16, 0.5)!;
    expect(slideMid.prevY).toBeGreaterThan(0);
    expect(slideMid.curY).toBeLessThan(0);
    expect(slideMid.curY).toBe(slideMid.prevY - 720);

    const slice = collectTransitionSlice([
      { ev: 1, bgCam: { kind: "pan", x: 50, y: 0, frames: 30, easing: 0 }, conf: "high" },
      { ev: 1, bgCamWait: true, conf: "high" },
      { ev: 1, vx: { ch: 2, sp: 1, key: "1001_0002", vol: 200, loop: false }, conf: "high" },
      { ev: 1, vw: { ch: 2, interruptible: false }, conf: "high" },
      { ev: 1, waitKey: true, conf: "high" },
      { ev: 1, novelHide: { hide: true, frames: 30, wait: true }, conf: "high" },
    ], 0, 1);
    const phases = planTransitionPhases(slice);
    expect(phases.map((p) => ({
      cam: !!p.waitsForCamera,
      vCh: p.waitVoiceCh,
      vStart: !!p.startsWaitedVoice,
      vUnint: !!p.waitVoiceUninterruptible,
      key: !!p.waitKey,
      ms: p.waitMs,
    }))).toEqual([
      { cam: true, vCh: undefined, vStart: false, vUnint: false, key: false, ms: 0 },
      { cam: false, vCh: 2, vStart: true, vUnint: true, key: false, ms: 0 },
      { cam: false, vCh: undefined, vStart: false, vUnint: false, key: true, ms: 0 },
      { cam: false, vCh: undefined, vStart: false, vUnint: false, key: false, ms: 500 },
    ]);
    expect(needsTransitionSequence(phases)).toBe(true);
    expect(hasUninterruptiblePhase(phases)).toBe(true);
    expect(isPhaseUninterruptible(phases[1]!)).toBe(true);
  });

  it("handles VX .vpk cancellation, VW barrier, VS locking VXV, skip loop policy, and vols/allVol scaling", async () => {
    let resolveVpk!: (res: Response) => void;
    const deferredFetch = new Promise<Response>((r) => { resolveVpk = r; });
    const env = await setupReaderEnv({
      scenarios: [{
        script: "1002",
        tokens: 4,
        warnings: [],
        events: [
          { t: "say", speaker: "A", text: "Line zero" },
          { t: "narrate", text: "After VW voice barrier" },
          { t: "narrate", text: "Loop voice stays alive while skipping" },
          { t: "narrate", text: "After VS" },
        ],
      }],
      bnr: {
        "1002": [
          { ev: 1, vx: { ch: 2, sp: 1, key: "1002_0001", vol: 255, loop: false }, conf: "high" },
          { ev: 1, vw: { ch: 2, interruptible: true }, conf: "high" },
          { ev: 2, vx: { ch: 1, sp: 1, key: "1002_0002", vol: 200, loop: true }, conf: "high" },
          { ev: 3, vs: { ch: 1, fadeMs: 120 }, conf: "high" },
          // VS fade must lock channel 1 against a later VXV raise
          { ev: 3, vxv: { ch: 1, vol: 255, fadeMs: 0 }, conf: "high" },
        ],
      },
      manifest: {
        voices: {
          "1002_0000": "voice/1002_0000.ogg",
          "1002_0001": "voice/pack.vpk#0-8:ogg",
          "ic/1002_0002": "voice/1002_0002.ogg",
        },
      },
      voiceLookup: (_s, ev) => (ev === 0 ? "1002_0000" : null),
      voiceVolLookup: (_s, ev) => (ev === 0 ? 128 : undefined),
      fetchImpl: () => deferredFetch,
      settings: { voiceVol: 0.8, allVol: 0.5 },
    });
    activeCleanup = env.cleanup;

    env.render();
    // Main dialogue volume: allVol (0.5) * voiceVol (0.8) * (vols 128 / 256) = 0.2.
    expect(env.voiceAudio.volume).toBeCloseTo(0.2, 5);
    applyVoiceVolume(0.25);
    expect(env.voiceAudio.volume).toBeCloseTo(0.125, 5);

    // Step forward into VX(ch=2, .vpk#...) + VW(2): blocks until resolved + ended.
    stepForward(env.hooks);
    expect(isVoiceChannelActive(2)).toBe(true);
    expect(env.root.querySelector("#textplate")!.classList.contains("transition-hidden")).toBe(true);

    // Pause before slow .vpk resolves: cancels ch 2 and stale blob never plays!
    pauseReader();
    expect(isVoiceChannelActive(2)).toBe(false);
    resolveVpk({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) } as Response);
    await Promise.resolve();
    await Promise.resolve();
    expect(env.createdAudios.some((a) => a.dataset.vch === "2")).toBe(false);

    // Next under Skip: loop:true on ch 1 stays audible, while loop:false would stay mute!
    setSkipping(true);
    env.hooks.save.position.event = 2;
    env.render();
    const loopAudio = env.createdAudios.find((a) => a.dataset.vch === "1");
    expect(loopAudio?.loop).toBe(true);
    expect(loopAudio?.play).toHaveBeenCalled();

    // Advance to ev 3: VS fade locks ch 1 out from VXV raise, then completes and stops ch 1.
    setSkipping(false);
    stepForward(env.hooks);
    expect(loopAudio?.dataset.fadeTarget).toBe("0");
    vi.advanceTimersByTime(160);
    expect(loopAudio?.pause).toHaveBeenCalled();
  });

  it("drives 60 Hz camera WSZ, slide transitions, effct/auto-LUTs, K waitKey, NB, DemoMode, and movie quality", async () => {
    const env = await setupReaderEnv({
      scenarios: [{
        script: "1010",
        tokens: 5,
        warnings: [],
        events: [
          { t: "narrate", text: "Camera & LUT intro" },
          { t: "narrate", text: "After WSZ + K" },
          { t: "say", speaker: "S", text: "Demo mode line" },
          { t: "narrate", text: "Next after demo auto" },
          { t: "movie", id: "mv01", movieFlag: 200, movieFlagConf: "high" },
        ],
      }],
      bnr: {
        "1010": [
          { ev: 0, effct: { file: "sepia", selector: 1 }, conf: "high" },
          { ev: 0, tod: 1, layer: "bak", stems: ["001201"], conf: "high" },
          { ev: 0, spr: { id: 1, stem: "kaz001101", pos: 1 }, conf: "high" },
          { ev: 0, bmp: { id: 5, file: "phone.tga", z: 2, independent: true }, conf: "high" },
          { ev: 0, shake: { type: 12, strength: 20, frames: 0, direction: 1, speed: 4096 }, conf: "high" },
          { ev: 1, layer: "bak", stems: ["001202"], fadeMs: 300, effect: 16, conf: "high" },
          { ev: 1, bgCam: { kind: "pan", x: 120, y: 0, frames: 4, easing: 0 }, conf: "high" },
          { ev: 1, bgCamWait: true, conf: "high" },
          { ev: 1, waitKey: true, conf: "high" },
          { ev: 1, shakeStop: true, conf: "high" },
          { ev: 2, novel: true, conf: "high" },
          { ev: 2, novelHide: { hide: true, frames: 12 }, conf: "high" },
          { ev: 2, demoMode: { mode: 1, ticks: 0 }, conf: "high" },
          { ev: 3, novelHide: { hide: false, frames: 0 }, demoMode: { mode: 0, ticks: 0 }, conf: "high" },
        ],
      },
      manifest: {
        images: {
          "b001201.tga": "bg/b001201.png",
          "b001202.tga": "bg/b001202.png",
          "kaz001101.tga": "spr/kaz001101.png",
          "phone.tga": "bmp/phone.png",
        },
        movies: {
          mv010: "movie/mv010.mp4",
          mv012: "movie/mv012.mp4",
        },
        subtitles: {
          mv012: "subs/mv012.vtt",
        },
      },
      luts: { sepia: true, b001201: true },
      settings: { allVol: 0.5, bgmVol: 0.8, movieQuality: 2 },
    });
    activeCleanup = env.cleanup;

    env.render();
    const bgImg = env.root.querySelector("#stage > img.stage-bg")!;
    const sprImg = env.root.querySelector("#stage > img.stage-spr")!;
    expect(bgImg.style.filter).toContain("wa2lut-sepia");
    expect(sprImg.style.filter).toContain("wa2lut-b001201");
    // BMP-5 independent overlay mounts onto `.reader > .stage-bmp-space-fg`, outside `.stage`.
    const fgSpace = env.root.querySelector(".reader > .stage-bmp-space-fg");
    expect(fgSpace).not.toBeNull();
    expect(env.root.querySelector("#stage > .stage-bmp-space-fg")).toBeNull();

    // Forward step hits slide 16 + WSZ camera + K waitKey + StopShake.
    stepForward(env.hooks);
    expect(env.root.querySelector("#textplate")!.classList.contains("transition-hidden")).toBe(true);
    expect(env.root.querySelector("#hint")!.textContent).toContain("Loading next scene");
    const nextBg = env.createdImages.find((img) => img.src === "assets/bg/b001202.png")!;
    expect(nextBg).toBeTruthy();
    nextBg.complete = true;
    nextBg.naturalWidth = 1280;
    nextBg.naturalHeight = 720;
    nextBg.onload?.();
    // Advance slide 300ms + camera 4 frames (>67ms) -> still paused on K!
    vi.advanceTimersByTime(450);
    expect(env.root.querySelector("#hint")!.textContent).toContain("Click, Enter or Space");
    // Stage click resolves K barrier and settles onto ev 1.
    env.root.dispatch("click", { target: env.root.querySelector("#stage") });
    expect(env.root.querySelector("#textbox")!.innerHTML).toContain("After WSZ + K");

    // Step to ev 2: NB hides novel backing (while preserving open message visibility)
    // and SetDemoMode auto-advances without user autoDelay!
    stepForward(env.hooks);
    const shell = env.root.querySelector(".reader")!;
    expect(shell.classList.contains("novel-hidden")).toBe(false);
    expect(shell.classList.contains("novel-backing-hidden")).toBe(true);
    expect(shell.classList.contains("demo-mode")).toBe(true);
    vi.advanceTimersByTime(1900);
    expect(env.hooks.save.position.event).toBe(3);
    expect(shell.classList.contains("novel-hidden")).toBe(false);
    expect(shell.classList.contains("novel-backing-hidden")).toBe(false);

    // Step to ev 4 movie: selects requested movieQuality=2 (mv012) + allVol * bgmVol volume!
    stepForward(env.hooks);
    expect(openedMovies[0]).toMatchObject({
      id: "mv01",
      url: "assets/movie/mv012.mp4",
      subtitleUrl: "assets/subs/mv012.vtt",
      volume: 0.4,
    });
  });

  it("re-queries live stage-bg after zoom cancellation (H1) and settles multi-phase VFX/cam (H2)", async () => {
    const env = await setupReaderEnv({
      scenarios: [{
        script: "1020",
        tokens: 3,
        warnings: [],
        events: [
          { t: "narrate", text: "Line zero" },
          { t: "narrate", text: "Zoom line" },
          { t: "narrate", text: "Second change" },
        ],
      }],
      bnr: {
        "1020": [
          { ev: 0, layer: "bak", stems: ["000100"], conf: "high" },
          { ev: 1, layer: "bak", stems: ["000200"], fadeMs: 300, effect: 11, conf: "high" },
          { ev: 2, wait: 12, conf: "high" },
          { ev: 2, effct: { file: "sepia", selector: 0 }, conf: "high" },
          { ev: 2, bgCam: { kind: "pan", x: 140, y: 0, frames: 4, easing: 0 }, conf: "high" },
        ],
      },
      manifest: {
        images: {
          "b000100.tga": "bg/b000100.png",
          "b000200.tga": "bg/b000200.png",
          "b000300.tga": "bg/b000300.png",
        },
      },
      luts: { sepia: true },
    });
    activeCleanup = env.cleanup;
    env.render();
    const img0 = env.createdImages.find((im) => im.src === "assets/bg/b000100.png")!;
    img0.complete = true;
    img0.naturalWidth = 1280;
    img0.naturalHeight = 720;
    img0.onload?.();

    // Advance to ev 1 (effect 11 zoom): starts zoom effect keeping outgoing img0 as retired layer.
    stepForward(env.hooks);
    const img1 = env.createdImages.find((im) => im.src === "assets/bg/b000200.png")!;
    img1.complete = true;
    img1.naturalWidth = 1280;
    img1.naturalHeight = 720;
    img1.onload?.();
    vi.advanceTimersByTime(60);

    // Replace manifest image for b000200 -> simulate another backdrop cue on ev 2 after rewind/pause!
    // First test pauseReader during Wait phase of ev 2 settles phase 1 effct + bgCam (H2).
    stepForward(env.hooks);
    expect(env.root.querySelector("#textplate")!.classList.contains("transition-hidden")).toBe(true);
    pauseReader();
    env.render();
    const stageBgAfterPause = env.root.querySelector("#stage > img.stage-bg[data-active=\"1\"]")!;
    expect(stageBgAfterPause.style.filter).toContain("wa2lut-sepia");
    expect(stageBgAfterPause.style.transform).toContain("translate(-");

    // Re-test H1 directly: rapid second backdrop load while zoom effect on b000100/b000200 is live.
    env.save.position = { script: "1020", event: 0 };
    env.hooks.router = new Router([
      {
        script: "1020",
        tokens: 3,
        warnings: [],
        events: [
          { t: "narrate", text: "Line zero" },
          { t: "narrate", text: "Mid zoom" },
          { t: "image", file: "b000300.tga", layer: "bak" },
          { t: "narrate", text: "Third bg" },
        ],
      },
    ], { version: 1, nodes: [] });
    setScenarioLookup((s) => env.hooks.router.scripts.get(s));
    const h1Bnr: Record<string, BnrRec[]> = {
      "1020": [
        { ev: 0, layer: "bak", stems: ["000100"], conf: "high" },
        { ev: 1, layer: "bak", stems: ["000200"], fadeMs: 300, effect: 11, conf: "high" },
        { ev: 3, layer: "bak", stems: ["000300"], fadeMs: 300, conf: "high" },
      ],
    };
    setBnrLookup((s) => h1Bnr[s], 2);
    resetPaintState();
    env.render();
    const h0 = env.createdImages.filter((im) => im.src === "assets/bg/b000100.png").pop()!;
    h0.complete = true; h0.naturalWidth = 1280; h0.naturalHeight = 720; h0.onload?.();
    stepForward(env.hooks);
    const h1 = env.createdImages.filter((im) => im.src === "assets/bg/b000200.png").pop()!;
    h1.complete = true; h1.naturalWidth = 1280; h1.naturalHeight = 720; h1.onload?.();
    // Click to settle mid-zoom or advance to ev 3 -> triggers cancelLayerEffect("bg") inside paintBackdrop.
    stepForward(env.hooks);
    stepForward(env.hooks);
    const h2 = env.createdImages.filter((im) => im.src === "assets/bg/b000300.png").pop()!;
    expect(h2.isConnected).toBe(true);
    h2.complete = true; h2.naturalWidth = 1280; h2.naturalHeight = 720; h2.onload?.();
    expect(h2.dataset.active).toBe("1");
  });

  it("handles ch0 voice reset (H3), VW(0) waiting on dialogue (H4), Skip VX (M9), packed VXV ramp (M10), suspended loop (M11), and unvoiced gain preservation (M12)", async () => {
    let resolveCh1Vpk!: (res: Response) => void;
    let resolveCh2Vpk!: (res: Response) => void;
    let resolveCh0Vpk!: (res: Response) => void;
    const ch1Buf = new ArrayBuffer(12);
    const ch2Buf = new ArrayBuffer(12);
    const ch0Buf = new ArrayBuffer(12);
    const env = await setupReaderEnv({
      scenarios: [{
        script: "1021",
        tokens: 6,
        warnings: [],
        events: [
          { t: "say", speaker: "S", text: "Dialogue line on ch0" },
          { t: "narrate", text: "Unvoiced narration keeping ch0 gain (M12)" },
          { t: "say", speaker: "K", text: "Voice for VW0 (H4)" },
          { t: "narrate", text: "After VW0" },
          { t: "narrate", text: "Skip VX + uninterruptible VW (M9)" },
          { t: "narrate", text: "Packed VXV ramp & suspend loop (M10/M11)" },
        ],
      }],
      bnr: {
        "1021": [
          { ev: 3, vw: { ch: 0, interruptible: false }, conf: "high" },
          { ev: 4, vx: { ch: 1, key: "speech_skip", vol: 255, loop: false, sp: 0 }, conf: "high" },
          { ev: 4, vw: { ch: 1, interruptible: false }, conf: "high" },
          { ev: 5, vx: { ch: 1, key: "packed_vxv", vol: 255, loop: false, sp: 0 }, conf: "high" },
          { ev: 5, vxv: { ch: 1, vol: 64, fadeMs: 300 }, conf: "high" },
          { ev: 5, vx: { ch: 2, key: "packed_loop", vol: 255, loop: true, sp: 0 }, conf: "high" },
        ],
      },
      manifest: {
        voices: {
          "0000": "voice/ev0.ogg",
          "0002": "voice/ev2.ogg",
          "0099": "voice/packed.vpk#0-8",
          "speech_skip": "voice/speech.ogg",
          "packed_vxv": "voice/vxv.vpk#0-8",
          "packed_loop": "voice/loop.vpk#0-8",
        },
      },
      voiceLookup: (sc, ev) => (sc === "1099" ? "0099" : sc === "1021" ? (ev === 0 ? "0000" : ev === 2 ? "0002" : null) : null),
      voiceVolLookup: (_sc, ev) => (ev === 0 ? 128 : undefined),
      fetchImpl: (input) => {
        const u = String(input);
        if (u.includes("vxv.vpk")) {
          return new Promise((r) => {
            resolveCh1Vpk = () => r({ ok: true, status: 200, arrayBuffer: async () => ch1Buf } as Response);
          });
        }
        if (u.includes("loop.vpk")) {
          return new Promise((r) => {
            resolveCh2Vpk = () => r({ ok: true, status: 200, arrayBuffer: async () => ch2Buf } as Response);
          });
        }
        return new Promise((r) => {
          resolveCh0Vpk = () => r({ ok: true, status: 200, arrayBuffer: async () => ch0Buf } as Response);
        });
      },
      settings: { voiceVol: 1 },
    });
    activeCleanup = env.cleanup;

    // Ev 0: voice plays attenuated at 128/256 = 0.5 gain. Advance to unvoiced ev 1 -> gain preserved (M12)!
    env.render();
    expect(env.voiceAudio.dataset.cur).toBe("assets/voice/ev0.ogg");
    expect(env.voiceAudio.dataset.vol).toBe("0.5");
    stepForward(env.hooks);
    expect(env.hooks.save.position.event).toBe(1);
    expect(env.voiceAudio.dataset.cur).toBe("assets/voice/ev0.ogg");
    expect(env.voiceAudio.dataset.vol).toBe("0.5");

    // Test H3: resetAudioCursors stops playing ch0 AND invalidates pending packed ch0 resolution.
    resetAudioCursors();
    expect(env.voiceAudio.paused).toBe(true);
    expect(env.voiceAudio.src).toBe("");
    expect(isVoiceChannelActive(0)).toBe(false);

    // Ev 2 starts dialogue voice ch0 -> manual step to ev 3 hits VW(0) and waits (H4)!
    env.save.position = { script: "1021", event: 2 };
    env.render();
    expect(isVoiceChannelActive(0)).toBe(true);
    stepForward(env.hooks);
    expect(env.root.querySelector("#textplate")!.classList.contains("transition-hidden")).toBe(true);
    expect(isVoiceChannelActive(0)).toBe(true);
    env.voiceAudio.onended?.();
    expect(isVoiceChannelActive(0)).toBe(false);
    expect(env.root.querySelector("#textbox")!.innerHTML).toContain("After VW0");

    // Ev 4 under Skip: loop:false VX + uninterruptible VW(1) skips speech instead of starting/blocking (M9)!
    env.hooks.skip.active = true;
    const audiosBeforeM9 = env.createdAudios.length;
    stepForward(env.hooks);
    expect(env.root.querySelector("#textbox")!.innerHTML).toContain("Skip VX + uninterruptible VW");
    expect(env.createdAudios.length).toBe(audiosBeforeM9);

    // Ev 5 without Skip: packed VX ch1 gets pending VXV(64, 300ms) -> ramps from 1 to 64/255 on resolve (M10),
    // AND packed loop ch2 resolves while suspended -> defers playback until resumeAudio() (M11)!
    env.hooks.skip.active = false;
    stepForward(env.hooks);
    expect(resolveCh1Vpk).toBeTruthy();
    expect(resolveCh2Vpk).toBeTruthy();
    resolveCh1Vpk({ ok: true, status: 206, arrayBuffer: async () => ch1Buf } as Response);
    await vi.advanceTimersByTimeAsync(0);
    const ch1Audio = env.createdAudios.find((a) => a.dataset.vch === "1")!;
    expect(ch1Audio).toBeTruthy();
    expect(Number(ch1Audio.dataset.vol)).toBeCloseTo(1, 5);
    expect(Number(ch1Audio.dataset.fadeTarget)).toBeCloseTo(64 / 255, 4);
    vi.advanceTimersByTime(320);
    expect(Number(ch1Audio.dataset.vol)).toBeCloseTo(64 / 255, 3);

    suspendAudio();
    resolveCh2Vpk({ ok: true, status: 206, arrayBuffer: async () => ch2Buf } as Response);
    await vi.advanceTimersByTimeAsync(0);
    const ch2Audio = env.createdAudios.find((a) => a.dataset.vch === "2")!;
    expect(ch2Audio.paused).toBe(true);
    expect(ch2Audio.dataset.wasPlaying).toBe("1");
    resumeAudio();
    expect(ch2Audio.paused).toBe(false);

    // Packed ch0 reset safety check (H3): quick-loading to an unvoiced destination
    // while a packed ch0 voice is still resolving must not inherit old speech.
    env.hooks.router = new Router([
      {
        script: "1099",
        tokens: 1,
        warnings: [],
        events: [{ t: "say", speaker: "X", text: "Packed ch0" }],
      },
      {
        script: "1100",
        tokens: 1,
        warnings: [],
        events: [{ t: "narrate", text: "Unvoiced destination" }],
      },
    ], { version: 1, nodes: [] });
    setScenarioLookup((s) => env.hooks.router.scripts.get(s));
    env.save.position = { script: "1099", event: 0 };
    env.hooks.settings.voiceVol = 1;
    resetPaintState();
    resetAudioCursors();
    env.render();
    // Advance past gateVoice's 5000ms wait timeout so playVoice itself awaits packed resolveAudioUrl on ch0.
    vi.advanceTimersByTime(5100);
    expect(isVoiceChannelActive(0)).toBe(true);
    // Now quick-load to unvoiced "1100":0 while playVoice's packed ch0 fetch is still pending (H3).
    env.save.position = { script: "1100", event: 0 };
    resetPaintState();
    resetAudioCursors();
    env.render();
    expect(env.voiceAudio.paused).toBe(true);
    resolveCh0Vpk?.({ ok: true, status: 206, arrayBuffer: async () => ch0Buf } as Response);
    await vi.advanceTimersByTimeAsync(0);
    expect(env.voiceAudio.paused).toBe(true);
    expect(env.voiceAudio.src).toBe("");
    expect(isVoiceChannelActive(0)).toBe(false);
    stopSceneAudio();
  });

  it("preserves in-flight finite shakes across same-line renders (M4), distinguishes cleared/char-only effct (M8), paints final/timed/single-phase camera (M13-M15), and renders transformed+graded single-loop mask wipes (M6-M7)", async () => {
    const ops: { ctx: unknown; op: string; args: unknown[] }[] = [];
    const fakeMasks = new Map<string, { width: number; height: number; pixels: Uint8ClampedArray }>();
    const OrigImage = globalThis.Image;
    const createdMaskImgs: { src: string; complete: boolean; naturalWidth: number; naturalHeight: number; crossOrigin: string | null; crossOriginAtSrcAssign: string | null; onload: (() => void) | null; onerror: (() => void) | null }[] = [];
    class MockImage {
      complete = false;
      naturalWidth = 0;
      naturalHeight = 0;
      crossOrigin: string | null = null;
      crossOriginAtSrcAssign: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private _src = "";
      constructor() {
        createdMaskImgs.push(this);
      }
      get src() { return this._src; }
      set src(v: string) {
        this.crossOriginAtSrcAssign = this.crossOrigin;
        this._src = v;
        if (fakeMasks.has(v)) {
          this.complete = true;
          this.naturalWidth = 640;
          this.naturalHeight = 360;
        }
      }
    }
    vi.stubGlobal("Image", MockImage);
    vi.stubGlobal("ImageData", class FakeImageData {
      width: number;
      height: number;
      data: Uint8ClampedArray;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
        this.data = new Uint8ClampedArray(w * h * 4);
      }
    });
    fakeMasks.set("assets/mask/f0001.png", { width: 4, height: 4, pixels: new Uint8ClampedArray(640 * 360 * 4).fill(128) });

    const env = await setupReaderEnv({
      scenarios: [{
        script: "1030",
        tokens: 7,
        warnings: [],
        events: [
          { t: "filter", file: "legacy.amp" },
          { t: "narrate", text: "Start char-only effct (M8)" },
          { t: "narrate", text: "After clear effct + shake (M4/M8)" },
          { t: "narrate", text: "Nonblocking 1-frame + multi-frame cam (M13)" },
          { t: "narrate", text: "Timed wait with cam (M14)" },
          { t: "narrate", text: "Single-phase pan + WSZ (M15)" },
          { t: "narrate", text: "Masked wipe transform + cache dedup (M6/M7)" },
        ],
      }],
      bnr: {
        "1030": [
          { ev: 1, layer: "bak", stems: ["000100"], conf: "high" },
          { ev: 1, spr: { id: 1, stem: "set001100", pos: 1 }, conf: "high" },
          { ev: 1, effct: { file: "sepia", selector: 2 }, conf: "high" },
          { ev: 2, effct: { file: "", selector: 0 }, conf: "high" },
          { ev: 2, wait: 10, conf: "high" },
          { ev: 2, shake: { type: 12, strength: 20, frames: 8, direction: 1, speed: 4096 }, conf: "high" },
          { ev: 3, bgCam: { kind: "pan", x: 180, y: 0, frames: 2, easing: 0 }, conf: "high" },
          { ev: 3, bgCam: { kind: "zoom", scaleX: 1.25, scaleY: 1.25, frames: 1, easing: 0, px: 640, py: 360 }, conf: "high" },
          { ev: 4, bgCam: { kind: "pan", x: 240, y: 0, frames: 6, easing: 0 }, wait: 60, conf: "high" },
          { ev: 5, bgCam: { kind: "pan", x: 300, y: 0, frames: 4, easing: 0 }, bgCamWait: true, conf: "high" },
          {
            ev: 6,
            layer: "bak",
            stems: ["000200"],
            fadeMs: 300,
            effect: 129,
            maskMode: 0,
            bgTransform: { x: 40, y: 20, scaleX: 1.5, scaleY: 1.5, angle: 0 },
            effct: { file: "sepia", selector: 0 },
            conf: "high",
          },
        ],
      },
      manifest: {
        images: {
          "b000100.tga": "bg/b000100.png",
          "b000200.tga": "bg/b000200.png",
          "set001100.tga": "spr/set001100.png",
          "f0001.bmp": "mask/f0001.png",
        },
      },
      luts: { legacy: true, sepia: true },
      canvasContextFactory: () => ({
        fillStyle: "#000",
        strokeStyle: "#000",
        globalAlpha: 1,
        lineWidth: 1,
        save: (...args: unknown[]) => ops.push({ ctx: 0, op: "save", args }),
        restore: (...args: unknown[]) => ops.push({ ctx: 0, op: "restore", args }),
        setTransform: () => undefined,
        clearRect: () => undefined,
        beginPath: () => undefined,
        moveTo: () => undefined,
        lineTo: () => undefined,
        stroke: () => undefined,
        arc: () => undefined,
        fill: () => undefined,
        translate: (...args: unknown[]) => ops.push({ ctx: 0, op: "translate", args }),
        scale: (...args: unknown[]) => ops.push({ ctx: 0, op: "scale", args }),
        rotate: (...args: unknown[]) => ops.push({ ctx: 0, op: "rotate", args }),
        fillRect: (...args: unknown[]) => ops.push({ ctx: 0, op: "fillRect", args }),
        drawImage: (...args: unknown[]) => ops.push({ ctx: 0, op: "drawImage", args }),
        getImageData: () => ({ data: new Uint8ClampedArray(640 * 360 * 4).fill(128) }),
        createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
        putImageData: (...args: unknown[]) => ops.push({ ctx: 0, op: "putImageData", args }),
      }),
    });
    activeCleanup = () => {
      vi.stubGlobal("Image", OrigImage);
      env.cleanup();
    };

    // Start at ev 1: char-only effct("sepia") must NOT leak txt "legacy" onto bg, while explicit clear drops all filters (M8).
    env.save.position = { script: "1030", event: 1 };
    env.render();
    const bg1 = env.root.querySelector("#stage > img.stage-bg")!;
    const spr1 = env.root.querySelector("#stage > img.stage-spr")!;
    expect(bg1.style.filter).not.toContain("wa2lut-legacy");
    expect(spr1.style.filter).toContain("wa2lut-sepia");
    bg1.complete = true; bg1.naturalWidth = 1280; bg1.naturalHeight = 720; bg1.onload?.();

    // Ev 2: explicit empty effct clears both layers; transition starts finite shake preserved across same-line renders (M4).
    stepForward(env.hooks);
    vi.advanceTimersByTime(200);
    expect(env.root.querySelector("#stage")!.classList.contains("stage-shaking")).toBe(true);
    env.render();
    expect(env.root.querySelector("#stage")!.classList.contains("stage-shaking")).toBe(true);
    expect(bg1.style.filter).not.toContain("wa2lut-legacy");
    expect(bg1.style.filter).not.toContain("wa2lut-sepia");

    // Finish finite shake then advance to ev 3 (nonblocking 1-frame zoom + 2-frame pan):
    // 1-frame zoom finishes on tick 1 and paints scale(1.25, 1.25); tick 2 paints final pan x=180 (M13).
    vi.advanceTimersByTime(300);
    stepForward(env.hooks);
    vi.advanceTimersByTime(20);
    expect(bg1.style.transform).toContain("scale(1.25, 1.25)");
    expect(bg1.style.transform).not.toContain("-14.0625%");
    vi.advanceTimersByTime(20);
    expect(bg1.style.transform).toContain("scale(1.25, 1.25)");
    expect(bg1.style.transform).toContain("-14.0625%"); // -180 / 1280 * 100 = -14.0625%

    // Ev 4: timed Wait(60) with pan (no WSZ): camera moves DURING the 1000ms wait before ev 4 finishes (M14),
    // and Skip settling mid-tween via timer paints final x=240 pose (M13).
    stepForward(env.hooks);
    vi.advanceTimersByTime(60);
    expect(env.root.querySelector("#textplate")!.classList.contains("transition-hidden")).toBe(true);
    expect(bg1.style.transform).not.toContain("-14.0625%");
    env.hooks.skip.active = true;
    vi.advanceTimersByTime(20);
    expect(bg1.style.transform).toContain("-18.75%"); // -240 / 1280 * 100 = -18.75%
    env.hooks.skip.active = false;
    vi.advanceTimersByTime(1000);
    expect(env.root.querySelector("#textbox")!.innerHTML).toContain("Timed wait with cam");

    // Ev 5: single-phase pan + WSZ while camera idle: transition stays hidden until 4-frame pan completes (M15).
    stepForward(env.hooks);
    expect(env.root.querySelector("#textplate")!.classList.contains("transition-hidden")).toBe(true);
    vi.advanceTimersByTime(20);
    expect(env.root.querySelector("#textplate")!.classList.contains("transition-hidden")).toBe(true);
    vi.advanceTimersByTime(70);
    expect(env.root.querySelector("#textbox")!.innerHTML).toContain("Single-phase pan + WSZ");

    // Ev 6: cached mask wipe + transform + filter (M6 + M7).
    stepForward(env.hooks);
    const wipeTarget = env.createdImages.find((im) => im.src === "assets/bg/b000200.png")!;
    wipeTarget.complete = true;
    wipeTarget.naturalWidth = 1280;
    wipeTarget.naturalHeight = 720;
    wipeTarget.onload?.();

    // Even if cached maskImg's onload ALSO fires after synchronous complete, only one wipe canvas/loop runs (M7).
    const maskImg = createdMaskImgs[createdMaskImgs.length - 1]!;
    expect(env.root.querySelectorAll("#stage > canvas.stage-wipe-canvas").length).toBe(1);
    maskImg.onload?.();
    expect(env.root.querySelectorAll("#stage > canvas.stage-wipe-canvas").length).toBe(1);

    // Mask wipe canvas carries bg filter chain and draws transformed target (M6).
    const wipeCanvas = env.root.querySelector("#stage > canvas.stage-wipe-canvas")!;
    expect(wipeCanvas.style.filter).toContain("wa2lut-sepia");
    expect(ops.some((o) => o.op === "scale" && o.args[0] === 1.5 && o.args[1] === 1.5)).toBe(true);
    expect(ops.some((o) => o.op === "translate")).toBe(true);

    // Quick parity confirmation that M5 slide 16 intentionally starts prevOpacity=0 per WA2.exe (0x40be53..0x40be62) / scene_background.cpp:141.
    expect(evaluateBackgroundEffect(16, 0)?.prevOpacity).toBe(0);
  });

  it("isolates slow pending CG overlays from prev selection and clears superseded cues safely (NH1)", async () => {
    const env = await setupReaderEnv({
      scenarios: [{
        script: "1040",
        tokens: 5,
        warnings: [],
        events: [
          { t: "narrate", text: "CG0" },
          { t: "narrate", text: "Slow CG1 with zoom" },
          { t: "narrate", text: "Fast CG2" },
          { t: "narrate", text: "Slow CG3 with zoom" },
          { t: "narrate", text: "Clear CG" },
        ],
      }],
      bnr: {
        "1040": [
          { ev: 0, layer: "grp", stems: ["100100"], conf: "high" },
          { ev: 1, layer: "grp", stems: ["100200"], fadeMs: 300, effect: 16, conf: "high" },
          { ev: 2, layer: "grp", stems: ["100300"], fadeMs: 300, conf: "high" },
          { ev: 3, layer: "grp", stems: ["100400"], fadeMs: 300, effect: 16, conf: "high" },
          { ev: 4, layer: "grp", clear: true, fadeMs: 300, conf: "high" },
        ],
      },
      manifest: {
        images: {
          "v100100.tga": "cg/v100100.png",
          "v100200.tga": "cg/v100200.png",
          "v100300.tga": "cg/v100300.png",
          "v100400.tga": "cg/v100400.png",
        },
      },
    });
    activeCleanup = env.cleanup;

    env.render();
    const cg0 = env.createdImages.find((im) => im.src === "assets/cg/v100100.png")!;
    cg0.complete = true; cg0.naturalWidth = 1280; cg0.naturalHeight = 720; cg0.onload?.();
    expect(cg0.dataset.pending).toBeUndefined();

    // Ev 1: CG1 is still loading (`data-pending="1"`), so CG0 remains live.
    stepForward(env.hooks);
    const cg1 = env.createdImages.find((im) => im.src === "assets/cg/v100200.png")!;
    const cg1Onload = cg1.onload;
    expect(cg1.dataset.pending).toBe("1");
    expect(cg0.isConnected).toBe(true);

    // Advance to Ev 2 before CG1 finishes loading: CG1 is cancelled & removed cleanly.
    stepForward(env.hooks);
    expect(cg1.isConnected).toBe(false);
    expect(cg1.onload).toBeNull();
    const cg2 = env.createdImages.find((im) => im.src === "assets/cg/v100300.png")!;
    // Even if a pre-captured onload fires late, CG1 stays detached and does not affect CG2.
    cg1Onload?.();
    expect(cg1.isConnected).toBe(false);
    expect(env.root.querySelectorAll("#stage > img.stage-ov")).toEqual([cg2]);
    cg2.complete = true; cg2.naturalWidth = 1280; cg2.naturalHeight = 720; cg2.onload?.();
    expect(cg2.dataset.pending).toBeUndefined();

    // Ev 3 (slow zoom CG3) superseded by Ev 4 clear before CG3 loads: CG2 retires smoothly, CG3 stays gone.
    stepForward(env.hooks);
    const cg3 = env.createdImages.find((im) => im.src === "assets/cg/v100400.png")!;
    const cg3Onload = cg3.onload;
    stepForward(env.hooks);
    expect(cg3.isConnected).toBe(false);
    expect(cg2.dataset.retiring).toBe("1");
    cg3Onload?.();
    expect(cg3.isConnected).toBe(false);
    vi.advanceTimersByTime(400);
    expect(env.root.querySelectorAll("#stage > img.stage-ov").length).toBe(0);
  });

  it("sets crossOrigin='anonymous' before src, deduplicates cached complete+onload, and resets transition styles after mask wipe (NH2/NM5/NM6)", async () => {
    const fakeMasks = new Map<string, boolean>([["assets/mask/f0002.png", true]]);
    const OrigImage = globalThis.Image;
    const createdMaskImgs: { src: string; complete: boolean; naturalWidth: number; naturalHeight: number; crossOrigin: string | null; crossOriginAtSrcAssign: string | null; onload: (() => void) | null; onerror: (() => void) | null }[] = [];
    class MockImage {
      complete = false;
      naturalWidth = 0;
      naturalHeight = 0;
      crossOrigin: string | null = null;
      crossOriginAtSrcAssign: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private _src = "";
      constructor() { createdMaskImgs.push(this); }
      get src() { return this._src; }
      set src(v: string) {
        this.crossOriginAtSrcAssign = this.crossOrigin;
        this._src = v;
        if (fakeMasks.has(v)) {
          this.complete = true;
          this.naturalWidth = 640;
          this.naturalHeight = 360;
        }
      }
    }
    vi.stubGlobal("Image", MockImage);
    vi.stubGlobal("ImageData", class FakeImageData {
      width: number;
      height: number;
      data: Uint8ClampedArray;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
        this.data = new Uint8ClampedArray(w * h * 4);
      }
    });

    const queuedLoads: (() => void)[] = [];
    const env = await setupReaderEnv({
      scenarios: [{
        script: "1041",
        tokens: 5,
        warnings: [],
        events: [
          { t: "narrate", text: "Seed bg0 + cg0" },
          { t: "narrate", text: "Cached bg1 crossfade" },
          { t: "narrate", text: "Cached cg05 crossfade" },
          { t: "narrate", text: "Mask wipe bg2" },
          { t: "narrate", text: "Mask wipe cg1" },
        ],
      }],
      bnr: {
        "1041": [
          { ev: 0, layer: "bak", stems: ["000100"], conf: "high" },
          { ev: 0, layer: "grp", stems: ["100100"], conf: "high" },
          { ev: 1, layer: "bak", stems: ["000200"], fadeMs: 300, bgReuse: true, conf: "high" },
          { ev: 2, layer: "grp", stems: ["100150"], fadeMs: 300, effect: 16, conf: "high" },
          { ev: 3, layer: "bak", stems: ["000300"], fadeMs: 300, bgReuse: true, effect: 130, maskMode: 0, conf: "high" },
          { ev: 4, layer: "grp", stems: ["100200"], fadeMs: 300, effect: 130, maskMode: 0, conf: "high" },
        ],
      },
      manifest: {
        images: {
          "b000100.tga": "bg/b000100.png",
          "b000200.tga": "bg/b000200.png",
          "b000300.tga": "bg/b000300.png",
          "v100100.tga": "cg/v100100.png",
          "v100150.tga": "cg/v100150.png",
          "v100200.tga": "cg/v100200.png",
          "f0002.bmp": "mask/f0002.png",
        },
      },
      canvasContextFactory: () => ({
        setTransform: () => undefined,
        clearRect: () => undefined,
        beginPath: () => undefined,
        moveTo: () => undefined,
        lineTo: () => undefined,
        stroke: () => undefined,
        arc: () => undefined,
        fill: () => undefined,
        fillRect: () => undefined,
        save: () => undefined,
        restore: () => undefined,
        translate: () => undefined,
        scale: () => undefined,
        rotate: () => undefined,
        drawImage: () => undefined,
        getImageData: () => ({ data: new Uint8ClampedArray(640 * 360 * 4).fill(128) }),
        createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
        putImageData: () => undefined,
      }),
    });
    activeCleanup = () => {
      vi.stubGlobal("Image", OrigImage);
      env.cleanup();
    };

    // Intercept createElement for cached image url ("assets/bg/b000200.png"):
    // simulate Chromium/WebKit memory cache where setting .src synchronously marks
    // complete=true AND a queued `load` task fires right afterward.
    const doc = globalThis.document as unknown as { createElement: (t: string) => FakeElement };
    const baseCreate = doc.createElement.bind(doc);
    doc.createElement = (tag: string) => {
      const el = baseCreate(tag);
      if (tag.toLowerCase() === "img") {
        const desc = Object.getOwnPropertyDescriptor(FakeElement.prototype, "src")!;
        Object.defineProperty(el, "src", {
          configurable: true,
          get: () => desc.get!.call(el) as string,
          set: (v: string) => {
            desc.set!.call(el, v);
            if (v === "assets/bg/b000200.png" || v === "assets/cg/v100150.png") {
              el.complete = true;
              el.naturalWidth = 1280;
              el.naturalHeight = 720;
              if (el.onload) queuedLoads.push(el.onload);
            }
          },
        });
      }
      return el;
    };

    env.render();
    const bg0 = env.createdImages.find((im) => im.src === "assets/bg/b000100.png")!;
    const cg0 = env.createdImages.find((im) => im.src === "assets/cg/v100100.png")!;
    expect(bg0.crossOriginAtSrcAssign).toBe("anonymous");
    expect(cg0.crossOriginAtSrcAssign).toBe("anonymous");
    bg0.complete = true; bg0.naturalWidth = 1280; bg0.naturalHeight = 720; bg0.onload?.();
    cg0.complete = true; cg0.naturalWidth = 1280; cg0.naturalHeight = 720; cg0.onload?.();

    // Ev 1 (NM5 on backdrop): cached bg1 triggers synchronous complete + queued onload:
    // second reveal must be ignored so outgoing bg0 is NOT removed early.
    stepForward(env.hooks);
    const bg1 = env.createdImages.find((im) => im.src === "assets/bg/b000200.png")!;
    expect(bg1.dataset.active).toBe("1");
    expect(bg0.isConnected).toBe(true);
    expect(queuedLoads.length).toBe(1);
    queuedLoads[0]!();
    expect(bg0.isConnected).toBe(true);
    vi.advanceTimersByTime(400);
    expect(bg0.isConnected).toBe(false);

    // Ev 2 (NM5 on CG overlay): cached cg05 triggers synchronous complete + queued onload:
    // second reveal must be ignored so outgoing cg0 is NOT removed early.
    stepForward(env.hooks);
    const cg05 = env.createdImages.find((im) => im.src === "assets/cg/v100150.png")!;
    expect(cg05.dataset.pending).toBeUndefined();
    expect(cg0.isConnected).toBe(true);
    expect(queuedLoads.length).toBe(2);
    queuedLoads[1]!();
    expect(cg0.isConnected).toBe(true);
    vi.advanceTimersByTime(400);
    expect(cg0.isConnected).toBe(false);

    // Ev 3 (NH2 + NM6 on backdrop): maskImg sets crossOrigin="anonymous" before src, and cleanup resets transitionDuration="0ms".
    stepForward(env.hooks);
    const bg2 = env.createdImages.find((im) => im.src === "assets/bg/b000300.png")!;
    bg2.complete = true; bg2.naturalWidth = 1280; bg2.naturalHeight = 720; bg2.onload?.();
    const maskBg = createdMaskImgs[createdMaskImgs.length - 1]!;
    expect(maskBg.crossOriginAtSrcAssign).toBe("anonymous");
    expect(env.root.querySelectorAll("#stage > canvas.stage-wipe-canvas").length).toBe(1);
    vi.advanceTimersByTime(350);
    expect(env.root.querySelectorAll("#stage > canvas.stage-wipe-canvas").length).toBe(0);
    expect(bg2.style.transitionDuration).toBe("0ms");
    expect(bg2.style.getPropertyValue("transition")).toBe("");
    expect(bg2.style.transition).toBeUndefined();
    expect(bg2.style.opacity).toBe("1");

    // Ev 4 (NM6 on CG overlay): mask wipe cleanup strips inline `transition: opacity 300ms` before opacity="1".
    stepForward(env.hooks);
    const cg1 = env.createdImages.find((im) => im.src === "assets/cg/v100200.png")!;
    expect(cg1.style.transition).toBe("opacity 300ms");
    cg1.complete = true; cg1.naturalWidth = 1280; cg1.naturalHeight = 720; cg1.onload?.();
    expect(env.root.querySelectorAll("#stage > canvas.stage-wipe-canvas").length).toBe(1);
    vi.advanceTimersByTime(350);
    expect(env.root.querySelectorAll("#stage > canvas.stage-wipe-canvas").length).toBe(0);
    expect(cg1.style.transitionDuration).toBe("0ms");
    expect(cg1.style.transition).toBeUndefined();
    expect(cg1.style.opacity).toBe("1");
  });

  it("clears active ch-0 tracking on autoplay-blocked direct/packed dialogue and re-arms on click retry (NM1)", async () => {
    let resolveVpk!: (res: Response) => void;
    const vpkPromise = new Promise<Response>((r) => { resolveVpk = r; });
    const env = await setupReaderEnv({
      scenarios: [{
        script: "1042",
        tokens: 4,
        warnings: [],
        events: [
          { t: "say", speaker: "Kazusa", text: "Direct autoplay blocked line" },
          { t: "narrate", text: "After VW0 from blocked ev0" },
          { t: "say", speaker: "Kazusa", text: "Packed autoplay blocked line" },
          { t: "narrate", text: "After VW0 from retried ev2" },
        ],
      }],
      bnr: {
        "1042": [
          { ev: 1, vw: { ch: 0, interruptible: true }, conf: "high" },
          { ev: 3, vw: { ch: 0, interruptible: true }, conf: "high" },
        ],
      },
      manifest: {
        voices: {
          "1042_0000_00": "voice/1042_0000.ogg",
          "1042_0002_00": "vpk/c0.vpk#0-8:ogg",
        },
      },
      voiceLookup: (_s, ev) => (ev === 0 ? "1042_0000_00" : ev === 2 ? "1042_0002_00" : null),
      settings: { voiceVol: 1 },
      fetchImpl: () => vpkPromise,
    });
    activeCleanup = env.cleanup;

    // Direct clip blocked by autoplay policy -> ch 0 must release immediately so VW(0) does not wedge.
    const blockErr = Object.assign(new Error("Autoplay blocked"), { name: "NotAllowedError" });
    env.voiceAudio.play = vi.fn(() => Promise.reject(blockErr));
    env.render();
    await Promise.resolve();
    expect(isVoiceChannelActive(0)).toBe(false);
    stepForward(env.hooks);
    expect(env.save.position.event).toBe(1);
    expect(env.root.querySelector("#textplate")!.classList.contains("transition-hidden")).toBe(false);

    // Packed .vpk clip blocked -> ch 0 releases; clicking retries clip & re-arms ch 0 so VW(0) waits.
    stepForward(env.hooks);
    expect(env.save.position.event).toBe(2);
    resolveVpk({ ok: true, status: 206, arrayBuffer: async () => new Uint8Array(8).buffer } as Response);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    expect(isVoiceChannelActive(0)).toBe(false);

    env.voiceAudio.play = vi.fn(() => {
      env.voiceAudio.paused = false;
      return Promise.resolve();
    });
    env.root.dispatch("click", { target: env.root.querySelector("#textbox")! });
    expect(env.save.position.event).toBe(2);
    expect(env.voiceAudio.play).toHaveBeenCalledTimes(1);
    expect(isVoiceChannelActive(0)).toBe(true);

    // Advancing into VW(0) waits for retried clip until onended fires.
    stepForward(env.hooks);
    expect(env.save.position.event).toBe(3);
    expect(env.root.querySelector("#textplate")!.classList.contains("transition-hidden")).toBe(true);
    env.voiceAudio.onended?.();
    expect(isVoiceChannelActive(0)).toBe(false);
    expect(env.root.querySelector("#textplate")!.classList.contains("transition-hidden")).toBe(false);
  });

  it("preserves existing ch-0 dialogue across sequenced VS(0) fade and VXV(0) attenuation (NM2)", async () => {
    const env = await setupReaderEnv({
      scenarios: [{
        script: "1043",
        tokens: 4,
        warnings: [],
        events: [
          { t: "say", speaker: "Setsuna", text: "Spoken before VS(0)" },
          { t: "narrate", text: "After VS(0) fade" },
          { t: "say", speaker: "Setsuna", text: "Spoken before VXV(0)" },
          { t: "narrate", text: "After VXV(0) ramp" },
        ],
      }],
      bnr: {
        "1043": [
          { ev: 1, vs: { ch: 0, fadeMs: 300 }, conf: "high" },
          { ev: 1, wait: 20, conf: "high" },
          { ev: 3, vxv: { ch: 0, vol: 64, fadeMs: 300 }, conf: "high" },
          { ev: 3, wait: 20, conf: "high" },
        ],
      },
      manifest: {
        voices: {
          "1043_0000_00": "voice/1043_0000.ogg",
          "1043_0002_00": "voice/1043_0002.ogg",
        },
      },
      voiceLookup: (_s, ev) => (ev === 0 ? "1043_0000_00" : ev === 2 ? "1043_0002_00" : null),
      settings: { voiceVol: 1 },
    });
    activeCleanup = env.cleanup;

    // Ev 0 -> Ev 1 (VS(0) 300ms): must NOT hard-cut voice at transition start.
    env.render();
    expect(isVoiceChannelActive(0)).toBe(true);
    expect(env.voiceAudio.paused).toBe(false);
    expect(env.voiceAudio.volume).toBe(1);

    stepForward(env.hooks);
    expect(env.voiceAudio.paused).toBe(false);
    expect(env.voiceAudio.dataset.fadeTarget).toBe("0");
    vi.advanceTimersByTime(150);
    expect(env.voiceAudio.volume).toBeGreaterThan(0);
    expect(env.voiceAudio.volume).toBeLessThan(1);
    vi.advanceTimersByTime(250);
    expect(isVoiceChannelActive(0)).toBe(false);
    expect(env.voiceAudio.paused).toBe(true);

    // Ev 2 -> Ev 3 (VXV(0) -> 64/255 over 300ms): must preserve & attenuate instead of cutting.
    stepForward(env.hooks);
    expect(env.save.position.event).toBe(2);
    expect(env.voiceAudio.paused).toBe(false);
    expect(env.voiceAudio.volume).toBe(1);

    stepForward(env.hooks);
    expect(env.voiceAudio.paused).toBe(false);
    vi.advanceTimersByTime(350);
    expect(env.voiceAudio.volume).toBeCloseTo(64 / 255, 2);
  });

  it("cancels in-flight packed VX loop when superseded by another loop on the same channel (NM3)", async () => {
    let resolveA!: (res: Response) => void;
    let resolveB!: (res: Response) => void;
    const pA = new Promise<Response>((r) => { resolveA = r; });
    const pB = new Promise<Response>((r) => { resolveB = r; });
    const env = await setupReaderEnv({
      scenarios: [{
        script: "1044",
        tokens: 3,
        warnings: [],
        events: [
          { t: "narrate", text: "Loop A" },
          { t: "narrate", text: "Still Loop A" },
          { t: "narrate", text: "Loop B" },
        ],
      }],
      bnr: {
        "1044": [
          { ev: 0, vx: { ch: 1, sp: 1, key: "loop_a", vol: 200, loop: true }, conf: "high" },
          { ev: 2, vx: { ch: 1, sp: 1, key: "loop_b", vol: 200, loop: true }, conf: "high" },
        ],
      },
      manifest: {
        voices: {
          loop_a: "vpk/vx.vpk#0-8:ogg",
          loop_b: "vpk/vx.vpk#8-16:ogg",
        },
      },
      settings: { voiceVol: 1 },
      fetchImpl: (_input, init) => {
        const range = init?.headers ? new Headers(init.headers).get("range") : "";
        return range === "bytes=0-7" ? pA : pB;
      },
    });
    activeCleanup = env.cleanup;

    env.render();
    // Advancing to Ev 1 keeps identical pending loop_a without cancelling pA.
    stepForward(env.hooks);
    // Advancing to Ev 2 wants loop_b: must cancel pending loop_a and start loop_b.
    stepForward(env.hooks);

    resolveA({ ok: true, status: 206, arrayBuffer: async () => new Uint8Array(8).buffer } as Response);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    // Stale loop_a resolution must NOT create/play channel 1 with loop_a.
    expect(env.createdAudios.some((a) => a.dataset.cur === "assets/vpk/vx.vpk#0-8:ogg")).toBe(false);

    resolveB({ ok: true, status: 206, arrayBuffer: async () => new Uint8Array(8).buffer } as Response);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    const ch1 = env.createdAudios.find((a) => a.dataset.cur === "assets/vpk/vx.vpk#8-16:ogg");
    expect(ch1).toBeDefined();
    expect(ch1!.play).toHaveBeenCalledTimes(1);
    expect(ch1!.paused).toBe(false);
  });

  it("keeps the full 2033 panorama in frame through delayed reveal, pan, redraw and WSZ", async () => {
    const env = await setupReaderEnv({
      scenarios: [{
        script: "2033", tokens: 4, warnings: [],
        events: [
          { t: "narrate", text: "Before" },
          { t: "narrate", text: "During" },
          { t: "say", speaker: "A", text: '<s0"Example"' },
          { t: "narrate", text: "After" },
        ],
      }],
      bnr: {
        "2033": [
          { ev: 1, layer: "grp", stems: ["201900"], fadeMs: 1500, conf: "high",
            bgTransform: { x: 0, y: 1440, scaleX: 1, scaleY: 1, angle: 0 } },
          { ev: 1, bgCam: { kind: "pan", x: 0, y: 0, frames: 1750, easing: 0 }, conf: "high" },
          { ev: 1, wait: 240, waitReadable: true, conf: "high" },
          { ev: 2, bgCamWait: true, conf: "high" },
        ],
      },
      manifest: { images: { "v201900.tga": "cg/v201900.png" } },
    });
    activeCleanup = env.cleanup;
    env.render();
    stepForward(env.hooks);
    const img = env.createdImages.find(im => im.src === "assets/cg/v201900.png")!;
    vi.advanceTimersByTime(600);
    img.complete = true;
    img.naturalWidth = 1280;
    img.naturalHeight = 2160;
    img.onload?.();
    expect(img.style.height).toBe("300%");
    const crop = () => {
      const match = /translate\(0%, ([-.\d]+)%\)/.exec(String(img.style.transform));
      return 720 - (match ? Number(match[1]) * 2160 / 100 : 0);
    };
    expect(crop()).toBeCloseTo(1440);
    vi.advanceTimersByTime(1500 + 5000);
    const during = crop();
    expect(during).toBeLessThan(1440);
    expect(during).toBeGreaterThan(720);
    env.render();
    expect(crop()).toBeCloseTo(during);
    stepForward(env.hooks);
    vi.advanceTimersByTime(30000);
    expect(crop()).toBeCloseTo(0);
    expect(env.root.querySelector("#textbox")!.innerHTML).toContain("<span>Example</span>");
    env.render();
    expect(crop()).toBeCloseTo(0);
  });

  it("reapplies settled stage camera pose after uncached load reveals image (NM4) and keeps continuous shake stable across non-forward renders (NL1)", async () => {
    const env = await setupReaderEnv({
      scenarios: [{
        script: "1045",
        tokens: 4,
        warnings: [],
        events: [
          { t: "narrate", text: "Bg + shake" },
          { t: "narrate", text: "Pan" },
          { t: "narrate", text: "Zoom" },
          { t: "narrate", text: "Settled pose" },
        ],
      }],
      bnr: {
        "1045": [
          { ev: 0, layer: "bak", stems: ["000100"], conf: "high" },
          { ev: 0, shake: { type: 12, strength: 15, frames: 0, direction: 1, speed: 4096 }, conf: "high" },
          { ev: 1, bgCam: { kind: "pan", x: 180, y: 0, frames: 4, easing: 0 }, conf: "high" },
          { ev: 2, bgCam: { kind: "zoom", scaleX: 1.5, scaleY: 1.5, frames: 4, easing: 0, px: 640, py: 360 }, conf: "high" },
        ],
      },
      manifest: {
        images: { "b000100.tga": "bg/b000100.png" },
      },
      start: { script: "1045", event: 3 },
    });
    activeCleanup = env.cleanup;

    // NM4: save loaded onto Ev 3 (camera settled at x=180, scale=1.5) while backdrop is uncached.
    env.render();
    const bg = env.createdImages.find((im) => im.src === "assets/bg/b000100.png")!;
    expect(bg.dataset.active).not.toBe("1");
    bg.complete = true; bg.naturalWidth = 1280; bg.naturalHeight = 720; bg.onload?.();
    expect(bg.dataset.active).toBe("1");
    expect(bg.style.transform).toContain("-14.0625%");
    expect(bg.style.transform).toContain("scale(1.5, 1.5)");

    // NL1: continuous shake was seeded on non-forward Ev 3 render via `${script}:${ev}`;
    // a subsequent same-line render must match continuousShakeKey and NOT restart/clear shake.
    const stage = env.root.querySelector("#stage")!;
    expect(stage.classList.contains("stage-shaking")).toBe(true);
    const removeSpy = vi.spyOn(stage.classList, "remove");
    env.render();
    expect(removeSpy).not.toHaveBeenCalled();
    expect(stage.classList.contains("stage-shaking")).toBe(true);
  });

  it("silences overlapping transient SE and packed SE resolved after applySeVolume(0) (M-A)", async () => {
    let resolvePackedSe!: (res: Response) => void;
    const packedSePromise = new Promise<Response>((r) => { resolvePackedSe = r; });
    const env = await setupReaderEnv({
      scenarios: [{
        script: "1050",
        tokens: 2,
        warnings: [],
        events: [
          { t: "narrate", text: "Two overlapping direct SEs" },
          { t: "narrate", text: "Packed SE resolved after muting in Settings" },
        ],
      }],
      bnr: {
        "1050": [
          { ev: 0, se: [8163, 8164], conf: "high" },
          { ev: 1, se: [8165], conf: "high" },
        ],
      },
      manifest: {
        sfx: {
          "SE_8163.wav": "sfx/SE_8163.ogg",
          "SE_8164.wav": "sfx/SE_8164.ogg",
          "SE_8165.wav": "sfx/se.vpk#0-8:wav",
        },
      },
      settings: { seVol: 1 },
      fetchImpl: () => packedSePromise,
    });
    const extraAudios: FakeElement[] = [];
    vi.stubGlobal("Audio", class MockAudio extends FakeElement {
      constructor(src?: string) {
        super("audio");
        if (src) this.src = src;
        extraAudios.push(this);
      }
    });
    activeCleanup = env.cleanup;

    // Ev 0: first SE plays on #se, overlapping second SE plays on transient extraSe.
    env.render();
    expect(env.seAudio.src).toBe("assets/sfx/SE_8163.ogg");
    expect(env.seAudio.volume).toBe(1);
    expect(extraAudios.length).toBe(1);
    expect(extraAudios[0]!.src).toBe("assets/sfx/SE_8164.ogg");
    expect(extraAudios[0]!.volume).toBe(1);

    // Dragging Master/SE to 0 silences BOTH #se and overlapping transient elements.
    applySeVolume(0);
    expect(env.seAudio.volume).toBe(0);
    expect(extraAudios[0]!.volume).toBe(0);
    applySeVolume(0.5);
    expect(extraAudios[0]!.volume).toBe(0.5);

    // Finish ev 0 SEs and step to ev 1 (packed .vpk SE starts loading with seVol=1).
    env.seAudio.paused = true;
    extraAudios[0]!.onended?.();
    env.hooks.settings.seVol = 1;
    stepForward(env.hooks);
    // Player visits Settings while packed .vpk fetch is still in flight and drops Master to 0.
    applySeVolume(0);
    resolvePackedSe({ ok: true, status: 206, arrayBuffer: async () => new Uint8Array(8).buffer } as Response);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    expect(env.seAudio.volume).toBe(0);
  });

  it("keeps gradual ResetWeather particle retirement alive across same-line and ordinary renders until clear/movie (M-C)", async () => {
    const clearCalls: number[] = [];
    const drawCalls: number[] = [];
    const env = await setupReaderEnv({
      scenarios: [{
        script: "1051",
        tokens: 4,
        warnings: [],
        events: [
          { t: "narrate", text: "Snow starts" },
          { t: "narrate", text: "ResetWeather begins gradual stop" },
          { t: "narrate", text: "Ordinary line after stop" },
          { t: "narrate", text: "Backdrop clear stops lingering particles" },
        ],
      }],
      bnr: {
        "1051": [
          { ev: 0, weather: { mode: 3, sx: 0, sy: 60, count: 20, index: 0, flag2: 0 }, conf: "high" },
          { ev: 1, weatherStop: true, conf: "high" },
          { ev: 3, layer: "bak", clear: true, conf: "high" },
        ],
      },
      canvasContextFactory: () => ({
        setTransform: () => undefined,
        clearRect: () => { clearCalls.push(1); },
        fillRect: () => undefined,
        save: () => undefined,
        restore: () => undefined,
        translate: () => undefined,
        rotate: () => undefined,
        beginPath: () => undefined,
        arc: () => { drawCalls.push(1); },
        fill: () => undefined,
        moveTo: () => undefined,
        lineTo: () => undefined,
        stroke: () => undefined,
      }),
    });
    activeCleanup = env.cleanup;

    env.render();
    const weatherCanvas = env.root.querySelector("canvas.weather-layer")!;
    expect(weatherCanvas.hidden).toBe(false);
    const drawsAtStart = drawCalls.length;
    expect(drawsAtStart).toBeGreaterThan(0);

    // Ev 1: gradual ResetWeather begins stopping -> canvas stays visible and steps particles.
    stepForward(env.hooks);
    expect(weatherCanvas.hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(20);
    expect(drawCalls.length).toBeGreaterThan(drawsAtStart);

    // Same-line re-render (`gradual: false`) must NOT kill stopping particles.
    const drawsBeforeSameLine = drawCalls.length;
    env.render();
    expect(weatherCanvas.hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(20);
    expect(drawCalls.length).toBeGreaterThan(drawsBeforeSameLine);

    // Ordinary next line (`gradual: false`) must ALSO let stopping particles keep falling.
    const drawsBeforeEv2 = drawCalls.length;
    stepForward(env.hooks);
    expect(weatherCanvas.hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(20);
    expect(drawCalls.length).toBeGreaterThan(drawsBeforeEv2);

    // Explicit immediate backdrop clear (`layer: "bak"` without ResetWeather) discards remaining particles.
    stepForward(env.hooks);
    expect(weatherCanvas.hidden).toBe(true);
    expect(clearCalls.length).toBeGreaterThan(0);
  });

  it("preserves NB fade-out prose and pre-populates NBR fade-in prose over --novel-fade-ms (M-D)", async () => {
    const env = await setupReaderEnv({
      scenarios: [{
        script: "1052",
        tokens: 3,
        warnings: [],
        events: [
          { t: "narrate", text: "Novel page one" },
          { t: "narrate", text: "Novel page two" },
          { t: "narrate", text: "Novel page three after NBR" },
        ],
      }],
      bnr: {
        "1052": [
          { ev: 0, novel: true, conf: "high" },
          { ev: 1, novelHide: { hide: true, frames: 30, wait: true }, conf: "high" },
          { ev: 1, layer: "bak", clear: true, fadeMs: 300, conf: "high" },
          { ev: 1, wait: 30, conf: "high" },
          { ev: 2, novelHide: { hide: false, frames: 30, wait: true }, conf: "high" },
        ],
      },
    });
    activeCleanup = env.cleanup;

    env.render();
    const shell = env.root.querySelector(".reader")!;
    const plate = env.root.querySelector("#textplate")!;
    const box = env.root.querySelector("#textbox")!;
    expect(shell.classList.contains("novel-mode")).toBe(true);
    expect(box.innerHTML).toContain("Novel page one");

    // Step to Ev 1: Phase 0 is blocking NB(30, wait=true) -> Phase 1 is bak clear.
    // Phase 0 must preserve "Novel page one" and NOT apply transition-hidden while fading out.
    stepForward(env.hooks);
    expect(plate.classList.contains("transition-hidden")).toBe(false);
    expect(box.innerHTML).toContain("Novel page one");
    expect(shell.classList.contains("novel-hidden")).toBe(true);
    expect(shell.style.getPropertyValue("--novel-fade-ms")).toBe("500ms");

    // Once NB phase finishes and Phase 1 (bak clear, 300ms) + Phase 2 (Wait 30, 500ms) begin, the textbox clears/hides.
    vi.advanceTimersByTime(510);
    expect(plate.classList.contains("transition-hidden")).toBe(true);
    expect(box.innerHTML).toBe("");
    vi.advanceTimersByTime(850);
    expect(env.save.position.event).toBe(1);

    // Step to Ev 2: blocking NBR(30, wait=true) must pre-populate "Novel page three"
    // immediately so lifting `.novel-hidden` fades real prose in rather than waiting.
    stepForward(env.hooks);
    expect(plate.classList.contains("transition-hidden")).toBe(false);
    expect(box.innerHTML).toContain("Novel page three after NBR");
    expect(shell.classList.contains("novel-hidden")).toBe(false);
    expect(shell.style.getPropertyValue("--novel-fade-ms")).toBe("500ms");

    vi.advanceTimersByTime(510);
    expect(plate.classList.contains("transition-hidden")).toBe(false);
    expect(box.innerHTML).toContain("Novel page three after NBR");
  });

  it("stops active and resolving non-looping external VX cues when Skip starts while keeping loops (M-E)", async () => {
    let resolvePackedCh1!: (res: Response) => void;
    const packedCh1Promise = new Promise<Response>((r) => { resolvePackedCh1 = r; });
    const env = await setupReaderEnv({
      scenarios: [{
        script: "1053",
        tokens: 3,
        warnings: [],
        events: [
          { t: "narrate", text: "Intro before VX" },
          { t: "narrate", text: "External speech + loop active" },
          { t: "narrate", text: "Next line" },
        ],
      }],
      bnr: {
        "1053": [
          { ev: 1, vx: { ch: 1, sp: 1, key: "vx_oneshot", vol: 200, loop: false }, conf: "high" },
          { ev: 1, vx: { ch: 2, sp: 1, key: "vx_loop", vol: 180, loop: true }, conf: "high" },
        ],
      },
      manifest: {
        voices: {
          vx_oneshot: "vpk/vx1.vpk#0-8:ogg",
          vx_loop: "voice/vx_loop.ogg",
        },
      },
      settings: { voiceVol: 1 },
      fetchImpl: () => packedCh1Promise,
    });
    activeCleanup = env.cleanup;

    env.render();
    stepForward(env.hooks);
    const ch2 = env.createdAudios.find((a) => a.dataset.cur === "assets/voice/vx_loop.ogg")!;
    expect(ch2.paused).toBe(false);
    expect(isVoiceChannelActive(1)).toBe(true);
    expect(isVoiceChannelActive(2)).toBe(true);

    // Player presses Ctrl while ch1's packed non-looping VX is still in flight:
    // ch1 must be invalidated immediately, while looping ch2 keeps playing!
    setSkipping(true);
    expect(ch2.paused).toBe(false);
    expect(isVoiceChannelActive(1)).toBe(false);
    expect(isVoiceChannelActive(2)).toBe(true);

    resolvePackedCh1({ ok: true, status: 206, arrayBuffer: async () => new Uint8Array(8).buffer } as Response);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    expect(env.createdAudios.some((a) => a.dataset.cur === "assets/vpk/vx1.vpk#0-8:ogg")).toBe(false);
    expect(ch2.paused).toBe(false);
    setSkipping(false);
  });

  it("clears ch-0 active tracking via stopLineVoice() when backlog preview interrupts speech (M-F)", async () => {
    const env = await setupReaderEnv({
      scenarios: [{
        script: "1054",
        tokens: 2,
        warnings: [],
        events: [
          { t: "say", speaker: "Kazusa", text: "Spoken before visiting backlog" },
          { t: "narrate", text: "Line with VW(0)" },
        ],
      }],
      bnr: {
        "1054": [
          { ev: 1, vw: { ch: 0, interruptible: true }, conf: "high" },
        ],
      },
      manifest: {
        voices: { "1054_0000_00": "voice/1054_0000.ogg" },
      },
      voiceLookup: (_s, ev) => (ev === 0 ? "1054_0000_00" : null),
      settings: { voiceVol: 1 },
    });
    activeCleanup = env.cleanup;

    env.render();
    expect(isVoiceChannelActive(0)).toBe(true);
    expect(env.voiceAudio.paused).toBe(false);

    // Backlog voice preview calls stopLineVoice() (main.ts pauseLineVoice()):
    stopLineVoice();
    expect(env.voiceAudio.paused).toBe(true);
    expect(env.voiceAudio.dataset.cur).toBeUndefined();
    expect(isVoiceChannelActive(0)).toBe(false);

    // Returning to the already-completed line does not restart ch 0, and VW(0)
    // must advance cleanly instead of hanging on the paused element.
    env.render();
    stepForward(env.hooks);
    expect(env.save.position.event).toBe(1);
    expect(env.root.querySelector("#textplate")!.classList.contains("transition-hidden")).toBe(false);
  });

  it("keeps the outgoing CG overlay at z-index 2 above the backdrop during masked wipes (M-G)", async () => {
    const fakeMasks = new Map<string, boolean>([["assets/mask/f0002.png", true]]);
    const OrigImage = globalThis.Image;
    class MockImage {
      complete = false;
      naturalWidth = 0;
      naturalHeight = 0;
      crossOrigin: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private _src = "";
      get src() { return this._src; }
      set src(v: string) {
        this._src = v;
        if (fakeMasks.has(v)) {
          this.complete = true;
          this.naturalWidth = 640;
          this.naturalHeight = 360;
        }
      }
    }
    vi.stubGlobal("Image", MockImage);
    vi.stubGlobal("ImageData", class FakeImageData {
      width: number;
      height: number;
      data: Uint8ClampedArray;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
        this.data = new Uint8ClampedArray(w * h * 4);
      }
    });

    const env = await setupReaderEnv({
      scenarios: [{
        script: "1055",
        tokens: 2,
        warnings: [],
        events: [
          { t: "narrate", text: "Bg + CG0" },
          { t: "narrate", text: "Masked CG0 -> CG1 over backdrop" },
        ],
      }],
      bnr: {
        "1055": [
          { ev: 0, layer: "bak", stems: ["000100"], conf: "high" },
          { ev: 0, layer: "grp", stems: ["100100"], conf: "high" },
          { ev: 1, layer: "grp", stems: ["100200"], fadeMs: 300, effect: 130, maskMode: 0, conf: "high" },
        ],
      },
      manifest: {
        images: {
          "b000100.tga": "bg/b000100.png",
          "v100100.tga": "cg/v100100.png",
          "v100200.tga": "cg/v100200.png",
          "f0002.bmp": "mask/f0002.png",
        },
      },
      canvasContextFactory: () => ({
        setTransform: () => undefined,
        clearRect: () => undefined,
        drawImage: () => undefined,
        getImageData: () => ({ data: new Uint8ClampedArray(640 * 360 * 4).fill(128) }),
        createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
        putImageData: () => undefined,
      }),
    });
    activeCleanup = () => {
      vi.stubGlobal("Image", OrigImage);
      env.cleanup();
    };

    env.render();
    const bg0 = env.createdImages.find((im) => im.src === "assets/bg/b000100.png")!;
    const cg0 = env.createdImages.find((im) => im.src === "assets/cg/v100100.png")!;
    bg0.complete = true; bg0.naturalWidth = 1280; bg0.naturalHeight = 720; bg0.onload?.();
    cg0.complete = true; cg0.naturalWidth = 1280; cg0.naturalHeight = 720; cg0.onload?.();
    expect(bg0.style.zIndex).toBe("1");

    stepForward(env.hooks);
    const cg1 = env.createdImages.find((im) => im.src === "assets/cg/v100200.png")!;
    cg1.complete = true; cg1.naturalWidth = 1280; cg1.naturalHeight = 720; cg1.onload?.();

    const wipeCanvas = env.root.querySelector("#stage > canvas.stage-wipe-canvas")!;
    expect(wipeCanvas.style.zIndex).toBe("3");
    expect(cg0.dataset.retiring).toBe("1");
    expect(cg0.style.opacity).toBe("1");
    expect(cg0.style.zIndex).toBe("2");
  });

  it("restores message visibility on new lines after pre-message NB without NBR (MOD-2 / #14)", async () => {
    const env = await setupReaderEnv({
      scenarios: [{
        script: "5000",
        tokens: 3,
        warnings: [],
        events: [
          { t: "narrate", text: "Prologue opening prose" },
          { t: "narrate", text: "Prologue second page after NB" },
          { t: "narrate", text: "Prologue third page still readable" },
        ],
      }],
      bnr: {
        "5000": [
          { ev: 0, novel: true, conf: "high" },
          { ev: 0, novelHide: { hide: true, frames: 0, wait: true }, conf: "high" },
          { ev: 0, layer: "bak", stems: ["106000"], fadeMs: 0, conf: "high" },
          { ev: 1, novelHide: { hide: true, frames: 30, wait: true }, conf: "high" },
          { ev: 1, layer: "bak", clear: true, fadeMs: 300, conf: "high" },
          { ev: 1, layer: "bak", stems: ["101000"], fadeMs: 300, conf: "high" },
        ],
      },
      manifest: {
        images: {
          "b106000.tga": "bg/b106000.png",
          "b101000.tga": "bg/b101000.png",
        },
      },
    });
    activeCleanup = env.cleanup;

    env.render();
    const shell = env.root.querySelector(".reader")!;
    const plate = env.root.querySelector("#textplate")!;
    const box = env.root.querySelector("#textbox")!;
    expect(shell.classList.contains("novel-mode")).toBe(true);
    expect(shell.classList.contains("novel-hidden")).toBe(false);
    expect(shell.classList.contains("novel-backing-hidden")).toBe(true);
    expect(box.innerHTML).toContain("Prologue opening prose");

    // Step to ev 1: Phase 0 is NB(30, wait=true) which fades out old prose.
    stepForward(env.hooks);
    expect(shell.classList.contains("novel-hidden")).toBe(true);
    expect(shell.classList.contains("novel-backing-hidden")).toBe(true);
    expect(shell.style.getPropertyValue("--novel-fade-ms")).toBe("500ms");
    expect(plate.classList.contains("transition-hidden")).toBe(false);
    expect(box.innerHTML).toContain("Prologue opening prose");

    // Phase 1 runs bak clear (300ms) -> Phase 2 mounts bak 101000 (300ms) -> settles on ev 1.
    vi.advanceTimersByTime(510);
    expect(plate.classList.contains("transition-hidden")).toBe(true);
    vi.advanceTimersByTime(310);
    const nextBg = env.createdImages.find((im) => im.src === "assets/bg/b101000.png")!;
    expect(nextBg).toBeTruthy();
    nextBg.complete = true; nextBg.naturalWidth = 1280; nextBg.naturalHeight = 720; nextBg.onload?.();
    vi.advanceTimersByTime(320);

    // Destination message opens visibly even though zero NBR calls ever occur.
    expect(env.save.position.event).toBe(1);
    expect(shell.classList.contains("novel-hidden")).toBe(false);
    expect(shell.classList.contains("novel-backing-hidden")).toBe(true);
    expect(shell.style.getPropertyValue("--novel-fade-ms")).toBe("0ms");
    expect(box.innerHTML).toContain("Prologue second page after NB");

    // Subsequent line with no NBR also stays readable, including after same-line repaint.
    stepForward(env.hooks);
    expect(env.save.position.event).toBe(2);
    expect(shell.classList.contains("novel-hidden")).toBe(false);
    expect(shell.classList.contains("novel-backing-hidden")).toBe(true);
    expect(box.innerHTML).toContain("Prologue third page still readable");
    env.render();
    expect(shell.classList.contains("novel-hidden")).toBe(false);
    expect(shell.classList.contains("novel-backing-hidden")).toBe(true);
  });

  it("applies settled VXV gain to active and pending loops on transition click/pause settlement without clobbering active fades", async () => {
    let resolvePackedLoop!: (res: Response) => void;
    const deferredLoopFetch = new Promise<Response>((r) => { resolvePackedLoop = r; });
    const env = await setupReaderEnv({
      scenarios: [{
        script: "1056",
        tokens: 3,
        warnings: [],
        events: [
          { t: "narrate", text: "Loop start" },
          { t: "narrate", text: "Wait before VXV" },
          { t: "narrate", text: "Pending packed loop + VXV" },
          { t: "narrate", text: "Live VXV fade line" },
        ],
      }],
      bnr: {
        "1056": [
          { ev: 0, vx: { ch: 1, sp: 1, key: "vx_direct_loop", vol: 204, loop: true }, conf: "high" },
          { ev: 1, wait: 30, conf: "high" },
          { ev: 1, vxv: { ch: 1, vol: 51, fadeMs: 500 }, conf: "high" },
          { ev: 2, vs: { ch: 1, fadeMs: 0 }, conf: "high" },
          { ev: 2, vx: { ch: 2, sp: 1, key: "vx_packed_loop", vol: 255, loop: true }, conf: "high" },
          { ev: 2, wait: 30, conf: "high" },
          { ev: 2, vxv: { ch: 2, vol: 102, fadeMs: 400 }, conf: "high" },
          { ev: 3, vxv: { ch: 2, vol: 204, fadeMs: 400 }, conf: "high" },
        ],
      },
      manifest: {
        voices: {
          vx_direct_loop: "voice/vx_direct_loop.ogg",
          vx_packed_loop: "voice/v1.vpk#0-16:ogg",
        },
      },
      settings: { voiceVol: 1 },
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
        if (url === "assets/voice/v1.vpk") return deferredLoopFetch;
        throw new Error(`Unexpected fetch ${url}`);
      },
    });
    activeCleanup = env.cleanup;

    env.render();
    const ch1 = env.createdAudios.find((a) => a.dataset.vch === "1")!;
    expect(ch1.volume).toBeCloseTo(204 / 255, 2);

    // Case 1: click-settle during Wait before a later VXV settles active loop gain cleanly.
    stepForward(env.hooks);
    expect(ch1.volume).toBeCloseTo(204 / 255, 2);
    env.root.dispatch("click", { target: env.root.querySelector("#stage") });
    expect(env.save.position.event).toBe(1);
    expect(Number(ch1.dataset.vol)).toBeCloseTo(51 / 255, 2);
    expect(ch1.volume).toBeCloseTo(51 / 255, 2);
    expect(ch1.dataset.fadeTarget).toBeUndefined();

    // Case 2: pauseReader() mid-transition while a packed loop is resolving before VXV,
    // followed by resuming on the line.
    stepForward(env.hooks);
    pauseReader();
    resolvePackedLoop({ ok: true, status: 206, arrayBuffer: async () => new Uint8Array(16).buffer } as Response);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    const ch2 = env.createdAudios.find((a) => a.dataset.vch === "2")!;
    expect(Number(ch2.dataset.vol)).toBeCloseTo(102 / 255, 2);
    expect(ch2.volume).toBeCloseTo(102 / 255, 2);
    env.render();
    expect(Number(ch2.dataset.vol)).toBeCloseTo(102 / 255, 2);
    expect(ch2.volume).toBeCloseTo(102 / 255, 2);

    // Case 3: live VXV ramp on a forward step is NOT clobbered by same-line repaints.
    stepForward(env.hooks);
    expect(ch2.dataset.fadeTarget).toBe(String(204 / 255));
    env.render();
    expect(ch2.dataset.fadeTarget).toBe(String(204 / 255));
    vi.advanceTimersByTime(450);
    expect(Number(ch2.dataset.vol)).toBeCloseTo(204 / 255, 2);
  });

  it("keeps non-looping VX audible when read-only Skip halts on the first unread line", async () => {
    const fetchCalls: string[] = [];
    const env = await setupReaderEnv({
      scenarios: [{
        script: "1057",
        tokens: 3,
        warnings: [],
        events: [
          { t: "narrate", text: "Already read opening line" },
          { t: "narrate", text: "First unread line with VX" },
          { t: "narrate", text: "Already read later line with VX" },
        ],
      }],
      bnr: {
        "1057": [
          { ev: 1, vx: { ch: 1, sp: 1, key: "vx_unread_oneshot", vol: 200, loop: false }, conf: "high" },
          { ev: 2, vx: { ch: 1, sp: 1, key: "vx_read_oneshot", vol: 200, loop: false }, conf: "high" },
        ],
      },
      manifest: {
        voices: {
          vx_unread_oneshot: "voice/v1.vpk#0-16:ogg",
          vx_read_oneshot: "voice/vx_read_oneshot.ogg",
        },
      },
      settings: { skipRead: true, voiceVol: 1 },
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
        fetchCalls.push(url);
        return { ok: true, status: 206, arrayBuffer: async () => new Uint8Array(16).buffer } as Response;
      },
    });
    activeCleanup = env.cleanup;

    env.render();
    ingestReadKeys(["1057:2"]);
    setSkipping(true);

    // Step forward from read ev 0 onto unread ev 1 while read-only Skip is active:
    // Skip stops here, so non-looping packed VX must NOT be suppressed.
    stepForward(env.hooks);
    expect(env.save.position.event).toBe(1);
    expect(env.hooks.skip.active).toBe(false);
    expect(env.hooks.onSkipStop).toHaveBeenCalledTimes(1);
    expect(fetchCalls).toContain("assets/voice/v1.vpk");
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    const ch1Unread = env.createdAudios.find((a) => a.dataset.vch === "1" && a.dataset.cur === "assets/voice/v1.vpk#0-16:ogg")!;
    expect(ch1Unread).toBeTruthy();
    expect(ch1Unread.play).toHaveBeenCalled();

    // Reactivate Skip and step into ALREADY-READ line (ev 2): read-only Skip DOES suppress non-looping VX.
    env.hooks.skip.active = true;
    stepForward(env.hooks);
    expect(env.save.position.event).toBe(2);
    const ch1Read = env.createdAudios.find((a) => a.dataset.cur === "assets/voice/vx_read_oneshot.ogg");
    expect(ch1Read).toBeUndefined();
    env.hooks.skip.active = false;
  });

  it("reuses a loading backdrop mask target across same-line repaints without detaching the outgoing backdrop", async () => {
    interface TrackingMaskImg {
      src: string;
      crossOrigin: string | null;
      complete: boolean;
      naturalWidth: number;
      naturalHeight: number;
      onload: (() => void) | null;
      onerror: (() => void) | null;
    }
    const maskImgs: TrackingMaskImg[] = [];
    const OrigImage = globalThis.Image;
    class TrackingImage implements TrackingMaskImg {
      src = "";
      crossOrigin: string | null = null;
      complete = false;
      naturalWidth = 0;
      naturalHeight = 0;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() { maskImgs.push(this); }
    }
    vi.stubGlobal("Image", TrackingImage as unknown as typeof Image);
    vi.stubGlobal("ImageData", class FakeImageData {
      width: number;
      height: number;
      data: Uint8ClampedArray;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
        this.data = new Uint8ClampedArray(w * h * 4);
      }
    });

    let resolveGateVoice!: (res: Response) => void;
    const gateVoiceFetch = new Promise<Response>((r) => { resolveGateVoice = r; });
    const env = await setupReaderEnv({
      scenarios: [{
        script: "1058",
        tokens: 2,
        warnings: [],
        events: [
          { t: "narrate", text: "Backdrop A" },
          { t: "say", speaker: "Kazusa", text: "Backdrop B wipe + slow voice" },
        ],
      }],
      bnr: {
        "1058": [
          { ev: 0, layer: "bak", stems: ["000100"], conf: "high" },
          { ev: 1, layer: "bak", stems: ["000200"], fadeMs: 300, effect: 130, maskMode: 0, conf: "high" },
        ],
      },
      manifest: {
        images: {
          "b000100.tga": "bg/b000100.png",
          "b000200.tga": "bg/b000200.png",
          "f0002.bmp": "mask/f0002.png",
        },
        voices: {
          "1058_0001": "voice/vpk_gate.vpk#0-16:ogg",
        },
      },
      settings: { voiceVol: 1 },
      voiceLookup: (_s, ev) => (ev === 1 ? "1058_0001" : null),
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
        if (url === "assets/voice/vpk_gate.vpk") return gateVoiceFetch;
        throw new Error(`Unexpected fetch ${url}`);
      },
      canvasContextFactory: () => ({
        setTransform: () => undefined,
        clearRect: () => undefined,
        drawImage: () => undefined,
        getImageData: () => ({ data: new Uint8ClampedArray(640 * 360 * 4).fill(128) }),
        createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
        putImageData: () => undefined,
      }),
    });
    activeCleanup = () => {
      vi.stubGlobal("Image", OrigImage);
      env.cleanup();
    };

    env.render();
    const bg0 = env.createdImages.find((im) => im.src === "assets/bg/b000100.png")!;
    bg0.complete = true; bg0.naturalWidth = 1280; bg0.naturalHeight = 720; bg0.onload?.();
    expect(bg0.dataset.active).toBe("1");

    // Step to ev 1: bg1 finishes loading and starts mask f0002.png (still pending),
    // while packed voice 1058_0001 is also loading ("Loading voice…").
    stepForward(env.hooks);
    expect(env.root.querySelector("#textplate")!.getAttribute("aria-busy")).toBe("true");
    const bg1 = env.createdImages.find((im) => im.src === "assets/bg/b000200.png")!;
    bg1.complete = true; bg1.naturalWidth = 1280; bg1.naturalHeight = 720; bg1.onload?.();
    expect(maskImgs.length).toBe(1);
    expect(bg0.isConnected).toBe(true);

    // Packed voice resolves and triggers a same-line repaint BEFORE maskImg.onload fires.
    resolveGateVoice({ ok: true, status: 206, arrayBuffer: async () => new Uint8Array(16).buffer } as Response);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    expect(env.root.querySelector("#textplate")!.getAttribute("aria-busy")).toBeNull();

    // Same-line repaint must preserve outgoing bg0 and keep bg1 waiting on the single pending mask!
    expect(maskImgs.length).toBe(1);
    expect(bg0.isConnected).toBe(true);
    expect(bg1.isConnected).toBe(true);
    expect(bg1.style.opacity).toBe("0");

    // Now finish loading the mask image -> wipe canvas mounts over outgoing bg0 and settles cleanly.
    const mImg = maskImgs[0]!;
    mImg.complete = true; mImg.naturalWidth = 1280; mImg.naturalHeight = 720; mImg.onload?.();
    const wipeCanvas = env.root.querySelector("#stage > canvas.stage-wipe-canvas")!;
    expect(wipeCanvas).toBeTruthy();
    expect(bg0.isConnected).toBe(true);
    expect(bg1.dataset.active).toBe("1");
    vi.advanceTimersByTime(320);
    expect(bg0.isConnected).toBe(false);
    expect(bg1.style.opacity).toBe("1");
    expect(bg1.dataset.active).toBe("1");
  });

  it("retries cross-origin backdrop/CG loads once without CORS, keeps multi-phase NB prose, clears weather on settled bak cut, and handles F1/F2/F4/F5/F6", async () => {
    // 1. Planner checks: (4,150) blocks when followed, (4,231) wait=false does not, Wait2 waitRelative uses ms + waitReadable.
    const shakeSlice = collectTransitionSlice([
      { ev: 1, shake: { type: 9, strength: 32, frames: 30, direction: 2 }, conf: "high" },
      { ev: 1, ambWait: 0, conf: "high" },
      { ev: 1, shake: { type: 9, strength: 5, frames: 30, wait: false }, conf: "high" },
      { ev: 1, wait: 250, waitRelative: true, waitReadable: true, conf: "high" },
      { ev: 1, novelHide: { hide: true, frames: 30, wait: true }, conf: "high" },
    ], 0, 1);
    expect(planTransitionPhases(shakeSlice).map((p) => ({
      ms: p.waitMs,
      waitAmb: p.waitAmbCh,
      readable: !!p.waitReadable,
      novelHideOnly: !!p.novelHideOnly,
    }))).toEqual([
      { ms: 500, waitAmb: undefined, readable: false, novelHideOnly: false },
      { ms: 0, waitAmb: 0, readable: false, novelHideOnly: false },
      { ms: 250, waitAmb: undefined, readable: true, novelHideOnly: false },
      { ms: 500, waitAmb: undefined, readable: false, novelHideOnly: true },
    ]);

    // 2. Non-novel NB wait=true completes in 0ms; multi-phase wait -> NB preserves prose until NB finishes;
    // Wait2 waitReadable + skipRead blocks single click when unread, settles once read; DemoMode ticks & K auto-advance;
    // cross-origin image load retries without CORS instead of dropping backdrop/CG; settled bak clears index-0 weather;
    // ch-0 external VX (both one-shot & loop) stops on Skip / does not restart on same-line render.
    const env = await setupReaderEnv({
      scenarios: [{
        script: "2001",
        tokens: 8,
        warnings: [],
        events: [
          { t: "narrate", text: "Line 0: start outside novel + non-CORS CDN art" },
          { t: "narrate", text: "Line 1: NB outside novel skipped immediately + Enter novel mode" },
          { t: "narrate", text: "Line 2: Multi-phase pan/wait -> NB preserves Line 1 prose + ch0 VX" },
          { t: "narrate", text: "Line 3: Settled bak clears index-0 weather" },
          { t: "narrate", text: "Line 4: Unread waitReadable under default skipRead=false" },
          { t: "narrate", text: "Line 5: Read waitReadable clicks open immediately" },
          { t: "narrate", text: "Line 6: Line voice clears stale dataset.loop" },
          { t: "narrate", text: "Line 7: DemoMode ticks=5 (~83ms)" },
          { t: "narrate", text: "Line 8: K barrier auto-completes in DemoMode" },
        ],
      }],
      bnr: {
        "2001": [
          { ev: 0, layer: "bak", stems: ["000100"], conf: "high" },
          { ev: 0, layer: "grp", stems: ["100100"], conf: "high" },
          { ev: 0, weather: { mode: 3, sx: 0, sy: 60, count: 15, index: 0, flag2: 0 }, conf: "high" },
          // Ev 1: NB outside novel (wait should be 0ms), then turns NovelMode on.
          { ev: 1, novelHide: { hide: true, frames: 30, wait: true }, conf: "high" },
          { ev: 1, novel: true, conf: "high" },
          // Ev 2: non-phase-0 NB (Wait 300ms -> NB 300ms -> bak clear 300ms), plus ch-0 external VX loop.
          { ev: 2, wait: 18, conf: "high" },
          { ev: 2, novelHide: { hide: true, frames: 18, wait: true }, conf: "high" },
          { ev: 2, layer: "bak", clear: true, fadeMs: 300, conf: "high" },
          { ev: 2, vx: { ch: 0, sp: 1, key: "2001_8000", vol: 200, loop: true }, conf: "high" },
          // Ev 3: Wait(30) then bak -> click settle mid-Wait must clear weather via settledBakResetPending.
          { ev: 3, vs: { ch: 0, fadeMs: 0 }, conf: "high" },
          { ev: 3, novel: false, conf: "high" },
          { ev: 3, wait: 30, conf: "high" },
          { ev: 3, layer: "bak", stems: ["000200"], fadeMs: 0, conf: "high" },
          // Ev 4 & 5: Wait2 waitReadable + second CDN backdrop (skips failed CORS preflight via noCorsImageOrigins)
          { ev: 4, layer: "bak", stems: ["000300"], fadeMs: 0, conf: "high" },
          { ev: 4, wait: 600, waitReadable: true, conf: "high" },
          { ev: 5, wait: 600, waitReadable: true, conf: "high" },
          // Ev 6: Normal dialogue line clears stale ch-0 dataset.loop, plus broken cross-origin retry still removes failed node & calls onReady
          { ev: 6, layer: "bak", stems: ["000400"], fadeMs: 0, conf: "high" },
          // Ev 7 & 8: DemoMode ticks=5 and K under DemoMode
          { ev: 7, demoMode: { mode: 1, ticks: 5 }, conf: "high" },
          { ev: 8, waitKey: true, conf: "high" },
        ],
      },
      manifest: {
        images: {
          "b000100.tga": "https://cdn.example.com/bg/b000100.png",
          "b000200.tga": "bg/b000200.png",
          "b000300.tga": "https://cdn.example.com/bg/b000300.png",
          "b000400.tga": "https://bad.example.com/bg/b000400.png",
          "v100100.tga": "https://cdn.example.com/cg/v100100.png",
        },
        voices: {
          "2001_0006": "voice/2001_0006.ogg",
          "2001_8000": "voice/2001_8000.ogg",
        },
      },
      voiceLookup: (_script, ev) => (ev === 6 ? "2001_0006" : null),
      settings: { skipRead: false, voiceVol: 1 },
      canvasContextFactory: () => ({
        setTransform: () => undefined,
        clearRect: () => undefined,
        fillRect: () => undefined,
        save: () => undefined,
        restore: () => undefined,
        translate: () => undefined,
        rotate: () => undefined,
        beginPath: () => undefined,
        arc: () => undefined,
        fill: () => undefined,
        moveTo: () => undefined,
        lineTo: () => undefined,
        stroke: () => undefined,
      }),
    });
    activeCleanup = env.cleanup;

    // Ev 0: Cross-origin images start with crossOrigin="anonymous", fail CORS once, retry without CORS and load!
    env.render();
    const bg0 = env.createdImages.find((im) => im.src === "https://cdn.example.com/bg/b000100.png")!;
    const ov0 = env.createdImages.find((im) => im.src === "https://cdn.example.com/cg/v100100.png")!;
    expect(bg0.crossOrigin).toBe("anonymous");
    expect(ov0.crossOrigin).toBe("anonymous");
    bg0.onerror?.();
    ov0.onerror?.();
    expect(bg0.isConnected).toBe(true);
    expect(ov0.isConnected).toBe(true);
    expect(bg0.crossOrigin).toBeNull();
    expect(ov0.crossOrigin).toBeNull();
    bg0.complete = true; bg0.naturalWidth = 1280; bg0.naturalHeight = 720; bg0.onload?.();
    ov0.complete = true; ov0.naturalWidth = 1280; ov0.naturalHeight = 720; ov0.onload?.();

    const weatherCanvas = env.root.querySelector("canvas.weather-layer")!;
    expect(weatherCanvas.hidden).toBe(false);

    // Ev 1: NB outside NovelMode has effectiveWaitMs=0, so stepForward lands directly on ev 1.
    stepForward(env.hooks);
    expect(env.save.position.event).toBe(1);
    const box = env.root.querySelector("#textbox")!;
    const plate = env.root.querySelector("#textplate")!;
    const shell = env.root.querySelector(".reader")!;
    expect(box.innerHTML).toContain("Line 1:");

    // Ev 2: Phase 0 is Wait(300ms), Phase 1 is NB(300ms). Line 1 prose stays visible during Phase 0 AND fades in Phase 1!
    stepForward(env.hooks);
    expect(plate.classList.contains("transition-hidden")).toBe(false);
    expect(box.innerHTML).toContain("Line 1:");
    vi.advanceTimersByTime(310);
    expect(shell.classList.contains("novel-hidden")).toBe(true);
    expect(box.innerHTML).toContain("Line 1:");
    vi.advanceTimersByTime(310);
    expect(plate.classList.contains("transition-hidden")).toBe(true);
    vi.advanceTimersByTime(320);
    expect(env.save.position.event).toBe(2);
    expect(shell.classList.contains("novel-hidden")).toBe(false);
    expect(box.innerHTML).toContain("Line 2:");

    // ch-0 external VX loop is active on #voice and must NOT restart on same-line render.
    expect(env.voiceAudio.dataset.cur).toBe("assets/voice/2001_8000.ogg");
    expect(env.voiceAudio.loop).toBe(true);
    const playCallsBefore = (env.voiceAudio.play as ReturnType<typeof vi.fn>).mock.calls.length;
    env.render();
    expect((env.voiceAudio.play as ReturnType<typeof vi.fn>).mock.calls.length).toBe(playCallsBefore);
    suspendAudio();
    expect(env.voiceAudio.paused).toBe(true);
    expect(env.voiceAudio.dataset.wasPlaying).toBe("1");
    resumeAudio();
    expect(env.voiceAudio.paused).toBe(false);

    // Ev 3: Wait(30) before unrun bak phase; click settle must trigger settledBakResetPending and clear weather.
    stepForward(env.hooks);
    env.root.dispatch("click", { target: env.root.querySelector("#stage") });
    expect(env.save.position.event).toBe(3);
    expect(weatherCanvas.hidden).toBe(true);

    // Ev 4: Second CDN image on same no-CORS origin skips crossOrigin="anonymous" cleanly;
    // unread Wait2(waitReadable) still locks single click even with skipRead=false.
    stepForward(env.hooks);
    const bg3 = env.createdImages.find((im) => im.src === "https://cdn.example.com/bg/b000300.png")!;
    expect(bg3.crossOrigin).toBeNull();
    bg3.complete = true; bg3.naturalWidth = 1280; bg3.naturalHeight = 720; bg3.onload?.();
    env.root.dispatch("click", { target: env.root.querySelector("#stage") });
    expect(plate.classList.contains("transition-hidden")).toBe(true);
    expect(env.root.querySelector("#hint")!.textContent).toContain("Ctrl to skip");
    setSkipping(true);
    setSkipping(false);
    expect(env.save.position.event).toBe(4);

    // Ev 5: Pre-marked read Wait2(waitReadable) DOES allow click settlement immediately.
    ingestReadKeys(["2001:5"]);
    stepForward(env.hooks);
    expect(plate.classList.contains("transition-hidden")).toBe(true);
    env.root.dispatch("click", { target: env.root.querySelector("#stage") });
    expect(env.save.position.event).toBe(5);

    // Ev 6: Retried cross-origin image that ALSO 404s is removed, and playVoice clears stale dataset.loop.
    stepForward(env.hooks);
    const bg4 = env.createdImages.find((im) => im.src === "https://bad.example.com/bg/b000400.png")!;
    expect(bg4.crossOrigin).toBe("anonymous");
    bg4.onerror?.();
    expect(bg4.crossOrigin).toBeNull();
    bg4.onerror?.();
    expect(bg4.isConnected).toBe(false);
    expect(env.save.position.event).toBe(6);
    expect(env.voiceAudio.dataset.cur).toBe("assets/voice/2001_0006.ogg");
    expect(env.voiceAudio.dataset.loop).toBeUndefined();
    setSkipping(true);
    expect(env.voiceAudio.paused).toBe(true);
    setSkipping(false);

    // Ev 7 & 8: DemoMode ticks=5 advances in ~83ms (well before 1800ms), then K auto-advances in ~83ms too!
    stepForward(env.hooks);
    expect(env.save.position.event).toBe(7);
    vi.advanceTimersByTime(100);
    expect(env.save.position.event).toBe(8);
    expect(plate.classList.contains("transition-hidden")).toBe(true);
    expect(env.root.querySelector("#hint")!.textContent).toContain("Click, Enter or Space");
    vi.advanceTimersByTime(100);
    expect(plate.classList.contains("transition-hidden")).toBe(false);
    expect(box.innerHTML).toContain("Line 8:");
  });

  it("keys waitReadable on the phase's own event and unlocks click in Scene Replay", async () => {
    const env = await setupReaderEnv({
      scenarios: [{
        script: "2002",
        tokens: 4,
        warnings: [],
        events: [
          { t: "narrate", text: "Line 0" },
          { t: "layer", layer: "0" },
          { t: "narrate", text: "Line 2: destination after Wait2" },
          { t: "narrate", text: "Line 3: unread in normal, clickable in replay" },
        ],
      }],
      bnr: {
        "2002": [
          { ev: 1, wait: 600, waitReadable: true, conf: "high" },
          { ev: 3, wait: 600, waitReadable: true, conf: "high" },
        ],
      },
      settings: { skipRead: false },
    });
    activeCleanup = env.cleanup;
    env.render();

    // Wait2 lives on ev 1 (already read), destination is unread ev 2: click settles immediately.
    ingestReadKeys(["2002:1"]);
    stepForward(env.hooks);
    expect(env.root.querySelector("#textplate")!.classList.contains("transition-hidden")).toBe(true);
    env.root.dispatch("click", { target: env.root.querySelector("#stage") });
    expect(env.save.position.event).toBe(2);

    // Unread ev 3 in Scene Replay (router.replay !== 0) is also clickable immediately.
    env.hooks.router.setReplay(1);
    stepForward(env.hooks);
    expect(env.root.querySelector("#textplate")!.classList.contains("transition-hidden")).toBe(true);
    env.root.dispatch("click", { target: env.root.querySelector("#stage") });
    expect(env.save.position.event).toBe(3);
  });
});
