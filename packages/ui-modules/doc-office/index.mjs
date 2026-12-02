// Zero-dependency on-demand Office Document Viewer (ui.doc-office).
// Reads OOXML ZIP archives (.docx, .xlsx, .pptx) via native DecompressionStream("deflate-raw")
// and CSV/TSV files inside the isolated sandbox iframe without external WASM or network requests.

export const MODULE_ID = "ui.doc-office";

const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 256;
const MAX_XML_ENTRY_BYTES = 4 * 1024 * 1024;
const MAX_TABLE_ROWS = 200;
const MAX_TABLE_COLS = 32;

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

/** Detect supported Office/spreadsheet kind from filename or MIME type. */
export function detectOfficeKind(fileName = "", mimeType = "") {
  const lowerName = String(fileName).toLowerCase();
  const lowerMime = String(mimeType).toLowerCase();
  if (lowerMime === DOCX_MIME || lowerName.endsWith(".docx")) return "docx";
  if (lowerMime === XLSX_MIME || lowerName.endsWith(".xlsx")) return "xlsx";
  if (lowerMime === PPTX_MIME || lowerName.endsWith(".pptx")) return "pptx";
  if (lowerMime === "text/csv" || lowerName.endsWith(".csv") || lowerName.endsWith(".tsv"))
    return "csv";
  return null;
}

/** Filter thread attachments down to supported Office & CSV documents. */
export function selectOfficeAttachments(data) {
  const raw = Array.isArray(data?.attachments) ? data.attachments : [];
  return raw.filter(
    (item) =>
      item &&
      typeof item.id === "string" &&
      detectOfficeKind(item.name || "", item.mimeType || "") !== null,
  );
}

async function inflateRaw(compressed) {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("Browser DecompressionStream API is required to read Office files.");
  }
  const stream = new Blob([compressed])
    .stream()
    .pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_XML_ENTRY_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error("Office XML entry exceeds safety limit.");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Extract safe XML/text entries from a ZIP archive with zip-bomb and path-traversal guards. */
export async function readZipEntries(input, filter) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength > MAX_ARCHIVE_BYTES) {
    throw new Error("Archive exceeds the 16 MiB mobile safety limit.");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocdOffset = -1;
  const searchFloor = Math.max(0, bytes.byteLength - 65558);
  for (let i = bytes.byteLength - 22; i >= searchFloor; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error("Invalid Office archive (missing ZIP directory).");

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error("Office archive exceeds maximum entry count.");
  }
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const entries = new Map();

  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > bytes.byteLength || view.getUint32(cursor, true) !== 0x02014b50) {
      throw new Error("Malformed ZIP central directory entry.");
    }
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLen));
    cursor += 46 + nameLen + extraLen + commentLen;

    if (name.includes("..") || name.startsWith("/") || name.endsWith("/")) continue;
    if (filter && !filter(name)) continue;
    if (uncompressedSize > MAX_XML_ENTRY_BYTES) {
      throw new Error(`Archive entry ${name} exceeds safety limit.`);
    }
    if (
      localHeaderOffset + 30 > bytes.byteLength ||
      view.getUint32(localHeaderOffset, true) !== 0x04034b50
    ) {
      throw new Error("Malformed ZIP local file header.");
    }
    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > bytes.byteLength) throw new Error("Truncated ZIP entry data.");

    const slice = bytes.subarray(dataStart, dataEnd);
    let contentBytes;
    if (method === 0) contentBytes = slice;
    else if (method === 8) contentBytes = await inflateRaw(slice);
    else continue;

    entries.set(name, decoder.decode(contentBytes));
  }
  return entries;
}

function decodeXmlEntities(text) {
  return String(text)
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&#(\d+);/gu, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/gu, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&amp;/gu, "&");
}

function extractTagText(xml, tagName) {
  const regex = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, "gu");
  const parts = [];
  let m;
  while ((m = regex.exec(xml)) !== null) {
    parts.push(decodeXmlEntities(m[1] ?? ""));
  }
  return parts.join("");
}

/** Parse word/document.xml into structured headings, paragraphs, and tables. */
export function parseDocxXml(xml) {
  const blocks = [];
  const bodyMatch = /<w:body\b[^>]*>([\s\S]*?)<\/w:body>/u.exec(xml);
  const body = bodyMatch?.[1] ?? xml;
  const tokenRegex = /<w:tbl\b[^>]*>[\s\S]*?<\/w:tbl>|<w:p\b[^>]*>[\s\S]*?<\/w:p>/gu;
  let m;
  while ((m = tokenRegex.exec(body)) !== null) {
    const chunk = m[0];
    if (chunk.startsWith("<w:tbl")) {
      const rows = [];
      const rowMatches = chunk.match(/<w:tr\b[^>]*>[\s\S]*?<\/w:tr>/gu) ?? [];
      for (const rowXml of rowMatches.slice(0, MAX_TABLE_ROWS)) {
        const cellMatches = rowXml.match(/<w:tc\b[^>]*>[\s\S]*?<\/w:tc>/gu) ?? [];
        rows.push(
          cellMatches
            .slice(0, MAX_TABLE_COLS)
            .map((cellXml) => extractTagText(cellXml, "w:t").trim()),
        );
      }
      if (rows.length) blocks.push({ kind: "table", rows });
      continue;
    }
    const text = extractTagText(chunk, "w:t").trim();
    if (!text) continue;
    const styleMatch = /<w:pStyle\b[^>]*w:val="([^"]+)"/u.exec(chunk);
    const style = styleMatch?.[1] ?? "";
    const headingMatch = /^Heading([1-6])$/iu.exec(style);
    if (headingMatch) {
      blocks.push({ kind: "heading", level: Number(headingMatch[1]), text });
    } else {
      blocks.push({ kind: "paragraph", text });
    }
  }
  return blocks;
}

function colRefToIndex(ref) {
  const letters = /^([A-Z]+)/u.exec(ref)?.[1] ?? "";
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, idx - 1);
}

/** Parse xl/workbook.xml, sharedStrings.xml, and worksheets into structured sheets. */
export function parseXlsxEntries(entries) {
  const sharedStrings = [];
  const ssXml = entries.get("xl/sharedStrings.xml") ?? "";
  const siMatches = ssXml.match(/<si\b[^>]*>[\s\S]*?<\/si>/gu) ?? [];
  for (const si of siMatches) {
    sharedStrings.push(extractTagText(si, "t"));
  }

  const sheetNames = [];
  const wbXml = entries.get("xl/workbook.xml") ?? "";
  const sheetTagRegex = /<sheet\b[^>]*name="([^"]+)"/gu;
  let sm;
  while ((sm = sheetTagRegex.exec(wbXml)) !== null) {
    sheetNames.push(decodeXmlEntities(sm[1]));
  }

  const sheetPaths = Array.from(entries.keys())
    .filter((key) => /^xl\/worksheets\/sheet\d+\.xml$/u.test(key))
    .sort((a, b) => {
      const na = Number(/sheet(\d+)\.xml$/u.exec(a)?.[1] ?? 0);
      const nb = Number(/sheet(\d+)\.xml$/u.exec(b)?.[1] ?? 0);
      return na - nb;
    });

  return sheetPaths.map((path, index) => {
    const xml = entries.get(path) ?? "";
    const rowMatches = xml.match(/<row\b[^>]*>[\s\S]*?<\/row>/gu) ?? [];
    const rows = [];
    let maxCols = 0;
    for (const rowXml of rowMatches.slice(0, MAX_TABLE_ROWS)) {
      const cells = [];
      const cellRegex = /<c\b([^>]*)>([\s\S]*?)<\/c>/gu;
      let cm;
      while ((cm = cellRegex.exec(rowXml)) !== null) {
        const attrs = cm[1] ?? "";
        const inner = cm[2] ?? "";
        const refMatch = /\br="([A-Z]+\d+)"/u.exec(attrs);
        const typeMatch = /\bt="([^"]+)"/u.exec(attrs);
        const colIdx = refMatch ? colRefToIndex(refMatch[1]) : cells.length;
        if (colIdx >= MAX_TABLE_COLS) continue;
        let value = "";
        if (typeMatch?.[1] === "s") {
          const idx = Number(extractTagText(inner, "v").trim());
          value = sharedStrings[idx] ?? "";
        } else if (typeMatch?.[1] === "inlineStr") {
          value = extractTagText(inner, "t");
        } else {
          value = extractTagText(inner, "v") || extractTagText(inner, "t");
        }
        cells[colIdx] = value.trim();
        if (colIdx + 1 > maxCols) maxCols = colIdx + 1;
      }
      if (cells.length) rows.push(cells);
    }
    const normalizedRows = rows.map((r) => {
      const padded = new Array(maxCols).fill("");
      for (let c = 0; c < Math.min(r.length, maxCols); c++) padded[c] = r[c] ?? "";
      return padded;
    });
    return {
      name: sheetNames[index] || `Sheet ${index + 1}`,
      rows: normalizedRows,
    };
  });
}

/** Parse ppt/slides/slide*.xml into ordered presentation slides. */
export function parsePptxEntries(entries) {
  const slidePaths = Array.from(entries.keys())
    .filter((key) => /^ppt\/slides\/slide\d+\.xml$/u.test(key))
    .sort((a, b) => {
      const na = Number(/slide(\d+)\.xml$/u.exec(a)?.[1] ?? 0);
      const nb = Number(/slide(\d+)\.xml$/u.exec(b)?.[1] ?? 0);
      return na - nb;
    });

  return slidePaths.map((path, index) => {
    const xml = entries.get(path) ?? "";
    const paragraphs = [];
    const pMatches = xml.match(/<a:p\b[^>]*>[\s\S]*?<\/a:p>/gu) ?? [];
    for (const pXml of pMatches) {
      const line = extractTagText(pXml, "a:t").trim();
      if (line) paragraphs.push(line);
    }
    const [title, ...bullets] = paragraphs;
    return {
      number: index + 1,
      title: title || `Slide ${index + 1}`,
      bullets,
    };
  });
}

function parseCsvText(rawText, delimiter) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < rawText.length; i++) {
    const ch = rawText[i];
    if (inQuotes) {
      if (ch === '"' && rawText[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field.trim());
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && rawText[i + 1] === "\n") i++;
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) rows.push(row.slice(0, MAX_TABLE_COLS));
      row = [];
      field = "";
      if (rows.length >= MAX_TABLE_ROWS) break;
    } else {
      field += ch;
    }
  }
  if ((field.length > 0 || row.length > 0) && rows.length < MAX_TABLE_ROWS) {
    row.push(field.trim());
    if (row.some((cell) => cell.length > 0)) rows.push(row.slice(0, MAX_TABLE_COLS));
  }
  return rows;
}

/** Parse DOCX, XLSX, PPTX, or CSV bytes into a normalized cross-surface office preview model. */
export async function parseOfficeDocument(input, fileName = "document.docx", mimeType = "") {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const kind = detectOfficeKind(fileName, mimeType);
  if (!kind) throw new Error("Unsupported Office format. Supported: DOCX, XLSX, PPTX, CSV.");

  if (kind === "csv") {
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    const delimiter = fileName.toLowerCase().endsWith(".tsv") ? "\t" : ",";
    return {
      kind: "xlsx",
      fileName,
      sizeBytes: bytes.byteLength,
      sheets: [{ name: fileName, rows: parseCsvText(text, delimiter) }],
    };
  }

  const entries = await readZipEntries(bytes, (name) => name.endsWith(".xml"));
  if (kind === "docx") {
    const docXml = entries.get("word/document.xml");
    if (!docXml) throw new Error("DOCX archive is missing word/document.xml.");
    return {
      kind: "docx",
      fileName,
      sizeBytes: bytes.byteLength,
      blocks: parseDocxXml(docXml),
    };
  }
  if (kind === "xlsx") {
    const sheets = parseXlsxEntries(entries);
    if (!sheets.length) throw new Error("XLSX archive contains no readable worksheets.");
    return {
      kind: "xlsx",
      fileName,
      sizeBytes: bytes.byteLength,
      sheets,
    };
  }
  const slides = parsePptxEntries(entries);
  if (!slides.length) throw new Error("PPTX archive contains no readable slides.");
  return {
    kind: "pptx",
    fileName,
    sizeBytes: bytes.byteLength,
    slides,
  };
}

export function mount(container, context) {
  const root = document.createElement("section");
  root.className = "mod-root doc-root";

  const toolbar = document.createElement("div");
  toolbar.className = "mod-toolbar";

  const selectEl = document.createElement("select");
  selectEl.className = "mod-select";
  selectEl.setAttribute("aria-label", "Select Office attachment");

  const searchInput = document.createElement("input");
  searchInput.type = "search";
  searchInput.className = "mod-input";
  searchInput.placeholder = "Filter document content…";
  searchInput.setAttribute("aria-label", "Filter Office document");

  const fileLabel = document.createElement("label");
  fileLabel.className = "mod-btn doc-upload-btn";
  fileLabel.textContent = "Open local file";
  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.accept = `.docx,.xlsx,.pptx,.csv,.tsv,${DOCX_MIME},${XLSX_MIME},${PPTX_MIME},text/csv`;
  fileInput.className = "mod-sr-file";
  fileLabel.append(fileInput);

  const quoteBtn = document.createElement("button");
  quoteBtn.type = "button";
  quoteBtn.className = "mod-btn mod-btn-primary";
  quoteBtn.textContent = "Quote excerpt";

  toolbar.append(selectEl, searchInput, fileLabel, quoteBtn);

  const tabsEl = document.createElement("div");
  tabsEl.className = "qc-cats";
  tabsEl.setAttribute("role", "tablist");
  tabsEl.setAttribute("aria-label", "Sheets or slides");

  const metaEl = document.createElement("div");
  metaEl.className = "mod-meta";

  const stage = document.createElement("div");
  stage.className = "doc-stage";

  root.append(toolbar, tabsEl, metaEl, stage);
  container.append(root);

  let attachments = selectOfficeAttachments(context?.initialData);
  let activeAttachmentId = attachments[0]?.id ?? "";
  let doc = null;
  let activeIndex = 0;
  let query = "";
  let loading = false;
  let errorMsg = "";
  let disposed = false;
  const cache = new Map();

  async function loadAttachment(attachmentId) {
    const att = attachments.find((item) => item.id === attachmentId);
    if (!att) return;
    activeAttachmentId = attachmentId;
    if (cache.has(attachmentId)) {
      doc = cache.get(attachmentId);
      activeIndex = 0;
      errorMsg = "";
      render();
      return;
    }
    loading = true;
    errorMsg = "";
    render();
    try {
      const res = await context?.invokeRpc?.("document.fetch", { attachmentId });
      if (disposed) return;
      if (!res?.ok || !(res.buffer instanceof ArrayBuffer)) {
        throw new Error(res?.error || "Encrypted Office attachment unavailable.");
      }
      const parsed = await parseOfficeDocument(
        new Uint8Array(res.buffer),
        att.name || "document.docx",
        att.mimeType || res.mimeType || "",
      );
      if (disposed) return;
      cache.set(attachmentId, parsed);
      doc = parsed;
      activeIndex = 0;
    } catch (error) {
      if (!disposed) {
        errorMsg = error instanceof Error ? error.message : "Could not open Office file.";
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
      opt.textContent = "No thread Office files";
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

  function renderTable(rows) {
    const wrap = document.createElement("div");
    wrap.className = "doc-table-wrap";
    const table = document.createElement("table");
    table.className = "doc-table";
    const q = query.trim().toLowerCase();
    const filtered = q
      ? rows.filter((r, idx) => idx === 0 || r.some((cell) => cell.toLowerCase().includes(q)))
      : rows;
    filtered.forEach((cells, rIdx) => {
      const tr = document.createElement("tr");
      cells.forEach((cell) => {
        const td = document.createElement(rIdx === 0 ? "th" : "td");
        td.textContent = cell;
        tr.append(td);
      });
      table.append(tr);
    });
    wrap.append(table);
    return wrap;
  }

  function render() {
    renderSelector();
    tabsEl.replaceChildren();
    stage.replaceChildren();

    if (loading) {
      metaEl.textContent = "Decrypting 64 KiB AEAD Office chunks…";
      quoteBtn.disabled = true;
      context?.reportHeight?.();
      return;
    }

    if (errorMsg) {
      metaEl.textContent = errorMsg;
      quoteBtn.disabled = true;
      const box = document.createElement("div");
      box.className = "doc-empty";
      box.textContent = errorMsg;
      stage.append(box);
      context?.reportHeight?.();
      return;
    }

    if (!doc) {
      metaEl.textContent = "Supports DOCX, XLSX, PPTX, and CSV offline inside the sandbox.";
      quoteBtn.disabled = true;
      const empty = document.createElement("div");
      empty.className = "doc-empty";
      empty.textContent = "No Office document loaded yet.";
      stage.append(empty);
      context?.reportHeight?.();
      return;
    }

    quoteBtn.disabled = false;
    const sizeKb = (doc.sizeBytes / 1024).toFixed(1);
    const q = query.trim().toLowerCase();

    if (doc.kind === "docx") {
      metaEl.textContent = `${doc.fileName} · DOCX · ${doc.blocks.length} block(s) · ${sizeKb} KB`;
      const sheet = document.createElement("article");
      sheet.className = "doc-pdf-sheet";
      for (const block of doc.blocks) {
        if (block.kind === "table") {
          sheet.append(renderTable(block.rows));
          continue;
        }
        if (q && !block.text.toLowerCase().includes(q)) continue;
        const el = document.createElement(block.kind === "heading" ? "h4" : "p");
        el.className = block.kind === "heading" ? "doc-heading" : "doc-pdf-line";
        el.textContent = block.text;
        sheet.append(el);
      }
      if (!sheet.childElementCount) {
        const empty = document.createElement("p");
        empty.className = "mod-meta";
        empty.textContent = "No paragraphs match the filter.";
        sheet.append(empty);
      }
      stage.append(sheet);
    } else if (doc.kind === "xlsx") {
      if (activeIndex >= doc.sheets.length) activeIndex = 0;
      const currentSheet = doc.sheets[activeIndex];
      metaEl.textContent = `${doc.fileName} · ${doc.sheets.length} sheet(s) · ${currentSheet.rows.length} rows · ${sizeKb} KB`;
      doc.sheets.forEach((sheet, idx) => {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "mod-chip" + (idx === activeIndex ? " active" : "");
        chip.setAttribute("role", "tab");
        chip.setAttribute("aria-selected", String(idx === activeIndex));
        chip.textContent = sheet.name;
        chip.addEventListener("click", () => {
          activeIndex = idx;
          render();
        });
        tabsEl.append(chip);
      });
      stage.append(renderTable(currentSheet.rows));
    } else if (doc.kind === "pptx") {
      if (activeIndex >= doc.slides.length) activeIndex = 0;
      const slide = doc.slides[activeIndex];
      metaEl.textContent = `${doc.fileName} · Slide ${slide.number}/${doc.slides.length} · ${sizeKb} KB`;
      doc.slides.forEach((s, idx) => {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "mod-chip" + (idx === activeIndex ? " active" : "");
        chip.setAttribute("role", "tab");
        chip.setAttribute("aria-selected", String(idx === activeIndex));
        chip.textContent = `Slide ${s.number}`;
        chip.addEventListener("click", () => {
          activeIndex = idx;
          render();
        });
        tabsEl.append(chip);
      });
      const slideCard = document.createElement("article");
      slideCard.className = "doc-slide-card";
      const h = document.createElement("h4");
      h.className = "doc-heading";
      h.textContent = slide.title;
      slideCard.append(h);
      const list = document.createElement("ul");
      list.className = "doc-slide-list";
      const bullets = q ? slide.bullets.filter((b) => b.toLowerCase().includes(q)) : slide.bullets;
      for (const bullet of bullets) {
        const li = document.createElement("li");
        li.textContent = bullet;
        list.append(li);
      }
      if (!bullets.length) {
        const note = document.createElement("p");
        note.className = "mod-meta";
        note.textContent = q ? "No slide text matches the filter." : "Title slide.";
        slideCard.append(note);
      } else {
        slideCard.append(list);
      }
      stage.append(slideCard);
    }

    context?.reportHeight?.();
  }

  selectEl.addEventListener("change", () => {
    if (selectEl.value) void loadAttachment(selectEl.value);
  });

  searchInput.addEventListener("input", () => {
    query = searchInput.value;
    render();
  });

  quoteBtn.addEventListener("click", () => {
    if (!doc) return;
    let excerpt = "";
    if (doc.kind === "docx") {
      excerpt = doc.blocks
        .filter((b) => b.kind !== "table")
        .slice(0, 4)
        .map((b) => b.text)
        .join("\n");
    } else if (doc.kind === "xlsx") {
      const sheet = doc.sheets[activeIndex];
      excerpt = (sheet?.rows ?? [])
        .slice(0, 5)
        .map((r) => r.join(" | "))
        .join("\n");
    } else if (doc.kind === "pptx") {
      const slide = doc.slides[activeIndex];
      excerpt = [slide?.title, ...(slide?.bullets ?? []).slice(0, 4)].filter(Boolean).join("\n");
    }
    const prompt = `Regarding Office file \`${doc.fileName}\`:\n> ${excerpt.replace(/\n/gu, "\n> ")}\n`;
    void context?.invokeRpc?.("composer.insert", { text: prompt, focus: true });
  });

  fileInput.addEventListener("change", async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    loading = true;
    errorMsg = "";
    render();
    try {
      const buf = await file.arrayBuffer();
      if (disposed) return;
      doc = await parseOfficeDocument(new Uint8Array(buf), file.name, file.type);
      activeIndex = 0;
    } catch (error) {
      if (!disposed) {
        errorMsg = error instanceof Error ? error.message : "Could not read local Office file.";
      }
    } finally {
      loading = false;
      fileInput.value = "";
      if (!disposed) render();
    }
  });

  const unsubscribe = context?.onUpdate?.((update) => {
    if (update?.data) {
      attachments = selectOfficeAttachments(update.data);
      if (activeAttachmentId && !attachments.some((a) => a.id === activeAttachmentId)) {
        activeAttachmentId = attachments[0]?.id ?? "";
      }
      if (!doc && activeAttachmentId) {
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
    cache.clear();
    root.remove();
  };
}
