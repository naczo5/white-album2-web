import { afterEach, describe, expect, it, vi } from "vitest";
import { Router } from "../engine/router";
import type { FlowData, LinksData, NativePosData, SaveData, Scenario, SysSlotsTable, TerminalsData } from "../engine/types";
import { NATIVE_SAVE_SIZE, type NativeSave } from "../engine/native-save";
import { newSave, readNativeImportsFromStorage, readProfile, setSaveNamespace, writeProfile } from "../engine/save";
import { SYS_SIZE } from "../engine/sys-save";
import {
  findNativeCandidatesAcrossTranslations,
  importNativeSaveFiles,
  nativeCandidates,
  importSysSave,
} from "./saves";

const emptyFlow: FlowData = { version: 1, nodes: [] };
const emptyLinks: LinksData = { version: 1, links: [] };
const emptyTerms: TerminalsData = { version: 1, terminals: {} };

afterEach(() => {
  vi.unstubAllGlobals();
  setSaveNamespace("");
});

function native(route: string, text = "Shared line."): NativeSave {
  return {
    version: 2,
    playtime: 0,
    timestamp: "",
    preview: text,
    text,
    speaker: "",
    options: [],
    script: "1007",
    route,
    signature: "exact",
    vmVersion: "1.00",
    layout: 4,
    parseMode: 131,
    scriptPos: 0,
    locals: [],
    jumpCount: 0,
    jumpStack: [],
    argCount: 0,
  };
}

function scenario(script: string, text: string, count = 1): Scenario {
  return {
    script,
    tokens: count,
    warnings: [],
    events: Array.from({ length: count }, () => ({ t: "narrate" as const, text })),
  };
}

describe("native route candidates", () => {
  it("prefers an exact route variant and exposes its position", () => {
    const router = new Router(
      [scenario("1007", "Base line.", 1), scenario("1007_030", "Shared line.", 3)],
      emptyFlow, emptyLinks, emptyTerms,
    );
    const out = nativeCandidates(router, native("030"));
    expect(out).toHaveLength(3);
    expect(out.every((p) => p.script === "1007_030")).toBe(true);
    expect(out.map((p) => p.event)).toEqual([0, 1, 2]);
  });

  it("returns every exact duplicate instead of choosing one", () => {
    const router = new Router(
      [scenario("1007", "Shared line.", 2)],
      emptyFlow, emptyLinks, emptyTerms,
    );
    const out = nativeCandidates(router, native("2"));
    expect(out.map((p) => p.event)).toEqual([0, 1]);
  });

  it("forwards nativePos so duplicates are ranked by ScriptPos", () => {
    const router = new Router(
      [scenario("1007", "Shared line.", 3)],
      emptyFlow, emptyLinks, emptyTerms,
    );
    const nativePos: NativePosData = {
      version: 1,
      anchors: { "1007": [[100, 0], [500, 1], [900, 2]] },
    };
    const save = { ...native("2"), scriptPos: 620 };
    const out = nativeCandidates(router, save, nativePos);
    expect(out.map((p) => p.event)).toEqual([1, 0, 2]);
    expect(out[0]?.anchor).toBe("exact");
    // Without anchors the old text order is untouched.
    expect(nativeCandidates(router, save).map((p) => p.event)).toEqual([0, 1, 2]);
  });

  it("resolves native saves across alternate pack translations regardless of active selection", async () => {
    const router = new Router(
      [{
        script: "1007",
        tokens: 3,
        warnings: [],
        events: [
          { t: "narrate", text: "MAO opening line." },
          { t: "say", speaker: "Setsuna", text: "MAO middle line." },
          { t: "narrate", text: "MAO closing line." },
        ],
      }],
      emptyFlow, emptyLinks, emptyTerms,
    );
    const tdScenario: Scenario = {
      script: "1007",
      tokens: 3,
      warnings: [],
      events: [
        { t: "narrate", text: "Todokanai opening line." },
        { t: "say", speaker: "Setsuna", text: "Todokanai human line." },
        { t: "narrate", text: "Todokanai closing line." },
      ],
    };
    const tdSave = native("2", "Todokanai human line.");
    const res = await findNativeCandidatesAcrossTranslations(router, tdSave, null, [
      {
        id: "todokanai",
        label: "TodokanaiTL",
        loadScript: async (sid) => (sid === "1007" ? tdScenario : null),
      },
    ]);
    expect(res.matchedTranslation).toBe("TodokanaiTL");
    expect(res.positions).toEqual([
      { event: 1, script: "1007", confidence: "exact", ambiguous: false, matches: 1 },
    ]);

    // M4: Divergent event counts must be refused instead of guessing an index.
    const longAlt: Scenario = {
      script: "1007",
      tokens: 5,
      warnings: [],
      events: [
        { t: "narrate", text: "Alt 0" },
        { t: "narrate", text: "Alt 1" },
        { t: "narrate", text: "Alt 2" },
        { t: "narrate", text: "Todokanai extra tail." },
        { t: "narrate", text: "Alt 4" },
      ],
    };
    const misaligned = await findNativeCandidatesAcrossTranslations(
      router,
      native("2", "Todokanai extra tail."),
      null,
      [{ id: "alt", loadScript: async () => longAlt }],
    );
    expect(misaligned).toEqual({ positions: [] });

    // H1: An exact alt match must override a spurious fuzzy overlap in the active translation.
    const fuzzyRouter = new Router(
      [{
        script: "1002",
        tokens: 3,
        warnings: [],
        events: [
          { t: "narrate", text: "Opening silence." },
          { t: "narrate", text: "Kitahara-kun went home early without saying anything today." },
          { t: "narrate", text: "Another unrelated MAO sentence." },
        ],
      }],
      emptyFlow, emptyLinks, emptyTerms,
    );
    const tdExact1002: Scenario = {
      script: "1002",
      tokens: 3,
      warnings: [],
      events: [
        { t: "narrate", text: "Todokanai first line." },
        { t: "narrate", text: "Todokanai second line." },
        { t: "say", speaker: "Setsuna", text: "Kitahara-kun went home." },
      ],
    };
    const h1Save = { ...native("030", "Kitahara-kun went home."), script: "1002" };
    const h1Res = await findNativeCandidatesAcrossTranslations(fuzzyRouter, h1Save, null, [
      {
        id: "todokanai",
        label: "TodokanaiTL",
        loadScript: async (sid) => (sid === "1002" ? tdExact1002 : null),
      },
    ]);
    expect(h1Res.matchedTranslation).toBe("TodokanaiTL");
    expect(h1Res.positions).toEqual([
      { event: 2, script: "1002", confidence: "exact", ambiguous: false, matches: 1 },
    ]);

    // When alt has no exact/choice match either, the active translation's fuzzy fallback is kept.
    const h1Fallback = await findNativeCandidatesAcrossTranslations(fuzzyRouter, h1Save, null, [
      { id: "alt", loadScript: async () => ({ ...tdExact1002, events: tdExact1002.events.map(() => ({ t: "narrate" as const, text: "Unmatched alt text." })) }) },
    ]);
    expect(h1Fallback.matchedTranslation).toBeUndefined();
    expect(h1Fallback.positions[0]).toMatchObject({ event: 1, confidence: "fuzzy" });

    // Route variant resolved via alternate translation.
    const variantRouter = new Router(
      [scenario("1008", "MAO base", 1), scenario("1008_030", "MAO variant", 2)],
      emptyFlow, emptyLinks, emptyTerms,
    );
    const tdVariant: Scenario = {
      script: "1008_030",
      tokens: 2,
      warnings: [],
      events: [
        { t: "narrate", text: "Todokanai var 0." },
        { t: "narrate", text: "Todokanai var target line." },
      ],
    };
    const varHit = await findNativeCandidatesAcrossTranslations(
      variantRouter,
      { ...native("030", "Todokanai var target line."), script: "1008" },
      null,
      [{ id: "todokanai", label: "TodokanaiTL", loadScript: async (sid) => (sid === "1008_030" ? tdVariant : null) }],
    );
    expect(varHit.positions).toEqual([
      { event: 1, script: "1008_030", confidence: "exact", ambiguous: false, matches: 1 },
    ]);
  });

  it("imports a binary PC .sav from another translation end-to-end via importNativeSaveFiles", async () => {
    const enc = new TextEncoder();
    const buf = new Uint8Array(NATIVE_SAVE_SIZE);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, 2, true);
    buf.set(enc.encode("1.00"), 0x134d4);
    dv.setUint32(0x134d8, 4, true);
    dv.setUint32(0x134dc, 12 + 5 * 53648, true);
    buf.set(enc.encode("2003"), 0x203d8);
    buf.set(enc.encode("030"), 0x203d8 + 5);
    buf.set(enc.encode("Todokanai line in CC"), 0x112c2);
    dv.setUint32(0x1c18c, 350, true);

    const activeRouter = new Router(
      [{
        script: "2003",
        tokens: 2,
        warnings: [],
        events: [
          { t: "narrate", text: "MAO line 0." },
          { t: "narrate", text: "MAO line 1." },
        ],
      }],
      emptyFlow, emptyLinks, emptyTerms,
    );
    const tdScenario: Scenario = {
      script: "2003",
      tokens: 2,
      warnings: [],
      events: [
        { t: "narrate", text: "Todokanai intro." },
        { t: "narrate", text: "Todokanai line in CC." },
      ],
    };
    const nativePos: NativePosData = {
      version: 1,
      anchors: { "2003": [[100, 0], [300, 1]] },
    };
    const { storage } = memoryStorage();
    const notes: string[] = [];
    await importNativeSaveFiles(
      [{ name: "save_01.sav", size: buf.byteLength, arrayBuffer: async () => buf.buffer }],
      {
        router: activeRouter,
        save: newSave("Run", { script: "2003", event: 0 }),
        flow: emptyFlow,
        loadNativePos: async () => nativePos,
        altTranslations: [
          {
            id: "todokanai",
            label: "TodokanaiTL",
            loadScript: async (sid) => (sid === "2003" ? tdScenario : null),
          },
        ],
        notify: (m) => notes.push(m),
      },
      storage,
    );
    const imported = readNativeImportsFromStorage(storage);
    expect(imported).toHaveLength(1);
    expect(imported[0]?.position).toEqual({ script: "2003", event: 1 });
    expect(imported[0]?.native?.anchor).toBe("exact");
    expect(notes[0]).toContain("Imported 1 native save option");
    expect(notes[0]).toContain("matched via TodokanaiTL");

    // Concurrent import batches must serialize without dropping earlier results,
    // and unmatched alt scans must report the standard skip message.
    const makeSav = (line: string) => {
      const b = new Uint8Array(NATIVE_SAVE_SIZE);
      const d = new DataView(b.buffer);
      d.setUint32(0, 2, true);
      b.set(enc.encode("1.00"), 0x134d4);
      d.setUint32(0x134d8, 4, true);
      d.setUint32(0x134dc, 12 + 5 * 53648, true);
      b.set(enc.encode("2003"), 0x203d8);
      b.set(enc.encode("030"), 0x203d8 + 5);
      b.set(enc.encode(line), 0x112c2);
      return b.buffer;
    };
    let resolveSlow!: (s: Scenario | null) => void;
    const slowAlt = new Promise<Scenario | null>((r) => { resolveSlow = r; });
    const missNotes: string[] = [];
    const batch1 = importNativeSaveFiles(
      [{ name: "miss.sav", size: NATIVE_SAVE_SIZE, arrayBuffer: async () => makeSav("No matching text anywhere") }],
      {
        router: activeRouter,
        save: newSave("Run", { script: "2003", event: 0 }),
        flow: emptyFlow,
        altTranslations: [{ id: "todokanai", loadScript: async () => slowAlt }],
        notify: (m) => missNotes.push(m),
      },
      storage,
    );
    const batch2 = importNativeSaveFiles(
      [{ name: "save_02.sav", size: NATIVE_SAVE_SIZE, arrayBuffer: async () => makeSav("MAO line 0.") }],
      {
        router: activeRouter,
        save: newSave("Run", { script: "2003", event: 0 }),
        flow: emptyFlow,
        notify: (m) => notes.push(m),
      },
      storage,
    );
    resolveSlow(tdScenario);
    await Promise.all([batch1, batch2]);
    expect(missNotes[0]).toBe("No native saves matched this build (1 skipped).");
    expect(readNativeImportsFromStorage(storage)).toHaveLength(2);
  });
});

// ---- Sys.sav import -------------------------------------------------------

const REGION_B_START = 0x080000;
const REGION_C_START = 0x268480;

function table(): SysSlotsTable {
  return {
    version: 1,
    scripts: ["UNTRUSTED", "1007"],
    choiceTable: { scriptIds: [], base: 900, stride: 4 },
    cgRows: [[100100, 0], [0, 0]],
    endingSlots: { "22": "cc-setsuna", "99": "coda-setsuna-true" },
    endingSlotsConfidence: { "22": "high", "99": "reserved" },
    gateSlots: { setsunaCcSlot: 22 },
  };
}

const sysFlow: FlowData = { version: 1, nodes: [] };

/** Five readable lines in 1007, so bits 0..4 are real and 5 is the sentinel. */
function scenarios(): Scenario[] {
  return [scenario("1007", "line", 5)];
}

function sysBuffer(opts: { sentinel?: boolean; coda?: boolean; truncated?: boolean } = {}): ArrayBuffer {
  const buf = new Uint8Array(opts.truncated ? 1024 : SYS_SIZE);
  const slot = 1; // scripts[1] = "1007"
  for (let bit = 0; bit < 5; bit++) {
    const base = slot * 0x200;
    buf[base + (bit >> 3)] = buf[base + (bit >> 3)]! | (0x80 >> (bit & 7));
  }
  if (opts.sentinel) {
    const base = slot * 0x200;
    buf[base + (5 >> 3)] = buf[base + (5 >> 3)]! | (0x80 >> (5 & 7));
  }
  if (opts.truncated) return buf.buffer;
  buf[REGION_B_START + 100100] = 1;
  const view = new DataView(buf.buffer);
  view.setUint32(REGION_C_START + 22 * 4, 1, true);
  if (opts.coda) view.setUint32(REGION_C_START + 99 * 4, 1, true);
  return buf.buffer;
}

function memoryStorage(): { storage: Storage; store: Map<string, string> } {
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() { return store.size; },
  } as Storage;
  return { storage, store };
}

function runningSave(): SaveData {
  return {
    version: 1,
    name: "Run",
    updatedAt: "2026-11-13T00:00:00.000Z",
    position: { script: "1007", event: 3 },
    flags: { aff: { setsuna: 2 }, set: { seen: true } },
    picks: { "2019-1484": 2 },
    visited: ["1007"],
    endings: [],
    log: [{ speaker: "A", text: "line" }],
    lastLogged: "1007:3",
    bgm: { track: 12 },
  };
}

describe("Sys.sav import", () => {
  it("records global progress without moving the reading position", () => {
    const { storage } = memoryStorage();
    const save = runningSave();
    const before = structuredClone(save);
    const res = importSysSave(
      sysBuffer({ sentinel: true }), "Sys.sav", table(),
      new Router(scenarios(), sysFlow), sysFlow, save, storage,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // The run object is the same identity: position, log, flags, picks and
    // the BGM state are untouched; only the global arrays grow.
    expect(res.save).toBe(save);
    expect(save.position).toEqual(before.position);
    expect(save.log).toEqual(before.log);
    expect(save.flags).toEqual(before.flags);
    expect(save.picks).toEqual(before.picks);
    expect(save.bgm).toEqual(before.bgm);
    expect(save.visited).toEqual(["1007"]);
    expect(save.endings).toEqual(["cc-setsuna"]);
    // Five real lines; the sentinel bit at index 5 is not a line.
    expect(res.readKeys).toEqual([
      "1007:0", "1007:1", "1007:2", "1007:3", "1007:4",
    ]);
    expect(res.addedReadKeys).toBe(5);
    expect(res.gainedEndings).toBe(1);
    expect(res.profile.cg).toEqual([100100]);
    expect(res.profile.endings).toEqual(["cc-setsuna"]);
    expect(res.profile.endings).not.toContain("coda-setsuna-true");
    const stored = readProfile(storage)!;
    expect(stored.readKeys).toHaveLength(5);
    expect(stored.fileName).toBe("Sys.sav");
  });

  it("reports a truncated Sys.sav instead of pretending it was imported", () => {
    const { storage } = memoryStorage();
    const save = runningSave();
    const res = importSysSave(
      sysBuffer({ truncated: true }), "Sys.sav", table(),
      new Router(scenarios(), sysFlow), sysFlow, save, storage,
    );
    expect(res).toEqual({ ok: false, reason: "truncated", size: 1024, expected: SYS_SIZE });
    expect(readProfile(storage)).toBeNull();
    expect(save.visited).toEqual(["1007"]);
    expect(save.endings).toEqual([]);
  });

  it("flags a profile/read set that browser storage refused", () => {
    // A quota error must not be reported as a successful, durable import:
    // the caller shows "storage is full" instead of "Sys.sav imported".
    const save = runningSave();
    const denied = {
      getItem: () => null,
      setItem: () => { throw new Error("QuotaExceededError"); },
      removeItem: () => undefined,
      clear: () => undefined,
      key: () => null,
      get length() { return 0; },
    } as unknown as Storage;
    // `ingestReadKeys` flushes the read set through the global storage, so
    // both must be denied for the test to mean anything.
    vi.stubGlobal("localStorage", denied);
    setSaveNamespace("pack-sys-denied");
    try {
      const res = importSysSave(
        sysBuffer(), "Sys.sav", table(),
        new Router(scenarios(), sysFlow), sysFlow, save, denied,
      );
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.profileSaved).toBe(false);
      expect(res.readKeysPersisted).toBe(false);
      // The in-memory read set still works for this session.
      expect(res.addedReadKeys).toBe(5);
    } finally {
      vi.unstubAllGlobals();
      setSaveNamespace("");
    }
  });

  it("reports a profile write success separately from the read-set write", () => {
    const { storage } = memoryStorage();
    // `ingestReadKeys` flushes through the global storage: point it at the
    // same in-memory store under a fresh namespace.
    vi.stubGlobal("localStorage", storage);
    setSaveNamespace("pack-sys-ok");
    const res = importSysSave(
      sysBuffer(), "Sys.sav", table(),
      new Router(scenarios(), sysFlow), sysFlow, runningSave(), storage,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.profileSaved).toBe(true);
    expect(res.readKeysPersisted).toBe(true);
    expect(JSON.parse(storage.getItem("wa2web.pack-sys-ok.read")!)).toHaveLength(5);
  });

  it("merges monotonically across imports", () => {    const { storage } = memoryStorage();
    const router = new Router(scenarios(), sysFlow);
    const save = runningSave();
    const first = importSysSave(sysBuffer(), "a.sav", table(), router, sysFlow, save, storage);
    expect(first.ok).toBe(true);
    // A second, smaller profile (no coda flag, same lines) must not erase.
    const second = importSysSave(sysBuffer({ coda: true }), "b.sav", table(), router, sysFlow, save, storage);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.profile.readKeys).toHaveLength(5);
    expect(second.profile.endings).toEqual(["cc-setsuna"]);
    expect(second.profile.fileName).toBe("b.sav");
    expect(second.addedReadKeys).toBe(0);
    expect(save.endings).toEqual(["cc-setsuna"]);
    // A stored profile with older fields is unioned on the next import.
    writeProfile(storage, { ...second.profile, endings: ["cc-koharu"] });
    const third = importSysSave(sysBuffer(), "c.sav", table(), router, sysFlow, save, storage);
    expect(third.ok).toBe(true);
    if (!third.ok) return;
    expect(third.profile.endings.sort()).toEqual(["cc-koharu", "cc-setsuna"]);
  });
});
