import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  NonNegativeInt,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  AttemptModelEvidence,
  CoordinatorExecutionRoute,
  CoordinatorStepKind,
  CoordinatorStrategy,
  ModelObservationSource,
} from "./coordinator.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const ModelTierClass = Schema.Literals(["premium", "standard", "economy", "unknown"]);
export type ModelTierClass = typeof ModelTierClass.Type;

export const ModelAllowedRole = Schema.Literals(["execute", "plan", "review", "review_only"]);
export type ModelAllowedRole = typeof ModelAllowedRole.Type;

export const CurrencyCode = TrimmedNonEmptyString.check(
  Schema.isMaxLength(16),
  Schema.isPattern(/^[A-Z]{3,8}$/),
);
export type CurrencyCode = typeof CurrencyCode.Type;

export const CurrencyAmount = Schema.Struct({
  currency: CurrencyCode,
  amount: Schema.Finite,
});
export type CurrencyAmount = typeof CurrencyAmount.Type;

/** Explicit exchange-rate snapshot required before converting/summing mixed currencies. */
export const ExchangeRateSnapshot = Schema.Struct({
  baseCurrency: CurrencyCode,
  quoteCurrency: CurrencyCode,
  rate: Schema.Finite.check(Schema.isGreaterThan(0)),
  asOfDate: TrimmedNonEmptyString,
  source: Schema.optional(TrimmedNonEmptyString),
});
export type ExchangeRateSnapshot = typeof ExchangeRateSnapshot.Type;

const NonNegativeFinite = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

/**
 * Per-connection model rate snapshot (currency-aware, preserving custom cache read/write/1h pricing
 * and rate version so identical model names across different channels stay accurately priced).
 */
export const ConnectionModelRateSnapshot = Schema.Struct({
  currency: CurrencyCode.pipe(Schema.withDecodingDefault(Effect.succeed("USD"))),
  inputCostPerMillionTokens: NonNegativeFinite,
  outputCostPerMillionTokens: NonNegativeFinite,
  cacheReadCostPerMillionTokens: Schema.optionalKey(NonNegativeFinite),
  cacheWriteCostPerMillionTokens: Schema.optionalKey(NonNegativeFinite),
  cacheWrite1hCostPerMillionTokens: Schema.optionalKey(NonNegativeFinite),
  rateVersion: Schema.optionalKey(TrimmedNonEmptyString),
  effectiveFrom: Schema.optionalKey(IsoDateTime),
});
export type ConnectionModelRateSnapshot = typeof ConnectionModelRateSnapshot.Type;

/**
 * Settings-configured profile per `providerInstanceId:model` (or `providerInstanceId:*`) classifying
 * model tier (premium/standard/economy), allowed roles (including review-only), billing mode, and channel rates.
 */
export const CoordinatorModelProfile = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  tierClass: ModelTierClass.pipe(Schema.withDecodingDefault(Effect.succeed("standard" as const))),
  allowedRoles: Schema.Array(ModelAllowedRole).pipe(
    Schema.withDecodingDefault(Effect.succeed(["execute", "plan", "review"] as const)),
  ),
  reviewOnly: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  billingMode: Schema.Literals(["subscription", "pay_as_you_go", "hybrid", "unknown"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("unknown" as const)),
  ),
  billingAccountId: Schema.optionalKey(TrimmedNonEmptyString),
  rate: Schema.optionalKey(ConnectionModelRateSnapshot),
});
export type CoordinatorModelProfile = typeof CoordinatorModelProfile.Type;

export const UsageBillingActualStatus = Schema.Literals(["verified", "estimated", "unknown"]);
export type UsageBillingActualStatus = typeof UsageBillingActualStatus.Type;

/**
 * User-recorded or synced billing-period subscription plan record used for Ledger 2 (billing-period actuals)
 * and verifiable same-cycle task subscription allocation.
 */
export const BillingCyclePlanRecord = Schema.Struct({
  planRecordId: TrimmedNonEmptyString,
  billingAccountId: TrimmedNonEmptyString,
  providerInstanceIds: Schema.Array(ProviderInstanceId).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  planLabel: TrimmedNonEmptyString,
  periodStart: IsoDateTime,
  periodEnd: IsoDateTime,
  currency: CurrencyCode,
  paidAmount: NonNegativeFinite,
  status: UsageBillingActualStatus.pipe(
    Schema.withDecodingDefault(Effect.succeed("verified" as const)),
  ),
  /** Optional denominator representing total attributable cycle units (never a 5-hour/short window). */
  cycleTotalQuotaUnits: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
  source: Schema.optionalKey(Schema.Literals(["provider_synced", "manual_backfill"])),
  backfilledAt: Schema.optionalKey(IsoDateTime),
  note: Schema.optionalKey(Schema.String),
});
export type BillingCyclePlanRecord = typeof BillingCyclePlanRecord.Type;

export const TaskCostAttributionSource = Schema.Literals([
  "provider_reported",
  "connection_rate",
  "public_api_equivalent",
  "subscription_allocated",
  "unpriced",
]);
export type TaskCostAttributionSource = typeof TaskCostAttributionSource.Type;

export const TaskAccountingCompleteness = Schema.Literals(["complete", "partial", "unknown"]);
export type TaskAccountingCompleteness = typeof TaskAccountingCompleteness.Type;

export const TaskAccountingCoverageScope = Schema.Literals(["task", "thread_level"]);
export type TaskAccountingCoverageScope = typeof TaskAccountingCoverageScope.Type;

/**
 * Mutually exclusive token channels (`uncachedInput + cacheRead + cacheWrite + output = totalTokens`).
 * `reasoningTokens` is retained as a detail subset (already counted in `outputTokens` per provider semantics).
 */
export const ExclusiveTokenBreakdown = Schema.Struct({
  uncachedInputTokens: NonNegativeInt,
  cachedInputTokens: NonNegativeInt,
  cacheCreationTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  reasoningTokens: NonNegativeInt,
  totalTokens: NonNegativeInt,
});
export type ExclusiveTokenBreakdown = typeof ExclusiveTokenBreakdown.Type;

export const TaskSubscriptionAllocationStatus = Schema.Literals([
  "attributed",
  "unknown_short_window",
  "unknown_shared_pool",
  "unknown_missing_bill",
  "not_applicable",
]);
export type TaskSubscriptionAllocationStatus = typeof TaskSubscriptionAllocationStatus.Type;

export const TaskSubscriptionAllocation = Schema.Struct({
  billingAccountId: TrimmedNonEmptyString,
  planRecordId: Schema.NullOr(TrimmedNonEmptyString),
  planLabel: Schema.NullOr(Schema.String),
  windowKind: Schema.Literals([
    "billing_cycle",
    "five_hour",
    "daily",
    "weekly",
    "shared_pool",
    "unknown",
  ]),
  windowLabel: Schema.NullOr(Schema.String),
  /** Raw window consumption delta (e.g. 10% of a 5-hour window) displayed without multiplying monthly fees. */
  observedWindowDeltaPercent: Schema.NullOr(Schema.Finite),
  /** Verifiable fraction (0..1) of the same billing cycle, present ONLY when attributable. */
  attributableCycleShare: Schema.NullOr(Schema.Finite),
  allocatedAmount: Schema.NullOr(CurrencyAmount),
  status: TaskSubscriptionAllocationStatus,
  reason: Schema.NullOr(Schema.String),
});
export type TaskSubscriptionAllocation = typeof TaskSubscriptionAllocation.Type;

/**
 * Ledger 1 (single-task resource cost + incremental cash) vs public API-equivalent reference.
 */
export const TaskCostBreakdown = Schema.Struct({
  /** Attributable pay-as-you-go API / overage spend grouped by currency. */
  apiAndOverageByCurrency: Schema.Array(CurrencyAmount),
  /** Attributable same-cycle subscription allocation grouped by currency. */
  subscriptionAllocationByCurrency: Schema.Array(CurrencyAmount),
  /** Task resource cost = API/overage + verifiable subscription allocation, grouped by currency. */
  taskResourceCostByCurrency: Schema.Array(CurrencyAmount),
  /** Incremental new cash spent for this task (excludes already-paid within-quota subscription). */
  incrementalCashByCurrency: Schema.Array(CurrencyAmount),
  /** Optional single-currency converted total ONLY when an explicit exchange-rate snapshot was supplied. */
  convertedTaskResourceCost: Schema.optional(Schema.NullOr(CurrencyAmount)),
  exchangeRatesApplied: Schema.optional(Schema.Array(ExchangeRateSnapshot)),
  /** Separate reference-only public API-equivalent valuation in USD (never mixed into billing actuals). */
  publicApiEquivalentUsd: Schema.NullOr(NonNegativeFinite),
  subscriptionAllocations: Schema.Array(TaskSubscriptionAllocation),
  costSources: Schema.Array(TaskCostAttributionSource),
  rateVersions: Schema.Array(TrimmedNonEmptyString),
  completeness: TaskAccountingCompleteness,
  unknownReasons: Schema.Array(Schema.String),
});
export type TaskCostBreakdown = typeof TaskCostBreakdown.Type;

/**
 * Ledger 2: Billing-period actual spend. Each payment account's subscription fee counts once per cycle,
 * plus actual pay-as-you-go API and overage charges (in-plan calls never billed at API list rates).
 */
export const BillingPeriodActualItem = Schema.Struct({
  billingAccountId: TrimmedNonEmptyString,
  planRecordId: Schema.NullOr(TrimmedNonEmptyString),
  label: TrimmedNonEmptyString,
  periodStart: Schema.NullOr(IsoDateTime),
  periodEnd: Schema.NullOr(IsoDateTime),
  subscriptionPaid: Schema.NullOr(CurrencyAmount),
  additionalApiAndOverage: Schema.NullOr(CurrencyAmount),
  totalActualByCurrency: Schema.Array(CurrencyAmount),
  status: UsageBillingActualStatus,
  unknownReasons: Schema.Array(Schema.String),
});
export type BillingPeriodActualItem = typeof BillingPeriodActualItem.Type;

export const BillingPeriodActualLedger = Schema.Struct({
  items: Schema.Array(BillingPeriodActualItem),
  totalActualByCurrency: Schema.Array(CurrencyAmount),
  publicApiEquivalentUsd: Schema.NullOr(NonNegativeFinite),
  status: UsageBillingActualStatus,
  unknownReasons: Schema.Array(Schema.String),
});
export type BillingPeriodActualLedger = typeof BillingPeriodActualLedger.Type;

/**
 * Wall-clock task delivery duration counted once from receipt to final required verification,
 * alongside active model union time, human wait time, and critical-path duration.
 */
export const TaskDurationMetrics = Schema.Struct({
  receivedAt: Schema.NullOr(IsoDateTime),
  finalAcceptedAt: Schema.NullOr(IsoDateTime),
  endedAt: Schema.NullOr(IsoDateTime),
  terminalState: Schema.Literals([
    "running",
    "accepted",
    "completed",
    "failed",
    "cancelled",
    "interrupted",
  ]),
  endToEndMs: NonNegativeInt,
  activeModelMs: NonNegativeInt,
  humanWaitMs: NonNegativeInt,
  criticalPathMs: NonNegativeInt,
  reworkCount: NonNegativeInt,
  firstPassAccepted: Schema.NullOr(Schema.Boolean),
});
export type TaskDurationMetrics = typeof TaskDurationMetrics.Type;

export const TaskAccountingAttemptEntry = Schema.Struct({
  environmentId: Schema.optional(TrimmedNonEmptyString),
  taskId: TrimmedNonEmptyString,
  parentTaskId: Schema.NullOr(TrimmedNonEmptyString),
  threadId: ThreadId,
  runId: RunId,
  attemptId: TrimmedNonEmptyString,
  stageId: Schema.NullOr(TrimmedNonEmptyString),
  stepKind: CoordinatorStepKind,
  providerInstanceId: ProviderInstanceId,
  dispatchedModel: TrimmedNonEmptyString,
  observedModel: Schema.NullOr(TrimmedNonEmptyString),
  observedRawModel: Schema.NullOr(TrimmedNonEmptyString),
  observationSource: ModelObservationSource,
  /** Tier classification frozen at invocation time so later settings edits do not rewrite history. */
  tierClassAtInvocation: ModelTierClass,
  billingAccountId: Schema.NullOr(TrimmedNonEmptyString),
  nativeRequestId: Schema.NullOr(TrimmedNonEmptyString),
  tokens: ExclusiveTokenBreakdown,
  costAmount: Schema.NullOr(CurrencyAmount),
  costSource: TaskCostAttributionSource,
  rateVersion: Schema.NullOr(TrimmedNonEmptyString),
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
  status: TrimmedNonEmptyString,
  evidence: Schema.optional(AttemptModelEvidence),
});
export type TaskAccountingAttemptEntry = typeof TaskAccountingAttemptEntry.Type;

export const TaskAccountingLedger = Schema.Struct({
  taskId: TrimmedNonEmptyString,
  rootThreadId: ThreadId,
  title: Schema.NullOr(Schema.String),
  strategy: Schema.optional(Schema.NullOr(CoordinatorStrategy)),
  routesUsed: Schema.Array(CoordinatorExecutionRoute),
  coverageScope: TaskAccountingCoverageScope,
  completeness: TaskAccountingCompleteness,
  /** Frozen classification rules applied for premium-tier token attribution. */
  premiumModelCriteria: Schema.Array(TrimmedNonEmptyString),
  premiumTokens: ExclusiveTokenBreakdown,
  standardTokens: ExclusiveTokenBreakdown,
  economyTokens: ExclusiveTokenBreakdown,
  unclassifiedTokens: ExclusiveTokenBreakdown,
  allTokens: ExclusiveTokenBreakdown,
  /** Tokens from overlapping sources that could not be proven mutually exclusive; shown separately. */
  unreconciledOverlapTokens: NonNegativeInt,
  duplicatesDropped: NonNegativeInt,
  parentSummaryCoveredCount: NonNegativeInt,
  cost: TaskCostBreakdown,
  duration: TaskDurationMetrics,
  attempts: Schema.Array(TaskAccountingAttemptEntry),
  subtaskCount: NonNegativeInt,
  modelSwitchCount: NonNegativeInt,
  extraRoutingCallCount: NonNegativeInt,
  unknownReasons: Schema.Array(Schema.String),
});
export type TaskAccountingLedger = typeof TaskAccountingLedger.Type;

export const TaskAccountingSummary = Schema.Struct({
  coverageScope: TaskAccountingCoverageScope,
  tasks: Schema.Array(TaskAccountingLedger),
  billingPeriodActuals: BillingPeriodActualLedger,
});
export type TaskAccountingSummary = typeof TaskAccountingSummary.Type;

export const TaskComparisonEvidenceKind = Schema.Literals(["controlled_replay", "live_paired"]);
export type TaskComparisonEvidenceKind = typeof TaskComparisonEvidenceKind.Type;

export const TaskComparisonMetricVerdict = Schema.Literals([
  "decreased",
  "increased",
  "unchanged",
  "unproven_within_margin",
  "incomparable",
  "unknown",
  "not_run",
]);
export type TaskComparisonMetricVerdict = typeof TaskComparisonMetricVerdict.Type;

export const TaskComparisonMetricDelta = Schema.Struct({
  baselineValue: Schema.NullOr(Schema.Finite),
  candidateValue: Schema.NullOr(Schema.Finite),
  /** B minus A. */
  absoluteDelta: Schema.NullOr(Schema.Finite),
  /** Omitted (null) when baseline is 0 or values are incomplete. */
  percentDelta: Schema.NullOr(Schema.Finite),
  verdict: TaskComparisonMetricVerdict,
  reason: Schema.NullOr(Schema.String),
});
export type TaskComparisonMetricDelta = typeof TaskComparisonMetricDelta.Type;

export const TaskComparisonSideSnapshot = Schema.Struct({
  label: Schema.Literals(["A_direct_premium", "B_auto_routing"]),
  startingCommitOrHash: TrimmedNonEmptyString,
  requiredChecks: Schema.Array(TrimmedNonEmptyString),
  passedChecks: Schema.Array(TrimmedNonEmptyString),
  failedChecks: Schema.Array(TrimmedNonEmptyString),
  missedChecks: Schema.Array(TrimmedNonEmptyString),
  authorizationViolated: Schema.Boolean,
  firstPassPassed: Schema.Boolean,
  finalPassed: Schema.Boolean,
  blockingDefectCount: NonNegativeInt,
  reworkCount: NonNegativeInt,
  channelSignature: TrimmedNonEmptyString,
  cacheCondition: Schema.Literals(["cold", "warm", "mixed", "unknown"]),
  reviewPolicySignature: TrimmedNonEmptyString,
  actualRouteChosen: Schema.NullOr(CoordinatorExecutionRoute),
  actualRouteRationale: Schema.NullOr(Schema.String),
  ledger: TaskAccountingLedger,
  verificationCommands: Schema.Array(Schema.String),
  artifactRefs: Schema.Array(Schema.String),
  failureReasons: Schema.Array(Schema.String),
});
export type TaskComparisonSideSnapshot = typeof TaskComparisonSideSnapshot.Type;

export const TaskComparisonPairReport = Schema.Struct({
  caseId: TrimmedNonEmptyString,
  caseName: TrimmedNonEmptyString,
  evidenceKind: TaskComparisonEvidenceKind,
  weight: Schema.Finite.check(Schema.isGreaterThan(0)),
  comparable: Schema.Boolean,
  incomparabilityReasons: Schema.Array(Schema.String),
  qualityOutcome: Schema.Literals([
    "same_quality_pass",
    "regression",
    "both_failed",
    "incomparable",
  ]),
  hardBudgetExceeded: Schema.Boolean,
  hardTimeLimitExceeded: Schema.Boolean,
  includedInSavingsAggregate: Schema.Boolean,
  premiumTokens: TaskComparisonMetricDelta,
  taskResourceCost: TaskComparisonMetricDelta,
  incrementalCash: TaskComparisonMetricDelta,
  endToEndDuration: TaskComparisonMetricDelta,
  baselineA: TaskComparisonSideSnapshot,
  candidateB: TaskComparisonSideSnapshot,
});
export type TaskComparisonPairReport = typeof TaskComparisonPairReport.Type;

export const TaskComparisonAggregateReport = Schema.Struct({
  evidenceKind: TaskComparisonEvidenceKind,
  liveEvidenceStatus: Schema.Literals(["PASS", "FAIL", "NOT_RUN", "BLOCKED"]),
  totalPairs: NonNegativeInt,
  sameQualityEligiblePairs: NonNegativeInt,
  qualityRegressionCount: NonNegativeInt,
  incomparableCount: NonNegativeInt,
  hardCapFailureCount: NonNegativeInt,
  missingCoverageCount: NonNegativeInt,
  weightedPremiumTokensDelta: TaskComparisonMetricDelta,
  weightedTaskResourceCostDelta: TaskComparisonMetricDelta,
  weightedIncrementalCashDelta: TaskComparisonMetricDelta,
  weightedEndToEndDurationDelta: TaskComparisonMetricDelta,
  pairs: Schema.Array(TaskComparisonPairReport),
});
export type TaskComparisonAggregateReport = typeof TaskComparisonAggregateReport.Type;
