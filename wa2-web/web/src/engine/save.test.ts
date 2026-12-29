import { describe, expect, it, vi } from "vitest";
import type { SysProfile } from "./types";
import {
  BACKUP_KIND,
  SETTINGS_DEFAULTS,
  SLOTS_PER_PAGE,
  SLOT_COUNT,
  SLOT_PAGES,
  backupFilename,
  backupSummaryParts,
  buildFullBackup,
  deleteSlot,
  deserialize,
  effectiveChannelGain,
  findFirstEmptySlot,
  formatBytes,
  getBrowserStorage,
  newSave,
  parseJsonImport,
  readAutosave,
  readAutosaveChecked,
  readLastBackupAt,
  readNativeImportsFromStorage,
  readProfile,
  readQuicksave,
  readQuicksaveChecked,
  readReadKeysFromStorage,
  readSlot,
  readStoredSettings,
  readStoredUiLang,
  restoreFullBackup,
  saveFilename,
  serialize,
  serializeBackup,
  setSaveNamespace,
  storageKey,
  storageSummary,
  writeAutosave,
  writeLastBackupAt,
  writeNativeImportsToStorage,
  writeProfile,
  writeQuicksave,
  writeReadKeysToStorage,
  writeSlot,
  writeStoredSettings,
} from "./save";

describe("saves", () => {
  it("round-trips through a file", () => {
    const s = newSave("Haruki", { script: "2019", event: 736 });
    s.picks["2019-736"] = 3;
    s.flags.aff["setsuna"] = 4;
    s.bgm = { track: 41 };
    const back = deserialize(serialize(s));
    expect(back.position).toEqual({ script: "2019", event: 736 });
    expect(back.picks["2019-736"]).toBe(3);
    expect(back.flags.aff["setsuna"]).toBe(4);
    expect(back.bgm).toEqual({ track: 41 });
  });

  it("accepts an explicit BGM stop and rejects malformed state", () => {
    const s = newSave("x", { script: "2019", event: 1 });
    expect(deserialize(JSON.stringify({ ...s, bgm: null })).bgm).toBeNull();
    expect(() => deserialize(JSON.stringify({ ...s, bgm: { track: "x" } }))).toThrow();
  });

  it("preserves ducked BGM in saves and handles legacy and invalid volumes", () => {
    const s = newSave("x", { script: "2019", event: 1 });
    s.bgm = { track: 41, vol: 40 };
    expect(deserialize(serialize(s)).bgm).toEqual({ track: 41, vol: 40 });
    expect(deserialize(JSON.stringify({ ...s, bgm: { track: 41 } })).bgm).toEqual({ track: 41 });
    expect(deserialize(JSON.stringify({ ...s, bgm: { track: 41, vol: 255 } })).bgm).toEqual({ track: 41, vol: 255 });
    for (const vol of [-1, 256, "40", null]) {
      expect(() => deserialize(JSON.stringify({ ...s, bgm: { track: 41, vol } }))).toThrow();
    }
    const quota = { setItem: () => { throw new Error("QuotaExceededError"); } } as unknown as Storage;
    expect(writeAutosave(quota, s)).toBe(false);
    expect(s.bgm).toEqual({ track: 41, vol: 40 });
  });

  it("repairs a missing updatedAt from an imported file", () => {
    const s = newSave("x", { script: "2019", event: 1 });
    const raw = JSON.stringify({ ...s, updatedAt: undefined });
    expect(deserialize(raw).updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("drops malformed backlog rows instead of crashing the log screen", () => {
    const s = newSave("x", { script: "2019", event: 1 });
    const raw = JSON.stringify({
      ...s, log: [{ speaker: 1, text: "ok" }, { text: 2 }, null],
    });
    expect(deserialize(raw).log).toEqual([{ speaker: "", text: "ok" }]);
  });

  it("keeps a validated backlog voice position across reloads", () => {
    const s = newSave("x", { script: "2019", event: 1 });
    s.log = [
      { speaker: "A", text: "hi", at: { script: "1007", event: 1837 } },
      { speaker: "B", text: "bad", at: { script: 1007, event: -1 } as never },
    ];
    const back = deserialize(serialize(s));
    expect(back.log[0]?.at).toEqual({ script: "1007", event: 1837 });
    expect(back.log[1]?.at).toBeUndefined();
  });

  it("rejects wrong versions and malformed positions", () => {
    expect(() => deserialize('{"version":2}')).toThrow();
    expect(() => deserialize('{"version":1}')).toThrow();
    const s = newSave("x", { script: "2019", event: 1 });
    expect(() => deserialize(JSON.stringify({ ...s, position: { script: "2019", event: "x" } }))).toThrow();
    expect(() => deserialize(JSON.stringify({ ...s, position: { script: 5, event: 1 } }))).toThrow();
  });

  it("records END: destinations as endings", async () => {
    const { Router } = await import("./router");
    const r = new Router(
      [{ script: "2019", tokens: 2, warnings: [], events: [
        { t: "choice", options: [{ n: 1, text: "End it", goto: null }] },
        { t: "narrate", text: "after" },
      ] }],
      { version: 1, nodes: [{
        id: "2019-0", engine: { script: "2019", event: 0 },
        options: [{ n: 1, text: "End it", goto: null, play: "END:test-end" }],
        date: null, effects: {}, gated: {}, walkthrough: null,
        note: "test", status: "NEEDS_PLAYTEST",
      }] },
    );
    const res = r.pick({ script: "2019", event: 0 }, 1, { aff: {}, set: {} });
    expect(res.ending).toBe("test-end");
    expect(res.unlockedEndings).toEqual(["test-end"]);
    expect(res.next).toEqual({ script: "2019", event: 1 });
  });

  it("filenames identify position", () => {
    const s = newSave("x", { script: "3016", event: 664 });
    expect(saveFilename(s)).toMatch(/^wa2web-3016-664-.*\.json$/);
  });

  it("slots persist in storage", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() { return store.size; },
    } as Storage;
    const s = newSave("slot", { script: "1001", event: 0 });
    writeSlot(storage, 0, s);
    expect(readSlot(storage, 0)?.name).toBe("slot");
    expect(readSlot(storage, 1)).toBeNull();
  });

  it("quick save and autosave are separate round-trip stores", async () => {
    const { readAutosave, readQuicksave, writeAutosave, writeQuicksave } = await import("./save");
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() { return store.size; },
    } as Storage;
    expect(readQuicksave(storage)).toBeNull();
    expect(readAutosave(storage)).toBeNull();
    const quick = newSave("quick", { script: "2003", event: 241 });
    const auto = newSave("auto", { script: "2024", event: 83 });
    writeQuicksave(storage, quick);
    writeAutosave(storage, auto);
    expect(readQuicksave(storage)?.name).toBe("quick");
    expect(readAutosave(storage)?.name).toBe("auto");
    expect(store.has("wa2web.quicksave")).toBe(true);
    expect(store.has("wa2web.autosave")).toBe(true);
    writeSlot(storage, 0, auto);
    const savedBytes = [...store];
    const preview = newSave("replay preview", { script: "2031", event: 10 });
    expect(writeQuicksave(storage, preview, { replay: 2 })).toBe(false);
    expect(writeAutosave(storage, preview, { replay: 2 })).toBe(false);
    expect(writeSlot(storage, 0, preview, { replay: 2 })).toBe(false);
    expect([...store]).toEqual(savedBytes);
  });

  it("namespaces demo and pack saves away from the local build", async () => {    const { setSaveNamespace, readAutosave, readQuicksave, writeAutosave, writeQuicksave } = await import("./save");
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() { return store.size; },
    } as Storage;
    setSaveNamespace("demo");
    writeSlot(storage, 0, newSave("demo slot", { script: "demo-1", event: 0 }));
    writeQuicksave(storage, newSave("demo quick", { script: "demo-1", event: 1 }));
    writeAutosave(storage, newSave("demo auto", { script: "demo-1", event: 2 }));
    expect(store.has("wa2web.demo.slot.0")).toBe(true);
    expect(store.has("wa2web.demo.quicksave")).toBe(true);
    expect(readQuicksave(storage)?.name).toBe("demo quick");
    expect(readAutosave(storage)?.name).toBe("demo auto");
    setSaveNamespace("");
    expect(readSlot(storage, 0)).toBeNull();
    expect(readQuicksave(storage)).toBeNull();
    expect(readAutosave(storage)).toBeNull();
    writeSlot(storage, 0, newSave("local slot", { script: "1001", event: 0 }));
    expect(readSlot(storage, 0)?.name).toBe("local slot");
    expect(store.has("wa2web.slot.0")).toBe(true);
  });

  it("persists, reads back and clears the global profile", async () => {
    const { clearProfile, readProfile, setSaveNamespace, writeProfile } = await import("./save");
    setSaveNamespace("");
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() { return store.size; },
    } as Storage;
    expect(readProfile(storage)).toBeNull();
    const p: SysProfile = {
      version: 1,
      fileName: "Sys.sav",
      importedAt: "2026-11-13T10:00:00.000Z",
      readKeys: ["1001:0", "1001:2"],
      visited: ["1001"],
      endings: ["cc-setsuna"],
      seenPicks: { "2019-1484": [1, 2, 3] },
      cg: [100100],
      music: [1, 2],
      movies: [0],
      ero: [3],
      gates: { replay: 1 },
    };
    expect(writeProfile(storage, p)).toBe(true);
    expect(store.has("wa2web.profile")).toBe(true);
    expect(readProfile(storage)).toEqual(p);
    clearProfile(storage);
    expect(readProfile(storage)).toBeNull();
    expect(store.has("wa2web.profile")).toBe(false);
  });

  it("preserves legacy profile data when movie progress is added, including quota errors", () => {
    setSaveNamespace("");
    const entries = new Map<string, string>();
    const storage = {
      getItem: (k: string) => entries.get(k) ?? null,
      setItem: (k: string, v: string) => { entries.set(k, v); },
    } as Storage;
    entries.set("wa2web.profile", JSON.stringify({
      version: 1, importedAt: "old", readKeys: ["1:2"], visited: [],
      endings: [], seenPicks: {}, cg: [], music: [], movies: [2], ero: [], gates: {},
    }));
    const p = readProfile(storage)!;
    p.movies.push(13);
    p.gameFlags = { "213": 1 };
    expect(writeProfile(storage, p)).toBe(true);
    expect(readProfile(storage)?.movies).toEqual([2, 13]);
    expect(readProfile(storage)?.gameFlags?.["213"]).toBe(1);
    expect(readProfile(storage)?.readKeys).toEqual(["1:2"]);
    const full = { ...storage, setItem: () => { throw new Error("quota"); } } as Storage;
    expect(writeProfile(full, p)).toBe(false);
    expect(readProfile(storage)?.movies).toEqual([2, 13]);
  });

  it("sanitizes a malformed stored profile instead of throwing", async () => {
    const { readProfile } = await import("./save");
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() { return store.size; },
    } as Storage;
    store.set("wa2web.profile", "{not json");
    expect(readProfile(storage)).toBeNull();
    store.set("wa2web.profile", JSON.stringify({ version: 2, readKeys: ["x"] }));
    expect(readProfile(storage)).toBeNull();
    store.set("wa2web.profile", JSON.stringify({
      version: 1,
      readKeys: ["1001:0", 5, null],
      visited: "nope",
      endings: ["cc-mari", "cc-mari"],
      seenPicks: { a: [2, "x", 0], b: "nope" },
      cg: [100100, -1, "x"],
      music: null,
      movies: [2.5, 3],
      ero: [7],
      gates: { replay: 1, bad: "x" },
      importedAt: 42,
    }));
    const fixed = readProfile(storage)!;
    expect(fixed.version).toBe(1);
    expect(fixed.readKeys).toEqual(["1001:0"]);
    expect(fixed.visited).toEqual([]);
    expect(fixed.endings).toEqual(["cc-mari"]);
    expect(fixed.seenPicks).toEqual({ a: [2] });
    expect(fixed.cg).toEqual([100100]);
    expect(fixed.music).toEqual([]);
    expect(fixed.movies).toEqual([3]);
    expect(fixed.ero).toEqual([7]);
    expect(fixed.gates).toEqual({ replay: 1 });
    expect(fixed.importedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("keeps the profile under the active namespace", async () => {
    const { readProfile, setSaveNamespace, writeProfile } = await import("./save");
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() { return store.size; },
    } as Storage;
    const p: SysProfile = {
      version: 1, importedAt: new Date().toISOString(),
      readKeys: [], visited: [], endings: [], seenPicks: {},
      cg: [], music: [], movies: [], ero: [], gates: {},
    };
    setSaveNamespace("pack-abc");
    writeProfile(storage, { ...p, visited: ["2019"] });
    expect(store.has("wa2web.pack-abc.profile")).toBe(true);
    setSaveNamespace("demo");
    expect(readProfile(storage)).toBeNull();
    setSaveNamespace("");
  });

  it("round-trips flags.g, flags.gflags, and flags.cfg with callStack cleanly", () => {
    const s = newSave("Haruki", { script: "1012_030_2", event: 4 });
    s.flags.g = [0, 0, 0, 0, 0, 7, 1, 5];
    s.flags.gflags = { "0": 1, "21": 1, "902": 3 };
    s.flags.cfg = {
      script: "1012_030_2",
      entry: "10",
      l: [2, 0, 1],
      pcStack: [{ path: [2, 0], idx: 1 }],
      callStack: [
        {
          script: "1012_030",
          entry: "0",
          l: [1],
          pcStack: [{ path: [], idx: 5 }],
          event: 12,
          executedRanges: [[0, 12]],
          spanEnd: 12,
        },
      ],
      executedRanges: [[0, 10]],
      spanEnd: 10,
    };
    const back = deserialize(serialize(s));
    expect(back.flags.g).toEqual([0, 0, 0, 0, 0, 7, 1, 5]);
    expect(back.flags.gflags).toEqual({ "0": 1, "21": 1, "902": 3 });
    expect(back.flags.cfg).toEqual(s.flags.cfg);
  });

  it("preserves and sanitizes SysProfile.gameFlags", async () => {
    const { readProfile, setSaveNamespace, writeProfile } = await import("./save");
    setSaveNamespace("");
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() { return store.size; },
    } as Storage;
    const p: SysProfile = {
      version: 1,
      importedAt: "2026-11-13T10:00:00.000Z",
      readKeys: [],
      visited: [],
      endings: [],
      seenPicks: {},
      cg: [],
      music: [],
      movies: [],
      ero: [],
      gates: { replay: 1 },
      gameFlags: { "0": 1, "21": 1 },
    };
    writeProfile(storage, p);
    expect(readProfile(storage)?.gameFlags).toEqual({ "0": 1, "21": 1 });

    store.set("wa2web.profile", JSON.stringify({
      ...p,
      gameFlags: { "0": 1, "bad": "nope", "2": 3.5 },
    }));
    expect(readProfile(storage)?.gameFlags).toEqual({ "0": 1 });
  });

  it("round-trips choice history under the existing profile key and tolerates quota errors", async () => {
    const { readProfile, setSaveNamespace, writeProfile } = await import("./save");
    setSaveNamespace("");
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() { return store.size; },
    } as Storage;
    const p: SysProfile = {
      version: 1,
      importedAt: "2026-12-14T00:00:00.000Z",
      readKeys: [], visited: [], endings: [],
      seenPicks: { "2019-1484": [1, 3] },
      cg: [], music: [], movies: [], ero: [], gates: {},
    };
    expect(writeProfile(storage, p)).toBe(true);
    expect(store.has("wa2web.profile")).toBe(true);
    expect(readProfile(storage)?.seenPicks).toEqual({ "2019-1484": [1, 3] });

    // Older v1 profiles without choice history still load with an empty map.
    store.set("wa2web.profile", JSON.stringify({ version: 1, importedAt: "legacy" }));
    expect(readProfile(storage)?.seenPicks).toEqual({});

    const denied = {
      getItem: () => null,
      setItem: () => { throw new Error("QuotaExceededError"); },
      removeItem: () => undefined,
      clear: () => undefined,
      key: () => null,
      get length() { return 0; },
    } as unknown as Storage;
    expect(writeProfile(denied, p)).toBe(false);
    expect(readProfile(denied)).toBeNull();
  });

  it("hardens deserialize against malformed non-object payloads while preserving legacy saves", () => {
    expect(() => deserialize("null")).toThrow();
    expect(() => deserialize("[]")).toThrow();
    expect(() => deserialize("42")).toThrow();
    // Legacy save with minimal fields (no bgm, no cfg, no translation, no native).
    const legacy = JSON.stringify({
      version: 1,
      name: "Haruki",
      updatedAt: "2026-01-15T12:00:00.000Z",
      position: { script: "1001", event: 5 },
      flags: { aff: { setsuna: 2 }, set: { seen: true, bad: "nope" } },
      picks: { "1001-5": 1, bad: "x" },
      visited: ["1001"],
      endings: [],
      log: [{ speaker: "Setsuna", text: "Hi" }],
    });
    const out = deserialize(legacy);
    expect(out.position).toEqual({ script: "1001", event: 5 });
    expect(out.flags).toEqual({ aff: { setsuna: 2 }, set: { seen: true } });
    expect(out.picks).toEqual({ "1001-5": 1 });
    expect(out.bgm).toBeUndefined();

    // Preserves valid translation metadata and drops invalid non-string translation.
    const withTx = newSave("Haruki", { script: "1001", event: 0 });
    withTx.translation = "todokanai";
    expect(deserialize(serialize(withTx)).translation).toBe("todokanai");
    expect(deserialize(JSON.stringify({ ...withTx, translation: 123 })).translation).toBeUndefined();
  });

  it("distinguishes corrupt autosave and quicksave from empty and skips corrupt slots", () => {
    setSaveNamespace("");
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() { return store.size; },
    } as Storage;

    expect(readAutosaveChecked(storage)).toEqual({ ok: false, corrupt: false });
    expect(readQuicksaveChecked(storage)).toEqual({ ok: false, corrupt: false });
    store.set("wa2web.autosave", "{bad json");
    store.set("wa2web.quicksave", JSON.stringify({ version: 99 }));
    expect(readAutosaveChecked(storage)).toEqual({ ok: false, corrupt: true });
    expect(readQuicksaveChecked(storage)).toEqual({ ok: false, corrupt: true });

    // findFirstEmptySlot must not overwrite slot 0 when slot 0 has corrupt bytes.
    store.set("wa2web.slot.0", "corrupt!");
    expect(findFirstEmptySlot(storage)).toBe(1);
    writeSlot(storage, 1, newSave("s1", { script: "1001", event: 2 }));
    expect(findFirstEmptySlot(storage)).toBe(2);
  });

  it("exports and restores a complete full backup across browsers and namespaces", () => {
    const srcStore = new Map<string, string>();
    const srcStorage = {
      getItem: (k: string) => srcStore.get(k) ?? null,
      setItem: (k: string, v: string) => void srcStore.set(k, v),
      removeItem: (k: string) => void srcStore.delete(k),
      clear: () => srcStore.clear(),
      key: (i: number) => [...srcStore.keys()][i] ?? null,
      get length() { return srcStore.size; },
    } as Storage;

    setSaveNamespace("pack-origin");
    const auto = { ...newSave("AutoRun", { script: "2019", event: 42 }), updatedAt: "2026-10-01T11:22:33.000Z" };
    const quick = { ...newSave("QuickRun", { script: "2020", event: 10 }), updatedAt: "2026-10-02T11:22:33.000Z" };
    const slot0 = { ...newSave("SlotZero", { script: "1001", event: 3 }), updatedAt: "2026-09-15T08:00:00.000Z" };
    const slot4 = { ...newSave("SlotFour", { script: "3016", event: 500 }), updatedAt: "2026-10-05T19:30:00.000Z" };
    slot4.bgm = { track: 17, vol: 40 };
    slot4.flags.g = [0, 1, 2];
    slot4.flags.gflags = { "21": 1 };
    writeAutosave(srcStorage, auto, { preserveUpdatedAt: true });
    writeQuicksave(srcStorage, quick, { preserveUpdatedAt: true });
    writeSlot(srcStorage, 0, slot0, { preserveUpdatedAt: true });
    writeSlot(srcStorage, 4, slot4, { preserveUpdatedAt: true });

    const prof: SysProfile = {
      version: 1,
      fileName: "Sys.sav",
      importedAt: "2026-10-01T00:00:00.000Z",
      readKeys: ["1001:0", "1001:1"],
      visited: ["1001", "2019"],
      endings: ["cc-setsuna"],
      seenPicks: { "2019-1484": [1, 2] },
      cg: [100100, 100200],
      music: [1, 5],
      movies: [0],
      ero: [2],
      gates: { replay: 1, codaEntered: 1 },
      gameFlags: { "0": 1, "22": 1 },
    };
    writeProfile(srcStorage, prof);
    writeReadKeysToStorage(srcStorage, ["1001:0", "2019:10"]);
    const nativeSave = { ...newSave("Imported", { script: "2003", event: 5 }), native: { script: "2003", preview: "Hi", file: "save_01.sav" } };
    writeNativeImportsToStorage(srcStorage, [nativeSave]);
    writeStoredSettings(srcStorage, {
      spoiler: true,
      fontSize: 22,
      windowOpacity: 80,
      textSpeed: 0,
      autoDelay: 3500,
      voiceVol: 0.8,
      seVol: 0.5,
      bgmVol: 0.4,
      allVol: 0.65,
      movieQuality: 1,
      eroVoice: false,
      skipRead: true,
      dev: true,
      unlockAllChoices: true,
      hideUnrevealed: false,
      translation: "todokanai",
      translationPicked: true,
      cc: false,
      uiLang: "zh-CN",
    });

    // Include an extra in-memory read key not yet flushed to storage.
    const { backup, corruptSkipped } = buildFullBackup(srcStorage, {
      demo: false,
      extraReadKeys: ["2019:11"],
    });
    expect(corruptSkipped).toEqual([]);
    expect(backup.kind).toBe(BACKUP_KIND);
    expect(backup.source).toEqual({ namespace: "wa2web.pack-origin", demo: false });
    expect(backup.slots).toHaveLength(SLOT_COUNT);
    expect(backup.readKeys.sort()).toEqual(["1001:0", "1001:1", "2019:10", "2019:11"]);
    expect(backupFilename(backup.exportedAt)).toMatch(/^wa2web-backup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.json$/);
    expect(backupSummaryParts(backup)).toContainEqual({ kind: "slots", n: 2 });

    // Parse the serialized JSON and restore into a brand-new browser + different namespace.
    const parsed = parseJsonImport(serializeBackup(backup));
    expect(parsed.kind).toBe("backup");
    if (parsed.kind !== "backup") return;

    const dstStore = new Map<string, string>();
    const dstStorage = {
      getItem: (k: string) => dstStore.get(k) ?? null,
      setItem: (k: string, v: string) => void dstStore.set(k, v),
      removeItem: (k: string) => void dstStore.delete(k),
      clear: () => dstStore.clear(),
      key: (i: number) => [...dstStore.keys()][i] ?? null,
      get length() { return dstStore.size; },
    } as Storage;

    setSaveNamespace("");
    // Pre-existing stale slot 2 on the destination must be cleared by restore.
    writeSlot(dstStorage, 2, newSave("Stale", { script: "1001", event: 0 }));

    const res = restoreFullBackup(dstStorage, parsed.backup);
    expect(res).toEqual({
      ok: true,
      failed: [],
      counts: {
        slots: 2,
        autosave: true,
        quicksave: true,
        profile: true,
        readKeys: 4,
        nativeImports: 1,
      },
    });

    // Exact legacy localStorage key names in the target namespace!
    expect(dstStore.has("wa2web.autosave")).toBe(true);
    expect(dstStore.has("wa2web.quicksave")).toBe(true);
    expect(dstStore.has("wa2web.slot.0")).toBe(true);
    expect(dstStore.has("wa2web.slot.2")).toBe(false);
    expect(dstStore.has("wa2web.slot.4")).toBe(true);
    expect(dstStore.has("wa2web.profile")).toBe(true);
    expect(dstStore.has("wa2web.read")).toBe(true);
    expect(dstStore.has("wa2web.native.imports")).toBe(true);
    expect(dstStore.get("wa2web.cc")).toBe("0");
    expect(dstStore.get("wa2web.translationPicked")).toBe("1");

    // Original timestamps survived intact (not overwritten with "now").
    expect(readAutosave(dstStorage)?.updatedAt).toBe("2026-10-01T11:22:33.000Z");
    expect(readQuicksave(dstStorage)?.updatedAt).toBe("2026-10-02T11:22:33.000Z");
    expect(readSlot(dstStorage, 0)?.updatedAt).toBe("2026-09-15T08:00:00.000Z");
    expect(readSlot(dstStorage, 4)?.updatedAt).toBe("2026-10-05T19:30:00.000Z");
    expect(readSlot(dstStorage, 4)?.bgm).toEqual({ track: 17, vol: 40 });
    expect(readSlot(dstStorage, 4)?.flags.g).toEqual([0, 1, 2]);
    expect(readProfile(dstStorage)).toEqual(prof);
    expect(readReadKeysFromStorage(dstStorage).sort()).toEqual(["1001:0", "1001:1", "2019:10", "2019:11"]);
    expect(readNativeImportsFromStorage(dstStorage)).toHaveLength(1);
    expect(readStoredSettings(dstStorage)).toEqual({
      spoiler: true,
      fontSize: 22,
      windowOpacity: 80,
      textSpeed: 0,
      autoDelay: 3500,
      voiceVol: 0.8,
      seVol: 0.5,
      bgmVol: 0.4,
      allVol: 0.65,
      movieQuality: 1,
      eroVoice: false,
      skipRead: true,
      dev: true,
      unlockAllChoices: true,
      hideUnrevealed: false,
      translation: "todokanai",
      translationPicked: true,
      cc: false,
      uiLang: "zh-CN",
    });
  });

  it("reports a never-written uiLang as null so boot can auto-detect", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() { return store.size; },
    } as Storage;
    expect(readStoredUiLang(storage)).toBeNull();
    storage.setItem("wa2web.uiLang", "ja");
    expect(readStoredUiLang(storage)).toBe("ja");
    // A value from a newer build we do not ship degrades to English, but the
    // key still counts as chosen (no locale re-detection on every load).
    storage.setItem("wa2web.uiLang", "fr");
    expect(readStoredUiLang(storage)).toBe("en");
  });

  it("keeps local window opacity across legacy restores and reports quota failures", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    } as Storage;
    const { backup } = buildFullBackup(storage);
    expect(backup.settings.windowOpacity).toBeUndefined();
    writeStoredSettings(storage, { windowOpacity: 70 });
    const parsed = parseJsonImport(serializeBackup(backup));
    if (parsed.kind !== "backup") throw new Error("expected a full backup");
    expect(restoreFullBackup(storage, parsed.backup).ok).toBe(true);
    expect(readStoredSettings(storage).windowOpacity).toBe(70);
    const current = buildFullBackup(storage).backup;
    storage.setItem("wa2web.windowOpacity", "300");
    expect(readStoredSettings(storage).windowOpacity).toBe(100);
    storage.setItem("wa2web.windowOpacity", "5");
    expect(readStoredSettings(storage).windowOpacity).toBe(20);
    storage.setItem("wa2web.windowOpacity", "bad");
    expect(readStoredSettings(storage).windowOpacity).toBe(65);
    // Malformed / out-of-range backup JSON values must be sanitized too.
    const badBackup = { ...current, settings: { ...current.settings, windowOpacity: "80" as unknown as number } };
    const badParsed = parseJsonImport(serializeBackup(badBackup));
    if (badParsed.kind !== "backup") throw new Error("expected backup");
    expect(badParsed.backup.settings.windowOpacity).toBeUndefined();
    const clampedBackup = { ...current, settings: { ...current.settings, windowOpacity: 500 } };
    const clampedParsed = parseJsonImport(serializeBackup(clampedBackup));
    if (clampedParsed.kind !== "backup") throw new Error("expected backup");
    expect(clampedParsed.backup.settings.windowOpacity).toBe(100);
    const lowBackup = { ...current, settings: { ...current.settings, windowOpacity: 5.4 } };
    const lowParsed = parseJsonImport(serializeBackup(lowBackup));
    if (lowParsed.kind !== "backup") throw new Error("expected backup");
    expect(lowParsed.backup.settings.windowOpacity).toBe(20);
    storage.setItem = (key, value) => {
      if (key === "wa2web.windowOpacity") throw new DOMException("Full", "QuotaExceededError");
      store.set(key, value);
    };
    expect(writeStoredSettings(storage, { windowOpacity: 50 })).toBe(false);
    expect(restoreFullBackup(storage, current).failed).toContain("settings");
  });

  it("defaults uiLang to en for legacy settings and rejects invalid values", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() { return store.size; },
    } as Storage;
    expect(readStoredSettings(storage).uiLang).toBe("en");
    storage.setItem("wa2web.uiLang", "fr");
    expect(readStoredSettings(storage).uiLang).toBe("en");
    writeStoredSettings(storage, { uiLang: "ja" });
    expect(readStoredSettings(storage).uiLang).toBe("ja");
  });

  it("ignores invalid uiLang values in imported backups instead of resetting to en", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() { return store.size; },
    } as Storage;
    writeStoredSettings(storage, { uiLang: "ja" });
    for (const bad of [null, "fr", 42]) {
      const parsed = parseJsonImport(JSON.stringify({
        kind: BACKUP_KIND,
        version: 1,
        exportedAt: "2026-12-25T00:00:00.000Z",
        slots: [],
        settings: { uiLang: bad },
      }));
      expect(parsed.kind).toBe("backup");
      if (parsed.kind === "backup") {
        expect(parsed.backup.uiLangKnown).toBeUndefined();
        restoreFullBackup(storage, parsed.backup);
      }
      expect(readStoredSettings(storage).uiLang).toBe("ja");
    }
  });

  it("omits settings.uiLang from serialized backups when wa2web.uiLang was never written", () => {
    const srcStore = new Map<string, string>();
    const srcStorage = {
      getItem: (k: string) => srcStore.get(k) ?? null,
      setItem: (k: string, v: string) => void srcStore.set(k, v),
      removeItem: (k: string) => void srcStore.delete(k),
      clear: () => srcStore.clear(),
      key: (i: number) => [...srcStore.keys()][i] ?? null,
      get length() { return srcStore.size; },
    } as Storage;
    const { backup } = buildFullBackup(srcStorage);
    expect(backup.uiLangKnown).toBe(false);
    const json = serializeBackup(backup);
    const raw = JSON.parse(json) as { uiLangKnown?: unknown; settings: Record<string, unknown> };
    expect("uiLangKnown" in raw).toBe(false);
    expect("uiLang" in raw.settings).toBe(false);

    // Restoring that backup onto a browser configured for Japanese must keep "ja".
    const dstStore = new Map<string, string>();
    const dstStorage = {
      getItem: (k: string) => dstStore.get(k) ?? null,
      setItem: (k: string, v: string) => void dstStore.set(k, v),
      removeItem: (k: string) => void dstStore.delete(k),
      clear: () => dstStore.clear(),
      key: (i: number) => [...dstStore.keys()][i] ?? null,
      get length() { return dstStore.size; },
    } as Storage;
    writeStoredSettings(dstStorage, { uiLang: "ja" });
    const parsed = parseJsonImport(json);
    expect(parsed.kind).toBe("backup");
    if (parsed.kind === "backup") {
      expect(parsed.backup.uiLangKnown).toBeUndefined();
      restoreFullBackup(dstStorage, parsed.backup);
    }
    expect(readStoredSettings(dstStorage).uiLang).toBe("ja");
  });

  it("auto-detects legacy single-save JSON files alongside full backups", () => {
    const single = newSave("OldSingle", { script: "2019", event: 100 });
    const parsed = parseJsonImport(serialize(single));
    expect(parsed.kind).toBe("save");
    if (parsed.kind === "save") {
      expect(parsed.save.name).toBe("OldSingle");
      expect(parsed.save.position).toEqual({ script: "2019", event: 100 });
    }
    expect(() => parseJsonImport(JSON.stringify({ kind: BACKUP_KIND, version: 99 }))).toThrow(/version/);
  });

  it("skips corrupt slots on backup export and honors autosaveOverride (scene replay)", () => {
    setSaveNamespace("");
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() { return store.size; },
    } as Storage;

    writeAutosave(storage, newSave("replay-100100", { script: "1002", event: 0 }));
    store.set("wa2web.slot.3", "{corrupt");
    const realAuto = newSave("RealRun", { script: "2019", event: 300 });
    const { backup, corruptSkipped } = buildFullBackup(storage, { autosaveOverride: realAuto });
    expect(backup.autosave?.name).toBe("RealRun");
    expect(backup.slots[3]).toBeNull();
    expect(corruptSkipped).toEqual(["slot 04"]);
  });

  it("reports quota failures honestly when restoring a full backup", () => {
    setSaveNamespace("");
    const srcStore = new Map<string, string>();
    const srcStorage = {
      getItem: (k: string) => srcStore.get(k) ?? null,
      setItem: (k: string, v: string) => void srcStore.set(k, v),
      removeItem: (k: string) => void srcStore.delete(k),
      clear: () => srcStore.clear(),
      key: (i: number) => [...srcStore.keys()][i] ?? null,
      get length() { return srcStore.size; },
    } as Storage;
    writeAutosave(srcStorage, newSave("Auto", { script: "1001", event: 1 }));
    writeSlot(srcStorage, 0, newSave("Slot", { script: "1001", event: 2 }));
    const { backup } = buildFullBackup(srcStorage);

    const denied = {
      getItem: () => null,
      setItem: () => { throw new Error("QuotaExceededError"); },
      removeItem: () => undefined,
      clear: () => undefined,
      key: () => null,
      get length() { return 0; },
    } as unknown as Storage;
    const res = restoreFullBackup(denied, backup);
    expect(res.ok).toBe(false);
    expect(res.failed).toContain("settings");
    expect(res.failed).toContain("autosave");
    expect(res.failed).toContain("slot 01");
  });

  it("computes storage summary and tracks lastBackupAt", () => {
    setSaveNamespace("");
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() { return store.size; },
    } as Storage;

    expect(storageSummary(storage).hasAnyProgress).toBe(false);
    expect(readLastBackupAt(storage)).toBeNull();
    writeSlot(storage, 0, newSave("S0", { script: "1001", event: 0 }));
    writeLastBackupAt(storage, "2026-12-01T14:50:00.000Z");
    const sum = storageSummary(storage, { extraReadKeys: ["1001:0", "1001:1"] });
    expect(sum.slots).toBe(1);
    expect(sum.readLines).toBe(2);
    expect(sum.hasAnyProgress).toBe(true);
    expect(sum.bytes).toBeGreaterThan(0);
    expect(sum.lastBackupAt).toBe("2026-12-01T14:50:00.000Z");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(2 * 1024 * 1024)).toBe("2.00 MB");
    expect(storageKey("lastBackupAt")).toBe("wa2web.lastBackupAt");
  });

  it("supports 100 multi-page slots, slot deletion, and legacy 8-slot backup files", () => {
    setSaveNamespace("");
    expect(SLOT_PAGES).toBe(10);
    expect(SLOTS_PER_PAGE).toBe(10);
    expect(SLOT_COUNT).toBe(100);

    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() { return store.size; },
    } as Storage;

    writeSlot(storage, 0, newSave("Page1", { script: "1001", event: 1 }));
    writeSlot(storage, 45, newSave("Page5", { script: "2019", event: 45 }));
    writeSlot(storage, 99, newSave("Page10", { script: "3016", event: 99 }));
    expect(readSlot(storage, 45)?.name).toBe("Page5");
    expect(readSlot(storage, 99)?.name).toBe("Page10");
    expect(storageSummary(storage).slots).toBe(3);

    expect(deleteSlot(storage, 45)).toBe(true);
    expect(readSlot(storage, 45)).toBeNull();
    expect(storageSummary(storage).slots).toBe(2);

    // Round-trip multi-page backup (slots 0 and 99).
    const { backup } = buildFullBackup(storage);
    expect(backup.slots).toHaveLength(100);
    expect(backup.slots[99]?.name).toBe("Page10");

    // Older 8-slot backup file still restores cleanly and clears higher stale slots.
    const legacyEightSlotBackup = JSON.stringify({
      ...backup,
      slots: [backup.slots[0], null, null, null, null, null, null, null],
    });
    const parsed = parseJsonImport(legacyEightSlotBackup);
    expect(parsed.kind).toBe("backup");
    if (parsed.kind !== "backup") return;
    expect(parsed.backup.slots).toHaveLength(100);
    const res = restoreFullBackup(storage, parsed.backup);
    expect(res.ok).toBe(true);
    expect(readSlot(storage, 0)?.name).toBe("Page1");
    expect(readSlot(storage, 99)).toBeNull();
  });

  it("degrades cleanly when accessing localStorage throws SecurityError", () => {
    const desc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("The operation is insecure.", "SecurityError");
      },
    });
    try {
      const storage = getBrowserStorage();
      expect(storage).toBeNull();
      expect(readStoredSettings(storage)).toEqual(SETTINGS_DEFAULTS);
      expect(writeStoredSettings(storage, { spoiler: true })).toBe(false);
      expect(readSlot(storage, 0)).toBeNull();
      expect(writeSlot(storage, 0, newSave("x", { script: "1001", event: 0 }))).toBe(false);
      expect(deleteSlot(storage, 0)).toBe(false);
      expect(storageSummary(storage).hasAnyProgress).toBe(false);
      const { backup } = buildFullBackup(storage, { extraReadKeys: ["1001:0"] });
      expect(backup.readKeys).toEqual(["1001:0"]);
      const res = restoreFullBackup(storage, backup);
      expect(res.ok).toBe(false);
      expect(res.failed).toContain("settings");
    } finally {
      if (desc) Object.defineProperty(globalThis, "localStorage", desc);
      else vi.unstubAllGlobals();
    }
  });

  it("preserves legacy storage settings missing allVol/movieQuality and computes effective gains", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() { return store.size; },
    } as Storage;
    storage.setItem("wa2web.voiceVol", "0.75");
    storage.setItem("wa2web.seVol", "0.5");
    storage.setItem("wa2web.bgmVol", "0.9");
    const parsed = readStoredSettings(storage);
    expect(parsed.voiceVol).toBe(0.75);
    expect(parsed.seVol).toBe(0.5);
    expect(parsed.bgmVol).toBe(0.9);
    expect(parsed.allVol).toBe(SETTINGS_DEFAULTS.allVol);
    expect(parsed.movieQuality).toBe(0);
    expect(effectiveChannelGain(parsed.allVol, parsed.bgmVol)).toBeCloseTo((195 / 255) * 0.9, 6);
    expect(effectiveChannelGain(0, 1)).toBe(0);
    expect(effectiveChannelGain(1.5, 0.8)).toBe(0.8);
  });
});

