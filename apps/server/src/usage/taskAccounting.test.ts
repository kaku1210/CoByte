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
});
