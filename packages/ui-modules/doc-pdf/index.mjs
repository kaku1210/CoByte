// Zero-dependency on-demand PDF Document Viewer (ui.doc-pdf).
// Parses PDF headers, metadata, page boxes, and FlateDecode/plain text streams inside the isolated
// sandbox iframe (connect-src 'none', style-src 'self') without external fonts or network calls.

export const MODULE_ID = "ui.doc-pdf";

const MAX_PDF_BYTES = 16 * 1024 * 1024;
const MAX_STREAM_OUT = 2 * 1024 * 1024;
const MAX_PAGES = 200;

/** Filter thread attachments down to PDF documents. */
export function selectPdfAttachments(data) {
  const raw = Array.isArray(data?.attachments) ? data.attachments : [];
  return raw.filter((item) => {
    if (!item || typeof item.id !== "string") return false;
    const mime = typeof item.mimeType === "string" ? item.mimeType.toLowerCase() : "";
    const name = typeof item.name === "string" ? item.name.toLowerCase() : "";
    return mime === "application/pdf" || name.endsWith(".pdf");
  });
}

function bytesToLatin1(bytes) {
  let out = "";
  const chunk = 8192;
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return out;
}

function decodePdfLiteralString(raw) {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = raw[++i];
    if (next === undefined) break;
    if (next === "n") out += "\n";
    else if (next === "r") out += "\r";
    else if (next === "t") out += "\t";
    else if (next === "b") out += "\b";
    else if (next === "f") out += "\f";
    else if (next === "(" || next === ")" || next === "\\") out += next;
    else if (next === "\r" || next === "\n") {
      if (next === "\r" && raw[i + 1] === "\n") i++;
    } else if (next >= "0" && next <= "7") {
      let oct = next;
      if (raw[i + 1] >= "0" && raw[i + 1] <= "7") oct += raw[++i];
      if (raw[i + 1] >= "0" && raw[i + 1] <= "7") oct += raw[++i];
      out += String.fromCharCode(parseInt(oct, 8));
    } else {
      out += next;
    }
  }
  return out;
}

function decodePdfHexString(hex) {
  const clean = hex.replace(/\s+/gu, "");
  const padded = clean.length % 2 === 1 ? clean + "0" : clean;
  const bytes = new Uint8Array(padded.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(padded.slice(i * 2, i * 2 + 2), 16) || 0;
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let text = "";
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      text += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
    }
    return text;
  }
  return bytesToLatin1(bytes);
}

async function inflateStreamBytes(input) {
  if (typeof DecompressionStream === "undefined") return null;
  for (const format of ["deflate", "deflate-raw"]) {
    try {
      const stream = new Blob([input]).stream().pipeThrough(new DecompressionStream(format));
      const reader = stream.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_STREAM_OUT) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return merged;
    } catch {
      // Try raw deflate fallback if zlib header is absent.
    }
  }
  return null;
}

/** Extract readable text lines from a decompressed PDF page content stream. */
export function extractPdfTextFromStream(streamText) {
  const lines = [];
  const source = typeof streamText === "string" ? streamText : "";
  const blocks = source.match(/BT[\s\S]*?ET/gu) ?? [];
  for (const block of blocks) {
    let currentLine = "";
    let i = 0;
    while (i < block.length) {
      const ch = block[i];
      if (ch === "(") {
        let depth = 1;
        let escaped = false;
        let start = i + 1;
        i++;
        while (i < block.length && depth > 0) {
          const c = block[i];
          if (escaped) escaped = false;
          else if (c === "\\") escaped = true;
          else if (c === "(") depth++;
          else if (c === ")") depth--;
          i++;
        }
        const raw = block.slice(start, i - 1);
        const tail = block.slice(i, i + 8).trimStart();
        if (
          tail.startsWith("Tj") ||
          tail.startsWith("'") ||
          tail.startsWith('"') ||
          tail.startsWith("]")
        ) {
          currentLine += decodePdfLiteralString(raw);
        }
        continue;
      }
      if (ch === "<" && block[i + 1] !== "<") {
        const end = block.indexOf(">", i + 1);
        if (end > i) {
          const hex = block.slice(i + 1, end);
          const tail = block.slice(end + 1, end + 9).trimStart();
          if (tail.startsWith("Tj") || tail.startsWith("'") || tail.startsWith("]")) {
            currentLine += decodePdfHexString(hex);
          }
          i = end + 1;
          continue;
        }
      }
      if (ch === "[") {
        // Parse TJ array: [(Hello) -20 ( world)] TJ
        let j = i + 1;
        let piece = "";
        while (j < block.length && block[j] !== "]") {
          if (block[j] === "(") {
            let depth = 1;
            let escaped = false;
            const s = j + 1;
            j++;
            while (j < block.length && depth > 0) {
              const c = block[j];
              if (escaped) escaped = false;
              else if (c === "\\") escaped = true;
              else if (c === "(") depth++;
              else if (c === ")") depth--;
              j++;
            }
            piece += decodePdfLiteralString(block.slice(s, j - 1));
          } else if (block[j] === "<" && block[j + 1] !== "<") {
            const end = block.indexOf(">", j + 1);
            if (end > j) {
              piece += decodePdfHexString(block.slice(j + 1, end));
              j = end + 1;
            } else {
              j++;
            }
          } else {
            const numMatch = /^-?\d+(?:\.\d+)?/u.exec(block.slice(j));
            if (numMatch) {
              if (Number(numMatch[0]) < -120) piece += " ";
              j += numMatch[0].length;
            } else {
              j++;
            }
          }
        }
        const tail = block.slice(j + 1, j + 10).trimStart();
        if (tail.startsWith("TJ")) {
          currentLine += piece;
          i = j + 1;
          continue;
        }
      }
      if (
        (ch === "T" &&
          (block[i + 1] === "*" ||
            block[i + 1] === "d" ||
            block[i + 1] === "D" ||
            block[i + 1] === "m")) ||
        ch === "'"
      ) {
        const trimmed = currentLine.replace(/\s+/gu, " ").trim();
        if (trimmed) lines.push(trimmed);
        currentLine = "";
        i += ch === "'" ? 1 : 2;
        continue;
      }
      i++;
    }
    const finalLine = currentLine.replace(/\s+/gu, " ").trim();
    if (finalLine) lines.push(finalLine);
  }
  return lines;
}

function readInfoField(text, fieldName) {
  const lit = new RegExp(`/${fieldName}\\s*\\(((?:\\\\.|[^()\\\\])*)\\)`, "u").exec(text);
  if (lit?.[1]) return decodePdfLiteralString(lit[1]).trim();
  const hex = new RegExp(`/${fieldName}\\s*<([0-9A-Fa-f\\s]+)>`, "u").exec(text);
  if (hex?.[1]) return decodePdfHexString(hex[1]).trim();
  return "";
}

/** Parse a binary PDF buffer into metadata, page geometry, and per-page extracted text lines. */
export async function parsePdfBytes(input, fileName = "document.pdf") {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength > MAX_PDF_BYTES) {
    throw new Error("PDF exceeds the 16 MiB mobile safety limit.");
  }
  const head = bytesToLatin1(bytes.subarray(0, Math.min(1024, bytes.byteLength)));
  const verMatch = /%PDF-(\d+\.\d+)/u.exec(head);
  if (!verMatch) {
    throw new Error("File is not a valid PDF document.");
  }
  const version = verMatch[1];
  const raw = bytesToLatin1(bytes);

  const metadata = {
    title: readInfoField(raw, "Title") || fileName,
    author: readInfoField(raw, "Author"),
    subject: readInfoField(raw, "Subject"),
    creator: readInfoField(raw, "Creator"),
  };

  // Index indirect objects: "N G obj ... endobj"
  const objects = new Map();
  const objRegex = /(\d+)\s+(\d+)\s+obj\b([\s\S]*?)endobj/gu;
  let match;
  while ((match = objRegex.exec(raw)) !== null) {
    const objId = `${match[1]} ${match[2]}`;
    const body = match[3] ?? "";
    const objStart = match.index + match[0].indexOf(body);
    objects.set(objId, { id: objId, body, bodyStart: objStart });
  }

  async function resolveStreamText(obj) {
    if (!obj) return "";
    const streamIdx = obj.body.indexOf("stream");
    const endIdx = obj.body.lastIndexOf("endstream");
    if (streamIdx < 0 || endIdx <= streamIdx) return "";
    const dict = obj.body.slice(0, streamIdx);
    let dataStart = streamIdx + 6;
    if (obj.body[dataStart] === "\r" && obj.body[dataStart + 1] === "\n") dataStart += 2;
    else if (obj.body[dataStart] === "\n" || obj.body[dataStart] === "\r") dataStart += 1;
    let dataEnd = endIdx;
    while (
      dataEnd > dataStart &&
      (obj.body[dataEnd - 1] === "\n" || obj.body[dataEnd - 1] === "\r")
    ) {
      dataEnd--;
    }
    const absStart = obj.bodyStart + dataStart;
    const absEnd = obj.bodyStart + dataEnd;
    const slice = bytes.subarray(absStart, absEnd);
    if (/\/FlateDecode\b/u.test(dict)) {
      const inflated = await inflateStreamBytes(slice);
      return inflated ? new TextDecoder("latin1").decode(inflated) : "";
    }
    if (/\/DCTDecode\b|\/JPXDecode\b|\/JBIG2Decode\b/u.test(dict)) {
      return "";
    }
    return bytesToLatin1(slice);
  }

  const pages = [];
  for (const obj of objects.values()) {
    if (pages.length >= MAX_PAGES) break;
    if (!/\/Type\s*\/Page\b/u.test(obj.body) || /\/Type\s*\/Pages\b/u.test(obj.body)) continue;
    const boxMatch = /\/MediaBox\s*\[\s*([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s*\]/u.exec(
      obj.body,
    );
    const widthPt = boxMatch
      ? Math.max(72, Math.round(Number(boxMatch[3]) - Number(boxMatch[1])))
      : 612;
    const heightPt = boxMatch
      ? Math.max(72, Math.round(Number(boxMatch[4]) - Number(boxMatch[2])))
      : 792;

    const contentRefs = [];
    const singleRef = /\/Contents\s+(\d+\s+\d+)\s+R/u.exec(obj.body);
    if (singleRef?.[1]) {
      contentRefs.push(singleRef[1]);
    } else {
      const arrayRef = /\/Contents\s*\[([\s\S]*?)\]/u.exec(obj.body);
      if (arrayRef?.[1]) {
        const refMatches = arrayRef[1].matchAll(/(\d+\s+\d+)\s+R/gu);
        for (const r of refMatches) contentRefs.push(r[1]);
      }
    }

    const lines = [];
    for (const ref of contentRefs) {
      const contentObj = objects.get(ref);
      const streamText = await resolveStreamText(contentObj);
      if (streamText) lines.push(...extractPdfTextFromStream(streamText));
    }

    pages.push({
      number: pages.length + 1,
      widthPt,
      heightPt,
      lines,
    });
  }

  // Fallback for linearized/object-stream PDFs where /Type /Page was inside an ObjStm.
  if (!pages.length) {
    const fallbackLines = [];
    for (const obj of objects.values()) {
      const text = await resolveStreamText(obj);
      if (text) fallbackLines.push(...extractPdfTextFromStream(text));
    }
    pages.push({
      number: 1,
      widthPt: 612,
      heightPt: 792,
      lines: fallbackLines,
    });
  }

  return {
    fileName,
    version,
    sizeBytes: bytes.byteLength,
    objectCount: objects.size,
    metadata,
    pages,
  };
}

export function mount(container, context) {
  const root = document.createElement("section");
  root.className = "mod-root doc-root";

  const toolbar = document.createElement("div");
  toolbar.className = "mod-toolbar";

  const selectEl = document.createElement("select");
  selectEl.className = "mod-select";
  selectEl.setAttribute("aria-label", "Select PDF attachment");

  const searchInput = document.createElement("input");
  searchInput.type = "search";
  searchInput.className = "mod-input";
  searchInput.placeholder = "Search text in PDF…";
  searchInput.setAttribute("aria-label", "Search PDF text");

  const fileLabel = document.createElement("label");
  fileLabel.className = "mod-btn doc-upload-btn";
  fileLabel.textContent = "Open local PDF";
  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.accept = ".pdf,application/pdf";
  fileInput.className = "mod-sr-file";
  fileLabel.append(fileInput);

  toolbar.append(selectEl, searchInput, fileLabel);

  const navBar = document.createElement("div");
  navBar.className = "mod-toolbar doc-nav";

  const prevBtn = document.createElement("button");
  prevBtn.type = "button";
  prevBtn.className = "mod-btn";
  prevBtn.textContent = "← Prev";

  const pageMeta = document.createElement("span");
  pageMeta.className = "mod-meta";

  const nextBtn = document.createElement("button");
  nextBtn.type = "button";
  nextBtn.className = "mod-btn";
  nextBtn.textContent = "Next →";

  const zoomBtn = document.createElement("button");
  zoomBtn.type = "button";
  zoomBtn.className = "mod-btn";
  zoomBtn.textContent = "Scale: 100%";

  const quoteBtn = document.createElement("button");
  quoteBtn.type = "button";
  quoteBtn.className = "mod-btn mod-btn-primary";
  quoteBtn.textContent = "Quote page";

  navBar.append(prevBtn, pageMeta, nextBtn, zoomBtn, quoteBtn);

  const infoBar = document.createElement("div");
  infoBar.className = "mod-meta";

  const viewport = document.createElement("div");
  viewport.className = "doc-stage";

  root.append(toolbar, navBar, infoBar, viewport);
  container.append(root);

  let attachments = selectPdfAttachments(context?.initialData);
  let activeAttachmentId = attachments[0]?.id ?? "";
  let parsedDoc = null;
  let pageIndex = 0;
  let scaleMode = 0; // 0: 100%, 1: 120%
  let searchQuery = "";
  let loading = false;
  let loadError = "";
  let disposed = false;
  const parsedCache = new Map();

  async function loadAttachment(attachmentId) {
    const att = attachments.find((item) => item.id === attachmentId);
    if (!att) return;
    activeAttachmentId = attachmentId;
    if (parsedCache.has(attachmentId)) {
      parsedDoc = parsedCache.get(attachmentId);
      pageIndex = 0;
      loadError = "";
      render();
      return;
    }
    loading = true;
    loadError = "";
    render();
    try {
      const res = await context?.invokeRpc?.("document.fetch", { attachmentId });
      if (disposed) return;
      if (!res?.ok || !(res.buffer instanceof ArrayBuffer)) {
        throw new Error(res?.error || "Encrypted PDF unavailable.");
      }
      const doc = await parsePdfBytes(new Uint8Array(res.buffer), att.name || "document.pdf");
      if (disposed) return;
      parsedCache.set(attachmentId, doc);
      parsedDoc = doc;
      pageIndex = 0;
    } catch (error) {
      if (!disposed) {
        loadError = error instanceof Error ? error.message : "Could not open PDF.";
      }
    } finally {
      loading = false;
      if (!disposed) render();
    }
  }

  function renderSelector() {
    selectEl.replaceChildren();
    if (!attachments.length) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "No thread PDFs";
      selectEl.append(opt);
      selectEl.disabled = true;
      return;
    }
    selectEl.disabled = false;
    for (const att of attachments) {
      const opt = document.createElement("option");
      opt.value = att.id;
      opt.textContent = att.name || att.id;
      selectEl.append(opt);
    }
    selectEl.value = activeAttachmentId;
  }

  function render() {
    renderSelector();
    viewport.replaceChildren();

    if (loading) {
      infoBar.textContent = "Decrypting 64 KiB AEAD PDF chunks…";
      prevBtn.disabled = true;
      nextBtn.disabled = true;
      quoteBtn.disabled = true;
      pageMeta.textContent = "Loading…";
      context?.reportHeight?.();
      return;
    }

    if (loadError) {
      infoBar.textContent = loadError;
      const errBox = document.createElement("div");
      errBox.className = "doc-empty";
      errBox.textContent = loadError;
      viewport.append(errBox);
      prevBtn.disabled = true;
      nextBtn.disabled = true;
      quoteBtn.disabled = true;
      pageMeta.textContent = "Error";
      context?.reportHeight?.();
      return;
    }

    if (!parsedDoc) {
      infoBar.textContent = "Open a PDF from this thread or pick a local PDF to inspect offline.";
      pageMeta.textContent = "0 / 0";
      prevBtn.disabled = true;
      nextBtn.disabled = true;
      quoteBtn.disabled = true;
      const empty = document.createElement("div");
      empty.className = "doc-empty";
      empty.textContent = "No PDF loaded yet.";
      viewport.append(empty);
      context?.reportHeight?.();
      return;
    }

    const totalPages = parsedDoc.pages.length;
    if (pageIndex >= totalPages) pageIndex = Math.max(0, totalPages - 1);
    const page = parsedDoc.pages[pageIndex];

    prevBtn.disabled = pageIndex <= 0;
    nextBtn.disabled = pageIndex >= totalPages - 1;
    quoteBtn.disabled = !page;
    pageMeta.textContent = `Page ${page.number} / ${totalPages}`;

    const sizeKb = (parsedDoc.sizeBytes / 1024).toFixed(1);
    const authorPart = parsedDoc.metadata.author ? ` · ${parsedDoc.metadata.author}` : "";
    infoBar.textContent = `${parsedDoc.metadata.title} · PDF ${parsedDoc.version} · ${sizeKb} KB · ${page.widthPt}×${page.heightPt}pt${authorPart}`;

    const q = searchQuery.trim().toLowerCase();
    const sheet = document.createElement("article");
    sheet.className = "doc-pdf-sheet" + (scaleMode === 1 ? " doc-zoom-lg" : "");

    const sheetHead = document.createElement("header");
    sheetHead.className = "doc-sheet-head";
    const headTitle = document.createElement("strong");
    headTitle.textContent = `${parsedDoc.metadata.title} — Page ${page.number}`;
    const dimTag = document.createElement("span");
    dimTag.className = "mod-tag";
    dimTag.textContent = `${page.widthPt}×${page.heightPt} pt`;
    sheetHead.append(headTitle, dimTag);
    sheet.append(sheetHead);

    const visibleLines = q
      ? page.lines.filter((line) => line.toLowerCase().includes(q))
      : page.lines;

    if (visibleLines.length) {
      if (q) {
        const matchNote = document.createElement("p");
        matchNote.className = "mod-meta";
        matchNote.textContent = `${visibleLines.length} matching line(s) on page ${page.number}.`;
        sheet.append(matchNote);
      }
      for (const line of visibleLines) {
        const p = document.createElement("p");
        p.className = "doc-pdf-line";
        p.textContent = line;
        sheet.append(p);
      }
    } else {
      const note = document.createElement("p");
      note.className = "mod-meta";
      note.textContent = q
        ? `No lines matching "${searchQuery}" on page ${page.number}.`
        : "This page contains vector or scanned image streams without an inline text layer.";
      sheet.append(note);
    }

    viewport.append(sheet);
    context?.reportHeight?.();
  }

  selectEl.addEventListener("change", () => {
    if (selectEl.value) void loadAttachment(selectEl.value);
  });

  prevBtn.addEventListener("click", () => {
    if (pageIndex > 0) {
      pageIndex--;
      render();
    }
  });

  nextBtn.addEventListener("click", () => {
    if (parsedDoc && pageIndex < parsedDoc.pages.length - 1) {
      pageIndex++;
      render();
    }
  });

  zoomBtn.addEventListener("click", () => {
    scaleMode = scaleMode === 0 ? 1 : 0;
    zoomBtn.textContent = scaleMode === 1 ? "Scale: 120%" : "Scale: 100%";
    render();
  });

  searchInput.addEventListener("input", () => {
    searchQuery = searchInput.value;
    render();
  });

  quoteBtn.addEventListener("click", () => {
    if (!parsedDoc) return;
    const page = parsedDoc.pages[pageIndex];
    if (!page) return;
    const excerpt = page.lines.slice(0, 6).join("\n") || "(no selectable text on this page)";
    const prompt = `Regarding PDF \`${parsedDoc.fileName}\` (page ${page.number}/${parsedDoc.pages.length}):\n> ${excerpt.replace(/\n/gu, "\n> ")}\n`;
    void context?.invokeRpc?.("composer.insert", { text: prompt, focus: true });
  });

  fileInput.addEventListener("change", async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    loading = true;
    loadError = "";
    render();
    try {
      const buf = await file.arrayBuffer();
      if (disposed) return;
      parsedDoc = await parsePdfBytes(new Uint8Array(buf), file.name);
      pageIndex = 0;
    } catch (error) {
      if (!disposed) {
        loadError = error instanceof Error ? error.message : "Could not read local PDF.";
      }
    } finally {
      loading = false;
      fileInput.value = "";
      if (!disposed) render();
    }
  });

  const unsubscribe = context?.onUpdate?.((update) => {
    if (update?.data) {
      attachments = selectPdfAttachments(update.data);
      if (activeAttachmentId && !attachments.some((a) => a.id === activeAttachmentId)) {
        activeAttachmentId = attachments[0]?.id ?? "";
      }
      if (!parsedDoc && activeAttachmentId) {
        void loadAttachment(activeAttachmentId);
      } else {
        render();
      }
    }
  });

  if (activeAttachmentId) {
    void loadAttachment(activeAttachmentId);
  } else {
    render();
  }

  return () => {
    disposed = true;
    unsubscribe?.();
    parsedCache.clear();
    root.remove();
  };
}
