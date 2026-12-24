const CACHE = "slouchapp-v2";
const ASSETS = [
  "./",
  "./index.html",
  "./style.css",
  "./script.js",
  "./pip-overlay.js",
  "./pip-compat.js",
  "./onboarding.js",
  "./privacy.html",
  "./js/sensitivity.js",
  "./js/metrics.js",
  "./js/insights.js"
];

self.addEventListener("install", (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("slouchapp-") && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});
// Network first, so new releases reach returning users; the cache is the offline fallback.
self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET" || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(
    fetch(e.request, { cache: "no-cache" }).catch(async () =>
      (await caches.match(e.request, { ignoreSearch: true })) || Response.error())
  );
});
