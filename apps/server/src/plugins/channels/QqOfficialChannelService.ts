// @effect-diagnostics nodeBuiltinImport:off -- QQ Official Ed25519 verification and read-only local config detection use node:crypto, node:fs, node:os, and node:path.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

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
  OFFICIAL_WEBHOOK_SECURITY_HEADERS,
  safeCreateWebSocket,
  safeWebSocketClose,
  safeWebSocketSend,
  type OfficialChannelBaseDeps,
  type OfficialChannelWebhookResult,
} from "./OfficialChannelCommon.ts";

export const QQ_OFFICIAL_PLUGIN_ID = "builtin.channel-qq-official";
const QQ_OFFICIAL_NAMESPACE = "cobyte.qq_official";
const QQ_TOKEN_URL = "https://bots.qq.com/app/getAppAccessToken";
const QQ_PROD_API_BASE = "https://api.sgroup.qq.com";
const QQ_SANDBOX_API_BASE = "https://sandbox.api.sgroup.qq.com";
const QQ_GROUP_AND_C2C_INTENT = 1 << 25;
const QQ_OPEN_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const QQ_APP_ID_RE = /^[1-9]\d{4,20}$/;
const QQ_PLAIN_TOKEN_RE = /^[A-Za-z0-9_-]{8,128}$/;
const QQ_EVENT_TS_RE = /^\d{9,13}$/;
const QQ_ED25519_HEX_RE = /^[0-9a-f]{128}$/i;
const REPLAY_CLOCK_SKEW_SEC = 300;
const MAX_LOCAL_FILE_BYTES = 64 * 1024;
const FORBIDDEN_SCAN_SEGMENTS = new Set([
  ".cobyte",
  ".bytedock",
  ".t3",
  ".t3-plus",
  ".claude",
  ".codex",
  ".ssh",
  ".aws",
]);
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

const C2C_REPLY_LIMIT = { ageMs: 60 * 60_000, count: 4 } as const;
const GROUP_REPLY_LIMIT = { ageMs: 5 * 60_000, count: 5 } as const;
const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const;

interface NormalizedQqOfficialConfig {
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

export interface QqOfficialLocalDetection {
  readonly found: boolean;
  readonly sourcePath?: string | undefined;
  readonly appId?: string | undefined;
  readonly hasClientSecret: boolean;
  readonly boundUserCount: number;
  readonly boundGroupCount: number;
  readonly conflictAdvice?: string | undefined;
  readonly conflictWarning?: string | undefined;
}

export interface QqOfficialStatusSnapshot {
  readonly pluginId: typeof QQ_OFFICIAL_PLUGIN_ID;
  readonly enabled: boolean;
  readonly appId: string;
  readonly sandbox: boolean;
  readonly transportMode: "websocket" | "webhook";
  readonly autoConnect: boolean;
  readonly webhookRoute: string;
  readonly rateLimitPerMin: number;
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

export interface QqOfficialChannelService {
  readonly syncConfig: (input: {
    readonly enabled: boolean;
    readonly channelConfig: Readonly<Record<string, unknown>>;
    readonly botsConfig: Readonly<Record<string, unknown>>;
  }) => Effect.Effect<void>;
  readonly getConfig: () => NormalizedQqOfficialConfig;
  readonly getStatus: () => Effect.Effect<QqOfficialStatusSnapshot>;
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
  readonly detectLocalConfig: (input?: {
    readonly customDir?: string | undefined;
  }) => Effect.Effect<QqOfficialLocalDetection, BotChannelError>;
  readonly importLocalConfig: (input?: {
    readonly customDir?: string | undefined;
  }) => Effect.Effect<
    {
      readonly imported: true;
      readonly sourcePath: string;
      readonly appId: string;
      readonly secretConfigured: true;
      readonly importedUserCount: number;
      readonly importedGroupCount: number;
      readonly conflictAdvice?: string | undefined;
      readonly conflictWarning?: string | undefined;
    },
    BotChannelError
  >;
  readonly testConnection: () => Effect.Effect<{
    readonly ok: boolean;
    readonly url: string;
    readonly status?: number | undefined;
    readonly tokenExpiresInSec?: number | undefined;
    readonly gatewayReachable?: boolean | undefined;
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
    readonly msgId?: string | undefined;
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

function normalizeQqOfficialConfig(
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

function deriveQqEd25519Keys(clientSecret: string): {
  readonly privateKey: NodeCrypto.KeyObject;
  readonly publicKey: NodeCrypto.KeyObject;
} {
  let seedStr = clientSecret;
  while (Buffer.byteLength(seedStr, "utf8") < 32) {
    seedStr += clientSecret;
  }
  const seed = Buffer.from(seedStr, "utf8").subarray(0, 32);
  const pkcs8Der = Buffer.concat([ED25519_PKCS8_PREFIX, seed]);
  const privateKey = NodeCrypto.createPrivateKey({
    key: pkcs8Der,
    format: "der",
    type: "pkcs8",
  });
  const publicKey = NodeCrypto.createPublicKey(privateKey);
  return { privateKey, publicKey };
}

function hasForbiddenPathSegment(realPath: string): boolean {
  const normalized = NodePath.resolve(realPath).toLowerCase();
  const tmpRoot = NodePath.resolve(NodeOS.tmpdir()).toLowerCase();
  const relativeInspect =
    normalized === tmpRoot || normalized.startsWith(`${tmpRoot}${NodePath.sep}`)
      ? normalized.slice(tmpRoot.length)
      : normalized;
  const parts = relativeInspect.split(/[\\/]+/).filter((segment) => segment.length > 0);
  if (parts.some((segment) => FORBIDDEN_SCAN_SEGMENTS.has(segment))) {
    return true;
  }
  return false;
}

function readSafeContainedJsonFile(
  rootRealDir: string,
  relativePath: string,
): { readonly ok: true; readonly data: unknown } | { readonly ok: false; readonly reason: string } {
  try {
    const target = NodePath.resolve(rootRealDir, relativePath);
    if (target !== rootRealDir && !target.startsWith(`${rootRealDir}${NodePath.sep}`)) {
      return { ok: false, reason: "path-escaped-root" };
    }
    const relSegments = relativePath.split(/[\\/]+/).filter((seg) => seg.length > 0);
    let cursor = rootRealDir;
    for (let i = 0; i < relSegments.length; i += 1) {
      cursor = NodePath.join(cursor, relSegments[i]!);
      if (!NodeFS.existsSync(cursor)) {
        return { ok: false, reason: "missing" };
      }
      const segStat = NodeFS.lstatSync(cursor);
      if (segStat.isSymbolicLink()) {
        return { ok: false, reason: "symlink-or-non-file" };
      }
      if (i < relSegments.length - 1) {
        if (!segStat.isDirectory()) {
          return { ok: false, reason: "symlink-or-non-file" };
        }
      } else {
        if (!segStat.isFile()) {
          return { ok: false, reason: "symlink-or-non-file" };
        }
        if (segStat.size <= 0 || segStat.size > MAX_LOCAL_FILE_BYTES) {
          return { ok: false, reason: "file-size-out-of-bounds" };
        }
      }
    }
    const realFile = NodeFS.realpathSync(target);
    if (realFile !== rootRealDir && !realFile.startsWith(`${rootRealDir}${NodePath.sep}`)) {
      return { ok: false, reason: "realpath-escaped-root" };
    }
    if (hasForbiddenPathSegment(realFile)) {
      return { ok: false, reason: "forbidden-path" };
    }
    const text = NodeFS.readFileSync(realFile, "utf8").replace(/^\uFEFF/, "");
    const parsed = parseJsonSafe(text);
    if (!parsed.ok) {
      return { ok: false, reason: "invalid-json" };
    }
    return { ok: true, data: parsed.value };
  } catch {
    return { ok: false, reason: "io-error" };
  }
}

interface ParsedLocalQqBundle {
  readonly sourcePath: string;
  readonly appId: string;
  readonly clientSecret: string;
  readonly allowedUserIds: ReadonlyArray<string>;
  readonly allowedGroupIds: ReadonlyArray<string>;
}

function normalizeLocalConfigInput(raw?: string | undefined): string | undefined {
  if (!raw) return undefined;
  let trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (trimmed.length === 0) return undefined;
  if (trimmed === "~") {
    return NodeOS.homedir();
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return NodePath.join(NodeOS.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

type CandidateDirReadResult =
  | { readonly kind: "found"; readonly bundle: ParsedLocalQqBundle }
  | { readonly kind: "missing" }
  | { readonly kind: "error"; readonly error: string };

function tryReadQqBundleFromDir(
  dirPath: string,
  isCustom: boolean,
  seenRealDirs: Set<string>,
): CandidateDirReadResult {
  if (!NodeFS.existsSync(dirPath)) return { kind: "missing" };
  let realDir: string;
  try {
    const stat = NodeFS.lstatSync(dirPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      if (isCustom && stat.isSymbolicLink()) {
        return { kind: "error", error: "Refusing to scan symlinked directory." };
      }
      return { kind: "missing" };
    }
    realDir = NodeFS.realpathSync(dirPath);
  } catch {
    return { kind: "missing" };
  }
  const dedupKey = NodePath.sep === "\\" ? realDir.toLowerCase() : realDir;
  if (seenRealDirs.has(dedupKey)) return { kind: "missing" };
  seenRealDirs.add(dedupKey);

  if (hasForbiddenPathSegment(realDir)) {
    if (isCustom) {
      return {
        kind: "error",
        error: "Scanning sensitive CLI or legacy directories is forbidden.",
      };
    }
    return { kind: "missing" };
  }

  const credRead = readSafeContainedJsonFile(realDir, "qq-official.credentials.json");
  if (!credRead.ok) {
    if (isCustom && credRead.reason === "symlink-or-non-file") {
      return {
        kind: "error",
        error: "Refusing to read symlinked or non-regular credential file.",
      };
    }
    if (isCustom && credRead.reason === "file-size-out-of-bounds") {
      return { kind: "error", error: "Credential file exceeds maximum allowed 64 KiB limit." };
    }
    return { kind: "missing" };
  }
  if (!credRead.data || typeof credRead.data !== "object" || Array.isArray(credRead.data)) {
    return { kind: "missing" };
  }
  const creds = credRead.data as Record<string, unknown>;
  const appId = typeof creds.appId === "string" ? creds.appId.trim() : "";
  const clientSecret = typeof creds.clientSecret === "string" ? creds.clientSecret.trim() : "";
  if (!QQ_APP_ID_RE.test(appId) || clientSecret.length === 0) {
    return { kind: "missing" };
  }

  const allowedUserIds: Array<string> = [];
  const allowedGroupIds: Array<string> = [];
  const accessRead = readSafeContainedJsonFile(
    realDir,
    NodePath.join("qq-official", "access.json"),
  );
  if (
    accessRead.ok &&
    accessRead.data &&
    typeof accessRead.data === "object" &&
    !Array.isArray(accessRead.data)
  ) {
    const access = accessRead.data as Record<string, unknown>;
    if (access.appId === appId) {
      if (typeof access.privateAdmin === "string" && QQ_OPEN_ID_RE.test(access.privateAdmin)) {
        allowedUserIds.push(access.privateAdmin);
      }
      if (access.groups && typeof access.groups === "object" && !Array.isArray(access.groups)) {
        for (const [groupOpenId, admins] of Object.entries(
          access.groups as Record<string, unknown>,
        )) {
          if (QQ_OPEN_ID_RE.test(groupOpenId) && !allowedGroupIds.includes(groupOpenId)) {
            allowedGroupIds.push(groupOpenId);
          }
          if (Array.isArray(admins)) {
            for (const adminId of admins) {
              if (
                typeof adminId === "string" &&
                QQ_OPEN_ID_RE.test(adminId) &&
                !allowedUserIds.includes(adminId)
              ) {
                allowedUserIds.push(adminId);
              }
            }
          }
        }
      }
    }
  }

  return {
    kind: "found",
    bundle: {
      sourcePath: realDir,
      appId,
      clientSecret,
      allowedUserIds,
      allowedGroupIds,
    },
  };
}

function scanLocalQqOfficialDirectory(
  customDir?: string | undefined,
  workspaceRoots?: ReadonlyArray<string> | undefined,
):
  | { readonly found: true; readonly bundle: ParsedLocalQqBundle }
  | { readonly found: false; readonly error?: string | undefined } {
  const normalizedCustom = normalizeLocalConfigInput(customDir);
  const isCustom = normalizedCustom !== undefined;
  const candidates: Array<string> = [];

  if (normalizedCustom !== undefined) {
    const resolved = NodePath.resolve(normalizedCustom);
    if (!NodeFS.existsSync(resolved)) {
      return { found: false };
    }
    let stat: NodeFS.Stats;
    try {
      stat = NodeFS.lstatSync(resolved);
    } catch {
      return { found: false };
    }
    if (stat.isSymbolicLink()) {
      return {
        found: false,
        error: "Custom path must be a real directory or qq-official.credentials.json file.",
      };
    }
    if (stat.isFile()) {
      const baseName = NodePath.basename(resolved).toLowerCase();
      const parentDir = NodePath.dirname(resolved);
      if (baseName === "qq-official.credentials.json") {
        candidates.push(parentDir);
      } else if (
        baseName === "access.json" &&
        NodePath.basename(parentDir).toLowerCase() === "qq-official"
      ) {
        candidates.push(NodePath.dirname(parentDir));
      } else {
        return {
          found: false,
          error:
            'Custom path must be a directory, "qq-official.credentials.json", or "qq-official/access.json".',
        };
      }
    } else if (stat.isDirectory()) {
      candidates.push(resolved);
    } else {
      return {
        found: false,
        error: "Custom path must be a real directory or qq-official.credentials.json file.",
      };
    }
  } else {
    const envDir = normalizeLocalConfigInput(process.env.COBYTE_QQ_LOCAL_CONFIG_DIR);
    if (envDir) {
      candidates.push(NodePath.resolve(envDir));
    }
    const legacyEnvDir = normalizeLocalConfigInput(process.env.BYTEDOCK_QQ_LOCAL_CONFIG_DIR);
    if (legacyEnvDir) {
      candidates.push(NodePath.resolve(legacyEnvDir));
    }
    const cwd = process.cwd();
    candidates.push(NodePath.resolve(cwd, "DeskCourier", ".local"));
    candidates.push(NodePath.resolve(cwd, "..", "DeskCourier", ".local"));
    candidates.push(NodePath.resolve(cwd, "..", "..", "DeskCourier", ".local"));

    for (const rawRoot of workspaceRoots ?? []) {
      const root = normalizeLocalConfigInput(rawRoot);
      if (!root) continue;
      candidates.push(NodePath.resolve(root, ".local"));
      candidates.push(NodePath.resolve(root, "DeskCourier", ".local"));
      candidates.push(NodePath.resolve(root, "..", "DeskCourier", ".local"));
    }
  }

  const seenCandidates = new Set<string>();
  const seenRealDirs = new Set<string>();
  const isCaseInsensitivePath = NodePath.sep === "\\";
  for (const dir of candidates) {
    const candidateKey = isCaseInsensitivePath ? dir.toLowerCase() : dir;
    if (seenCandidates.has(candidateKey)) continue;
    seenCandidates.add(candidateKey);
    if (!NodeFS.existsSync(dir)) continue;

    let realDir: string;
    try {
      const stat = NodeFS.lstatSync(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        if (isCustom) {
          return { found: false, error: "Custom directory must be a real directory." };
        }
        continue;
      }
      realDir = NodeFS.realpathSync(dir);
    } catch {
      continue;
    }
    if (hasForbiddenPathSegment(realDir)) {
      if (isCustom) {
        return {
          found: false,
          error: "Scanning sensitive CLI or legacy directories is forbidden.",
        };
      }
      continue;
    }

    const direct = tryReadQqBundleFromDir(realDir, isCustom, seenRealDirs);
    if (direct.kind === "found") return { found: true, bundle: direct.bundle };
    if (direct.kind === "error") return { found: false, error: direct.error };

    const nestedLocal = tryReadQqBundleFromDir(
      NodePath.join(realDir, ".local"),
      isCustom,
      seenRealDirs,
    );
    if (nestedLocal.kind === "found") return { found: true, bundle: nestedLocal.bundle };
    if (nestedLocal.kind === "error") return { found: false, error: nestedLocal.error };
  }
  return { found: false };
}

interface ReplyAnchor {
  readonly msgId: string;
  readonly receivedAtMs: number;
  used: number;
  nextSeq: number;
}

type WsQueueItem =
  | { readonly kind: "open" }
  | { readonly kind: "message"; readonly raw: string }
  | { readonly kind: "close"; readonly code: number; readonly reason: string }
  | { readonly kind: "error"; readonly message: string };

const CONFLICT_ADVICE =
  "Do not run DeskCourier --qq-official and CoByte QQ Official simultaneously on the same AppID (Tencent single-shard Gateway disconnects duplicate sessions).";

/**
 * Runtime service for builtin.channel-qq-official using Tencent QQ Open Platform v2 OAuth2,
 * official Gateway WebSocket (zero public IP), passive reply anchors, optional Ed25519 Webhook,
 * and safe read-only local DeskCourier configuration detection/import.
 */
export const makeQqOfficialChannelService = Effect.fn("QqOfficialChannelService.make")(function* (
  deps: OfficialChannelBaseDeps,
) {
  const serviceScope = yield* Scope.Scope;
  const fetchFn = deps.fetchImpl ?? globalThis.fetch;
  const wsFactory = deps.webSocketFactory ?? defaultWebSocketFactory;

  let enabled = false;
  let config = normalizeQqOfficialConfig(
    PluginKernel.getDefaultPluginConfig(QQ_OFFICIAL_PLUGIN_ID),
  );
  let botsReplyConfig = normalizeBotsReplyConfig(
    PluginKernel.getDefaultPluginConfig("builtin.bots-core"),
  );
  let connectionState: "disconnected" | "connecting" | "connected" | "error" = "disconnected";
  let lastError: string | undefined;
  let cachedAccessToken: { readonly token: string; readonly expiresAtMs: number } | undefined;
  let sessionId: string | undefined;
  let lastSeq: number | null = null;
  let wsSupervisorFiber: Fiber.Fiber<void, never> | undefined;
  const anchors = new Map<string, ReplyAnchor>();
  const webhookReplay = createBoundedReplayTracker({ windowMs: REPLAY_CLOCK_SKEW_SEC * 1_000 });

  const secretSlot = createSecretSlot({
    pluginId: QQ_OFFICIAL_PLUGIN_ID,
    namespace: QQ_OFFICIAL_NAMESPACE,
    initialRef: config.clientSecretRef,
    secretStore: deps.secretStore,
  });
  yield* secretSlot.hydrate();

  const router = yield* makeBotChannelRouter({
    pluginId: QQ_OFFICIAL_PLUGIN_ID,
    channelLabel: "QQ Official",
    botsCore: deps.botsCore,
    getThreadBridge: deps.getThreadBridge,
    hasControlPlaneApproval: deps.hasControlPlaneApproval,
    bindAllowlist: deps.bindAllowlist,
    emitEvent: deps.emitEvent,
  });

  const apiBaseUrl = () => (config.sandbox ? QQ_SANDBOX_API_BASE : QQ_PROD_API_BASE);
  const apiHostList = () =>
    config.sandbox ? (["sandbox.api.sgroup.qq.com"] as const) : (["api.sgroup.qq.com"] as const);
  const activeSecrets = () => [secretSlot.getCached(), cachedAccessToken?.token];

  const getAccessToken = Effect.fn("QqOfficialChannelService.getAccessToken")(function* (
    forceRefresh = false,
  ) {
    const clientSecret = secretSlot.getCached() ?? (yield* secretSlot.hydrate());
    if (!config.appId || !clientSecret) {
      return yield* new BotChannelError({
        message: "QQ Official Bot requires both appId and clientSecret in ServerSecretStore.",
      });
    }
    const nowMs = yield* Clock.currentTimeMillis;
    if (!forceRefresh && cachedAccessToken && nowMs < cachedAccessToken.expiresAtMs - 60_000) {
      return {
        token: cachedAccessToken.token,
        expiresInSec: Math.max(1, Math.floor((cachedAccessToken.expiresAtMs - nowMs) / 1_000)),
      };
    }

    const res = yield* fetchOfficialJson({
      kernel: deps.kernel,
      fetchFn,
      pluginId: QQ_OFFICIAL_PLUGIN_ID,
      url: QQ_TOKEN_URL,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: encodeJsonPayload({ appId: config.appId, clientSecret }),
      allowedHostPatterns: ["bots.qq.com"],
      requireDefaultPort: true,
      activeSecrets: activeSecrets(),
    });
    if (!res.ok) {
      return yield* new BotChannelError({
        message: `QQ getAppAccessToken failed: ${res.error}`,
      });
    }
    const obj =
      res.json && typeof res.json === "object" && !Array.isArray(res.json)
        ? (res.json as Record<string, unknown>)
        : {};
    const token = typeof obj.access_token === "string" ? obj.access_token.trim() : "";
    const expiresInSec =
      typeof obj.expires_in === "number" && Number.isFinite(obj.expires_in)
        ? obj.expires_in
        : typeof obj.expires_in === "string" && /^\d+$/.test(obj.expires_in)
          ? Number.parseInt(obj.expires_in, 10)
          : 7200;
    if (!token) {
      return yield* new BotChannelError({
        message: "QQ getAppAccessToken returned no access_token.",
      });
    }
    cachedAccessToken = { token, expiresAtMs: nowMs + expiresInSec * 1_000 };
    return { token, expiresInSec };
  });

  const MAX_ANCHORS = 2048;

  const rememberAnchor = Effect.fn("QqOfficialChannelService.rememberAnchor")(function* (
    chatType: "private" | "group",
    targetId: string,
    msgId: string | undefined,
  ) {
    if (!msgId) return;
    const nowMs = yield* Clock.currentTimeMillis;
    for (const [k, existingAnchor] of anchors.entries()) {
      const limitAge = k.startsWith("group:") ? GROUP_REPLY_LIMIT.ageMs : C2C_REPLY_LIMIT.ageMs;
      if (nowMs - existingAnchor.receivedAtMs >= limitAge) {
        anchors.delete(k);
      }
    }
    const key = `${chatType}:${targetId}`;
    const existing = anchors.get(key);
    if (existing && existing.msgId === msgId) return;
    if (!anchors.has(key)) {
      while (anchors.size >= MAX_ANCHORS) {
        const oldest = anchors.keys().next().value;
        if (oldest === undefined) break;
        anchors.delete(oldest);
      }
    }
    anchors.set(key, { msgId, receivedAtMs: nowMs, used: 0, nextSeq: 1 });
  });

  const sendReply: QqOfficialChannelService["sendReply"] = Effect.fn(
    "QqOfficialChannelService.sendReply",
  )(function* (input) {
    const targetId = input.targetId.trim();
    if (!QQ_OPEN_ID_RE.test(targetId)) {
      return { ok: false as const, error: "Invalid QQ OpenID target." };
    }
    const content = truncateReply(input.text, botsReplyConfig.replyMaxChars);
    if (!content) {
      return { ok: false as const, error: "Outbound reply message cannot be empty." };
    }
    const tokenRes = yield* getAccessToken().pipe(Effect.result);
    if (tokenRes._tag === "Failure") {
      return { ok: false as const, error: tokenRes.failure.message };
    }
    const nowMs = yield* Clock.currentTimeMillis;
    const anchorKey = `${input.chatType}:${targetId}`;
    const anchor = anchors.get(anchorKey);
    const limit = input.chatType === "group" ? GROUP_REPLY_LIMIT : C2C_REPLY_LIMIT;
    let msgId = input.msgId;
    let msgSeq = 1;
    if (msgId && anchor && anchor.msgId === msgId && nowMs - anchor.receivedAtMs < limit.ageMs) {
      anchor.used += 1;
      msgSeq = anchor.nextSeq;
      anchor.nextSeq += 1;
    } else if (
      !msgId &&
      anchor &&
      anchor.used < limit.count &&
      nowMs - anchor.receivedAtMs < limit.ageMs
    ) {
      msgId = anchor.msgId;
      anchor.used += 1;
      msgSeq = anchor.nextSeq;
      anchor.nextSeq += 1;
    }

    const path =
      input.chatType === "group"
        ? `/v2/groups/${targetId}/messages`
        : `/v2/users/${targetId}/messages`;
    const body: Record<string, unknown> = {
      content,
      msg_type: 0,
      msg_seq: msgSeq,
      ...(msgId ? { msg_id: msgId } : {}),
    };
    const res = yield* fetchOfficialJson({
      kernel: deps.kernel,
      fetchFn,
      pluginId: QQ_OFFICIAL_PLUGIN_ID,
      url: `${apiBaseUrl()}${path}`,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `QQBot ${tokenRes.success.token}`,
      },
      body: encodeJsonPayload(body),
      allowedHostPatterns: apiHostList(),
      requireDefaultPort: true,
      activeSecrets: activeSecrets(),
    });
    yield* router.recordActivity(
      {
        direction: "outbound",
        kind: input.chatType === "group" ? "group-message" : "c2c-message",
        summary: res.ok
          ? `Sent QQ Official ${input.chatType} reply (${content.length} chars)`
          : `QQ Official reply failed: ${res.error}`,
        ok: res.ok,
        chatType: input.chatType,
        ...(input.chatType === "group" ? { groupId: targetId } : { senderId: targetId }),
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

  const handleDispatchMessageEvent = Effect.fn(
    "QqOfficialChannelService.handleDispatchMessageEvent",
  )(function* (eventType: string, data: unknown) {
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    const d = data as Record<string, unknown>;
    const author =
      d.author && typeof d.author === "object" && !Array.isArray(d.author)
        ? (d.author as Record<string, unknown>)
        : {};
    const msgId = typeof d.id === "string" ? d.id : undefined;
    let rawContent = typeof d.content === "string" ? d.content.trim() : "";

    let chatType: "private" | "group" | null = null;
    let senderId = "";
    let groupId: string | undefined;
    let mentionedBot = false;

    if (eventType === "C2C_MESSAGE_CREATE") {
      chatType = "private";
      senderId =
        typeof author.user_openid === "string"
          ? author.user_openid.trim()
          : typeof author.id === "string"
            ? author.id.trim()
            : "";
      mentionedBot = true;
    } else if (eventType === "GROUP_AT_MESSAGE_CREATE" || eventType === "GROUP_MESSAGE_CREATE") {
      chatType = "group";
      senderId =
        typeof author.member_openid === "string"
          ? author.member_openid.trim()
          : typeof author.id === "string"
            ? author.id.trim()
            : "";
      groupId = typeof d.group_openid === "string" ? d.group_openid.trim() : undefined;
      mentionedBot = eventType === "GROUP_AT_MESSAGE_CREATE";
      if (config.appId) {
        rawContent = rawContent
          .replaceAll(`<@${config.appId}>`, "")
          .replaceAll(`<@!${config.appId}>`, "")
          .trim();
      }
      if (/^@bot(?:\s|$)/i.test(rawContent)) {
        mentionedBot = true;
        rawContent = rawContent.replace(/^@bot\s*/i, "").trim();
      }
    }

    if (!chatType || !QQ_OPEN_ID_RE.test(senderId)) return;
    if (chatType === "group" && (!groupId || !QQ_OPEN_ID_RE.test(groupId))) return;

    const targetId = chatType === "group" ? groupId! : senderId;
    const isAllowlistedSender =
      config.allowedUserIds.includes(senderId) &&
      (chatType !== "group" || (Boolean(groupId) && config.allowedGroupIds.includes(groupId!)));
    if (isAllowlistedSender) {
      yield* rememberAnchor(chatType, targetId, msgId);
    }

    yield* router.routeInbound({
      msg: {
        chatType,
        senderId,
        ...(groupId ? { groupId } : {}),
        text: rawContent,
        mentionedBot,
        messageId: msgId,
      },
      allowlist: {
        allowedUserIds: config.allowedUserIds,
        allowedGroupIds: config.allowedGroupIds,
        requireAtInGroup: config.requireAtInGroup,
      },
      botsConfig: botsReplyConfig,
      enforceAllowlist: true,
      deliverReply: (text) => sendReply({ chatType, targetId, text, msgId }).pipe(Effect.asVoid),
    });
  });

  const stopWsLoop = Effect.fn("QqOfficialChannelService.stopWsLoop")(function* () {
    const fiber = wsSupervisorFiber;
    wsSupervisorFiber = undefined;
    if (fiber) {
      yield* Fiber.interrupt(fiber);
    }
    connectionState = "disconnected";
    yield* deps.emitEvent("channel-event", {
      pluginId: QQ_OFFICIAL_PLUGIN_ID,
      eventKind: "connection-state",
      state: connectionState,
    });
  });

  const runSingleGatewaySession = Effect.fn("QqOfficialChannelService.runSingleGatewaySession")(
    function* () {
      connectionState = "connecting";
      lastError = undefined;
      const tokenRes = yield* getAccessToken().pipe(Effect.result);
      if (tokenRes._tag === "Failure") {
        connectionState = "error";
        lastError = tokenRes.failure.message;
        return;
      }
      const accessToken = tokenRes.success.token;
      const gwRes = yield* fetchOfficialJson({
        kernel: deps.kernel,
        fetchFn,
        pluginId: QQ_OFFICIAL_PLUGIN_ID,
        url: `${apiBaseUrl()}/gateway`,
        method: "GET",
        headers: { Authorization: `QQBot ${accessToken}` },
        allowedHostPatterns: apiHostList(),
        requireDefaultPort: true,
        activeSecrets: activeSecrets(),
      });
      if (!gwRes.ok) {
        connectionState = "error";
        lastError = `QQ /gateway failed: ${gwRes.error}`;
        return;
      }
      const gwObj =
        gwRes.json && typeof gwRes.json === "object" && !Array.isArray(gwRes.json)
          ? (gwRes.json as Record<string, unknown>)
          : {};
      const gwUrl = typeof gwObj.url === "string" ? gwObj.url.trim() : "";
      const wsAudit = yield* auditOfficialOutboundUrl({
        kernel: deps.kernel,
        pluginId: QQ_OFFICIAL_PLUGIN_ID,
        url: gwUrl,
        method: "WS",
        allowedProtocols: ["wss:"],
        allowedHostPatterns: apiHostList(),
        requireDefaultPort: true,
        activeSecrets: activeSecrets(),
      });
      if (!wsAudit.ok) {
        connectionState = "error";
        lastError = wsAudit.error;
        return;
      }

      const inbox = yield* Queue.bounded<WsQueueItem>(256);
      const ws = safeCreateWebSocket(wsFactory, wsAudit.url);
      if (!ws) {
        connectionState = "error";
        lastError = "Failed to initialize QQ Official Gateway WebSocket.";
        return;
      }
      ws.onopen = () => {
        Queue.offerUnsafe(inbox, { kind: "open" });
      };
      ws.onmessage = (ev) => {
        const raw =
          typeof ev.data === "string"
            ? ev.data
            : ev.data instanceof Uint8Array
              ? new TextDecoder().decode(ev.data)
              : ev.data instanceof ArrayBuffer
                ? new TextDecoder().decode(new Uint8Array(ev.data))
                : String(ev.data ?? "");
        Queue.offerUnsafe(inbox, { kind: "message", raw });
      };
      ws.onclose = (ev) => {
        Queue.offerUnsafe(inbox, {
          kind: "close",
          code: ev?.code ?? 1000,
          reason: ev?.reason ?? "",
        });
      };
      ws.onerror = () => {
        Queue.offerUnsafe(inbox, { kind: "error", message: "WebSocket transport error" });
      };

      let heartbeatFiber: Fiber.Fiber<void, never> | undefined;
      let awaitingAck = false;

      yield* Effect.ensuring(
        Effect.gen(function* () {
          let running = true;
          while (running) {
            const item = yield* Queue.take(inbox);
            if (item.kind === "close") {
              if (item.code === 4004) {
                cachedAccessToken = undefined;
                sessionId = undefined;
                lastSeq = null;
              }
              running = false;
              break;
            }
            if (item.kind === "error") {
              lastError = item.message;
              continue;
            }
            if (item.kind !== "message") continue;

            const parsed = parseJsonSafe(item.raw);
            if (!parsed.ok || !parsed.value || typeof parsed.value !== "object") continue;
            const payload = parsed.value as {
              readonly op?: number;
              readonly d?: unknown;
              readonly s?: number;
              readonly t?: string;
            };
            if (typeof payload.s === "number") {
              lastSeq = payload.s;
            }

            if (payload.op === 10) {
              const hello =
                payload.d && typeof payload.d === "object"
                  ? (payload.d as { readonly heartbeat_interval?: number })
                  : {};
              const intervalMs = Math.max(
                5_000,
                Math.min(120_000, Number(hello.heartbeat_interval ?? 30_000)),
              );
              const identifyFrame =
                sessionId && lastSeq !== null
                  ? {
                      op: 6,
                      d: {
                        token: `QQBot ${accessToken}`,
                        session_id: sessionId,
                        seq: lastSeq,
                      },
                    }
                  : {
                      op: 2,
                      d: {
                        token: `QQBot ${accessToken}`,
                        intents: QQ_GROUP_AND_C2C_INTENT,
                        shard: [0, 1],
                      },
                    };
              if (!safeWebSocketSend(ws, encodeJsonPayload(identifyFrame))) {
                running = false;
                continue;
              }

              if (heartbeatFiber) {
                yield* Fiber.interrupt(heartbeatFiber);
              }
              awaitingAck = false;
              heartbeatFiber = yield* Effect.forkChild(
                Effect.forever(
                  Effect.gen(function* () {
                    yield* Effect.sleep(Duration.millis(intervalMs));
                    if (awaitingAck) {
                      safeWebSocketClose(ws, 4000, "heartbeat_ack_timeout");
                      return;
                    }
                    awaitingAck = true;
                    safeWebSocketSend(ws, encodeJsonPayload({ op: 1, d: lastSeq }));
                  }),
                ).pipe(Effect.ignore),
              );
            } else if (payload.op === 11) {
              awaitingAck = false;
            } else if (payload.op === 7 || payload.op === 9) {
              if (payload.op === 9 && payload.d !== true) {
                sessionId = undefined;
                lastSeq = null;
              }
              ws.close(1000, "gateway_reconnect");
              running = false;
            } else if (payload.op === 0) {
              const eventType = payload.t ?? "";
              if (eventType === "READY" || eventType === "RESUMED") {
                if (
                  eventType === "READY" &&
                  payload.d &&
                  typeof payload.d === "object" &&
                  typeof (payload.d as { readonly session_id?: unknown }).session_id === "string"
                ) {
                  sessionId = (payload.d as { readonly session_id: string }).session_id;
                }
                connectionState = "connected";
                lastError = undefined;
                yield* router.recordActivity({
                  direction: "diagnostic",
                  kind: "gateway-ready",
                  summary: `QQ Official Gateway ${eventType}`,
                  ok: true,
                });
              } else if (
                eventType === "C2C_MESSAGE_CREATE" ||
                eventType === "GROUP_AT_MESSAGE_CREATE" ||
                eventType === "GROUP_MESSAGE_CREATE"
              ) {
                yield* Effect.forkIn(
                  handleDispatchMessageEvent(eventType, payload.d).pipe(Effect.ignore),
                  serviceScope,
                );
              }
            }
          }
        }),
        Effect.gen(function* () {
          if (heartbeatFiber) {
            yield* Fiber.interrupt(heartbeatFiber);
          }
          yield* Effect.sync(() => {
            try {
              ws.close(1000, "shutdown");
            } catch {
              // Ignore socket teardown error.
            }
          });
        }),
      );
    },
  );

  const startWsLoop = Effect.fn("QqOfficialChannelService.startWsLoop")(function* () {
    yield* stopWsLoop();
    const fiber = yield* Effect.forkIn(
      Effect.gen(function* () {
        let attempt = 0;
        while (enabled && config.transportMode === "websocket") {
          yield* runSingleGatewaySession().pipe(Effect.ignore);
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
    wsSupervisorFiber = fiber;
  });

  const syncConfig: QqOfficialChannelService["syncConfig"] = Effect.fn(
    "QqOfficialChannelService.syncConfig",
  )(function* (input) {
    const prevEnabled = enabled;
    const prev = config;
    enabled = input.enabled;
    config = normalizeQqOfficialConfig(input.channelConfig);
    botsReplyConfig = normalizeBotsReplyConfig(input.botsConfig);
    if (prev.clientSecretRef !== config.clientSecretRef) {
      yield* secretSlot.setSecretRef(config.clientSecretRef);
      cachedAccessToken = undefined;
    }

    if (!enabled) {
      yield* router.clearPairing();
      yield* stopWsLoop();
      return;
    }

    const transportChanged =
      !prevEnabled ||
      prev.appId !== config.appId ||
      prev.sandbox !== config.sandbox ||
      prev.transportMode !== config.transportMode ||
      prev.clientSecretRef !== config.clientSecretRef;

    if (config.transportMode !== "websocket") {
      yield* stopWsLoop();
      return;
    }

    const hasCreds = Boolean(config.appId && secretSlot.getCached());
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

  const setSecrets: QqOfficialChannelService["setSecrets"] = Effect.fn(
    "QqOfficialChannelService.setSecrets",
  )(function* (input) {
    if (typeof input.clientSecret !== "string" || input.clientSecret.trim().length === 0) {
      return yield* new BotChannelError({
        message: "clientSecret must be a non-empty string.",
      });
    }
    const res = yield* secretSlot.setSecret(input.clientSecret);
    cachedAccessToken = undefined;
    yield* router.recordActivity({
      direction: "diagnostic",
      kind: "secret-updated",
      summary: `Updated QQ Official clientSecret in ServerSecretStore (${res.secretRef})`,
      ok: true,
    });
    return res;
  });

  const clearSecrets: QqOfficialChannelService["clearSecrets"] = Effect.fn(
    "QqOfficialChannelService.clearSecrets",
  )(function* () {
    const res = yield* secretSlot.clearSecret();
    cachedAccessToken = undefined;
    yield* stopWsLoop();
    yield* router.recordActivity({
      direction: "diagnostic",
      kind: "secret-cleared",
      summary: `Cleared QQ Official clientSecret (${res.secretRef})`,
      ok: true,
    });
    return res;
  });

  const detectLocalConfig: QqOfficialChannelService["detectLocalConfig"] = Effect.fn(
    "QqOfficialChannelService.detectLocalConfig",
  )(function* (input) {
    const hasCustomDir = normalizeLocalConfigInput(input?.customDir) !== undefined;
    const workspaceRoots =
      !hasCustomDir && deps.getWorkspaceRoots
        ? yield* deps
            .getWorkspaceRoots()
            .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>))
        : [];
    const scan = yield* Effect.sync(() =>
      scanLocalQqOfficialDirectory(input?.customDir, workspaceRoots),
    );
    if (!scan.found) {
      if (scan.error) {
        return yield* new BotChannelError({ message: scan.error });
      }
      return {
        found: false,
        hasClientSecret: false,
        boundUserCount: 0,
        boundGroupCount: 0,
      };
    }
    return {
      found: true,
      sourcePath: scan.bundle.sourcePath,
      appId: scan.bundle.appId,
      hasClientSecret: true,
      boundUserCount: scan.bundle.allowedUserIds.length,
      boundGroupCount: scan.bundle.allowedGroupIds.length,
      conflictAdvice: CONFLICT_ADVICE,
    };
  });

  const importLocalConfig: QqOfficialChannelService["importLocalConfig"] = Effect.fn(
    "QqOfficialChannelService.importLocalConfig",
  )(function* (input) {
    const hasCustomDir = normalizeLocalConfigInput(input?.customDir) !== undefined;
    const workspaceRoots =
      !hasCustomDir && deps.getWorkspaceRoots
        ? yield* deps
            .getWorkspaceRoots()
            .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>))
        : [];
    const scan = yield* Effect.sync(() =>
      scanLocalQqOfficialDirectory(input?.customDir, workspaceRoots),
    );
    if (!scan.found) {
      return yield* new BotChannelError({
        message:
          scan.error ??
          "No valid local qq-official.credentials.json found in DeskCourier/.local or the specified directory.",
      });
    }
    yield* secretSlot.setSecret(scan.bundle.clientSecret);
    cachedAccessToken = undefined;

    if (deps.applyImportedConfig) {
      yield* deps.applyImportedConfig({
        pluginId: QQ_OFFICIAL_PLUGIN_ID,
        patch: {
          appId: scan.bundle.appId,
          transportMode: "websocket",
          allowedUserIds: [...scan.bundle.allowedUserIds],
          allowedGroupIds: [...scan.bundle.allowedGroupIds],
        },
      });
    }

    yield* router.recordActivity({
      direction: "diagnostic",
      kind: "local-config-imported",
      summary: `Imported local QQ Official Bot AppID ${scan.bundle.appId} (${scan.bundle.allowedUserIds.length} user, ${scan.bundle.allowedGroupIds.length} group)`,
      ok: true,
    });

    return {
      imported: true as const,
      sourcePath: scan.bundle.sourcePath,
      appId: scan.bundle.appId,
      secretConfigured: true as const,
      importedUserCount: scan.bundle.allowedUserIds.length,
      importedGroupCount: scan.bundle.allowedGroupIds.length,
      conflictAdvice: CONFLICT_ADVICE,
    };
  });

  const testConnection: QqOfficialChannelService["testConnection"] = Effect.fn(
    "QqOfficialChannelService.testConnection",
  )(function* () {
    const tokenRes = yield* getAccessToken(true).pipe(Effect.result);
    if (tokenRes._tag === "Failure") {
      yield* router.recordActivity(
        {
          direction: "diagnostic",
          kind: "connection-test",
          summary: `QQ Official OAuth failed: ${tokenRes.failure.message}`,
          ok: false,
        },
        activeSecrets(),
      );
      return {
        ok: false,
        url: QQ_TOKEN_URL,
        error: sanitizeChannelText(tokenRes.failure.message, activeSecrets()),
      };
    }

    const gwRes = yield* fetchOfficialJson({
      kernel: deps.kernel,
      fetchFn,
      pluginId: QQ_OFFICIAL_PLUGIN_ID,
      url: `${apiBaseUrl()}/gateway`,
      method: "GET",
      headers: { Authorization: `QQBot ${tokenRes.success.token}` },
      allowedHostPatterns: apiHostList(),
      requireDefaultPort: true,
      activeSecrets: activeSecrets(),
    });
    yield* router.recordActivity(
      {
        direction: "diagnostic",
        kind: "connection-test",
        summary: gwRes.ok
          ? `QQ Official OAuth + /gateway reachable (HTTP ${gwRes.status})`
          : `QQ Official /gateway failed: ${gwRes.error}`,
        ok: gwRes.ok,
      },
      activeSecrets(),
    );
    return gwRes.ok
      ? {
          ok: true,
          url: gwRes.auditUrl,
          status: gwRes.status,
          tokenExpiresInSec: tokenRes.success.expiresInSec,
          gatewayReachable: true,
        }
      : {
          ok: false,
          url: gwRes.auditUrl,
          ...(gwRes.status !== undefined ? { status: gwRes.status } : {}),
          error: gwRes.error,
        };
  });

  const connect: QqOfficialChannelService["connect"] = Effect.fn(
    "QqOfficialChannelService.connect",
  )(function* () {
    if (!enabled) {
      return yield* new BotChannelError({
        message: "Enable builtin.channel-qq-official before connecting.",
      });
    }
    if (config.transportMode !== "websocket") {
      return yield* new BotChannelError({
        message: 'QQ Official transportMode is "webhook"; switch to "websocket" to connect.',
      });
    }
    const secret = secretSlot.getCached() ?? (yield* secretSlot.hydrate());
    if (!config.appId || !secret) {
      return yield* new BotChannelError({
        message: "Configure AppID and ClientSecret before connecting QQ Official Bot.",
      });
    }
    yield* startWsLoop();
    return { status: "connecting" };
  });

  const disconnect: QqOfficialChannelService["disconnect"] = Effect.fn(
    "QqOfficialChannelService.disconnect",
  )(function* () {
    yield* stopWsLoop();
    return { status: "disconnected" as const };
  });

  const handleWebhook: QqOfficialChannelService["handleWebhook"] = Effect.fn(
    "QqOfficialChannelService.handleWebhook",
  )(function* (input) {
    if (!input.pluginEnabled || config.transportMode !== "webhook") {
      return {
        status: 503 as const,
        body: { ok: false, error: "webhook_mode_disabled" },
        headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
      };
    }
    const clientSecret = secretSlot.getCached() ?? (yield* secretSlot.hydrate());
    if (!clientSecret) {
      return {
        status: 503 as const,
        body: { ok: false, error: "webhook_secret_unconfigured" },
        headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
      };
    }

    const parsed = parseJsonSafe(input.rawBody.toString("utf8"));
    if (
      !parsed.ok ||
      !parsed.value ||
      typeof parsed.value !== "object" ||
      Array.isArray(parsed.value)
    ) {
      return {
        status: 400 as const,
        body: { ok: false, error: "invalid_json" },
        headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
      };
    }
    const bodyObj = parsed.value as {
      readonly op?: unknown;
      readonly id?: unknown;
      readonly t?: unknown;
      readonly d?: unknown;
    };
    const nowMs = yield* Clock.currentTimeMillis;
    const nowSec = Math.floor(nowMs / 1_000);
    const { privateKey, publicKey } = deriveQqEd25519Keys(clientSecret);

    const sigHex = (input.headers["x-signature-ed25519"] ?? "").trim();
    const sigTs = (input.headers["x-signature-timestamp"] ?? "").trim();

    const verifyEd25519Header = (): boolean => {
      if (!QQ_ED25519_HEX_RE.test(sigHex) || !QQ_EVENT_TS_RE.test(sigTs)) return false;
      const tsNum = Number.parseInt(sigTs, 10);
      if (Math.abs(nowSec - tsNum) > REPLAY_CLOCK_SKEW_SEC) return false;
      const signedMsg = Buffer.concat([Buffer.from(sigTs, "utf8"), input.rawBody]);
      try {
        return NodeCrypto.verify(null, signedMsg, publicKey, Buffer.from(sigHex, "hex"));
      } catch {
        return false;
      }
    };

    // Official op=13 callback validation challenge with strict plain_token & event_ts anti-oracle bounds.
    if (bodyObj.op === 13) {
      if (sigHex && !verifyEd25519Header()) {
        return {
          status: 403 as const,
          body: { ok: false, error: "invalid_ed25519_signature" },
          headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
        };
      }
      const d =
        bodyObj.d && typeof bodyObj.d === "object" && !Array.isArray(bodyObj.d)
          ? (bodyObj.d as { readonly plain_token?: unknown; readonly event_ts?: unknown })
          : {};
      const plainToken = typeof d.plain_token === "string" ? d.plain_token : "";
      const eventTs = typeof d.event_ts === "string" ? d.event_ts : "";
      if (!QQ_PLAIN_TOKEN_RE.test(plainToken) || !QQ_EVENT_TS_RE.test(eventTs)) {
        return {
          status: 400 as const,
          body: { ok: false, error: "invalid_validation_challenge" },
          headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
        };
      }
      const eventTsSec = Number.parseInt(eventTs, 10);
      if (Math.abs(nowSec - eventTsSec) > REPLAY_CLOCK_SKEW_SEC) {
        return {
          status: 409 as const,
          body: { ok: false, error: "validation_timestamp_expired" },
          headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
        };
      }
      const signature = NodeCrypto.sign(
        null,
        Buffer.from(`${eventTs}${plainToken}`, "utf8"),
        privateKey,
      ).toString("hex");
      return {
        status: 200 as const,
        body: { plain_token: plainToken, signature },
        headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
      };
    }

    // All dispatch events require valid Ed25519 signature over timestamp + rawBody and replay protection.
    if (!verifyEd25519Header()) {
      yield* router.recordActivity({
        direction: "inbound",
        kind: "webhook-rejected",
        summary: "HTTP 403 invalid_ed25519_signature",
        ok: false,
      });
      return {
        status: 403 as const,
        body: { ok: false, error: "invalid_ed25519_signature" },
        headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
      };
    }

    const replayKey =
      typeof bodyObj.id === "string" && bodyObj.id.trim().length > 0
        ? `qq:${bodyObj.id.trim()}`
        : NodeCrypto.createHash("sha256").update(`${sigTs}:`).update(input.rawBody).digest("hex");
    if (!webhookReplay.checkAndRecord(replayKey, nowMs)) {
      return {
        status: 409 as const,
        body: { ok: false, error: "replay_duplicate_event" },
        headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
      };
    }

    if (bodyObj.op === 0 && typeof bodyObj.t === "string") {
      yield* Effect.forkIn(
        handleDispatchMessageEvent(bodyObj.t, bodyObj.d).pipe(Effect.ignore),
        serviceScope,
      );
    }
    return {
      status: 200 as const,
      body: { ok: true, op: 12 },
      headers: OFFICIAL_WEBHOOK_SECURITY_HEADERS,
    };
  });

  const simulateInbound: QqOfficialChannelService["simulateInbound"] = Effect.fn(
    "QqOfficialChannelService.simulateInbound",
  )(function* (input) {
    const senderId = input.userId.trim();
    if (!QQ_OPEN_ID_RE.test(senderId)) {
      return yield* new BotChannelError({
        message: "simulateInbound requires a valid QQ OpenID.",
      });
    }
    const groupId = input.chatType === "group" ? input.groupId?.trim() : undefined;
    if (input.chatType === "group" && (!groupId || !QQ_OPEN_ID_RE.test(groupId))) {
      return yield* new BotChannelError({
        message: "simulateInbound with chatType='group' requires a valid group OpenID.",
      });
    }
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

  const getStatus: QqOfficialChannelService["getStatus"] = Effect.fn(
    "QqOfficialChannelService.getStatus",
  )(function* () {
    if (!secretSlot.getCached() && deps.secretStore) {
      yield* secretSlot.hydrate();
    }
    const activePairing = yield* router.getActivePairing();
    return {
      pluginId: QQ_OFFICIAL_PLUGIN_ID,
      enabled,
      appId: config.appId,
      sandbox: config.sandbox,
      transportMode: config.transportMode,
      autoConnect: config.autoConnect,
      webhookRoute: config.webhookRoute,
      rateLimitPerMin: config.rateLimitPerMin,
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
    detectLocalConfig,
    importLocalConfig,
    testConnection,
    connect,
    disconnect,
    startPairing: (scope) => router.startPairing(scope),
    handleWebhook,
    sendReply,
    simulateInbound,
  } satisfies QqOfficialChannelService;
});
