// Zero-dependency on-demand Read-Only Terminal/Log Stream Viewer (ui.terminal-lite).
// Strictly read-only (enforces SEC-04), bounded ring buffer, rAF-coalesced rendering.

export const MODULE_ID = "ui.terminal-lite";
export const DEFAULT_CAPACITY = 1000;

function stripAnsi(input) {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    if (input.charCodeAt(i) === 27 && input[i + 1] === "[") {
      i += 2;
      while (i < input.length && !/[A-Za-z]/u.test(input[i])) i++;
      continue;
    }
    out += input[i];
  }
  return out;
}

/** Strip ANSI escape codes safely and classify log line severity. */
export function normalizeLogLine(raw) {
  const clean = stripAnsi(String(raw));
  const lower = clean.toLowerCase();
  const level = /\b(?:error|fatal|failed|exception|panic)\b/u.test(lower)
    ? "error"
    : /\b(?:warn|warning|deprecated)\b/u.test(lower)
      ? "warn"
      : "info";
  return { text: clean, level };
}

/** Fixed-capacity ring buffer that evicts oldest entries without unbounded heap growth. */
export class BoundedLogBuffer {
  constructor(capacity = DEFAULT_CAPACITY) {
    this.capacity = Math.max(16, Math.floor(capacity));
    this.lines = [];
    this.dropped = 0;
    this.seq = 0;
  }

  push(chunk) {
    if (typeof chunk !== "string" || !chunk) return 0;
    const parts = chunk.split(/\r?\n/u);
    let added = 0;
    for (const part of parts) {
      if (!part.length && parts.length > 1) continue;
      const entry = { seq: ++this.seq, ...normalizeLogLine(part) };
      this.lines.push(entry);
      added++;
    }
    if (this.lines.length > this.capacity) {
      const overflow = this.lines.length - this.capacity;
      this.lines.splice(0, overflow);
      this.dropped += overflow;
    }
    return added;
  }

  replace(chunks) {
    this.lines = [];
    this.dropped = 0;
    this.seq = 0;
    for (const chunk of chunks) this.push(chunk);
  }

  query(filter = "", level = "all") {
    const q = filter.trim().toLowerCase();
    return this.lines.filter((entry) => {
      if (level !== "all" && entry.level !== level) return false;
      if (q && !entry.text.toLowerCase().includes(q)) return false;
      return true;
    });
  }
}

export function mount(container, context) {
  const root = document.createElement("section");
  root.className = "mod-root term-root";

  const toolbar = document.createElement("div");
  toolbar.className = "mod-toolbar";

  const search = document.createElement("input");
  search.type = "search";
  search.className = "mod-input";
  search.placeholder = "Filter read-only log stream…";
  search.setAttribute("aria-label", "Filter terminal logs");

  const levelSelect = document.createElement("select");
  levelSelect.className = "mod-select";
  levelSelect.setAttribute("aria-label", "Log level");
  for (const [value, label] of [
    ["all", "All"],
    ["error", "Errors"],
    ["warn", "Warnings"],
    ["info", "Info"],
  ]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    levelSelect.append(option);
  }

  const pauseBtn = document.createElement("button");
  pauseBtn.type = "button";
  pauseBtn.className = "mod-btn";
  pauseBtn.textContent = "Follow: On";

  toolbar.append(search, levelSelect, pauseBtn);

  const meta = document.createElement("div");
  meta.className = "mod-meta";

  const viewport = document.createElement("div");
  viewport.className = "term-viewport";
  viewport.setAttribute("role", "log");
  viewport.setAttribute("aria-label", "Read-only terminal output");
  viewport.setAttribute("aria-live", "off");

  root.append(toolbar, meta, viewport);
  container.append(root);

  const capacity = Number(context?.initialData?.capacity) || DEFAULT_CAPACITY;
  const buffer = new BoundedLogBuffer(capacity);
  let follow = true;
  let filterText = "";
  let level = "all";
  let rafId = 0;

  function loadChunks(data) {
    const chunks = Array.isArray(data?.logs)
      ? data.logs.filter((entry) => typeof entry === "string")
      : [];
    buffer.replace(chunks);
  }

  function flushRender() {
    rafId = 0;
    const rows = buffer.query(filterText, level);
    const fragment = document.createDocumentFragment();
    // Render bounded tail window so DOM size stays small and never stalls the main thread.
    const windowRows = rows.slice(-240);
    for (const row of windowRows) {
      const line = document.createElement("div");
      line.className = "term-line term-" + row.level;
      const num = document.createElement("span");
      num.className = "term-seq";
      num.textContent = String(row.seq);
      const txt = document.createElement("span");
      txt.className = "term-text";
      txt.textContent = row.text;
      line.append(num, txt);
      fragment.append(line);
    }
    if (!windowRows.length) {
      const empty = document.createElement("div");
      empty.className = "mod-meta";
      empty.textContent = "Read-only stream idle. Code/log outputs from this thread appear here.";
      fragment.append(empty);
    }
    viewport.replaceChildren(fragment);
    const evictedNote = buffer.dropped > 0 ? ` · ${buffer.dropped} oldest evicted` : "";
    meta.textContent = `Read-only · ${buffer.lines.length}/${buffer.capacity} buffered${evictedNote}`;
    if (follow) viewport.scrollTop = viewport.scrollHeight;
    context?.reportHeight?.();
  }

  function scheduleRender() {
    if (rafId) return;
    rafId = requestAnimationFrame(flushRender);
  }

  viewport.addEventListener(
    "scroll",
    () => {
      const atBottom = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop < 24;
      if (!atBottom && follow) {
        follow = false;
        pauseBtn.textContent = "Follow: Paused";
      }
    },
    { passive: true },
  );

  pauseBtn.addEventListener("click", () => {
    follow = !follow;
    pauseBtn.textContent = follow ? "Follow: On" : "Follow: Paused";
    if (follow) viewport.scrollTop = viewport.scrollHeight;
  });

  search.addEventListener("input", () => {
    filterText = search.value;
    scheduleRender();
  });

  levelSelect.addEventListener("change", () => {
    level = levelSelect.value;
    scheduleRender();
  });

  const unsubscribe = context?.onUpdate?.((update) => {
    if (update?.data) {
      loadChunks(update.data);
      scheduleRender();
    }
  });

  loadChunks(context?.initialData);
  flushRender();

  return () => {
    if (rafId) cancelAnimationFrame(rafId);
    unsubscribe?.();
    root.remove();
  };
}
