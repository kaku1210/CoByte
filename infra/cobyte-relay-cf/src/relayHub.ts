import {
  BufferBudgetExceededError,
  createStreamingBody,
  readBoundedBody,
  readResponseHead,
  writeFixedRequest,
  type ParsedResponseHead,
} from "./http1.ts";
import {
  APP_CSP,
  EVENTS_PATH,
  EXCHANGE_PATH,
  HOST_PATH,
  INTERNAL_PEER_HEADER,
  applyCorsHeaders,
  applyCorsToRecord,
  baseSecurityHeaders,
  emptyResponse,
  extractBearer,
  isValidOperatorToken,
  isValidRouteDigest,
  matchAllowedOrigin,
  parseAllowedOrigins,
  rateLimitedResponse,
  sha256Base64Url,
  sha256Bytes,
  timingSafeEqualBytes,
} from "./security.ts";
import { YamuxClientSession, type YamuxStream } from "./yamux.ts";

export interface RelayEnv {
  readonly RELAY_HUB: DurableObjectNamespace;
  readonly COBYTE_RELAY_HOST_TOKEN?: string;
  readonly ALLOWED_ORIGINS?: string;
  readonly ASSETS?: Fetcher;
}

const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
// Isolate-wide buffer cap keeps aggregate upload/response buffering well below the 128 MB Workers isolate limit.
const MAX_TOTAL_BUFFERED_BYTES = 16 * 1024 * 1024;
const MAX_HOSTS = 32;
const MAX_STREAMS_PER_HOST = 32;
const MAX_STREAMS_PER_PEER = 8;
const MAX_STREAMS_PER_DEVICE = 6;
const MAX_FAILURES = 8;
const MAX_OFFENDERS = 4096;
const FAILURE_WINDOW_MS = 60_000;
const REQUEST_TIMEOUT_MS = 20_000;
const KEEPALIVE_INTERVAL_MS = 30_000;
const PING_TIMEOUT_MS = 15_000;
const FAILURE_STORAGE_PREFIX = "breaker:";

interface FailureWindow {
  count: number;
  end: number;
}

// Ephemeral connection metadata attached only to a live WebSocket for hibernation continuity.
interface HostAttachment {
  route: string;
  nextStreamId: number;
  lastActivityAt: number;
  pendingPingId: number | null;
  pendingPingAt: number | null;
}

interface HostRegistration {
  readonly route: string;
  readonly socket: WebSocket;
  readonly session: YamuxClientSession;
  active: number;
  nextStreamId: number;
  lastActivityAt: number;
  pendingPingId: number | null;
  pendingPingAt: number | null;
}

function decrementCount(counts: Map<string, number>, key: string): void {
  const current = counts.get(key) ?? 0;
  if (current <= 1) {
    counts.delete(key);
  } else {
    counts.set(key, current - 1);
  }
}

function parseContentLength(
  raw: string | null,
):
  | { readonly ok: true; readonly length: number | null }
  | { readonly ok: false; readonly status: 400 | 413 } {
  if (raw === null) return { ok: true, length: null };
  const trimmed = raw.trim();
  if (!/^[0-9]+$/u.test(trimmed)) return { ok: false, status: 400 };
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_REQUEST_BYTES) {
    return { ok: false, status: 413 };
  }
  return { ok: true, length: parsed };
}

async function readBoundedRequestBody(
  request: Request,
  declaredLength: number | null,
  signal: AbortSignal,
  reserveBytes: (bytes: number) => boolean,
): Promise<
  | { readonly ok: true; readonly body: Uint8Array<ArrayBuffer> }
  | { readonly ok: false; readonly status: 400 | 408 | 413 | 503 }
> {
  if (signal.aborted) {
    return { ok: false, status: 408 };
  }
  if (request.body === null) {
    if (declaredLength !== null && declaredLength > 0) {
      return { ok: false, status: 400 };
    }
    return { ok: true, body: new Uint8Array(0) };
  }

  // Pre-allocate once when Content-Length is known so upload chunks are never duplicated into a second full copy.
  let target: Uint8Array<ArrayBuffer> | null = null;
  if (declaredLength !== null && declaredLength > 0) {
    if (!reserveBytes(declaredLength)) {
      return { ok: false, status: 503 };
    }
    target = new Uint8Array(declaredLength);
  }

  const reader = request.body.getReader();
  const parts: Array<Uint8Array<ArrayBuffer>> = [];
  let total = 0;

  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      if (signal.aborted) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 408 };
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const nextTotal = total + value.byteLength;
      if (nextTotal > MAX_REQUEST_BYTES) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 413 };
      }
      if (declaredLength !== null && nextTotal > declaredLength) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 400 };
      }
      if (target !== null) {
        target.set(value, total);
      } else {
        if (!reserveBytes(value.byteLength)) {
          await reader.cancel().catch(() => {});
          return { ok: false, status: 503 };
        }
        parts.push(new Uint8Array(value));
      }
      total = nextTotal;
    }
  } catch {
    return { ok: false, status: signal.aborted ? 408 : 400 };
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }

  if (signal.aborted) {
    return { ok: false, status: 408 };
  }
  if (declaredLength !== null && total !== declaredLength) {
    return { ok: false, status: 400 };
  }
  if (target !== null) {
    return { ok: true, body: target };
  }
  if (parts.length === 0) return { ok: true, body: new Uint8Array(0) };
  if (parts.length === 1) return { ok: true, body: parts[0]! };

  if (!reserveBytes(total)) {
    return { ok: false, status: 503 };
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.byteLength;
  }
  return { ok: true, body: merged };
}

function isBodylessStatus(statusCode: number): boolean {
  return statusCode === 204 || statusCode === 205 || statusCode === 304;
}

function withCorsExtra(corsOrigin?: string): Readonly<Record<string, string>> | undefined {
  if (!corsOrigin) return undefined;
  const extra: Record<string, string> = {};
  applyCorsToRecord(extra, corsOrigin);
  return extra;
}

export class RelayHub implements DurableObject {
  private readonly ctx: DurableObjectState;
  private readonly env: RelayEnv;
  private readonly hosts = new Map<string, HostRegistration>();
  private readonly sockets = new Map<WebSocket, HostRegistration>();
  private readonly peers = new Map<string, number>();
  private readonly devices = new Map<string, number>();
  private readonly failures = new Map<string, FailureWindow>();
  private bufferedBytes = 0;
  private nextSweepAt = 0;
  private nextPingId = 1;
  private rehydrated = false;
  private breakersLoaded = false;
  private cachedSecretToken = "";
  private cachedSecretHash: Uint8Array<ArrayBuffer> | null = null;

  constructor(ctx: DurableObjectState, env: RelayEnv) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    this.ensureRehydrated();
    await this.ensureBreakersLoaded();
    const url = new URL(request.url);
    const peer = request.headers.get(INTERNAL_PEER_HEADER) || "unknown-peer";

    if (url.pathname === HOST_PATH) {
      return this.handleHostConnect(request, peer);
    }
    if (url.pathname === EXCHANGE_PATH || url.pathname === EVENTS_PATH) {
      return this.handleClientForward(request, url.pathname, peer);
    }
    return emptyResponse(404);
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    this.ensureRehydrated();
    const host = this.sockets.get(ws);
    if (!host) {
      try {
        ws.close(1008, "Unknown host registration");
      } catch {
        // Socket already closed.
      }
      return;
    }
    if (typeof message === "string") {
      host.session.close(1, "Binary yamux frames required");
      return;
    }
    host.session.onBinaryMessage(message);
  }

  webSocketClose(ws: WebSocket, code: number, reason: string, _wasClean: boolean): void {
    this.ensureRehydrated();
    const host = this.sockets.get(ws);
    if (host) {
      host.session.handleTransportClosed("Host WebSocket closed");
    }
    // Reciprocal close is required by Cloudflare's WebSocket Hibernation API under 2026 compatibility dates.
    try {
      const safeCode = code === 1005 || code === 1006 || code < 1000 || code > 4999 ? 1000 : code;
      ws.close(safeCode, reason);
    } catch {
      // Socket already closed.
    }
  }

  webSocketError(ws: WebSocket, _error: unknown): void {
    this.ensureRehydrated();
    const host = this.sockets.get(ws);
    if (host) {
      host.session.handleTransportClosed("Host WebSocket error");
    }
  }

  async alarm(): Promise<void> {
    this.ensureRehydrated();
    await this.ensureBreakersLoaded();

    const now = Date.now();
    await this.pruneExpiredBreakers(now);

    if (this.hosts.size === 0 && this.failures.size === 0) {
      await this.ctx.storage.deleteAlarm();
      return;
    }

    let earliestNext = now + KEEPALIVE_INTERVAL_MS;

    for (const host of Array.from(this.hosts.values())) {
      if (host.pendingPingId !== null && host.pendingPingAt !== null) {
        if (now - host.pendingPingAt >= PING_TIMEOUT_MS) {
          host.session.close(0, "Host keepalive timeout");
        } else {
          earliestNext = Math.min(earliestNext, host.pendingPingAt + PING_TIMEOUT_MS);
        }
        continue;
      }

      if (now - host.lastActivityAt >= KEEPALIVE_INTERVAL_MS) {
        const pingId = this.nextPingId;
        this.nextPingId = this.nextPingId >= 0x7fffffff ? 1 : this.nextPingId + 1;
        if (host.session.sendPing(pingId)) {
          host.pendingPingId = pingId;
          host.pendingPingAt = now;
          this.persistAttachment(host);
          earliestNext = Math.min(earliestNext, now + PING_TIMEOUT_MS);
        }
      } else {
        earliestNext = Math.min(earliestNext, host.lastActivityAt + KEEPALIVE_INTERVAL_MS);
      }
    }

    for (const entry of this.failures.values()) {
      earliestNext = Math.min(earliestNext, entry.end);
    }

    if (this.hosts.size > 0 || this.failures.size > 0) {
      await this.ctx.storage.setAlarm(Math.max(now + 1000, earliestNext));
    } else {
      await this.ctx.storage.deleteAlarm();
    }
  }

  // Persist only anonymous SHA-256 breaker hashes (never raw IPs, routes, tokens, or payloads) across hibernation.
  private async ensureBreakersLoaded(): Promise<void> {
    if (this.breakersLoaded) return;
    this.breakersLoaded = true;
    try {
      const stored = await this.ctx.storage.list<FailureWindow>({
        prefix: FAILURE_STORAGE_PREFIX,
        limit: MAX_OFFENDERS,
      });
      const now = Date.now();
      const expired: Array<string> = [];
      for (const [storageKey, entry] of stored) {
        if (!entry || typeof entry.end !== "number" || now >= entry.end) {
          expired.push(storageKey);
          continue;
        }
        this.failures.set(storageKey.slice(FAILURE_STORAGE_PREFIX.length), {
          count: entry.count,
          end: entry.end,
        });
      }
      if (expired.length > 0) {
        await this.ctx.storage.delete(expired);
      }
    } catch {
      // Storage unavailable in lightweight unit-test stubs; fall back cleanly to volatile map.
    }
  }

  private async pruneExpiredBreakers(now: number): Promise<void> {
    const expiredStorageKeys: Array<string> = [];
    for (const [entryKey, entry] of this.failures) {
      if (now >= entry.end) {
        this.failures.delete(entryKey);
        expiredStorageKeys.push(`${FAILURE_STORAGE_PREFIX}${entryKey}`);
      }
    }
    if (expiredStorageKeys.length > 0) {
      try {
        await this.ctx.storage.delete(expiredStorageKeys);
      } catch {
        // Ignore stub storage errors.
      }
    }
  }

  // A fixed-size table bounds memory even when unauthenticated addresses rotate.
  private async denied(rawKey: string, record: boolean): Promise<boolean> {
    const key = await sha256Base64Url(rawKey);
    const now = Date.now();
    if (now >= this.nextSweepAt) {
      await this.pruneExpiredBreakers(now);
      this.nextSweepAt = now + FAILURE_WINDOW_MS;
    }

    let entry = this.failures.get(key);
    if (!entry || now >= entry.end) {
      if (entry) {
        this.failures.delete(key);
        void this.ctx.storage.delete(`${FAILURE_STORAGE_PREFIX}${key}`).catch(() => {});
      }
      if (!record) return false;
      if (this.failures.size >= MAX_OFFENDERS) {
        return true;
      }
      entry = { count: 0, end: now + FAILURE_WINDOW_MS };
    }
    if (record && entry.count < MAX_FAILURES) {
      entry.count += 1;
      this.failures.set(key, entry);
      try {
        await this.ctx.storage.put(`${FAILURE_STORAGE_PREFIX}${key}`, entry);
        await this.ensureNextAlarm(entry.end);
      } catch {
        // Keep in-memory enforcement if storage is unavailable.
      }
    }
    return entry.count >= MAX_FAILURES;
  }

  private async unauthorized(peer: string, corsOrigin?: string): Promise<Response> {
    if (await this.denied(peer, true)) {
      return rateLimitedResponse(corsOrigin);
    }
    return emptyResponse(401, withCorsExtra(corsOrigin));
  }

  private async getOperatorSecretHash(): Promise<Uint8Array<ArrayBuffer> | null> {
    const token = this.env.COBYTE_RELAY_HOST_TOKEN;
    if (!isValidOperatorToken(token)) return null;
    if (this.cachedSecretHash !== null && this.cachedSecretToken === token) {
      return this.cachedSecretHash;
    }
    this.cachedSecretHash = await sha256Bytes(token);
    this.cachedSecretToken = token;
    return this.cachedSecretHash;
  }

  private async handleHostConnect(request: Request, peer: string): Promise<Response> {
    if (request.method !== "GET") {
      return emptyResponse(405);
    }

    const secretHash = await this.getOperatorSecretHash();
    if (secretHash === null) {
      return emptyResponse(503);
    }

    const tokenDigest = await sha256Bytes(extractBearer(request));
    if (!timingSafeEqualBytes(tokenDigest, secretHash)) {
      return this.unauthorized(peer);
    }

    const route = request.headers.get("X-CoByte-Route");
    const origin = request.headers.get("Origin");
    if (!isValidRouteDigest(route) || (origin !== null && origin !== "")) {
      return emptyResponse(400);
    }

    const upgrade = request.headers.get("Upgrade");
    if (!upgrade || upgrade.toLowerCase() !== "websocket") {
      return emptyResponse(426, { Upgrade: "websocket" });
    }

    if (this.hosts.has(route)) {
      return emptyResponse(409);
    }
    if (this.hosts.size >= MAX_HOSTS) {
      return rateLimitedResponse();
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server, [route]);

    const initialAttachment: HostAttachment = {
      route,
      nextStreamId: 1,
      lastActivityAt: Date.now(),
      pendingPingId: null,
      pendingPingAt: null,
    };
    server.serializeAttachment(initialAttachment);
    this.attachHost(server, initialAttachment);

    await this.ensureKeepAliveAlarm();
    return new Response(null, { status: 101, webSocket: client });
  }

  private async handleClientForward(
    request: Request,
    path: string,
    peer: string,
  ): Promise<Response> {
    const allowedOrigins = parseAllowedOrigins(this.env.ALLOWED_ORIGINS);
    const corsOrigin = matchAllowedOrigin(request, allowedOrigins);

    if (request.method !== "POST") {
      return emptyResponse(405, withCorsExtra(corsOrigin));
    }

    const parsedLength = parseContentLength(request.headers.get("Content-Length"));
    if (!parsedLength.ok) {
      return emptyResponse(parsedLength.status, withCorsExtra(corsOrigin));
    }

    const token = extractBearer(request);
    if (!token) {
      return this.unauthorized(peer, corsOrigin);
    }

    const route = await sha256Base64Url(token);
    const host = this.hosts.get(route);
    if (!host || host.session.isDraining()) {
      return this.unauthorized(peer, corsOrigin);
    }

    // A caller-supplied pseudonym only narrows the cap; per-IP and per-host quotas always apply.
    const rawDevice = request.headers.get("X-CoByte-Device") ?? "";
    if (rawDevice.length > 96) {
      return emptyResponse(400, withCorsExtra(corsOrigin));
    }
    const deviceKey = `${route}|${rawDevice || peer}`;

    if (
      host.active >= MAX_STREAMS_PER_HOST ||
      (this.peers.get(peer) ?? 0) >= MAX_STREAMS_PER_PEER ||
      (this.devices.get(deviceKey) ?? 0) >= MAX_STREAMS_PER_DEVICE
    ) {
      return rateLimitedResponse(corsOrigin);
    }

    // Invalid route guesses cannot poison a valid route's failure window on a shared IP.
    const failureKey = `${peer}|${route}`;
    if (await this.denied(failureKey, false)) {
      return rateLimitedResponse(corsOrigin);
    }

    host.active += 1;
    this.peers.set(peer, (this.peers.get(peer) ?? 0) + 1);
    this.devices.set(deviceKey, (this.devices.get(deviceKey) ?? 0) + 1);

    let reservedBytes = 0;
    const reserveBytes = (bytes: number): boolean => {
      if (bytes <= 0) return true;
      if (this.bufferedBytes + bytes > MAX_TOTAL_BUFFERED_BYTES) {
        return false;
      }
      this.bufferedBytes += bytes;
      reservedBytes += bytes;
      return true;
    };
    const releaseBytes = () => {
      if (reservedBytes > 0) {
        this.bufferedBytes = Math.max(0, this.bufferedBytes - reservedBytes);
        reservedBytes = 0;
      }
    };

    let released = false;
    const releaseSlot = () => {
      releaseBytes();
      if (released) return;
      released = true;
      host.active = Math.max(0, host.active - 1);
      decrementCount(this.peers, peer);
      decrementCount(this.devices, deviceKey);
    };

    // Start the 20s deadline BEFORE reading upload bytes so slow or stalled clients cannot hold slots past timeout.
    const deadlineController = new AbortController();
    let stream: YamuxStream | null = null;
    const timeoutId = setTimeout(() => {
      deadlineController.abort();
      stream?.reset("Request deadline exceeded");
    }, REQUEST_TIMEOUT_MS);

    const onClientAbort = () => {
      deadlineController.abort();
      stream?.reset("Client request aborted");
      releaseSlot();
    };
    request.signal.addEventListener("abort", onClientAbort, { once: true });
    if (request.signal.aborted) {
      onClientAbort();
    }

    let handoffToStream = false;
    try {
      const bodyResult = await readBoundedRequestBody(
        request,
        parsedLength.length,
        deadlineController.signal,
        reserveBytes,
      );
      if (!bodyResult.ok) {
        return emptyResponse(bodyResult.status, withCorsExtra(corsOrigin));
      }

      try {
        stream = host.session.openStream();
      } catch {
        return emptyResponse(502, withCorsExtra(corsOrigin));
      }

      await writeFixedRequest(stream, path, bodyResult.body, deadlineController.signal);
      // Release upload buffer accounting immediately once written into yamux frames.
      releaseBytes();

      const head = await readResponseHead(stream, deadlineController.signal);
      const response = await this.buildClientResponse(
        path,
        stream,
        head,
        failureKey,
        corsOrigin,
        deadlineController.signal,
        reserveBytes,
        () => {
          request.signal.removeEventListener("abort", onClientAbort);
          releaseSlot();
        },
      );
      if (path === EVENTS_PATH && head.statusCode === 200) {
        handoffToStream = true;
      }
      return response;
    } catch (error) {
      stream?.reset("Relay exchange failed");
      if (error instanceof BufferBudgetExceededError) {
        return emptyResponse(503, withCorsExtra(corsOrigin));
      }
      return emptyResponse(502, withCorsExtra(corsOrigin));
    } finally {
      clearTimeout(timeoutId);
      if (!handoffToStream) {
        request.signal.removeEventListener("abort", onClientAbort);
        stream?.close();
        releaseSlot();
      }
    }
  }

  private async buildClientResponse(
    path: string,
    stream: YamuxStream,
    head: ParsedResponseHead,
    failureKey: string,
    corsOrigin: string | undefined,
    deadlineSignal: AbortSignal,
    reserveBytes: (bytes: number) => boolean,
    onStreamDone: () => void,
  ): Promise<Response> {
    if (head.statusCode === 401 || head.statusCode === 403) {
      stream.reset("Host rejected authentication");
      if (await this.denied(failureKey, true)) {
        return rateLimitedResponse(corsOrigin);
      }
      return emptyResponse(head.statusCode, withCorsExtra(corsOrigin));
    }

    if (
      head.statusCode < 200 ||
      head.statusCode >= 600 ||
      (head.statusCode >= 300 && head.statusCode < 400)
    ) {
      stream.reset("Invalid status code from host");
      return emptyResponse(502, withCorsExtra(corsOrigin));
    }

    const isStream = path === EVENTS_PATH && head.statusCode === 200;
    const headers = baseSecurityHeaders(APP_CSP);
    headers.set("Content-Type", isStream ? "text/event-stream" : "application/octet-stream");
    if (corsOrigin) {
      applyCorsHeaders(headers, corsOrigin);
    }

    if (isStream) {
      const body = createStreamingBody(stream, head, MAX_REQUEST_BYTES, onStreamDone);
      return new Response(body, { status: head.statusCode, headers });
    }

    if (isBodylessStatus(head.statusCode)) {
      return new Response(null, { status: head.statusCode, headers });
    }

    if (head.contentLength !== null && head.contentLength > MAX_REQUEST_BYTES) {
      stream.reset("Response exceeded 2 MiB cap");
      return emptyResponse(502, withCorsExtra(corsOrigin));
    }

    const body = await readBoundedBody(
      stream,
      head,
      MAX_REQUEST_BYTES,
      deadlineSignal,
      reserveBytes,
    );
    return new Response(body, { status: head.statusCode, headers });
  }

  private ensureRehydrated(): void {
    if (this.rehydrated) return;
    this.rehydrated = true;

    for (const ws of this.ctx.getWebSockets()) {
      const raw = ws.deserializeAttachment() as Partial<HostAttachment> | null;
      if (!raw || !isValidRouteDigest(raw.route ?? null) || this.hosts.has(raw.route!)) {
        try {
          ws.close(1008, "Stale host socket");
        } catch {
          // Socket already closed.
        }
        continue;
      }
      const attachment: HostAttachment = {
        route: raw.route!,
        nextStreamId:
          typeof raw.nextStreamId === "number" &&
          Number.isSafeInteger(raw.nextStreamId) &&
          raw.nextStreamId >= 1 &&
          raw.nextStreamId % 2 === 1
            ? raw.nextStreamId
            : 1,
        lastActivityAt: typeof raw.lastActivityAt === "number" ? raw.lastActivityAt : Date.now(),
        pendingPingId: typeof raw.pendingPingId === "number" ? raw.pendingPingId : null,
        pendingPingAt: typeof raw.pendingPingAt === "number" ? raw.pendingPingAt : null,
      };
      this.attachHost(ws, attachment);
    }
  }

  private attachHost(socket: WebSocket, attachment: HostAttachment): void {
    let registration: HostRegistration | undefined;

    const session = new YamuxClientSession(socket, {
      initialNextStreamId: attachment.nextStreamId,
      onStreamIdAdvanced: (nextStreamId) => {
        if (!registration) return;
        registration.nextStreamId = nextStreamId;
        this.persistAttachment(registration);
      },
      onPingAck: (opaque) => {
        if (!registration) return;
        registration.lastActivityAt = Date.now();
        if (registration.pendingPingId === opaque) {
          registration.pendingPingId = null;
          registration.pendingPingAt = null;
          this.persistAttachment(registration);
        }
      },
      onActivity: () => {
        if (!registration) return;
        registration.lastActivityAt = Date.now();
      },
      onClosed: () => {
        if (!registration) return;
        this.removeHost(registration);
      },
    });

    registration = {
      route: attachment.route,
      socket,
      session,
      active: 0,
      nextStreamId: attachment.nextStreamId,
      lastActivityAt: attachment.lastActivityAt,
      pendingPingId: attachment.pendingPingId,
      pendingPingAt: attachment.pendingPingAt,
    };

    this.hosts.set(attachment.route, registration);
    this.sockets.set(socket, registration);
  }

  private removeHost(registration: HostRegistration): void {
    if (this.hosts.get(registration.route) === registration) {
      this.hosts.delete(registration.route);
    }
    this.sockets.delete(registration.socket);
    if (this.hosts.size === 0 && this.failures.size === 0) {
      void this.ctx.storage.deleteAlarm().catch(() => {});
    }
  }

  private persistAttachment(registration: HostRegistration): void {
    try {
      registration.socket.serializeAttachment({
        route: registration.route,
        nextStreamId: registration.nextStreamId,
        lastActivityAt: registration.lastActivityAt,
        pendingPingId: registration.pendingPingId,
        pendingPingAt: registration.pendingPingAt,
      } satisfies HostAttachment);
    } catch {
      // Socket may have closed concurrently.
    }
  }

  private async ensureKeepAliveAlarm(): Promise<void> {
    await this.ensureNextAlarm(Date.now() + KEEPALIVE_INTERVAL_MS);
  }

  private async ensureNextAlarm(targetAt: number): Promise<void> {
    const existing = await this.ctx.storage.getAlarm();
    if (existing === null || targetAt < existing) {
      await this.ctx.storage.setAlarm(Math.max(Date.now() + 1000, targetAt));
    }
  }
}
