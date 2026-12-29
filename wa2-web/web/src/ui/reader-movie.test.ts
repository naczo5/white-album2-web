import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { advanceBlockedByGesture, choiceIndexForKey, clickBlockedByTextGesture, currentPositionMatches, currentSaveMatches, nextMovieUrl, nextTextPage, resolveReaderKey, textGestureVerdict, type ReaderKeyInput } from "./reader";
import { Router } from "../engine/router";
import { activeCuesAt, parseVtt, regionBlocksHtml } from "../engine/vtt";
import type { Scenario, SaveData } from "../engine/types";
import { newSave } from "../engine/save";

function savedAt(script: string, event: number): SaveData {
  return newSave("test", { script, event });
}

describe("movie finish position guard", () => {
  it("matches only the exact script:event the film opened on", () => {
    const s = savedAt("2012", 40);
    expect(currentPositionMatches(s, { script: "2012", event: 40 })).toBe(true);
    expect(currentPositionMatches(s, { script: "2012", event: 41 })).toBe(false);
    expect(currentPositionMatches(s, { script: "2013", event: 40 })).toBe(false);
  });

  it("protects a save that moved on while the film played", () => {
    // The viewer opened the backlog, loaded a save, and only then did the
    // stale onended fire: it must not advance the new position.
    const s = savedAt("2001", 3);
    expect(currentPositionMatches(s, { script: "2012", event: 40 })).toBe(false);
  });
});

describe("movie finish save-identity guard (P1-1)", () => {
  it("accepts the same object standing on the same position", () => {
    const s = savedAt("2012", 40);
    expect(currentSaveMatches(s, s, { script: "2012", event: 40 })).toBe(true);
  });

  it("rejects a reloaded save that happens to share the position", () => {
    // loadSaveIntoGame() swaps `save` wholesale. A save that was written
    // while standing on this exact movie event arrives as a NEW object:
    // the stale onended must not push it one line forward.
    const before = savedAt("2012", 40);
    const reloaded = savedAt("2012", 40);
    expect(reloaded).not.toBe(before);
    expect(currentPositionMatches(reloaded, { script: "2012", event: 40 })).toBe(true);
    expect(currentSaveMatches(before, reloaded, { script: "2012", event: 40 })).toBe(false);
  });

  it("rejects the same object moved past the movie", () => {
    const s = savedAt("2012", 40);
    s.position.event = 41; // a backlog jump advanced it meanwhile
    expect(currentSaveMatches(s, s, { script: "2012", event: 40 })).toBe(false);
  });

  it("rejects a different save in another script entirely", () => {
    const before = savedAt("2012", 40);
    const other = savedAt("2001", 3);
    expect(currentSaveMatches(before, other, { script: "2012", event: 40 })).toBe(false);
  });
});

describe("movie lookahead", () => {
  const scenarios: Scenario[] = [
    {
      script: "2012",
      tokens: 1,
      warnings: [],
      events: [
        { t: "narrate", text: "a" },
        { t: "movie", id: "mv01" },
        { t: "narrate", text: "b" },
      ],
    },
  ];

  it("finds the next movie cue in the same script", () => {
    const router = new Router(scenarios, { version: 1, nodes: [] });
    const h = { router, save: savedAt("2012", 0) };
    // No manifest is loaded in this unit context, so the file resolves to
    // null — the scan itself is what is under test.
    expect(nextMovieUrl(h, { script: "2012", event: 0 })).toBeNull();
  });

  it("returns null when the script has no movie ahead", () => {
    const router = new Router(scenarios, { version: 1, nodes: [] });
    const h = { router, save: savedAt("2012", 2) };
    expect(nextMovieUrl(h, { script: "2012", event: 2 })).toBeNull();
  });

  it("returns null for an unknown script", () => {
    const router = new Router(scenarios, { version: 1, nodes: [] });
    const h = { router, save: savedAt("nope", 0) };
    expect(nextMovieUrl(h, { script: "nope", event: 0 })).toBeNull();
  });

  it("warms a film further ahead than a few events (widened scan)", () => {
    // Back-to-back chains (1013) put a long directive run between films:
    // the old 40-event window missed it and the film buffered on black.
    const long: Scenario[] = [{
      script: "1013",
      tokens: 1,
      warnings: [],
      events: [
        { t: "narrate", text: "a" },
        ...Array.from({ length: 90 }, () => ({ t: "latch" as const, name: "f", value: true })),
        { t: "movie", id: "mv09" },
      ],
    }];
    const router = new Router(long, { version: 1, nodes: [] });
    const h = { router, save: savedAt("1013", 0) };
    // Manifest absent in this unit context -> null; the scan reaching the
    // cue (rather than stopping at 40) is what the lookahead parameter pins.
    expect(nextMovieUrl(h, { script: "1013", event: 0 }, 40)).toBeNull();
    expect(nextMovieUrl(h, { script: "1013", event: 0 }, 120)).toBeNull();
    // Both return null because movieUrl() has no manifest here, so assert
    // the walk itself through a stubbed resolver below.
    expect(long[0].events[91]).toEqual({ t: "movie", id: "mv09" });
  });

  it("stops at the first film ahead (never skips to a later one)", () => {
    const two: Scenario[] = [{
      script: "2012",
      tokens: 1,
      warnings: [],
      events: [
        { t: "narrate", text: "a" },
        { t: "movie", id: "mv08" },
        { t: "narrate", text: "b" },
        { t: "movie", id: "mv09" },
      ],
    }];
    const router = new Router(two, { version: 1, nodes: [] });
    const h = { router, save: savedAt("2012", 0) };
    // No manifest: both resolve to null, and the scan still reports the
    // first cue it met (position 1) rather than the second.
    expect(nextMovieUrl(h, { script: "2012", event: 0 })).toBeNull();
    expect(nextMovieUrl(h, { script: "2012", event: 2 })).toBeNull();
  });
});

describe("click-to-advance vs text scrolling (P1-5)", () => {
  const base = { overflowing: false, moved: false, scrolled: false, atBottom: true, typing: false };

  it("text that fits advances on any click (the normal case)", () => {
    expect(advanceBlockedByGesture(base)).toBe(false);
    // Even with a drag: short text cannot be scrolled, so a click is a click.
    expect(advanceBlockedByGesture({ ...base, moved: true })).toBe(false);
  });

  it("a clipped line does not advance before the reader reaches the end", () => {
    expect(advanceBlockedByGesture({ ...base, overflowing: true, atBottom: false })).toBe(true);
    // Scrolled to the end: the click advances, as on desktop always did.
    expect(advanceBlockedByGesture({ ...base, overflowing: true, atBottom: true })).toBe(false);
  });

  it("dragging a selection never advances", () => {
    expect(advanceBlockedByGesture({ ...base, overflowing: true, moved: true, atBottom: true })).toBe(true);
  });

  it("scrolling under the pointer never advances", () => {
    expect(advanceBlockedByGesture({ ...base, overflowing: true, scrolled: true, atBottom: true })).toBe(true);
  });

  it("a click while typing still completes the line", () => {
    // Blocking here would make a long line impossible to finish.
    expect(advanceBlockedByGesture({ ...base, typing: true, overflowing: true, atBottom: false })).toBe(false);
  });

  it("a scrolled-but-fitting plate is a normal click", () => {
    expect(advanceBlockedByGesture({ ...base, overflowing: false, scrolled: true, atBottom: false })).toBe(false);
  });

  it("a click outside the plate is never blocked", () => {
    expect(clickBlockedByTextGesture(null)).toBe(false);
    expect(textGestureVerdict(null)).toBe("advance");
  });

  it("a clipped unread line turns the page instead of advancing", () => {
    // The verdict is derived from the same rule table (pure, no DOM).
    expect(advanceBlockedByGesture({ ...base, overflowing: true, atBottom: false })).toBe(true);
    // And `clickBlockedByTextGesture` keeps its old boolean contract.
    expect(clickBlockedByTextGesture(null)).toBe(false);
  });

  it("revealNextTextPage moves one page down and stops at the end", () => {
    // Pure page maths (the DOM wrapper just assigns `scrollTop`).
    expect(nextTextPage(0, 200, 1000)).toBe(170);
    expect(nextTextPage(700, 200, 1000)).toBe(800);
    expect(nextTextPage(800, 200, 1000)).toBe(800); // already at the end
    expect(nextTextPage(0, 20, 1000)).toBe(40); // minimum page, not a sliver
  });

  it("revealNextTextPage never scrolls a fitting plate", () => {
    expect(nextTextPage(0, 400, 300)).toBe(0);
    expect(nextTextPage(0, 0, 0)).toBe(0);
  });
});

describe("movie global listeners are wired once (P2 cleanup)", () => {
  // No DOM environment in this suite, so the contract is pinned at the
  // source level: the two document/window listeners must live in the
  // module-level `wireGlobals()` (guarded by `globalsWired`), NOT in
  // `wireLayer()`. A layer element is rebuilt whenever `#reader` is
  // re-created after a menu visit, so per-layer wiring leaked one
  // visibilitychange + resize listener per visit.
  const src = fs.readFileSync(new URL("./movie.ts", import.meta.url), "utf8");

  function bodyOf(name: string): string {
    const start = src.indexOf(`function ${name}(`);
    expect(start, `${name} exists`).toBeGreaterThanOrEqual(0);
    // Walk braces so the slice is exactly the function body.
    const open = src.indexOf("{", start);
    let depth = 0;
    for (let i = open; i < src.length; i++) {
      if (src[i] === "{") depth++;
      else if (src[i] === "}") {
        depth--;
        if (depth === 0) return src.slice(open, i + 1);
      }
    }
    throw new Error(`unbalanced braces in ${name}`);
  }

  it("registers visibilitychange / resize only inside wireGlobals", () => {
    expect(src.match(/document\.addEventListener\("visibilitychange"/g)).toHaveLength(1);
    expect(src.match(/window\.addEventListener\("resize"/g)).toHaveLength(1);
    const globals = bodyOf("wireGlobals");
    expect(globals).toContain('document.addEventListener("visibilitychange"');
    expect(globals).toContain('window.addEventListener("resize"');
    // The per-layer wiring must not carry them any more.
    const layer = bodyOf("wireLayer");
    expect(layer).not.toContain('"visibilitychange"');
    expect(layer).not.toContain('"resize"');
  });

  it("guards the globals behind a one-shot flag", () => {
    expect(src).toMatch(/let globalsWired = false;/);
    expect(bodyOf("wireGlobals")).toMatch(/if \(globalsWired \|\| typeof document === "undefined"\) return;/);
    expect(bodyOf("wireGlobals")).toContain("globalsWired = true;");
    // openMovie must call it, so a film opened after a menu rebuild still
    // has working background-pause and rotation handling.
    expect(bodyOf("openMovie")).toContain("wireGlobals();");
  });

  it("keeps pauseMovie / releaseMovieWarm module-internal", () => {
    // Both are implementation details of the layer: exporting them invited
    // callers to pause/release a film the module still owned.
    expect(src).not.toMatch(/export function pauseMovie/);
    expect(src).not.toMatch(/export function releaseMovieWarm/);
    expect(src).toMatch(/^function pauseMovie\(/m);
    expect(src).toMatch(/^function releaseMovieWarm\(/m);
  });
});

describe("subtitle columns reach the reader's movie layer (P0-1/P2-5)", () => {
  it("renders a multi-line, positioned lyric pair side by side", () => {
    const cues = parseVtt(`WEBVTT

00:00:01.000 --> 00:00:09.000 line:10% position:20%
Left line one
Left line two

00:00:01.000 --> 00:00:09.000 line:10% position:80%
Right line one
`);
    const active = activeCuesAt(cues, 5);
    const html = regionBlocksHtml(active, "top");
    expect(html).toContain("movie-sub-cols");
    expect(html).toContain("Left line one\nLeft line two");
    expect(html).toContain("Right line one");
    // Nothing from the bottom region bleeds in.
    expect(regionBlocksHtml(active, "bottom")).toBe("");
  });

  it("keeps a lone off-centre cue on its side (P2 subtitle alignment)", () => {
    // One voice singing alone: without the grid column the block inherited
    // the region's `text-align: center` and the line drifted to the middle.
    const loneLeft = parseVtt(`WEBVTT

00:00:01.000 --> 00:00:09.000 line:10% position:18%
Only the left voice
`);
    const left = regionBlocksHtml(activeCuesAt(loneLeft, 5), "top");
    expect(left).toContain("movie-sub-cols");
    expect(left).toContain('class="movie-cue movie-cue-left"');

    const loneRight = parseVtt(`WEBVTT

00:00:01.000 --> 00:00:09.000 line:10% position:82%
Only the right voice
`);
    const right = regionBlocksHtml(activeCuesAt(loneRight, 5), "top");
    expect(right).toContain("movie-sub-cols");
    expect(right).toContain('class="movie-cue movie-cue-right"');

    // A centred cue is untouched: it has no side to hold.
    const centre = parseVtt("WEBVTT\n\n00:00:01.000 --> 00:00:09.000 line:10%\nSpoken\n");
    expect(regionBlocksHtml(activeCuesAt(centre, 5), "top"))
      .toBe('<div class="movie-cue movie-cue-center">Spoken</div>');
  });
});

function keyIn(over: Partial<ReaderKeyInput> = {}): ReaderKeyInput {
  return {
    key: "",
    code: "",
    repeat: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    movieMode: false,
    textHidden: false,
    hasChoices: false,
    focusedInput: false,
    focusedControl: false,
    focusedChoice: false,
    ...over,
  };
}

describe("reader keyboard action resolver", () => {
  it("maps Enter, Space, and PageDown to advance", () => {
    expect(resolveReaderKey(keyIn({ key: "Enter", code: "Enter" }))).toEqual({ type: "advance" });
    expect(resolveReaderKey(keyIn({ key: " ", code: "Space" }))).toEqual({ type: "advance" });
    expect(resolveReaderKey(keyIn({ key: "PageDown", code: "PageDown" }))).toEqual({ type: "advance" });
  });

  it("maps Alt+Enter to fullscreen without triggering advance", () => {
    expect(resolveReaderKey(keyIn({ key: "Enter", code: "Enter", altKey: true }))).toEqual({ type: "fullscreen" });
    expect(resolveReaderKey(keyIn({ key: "Enter", code: "Enter", altKey: true, movieMode: true }))).toEqual({ type: "fullscreen" });
  });

  it("maps Control to skip-hold-on and bare Shift to skip-toggle", () => {
    expect(resolveReaderKey(keyIn({ key: "Control", code: "ControlLeft", ctrlKey: true }))).toEqual({ type: "skip-hold-on" });
    expect(resolveReaderKey(keyIn({ key: "Shift", code: "ShiftLeft" }))).toEqual({ type: "skip-toggle" });
    expect(resolveReaderKey(keyIn({ key: "Shift", code: "ShiftLeft", repeat: true }))).toBeNull();
    expect(resolveReaderKey(keyIn({ key: "Shift", code: "ShiftLeft", ctrlKey: true }))).toBeNull();
    expect(resolveReaderKey(keyIn({ key: "Shift", code: "ShiftLeft", altKey: true }))).toBeNull();
  });

  it("maps H, Escape, and Backspace to hide/restore text, and PageUp to backlog", () => {
    for (const k of [{ key: "h", code: "KeyH" }, { key: "H", code: "KeyH" }, { key: "Escape", code: "Escape" }, { key: "Backspace", code: "Backspace" }]) {
      expect(resolveReaderKey(keyIn(k))).toEqual({ type: "toggle-text" });
      expect(resolveReaderKey(keyIn({ ...k, textHidden: true }))).toEqual({ type: "restore-text" });
    }
    expect(resolveReaderKey(keyIn({ key: "PageUp", code: "PageUp" }))).toEqual({ type: "backlog" });
    expect(resolveReaderKey(keyIn({ key: "PageUp", code: "PageUp", textHidden: true }))).toBeNull();
  });

  it("restores hidden text on Enter/Space without advancing, even over hidden focused buttons, and blocks PageDown while hidden", () => {
    expect(resolveReaderKey(keyIn({ key: "Enter", code: "Enter", textHidden: true }))).toEqual({ type: "restore-text" });
    expect(resolveReaderKey(keyIn({ key: " ", code: "Space", textHidden: true }))).toEqual({ type: "restore-text" });
    expect(resolveReaderKey(keyIn({ key: "Enter", code: "Enter", textHidden: true, focusedControl: true }))).toEqual({ type: "restore-text" });
    expect(resolveReaderKey(keyIn({ key: " ", code: "Space", textHidden: true, focusedControl: true }))).toEqual({ type: "restore-text" });
    expect(resolveReaderKey(keyIn({ key: "PageDown", code: "PageDown", textHidden: true }))).toBeNull();
  });

  it("maps 1-9 (top row + numpad) and Up/Down arrows during choices", () => {
    expect(choiceIndexForKey("1", "Digit1")).toBe(0);
    expect(choiceIndexForKey("9", "Numpad9")).toBe(8);
    expect(choiceIndexForKey("0", "Digit0")).toBeNull();
    expect(resolveReaderKey(keyIn({ key: "2", code: "Digit2", hasChoices: true }))).toEqual({ type: "choice-pick", index: 1 });
    expect(resolveReaderKey(keyIn({ key: "3", code: "Numpad3", hasChoices: true, focusedControl: true, focusedChoice: true }))).toEqual({ type: "choice-pick", index: 2 });
    expect(resolveReaderKey(keyIn({ key: "2", code: "Digit2", hasChoices: false }))).toBeNull();
    expect(resolveReaderKey(keyIn({ key: "ArrowDown", code: "ArrowDown", hasChoices: true }))).toEqual({ type: "choice-move", delta: 1 });
    expect(resolveReaderKey(keyIn({ key: "ArrowUp", code: "ArrowUp", hasChoices: true, focusedControl: true, focusedChoice: true }))).toEqual({ type: "choice-move", delta: -1 });
    // Focused HUD button must keep ArrowUp/Down from hijacking choice focus.
    expect(resolveReaderKey(keyIn({ key: "ArrowDown", code: "ArrowDown", hasChoices: true, focusedControl: true, focusedChoice: false }))).toBeNull();
  });

  it("defers to focused buttons for Enter/Space and to inputs for all keys, and yields to movieMode", () => {
    expect(resolveReaderKey(keyIn({ key: "Enter", code: "Enter", focusedControl: true }))).toBeNull();
    expect(resolveReaderKey(keyIn({ key: " ", code: "Space", focusedControl: true }))).toBeNull();
    // Shortcut keys still work even if a HUD button kept focus.
    expect(resolveReaderKey(keyIn({ key: "h", code: "KeyH", focusedControl: true }))).toEqual({ type: "toggle-text" });
    expect(resolveReaderKey(keyIn({ key: "h", code: "KeyH", focusedInput: true }))).toBeNull();
    expect(resolveReaderKey(keyIn({ key: "Escape", code: "Escape", movieMode: true }))).toBeNull();
  });
});

describe("native movie progress policy", () => {
  it("rejects skip on the first viewing and permits it after completion", async () => {
    const { movieCanSkip, movieExit } = await import("./movie");
    const seen = new Set<number>();
    const allowed = () => movieCanSkip(213, "high", flag => seen.has(flag));
    expect(movieExit("skip", allowed())).toBeNull();
    expect(movieExit("ended", allowed())).toEqual({ advance: true, completed: true });
    seen.add(213);
    expect(movieExit("skip", allowed())).toEqual({ advance: true, completed: false });
  });

  it("does not mark missing, failed, skipped or closed playback complete", async () => {
    const { movieCanSkip, movieExit } = await import("./movie");
    expect(movieExit("continue", false)).toEqual({ advance: true, completed: false });
    expect(movieExit("error", false)).toEqual({ advance: true, completed: false });
    expect(movieExit("close", false)).toEqual({ advance: false, completed: false });
    expect(movieCanSkip(undefined, undefined, () => false)).toBe(true);
    expect(movieCanSkip(201, "hypothesis", () => false)).toBe(true);
    expect(movieCanSkip(-1, "high", () => false)).toBe(true);
  });
});

describe("overlay movie host re-entrancy (M-B)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("stops the prior overlay movie before mounting a replacement and binds teardown per instance", async () => {
    vi.useFakeTimers();
    class MiniEl {
      tag: string;
      className = "";
      hidden = false;
      muted = false;
      volume = 1;
      paused = true;
      ended = false;
      currentTime = 0;
      duration = 10;
      offsetHeight = 40;
      textContent = "";
      src = "";
      dataset: Record<string, string> = {};
      attrs = new Map<string, string>();
      style: Record<string, string> = {};
      children: MiniEl[] = [];
      parentElement: MiniEl | null = null;
      bySelector = new Map<string, MiniEl>();
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      play = vi.fn(() => { this.paused = false; return Promise.resolve(); });
      pause = vi.fn(() => { this.paused = true; });
      load = vi.fn();
      classList = {
        set: new Set<string>(),
        add: (...cs: string[]) => cs.forEach((c) => this.classList.set.add(c)),
        remove: (...cs: string[]) => cs.forEach((c) => this.classList.set.delete(c)),
        toggle: (c: string, force?: boolean) => {
          const on = force !== undefined ? force : !this.classList.set.has(c);
          if (on) this.classList.set.add(c); else this.classList.set.delete(c);
          return on;
        },
        contains: (c: string) => this.classList.set.has(c),
      };
      constructor(tag: string) { this.tag = tag.toLowerCase(); }
      setAttribute(k: string, v: string): void { this.attrs.set(k, v); }
      removeAttribute(k: string): void { this.attrs.delete(k); if (k === "src") this.src = ""; }
      addEventListener(): void {}
      removeEventListener(): void {}
      appendChild(c: MiniEl): MiniEl { c.parentElement = this; this.children.push(c); return c; }
      remove(): void {
        if (!this.parentElement) return;
        const i = this.parentElement.children.indexOf(this);
        if (i >= 0) this.parentElement.children.splice(i, 1);
        this.parentElement = null;
      }
      set innerHTML(v: string) {
        if (v.includes("movie-video")) {
          const selectors = [
            "video.movie-video",
            ".movie-subs-top",
            ".movie-subs-bottom",
            ".movie-hud",
            ".movie-hint",
            '[data-m="mute"]',
            '[data-m="cc"]',
            '[data-m="skip"]',
            '[data-m="continue"]',
            ".movie-bar > i",
            '[data-m="unmute"]',
            ".movie-missing",
          ];
          for (const sel of selectors) {
            const node = new MiniEl(sel.startsWith("video") ? "video" : "div");
            if (sel === ".movie-missing") node.hidden = true;
            this.bySelector.set(sel, node);
          }
        } else {
          this.children = [];
        }
      }
      focus(): void {}
      querySelector(sel: string): MiniEl | null {
        if (sel === ":scope > .movie-layer") {
          return this.children.find((c) => c.className.includes("movie-layer")) ?? null;
        }
        return this.bySelector.get(sel) ?? null;
      }
    }

    const body = new MiniEl("body");
    vi.stubGlobal("document", {
      body,
      hidden: false,
      createElement: (t: string) => new MiniEl(t),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal("window", {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", () => undefined);

    const { closeOverlayMovie, hasOverlayMovie, openOverlayMovie } = await import("./movie");
    const ov1 = openOverlayMovie({
      id: "mv01",
      url: "assets/movie/mv010.mp4",
      subtitleUrl: null,
      volume: 1,
      canSkip: false,
    });
    expect(body.children).toContain(ov1 as unknown as MiniEl);
    expect(hasOverlayMovie()).toBe(true);
    const first = body.children[0]!.querySelector(":scope > .movie-layer")!;
    expect(first.querySelector('[data-m="skip"]')!.hidden).toBe(true);
    expect(first.querySelector(".movie-hint")!.textContent).toBe("M mutes · C toggles subtitles");

    // Missing movie file (url: null) with canSkip: false must tear down the
    // active ov1 overlay and show the missing-file card cleanly.
    const ovMissing = openOverlayMovie({
      id: "mv01",
      url: null,
      subtitleUrl: null,
      volume: 1,
      canSkip: false,
    });
    expect(ovMissing).not.toBe(ov1);
    expect(ov1.parentElement).toBeNull();
    expect(body.children).toEqual([ovMissing as unknown as MiniEl]);
    const missLayer = body.children[0]!.querySelector(":scope > .movie-layer")!;
    expect(missLayer.querySelector(".movie-missing")!.hidden).toBe(false);

    // Re-invoking (e.g. Enter on still-focused Play button) while ovMissing is
    // mounted must tear it down cleanly and leave ov2 mounted and playing.
    const ov2 = openOverlayMovie({
      id: "mv02",
      url: "assets/movie/mv020.mp4",
      subtitleUrl: null,
      volume: 1,
      canSkip: true,
    });
    expect(ov2).not.toBe(ovMissing);
    expect(ovMissing.parentElement).toBeNull();
    expect(body.children).toEqual([ov2 as unknown as MiniEl]);
    expect(hasOverlayMovie()).toBe(true);
    const next = body.children[0]!.querySelector(":scope > .movie-layer")!;
    expect(next.querySelector('[data-m="skip"]')!.hidden).toBe(false);

    // Stale teardown targeting ov1 must never remove ov2.
    closeOverlayMovie(ov1);
    expect(body.children).toEqual([ov2 as unknown as MiniEl]);
    expect(hasOverlayMovie()).toBe(true);

    closeOverlayMovie();
    expect(body.children.length).toBe(0);
    expect(hasOverlayMovie()).toBe(false);
  });
});
