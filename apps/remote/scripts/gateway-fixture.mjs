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

  const messages = [];
  const cards = [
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
      if (attachmentId !== "sample-shot") throw new Error("Unknown attachment");
      return { bytes: samplePng, mimeType: "image/png", revision: "sample-shot-v1" };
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
        ].join("\n"),
        attachments: [{ id: "sample-shot", name: "preview-shot.png", mimeType: "image/png" }],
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
