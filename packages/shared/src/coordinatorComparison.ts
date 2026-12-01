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
  options: {
    readonly preferredCurrency?: CurrencyCode | undefined;
    readonly allowEmptyAsZero: boolean;
    readonly emptyReason: string;
  },
): {
  readonly amount: number | null;
  readonly currency: CurrencyCode | null;
  readonly reason: string | null;
} {
  if (amounts.length === 0) {
    if (!options.allowEmptyAsZero) {
      return { amount: null, currency: null, reason: options.emptyReason };
    }
    return { amount: 0, currency: options.preferredCurrency ?? null, reason: null };
  }
  if (options.preferredCurrency !== undefined) {
    const matched = amounts.find((item) => item.currency === options.preferredCurrency);
    if (matched !== undefined && amounts.length === 1) {
      return { amount: matched.amount, currency: matched.currency, reason: null };
    }
    return {
      amount: null,
      currency: null,
      reason: `Mixed or non-${options.preferredCurrency} currencies require explicit exchange rates.`,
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

function inferSingleCurrency(
  left: ReadonlyArray<{ readonly currency: CurrencyCode }>,
  right: ReadonlyArray<{ readonly currency: CurrencyCode }>,
): { readonly currency: CurrencyCode | null; readonly mixed: boolean } {
  const currencies = new Set<CurrencyCode>();
  for (const item of left) currencies.add(item.currency);
  for (const item of right) currencies.add(item.currency);
  if (currencies.size > 1) return { currency: null, mixed: true };
  return { currency: [...currencies][0] ?? null, mixed: false };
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
  if (baselineA.channelSignature !== candidateB.channelSignature) {
    incomparabilityReasons.push(
      `Provider/channel signature differs (A=${baselineA.channelSignature}, B=${candidateB.channelSignature}).`,
    );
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
  const cashBZeroAllowed =
    candidateB.ledger.cost.completeness === "complete" &&
    candidateB.ledger.completeness === "complete";
  const cashB = extractCurrencyAmount(candidateB.ledger.cost.incrementalCashByCurrency, {
    preferredCurrency: input.currency,
    allowEmptyAsZero: cashBZeroAllowed,
    emptyReason: "Incomplete incremental cash coverage on candidate B.",
  });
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

  const costA = extractCurrencyAmount(baselineA.ledger.cost.taskResourceCostByCurrency, {
    preferredCurrency: input.currency,
    allowEmptyAsZero:
      baselineA.ledger.cost.completeness === "complete" &&
      baselineA.ledger.allTokens.totalTokens === 0,
    emptyReason: "Incomplete task resource cost attribution on baseline A.",
  });
  const costB = extractCurrencyAmount(candidateB.ledger.cost.taskResourceCostByCurrency, {
    preferredCurrency: input.currency,
    allowEmptyAsZero:
      candidateB.ledger.cost.completeness === "complete" &&
      candidateB.ledger.allTokens.totalTokens === 0,
    emptyReason: "Incomplete task resource cost attribution on candidate B.",
  });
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

  const cashAZeroAllowed =
    baselineA.ledger.cost.completeness === "complete" &&
    baselineA.ledger.completeness === "complete";
  const cashA = extractCurrencyAmount(baselineA.ledger.cost.incrementalCashByCurrency, {
    preferredCurrency: input.currency,
    allowEmptyAsZero: cashAZeroAllowed,
    emptyReason: "Incomplete incremental cash coverage on baseline A.",
  });
  const cashComparable =
    comparable &&
    baselineA.ledger.cost.completeness === "complete" &&
    candidateB.ledger.cost.completeness === "complete" &&
    (cashA.currency === null || cashB.currency === null || cashA.currency === cashB.currency);
  const incrementalCash = evaluateDelta({
    baseline: cashComparable ? cashA.amount : null,
    candidate: cashComparable ? cashB.amount : null,
    comparable,
    missingReason:
      cashA.reason ??
      cashB.reason ??
      (baselineA.ledger.cost.completeness !== "complete" ||
      candidateB.ledger.cost.completeness !== "complete"
        ? "Incomplete incremental cash attribution."
        : cashA.currency !== cashB.currency
          ? "Currency mismatch for incremental cash."
          : null),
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
  options?: {
    readonly margin?: number | undefined;
    readonly currencyExtractor?:
      | ((pair: TaskComparisonPairReport) => {
          readonly currency: CurrencyCode | null;
          readonly mixed: boolean;
        })
      | undefined;
  },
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
  let aggregateCurrency: CurrencyCode | null = null;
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
    if (options?.currencyExtractor !== undefined) {
      const currencyInfo = options.currencyExtractor(pair);
      if (currencyInfo.mixed) {
        return {
          baselineValue: null,
          candidateValue: null,
          absoluteDelta: null,
          percentDelta: null,
          verdict: "incomparable",
          reason: `Pair "${pair.caseId}" contains mixed currencies without exchange-rate conversion.`,
        };
      }
      if (currencyInfo.currency !== null) {
        if (aggregateCurrency === null) {
          aggregateCurrency = currencyInfo.currency;
        } else if (aggregateCurrency !== currencyInfo.currency) {
          return {
            baselineValue: null,
            candidateValue: null,
            absoluteDelta: null,
            percentDelta: null,
            verdict: "incomparable",
            reason: `Mixed currencies across pairs (${aggregateCurrency} vs ${currencyInfo.currency}) cannot be summed without exchange rates.`,
          };
        }
      }
    }
    weightedA += metric.baselineValue * pair.weight;
    weightedB += metric.candidateValue * pair.weight;
  }
  const delta = evaluateDelta({
    baseline: roundCurrencyAmount(weightedA),
    candidate: roundCurrencyAmount(weightedB),
    comparable: true,
    margin: options?.margin,
  });
  return aggregateCurrency !== null && delta.reason === null
    ? { ...delta, reason: `Currency: ${aggregateCurrency}` }
    : delta;
}

/**
 * Aggregates paired A/B reports using frozen task weights, excluding quality regressions and
 * hard-cap failures from same-quality savings while explicitly reporting all failure/coverage counts.
 * Controlled-replay runs (including mixed replay + live sets) always report `liveEvidenceStatus: "NOT_RUN"`.
 */
export function aggregateTaskComparisonReports(input: {
  readonly evidenceKind: TaskComparisonEvidenceKind;
  readonly pairs: ReadonlyArray<TaskComparisonPairReport>;
  readonly durationMarginMs?: number | undefined;
}): TaskComparisonAggregateReport {
  const { pairs } = input;
  // Never trust a caller's "live_paired" label if any constituent pair is a controlled replay.
  const hasReplayPair = pairs.some((pair) => pair.evidenceKind === "controlled_replay");
  const effectiveEvidenceKind: TaskComparisonEvidenceKind =
    input.evidenceKind === "controlled_replay" || hasReplayPair
      ? "controlled_replay"
      : "live_paired";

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
      pair.incrementalCash.verdict === "unknown" ||
      pair.taskResourceCost.verdict === "incomparable" ||
      pair.incrementalCash.verdict === "incomparable",
  ).length;

  const weightedPremiumTokensDelta = aggregateWeightedMetric(
    eligible,
    (pair) => pair.premiumTokens,
  );
  const weightedTaskResourceCostDelta = aggregateWeightedMetric(
    eligible,
    (pair) => pair.taskResourceCost,
    {
      currencyExtractor: (pair) =>
        inferSingleCurrency(
          pair.baselineA.ledger.cost.taskResourceCostByCurrency,
          pair.candidateB.ledger.cost.taskResourceCostByCurrency,
        ),
    },
  );
  const weightedIncrementalCashDelta = aggregateWeightedMetric(
    eligible,
    (pair) => pair.incrementalCash,
    {
      currencyExtractor: (pair) =>
        inferSingleCurrency(
          pair.baselineA.ledger.cost.incrementalCashByCurrency,
          pair.candidateB.ledger.cost.incrementalCashByCurrency,
        ),
    },
  );
  const weightedEndToEndDurationDelta = aggregateWeightedMetric(
    eligible,
    (pair) => pair.endToEndDuration,
    { margin: input.durationMarginMs },
  );

  const aggregateHasMissingOrIncomparable =
    missingCoverageCount > 0 ||
    weightedPremiumTokensDelta.verdict === "unknown" ||
    weightedTaskResourceCostDelta.verdict === "unknown" ||
    weightedTaskResourceCostDelta.verdict === "incomparable" ||
    weightedIncrementalCashDelta.verdict === "unknown" ||
    weightedIncrementalCashDelta.verdict === "incomparable";

  const liveEvidenceStatus: TaskComparisonAggregateReport["liveEvidenceStatus"] =
    effectiveEvidenceKind === "controlled_replay"
      ? "NOT_RUN"
      : pairs.length === 0
        ? "NOT_RUN"
        : qualityRegressionCount > 0 || hardCapFailureCount > 0
          ? "FAIL"
          : eligible.length > 0 && !aggregateHasMissingOrIncomparable
            ? "PASS"
            : "BLOCKED";

  return {
    evidenceKind: effectiveEvidenceKind,
    liveEvidenceStatus,
    totalPairs: pairs.length,
    sameQualityEligiblePairs: eligible.length,
    qualityRegressionCount,
    incomparableCount,
    hardCapFailureCount,
    missingCoverageCount,
    weightedPremiumTokensDelta,
    weightedTaskResourceCostDelta,
    weightedIncrementalCashDelta,
    weightedEndToEndDurationDelta,
    pairs: [...pairs],
  };
}
