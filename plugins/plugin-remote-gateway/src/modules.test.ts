import * as NodeZlib from "node:zlib";
import { describe, expect, it } from "vite-plus/test";
import { moduleSigningKeys, publicKey, verifySignedModule } from "@cobyte/surface-bridge/remote";
import { parseUnifiedDiff } from "../../../packages/ui-modules/diff-viewer/index.mjs";
import {
  DEFAULT_COMMANDS,
  filterCommands,
  renderCommandTemplate,
} from "../../../packages/ui-modules/quick-commands/index.mjs";
import { selectImageAttachments } from "../../../packages/ui-modules/media-viewer/index.mjs";
import {
  BoundedLogBuffer,
  normalizeLogLine,
} from "../../../packages/ui-modules/terminal-lite/index.mjs";
import {
  extractPdfTextFromStream,
  parsePdfBytes,
  selectPdfAttachments,
} from "../../../packages/ui-modules/doc-pdf/index.mjs";
import {
  detectOfficeKind,
  parseOfficeDocument,
  selectOfficeAttachments,
} from "../../../packages/ui-modules/doc-office/index.mjs";
import {
  extractMathAndMermaid,
  parseLatexToAst,
  parseMermaidDiagram,
} from "../../../packages/ui-modules/math-mermaid/index.mjs";
import {
  classifyCardRisk,
  selectDecisionCards,
} from "../../../packages/ui-modules/decision-deck/index.mjs";
import { listRemoteUiModules, loadSignedRemoteUiModule, resolveRemoteModuleId } from "./modules.ts";

function makeStoredZip(
  entries: ReadonlyArray<{ name: string; content: string; deflate?: boolean }>,
) {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawBuf = Buffer.from(entry.content, "utf8");
    const dataBuf = entry.deflate ? NodeZlib.deflateRawSync(rawBuf) : rawBuf;
    const method = entry.deflate ? 8 : 0;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localChunks.push(local, dataBuf);
    centralChunks.push(central);
    offset += local.length + dataBuf.length;
  }
  const cdSize = centralChunks.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...localChunks, ...centralChunks, eocd]));
}

function makeSamplePdf(lines: string[], compressed = true): Uint8Array {
  const ops = [
    "BT",
    "/F1 12 Tf",
    "72 720 Td",
    ...lines.flatMap((line, i) => (i === 0 ? [`(${line}) Tj`] : ["T*", `(${line}) Tj`])),
    "ET",
  ].join("\n");
  const rawStream = Buffer.from(ops, "latin1");
  const payload = compressed ? NodeZlib.deflateSync(rawStream) : rawStream;
  const filterPart = compressed ? "/Filter /FlateDecode " : "";
  const head = Buffer.from(
    [
      "%PDF-1.7",
      "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
      "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
      "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >> endobj",
      "5 0 obj << /Title (Architecture Spec) /Author (CoByte) >> endobj",
      `4 0 obj << ${filterPart}/Length ${payload.length} >>\nstream\n`,
    ].join("\n"),
    "latin1",
  );
  const tail = Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1");
  return new Uint8Array(Buffer.concat([head, payload, tail]));
}

describe("shared on-demand UI modules", () => {
  it("lists all eight modules with valid SHA-256 digests and maps legacy alias", async () => {
    const modules = await listRemoteUiModules();
    expect(modules.map((m) => m.id)).toEqual([
      "ui.diff-viewer",
      "ui.quick-commands",
      "ui.media-viewer",
      "ui.terminal-lite",
      "ui.doc-pdf",
      "ui.doc-office",
      "ui.math-mermaid",
      "ui.decision-deck",
    ]);
    for (const mod of modules) {
      expect(mod.sizeBytes).toBeGreaterThan(200);
      expect(mod.sha256).toMatch(/^[0-9a-f]{64}$/u);
    }
    expect(resolveRemoteModuleId("builtin.remote-gateway")).toBe("ui.quick-commands");
    expect(resolveRemoteModuleId("ui.doc-pdf")).toBe("ui.doc-pdf");
    expect(resolveRemoteModuleId("ui.doc-office")).toBe("ui.doc-office");
    expect(resolveRemoteModuleId("ui.math-mermaid")).toBe("ui.math-mermaid");
    expect(resolveRemoteModuleId("ui.decision-deck")).toBe("ui.decision-deck");
    expect(resolveRemoteModuleId("ui.unknown")).toBeNull();
  });

  it("loads modules from an explicit packaged COBYTE_UI_MODULES_DIR root", async () => {
    const prev = process.env.COBYTE_UI_MODULES_DIR;
    const NodeFS = await import("node:fs");
    const NodeOS = await import("node:os");
    const NodePath = await import("node:path");
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-ui-mod-pkg-"));
    try {
      for (const dir of [
        "diff-viewer",
        "quick-commands",
        "media-viewer",
        "terminal-lite",
        "doc-pdf",
        "doc-office",
        "math-mermaid",
        "decision-deck",
      ]) {
        NodeFS.mkdirSync(NodePath.join(tmpRoot, dir), { recursive: true });
        NodeFS.copyFileSync(
          NodePath.resolve(import.meta.dirname, "../../../packages/ui-modules", dir, "index.mjs"),
          NodePath.join(tmpRoot, dir, "index.mjs"),
        );
      }
      process.env.COBYTE_UI_MODULES_DIR = tmpRoot;
      const modules = await listRemoteUiModules();
      expect(modules).toHaveLength(8);
    } finally {
      if (prev === undefined) delete process.env.COBYTE_UI_MODULES_DIR;
      else process.env.COBYTE_UI_MODULES_DIR = prev;
      NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("signs new modules with Ed25519 + SHA-256 and rejects tampered signatures, manifests, or bytes", async () => {
    const hostKeys = await moduleSigningKeys();
    const attackerKeys = await moduleSigningKeys();
    const hostPub = await publicKey(hostKeys.publicKey);
    const attackerPub = await publicKey(attackerKeys.publicKey);

    for (const id of ["ui.doc-pdf", "ui.doc-office", "ui.math-mermaid", "ui.decision-deck"]) {
      const signed = await loadSignedRemoteUiModule(id, hostKeys.privateKey);
      expect(signed).not.toBeNull();
      const verified = await verifySignedModule(hostPub, signed!);
      expect(new TextDecoder().decode(verified)).toContain(`export const MODULE_ID = "${id}"`);

      await expect(verifySignedModule(attackerPub, signed!)).rejects.toThrow("signature");
      await expect(
        verifySignedModule(hostPub, {
          ...signed!,
          manifest: { ...signed!.manifest, version: "9.9.9" },
        }),
      ).rejects.toThrow("signature");
      await expect(
        verifySignedModule(hostPub, {
          ...signed!,
          asset: "Y29uc29sZS5sb2coJ3RhbXBlcmVkJyk",
        }),
      ).rejects.toThrow("digest");
    }
  });

  it("parses unified diffs with line numbers and per-file stats", () => {
    const diff = [
      "diff --git a/src/app.ts b/src/app.ts",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -10,3 +10,4 @@",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 3;",
      "+const c = 4;",
    ].join("\n");
    const files = parseUnifiedDiff(diff);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ path: "src/app.ts", status: "M", additions: 2, deletions: 1 });
    expect(files[0]?.lines.map((l: { kind: string }) => l.kind)).toEqual([
      "hunk",
      "ctx",
      "del",
      "add",
      "add",
    ]);
  });

  it("renders quick command templates and filters by category and search query", () => {
    expect(renderCommandTemplate("Check {{branch}} for {{scope}}", { branch: "develop" })).toBe(
      "Check develop for <scope>",
    );
    const review = filterCommands(DEFAULT_COMMANDS, "review", "Review");
    expect(review.length).toBeGreaterThanOrEqual(1);
    expect(filterCommands(DEFAULT_COMMANDS, "/compact", "Slash")).toHaveLength(1);
  });

  it("selects only image attachments for the encrypted media viewer", () => {
    const selected = selectImageAttachments({
      attachments: [
        { id: "1", name: "shot.png", mimeType: "image/png" },
        { id: "2", name: "notes.txt", mimeType: "text/plain" },
        { id: "3", name: "thumb.webp", mimeType: "image/webp" },
      ],
    });
    expect(selected.map((a: { id: string }) => a.id)).toEqual(["1", "3"]);
  });

  it("enforces bounded ring-buffer eviction and ANSI stripping in read-only terminal viewer", () => {
    const esc = String.fromCharCode(27);
    expect(normalizeLogLine(`${esc}[31mERROR: build failed${esc}[0m`)).toEqual({
      text: "ERROR: build failed",
      level: "error",
    });

    const buffer = new BoundedLogBuffer(20);
    for (let i = 1; i <= 50; i++) {
      buffer.push(`line ${i}${i % 10 === 0 ? " WARNING slow" : ""}`);
    }
    expect(buffer.lines).toHaveLength(20);
    expect(buffer.dropped).toBe(30);
    expect(buffer.lines[0]?.text).toBe("line 31");
    expect(buffer.query("", "warn")).toHaveLength(2);
  });

  it("parses compressed FlateDecode PDF streams, page geometry, and metadata", async () => {
    expect(
      selectPdfAttachments({
        attachments: [
          { id: "p1", name: "spec.pdf", mimeType: "application/pdf" },
          { id: "i1", name: "shot.png", mimeType: "image/png" },
        ],
      }).map((a: { id: string }) => a.id),
    ).toEqual(["p1"]);

    expect(extractPdfTextFromStream("BT (Hello) Tj T* [(Co) -180 (Byte)] TJ ET")).toEqual([
      "Hello",
      "Co Byte",
    ]);

    const pdf = await parsePdfBytes(
      makeSamplePdf(["CoByte Remote PDF", "Zero telemetry verified"], true),
      "spec.pdf",
    );
    expect(pdf.version).toBe("1.7");
    expect(pdf.metadata).toMatchObject({ title: "Architecture Spec", author: "CoByte" });
    expect(pdf.pages).toHaveLength(1);
    expect(pdf.pages[0]?.lines).toEqual(["CoByte Remote PDF", "Zero telemetry verified"]);
  });

  it("parses DOCX, XLSX, PPTX ZIP archives and CSV offline", async () => {
    expect(detectOfficeKind("plan.docx")).toBe("docx");
    expect(detectOfficeKind("metrics.xlsx")).toBe("xlsx");
    expect(detectOfficeKind("deck.pptx")).toBe("pptx");
    expect(
      selectOfficeAttachments({
        attachments: [
          { id: "d1", name: "plan.docx", mimeType: "application/octet-stream" },
          { id: "p1", name: "spec.pdf", mimeType: "application/pdf" },
        ],
      }).map((a: { id: string }) => a.id),
    ).toEqual(["d1"]);

    const docxZip = makeStoredZip([
      {
        name: "word/document.xml",
        deflate: true,
        content:
          '<w:document><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Release Notes</w:t></w:r></w:p><w:p><w:r><w:t>All checks passed.</w:t></w:r></w:p></w:body></w:document>',
      },
    ]);
    const docx = await parseOfficeDocument(docxZip, "notes.docx");
    expect(docx.kind).toBe("docx");
    if (docx.kind === "docx") {
      expect(docx.blocks).toEqual([
        { kind: "heading", level: 1, text: "Release Notes" },
        { kind: "paragraph", text: "All checks passed." },
      ]);
    }

    const xlsxZip = makeStoredZip([
      {
        name: "xl/workbook.xml",
        content: '<workbook><sheets><sheet name="Summary"/></sheets></workbook>',
      },
      {
        name: "xl/sharedStrings.xml",
        content: "<sst><si><t>Metric</t></si><si><t>Core Gzip</t></si></sst>",
      },
      {
        name: "xl/worksheets/sheet1.xml",
        deflate: true,
        content:
          '<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>Value</t></is></c></row><row><c r="A2" t="s"><v>1</v></c><c r="B2"><v>42</v></c></row></sheetData></worksheet>',
      },
    ]);
    const xlsx = await parseOfficeDocument(xlsxZip, "budget.xlsx");
    expect(xlsx.kind).toBe("xlsx");
    if (xlsx.kind === "xlsx") {
      expect(xlsx.sheets[0]).toEqual({
        name: "Summary",
        rows: [
          ["Metric", "Value"],
          ["Core Gzip", "42"],
        ],
      });
    }

    const pptxZip = makeStoredZip([
      {
        name: "ppt/slides/slide1.xml",
        deflate: true,
        content:
          "<p:sld><a:p><a:r><a:t>Architecture Overview</a:t></a:r></a:p><a:p><a:r><a:t>Zero effect runtime</a:t></a:r></a:p></p:sld>",
      },
    ]);
    const pptx = await parseOfficeDocument(pptxZip, "overview.pptx");
    expect(pptx.kind).toBe("pptx");
    if (pptx.kind === "pptx") {
      expect(pptx.slides[0]).toEqual({
        number: 1,
        title: "Architecture Overview",
        bullets: ["Zero effect runtime"],
      });
    }
  });

  it("extracts and parses KaTeX/LaTeX equations and Mermaid diagrams", () => {
    const extracted = extractMathAndMermaid({
      texts: [
        "Quadratic root: $$\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$$\n```mermaid\nflowchart LR\nA[Phone] -->|E2EE| B[Host]\n```",
      ],
    });
    expect(extracted.map((item: { kind: string }) => item.kind)).toEqual(["mermaid", "math"]);

    const ast = parseLatexToAst("\\frac{x^2 + 1}{\\sqrt{n}}");
    expect(ast.type).toBe("row");
    expect((ast.children as Array<{ type: string }>)[0]?.type).toBe("frac");

    const flow = parseMermaidDiagram("flowchart LR\nA[Phone] -->|E2EE| B[Host]");
    expect(flow).toMatchObject({ kind: "flowchart", direction: "LR" });
    expect((flow.nodes as Array<{ id: string }>).map((n) => n.id)).toEqual(["A", "B"]);
    expect((flow.edges as Array<{ label: string }>)[0]?.label).toBe("E2EE");

    const seq = parseMermaidDiagram(
      "sequenceDiagram\nPhone->>Host: Sealed Req\nHost-->>Phone: Ack",
    );
    expect(seq.kind).toBe("sequence");
    expect(seq.messages as Array<{ from: string; to: string }>).toHaveLength(2);
  });

  it("classifies SEC-04 high-risk cards as desktop-only in decision-deck", () => {
    const cards = selectDecisionCards({
      cards: [
        { id: "c1", kind: "approval", text: "Allow reading src/app.ts?" },
        { id: "c2", kind: "approval", text: "Modify builtin.egress-guard firewall allowlist?" },
        { id: "c3", kind: "approval", text: "Run command", risk: "high" },
      ],
    });
    expect(cards).toHaveLength(3);
    expect(classifyCardRisk(cards[0]!)).toMatchObject({ level: "standard", desktopOnly: false });
    expect(classifyCardRisk(cards[1]!)).toMatchObject({ level: "high", desktopOnly: true });
    expect(classifyCardRisk(cards[2]!)).toMatchObject({ level: "high", desktopOnly: true });
  });
});
