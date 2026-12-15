// Read-set ingest + namespace isolation: what a Sys.sav import feeds into
// skip-read, and why the cache must be keyed by the namespaced storage key.

import { afterEach, describe, expect, it, vi } from "vitest";
import { eroVoiceAllowed, flushReadKeys, getReadKeys, ingestReadKeys, isForwardPresentationStep, replaceReadKeys, resolveModes } from "./reader";
import { setSaveNamespace, storageKey } from "../engine/save";

function memoryStorage() {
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

afterEach(() => {
  vi.unstubAllGlobals();
  setSaveNamespace("");
});

describe("ingestReadKeys", () => {
  it("persists imported keys immediately", () => {
    const { storage, store } = memoryStorage();
    vi.stubGlobal("localStorage", storage);
    setSaveNamespace("pack-test");
    const res = ingestReadKeys(["1002:0", "1002:2", "2019:1484"]);
    expect(res).toEqual({ added: 3, persisted: true });
    const key = storageKey("read");
    expect(key).toBe("wa2web.pack-test.read");
    expect(JSON.parse(store.get(key)!)).toEqual(["1002:0", "1002:2", "2019:1484"]);
  });

  it("counts only keys that were not already read", () => {
    const { storage, store } = memoryStorage();
    vi.stubGlobal("localStorage", storage);
    setSaveNamespace("pack-dedupe");
    store.set(storageKey("read"), JSON.stringify(["1002:0"]));
    expect(ingestReadKeys(["1002:0", "1002:1"]).added).toBe(1);
    expect(JSON.parse(store.get(storageKey("read"))!).sort()).toEqual(["1002:0", "1002:1"]);
    expect(ingestReadKeys(["1002:0", "1002:1"]).added).toBe(0);
  });

  it("keeps namespaces apart instead of reusing a cached set", () => {
    const { storage, store } = memoryStorage();
    vi.stubGlobal("localStorage", storage);
    setSaveNamespace("pack-a");
    expect(ingestReadKeys(["1002:0"]).added).toBe(1);
    // Same process, different pack: the cached set must be reloaded from
    // the new key, not reused (cross-namespace leakage in tests/boot).
    setSaveNamespace("pack-b");
    expect(ingestReadKeys(["1002:0"]).added).toBe(1);
    setSaveNamespace("pack-a");
    expect(ingestReadKeys(["1002:0"]).added).toBe(0);
    expect(JSON.parse(store.get("wa2web.pack-b.read")!)).toEqual(["1002:0"]);
    expect(JSON.parse(store.get("wa2web.pack-a.read")!)).toEqual(["1002:0"]);
  });

  it("ignores non-string keys from a foreign profile", () => {
    const { storage, store } = memoryStorage();
    vi.stubGlobal("localStorage", storage);
    setSaveNamespace("pack-foreign");
    const res = ingestReadKeys([5 as unknown as string, "1002:0", null as unknown as string]);
    expect(res.added).toBe(1);
    expect(JSON.parse(store.get(storageKey("read"))!)).toEqual(["1002:0"]);
  });

  it("reports a failed write instead of claiming persistence", () => {
    // Quota errors are the realistic case: the in-memory set still accepts
    // the keys (skip-read works this session), but the caller must know the
    // browser never kept them.
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => { throw new Error("QuotaExceededError"); },
      removeItem: () => undefined,
      clear: () => undefined,
      key: () => null,
      get length() { return 0; },
    } as unknown as Storage);
    setSaveNamespace("pack-quota");
    expect(ingestReadKeys(["1002:0"])).toEqual({ added: 1, persisted: false });
  });

  it("is harmless when storage is unavailable", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => { throw new Error("denied"); },
      setItem: () => { throw new Error("denied"); },
      removeItem: () => { throw new Error("denied"); },
    } as unknown as Storage);
    setSaveNamespace("pack-denied");
    // The in-memory set still accepts the keys; persistence fails cleanly.
    const res = ingestReadKeys(["1002:0"]);
    expect(res.added).toBe(1);
    expect(res.persisted).toBe(false);
  });

  it("replaces and snapshots read keys cleanly for full backup export/restore", () => {
    const { storage, store } = memoryStorage();
    vi.stubGlobal("localStorage", storage);
    setSaveNamespace("pack-replace");
    ingestReadKeys(["1001:0", "1001:1"]);
    expect(getReadKeys().sort()).toEqual(["1001:0", "1001:1"]);
    expect(flushReadKeys()).toBe(true);

    // Replacing drops pre-restore keys from both memory and storage.
    expect(replaceReadKeys(["2019:5"])).toBe(true);
    expect(getReadKeys()).toEqual(["2019:5"]);
    expect(JSON.parse(store.get(storageKey("read"))!)).toEqual(["2019:5"]);

    // Replacing with an empty set removes the storage key cleanly.
    expect(replaceReadKeys([])).toBe(true);
    expect(getReadKeys()).toEqual([]);
    expect(store.has(storageKey("read"))).toBe(false);
  });
});

describe("presentation forward steps", () => {
  it("treats a script change as forward so scene-opening dates/shakes fire", () => {
    // 134/140 scripts with calendar records put the first record at/before
    // the first text event; requiring prev.script === script silently seeded
    // the date and never showed it.
    expect(isForwardPresentationStep({ script: "2001", ev: 4 }, "2002", 0)).toBe(true);
    expect(isForwardPresentationStep({ script: "2001", ev: 4 }, "2001", 5)).toBe(true);
    // Same event after a re-render is not a step; no cursor means seed-only.
    expect(isForwardPresentationStep({ script: "2001", ev: 4 }, "2001", 4)).toBe(false);
    expect(isForwardPresentationStep(null, "2001", 0)).toBe(false);
  });

  it("carries NovelMode/EroMode toggles forward and ignores hypothesis rows", () => {
    const recs = [
      { ev: 1, novel: true, conf: "high" as const },
      { ev: 2, ero: true, conf: "high" as const },
      { ev: 3, novel: false, conf: "hypothesis" as const },
      { ev: 4, ero: false, conf: "high" as const },
    ];
    expect(resolveModes(recs, 1)).toEqual({ novel: true, ero: false });
    expect(resolveModes(recs, 2)).toEqual({ novel: true, ero: true });
    // Hypothesis rows never drive state; the later high record clears it.
    expect(resolveModes(recs, 3)).toEqual({ novel: true, ero: true });
    expect(resolveModes(recs, 4)).toEqual({ novel: true, ero: false });
  });

  it("applies the original ero_voice rule: the adult setting mutes the protagonist", () => {
    // Slots 1..5 are kazusa/setsuna/koharu/izumi/mari; 0 is Haruki.
    for (const chr of [1, 2, 3, 4, 5]) {
      expect(eroVoiceAllowed(chr, true, false)).toBe(true);
    }
    expect(eroVoiceAllowed(0, true, false)).toBe(false);
    expect(eroVoiceAllowed(10, true, false)).toBe(true);
    // Normal playback and non-EroMode keep every voice; unknown ids are safe.
    expect(eroVoiceAllowed(0, true, true)).toBe(true);
    expect(eroVoiceAllowed(0, false, false)).toBe(true);
    expect(eroVoiceAllowed(undefined, true, false)).toBe(true);
  });
});
