// @effect-diagnostics globalDate:off extendsNativeError:off -- Standalone WebCrypto gateway uses wall-clock verification and carries HTTP status at its boundary.
import { validatePushSubscription, type WebPushSubscriptionPayload } from "@cobyte/surface-bridge";
import {
  base64url,
  exchangeKeys,
  exportHostRemoteSession,
  importHostRemoteSession,
  moduleSigningKeys,
  openRequest,
  publicKey,
  receiveBootstrapPair,
  receivePair,
  sealReply,
  type RemoteCryptoKey,
  type PairHello,
  type RemoteInvite,
  type RemoteRequest,
  type RemoteSession,
  type SerializedHostRemoteSession,
} from "@cobyte/surface-bridge/remote";
import { readRemoteMedia, type MediaSource, type ThumbnailCache } from "./media.ts";
import { listRemoteUiModules, loadSignedRemoteUiModule } from "./modules.ts";
import { connectRelay, type RelayOptions, type RelayTunnelState } from "./relay.ts";
import {
  ApnsDirectClient,
  OneTimeActionTokenStore,
  validateApnsBundleId,
  validateApnsDeviceToken,
  type ApnsDeliveryResult,
  type ApnsDeviceRegistration,
  type ApnsEnvironment,
  type ApnsPushEventInput,
  type ApnsTokenStatus,
  type IssuedActionTokenRecord,
} from "./apns.ts";
import {
  buildLanCandidateOffer,
  deriveHostKeyFingerprint,
  verifyLanProbe,
  type LanCandidateExchangePayload,
  type LanDirectRawEndpoint,
} from "./lan.ts";

export type { RelayTunnelState } from "./relay.ts";
export {
  ApnsDirectClient,
  OneTimeActionTokenStore,
  apnsOriginForEnvironment,
  buildApnsWirePayload,
  defaultApnsHttp2Transport,
  openPushDetail,
  sealPushDetail,
  signApnsProviderJwt,
  validateApnsBundleId,
  validateApnsDeviceToken,
  validateApnsPrivateKeyPem,
  validateApnsProviderConfig,
  validateApnsTeamOrKeyId,
  type ApnsDeliveryResult,
  type ApnsDeviceRegistration,
  type ApnsDirectClientOptions,
  type ApnsEnvironment,
  type ApnsHttp2Request,
  type ApnsHttp2Response,
  type ApnsHttp2Transport,
  type ApnsProviderConfig,
  type ApnsPushDetail,
  type ApnsPushEventInput,
  type ApnsPushEventType,
  type ApnsTokenStatus,
  type ApnsWirePayload,
  type IssuedActionTokenRecord,
} from "./apns.ts";
export {
  LAN_CANDIDATE_WINDOW_MS,
  LAN_CANDIDATE_WINDOW_SECONDS,
  LAN_DIRECT_FALLBACK_BUDGET_MS,
  LAN_DIRECT_MAX_RETRIES,
  buildLanCandidateOffer,
  deriveHostKeyFingerprint,
  isPrivateLanAddress,
  verifyLanProbe,
  type LanAddressFamily,
  type LanCandidateEndpoint,
  type LanCandidateExchangePayload,
  type LanDirectRawEndpoint,
  type LanProbeReply,
} from "./lan.ts";
export {
  classifyRelayTransportKind,
  createDefaultDiagnosticProbe,
  probeWebCryptoReadiness,
  runRemoteGatewayDiagnostics,
  sanitizeDiagnosticEndpoint,
  validateRelayUrlPolicy,
  type DiagnosticHttpProbe,
  type DiagnosticHttpProbeRequest,
  type DiagnosticHttpProbeResponse,
  type RemoteDiagnosticChannelStatus,
  type RemoteDiagnosticSecurityStatus,
  type RemoteDiagnosticTransportCheck,
  type RemoteDiagnosticTransportKind,
  type RemoteDiagnosticsInput,
  type RemoteGatewayDiagnosticsReport,
  type TailscaleDiagnosticSnapshot,
} from "./diagnostics.ts";

const operations = [
  "hb",
  "host.info",
  "sync.shell",
  "sync.thread",
  "thread.create",
  "thread.stop",
  "thread.coordinator.set",
  "thread.runtime-mode.set",
  "thread.model.set",
  "message.send",
  "approval.respond",
  "question.respond",
  "host.approval.respond",
  "stream.thread",
  "media.thumb",
  "media.chunk",
  "media.upload",
  "secret.respond",
  "thread.manage",
  "thread.queue",
  "project.detail",
  "terminal.session",
  "git.ops",
  "fs.ops",
  "rpc.call",
  "rpc.http",
  "module.list",
  "module.load",
  "push.config",
  "push.subscribe",
  "push.unsubscribe",
  "push.register",
  "push.revoke",
  "push.action.consume",
  "lan.candidates",
  "lan.probe",
] as const;
const READ_BLOCKED_OPERATIONS: ReadonlySet<string> = new Set([
  "thread.create",
  "thread.stop",
  "thread.coordinator.set",
  "thread.runtime-mode.set",
  "thread.model.set",
  "message.send",
  "approval.respond",
  "question.respond",
  "host.approval.respond",
  "push.action.consume",
  "media.upload",
  "secret.respond",
]);
const FULL_ONLY_OPERATIONS: ReadonlySet<string> = new Set([
  "thread.manage",
  "thread.queue",
  "project.detail",
  "terminal.session",
  "git.ops",
  "fs.ops",
  "rpc.call",
  "rpc.http",
]);
export type RemoteOperation = (typeof operations)[number];
export type RemoteDeviceAccess = "read" | "chat" | "full";
export type RemoteDeviceCommitState = "staged" | "committed";
export type RemoteDeviceRollbackResult = "rolled_back" | "already_committed";
export interface RemoteContext {
  deviceId: string;
  access?: RemoteDeviceAccess;
  signal: AbortSignal;
}
export interface GatewayHostInfo {
  readonly environmentId: string;
  readonly label: string;
  readonly serverVersion?: string;
}
export interface GatewayPushAdapter {
  readonly vapidPublicKey?: string;
  readonly subscribe?: (
    deviceId: string,
    subscription: WebPushSubscriptionPayload,
  ) => Promise<void>;
  readonly unsubscribe?: (deviceId: string, endpoint?: string) => Promise<void>;
}
export interface GatewayLanDirectAdapter {
  readonly isEnabled: () => boolean | Promise<boolean>;
  readonly listEndpoints: () => Promise<ReadonlyArray<LanDirectRawEndpoint>>;
  readonly ttlMs?: number | undefined;
}
export interface GatewayApnsAdapter {
  readonly registerDevice: (registration: ApnsDeviceRegistration) => Promise<void>;
  readonly revokeDevice: (deviceId: string) => Promise<void>;
  readonly markTokenInvalid?: (deviceId: string) => Promise<void>;
  readonly defaultBundleId?: string | undefined;
  readonly client?: ApnsDirectClient | undefined;
}
export interface BootstrapProofReceipt {
  readonly nonce: string;
  readonly timestamp: number;
}
interface BootstrapClaim {
  readonly clientPublicKey: string;
  readonly hostKey: string;
  readonly signingKey: string;
  readonly code: string;
  readonly transactionId: string;
  readonly receipts: readonly BootstrapProofReceipt[];
}
export interface PersistedRemoteDeviceRecord {
  readonly session: SerializedHostRemoteSession;
  readonly sas?: string | undefined;
  readonly bootstrapClaim?: BootstrapClaim | undefined;
  readonly access: RemoteDeviceAccess;
  readonly lastSeen: number;
  readonly commitState?: RemoteDeviceCommitState | undefined;
  readonly transactionId?: string | undefined;
  readonly apnsRegistration?: ApnsDeviceRegistration | undefined;
  readonly pushTokenStatus?: ApnsTokenStatus | undefined;
}
export interface GatewaySessionPersistenceAdapter {
  readonly saveDevice: (record: PersistedRemoteDeviceRecord) => Promise<void>;
  readonly commitDevice?: (deviceId: string, transactionId?: string) => Promise<void>;
  readonly rollbackStagedDevice?: (
    deviceId: string,
    transactionId: string,
  ) => Promise<RemoteDeviceRollbackResult>;
  readonly useBootstrapClaim?: (
    deviceId: string,
    transactionId: string,
    proof?: BootstrapProofReceipt,
  ) => Promise<boolean>;
  readonly updateDeviceMetadata?: (input: {
    readonly deviceId: string;
    readonly access: RemoteDeviceAccess;
    readonly lastSeen: number;
  }) => Promise<void>;
  readonly deleteDevice: (deviceId: string) => Promise<void>;
  readonly clearAllDevices: () => Promise<void>;
  readonly loadDevices: () => Promise<ReadonlyArray<PersistedRemoteDeviceRecord>>;
}
export interface GatewayOptions {
  thumbnails?: ThumbnailCache;
  /** Optional bounded invite lifetime in milliseconds (always capped at 60,000 ms). */
  inviteTtlMs?: number;
  /** Optional bounded extension (<= 300,000 ms) granted after the host confirms SAS so mobile clients can finish pairing. */
  postConfirmTtlMs?: number;
  /** Optional maximum paired/pending device capacity (defaults to 64). */
  maxPairedDevices?: number;
  /** Optional persisted Ed25519 signing keypair so module signatures and LAN fingerprints survive server restarts. */
  signingKeys?: Promise<{
    readonly publicKey: RemoteCryptoKey;
    readonly privateKey: RemoteCryptoKey;
  }>;
  /** Optional host-backed persistence for paired device sessions so server restarts do not break paired clients. */
  sessions?: GatewaySessionPersistenceAdapter;
  audit: (event: string, deviceId?: string) => Promise<void>;
  dispatch: (op: RemoteOperation, params: unknown, context: RemoteContext) => Promise<unknown>;
  stream?: (params: unknown, context: RemoteContext) => AsyncIterable<unknown>;
  readMedia?: (attachmentId: string, context: RemoteContext) => Promise<MediaSource>;
  hostInfo?: () => Promise<GatewayHostInfo>;
  push?: GatewayPushAdapter;
  lanDirect?: GatewayLanDirectAdapter;
  apns?: GatewayApnsAdapter;
}
interface Device {
  session: RemoteSession;
  sas: string;
  bootstrapClaim?: BootstrapClaim | undefined;
  identitySpki?: string | undefined;
  hostConfirmed: boolean;
  access: RemoteDeviceAccess;
  state: "pending" | "paired";
  lastSeen: number;
  expiresAt: number;
  abort: AbortController;
  nonces: Map<string, number>;
  activeStreams: number;
  pushSubscription?: WebPushSubscriptionPayload | undefined;
  apnsRegistration?: ApnsDeviceRegistration | undefined;
  pushTokenStatus: ApnsTokenStatus;
}

export class RemoteError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const isDeviceId = (v: unknown): v is string =>
  typeof v === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(v);
function generateDeviceUuidV4(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
function isRequest(v: unknown): v is RemoteRequest {
  return (
    record(v) &&
    v.kind === "req" &&
    isDeviceId(v.deviceId) &&
    Number.isSafeInteger(v.time) &&
    typeof v.body === "string" &&
    v.body.length <= 6 * 1024 * 1024 &&
    typeof v.nonce === "string" &&
    /^[\w-]{16}$/u.test(v.nonce) &&
    typeof v.proof === "string" &&
    v.proof.length === 86
  );
}
function isHello(v: unknown): v is PairHello {
  return (
    record(v) &&
    v.kind === "hello" &&
    isDeviceId(v.deviceId) &&
    typeof v.clientKey === "string" &&
    v.clientKey.length <= 160 &&
    typeof v.deviceKey === "string" &&
    v.deviceKey.length <= 160 &&
    typeof v.proof === "string" &&
    v.proof.length === 38
  );
}
/** The server supplies trusted local controls separately from the two public encrypted routes. */
export class RemoteGateway {
  private readonly options: GatewayOptions;
  private readonly maxPairedDevices: number;
  private lifecycle: AbortController | undefined;
  private signing: ReturnType<typeof moduleSigningKeys> | undefined;
  private offer: { invite: RemoteInvite; privateKey: RemoteCryptoKey } | undefined;
  private persistedDevicesRestored = false;
  private deviceRestore: Promise<number> | undefined;
  private readonly devices = new Map<string, Device>();
  private readonly pendingCommitReservations = new Set<string>();
  private readonly inFlightConfirmations = new Map<string, Promise<void>>();
  private readonly pendingRollbacks = new Map<
    string,
    {
      device: Device;
      transactionId: string;
      committedSession: RemoteSession | undefined;
      drain?: Promise<void> | undefined;
    }
  >();
  private readonly actionTokens = new OneTimeActionTokenStore();
  private lanOffer: LanCandidateExchangePayload | undefined;
  private tunnel: AbortController | undefined;
  private relayState: RelayTunnelState | undefined;
  constructor(options: GatewayOptions) {
    this.options = options;
    const configuredMax = options.maxPairedDevices;
    this.maxPairedDevices =
      configuredMax !== undefined && Number.isInteger(configuredMax) && configuredMax >= 1
        ? Math.min(64, configuredMax)
        : 64;
  }
  enable() {
    if (!this.lifecycle) {
      this.persistedDevicesRestored = false;
      this.deviceRestore = undefined;
      this.lifecycle = new AbortController();
      this.signing = this.options.signingKeys ?? moduleSigningKeys();
    }
  }
  /** Restore previously paired devices from secure host persistence after a server restart. */
  ensurePersistedDevicesRestored(
    records?: ReadonlyArray<PersistedRemoteDeviceRecord>,
  ): Promise<number> {
    const { signal } = this.active();
    if (this.persistedDevicesRestored) return Promise.resolve(0);
    return (this.deviceRestore ??= this.restoreDeviceSnapshot(records)
      .then((count) => {
        signal.throwIfAborted();
        this.persistedDevicesRestored = true;
        return count;
      })
      .finally(() => {
        if (!signal.aborted) this.deviceRestore = undefined;
      }));
  }

  restorePersistedDevices(): Promise<number> {
    return this.ensurePersistedDevicesRestored();
  }

  private async restoreDeviceSnapshot(
    snapshot?: ReadonlyArray<PersistedRemoteDeviceRecord>,
  ): Promise<number> {
    const { signal } = this.active();
    if (!this.options.sessions) return 0;
    const records = snapshot ?? (await this.options.sessions.loadDevices());
    let restored = 0;
    for (const entry of records) {
      if (!this.hasPairingCapacity()) break;
      if (entry.commitState === "staged") continue;
      if (
        !isDeviceId(entry.session.deviceId) ||
        this.devices.has(entry.session.deviceId) ||
        this.pendingCommitReservations.has(entry.session.deviceId)
      ) {
        continue;
      }
      if (entry.access !== "read" && entry.access !== "chat" && entry.access !== "full") continue;
      try {
        const session = await importHostRemoteSession(entry.session, { extractable: false });
        if (signal.aborted) break;
        this.devices.set(session.deviceId, {
          session,
          sas: entry.sas ?? "",
          identitySpki: entry.session.identitySpki,
          bootstrapClaim:
            this.options.sessions.useBootstrapClaim &&
            entry.transactionId &&
            entry.bootstrapClaim?.transactionId === entry.transactionId
              ? entry.bootstrapClaim
              : undefined,
          hostConfirmed: true,
          access: entry.access,
          state: "paired",
          lastSeen: Number.isFinite(entry.lastSeen) ? entry.lastSeen : Date.now(),
          expiresAt: Number.POSITIVE_INFINITY,
          abort: new AbortController(),
          nonces: new Map(),
          activeStreams: 0,
          apnsRegistration: entry.apnsRegistration,
          pushTokenStatus:
            entry.pushTokenStatus ?? (entry.apnsRegistration ? "registered" : "none"),
        });
        restored += 1;
      } catch {
        // Ignore corrupted or unreadable device entries without blocking remaining devices.
      }
    }
    return restored;
  }
  /** Graceful server shutdown: close live transports without revoking persisted paired devices or APNs tokens. */
  async shutdown() {
    this.lifecycle?.abort();
    this.lifecycle = undefined;
    this.signing = undefined;
    this.offer = undefined;
    this.lanOffer = undefined;
    this.actionTokens.clear();
    this.tunnel?.abort();
    this.tunnel = undefined;
    this.relayState = undefined;
    for (const device of this.devices.values()) {
      device.abort.abort();
    }
    this.devices.clear();
    this.pendingRollbacks.clear();
    await this.options.audit("remote.shutdown").catch(() => undefined);
  }
  async pause() {
    this.lifecycle?.abort();
    this.lifecycle = undefined;
    this.signing = undefined;
    this.offer = undefined;
    this.lanOffer = undefined;
    this.actionTokens.clear();
    this.tunnel?.abort();
    this.tunnel = undefined;
    this.relayState = undefined;
    for (const device of this.devices.values()) {
      device.abort.abort();
      if (device.pushSubscription) {
        await this.options.push
          ?.unsubscribe?.(device.session.deviceId, device.pushSubscription.endpoint)
          .catch(() => undefined);
      }
      if (device.apnsRegistration) {
        await this.options.apns?.revokeDevice(device.session.deviceId).catch(() => undefined);
      }
    }
    this.devices.clear();
    this.pendingRollbacks.clear();
    await this.options.sessions?.clearAllDevices().catch(() => undefined);
    await this.options.audit("remote.paused");
  }
  clearLanOffer() {
    this.lanOffer = undefined;
  }
  async hostKeyFingerprint(): Promise<string | null> {
    if (!this.signing) return null;
    const spki = await publicKey((await this.signing).publicKey);
    return deriveHostKeyFingerprint(spki);
  }
  issuePushActionToken(input: {
    readonly deviceId: string;
    readonly eventId: string;
    readonly actionOp: IssuedActionTokenRecord["actionOp"];
    readonly targetId: string;
    readonly ttlMs?: number | undefined;
  }): { readonly actionToken: string; readonly expiresAt: number } {
    this.active();
    const device = this.devices.get(input.deviceId);
    if (!device || device.state !== "paired") {
      throw new RemoteError(404, "Device unavailable");
    }
    if (device.access === "read") {
      throw new RemoteError(403, "Read-only device");
    }
    return this.actionTokens.issue(input);
  }
  listApnsRegisteredDevices(): Array<{
    readonly deviceId: string;
    readonly access: RemoteDeviceAccess;
  }> {
    this.expire();
    const out: Array<{ readonly deviceId: string; readonly access: RemoteDeviceAccess }> = [];
    for (const device of this.devices.values()) {
      if (device.state === "paired" && device.apnsRegistration) {
        out.push({ deviceId: device.session.deviceId, access: device.access });
      }
    }
    return out;
  }
  async notifyDeviceApns(deviceId: string, event: ApnsPushEventInput): Promise<ApnsDeliveryResult> {
    this.active();
    const device = this.devices.get(deviceId);
    if (!device || device.state !== "paired" || !device.apnsRegistration) {
      return {
        ok: false,
        status: 404,
        eventId: event.eventId,
        invalidToken: false,
        reason: "device_not_registered",
      };
    }
    const client = this.options.apns?.client;
    if (!client) {
      return {
        ok: false,
        status: 503,
        eventId: event.eventId,
        invalidToken: false,
        reason: "apns_not_configured",
      };
    }
    const result = await client.send({
      device: device.apnsRegistration,
      toClientKey: device.session.writeKey,
      event,
    });
    if (result.invalidToken) {
      device.apnsRegistration = undefined;
      device.pushTokenStatus = "push_token_invalid";
      await this.options.apns?.revokeDevice(deviceId).catch(() => undefined);
      await this.options.apns?.markTokenInvalid?.(deviceId).catch(() => undefined);
      await this.options.audit("remote.push.token_invalid", deviceId);
    } else if (result.ok) {
      await this.options.audit("remote.push.apns.delivered", deviceId);
    } else {
      await this.options.audit(`remote.push.apns.failed.${result.status}`, deviceId);
    }
    return result;
  }
  stopRelay() {
    this.tunnel?.abort();
    this.tunnel = undefined;
    this.relayState = undefined;
  }
  private active() {
    if (!this.lifecycle || !this.signing) throw new RemoteError(403, "Remote access paused");
    return { signal: this.lifecycle.signal, signing: this.signing };
  }
  async startRelay(options: RelayOptions & { readonly replaceAfterDial?: boolean }) {
    const { signal } = this.active();
    const previous = this.tunnel;
    const previousState = this.relayState;
    const controller = new AbortController();
    if (!options.replaceAfterDial) {
      previous?.abort();
      this.tunnel = controller;
    }
    let latestState: RelayTunnelState | undefined;
    try {
      await connectRelay(
        {
          ...options,
          onStateChange: (state) => {
            latestState = state;
            if (this.tunnel === controller) {
              this.relayState = state;
              options.onStateChange?.(state);
            }
          },
        },
        this,
        AbortSignal.any([signal, controller.signal]),
      );
      if (options.replaceAfterDial) {
        this.tunnel = controller;
        this.relayState = latestState;
        previous?.abort();
        if (latestState) {
          options.onStateChange?.(latestState);
        }
      }
    } catch (error) {
      controller.abort();
      if (options.replaceAfterDial) {
        this.tunnel = previous;
        this.relayState = previousState;
      }
      throw error;
    }
  }
  async invite(): Promise<RemoteInvite> {
    const { signal, signing } = this.active();
    const rawTtl = this.options.inviteTtlMs;
    if (rawTtl !== undefined && (!Number.isFinite(rawTtl) || rawTtl <= 0)) {
      throw new Error("RemoteGateway inviteTtlMs must be a finite positive number (<= 60000 ms).");
    }
    const [host, identity] = await Promise.all([exchangeKeys(), signing]);
    const ttlMs = Math.min(60_000, Math.max(1, rawTtl ?? 60_000));
    const invite = {
      code: base64url(crypto.getRandomValues(new Uint8Array(32))),
      hostKey: await publicKey(host.publicKey),
      signingKey: await publicKey(identity.publicKey),
      expiresAt: Date.now() + ttlMs,
    };
    await this.options.audit("remote.invite.created");
    signal.throwIfAborted();
    this.offer = { invite, privateKey: host.privateKey };
    return invite;
  }
  private hasPairingCapacity() {
    let occupied = this.devices.size + this.pendingCommitReservations.size;
    for (const [id, entry] of this.pendingRollbacks) {
      if (
        entry.committedSession &&
        !this.devices.has(id) &&
        !this.pendingCommitReservations.has(id)
      )
        occupied++;
    }
    return occupied < this.maxPairedDevices;
  }
  private async drainPendingRollbacks(
    targetDeviceId?: string,
    targetDevice?: Device,
  ): Promise<void> {
    const sessions = this.options.sessions;
    if (!sessions) return;
    for (const [id, entry] of this.pendingRollbacks) {
      if (id === targetDeviceId && targetDevice && entry.device !== targetDevice) {
        throw new RemoteError(403, "Pairing unavailable");
      }
      entry.drain ??= (async () => {
        const outcome = sessions.rollbackStagedDevice
          ? await sessions.rollbackStagedDevice(id, entry.transactionId)
          : (await sessions.deleteDevice(id), "rolled_back");
        if (this.pendingRollbacks.get(id) !== entry) return;
        if (
          outcome === "already_committed" &&
          entry.committedSession &&
          !entry.device.abort.signal.aborted
        ) {
          entry.device.session = entry.committedSession;
          entry.device.state = "paired";
          entry.device.expiresAt = Number.POSITIVE_INFINITY;
          this.devices.set(id, entry.device);
        }
        this.pendingRollbacks.delete(id);
      })().finally(() => {
        entry.drain = undefined;
      });
      try {
        await entry.drain;
      } catch (error) {
        if (id === targetDeviceId) throw error;
        // An unrelated device can continue while this transaction awaits storage recovery.
      }
    }
  }
  /** Reconcile uncertain commits before the HTTP adapter exchanges a new credential. */
  async reclaimBootstrapPair(
    clientPublicKey: string,
    clientSigningKey: string,
    proof: BootstrapProofReceipt | undefined,
    now: number,
  ) {
    await this.drainPendingRollbacks();
    if (!proof) return;
    for (const { device } of this.pendingRollbacks.values()) {
      if (
        device.identitySpki === clientSigningKey &&
        device.bootstrapClaim?.clientPublicKey === clientPublicKey
      )
        throw new RemoteError(503, "Pairing recovery awaits storage");
    }
    for (const [deviceId, device] of this.devices) {
      const claim = device.bootstrapClaim;
      if (
        !claim ||
        claim.clientPublicKey !== clientPublicKey ||
        device.identitySpki !== clientSigningKey
      )
        continue;
      const receipts = claim.receipts.filter((r) => r.timestamp + 30_000 >= now);
      if (
        Math.abs(now - proof.timestamp) > 30_000 ||
        receipts.length >= 256 ||
        receipts.some((r) => r.nonce === proof.nonce)
      ) {
        throw new RemoteError(401, "Invalid bootstrap proof");
      }
      // Reserve the nonce before yielding to storage or another request.
      device.bootstrapClaim = { ...claim, receipts: [...receipts, proof] };
      if (
        this.options.sessions?.useBootstrapClaim &&
        !(await this.options.sessions.useBootstrapClaim(deviceId, claim.transactionId, proof))
      ) {
        throw new RemoteError(401, "Invalid bootstrap proof");
      }
      device.abort.signal.throwIfAborted();
      if (!device.bootstrapClaim) throw new RemoteError(401, "Bootstrap claim expired");
      return {
        deviceId,
        hostKey: claim.hostKey,
        signingKey: claim.signingKey,
        code: claim.code,
        access: device.access,
      };
    }
  }
  /**
   * Complete an already-authenticated 1-step pairing (`POST /v1/remote/pair`) using the exact same
   * `cobyte.pair.v1` ECDH/ECDSA key validation, HKDF-SHA256 derivation, persistence, and audit trail.
   */
  async bootstrapAuthenticatedPair(input: {
    readonly clientPublicKey: string;
    readonly clientSigningKey: string;
    readonly proof?: BootstrapProofReceipt | undefined;
    readonly access: RemoteDeviceAccess;
    readonly deviceId?: string;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly deviceId: string;
    readonly hostKey: string;
    readonly signingKey: string;
    readonly code: string;
    readonly access: RemoteDeviceAccess;
  }> {
    const { signal: lifecycleSignal, signing } = this.active();
    const signal = input.signal
      ? AbortSignal.any([lifecycleSignal, input.signal])
      : lifecycleSignal;
    signal.throwIfAborted();
    this.expire();
    if (input.access !== "read" && input.access !== "chat" && input.access !== "full") {
      throw new RemoteError(400, "Invalid device permission");
    }
    const clientPublicKey = input.clientPublicKey.trim();
    const clientSigningKey = input.clientSigningKey.trim();
    if (
      !clientPublicKey ||
      clientPublicKey.length > 160 ||
      !clientSigningKey ||
      clientSigningKey.length > 160
    ) {
      throw new RemoteError(400, "Invalid client public keys");
    }
    const deviceId = input.deviceId ? input.deviceId.trim() : generateDeviceUuidV4();
    if (!isDeviceId(deviceId)) {
      throw new RemoteError(400, "Invalid device identifier");
    }
    if (this.pendingRollbacks.size) {
      await this.drainPendingRollbacks(deviceId);
      signal.throwIfAborted();
      this.expire();
    }
    if (
      this.devices.has(deviceId) ||
      this.pendingRollbacks.has(deviceId) ||
      this.pendingCommitReservations.has(deviceId) ||
      !this.hasPairingCapacity()
    ) {
      return this.deny(403, "Pairing unavailable", "remote.pair.denied");
    }
    // Reserve capacity before staging/committing so commitDevice is the final point of no return.
    this.pendingCommitReservations.add(deviceId);
    try {
      const [host, identity] = await Promise.all([exchangeKeys(), signing]);
      const invite: RemoteInvite = {
        code: base64url(crypto.getRandomValues(new Uint8Array(32))),
        hostKey: await publicKey(host.publicKey),
        signingKey: await publicKey(identity.publicKey),
        expiresAt: Date.now() + 60_000,
      };
      let paired: Awaited<ReturnType<typeof receiveBootstrapPair>>;
      try {
        paired = await receiveBootstrapPair(
          invite,
          {
            deviceId,
            clientKey: clientPublicKey,
            deviceKey: clientSigningKey,
          },
          host.privateKey,
          { extractable: Boolean(this.options.sessions) },
        );
      } catch {
        return this.deny(400, "Invalid client public keys", "remote.pair.denied");
      }
      signal.throwIfAborted();
      const transactionId = generateDeviceUuidV4();
      const bootstrapClaim = {
        clientPublicKey,
        hostKey: invite.hostKey,
        signingKey: invite.signingKey,
        code: invite.code,
        transactionId,
        receipts: input.proof ? [input.proof] : [],
      };
      const device: Device = {
        bootstrapClaim,
        identitySpki: clientSigningKey,
        session: paired.session,
        sas: paired.sas,
        hostConfirmed: true,
        access: input.access,
        state: "paired",
        lastSeen: Date.now(),
        expiresAt: Number.POSITIVE_INFINITY,
        abort: new AbortController(),
        nonces: new Map(),
        activeStreams: 0,
        pushTokenStatus: "none",
      };
      let staged = false;
      let commitAttempted = false;
      let stagedRecord: PersistedRemoteDeviceRecord | undefined;
      let nonExtractableSession: RemoteSession | undefined;
      if (this.options.sessions) {
        const serialized = await exportHostRemoteSession(device.session);
        nonExtractableSession = await importHostRemoteSession(serialized, { extractable: false });
        signal.throwIfAborted();
        stagedRecord = {
          session: serialized,
          sas: device.sas,
          bootstrapClaim: this.options.sessions.useBootstrapClaim ? bootstrapClaim : undefined,
          access: device.access,
          lastSeen: device.lastSeen,
          commitState: "staged",
          transactionId,
          pushTokenStatus: device.pushTokenStatus,
        };
      }
      try {
        if (this.options.sessions && stagedRecord) {
          staged = true;
          // Two-phase persistence: stage inside rollback scope so post-rename staging errors are cleaned up.
          await this.options.sessions.saveDevice(stagedRecord);
        }
        signal.throwIfAborted();
        await this.options.audit("remote.device.paired", deviceId);
        // Final abort cutoff strictly before commitDevice (point of no return).
        signal.throwIfAborted();
        if (staged && this.options.sessions && stagedRecord) {
          commitAttempted = true;
          if (this.options.sessions.commitDevice) {
            await this.options.sessions.commitDevice(deviceId, transactionId);
          } else {
            await this.options.sessions.saveDevice({
              ...stagedRecord,
              commitState: "committed",
            });
          }
        }
      } catch (error) {
        if (staged && this.options.sessions) {
          let rollbackResult: RemoteDeviceRollbackResult | undefined;
          try {
            if (this.options.sessions.rollbackStagedDevice) {
              rollbackResult = await this.options.sessions.rollbackStagedDevice(
                deviceId,
                transactionId,
              );
            } else {
              await this.options.sessions.deleteDevice(deviceId);
            }
          } catch (rollbackError) {
            this.pendingRollbacks.set(deviceId, {
              device,
              transactionId,
              committedSession: commitAttempted ? nonExtractableSession : undefined,
            });
            throw new AggregateError(
              [error, rollbackError],
              `Remote pairing failed and rollback cleanup for device ${deviceId} also failed`,
            );
          }
          if (!(commitAttempted && rollbackResult === "already_committed")) {
            throw error;
          }
        } else {
          throw error;
        }
      }
      if (nonExtractableSession) {
        device.session = nonExtractableSession;
      }
      this.pendingCommitReservations.delete(deviceId);
      this.devices.set(deviceId, device);
      return {
        deviceId,
        hostKey: invite.hostKey,
        signingKey: invite.signingKey,
        code: invite.code,
        access: input.access,
      };
    } finally {
      this.pendingCommitReservations.delete(deviceId);
    }
  }
  private expire() {
    for (const [id, d] of this.devices) {
      if (
        d.state === "pending" &&
        !this.inFlightConfirmations.has(id) &&
        d.expiresAt <= Date.now()
      ) {
        const entry = this.pendingRollbacks.get(id);
        // Keep the original session reachable until its uncertain commit is reconciled.
        if (entry?.device === d && entry.committedSession) continue;
        d.abort.abort();
        this.devices.delete(id);
      }
    }
  }
  diagnosticsSummary() {
    this.expire();
    let pairedDeviceCount = 0;
    let pendingDeviceCount = 0;
    let activeStreamCount = 0;
    for (const device of this.devices.values()) {
      if (device.state === "paired") pairedDeviceCount += 1;
      else pendingDeviceCount += 1;
      activeStreamCount += device.activeStreams;
    }
    return {
      gatewayEnabled: Boolean(this.lifecycle),
      activeTunnelCount: this.relayState?.state === "connected" ? 1 : 0,
      pairedDeviceCount,
      pendingDeviceCount,
      activeStreamCount,
      killSwitchReady: !this.lifecycle || !this.lifecycle.signal.aborted,
    };
  }
  status() {
    this.expire();
    return {
      enabled: !!this.lifecycle,
      ...(this.relayState ? { relayState: this.relayState } : {}),
      devices: [...this.devices.values()].map((d) => ({
        deviceId: d.session.deviceId,
        state: d.state,
        access: d.access,
        lastSeen: d.lastSeen,
        streaming: d.activeStreams > 0,
        pushSubscribed: Boolean(d.pushSubscription),
        pushTokenStatus: d.pushTokenStatus,
        ...(d.state === "pending" ? { sas: d.sas } : {}),
      })),
    };
  }
  async kick(deviceId: string) {
    const device = this.devices.get(deviceId);
    if (!device) throw new RemoteError(404, "Unknown device");
    device.abort.abort();
    this.devices.delete(deviceId);
    this.actionTokens.revokeForDevice(deviceId);
    if (device.pushSubscription) {
      await this.options.push
        ?.unsubscribe?.(deviceId, device.pushSubscription.endpoint)
        .catch(() => undefined);
    }
    if (device.apnsRegistration) {
      await this.options.apns?.revokeDevice(deviceId).catch(() => undefined);
    }
    await this.options.sessions?.deleteDevice(deviceId).catch(() => undefined);
    await this.options.audit("remote.device.revoked", deviceId);
  }
  async confirm(deviceId: string, sas: string, access: RemoteDeviceAccess = "chat") {
    this.expire();
    const device = this.devices.get(deviceId);
    if (!device || device.state !== "pending") throw new RemoteError(404, "Pairing unavailable");
    if (access !== "read" && access !== "chat" && access !== "full")
      throw new RemoteError(400, "Invalid device permission");
    if (device.sas !== sas) {
      await this.kick(deviceId);
      return this.deny(403, "Pairing fingerprint mismatch", "remote.pair.denied", deviceId);
    }
    await this.options.audit("remote.pair.host-confirmed", deviceId);
    device.abort.signal.throwIfAborted();
    if (
      device.expiresAt <= Date.now() ||
      device.state !== "pending" ||
      this.inFlightConfirmations.has(deviceId) ||
      this.pendingRollbacks.get(deviceId)?.committedSession
    )
      return this.deny(403, "Pairing unavailable", "remote.pair.denied", deviceId);
    device.access = access;
    device.hostConfirmed = true;
    const postConfirmTtl = this.options.postConfirmTtlMs;
    if (postConfirmTtl !== undefined && Number.isFinite(postConfirmTtl) && postConfirmTtl > 0) {
      const capped = Math.min(300_000, Math.max(1, postConfirmTtl));
      device.expiresAt = Math.max(device.expiresAt, Date.now() + capped);
    }
  }
  async setAccess(deviceId: string, access: RemoteDeviceAccess) {
    this.expire();
    const device = this.devices.get(deviceId);
    if (!device || device.state !== "paired") throw new RemoteError(404, "Unknown device");
    if (access !== "read" && access !== "chat" && access !== "full")
      throw new RemoteError(400, "Invalid device permission");
    device.access = access;
    if (access === "read") {
      this.actionTokens.revokeForDevice(deviceId);
    }
    await this.options.sessions
      ?.updateDeviceMetadata?.({ deviceId, access, lastSeen: device.lastSeen })
      .catch(() => undefined);
    await this.options.audit("remote.device.access-updated", deviceId);
  }
  private async deny(
    status: number,
    message: string,
    event: string,
    deviceId?: string,
  ): Promise<never> {
    await this.options.audit(event, deviceId);
    throw new RemoteError(status, message);
  }
  private async pair(hello: PairHello) {
    const { signal } = this.active();
    this.expire();
    const offer = this.offer;
    if (
      !offer ||
      offer.invite.expiresAt <= Date.now() ||
      this.devices.has(hello.deviceId) ||
      this.pendingRollbacks.has(hello.deviceId) ||
      this.pendingCommitReservations.has(hello.deviceId) ||
      !this.hasPairingCapacity()
    ) {
      return this.deny(403, "Pairing unavailable", "remote.pair.denied");
    }
    let pair;
    try {
      pair = await receivePair(offer.invite, hello, offer.privateKey, {
        extractable: Boolean(this.options.sessions),
      });
    } catch {
      return this.deny(403, "Pairing denied", "remote.pair.denied");
    }
    if (this.offer !== offer || offer.invite.expiresAt <= Date.now())
      return this.deny(403, "Pairing unavailable", "remote.pair.denied");
    this.offer = undefined;
    await this.options.audit("remote.pair.pending", hello.deviceId);
    signal.throwIfAborted();
    if (
      offer.invite.expiresAt <= Date.now() ||
      this.devices.has(hello.deviceId) ||
      this.pendingRollbacks.has(hello.deviceId) ||
      this.pendingCommitReservations.has(hello.deviceId) ||
      !this.hasPairingCapacity()
    )
      return this.deny(403, "Pairing unavailable", "remote.pair.denied", hello.deviceId);
    this.devices.set(hello.deviceId, {
      ...pair,
      state: "pending",
      lastSeen: Date.now(),
      expiresAt: offer.invite.expiresAt,
      hostConfirmed: false,
      access: "read",
      abort: new AbortController(),
      nonces: new Map(),
      activeStreams: 0,
      pushTokenStatus: "none",
    });
    return { ok: true };
  }
  private async authenticate(wire: unknown) {
    this.active();
    this.expire();
    if (!isRequest(wire)) return this.deny(401, "Invalid proof", "remote.proof.denied");
    const device = this.devices.get(wire.deviceId);
    if (!device) return this.deny(401, "Device unavailable", "remote.proof.denied");
    let req;
    try {
      if (Math.abs(Date.now() - wire.time) > 30_000) throw new Error();
      req = await openRequest(device.session, wire);
    } catch {
      return this.deny(401, "Invalid proof", "remote.proof.denied");
    }
    device.abort.signal.throwIfAborted();
    const now = Date.now();
    for (const [nonce, until] of device.nonces) if (until < now) device.nonces.delete(nonce);
    if (
      Math.abs(now - wire.time) > 30_000 ||
      device.nonces.has(wire.nonce) ||
      device.nonces.size >= 4096
    )
      return this.deny(401, "Invalid proof", "remote.proof.denied");
    device.nonces.set(wire.nonce, wire.time + 30_000);
    device.lastSeen = now;
    if (req.op !== "pair.confirm" && device.bootstrapClaim) {
      await this.options.sessions?.useBootstrapClaim?.(
        wire.deviceId,
        device.bootstrapClaim.transactionId,
      );
      device.abort.signal.throwIfAborted();
      device.bootstrapClaim = undefined;
    }
    if (
      req.op !== "pair.confirm" &&
      (device.state !== "paired" || !(operations as readonly string[]).includes(req.op))
    ) {
      return this.deny(403, "Operation denied", "remote.operation.denied", wire.deviceId);
    }
    if (FULL_ONLY_OPERATIONS.has(req.op) && device.access !== "full") {
      return this.deny(
        403,
        "Full control access required",
        "remote.operation.denied",
        wire.deviceId,
      );
    }
    if (device.access === "read" && READ_BLOCKED_OPERATIONS.has(req.op)) {
      return this.deny(403, "Read-only device", "remote.operation.denied", wire.deviceId);
    }
    return { device, wire, op: req.op as RemoteOperation | "pair.confirm", params: req.params };
  }
  private async restoreForIngress() {
    try {
      await this.ensurePersistedDevicesRestored();
    } catch (error) {
      if (error instanceof RemoteError) throw error;
      throw new RemoteError(503, "Remote device storage is unavailable.");
    }
  }

  async handle(input: unknown): Promise<unknown> {
    await this.restoreForIngress();
    if (isHello(input)) return this.pair(input);
    const { device, wire, op, params } = await this.authenticate(input);
    const context: RemoteContext = {
      deviceId: wire.deviceId,
      access: device.access,
      signal: device.abort.signal,
    };
    let result: unknown;
    if (op === "pair.confirm") {
      if (
        !record(params) ||
        typeof params.sas !== "string" ||
        !params.sas.trim() ||
        params.sas !== device.sas
      ) {
        if (device.state !== "paired") await this.kick(wire.deviceId);
        return this.deny(403, "Pairing denied", "remote.pair.denied", wire.deviceId);
      }
      if (!device.hostConfirmed) throw new RemoteError(409, "Awaiting host confirmation");
      if (device.state !== "paired") {
        let inFlight = this.inFlightConfirmations.get(wire.deviceId);
        if (!inFlight) {
          const confirmTx = (async () => {
            await this.drainPendingRollbacks(wire.deviceId, device);
            if (device.state === "paired") return;
            const transactionId = generateDeviceUuidV4();
            let staged = false;
            let commitAttempted = false;
            let stagedRecord: PersistedRemoteDeviceRecord | undefined;
            let nonExtractableSession: RemoteSession | undefined;
            if (this.options.sessions) {
              const serialized = await exportHostRemoteSession(device.session);
              // Drop extractability in runtime memory after committing persisted credentials.
              nonExtractableSession = await importHostRemoteSession(serialized, {
                extractable: false,
              });
              context.signal.throwIfAborted();
              if (device.expiresAt <= Date.now()) {
                return await this.deny(
                  403,
                  "Pairing unavailable",
                  "remote.pair.denied",
                  wire.deviceId,
                );
              }
              stagedRecord = {
                session: serialized,
                sas: device.sas,
                access: device.access,
                lastSeen: device.lastSeen,
                commitState: "staged",
                transactionId,
                pushTokenStatus: device.pushTokenStatus,
              };
            }
            try {
              if (this.options.sessions && stagedRecord) {
                staged = true;
                await this.options.sessions.saveDevice(stagedRecord);
              }
              context.signal.throwIfAborted();
              if (device.expiresAt <= Date.now()) {
                return await this.deny(
                  403,
                  "Pairing unavailable",
                  "remote.pair.denied",
                  wire.deviceId,
                );
              }
              await this.options.audit("remote.device.paired", wire.deviceId);
              // Final abort / expiry cutoff strictly before commitDevice (point of no return).
              context.signal.throwIfAborted();
              if (device.expiresAt <= Date.now()) {
                return await this.deny(
                  403,
                  "Pairing unavailable",
                  "remote.pair.denied",
                  wire.deviceId,
                );
              }
              if (staged && this.options.sessions && stagedRecord) {
                commitAttempted = true;
                if (this.options.sessions.commitDevice) {
                  await this.options.sessions.commitDevice(wire.deviceId, transactionId);
                } else {
                  await this.options.sessions.saveDevice({
                    ...stagedRecord,
                    commitState: "committed",
                  });
                }
              }
            } catch (error) {
              if (staged && this.options.sessions) {
                let rollbackResult: RemoteDeviceRollbackResult | undefined;
                try {
                  if (this.options.sessions.rollbackStagedDevice) {
                    rollbackResult = await this.options.sessions.rollbackStagedDevice(
                      wire.deviceId,
                      transactionId,
                    );
                  } else {
                    await this.options.sessions.deleteDevice(wire.deviceId);
                  }
                } catch (rollbackError) {
                  this.pendingRollbacks.set(wire.deviceId, {
                    device,
                    transactionId,
                    committedSession: commitAttempted ? nonExtractableSession : undefined,
                  });
                  throw new AggregateError(
                    [error, rollbackError],
                    `Remote pairing confirmation failed and rollback cleanup for device ${wire.deviceId} also failed`,
                  );
                }
                if (!(commitAttempted && rollbackResult === "already_committed")) {
                  throw error;
                }
              } else {
                throw error;
              }
            }
            if (nonExtractableSession) {
              device.session = nonExtractableSession;
            }
            device.state = "paired";
            device.expiresAt = Number.POSITIVE_INFINITY;
          })().finally(() => {
            if (this.inFlightConfirmations.get(wire.deviceId) === confirmTx) {
              this.inFlightConfirmations.delete(wire.deviceId);
            }
          });
          this.inFlightConfirmations.set(wire.deviceId, confirmTx);
          inFlight = confirmTx;
        }
        await inFlight;
      }
      result = { ok: true };
    } else if (op === "host.info") {
      const info = this.options.hostInfo
        ? await this.options.hostInfo()
        : { environmentId: "local", label: "CoByte Host" };
      result = { ...info, access: device.access };
    } else if (op === "module.list") {
      result = { modules: await listRemoteUiModules() };
    } else if (op === "module.load") {
      const requestedId =
        record(params) && typeof params.moduleId === "string"
          ? params.moduleId
          : record(params) && typeof params.pluginId === "string"
            ? params.pluginId
            : "";
      const signed = requestedId
        ? await loadSignedRemoteUiModule(requestedId, (await this.active().signing).privateKey)
        : null;
      if (!signed) throw new RemoteError(404, "Module unavailable");
      result = signed;
    } else if (op === "push.config") {
      const vapidPublicKey = this.options.push?.vapidPublicKey?.trim() || null;
      const supported = Boolean(this.options.push?.subscribe && vapidPublicKey);
      result = {
        supported,
        vapidPublicKey: supported ? vapidPublicKey : null,
        subscribed: supported && Boolean(device.pushSubscription),
        privacyMode: device.pushSubscription?.privacyMode ?? "redacted",
      };
    } else if (op === "push.subscribe") {
      const vapidPublicKey = this.options.push?.vapidPublicKey?.trim() || null;
      if (!this.options.push?.subscribe || !vapidPublicKey) {
        throw new RemoteError(503, "Web Push delivery is not configured on this host.");
      }
      let subscription: WebPushSubscriptionPayload;
      try {
        subscription = validatePushSubscription(
          record(params) && "subscription" in params ? params.subscription : params,
        );
      } catch (error) {
        throw new RemoteError(
          400,
          error instanceof Error ? error.message : "Invalid push subscription",
        );
      }
      await this.options.push.subscribe(wire.deviceId, subscription);
      device.pushSubscription = subscription;
      await this.options.audit("remote.push.subscribed", wire.deviceId);
      result = { ok: true, subscribed: true, privacyMode: subscription.privacyMode ?? "redacted" };
    } else if (op === "push.unsubscribe") {
      const endpoint =
        record(params) && typeof params.endpoint === "string"
          ? params.endpoint
          : device.pushSubscription?.endpoint;
      await this.options.push?.unsubscribe?.(wire.deviceId, endpoint);
      device.pushSubscription = undefined;
      await this.options.audit("remote.push.unsubscribed", wire.deviceId);
      result = { ok: true, subscribed: false };
    } else if (op === "push.register") {
      if (!record(params)) throw new RemoteError(400, "Invalid push registration payload.");
      if (
        typeof params.deviceId === "string" &&
        params.deviceId.trim().length > 0 &&
        params.deviceId !== wire.deviceId
      ) {
        return this.deny(
          403,
          "Device identity mismatch",
          "remote.push.register.denied",
          wire.deviceId,
        );
      }
      const rawToken =
        typeof params.apnsToken === "string"
          ? params.apnsToken
          : typeof params.token === "string"
            ? params.token
            : undefined;
      const rawEnv = params.apnsEnv === "sandbox" ? "sandbox" : "production";
      const rawBundle =
        typeof params.bundleId === "string" && params.bundleId.trim().length > 0
          ? params.bundleId
          : (this.options.apns?.defaultBundleId ?? "dev.cobyte.ios");
      let apnsToken: string;
      let bundleId: string;
      try {
        apnsToken = validateApnsDeviceToken(rawToken);
        bundleId = validateApnsBundleId(rawBundle);
      } catch (error) {
        throw new RemoteError(
          400,
          error instanceof Error ? error.message : "Invalid APNs registration",
        );
      }
      const registration: ApnsDeviceRegistration = {
        deviceId: wire.deviceId,
        apnsToken,
        apnsEnv: rawEnv as ApnsEnvironment,
        bundleId,
        registeredAt: Date.now(),
        status: "registered",
      };
      await this.options.apns?.registerDevice(registration);
      device.apnsRegistration = registration;
      device.pushTokenStatus = "registered";
      await this.options.audit("remote.push.apns.registered", wire.deviceId);
      result = { ok: true, status: "registered", apnsEnv: registration.apnsEnv };
    } else if (op === "push.revoke") {
      await this.options.apns?.revokeDevice(wire.deviceId);
      device.apnsRegistration = undefined;
      device.pushTokenStatus = "none";
      this.actionTokens.revokeForDevice(wire.deviceId);
      await this.options.audit("remote.push.apns.revoked", wire.deviceId);
      result = { ok: true, status: "none" };
    } else if (op === "push.action.consume") {
      if (
        !record(params) ||
        typeof params.eventId !== "string" ||
        typeof params.actionToken !== "string"
      ) {
        return this.deny(
          400,
          "Invalid action token payload",
          "remote.push.action.denied",
          wire.deviceId,
        );
      }
      const consumed = this.actionTokens.consume(wire.deviceId, params.eventId, params.actionToken);
      if (!consumed) {
        return this.deny(
          403,
          "Invalid or expired action token",
          "remote.push.action.denied",
          wire.deviceId,
        );
      }
      const forwardedParams = record(params.payload)
        ? { ...params.payload, targetId: consumed.targetId, eventId: consumed.eventId }
        : {
            targetId: consumed.targetId,
            eventId: consumed.eventId,
            ...(typeof params.decision === "string" ? { decision: params.decision } : {}),
            ...(typeof params.text === "string" ? { text: params.text } : {}),
          };
      result = await this.options.dispatch(consumed.actionOp, forwardedParams, context);
      await this.options.audit("remote.push.action.consumed", wire.deviceId);
    } else if (op === "lan.candidates") {
      const enabled = (await this.options.lanDirect?.isEnabled()) === true;
      const hostInfo = this.options.hostInfo
        ? await this.options.hostInfo()
        : { environmentId: "local", label: "CoByte Host" };
      const fingerprint = (await this.hostKeyFingerprint()) ?? "";
      const endpoints = enabled
        ? await (this.options.lanDirect?.listEndpoints() ?? Promise.resolve([]))
        : [];
      const offer = buildLanCandidateOffer({
        enabled,
        hostId: hostInfo.environmentId,
        fingerprint,
        endpoints,
        ttlMs: this.options.lanDirect?.ttlMs,
      });
      this.lanOffer = enabled ? offer : undefined;
      await this.options.audit(
        enabled ? "remote.lan.candidates.issued" : "remote.lan.candidates.disabled",
        wire.deviceId,
      );
      result = offer;
    } else if (op === "lan.probe") {
      const enabled = (await this.options.lanDirect?.isEnabled()) === true;
      if (!enabled) {
        this.lanOffer = undefined;
        return this.deny(403, "LAN direct is disabled", "remote.lan.probe.denied", wire.deviceId);
      }
      const verified = verifyLanProbe(this.lanOffer, params);
      if (!verified.ok) {
        return this.deny(403, verified.reason, "remote.lan.probe.denied", wire.deviceId);
      }
      await this.options.audit("remote.lan.probe.verified", wire.deviceId);
      result = verified.reply;
    } else if (op === "media.thumb" || op === "media.chunk") {
      const read = this.options.readMedia;
      if (!record(params) || typeof params.attachmentId !== "string" || !read)
        throw new RemoteError(404, "Media unavailable");
      const id = params.attachmentId;
      result = await readRemoteMedia(
        op,
        params.index ?? 0,
        () => read(id, context),
        context.signal,
        this.options.thumbnails,
      );
    } else if (op === "stream.thread") {
      throw new RemoteError(400, "Use event stream");
    } else {
      try {
        result = await this.options.dispatch(op, params, context);
      } catch (error) {
        await this.options.audit("remote.operation.denied", wire.deviceId);
        throw error;
      }
    }
    context.signal.throwIfAborted();
    const reply = await sealReply(device.session, wire, result);
    context.signal.throwIfAborted();
    return reply;
  }
  async *events(input: unknown, disconnected?: AbortSignal): AsyncIterable<unknown> {
    yield* await this.openEvents(input, disconnected);
  }

  /** Authenticate before the HTTP adapter commits a 200 status or opens its SSE response body. */
  async openEvents(
    input: unknown,
    disconnected?: AbortSignal,
  ): Promise<AsyncGenerator<unknown, void>> {
    await this.restoreForIngress();
    const { device, wire, op, params } = await this.authenticate(input);
    if (op !== "stream.thread" || !this.options.stream)
      return this.deny(403, "Stream unavailable", "remote.operation.denied", wire.deviceId);
    const signal = disconnected
      ? AbortSignal.any([device.abort.signal, disconnected])
      : device.abort.signal;
    const source = this.options.stream(params, {
      deviceId: wire.deviceId,
      access: device.access,
      signal,
    });
    return (async function* () {
      signal.throwIfAborted();
      device.activeStreams++;
      try {
        for await (const event of source) {
          signal.throwIfAborted();
          const frame = await sealReply(device.session, wire, event);
          signal.throwIfAborted();
          yield frame;
        }
      } finally {
        device.activeStreams--;
      }
    })();
  }
}
