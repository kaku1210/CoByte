// Zero-dependency on-demand Code Diff Viewer (ui.diff-viewer).
// Runs inside the opaque sandbox frame or desktop host without inline styles or innerHTML.

export const MODULE_ID = "ui.diff-viewer";

const MAX_DIFF_LINES = 4000;

/** Parse unified git diff text into structured per-file hunks with line numbers. */
export function parseUnifiedDiff(rawText) {
  const source = typeof rawText === "string" ? rawText : "";
  if (!source.trim()) return [];
  const rawLines = source.split(/\r?\n/u).slice(0, MAX_DIFF_LINES);
  const files = [];
  let current = null;
  let oldLine = 0;
  let newLine = 0;

  const ensureFile = (path) => {
    const file = { path, status: "M", additions: 0, deletions: 0, lines: [] };
    files.push(file);
    current = file;
    return file;
  };

  for (const line of rawLines) {
    if (line.startsWith("diff --git ")) {
      const match = /^diff --git a\/(.+?) b\/(.+)$/u.exec(line);
      ensureFile(match?.[2] ?? line.slice(11).trim());
      continue;
    }
    if (line.startsWith("new file mode")) {
      if (current) current.status = "A";
      continue;
    }
    if (line.startsWith("deleted file mode")) {
      if (current) current.status = "D";
      continue;
    }
    if (line.startsWith("--- ")) {
      if (!current) ensureFile(line.slice(4).replace(/^a\//u, "").trim() || "patch.diff");
      if (line.trim() === "--- /dev/null" && current) current.status = "A";
      continue;
    }
    if (line.startsWith("+++ ")) {
      const target = line.slice(4).replace(/^b\//u, "").trim();
      if (!current) ensureFile(target || "patch.diff");
      else if (target === "/dev/null") current.status = "D";
      else if (target) current.path = target;
      continue;
    }
    if (line.startsWith("@@ ")) {
      if (!current) ensureFile("patch.diff");
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(line);
      if (match) {
        oldLine = Number(match[1]);
        newLine = Number(match[2]);
      }
      current.lines.push({ kind: "hunk", oldLine: "", newLine: "", text: line });
      continue;
    }
    if (!current) {
      if (line.startsWith("+") || line.startsWith("-")) ensureFile("patch.diff");
      else continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      current.additions++;
      current.lines.push({ kind: "add", oldLine: "", newLine: String(newLine++), text: line });
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      current.deletions++;
      current.lines.push({ kind: "del", oldLine: String(oldLine++), newLine: "", text: line });
    } else if (line.startsWith(" ")) {
      current.lines.push({
        kind: "ctx",
        oldLine: String(oldLine++),
        newLine: String(newLine++),
        text: line,
      });
    } else if (line.startsWith("\\ No newline")) {
      current.lines.push({ kind: "meta", oldLine: "", newLine: "", text: line });
    }
  }
  return files;
}

/** Extract diff blocks from thread messages when no explicit diff payload is provided. */
export function extractDiffsFromData(data) {
  if (typeof data?.diffText === "string" && data.diffText.trim()) {
    return parseUnifiedDiff(data.diffText);
  }
  const chunks = Array.isArray(data?.diffs) ? data.diffs.filter((d) => typeof d === "string") : [];
  if (chunks.length) return parseUnifiedDiff(chunks.join("\n"));
  return [];
}

export function mount(container, context) {
  const root = document.createElement("section");
  root.className = "mod-root diff-root";

  const toolbar = document.createElement("div");
  toolbar.className = "mod-toolbar";
  const search = document.createElement("input");
  search.type = "search";
  search.className = "mod-input";
  search.placeholder = "Filter files or diff lines…";
  search.setAttribute("aria-label", "Filter diff");

  const wrapBtn = document.createElement("button");
  wrapBtn.type = "button";
  wrapBtn.className = "mod-btn";
  wrapBtn.textContent = "Wrap: Off";

  const quoteBtn = document.createElement("button");
  quoteBtn.type = "button";
  quoteBtn.className = "mod-btn mod-btn-primary";
  quoteBtn.textContent = "Quote file";

  toolbar.append(search, wrapBtn, quoteBtn);

  const fileList = document.createElement("div");
  fileList.className = "diff-files";
  fileList.setAttribute("role", "tablist");
  fileList.setAttribute("aria-label", "Changed files");

  const summary = document.createElement("div");
  summary.className = "mod-meta";

  const body = document.createElement("div");
  body.className = "diff-body";

  const pasteArea = document.createElement("textarea");
  pasteArea.className = "mod-textarea";
  pasteArea.rows = 4;
  pasteArea.placeholder = "No unified diff found in this thread yet. Paste a git diff to inspect…";
  pasteArea.setAttribute("aria-label", "Paste unified diff");

  root.append(toolbar, fileList, summary, body);
  container.append(root);

  let files = extractDiffsFromData(context?.initialData);
  let manualDiff = "";
  let selectedIdx = 0;
  let wrap = false;
  let query = "";

  const currentFiles = () => (manualDiff.trim() ? parseUnifiedDiff(manualDiff) : files);

  function renderView() {
    const list = currentFiles();
    const q = query.trim().toLowerCase();
    const filtered = q
      ? list.filter(
          (file) =>
            file.path.toLowerCase().includes(q) ||
            file.lines.some((line) => line.text.toLowerCase().includes(q)),
        )
      : list;

    fileList.replaceChildren();
    body.replaceChildren();

    if (!filtered.length) {
      summary.textContent = list.length
        ? "No diff lines match the current filter."
        : "0 diff files detected in the active conversation.";
      quoteBtn.disabled = true;
      if (!list.length) {
        pasteArea.value = manualDiff;
        body.append(pasteArea);
      }
      context?.reportHeight?.();
      return;
    }

    if (selectedIdx >= filtered.length) selectedIdx = 0;
    const active = filtered[selectedIdx];
    quoteBtn.disabled = false;

    let totalAdd = 0;
    let totalDel = 0;
    for (const file of filtered) {
      totalAdd += file.additions;
      totalDel += file.deletions;
    }
    summary.textContent = `${filtered.length} ${filtered.length === 1 ? "file" : "files"} · +${totalAdd} -${totalDel}`;

    filtered.forEach((file, index) => {
      const tab = document.createElement("button");
      tab.type = "button";
      tab.className = "diff-file-tab" + (index === selectedIdx ? " active" : "");
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-selected", String(index === selectedIdx));

      const statusBadge = document.createElement("span");
      statusBadge.className = "diff-status diff-status-" + file.status.toLowerCase();
      statusBadge.textContent = file.status;

      const name = document.createElement("span");
      name.className = "diff-file-name";
      name.textContent = file.path;

      const counts = document.createElement("span");
      counts.className = "diff-counts";
      counts.textContent = `+${file.additions}/-${file.deletions}`;

      tab.append(statusBadge, name, counts);
      tab.addEventListener("click", () => {
        selectedIdx = index;
        renderView();
      });
      fileList.append(tab);
    });

    const table = document.createElement("div");
    table.className = "diff-table" + (wrap ? " diff-wrap" : "");
    const visibleLines = q
      ? active.lines.filter(
          (line) =>
            line.kind === "hunk" ||
            active.path.toLowerCase().includes(q) ||
            line.text.toLowerCase().includes(q),
        )
      : active.lines;

    for (const line of visibleLines) {
      const row = document.createElement("div");
      row.className = "diff-line diff-" + line.kind;

      const oldCol = document.createElement("span");
      oldCol.className = "diff-num";
      oldCol.textContent = line.oldLine;

      const newCol = document.createElement("span");
      newCol.className = "diff-num";
      newCol.textContent = line.newLine;

      const code = document.createElement("span");
      code.className = "diff-code";
      code.textContent = line.text;

      row.append(oldCol, newCol, code);
      table.append(row);
    }
    body.append(table);
    context?.reportHeight?.();
  }

  search.addEventListener("input", () => {
    query = search.value;
    renderView();
  });

  pasteArea.addEventListener("input", () => {
    manualDiff = pasteArea.value;
    if (manualDiff.trim()) renderView();
  });

  wrapBtn.addEventListener("click", () => {
    wrap = !wrap;
    wrapBtn.textContent = wrap ? "Wrap: On" : "Wrap: Off";
    renderView();
  });

  quoteBtn.addEventListener("click", () => {
    const list = currentFiles();
    const active = list[selectedIdx];
    if (!active) return;
    const excerpt = active.lines
      .filter((line) => line.kind === "add" || line.kind === "del")
      .slice(0, 6)
      .map((line) => line.text)
      .join("\n");
    const prompt = `Review \`${active.path}\` (+${active.additions}/-${active.deletions}):\n\`\`\`diff\n${excerpt}\n\`\`\``;
    void context?.invokeRpc?.("composer.insert", { text: prompt, focus: true });
  });

  const unsubscribe = context?.onUpdate?.((update) => {
    if (update?.data) {
      files = extractDiffsFromData(update.data);
      renderView();
    }
  });

  renderView();
  return () => {
    unsubscribe?.();
    root.remove();
  };
}
