import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";

import * as PluginKernel from "@cobyte/plugin-kernel";
import {
  BotChannelError,
  encodeJsonPayload,
  fetchOfficialJson,
  makeBotChannelRouter,
  normalizeBotsReplyConfig,
  sanitizeChannelText,
  toStringArray,
  truncateReply,
  type BotChannelActivityEntry,
  type BotChannelPairingInfo,
  type BotChannelPairingSummary,
  type BotsThreadDispatchOutcome,
} from "../BotChannelRouter.ts";
import { createSecretSlot, type OfficialChannelBaseDeps } from "./OfficialChannelCommon.ts";

export const TELEGRAM_PLUGIN_ID = "builtin.channel-telegram";
const TELEGRAM_NAMESPACE = "cobyte.telegram";
const TELEGRAM_API_BASE = "https://api.telegram.org";
const TELEGRAM_BOT_TOKEN_RE = /^\d{5,20}:[A-Za-z0-9_-]{20,128}$/;
const TELEGRAM_GATE_CALLBACK_RE = /^bdgate:(approve|reject):([A-Za-z0-9_-]{4,64})$/;
const BACKOFF_MS = [2_000, 5_000, 10_000, 30_000] as const;

interface NormalizedTelegramConfig {
  readonly apiBaseUrl: "https://api.telegram.org";
  readonly pollingIntervalSec: number;
  readonly autoConnect: boolean;
  readonly botTokenRef: string;
  readonly allowedUserIds: ReadonlyArray<string>;
  readonly allowedGroupIds: ReadonlyArray<string>;
  readonly requireAtInGroup: boolean;
}

export interface TelegramStatusSnapshot {
  readonly pluginId: typeof TELEGRAM_PLUGIN_ID;
  readonly enabled: boolean;
  readonly apiBaseUrl: "https://api.telegram.org";
  readonly pollingIntervalSec: number;
  readonly autoConnect: boolean;
  readonly botTokenRef: string;
  readonly botUsername?: string | undefined;
  readonly botId?: string | undefined;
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

export interface TelegramChannelService {
  readonly syncConfig: (input: {
    readonly enabled: boolean;
    readonly channelConfig: Readonly<Record<string, unknown>>;
    readonly botsConfig: Readonly<Record<string, unknown>>;
  }) => Effect.Effect<void>;
  readonly getConfig: () => NormalizedTelegramConfig;
  readonly getStatus: () => Effect.Effect<TelegramStatusSnapshot>;
  readonly setSecrets: (input: {
    readonly botToken?: string | undefined;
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
    readonly botUsername?: string | undefined;
    readonly botId?: string | undefined;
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
    readonly includeGateButtons?: boolean | undefined;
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

function normalizeTelegramConfig(raw: Readonly<Record<string, unknown>>): NormalizedTelegramConfig {
  return {
    apiBaseUrl: TELEGRAM_API_BASE,
    pollingIntervalSec:
      typeof raw.pollingIntervalSec === "number" && Number.isFinite(raw.pollingIntervalSec)
        ? Math.max(1, Math.min(30, Math.trunc(raw.pollingIntervalSec)))
        : 2,
    autoConnect: raw.autoConnect !== false,
    botTokenRef:
      typeof raw.botTokenRef === "string" && raw.botTokenRef.trim().length > 0
        ? raw.botTokenRef.trim()
        : "cobyte.telegram.bot_token",
    allowedUserIds: toStringArray(raw.allowedUserIds),
    allowedGroupIds: toStringArray(raw.allowedGroupIds),
    requireAtInGroup: raw.requireAtInGroup !== false,
  };
}

/**
 * Runtime service for builtin.channel-telegram implementing @BotFather Bot Token storage,
 * interruptible Long Polling (getUpdates, zero public IP), sendMessage with Decision Gate
 * inline_keyboard buttons, and fail-closed callback_query resolution.
 */
export const makeTelegramChannelService = Effect.fn("TelegramChannelService.make")(function* (
  deps: OfficialChannelBaseDeps,
) {
  const serviceScope = yield* Scope.Scope;
  const fetchFn = deps.fetchImpl ?? globalThis.fetch;

  let enabled = false;
  let config = normalizeTelegramConfig(PluginKernel.getDefaultPluginConfig(TELEGRAM_PLUGIN_ID));
  let botsReplyConfig = normalizeBotsReplyConfig(
    PluginKernel.getDefaultPluginConfig("builtin.bots-core"),
  );
  let connectionState: "disconnected" | "connecting" | "connected" | "error" = "disconnected";
  let lastError: string | undefined;
  let botUsername: string | undefined;
  let botId: string | undefined;
  let nextOffset = 0;
  let pollingFiber: Fiber.Fiber<void, never> | undefined;

  const secretSlot = createSecretSlot({
    pluginId: TELEGRAM_PLUGIN_ID,
    namespace: TELEGRAM_NAMESPACE,
    initialRef: config.botTokenRef,
    secretStore: deps.secretStore,
  });
  yield* secretSlot.hydrate();

  const router = yield* makeBotChannelRouter({
    pluginId: TELEGRAM_PLUGIN_ID,
    channelLabel: "Telegram",
    botsCore: deps.botsCore,
    getThreadBridge: deps.getThreadBridge,
    hasControlPlaneApproval: deps.hasControlPlaneApproval,
    bindAllowlist: deps.bindAllowlist,
    emitEvent: deps.emitEvent,
  });

  const activeSecrets = () => [secretSlot.getCached()];

  const callTelegramApi = Effect.fn("TelegramChannelService.callTelegramApi")(function* (
    methodName: string,
    payload?: Readonly<Record<string, unknown>>,
    timeoutMs = 15_000,
  ) {
    const token = secretSlot.getCached() ?? (yield* secretSlot.hydrate());
    if (!token || !TELEGRAM_BOT_TOKEN_RE.test(token)) {
      return {
        ok: false as const,
        auditUrl: `${TELEGRAM_API_BASE}/bot[REDACTED]/${methodName}`,
        error: "Telegram bot token is not configured in ServerSecretStore.",
      };
    }
    return yield* fetchOfficialJson({
      kernel: deps.kernel,
      fetchFn,
      pluginId: TELEGRAM_PLUGIN_ID,
      url: `${TELEGRAM_API_BASE}/bot${token}/${methodName}`,
      method: payload ? "POST" : "GET",
      ...(payload ? { headers: { "Content-Type": "application/json" } } : {}),
      ...(payload ? { body: encodeJsonPayload(payload) } : {}),
      allowedHostPatterns: ["api.telegram.org"],
      requireDefaultPort: true,
      timeoutMs,
      activeSecrets: activeSecrets(),
    });
  });

  const buildGateInlineKeyboard = () => {
    const pending = deps.botsCore.listGates("pending").slice(0, 5);
    if (pending.length === 0) return undefined;
    return {
      inline_keyboard: pending.map((g) => [
        { text: `Approve ${g.gateId}`, callback_data: `bdgate:approve:${g.gateId}` },
        { text: `Reject ${g.gateId}`, callback_data: `bdgate:reject:${g.gateId}` },
      ]),
    };
  };

  const sendReply: TelegramChannelService["sendReply"] = Effect.fn(
    "TelegramChannelService.sendReply",
  )(function* (input) {
    const chatId = input.targetId.trim();
    if (!/^-?[1-9]\d{0,19}$/.test(chatId)) {
      return { ok: false as const, error: "Invalid Telegram chat ID." };
    }
    const text = truncateReply(input.text, botsReplyConfig.replyMaxChars);
    if (!text) return { ok: false as const, error: "Outbound reply cannot be empty." };
    const keyboard = input.includeGateButtons ? buildGateInlineKeyboard() : undefined;
    const res = yield* callTelegramApi("sendMessage", {
      chat_id: chatId,
      text,
      ...(keyboard ? { reply_markup: keyboard } : {}),
    });
    const resObj =
      res.ok && res.json && typeof res.json === "object" && !Array.isArray(res.json)
        ? (res.json as { readonly ok?: boolean; readonly description?: string })
        : {};
    const vendorFailed = res.ok && resObj.ok === false;
    const effectiveOk = res.ok && !vendorFailed;
    const errMsg = vendorFailed
      ? `Telegram API error: ${resObj.description ?? "rejected"}`
      : res.ok
        ? undefined
        : res.error;
    yield* router.recordActivity(
      {
        direction: "outbound",
        kind: "sendMessage",
        summary: effectiveOk
          ? `Sent Telegram ${input.chatType} reply (${text.length} chars)`
          : `Telegram sendMessage failed: ${errMsg}`,
        ok: effectiveOk,
        chatType: input.chatType,
        ...(input.chatType === "group" ? { groupId: chatId } : { senderId: chatId }),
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
  });

  const handleUpdate = Effect.fn("TelegramChannelService.handleUpdate")(function* (
    update: Record<string, unknown>,
  ) {
    // 1. Inline button Decision Gate callback_query (strict fail-closed allowlist!).
    if (
      update.callback_query &&
      typeof update.callback_query === "object" &&
      !Array.isArray(update.callback_query)
    ) {
      const cq = update.callback_query as {
        readonly id?: unknown;
        readonly data?: unknown;
        readonly from?: { readonly id?: unknown };
        readonly message?: { readonly chat?: { readonly id?: unknown; readonly type?: unknown } };
      };
      const cqId = typeof cq.id === "string" ? cq.id : "";
      const dataStr = typeof cq.data === "string" ? cq.data.trim() : "";
      const fromId =
        typeof cq.from?.id === "number" || typeof cq.from?.id === "string"
          ? String(cq.from.id)
          : "";
      const chatIdRaw = cq.message?.chat?.id;
      const chatId =
        typeof chatIdRaw === "number" || typeof chatIdRaw === "string" ? String(chatIdRaw) : "";
      const rawType = typeof cq.message?.chat?.type === "string" ? cq.message.chat.type : "";
      const match = TELEGRAM_GATE_CALLBACK_RE.exec(dataStr);
      if (match && cqId && fromId) {
        // Fail-closed: require explicit chat metadata and verify private chat matches sender.
        const validChat =
          chatId.length > 0 &&
          ((rawType === "private" && chatId === fromId) ||
            rawType === "group" ||
            rawType === "supergroup");
        if (!validChat) {
          yield* callTelegramApi("answerCallbackQuery", {
            callback_query_id: cqId,
            text: "Decision Gate confirmation requires an allowlisted chat context.",
            show_alert: true,
          }).pipe(Effect.ignore);
          return;
        }
        const chatType: "private" | "group" = rawType === "private" ? "private" : "group";
        const decision = match[1] === "approve" ? "approved" : "rejected";
        const gateId = match[2]!;
        const resolved = yield* router.resolveGateFromInteractiveAction({
          gateId,
          decision,
          senderId: fromId,
          chatType,
          ...(chatType === "group" ? { groupId: chatId } : {}),
          allowlist: {
            allowedUserIds: config.allowedUserIds,
            allowedGroupIds: config.allowedGroupIds,
            requireAtInGroup: false,
          },
        });
        yield* callTelegramApi("answerCallbackQuery", {
          callback_query_id: cqId,
          text: resolved.message.slice(0, 180),
          show_alert: !resolved.ok,
        }).pipe(Effect.ignore);
      }
      return;
    }

    // 2. Regular text message
    const msg =
      update.message && typeof update.message === "object" && !Array.isArray(update.message)
        ? (update.message as {
            readonly message_id?: unknown;
            readonly text?: unknown;
            readonly from?: {
              readonly id?: unknown;
              readonly is_bot?: unknown;
              readonly username?: unknown;
            };
            readonly chat?: { readonly id?: unknown; readonly type?: unknown };
          })
        : null;
    if (!msg || msg.from?.is_bot === true || typeof msg.text !== "string") return;
    const senderId =
      typeof msg.from?.id === "number" || typeof msg.from?.id === "string"
        ? String(msg.from.id)
        : "";
    const chatIdRaw = msg.chat?.id;
    const chatId =
      typeof chatIdRaw === "number" || typeof chatIdRaw === "string" ? String(chatIdRaw) : "";
    if (!senderId || !chatId) return;
    const chatType: "private" | "group" = msg.chat?.type === "private" ? "private" : "group";

    let text = msg.text.trim();
    let mentionedBot = chatType === "private";
    if (chatType === "group" && botUsername) {
      const mentionRe = new RegExp(`@${botUsername}\\b`, "i");
      if (mentionRe.test(text)) {
        mentionedBot = true;
        text = text.replace(mentionRe, "").trim();
      }
    }
    if (/^@bot(?:\s|$)/i.test(text)) {
      mentionedBot = true;
      text = text.replace(/^@bot\s*/i, "").trim();
    }

    const isGatesCmd = /^\/(?:gates|pending)(?:\s|$)/i.test(text);
    const targetId = chatType === "group" ? chatId : senderId;

    yield* router.routeInbound({
      msg: {
        chatType,
        senderId,
        senderName: typeof msg.from?.username === "string" ? msg.from.username : undefined,
        ...(chatType === "group" ? { groupId: chatId } : {}),
        text,
        mentionedBot,
        messageId: msg.message_id !== undefined ? String(msg.message_id) : undefined,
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
          includeGateButtons: isGatesCmd,
        }).pipe(Effect.asVoid),
    });
  });

  const stopPolling = Effect.fn("TelegramChannelService.stopPolling")(function* () {
    const fiber = pollingFiber;
    pollingFiber = undefined;
    if (fiber) {
      yield* Fiber.interrupt(fiber);
    }
    connectionState = "disconnected";
  });

  const startPolling = Effect.fn("TelegramChannelService.startPolling")(function* () {
    yield* stopPolling();
    pollingFiber = yield* Effect.forkIn(
      Effect.gen(function* () {
        connectionState = "connecting";
        lastError = undefined;
        // Fetch bot identity once if unknown.
        if (!botUsername) {
          const meRes = yield* callTelegramApi("getMe");
          if (meRes.ok && meRes.json && typeof meRes.json === "object") {
            const r = (
              meRes.json as {
                readonly result?: { readonly id?: number; readonly username?: string };
              }
            ).result;
            if (r?.username) botUsername = r.username;
            if (r?.id !== undefined) botId = String(r.id);
          }
        }

        let failureCount = 0;
        while (enabled) {
          const res = yield* callTelegramApi(
            "getUpdates",
            {
              offset: nextOffset,
              timeout: 20,
              allowed_updates: ["message", "callback_query"],
            },
            30_000,
          );
          if (!enabled) break;

          if (!res.ok) {
            connectionState = "error";
            lastError =
              res.status === 409
                ? "Telegram 409 Conflict: another poller or webhook is active on this bot token."
                : (res.error ?? "getUpdates failed");
            const delayMs = BACKOFF_MS[Math.min(failureCount, BACKOFF_MS.length - 1)] ?? 30_000;
            failureCount += 1;
            yield* Effect.sleep(Duration.millis(delayMs));
            continue;
          }

          if (connectionState !== "connected") {
            connectionState = "connected";
            lastError = undefined;
            yield* router.recordActivity({
              direction: "diagnostic",
              kind: "polling-connected",
              summary: `Telegram Long Polling active${botUsername ? ` (@${botUsername})` : ""}`,
              ok: true,
            });
          }
          failureCount = 0;

          const payload =
            res.json && typeof res.json === "object" && !Array.isArray(res.json)
              ? (res.json as { readonly ok?: boolean; readonly result?: ReadonlyArray<unknown> })
              : {};
          if (payload.ok && Array.isArray(payload.result)) {
            for (const entry of payload.result) {
              if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
              const rec = entry as Record<string, unknown>;
              if (typeof rec.update_id === "number" && rec.update_id >= nextOffset) {
                nextOffset = rec.update_id + 1;
              }
              yield* Effect.forkIn(handleUpdate(rec).pipe(Effect.ignore), serviceScope);
            }
          }

          yield* Effect.sleep(Duration.seconds(config.pollingIntervalSec));
        }
        connectionState = "disconnected";
      }),
      serviceScope,
    );
  });

  const syncConfig: TelegramChannelService["syncConfig"] = Effect.fn(
    "TelegramChannelService.syncConfig",
  )(function* (input) {
    const prevEnabled = enabled;
    const prev = config;
    enabled = input.enabled;
    config = normalizeTelegramConfig(input.channelConfig);
    botsReplyConfig = normalizeBotsReplyConfig(input.botsConfig);
    if (prev.botTokenRef !== config.botTokenRef) {
      yield* secretSlot.setSecretRef(config.botTokenRef);
      botUsername = undefined;
      botId = undefined;
    }
    if (!enabled) {
      yield* router.clearPairing();
      yield* stopPolling();
      return;
    }
    const transportChanged = !prevEnabled || prev.botTokenRef !== config.botTokenRef;
    const hasToken = Boolean(secretSlot.getCached());
    if (
      deps.autoStartChannels !== false &&
      config.autoConnect &&
      hasToken &&
      (transportChanged || !pollingFiber)
    ) {
      yield* startPolling();
    } else if ((!config.autoConnect || !hasToken) && pollingFiber) {
      yield* stopPolling();
    }
  });

  const setSecrets: TelegramChannelService["setSecrets"] = Effect.fn(
    "TelegramChannelService.setSecrets",
  )(function* (input) {
    if (typeof input.botToken !== "string" || input.botToken.trim().length === 0) {
      return yield* new BotChannelError({ message: "botToken must be a non-empty string." });
    }
    const res = yield* secretSlot.setSecret(input.botToken, (trimmed) =>
      TELEGRAM_BOT_TOKEN_RE.test(trimmed)
        ? undefined
        : "Telegram Bot Token must match @BotFather format '<bot_id>:<secret>'.",
    );
    botUsername = undefined;
    botId = undefined;
    yield* router.recordActivity({
      direction: "diagnostic",
      kind: "secret-updated",
      summary: `Updated Telegram botToken in ServerSecretStore (${res.secretRef})`,
      ok: true,
    });
    return res;
  });

  const clearSecrets: TelegramChannelService["clearSecrets"] = Effect.fn(
    "TelegramChannelService.clearSecrets",
  )(function* () {
    const res = yield* secretSlot.clearSecret();
    botUsername = undefined;
    botId = undefined;
    yield* stopPolling();
    yield* router.recordActivity({
      direction: "diagnostic",
      kind: "secret-cleared",
      summary: `Cleared Telegram botToken (${res.secretRef})`,
      ok: true,
    });
    return res;
  });

  const testConnection: TelegramChannelService["testConnection"] = Effect.fn(
    "TelegramChannelService.testConnection",
  )(function* () {
    const res = yield* callTelegramApi("getMe");
    let username: string | undefined;
    let idStr: string | undefined;
    let vendorOk = res.ok;
    let vendorErr = res.ok ? undefined : res.error;
    if (res.ok && res.json && typeof res.json === "object" && !Array.isArray(res.json)) {
      const parsed = res.json as {
        readonly ok?: boolean;
        readonly description?: string;
        readonly result?: { readonly id?: number; readonly username?: string };
      };
      if (parsed.ok === false) {
        vendorOk = false;
        vendorErr = parsed.description ?? "Telegram getMe returned ok=false";
      } else if (parsed.ok && parsed.result) {
        username = parsed.result.username;
        idStr = parsed.result.id !== undefined ? String(parsed.result.id) : undefined;
        botUsername = username ?? botUsername;
        botId = idStr ?? botId;
      }
    }
    yield* router.recordActivity(
      {
        direction: "diagnostic",
        kind: "connection-test",
        summary: vendorOk
          ? `Telegram /getMe reachable${username ? ` (@${username})` : ""}`
          : `Telegram /getMe failed: ${vendorErr}`,
        ok: vendorOk,
      },
      activeSecrets(),
    );
    return vendorOk
      ? {
          ok: true,
          url: res.auditUrl,
          status: res.status,
          ...(username ? { botUsername: username } : {}),
          ...(idStr ? { botId: idStr } : {}),
        }
      : {
          ok: false,
          url: res.auditUrl,
          ...(res.status !== undefined ? { status: res.status } : {}),
          error: sanitizeChannelText(vendorErr ?? "getMe failed", activeSecrets()),
        };
  });

  const connect: TelegramChannelService["connect"] = Effect.fn("TelegramChannelService.connect")(
    function* () {
      if (!enabled) {
        return yield* new BotChannelError({
          message: "Enable builtin.channel-telegram before starting polling.",
        });
      }
      const token = secretSlot.getCached() ?? (yield* secretSlot.hydrate());
      if (!token) {
        return yield* new BotChannelError({
          message: "Save your @BotFather Bot Token before starting Telegram polling.",
        });
      }
      yield* startPolling();
      return { status: "connecting" };
    },
  );

  const disconnect: TelegramChannelService["disconnect"] = Effect.fn(
    "TelegramChannelService.disconnect",
  )(function* () {
    yield* stopPolling();
    return { status: "disconnected" as const };
  });

  const simulateInbound: TelegramChannelService["simulateInbound"] = Effect.fn(
    "TelegramChannelService.simulateInbound",
  )(function* (input) {
    const senderId = input.userId.trim();
    if (!/^[1-9]\d{0,19}$/.test(senderId)) {
      return yield* new BotChannelError({
        message: "simulateInbound requires a positive numeric Telegram userId.",
      });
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

  const getStatus: TelegramChannelService["getStatus"] = Effect.fn(
    "TelegramChannelService.getStatus",
  )(function* () {
    if (!secretSlot.getCached() && deps.secretStore) {
      yield* secretSlot.hydrate();
    }
    const activePairing = yield* router.getActivePairing();
    return {
      pluginId: TELEGRAM_PLUGIN_ID,
      enabled,
      apiBaseUrl: config.apiBaseUrl,
      pollingIntervalSec: config.pollingIntervalSec,
      autoConnect: config.autoConnect,
      botTokenRef: config.botTokenRef,
      ...(botUsername ? { botUsername } : {}),
      ...(botId ? { botId } : {}),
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
  } satisfies TelegramChannelService;
});
