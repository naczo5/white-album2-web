/* WHITE ALBUM 2 Web Port — offline-first Service Worker.
 *
 * Caching rules:
 * - Never intercept non-GET or HTTP Range requests (VPK audio & <video> streaming).
 * - App shell (index.html, hashed /static/*, icons, manifest) is precached.
 * - In-scope navigations are network-first and always fall back to the cached
 *   index.html, so deep links carrying `?pack=` / `?screen=` still boot offline.
 *   Cross-origin navigations are left alone.
 * - Story data JSONs (data/*.json, assets/manifest.json) are cached in
 *   `wa2-data-v1` (network-first for indexes/manifests, stale-while-revalidate
 *   for scripts/timelines) so repeat visits & installed PWAs work offline.
 * - Large media assets (images, voice/BGM/SE, movies) are left to the
 *   browser's normal HTTP cache so mobile storage quotas aren't exhausted.
 */

const SW_VERSION = "__WA2_SW_VERSION__";
const SHELL_CACHE = `wa2-shell-${SW_VERSION}`;
const DATA_CACHE = "wa2-data-v1";
const PRECACHE_URLS = ["./", "./index.html", "./site.webmanifest", "./favicon.ico", "./favicon.svg", "./apple-touch-icon.png", "./icon-192.png", "./icon-512.png"]; // __WA2_PRECACHE__

const NETWORK_FIRST_DATA_RE = /\/(?:data\/(?:bundle|scripts\/index|flow|translations\/index)|assets\/manifest)\.json$/i;
const DATA_JSON_RE = /\/data\/.+\.json$/i;

function isShellAsset(pathname, scopePath) {
  if (!pathname.startsWith(scopePath)) return false;
  const rel = pathname.slice(scopePath.length);
  if (rel === "" || rel === "index.html" || rel === "site.webmanifest") return true;
  if (rel === "favicon.ico" || rel === "favicon.svg" || rel === "apple-touch-icon.png") return true;
  if (/^icon-\d+\.png$/i.test(rel)) return true;
  return false;
}

function isCacheableResponse(res) {
  return !!res && res.status === 200 && res.type !== "opaque";
}

/** Cloudflare Pages / Workers Static Assets redirect `/index.html` -> `/`.
 * Storing a `redirected === true` Response and serving it for a `mode: "navigate"`
 * (`redirect: "manual"`) request offline fails in spec-compliant browsers.
 * Reconstruct a clean Response when `res.redirected` is true. */
function cleanRedirectedResponse(res) {
  if (!res || !res.redirected) return res;
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}

function isHtmlResponse(res) {
  const ct = (res?.headers?.get("content-type") || "").toLowerCase();
  return ct.includes("text/html");
}

function isCoreShellRel(rel) {
  return rel === "./" || rel === "./index.html" || rel.startsWith("./static/");
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    const scope = self.registration.scope;
    const core = PRECACHE_URLS.filter(isCoreShellRel);
    const optional = PRECACHE_URLS.filter((rel) => !isCoreShellRel(rel));

    // Core app shell (`index.html`, `/static/*`) must succeed or install aborts
    // so a flaky network never evicts the previous working offline cache.
    await Promise.all(
      core.map(async (rel) => {
        const url = new URL(rel, scope).href;
        const res = await fetch(new Request(url, { cache: "reload" }));
        if (!isCacheableResponse(res)) {
          throw new Error(`Core shell asset failed to precache: ${rel} (${res.status})`);
        }
        await cache.put(url, cleanRedirectedResponse(res));
      }),
    );

    // Icons and manifest are best-effort.
    await Promise.allSettled(
      optional.map(async (rel) => {
        const url = new URL(rel, scope).href;
        const res = await fetch(new Request(url, { cache: "reload" }));
        if (isCacheableResponse(res)) {
          try { await cache.put(url, cleanRedirectedResponse(res)); } catch { /* quota */ }
        }
      }),
    );
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((k) => k.startsWith("wa2-shell-") && k !== SHELL_CACHE)
        .map((k) => caches.delete(k)),
    );
    await self.clients.claim();
  })());
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

const OFFLINE_RESPONSE = () => new Response("", { status: 504, statusText: "Offline" });

async function safePut(cache, key, res) {
  try {
    await cache.put(key, res);
  } catch {
    /* QuotaExceededError or private-mode refusal must never turn a live 200
     * network response into a 504 offline error. */
  }
}

async function networkFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  try {
    const res = await fetch(request);
    if (isCacheableResponse(res)) {
      await safePut(cache, request, res.clone());
    }
    return res;
  } catch {
    // Offline: a cached copy, else a plain offline status the loaders already
    // treat as "missing", never a rejected respondWith().
    return (await cache.match(request)) || OFFLINE_RESPONSE();
  }
}

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request);
  if (hit) return hit;
  try {
    const res = await fetch(request);
    if (isCacheableResponse(res)) {
      await safePut(cache, request, res.clone());
    }
    return res;
  } catch {
    // A hashed chunk requested for the first time while offline.
    return OFFLINE_RESPONSE();
  }
}

async function staleWhileRevalidate(request, cacheName, event) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request);
  const fetchPromise = fetch(request)
    .then(async (res) => {
      if (isCacheableResponse(res)) {
        await safePut(cache, request, res.clone());
      }
      return res;
    })
    .catch(() => null);

  if (hit) {
    // The page already has its answer; keep the worker alive until the
    // background refresh lands or the browser may kill it mid-put.
    event?.waitUntil(fetchPromise);
    return hit;
  }
  const networkRes = await fetchPromise;
  if (networkRes) return networkRes;
  return OFFLINE_RESPONSE();
}

/** In-scope app navigations: network first so a deploy is picked up, then the
 * cached shell. Only `index.html` is ever stored for navigations — the page URL
 * carries `?pack=` / `?screen=` / hash state, and caching one URL per deep link
 * would both bloat the shell cache and serve stale captures of unrelated
 * screens offline. Every in-scope navigation therefore falls back to the same
 * cached index, which re-reads its own query string on boot. */
async function navigate(request, indexHref, scopeHref) {
  try {
    const res = await fetch(request);
    if (isCacheableResponse(res) && isHtmlResponse(res)) {
      const cache = await caches.open(SHELL_CACHE);
      await safePut(cache, scopeHref, cleanRedirectedResponse(res.clone()));
    }
    return res;
  } catch {
    const cache = await caches.open(SHELL_CACHE);
    const cached = (await cache.match(scopeHref)) || (await cache.match(indexHref));
    return cached || Response.error();
  }
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  if (request.headers.has("range")) return;

  const url = new URL(request.url);
  if (url.protocol !== "http:" && url.protocol !== "https:") return;

  const scopeUrl = new URL(self.registration.scope);
  const sameOrigin = url.origin === scopeUrl.origin;

  // Never cache sw.js itself so updates are always discovered.
  if (sameOrigin && url.pathname === `${scopeUrl.pathname}sw.js`) return;

  if (request.mode === "navigate") {
    // Only intercept navigations targeting the app shell (`/` or `/index.html`,
    // with or without trailing slash and query params). Never intercept
    // cross-origin links or in-scope non-shell files like `./data/novels/*.pdf`.
    const scopeRoot = scopeUrl.pathname.replace(/\/$/, "");
    const isShellNav =
      url.pathname === scopeUrl.pathname ||
      url.pathname === scopeRoot ||
      url.pathname === `${scopeUrl.pathname}index.html`;
    if (!sameOrigin || !isShellNav) return;
    const indexHref = new URL("./index.html", scopeUrl).href;
    const scopeHref = new URL("./", scopeUrl).href;
    event.respondWith(navigate(request, indexHref, scopeHref));
    return;
  }

  if (sameOrigin && url.pathname.startsWith(`${scopeUrl.pathname}static/`)) {
    event.respondWith(cacheFirst(request, SHELL_CACHE));
    return;
  }

  if (sameOrigin && isShellAsset(url.pathname, scopeUrl.pathname)) {
    event.respondWith(staleWhileRevalidate(request, SHELL_CACHE, event));
    return;
  }

  if (NETWORK_FIRST_DATA_RE.test(url.pathname)) {
    event.respondWith(networkFirst(request, DATA_CACHE));
    return;
  }

  if (DATA_JSON_RE.test(url.pathname)) {
    event.respondWith(staleWhileRevalidate(request, DATA_CACHE, event));
  }
});
