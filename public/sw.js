const STATIC_CACHE = "tether-static-v26";
const APP_SHELL = ["/", "/mini", "/offline", "/privacy", "/manifest.webmanifest", "/icon.svg", "/icon-maskable.svg", "/icon-192.png", "/icon-512.png", "/apple-touch-icon.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(STATIC_CACHE)
      .then((cache) => Promise.all(APP_SHELL.map((path) => cache.add(path).catch(() => undefined))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== STATIC_CACHE).map((key) => caches.delete(key))),
      )
      .then(() => self.clients.claim()),
  );
});

function bypassCache(request, url) {
  return (
    request.method !== "GET" ||
    url.origin !== self.location.origin ||
    url.pathname === "/sw.js" ||
    url.pathname === "/s" ||
    url.pathname.startsWith("/s/") ||
    url.pathname.startsWith("/api/")
  );
}

async function cachedNavigationFallback(cache, parsed) {
  const direct = await cache.match(parsed.pathname, { ignoreSearch: true, ignoreVary: true });
  if (direct) return direct;
  if (parsed.pathname === "/" || parsed.pathname === "") {
    const rootShell = await cache.match("/", { ignoreVary: true });
    if (rootShell) return rootShell;
  }
  return (
    (await cache.match("/offline", { ignoreVary: true })) ||
    (await cache.match("/", { ignoreVary: true })) ||
    new Response("Offline", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    })
  );
}

async function networkFirstNavigation(request, event) {
  const cache = await caches.open(STATIC_CACHE);
  const parsed = new URL(request.url);
  const hasQuery = Boolean(parsed.search);

  try {
    const response = await fetch(request);
    if (response.status >= 500) {
      return cachedNavigationFallback(cache, parsed);
    }
    if (response.ok && !hasQuery) {
      const copy = response.clone();
      event.waitUntil(cache.put(parsed.pathname, copy).catch(() => undefined));
    }
    return response;
  } catch {
    return cachedNavigationFallback(cache, parsed);
  }
}

async function networkFirstAsset(request, event) {
  const cache = await caches.open(STATIC_CACHE);
  try {
    const response = await fetch(request);
    if (response.status >= 500) {
      const cached = await cache.match(request);
      if (cached) return cached;
    }
    if (response.ok && response.type === "basic") {
      const copy = response.clone();
      event.waitUntil(cache.put(request, copy).catch(() => undefined));
    }
    return response;
  } catch {
    const cached = await cache.match(request);
    if (cached) return cached;
    return Response.error();
  }
}

async function cacheFirstAsset(request, event) {
  const cache = await caches.open(STATIC_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;

  try {
    const response = await fetch(request);
    if (response.ok && response.type === "basic") {
      const copy = response.clone();
      event.waitUntil(cache.put(request, copy).catch(() => undefined));
    }
    return response;
  } catch {
    return Response.error();
  }
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);

  if (bypassCache(request, url)) return;

  if (request.mode === "navigate") {
    event.respondWith(networkFirstNavigation(request, event));
    return;
  }

  if (url.pathname.startsWith("/_next/static/")) {
    event.respondWith(cacheFirstAsset(request, event));
    return;
  }

  if (
    url.pathname === "/manifest.webmanifest" ||
    request.destination === "manifest" ||
    ["style", "script", "font", "image"].includes(request.destination)
  ) {
    event.respondWith(networkFirstAsset(request, event));
  }
});
