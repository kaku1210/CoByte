import * as NodeEvents from "node:events";
import { decodeRemoteBody, encodeRemoteReply } from "@cobyte/surface-bridge/transport";
import { RemoteGateway } from "../../../plugins/plugin-remote-gateway/src/index.ts";

// The smoke test uses the production encrypted gateway. Only its Orchestrator event source is replaced.
export function gatewayFixture() {
  const messages = [],
    cards = [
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
  let rejectTransport = false;
  let seq = 1,
    drop = false,
    firstId,
    repeat = 0;
  const gateway = new RemoteGateway({
    audit: async (event) => {
      audit.push(event);
    },
    async *stream(params, context) {
      const events = NodeEvents.on(updates, "append", { signal: context.signal });
      try {
        if (seq > params.afterSequence) yield { seq };
        for await (const [seq] of events) yield { seq };
      } finally {
        await events.return();
      }
    },
    dispatch: async (op, args) => {
      if (op === "hb") return { seq };
      if (op === "sync.shell")
        return {
          seq,
          projects: [{ id: "project", title: "Sample workspace" }],
          threads: [{ id: "thread", title: "Shared conversation", projectId: "project", running }],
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
        cards.splice(
          cards.findIndex((card) => card.id === args.requestId),
          1,
        );
      } else throw Error("Unexpected operation");
      commands.add(args.commandId);
      seq++;
      updates.emit("append", seq);
      return { seq };
    },
  });
  gateway.enable();
  return {
    gateway,
    audit,
    messages,
    local(text) {
      messages.push({ id: crypto.randomUUID(), role: "assistant", text });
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
