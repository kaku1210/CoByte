// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- WS and yamux expose Node duplex streams with bounded handshake timeouts.
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import type * as NodeNet from "node:net";
import * as NodeStream from "node:stream";
import * as NodeTimersPromises from "node:timers/promises";
import WebSocket, { createWebSocketStream } from "ws";
import { Server, type Stream } from "yamux-js";
import { decodeRemoteBody, encodeRemoteReply } from "@cobyte/surface-bridge/transport";
import { RemoteError, type RemoteGateway } from "./index.ts";

export interface RelayTunnelState {
  readonly state: "connecting" | "connected" | "reconnecting" | "disconnected" | "error";
  readonly url: string;
  readonly lastError?: string;
  readonly connectedAt?: number;
}

export interface RelayOptions {
  url: string;
  hostToken: string;
  routeToken: string;
  authorizeEgress: (url: string) => Promise<void>;
  lookup?: NodeNet.LookupFunction;
  onStateChange?: (state: RelayTunnelState) => void;
  /** When true (e.g. startup auto-resume), keep retrying in the background if the first dial fails. */
  retryInitialConnect?: boolean;
}
const maxBody = 4 * 1024 * 1024;
const maxHeaders = 8192;

/** yamux-js requires complete frames, while a WebSocket byte stream can split any header or payload. */
class YamuxFrames extends NodeStream.Transform {
  private pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private readonly onRemoteReset: (streamId: number) => void;
  constructor(onRemoteReset: (streamId: number) => void) {
    super();
    this.onRemoteReset = onRemoteReset;
  }
  override _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    done: NodeStream.TransformCallback,
  ) {
    const buf = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    let offset = 0;
    while (buf.length - offset >= 12) {
      const type = buf[offset + 1]!;
      const flags = buf.readUInt16BE(offset + 2);
      const streamId = buf.readUInt32BE(offset + 4);
      const size = type === 0 ? buf.readUInt32BE(offset + 8) : 0;
      if (buf[offset] !== 0 || type > 3 || size > maxBody)
        return done(new Error("Invalid relay frame"));
      const end = offset + 12 + size;
      if (end > buf.length) break;
      this.push(buf.subarray(offset, end));
      // yamux-js drops reset streams from its map without emitting 'close'/'end'/'error'; notify listeners immediately.
      if (streamId !== 0 && (flags & 0x8) !== 0) {
        this.onRemoteReset(streamId);
      }
      offset = end;
    }
    this.pending = buf.subarray(offset);
    done();
  }
}
async function readEnvelope(stream: NodeStream.Duplex) {
  let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let headerEnd = -1;
  let length = 0;
  let path = "";
  for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
    buffer = Buffer.concat([buffer, chunk]);
    if (headerEnd === -1) {
      headerEnd = buffer.indexOf("\r\n\r\n");
      if ((headerEnd === -1 ? buffer.length : headerEnd) > maxHeaders)
        throw new RemoteError(413, "Headers too large");
      if (headerEnd === -1) continue;
      const [line, ...headers] = buffer.toString("ascii", 0, headerEnd).split("\r\n");
      const match = /^POST (\/v1\/remote\/(?:exchange|events)) HTTP\/1\.1$/u.exec(line ?? "");
      if (!match) throw new RemoteError(404, "Unknown route");
      path = match[1]!;
      const sizes = headers.filter((h) => /^content-length:/iu.test(h));
      if (
        sizes.length !== 1 ||
        !/^Content-Length: *[0-9]+$/iu.test(sizes[0]!) ||
        headers.some((h) => /^transfer-encoding:/iu.test(h))
      )
        throw new RemoteError(400, "Invalid request length");
      length = Number(sizes[0]!.split(":")[1]);
      if (!Number.isSafeInteger(length) || length < 1 || length > maxBody)
        throw new RemoteError(413, "Invalid request length");
    }
    const start = headerEnd + 4;
    if (buffer.length === start + length)
      return { path, ...decodeRemoteBody(buffer.subarray(start)) };
    if (buffer.length > start + length) throw new RemoteError(400, "Unexpected request data");
  }
  throw new RemoteError(400, "Incomplete request");
}
async function write(stream: Stream, bytes: string | Buffer) {
  if (stream.destroyed) throw new Error("Relay stream closed");
  await new Promise<void>((resolve, reject) =>
    stream.write(bytes, (error?: Error | null) => (error ? reject(error) : resolve())),
  );
}
async function handleStream(
  stream: Stream,
  gateway: RemoteGateway,
  signal: AbortSignal,
  resetHandlers: Map<number, () => void>,
) {
  const disconnected = new AbortController();
  const close = () => {
    disconnected.abort();
  };
  const streamId = stream.ID();
  resetHandlers.set(streamId, () => {
    disconnected.abort();
    stream.destroy();
  });
  stream.once("close", close).once("end", close).on("error", close);
  const abort = () => stream.destroy();
  signal.addEventListener("abort", abort, { once: true });
  let headersSent = false;
  const timer = setTimeout(() => stream.destroy(), 10_000);
  try {
    const { path, wire, compact } = await readEnvelope(stream);
    clearTimeout(timer);
    stream.resume();
    if (path === "/v1/remote/exchange") {
      const reply = await gateway.handle(wire);
      const data = compact
        ? Buffer.from(encodeRemoteReply(reply))
        : Buffer.from(JSON.stringify(reply));
      await write(
        stream,
        "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: " +
          data.length +
          "\r\n\r\n",
      );
      headersSent = true;
      await write(stream, data);
    } else {
      const iterable = await gateway.openEvents(wire, disconnected.signal);
      await write(
        stream,
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nCache-Control: no-store\r\n\r\n",
      );
      headersSent = true;
      let writeChain = Promise.resolve();
      const enqueueChunk = (payload: Buffer) => {
        const chunk = Buffer.concat([
          Buffer.from(payload.length.toString(16) + "\r\n"),
          payload,
          Buffer.from("\r\n"),
        ]);
        const next = writeChain.then(() => write(stream, chunk));
        writeChain = next.catch(() => {});
        return next;
      };
      const keepaliveFrame = Buffer.from(": keepalive\n\n");
      const keepaliveTimer = setInterval(() => {
        if (!stream.destroyed && !disconnected.signal.aborted) {
          void enqueueChunk(keepaliveFrame).catch(() => stream.destroy());
        }
      }, 20_000);
      keepaliveTimer.unref?.();
      try {
        for await (const event of iterable) {
          await enqueueChunk(Buffer.from("data: " + JSON.stringify(event) + "\n\n"));
        }
      } finally {
        clearInterval(keepaliveTimer);
      }
      await writeChain;
      await write(stream, "0\r\n\r\n");
    }
  } catch (e) {
    if (!headersSent && !stream.destroyed && !disconnected.signal.aborted) {
      const status = e instanceof RemoteError ? e.status : 400;
      const bodyText =
        e instanceof RemoteError && (status === 400 || status === 409 || status === 422)
          ? e.message.replace(/[\r\n]+/gu, " ").slice(0, 256)
          : "";
      const bodyBytes = Buffer.from(bodyText, "utf8");
      await write(
        stream,
        "HTTP/1.1 " +
          status +
          " Request rejected\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: " +
          bodyBytes.length +
          "\r\n\r\n",
      );
      if (bodyBytes.length > 0) {
        await write(stream, bodyBytes);
      }
    }
  } finally {
    clearTimeout(timer);
    resetHandlers.delete(streamId);
    signal.removeEventListener("abort", abort);
    disconnected.abort();
    stream.close();
  }
}

async function dial(options: RelayOptions, gateway: RemoteGateway, signal: AbortSignal) {
  const url = new URL(options.url);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "wss:" && !(loopback && url.protocol === "ws:")) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !["/", "/v1/host/connect"].includes(url.pathname)
  )
    throw new Error("Invalid secure relay URL");
  url.pathname = "/v1/host/connect";
  if (!options.hostToken || !/^[A-Za-z0-9_-]{32,128}$/u.test(options.routeToken))
    throw new Error("Invalid relay credentials");
  await options.authorizeEgress(url.href);
  signal.throwIfAborted();
  const socket = new WebSocket(url, {
    perMessageDeflate: false,
    followRedirects: false,
    handshakeTimeout: 8_000,
    maxPayload: maxBody + 12,
    ...(options.lookup ? { lookup: options.lookup } : {}),
    headers: {
      Authorization: "Bearer " + options.hostToken,
      "X-CoByte-Route": NodeCrypto.createHash("sha256")
        .update(options.routeToken)
        .digest("base64url"),
    },
  });
  const stop = () => socket.terminate();
  const closed = NodeEvents.EventEmitter.once(socket, "close").then(
    () => undefined,
    () => undefined,
  );
  socket.on("error", stop);
  signal.addEventListener("abort", stop, { once: true });
  void closed.then(() => signal.removeEventListener("abort", stop));
  await NodeEvents.EventEmitter.once(socket, "open", { signal });
  const transport = createWebSocketStream(socket);
  const resetHandlers = new Map<number, () => void>();
  const frames = new YamuxFrames((streamId) => {
    const handler = resetHandlers.get(streamId);
    if (handler) {
      handler();
    } else {
      queueMicrotask(() => resetHandlers.get(streamId)?.());
    }
  });
  const live = new AbortController();
  const mux = new Server(
    (stream) => {
      void handleStream(stream as Stream, gateway, live.signal, resetHandlers).catch(() =>
        stream.destroy(),
      );
    },
    {
      acceptBacklog: 64,
      enableKeepAlive: false,
      logger: () => {},
    },
  );
  mux.on("error", stop);
  frames.on("error", stop);
  transport.on("error", stop);
  transport.pipe(frames);
  frames.pipe(mux);
  mux.pipe(transport);
  void closed.then(() => {
    live.abort();
    mux.close();
    frames.destroy();
    transport.destroy();
  });
  return { closed };
}

/** The first dial is observable by the local operator; reconnects repeat the host egress check. */
export async function connectRelay(
  options: RelayOptions,
  gateway: RemoteGateway,
  signal: AbortSignal,
) {
  const report = (
    state: RelayTunnelState["state"],
    extra?: { readonly lastError?: string; readonly connectedAt?: number },
  ) => {
    options.onStateChange?.({
      state,
      url: options.url,
      ...(extra?.lastError !== undefined ? { lastError: extra.lastError } : {}),
      ...(extra?.connectedAt !== undefined ? { connectedAt: extra.connectedAt } : {}),
    });
  };
  const onAbort = () => report("disconnected");
  signal.addEventListener("abort", onAbort, { once: true });
  report("connecting");
  const startReconnectLoop = (
    initialConnection: { closed: Promise<void> } | null,
    initialError?: unknown,
  ) => {
    void (async () => {
      let connection = initialConnection;
      if (connection === null && !signal.aborted) {
        report("reconnecting", {
          lastError: initialError instanceof Error ? initialError.message : String(initialError),
        });
      }
      while (!signal.aborted) {
        if (connection !== null) {
          await connection.closed;
          if (signal.aborted) break;
          report("reconnecting");
        }
        let backoff = 1000;
        while (!signal.aborted) {
          await NodeTimersPromises.setTimeout(backoff, undefined, { signal });
          try {
            connection = await dial(options, gateway, signal);
            // @effect-diagnostics-next-line globalDate:off -- Wall-clock timestamp for local operator telemetry.
            report("connected", { connectedAt: Date.now() });
            break;
          } catch (error) {
            if (!signal.aborted) {
              report("reconnecting", {
                lastError: error instanceof Error ? error.message : String(error),
              });
            }
            backoff = Math.min(30_000, backoff * 2);
          }
        }
      }
    })().catch((error: unknown) => {
      if (!signal.aborted) throw error;
    });
  };
  let first: { closed: Promise<void> };
  try {
    first = await dial(options, gateway, signal);
  } catch (error) {
    if (options.retryInitialConnect && !signal.aborted) {
      startReconnectLoop(null, error);
      return;
    }
    signal.removeEventListener("abort", onAbort);
    if (!signal.aborted) {
      report("error", { lastError: error instanceof Error ? error.message : String(error) });
    }
    throw error;
  }
  // @effect-diagnostics-next-line globalDate:off -- Wall-clock timestamp for local operator telemetry.
  report("connected", { connectedAt: Date.now() });
  startReconnectLoop(first);
}
