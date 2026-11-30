// @effect-diagnostics nodeBuiltinImport:off -- Permission fingerprinting hashes manifest declarations via node:crypto.
import * as NodeCrypto from "node:crypto";

import * as Schema from "effect/Schema";

import type { CoBytePluginManifest } from "@cobyte/plugin-sdk/manifest";
import { DEFAULT_DENIED_DOMAINS, type EgressPolicy } from "./egressGuard.ts";

export const BOT_CHANNEL_PLUGIN_IDS = [
  "community.napcat-qq",
  "builtin.channel-qq-official",
  "builtin.channel-feishu",
  "builtin.channel-dingtalk",
  "builtin.channel-telegram",
  "builtin.channel-wecom",
] as const;

const BOT_CHANNEL_PLUGIN_ID_SET: ReadonlySet<string> = new Set(BOT_CHANNEL_PLUGIN_IDS);

export function isBotChannelPluginId(pluginId: string): boolean {
  return BOT_CHANNEL_PLUGIN_ID_SET.has(pluginId);
}

export const EgressGuardConfigSchema = Schema.Struct({
  mode: Schema.Literals(["strict", "audit-only"]),
  allowedHosts: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  allowLoopbackHosts: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  deniedDomains: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  allowUdp: Schema.Boolean,
});
export type EgressGuardConfig = typeof EgressGuardConfigSchema.Type;

export const TokenOptimizerConfigSchema = Schema.Struct({
  cacheGuardActive: Schema.Boolean,
  steadyStateTargetPct: Schema.Int.check(Schema.isBetween({ minimum: 50, maximum: 99 })),
  xrayHonestyMode: Schema.Literals(["strict-no-fabrication"]),
  showStatusBarMetrics: Schema.Boolean,
  watchdogEnabled: Schema.Boolean,
  watchdogWarnAfterSec: Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 600 })),
  watchdogCriticalAfterSec: Schema.Int.check(Schema.isBetween({ minimum: 30, maximum: 1800 })),
});
export type TokenOptimizerConfig = typeof TokenOptimizerConfigSchema.Type;

export const BotsCoreConfigSchema = Schema.Struct({
  soulPrefixGuard: Schema.Boolean,
  memoryMode: Schema.Literals(["append-only"]),
  autoReplyEnabled: Schema.Boolean,
  replyMaxChars: Schema.Int.check(Schema.isBetween({ minimum: 200, maximum: 4000 })),
  turnWaitTimeoutSec: Schema.Int.check(Schema.isBetween({ minimum: 15, maximum: 600 })),
});
export type BotsCoreConfig = typeof BotsCoreConfigSchema.Type;

export const NapcatQqConfigSchema = Schema.Struct({
  endpointMode: Schema.Literals(["loopback-only"]),
  oneBotBaseUrl: Schema.String.check(Schema.isMinLength(1)),
  allowedHosts: Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(
    Schema.isMinLength(1),
  ),
  rateLimitPerMin: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600 })),
  webhookRoute: Schema.String.check(Schema.isMinLength(1)),
  webhookAuthMode: Schema.Literals(["onebot-hmac", "hmac-and-bearer"]),
  tokenSecretRef: Schema.String.check(Schema.isMinLength(1)),
  allowedUserIds: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  allowedGroupIds: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  requireAtInGroup: Schema.Boolean,
});
export type NapcatQqConfig = typeof NapcatQqConfigSchema.Type;

export const QqOfficialConfigSchema = Schema.Struct({
  appId: Schema.String,
  sandbox: Schema.Boolean,
  transportMode: Schema.Literals(["websocket", "webhook"]),
  autoConnect: Schema.Boolean,
  webhookRoute: Schema.String.check(Schema.isMinLength(1)),
  rateLimitPerMin: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600 })),
  clientSecretRef: Schema.String.check(Schema.isMinLength(1)),
  allowedUserIds: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  allowedGroupIds: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  requireAtInGroup: Schema.Boolean,
});
export type QqOfficialConfig = typeof QqOfficialConfigSchema.Type;

export const FeishuConfigSchema = Schema.Struct({
  domain: Schema.Literals(["feishu", "lark"]),
  appId: Schema.String,
  transportMode: Schema.Literals(["websocket", "webhook"]),
  autoConnect: Schema.Boolean,
  webhookRoute: Schema.String.check(Schema.isMinLength(1)),
  rateLimitPerMin: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600 })),
  appSecretRef: Schema.String.check(Schema.isMinLength(1)),
  verificationTokenRef: Schema.String.check(Schema.isMinLength(1)),
  encryptKeyRef: Schema.String.check(Schema.isMinLength(1)),
  allowedUserIds: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  allowedGroupIds: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  requireAtInGroup: Schema.Boolean,
});
export type FeishuConfig = typeof FeishuConfigSchema.Type;

export const DingTalkConfigSchema = Schema.Struct({
  clientId: Schema.String,
  robotCode: Schema.String,
  autoConnect: Schema.Boolean,
  clientSecretRef: Schema.String.check(Schema.isMinLength(1)),
  allowedUserIds: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  allowedGroupIds: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  requireAtInGroup: Schema.Boolean,
});
export type DingTalkConfig = typeof DingTalkConfigSchema.Type;

export const TelegramConfigSchema = Schema.Struct({
  apiBaseUrl: Schema.Literal("https://api.telegram.org"),
  pollingIntervalSec: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 })),
  autoConnect: Schema.Boolean,
  botTokenRef: Schema.String.check(Schema.isMinLength(1)),
  allowedUserIds: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  allowedGroupIds: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  requireAtInGroup: Schema.Boolean,
});
export type TelegramConfig = typeof TelegramConfigSchema.Type;

export const WeComConfigSchema = Schema.Struct({
  corpId: Schema.String,
  agentId: Schema.String,
  apiBaseUrl: Schema.Literal("https://qyapi.weixin.qq.com"),
  webhookRoute: Schema.String.check(Schema.isMinLength(1)),
  rateLimitPerMin: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600 })),
  corpSecretRef: Schema.String.check(Schema.isMinLength(1)),
  callbackTokenRef: Schema.String.check(Schema.isMinLength(1)),
  encodingAesKeyRef: Schema.String.check(Schema.isMinLength(1)),
  allowedUserIds: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
});
export type WeComConfig = typeof WeComConfigSchema.Type;

export const LegacyImporterConfigSchema = Schema.Struct({
  deferLockedStateDb: Schema.Boolean,
});
export type LegacyImporterConfig = typeof LegacyImporterConfigSchema.Type;

export const DEFAULT_BUILTIN_PLUGIN_CONFIGS: Readonly<
  Record<string, Readonly<Record<string, unknown>>>
> = {
  "builtin.egress-guard": {
    mode: "audit-only",
    allowedHosts: ["*"],
    allowLoopbackHosts: ["127.0.0.1", "localhost", "::1"],
    deniedDomains: [...DEFAULT_DENIED_DOMAINS],
    allowUdp: false,
  } satisfies EgressGuardConfig,
  "builtin.token-optimizer": {
    cacheGuardActive: true,
    steadyStateTargetPct: 90,
    xrayHonestyMode: "strict-no-fabrication",
    showStatusBarMetrics: true,
    watchdogEnabled: true,
    watchdogWarnAfterSec: 45,
    watchdogCriticalAfterSec: 120,
  } satisfies TokenOptimizerConfig,
  "builtin.bots-core": {
    soulPrefixGuard: true,
    memoryMode: "append-only",
    autoReplyEnabled: true,
    replyMaxChars: 1500,
    turnWaitTimeoutSec: 120,
  } satisfies BotsCoreConfig,
  "community.napcat-qq": {
    endpointMode: "loopback-only",
    oneBotBaseUrl: "http://127.0.0.1:3000",
    allowedHosts: ["127.0.0.1", "localhost", "::1"],
    rateLimitPerMin: 50,
    webhookRoute: "/api/plugins/community.napcat-qq/onebot/event",
    webhookAuthMode: "onebot-hmac",
    tokenSecretRef: "cobyte.napcat.webhook_token",
    allowedUserIds: [],
    allowedGroupIds: [],
    requireAtInGroup: true,
  } satisfies NapcatQqConfig,
  "builtin.channel-qq-official": {
    appId: "",
    sandbox: false,
    transportMode: "websocket",
    autoConnect: true,
    webhookRoute: "/api/plugins/builtin.channel-qq-official/webhook",
    rateLimitPerMin: 60,
    clientSecretRef: "cobyte.qq_official.client_secret",
    allowedUserIds: [],
    allowedGroupIds: [],
    requireAtInGroup: true,
  } satisfies QqOfficialConfig,
  "builtin.channel-feishu": {
    domain: "feishu",
    appId: "",
    transportMode: "websocket",
    autoConnect: true,
    webhookRoute: "/api/plugins/builtin.channel-feishu/webhook",
    rateLimitPerMin: 60,
    appSecretRef: "cobyte.feishu.app_secret",
    verificationTokenRef: "cobyte.feishu.verification_token",
    encryptKeyRef: "cobyte.feishu.encrypt_key",
    allowedUserIds: [],
    allowedGroupIds: [],
    requireAtInGroup: true,
  } satisfies FeishuConfig,
  "builtin.channel-dingtalk": {
    clientId: "",
    robotCode: "",
    autoConnect: true,
    clientSecretRef: "cobyte.dingtalk.client_secret",
    allowedUserIds: [],
    allowedGroupIds: [],
    requireAtInGroup: true,
  } satisfies DingTalkConfig,
  "builtin.channel-telegram": {
    apiBaseUrl: "https://api.telegram.org",
    pollingIntervalSec: 2,
    autoConnect: true,
    botTokenRef: "cobyte.telegram.bot_token",
    allowedUserIds: [],
    allowedGroupIds: [],
    requireAtInGroup: true,
  } satisfies TelegramConfig,
  "builtin.channel-wecom": {
    corpId: "",
    agentId: "",
    apiBaseUrl: "https://qyapi.weixin.qq.com",
    webhookRoute: "/api/plugins/builtin.channel-wecom/webhook",
    rateLimitPerMin: 60,
    corpSecretRef: "cobyte.wecom.corp_secret",
    callbackTokenRef: "cobyte.wecom.callback_token",
    encodingAesKeyRef: "cobyte.wecom.encoding_aes_key",
    allowedUserIds: [],
  } satisfies WeComConfig,
  "builtin.legacy-importer": {
    deferLockedStateDb: true,
  } satisfies LegacyImporterConfig,
};

const SENSITIVE_KEY_PATTERN =
  /(^|[_-])(token|api[_-]?key|aes[_-]?key|encrypt[_-]?key|password|passwd|secret|private[_-]?key|access[_-]?key|client[_-]?secret|app[_-]?secret|corp[_-]?secret|auth[_-]?header|bearer)($|[_-])/i;

const ALLOWED_NON_SECRET_KEYS = new Set([
  "secretref",
  "secretrefs",
  "secretnamespaces",
  "tokenbudget",
  "tokencount",
  "tokenlimit",
  "tokenoptimizer",
]);

const PLAINTEXT_SECRET_VALUE_PATTERNS: ReadonlyArray<RegExp> = [
  /^sk-[A-Za-z0-9_-]{12,}$/,
  /^gh[pousr]_[A-Za-z0-9_]{12,}$/,
  /^xox[baprs]-[A-Za-z0-9-]{10,}$/,
  /^AIza[0-9A-Za-z_-]{20,}$/,
  /^\d{5,20}:[A-Za-z0-9_-]{20,}$/,
  /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/,
];

const SAFE_SECRET_REF_VALUE_RE =
  /^(?:cobyte\.[a-z0-9_]+\.[A-Za-z0-9_-]{1,128}|secret-ref:[A-Za-z0-9._:-]+|\$secret:[A-Za-z0-9._:-]+|\[REDACTED\])$/;

function isSafeSecretReferenceString(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length === 0 || SAFE_SECRET_REF_VALUE_RE.test(trimmed);
}

function splitCamelCaseKey(key: string): string {
  return key.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
}

function isSecretRefKey(key: string): boolean {
  const lower = key.toLowerCase();
  return lower.endsWith("secretref") || lower.endsWith("tokenref") || lower.endsWith("keyref");
}

/** Rejects plaintext credential keys (including camelCase) or token-like values in YAML/MCP config payloads without echoing them. */
export function findPlaintextSecretViolation(value: unknown, path = "config"): string | undefined {
  if (typeof value === "string") {
    if (!isSafeSecretReferenceString(value)) {
      for (const pattern of PLAINTEXT_SECRET_VALUE_PATTERNS) {
        if (pattern.test(value.trim())) {
          return `Plaintext secret-like value is forbidden at "${path}". Use a secret-ref instead.`;
        }
      }
    }
    return undefined;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findPlaintextSecretViolation(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return undefined;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const normalizedKey = key.toLowerCase().replace(/[^a-z0-9]/g, "");
      const childPath = `${path}.${key}`;
      if (isSecretRefKey(key)) {
        if (typeof entry !== "string" || !isSafeSecretReferenceString(entry)) {
          return `Secret reference field "${childPath}" must contain a valid secret reference (not an inline plaintext secret).`;
        }
        continue;
      }
      const wordKey = splitCamelCaseKey(key);
      if (SENSITIVE_KEY_PATTERN.test(wordKey) && !ALLOWED_NON_SECRET_KEYS.has(normalizedKey)) {
        if (typeof entry === "string" && !isSafeSecretReferenceString(entry)) {
          return `Plaintext credential field "${childPath}" is forbidden in plugins.yml. Use a secretRef via ServerSecretStore.`;
        }
        if (entry !== undefined && entry !== null && typeof entry !== "string") {
          return `Sensitive credential field "${childPath}" cannot store inline structured values in plugins.yml.`;
        }
      }
      const nested = findPlaintextSecretViolation(entry, childPath);
      if (nested) return nested;
    }
  }
  return undefined;
}

export function getDefaultPluginConfig(pluginId: string): Readonly<Record<string, unknown>> {
  const base = DEFAULT_BUILTIN_PLUGIN_CONFIGS[pluginId];
  if (!base) return {};
  return structuredClone(base);
}

export type PluginConfigValidationResult =
  | { readonly ok: true; readonly config: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly message: string };

const decodeEgressGuardConfig = Schema.decodeUnknownSync(EgressGuardConfigSchema);
const decodeTokenOptimizerConfig = Schema.decodeUnknownSync(TokenOptimizerConfigSchema);
const decodeBotsCoreConfig = Schema.decodeUnknownSync(BotsCoreConfigSchema);
const decodeNapcatQqConfig = Schema.decodeUnknownSync(NapcatQqConfigSchema);
const decodeQqOfficialConfig = Schema.decodeUnknownSync(QqOfficialConfigSchema);
const decodeFeishuConfig = Schema.decodeUnknownSync(FeishuConfigSchema);
const decodeDingTalkConfig = Schema.decodeUnknownSync(DingTalkConfigSchema);
const decodeTelegramConfig = Schema.decodeUnknownSync(TelegramConfigSchema);
const decodeWeComConfig = Schema.decodeUnknownSync(WeComConfigSchema);
const decodeLegacyImporterConfig = Schema.decodeUnknownSync(LegacyImporterConfigSchema);

const BUILTIN_SCHEMA_VALIDATORS: Readonly<
  Record<string, (value: unknown) => Readonly<Record<string, unknown>>>
> = {
  "builtin.egress-guard": (v) => decodeEgressGuardConfig(v) as Readonly<Record<string, unknown>>,
  "builtin.token-optimizer": (v) =>
    decodeTokenOptimizerConfig(v) as Readonly<Record<string, unknown>>,
  "builtin.bots-core": (v) => decodeBotsCoreConfig(v) as Readonly<Record<string, unknown>>,
  "community.napcat-qq": (v) => decodeNapcatQqConfig(v) as Readonly<Record<string, unknown>>,
  "builtin.channel-qq-official": (v) =>
    decodeQqOfficialConfig(v) as Readonly<Record<string, unknown>>,
  "builtin.channel-feishu": (v) => decodeFeishuConfig(v) as Readonly<Record<string, unknown>>,
  "builtin.channel-dingtalk": (v) => decodeDingTalkConfig(v) as Readonly<Record<string, unknown>>,
  "builtin.channel-telegram": (v) => decodeTelegramConfig(v) as Readonly<Record<string, unknown>>,
  "builtin.channel-wecom": (v) => decodeWeComConfig(v) as Readonly<Record<string, unknown>>,
  "builtin.legacy-importer": (v) =>
    decodeLegacyImporterConfig(v) as Readonly<Record<string, unknown>>,
};

function normalizeHostList(items: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const item of items) {
    const clean = item.trim().toLowerCase();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function normalizeIdList(items: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const item of items) {
    const clean = item.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

/** Merges user/plugin Egress config with mandatory DEFAULT_DENIED_DOMAINS baseline protection. */
export function buildEffectiveEgressPolicy(
  rawConfig: Readonly<Record<string, unknown>>,
): EgressPolicy {
  const defaults = DEFAULT_BUILTIN_PLUGIN_CONFIGS["builtin.egress-guard"] as EgressGuardConfig;
  const merged: unknown = { ...defaults, ...rawConfig };
  const parsed = decodeEgressGuardConfig(merged);
  return {
    mode: parsed.mode,
    allowedHosts: normalizeHostList(parsed.allowedHosts),
    allowLoopbackHosts: normalizeHostList(parsed.allowLoopbackHosts),
    deniedDomains: normalizeHostList([...DEFAULT_DENIED_DOMAINS, ...parsed.deniedDomains]),
    allowUdp: parsed.allowUdp,
  };
}

function validateChannelWebhookRoute(pluginId: string, routeRaw: string): string | undefined {
  const route = routeRaw.trim();
  const prefix = `/api/plugins/${pluginId}/`;
  if (
    !route.startsWith(prefix) ||
    route.length <= prefix.length ||
    route.length > prefix.length + 128 ||
    !/^\/api\/plugins\/[a-z0-9.-]+\/[A-Za-z0-9._/-]{1,128}$/.test(route) ||
    route.includes("..") ||
    route.includes("//") ||
    route.endsWith("/") ||
    route === `${prefix}health`
  ) {
    return `Invalid config for "${pluginId}": webhookRoute must stay under "${prefix}<path>" without traversal or /health collision.`;
  }
  return undefined;
}

function validateNamespacedSecretRef(
  pluginId: string,
  field: string,
  namespace: string,
  refRaw: string,
): string | undefined {
  const ref = refRaw.trim();
  const prefix = `${namespace}.`;
  if (!ref.startsWith(prefix)) {
    return `Invalid config for "${pluginId}": ${field} must match "${namespace}.<key>" with [A-Za-z0-9_-] key characters.`;
  }
  const key = ref.slice(prefix.length);
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(key)) {
    return `Invalid config for "${pluginId}": ${field} must match "${namespace}.<key>" with [A-Za-z0-9_-] key characters.`;
  }
  return undefined;
}

function validateIdsWithRegex(
  pluginId: string,
  field: string,
  ids: ReadonlyArray<string>,
  pattern: RegExp,
  label: string,
): string | undefined {
  for (const id of ids) {
    if (!pattern.test(id.trim())) {
      return `Invalid config for "${pluginId}": ${field} entry "${id}" must be a valid ${label}.`;
    }
  }
  return undefined;
}

const QQ_NUMERIC_ID_RE = /^[1-9]\d{0,15}$/;
const QQ_APP_ID_RE = /^[1-9]\d{4,20}$/;
const OPEN_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const FEISHU_APP_ID_RE = /^[A-Za-z0-9_-]{4,128}$/;
const DINGTALK_ID_RE = /^[A-Za-z0-9._-]{4,128}$/;
const DINGTALK_USER_ID_RE = /^[A-Za-z0-9$:._=-]{1,160}$/;
const DINGTALK_GROUP_ID_RE = /^[A-Za-z0-9+/=._:-]{1,160}$/;
const TELEGRAM_USER_ID_RE = /^[1-9]\d{0,19}$/;
const TELEGRAM_GROUP_ID_RE = /^-?[1-9]\d{0,19}$/;
const WECOM_CORP_ID_RE = /^[A-Za-z0-9_-]{4,128}$/;
const WECOM_AGENT_ID_RE = /^[1-9]\d{0,15}$/;
const WECOM_USER_ID_RE = /^[A-Za-z0-9._@-]{1,128}$/;
const STRICT_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

function validateNapcatQqSemantics(cfg: NapcatQqConfig): string | undefined {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(cfg.oneBotBaseUrl.trim());
  } catch {
    return 'Invalid config for "community.napcat-qq": oneBotBaseUrl must be a valid http(s) URL.';
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return 'Invalid config for "community.napcat-qq": oneBotBaseUrl protocol must be http or https.';
  }
  if (parsedUrl.username || parsedUrl.password || parsedUrl.search || parsedUrl.hash) {
    return 'Invalid config for "community.napcat-qq": oneBotBaseUrl must not contain credentials, query parameters, or fragments.';
  }
  const normalizedHost = parsedUrl.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (cfg.endpointMode === "loopback-only" && !STRICT_LOOPBACK_HOSTS.has(normalizedHost)) {
    return `Invalid config for "community.napcat-qq": oneBotBaseUrl host "${normalizedHost}" is forbidden in loopback-only mode (allowed: 127.0.0.1, localhost, ::1).`;
  }
  if (cfg.endpointMode === "loopback-only") {
    for (const allowedHost of cfg.allowedHosts) {
      const cleanHost = allowedHost
        .trim()
        .toLowerCase()
        .replace(/^\[|\]$/g, "");
      if (!STRICT_LOOPBACK_HOSTS.has(cleanHost)) {
        return `Invalid config for "community.napcat-qq": allowedHosts entry "${allowedHost}" is forbidden in loopback-only mode.`;
      }
    }
  }
  return (
    validateChannelWebhookRoute("community.napcat-qq", cfg.webhookRoute) ??
    validateNamespacedSecretRef(
      "community.napcat-qq",
      "tokenSecretRef",
      "cobyte.napcat",
      cfg.tokenSecretRef,
    ) ??
    validateIdsWithRegex(
      "community.napcat-qq",
      "allowedUserIds",
      cfg.allowedUserIds,
      QQ_NUMERIC_ID_RE,
      "positive numeric QQ ID",
    ) ??
    validateIdsWithRegex(
      "community.napcat-qq",
      "allowedGroupIds",
      cfg.allowedGroupIds,
      QQ_NUMERIC_ID_RE,
      "positive numeric QQ group ID",
    )
  );
}

function validateQqOfficialSemantics(cfg: QqOfficialConfig): string | undefined {
  const appId = cfg.appId.trim();
  if (appId.length > 0 && !QQ_APP_ID_RE.test(appId)) {
    return 'Invalid config for "builtin.channel-qq-official": appId must be empty or a numeric QQ Bot AppID.';
  }
  return (
    validateChannelWebhookRoute("builtin.channel-qq-official", cfg.webhookRoute) ??
    validateNamespacedSecretRef(
      "builtin.channel-qq-official",
      "clientSecretRef",
      "cobyte.qq_official",
      cfg.clientSecretRef,
    ) ??
    validateIdsWithRegex(
      "builtin.channel-qq-official",
      "allowedUserIds",
      cfg.allowedUserIds,
      OPEN_ID_RE,
      "QQ OpenID",
    ) ??
    validateIdsWithRegex(
      "builtin.channel-qq-official",
      "allowedGroupIds",
      cfg.allowedGroupIds,
      OPEN_ID_RE,
      "QQ Group OpenID",
    )
  );
}

function validateFeishuSemantics(cfg: FeishuConfig): string | undefined {
  const appId = cfg.appId.trim();
  if (appId.length > 0 && !FEISHU_APP_ID_RE.test(appId)) {
    return 'Invalid config for "builtin.channel-feishu": appId must be empty or a valid Feishu/Lark App ID.';
  }
  return (
    validateChannelWebhookRoute("builtin.channel-feishu", cfg.webhookRoute) ??
    validateNamespacedSecretRef(
      "builtin.channel-feishu",
      "appSecretRef",
      "cobyte.feishu",
      cfg.appSecretRef,
    ) ??
    validateNamespacedSecretRef(
      "builtin.channel-feishu",
      "verificationTokenRef",
      "cobyte.feishu",
      cfg.verificationTokenRef,
    ) ??
    validateNamespacedSecretRef(
      "builtin.channel-feishu",
      "encryptKeyRef",
      "cobyte.feishu",
      cfg.encryptKeyRef,
    ) ??
    validateIdsWithRegex(
      "builtin.channel-feishu",
      "allowedUserIds",
      cfg.allowedUserIds,
      OPEN_ID_RE,
      "Feishu open_id/user_id",
    ) ??
    validateIdsWithRegex(
      "builtin.channel-feishu",
      "allowedGroupIds",
      cfg.allowedGroupIds,
      OPEN_ID_RE,
      "Feishu chat_id",
    )
  );
}

function validateDingTalkSemantics(cfg: DingTalkConfig): string | undefined {
  const clientId = cfg.clientId.trim();
  if (clientId.length > 0 && !DINGTALK_ID_RE.test(clientId)) {
    return 'Invalid config for "builtin.channel-dingtalk": clientId must be empty or a valid DingTalk Client ID / AppKey.';
  }
  const robotCode = cfg.robotCode.trim();
  if (robotCode.length > 0 && !DINGTALK_ID_RE.test(robotCode)) {
    return 'Invalid config for "builtin.channel-dingtalk": robotCode must be empty or a valid DingTalk Robot Code.';
  }
  return (
    validateNamespacedSecretRef(
      "builtin.channel-dingtalk",
      "clientSecretRef",
      "cobyte.dingtalk",
      cfg.clientSecretRef,
    ) ??
    validateIdsWithRegex(
      "builtin.channel-dingtalk",
      "allowedUserIds",
      cfg.allowedUserIds,
      DINGTALK_USER_ID_RE,
      "DingTalk staffId/senderId",
    ) ??
    validateIdsWithRegex(
      "builtin.channel-dingtalk",
      "allowedGroupIds",
      cfg.allowedGroupIds,
      DINGTALK_GROUP_ID_RE,
      "DingTalk conversationId",
    )
  );
}

function validateTelegramSemantics(cfg: TelegramConfig): string | undefined {
  return (
    validateNamespacedSecretRef(
      "builtin.channel-telegram",
      "botTokenRef",
      "cobyte.telegram",
      cfg.botTokenRef,
    ) ??
    validateIdsWithRegex(
      "builtin.channel-telegram",
      "allowedUserIds",
      cfg.allowedUserIds,
      TELEGRAM_USER_ID_RE,
      "Telegram numeric user ID",
    ) ??
    validateIdsWithRegex(
      "builtin.channel-telegram",
      "allowedGroupIds",
      cfg.allowedGroupIds,
      TELEGRAM_GROUP_ID_RE,
      "Telegram numeric chat/group ID",
    )
  );
}

function validateWeComSemantics(cfg: WeComConfig): string | undefined {
  const corpId = cfg.corpId.trim();
  if (corpId.length > 0 && !WECOM_CORP_ID_RE.test(corpId)) {
    return 'Invalid config for "builtin.channel-wecom": corpId must be empty or a valid WeCom CorpID.';
  }
  const agentId = cfg.agentId.trim();
  if (agentId.length > 0 && !WECOM_AGENT_ID_RE.test(agentId)) {
    return 'Invalid config for "builtin.channel-wecom": agentId must be empty or a positive numeric WeCom AgentID.';
  }
  return (
    validateChannelWebhookRoute("builtin.channel-wecom", cfg.webhookRoute) ??
    validateNamespacedSecretRef(
      "builtin.channel-wecom",
      "corpSecretRef",
      "cobyte.wecom",
      cfg.corpSecretRef,
    ) ??
    validateNamespacedSecretRef(
      "builtin.channel-wecom",
      "callbackTokenRef",
      "cobyte.wecom",
      cfg.callbackTokenRef,
    ) ??
    validateNamespacedSecretRef(
      "builtin.channel-wecom",
      "encodingAesKeyRef",
      "cobyte.wecom",
      cfg.encodingAesKeyRef,
    ) ??
    validateIdsWithRegex(
      "builtin.channel-wecom",
      "allowedUserIds",
      cfg.allowedUserIds,
      WECOM_USER_ID_RE,
      "WeCom UserID",
    )
  );
}

/** Validates and merges a plugin configuration patch/snapshot against builtin schemas and secret rules. */
export function validatePluginConfig(
  pluginId: string,
  inputConfig: Readonly<Record<string, unknown>> | undefined,
  baseConfig?: Readonly<Record<string, unknown>> | undefined,
): PluginConfigValidationResult {
  if (
    inputConfig !== undefined &&
    (inputConfig === null || typeof inputConfig !== "object" || Array.isArray(inputConfig))
  ) {
    return { ok: false, message: `Plugin "${pluginId}" config must be a JSON/YAML object.` };
  }
  const merged: Record<string, unknown> = {
    ...getDefaultPluginConfig(pluginId),
    ...baseConfig,
    ...inputConfig,
  };
  const secretViolation = findPlaintextSecretViolation(merged, `plugins.${pluginId}.config`);
  if (secretViolation) {
    return { ok: false, message: secretViolation };
  }

  const validator = BUILTIN_SCHEMA_VALIDATORS[pluginId];
  if (!validator) {
    return { ok: true, config: merged };
  }

  const knownKeys = new Set(Object.keys(getDefaultPluginConfig(pluginId)));
  for (const key of Object.keys(merged)) {
    if (!knownKeys.has(key)) {
      return {
        ok: false,
        message: `Unknown config field "${key}" for plugin "${pluginId}".`,
      };
    }
  }

  try {
    const decoded = validator(merged);
    if (pluginId === "builtin.egress-guard") {
      const effective = buildEffectiveEgressPolicy(decoded);
      return {
        ok: true,
        config: {
          mode: effective.mode,
          allowedHosts: [...effective.allowedHosts],
          allowLoopbackHosts: [...effective.allowLoopbackHosts],
          deniedDomains: [...effective.deniedDomains],
          allowUdp: effective.allowUdp,
        },
      };
    }
    if (pluginId === "builtin.token-optimizer") {
      const cfg = decoded as unknown as TokenOptimizerConfig;
      if (cfg.watchdogCriticalAfterSec <= cfg.watchdogWarnAfterSec) {
        return {
          ok: false,
          message:
            'Invalid config for "builtin.token-optimizer": watchdogCriticalAfterSec must be greater than watchdogWarnAfterSec.',
        };
      }
    }
    if (pluginId === "community.napcat-qq") {
      const cfg = decoded as unknown as NapcatQqConfig;
      const err = validateNapcatQqSemantics(cfg);
      if (err) return { ok: false, message: err };
      return {
        ok: true,
        config: {
          ...cfg,
          oneBotBaseUrl: cfg.oneBotBaseUrl.trim().replace(/\/+$/, ""),
          allowedHosts: [...normalizeHostList(cfg.allowedHosts)],
          webhookRoute: cfg.webhookRoute.trim(),
          tokenSecretRef: cfg.tokenSecretRef.trim(),
          allowedUserIds: [...normalizeIdList(cfg.allowedUserIds)],
          allowedGroupIds: [...normalizeIdList(cfg.allowedGroupIds)],
        },
      };
    }
    if (pluginId === "builtin.channel-qq-official") {
      const cfg = decoded as unknown as QqOfficialConfig;
      const err = validateQqOfficialSemantics(cfg);
      if (err) return { ok: false, message: err };
      return {
        ok: true,
        config: {
          ...cfg,
          appId: cfg.appId.trim(),
          webhookRoute: cfg.webhookRoute.trim(),
          clientSecretRef: cfg.clientSecretRef.trim(),
          allowedUserIds: [...normalizeIdList(cfg.allowedUserIds)],
          allowedGroupIds: [...normalizeIdList(cfg.allowedGroupIds)],
        },
      };
    }
    if (pluginId === "builtin.channel-feishu") {
      const cfg = decoded as unknown as FeishuConfig;
      const err = validateFeishuSemantics(cfg);
      if (err) return { ok: false, message: err };
      return {
        ok: true,
        config: {
          ...cfg,
          appId: cfg.appId.trim(),
          webhookRoute: cfg.webhookRoute.trim(),
          appSecretRef: cfg.appSecretRef.trim(),
          verificationTokenRef: cfg.verificationTokenRef.trim(),
          encryptKeyRef: cfg.encryptKeyRef.trim(),
          allowedUserIds: [...normalizeIdList(cfg.allowedUserIds)],
          allowedGroupIds: [...normalizeIdList(cfg.allowedGroupIds)],
        },
      };
    }
    if (pluginId === "builtin.channel-dingtalk") {
      const cfg = decoded as unknown as DingTalkConfig;
      const err = validateDingTalkSemantics(cfg);
      if (err) return { ok: false, message: err };
      return {
        ok: true,
        config: {
          ...cfg,
          clientId: cfg.clientId.trim(),
          robotCode: cfg.robotCode.trim(),
          clientSecretRef: cfg.clientSecretRef.trim(),
          allowedUserIds: [...normalizeIdList(cfg.allowedUserIds)],
          allowedGroupIds: [...normalizeIdList(cfg.allowedGroupIds)],
        },
      };
    }
    if (pluginId === "builtin.channel-telegram") {
      const cfg = decoded as unknown as TelegramConfig;
      const err = validateTelegramSemantics(cfg);
      if (err) return { ok: false, message: err };
      return {
        ok: true,
        config: {
          ...cfg,
          botTokenRef: cfg.botTokenRef.trim(),
          allowedUserIds: [...normalizeIdList(cfg.allowedUserIds)],
          allowedGroupIds: [...normalizeIdList(cfg.allowedGroupIds)],
        },
      };
    }
    if (pluginId === "builtin.channel-wecom") {
      const cfg = decoded as unknown as WeComConfig;
      const err = validateWeComSemantics(cfg);
      if (err) return { ok: false, message: err };
      return {
        ok: true,
        config: {
          ...cfg,
          corpId: cfg.corpId.trim(),
          agentId: cfg.agentId.trim(),
          webhookRoute: cfg.webhookRoute.trim(),
          corpSecretRef: cfg.corpSecretRef.trim(),
          callbackTokenRef: cfg.callbackTokenRef.trim(),
          encodingAesKeyRef: cfg.encodingAesKeyRef.trim(),
          allowedUserIds: [...normalizeIdList(cfg.allowedUserIds)],
        },
      };
    }
    return { ok: true, config: decoded };
  } catch (cause) {
    return {
      ok: false,
      message: `Invalid config for "${pluginId}": ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
}

/** Computes a deterministic SHA-256 fingerprint over a plugin manifest's declared security permissions. */
export function computePluginPermissionsFingerprint(manifest: CoBytePluginManifest): string {
  const canonical = {
    execution: manifest.execution,
    trust: manifest.trust,
    rpcScopes: [...(manifest.permissions.rpcScopes ?? [])].sort(),
    networkHosts: [...(manifest.permissions.networkHosts ?? [])].sort(),
    secretNamespaces: [...(manifest.permissions.secretNamespaces ?? [])].sort(),
    storage: manifest.permissions.storage ?? "none",
    hooks: [...(manifest.permissions.hooks ?? [])]
      .map((h) => ({ name: h.name, onError: h.onError, timeoutMs: h.timeoutMs }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
  return NodeCrypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export interface PrivilegeAssessment {
  readonly requiresApproval: boolean;
  readonly riskLevel: "normal" | "high";
  readonly reasons: ReadonlyArray<string>;
}

function listAddedStrings(
  prev: ReadonlyArray<string>,
  next: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const prevSet = new Set(prev.map((s) => s.trim().toLowerCase()));
  return next.filter((item) => !prevSet.has(item.trim().toLowerCase()));
}

function listRemovedStrings(
  prev: ReadonlyArray<string>,
  next: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const nextSet = new Set(next.map((s) => s.trim().toLowerCase()));
  return prev.filter((item) => !nextSet.has(item.trim().toLowerCase()));
}

function listChangedConfigKeys(
  prevConfig: Readonly<Record<string, unknown>>,
  nextConfig: Readonly<Record<string, unknown>>,
): ReadonlyArray<string> {
  const keys = new Set([...Object.keys(prevConfig), ...Object.keys(nextConfig)]);
  const changed: Array<string> = [];
  for (const key of keys) {
    if (JSON.stringify(prevConfig[key]) !== JSON.stringify(nextConfig[key])) {
      changed.push(key);
    }
  }
  return changed.sort();
}

/** Classifies whether a config patch touches firewall weakening/mode changes, bot channels, or sensitive permission expansion. */
export function assessConfigPatchPrivilege(input: {
  readonly pluginId: string;
  readonly prevConfig: Readonly<Record<string, unknown>>;
  readonly nextConfig: Readonly<Record<string, unknown>>;
  readonly rawPatch?: Readonly<Record<string, unknown>> | undefined;
}): PrivilegeAssessment {
  const reasons: Array<string> = [];

  if (input.pluginId === "builtin.egress-guard") {
    const prev = buildEffectiveEgressPolicy(input.prevConfig);
    const next = buildEffectiveEgressPolicy(input.nextConfig);

    if (prev.mode !== next.mode) {
      reasons.push(`egress-mode-change:${prev.mode}->${next.mode}`);
    }
    const addedAllowed = listAddedStrings(prev.allowedHosts, next.allowedHosts);
    if (addedAllowed.length > 0) {
      reasons.push(`egress-allowed-hosts-expanded:${addedAllowed.join(",")}`);
    }
    const addedLoopback = listAddedStrings(prev.allowLoopbackHosts, next.allowLoopbackHosts);
    const removedLoopback = listRemovedStrings(prev.allowLoopbackHosts, next.allowLoopbackHosts);
    if (addedLoopback.length > 0 || removedLoopback.length > 0) {
      reasons.push("egress-loopback-hosts-changed");
    }
    if (!prev.allowUdp && next.allowUdp) {
      reasons.push("egress-udp-enabled");
    }
    if (Array.isArray(input.rawPatch?.deniedDomains)) {
      const requestedDenied = new Set(
        input.rawPatch.deniedDomains
          .filter((d): d is string => typeof d === "string")
          .map((d) => d.trim().toLowerCase()),
      );
      const removedBaseline = DEFAULT_DENIED_DOMAINS.filter((d) => !requestedDenied.has(d));
      const removedPrev = prev.deniedDomains.filter((d) => !requestedDenied.has(d));
      if (removedBaseline.length > 0 || removedPrev.length > 0) {
        reasons.push("egress-denied-domains-removed");
      }
    }
  } else {
    for (const hostKey of ["allowedHosts", "networkHosts"] as const) {
      const prevHosts = Array.isArray(input.prevConfig[hostKey])
        ? (input.prevConfig[hostKey] as ReadonlyArray<unknown>).filter(
            (v): v is string => typeof v === "string",
          )
        : [];
      const nextHosts = Array.isArray(input.nextConfig[hostKey])
        ? (input.nextConfig[hostKey] as ReadonlyArray<unknown>).filter(
            (v): v is string => typeof v === "string",
          )
        : [];
      const added = listAddedStrings(prevHosts, nextHosts);
      if (added.length > 0) {
        reasons.push(`plugin-${hostKey}-expanded:${added.join(",")}`);
      }
    }

    for (const privKey of ["secretNamespaces", "rpcScopes"] as const) {
      const prevVals = Array.isArray(input.prevConfig[privKey])
        ? (input.prevConfig[privKey] as ReadonlyArray<unknown>).filter(
            (v): v is string => typeof v === "string",
          )
        : [];
      const nextVals = Array.isArray(input.nextConfig[privKey])
        ? (input.nextConfig[privKey] as ReadonlyArray<unknown>).filter(
            (v): v is string => typeof v === "string",
          )
        : [];
      const added = listAddedStrings(prevVals, nextVals);
      if (added.length > 0) {
        reasons.push(`plugin-${privKey}-expanded:${added.join(",")}`);
      }
    }

    if (input.pluginId === "builtin.bots-core") {
      const prevGuard = input.prevConfig.soulPrefixGuard !== false;
      const nextGuard = input.nextConfig.soulPrefixGuard !== false;
      if (prevGuard && !nextGuard) {
        reasons.push("bots-soul-prefix-guard-disabled");
      }
    }

    // Fail-closed: ANY config change on any IM bot channel requires main-session human approval via MCP.
    if (isBotChannelPluginId(input.pluginId)) {
      const changedKeys = listChangedConfigKeys(input.prevConfig, input.nextConfig);
      if (changedKeys.length > 0) {
        reasons.push(`bot-channel-config-changed:${changedKeys.join(",")}`);
      }
    }
  }

  return reasons.length > 0
    ? { requiresApproval: true, riskLevel: "high", reasons }
    : { requiresApproval: false, riskLevel: "normal", reasons: [] };
}
