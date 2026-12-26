import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { setUiLang, uiLang } from "./i18n";
import { newSave } from "../engine/save";
import type { SysProfile } from "../engine/types";
import {
  SPECIAL_CATEGORY_ORDER,
  SPECIAL_STORIES,
  specialEntries,
  specialEntrySeen,
  specialProgress,
} from "./special";

const ALL_PARTS = SPECIAL_STORIES.flatMap((s) => s.parts);

describe("special contents catalogue", () => {
  it.each([
    ["ja", "追加シナリオ 7600", "かずさ", "雪菜", "浮気エンド"],
    ["zh-CN", "额外剧情 7600", "和纱", "雪菜", "出轨结局"],
  ] as const)("localizes %s hints and unknown entries at render time", (lang, extra, kazusa, setsuna, cheating) => {
    const prev = uiLang();
    try {
      setUiLang(lang);
      const groups = specialEntries([...ALL_PARTS, "7600"]);
      const entries = new Map(groups.flatMap(g => g.entries).map(e => [e.launchId, e]));
      expect(entries.get("6001")?.hint).toContain(kazusa);
      expect(entries.get("6101")?.hint).toContain(setsuna);
      expect(entries.get("4000")?.hint).toContain(cheating);
      expect(entries.get("7600")?.title).toBe(extra);
      expect(entries.get("6001")?.category).toBe("Mini AfterStory");
    } finally {
      setUiLang(prev);
    }
  });

  it("names every story by its original menu title, grouped by category", () => {
    const groups = specialEntries(ALL_PARTS);
    expect(groups.map((g) => g.category)).toEqual([
      "Mini AfterStory", "Extra Episode", "Digital novels",
    ]);
    const titles = groups.flatMap((g) => g.entries.map((e) => e.title));
    expect(titles).toEqual([
      "The Road Back to Happiness",
      "The Road Forward to Happiness",
      "To You, My Irreconcilable",
      "Twinkle Snow ~Delusions~",
      "After the Festival ~Setsuna's 30 Minutes~",
      "His God, That Guy's Savior",
      "The Ordeals of Princess Setsuna",
      "Sunny Spring After the Typhoon",
      "It's No Longer the Season of White Album",
      "Todokanai Koi — Unreachable Love, Reached",
    ]);
  });

  it("launches each story at its entry script, not per-part buttons", () => {
    const entries = specialEntries(ALL_PARTS).flatMap((g) => g.entries);
    // 43 part scripts collapse to 10 named stories.
    expect(entries).toHaveLength(10);
    expect(entries.map((e) => e.launchId)).toEqual([
      "6001", "6101", "4000", "5200", "5300", "5400", "7000", "7100", "7200", "7300",
    ]);
    const after = entries.find((e) => e.title.startsWith("The Road Back"))!;
    expect(after.parts).toEqual(["6001", "6002", "6003", "6004", "6005"]);
  });

  it("keeps the Extra Episode ending id for seen checks", () => {
    const extra = specialEntries(ALL_PARTS)
      .flatMap((g) => g.entries)
      .find((e) => e.category === "Extra Episode")!;
    expect(extra.endingId).toBe("extra-fugutaiten");
  });

  it("falls back to the earliest present part when the entry is missing", () => {
    const groups = specialEntries(["6003", "6004", "7000"]);
    const entries = groups.flatMap((g) => g.entries);
    expect(entries.map((e) => [e.title, e.launchId])).toEqual([
      ["The Road Back to Happiness", "6003"],
      ["The Ordeals of Princess Setsuna", "7000"],
    ]);
  });

  it("keeps unknown extra ids as numbered fallbacks instead of dropping them", () => {
    const groups = specialEntries(["4000", "7600"]);
    const all = groups.flatMap((g) => g.entries.map((e) => [g.category, e.title, e.launchId]));
    expect(all).toContainEqual(["Extra Episode", "To You, My Irreconcilable", "4000"]);
    expect(all).toContainEqual(["More extra scenarios", "Extra scenario 7600", "7600"]);
  });

  it("carries sequencing hints only where the relation is evidenced", () => {
    const entries = specialEntries(ALL_PARTS).flatMap((g) => g.entries);
    const byLaunch = new Map(entries.map((e) => [e.launchId, e]));
    expect(byLaunch.get("6001")?.hint).toBe("Kazusa · after her True End");
    expect(byLaunch.get("6101")?.hint).toBe("Setsuna · after her True End");
    expect(byLaunch.get("4000")?.hint).toBe("After the Cheating End");
    // Digital Novels have no evidenced order in the original menu.
    for (const id of ["5200", "5300", "5400", "7000", "7100", "7200", "7300"])
      expect(byLaunch.get(id)?.hint, id).toBeUndefined();
  });

  it("ignores story chapters and the PDF novels (5000-5104)", () => {
    expect(specialEntries(["1001", "2501", "5000", "5104", "3901"])).toEqual([]);
  });
});

describe("specialEntrySeen", () => {
  const entry = {
    parts: ["6001", "6002"],
    endingId: undefined as string | undefined,
  };
  it("is seen when any part was visited or the ending reached", () => {
    const save = newSave("t", { script: "6002", event: 0 });
    save.visited.push("6002");
    expect(specialEntrySeen(entry, specialProgress(save))).toBe(true);
    const done = newSave("t", { script: "1001", event: 0 });
    done.endings.push("extra-fugutaiten");
    expect(specialEntrySeen(
      { parts: ["4000"], endingId: "extra-fugutaiten" },
      specialProgress(done),
    )).toBe(true);
  });
  it("counts imported-profile progress", () => {
    const save = newSave("t", { script: "1001", event: 0 });
    const profile: SysProfile = {
      version: 1, importedAt: "", readKeys: [], visited: ["6001"],
      endings: [], seenPicks: {}, cg: [], music: [], movies: [], ero: [], gates: {},
    };
    expect(specialEntrySeen(entry, specialProgress(save, profile))).toBe(true);
    expect(specialEntrySeen(entry, specialProgress(save))).toBe(false);
  });

  it("keeps every canonical SPECIAL_CATEGORY_ORDER key intact in main.ts (localized headings only)", () => {
    const src = readFileSync(fileURLToPath(new URL("../main.ts", import.meta.url)), "utf8");
    for (const category of SPECIAL_CATEGORY_ORDER) {
      expect(src).toContain(`section("${category}"`);
    }
    expect(src).toContain('section("More extra scenarios"');
  });
});
