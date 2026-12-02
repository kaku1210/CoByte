// Zero-dependency on-demand Encrypted Media/Image Viewer (ui.media-viewer).
// Displays encrypted 360px WebP thumbnails with reserved aspect ratio (CLS = 0)
// and fetches full-resolution 64 KiB chunked AEAD payloads on demand via the host bridge.

export const MODULE_ID = "ui.media-viewer";

/** Filter attachment descriptors down to supported raster image attachments. */
export function selectImageAttachments(data) {
  const raw = Array.isArray(data?.attachments) ? data.attachments : [];
  return raw.filter(
    (item) =>
      item &&
      typeof item.id === "string" &&
      typeof item.mimeType === "string" &&
      item.mimeType.startsWith("image/"),
  );
}

export function mount(container, context) {
  const root = document.createElement("section");
  root.className = "mod-root mv-root";

  const header = document.createElement("div");
  header.className = "mod-toolbar";
  const countEl = document.createElement("span");
  countEl.className = "mod-meta";
  const zoomBtn = document.createElement("button");
  zoomBtn.type = "button";
  zoomBtn.className = "mod-btn";
  zoomBtn.textContent = "Zoom: Fit";
  zoomBtn.disabled = true;
  header.append(countEl, zoomBtn);

  const stage = document.createElement("div");
  stage.className = "mv-stage";

  const grid = document.createElement("div");
  grid.className = "mv-grid";
  grid.setAttribute("role", "list");
  grid.setAttribute("aria-label", "Conversation images");

  root.append(header, stage, grid);
  container.append(root);

  let attachments = selectImageAttachments(context?.initialData);
  let activeId = "";
  let zoomed = false;
  let disposed = false;
  const thumbUrls = new Map();
  const fullUrls = new Map();
  const pending = new Set();
  const failed = new Map();
  const thumbQueue = [];
  const queuedThumbs = new Set();
  let activeThumbLoads = 0;
  const MAX_CONCURRENT_THUMBS = 2;

  function revokeAll() {
    for (const url of thumbUrls.values()) URL.revokeObjectURL(url);
    for (const url of fullUrls.values()) URL.revokeObjectURL(url);
    thumbUrls.clear();
    fullUrls.clear();
  }

  function drainThumbQueue() {
    while (!disposed && activeThumbLoads < MAX_CONCURRENT_THUMBS && thumbQueue.length > 0) {
      const nextId = thumbQueue.shift();
      queuedThumbs.delete(nextId);
      if (!attachments.some((a) => a.id === nextId)) continue;
      if (
        thumbUrls.has(nextId) ||
        pending.has(`${nextId}:thumb`) ||
        failed.has(`${nextId}:thumb`)
      ) {
        continue;
      }
      activeThumbLoads++;
      void fetchAsset(nextId, false).finally(() => {
        activeThumbLoads--;
        drainThumbQueue();
      });
    }
  }

  function scheduleThumbnails() {
    if (disposed) return;
    for (const item of attachments) {
      const key = `${item.id}:thumb`;
      if (
        !thumbUrls.has(item.id) &&
        !pending.has(key) &&
        !failed.has(key) &&
        !queuedThumbs.has(item.id)
      ) {
        queuedThumbs.add(item.id);
        thumbQueue.push(item.id);
      }
    }
    drainThumbQueue();
  }

  async function fetchAsset(attachmentId, original) {
    const key = `${attachmentId}:${original ? "full" : "thumb"}`;
    if (pending.has(key)) return;
    failed.delete(key);
    pending.add(key);
    render();
    try {
      const result = await context?.invokeRpc?.("media.fetch", { attachmentId, original });
      if (disposed) return;
      if (!result?.ok || !(result.buffer instanceof ArrayBuffer)) {
        throw new Error(result?.error || "Image unavailable.");
      }
      const blob = new Blob([result.buffer], { type: result.mimeType || "image/webp" });
      const url = URL.createObjectURL(blob);
      const map = original ? fullUrls : thumbUrls;
      const previous = map.get(attachmentId);
      if (previous) URL.revokeObjectURL(previous);
      map.set(attachmentId, url);
      failed.delete(key);
      if (original) activeId = attachmentId;
    } catch (error) {
      if (!disposed) {
        failed.set(key, error instanceof Error ? error.message : "Image unavailable.");
      }
    } finally {
      pending.delete(key);
      if (!disposed) render();
    }
  }

  function renderStage() {
    stage.replaceChildren();
    const active = attachments.find((a) => a.id === activeId);
    if (!active) {
      zoomBtn.disabled = true;
      return;
    }
    const fullUrl = fullUrls.get(active.id);
    const thumbUrl = thumbUrls.get(active.id);
    const loadingFull = pending.has(`${active.id}:full`);
    zoomBtn.disabled = !fullUrl && !thumbUrl;

    const frame = document.createElement("div");
    frame.className = "mv-preview-box" + (zoomed ? " mv-zoomed" : "");

    if (fullUrl || thumbUrl) {
      const img = document.createElement("img");
      img.className = "mv-preview-img";
      img.width = 360;
      img.height = 240;
      img.src = fullUrl || thumbUrl;
      img.alt = active.name || "Encrypted image";
      frame.append(img);
    } else if (failed.has(`${active.id}:thumb`)) {
      const errText = document.createElement("p");
      errText.className = "mod-meta";
      errText.textContent = failed.get(`${active.id}:thumb`) || "Preview unavailable.";
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "mod-btn";
      retryBtn.textContent = "Retry preview";
      retryBtn.addEventListener("click", () => {
        void fetchAsset(active.id, false);
      });
      frame.append(errText, retryBtn);
    } else {
      const placeholder = document.createElement("p");
      placeholder.className = "mod-meta";
      placeholder.textContent = "Decrypting preview…";
      frame.append(placeholder);
    }

    const bar = document.createElement("div");
    bar.className = "mv-stage-bar";

    const info = document.createElement("span");
    info.className = "mod-meta";
    info.textContent = `${active.name || "Image"} · ${fullUrl ? "Full-res AEAD" : "360px WebP thumb"}`;

    const fullBtn = document.createElement("button");
    fullBtn.type = "button";
    fullBtn.className = "mod-btn mod-btn-primary";
    fullBtn.disabled = loadingFull || Boolean(fullUrl);
    fullBtn.textContent = fullUrl
      ? "Full resolution loaded"
      : loadingFull
        ? "Decrypting chunks…"
        : "Load full resolution";
    fullBtn.addEventListener("click", () => {
      void fetchAsset(active.id, true);
    });

    const quoteBtn = document.createElement("button");
    quoteBtn.type = "button";
    quoteBtn.className = "mod-btn";
    quoteBtn.textContent = "Reference";
    quoteBtn.addEventListener("click", () => {
      void context?.invokeRpc?.("composer.insert", {
        text: `Regarding image \`${active.name || active.id}\`: `,
        focus: true,
      });
    });

    bar.append(info, fullBtn, quoteBtn);
    stage.append(frame, bar);
  }

  function render() {
    countEl.textContent = `${attachments.length} encrypted ${attachments.length === 1 ? "image" : "images"}`;
    if (activeId && !attachments.some((a) => a.id === activeId)) activeId = "";
    if (!activeId && attachments.length) activeId = attachments[0].id;

    renderStage();
    grid.replaceChildren();

    if (!attachments.length) {
      const empty = document.createElement("p");
      empty.className = "mod-meta";
      empty.textContent = "No image attachments in the active conversation.";
      grid.append(empty);
      context?.reportHeight?.();
      return;
    }

    for (const item of attachments) {
      const thumbUrl = thumbUrls.get(item.id);
      const thumbFailed = failed.has(`${item.id}:thumb`);

      const card = document.createElement("button");
      card.type = "button";
      card.className = "mv-card" + (item.id === activeId ? " active" : "");
      card.setAttribute("role", "listitem");

      const thumbBox = document.createElement("div");
      thumbBox.className = "mv-thumb-box";
      if (thumbUrl) {
        const img = document.createElement("img");
        img.className = "mv-thumb-img";
        img.width = 160;
        img.height = 100;
        img.src = thumbUrl;
        img.alt = item.name || "Image thumbnail";
        thumbBox.append(img);
      } else {
        const loading = document.createElement("span");
        loading.className = "mod-meta";
        loading.textContent = pending.has(`${item.id}:thumb`)
          ? "Decrypting…"
          : thumbFailed
            ? "Unavailable (tap to retry)"
            : "360px WebP";
        thumbBox.append(loading);
      }

      const caption = document.createElement("span");
      caption.className = "mv-caption";
      caption.textContent = item.name || item.mimeType;

      card.append(thumbBox, caption);
      card.addEventListener("click", () => {
        activeId = item.id;
        zoomed = false;
        zoomBtn.textContent = "Zoom: Fit";
        if (thumbFailed && !pending.has(`${item.id}:thumb`)) {
          void fetchAsset(item.id, false);
          return;
        }
        render();
      });
      grid.append(card);
    }
    context?.reportHeight?.();
  }

  zoomBtn.addEventListener("click", () => {
    zoomed = !zoomed;
    zoomBtn.textContent = zoomed ? "Zoom: 1:1" : "Zoom: Fit";
    renderStage();
  });

  const unsubscribe = context?.onUpdate?.((update) => {
    if (update?.data) {
      attachments = selectImageAttachments(update.data);
      render();
      scheduleThumbnails();
    }
  });

  render();
  scheduleThumbnails();
  return () => {
    disposed = true;
    unsubscribe?.();
    revokeAll();
    root.remove();
  };
}
