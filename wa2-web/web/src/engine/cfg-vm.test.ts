import { describe, expect, it } from "vitest";
import {
  DEFAULT_ENDING_SLOTS,
  applyAssign,
  choiceHistoryFlag,
  choiceOptionsAt,
  evalExpr,
  getGameFlag,
  isEventInExecutedRanges,
  pickCfg,
  seedCfgLocals,
  seekCfg,
  setGameFlag,
  stepCfg,
  syncAffFromG,
  syncGFromAff,
} from "./cfg-vm";
import { Router } from "./router";
import type { CfgData, Flags, FlowData, Scenario } from "./types";

function scen(script: string, events: Scenario["events"]): Scenario {
  return { script, tokens: events.length, events, warnings: [] };
}

describe("CFG VM primitives", () => {
  it("evaluates arithmetic, logical, G/L/gflag/replay expressions", () => {
    const ctx = {
      g: [0, 0, 0, 0, 0, 10, 2, 7],
      l: [4, 9, 0],
      gflags: { "1": 1, "21": 1 },
      profileGameFlags: { "0": 1, "5": 1 },
      replay: 15,
    };
    expect(evalExpr(42, ctx)).toBe(42);
    expect(evalExpr({ t: "G", idx: 5 }, ctx)).toBe(10);
    expect(evalExpr({ t: "L", idx: 1 }, ctx)).toBe(9);
    expect(evalExpr({ t: "L", idx: 0, off: { t: "un", op: "-", x: 0 } }, ctx)).toBe(4);
    expect(evalExpr({ t: "gflag", id: 0 }, ctx)).toBe(1);
    expect(evalExpr({ t: "gflag", id: 99 }, ctx)).toBe(0);
    expect(evalExpr({ t: "replay" }, ctx)).toBe(15);
    expect(evalExpr({ t: "un", op: "!", x: 0 }, ctx)).toBe(1);
    expect(evalExpr({ t: "bin", op: "&&", l: { t: "G", idx: 5 }, r: { t: "bin", op: ">", l: { t: "G", idx: 7 }, r: 5 } }, ctx)).toBe(1);
    expect(evalExpr({ t: "bin", op: "||", l: 0, r: { t: "gflag", id: 1 } }, ctx)).toBe(1);
    expect(evalExpr({ t: "bin", op: "/", l: 7, r: 2 }, ctx)).toBe(3);
    expect(evalExpr({ t: "bin", op: "/", l: 7, r: 0 }, ctx)).toBe(0);
  });

  it("applies assignment operators faithfully", () => {
    expect(applyAssign(10, "=", 3)).toBe(3);
    expect(applyAssign(10, "+=", 3)).toBe(13);
    expect(applyAssign(10, "-=", 3)).toBe(7);
    expect(applyAssign(10, "*=", 3)).toBe(30);
    expect(applyAssign(10, "/=", 3)).toBe(3);
    expect(applyAssign(10, "/=", 0)).toBe(0);
    expect(applyAssign(10, "%=", 3)).toBe(1);
    expect(applyAssign(6, "&=", 3)).toBe(2);
    expect(applyAssign(4, "|=", 1)).toBe(5);
  });

  it("enforces GetGameFlag(99) === 0 and overlays save gflags over profileGameFlags", () => {
    const flags: Flags = { aff: {}, set: {} };
    setGameFlag(99, 1, flags);
    expect(getGameFlag(99, flags.gflags, { "99": 1 })).toBe(0);
    setGameFlag(1, 1, flags);
    expect(getGameFlag(1, flags.gflags, { "1": 0 })).toBe(1);
    expect(getGameFlag(5, flags.gflags, { "5": 1 })).toBe(1);
  });

  it("maps choice history to native GFlags and ORs the selected option bit", () => {
    const table = { scriptIds: ["2001", "2019"], base: 900, stride: 4 };
    expect(choiceHistoryFlag("2019", 3, table)).toBe(907);
    expect(choiceHistoryFlag("missing", 0, table)).toBeNull();
    expect(choiceHistoryFlag("2001", 4, table)).toBeNull();

    const cfg: CfgData = { version: 1, vars: [], scripts: { "2001": { "0": [
      { t: "choice", ev: 0, nodeIdx: 2, into: { t: "L", idx: 0 }, options: [
        { n: 1, flagId: 99, cmp: 0, showWhenLocked: true },
        { n: 2, flagId: 99, cmp: 0, showWhenLocked: true },
      ] },
      { t: "gotitle" },
    ] } } };
    const flags: Flags = { aff: {}, set: {}, gflags: { "902": 1 } };
    const history: [string, number, number, number | null, number][] = [];
    const opts = {
      replay: 17,
      choiceTable: { scriptIds: ["2001"], base: 900, stride: 4 },
      profileChoiceHistory: { "2001-0": [1, 2] },
      onChoiceHistory: (script: string, event: number, option: number, flag: number | null, value: number) => {
        history.push([script, event, option, flag, value]);
      },
    };
    seekCfg(cfg, { script: "2001", event: 0 }, flags, opts);
    expect(choiceOptionsAt(cfg, { script: "2001", event: 0 }, flags, { ...opts, profileChoiceHistory: { "2001-0": [1] } }))
      .toEqual([
        { n: 1, unlocked: true, visible: true, rawUnlocked: true },
        { n: 2, unlocked: false, visible: true, rawUnlocked: true },
      ]);
    // unlockAll does not bypass replay's native previously-selected filter.
    expect(choiceOptionsAt(cfg, { script: "2001", event: 0 }, flags, { ...opts, unlockAll: true, profileChoiceHistory: { "2001-0": [1] } })[1]?.unlocked)
      .toBe(false);

    const lockedCfg: CfgData = { version: 1, vars: [], scripts: { "2001": { "0": [
      { t: "choice", ev: 0, nodeIdx: 2, into: { t: "L", idx: 0 }, options: [
        { n: 1, flagId: 12, cmp: 1, showWhenLocked: true },
        { n: 2, flagId: 12, cmp: 1, showWhenLocked: true },
      ] },
    ] } } };
    seekCfg(lockedCfg, { script: "2001", event: 0 }, flags, opts);
    expect(choiceOptionsAt(lockedCfg, { script: "2001", event: 0 }, flags, {
      ...opts,
      unlockAll: true,
      profileChoiceHistory: { "2001-0": [2] },
    })[1]).toEqual({ n: 2, unlocked: false, visible: true, rawUnlocked: false });
    expect(pickCfg(cfg, { script: "2001", event: 0 }, 2, flags, opts).ended).toBe(true);
    expect(flags.gflags?.["902"]).toBe(3);
    expect(history).toEqual([["2001", 0, 2, 902, 3]]);
  });

  it("syncs G[5..10] <-> flags.aff", () => {
    const flags: Flags = { aff: { s: 4 }, set: {} };
    syncGFromAff(flags);
    expect(flags.g?.[7]).toBe(4);
    flags.g![5] = 8;
    syncAffFromG(flags);
    expect(flags.aff.k).toBe(8);
    expect(flags.aff.s).toBe(4);
  });

  it("checks executedRanges accurately", () => {
    expect(isEventInExecutedRanges(undefined, 5)).toBe(true);
    expect(isEventInExecutedRanges([[0, 3], [8, 12]], 2)).toBe(true);
    expect(isEventInExecutedRanges([[0, 3], [8, 12]], 5)).toBe(false);
    expect(isEventInExecutedRanges([[0, 3], [8, 12]], 9)).toBe(true);
  });

  it("seeds native frame-0 locals (26 ints, 26 floats) after a seek", () => {
    const flags: Flags = { aff: {}, set: {}, cfg: {
      script: "2001",
      entry: "0",
      l: new Array(64).fill(0),
      pcStack: [],
      callStack: [],
      executedRanges: [],
    } };
    flags.cfg!.l[0] = 7; // inferred by the replay
    const locals = [...new Array(26).fill(0), ...new Array(26).fill(0)];
    locals[0] = 42;
    locals[25] = -3;
    locals[26] = 1.5;
    locals[51] = -960;
    expect(seedCfgLocals(flags, locals)).toBe(true);
    expect(flags.cfg!.l[0]).toBe(42);
    expect(flags.cfg!.l[25]).toBe(-3);
    expect(flags.cfg!.l[26]).toBe(1.5);
    expect(flags.cfg!.l[51]).toBe(-960);
    // Non-finite values are rejected instead of poisoning later conditions.
    expect(seedCfgLocals(flags, [Number.NaN])).toBe(true);
    expect(flags.cfg!.l[0]).toBe(42);
    // No CFG and no locals are no-ops.
    expect(seedCfgLocals({ aff: {}, set: {} }, locals)).toBe(false);
    expect(seedCfgLocals(flags, [])).toBe(false);
    expect(seedCfgLocals(flags, undefined)).toBe(false);
  });
});

describe("deep CFG seeking", () => {
  it("reaches the target after more than 4,000 instructions", () => {
    const cfg: CfgData = { version: 1, vars: [], scripts: { "2001": { "0": [
      ...Array.from({ length: 5000 }, () => ({ t: "setL" as const, idx: 0, op: "+=" as const, val: 1 })),
      { t: "play" as const, from: 50, to: 52 },
    ] } } };
    const flags: Flags = { aff: {}, set: {} };
    expect(seekCfg(cfg, { script: "2001", event: 50 }, flags)).toEqual({ script: "2001", event: 50 });
    expect(flags.cfg?.l[0]).toBe(5000);
    expect(stepCfg(cfg, { script: "2001", event: 50 }, flags).pos.event).toBe(51);
  });
});

describe("CFG VM execution, choices, SCall/ret and Router integration", () => {
  const cfg: CfgData = {
    version: 1,
    vars: [
      { idx: 0, name: "FLG_00", init: 0 },
      { idx: 7, name: "FLG_雪菜好意度", init: 0 },
      { idx: 14, name: "FLG_choice", init: 0 },
    ],
    scripts: {
      "2001": {
        "0": [
          { t: "setG", idx: 7, op: "=", val: 1 },
          { t: "play", from: 0, to: 1 },
          {
            t: "choice",
            ev: 1,
            nodeIdx: 0,
            into: { t: "L", idx: 0 },
            options: [
              { n: 1, flagId: 99, cmp: 0, showWhenLocked: true },
              { n: 2, flagId: 1, cmp: 1, showWhenLocked: true },
              { n: 3, flagId: 2, cmp: 1, showWhenLocked: false },
            ],
          },
          { t: "setG", idx: 14, op: "=", val: { t: "L", idx: 0 } },
          {
            t: "if",
            branches: [
              {
                cond: { t: "bin", op: "==", l: { t: "L", idx: 0 }, r: 1 },
                ops: [
                  { t: "setG", idx: 7, op: "+=", val: 2 },
                  { t: "play", from: 2, to: 3 },
                ],
              },
              {
                cond: { t: "bin", op: "==", l: { t: "L", idx: 0 }, r: 2 },
                ops: [
                  { t: "play", from: 3, to: 4 },
                  { t: "scall", script: "2001_sub", entry: 10 },
                  { t: "setGFlag", id: 21, val: 1 },
                ],
              },
              {
                cond: null,
                ops: [{ t: "gotitle" }],
              },
            ],
          },
          { t: "sload", script: "2002", entry: 0 },
        ],
      },
      "2001_sub": {
        "10": [
          { t: "play", from: 0, to: 1 },
          { t: "ret" },
        ],
      },
      "2002": {
        "0": [
          { t: "play", from: 0, to: 1 },
          { t: "gotitle" },
        ],
      },
    },
  };

  const scenarios: Scenario[] = [
    scen("2001", [
      { t: "narrate", text: "Intro" },
      {
        t: "choice",
        options: [
          { n: 1, text: "Normal", goto: null },
          { n: 2, text: "Chiaki True", goto: null },
          { n: 3, text: "Hidden", goto: null },
        ],
      },
      { t: "narrate", text: "Branch 1" },
      { t: "narrate", text: "Branch 2" },
    ]),
    scen("2001_sub", [{ t: "narrate", text: "Subroutine line" }]),
    scen("2002", [{ t: "narrate", text: "Ending script" }]),
  ];
  const flow: FlowData = { version: 1, nodes: [] };

  it("gates locked & hidden choice options and supports unlockAll override", () => {
    const flags: Flags = { aff: {}, set: {} };
    seekCfg(cfg, { script: "2001", event: 1 }, flags);

    expect(choiceOptionsAt(cfg, { script: "2001", event: 1 }, flags)).toEqual([
      { n: 1, unlocked: true, visible: true, rawUnlocked: true },
      { n: 2, unlocked: false, visible: true, rawUnlocked: false },
      { n: 3, unlocked: false, visible: false, rawUnlocked: false },
    ]);

    expect(choiceOptionsAt(cfg, { script: "2001", event: 1 }, flags, { unlockAll: true })).toEqual([
      { n: 1, unlocked: true, visible: true, rawUnlocked: true },
      { n: 2, unlocked: true, visible: true, rawUnlocked: false },
      { n: 3, unlocked: true, visible: true, rawUnlocked: false },
    ]);

    // When profile gameFlag[1] == 1, option 2 unlocks while option 3 stays hidden.
    expect(choiceOptionsAt(cfg, { script: "2001", event: 1 }, flags, { profileGameFlags: { "1": 1 } })).toEqual([
      { n: 1, unlocked: true, visible: true, rawUnlocked: true },
      { n: 2, unlocked: true, visible: true, rawUnlocked: true },
      { n: 3, unlocked: false, visible: false, rawUnlocked: false },
    ]);
  });

  it("emits entry unlocks during live replay without firing them during a seek", () => {
    const unlocked: number[] = [];
    const replayCfg: CfgData = {
      ...cfg,
      scripts: {
        ...cfg.scripts,
        "2002": { "0": [{ t: "setGFlag", id: 310, val: 1 }, { t: "play", from: 0, to: 1 }] },
      },
    };
    const r = new Router(scenarios, flow, undefined, { version: 1, terminals: {} }, {
      cfg: replayCfg, onGameFlag: id => unlocked.push(id),
    });
    r.seek({ script: "2002", event: 0 }, { aff: {}, set: {} });
    expect(unlocked).toEqual([]);
    expect(r.startReplay("2002", 12, { aff: {}, set: {} })).toEqual({ script: "2002", event: 0 });
    expect(unlocked).toEqual([310]);
  });

  it("tracks executedRanges, SCall/ret stack, SetGameFlag callback and endings through Router", () => {
    const unlockedFlags: [number, number][] = [];
    const r = new Router(scenarios, flow, undefined, { version: 1, terminals: {} }, {
      cfg,
      profileGameFlags: { "1": 1 },
      endingSlots: { "21": "cc-setsuna" },
      onGameFlag: (id, val) => unlockedFlags.push([id, val]),
    });
    const flags: Flags = { aff: {}, set: {} };
    let pos = r.seek({ script: "2001", event: 0 }, flags);
    expect(pos).toEqual({ script: "2001", event: 0 });
    expect(flags.aff.s).toBe(1);

    const step1 = r.advance(pos, flags);
    expect(step1.pos).toEqual({ script: "2001", event: 1 });

    // Pick option 2 -> plays 2001:3, then SCalls 2001_sub:10 (event 0), then returns -> sets gflag 21 -> sloads 2002
    const pick2 = r.pick(step1.pos, 2, flags);
    expect(pick2.next).toEqual({ script: "2001", event: 3 });
    expect(flags.g?.[14]).toBe(2);
    expect(flags.cfg?.executedRanges).toEqual([[0, 1], [3, 4]]);

    const enterSub = r.advance(pick2.next, flags);
    expect(enterSub.pos).toEqual({ script: "2001_sub", event: 0 });
    expect(flags.cfg?.callStack).toHaveLength(1);

    const retAndSload = r.advance(enterSub.pos, flags);
    expect(retAndSload.pos).toEqual({ script: "2002", event: 0 });
    expect(flags.cfg?.callStack).toHaveLength(0);
    expect(unlockedFlags).toEqual([[21, 1]]);
    expect(retAndSload.unlockedEndings).toEqual(["cc-setsuna"]);

    const endRes = r.advance(retAndSload.pos, flags);
    expect(endRes.ended).toBe(true);
  });

  it("seeks mid-script while skipping unexecuted branch ranges and preserving restored g", () => {
    const flags: Flags = {
      aff: {},
      set: {},
      g: [0, 0, 0, 0, 0, 0, 0, 5, 0, 0, 0, 0, 0, 0, 2],
    };
    const pos = seekCfg(cfg, { script: "2001", event: 3 }, flags, { preserveG: true });
    expect(pos).toEqual({ script: "2001", event: 3 });
    expect(flags.g![7]).toBe(5); // preserved instead of overwritten by leading setG=1
    expect(flags.cfg?.executedRanges).toEqual([[0, 1], [3, 4]]);
    expect(isEventInExecutedRanges(flags.cfg?.executedRanges, 2)).toBe(false);
    expect(isEventInExecutedRanges(flags.cfg?.executedRanges, 3)).toBe(true);

    // Stepping forward after seekCfg lands in 2001_sub cleanly!
    const next = stepCfg(cfg, pos, flags, {});
    expect(next.pos).toEqual({ script: "2001_sub", event: 0 });
  });
});

describe("extra episode ending slot", () => {
  it("maps GFlag 15 (4009 tail SetGameFlag) to extra-fugutaiten by default", () => {
    expect(DEFAULT_ENDING_SLOTS["15"]).toBe("extra-fugutaiten");
    // Same op shape as the real 4009 tail: setGFlag 15 = 1, then gotitle.
    const cfg: CfgData = {
      version: 1,
      vars: [],
      scripts: {
        "4009": { "0": [{ t: "play", from: 0, to: 1 }, { t: "setGFlag", id: 15, val: 1 }, { t: "gotitle" }] },
      },
    } as unknown as CfgData;
    const r = new Router([scen("4009", [{ t: "narrate", text: "x" }])],
      { version: 1, nodes: [] } as FlowData, undefined, { version: 1, terminals: {} }, { cfg });
    const flags: Flags = { aff: {}, set: {} };
    const pos = r.seek({ script: "4009", event: 0 }, flags);
    const res = r.advance(pos, flags);
    const end = res.ended ? res : r.advance(res.pos, flags);
    expect([...(res.unlockedEndings ?? []), ...(end.unlockedEndings ?? [])]).toContain("extra-fugutaiten");
  });
});
