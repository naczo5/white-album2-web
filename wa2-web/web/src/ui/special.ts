// Special contents catalogue: the named, grouped stories offered from the
// Special contents screen.
//
// Titles are the original menu names (the same table the Special Contents
// patch documents: Mini AfterStory / Extra Episode / Digital Novel).
// A story's parts are consecutive script ids chained by the engine:
// `cfg.json` proves each entry script loads the next part (`6001` sloads
// `6002`, ..., `6005` gotitle) and the cfg-less spine fallback walks the
// same numeric order until the story's terminal, so launching the entry
// plays the whole story. Continuation parts are therefore not listed
// separately; when a partial build lacks the entry script itself, the
// earliest present part becomes the launch point instead.

import { isExtraScenario } from "../engine/router";
import type { SaveData, SysProfile } from "../engine/types";
import { t, type UiKey } from "./i18n";

export interface SpecialStoryDef {
  /** Entry script: launching it chains through every part of the story. */
  entry: string;
  /** All part script ids, in play order. */
  parts: string[];
  /** Original menu title (short functional label, like endings.json). */
  title: string;
  category: string;
  /** Ending id recorded on completion, for stories that have one. */
  endingId?: string;
  /**
   * When to play it, only where the sequence relation is evidenced: the
   * Extra Episode follows the Cheating End (`endings.json` unlock text),
   * and each Mini AfterStory continues its heroine's True End (6001 is
   * Kazusa-centric, 6101 Setsuna-centric in the scripts' own speaker
   * turns). The original menu has no recommended order for the Digital
   * Novels, so they carry no hint rather than an invented one.
   */
  hintKey?: UiKey;
}

const range = (from: number, to: number): string[] =>
  Array.from({ length: to - from + 1 }, (_, i) => String(from + i));

export const SPECIAL_CATEGORY_ORDER = [
  "Mini AfterStory",
  "Extra Episode",
  "Digital novels",
] as const;

export const SPECIAL_STORIES: SpecialStoryDef[] = [
  {
    entry: "6001", parts: range(6001, 6005),
    title: "The Road Back to Happiness", category: "Mini AfterStory",
    hintKey: "specialKazusa",
  },
  {
    entry: "6101", parts: range(6101, 6104),
    title: "The Road Forward to Happiness", category: "Mini AfterStory",
    hintKey: "specialSetsuna",
  },
  {
    entry: "4000", parts: range(4000, 4009),
    title: "To You, My Irreconcilable", category: "Extra Episode",
    endingId: "extra-fugutaiten",
    hintKey: "specialCheating",
  },
  {
    entry: "5200", parts: range(5200, 5209),
    title: "Twinkle Snow ~Delusions~", category: "Digital novels",
  },
  {
    entry: "5300", parts: range(5300, 5303),
    title: "After the Festival ~Setsuna's 30 Minutes~", category: "Digital novels",
  },
  {
    entry: "5400", parts: range(5400, 5401),
    title: "His God, That Guy's Savior", category: "Digital novels",
  },
  {
    entry: "7000", parts: ["7000"],
    title: "The Ordeals of Princess Setsuna", category: "Digital novels",
  },
  {
    entry: "7100", parts: ["7100"],
    title: "Sunny Spring After the Typhoon", category: "Digital novels",
  },
  {
    entry: "7200", parts: ["7200"],
    title: "It's No Longer the Season of White Album", category: "Digital novels",
  },
  {
    entry: "7300", parts: ["7300"],
    title: "Todokanai Koi — Unreachable Love, Reached", category: "Digital novels",
  },
];

/** One launchable row on the Special contents screen. */
export interface SpecialEntry {
  title: string;
  category: string;
  /** Script to start. The catalogue entry normally; the earliest present
   * part when a partial build is missing it. */
  launchId: string;
  /** Parts of the story present in this build (play order). */
  parts: string[];
  endingId?: string;
  /** Sequencing hint (see `SpecialStoryDef.hintKey`); blurred with the title. */
  hint?: string;
  /** False for uncatalogued ids kept as `Extra scenario <id>` fallbacks. */
  known: boolean;
}

export interface SpecialGroup {
  category: string;
  entries: SpecialEntry[];
}

/**
 * Group the extra scenarios present in `scripts` into named stories.
 * Catalogued stories appear once (by entry); unknown extra ids — future
 * or partial builds — stay as individual `Extra scenario <id>` entries
 * under "More extra scenarios" so nothing silently disappears.
 */
export function specialEntries(scripts: Iterable<string>): SpecialGroup[] {
  const present = new Set(scripts);
  const consumed = new Set<string>();
  const byCategory = new Map<string, SpecialEntry[]>();
  const push = (e: SpecialEntry) => {
    const list = byCategory.get(e.category) ?? [];
    list.push(e);
    byCategory.set(e.category, list);
  };
  for (const def of SPECIAL_STORIES) {
    const parts = def.parts.filter((p) => present.has(p));
    if (parts.length === 0) continue;
    for (const p of def.parts) consumed.add(p);
    push({
      title: def.title,
      category: def.category,
      launchId: present.has(def.entry) ? def.entry : parts[0]!,
      parts,
      ...(def.endingId ? { endingId: def.endingId } : {}),
      ...(def.hintKey ? { hint: t(def.hintKey) } : {}),
      known: true,
    });
  }
  const leftover = [...present]
    .filter((id) => isExtraScenario(id) && !consumed.has(id))
    .sort();
  for (const id of leftover) {
    push({
      title: t("specialExtra", { id }),
      category: "More extra scenarios",
      launchId: id,
      parts: [id],
      known: false,
    });
  }
  const groups: SpecialGroup[] = [];
  for (const category of SPECIAL_CATEGORY_ORDER) {
    const entries = byCategory.get(category);
    if (entries?.length) groups.push({ category, entries });
  }
  for (const [category, entries] of byCategory) {
    if (!(SPECIAL_CATEGORY_ORDER as readonly string[]).includes(category) && entries.length) {
      groups.push({ category, entries });
    }
  }
  return groups;
}

/** Progress sets for spoiler checks: this run unioned with the profile. */
export function specialProgress(
  save: SaveData,
  profile?: SysProfile | null,
): { visited: Set<string>; endings: Set<string> } {
  const visited = new Set(save.visited);
  for (const id of profile?.visited ?? []) visited.add(id);
  const endings = new Set(save.endings);
  for (const id of profile?.endings ?? []) endings.add(id);
  return { visited, endings };
}

/**
 * Whether a special story counts as seen for spoiler-blur purposes: any
 * part visited in this run or the imported profile, or its ending reached.
 * (The caller ORs this with the spoilers setting via `spoilerVisible`.)
 */
export function specialEntrySeen(
  entry: Pick<SpecialEntry, "parts" | "endingId">,
  progress: { visited: ReadonlySet<string>; endings: ReadonlySet<string> },
): boolean {
  if (entry.parts.some((p) => progress.visited.has(p))) return true;
  return entry.endingId !== undefined && progress.endings.has(entry.endingId);
}
