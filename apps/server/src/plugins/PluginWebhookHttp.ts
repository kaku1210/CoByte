// @effect-diagnostics nodeBuiltinImport:off -- Loopback address validation and command id generation use node:crypto and node:net.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";

import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import { CommandId, MessageId, ProjectId, ThreadId } from "@cobyte/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { requestUrl } from "../requestUrl.ts";
import {
  BotChannelError,
  type BotBindableThread,
  type BotsThreadBridge,
} from "./BotChannelRouter.ts";
import { FEISHU_PLUGIN_ID } from "./channels/FeishuChannelService.ts";
import type { OfficialChannelWebhookResult } from "./channels/OfficialChannelCommon.ts";
import { QQ_OFFICIAL_PLUGIN_ID } from "./channels/QqOfficialChannelService.ts";
import { WECOM_PLUGIN_ID } from "./channels/WeComChannelService.ts";
import { NAPCAT_PLUGIN_ID } from "./NapCatChannelService.ts";
import * as PluginControlPlane from "./PluginControlPlane.ts";

const NAPCAT_ROUTE_PREFIX = "/api/plugins/community.napcat-qq";
const NAPCAT_HEALTH_ROUTE = `${NAPCAT_ROUTE_PREFIX}/health`;
const QQ_OFFICIAL_ROUTE_PREFIX = `/api/plugins/${QQ_OFFICIAL_PLUGIN_ID}`;
const FEISHU_ROUTE_PREFIX = `/api/plugins/${FEISHU_PLUGIN_ID}`;
const WECOM_ROUTE_PREFIX = `/api/plugins/${WECOM_PLUGIN_ID}`;
const WEBHOOK_MAX_BODY_BYTES = 1024 * 1024;
const MAX_RATE_LIMIT_SOURCES = 1024;

const FORBIDDEN_FORWARD_HEADERS: ReadonlyArray<string> = [
  "origin",
  "x-forwarded-for",
  "forwarded",
  "cf-connecting-ip",
  "x-real-ip",
  "x-cobyte-relay-delivery-id",
];

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

function isLoopbackRemoteAddress(raw: string | undefined): boolean {
  if (!raw) return false;
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (cleaned === "127.0.0.1" || cleaned === "::1" || cleaned === "::ffff:127.0.0.1") {
    return true;
  }
  if (cleaned.startsWith("::ffff:")) {
    const v4 = cleaned.slice("::ffff:".length);
    return NodeNet.isIPv4(v4) && v4.startsWith("127.");
  }
  return NodeNet.isIPv4(cleaned) && cleaned.startsWith("127.");
}

function readSocketRemoteAddress(
  request: HttpServerRequest.HttpServerRequest,
  overrideRemoteAddress?: string | undefined,
): string | undefined {
  if (overrideRemoteAddress !== undefined) {
    return overrideRemoteAddress;
  }
  try {
    const incoming = NodeHttpServerRequest.toIncomingMessage(request);
    if (incoming?.socket?.remoteAddress) {
      return incoming.socket.remoteAddress;
    }
  } catch {
    // Request may originate from a synthetic/non-Node adapter (e.g. Web handler).
  }
  if (Option.isSome(request.remoteAddress)) {
    return request.remoteAddress.value;
  }
  return undefined;
}

function normalizeRequestHeaders(
  request: HttpServerRequest.HttpServerRequest,
): Readonly<Record<string, string | undefined>> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(request.headers)) {
    const lower = key.toLowerCase();
    if (lower === "cookie") continue;
    if (typeof value === "string") {
      out[lower] = value;
    }
  }
  return out;
}

function isLoopbackHostHeader(rawHostHeader: string | undefined): boolean {
  if (!rawHostHeader) return true;
  const trimmed = rawHostHeader.trim().toLowerCase();
  if (!trimmed) return true;
  let hostPart = trimmed;
  if (trimmed.startsWith("[")) {
    const endIdx = trimmed.indexOf("]");
    if (endIdx < 0) return false;
    hostPart = trimmed.slice(1, endIdx);
  } else {
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx >= 0) {
      hostPart = trimmed.slice(0, colonIdx);
    }
  }
  return hostPart === "localhost" || isLoopbackRemoteAddress(hostPart);
}

export function checkLoopbackOriginAndProxy(
  request: HttpServerRequest.HttpServerRequest,
  headers: Readonly<Record<string, string | undefined>>,
  overrideRemoteAddress?: string | undefined,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  for (const forbidden of FORBIDDEN_FORWARD_HEADERS) {
    const val = headers[forbidden];
    if (typeof val === "string" && val.trim().length > 0) {
      return { ok: false, reason: `forbidden-header:${forbidden}` };
    }
  }
  if (!isLoopbackHostHeader(headers.host)) {
    return { ok: false, reason: `non-loopback-host:${headers.host ?? "unknown"}` };
  }
  const remoteAddress = readSocketRemoteAddress(request, overrideRemoteAddress);
  if (!isLoopbackRemoteAddress(remoteAddress)) {
    return { ok: false, reason: `non-loopback-remote:${remoteAddress ?? "unknown"}` };
  }
  return { ok: true };
}

function jsonResponse(
  status: number,
  body: Readonly<Record<string, unknown>>,
  extraHeaders?: Readonly<Record<string, string>>,
) {
  return HttpServerResponse.jsonUnsafe(body, {
    status,
    headers: { ...SECURITY_HEADERS, ...extraHeaders },
  });
}

function renderWebhookResult(result: OfficialChannelWebhookResult) {
  if (typeof result.body === "string") {
    return HttpServerResponse.text(result.body, {
      status: result.status,
      contentType: result.contentType ?? "text/plain; charset=utf-8",
      headers: { ...SECURITY_HEADERS, ...result.headers },
    });
  }
  return jsonResponse(result.status, result.body, result.headers);
}

/** Bounded per-source and per-channel sliding-window rate limiter protecting public webhooks. */
function createPerSourceRateLimiter() {
  const buckets = new Map<string, Array<number>>();
  const channelBuckets = new Map<string, Array<number>>();
  return (sourceKey: string, limitPerMin: number, nowMs: number): boolean => {
    const channelId = sourceKey.split(":")[0] ?? sourceKey;
    const globalLimit = Math.max(limitPerMin, limitPerMin * 4);
    const chActive = (channelBuckets.get(channelId) ?? []).filter((ts) => nowMs - ts < 60_000);
    if (chActive.length >= globalLimit) {
      channelBuckets.set(channelId, chActive);
      return false;
    }

    const existing = buckets.get(sourceKey) ?? [];
    const active = existing.filter((ts) => nowMs - ts < 60_000);
    if (active.length >= limitPerMin) {
      buckets.set(sourceKey, active);
      return false;
    }
    active.push(nowMs);
    chActive.push(nowMs);
    channelBuckets.set(channelId, chActive);
    if (!buckets.has(sourceKey)) {
      while (buckets.size >= MAX_RATE_LIMIT_SOURCES) {
        const oldest = buckets.keys().next().value;
        if (oldest === undefined) break;
        buckets.delete(oldest);
      }
    }
    buckets.set(sourceKey, active);
    return true;
  };
}

/** Adapts ThreadManagementService into the decoupled BotsThreadBridge used by all bot channels. */
function createThreadManagementBridge(
  threads: ThreadManagementService.ThreadManagementService["Service"],
): BotsThreadBridge {
  return {
    listThreads: () =>
      threads.listProjectThreads({ includeSubagents: false }).pipe(
        Effect.map((entries): ReadonlyArray<BotBindableThread> =>
          entries.slice(0, 100).map((entry) => ({
            threadId: entry.id,
            projectId: entry.projectId,
            title: entry.title,
            updatedAt: DateTime.formatIso(entry.updatedAt),
          })),
        ),
        Effect.orElseSucceed(() => [] as ReadonlyArray<BotBindableThread>),
      ),
    sendAndWait: Effect.fn("PluginWebhookHttp.sendAndWait")(function* (input) {
      const projectId = ProjectId.make(input.projectId);
      const threadId = ThreadId.make(input.threadId);
      const sent = yield* threads
        .sendToThread({
          projectId,
          threadId,
          commandId: CommandId.make(`cmd-bot-${NodeCrypto.randomUUID()}`),
          messageId: MessageId.make(`msg-bot-${NodeCrypto.randomUUID()}`),
          text: input.text,
          attachments: [],
          mode: "queue",
          createdBy: "user",
          creationSource: "server",
        })
        .pipe(
          Effect.mapError(
            (err) =>
              new BotChannelError({
                message: err instanceof Error ? err.message : String(err),
              }),
          ),
        );

      const waited = yield* threads
        .waitForThread({
          projectId,
          threadId,
          runId: sent.run.id,
          timeoutMs: input.timeoutMs,
        })
        .pipe(
          Effect.mapError(
            (err) =>
              new BotChannelError({
                message: err instanceof Error ? err.message : String(err),
              }),
          ),
        );

      const targetRunId = waited.resultRun?.id ?? waited.run?.id ?? sent.run.id;
      let replyText: string | null = null;
      if (!waited.timedOut) {
        const projection = yield* threads.getThreadProjection(threadId).pipe(Effect.option);
        if (Option.isSome(projection)) {
          const matchingAssistantMessages = projection.value.messages.filter(
            (m) => m.role === "assistant" && m.runId === targetRunId && m.text.trim().length > 0,
          );
          const latest = matchingAssistantMessages[matchingAssistantMessages.length - 1];
          if (latest) {
            replyText = latest.text.trim();
          }
        }
      }

      return {
        runId: targetRunId,
        delivery: sent.delivery,
        status: waited.resultRun?.status ?? waited.run?.status ?? sent.run.status,
        timedOut: waited.timedOut,
        replyText,
      };
    }),
  };
}

const readBoundedRawBody = Effect.fn("PluginWebhookHttp.readBoundedRawBody")(function* (
  request: HttpServerRequest.HttpServerRequest,
  headers: Readonly<Record<string, string | undefined>>,
) {
  const contentLengthHeader = headers["content-length"];
  if (contentLengthHeader !== undefined) {
    const parsedLen = Number(contentLengthHeader);
    if (!Number.isFinite(parsedLen) || parsedLen < 0 || parsedLen > WEBHOOK_MAX_BODY_BYTES) {
      return { ok: false as const, status: 413 as const };
    }
  }
  const maybeBody = yield* request.arrayBuffer.pipe(
    Effect.map((ab) => Buffer.from(ab)),
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(WEBHOOK_MAX_BODY_BYTES)),
    Effect.option,
  );
  if (Option.isNone(maybeBody) || maybeBody.value.byteLength > WEBHOOK_MAX_BODY_BYTES) {
    return { ok: false as const, status: 413 as const };
  }
  return { ok: true as const, rawBody: maybeBody.value };
});

function resolveSourceRateKey(
  pluginId: string,
  request: HttpServerRequest.HttpServerRequest,
  _headers: Readonly<Record<string, string | undefined>>,
  overrideRemoteAddress?: string | undefined,
): string {
  // Never trust client-spoofable X-Forwarded-For without explicit trusted-proxy verification.
  const remote = readSocketRemoteAddress(request, overrideRemoteAddress) || "unknown";
  return `${pluginId}:${remote}`;
}

/** Builds the Effect HttpRouter route layer for NapCatQQ and official bot channel webhooks inside `kernel-mount`. */
export function makePluginWebhookRoutes(options?: {
  readonly testRemoteAddress?: string | undefined;
}) {
  const checkPublicRateLimit = createPerSourceRateLimiter();

  return HttpRouter.use((router) =>
    Effect.gen(function* () {
      const maybeControlPlane = yield* Effect.serviceOption(PluginControlPlane.PluginControlPlane);
      const maybeThreads = yield* Effect.serviceOption(
        ThreadManagementService.ThreadManagementService,
      );
      if (Option.isSome(maybeControlPlane) && Option.isSome(maybeThreads)) {
        maybeControlPlane.value.setThreadBridge(createThreadManagementBridge(maybeThreads.value));
      }

      // 1. NapCatQQ loopback-only routes
      const napcatHealthHandler = Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const headers = normalizeRequestHeaders(request);
        const cp = Option.getOrUndefined(maybeControlPlane);
        const endpointMode = cp?.napcat.getConfig().endpointMode ?? "loopback-only";
        if (endpointMode === "loopback-only") {
          const guard = checkLoopbackOriginAndProxy(request, headers, options?.testRemoteAddress);
          if (!guard.ok) {
            return jsonResponse(403, { ok: false, error: guard.reason });
          }
        }
        const enabled = cp ? yield* cp.isPluginEnabled(NAPCAT_PLUGIN_ID) : false;
        return jsonResponse(200, { ok: true, enabled });
      });

      const napcatWebhookHandler = Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const headers = normalizeRequestHeaders(request);
        const cp = Option.getOrUndefined(maybeControlPlane);
        if (!cp) {
          return jsonResponse(503, { ok: false, error: "control_plane_unavailable" });
        }

        const activeCfg = cp.napcat.getConfig();
        if (activeCfg.endpointMode === "loopback-only") {
          const guard = checkLoopbackOriginAndProxy(request, headers, options?.testRemoteAddress);
          if (!guard.ok) {
            return jsonResponse(403, { ok: false, error: guard.reason });
          }
        }

        const parsedUrl = requestUrl(request);
        const pathname = Option.isSome(parsedUrl)
          ? parsedUrl.value.pathname
          : (request.url.split("?")[0] ?? "");
        if (pathname !== activeCfg.webhookRoute) {
          return jsonResponse(404, { ok: false, error: "webhook_route_not_found" });
        }

        const pluginEnabled = yield* cp.isPluginEnabled(NAPCAT_PLUGIN_ID);
        if (!pluginEnabled) {
          return jsonResponse(503, { ok: false, error: "plugin_disabled" });
        }
        const secretReady = yield* cp.napcat.hasConfiguredSecret();
        if (!secretReady) {
          return jsonResponse(503, { ok: false, error: "webhook_secret_unconfigured" });
        }

        const bodyRes = yield* readBoundedRawBody(request, headers);
        if (!bodyRes.ok) {
          return jsonResponse(413, { ok: false, error: "body_too_large" });
        }

        const result = yield* cp.napcat.handleWebhook({
          route: pathname,
          rawBody: bodyRes.rawBody,
          headers,
          pluginEnabled,
        });
        return jsonResponse(result.status, result.body, result.headers);
      });

      // 2. QQ Official optional Ed25519 Webhook
      const qqOfficialWebhookHandler = Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const headers = normalizeRequestHeaders(request);
        const cp = Option.getOrUndefined(maybeControlPlane);
        if (!cp) return jsonResponse(503, { ok: false, error: "control_plane_unavailable" });

        const cfg = cp.officialChannels.qqOfficial.getConfig();
        const parsedUrl = requestUrl(request);
        const pathname = Option.isSome(parsedUrl)
          ? parsedUrl.value.pathname
          : (request.url.split("?")[0] ?? "");
        if (pathname !== cfg.webhookRoute) {
          return jsonResponse(404, { ok: false, error: "webhook_route_not_found" });
        }
        const pluginEnabled = yield* cp.isPluginEnabled(QQ_OFFICIAL_PLUGIN_ID);
        if (!pluginEnabled || cfg.transportMode !== "webhook") {
          return jsonResponse(503, { ok: false, error: "webhook_mode_disabled" });
        }
        const nowMs = yield* Clock.currentTimeMillis;
        const rateKey = resolveSourceRateKey(
          QQ_OFFICIAL_PLUGIN_ID,
          request,
          headers,
          options?.testRemoteAddress,
        );
        if (!checkPublicRateLimit(rateKey, cfg.rateLimitPerMin, nowMs)) {
          return jsonResponse(429, { ok: false, error: "rate_limit_exceeded" });
        }
        const bodyRes = yield* readBoundedRawBody(request, headers);
        if (!bodyRes.ok) {
          return jsonResponse(413, { ok: false, error: "body_too_large" });
        }
        const result = yield* cp.officialChannels.qqOfficial.handleWebhook({
          route: pathname,
          rawBody: bodyRes.rawBody,
          headers,
          pluginEnabled,
        });
        return renderWebhookResult(result);
      });

      // 3. Feishu / Lark optional fail-closed Webhook
      const feishuWebhookHandler = Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const headers = normalizeRequestHeaders(request);
        const cp = Option.getOrUndefined(maybeControlPlane);
        if (!cp) return jsonResponse(503, { ok: false, error: "control_plane_unavailable" });

        const cfg = cp.officialChannels.feishu.getConfig();
        const parsedUrl = requestUrl(request);
        const pathname = Option.isSome(parsedUrl)
          ? parsedUrl.value.pathname
          : (request.url.split("?")[0] ?? "");
        if (pathname !== cfg.webhookRoute) {
          return jsonResponse(404, { ok: false, error: "webhook_route_not_found" });
        }
        const pluginEnabled = yield* cp.isPluginEnabled(FEISHU_PLUGIN_ID);
        if (!pluginEnabled || cfg.transportMode !== "webhook") {
          return jsonResponse(503, { ok: false, error: "webhook_mode_disabled" });
        }
        const nowMs = yield* Clock.currentTimeMillis;
        const rateKey = resolveSourceRateKey(
          FEISHU_PLUGIN_ID,
          request,
          headers,
          options?.testRemoteAddress,
        );
        if (!checkPublicRateLimit(rateKey, cfg.rateLimitPerMin, nowMs)) {
          return jsonResponse(429, { ok: false, error: "rate_limit_exceeded" });
        }
        const bodyRes = yield* readBoundedRawBody(request, headers);
        if (!bodyRes.ok) {
          return jsonResponse(413, { ok: false, error: "body_too_large" });
        }
        const result = yield* cp.officialChannels.feishu.handleWebhook({
          route: pathname,
          rawBody: bodyRes.rawBody,
          headers,
          pluginEnabled,
        });
        return renderWebhookResult(result);
      });

      // 4. WeCom official encrypted callback (GET verification + POST XML)
      const makeWeComHandler = Effect.fn("PluginWebhookHttp.wecomWebhook")(function* (
        method: "GET" | "POST",
      ) {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const headers = normalizeRequestHeaders(request);
        const cp = Option.getOrUndefined(maybeControlPlane);
        if (!cp) return jsonResponse(503, { ok: false, error: "control_plane_unavailable" });

        const cfg = cp.officialChannels.wecom.getConfig();
        const parsedUrl = requestUrl(request);
        const pathname = Option.isSome(parsedUrl)
          ? parsedUrl.value.pathname
          : (request.url.split("?")[0] ?? "");
        const query = Option.isSome(parsedUrl)
          ? parsedUrl.value.searchParams
          : new URLSearchParams(request.url.split("?")[1] ?? "");
        if (pathname !== cfg.webhookRoute) {
          return jsonResponse(404, { ok: false, error: "webhook_route_not_found" });
        }
        const pluginEnabled = yield* cp.isPluginEnabled(WECOM_PLUGIN_ID);
        if (!pluginEnabled) {
          return jsonResponse(503, { ok: false, error: "plugin_disabled" });
        }
        const nowMs = yield* Clock.currentTimeMillis;
        const rateKey = resolveSourceRateKey(
          WECOM_PLUGIN_ID,
          request,
          headers,
          options?.testRemoteAddress,
        );
        if (!checkPublicRateLimit(rateKey, cfg.rateLimitPerMin, nowMs)) {
          return jsonResponse(429, { ok: false, error: "rate_limit_exceeded" });
        }
        let rawBody = Buffer.alloc(0);
        if (method === "POST") {
          const bodyRes = yield* readBoundedRawBody(request, headers);
          if (!bodyRes.ok) {
            return jsonResponse(413, { ok: false, error: "body_too_large" });
          }
          rawBody = bodyRes.rawBody;
        }
        const result = yield* cp.officialChannels.wecom.handleWebhook({
          method,
          route: pathname,
          query,
          rawBody,
          pluginEnabled,
        });
        return renderWebhookResult(result);
      });

      yield* router.add("GET", NAPCAT_HEALTH_ROUTE, napcatHealthHandler);
      yield* router.add("POST", `${NAPCAT_ROUTE_PREFIX}/*`, napcatWebhookHandler);
      yield* router.add("POST", `${QQ_OFFICIAL_ROUTE_PREFIX}/*`, qqOfficialWebhookHandler);
      yield* router.add("POST", `${FEISHU_ROUTE_PREFIX}/*`, feishuWebhookHandler);
      yield* router.add("GET", `${WECOM_ROUTE_PREFIX}/*`, makeWeComHandler("GET"));
      yield* router.add("POST", `${WECOM_ROUTE_PREFIX}/*`, makeWeComHandler("POST"));
    }),
  );
}

export const routeLayer = makePluginWebhookRoutes();
