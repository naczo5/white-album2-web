import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { detectBrowserUiLang, detectUiLang, placeholdersOf, setUiLang, t, tr, UI_LANGS, type UiKey } from "./i18n";

describe("ui/i18n", () => {
  it("exposes English, Japanese, and Simplified Chinese UI languages", () => {
    expect(UI_LANGS.map((l) => l.id)).toEqual(["en", "ja", "zh-CN"]);
  });

  it("translates core UI keys across all three languages", () => {
    const keys: UiKey[] = [
      "menuContinue",
      "menuSettings",
      "settingsLanguageGroup",
      "settingsUiLang",
      "txModalTitle",
    ];
    for (const lang of UI_LANGS) {
      for (const k of keys) {
        const val = tr(lang.id, k);
        expect(typeof val).toBe("string");
        expect(val.length).toBeGreaterThan(0);
      }
    }
    expect(tr("ja", "settingsUiLang")).toBe("インターフェース言語");
    expect(tr("zh-CN", "settingsUiLang")).toBe("界面语言");
  });

  it("interpolates {name} placeholders", () => {
    expect(tr("en", "warnDataIncomplete", { n: 3, list: "1001, 1002" }))
      .toContain("3 scripts failed");
    expect(tr("en", "cps", { n: 40 })).toBe("40/s");
  });

  it("uses the language set with setUiLang", () => {
    const prev = t("menuSettings");
    setUiLang("ja");
    expect(t("menuSettings")).toBe("設定");
    setUiLang("zh-CN");
    expect(t("menuSettings")).toBe("设置");
    setUiLang("en");
    expect(t("menuSettings")).toBe(prev);
  });

  it.each([
    ["partSlots", "slot", "slots"],
    ["corruptEntry", "corrupt entry", "corrupt entries"],
    ["profileStatMovies", "movie", "movies"],
    ["profileStatEndings", "ending", "endings"],
    ["profileStatMusic", "music track", "music tracks"],
    ["partNative", "imported PC save", "imported PC saves"],
    ["skippedFiles", "file skipped", "files skipped"],
    ["partRead", "read line", "read lines"],
  ] as const)("uses the correct English count form for %s", (key, one, many) => {
    expect(tr("en", key, { n: 1 })).toBe("1 " + one);
    expect(tr("en", key, { n: "1" })).toBe("1 " + one);
    expect(tr("en", key, { n: 0 })).toBe("0 " + many);
    expect(tr("en", key, { n: 2 })).toBe("2 " + many);
  });

  it("interpolates the last-backup timestamp (the placeholder is {when})", () => {
    // Regression: the dictionary used `{t}` while the Saves screen passed
    // `when`, so every language rendered a literal "{t}".
    expect(tr("en", "lastBackup", { when: "2027-01-14 15:30" }))
      .toBe("Last backup: 2027-01-14 15:30");
    expect(tr("ja", "lastBackup", { when: "2027-01-14 15:30" }))
      .toBe("前回のバックアップ: 2027-01-14 15:30");
    expect(tr("zh-CN", "lastBackup", { when: "2027-01-14 15:30" }))
      .toBe("上次备份：2027-01-14 15:30");
  });

  it("maps browser locales to supported UI languages", () => {
    expect(detectUiLang("ja-JP")).toBe("ja");
    expect(detectUiLang("ja")).toBe("ja");
    expect(detectUiLang("zh-CN")).toBe("zh-CN");
    expect(detectUiLang("zh-TW")).toBe("zh-CN");
    expect(detectUiLang("fr-FR")).toBe("en");
    expect(detectUiLang(null)).toBe("en");
    // `navigator.languages` is an ordered preference list: a secondary
    // preference still beats falling back to English.
    expect(detectUiLang(["fr-FR", "ja-JP", "en-US"])).toBe("ja");
    expect(detectUiLang(["de-DE", "zh-Hant-TW"])).toBe("zh-CN");
    expect(detectUiLang([])).toBe("en");
  });

  it("falls back to navigator.language when navigator.languages is empty or missing", () => {
    expect(detectBrowserUiLang({ languages: [], language: "ja-JP" })).toBe("ja");
    expect(detectBrowserUiLang({ languages: undefined, language: "zh-CN" })).toBe("zh-CN");
    expect(detectBrowserUiLang({ languages: ["fr-FR", "ja-JP"], language: "en-US" })).toBe("ja");
    expect(detectBrowserUiLang(null)).toBe("en");
  });

  it("passes every placeholder the dictionary expects at each call site", () => {
    // The parity test above cannot see this: a call site and its entry can
    // disagree on a parameter NAME ({when} vs {t}), which renders a literal
    // placeholder to the player. Scan the sources for literal-key calls.
    const root = fileURLToPath(new URL("../", import.meta.url));
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, entry.name);
        if (entry.isDirectory()) walk(p);
        else if (entry.name.endsWith(".ts")
          && !entry.name.endsWith(".test.ts")
          && entry.name !== "i18n.ts") files.push(p);
      }
    };
    walk(root);

    /** Text between the parentheses of the call whose "(" is at `open`. */
    const argsAt = (src: string, open: number): string => {
      let depth = 0;
      for (let i = open; i < src.length; i++) {
        if (src[i] === "(") depth++;
        else if (src[i] === ")" && --depth === 0) return src.slice(open + 1, i);
      }
      return src.slice(open + 1);
    };

    const problems: string[] = [];
    for (const file of files) {
      const src = readFileSync(file, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      for (const m of src.matchAll(/\bt\(/g)) {
        const args = argsAt(src, m.index! + m[0].length - 1);
        const key = /^\s*"(\w+)"/.exec(args)?.[1];
        if (!key) continue; // non-literal key: checked by the type system
        let needed: string[];
        try {
          needed = placeholdersOf(key as UiKey);
        } catch {
          continue; // a plain string, not a key
        }
        const missing = needed.filter((name) => {
          // Match object property keys (`{ name: ... }` or shorthand `{ name, ... }`)
          // rather than any matching identifier elsewhere in the call expression.
          const keyRe = new RegExp(`(?:^|[{,\\s])${name}\\s*(?::|[,}])`);
          return !keyRe.test(args);
        });
        if (missing.length > 0) {
          problems.push(`${relative(root, file)}: t("${key}") is missing ${missing.join(", ")}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it("keeps every language dictionary exhaustive (compile-time + spot checks)", () => {
    // Record<UiKey, string> makes a missing key a compile error; spot-check
    // a late key so a dropped entry cannot slip through silently.
    for (const lang of UI_LANGS) {
      expect(tr(lang.id, "tJapaneseSaves").length).toBeGreaterThan(3);
      expect(tr(lang.id, "ctlMenus").length).toBeGreaterThan(1);
    }
  });

  it("keeps {placeholder} names identical across EN, JA, and ZH-CN", () => {
    const src = readFileSync(fileURLToPath(new URL("./i18n.ts", import.meta.url)), "utf8");
    const enBlock = /const EN = \{([\s\S]*?)\n\} as const;/.exec(src)?.[1] ?? "";
    const keys = [...enBlock.matchAll(/^  (\w+):/gm)].map((m) => m[1] as UiKey);
    expect(keys.length).toBeGreaterThan(200);
    const mismatches: string[] = [];
    const ph = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(",");
    for (const key of keys) {
      const want = ph(tr("en", key));
      for (const lang of ["ja", "zh-CN"] as const) {
        const got = ph(tr(lang, key));
        if (got !== want) mismatches.push(`${lang}.${key}: expected {${want}}, got {${got}}`);
      }
    }
    expect(mismatches).toEqual([]);
  });
});
