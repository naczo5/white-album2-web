import { afterEach, describe, expect, it, vi } from "vitest";
import {
  advanceInasPlayer,
  applyBmpRecord,
  bmpActionDelayMs,
  bmpActionsAt,
  bmpFadeMs,
  bmpGeometry,
  bmpStylePlan,
  clearBmp,
  createInasPlayer,
  paintBmp,
  paintBmpPhase,
  resolveBmpBase,
  SCRIPT_FRAME_MS,
  type BmpLayer,
  type BmpRec,
} from "./bmp";
import { loadManifest } from "../engine/assets";
import type { InasAnimation } from "../engine/types";

function rec(partial: Partial<BmpRec> & { ev: number }): BmpRec {
  return { conf: "high", ...partial } as BmpRec;
}

describe("BMP overlay timeline", () => {
  const recs = [
    rec({ ev: 1, bmp: { id: 0, file: "a.tga", z: 14 } }),
    rec({ ev: 1, bmpAlpha: { id: 0, alpha: 0, frames: 0 } }),
    rec({ ev: 2, bmpAlpha: { id: 0, alpha: 128, frames: 60 } }),
    rec({ ev: 2, wait: 120 }),
    rec({ ev: 2, bmpAlpha: { id: 0, alpha: 0, frames: 60 } }),
    rec({ ev: 2, wait: 60 }),
    rec({ ev: 2, bmpRelease: 0 }),
    rec({ ev: 0, bmp: { id: 1, file: "b.tga", z: 3 } }),
    rec({ ev: 3, bmpMove: { id: 1, x: 641, y: 361 } }),
    rec({ ev: 3, bmpScale: { id: 1, x: 640, y: 360, scale: 2 } }),
    rec({ ev: 3, bmpRect: { id: 1, x: 10, y: 20, w: 300, h: 200 } }),
    rec({ ev: 4, bmpRelease: 1 }),
    rec({ ev: 3, bmp: { id: 2, file: "c.tga", z: 99 }, conf: "hypothesis" }),
  ];

  it("settles earlier events and keeps source order at the current event", () => {
    const base = resolveBmpBase(recs, 2);
    expect([...base.keys()]).toEqual([0, 1]);
    expect(base.get(0)?.alpha).toBe(0);
    expect(base.get(1)?.z).toBe(3);
    const actions = bmpActionsAt(recs, 2);
    expect(actions.map((r) => r.bmpAlpha ? `a${r.bmpAlpha.alpha}` :
      r.wait !== undefined ? `w${r.wait}` : `r${r.bmpRelease}`))
      .toEqual(["a128", "w120", "a0", "w60", "r0"]);
  });

  it("applies load/alpha/move/rect/scale and release", () => {
    const state = new Map<number, BmpLayer>();
    for (const r of recs.filter((x) => x.ev <= 3 && x.conf === "high")) {
      applyBmpRecord(state, r);
    }
    expect(state.has(0)).toBe(false);
    const one = state.get(1)!;
    expect(one).toMatchObject({ x: 10, y: 20, w: 300, h: 200, z: 3 });
    expect(one).toMatchObject({ pivotX: 640, pivotY: 360, scale: 2 });
    // id 2 only exists as a hypothesis row.
    expect(state.has(2)).toBe(false);
  });

  it("keeps bitmap position when zoom changes its pivot", () => {
    const state = new Map<number, BmpLayer>();
    applyBmpRecord(state, rec({ ev: 0, bmp: { id: 1, file: "a.tga", z: 0 } }));
    applyBmpRecord(state, rec({ ev: 0, bmpMove: { id: 1, x: 20, y: 30 } }));
    applyBmpRecord(state, rec({ ev: 0, bmpScale: { id: 1, x: 640, y: 360, scale: 2 } }));
    expect(state.get(1)).toMatchObject({ x: 20, y: 30, pivotX: 640, pivotY: 360, scale: 2 });
    expect(bmpGeometry(state.get(1)!)).toMatchObject({
      left: "20px", top: "30px", transformOrigin: "620px 330px", transform: "scale(2)",
    });
    expect(bmpGeometry({ id: 2, file: "b", z: 0, alpha: 255 })).toMatchObject({
      left: "0px", top: "0px", width: "auto", height: "auto", transformOrigin: "0px 0px",
    });
  });

  it("ignores hypothesis records and non-BMP rows", () => {
    expect(bmpActionsAt([...recs, rec({ ev: 3, wait: 30, conf: "hypothesis" })], 3)
      .some((r) => r.wait === 30)).toBe(false);
    expect(bmpActionsAt([rec({ ev: 1, cal: { year: 2010, month: 1, day: 1, dow: 0 } })], 1))
      .toEqual([]);
  });

  it("retires world bitmaps on backdrop reuse while preserving other slots and later loads", () => {
    const records = [
      rec({ ev: 1, bmp: { id: 0, file: "a.tga", z: 1, independent: false } }),
      rec({ ev: 1, bmp: { id: 1, file: "b.tga", z: 1, independent: true } }),
      rec({ ev: 1, bmp: { id: 2, file: "old.tga", z: 1 } }),
      rec({ ev: 2, layer: "bak", bgReuse: true }),
      rec({ ev: 2, bmp: { id: 0, file: "new.tga", z: 1, independent: false } }),
    ];
    const state = resolveBmpBase(records, 2);
    const [reuse, load] = bmpActionsAt(records, 2);
    applyBmpRecord(state, reuse!);
    expect([...state.keys()]).toEqual([1, 2]);
    applyBmpRecord(state, load!);
    expect(state.get(0)?.file).toBe("new.tga");
    expect(resolveBmpBase(records, 3)).toEqual(state);
  });

  it("plans a sticky fade: non-alpha actions leave transition/opacity alone", () => {
    const layer: BmpLayer = {
      id: 0, file: "a.tga", z: 14, alpha: 128, mode: 3,
    };
    const fade = bmpStylePlan(layer, 1000, true);
    expect(Number(fade.zIndex)).toBeGreaterThan(Number(bmpStylePlan({ ...layer, independent: false }).zIndex));
    expect(Number(bmpStylePlan({ ...layer, z: 0, independent: false }).zIndex)).toBeGreaterThan(2);
    expect(fade.mixBlendMode).toBe("plus-lighter");
    expect(fade.transition).toBe("opacity 1000ms linear");
    expect(Number(fade.opacity)).toBeCloseTo(128 / 255, 5);
    // A following Wait/Move must not reset the live transition.
    const hold = bmpStylePlan(layer, 0, false);
    expect(hold.transition).toBeUndefined();
    expect(hold.opacity).toBeUndefined();
    expect(hold.mixBlendMode).toBe("plus-lighter");
    expect(bmpStylePlan({ ...layer, mode: 4 }).mixBlendMode).toBe("screen");
    expect(bmpStylePlan({ ...layer, mode: 6 }).mixBlendMode).toBe("multiply");
    // A rect layer fills its box; the default is contain.
    expect(bmpStylePlan({ ...layer, w: 10, h: 20 }).objectFit).toBe("fill");
    expect(bmpStylePlan(layer).objectFit).toBe("contain");
  });

  it("converts engine frames at 60 Hz and bounds waits", () => {
    expect(SCRIPT_FRAME_MS).toBeCloseTo(1000 / 60, 5);
    expect(bmpFadeMs(0)).toBe(0);
    expect(bmpFadeMs(-1)).toBe(0);
    expect(bmpFadeMs(60)).toBe(1000);
    expect(bmpFadeMs(10_000)).toBe(10_000);
    expect(bmpActionDelayMs(rec({ ev: 1, wait: 60 }))).toBe(1000);
    expect(bmpActionDelayMs(rec({ ev: 1, wait: 99_999 }))).toBe(10_000);
    expect(bmpActionDelayMs(rec({ ev: 1 }))).toBe(0);
  });

  it("handles SetBmpZoom2 0..100 scale, LoadBmpAnime, and INAS clip loops", () => {
    const state = new Map<number, BmpLayer>();
    applyBmpRecord(state, rec({ ev: 1, bmpAnime: { id: 4, file: "rain.ani", folder: "sub", z: 255, independent: true } }));
    applyBmpRecord(state, rec({ ev: 1, bmpScale: { id: 4, x: 100, y: 200, scale: 25 } }));
    const layer = state.get(4)!;
    expect(layer).toMatchObject({ anime: true, folder: "sub", z: 255, independent: true, scale: 25 });

    const anim: InasAnimation = {
      rate: 60,
      textures: ["tex0.tga"],
      frames: [[[0, 0, 0, 16, 16, 0, 0]], [[0, 16, 0, 16, 16, 0, 0]]],
      clips: [[[2, 1, 0], [1, 0, 1], [1, 1, 1], [3, 0, 0], [0, 0, 0]]],
    };
    let p = createInasPlayer();
    p = advanceInasPlayer(p, anim, 60);
    expect(p.frame).toBe(0);
    p = advanceInasPlayer(p, anim, 60);
    expect(p.frame).toBe(1);
    p = advanceInasPlayer(p, anim, 60);
    expect(p.frame).toBe(0); // repeated via op=2 arg=1 -> 2 total iterations before wrapping op=0
  });
});

describe("animated world BMP canvas retirement cloning (M1)", () => {
  afterEach(() => {
    clearBmp();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("copies bitmap pixels onto outgoing canvas clones in paintBmp and paintBmpPhase", async () => {
    vi.useFakeTimers();
    const origFetch = globalThis.fetch;
    const drawCalls: { target: unknown; args: unknown[] }[] = [];

    class FakeClassList {
      private s = new Set<string>();
      add(cls: string): void { this.s.add(cls); }
      remove(cls: string): void { this.s.delete(cls); }
      toggle(cls: string, force?: boolean): boolean {
        const on = force ?? !this.s.has(cls);
        if (on) this.s.add(cls); else this.s.delete(cls);
        return on;
      }
      contains(cls: string): boolean { return this.s.has(cls); }
    }

    const makeStyle = () => {
      const m = new Map<string, string>();
      return {
        setProperty(k: string, v: string) { m.set(k, v); },
        getPropertyValue(k: string) { return m.get(k) ?? ""; },
        removeProperty(k: string) { m.delete(k); },
      } as Record<string, unknown>;
    };

    class FakeCanvasEl {
      tagName = "CANVAS";
      className = "";
      classList = new FakeClassList();
      dataset: Record<string, string> = {};
      style: Record<string, unknown> = makeStyle();
      parentElement: FakeDiv | null = null;
      width = 0;
      height = 0;
      get isConnected() { return this.parentElement !== null; }
      cloneNode(): FakeCanvasEl {
        const c = new FakeCanvasEl();
        c.className = this.className;
        c.dataset = { ...this.dataset };
        c.style = makeStyle();
        return c;
      }
      removeAttribute(k: string): void {
        if (k === "data-id") delete this.dataset.id;
      }
      after(node: FakeCanvasEl): void {
        if (!this.parentElement) return;
        const idx = this.parentElement.children.indexOf(this);
        node.parentElement = this.parentElement;
        if (idx >= 0) this.parentElement.children.splice(idx + 1, 0, node);
        else this.parentElement.children.push(node);
      }
      remove(): void {
        if (!this.parentElement) return;
        this.parentElement.children = this.parentElement.children.filter((ch) => ch !== this);
        this.parentElement = null;
      }
      getContext() {
        return {
          clearRect: () => undefined,
          drawImage: (...args: unknown[]) => drawCalls.push({ target: this, args }),
        };
      }
    }

    class FakeDiv {
      tagName = "DIV";
      className = "";
      classList = new FakeClassList();
      dataset: Record<string, string> = {};
      style: Record<string, unknown> = makeStyle();
      children: (FakeDiv | FakeCanvasEl)[] = [];
      parentElement: FakeDiv | null = null;
      clientWidth = 1280;
      clientHeight = 720;
      get isConnected() { return true; }
      setAttribute(): void {}
      removeAttribute(): void {}
      closest() { return null; }
      remove(): void {
        if (!this.parentElement) return;
        this.parentElement.children = this.parentElement.children.filter((ch) => ch !== this);
        this.parentElement = null;
      }
      querySelector(sel: string): FakeDiv | FakeCanvasEl | null {
        return this.querySelectorAll(sel)[0] ?? null;
      }
      querySelectorAll(sel: string): (FakeDiv | FakeCanvasEl)[] {
        const directOnly = sel.startsWith(":scope >");
        const lastSeg = sel.split(">").pop()!.trim();
        const wantNotRetiring = lastSeg.includes(":not(.stage-bmp-retiring)");
        const cleanSeg = lastSeg.replace(/:not\([^)]+\)/g, "");
        const tagM = /^([a-z0-9]+)/i.exec(cleanSeg);
        const clsM = [...cleanSeg.matchAll(/\.([a-z0-9_-]+)/gi)].map((m) => m[1]!);
        const attrM = /\[data-id="([^"]+)"\]/.exec(cleanSeg);
        const collect = (node: FakeDiv, direct: boolean): (FakeDiv | FakeCanvasEl)[] =>
          direct
            ? [...node.children]
            : node.children.flatMap((c) => [c, ...(c instanceof FakeDiv ? collect(c, false) : [])]);
        // Sibling chain `:scope > .stage-bmp-space > .stage-bmp...` searches space children directly.
        let pool: (FakeDiv | FakeCanvasEl)[];
        if (sel.includes(".stage-bmp-space >")) {
          const spaces = this.children.filter((c) => c.className.split(/\s+/).includes("stage-bmp-space"));
          pool = spaces.flatMap((s) => (s instanceof FakeDiv ? s.children : []));
        } else {
          pool = collect(this, directOnly && !sel.includes(" > ", 8));
        }
        return pool.filter((el) => {
          if (tagM && el.tagName !== tagM[1]!.toUpperCase()) return false;
          const classes = el.className.split(/\s+/);
          for (const cls of clsM) if (!classes.includes(cls)) return false;
          if (wantNotRetiring && classes.includes("stage-bmp-retiring")) return false;
          if (attrM && el.dataset.id !== attrM[1]) return false;
          return true;
        });
      }
      appendChild<T extends FakeDiv | FakeCanvasEl>(ch: T): T {
        ch.parentElement = this;
        this.children.push(ch);
        return ch;
      }
    }

    vi.stubGlobal("HTMLCanvasElement", FakeCanvasEl);
    vi.stubGlobal("document", {
      createElement: (tag: string) => (tag === "canvas" ? new FakeCanvasEl() : new FakeDiv()),
    });
    vi.stubGlobal("window", {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      getComputedStyle: () => ({ opacity: "1" }),
    });
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        version: 1,
        images: { "tex0.tga": "img/tex0.png" },
        bgm: {},
        sfx: {},
        voice: {},
        animations: {
          "rain.ani": {
            rate: 60,
            textures: ["tex0.tga"],
            frames: [[[0, 0, 0, 16, 16, 0, 0]]],
            clips: [[[1, 0, 10]]],
          },
        },
      }),
    }) as Response) as typeof fetch;

    try {
      await loadManifest("assets/manifest.json");
      const stage = new FakeDiv() as unknown as HTMLElement;
      const recs: BmpRec[] = [
        rec({ ev: 1, bmpAnime: { id: 0, file: "rain.ani", z: 2, independent: false } }),
        rec({ ev: 2, layer: "bak", bgReuse: true, fadeMs: 300 }),
      ];

      paintBmp(stage, "1001", 1, recs, "", undefined, () => 0);
      const liveCanvas = (stage as unknown as FakeDiv).querySelectorAll("canvas.stage-bmp")[0] as FakeCanvasEl;
      expect(liveCanvas).toBeTruthy();
      expect(liveCanvas.width).toBe(1280);
      expect(liveCanvas.height).toBe(720);

      // Forward transition retiring the animated canvas via paintBmp must copy pixels onto the clone.
      paintBmp(stage, "1001", 2, recs, "", undefined, () => 300);
      expect(drawCalls.some((d) => d.args[0] === liveCanvas && d.args[1] === 0 && d.args[2] === 0)).toBe(true);
      const clone1 = drawCalls.find((d) => d.args[0] === liveCanvas)!.target as FakeCanvasEl;
      expect(clone1.width).toBe(1280);
      expect(clone1.height).toBe(720);

      // Phase transition path (`paintBmpPhase`) retiring a world animation must copy pixels too.
      clearBmp(stage);
      drawCalls.length = 0;
      paintBmpPhase(stage, recs, [recs[0]!], 1, "", undefined, () => 0);
      const live2 = (stage as unknown as FakeDiv).querySelectorAll("canvas.stage-bmp")[0] as FakeCanvasEl;
      paintBmpPhase(stage, recs, [recs[1]!], 2, "", undefined, () => 300);
      const clone2 = drawCalls.find((d) => d.args[0] === live2)?.target as FakeCanvasEl | undefined;
      expect(clone2).toBeTruthy();
      expect(clone2?.width).toBe(1280);
      expect(clone2?.height).toBe(720);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
