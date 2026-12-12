// PWA client engine: install/display detection, service-worker lifecycle,
// the install prompt, the text-only offline story cache and the screen wake
// lock. Every entry point here is safe to import in node (vitest, SSR): the
// browser APIs are feature-detected at call time, never assumed at import
// time, and no helper throws when they are missing.

/** Cache the service worker and the offline pre-cacher share for story data.
 * Keep in sync with `DATA_CACHE` in `public/sw.js`. */
export const DATA_CACHE_NAME = "wa2-data-v1";

/** Parallel data fetches during a pre-cache pass. 8 keeps mobile radio and
 * host connection limits happy while still finishing ~300 JSON files fast. */
const DEFAULT_CACHE_CONCURRENCY = 8;

/** A waiting worker normally answers `SKIP_WAITING` with `controllerchange`
 * within a few hundred ms. A browser that never fires it must not hang the
 * "update ready" UI, so fall back to a plain reload. */
const CONTROLLER_CHANGE_TIMEOUT_MS = 4000;

function getNavigator(): Navigator | undefined {
  return typeof navigator === "undefined" ? undefined : navigator;
}

function getWindow(): Window | undefined {
  return typeof window === "undefined" ? undefined : window;
}

function getDocument(): Document | undefined {
  return typeof document === "undefined" ? undefined : document;
}

function reloadPage(): void {
  const loc = typeof location === "undefined" ? undefined : location;
  try {
    loc?.reload?.();
  } catch {
    // A reload can be refused mid-teardown; nothing left to do either way.
  }
}

// ---------------------------------------------------------------------------
// Environment / display mode
// ---------------------------------------------------------------------------

/** Installed (standalone) PWA: launched from the home screen rather than a
 * browser tab. Drives the "run in fullscreen" affordance and safe-area CSS. */
export function isStandalone(): boolean {
  const win = getWindow();
  if (win && typeof win.matchMedia === "function") {
    try {
      if (win.matchMedia("(display-mode: standalone)").matches) return true;
    } catch {
      // Very old browsers throw on unsupported media queries; fall through.
    }
  }
  const legacy = getNavigator() as { standalone?: boolean } | undefined;
  return legacy?.standalone === true;
}

/** iOS/iPadOS Safari, which has no `beforeinstallprompt` and therefore needs
 * the manual "Share -> Add to Home Screen" hint. Chrome/Firefox/Edge/Opera on
 * iOS are excluded: their share sheets differ and their UAs say so. */
export function isIosSafari(): boolean {
  const nav = getNavigator();
  if (!nav) return false;
  const ua = nav.userAgent ?? "";
  const platform = (nav as { platform?: string }).platform ?? "";
  const touchPoints = (nav as { maxTouchPoints?: number }).maxTouchPoints ?? 0;
  // iPadOS 13+ reports a desktop "Macintosh" UA; multi-touch is the tell.
  const ipadOsDesktopUa = platform === "MacIntel" && touchPoints > 1;
  const isIos = /iPad|iPhone|iPod/.test(ua) || ipadOsDesktopUa;
  if (!isIos) return false;
  if (/CriOS|FxiOS|EdgiOS|OPiOS/.test(ua)) return false;
  // WKWebView wrappers keep the device UA but drop the "Safari/<version>"
  // token; they cannot add to the home screen, so don't advertise it.
  return /Safari\//.test(ua);
}

/** True when the Fullscreen API can actually take the document fullscreen.
 * Already-standalone windows are excluded: they are fullscreen by definition
 * and calling `requestFullscreen` there only annoys the user. */
export function isFullscreenAvailable(): boolean {
  const doc = getDocument();
  if (!doc || !doc.fullscreenEnabled) return false;
  return !isStandalone();
}

// ---------------------------------------------------------------------------
// Service worker lifecycle
// ---------------------------------------------------------------------------

/** Register `./sw.js` (build output next to `index.html`) and report when a
 * newer build is installed and ready to take over. Registration is production
 * only: a dev server serves unbundled modules and the pre-cache list is a
 * placeholder, so a SW there just poisons the cache.
 *
 * The update is never applied automatically — `applyServiceWorkerUpdate()`
 * waits for the user (mid-scene reloads lose narration state). */
export async function registerServiceWorker(
  onUpdateReady?: () => void,
): Promise<ServiceWorkerRegistration | null> {
  if (!import.meta.env.PROD) return null;
  const nav = getNavigator();
  if (!nav || !("serviceWorker" in nav)) return null;
  const container = nav.serviceWorker;
  if (!container || typeof container.register !== "function") return null;

  let registration: ServiceWorkerRegistration;
  try {
    registration = await container.register("./sw.js");
  } catch {
    // Private mode, insecure origin, quota: the app must still run.
    return null;
  }

  let notified = false;
  const notify = () => {
    if (notified) return;
    notified = true;
    try {
      onUpdateReady?.();
    } catch {
      // A broken UI callback must not break SW bookkeeping.
    }
  };

  const watch = (worker: ServiceWorker | null) => {
    if (!worker) return;
    const check = () => {
      // `installed` + an existing controller means the *new* worker is
      // waiting behind the one running this page.
      if (worker.state === "installed" && container.controller) notify();
    };
    check();
    try {
      worker.addEventListener("statechange", check);
    } catch {
      // Non-conforming worker object (tests/polyfill): the `waiting` check
      // below still catches the common case.
    }
  };

  try {
    registration.addEventListener("updatefound", () => watch(registration.installing));
  } catch {
    // Ignore: an update found before this page loaded is handled next.
  }
  // A worker that started installing before `register()` resolved (or is
  // already waiting from an earlier visit) would be missed by `updatefound`.
  if (registration.installing) watch(registration.installing);
  if (registration.waiting) notify();
  return registration;
}

async function findWaitingWorker(
  container: ServiceWorkerContainer,
): Promise<ServiceWorker | null> {
  try {
    if (typeof container.getRegistration === "function") {
      const registration = await container.getRegistration();
      if (registration?.waiting) return registration.waiting;
    }
  } catch {
    // Fall through to the full list.
  }
  try {
    if (typeof container.getRegistrations === "function") {
      for (const registration of await container.getRegistrations()) {
        if (registration.waiting) return registration.waiting;
      }
    }
  } catch {
    // No registration access at all: treat as "nothing waiting".
  }
  return null;
}

/** Activate a waiting worker (`SKIP_WAITING`) and reload once it controls the
 * page. With no waiting worker the current build is already active, so a plain
 * reload is all that is left. */
export async function applyServiceWorkerUpdate(): Promise<void> {
  const nav = getNavigator();
  const container = nav && "serviceWorker" in nav ? nav.serviceWorker : undefined;
  if (!container) return;

  const waiting = await findWaitingWorker(container);
  if (!waiting) {
    reloadPage();
    return;
  }

  await new Promise<void>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      try {
        container.removeEventListener("controllerchange", onControllerChange);
      } catch {
        // Detached containers (worker terminated) throw here.
      }
      clearTimeout(timer);
      reloadPage();
      resolve();
    };
    const onControllerChange = () => finish();
    try {
      container.addEventListener("controllerchange", onControllerChange);
    } catch {
      // Cannot observe the handover: reload straight away below.
    }
    timer = setTimeout(finish, CONTROLLER_CHANGE_TIMEOUT_MS);
    try {
      waiting.postMessage({ type: "SKIP_WAITING" });
    } catch {
      finish();
    }
  });
}

// ---------------------------------------------------------------------------
// Install prompt
// ---------------------------------------------------------------------------

interface DeferredInstallPrompt {
  prompt: () => Promise<void>;
  userChoice?: Promise<{ outcome?: "accepted" | "dismissed"; platform?: string }>;
  preventDefault?: () => void;
}

let deferredInstallPrompt: DeferredInstallPrompt | null = null;

/** Wire the Chromium install-prompt events. Returns a cleanup function; call
 * it on teardown so a re-mounted UI does not stack listeners. */
export function initInstallPrompt(onChange?: () => void): () => void {
  const win = getWindow();
  if (!win || typeof win.addEventListener !== "function") return () => {};

  const notify = () => {
    try {
      onChange?.();
    } catch {
      // UI callback errors must not detach the prompt bookkeeping.
    }
  };

  const onBeforeInstallPrompt = (event: Event) => {
    const prompt = event as Event & DeferredInstallPrompt;
    // Suppressing the mini-infobar keeps the single prompt for our own button.
    prompt.preventDefault?.();
    deferredInstallPrompt = prompt;
    notify();
  };

  const onAppInstalled = () => {
    deferredInstallPrompt = null;
    notify();
  };

  win.addEventListener("beforeinstallprompt", onBeforeInstallPrompt as EventListener);
  win.addEventListener("appinstalled", onAppInstalled);

  return () => {
    win.removeEventListener("beforeinstallprompt", onBeforeInstallPrompt as EventListener);
    win.removeEventListener("appinstalled", onAppInstalled);
  };
}

/** Whether a deferred prompt is available (Chromium only). */
export function canInstall(): boolean {
  return deferredInstallPrompt !== null;
}

/** Show the native install dialog. `unavailable` means there is no prompt to
 * show (iOS/Safari, already installed, or the browser consumed it). */
export async function promptInstall(): Promise<"accepted" | "dismissed" | "unavailable"> {
  const deferred = deferredInstallPrompt;
  if (!deferred) return "unavailable";
  // The event is single-use; drop it before awaiting so a double tap cannot
  // fire two prompts.
  deferredInstallPrompt = null;
  try {
    await deferred.prompt();
    const choice = await deferred.userChoice;
    return choice?.outcome === "accepted" ? "accepted" : "dismissed";
  } catch {
    return "unavailable";
  }
}

// ---------------------------------------------------------------------------
// Text-only offline story cache
// ---------------------------------------------------------------------------

export interface OfflineCacheProgress {
  done: number;
  total: number;
  cached: number;
  failed: number;
}

export interface OfflineCacheResult {
  total: number;
  cached: number;
  failed: number;
  aborted: boolean;
}

export interface OfflineCacheStats {
  supported: boolean;
  cachedCount: number;
  usageBytes: number | null;
  quotaBytes: number | null;
  persisted: boolean | null;
}

function packPrefix(packBase: string): string {
  const trimmed = packBase.trim().replace(/\/+$/, "");
  return trimmed ? `${trimmed}/` : "";
}

/** Every *text* URL the reader needs to boot a pack offline (scripts, flow,
 * links, timelines, manifest). Media (images/voice/BGM/movies, several GB) is
 * deliberately excluded: only the ~12-16 MB JSON set fits a mobile quota.
 *
 * Mirrors the file layout `ui/data.ts` loads, including the optional
 * `data/translations/<id>/` overlay — the same list the service worker and
 * `loadGameData` use, so a cached URL is always one that would be fetched. */
export function collectStoryDataUrls(
  packBase: string,
  scriptIds: readonly string[],
  overlayTranslation = "",
  opts: { bundled?: boolean } = {},
): string[] {
  const prefix = packPrefix(packBase);
  const ids: string[] = [];
  for (const raw of scriptIds) {
    if (typeof raw !== "string") continue;
    const id = raw.trim();
    if (id) ids.push(id);
  }

  const urls: string[] = [];
  const add = (path: string) => urls.push(`${prefix}${path}`);

  if (opts.bundled === true) {
    // Bundled packs (pack_bundle.py --prune / R2) ship data/bundle.json and
    // prune loose data/scripts/*.json and bundled top-level JSONs. Avoid
    // firing ~265 guaranteed 404s by requesting only the bundle + unbundled sidecars.
    add("data/bundle.json");
    add("data/native-pos.json");
    add("data/captions.json");
    add("data/translations/index.json");
    add("assets/manifest.json");
  } else {
    if (opts.bundled !== false) add("data/bundle.json");
    add("data/native-pos.json");
    add("data/scripts/index.json");
    for (const id of ids) add(`data/scripts/${id}.json`);
    for (const name of [
      "flow", "links", "terminals", "endings", "bgm", "bnr", "voicemap",
      "speakers", "cfg", "luts", "sys-slots", "captions",
    ]) {
      add(`data/${name}.json`);
    }
    add("data/translations/index.json");
    add("assets/manifest.json");
  }

  const overlay = overlayTranslation.trim();
  if (overlay) {
    const base = `data/translations/${overlay}`;
    add(`${base}/scripts/index.json`);
    add(`${base}/flow.json`);
    add(`${base}/speakers.json`);
    add(`${base}/voicemap.json`);
    for (const id of ids) add(`${base}/scripts/${id}.json`);
  }

  return [...new Set(urls)];
}

function getCacheStorage(explicit?: CacheStorage): CacheStorage | undefined {
  if (explicit) return explicit;
  return typeof caches === "undefined" ? undefined : caches;
}

function resolveConcurrency(requested: number | undefined, total: number): number {
  const raw = Math.floor(requested ?? DEFAULT_CACHE_CONCURRENCY);
  const limit = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_CACHE_CONCURRENCY;
  return Math.max(1, Math.min(limit, total));
}

/** Fill `wa2-data-v1` with the story JSON set so the text of the game reads
 * offline. Bounded concurrency, abortable, progress-reporting; a single failed
 * URL never aborts the run. Only complete, same-origin-readable responses are
 * stored, so a 404 or an opaque (no-CORS) body never poisons the cache. */
export async function cacheStoryDataForOffline(
  urls: readonly string[],
  opts: {
    concurrency?: number;
    signal?: AbortSignal;
    onProgress?: (p: OfflineCacheProgress) => void;
    fetchFn?: typeof fetch;
    cachesObj?: CacheStorage;
  } = {},
): Promise<OfflineCacheResult> {
  const list = urls.filter((url) => typeof url === "string" && url.length > 0);
  const total = list.length;
  const result: OfflineCacheResult = { total, cached: 0, failed: 0, aborted: false };
  if (total === 0) return result;

  const fetchFn = opts.fetchFn ?? (typeof fetch === "function" ? fetch : undefined);
  const cachesObj = getCacheStorage(opts.cachesObj);
  // No Cache API (Safari private mode, insecure origin): nothing to store.
  if (!fetchFn || !cachesObj) return result;

  let cache: Cache;
  try {
    cache = await cachesObj.open(DATA_CACHE_NAME);
  } catch {
    return result;
  }

  const signal = opts.signal;
  const isAborted = () => signal?.aborted === true;
  let done = 0;
  let cached = 0;
  let failed = 0;

  const report = () => {
    if (!opts.onProgress) return;
    try {
      opts.onProgress({ done, total, cached, failed });
    } catch {
      // Progress rendering is the caller's problem, not the transfer's.
    }
  };
  report();

  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (isAborted()) {
        result.aborted = true;
        return;
      }
      const index = next++;
      if (index >= total) return;
      const url = list[index]!;
      try {
        const res = await fetchFn(url, signal ? { cache: "reload", signal } : { cache: "reload" });
        if (res.ok && res.status === 200 && res.type !== "opaque") {
          await cache.put(url, res.clone());
          cached += 1;
        } else {
          failed += 1;
        }
      } catch {
        // A cancelled fetch is not a failure; it ends the pass.
        if (isAborted()) {
          result.aborted = true;
          return;
        }
        failed += 1;
      }
      done += 1;
      report();
    }
  };

  await Promise.all(Array.from({ length: resolveConcurrency(opts.concurrency, total) }, worker));
  result.cached = cached;
  result.failed = failed;
  if (isAborted()) result.aborted = true;

  if (!result.aborted && cached > 0) {
    // Ask for persistent storage so an eviction pass does not silently drop
    // the snapshot. Best effort: denial simply means normal eviction rules.
    try {
      await getNavigator()?.storage?.persist?.();
    } catch {
      // Private mode / policy: ignore.
    }
  }

  return result;
}

/** What the offline section of the settings screen shows: entry count plus the
 * browser's own usage/quota estimate (both `null` when unavailable). */
export async function getOfflineCacheStats(
  opts: { cachesObj?: CacheStorage } = {},
): Promise<OfflineCacheStats> {
  const cachesObj = getCacheStorage(opts.cachesObj);
  let cachedCount = 0;
  if (cachesObj) {
    try {
      // `open()` creates the cache as a side effect; only look when it exists.
      if (typeof cachesObj.has !== "function" || (await cachesObj.has(DATA_CACHE_NAME))) {
        const cache = await cachesObj.open(DATA_CACHE_NAME);
        cachedCount = (await cache.keys()).length;
      }
    } catch {
      cachedCount = 0;
    }
  }

  let usageBytes: number | null = null;
  let quotaBytes: number | null = null;
  let persisted: boolean | null = null;
  const storage = getNavigator()?.storage;
  try {
    const estimate = await storage?.estimate?.();
    if (estimate) {
      if (typeof estimate.usage === "number") usageBytes = estimate.usage;
      if (typeof estimate.quota === "number") quotaBytes = estimate.quota;
    }
  } catch {
    // Estimate is optional and can reject in private mode.
  }
  try {
    if (typeof storage?.persisted === "function") persisted = await storage.persisted();
  } catch {
    // Same for the persisted flag.
  }

  return { supported: !!cachesObj, cachedCount, usageBytes, quotaBytes, persisted };
}

/** Drop the offline story cache. `true` when the cache is gone afterwards;
 * `false` when the Cache API is missing or deletion was refused. */
export async function clearOfflineDataCache(
  opts: { cachesObj?: CacheStorage } = {},
): Promise<boolean> {
  const cachesObj = getCacheStorage(opts.cachesObj);
  if (!cachesObj) return false;
  try {
    await cachesObj.delete(DATA_CACHE_NAME);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Screen wake lock
// ---------------------------------------------------------------------------

export interface WakeLockController {
  /** Keep the screen awake while `needed` is true (Auto-play, movie playback),
   * release it when false. Idempotent and safe to call on every render. */
  setActive(needed: boolean): void;
  /** Release the lock and stop reacting to visibility changes. */
  dispose(): void;
}

function isDocumentHidden(): boolean {
  const doc = getDocument();
  if (!doc) return false;
  return doc.visibilityState === "hidden" || doc.hidden === true;
}

/** A screen wake lock kept in sync with playback state. The browser drops the
 * lock on its own when the tab is hidden or the battery runs low, so the
 * sentinel is treated as "possibly gone" and re-requested on visibility. */
export function createWakeLockController(): WakeLockController {
  const doc = getDocument();
  let needed = false;
  let sentinel: WakeLockSentinel | null = null;
  let requesting = false;
  let disposed = false;
  let detachRelease: (() => void) | null = null;

  const release = () => {
    const held = sentinel;
    sentinel = null;
    detachRelease?.();
    detachRelease = null;
    if (!held) return;
    try {
      const pending = held.release();
      if (pending && typeof pending.catch === "function") void pending.catch(() => {});
    } catch {
      // Already released by the browser: nothing to undo.
    }
  };

  const acquire = async () => {
    if (disposed || !needed || requesting || sentinel || isDocumentHidden()) return;
    const wakeLock = getNavigator()?.wakeLock;
    if (!wakeLock || typeof wakeLock.request !== "function") return;
    requesting = true;
    try {
      const held = await wakeLock.request("screen");
      if (!held) return;
      sentinel = held;
      const onReleased = () => {
        if (sentinel === held) sentinel = null;
      };
      held.addEventListener?.("release", onReleased);
      detachRelease = () => held.removeEventListener?.("release", onReleased);
      // Playback may have stopped, or the tab hidden, while we waited.
      if (disposed || !needed || isDocumentHidden()) release();
    } catch {
      // Unsupported (Firefox shipped it late), denied by battery saver, or
      // blocked in an iframe: playback just runs with the screen timer on.
    } finally {
      requesting = false;
    }
  };

  const onVisibilityChange = () => {
    if (isDocumentHidden()) {
      release();
      return;
    }
    if (needed) void acquire();
  };

  doc?.addEventListener?.("visibilitychange", onVisibilityChange);

  return {
    setActive(next: boolean) {
      if (disposed) return;
      needed = next;
      if (!needed) {
        release();
        return;
      }
      void acquire();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      needed = false;
      try {
        doc?.removeEventListener?.("visibilitychange", onVisibilityChange);
      } catch {
        // Detached document: nothing left to unsubscribe from.
      }
      release();
    },
  };
}

let sharedWakeLock: WakeLockController | null = null;

/** Default singleton for callers that do not want to own a controller. */
export function syncWakeLock(needed: boolean): void {
  if (!sharedWakeLock) sharedWakeLock = createWakeLockController();
  sharedWakeLock.setActive(needed);
}

export function releaseWakeLock(): void {
  sharedWakeLock?.setActive(false);
}
