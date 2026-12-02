import * as NodeEvents from "node:events";
import * as NodeZlib from "node:zlib";
import { decodeRemoteBody, encodeRemoteReply } from "@cobyte/surface-bridge/transport";
import { RemoteGateway } from "../../../plugins/plugin-remote-gateway/src/index.ts";

function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([head, tag, data, crcBuf]);
}

function makeTestPng(width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const px = row + 1 + x * 3;
      raw[px] = 35;
      raw[px + 1] = 107;
      raw[px + 2] = 92;
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", NodeZlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeTestPdf(lines) {
  const ops = [
    "BT",
    "/F1 12 Tf",
    "72 720 Td",
    ...lines.flatMap((line, i) => (i === 0 ? [`(${line}) Tj`] : ["T*", `(${line}) Tj`])),
    "ET",
  ].join("\n");
  const compressed = NodeZlib.deflateSync(Buffer.from(ops, "latin1"));
  const head = Buffer.from(
    [
      "%PDF-1.7",
      "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
      "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
      "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >> endobj",
      "5 0 obj << /Title (CoByte Mobile Spec) /Author (CoByte) >> endobj",
      `4 0 obj << /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n`,
    ].join("\n"),
    "latin1",
  );
  return Buffer.concat([head, compressed, Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1")]);
}

function makeTestZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawBuf = Buffer.from(entry.content, "utf8");
    const dataBuf = NodeZlib.deflateRawSync(rawBuf);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    locals.push(local, dataBuf);
    centrals.push(central);
    offset += local.length + dataBuf.length;
  }
  const cdSize = centrals.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

// The smoke test uses the production encrypted gateway. Only its Orchestrator event source is replaced.
export async function gatewayFixture(options = {}) {
  const environmentId = options.environmentId ?? "host-home";
  const label = options.label ?? "Home PC";
  const projectId = options.projectId ?? "project-" + environmentId;
  const projectTitle = options.projectTitle ?? "Sample workspace";
  const threadId = options.threadId ?? "thread";
  const threadTitle = options.threadTitle ?? "Shared conversation";
  const routeToken = options.routeToken ?? "";

  const samplePng = makeTestPng(720, 480);
  const samplePdf = makeTestPdf(["CoByte Remote PDF", "FlateDecode verified inside sandbox"]);
  const sampleDocx = makeTestZip([
    {
      name: "word/document.xml",
      content:
        '<w:document><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Mobile Release Brief</w:t></w:r></w:p><w:p><w:r><w:t>Zero telemetry OOXML preview active.</w:t></w:r></w:p></w:body></w:document>',
    },
  ]);

  const messages = [];
  const cards = [
    {
      id: "high-risk-fw",
      kind: "approval",
      risk: "high",
      text: "Modify builtin.egress-guard firewall allowlist?",
    },
    { id: "approval", kind: "approval", text: "Allow reading the change?" },
    {
      id: "question",
      kind: "question",
      text: "Select a branch",
      questions: [{ id: "branch", text: "Branch", options: ["develop", "feature"] }],
    },
  ];
  const updates = new NodeEvents.EventEmitter();
  let running = false;
  const commands = new Set();
  const audit = [];
  const pushSubscriptions = new Map();
  let rejectTransport = false;
  let seq = 1;
  let drop = false;
  let firstId;
  let repeat = 0;

  const gateway = new RemoteGateway({
    audit: async (event) => {
      audit.push(event);
    },
    hostInfo: async () => ({ environmentId, label, serverVersion: "0.1.0-test" }),
    push: {
      vapidPublicKey: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFg",
      subscribe: async (deviceId, sub) => {
        pushSubscriptions.set(deviceId, sub);
      },
      unsubscribe: async (deviceId) => {
        pushSubscriptions.delete(deviceId);
      },
    },
    readMedia: async (attachmentId) => {
      if (attachmentId === "sample-shot") {
        return { bytes: samplePng, mimeType: "image/png", revision: "sample-shot-v1" };
      }
      if (attachmentId === "sample-pdf") {
        return { bytes: samplePdf, mimeType: "application/pdf", revision: "sample-pdf-v1" };
      }
      if (attachmentId === "sample-docx") {
        return {
          bytes: sampleDocx,
          mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          revision: "sample-docx-v1",
        };
      }
      throw new Error("Unknown attachment");
    },
    async *stream(params, context) {
      const events = NodeEvents.on(updates, "append", { signal: context.signal });
      try {
        if (seq > params.afterSequence) yield { seq };
        for await (const [nextSeq] of events) yield { seq: nextSeq };
      } finally {
        await events.return();
      }
    },
    dispatch: async (op, args) => {
      if (op === "hb") return { seq };
      if (op === "sync.shell")
        return {
          seq,
          projects: [{ id: projectId, title: projectTitle }],
          threads: [{ id: threadId, title: threadTitle, projectId, running }],
        };
      if (op === "sync.thread") return { seq, cards, messages, running, historyCursor: null };
      if (commands.has(args.commandId)) {
        repeat++;
        return { seq };
      }
      if (op === "message.send") {
        messages.push({ id: args.commandId, role: "user", text: args.text });
        firstId = args.commandId;
      } else if (op === "approval.respond" || op === "question.respond") {
        if (op === "question.respond" && args.answers.branch !== "develop")
          throw Error("Unexpected answer");
        const idx = cards.findIndex((card) => card.id === args.requestId);
        if (idx >= 0) cards.splice(idx, 1);
      } else throw Error("Unexpected operation");
      commands.add(args.commandId);
      seq++;
      updates.emit("append", seq);
      return { seq };
    },
  });
  gateway.enable();

  return {
    environmentId,
    label,
    routeToken,
    threadId,
    threadTitle,
    gateway,
    audit,
    messages,
    pushSubscriptions,
    local(text, attachments) {
      messages.push({
        id: crypto.randomUUID(),
        role: "assistant",
        text,
        ...(attachments ? { attachments } : {}),
      });
      seq++;
      updates.emit("append", seq);
    },
    seedRichContent() {
      const esc = String.fromCharCode(27);
      messages.push({
        id: "seed-diff",
        role: "assistant",
        text: [
          "Updated implementation diff:",
          "```diff",
          "diff --git a/src/app.ts b/src/app.ts",
          "--- a/src/app.ts",
          "+++ b/src/app.ts",
          "@@ -1,3 +1,4 @@",
          " const ready = true;",
          "-const mode = 'legacy';",
          "+const mode = 'pwa';",
          "+export { ready, mode };",
          "```",
          "```log",
          `${esc}[32mINFO build completed in 420ms${esc}[0m`,
          `${esc}[33mWARN cache cold on first boot${esc}[0m`,
          `${esc}[31mERROR simulated lint warning resolved${esc}[0m`,
          "```",
          "```ts",
          "const veryLongHorizontalCodeLineForSwipeGuardVerification = 'abcdefghijklmnopqrstuvwxyz0123456789_abcdefghijklmnopqrstuvwxyz0123456789_horizontal_scroll_must_not_trigger_back';",
          "```",
          "Latency formula: $$\\frac{T_{total} - T_{rtt}}{N} \\le 80$$",
          "```mermaid",
          "flowchart LR",
          "Phone[iPhone Safari] -->|E2EE| Host[CoByte Host]",
          "```",
        ].join("\n"),
        attachments: [
          { id: "sample-shot", name: "preview-shot.png", mimeType: "image/png" },
          { id: "sample-pdf", name: "spec.pdf", mimeType: "application/pdf" },
          {
            id: "sample-docx",
            name: "brief.docx",
            mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          },
        ],
      });
      seq++;
      updates.emit("append", seq);
    },
    dropAck() {
      drop = true;
      firstId = undefined;
    },
    transportUnavailable(block) {
      rejectTransport = block;
    },
    startLongConversation() {
      for (let i = 0; i < 1000; i++)
        messages.push({ id: "history-" + i, role: "assistant", text: "History item " + i });
      running = true;
      seq++;
      updates.emit("append", seq);
    },
    stopRun() {
      running = false;
      seq++;
      updates.emit("append", seq);
    },
    repeated() {
      return repeat;
    },
    async route(req, res) {
      if (rejectTransport) {
        res.writeHead(401).end();
        return;
      }
      try {
        const chunks = [];
        for await (const b of req) chunks.push(b);
        const { wire, compact } = decodeRemoteBody(Buffer.concat(chunks));
        if (req.url === "/v1/remote/events") {
          const abort = new AbortController();
          res.once("close", () => abort.abort());
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.flushHeaders();
          try {
            for await (const event of gateway.events(wire, abort.signal))
              res.write("data:" + JSON.stringify(event) + "\n\n");
          } catch (error) {
            if (!abort.signal.aborted) throw error;
          } finally {
            res.end();
          }
          return;
        }
        const reply = await gateway.handle(wire);
        // Simulate a lost response only AFTER the normal host write took effect.
        if (drop && firstId) {
          drop = false;
          res.destroy();
          return;
        }
        res.setHeader("Content-Type", "application/octet-stream");
        res.end(compact ? encodeRemoteReply(reply) : JSON.stringify(reply));
      } catch (error) {
        if (res.headersSent) res.destroy();
        else res.writeHead(error.status ?? 500).end();
      }
    },
  };
}
