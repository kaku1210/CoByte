import { toStringArray } from "../BotChannelRouter.ts";

const DEFAULT_WEBHOOK_ROUTE = "/api/plugins/community.napcat-qq/onebot/event";
const DEFAULT_SECRET_REF = "cobyte.napcat.webhook_token";
const DEFAULT_ONEBOT_BASE_URL = "http://127.0.0.1:3000";

export interface NormalizedQqOfficialConfig {
  readonly appId: string;
  readonly sandbox: boolean;
  readonly transportMode: "websocket" | "webhook";
  readonly autoConnect: boolean;
  readonly webhookRoute: string;
  readonly rateLimitPerMin: number;
  readonly clientSecretRef: string;
  readonly allowedUserIds: ReadonlyArray<string>;
  readonly allowedGroupIds: ReadonlyArray<string>;
  readonly requireAtInGroup: boolean;
}

export function normalizeQqOfficialConfig(
  raw: Readonly<Record<string, unknown>>,
): NormalizedQqOfficialConfig {
  return {
    appId: typeof raw.appId === "string" ? raw.appId.trim() : "",
    sandbox: raw.sandbox === true,
    transportMode: raw.transportMode === "webhook" ? "webhook" : "websocket",
    autoConnect: raw.autoConnect !== false,
    webhookRoute:
      typeof raw.webhookRoute === "string" && raw.webhookRoute.trim().length > 0
        ? raw.webhookRoute.trim()
        : "/api/plugins/builtin.channel-qq-official/webhook",
    rateLimitPerMin:
      typeof raw.rateLimitPerMin === "number" && Number.isFinite(raw.rateLimitPerMin)
        ? Math.max(1, Math.min(600, Math.trunc(raw.rateLimitPerMin)))
        : 60,
    clientSecretRef:
      typeof raw.clientSecretRef === "string" && raw.clientSecretRef.trim().length > 0
        ? raw.clientSecretRef.trim()
        : "cobyte.qq_official.client_secret",
    allowedUserIds: toStringArray(raw.allowedUserIds),
    allowedGroupIds: toStringArray(raw.allowedGroupIds),
    requireAtInGroup: raw.requireAtInGroup !== false,
  };
}

export interface NormalizedFeishuConfig {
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

export function normalizeFeishuConfig(
  raw: Readonly<Record<string, unknown>>,
): NormalizedFeishuConfig {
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

export interface NormalizedNapCatConfig {
  readonly endpointMode: "loopback-only";
  readonly oneBotBaseUrl: string;
  readonly allowedHosts: ReadonlyArray<string>;
  readonly rateLimitPerMin: number;
  readonly webhookRoute: string;
  readonly webhookAuthMode: "onebot-hmac" | "hmac-and-bearer";
  readonly tokenSecretRef: string;
  readonly allowedUserIds: ReadonlyArray<string>;
  readonly allowedGroupIds: ReadonlyArray<string>;
  readonly requireAtInGroup: boolean;
}

export function normalizeNapCatConfig(
  raw: Readonly<Record<string, unknown>>,
): NormalizedNapCatConfig {
  const allowedHosts = toStringArray(raw.allowedHosts);
  return {
    endpointMode: "loopback-only",
    oneBotBaseUrl:
      typeof raw.oneBotBaseUrl === "string" && raw.oneBotBaseUrl.trim().length > 0
        ? raw.oneBotBaseUrl.trim().replace(/\/+$/, "")
        : DEFAULT_ONEBOT_BASE_URL,
    allowedHosts: allowedHosts.length > 0 ? allowedHosts : ["127.0.0.1", "localhost", "::1"],
    rateLimitPerMin:
      typeof raw.rateLimitPerMin === "number" &&
      Number.isFinite(raw.rateLimitPerMin) &&
      raw.rateLimitPerMin >= 1
        ? Math.min(600, Math.trunc(raw.rateLimitPerMin))
        : 50,
    webhookRoute:
      typeof raw.webhookRoute === "string" && raw.webhookRoute.trim().length > 0
        ? raw.webhookRoute.trim()
        : DEFAULT_WEBHOOK_ROUTE,
    webhookAuthMode: raw.webhookAuthMode === "hmac-and-bearer" ? "hmac-and-bearer" : "onebot-hmac",
    tokenSecretRef:
      typeof raw.tokenSecretRef === "string" && raw.tokenSecretRef.trim().length > 0
        ? raw.tokenSecretRef.trim()
        : DEFAULT_SECRET_REF,
    allowedUserIds: toStringArray(raw.allowedUserIds),
    allowedGroupIds: toStringArray(raw.allowedGroupIds),
    requireAtInGroup: raw.requireAtInGroup !== false,
  };
}
