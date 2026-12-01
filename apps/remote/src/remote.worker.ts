import {
  beginPair,
  sealRequest,
  openReply,
  verifySignedModule,
  fromBase64url,
  type SignedModule,
} from "@cobyte/surface-bridge/remote";
import { decodeRemoteReply, encodeRemoteRequest } from "@cobyte/surface-bridge/transport";
import {
  cacheValue,
  cached,
  discard,
  eraseVault,
  restoreConnection,
  saveConnection,
  type Connection,
} from "./vault";
import { parseMessage } from "./markdown";
import {
  emptyShell,
  emptyThread,
  type Action,
  type Command,
  type Notice,
  type Shell,
  type Thread,
} from "./model";

declare const __COBYTE_REMOTE_API_ORIGIN__: string;

const apiOrigin =
  typeof __COBYTE_REMOTE_API_ORIGIN__ === "string" ? __COBYTE_REMOTE_API_ORIGIN__ : "";
const worker = self as unknown as DedicatedWorkerGlobalScope;
const post = (notice: Notice) => worker.postMessage(notice);
let connection: Connection | undefined;
let paired = false,
  visible = true,
  selected: string | null = null;
let shell: Shell = emptyShell,
  thread: Thread = emptyThread;
let threadHead = -1;
let outbox: Command[] = [];
let stream: AbortController | undefined;
let streamThread: string | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let moduleGeneration = 0;
class HttpError extends Error {
  status: number;
  constructor(status: number) {
    super("Host returned " + status);
    this.status = status;
  }
}
function report(error: unknown) {
  post({ type: "error", message: error instanceof Error ? error.message : "Request failed" });
}
function status() {
  post({
    type: "status",
    value: !visible ? "Sleeping" : outbox.length ? "Sending" : stream ? "Live" : "Idle",
  });
}
function abortStream() {
  stream?.abort();
  stream = undefined;
  streamThread = null;
  status();
}
function request(path: string, body: BodyInit, signal: AbortSignal) {
  const headers: Record<string, string> = { "Content-Type": "application/octet-stream" };
  if (connection?.routeToken) headers.Authorization = "Bearer " + connection.routeToken;
  return fetch(apiOrigin + "/v1/remote/" + path, {
    method: "POST",
    body,
    headers,
    signal,
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    referrerPolicy: "no-referrer",
  });
}
async function rpc<T>(op: string, args: unknown, freshProof = true): Promise<T> {
  if (!connection) throw new Error("Pair with the host first.");
  const session = connection.session;
  const wire = await sealRequest(session, op, args);
  const response = await request("exchange", encodeRemoteRequest(wire), AbortSignal.timeout(12000));
  if (!response.ok) {
    // A browser may retry an interrupted fetch with its old nonce. Re-sign once with the same command ID.
    if (response.status === 401 && paired && freshProof) return rpc<T>(op, args, false);
    if ((response.status === 401 || (op === "hb" && response.status === 403)) && paired) {
      paired = false;
      post({ type: "locked", reason: "Host access unavailable. Reconnect to verify this device." });
      worker.close();
    }
    throw new HttpError(response.status);
  }
  const reply = decodeRemoteReply(new Uint8Array(await response.arrayBuffer()));
  return (await openReply(session, wire, reply)) as T;
}
let queue: Promise<void> = Promise.resolve();
function enqueue(work: () => Promise<void>) {
  queue = queue.then(work).catch(report);
}
let refreshPending = false;
function wake() {
  if (refreshPending || !paired || !visible) return;
  refreshPending = true;
  enqueue(async () => {
    try {
      await refresh();
    } finally {
      refreshPending = false;
      schedule();
    }
  });
}
function schedule() {
  clearTimeout(timer);
  if (visible && paired) timer = setTimeout(wake, 12000);
}
async function refreshThread(history = false) {
  const id = selected;
  if (!id || !visible) return;
  const args = history
    ? { threadId: id, historyCursor: thread.historyCursor }
    : { threadId: id, ...(thread === emptyThread ? {} : { afterSequence: thread.seq }) };
  const data = await rpc<Thread & { unchanged?: boolean; delta?: boolean }>("sync.thread", args);
  if (id !== selected || !visible || data.unchanged) return;
  const messages = history
    ? [...data.messages, ...thread.messages]
    : data.delta
      ? [...thread.messages, ...data.messages]
      : data.messages;
  const byId = new Map(messages.map((message) => [message.id, message]));
  thread = {
    ...(history ? thread : data),
    messages: Array.from(byId.values()),
    cards: history ? thread.cards : (data.cards ?? thread.cards),
    historyCursor: (data.delta ? thread.historyCursor : data.historyCursor) ?? null,
  };
  // Keep the latest 1000 text messages in the incremental cache while preserving server cursors on screen.
  if (thread.messages.length <= 1000) await cacheValue("thread:" + id, thread);
  publishThread(id);
  updateStream();
}
function publishThread(id: string) {
  post({ type: "thread", id, value: { ...thread, messages: thread.messages.map(parseMessage) } });
}
async function refresh() {
  if (!visible || !paired) return;
  await flush();
  const head = await rpc<{ seq: number }>("hb", {});
  if (head.seq !== shell.seq || shell === emptyShell) {
    const result = await rpc<
      Shell & { unchanged?: boolean; delta?: boolean; removedThreadIds?: string[] }
    >("sync.shell", shell === emptyShell ? {} : { afterSequence: shell.seq });
    if (!result.unchanged) {
      if (result.delta) {
        const rows = new Map(shell.threads.map((row) => [row.id, row]));
        for (const row of result.threads) rows.set(row.id, row);
        for (const id of result.removedThreadIds ?? []) rows.delete(id);
        shell = { ...result, threads: Array.from(rows.values()) };
      } else shell = result;
      post({ type: "shell", value: shell });
      await cacheValue("shell", shell);
    }
  }
  if (selected && head.seq !== threadHead) {
    await refreshThread();
    threadHead = head.seq;
  }
  updateStream();
}
function updateStream() {
  const id = selected;
  if (!id || !visible || !thread.running) {
    if (stream) abortStream();
    return;
  }
  if (streamThread === id) return;
  abortStream();
  const abort = new AbortController();
  stream = abort;
  streamThread = id;
  status();
  void readStream(id, abort.signal)
    .catch((error) => {
      if (!abort.signal.aborted && !(error instanceof TypeError)) report(error);
    })
    .finally(() => {
      if (stream === abort) {
        stream = undefined;
        streamThread = null;
        status();
        schedule();
      }
    });
}
async function readStream(id: string, signal: AbortSignal) {
  if (!connection) return;
  const session = connection.session;
  const wire = await sealRequest(session, "stream.thread", {
    threadId: id,
    afterSequence: thread.seq,
  });
  const response = await request("events", JSON.stringify(wire), signal);
  if (!response.ok || !response.body) throw new HttpError(response.status);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "",
    latest = thread.seq,
    queued = false;
  function apply() {
    if (queued || signal.aborted || selected !== id || latest <= thread.seq) return;
    queued = true;
    enqueue(async () => {
      const seq = latest;
      try {
        if (!signal.aborted) await refreshThread();
      } finally {
        queued = false;
        if (seq < latest) apply();
      }
    });
  }
  try {
    while (!signal.aborted) {
      const part = await reader.read();
      if (part.done) break;
      buffer += part.value;
      if (buffer.length > 1024 * 1024) throw new Error("Stream frame too large.");
      let split = buffer.indexOf("\n");
      while (split !== -1) {
        const line = buffer.slice(0, split).trimEnd();
        buffer = buffer.slice(split + 1);
        if (line.startsWith("data:")) {
          const event = (await openReply(session, wire, JSON.parse(line.slice(5)))) as {
            seq: number;
          };
          if (Number.isSafeInteger(event.seq)) {
            latest = Math.max(event.seq, latest);
            apply();
          }
        }
        split = buffer.indexOf("\n");
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
async function flush() {
  while (visible && paired) {
    const command = outbox.find((item) => !item.stopped);
    if (!command) return;
    try {
      await rpc(command.op, command.args);
    } catch (error) {
      if (!paired) return;
      if (!(error instanceof HttpError) || error.status === 429 || error.status >= 500) {
        schedule();
        return;
      }
      command.stopped = true;
      await cacheValue("outbox", outbox);
      post({ type: "outbox", items: outbox });
      report(error);
      continue;
    }
    outbox = outbox.filter((item) => item.args.commandId !== command.args.commandId);
    await cacheValue("outbox", outbox);
    post({ type: "outbox", items: outbox });
    status();
  }
}
async function ready() {
  if (!connection) throw new Error("Open a pairing link.");
  paired = true;
  post({ type: "paired", tier: connection.tier });
  shell = (await cached<Shell>("shell")) ?? emptyShell;
  post({ type: "shell", value: shell });
  outbox = (await cached<Command[]>("outbox")) ?? [];
  post({ type: "outbox", items: outbox });
  schedule();
  wake();
}
async function handle(action: Action) {
  switch (action.type) {
    case "begin": {
      if (action.tier === 0) await eraseVault();
      const f = new URLSearchParams(action.fragment);
      const invite = {
        code: f.get("code") ?? "",
        hostKey: f.get("hostKey") ?? "",
        signingKey: f.get("signingKey") ?? "",
        expiresAt: Number(f.get("expiresAt")),
      };
      const result = await beginPair(invite);
      connection = {
        session: result.session,
        routeToken: f.get("routeToken") ?? "",
        tier: action.tier,
      };
      const res = await request(
        "exchange",
        JSON.stringify(result.hello),
        AbortSignal.timeout(12000),
      );
      if (!res.ok) throw new HttpError(res.status);
      post({ type: "sas", value: result.sas });
      return;
    }
    case "confirm": {
      if (!connection) return;
      try {
        await rpc("pair.confirm", { sas: action.sas });
      } catch (error) {
        if (error instanceof HttpError && error.status === 409)
          throw new Error("Confirm the matching digits on the host, then try again.");
        throw error;
      }
      await eraseVault();
      await saveConnection(connection);
      await ready();
      return;
    }
    case "resume":
      connection = await restoreConnection();
      await ready();
      return;
    case "forget":
      await eraseVault();
      post({ type: "locked", reason: "Saved device removed." });
      return;
    case "select": {
      const id = action.id;
      if (id !== selected) return;
      thread = id ? ((await cached<Thread>("thread:" + id)) ?? emptyThread) : emptyThread;
      if (id === selected && id) {
        publishThread(id);
        await refreshThread();
      }
      return;
    }
    case "resolve-write": {
      const item = outbox.find((c) => c.args.commandId === action.id);
      if (!item?.stopped) return;
      if (action.retry) item.stopped = false;
      else outbox = outbox.filter((c) => c !== item);
      await cacheValue("outbox", outbox);
      post({ type: "outbox", items: outbox });
      await refresh();
      return;
    }
    case "write": {
      if (!paired) throw new Error("Pair before sending.");
      if (outbox.length >= 100) throw new Error("Outbox is full. Reconnect before sending more.");
      if (!outbox.some((item) => item.args.commandId === action.command.args.commandId))
        outbox.push(action.command);
      await cacheValue("outbox", outbox);
      post({ type: "outbox", items: outbox });
      status();
      await refresh();
      return;
    }
    case "history":
      if (thread.historyCursor) await refreshThread(true);
      return;
    case "refresh":
      wake();
      return;
    case "visible":
      if (visible) wake();
      return;
    case "media":
      return;
    case "module": {
      const generation = moduleGeneration;
      if (!action.open) {
        await discard("module");
        return;
      }
      if (!connection || !paired) throw new Error("Pair before opening modules.");
      const bundle =
        (connection.tier === 2 ? await cached<SignedModule>("module") : undefined) ??
        (await rpc<SignedModule>("module.load", { pluginId: "builtin.remote-gateway" }));
      const bytes = await verifySignedModule(connection.session.signingKey, bundle);
      if (generation !== moduleGeneration) return;
      if (connection.tier === 2) await cacheValue("module", bundle);
      post({ type: "module", bytes });
      return;
    }
  }
}
type MediaAction = Extract<Action, { type: "media" }>;
type Chunk = { data: string; index: number; total: number; mimeType: string };
const downloads: MediaAction[] = [];
let downloading = 0;
async function loadMedia(action: MediaAction) {
  const { ticket, attachmentId, original } = action;
  const id = selected;
  const key = JSON.stringify(["media", attachmentId, original]);
  try {
    if (!paired || !id || !visible) throw new Error("Conversation closed.");
    const allowCache = Boolean(connection && connection.tier >= (original ? 2 : 1));
    let chunks: Chunk[] | undefined;
    if (allowCache) chunks = await cached<Chunk[]>(key);
    if (!chunks) {
      chunks = [];
      let total = 1;
      for (let index = 0; index < total; index++) {
        if (id !== selected || !visible) throw new Error("Conversation closed.");
        const chunk = await rpc<Chunk>(original ? "media.chunk" : "media.thumb", {
          attachmentId,
          index,
        });
        if (
          chunk.index !== index ||
          !Number.isSafeInteger(chunk.total) ||
          chunk.total < 1 ||
          chunk.total > 256 ||
          (index > 0 && chunk.total !== total) ||
          !/^image\/(?:png|jpeg|gif|webp|avif)$/u.test(chunk.mimeType) ||
          chunk.data.length > (original ? 87382 : 54614)
        )
          throw new Error("Unsupported media.");
        chunks.push(chunk);
        total = chunk.total;
      }
      if (allowCache) await cacheValue(key, chunks);
    }
    post({
      type: "media",
      ticket,
      blob: new Blob(
        chunks.map((c) => fromBase64url(c.data)),
        { type: chunks[0]!.mimeType },
      ),
    });
  } catch (error) {
    post({
      type: "media",
      ticket,
      blob: null,
      error: error instanceof Error ? error.message : "Image unavailable.",
    });
  }
}
function nextMedia() {
  const job = downloads.shift();
  if (!job) return;
  downloading++;
  void loadMedia(job).finally(() => {
    downloading--;
    nextMedia();
  });
}
worker.onmessage = (event: MessageEvent<Action>) => {
  const action = event.data;
  if (action.type === "media") {
    if (downloads.length >= 32) {
      post({ type: "media", ticket: action.ticket, blob: null, error: "Image queue is full." });
      return;
    }
    downloads.push(action);
    if (downloading < 2) nextMedia();
    return;
  }
  // Cancel long-lived transports immediately, even while a previous RPC is waiting on a weak network.
  if (action.type === "select") {
    threadHead = -1;
    selected = action.id;
    abortStream();
  }
  if (action.type === "visible") {
    visible = action.active;
    if (!visible) {
      clearTimeout(timer);
      abortStream();
    }
    status();
  }
  if (action.type === "module" && !action.open) {
    moduleGeneration++;
    post({ type: "module", bytes: null });
  }
  enqueue(() => handle(action));
};
