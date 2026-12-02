import {
  DEFAULT_SERVER_SETTINGS,
  IsoDateTime,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type BillingCyclePlanRecord,
  type CurrencyCode,
  type ServerProvider,
} from "@cobyte/contracts";
import type { UsageRecord } from "@cobyte/provider-core/server/usage";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import {
  buildEnvironmentBillingPeriodActuals,
  buildFamilyTaskAccounting,
  type FamilyThreadAccountingRecords,
} from "./taskAccounting.ts";
import { UsageAggregator } from "./usageAggregation.ts";
import type { RateTable } from "./usagePricing.ts";

const ROOT_THREAD_ID = ThreadId.make("thread:root-1");
const INSTANCE_ID = ProviderInstanceId.make("codex-primary");
const PROVIDER_THREAD_ID = ProviderThreadId.make("pt:root-1");
const EMPTY_RATES: RateTable = new Map();
const USD = "USD" as CurrencyCode;

const PROVIDER: ServerProvider = {
  instanceId: INSTANCE_ID,
  driver: ProviderDriverKind.make("codex"),
  displayName: "Codex",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated", type: "apiKey" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [
    { slug: "modelA", name: "Model A", isCustom: false, capabilities: null },
    { slug: "modelB", name: "Model B", isCustom: false, capabilities: null },
  ],
  slashCommands: [],
  skills: [],
};

describe("taskAccounting regression fixes (B1c, B2, M2, M3)", () => {
  it("B2 & M2 & M3: prefers exact turn intervals over trailing slack, merges cumulative copies, preserves per-group models, applies filterRunId, and counts rework once", () => {
    const run1Id = RunId.make("run:task-1");
    const run2Id = RunId.make("run:task-2");
    const attempt1FailId = RunAttemptId.make("attempt:1-fail");
    const attempt1OkId = RunAttemptId.make("attempt:1-ok");
    const attempt2Id = RunAttemptId.make("attempt:2");

    const t0 = Date.parse("2026-10-01T10:00:00.000Z");
    const t1End = t0 + 10_000; // turn 1: [t0, t0+10s]
    const t2Start = t0 + 12_000; // turn 2: [t0+12s, t0+25s] (within turn 1's 10s trailing slack!)
    const t2End = t0 + 25_000;

    const entry: FamilyThreadAccountingRecords = {
      thread: {
        id: ROOT_THREAD_ID,
        title: "Root thread",
        createdAt: DateTime.makeUnsafe(t0),
        coordinatorMode: undefined,
        lineage: { rootThreadId: ROOT_THREAD_ID, parentThreadId: null, kind: "root" } as never,
      },
      runs: [
        {
          id: run1Id,
          ordinal: 1,
          status: "completed",
          coordinatorTaskId: "task:1",
          modelSelection: { instanceId: INSTANCE_ID, model: "modelA" },
          requestedAt: DateTime.makeUnsafe(t0),
          startedAt: DateTime.makeUnsafe(t0),
          workStartedAt: DateTime.makeUnsafe(t0),
          completedAt: DateTime.makeUnsafe(t1End),
        } as never,
        {
          id: run2Id,
          ordinal: 2,
          status: "completed",
          coordinatorTaskId: "task:2",
          modelSelection: { instanceId: INSTANCE_ID, model: "modelA" },
          requestedAt: DateTime.makeUnsafe(t2Start),
          startedAt: DateTime.makeUnsafe(t2Start),
          workStartedAt: DateTime.makeUnsafe(t2Start),
          completedAt: DateTime.makeUnsafe(t2End),
        } as never,
      ],
      attempts: [
        {
          id: attempt1FailId,
          runId: run1Id,
          attemptOrdinal: 1,
          status: "failed",
          startedAt: DateTime.makeUnsafe(t0),
          completedAt: DateTime.makeUnsafe(t0 + 4_000),
          dispatchedTarget: { instanceId: INSTANCE_ID, model: "modelA" },
        } as never,
        {
          id: attempt1OkId,
          runId: run1Id,
          attemptOrdinal: 2,
          status: "completed",
          startedAt: DateTime.makeUnsafe(t0 + 5_000),
          completedAt: DateTime.makeUnsafe(t1End),
          dispatchedTarget: { instanceId: INSTANCE_ID, model: "modelA" },
        } as never,
        {
          id: attempt2Id,
          runId: run2Id,
          attemptOrdinal: 1,
          status: "completed",
          startedAt: DateTime.makeUnsafe(t2Start),
          completedAt: DateTime.makeUnsafe(t2End),
          dispatchedTarget: { instanceId: INSTANCE_ID, model: "modelA" },
        } as never,
      ],
      providerThreads: [
        {
          id: PROVIDER_THREAD_ID,
          driver: "codex",
          nativeThreadRef: { nativeId: "sess-1" },
        } as never,
      ],
      providerTurns: [
        {
          id: ProviderTurnId.make("turn:1"),
          providerThreadId: PROVIDER_THREAD_ID,
          runAttemptId: attempt1OkId,
          ordinal: 1,
          startedAt: DateTime.makeUnsafe(t0 + 5_000),
          completedAt: DateTime.makeUnsafe(t1End),
        } as never,
        {
          id: ProviderTurnId.make("turn:2"),
          providerThreadId: PROVIDER_THREAD_ID,
          runAttemptId: attempt2Id,
          ordinal: 2,
          startedAt: DateTime.makeUnsafe(t2Start),
          completedAt: DateTime.makeUnsafe(t2End),
        } as never,
      ],
      subagents: [],
      nodes: [],
      runtimeRequests: [],
    };

    const transcriptRecords: ReadonlyArray<UsageRecord> = [
      // Record inside turn 2 (t0 + 15s) — must go to task:2, NOT task:1's trailing slack!
      // Cumulative update 3 -> 30 on dedupeKey "req-a" must retain 30, not 3.
      {
        provider: "codex",
        sessionId: "sess-1",
        model: "modelA",
        timestampMs: t0 + 15_000,
        dedupeKey: "req-a",
        totals: {
          uncachedInputTokens: 3,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
        speed: "standard",
        reportedCostUsd: null,
      },
      {
        provider: "codex",
        sessionId: "sess-1",
        model: "modelA",
        timestampMs: t0 + 16_000,
        dedupeKey: "req-a",
        totals: {
          uncachedInputTokens: 30,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
        speed: "standard",
        reportedCostUsd: null,
      },
      // Second distinct model in the same attempt — modelA must NOT be overwritten as modelB!
      {
        provider: "codex",
        sessionId: "sess-1",
        model: "modelB",
        timestampMs: t0 + 18_000,
        dedupeKey: "req-b",
        totals: {
          uncachedInputTokens: 10,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 5,
          reasoningTokens: 0,
        },
        speed: "standard",
        reportedCostUsd: null,
      },
    ];

    const summary = buildFamilyTaskAccounting({
      rootThreadId: ROOT_THREAD_ID,
      familyThreads: [entry],
      transcriptRecords,
      settings: DEFAULT_SERVER_SETTINGS,
      providers: [PROVIDER],
      rateTable: EMPTY_RATES,
      priceOverrides: EMPTY_RATES,
      modelAliases: new Map(),
      nowMs: t2End,
    });

    const task1 = summary.tasks.find((task) => task.taskId === "task:1")!;
    const task2 = summary.tasks.find((task) => task.taskId === "task:2")!;
    expect(task1.allTokens.totalTokens).toBe(0);
    // 1 failed attempt + 1 retry = 1 rework (NOT 2).
    expect(task1.duration.reworkCount).toBe(1);
    expect(task2.allTokens.totalTokens).toBe(45);
    const observedModels = task2.attempts.map((a) => a.observedModel).sort();
    expect(observedModels).toEqual(["modelA", "modelB"]);

    // filterRunId must restrict results to ONLY the requested run's task.
    const filtered = buildFamilyTaskAccounting({
      rootThreadId: ROOT_THREAD_ID,
      familyThreads: [entry],
      transcriptRecords,
      settings: DEFAULT_SERVER_SETTINGS,
      providers: [PROVIDER],
      rateTable: EMPTY_RATES,
      priceOverrides: EMPTY_RATES,
      modelAliases: new Map(),
      nowMs: t2End,
      filterRunId: run2Id,
    });
    expect(filtered.tasks.map((task) => task.taskId)).toEqual(["task:2"]);
  });

  it("B1c: feeds environment Billing-Period Actual Spend with documented provider-reported API charges", () => {
    const plans: ReadonlyArray<BillingCyclePlanRecord> = [
      {
        planRecordId: "plan-1",
        billingAccountId: "acct-sub",
        providerInstanceIds: [INSTANCE_ID],
        planLabel: "Monthly Pro",
        periodStart: IsoDateTime.make("2026-10-01T00:00:00.000Z"),
        periodEnd: IsoDateTime.make("2026-10-31T23:59:59.000Z"),
        currency: USD,
        paidAmount: 20,
        status: "verified",
      },
    ];
    const records: ReadonlyArray<UsageRecord> = [
      {
        provider: "codex",
        sessionId: "env-sess",
        model: "modelA",
        timestampMs: Date.parse("2026-10-10T10:00:00.000Z"),
        dedupeKey: "env-req-1",
        totals: {
          uncachedInputTokens: 1000,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 500,
          reasoningTokens: 0,
        },
        speed: "standard",
        reportedCostUsd: 4.5,
      },
    ];
    const result = buildEnvironmentBillingPeriodActuals({
      billingPlans: plans,
      buckets: [],
      actualChargeRecords: records,
      settings: DEFAULT_SERVER_SETTINGS,
    });
    expect(result.billingPeriodActuals.totalActualByCurrency).toEqual([
      { currency: USD, amount: 24.5 },
    ]);
  });

  it("3.1, 3.2 & 3.3: attributes post-cancel arrivals, freezes invocation snapshots across settings edits, and computes exact 12-minute parallel critical path", () => {
    const CNY = "CNY" as CurrencyCode;
    const min = 60_000;
    const t0 = Date.parse("2026-10-12T08:00:00.000Z");

    const branch1ThreadId = ThreadId.make("thread:branch-1");
    const branch2ThreadId = ThreadId.make("thread:branch-2");
    const planRunId = RunId.make("run:plan");
    const b1RunId = RunId.make("run:branch-1");
    const b2RunId = RunId.make("run:branch-2");
    const integrateRunId = RunId.make("run:integrate");
    const reworkRunId = RunId.make("run:rework");
    const cancelledRunId = RunId.make("run:cancelled-task");

    const attPlan = RunAttemptId.make("att:plan");
    const attB1 = RunAttemptId.make("att:b1");
    const attB2 = RunAttemptId.make("att:b2");
    const attInt = RunAttemptId.make("att:integrate");
    const attRework = RunAttemptId.make("att:rework");
    const attCancelled = RunAttemptId.make("att:cancelled");

    const ptRoot = ProviderThreadId.make("pt:root-12m");
    const ptB1 = ProviderThreadId.make("pt:b1");
    const ptB2 = ProviderThreadId.make("pt:b2");

    const rootEntry: FamilyThreadAccountingRecords = {
      thread: {
        id: ROOT_THREAD_ID,
        title: "Parallel + rework task",
        createdAt: DateTime.makeUnsafe(t0),
        coordinatorMode: {
          enabled: true,
          templateId: "default" as never,
          strategy: "split_and_relay",
          activeTaskId: "task:12m",
        },
        lineage: { rootThreadId: ROOT_THREAD_ID, parentThreadId: null, kind: "root" } as never,
      },
      runs: [
        {
          id: planRunId,
          ordinal: 1,
          status: "completed",
          coordinatorTaskId: "task:12m",
          coordinatorStepKind: "plan",
          modelSelection: { instanceId: INSTANCE_ID, model: "modelA" },
          requestedAt: DateTime.makeUnsafe(t0),
          startedAt: DateTime.makeUnsafe(t0),
          workStartedAt: DateTime.makeUnsafe(t0),
          completedAt: DateTime.makeUnsafe(t0 + 2 * min),
        } as never,
        {
          id: integrateRunId,
          ordinal: 2,
          status: "completed",
          coordinatorTaskId: "task:12m",
          coordinatorStepKind: "verify",
          modelSelection: { instanceId: INSTANCE_ID, model: "modelA" },
          requestedAt: DateTime.makeUnsafe(t0 + 8 * min),
          startedAt: DateTime.makeUnsafe(t0 + 8 * min),
          workStartedAt: DateTime.makeUnsafe(t0 + 8 * min),
          completedAt: DateTime.makeUnsafe(t0 + 10 * min),
        } as never,
        {
          id: reworkRunId,
          ordinal: 3,
          status: "completed",
          coordinatorTaskId: "task:12m",
          coordinatorStepKind: "rework",
          modelSelection: { instanceId: INSTANCE_ID, model: "modelA" },
          requestedAt: DateTime.makeUnsafe(t0 + 10 * min),
          startedAt: DateTime.makeUnsafe(t0 + 10 * min),
          workStartedAt: DateTime.makeUnsafe(t0 + 10 * min),
          completedAt: DateTime.makeUnsafe(t0 + 12 * min),
        } as never,
        {
          id: cancelledRunId,
          ordinal: 4,
          status: "cancelled",
          coordinatorTaskId: "task:cancelled",
          coordinatorStepKind: "direct",
          modelSelection: { instanceId: INSTANCE_ID, model: "modelA" },
          requestedAt: DateTime.makeUnsafe(t0 + 20 * min),
          startedAt: DateTime.makeUnsafe(t0 + 20 * min),
          workStartedAt: DateTime.makeUnsafe(t0 + 20 * min),
          completedAt: DateTime.makeUnsafe(t0 + 20 * min + 5_000),
        } as never,
      ],
      attempts: [
        {
          id: attPlan,
          runId: planRunId,
          attemptOrdinal: 1,
          status: "completed",
          startedAt: DateTime.makeUnsafe(t0),
          completedAt: DateTime.makeUnsafe(t0 + 2 * min),
          dispatchedTarget: { instanceId: INSTANCE_ID, model: "modelA" },
          // Frozen invocation snapshot: premium + CNY connection rate even though current settings differ!
          tierClassAtInvocation: "premium",
          billingModeAtInvocation: "pay_as_you_go",
          billingAccountIdAtInvocation: "acct-frozen",
          connectionRateSnapshot: {
            currency: CNY,
            inputCostPerMillionTokens: 1_000,
            outputCostPerMillionTokens: 2_000,
            rateVersion: "frozen-v1",
          },
        } as never,
        {
          id: attInt,
          runId: integrateRunId,
          attemptOrdinal: 1,
          status: "completed",
          startedAt: DateTime.makeUnsafe(t0 + 8 * min),
          completedAt: DateTime.makeUnsafe(t0 + 10 * min),
          dispatchedTarget: { instanceId: INSTANCE_ID, model: "modelA" },
        } as never,
        {
          id: attRework,
          runId: reworkRunId,
          attemptOrdinal: 1,
          status: "completed",
          startedAt: DateTime.makeUnsafe(t0 + 10 * min),
          completedAt: DateTime.makeUnsafe(t0 + 12 * min),
          dispatchedTarget: { instanceId: INSTANCE_ID, model: "modelA" },
        } as never,
        {
          id: attCancelled,
          runId: cancelledRunId,
          attemptOrdinal: 1,
          status: "cancelled",
          startedAt: DateTime.makeUnsafe(t0 + 20 * min),
          completedAt: DateTime.makeUnsafe(t0 + 20 * min + 5_000),
          dispatchedTarget: { instanceId: INSTANCE_ID, model: "modelA" },
        } as never,
      ],
      providerThreads: [
        { id: ptRoot, driver: "codex", nativeThreadRef: { nativeId: "sess-root-12m" } } as never,
      ],
      providerTurns: [
        {
          id: ProviderTurnId.make("turn:plan"),
          providerThreadId: ptRoot,
          runAttemptId: attPlan,
          ordinal: 1,
          startedAt: DateTime.makeUnsafe(t0),
          completedAt: DateTime.makeUnsafe(t0 + 2 * min),
        } as never,
        {
          id: ProviderTurnId.make("turn:cancelled"),
          providerThreadId: ptRoot,
          runAttemptId: attCancelled,
          ordinal: 2,
          status: "cancelled",
          startedAt: DateTime.makeUnsafe(t0 + 20 * min),
          completedAt: DateTime.makeUnsafe(t0 + 20 * min + 5_000),
        } as never,
      ],
      subagents: [
        {
          id: "sub-1",
          runId: planRunId,
          childThreadId: branch1ThreadId,
          coordinatorTaskId: "task:12m",
        } as never,
        {
          id: "sub-2",
          runId: planRunId,
          childThreadId: branch2ThreadId,
          coordinatorTaskId: "task:12m",
        } as never,
      ],
      nodes: [],
      runtimeRequests: [],
    };

    const branch1Entry: FamilyThreadAccountingRecords = {
      thread: {
        id: branch1ThreadId,
        title: "Branch 1",
        createdAt: DateTime.makeUnsafe(t0 + 2 * min),
        coordinatorMode: undefined,
        lineage: { rootThreadId: ROOT_THREAD_ID, parentThreadId: ROOT_THREAD_ID } as never,
      },
      runs: [
        {
          id: b1RunId,
          ordinal: 1,
          status: "completed",
          coordinatorTaskId: "task:12m",
          modelSelection: { instanceId: INSTANCE_ID, model: "modelB" },
          requestedAt: DateTime.makeUnsafe(t0 + 2 * min),
          startedAt: DateTime.makeUnsafe(t0 + 2 * min),
          workStartedAt: DateTime.makeUnsafe(t0 + 2 * min),
          completedAt: DateTime.makeUnsafe(t0 + 6 * min),
        } as never,
      ],
      attempts: [
        {
          id: attB1,
          runId: b1RunId,
          attemptOrdinal: 1,
          status: "completed",
          startedAt: DateTime.makeUnsafe(t0 + 2 * min),
          completedAt: DateTime.makeUnsafe(t0 + 6 * min),
          dispatchedTarget: { instanceId: INSTANCE_ID, model: "modelB" },
        } as never,
      ],
      providerThreads: [
        { id: ptB1, driver: "codex", nativeThreadRef: { nativeId: "sess-b1" } } as never,
      ],
      providerTurns: [],
      subagents: [],
      nodes: [],
      runtimeRequests: [],
    };

    const branch2Entry: FamilyThreadAccountingRecords = {
      thread: {
        id: branch2ThreadId,
        title: "Branch 2",
        createdAt: DateTime.makeUnsafe(t0 + 2 * min),
        coordinatorMode: undefined,
        lineage: { rootThreadId: ROOT_THREAD_ID, parentThreadId: ROOT_THREAD_ID } as never,
      },
      runs: [
        {
          id: b2RunId,
          ordinal: 1,
          status: "completed",
          coordinatorTaskId: "task:12m",
          modelSelection: { instanceId: INSTANCE_ID, model: "modelB" },
          requestedAt: DateTime.makeUnsafe(t0 + 2 * min),
          startedAt: DateTime.makeUnsafe(t0 + 2 * min),
          workStartedAt: DateTime.makeUnsafe(t0 + 2 * min),
          completedAt: DateTime.makeUnsafe(t0 + 8 * min),
        } as never,
      ],
      attempts: [
        {
          id: attB2,
          runId: b2RunId,
          attemptOrdinal: 1,
          status: "completed",
          startedAt: DateTime.makeUnsafe(t0 + 2 * min),
          completedAt: DateTime.makeUnsafe(t0 + 8 * min),
          dispatchedTarget: { instanceId: INSTANCE_ID, model: "modelB" },
        } as never,
      ],
      providerThreads: [
        { id: ptB2, driver: "codex", nativeThreadRef: { nativeId: "sess-b2" } } as never,
      ],
      providerTurns: [],
      subagents: [],
      nodes: [],
      runtimeRequests: [],
    };

    const transcriptRecords: ReadonlyArray<UsageRecord> = [
      // Plan record matched to attPlan -> uses frozen invocation tier ("premium") + frozen CNY rate (¥1.00 + ¥0.20 = ¥1.20)!
      {
        provider: "codex",
        sessionId: "sess-root-12m",
        model: "modelA",
        timestampMs: t0 + 1 * min,
        dedupeKey: "req-plan-1",
        totals: {
          uncachedInputTokens: 1_000,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 100,
          reasoningTokens: 0,
        },
        speed: "standard",
        reportedCostUsd: null,
      },
      // Post-cancel delayed transcript record arriving 30s after cancellation -> Priority 4 attributes to task:cancelled!
      {
        provider: "codex",
        sessionId: "sess-root-12m",
        model: "modelA",
        timestampMs: t0 + 20 * min + 35_000,
        dedupeKey: "req-post-cancel-flush",
        totals: {
          uncachedInputTokens: 400,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 100,
          reasoningTokens: 0,
        },
        speed: "standard",
        reportedCostUsd: 0.05,
      },
    ];

    // Even if current settings reclassify modelA as "economy" with a different rate, frozen snapshot on attPlan wins!
    const mutatedLaterSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      coordinatorModelProfiles: {
        [`${INSTANCE_ID}:modelA`]: {
          providerInstanceId: INSTANCE_ID,
          model: "modelA",
          tierClass: "economy" as const,
          allowedRoles: ["execute" as const],
          reviewOnly: false,
          billingMode: "pay_as_you_go" as const,
          rate: {
            currency: USD,
            inputCostPerMillionTokens: 99,
            outputCostPerMillionTokens: 99,
            rateVersion: "later-mutated",
          },
        },
      },
    };

    const summary = buildFamilyTaskAccounting({
      rootThreadId: ROOT_THREAD_ID,
      familyThreads: [rootEntry, branch1Entry, branch2Entry],
      transcriptRecords,
      settings: mutatedLaterSettings,
      providers: [PROVIDER],
      rateTable: EMPTY_RATES,
      priceOverrides: EMPTY_RATES,
      modelAliases: new Map(),
      nowMs: t0 + 25 * min,
    });

    const task12m = summary.tasks.find((task) => task.taskId === "task:12m")!;
    const taskCancelled = summary.tasks.find((task) => task.taskId === "task:cancelled")!;

    expect(task12m.duration.endToEndMs).toBe(12 * min);
    expect(task12m.duration.criticalPathMs).toBe(12 * min);
    expect(task12m.subtaskCount).toBe(2);
    expect(task12m.premiumTokens.totalTokens).toBe(1_100);
    expect(task12m.cost.apiAndOverageByCurrency).toEqual([{ currency: CNY, amount: 1.2 }]);
    expect(task12m.cost.rateVersions).toEqual(["frozen-v1"]);

    // Post-cancel delayed arrival attributed cleanly to task:cancelled with terminalState "cancelled".
    expect(taskCancelled.duration.terminalState).toBe("cancelled");
    expect(taskCancelled.allTokens.totalTokens).toBe(500);
    expect(taskCancelled.cost.apiAndOverageByCurrency).toEqual([{ currency: USD, amount: 0.05 }]);
  });

  it("Astra High #2/#4/#5: merges streaming->terminal actuals, isolates connection identity, flags shared ambiguity, and ignores expired plans", () => {
    const CNY = "CNY" as CurrencyCode;
    const claudeA = ProviderInstanceId.make("claude-usd");
    const claudeB = ProviderInstanceId.make("claude-cny");
    const providers: ReadonlyArray<ServerProvider> = [
      { ...PROVIDER, instanceId: claudeA, driver: ProviderDriverKind.make("claudeAgent") },
      { ...PROVIDER, instanceId: claudeB, driver: ProviderDriverKind.make("claudeAgent") },
    ];
    const expiredPlan: BillingCyclePlanRecord = {
      planRecordId: "plan-expired-sep",
      billingAccountId: "acct-sub-old",
      providerInstanceIds: [claudeA],
      planLabel: "September Sub (Expired)",
      periodStart: IsoDateTime.make("2026-09-01T00:00:00.000Z"),
      periodEnd: IsoDateTime.make("2026-09-30T23:59:59.000Z"),
      currency: USD,
      paidAmount: 20,
      status: "verified",
    };
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      coordinatorModelProfiles: {
        [`${claudeA}:claude-sonnet-4`]: {
          providerInstanceId: claudeA,
          model: "claude-sonnet-4",
          tierClass: "standard" as const,
          allowedRoles: ["execute" as const],
          reviewOnly: false,
          billingMode: "unknown" as const,
          billingAccountId: "acct-usd",
          rate: { currency: USD, inputCostPerMillionTokens: 10, outputCostPerMillionTokens: 20 },
        },
        [`${claudeB}:claude-sonnet-4`]: {
          providerInstanceId: claudeB,
          model: "claude-sonnet-4",
          tierClass: "standard" as const,
          allowedRoles: ["execute" as const],
          reviewOnly: false,
          billingMode: "pay_as_you_go" as const,
          billingAccountId: "acct-cny",
          rate: { currency: CNY, inputCostPerMillionTokens: 100, outputCostPerMillionTokens: 200 },
        },
      },
    };

    // High #2: Streaming record (reportedCostUsd: null) followed by terminal record (reportedCostUsd: 1.75)
    // must be merged and retained in aggregated.acceptedRecords even when apiEquivalent is toggled on!
    const aggregator = new UsageAggregator({
      timeZone: "UTC",
      sinceDay: "2026-10-01",
      untilDay: "2026-10-31",
      rates: EMPTY_RATES,
      apiEquivalent: true,
      retainAcceptedRecords: true,
    });
    const octTs = Date.parse("2026-10-15T12:00:00.000Z");
    aggregator.add(
      {
        provider: "claude",
        sessionId: "s-term",
        model: "claude-sonnet-4",
        timestampMs: octTs,
        dedupeKey: "req-stream-term",
        totals: {
          uncachedInputTokens: 100,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 10,
          reasoningTokens: 0,
        },
        speed: "standard",
        reportedCostUsd: null,
      },
      "/dir-a",
      [claudeA],
    );
    aggregator.add(
      {
        provider: "claude",
        sessionId: "s-term",
        model: "claude-sonnet-4",
        timestampMs: octTs + 2_000,
        dedupeKey: "req-stream-term",
        totals: {
          uncachedInputTokens: 1_000,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 200,
          reasoningTokens: 0,
        },
        speed: "standard",
        reportedCostUsd: 1.75,
      },
      "/dir-a",
      [claudeA],
    );
    // High #4 + High #5: Record on claudeA in October (AFTER expired September plan) -> priced at USD rate ($1.00)!
    aggregator.add(
      {
        provider: "claude",
        sessionId: "s-a",
        model: "claude-sonnet-4",
        timestampMs: octTs + 5_000,
        dedupeKey: "req-a-oct",
        totals: {
          uncachedInputTokens: 100_000,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
        speed: "standard",
        reportedCostUsd: null,
      },
      "/dir-a",
      [claudeA],
    );
    // High #4: Record on claudeB -> priced at CNY rate (¥10.00), NOT claudeA's USD rate!
    aggregator.add(
      {
        provider: "claude",
        sessionId: "s-b",
        model: "claude-sonnet-4",
        timestampMs: octTs + 6_000,
        dedupeKey: "req-b-oct",
        totals: {
          uncachedInputTokens: 100_000,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
        speed: "standard",
        reportedCostUsd: null,
      },
      "/dir-b",
      [claudeB],
    );

    const finished = aggregator.finish();
    const actuals = buildEnvironmentBillingPeriodActuals({
      billingPlans: [expiredPlan],
      buckets: finished.buckets,
      actualChargeRecords: finished.acceptedRecords,
      settings,
      providers,
    });
    // USD = $20 (expired plan record) + $1.75 (terminal reportedCost) + $1.00 (claudeA Oct estimate) = $22.75
    // CNY = ¥10.00 (claudeB Oct estimate)
    expect(actuals.billingPeriodActuals.totalActualByCurrency).toEqual([
      { currency: CNY, amount: 10 },
      { currency: USD, amount: 22.75 },
    ]);

    // High #4 shared-source ambiguity: when two conflicting connections share one source,
    // refuse arbitrary first-profile pricing and record "ambiguous_connection_rate".
    const ambiguous = buildEnvironmentBillingPeriodActuals({
      billingPlans: [],
      buckets: [],
      actualChargeRecords: [
        {
          record: {
            provider: "claude",
            sessionId: "s-shared",
            model: "claude-sonnet-4",
            timestampMs: octTs,
            dedupeKey: "req-shared",
            totals: {
              uncachedInputTokens: 100_000,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 0,
              reasoningTokens: 0,
            },
            speed: "standard",
            reportedCostUsd: null,
          },
          instanceIds: [claudeA, claudeB],
        },
      ],
      settings,
      providers,
    });
    expect(ambiguous.billingPeriodActuals.totalActualByCurrency).toEqual([]);
    expect(ambiguous.billingPeriodActuals.unknownReasons).toContain("ambiguous_connection_rate");
  });

  it("Astra High #3/#7 & Medium #8/#11/#12: plan-inference yields to API evidence, frozen review snapshots hold across edits, post-cancel beats future pre-start slack, and overlapping parent/child critical path is exact", () => {
    const min = 60_000;
    const t0 = Date.parse("2026-10-15T10:00:00.000Z");
    const pt = ProviderThreadId.make("pt:astra-regressions");
    const runCancelId = RunId.make("run:cancel-a");
    const runFutureId = RunId.make("run:future-b");
    const runParentId = RunId.make("run:overlap-parent");
    const runChildId = RunId.make("run:overlap-child");
    const childThreadId = ThreadId.make("thread:overlap-child");
    const attCancel = RunAttemptId.make("att:cancel-a");
    const attFuture = RunAttemptId.make("att:future-b");
    const attParent = RunAttemptId.make("att:overlap-parent");
    const attChild = RunAttemptId.make("att:overlap-child");

    const activePlan: BillingCyclePlanRecord = {
      planRecordId: "plan-oct-active",
      billingAccountId: "acct-sub-oct",
      providerInstanceIds: [INSTANCE_ID],
      planLabel: "October Sub",
      periodStart: IsoDateTime.make("2026-10-01T00:00:00.000Z"),
      periodEnd: IsoDateTime.make("2026-10-31T23:59:59.000Z"),
      currency: USD,
      paidAmount: 20,
      status: "verified",
    };

    const rootEntry: FamilyThreadAccountingRecords = {
      thread: {
        id: ROOT_THREAD_ID,
        title: "Astra regressions root",
        createdAt: DateTime.makeUnsafe(t0),
        coordinatorMode: {
          enabled: true,
          templateId: "default" as never,
          strategy: "background_split",
          activeTaskId: "task:overlap",
          reviewAttempts: [
            {
              attemptId: "rev-att-frozen",
              attemptOrdinal: 1,
              reviewId: "rev-1",
              taskId: "task:overlap",
              stage: "delivery",
              method: "single_turn",
              providerInstanceId: INSTANCE_ID,
              requestedBinding: { instanceId: INSTANCE_ID, model: "modelA" },
              dispatchedTarget: { instanceId: INSTANCE_ID, model: "modelA" },
              observedModel: "modelA",
              observedRawModel: "modelA",
              observationSource: "provider_usage_record",
              providerRequestId: "req-rev-1",
              usageAvailable: true,
              usage: {
                uncachedInputTokens: 1_000_000,
                cachedInputTokens: 0,
                cacheCreationTokens: 0,
                outputTokens: 0,
                reasoningTokens: 0,
                reportedCostUsd: null,
              },
              status: "completed",
              startedAt: IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(t0))),
              completedAt: IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(t0 + 1_000))),
              // Frozen at invocation: economy + $1/M rate (settings later mutated to $99/M!)
              canonicalModelAtInvocation: "modelA",
              tierClassAtInvocation: "economy",
              billingModeAtInvocation: "pay_as_you_go",
              billingModeSourceAtInvocation: "profile",
              billingAccountIdAtInvocation: "acct-rev-frozen",
              connectionRateSnapshot: {
                currency: USD,
                inputCostPerMillionTokens: 1,
                outputCostPerMillionTokens: 2,
                rateVersion: "rev-frozen-v1",
              },
            },
          ],
        },
        lineage: { rootThreadId: ROOT_THREAD_ID, parentThreadId: null, kind: "root" } as never,
      },
      runs: [
        // Turn A cancelled at t0 + 10s; Turn B starts at t0 + 40s (30s later).
        // Delayed flush at t0 + 39s (29s after cancel, 1s BEFORE Turn B starts!) must go to Turn A!
        {
          id: runCancelId,
          ordinal: 1,
          status: "cancelled",
          coordinatorTaskId: "task:cancel-vs-future",
          modelSelection: { instanceId: INSTANCE_ID, model: "modelA" },
          requestedAt: DateTime.makeUnsafe(t0),
          startedAt: DateTime.makeUnsafe(t0),
          workStartedAt: DateTime.makeUnsafe(t0),
          completedAt: DateTime.makeUnsafe(t0 + 10_000),
        } as never,
        {
          id: runFutureId,
          ordinal: 2,
          status: "completed",
          coordinatorTaskId: "task:future-turn",
          modelSelection: { instanceId: INSTANCE_ID, model: "modelA" },
          requestedAt: DateTime.makeUnsafe(t0 + 40_000),
          startedAt: DateTime.makeUnsafe(t0 + 40_000),
          workStartedAt: DateTime.makeUnsafe(t0 + 40_000),
          completedAt: DateTime.makeUnsafe(t0 + 50_000),
        } as never,
        // Overlapping parent [t0 + 5m, t0 + 15m] + child [t0 + 7m, t0 + 17m] + idle gap until t0 + 25m
        {
          id: runParentId,
          ordinal: 3,
          status: "completed",
          coordinatorTaskId: "task:overlap",
          modelSelection: { instanceId: INSTANCE_ID, model: "modelA" },
          requestedAt: DateTime.makeUnsafe(t0 + 5 * min),
          startedAt: DateTime.makeUnsafe(t0 + 5 * min),
          workStartedAt: DateTime.makeUnsafe(t0 + 5 * min),
          completedAt: DateTime.makeUnsafe(t0 + 15 * min),
        } as never,
      ],
      attempts: [
        {
          id: attCancel,
          runId: runCancelId,
          attemptOrdinal: 1,
          status: "cancelled",
          startedAt: DateTime.makeUnsafe(t0),
          completedAt: DateTime.makeUnsafe(t0 + 10_000),
          dispatchedTarget: { instanceId: INSTANCE_ID, model: "modelA" },
          // Frozen via plan_inference as "subscription" -> must yield to explicit API billing evidence!
          canonicalModelAtInvocation: "modelA",
          billingModeAtInvocation: "subscription",
          billingModeSourceAtInvocation: "plan_inference",
          billingAccountIdAtInvocation: "acct-sub-oct",
        } as never,
        {
          id: attFuture,
          runId: runFutureId,
          attemptOrdinal: 1,
          status: "completed",
          startedAt: DateTime.makeUnsafe(t0 + 40_000),
          completedAt: DateTime.makeUnsafe(t0 + 50_000),
          dispatchedTarget: { instanceId: INSTANCE_ID, model: "modelA" },
        } as never,
        {
          id: attParent,
          runId: runParentId,
          attemptOrdinal: 1,
          status: "completed",
          startedAt: DateTime.makeUnsafe(t0 + 5 * min),
          completedAt: DateTime.makeUnsafe(t0 + 15 * min),
          dispatchedTarget: { instanceId: INSTANCE_ID, model: "modelA" },
        } as never,
      ],
      providerThreads: [
        { id: pt, driver: "codex", nativeThreadRef: { nativeId: "sess-astra" } } as never,
      ],
      providerTurns: [
        {
          id: ProviderTurnId.make("turn:cancel-a"),
          providerThreadId: pt,
          runAttemptId: attCancel,
          ordinal: 1,
          status: "cancelled",
          startedAt: DateTime.makeUnsafe(t0),
          completedAt: DateTime.makeUnsafe(t0 + 10_000),
        } as never,
        {
          id: ProviderTurnId.make("turn:future-b"),
          providerThreadId: pt,
          runAttemptId: attFuture,
          ordinal: 2,
          status: "completed",
          startedAt: DateTime.makeUnsafe(t0 + 40_000),
          completedAt: DateTime.makeUnsafe(t0 + 50_000),
        } as never,
      ],
      subagents: [
        {
          id: "sub-overlap",
          runId: runParentId,
          childThreadId,
          coordinatorTaskId: "task:overlap",
        } as never,
      ],
      nodes: [],
      runtimeRequests: [],
    };

    const childEntry: FamilyThreadAccountingRecords = {
      thread: {
        id: childThreadId,
        title: "Overlap child",
        createdAt: DateTime.makeUnsafe(t0 + 7 * min),
        coordinatorMode: undefined,
        lineage: { rootThreadId: ROOT_THREAD_ID, parentThreadId: ROOT_THREAD_ID } as never,
      },
      runs: [
        {
          id: runChildId,
          ordinal: 1,
          status: "completed",
          coordinatorTaskId: "task:overlap",
          modelSelection: { instanceId: INSTANCE_ID, model: "modelB" },
          requestedAt: DateTime.makeUnsafe(t0 + 7 * min),
          startedAt: DateTime.makeUnsafe(t0 + 7 * min),
          workStartedAt: DateTime.makeUnsafe(t0 + 7 * min),
          completedAt: DateTime.makeUnsafe(t0 + 17 * min),
        } as never,
      ],
      attempts: [
        {
          id: attChild,
          runId: runChildId,
          attemptOrdinal: 1,
          status: "completed",
          startedAt: DateTime.makeUnsafe(t0 + 7 * min),
          completedAt: DateTime.makeUnsafe(t0 + 17 * min),
          dispatchedTarget: { instanceId: INSTANCE_ID, model: "modelB" },
        } as never,
      ],
      providerThreads: [],
      providerTurns: [],
      subagents: [],
      nodes: [],
      runtimeRequests: [],
    };

    const mutatedSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      usageBillingPlans: { [activePlan.planRecordId]: activePlan },
      coordinatorModelProfiles: {
        [`${INSTANCE_ID}:modelA`]: {
          providerInstanceId: INSTANCE_ID,
          model: "modelA",
          tierClass: "premium" as const,
          allowedRoles: ["execute" as const],
          reviewOnly: false,
          billingMode: "unknown" as const,
          rate: {
            currency: USD,
            inputCostPerMillionTokens: 99,
            outputCostPerMillionTokens: 99,
            rateVersion: "later-v99",
          },
        },
      },
    };

    const summary = buildFamilyTaskAccounting({
      rootThreadId: ROOT_THREAD_ID,
      familyThreads: [rootEntry, childEntry],
      transcriptRecords: [
        {
          provider: "codex",
          sessionId: "sess-astra",
          model: "modelA",
          billingProvider: "openai-api",
          timestampMs: t0 + 39_000, // 29s after cancel A, 1s before Turn B starts!
          dedupeKey: "req-delayed-cancel",
          totals: {
            uncachedInputTokens: 600,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 150,
            reasoningTokens: 0,
          },
          speed: "standard",
          reportedCostUsd: 0.35,
        },
      ],
      settings: mutatedSettings,
      providers: [PROVIDER],
      rateTable: EMPTY_RATES,
      priceOverrides: EMPTY_RATES,
      modelAliases: new Map(),
      nowMs: t0 + 25 * min,
    });

    const cancelTask = summary.tasks.find((t) => t.taskId === "task:cancel-vs-future")!;
    const futureTask = summary.tasks.find((t) => t.taskId === "task:future-turn")!;
    const overlapTask = summary.tasks.find((t) => t.taskId === "task:overlap")!;

    // Medium #11: delayed cancel flush belongs to cancelTask, NOT futureTask!
    expect(cancelTask.allTokens.totalTokens).toBe(750);
    expect(futureTask.allTokens.totalTokens).toBe(0);
    // High #3: plan_inference subscription yielded to explicit API billing evidence ($0.35)!
    expect(cancelTask.cost.apiAndOverageByCurrency).toEqual([{ currency: USD, amount: 0.35 }]);
    // Medium #8: frozen review snapshot used $1/M (=$1.00) and economy tier, NOT mutated $99/M or premium!
    expect(overlapTask.economyTokens.totalTokens).toBe(1_000_000);
    expect(overlapTask.cost.apiAndOverageByCurrency).toEqual([{ currency: USD, amount: 1 }]);
    expect(overlapTask.cost.rateVersions).toEqual(["rev-frozen-v1"]);
    // Medium #12: parent [5m, 15m] + child [7m, 17m] -> critical path is 12m (NOT 20m), even with E2E = 17m!
    expect(overlapTask.duration.criticalPathMs).toBe(12 * min);
  });
});
