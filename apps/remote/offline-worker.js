// Installed only for a persistent device. Cache only the public assets listed at build time.
const prefix = "cobyte-remote-shell-" + new URL(self.registration.scope).pathname + "-";
const cache = prefix + RELEASE_HASH;
const list = RELEASE_FILES.map((file) => new URL(file, self.registration.scope).href);
addEventListener("install", (event) =>
  event.waitUntil(
    (async () => {
      await (await caches.open(cache)).addAll(list);
      await self.skipWaiting();
    })(),
  ),
);
addEventListener("activate", (event) =>
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys())
        if (name.startsWith(prefix) && name !== cache) await caches.delete(name);
      await self.clients.claim();
    })(),
  ),
);
addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== location.origin || url.search) return;
  const path =
    url.href === self.registration.scope
      ? new URL("index.html", self.registration.scope).href
      : url.href;
  if (!list.includes(path)) return;
  event.respondWith(
    (async () => {
      try {
        return await fetch(request);
      } catch (error) {
        const cached = await caches.match(path);
        if (cached) return cached;
        throw error;
      }
    })(),
  );
});
