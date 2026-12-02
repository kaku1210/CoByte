// @effect-diagnostics nodeBuiltinImport:off -- Night Guard computes deterministic SHA-256 idempotency digests via node:crypto.
import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { PluginConfigServiceHandle } from "@cobyte/plugin-kernel/configService";
import { isValidRpcNamespace } from "@cobyte/plugin-sdk/bridge";
import type { JsonNode } from "@cobyte/plugin-ui-renderer/protocol";

import {
  DEFAULT_NIGHT_GUARD_CONFIG,
  NIGHT_GUARD_PLUGIN_ID,
  validateNightGuardConfig,
  type NightGuardConfig,
} from "./config.ts";
import {
  buildDockPanelUiCommand,
  buildMorningDigestCard,
  buildNightGuardPanelTree,
  formatDigestPlainText,
  validateDeclarativeJsonNode,
} from "./digestCard.ts";
import {
  evaluateQuietWindow,
  resolveMostRecentClosedWindowId,
  type ManualQuietOverride,
} from "./quietWindow.ts";
import {
  createInMemoryNightGuardStore,
  type NightGuardStateStore,
  type NightGuardStorageError,
} from "./storage.ts";
import {
  EMPTY_NIGHT_GUARD_STATE,
  type ChannelDeliveryOutcome,
  type DigestEmitResult,
  type EmittedWindowRecord,
  type MorningDigest,
  type MorningDigestApprovalItem,
  type MorningDigestArtifactItem,
  type MorningDigestFailureItem,
  type MorningDigestProjectSummary,
  type NightGuardDeliveryBridge,
  type NightGuardEvent,
  type NightGuardPersistedState,
  type NightGuardStatusSnapshot,
  type NotificationDecision,
  type QueuedNightGuardEvent,
} from "./types.ts";

export const NIGHT_GUARD_RPC_METHODS = [
  "status",
  "getPanel",
  "ingestEvent",
  "digestNow",
  "acknowledgeDigest",
  "getDigestHistory",
  "toggleQuietNow",
  "reloadConfig",
  "resolveApproval",
] as const;

export type NightGuardRpcMethod = (typeof NIGHT_GUARD_RPC_METHODS)[number];

export interface NightGuardConfigReloadResult {
  readonly ok: boolean;
  readonly config: NightGuardConfig;
  readonly enabled: boolean;
  readonly keptPrevious: boolean;
  readonly error?: string | undefined;
}

export interface NightGuardRuntimeOptions {
  readonly enabled?: boolean | undefined;
  readonly config?: unknown;
  readonly store?: NightGuardStateStore | undefined;
  readonly deliveryBridge?: NightGuardDeliveryBridge | undefined;
  readonly nowMs?: (() => number) | undefined;
}

export interface NightGuardRuntime {
  readonly hydrate: () => Effect.Effect<void>;
  readonly isEnabled: () => boolean;
  readonly isDisposed: () => boolean;
  readonly getConfig: () => NightGuardConfig;
  readonly setEnabled: (
    enabled: boolean,
    options?: { readonly purgeData?: boolean | undefined },
  ) => Effect.Effect<void, NightGuardStorageError>;
  readonly reloadConfig: (rawConfig: unknown) => NightGuardConfigReloadResult;
  readonly reloadFromPluginsYaml: (
    configService: PluginConfigServiceHandle,
  ) => Effect.Effect<NightGuardConfigReloadResult, NightGuardStorageError>;
  readonly setManualQuietOverride: (
    override: ManualQuietOverride | undefined,
  ) => Effect.Effect<void, NightGuardStorageError>;
  readonly ingestEvent: (
    event: NightGuardEvent,
  ) => Effect.Effect<NotificationDecision, NightGuardStorageError>;
  readonly resolveApproval: (eventId: string) => Effect.Effect<boolean, NightGuardStorageError>;
  readonly digestNow: (input?: {
    readonly windowId?: string | undefined;
    readonly force?: boolean | undefined;
    readonly deliver?: boolean | undefined;
    readonly nowMs?: number | undefined;
    readonly trigger?: "quiet-end" | "manual" | undefined;
  }) => Effect.Effect<DigestEmitResult, NightGuardStorageError>;
  readonly checkAndEmitDueDigest: (
    nowMs?: number,
  ) => Effect.Effect<DigestEmitResult, NightGuardStorageError>;
  readonly acknowledgeDigest: (digestId: string) => Effect.Effect<boolean, NightGuardStorageError>;
  readonly getStatus: (nowMs?: number) => Effect.Effect<NightGuardStatusSnapshot>;
  readonly getPanel: (nowMs?: number) => Effect.Effect<JsonNode>;
  readonly getDigestHistory: (limit?: number) => ReadonlyArray<MorningDigest>;
  readonly listQueuedEvents: (windowId?: string) => ReadonlyArray<QueuedNightGuardEvent>;
  readonly invokeRpc: (
    method: string,
    payload?: Readonly<Record<string, unknown>>,
    options?: { readonly nowMs?: number | undefined },
  ) => Effect.Effect<
    | { readonly ok: true; readonly data: unknown }
    | { readonly ok: false; readonly code: string; readonly message: string }
  >;
  readonly dispose: (options?: { readonly purgeData?: boolean | undefined }) => Effect.Effect<void>;
}

function isoFromMs(ms: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

function sha256Hex(value: string): string {
  return NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function computeWindowFingerprint(
  windowId: string,
  events: ReadonlyArray<QueuedNightGuardEvent>,
): string {
  const parts = events
    .map((e) => `${e.eventId}:${e.disposition}:${e.approvalResolved ? "1" : "0"}`)
    .sort();
  return sha256Hex(`${windowId}|${parts.join(",")}`);
}

function isFailureEvent(event: NightGuardEvent): boolean {
  return event.kind === "error" || event.severity === "error" || event.severity === "critical";
}

function isCompletionEvent(event: NightGuardEvent): boolean {
  return (
    (event.kind === "task-completed" || event.kind === "scheduled-run") && !isFailureEvent(event)
  );
}

function matchBreakthroughReason(
  config: NightGuardConfig,
  event: NightGuardEvent,
): string | undefined {
  const rules = config.breakthrough;

  if (rules.allowCriticalErrors) {
    if (event.severity === "critical") {
      return "critical-error";
    }
    if (rules.breakthroughErrorLevel === "error" && event.severity === "error") {
      return "error-severity";
    }
  }

  if (
    rules.allowHighRiskApprovals &&
    event.kind === "approval-required" &&
    event.riskLevel === "high"
  ) {
    return "high-risk-approval";
  }

  if (rules.keywordWhitelist.length > 0) {
    const haystack = [event.title, event.summary, ...(event.tags ?? [])].join("\n").toLowerCase();
    for (const kw of rules.keywordWhitelist) {
      if (haystack.includes(kw.toLowerCase())) {
        return `keyword-whitelist:${kw}`;
      }
    }
  }

  if (rules.projectWhitelist.length > 0) {
    for (const allowed of rules.projectWhitelist) {
      if (
        (event.projectId && event.projectId === allowed) ||
        (event.projectName && event.projectName === allowed)
      ) {
        return `project-whitelist:${allowed}`;
      }
    }
  }

  return undefined;
}

function trimQueuedEvents(
  events: ReadonlyArray<QueuedNightGuardEvent>,
  maxQueuedEvents: number,
): ReadonlyArray<QueuedNightGuardEvent> {
  if (events.length <= maxQueuedEvents) return events;
  const mutable = [...events];
  while (mutable.length > maxQueuedEvents) {
    // Evict oldest routine progress event first before dropping completions, failures, or approvals.
    const progressIdx = mutable.findIndex(
      (item) => item.kind === "task-progress" && item.disposition === "folded",
    );
    if (progressIdx >= 0) {
      mutable.splice(progressIdx, 1);
      continue;
    }
    const nonCriticalIdx = mutable.findIndex(
      (item) => !isFailureEvent(item) && item.kind !== "approval-required",
    );
    if (nonCriticalIdx >= 0) {
      mutable.splice(nonCriticalIdx, 1);
      continue;
    }
    mutable.shift();
  }
  return mutable;
}

function aggregateMorningDigest(input: {
  readonly windowId: string;
  readonly idempotencyKey: string;
  readonly revision: number;
  readonly trigger: "quiet-end" | "manual";
  readonly generatedAtMs: number;
  readonly config: NightGuardConfig;
  readonly events: ReadonlyArray<QueuedNightGuardEvent>;
}): MorningDigest {
  const ordered = [...input.events].sort((a, b) => a.timestampMs - b.timestampMs);
  const projectMap = new Map<
    string,
    {
      projectId: string;
      projectName: string;
      completedCount: number;
      failedCount: number;
      pendingApprovalCount: number;
      scheduledRunCount: number;
      artifactCount: number;
      latestSummary: string;
    }
  >();

  let completedCount = 0;
  let failedCount = 0;
  let pendingApprovalCount = 0;
  let scheduledRunCount = 0;
  let foldedCount = 0;
  let breakthroughCount = 0;

  const failures: Array<MorningDigestFailureItem> = [];
  const pendingApprovals: Array<MorningDigestApprovalItem> = [];
  const artifactHighlights: Array<MorningDigestArtifactItem> = [];
  const seenArtifacts = new Set<string>();

  for (const event of ordered) {
    const projectId = event.projectId ?? "general";
    const projectName = event.projectName ?? event.projectId ?? "General";
    let proj = projectMap.get(projectId);
    if (!proj) {
      proj = {
        projectId,
        projectName,
        completedCount: 0,
        failedCount: 0,
        pendingApprovalCount: 0,
        scheduledRunCount: 0,
        artifactCount: 0,
        latestSummary: event.title,
      };
      projectMap.set(projectId, proj);
    }

    if (event.disposition === "folded") foldedCount += 1;
    else breakthroughCount += 1;

    if (event.kind === "scheduled-run" || event.scheduledTaskId !== undefined) {
      scheduledRunCount += 1;
      proj.scheduledRunCount += 1;
    }

    if (isCompletionEvent(event)) {
      completedCount += 1;
      proj.completedCount += 1;
    }

    if (isFailureEvent(event)) {
      failedCount += 1;
      proj.failedCount += 1;
      if (failures.length < input.config.digest.maxItemsPerSection) {
        failures.push({
          eventId: event.eventId,
          projectName,
          title: event.title,
          summary: event.summary,
          severity: event.severity,
          ...(event.threadId !== undefined ? { threadId: event.threadId } : {}),
          timestampMs: event.timestampMs,
          brokeThrough: event.disposition === "breakthrough",
        });
      }
    }

    if (event.kind === "approval-required" && !event.approvalResolved) {
      pendingApprovalCount += 1;
      proj.pendingApprovalCount += 1;
      if (pendingApprovals.length < input.config.digest.maxItemsPerSection) {
        pendingApprovals.push({
          eventId: event.eventId,
          ...(event.requestId !== undefined ? { requestId: event.requestId } : {}),
          projectName,
          title: event.title,
          riskLevel: event.riskLevel ?? "normal",
          ...(event.threadId !== undefined ? { threadId: event.threadId } : {}),
          timestampMs: event.timestampMs,
        });
      }
    }

    if (event.artifacts && event.artifacts.length > 0) {
      proj.artifactCount += event.artifacts.length;
      for (const art of event.artifacts) {
        const dedupeKey = `${projectName}|${art.name}|${art.path ?? ""}`;
        if (seenArtifacts.has(dedupeKey)) continue;
        seenArtifacts.add(dedupeKey);
        if (artifactHighlights.length < input.config.digest.maxArtifactHighlights) {
          artifactHighlights.push({
            name: art.name,
            projectName,
            ...(art.path !== undefined ? { path: art.path } : {}),
            ...(art.kind !== undefined ? { kind: art.kind } : {}),
            ...(art.summary !== undefined ? { summary: art.summary } : {}),
          });
        }
      }
    }

    proj.latestSummary = event.title;
  }

  const projects: ReadonlyArray<MorningDigestProjectSummary> = [...projectMap.values()]
    .sort((a, b) => a.projectName.localeCompare(b.projectName))
    .slice(0, input.config.digest.maxItemsPerSection);

  const digestId = `digest-${sha256Hex(`${input.windowId}:${input.idempotencyKey}:${input.revision}`).slice(0, 12)}`;

  const baseDigest: Omit<MorningDigest, "card" | "plainText"> = {
    digestId,
    windowId: input.windowId,
    idempotencyKey: input.idempotencyKey,
    revision: input.revision,
    trigger: input.trigger,
    generatedAtMs: input.generatedAtMs,
    generatedAtIso: isoFromMs(input.generatedAtMs),
    timezone: input.config.quietHours.timezone,
    totalEvents: ordered.length,
    completedCount,
    failedCount,
    pendingApprovalCount,
    scheduledRunCount,
    foldedCount,
    breakthroughCount,
    projects,
    failures,
    pendingApprovals,
    artifactHighlights,
    acknowledged: false,
  };

  const placeholder: MorningDigest = {
    ...baseDigest,
    card: { t: "Card", p: {} },
    plainText: "",
  };
  const card = buildMorningDigestCard(placeholder);
  const cardErr = validateDeclarativeJsonNode(card);
  if (cardErr) {
    throw new Error(`Generated invalid Morning Digest card: ${cardErr}`);
  }
  const plainText = formatDigestPlainText(placeholder);

  return {
    ...baseDigest,
    card,
    plainText,
  };
}

/**
 * Creates a self-contained Night Guard runtime managing quiet-hours gating, urgent breakthroughs,
 * idempotent Morning Digest cards, host channel routing, plugins.yml hot-reload, and disable cleanup.
 */
export function createNightGuardRuntime(options: NightGuardRuntimeOptions = {}): NightGuardRuntime {
  const store = options.store ?? createInMemoryNightGuardStore();
  const initialValidation = validateNightGuardConfig(options.config, DEFAULT_NIGHT_GUARD_CONFIG);
  let config: NightGuardConfig = initialValidation.ok
    ? initialValidation.config
    : DEFAULT_NIGHT_GUARD_CONFIG;
  let lastConfigDiagnostic: string | undefined = initialValidation.ok
    ? undefined
    : initialValidation.message;
  let enabled = options.enabled ?? false;
  let disposed = false;
  let state: NightGuardPersistedState = structuredClone(EMPTY_NIGHT_GUARD_STATE);

  const resolveNowMs = Effect.fn("nightGuard.resolveNowMs")(function* (explicitNowMs?: number) {
    if (explicitNowMs !== undefined) return explicitNowMs;
    if (options.nowMs) return options.nowMs();
    return yield* Clock.currentTimeMillis;
  });

  const persistState = Effect.fn("nightGuard.persistState")(function* () {
    if (disposed) return;
    yield* store.save(state);
  });

  const dispatchToChannels = Effect.fn("nightGuard.dispatchToChannels")(function* (input: {
    readonly channels: ReadonlyArray<string>;
    readonly title: string;
    readonly body: string;
    readonly kind: "urgent-alert" | "morning-digest";
    readonly threadId?: string | undefined;
    readonly requestId?: string | undefined;
    readonly eventId?: string | undefined;
    readonly digestId?: string | undefined;
  }) {
    const bridge = options.deliveryBridge;
    const outcomes: Array<ChannelDeliveryOutcome> = [];

    if (!bridge) {
      for (const ch of input.channels) {
        outcomes.push({ channel: ch, delivered: false, skippedReason: "no-delivery-bridge" });
      }
      return outcomes;
    }

    for (const channel of input.channels) {
      const channelEnabled = yield* Effect.tryPromise({
        try: () => Promise.resolve(bridge.isChannelEnabled(channel)),
        catch: () => false,
      }).pipe(Effect.orElseSucceed(() => false));

      if (!channelEnabled) {
        outcomes.push({ channel, delivered: false, skippedReason: "channel-disabled" });
        continue;
      }

      if (channel === "surface:notify") {
        if (!bridge.emitSurfaceNotify) {
          outcomes.push({ channel, delivered: false, skippedReason: "handler-not-registered" });
          continue;
        }
        const res = yield* Effect.tryPromise({
          try: () =>
            Promise.resolve(
              bridge.emitSurfaceNotify!({
                title: input.title,
                body: input.body,
                ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
                ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
              }),
            ),
          catch: (err) => (err instanceof Error ? err.message : String(err)),
        }).pipe(Effect.result);
        outcomes.push(
          res._tag === "Success"
            ? { channel, delivered: true }
            : { channel, delivered: false, error: res.failure },
        );
        continue;
      }

      if (channel === "surface:push") {
        if (!bridge.emitSurfacePush) {
          outcomes.push({ channel, delivered: false, skippedReason: "handler-not-registered" });
          continue;
        }
        const res = yield* Effect.tryPromise({
          try: () =>
            Promise.resolve(
              bridge.emitSurfacePush!({
                title: input.title,
                body: input.body,
                tag: input.digestId ?? input.eventId ?? NIGHT_GUARD_PLUGIN_ID,
                target: {
                  view: input.requestId ? "approval" : input.threadId ? "thread" : "plugins",
                  ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
                  ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
                },
              }),
            ),
          catch: (err) => (err instanceof Error ? err.message : String(err)),
        }).pipe(Effect.result);
        outcomes.push(
          res._tag === "Success"
            ? { channel, delivered: true }
            : { channel, delivered: false, error: res.failure },
        );
        continue;
      }

      if (channel.startsWith("bot:")) {
        if (!bridge.sendBotChannelMessage) {
          outcomes.push({ channel, delivered: false, skippedReason: "handler-not-registered" });
          continue;
        }
        const channelPluginId = channel.slice("bot:".length);
        const res = yield* Effect.tryPromise({
          try: () =>
            Promise.resolve(
              bridge.sendBotChannelMessage!({
                channelPluginId,
                title: input.title,
                text: input.body,
                kind: input.kind,
                ...(input.eventId !== undefined ? { eventId: input.eventId } : {}),
                ...(input.digestId !== undefined ? { digestId: input.digestId } : {}),
              }),
            ),
          catch: (err) => (err instanceof Error ? err.message : String(err)),
        }).pipe(Effect.result);
        if (res._tag === "Failure") {
          outcomes.push({ channel, delivered: false, error: res.failure });
        } else if (res.success.delivered) {
          outcomes.push({ channel, delivered: true });
        } else {
          outcomes.push({
            channel,
            delivered: false,
            ...(res.success.error !== undefined ? { error: res.success.error } : {}),
          });
        }
        continue;
      }

      outcomes.push({ channel, delivered: false, skippedReason: "unsupported-channel" });
    }

    return outcomes;
  });

  const hydrate: NightGuardRuntime["hydrate"] = Effect.fn("nightGuard.hydrate")(function* () {
    if (disposed) return;
    state = yield* store.load();
  });

  const reloadConfig: NightGuardRuntime["reloadConfig"] = (rawConfig) => {
    const validated = validateNightGuardConfig(rawConfig, DEFAULT_NIGHT_GUARD_CONFIG);
    if (!validated.ok) {
      lastConfigDiagnostic = validated.message;
      return {
        ok: false,
        config,
        enabled,
        keptPrevious: true,
        error: validated.message,
      };
    }
    config = validated.config;
    lastConfigDiagnostic = undefined;
    return {
      ok: true,
      config,
      enabled,
      keptPrevious: false,
    };
  };

  const setEnabled: NightGuardRuntime["setEnabled"] = Effect.fn("nightGuard.setEnabled")(
    function* (nextEnabled, opts) {
      enabled = nextEnabled;
      if (!nextEnabled) {
        state = {
          ...state,
          manualOverride: undefined,
        };
        if (opts?.purgeData) {
          state = structuredClone(EMPTY_NIGHT_GUARD_STATE);
          yield* store.purge();
          return;
        }
        yield* persistState();
      }
    },
  );

  const reloadFromPluginsYaml: NightGuardRuntime["reloadFromPluginsYaml"] = Effect.fn(
    "nightGuard.reloadFromPluginsYaml",
  )(function* (configService) {
    const readRes = yield* configService.readSafe();
    if (!readRes.ok) {
      lastConfigDiagnostic = readRes.message;
      return {
        ok: false,
        config,
        enabled,
        keptPrevious: true,
        error: readRes.message,
      };
    }

    const entry = readRes.snapshot.document.plugins[NIGHT_GUARD_PLUGIN_ID];
    const nextEnabled = entry?.enabled === true;
    const configResult = reloadConfig(entry?.config);
    if (!configResult.ok) {
      return {
        ...configResult,
        enabled,
      };
    }

    yield* setEnabled(nextEnabled);
    return {
      ok: true,
      config,
      enabled,
      keptPrevious: false,
    };
  });

  const setManualQuietOverride: NightGuardRuntime["setManualQuietOverride"] = Effect.fn(
    "nightGuard.setManualQuietOverride",
  )(function* (override) {
    state = {
      ...state,
      ...(override !== undefined ? { manualOverride: override } : { manualOverride: undefined }),
    };
    yield* persistState();
  });

  const ingestEvent: NightGuardRuntime["ingestEvent"] = Effect.fn("nightGuard.ingestEvent")(
    function* (event) {
      if (!enabled || disposed) {
        return {
          eventId: event.eventId,
          windowId: undefined,
          decision: "pass-through",
          reason: disposed ? "runtime-disposed" : "plugin-disabled",
          deliveries: [],
        } satisfies NotificationDecision;
      }

      if (state.queuedEvents.some((existing) => existing.eventId === event.eventId)) {
        return {
          eventId: event.eventId,
          windowId: state.queuedEvents.find((existing) => existing.eventId === event.eventId)
            ?.windowId,
          decision: "duplicate",
          reason: "event-already-recorded",
          deliveries: [],
        } satisfies NotificationDecision;
      }

      const evaluation = evaluateQuietWindow(
        config.quietHours,
        event.timestampMs,
        state.manualOverride,
      );

      if (!evaluation.isQuiet) {
        const deliveries = yield* dispatchToChannels({
          channels: config.digest.channels,
          title: event.title,
          body: event.summary,
          kind: "urgent-alert",
          threadId: event.threadId,
          requestId: event.requestId,
          eventId: event.eventId,
        });
        return {
          eventId: event.eventId,
          windowId: undefined,
          decision: "deliver-now",
          reason: "outside-quiet-hours",
          deliveries,
        } satisfies NotificationDecision;
      }

      const windowId =
        evaluation.windowId ?? `quiet:${evaluation.localDate}@${evaluation.timezone}`;
      const breakthroughReason = matchBreakthroughReason(config, event);

      if (breakthroughReason) {
        const queuedEntry: QueuedNightGuardEvent = {
          ...event,
          windowId,
          disposition: "breakthrough",
          breakthroughReason,
        };
        state = {
          ...state,
          queuedEvents: trimQueuedEvents(
            [...state.queuedEvents, queuedEntry],
            config.retention.maxQueuedEvents,
          ),
        };
        yield* persistState();

        const deliveries = yield* dispatchToChannels({
          channels: config.digest.channels,
          title: `[Night Guard Urgent] ${event.title}`,
          body: `${event.summary} (reason: ${breakthroughReason})`,
          kind: "urgent-alert",
          threadId: event.threadId,
          requestId: event.requestId,
          eventId: event.eventId,
        });

        return {
          eventId: event.eventId,
          windowId,
          decision: "breakthrough",
          reason: breakthroughReason,
          deliveries,
        } satisfies NotificationDecision;
      }

      const queuedEntry: QueuedNightGuardEvent = {
        ...event,
        windowId,
        disposition: "folded",
      };
      state = {
        ...state,
        queuedEvents: trimQueuedEvents(
          [...state.queuedEvents, queuedEntry],
          config.retention.maxQueuedEvents,
        ),
      };
      yield* persistState();

      return {
        eventId: event.eventId,
        windowId,
        decision: "folded",
        reason: "quiet-hours-folded",
        deliveries: [],
      } satisfies NotificationDecision;
    },
  );

  const resolveApproval: NightGuardRuntime["resolveApproval"] = Effect.fn(
    "nightGuard.resolveApproval",
  )(function* (eventId) {
    let found = false;
    const nextQueue = state.queuedEvents.map((item) => {
      if (item.eventId !== eventId && item.requestId !== eventId) return item;
      found = true;
      return { ...item, approvalResolved: true };
    });
    if (!found) return false;
    state = { ...state, queuedEvents: nextQueue };
    yield* persistState();
    return true;
  });

  const selectTargetWindowId = (explicitWindowId: string | undefined, nowMs: number): string => {
    if (explicitWindowId && explicitWindowId.trim().length > 0) {
      return explicitWindowId.trim();
    }

    // Prefer the most recent window in queuedEvents that has not been emitted with its current fingerprint.
    const windowsInOrder: Array<string> = [];
    for (const item of state.queuedEvents) {
      if (!windowsInOrder.includes(item.windowId)) {
        windowsInOrder.push(item.windowId);
      }
    }
    for (let i = windowsInOrder.length - 1; i >= 0; i -= 1) {
      const candidate = windowsInOrder[i]!;
      const events = state.queuedEvents.filter((e) => e.windowId === candidate);
      const fingerprint = computeWindowFingerprint(candidate, events);
      const emitted = state.emittedWindows[candidate];
      if (!emitted || emitted.idempotencyKey !== fingerprint) {
        return candidate;
      }
    }
    if (windowsInOrder.length > 0) {
      return windowsInOrder[windowsInOrder.length - 1]!;
    }

    const evalNow = evaluateQuietWindow(config.quietHours, nowMs, state.manualOverride);
    return (
      evalNow.windowId ??
      resolveMostRecentClosedWindowId(config.quietHours, nowMs) ??
      `manual:${evalNow.localDate}@${evalNow.timezone}`
    );
  };

  const digestNow: NightGuardRuntime["digestNow"] = Effect.fn("nightGuard.digestNow")(
    function* (input) {
      if (!enabled || disposed) {
        return {
          emitted: false,
          alreadyEmitted: false,
          idempotentReplay: false,
          digest: undefined,
          deliveries: [],
          reason: disposed ? "runtime-disposed" : "plugin-disabled",
        } satisfies DigestEmitResult;
      }

      const nowMs = yield* resolveNowMs(input?.nowMs);
      const force = input?.force === true;
      const shouldDeliver = input?.deliver !== false;
      const trigger = input?.trigger ?? "manual";
      const targetWindowId = selectTargetWindowId(input?.windowId, nowMs);
      const windowEvents = state.queuedEvents.filter((item) => item.windowId === targetWindowId);
      const idempotencyKey = computeWindowFingerprint(targetWindowId, windowEvents);
      const existingRecord = state.emittedWindows[targetWindowId];

      if (!force && existingRecord && existingRecord.idempotencyKey === idempotencyKey) {
        const existingDigest = state.digestHistory.find(
          (d) => d.digestId === existingRecord.digestId,
        );
        return {
          emitted: false,
          alreadyEmitted: true,
          idempotentReplay: true,
          digest: existingDigest,
          deliveries: [],
          ...(existingDigest
            ? { dockUiCommand: buildDockPanelUiCommand(existingDigest.card) }
            : {}),
          reason: "idempotent-replay",
        } satisfies DigestEmitResult;
      }

      if (windowEvents.length === 0 && !force && !config.digest.includeEmptyDigest) {
        return {
          emitted: false,
          alreadyEmitted: false,
          idempotentReplay: false,
          digest: undefined,
          deliveries: [],
          reason: "no-queued-events",
        } satisfies DigestEmitResult;
      }

      const nextRevision = (existingRecord?.revision ?? 0) + 1;
      const digest = aggregateMorningDigest({
        windowId: targetWindowId,
        idempotencyKey,
        revision: nextRevision,
        trigger,
        generatedAtMs: nowMs,
        config,
        events: windowEvents,
      });

      const nextEmitted: Readonly<Record<string, EmittedWindowRecord>> = {
        ...state.emittedWindows,
        [targetWindowId]: {
          windowId: targetWindowId,
          digestId: digest.digestId,
          idempotencyKey,
          revision: nextRevision,
          emittedAtMs: nowMs,
        },
      };
      const nextHistory = [
        digest,
        ...state.digestHistory.filter((item) => item.digestId !== digest.digestId),
      ].slice(0, config.retention.maxDigestHistory);

      state = {
        ...state,
        emittedWindows: nextEmitted,
        digestHistory: nextHistory,
      };
      yield* persistState();

      const dockUiCommand = buildDockPanelUiCommand(digest.card);
      if (shouldDeliver && options.deliveryBridge?.emitDockPanel) {
        yield* Effect.tryPromise({
          try: () => Promise.resolve(options.deliveryBridge!.emitDockPanel!(dockUiCommand)),
          catch: () => undefined,
        }).pipe(Effect.ignore);
      }

      const deliveries = shouldDeliver
        ? yield* dispatchToChannels({
            channels: config.digest.channels,
            title: `Morning Digest (${digest.completedCount} ok, ${digest.failedCount} failed, ${digest.pendingApprovalCount} pending)`,
            body: digest.plainText,
            kind: "morning-digest",
            digestId: digest.digestId,
          })
        : [];

      return {
        emitted: true,
        alreadyEmitted: false,
        idempotentReplay: false,
        digest,
        deliveries,
        dockUiCommand,
        reason: trigger === "quiet-end" ? "quiet-window-ended" : "manual-digest",
      } satisfies DigestEmitResult;
    },
  );

  const checkAndEmitDueDigest: NightGuardRuntime["checkAndEmitDueDigest"] = Effect.fn(
    "nightGuard.checkAndEmitDueDigest",
  )(function* (explicitNowMs) {
    if (!enabled || disposed) {
      return {
        emitted: false,
        alreadyEmitted: false,
        idempotentReplay: false,
        digest: undefined,
        deliveries: [],
        reason: disposed ? "runtime-disposed" : "plugin-disabled",
      } satisfies DigestEmitResult;
    }

    if (!config.digest.autoEmitOnQuietEnd) {
      return {
        emitted: false,
        alreadyEmitted: false,
        idempotentReplay: false,
        digest: undefined,
        deliveries: [],
        reason: "auto-emit-disabled",
      } satisfies DigestEmitResult;
    }

    const nowMs = yield* resolveNowMs(explicitNowMs);
    const evalNow = evaluateQuietWindow(config.quietHours, nowMs, state.manualOverride);
    if (evalNow.isQuiet) {
      return {
        emitted: false,
        alreadyEmitted: false,
        idempotentReplay: false,
        digest: undefined,
        deliveries: [],
        reason: "still-in-quiet-hours",
      } satisfies DigestEmitResult;
    }

    // Prefer the most recently closed window, falling back to any un-emitted queued overnight window.
    const closedWindowId = resolveMostRecentClosedWindowId(config.quietHours, nowMs);
    const queuedWindows = new Set(state.queuedEvents.map((e) => e.windowId));
    const dueWindowId =
      closedWindowId && (queuedWindows.has(closedWindowId) || config.digest.includeEmptyDigest)
        ? closedWindowId
        : ([...queuedWindows].find((wid) => {
            const events = state.queuedEvents.filter((e) => e.windowId === wid);
            const fp = computeWindowFingerprint(wid, events);
            return state.emittedWindows[wid]?.idempotencyKey !== fp;
          }) ?? closedWindowId);

    if (!dueWindowId) {
      return {
        emitted: false,
        alreadyEmitted: false,
        idempotentReplay: false,
        digest: undefined,
        deliveries: [],
        reason: "no-closed-window",
      } satisfies DigestEmitResult;
    }

    return yield* digestNow({
      windowId: dueWindowId,
      force: false,
      deliver: true,
      nowMs,
      trigger: "quiet-end",
    });
  });

  const acknowledgeDigest: NightGuardRuntime["acknowledgeDigest"] = Effect.fn(
    "nightGuard.acknowledgeDigest",
  )(function* (digestId) {
    let found = false;
    const nextHistory = state.digestHistory.map((item) => {
      if (item.digestId !== digestId) return item;
      found = true;
      const updatedBase: MorningDigest = { ...item, acknowledged: true };
      return {
        ...updatedBase,
        card: buildMorningDigestCard(updatedBase),
      };
    });
    if (!found) return false;
    state = { ...state, digestHistory: nextHistory };
    yield* persistState();
    return true;
  });

  const getStatus: NightGuardRuntime["getStatus"] = Effect.fn("nightGuard.getStatus")(
    function* (explicitNowMs) {
      const nowMs = yield* resolveNowMs(explicitNowMs);
      const quietWindow = evaluateQuietWindow(config.quietHours, nowMs, state.manualOverride);
      const activeWindowQueuedCount = quietWindow.windowId
        ? state.queuedEvents.filter((item) => item.windowId === quietWindow.windowId).length
        : 0;
      const pendingApprovalCount = state.queuedEvents.filter(
        (item) => item.kind === "approval-required" && !item.approvalResolved,
      ).length;
      const latest = state.digestHistory[0];

      return {
        pluginId: NIGHT_GUARD_PLUGIN_ID,
        enabled,
        config,
        quietWindow,
        manualOverride: state.manualOverride,
        queuedEventCount: state.queuedEvents.length,
        activeWindowQueuedCount,
        pendingApprovalCount,
        lastDigestId: latest?.digestId,
        lastDigestWindowId: latest?.windowId,
        lastDigestGeneratedAtIso: latest?.generatedAtIso,
        lastConfigDiagnostic,
      } satisfies NightGuardStatusSnapshot;
    },
  );

  const getPanel: NightGuardRuntime["getPanel"] = Effect.fn("nightGuard.getPanel")(
    function* (explicitNowMs) {
      const status = yield* getStatus(explicitNowMs);
      const node = buildNightGuardPanelTree(status, state.digestHistory[0]);
      const err = validateDeclarativeJsonNode(node);
      if (err) {
        throw new Error(`Invalid Night Guard panel tree: ${err}`);
      }
      return node;
    },
  );

  const invokeRpc: NightGuardRuntime["invokeRpc"] = Effect.fn("nightGuard.invokeRpc")(function* (
    method,
    payload = {},
    rpcOptions,
  ) {
    const namespace = `plugins.${NIGHT_GUARD_PLUGIN_ID}.${method}`;
    if (!isValidRpcNamespace(namespace)) {
      return {
        ok: false as const,
        code: "invalid_namespace",
        message: `Invalid RPC namespace "${namespace}".`,
      };
    }

    switch (method) {
      case "status": {
        const data = yield* getStatus(
          typeof payload.nowMs === "number" ? payload.nowMs : rpcOptions?.nowMs,
        );
        return { ok: true as const, data };
      }
      case "getPanel": {
        const data = yield* getPanel(
          typeof payload.nowMs === "number" ? payload.nowMs : rpcOptions?.nowMs,
        );
        return { ok: true as const, data };
      }
      case "ingestEvent": {
        const rawEvent = payload.event ?? payload;
        if (!rawEvent || typeof rawEvent !== "object" || Array.isArray(rawEvent)) {
          return { ok: false as const, code: "invalid_payload", message: "Expected event object." };
        }
        const ev = rawEvent as NightGuardEvent;
        if (typeof ev.eventId !== "string" || typeof ev.title !== "string") {
          return {
            ok: false as const,
            code: "invalid_payload",
            message: "Event requires string eventId and title.",
          };
        }
        const data = yield* ingestEvent(ev).pipe(
          Effect.mapError((err) => err.message),
          Effect.result,
        );
        return data._tag === "Success"
          ? { ok: true as const, data: data.success }
          : { ok: false as const, code: "storage_error", message: data.failure };
      }
      case "digestNow": {
        const res = yield* digestNow({
          ...(typeof payload.windowId === "string" ? { windowId: payload.windowId } : {}),
          ...(typeof payload.force === "boolean" ? { force: payload.force } : {}),
          ...(typeof payload.deliver === "boolean" ? { deliver: payload.deliver } : {}),
          ...(typeof payload.nowMs === "number"
            ? { nowMs: payload.nowMs }
            : rpcOptions?.nowMs !== undefined
              ? { nowMs: rpcOptions.nowMs }
              : {}),
        }).pipe(
          Effect.mapError((err) => err.message),
          Effect.result,
        );
        return res._tag === "Success"
          ? { ok: true as const, data: res.success }
          : { ok: false as const, code: "digest_error", message: res.failure };
      }
      case "acknowledgeDigest": {
        const digestId =
          typeof payload.digestId === "string"
            ? payload.digestId
            : state.digestHistory[0]?.digestId;
        if (!digestId) {
          return {
            ok: false as const,
            code: "not_found",
            message: "No digest available to acknowledge.",
          };
        }
        const res = yield* acknowledgeDigest(digestId).pipe(
          Effect.mapError((err) => err.message),
          Effect.result,
        );
        return res._tag === "Success"
          ? { ok: true as const, data: { acknowledged: res.success, digestId } }
          : { ok: false as const, code: "storage_error", message: res.failure };
      }
      case "getDigestHistory": {
        const limit =
          typeof payload.limit === "number" && Number.isFinite(payload.limit)
            ? Math.max(1, Math.trunc(payload.limit))
            : undefined;
        return {
          ok: true as const,
          data: limit !== undefined ? state.digestHistory.slice(0, limit) : state.digestHistory,
        };
      }
      case "toggleQuietNow": {
        const nextOverride: ManualQuietOverride | undefined =
          payload.clear === true
            ? undefined
            : {
                enabled: Boolean(payload.enabled ?? payload.value),
                ...(typeof payload.untilMs === "number" ? { untilMs: payload.untilMs } : {}),
              };
        const res = yield* setManualQuietOverride(nextOverride).pipe(
          Effect.mapError((err) => err.message),
          Effect.result,
        );
        return res._tag === "Success"
          ? { ok: true as const, data: { manualOverride: state.manualOverride } }
          : { ok: false as const, code: "storage_error", message: res.failure };
      }
      case "reloadConfig": {
        const result = reloadConfig(payload.config ?? payload);
        return result.ok
          ? { ok: true as const, data: result }
          : {
              ok: false as const,
              code: "invalid_config",
              message: result.error ?? "Invalid config.",
            };
      }
      case "resolveApproval": {
        if (typeof payload.eventId !== "string") {
          return {
            ok: false as const,
            code: "invalid_payload",
            message: "resolveApproval requires string eventId.",
          };
        }
        const res = yield* resolveApproval(payload.eventId).pipe(
          Effect.mapError((err) => err.message),
          Effect.result,
        );
        return res._tag === "Success"
          ? { ok: true as const, data: { resolved: res.success, eventId: payload.eventId } }
          : { ok: false as const, code: "storage_error", message: res.failure };
      }
      default:
        return {
          ok: false as const,
          code: "unknown_method",
          message: `Unknown Night Guard RPC method "${method}".`,
        };
    }
  });

  const dispose: NightGuardRuntime["dispose"] = Effect.fn("nightGuard.dispose")(function* (opts) {
    if (disposed) return;
    enabled = false;
    state = { ...state, manualOverride: undefined };
    if (opts?.purgeData) {
      state = structuredClone(EMPTY_NIGHT_GUARD_STATE);
      yield* store.purge();
    }
    disposed = true;
    yield* store.close();
  });

  return {
    hydrate,
    isEnabled: () => enabled,
    isDisposed: () => disposed,
    getConfig: () => config,
    setEnabled,
    reloadConfig,
    reloadFromPluginsYaml,
    setManualQuietOverride,
    ingestEvent,
    resolveApproval,
    digestNow,
    checkAndEmitDueDigest,
    acknowledgeDigest,
    getStatus,
    getPanel,
    getDigestHistory: (limit) =>
      limit !== undefined ? state.digestHistory.slice(0, limit) : state.digestHistory.slice(),
    listQueuedEvents: (windowId) =>
      windowId !== undefined
        ? state.queuedEvents.filter((item) => item.windowId === windowId)
        : state.queuedEvents.slice(),
    invokeRpc,
    dispose,
  };
}
