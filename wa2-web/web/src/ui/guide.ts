// Guide screen: per-ending choice walkthroughs.
//
// Layout follows the classic Saiga-room style the player asked for: one
// section per ending (in the data's recommended order), the ending title
// on top, then the choices to make in play order going down — dated like
// the in-game calendar, with ◆ save-point suggestions where routes branch.
// There is no blur and no hiding here: the list only spoils anything if
// you read ahead of your current date, exactly like the reference sites,
// and each row is marked when your saved pick already matches it.
//
// Pick sequences (`GUIDE_ROUTES`) are engine-verified: every sequence was
// played through the shipped Router + cfg on the real corpus and reached
// its ending (see engine/playthrough.test.ts routes, whose gating picks
// match endings.json's unlock chains; the shared Closing prefix and the
// Coda Setsuna/NORMAL sequences additionally match the Saiga walkthrough
// and were verified the same way). The corpus-gated test at the bottom of
// guide.test.ts replays every GUIDE_ROUTES sequence through the Router so
// the table cannot silently drift. Option *wording* is not copied from
// flow.json at render time: it is resolved from the loaded scenarios
// (the active translation), falling back to flow.json only when a script
// is absent, so the guide always quotes the choices as the player sees
// them in their translation.

import type { FlowData, SaveData, Scenario, SysProfile } from "../engine/types";
import { displayDate, plainText } from "../engine/text";
import { optionSeen } from "./flowchart";
import { t } from "./i18n";

export interface GuideData {
  endings: {
    id: string;
    chapter: string;
    name: string;
    unlock: string;
    epilogue?: boolean;
    status: string;
    gates?: string;
  }[];
  recommended_order?: string[];
}

/** Ending ids the guide marks as seen: this run's set unioned with the
 * global profile (an imported `Sys.sav`). */
export function guideEndings(save: SaveData, profile?: SysProfile | null): Set<string> {
  const got = new Set(save.endings);
  for (const id of profile?.endings ?? []) got.add(id);
  return got;
}

/** Whether a choice option's text may be shown: chosen in this run, seen in
 * an imported choice bitmask, or spoilers are on. */
export function guideOptionSeen(
  save: SaveData,
  profile: SysProfile | null | undefined,
  nodeId: string,
  n: number,
  spoiler: boolean,
): boolean {
  return optionSeen(save, profile, nodeId, n, spoiler);
}

export interface GuideRoute {
  ending: string;
  /** [flow node id, option n] pairs in the order the player meets them. */
  picks: readonly (readonly [string, number])[];
  /** One-line prerequisite note shown under the ending title. */
  note?: string;
}

/** Suggested save points, by flow node id (shown before that node's pick). */
export const GUIDE_SAVES: Record<string, string> = {
  "2003-242": "Save 1",
  "2009-1618": "Save 2",
  "2013-198": "Save 3",
  "2019-1484": "Save 4",
  "2019-1512": "Save 5",
  "3003-1006": "Save 6",
  "3016-822": "Save 7",
};

// Shared Closing prefix (12/1 pick through the 12/22 pick), verified to
// reach Koharu / Normal1 / Chiaki Normal with the branch picks appended.
const CC_PREFIX: readonly (readonly [string, number])[] = [
  ["2003-242", 2], ["2003-982", 1], ["2004-66", 2], ["2005-389", 1],
  ["2007-231", 2], ["2009-1618", 1], ["2011-182", 2], ["2013-198", 1],
  ["2014-271", 1], ["2015-351", 1], ["2016-467", 2], ["2017-239", 1],
  ["2018-548", 2],
];

export const GUIDE_ROUTES: GuideRoute[] = [
  {
    ending: "ic-end", picks: [],
    note: "No choices. Play to the end — the Closing Chapter starts automatically.",
  },
  {
    ending: "cc-koharu",
    picks: [...CC_PREFIX, ["2019-1484", 3], ["2019-1512", 1]],
  },
  {
    ending: "cc-normal1",
    picks: [...CC_PREFIX, ["2019-1484", 3], ["2019-1512", 2]],
    note: "Branch at Save 5, then continue with the second ending from there.",
  },
  {
    ending: "cc-chiaki-normal",
    picks: [...CC_PREFIX, ["2019-1484", 1]],
    note: "Clear this once before Chiaki's True End unlocks.",
  },
  {
    ending: "cc-mari",
    picks: [
      ["2003-242", 2], ["2003-982", 2], ["2004-66", 2], ["2005-389", 2],
      ["2007-231", 2], ["2009-1618", 2], ["2011-182", 2], ["2013-198", 2],
      ["2014-271", 2], ["2015-351", 2], ["2016-467", 1], ["2017-239", 2],
      ["2018-548", 1], ["2019-1484", 2], ["2503-126", 2],
    ],
  },
  {
    ending: "cc-chiaki-true",
    picks: [
      ["2003-242", 1], ["2003-982", 2], ["2004-66", 1], ["2005-389", 2],
      ["2007-231", 1], ["2009-1618", 2], ["2011-182", 1], ["2013-198", 1],
      ["2014-271", 1], ["2015-351", 2], ["2016-467", 2], ["2017-239", 1],
      ["2018-548", 1], ["2019-1484", 1],
    ],
    note: "Requires the Chiaki Normal End cleared once (the 12/1 pick unlocks).",
  },
  {
    ending: "cc-setsuna",
    picks: [
      ["2003-242", 2], ["2003-982", 1], ["2004-66", 2], ["2005-389", 1],
      ["2007-231", 2], ["2009-1618", 2], ["2011-182", 1], ["2013-198", 1],
      ["2014-271", 2], ["2015-351", 1], ["2016-467", 1], ["2017-239", 1],
      ["2018-548", 1], ["2019-1484", 3], ["2019-1512", 2], ["2024-84", 2],
    ],
    note: "After this ending the Coda starts automatically.",
  },
  {
    ending: "coda-normal",
    picks: [
      ["3003-1006", 1], ["3005-186", 1], ["3009-1347", 2], ["3009-1474", 2],
      ["3012-605", 2], ["3012-950", 1], ["3013-747", 2], ["3013-801", 2],
      ["3016-822", 2], ["3016-859", 1],
    ],
    note: "From the Setsuna Closing End (the Coda starts automatically).",
  },
  {
    ending: "coda-cheating",
    picks: [
      ["3003-1006", 2], ["3005-186", 2], ["3005-256", 1], ["3005-265", 2],
      ["3009-1347", 2], ["3009-1474", 1], ["3012-605", 2], ["3012-950", 1],
      ["3013-747", 2], ["3013-801", 1], ["3013-1843", 2], ["3014-376", 1],
      ["3016-822", 1], ["3904-386", 1],
    ],
    note: "From the Setsuna Closing End. The last two picks are the branch at Save 7.",
  },
  {
    ending: "coda-kazusa-true",
    picks: [
      ["3003-1006", 2], ["3005-186", 2], ["3005-256", 1], ["3005-265", 2],
      ["3009-1347", 2], ["3009-1474", 1], ["3012-605", 2], ["3012-950", 1],
      ["3013-747", 2], ["3013-801", 1], ["3013-1843", 2], ["3014-376", 1],
      ["3016-822", 2], ["3016-859", 2],
    ],
    note: "From the Setsuna Closing End.",
  },
  {
    ending: "coda-setsuna-true",
    picks: [
      ["3003-1006", 1], ["3005-186", 2], ["3005-256", 2], ["3009-1347", 1],
      ["3012-605", 1], ["3012-950", 2], ["3013-747", 1], ["3013-1843", 1],
      ["3014-376", 2], ["3016-822", 2], ["3016-859", 1],
    ],
    note: "From the Setsuna Closing End.",
  },
  {
    ending: "extra-fugutaiten", picks: [],
    note: "No choices. Unlocked by clearing the Cheating End; open it from Special contents.",
  },
];

const ROUTE_BY_ENDING = new Map(GUIDE_ROUTES.map((r) => [r.ending, r]));

export interface GuideOptions {
  /** Global progress from an imported `Sys.sav` (endings + seen choices). */
  profile?: SysProfile | null;
  /** Dev mode: show the raw flow annotation (`12/24 ROUTER`) instead of
   * the clean story date the player should read. */
  dev?: boolean;
  /** Loaded scenarios (active translation) for option wording. Option text
   * is read from these so the guide quotes the player's own translation;
   * `flow.json` text is only a fallback for absent scripts. */
  scenarios?: ReadonlyMap<string, Scenario>;
}

/**
 * Option wording as the player sees it: from the loaded scenario at the
 * node's engine anchor when available, else the flow.json text.
 */
export function guideOptionText(
  scenarios: ReadonlyMap<string, Scenario> | undefined,
  node: FlowData["nodes"][number],
  n: number,
): string {
  const fallback = node.options.find((o) => o.n === n)?.text ?? "";
  const script = scenarios?.get(node.engine.script);
  const ev = script?.events[node.engine.event];
  if (ev?.t === "choice") {
    const opt = ev.options.find((o) => o.n === n);
    if (opt) return plainText(opt.text);
  }
  return plainText(fallback);
}

export function renderGuide(
  el: HTMLElement,
  flow: FlowData,
  guide: GuideData,
  save: SaveData,
  spoiler: boolean,
  onBack: () => void,
  /** Profile and dev flag. A bare `SysProfile` is still accepted so older
   * callers (and tests) keep working. */
  options: GuideOptions | SysProfile | null = null,
): void {
  // The walkthrough layout needs no spoiler hiding or blur: sections are
  // read top-to-bottom and choices only mean anything at their date. The
  // parameter stays for caller compatibility (Settings still passes it;
  // the flowchart and Special contents are where it takes effect).
  void spoiler;
  const opts: GuideOptions = options && "version" in options
    ? { profile: options as SysProfile }
    : (options as GuideOptions | null) ?? {};
  const profile = opts.profile ?? null;
  const dev = !!opts.dev;
  const scenarios = opts.scenarios;
  const gotEndings = guideEndings(save, profile);
  const nodeById = new Map(flow.nodes.map((n) => [n.id, n]));

  // Sections follow the data's recommended order; any ending the order
  // does not mention keeps its data position at the end.
  const byId = new Map(guide.endings.map((e) => [e.id, e]));
  const ordered: GuideData["endings"] = [];
  for (const id of guide.recommended_order ?? []) {
    const e = byId.get(id);
    if (e) { ordered.push(e); byId.delete(id); }
  }
  for (const e of byId.values()) ordered.push(e);

  let html = `<div class="screen-nav"><button type="button" class="screen-return" data-screen-return>${escapeHtml(t("back"))}</button></div><header class="screen-head"><div><h2>${escapeHtml(t("menuGuide"))}</h2>
    <p class="screen-sub">Follow the choices in order, top to bottom, for the
    ending you want. Dates match the in-game calendar and ◆ marks a
    suggested save point. Option wording follows the translation you
    loaded, and rows you have already picked are marked.</p></div></header>`;

  // Nav links are built from the sections actually rendered below, so the
  // links can never point at a missing anchor (no #guide-order dead link
  // when there is no recommended order, and no empty nav at all when the
  // guide data has no endings).
  if (ordered.length > 0) {
    html += `<nav class="guide-nav" aria-label="Guide endings">`
      + ordered.map((e) => `<a href="#guide-route-${escapeHtml(e.id)}">${escapeHtml(e.name)}</a>`).join("")
      + `</nav>`;
  }

  for (const e of ordered) {
    const got = gotEndings.has(e.id);
    const badgeCls = e.status === "EXPERT_SOURCED" ? "ok" : "warn";
    const badgeTitle = e.status === "EXPERT_SOURCED"
      ? t("guideConsensus")
      : t("guideNeedsVerify");
    html += `<section class="guide-route" id="guide-route-${escapeHtml(e.id)}">`;
    html += `<h3>${escapeHtml(e.name)}${got ? ` <span class="badge ok">${escapeHtml(t("guideSeen"))}</span>` : ""} `
      + `<span class="badge ${badgeCls}" title="${escapeHtml(badgeTitle)}">${escapeHtml(e.status === "EXPERT_SOURCED" ? t("guideSourced") : t("guideUnverified"))}</span></h3>`;
    const route = ROUTE_BY_ENDING.get(e.id);
    const rows: string[] = [];
    if (route) {
      if (route.note) html += `<p class="guide-note">${escapeHtml(route.note)}</p>`;
      for (const [nodeId, n] of route.picks) {
        const node = nodeById.get(nodeId);
        if (!node) continue;
        const saveMark = GUIDE_SAVES[nodeId];
        if (saveMark) rows.push(`<li class="guide-save">◆ ${saveMark}</li>`);
        const date = displayDate(node.date, dev);
        const text = guideOptionText(scenarios, node, n);
        if (!text) continue;
        const mine = save.picks[nodeId];
        const mark = mine === n
          ? ' <span class="badge ok">picked</span>'
          : mine !== undefined
            ? ' <span class="badge warn">different pick saved</span>'
            : "";
        rows.push(`<li class="guide-pick${mine === n ? " picked" : ""}">`
          + `${date ? `<span class="date">${escapeHtml(date)}</span> ` : ""}`
          + `<b>${n}.</b> ${escapeHtml(text)}${mark}</li>`);
      }
      if (rows.length === 0 && route.picks.length === 0 && !route.note) {
        html += `<p class="dim">No choices on this route.</p>`;
      }
    } else {
      // Ending without a curated route table: keep its unlock line as a
      // fallback note rather than dropping the ending from the guide.
      html += `<p class="guide-note dim">${escapeHtml(e.unlock)}</p>`;
    }
    if (rows.length > 0) html += `<ol class="guide-picks">${rows.join("")}</ol>`;
    html += `</section>`;
  }

  html += `<button class="back" data-back>← Back</button>`;
  el.innerHTML = html;
  el.querySelector("[data-back]")?.addEventListener("click", onBack);
  // In-page nav: scroll without pushing `#guide-*` onto browser history
  // (the href stays as a no-JS fallback).
  el.querySelectorAll(".guide-nav a").forEach((a) => {
    a.addEventListener("click", (ev) => {
      const id = a.getAttribute("href")?.slice(1);
      // Match by id property instead of interpolating into a CSS selector.
      const target = id
        ? Array.from(el.querySelectorAll("section.guide-route")).find((s) => s.id === id) ?? null
        : null;
      if (!target) return;
      ev.preventDefault();
      const reduce = typeof window !== "undefined"
        && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      target.scrollIntoView({ block: "start", behavior: reduce ? "auto" : "smooth" });
    });
  });
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
