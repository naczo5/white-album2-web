import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { setUiLang, uiLang } from "./i18n";
import { newSave } from "../engine/save";
import { Router } from "../engine/router";
import type {
  CfgData, Flags, FlowData, LinksData, Scenario, SysProfile, SysSlotsTable, TerminalsData,
} from "../engine/types";
import { GUIDE_ROUTES, guideOptionText, renderGuide } from "./guide";

// The committed flow source is always present (no BYOA corpus needed) and
// pins the hand-authored route table against the real node/option set.
const realFlow = JSON.parse(
  fs.readFileSync(fileURLToPath(new URL("../../../data/flow.json", import.meta.url)), "utf8"),
) as FlowData;

const guide = {
  endings: [
    { id: "cc-koharu", chapter: "closing", name: "Sugiura Koharu End", unlock: "Koharu chain", status: "EXPERT_SOURCED" },
    { id: "ic-end", chapter: "intro", name: "Introductory Chapter End", unlock: "read to end", status: "EXPERT_SOURCED" },
  ],
  recommended_order: ["ic-end", "cc-koharu"],
};

function fakeEl(): HTMLElement {
  return {
    innerHTML: "",
    querySelector: () => null,
    querySelectorAll: () => [],
  } as unknown as HTMLElement;
}

function render(opts: {
  spoiler?: boolean;
  seenEnding?: boolean;
  picks?: Record<string, number>;
  scenarios?: Map<string, Scenario>;
  profile?: SysProfile | null;
  dev?: boolean;
  guideData?: { endings: typeof guide.endings; recommended_order?: string[] };
} = {}): string {
  const el = fakeEl();
  const save = newSave("test", { script: "1001", event: 0 });
  if (opts.seenEnding) save.endings.push("cc-koharu");
  Object.assign(save.picks, opts.picks ?? {});
  renderGuide(el, realFlow, opts.guideData ?? guide, save, opts.spoiler ?? false, () => {}, {
    scenarios: opts.scenarios,
    profile: opts.profile,
    dev: opts.dev,
  });
  return el.innerHTML;
}

function fakeProfile(endings: string[]): SysProfile {
  return {
    version: 1,
    importedAt: "2026-01-01T00:00:00Z",
    readKeys: [],
    visited: [],
    endings,
    seenPicks: {},
    cg: [],
    music: [],
    movies: [],
  } as unknown as SysProfile;
}

describe("guide walkthrough layout", () => {
  it.each([
    ["ja", "◆ セーブ 1", "自動的に終章が始まります"],
    ["zh-CN", "◆ 存档 1", "自动进入终章"],
  ] as const)("localizes the %s walkthrough without changing option text", (lang, marker, note) => {
    const prev = uiLang();
    try {
      setUiLang(lang);
      const html = render();
      expect(html).toContain(marker);
      expect(html).toContain(note);
      expect(html).toContain("I feel strangely at ease with her.");
    } finally {
      setUiLang(prev);
    }
  });

  it("lists one section per ending in recommended order, ending title on top", () => {
    const html = render();
    const ic = html.indexOf('id="guide-route-ic-end"');
    const koharu = html.indexOf('id="guide-route-cc-koharu"');
    expect(ic).toBeGreaterThan(-1);
    expect(koharu).toBeGreaterThan(ic);
    expect(html.indexOf("Introductory Chapter End")).toBeLessThan(
      html.indexOf("Sugiura Koharu End"),
    );
    // The choice-less ic-end section carries its note only — no redundant
    // "No choices on this route." line underneath it.
    expect(html).toContain("No choices. Play to the end");
    expect(html).not.toContain("No choices on this route.");
  });

  it("shows the dated picks going down, with save markers, and no blur anywhere", () => {
    for (const spoiler of [false, true]) {
      const html = render({ spoiler });
      expect(html).not.toContain("data-spoiler");
      expect(html).not.toContain("spoiler-body");
      expect(html).toContain("◆ Save 1");
      expect(html).toContain("◆ Save 4");
      // First and last Koharu picks, in order, with their in-game dates.
      const first = html.indexOf("I feel strangely at ease with her.");
      const last = html.indexOf("Go to work");
      expect(first).toBeGreaterThan(-1);
      expect(last).toBeGreaterThan(first);
      expect(html).toContain("12/1");
    }
  });

  it("marks picks the player already saved, and flags a different saved pick", () => {
    const html = render({ picks: { "2003-242": 2, "2003-982": 2 } });
    expect(html).toContain("picked</span>");
    expect(html).toContain("different pick saved");
    expect(html).toContain('class="guide-pick picked"');
  });

  it("marks reached endings as seen", () => {
    expect(render({ seenEnding: true })).toContain('class="badge ok">seen');
    expect(render()).not.toContain('class="badge ok">seen');
  });

  it("marks endings seen only in the imported profile as seen too (union)", () => {
    const html = render({ profile: fakeProfile(["cc-koharu"]) });
    expect(html).toContain('class="badge ok">seen');
    // Partial progress: the other ending stays unseen.
    expect(html.match(/badge ok">seen/g) ?? []).toHaveLength(1);
    expect(render({ profile: fakeProfile([]) })).not.toContain('class="badge ok">seen');
  });

  it("without recommended_order lists endings in data order and never links a dead anchor", () => {
    const html = render({ guideData: { endings: guide.endings } });
    expect(html).not.toContain("#guide-order");
    expect(html.indexOf('id="guide-route-cc-koharu"')).toBeGreaterThan(-1);
    expect(html.indexOf('id="guide-route-ic-end"')).toBeGreaterThan(
      html.indexOf('id="guide-route-cc-koharu"'),
    );
    // Nav anchors match the rendered sections one-to-one.
    expect(html).toContain('href="#guide-route-cc-koharu"');
    expect(html).toContain('href="#guide-route-ic-end"');
  });

  it("with no endings renders no nav, no empty list, and no sections", () => {
    const html = render({ guideData: { endings: [] } });
    expect(html).not.toContain("<nav");
    expect(html).not.toContain("<ol");
    expect(html).not.toContain("guide-route");
    expect(html).toContain("Guide");
  });

  it("dev mode shows the raw flow date annotation; player mode shows the clean date", () => {
    const devHtml = render({ dev: true });
    expect(devHtml).toContain("12/24 cont.?");
    const html = render();
    expect(html).not.toContain("12/24 cont.?");
    expect(html).toContain("12/24");
  });

  it("quotes option wording from the loaded translation, not flow.json", () => {
    // A Todokanai-style 2019 script: same choice, different wording.
    const events: Scenario["events"] = [];
    events[1484] = {
      t: "choice",
      options: [
        { n: 1, text: "I'll give Chiaki a call.", goto: null },
        { n: 2, text: "I'll show up at the editing department.", goto: null },
        { n: 3, text: "I can't be thinking about these things.", goto: null },
      ],
    };
    const scenarios = new Map<string, Scenario>([
      ["2019", { script: "2019", tokens: events.length, events, warnings: [] }],
    ]);
    const html = render({ scenarios });
    expect(html).toContain("I can't be thinking about these things.");
    expect(html).not.toContain("I had no right to think any of this");
    // Without scenarios, flow.json wording is the fallback.
    expect(render()).toContain("I had no right to think any of this");
  });
});

describe("guideOptionText", () => {
  it("falls back to flow text for absent scripts and unknown options", () => {
    const node = realFlow.nodes.find((n) => n.id === "2019-1484")!;
    expect(guideOptionText(undefined, node, 3)).toBe("I had no right to think any of this");
    expect(guideOptionText(new Map(), node, 99)).toBe("");
  });
});

describe("GUIDE_ROUTES integrity", () => {
  it("every pick references a real flow node and option", () => {
    const byId = new Map(realFlow.nodes.map((n) => [n.id, n]));
    for (const route of GUIDE_ROUTES) {
      for (const [nodeId, n] of route.picks) {
        const node = byId.get(nodeId);
        expect(node, `${route.ending} -> ${nodeId}`).toBeDefined();
        expect(
          node!.options.some((o) => o.n === n),
          `${route.ending} -> ${nodeId} opt ${n}`,
        ).toBe(true);
      }
    }
  });

  it("covers every ending in the committed endings data exactly once", () => {
    const endings = JSON.parse(
      fs.readFileSync(fileURLToPath(new URL("../../../data/endings.json", import.meta.url)), "utf8"),
    ) as { endings: { id: string }[] };
    expect(GUIDE_ROUTES.map((r) => r.ending).sort()).toEqual(
      endings.endings.map((e) => e.id).sort(),
    );
  });

  it("lists picks in flow order within each route (no backtracking)", () => {
    const order = new Map(realFlow.nodes.map((n, i) => [n.id, i]));
    for (const route of GUIDE_ROUTES) {
      const idx = route.picks.map(([id]) => order.get(id)!);
      const sorted = [...idx].sort((a, b) => a - b);
      expect(idx, route.ending).toEqual(sorted);
    }
  });
});

// Corpus-gated (BYOA): replay every GUIDE_ROUTES sequence through the
// shipped Router + cfg on real built data, so the walkthrough picks cannot
// silently drift from what the engine actually accepts. Seeding (start
// script + profile game flags) mirrors engine/playthrough.test.ts, whose
// gating picks match endings.json's unlock chains.
//
// `extra-fugutaiten` has no picks and is a Special replay (entry 4000);
// its playback is covered by the Extras replay cases in
// playthrough.test.ts, so it is excluded here.
const WA2_DATA = process.env.WA2_DATA_DIR;

const GUIDE_ROUTE_SEEDS: Record<string, { start: string; gflags: Record<string, number> }> = {
  "ic-end": { start: "1001", gflags: {} },
  "cc-koharu": { start: "2001", gflags: { "0": 1 } },
  "cc-normal1": { start: "2001", gflags: { "0": 1 } },
  "cc-chiaki-normal": { start: "2001", gflags: { "0": 1 } },
  "cc-chiaki-true": { start: "2001", gflags: { "0": 1, "1": 1 } },
  "cc-mari": { start: "2001", gflags: { "0": 1 } },
  "cc-setsuna": { start: "2001", gflags: { "0": 1 } },
  "coda-normal": { start: "3001", gflags: { "0": 1, "3": 1, "21": 1 } },
  "coda-cheating": { start: "3001", gflags: { "0": 1, "3": 1, "21": 1 } },
  "coda-kazusa-true": { start: "3001", gflags: { "0": 1, "3": 1, "21": 1 } },
  "coda-setsuna-true": { start: "3001", gflags: { "0": 1, "3": 1, "21": 1 } },
};

describe.runIf(WA2_DATA)("GUIDE_ROUTES on the real corpus (shipped Router)", () => {
  it("every walkthrough sequence reaches its ending and encounters only its listed choices", () => {
    const dir = WA2_DATA!;
    const index = JSON.parse(
      fs.readFileSync(path.join(dir, "scripts", "index.json"), "utf8"),
    ) as string[];
    const scenarios = index.map((id) =>
      JSON.parse(fs.readFileSync(path.join(dir, "scripts", `${id}.json`), "utf8")) as Scenario);
    const flow = JSON.parse(fs.readFileSync(path.join(dir, "flow.json"), "utf8")) as FlowData;
    const links = JSON.parse(fs.readFileSync(path.join(dir, "links.json"), "utf8")) as LinksData;
    const terminals = JSON.parse(
      fs.readFileSync(path.join(dir, "terminals.json"), "utf8")) as TerminalsData;
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, "cfg.json"), "utf8")) as CfgData;
    const sysSlots = JSON.parse(
      fs.readFileSync(path.join(dir, "sys-slots.json"), "utf8")) as SysSlotsTable;
    const r = new Router(scenarios, flow, links, terminals, {
      cfg,
      endingSlots: sysSlots.endingSlots,
    });
    const nodeById = new Map(flow.nodes.map((n) => [n.id, n]));

    for (const route of GUIDE_ROUTES) {
      if (route.ending === "extra-fugutaiten") continue;
      const seed = GUIDE_ROUTE_SEEDS[route.ending];
      expect(seed, route.ending).toBeDefined();
      // Guide picks keyed the way the Router encounters choices.
      const picks = new Map<string, number>();
      for (const [nodeId, n] of route.picks) {
        const node = nodeById.get(nodeId);
        expect(node, `${route.ending} -> ${nodeId} in built flow`).toBeDefined();
        picks.set(`${node!.engine.script}:${node!.engine.event}`, n);
      }

      r.setProfileGameFlags(seed.gflags);
      const flags: Flags = { aff: {}, set: {} };
      let pos = r.seek({ script: seed.start, event: 0 }, flags);
      const endings = new Set<string>();
      const visitedChoices = new Set<string>();
      let ended = false;
      for (let step = 0; step < 300000 && !ended; step++) {
        const ev = r.at(pos);
        if (ev?.t === "choice") {
          const key = `${pos.script}:${pos.event}`;
          visitedChoices.add(key);
          const opts = r.choiceOptions(pos, flags);
          const listed = picks.get(key);
          // Strict until the target ending is recorded: after that point a
          // Closing ending hands off into the Coda (cc-setsuna), whose
          // choices belong to the Coda sections, not this one.
          if (listed === undefined && !endings.has(route.ending)) {
            throw new Error(
              `${route.ending}: unlisted choice ${key} encountered before the ending; ` +
              `add its pick to GUIDE_ROUTES or fix the sequence`,
            );
          }
          const n = listed ?? opts.find((o) => o.unlocked)?.n ?? 1;
          const chosen = opts.find((o) => o.n === n);
          expect(chosen?.unlocked, `${route.ending} ${key} opt ${n} locked`).toBe(true);
          const res = r.pick(pos, n, flags);
          for (const e of res.unlockedEndings ?? []) endings.add(e);
          if (res.ending) endings.add(res.ending);
          if (res.ended) { ended = true; break; }
          pos = res.next;
          continue;
        }
        const res = r.advance(pos, flags);
        for (const e of res.unlockedEndings ?? []) endings.add(e);
        if (res.ending) endings.add(res.ending);
        if (res.ended) { ended = true; break; }
        pos = res.pos;
      }
      expect(ended, route.ending).toBe(true);
      expect(endings.has(route.ending), `${route.ending} not reached (got ${[...endings]})`).toBe(true);
      for (const key of picks.keys()) {
        expect(visitedChoices.has(key), `${route.ending}: listed choice ${key} never encountered`).toBe(true);
      }
    }
  }, 120000);
});
