// @effect-diagnostics globalDate:off globalFetch:off globalTimers:off cryptoRandomUUID:off extendsNativeError:off -- Zero-dependency E2EE/PoP relay client connector shared by Node/Electron and web surfaces.
import {
  base64url,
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
  | "question.respond"
  | "thread.coordinator.set"
  | "host.approval.respond";

export interface RelayOutboxItem {
  readonly commandId: string;
  readonly op: RelayWriteOp;
  readonly params: Record<string, unknown>;
  readonly createdAt: number;
  stopped?: boolean;
  lastError?: string;
}

export type RelayTransportMode = "relay" | "lan-direct";

export interface RelayLanCandidateEndpoint {
  readonly hostId: string;
  readonly family: "ipv4" | "ipv6";
  readonly address: string;
  readonly port: number;
  readonly scheme: "https" | "http";
  readonly fingerprint: string;
  readonly nonce: string;
  readonly expiresAt: number;
}

export interface RelayLanCandidateOffer {
  readonly enabled: boolean;
  readonly hostId: string;
  readonly windowSeconds: number;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly nonce: string;
  readonly fingerprint: string;
  readonly candidates: ReadonlyArray<RelayLanCandidateEndpoint>;
}

export interface RelayClientSnapshot {
  readonly connectionId: string;
  readonly deviceId: string;
  readonly endpointOrigin: string;
  readonly activeOrigin: string;
  readonly transportMode: RelayTransportMode;
  readonly lanDirectEnabled: boolean;
  readonly lanDirectFallbackReason: string | null;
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
  readonly pendingHostApprovalCount: number;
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
  readonly lanProbeTimeoutMs?: number;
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
const DEFAULT_LAN_PROBE_TIMEOUT_MS = 3_000;
const LAN_DIRECT_FALLBACK_TIMEOUT_MS = 5_000;
const LAN_DIRECT_MAX_PROBE_ATTEMPTS = 3;
const DEFAULT_MAX_RECONNECT_DELAY_MS = 30_000;
const INITIAL_RECONNECT_DELAY_MS = 1_000;
const MAX_OUTBOX_ITEMS = 100;
const MAX_SSE_BUFFER_BYTES = 1024 * 1024;
const textEncoder = new TextEncoder();

async function expectedHostFingerprint(signingKeySpki: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(signingKeySpki));
  return `sha256:${base64url(digest)}`;
}

function isPrivateLanCandidateHost(address: string): boolean {
  const host = address
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, "");
  if (!host) return false;
  if (host === "localhost" || host === "::1") return true;
  if (/^\d+\.\d+\.\d+\.\d+$/u.test(host)) {
    const parts = host.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return false;
    }
    const [a = -1, b = -1] = parts;
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  return host.startsWith("fc") || host.startsWith("fd");
}

function formatLanCandidateOrigin(candidate: RelayLanCandidateEndpoint): string | null {
  if (!isPrivateLanCandidateHost(candidate.address)) return null;
  const port = Math.trunc(candidate.port);
  if (port < 1 || port > 65535) return null;
  const scheme = candidate.scheme === "https" ? "https" : "http";
  const host =
    candidate.family === "ipv6" && !candidate.address.startsWith("[")
      ? `[${candidate.address}]`
      : candidate.address;
  try {
    return new URL(`${scheme}://${host}:${port}`).origin;
  } catch {
    return null;
  }
}

function isTransientRelayError(error: unknown, manuallyAborted = false): boolean {
  if (manuallyAborted) return false;
  if (error instanceof RelayHttpError) {
    return (
      error.status === 401 || error.status === 408 || error.status === 429 || error.status >= 500
    );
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
  private readonly lanProbeTimeoutMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly onEvent: ((event: RelayClientEvent) => void) | undefined;
  private readonly lifecycle = new AbortController();

  private connectionId: string;
  private endpointOrigin = "";
  private directOrigin: string | null = null;
  private lanDirectEnabled = false;
  private lanDirectFallbackReason: string | null = null;
  private lanProbeAbort: AbortController | undefined;
  private cachedLanOffer: RelayLanCandidateOffer | null = null;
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
  private connectionAbort = new AbortController();
  private sessionGeneration = 0;
  private streamController: AbortController | undefined;
  private streamingThreadId: string | null = null;
  private desiredThreadId: string | null = null;
  private heartbeatInFlight = false;
  private flushingOutbox = false;

  constructor(options: RelayClientConnectorOptions = {}) {
    this.connectionId = options.connectionId ?? crypto.randomUUID();
    this.label = options.label?.trim() || "Remote CoByte Host";
    this.heartbeatIntervalMs = Math.max(3_000, options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_MS);
    this.requestTimeoutMs = Math.max(2_000, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    this.lanProbeTimeoutMs = Math.min(
      DEFAULT_LAN_PROBE_TIMEOUT_MS,
      Math.max(200, options.lanProbeTimeoutMs ?? DEFAULT_LAN_PROBE_TIMEOUT_MS),
    );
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
      activeOrigin: this.directOrigin ?? this.endpointOrigin,
      transportMode: this.directOrigin ? "lan-direct" : "relay",
      lanDirectEnabled: this.lanDirectEnabled,
      lanDirectFallbackReason: this.lanDirectFallbackReason,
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
      pendingHostApprovalCount: (this.shell.hostApprovals ?? []).filter(
        (item) => item.status === "pending",
      ).length,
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

  private buildHeaders(contentType: string, includeRouteToken: boolean): Record<string, string> {
    const headers: Record<string, string> = { "Content-Type": contentType };
    if (includeRouteToken && this.routeToken) {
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
    originOverride?: string,
  ) {
    const targetOrigin = originOverride ?? this.directOrigin ?? this.endpointOrigin;
    if (!targetOrigin) {
      throw new Error("Relay endpoint is not configured.");
    }
    const isRelayTarget = targetOrigin === this.endpointOrigin;
    return this.fetchImpl(`${targetOrigin}/v1/remote/${route}`, {
      method: "POST",
      body,
      headers: this.buildHeaders(contentType, isRelayTarget),
      signal,
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
    });
  }

  private clearLanDirectState(reason: string | null = null): boolean {
    this.lanProbeAbort?.abort();
    this.lanProbeAbort = undefined;
    this.cachedLanOffer = null;
    const hadDirect = this.directOrigin !== null;
    this.directOrigin = null;
    this.lanDirectFallbackReason = reason;
    return hadDirect;
  }

  private fallbackToRelay(reason: string): void {
    const wasDirect = this.clearLanDirectState(reason);
    if (wasDirect) {
      this.emitState();
    }
  }

  private resetConnectionGeneration(): number {
    this.sessionGeneration += 1;
    this.connectionAbort.abort();
    this.connectionAbort = new AbortController();
    return this.sessionGeneration;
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
    this.resetConnectionGeneration();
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
      this.sas = pair.sas;

      const signal = AbortSignal.any([
        this.lifecycle.signal,
        this.connectionAbort.signal,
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
      if (error instanceof RelayHttpError && error.status === 403) {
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
    this.resetConnectionGeneration();
    this.clearTimers();
    this.stopThreadStream();
    this.endpointOrigin = this.validateOrigin(input.endpointOrigin);
    this.routeToken = input.routeToken;
    this.session = input.session;
    if (input.connectionId) {
      this.connectionId = input.connectionId;
    }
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
    const generation = this.resetConnectionGeneration();
    this.clearTimers();
    this.teardownActiveStream();
    this.setPhase(this.reconnectAttempt > 0 ? "reconnecting" : "connecting");

    try {
      await this.heartbeat();
      if (generation !== this.sessionGeneration || this.lifecycle.signal.aborted) {
        return this.getSnapshot();
      }
      this.reconnectAttempt = 0;
      this.lastSeen = Date.now();
      this.setPhase("connected");
      await this.refreshHostInfo().catch(() => undefined);
      if (generation !== this.sessionGeneration || this.lifecycle.signal.aborted) {
        return this.getSnapshot();
      }
      await this.syncShell().catch(() => undefined);
      if (generation !== this.sessionGeneration || this.lifecycle.signal.aborted) {
        return this.getSnapshot();
      }
      await this.flushOutbox().catch(() => undefined);
      if (generation !== this.sessionGeneration || this.lifecycle.signal.aborted) {
        return this.getSnapshot();
      }
      if (this.desiredThreadId) {
        void this.openThreadStream(this.desiredThreadId).catch(() => undefined);
      }
      this.scheduleHeartbeat();
      return this.getSnapshot();
    } catch (error) {
      if (generation === this.sessionGeneration) {
        this.handleTransportFailure(error, "hb", generation);
      }
      return this.getSnapshot();
    }
  }

  /** Pause background heartbeats and live streams while preserving the paired credentials. */
  disconnect(): void {
    this.resetConnectionGeneration();
    this.clearTimers();
    this.stopThreadStream();
    this.clearLanDirectState(null);
    this.reconnectAttempt = 0;
    if (this.phase !== "revoked") {
      this.setPhase("disconnected");
    }
  }

  /** Permanently shut down timers, streams, and in-flight requests for this connector. */
  destroy(): void {
    this.resetConnectionGeneration();
    this.clearTimers();
    this.stopThreadStream();
    this.lanDirectEnabled = false;
    this.clearLanDirectState(null);
    this.lifecycle.abort();
    this.session = undefined;
    this.routeToken = "";
    this.outbox.length = 0;
  }

  /**
   * Toggle LAN direct mode. Disabling immediately tears down direct state and falls back to Relay.
   * Enabling exchanges bounded 60s LAN candidates over Relay and probes up to 3 attempts with full E2EE+PoP.
   */
  async configureLanDirect(enabled: boolean): Promise<RelayClientSnapshot> {
    if (this.lifecycle.signal.aborted) throw new Error("Connector is closed.");
    if (!enabled) {
      this.lanDirectEnabled = false;
      const wasDirect = this.clearLanDirectState(null);
      const resumeThread = this.desiredThreadId;
      if (wasDirect && resumeThread && this.phase === "connected") {
        this.teardownActiveStream();
        void this.openThreadStream(resumeThread).catch(() => undefined);
      }
      this.emitState();
      return this.getSnapshot();
    }

    const session = this.session;
    if (!session || !this.endpointOrigin) {
      throw new Error("Pair with the remote host first.");
    }
    this.lanDirectEnabled = true;
    this.lanDirectFallbackReason = null;
    this.lanProbeAbort?.abort();
    const probeController = new AbortController();
    this.lanProbeAbort = probeController;
    this.emitState();

    const fallback = (reason: string) => {
      if (this.lanProbeAbort === probeController) {
        this.lanProbeAbort = undefined;
      }
      this.cachedLanOffer = null;
      this.directOrigin = null;
      this.lanDirectFallbackReason = reason;
      this.emitState();
      return this.getSnapshot();
    };

    try {
      const offer = await this.call<RelayLanCandidateOffer>(
        "lan.candidates",
        {},
        { originOverride: this.endpointOrigin, signal: probeController.signal },
      );
      if (probeController.signal.aborted || !this.lanDirectEnabled) {
        return this.getSnapshot();
      }
      const expectedFp = await expectedHostFingerprint(session.signingKey);
      if (
        !offer.enabled ||
        offer.expiresAt <= Date.now() ||
        offer.fingerprint !== expectedFp ||
        offer.candidates.length === 0
      ) {
        return fallback("Direct LAN unavailable; switched to relay.");
      }

      this.cachedLanOffer = offer;
      let attempts = 0;
      for (const candidate of offer.candidates) {
        if (attempts >= LAN_DIRECT_MAX_PROBE_ATTEMPTS) break;
        if (probeController.signal.aborted || !this.lanDirectEnabled) {
          return this.getSnapshot();
        }
        if (candidate.expiresAt <= Date.now() || candidate.fingerprint !== expectedFp) {
          continue;
        }
        const candidateOrigin = formatLanCandidateOrigin(candidate);
        if (!candidateOrigin) continue;
        attempts += 1;
        try {
          const probe = await this.call<{
            readonly ok: boolean;
            readonly fingerprint: string;
            readonly nonce: string;
          }>(
            "lan.probe",
            { nonce: candidate.nonce, fingerprint: expectedFp },
            {
              originOverride: candidateOrigin,
              timeoutOverrideMs: this.lanProbeTimeoutMs,
              signal: probeController.signal,
            },
          );
          if (
            probe.ok &&
            probe.fingerprint === expectedFp &&
            probe.nonce === candidate.nonce &&
            !probeController.signal.aborted &&
            this.lanDirectEnabled
          ) {
            this.directOrigin = candidateOrigin;
            this.lanDirectFallbackReason = null;
            if (this.lanProbeAbort === probeController) {
              this.lanProbeAbort = undefined;
            }
            this.emitState();
            return this.getSnapshot();
          }
        } catch {
          // Bounded retry (<= 3 total attempts) before automatic relay fallback.
        }
      }
      return fallback("Direct LAN unavailable; switched to relay.");
    } catch {
      if (probeController.signal.aborted || !this.lanDirectEnabled) {
        return this.getSnapshot();
      }
      return fallback("Direct LAN unavailable; switched to relay.");
    }
  }

  /** Execute an E2EE + PoP compact-binary RPC over `/v1/remote/exchange` with automatic LAN-to-Relay failover. */
  async call<T>(
    op: string,
    params: unknown,
    options?: {
      readonly freshProof?: boolean;
      readonly allowUnpaired?: boolean;
      readonly signal?: AbortSignal;
      readonly originOverride?: string;
      readonly timeoutOverrideMs?: number;
    },
  ): Promise<T> {
    const session = this.session;
    if (!session) throw new Error("Pair with the remote host first.");
    const allowUnpaired = options?.allowUnpaired === true;
    if (!allowUnpaired && (this.phase === "revoked" || this.phase === "awaiting-confirmation")) {
      throw new Error("Remote relay session is not active.");
    }
    const generation = this.sessionGeneration;
    const freshProof = options?.freshProof !== false;
    const usingDirectPath =
      options?.originOverride === undefined &&
      this.directOrigin !== null &&
      this.directOrigin !== this.endpointOrigin;
    const targetOrigin = options?.originOverride ?? this.directOrigin ?? this.endpointOrigin;
    const effectiveTimeoutMs =
      options?.timeoutOverrideMs ??
      (usingDirectPath
        ? Math.min(this.requestTimeoutMs, LAN_DIRECT_FALLBACK_TIMEOUT_MS)
        : this.requestTimeoutMs);
    const wire = await sealRequest(session, op, params);
    const body = encodeRemoteRequest(wire);
    const timeoutSignal = AbortSignal.timeout(effectiveTimeoutMs);
    const signals = [this.lifecycle.signal, this.connectionAbort.signal, timeoutSignal];
    if (options?.signal) signals.push(options.signal);
    const signal = AbortSignal.any(signals);

    let response: Response;
    try {
      response = await this.postRaw(
        "exchange",
        body,
        "application/octet-stream",
        signal,
        targetOrigin,
      );
    } catch (error) {
      if (
        usingDirectPath &&
        generation === this.sessionGeneration &&
        !this.lifecycle.signal.aborted &&
        !options?.signal?.aborted
      ) {
        this.fallbackToRelay("Direct LAN unavailable; switched to relay.");
        return this.call<T>(op, params, { ...options, originOverride: this.endpointOrigin });
      }
      throw error;
    }
    if (generation !== this.sessionGeneration || this.lifecycle.signal.aborted) {
      const staleError = new Error("Connection state changed before reply arrived.");
      staleError.name = "AbortError";
      throw staleError;
    }
    if (!response.ok) {
      if (
        usingDirectPath &&
        (response.status === 404 || response.status === 408 || response.status >= 500)
      ) {
        this.fallbackToRelay("Direct LAN unavailable; switched to relay.");
        return this.call<T>(op, params, { ...options, originOverride: this.endpointOrigin });
      }
      // Retry once with a fresh nonce in case an interrupted transport retried an old request.
      if (response.status === 401 && !allowUnpaired && freshProof) {
        return this.call<T>(op, params, { ...options, freshProof: false });
      }
      // Reserve terminal revocation for explicit authenticated host 403 rejection (CF relay returns 401 while host is offline/draining).
      if (!allowUnpaired && op === "hb" && response.status === 403) {
        this.markRevoked(
          "Remote host revoked access or paused remote gateway. Pair this device again.",
        );
      }
      throw new RelayHttpError(response.status);
    }

    const bytes = new Uint8Array(await response.arrayBuffer());
    const reply = decodeRemoteReply(bytes);
    const decoded = (await openReply(session, wire, reply)) as T;
    if (generation !== this.sessionGeneration || this.lifecycle.signal.aborted) {
      const staleError = new Error("Connection state changed before reply was processed.");
      staleError.name = "AbortError";
      throw staleError;
    }
    this.lastSeen = Date.now();
    if (!allowUnpaired && this.phase !== "connected" && this.phase !== "disconnected") {
      this.reconnectAttempt = 0;
      this.setPhase("connected");
    }
    return decoded;
  }

  async registerApnsToken(input: {
    readonly apnsToken: string;
    readonly apnsEnv: "production" | "sandbox";
    readonly bundleId: string;
  }): Promise<{ readonly ok: boolean; readonly status: string; readonly apnsEnv: string }> {
    return this.call("push.register", {
      deviceId: this.session?.deviceId,
      apnsToken: input.apnsToken,
      apnsEnv: input.apnsEnv,
      bundleId: input.bundleId,
    });
  }

  async revokeApnsToken(): Promise<{ readonly ok: boolean; readonly status: string }> {
    return this.call("push.revoke", {});
  }

  async consumePushAction(input: {
    readonly eventId: string;
    readonly actionToken: string;
    readonly decision?: string | undefined;
    readonly text?: string | undefined;
  }): Promise<unknown> {
    return this.call("push.action.consume", {
      eventId: input.eventId,
      actionToken: input.actionToken,
      ...(input.decision !== undefined ? { decision: input.decision } : {}),
      ...(input.text !== undefined ? { text: input.text } : {}),
    });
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
        ...(result.hostDefaults !== undefined
          ? { hostDefaults: result.hostDefaults }
          : this.shell.hostDefaults !== undefined
            ? { hostDefaults: this.shell.hostDefaults }
            : {}),
        ...(result.hostApprovals !== undefined
          ? { hostApprovals: result.hostApprovals }
          : this.shell.hostApprovals !== undefined
            ? { hostApprovals: this.shell.hostApprovals }
            : {}),
        ...(result.approvalVersion !== undefined
          ? { approvalVersion: result.approvalVersion }
          : this.shell.approvalVersion !== undefined
            ? { approvalVersion: this.shell.approvalVersion }
            : {}),
      };
    } else {
      this.shell = {
        seq: result.seq,
        projects: result.projects,
        threads: result.threads,
        ...(result.hostDefaults !== undefined ? { hostDefaults: result.hostDefaults } : {}),
        ...(result.hostApprovals !== undefined ? { hostApprovals: result.hostApprovals } : {}),
        ...(result.approvalVersion !== undefined
          ? { approvalVersion: result.approvalVersion }
          : {}),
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
      ...(data.model !== undefined
        ? { model: data.model }
        : existing?.model !== undefined
          ? { model: existing.model }
          : {}),
      ...(data.coordinator !== undefined
        ? { coordinator: data.coordinator }
        : existing?.coordinator !== undefined
          ? { coordinator: existing.coordinator }
          : {}),
      ...(data.runtimeMode !== undefined
        ? { runtimeMode: data.runtimeMode }
        : existing?.runtimeMode !== undefined
          ? { runtimeMode: existing.runtimeMode }
          : {}),
      ...(data.interactionMode !== undefined
        ? { interactionMode: data.interactionMode }
        : existing?.interactionMode !== undefined
          ? { interactionMode: existing.interactionMode }
          : {}),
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
    const fallbackSeq = this.threads.get(threadId)?.seq ?? this.shell.seq;
    return this.dispatchWrite<RelayCommandReply>("message.send", commandId, params, {
      seq: fallbackSeq,
      queued: true,
      commandId,
    });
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
    const params: Record<string, unknown> = {
      projectId,
      commandId,
      source: "web",
      ...(options?.title?.trim() ? { title: options.title.trim() } : {}),
    };
    const reply = await this.dispatchWrite<RelayThreadCreateReply>(
      "thread.create",
      commandId,
      params,
      {
        threadId: `remote-${commandId}`,
        seq: this.shell.seq,
        queued: true,
        commandId,
      },
    );
    if (options?.initialText?.trim()) {
      await this.sendMessage(reply.threadId, options.initialText.trim());
    }
    if (!reply.queued) {
      await this.syncShell().catch(() => undefined);
    }
    return reply;
  }

  async respondApproval(
    threadId: string,
    requestId: string,
    decision: "allow" | "deny",
    commandId: string = crypto.randomUUID(),
  ): Promise<RelayCommandReply> {
    const fallbackSeq = this.threads.get(threadId)?.seq ?? this.shell.seq;
    return this.dispatchWrite<RelayCommandReply>(
      "approval.respond",
      commandId,
      {
        threadId,
        requestId,
        decision,
        commandId,
      },
      { seq: fallbackSeq, queued: true, commandId },
    );
  }

  async respondQuestion(
    threadId: string,
    requestId: string,
    answers: Record<string, string>,
    commandId: string = crypto.randomUUID(),
  ): Promise<RelayCommandReply> {
    const fallbackSeq = this.threads.get(threadId)?.seq ?? this.shell.seq;
    return this.dispatchWrite<RelayCommandReply>(
      "question.respond",
      commandId,
      {
        threadId,
        requestId,
        answers,
        commandId,
      },
      { seq: fallbackSeq, queued: true, commandId },
    );
  }

  async setCoordinator(
    threadId: string,
    enabled: boolean,
    commandId: string = crypto.randomUUID(),
  ): Promise<RelayCommandReply> {
    const fallbackSeq = this.threads.get(threadId)?.seq ?? this.shell.seq;
    const reply = await this.dispatchWrite<RelayCommandReply>(
      "thread.coordinator.set",
      commandId,
      {
        threadId,
        enabled,
        commandId,
      },
      { seq: fallbackSeq, queued: true, commandId },
    );
    if (!reply.queued) {
      await this.syncShell({ force: true }).catch(() => undefined);
    }
    return reply;
  }

  async respondHostApproval(
    requestId: string,
    decision: "approve" | "reject",
    options?: { readonly note?: string; readonly commandId?: string },
  ): Promise<RelayCommandReply> {
    const commandId = options?.commandId ?? crypto.randomUUID();
    const reply = await this.dispatchWrite<RelayCommandReply>(
      "host.approval.respond",
      commandId,
      {
        requestId,
        decision,
        ...(options?.note?.trim() ? { note: options.note.trim() } : {}),
        commandId,
      },
      { seq: this.shell.seq, queued: true, commandId },
    );
    if (!reply.queued) {
      await this.syncShell({ force: true }).catch(() => undefined);
    }
    return reply;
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
    this.desiredThreadId = threadId;
    if (this.streamingThreadId === threadId && this.streamController) {
      return;
    }
    this.teardownActiveStream();
    const generation = this.sessionGeneration;
    const controller = new AbortController();
    this.streamController = controller;
    this.streamingThreadId = threadId;
    this.emitState();

    const seq = afterSequence ?? this.threads.get(threadId)?.seq ?? 0;
    const signal = AbortSignal.any([
      this.lifecycle.signal,
      this.connectionAbort.signal,
      controller.signal,
    ]);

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
          if (response.status === 403 && generation === this.sessionGeneration) {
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
        if (!signal.aborted && generation === this.sessionGeneration) {
          if (this.directOrigin !== null && this.directOrigin !== this.endpointOrigin) {
            this.fallbackToRelay("Direct LAN unavailable; switched to relay.");
          } else if (isTransientRelayError(error)) {
            this.handleTransportFailure(error, "stream.thread", generation);
          }
        }
      } finally {
        if (this.streamController === controller) {
          this.streamController = undefined;
          this.streamingThreadId = null;
          this.emitState();
          if (generation === this.sessionGeneration && this.phase === "connected") {
            const synced = await this.syncThread(threadId).catch(() => null);
            if (
              generation === this.sessionGeneration &&
              this.phase === "connected" &&
              this.desiredThreadId === threadId &&
              synced?.running
            ) {
              void this.openThreadStream(threadId, synced.seq).catch(() => undefined);
            }
          }
        }
      }
    })();
  }

  private teardownActiveStream(): void {
    if (this.streamController) {
      this.streamController.abort();
      this.streamController = undefined;
    }
    if (this.streamingThreadId !== null) {
      this.streamingThreadId = null;
      this.emitState();
    }
  }

  stopThreadStream(): void {
    this.desiredThreadId = null;
    this.teardownActiveStream();
  }

  private async dispatchWrite<T extends { seq: number; queued?: boolean; commandId?: string }>(
    op: RelayWriteOp,
    commandId: string,
    params: Record<string, unknown>,
    queuedFallback: T,
  ): Promise<T> {
    const existingIndex = this.outbox.findIndex((item) => item.commandId === commandId);
    if (existingIndex === -1) {
      if (this.outbox.length >= MAX_OUTBOX_ITEMS) {
        throw new Error("Pending outbox queue is full. Reconnect before sending more messages.");
      }
      this.outbox.push({ commandId, op, params, createdAt: Date.now() });
      this.emitState();
    }

    const generation = this.sessionGeneration;
    try {
      const reply = await this.call<T>(op, params);
      this.removeOutboxItem(commandId);
      if (typeof params.threadId === "string") {
        await this.syncThread(params.threadId).catch(() => undefined);
      }
      return { ...reply, queued: false, commandId };
    } catch (error) {
      const manuallyAborted =
        generation !== this.sessionGeneration || this.lifecycle.signal.aborted;
      if (isTransientRelayError(error, manuallyAborted)) {
        this.handleTransportFailure(error, op, generation);
        return queuedFallback;
      }
      this.removeOutboxItem(commandId);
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
    const generation = this.sessionGeneration;
    try {
      const pending = this.outbox.slice();
      for (const item of pending) {
        if (
          generation !== this.sessionGeneration ||
          this.phase !== "connected" ||
          this.lifecycle.signal.aborted
        ) {
          break;
        }
        if (item.stopped) continue;
        try {
          await this.call(item.op, item.params);
          this.removeOutboxItem(item.commandId);
        } catch (error) {
          const manuallyAborted =
            generation !== this.sessionGeneration || this.lifecycle.signal.aborted;
          if (isTransientRelayError(error, manuallyAborted)) {
            this.handleTransportFailure(error, item.op, generation);
            return;
          }
          // Isolate permanent non-transient failures so subsequent queued writes are not blocked forever.
          this.removeOutboxItem(item.commandId);
          this.lastError = errorMessage(error);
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
    const generation = this.sessionGeneration;
    this.heartbeatInFlight = true;
    try {
      await this.flushOutbox();
      if (generation !== this.sessionGeneration || this.phase !== "connected") return;
      const beat = await this.heartbeat();
      if (generation !== this.sessionGeneration || this.phase !== "connected") return;
      const approvalChanged = (beat.av ?? 0) !== (this.shell.approvalVersion ?? 0);
      if (beat.seq !== this.shell.seq || approvalChanged) {
        await this.syncShell({ force: approvalChanged });
        const activeThread = this.streamingThreadId ?? this.desiredThreadId;
        if (activeThread && generation === this.sessionGeneration) {
          await this.syncThread(activeThread).catch(() => undefined);
        }
      }
      if (generation === this.sessionGeneration && this.phase === "connected") {
        this.scheduleHeartbeat();
      }
    } catch (error) {
      if (generation === this.sessionGeneration) {
        this.handleTransportFailure(error, "hb", generation);
      }
    } finally {
      this.heartbeatInFlight = false;
    }
  }

  private markRevoked(reason: string): void {
    this.clearTimers();
    this.stopThreadStream();
    this.setPhase("revoked", reason);
  }

  private handleTransportFailure(error: unknown, op: string, generation?: number): void {
    if (
      this.lifecycle.signal.aborted ||
      (generation !== undefined && generation !== this.sessionGeneration) ||
      this.phase === "revoked" ||
      this.phase === "disconnected"
    ) {
      return;
    }
    // Only authenticated host 403 rejection on heartbeat/stream marks revocation; 401 may indicate a temporarily offline/draining host on a blind relay.
    if (error instanceof RelayHttpError && op === "hb" && error.status === 403) {
      this.markRevoked("Remote host access was revoked or paused. Pair this device again.");
      return;
    }
    this.clearTimers();
    this.teardownActiveStream();
    this.reconnectAttempt += 1;
    const exponent = Math.min(this.reconnectAttempt - 1, 6);
    const delay = Math.min(this.maxReconnectDelayMs, INITIAL_RECONNECT_DELAY_MS * 2 ** exponent);
    const detail =
      error instanceof RelayHttpError && error.status === 401
        ? "Host is currently unreachable or rejected authorization; retrying…"
        : errorMessage(error);
    this.setPhase("reconnecting", detail);
    this.reconnectTimer = setTimeout(() => {
      void this.reconnect();
    }, delay);
  }
}
