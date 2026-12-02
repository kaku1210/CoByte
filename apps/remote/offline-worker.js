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

const REDACTED_TEMPLATES = {
  approval: { title: "CoByte", body: "An approval request is waiting for your review." },
  question: { title: "CoByte", body: "A conversation is waiting for your answer." },
  completed: { title: "CoByte", body: "A remote task has finished." },
  error: { title: "CoByte", body: "A remote task needs attention." },
  message: { title: "CoByte", body: "New activity in your remote workspace." },
  activity: { title: "CoByte", body: "A remote conversation needs your attention." },
};

function sanitizeTarget(raw) {
  const target = {};
  if (!raw || typeof raw !== "object") return target;
  if (typeof raw.hostId === "string" && raw.hostId.length > 0 && raw.hostId.length <= 128) {
    target.hostId = raw.hostId;
  }
  if (typeof raw.threadId === "string" && raw.threadId.length > 0 && raw.threadId.length <= 128) {
    target.threadId = raw.threadId;
  }
  if (
    typeof raw.requestId === "string" &&
    raw.requestId.length > 0 &&
    raw.requestId.length <= 128
  ) {
    target.requestId = raw.requestId;
  }
  if (raw.view === "thread" || raw.view === "approval" || raw.view === "plugins") {
    target.view = raw.view;
  }
  return target;
}

addEventListener("push", (event) => {
  // Always render redacted lock-screen text from local templates selected by a validated event type;
  // never echo arbitrary sender-supplied title/body text onto the lock screen.
  let eventType = "activity";
  let tag = "cobyte-remote";
  let target = {};
  try {
    const parsed = event.data?.json();
    if (parsed && typeof parsed === "object") {
      if (
        typeof parsed.eventType === "string" &&
        Object.prototype.hasOwnProperty.call(REDACTED_TEMPLATES, parsed.eventType)
      ) {
        eventType = parsed.eventType;
      } else if (parsed.target && typeof parsed.target === "object") {
        if (parsed.target.view === "approval" || parsed.target.requestId) {
          eventType = "approval";
        }
      }
      if (typeof parsed.tag === "string" && /^[a-zA-Z0-9._:-]{1,64}$/u.test(parsed.tag)) {
        tag = parsed.tag;
      }
      target = sanitizeTarget(parsed.target);
    }
  } catch {
    // Keep redacted fallback notification when push payload is empty or non-JSON.
  }
  const template = REDACTED_TEMPLATES[eventType];
  event.waitUntil(
    self.registration.showNotification(template.title, {
      body: template.body,
      tag,
      icon: new URL("icon.svg", self.registration.scope).href,
      data: { target },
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
