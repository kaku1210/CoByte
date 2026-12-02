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

function buildTargetUrl(target) {
  const params = new URLSearchParams();
  if (target && typeof target === "object") {
    if (typeof target.hostId === "string" && target.hostId) params.set("host", target.hostId);
    if (typeof target.threadId === "string" && target.threadId)
      params.set("thread", target.threadId);
    if (typeof target.requestId === "string" && target.requestId)
      params.set("request", target.requestId);
    if (target.view === "thread" || target.view === "approval" || target.view === "plugins") {
      params.set("view", target.view);
    }
  }
  const dest = new URL("./", self.registration.scope);
  dest.search = params.toString();
  return dest.href;
}

addEventListener("push", (event) => {
  let payload = {
    title: "CoByte",
    body: "A remote conversation needs your attention.",
    tag: "cobyte-remote",
    target: {},
  };
  try {
    const parsed = event.data?.json();
    if (parsed && typeof parsed === "object") {
      payload = {
        title: typeof parsed.title === "string" && parsed.title ? parsed.title : payload.title,
        body: typeof parsed.body === "string" ? parsed.body : payload.body,
        tag: typeof parsed.tag === "string" ? parsed.tag : payload.tag,
        target: parsed.target && typeof parsed.target === "object" ? parsed.target : {},
      };
    }
  } catch {
    // Keep redacted fallback notification when push payload is empty or non-JSON.
  }
  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      tag: payload.tag,
      icon: new URL("icon.svg", self.registration.scope).href,
      data: { target: payload.target },
    }),
  );
});

addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = event.notification.data?.target ?? {};
  const url = buildTargetUrl(target);
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const win of windows) {
        if (win.url.startsWith(self.registration.scope)) {
          await win.focus();
          win.postMessage({ type: "cobyte.deeplink", target });
          return;
        }
      }
      if (self.clients.openWindow) await self.clients.openWindow(url);
    })(),
  );
});
