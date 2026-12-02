import {
  IsoDateTime,
  resolveThreadCoordinatorStrategy,
  type BillingCyclePlanRecord,
  type BillingModeResolutionSource,
  type ConnectionModelRateSnapshot,
  type CoordinatorExecutionRoute,
  type CoordinatorModelProfile,
  type CoordinatorStepKind,
  type CoordinatorStrategy,
  type CurrencyAmount,
  type CurrencyCode,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  ProviderInstanceId,
  type RunId,
  type ServerProvider,
  type ServerSettings,
  type TaskAccountingCoverageScope,
  type TaskAccountingLedger,
  type TaskAccountingSummary,
  type TaskDurationMetrics,
  type ThreadId,
  type UsageBucket,
  type UsageProviderKind,
} from "@cobyte/contracts";
import {
  buildBillingPeriodActualLedger,
  buildTaskAccountingLedger,
  normalizeExclusiveTokens,
  priceFromConnectionRate,
  type RawTokenInput,
  type SubscriptionShareObservationInput,
  type TaskUsageObservationInput,
  type TimelinePhaseSpanInput,
} from "@cobyte/shared/coordinatorAccounting";
import {
  canonicalizeObservedModel,
  collectRunAttemptEvidence,
} from "@cobyte/shared/coordinatorEvidence";
import type { UsageRecord } from "@cobyte/provider-core/server/usage";
import * as DateTime from "effect/DateTime";
import {
  mergeUsageCopies,
  smallestGrokCopy,
  type AggregatedUsageRecord,
} from "./usageAggregation.ts";
import { priceUsage, type RateTable } from "./usagePricing.ts";

export interface FamilyThreadAccountingRecords {
  readonly thread: Pick<
    OrchestrationV2AppThread,
    "id" | "title" | "createdAt" | "coordinatorMode" | "lineage"
  >;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
  readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  readonly nodes: ReadonlyArray<OrchestrationV2ExecutionNode>;
  readonly runtimeRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
}

export interface BuildFamilyTaskAccountingInput {
  readonly rootThreadId: ThreadId;
  readonly familyThreads: ReadonlyArray<FamilyThreadAccountingRecords>;
  readonly transcriptRecords: ReadonlyArray<UsageRecord>;
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly rateTable: RateTable;
  readonly priceOverrides: RateTable;
  readonly modelAliases: ReadonlyMap<string, string>;
  readonly providerRateModel?: (provider: UsageProviderKind, model: string) => string | undefined;
  readonly nowMs: number;
  readonly environmentId?: string | undefined;
  readonly filterTaskId?: string | undefined;
  readonly filterRunId?: RunId | null | undefined;
  readonly partialCoverageReasons?: ReadonlyArray<string> | undefined;
}

const SYNTHETIC_MODELS = new Set(["<synthetic>", "synthetic"]);

function usageProviderForDriver(driver: string): string {
  return driver === "claudeAgent" ? "claude" : driver;
}

export function collectFamilySessionInfo(
  familyThreads: ReadonlyArray<FamilyThreadAccountingRecords>,
): {
  readonly sessionKeys: ReadonlySet<string>;
  readonly providers: ReadonlySet<string>;
  readonly earliestThreadCreatedAtMs: number | null;
} {
  const sessionKeys = new Set<string>();
  const providers = new Set<string>();
  let earliest: number | null = null;
  for (const entry of familyThreads) {
    const createdMs = DateTime.toEpochMillis(entry.thread.createdAt);
    if (earliest === null || createdMs < earliest) {
      earliest = createdMs;
    }
    for (const providerThread of entry.providerThreads) {
      const nativeId = providerThread.nativeThreadRef?.nativeId;
      if (!nativeId) continue;
      const usageProvider = usageProviderForDriver(providerThread.driver);
      providers.add(usageProvider);
      sessionKeys.add(`${usageProvider}\0${nativeId}`);
    }
  }
  return { sessionKeys, providers, earliestThreadCreatedAtMs: earliest };
}

function summarizeTitle(text: string | null | undefined, maxLength = 96): string | null {
  if (!text) return null;
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) return null;
  return cleaned.length <= maxLength ? cleaned : `${cleaned.slice(0, maxLength - 1).trimEnd()}…`;
}

function isNonSyntheticModel(model: string | null | undefined): model is string {
  if (!model) return false;
  const trimmed = model.trim();
  return trimmed.length > 0 && !SYNTHETIC_MODELS.has(trimmed.toLowerCase());
}

function findMatchingPlanForInstance(
  providerInstanceId: ProviderInstanceId,
  billingPlans: ReadonlyArray<BillingCyclePlanRecord>,
  timestampMs: number | null,
): BillingCyclePlanRecord | undefined {
  const candidates = billingPlans.filter((plan) =>
    plan.providerInstanceIds.includes(providerInstanceId),
  );
  if (candidates.length === 0) return undefined;
  if (timestampMs !== null) {
    return candidates.find((plan) => {
      const start = Date.parse(plan.periodStart);
      const end = Date.parse(plan.periodEnd);
      return (
        Number.isFinite(start) && Number.isFinite(end) && timestampMs >= start && timestampMs <= end
      );
    });
  }
  return candidates[0];
}

function isExplicitApiBillingProvider(billingProvider: string | undefined): boolean {
  const hint = billingProvider?.toLowerCase();
  if (hint === undefined) return false;
  if (hint.includes("sub") || hint.includes("oauth") || hint.includes("plan")) {
    return false;
  }
  return (
    hint.includes("api") ||
    hint.includes("bedrock") ||
    hint.includes("vertex") ||
    hint.includes("foundry") ||
    hint.includes("overage") ||
    hint.includes("payg")
  );
}

function lookupProfileForAttempt(
  providerInstanceId: ProviderInstanceId,
  model: string | null,
  profiles: Readonly<Record<string, CoordinatorModelProfile>>,
): CoordinatorModelProfile | undefined {
  const values = Object.values(profiles);
  if (model !== null) {
    const exact = values.find(
      (profile) =>
        profile.providerInstanceId === providerInstanceId &&
        profile.model.toLowerCase() === model.toLowerCase(),
    );
    if (exact !== undefined) return exact;
  }
  return values.find(
    (profile) => profile.providerInstanceId === providerInstanceId && profile.model === "*",
  );
}

function resolveAttemptBillingContext(input: {
  readonly providerInstanceId: ProviderInstanceId;
  readonly model: string | null;
  readonly billingProvider?: string | undefined;
  readonly reportedCostUsd?: number | null | undefined;
  readonly timestampMs: number | null;
  readonly settings: ServerSettings;
  readonly providerByInstanceId: ReadonlyMap<ProviderInstanceId, ServerProvider>;
}): {
  readonly billingMode: "subscription" | "pay_as_you_go" | "hybrid" | "unknown";
  readonly billingModeSource: BillingModeResolutionSource;
  readonly billingAccountId: string | null;
  readonly matchedPlan: BillingCyclePlanRecord | undefined;
  readonly explicitApiEvidence: boolean;
} {
  const profile = lookupProfileForAttempt(
    input.providerInstanceId,
    input.model,
    input.settings.coordinatorModelProfiles,
  );
  const matchedPlan = findMatchingPlanForInstance(
    input.providerInstanceId,
    Object.values(input.settings.usageBillingPlans),
    input.timestampMs,
  );
  const provider = input.providerByInstanceId.get(input.providerInstanceId);
  const hasPositiveReportedCost =
    input.reportedCostUsd !== undefined &&
    input.reportedCostUsd !== null &&
    Number.isFinite(input.reportedCostUsd) &&
    input.reportedCostUsd > 0;
  const explicitApiEvidence =
    hasPositiveReportedCost || isExplicitApiBillingProvider(input.billingProvider);
  const billingAccountId =
    profile?.billingAccountId ??
    matchedPlan?.billingAccountId ??
    provider?.auth.email ??
    `${input.providerInstanceId}`;

  if (profile !== undefined && profile.billingMode !== "unknown") {
    return {
      billingMode: profile.billingMode,
      billingModeSource: "profile",
      billingAccountId,
      matchedPlan,
      explicitApiEvidence,
    };
  }

  // Request-specific API billing evidence (reported cost or API billingProvider hint) takes
  // precedence over plan-membership inference when no profile explicitly locked subscription mode.
  const billingHint = input.billingProvider?.toLowerCase();
  if (explicitApiEvidence) {
    return {
      billingMode: "pay_as_you_go",
      billingModeSource: "provider_hint",
      billingAccountId:
        input.billingProvider && !profile?.billingAccountId
          ? `api:${input.providerInstanceId}:${input.billingProvider}`
          : billingAccountId,
      matchedPlan,
      explicitApiEvidence: true,
    };
  }
  if (
    billingHint !== undefined &&
    (billingHint.includes("sub") || billingHint.includes("oauth") || billingHint.includes("plan"))
  ) {
    return {
      billingMode: "subscription",
      billingModeSource: "provider_hint",
      billingAccountId,
      matchedPlan,
      explicitApiEvidence: false,
    };
  }

  if (matchedPlan !== undefined || provider?.usageLimits?.subscription?.plan !== undefined) {
    return {
      billingMode: "subscription",
      billingModeSource: "plan_inference",
      billingAccountId,
      matchedPlan,
      explicitApiEvidence: false,
    };
  }
  if (provider?.auth.type === "apiKey") {
    return {
      billingMode: "pay_as_you_go",
      billingModeSource: "provider_hint",
      billingAccountId,
      matchedPlan,
      explicitApiEvidence: false,
    };
  }
  return {
    billingMode: "unknown",
    billingModeSource: "unknown",
    billingAccountId,
    matchedPlan,
    explicitApiEvidence: false,
  };
}

function classifyProviderWindowKind(
  window: NonNullable<ServerProvider["usageLimits"]>["windows"][number],
): SubscriptionShareObservationInput["windowKind"] {
  if (window.kind === "monthly") return "billing_cycle";
  if (window.kind === "weekly") return "weekly";
  const mins = window.windowDurationMins;
  if (mins !== undefined) {
    if (mins <= 360) return "five_hour";
    if (mins <= 1_500) return "daily";
    if (mins <= 10_500) return "weekly";
  }
  if (window.kind === "session") return "five_hour";
  return "unknown";
}

interface IndexedRunRef {
  readonly thread: FamilyThreadAccountingRecords["thread"];
  readonly entry: FamilyThreadAccountingRecords;
  readonly run: OrchestrationV2Run;
  readonly isRootThread: boolean;
}

function inferStepKind(run: OrchestrationV2Run, isRootThread: boolean): CoordinatorStepKind {
  if (run.coordinatorStepKind !== undefined) return run.coordinatorStepKind;
  if (!isRootThread) return "delegate";
  return "direct";
}

function inferTerminalState(
  taskRuns: ReadonlyArray<IndexedRunRef>,
): TaskDurationMetrics["terminalState"] {
  if (
    taskRuns.some(
      ({ run }) =>
        run.status === "queued" ||
        run.status === "preparing" ||
        run.status === "starting" ||
        run.status === "running" ||
        run.status === "waiting",
    )
  ) {
    return "running";
  }
  const rootRuns = taskRuns.filter((ref) => ref.isRootThread);
  const candidates = rootRuns.length > 0 ? rootRuns : taskRuns;
  const latest = [...candidates].sort(
    (left, right) =>
      DateTime.toEpochMillis(right.run.completedAt ?? right.run.requestedAt) -
      DateTime.toEpochMillis(left.run.completedAt ?? left.run.requestedAt),
  )[0]?.run;
  if (!latest) return "completed";
  if (latest.status === "failed") return "failed";
  if (latest.status === "cancelled") return "cancelled";
  if (latest.status === "interrupted") return "interrupted";
  return "completed";
}

function deduplicateTranscriptRecords(
  records: ReadonlyArray<UsageRecord>,
): ReadonlyArray<UsageRecord> {
  const mergedByKey = new Map<string, UsageRecord>();
  const unkeyed: Array<UsageRecord> = [];
  for (const record of records) {
    if (record.dedupeKey !== null) {
      const dedupeKey = `${record.provider}\0${record.dedupeKey}`;
      const existing = mergedByKey.get(dedupeKey);
      if (existing !== undefined) {
        mergedByKey.set(
          dedupeKey,
          record.provider === "grok"
            ? smallestGrokCopy(existing, record)
            : mergeUsageCopies(existing, record),
        );
      } else {
        mergedByKey.set(dedupeKey, record);
      }
    } else {
      unkeyed.push(record);
    }
  }
  return [...mergedByKey.values(), ...unkeyed];
}

function priceTranscriptRecordPublicUsd(input: {
  readonly record: UsageRecord;
  readonly rateTable: RateTable;
  readonly priceOverrides: RateTable;
  readonly modelAliases: ReadonlyMap<string, string>;
  readonly providerRateModel?: (provider: UsageProviderKind, model: string) => string | undefined;
}): number | null {
  const alias = input.modelAliases.get(input.record.model);
  const model = alias ?? input.record.model;
  const rateModel =
    alias === undefined
      ? (input.record.rateModel ?? input.providerRateModel?.(input.record.provider, model))
      : undefined;
  const priced = priceUsage(
    input.rateTable,
    {
      provider: input.record.provider,
      model,
      ...(rateModel === undefined ? {} : { rateModel }),
      totals: input.record.totals,
      ...(input.record.cacheCreation1hTokens === undefined
        ? {}
        : { cacheCreation1hTokens: input.record.cacheCreation1hTokens }),
      speed: input.record.speed,
      reportedCostUsd: null,
      timestampMs: input.record.timestampMs,
    },
    input.priceOverrides,
  );
  return priced.costSource === "unpriced" ? null : priced.costUsd;
}

function priceFallbackTokensPublicUsd(input: {
  readonly usageProvider: string;
  readonly model: string;
  readonly tokens: RawTokenInput;
  readonly timestampMs: number | null;
  readonly rateTable: RateTable;
  readonly priceOverrides: RateTable;
  readonly modelAliases: ReadonlyMap<string, string>;
  readonly providerRateModel?: (provider: UsageProviderKind, model: string) => string | undefined;
}): number | null {
  const cached = input.tokens.cachedInputTokens ?? 0;
  const cacheWrite = input.tokens.cacheCreationTokens ?? 0;
  const uncached =
    input.tokens.totalInputTokens !== undefined
      ? Math.max(
          0,
          input.tokens.totalInputTokens -
            (input.tokens.inputIncludesCacheRead !== false ? cached : 0) -
            (input.tokens.inputIncludesCacheWrite === true ? cacheWrite : 0),
        )
      : (input.tokens.uncachedInputTokens ?? 0);
  const alias = input.modelAliases.get(input.model);
  const model = alias ?? input.model;
  const rateModel =
    alias === undefined
      ? input.providerRateModel?.(input.usageProvider as UsageProviderKind, model)
      : undefined;
  const priced = priceUsage(
    input.rateTable,
    {
      provider: input.usageProvider,
      model,
      ...(rateModel === undefined ? {} : { rateModel }),
      totals: {
        uncachedInputTokens: uncached,
        cachedInputTokens: cached,
        cacheCreationTokens: cacheWrite,
        outputTokens: input.tokens.outputTokens ?? 0,
        reasoningTokens: input.tokens.reasoningTokens ?? 0,
      },
      speed: "standard",
      reportedCostUsd: null,
      ...(input.timestampMs === null ? {} : { timestampMs: input.timestampMs }),
    },
    input.priceOverrides,
  );
  return priced.costSource === "unpriced" ? null : priced.costUsd;
}

/**
 * Matches native transcript usage records to specific run attempts within the thread family,
 * backfills attempt model evidence, and aggregates top-level task ledgers plus billing-period actuals.
 */
export function buildFamilyTaskAccounting(
  input: BuildFamilyTaskAccountingInput,
): TaskAccountingSummary {
  const { rootThreadId, familyThreads, settings, providers, nowMs } = input;
  const providerByInstanceId = new Map<ProviderInstanceId, ServerProvider>(
    providers.map((provider) => [provider.instanceId, provider] as const),
  );
  const rootEntry = familyThreads.find((entry) => entry.thread.id === rootThreadId);
  const rawRootStrategy = rootEntry
    ? resolveThreadCoordinatorStrategy(rootEntry.thread.coordinatorMode)
    : null;
  const rootStrategy: CoordinatorStrategy | null =
    rawRootStrategy === "legacy" ? "background_split" : rawRootStrategy;
  const billingPlansList = Object.values(settings.usageBillingPlans);

  // Map child thread IDs to parent-level coordinatorTaskId and spawning parent run ID.
  const inferredTaskIdByThreadId = new Map<ThreadId, string>();
  const parentRunIdByChildThreadId = new Map<ThreadId, RunId>();
  const runTaskIdByRunId = new Map<RunId, string>();
  for (const entry of familyThreads) {
    for (const run of entry.runs) {
      if (run.coordinatorTaskId) {
        runTaskIdByRunId.set(run.id, run.coordinatorTaskId);
      }
    }
  }
  for (const entry of familyThreads) {
    for (const subagent of entry.subagents) {
      if (!subagent.childThreadId) continue;
      if (subagent.runId) {
        parentRunIdByChildThreadId.set(subagent.childThreadId, subagent.runId);
      }
      const taskId =
        subagent.coordinatorTaskId ??
        (subagent.runId ? runTaskIdByRunId.get(subagent.runId) : undefined);
      if (taskId) {
        inferredTaskIdByThreadId.set(subagent.childThreadId, taskId);
      }
    }
  }

  // Index native transcript records by `(usageProvider, sessionId)` after provider-aware copy merging
  // so cumulative streaming/final updates keep the latest totals instead of dropping updates.
  const recordsBySession = new Map<string, Array<UsageRecord>>();
  for (const record of deduplicateTranscriptRecords(input.transcriptRecords)) {
    const key = `${record.provider}\0${record.sessionId}`;
    const list = recordsBySession.get(key);
    if (list) {
      list.push(record);
    } else {
      recordsBySession.set(key, [record]);
    }
  }
  for (const list of recordsBySession.values()) {
    list.sort((left, right) => left.timestampMs - right.timestampMs);
  }

  // Assign each matched transcript record to its owning attempt on the same provider thread.
  const matchedRecordsByAttemptId = new Map<string, Array<UsageRecord>>();
  const lateUsageByAttemptId = new Map<
    string,
    { readonly model: string; readonly observedAt?: IsoDateTime | undefined }
  >();
  let unattributedRecordCount = 0;

  for (const entry of familyThreads) {
    const attemptsById = new Map<string, OrchestrationV2RunAttempt>(
      entry.attempts.map((attempt) => [attempt.id, attempt] as const),
    );
    const threadCreatedMs = DateTime.toEpochMillis(entry.thread.createdAt);

    for (const providerThread of entry.providerThreads) {
      const sessionId = providerThread.nativeThreadRef?.nativeId;
      if (!sessionId) continue;
      const usageProvider = usageProviderForDriver(providerThread.driver);
      const sessionRecords = recordsBySession.get(`${usageProvider}\0${sessionId}`);
      if (!sessionRecords || sessionRecords.length === 0) continue;

      const turnsForThread = entry.providerTurns
        .filter((turn) => turn.providerThreadId === providerThread.id && turn.runAttemptId !== null)
        .map((turn) => {
          const attempt = turn.runAttemptId ? attemptsById.get(turn.runAttemptId) : undefined;
          const startMs = turn.startedAt
            ? DateTime.toEpochMillis(turn.startedAt)
            : attempt?.startedAt
              ? DateTime.toEpochMillis(attempt.startedAt)
              : threadCreatedMs;
          const endMs = turn.completedAt
            ? DateTime.toEpochMillis(turn.completedAt)
            : attempt?.completedAt
              ? DateTime.toEpochMillis(attempt.completedAt)
              : nowMs;
          const nativeTurnId = turn.nativeTurnRef?.nativeId ?? null;
          return {
            turn,
            attemptId: turn.runAttemptId!,
            attemptStatus: attempt?.status ?? turn.status,
            nativeTurnId,
            startMs,
            endMs,
          };
        })
        .sort((left, right) => left.startMs - right.startMs);

      if (turnsForThread.length === 0) continue;

      for (const record of sessionRecords) {
        if (record.timestampMs < threadCreatedMs - 5_000) continue;

        // Priority 1: Exact native turn ID match when present in the record's dedupe key.
        let matched: (typeof turnsForThread)[number] | undefined;
        if (record.dedupeKey !== null && record.dedupeKey.length > 0) {
          const nativeMatches = turnsForThread.filter(
            (window) =>
              window.nativeTurnId !== null &&
              window.nativeTurnId.length > 0 &&
              (record.dedupeKey === window.nativeTurnId ||
                record.dedupeKey!.includes(window.nativeTurnId)),
          );
          if (nativeMatches.length === 1) {
            matched = nativeMatches[0];
          }
        }

        // Priority 2: Strict exact turn interval [startMs, endMs] BEFORE considering any slack.
        if (matched === undefined) {
          const exactMatches = turnsForThread.filter(
            (window) => record.timestampMs >= window.startMs && record.timestampMs <= window.endMs,
          );
          if (exactMatches.length === 1) {
            matched = exactMatches[0];
          } else if (exactMatches.length > 1) {
            unattributedRecordCount += 1;
            continue;
          }
        }

        // Priority 3: Preceding turn post-end / post-cancel flush BEFORE granting pre-start slack
        // to a future turn (up to 60s for cancelled/interrupted/failed, 10s for normal turns),
        // strictly before the subsequent turn on this provider thread starts.
        if (matched === undefined) {
          const postEndMatches = turnsForThread.filter((window, index) => {
            const isTerminalAbort =
              window.attemptStatus === "cancelled" ||
              window.attemptStatus === "interrupted" ||
              window.attemptStatus === "failed";
            const maxFlushMs = isTerminalAbort ? 60_000 : 10_000;
            if (
              record.timestampMs <= window.endMs ||
              record.timestampMs > window.endMs + maxFlushMs
            ) {
              return false;
            }
            const nextWindow = turnsForThread[index + 1];
            return nextWindow === undefined || record.timestampMs < nextWindow.startMs;
          });
          if (postEndMatches.length === 1) {
            matched = postEndMatches[0];
          } else if (postEndMatches.length > 1) {
            unattributedRecordCount += 1;
            continue;
          }
        }

        // Priority 4: Modest pre-start clock-skew slack ONLY when no preceding post-end flush matched.
        if (matched === undefined) {
          const preStartMatches = turnsForThread.filter(
            (window) =>
              record.timestampMs >= window.startMs - 2_000 && record.timestampMs < window.startMs,
          );
          if (preStartMatches.length === 1) {
            matched = preStartMatches[0];
          } else if (preStartMatches.length > 1) {
            unattributedRecordCount += 1;
            continue;
          }
        }

        if (matched === undefined) {
          unattributedRecordCount += 1;
          continue;
        }

        const bucket = matchedRecordsByAttemptId.get(matched.attemptId);
        if (bucket) {
          bucket.push(record);
        } else {
          matchedRecordsByAttemptId.set(matched.attemptId, [record]);
        }

        if (isNonSyntheticModel(record.model)) {
          lateUsageByAttemptId.set(matched.attemptId, {
            model: record.model,
            observedAt: IsoDateTime.make(
              DateTime.formatIso(DateTime.makeUnsafe(record.timestampMs)),
            ),
          });
        }
      }
    }
  }

  // Group all family runs by top-level `coordinatorTaskId`. Legacy runs without a task ID remain
  // cleanly separated under `thread:${rootThreadId}` (`coverageScope: "thread_level"`).
  const legacyTaskId = `thread:${rootThreadId}`;
  const runsByTaskId = new Map<string, Array<IndexedRunRef>>();
  const reviewAttemptsByTaskId = new Map<
    string,
    Array<{
      readonly thread: FamilyThreadAccountingRecords["thread"];
      readonly attempt: NonNullable<
        NonNullable<OrchestrationV2AppThread["coordinatorMode"]>["reviewAttempts"]
      >[number];
    }>
  >();
  const coverageByTaskId = new Map<string, TaskAccountingCoverageScope>();

  for (const entry of familyThreads) {
    const isRootThread = entry.thread.id === rootThreadId;
    for (const run of entry.runs) {
      if (
        input.filterRunId !== undefined &&
        input.filterRunId !== null &&
        run.id !== input.filterRunId
      ) {
        continue;
      }
      const explicitTaskId =
        run.coordinatorTaskId ?? inferredTaskIdByThreadId.get(entry.thread.id) ?? null;
      const taskId = explicitTaskId ?? legacyTaskId;
      const coverage: TaskAccountingCoverageScope = explicitTaskId ? "task" : "thread_level";
      const list = runsByTaskId.get(taskId);
      const ref: IndexedRunRef = { thread: entry.thread, entry, run, isRootThread };
      if (list) {
        list.push(ref);
      } else {
        runsByTaskId.set(taskId, [ref]);
        coverageByTaskId.set(taskId, coverage);
      }
    }
    for (const reviewAttempt of entry.thread.coordinatorMode?.reviewAttempts ?? []) {
      if (
        input.filterRunId !== undefined &&
        input.filterRunId !== null &&
        reviewAttempt.runId !== input.filterRunId
      ) {
        continue;
      }
      const taskId = reviewAttempt.taskId;
      const bucket = reviewAttemptsByTaskId.get(taskId);
      const item = { thread: entry.thread, attempt: reviewAttempt };
      if (bucket) {
        bucket.push(item);
      } else {
        reviewAttemptsByTaskId.set(taskId, [item]);
      }
      if (!coverageByTaskId.has(taskId)) {
        coverageByTaskId.set(taskId, "task");
      }
    }
  }

  // Filter to requested taskId if specified.
  const allTaskIds = new Set<string>([...runsByTaskId.keys(), ...reviewAttemptsByTaskId.keys()]);
  const taskIdsToBuild = [...allTaskIds].filter(
    (taskId) => input.filterTaskId === undefined || taskId === input.filterTaskId,
  );

  const taskLedgers: Array<TaskAccountingLedger> = [];

  for (const taskId of taskIdsToBuild) {
    const taskRuns = runsByTaskId.get(taskId) ?? [];
    const taskReviewAttempts = reviewAttemptsByTaskId.get(taskId) ?? [];
    if (taskRuns.length === 0 && taskReviewAttempts.length === 0) continue;

    const coverageScope = coverageByTaskId.get(taskId) ?? "thread_level";
    const routesUsed = new Set<CoordinatorExecutionRoute>();
    const observations: Array<TaskUsageObservationInput> = [];
    const timelineSpans: Array<TimelinePhaseSpanInput> = [];
    const subscriptionShareMap = new Map<string, SubscriptionShareObservationInput>();
    const childThreadIds = new Set<ThreadId>();
    const modelSwitchKeys = new Set<string>();

    let receivedAtMs: number | null = null;
    let endedAtMs: number | null = null;
    let reworkCount = 0;
    let taskTitle: string | null = null;

    // Sort runs chronologically so title and model switch counts are deterministic.
    const orderedTaskRuns = [...taskRuns].sort(
      (left, right) =>
        DateTime.toEpochMillis(left.run.requestedAt) -
        DateTime.toEpochMillis(right.run.requestedAt),
    );

    let previousModelKey: string | null = null;
    let previousRootSpanId: string | null = null;
    const lastSpanIdByThreadId = new Map<ThreadId, string>();
    const spansByRunId = new Map<
      RunId,
      Array<{ readonly id: string; readonly startedAtMs: number; readonly endedAtMs: number }>
    >();
    const completedChildSpans: Array<{ readonly spanId: string; readonly endedAtMs: number }> = [];

    const findParentSpanAtTimestamp = (
      parentRunId: RunId | undefined,
      timestampMs: number,
    ): string | null => {
      if (parentRunId !== undefined) {
        const parentSpans = spansByRunId.get(parentRunId);
        if (parentSpans && parentSpans.length > 0) {
          // Prefer the parent span active at the child's spawn timestamp; otherwise the latest span
          // that started before or at the child's start (falling back to the earliest span).
          const covering = parentSpans.find(
            (span) => span.startedAtMs <= timestampMs && timestampMs <= span.endedAtMs,
          );
          if (covering !== undefined) return covering.id;
          const preceding = [...parentSpans]
            .reverse()
            .find((span) => span.startedAtMs <= timestampMs);
          return (preceding ?? parentSpans[0]!).id;
        }
      }
      return previousRootSpanId;
    };

    for (const { thread, entry, run, isRootThread } of orderedTaskRuns) {
      if (!isRootThread) {
        childThreadIds.add(thread.id);
      }
      if (run.coordinatorRoute !== undefined) {
        routesUsed.add(run.coordinatorRoute);
      }
      if (taskTitle === null && isRootThread && entry.messages) {
        const triggerMessage = entry.messages.find(
          (message) => message.runId === run.id && message.role === "user",
        );
        taskTitle = summarizeTitle(triggerMessage?.text) ?? summarizeTitle(thread.title);
      }

      const runRequestedMs = DateTime.toEpochMillis(run.requestedAt);
      const runStartMs = DateTime.toEpochMillis(
        run.workStartedAt ?? run.startedAt ?? run.requestedAt,
      );
      const runEndMs = run.completedAt ? DateTime.toEpochMillis(run.completedAt) : nowMs;
      if (receivedAtMs === null || runRequestedMs < receivedAtMs) {
        receivedAtMs = runRequestedMs;
      }
      if (run.completedAt !== null) {
        const completedMs = DateTime.toEpochMillis(run.completedAt);
        if (endedAtMs === null || completedMs > endedAtMs) {
          endedAtMs = completedMs;
        }
      }

      // Compute human-wait and active-model spans with real dependency edges so sequential
      // phases accumulate along the critical path while parallel child branches take max.
      const nodeRunIds = new Map(entry.nodes.map((node) => [node.id, node.runId] as const));
      const waitSpans: Array<{
        readonly start: number;
        readonly end: number;
        readonly id: string;
      }> = [];
      for (const request of entry.runtimeRequests) {
        if (nodeRunIds.get(request.nodeId) !== run.id) continue;
        const start = Math.max(runStartMs, DateTime.toEpochMillis(request.createdAt));
        const end = Math.min(
          runEndMs,
          request.resolvedAt ? DateTime.toEpochMillis(request.resolvedAt) : nowMs,
        );
        if (end > start) {
          waitSpans.push({ id: `wait:${request.id}`, start, end });
        }
      }

      waitSpans.sort((left, right) => left.start - right.start);
      let cursor = runStartMs;
      let segmentIndex = 0;
      const spawningParentRunId = !isRootThread
        ? parentRunIdByChildThreadId.get(thread.id)
        : undefined;
      const initialDeps: Array<string> = [];
      if (isRootThread) {
        if (previousRootSpanId !== null) initialDeps.push(previousRootSpanId);
        for (const childSpan of completedChildSpans) {
          if (childSpan.endedAtMs <= runStartMs) {
            initialDeps.push(childSpan.spanId);
          }
        }
      } else {
        const existingChildSpan = lastSpanIdByThreadId.get(thread.id);
        if (existingChildSpan !== undefined) {
          initialDeps.push(existingChildSpan);
        } else {
          const parentSpan = findParentSpanAtTimestamp(spawningParentRunId, runStartMs);
          if (parentSpan !== null) initialDeps.push(parentSpan);
        }
      }

      let prevSpanInRun: string | null = null;
      let firstSpanInRun = true;
      const emittedRunSpans: Array<{
        readonly id: string;
        readonly startedAtMs: number;
        readonly endedAtMs: number;
      }> = [];

      const pushChainedSpan = (
        span: Omit<TimelinePhaseSpanInput, "parentSpanId" | "dependsOn">,
      ) => {
        if (firstSpanInRun) {
          timelineSpans.push({
            ...span,
            ...(initialDeps.length === 1
              ? { parentSpanId: initialDeps[0]! }
              : initialDeps.length > 1
                ? { dependsOn: [...new Set(initialDeps)] }
                : {}),
          });
          firstSpanInRun = false;
        } else {
          timelineSpans.push({
            ...span,
            ...(prevSpanInRun === null ? {} : { parentSpanId: prevSpanInRun }),
          });
        }
        emittedRunSpans.push({
          id: span.id,
          startedAtMs: span.startedAtMs,
          endedAtMs: span.endedAtMs,
        });
        prevSpanInRun = span.id;
      };

      for (const wait of waitSpans) {
        if (wait.start > cursor) {
          pushChainedSpan({
            id: `active:${run.id}:${segmentIndex++}`,
            startedAtMs: cursor,
            endedAtMs: wait.start,
            kind: "active_model",
          });
        }
        pushChainedSpan({
          id: wait.id,
          startedAtMs: wait.start,
          endedAtMs: wait.end,
          kind: "human_wait",
        });
        cursor = Math.max(cursor, wait.end);
      }
      if (cursor < runEndMs) {
        pushChainedSpan({
          id: `active:${run.id}:${segmentIndex}`,
          startedAtMs: cursor,
          endedAtMs: runEndMs,
          kind: "active_model",
        });
      }
      if (prevSpanInRun !== null) {
        lastSpanIdByThreadId.set(thread.id, prevSpanInRun);
        spansByRunId.set(run.id, emittedRunSpans);
        if (isRootThread) {
          previousRootSpanId = prevSpanInRun;
        } else {
          completedChildSpans.push({ spanId: prevSpanInRun, endedAtMs: runEndMs });
        }
      }

      const runAttempts = entry.attempts
        .filter((attempt) => attempt.runId === run.id)
        .sort((left, right) => left.attemptOrdinal - right.attemptOrdinal);

      // Count each rework attempt once (avoid double-counting a failed attempt plus its retry).
      const failedOrInterruptedAttempts = runAttempts.filter(
        (attempt) => attempt.status === "failed" || attempt.status === "interrupted",
      ).length;
      reworkCount += Math.max(Math.max(0, runAttempts.length - 1), failedOrInterruptedAttempts);

      const evidenceList = collectRunAttemptEvidence({
        run,
        attempts: runAttempts,
        providerTurns: entry.providerTurns,
        lateUsageByAttemptId,
        modelAliases: input.modelAliases,
        providers,
      });
      const evidenceByAttemptId = new Map(
        evidenceList.map((evidence) => [evidence.attemptId, evidence] as const),
      );

      for (const attempt of runAttempts) {
        const evidence = evidenceByAttemptId.get(attempt.id);
        const dispatchedTarget =
          evidence?.dispatchedTarget ?? attempt.dispatchedTarget ?? run.modelSelection;
        const modelKey = `${dispatchedTarget.instanceId}:${dispatchedTarget.model}`;
        if (previousModelKey !== null && previousModelKey !== modelKey) {
          modelSwitchKeys.add(`${run.id}:${attempt.id}:${modelKey}`);
        }
        previousModelKey = modelKey;

        const attemptStartMs = attempt.startedAt
          ? DateTime.toEpochMillis(attempt.startedAt)
          : runStartMs;
        const attemptEndMs = attempt.completedAt
          ? DateTime.toEpochMillis(attempt.completedAt)
          : run.completedAt
            ? DateTime.toEpochMillis(run.completedAt)
            : null;
        const stepKind = inferStepKind(run, isRootThread);
        const matchedRecords = matchedRecordsByAttemptId.get(attempt.id) ?? [];

        // Record short-window provider usage limits on subscription providers without multiplying monthly bills.
        const provider = providerByInstanceId.get(dispatchedTarget.instanceId);
        if (provider?.usageLimits) {
          const matchedPlan = findMatchingPlanForInstance(
            dispatchedTarget.instanceId,
            billingPlansList,
            attemptStartMs,
          );
          const accountId =
            matchedPlan?.billingAccountId ??
            provider.auth.email ??
            `${dispatchedTarget.instanceId}`;
          for (const window of provider.usageLimits.windows) {
            const windowKind = classifyProviderWindowKind(window);
            const shareKey = `${accountId}\0${window.id}`;
            if (!subscriptionShareMap.has(shareKey)) {
              subscriptionShareMap.set(shareKey, {
                billingAccountId: accountId,
                planRecordId: matchedPlan?.planRecordId ?? null,
                windowKind,
                windowLabel: window.label,
                observedWindowDeltaPercent: null,
                attributableCycleShare: null,
              });
            }
          }
        }

        if (matchedRecords.length > 0) {
          // Aggregate deduplicated transcript records per observed model within this attempt.
          const groupedByModel = new Map<
            string,
            {
              readonly observedRaw: string | null;
              readonly billingProvider: string | undefined;
              uncachedInputTokens: number;
              cachedInputTokens: number;
              cacheCreationTokens: number;
              cacheCreation1hTokens: number;
              outputTokens: number;
              reasoningTokens: number;
              reportedCostUsd: number | null;
              publicApiEquivalentUsd: number | null;
              firstTimestampMs: number;
              lastTimestampMs: number;
              firstDedupeKey: string | null;
            }
          >();

          for (const record of matchedRecords) {
            const rawModel = isNonSyntheticModel(record.model) ? record.model.trim() : null;
            const groupKey = `${rawModel ?? "__unknown__"}\0${record.billingProvider ?? ""}`;
            const publicUsd = priceTranscriptRecordPublicUsd({
              record,
              rateTable: input.rateTable,
              priceOverrides: input.priceOverrides,
              modelAliases: input.modelAliases,
              ...(input.providerRateModel === undefined
                ? {}
                : { providerRateModel: input.providerRateModel }),
            });
            const existing = groupedByModel.get(groupKey);
            if (existing) {
              existing.uncachedInputTokens += record.totals.uncachedInputTokens;
              existing.cachedInputTokens += record.totals.cachedInputTokens;
              existing.cacheCreationTokens += record.totals.cacheCreationTokens;
              existing.cacheCreation1hTokens += record.cacheCreation1hTokens ?? 0;
              existing.outputTokens += record.totals.outputTokens;
              existing.reasoningTokens += record.totals.reasoningTokens;
              if (record.reportedCostUsd !== null && Number.isFinite(record.reportedCostUsd)) {
                existing.reportedCostUsd = (existing.reportedCostUsd ?? 0) + record.reportedCostUsd;
              }
              if (publicUsd !== null) {
                existing.publicApiEquivalentUsd =
                  (existing.publicApiEquivalentUsd ?? 0) + publicUsd;
              }
              existing.firstTimestampMs = Math.min(existing.firstTimestampMs, record.timestampMs);
              existing.lastTimestampMs = Math.max(existing.lastTimestampMs, record.timestampMs);
            } else {
              groupedByModel.set(groupKey, {
                observedRaw: rawModel,
                billingProvider: record.billingProvider,
                uncachedInputTokens: record.totals.uncachedInputTokens,
                cachedInputTokens: record.totals.cachedInputTokens,
                cacheCreationTokens: record.totals.cacheCreationTokens,
                cacheCreation1hTokens: record.cacheCreation1hTokens ?? 0,
                outputTokens: record.totals.outputTokens,
                reasoningTokens: record.totals.reasoningTokens,
                reportedCostUsd:
                  record.reportedCostUsd !== null && Number.isFinite(record.reportedCostUsd)
                    ? record.reportedCostUsd
                    : null,
                publicApiEquivalentUsd: publicUsd,
                firstTimestampMs: record.timestampMs,
                lastTimestampMs: record.timestampMs,
                firstDedupeKey: record.dedupeKey,
              });
            }
          }

          let groupIndex = 0;
          for (const group of groupedByModel.values()) {
            // Canonicalize each group's OWN observed model rather than letting an attempt-wide
            // backfill overwrite a distinct model group in the same attempt.
            const observedModel =
              group.observedRaw !== null
                ? canonicalizeObservedModel(group.observedRaw, {
                    providerInstanceId: dispatchedTarget.instanceId,
                    modelAliases: input.modelAliases,
                    providers,
                  }).canonicalModel
                : (evidence?.observedModel ?? null);
            const billing = resolveAttemptBillingContext({
              providerInstanceId: dispatchedTarget.instanceId,
              model: observedModel ?? dispatchedTarget.model,
              billingProvider: group.billingProvider,
              reportedCostUsd: group.reportedCostUsd,
              timestampMs: group.firstTimestampMs,
              settings,
              providerByInstanceId,
            });
            const reportedCost: CurrencyAmount | null =
              group.reportedCostUsd !== null
                ? { currency: "USD" as CurrencyCode, amount: group.reportedCostUsd }
                : null;
            const canonicalDispatched = canonicalizeObservedModel(dispatchedTarget.model, {
              providerInstanceId: dispatchedTarget.instanceId,
              modelAliases: input.modelAliases,
              providers,
            }).canonicalModel;
            // Reuse invocation-time frozen tier/rate snapshot only when observed model matches dispatched
            // canonical model and the snapshot itself was captured against that canonical identity.
            const observedMatchesDispatched =
              observedModel !== null &&
              observedModel.toLowerCase() === canonicalDispatched.toLowerCase();
            const observedMismatch = observedModel !== null && !observedMatchesDispatched;
            const snapshotMatchesCanonical =
              attempt.canonicalModelAtInvocation !== undefined
                ? attempt.canonicalModelAtInvocation.toLowerCase() ===
                  canonicalDispatched.toLowerCase()
                : dispatchedTarget.model.toLowerCase() === canonicalDispatched.toLowerCase();
            const canUseFrozenTier = observedMatchesDispatched && snapshotMatchesCanonical;
            const canUseFrozenRate = !observedMismatch && snapshotMatchesCanonical;
            // Request-specific API billing evidence (reportedCost > 0 or API billingProvider) takes
            // precedence over plan-membership subscription inference captured at invocation time.
            const canUseFrozenBilling =
              !observedMismatch &&
              attempt.billingModeAtInvocation !== undefined &&
              attempt.billingModeAtInvocation !== "unknown" &&
              !(
                billing.explicitApiEvidence &&
                attempt.billingModeAtInvocation === "subscription" &&
                attempt.billingModeSourceAtInvocation !== "profile"
              );
            observations.push({
              id: `${attempt.id}:tx:${groupIndex++}`,
              ...(input.environmentId === undefined ? {} : { environmentId: input.environmentId }),
              taskId,
              parentTaskId: isRootThread ? null : taskId,
              threadId: thread.id,
              runId: run.id,
              attemptId: attempt.id,
              stageId: run.coordinatorStageId ?? null,
              stepKind,
              providerInstanceId: dispatchedTarget.instanceId,
              dispatchedModel: dispatchedTarget.model,
              observedModel,
              observedRawModel: group.observedRaw ?? evidence?.observedRawModel ?? null,
              observationSource:
                group.observedRaw !== null
                  ? evidence?.observationSource === "late_usage_backfill"
                    ? "late_usage_backfill"
                    : "provider_usage_record"
                  : (evidence?.observationSource ?? "unknown"),
              ...(canUseFrozenTier && attempt.tierClassAtInvocation !== undefined
                ? { tierClassAtInvocation: attempt.tierClassAtInvocation }
                : {}),
              billingMode: canUseFrozenBilling
                ? attempt.billingModeAtInvocation!
                : billing.billingMode,
              billingModeSource: canUseFrozenBilling
                ? (attempt.billingModeSourceAtInvocation ?? "unknown")
                : billing.billingModeSource,
              billingAccountId:
                (canUseFrozenBilling ? attempt.billingAccountIdAtInvocation : undefined) ??
                billing.billingAccountId,
              ...(canUseFrozenRate && attempt.connectionRateSnapshot !== undefined
                ? { connectionRateSnapshot: attempt.connectionRateSnapshot }
                : canUseFrozenRate && attempt.rateUnavailableAtInvocation === true
                  ? { rateUnavailableAtInvocation: true }
                  : {}),
              nativeRequestId: group.firstDedupeKey,
              dedupeKey: `${attempt.id}:${group.observedRaw ?? "unknown"}:${group.billingProvider ?? ""}`,
              tokens: {
                uncachedInputTokens: group.uncachedInputTokens,
                cachedInputTokens: group.cachedInputTokens,
                cacheCreationTokens: group.cacheCreationTokens,
                cacheCreation1hTokens: group.cacheCreation1hTokens,
                outputTokens: group.outputTokens,
                reasoningTokens: group.reasoningTokens,
              },
              reportedCost,
              publicApiEquivalentUsd: group.publicApiEquivalentUsd,
              startedAtMs: attemptStartMs,
              completedAtMs: attemptEndMs ?? group.lastTimestampMs,
              status: attempt.status,
              ...(evidence === undefined ? {} : { evidence }),
            });
          }
          continue;
        }

        // Fallback to runtime `providerTurn.turnTokenUsage` when native transcript records are absent.
        // Still emits a 0-token attempt observation when neither source exists so failures/retries remain visible.
        const attemptTurns = entry.providerTurns.filter((turn) => turn.runAttemptId === attempt.id);
        let totalInput = 0;
        let cachedInput = 0;
        let cacheWrite = 0;
        let outputTokens = 0;
        let reasoningTokens = 0;
        let hasTurnTokens = false;

        for (const turn of attemptTurns) {
          const usage = turn.turnTokenUsage;
          if (!usage || usage.usageStatus === "unavailable") continue;
          hasTurnTokens = true;
          totalInput += usage.inputTokens ?? 0;
          cachedInput += usage.cachedInputTokens ?? 0;
          cacheWrite += usage.cacheCreationTokens ?? 0;
          outputTokens += usage.outputTokens ?? 0;
          reasoningTokens += usage.reasoningTokens ?? 0;
        }

        const fallbackTokens: RawTokenInput = hasTurnTokens
          ? {
              totalInputTokens: totalInput,
              cachedInputTokens: cachedInput,
              cacheCreationTokens: cacheWrite,
              outputTokens,
              reasoningTokens,
              inputIncludesCacheRead: true,
              inputIncludesCacheWrite: true,
            }
          : {};

        const observedModel = evidence?.observedModel ?? null;
        const billing = resolveAttemptBillingContext({
          providerInstanceId: dispatchedTarget.instanceId,
          model: observedModel ?? dispatchedTarget.model,
          timestampMs: attemptStartMs,
          settings,
          providerByInstanceId,
        });
        const usageProvider = usageProviderForDriver(
          provider?.driver ?? dispatchedTarget.instanceId,
        );
        const publicApiEquivalentUsd =
          hasTurnTokens && (observedModel ?? dispatchedTarget.model).length > 0
            ? priceFallbackTokensPublicUsd({
                usageProvider,
                model: observedModel ?? dispatchedTarget.model,
                tokens: fallbackTokens,
                timestampMs: attemptStartMs,
                rateTable: input.rateTable,
                priceOverrides: input.priceOverrides,
                modelAliases: input.modelAliases,
                ...(input.providerRateModel === undefined
                  ? {}
                  : { providerRateModel: input.providerRateModel }),
              })
            : null;

        const canonicalDispatchedFallback = canonicalizeObservedModel(dispatchedTarget.model, {
          providerInstanceId: dispatchedTarget.instanceId,
          modelAliases: input.modelAliases,
          providers,
        }).canonicalModel;
        const observedMatchesDispatchedFallback =
          observedModel !== null &&
          observedModel.toLowerCase() === canonicalDispatchedFallback.toLowerCase();
        const observedMismatchFallback =
          observedModel !== null && !observedMatchesDispatchedFallback;
        const snapshotMatchesCanonicalFallback =
          attempt.canonicalModelAtInvocation !== undefined
            ? attempt.canonicalModelAtInvocation.toLowerCase() ===
              canonicalDispatchedFallback.toLowerCase()
            : dispatchedTarget.model.toLowerCase() === canonicalDispatchedFallback.toLowerCase();
        const canUseFrozenTierFallback =
          observedMatchesDispatchedFallback && snapshotMatchesCanonicalFallback;
        const canUseFrozenRateFallback =
          !observedMismatchFallback && snapshotMatchesCanonicalFallback;
        const canUseFrozenBillingFallback =
          !observedMismatchFallback &&
          attempt.billingModeAtInvocation !== undefined &&
          attempt.billingModeAtInvocation !== "unknown";

        observations.push({
          id: `${attempt.id}:turn`,
          ...(input.environmentId === undefined ? {} : { environmentId: input.environmentId }),
          taskId,
          parentTaskId: isRootThread ? null : taskId,
          threadId: thread.id,
          runId: run.id,
          attemptId: attempt.id,
          stageId: run.coordinatorStageId ?? null,
          stepKind,
          providerInstanceId: dispatchedTarget.instanceId,
          dispatchedModel: dispatchedTarget.model,
          observedModel,
          observedRawModel: evidence?.observedRawModel ?? null,
          observationSource: evidence?.observationSource ?? "unknown",
          ...(canUseFrozenTierFallback && attempt.tierClassAtInvocation !== undefined
            ? { tierClassAtInvocation: attempt.tierClassAtInvocation }
            : {}),
          billingMode: canUseFrozenBillingFallback
            ? attempt.billingModeAtInvocation!
            : billing.billingMode,
          billingModeSource: canUseFrozenBillingFallback
            ? (attempt.billingModeSourceAtInvocation ?? "unknown")
            : billing.billingModeSource,
          billingAccountId:
            (canUseFrozenBillingFallback ? attempt.billingAccountIdAtInvocation : undefined) ??
            billing.billingAccountId,
          ...(canUseFrozenRateFallback && attempt.connectionRateSnapshot !== undefined
            ? { connectionRateSnapshot: attempt.connectionRateSnapshot }
            : canUseFrozenRateFallback && attempt.rateUnavailableAtInvocation === true
              ? { rateUnavailableAtInvocation: true }
              : {}),
          nativeRequestId: null,
          dedupeKey: `${attempt.id}:turn`,
          tokens: fallbackTokens,
          reportedCost: null,
          publicApiEquivalentUsd,
          startedAtMs: attemptStartMs,
          completedAtMs: attemptEndMs,
          status: attempt.status,
          ...(evidence === undefined ? {} : { evidence }),
        });
      }
    }

    // Emit host-observed isolated single-pass review attempts (including billed failures and retries)
    // once per distinct `attemptId` while preserving invocation-time snapshots and leaving unavailable fields unknown.
    for (const { thread, attempt: reviewAttempt } of taskReviewAttempts) {
      const startMs = Date.parse(reviewAttempt.startedAt);
      const endMs = reviewAttempt.completedAt ? Date.parse(reviewAttempt.completedAt) : null;
      if (Number.isFinite(startMs) && (receivedAtMs === null || startMs < receivedAtMs)) {
        receivedAtMs = startMs;
      }
      if (endMs !== null && Number.isFinite(endMs) && (endedAtMs === null || endMs > endedAtMs)) {
        endedAtMs = endMs;
      }
      if (reviewAttempt.status === "failed" || reviewAttempt.status === "interrupted") {
        reworkCount += 1;
      }
      const canonicalObserved =
        reviewAttempt.observedModel !== null
          ? canonicalizeObservedModel(reviewAttempt.observedModel, {
              providerInstanceId: reviewAttempt.providerInstanceId,
              modelAliases: input.modelAliases,
              providers,
            }).canonicalModel
          : null;
      const canonicalDispatchedReview = canonicalizeObservedModel(
        reviewAttempt.dispatchedTarget.model,
        {
          providerInstanceId: reviewAttempt.providerInstanceId,
          modelAliases: input.modelAliases,
          providers,
        },
      ).canonicalModel;
      const reportedCostUsdReview =
        reviewAttempt.usage?.reportedCostUsd != null &&
        Number.isFinite(reviewAttempt.usage.reportedCostUsd)
          ? reviewAttempt.usage.reportedCostUsd
          : null;
      const billing = resolveAttemptBillingContext({
        providerInstanceId: reviewAttempt.providerInstanceId,
        model: canonicalObserved ?? reviewAttempt.dispatchedTarget.model,
        reportedCostUsd: reportedCostUsdReview,
        timestampMs: Number.isFinite(startMs) ? startMs : null,
        settings,
        providerByInstanceId,
      });
      const rawTokens: RawTokenInput =
        reviewAttempt.usageAvailable && reviewAttempt.usage !== null
          ? {
              uncachedInputTokens: reviewAttempt.usage.uncachedInputTokens,
              cachedInputTokens: reviewAttempt.usage.cachedInputTokens,
              cacheCreationTokens: reviewAttempt.usage.cacheCreationTokens,
              outputTokens: reviewAttempt.usage.outputTokens,
              reasoningTokens: reviewAttempt.usage.reasoningTokens,
            }
          : {};
      const reportedCost: CurrencyAmount | null =
        reportedCostUsdReview !== null
          ? { currency: "USD" as CurrencyCode, amount: reportedCostUsdReview }
          : null;
      const textGenConfig = settings.textGenerators[reviewAttempt.providerInstanceId];
      const usageProvider =
        textGenConfig?.kind === "anthropic"
          ? "claude"
          : textGenConfig?.kind === "openaiCompatible"
            ? "codex"
            : usageProviderForDriver(
                providerByInstanceId.get(reviewAttempt.providerInstanceId)?.driver ??
                  reviewAttempt.providerInstanceId,
              );
      const publicApiEquivalentUsd =
        reviewAttempt.usageAvailable && canonicalObserved !== null
          ? priceFallbackTokensPublicUsd({
              usageProvider,
              model: canonicalObserved,
              tokens: rawTokens,
              timestampMs: Number.isFinite(startMs) ? startMs : null,
              rateTable: input.rateTable,
              priceOverrides: input.priceOverrides,
              modelAliases: input.modelAliases,
              ...(input.providerRateModel === undefined
                ? {}
                : { providerRateModel: input.providerRateModel }),
            })
          : null;
      const observedMatchesReviewDispatched =
        canonicalObserved !== null &&
        canonicalObserved.toLowerCase() === canonicalDispatchedReview.toLowerCase();
      const observedMismatchReview = canonicalObserved !== null && !observedMatchesReviewDispatched;
      const reviewSnapshotMatchesCanonical =
        reviewAttempt.canonicalModelAtInvocation !== undefined
          ? reviewAttempt.canonicalModelAtInvocation.toLowerCase() ===
            canonicalDispatchedReview.toLowerCase()
          : reviewAttempt.dispatchedTarget.model.toLowerCase() ===
            canonicalDispatchedReview.toLowerCase();
      const canUseFrozenReviewTier =
        observedMatchesReviewDispatched && reviewSnapshotMatchesCanonical;
      const canUseFrozenReviewRate = !observedMismatchReview && reviewSnapshotMatchesCanonical;
      const canUseFrozenReviewBilling =
        !observedMismatchReview &&
        reviewAttempt.billingModeAtInvocation !== undefined &&
        reviewAttempt.billingModeAtInvocation !== "unknown" &&
        !(
          billing.explicitApiEvidence &&
          reviewAttempt.billingModeAtInvocation === "subscription" &&
          reviewAttempt.billingModeSourceAtInvocation !== "profile"
        );
      const mismatchDetected =
        canonicalObserved !== null &&
        canonicalObserved.toLowerCase() !== canonicalDispatchedReview.toLowerCase();
      observations.push({
        id: `review-attempt:${reviewAttempt.attemptId}`,
        ...(input.environmentId === undefined ? {} : { environmentId: input.environmentId }),
        taskId,
        parentTaskId: thread.id === rootThreadId ? null : taskId,
        threadId: thread.id,
        runId: (reviewAttempt.runId ?? `run:review:${reviewAttempt.attemptId}`) as RunId,
        attemptId: reviewAttempt.attemptId,
        stageId: `review:${reviewAttempt.stage}`,
        stepKind: reviewAttempt.stage === "design" ? "review_plan" : "review_delivery",
        providerInstanceId: reviewAttempt.providerInstanceId,
        dispatchedModel: reviewAttempt.dispatchedTarget.model,
        observedModel: canonicalObserved,
        observedRawModel: reviewAttempt.observedRawModel,
        observationSource: reviewAttempt.observationSource,
        ...(canUseFrozenReviewTier && reviewAttempt.tierClassAtInvocation !== undefined
          ? { tierClassAtInvocation: reviewAttempt.tierClassAtInvocation }
          : {}),
        billingMode: canUseFrozenReviewBilling
          ? reviewAttempt.billingModeAtInvocation!
          : billing.billingMode === "unknown" && textGenConfig !== undefined
            ? "pay_as_you_go"
            : billing.billingMode,
        billingModeSource: canUseFrozenReviewBilling
          ? (reviewAttempt.billingModeSourceAtInvocation ?? "unknown")
          : billing.billingModeSource,
        billingAccountId:
          (canUseFrozenReviewBilling ? reviewAttempt.billingAccountIdAtInvocation : undefined) ??
          billing.billingAccountId,
        ...(canUseFrozenReviewRate && reviewAttempt.connectionRateSnapshot !== undefined
          ? { connectionRateSnapshot: reviewAttempt.connectionRateSnapshot }
          : canUseFrozenReviewRate && reviewAttempt.rateUnavailableAtInvocation === true
            ? { rateUnavailableAtInvocation: true }
            : {}),
        nativeRequestId: reviewAttempt.providerRequestId,
        dedupeKey: `review-attempt:${reviewAttempt.attemptId}`,
        tokens: rawTokens,
        reportedCost,
        publicApiEquivalentUsd,
        startedAtMs: Number.isFinite(startMs) ? startMs : null,
        completedAtMs: endMs !== null && Number.isFinite(endMs) ? endMs : null,
        status: reviewAttempt.status,
        evidence: {
          attemptId: reviewAttempt.attemptId,
          attemptOrdinal: reviewAttempt.attemptOrdinal,
          ...(reviewAttempt.runId ? { runId: reviewAttempt.runId } : {}),
          stageId: `review:${reviewAttempt.stage}`,
          taskId,
          expectedTarget: reviewAttempt.requestedBinding,
          expectedSource: "review_only",
          dispatchedTarget: reviewAttempt.dispatchedTarget,
          dispatchedAt: reviewAttempt.startedAt,
          observedModel: canonicalObserved,
          observedRawModel: reviewAttempt.observedRawModel,
          observedCanonicalModel: canonicalObserved,
          observationSource: reviewAttempt.observationSource,
          observedAt: reviewAttempt.completedAt,
          mismatchDetected,
          ...(mismatchDetected
            ? {
                mismatchDetail: `Dispatched ${reviewAttempt.dispatchedTarget.model} but observed ${canonicalObserved}.`,
              }
            : {}),
          status: reviewAttempt.status,
        },
      });
    }

    const terminalState = inferTerminalState(orderedTaskRuns);
    const taskPartialReasons: Array<string> = [...(input.partialCoverageReasons ?? [])];
    if (unattributedRecordCount > 0) {
      taskPartialReasons.push("unattributed_ambiguous_native_usage");
    }
    const ledger = buildTaskAccountingLedger({
      taskId,
      rootThreadId,
      title:
        taskTitle ??
        (coverageScope === "thread_level" ? summarizeTitle(rootEntry?.thread.title) : null),
      strategy:
        coverageScope === "task" && rootEntry?.thread.coordinatorMode?.activeTaskId === taskId
          ? rootStrategy
          : null,
      routesUsed: [...routesUsed],
      coverageScope,
      observations,
      modelProfiles: settings.coordinatorModelProfiles,
      billingPlans: billingPlansList,
      subscriptionShares: [...subscriptionShareMap.values()],
      receivedAtMs,
      finalAcceptedAtMs:
        terminalState === "completed" || terminalState === "accepted" ? endedAtMs : null,
      endedAtMs: terminalState === "running" ? null : endedAtMs,
      nowMs,
      terminalState,
      timelineSpans,
      reworkCount,
      firstPassAccepted:
        terminalState === "completed" || terminalState === "accepted" ? reworkCount === 0 : null,
      subtaskCount: childThreadIds.size,
      modelSwitchCount: modelSwitchKeys.size,
      extraRoutingCallCount: 0,
      ...(taskPartialReasons.length === 0 ? {} : { partialCoverageReasons: taskPartialReasons }),
    });
    taskLedgers.push(ledger);
  }

  // Sort newest task first; keep legacy thread-level bucket at the end if present alongside tracked tasks.
  taskLedgers.sort((left, right) => {
    if (left.coverageScope !== right.coverageScope) {
      return left.coverageScope === "task" ? -1 : 1;
    }
    const leftMs = left.duration.receivedAt ? Date.parse(left.duration.receivedAt) : 0;
    const rightMs = right.duration.receivedAt ? Date.parse(right.duration.receivedAt) : 0;
    return rightMs - leftMs;
  });

  const billingPeriodActuals = buildBillingPeriodActualLedger({
    billingPlans: billingPlansList,
    taskLedgers,
  });

  const overallCoverage: TaskAccountingCoverageScope = taskLedgers.some(
    (ledger) => ledger.coverageScope === "task",
  )
    ? "task"
    : "thread_level";

  return {
    coverageScope: overallCoverage,
    tasks: taskLedgers,
    billingPeriodActuals,
  };
}

function isAggregatedUsageRecord(
  entry: UsageRecord | AggregatedUsageRecord,
): entry is AggregatedUsageRecord {
  return "record" in entry && typeof entry.record === "object" && entry.record !== null;
}

function sameConnectionRate(
  left: ConnectionModelRateSnapshot,
  right: ConnectionModelRateSnapshot,
): boolean {
  return (
    left.currency === right.currency &&
    left.inputCostPerMillionTokens === right.inputCostPerMillionTokens &&
    left.outputCostPerMillionTokens === right.outputCostPerMillionTokens &&
    (left.cacheReadCostPerMillionTokens ?? null) ===
      (right.cacheReadCostPerMillionTokens ?? null) &&
    (left.cacheWriteCostPerMillionTokens ?? null) ===
      (right.cacheWriteCostPerMillionTokens ?? null) &&
    (left.cacheWrite1hCostPerMillionTokens ?? null) ===
      (right.cacheWrite1hCostPerMillionTokens ?? null)
  );
}

/**
 * Builds Ledger 2 (Billing-Period Actual Spend) for environment-wide UsagePage views where
 * individual thread/task ledgers are not scoped. Subscription fees count once per billing cycle,
 * actual provider-reported / connection-rate API charges are fed from deduplicated final records
 * carrying source connection identity, and public API-equivalent estimates remain strictly separated.
 */
export function buildEnvironmentBillingPeriodActuals(input: {
  readonly billingPlans: ReadonlyArray<BillingCyclePlanRecord>;
  readonly buckets: ReadonlyArray<UsageBucket>;
  readonly actualChargeRecords?: ReadonlyArray<UsageRecord | AggregatedUsageRecord> | undefined;
  readonly settings?: ServerSettings | undefined;
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
}): TaskAccountingSummary {
  let publicApiEquivalentUsd = 0;
  let hasPublicApiEquivalent = false;
  for (const bucket of input.buckets) {
    if (bucket.costSource !== "unpriced" && Number.isFinite(bucket.costUsd)) {
      publicApiEquivalentUsd += bucket.costUsd;
      hasPublicApiEquivalent = true;
    }
  }

  const extraApiSpendByAccount: Array<{
    readonly billingAccountId: string;
    readonly label?: string | undefined;
    readonly amount: CurrencyAmount;
    readonly timestampMs?: number | null | undefined;
    readonly status?: "verified" | "estimated" | "unknown" | undefined;
    readonly reason?: string | undefined;
  }> = [];
  const extraUnknownReasons = new Set<string>();

  if (input.actualChargeRecords && input.actualChargeRecords.length > 0) {
    // Deduplicate by (provider, dedupeKey) while retaining merged terminal fields and source instance IDs.
    const mergedByKey = new Map<
      string,
      { record: UsageRecord; readonly instanceIds: Set<ProviderInstanceId> }
    >();
    const unkeyed: Array<{
      readonly record: UsageRecord;
      readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
    }> = [];
    for (const rawEntry of input.actualChargeRecords) {
      const record = isAggregatedUsageRecord(rawEntry) ? rawEntry.record : rawEntry;
      const entryInstanceIds = isAggregatedUsageRecord(rawEntry)
        ? (rawEntry.instanceIds ?? []).map((id) => ProviderInstanceId.make(id))
        : [];
      if (record.dedupeKey !== null) {
        const dedupeKey = `${record.provider}\0${record.dedupeKey}`;
        const existing = mergedByKey.get(dedupeKey);
        if (existing !== undefined) {
          existing.record =
            record.provider === "grok"
              ? smallestGrokCopy(existing.record, record)
              : mergeUsageCopies(existing.record, record);
          for (const id of entryInstanceIds) {
            existing.instanceIds.add(id);
          }
        } else {
          mergedByKey.set(dedupeKey, {
            record,
            instanceIds: new Set(entryInstanceIds),
          });
        }
      } else {
        unkeyed.push({ record, instanceIds: [...new Set(entryInstanceIds)] });
      }
    }
    const dedupedEntries: Array<{
      readonly record: UsageRecord;
      readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
    }> = [
      ...[...mergedByKey.values()].map((entry) => ({
        record: entry.record,
        instanceIds: [...entry.instanceIds],
      })),
      ...unkeyed,
    ];

    const profiles = Object.values(input.settings?.coordinatorModelProfiles ?? {});
    const providerDriverByInstanceId = new Map<ProviderInstanceId, string>(
      (input.providers ?? []).map((provider) => [
        provider.instanceId,
        usageProviderForDriver(provider.driver),
      ]),
    );
    const hasActiveSubscriptionPlanAt = (
      instanceId: ProviderInstanceId,
      timestampMs: number,
    ): boolean =>
      input.billingPlans.some((plan) => {
        if (!plan.providerInstanceIds.includes(instanceId)) return false;
        const start = Date.parse(plan.periodStart);
        const end = Date.parse(plan.periodEnd);
        return (
          Number.isFinite(start) &&
          Number.isFinite(end) &&
          timestampMs >= start &&
          timestampMs <= end
        );
      });

    for (const { record, instanceIds } of dedupedEntries) {
      if (
        record.reportedCostUsd !== null &&
        Number.isFinite(record.reportedCostUsd) &&
        record.reportedCostUsd > 0
      ) {
        const singleProfile =
          instanceIds.length === 1
            ? lookupProfileForAttempt(
                instanceIds[0]!,
                record.model,
                input.settings?.coordinatorModelProfiles ?? {},
              )
            : undefined;
        const billingAccountId =
          singleProfile?.billingAccountId ??
          (record.billingProvider
            ? `api:${record.provider}:${record.billingProvider}`
            : `api:${record.provider}`);
        extraApiSpendByAccount.push({
          billingAccountId,
          label: billingAccountId,
          amount: { currency: "USD" as CurrencyCode, amount: record.reportedCostUsd },
          timestampMs: record.timestampMs,
          status: "verified",
        });
        continue;
      }
      const billingHint = record.billingProvider?.toLowerCase();
      if (
        billingHint !== undefined &&
        (billingHint.includes("sub") ||
          billingHint.includes("oauth") ||
          billingHint.includes("plan"))
      ) {
        // Never price subscription-tagged transcript records via pay-as-you-go API rates.
        continue;
      }
      if (profiles.length > 0) {
        const providerMatches = (profile: CoordinatorModelProfile): boolean => {
          const driver = providerDriverByInstanceId.get(profile.providerInstanceId);
          if (driver !== undefined) {
            return driver === record.provider;
          }
          const inst = profile.providerInstanceId.toLowerCase();
          return (
            inst === record.provider ||
            inst.startsWith(`${record.provider}-`) ||
            inst.startsWith(`${record.provider}:`)
          );
        };
        const candidateInstanceIds: Array<ProviderInstanceId> =
          instanceIds.length > 0
            ? [...new Set(instanceIds)]
            : [
                ...new Set<ProviderInstanceId>([
                  ...(input.providers ?? [])
                    .filter(
                      (provider) => usageProviderForDriver(provider.driver) === record.provider,
                    )
                    .map((provider) => provider.instanceId),
                  ...profiles
                    .filter((profile) => providerMatches(profile))
                    .map((profile) => profile.providerInstanceId),
                ]),
              ];
        if (candidateInstanceIds.length === 0) continue;

        const resolutions = candidateInstanceIds.map((candidateId) => {
          const matchedProfile = lookupProfileForAttempt(
            candidateId,
            record.model,
            input.settings?.coordinatorModelProfiles ?? {},
          );
          const explicitMode =
            matchedProfile !== undefined && matchedProfile.billingMode !== "unknown"
              ? matchedProfile.billingMode
              : null;
          // Explicit pay_as_you_go / hybrid profiles remain eligible even if a plan exists;
          // subscription inference only suppresses records within the plan's active period.
          const effectiveBillingMode =
            explicitMode !== null
              ? explicitMode
              : hasActiveSubscriptionPlanAt(candidateId, record.timestampMs)
                ? "subscription"
                : "unknown";
          const effectiveRate =
            effectiveBillingMode === "subscription" ? null : (matchedProfile?.rate ?? null);
          const effectiveAccount =
            matchedProfile?.billingAccountId ??
            (matchedProfile !== undefined ? `api:${matchedProfile.providerInstanceId}` : null);
          return {
            candidateId,
            effectiveBillingMode,
            effectiveRate,
            effectiveAccount,
          };
        });

        const pricedResolutions = resolutions.filter((res) => res.effectiveRate !== null);
        if (pricedResolutions.length === 0) continue;

        let chosen: (typeof resolutions)[number] | null = null;
        if (resolutions.length === 1) {
          chosen = pricedResolutions[0]!;
        } else {
          const first = pricedResolutions[0]!;
          const allAgreeUnambiguously =
            pricedResolutions.length === resolutions.length &&
            resolutions.every(
              (res) =>
                res.effectiveRate !== null &&
                sameConnectionRate(res.effectiveRate, first.effectiveRate!) &&
                res.effectiveAccount === first.effectiveAccount,
            );
          if (allAgreeUnambiguously) {
            chosen = first;
          } else {
            // Multiple connections share this source/driver with conflicting billing modes, rates,
            // currencies, or accounts: refuse arbitrary profile-order pricing and mark unattributed.
            extraUnknownReasons.add("ambiguous_connection_rate");
            continue;
          }
        }

        if (chosen.effectiveRate !== null && chosen.effectiveAccount !== null) {
          const tokens = normalizeExclusiveTokens({
            uncachedInputTokens: record.totals.uncachedInputTokens,
            cachedInputTokens: record.totals.cachedInputTokens,
            cacheCreationTokens: record.totals.cacheCreationTokens,
            cacheCreation1hTokens: record.cacheCreation1hTokens,
            outputTokens: record.totals.outputTokens,
            reasoningTokens: record.totals.reasoningTokens,
          });
          const priced = priceFromConnectionRate(
            tokens,
            record.cacheCreation1hTokens ?? 0,
            chosen.effectiveRate,
          );
          if (priced.amount > 0) {
            extraApiSpendByAccount.push({
              billingAccountId: chosen.effectiveAccount,
              label: chosen.effectiveAccount,
              amount: priced,
              timestampMs: record.timestampMs,
              status: "estimated",
              reason: "connection_rate_estimate",
            });
          }
        }
      }
    }
  }

  const base = buildBillingPeriodActualLedger({
    billingPlans: input.billingPlans,
    taskLedgers: [],
    extraApiSpendByAccount,
    ...(extraUnknownReasons.size === 0 ? {} : { extraUnknownReasons: [...extraUnknownReasons] }),
  });

  return {
    coverageScope: "thread_level",
    tasks: [],
    billingPeriodActuals: {
      ...base,
      publicApiEquivalentUsd: hasPublicApiEquivalent
        ? Math.round(publicApiEquivalentUsd * 1_000_000) / 1_000_000
        : base.publicApiEquivalentUsd,
    },
  };
}
