import {
  CheckpointScopeId,
  CommandId,
  ContextHandoffId,
  ContextTransferId,
  CoordinatorRoleTemplateId,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  MessageId,
  NodeId,
  OrchestrationV2DomainEvent,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  TextGenerationError,
  ThreadId,
  TurnItemId,
  type OrchestrationV2MidTurnCompactionContinuation,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type ServerSettings as ServerSettingsContract,
} from "@cobyte/contracts";
import * as IdAllocator from "@cobyte/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@cobyte/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@cobyte/provider-core/server/ProviderContinuationRequests";
import type { ContinuationSummaryGenerationInput } from "@cobyte/provider-core/server/textGeneration";
import { it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as PreviewAgentActivity from "../preview/PreviewAgentActivity.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { ThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CheckpointService from "./CheckpointService.ts";
import { deliverContextHandoffs } from "./ContextHandoffDelivery.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import { isModelRelayReturnToMainRun } from "./coordinatorRouting.ts";
import * as EventSink from "./EventSink.ts";
import {
  buildMidTurnCompactionContinuationPrompt,
  evaluateMidTurnExternalCompactionBreak,
  evaluateTurnBoundaryExternalCompaction,
  EXTERNAL_COMPACTION_SUMMARY_MESSAGE_KIND,
  isExternalContinuationSummaryHandoff,
  shouldUseExternalSummaryForProviderHandoff,
} from "./ExternalCompaction.ts";
import * as IdleCompactionService from "./IdleCompactionService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnStart from "./ProviderTurnStartService.ts";
import { layerNoTaskFolders } from "./ProviderTurnStartService.testkit.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const isDomainEvent = Schema.is(OrchestrationV2DomainEvent);

const NOW_MS = Date.parse("2026-10-20T12:00:00.000Z");
const at = (offsetMs = 0) => DateTime.makeUnsafe(NOW_MS + offsetMs);

const FABLE_ID = ProviderInstanceId.make("claudeAgent_fableai");
const NEON_ID = ProviderInstanceId.make("antigravity_gemini_ultra_endto1217");
const NEON_SELECTION = { instanceId: NEON_ID, model: "gemini-4-neon" };
const FABLE_SELECTION = { instanceId: FABLE_ID, model: "claude-fable-5-2" };
const COORDINATOR_TEMPLATE_ID = CoordinatorRoleTemplateId.make("fable-coordinator");

function makeFableSettings(overrides?: {
  readonly enabled?: boolean;
  readonly triggerContextTokens?: number;
  readonly rawToolOutputRecentTurns?: number;
  readonly modelSelection?: typeof NEON_SELECTION | null;
  readonly summaryMaxTokens?: number;
  readonly midTurnBreakContextTokens?: number | null | undefined;
  readonly midTurnMaxToolCalls?: number | null | undefined;
  readonly midTurnMaxAutoContinuations?: number | undefined;
  readonly templateTriggerOverride?: number | null;
  readonly idleCompaction?: ServerSettingsContract["idleCompaction"];
}): ServerSettingsContract {
  return {
    ...DEFAULT_SERVER_SETTINGS,
    ...(overrides?.idleCompaction !== undefined
      ? { idleCompaction: overrides.idleCompaction }
      : {}),
    providerInstances: {
      [FABLE_ID]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        externalCompaction: {
          enabled: overrides?.enabled ?? true,
          triggerContextTokens: overrides?.triggerContextTokens ?? 85_000,
          rawToolOutputRecentTurns: overrides?.rawToolOutputRecentTurns ?? 2,
          modelSelection:
            overrides?.modelSelection !== undefined ? overrides.modelSelection : NEON_SELECTION,
          summaryMaxTokens: overrides?.summaryMaxTokens ?? 36_000,
          ...(overrides?.midTurnBreakContextTokens !== undefined
            ? { midTurnBreakContextTokens: overrides.midTurnBreakContextTokens }
            : {}),
          ...(overrides?.midTurnMaxToolCalls !== undefined
            ? { midTurnMaxToolCalls: overrides.midTurnMaxToolCalls }
            : {}),
          ...(overrides?.midTurnMaxAutoContinuations !== undefined
            ? { midTurnMaxAutoContinuations: overrides.midTurnMaxAutoContinuations }
            : {}),
        },
      },
    },
    coordinatorRoleTemplates: {
      [COORDINATOR_TEMPLATE_ID]: {
        name: "Fable Coordinator",
        description: "Trigger earlier in coordinator mode",
        mode: "code",
        tierModels: { L0: null, L1: null, L2: null },
        preferDelegation: true,
        delegationStrategy: "tiered",
        instructions: "",
        externalCompactionTriggerTokens:
          overrides?.templateTriggerOverride !== undefined
            ? overrides.templateTriggerOverride
            : 65_000,
      },
    },
  };
}

function makeUserItem(input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly ordinal: number;
  readonly text: string;
}): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(`item:user-${input.runId}-${input.ordinal}`),
    threadId: input.threadId,
    runId: input.runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: "completed",
    title: null,
    startedAt: at(),
    completedAt: at(),
    updatedAt: at(),
    type: "user_message",
    messageId: MessageId.make(`msg:${input.runId}-${input.ordinal}`),
    text: input.text,
    attachments: [],
    createdBy: "user",
    creationSource: "web",
    inputIntent: "turn_start",
  };
}

function makeCommandItem(input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly ordinal: number;
  readonly command: string;
  readonly output: string;
}): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(`item:cmd-${input.runId}-${input.ordinal}`),
    threadId: input.threadId,
    runId: input.runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: "completed",
    title: null,
    startedAt: at(),
    completedAt: at(),
    updatedAt: at(),
    type: "command_execution",
    input: input.command,
    output: input.output,
    exitCode: 0,
  };
}

describe("ExternalCompaction decision policy and relay routing", () => {
  it("evaluates turn-boundary threshold for ordinary chat, coordinator override, skips, and misconfiguration", () => {
    const settings = makeFableSettings();
    const threadId = ThreadId.make("thread:decision");
    const run = {
      id: RunId.make("run:4"),
      ordinal: 4,
      freshContext: undefined,
      providerInstanceId: FABLE_ID,
      modelSelection: FABLE_SELECTION,
    };
    const providerThread = {
      id: ProviderThreadId.make("pt:1"),
      providerInstanceId: FABLE_ID,
      nativeThreadRef: {
        driver: ProviderDriverKind.make("claudeAgent"),
        nativeId: "native-1",
        strength: "strong" as const,
      },
      contextUsage: { usedTokens: 70_000, updatedAt: DateTime.formatIso(at()) },
    };

    // Ordinary chat at 70k is below provider's 85k threshold.
    expect(
      evaluateTurnBoundaryExternalCompaction({
        settings,
        thread: { id: threadId, coordinatorMode: null },
        run,
        providerThread,
        usedTokens: 70_000,
        isSlashCommand: false,
        isNativeFork: false,
        hasPendingNativeBackgroundWork: false,
      }).action,
    ).toBe("skip");

    // Ordinary chat at 85k triggers compaction.
    const ordinaryCompact = evaluateTurnBoundaryExternalCompaction({
      settings,
      thread: { id: threadId, coordinatorMode: null },
      run,
      providerThread,
      usedTokens: 85_000,
      isSlashCommand: false,
      isNativeFork: false,
      hasPendingNativeBackgroundWork: false,
    });
    expect(ordinaryCompact.action).toBe("compact");
    expect(ordinaryCompact.policy.triggerSource).toBe("provider_instance");

    // Coordinator mode with 65k override triggers at 66k!
    const coordinatorCompact = evaluateTurnBoundaryExternalCompaction({
      settings,
      thread: {
        id: threadId,
        coordinatorMode: {
          enabled: true,
          templateId: COORDINATOR_TEMPLATE_ID,
        },
      },
      run,
      providerThread,
      usedTokens: 66_000,
      isSlashCommand: false,
      isNativeFork: false,
      hasPendingNativeBackgroundWork: false,
    });
    expect(coordinatorCompact.action).toBe("compact");
    expect(coordinatorCompact.policy.triggerSource).toBe("coordinator_template");
    expect(coordinatorCompact.policy.triggerContextTokens).toBe(65_000);

    // Skips slash commands, freshContext, and pending native background work.
    expect(
      evaluateTurnBoundaryExternalCompaction({
        settings,
        thread: { id: threadId, coordinatorMode: null },
        run,
        providerThread,
        usedTokens: 95_000,
        isSlashCommand: true,
        isNativeFork: false,
        hasPendingNativeBackgroundWork: false,
      }),
    ).toMatchObject({ action: "skip", reason: "slash_command" });

    expect(
      evaluateTurnBoundaryExternalCompaction({
        settings,
        thread: { id: threadId, coordinatorMode: null },
        run: { ...run, freshContext: true },
        providerThread,
        usedTokens: 95_000,
        isSlashCommand: false,
        isNativeFork: false,
        hasPendingNativeBackgroundWork: false,
      }),
    ).toMatchObject({ action: "skip", reason: "fresh_context" });

    expect(
      evaluateTurnBoundaryExternalCompaction({
        settings,
        thread: { id: threadId, coordinatorMode: null },
        run,
        providerThread,
        usedTokens: 95_000,
        isSlashCommand: false,
        isNativeFork: false,
        hasPendingNativeBackgroundWork: true,
      }),
    ).toMatchObject({ action: "skip", reason: "pending_background_work" });

    // Enabled without a summarizer model reports observable misconfiguration instead of crashing.
    expect(
      evaluateTurnBoundaryExternalCompaction({
        settings: makeFableSettings({ modelSelection: null }),
        thread: { id: threadId, coordinatorMode: null },
        run,
        providerThread,
        usedTokens: 90_000,
        isSlashCommand: false,
        isNativeFork: false,
        hasPendingNativeBackgroundWork: false,
      }),
    ).toMatchObject({ action: "misconfigured", reason: "missing_model_selection" });
  });

  it("identifies model_relay return-to-main runs and routes provider handoffs through external summary", () => {
    expect(
      isModelRelayReturnToMainRun({
        coordinatorStepKind: "verify",
        coordinatorRoute: "model_relay",
      }),
    ).toBe(true);
    expect(
      isModelRelayReturnToMainRun({
        coordinatorStepKind: "verify",
        coordinatorRoute: "split_and_relay",
      }),
    ).toBe(true);
    expect(
      isModelRelayReturnToMainRun({
        coordinatorStepKind: "relay",
        coordinatorRoute: "model_relay",
      }),
    ).toBe(false);

    const enabledPolicy = {
      enabled: true,
      triggerContextTokens: 85_000,
      triggerSource: "provider_instance" as const,
      providerTriggerContextTokens: 85_000,
      templateTriggerOverrideTokens: null,
      rawToolOutputRecentTurns: 3,
      modelSelection: NEON_SELECTION,
      summaryMaxTokens: 36_000,
      midTurnBreakContextTokens: 95_000,
      midTurnMaxToolCalls: 30,
      midTurnMaxAutoContinuations: 2,
    };

    expect(
      shouldUseExternalSummaryForProviderHandoff({
        policy: enabledPolicy,
        isModelRelayReturn: true,
        rawHistoryBytes: 2_000,
        portableBudgetBytes: 64_000,
      }),
    ).toEqual({ useExternalSummary: true, summaryReason: "model_relay_return" });

    expect(
      shouldUseExternalSummaryForProviderHandoff({
        policy: enabledPolicy,
        isModelRelayReturn: false,
        rawHistoryBytes: 90_000,
        portableBudgetBytes: 64_000,
      }),
    ).toEqual({ useExternalSummary: true, summaryReason: "provider_handoff" });

    expect(
      shouldUseExternalSummaryForProviderHandoff({
        policy: enabledPolicy,
        isModelRelayReturn: false,
        rawHistoryBytes: 10_000,
        portableBudgetBytes: 64_000,
      }),
    ).toEqual({ useExternalSummary: false, reason: "fits_portable_budget" });
  });
});

describe("IdleCompactionService interaction with external compaction", () => {
  it.effect(
    "skips Claude before-cache-expires self-/compact when externalCompaction is enabled",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const threadId = ThreadId.make("thread:fable-idle");
        const runId = RunId.make("run:fable-1");
        const providerThreadId = ProviderThreadId.make("pt:fable-1");
        const messageId = MessageId.make("msg:fable-1");
        const nodeId = NodeId.make("node:fable-1");
        const data: OrchestrationV2ThreadProjection = {
          thread: {
            id: threadId,
            projectId: ProjectId.make("project:1"),
            title: "Fable long chat",
            createdBy: "user",
            creationSource: "web",
            providerInstanceId: FABLE_ID,
            modelSelection: FABLE_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: providerThreadId,
            lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
            forkedFrom: null,
            createdAt: at(-60_000),
            updatedAt: at(),
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: at(),
            deletedAt: null,
          },
          runs: [
            {
              id: runId,
              threadId,
              ordinal: 1,
              providerInstanceId: FABLE_ID,
              modelSelection: FABLE_SELECTION,
              providerThreadId,
              userMessageId: messageId,
              rootNodeId: nodeId,
              activeAttemptId: null,
              status: "completed",
              requestedAt: at(-60_000),
              startedAt: at(-60_000),
              completedAt: at(),
              checkpointId: null,
              contextHandoffId: null,
            },
          ],
          messages: [
            {
              id: messageId,
              threadId,
              runId,
              nodeId,
              role: "user",
              text: "Keep working",
              attachments: [],
              streaming: false,
              createdBy: "user",
              creationSource: "web",
              createdAt: at(-60_000),
              updatedAt: at(-60_000),
            },
          ],
          providerThreads: [
            {
              id: providerThreadId,
              driver: ProviderDriverKind.make("claudeAgent"),
              providerInstanceId: FABLE_ID,
              providerSessionId: null,
              appThreadId: threadId,
              ownerNodeId: nodeId,
              nativeThreadRef: null,
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              pendingBackgroundTasks: [],
              createdAt: at(-60_000),
              updatedAt: at(),
            },
          ],
          providerTurns: [
            {
              id: ProviderTurnId.make("turn:fable-1"),
              providerThreadId,
              nodeId,
              runAttemptId: null,
              nativeTurnRef: null,
              ordinal: 1,
              status: "completed",
              startedAt: at(-60_000),
              completedAt: at(),
              tokenUsage: {
                usedTokens: 250_000,
                promptCacheExpiresAt: DateTime.formatIso(at(2 * 60_000)),
                updatedAt: DateTime.formatIso(at()),
              },
            },
          ],
          runtimeRequests: [],
          turnItems: [],
          contextTransfers: [],
          attempts: [],
          nodes: [],
          subagents: [],
          providerSessions: [],
          plans: [],
          checkpointScopes: [],
          checkpoints: [],
          contextHandoffs: [],
          visibleTurnItems: [],
          updatedAt: at(),
        };

        let dispatches = 0;
        const done = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "IdleCompactionService.compactWhenDue") {
                Deferred.doneUnsafe(done, Effect.void);
              }
            };
            return span;
          },
        });

        const deps = Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.make({
              id: EventId.make("evt:fable-done"),
              type: "run.updated",
              threadId,
              runId,
              occurredAt: at(),
              payload: data.runs[0]!,
            }),
            dispatch: () =>
              Effect.sync(() => {
                dispatches += 1;
                return { sequence: 1, storedEvents: [] };
              }),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThread: () => Effect.succeed(data.thread),
            getThreadRecords: () => Effect.succeed(data),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed(
              makeFableSettings({ enabled: true, idleCompaction: "beforeCacheExpires" }),
            ),
          }),
        );

        yield* Effect.gen(function* () {
          const service = yield* IdleCompactionService.make;
          yield* service.start();
          yield* Deferred.await(done);
        }).pipe(Effect.provide(deps), Effect.withTracer(tracer));

        expect(dispatches).toBe(0);
      }),
  );
});

describe("ContextHandoffService external compaction and model_relay return", () => {
  it.effect(
    "uses external 4-section structured summary with early constraint items on model_relay return",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread:relay-return");
        const receivedInputs: ContinuationSummaryGenerationInput[] = [];
        const verboseOutput = Array.from(
          { length: 30 },
          (_, i) => `tool-line-${i + 1}: ${"verbose-output-text ".repeat(3)}`,
        ).join("\n");

        const earlyConstraint = makeUserItem({
          threadId,
          runId: RunId.make("run:1"),
          ordinal: 1,
          text: "EARLY HARD CONSTRAINT: Keep public API 100% backward compatible.",
        });
        const relayTurnItems = [
          makeUserItem({
            threadId,
            runId: RunId.make("run:2"),
            ordinal: 2,
            text: "Implement stage 1 on worker model",
          }),
          makeCommandItem({
            threadId,
            runId: RunId.make("run:2"),
            ordinal: 3,
            command: "pnpm test",
            output: verboseOutput,
          }),
          makeUserItem({
            threadId,
            runId: RunId.make("run:3"),
            ordinal: 4,
            text: "Apply fix on worker model",
          }),
          makeCommandItem({
            threadId,
            runId: RunId.make("run:3"),
            ordinal: 5,
            command: "pnpm typecheck",
            output: verboseOutput,
          }),
          makeUserItem({
            threadId,
            runId: RunId.make("run:4"),
            ordinal: 6,
            text: "Final worker check before returning to main",
          }),
          makeCommandItem({
            threadId,
            runId: RunId.make("run:4"),
            ordinal: 7,
            command: "git status",
            output: verboseOutput,
          }),
        ];

        const testLayer = ContextHandoffService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              ServerSettings.layerTest(makeFableSettings({ rawToolOutputRecentTurns: 1 })),
              Layer.mock(TextGeneration.TextGeneration)({
                generateContinuationSummary: (input) =>
                  Effect.sync(() => {
                    receivedInputs.push(input);
                    return {
                      goalAndHardConstraints:
                        "Keep public API 100% backward compatible while completing Task 4.",
                      completedChangesAndFiles: "Worker updated server services.",
                      openIssuesAndVerification: "Main model verification pending.",
                      nextConcreteSteps: "Review worker diff and run tests.",
                    };
                  }),
              }),
            ),
          ),
        );

        const handoff = yield* Effect.gen(function* () {
          const service = yield* ContextHandoffService.ContextHandoffServiceV2;
          return yield* service.prepareProviderHandoff({
            threadId,
            threadTitle: "Relay return test",
            cwd: "/repo",
            isModelRelayReturn: true,
            earlyConstraintItems: [earlyConstraint],
            targetRunId: RunId.make("run:5"),
            transferId: ContextTransferId.make("transfer:relay-1"),
            fromProviderThreadIds: [ProviderThreadId.make("pt:worker")],
            toProviderThreadId: ProviderThreadId.make("pt:main"),
            fromProviderInstanceId: NEON_ID,
            toProviderInstanceId: FABLE_ID,
            coveredRunOrdinals: { from: 2, to: 4 },
            strategy: "delta_since_target_last_seen",
            items: relayTurnItems,
            createdAt: at(),
          });
        }).pipe(Effect.provide(testLayer));

        expect(receivedInputs).toHaveLength(1);
        expect(receivedInputs[0]!.reason).toBe("model_relay_return");
        expect(receivedInputs[0]!.modelSelection).toEqual(NEON_SELECTION);
        // Early hard constraint from run 1 was preserved in summarizer input!
        expect(receivedInputs[0]!.conversationTranscript).toContain(
          "EARLY HARD CONSTRAINT: Keep public API 100% backward compatible.",
        );
        // Older worker tool outputs (runs 2 & 3) were folded while latest turn (run 4) stayed raw!
        expect(receivedInputs[0]!.conversationTranscript).toContain("[Folded command output");
        expect(isExternalContinuationSummaryHandoff(handoff)).toBe(true);
        expect(handoff.history?.messages[0]?.kind).toBe(EXTERNAL_COMPACTION_SUMMARY_MESSAGE_KIND);
        expect(handoff.summaryText).toContain("## 1. Goal & Hard Constraints");
        expect(handoff.summaryText).toContain("## 4. Next Concrete Steps");
        expect(handoff.createdByProviderInstanceId).toBe(NEON_ID);
      }),
  );

  it.effect(
    "degrades gracefully to folded portable handoff when external summarizer fails on provider handoff",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread:relay-fallback");
        const verboseOutput = Array.from(
          { length: 30 },
          (_, i) => `log-${i + 1}: ${"payload ".repeat(6)}`,
        ).join("\n");

        const testLayer = ContextHandoffService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              ServerSettings.layerTest(makeFableSettings({ rawToolOutputRecentTurns: 1 })),
              Layer.mock(TextGeneration.TextGeneration)({
                generateContinuationSummary: () =>
                  Effect.fail(
                    new TextGenerationError({
                      operation: "generateContinuationSummary",
                      detail: "External summarizer timed out",
                    }),
                  ),
              }),
            ),
          ),
        );

        const handoff = yield* Effect.gen(function* () {
          const service = yield* ContextHandoffService.ContextHandoffServiceV2;
          return yield* service.prepareProviderHandoff({
            threadId,
            threadTitle: "Relay fallback test",
            cwd: "/repo",
            isModelRelayReturn: true,
            targetRunId: RunId.make("run:4"),
            transferId: ContextTransferId.make("transfer:relay-fallback"),
            fromProviderThreadIds: [ProviderThreadId.make("pt:worker")],
            toProviderThreadId: ProviderThreadId.make("pt:main"),
            fromProviderInstanceId: NEON_ID,
            toProviderInstanceId: FABLE_ID,
            coveredRunOrdinals: { from: 1, to: 3 },
            strategy: "delta_since_target_last_seen",
            items: [
              makeUserItem({
                threadId,
                runId: RunId.make("run:1"),
                ordinal: 1,
                text: "First step",
              }),
              makeCommandItem({
                threadId,
                runId: RunId.make("run:1"),
                ordinal: 2,
                command: "pnpm test",
                output: verboseOutput,
              }),
              makeUserItem({
                threadId,
                runId: RunId.make("run:2"),
                ordinal: 3,
                text: "Latest step",
              }),
            ],
            createdAt: at(),
          });
        }).pipe(Effect.provide(testLayer));

        // Did not throw or corrupt handoff; fell back to folded portable history with explicit note!
        expect(isExternalContinuationSummaryHandoff(handoff)).toBe(false);
        expect(handoff.history?.coverage).toContain("fell back to folded portable history handoff");
        expect(handoff.summaryText).toContain("[Folded command output");
        expect(handoff.summaryText).toContain("Latest step");
      }),
  );
});

describe("ProviderTurnStartService turn-boundary external compaction", () => {
  function runTurnStartScenario(options: {
    readonly usedTokens?: number | undefined;
    readonly coordinatorActive?: boolean;
    readonly modelSelection?: typeof NEON_SELECTION | null;
    readonly summarizerFails?: boolean;
    readonly withPendingDeltaHandoff?: boolean;
    readonly withPriorFullSummaryHandoff?: boolean;
    readonly alreadyCompactedForRun?: boolean;
    readonly modelContextWindow?: number | undefined;
    readonly largeSummaryChars?: number | undefined;
    readonly cancelBeforeCompactionCommit?: boolean;
    readonly extraHistoryItems?: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly midTurnCompactionContinuation?: OrchestrationV2MidTurnCompactionContinuation;
  }) {
    const threadId = ThreadId.make("thread:turn-start-ext-compact");
    const projectId = ProjectId.make("project:turn-start-ext-compact");
    const run1Id = RunId.make("run:1");
    const run2Id = RunId.make("run:2");
    const run3Id = RunId.make("run:3");
    const rootNodeId = NodeId.make("node:run3");
    const attemptId = RunAttemptId.make("attempt:run3");
    const providerThreadId = ProviderThreadId.make("pt:fable");
    const providerSessionId = ProviderSessionId.make("ps:fable");
    const checkpointScopeId = CheckpointScopeId.make("scope:1");
    const msg3Id = MessageId.make("msg:run3");
    const deltaHandoffId = ContextHandoffId.make("handoff:delta-run3");

    const oldNativeRef = {
      driver: ProviderDriverKind.make("claudeAgent"),
      nativeId: "native-old-session",
      strength: "strong" as const,
    };
    const freshNativeRef = {
      driver: ProviderDriverKind.make("claudeAgent"),
      nativeId: "native-fresh-session",
      strength: "strong" as const,
    };

    const providerThread: OrchestrationV2ThreadProjection["providerThreads"][number] = {
      id: providerThreadId,
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: FABLE_ID,
      providerSessionId,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: oldNativeRef,
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 3,
      handoffIds: options.withPendingDeltaHandoff ? [deltaHandoffId] : [],
      forkedFrom: null,
      ...(options.usedTokens === undefined
        ? {}
        : {
            contextUsage: {
              usedTokens: options.usedTokens,
              maxTokens: options.modelContextWindow ?? 200_000,
            },
          }),
      createdAt: at(-120_000),
      updatedAt: at(),
    };

    const completedRun = (id: RunId, ordinal: number): OrchestrationV2Run => ({
      id,
      threadId,
      ordinal,
      providerInstanceId: FABLE_ID,
      modelSelection: FABLE_SELECTION,
      providerThreadId,
      userMessageId: MessageId.make(`msg:${id}`),
      rootNodeId: NodeId.make(`node:${id}`),
      activeAttemptId: RunAttemptId.make(`attempt:${id}`),
      status: "completed",
      requestedAt: at(-60_000),
      startedAt: at(-60_000),
      completedAt: at(-30_000),
      checkpointId: null,
      contextHandoffId: null,
    });

    const startingRun: OrchestrationV2Run = {
      id: run3Id,
      threadId,
      ordinal: 3,
      providerInstanceId: FABLE_ID,
      modelSelection: FABLE_SELECTION,
      providerThreadId,
      userMessageId: msg3Id,
      rootNodeId,
      activeAttemptId: attemptId,
      status: "starting",
      requestedAt: at(),
      startedAt: null,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: options.withPendingDeltaHandoff ? deltaHandoffId : null,
      ...(options.midTurnCompactionContinuation === undefined
        ? {}
        : { midTurnCompactionContinuation: options.midTurnCompactionContinuation }),
    };

    const verboseOutput = Array.from(
      { length: 25 },
      (_, idx) => `old-line-${idx + 1}: ${"verbose-data ".repeat(4)}`,
    ).join("\n");
    const historyItems: OrchestrationV2TurnItem[] = [
      makeUserItem({
        threadId,
        runId: run1Id,
        ordinal: 1,
        text: "Original goal & hard constraints",
      }),
      makeCommandItem({
        threadId,
        runId: run1Id,
        ordinal: 2,
        command: "pnpm test",
        output: verboseOutput,
      }),
      makeUserItem({ threadId, runId: run2Id, ordinal: 3, text: "Second turn task" }),
      ...(options.extraHistoryItems ?? []),
    ];
    const priorFullSummaryHandoffId = ContextHandoffId.make("handoff:prior-full-run1");
    const committedRun3SummaryHandoffId = ContextHandoffId.make("handoff:committed-run3");

    let projection: OrchestrationV2ThreadProjection = {
      thread: {
        id: threadId,
        projectId,
        title: "Fable turn boundary test",
        createdBy: "user",
        creationSource: "web",
        providerInstanceId: FABLE_ID,
        modelSelection: FABLE_SELECTION,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: providerThreadId,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        ...(options.coordinatorActive
          ? {
              coordinatorMode: {
                enabled: true,
                templateId: COORDINATOR_TEMPLATE_ID,
              },
            }
          : {}),
        createdAt: at(-120_000),
        updatedAt: at(),
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: at(),
        deletedAt: null,
      },
      runs: [completedRun(run1Id, 1), completedRun(run2Id, 2), startingRun],
      nodes: [
        {
          id: rootNodeId,
          threadId,
          runId: run3Id,
          parentNodeId: null,
          rootNodeId,
          kind: "root_turn",
          status: "pending",
          countsForRun: true,
          providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId,
          startedAt: at(),
          completedAt: null,
        },
      ],
      attempts: [
        {
          id: RunAttemptId.make(`attempt:${run2Id}`),
          runId: run2Id,
          attemptOrdinal: 1,
          rootNodeId: NodeId.make(`node:${run2Id}`),
          providerInstanceId: FABLE_ID,
          providerThreadId,
          providerTurnId: ProviderTurnId.make("turn:run2"),
          nativeThreadId: oldNativeRef.nativeId,
          reason: "initial",
          status: "completed",
          startedAt: at(-40_000),
          completedAt: at(-30_000),
        },
        {
          id: attemptId,
          runId: run3Id,
          attemptOrdinal: 1,
          rootNodeId,
          providerInstanceId: FABLE_ID,
          providerThreadId,
          providerTurnId: null,
          reason: "initial",
          status: "pending",
          startedAt: at(),
          completedAt: null,
        },
      ],
      providerThreads: [providerThread],
      providerSessions: [],
      providerTurns: [
        {
          id: ProviderTurnId.make("turn:run2"),
          providerThreadId,
          nodeId: NodeId.make(`node:${run2Id}`),
          runAttemptId: RunAttemptId.make(`attempt:${run2Id}`),
          nativeTurnRef: null,
          ordinal: 2,
          status: "completed",
          startedAt: at(-40_000),
          completedAt: at(-30_000),
          ...(options.usedTokens === undefined
            ? {}
            : {
                tokenUsage: {
                  usedTokens: options.usedTokens,
                  maxTokens: options.modelContextWindow ?? 200_000,
                  updatedAt: DateTime.formatIso(at(-30_000)),
                },
              }),
        },
      ],
      messages: [
        {
          id: msg3Id,
          threadId,
          runId: run3Id,
          nodeId: rootNodeId,
          role: "user",
          text: "Continue with step 3",
          attachments: [],
          streaming: false,
          createdBy: "user",
          creationSource: "web",
          createdAt: at(),
          updatedAt: at(),
        },
      ],
      checkpointScopes: [
        {
          id: checkpointScopeId,
          threadId,
          runId: run3Id,
          nodeId: rootNodeId,
          parentScopeId: null,
          providerThreadId,
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          label: "Workspace",
          cwd: "/repo",
          createdAt: at(-120_000),
        },
      ],
      checkpoints: [],
      subagents: [],
      plans: [],
      runtimeRequests: [],
      contextTransfers: [],
      contextHandoffs: [
        ...(options.withPendingDeltaHandoff
          ? [
              {
                id: deltaHandoffId,
                transferId: null,
                threadId,
                targetRunId: run3Id,
                fromProviderThreadIds: [ProviderThreadId.make("pt:other")],
                toProviderThreadId: providerThreadId,
                coveredRunOrdinals: { from: 2, to: 2 },
                strategy: "delta_since_target_last_seen" as const,
                status: "ready" as const,
                summaryMessageId: null,
                summaryText: "Older delta",
                createdByProviderInstanceId: null,
                createdAt: at(-10_000),
                updatedAt: at(-10_000),
              },
            ]
          : []),
        ...(options.withPriorFullSummaryHandoff
          ? [
              {
                id: priorFullSummaryHandoffId,
                transferId: null,
                threadId,
                targetRunId: run2Id,
                fromProviderThreadIds: [providerThreadId],
                toProviderThreadId: providerThreadId,
                coveredRunOrdinals: { from: 1, to: 1 },
                strategy: "full_thread_summary" as const,
                status: "ready" as const,
                summaryMessageId: null,
                summaryText: "Prior full summary from earlier rotation",
                history: {
                  messages: [
                    {
                      role: "assistant" as const,
                      text: "Prior full summary from earlier rotation",
                      threadId,
                      runId: null,
                      itemId: TurnItemId.make("external-summary:prior-run1"),
                      providerThreadId,
                      status: "completed" as const,
                      kind: EXTERNAL_COMPACTION_SUMMARY_MESSAGE_KIND,
                    },
                  ],
                  coverage: "Prior coverage",
                  omittedItems: 1,
                  omittedItemIds: [],
                },
                createdByProviderInstanceId: NEON_ID,
                createdAt: at(-45_000),
                updatedAt: at(-45_000),
              },
            ]
          : []),
        ...(options.alreadyCompactedForRun
          ? [
              {
                id: committedRun3SummaryHandoffId,
                transferId: null,
                threadId,
                targetRunId: run3Id,
                fromProviderThreadIds: [providerThreadId],
                toProviderThreadId: providerThreadId,
                coveredRunOrdinals: { from: 1, to: 2 },
                strategy: "full_thread_summary" as const,
                status: "ready" as const,
                summaryMessageId: null,
                summaryText: "Already committed run3 summary",
                history: {
                  messages: [
                    {
                      role: "assistant" as const,
                      text: "Already committed run3 summary",
                      threadId,
                      runId: null,
                      itemId: TurnItemId.make("external-summary:committed-run3"),
                      providerThreadId,
                      status: "completed" as const,
                      kind: EXTERNAL_COMPACTION_SUMMARY_MESSAGE_KIND,
                    },
                  ],
                  coverage: "Run3 coverage",
                  omittedItems: 2,
                  omittedItemIds: [],
                },
                createdByProviderInstanceId: NEON_ID,
                createdAt: at(-5_000),
                updatedAt: at(-5_000),
              },
            ]
          : []),
      ],
      turnItems: historyItems,
      visibleTurnItems: [],
      updatedAt: at(),
    };

    const events: Array<OrchestrationV2DomainEvent> = [];
    const ensureThreadCalls: Array<{ forceNewNativeThread?: boolean | undefined }> = [];
    const resumeThreadCalls: Array<string> = [];
    const forgetLoadedCalls: Array<string> = [];
    const deliveredTurns: Array<{
      readonly providerThread: OrchestrationV2ThreadProjection["providerThreads"][number];
      readonly message: { readonly text: string };
    }> = [];

    const providerSession = {
      id: providerSessionId,
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: FABLE_ID,
      status: "ready" as const,
      cwd: "/repo",
      model: FABLE_SELECTION.model,
      capabilities: CodexProviderCapabilitiesV2,
      createdAt: at(-120_000),
      updatedAt: at(),
      lastError: null,
    };

    const session = {
      driver: ProviderDriverKind.make("claudeAgent"),
      providerSession,
      ...(options.modelContextWindow === undefined
        ? {}
        : { getModelContextWindow: () => options.modelContextWindow }),
      ensureThread: vi.fn((req: { forceNewNativeThread?: boolean }) => {
        ensureThreadCalls.push({ forceNewNativeThread: req.forceNewNativeThread });
        return Effect.succeed({
          ...providerThread,
          nativeThreadRef: freshNativeRef,
          contextUsage: undefined,
        });
      }),
      resumeThread: vi.fn(() => {
        resumeThreadCalls.push(providerThread.nativeThreadRef?.nativeId ?? "");
        return Effect.succeed(providerThread);
      }),
      startTurn: vi.fn(
        (turnInput: {
          readonly providerThread: OrchestrationV2ThreadProjection["providerThreads"][number];
          readonly message: { readonly text: string };
        }) =>
          Effect.sync(() => {
            deliveredTurns.push(turnInput);
          }),
      ),
    };

    const settings = makeFableSettings({
      rawToolOutputRecentTurns: 1,
      modelSelection:
        options.modelSelection !== undefined ? options.modelSelection : NEON_SELECTION,
    });

    let nextPosition = 100;
    const filler =
      options.largeSummaryChars !== undefined && options.largeSummaryChars > 0
        ? "x".repeat(options.largeSummaryChars)
        : "";
    const contextHandoffLayer = ContextHandoffService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          ServerSettings.layerTest(settings),
          Layer.mock(TextGeneration.TextGeneration)({
            generateContinuationSummary: () =>
              options.summarizerFails
                ? Effect.fail(
                    new TextGenerationError({
                      operation: "generateContinuationSummary",
                      detail: "Summarizer HTTP 503",
                    }),
                  )
                : Effect.succeed({
                    goalAndHardConstraints: `Original goal & hard constraints preserved. ${filler}`,
                    completedChangesAndFiles: `Completed run 1 and run 2 edits. ${filler}`,
                    openIssuesAndVerification: `Step 3 verification pending. ${filler}`,
                    nextConcreteSteps: `Execute step 3 cleanly on fresh session. ${filler}`,
                  }),
          }),
        ),
      ),
    );

    const layer = ProviderTurnStart.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          contextHandoffLayer,
          IdAllocator.layer,
          Path.layer,
          ServerSettings.layerTest(settings),
          layerNoTaskFolders,
          Layer.mock(ServerConfig.ServerConfig)({
            baseDir: "/tmp/t3-home",
            worktreesDir: "/tmp/t3-worktrees",
          } as ServerConfig.ServerConfig["Service"]),
          Layer.succeed(FileSystem.FileSystem, {
            exists: () => Effect.succeed(true),
            realPath: (target: string) => Effect.succeed(target),
          } as never),
          Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
            runForThread: () => Effect.succeed({ status: "no-script" }),
          }),
          Layer.mock(ThreadWorktreeRestore)({ takeRecreated: () => Effect.undefined }),
          Layer.mock(GitWorkflow.GitWorkflowService)({}),
          Layer.mock(ProjectService.ProjectService)({
            getById: () => Effect.succeedSome({ workspaceRoot: "/repo" } as never),
          }),
          Layer.mock(ProviderAuthService.ProviderAuthService)({
            tryHandlePromptCommand: () => Effect.succeed(false),
          }),
          Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({
            allocate: () => Effect.sync(() => (nextPosition += 1)),
          }),
          Layer.mock(RuntimePolicy.RuntimePolicyV2)({
            resolve: () =>
              Effect.succeed({
                cwd: "/repo",
                runtimeMode: "full-access",
              } as never),
          }),
          Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
            open: () => Effect.succeed(session as never),
            get: () => Effect.succeedNone,
            forgetLoadedProviderThread: (req) =>
              Effect.sync(() => {
                forgetLoadedCalls.push(req.providerThread.nativeThreadRef?.nativeId ?? "none");
              }),
          }),
          Layer.mock(RunExecutionService.RunExecutionServiceV2)({
            startRootRun: (req) => req.session.startTurn(req as never).pipe(Effect.orDie),
            forkBaseline: () => Effect.succeed(Effect.void),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            write: ({ events: incoming }) =>
              Effect.sync(() => {
                for (const event of incoming) {
                  expect(isDomainEvent(event)).toBe(true);
                  events.push(event);
                  projection = ProjectionStore.applyToProjection(projection, event);
                }
                return [];
              }),
            writeIfRunCurrent: ({ events: incoming, activeAttemptId, expectedStatus }) =>
              Effect.sync(() => {
                if (
                  options.cancelBeforeCompactionCommit &&
                  incoming.some((event) => event.type === "context-handoff.updated")
                ) {
                  return { committed: false, storedEvents: [] };
                }
                const current = projection.runs.find((candidate) => candidate.id === run3Id);
                const committed =
                  current !== undefined &&
                  current.activeAttemptId === activeAttemptId &&
                  current.status === expectedStatus;
                if (committed) {
                  for (const event of incoming) {
                    expect(isDomainEvent(event)).toBe(true);
                    events.push(event);
                    projection = ProjectionStore.applyToProjection(projection, event);
                  }
                }
                return { committed, storedEvents: [] };
              }),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getForkSourceRunIds: () => Effect.succeed([]),
            getThreadRecords: () => Effect.succeed(projection),
            getRun: (_threadId, id) =>
              Effect.succeed(projection.runs.find((candidate) => candidate.id === id)),
            getTurnStartContext: () =>
              Effect.succeed({
                ...projection,
                hasConversation: true,
              }),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
            getTurnStartHistory: () => Effect.succeed(historyItems),
          }),
        ),
      ),
    );

    return Effect.gen(function* () {
      const turnStart = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
      yield* turnStart.start({ threadId, runId: run3Id });
      return {
        events,
        ensureThreadCalls,
        resumeThreadCalls,
        forgetLoadedCalls,
        startedRootRuns: deliveredTurns,
        projection,
      };
    }).pipe(Effect.provide(layer));
  }

  it.effect(
    "compacts at turn boundary on crossing threshold, rotates to fresh native session, supersedes stale delta handoff, and delivers 4-section summary",
    () =>
      Effect.gen(function* () {
        const result = yield* runTurnStartScenario({
          usedTokens: 90_000,
          withPendingDeltaHandoff: true,
        });

        expect(result.ensureThreadCalls).toEqual([{ forceNewNativeThread: true }]);
        expect(result.resumeThreadCalls).toEqual([]);
        expect(result.startedRootRuns).toHaveLength(1);
        expect(result.startedRootRuns[0]!.providerThread.nativeThreadRef?.nativeId).toBe(
          "native-fresh-session",
        );
        // Inline context carries the 4-section structured summary onto the fresh native session!
        expect(result.startedRootRuns[0]!.message.text).toContain("## 1. Goal & Hard Constraints");
        expect(result.startedRootRuns[0]!.message.text).toContain(
          "Original goal & hard constraints preserved.",
        );
        expect(result.startedRootRuns[0]!.message.text).toContain("## 4. Next Concrete Steps");

        // Observable compaction turn item was committed with before/after token counts.
        const compactionItems = result.events
          .filter((event) => event.type === "turn-item.updated")
          .map((event) => event.payload)
          .filter((item) => item.type === "compaction");
        expect(compactionItems).toHaveLength(1);
        expect(compactionItems[0]!.beforeTokenCount).toBe(90_000);
        expect(compactionItems[0]!.afterTokenCount).toBeGreaterThan(0);

        // Redundant same-run delta handoff was superseded cleanly.
        const superseded = result.projection.contextHandoffs.find(
          (handoff) => handoff.id === "handoff:delta-run3",
        );
        expect(superseded?.status).toBe("superseded");
      }),
  );

  it.effect("triggers earlier at CoordinatorRoleTemplate override threshold (65k vs 85k)", () =>
    Effect.gen(function* () {
      const result = yield* runTurnStartScenario({
        usedTokens: 68_000,
        coordinatorActive: true,
      });

      expect(result.ensureThreadCalls).toEqual([{ forceNewNativeThread: true }]);
      expect(result.startedRootRuns[0]!.providerThread.nativeThreadRef?.nativeId).toBe(
        "native-fresh-session",
      );
      expect(result.startedRootRuns[0]!.message.text).toContain("## 1. Goal & Hard Constraints");
    }),
  );

  it.effect(
    "continues existing native session with observable warning notice when summarizer fails",
    () =>
      Effect.gen(function* () {
        const result = yield* runTurnStartScenario({
          usedTokens: 92_000,
          summarizerFails: true,
        });

        // Must NOT replace or corrupt the existing native session!
        expect(result.ensureThreadCalls).toEqual([]);
        expect(result.resumeThreadCalls).toEqual(["native-old-session"]);
        expect(result.startedRootRuns).toHaveLength(1);
        expect(result.startedRootRuns[0]!.providerThread.nativeThreadRef?.nativeId).toBe(
          "native-old-session",
        );

        const notices = result.events
          .filter((event) => event.type === "turn-item.updated")
          .map((event) => event.payload)
          .filter((item) => item.type === "system_notice");
        expect(notices).toHaveLength(1);
        expect(notices[0]!.title).toBe("External compaction skipped");
        expect(notices[0]!.level).toBe("warning");
        expect(notices[0]!.message).toContain("Summarizer HTTP 503");
      }),
  );

  it.effect(
    "continues existing native session with observable warning notice when enabled without a selected model",
    () =>
      Effect.gen(function* () {
        const result = yield* runTurnStartScenario({
          usedTokens: 92_000,
          modelSelection: null,
        });

        expect(result.ensureThreadCalls).toEqual([]);
        expect(result.resumeThreadCalls).toEqual(["native-old-session"]);

        const notices = result.events
          .filter((event) => event.type === "turn-item.updated")
          .map((event) => event.payload)
          .filter((item) => item.type === "system_notice");
        expect(notices).toHaveLength(1);
        expect(notices[0]!.title).toBe("External compaction skipped");
        expect(notices[0]!.message).toContain("no external compaction model is selected");
      }),
  );

  it.effect(
    "fits an oversized 4-section summary into a tight receiving model window and delivers the summary intact",
    () =>
      Effect.gen(function* () {
        const result = yield* runTurnStartScenario({
          usedTokens: 92_000,
          modelContextWindow: 16_000,
          largeSummaryChars: 24_000,
        });

        expect(result.ensureThreadCalls).toEqual([{ forceNewNativeThread: true }]);
        expect(result.startedRootRuns).toHaveLength(1);
        const promptText = result.startedRootRuns[0]!.message.text;
        expect(promptText).toContain("## 1. Goal & Hard Constraints");
        expect(promptText).toContain("## 4. Next Concrete Steps");
        expect(promptText).toContain("Original goal & hard constraints preserved.");
      }),
  );

  it.effect(
    "refuses delivery when an external continuation summary message is dropped by a tiny budget",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread:delivery-budget-reject");
        const providerThreadId = ProviderThreadId.make("pt:delivery-budget-reject");
        const summaryItemId = TurnItemId.make("external-summary:too-large");
        const failure = yield* Effect.flip(
          deliverContextHandoffs({
            handoffs: [
              {
                id: ContextHandoffId.make("handoff:too-large"),
                transferId: null,
                threadId,
                targetRunId: RunId.make("run:9"),
                fromProviderThreadIds: [providerThreadId],
                toProviderThreadId: providerThreadId,
                coveredRunOrdinals: { from: 1, to: 8 },
                strategy: "full_thread_summary",
                status: "ready",
                summaryMessageId: null,
                summaryText: "A".repeat(8_000),
                history: {
                  messages: [
                    {
                      role: "assistant",
                      text: "A".repeat(8_000),
                      threadId,
                      runId: null,
                      itemId: summaryItemId,
                      providerThreadId,
                      status: "completed",
                      kind: EXTERNAL_COMPACTION_SUMMARY_MESSAGE_KIND,
                    },
                  ],
                  coverage: "Coverage header",
                  omittedItems: 4,
                  omittedItemIds: [],
                },
                createdByProviderInstanceId: NEON_ID,
                createdAt: at(-1_000),
                updatedAt: at(-1_000),
              },
            ],
            providerThread: {
              id: providerThreadId,
              driver: ProviderDriverKind.make("claudeAgent"),
              providerInstanceId: FABLE_ID,
              providerSessionId: ProviderSessionId.make("ps:delivery-budget"),
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver: ProviderDriverKind.make("claudeAgent"),
                nativeId: "native-tight",
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "active",
              firstRunOrdinal: 1,
              lastRunOrdinal: 9,
              handoffIds: [],
              forkedFrom: null,
              createdAt: at(-10_000),
              updatedAt: at(),
            },
            budget: 1_200,
            alreadyDeliveredItemIds: new Set(),
            persist: () => Effect.void,
          }),
        );
        expect(failure._tag).toBe("ContextHandoffBudgetError");
      }),
  );

  it.effect(
    "supersedes prior full summaries alongside deltas, commits replacement ref atomically, forgets runtime on cancelled write, and skips double rotation on replay",
    () =>
      Effect.gen(function* () {
        // 1. Both delta and prior full_thread_summary are superseded, and provider-thread.updated commits in the same compaction batch.
        const rotated = yield* runTurnStartScenario({
          usedTokens: 92_000,
          withPendingDeltaHandoff: true,
          withPriorFullSummaryHandoff: true,
        });
        expect(
          rotated.projection.contextHandoffs.find((h) => h.id === "handoff:delta-run3")?.status,
        ).toBe("superseded");
        expect(
          rotated.projection.contextHandoffs.find((h) => h.id === "handoff:prior-full-run1")
            ?.status,
        ).toBe("superseded");
        const firstHandoffEventIdx = rotated.events.findIndex(
          (event) => event.type === "context-handoff.updated",
        );
        const providerThreadBeforeHandoffIdx = rotated.events.findIndex(
          (event, index) =>
            index < firstHandoffEventIdx &&
            event.type === "provider-thread.updated" &&
            event.payload.nativeThreadRef?.nativeId === "native-fresh-session",
        );
        expect(providerThreadBeforeHandoffIdx).toBeGreaterThanOrEqual(0);

        // 2. If the run is cancelled before compaction commits, the replacement runtime is forgotten cleanly.
        const cancelled = yield* runTurnStartScenario({
          usedTokens: 92_000,
          cancelBeforeCompactionCommit: true,
        });
        expect(cancelled.ensureThreadCalls).toEqual([{ forceNewNativeThread: true }]);
        expect(cancelled.forgetLoadedCalls).toEqual(["native-fresh-session"]);
        expect(cancelled.startedRootRuns).toEqual([]);

        // 3. Replay when this run already has a committed external compaction summary does NOT rotate again.
        const replayed = yield* runTurnStartScenario({
          usedTokens: 92_000,
          alreadyCompactedForRun: true,
        });
        expect(replayed.ensureThreadCalls).toEqual([]);
        expect(replayed.resumeThreadCalls).toEqual(["native-old-session"]);
      }),
  );

  it.effect(
    "triggers turn-boundary compaction using native history estimation when provider telemetry is absent",
    () =>
      Effect.gen(function* () {
        const bigBody = "important-evidence ".repeat(18_000);
        const result = yield* runTurnStartScenario({
          usedTokens: undefined,
          extraHistoryItems: [
            {
              id: TurnItemId.make("item:run2-large-tool"),
              threadId: ThreadId.make("thread:turn-start-ext-compact"),
              runId: RunId.make("run:2"),
              nodeId: NodeId.make("node:run:2"),
              providerThreadId: ProviderThreadId.make("pt:fable"),
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 4,
              status: "completed",
              title: "Large dynamic tool output",
              startedAt: at(-35_000),
              completedAt: at(-34_000),
              updatedAt: at(-34_000),
              type: "dynamic_tool",
              toolName: "read_file",
              input: { path: "big.log" },
              output: bigBody,
            },
          ],
        });

        expect(result.ensureThreadCalls).toEqual([{ forceNewNativeThread: true }]);
        expect(result.startedRootRuns).toHaveLength(1);
        expect(result.startedRootRuns[0]!.providerThread.nativeThreadRef?.nativeId).toBe(
          "native-fresh-session",
        );
      }),
  );

  it.effect(
    "reads recent dynamic_tool, file_search, web_search, and subagent items from real SQLite ProjectionStore when includeToolItems is set",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("thread:sqlite-tool-projection");
        const projectId = ProjectId.make("project:sqlite-tool-projection");
        const run1Id = RunId.make("run:sqlite-1");
        const node1Id = NodeId.make("node:sqlite-1");
        const ptId = ProviderThreadId.make("pt:sqlite-1");

        const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
          {
            id: EventId.make("evt:1"),
            type: "thread.created",
            threadId,
            occurredAt: at(-20_000),
            payload: {
              id: threadId,
              projectId,
              title: "SQLite tool projection test",
              createdBy: "user",
              creationSource: "web",
              providerInstanceId: FABLE_ID,
              modelSelection: FABLE_SELECTION,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: ptId,
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: threadId,
              },
              forkedFrom: null,
              createdAt: at(-20_000),
              updatedAt: at(-20_000),
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: at(-20_000),
              deletedAt: null,
            },
          },
          {
            id: EventId.make("evt:2"),
            type: "turn-item.updated",
            threadId,
            runId: run1Id,
            occurredAt: at(-10_000),
            payload: {
              id: TurnItemId.make("item:sqlite-tool"),
              threadId,
              runId: run1Id,
              nodeId: node1Id,
              providerThreadId: ptId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: "Verification evidence tool",
              startedAt: at(-10_000),
              completedAt: at(-9_000),
              updatedAt: at(-9_000),
              type: "dynamic_tool",
              toolName: "verify_suite",
              input: { target: "ExternalCompaction" },
              output: "PASS: 42/42 assertions verified",
            },
          },
          {
            id: EventId.make("evt:3"),
            type: "turn-item.updated",
            threadId,
            runId: run1Id,
            occurredAt: at(-8_000),
            payload: {
              id: TurnItemId.make("item:sqlite-search"),
              threadId,
              runId: run1Id,
              nodeId: node1Id,
              providerThreadId: ptId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "completed",
              title: "File search",
              startedAt: at(-8_000),
              completedAt: at(-7_500),
              updatedAt: at(-7_500),
              type: "file_search",
              pattern: "ExternalCompaction",
              results: [{ fileName: "ExternalCompaction.ts" }],
            },
          },
        ];

        for (const event of events) {
          yield* store.apply(event);
        }
        const defaultHistory = yield* store.getTurnStartHistory(threadId);
        expect(defaultHistory.map((item) => item.type)).toEqual([]);

        const compactionHistory = yield* store.getTurnStartHistory(threadId, undefined, {
          includeToolItems: true,
        });
        expect(compactionHistory.map((item) => item.type)).toEqual(["dynamic_tool", "file_search"]);
      }).pipe(
        Effect.provide(
          ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
        ),
      ),
  );

  it.effect(
    "defaults external compaction summarizer to lightweight thought_level while respecting explicit user overrides and emitting actionable timeout diagnostics",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread:compaction-thought-level");
        const receivedSelections: ContinuationSummaryGenerationInput["modelSelection"][] = [];
        const settingsWithNeonDriver: ServerSettingsContract = {
          ...makeFableSettings(),
          providerInstances: {
            ...makeFableSettings().providerInstances,
            [NEON_ID]: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
            },
          },
        };
        const baseItems = [
          makeUserItem({
            threadId,
            runId: RunId.make("run:1"),
            ordinal: 1,
            text: "Summarize our work so far.",
          }),
        ];
        const basePolicy = {
          enabled: true,
          triggerContextTokens: 85_000,
          rawToolOutputRecentTurns: 2,
          summaryMaxTokens: 36_000,
          midTurnBreakContextTokens: 95_000,
          midTurnMaxToolCalls: 30,
          midTurnMaxAutoContinuations: 2,
          triggerSource: "provider_instance" as const,
          providerTriggerContextTokens: 85_000,
          templateTriggerOverrideTokens: null,
        };

        const successLayer = ContextHandoffService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              ServerSettings.layerTest(settingsWithNeonDriver),
              Layer.mock(TextGeneration.TextGeneration)({
                generateContinuationSummary: (input) =>
                  Effect.sync(() => {
                    receivedSelections.push(input.modelSelection);
                    return {
                      goalAndHardConstraints: "Goal",
                      completedChangesAndFiles: "Files",
                      openIssuesAndVerification: "Open",
                      nextConcreteSteps: "Next",
                    };
                  }),
              }),
            ),
          ),
        );

        // 1. No explicit options -> injects thought_level: "low" for Antigravity summarizer.
        const defaultResult = yield* Effect.gen(function* () {
          const service = yield* ContextHandoffService.ContextHandoffServiceV2;
          return yield* service.prepareExternalCompactionHandoff({
            threadId,
            threadTitle: "Compaction defaults",
            targetRunId: RunId.make("run:2"),
            transferId: ContextTransferId.make("transfer:default-low"),
            fromProviderThreadIds: [ProviderThreadId.make("pt:1")],
            toProviderThreadId: ProviderThreadId.make("pt:2"),
            fromProviderInstanceId: FABLE_ID,
            toProviderInstanceId: FABLE_ID,
            coveredRunOrdinals: { from: 1, to: 1 },
            strategy: "full_thread_summary",
            reason: "external_compaction",
            items: baseItems,
            policy: { ...basePolicy, modelSelection: NEON_SELECTION },
            createdAt: at(),
          });
        }).pipe(Effect.provide(successLayer));

        expect(defaultResult.summarizerModel.options).toEqual([
          { id: "thought_level", value: "low" },
        ]);
        expect(receivedSelections[0]?.options).toEqual([{ id: "thought_level", value: "low" }]);

        // 2. Explicit user thought_level: "high" -> respected verbatim.
        const explicitHighSelection = {
          ...NEON_SELECTION,
          options: [{ id: "thought_level", value: "high" as const }],
        };
        const explicitResult = yield* Effect.gen(function* () {
          const service = yield* ContextHandoffService.ContextHandoffServiceV2;
          return yield* service.prepareExternalCompactionHandoff({
            threadId,
            threadTitle: "Compaction explicit high",
            targetRunId: RunId.make("run:3"),
            transferId: ContextTransferId.make("transfer:explicit-high"),
            fromProviderThreadIds: [ProviderThreadId.make("pt:2")],
            toProviderThreadId: ProviderThreadId.make("pt:3"),
            fromProviderInstanceId: FABLE_ID,
            toProviderInstanceId: FABLE_ID,
            coveredRunOrdinals: { from: 1, to: 1 },
            strategy: "full_thread_summary",
            reason: "external_compaction",
            items: baseItems,
            policy: { ...basePolicy, modelSelection: explicitHighSelection },
            createdAt: at(),
          });
        }).pipe(Effect.provide(successLayer));

        expect(explicitResult.summarizerModel.options).toEqual([
          { id: "thought_level", value: "high" },
        ]);
        expect(receivedSelections[1]?.options).toEqual([{ id: "thought_level", value: "high" }]);

        // 3. Timeout under explicit high thinking level surfaces actionable diagnostic hint.
        const enteredSummarizer = yield* Deferred.make<void>();
        const timeoutLayer = ContextHandoffService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              ServerSettings.layerTest(settingsWithNeonDriver),
              Layer.mock(TextGeneration.TextGeneration)({
                generateContinuationSummary: () =>
                  Deferred.succeed(enteredSummarizer, undefined).pipe(Effect.andThen(Effect.never)),
              }),
            ),
          ),
        );
        const timeoutFiber = yield* Effect.gen(function* () {
          const service = yield* ContextHandoffService.ContextHandoffServiceV2;
          return yield* service
            .prepareExternalCompactionHandoff({
              threadId,
              threadTitle: "Compaction timeout hint",
              targetRunId: RunId.make("run:4"),
              transferId: ContextTransferId.make("transfer:timeout-hint"),
              fromProviderThreadIds: [ProviderThreadId.make("pt:3")],
              toProviderThreadId: ProviderThreadId.make("pt:4"),
              fromProviderInstanceId: FABLE_ID,
              toProviderInstanceId: FABLE_ID,
              coveredRunOrdinals: { from: 1, to: 1 },
              strategy: "full_thread_summary",
              reason: "external_compaction",
              items: baseItems,
              policy: { ...basePolicy, modelSelection: explicitHighSelection },
              timeoutMs: 60_000,
              createdAt: at(),
            })
            .pipe(Effect.flip);
        }).pipe(Effect.provide(timeoutLayer), Effect.forkChild);

        yield* Deferred.await(enteredSummarizer);
        yield* TestClock.adjust("60 seconds");
        const timeoutErr = yield* Fiber.join(timeoutFiber);
        expect(timeoutErr._tag).toBe("ExternalCompactionSummarizationError");
        if (timeoutErr._tag === "ExternalCompactionSummarizationError") {
          expect(timeoutErr.reason).toBe("timeout");
          expect(timeoutErr.detail).toContain("60000ms");
          expect(timeoutErr.detail).toContain("thought_level=high");
          expect(timeoutErr.detail).toContain("gemini-4-hydrogen");
        }
      }),
  );

  it.effect(
    "forces turn-boundary compaction rotation on mid-turn compaction continuation even below triggerContextTokens",
    () =>
      Effect.gen(function* () {
        const result = yield* runTurnStartScenario({
          usedTokens: 42_000,
          midTurnCompactionContinuation: {
            sourceRunId: RunId.make("run:2"),
            continuationCount: 1,
            trigger: "tool_calls",
            usedTokens: 42_000,
            completedToolCalls: 30,
          },
        });

        expect(result.ensureThreadCalls).toEqual([{ forceNewNativeThread: true }]);
        expect(result.resumeThreadCalls).toEqual([]);
        expect(result.startedRootRuns).toHaveLength(1);
        expect(result.startedRootRuns[0]!.providerThread.nativeThreadRef?.nativeId).toBe(
          "native-fresh-session",
        );
        expect(result.startedRootRuns[0]!.message.text).toContain("## 1. Goal & Hard Constraints");
      }),
  );
});

describe("Mid-turn external compaction circuit breaker", () => {
  it("evaluates break triggers, skip guards, continuation caps, and forced turn-boundary compaction", () => {
    const settings = makeFableSettings({
      midTurnBreakContextTokens: 95_000,
      midTurnMaxToolCalls: 30,
      midTurnMaxAutoContinuations: 2,
    });
    const threadId = ThreadId.make("thread:midturn-decision");
    const run = {
      id: RunId.make("run:midturn-1"),
      ordinal: 2,
      freshContext: undefined,
      providerInstanceId: FABLE_ID,
      modelSelection: FABLE_SELECTION,
    };

    const baseInput = {
      settings,
      thread: { id: threadId, coordinatorMode: null },
      run,
      usedTokens: 50_000,
      completedToolCalls: 5,
      isSlashCommand: false,
      isNativeFork: false,
      hasPendingNativeBackgroundWork: false,
      hasPendingUserRequest: false,
      autoContinuationCount: 0,
    } as const;

    expect(evaluateMidTurnExternalCompactionBreak(baseInput)).toMatchObject({
      action: "skip",
      reason: "below_threshold",
    });

    const tokenBreak = evaluateMidTurnExternalCompactionBreak({
      ...baseInput,
      usedTokens: 95_000,
    });
    expect(tokenBreak).toMatchObject({
      action: "break",
      trigger: "context_tokens",
      usedTokens: 95_000,
    });
    if (tokenBreak.action === "break") {
      const prompt = buildMidTurnCompactionContinuationPrompt(tokenBreak);
      expect(prompt).toContain("mid-turn compaction guard");
      expect(prompt).toContain("95,000 tokens");
      expect(prompt).toContain("L2/L1");
    }

    expect(
      evaluateMidTurnExternalCompactionBreak({
        ...baseInput,
        completedToolCalls: 30,
      }),
    ).toMatchObject({
      action: "break",
      trigger: "tool_calls",
      completedToolCalls: 30,
    });

    // Respects max auto-continuations cap, pending user request, background work, slash, fork, disabled.
    expect(
      evaluateMidTurnExternalCompactionBreak({
        ...baseInput,
        usedTokens: 120_000,
        autoContinuationCount: 2,
      }),
    ).toMatchObject({ action: "skip", reason: "max_auto_continuations_reached" });

    expect(
      evaluateMidTurnExternalCompactionBreak({
        ...baseInput,
        usedTokens: 120_000,
        hasPendingUserRequest: true,
      }),
    ).toMatchObject({ action: "skip", reason: "pending_user_request" });

    expect(
      evaluateMidTurnExternalCompactionBreak({
        ...baseInput,
        usedTokens: 120_000,
        hasPendingNativeBackgroundWork: true,
      }),
    ).toMatchObject({ action: "skip", reason: "pending_background_work" });

    expect(
      evaluateMidTurnExternalCompactionBreak({
        ...baseInput,
        usedTokens: 120_000,
        isSlashCommand: true,
      }),
    ).toMatchObject({ action: "skip", reason: "slash_command" });

    expect(
      evaluateMidTurnExternalCompactionBreak({
        ...baseInput,
        usedTokens: 120_000,
        isNativeFork: true,
      }),
    ).toMatchObject({ action: "skip", reason: "native_fork" });

    expect(
      evaluateMidTurnExternalCompactionBreak({
        ...baseInput,
        settings: makeFableSettings({ enabled: false }),
        usedTokens: 120_000,
      }),
    ).toMatchObject({ action: "skip", reason: "disabled" });

    expect(
      evaluateMidTurnExternalCompactionBreak({
        ...baseInput,
        settings: makeFableSettings({ modelSelection: null }),
        usedTokens: 120_000,
      }),
    ).toMatchObject({ action: "skip", reason: "missing_model_selection" });

    expect(
      evaluateMidTurnExternalCompactionBreak({
        ...baseInput,
        settings: makeFableSettings({
          midTurnBreakContextTokens: null,
          midTurnMaxToolCalls: null,
        }),
        usedTokens: 120_000,
        completedToolCalls: 100,
      }),
    ).toMatchObject({ action: "skip", reason: "mid_turn_disabled" });

    // forceCompaction allows turn-boundary compaction even below triggerContextTokens.
    const forced = evaluateTurnBoundaryExternalCompaction({
      settings,
      thread: { id: threadId, coordinatorMode: null },
      run,
      providerThread: {
        id: ProviderThreadId.make("pt:forced"),
        providerInstanceId: FABLE_ID,
        nativeThreadRef: {
          driver: ProviderDriverKind.make("claudeAgent"),
          nativeId: "native-1",
          strength: "strong",
        },
        contextUsage: { usedTokens: 40_000 },
      },
      usedTokens: 40_000,
      isSlashCommand: false,
      isNativeFork: false,
      hasPendingNativeBackgroundWork: false,
      forceCompaction: true,
    });
    expect(forced.action).toBe("compact");
  });

  function runExecutionMidTurnScenario(options: {
    readonly settings: ServerSettingsContract;
    readonly continuationCount?: number | undefined;
    readonly manualInterruptRequested?: boolean | (() => Effect.Effect<boolean, never>) | undefined;
    readonly manualInterruptReason?: string | undefined;
    readonly hasInFlightStreamingRequest?: (() => Effect.Effect<boolean>) | undefined;
    readonly emitEvents: (input: {
      readonly queue: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>;
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly attemptId: RunAttemptId;
      readonly providerThreadId: ProviderThreadId;
      readonly providerTurnId: ProviderTurnId;
      readonly rootNodeId: NodeId;
      readonly interrupted: Deferred.Deferred<ProviderTurnId>;
      readonly interruptCalls: ReadonlyArray<ProviderTurnId>;
    }) => Effect.Effect<void>;
  }) {
    return Effect.gen(function* () {
      const threadId = ThreadId.make("thread:midturn-runtime");
      const runId = RunId.make("run:midturn-runtime");
      const attemptId = RunAttemptId.make("attempt:midturn-runtime");
      const providerThreadId = ProviderThreadId.make("pt:midturn-runtime");
      const providerSessionId = ProviderSessionId.make("ps:midturn-runtime");
      const providerTurnId = ProviderTurnId.make("turn:midturn-runtime");
      const rootNodeId = NodeId.make("node:midturn-runtime");
      const driver = ProviderDriverKind.make("claudeAgent");

      const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      const interruptedDeferred = yield* Deferred.make<ProviderTurnId>();
      const finalizedDeferred = yield* Deferred.make<void>();
      const interruptCalls: Array<ProviderTurnId> = [];
      const enqueuedContinuations: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];

      const layer = RunExecutionService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            ServerSettings.layerTest(options.settings),
            McpAppModelContext.layerEmpty,
            PreviewAgentActivity.layer,
            ThreadCommandExecutor.layer,
            Layer.mock(CheckpointService.CheckpointServiceV2)({
              captureBaseline: () => Effect.void,
            }),
            Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({
              allocate: () => Effect.succeed(1),
            }),
            Layer.mock(ProviderEventIngestor.ProviderEventIngestorV2)({
              ingestNormalized: () => Effect.succeed([]),
            }),
            Layer.mock(EventSink.EventSinkV2)({
              consumeProviderEvents: (events, onEvent, shouldStop) =>
                events.pipe(
                  Stream.mapEffect((event) => onEvent(event).pipe(Effect.andThen(shouldStop))),
                  Stream.takeUntil(Boolean),
                  Stream.runDrain,
                  Effect.ensuring(Deferred.succeed(finalizedDeferred, undefined)),
                ),
              writeWithEffects: () => Effect.succeed([]),
              writeIfRunCurrent: () => Effect.succeed({ committed: true, storedEvents: [] }),
            }),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
        const run: OrchestrationV2Run = {
          id: runId,
          threadId,
          ordinal: 2,
          providerInstanceId: FABLE_ID,
          modelSelection: FABLE_SELECTION,
          providerThreadId,
          userMessageId: MessageId.make("msg:midturn-runtime"),
          rootNodeId,
          activeAttemptId: attemptId,
          status: "running",
          requestedAt: at(),
          startedAt: at(),
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
          ...(options.continuationCount !== undefined && options.continuationCount > 0
            ? {
                midTurnCompactionContinuation: {
                  sourceRunId: RunId.make("run:midturn-prev"),
                  continuationCount: options.continuationCount,
                  trigger: "context_tokens" as const,
                  usedTokens: 96_000,
                  completedToolCalls: 12,
                },
              }
            : {}),
        };
        const appThread: OrchestrationV2ThreadProjection["thread"] = {
          id: threadId,
          projectId: ProjectId.make("project:midturn-runtime"),
          title: "Mid-turn runtime test",
          createdBy: "user",
          creationSource: "web",
          providerInstanceId: FABLE_ID,
          modelSelection: FABLE_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: providerThreadId,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: at(-10_000),
          updatedAt: at(),
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: at(),
          deletedAt: null,
        };
        const providerThread: OrchestrationV2ThreadProjection["providerThreads"][number] = {
          id: providerThreadId,
          driver,
          providerInstanceId: FABLE_ID,
          providerSessionId,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: { driver, nativeId: "native-midturn", strength: "strong" },
          nativeConversationHeadRef: null,
          status: "active",
          firstRunOrdinal: 1,
          lastRunOrdinal: 2,
          handoffIds: [],
          forkedFrom: null,
          createdAt: at(-10_000),
          updatedAt: at(),
        };
        const rootNode: OrchestrationV2ThreadProjection["nodes"][number] = {
          id: rootNodeId,
          threadId,
          runId,
          parentNodeId: null,
          rootNodeId,
          kind: "root_turn",
          status: "running",
          countsForRun: true,
          providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: CheckpointScopeId.make("scope:midturn-runtime"),
          startedAt: at(),
          completedAt: null,
        };
        const attempt: OrchestrationV2ThreadProjection["attempts"][number] = {
          id: attemptId,
          runId,
          attemptOrdinal: 1,
          rootNodeId,
          providerInstanceId: FABLE_ID,
          providerThreadId,
          providerTurnId,
          reason: "initial",
          status: "running",
          startedAt: at(),
          completedAt: null,
        };

        const session = {
          driver,
          events: Stream.fromQueue(eventQueue),
          startTurn: () => Effect.void,
          ...(options.hasInFlightStreamingRequest === undefined
            ? {}
            : { hasInFlightStreamingRequest: options.hasInFlightStreamingRequest }),
          interruptTurn: (req: { readonly providerTurnId: ProviderTurnId }) =>
            Effect.sync(() => {
              interruptCalls.push(req.providerTurnId);
            }).pipe(Effect.andThen(Deferred.succeed(interruptedDeferred, req.providerTurnId))),
        } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;

        yield* runExecution.startRootRun({
          commandId: CommandId.make("cmd:midturn-runtime"),
          appThread,
          providerSessionId,
          session,
          run,
          rootNode,
          checkpointScope: {
            id: CheckpointScopeId.make("scope:midturn-runtime"),
            threadId,
            runId,
            nodeId: rootNodeId,
            parentScopeId: null,
            providerThreadId,
            kind: "root_run",
            ordinalWithinParent: 0,
            advancesAppRunCount: true,
            label: "Workspace",
            cwd: "/repo",
            createdAt: at(),
          },
          providerThread,
          attempt,
          attemptId,
          providerTurnOrdinal: 2,
          hasUnpairedRunInterruptRequest:
            typeof options.manualInterruptRequested === "function"
              ? options.manualInterruptRequested
              : () => Effect.succeed(options.manualInterruptRequested === true),
          loadRunInterruptReason: () => Effect.succeed(options.manualInterruptReason),
          onMidTurnCompactionContinuation: (request) =>
            Effect.sync(() => {
              enqueuedContinuations.push(request);
            }),
          message: {
            messageId: MessageId.make("msg:midturn-runtime"),
            text: "Run long multi-step loop",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          modelSelection: FABLE_SELECTION,
          runtimePolicy: {
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: "/repo",
            approvalPolicy: "never",
            sandboxPolicy: {
              type: "readOnly",
              access: { type: "fullAccess" },
              networkAccess: false,
            },
          },
        });

        yield* options.emitEvents({
          queue: eventQueue,
          threadId,
          runId,
          attemptId,
          providerThreadId,
          providerTurnId,
          rootNodeId,
          interrupted: interruptedDeferred,
          interruptCalls,
        });
        yield* Deferred.await(finalizedDeferred);
      }).pipe(Effect.provide(layer));

      return { interruptCalls, enqueuedContinuations };
    });
  }

  it.effect(
    "intercepts live tokenUsage crossing midTurnBreakContextTokens, interrupts once, and enqueues compacting continuation",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("claudeAgent");
        const { interruptCalls, enqueuedContinuations } = yield* runExecutionMidTurnScenario({
          settings: makeFableSettings({
            midTurnBreakContextTokens: 95_000,
            midTurnMaxToolCalls: 30,
            midTurnMaxAutoContinuations: 2,
          }),
          emitEvents: ({
            queue,
            attemptId,
            providerThreadId,
            providerTurnId,
            rootNodeId,
            interrupted,
          }) =>
            Effect.gen(function* () {
              // Step 1 below threshold.
              yield* Queue.offer(queue, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId,
                  nodeId: rootNodeId,
                  runAttemptId: attemptId,
                  nativeTurnRef: null,
                  ordinal: 2,
                  status: "running",
                  startedAt: at(),
                  completedAt: null,
                  tokenUsage: {
                    usedTokens: 60_000,
                    maxTokens: 200_000,
                    updatedAt: DateTime.formatIso(at()),
                  },
                },
              });
              // Step 2 crosses 95k ceiling -> triggers interrupt once.
              yield* Queue.offer(queue, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId,
                  nodeId: rootNodeId,
                  runAttemptId: attemptId,
                  nativeTurnRef: null,
                  ordinal: 2,
                  status: "running",
                  startedAt: at(),
                  completedAt: null,
                  tokenUsage: {
                    usedTokens: 98_500,
                    maxTokens: 200_000,
                    updatedAt: DateTime.formatIso(at()),
                  },
                },
              });
              // Step 3 above ceiling must stay latched (no duplicate interrupt).
              yield* Queue.offer(queue, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId,
                  nodeId: rootNodeId,
                  runAttemptId: attemptId,
                  nativeTurnRef: null,
                  ordinal: 2,
                  status: "running",
                  startedAt: at(),
                  completedAt: null,
                  tokenUsage: {
                    usedTokens: 101_000,
                    maxTokens: 200_000,
                    updatedAt: DateTime.formatIso(at()),
                  },
                },
              });
              yield* Deferred.await(interrupted);
              yield* Queue.offer(queue, {
                type: "turn.terminal",
                driver,
                providerThreadId,
                providerTurnId,
                runOrdinal: 2,
                status: "interrupted",
                failure: null,
                threadDisposition: "reusable",
              });
            }),
        });

        expect(interruptCalls).toHaveLength(1);
        expect(enqueuedContinuations).toHaveLength(1);
        expect(enqueuedContinuations[0]!.midTurnCompaction).toEqual({
          sourceRunId: RunId.make("run:midturn-runtime"),
          continuationCount: 1,
          trigger: "context_tokens",
          usedTokens: 98_500,
          completedToolCalls: 0,
        });
        expect(enqueuedContinuations[0]!.detail).toContain("mid-turn compaction guard");
        expect(enqueuedContinuations[0]!.detail).toContain("98,500 tokens");
      }),
  );

  it.effect(
    "counts distinct completed tool calls mid-turn and triggers break on midTurnMaxToolCalls",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("claudeAgent");
        const { interruptCalls, enqueuedContinuations } = yield* runExecutionMidTurnScenario({
          settings: makeFableSettings({
            midTurnBreakContextTokens: 95_000,
            midTurnMaxToolCalls: 2,
            midTurnMaxAutoContinuations: 2,
          }),
          emitEvents: ({
            queue,
            threadId,
            runId,
            attemptId,
            providerThreadId,
            providerTurnId,
            rootNodeId,
            interrupted,
          }) =>
            Effect.gen(function* () {
              yield* Queue.offer(queue, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId,
                  nodeId: rootNodeId,
                  runAttemptId: attemptId,
                  nativeTurnRef: null,
                  ordinal: 2,
                  status: "running",
                  startedAt: at(),
                  completedAt: null,
                  tokenUsage: {
                    usedTokens: 32_000,
                    maxTokens: 200_000,
                    updatedAt: DateTime.formatIso(at()),
                  },
                },
              });
              const tool1: OrchestrationV2TurnItem = {
                ...makeCommandItem({
                  threadId,
                  runId,
                  ordinal: 1,
                  command: "git status",
                  output: "clean",
                }),
                providerThreadId,
                providerTurnId,
              };
              // Duplicate snapshots of tool1 must count only once.
              yield* Queue.offer(queue, { type: "turn_item.updated", driver, turnItem: tool1 });
              yield* Queue.offer(queue, { type: "turn_item.updated", driver, turnItem: tool1 });
              // Second distinct completed tool triggers tool_calls break.
              const tool2: OrchestrationV2TurnItem = {
                ...makeCommandItem({
                  threadId,
                  runId,
                  ordinal: 2,
                  command: "git diff",
                  output: "ok",
                }),
                id: TurnItemId.make("item:cmd-tool-2"),
                providerThreadId,
                providerTurnId,
              };
              yield* Queue.offer(queue, { type: "turn_item.updated", driver, turnItem: tool2 });
              yield* Deferred.await(interrupted);
              yield* Queue.offer(queue, {
                type: "turn.terminal",
                driver,
                providerThreadId,
                providerTurnId,
                runOrdinal: 2,
                status: "interrupted",
                failure: null,
                threadDisposition: "reusable",
              });
            }),
        });

        expect(interruptCalls).toHaveLength(1);
        expect(enqueuedContinuations).toHaveLength(1);
        expect(enqueuedContinuations[0]!.midTurnCompaction).toEqual({
          sourceRunId: RunId.make("run:midturn-runtime"),
          continuationCount: 1,
          trigger: "tool_calls",
          usedTokens: 32_000,
          completedToolCalls: 2,
        });
      }),
  );

  it.effect(
    "respects max auto-continuation cap, manual user interrupts, and pending user requests",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("claudeAgent");
        const settings = makeFableSettings({
          midTurnBreakContextTokens: 95_000,
          midTurnMaxToolCalls: 30,
          midTurnMaxAutoContinuations: 2,
        });

        // 1. At continuationCount === 2 (cap reached), never interrupts or enqueues continuation.
        const capped = yield* runExecutionMidTurnScenario({
          settings,
          continuationCount: 2,
          emitEvents: ({ queue, attemptId, providerThreadId, providerTurnId, rootNodeId }) =>
            Effect.gen(function* () {
              yield* Queue.offer(queue, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId,
                  nodeId: rootNodeId,
                  runAttemptId: attemptId,
                  nativeTurnRef: null,
                  ordinal: 2,
                  status: "running",
                  startedAt: at(),
                  completedAt: null,
                  tokenUsage: {
                    usedTokens: 120_000,
                    maxTokens: 200_000,
                    updatedAt: DateTime.formatIso(at()),
                  },
                },
              });
              yield* Queue.offer(queue, {
                type: "turn.terminal",
                driver,
                providerThreadId,
                providerTurnId,
                runOrdinal: 2,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              });
            }),
        });
        expect(capped.interruptCalls).toEqual([]);
        expect(capped.enqueuedContinuations).toEqual([]);

        // 2. Manual user stop never enqueues auto-continuation.
        const manualStop = yield* runExecutionMidTurnScenario({
          settings,
          manualInterruptRequested: true,
          manualInterruptReason: "Stopped by user",
          emitEvents: ({ queue, attemptId, providerThreadId, providerTurnId, rootNodeId }) =>
            Effect.gen(function* () {
              yield* Queue.offer(queue, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId,
                  nodeId: rootNodeId,
                  runAttemptId: attemptId,
                  nativeTurnRef: null,
                  ordinal: 2,
                  status: "running",
                  startedAt: at(),
                  completedAt: null,
                  tokenUsage: {
                    usedTokens: 120_000,
                    maxTokens: 200_000,
                    updatedAt: DateTime.formatIso(at()),
                  },
                },
              });
              yield* Queue.offer(queue, {
                type: "turn.terminal",
                driver,
                providerThreadId,
                providerTurnId,
                runOrdinal: 2,
                status: "interrupted",
                failure: null,
                threadDisposition: "reusable",
              });
            }),
        });
        expect(manualStop.interruptCalls).toEqual([]);
        expect(manualStop.enqueuedContinuations).toEqual([]);

        // 3. Pending user approval/input request blocks mid-turn interruption.
        const pendingApproval = yield* runExecutionMidTurnScenario({
          settings,
          emitEvents: ({ queue, attemptId, providerThreadId, providerTurnId, rootNodeId }) =>
            Effect.gen(function* () {
              yield* Queue.offer(queue, {
                type: "runtime_request.updated",
                driver,
                runtimeRequest: {
                  id: RuntimeRequestId.make("req:approval-1"),
                  nodeId: rootNodeId,
                  providerTurnId,
                  nativeRequestRef: null,
                  kind: "command",
                  status: "pending",
                  responseCapability: {
                    type: "live",
                    providerSessionId: ProviderSessionId.make("ps:midturn-runtime"),
                  },
                  createdAt: at(),
                  resolvedAt: null,
                },
              });
              yield* Queue.offer(queue, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId,
                  nodeId: rootNodeId,
                  runAttemptId: attemptId,
                  nativeTurnRef: null,
                  ordinal: 2,
                  status: "running",
                  startedAt: at(),
                  completedAt: null,
                  tokenUsage: {
                    usedTokens: 120_000,
                    maxTokens: 200_000,
                    updatedAt: DateTime.formatIso(at()),
                  },
                },
              });
              yield* Queue.offer(queue, {
                type: "turn.terminal",
                driver,
                providerThreadId,
                providerTurnId,
                runOrdinal: 2,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              });
            }),
        });
        expect(pendingApproval.interruptCalls).toEqual([]);
        expect(pendingApproval.enqueuedContinuations).toEqual([]);
      }),
  );

  it.effect(
    "defers mid-turn break while streaming is in flight and interrupts once after the stream naturally finishes",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("claudeAgent");
        const settings = makeFableSettings({
          midTurnBreakContextTokens: 95_000,
          midTurnMaxToolCalls: 30,
          midTurnMaxAutoContinuations: 2,
        });
        let streaming = true;
        let probeCount = 0;
        const firstProbeSeen = yield* Deferred.make<void>();
        const secondProbeSeen = yield* Deferred.make<void>();

        const { interruptCalls, enqueuedContinuations } = yield* runExecutionMidTurnScenario({
          settings,
          hasInFlightStreamingRequest: () =>
            Effect.sync(() => {
              probeCount += 1;
              return streaming;
            }).pipe(
              Effect.tap(() =>
                probeCount === 1
                  ? Deferred.succeed(firstProbeSeen, undefined)
                  : probeCount === 2
                    ? Deferred.succeed(secondProbeSeen, undefined)
                    : Effect.void,
              ),
            ),
          emitEvents: ({
            queue,
            threadId,
            runId,
            attemptId,
            providerThreadId,
            providerTurnId,
            rootNodeId,
            interrupted,
            interruptCalls: liveInterruptCalls,
          }) =>
            Effect.gen(function* () {
              // 1. Crosses threshold during active streaming -> deferred, no interrupt yet.
              yield* Queue.offer(queue, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId,
                  nodeId: rootNodeId,
                  runAttemptId: attemptId,
                  nativeTurnRef: null,
                  ordinal: 2,
                  status: "running",
                  startedAt: at(),
                  completedAt: null,
                  tokenUsage: {
                    usedTokens: 98_500,
                    maxTokens: 200_000,
                    updatedAt: DateTime.formatIso(at()),
                  },
                },
              });
              yield* Deferred.await(firstProbeSeen);
              yield* Effect.yieldNow;
              expect(liveInterruptCalls).toEqual([]);

              // 2. Further streaming token growth stays deferred while streaming remains active.
              yield* Queue.offer(queue, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId,
                  nodeId: rootNodeId,
                  runAttemptId: attemptId,
                  nativeTurnRef: null,
                  ordinal: 2,
                  status: "running",
                  startedAt: at(),
                  completedAt: null,
                  tokenUsage: {
                    usedTokens: 100_200,
                    maxTokens: 200_000,
                    updatedAt: DateTime.formatIso(at()),
                  },
                },
              });
              yield* Deferred.await(secondProbeSeen);
              yield* Effect.yieldNow;
              expect(liveInterruptCalls).toEqual([]);

              // 3. Stream naturally completes -> pending break fires once on the safe boundary.
              streaming = false;
              const completedReply: OrchestrationV2TurnItem = {
                id: TurnItemId.make("item:assistant-stream-done"),
                threadId,
                runId,
                nodeId: rootNodeId,
                providerThreadId,
                providerTurnId,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "completed",
                title: null,
                startedAt: at(),
                completedAt: at(),
                updatedAt: at(),
                type: "assistant_message",
                messageId: MessageId.make("msg:assistant-stream-done"),
                text: "Finished step output.",
                streaming: false,
              };
              yield* Queue.offer(queue, {
                type: "turn_item.updated",
                driver,
                turnItem: completedReply,
              });
              yield* Deferred.await(interrupted);

              // 4. Subsequent post-stream events must not trigger a duplicate interrupt.
              yield* Queue.offer(queue, {
                type: "turn_item.updated",
                driver,
                turnItem: {
                  ...makeCommandItem({
                    threadId,
                    runId,
                    ordinal: 2,
                    command: "git status",
                    output: "clean",
                  }),
                  providerThreadId,
                  providerTurnId,
                },
              });
              yield* Queue.offer(queue, {
                type: "turn.terminal",
                driver,
                providerThreadId,
                providerTurnId,
                runOrdinal: 2,
                status: "interrupted",
                failure: null,
                threadDisposition: "reusable",
              });
            }),
        });

        expect(interruptCalls).toEqual([ProviderTurnId.make("turn:midturn-runtime")]);
        expect(enqueuedContinuations).toHaveLength(1);
        expect(enqueuedContinuations[0]!.midTurnCompaction).toEqual({
          sourceRunId: RunId.make("run:midturn-runtime"),
          continuationCount: 1,
          trigger: "context_tokens",
          usedTokens: 100_200,
          completedToolCalls: 0,
        });
      }),
  );

  it.effect(
    "preserves non-streaming immediate break, manual interrupt priority, pending user request protection, and continuation cap with streaming probe",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("claudeAgent");
        const settings = makeFableSettings({
          midTurnBreakContextTokens: 95_000,
          midTurnMaxToolCalls: 30,
          midTurnMaxAutoContinuations: 2,
        });

        // 1. No active stream (probe returns false) -> immediate interrupt as before.
        const nonStreaming = yield* runExecutionMidTurnScenario({
          settings,
          hasInFlightStreamingRequest: () => Effect.succeed(false),
          emitEvents: ({
            queue,
            attemptId,
            providerThreadId,
            providerTurnId,
            rootNodeId,
            interrupted,
          }) =>
            Effect.gen(function* () {
              yield* Queue.offer(queue, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId,
                  nodeId: rootNodeId,
                  runAttemptId: attemptId,
                  nativeTurnRef: null,
                  ordinal: 2,
                  status: "running",
                  startedAt: at(),
                  completedAt: null,
                  tokenUsage: {
                    usedTokens: 97_000,
                    maxTokens: 200_000,
                    updatedAt: DateTime.formatIso(at()),
                  },
                },
              });
              yield* Deferred.await(interrupted);
              yield* Queue.offer(queue, {
                type: "turn.terminal",
                driver,
                providerThreadId,
                providerTurnId,
                runOrdinal: 2,
                status: "interrupted",
                failure: null,
                threadDisposition: "reusable",
              });
            }),
        });
        expect(nonStreaming.interruptCalls).toHaveLength(1);
        expect(nonStreaming.enqueuedContinuations).toHaveLength(1);

        // 2. Manual interrupt requested while break was deferred during streaming -> manual stop wins, no guard interrupt or continuation.
        let manualStreaming = true;
        let manualStopRequested = false;
        const manualDeferredSeen = yield* Deferred.make<void>();
        const manualOverride = yield* runExecutionMidTurnScenario({
          settings,
          manualInterruptRequested: () => Effect.succeed(manualStopRequested),
          manualInterruptReason: "Stopped by user",
          hasInFlightStreamingRequest: () =>
            Effect.sync(() => manualStreaming).pipe(
              Effect.tap(() => Deferred.succeed(manualDeferredSeen, undefined)),
            ),
          emitEvents: ({
            queue,
            threadId,
            runId,
            attemptId,
            providerThreadId,
            providerTurnId,
            rootNodeId,
          }) =>
            Effect.gen(function* () {
              yield* Queue.offer(queue, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId,
                  nodeId: rootNodeId,
                  runAttemptId: attemptId,
                  nativeTurnRef: null,
                  ordinal: 2,
                  status: "running",
                  startedAt: at(),
                  completedAt: null,
                  tokenUsage: {
                    usedTokens: 105_000,
                    maxTokens: 200_000,
                    updatedAt: DateTime.formatIso(at()),
                  },
                },
              });
              yield* Deferred.await(manualDeferredSeen);
              manualStopRequested = true;
              manualStreaming = false;
              yield* Queue.offer(queue, {
                type: "turn_item.updated",
                driver,
                turnItem: {
                  ...makeCommandItem({
                    threadId,
                    runId,
                    ordinal: 1,
                    command: "echo ok",
                    output: "ok",
                  }),
                  providerThreadId,
                  providerTurnId,
                },
              });
              yield* Queue.offer(queue, {
                type: "turn.terminal",
                driver,
                providerThreadId,
                providerTurnId,
                runOrdinal: 2,
                status: "interrupted",
                failure: null,
                threadDisposition: "reusable",
              });
            }),
        });
        expect(manualOverride.interruptCalls).toEqual([]);
        expect(manualOverride.enqueuedContinuations).toEqual([]);

        // 3. Pending runtime/user request opened before streaming ends -> stays protected, no interrupt.
        let approvalStreaming = true;
        const approvalDeferredSeen = yield* Deferred.make<void>();
        const pendingRuntimeGuard = yield* runExecutionMidTurnScenario({
          settings,
          hasInFlightStreamingRequest: () =>
            Effect.sync(() => approvalStreaming).pipe(
              Effect.tap(() => Deferred.succeed(approvalDeferredSeen, undefined)),
            ),
          emitEvents: ({
            queue,
            threadId,
            runId,
            attemptId,
            providerThreadId,
            providerTurnId,
            rootNodeId,
          }) =>
            Effect.gen(function* () {
              yield* Queue.offer(queue, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId,
                  nodeId: rootNodeId,
                  runAttemptId: attemptId,
                  nativeTurnRef: null,
                  ordinal: 2,
                  status: "running",
                  startedAt: at(),
                  completedAt: null,
                  tokenUsage: {
                    usedTokens: 105_000,
                    maxTokens: 200_000,
                    updatedAt: DateTime.formatIso(at()),
                  },
                },
              });
              yield* Deferred.await(approvalDeferredSeen);
              approvalStreaming = false;
              yield* Queue.offer(queue, {
                type: "runtime_request.updated",
                driver,
                runtimeRequest: {
                  id: RuntimeRequestId.make("req:approval-stream"),
                  nodeId: rootNodeId,
                  providerTurnId,
                  nativeRequestRef: null,
                  kind: "command",
                  status: "pending",
                  responseCapability: {
                    type: "live",
                    providerSessionId: ProviderSessionId.make("ps:midturn-runtime"),
                  },
                  createdAt: at(),
                  resolvedAt: null,
                },
              });
              yield* Queue.offer(queue, {
                type: "turn_item.updated",
                driver,
                turnItem: {
                  id: TurnItemId.make("item:assistant-before-approval"),
                  threadId,
                  runId,
                  nodeId: rootNodeId,
                  providerThreadId,
                  providerTurnId,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  status: "completed",
                  title: null,
                  startedAt: at(),
                  completedAt: at(),
                  updatedAt: at(),
                  type: "assistant_message",
                  messageId: MessageId.make("msg:assistant-before-approval"),
                  text: "Need approval to proceed.",
                  streaming: false,
                },
              });
              yield* Queue.offer(queue, {
                type: "turn.terminal",
                driver,
                providerThreadId,
                providerTurnId,
                runOrdinal: 2,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              });
            }),
        });
        expect(pendingRuntimeGuard.interruptCalls).toEqual([]);
        expect(pendingRuntimeGuard.enqueuedContinuations).toEqual([]);

        // 4. Continuation cap reached -> never interrupts during or after streaming.
        let cappedStreaming = true;
        const cappedScenario = yield* runExecutionMidTurnScenario({
          settings,
          continuationCount: 2,
          hasInFlightStreamingRequest: () => Effect.sync(() => cappedStreaming),
          emitEvents: ({
            queue,
            threadId,
            runId,
            attemptId,
            providerThreadId,
            providerTurnId,
            rootNodeId,
          }) =>
            Effect.gen(function* () {
              yield* Queue.offer(queue, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId,
                  nodeId: rootNodeId,
                  runAttemptId: attemptId,
                  nativeTurnRef: null,
                  ordinal: 2,
                  status: "running",
                  startedAt: at(),
                  completedAt: null,
                  tokenUsage: {
                    usedTokens: 130_000,
                    maxTokens: 200_000,
                    updatedAt: DateTime.formatIso(at()),
                  },
                },
              });
              cappedStreaming = false;
              yield* Queue.offer(queue, {
                type: "turn_item.updated",
                driver,
                turnItem: {
                  ...makeCommandItem({
                    threadId,
                    runId,
                    ordinal: 1,
                    command: "git status",
                    output: "clean",
                  }),
                  providerThreadId,
                  providerTurnId,
                },
              });
              yield* Queue.offer(queue, {
                type: "turn.terminal",
                driver,
                providerThreadId,
                providerTurnId,
                runOrdinal: 2,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              });
            }),
        });
        expect(cappedScenario.interruptCalls).toEqual([]);
        expect(cappedScenario.enqueuedContinuations).toEqual([]);
      }),
  );
});
