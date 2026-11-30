// @effect-diagnostics nodeBuiltinImport:off -- Feishu webhook signature and optional AES-256-CBC decryption use node:crypto.
import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";

import * as PluginKernel from "@cobyte/plugin-kernel";
import {
  auditOfficialOutboundUrl,
  BotChannelError,
  encodeJsonPayload,
  fetchOfficialJson,
  makeBotChannelRouter,
  normalizeBotsReplyConfig,
  parseJsonSafe,
  sanitizeChannelText,
  timingSafeEqualStrings,
  toStringArray,
  truncateReply,
  type BotChannelActivityEntry,
  type BotChannelPairingInfo,
  type BotChannelPairingSummary,
  type BotsThreadDispatchOutcome,
} from "../BotChannelRouter.ts";
import {
  createBoundedReplayTracker,
  createSecretSlot,
  defaultWebSocketFactory,
  OFFICIAL_WEBHOOK_SECURITY_HEADERS,
  safeCreateWebSocket,
  safeWebSocketSend,
  type OfficialChannelBaseDeps,
  type OfficialChannelWebhookResult,
} from "./OfficialChannelCommon.ts";

export const FEISHU_PLUGIN_ID = "builtin.channel-feishu";
const FEISHU_NAMESPACE = "cobyte.feishu";
const MAX_PBBP2_FRAME_BYTES = 2 * 1024 * 1024;
const REPLAY_CLOCK_SKEW_SEC = 300;
const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 15_000, 30_000] as const;

export interface Pbbp2Header {
  readonly key: string;
  readonly value: string;
}

export interface Pbbp2Frame {
  readonly seqId: bigint;
  readonly logId: bigint;
  readonly service: number;
  readonly method: number;
  readonly headers: ReadonlyArray<Pbbp2Header>;
  readonly payloadEncoding?: string | undefined;
  readonly payloadType?: string | undefined;
  readonly payload?: Uint8Array | undefined;
  readonly logIdNew?: string | undefined;
}

function encodeVarint(value: bigint): Array<number> {
  const bytes: Array<number> = [];
  let v = value < 0n ? BigInt.asUintN(64, value) : value;
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return bytes;
}

function readVarint(
  buf: Uint8Array,
  start: number,
): { readonly value: bigint; readonly nextOffset: number } | null {
  let result = 0n;
  let shift = 0n;
  let offset = start;
  for (let i = 0; i < 10; i += 1) {
    if (offset >= buf.length) return null;
    const b = buf[offset]!;
    offset += 1;
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) {
      return { value: result, nextOffset: offset };
    }
    shift += 7n;
  }
  return null;
}

function encodeLengthDelimited(fieldNum: number, payload: Uint8Array): Uint8Array {
  const tag = encodeVarint(BigInt((fieldNum << 3) | 2));
  const len = encodeVarint(BigInt(payload.byteLength));
  const out = new Uint8Array(tag.length + len.length + payload.byteLength);
  out.set(tag, 0);
  out.set(len, tag.length);
  out.set(payload, tag.length + len.length);
  return out;
}

function encodePbbp2Header(header: Pbbp2Header): Uint8Array {
  const enc = new TextEncoder();
  const parts: Array<Uint8Array> = [];
  if (header.key) parts.push(encodeLengthDelimited(1, enc.encode(header.key)));
  if (header.value) parts.push(encodeLengthDelimited(2, enc.encode(header.value)));
  return concatBytes(parts);
}

function concatBytes(parts: ReadonlyArray<Uint8Array>): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  return out;
}

/** Encodes a Feishu official PBBP2 WebSocket binary protobuf Frame. */
export function encodePbbp2Frame(frame: Pbbp2Frame): Uint8Array {
  const enc = new TextEncoder();
  const parts: Array<Uint8Array> = [];
  parts.push(new Uint8Array([...encodeVarint((1n << 3n) | 0n), ...encodeVarint(frame.seqId)]));
  parts.push(new Uint8Array([...encodeVarint((2n << 3n) | 0n), ...encodeVarint(frame.logId)]));
  parts.push(
    new Uint8Array([...encodeVarint((3n << 3n) | 0n), ...encodeVarint(BigInt(frame.service))]),
  );
  parts.push(
    new Uint8Array([...encodeVarint((4n << 3n) | 0n), ...encodeVarint(BigInt(frame.method))]),
  );
  for (const h of frame.headers) {
    parts.push(encodeLengthDelimited(5, encodePbbp2Header(h)));
  }
  if (frame.payloadEncoding) {
    parts.push(encodeLengthDelimited(6, enc.encode(frame.payloadEncoding)));
  }
  if (frame.payloadType) {
    parts.push(encodeLengthDelimited(7, enc.encode(frame.payloadType)));
  }
  if (frame.payload) {
    parts.push(encodeLengthDelimited(8, frame.payload));
  }
  if (frame.logIdNew) {
    parts.push(encodeLengthDelimited(9, enc.encode(frame.logIdNew)));
  }
  return concatBytes(parts);
}

function decodePbbp2Header(buf: Uint8Array): Pbbp2Header | null {
  const dec = new TextDecoder();
  let offset = 0;
  let key = "";
  let value = "";
  while (offset < buf.length) {
    const tagRes = readVarint(buf, offset);
    if (!tagRes) return null;
    offset = tagRes.nextOffset;
    const fieldNum = Number(tagRes.value >> 3n);
    const wireType = Number(tagRes.value & 7n);
    if (wireType !== 2) return null;
    const lenRes = readVarint(buf, offset);
    if (!lenRes) return null;
    const len = Number(lenRes.value);
    offset = lenRes.nextOffset;
    if (len < 0 || offset + len > buf.length) return null;
    const slice = buf.subarray(offset, offset + len);
    offset += len;
    if (fieldNum === 1) key = dec.decode(slice);
    else if (fieldNum === 2) value = dec.decode(slice);
  }
  return { key, value };
}

/** Decodes a Feishu official PBBP2 WebSocket binary protobuf Frame with strict bounds checks. */
export function decodePbbp2Frame(buf: Uint8Array): Pbbp2Frame | null {
  if (buf.byteLength === 0 || buf.byteLength > MAX_PBBP2_FRAME_BYTES) return null;
  const dec = new TextDecoder();
  let offset = 0;
  let seqId = 0n;
  let logId = 0n;
  let service = 0;
  let method = 0;
  const headers: Array<Pbbp2Header> = [];
  let payloadEncoding: string | undefined;
  let payloadType: string | undefined;
  let payload: Uint8Array | undefined;
  let logIdNew: string | undefined;

  while (offset < buf.length) {
    const tagRes = readVarint(buf, offset);
    if (!tagRes) return null;
    offset = tagRes.nextOffset;
    const fieldNum = Number(tagRes.value >> 3n);
    const wireType = Number(tagRes.value & 7n);
    if (wireType === 0) {
      const valRes = readVarint(buf, offset);
      if (!valRes) return null;
      offset = valRes.nextOffset;
      if (fieldNum === 1) seqId = valRes.value;
      else if (fieldNum === 2) logId = valRes.value;
      else if (fieldNum === 3) service = Number(valRes.value);
      else if (fieldNum === 4) method = Number(valRes.value);
    } else if (wireType === 2) {
      const lenRes = readVarint(buf, offset);
      if (!lenRes) return null;
      const len = Number(lenRes.value);
      offset = lenRes.nextOffset;
      if (len < 0 || offset + len > buf.length) return null;
      const slice = buf.subarray(offset, offset + len);
      offset += len;
      if (fieldNum === 5) {
        const header = decodePbbp2Header(slice);
        if (!header) return null;
        headers.push(header);
      } else if (fieldNum === 6) {
        payloadEncoding = dec.decode(slice);
      } else if (fieldNum === 7) {
        payloadType = dec.decode(slice);
      } else if (fieldNum === 8) {
        payload = slice;
      } else if (fieldNum === 9) {
        logIdNew = dec.decode(slice);
      }
    } else {
      return null;
    }
  }
  return {
    seqId,
    logId,
    service,
    method,
    headers,
    ...(payloadEncoding !== undefined ? { payloadEncoding } : {}),
    ...(payloadType !== undefined ? { payloadType } : {}),
    ...(payload !== undefined ? { payload } : {}),
    ...(logIdNew !== undefined ? { logIdNew } : {}),
  };
}

interface NormalizedFeishuConfig {
  readonly domain: "feishu" | "lark";
  readonly appId: string;
  readonly transportMode: "websocket" | "webhook";
  readonly autoConnect: boolean;
  readonly webhookRoute: string;
  readonly rateLimitPerMin: number;
  readonly appSecretRef: string;
  readonly verificationTokenRef: string;
  readonly encryptKeyRef: string;
  readonly allowedUserIds: ReadonlyArray<string>;
  readonly allowedGroupIds: ReadonlyArray<string>;
  readonly requireAtInGroup: boolean;
}

export interface FeishuStatusSnapshot {
  readonly pluginId: typeof FEISHU_PLUGIN_ID;
  readonly enabled: boolean;
  readonly domain: "feishu" | "lark";
  readonly appId: string;
  readonly botOpenId?: string | undefined;
  readonly transportMode: "websocket" | "webhook";
  readonly autoConnect: boolean;
  readonly webhookRoute: string;
  readonly rateLimitPerMin: number;
  readonly appSecretRef: string;
  readonly verificationTokenRef: string;
  readonly encryptKeyRef: string;
  readonly secretConfigured: boolean;
  readonly verificationTokenConfigured: boolean;
  readonly encryptKeyConfigured: boolean;
  readonly secretStoreAvailable: boolean;
  readonly allowedUserIds: ReadonlyArray<string>;
  readonly allowedGroupIds: ReadonlyArray<string>;
  readonly requireAtInGroup: boolean;
  readonly allowlistConfigured: boolean;
  readonly connectionState: "disconnected" | "connecting" | "connected" | "error";
  readonly lastError?: string | undefined;
  readonly activePairing: BotChannelPairingSummary | null;
  readonly recentActivity: ReadonlyArray<BotChannelActivityEntry>;
}

export interface FeishuChannelService {
  readonly syncConfig: (input: {
    readonly enabled: boolean;
    readonly channelConfig: Readonly<Record<string, unknown>>;
    readonly botsConfig: Readonly<Record<string, unknown>>;
  }) => Effect.Effect<void>;
  readonly getConfig: () => NormalizedFeishuConfig;
  readonly getStatus: () => Effect.Effect<FeishuStatusSnapshot>;
  readonly setSecrets: (input: {
    readonly appSecret?: string | undefined;
    readonly verificationToken?: string | undefined;
    readonly encryptKey?: string | undefined;
  }) => Effect.Effect<
    {
      readonly configured: boolean;
      readonly verificationTokenConfigured: boolean;
      readonly encryptKeyConfigured: boolean;
    },
    BotChannelError
  >;
  readonly clearSecrets: () => Effect.Effect<{ readonly configured: false }, BotChannelError>;
  readonly testConnection: () => Effect.Effect<{
    readonly ok: boolean;
    readonly url: string;
    readonly status?: number | undefined;
    readonly botName?: string | undefined;
    readonly botOpenId?: string | undefined;
    readonly error?: string | undefined;
  }>;
  readonly connect: () => Effect.Effect<{ readonly status: string }, BotChannelError>;
  readonly disconnect: () => Effect.Effect<{ readonly status: "disconnected" }>;
  readonly startPairing: (
    scope: "private" | "group",
  ) => Effect.Effect<BotChannelPairingInfo, BotChannelError>;
  readonly handleWebhook: (input: {
    readonly route: string;
    readonly rawBody: Buffer;
    readonly headers: Readonly<Record<string, string | undefined>>;
    readonly pluginEnabled: boolean;
  }) => Effect.Effect<OfficialChannelWebhookResult>;
  readonly sendReply: (input: {
    readonly chatType: "private" | "group";
    readonly targetId: string;
    readonly text: string;
  }) => Effect.Effect<{
    readonly ok: boolean;
    readonly status?: number | undefined;
    readonly error?: string | undefined;
  }>;
  readonly simulateInbound: (input: {
    readonly chatType: "private" | "group";
    readonly userId: string;
    readonly groupId?: string | undefined;
    readonly text: string;
    readonly mentionedBot?: boolean | undefined;
    readonly botId?: string | undefined;
    readonly waitForDispatch?: boolean | undefined;
  }) => Effect.Effect<
    {
      readonly accepted: boolean;
      readonly reason: string;
      readonly replyText?: string | undefined;
      readonly botId?: string | undefined;
      readonly threadId?: string | undefined;
      readonly dispatch?: BotsThreadDispatchOutcome | undefined;
    },
    BotChannelError
  >;
}

function normalizeFeishuConfig(raw: Readonly<Record<string, unknown>>): NormalizedFeishuConfig {
  return {
    domain: raw.domain === "lark" ? "lark" : "feishu",
    appId: typeof raw.appId === "string" ? raw.appId.trim() : "",
    transportMode: raw.transportMode === "webhook" ? "webhook" : "websocket",
    autoConnect: raw.autoConnect !== false,
    webhookRoute:
      typeof raw.webhookRoute === "string" && raw.webhookRoute.trim().length > 0
        ? raw.webhookRoute.trim()
        : "/api/plugins/builtin.channel-feishu/webhook",
    rateLimitPerMin:
      typeof raw.rateLimitPerMin === "number" && Number.isFinite(raw.rateLimitPerMin)
        ? Math.max(1, Math.min(600, Math.trunc(raw.rateLimitPerMin)))
        : 60,
    appSecretRef:
      typeof raw.appSecretRef === "string" && raw.appSecretRef.trim().length > 0
        ? raw.appSecretRef.trim()
        : "cobyte.feishu.app_secret",
    verificationTokenRef:
      typeof raw.verificationTokenRef === "string" && raw.verificationTokenRef.trim().length > 0
        ? raw.verificationTokenRef.trim()
        : "cobyte.feishu.verification_token",
    encryptKeyRef:
      typeof raw.encryptKeyRef === "string" && raw.encryptKeyRef.trim().length > 0
        ? raw.encryptKeyRef.trim()
        : "cobyte.feishu.encrypt_key",
    allowedUserIds: toStringArray(raw.allowedUserIds),
    allowedGroupIds: toStringArray(raw.allowedGroupIds),
    requireAtInGroup: raw.requireAtInGroup !== false,
  };
}

function decryptFeishuEventBody(encryptBase64: string, encryptKey: string): string | null {
  try {
    const key = NodeCrypto.createHash("sha256").update(encryptKey, "utf8").digest();
    const raw = Buffer.from(encryptBase64, "base64");
    if (raw.length < 32) return null;
    const iv = raw.subarray(0, 16);
    const cipherText = raw.subarray(16);
    const decipher = NodeCrypto.createDecipheriv("aes-256-cbc", key, iv);
    const decrypted = Buffer.concat([decipher.update(cipherText), decipher.final()]);
    return decrypted.toString("utf8");
  } catch {
    return null;
  }
}

type WsBinaryQueueItem =
  | { readonly kind: "open" }
  | { readonly kind: "binary"; readonly data: Uint8Array }
  | { readonly kind: "close" }
  | { readonly kind: "error"; readonly message: string };

/**
 * Runtime service for builtin.channel-feishu supporting Feishu CN and Lark International,
 * official PBBP2 WebSocket Long Connection (zero public IP), fail-closed Webhook callbacks,
 * tenant_access_token management, and exact bot open_id group mention detection.
 */
export const makeFeishuChannelService = Effect.fn("FeishuChannelService.make")(function* (
  deps: OfficialChannelBaseDeps,
) {
  const serviceScope = yield* Scope.Scope;
  const fetchFn = deps.fetchImpl ?? globalThis.fetch;
  const wsFactory = deps.webSocketFactory ?? defaultWebSocketFactory;

  let enabled = false;
  let config = normalizeFeishuConfig(PluginKernel.getDefaultPluginConfig(FEISHU_PLUGIN_ID));
  let botsReplyConfig = normalizeBotsReplyConfig(
    PluginKernel.getDefaultPluginConfig("builtin.bots-core"),
  );
  let connectionState: "disconnected" | "connecting" | "connected" | "error" = "disconnected";
  let lastError: string | undefined;
  let botOpenId: string | undefined;
  let cachedToken: { readonly token: string; readonly expiresAtMs: number } | undefined;
  let wsSupervisorFiber: Fiber.Fiber<void, never> | undefined;
  const replayTracker = createBoundedReplayTracker({ windowMs: REPLAY_CLOCK_SKEW_SEC * 1_000 });

  const appSecretSlot = createSecretSlot({
    pluginId: FEISHU_PLUGIN_ID,
    namespace: FEISHU_NAMESPACE,
    initialRef: config.appSecretRef,
    secretStore: deps.secretStore,
  });
  const verifyTokenSlot = createSecretSlot({
    pluginId: FEISHU_PLUGIN_ID,
    namespace: FEISHU_NAMESPACE,
    initialRef: config.verificationTokenRef,
    secretStore: deps.secretStore,
  });
  const encryptKeySlot = createSecretSlot({
    pluginId: FEISHU_PLUGIN_ID,
    namespace: FEISHU_NAMESPACE,
    initialRef: config.encryptKeyRef,
    secretStore: deps.secretStore,
  });
  yield* appSecretSlot.hydrate();
  yield* verifyTokenSlot.hydrate();
  yield* encryptKeySlot.hydrate();

  const router = yield* makeBotChannelRouter({
    pluginId: FEISHU_PLUGIN_ID,
    channelLabel: "Feishu / Lark",
    botsCore: deps.botsCore,
    getThreadBridge: deps.getThreadBridge,
    hasControlPlaneApproval: deps.hasControlPlaneApproval,
    bindAllowlist: deps.bindAllowlist,
    emitEvent: deps.emitEvent,
  });

  const apiHost = () => (config.domain === "lark" ? "open.larksuite.com" : "open.feishu.cn");
  const wsHost = () =>
    config.domain === "lark" ? "msg-frontier.larksuite.com" : "msg-frontier.feishu.cn";
  const apiBase = () => `https://${apiHost()}`;
  const activeSecrets = () => [
    appSecretSlot.getCached(),
    verifyTokenSlot.getCached(),
    encryptKeySlot.getCached(),
    cachedToken?.token,
  ];

  const getTenantToken = Effect.fn("FeishuChannelService.getTenantToken")(function* (
    forceRefresh = false,
  ) {
    const appSecret = appSecretSlot.getCached() ?? (yield* appSecretSlot.hydrate());
    if (!config.appId || !appSecret) {
      return yield* new BotChannelError({
        message: "Feishu/Lark requires both appId and appSecret in ServerSecretStore.",
      });
    }
    const nowMs = yield* Clock.currentTimeMillis;
    if (!forceRefresh && cachedToken && nowMs < cachedToken.expiresAtMs - 60_000) {
      return cachedToken.token;
    }
    const res = yield* fetchOfficialJson({
      kernel: deps.kernel,
      fetchFn,
      pluginId: FEISHU_PLUGIN_ID,
      url: `${apiBase()}/open-apis/auth/v3/tenant_access_token/internal`,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: encodeJsonPayload({ app_id: config.appId, app_secret: appSecret }),
      allowedHostPatterns: [apiHost()],
      requireDefaultPort: true,
      activeSecrets: activeSecrets(),
    });
    if (!res.ok) {
      return yield* new BotChannelError({ message: `Feishu token failed: ${res.error}` });
    }
    const obj =
      res.json && typeof res.json === "object" && !Array.isArray(res.json)
        ? (res.json as Record<string, unknown>)
        : {};
    if (obj.code !== 0 || typeof obj.tenant_access_token !== "string") {
      return yield* new BotChannelError({
        message: `Feishu token error (code=${String(obj.code ?? "unknown")})`,
      });
    }
    const expireSec = typeof obj.expire === "number" ? obj.expire : 7200;
    cachedToken = { token: obj.tenant_access_token, expiresAtMs: nowMs + expireSec * 1_000 };
    return obj.tenant_access_token;
  });

  const fetchBotInfo = Effect.fn("FeishuChannelService.fetchBotInfo")(function* (token: string) {
    const res = yield* fetchOfficialJson({
      kernel: deps.kernel,
      fetchFn,
      pluginId: FEISHU_PLUGIN_ID,
      url: `${apiBase()}/open-apis/bot/v3/info`,
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      allowedHostPatterns: [apiHost()],
      requireDefaultPort: true,
      activeSecrets: activeSecrets(),
    });
    if (!res.ok) return res;
    const obj =
      res.json && typeof res.json === "object" && !Array.isArray(res.json)
        ? (res.json as {
            readonly code?: number;
            readonly msg?: string;
            readonly bot?: { readonly open_id?: string; readonly app_name?: string };
          })
        : {};
    if (typeof obj.code === "number" && obj.code !== 0) {
      if (obj.code === 99991663 || obj.code === 99991668 || obj.code === 99991661) {
        cachedToken = undefined;
      }
      return {
        ok: false as const,
        auditUrl: res.auditUrl,
        status: res.status,
        error: `Feishu bot/v3/info error ${obj.code}: ${obj.msg ?? "unknown"}`,
      };
    }
    if (typeof obj.bot?.open_id === "string" && obj.bot.open_id.trim().length > 0) {
      botOpenId = obj.bot.open_id.trim();
    }
    return {
      ok: true as const,
      auditUrl: res.auditUrl,
      status: res.status,
      botName: obj.bot?.app_name,
      botOpenId,
    };
  });

  const sendReply: FeishuChannelService["sendReply"] = Effect.fn("FeishuChannelService.sendReply")(
    function* (input) {
      const targetId = input.targetId.trim();
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(targetId)) {
        return { ok: false as const, error: "Invalid Feishu target ID." };
      }
      const content = truncateReply(input.text, botsReplyConfig.replyMaxChars);
      if (!content) return { ok: false as const, error: "Outbound reply cannot be empty." };
      const tokenRes = yield* getTenantToken().pipe(Effect.result);
      if (tokenRes._tag === "Failure") {
        return { ok: false as const, error: tokenRes.failure.message };
      }
      const receiveIdType = input.chatType === "group" ? "chat_id" : "open_id";
      const res = yield* fetchOfficialJson({
        kernel: deps.kernel,
        fetchFn,
        pluginId: FEISHU_PLUGIN_ID,
        url: `${apiBase()}/open-apis/im/v1/messages?receive_id_type=${receiveIdType}`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokenRes.success}`,
        },
        body: encodeJsonPayload({
          receive_id: targetId,
          msg_type: "text",
          content: encodeJsonPayload({ text: content }),
        }),
        allowedHostPatterns: [apiHost()],
        requireDefaultPort: true,
        activeSecrets: activeSecrets(),
      });
      const resObj =
        res.ok && res.json && typeof res.json === "object" && !Array.isArray(res.json)
          ? (res.json as { readonly code?: number; readonly msg?: string })
          : {};
      const vendorFailed = res.ok && typeof resObj.code === "number" && resObj.code !== 0;
      if (
        res.status === 401 ||
        resObj.code === 99991663 ||
        resObj.code === 99991668 ||
        resObj.code === 99991661
      ) {
        cachedToken = undefined;
      }
      const effectiveOk = res.ok && !vendorFailed;
      const errorMsg = vendorFailed
        ? `Feishu API error ${resObj.code}: ${resObj.msg ?? "rejected"}`
        : res.ok
          ? undefined
          : res.error;
      yield* router.recordActivity(
        {
          direction: "outbound",
          kind: "im-message",
          summary: effectiveOk
            ? `Sent Feishu ${input.chatType} reply (${content.length} chars)`
            : `Feishu reply failed: ${errorMsg}`,
          ok: effectiveOk,
          chatType: input.chatType,
          ...(input.chatType === "group" ? { groupId: targetId } : { senderId: targetId }),
        },
        activeSecrets(),
      );
      return effectiveOk
        ? { ok: true as const, status: res.status }
        : {
            ok: false as const,
            ...(res.status !== undefined ? { status: res.status } : {}),
            error: errorMsg,
          };
    },
  );

  const handleFeishuEventPayload = Effect.fn("FeishuChannelService.handleFeishuEventPayload")(
    function* (payload: Record<string, unknown>) {
      const header =
        payload.header && typeof payload.header === "object" && !Array.isArray(payload.header)
          ? (payload.header as Record<string, unknown>)
          : {};
      if (header.event_type !== "im.message.receive_v1") return;
      const event =
        payload.event && typeof payload.event === "object" && !Array.isArray(payload.event)
          ? (payload.event as Record<string, unknown>)
          : {};
      const sender =
        event.sender && typeof event.sender === "object" && !Array.isArray(event.sender)
          ? (event.sender as {
              readonly sender_id?: { readonly open_id?: string; readonly user_id?: string };
            })
          : {};
      const message =
        event.message && typeof event.message === "object" && !Array.isArray(event.message)
          ? (event.message as Record<string, unknown>)
          : {};
      const senderId = (sender.sender_id?.open_id ?? sender.sender_id?.user_id ?? "").trim();
      const chatTypeRaw = typeof message.chat_type === "string" ? message.chat_type : "";
      const chatType: "private" | "group" | null =
        chatTypeRaw === "p2p" ? "private" : chatTypeRaw === "group" ? "group" : null;
      const chatId = typeof message.chat_id === "string" ? message.chat_id.trim() : "";
      if (!senderId || !chatType) return;
      if (chatType === "group" && !chatId) return;

      let text = "";
      if (typeof message.content === "string") {
        const parsedContent = parseJsonSafe(message.content);
        if (
          parsedContent.ok &&
          parsedContent.value &&
          typeof parsedContent.value === "object" &&
          typeof (parsedContent.value as { readonly text?: unknown }).text === "string"
        ) {
          text = (parsedContent.value as { readonly text: string }).text;
        }
      }

      let mentionedBot = chatType === "private";
      if (
        chatType === "group" &&
        !botOpenId &&
        Array.isArray(message.mentions) &&
        message.mentions.length > 0
      ) {
        const tokRes = yield* getTenantToken().pipe(Effect.result);
        if (tokRes._tag === "Success") {
          yield* fetchBotInfo(tokRes.success).pipe(Effect.ignore);
        }
      }
      if (Array.isArray(message.mentions)) {
        for (const m of message.mentions) {
          if (!m || typeof m !== "object") continue;
          const item = m as {
            readonly key?: unknown;
            readonly id?: { readonly open_id?: unknown };
          };
          const mOpenId = typeof item.id?.open_id === "string" ? item.id.open_id.trim() : "";
          const mKey = typeof item.key === "string" ? item.key : "";
          // Fail-closed: only treat an @mention as addressing this bot when botOpenId is known and matches exactly.
          if (botOpenId && mOpenId === botOpenId) {
            mentionedBot = true;
            if (mKey) text = text.replaceAll(mKey, " ");
          }
        }
      }
      text = text.replace(/\s+/g, " ").trim();
      if (/^@bot(?:\s|$)/i.test(text)) {
        mentionedBot = true;
        text = text.replace(/^@bot\s*/i, "").trim();
      }

      const targetId = chatType === "group" ? chatId : senderId;
      yield* router.routeInbound({
        msg: {
          chatType,
          senderId,
          ...(chatType === "group" ? { groupId: chatId } : {}),
          text,
          mentionedBot,
          messageId: typeof message.message_id === "string" ? message.message_id : undefined,
        },
        allowlist: {
          allowedUserIds: config.allowedUserIds,
          allowedGroupIds: config.allowedGroupIds,
          requireAtInGroup: config.requireAtInGroup,
        },
        botsConfig: botsReplyConfig,
        enforceAllowlist: true,
        deliverReply: (replyText) =>
          sendReply({ chatType, targetId, text: replyText }).pipe(Effect.asVoid),
      });
    },
  );

  const stopWsLoop = Effect.fn("FeishuChannelService.stopWsLoop")(function* () {
    const fiber = wsSupervisorFiber;
    wsSupervisorFiber = undefined;
    if (fiber) {
      yield* Fiber.interrupt(fiber);
    }
    connectionState = "disconnected";
  });

  const runSingleWsSession = Effect.fn("FeishuChannelService.runSingleWsSession")(function* () {
    connectionState = "connecting";
    lastError = undefined;
    const appSecret = appSecretSlot.getCached() ?? (yield* appSecretSlot.hydrate());
    if (!config.appId || !appSecret) {
      connectionState = "error";
      lastError = "Missing Feishu AppID or AppSecret.";
      return;
    }
    // Best-effort refresh bot open_id for exact group @bot matching.
    const tokRes = yield* getTenantToken().pipe(Effect.result);
    if (tokRes._tag === "Success") {
      yield* fetchBotInfo(tokRes.success).pipe(Effect.ignore);
    }

    const epRes = yield* fetchOfficialJson({
      kernel: deps.kernel,
      fetchFn,
      pluginId: FEISHU_PLUGIN_ID,
      url: `${apiBase()}/callback/ws/endpoint`,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: encodeJsonPayload({ AppID: config.appId, AppSecret: appSecret }),
      allowedHostPatterns: [apiHost()],
      requireDefaultPort: true,
      activeSecrets: activeSecrets(),
    });
    if (!epRes.ok) {
      connectionState = "error";
      lastError = `Feishu /callback/ws/endpoint failed: ${epRes.error}`;
      return;
    }
    const epObj =
      epRes.json && typeof epRes.json === "object" && !Array.isArray(epRes.json)
        ? (epRes.json as {
            readonly code?: number;
            readonly data?: {
              readonly URL?: string;
              readonly ClientConfig?: { readonly PingInterval?: number };
            };
          })
        : {};
    const wsUrl = epObj.data?.URL?.trim() ?? "";
    const wsAudit = yield* auditOfficialOutboundUrl({
      kernel: deps.kernel,
      pluginId: FEISHU_PLUGIN_ID,
      url: wsUrl,
      method: "WS",
      allowedProtocols: ["wss:"],
      allowedHostPatterns: [wsHost()],
      requireDefaultPort: true,
      activeSecrets: activeSecrets(),
    });
    if (!wsAudit.ok) {
      connectionState = "error";
      lastError = wsAudit.error;
      return;
    }

    const pingIntervalMs = Math.max(
      10_000,
      Math.min(300_000, Number(epObj.data?.ClientConfig?.PingInterval ?? 120) * 1_000),
    );
    const inbox = yield* Queue.bounded<WsBinaryQueueItem>(256);
    const ws = safeCreateWebSocket(wsFactory, wsAudit.url);
    if (!ws) {
      connectionState = "error";
      lastError = "Failed to initialize Feishu Long Connection WebSocket.";
      return;
    }
    ws.binaryType = "arraybuffer";
    ws.onopen = () => Queue.offerUnsafe(inbox, { kind: "open" });
    ws.onmessage = (ev) => {
      if (ev.data instanceof Uint8Array) {
        Queue.offerUnsafe(inbox, { kind: "binary", data: ev.data });
      } else if (ev.data instanceof ArrayBuffer) {
        Queue.offerUnsafe(inbox, { kind: "binary", data: new Uint8Array(ev.data) });
      } else if (typeof ev.data === "string") {
        Queue.offerUnsafe(inbox, { kind: "binary", data: new TextEncoder().encode(ev.data) });
      }
    };
    ws.onclose = () => Queue.offerUnsafe(inbox, { kind: "close" });
    ws.onerror = () => Queue.offerUnsafe(inbox, { kind: "error", message: "Feishu WS error" });

    let pingFiber: Fiber.Fiber<void, never> | undefined;

    yield* Effect.ensuring(
      Effect.gen(function* () {
        let running = true;
        let pingSeq = 1n;
        while (running) {
          const item = yield* Queue.take(inbox);
          if (item.kind === "open") {
            connectionState = "connected";
            lastError = undefined;
            yield* router.recordActivity({
              direction: "diagnostic",
              kind: "ws-connected",
              summary: `Feishu/Lark Long Connection active (${config.domain})`,
              ok: true,
            });
            pingFiber = yield* Effect.forkChild(
              Effect.forever(
                Effect.gen(function* () {
                  yield* Effect.sleep(Duration.millis(pingIntervalMs));
                  if (ws.readyState === 1) {
                    const pingFrame = encodePbbp2Frame({
                      seqId: pingSeq,
                      logId: pingSeq,
                      service: 0,
                      method: 0,
                      headers: [{ key: "type", value: "ping" }],
                    });
                    pingSeq += 1n;
                    safeWebSocketSend(ws, pingFrame);
                  }
                }),
              ).pipe(Effect.ignore),
            );
            continue;
          }
          if (item.kind === "close") {
            running = false;
            break;
          }
          if (item.kind === "error") {
            lastError = item.message;
            continue;
          }
          const frame = decodePbbp2Frame(item.data);
          if (!frame) continue;
          const headerType =
            frame.headers.find((h) => h.key.toLowerCase() === "type")?.value.toLowerCase() ?? "";

          if (frame.method === 0 && headerType === "ping") {
            safeWebSocketSend(
              ws,
              encodePbbp2Frame({
                seqId: frame.seqId,
                logId: frame.logId,
                service: frame.service,
                method: 0,
                headers: [{ key: "type", value: "pong" }],
              }),
            );
            continue;
          }

          if (frame.method === 1 && headerType === "event" && frame.payload) {
            // ACK immediately within 3s per Feishu official spec.
            const ackPayload = new TextEncoder().encode(encodeJsonPayload({ code: 200 }));
            safeWebSocketSend(
              ws,
              encodePbbp2Frame({
                seqId: frame.seqId,
                logId: frame.logId,
                service: frame.service,
                method: frame.method,
                headers: [...frame.headers, { key: "biz_rt", value: "1" }],
                payloadType: "application/json",
                payload: ackPayload,
              }),
            );
            const rawJson = new TextDecoder().decode(frame.payload);
            const parsed = parseJsonSafe(rawJson);
            if (
              parsed.ok &&
              parsed.value &&
              typeof parsed.value === "object" &&
              !Array.isArray(parsed.value)
            ) {
              const eventObj = parsed.value as Record<string, unknown>;
              const headerObj =
                eventObj.header && typeof eventObj.header === "object"
                  ? (eventObj.header as { readonly event_id?: unknown })
                  : {};
              const eventId =
                typeof headerObj.event_id === "string" ? headerObj.event_id.trim() : "";
              const nowMs = yield* Clock.currentTimeMillis;
              if (!eventId || replayTracker.checkAndRecord(`feishu:${eventId}`, nowMs)) {
                yield* Effect.forkIn(
                  handleFeishuEventPayload(eventObj).pipe(Effect.ignore),
                  serviceScope,
                );
              }
            }
          }
        }
      }),
      Effect.gen(function* () {
        if (pingFiber) yield* Fiber.interrupt(pingFiber);
        yield* Effect.sync(() => {
          try {
            ws.close(1000, "shutdown");
          } catch {
            // Ignore teardown error.
          }
        });
      }),
    );
  });

  const startWsLoop = Effect.fn("FeishuChannelService.startWsLoop")(function* () {
    yield* stopWsLoop();
    wsSupervisorFiber = yield* Effect.forkIn(
      Effect.gen(function* () {
        let attempt = 0;
        while (enabled && config.transportMode === "websocket") {
          yield* runSingleWsSession().pipe(Effect.ignore);
          if (!enabled || config.transportMode !== "websocket") break;
          const delayMs =
            RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)] ?? 30_000;
          attempt += 1;
          yield* Effect.sleep(Duration.millis(delayMs));
        }
        connectionState = "disconnected";
      }),
      serviceScope,
    );
  });

  const syncConfig: FeishuChannelService["syncConfig"] = Effect.fn(
    "FeishuChannelService.syncConfig",
  )(function* (input) {
    const prevEnabled = enabled;
    const prev = config;
    enabled = input.enabled;
    config = normalizeFeishuConfig(input.channelConfig);
    botsReplyConfig = normalizeBotsReplyConfig(input.botsConfig);
    if (prev.appSecretRef !== config.appSecretRef) {
      yield* appSecretSlot.setSecretRef(config.appSecretRef);
      cachedToken = undefined;
    }
    if (prev.verificationTokenRef !== config.verificationTokenRef) {
      yield* verifyTokenSlot.setSecretRef(config.verificationTokenRef);
    }
    if (prev.encryptKeyRef !== config.encryptKeyRef) {
      yield* encryptKeySlot.setSecretRef(config.encryptKeyRef);
    }
    if (!enabled) {
      yield* router.clearPairing();
      yield* stopWsLoop();
      return;
    }
    if (config.transportMode !== "websocket") {
      yield* stopWsLoop();
      return;
    }
    const transportChanged =
      !prevEnabled ||
      prev.domain !== config.domain ||
      prev.appId !== config.appId ||
      prev.transportMode !== config.transportMode ||
      prev.appSecretRef !== config.appSecretRef;
    const hasCreds = Boolean(config.appId && appSecretSlot.getCached());
    if (
      deps.autoStartChannels !== false &&
      config.autoConnect &&
      hasCreds &&
      (transportChanged || !wsSupervisorFiber)
    ) {
      yield* startWsLoop();
    } else if ((!config.autoConnect || !hasCreds) && wsSupervisorFiber) {
      yield* stopWsLoop();
    }
  });

  const setSecrets: FeishuChannelService["setSecrets"] = Effect.fn(
    "FeishuChannelService.setSecrets",
  )(function* (input) {
    let changed = false;
    if (typeof input.appSecret === "string" && input.appSecret.trim().length > 0) {
      yield* appSecretSlot.setSecret(input.appSecret);
      cachedToken = undefined;
      changed = true;
    }
    if (typeof input.verificationToken === "string" && input.verificationToken.trim().length > 0) {
      yield* verifyTokenSlot.setSecret(input.verificationToken);
      changed = true;
    }
    if (typeof input.encryptKey === "string" && input.encryptKey.trim().length > 0) {
      yield* encryptKeySlot.setSecret(input.encryptKey);
      changed = true;
    }
    if (!changed) {
      return yield* new BotChannelError({
        message: "Provide at least one secret (appSecret, verificationToken, or encryptKey).",
      });
    }
    yield* router.recordActivity({
      direction: "diagnostic",
      kind: "secret-updated",
      summary: "Updated Feishu/Lark secrets in ServerSecretStore",
      ok: true,
    });
    return {
      configured: appSecretSlot.getCached() !== undefined,
      verificationTokenConfigured: verifyTokenSlot.getCached() !== undefined,
      encryptKeyConfigured: encryptKeySlot.getCached() !== undefined,
    };
  });

  const clearSecrets: FeishuChannelService["clearSecrets"] = Effect.fn(
    "FeishuChannelService.clearSecrets",
  )(function* () {
    yield* appSecretSlot.clearSecret();
    yield* verifyTokenSlot.clearSecret();
    yield* encryptKeySlot.clearSecret();
    cachedToken = undefined;
    yield* stopWsLoop();
    yield* router.recordActivity({
      direction: "diagnostic",
      kind: "secret-cleared",
      summary: "Cleared Feishu/Lark secrets from ServerSecretStore",
      ok: true,
    });
    return { configured: false as const };
  });

  const testConnection: FeishuChannelService["testConnection"] = Effect.fn(
    "FeishuChannelService.testConnection",
  )(function* () {
    const tokenRes = yield* getTenantToken(true).pipe(Effect.result);
    if (tokenRes._tag === "Failure") {
      yield* router.recordActivity(
        {
          direction: "diagnostic",
          kind: "connection-test",
          summary: `Feishu auth failed: ${tokenRes.failure.message}`,
          ok: false,
        },
        activeSecrets(),
      );
      return {
        ok: false,
        url: `${apiBase()}/open-apis/auth/v3/tenant_access_token/internal`,
        error: sanitizeChannelText(tokenRes.failure.message, activeSecrets()),
      };
    }
    const infoRes = yield* fetchBotInfo(tokenRes.success);
    yield* router.recordActivity(
      {
        direction: "diagnostic",
        kind: "connection-test",
        summary: infoRes.ok
          ? `Feishu /bot/v3/info reachable (${infoRes.botName ?? "bot"})`
          : `Feishu /bot/v3/info failed: ${infoRes.error}`,
        ok: infoRes.ok,
      },
      activeSecrets(),
    );
    return infoRes.ok
      ? {
          ok: true,
          url: infoRes.auditUrl,
          status: infoRes.status,
          ...(infoRes.botName ? { botName: infoRes.botName } : {}),
          ...(infoRes.botOpenId ? { botOpenId: infoRes.botOpenId } : {}),
        }
      : {
          ok: false,
          url: infoRes.auditUrl,
          ...(infoRes.status !== undefined ? { status: infoRes.status } : {}),
          error: infoRes.error,
        };
  });

  const handleWebhook: FeishuChannelService["handleWebhook"] = Effect.fn(
    "FeishuChannelService.handleWebhook",
  )(function* (input) {
    if (!input.pluginEnabled || config.transportMode !== "webhook") {
      return {
        status: 503 as const,
        body: { ok: false, error: "webhook_mode_disabled" },
        headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
      };
    }
    const verifyToken = verifyTokenSlot.getCached() ?? (yield* verifyTokenSlot.hydrate());
    if (!verifyToken) {
      // Fail-closed: never accept Feishu webhooks without verificationToken in ServerSecretStore.
      return {
        status: 503 as const,
        body: { ok: false, error: "webhook_secret_unconfigured" },
        headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
      };
    }

    const encryptKey = encryptKeySlot.getCached() ?? (yield* encryptKeySlot.hydrate());
    const nowMs = yield* Clock.currentTimeMillis;
    let parsedRaw = parseJsonSafe(input.rawBody.toString("utf8"));
    if (
      !parsedRaw.ok ||
      !parsedRaw.value ||
      typeof parsedRaw.value !== "object" ||
      Array.isArray(parsedRaw.value)
    ) {
      return {
        status: 400 as const,
        body: { ok: false, error: "invalid_json" },
        headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
      };
    }
    let obj = parsedRaw.value as Record<string, unknown>;

    if (encryptKey && typeof obj.encrypt !== "string") {
      // Fail-closed: prevent plaintext downgrade when encryptKey is configured.
      return {
        status: 403 as const,
        body: { ok: false, error: "encrypted_payload_required" },
        headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
      };
    }

    if (typeof obj.encrypt === "string") {
      if (!encryptKey) {
        return {
          status: 503 as const,
          body: { ok: false, error: "encrypt_key_unconfigured" },
          headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
        };
      }
      const ts = (input.headers["x-lark-request-timestamp"] ?? "").trim();
      const nonce = (input.headers["x-lark-request-nonce"] ?? "").trim();
      const sig = (input.headers["x-lark-signature"] ?? "").trim().toLowerCase();
      if (!ts || !nonce || !sig || !/^\d{9,13}$/.test(ts)) {
        return {
          status: 403 as const,
          body: { ok: false, error: "missing_lark_signature" },
          headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
        };
      }
      const parsedTs = Number.parseInt(ts, 10);
      const tsMs = parsedTs > 10_000_000_000 ? parsedTs : parsedTs * 1_000;
      if (Math.abs(nowMs - tsMs) > REPLAY_CLOCK_SKEW_SEC * 1_000) {
        return {
          status: 409 as const,
          body: { ok: false, error: "request_timestamp_expired" },
          headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
        };
      }
      const expectedSig = NodeCrypto.createHash("sha256")
        .update(ts)
        .update(nonce)
        .update(encryptKey)
        .update(input.rawBody)
        .digest("hex");
      if (!timingSafeEqualStrings(sig, expectedSig)) {
        return {
          status: 403 as const,
          body: { ok: false, error: "invalid_lark_signature" },
          headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
        };
      }
      const plain = decryptFeishuEventBody(obj.encrypt, encryptKey);
      if (!plain) {
        return {
          status: 403 as const,
          body: { ok: false, error: "decrypt_failed" },
          headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
        };
      }
      parsedRaw = parseJsonSafe(plain);
      if (!parsedRaw.ok || !parsedRaw.value || typeof parsedRaw.value !== "object") {
        return {
          status: 400 as const,
          body: { ok: false, error: "invalid_decrypted_json" },
          headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
        };
      }
      obj = parsedRaw.value as Record<string, unknown>;
    }

    if (obj.type === "url_verification") {
      const provided = typeof obj.token === "string" ? obj.token : "";
      if (!timingSafeEqualStrings(provided, verifyToken)) {
        return {
          status: 403 as const,
          body: { ok: false, error: "invalid_verification_token" },
          headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
        };
      }
      const challenge = typeof obj.challenge === "string" ? obj.challenge : "";
      return {
        status: 200 as const,
        body: { challenge },
        headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
      };
    }

    const header =
      obj.header && typeof obj.header === "object" && !Array.isArray(obj.header)
        ? (obj.header as Record<string, unknown>)
        : {};
    const tokenInPayload =
      typeof header.token === "string"
        ? header.token
        : typeof obj.token === "string"
          ? obj.token
          : "";
    if (!timingSafeEqualStrings(tokenInPayload, verifyToken)) {
      return {
        status: 403 as const,
        body: { ok: false, error: "invalid_verification_token" },
        headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
      };
    }
    if (config.appId && (typeof header.app_id !== "string" || header.app_id !== config.appId)) {
      return {
        status: 403 as const,
        body: { ok: false, error: "app_id_mismatch" },
        headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
      };
    }
    if (typeof header.create_time !== "string" || !/^\d{9,13}$/.test(header.create_time)) {
      return {
        status: 400 as const,
        body: { ok: false, error: "missing_event_timestamp" },
        headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
      };
    }
    const rawTime = Number.parseInt(header.create_time, 10);
    const timeMs = rawTime > 10_000_000_000 ? rawTime : rawTime * 1_000;
    if (Math.abs(nowMs - timeMs) > REPLAY_CLOCK_SKEW_SEC * 1_000) {
      return {
        status: 409 as const,
        body: { ok: false, error: "event_timestamp_expired" },
        headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
      };
    }
    const eventId =
      typeof header.event_id === "string" && header.event_id.trim().length > 0
        ? `feishu:${header.event_id.trim()}`
        : NodeCrypto.createHash("sha256").update(input.rawBody).digest("hex");
    if (!replayTracker.checkAndRecord(eventId, nowMs)) {
      return {
        status: 409 as const,
        body: { ok: false, error: "replay_duplicate_event" },
        headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
      };
    }

    yield* Effect.forkIn(handleFeishuEventPayload(obj).pipe(Effect.ignore), serviceScope);
    return {
      status: 200 as const,
      body: { ok: true },
      headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
    };
  });

  const connect: FeishuChannelService["connect"] = Effect.fn("FeishuChannelService.connect")(
    function* () {
      if (!enabled) {
        return yield* new BotChannelError({
          message: "Enable builtin.channel-feishu before connecting.",
        });
      }
      if (config.transportMode !== "websocket") {
        return yield* new BotChannelError({
          message: 'Feishu transportMode is "webhook"; switch to "websocket" to connect.',
        });
      }
      const secret = appSecretSlot.getCached() ?? (yield* appSecretSlot.hydrate());
      if (!config.appId || !secret) {
        return yield* new BotChannelError({
          message: "Configure AppID and AppSecret before connecting Feishu/Lark.",
        });
      }
      yield* startWsLoop();
      return { status: "connecting" };
    },
  );

  const disconnect: FeishuChannelService["disconnect"] = Effect.fn(
    "FeishuChannelService.disconnect",
  )(function* () {
    yield* stopWsLoop();
    return { status: "disconnected" as const };
  });

  const simulateInbound: FeishuChannelService["simulateInbound"] = Effect.fn(
    "FeishuChannelService.simulateInbound",
  )(function* (input) {
    const senderId = input.userId.trim();
    if (!senderId) {
      return yield* new BotChannelError({ message: "simulateInbound requires userId." });
    }
    const groupId = input.chatType === "group" ? input.groupId?.trim() : undefined;
    const outcome = yield* router.routeInbound({
      msg: {
        chatType: input.chatType,
        senderId,
        ...(groupId ? { groupId } : {}),
        text: input.text.trim(),
        mentionedBot: input.mentionedBot ?? input.chatType === "group",
        botId: input.botId,
      },
      allowlist: {
        allowedUserIds: config.allowedUserIds,
        allowedGroupIds: config.allowedGroupIds,
        requireAtInGroup: config.requireAtInGroup,
      },
      botsConfig: botsReplyConfig,
      enforceAllowlist: false,
      waitForDispatch: input.waitForDispatch !== false,
      deliverReply: () => Effect.void,
    });
    return {
      accepted: outcome.accepted,
      reason: outcome.reason,
      ...(outcome.replyText !== undefined ? { replyText: outcome.replyText } : {}),
      ...(outcome.botId !== undefined ? { botId: outcome.botId } : {}),
      ...(outcome.threadId !== undefined ? { threadId: outcome.threadId } : {}),
      ...(outcome.dispatch !== undefined ? { dispatch: outcome.dispatch } : {}),
    };
  });

  const getStatus: FeishuChannelService["getStatus"] = Effect.fn("FeishuChannelService.getStatus")(
    function* () {
      if (!appSecretSlot.getCached() && deps.secretStore) yield* appSecretSlot.hydrate();
      if (!verifyTokenSlot.getCached() && deps.secretStore) yield* verifyTokenSlot.hydrate();
      if (!encryptKeySlot.getCached() && deps.secretStore) yield* encryptKeySlot.hydrate();
      const activePairing = yield* router.getActivePairing();
      return {
        pluginId: FEISHU_PLUGIN_ID,
        enabled,
        domain: config.domain,
        appId: config.appId,
        ...(botOpenId ? { botOpenId } : {}),
        transportMode: config.transportMode,
        autoConnect: config.autoConnect,
        webhookRoute: config.webhookRoute,
        rateLimitPerMin: config.rateLimitPerMin,
        appSecretRef: config.appSecretRef,
        verificationTokenRef: config.verificationTokenRef,
        encryptKeyRef: config.encryptKeyRef,
        secretConfigured: appSecretSlot.getCached() !== undefined,
        verificationTokenConfigured: verifyTokenSlot.getCached() !== undefined,
        encryptKeyConfigured: encryptKeySlot.getCached() !== undefined,
        secretStoreAvailable: deps.secretStore !== undefined,
        allowedUserIds: [...config.allowedUserIds],
        allowedGroupIds: [...config.allowedGroupIds],
        requireAtInGroup: config.requireAtInGroup,
        allowlistConfigured: config.allowedUserIds.length > 0,
        connectionState,
        ...(lastError ? { lastError: sanitizeChannelText(lastError, activeSecrets()) } : {}),
        activePairing,
        recentActivity: router.getRecentActivity(30),
      };
    },
  );

  return {
    syncConfig,
    getConfig: () => config,
    getStatus,
    setSecrets,
    clearSecrets,
    testConnection,
    connect,
    disconnect,
    startPairing: (scope) => router.startPairing(scope),
    handleWebhook,
    sendReply,
    simulateInbound,
  } satisfies FeishuChannelService;
});
