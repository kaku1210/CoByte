// @effect-diagnostics nodeBuiltinImport:off -- Constant-time pairing checks and activity IDs use node:crypto.
import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as PluginKernel from "@cobyte/plugin-kernel";
import type { BotsCoreService } from "./BotsCoreService.ts";

export class BotChannelError extends Schema.TaggedError<BotChannelError>()("BotChannelError", {
  message: Schema.String,
}) {}

export interface BotBindableThread {
  readonly threadId: string;
  readonly projectId: string;
  readonly title: string;
  readonly updatedAt: string;
}

export interface BotsThreadDispatchOutcome {
  readonly runId: string;
  readonly delivery: string;
  readonly status: string;
  readonly timedOut: boolean;
  readonly replyText: string | null;
}

export interface BotsThreadBridge {
  readonly listThreads: () => Effect.Effect<ReadonlyArray<BotBindableThread>>;
  readonly sendAndWait: (input: {
    readonly projectId: string;
    readonly threadId: string;
    readonly text: string;
    readonly timeoutMs: number;
  }) => Effect.Effect<BotsThreadDispatchOutcome, BotChannelError>;
}

export interface BotChannelActivityEntry {
  readonly id: string;
  readonly at: string;
  readonly channelId: string;
  readonly direction: "inbound" | "outbound" | "diagnostic";
  readonly kind: string;
  readonly summary: string;
  readonly ok: boolean;
  readonly chatType?: "private" | "group" | undefined;
  readonly senderId?: string | undefined;
  readonly groupId?: string | undefined;
  readonly botId?: string | undefined;
  readonly threadId?: string | undefined;
}

export interface BotChannelPairingInfo {
  readonly scope: "private" | "group";
  readonly command: string;
  readonly telegramCommand: string;
  readonly expiresAt: string;
  readonly failedAttempts: number;
  readonly maxFailedAttempts: number;
}

/** Redacted active pairing status safe to return in read-only/MCP `status` snapshots (never contains the code). */
export interface BotChannelPairingSummary {
  readonly active: true;
  readonly scope: "private" | "group";
  readonly expiresAt: string;
  readonly failedAttempts: number;
  readonly maxFailedAttempts: number;
}

export interface BotChannelInboundMessage {
  readonly chatType: "private" | "group";
  readonly senderId: string;
  readonly senderName?: string | undefined;
  readonly groupId?: string | undefined;
  readonly text: string;
  readonly mentionedBot: boolean;
  readonly messageId?: string | undefined;
  readonly botId?: string | undefined;
}

export interface BotChannelAllowlistConfig {
  readonly allowedUserIds: ReadonlyArray<string>;
  readonly allowedGroupIds: ReadonlyArray<string>;
  readonly requireAtInGroup: boolean;
}

export interface NormalizedBotsReplyConfig {
  readonly autoReplyEnabled: boolean;
  readonly replyMaxChars: number;
  readonly turnWaitTimeoutSec: number;
}

export type BotChannelAllowlistBindFn = (input: {
  readonly pluginId: string;
  readonly addUserId?: string | undefined;
  readonly addGroupId?: string | undefined;
}) => Effect.Effect<void, BotChannelError>;

export interface BotChannelWebSocketLike {
  readonly readyState: number;
  binaryType: string;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onclose: ((event: { readonly code?: number; readonly reason?: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send: (data: string | Uint8Array | ArrayBuffer) => void;
  close: (code?: number, reason?: string) => void;
}

export type BotChannelWebSocketFactory = (url: string) => BotChannelWebSocketLike;

const PAIRING_TTL_MS = 15 * 60_000;
const PAIRING_MAX_FAILURES = 5;
const PAIRING_RATE_LIMIT_PER_MIN = 5;
const MAX_ACTIVITY_ENTRIES = 100;
const MAX_CONCURRENT_THREAD_DISPATCHES = 4;
const DEFAULT_OUTBOUND_TIMEOUT_MS = 10_000;

const PAIRING_INTERCEPT_RE = /^(?:绑定群?|\/bind(?:group)?(?:@[A-Za-z0-9_]+)?)(?:[\s\u3000]+.*)?$/i;
const PAIRING_EXACT_RE =
  /^(绑定群|绑定|\/bindgroup(?:@[A-Za-z0-9_]+)?|\/bind(?:@[A-Za-z0-9_]+)?)[\s\u3000]+([a-f0-9]{12})$/i;

function isoFromMs(ms: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

export function parseUrlSafe(rawUrl: string): URL | null {
  try {
    return new URL(rawUrl);
  } catch {
    return null;
  }
}

export function parseJsonSafe(
  rawText: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(rawText) };
  } catch {
    return { ok: false };
  }
}

export function encodeJsonPayload(payload: unknown): string {
  return JSON.stringify(payload);
}

export function toStringArray(raw: unknown): ReadonlyArray<string> {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export function normalizeBotsReplyConfig(
  raw: Readonly<Record<string, unknown>>,
): NormalizedBotsReplyConfig {
  return {
    autoReplyEnabled: raw.autoReplyEnabled !== false,
    replyMaxChars:
      typeof raw.replyMaxChars === "number" && Number.isFinite(raw.replyMaxChars)
        ? Math.max(200, Math.min(4000, Math.trunc(raw.replyMaxChars)))
        : 1500,
    turnWaitTimeoutSec:
      typeof raw.turnWaitTimeoutSec === "number" && Number.isFinite(raw.turnWaitTimeoutSec)
        ? Math.max(15, Math.min(600, Math.trunc(raw.turnWaitTimeoutSec)))
        : 120,
  };
}

export function truncateReply(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(20, maxChars - 16)).trimEnd()}\n... [truncated]`;
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return NodeCrypto.timingSafeEqual(bufA, bufB);
}

/** Strips literal secrets, Telegram `/bot<token>/`, and sensitive query parameters before logging or returning text. */
export function sanitizeChannelText(
  raw: string,
  activeSecrets: ReadonlyArray<string | undefined> = [],
): string {
  let out = raw;
  for (const secret of activeSecrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  out = out.replace(/\/bot[^/\s?]+/gi, "/bot[REDACTED]");
  out = out.replace(
    /([?&](?:corpsecret|access_token|ticket|session|secret|token|client_secret|app_secret)=)[^&\s]+/gi,
    "$1[REDACTED]",
  );
  return out;
}

/** Strips query params, credentials, and Telegram `/bot<token>/` segments before recording a URL in Egress Guard audits. */
function sanitizeUrlForAudit(rawUrl: string): string {
  const parsed = parseUrlSafe(rawUrl);
  if (!parsed) return "https://invalid.local/";
  const safePath = parsed.pathname.replace(/\/bot[^/]+/i, "/bot[REDACTED]");
  const protocol = parsed.protocol;
  const hostPort = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  return `${protocol}//${hostPort}${safePath}`;
}

function hostMatchesExactOrPrefixPattern(
  hostnameRaw: string,
  allowedPatterns: ReadonlyArray<string>,
): boolean {
  const hostname = hostnameRaw
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  for (const patternRaw of allowedPatterns) {
    const pattern = patternRaw.trim().toLowerCase();
    if (pattern.includes("*")) {
      const idx = pattern.indexOf("*");
      const prefix = pattern.slice(0, idx);
      const suffix = pattern.slice(idx + 1);
      if (
        hostname.startsWith(prefix) &&
        hostname.endsWith(suffix) &&
        hostname.length > prefix.length + suffix.length
      ) {
        const middle = hostname.slice(prefix.length, hostname.length - suffix.length);
        if (/^[a-z0-9-]+$/i.test(middle)) {
          return true;
        }
      }
    } else if (hostname === pattern) {
      return true;
    }
  }
  return false;
}

/**
 * Validates and audits an official vendor HTTP/WSS outbound URL against exact host pinning,
 * Egress Guard L1 (with secret-stripped audit URL), and egress.request.before hooks.
 */
export const auditOfficialOutboundUrl = Effect.fn("BotChannelRouter.auditOfficialOutboundUrl")(
  function* (input: {
    readonly kernel: PluginKernel.PluginKernelService;
    readonly pluginId: string;
    readonly url: string;
    readonly method: string;
    readonly allowedProtocols: ReadonlyArray<"https:" | "wss:">;
    readonly allowedHostPatterns: ReadonlyArray<string>;
    readonly requireDefaultPort?: boolean | undefined;
    readonly requiredPathPrefix?: string | undefined;
    readonly activeSecrets?: ReadonlyArray<string | undefined> | undefined;
  }) {
    const parsed = parseUrlSafe(input.url);
    const auditUrl = sanitizeUrlForAudit(input.url);
    if (!parsed) {
      return { ok: false as const, auditUrl, error: "Invalid outbound channel URL." };
    }
    if (!input.allowedProtocols.includes(parsed.protocol as "https:" | "wss:")) {
      return {
        ok: false as const,
        auditUrl,
        error: `Unsupported protocol "${parsed.protocol}" for ${input.pluginId}.`,
      };
    }
    if (parsed.username || parsed.password || parsed.hash) {
      return {
        ok: false as const,
        auditUrl,
        error: "Outbound channel URL must not contain userinfo or fragments.",
      };
    }
    if (input.requireDefaultPort && parsed.port && parsed.port !== "443") {
      return {
        ok: false as const,
        auditUrl,
        error: `Non-standard port "${parsed.port}" is forbidden for ${input.pluginId}.`,
      };
    }
    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (PluginKernel.isPrivateOrLoopbackIp(hostname)) {
      return {
        ok: false as const,
        auditUrl,
        error: `Private or loopback host "${hostname}" is forbidden for official channel ${input.pluginId}.`,
      };
    }
    if (!hostMatchesExactOrPrefixPattern(hostname, input.allowedHostPatterns)) {
      return {
        ok: false as const,
        auditUrl,
        error: `Outbound host "${hostname}" is outside the official allowlist for ${input.pluginId}.`,
      };
    }
    if (
      input.requiredPathPrefix &&
      (!parsed.pathname.startsWith(input.requiredPathPrefix) || parsed.pathname.includes(".."))
    ) {
      return {
        ok: false as const,
        auditUrl,
        error: `Outbound path "${parsed.pathname}" is outside the allowed endpoint prefix.`,
      };
    }

    const egressVerdict = input.kernel.egress.evaluateRequest({
      pluginId: input.pluginId,
      url: auditUrl,
      method: input.method,
    });
    if (!egressVerdict.allowed) {
      return {
        ok: false as const,
        auditUrl,
        error: `Blocked by Egress Guard (${egressVerdict.reason}).`,
      };
    }

    const activeRev = (yield* input.kernel.revisions.active()).rev;
    const hookVerdict = yield* input.kernel.hooks.runEgressBefore({
      host: hostname,
      port: egressVerdict.port,
      protocol: parsed.protocol,
      revision: activeRev,
    });
    if (!hookVerdict.allowed) {
      return {
        ok: false as const,
        auditUrl,
        error: `Blocked by egress.request.before hook (${hookVerdict.reason ?? "denied"}).`,
      };
    }

    return { ok: true as const, auditUrl, url: input.url, host: hostname };
  },
);

/** Executes a redirect-free, timeout-bounded, Egress-Guard-audited official HTTP fetch with secret redaction. */
export const fetchOfficialJson = Effect.fn("BotChannelRouter.fetchOfficialJson")(function* (input: {
  readonly kernel: PluginKernel.PluginKernelService;
  readonly fetchFn: typeof globalThis.fetch;
  readonly pluginId: string;
  readonly url: string;
  readonly method: "GET" | "POST" | "PUT";
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body?: string | undefined;
  readonly allowedHostPatterns: ReadonlyArray<string>;
  readonly requireDefaultPort?: boolean | undefined;
  readonly requiredPathPrefix?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly activeSecrets?: ReadonlyArray<string | undefined> | undefined;
}) {
  const checked = yield* auditOfficialOutboundUrl({
    kernel: input.kernel,
    pluginId: input.pluginId,
    url: input.url,
    method: input.method,
    allowedProtocols: ["https:"],
    allowedHostPatterns: input.allowedHostPatterns,
    requireDefaultPort: input.requireDefaultPort,
    requiredPathPrefix: input.requiredPathPrefix,
    activeSecrets: input.activeSecrets,
  });
  if (!checked.ok) {
    return { ok: false as const, auditUrl: checked.auditUrl, error: checked.error };
  }

  const timeoutMs = input.timeoutMs ?? DEFAULT_OUTBOUND_TIMEOUT_MS;
  const responseResult = yield* Effect.tryPromise({
    try: async (signal) => {
      const combinedSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
      const res = await input.fetchFn(checked.url, {
        method: input.method,
        ...(input.headers ? { headers: input.headers } : {}),
        ...(input.body !== undefined ? { body: input.body } : {}),
        redirect: "error",
        signal: combinedSignal,
      });
      const text = await res.text();
      const parsed = parseJsonSafe(text);
      return {
        status: res.status,
        ok: res.ok,
        json: parsed.ok ? parsed.value : undefined,
        text,
      };
    },
    catch: (err) =>
      sanitizeChannelText(err instanceof Error ? err.message : String(err), input.activeSecrets),
  }).pipe(Effect.result);

  if (responseResult._tag === "Failure") {
    return {
      ok: false as const,
      auditUrl: checked.auditUrl,
      error: responseResult.failure,
    };
  }
  const res = responseResult.success;
  if (!res.ok) {
    return {
      ok: false as const,
      auditUrl: checked.auditUrl,
      status: res.status,
      json: res.json,
      error: sanitizeChannelText(`HTTP ${res.status}`, input.activeSecrets),
    };
  }
  return {
    ok: true as const,
    auditUrl: checked.auditUrl,
    status: res.status,
    json: res.json,
    text: res.text,
  };
});

interface ActivePairingState {
  readonly scope: "private" | "group";
  readonly codeHex: string;
  readonly expiresAtMs: number;
  readonly failedAttempts: number;
}

export interface BotChannelRouterHandle {
  readonly pluginId: string;
  readonly channelLabel: string;
  readonly recordActivity: (
    entry: Omit<BotChannelActivityEntry, "id" | "at" | "channelId">,
    activeSecrets?: ReadonlyArray<string | undefined>,
  ) => Effect.Effect<BotChannelActivityEntry>;
  readonly getRecentActivity: (limit?: number) => ReadonlyArray<BotChannelActivityEntry>;
  readonly startPairing: (
    scope: "private" | "group",
  ) => Effect.Effect<BotChannelPairingInfo, BotChannelError>;
  readonly getActivePairing: () => Effect.Effect<BotChannelPairingSummary | null>;
  readonly clearPairing: () => Effect.Effect<void>;
  readonly routeInbound: (input: {
    readonly msg: BotChannelInboundMessage;
    readonly allowlist: BotChannelAllowlistConfig;
    readonly botsConfig: NormalizedBotsReplyConfig;
    readonly enforceAllowlist: boolean;
    readonly waitForDispatch?: boolean | undefined;
    readonly deliverReply: (text: string) => Effect.Effect<void>;
  }) => Effect.Effect<{
    readonly accepted: boolean;
    readonly reason: string;
    readonly queued?: boolean | undefined;
    readonly commandHandled?: boolean | undefined;
    readonly paired?: boolean | undefined;
    readonly replyText?: string | undefined;
    readonly botId?: string | undefined;
    readonly threadId?: string | undefined;
    readonly dispatch?: BotsThreadDispatchOutcome | undefined;
  }>;
  readonly resolveGateFromInteractiveAction: (input: {
    readonly gateId: string;
    readonly decision: "approved" | "rejected";
    readonly senderId: string;
    readonly chatType: "private" | "group";
    readonly groupId?: string | undefined;
    readonly allowlist: BotChannelAllowlistConfig;
  }) => Effect.Effect<{
    readonly ok: boolean;
    readonly message: string;
  }>;
}

/**
 * Shared channel-agnostic bot router managing fail-closed allowlists, hardened one-time pairing codes,
 * unified bot commands, privileged-approval separation, bounded service-scoped thread dispatch, and activity logs.
 */
export const makeBotChannelRouter = Effect.fn("BotChannelRouter.make")(function* (options: {
  readonly pluginId: string;
  readonly channelLabel: string;
  readonly botsCore: BotsCoreService;
  readonly getThreadBridge: () => BotsThreadBridge | undefined;
  readonly hasControlPlaneApproval: (requestId: string) => Effect.Effect<boolean>;
  readonly bindAllowlist?: BotChannelAllowlistBindFn | undefined;
  readonly emitEvent: (
    kind: string,
    payload: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<void>;
  readonly eventKind?: string | undefined;
}) {
  const serviceScope = yield* Scope.Scope;
  const dispatchSemaphore = yield* Semaphore.make(MAX_CONCURRENT_THREAD_DISPATCHES);
  const pairingSemaphore = yield* Semaphore.make(1);
  const pairingRef = yield* Ref.make<ActivePairingState | null>(null);
  const pairingFailTimestampsRef = yield* Ref.make<ReadonlyArray<number>>([]);
  let activity: Array<BotChannelActivityEntry> = [];
  const emitEventKind = options.eventKind ?? "channel-event";

  const recordActivity: BotChannelRouterHandle["recordActivity"] = Effect.fn(
    "BotChannelRouter.recordActivity",
  )(function* (entry, activeSecrets = []) {
    const nowIso = isoFromMs(yield* Clock.currentTimeMillis);
    const full: BotChannelActivityEntry = {
      id: `ch-${NodeCrypto.randomBytes(4).toString("hex")}`,
      at: nowIso,
      channelId: options.pluginId,
      ...entry,
      summary: sanitizeChannelText(entry.summary, activeSecrets),
    };
    activity = [full, ...activity].slice(0, MAX_ACTIVITY_ENTRIES);
    yield* options.emitEvent(emitEventKind, {
      eventId: full.id,
      pluginId: options.pluginId,
      direction: full.direction,
      activityKind: full.kind,
      ok: full.ok,
    });
    return full;
  });

  const formatPairingInfo = (st: ActivePairingState): BotChannelPairingInfo => {
    const zhPrefix = st.scope === "group" ? "绑定群" : "绑定";
    const tgPrefix = st.scope === "group" ? "/bindgroup" : "/bind";
    return {
      scope: st.scope,
      command: `${zhPrefix} ${st.codeHex}`,
      telegramCommand: `${tgPrefix} ${st.codeHex}`,
      expiresAt: isoFromMs(st.expiresAtMs),
      failedAttempts: st.failedAttempts,
      maxFailedAttempts: PAIRING_MAX_FAILURES,
    };
  };

  const startPairing: BotChannelRouterHandle["startPairing"] = (scope) =>
    pairingSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const next: ActivePairingState = {
          scope,
          codeHex: NodeCrypto.randomBytes(6).toString("hex"),
          expiresAtMs: nowMs + PAIRING_TTL_MS,
          failedAttempts: 0,
        };
        yield* Ref.set(pairingRef, next);
        yield* Ref.set(pairingFailTimestampsRef, []);
        yield* recordActivity({
          direction: "diagnostic",
          kind: "pairing-started",
          summary: `Issued one-time ${scope} pairing code (valid 15m)`,
          ok: true,
        });
        return formatPairingInfo(next);
      }),
    );

  const formatPairingSummary = (st: ActivePairingState): BotChannelPairingSummary => ({
    active: true,
    scope: st.scope,
    expiresAt: isoFromMs(st.expiresAtMs),
    failedAttempts: st.failedAttempts,
    maxFailedAttempts: PAIRING_MAX_FAILURES,
  });

  const getActivePairing: BotChannelRouterHandle["getActivePairing"] = Effect.fn(
    "BotChannelRouter.getActivePairing",
  )(function* () {
    const current = yield* Ref.get(pairingRef);
    if (!current) return null;
    const nowMs = yield* Clock.currentTimeMillis;
    if (nowMs >= current.expiresAtMs) {
      yield* Ref.set(pairingRef, null);
      return null;
    }
    return formatPairingSummary(current);
  });

  const clearPairing: BotChannelRouterHandle["clearPairing"] = () =>
    pairingSemaphore.withPermits(1)(Ref.set(pairingRef, null));

  const tryConsumePairing = (msg: BotChannelInboundMessage) =>
    pairingSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const trimmed = msg.text.trim();
        if (!PAIRING_INTERCEPT_RE.test(trimmed)) {
          return { intercepted: false as const };
        }

        const nowMs = yield* Clock.currentTimeMillis;
        const current = yield* Ref.get(pairingRef);
        if (!current || nowMs >= current.expiresAtMs) {
          if (current && nowMs >= current.expiresAtMs) {
            yield* Ref.set(pairingRef, null);
          }
          yield* recordActivity({
            direction: "inbound",
            kind: "pairing-ignored",
            summary: "Ignored pairing message (no active or expired pairing session)",
            ok: false,
            chatType: msg.chatType,
            senderId: msg.senderId,
            groupId: msg.groupId,
          });
          return { intercepted: true as const, paired: false as const, reason: "pairing-inactive" };
        }

        const recentFails = (yield* Ref.get(pairingFailTimestampsRef)).filter(
          (ts) => nowMs - ts < 60_000,
        );
        if (recentFails.length >= PAIRING_RATE_LIMIT_PER_MIN) {
          yield* Ref.set(pairingFailTimestampsRef, recentFails);
          yield* recordActivity({
            direction: "inbound",
            kind: "pairing-rate-limited",
            summary: "Pairing attempt rate-limited",
            ok: false,
            chatType: msg.chatType,
            senderId: msg.senderId,
            groupId: msg.groupId,
          });
          return {
            intercepted: true as const,
            paired: false as const,
            reason: "pairing-rate-limited",
          };
        }

        const match = PAIRING_EXACT_RE.exec(trimmed);
        const prefixLower = match?.[1]?.toLowerCase() ?? "";
        const isGroupCmd = prefixLower === "绑定群" || prefixLower.startsWith("/bindgroup");
        const candidateHex = match?.[2]?.toLowerCase() ?? "";
        const scopeMatches =
          current.scope === "group"
            ? msg.chatType === "group" && Boolean(msg.groupId) && msg.mentionedBot && isGroupCmd
            : msg.chatType === "private" && !isGroupCmd;
        const codeMatches =
          candidateHex.length === 12 && timingSafeEqualStrings(candidateHex, current.codeHex);

        if (!scopeMatches || !codeMatches) {
          const nextFailures = current.failedAttempts + 1;
          yield* Ref.set(pairingFailTimestampsRef, [...recentFails, nowMs]);
          if (nextFailures >= PAIRING_MAX_FAILURES) {
            yield* Ref.set(pairingRef, null);
            yield* recordActivity({
              direction: "inbound",
              kind: "pairing-invalidated",
              summary: "Pairing code auto-invalidated after 5 failed attempts",
              ok: false,
              chatType: msg.chatType,
              senderId: msg.senderId,
              groupId: msg.groupId,
            });
          } else {
            yield* Ref.set(pairingRef, { ...current, failedAttempts: nextFailures });
            yield* recordActivity({
              direction: "inbound",
              kind: "pairing-rejected",
              summary: `Rejected invalid pairing code attempt (${nextFailures}/${PAIRING_MAX_FAILURES})`,
              ok: false,
              chatType: msg.chatType,
              senderId: msg.senderId,
              groupId: msg.groupId,
            });
          }
          return { intercepted: true as const, paired: false as const, reason: "pairing-mismatch" };
        }

        if (!options.bindAllowlist) {
          yield* Ref.set(pairingRef, null);
          return {
            intercepted: true as const,
            paired: false as const,
            reason: "pairing-unsupported",
          };
        }

        const bindResult = yield* options
          .bindAllowlist({
            pluginId: options.pluginId,
            addUserId: msg.senderId,
            ...(current.scope === "group" && msg.groupId ? { addGroupId: msg.groupId } : {}),
          })
          .pipe(Effect.result);

        if (bindResult._tag === "Failure") {
          yield* recordActivity({
            direction: "inbound",
            kind: "pairing-persist-failed",
            summary: `Pairing persistence failed: ${bindResult.failure.message}`,
            ok: false,
            chatType: msg.chatType,
            senderId: msg.senderId,
            groupId: msg.groupId,
          });
          return {
            intercepted: true as const,
            paired: false as const,
            reason: "pairing-persist-failed",
          };
        }

        yield* Ref.set(pairingRef, null);
        yield* recordActivity({
          direction: "inbound",
          kind: "pairing-succeeded",
          summary:
            current.scope === "group"
              ? `Paired group ${msg.groupId} and sender ${msg.senderId}`
              : `Paired private sender ${msg.senderId}`,
          ok: true,
          chatType: msg.chatType,
          senderId: msg.senderId,
          groupId: msg.groupId,
        });
        const confirmReply =
          current.scope === "group"
            ? `CoByte (${options.channelLabel}) group & admin bound. Mention the bot with /status or your task to begin.`
            : `CoByte (${options.channelLabel}) private admin bound. Send /status or your task to begin.`;
        return {
          intercepted: true as const,
          paired: true as const,
          reason: "pairing-succeeded",
          replyText: confirmReply,
        };
      }),
    );

  const checkAllowlist = (
    msg: Pick<BotChannelInboundMessage, "chatType" | "senderId" | "groupId" | "mentionedBot">,
    allowlist: BotChannelAllowlistConfig,
  ): { readonly allowed: true } | { readonly allowed: false; readonly reason: string } => {
    if (allowlist.allowedUserIds.length === 0) {
      return { allowed: false, reason: "allowlist-empty" };
    }
    if (!allowlist.allowedUserIds.includes(msg.senderId)) {
      return { allowed: false, reason: "user-not-allowed" };
    }
    if (msg.chatType === "group") {
      if (!msg.groupId || !allowlist.allowedGroupIds.includes(msg.groupId)) {
        return { allowed: false, reason: "group-not-allowed" };
      }
      if (allowlist.requireAtInGroup && !msg.mentionedBot) {
        return { allowed: false, reason: "group-at-required" };
      }
    }
    return { allowed: true };
  };

  const handleBotCommand = Effect.fn("BotChannelRouter.handleBotCommand")(function* (
    msg: BotChannelInboundMessage,
  ) {
    const trimmed = msg.text.trim();
    const compact = trimmed.replace(/[\s\u3000]+/g, "");
    const bot = options.botsCore.getDefaultOrActiveBot(msg.botId);

    if (/^\/?(?:help|menu|菜单)$/i.test(compact)) {
      const lines = [
        `CoByte (${options.channelLabel}) Commands:`,
        "- /status (状态): show active bot, bound thread, and pending Decision Gates",
        "- /gates: list pending Bot Decision Gates",
        "- /approve <gateId> [note] | /reject <gateId> [note]: resolve a Bot Decision Gate",
        "- /memory <note>: append a durable entry to MEMORY.md",
        "- Any other text: dispatch to the bound CoByte thread",
      ];
      return { handled: true as const, replyText: lines.join("\n"), botId: bot?.id };
    }

    if (/^\/status(?:\s|$)/i.test(trimmed) || /^\/?状态$/i.test(compact)) {
      const summary = options.botsCore.getSummary();
      const lines = [
        `CoByte Bots: ${summary.activeBotCount}/${summary.botCount} active`,
        `Channel: ${options.channelLabel} (${options.pluginId})`,
        `Active bot: ${bot ? `${bot.name} (${bot.id})` : "none"}`,
        `Bound thread: ${bot?.boundThreadId ?? "unbound"}`,
        `Pending Decision Gates: ${summary.pendingDecisionGates}`,
      ];
      return { handled: true as const, replyText: lines.join("\n"), botId: bot?.id };
    }

    if (/^\/(?:gates|pending)(?:\s|$)/i.test(trimmed)) {
      const pending = options.botsCore.listGates("pending");
      if (pending.length === 0) {
        return {
          handled: true as const,
          replyText: "No pending Bot Decision Gates.",
          botId: bot?.id,
        };
      }
      const lines = pending.slice(0, 10).map((g) => `- ${g.gateId}: ${g.title} (bot=${g.botId})`);
      return {
        handled: true as const,
        replyText: `Pending Bot Decision Gates (${pending.length}):\n${lines.join("\n")}\nReply /approve <gateId> or /reject <gateId>.`,
        botId: bot?.id,
      };
    }

    const decisionMatch = /^\/(approve|reject|deny)\s+(\S+)(?:\s+(.+))?$/i.exec(trimmed);
    if (decisionMatch) {
      const action = decisionMatch[1]!.toLowerCase() === "approve" ? "approved" : "rejected";
      const gateId = decisionMatch[2]!.trim();
      const note = decisionMatch[3]?.trim();

      const existingGate = options.botsCore.listGates().find((g) => g.gateId === gateId);
      if (!existingGate) {
        const isPrivilegedApproval = yield* options.hasControlPlaneApproval(gateId);
        if (isPrivilegedApproval || /^apr[-_]/i.test(gateId) || /^req[-_]/i.test(gateId)) {
          return {
            handled: true as const,
            replyText:
              "Privileged host Control Plane approvals cannot be resolved via IM channels. Please review and approve directly in CoByte Control Center.",
            botId: bot?.id,
          };
        }
        return {
          handled: true as const,
          replyText: `Bot Decision Gate "${gateId}" was not found.`,
          botId: bot?.id,
        };
      }

      const resolved = yield* options.botsCore
        .resolveGate({
          gateId,
          decision: action,
          resolvedBy: `${options.pluginId}:${msg.senderId}`,
          resolvedVia: options.pluginId,
          note,
        })
        .pipe(Effect.result);

      if (resolved._tag === "Failure") {
        return {
          handled: true as const,
          replyText: `Failed to resolve gate "${gateId}": ${resolved.failure.message}`,
          botId: existingGate.botId,
        };
      }

      return {
        handled: true as const,
        replyText: `Bot Decision Gate "${gateId}" marked as ${resolved.success.status}.`,
        botId: resolved.success.botId,
      };
    }

    const memoryMatch = /^\/memory\s+(.+)$/i.exec(trimmed);
    if (memoryMatch?.[1]) {
      if (!bot) {
        return { handled: true as const, replyText: "No active bot available." };
      }
      const res = yield* options.botsCore
        .appendMemory({
          botId: bot.id,
          entry: memoryMatch[1].trim(),
          source: `${options.pluginId}:${msg.senderId}`,
        })
        .pipe(Effect.result);
      if (res._tag === "Failure") {
        return {
          handled: true as const,
          replyText: `Failed to append MEMORY.md: ${res.failure.message}`,
          botId: bot.id,
        };
      }
      return {
        handled: true as const,
        replyText: `Appended to ${bot.id}/MEMORY.md (total lines: ${res.success.memoryLineCount}).`,
        botId: bot.id,
      };
    }

    return { handled: false as const, botId: bot?.id };
  });

  const runThreadDispatchTask = Effect.fn("BotChannelRouter.runThreadDispatchTask")(
    function* (input: {
      readonly botId: string;
      readonly projectId: string;
      readonly threadId: string;
      readonly msg: BotChannelInboundMessage;
      readonly botsConfig: NormalizedBotsReplyConfig;
      readonly deliverReply?: ((text: string) => Effect.Effect<void>) | undefined;
    }) {
      const bridge = options.getThreadBridge();
      if (!bridge) {
        return undefined;
      }
      return yield* dispatchSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const prompt = `[${options.channelLabel} ${input.msg.chatType} user=${input.msg.senderId}${input.msg.groupId ? ` group=${input.msg.groupId}` : ""}] ${input.msg.text}`;
          const result = yield* bridge
            .sendAndWait({
              projectId: input.projectId,
              threadId: input.threadId,
              text: prompt,
              timeoutMs: input.botsConfig.turnWaitTimeoutSec * 1_000,
            })
            .pipe(Effect.result);

          if (result._tag === "Failure") {
            const errReply = `CoByte thread dispatch failed: ${result.failure.message}`;
            yield* recordActivity({
              direction: "inbound",
              kind: "thread-dispatch-error",
              summary: errReply,
              ok: false,
              chatType: input.msg.chatType,
              senderId: input.msg.senderId,
              groupId: input.msg.groupId,
              botId: input.botId,
              threadId: input.threadId,
            });
            if (input.deliverReply && input.botsConfig.autoReplyEnabled) {
              yield* input.deliverReply(errReply).pipe(Effect.ignore);
            }
            return undefined;
          }

          const outcome = result.success;
          const replyText = outcome.replyText?.trim()
            ? outcome.replyText.trim()
            : outcome.timedOut
              ? `Task is still running on CoByte thread ${input.threadId} (run ${outcome.runId}).`
              : `CoByte thread ${input.threadId} finished with status "${outcome.status}".`;

          const memoryNote = `${options.channelLabel} ${input.msg.chatType} (${input.msg.senderId}): "${input.msg.text.slice(0, 120)}" -> ${replyText.slice(0, 180)}`;
          yield* options.botsCore
            .appendMemory({
              botId: input.botId,
              entry: memoryNote,
              source: options.pluginId,
            })
            .pipe(Effect.ignore);

          yield* recordActivity({
            direction: "inbound",
            kind: "thread-dispatch-complete",
            summary: `Run ${outcome.runId} (${outcome.status}) replied to ${options.channelLabel} ${input.msg.chatType}`,
            ok: !outcome.timedOut && outcome.status === "completed",
            chatType: input.msg.chatType,
            senderId: input.msg.senderId,
            groupId: input.msg.groupId,
            botId: input.botId,
            threadId: input.threadId,
          });

          if (input.deliverReply && input.botsConfig.autoReplyEnabled) {
            yield* input
              .deliverReply(truncateReply(replyText, input.botsConfig.replyMaxChars))
              .pipe(Effect.ignore);
          }

          return outcome;
        }),
      );
    },
  );

  const routeInbound: BotChannelRouterHandle["routeInbound"] = Effect.fn(
    "BotChannelRouter.routeInbound",
  )(function* (input) {
    const cleanText = input.msg.text.trim();
    const normalizedMsg: BotChannelInboundMessage = { ...input.msg, text: cleanText };

    // 1. Intercept pairing commands BEFORE allowlist or agent dispatch (live traffic & simulator).
    const pairingOutcome = yield* tryConsumePairing(normalizedMsg);
    if (pairingOutcome.intercepted) {
      if (pairingOutcome.paired && pairingOutcome.replyText && input.botsConfig.autoReplyEnabled) {
        yield* Effect.forkIn(
          input.deliverReply(pairingOutcome.replyText).pipe(Effect.ignore),
          serviceScope,
        );
      }
      return {
        accepted: pairingOutcome.paired,
        paired: pairingOutcome.paired,
        reason: pairingOutcome.reason,
        ...(pairingOutcome.replyText ? { replyText: pairingOutcome.replyText } : {}),
      };
    }

    if (input.enforceAllowlist) {
      // 2. Fail-Closed allowlist check.
      const allowOutcome = checkAllowlist(normalizedMsg, input.allowlist);
      if (!allowOutcome.allowed) {
        if (allowOutcome.reason !== "group-at-required") {
          yield* recordActivity({
            direction: "inbound",
            kind: "allowlist-blocked",
            summary: `Blocked ${normalizedMsg.chatType} message (${allowOutcome.reason})`,
            ok: false,
            chatType: normalizedMsg.chatType,
            senderId: normalizedMsg.senderId,
            groupId: normalizedMsg.groupId,
          });
        }
        return { accepted: false, reason: allowOutcome.reason };
      }
    }

    if (!cleanText) {
      return { accepted: false, reason: "empty-message" };
    }

    // 3. Built-in Bot commands execute immediately.
    const cmdOutcome = yield* handleBotCommand(normalizedMsg);
    if (cmdOutcome.handled) {
      yield* recordActivity({
        direction: input.enforceAllowlist ? "inbound" : "diagnostic",
        kind: input.enforceAllowlist ? "bot-command" : "simulate-command",
        summary: `${cleanText.slice(0, 60)} -> handled`,
        ok: true,
        chatType: normalizedMsg.chatType,
        senderId: normalizedMsg.senderId,
        groupId: normalizedMsg.groupId,
        botId: cmdOutcome.botId,
      });
      if (input.enforceAllowlist && input.botsConfig.autoReplyEnabled && cmdOutcome.replyText) {
        yield* Effect.forkIn(
          input
            .deliverReply(truncateReply(cmdOutcome.replyText, input.botsConfig.replyMaxChars))
            .pipe(Effect.ignore),
          serviceScope,
        );
      }
      return {
        accepted: true,
        commandHandled: true,
        reason: "command-handled",
        replyText: cmdOutcome.replyText,
        botId: cmdOutcome.botId,
      };
    }

    // 4. Regular prompt -> bound CoByte thread.
    const activeBot = options.botsCore.getDefaultOrActiveBot(normalizedMsg.botId);
    if (!activeBot || !activeBot.enabled) {
      const reply = "No enabled CoByte bot is available.";
      if (input.enforceAllowlist && input.botsConfig.autoReplyEnabled) {
        yield* Effect.forkIn(input.deliverReply(reply).pipe(Effect.ignore), serviceScope);
      }
      return { accepted: false, reason: "no-active-bot", replyText: reply };
    }

    if (!activeBot.boundThreadId || !activeBot.boundProjectId) {
      const reply = `Bot "${activeBot.name}" is not bound to a CoByte thread yet. Open CoByte Control Center -> Bots & Channels to bind a thread.`;
      yield* recordActivity({
        direction: input.enforceAllowlist ? "inbound" : "diagnostic",
        kind: "bot-unbound",
        summary: `Received message for unbound bot "${activeBot.id}"`,
        ok: false,
        chatType: normalizedMsg.chatType,
        senderId: normalizedMsg.senderId,
        groupId: normalizedMsg.groupId,
        botId: activeBot.id,
      });
      if (input.enforceAllowlist && input.botsConfig.autoReplyEnabled) {
        yield* Effect.forkIn(input.deliverReply(reply).pipe(Effect.ignore), serviceScope);
      }
      return {
        accepted: false,
        reason: "bot-thread-unbound",
        replyText: reply,
        botId: activeBot.id,
      };
    }

    if (!options.getThreadBridge()) {
      return {
        accepted: false,
        reason: "thread-bridge-unavailable",
        replyText: "CoByte thread orchestration bridge is currently unavailable.",
        botId: activeBot.id,
        threadId: activeBot.boundThreadId,
      };
    }

    if (input.waitForDispatch) {
      const dispatch = yield* runThreadDispatchTask({
        botId: activeBot.id,
        projectId: activeBot.boundProjectId,
        threadId: activeBot.boundThreadId,
        msg: normalizedMsg,
        botsConfig: input.botsConfig,
        deliverReply: input.enforceAllowlist ? input.deliverReply : undefined,
      });
      return {
        accepted: true,
        reason: "dispatched-and-completed",
        botId: activeBot.id,
        threadId: activeBot.boundThreadId,
        replyText: dispatch?.replyText ?? undefined,
        dispatch,
      };
    }

    yield* recordActivity({
      direction: input.enforceAllowlist ? "inbound" : "diagnostic",
      kind: "thread-dispatch-queued",
      summary: `Queued ${options.channelLabel} ${normalizedMsg.chatType} task for bot "${activeBot.id}"`,
      ok: true,
      chatType: normalizedMsg.chatType,
      senderId: normalizedMsg.senderId,
      groupId: normalizedMsg.groupId,
      botId: activeBot.id,
      threadId: activeBot.boundThreadId,
    });

    yield* Effect.forkIn(
      runThreadDispatchTask({
        botId: activeBot.id,
        projectId: activeBot.boundProjectId,
        threadId: activeBot.boundThreadId,
        msg: normalizedMsg,
        botsConfig: input.botsConfig,
        deliverReply: input.enforceAllowlist ? input.deliverReply : undefined,
      }).pipe(Effect.ignore),
      serviceScope,
    );

    return {
      accepted: true,
      queued: true,
      reason: "queued",
      botId: activeBot.id,
      threadId: activeBot.boundThreadId,
    };
  });

  const resolveGateFromInteractiveAction: BotChannelRouterHandle["resolveGateFromInteractiveAction"] =
    Effect.fn("BotChannelRouter.resolveGateFromInteractiveAction")(function* (input) {
      const allowOutcome = checkAllowlist(
        {
          chatType: input.chatType,
          senderId: input.senderId,
          groupId: input.groupId,
          mentionedBot: true,
        },
        input.allowlist,
      );
      if (!allowOutcome.allowed) {
        yield* recordActivity({
          direction: "inbound",
          kind: "gate-callback-denied",
          summary: `Blocked unauthorized gate button click (${allowOutcome.reason})`,
          ok: false,
          chatType: input.chatType,
          senderId: input.senderId,
          groupId: input.groupId,
        });
        return { ok: false, message: "Unauthorized sender." };
      }

      const existingGate = options.botsCore.listGates().find((g) => g.gateId === input.gateId);
      if (!existingGate) {
        const isPriv = yield* options.hasControlPlaneApproval(input.gateId);
        if (isPriv || /^apr[-_]/i.test(input.gateId) || /^req[-_]/i.test(input.gateId)) {
          return {
            ok: false,
            message: "Privileged host approvals must be resolved in CoByte Control Center.",
          };
        }
        return { ok: false, message: `Decision Gate "${input.gateId}" not found.` };
      }

      const resolved = yield* options.botsCore
        .resolveGate({
          gateId: input.gateId,
          decision: input.decision,
          resolvedBy: `${options.pluginId}:${input.senderId}`,
          resolvedVia: options.pluginId,
        })
        .pipe(Effect.result);

      if (resolved._tag === "Failure") {
        return { ok: false, message: resolved.failure.message };
      }
      yield* recordActivity({
        direction: "inbound",
        kind: "gate-callback-resolved",
        summary: `Resolved gate ${input.gateId} as ${resolved.success.status}`,
        ok: true,
        chatType: input.chatType,
        senderId: input.senderId,
        groupId: input.groupId,
        botId: resolved.success.botId,
      });
      return {
        ok: true,
        message: `Gate ${input.gateId} marked as ${resolved.success.status}.`,
      };
    });

  return {
    pluginId: options.pluginId,
    channelLabel: options.channelLabel,
    recordActivity,
    getRecentActivity: (limit = 30) => activity.slice(0, limit),
    startPairing,
    getActivePairing,
    clearPairing,
    routeInbound,
    resolveGateFromInteractiveAction,
  } satisfies BotChannelRouterHandle;
});
