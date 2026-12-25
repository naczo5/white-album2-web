// Extras screen: CG gallery, music player and scene replay.
//
// Everything here is BYOA-driven: the gallery rows, scene slots and unlock
// bands come from the committed `Sys.sav` slot table / imported profile, never
// from game text. Locked entries deliberately carry no image URL, CG id or
// script id in the DOM so a menu screenshot cannot spoil a scene.

import { t } from "./i18n";
import { bgmTrackUrl, imageUrl, movieUrl, type MovieQuality } from "../engine/assets";
import type { SysProfile, SysSlotsTable } from "../engine/types";

export type SceneSlot = NonNullable<SysSlotsTable["sceneSlots"]>[number];

export interface MovieSlot {
  id: string;
  title: string;
  slot: number;
  flag: number;
  chapter: "Intro" | "Closing" | "Coda";
}

/** Native Extra -> Movie gallery catalogue (Region C flags 200..224 + (4,193)). */
export const MOVIE_SLOTS: readonly MovieSlot[] = [
  { id: "mv00", title: "Title OP", slot: 0, flag: 200, chapter: "Intro" },
  { id: "mv01", title: "Opening (Introductory Chapter)", slot: 1, flag: 201, chapter: "Intro" },
  { id: "mv02", title: "Todokanai Koi (Live)", slot: 2, flag: 202, chapter: "Intro" },
  { id: "mv07", title: "Airport Departure I", slot: 7, flag: 207, chapter: "Intro" },
  { id: "mv08", title: "Airport Departure II", slot: 8, flag: 208, chapter: "Intro" },
  { id: "mv09", title: "Airport Departure III", slot: 9, flag: 209, chapter: "Intro" },
  { id: "mv10", title: "Opening (Closing Chapter)", slot: 10, flag: 210, chapter: "Closing" },
  { id: "mv11", title: "Closing Chapter ED (Setsuna)", slot: 12, flag: 212, chapter: "Closing" },
  { id: "mv12", title: "Closing Chapter ED (Koharu)", slot: 13, flag: 213, chapter: "Closing" },
  { id: "mv13", title: "Closing Chapter ED (Chiaki)", slot: 13, flag: 213, chapter: "Closing" },
  { id: "mv14", title: "Closing Chapter ED (Mari)", slot: 13, flag: 213, chapter: "Closing" },
  { id: "mv20", title: "Opening (Coda)", slot: 20, flag: 220, chapter: "Coda" },
  { id: "mv24", title: "Coda ED (normal/good)", slot: 21, flag: 221, chapter: "Coda" },
  { id: "mv22", title: "Coda ED (Kazusa True)", slot: 22, flag: 222, chapter: "Coda" },
  { id: "mv23", title: "Coda ED (Setsuna True)", slot: 23, flag: 223, chapter: "Coda" },
  { id: "mv21", title: "Coda ED (After Story)", slot: 24, flag: 224, chapter: "Coda" },
];

export function movieUnlocked(movie: MovieSlot, profile: SysProfile | null): boolean {
  if (!profile) return false;
  const movies = profile.movies ?? [];
  // Legacy Sys.sav profiles used movies[0] for slot 80 rather than movie flag 200.
  if ((movie.slot > 0 && movies.includes(movie.slot)) || movies.includes(movie.flag)) return true;
  const gameFlag = profile.gameFlags?.[String(movie.flag)];
  return typeof gameFlag === "number" && gameFlag !== 0;
}

/** `SysProfile.music` stores the track id (`slot - 100`, 1..99); the Region C
 * flag band is 101..199. Accept both forms when matching an imported profile,
 * and label the row with the real `BGM_%03d` track number. */
export const MUSIC_BAND_FIRST = 101;
/** Documented unlock band (PARSING: ~101..174; 175..199 are not used by
 * the shipped BGM set). The menu labels the real BGM file number (1..74). */
export const MUSIC_BAND_LAST = 174;

export function musicBandIds(): number[] {
  const out: number[] = [];
  for (let band = MUSIC_BAND_FIRST; band <= MUSIC_BAND_LAST; band++) out.push(band);
  return out;
}

/** Actual BGM file number for a menu band slot (`BGM_%03d`). */
export function musicBandTrack(band: number): number {
  return band - 100;
}

export function musicUnlocked(music: Iterable<number>, band: number): boolean {
  const track = musicBandTrack(band);
  for (const id of music) {
    if (id === band || id === track) return true;
  }
  return false;
}

/** Normalize a gallery/Region B id to its CG number (`part * 1e6 + cgId`). */
export function normalizeCgId(id: number): number {
  return id % 1_000_000;
}

/** A CG id is unlocked when the profile contains it either as a raw Region B
 * index (`part * 1_000_000 + cgId`) or as the bare CG number. */
export function cgIdUnlocked(cgIds: Iterable<number>, id: number): boolean {
  if (!Number.isFinite(id) || id === 0) return false;
  const want = normalizeCgId(id);
  for (const value of cgIds) {
    if (!Number.isFinite(value) || value === 0) continue;
    if (value === id || normalizeCgId(value) === want) return true;
  }
  return false;
}

export function cgRowUnlocked(row: readonly number[], cgIds: Iterable<number>): boolean {
  return row.some((id) => id !== 0 && cgIdUnlocked(cgIds, id));
}

/** Row-level gallery count: a row is unlocked when any of its ten cells is. */
export function countCgRows(
  cgRows: readonly (readonly number[])[],
  cgIds: Iterable<number>,
): { unlocked: number; total: number } {
  const have = new Set<number>();
  for (const value of cgIds) {
    if (!Number.isFinite(value) || value === 0) continue;
    have.add(normalizeCgId(value));
  }
  let unlocked = 0;
  for (const row of cgRows) {
    if (row.some((id) => id !== 0 && (have.has(id) || have.has(normalizeCgId(id))))) unlocked++;
  }
  return { unlocked, total: cgRows.length };
}

/** Native replay access depends on its scene flag and installed content. */
export function sceneUnlocked(
  scene: SceneSlot, profile: SysProfile | null, introAvailable = true,
): boolean {
  if (!profile || (scene.chapter === 0 && !introAvailable)) return false;
  const ero = profile.ero ?? [];
  if (ero.includes(scene.flag - 300) || ero.includes(scene.flag)) return true;
  const gameFlag = profile.gameFlags?.[String(scene.flag)];
  return typeof gameFlag === "number" && gameFlag !== 0;
}

/** Chapter band for a CG id: intro assets live under `ic/`, closing and coda
 * ids follow the same 10/20/30 family prefixes as script ids. */
export function cgChapter(id: number): string {
  const n = normalizeCgId(id);
  const prefix = Math.floor(n / 10_000);
  if (prefix === 10) return "intro";
  if (prefix >= 20 && prefix <= 29) return "closing";
  if (prefix >= 30 && prefix <= 59) return "coda";
  return "special";
}

export interface CgImageCandidate {
  file: string;
  chapter: string;
}

/** Image candidates for one CG: `v%06d.tga` then `h%06d.tga` (the two engine
 * CG forms), then the same pair under `ic/` for intro assets. */
export function cgImageCandidates(id: number): CgImageCandidate[] {
  const num = String(normalizeCgId(id)).padStart(6, "0");
  const chapter = cgChapter(id);
  const chapters = chapter === "intro" ? ["intro"] : [chapter, "intro"];
  const out: CgImageCandidate[] = [];
  for (const ch of chapters) {
    out.push({ file: `v${num}.tga`, chapter: ch });
    out.push({ file: `h${num}.tga`, chapter: ch });
    // The PC release also ships 124 `tv%06d.tga` CGs (no current gallery row
    // is tv-only, but a BYOA pack may provide one).
    out.push({ file: `tv${num}.tga`, chapter: ch });
  }
  return out;
}

export function resolveCgImage(
  id: number,
  resolve: (file: string, chapter?: string) => string | null = imageUrl,
): string | null {
  for (const candidate of cgImageCandidates(id)) {
    const url = resolve(candidate.file, candidate.chapter);
    if (url) return url;
  }
  return null;
}

// ---- Shared menu preview audio ------------------------------------------
// One element for the extras music player and the backlog voice replay:
// opening a second preview always stops the first one. The caller owns the
// visible button state through the optional `onStop` hook (fired on stop and
// when a non-looping clip reaches its end).

let previewEl: HTMLAudioElement | null = null;
let previewUrl: string | null = null;
let previewStop: (() => void) | null = null;

export function previewPlayingUrl(): string | null {
  return previewUrl;
}

export interface PreviewOptions {
  loop?: boolean;
  /** Called when playback stops, changes or ends. */
  onStop?: () => void;
}

export function playPreviewAudio(url: string, volume: number, opts: PreviewOptions = {}): void {
  stopPreviewAudio();
  if (typeof Audio === "undefined") return;
  if (!previewEl) {
    previewEl = new Audio();
    previewEl.preload = "auto";
    previewEl.addEventListener("ended", () => {
      if (!previewEl || previewEl.loop) return;
      const hook = previewStop;
      previewUrl = null;
      previewStop = null;
      hook?.();
    });
  }
  previewUrl = url;
  previewStop = opts.onStop ?? null;
  previewEl.loop = opts.loop === true;
  previewEl.src = url;
  previewEl.volume = Math.max(0, Math.min(1, volume));
  previewEl.play().catch(() => stopPreviewAudio());
}

export function stopPreviewAudio(): void {
  const el = previewEl;
  const hook = previewStop;
  previewUrl = null;
  previewStop = null;
  if (el) {
    el.pause();
    el.removeAttribute("src");
    el.load();
  }
  hook?.();
}

// ---- Extras screen ------------------------------------------------------

export type ExtraTab = "cg" | "music" | "movies" | "scenes";

let activeTab: ExtraTab = "cg";

export interface ExtrasHooks {
  profile: SysProfile | null;
  cgRows: readonly (readonly number[])[];
  /** Optional H-scene replay table; absent hides the Scenes tab. */
  sceneSlots?: readonly SceneSlot[];
  replayAvailable?(scene: SceneSlot): boolean;
  introAvailable?: boolean;
  settings: { dev: boolean; bgmVol: number; movieQuality?: MovieQuality };
  onReplay(scene: SceneSlot, replayMode: number): void;
  onPlayMovie?(movie: MovieSlot): void;
}

export function renderExtras(el: HTMLElement, h: ExtrasHooks): void {
  closeGalleryOverlay();
  stopPreviewAudio();
  const scenes = h.sceneSlots ?? [];
  const hasScenes = scenes.length > 0;
  if (activeTab === "scenes" && !hasScenes) activeTab = "cg";

  const counts = countCgRows(h.cgRows, h.profile?.cg ?? []);
  const music = h.profile?.music ?? [];
  let musicCount = 0;
  for (const band of musicBandIds()) if (musicUnlocked(music, band)) musicCount++;
  let movieCount = 0;
  for (const mv of MOVIE_SLOTS) if (movieUnlocked(mv, h.profile)) movieCount++;
  let sceneCount = 0;
  for (const scene of scenes) if (sceneUnlocked(scene, h.profile, h.introAvailable)) sceneCount++;

  el.innerHTML = `<div class="extras-tabs" role="tablist" aria-label="${escapeAttr(t("extrasTitle"))}">
    <button type="button" class="extras-tab" role="tab" data-tab="cg" aria-controls="extras-panel"
      aria-selected="${activeTab === "cg"}">${escapeHtml(t("exTabCg"))}<span class="extras-tab-count">${counts.unlocked}/${counts.total}</span></button>
    <button type="button" class="extras-tab" role="tab" data-tab="music" aria-controls="extras-panel"
      aria-selected="${activeTab === "music"}">${escapeHtml(t("exTabMusic"))}<span class="extras-tab-count">${musicCount}/${MUSIC_BAND_LAST - MUSIC_BAND_FIRST + 1}</span></button>
    <button type="button" class="extras-tab" role="tab" data-tab="movies" aria-controls="extras-panel"
      aria-selected="${activeTab === "movies"}">${escapeHtml(t("exTabMovies"))}<span class="extras-tab-count">${movieCount}/${MOVIE_SLOTS.length}</span></button>
    ${hasScenes ? `<button type="button" class="extras-tab" role="tab" data-tab="scenes" aria-controls="extras-panel"
      aria-selected="${activeTab === "scenes"}">${escapeHtml(t("exTabScenes"))}<span class="extras-tab-count">${sceneCount}/${scenes.length}</span></button>` : ""}
  </div>
  <div class="extras-panel" id="extras-panel" role="tabpanel"></div>`;

  const panel = el.querySelector("#extras-panel") as HTMLElement;
  const tabs = [...el.querySelectorAll<HTMLButtonElement>("[data-tab]")];

  const select = (tab: ExtraTab): void => {
    if (tab === activeTab) return;
    stopPreviewAudio();
    activeTab = tab;
    syncTabs();
    renderPanel();
  };
  const syncTabs = (): void => {
    for (const btn of tabs) {
      const on = btn.dataset.tab === activeTab;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-selected", String(on));
      btn.tabIndex = on ? 0 : -1;
    }
  };

  const play = (url: string, opts: PreviewOptions = {}): void => {
    playPreviewAudio(url, h.settings.bgmVol, {
      ...opts,
      onStop: () => {
        opts.onStop?.();
        syncMusicButtons();
      },
    });
  };

  const syncMusicButtons = (): void => {
    panel.querySelectorAll<HTMLButtonElement>("[data-track]").forEach((btn) => {
      const on = previewPlayingUrl() === btn.dataset.url;
      btn.textContent = on ? t("exStop") : t("exPlay");
      btn.setAttribute("aria-pressed", String(on));
      btn.closest(".music-row")?.classList.toggle("playing", on);
    });
  };

  const renderPanel = (): void => {
    if (activeTab === "cg") renderCg();
    else if (activeTab === "music") renderMusic();
    else if (activeTab === "movies") renderMovies();
    else renderScenes();
  };

  const renderMovies = (): void => {
    const quality = h.settings.movieQuality ?? 0;
    const rows = MOVIE_SLOTS.map((mv, i) => {
      const no = String(i + 1).padStart(2, "0");
      if (!movieUnlocked(mv, h.profile)) {
        return `<li class="scene-row locked"><span class="scene-no">${no}</span>
          <span class="scene-name">${escapeHtml(t("exLocked"))}</span></li>`;
      }
      const url = movieUrl(mv.id, quality);
      if (!url) {
        return `<li class="scene-row"><span class="scene-no">${no}</span>
          <span class="scene-name">${escapeHtml(mv.title)}</span><span class="dim">${escapeHtml(t("exAssetMissing"))}</span></li>`;
      }
      const movieChapter = mv.chapter === "Intro" ? t("chIntro") : mv.chapter === "Closing" ? t("chClosing") : mv.chapter === "Coda" ? t("chCoda") : mv.chapter;
      return `<li class="scene-row"><span class="scene-no">${no}</span>
        <button type="button" class="scene-play movie-gallery-play" data-movie="${i}">${escapeHtml(t("exPlayMovie", { title: mv.title }))}</button>
        <span class="scene-meta">${escapeHtml(movieChapter)}</span></li>`;
    }).join("");
    panel.innerHTML = `<p class="extras-count">${escapeHtml(t("exMoviesUnlocked", { a: movieCount, b: MOVIE_SLOTS.length }))}</p>
      <p class="extras-note">${escapeHtml(t("exMoviesNote"))}</p>
      <ol class="scene-list">${rows}</ol>`;
    panel.querySelectorAll<HTMLButtonElement>("[data-movie]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const mv = MOVIE_SLOTS[Number(btn.dataset.movie)];
        if (!mv || !movieUnlocked(mv, h.profile)) return;
        stopPreviewAudio();
        h.onPlayMovie?.(mv);
      });
    });
  };

  const renderCg = (): void => {
    const cgIds = h.profile?.cg ?? [];
    const cells = h.cgRows.map((row, i) => {
      if (!cgRowUnlocked(row, cgIds)) {
        return `<div class="cg-cell locked" data-row="${i}" aria-hidden="true"></div>`;
      }
      const unlockedIds = row.filter((v) => v !== 0 && cgIdUnlocked(cgIds, v));
      let id = unlockedIds[0];
      let url: string | null = null;
      for (const cid of unlockedIds) {
        const candidate = resolveCgImage(cid);
        if (!candidate) continue;
        id = cid;
        url = candidate;
        break;
      }
      if (id === undefined || url === null) {
        return `<div class="cg-cell missing" data-row="${i}" title="${escapeAttr(t("exAssetMissing"))}">
          <span aria-hidden="true">—</span></div>`;
      }
      return `<button type="button" class="cg-cell" data-row="${i}" data-cg="${id}"
        data-full="${escapeAttr(url)}" aria-label="CG ${String(i + 1).padStart(3, "0")}">
        <img src="${escapeAttr(url)}" alt="" loading="lazy" decoding="async">
      </button>`;
    }).join("");
    panel.innerHTML = `<p class="extras-count">${escapeHtml(t("exRowsUnlocked", { a: counts.unlocked, b: counts.total }))}</p>
      <p class="extras-note">${escapeHtml(t("exCgNote"))}</p>
      ${h.cgRows.length > 0
        ? `<div class="cg-grid">${cells}</div>`
        : `<p class="dim">${escapeHtml(t("exNoGalleryTable"))}</p>`}`;
    panel.querySelectorAll<HTMLButtonElement>(".cg-cell[data-full]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const url = btn.dataset.full;
        if (!url) return;
        openGalleryOverlay(url, btn.dataset.cg ?? "", btn);
      });
    });
  };

  const renderMusic = (): void => {
    const rows = musicBandIds().map((band) => {
      const track = musicBandTrack(band);
      const no = String(track).padStart(3, "0");
      const label = t("exTrack", { no });
      if (!musicUnlocked(h.profile?.music ?? [], band)) {
        return `<li class="music-row locked"><span class="music-no">${no}</span>
          <span class="music-name">${escapeHtml(label)}</span><span class="dim">${escapeHtml(t("exLocked"))}</span></li>`;
      }
      const url = bgmTrackUrl(track);
      if (!url) {
        return `<li class="music-row"><span class="music-no">${no}</span>
          <span class="music-name">${escapeHtml(label)}</span><span class="dim">${escapeHtml(t("exAssetMissing"))}</span></li>`;
      }
      return `<li class="music-row"><span class="music-no">${no}</span>
        <span class="music-name">${escapeHtml(label)}</span>
        <button type="button" class="track-play" data-track="${track}"
          data-url="${escapeAttr(url)}" aria-pressed="false">${escapeHtml(t("exPlay"))}</button></li>`;
    }).join("");
    panel.innerHTML = `<p class="extras-count">${escapeHtml(t("exTracksUnlocked", { a: musicCount, b: MUSIC_BAND_LAST - MUSIC_BAND_FIRST + 1 }))}</p>
      <p class="extras-note">${escapeHtml(t("exMusicNote"))}</p>
      <ol class="music-list">${rows}</ol>`;
    panel.querySelectorAll<HTMLButtonElement>("[data-track]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const url = btn.dataset.url;
        if (!url) return;
        if (previewPlayingUrl() === url) stopPreviewAudio();
        else play(url, { loop: true });
        syncMusicButtons();
      });
    });
    syncMusicButtons();
  };

  const renderScenes = (): void => {
    const rows = scenes.map((scene, i) => {
      const n = String(i + 1).padStart(2, "0");
      if (!sceneUnlocked(scene, h.profile, h.introAvailable)) {
        return `<li class="scene-row locked"><span class="scene-no">${n}</span>
          <span class="scene-name">${escapeHtml(t("exLocked"))}</span></li>`;
      }
      if (!h.replayAvailable?.(scene)) {
        return `<li class="scene-row"><span class="scene-no">${n}</span>
          <span class="scene-name">${escapeHtml(t("exReplayUnavailable"))}</span></li>`;
      }
      const dev = h.settings.dev ? ` · <code>${escapeHtml(scene.script)}</code>` : "";
      return `<li class="scene-row"><span class="scene-no">${n}</span>
        <button type="button" class="scene-play" data-scene="${i}">${escapeHtml(t("exPlayScene", { n }))}</button>
        <span class="scene-meta">${escapeHtml(t("exSceneMeta", { cg: scene.cg, ch: scene.chapter + 1 }))}${dev}</span></li>`;
    }).join("");
    panel.innerHTML = `<p class="extras-warning">${escapeHtml(t("exReplayWarning"))}</p>
      <p class="extras-note">${escapeHtml(t("exReplayNote"))}</p>
      <ol class="scene-list">${rows}</ol>`;
    panel.querySelectorAll<HTMLButtonElement>("[data-scene]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const scene = scenes[Number(btn.dataset.scene)];
        if (!scene || !sceneUnlocked(scene, h.profile, h.introAvailable) || !h.replayAvailable?.(scene)) return;
        if (!Number.isInteger(scene.replay) || scene.replay < 1 || scene.replay > 24) return;
        stopPreviewAudio();
        h.onReplay(scene, scene.replay);
      });
    });
  };

  for (const btn of tabs) {
    btn.addEventListener("click", () => select(btn.dataset.tab as ExtraTab));
    btn.addEventListener("keydown", (e) => {
      // Arrow-key tab switching mirrors the native tablist convention.
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      const i = tabs.indexOf(btn);
      const next = tabs[(i + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length];
      if (next) {
        next.focus();
        select(next.dataset.tab as ExtraTab);
      }
    });
  }
  syncTabs();
  renderPanel();
}

// ---- Full-size CG overlay ----------------------------------------------

let closeOverlay: (() => void) | null = null;

export function closeGalleryOverlay(): void {
  closeOverlay?.();
}

function openGalleryOverlay(url: string, cg: string, opener: HTMLElement): void {
  closeGalleryOverlay();
  const overlay = document.createElement("div");
  overlay.className = "cg-overlay";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-label", cg ? `CG ${cg}` : t("cgPreview"));
  overlay.innerHTML = `<button type="button" class="cg-overlay-close" aria-label="${escapeAttr(t("close"))}">×</button>
    <img src="${escapeAttr(url)}" alt="">`;
  const closeBtn = overlay.querySelector(".cg-overlay-close") as HTMLButtonElement;
  const img = overlay.querySelector("img") as HTMLImageElement;

  const close = (): void => {
    document.removeEventListener("keydown", onKey, true);
    overlay.remove();
    closeOverlay = null;
    if (opener.isConnected) opener.focus();
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    // The close button is the only focusable node inside the modal; keep
    // Tab from walking into the page behind it.
    if (e.key === "Tab") {
      e.preventDefault();
      closeBtn.focus();
    }
  };
  // Anywhere outside the image closes (the backdrop is the overlay itself).
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) close();
  });
  closeBtn.addEventListener("click", close);
  img.addEventListener("error", () => {
    img.replaceWith(Object.assign(document.createElement("p"), {
      className: "dim cg-overlay-missing",
      textContent: t("galleryMissing"),
    }));
  });
  document.addEventListener("keydown", onKey, true);
  document.body.appendChild(overlay);
  closeOverlay = close;
  closeBtn.focus();
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
