import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DATA_CACHE_NAME,
  applyServiceWorkerUpdate,
  cacheStoryDataForOffline,
  canInstall,
  clearOfflineDataCache,
  collectStoryDataUrls,
  createWakeLockController,
  getOfflineCacheStats,
  initInstallPrompt,
  isFullscreenAvailable,
  isIosSafari,
  isStandalone,
  promptInstall,
  registerServiceWorker,
  releaseWakeLock,
  syncWakeLock,
} from "./pwa";
import type { OfflineCacheProgress } from "./pwa";

afterEach(async () => {
  // Deferred install prompts are module state and single-use: consume them so
  // the next test starts from "not installable".
  if (canInstall()) await promptInstall();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

/** One macrotask turn: enough for an awaited browser-API promise to settle. */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

class FakeCache {
  readonly entries = new Map<string, unknown>();
  readonly failPutFor = new Set<string>();

  async put(key: string | Request, value: unknown): Promise<void> {
    const url = typeof key === "string" ? key : key.url;
    if (this.failPutFor.has(url)) throw new Error("QuotaExceededError");
    this.entries.set(url, value);
  }

  async match(key: string | Request): Promise<unknown> {
    return this.entries.get(typeof key === "string" ? key : key.url);
  }

  async keys(): Promise<string[]> {
    return [...this.entries.keys()];
  }
}

class FakeCacheStorage {
  readonly caches = new Map<string, FakeCache>();
  deleteCount = 0;
  deleteError = false;

  async open(name: string): Promise<FakeCache> {
    let cache = this.caches.get(name);
    if (!cache) {
      cache = new FakeCache();
      this.caches.set(name, cache);
    }
    return cache;
  }

  async has(name: string): Promise<boolean> {
    return this.caches.has(name);
  }

  async delete(name: string): Promise<boolean> {
    this.deleteCount += 1;
    if (this.deleteError) throw new Error("InvalidStateError");
    return this.caches.delete(name);
  }

  async keys(): Promise<string[]> {
    return [...this.caches.keys()];
  }

  asCacheStorage(): CacheStorage {
    return this as unknown as CacheStorage;
  }
}

function opaqueResponse(): Response {
  return {
    ok: true,
    status: 200,
    type: "opaque",
    clone: () => opaqueResponse(),
  } as unknown as Response;
}

interface FakeWorker {
  state: string;
  fire(type: string): void;
  addEventListener(type: string, listener: () => void): void;
}

function makeWorker(state = "installing"): FakeWorker {
  const listeners = new Map<string, Set<() => void>>();
  return {
    state,
    addEventListener(type, listener) {
      const set = listeners.get(type) ?? new Set<() => void>();
      set.add(listener);
      listeners.set(type, set);
    },
    fire(type) {
      for (const listener of listeners.get(type) ?? []) listener();
    },
  };
}

interface FakeRegistration {
  waiting: unknown;
  installing: FakeWorker | null;
  fire(type: string): void;
  addEventListener(type: string, listener: () => void): void;
}

function makeRegistration(init: { waiting?: unknown } = {}): FakeRegistration {
  const listeners = new Map<string, Set<() => void>>();
  return {
    waiting: init.waiting ?? null,
    installing: null,
    addEventListener(type, listener) {
      const set = listeners.get(type) ?? new Set<() => void>();
      set.add(listener);
      listeners.set(type, set);
    },
    fire(type) {
      for (const listener of listeners.get(type) ?? []) listener();
    },
  };
}

interface FakeContainer {
  controller: unknown;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
  fire(type: string): void;
  listenerCount(type: string): number;
  getRegistration: () => Promise<{ waiting: unknown }>;
}

function makeContainer(init: { waiting?: unknown } = {}): FakeContainer {
  const waiting = init.waiting ?? null;
  const listeners = new Map<string, Set<() => void>>();
  return {
    controller: null,
    addEventListener(type, listener) {
      const set = listeners.get(type) ?? new Set<() => void>();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    fire(type) {
      for (const listener of listeners.get(type) ?? []) listener();
    },
    listenerCount(type) {
      return listeners.get(type)?.size ?? 0;
    },
    getRegistration: async () => ({ waiting }),
  };
}

interface FakeWindow {
  addEventListener: (type: string, listener: unknown) => void;
  removeEventListener: (type: string, listener: unknown) => void;
  fire(type: string, event: Event): void;
  listenerCount(type: string): number;
}

function makeWindow(): FakeWindow {
  const listeners = new Map<string, Set<unknown>>();
  return {
    addEventListener(type, listener) {
      const set = listeners.get(type) ?? new Set<unknown>();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    fire(type, event) {
      for (const listener of listeners.get(type) ?? []) {
        (listener as (e: Event) => void)(event);
      }
    },
    listenerCount(type) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

interface FakeDocument {
  hidden: boolean;
  visibilityState: string;
  fullscreenEnabled: boolean;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
  fire(type: string): void;
  listenerCount(type: string): number;
  hide(): void;
  show(): void;
}

function makeDocument(init: { hidden?: boolean; fullscreenEnabled?: boolean } = {}): FakeDocument {
  const listeners = new Map<string, Set<() => void>>();
  const doc: FakeDocument = {
    hidden: init.hidden ?? false,
    visibilityState: init.hidden ? "hidden" : "visible",
    fullscreenEnabled: init.fullscreenEnabled ?? false,
    addEventListener(type, listener) {
      const set = listeners.get(type) ?? new Set<() => void>();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    fire(type) {
      for (const listener of listeners.get(type) ?? []) listener();
    },
    listenerCount(type) {
      return listeners.get(type)?.size ?? 0;
    },
    hide() {
      doc.hidden = true;
      doc.visibilityState = "hidden";
      doc.fire("visibilitychange");
    },
    show() {
      doc.hidden = false;
      doc.visibilityState = "visible";
      doc.fire("visibilitychange");
    },
  };
  return doc;
}

interface FakeSentinel {
  released: boolean;
  releaseCalls: number;
  release(): Promise<void>;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
  fire(type: string): void;
  releaseListenerCount(): number;
}

function makeSentinel(): FakeSentinel {
  const listeners = new Map<string, Set<() => void>>();
  const sentinel: FakeSentinel = {
    released: false,
    releaseCalls: 0,
    async release() {
      sentinel.released = true;
      sentinel.releaseCalls += 1;
    },
    addEventListener(type, listener) {
      const set = listeners.get(type) ?? new Set<() => void>();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    fire(type) {
      for (const listener of listeners.get(type) ?? []) listener();
    },
    releaseListenerCount() {
      return listeners.get("release")?.size ?? 0;
    },
  };
  return sentinel;
}

function installPromptEvent(outcome: "accepted" | "dismissed" | "reject") {
  const event = new Event("beforeinstallprompt");
  const prompt = vi.fn(async () => {
    if (outcome === "reject") throw new Error("prompt() was not allowed");
  });
  const userChoice = Promise.resolve({ outcome: outcome === "accepted" ? "accepted" : "dismissed" });
  const preventDefault = vi.fn();
  Object.defineProperty(event, "prompt", { value: prompt });
  Object.defineProperty(event, "userChoice", { value: userChoice });
  Object.defineProperty(event, "preventDefault", { value: preventDefault });
  return { event, prompt, preventDefault };
}

const IOS_SAFARI_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Mobile/15E148 Safari/604.1";
const IPADOS_SAFARI_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Safari/605.1.15";

// ---------------------------------------------------------------------------
// Environment / display mode
// ---------------------------------------------------------------------------

describe("display-mode helpers", () => {
  it("exposes the data cache name and keeps it in sync with the service worker", () => {
    expect(DATA_CACHE_NAME).toBe("wa2-data-v1");
    const sw = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8");
    expect(sw).toContain(`const DATA_CACHE = "${DATA_CACHE_NAME}";`);
  });

  it("keeps the service worker away from non-GET and Range requests", () => {
    const sw = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8");
    expect(sw).toContain('request.method !== "GET"');
    expect(sw).toContain('request.headers.has("range")');
  });

  it("is not standalone in node (no window, no navigator.standalone)", () => {
    expect(isStandalone()).toBe(false);
  });

  it("detects the standalone display mode", () => {
    vi.stubGlobal("window", { matchMedia: () => ({ matches: true }) });
    expect(isStandalone()).toBe(true);
  });

  it("handles a non-matching display mode and a non-touch navigator", () => {
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    vi.stubGlobal("navigator", { standalone: undefined });
    expect(isStandalone()).toBe(false);
  });

  it("detects legacy navigator.standalone", () => {
    vi.stubGlobal("navigator", { standalone: true });
    expect(isStandalone()).toBe(true);
  });

  it("ignores a matchMedia implementation that throws", () => {
    vi.stubGlobal("window", {
      matchMedia: () => {
        throw new Error("unsupported media query");
      },
    });
    vi.stubGlobal("navigator", {});
    expect(isStandalone()).toBe(false);
  });

  it("falls back to the UA when matchMedia is missing", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { standalone: false });
    expect(isStandalone()).toBe(false);
  });

  it("detects iOS Safari", () => {
    vi.stubGlobal("navigator", { userAgent: IOS_SAFARI_UA, platform: "iPhone", maxTouchPoints: 5 });
    expect(isIosSafari()).toBe(true);
  });

  it("detects iPadOS Safari behind its desktop UA", () => {
    vi.stubGlobal("navigator", {
      userAgent: IPADOS_SAFARI_UA,
      platform: "MacIntel",
      maxTouchPoints: 5,
    });
    expect(isIosSafari()).toBe(true);
  });

  it("rejects a desktop Mac that reports the same UA", () => {
    vi.stubGlobal("navigator", {
      userAgent: IPADOS_SAFARI_UA,
      platform: "MacIntel",
      maxTouchPoints: 0,
    });
    expect(isIosSafari()).toBe(false);
  });

  it("excludes the alternative iOS browsers", () => {
    for (const token of ["CriOS/120.0", "FxiOS/120.0", "EdgiOS/120.0", "OPiOS/3.0"]) {
      vi.stubGlobal("navigator", {
        userAgent: `Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) ${token} Mobile/15E148 Safari/604.1`,
        platform: "iPhone",
        maxTouchPoints: 5,
      });
      expect(isIosSafari()).toBe(false);
    }
  });

  it("rejects a WKWebView wrapper without the Safari token", () => {
    vi.stubGlobal("navigator", {
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
      platform: "iPhone",
      maxTouchPoints: 5,
    });
    expect(isIosSafari()).toBe(false);
  });

  it("rejects Android Chrome and the node runtime", () => {
    vi.stubGlobal("navigator", {
      userAgent:
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36",
      platform: "Linux armv8l",
      maxTouchPoints: 5,
    });
    expect(isIosSafari()).toBe(false);
    vi.unstubAllGlobals();
    expect(isIosSafari()).toBe(false);
  });

  it("needs a document with fullscreen enabled", () => {
    expect(isFullscreenAvailable()).toBe(false);
    vi.stubGlobal("document", makeDocument({ fullscreenEnabled: true }));
    expect(isFullscreenAvailable()).toBe(true);
    vi.stubGlobal("document", makeDocument({ fullscreenEnabled: false }));
    expect(isFullscreenAvailable()).toBe(false);
  });

  it("does not offer fullscreen inside an installed PWA", () => {
    vi.stubGlobal("document", makeDocument({ fullscreenEnabled: true }));
    vi.stubGlobal("window", { matchMedia: () => ({ matches: true }) });
    expect(isFullscreenAvailable()).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Service worker lifecycle
// ---------------------------------------------------------------------------

describe("registerServiceWorker", () => {
  it("does nothing outside a production build", async () => {
    const register = vi.fn();
    vi.stubGlobal("navigator", { serviceWorker: { register, controller: null } });
    expect(await registerServiceWorker()).toBeNull();
    expect(register).not.toHaveBeenCalled();
  });

  it("does nothing when the browser has no service worker support", async () => {
    vi.stubEnv("PROD", true);
    vi.stubGlobal("navigator", { userAgent: "node" });
    expect(await registerServiceWorker()).toBeNull();
  });

  it("registers ./sw.js in production", async () => {
    vi.stubEnv("PROD", true);
    const registration = makeRegistration();
    const register = vi.fn(async () => registration);
    vi.stubGlobal("navigator", { serviceWorker: { register, controller: null } });
    const result = await registerServiceWorker();
    expect(register).toHaveBeenCalledWith("./sw.js");
    expect(result).toBe(registration);
  });

  it("swallows a failed registration (private mode, insecure origin)", async () => {
    vi.stubEnv("PROD", true);
    const register = vi.fn(async () => {
      throw new Error("SecurityError");
    });
    vi.stubGlobal("navigator", { serviceWorker: { register, controller: null } });
    expect(await registerServiceWorker()).toBeNull();
  });

  it("reports a new worker installing behind the active controller", async () => {
    vi.stubEnv("PROD", true);
    const registration = makeRegistration();
    const onUpdateReady = vi.fn();
    vi.stubGlobal("navigator", {
      serviceWorker: { register: vi.fn(async () => registration), controller: {} },
    });
    await registerServiceWorker(onUpdateReady);

    const worker = makeWorker("installing");
    registration.installing = worker;
    registration.fire("updatefound");
    expect(onUpdateReady).not.toHaveBeenCalled();

    worker.state = "installed";
    worker.fire("statechange");
    expect(onUpdateReady).toHaveBeenCalledTimes(1);

    // A repeated state event (or a second consumer) must not re-notify.
    worker.fire("statechange");
    expect(onUpdateReady).toHaveBeenCalledTimes(1);
  });

  it("does not report the very first install (no controller yet)", async () => {
    vi.stubEnv("PROD", true);
    const registration = makeRegistration();
    const onUpdateReady = vi.fn();
    vi.stubGlobal("navigator", {
      serviceWorker: { register: vi.fn(async () => registration), controller: null },
    });
    await registerServiceWorker(onUpdateReady);

    const worker = makeWorker("installing");
    registration.installing = worker;
    registration.fire("updatefound");
    worker.state = "installed";
    worker.fire("statechange");
    expect(onUpdateReady).not.toHaveBeenCalled();
  });

  it("reports a worker that was already installing at registration time", async () => {
    vi.stubEnv("PROD", true);
    const worker = makeWorker("installing");
    const registration = makeRegistration();
    registration.installing = worker;
    const onUpdateReady = vi.fn();
    vi.stubGlobal("navigator", {
      serviceWorker: { register: vi.fn(async () => registration), controller: {} },
    });
    await registerServiceWorker(onUpdateReady);
    expect(onUpdateReady).not.toHaveBeenCalled();

    worker.state = "installed";
    worker.fire("statechange");
    expect(onUpdateReady).toHaveBeenCalledTimes(1);
  });

  it("reports a worker that was already waiting at registration time", async () => {
    vi.stubEnv("PROD", true);
    const registration = makeRegistration({ waiting: makeWorker("installed") });
    const onUpdateReady = vi.fn();
    vi.stubGlobal("navigator", {
      serviceWorker: { register: vi.fn(async () => registration), controller: {} },
    });
    await registerServiceWorker(onUpdateReady);
    expect(onUpdateReady).toHaveBeenCalledTimes(1);
  });

  it("survives a throwing update callback", async () => {
    vi.stubEnv("PROD", true);
    const registration = makeRegistration({ waiting: makeWorker("installed") });
    vi.stubGlobal("navigator", {
      serviceWorker: { register: vi.fn(async () => registration), controller: {} },
    });
    const onUpdateReady = vi.fn(() => {
      throw new Error("render failed");
    });
    await expect(registerServiceWorker(onUpdateReady)).resolves.toBe(registration);
  });
});

describe("applyServiceWorkerUpdate", () => {
  it("resolves and does nothing without a service worker container", async () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { reload });
    vi.stubGlobal("navigator", {});
    await applyServiceWorkerUpdate();
    expect(reload).not.toHaveBeenCalled();
  });

  it("reloads directly when no worker is waiting", async () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { reload });
    const container = makeContainer();
    vi.stubGlobal("navigator", { serviceWorker: container });
    await applyServiceWorkerUpdate();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("asks the waiting worker to skip waiting, then reloads once controlled", async () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { reload });
    const postMessage = vi.fn();
    const container = makeContainer({ waiting: { postMessage } });
    vi.stubGlobal("navigator", { serviceWorker: container });

    const done = applyServiceWorkerUpdate();
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" }));
    expect(reload).not.toHaveBeenCalled();

    container.fire("controllerchange");
    await done;
    expect(reload).toHaveBeenCalledTimes(1);

    // The listener is detached after the handover.
    container.fire("controllerchange");
    expect(reload).toHaveBeenCalledTimes(1);
    expect(container.listenerCount("controllerchange")).toBe(0);
  });

  it("falls back to a reload when controllerchange never arrives", async () => {
    vi.useFakeTimers();
    const reload = vi.fn();
    vi.stubGlobal("location", { reload });
    const postMessage = vi.fn();
    const container = makeContainer({ waiting: { postMessage } });
    vi.stubGlobal("navigator", { serviceWorker: container });

    const done = applyServiceWorkerUpdate();
    // Let getRegistration() resolve and the fallback timer be scheduled.
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    await vi.advanceTimersByTimeAsync(4000);
    await done;
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("reloads when postMessage throws (worker already gone)", async () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { reload });
    const container = makeContainer({
      waiting: {
        postMessage: () => {
          throw new Error("InvalidStateError");
        },
      },
    });
    vi.stubGlobal("navigator", { serviceWorker: container });
    await applyServiceWorkerUpdate();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("does not throw when location.reload is unavailable", async () => {
    const container = makeContainer();
    vi.stubGlobal("navigator", { serviceWorker: container });
    await expect(applyServiceWorkerUpdate()).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Install prompt
// ---------------------------------------------------------------------------

describe("install prompt", () => {
  it("is a no-op in node", async () => {
    const cleanup = initInstallPrompt(() => {});
    expect(typeof cleanup).toBe("function");
    expect(() => cleanup()).not.toThrow();
    expect(canInstall()).toBe(false);
    expect(await promptInstall()).toBe("unavailable");
  });

  it("defers the browser prompt and reports the change", () => {
    const win = makeWindow();
    vi.stubGlobal("window", win);
    const onChange = vi.fn();
    const cleanup = initInstallPrompt(onChange);
    expect(canInstall()).toBe(false);

    const { event, preventDefault } = installPromptEvent("accepted");
    win.fire("beforeinstallprompt", event);

    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(canInstall()).toBe(true);
    cleanup();
  });

  it("resolves accepted and consumes the single-use prompt", async () => {
    const win = makeWindow();
    vi.stubGlobal("window", win);
    const cleanup = initInstallPrompt();
    const { event, prompt } = installPromptEvent("accepted");
    win.fire("beforeinstallprompt", event);

    await expect(promptInstall()).resolves.toBe("accepted");
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(canInstall()).toBe(false);
    await expect(promptInstall()).resolves.toBe("unavailable");
    expect(prompt).toHaveBeenCalledTimes(1);
    cleanup();
  });

  it("resolves dismissed when the user declines", async () => {
    const win = makeWindow();
    vi.stubGlobal("window", win);
    const cleanup = initInstallPrompt();
    win.fire("beforeinstallprompt", installPromptEvent("dismissed").event);
    await expect(promptInstall()).resolves.toBe("dismissed");
    cleanup();
  });

  it("resolves unavailable when the browser refuses to prompt", async () => {
    const win = makeWindow();
    vi.stubGlobal("window", win);
    const cleanup = initInstallPrompt();
    win.fire("beforeinstallprompt", installPromptEvent("reject").event);
    await expect(promptInstall()).resolves.toBe("unavailable");
    expect(canInstall()).toBe(false);
    cleanup();
  });

  it("clears the deferred prompt on appinstalled", () => {
    const win = makeWindow();
    vi.stubGlobal("window", win);
    const onChange = vi.fn();
    const cleanup = initInstallPrompt(onChange);
    win.fire("beforeinstallprompt", installPromptEvent("accepted").event);
    expect(canInstall()).toBe(true);

    win.fire("appinstalled", new Event("appinstalled"));
    expect(canInstall()).toBe(false);
    expect(onChange).toHaveBeenCalledTimes(2);
    cleanup();
  });

  it("detaches both listeners on cleanup", () => {
    const win = makeWindow();
    vi.stubGlobal("window", win);
    const cleanup = initInstallPrompt();
    expect(win.listenerCount("beforeinstallprompt")).toBe(1);
    expect(win.listenerCount("appinstalled")).toBe(1);

    cleanup();
    expect(win.listenerCount("beforeinstallprompt")).toBe(0);
    expect(win.listenerCount("appinstalled")).toBe(0);

    win.fire("beforeinstallprompt", installPromptEvent("accepted").event);
    expect(canInstall()).toBe(false);
  });

  it("survives a throwing change callback", () => {
    const win = makeWindow();
    vi.stubGlobal("window", win);
    const cleanup = initInstallPrompt(() => {
      throw new Error("render failed");
    });
    expect(() => win.fire("beforeinstallprompt", installPromptEvent("accepted").event)).not.toThrow();
    expect(canInstall()).toBe(true);
    cleanup();
  });
});

// ---------------------------------------------------------------------------
// Offline story data URL collection
// ---------------------------------------------------------------------------

const BASE_JSON = [
  "flow", "links", "terminals", "endings", "bgm", "bnr", "voicemap",
  "speakers", "cfg", "luts", "sys-slots", "captions",
];

describe("collectStoryDataUrls", () => {
  it("lists the whole text-only data set with relative URLs", () => {
    const urls = collectStoryDataUrls("", ["1001", "1002"]);
    expect(urls[0]).toBe("data/bundle.json");
    expect(urls).toContain("data/native-pos.json");
    expect(urls).toContain("data/scripts/index.json");
    expect(urls).toContain("data/scripts/1001.json");
    expect(urls).toContain("data/scripts/1002.json");
    for (const name of BASE_JSON) expect(urls).toContain(`data/${name}.json`);
    expect(urls).toContain("data/translations/index.json");
    expect(urls).toContain("assets/manifest.json");
    expect(urls).toHaveLength(2 + 1 + 2 + BASE_JSON.length + 1 + 1);
  });

  it("never lists media (images, audio, movies)", () => {
    const urls = collectStoryDataUrls("https://pack.example/wa2/", ["1001"], "chs");
    expect(urls.every((url) => url.endsWith(".json"))).toBe(true);
    expect(urls.filter((url) => url.includes("assets/"))).toEqual(["https://pack.example/wa2/assets/manifest.json"]);
    expect(urls.some((url) => /\.(png|webp|ogg|mp3|mp4|webm|wav)$/i.test(url))).toBe(false);
  });

  it("joins the pack root exactly once, with or without a trailing slash", () => {
    for (const base of ["https://pack.example/wa2", "https://pack.example/wa2/", "https://pack.example/wa2///"]) {
      const urls = collectStoryDataUrls(base, ["1001"]);
      expect(urls[0]).toBe("https://pack.example/wa2/data/bundle.json");
      expect(urls.some((url) => url.includes("//data/"))).toBe(false);
    }
    expect(collectStoryDataUrls("   ", [])[0]).toBe("data/bundle.json");
  });

  it("adds the translation overlay next to the shared data", () => {
    const urls = collectStoryDataUrls("", ["1001", "1002"], "chs");
    expect(urls).toContain("data/translations/index.json");
    expect(urls).toContain("data/translations/chs/scripts/index.json");
    expect(urls).toContain("data/translations/chs/flow.json");
    expect(urls).toContain("data/translations/chs/speakers.json");
    expect(urls).toContain("data/translations/chs/voicemap.json");
    expect(urls).toContain("data/translations/chs/scripts/1001.json");
    expect(urls).toContain("data/translations/chs/scripts/1002.json");
    // Shared per-script files stay in the list as well.
    expect(urls).toContain("data/scripts/1001.json");
    expect(urls).toHaveLength(2 + 1 + 2 + BASE_JSON.length + 1 + 1 + 4 + 2);
  });

  it("ignores a blank overlay (the pack default ships no translation dir)", () => {
    for (const overlay of ["", "   "]) {
      const urls = collectStoryDataUrls("", ["1001"], overlay);
      expect(urls.some((url) => url.includes("data/translations/chs"))).toBe(false);
      expect(urls).toHaveLength(2 + 1 + 1 + BASE_JSON.length + 1 + 1);
    }
  });

  it("deduplicates repeated and blank script ids", () => {
    const urls = collectStoryDataUrls("", ["1001", "1001", " ", "", "1002"]);
    expect(urls.filter((url) => url === "data/scripts/1001.json")).toHaveLength(1);
    expect(urls.filter((url) => url === "data/scripts/1002.json")).toHaveLength(1);
    expect(urls).toContain("data/scripts/index.json");
    expect(new Set(urls).size).toBe(urls.length);
    expect(urls.some((url) => url.endsWith("/data/scripts/.json"))).toBe(false);
  });

  it("omits pruned loose files when bundled is true", () => {
    const urls = collectStoryDataUrls("https://pack.example/", ["1001", "1002"], "", { bundled: true });
    expect(urls).toEqual([
      "https://pack.example/data/bundle.json",
      "https://pack.example/data/native-pos.json",
      "https://pack.example/data/captions.json",
      "https://pack.example/data/translations/index.json",
      "https://pack.example/assets/manifest.json",
    ]);
    expect(urls.some((url) => url.includes("/data/scripts/"))).toBe(false);
    expect(urls.some((url) => url.endsWith("/data/flow.json"))).toBe(false);
  });

  it("keeps translation overlay files alongside the bundle when bundled is true", () => {
    const urls = collectStoryDataUrls("", ["1001"], "todokanai", { bundled: true });
    expect(urls).toContain("data/bundle.json");
    expect(urls).toContain("data/translations/todokanai/scripts/index.json");
    expect(urls).toContain("data/translations/todokanai/scripts/1001.json");
    expect(urls.some((url) => url === "data/scripts/1001.json")).toBe(false);
  });

  it("keeps the overlay per-script list deduplicated too", () => {
    const urls = collectStoryDataUrls("", ["1001", "1001"], "chs");
    expect(urls.filter((url) => url === "data/translations/chs/scripts/1001.json")).toHaveLength(1);
    expect(new Set(urls).size).toBe(urls.length);
  });
});

// ---------------------------------------------------------------------------
// Offline pre-cache
// ---------------------------------------------------------------------------

describe("cacheStoryDataForOffline", () => {
  it("returns an empty result for an empty list", async () => {
    const storage = new FakeCacheStorage();
    const result = await cacheStoryDataForOffline([], { cachesObj: storage.asCacheStorage() });
    expect(result).toEqual({ total: 0, cached: 0, failed: 0, aborted: false });
    expect(storage.caches.size).toBe(0);
  });

  it("reports zero work when the environment has no Cache API", async () => {
    const fetchFn = vi.fn();
    const result = await cacheStoryDataForOffline(["https://pack.example/a.json"], {
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    expect(result).toEqual({ total: 1, cached: 0, failed: 0, aborted: false });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("stores only complete, same-origin-readable responses", async () => {
    const storage = new FakeCacheStorage();
    const progress: OfflineCacheProgress[] = [];
    const urls = [
      "https://pack.example/data/a.json",
      "https://pack.example/data/b.json",
      "https://pack.example/data/c.json",
      "https://pack.example/data/d.json",
    ];
    const fetchFn = vi.fn(async (url: string) => {
      if (url.endsWith("a.json")) return new Response("{}", { status: 200 });
      if (url.endsWith("b.json")) return new Response("missing", { status: 404 });
      if (url.endsWith("c.json")) return opaqueResponse();
      throw new TypeError("Failed to fetch");
    });

    const result = await cacheStoryDataForOffline(urls, {
      fetchFn: fetchFn as unknown as typeof fetch,
      cachesObj: storage.asCacheStorage(),
      onProgress: (p) => progress.push(p),
    });

    expect(result).toEqual({ total: 4, cached: 1, failed: 3, aborted: false });
    const cache = storage.caches.get(DATA_CACHE_NAME);
    expect(cache).toBeDefined();
    expect(await cache!.keys()).toEqual(["https://pack.example/data/a.json"]);
    expect(progress[0]).toEqual({ done: 0, total: 4, cached: 0, failed: 0 });
    expect(progress.at(-1)).toEqual({ done: 4, total: 4, cached: 1, failed: 3 });
  });

  it("counts a quota failure per URL instead of aborting the pass", async () => {
    const storage = new FakeCacheStorage();
    const cache = await storage.open(DATA_CACHE_NAME);
    cache.failPutFor.add("https://pack.example/big.json");
    const fetchFn = vi.fn(async () => new Response("{}", { status: 200 }));

    const result = await cacheStoryDataForOffline(
      ["https://pack.example/big.json", "https://pack.example/small.json"],
      { fetchFn: fetchFn as unknown as typeof fetch, cachesObj: storage.asCacheStorage() },
    );

    expect(result.cached).toBe(1);
    expect(result.failed).toBe(1);
    expect(await cache.keys()).toEqual(["https://pack.example/small.json"]);
  });

  it("bounds concurrency (default 8) and still finishes every URL", async () => {
    const storage = new FakeCacheStorage();
    let active = 0;
    let peak = 0;
    const fetchFn = vi.fn(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 0));
      active -= 1;
      return new Response("{}", { status: 200 });
    });
    const urls = Array.from({ length: 24 }, (_, i) => `https://pack.example/${i}.json`);

    const result = await cacheStoryDataForOffline(urls, {
      fetchFn: fetchFn as unknown as typeof fetch,
      cachesObj: storage.asCacheStorage(),
    });

    expect(peak).toBe(8);
    expect(result.cached).toBe(24);
    expect(fetchFn).toHaveBeenCalledTimes(24);
  });

  it("honours an explicit concurrency limit", async () => {
    const storage = new FakeCacheStorage();
    let active = 0;
    let peak = 0;
    const fetchFn = vi.fn(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 0));
      active -= 1;
      return new Response("{}", { status: 200 });
    });
    const urls = Array.from({ length: 9 }, (_, i) => `https://pack.example/${i}.json`);

    await cacheStoryDataForOffline(urls, {
      concurrency: 2,
      fetchFn: fetchFn as unknown as typeof fetch,
      cachesObj: storage.asCacheStorage(),
    });

    expect(peak).toBe(2);
  });

  it("treats a nonsensical concurrency value as the default", async () => {
    const storage = new FakeCacheStorage();
    let active = 0;
    let peak = 0;
    const fetchFn = vi.fn(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 0));
      active -= 1;
      return new Response("{}", { status: 200 });
    });
    const urls = Array.from({ length: 10 }, (_, i) => `https://pack.example/${i}.json`);

    for (const concurrency of [0, -3, Number.NaN]) {
      peak = 0;
      const result = await cacheStoryDataForOffline(urls, {
        concurrency,
        fetchFn: fetchFn as unknown as typeof fetch,
        cachesObj: storage.asCacheStorage(),
      });
      expect(result.cached).toBe(10);
      expect(peak).toBeGreaterThanOrEqual(1);
      expect(peak).toBeLessThanOrEqual(8);
    }
  });

  it("stops at the first abort and reports it", async () => {
    const storage = new FakeCacheStorage();
    const controller = new AbortController();
    let calls = 0;
    const fetchFn = vi.fn(async () => {
      calls += 1;
      controller.abort();
      return new Response("{}", { status: 200 });
    });
    const urls = Array.from({ length: 10 }, (_, i) => `https://pack.example/${i}.json`);

    const result = await cacheStoryDataForOffline(urls, {
      concurrency: 1,
      signal: controller.signal,
      fetchFn: fetchFn as unknown as typeof fetch,
      cachesObj: storage.asCacheStorage(),
    });

    expect(result.aborted).toBe(true);
    expect(result.total).toBe(10);
    expect(calls).toBe(1);
  });

  it("does no work when the signal is already aborted", async () => {
    const storage = new FakeCacheStorage();
    const controller = new AbortController();
    controller.abort();
    const fetchFn = vi.fn(async () => new Response("{}", { status: 200 }));

    const result = await cacheStoryDataForOffline(["https://pack.example/a.json"], {
      signal: controller.signal,
      fetchFn: fetchFn as unknown as typeof fetch,
      cachesObj: storage.asCacheStorage(),
    });

    expect(result).toEqual({ total: 1, cached: 0, failed: 0, aborted: true });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("asks for persistent storage once something was cached", async () => {
    const storage = new FakeCacheStorage();
    const persist = vi.fn(async () => true);
    vi.stubGlobal("navigator", { storage: { persist } });
    const fetchFn = vi.fn(async () => new Response("{}", { status: 200 }));

    await cacheStoryDataForOffline(["https://pack.example/a.json"], {
      fetchFn: fetchFn as unknown as typeof fetch,
      cachesObj: storage.asCacheStorage(),
    });

    expect(persist).toHaveBeenCalledTimes(1);
  });

  it("does not ask for persistence when nothing was cached", async () => {
    const storage = new FakeCacheStorage();
    const persist = vi.fn(async () => true);
    vi.stubGlobal("navigator", { storage: { persist } });
    const fetchFn = vi.fn(async () => new Response("missing", { status: 404 }));

    await cacheStoryDataForOffline(["https://pack.example/a.json"], {
      fetchFn: fetchFn as unknown as typeof fetch,
      cachesObj: storage.asCacheStorage(),
    });

    expect(persist).not.toHaveBeenCalled();
  });

  it("ignores a rejected persistence request", async () => {
    const storage = new FakeCacheStorage();
    const persist = vi.fn(async () => {
      throw new Error("denied");
    });
    vi.stubGlobal("navigator", { storage: { persist } });
    const fetchFn = vi.fn(async () => new Response("{}", { status: 200 }));

    const result = await cacheStoryDataForOffline(["https://pack.example/a.json"], {
      fetchFn: fetchFn as unknown as typeof fetch,
      cachesObj: storage.asCacheStorage(),
    });

    expect(result.cached).toBe(1);
  });

  it("ignores a throwing progress callback", async () => {
    const storage = new FakeCacheStorage();
    const fetchFn = vi.fn(async () => new Response("{}", { status: 200 }));

    const result = await cacheStoryDataForOffline(["https://pack.example/a.json"], {
      fetchFn: fetchFn as unknown as typeof fetch,
      cachesObj: storage.asCacheStorage(),
      onProgress: () => {
        throw new Error("render failed");
      },
    });

    expect(result.cached).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Offline cache stats / clear
// ---------------------------------------------------------------------------

describe("getOfflineCacheStats", () => {
  it("reports unsupported without a Cache API", async () => {
    const stats = await getOfflineCacheStats();
    expect(stats.supported).toBe(false);
    expect(stats.cachedCount).toBe(0);
    expect(stats.usageBytes).toBeNull();
    expect(stats.quotaBytes).toBeNull();
    expect(stats.persisted).toBeNull();
  });

  it("counts entries and forwards the storage estimate", async () => {
    const storage = new FakeCacheStorage();
    const cache = await storage.open(DATA_CACHE_NAME);
    await cache.put("https://pack.example/a.json", {});
    await cache.put("https://pack.example/b.json", {});
    vi.stubGlobal("navigator", {
      storage: {
        estimate: async () => ({ usage: 12_000, quota: 4_000_000 }),
        persisted: async () => true,
      },
    });

    const stats = await getOfflineCacheStats({ cachesObj: storage.asCacheStorage() });
    expect(stats).toEqual({
      supported: true,
      cachedCount: 2,
      usageBytes: 12_000,
      quotaBytes: 4_000_000,
      persisted: true,
    });
  });

  it("does not create the cache when it is missing", async () => {
    const storage = new FakeCacheStorage();
    const stats = await getOfflineCacheStats({ cachesObj: storage.asCacheStorage() });
    expect(stats.supported).toBe(true);
    expect(stats.cachedCount).toBe(0);
    expect(storage.caches.size).toBe(0);
  });

  it("survives failing estimate and persisted calls", async () => {
    const storage = new FakeCacheStorage();
    const cache = await storage.open(DATA_CACHE_NAME);
    await cache.put("https://pack.example/a.json", {});
    vi.stubGlobal("navigator", {
      storage: {
        estimate: async () => {
          throw new Error("private mode");
        },
        persisted: async () => {
          throw new Error("private mode");
        },
      },
    });

    const stats = await getOfflineCacheStats({ cachesObj: storage.asCacheStorage() });
    expect(stats.cachedCount).toBe(1);
    expect(stats.usageBytes).toBeNull();
    expect(stats.quotaBytes).toBeNull();
    expect(stats.persisted).toBeNull();
  });
});

describe("clearOfflineDataCache", () => {
  it("reports false without a Cache API", async () => {
    expect(await clearOfflineDataCache()).toBe(false);
  });

  it("deletes only the story data cache", async () => {
    const storage = new FakeCacheStorage();
    await storage.open(DATA_CACHE_NAME);
    await storage.open("wa2-shell-abc123");

    expect(await clearOfflineDataCache({ cachesObj: storage.asCacheStorage() })).toBe(true);
    expect(storage.caches.has(DATA_CACHE_NAME)).toBe(false);
    expect(storage.caches.has("wa2-shell-abc123")).toBe(true);
  });

  it("is idempotent", async () => {
    const storage = new FakeCacheStorage();
    expect(await clearOfflineDataCache({ cachesObj: storage.asCacheStorage() })).toBe(true);
    expect(await clearOfflineDataCache({ cachesObj: storage.asCacheStorage() })).toBe(true);
  });

  it("reports false when deletion is refused", async () => {
    const storage = new FakeCacheStorage();
    storage.deleteError = true;
    await storage.open(DATA_CACHE_NAME);
    expect(await clearOfflineDataCache({ cachesObj: storage.asCacheStorage() })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Screen wake lock
// ---------------------------------------------------------------------------

describe("createWakeLockController", () => {
  it("is inert in node (no navigator.wakeLock, no document)", async () => {
    const lock = createWakeLockController();
    expect(() => lock.setActive(true)).not.toThrow();
    expect(() => lock.setActive(false)).not.toThrow();
    expect(() => lock.dispose()).not.toThrow();
    await flush();
  });

  it("requests a screen lock only once while active", async () => {
    const sentinel = makeSentinel();
    const request = vi.fn(async () => sentinel);
    vi.stubGlobal("navigator", { wakeLock: { request } });
    vi.stubGlobal("document", makeDocument());

    const lock = createWakeLockController();
    lock.setActive(true);
    await flush();
    expect(request).toHaveBeenCalledWith("screen");

    lock.setActive(true);
    await flush();
    expect(request).toHaveBeenCalledTimes(1);

    lock.setActive(false);
    expect(sentinel.releaseCalls).toBe(1);
    expect(sentinel.released).toBe(true);
    lock.dispose();
  });

  it("swallows an unsupported or rejected request and retries later", async () => {
    const request = vi.fn(async () => {
      throw new Error("NotAllowedError");
    });
    vi.stubGlobal("navigator", { wakeLock: { request } });
    vi.stubGlobal("document", makeDocument());

    const lock = createWakeLockController();
    lock.setActive(true);
    await flush();
    expect(request).toHaveBeenCalledTimes(1);

    // Nothing is held, so a later activation may ask again.
    lock.setActive(true);
    await flush();
    expect(request).toHaveBeenCalledTimes(2);
    lock.dispose();
  });

  it("does nothing when navigator.wakeLock is missing", async () => {
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("document", makeDocument());
    const lock = createWakeLockController();
    lock.setActive(true);
    await flush();
    expect(() => lock.dispose()).not.toThrow();
  });

  it("skips the request while the document is hidden", async () => {
    const sentinel = makeSentinel();
    const request = vi.fn(async () => sentinel);
    vi.stubGlobal("navigator", { wakeLock: { request } });
    const doc = makeDocument({ hidden: true });
    vi.stubGlobal("document", doc);

    const lock = createWakeLockController();
    lock.setActive(true);
    await flush();
    expect(request).not.toHaveBeenCalled();

    doc.show();
    await flush();
    expect(request).toHaveBeenCalledTimes(1);
    lock.dispose();
  });

  it("releases on hide and re-acquires on show", async () => {
    const sentinel = makeSentinel();
    const request = vi.fn(async () => sentinel);
    vi.stubGlobal("navigator", { wakeLock: { request } });
    const doc = makeDocument();
    vi.stubGlobal("document", doc);

    const lock = createWakeLockController();
    lock.setActive(true);
    await flush();
    expect(request).toHaveBeenCalledTimes(1);

    doc.hide();
    expect(sentinel.releaseCalls).toBe(1);

    doc.show();
    await flush();
    expect(request).toHaveBeenCalledTimes(2);
    lock.dispose();
  });

  it("does not re-acquire on show when playback stopped while hidden", async () => {
    const sentinel = makeSentinel();
    const request = vi.fn(async () => sentinel);
    vi.stubGlobal("navigator", { wakeLock: { request } });
    const doc = makeDocument();
    vi.stubGlobal("document", doc);

    const lock = createWakeLockController();
    lock.setActive(true);
    await flush();

    doc.hide();
    lock.setActive(false);
    doc.show();
    await flush();
    expect(request).toHaveBeenCalledTimes(1);
    lock.dispose();
  });

  it("forgets a lock the browser released by itself", async () => {
    const sentinel = makeSentinel();
    const request = vi.fn(async () => sentinel);
    vi.stubGlobal("navigator", { wakeLock: { request } });
    const doc = makeDocument();
    vi.stubGlobal("document", doc);

    const lock = createWakeLockController();
    lock.setActive(true);
    await flush();
    expect(request).toHaveBeenCalledTimes(1);

    // Battery saver / tab switch: the browser drops the lock on its own.
    sentinel.fire("release");
    expect(sentinel.releaseListenerCount()).toBe(1);

    doc.show();
    await flush();
    expect(request).toHaveBeenCalledTimes(2);
    lock.dispose();
  });

  it("dispose releases, unsubscribes and disables further requests", async () => {
    const sentinel = makeSentinel();
    const request = vi.fn(async () => sentinel);
    vi.stubGlobal("navigator", { wakeLock: { request } });
    const doc = makeDocument();
    vi.stubGlobal("document", doc);

    const lock = createWakeLockController();
    lock.setActive(true);
    await flush();
    expect(doc.listenerCount("visibilitychange")).toBe(1);

    lock.dispose();
    expect(sentinel.releaseCalls).toBe(1);
    expect(doc.listenerCount("visibilitychange")).toBe(0);

    lock.setActive(true);
    await flush();
    expect(request).toHaveBeenCalledTimes(1);
    expect(doc.listenerCount("visibilitychange")).toBe(0);
  });
});

describe("shared wake lock singleton", () => {
  it("acquires through syncWakeLock and releases through releaseWakeLock", async () => {
    const sentinel = makeSentinel();
    const request = vi.fn(async () => sentinel);
    vi.stubGlobal("navigator", { wakeLock: { request } });
    vi.stubGlobal("document", makeDocument());

    syncWakeLock(true);
    await flush();
    expect(request).toHaveBeenCalledWith("screen");
    expect(sentinel.releaseCalls).toBe(0);

    releaseWakeLock();
    expect(sentinel.releaseCalls).toBe(1);
  });

  it("does not throw when the API is missing", () => {
    vi.stubGlobal("navigator", {});
    expect(() => syncWakeLock(true)).not.toThrow();
    expect(() => releaseWakeLock()).not.toThrow();
  });
});
