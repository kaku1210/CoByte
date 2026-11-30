// @effect-diagnostics nodeBuiltinImport:off -- NapCatChannelService hashes raw webhook payloads and validates loopback IP literals via node:crypto and node:net.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as PluginKernel from "@cobyte/plugin-kernel";
import type { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { assertPluginSecretRefAllowed } from "../secrets/SecretResolver.ts";
import {
  BotChannelError,
  encodeJsonPayload,
  makeBotChannelRouter,
  normalizeBotsReplyConfig,
  parseJsonSafe,
  parseUrlSafe,
  sanitizeChannelText,
  toStringArray,
  truncateReply,
  type BotChannelActivityEntry,
  type BotsThreadBridge,
  type BotsThreadDispatchOutcome,
} from "./BotChannelRouter.ts";
import type { BotsCoreService } from "./BotsCoreService.ts";

export const NAPCAT_PLUGIN_ID = "community.napcat-qq";
const NAPCAT_SECRET_NAMESPACE = "cobyte.napcat";
const DEFAULT_WEBHOOK_ROUTE = "/api/plugins/community.napcat-qq/onebot/event";
const DEFAULT_SECRET_REF = "cobyte.napcat.webhook_token";
const DEFAULT_ONEBOT_BASE_URL = "http://127.0.0.1:3000";
const REPLAY_CLOCK_SKEW_SEC = 300;
const OUTBOUND_FETCH_TIMEOUT_MS = 10_000;
const STRICT_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

export interface NapCatWebhookResult {
  readonly status: 200 | 202 | 400 | 401 | 403 | 409 | 413 | 429 | 503;
  readonly body: Readonly<Record<string, unknown>>;
  readonly headers: Readonly<Record<string, string>>;
}

export interface NapCatStatusSnapshot {
  readonly pluginId: typeof NAPCAT_PLUGIN_ID;
  readonly endpointMode: "loopback-only";
  readonly oneBotBaseUrl: string;
  readonly allowedHosts: ReadonlyArray<string>;
  readonly webhookRoute: string;
  readonly webhookAuthMode: "onebot-hmac" | "hmac-and-bearer";
  readonly rateLimitPerMin: number;
  readonly tokenSecretRef: string;
  readonly secretConfigured: boolean;
  readonly secretStoreAvailable: boolean;
  readonly allowedUserIds: ReadonlyArray<string>;
  readonly allowedGroupIds: ReadonlyArray<string>;
  readonly requireAtInGroup: boolean;
  readonly allowlistConfigured: boolean;
  readonly threadBridgeReady: boolean;
  readonly recentActivity: ReadonlyArray<BotChannelActivityEntry>;
}

export interface NapCatChannelService {
  readonly syncConfig: (input: {
    readonly napcatConfig: Readonly<Record<string, unknown>>;
    readonly botsConfig: Readonly<Record<string, unknown>>;
  }) => Effect.Effect<void>;
  readonly setThreadBridge: (bridge: BotsThreadBridge | undefined) => void;
  readonly getThreadBridge: () => BotsThreadBridge | undefined;
  readonly getConfig: () => NormalizedNapCatConfig;
  readonly hasConfiguredSecret: () => Effect.Effect<boolean>;
  readonly getStatus: () => Effect.Effect<NapCatStatusSnapshot>;
  readonly setTokenSecret: (
    token: string,
  ) => Effect.Effect<{ readonly configured: true; readonly secretRef: string }, BotChannelError>;
  readonly clearTokenSecret: () => Effect.Effect<
    { readonly configured: false; readonly secretRef: string },
    BotChannelError
  >;
  readonly handleWebhook: (input: {
    readonly route: string;
    readonly rawBody: Buffer;
    readonly headers: Readonly<Record<string, string | undefined>>;
    readonly pluginEnabled: boolean;
  }) => Effect.Effect<NapCatWebhookResult>;
  readonly testConnection: () => Effect.Effect<
    {
      readonly ok: boolean;
      readonly url: string;
      readonly status?: number | undefined;
      readonly loginInfo?: Readonly<Record<string, unknown>> | undefined;
      readonly error?: string | undefined;
    },
    never
  >;
  readonly sendReply: (input: {
    readonly chatType: "private" | "group";
    readonly targetId: string;
    readonly text: string;
  }) => Effect.Effect<
    {
      readonly ok: boolean;
      readonly status?: number | undefined;
      readonly error?: string | undefined;
    },
    never
  >;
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

interface NormalizedNapCatConfig {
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

interface ParsedOneBotMessage {
  readonly chatType: "private" | "group";
  readonly userId: string;
  readonly groupId?: string | undefined;
  readonly selfId?: string | undefined;
  readonly text: string;
  readonly mentionedBot: boolean;
}

const BASE_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

function normalizeHost(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
}

function isLoopbackIpLiteral(ipRaw: string): boolean {
  const ip = normalizeHost(ipRaw);
  if (ip.startsWith("::ffff:")) {
    return isLoopbackIpLiteral(ip.slice("::ffff:".length));
  }
  if (NodeNet.isIPv4(ip)) {
    return ip.startsWith("127.");
  }
  if (NodeNet.isIPv6(ip)) {
    return ip === "::1";
  }
  return false;
}

function normalizeNapCatConfig(raw: Readonly<Record<string, unknown>>): NormalizedNapCatConfig {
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

function parsePositiveIntId(raw: unknown): string | undefined {
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) {
    return String(raw);
  }
  if (typeof raw === "string" && /^[1-9]\d{0,15}$/.test(raw.trim())) {
    return raw.trim();
  }
  return undefined;
}

function parseOneBotMessageEvent(
  event: Readonly<Record<string, unknown>>,
): ParsedOneBotMessage | null {
  if (event.post_type !== "message") return null;
  const chatType =
    event.message_type === "group" ? "group" : event.message_type === "private" ? "private" : null;
  if (!chatType) return null;

  const userId = parsePositiveIntId(event.user_id);
  if (!userId) return null;
  const groupId = chatType === "group" ? parsePositiveIntId(event.group_id) : undefined;
  if (chatType === "group" && !groupId) return null;
  const selfId = parsePositiveIntId(event.self_id);

  let mentionedBot = false;
  let textParts: Array<string> = [];

  if (Array.isArray(event.message)) {
    for (const seg of event.message) {
      if (!seg || typeof seg !== "object" || Array.isArray(seg)) continue;
      const item = seg as { readonly type?: unknown; readonly data?: Record<string, unknown> };
      if (item.type === "at") {
        const qq = item.data?.qq !== undefined ? String(item.data.qq).trim() : "";
        if (selfId && qq === selfId) {
          mentionedBot = true;
        }
      } else if (item.type === "text" && typeof item.data?.text === "string") {
        textParts.push(item.data.text);
      }
    }
  } else {
    const rawText =
      typeof event.raw_message === "string"
        ? event.raw_message
        : typeof event.message === "string"
          ? event.message
          : "";
    const cqAtRe = /\[CQ:at,qq=([^,\]]+)(?:,[^\]]*)?\]/gi;
    let match: RegExpExecArray | null;
    while ((match = cqAtRe.exec(rawText)) !== null) {
      const qq = match[1]?.trim() ?? "";
      if (selfId && qq === selfId) {
        mentionedBot = true;
      }
    }
    const stripped = rawText.replace(cqAtRe, " ").trim();
    textParts = [stripped];
  }

  let cleanText = textParts.join(" ").replace(/\s+/g, " ").trim();
  if (/^@bot(?:\s|$)/i.test(cleanText)) {
    mentionedBot = true;
    cleanText = cleanText.replace(/^@bot\s*/i, "").trim();
  }

  return {
    chatType,
    userId,
    ...(groupId ? { groupId } : {}),
    ...(selfId ? { selfId } : {}),
    text: cleanText,
    mentionedBot,
  };
}

/**
 * Runtime service for opt-in community.napcat-qq (default disabled) bridging hardened loopback
 * OneBot v11 webhooks, ServerSecretStore secrets in `cobyte.napcat`, shared BotChannelRouter,
 * and Egress-Guard-audited loopback OneBot HTTP API replies.
 */
export const makeNapCatChannelService = Effect.fn("NapCatChannelService.make")(function* (options: {
  readonly kernel: PluginKernel.PluginKernelService;
  readonly botsCore: BotsCoreService;
  readonly secretStore?: ServerSecretStore["Service"] | undefined;
  readonly hasControlPlaneApproval: (requestId: string) => Effect.Effect<boolean>;
  readonly emitEvent: (
    kind: string,
    payload: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<void>;
  readonly fetchImpl?: typeof globalThis.fetch | undefined;
}) {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  let config = normalizeNapCatConfig(PluginKernel.getDefaultPluginConfig(NAPCAT_PLUGIN_ID));
  let botsReplyConfig = normalizeBotsReplyConfig(
    PluginKernel.getDefaultPluginConfig("builtin.bots-core"),
  );
  let cachedSecret: string | undefined;
  let cachedSecretRef = config.tokenSecretRef;
  let threadBridge: BotsThreadBridge | undefined;

  const router = yield* makeBotChannelRouter({
    pluginId: NAPCAT_PLUGIN_ID,
    channelLabel: "QQ (NapCatQQ)",
    botsCore: options.botsCore,
    getThreadBridge: () => threadBridge,
    hasControlPlaneApproval: options.hasControlPlaneApproval,
    emitEvent: options.emitEvent,
    eventKind: "napcat-event",
  });

  const buildGuard = () =>
    PluginKernel.createWebhookRouteGuard({
      contribution: {
        route: config.webhookRoute,
        auth: "token",
        tokenSecretRef: config.tokenSecretRef,
        hmac: {
          algorithm: "sha1",
          mode: "onebot-custom",
          rawBody: true,
        },
        replayDefense: {
          windowSeconds: REPLAY_CLOCK_SKEW_SEC,
          requireMonotonicSeq: true,
        },
        rateLimitPerMin: config.rateLimitPerMin,
        frameOptions: "DENY",
      },
      requireBearer: config.webhookAuthMode === "hmac-and-bearer",
      acceptedHmacAlgorithms: ["sha1", "sha256"],
      resolveSecret: (ref) => (ref === cachedSecretRef ? cachedSecret : undefined),
    });

  let webhookGuard = buildGuard();

  const validateSecretRef = (secretRef: string) =>
    assertPluginSecretRefAllowed({
      pluginId: NAPCAT_PLUGIN_ID,
      declaredNamespaces: [NAPCAT_SECRET_NAMESPACE],
      secretRef,
    }).pipe(
      Effect.mapError(
        (err) =>
          new BotChannelError({
            message: `NapCatQQ secretRef "${err.secretRef}" denied (${err.reason}). Allowed namespace: ${NAPCAT_SECRET_NAMESPACE}.`,
          }),
      ),
    );

  const hydrateSecretFromStore = Effect.fn("NapCatChannelService.hydrateSecretFromStore")(
    function* (secretRef: string) {
      if (!options.secretStore) {
        if (cachedSecretRef !== secretRef) {
          cachedSecret = undefined;
          cachedSecretRef = secretRef;
        }
        return cachedSecret;
      }
      const checked = yield* validateSecretRef(secretRef).pipe(Effect.option);
      if (Option.isNone(checked)) {
        cachedSecret = undefined;
        cachedSecretRef = secretRef;
        return undefined;
      }
      const stored = yield* options.secretStore
        .get(secretRef)
        .pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>()));
      cachedSecretRef = secretRef;
      if (Option.isSome(stored)) {
        const decoded = new TextDecoder().decode(stored.value).trim();
        cachedSecret = decoded.length > 0 ? decoded : undefined;
      } else {
        cachedSecret = undefined;
      }
      return cachedSecret;
    },
  );

  yield* hydrateSecretFromStore(config.tokenSecretRef);

  const syncConfig: NapCatChannelService["syncConfig"] = Effect.fn(
    "NapCatChannelService.syncConfig",
  )(function* (input) {
    const prev = config;
    config = normalizeNapCatConfig(input.napcatConfig);
    botsReplyConfig = normalizeBotsReplyConfig(input.botsConfig);
    if (prev.tokenSecretRef !== config.tokenSecretRef) {
      yield* hydrateSecretFromStore(config.tokenSecretRef);
    }
    if (
      prev.webhookRoute !== config.webhookRoute ||
      prev.rateLimitPerMin !== config.rateLimitPerMin ||
      prev.webhookAuthMode !== config.webhookAuthMode ||
      prev.tokenSecretRef !== config.tokenSecretRef
    ) {
      webhookGuard = buildGuard();
    }
  });

  const validateAndAuditOutboundUrl = Effect.fn("NapCatChannelService.validateAndAuditOutboundUrl")(
    function* (pathSuffix: string) {
      const fullUrl = `${config.oneBotBaseUrl}${pathSuffix}`;
      const parsed = parseUrlSafe(fullUrl);
      if (!parsed) {
        return { ok: false as const, url: fullUrl, error: "Invalid OneBot base URL." };
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return {
          ok: false as const,
          url: fullUrl,
          error: `Unsupported OneBot protocol "${parsed.protocol}".`,
        };
      }
      if (parsed.username || parsed.password || parsed.search || parsed.hash) {
        return {
          ok: false as const,
          url: fullUrl,
          error: "OneBot URL must not contain credentials, query strings, or fragments.",
        };
      }
      const host = normalizeHost(parsed.hostname);
      if (config.endpointMode === "loopback-only" && !STRICT_LOOPBACK_HOSTS.has(host)) {
        return {
          ok: false as const,
          url: fullUrl,
          error: `Outbound OneBot host "${host}" rejected by loopback-only policy.`,
        };
      }
      if (host === "localhost") {
        const lookup = yield* Effect.tryPromise({
          try: () => options.kernel.egress.guardedLookupAll("localhost"),
          catch: (err) => (err instanceof Error ? err.message : String(err)),
        }).pipe(Effect.option);
        if (
          Option.isNone(lookup) ||
          lookup.value.length === 0 ||
          lookup.value.some((addr) => !isLoopbackIpLiteral(addr.address))
        ) {
          return {
            ok: false as const,
            url: fullUrl,
            error: 'DNS verification for "localhost" returned non-loopback address.',
          };
        }
      }

      const egressVerdict = options.kernel.egress.evaluateRequest({
        pluginId: NAPCAT_PLUGIN_ID,
        url: fullUrl,
        method: "POST",
      });
      if (!egressVerdict.allowed) {
        return {
          ok: false as const,
          url: fullUrl,
          error: `Blocked by Egress Guard (${egressVerdict.reason}).`,
        };
      }

      const activeRev = (yield* options.kernel.revisions.active()).rev;
      const hookVerdict = yield* options.kernel.hooks.runEgressBefore({
        host,
        port: egressVerdict.port,
        protocol: parsed.protocol,
        revision: activeRev,
      });
      if (!hookVerdict.allowed) {
        return {
          ok: false as const,
          url: fullUrl,
          error: `Blocked by egress.request.before hook (${hookVerdict.reason ?? "denied"}).`,
        };
      }

      return { ok: true as const, url: fullUrl };
    },
  );

  const postOneBotApi = Effect.fn("NapCatChannelService.postOneBotApi")(function* (
    pathSuffix: string,
    payload: Readonly<Record<string, unknown>>,
  ) {
    const target = yield* validateAndAuditOutboundUrl(pathSuffix);
    if (!target.ok) {
      return { ok: false as const, url: target.url, error: target.error };
    }
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (cachedSecret) {
      headers.Authorization = `Bearer ${cachedSecret}`;
    }
    const encodedBody = encodeJsonPayload(payload);
    const responseResult = yield* Effect.tryPromise({
      try: async (signal) => {
        const res = await fetchFn(target.url, {
          method: "POST",
          headers,
          body: encodedBody,
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(OUTBOUND_FETCH_TIMEOUT_MS)]),
        });
        const text = await res.text();
        const parsedRes = parseJsonSafe(text);
        return {
          status: res.status,
          ok: res.ok,
          json: parsedRes.ok ? parsedRes.value : undefined,
          text,
        };
      },
      catch: (err) =>
        sanitizeChannelText(err instanceof Error ? err.message : String(err), [cachedSecret]),
    }).pipe(Effect.result);

    if (responseResult._tag === "Failure") {
      return { ok: false as const, url: target.url, error: responseResult.failure };
    }
    const res = responseResult.success;
    if (!res.ok) {
      return {
        ok: false as const,
        url: target.url,
        status: res.status,
        error: `OneBot HTTP ${res.status}`,
      };
    }
    if (res.json && typeof res.json === "object" && !Array.isArray(res.json)) {
      const obj = res.json as Readonly<Record<string, unknown>>;
      const statusStr = typeof obj.status === "string" ? obj.status.toLowerCase() : "";
      const retcode = typeof obj.retcode === "number" ? obj.retcode : undefined;
      if (statusStr === "failed" || (retcode !== undefined && retcode !== 0 && retcode !== 1)) {
        const detail =
          typeof obj.message === "string" && obj.message.trim()
            ? obj.message.trim()
            : typeof obj.wording === "string" && obj.wording.trim()
              ? obj.wording.trim()
              : `retcode=${retcode ?? "unknown"}`;
        return {
          ok: false as const,
          url: target.url,
          status: res.status,
          error: `OneBot API rejected (${detail})`,
        };
      }
    }
    return {
      ok: true as const,
      url: target.url,
      status: res.status,
      json: res.json,
    };
  });

  const sendReply: NapCatChannelService["sendReply"] = Effect.fn("NapCatChannelService.sendReply")(
    function* (input) {
      const numericId = Number.parseInt(input.targetId.trim(), 10);
      if (
        !/^[1-9]\d{0,15}$/.test(input.targetId.trim()) ||
        !Number.isSafeInteger(numericId) ||
        numericId <= 0
      ) {
        return { ok: false as const, error: `Invalid OneBot target id "${input.targetId}".` };
      }
      const message = truncateReply(input.text, botsReplyConfig.replyMaxChars);
      if (!message) {
        return { ok: false as const, error: "Outbound reply message cannot be empty." };
      }
      const endpoint = input.chatType === "group" ? "/send_group_msg" : "/send_private_msg";
      const body =
        input.chatType === "group"
          ? { group_id: numericId, message }
          : { user_id: numericId, message };
      const outcome = yield* postOneBotApi(endpoint, body);
      yield* router.recordActivity(
        {
          direction: "outbound",
          kind: endpoint.slice(1),
          summary: outcome.ok
            ? `Sent ${input.chatType} reply (${message.length} chars)`
            : `Reply failed: ${outcome.error}`,
          ok: outcome.ok,
          chatType: input.chatType,
          ...(input.chatType === "group"
            ? { groupId: input.targetId }
            : { senderId: input.targetId }),
        },
        [cachedSecret],
      );
      return outcome.ok
        ? { ok: true as const, status: outcome.status }
        : {
            ok: false as const,
            ...(outcome.status !== undefined ? { status: outcome.status } : {}),
            error: outcome.error,
          };
    },
  );

  const handleWebhook: NapCatChannelService["handleWebhook"] = Effect.fn(
    "NapCatChannelService.handleWebhook",
  )(function* (input) {
    if (!input.pluginEnabled) {
      return {
        status: 503 as const,
        body: { ok: false, error: "plugin_disabled" },
        headers: BASE_SECURITY_HEADERS,
      };
    }
    if (!cachedSecret) {
      yield* hydrateSecretFromStore(config.tokenSecretRef);
    }
    if (!cachedSecret) {
      return {
        status: 503 as const,
        body: { ok: false, error: "webhook_secret_unconfigured" },
        headers: BASE_SECURITY_HEADERS,
      };
    }

    const nowMs = yield* Clock.currentTimeMillis;
    const rawBodyHash = NodeCrypto.createHash("sha256").update(input.rawBody).digest("hex");
    const seqHeader = input.headers["x-cobyte-seq"] ?? input.headers["X-CoByte-Seq"] ?? undefined;
    const parsedSeq =
      seqHeader !== undefined && /^\d+$/.test(seqHeader.trim())
        ? Number.parseInt(seqHeader.trim(), 10)
        : undefined;

    let parsedEvent: Record<string, unknown> | null = null;
    const guardOutcome = webhookGuard.verify({
      route: input.route,
      rawBody: input.rawBody,
      headers: input.headers,
      replayKey: rawBodyHash,
      ...(parsedSeq !== undefined ? { seq: parsedSeq } : {}),
      nowMs,
      validateBeforeCommit: () => {
        const parsedAttempt = parseJsonSafe(input.rawBody.toString("utf8"));
        if (!parsedAttempt.ok) {
          return { ok: false, status: 400, reason: "invalid_json" };
        }
        const rawVal = parsedAttempt.value;
        if (!rawVal || typeof rawVal !== "object" || Array.isArray(rawVal)) {
          return { ok: false, status: 400, reason: "invalid_onebot_payload" };
        }
        const obj = rawVal as Record<string, unknown>;
        if (typeof obj.time !== "number" || !Number.isFinite(obj.time)) {
          return { ok: false, status: 400, reason: "missing_onebot_time" };
        }
        const nowSec = Math.floor(nowMs / 1_000);
        if (Math.abs(nowSec - obj.time) > REPLAY_CLOCK_SKEW_SEC) {
          return { ok: false, status: 409, reason: "replay-window-expired" };
        }
        parsedEvent = obj;
        return { ok: true };
      },
    });
    if (!guardOutcome.allowed) {
      yield* router.recordActivity({
        direction: "inbound",
        kind: "webhook-rejected",
        summary: `HTTP ${guardOutcome.status} ${guardOutcome.reason}`,
        ok: false,
      });
      return {
        status: guardOutcome.status,
        body: { ok: false, error: guardOutcome.reason },
        headers: guardOutcome.headers,
      };
    }

    const event = parsedEvent!;
    const postType = typeof event.post_type === "string" ? event.post_type : "unknown";
    if (postType !== "message") {
      return {
        status: 200 as const,
        body: { ok: true, accepted: true, ignored: postType },
        headers: guardOutcome.headers,
      };
    }

    const msg = parseOneBotMessageEvent(event);
    if (!msg) {
      return {
        status: 200 as const,
        body: { ok: true, accepted: false, reason: "unsupported-message-event" },
        headers: guardOutcome.headers,
      };
    }

    const targetId = msg.chatType === "group" ? msg.groupId! : msg.userId;
    const routed = yield* router.routeInbound({
      msg: {
        chatType: msg.chatType,
        senderId: msg.userId,
        ...(msg.groupId ? { groupId: msg.groupId } : {}),
        text: msg.text,
        mentionedBot: msg.mentionedBot,
      },
      allowlist: {
        allowedUserIds: config.allowedUserIds,
        allowedGroupIds: config.allowedGroupIds,
        requireAtInGroup: config.requireAtInGroup,
      },
      botsConfig: botsReplyConfig,
      enforceAllowlist: true,
      deliverReply: (text) =>
        sendReply({ chatType: msg.chatType, targetId, text }).pipe(Effect.asVoid),
    });

    if (routed.reason === "thread-bridge-unavailable") {
      return {
        status: 503 as const,
        body: { ok: false, error: "thread_bridge_unavailable", replyText: routed.replyText },
        headers: guardOutcome.headers,
      };
    }

    if (routed.queued) {
      return {
        status: 202 as const,
        body: {
          ok: true,
          accepted: true,
          queued: true,
          botId: routed.botId,
          threadId: routed.threadId,
        },
        headers: guardOutcome.headers,
      };
    }

    return {
      status: 200 as const,
      body: {
        ok: true,
        accepted: routed.accepted,
        ...(routed.commandHandled ? { commandHandled: true } : { reason: routed.reason }),
        ...(routed.replyText ? { replyText: routed.replyText } : {}),
      },
      headers: guardOutcome.headers,
    };
  });

  const setTokenSecret: NapCatChannelService["setTokenSecret"] = Effect.fn(
    "NapCatChannelService.setTokenSecret",
  )(function* (rawToken) {
    const token = rawToken.trim();
    if (token.length === 0 || token.length > 1024) {
      return yield* new BotChannelError({
        message: "NapCatQQ token secret must be 1 to 1024 characters.",
      });
    }
    const secretRef = config.tokenSecretRef;
    yield* validateSecretRef(secretRef);
    if (!options.secretStore) {
      return yield* new BotChannelError({
        message: "ServerSecretStore is unavailable on this CoByte host.",
      });
    }
    yield* options.secretStore.set(secretRef, new TextEncoder().encode(token)).pipe(
      Effect.mapError(
        (err) =>
          new BotChannelError({
            message: `Failed to persist NapCatQQ secret: ${err.message}`,
          }),
      ),
    );
    cachedSecret = token;
    cachedSecretRef = secretRef;
    yield* router.recordActivity({
      direction: "diagnostic",
      kind: "secret-updated",
      summary: `Updated ServerSecretStore secret (${secretRef})`,
      ok: true,
    });
    return { configured: true as const, secretRef };
  });

  const clearTokenSecret: NapCatChannelService["clearTokenSecret"] = Effect.fn(
    "NapCatChannelService.clearTokenSecret",
  )(function* () {
    const secretRef = config.tokenSecretRef;
    yield* validateSecretRef(secretRef);
    if (options.secretStore) {
      yield* options.secretStore.remove(secretRef).pipe(
        Effect.mapError(
          (err) =>
            new BotChannelError({
              message: `Failed clearing NapCatQQ secret: ${err.message}`,
            }),
        ),
      );
    }
    cachedSecret = undefined;
    cachedSecretRef = secretRef;
    yield* router.recordActivity({
      direction: "diagnostic",
      kind: "secret-cleared",
      summary: `Cleared ServerSecretStore secret (${secretRef})`,
      ok: true,
    });
    return { configured: false as const, secretRef };
  });

  const testConnection: NapCatChannelService["testConnection"] = Effect.fn(
    "NapCatChannelService.testConnection",
  )(function* () {
    const res = yield* postOneBotApi("/get_login_info", {});
    const loginInfo =
      res.ok && res.json && typeof res.json === "object" && !Array.isArray(res.json)
        ? (res.json as Readonly<Record<string, unknown>>)
        : undefined;
    yield* router.recordActivity(
      {
        direction: "diagnostic",
        kind: "connection-test",
        summary: res.ok
          ? `OneBot /get_login_info reachable (HTTP ${res.status})`
          : `OneBot /get_login_info failed: ${res.error}`,
        ok: res.ok,
      },
      [cachedSecret],
    );
    return res.ok
      ? { ok: true, url: res.url, status: res.status, ...(loginInfo ? { loginInfo } : {}) }
      : {
          ok: false,
          url: res.url,
          ...(res.status !== undefined ? { status: res.status } : {}),
          error: res.error,
        };
  });

  const simulateInbound: NapCatChannelService["simulateInbound"] = Effect.fn(
    "NapCatChannelService.simulateInbound",
  )(function* (input) {
    const userId = parsePositiveIntId(input.userId);
    if (!userId) {
      return yield* new BotChannelError({
        message: "simulateInbound requires a positive numeric userId.",
      });
    }
    const groupId = input.chatType === "group" ? parsePositiveIntId(input.groupId) : undefined;
    if (input.chatType === "group" && !groupId) {
      return yield* new BotChannelError({
        message: "simulateInbound with chatType='group' requires a positive numeric groupId.",
      });
    }
    const text = input.text.trim();
    if (!text) {
      return yield* new BotChannelError({
        message: "simulateInbound requires non-empty text.",
      });
    }

    const outcome = yield* router.routeInbound({
      msg: {
        chatType: input.chatType,
        senderId: userId,
        ...(groupId ? { groupId } : {}),
        text,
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

  const hasConfiguredSecret: NapCatChannelService["hasConfiguredSecret"] = Effect.fn(
    "NapCatChannelService.hasConfiguredSecret",
  )(function* () {
    if (!cachedSecret && options.secretStore) {
      yield* hydrateSecretFromStore(config.tokenSecretRef);
    }
    return cachedSecret !== undefined;
  });

  const getStatus: NapCatChannelService["getStatus"] = Effect.fn("NapCatChannelService.getStatus")(
    function* () {
      if (!cachedSecret && options.secretStore) {
        yield* hydrateSecretFromStore(config.tokenSecretRef);
      }
      return {
        pluginId: NAPCAT_PLUGIN_ID,
        endpointMode: config.endpointMode,
        oneBotBaseUrl: config.oneBotBaseUrl,
        allowedHosts: [...config.allowedHosts],
        webhookRoute: config.webhookRoute,
        webhookAuthMode: config.webhookAuthMode,
        rateLimitPerMin: config.rateLimitPerMin,
        tokenSecretRef: config.tokenSecretRef,
        secretConfigured: cachedSecret !== undefined,
        secretStoreAvailable: options.secretStore !== undefined,
        allowedUserIds: [...config.allowedUserIds],
        allowedGroupIds: [...config.allowedGroupIds],
        requireAtInGroup: config.requireAtInGroup,
        allowlistConfigured: config.allowedUserIds.length > 0,
        threadBridgeReady: threadBridge !== undefined,
        recentActivity: router.getRecentActivity(30),
      };
    },
  );

  return {
    syncConfig,
    setThreadBridge: (bridge) => {
      threadBridge = bridge;
    },
    getThreadBridge: () => threadBridge,
    getConfig: () => config,
    hasConfiguredSecret,
    getStatus,
    setTokenSecret,
    clearTokenSecret,
    handleWebhook,
    testConnection,
    sendReply,
    simulateInbound,
  } satisfies NapCatChannelService;
});
