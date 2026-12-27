// Import feedback wording: a wrong-size file, a truncated `Sys.sav` and a
// build without a slot table are three different mistakes, and a storage
// quota error must never read as "imported". The strings are the only thing
// the player sees, so they are pinned here.

import { describe, expect, it } from "vitest";
import { formatBackupRestoreMessage, importSingleSaveIntoSlot, sysSkipNote, sysStorageNote } from "./saves";
import { NATIVE_SYS_SIZE } from "../engine/native-save";
import { setUiLang } from "./i18n";
import { Router } from "../engine/router";
import { SLOT_COUNT, newSave, readAutosave, readSlot, setSaveNamespace, writeSlot } from "../engine/save";

const NONE = { wrongSize: [], truncated: [], unreadable: 0, unsupported: 0 };

describe("sysSkipNote", () => {
  it("says nothing when nothing was skipped", () => {
    expect(sysSkipNote(NONE)).toBe("");
  });

  it("distinguishes a wrong-size file from a truncated copy", () => {
    const wrong = sysSkipNote({ ...NONE, wrongSize: [3_000_000] });
    const short = sysSkipNote({ ...NONE, truncated: [0x1000] });
    expect(wrong).toContain("wrong size");
    expect(wrong).toContain("1 file is not");
    expect(wrong).not.toContain("truncated");
    expect(short).toContain("truncated");
    expect(short).toContain("1 Sys.sav copy truncated");
    expect(short).not.toContain("wrong size");
    expect(wrong).not.toBe(short);
  });

  it("names the exact expected size in both cases", () => {
    const bytes = NATIVE_SYS_SIZE.toLocaleString("en-US");
    expect(sysSkipNote({ ...NONE, wrongSize: [1] })).toContain(bytes);
    expect(sysSkipNote({ ...NONE, truncated: [1] })).toContain(bytes);
  });

  it("keeps the undecodable and unsupported cases apart", () => {
    expect(sysSkipNote({ ...NONE, unsupported: 1 }))
      .toBe("1 Sys.sav skipped (no slot table in this build)");
    expect(sysSkipNote({ ...NONE, unreadable: 2 }))
      .toBe("2 Sys.sav files could not be decoded");
  });

  it("joins several reasons without repeating one", () => {
    const note = sysSkipNote({ wrongSize: [1], truncated: [2], unreadable: 1, unsupported: 1 });
    expect(note).toContain("wrong size");
    expect(note).toContain("truncated");
    expect(note).toContain("could not be decoded");
    expect(note).toContain("no slot table");
    // Each reason appears exactly once.
    expect(note.match(/wrong size/g)).toHaveLength(1);
    expect(note.match(/truncated/g)).toHaveLength(1);
    expect(note.match(/no slot table/g)).toHaveLength(1);
  });
});

describe("sysStorageNote", () => {
  it("is silent when both writes succeeded", () => {
    expect(sysStorageNote(true, true)).toBe("");
  });

  it("blames browser storage, naming what was lost", () => {
    expect(sysStorageNote(false, true)).toContain("the profile could not be stored");
    expect(sysStorageNote(false, true)).not.toContain("imported read lines");
    expect(sysStorageNote(true, false)).toContain("the imported read lines could not be stored");
    expect(sysStorageNote(true, false)).not.toContain("the profile");
    const both = sysStorageNote(false, false);
    expect(both).toContain("full");
    expect(both).toContain("the profile and the imported read lines");
  });

  it("says the import only holds for this session, and how to fix it", () => {
    const note = sysStorageNote(false, false);
    expect(note).toContain("this session only");
    expect(note).toContain("re-import Sys.sav");
  });
});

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

describe("importSingleSaveIntoSlot", () => {
  const router = new Router(
    [{
      script: "1001",
      tokens: 3,
      warnings: [],
      events: [
        { t: "narrate", text: "a" },
        { t: "narrate", text: "b" },
        { t: "narrate", text: "c" },
      ],
    }],
    { version: 1, nodes: [] },
  );

  it("places a single imported save into the first empty slot without touching autosave", () => {
    setSaveNamespace("");
    const { storage, store } = memoryStorage();
    writeSlot(storage, 0, newSave("Existing", { script: "1001", event: 0 }));
    // Slot 1 has corrupt bytes: must be skipped, not overwritten.
    store.set("wa2web.slot.1", "{corrupt");

    const incoming = {
      ...newSave("ImportedSingle", { script: "1001", event: 2 }),
      updatedAt: "2026-08-10T10:00:00.000Z",
    };
    const res = importSingleSaveIntoSlot(incoming, router, storage);
    expect(res).toEqual({ ok: true, slot: 2 });
    expect(readSlot(storage, 2)?.name).toBe("ImportedSingle");
    expect(readSlot(storage, 2)?.updatedAt).toBe("2026-08-10T10:00:00.000Z");
    expect(readAutosave(storage)).toBeNull();
  });

  it("rejects unknown scripts, out-of-bounds positions, and reports full slots", () => {
    setSaveNamespace("");
    const { storage } = memoryStorage();
    expect(importSingleSaveIntoSlot(newSave("x", { script: "9999", event: 0 }), router, storage))
      .toEqual({ ok: false, reason: "unknown-script" });
    expect(importSingleSaveIntoSlot(newSave("x", { script: "1001", event: 9 }), router, storage))
      .toEqual({ ok: false, reason: "out-of-bounds" });
    for (let i = 0; i < SLOT_COUNT; i++) {
      writeSlot(storage, i, newSave(`S${i}`, { script: "1001", event: 0 }));
    }
    expect(importSingleSaveIntoSlot(newSave("x", { script: "1001", event: 1 }), router, storage))
      .toEqual({ ok: false, reason: "slots-full" });
    expect(importSingleSaveIntoSlot(newSave("x", { script: "1001", event: 1 }), router, null))
      .toEqual({ ok: false, reason: "storage-full" });
  });
});

describe("formatBackupRestoreMessage", () => {
  it("summarizes restored contents and flags storage failures or translation reload", () => {
    const okMsg = formatBackupRestoreMessage({
      ok: true,
      failed: [],
      counts: {
        slots: 3,
        autosave: true,
        quicksave: true,
        profile: true,
        readKeys: 1200,
        nativeImports: 2,
      },
    });
    expect(okMsg).toContain("3 slots");
    expect(okMsg).toContain("autosave");
    expect(okMsg).toContain("quick save");
    expect(okMsg).toContain("global profile");
    expect(okMsg).toContain("1,200 read lines");
    expect(okMsg).toContain("2 imported PC saves");
    expect(okMsg).toContain("settings");
    expect(okMsg).not.toContain("refused");

    const warnMsg = formatBackupRestoreMessage(
      {
        ok: false,
        failed: ["read history"],
        counts: {
          slots: 1,
          autosave: true,
          quicksave: false,
          profile: false,
          readKeys: 0,
          nativeImports: 0,
        },
      },
      { translationChanged: true },
    );
    expect(warnMsg).toContain("browser storage refused: read history");
    expect(warnMsg).toContain("1 slot,");
    expect(warnMsg).toContain("reload to switch to the restored translation");
  });

  it("uses the active language for separators and failure reasons", () => {
    const counts = {
      slots: 2,
      autosave: false,
      quicksave: false,
      profile: false,
      readKeys: 0,
      nativeImports: 0,
    };
    setUiLang("ja");
    let msg: string;
    try {
      msg = formatBackupRestoreMessage({
        ok: false,
        failed: ["read history", "slot 03"],
        counts,
      });
    } finally {
      setUiLang("en");
    }
    // Engine failure ids must not leak as English inside a translated
    // sentence, and the sentence must end with the script's own full stop.
    expect(msg).toContain("既読履歴");
    expect(msg).toContain("スロット 03");
    expect(msg).not.toContain("read history");
    expect(msg.endsWith("。")).toBe(true);
    expect(msg).not.toContain("; ");
    expect(msg).not.toContain(".");
  });
});
