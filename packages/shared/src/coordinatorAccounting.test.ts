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
  captureInvocationAccountingSnapshot,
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

describe("OpenSpec 1.3, 3.1-3.3 accounting fixture & 4.1 five-class controlled paired replay", () => {
  const CNY = "CNY" as CurrencyCode;
  const INST_ECON = ProviderInstanceId.make("inst-economy");
  const INST_REVIEW = ProviderInstanceId.make("inst-review");

  it("1.3: verifies alias receipts, request-echo-only, unreported, late backfill revisions, and retained failures/retries", () => {
    const t0 = DateTime.makeUnsafe("2026-10-01T10:00:00.000Z");
    const t1 = DateTime.makeUnsafe("2026-10-01T10:01:00.000Z");
    const provider: ServerProvider = {
      instanceId: INSTANCE_ID,
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Claude",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-10-01T00:00:00.000Z",
      models: [
        {
          slug: "claude-sonnet-4-5",
          name: "Claude Sonnet 4.5",
          isCustom: false,
          capabilities: null,
        },
        { slug: "claude-haiku-4-5", name: "Claude Haiku 4.5", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    };
    const run = {
      id: RUN_ID,
      modelSelection: { instanceId: INSTANCE_ID, model: "claude-haiku-4-5" },
      requestedAt: t0,
      startedAt: t0,
      coordinatorTaskId: "task:ev-full",
      coordinatorStageId: "stage-1",
      expectedTarget: { instanceId: INSTANCE_ID, model: "claude-haiku-4-5" },
      expectedTargetSource: "template_configured" as const,
      status: "completed" as const,
    };

    // 1) Alias / date-suffixed receipt matching dispatched model -> canonicalized, raw preserved, no mismatch.
    const aliasEvidence = buildAttemptModelEvidence({
      attempt: {
        id: "attempt-alias" as never,
        runId: RUN_ID,
        attemptOrdinal: 1,
        status: "completed",
        startedAt: t0,
        completedAt: t1,
        expectedTarget: run.expectedTarget,
        expectedTargetSource: "template_configured",
        dispatchedTarget: { instanceId: INSTANCE_ID, model: "claude-sonnet-4-5" },
        modelEvidence: undefined,
      },
      run,
      providerTurns: [
        {
          id: "turn-alias" as never,
          runAttemptId: "attempt-alias" as never,
          ordinal: 1,
          model: "claude-sonnet-4-5-20250929",
          observedModelRaw: "claude-sonnet-4-5-20250929",
          observationSource: "provider_turn_receipt",
          observedAt: t1,
          completedAt: t1,
          startedAt: t0,
          turnTokenUsage: undefined,
        },
      ],
      providers: [provider],
    });
    expect(aliasEvidence.observedModel).toBe("claude-sonnet-4-5");
    expect(aliasEvidence.observedRawModel).toBe("claude-sonnet-4-5-20250929");
    expect(aliasEvidence.mismatchDetected).toBe(false);

    // 2) Request-echo-only -> observedModel stays null (unverified), raw preserved; late backfill upgrades & detects tier mismatch.
    const echoTurn = {
      id: "turn-echo" as never,
      runAttemptId: "attempt-echo" as never,
      ordinal: 1,
      model: "claude-haiku-4-5",
      observedModelRaw: "claude-haiku-4-5",
      observationSource: "provider_request_echo" as const,
      observedAt: t1,
      completedAt: t1,
      startedAt: t0,
      turnTokenUsage: undefined,
    };
    const echoAttempt = {
      id: "attempt-echo" as never,
      runId: RUN_ID,
      attemptOrdinal: 1,
      status: "failed" as const,
      startedAt: t0,
      completedAt: t1,
      expectedTarget: run.expectedTarget,
      expectedTargetSource: "template_configured" as const,
      dispatchedTarget: { instanceId: INSTANCE_ID, model: "claude-haiku-4-5" },
      modelEvidence: undefined,
    };
    const echoOnly = buildAttemptModelEvidence({
      attempt: echoAttempt,
      run,
      providerTurns: [echoTurn],
      providers: [provider],
    });
    expect(echoOnly.observedModel).toBeNull();
    expect(echoOnly.observedRawModel).toBe("claude-haiku-4-5");
    expect(echoOnly.observationSource).toBe("provider_request_echo");
    expect(echoOnly.mismatchDetected).toBe(false);

    const echoBackfilled = buildAttemptModelEvidence({
      attempt: echoAttempt,
      run,
      providerTurns: [echoTurn],
      lateUsageObservation: {
        model: "claude-sonnet-4-5-20250929",
        observedAt: IsoDateTime.make("2026-10-01T10:02:00.000Z"),
      },
      providers: [provider],
    });
    expect(echoBackfilled.observationSource).toBe("late_usage_backfill");
    expect(echoBackfilled.backfilled).toBe(true);
    expect(echoBackfilled.observedModel).toBe("claude-sonnet-4-5");
    expect(echoBackfilled.observedRawModel).toBe("claude-sonnet-4-5-20250929");
    expect(echoBackfilled.mismatchDetected).toBe(true);
    expect(echoBackfilled.mismatchDetail).toContain("claude-haiku-4-5");

    // 3) Unreported attempt + retry preserved in ordinal order with late backfill on unreported attempt.
    const allAttempts = collectRunAttemptEvidence({
      run,
      attempts: [
        echoAttempt,
        {
          id: "attempt-retry" as never,
          runId: RUN_ID,
          attemptOrdinal: 2,
          status: "completed",
          startedAt: t1,
          completedAt: t1,
          expectedTarget: run.expectedTarget,
          expectedTargetSource: "template_configured",
          dispatchedTarget: { instanceId: INSTANCE_ID, model: "claude-haiku-4-5" },
          modelEvidence: undefined,
        },
      ],
      providerTurns: [echoTurn],
      lateUsageByAttemptId: new Map([
        [
          "attempt-retry",
          { model: "claude-haiku-4-5", observedAt: IsoDateTime.make("2026-10-01T10:03:00.000Z") },
        ],
      ]),
      providers: [provider],
    });
    expect(allAttempts).toHaveLength(2);
    expect(allAttempts[0]?.status).toBe("failed");
    expect(allAttempts[1]?.status).toBe("completed");
    expect(allAttempts[1]?.observedModel).toBe("claude-haiku-4-5");
    expect(allAttempts[1]?.backfilled).toBe(true);
  });

  it("3.3 exact design.md fixture: 1,200 premium tokens, ¥1.10 task cost, ¥200.30 cycle actuals, 5h -10% unknown allocation, and 12-minute E2E duration", () => {
    const t0 = Date.parse("2026-10-10T09:00:00.000Z");
    const min = 60_000;

    const cnyPlan: BillingCyclePlanRecord = {
      planRecordId: "plan-oct-2026",
      billingAccountId: "acct-premium-sub",
      providerInstanceIds: [INSTANCE_ID],
      planLabel: "Monthly Premium Plan",
      periodStart: IsoDateTime.make("2026-10-01T00:00:00.000Z"),
      periodEnd: IsoDateTime.make("2026-10-31T23:59:59.000Z"),
      currency: CNY,
      paidAmount: 200,
      status: "verified",
    };

    const observations = [
      // First premium call: 1,000 gross input (including 200 cache read -> 800 uncached), 100 output, 0 cache write.
      {
        id: "call-1",
        taskId: "task:design-fixture",
        threadId: THREAD_ID,
        runId: RUN_ID,
        attemptId: "attempt-1",
        stepKind: "plan" as const,
        providerInstanceId: INSTANCE_ID,
        dispatchedModel: "gpt-5",
        observedModel: "gpt-5",
        observationSource: "provider_usage_record" as const,
        billingMode: "subscription" as const,
        billingAccountId: "acct-premium-sub",
        dedupeKey: "req-call-1",
        tokens: {
          totalInputTokens: 1_000,
          cachedInputTokens: 200,
          cacheCreationTokens: 0,
          outputTokens: 100,
          inputIncludesCacheRead: true,
        },
        startedAtMs: t0,
        completedAtMs: t0 + 2 * min,
        status: "completed",
      },
      // Replayed terminal event for call-1 -> must deduplicate without inflating tokens.
      {
        id: "call-1-replay",
        taskId: "task:design-fixture",
        threadId: THREAD_ID,
        runId: RUN_ID,
        attemptId: "attempt-1",
        stepKind: "plan" as const,
        providerInstanceId: INSTANCE_ID,
        dispatchedModel: "gpt-5",
        observedModel: "gpt-5",
        observationSource: "provider_usage_record" as const,
        billingMode: "subscription" as const,
        billingAccountId: "acct-premium-sub",
        dedupeKey: "req-call-1",
        tokens: {
          totalInputTokens: 1_000,
          cachedInputTokens: 200,
          cacheCreationTokens: 0,
          outputTokens: 100,
          inputIncludesCacheRead: true,
        },
        startedAtMs: t0,
        completedAtMs: t0 + 2 * min,
        status: "completed",
      },
      // Retry premium call: 70 uncached input, 30 output.
      {
        id: "call-2-retry",
        taskId: "task:design-fixture",
        threadId: THREAD_ID,
        runId: RUN_ID,
        attemptId: "attempt-2",
        stepKind: "rework" as const,
        providerInstanceId: INSTANCE_ID,
        dispatchedModel: "gpt-5",
        observedModel: "gpt-5",
        observationSource: "provider_usage_record" as const,
        billingMode: "subscription" as const,
        billingAccountId: "acct-premium-sub",
        dedupeKey: "req-call-2",
        tokens: {
          uncachedInputTokens: 70,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 30,
        },
        startedAtMs: t0 + 10 * min,
        completedAtMs: t0 + 12 * min,
        status: "completed",
      },
      // Native parent aggregate covering call-1 + call-2-retry -> dropped without double-counting.
      {
        id: "parent-agg",
        taskId: "task:design-fixture",
        threadId: THREAD_ID,
        runId: RUN_ID,
        attemptId: "attempt-agg",
        stepKind: "direct" as const,
        providerInstanceId: INSTANCE_ID,
        dispatchedModel: "gpt-5",
        observedModel: "gpt-5",
        observationSource: "provider_usage_record" as const,
        billingMode: "subscription" as const,
        billingAccountId: "acct-premium-sub",
        isParentAggregate: true,
        coveredObservationIds: ["call-1", "call-2-retry"],
        tokens: {
          uncachedInputTokens: 870,
          cachedInputTokens: 200,
          cacheCreationTokens: 0,
          outputTokens: 130,
        },
        startedAtMs: t0,
        completedAtMs: t0 + 12 * min,
        status: "completed",
      },
      // Independent economy API call costing ¥0.30.
      {
        id: "econ-api-call",
        taskId: "task:design-fixture",
        threadId: THREAD_ID,
        runId: RUN_ID,
        attemptId: "attempt-econ",
        stepKind: "delegate" as const,
        providerInstanceId: INST_ECON,
        dispatchedModel: "gpt-5-mini",
        observedModel: "gpt-5-mini",
        observationSource: "provider_usage_record" as const,
        billingMode: "pay_as_you_go" as const,
        billingAccountId: "acct-econ-api",
        dedupeKey: "req-econ-1",
        tokens: {
          uncachedInputTokens: 500,
          outputTokens: 200,
        },
        reportedCost: { currency: CNY, amount: 0.3 },
        startedAtMs: t0 + 2 * min,
        completedAtMs: t0 + 8 * min,
        status: "completed",
      },
    ];

    const timelineSpans = [
      { id: "plan", startedAtMs: t0, endedAtMs: t0 + 2 * min, kind: "active_model" as const },
      {
        id: "branch-1",
        parentSpanId: "plan",
        startedAtMs: t0 + 2 * min,
        endedAtMs: t0 + 6 * min,
        kind: "active_model" as const,
      },
      {
        id: "branch-2",
        parentSpanId: "plan",
        startedAtMs: t0 + 2 * min,
        endedAtMs: t0 + 8 * min,
        kind: "active_model" as const,
      },
      {
        id: "integrate",
        dependsOn: ["branch-1", "branch-2"],
        startedAtMs: t0 + 8 * min,
        endedAtMs: t0 + 10 * min,
        kind: "active_model" as const,
      },
      {
        id: "rework",
        dependsOn: ["integrate"],
        startedAtMs: t0 + 10 * min,
        endedAtMs: t0 + 12 * min,
        kind: "active_model" as const,
      },
    ];

    // Part A: Verifiable 0.4% billing-cycle share -> ¥0.80 allocation + ¥0.30 API = ¥1.10 task cost, ¥200.30 cycle actuals.
    const ledger = buildTaskAccountingLedger({
      taskId: "task:design-fixture",
      rootThreadId: THREAD_ID,
      coverageScope: "task",
      observations,
      billingPlans: [cnyPlan],
      subscriptionShares: [
        {
          billingAccountId: "acct-premium-sub",
          planRecordId: "plan-oct-2026",
          windowKind: "billing_cycle",
          attributableCycleShare: 0.004,
        },
      ],
      receivedAtMs: t0,
      finalAcceptedAtMs: t0 + 12 * min,
      endedAtMs: t0 + 12 * min,
      nowMs: t0 + 12 * min,
      terminalState: "accepted",
      timelineSpans,
      reworkCount: 1,
      firstPassAccepted: false,
    });

    expect(ledger.duplicatesDropped).toBe(1);
    expect(ledger.parentSummaryCoveredCount).toBe(1);
    expect(ledger.premiumTokens).toEqual({
      uncachedInputTokens: 870,
      cachedInputTokens: 200,
      cacheCreationTokens: 0,
      outputTokens: 130,
      reasoningTokens: 0,
      totalTokens: 1_200,
    });
    expect(ledger.cost.apiAndOverageByCurrency).toEqual([{ currency: CNY, amount: 0.3 }]);
    expect(ledger.cost.subscriptionAllocationByCurrency).toEqual([{ currency: CNY, amount: 0.8 }]);
    expect(ledger.cost.taskResourceCostByCurrency).toEqual([{ currency: CNY, amount: 1.1 }]);
    expect(ledger.cost.incrementalCashByCurrency).toEqual([{ currency: CNY, amount: 0.3 }]);
    expect(ledger.cost.completeness).toBe("complete");
    expect(ledger.duration.endToEndMs).toBe(12 * min);
    expect(ledger.duration.criticalPathMs).toBe(12 * min);
    expect(ledger.duration.activeModelMs).toBe(12 * min);
    expect(ledger.duration.firstPassAccepted).toBe(false);
    expect(ledger.duration.reworkCount).toBe(1);

    const cycleActuals = buildBillingPeriodActualLedger({
      billingPlans: [cnyPlan],
      taskLedgers: [ledger],
    });
    expect(cycleActuals.totalActualByCurrency).toEqual([{ currency: CNY, amount: 200.3 }]);

    // Part B: Replace same-cycle share with 5-hour window -10% -> ONLY known API ¥0.30 + unknown subscription allocation.
    const shortWindowLedger = buildTaskAccountingLedger({
      taskId: "task:design-fixture-5h",
      rootThreadId: THREAD_ID,
      coverageScope: "task",
      observations,
      billingPlans: [cnyPlan],
      subscriptionShares: [
        {
          billingAccountId: "acct-premium-sub",
          planRecordId: "plan-oct-2026",
          windowKind: "five_hour",
          windowLabel: "5h rolling window",
          observedWindowDeltaPercent: 10,
        },
      ],
      receivedAtMs: t0,
      finalAcceptedAtMs: t0 + 12 * min,
      endedAtMs: t0 + 12 * min,
      nowMs: t0 + 12 * min,
      terminalState: "accepted",
      timelineSpans,
      reworkCount: 1,
      firstPassAccepted: false,
    });

    expect(shortWindowLedger.premiumTokens.totalTokens).toBe(1_200);
    expect(shortWindowLedger.cost.apiAndOverageByCurrency).toEqual([
      { currency: CNY, amount: 0.3 },
    ]);
    expect(shortWindowLedger.cost.subscriptionAllocationByCurrency).toEqual([]);
    expect(shortWindowLedger.cost.taskResourceCostByCurrency).toEqual([
      { currency: CNY, amount: 0.3 },
    ]);
    expect(shortWindowLedger.cost.completeness).toBe("partial");
    expect(shortWindowLedger.cost.subscriptionAllocations).toHaveLength(1);
    expect(shortWindowLedger.cost.subscriptionAllocations[0]).toMatchObject({
      windowKind: "five_hour",
      observedWindowDeltaPercent: 10,
      attributableCycleShare: null,
      allocatedAmount: null,
      status: "unknown_short_window",
    });
  });

  it("3.1 & 3.2: verifies streaming-to-terminal upgrade, invocation snapshot freeze, special 1h cache rates, shared pool, mixed currencies, and manual bill backfill", () => {
    const channelProfiles = {
      [`${INSTANCE_ID}:shared-model`]: {
        providerInstanceId: INSTANCE_ID,
        model: "shared-model",
        tierClass: "premium" as const,
        allowedRoles: ["execute" as const, "plan" as const],
        reviewOnly: false,
        billingMode: "pay_as_you_go" as const,
        billingAccountId: "acct-channel-a",
        rate: {
          currency: USD,
          inputCostPerMillionTokens: 10,
          outputCostPerMillionTokens: 20,
          cacheReadCostPerMillionTokens: 1,
          cacheWriteCostPerMillionTokens: 12.5,
          cacheWrite1hCostPerMillionTokens: 20,
          rateVersion: "ch-a-v1",
        },
      },
      [`${INST_ECON}:shared-model`]: {
        providerInstanceId: INST_ECON,
        model: "shared-model",
        tierClass: "economy" as const,
        allowedRoles: ["execute" as const],
        reviewOnly: false,
        billingMode: "pay_as_you_go" as const,
        billingAccountId: "acct-channel-b",
        rate: {
          currency: CNY,
          inputCostPerMillionTokens: 2,
          outputCostPerMillionTokens: 4,
          cacheReadCostPerMillionTokens: 0.2,
          cacheWriteCostPerMillionTokens: 2.5,
          rateVersion: "ch-b-v2",
        },
      },
    };

    const frozenA = captureInvocationAccountingSnapshot({
      providerInstanceId: INSTANCE_ID,
      model: "shared-model",
      modelProfiles: channelProfiles,
    });
    const frozenB = captureInvocationAccountingSnapshot({
      providerInstanceId: INST_ECON,
      model: "shared-model",
      modelProfiles: channelProfiles,
    });
    expect(frozenA.tierClassAtInvocation).toBe("premium");
    expect(frozenA.connectionRateSnapshot?.rateVersion).toBe("ch-a-v1");
    expect(frozenB.tierClassAtInvocation).toBe("economy");
    expect(frozenB.connectionRateSnapshot?.rateVersion).toBe("ch-b-v2");

    // Even if settings are completely cleared later, frozen invocation snapshots preserve tier & channel pricing!
    const ledger = buildTaskAccountingLedger({
      taskId: "task:multi-channel",
      rootThreadId: THREAD_ID,
      coverageScope: "task",
      observations: [
        // Streaming snapshot with unknown model -> upgraded by terminal replay on same dedupeKey.
        {
          id: "obs-a-stream",
          taskId: "task:multi-channel",
          threadId: THREAD_ID,
          runId: RUN_ID,
          attemptId: "att-a",
          stepKind: "plan",
          providerInstanceId: INSTANCE_ID,
          dispatchedModel: "shared-model",
          observedModel: null,
          observationSource: "unknown",
          dedupeKey: "req-ch-a",
          tokens: { uncachedInputTokens: 200_000, outputTokens: 100_000 },
          status: "running",
        },
        {
          id: "obs-a-final",
          taskId: "task:multi-channel",
          threadId: THREAD_ID,
          runId: RUN_ID,
          attemptId: "att-a",
          stepKind: "plan",
          providerInstanceId: INSTANCE_ID,
          dispatchedModel: "shared-model",
          observedModel: "shared-model",
          observationSource: "provider_usage_record",
          tierClassAtInvocation: frozenA.tierClassAtInvocation,
          billingMode: frozenA.billingModeAtInvocation,
          billingAccountId: frozenA.billingAccountIdAtInvocation,
          connectionRateSnapshot: frozenA.connectionRateSnapshot,
          dedupeKey: "req-ch-a",
          tokens: {
            uncachedInputTokens: 500_000, // 0.5M * $10 = $5.00
            cachedInputTokens: 1_000_000, // 1M * $1 = $1.00
            cacheCreationTokens: 300_000, // 200k @ 5m ($12.50 = $2.50) + 100k @ 1h ($20 = $2.00) = $4.50
            cacheCreation1hTokens: 100_000,
            outputTokens: 250_000, // 0.25M * $20 = $5.00 -> total $15.50
          },
          status: "completed",
        },
        // Same model slug on channel B priced in CNY, then manually backfilled with corrected ¥1.20 invoice!
        {
          id: "obs-b-initial",
          taskId: "task:multi-channel",
          threadId: THREAD_ID,
          runId: RUN_ID,
          attemptId: "att-b",
          stepKind: "delegate",
          providerInstanceId: INST_ECON,
          dispatchedModel: "shared-model",
          observedModel: "shared-model",
          observationSource: "provider_usage_record",
          tierClassAtInvocation: frozenB.tierClassAtInvocation,
          billingMode: frozenB.billingModeAtInvocation,
          billingAccountId: frozenB.billingAccountIdAtInvocation,
          connectionRateSnapshot: frozenB.connectionRateSnapshot,
          dedupeKey: "req-ch-b",
          tokens: { uncachedInputTokens: 500_000, outputTokens: 250_000 }, // ¥2.00 provisional
          reportedCost: { currency: CNY, amount: 2.0 },
          status: "completed",
        },
        {
          id: "obs-b-backfill",
          taskId: "task:multi-channel",
          threadId: THREAD_ID,
          runId: RUN_ID,
          attemptId: "att-b",
          stepKind: "delegate",
          providerInstanceId: INST_ECON,
          dispatchedModel: "shared-model",
          observedModel: "shared-model",
          observationSource: "provider_usage_record",
          dedupeKey: "req-ch-b",
          isBackfill: true,
          tokens: { uncachedInputTokens: 500_000, outputTokens: 250_000 },
          reportedCost: { currency: CNY, amount: 1.2 },
          status: "completed",
        },
      ],
      subscriptionShares: [
        {
          billingAccountId: "acct-shared-pool",
          windowKind: "shared_pool",
          windowLabel: "Team shared pool",
        },
      ],
      exchangeRates: [
        {
          baseCurrency: USD,
          quoteCurrency: CNY,
          rate: 7.2,
          asOfDate: "2026-10-10",
          source: "manual-fx",
        },
      ],
      targetCurrency: CNY,
      receivedAtMs: 1_700_000_000_000,
      endedAtMs: 1_700_000_060_000,
      nowMs: 1_700_000_060_000,
      terminalState: "completed",
    });

    expect(ledger.premiumTokens.totalTokens).toBe(2_050_000);
    expect(ledger.economyTokens.totalTokens).toBe(750_000);
    expect(ledger.unclassifiedTokens.totalTokens).toBe(0);
    expect(ledger.cost.apiAndOverageByCurrency).toEqual([
      { currency: CNY, amount: 1.2 },
      { currency: USD, amount: 15.5 },
    ]);
    // 15.5 * 7.2 + 1.2 = 111.6 + 1.2 = 112.8 CNY with explicit exchange rate snapshot.
    expect(ledger.cost.convertedTaskResourceCost).toEqual({ currency: CNY, amount: 112.8 });
    expect(ledger.cost.rateVersions).toContain("ch-a-v1");
    expect(ledger.cost.subscriptionAllocations[0]?.status).toBe("unknown_shared_pool");
    expect(ledger.cost.unknownReasons).toContain("shared_pool_unattributable");
  });

  it("4.1 controlled-adapter paired replay: verifies all 5 mandatory case classes (including premium-inheritance negative control & full rework)", () => {
    const t0 = Date.parse("2026-10-15T08:00:00.000Z");
    const min = 60_000;
    const sharedPlan: BillingCyclePlanRecord = {
      planRecordId: "plan-shared-pro",
      billingAccountId: "acct-shared-pro",
      providerInstanceIds: [INSTANCE_ID],
      planLabel: "Shared Monthly Pro",
      periodStart: IsoDateTime.make("2026-10-01T00:00:00.000Z"),
      periodEnd: IsoDateTime.make("2026-10-31T23:59:59.000Z"),
      currency: CNY,
      paidAmount: 200,
      status: "verified",
    };

    const makeReplaySide = (input: {
      readonly label: "A_direct_premium" | "B_auto_routing";
      readonly taskId: string;
      readonly route: "direct" | "model_relay" | "background_split" | "split_and_relay";
      readonly checks: ReadonlyArray<string>;
      readonly passedChecks?: ReadonlyArray<string>;
      readonly missedChecks?: ReadonlyArray<string>;
      readonly reviewPolicySignature?: string;
      readonly observations: Parameters<typeof buildTaskAccountingLedger>[0]["observations"];
      readonly cycleShare?: number;
      readonly durationMins: number;
      readonly subtaskCount?: number;
      readonly modelSwitchCount?: number;
      readonly extraRoutingCallCount?: number;
      readonly reworkCount?: number;
      readonly firstPassPassed?: boolean;
      readonly finalPassed?: boolean;
    }): TaskComparisonSideSnapshot => {
      const ledger = buildTaskAccountingLedger({
        taskId: input.taskId,
        rootThreadId: THREAD_ID,
        strategy: input.label === "A_direct_premium" ? "off" : "auto",
        routesUsed: [input.route],
        coverageScope: "task",
        observations: input.observations,
        billingPlans: [sharedPlan],
        subscriptionShares:
          input.cycleShare !== undefined
            ? [
                {
                  billingAccountId: "acct-shared-pro",
                  planRecordId: "plan-shared-pro",
                  windowKind: "billing_cycle",
                  attributableCycleShare: input.cycleShare,
                },
              ]
            : [],
        receivedAtMs: t0,
        finalAcceptedAtMs: input.finalPassed === false ? null : t0 + input.durationMins * min,
        endedAtMs: t0 + input.durationMins * min,
        nowMs: t0 + input.durationMins * min,
        terminalState: input.finalPassed === false ? "failed" : "accepted",
        reworkCount: input.reworkCount ?? 0,
        firstPassAccepted: input.firstPassPassed ?? true,
        subtaskCount: input.subtaskCount ?? 0,
        modelSwitchCount: input.modelSwitchCount ?? 0,
        extraRoutingCallCount: input.extraRoutingCallCount ?? 0,
      });
      return {
        label: input.label,
        startingCommitOrHash: "849c76c",
        requiredChecks: [...input.checks],
        passedChecks: [...(input.passedChecks ?? input.checks)],
        failedChecks: [],
        missedChecks: [...(input.missedChecks ?? [])],
        authorizationViolated: false,
        firstPassPassed: input.firstPassPassed ?? true,
        finalPassed: input.finalPassed ?? true,
        blockingDefectCount: 0,
        reworkCount: input.reworkCount ?? 0,
        channelSignature: "sub:inst-primary+payg:inst-economy",
        cacheCondition: "cold",
        reviewPolicySignature: input.reviewPolicySignature ?? "plan=off,delivery=off",
        actualRouteChosen: input.route,
        actualRouteRationale: `Controlled replay (${input.route})`,
        ledger,
        verificationCommands: ["vp test run controlled-case"],
        artifactRefs: [`replay://${input.taskId}`],
        failureReasons: [],
      };
    };

    const premiumObs = (
      id: string,
      taskId: string,
      tokens: number,
      stepKind: "direct" | "plan" | "rework" = "direct",
      status = "completed",
    ) => ({
      id,
      taskId,
      threadId: THREAD_ID,
      runId: RUN_ID,
      attemptId: `att-${id}`,
      stepKind,
      providerInstanceId: INSTANCE_ID,
      dispatchedModel: "gpt-5",
      observedModel: "gpt-5",
      observationSource: "provider_usage_record" as const,
      billingMode: "subscription" as const,
      billingAccountId: "acct-shared-pro",
      tokens: {
        uncachedInputTokens: Math.round(tokens * 0.8),
        outputTokens: Math.round(tokens * 0.2),
      },
      status,
    });

    const economyObs = (
      id: string,
      taskId: string,
      tokens: number,
      costCny: number,
      stepKind: "relay" | "delegate" = "relay",
      status = "completed",
    ) => ({
      id,
      taskId,
      threadId: THREAD_ID,
      runId: RUN_ID,
      attemptId: `att-${id}`,
      stepKind,
      providerInstanceId: INST_ECON,
      dispatchedModel: "gpt-5-mini",
      observedModel: "gpt-5-mini",
      observationSource: "provider_usage_record" as const,
      billingMode: "pay_as_you_go" as const,
      billingAccountId: "acct-econ",
      tokens: {
        uncachedInputTokens: Math.round(tokens * 0.8),
        outputTokens: Math.round(tokens * 0.2),
      },
      reportedCost: { currency: CNY, amount: costCny },
      status,
    });

    const reviewObs = (id: string, taskId: string, costCny: number) => ({
      id,
      taskId,
      threadId: THREAD_ID,
      runId: RUN_ID,
      attemptId: `att-${id}`,
      stepKind: "review_delivery" as const,
      providerInstanceId: INST_REVIEW,
      dispatchedModel: "gpt-5-mini",
      observedModel: "gpt-5-mini",
      observationSource: "provider_usage_record" as const,
      billingMode: "pay_as_you_go" as const,
      billingAccountId: "acct-review",
      dedupeKey: `review-once:${taskId}`,
      tokens: { uncachedInputTokens: 400, outputTokens: 100 },
      reportedCost: { currency: CNY, amount: costCny },
      status: "completed",
    });

    // Case 1: Single copy fix -> B runs direct (0 subtasks, 0 switches, 0 extra routing calls).
    const case1 = evaluateTaskComparisonPair({
      caseId: "case-1-single-copy-fix",
      caseName: "Single copy fix (direct)",
      evidenceKind: "controlled_replay",
      currency: CNY,
      baselineA: makeReplaySide({
        label: "A_direct_premium",
        taskId: "c1-a",
        route: "direct",
        checks: ["ui-copy-check"],
        observations: [premiumObs("c1a", "c1-a", 1_000)],
        cycleShare: 0.002,
        durationMins: 2,
      }),
      candidateB: makeReplaySide({
        label: "B_auto_routing",
        taskId: "c1-b",
        route: "direct",
        checks: ["ui-copy-check"],
        observations: [premiumObs("c1b", "c1-b", 1_000)],
        cycleShare: 0.002,
        durationMins: 2,
        subtaskCount: 0,
        modelSwitchCount: 0,
        extraRoutingCallCount: 0,
      }),
    });
    expect(case1.qualityOutcome).toBe("same_quality_pass");
    expect(case1.candidateB.ledger.subtaskCount).toBe(0);
    expect(case1.candidateB.ledger.modelSwitchCount).toBe(0);
    expect(case1.candidateB.ledger.extraRoutingCallCount).toBe(0);
    expect(case1.premiumTokens.verdict).toBe("unchanged");

    // Case 2: Structured export -> model_relay (strong plans, economy executes).
    const case2 = evaluateTaskComparisonPair({
      caseId: "case-2-structured-export",
      caseName: "Structured export (model_relay)",
      evidenceKind: "controlled_replay",
      currency: CNY,
      baselineA: makeReplaySide({
        label: "A_direct_premium",
        taskId: "c2-a",
        route: "direct",
        checks: ["export-normal", "export-edge"],
        observations: [premiumObs("c2a", "c2-a", 10_000)],
        cycleShare: 0.02, // ¥4.00
        durationMins: 8,
      }),
      candidateB: makeReplaySide({
        label: "B_auto_routing",
        taskId: "c2-b",
        route: "model_relay",
        checks: ["export-normal", "export-edge"],
        observations: [
          premiumObs("c2b-plan", "c2-b", 2_000, "plan"),
          economyObs("c2b-exec", "c2-b", 8_000, 0.4, "relay"),
        ],
        cycleShare: 0.004, // ¥0.80 + ¥0.40 = ¥1.20
        durationMins: 7,
        modelSwitchCount: 1,
      }),
    });
    expect(case2.qualityOutcome).toBe("same_quality_pass");
    expect(case2.premiumTokens.verdict).toBe("decreased");
    expect(case2.premiumTokens.absoluteDelta).toBe(-8_000);
    expect(case2.taskResourceCost.verdict).toBe("decreased");
    expect(case2.incrementalCash.verdict).toBe("increased"); // ¥0.40 extra cash vs ¥0 on paid plan!

    // Case 3: Settings UI + Dispatch backend -> background_split + premium-inheritance negative control.
    const case3 = evaluateTaskComparisonPair({
      caseId: "case-3-settings-and-dispatch",
      caseName: "Settings UI + Dispatch backend (background_split)",
      evidenceKind: "controlled_replay",
      currency: CNY,
      baselineA: makeReplaySide({
        label: "A_direct_premium",
        taskId: "c3-a",
        route: "direct",
        checks: ["ui-panel-matches-backend"],
        observations: [premiumObs("c3a", "c3-a", 12_000)],
        cycleShare: 0.024,
        durationMins: 10,
      }),
      candidateB: makeReplaySide({
        label: "B_auto_routing",
        taskId: "c3-b",
        route: "background_split",
        checks: ["ui-panel-matches-backend"],
        observations: [
          premiumObs("c3b-plan", "c3-b", 2_500, "plan"),
          economyObs("c3b-ui", "c3-b", 5_000, 0.25, "delegate"),
          economyObs("c3b-srv", "c3-b", 5_000, 0.25, "delegate"),
        ],
        cycleShare: 0.005,
        durationMins: 6,
        subtaskCount: 2,
      }),
    });
    expect(case3.qualityOutcome).toBe("same_quality_pass");
    expect(case3.candidateB.ledger.subtaskCount).toBe(2);
    expect(case3.premiumTokens.verdict).toBe("decreased");
    expect(case3.endToEndDuration.verdict).toBe("decreased");

    // Case 3 negative control: explicit follow_current inheriting parent premium model reports REAL premium spend (no fake savings!).
    const case3NegativeControl = evaluateTaskComparisonPair({
      caseId: "case-3-negative-control-inherit-premium",
      caseName: "Negative control: subtasks inherit parent premium",
      evidenceKind: "controlled_replay",
      currency: CNY,
      baselineA: case3.baselineA,
      candidateB: makeReplaySide({
        label: "B_auto_routing",
        taskId: "c3-neg",
        route: "background_split",
        checks: ["ui-panel-matches-backend"],
        observations: [
          premiumObs("c3n-plan", "c3-neg", 2_500, "plan"),
          premiumObs("c3n-ui", "c3-neg", 5_000, "direct"),
          premiumObs("c3n-srv", "c3-neg", 5_000, "direct"),
        ],
        cycleShare: 0.025,
        durationMins: 6,
        subtaskCount: 2,
      }),
    });
    expect(case3NegativeControl.candidateB.ledger.premiumTokens.totalTokens).toBe(12_500);
    expect(case3NegativeControl.premiumTokens.verdict).toBe("increased");

    // Case 4: Legacy archive migration + UI -> split_and_relay, same single-turn review billed ONCE per side.
    const case4 = evaluateTaskComparisonPair({
      caseId: "case-4-legacy-migration-and-ui",
      caseName: "Legacy archive migration + UI (split_and_relay)",
      evidenceKind: "controlled_replay",
      currency: CNY,
      baselineA: makeReplaySide({
        label: "A_direct_premium",
        taskId: "c4-a",
        route: "direct",
        checks: ["legacy-load", "interrupt-recovery"],
        reviewPolicySignature: "plan=single_turn,delivery=single_turn",
        observations: [
          premiumObs("c4a-work", "c4-a", 14_000),
          reviewObs("c4a-rev-1", "c4-a", 0.2),
          reviewObs("c4a-rev-reused", "c4-a", 0.2), // Same dedupeKey -> counted ONCE!
        ],
        cycleShare: 0.028,
        durationMins: 12,
      }),
      candidateB: makeReplaySide({
        label: "B_auto_routing",
        taskId: "c4-b",
        route: "split_and_relay",
        checks: ["legacy-load", "interrupt-recovery"],
        reviewPolicySignature: "plan=single_turn,delivery=single_turn",
        observations: [
          premiumObs("c4b-plan", "c4-b", 3_000, "plan"),
          economyObs("c4b-ui", "c4-b", 4_000, 0.2, "delegate"),
          economyObs("c4b-mig-relay", "c4-b", 6_000, 0.3, "relay"),
          reviewObs("c4b-rev-1", "c4-b", 0.2),
          reviewObs("c4b-rev-reused", "c4-b", 0.2), // Same dedupeKey -> counted ONCE!
        ],
        cycleShare: 0.006,
        durationMins: 9,
        subtaskCount: 2,
        modelSwitchCount: 1,
      }),
    });
    expect(case4.qualityOutcome).toBe("same_quality_pass");
    expect(case4.baselineA.ledger.duplicatesDropped).toBe(1);
    expect(case4.candidateB.ledger.duplicatesDropped).toBe(1);
    expect(case4.baselineA.ledger.cost.apiAndOverageByCurrency).toEqual([
      { currency: CNY, amount: 0.2 },
    ]);
    expect(case4.candidateB.ledger.cost.apiAndOverageByCurrency).toEqual([
      { currency: CNY, amount: 0.7 },
    ]);

    // Case 5: Critical bug in economy export -> handback + full premium rework retained in attempts/tokens/cost/time.
    const case5 = evaluateTaskComparisonPair({
      caseId: "case-5-export-rework",
      caseName: "Export critical bug -> handback & premium rework",
      evidenceKind: "controlled_replay",
      currency: CNY,
      baselineA: makeReplaySide({
        label: "A_direct_premium",
        taskId: "c5-a",
        route: "direct",
        checks: ["export-normal", "export-edge"],
        observations: [premiumObs("c5a", "c5-a", 10_000)],
        cycleShare: 0.02,
        durationMins: 8,
      }),
      candidateB: makeReplaySide({
        label: "B_auto_routing",
        taskId: "c5-b",
        route: "model_relay",
        checks: ["export-normal", "export-edge"],
        observations: [
          premiumObs("c5b-plan", "c5-b", 2_000, "plan"),
          economyObs("c5b-econ-fail", "c5-b", 6_000, 0.3, "relay", "failed"),
          premiumObs("c5b-rework", "c5-b", 9_000, "rework", "completed"),
        ],
        cycleShare: 0.022,
        durationMins: 12,
        modelSwitchCount: 2,
        reworkCount: 1,
        firstPassPassed: false,
        finalPassed: true,
      }),
    });
    expect(case5.qualityOutcome).toBe("same_quality_pass");
    expect(case5.candidateB.firstPassPassed).toBe(false);
    expect(case5.candidateB.reworkCount).toBe(1);
    expect(case5.candidateB.ledger.attempts.some((att) => att.status === "failed")).toBe(true);
    expect(case5.candidateB.ledger.premiumTokens.totalTokens).toBe(11_000);
    expect(case5.premiumTokens.verdict).toBe("increased");
    expect(case5.endToEndDuration.verdict).toBe("increased");

    // Quality regression guardrail: skipping a required check MUST be excluded from savings aggregate!
    const regressionPair = evaluateTaskComparisonPair({
      caseId: "case-5-missed-check-regression",
      caseName: "Regression guardrail: skipped required check",
      evidenceKind: "controlled_replay",
      currency: CNY,
      baselineA: case5.baselineA,
      candidateB: makeReplaySide({
        label: "B_auto_routing",
        taskId: "c5-reg",
        route: "model_relay",
        checks: ["export-normal", "export-edge"],
        passedChecks: ["export-normal"],
        missedChecks: ["export-edge"],
        observations: [economyObs("c5r-econ", "c5-reg", 3_000, 0.15, "relay")],
        cycleShare: 0,
        durationMins: 3,
      }),
    });
    expect(regressionPair.qualityOutcome).toBe("regression");
    expect(regressionPair.includedInSavingsAggregate).toBe(false);

    const aggregate = aggregateTaskComparisonReports({
      evidenceKind: "controlled_replay",
      pairs: [case1, case2, case3, case4, case5, regressionPair],
    });
    expect(aggregate.evidenceKind).toBe("controlled_replay");
    expect(aggregate.liveEvidenceStatus).toBe("NOT_RUN");
    expect(aggregate.totalPairs).toBe(6);
    expect(aggregate.sameQualityEligiblePairs).toBe(5);
    expect(aggregate.qualityRegressionCount).toBe(1);
  });

  it("Astra High #3/#7 & Medium #8/#9/#10/#12: canonical alias snapshots, rateUnavailableAtInvocation, invoice correction replay order, terminal billing reconciliation, and overlapping critical path", () => {
    const providerCatalog: ReadonlyArray<ServerProvider> = [
      {
        instanceId: INSTANCE_ID,
        driver: ProviderDriverKind.make("claudeAgent"),
        displayName: "Claude",
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated", type: "oauth" },
        checkedAt: "2026-10-01T00:00:00.000Z",
        models: [
          {
            slug: "claude-opus-4-6",
            name: "Claude Opus 4.6",
            aliases: ["opus-alias"],
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [],
        skills: [],
      },
    ];
    const plan: BillingCyclePlanRecord = {
      planRecordId: "plan-oct",
      billingAccountId: "acct-sub",
      providerInstanceIds: [INSTANCE_ID],
      planLabel: "Monthly Pro",
      periodStart: IsoDateTime.make("2026-10-01T00:00:00.000Z"),
      periodEnd: IsoDateTime.make("2026-10-31T23:59:59.000Z"),
      currency: USD,
      paidAmount: 20,
      status: "verified",
    };

    // High #7 & #3 & Medium #8: alias resolves to canonical slug before profile/tier lookup,
    // tags plan-inferred billingModeSourceAtInvocation, and marks rateUnavailableAtInvocation.
    const aliasSnap = captureInvocationAccountingSnapshot({
      providerInstanceId: INSTANCE_ID,
      model: "opus-alias",
      providers: providerCatalog,
      modelProfiles: {
        [`${INSTANCE_ID}:claude-opus-4-6`]: {
          providerInstanceId: INSTANCE_ID,
          model: "claude-opus-4-6",
          tierClass: "premium",
          allowedRoles: ["execute", "plan", "review"],
          reviewOnly: false,
          billingMode: "unknown",
        },
      },
      billingPlans: [plan],
      timestampMs: Date.parse("2026-10-15T00:00:00.000Z"),
    });
    expect(aliasSnap.canonicalModelAtInvocation).toBe("claude-opus-4-6");
    expect(aliasSnap.tierClassAtInvocation).toBe("premium");
    expect(aliasSnap.billingModeAtInvocation).toBe("subscription");
    expect(aliasSnap.billingModeSourceAtInvocation).toBe("plan_inference");
    expect(aliasSnap.rateUnavailableAtInvocation).toBe(true);

    // Medium #8: historical call captured with rateUnavailableAtInvocation is NOT repriced when a rate is added later!
    const unpricedHistorical = buildTaskAccountingLedger({
      taskId: "task:unpriced-frozen",
      rootThreadId: THREAD_ID,
      coverageScope: "task",
      observations: [
        {
          id: "obs-unpriced",
          taskId: "task:unpriced-frozen",
          threadId: THREAD_ID,
          runId: RUN_ID,
          attemptId: "att-unpriced",
          stepKind: "direct",
          providerInstanceId: INSTANCE_ID,
          dispatchedModel: "opus-alias",
          observedModel: "claude-opus-4-6",
          observationSource: "provider_usage_record",
          tierClassAtInvocation: "premium",
          billingMode: "pay_as_you_go",
          billingModeSource: "provider_hint",
          rateUnavailableAtInvocation: true,
          tokens: { uncachedInputTokens: 1_000_000, outputTokens: 0 },
          status: "completed",
        },
      ],
      modelProfiles: {
        [`${INSTANCE_ID}:claude-opus-4-6`]: {
          providerInstanceId: INSTANCE_ID,
          model: "claude-opus-4-6",
          tierClass: "economy",
          allowedRoles: ["execute"],
          reviewOnly: false,
          billingMode: "pay_as_you_go",
          rate: { currency: USD, inputCostPerMillionTokens: 50, outputCostPerMillionTokens: 100 },
        },
      },
      receivedAtMs: 0,
      endedAtMs: 1_000,
      nowMs: 1_000,
      terminalState: "completed",
    });
    expect(unpricedHistorical.cost.apiAndOverageByCurrency).toEqual([]);
    expect(unpricedHistorical.attempts[0]?.costSource).toBe("unpriced");
    expect(unpricedHistorical.premiumTokens.totalTokens).toBe(1_000_000);

    // Medium #9: manual invoice correction ($10 -> $7) survives later replay of provisional $10 in BOTH arrival orders!
    const makeObs = (
      id: string,
      amount: number,
      extra: {
        status?: string;
        isBackfill?: boolean;
        reportedCostAuthority?: "provisional" | "final" | "invoice_correction";
        reportedCostRevision?: number;
      } = {},
    ) => ({
      id,
      taskId: "task:invoice-replay",
      threadId: THREAD_ID,
      runId: RUN_ID,
      attemptId: "att-inv",
      stepKind: "direct" as const,
      providerInstanceId: INSTANCE_ID,
      dispatchedModel: "claude-opus-4-6",
      observedModel: "claude-opus-4-6",
      observationSource: "provider_usage_record" as const,
      billingMode: "pay_as_you_go" as const,
      dedupeKey: "req-invoice-1",
      tokens: { uncachedInputTokens: 1_000, outputTokens: 200 },
      reportedCost: { currency: USD, amount },
      status: extra.status ?? "completed",
      ...(extra.isBackfill === undefined ? {} : { isBackfill: extra.isBackfill }),
      ...(extra.reportedCostAuthority === undefined
        ? {}
        : { reportedCostAuthority: extra.reportedCostAuthority }),
      ...(extra.reportedCostRevision === undefined
        ? {}
        : { reportedCostRevision: extra.reportedCostRevision }),
    });
    const order1 = buildTaskAccountingLedger({
      taskId: "task:invoice-replay",
      rootThreadId: THREAD_ID,
      coverageScope: "task",
      observations: [
        makeObs("p1", 10, { status: "running", reportedCostAuthority: "provisional" }),
        makeObs("c1", 7, {
          isBackfill: true,
          reportedCostAuthority: "invoice_correction",
          reportedCostRevision: 2,
        }),
        makeObs("p2-replay", 10, { status: "running", reportedCostAuthority: "provisional" }),
        makeObs("f1-replay", 10, { status: "completed", reportedCostAuthority: "final" }),
      ],
      receivedAtMs: 0,
      endedAtMs: 1_000,
      nowMs: 1_000,
      terminalState: "completed",
    });
    expect(order1.cost.apiAndOverageByCurrency).toEqual([{ currency: USD, amount: 7 }]);

    const order2 = buildTaskAccountingLedger({
      taskId: "task:invoice-replay",
      rootThreadId: THREAD_ID,
      coverageScope: "task",
      observations: [
        makeObs("c1-first", 7, {
          isBackfill: true,
          reportedCostAuthority: "invoice_correction",
          reportedCostRevision: 2,
        }),
        makeObs("p1-later", 10, { status: "completed", reportedCostAuthority: "final" }),
      ],
      receivedAtMs: 0,
      endedAtMs: 1_000,
      nowMs: 1_000,
      terminalState: "completed",
    });
    expect(order2.cost.apiAndOverageByCurrency).toEqual([{ currency: USD, amount: 7 }]);

    // Medium #10: terminal observation upgrades model AND reconciles billingMode + billingAccountId!
    const upgradedBilling = buildTaskAccountingLedger({
      taskId: "task:billing-upgrade",
      rootThreadId: THREAD_ID,
      coverageScope: "task",
      observations: [
        {
          id: "stream-1",
          taskId: "task:billing-upgrade",
          threadId: THREAD_ID,
          runId: RUN_ID,
          attemptId: "att-up",
          stepKind: "direct",
          providerInstanceId: INSTANCE_ID,
          dispatchedModel: "gpt-5-mini",
          observedModel: null,
          observationSource: "unknown",
          billingMode: "subscription",
          billingModeSource: "plan_inference",
          billingAccountId: "acct-sub",
          dedupeKey: "req-upgrade-1",
          tokens: { uncachedInputTokens: 100, outputTokens: 10 },
          status: "running",
        },
        {
          id: "term-1",
          taskId: "task:billing-upgrade",
          threadId: THREAD_ID,
          runId: RUN_ID,
          attemptId: "att-up",
          stepKind: "direct",
          providerInstanceId: INSTANCE_ID,
          dispatchedModel: "gpt-5-mini",
          observedModel: "claude-opus-4-6",
          observationSource: "provider_usage_record",
          billingMode: "pay_as_you_go",
          billingModeSource: "provider_hint",
          billingAccountId: "acct-api-real",
          dedupeKey: "req-upgrade-1",
          tokens: { uncachedInputTokens: 500, outputTokens: 100 },
          reportedCost: { currency: USD, amount: 0.45 },
          status: "completed",
        },
      ],
      receivedAtMs: 0,
      endedAtMs: 1_000,
      nowMs: 1_000,
      terminalState: "completed",
    });
    expect(upgradedBilling.attempts[0]?.billingAccountId).toBe("acct-api-real");
    expect(upgradedBilling.cost.apiAndOverageByCurrency).toEqual([{ currency: USD, amount: 0.45 }]);

    // Medium #12: overlapping parent [0, 10m] + child [2m, 12m] + idle gap [12m, 20m] (E2E = 20m) -> criticalPath = 12m, NOT 20m!
    const min = 60_000;
    const overlapLedger = buildTaskAccountingLedger({
      taskId: "task:overlap-cp",
      rootThreadId: THREAD_ID,
      coverageScope: "task",
      observations: [],
      receivedAtMs: 0,
      endedAtMs: 20 * min,
      nowMs: 20 * min,
      terminalState: "completed",
      timelineSpans: [
        { id: "parent-1", startedAtMs: 0, endedAtMs: 10 * min, kind: "active_model" },
        {
          id: "child-1",
          parentSpanId: "parent-1",
          startedAtMs: 2 * min,
          endedAtMs: 12 * min,
          kind: "active_model",
        },
      ],
    });
    expect(overlapLedger.duration.endToEndMs).toBe(20 * min);
    expect(overlapLedger.duration.criticalPathMs).toBe(12 * min);
  });
});
