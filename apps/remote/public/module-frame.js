// A verified, self-contained module receives only its own DOM in an opaque origin.
let nonce;
let parentOrigin = "";
let cleanup;
const listeners = new Set();
const pendingRpc = new Map();

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme === "dark" ? "dark" : "light";
}

function reportHeight() {
  if (!nonce || !parentOrigin) return;
  const height = Math.max(180, Math.min(540, Math.ceil(document.documentElement.scrollHeight)));
  parent.postMessage({ type: "height.report", nonce, payload: { height } }, parentOrigin);
}

function invokeRpc(method, params) {
  if (!nonce || !parentOrigin) return Promise.resolve({ ok: false, error: "Sandbox not ready." });
  const requestId = crypto.randomUUID();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingRpc.delete(requestId);
      resolve({ ok: false, error: "Bridge request timed out." });
    }, 15000);
    pendingRpc.set(requestId, (payload) => {
      clearTimeout(timer);
      resolve(payload);
    });
    parent.postMessage(
      { type: "rpc.invoke", nonce, requestId, payload: { method, params } },
      parentOrigin,
    );
  });
}

addEventListener("message", async (event) => {
  if (event.source !== parent || event.origin !== new URL(location.href).origin) return;
  const message = event.data;
  if (message?.type === "init" && typeof message.nonce === "string" && !nonce) {
    nonce = message.nonce;
    parentOrigin = event.origin;
    if (message.theme) applyTheme(message.theme);
    parent.postMessage({ type: "ready", nonce }, parentOrigin);
    return;
  }
  if (!nonce || message?.nonce !== nonce) return;

  if (message.type === "rpc.result" && typeof message.requestId === "string") {
    const resolver = pendingRpc.get(message.requestId);
    if (resolver) {
      pendingRpc.delete(message.requestId);
      resolver(message.payload);
    }
    return;
  }

  if (message.type === "theme.sync" && message.payload && typeof message.payload === "object") {
    if (message.payload.theme) applyTheme(message.payload.theme);
    for (const listener of listeners) {
      try {
        listener(message.payload);
      } catch {
        // Keep other listeners isolated.
      }
    }
    return;
  }

  if (message.type === "mount" && message.bytes instanceof Uint8Array) {
    if (typeof cleanup === "function") {
      try {
        cleanup();
      } catch {}
      cleanup = undefined;
    }
    listeners.clear();
    if (message.theme) applyTheme(message.theme);
    const root = document.querySelector("main");
    root.replaceChildren();
    const url = URL.createObjectURL(new Blob([message.bytes], { type: "text/javascript" }));
    try {
      const module = await import(url);
      const context = {
        pluginId: typeof message.moduleId === "string" ? message.moduleId : "ui.module",
        version: typeof message.version === "string" ? message.version : "0.1.0",
        host: {
          surface: "mobile-pwa",
          locale: navigator.language || "en",
          theme: message.theme === "dark" ? "dark" : "light",
          apiVersion: "1.0.0",
        },
        initialData: message.data ?? {},
        invokeRpc,
        resolveAssetUrl: (relativePath) => String(relativePath),
        onUpdate(fn) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        reportHeight,
      };
      cleanup = await module.mount(root, context);
      reportHeight();
    } catch {
      root.textContent = "The verified module could not be opened.";
      reportHeight();
    } finally {
      URL.revokeObjectURL(url);
    }
  }
});
