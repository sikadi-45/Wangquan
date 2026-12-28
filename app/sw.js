// Offline app shell for the static PWA build.
//
// The service worker is registered only when the app is served without the
// desktop app bridge. Bump SHELL_CACHE for shell changes; bump DATA_CACHE when
// the dictionary data or schema changes.

const SHELL_CACHE = "wangquan-shell-v5";
const DATA_CACHE = "wangquan-data-compressed-v1";

const SCOPE_URL = new URL("./", self.registration.scope);
const SCOPE_PATH = SCOPE_URL.pathname;
const INDEX_URL = new URL("./index.html", SCOPE_URL).href;
const DICTIONARY_URL = new URL("./data/dict.sqlite", SCOPE_URL).href;
const RUNTIME_DICTIONARY_URL = new URL("./data/dict.runtime.sqlite.gz", SCOPE_URL).href;
const BOOTSTRAP_DICTIONARY_URL = new URL("./data/dict.bootstrap.sqlite.gz", SCOPE_URL).href;
const DICTIONARY_URLS = new Set([
  RUNTIME_DICTIONARY_URL,
  BOOTSTRAP_DICTIONARY_URL,
  DICTIONARY_URL,
]);
const DICTIONARY_PATHS = new Set([...DICTIONARY_URLS].map((url) => new URL(url).pathname));

const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./domain.js",
  "./storage.js",
  "./persist.js",
  "./backup.js",
  "./ai-core.js",
  "./cloud-config.js",
  "./cloud-sync.js",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/apple-touch-icon.png",
  "./vendor/sql.js/sql-wasm.js",
  "./vendor/sql.js/sql-wasm.wasm",
  "./vendor/ts-fsrs/index.umd.js",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      await cache.addAll(
        // The current page has just fetched these assets.  Reusing the HTTP
        // cache avoids downloading the whole shell a second time on a first
        // visit; later online navigations refresh it through networkFirst().
        SHELL_ASSETS.map((asset) => new Request(new URL(asset, SCOPE_URL).href)),
      );
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter((name) => name.startsWith("wangquan-") && name !== SHELL_CACHE && name !== DATA_CACHE)
          .map((name) => caches.delete(name)),
      );
      await self.clients.claim();
    })(),
  );
});

async function fetchDictionary(request) {
  const cache = await caches.open(DATA_CACHE);
  const cached = await cache.match(request, { ignoreSearch: true });
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok) await cache.put(request, response.clone());
  return response;
}

async function warmDictionary() {
  const cache = await caches.open(DATA_CACHE);
  await Promise.all(
    [RUNTIME_DICTIONARY_URL, BOOTSTRAP_DICTIONARY_URL].map(async (url) => {
      if (await cache.match(url)) return;
      const response = await fetch(url, { cache: "no-cache" });
      if (!response.ok) throw new Error(`Dictionary cache failed: HTTP ${response.status}`);
      await cache.put(url, response.clone());
    }),
  );
}

async function cacheProvidedDictionary(data) {
  if (!(data?.payload instanceof ArrayBuffer) || data.payload.byteLength === 0) return false;
  const url = new URL(String(data.url || ""), SCOPE_URL);
  if (url.origin !== SCOPE_URL.origin || !DICTIONARY_URLS.has(url.href)) return false;
  const cache = await caches.open(DATA_CACHE);
  await cache.put(
    url.href,
    new Response(data.payload, {
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Word-Origin-Cache": "1",
      },
    }),
  );
  return true;
}

async function networkFirst(request, fallbackUrl = null) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const response = await fetch(request);
    if (response?.ok) await cache.put(request, response.clone());
    return response;
  } catch (error) {
    const cached =
      (await cache.match(request, { ignoreSearch: request.mode === "navigate" })) ||
      (fallbackUrl ? await cache.match(fallbackUrl) : undefined);
    if (cached) return cached;
    throw error;
  }
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== SCOPE_URL.origin || !url.pathname.startsWith(SCOPE_PATH)) return;
  if (url.pathname.startsWith(`${SCOPE_PATH}api/`)) return;
  if (DICTIONARY_PATHS.has(url.pathname)) {
    event.respondWith(fetchDictionary(request));
    return;
  }
  if (request.mode === "navigate") {
    event.respondWith(networkFirst(request, INDEX_URL));
    return;
  }
  event.respondWith(networkFirst(request));
});

self.addEventListener("message", (event) => {
  if (event.data?.type !== "CACHE_DICTIONARY") return;
  event.waitUntil(
    (async () => {
      try {
        // First visits hand over the bytes they already downloaded.  This
        // avoids downloading the dictionary a second time just to populate
        // the offline cache.
        const stored = await cacheProvidedDictionary(event.data);
        if (!stored) await warmDictionary();
      } catch (error) {
        console.warn("[wangquan] dictionary cache warm-up failed", error);
      }
    })(),
  );
});
