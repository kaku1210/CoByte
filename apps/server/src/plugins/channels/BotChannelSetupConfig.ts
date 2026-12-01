import { toStringArray } from "../BotChannelRouter.ts";

export interface NormalizedDingTalkConfig {
  readonly clientId: string;
  readonly robotCode: string;
  readonly autoConnect: boolean;
  readonly clientSecretRef: string;
  readonly allowedUserIds: ReadonlyArray<string>;
  readonly allowedGroupIds: ReadonlyArray<string>;
  readonly requireAtInGroup: boolean;
}

export function normalizeDingTalkConfig(
  raw: Readonly<Record<string, unknown>>,
): NormalizedDingTalkConfig {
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

export interface NormalizedTelegramConfig {
  readonly apiBaseUrl: "https://api.telegram.org";
  readonly pollingIntervalSec: number;
  readonly autoConnect: boolean;
  readonly botTokenRef: string;
  readonly allowedUserIds: ReadonlyArray<string>;
  readonly allowedGroupIds: ReadonlyArray<string>;
  readonly requireAtInGroup: boolean;
}

export function normalizeTelegramConfig(
  raw: Readonly<Record<string, unknown>>,
): NormalizedTelegramConfig {
  return {
    apiBaseUrl: "https://api.telegram.org",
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

export const TELEGRAM_BOT_TOKEN_RE = /^\d{5,20}:[A-Za-z0-9_-]{20,128}$/;

export const validateTelegramToken = (trimmed: string): string | undefined =>
  TELEGRAM_BOT_TOKEN_RE.test(trimmed)
    ? undefined
    : "Telegram Bot Token must match @BotFather format '<bot_id>:<secret>'.";

export interface NormalizedWeComConfig {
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

export function normalizeWeComConfig(
  raw: Readonly<Record<string, unknown>>,
): NormalizedWeComConfig {
  return {
    corpId: typeof raw.corpId === "string" ? raw.corpId.trim() : "",
    agentId: typeof raw.agentId === "string" ? raw.agentId.trim() : "",
    apiBaseUrl: "https://qyapi.weixin.qq.com",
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

export const WECOM_ENCODING_AES_KEY_RE = /^[A-Za-z0-9+/]{43}$/;

export function validateWeComEncodingKey(trimmed: string): string | undefined {
  if (!WECOM_ENCODING_AES_KEY_RE.test(trimmed)) {
    return "WeCom EncodingAESKey must be exactly 43 Base64 characters.";
  }
  if (Buffer.from(`${trimmed}=`, "base64").length !== 32) {
    return "WeCom EncodingAESKey must decode to exactly 32 bytes.";
  }
  return undefined;
}
