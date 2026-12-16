import { afterEach, describe, expect, it, vi } from "vitest";
import type { BgmData, BnrRec, SaveData, Scenario } from "../engine/types";
import { clearAudioPackCache, loadManifest } from "../engine/assets";
import { Router } from "../engine/router";
import { newSave } from "../engine/save";

const openedMovies: {
  id: string;
  url: string | null;
  subtitleUrl: string | null;
  volume: number;
  finish: (completed?: boolean) => void;
}[] = [];
let mockMovieActive = false;

vi.mock("./movie", () => ({
  moviePlaying: () => mockMovieActive,
  movieCanSkip: () => true,
  preloadMovieAhead: () => undefined,
  openMovie: (_reader: HTMLElement, opts: {
    id: string;
    url: string | null;
    subtitleUrl: string | null;
    volume: number;
    hooks: { onOpen?: () => void; onClose?: (advancing: boolean) => void; onFinish: (completed: boolean) => void };
  }) => {
    mockMovieActive = true;
    opts.hooks.onOpen?.();
    openedMovies.push({
      id: opts.id,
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
  applyVoiceVolume,
  isAmbChannelActive,
  isVoiceChannelActive,
  pauseReader,
  playChannelOneShot,
  renderReader,
  resetAudioCursors,
  resetPaintState,
  setBgmLookup,
  setBnrLookup,
  setLuts,
  setReaderLive,
  setScenarioLookup,
  setSkipping,
  setVoiceLookup,
  setVoiceVolLookup,
  stepForward,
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
  removeProperty(k: string): void { this.props.delete(k); }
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
  alt = "";
  preload = "";
  loop = false;
  volume = 1;
  paused = true;
  currentTime = 0;
  duration = NaN;
  complete = false;
  naturalWidth = 0;
  naturalHeight = 0;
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
  get isConnected(): boolean { return true; }
  get firstElementChild(): FakeElement | null { return this.children[0] ?? null; }
  get currentSrc(): string { return this._src; }
  get src(): string { return this._src; }
  set src(v: string) {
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
    for (const rawPart of selector.split(",")) {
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
  btns.appendChild(autoBtn);
  btns.appendChild(skipBtn);
  btns.appendChild(hideBtn);
  btns.appendChild(fsBtn);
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
  voiceAudio: FakeElement;
  createdAudios: FakeElement[];
  createdImages: FakeElement[];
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
  settings?: Partial<ReaderHooks["settings"]>;
  start?: { script: string; event: number };
}): Promise<ReaderTestEnv> {
  vi.useFakeTimers();
  openedMovies.length = 0;
  mockMovieActive = false;
  clearAudioPackCache();

  const body = new FakeElement("body");
  const bgmAudio = new FakeElement("audio", "bgm");
  const voiceAudio = new FakeElement("audio", "voice");
  const createdAudios: FakeElement[] = [];
  const createdImages: FakeElement[] = [];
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
      if (id === "voice") return voiceAudio;
      return root.querySelector(`#${id}`);
    },
    querySelector: (sel: string) => root.querySelector(sel),
    querySelectorAll: (sel: string) => root.querySelectorAll(sel),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    createElement: (tag: string) => {
      const el = new FakeElement(tag);
      if (tag.toLowerCase() === "audio") createdAudios.push(el);
      if (tag.toLowerCase() === "img") createdImages.push(el);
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

  const router = new Router(opts.scenarios, { version: 1, nodes: [] });
  const start = opts.start ?? { script: opts.scenarios[0]!.script, event: 0 };
  const save = newSave("test", { ...start });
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
    resetPaintState();
    setBnrLookup(null);
    setBgmLookup(null);
    setScenarioLookup(null);
    setVoiceLookup(null);
    setVoiceVolLookup(null);
    setLuts({});
    clearAudioPackCache();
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
    voiceAudio,
    createdAudios,
    createdImages,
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

    // Step to ev 2: NB hides novel plate and SetDemoMode auto-advances without user autoDelay!
    stepForward(env.hooks);
    const shell = env.root.querySelector(".reader")!;
    expect(shell.classList.contains("novel-hidden")).toBe(true);
    expect(shell.classList.contains("demo-mode")).toBe(true);
    vi.advanceTimersByTime(1900);
    expect(env.hooks.save.position.event).toBe(3);
    expect(shell.classList.contains("novel-hidden")).toBe(false);

    // Step to ev 4 movie: selects requested movieQuality=2 (mv012) + allVol * bgmVol volume!
    stepForward(env.hooks);
    expect(openedMovies[0]).toMatchObject({
      id: "mv01",
      url: "assets/movie/mv012.mp4",
      subtitleUrl: "assets/subs/mv012.vtt",
      volume: 0.4,
    });
  });
});
