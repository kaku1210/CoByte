import type { RemoteUiModuleDescriptor, RemoteUiModuleId } from "@cobyte/surface-bridge";
import {
  beginPair,
  isAllowedRemoteOrigin,
  openReply,
  sealRequest,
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
  listCachedModuleIds,
  listSavedHosts,
  purgeCachedModule,
  readCachedModule,
  removeHostConnection,
  restoreConnection,
  saveConnection,
  toHostSummary,
  writeCachedModule,
  type Connection,
} from "./vault";
import { parseMessage } from "./markdown";
import {
  emptyShell,
  emptyThread,
  type Action,
  type Command,
  type HostPushConfig,
  type Notice,
  type RemoteModuleItem,
  type Shell,
  type Thread,
} from "./model";

declare const __COBYTE_REMOTE_API_ORIGIN__: string;

const apiOrigin =
  typeof __COBYTE_REMOTE_API_ORIGIN__ === "string" ? __COBYTE_REMOTE_API_ORIGIN__ : "";
const worker = self as unknown as DedicatedWorkerGlobalScope;
const post = (notice: Notice) => worker.postMessage(notice);

let connection: Connection | undefined;
let paired = false;
let visible = true;
let selected: string | null = null;
let shell: Shell = emptyShell;
let thread: Thread = emptyThread;
let threadHead = -1;
let outbox: Command[] = [];
let stream: AbortController | undefined;
let streamThread: string | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let moduleGeneration = 0;
let consecutiveFailures = 0;
let moduleCatalog: RemoteUiModuleDescriptor[] = [];
let activeModuleId: RemoteUiModuleId | null = null;
let flushing = false;
let inFlightCommandId: string | null = null;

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
  const hasQueued = outbox.some((item) => !item.stopped);
  post({
    type: "status",
    value: !visible
      ? "Sleeping"
      : consecutiveFailures >= 2
        ? "Offline (cached)"
        : hasQueued
          ? "Sending"
          : stream
            ? "Live"
            : "Idle",
  });
}

function abortStream() {
  stream?.abort();
  stream = undefined;
  streamThread = null;
  status();
}

function resolveEndpointOrigin(raw: string | null): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return apiOrigin;
  try {
    const parsed = new URL(trimmed);
    if (!isAllowedRemoteOrigin(parsed)) return apiOrigin;
    return parsed.origin;
  } catch {
    return apiOrigin;
  }
}

function request(path: string, body: BodyInit, signal: AbortSignal) {
  const headers: Record<string, string> = { "Content-Type": "application/octet-stream" };
  if (connection?.routeToken) headers.Authorization = "Bearer " + connection.routeToken;
  const base = connection?.endpointOrigin || apiOrigin;
  return fetch(base + "/v1/remote/" + path, {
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
  const activeConn = connection;
  const session = activeConn.session;
  const wire = await sealRequest(session, op, args);
  const response = await request("exchange", encodeRemoteRequest(wire), AbortSignal.timeout(12000));
  if (!response.ok) {
    // A browser may retry an interrupted fetch with its old nonce. Re-sign once with the same command ID.
    if (response.status === 401 && paired && freshProof && connection === activeConn) {
      return rpc<T>(op, args, false);
    }
    if (
      (response.status === 401 || (op === "hb" && response.status === 403)) &&
      paired &&
      connection === activeConn
    ) {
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
  if (!visible || !paired) return;
  const hasRetry = outbox.some((item) => !item.stopped);
  const delay = hasRetry ? Math.min(12000, 3000 * Math.max(1, consecutiveFailures)) : 12000;
  timer = setTimeout(wake, delay);
}

async function publishHosts() {
  if (connection?.tier === 0) {
    post({ type: "hosts", items: [toHostSummary(connection)], activeHostId: connection.hostId });
    return;
  }
  const { items, activeHostId } = await listSavedHosts();
  post({ type: "hosts", items, activeHostId: connection?.hostId ?? activeHostId });
}

async function publishModules() {
  const hostId = connection?.hostId ?? "";
  const cachedIds =
    connection && connection.tier > 0 ? new Set(await listCachedModuleIds(hostId)) : new Set();
  const items: RemoteModuleItem[] = moduleCatalog.map((entry) => ({
    ...entry,
    cached: cachedIds.has(entry.id),
  }));
  post({ type: "modules", items });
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
  try {
    const head = await rpc<{ seq: number }>("hb", {});
    consecutiveFailures = 0;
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
    status();
    updateStream();
  } catch (error) {
    if (!paired) return;
    if (!(error instanceof HttpError) || error.status === 429 || error.status >= 500) {
      consecutiveFailures++;
      status();
      return;
    }
    throw error;
  }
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
  let buffer = "";
  let latest = thread.seq;
  let queued = false;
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
  if (flushing) return;
  flushing = true;
  try {
    while (visible && paired) {
      const command = outbox.find((item) => !item.stopped);
      if (!command) return;
      if (inFlightCommandId === command.args.commandId) return;
      inFlightCommandId = command.args.commandId;
      command.attempts = (command.attempts ?? 0) + 1;
      command.state = command.attempts > 1 ? "retrying" : "sending";
      command.lastError = undefined;
      post({ type: "outbox", items: outbox.map((item) => ({ ...item })) });
      status();
      try {
        await rpc(command.op, command.args);
        consecutiveFailures = 0;
      } catch (error) {
        if (!paired) return;
        if (!(error instanceof HttpError) || error.status === 429 || error.status >= 500) {
          consecutiveFailures++;
          command.state = "retrying";
          command.lastError = "Network unavailable; will retry safely with same command ID.";
          await cacheValue("outbox", outbox);
          post({ type: "outbox", items: outbox.map((item) => ({ ...item })) });
          status();
          schedule();
          return;
        }
        command.stopped = true;
        command.state = "stopped";
        command.lastError = error instanceof Error ? error.message : "Host rejected request.";
        await cacheValue("outbox", outbox);
        post({ type: "outbox", items: outbox.map((item) => ({ ...item })) });
        report(error);
        continue;
      } finally {
        inFlightCommandId = null;
      }
      outbox = outbox.filter((item) => item.args.commandId !== command.args.commandId);
      await cacheValue("outbox", outbox);
      post({ type: "outbox", items: outbox.map((item) => ({ ...item })) });
      status();
    }
  } finally {
    flushing = false;
  }
}

function resetHostSessionView() {
  clearTimeout(timer);
  abortStream();
  moduleGeneration++;
  activeModuleId = null;
  moduleCatalog = [];
  selected = null;
  threadHead = -1;
  consecutiveFailures = 0;
  shell = emptyShell;
  thread = emptyThread;
  outbox = [];
  downloads.length = 0;
  post({ type: "module", loaded: null });
}

async function ready() {
  if (!connection) throw new Error("Open a pairing link.");
  paired = true;
  consecutiveFailures = 0;
  post({ type: "paired", tier: connection.tier, host: toHostSummary(connection) });
  await publishHosts();
  shell = (await cached<Shell>("shell")) ?? emptyShell;
  post({ type: "shell", value: shell });
  outbox = (await cached<Command[]>("outbox")) ?? [];
  post({ type: "outbox", items: outbox.map((item) => ({ ...item })) });
  schedule();
  wake();
  // Discover optional on-demand modules and push config lazily without delaying shell paint.
  void rpc<{ modules: RemoteUiModuleDescriptor[] }>("module.list", {})
    .then(async (res) => {
      moduleCatalog = res.modules ?? [];
      await publishModules();
    })
    .catch(() => undefined);
  void rpc<HostPushConfig>("push.config", {})
    .then((config) => post({ type: "push", config }))
    .catch(() => undefined);
}

async function handle(action: Action) {
  switch (action.type) {
    case "hosts.list": {
      await publishHosts();
      return;
    }
    case "begin": {
      if (action.tier === 0 || action.replaceAll) {
        resetHostSessionView();
        paired = false;
        await eraseVault();
      }
      const raw = action.fragment.trim();
      let fragmentText = raw;
      let originFromUrl: string | null = null;
      if (raw.includes("://")) {
        const parsed = new URL(raw);
        originFromUrl = parsed.origin;
        fragmentText = parsed.hash.startsWith("#") ? parsed.hash.slice(1) : parsed.hash;
      } else if (raw.startsWith("#")) {
        fragmentText = raw.slice(1);
      }
      const f = new URLSearchParams(fragmentText);
      const invite = {
        code: f.get("code") ?? "",
        hostKey: f.get("hostKey") ?? "",
        signingKey: f.get("signingKey") ?? "",
        expiresAt: Number(f.get("expiresAt")),
      };
      const result = await beginPair(invite);
      const environmentId = f.get("environmentId")?.trim() || undefined;
      const endpointOrigin = resolveEndpointOrigin(originFromUrl ?? f.get("origin"));
      const label =
        f.get("hostLabel")?.trim() ||
        (endpointOrigin ? new URL(endpointOrigin).host : "CoByte Host");
      const hostId = environmentId || invite.signingKey.slice(0, 16) || result.session.deviceId;
      resetHostSessionView();
      paired = false;
      connection = {
        hostId,
        label,
        endpointOrigin,
        ...(environmentId ? { environmentId } : {}),
        addedAt: Date.now(),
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
      post({ type: "sas", value: result.sas, hostLabel: label });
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
      if (connection.tier === 0) {
        await eraseVault();
      } else {
        await saveConnection(connection);
      }
      await ready();
      return;
    }
    case "resume": {
      resetHostSessionView();
      connection = await restoreConnection(action.hostId);
      await ready();
      return;
    }
    case "host.switch": {
      if (connection?.hostId === action.hostId && paired) return;
      if (connection?.tier === 0) {
        throw new Error("Private tab sessions cannot switch to persisted hosts.");
      }
      resetHostSessionView();
      paired = false;
      connection = await restoreConnection(action.hostId);
      await ready();
      return;
    }
    case "host.forget": {
      const wasActive = connection?.hostId === action.hostId;
      const remaining = await removeHostConnection(action.hostId);
      if (remaining === 0) {
        resetHostSessionView();
        paired = false;
        connection = undefined;
        post({ type: "hosts", items: [], activeHostId: null });
        post({ type: "locked", reason: "Saved device removed." });
        return;
      }
      if (wasActive) {
        resetHostSessionView();
        paired = false;
        connection = await restoreConnection();
        await ready();
      } else {
        await publishHosts();
      }
      return;
    }
    case "forget":
      resetHostSessionView();
      paired = false;
      connection = undefined;
      await eraseVault();
      post({ type: "hosts", items: [], activeHostId: null });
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
      if (!item) return;
      if (action.retry) {
        item.stopped = false;
        item.state = "queued";
        item.lastError = undefined;
      } else {
        outbox = outbox.filter((c) => c !== item);
      }
      await cacheValue("outbox", outbox);
      post({ type: "outbox", items: outbox.map((entry) => ({ ...entry })) });
      await refresh();
      return;
    }
    case "write": {
      if (!paired) throw new Error("Pair before sending.");
      if (outbox.length >= 100) throw new Error("Outbox is full. Reconnect before sending more.");
      if (!outbox.some((item) => item.args.commandId === action.command.args.commandId)) {
        outbox.push({
          ...action.command,
          state: "queued",
          attempts: 0,
          queuedAt: Date.now(),
        });
      }
      await cacheValue("outbox", outbox);
      post({ type: "outbox", items: outbox.map((entry) => ({ ...entry })) });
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
    case "module.list": {
      if (!connection || !paired) return;
      const res = await rpc<{ modules: RemoteUiModuleDescriptor[] }>("module.list", {});
      moduleCatalog = res.modules ?? [];
      await publishModules();
      return;
    }
    case "module": {
      const generation = moduleGeneration;
      const targetId: RemoteUiModuleId = action.moduleId ?? activeModuleId ?? "ui.quick-commands";
      if (!action.open) {
        activeModuleId = null;
        await discard("module");
        if (connection) await purgeCachedModule(connection.hostId, targetId);
        await publishModules();
        return;
      }
      if (!connection || !paired) throw new Error("Pair before opening modules.");
      const allowCache = connection.tier > 0;
      let fromCache = false;
      let bundle = allowCache ? await readCachedModule(connection.hostId, targetId) : undefined;
      if (bundle) {
        fromCache = true;
      } else {
        bundle = await rpc<SignedModule>("module.load", { moduleId: targetId });
      }
      // Always dual-verify host Ed25519 signature + SHA-256 digest even when restored from Cache Storage.
      let bytes: Uint8Array<ArrayBuffer>;
      try {
        bytes = await verifySignedModule(connection.session.signingKey, bundle);
      } catch (error) {
        if (fromCache) await purgeCachedModule(connection.hostId, targetId);
        throw error;
      }
      if (generation !== moduleGeneration) return;
      if (allowCache && !fromCache) {
        await writeCachedModule(connection.hostId, targetId, bundle);
      }
      activeModuleId = targetId;
      await publishModules();
      post({
        type: "module",
        loaded: {
          moduleId: targetId,
          version: bundle.manifest.version,
          bytes,
          fromCache,
        },
      });
      return;
    }
    case "push.config": {
      if (!connection || !paired) return;
      const config = await rpc<HostPushConfig>("push.config", {});
      post({ type: "push", config });
      return;
    }
    case "push.subscribe": {
      if (!connection || !paired) throw new Error("Pair before enabling notifications.");
      await rpc("push.subscribe", { subscription: action.subscription });
      const config = await rpc<HostPushConfig>("push.config", {});
      post({ type: "push", config });
      return;
    }
    case "push.unsubscribe": {
      if (!connection || !paired) return;
      await rpc("push.unsubscribe", action.endpoint ? { endpoint: action.endpoint } : {});
      const config = await rpc<HostPushConfig>("push.config", {});
      post({ type: "push", config });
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
    post({ type: "module", loaded: null });
  }
  enqueue(() => handle(action));
};
