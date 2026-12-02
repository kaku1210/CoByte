import {
  IsoDateTime,
  type AttemptModelEvidence,
  type BillingCyclePlanRecord,
  type BillingModeResolutionSource,
  type BillingPeriodActualItem,
  type BillingPeriodActualLedger,
  type ConnectionModelRateSnapshot,
  type CoordinatorExecutionRoute,
  type CoordinatorModelProfile,
  type CoordinatorStepKind,
  type CoordinatorStrategy,
  type CurrencyAmount,
  type CurrencyCode,
  type ExchangeRateSnapshot,
  type ExclusiveTokenBreakdown,
  type ModelObservationSource,
  type ModelTierClass,
  type ProviderInstanceId,
  type RunId,
  type ServerProvider,
  type TaskAccountingAttemptEntry,
  type TaskAccountingCompleteness,
  type TaskAccountingCoverageScope,
  type TaskAccountingLedger,
  type TaskCostAttributionSource,
  type TaskCostBreakdown,
  type TaskDurationMetrics,
  type TaskSubscriptionAllocation,
  type ThreadId,
} from "@cobyte/contracts";
import * as DateTime from "effect/DateTime";
import { canonicalizeObservedModel } from "./coordinatorEvidence.ts";
import { intervalDuration } from "./threadUsage.ts";

function isoFromMillis(ms: number): IsoDateTime {
  return IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(ms)));
}

export const EMPTY_EXCLUSIVE_TOKENS: ExclusiveTokenBreakdown = {
  uncachedInputTokens: 0,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
};

export interface RawTokenInput {
  readonly uncachedInputTokens?: number | undefined;
  /** Alternative provider field when input already includes cached reads (and optionally cache writes). */
  readonly totalInputTokens?: number | undefined;
  readonly cachedInputTokens?: number | undefined;
  readonly cacheCreationTokens?: number | undefined;
  readonly cacheCreation1hTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  readonly reasoningTokens?: number | undefined;
  readonly inputIncludesCacheRead?: boolean | undefined;
  readonly inputIncludesCacheWrite?: boolean | undefined;
}

export function normalizeExclusiveTokens(raw: RawTokenInput): ExclusiveTokenBreakdown {
  const clamp = (value: number | undefined): number =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
  const cachedInputTokens = clamp(raw.cachedInputTokens);
  const cacheCreationTokens = clamp(raw.cacheCreationTokens);
  const outputTokens = clamp(raw.outputTokens);
  const reasoningTokens = clamp(raw.reasoningTokens);

  let uncachedInputTokens: number;
  if (raw.totalInputTokens !== undefined) {
    const grossInput = clamp(raw.totalInputTokens);
    const subtractRead = raw.inputIncludesCacheRead !== false ? cachedInputTokens : 0;
    const subtractWrite = raw.inputIncludesCacheWrite === true ? cacheCreationTokens : 0;
    uncachedInputTokens = Math.max(0, grossInput - subtractRead - subtractWrite);
  } else if (raw.inputIncludesCacheRead === true) {
    const grossInput = clamp(raw.uncachedInputTokens);
    const subtractWrite = raw.inputIncludesCacheWrite === true ? cacheCreationTokens : 0;
    uncachedInputTokens = Math.max(0, grossInput - cachedInputTokens - subtractWrite);
  } else {
    uncachedInputTokens = clamp(raw.uncachedInputTokens);
  }

  // Reasoning tokens are retained as detail only (already included in outputTokens per provider semantics).
  const totalTokens = uncachedInputTokens + cachedInputTokens + cacheCreationTokens + outputTokens;
  return {
    uncachedInputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
  };
}

export function addExclusiveTokens(
  left: ExclusiveTokenBreakdown,
  right: ExclusiveTokenBreakdown,
): ExclusiveTokenBreakdown {
  const uncachedInputTokens = left.uncachedInputTokens + right.uncachedInputTokens;
  const cachedInputTokens = left.cachedInputTokens + right.cachedInputTokens;
  const cacheCreationTokens = left.cacheCreationTokens + right.cacheCreationTokens;
  const outputTokens = left.outputTokens + right.outputTokens;
  const reasoningTokens = left.reasoningTokens + right.reasoningTokens;
  return {
    uncachedInputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens,
    totalTokens: uncachedInputTokens + cachedInputTokens + cacheCreationTokens + outputTokens,
  };
}

function maxExclusiveTokens(
  left: ExclusiveTokenBreakdown,
  right: ExclusiveTokenBreakdown,
): ExclusiveTokenBreakdown {
  const uncachedInputTokens = Math.max(left.uncachedInputTokens, right.uncachedInputTokens);
  const cachedInputTokens = Math.max(left.cachedInputTokens, right.cachedInputTokens);
  const cacheCreationTokens = Math.max(left.cacheCreationTokens, right.cacheCreationTokens);
  const outputTokens = Math.max(left.outputTokens, right.outputTokens);
  const reasoningTokens = Math.max(left.reasoningTokens, right.reasoningTokens);
  return {
    uncachedInputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens,
    totalTokens: uncachedInputTokens + cachedInputTokens + cacheCreationTokens + outputTokens,
  };
}

export function roundCurrencyAmount(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export interface TaskUsageObservationInput {
  readonly id: string;
  readonly environmentId?: string | undefined;
  readonly taskId: string;
  readonly parentTaskId?: string | null | undefined;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly attemptId: string;
  readonly stageId?: string | null | undefined;
  readonly stepKind: CoordinatorStepKind;
  readonly providerInstanceId: ProviderInstanceId;
  readonly dispatchedModel: string;
  readonly observedModel: string | null;
  readonly observedRawModel?: string | null | undefined;
  readonly observationSource: ModelObservationSource;
  /** Optional tier frozen at invocation time. */
  readonly tierClassAtInvocation?: ModelTierClass | undefined;
  readonly billingMode?: "subscription" | "pay_as_you_go" | "hybrid" | "unknown" | undefined;
  readonly billingModeSource?: BillingModeResolutionSource | undefined;
  readonly billingAccountId?: string | null | undefined;
  readonly nativeRequestId?: string | null | undefined;
  /** Deduplication key shared across streaming snapshots and terminal replays of the same request. */
  readonly dedupeKey?: string | null | undefined;
  /** When true, represents a parent aggregate record covering child observation IDs. */
  readonly isParentAggregate?: boolean | undefined;
  readonly coveredObservationIds?: ReadonlyArray<string> | undefined;
  /** When true, multi-source overlap could not be proven mutually exclusive; listed separately. */
  readonly overlapAmbiguous?: boolean | undefined;
  /** When true, represents a manual ledger/invoice backfill that supersedes provisional estimates on the same dedupeKey. */
  readonly isBackfill?: boolean | undefined;
  /** Authority rank of `reportedCost` so lower-authority replays never undo terminal or invoice corrections. */
  readonly reportedCostAuthority?: "provisional" | "final" | "invoice_correction" | undefined;
  /** Monotonic revision within the same cost authority (higher revision wins, including downward corrections). */
  readonly reportedCostRevision?: number | undefined;
  readonly tokens: RawTokenInput;
  readonly reportedCost?: CurrencyAmount | null | undefined;
  readonly publicApiEquivalentUsd?: number | null | undefined;
  readonly connectionRateSnapshot?: ConnectionModelRateSnapshot | null | undefined;
  /** When true, invocation-time capture confirmed no rate was configured (preventing retroactive repricing). */
  readonly rateUnavailableAtInvocation?: boolean | undefined;
  readonly startedAtMs?: number | null | undefined;
  readonly completedAtMs?: number | null | undefined;
  readonly status: string;
  readonly evidence?: AttemptModelEvidence | undefined;
}

export interface SubscriptionShareObservationInput {
  readonly billingAccountId: string;
  readonly planRecordId?: string | null | undefined;
  readonly windowKind: TaskSubscriptionAllocation["windowKind"];
  readonly windowLabel?: string | null | undefined;
  readonly observedWindowDeltaPercent?: number | null | undefined;
  /** Verifiable fraction (0..1) of the billing cycle; ignored unless `windowKind === "billing_cycle"`. */
  readonly attributableCycleShare?: number | null | undefined;
}

export interface TimelinePhaseSpanInput {
  readonly id: string;
  readonly parentSpanId?: string | null | undefined;
  readonly dependsOn?: ReadonlyArray<string> | undefined;
  readonly startedAtMs: number;
  readonly endedAtMs: number;
  readonly kind: "active_model" | "human_wait" | "phase";
}

export interface BuildTaskAccountingLedgerInput {
  readonly taskId: string;
  readonly rootThreadId: ThreadId;
  readonly title?: string | null | undefined;
  readonly strategy?: CoordinatorStrategy | null | undefined;
  readonly routesUsed?: ReadonlyArray<CoordinatorExecutionRoute> | undefined;
  readonly coverageScope: TaskAccountingCoverageScope;
  readonly observations: ReadonlyArray<TaskUsageObservationInput>;
  readonly modelProfiles?: Readonly<Record<string, CoordinatorModelProfile>> | undefined;
  readonly billingPlans?: ReadonlyArray<BillingCyclePlanRecord> | undefined;
  readonly subscriptionShares?: ReadonlyArray<SubscriptionShareObservationInput> | undefined;
  readonly exchangeRates?: ReadonlyArray<ExchangeRateSnapshot> | undefined;
  readonly targetCurrency?: CurrencyCode | undefined;
  readonly receivedAtMs: number | null;
  readonly finalAcceptedAtMs?: number | null | undefined;
  readonly endedAtMs?: number | null | undefined;
  readonly nowMs: number;
  readonly terminalState: TaskDurationMetrics["terminalState"];
  readonly timelineSpans?: ReadonlyArray<TimelinePhaseSpanInput> | undefined;
  readonly reworkCount?: number | undefined;
  readonly firstPassAccepted?: boolean | null | undefined;
  readonly subtaskCount?: number | undefined;
  readonly modelSwitchCount?: number | undefined;
  readonly extraRoutingCallCount?: number | undefined;
  readonly partialCoverageReasons?: ReadonlyArray<string> | undefined;
}

const DEFAULT_PREMIUM_MODEL_PATTERNS: ReadonlyArray<RegExp> = [
  /opus/i,
  /^o1(?:$|[-_])/i,
  /^o3(?:$|[-_])/i,
  /gpt-5(?:\.\d+)?(?:-pro|-codex)?$/i,
  /gemini-4-(?:neon|pro|ultra)/i,
  /sonnet-4(?:\.\d+)?/i,
];

const DEFAULT_ECONOMY_MODEL_PATTERNS: ReadonlyArray<RegExp> = [
  /haiku/i,
  /mini/i,
  /nano/i,
  /flash/i,
  /lite/i,
  /small/i,
  /fast/i,
];

function lookupModelProfile(
  providerInstanceId: ProviderInstanceId,
  model: string | null,
  profiles: Readonly<Record<string, CoordinatorModelProfile>> | undefined,
): CoordinatorModelProfile | undefined {
  if (!profiles) return undefined;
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

/**
 * Resolves a model's tier class (`premium` / `standard` / `economy` / `unknown`) using explicit
 * connection profiles first, falling back to deterministic patterns only when observed model is verified.
 */
export function classifyModelTierForAccounting(input: {
  readonly providerInstanceId: ProviderInstanceId;
  readonly observedModel: string | null;
  readonly observationSource: ModelObservationSource;
  readonly tierClassAtInvocation?: ModelTierClass | undefined;
  readonly modelProfiles?: Readonly<Record<string, CoordinatorModelProfile>> | undefined;
}): { readonly tier: ModelTierClass; readonly criterion: string | null } {
  if (input.tierClassAtInvocation !== undefined && input.tierClassAtInvocation !== "unknown") {
    return {
      tier: input.tierClassAtInvocation,
      criterion: `frozen:${input.providerInstanceId}/${input.observedModel ?? "unknown"}=${input.tierClassAtInvocation}`,
    };
  }
  const verified =
    input.observedModel !== null &&
    input.observedModel.trim().length > 0 &&
    (input.observationSource === "provider_turn_receipt" ||
      input.observationSource === "provider_usage_record" ||
      input.observationSource === "late_usage_backfill");

  if (!verified || input.observedModel === null) {
    return { tier: "unknown", criterion: null };
  }

  const profile = lookupModelProfile(
    input.providerInstanceId,
    input.observedModel,
    input.modelProfiles,
  );
  if (profile !== undefined) {
    return {
      tier: profile.tierClass,
      criterion: `profile:${profile.providerInstanceId}/${profile.model}=${profile.tierClass}`,
    };
  }

  if (DEFAULT_ECONOMY_MODEL_PATTERNS.some((pattern) => pattern.test(input.observedModel!))) {
    return {
      tier: "economy",
      criterion: `default-rule:${input.providerInstanceId}/${input.observedModel}=economy`,
    };
  }
  if (DEFAULT_PREMIUM_MODEL_PATTERNS.some((pattern) => pattern.test(input.observedModel!))) {
    return {
      tier: "premium",
      criterion: `default-rule:${input.providerInstanceId}/${input.observedModel}=premium`,
    };
  }
  return {
    tier: "standard",
    criterion: `default-rule:${input.providerInstanceId}/${input.observedModel}=standard`,
  };
}

export interface InvocationAccountingSnapshot {
  readonly canonicalModelAtInvocation?: string | undefined;
  readonly tierClassAtInvocation?: ModelTierClass | undefined;
  readonly billingModeAtInvocation?:
    | "subscription"
    | "pay_as_you_go"
    | "hybrid"
    | "unknown"
    | undefined;
  readonly billingModeSourceAtInvocation?: BillingModeResolutionSource | undefined;
  readonly billingAccountIdAtInvocation?: string | undefined;
  readonly connectionRateSnapshot?: ConnectionModelRateSnapshot | undefined;
  readonly rateUnavailableAtInvocation?: boolean | undefined;
}

/**
 * Freezes invocation-time model tier classification and connection rate pricing from active settings
 * when a run attempt starts so later settings edits do not rewrite historical task ledgers.
 */
export function captureInvocationAccountingSnapshot(input: {
  readonly providerInstanceId: ProviderInstanceId;
  readonly model: string;
  readonly canonicalModel?: string | undefined;
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
  readonly modelAliases?:
    | Readonly<Record<string, string>>
    | ReadonlyMap<string, string>
    | undefined;
  readonly modelProfiles?: Readonly<Record<string, CoordinatorModelProfile>> | undefined;
  readonly billingPlans?: ReadonlyArray<BillingCyclePlanRecord> | undefined;
  readonly timestampMs?: number | null | undefined;
}): InvocationAccountingSnapshot {
  const resolvedCanonical =
    input.canonicalModel?.trim() ||
    canonicalizeObservedModel(input.model, {
      providerInstanceId: input.providerInstanceId,
      providers: input.providers,
      modelAliases: input.modelAliases,
    }).canonicalModel;
  // Prefer an exact profile matching the canonical model slug before checking raw alias or wildcard.
  const exactCanonicalProfile =
    input.modelProfiles !== undefined
      ? Object.values(input.modelProfiles).find(
          (candidate) =>
            candidate.providerInstanceId === input.providerInstanceId &&
            candidate.model.toLowerCase() === resolvedCanonical.toLowerCase(),
        )
      : undefined;
  const profile =
    exactCanonicalProfile ??
    lookupModelProfile(input.providerInstanceId, input.model, input.modelProfiles) ??
    lookupModelProfile(input.providerInstanceId, resolvedCanonical, input.modelProfiles);
  const tierResult =
    profile !== undefined
      ? {
          tier: profile.tierClass,
          criterion: `profile:${profile.providerInstanceId}/${profile.model}=${profile.tierClass}`,
        }
      : classifyModelTierForAccounting({
          providerInstanceId: input.providerInstanceId,
          observedModel: resolvedCanonical,
          observationSource: "provider_turn_receipt",
          modelProfiles: input.modelProfiles,
        });
  const matchingPlan = (input.billingPlans ?? []).find((plan) => {
    if (!plan.providerInstanceIds.includes(input.providerInstanceId)) return false;
    if (input.timestampMs == null) return true;
    const start = Date.parse(plan.periodStart);
    const end = Date.parse(plan.periodEnd);
    return (
      Number.isFinite(start) &&
      Number.isFinite(end) &&
      input.timestampMs >= start &&
      input.timestampMs <= end
    );
  });
  const billingAccountId = profile?.billingAccountId ?? matchingPlan?.billingAccountId;
  let billingMode: InvocationAccountingSnapshot["billingModeAtInvocation"];
  let billingModeSource: BillingModeResolutionSource | undefined;
  if (profile !== undefined && profile.billingMode !== "unknown") {
    billingMode = profile.billingMode;
    billingModeSource = "profile";
  } else if (matchingPlan !== undefined) {
    billingMode = "subscription";
    billingModeSource = "plan_inference";
  }
  return {
    ...(resolvedCanonical.length > 0 ? { canonicalModelAtInvocation: resolvedCanonical } : {}),
    ...(tierResult.tier === "unknown" ? {} : { tierClassAtInvocation: tierResult.tier }),
    ...(billingMode === undefined ? {} : { billingModeAtInvocation: billingMode }),
    ...(billingModeSource === undefined
      ? {}
      : { billingModeSourceAtInvocation: billingModeSource }),
    ...(billingAccountId === undefined ? {} : { billingAccountIdAtInvocation: billingAccountId }),
    ...(profile?.rate === undefined
      ? { rateUnavailableAtInvocation: true }
      : { connectionRateSnapshot: profile.rate }),
  };
}

export function priceFromConnectionRate(
  tokens: ExclusiveTokenBreakdown,
  cacheCreation1hTokens: number,
  rate: ConnectionModelRateSnapshot,
): CurrencyAmount {
  const oneHour = Math.min(Math.max(0, cacheCreation1hTokens), tokens.cacheCreationTokens);
  const standardCacheWrite = tokens.cacheCreationTokens - oneHour;
  const inputRate = rate.inputCostPerMillionTokens / 1_000_000;
  const outputRate = rate.outputCostPerMillionTokens / 1_000_000;
  const cacheReadRate =
    (rate.cacheReadCostPerMillionTokens ?? rate.inputCostPerMillionTokens) / 1_000_000;
  const cacheWriteRate =
    (rate.cacheWriteCostPerMillionTokens ?? rate.inputCostPerMillionTokens) / 1_000_000;
  const cacheWrite1hRate =
    (rate.cacheWrite1hCostPerMillionTokens ??
      rate.cacheWriteCostPerMillionTokens ??
      rate.inputCostPerMillionTokens) / 1_000_000;

  const amount =
    tokens.uncachedInputTokens * inputRate +
    tokens.cachedInputTokens * cacheReadRate +
    standardCacheWrite * cacheWriteRate +
    oneHour * cacheWrite1hRate +
    tokens.outputTokens * outputRate;

  return {
    currency: rate.currency,
    amount: roundCurrencyAmount(amount),
  };
}

function addCurrencyAmount(map: Map<CurrencyCode, number>, entry: CurrencyAmount): void {
  map.set(entry.currency, roundCurrencyAmount((map.get(entry.currency) ?? 0) + entry.amount));
}

function toSortedCurrencyAmounts(map: ReadonlyMap<CurrencyCode, number>): Array<CurrencyAmount> {
  return [...map.entries()]
    .filter(([, amount]) => Number.isFinite(amount))
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([currency, amount]) => ({ currency, amount: roundCurrencyAmount(amount) }));
}

function convertCurrencyTotals(
  totals: ReadonlyArray<CurrencyAmount>,
  targetCurrency: CurrencyCode | undefined,
  exchangeRates: ReadonlyArray<ExchangeRateSnapshot> | undefined,
): {
  readonly converted: CurrencyAmount | null;
  readonly applied: ReadonlyArray<ExchangeRateSnapshot>;
} {
  if (totals.length === 0) {
    return { converted: null, applied: [] };
  }
  if (
    totals.length === 1 &&
    (targetCurrency === undefined || totals[0]!.currency === targetCurrency)
  ) {
    return { converted: totals[0]!, applied: [] };
  }
  if (targetCurrency === undefined || !exchangeRates || exchangeRates.length === 0) {
    return { converted: null, applied: [] };
  }
  let sum = 0;
  const applied: Array<ExchangeRateSnapshot> = [];
  for (const item of totals) {
    if (item.currency === targetCurrency) {
      sum += item.amount;
      continue;
    }
    const direct = exchangeRates.find(
      (rate) => rate.baseCurrency === item.currency && rate.quoteCurrency === targetCurrency,
    );
    if (direct !== undefined) {
      sum += item.amount * direct.rate;
      applied.push(direct);
      continue;
    }
    const inverse = exchangeRates.find(
      (rate) => rate.baseCurrency === targetCurrency && rate.quoteCurrency === item.currency,
    );
    if (inverse !== undefined) {
      sum += item.amount / inverse.rate;
      applied.push(inverse);
      continue;
    }
    return { converted: null, applied: [] };
  }
  return {
    converted: { currency: targetCurrency, amount: roundCurrencyAmount(sum) },
    applied,
  };
}

function computeCriticalPathMs(
  spans: ReadonlyArray<TimelinePhaseSpanInput>,
  endToEndMs: number,
): number {
  const phaseSpans = spans.filter((span) => span.endedAtMs > span.startedAtMs);
  if (phaseSpans.length === 0) return endToEndMs;
  const byId = new Map(phaseSpans.map((span) => [span.id, span]));
  const memo = new Map<string, number>();

  const longestTo = (id: string, visiting: Set<string>): number => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 0;
    const span = byId.get(id);
    if (!span) return 0;
    visiting.add(id);
    const selfDuration = Math.max(0, span.endedAtMs - span.startedAtMs);
    let predecessorDuration = 0;
    if (span.parentSpanId) {
      predecessorDuration = Math.max(
        predecessorDuration,
        longestBefore(span.parentSpanId, span.startedAtMs, visiting),
      );
    }
    for (const depId of span.dependsOn ?? []) {
      predecessorDuration = Math.max(
        predecessorDuration,
        longestBefore(depId, span.startedAtMs, visiting),
      );
    }
    visiting.delete(id);
    const total = predecessorDuration + selfDuration;
    memo.set(id, total);
    return total;
  };

  /**
   * Computes the longest critical-path work completed along `id`'s dependency chain UP TO `cutoffMs`,
   * clipping any concurrent overlap tail (e.g. a child spawned midway through a still-running parent).
   */
  const longestBefore = (id: string, cutoffMs: number, visiting: Set<string>): number => {
    const dep = byId.get(id);
    if (!dep || visiting.has(id)) return 0;
    if (dep.endedAtMs <= cutoffMs) {
      return longestTo(id, visiting);
    }
    if (dep.startedAtMs < cutoffMs) {
      const depPath = longestTo(id, visiting);
      return Math.max(0, depPath - (dep.endedAtMs - cutoffMs));
    }
    visiting.add(id);
    let bestPred = 0;
    if (dep.parentSpanId) {
      bestPred = Math.max(bestPred, longestBefore(dep.parentSpanId, cutoffMs, visiting));
    }
    for (const predId of dep.dependsOn ?? []) {
      bestPred = Math.max(bestPred, longestBefore(predId, cutoffMs, visiting));
    }
    visiting.delete(id);
    return bestPred;
  };

  let best = 0;
  for (const span of phaseSpans) {
    best = Math.max(best, longestTo(span.id, new Set()));
  }
  return best > 0 ? Math.min(endToEndMs, Math.round(best)) : endToEndMs;
}

function reportedCostAuthorityRank(obs: TaskUsageObservationInput): number {
  if (obs.reportedCostAuthority === "invoice_correction" || obs.isBackfill === true) {
    return 3;
  }
  if (obs.reportedCostAuthority === "final") {
    return 2;
  }
  if (obs.reportedCostAuthority === "provisional") {
    return 1;
  }
  return obs.status === "running" ? 1 : 2;
}

function reportedCostRevisionOf(obs: TaskUsageObservationInput): number {
  return typeof obs.reportedCostRevision === "number" && Number.isFinite(obs.reportedCostRevision)
    ? obs.reportedCostRevision
    : 0;
}

/**
 * Pure top-level task accounting engine: deduplicates records, separates mutually exclusive token
 * channels and two-ledger costs, guards against short-window multiplication, and measures E2E time.
 */
export function buildTaskAccountingLedger(
  input: BuildTaskAccountingLedgerInput,
): TaskAccountingLedger {
  const unknownReasons = new Set<string>();
  const premiumCriteria = new Set<string>();
  const costSources = new Set<TaskCostAttributionSource>();
  const rateVersions = new Set<string>();

  // Step 1: Separate ambiguous overlaps, deduplicate streaming/terminal copies by dedupeKey,
  // and reconcile parent aggregates against covered child detail records.
  let duplicatesDropped = 0;
  let unreconciledOverlapTokens = 0;
  let parentSummaryCoveredCount = 0;

  const isVerifiedSource = (source: ModelObservationSource): boolean =>
    source === "provider_turn_receipt" ||
    source === "provider_usage_record" ||
    source === "late_usage_backfill";

  interface MergedObservation {
    observation: TaskUsageObservationInput;
    tokens: ExclusiveTokenBreakdown;
    cacheCreation1hTokens: number;
    reportedCost: CurrencyAmount | null;
    reportedCostAuthorityRank: number;
    reportedCostRevision: number;
    publicApiEquivalentUsd: number | null;
  }

  const dedupedByKey = new Map<string, MergedObservation>();
  const unkeyed: Array<MergedObservation> = [];
  const presentIds = new Set<string>();

  for (const obs of input.observations) {
    const normalized = normalizeExclusiveTokens(obs.tokens);
    if (obs.overlapAmbiguous === true) {
      unreconciledOverlapTokens += normalized.totalTokens;
      unknownReasons.add("unreconciled_source_overlap");
      continue;
    }
    presentIds.add(obs.id);
    const cache1h =
      typeof obs.tokens.cacheCreation1hTokens === "number" &&
      Number.isFinite(obs.tokens.cacheCreation1hTokens) &&
      obs.tokens.cacheCreation1hTokens > 0
        ? Math.trunc(obs.tokens.cacheCreation1hTokens)
        : 0;
    const incomingCostRank = obs.reportedCost != null ? reportedCostAuthorityRank(obs) : 0;
    const incomingCostRevision = obs.reportedCost != null ? reportedCostRevisionOf(obs) : 0;

    if (obs.dedupeKey != null && obs.dedupeKey.length > 0) {
      const existing = dedupedByKey.get(obs.dedupeKey);
      if (existing !== undefined) {
        duplicatesDropped += 1;
        existing.tokens = maxExclusiveTokens(existing.tokens, normalized);
        existing.cacheCreation1hTokens = Math.max(existing.cacheCreation1hTokens, cache1h);
        // Upgrade observation identity/status AND reconcile billing identity/rates when a terminal
        // replay or late backfill supersedes an earlier streaming snapshot.
        const existingVerified =
          existing.observation.observedModel !== null &&
          isVerifiedSource(existing.observation.observationSource);
        const incomingVerified =
          obs.observedModel !== null && isVerifiedSource(obs.observationSource);
        const upgradesModelIdentity = !existingVerified && incomingVerified;
        const upgradesTerminalState =
          existing.observation.status === "running" && obs.status !== "running";
        const upgradesBillingEvidence =
          (existing.observation.billingMode === undefined ||
            existing.observation.billingMode === "unknown" ||
            existing.observation.billingModeSource === "plan_inference") &&
          obs.billingMode !== undefined &&
          obs.billingMode !== "unknown" &&
          (obs.billingModeSource === "provider_hint" ||
            obs.billingModeSource === "profile" ||
            obs.isBackfill === true);
        if (
          upgradesModelIdentity ||
          upgradesTerminalState ||
          obs.isBackfill === true ||
          upgradesBillingEvidence
        ) {
          const modelChangedOnUpgrade =
            incomingVerified &&
            obs.observedModel !== null &&
            existing.observation.observedModel !== null &&
            existing.observation.observedModel.toLowerCase() !== obs.observedModel.toLowerCase();
          const shouldClearStaleProvisionalModelFields =
            upgradesModelIdentity || modelChangedOnUpgrade;
          const nextBillingMode =
            obs.billingMode !== undefined &&
            (obs.billingMode !== "unknown" || obs.isBackfill === true)
              ? obs.billingMode
              : existing.observation.billingMode;
          const nextBillingModeSource =
            obs.billingModeSource !== undefined
              ? obs.billingModeSource
              : obs.billingMode !== undefined && obs.billingMode !== "unknown"
                ? undefined
                : existing.observation.billingModeSource;
          const nextBillingAccountId =
            obs.billingAccountId !== undefined && obs.billingAccountId !== null
              ? obs.billingAccountId
              : existing.observation.billingAccountId;
          const nextTierClass =
            obs.tierClassAtInvocation !== undefined && obs.tierClassAtInvocation !== "unknown"
              ? obs.tierClassAtInvocation
              : shouldClearStaleProvisionalModelFields
                ? undefined
                : existing.observation.tierClassAtInvocation;
          const nextRateSnapshot =
            obs.connectionRateSnapshot != null
              ? obs.connectionRateSnapshot
              : shouldClearStaleProvisionalModelFields
                ? undefined
                : existing.observation.connectionRateSnapshot;
          const nextRateUnavailable =
            nextRateSnapshot != null
              ? undefined
              : obs.rateUnavailableAtInvocation !== undefined
                ? obs.rateUnavailableAtInvocation
                : shouldClearStaleProvisionalModelFields
                  ? undefined
                  : existing.observation.rateUnavailableAtInvocation;
          existing.observation = {
            ...existing.observation,
            ...(incomingVerified
              ? {
                  observedModel: obs.observedModel,
                  observedRawModel: obs.observedRawModel ?? obs.observedModel,
                  observationSource: obs.observationSource,
                }
              : {}),
            tierClassAtInvocation: nextTierClass,
            connectionRateSnapshot: nextRateSnapshot,
            rateUnavailableAtInvocation: nextRateUnavailable,
            ...(nextBillingMode === undefined ? {} : { billingMode: nextBillingMode }),
            billingModeSource: nextBillingModeSource,
            ...(nextBillingAccountId === undefined
              ? {}
              : { billingAccountId: nextBillingAccountId }),
            ...(obs.completedAtMs != null &&
            (existing.observation.completedAtMs == null ||
              obs.completedAtMs > existing.observation.completedAtMs)
              ? { completedAtMs: obs.completedAtMs }
              : {}),
            ...(upgradesTerminalState ? { status: obs.status } : {}),
            ...(obs.evidence !== undefined ? { evidence: obs.evidence } : {}),
          };
        }
        if (obs.reportedCost != null) {
          let acceptCost = false;
          if (existing.reportedCost === null) {
            acceptCost = true;
          } else if (incomingCostRank > existing.reportedCostAuthorityRank) {
            acceptCost = true;
          } else if (incomingCostRank === existing.reportedCostAuthorityRank) {
            if (incomingCostRevision > existing.reportedCostRevision) {
              acceptCost = true;
            } else if (incomingCostRevision === existing.reportedCostRevision) {
              if (incomingCostRank >= 3) {
                acceptCost = true;
              } else if (
                existing.reportedCost.currency === obs.reportedCost.currency &&
                obs.reportedCost.amount > existing.reportedCost.amount
              ) {
                acceptCost = true;
              }
            }
          }
          if (acceptCost) {
            existing.reportedCost = obs.reportedCost;
            existing.reportedCostAuthorityRank = incomingCostRank;
            existing.reportedCostRevision = incomingCostRevision;
          }
        }
        if (
          obs.publicApiEquivalentUsd != null &&
          (existing.publicApiEquivalentUsd === null ||
            obs.publicApiEquivalentUsd > existing.publicApiEquivalentUsd)
        ) {
          existing.publicApiEquivalentUsd = obs.publicApiEquivalentUsd;
        }
        continue;
      }
      dedupedByKey.set(obs.dedupeKey, {
        observation: obs,
        tokens: normalized,
        cacheCreation1hTokens: cache1h,
        reportedCost: obs.reportedCost ?? null,
        reportedCostAuthorityRank: incomingCostRank,
        reportedCostRevision: incomingCostRevision,
        publicApiEquivalentUsd: obs.publicApiEquivalentUsd ?? null,
      });
    } else {
      unkeyed.push({
        observation: obs,
        tokens: normalized,
        cacheCreation1hTokens: cache1h,
        reportedCost: obs.reportedCost ?? null,
        reportedCostAuthorityRank: incomingCostRank,
        reportedCostRevision: incomingCostRevision,
        publicApiEquivalentUsd: obs.publicApiEquivalentUsd ?? null,
      });
    }
  }

  const allMerged = [...dedupedByKey.values(), ...unkeyed];

  // Drop parent aggregate summaries whenever all of their covered child records are present;
  // if only some are present, mark overlap as ambiguous rather than double-counting.
  const effectiveObservations: Array<MergedObservation> = [];
  for (const item of allMerged) {
    const obs = item.observation;
    if (obs.isParentAggregate === true) {
      const covered = obs.coveredObservationIds ?? [];
      if (covered.length > 0) {
        const presentCovered = covered.filter((id) => presentIds.has(id));
        if (presentCovered.length === covered.length) {
          parentSummaryCoveredCount += 1;
          continue;
        }
        if (presentCovered.length > 0) {
          // Partial overlap between parent summary and subset of child details cannot be cleanly subtracted.
          unreconciledOverlapTokens += item.tokens.totalTokens;
          unknownReasons.add("partial_parent_summary_overlap");
          continue;
        }
      }
    }
    effectiveObservations.push(item);
  }

  // Step 2: Classify model tiers, sum exclusive tokens, and price per connection.
  let premiumTokens = EMPTY_EXCLUSIVE_TOKENS;
  let standardTokens = EMPTY_EXCLUSIVE_TOKENS;
  let economyTokens = EMPTY_EXCLUSIVE_TOKENS;
  let unclassifiedTokens = EMPTY_EXCLUSIVE_TOKENS;
  let allTokens = EMPTY_EXCLUSIVE_TOKENS;

  const apiAndOverageMap = new Map<CurrencyCode, number>();
  let publicApiEquivalentUsdTotal = 0;
  let hasAnyPublicApiEquivalent = false;
  let hasUnpricedPayg = false;
  let hasUnclassifiedModel = false;
  const subscriptionAccountsUsed = new Set<string>();
  const subscriptionAttemptIndices: Array<{ readonly index: number; readonly accountKey: string }> =
    [];

  const attempts: Array<TaskAccountingAttemptEntry> = [];

  for (const item of effectiveObservations) {
    const obs = item.observation;
    const { tier, criterion } = classifyModelTierForAccounting({
      providerInstanceId: obs.providerInstanceId,
      observedModel: obs.observedModel,
      observationSource: obs.observationSource,
      tierClassAtInvocation: obs.tierClassAtInvocation,
      modelProfiles: input.modelProfiles,
    });
    if (criterion !== null && tier === "premium") {
      premiumCriteria.add(criterion);
    }

    allTokens = addExclusiveTokens(allTokens, item.tokens);
    if (tier === "premium") {
      premiumTokens = addExclusiveTokens(premiumTokens, item.tokens);
    } else if (tier === "standard") {
      standardTokens = addExclusiveTokens(standardTokens, item.tokens);
    } else if (tier === "economy") {
      economyTokens = addExclusiveTokens(economyTokens, item.tokens);
    } else {
      unclassifiedTokens = addExclusiveTokens(unclassifiedTokens, item.tokens);
      hasUnclassifiedModel = true;
      unknownReasons.add("unverified_model_identity");
    }

    const profile = lookupModelProfile(
      obs.providerInstanceId,
      obs.observedModel ?? obs.dispatchedModel,
      input.modelProfiles,
    );
    const billingMode = obs.billingMode ?? profile?.billingMode ?? "unknown";
    const billingAccountId = obs.billingAccountId ?? profile?.billingAccountId ?? null;
    const connectionRate =
      obs.connectionRateSnapshot ??
      (obs.rateUnavailableAtInvocation === true ? null : (profile?.rate ?? null));

    if (item.publicApiEquivalentUsd !== null && Number.isFinite(item.publicApiEquivalentUsd)) {
      publicApiEquivalentUsdTotal += item.publicApiEquivalentUsd;
      hasAnyPublicApiEquivalent = true;
    }

    let attemptCostAmount: CurrencyAmount | null = null;
    let attemptCostSource: TaskCostAttributionSource = "unpriced";
    let attemptRateVersion: string | null = connectionRate?.rateVersion ?? null;

    if (billingMode === "subscription") {
      // Subscription calls never enter pay-as-you-go API actuals; allocated separately only when
      // a verifiable billing-cycle share exists for this account.
      attemptCostSource = "unpriced";
      if (item.tokens.totalTokens > 0) {
        const accountKey = billingAccountId ?? `subscription:${obs.providerInstanceId}`;
        subscriptionAccountsUsed.add(accountKey);
        subscriptionAttemptIndices.push({ index: attempts.length, accountKey });
      }
    } else if (item.reportedCost !== null) {
      attemptCostAmount = {
        currency: item.reportedCost.currency,
        amount: roundCurrencyAmount(item.reportedCost.amount),
      };
      attemptCostSource = "provider_reported";
      costSources.add("provider_reported");
      addCurrencyAmount(apiAndOverageMap, attemptCostAmount);
    } else if (connectionRate !== null && item.tokens.totalTokens > 0) {
      attemptCostAmount = priceFromConnectionRate(
        item.tokens,
        item.cacheCreation1hTokens,
        connectionRate,
      );
      attemptCostSource = "connection_rate";
      costSources.add("connection_rate");
      addCurrencyAmount(apiAndOverageMap, attemptCostAmount);
      if (connectionRate.rateVersion) {
        rateVersions.add(connectionRate.rateVersion);
      }
    } else if (
      item.publicApiEquivalentUsd !== null &&
      Number.isFinite(item.publicApiEquivalentUsd)
    ) {
      // Public API list-price valuations stay strictly in the reference column and NEVER enter
      // actual cash totals or verified spend.
      attemptCostAmount = null;
      attemptCostSource = "public_api_equivalent";
      costSources.add("public_api_equivalent");
      if (item.tokens.totalTokens > 0) {
        hasUnpricedPayg = true;
        unknownReasons.add("missing_rate_or_billing_mode");
      }
    } else if (item.tokens.totalTokens > 0) {
      attemptCostSource = "unpriced";
      costSources.add("unpriced");
      if (
        billingMode === "pay_as_you_go" ||
        billingMode === "unknown" ||
        billingMode === "hybrid"
      ) {
        hasUnpricedPayg = true;
        unknownReasons.add("missing_rate_or_billing_mode");
      }
    }

    attempts.push({
      ...(obs.environmentId === undefined ? {} : { environmentId: obs.environmentId }),
      taskId: obs.taskId,
      parentTaskId: obs.parentTaskId ?? null,
      threadId: obs.threadId,
      runId: obs.runId,
      attemptId: obs.attemptId,
      stageId: obs.stageId ?? null,
      stepKind: obs.stepKind,
      providerInstanceId: obs.providerInstanceId,
      dispatchedModel: obs.dispatchedModel,
      observedModel: obs.observedModel,
      observedRawModel: obs.observedRawModel ?? obs.observedModel,
      observationSource: obs.observationSource,
      tierClassAtInvocation: tier,
      billingAccountId,
      nativeRequestId: obs.nativeRequestId ?? null,
      tokens: item.tokens,
      costAmount: attemptCostAmount,
      costSource: attemptCostSource,
      rateVersion: attemptRateVersion,
      startedAt: obs.startedAtMs != null ? isoFromMillis(obs.startedAtMs) : null,
      completedAt: obs.completedAtMs != null ? isoFromMillis(obs.completedAtMs) : null,
      status: obs.status,
      ...(obs.evidence === undefined ? {} : { evidence: obs.evidence }),
    });
  }

  // Step 3: Verifiable same-cycle subscription allocation (strictly blocking short-window multiplication).
  const subscriptionAllocationMap = new Map<CurrencyCode, number>();
  const subscriptionAllocations: Array<TaskSubscriptionAllocation> = [];
  const plansById = new Map((input.billingPlans ?? []).map((plan) => [plan.planRecordId, plan]));
  let hasUnknownSubscriptionAllocation = false;

  for (const share of input.subscriptionShares ?? []) {
    const plan =
      (share.planRecordId ? plansById.get(share.planRecordId) : undefined) ??
      (input.billingPlans ?? []).find(
        (candidate) => candidate.billingAccountId === share.billingAccountId,
      );

    if (
      share.windowKind === "five_hour" ||
      share.windowKind === "daily" ||
      share.windowKind === "weekly"
    ) {
      hasUnknownSubscriptionAllocation = true;
      unknownReasons.add("short_window_non_attributable");
      subscriptionAllocations.push({
        billingAccountId: share.billingAccountId,
        planRecordId: plan?.planRecordId ?? share.planRecordId ?? null,
        planLabel: plan?.planLabel ?? null,
        windowKind: share.windowKind,
        windowLabel: share.windowLabel ?? null,
        observedWindowDeltaPercent: share.observedWindowDeltaPercent ?? null,
        attributableCycleShare: null,
        allocatedAmount: null,
        status: "unknown_short_window",
        reason:
          "Short-horizon quota window delta cannot be multiplied by a monthly subscription bill.",
      });
      continue;
    }

    if (share.windowKind === "shared_pool") {
      hasUnknownSubscriptionAllocation = true;
      unknownReasons.add("shared_pool_unattributable");
      subscriptionAllocations.push({
        billingAccountId: share.billingAccountId,
        planRecordId: plan?.planRecordId ?? share.planRecordId ?? null,
        planLabel: plan?.planLabel ?? null,
        windowKind: "shared_pool",
        windowLabel: share.windowLabel ?? null,
        observedWindowDeltaPercent: share.observedWindowDeltaPercent ?? null,
        attributableCycleShare: null,
        allocatedAmount: null,
        status: "unknown_shared_pool",
        reason:
          "Shared subscription pool lacks an isolated billing-cycle denominator for this task.",
      });
      continue;
    }

    if (
      share.windowKind === "billing_cycle" &&
      plan !== undefined &&
      share.attributableCycleShare !== undefined &&
      share.attributableCycleShare !== null &&
      Number.isFinite(share.attributableCycleShare) &&
      share.attributableCycleShare >= 0 &&
      share.attributableCycleShare <= 1
    ) {
      const allocated: CurrencyAmount = {
        currency: plan.currency,
        amount: roundCurrencyAmount(plan.paidAmount * share.attributableCycleShare),
      };
      addCurrencyAmount(subscriptionAllocationMap, allocated);
      costSources.add("subscription_allocated");
      subscriptionAllocations.push({
        billingAccountId: share.billingAccountId,
        planRecordId: plan.planRecordId,
        planLabel: plan.planLabel,
        windowKind: "billing_cycle",
        windowLabel: share.windowLabel ?? plan.planLabel,
        observedWindowDeltaPercent: share.observedWindowDeltaPercent ?? null,
        attributableCycleShare: share.attributableCycleShare,
        allocatedAmount: allocated,
        status: "attributed",
        reason: null,
      });
    } else {
      hasUnknownSubscriptionAllocation = true;
      unknownReasons.add("missing_subscription_bill_or_cycle_share");
      subscriptionAllocations.push({
        billingAccountId: share.billingAccountId,
        planRecordId: plan?.planRecordId ?? share.planRecordId ?? null,
        planLabel: plan?.planLabel ?? null,
        windowKind: share.windowKind,
        windowLabel: share.windowLabel ?? null,
        observedWindowDeltaPercent: share.observedWindowDeltaPercent ?? null,
        attributableCycleShare: null,
        allocatedAmount: null,
        status: "unknown_missing_bill",
        reason: "Billing-period payment record or verifiable cycle denominator is unavailable.",
      });
    }
  }

  // Verify every subscription account that consumed tokens has an attributed billing-cycle share;
  // otherwise keep subscription attempts unallocated and mark cost completeness incomplete.
  const attributedSubscriptionAccounts = new Set(
    subscriptionAllocations
      .filter((entry) => entry.status === "attributed")
      .map((entry) => entry.billingAccountId),
  );
  for (const accountKey of subscriptionAccountsUsed) {
    if (!attributedSubscriptionAccounts.has(accountKey)) {
      hasUnknownSubscriptionAllocation = true;
      unknownReasons.add("missing_subscription_bill_or_cycle_share");
    }
  }
  for (const { index, accountKey } of subscriptionAttemptIndices) {
    const entry = attempts[index];
    if (!entry) continue;
    if (attributedSubscriptionAccounts.has(accountKey)) {
      attempts[index] = { ...entry, costSource: "subscription_allocated" };
      costSources.add("subscription_allocated");
    } else {
      costSources.add("unpriced");
    }
  }

  for (const reason of input.partialCoverageReasons ?? []) {
    unknownReasons.add(reason);
  }
  const hasPartialCoverage = (input.partialCoverageReasons?.length ?? 0) > 0;

  // Ledger 1: Task resource cost = API/overage + verifiable subscription allocation;
  // Incremental cash = API/overage only (already-paid subscription stays out of incremental cash).
  const taskResourceCostMap = new Map<CurrencyCode, number>(apiAndOverageMap);
  for (const [currency, amount] of subscriptionAllocationMap) {
    addCurrencyAmount(taskResourceCostMap, { currency, amount });
  }

  const apiAndOverageByCurrency = toSortedCurrencyAmounts(apiAndOverageMap);
  const subscriptionAllocationByCurrency = toSortedCurrencyAmounts(subscriptionAllocationMap);
  const taskResourceCostByCurrency = toSortedCurrencyAmounts(taskResourceCostMap);
  const incrementalCashByCurrency = apiAndOverageByCurrency;

  const conversion = convertCurrencyTotals(
    taskResourceCostByCurrency,
    input.targetCurrency,
    input.exchangeRates,
  );
  if (taskResourceCostByCurrency.length > 1 && conversion.converted === null) {
    unknownReasons.add("mixed_currency_no_exchange_rate");
  }

  const costCompleteness: TaskAccountingCompleteness =
    taskResourceCostByCurrency.length === 0 && (hasUnpricedPayg || hasUnknownSubscriptionAllocation)
      ? "unknown"
      : hasUnpricedPayg || hasUnknownSubscriptionAllocation
        ? "partial"
        : "complete";

  const cost: TaskCostBreakdown = {
    apiAndOverageByCurrency,
    subscriptionAllocationByCurrency,
    taskResourceCostByCurrency,
    incrementalCashByCurrency,
    ...(conversion.converted === null ? {} : { convertedTaskResourceCost: conversion.converted }),
    ...(conversion.applied.length === 0 ? {} : { exchangeRatesApplied: [...conversion.applied] }),
    publicApiEquivalentUsd: hasAnyPublicApiEquivalent
      ? roundCurrencyAmount(publicApiEquivalentUsdTotal)
      : null,
    subscriptionAllocations,
    costSources: [...costSources],
    rateVersions: [...rateVersions],
    completeness: costCompleteness,
    unknownReasons: [...unknownReasons],
  };

  // Step 4: Timeline & end-to-end delivery duration (wall-clock counted once across parallel branches).
  const observationStartMs = effectiveObservations
    .map((item) => item.observation.startedAtMs)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  const observationEndMs = effectiveObservations
    .map((item) => item.observation.completedAtMs)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));

  const receivedAtMs =
    input.receivedAtMs ?? (observationStartMs.length > 0 ? Math.min(...observationStartMs) : null);
  const terminalEndMs =
    input.finalAcceptedAtMs ??
    input.endedAtMs ??
    (input.terminalState === "running"
      ? input.nowMs
      : observationEndMs.length > 0
        ? Math.max(...observationEndMs)
        : input.nowMs);
  const endToEndMs =
    receivedAtMs !== null && terminalEndMs >= receivedAtMs
      ? Math.max(0, Math.round(terminalEndMs - receivedAtMs))
      : 0;

  const activeIntervals: Array<readonly [number, number]> = [];
  const waitIntervals: Array<readonly [number, number]> = [];
  for (const span of input.timelineSpans ?? []) {
    if (span.kind === "active_model") {
      activeIntervals.push([span.startedAtMs, span.endedAtMs]);
    } else if (span.kind === "human_wait") {
      waitIntervals.push([span.startedAtMs, span.endedAtMs]);
    }
  }
  if (activeIntervals.length === 0) {
    for (const item of effectiveObservations) {
      if (item.observation.startedAtMs != null) {
        activeIntervals.push([
          item.observation.startedAtMs,
          item.observation.completedAtMs ?? terminalEndMs,
        ]);
      }
    }
  }

  const activeModelMs = Math.round(intervalDuration(activeIntervals));
  const humanWaitMs = Math.round(intervalDuration(waitIntervals));
  const criticalPathMs = computeCriticalPathMs(input.timelineSpans ?? [], endToEndMs);

  const duration: TaskDurationMetrics = {
    receivedAt: receivedAtMs !== null ? isoFromMillis(receivedAtMs) : null,
    finalAcceptedAt:
      input.finalAcceptedAtMs != null ? isoFromMillis(input.finalAcceptedAtMs) : null,
    endedAt: input.endedAtMs != null ? isoFromMillis(input.endedAtMs) : null,
    terminalState: input.terminalState,
    endToEndMs,
    activeModelMs,
    humanWaitMs,
    criticalPathMs,
    reworkCount: Math.max(0, Math.trunc(input.reworkCount ?? 0)),
    firstPassAccepted: input.firstPassAccepted ?? null,
  };

  const overallCompleteness: TaskAccountingCompleteness =
    allTokens.totalTokens === 0 && effectiveObservations.length === 0
      ? "unknown"
      : hasUnclassifiedModel ||
          unreconciledOverlapTokens > 0 ||
          costCompleteness !== "complete" ||
          hasPartialCoverage ||
          input.coverageScope === "thread_level"
        ? "partial"
        : "complete";

  return {
    taskId: input.taskId,
    rootThreadId: input.rootThreadId,
    title: input.title ?? null,
    ...(input.strategy === undefined ? {} : { strategy: input.strategy }),
    routesUsed: [...new Set(input.routesUsed ?? [])],
    coverageScope: input.coverageScope,
    completeness: overallCompleteness,
    premiumModelCriteria: [...premiumCriteria],
    premiumTokens,
    standardTokens,
    economyTokens,
    unclassifiedTokens,
    allTokens,
    unreconciledOverlapTokens,
    duplicatesDropped,
    parentSummaryCoveredCount,
    cost,
    duration,
    attempts,
    subtaskCount: Math.max(0, Math.trunc(input.subtaskCount ?? 0)),
    modelSwitchCount: Math.max(0, Math.trunc(input.modelSwitchCount ?? 0)),
    extraRoutingCallCount: Math.max(0, Math.trunc(input.extraRoutingCallCount ?? 0)),
    unknownReasons: [...unknownReasons],
  };
}

/**
 * Computes Ledger 2 (Billing-Period Actual Spend) across one or more task ledgers and billing-cycle
 * subscription payment records. Each payment account's cycle subscription fee is counted ONCE,
 * plus actual pay-as-you-go API / overage spend (never adding in-plan calls at API list prices).
 */
export function buildBillingPeriodActualLedger(input: {
  readonly billingPlans: ReadonlyArray<BillingCyclePlanRecord>;
  readonly taskLedgers: ReadonlyArray<TaskAccountingLedger>;
  readonly extraApiSpendByAccount?: ReadonlyArray<{
    readonly billingAccountId: string;
    readonly label?: string | undefined;
    readonly amount: CurrencyAmount;
    readonly timestampMs?: number | null | undefined;
    readonly status?: BillingPeriodActualItem["status"] | undefined;
    readonly reason?: string | undefined;
  }>;
  readonly extraUnknownReasons?: ReadonlyArray<string> | undefined;
}): BillingPeriodActualLedger {
  const unknownReasons = new Set<string>(input.extraUnknownReasons ?? []);
  const items: Array<BillingPeriodActualItem> = [];
  const totalByCurrency = new Map<CurrencyCode, number>();

  // Deduplicate subscription bills by `(billingAccountId, periodStart, periodEnd, planRecordId)`.
  const seenPlanKeys = new Set<string>();
  const dedupedPlans: Array<{
    readonly plan: BillingCyclePlanRecord;
    readonly startMs: number;
    readonly endMs: number;
  }> = [];
  for (const plan of input.billingPlans) {
    const key = `${plan.billingAccountId}\0${plan.periodStart}\0${plan.periodEnd}\0${plan.planRecordId}`;
    if (seenPlanKeys.has(key)) continue;
    seenPlanKeys.add(key);
    dedupedPlans.push({
      plan,
      startMs: Date.parse(plan.periodStart),
      endMs: Date.parse(plan.periodEnd),
    });
  }

  interface ActualChargeEntry {
    readonly accountId: string;
    readonly label: string;
    readonly amount: CurrencyAmount;
    readonly timestampMs: number | null;
    readonly status: BillingPeriodActualItem["status"];
    readonly reason: string | null;
  }

  const charges: Array<ActualChargeEntry> = [];
  let publicApiEquivalentUsd = 0;
  let hasPublicApiEquivalent = false;
  let hasEstimatedOrUnknown = (input.extraUnknownReasons?.length ?? 0) > 0;

  for (const extra of input.extraApiSpendByAccount ?? []) {
    if (!Number.isFinite(extra.amount.amount) || extra.amount.amount <= 0) continue;
    const status = extra.status ?? "verified";
    if (status !== "verified") {
      hasEstimatedOrUnknown = true;
      if (extra.reason) unknownReasons.add(extra.reason);
    }
    charges.push({
      accountId: extra.billingAccountId,
      label: extra.label ?? extra.billingAccountId,
      amount: {
        currency: extra.amount.currency,
        amount: roundCurrencyAmount(extra.amount.amount),
      },
      timestampMs:
        typeof extra.timestampMs === "number" && Number.isFinite(extra.timestampMs)
          ? extra.timestampMs
          : null,
      status,
      reason: extra.reason ?? null,
    });
  }

  // Track already-counted attempt/request IDs across tasks so shared bill entries never double-count.
  const seenAttemptKeys = new Set<string>();
  for (const ledger of input.taskLedgers) {
    if (ledger.cost.publicApiEquivalentUsd !== null) {
      publicApiEquivalentUsd += ledger.cost.publicApiEquivalentUsd;
      hasPublicApiEquivalent = true;
    }
    if (ledger.cost.completeness !== "complete") {
      hasEstimatedOrUnknown = true;
    }
    for (const attempt of ledger.attempts) {
      if (
        attempt.costAmount === null ||
        attempt.costSource === "subscription_allocated" ||
        attempt.costSource === "public_api_equivalent" ||
        attempt.costSource === "unpriced"
      ) {
        continue;
      }
      const key = attempt.nativeRequestId ?? `${attempt.threadId}:${attempt.attemptId}`;
      if (seenAttemptKeys.has(key)) continue;
      seenAttemptKeys.add(key);
      const accountId = attempt.billingAccountId ?? `api:${attempt.providerInstanceId}`;
      const isEstimated = attempt.costSource === "connection_rate";
      if (isEstimated) {
        hasEstimatedOrUnknown = true;
        unknownReasons.add("connection_rate_estimate");
      }
      const rawTs = attempt.completedAt ?? attempt.startedAt;
      const parsedTs = rawTs !== null ? Date.parse(rawTs) : Number.NaN;
      charges.push({
        accountId,
        label: accountId,
        amount: {
          currency: attempt.costAmount.currency,
          amount: roundCurrencyAmount(attempt.costAmount.amount),
        },
        timestampMs: Number.isFinite(parsedTs) ? parsedTs : null,
        status: isEstimated ? "estimated" : "verified",
        reason: isEstimated ? "connection_rate_estimate" : null,
      });
    }
  }

  // Assign each documented API/overage charge AT MOST ONCE to a single matching billing plan
  // (matching account, currency, and billing period when timestamped) or to a standalone account bucket.
  const planChargesByIndex = new Map<number, Array<ActualChargeEntry>>();
  const standaloneChargesByAccount = new Map<string, Array<ActualChargeEntry>>();

  for (const charge of charges) {
    let matchedPlanIndex = -1;
    const sameAccountPlans = dedupedPlans
      .map((entry, idx) => ({ ...entry, idx }))
      .filter((entry) => entry.plan.billingAccountId === charge.accountId);

    if (sameAccountPlans.length > 0) {
      if (charge.timestampMs !== null) {
        // Prefer a plan whose [periodStart, periodEnd] covers this charge AND matches currency.
        const exactPeriodCurrency = sameAccountPlans.find(
          (entry) =>
            entry.plan.currency === charge.amount.currency &&
            Number.isFinite(entry.startMs) &&
            Number.isFinite(entry.endMs) &&
            charge.timestampMs! >= entry.startMs &&
            charge.timestampMs! <= entry.endMs,
        );
        if (exactPeriodCurrency !== undefined) {
          matchedPlanIndex = exactPeriodCurrency.idx;
        } else {
          const exactPeriodAnyCurrency = sameAccountPlans.find(
            (entry) =>
              Number.isFinite(entry.startMs) &&
              Number.isFinite(entry.endMs) &&
              charge.timestampMs! >= entry.startMs &&
              charge.timestampMs! <= entry.endMs,
          );
          if (exactPeriodAnyCurrency !== undefined) {
            matchedPlanIndex = exactPeriodAnyCurrency.idx;
          }
        }
      } else {
        // Untimestamped charge: attach ONCE to the newest same-currency plan (or newest plan on the account).
        const sortedNewest = [...sameAccountPlans].sort((left, right) => right.endMs - left.endMs);
        const currencyMatch = sortedNewest.find(
          (entry) => entry.plan.currency === charge.amount.currency,
        );
        matchedPlanIndex = (currencyMatch ?? sortedNewest[0]!).idx;
      }
    }

    if (matchedPlanIndex >= 0) {
      const bucket = planChargesByIndex.get(matchedPlanIndex) ?? [];
      bucket.push(charge);
      planChargesByIndex.set(matchedPlanIndex, bucket);
    } else {
      const bucket = standaloneChargesByAccount.get(charge.accountId) ?? [];
      bucket.push(charge);
      standaloneChargesByAccount.set(charge.accountId, bucket);
    }
  }

  for (let idx = 0; idx < dedupedPlans.length; idx += 1) {
    const { plan } = dedupedPlans[idx]!;
    const itemTotals = new Map<CurrencyCode, number>();
    const subscriptionPaid: CurrencyAmount = {
      currency: plan.currency,
      amount: roundCurrencyAmount(plan.paidAmount),
    };
    addCurrencyAmount(itemTotals, subscriptionPaid);
    addCurrencyAmount(totalByCurrency, subscriptionPaid);

    const assignedCharges = planChargesByIndex.get(idx) ?? [];
    const assignedByCurrency = new Map<CurrencyCode, number>();
    const itemReasons = new Set<string>();
    let itemStatus: BillingPeriodActualItem["status"] = plan.status;
    if (plan.status !== "verified") {
      hasEstimatedOrUnknown = true;
      const reason = `plan_status_${plan.status}`;
      itemReasons.add(reason);
      unknownReasons.add(`${reason}:${plan.planRecordId}`);
    }
    for (const charge of assignedCharges) {
      addCurrencyAmount(assignedByCurrency, charge.amount);
      addCurrencyAmount(itemTotals, charge.amount);
      addCurrencyAmount(totalByCurrency, charge.amount);
      if (charge.status !== "verified") {
        if (itemStatus === "verified") itemStatus = charge.status;
        if (charge.reason) itemReasons.add(charge.reason);
      }
    }
    const additionalSameCurrency = assignedByCurrency.get(plan.currency);
    const additionalApi: CurrencyAmount | null =
      additionalSameCurrency !== undefined
        ? { currency: plan.currency, amount: roundCurrencyAmount(additionalSameCurrency) }
        : null;

    items.push({
      billingAccountId: plan.billingAccountId,
      planRecordId: plan.planRecordId,
      label: plan.planLabel,
      periodStart: plan.periodStart,
      periodEnd: plan.periodEnd,
      subscriptionPaid,
      additionalApiAndOverage: additionalApi,
      totalActualByCurrency: toSortedCurrencyAmounts(itemTotals),
      status: itemStatus,
      unknownReasons: [...itemReasons],
    });
  }

  for (const [accountId, accountCharges] of standaloneChargesByAccount) {
    const currencyMap = new Map<CurrencyCode, number>();
    const itemReasons = new Set<string>();
    let itemStatus: BillingPeriodActualItem["status"] = "verified";
    let label = accountId;
    for (const charge of accountCharges) {
      label = charge.label;
      addCurrencyAmount(currencyMap, charge.amount);
      if (charge.status !== "verified") {
        if (itemStatus === "verified") itemStatus = charge.status;
        if (charge.reason) itemReasons.add(charge.reason);
      }
    }
    const totals = toSortedCurrencyAmounts(currencyMap);
    for (const amount of totals) {
      addCurrencyAmount(totalByCurrency, amount);
    }
    const primary = totals[0] ?? null;
    items.push({
      billingAccountId: accountId,
      planRecordId: null,
      label,
      periodStart: null,
      periodEnd: null,
      subscriptionPaid: null,
      additionalApiAndOverage: primary,
      totalActualByCurrency: totals,
      status: itemStatus,
      unknownReasons: [...itemReasons],
    });
  }

  const totalActualByCurrency = toSortedCurrencyAmounts(totalByCurrency);
  const status: BillingPeriodActualLedger["status"] =
    items.length === 0 ? "unknown" : hasEstimatedOrUnknown ? "estimated" : "verified";

  if (items.length === 0) {
    unknownReasons.add("no_billing_records");
  }

  return {
    items,
    totalActualByCurrency,
    publicApiEquivalentUsd: hasPublicApiEquivalent
      ? roundCurrencyAmount(publicApiEquivalentUsd)
      : null,
    status,
    unknownReasons: [...unknownReasons],
  };
}
