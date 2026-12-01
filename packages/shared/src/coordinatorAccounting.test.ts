import {
  DEFAULT_SERVER_SETTINGS,
  IsoDateTime,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type BillingCyclePlanRecord,
  type CurrencyCode,
  type ServerProvider,
  type TaskComparisonSideSnapshot,
} from "@cobyte/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import { resolveCoordinatorModels } from "./coordinator.ts";
import {
  buildBillingPeriodActualLedger,
  buildTaskAccountingLedger,
} from "./coordinatorAccounting.ts";
import {
  aggregateTaskComparisonReports,
  evaluateTaskComparisonPair,
} from "./coordinatorComparison.ts";
import { buildAttemptModelEvidence, collectRunAttemptEvidence } from "./coordinatorEvidence.ts";

const THREAD_ID = ThreadId.make("thread:acct-1");
const RUN_ID = RunId.make("run:acct-1");
const INSTANCE_ID = ProviderInstanceId.make("inst-primary");
const USD = "USD" as CurrencyCode;
const EUR = "EUR" as CurrencyCode;

describe("coordinatorAccounting, evidence, comparison, and alias reviewOnly regressions", () => {
  it("B1: keeps list-price public API equivalents out of actual cash and assigns each API charge once across multiple plans", () => {
    const ledgerListPriceOnly = buildTaskAccountingLedger({
      taskId: "task:list-only",
      rootThreadId: THREAD_ID,
      coverageScope: "task",
      observations: [
        {
          id: "obs-1",
          taskId: "task:list-only",
          threadId: THREAD_ID,
          runId: RUN_ID,
          attemptId: "attempt-1",
          stepKind: "direct",
          providerInstanceId: INSTANCE_ID,
          dispatchedModel: "gpt-5",
          observedModel: "gpt-5",
          observationSource: "provider_usage_record",
          billingMode: "pay_as_you_go",
          tokens: { uncachedInputTokens: 1000, outputTokens: 500 },
          reportedCost: null,
          publicApiEquivalentUsd: 3,
          startedAtMs: 1_700_000_000_000,
          completedAtMs: 1_700_000_010_000,
          status: "completed",
        },
      ],
      receivedAtMs: 1_700_000_000_000,
      endedAtMs: 1_700_000_010_000,
      nowMs: 1_700_000_010_000,
      terminalState: "completed",
    });

    expect(ledgerListPriceOnly.cost.publicApiEquivalentUsd).toBe(3);
    expect(ledgerListPriceOnly.cost.apiAndOverageByCurrency).toEqual([]);
    expect(ledgerListPriceOnly.cost.incrementalCashByCurrency).toEqual([]);
    expect(ledgerListPriceOnly.cost.completeness).toBe("unknown");

    // Two $10 plans on the same account + one $3 verified provider-reported API charge must total $23, never $26.
    const plans: ReadonlyArray<BillingCyclePlanRecord> = [
      {
        planRecordId: "plan-jan",
        billingAccountId: "acct-1",
        providerInstanceIds: [INSTANCE_ID],
        planLabel: "Plan Jan",
        periodStart: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
        periodEnd: IsoDateTime.make("2026-01-31T23:59:59.000Z"),
        currency: USD,
        paidAmount: 10,
        status: "verified",
      },
      {
        planRecordId: "plan-feb",
        billingAccountId: "acct-1",
        providerInstanceIds: [INSTANCE_ID],
        planLabel: "Plan Feb",
        periodStart: IsoDateTime.make("2026-02-01T00:00:00.000Z"),
        periodEnd: IsoDateTime.make("2026-02-28T23:59:59.000Z"),
        currency: USD,
        paidAmount: 10,
        status: "verified",
      },
    ];
    const ledgerWithReportedCharge = buildTaskAccountingLedger({
      taskId: "task:reported",
      rootThreadId: THREAD_ID,
      coverageScope: "task",
      observations: [
        {
          id: "obs-reported",
          taskId: "task:reported",
          threadId: THREAD_ID,
          runId: RUN_ID,
          attemptId: "attempt-reported",
          stepKind: "direct",
          providerInstanceId: INSTANCE_ID,
          dispatchedModel: "gpt-5",
          observedModel: "gpt-5",
          observationSource: "provider_usage_record",
          billingMode: "pay_as_you_go",
          billingAccountId: "acct-1",
          tokens: { uncachedInputTokens: 1000, outputTokens: 500 },
          reportedCost: { currency: USD, amount: 3 },
          publicApiEquivalentUsd: 3,
          startedAtMs: Date.parse("2026-01-15T10:00:00.000Z"),
          completedAtMs: Date.parse("2026-01-15T10:01:00.000Z"),
          status: "completed",
        },
      ],
      receivedAtMs: Date.parse("2026-01-15T10:00:00.000Z"),
      endedAtMs: Date.parse("2026-01-15T10:01:00.000Z"),
      nowMs: Date.parse("2026-01-15T10:01:00.000Z"),
      terminalState: "completed",
    });

    const actuals = buildBillingPeriodActualLedger({
      billingPlans: plans,
      taskLedgers: [ledgerListPriceOnly, ledgerWithReportedCharge],
    });
    expect(actuals.totalActualByCurrency).toEqual([{ currency: USD, amount: 23 }]);
    expect(actuals.publicApiEquivalentUsd).toBe(6);
  });

  it("H8: refuses to claim subscription_allocated / complete when no billing-cycle share evidence exists", () => {
    const ledger = buildTaskAccountingLedger({
      taskId: "task:sub-no-share",
      rootThreadId: THREAD_ID,
      coverageScope: "task",
      observations: [
        {
          id: "obs-sub",
          taskId: "task:sub-no-share",
          threadId: THREAD_ID,
          runId: RUN_ID,
          attemptId: "attempt-sub",
          stepKind: "direct",
          providerInstanceId: INSTANCE_ID,
          dispatchedModel: "gpt-5",
          observedModel: "gpt-5",
          observationSource: "provider_usage_record",
          billingMode: "subscription",
          billingAccountId: "sub-acct",
          tokens: { uncachedInputTokens: 1000, outputTokens: 200 },
          startedAtMs: 1_700_000_000_000,
          completedAtMs: 1_700_000_005_000,
          status: "completed",
        },
      ],
      receivedAtMs: 1_700_000_000_000,
      endedAtMs: 1_700_000_005_000,
      nowMs: 1_700_000_005_000,
      terminalState: "completed",
    });

    expect(ledger.cost.completeness).toBe("unknown");
    expect(ledger.cost.costSources).not.toContain("subscription_allocated");
    expect(ledger.cost.unknownReasons).toContain("missing_subscription_bill_or_cycle_share");
  });

  it("H7: prefers earlier verified provider receipt over a newer request-echo turn and preserves terminal run status when attempts are empty", () => {
    const requestedAt = DateTime.makeUnsafe("2026-10-01T10:00:00.000Z");
    const run = {
      id: RUN_ID,
      modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5" },
      requestedAt,
      startedAt: requestedAt,
      coordinatorTaskId: "task:ev-1",
      coordinatorStageId: undefined,
      expectedTarget: undefined,
      expectedTargetSource: undefined,
      status: "failed" as const,
    };

    const evidence = buildAttemptModelEvidence({
      attempt: {
        id: "attempt-1" as never,
        runId: RUN_ID,
        attemptOrdinal: 1,
        status: "completed",
        startedAt: requestedAt,
        completedAt: requestedAt,
        expectedTarget: undefined,
        expectedTargetSource: undefined,
        dispatchedTarget: { instanceId: INSTANCE_ID, model: "gpt-5" },
        modelEvidence: undefined,
      },
      run,
      providerTurns: [
        {
          id: "turn-1" as never,
          runAttemptId: "attempt-1" as never,
          ordinal: 1,
          model: "gpt-5-actual",
          observedModelRaw: "gpt-5-actual",
          observationSource: "provider_turn_receipt",
          observedAt: requestedAt,
          completedAt: requestedAt,
          startedAt: requestedAt,
          turnTokenUsage: undefined,
        },
        {
          id: "turn-2" as never,
          runAttemptId: "attempt-1" as never,
          ordinal: 2,
          model: "gpt-5-echo",
          observedModelRaw: "gpt-5-echo",
          observationSource: "provider_request_echo",
          observedAt: requestedAt,
          completedAt: requestedAt,
          startedAt: requestedAt,
          turnTokenUsage: undefined,
        },
      ],
    });
    expect(evidence.observationSource).toBe("provider_turn_receipt");
    expect(evidence.observedModel).toBe("gpt-5-actual");

    const emptyAttemptTerminal = collectRunAttemptEvidence({
      run,
      attempts: [],
      providerTurns: [],
    });
    expect(emptyAttemptTerminal).toHaveLength(1);
    expect(emptyAttemptTerminal[0]?.status).toBe("failed");
  });

  it("H3: rejects model aliases that resolve to a reviewOnly canonical model during routine selection", () => {
    const provider: ServerProvider = {
      instanceId: INSTANCE_ID,
      driver: ProviderDriverKind.make("codex"),
      displayName: "Codex",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [
        {
          slug: "gpt-6.2-astra",
          name: "GPT 6.2 Astra",
          aliases: ["astra-alias"],
          isCustom: false,
          capabilities: null,
        },
        {
          slug: "gpt-5-mini",
          name: "GPT 5 Mini",
          isCustom: false,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    };
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      coordinatorModelProfiles: {
        [`${INSTANCE_ID}:gpt-6.2-astra`]: {
          providerInstanceId: INSTANCE_ID,
          model: "gpt-6.2-astra",
          tierClass: "premium" as const,
          allowedRoles: ["review_only" as const],
          reviewOnly: true,
          billingMode: "subscription" as const,
        },
      },
    };
    const resolved = resolveCoordinatorModels({
      settings,
      providers: [provider],
      projectId: null,
      tierModelOverrides: { L1: { instanceId: INSTANCE_ID, model: "astra-alias" } },
      rootModelSelection: { instanceId: INSTANCE_ID, model: "gpt-5-mini" },
      allowReviewOnly: false,
    });
    expect(resolved.tiers.L1.source).toBe("unavailable");
    expect(resolved.tiers.L1.modelSelection).toBeNull();
    expect(resolved.tiers.L1.fallbackReason).toContain("review-only");
  });

  it("M4: rejects channel mismatch, blocks replay pairs from live PASS, and refuses to sum mixed currencies", () => {
    const makeLedger = (currency: CurrencyCode, amount: number) =>
      buildTaskAccountingLedger({
        taskId: `task:${currency}:${amount}`,
        rootThreadId: THREAD_ID,
        coverageScope: "task",
        observations: [
          {
            id: `obs:${currency}:${amount}`,
            taskId: `task:${currency}:${amount}`,
            threadId: THREAD_ID,
            runId: RUN_ID,
            attemptId: "attempt-1",
            stepKind: "direct",
            providerInstanceId: INSTANCE_ID,
            dispatchedModel: "gpt-5",
            observedModel: "gpt-5",
            observationSource: "provider_usage_record",
            billingMode: "pay_as_you_go",
            tokens: { uncachedInputTokens: 1000, outputTokens: 500 },
            reportedCost: { currency, amount },
            startedAtMs: 1_700_000_000_000,
            completedAtMs: 1_700_000_005_000,
            status: "completed",
          },
        ],
        receivedAtMs: 1_700_000_000_000,
        endedAtMs: 1_700_000_005_000,
        nowMs: 1_700_000_005_000,
        terminalState: "completed",
      });

    const makeSide = (
      label: "A_direct_premium" | "B_auto_routing",
      channelSignature: string,
      currency: CurrencyCode,
      amount: number,
    ): TaskComparisonSideSnapshot => ({
      label,
      startingCommitOrHash: "abc123",
      requiredChecks: ["typecheck"],
      passedChecks: ["typecheck"],
      failedChecks: [],
      missedChecks: [],
      authorizationViolated: false,
      firstPassPassed: true,
      finalPassed: true,
      blockingDefectCount: 0,
      reworkCount: 0,
      channelSignature,
      cacheCondition: "cold",
      reviewPolicySignature: "strict",
      actualRouteChosen: "direct",
      actualRouteRationale: null,
      ledger: makeLedger(currency, amount),
      verificationCommands: [],
      artifactRefs: [],
      failureReasons: [],
    });

    const channelMismatch = evaluateTaskComparisonPair({
      caseId: "case-channel",
      caseName: "Channel mismatch",
      evidenceKind: "live_paired",
      baselineA: makeSide("A_direct_premium", "channel-a", USD, 10),
      candidateB: makeSide("B_auto_routing", "channel-b", USD, 5),
    });
    expect(channelMismatch.comparable).toBe(false);

    const usdPair = evaluateTaskComparisonPair({
      caseId: "case-usd",
      caseName: "USD pair",
      evidenceKind: "live_paired",
      baselineA: makeSide("A_direct_premium", "ch", USD, 10),
      candidateB: makeSide("B_auto_routing", "ch", USD, 6),
    });
    const eurPair = evaluateTaskComparisonPair({
      caseId: "case-eur",
      caseName: "EUR pair",
      evidenceKind: "controlled_replay",
      baselineA: makeSide("A_direct_premium", "ch", EUR, 10),
      candidateB: makeSide("B_auto_routing", "ch", EUR, 6),
    });

    const aggregate = aggregateTaskComparisonReports({
      evidenceKind: "live_paired",
      pairs: [usdPair, eurPair],
    });
    expect(aggregate.evidenceKind).toBe("controlled_replay");
    expect(aggregate.liveEvidenceStatus).toBe("NOT_RUN");
    expect(aggregate.weightedTaskResourceCostDelta.verdict).toBe("incomparable");
    expect(aggregate.weightedIncrementalCashDelta.verdict).toBe("incomparable");
  });
});
