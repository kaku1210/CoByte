// @effect-diagnostics globalDate:off extendsNativeError:off -- Standalone WebCrypto gateway uses wall-clock verification and carries HTTP status at its boundary.
import { validatePushSubscription, type WebPushSubscriptionPayload } from "@cobyte/surface-bridge";
import {
  base64url,
  exchangeKeys,
  moduleSigningKeys,
  openRequest,
  publicKey,
  receivePair,
  sealReply,
  type RemoteCryptoKey,
  type PairHello,
  type RemoteInvite,
  type RemoteRequest,
  type RemoteSession,
} from "@cobyte/surface-bridge/remote";
import { readRemoteMedia, type MediaSource, type ThumbnailCache } from "./media.ts";
import { listRemoteUiModules, loadSignedRemoteUiModule } from "./modules.ts";
import { connectRelay, type RelayOptions, type RelayTunnelState } from "./relay.ts";

export type { RelayTunnelState } from "./relay.ts";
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
  "thread.coordinator.set",
  "message.send",
  "approval.respond",
  "question.respond",
  "host.approval.respond",
  "stream.thread",
  "media.thumb",
  "media.chunk",
  "module.list",
  "module.load",
  "push.config",
  "push.subscribe",
  "push.unsubscribe",
] as const;
export type RemoteOperation = (typeof operations)[number];
export interface RemoteContext {
  deviceId: string;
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
export interface GatewayOptions {
  thumbnails?: ThumbnailCache;
  /** Optional bounded invite lifetime in milliseconds (always capped at 60,000 ms). */
  inviteTtlMs?: number;
  audit: (event: string, deviceId?: string) => Promise<void>;
  dispatch: (op: RemoteOperation, params: unknown, context: RemoteContext) => Promise<unknown>;
  stream?: (params: unknown, context: RemoteContext) => AsyncIterable<unknown>;
  readMedia?: (attachmentId: string, context: RemoteContext) => Promise<MediaSource>;
  hostInfo?: () => Promise<GatewayHostInfo>;
  push?: GatewayPushAdapter;
}
interface Device {
  session: RemoteSession;
  sas: string;
  hostConfirmed: boolean;
  access: "read" | "chat";
  state: "pending" | "paired";
  lastSeen: number;
  expiresAt: number;
  abort: AbortController;
  nonces: Map<string, number>;
  activeStreams: number;
  pushSubscription?: WebPushSubscriptionPayload | undefined;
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
function isRequest(v: unknown): v is RemoteRequest {
  return (
    record(v) &&
    v.kind === "req" &&
    isDeviceId(v.deviceId) &&
    Number.isSafeInteger(v.time) &&
    typeof v.body === "string" &&
    v.body.length <= 512 * 1024 &&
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
  private lifecycle: AbortController | undefined;
  private signing: ReturnType<typeof moduleSigningKeys> | undefined;
  private offer: { invite: RemoteInvite; privateKey: RemoteCryptoKey } | undefined;
  private readonly devices = new Map<string, Device>();
  private tunnel: AbortController | undefined;
  private relayState: RelayTunnelState | undefined;
  constructor(options: GatewayOptions) {
    this.options = options;
  }
  enable() {
    if (!this.lifecycle) {
      this.lifecycle = new AbortController();
      this.signing = moduleSigningKeys();
    }
  }
  async pause() {
    this.lifecycle?.abort();
    this.lifecycle = undefined;
    this.signing = undefined;
    this.offer = undefined;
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
    }
    this.devices.clear();
    await this.options.audit("remote.paused");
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
  private expire() {
    for (const [id, d] of this.devices) {
      if (d.state === "pending" && d.expiresAt <= Date.now()) {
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
        ...(d.state === "pending" ? { sas: d.sas } : {}),
      })),
    };
  }
  async kick(deviceId: string) {
    const device = this.devices.get(deviceId);
    if (!device) throw new RemoteError(404, "Unknown device");
    device.abort.abort();
    this.devices.delete(deviceId);
    if (device.pushSubscription) {
      await this.options.push
        ?.unsubscribe?.(deviceId, device.pushSubscription.endpoint)
        .catch(() => undefined);
    }
    await this.options.audit("remote.device.revoked", deviceId);
  }
  async confirm(deviceId: string, sas: string, access: "read" | "chat" = "chat") {
    this.expire();
    const device = this.devices.get(deviceId);
    if (!device || device.state !== "pending") throw new RemoteError(404, "Pairing unavailable");
    if (access !== "read" && access !== "chat")
      throw new RemoteError(400, "Invalid device permission");
    if (device.sas !== sas) {
      await this.kick(deviceId);
      return this.deny(403, "Pairing fingerprint mismatch", "remote.pair.denied", deviceId);
    }
    await this.options.audit("remote.pair.host-confirmed", deviceId);
    device.abort.signal.throwIfAborted();
    if (device.expiresAt <= Date.now() || device.state !== "pending")
      return this.deny(403, "Pairing unavailable", "remote.pair.denied", deviceId);
    device.access = access;
    device.hostConfirmed = true;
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
      this.devices.size >= 64
    ) {
      return this.deny(403, "Pairing unavailable", "remote.pair.denied");
    }
    let pair;
    try {
      pair = await receivePair(offer.invite, hello, offer.privateKey);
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
      this.devices.size >= 64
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
    if (
      req.op !== "pair.confirm" &&
      (device.state !== "paired" || !(operations as readonly string[]).includes(req.op))
    ) {
      return this.deny(403, "Operation denied", "remote.operation.denied", wire.deviceId);
    }
    if (
      device.access === "read" &&
      [
        "thread.create",
        "thread.coordinator.set",
        "message.send",
        "approval.respond",
        "question.respond",
        "host.approval.respond",
      ].includes(req.op)
    ) {
      return this.deny(403, "Read-only device", "remote.operation.denied", wire.deviceId);
    }
    return { device, wire, op: req.op as RemoteOperation | "pair.confirm", params: req.params };
  }
  async handle(input: unknown): Promise<unknown> {
    if (isHello(input)) return this.pair(input);
    const { device, wire, op, params } = await this.authenticate(input);
    const context = { deviceId: wire.deviceId, signal: device.abort.signal };
    let result: unknown;
    if (op === "pair.confirm") {
      if (!record(params) || params.sas !== device.sas) {
        await this.kick(wire.deviceId);
        return this.deny(403, "Pairing denied", "remote.pair.denied", wire.deviceId);
      }
      if (!device.hostConfirmed) throw new RemoteError(409, "Awaiting host confirmation");
      if (device.state !== "paired") {
        await this.options.audit("remote.device.paired", wire.deviceId);
        context.signal.throwIfAborted();
        if (device.expiresAt <= Date.now())
          return this.deny(403, "Pairing unavailable", "remote.pair.denied", wire.deviceId);
        device.state = "paired";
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
    const { device, wire, op, params } = await this.authenticate(input);
    if (op !== "stream.thread" || !this.options.stream)
      return this.deny(403, "Stream unavailable", "remote.operation.denied", wire.deviceId);
    const signal = disconnected
      ? AbortSignal.any([device.abort.signal, disconnected])
      : device.abort.signal;
    const source = this.options.stream(params, { deviceId: wire.deviceId, signal });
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
