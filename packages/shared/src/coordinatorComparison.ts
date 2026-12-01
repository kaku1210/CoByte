import type {
  CurrencyCode,
  TaskComparisonAggregateReport,
  TaskComparisonEvidenceKind,
  TaskComparisonMetricDelta,
  TaskComparisonPairReport,
  TaskComparisonSideSnapshot,
} from "@cobyte/contracts";
import { roundCurrencyAmount } from "./coordinatorAccounting.ts";

export interface EvaluateComparisonPairInput {
  readonly caseId: string;
  readonly caseName: string;
  readonly evidenceKind: TaskComparisonEvidenceKind;
  readonly weight?: number | undefined;
  readonly baselineA: TaskComparisonSideSnapshot;
  readonly candidateB: TaskComparisonSideSnapshot;
  /** Optional currency used for comparable task resource / incremental cash deltas. */
  readonly currency?: CurrencyCode | undefined;
  /** Measurement error margin for duration; differences within [-margin, +margin] report unproven. */
  readonly durationMarginMs?: number | undefined;
  /** Optional hard caps for candidate B; breaches are flagged as explicit failures. */
  readonly hardCashBudgetAmount?: number | undefined;
  readonly hardTimeLimitMs?: number | undefined;
}

function sameStringSet(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  const a = new Set(left);
  const b = new Set(right);
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function extractCurrencyAmount(
  amounts: ReadonlyArray<{ readonly currency: CurrencyCode; readonly amount: number }>,
  preferredCurrency?: CurrencyCode | undefined,
): {
  readonly amount: number | null;
  readonly currency: CurrencyCode | null;
  readonly reason: string | null;
} {
  if (amounts.length === 0) {
    return { amount: 0, currency: preferredCurrency ?? null, reason: null };
  }
  if (preferredCurrency !== undefined) {
    const matched = amounts.find((item) => item.currency === preferredCurrency);
    if (matched !== undefined && amounts.length === 1) {
      return { amount: matched.amount, currency: matched.currency, reason: null };
    }
    return {
      amount: null,
      currency: null,
      reason: `Mixed or non-${preferredCurrency} currencies require explicit exchange rates.`,
    };
  }
  if (amounts.length === 1) {
    return { amount: amounts[0]!.amount, currency: amounts[0]!.currency, reason: null };
  }
  return {
    amount: null,
    currency: null,
    reason: "Mixed currencies cannot be summed without an explicit exchange rate snapshot.",
  };
}

function evaluateDelta(input: {
  readonly baseline: number | null;
  readonly candidate: number | null;
  readonly comparable: boolean;
  readonly margin?: number | undefined;
  readonly missingReason?: string | null | undefined;
}): TaskComparisonMetricDelta {
  if (!input.comparable) {
    return {
      baselineValue: input.baseline,
      candidateValue: input.candidate,
      absoluteDelta: null,
      percentDelta: null,
      verdict: "incomparable",
      reason: input.missingReason ?? "Sides are not comparable.",
    };
  }
  if (input.baseline === null || input.candidate === null) {
    return {
      baselineValue: input.baseline,
      candidateValue: input.candidate,
      absoluteDelta: null,
      percentDelta: null,
      verdict: "unknown",
      reason: input.missingReason ?? "Incomplete metric evidence.",
    };
  }
  const absoluteDelta = roundCurrencyAmount(input.candidate - input.baseline);
  // When baseline is zero, report only absolute delta (never divide by zero or invent a percentage).
  const percentDelta =
    input.baseline > 0 ? roundCurrencyAmount((absoluteDelta / input.baseline) * 100) : null;
  const margin = Math.max(0, input.margin ?? 0);
  if (margin > 0 && Math.abs(absoluteDelta) <= margin) {
    return {
      baselineValue: input.baseline,
      candidateValue: input.candidate,
      absoluteDelta,
      percentDelta,
      verdict: "unproven_within_margin",
      reason: `Difference (${absoluteDelta}) falls within measurement margin (±${margin}).`,
    };
  }
  return {
    baselineValue: input.baseline,
    candidateValue: input.candidate,
    absoluteDelta,
    percentDelta,
    verdict: absoluteDelta < 0 ? "decreased" : absoluteDelta > 0 ? "increased" : "unchanged",
    reason: null,
  };
}

/**
 * Evaluates a paired A (direct premium) vs B (auto routing) task run under the OpenSpec
 * comparison protocol: quality regression gates savings eligibility, each dimension
 * (premium tokens, task resource cost, incremental cash, end-to-end duration) is judged
 * independently via `B - A`, and incomplete/incomparable evidence stays explicitly marked.
 */
export function evaluateTaskComparisonPair(
  input: EvaluateComparisonPairInput,
): TaskComparisonPairReport {
  const { baselineA, candidateB } = input;
  const weight = input.weight ?? 1;
  const incomparabilityReasons: Array<string> = [];

  if (baselineA.startingCommitOrHash !== candidateB.startingCommitOrHash) {
    incomparabilityReasons.push("Starting commit or workspace state differs between A and B.");
  }
  if (!sameStringSet(baselineA.requiredChecks, candidateB.requiredChecks)) {
    incomparabilityReasons.push("Required acceptance checks differ between A and B.");
  }
  if (baselineA.reviewPolicySignature !== candidateB.reviewPolicySignature) {
    incomparabilityReasons.push("Independent review policy differs between A and B.");
  }
  if (
    baselineA.cacheCondition !== "unknown" &&
    candidateB.cacheCondition !== "unknown" &&
    baselineA.cacheCondition !== candidateB.cacheCondition
  ) {
    incomparabilityReasons.push(
      `Cache condition mismatch (A=${baselineA.cacheCondition}, B=${candidateB.cacheCondition}).`,
    );
  }

  const comparable = incomparabilityReasons.length === 0;

  const bMissedChecks = candidateB.missedChecks.length > 0;
  const bQualityFailed =
    !candidateB.finalPassed || bMissedChecks || candidateB.authorizationViolated;
  const aQualityPassed =
    baselineA.finalPassed &&
    baselineA.missedChecks.length === 0 &&
    !baselineA.authorizationViolated;

  const qualityOutcome: TaskComparisonPairReport["qualityOutcome"] = !comparable
    ? "incomparable"
    : aQualityPassed && bQualityFailed
      ? "regression"
      : aQualityPassed && !bQualityFailed
        ? "same_quality_pass"
        : "both_failed";

  // Hard budget / time cap checks on B.
  const cashB = extractCurrencyAmount(
    candidateB.ledger.cost.incrementalCashByCurrency,
    input.currency,
  );
  const hardBudgetExceeded =
    input.hardCashBudgetAmount !== undefined &&
    cashB.amount !== null &&
    cashB.amount > input.hardCashBudgetAmount;
  const hardTimeLimitExceeded =
    input.hardTimeLimitMs !== undefined &&
    candidateB.ledger.duration.endToEndMs > input.hardTimeLimitMs;

  const premiumTokensComplete =
    baselineA.ledger.unclassifiedTokens.totalTokens === 0 &&
    candidateB.ledger.unclassifiedTokens.totalTokens === 0 &&
    baselineA.ledger.unreconciledOverlapTokens === 0 &&
    candidateB.ledger.unreconciledOverlapTokens === 0;

  const premiumTokens = evaluateDelta({
    baseline: premiumTokensComplete ? baselineA.ledger.premiumTokens.totalTokens : null,
    candidate: premiumTokensComplete ? candidateB.ledger.premiumTokens.totalTokens : null,
    comparable,
    missingReason: premiumTokensComplete
      ? null
      : "Unclassified or unreconciled model tokens prevent reliable premium token comparison.",
  });

  const costA = extractCurrencyAmount(
    baselineA.ledger.cost.taskResourceCostByCurrency,
    input.currency,
  );
  const costB = extractCurrencyAmount(
    candidateB.ledger.cost.taskResourceCostByCurrency,
    input.currency,
  );
  const costComparable =
    comparable &&
    baselineA.ledger.cost.completeness === "complete" &&
    candidateB.ledger.cost.completeness === "complete" &&
    (costA.currency === null || costB.currency === null || costA.currency === costB.currency);

  const taskResourceCost = evaluateDelta({
    baseline: costComparable ? costA.amount : null,
    candidate: costComparable ? costB.amount : null,
    comparable,
    missingReason:
      costA.reason ??
      costB.reason ??
      (baselineA.ledger.cost.completeness !== "complete" ||
      candidateB.ledger.cost.completeness !== "complete"
        ? "Incomplete task resource cost attribution (e.g. short-window or unpriced usage)."
        : costA.currency !== costB.currency
          ? "Currency mismatch between A and B."
          : null),
  });

  const cashA = extractCurrencyAmount(
    baselineA.ledger.cost.incrementalCashByCurrency,
    input.currency,
  );
  const cashSameCurrency =
    cashA.currency === null || cashB.currency === null || cashA.currency === cashB.currency;
  const incrementalCash = evaluateDelta({
    baseline: cashSameCurrency ? cashA.amount : null,
    candidate: cashSameCurrency ? cashB.amount : null,
    comparable,
    missingReason:
      cashA.reason ??
      cashB.reason ??
      (!cashSameCurrency ? "Currency mismatch for incremental cash." : null),
  });

  const endToEndDuration = evaluateDelta({
    baseline: baselineA.ledger.duration.endToEndMs,
    candidate: candidateB.ledger.duration.endToEndMs,
    comparable,
    margin: input.durationMarginMs,
  });

  const includedInSavingsAggregate =
    comparable &&
    qualityOutcome === "same_quality_pass" &&
    !hardBudgetExceeded &&
    !hardTimeLimitExceeded;

  return {
    caseId: input.caseId,
    caseName: input.caseName,
    evidenceKind: input.evidenceKind,
    weight,
    comparable,
    incomparabilityReasons,
    qualityOutcome,
    hardBudgetExceeded,
    hardTimeLimitExceeded,
    includedInSavingsAggregate,
    premiumTokens,
    taskResourceCost,
    incrementalCash,
    endToEndDuration,
    baselineA,
    candidateB,
  };
}

function aggregateWeightedMetric(
  eligiblePairs: ReadonlyArray<TaskComparisonPairReport>,
  selector: (pair: TaskComparisonPairReport) => TaskComparisonMetricDelta,
  margin?: number | undefined,
): TaskComparisonMetricDelta {
  if (eligiblePairs.length === 0) {
    return {
      baselineValue: null,
      candidateValue: null,
      absoluteDelta: null,
      percentDelta: null,
      verdict: "unknown",
      reason: "No same-quality comparable pairs available.",
    };
  }
  let weightedA = 0;
  let weightedB = 0;
  for (const pair of eligiblePairs) {
    const metric = selector(pair);
    if (metric.baselineValue === null || metric.candidateValue === null) {
      return {
        baselineValue: null,
        candidateValue: null,
        absoluteDelta: null,
        percentDelta: null,
        verdict: "unknown",
        reason: `Pair "${pair.caseId}" has incomplete metric coverage.`,
      };
    }
    weightedA += metric.baselineValue * pair.weight;
    weightedB += metric.candidateValue * pair.weight;
  }
  return evaluateDelta({
    baseline: roundCurrencyAmount(weightedA),
    candidate: roundCurrencyAmount(weightedB),
    comparable: true,
    margin,
  });
}

/**
 * Aggregates paired A/B reports using frozen task weights, excluding quality regressions and
 * hard-cap failures from same-quality savings while explicitly reporting all failure/coverage counts.
 * Controlled-replay runs always report `liveEvidenceStatus: "NOT_RUN"`.
 */
export function aggregateTaskComparisonReports(input: {
  readonly evidenceKind: TaskComparisonEvidenceKind;
  readonly pairs: ReadonlyArray<TaskComparisonPairReport>;
  readonly durationMarginMs?: number | undefined;
}): TaskComparisonAggregateReport {
  const { evidenceKind, pairs } = input;
  const eligible = pairs.filter((pair) => pair.includedInSavingsAggregate);
  const qualityRegressionCount = pairs.filter(
    (pair) => pair.qualityOutcome === "regression",
  ).length;
  const incomparableCount = pairs.filter((pair) => !pair.comparable).length;
  const hardCapFailureCount = pairs.filter(
    (pair) => pair.hardBudgetExceeded || pair.hardTimeLimitExceeded,
  ).length;
  const missingCoverageCount = pairs.filter(
    (pair) =>
      pair.premiumTokens.verdict === "unknown" ||
      pair.taskResourceCost.verdict === "unknown" ||
      pair.incrementalCash.verdict === "unknown",
  ).length;

  const liveEvidenceStatus: TaskComparisonAggregateReport["liveEvidenceStatus"] =
    evidenceKind === "controlled_replay"
      ? "NOT_RUN"
      : pairs.length === 0
        ? "NOT_RUN"
        : qualityRegressionCount > 0 || hardCapFailureCount > 0
          ? "FAIL"
          : eligible.length > 0
            ? "PASS"
            : "BLOCKED";

  return {
    evidenceKind,
    liveEvidenceStatus,
    totalPairs: pairs.length,
    sameQualityEligiblePairs: eligible.length,
    qualityRegressionCount,
    incomparableCount,
    hardCapFailureCount,
    missingCoverageCount,
    weightedPremiumTokensDelta: aggregateWeightedMetric(eligible, (pair) => pair.premiumTokens),
    weightedTaskResourceCostDelta: aggregateWeightedMetric(
      eligible,
      (pair) => pair.taskResourceCost,
    ),
    weightedIncrementalCashDelta: aggregateWeightedMetric(eligible, (pair) => pair.incrementalCash),
    weightedEndToEndDurationDelta: aggregateWeightedMetric(
      eligible,
      (pair) => pair.endToEndDuration,
      input.durationMarginMs,
    ),
    pairs: [...pairs],
  };
}
