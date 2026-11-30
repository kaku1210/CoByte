// @effect-diagnostics nodeBuiltinImport:off -- WeCom official SHA-1 signature and AES-256-CBC 32-byte PKCS#7 decryption use node:crypto.
import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";

import * as PluginKernel from "@cobyte/plugin-kernel";
import {
  BotChannelError,
  encodeJsonPayload,
  fetchOfficialJson,
  makeBotChannelRouter,
  normalizeBotsReplyConfig,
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
  OFFICIAL_WEBHOOK_SECURITY_HEADERS,
  type OfficialChannelBaseDeps,
  type OfficialChannelWebhookResult,
} from "./OfficialChannelCommon.ts";

export const WECOM_PLUGIN_ID = "builtin.channel-wecom";
const WECOM_NAMESPACE = "cobyte.wecom";
const WECOM_API_BASE = "https://qyapi.weixin.qq.com";
const WECOM_ENCODING_AES_KEY_RE = /^[A-Za-z0-9+/]{43}$/;
const REPLAY_CLOCK_SKEW_SEC = 300;
const MAX_ECHOSTR_BYTES = 4096;

interface NormalizedWeComConfig {
  readonly corpId: string;
  readonly agentId: string;
  readonly apiBaseUrl: "https://qyapi.weixin.qq.com";
  readonly webhookRoute: string;
  readonly rateLimitPerMin: number;
  readonly corpSecretRef: string;
  readonly callbackTokenRef: string;
  readonly encodingAesKeyRef: string;
  readonly allowedUserIds: ReadonlyArray<string>;
}

export interface WeComStatusSnapshot {
  readonly pluginId: typeof WECOM_PLUGIN_ID;
  readonly enabled: boolean;
  readonly corpId: string;
  readonly agentId: string;
  readonly apiBaseUrl: "https://qyapi.weixin.qq.com";
  readonly webhookRoute: string;
  readonly rateLimitPerMin: number;
  readonly corpSecretRef: string;
  readonly callbackTokenRef: string;
  readonly encodingAesKeyRef: string;
  readonly secretConfigured: boolean;
  readonly callbackReady: boolean;
  readonly secretStoreAvailable: boolean;
  readonly allowedUserIds: ReadonlyArray<string>;
  readonly allowlistConfigured: boolean;
  readonly activePairing: BotChannelPairingSummary | null;
  readonly recentActivity: ReadonlyArray<BotChannelActivityEntry>;
}

export interface WeComChannelService {
  readonly syncConfig: (input: {
    readonly enabled: boolean;
    readonly channelConfig: Readonly<Record<string, unknown>>;
    readonly botsConfig: Readonly<Record<string, unknown>>;
  }) => Effect.Effect<void>;
  readonly getConfig: () => NormalizedWeComConfig;
  readonly getStatus: () => Effect.Effect<WeComStatusSnapshot>;
  readonly setSecrets: (input: {
    readonly corpSecret?: string | undefined;
    readonly callbackToken?: string | undefined;
    readonly encodingAesKey?: string | undefined;
  }) => Effect.Effect<
    {
      readonly configured: boolean;
      readonly callbackReady: boolean;
    },
    BotChannelError
  >;
  readonly clearSecrets: () => Effect.Effect<{ readonly configured: false }, BotChannelError>;
  readonly testConnection: () => Effect.Effect<{
    readonly ok: boolean;
    readonly url: string;
    readonly status?: number | undefined;
    readonly expiresInSec?: number | undefined;
    readonly error?: string | undefined;
  }>;
  readonly startPairing: (
    scope: "private" | "group",
  ) => Effect.Effect<BotChannelPairingInfo, BotChannelError>;
  readonly handleWebhook: (input: {
    readonly method: "GET" | "POST";
    readonly route: string;
    readonly query: URLSearchParams;
    readonly rawBody: Buffer;
    readonly pluginEnabled: boolean;
  }) => Effect.Effect<OfficialChannelWebhookResult>;
  readonly sendReply: (input: {
    readonly targetId: string;
    readonly text: string;
  }) => Effect.Effect<{
    readonly ok: boolean;
    readonly status?: number | undefined;
    readonly error?: string | undefined;
  }>;
  readonly simulateInbound: (input: {
    readonly userId: string;
    readonly text: string;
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

function normalizeWeComConfig(raw: Readonly<Record<string, unknown>>): NormalizedWeComConfig {
  return {
    corpId: typeof raw.corpId === "string" ? raw.corpId.trim() : "",
    agentId: typeof raw.agentId === "string" ? raw.agentId.trim() : "",
    apiBaseUrl: WECOM_API_BASE,
    webhookRoute:
      typeof raw.webhookRoute === "string" && raw.webhookRoute.trim().length > 0
        ? raw.webhookRoute.trim()
        : "/api/plugins/builtin.channel-wecom/webhook",
    rateLimitPerMin:
      typeof raw.rateLimitPerMin === "number" && Number.isFinite(raw.rateLimitPerMin)
        ? Math.max(1, Math.min(600, Math.trunc(raw.rateLimitPerMin)))
        : 60,
    corpSecretRef:
      typeof raw.corpSecretRef === "string" && raw.corpSecretRef.trim().length > 0
        ? raw.corpSecretRef.trim()
        : "cobyte.wecom.corp_secret",
    callbackTokenRef:
      typeof raw.callbackTokenRef === "string" && raw.callbackTokenRef.trim().length > 0
        ? raw.callbackTokenRef.trim()
        : "cobyte.wecom.callback_token",
    encodingAesKeyRef:
      typeof raw.encodingAesKeyRef === "string" && raw.encodingAesKeyRef.trim().length > 0
        ? raw.encodingAesKeyRef.trim()
        : "cobyte.wecom.encoding_aes_key",
    allowedUserIds: toStringArray(raw.allowedUserIds),
  };
}

/** Computes official WeCom SHA-1 msg_signature over lexicographically sorted [token, timestamp, nonce, encrypt]. */
function computeWeComMsgSignature(
  token: string,
  timestamp: string,
  nonce: string,
  encrypt: string,
): string {
  const sorted = [token, timestamp, nonce, encrypt].sort().join("");
  return NodeCrypto.createHash("sha1").update(sorted, "utf8").digest("hex");
}

/**
 * Decrypts a WeCom WXBizMsgCrypt AES-256-CBC payload using constant-time 32-byte block PKCS#7 unpadding
 * and constant-time CorpID verification. Returns null on any integrity/padding/CorpID error.
 */
function decryptWeComPayload(input: {
  readonly encryptBase64: string;
  readonly encodingAesKey: string;
  readonly expectedCorpId: string;
}): string | null {
  if (!WECOM_ENCODING_AES_KEY_RE.test(input.encodingAesKey)) return null;
  const aesKey = Buffer.from(`${input.encodingAesKey}=`, "base64");
  if (aesKey.length !== 32) return null;
  const cipherBuf = Buffer.from(input.encryptBase64, "base64");
  if (cipherBuf.length < 32 || cipherBuf.length % 16 !== 0) return null;

  let decrypted: Buffer;
  try {
    const decipher = NodeCrypto.createDecipheriv("aes-256-cbc", aesKey, aesKey.subarray(0, 16));
    decipher.setAutoPadding(false);
    decrypted = Buffer.concat([decipher.update(cipherBuf), decipher.final()]);
  } catch {
    return null;
  }

  if (decrypted.length < 32) return null;
  const pad = decrypted[decrypted.length - 1]!;
  if (pad < 1 || pad > 32 || pad > decrypted.length) return null;

  // Constant-time verification of all trailing padding bytes (1..32).
  let padDiff = 0;
  for (let i = decrypted.length - pad; i < decrypted.length; i += 1) {
    padDiff |= decrypted[i]! ^ pad;
  }
  if (padDiff !== 0) return null;

  const unpadded = decrypted.subarray(0, decrypted.length - pad);
  if (unpadded.length < 20) return null;
  const msgLen = unpadded.readUInt32BE(16);
  if (20 + msgLen > unpadded.length) return null;

  const msg = unpadded.subarray(20, 20 + msgLen).toString("utf8");
  const receiveId = unpadded.subarray(20 + msgLen).toString("utf8");
  if (!timingSafeEqualStrings(receiveId, input.expectedCorpId)) return null;
  return msg;
}

function extractSafeXmlTag(xml: string, tagName: string): string | undefined {
  if (/<!(?:DOCTYPE|ENTITY)/i.test(xml)) return undefined;
  const cdataRe = new RegExp(`<${tagName}>\\s*<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>\\s*</${tagName}>`);
  const cdataMatch = cdataRe.exec(xml);
  if (cdataMatch?.[1] !== undefined) {
    return cdataMatch[1];
  }
  const plainRe = new RegExp(`<${tagName}>([^<]*)</${tagName}>`);
  const plainMatch = plainRe.exec(xml);
  return plainMatch?.[1]?.trim();
}

/**
 * Runtime service for builtin.channel-wecom implementing official WeCom access token auth,
 * Encrypt-then-MAC SHA-1 + 32-byte PKCS#7 AES-256-CBC encrypted callback handling,
 * and Egress-Guard-audited cgi-bin/message/send outbound delivery.
 */
export const makeWeComChannelService = Effect.fn("WeComChannelService.make")(function* (
  deps: OfficialChannelBaseDeps,
) {
  const serviceScope = yield* Scope.Scope;
  const fetchFn = deps.fetchImpl ?? globalThis.fetch;

  let enabled = false;
  let config = normalizeWeComConfig(PluginKernel.getDefaultPluginConfig(WECOM_PLUGIN_ID));
  let botsReplyConfig = normalizeBotsReplyConfig(
    PluginKernel.getDefaultPluginConfig("builtin.bots-core"),
  );
  let cachedToken: { readonly token: string; readonly expiresAtMs: number } | undefined;
  const replayTracker = createBoundedReplayTracker({ windowMs: REPLAY_CLOCK_SKEW_SEC * 1_000 });

  const corpSecretSlot = createSecretSlot({
    pluginId: WECOM_PLUGIN_ID,
    namespace: WECOM_NAMESPACE,
    initialRef: config.corpSecretRef,
    secretStore: deps.secretStore,
  });
  const callbackTokenSlot = createSecretSlot({
    pluginId: WECOM_PLUGIN_ID,
    namespace: WECOM_NAMESPACE,
    initialRef: config.callbackTokenRef,
    secretStore: deps.secretStore,
  });
  const aesKeySlot = createSecretSlot({
    pluginId: WECOM_PLUGIN_ID,
    namespace: WECOM_NAMESPACE,
    initialRef: config.encodingAesKeyRef,
    secretStore: deps.secretStore,
  });
  yield* corpSecretSlot.hydrate();
  yield* callbackTokenSlot.hydrate();
  yield* aesKeySlot.hydrate();

  const router = yield* makeBotChannelRouter({
    pluginId: WECOM_PLUGIN_ID,
    channelLabel: "WeCom",
    botsCore: deps.botsCore,
    getThreadBridge: deps.getThreadBridge,
    hasControlPlaneApproval: deps.hasControlPlaneApproval,
    bindAllowlist: deps.bindAllowlist,
    emitEvent: deps.emitEvent,
  });

  const activeSecrets = () => [
    corpSecretSlot.getCached(),
    callbackTokenSlot.getCached(),
    aesKeySlot.getCached(),
    cachedToken?.token,
  ];

  const getAccessToken = Effect.fn("WeComChannelService.getAccessToken")(function* (
    forceRefresh = false,
  ) {
    const corpSecret = corpSecretSlot.getCached() ?? (yield* corpSecretSlot.hydrate());
    if (!config.corpId || !corpSecret) {
      return yield* new BotChannelError({
        message: "WeCom requires corpId and corpSecret in ServerSecretStore.",
      });
    }
    const nowMs = yield* Clock.currentTimeMillis;
    if (!forceRefresh && cachedToken && nowMs < cachedToken.expiresAtMs - 60_000) {
      return {
        token: cachedToken.token,
        expiresInSec: Math.max(1, Math.floor((cachedToken.expiresAtMs - nowMs) / 1_000)),
      };
    }
    const params = new URLSearchParams({
      corpid: config.corpId,
      corpsecret: corpSecret,
    });
    const res = yield* fetchOfficialJson({
      kernel: deps.kernel,
      fetchFn,
      pluginId: WECOM_PLUGIN_ID,
      url: `${WECOM_API_BASE}/cgi-bin/gettoken?${params.toString()}`,
      method: "GET",
      allowedHostPatterns: ["qyapi.weixin.qq.com"],
      requireDefaultPort: true,
      activeSecrets: activeSecrets(),
    });
    if (!res.ok) {
      return yield* new BotChannelError({ message: `WeCom gettoken failed: ${res.error}` });
    }
    const obj =
      res.json && typeof res.json === "object" && !Array.isArray(res.json)
        ? (res.json as Record<string, unknown>)
        : {};
    if (obj.errcode !== 0 || typeof obj.access_token !== "string") {
      return yield* new BotChannelError({
        message: `WeCom gettoken rejected (errcode=${String(obj.errcode ?? "unknown")})`,
      });
    }
    const expiresInSec = typeof obj.expires_in === "number" ? obj.expires_in : 7200;
    cachedToken = { token: obj.access_token, expiresAtMs: nowMs + expiresInSec * 1_000 };
    return { token: obj.access_token, expiresInSec };
  });

  const sendReply: WeComChannelService["sendReply"] = Effect.fn("WeComChannelService.sendReply")(
    function* (input) {
      const targetUser = input.targetId.trim();
      if (!/^[A-Za-z0-9._@-]{1,128}$/.test(targetUser)) {
        return { ok: false as const, error: "Invalid WeCom UserID." };
      }
      if (!config.agentId) {
        return { ok: false as const, error: "WeCom agentId is not configured." };
      }
      const content = truncateReply(input.text, botsReplyConfig.replyMaxChars);
      if (!content) return { ok: false as const, error: "Outbound reply cannot be empty." };
      const tokenRes = yield* getAccessToken().pipe(Effect.result);
      if (tokenRes._tag === "Failure") {
        return { ok: false as const, error: tokenRes.failure.message };
      }
      const params = new URLSearchParams({ access_token: tokenRes.success.token });
      const res = yield* fetchOfficialJson({
        kernel: deps.kernel,
        fetchFn,
        pluginId: WECOM_PLUGIN_ID,
        url: `${WECOM_API_BASE}/cgi-bin/message/send?${params.toString()}`,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: encodeJsonPayload({
          touser: targetUser,
          msgtype: "text",
          agentid: Number.parseInt(config.agentId, 10),
          text: { content },
        }),
        allowedHostPatterns: ["qyapi.weixin.qq.com"],
        requireDefaultPort: true,
        activeSecrets: activeSecrets(),
      });
      const resObj =
        res.ok && res.json && typeof res.json === "object" && !Array.isArray(res.json)
          ? (res.json as { readonly errcode?: number; readonly errmsg?: string })
          : {};
      const vendorFailed = res.ok && typeof resObj.errcode === "number" && resObj.errcode !== 0;
      if (
        res.status === 401 ||
        resObj.errcode === 40014 ||
        resObj.errcode === 42001 ||
        resObj.errcode === 40001
      ) {
        cachedToken = undefined;
      }
      const effectiveOk = res.ok && !vendorFailed;
      const errMsg = vendorFailed
        ? `WeCom API error ${resObj.errcode}: ${resObj.errmsg ?? "rejected"}`
        : res.ok
          ? undefined
          : res.error;
      yield* router.recordActivity(
        {
          direction: "outbound",
          kind: "message-send",
          summary: effectiveOk
            ? `Sent WeCom reply to ${targetUser} (${content.length} chars)`
            : `WeCom message/send failed: ${errMsg}`,
          ok: effectiveOk,
          chatType: "private",
          senderId: targetUser,
        },
        activeSecrets(),
      );
      return effectiveOk
        ? { ok: true as const, status: res.status }
        : {
            ok: false as const,
            ...(res.status !== undefined ? { status: res.status } : {}),
            error: errMsg,
          };
    },
  );

  const handleWebhook: WeComChannelService["handleWebhook"] = Effect.fn(
    "WeComChannelService.handleWebhook",
  )(function* (input) {
    if (!input.pluginEnabled) {
      return {
        status: 503 as const,
        body: { ok: false, error: "plugin_disabled" },
        headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
      };
    }
    const callbackToken = callbackTokenSlot.getCached() ?? (yield* callbackTokenSlot.hydrate());
    const encodingAesKey = aesKeySlot.getCached() ?? (yield* aesKeySlot.hydrate());
    if (!callbackToken || !encodingAesKey || !config.corpId) {
      return {
        status: 503 as const,
        body: { ok: false, error: "wecom_callback_unconfigured" },
        headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
      };
    }

    const msgSignature = (input.query.get("msg_signature") ?? "").trim().toLowerCase();
    const timestamp = (input.query.get("timestamp") ?? "").trim();
    const nonce = (input.query.get("nonce") ?? "").trim();
    const nowMs = yield* Clock.currentTimeMillis;
    const nowSec = Math.floor(nowMs / 1_000);

    // Uniform opaque 403 for any auth/timestamp/padding/CorpID failure (zero padding oracle).
    const opaqueForbidden: OfficialChannelWebhookResult = {
      status: 403,
      body: { ok: false, error: "callback_verification_failed" },
      headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
    };

    if (!msgSignature || !/^\d{9,13}$/.test(timestamp) || !nonce) {
      return opaqueForbidden;
    }
    const tsSec = Number.parseInt(timestamp, 10);
    if (Math.abs(nowSec - tsSec) > REPLAY_CLOCK_SKEW_SEC) {
      return opaqueForbidden;
    }

    if (input.method === "GET") {
      const echostr = input.query.get("echostr") ?? "";
      if (!echostr || echostr.length > MAX_ECHOSTR_BYTES) {
        return opaqueForbidden;
      }
      const expectedSig = computeWeComMsgSignature(callbackToken, timestamp, nonce, echostr);
      if (!timingSafeEqualStrings(msgSignature, expectedSig)) {
        return opaqueForbidden;
      }
      const plainEcho = decryptWeComPayload({
        encryptBase64: echostr,
        encodingAesKey,
        expectedCorpId: config.corpId,
      });
      if (plainEcho === null || Buffer.byteLength(plainEcho, "utf8") > MAX_ECHOSTR_BYTES) {
        return opaqueForbidden;
      }
      return {
        status: 200 as const,
        body: plainEcho,
        contentType: "text/plain; charset=utf-8" as const,
        headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
      };
    }

    const rawXml = input.rawBody.toString("utf8");
    const encryptVal = extractSafeXmlTag(rawXml, "Encrypt");
    if (!encryptVal) {
      return opaqueForbidden;
    }
    const expectedSig = computeWeComMsgSignature(callbackToken, timestamp, nonce, encryptVal);
    if (!timingSafeEqualStrings(msgSignature, expectedSig)) {
      return opaqueForbidden;
    }
    const decryptedXml = decryptWeComPayload({
      encryptBase64: encryptVal,
      encodingAesKey,
      expectedCorpId: config.corpId,
    });
    if (decryptedXml === null) {
      return opaqueForbidden;
    }

    const msgType = extractSafeXmlTag(decryptedXml, "MsgType");
    const fromUser = extractSafeXmlTag(decryptedXml, "FromUserName")?.trim() ?? "";
    const content = extractSafeXmlTag(decryptedXml, "Content")?.trim() ?? "";
    const msgId = extractSafeXmlTag(decryptedXml, "MsgId")?.trim() ?? "";

    const replayKey = msgId
      ? `wecom:${msgId}`
      : NodeCrypto.createHash("sha256").update(input.rawBody).digest("hex");
    if (!replayTracker.checkAndRecord(replayKey, nowMs)) {
      return {
        status: 409 as const,
        body: { ok: false, error: "replay_duplicate_event" },
        headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
      };
    }

    if (msgType === "text" && fromUser && content) {
      yield* Effect.forkIn(
        router
          .routeInbound({
            msg: {
              chatType: "private",
              senderId: fromUser,
              text: content,
              mentionedBot: true,
              messageId: msgId || undefined,
            },
            allowlist: {
              allowedUserIds: config.allowedUserIds,
              allowedGroupIds: [],
              requireAtInGroup: true,
            },
            botsConfig: botsReplyConfig,
            enforceAllowlist: true,
            deliverReply: (replyText) =>
              sendReply({ targetId: fromUser, text: replyText }).pipe(Effect.asVoid),
          })
          .pipe(Effect.ignore),
        serviceScope,
      );
    }

    return {
      status: 200 as const,
      body: "success",
      contentType: "text/plain; charset=utf-8" as const,
      headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
    };
  });

  const syncConfig: WeComChannelService["syncConfig"] = Effect.fn("WeComChannelService.syncConfig")(
    function* (input) {
      const prev = config;
      enabled = input.enabled;
      config = normalizeWeComConfig(input.channelConfig);
      botsReplyConfig = normalizeBotsReplyConfig(input.botsConfig);
      if (prev.corpSecretRef !== config.corpSecretRef) {
        yield* corpSecretSlot.setSecretRef(config.corpSecretRef);
        cachedToken = undefined;
      }
      if (prev.callbackTokenRef !== config.callbackTokenRef) {
        yield* callbackTokenSlot.setSecretRef(config.callbackTokenRef);
      }
      if (prev.encodingAesKeyRef !== config.encodingAesKeyRef) {
        yield* aesKeySlot.setSecretRef(config.encodingAesKeyRef);
      }
      if (!enabled) {
        yield* router.clearPairing();
      }
    },
  );

  const setSecrets: WeComChannelService["setSecrets"] = Effect.fn("WeComChannelService.setSecrets")(
    function* (input) {
      let changed = false;
      if (typeof input.corpSecret === "string" && input.corpSecret.trim().length > 0) {
        yield* corpSecretSlot.setSecret(input.corpSecret);
        cachedToken = undefined;
        changed = true;
      }
      if (typeof input.callbackToken === "string" && input.callbackToken.trim().length > 0) {
        yield* callbackTokenSlot.setSecret(input.callbackToken);
        changed = true;
      }
      if (typeof input.encodingAesKey === "string" && input.encodingAesKey.trim().length > 0) {
        yield* aesKeySlot.setSecret(input.encodingAesKey, (trimmed) => {
          if (!WECOM_ENCODING_AES_KEY_RE.test(trimmed)) {
            return "WeCom EncodingAESKey must be exactly 43 Base64 characters.";
          }
          if (Buffer.from(`${trimmed}=`, "base64").length !== 32) {
            return "WeCom EncodingAESKey must decode to exactly 32 bytes.";
          }
          return undefined;
        });
        changed = true;
      }
      if (!changed) {
        return yield* new BotChannelError({
          message: "Provide at least one WeCom secret (corpSecret, callbackToken, encodingAesKey).",
        });
      }
      yield* router.recordActivity({
        direction: "diagnostic",
        kind: "secret-updated",
        summary: "Updated WeCom secrets in ServerSecretStore",
        ok: true,
      });
      return {
        configured: corpSecretSlot.getCached() !== undefined,
        callbackReady:
          callbackTokenSlot.getCached() !== undefined && aesKeySlot.getCached() !== undefined,
      };
    },
  );

  const clearSecrets: WeComChannelService["clearSecrets"] = Effect.fn(
    "WeComChannelService.clearSecrets",
  )(function* () {
    yield* corpSecretSlot.clearSecret();
    yield* callbackTokenSlot.clearSecret();
    yield* aesKeySlot.clearSecret();
    cachedToken = undefined;
    yield* router.recordActivity({
      direction: "diagnostic",
      kind: "secret-cleared",
      summary: "Cleared WeCom secrets from ServerSecretStore",
      ok: true,
    });
    return { configured: false as const };
  });

  const testConnection: WeComChannelService["testConnection"] = Effect.fn(
    "WeComChannelService.testConnection",
  )(function* () {
    const res = yield* getAccessToken(true).pipe(Effect.result);
    const auditUrl = `${WECOM_API_BASE}/cgi-bin/gettoken`;
    yield* router.recordActivity(
      {
        direction: "diagnostic",
        kind: "connection-test",
        summary:
          res._tag === "Success"
            ? "WeCom /cgi-bin/gettoken succeeded"
            : `WeCom /cgi-bin/gettoken failed: ${res.failure.message}`,
        ok: res._tag === "Success",
      },
      activeSecrets(),
    );
    return res._tag === "Success"
      ? { ok: true, url: auditUrl, status: 200, expiresInSec: res.success.expiresInSec }
      : {
          ok: false,
          url: auditUrl,
          error: sanitizeChannelText(res.failure.message, activeSecrets()),
        };
  });

  const simulateInbound: WeComChannelService["simulateInbound"] = Effect.fn(
    "WeComChannelService.simulateInbound",
  )(function* (input) {
    const userId = input.userId.trim();
    if (!userId) {
      return yield* new BotChannelError({ message: "simulateInbound requires userId." });
    }
    const outcome = yield* router.routeInbound({
      msg: {
        chatType: "private",
        senderId: userId,
        text: input.text.trim(),
        mentionedBot: true,
        botId: input.botId,
      },
      allowlist: {
        allowedUserIds: config.allowedUserIds,
        allowedGroupIds: [],
        requireAtInGroup: true,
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

  const getStatus: WeComChannelService["getStatus"] = Effect.fn("WeComChannelService.getStatus")(
    function* () {
      if (!corpSecretSlot.getCached() && deps.secretStore) yield* corpSecretSlot.hydrate();
      if (!callbackTokenSlot.getCached() && deps.secretStore) yield* callbackTokenSlot.hydrate();
      if (!aesKeySlot.getCached() && deps.secretStore) yield* aesKeySlot.hydrate();
      const activePairing = yield* router.getActivePairing();
      return {
        pluginId: WECOM_PLUGIN_ID,
        enabled,
        corpId: config.corpId,
        agentId: config.agentId,
        apiBaseUrl: config.apiBaseUrl,
        webhookRoute: config.webhookRoute,
        rateLimitPerMin: config.rateLimitPerMin,
        corpSecretRef: config.corpSecretRef,
        callbackTokenRef: config.callbackTokenRef,
        encodingAesKeyRef: config.encodingAesKeyRef,
        secretConfigured: corpSecretSlot.getCached() !== undefined,
        callbackReady:
          callbackTokenSlot.getCached() !== undefined && aesKeySlot.getCached() !== undefined,
        secretStoreAvailable: deps.secretStore !== undefined,
        allowedUserIds: [...config.allowedUserIds],
        allowlistConfigured: config.allowedUserIds.length > 0,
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
    startPairing: (scope) => router.startPairing(scope),
    handleWebhook,
    sendReply,
    simulateInbound,
  } satisfies WeComChannelService;
});
