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
  safeCreateWebSocket,
  safeWebSocketSend,
  type OfficialChannelBaseDeps,
} from "./OfficialChannelCommon.ts";

export const DINGTALK_PLUGIN_ID = "builtin.channel-dingtalk";
const DINGTALK_NAMESPACE = "cobyte.dingtalk";
const DINGTALK_API_BASE = "https://api.dingtalk.com";
const DINGTALK_OAUTH_URL = `${DINGTALK_API_BASE}/v1.0/oauth2/accessToken`;
const DINGTALK_STREAM_OPEN_URL = `${DINGTALK_API_BASE}/v1.0/gateway/connections/open`;
const DINGTALK_BOT_TOPIC = "/v1.0/im/bot/messages/get";
const DINGTALK_WS_HOSTS = [
  "wss-open-connection.dingtalk.com",
  "wss-open-connection-*.dingtalk.com",
] as const;
const DINGTALK_SESSION_WEBHOOK_HOSTS = ["oapi.dingtalk.com", "api.dingtalk.com"] as const;
const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 15_000, 30_000] as const;

interface NormalizedDingTalkConfig {
  readonly clientId: string;
  readonly robotCode: string;
  readonly autoConnect: boolean;
  readonly clientSecretRef: string;
  readonly allowedUserIds: ReadonlyArray<string>;
  readonly allowedGroupIds: ReadonlyArray<string>;
  readonly requireAtInGroup: boolean;
}

export interface DingTalkStatusSnapshot {
  readonly pluginId: typeof DINGTALK_PLUGIN_ID;
  readonly enabled: boolean;
  readonly clientId: string;
  readonly robotCode: string;
  readonly autoConnect: boolean;
  readonly clientSecretRef: string;
  readonly secretConfigured: boolean;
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

export interface DingTalkChannelService {
  readonly syncConfig: (input: {
    readonly enabled: boolean;
    readonly channelConfig: Readonly<Record<string, unknown>>;
    readonly botsConfig: Readonly<Record<string, unknown>>;
  }) => Effect.Effect<void>;
  readonly getConfig: () => NormalizedDingTalkConfig;
  readonly getStatus: () => Effect.Effect<DingTalkStatusSnapshot>;
  readonly setSecrets: (input: {
    readonly clientSecret?: string | undefined;
  }) => Effect.Effect<
    { readonly configured: boolean; readonly secretRef: string },
    BotChannelError
  >;
  readonly clearSecrets: () => Effect.Effect<
    { readonly configured: false; readonly secretRef: string },
    BotChannelError
  >;
  readonly testConnection: () => Effect.Effect<{
    readonly ok: boolean;
    readonly url: string;
    readonly status?: number | undefined;
    readonly streamEndpointReachable?: boolean | undefined;
    readonly error?: string | undefined;
  }>;
  readonly connect: () => Effect.Effect<{ readonly status: string }, BotChannelError>;
  readonly disconnect: () => Effect.Effect<{ readonly status: "disconnected" }>;
  readonly startPairing: (
    scope: "private" | "group",
  ) => Effect.Effect<BotChannelPairingInfo, BotChannelError>;
  readonly sendReply: (input: {
    readonly chatType: "private" | "group";
    readonly targetId: string;
    readonly text: string;
    readonly sessionWebhook?: string | undefined;
    readonly sessionWebhookExpiredTime?: number | undefined;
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

function normalizeDingTalkConfig(raw: Readonly<Record<string, unknown>>): NormalizedDingTalkConfig {
  return {
    clientId: typeof raw.clientId === "string" ? raw.clientId.trim() : "",
    robotCode: typeof raw.robotCode === "string" ? raw.robotCode.trim() : "",
    autoConnect: raw.autoConnect !== false,
    clientSecretRef:
      typeof raw.clientSecretRef === "string" && raw.clientSecretRef.trim().length > 0
        ? raw.clientSecretRef.trim()
        : "cobyte.dingtalk.client_secret",
    allowedUserIds: toStringArray(raw.allowedUserIds),
    allowedGroupIds: toStringArray(raw.allowedGroupIds),
    requireAtInGroup: raw.requireAtInGroup !== false,
  };
}

type StreamWsItem =
  | { readonly kind: "open" }
  | { readonly kind: "message"; readonly raw: string }
  | { readonly kind: "close" }
  | { readonly kind: "error"; readonly message: string };

/**
 * Runtime service for builtin.channel-dingtalk implementing DingTalk official OAuth2,
 * official Stream Mode WebSocket long-connection (zero public IP), strict sessionWebhook SSRF validation,
 * and fallback DingTalk robot OpenAPI replies.
 */
export const makeDingTalkChannelService = Effect.fn("DingTalkChannelService.make")(function* (
  deps: OfficialChannelBaseDeps,
) {
  const serviceScope = yield* Scope.Scope;
  const fetchFn = deps.fetchImpl ?? globalThis.fetch;
  const wsFactory = deps.webSocketFactory ?? defaultWebSocketFactory;

  let enabled = false;
  let config = normalizeDingTalkConfig(PluginKernel.getDefaultPluginConfig(DINGTALK_PLUGIN_ID));
  let botsReplyConfig = normalizeBotsReplyConfig(
    PluginKernel.getDefaultPluginConfig("builtin.bots-core"),
  );
  let connectionState: "disconnected" | "connecting" | "connected" | "error" = "disconnected";
  let lastError: string | undefined;
  let cachedToken: { readonly token: string; readonly expiresAtMs: number } | undefined;
  let wsSupervisorFiber: Fiber.Fiber<void, never> | undefined;
  const replayTracker = createBoundedReplayTracker({ windowMs: 300_000 });

  const secretSlot = createSecretSlot({
    pluginId: DINGTALK_PLUGIN_ID,
    namespace: DINGTALK_NAMESPACE,
    initialRef: config.clientSecretRef,
    secretStore: deps.secretStore,
  });
  yield* secretSlot.hydrate();

  const router = yield* makeBotChannelRouter({
    pluginId: DINGTALK_PLUGIN_ID,
    channelLabel: "DingTalk",
    botsCore: deps.botsCore,
    getThreadBridge: deps.getThreadBridge,
    hasControlPlaneApproval: deps.hasControlPlaneApproval,
    bindAllowlist: deps.bindAllowlist,
    emitEvent: deps.emitEvent,
  });

  const activeSecrets = () => [secretSlot.getCached(), cachedToken?.token];

  const getAccessToken = Effect.fn("DingTalkChannelService.getAccessToken")(function* (
    forceRefresh = false,
  ) {
    const clientSecret = secretSlot.getCached() ?? (yield* secretSlot.hydrate());
    if (!config.clientId || !clientSecret) {
      return yield* new BotChannelError({
        message: "DingTalk requires both clientId and clientSecret in ServerSecretStore.",
      });
    }
    const nowMs = yield* Clock.currentTimeMillis;
    if (!forceRefresh && cachedToken && nowMs < cachedToken.expiresAtMs - 60_000) {
      return cachedToken.token;
    }
    const res = yield* fetchOfficialJson({
      kernel: deps.kernel,
      fetchFn,
      pluginId: DINGTALK_PLUGIN_ID,
      url: DINGTALK_OAUTH_URL,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: encodeJsonPayload({ appKey: config.clientId, appSecret: clientSecret }),
      allowedHostPatterns: ["api.dingtalk.com"],
      requireDefaultPort: true,
      activeSecrets: activeSecrets(),
    });
    if (!res.ok) {
      return yield* new BotChannelError({ message: `DingTalk OAuth failed: ${res.error}` });
    }
    const obj =
      res.json && typeof res.json === "object" && !Array.isArray(res.json)
        ? (res.json as Record<string, unknown>)
        : {};
    const token = typeof obj.accessToken === "string" ? obj.accessToken.trim() : "";
    const expireSec = typeof obj.expireIn === "number" ? obj.expireIn : 7200;
    if (!token) {
      return yield* new BotChannelError({
        message: "DingTalk OAuth returned no accessToken.",
      });
    }
    cachedToken = { token, expiresAtMs: nowMs + expireSec * 1_000 };
    return token;
  });

  const openStreamEndpoint = Effect.fn("DingTalkChannelService.openStreamEndpoint")(function* () {
    const clientSecret = secretSlot.getCached() ?? (yield* secretSlot.hydrate());
    if (!config.clientId || !clientSecret) {
      return yield* new BotChannelError({
        message: "DingTalk Stream requires both clientId and clientSecret.",
      });
    }
    const res = yield* fetchOfficialJson({
      kernel: deps.kernel,
      fetchFn,
      pluginId: DINGTALK_PLUGIN_ID,
      url: DINGTALK_STREAM_OPEN_URL,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: encodeJsonPayload({
        clientId: config.clientId,
        clientSecret,
        subscriptions: [{ type: "CALLBACK", topic: DINGTALK_BOT_TOPIC }],
        ua: "cobyte-dingtalk-stream/0.1",
      }),
      allowedHostPatterns: ["api.dingtalk.com"],
      requireDefaultPort: true,
      activeSecrets: activeSecrets(),
    });
    if (!res.ok) {
      return yield* new BotChannelError({
        message: `DingTalk Stream open failed: ${res.error}`,
      });
    }
    const obj =
      res.json && typeof res.json === "object" && !Array.isArray(res.json)
        ? (res.json as { readonly endpoint?: unknown; readonly ticket?: unknown })
        : {};
    const endpoint = typeof obj.endpoint === "string" ? obj.endpoint.trim() : "";
    const ticket = typeof obj.ticket === "string" ? obj.ticket.trim() : "";
    if (!endpoint || !ticket) {
      return yield* new BotChannelError({
        message: "DingTalk Stream open returned missing endpoint or ticket.",
      });
    }
    return { endpoint, ticket, auditUrl: res.auditUrl, status: res.status };
  });

  const sendReply: DingTalkChannelService["sendReply"] = Effect.fn(
    "DingTalkChannelService.sendReply",
  )(function* (input) {
    const content = truncateReply(input.text, botsReplyConfig.replyMaxChars);
    if (!content) {
      return { ok: false as const, error: "Outbound reply message cannot be empty." };
    }
    const nowMs = yield* Clock.currentTimeMillis;

    // Prefer strictly validated, unexpired official sessionWebhook (never attach OAuth headers!).
    if (
      input.sessionWebhook &&
      input.sessionWebhook.trim().length > 0 &&
      (input.sessionWebhookExpiredTime === undefined || nowMs < input.sessionWebhookExpiredTime)
    ) {
      const res = yield* fetchOfficialJson({
        kernel: deps.kernel,
        fetchFn,
        pluginId: DINGTALK_PLUGIN_ID,
        url: input.sessionWebhook.trim(),
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: encodeJsonPayload({ msgtype: "text", text: { content } }),
        allowedHostPatterns: DINGTALK_SESSION_WEBHOOK_HOSTS,
        requireDefaultPort: true,
        requiredPathPrefix: "/robot/sendBySession",
        activeSecrets: activeSecrets(),
      });
      const resObj =
        res.ok && res.json && typeof res.json === "object" && !Array.isArray(res.json)
          ? (res.json as { readonly errcode?: number; readonly errmsg?: string })
          : {};
      const vendorFailed = res.ok && typeof resObj.errcode === "number" && resObj.errcode !== 0;
      const effectiveOk = res.ok && !vendorFailed;
      const errMsg = vendorFailed
        ? `DingTalk sessionWebhook error ${resObj.errcode}: ${resObj.errmsg ?? "rejected"}`
        : res.ok
          ? undefined
          : res.error;
      yield* router.recordActivity(
        {
          direction: "outbound",
          kind: "session-webhook",
          summary: effectiveOk
            ? `Sent DingTalk ${input.chatType} reply via sessionWebhook (${content.length} chars)`
            : `DingTalk sessionWebhook rejected: ${errMsg}`,
          ok: effectiveOk,
          chatType: input.chatType,
          ...(input.chatType === "group"
            ? { groupId: input.targetId }
            : { senderId: input.targetId }),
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
    }

    // Fallback: official DingTalk OpenAPI batchSend / groupMessages/send.
    const tokenRes = yield* getAccessToken().pipe(Effect.result);
    if (tokenRes._tag === "Failure") {
      return { ok: false as const, error: tokenRes.failure.message };
    }
    const robotCode = config.robotCode || config.clientId;
    const isGroup = input.chatType === "group";
    const url = isGroup
      ? `${DINGTALK_API_BASE}/v1.0/robot/groupMessages/send`
      : `${DINGTALK_API_BASE}/v1.0/robot/oToMessages/batchSend`;
    const body = isGroup
      ? {
          robotCode,
          openConversationId: input.targetId,
          msgKey: "sampleText",
          msgParam: encodeJsonPayload({ content }),
        }
      : {
          robotCode,
          userIds: [input.targetId],
          msgKey: "sampleText",
          msgParam: encodeJsonPayload({ content }),
        };
    const res = yield* fetchOfficialJson({
      kernel: deps.kernel,
      fetchFn,
      pluginId: DINGTALK_PLUGIN_ID,
      url,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-acs-dingtalk-access-token": tokenRes.success,
      },
      body: encodeJsonPayload(body),
      allowedHostPatterns: ["api.dingtalk.com"],
      requireDefaultPort: true,
      activeSecrets: activeSecrets(),
    });
    yield* router.recordActivity(
      {
        direction: "outbound",
        kind: isGroup ? "group-openapi" : "oto-openapi",
        summary: res.ok
          ? `Sent DingTalk ${input.chatType} reply (${content.length} chars)`
          : `DingTalk reply failed: ${res.error}`,
        ok: res.ok,
        chatType: input.chatType,
        ...(isGroup ? { groupId: input.targetId } : { senderId: input.targetId }),
      },
      activeSecrets(),
    );
    return res.ok
      ? { ok: true as const, status: res.status }
      : {
          ok: false as const,
          ...(res.status !== undefined ? { status: res.status } : {}),
          error: res.error,
        };
  });

  const handleStreamCallbackData = Effect.fn("DingTalkChannelService.handleStreamCallbackData")(
    function* (dataJson: string) {
      const parsed = parseJsonSafe(dataJson);
      if (
        !parsed.ok ||
        !parsed.value ||
        typeof parsed.value !== "object" ||
        Array.isArray(parsed.value)
      ) {
        return;
      }
      const d = parsed.value as Record<string, unknown>;
      const msgId = typeof d.msgId === "string" ? d.msgId.trim() : "";
      const nowMs = yield* Clock.currentTimeMillis;
      if (msgId && !replayTracker.checkAndRecord(`dt:${msgId}`, nowMs)) {
        return;
      }
      const convType = String(d.conversationType ?? "");
      const chatType: "private" | "group" | null =
        convType === "1" ? "private" : convType === "2" ? "group" : null;
      if (!chatType) return;
      const senderId =
        typeof d.senderStaffId === "string" && d.senderStaffId.trim().length > 0
          ? d.senderStaffId.trim()
          : typeof d.senderId === "string"
            ? d.senderId.trim()
            : "";
      const conversationId =
        typeof d.conversationId === "string" ? d.conversationId.trim() : undefined;
      if (!senderId) return;
      if (chatType === "group" && !conversationId) return;

      const textObj =
        d.text && typeof d.text === "object" && !Array.isArray(d.text)
          ? (d.text as { readonly content?: unknown })
          : {};
      const text = typeof textObj.content === "string" ? textObj.content.trim() : "";
      const mentionedBot = chatType === "private" || d.isInAtList === true;
      const sessionWebhook =
        typeof d.sessionWebhook === "string" ? d.sessionWebhook.trim() : undefined;
      const sessionWebhookExpiredTime =
        typeof d.sessionWebhookExpiredTime === "number" ? d.sessionWebhookExpiredTime : undefined;
      const targetId = chatType === "group" ? conversationId! : senderId;

      yield* router.routeInbound({
        msg: {
          chatType,
          senderId,
          senderName: typeof d.senderNick === "string" ? d.senderNick : undefined,
          ...(chatType === "group" ? { groupId: conversationId } : {}),
          text,
          mentionedBot,
          messageId: msgId || undefined,
        },
        allowlist: {
          allowedUserIds: config.allowedUserIds,
          allowedGroupIds: config.allowedGroupIds,
          requireAtInGroup: config.requireAtInGroup,
        },
        botsConfig: botsReplyConfig,
        enforceAllowlist: true,
        deliverReply: (replyText) =>
          sendReply({
            chatType,
            targetId,
            text: replyText,
            sessionWebhook,
            sessionWebhookExpiredTime,
          }).pipe(Effect.asVoid),
      });
    },
  );

  const stopWsLoop = Effect.fn("DingTalkChannelService.stopWsLoop")(function* () {
    const fiber = wsSupervisorFiber;
    wsSupervisorFiber = undefined;
    if (fiber) {
      yield* Fiber.interrupt(fiber);
    }
    connectionState = "disconnected";
  });

  const runSingleStreamSession = Effect.fn("DingTalkChannelService.runSingleStreamSession")(
    function* () {
      connectionState = "connecting";
      lastError = undefined;
      const opened = yield* openStreamEndpoint().pipe(Effect.result);
      if (opened._tag === "Failure") {
        connectionState = "error";
        lastError = opened.failure.message;
        return;
      }
      const wsAudit = yield* auditOfficialOutboundUrl({
        kernel: deps.kernel,
        pluginId: DINGTALK_PLUGIN_ID,
        url: opened.success.endpoint,
        method: "WS",
        allowedProtocols: ["wss:"],
        allowedHostPatterns: DINGTALK_WS_HOSTS,
        requireDefaultPort: true,
        activeSecrets: [...activeSecrets(), opened.success.ticket],
      });
      if (!wsAudit.ok) {
        connectionState = "error";
        lastError = wsAudit.error;
        return;
      }

      const fullWsUrl = `${opened.success.endpoint}?ticket=${encodeURIComponent(opened.success.ticket)}`;
      const inbox = yield* Queue.bounded<StreamWsItem>(256);
      const ws = safeCreateWebSocket(wsFactory, fullWsUrl);
      if (!ws) {
        connectionState = "error";
        lastError = "Failed to initialize DingTalk Stream WebSocket.";
        return;
      }
      ws.onopen = () => Queue.offerUnsafe(inbox, { kind: "open" });
      ws.onmessage = (ev) => {
        const raw =
          typeof ev.data === "string"
            ? ev.data
            : ev.data instanceof Uint8Array
              ? new TextDecoder().decode(ev.data)
              : String(ev.data ?? "");
        Queue.offerUnsafe(inbox, { kind: "message", raw });
      };
      ws.onclose = () => Queue.offerUnsafe(inbox, { kind: "close" });
      ws.onerror = () =>
        Queue.offerUnsafe(inbox, { kind: "error", message: "DingTalk Stream WS error" });

      yield* Effect.ensuring(
        Effect.gen(function* () {
          let running = true;
          while (running) {
            const item = yield* Queue.take(inbox);
            if (item.kind === "open") {
              connectionState = "connected";
              lastError = undefined;
              yield* router.recordActivity({
                direction: "diagnostic",
                kind: "stream-connected",
                summary: "DingTalk Stream WebSocket connected",
                ok: true,
              });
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
            const parsed = parseJsonSafe(item.raw);
            if (!parsed.ok || !parsed.value || typeof parsed.value !== "object") continue;
            const frame = parsed.value as {
              readonly type?: string;
              readonly headers?: { readonly messageId?: string; readonly topic?: string };
              readonly data?: string;
            };
            const messageId = frame.headers?.messageId ?? "";
            const topic = frame.headers?.topic ?? "";

            if (frame.type === "SYSTEM") {
              if (topic === "ping") {
                safeWebSocketSend(
                  ws,
                  encodeJsonPayload({
                    code: 200,
                    headers: { contentType: "application/json", messageId },
                    message: "OK",
                    data: frame.data ?? "{}",
                  }),
                );
              } else if (topic === "disconnect") {
                running = false;
              }
              continue;
            }

            if (frame.type === "CALLBACK" && topic === DINGTALK_BOT_TOPIC) {
              safeWebSocketSend(
                ws,
                encodeJsonPayload({
                  code: 200,
                  headers: { contentType: "application/json", messageId },
                  message: "OK",
                  data: encodeJsonPayload({ status: "SUCCESS" }),
                }),
              );
              if (typeof frame.data === "string") {
                yield* Effect.forkIn(
                  handleStreamCallbackData(frame.data).pipe(Effect.ignore),
                  serviceScope,
                );
              }
            }
          }
        }),
        Effect.sync(() => {
          try {
            ws.close(1000, "shutdown");
          } catch {
            // Ignore close errors.
          }
        }),
      );
    },
  );

  const startWsLoop = Effect.fn("DingTalkChannelService.startWsLoop")(function* () {
    yield* stopWsLoop();
    wsSupervisorFiber = yield* Effect.forkIn(
      Effect.gen(function* () {
        let attempt = 0;
        while (enabled) {
          yield* runSingleStreamSession().pipe(Effect.ignore);
          if (!enabled) break;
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

  const syncConfig: DingTalkChannelService["syncConfig"] = Effect.fn(
    "DingTalkChannelService.syncConfig",
  )(function* (input) {
    const prevEnabled = enabled;
    const prev = config;
    enabled = input.enabled;
    config = normalizeDingTalkConfig(input.channelConfig);
    botsReplyConfig = normalizeBotsReplyConfig(input.botsConfig);
    if (prev.clientSecretRef !== config.clientSecretRef) {
      yield* secretSlot.setSecretRef(config.clientSecretRef);
      cachedToken = undefined;
    }
    if (!enabled) {
      yield* router.clearPairing();
      yield* stopWsLoop();
      return;
    }
    const transportChanged =
      !prevEnabled ||
      prev.clientId !== config.clientId ||
      prev.clientSecretRef !== config.clientSecretRef;
    const hasCreds = Boolean(config.clientId && secretSlot.getCached());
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

  const setSecrets: DingTalkChannelService["setSecrets"] = Effect.fn(
    "DingTalkChannelService.setSecrets",
  )(function* (input) {
    if (typeof input.clientSecret !== "string" || input.clientSecret.trim().length === 0) {
      return yield* new BotChannelError({ message: "clientSecret must be a non-empty string." });
    }
    const res = yield* secretSlot.setSecret(input.clientSecret);
    cachedToken = undefined;
    yield* router.recordActivity({
      direction: "diagnostic",
      kind: "secret-updated",
      summary: `Updated DingTalk clientSecret in ServerSecretStore (${res.secretRef})`,
      ok: true,
    });
    return res;
  });

  const clearSecrets: DingTalkChannelService["clearSecrets"] = Effect.fn(
    "DingTalkChannelService.clearSecrets",
  )(function* () {
    const res = yield* secretSlot.clearSecret();
    cachedToken = undefined;
    yield* stopWsLoop();
    yield* router.recordActivity({
      direction: "diagnostic",
      kind: "secret-cleared",
      summary: `Cleared DingTalk clientSecret (${res.secretRef})`,
      ok: true,
    });
    return res;
  });

  const testConnection: DingTalkChannelService["testConnection"] = Effect.fn(
    "DingTalkChannelService.testConnection",
  )(function* () {
    const tokRes = yield* getAccessToken(true).pipe(Effect.result);
    if (tokRes._tag === "Failure") {
      yield* router.recordActivity(
        {
          direction: "diagnostic",
          kind: "connection-test",
          summary: `DingTalk OAuth failed: ${tokRes.failure.message}`,
          ok: false,
        },
        activeSecrets(),
      );
      return {
        ok: false,
        url: DINGTALK_OAUTH_URL,
        error: sanitizeChannelText(tokRes.failure.message, activeSecrets()),
      };
    }
    const streamRes = yield* openStreamEndpoint().pipe(Effect.result);
    yield* router.recordActivity(
      {
        direction: "diagnostic",
        kind: "connection-test",
        summary:
          streamRes._tag === "Success"
            ? "DingTalk OAuth + Stream endpoint reachable"
            : `DingTalk Stream open failed: ${streamRes.failure.message}`,
        ok: streamRes._tag === "Success",
      },
      activeSecrets(),
    );
    return streamRes._tag === "Success"
      ? {
          ok: true,
          url: streamRes.success.auditUrl,
          status: streamRes.success.status,
          streamEndpointReachable: true,
        }
      : {
          ok: false,
          url: DINGTALK_STREAM_OPEN_URL,
          error: sanitizeChannelText(streamRes.failure.message, activeSecrets()),
        };
  });

  const connect: DingTalkChannelService["connect"] = Effect.fn("DingTalkChannelService.connect")(
    function* () {
      if (!enabled) {
        return yield* new BotChannelError({
          message: "Enable builtin.channel-dingtalk before connecting.",
        });
      }
      const secret = secretSlot.getCached() ?? (yield* secretSlot.hydrate());
      if (!config.clientId || !secret) {
        return yield* new BotChannelError({
          message: "Configure ClientId and ClientSecret before connecting DingTalk.",
        });
      }
      yield* startWsLoop();
      return { status: "connecting" };
    },
  );

  const disconnect: DingTalkChannelService["disconnect"] = Effect.fn(
    "DingTalkChannelService.disconnect",
  )(function* () {
    yield* stopWsLoop();
    return { status: "disconnected" as const };
  });

  const simulateInbound: DingTalkChannelService["simulateInbound"] = Effect.fn(
    "DingTalkChannelService.simulateInbound",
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

  const getStatus: DingTalkChannelService["getStatus"] = Effect.fn(
    "DingTalkChannelService.getStatus",
  )(function* () {
    if (!secretSlot.getCached() && deps.secretStore) {
      yield* secretSlot.hydrate();
    }
    const activePairing = yield* router.getActivePairing();
    return {
      pluginId: DINGTALK_PLUGIN_ID,
      enabled,
      clientId: config.clientId,
      robotCode: config.robotCode,
      autoConnect: config.autoConnect,
      clientSecretRef: config.clientSecretRef,
      secretConfigured: secretSlot.getCached() !== undefined,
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
  });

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
    sendReply,
    simulateInbound,
  } satisfies DingTalkChannelService;
});
