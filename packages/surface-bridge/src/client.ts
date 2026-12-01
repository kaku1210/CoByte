// @effect-diagnostics globalDate:off globalFetch:off globalTimers:off cryptoRandomUUID:off extendsNativeError:off -- Zero-dependency E2EE/PoP relay client connector shared by Node/Electron and web surfaces.
import {
  beginPair,
  isAllowedRemoteOrigin,
  openReply,
  sealRequest,
  type ParsedRemoteInvitation,
  type RelayCommandReply,
  type RelayHeartbeatReply,
  type RelayHostInfo,
  type RelayMediaChunk,
  type RelayShellSnapshot,
  type RelayStreamEvent,
  type RelayThreadCreateReply,
  type RelayThreadSnapshot,
  type RemoteAccessLevel,
  type RemoteSession,
} from "./remote.ts";
import { decodeRemoteReply, encodeRemoteRequest } from "./transport.ts";

export type RelayConnectionPhase =
  | "idle"
  | "pairing"
  | "awaiting-confirmation"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnected"
  | "revoked"
  | "error";

export type RelayWriteOp =
  | "message.send"
  | "thread.create"
  | "approval.respond"
  | "question.respond";

export interface RelayOutboxItem {
  readonly commandId: string;
  readonly op: RelayWriteOp;
  readonly params: Record<string, unknown>;
  readonly createdAt: number;
  stopped?: boolean;
  lastError?: string;
}

export interface RelayClientSnapshot {
  readonly connectionId: string;
  readonly deviceId: string;
  readonly endpointOrigin: string;
  readonly hasRouteToken: boolean;
  readonly label: string;
  readonly environmentId: string | null;
  readonly serverVersion: string | null;
  readonly access: RemoteAccessLevel | null;
  readonly phase: RelayConnectionPhase;
  readonly sas: string | null;
  readonly lastSeen: number | null;
  readonly lastError: string | null;
  readonly reconnectAttempt: number;
  readonly outboxCount: number;
  readonly streamingThreadId: string | null;
  readonly shellSeq: number;
  readonly projectCount: number;
  readonly threadCount: number;
  readonly runningThreadCount: number;
}

export type RelayClientEvent =
  | { readonly type: "state"; readonly snapshot: RelayClientSnapshot }
  | { readonly type: "shell"; readonly connectionId: string; readonly shell: RelayShellSnapshot }
  | {
      readonly type: "thread";
      readonly connectionId: string;
      readonly threadId: string;
      readonly thread: RelayThreadSnapshot;
    }
  | {
      readonly type: "stream-event";
      readonly connectionId: string;
      readonly threadId: string;
      readonly event: RelayStreamEvent;
    };

export interface RelayClientConnectorOptions {
  readonly connectionId?: string;
  readonly label?: string;
  readonly heartbeatIntervalMs?: number;
  readonly requestTimeoutMs?: number;
  readonly maxReconnectDelayMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly onEvent?: (event: RelayClientEvent) => void;
}

export interface RelayPairingBeginResult {
  readonly connectionId: string;
  readonly deviceId: string;
  readonly sas: string;
  readonly endpointOrigin: string;
  readonly routeToken: string;
  readonly expiresAt: number;
  readonly label: string;
  readonly environmentId: string | null;
  readonly session: RemoteSession;
}

export interface RelayRestoreInput {
  readonly connectionId?: string;
  readonly endpointOrigin: string;
  readonly routeToken: string;
  readonly session: RemoteSession;
  readonly label?: string;
  readonly environmentId?: string | null;
  readonly serverVersion?: string | null;
  readonly access?: RemoteAccessLevel | null;
  readonly autoConnect?: boolean;
}

export class RelayHttpError extends Error {
  readonly status: number;
  constructor(status: number, message?: string) {
    super(message ?? `Remote host returned HTTP ${status}`);
    this.status = status;
  }
}

const DEFAULT_HEARTBEAT_MS = 12_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RECONNECT_DELAY_MS = 30_000;
const INITIAL_RECONNECT_DELAY_MS = 1_000;
const MAX_OUTBOX_ITEMS = 100;
const MAX_SSE_BUFFER_BYTES = 1024 * 1024;

function isTransientRelayError(error: unknown): boolean {
  if (error instanceof RelayHttpError) {
    return error.status === 408 || error.status === 429 || error.status >= 500;
  }
  return !(error instanceof Error && error.name === "AbortError");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Bidirectional E2EE + PoP client connector for a single CoByte host reachable via
 * `cobyte-relay` (zero-knowledge blind relay) or direct HTTPS/loopback gateway.
 */
export class RelayClientConnector {
  private readonly fetchImpl: typeof fetch;
  private readonly heartbeatIntervalMs: number;
  private readonly requestTimeoutMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly onEvent: ((event: RelayClientEvent) => void) | undefined;
  private readonly lifecycle = new AbortController();

  private connectionId: string;
  private endpointOrigin = "";
  private routeToken = "";
  private session: RemoteSession | undefined;
  private label: string;
  private environmentId: string | null = null;
  private serverVersion: string | null = null;
  private access: RemoteAccessLevel | null = null;
  private phase: RelayConnectionPhase = "idle";
  private sas: string | null = null;
  private lastSeen: number | null = null;
  private lastError: string | null = null;
  private reconnectAttempt = 0;

  private shell: RelayShellSnapshot = { seq: 0, projects: [], threads: [] };
  private readonly threads = new Map<string, RelayThreadSnapshot>();
  private readonly outbox: RelayOutboxItem[] = [];

  private heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private streamController: AbortController | undefined;
  private streamingThreadId: string | null = null;
  private heartbeatInFlight = false;
  private flushingOutbox = false;

  constructor(options: RelayClientConnectorOptions = {}) {
    this.connectionId = options.connectionId ?? crypto.randomUUID();
    this.label = options.label?.trim() || "Remote CoByte Host";
    this.heartbeatIntervalMs = Math.max(3_000, options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_MS);
    this.requestTimeoutMs = Math.max(2_000, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    this.maxReconnectDelayMs = Math.max(
      INITIAL_RECONNECT_DELAY_MS,
      options.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_DELAY_MS,
    );
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.onEvent = options.onEvent;
  }

  getSnapshot(): RelayClientSnapshot {
    return {
      connectionId: this.connectionId,
      deviceId: this.session?.deviceId ?? "",
      endpointOrigin: this.endpointOrigin,
      hasRouteToken: this.routeToken.length > 0,
      label: this.label,
      environmentId: this.environmentId,
      serverVersion: this.serverVersion,
      access: this.access,
      phase: this.phase,
      sas: this.phase === "awaiting-confirmation" ? this.sas : null,
      lastSeen: this.lastSeen,
      lastError: this.lastError,
      reconnectAttempt: this.reconnectAttempt,
      outboxCount: this.outbox.length,
      streamingThreadId: this.streamingThreadId,
      shellSeq: this.shell.seq,
      projectCount: this.shell.projects.length,
      threadCount: this.shell.threads.length,
      runningThreadCount: this.shell.threads.filter((thread) => thread.running).length,
    };
  }

  getCachedShell(): RelayShellSnapshot {
    return this.shell;
  }

  getCachedThread(threadId: string): RelayThreadSnapshot | undefined {
    return this.threads.get(threadId);
  }

  getSession(): RemoteSession | undefined {
    return this.session;
  }

  /** Replace in-memory CryptoKey handles (e.g., locking extractable keys to non-extractable after persistence). */
  replaceSession(session: RemoteSession): void {
    if (this.lifecycle.signal.aborted) return;
    this.session = session;
  }

  getRouteToken(): string {
    return this.routeToken;
  }

  private emit(event: RelayClientEvent) {
    this.onEvent?.(event);
  }

  private emitState() {
    this.emit({ type: "state", snapshot: this.getSnapshot() });
  }

  private setPhase(phase: RelayConnectionPhase, error: string | null = null) {
    this.phase = phase;
    this.lastError = error;
    this.emitState();
  }

  private validateOrigin(origin: string): string {
    const parsed = new URL(origin);
    if (!isAllowedRemoteOrigin(parsed)) {
      throw new Error("Remote relay origin must use HTTPS or loopback HTTP.");
    }
    return parsed.origin;
  }

  private buildHeaders(contentType: string): Record<string, string> {
    const headers: Record<string, string> = { "Content-Type": contentType };
    if (this.routeToken) {
      headers.Authorization = `Bearer ${this.routeToken}`;
    }
    if (this.session?.deviceId) {
      headers["X-CoByte-Device"] = this.session.deviceId;
    }
    return headers;
  }

  private postRaw(
    route: "exchange" | "events",
    body: BodyInit,
    contentType: string,
    signal: AbortSignal,
  ) {
    if (!this.endpointOrigin) {
      throw new Error("Relay endpoint is not configured.");
    }
    return this.fetchImpl(`${this.endpointOrigin}/v1/remote/${route}`, {
      method: "POST",
      body,
      headers: this.buildHeaders(contentType),
      signal,
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
    });
  }

  /** Step 1 of E2EE/PoP pairing: derive shared session keys, send hello, and return 6-digit SAS. */
  async beginPairing(
    invitation: ParsedRemoteInvitation,
    options?: { readonly extractable?: boolean; readonly label?: string },
  ): Promise<RelayPairingBeginResult> {
    if (this.lifecycle.signal.aborted) throw new Error("Connector is closed.");
    if (invitation.invite.expiresAt <= Date.now()) {
      throw new Error("Pairing link has expired. Generate a new link on the host.");
    }
    this.clearTimers();
    this.stopThreadStream();
    this.endpointOrigin = this.validateOrigin(invitation.endpointOrigin);
    this.routeToken = invitation.routeToken;
    this.environmentId = invitation.environmentId ?? null;
    if (options?.label?.trim()) {
      this.label = options.label.trim();
    } else if (invitation.hostLabel?.trim()) {
      this.label = invitation.hostLabel.trim();
    } else {
      this.label = new URL(this.endpointOrigin).host;
    }
    this.setPhase("pairing");

    try {
      const pair = await beginPair(invitation.invite, {
        extractable: options?.extractable === true,
      });
      this.session = pair.session;
      this.connectionId = pair.session.deviceId;
      this.sas = pair.sas;

      const signal = AbortSignal.any([
        this.lifecycle.signal,
        AbortSignal.timeout(this.requestTimeoutMs),
      ]);
      const response = await this.postRaw(
        "exchange",
        JSON.stringify(pair.hello),
        "application/octet-stream",
        signal,
      );
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          throw new RelayHttpError(
            response.status,
            "Host rejected pairing request. Check that remote access is enabled and the link has not been used.",
          );
        }
        if (response.status === 429) {
          throw new RelayHttpError(429, "Relay rate limit reached. Wait a moment before retrying.");
        }
        throw new RelayHttpError(response.status);
      }

      this.setPhase("awaiting-confirmation");
      return {
        connectionId: this.connectionId,
        deviceId: pair.session.deviceId,
        sas: pair.sas,
        endpointOrigin: this.endpointOrigin,
        routeToken: this.routeToken,
        expiresAt: invitation.invite.expiresAt,
        label: this.label,
        environmentId: this.environmentId,
        session: pair.session,
      };
    } catch (error) {
      this.session = undefined;
      this.sas = null;
      this.setPhase("error", errorMessage(error));
      throw error;
    }
  }

  /** Step 2 of pairing: confirm matching 6-digit SAS after the host confirms on its side. */
  async confirmPairing(sas?: string): Promise<RelayClientSnapshot> {
    if (!this.session) throw new Error("Start pairing before confirming.");
    const code = (sas ?? this.sas ?? "").trim();
    if (!/^\d{6}$/u.test(code)) throw new Error("A 6-digit verification code is required.");

    try {
      await this.call<{ ok: boolean }>("pair.confirm", { sas: code }, { allowUnpaired: true });
    } catch (error) {
      if (error instanceof RelayHttpError && error.status === 409) {
        const message = "Confirm the matching 6-digit code on the host PC first, then retry.";
        this.setPhase("awaiting-confirmation", message);
        throw new RelayHttpError(409, message);
      }
      if (error instanceof RelayHttpError && (error.status === 401 || error.status === 403)) {
        this.setPhase("revoked", "Pairing was rejected or expired on the host.");
      } else {
        this.setPhase("awaiting-confirmation", errorMessage(error));
      }
      throw error;
    }

    this.sas = null;
    this.reconnectAttempt = 0;
    this.lastSeen = Date.now();
    this.setPhase("connected");

    // Fetch host metadata and initial shell snapshot without failing confirmation if optional host.info is absent.
    await this.refreshHostInfo().catch(() => undefined);
    await this.syncShell({ force: true }).catch(() => undefined);
    this.scheduleHeartbeat();
    return this.getSnapshot();
  }

  /** Restore a previously paired session (e.g. from OS safeStorage) and optionally reconnect. */
  async restoreSession(input: RelayRestoreInput): Promise<RelayClientSnapshot> {
    if (this.lifecycle.signal.aborted) throw new Error("Connector is closed.");
    this.clearTimers();
    this.stopThreadStream();
    this.endpointOrigin = this.validateOrigin(input.endpointOrigin);
    this.routeToken = input.routeToken;
    this.session = input.session;
    this.connectionId = input.connectionId ?? input.session.deviceId;
    if (input.label?.trim()) this.label = input.label.trim();
    this.environmentId = input.environmentId ?? null;
    this.serverVersion = input.serverVersion ?? null;
    this.access = input.access ?? null;
    this.sas = null;
    this.reconnectAttempt = 0;

    if (input.autoConnect === false) {
      this.setPhase("disconnected");
      return this.getSnapshot();
    }

    return this.reconnect();
  }

  /** Establish or re-establish connectivity to the paired host and synchronize shell state. */
  async reconnect(): Promise<RelayClientSnapshot> {
    if (this.lifecycle.signal.aborted) throw new Error("Connector is closed.");
    if (!this.session || !this.endpointOrigin) {
      throw new Error("No paired relay session available.");
    }
    this.clearTimers();
    this.setPhase(this.reconnectAttempt > 0 ? "reconnecting" : "connecting");

    try {
      await this.heartbeat();
      this.reconnectAttempt = 0;
      this.lastSeen = Date.now();
      this.setPhase("connected");
      await this.refreshHostInfo().catch(() => undefined);
      await this.syncShell().catch(() => undefined);
      await this.flushOutbox().catch(() => undefined);
      this.scheduleHeartbeat();
      return this.getSnapshot();
    } catch (error) {
      this.handleTransportFailure(error, "hb");
      return this.getSnapshot();
    }
  }

  /** Pause background heartbeats and live streams while preserving the paired credentials. */
  disconnect(): void {
    this.clearTimers();
    this.stopThreadStream();
    this.reconnectAttempt = 0;
    if (this.phase !== "revoked") {
      this.setPhase("disconnected");
    }
  }

  /** Permanently shut down timers, streams, and in-flight requests for this connector. */
  destroy(): void {
    this.clearTimers();
    this.stopThreadStream();
    this.lifecycle.abort();
    this.session = undefined;
    this.routeToken = "";
    this.outbox.length = 0;
  }

  /** Execute an E2EE + PoP compact-binary RPC over `/v1/remote/exchange`. */
  async call<T>(
    op: string,
    params: unknown,
    options?: {
      readonly freshProof?: boolean;
      readonly allowUnpaired?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<T> {
    const session = this.session;
    if (!session) throw new Error("Pair with the remote host first.");
    const allowUnpaired = options?.allowUnpaired === true;
    if (!allowUnpaired && (this.phase === "revoked" || this.phase === "awaiting-confirmation")) {
      throw new Error("Remote relay session is not active.");
    }
    const freshProof = options?.freshProof !== false;
    const wire = await sealRequest(session, op, params);
    const body = encodeRemoteRequest(wire);
    const timeoutSignal = AbortSignal.timeout(this.requestTimeoutMs);
    const signal = options?.signal
      ? AbortSignal.any([this.lifecycle.signal, options.signal, timeoutSignal])
      : AbortSignal.any([this.lifecycle.signal, timeoutSignal]);

    const response = await this.postRaw("exchange", body, "application/octet-stream", signal);
    if (!response.ok) {
      // Retry once with a fresh nonce in case an interrupted transport retried an old request.
      if (response.status === 401 && !allowUnpaired && freshProof) {
        return this.call<T>(op, params, { ...options, freshProof: false });
      }
      if (!allowUnpaired && (response.status === 401 || (op === "hb" && response.status === 403))) {
        this.markRevoked(
          "Remote host revoked access or paused remote gateway. Pair this device again.",
        );
      }
      throw new RelayHttpError(response.status);
    }

    const bytes = new Uint8Array(await response.arrayBuffer());
    const reply = decodeRemoteReply(bytes);
    const decoded = (await openReply(session, wire, reply)) as T;
    this.lastSeen = Date.now();
    if (!allowUnpaired && this.phase !== "connected") {
      this.reconnectAttempt = 0;
      this.setPhase("connected");
    }
    return decoded;
  }

  async heartbeat(): Promise<RelayHeartbeatReply> {
    return this.call<RelayHeartbeatReply>("hb", {});
  }

  async refreshHostInfo(): Promise<RelayHostInfo> {
    const info = await this.call<RelayHostInfo>("host.info", {});
    if (info.environmentId) this.environmentId = info.environmentId;
    if (info.label && (!this.label || this.label === new URL(this.endpointOrigin).host)) {
      this.label = info.label;
    }
    if (info.serverVersion) this.serverVersion = info.serverVersion;
    if (info.access === "read" || info.access === "chat") this.access = info.access;
    this.emitState();
    return info;
  }

  async syncShell(options?: { readonly force?: boolean }): Promise<RelayShellSnapshot> {
    const useDelta = !options?.force && this.shell.seq > 0;
    const result = await this.call<RelayShellSnapshot>(
      "sync.shell",
      useDelta ? { afterSequence: this.shell.seq } : {},
    );
    if (result.unchanged) {
      return this.shell;
    }
    if (result.delta) {
      const threadsById = new Map(this.shell.threads.map((thread) => [thread.id, thread]));
      for (const thread of result.threads) threadsById.set(thread.id, thread);
      for (const removedId of result.removedThreadIds ?? []) threadsById.delete(removedId);
      this.shell = {
        seq: result.seq,
        projects: result.projects,
        threads: [...threadsById.values()],
      };
    } else {
      this.shell = {
        seq: result.seq,
        projects: result.projects,
        threads: result.threads,
      };
    }
    this.emit({ type: "shell", connectionId: this.connectionId, shell: this.shell });
    this.emitState();
    return this.shell;
  }

  async syncThread(
    threadId: string,
    options?: { readonly historyCursor?: string; readonly force?: boolean },
  ): Promise<RelayThreadSnapshot> {
    const existing = this.threads.get(threadId);
    const isHistory = Boolean(options?.historyCursor);
    const params = isHistory
      ? { threadId, historyCursor: options?.historyCursor }
      : {
          threadId,
          ...(!options?.force && existing && existing.seq > 0
            ? { afterSequence: existing.seq }
            : {}),
        };
    const data = await this.call<RelayThreadSnapshot>("sync.thread", params);
    if (data.unchanged && existing) {
      return existing;
    }

    const baseMessages = existing?.messages ?? [];
    const mergedMessages = isHistory
      ? [...data.messages, ...baseMessages]
      : data.delta
        ? [...baseMessages, ...data.messages]
        : data.messages;
    const deduplicated = [...new Map(mergedMessages.map((msg) => [msg.id, msg])).values()];

    const next: RelayThreadSnapshot = {
      seq: isHistory ? (existing?.seq ?? data.seq) : data.seq,
      running: isHistory
        ? (existing?.running ?? false)
        : (data.running ?? existing?.running ?? false),
      historyCursor: (data.delta ? existing?.historyCursor : data.historyCursor) ?? null,
      messages: deduplicated,
      cards: isHistory ? (existing?.cards ?? []) : (data.cards ?? existing?.cards ?? []),
    };
    this.threads.set(threadId, next);
    this.emit({
      type: "thread",
      connectionId: this.connectionId,
      threadId,
      thread: next,
    });
    return next;
  }

  async sendMessage(
    threadId: string,
    text: string,
    commandId: string = crypto.randomUUID(),
  ): Promise<RelayCommandReply> {
    const trimmed = text.trim();
    if (!trimmed) throw new Error("Message text cannot be empty.");
    const params = {
      threadId,
      commandId,
      text: trimmed,
      source: "web",
    };
    return this.dispatchWrite<RelayCommandReply>("message.send", commandId, params);
  }

  async createThread(
    projectId: string,
    options?: {
      readonly title?: string;
      readonly initialText?: string;
      readonly commandId?: string;
    },
  ): Promise<RelayThreadCreateReply> {
    const commandId = options?.commandId ?? crypto.randomUUID();
    const reply = await this.call<RelayThreadCreateReply>("thread.create", {
      projectId,
      commandId,
      ...(options?.title?.trim() ? { title: options.title.trim() } : {}),
    });
    if (options?.initialText?.trim()) {
      await this.sendMessage(reply.threadId, options.initialText.trim());
    }
    await this.syncShell().catch(() => undefined);
    return reply;
  }

  async respondApproval(
    threadId: string,
    requestId: string,
    decision: "allow" | "deny",
    commandId: string = crypto.randomUUID(),
  ): Promise<RelayCommandReply> {
    return this.dispatchWrite<RelayCommandReply>("approval.respond", commandId, {
      threadId,
      requestId,
      decision,
      commandId,
    });
  }

  async respondQuestion(
    threadId: string,
    requestId: string,
    answers: Record<string, string>,
    commandId: string = crypto.randomUUID(),
  ): Promise<RelayCommandReply> {
    return this.dispatchWrite<RelayCommandReply>("question.respond", commandId, {
      threadId,
      requestId,
      answers,
      commandId,
    });
  }

  async fetchMediaThumb(attachmentId: string): Promise<RelayMediaChunk> {
    return this.call<RelayMediaChunk>("media.thumb", { attachmentId, index: 0 });
  }

  async fetchMediaChunk(attachmentId: string, index: number): Promise<RelayMediaChunk> {
    return this.call<RelayMediaChunk>("media.chunk", { attachmentId, index });
  }

  /** Open an encrypted SSE event stream for an active thread on the remote host. */
  async openThreadStream(threadId: string, afterSequence?: number): Promise<void> {
    const session = this.session;
    if (!session) throw new Error("Pair with the remote host first.");
    if (this.streamingThreadId === threadId && this.streamController) {
      return;
    }
    this.stopThreadStream();
    const controller = new AbortController();
    this.streamController = controller;
    this.streamingThreadId = threadId;
    this.emitState();

    const seq = afterSequence ?? this.threads.get(threadId)?.seq ?? 0;
    const signal = AbortSignal.any([this.lifecycle.signal, controller.signal]);

    void (async () => {
      try {
        const wire = await sealRequest(session, "stream.thread", {
          threadId,
          afterSequence: seq,
        });
        const response = await this.postRaw(
          "events",
          JSON.stringify(wire),
          "application/octet-stream",
          signal,
        );
        if (!response.ok || !response.body) {
          if (response.status === 401 || response.status === 403) {
            this.markRevoked("Remote host closed the active stream.");
          }
          throw new RelayHttpError(response.status);
        }

        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = "";
        try {
          while (!signal.aborted) {
            const chunk = await reader.read();
            if (chunk.done) break;
            buffer += chunk.value;
            if (buffer.length > MAX_SSE_BUFFER_BYTES) {
              throw new Error("Remote SSE frame exceeded safety limit.");
            }
            let newlineIndex = buffer.indexOf("\n");
            while (newlineIndex !== -1) {
              const line = buffer.slice(0, newlineIndex).trimEnd();
              buffer = buffer.slice(newlineIndex + 1);
              if (line.startsWith("data:")) {
                const payload = line.slice(5).trim();
                if (payload) {
                  const event = (await openReply(
                    session,
                    wire,
                    JSON.parse(payload),
                  )) as RelayStreamEvent;
                  if (Number.isSafeInteger(event.seq)) {
                    this.lastSeen = Date.now();
                    this.emit({
                      type: "stream-event",
                      connectionId: this.connectionId,
                      threadId,
                      event,
                    });
                    await this.syncThread(threadId).catch(() => undefined);
                  }
                }
              }
              newlineIndex = buffer.indexOf("\n");
            }
          }
        } finally {
          await reader.cancel().catch(() => {});
        }
      } catch (error) {
        if (!signal.aborted && isTransientRelayError(error)) {
          this.handleTransportFailure(error, "stream.thread");
        }
      } finally {
        if (this.streamController === controller) {
          this.streamController = undefined;
          this.streamingThreadId = null;
          this.emitState();
          if (this.phase === "connected") {
            await this.syncThread(threadId).catch(() => undefined);
          }
        }
      }
    })();
  }

  stopThreadStream(): void {
    if (this.streamController) {
      this.streamController.abort();
      this.streamController = undefined;
    }
    if (this.streamingThreadId !== null) {
      this.streamingThreadId = null;
      this.emitState();
    }
  }

  private async dispatchWrite<T>(
    op: RelayWriteOp,
    commandId: string,
    params: Record<string, unknown>,
  ): Promise<T> {
    if (this.outbox.length >= MAX_OUTBOX_ITEMS) {
      throw new Error("Pending outbox queue is full. Reconnect before sending more messages.");
    }
    const existingIndex = this.outbox.findIndex((item) => item.commandId === commandId);
    if (existingIndex === -1) {
      this.outbox.push({ commandId, op, params, createdAt: Date.now() });
      this.emitState();
    }

    try {
      const reply = await this.call<T>(op, params);
      this.removeOutboxItem(commandId);
      if (typeof params.threadId === "string") {
        await this.syncThread(params.threadId).catch(() => undefined);
      }
      return reply;
    } catch (error) {
      if (isTransientRelayError(error)) {
        this.handleTransportFailure(error, op);
      } else {
        this.removeOutboxItem(commandId);
      }
      throw error;
    }
  }

  private removeOutboxItem(commandId: string): void {
    const index = this.outbox.findIndex((item) => item.commandId === commandId);
    if (index !== -1) {
      this.outbox.splice(index, 1);
      this.emitState();
    }
  }

  private async flushOutbox(): Promise<void> {
    if (this.flushingOutbox || this.phase !== "connected") return;
    this.flushingOutbox = true;
    try {
      const pending = this.outbox.slice();
      for (const item of pending) {
        if (item.stopped || this.phase !== "connected" || this.lifecycle.signal.aborted) break;
        try {
          await this.call(item.op, item.params);
          this.removeOutboxItem(item.commandId);
        } catch (error) {
          if (isTransientRelayError(error)) {
            this.handleTransportFailure(error, item.op);
            return;
          }
          item.stopped = true;
          item.lastError = errorMessage(error);
          this.emitState();
        }
      }
    } finally {
      this.flushingOutbox = false;
    }
  }

  private clearTimers(): void {
    if (this.heartbeatTimer !== undefined) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private scheduleHeartbeat(): void {
    if (this.lifecycle.signal.aborted || this.phase !== "connected") return;
    if (this.heartbeatTimer !== undefined) clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = setTimeout(() => {
      void this.runHeartbeatCycle();
    }, this.heartbeatIntervalMs);
  }

  private async runHeartbeatCycle(): Promise<void> {
    if (this.heartbeatInFlight || this.lifecycle.signal.aborted || this.phase !== "connected") {
      return;
    }
    this.heartbeatInFlight = true;
    try {
      await this.flushOutbox();
      const beat = await this.heartbeat();
      if (beat.seq !== this.shell.seq) {
        await this.syncShell();
        if (this.streamingThreadId) {
          await this.syncThread(this.streamingThreadId).catch(() => undefined);
        }
      }
      this.scheduleHeartbeat();
    } catch (error) {
      this.handleTransportFailure(error, "hb");
    } finally {
      this.heartbeatInFlight = false;
    }
  }

  private markRevoked(reason: string): void {
    this.clearTimers();
    this.stopThreadStream();
    this.setPhase("revoked", reason);
  }

  private handleTransportFailure(error: unknown, op: string): void {
    if (
      this.lifecycle.signal.aborted ||
      this.phase === "revoked" ||
      this.phase === "disconnected"
    ) {
      return;
    }
    if (
      error instanceof RelayHttpError &&
      (error.status === 401 || (op === "hb" && error.status === 403))
    ) {
      this.markRevoked("Remote host access is unavailable. Pair this device again.");
      return;
    }
    this.clearTimers();
    this.stopThreadStream();
    this.reconnectAttempt += 1;
    const exponent = Math.min(this.reconnectAttempt - 1, 6);
    const delay = Math.min(this.maxReconnectDelayMs, INITIAL_RECONNECT_DELAY_MS * 2 ** exponent);
    this.setPhase("reconnecting", errorMessage(error));
    this.reconnectTimer = setTimeout(() => {
      void this.reconnect();
    }, delay);
  }
}
