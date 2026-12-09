import * as NodeOS from "node:os";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  CoordinatorRoleTemplateId,
  DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
  EnvironmentId,
  EventId,
  GENERAL_BATCH_COORDINATOR_ROLE_TEMPLATE_ID,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type ServerProvider,
} from "@cobyte/contracts";
import * as ProviderAdapter from "@cobyte/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { resolveCoordinatorDelegationTarget } from "@cobyte/shared/coordinator";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES } from "../provider/CodexDeveloperInstructions.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  buildCodexTurnStartParams,
  CodexProviderCapabilitiesV2,
} from "./Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as FamilyCollaborationOverviewService from "./FamilyCollaborationOverviewService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as SharedWorktreeCoordinationService from "./SharedWorktreeCoordinationService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import {
  makeRuntimeQuotaDepletionStore,
  RuntimeQuotaDepletionGuard,
  type RuntimeQuotaDepletionStore,
} from "../usage/RuntimeQuotaDepletionGuard.ts";

function makeCoordinatorTestLayer(
  name: string,
  options?: {
    readonly supportsNativeCoordinatorInstructions?: true;
    readonly capturedTurns?: Array<ProviderAdapter.ProviderAdapterV2TurnInput>;
    readonly providers?: ReadonlyArray<ServerProvider>;
    readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
    readonly extraAdapterInstanceIds?: ReadonlyArray<ProviderInstanceId>;
  },
) {
  const driver = ProviderDriverKind.make("codex");
  const instanceId = ProviderInstanceId.make(driver);
  const modelSelection = { instanceId, model: "model-alpha" };

  const makeMockAdapter = (
    adapterInstanceId: ProviderInstanceId,
  ): ProviderAdapter.ProviderAdapterV2["Service"] => ({
    instanceId: adapterInstanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: ({ providerSessionId }) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        return {
          instanceId: adapterInstanceId,
          driver,
          providerSessionId,
          providerSession: {
            id: providerSessionId,
            driver,
            providerInstanceId: adapterInstanceId,
            status: "ready",
            cwd: `/tmp/${name}`,
            model: modelSelection.model,
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.never,
          ...(options?.supportsNativeCoordinatorInstructions === true
            ? { supportsNativeCoordinatorInstructions: true as const }
            : {}),
          ensureThread: ({ threadId, existingProviderThread }) =>
            Effect.succeed({
              ...existingProviderThread!,
              appThreadId: threadId,
              nativeThreadRef: {
                driver,
                nativeId: `native:${threadId}`,
                strength: "strong",
              },
              status: "idle",
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          forkThread: ({ targetThreadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`pt:${targetThreadId}`),
              driver,
              providerInstanceId: adapterInstanceId,
              providerSessionId,
              appThreadId: targetThreadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver,
                nativeId: `native:${targetThreadId}`,
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          startTurn: (input) =>
            Effect.sync(() => {
              options?.capturedTurns?.push(input);
            }),
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          rollbackThread: () => Effect.die("unused"),
          readThreadSnapshot: () => Effect.die("unused"),
        } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
      }),
  });
  const adapters = [
    makeMockAdapter(instanceId),
    ...(options?.extraAdapterInstanceIds ?? []).map((id) => makeMockAdapter(id)),
  ];

  const layerDb = SqlitePersistence.layerMemory;
  const layerServerSettings = ServerSettings.layerTest({
    responseStreamingMode: "turn",
    ...options?.serverSettings,
  }).pipe(Layer.orDie);
  const layerProviderRegistry =
    options?.providers === undefined
      ? Layer.empty
      : Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(options.providers),
        });
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters(adapters),
    {
      databaseLayer: layerDb,
      serverSettingsLayer: layerServerSettings,
      runEffectWorker: false,
    },
  ).pipe(Layer.provide(layerProviderRegistry));
  const layerProjection = ProjectionStore.layer.pipe(Layer.provide(layerDb));
  const layerSharedWorktreeMock = Layer.mock(
    SharedWorktreeCoordinationService.SharedWorktreeCoordinationService,
  )({
    getSnapshot: (rootThreadId) =>
      Effect.succeed({
        rootThreadId,
        checkoutPath: `/tmp/${name}`,
        checkoutKey: `/tmp/${name}`,
        policy: {
          checkoutKey: `/tmp/${name}`,
          checkoutPath: `/tmp/${name}`,
          serializationMode: "parallel" as const,
          shellConstraintCoverage: {
            serverEnforcedWorktreeGate: true,
            serverEnforcedWriteReservation: true,
            checkoutWriteSerializationEnabled: false,
            shellGitWorktreeConstraint: "provider_tool_permission" as const,
            summary: "test",
          },
          updatedAt: "2026-11-21T00:00:00.000Z",
          updatedBy: null,
        },
        sharedThreadCount: 1,
        threads: [],
        overlaps: [],
        observedUnverifiedPaths: [],
        activeReservations: [],
        waitingReservations: [],
        activeSerializedRun: null,
        waitingSerializedRuns: [],
        restoreSafetyProtected: true,
        generatedAt: "2026-11-21T00:00:00.000Z",
      }),
  });
  const layerOverview = FamilyCollaborationOverviewService.layer.pipe(
    Layer.provide(Layer.mergeAll(layerProjection, layerSharedWorktreeMock)),
  );

  return {
    driver,
    instanceId,
    modelSelection,
    layerDb,
    layer: Layer.mergeAll(layerOrchestrator, layerProjection, layerServerSettings, layerOverview),
  };
}

describe("Orchestrator L0 coordinator mode (P3-B1)", () => {
  it.effect(
    "persists coordinatorMode across thread.create, thread.coordinator-mode.set, shells, family overview, and SQLite reload",
    () => {
      const { modelSelection, layer } = makeCoordinatorTestLayer("coordinator-persistence");

      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const serverSettings = yield* ServerSettings.ServerSettingsService;
        const overviewService =
          yield* FamilyCollaborationOverviewService.FamilyCollaborationOverviewService;

        const projectId = ProjectId.make("proj:coord-persist");
        const threadId = ThreadId.make("thread:coord-l0");
        const customTemplateId = CoordinatorRoleTemplateId.make("arch-lead");

        // Creating an L0 thread with default coordinator mode enabled succeeds and persists.
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-l0"),
          threadId,
          projectId,
          title: "L0 Coordinator Root",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          coordinatorMode: {
            enabled: true,
            templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
          },
          branch: "main",
          worktreePath: "/tmp/coordinator-persistence",
          createdBy: "user",
          creationSource: "web",
        });

        const initialThread = yield* projectionStore.getThread(threadId);
        assert.deepStrictEqual(initialThread.coordinatorMode, {
          enabled: true,
          templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
        });

        const initialShell = yield* projectionStore.getThreadShell(threadId);
        assert.deepStrictEqual(initialShell?.coordinatorMode, {
          enabled: true,
          templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
        });

        const overview = yield* overviewService.getOverview({ threadId });
        assert.deepStrictEqual(overview.nodes[0]?.coordinatorMode, {
          enabled: true,
          templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
        });

        // Register a custom coordinator role template, then switch thread to it.
        yield* serverSettings.updateSettings({
          coordinatorRoleTemplates: {
            [customTemplateId]: {
              name: "Architecture Lead",
              description: "Delegation-first coordinator",
              mode: "code",
              tierModels: { L0: null, L1: null, L2: null },
              preferDelegation: true,
              delegationStrategy: "tiered",
              instructions: "Keep L0 focused on coordination.",
            },
          },
        });

        yield* orchestrator.dispatch({
          type: "thread.coordinator-mode.set",
          commandId: CommandId.make("cmd:switch-template"),
          threadId,
          coordinatorMode: { enabled: true, templateId: customTemplateId },
        });

        const switchedThread = yield* projectionStore.getThread(threadId);
        assert.strictEqual(switchedThread.coordinatorMode?.enabled, true);
        assert.strictEqual(switchedThread.coordinatorMode?.templateId, customTemplateId);
        assert.strictEqual(switchedThread.coordinatorMode?.strategy, undefined);
        assert.strictEqual(switchedThread.coordinatorMode?.activeRoute, "background_split");
        assert.strictEqual(switchedThread.coordinatorMode?.switchReceipt?.status, "adopted");

        // Deleting the custom template still allows disabling coordinator mode while keeping the templateId.
        yield* serverSettings.updateSettings({
          coordinatorRoleTemplates: { [customTemplateId]: null },
        });

        yield* orchestrator.dispatch({
          type: "thread.coordinator-mode.set",
          commandId: CommandId.make("cmd:disable-after-delete"),
          threadId,
          coordinatorMode: { enabled: false, templateId: customTemplateId },
        });

        const disabledShell = yield* projectionStore.getThreadShell(threadId);
        assert.strictEqual(disabledShell?.coordinatorMode?.enabled, false);
        assert.strictEqual(disabledShell?.coordinatorMode?.templateId, customTemplateId);
        assert.strictEqual(disabledShell?.coordinatorMode?.strategy, "off");
        assert.isUndefined(disabledShell?.coordinatorMode?.activeRoute);

        // Re-enabling the deleted custom template is rejected.
        const reenableError = yield* orchestrator
          .dispatch({
            type: "thread.coordinator-mode.set",
            commandId: CommandId.make("cmd:reenable-deleted"),
            threadId,
            coordinatorMode: { enabled: true, templateId: customTemplateId },
          })
          .pipe(Effect.flip);
        assert.strictEqual(reenableError._tag, "OrchestratorDispatchError");
        assert.include(String(reenableError.cause), customTemplateId);

        // Clearing coordinatorMode to null persists cleanly.
        yield* orchestrator.dispatch({
          type: "thread.coordinator-mode.set",
          commandId: CommandId.make("cmd:clear-coord"),
          threadId,
          coordinatorMode: null,
        });

        const clearedThread = yield* projectionStore.getThread(threadId);
        assert.strictEqual(clearedThread.coordinatorMode, null);
        const clearedShell = yield* projectionStore.getThreadShell(threadId);
        assert.strictEqual(clearedShell?.coordinatorMode, null);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "enforces strict L0-only coordinator mode across subtasks, subagents, side chats, temporary threads, remote delegations, and forks",
    () => {
      const { driver, instanceId, modelSelection, layer } =
        makeCoordinatorTestLayer("coordinator-l0-only");

      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;

        const projectId = ProjectId.make("proj:coord-l0-only");
        const l0Id = ThreadId.make("thread:l0-root");
        const l1SubtaskId = ThreadId.make("thread:l1-subtask");
        const l2SubtaskId = ThreadId.make("thread:l2-subtask");
        const sideChatId = ThreadId.make("thread:side-chat");
        const plainForkId = ThreadId.make("thread:plain-fork");
        const appSubagentId = ThreadId.make("thread:app-subagent");
        const nativeSubagentId = ThreadId.make("thread:native-subagent");
        const tempThreadId = ThreadId.make("thread:temporary");
        const remoteDelegatedId = ThreadId.make("thread:remote-delegated");

        // 1. Unknown template on thread.create is rejected.
        const missingTemplateErr = yield* orchestrator
          .dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd:create-missing-tpl"),
            threadId: ThreadId.make("thread:bad-tpl"),
            projectId,
            title: "Bad Template",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            coordinatorMode: {
              enabled: true,
              templateId: CoordinatorRoleTemplateId.make("does-not-exist"),
            },
            branch: "main",
            worktreePath: "/tmp/coordinator-l0-only",
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(Effect.flip);
        assert.strictEqual(missingTemplateErr._tag, "OrchestratorDispatchError");

        // 2. Remotely delegated thread cannot enable coordinatorMode at thread.create.
        const remoteCreateErr = yield* orchestrator
          .dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd:create-remote-coord"),
            threadId: remoteDelegatedId,
            projectId,
            title: "Remote Delegated",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            coordinatorMode: {
              enabled: true,
              templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
            },
            linkOrigin: {
              sessionId: "link-session-origin",
              label: "Origin",
            },
            delegatedFrom: {
              environmentId: EnvironmentId.make("env:origin"),
              threadId: ThreadId.make("thread:origin-parent"),
              title: "Origin Parent",
            },
            branch: "main",
            worktreePath: "/tmp/coordinator-l0-only",
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(Effect.flip);
        assert.strictEqual(remoteCreateErr._tag, "OrchestratorDispatchError");
        assert.include(String(remoteCreateErr.cause), "remotely delegated");

        // Creating the remotely delegated thread without coordinatorMode works, then setting it fails.
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-remote-ok"),
          threadId: remoteDelegatedId,
          projectId,
          title: "Remote Delegated",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          linkOrigin: {
            sessionId: "link-session-origin",
            label: "Origin",
          },
          delegatedFrom: {
            environmentId: EnvironmentId.make("env:origin"),
            threadId: ThreadId.make("thread:origin-parent"),
            title: "Origin Parent",
          },
          branch: "main",
          worktreePath: "/tmp/coordinator-l0-only",
          createdBy: "agent",
          creationSource: "mcp",
        });

        const remoteMutateErr = yield* orchestrator
          .dispatch({
            type: "thread.coordinator-mode.set",
            commandId: CommandId.make("cmd:set-remote-coord"),
            threadId: remoteDelegatedId,
            coordinatorMode: {
              enabled: true,
              templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
            },
          })
          .pipe(Effect.flip);
        assert.strictEqual(remoteMutateErr._tag, "OrchestratorDispatchError");
        assert.include(String(remoteMutateErr.cause), "remotely delegated");

        // 3. Create an L0 coordinator root with a completed run so we can fork real subtasks/sideChats/forks.
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-l0-root"),
          threadId: l0Id,
          projectId,
          title: "L0 Coordinator",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          coordinatorMode: {
            enabled: true,
            templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
          },
          branch: "main",
          worktreePath: "/tmp/coordinator-l0-only",
          createdBy: "user",
          creationSource: "web",
        });

        const l0RunId = RunId.make("run:l0:1");
        const l0PtId = ProviderThreadId.make("pt:l0");
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:l0-pt"),
              type: "provider-thread.updated",
              threadId: l0Id,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                id: l0PtId,
                driver,
                providerInstanceId: instanceId,
                providerSessionId: null,
                appThreadId: l0Id,
                ownerNodeId: null,
                nativeThreadRef: { driver, nativeId: "native:l0", strength: "strong" },
                nativeConversationHeadRef: null,
                status: "active",
                firstRunOrdinal: 1,
                lastRunOrdinal: 1,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("ev:l0-msg"),
              type: "message.updated",
              threadId: l0Id,
              runId: l0RunId,
              occurredAt: now,
              payload: {
                id: MessageId.make("msg:l0-1"),
                threadId: l0Id,
                runId: l0RunId,
                nodeId: null,
                role: "user",
                text: "Coordinate this feature",
                attachments: [],
                streaming: false,
                createdAt: now,
                updatedAt: now,
                createdBy: "user",
                creationSource: "web",
              },
            },
            {
              id: EventId.make("ev:l0-run"),
              type: "run.created",
              threadId: l0Id,
              runId: l0RunId,
              occurredAt: now,
              payload: {
                id: l0RunId,
                threadId: l0Id,
                ordinal: 1,
                providerInstanceId: instanceId,
                modelSelection,
                providerThreadId: l0PtId,
                userMessageId: MessageId.make("msg:l0-1"),
                rootNodeId: null,
                activeAttemptId: null,
                status: "completed",
                queuePosition: null,
                requestedAt: now,
                startedAt: now,
                completedAt: now,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
          ],
        });

        // Fork a real L1 subtask, side chat, temporary thread, and plain user fork from the L0 coordinator.
        yield* orchestrator.dispatch({
          type: "thread.fork",
          commandId: CommandId.make("cmd:fork-l1-subtask"),
          sourceThreadId: l0Id,
          targetThreadId: l1SubtaskId,
          sourcePoint: { type: "run", runId: l0RunId },
          subtask: true,
          title: "L1 Subtask",
          createdBy: "user",
          creationSource: "web",
        });

        yield* orchestrator.dispatch({
          type: "thread.fork",
          commandId: CommandId.make("cmd:fork-sidechat"),
          sourceThreadId: l0Id,
          targetThreadId: sideChatId,
          sourcePoint: { type: "run", runId: l0RunId },
          sideChat: true,
          title: "Side Chat",
          createdBy: "user",
          creationSource: "web",
        });

        yield* orchestrator.dispatch({
          type: "thread.fork",
          commandId: CommandId.make("cmd:fork-plain"),
          sourceThreadId: l0Id,
          targetThreadId: plainForkId,
          sourcePoint: { type: "run", runId: l0RunId },
          title: "Plain User Fork",
          createdBy: "user",
          creationSource: "web",
        });

        // Children and forks MUST NOT inherit coordinatorMode from their L0 source.
        assert.isUndefined((yield* projectionStore.getThread(l1SubtaskId)).coordinatorMode);
        assert.isUndefined((yield* projectionStore.getThread(sideChatId)).coordinatorMode);
        assert.isUndefined((yield* projectionStore.getThread(plainForkId)).coordinatorMode);

        // Seed L2 subtask, temporary thread, app-owned subagent, and provider-native subagent threads.
        const seedThread = (thread: OrchestrationV2AppThread, eventId: string) =>
          sink.write({
            events: [
              {
                id: EventId.make(eventId),
                type: "thread.created",
                threadId: thread.id,
                providerInstanceId: instanceId,
                occurredAt: now,
                payload: thread,
              },
            ],
          });

        const baseThread: Omit<OrchestrationV2AppThread, "id" | "title" | "lineage"> = {
          createdBy: "agent",
          creationSource: "mcp",
          projectId,
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "main",
          worktreePath: "/tmp/coordinator-l0-only",
          activeProviderThreadId: null,
          pullRequests: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          snoozedUntil: null,
          snoozedAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        };

        yield* seedThread(
          {
            ...baseThread,
            id: tempThreadId,
            title: "Temporary Root",
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: tempThreadId,
              temporary: true,
            },
          },
          "ev:seed-temp",
        );

        yield* seedThread(
          {
            ...baseThread,
            id: l2SubtaskId,
            title: "L2 Subtask",
            lineage: {
              parentThreadId: l1SubtaskId,
              relationshipToParent: "subtask",
              rootThreadId: l0Id,
            },
          },
          "ev:seed-l2",
        );
        yield* seedThread(
          {
            ...baseThread,
            id: appSubagentId,
            title: "App Subagent",
            lineage: {
              parentThreadId: l0Id,
              relationshipToParent: "subagent",
              rootThreadId: l0Id,
            },
          },
          "ev:seed-app-subagent",
        );
        yield* seedThread(
          {
            ...baseThread,
            id: nativeSubagentId,
            title: "Native Subagent",
            creationSource: "provider",
            lineage: {
              parentThreadId: l0Id,
              relationshipToParent: "subagent",
              rootThreadId: l0Id,
            },
          },
          "ev:seed-native-subagent",
        );

        // Persistent L1 subtask and app subagent CAN opt in as L1 sub-coordinators.
        yield* orchestrator.dispatch({
          type: "thread.coordinator-mode.set",
          commandId: CommandId.make("cmd:enable-l1-subtask"),
          threadId: l1SubtaskId,
          coordinatorMode: {
            enabled: true,
            templateId: GENERAL_BATCH_COORDINATOR_ROLE_TEMPLATE_ID,
          },
        });
        const persistedL1SubtaskMode = (yield* projectionStore.getThread(l1SubtaskId))
          .coordinatorMode;
        assert.strictEqual(persistedL1SubtaskMode?.enabled, true);
        assert.strictEqual(
          persistedL1SubtaskMode?.templateId,
          GENERAL_BATCH_COORDINATOR_ROLE_TEMPLATE_ID,
        );
        assert.strictEqual(persistedL1SubtaskMode?.strategy, undefined);
        assert.strictEqual(persistedL1SubtaskMode?.activeRoute, "background_split");

        yield* orchestrator.dispatch({
          type: "thread.coordinator-mode.set",
          commandId: CommandId.make("cmd:enable-app-subagent"),
          threadId: appSubagentId,
          coordinatorMode: {
            enabled: true,
            templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
          },
        });
        const persistedAppSubagentMode = (yield* projectionStore.getThread(appSubagentId))
          .coordinatorMode;
        assert.strictEqual(persistedAppSubagentMode?.enabled, true);
        assert.strictEqual(
          persistedAppSubagentMode?.templateId,
          DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
        );
        assert.strictEqual(persistedAppSubagentMode?.strategy, undefined);
        assert.strictEqual(persistedAppSubagentMode?.activeRoute, "background_split");

        // L2 subtask, side chat, temporary thread, and workflow step are strictly rejected.
        const workflowStepId = ThreadId.make("thread:workflow-step");
        yield* seedThread(
          {
            ...baseThread,
            id: workflowStepId,
            title: "Workflow Step",
            lineage: {
              parentThreadId: l0Id,
              relationshipToParent: "subtask",
              rootThreadId: l0Id,
              workflowStep: true,
            },
          },
          "ev:seed-workflow-step",
        );

        for (const [label, targetId, expectedSubstring] of [
          ["L2 subtask", l2SubtaskId, "L2 subtask"],
          ["side chat", sideChatId, "side chat"],
          ["temporary thread", tempThreadId, "temporary"],
          ["workflow step", workflowStepId, "workflow step"],
        ] as const) {
          const err = yield* orchestrator
            .dispatch({
              type: "thread.coordinator-mode.set",
              commandId: CommandId.make(`cmd:reject-${label}`),
              threadId: targetId,
              coordinatorMode: {
                enabled: true,
                templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
              },
            })
            .pipe(Effect.flip);
          assert.strictEqual(err._tag, "OrchestratorDispatchError");
          assert.include(String(err.cause), expectedSubstring);
        }

        // Provider-native subagent returns read-only subagent error.
        const nativeErr = yield* orchestrator
          .dispatch({
            type: "thread.coordinator-mode.set",
            commandId: CommandId.make("cmd:reject-native-subagent"),
            threadId: nativeSubagentId,
            coordinatorMode: {
              enabled: true,
              templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
            },
          })
          .pipe(Effect.flip);
        assert.strictEqual(nativeErr._tag, "OrchestratorSubagentThreadReadOnlyError");

        // Plain user fork is an independent L0 root and CAN opt into coordinator mode.
        yield* orchestrator.dispatch({
          type: "thread.coordinator-mode.set",
          commandId: CommandId.make("cmd:enable-plain-fork"),
          threadId: plainForkId,
          coordinatorMode: {
            enabled: true,
            templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
          },
        });
        const persistedPlainForkMode = (yield* projectionStore.getThread(plainForkId))
          .coordinatorMode;
        assert.strictEqual(persistedPlainForkMode?.enabled, true);
        assert.strictEqual(
          persistedPlainForkMode?.templateId,
          DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
        );
        assert.strictEqual(persistedPlainForkMode?.strategy, undefined);
        assert.strictEqual(persistedPlainForkMode?.activeRoute, "background_split");
      }).pipe(Effect.provide(layer));
    },
  );
});

describe("L0 coordinator turn-start instruction injection (P3-B2)", () => {
  const sampleProviders = (instanceId: ProviderInstanceId): ReadonlyArray<ServerProvider> => [
    {
      driver: ProviderDriverKind.make("codex"),
      instanceId,
      displayName: "Codex Test",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-11-21T00:00:00.000Z",
      models: [
        { slug: "model-alpha", name: "Model Alpha", isCustom: false, capabilities: null },
        { slug: "model-beta", name: "Model Beta", isCustom: false, capabilities: null },
        { slug: "model-gamma", name: "Model Gamma", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    },
  ];

  const drainWorker = Effect.gen(function* () {
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    for (let i = 0; i < 8; i += 1) {
      const worked = yield* worker.runOnce();
      if (!worked) break;
    }
  });

  it.effect("persists an auto-routing advisory receipt and emits again on escalation", () => {
    const capturedTurns: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
    const { modelSelection, layer } = makeCoordinatorTestLayer("coordinator-advisory-receipt", {
      supportsNativeCoordinatorInstructions: true,
      capturedTurns,
      providers: sampleProviders(ProviderInstanceId.make("codex")),
    });
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("thread:advisory-receipt");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd:create-advisory-receipt"),
        threadId,
        projectId: ProjectId.make("proj:advisory-receipt"),
        title: "Advisory receipt",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        coordinatorMode: {
          enabled: true,
          templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
          strategy: "auto",
          activeRoute: "direct",
        },
        branch: "main",
        worktreePath: NodeOS.tmpdir(),
        createdBy: "user",
        creationSource: "web",
      });

      const cases = [
        { priorTokens: undefined, outputTokens: 12_000, showAdvisory: false },
        { priorTokens: 12_000, outputTokens: 12_000, showAdvisory: true },
        { priorTokens: 12_000, outputTokens: 18_000, showAdvisory: false },
        { priorTokens: 18_000, outputTokens: undefined, showAdvisory: true },
      ];
      let lastAdvisoryRunId: RunId | undefined;
      for (const [index, { priorTokens, outputTokens, showAdvisory }] of cases.entries()) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`cmd:advisory:${index}`),
          threadId,
          messageId: MessageId.make(`msg:advisory:${index}`),
          text: "Continue the task",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* drainWorker;
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const run = projection.runs.at(-1)!;
        const captured = capturedTurns.find((turn) => turn.runId === run.id)!;
        const state = projection.thread.coordinatorMode?.advisoryState;
        assert.isDefined(
          captured?.coordinatorInstructions,
          `Instructions for turn ${index + 1} (${run.status}, captured: ${captured !== undefined}, receipt: ${state?.runId})`,
        );
        assert.equal(captured.coordinatorInstructions?.includes("- Advisory:"), showAdvisory);
        if (showAdvisory) {
          lastAdvisoryRunId = run.id;
          assert.equal(state?.outputTokens, priorTokens);
        }
        assert.equal(state?.runId, lastAdvisoryRunId);
        if (outputTokens === undefined) break;

        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make(`event:advisory-provider-turn:${index}`),
              type: "provider-turn.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: {
                id: ProviderTurnId.make(`turn:advisory:${index}`),
                providerThreadId: captured.providerThread.id,
                nodeId: captured.rootNodeId,
                runAttemptId: captured.attemptId,
                nativeTurnRef: null,
                ordinal: index + 1,
                status: "completed",
                startedAt: now,
                completedAt: now,
                tokenUsage: {
                  usedTokens: outputTokens,
                  outputTokens,
                  updatedAt: DateTime.formatIso(now),
                },
              },
            },
            {
              id: EventId.make(`event:advisory-run:${index}`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            },
          ],
        });
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "counts recon reads from prior completed and interrupted direct coordinator runs for the auto-routing advisory",
    () => {
      const capturedTurns: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const instanceId = ProviderInstanceId.make("codex");
      const { modelSelection, layer } = makeCoordinatorTestLayer("advisory-recon-reads", {
        supportsNativeCoordinatorInstructions: true,
        capturedTurns,
        providers: sampleProviders(instanceId),
      });

      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make("thread:advisory-recon-reads");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-advisory-recon"),
          threadId,
          projectId: ProjectId.make("proj:advisory-recon"),
          title: "Advisory recon reads",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          coordinatorMode: {
            enabled: true,
            templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
            strategy: "auto",
            activeRoute: "direct",
          },
          branch: "main",
          worktreePath: NodeOS.tmpdir(),
          createdBy: "user",
          creationSource: "web",
        });

        const dispatchTurn = (step: number) =>
          Effect.gen(function* () {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`cmd:recon:${step}`),
              threadId,
              messageId: MessageId.make(`msg:recon:${step}`),
              text: `Step ${step}`,
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            yield* drainWorker;
            const projection = yield* orchestrator.getThreadProjection(threadId);
            const run = projection.runs.at(-1)!;
            const captured = capturedTurns.find((turn) => turn.runId === run.id)!;
            return { projection, run, captured };
          });

        const finishTurnWithReads = (
          step: number,
          run: OrchestrationV2Run,
          captured: ProviderAdapter.ProviderAdapterV2TurnInput,
          toolNames: ReadonlyArray<string>,
          status: "completed" | "interrupted",
        ) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            const turnId = ProviderTurnId.make(`turn:recon:${step}`);
            yield* sink.write({
              events: [
                ...toolNames.map((toolName, toolIdx) => ({
                  id: EventId.make(`event:recon-item:${step}:${toolIdx}`),
                  type: "turn-item.updated" as const,
                  threadId,
                  runId: run.id,
                  occurredAt: now,
                  payload: {
                    id: TurnItemId.make(`item:recon:${step}:${toolIdx}`),
                    threadId,
                    runId: run.id,
                    nodeId: captured.rootNodeId,
                    providerThreadId: captured.providerThread.id,
                    providerTurnId: turnId,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: toolIdx + 1,
                    status: "completed" as const,
                    title: `${toolName} file`,
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                    type: "dynamic_tool" as const,
                    toolName,
                    input: {},
                  },
                })),
                {
                  id: EventId.make(`event:recon-turn:${step}`),
                  type: "provider-turn.updated" as const,
                  threadId,
                  runId: run.id,
                  occurredAt: now,
                  payload: {
                    id: turnId,
                    providerThreadId: captured.providerThread.id,
                    nodeId: captured.rootNodeId,
                    runAttemptId: captured.attemptId,
                    nativeTurnRef: null,
                    ordinal: step + 1,
                    status,
                    startedAt: now,
                    completedAt: now,
                    tokenUsage: {
                      usedTokens: 2_000,
                      outputTokens: 2_000,
                      updatedAt: DateTime.formatIso(now),
                    },
                  },
                },
                {
                  id: EventId.make(`event:recon-run:${step}`),
                  type: "run.updated" as const,
                  threadId,
                  runId: run.id,
                  occurredAt: now,
                  payload: { ...run, status, completedAt: now },
                },
              ],
            });
          });

        // Turn 1: no prior recon reads -> no advisory.
        const turn1 = yield* dispatchTurn(0);
        assert.isFalse(turn1.captured.coordinatorInstructions?.includes("- Advisory:"));
        yield* finishTurnWithReads(
          0,
          turn1.run,
          turn1.captured,
          ["Read", "Grep", "Glob", "Read", "Grep"],
          "completed",
        );

        // Turn 2: 5 prior recon reads (<= 6 allowed) -> still silent.
        const turn2 = yield* dispatchTurn(1);
        assert.isFalse(turn2.captured.coordinatorInstructions?.includes("- Advisory:"));
        yield* finishTurnWithReads(1, turn2.run, turn2.captured, ["Glob"], "completed");

        // Turn 3: 6 cumulative prior recon reads (<= 6 allowed) -> still silent.
        const turn3 = yield* dispatchTurn(2);
        assert.isFalse(turn3.captured.coordinatorInstructions?.includes("- Advisory:"));
        yield* finishTurnWithReads(2, turn3.run, turn3.captured, ["Read"], "completed");

        // Turn 4: 7 cumulative prior recon reads (> 6 threshold) -> advisory fires even with low output tokens.
        const turn4 = yield* dispatchTurn(3);
        assert.include(
          turn4.captured.coordinatorInstructions ?? "",
          "- Advisory: this turn is already heavy in direct mode (7 recon reads, 2k output tokens).",
        );
        assert.equal(turn4.projection.thread.coordinatorMode?.advisoryState?.reconReads, 7);
        yield* finishTurnWithReads(3, turn4.run, turn4.captured, [], "completed");

        // Turn 5: no new recon reads -> suppressed.
        const turn5 = yield* dispatchTurn(4);
        assert.isFalse(turn5.captured.coordinatorInstructions?.includes("- Advisory:"));
        yield* finishTurnWithReads(4, turn5.run, turn5.captured, ["Read", "Grep"], "interrupted");

        // Turn 6: 2 additional recon reads from an interrupted run -> advisory fires again.
        const turn6 = yield* dispatchTurn(5);
        assert.include(
          turn6.captured.coordinatorInstructions ?? "",
          "- Advisory: this turn is already heavy in direct mode (9 recon reads, 2k output tokens).",
        );
        assert.equal(turn6.projection.thread.coordinatorMode?.advisoryState?.reconReads, 9);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "fires the 2-op PAYG stop advisory on newly created auto threads omitting activeRoute and tracks directExecutionOps",
    () => {
      const capturedTurns: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const instanceId = ProviderInstanceId.make("codex");
      const { modelSelection, layer } = makeCoordinatorTestLayer("advisory-payg-undefined-route", {
        supportsNativeCoordinatorInstructions: true,
        capturedTurns,
        providers: sampleProviders(instanceId),
        serverSettings: {
          coordinatorModelProfiles: {
            "codex:model-alpha": {
              providerInstanceId: instanceId,
              model: "model-alpha",
              tierClass: "premium",
              allowedRoles: ["plan", "execute"],
              reviewOnly: false,
              billingMode: "pay_as_you_go",
            },
          },
        },
      });

      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make("thread:advisory-payg-undefined-route");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-advisory-payg"),
          threadId,
          projectId: ProjectId.make("proj:advisory-payg"),
          title: "PAYG auto undefined activeRoute",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          // Deliberately omit activeRoute to match newly created web/MCP auto threads.
          coordinatorMode: {
            enabled: true,
            templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
            strategy: "auto",
          },
          branch: "main",
          worktreePath: NodeOS.tmpdir(),
          createdBy: "user",
          creationSource: "web",
        });

        const dispatchTurn = (step: number) =>
          Effect.gen(function* () {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`cmd:payg-step:${step}`),
              threadId,
              messageId: MessageId.make(`msg:payg-step:${step}`),
              text: `PAYG step ${step}`,
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            yield* drainWorker;
            const projection = yield* orchestrator.getThreadProjection(threadId);
            const run = projection.runs.at(-1)!;
            const captured = capturedTurns.find((turn) => turn.runId === run.id)!;
            return { projection, run, captured };
          });

        const turn1 = yield* dispatchTurn(0);
        assert.isFalse(turn1.captured.coordinatorInstructions?.includes("- Advisory"));
        const now = yield* DateTime.now;
        const turn1Id = ProviderTurnId.make("turn:payg-step:0");
        yield* sink.write({
          events: [
            {
              id: EventId.make("event:payg-read:0"),
              type: "turn-item.updated",
              threadId,
              runId: turn1.run.id,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("item:payg-read:0"),
                threadId,
                runId: turn1.run.id,
                nodeId: turn1.captured.rootNodeId,
                providerThreadId: turn1.captured.providerThread.id,
                providerTurnId: turn1Id,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "completed",
                title: "Read file",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "dynamic_tool",
                toolName: "Read",
                input: {},
              },
            },
            {
              id: EventId.make("event:payg-cmd:0"),
              type: "turn-item.updated",
              threadId,
              runId: turn1.run.id,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("item:payg-cmd:0"),
                threadId,
                runId: turn1.run.id,
                nodeId: turn1.captured.rootNodeId,
                providerThreadId: turn1.captured.providerThread.id,
                providerTurnId: turn1Id,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "completed",
                title: "Run tests",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "command_execution",
                input: "vp test run",
              },
            },
            {
              id: EventId.make("event:payg-turn:0"),
              type: "provider-turn.updated",
              threadId,
              runId: turn1.run.id,
              occurredAt: now,
              payload: {
                id: turn1Id,
                providerThreadId: turn1.captured.providerThread.id,
                nodeId: turn1.captured.rootNodeId,
                runAttemptId: turn1.captured.attemptId,
                nativeTurnRef: null,
                ordinal: 1,
                status: "completed",
                startedAt: now,
                completedAt: now,
                tokenUsage: {
                  usedTokens: 2_000,
                  outputTokens: 2_000,
                  updatedAt: DateTime.formatIso(now),
                },
              },
            },
            {
              id: EventId.make("event:payg-run:0"),
              type: "run.updated",
              threadId,
              runId: turn1.run.id,
              occurredAt: now,
              payload: { ...turn1.run, status: "completed", completedAt: now },
            },
          ],
        });

        // Turn 2: 1 recon read + 1 direct command op >= 2 PAYG threshold -> STOP advisory fires even with undefined activeRoute.
        const turn2 = yield* dispatchTurn(1);
        assert.include(
          turn2.captured.coordinatorInstructions ?? "",
          "Advisory (pay-as-you-go L0): STOP continuing in direct mode (1 recon reads, 1 direct shell/edit ops, 2k output tokens)",
        );
        assert.notInclude(turn2.captured.coordinatorInstructions ?? "", "pay-as-you-go/premium");
        assert.equal(turn2.projection.thread.coordinatorMode?.advisoryState?.reconReads, 1);
        assert.equal(turn2.projection.thread.coordinatorMode?.advisoryState?.directExecutionOps, 1);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "omits PAYG cost discipline and 2-op STOP advisory for subscription + premium L0 coordinators",
    () => {
      const capturedTurns: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const instanceId = ProviderInstanceId.make("codex");
      const { modelSelection, layer } = makeCoordinatorTestLayer("advisory-sub-premium", {
        supportsNativeCoordinatorInstructions: true,
        capturedTurns,
        providers: sampleProviders(instanceId),
        serverSettings: {
          coordinatorModelProfiles: {
            "codex:model-alpha": {
              providerInstanceId: instanceId,
              model: "model-alpha",
              tierClass: "premium",
              allowedRoles: ["plan", "execute"],
              reviewOnly: false,
              billingMode: "subscription",
            },
          },
        },
      });

      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make("thread:advisory-sub-premium");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-advisory-sub-premium"),
          threadId,
          projectId: ProjectId.make("proj:advisory-sub-premium"),
          title: "Subscription premium L0",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          coordinatorMode: {
            enabled: true,
            templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
            strategy: "auto",
          },
          branch: "main",
          worktreePath: NodeOS.tmpdir(),
          createdBy: "user",
          creationSource: "web",
        });

        const dispatchTurn = (step: number) =>
          Effect.gen(function* () {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`cmd:sub-premium-step:${step}`),
              threadId,
              messageId: MessageId.make(`msg:sub-premium-step:${step}`),
              text: `Sub premium step ${step}`,
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
            yield* drainWorker;
            const projection = yield* orchestrator.getThreadProjection(threadId);
            const run = projection.runs.at(-1)!;
            const captured = capturedTurns.find((turn) => turn.runId === run.id)!;
            return { projection, run, captured };
          });

        const turn1 = yield* dispatchTurn(0);
        assert.notInclude(
          turn1.captured.coordinatorInstructions ?? "",
          "Cost discipline (pay-as-you-go",
        );
        const now = yield* DateTime.now;
        const turn1Id = ProviderTurnId.make("turn:sub-premium-step:0");
        yield* sink.write({
          events: [
            {
              id: EventId.make("event:sub-premium-read:0"),
              type: "turn-item.updated",
              threadId,
              runId: turn1.run.id,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("item:sub-premium-read:0"),
                threadId,
                runId: turn1.run.id,
                nodeId: turn1.captured.rootNodeId,
                providerThreadId: turn1.captured.providerThread.id,
                providerTurnId: turn1Id,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "completed",
                title: "Read file",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "dynamic_tool",
                toolName: "Read",
                input: {},
              },
            },
            {
              id: EventId.make("event:sub-premium-cmd:0"),
              type: "turn-item.updated",
              threadId,
              runId: turn1.run.id,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("item:sub-premium-cmd:0"),
                threadId,
                runId: turn1.run.id,
                nodeId: turn1.captured.rootNodeId,
                providerThreadId: turn1.captured.providerThread.id,
                providerTurnId: turn1Id,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "completed",
                title: "Run tests",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "command_execution",
                input: "vp test run",
              },
            },
            {
              id: EventId.make("event:sub-premium-turn:0"),
              type: "provider-turn.updated",
              threadId,
              runId: turn1.run.id,
              occurredAt: now,
              payload: {
                id: turn1Id,
                providerThreadId: turn1.captured.providerThread.id,
                nodeId: turn1.captured.rootNodeId,
                runAttemptId: turn1.captured.attemptId,
                nativeTurnRef: null,
                ordinal: 1,
                status: "completed",
                startedAt: now,
                completedAt: now,
                tokenUsage: {
                  usedTokens: 2_000,
                  outputTokens: 2_000,
                  updatedAt: DateTime.formatIso(now),
                },
              },
            },
            {
              id: EventId.make("event:sub-premium-run:0"),
              type: "run.updated",
              threadId,
              runId: turn1.run.id,
              occurredAt: now,
              payload: { ...turn1.run, status: "completed", completedAt: now },
            },
          ],
        });

        // Turn 2: 2 direct ops on subscription + premium L0 stays well below the 6-op non-PAYG threshold.
        const turn2 = yield* dispatchTurn(1);
        assert.notInclude(
          turn2.captured.coordinatorInstructions ?? "",
          "Cost discipline (pay-as-you-go",
        );
        assert.notInclude(
          turn2.captured.coordinatorInstructions ?? "",
          "STOP continuing in direct",
        );
        assert.notInclude(turn2.captured.coordinatorInstructions ?? "", "- Advisory");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "injects dynamic inline coordinator instructions on L0 and opt-in L1 turns, stops when disabled, skips slash commands, and keeps default L1 subtasks direct",
    () => {
      const capturedTurns: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const instanceId = ProviderInstanceId.make("codex");
      const { modelSelection, layer } = makeCoordinatorTestLayer("coordinator-inline-injection", {
        capturedTurns,
        providers: sampleProviders(instanceId),
      });
      const existingWorktreePath = NodeOS.tmpdir();

      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const serverSettings = yield* ServerSettings.ServerSettingsService;
        const projectId = ProjectId.make("proj:coord-inline");
        const templateId = CoordinatorRoleTemplateId.make("tiered-team");

        yield* serverSettings.updateSettings({
          coordinatorRoleTemplates: {
            [templateId]: {
              name: "Tiered Team",
              description: "Coordinate L1/L2 dynamically.",
              mode: "code",
              tierModels: {
                L0: null,
                L1: { instanceId, model: "model-beta" },
                L2: { instanceId, model: "model-gamma" },
              },
              preferDelegation: true,
              delegationStrategy: "tiered",
              instructions: "Keep L0 focused on orchestration.",
            },
          },
        });

        // 1. Enabled L0 coordinator thread gets dynamic instructions both on turnInput and inline.
        const enabledThreadId = ThreadId.make("thread:coord-inline-on");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-inline-on"),
          threadId: enabledThreadId,
          projectId,
          title: "Inline L0 Enabled",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          coordinatorMode: { enabled: true, templateId },
          branch: "main",
          worktreePath: existingWorktreePath,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:turn-inline-on"),
          threadId: enabledThreadId,
          messageId: MessageId.make("msg:inline-on"),
          text: "Build feature X",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* drainWorker;

        assert.strictEqual(capturedTurns.length, 1);
        const firstTurn = capturedTurns[0]!;
        assert.isDefined(firstTurn.coordinatorInstructions);
        assert.include(
          firstTurn.coordinatorInstructions!,
          "## CoByte L0 Coordinator Mode (Tiered Team)",
        );
        assert.include(firstTurn.coordinatorInstructions!, "`codex/model-alpha` [root_thread]");
        assert.include(
          firstTurn.coordinatorInstructions!,
          "`codex/model-beta` [template_configured]",
        );
        assert.include(
          firstTurn.coordinatorInstructions!,
          "`codex/model-gamma` [template_configured]",
        );
        assert.include(firstTurn.message.text, "<cobyte_coordinator_instructions>");
        assert.include(firstTurn.message.text, "Build feature X");

        // 2. Disabled L0 thread receives zero coordinator instructions or inline wrapper.
        const disabledThreadId = ThreadId.make("thread:coord-inline-off");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-inline-off"),
          threadId: disabledThreadId,
          projectId,
          title: "Inline L0 Disabled",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          coordinatorMode: { enabled: true, templateId },
          branch: "main",
          worktreePath: existingWorktreePath,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "thread.coordinator-mode.set",
          commandId: CommandId.make("cmd:disable-inline"),
          threadId: disabledThreadId,
          coordinatorMode: { enabled: false, templateId },
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:turn-inline-off"),
          threadId: disabledThreadId,
          messageId: MessageId.make("msg:inline-off"),
          text: "Normal request",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* drainWorker;

        assert.strictEqual(capturedTurns.length, 2);
        const disabledTurn = capturedTurns[1]!;
        assert.isUndefined(disabledTurn.coordinatorInstructions);
        assert.strictEqual(disabledTurn.message.text, "Normal request");

        // 3. Slash command preserves leading "/" without inline coordinator wrapping.
        const slashThreadId = ThreadId.make("thread:coord-inline-slash");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-inline-slash"),
          threadId: slashThreadId,
          projectId,
          title: "Inline L0 Slash",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          coordinatorMode: { enabled: true, templateId },
          branch: "main",
          worktreePath: existingWorktreePath,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:turn-inline-slash"),
          threadId: slashThreadId,
          messageId: MessageId.make("msg:inline-slash"),
          text: "/review src/index.ts",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* drainWorker;

        assert.strictEqual(capturedTurns.length, 3);
        const slashTurn = capturedTurns[2]!;
        assert.isDefined(slashTurn.coordinatorInstructions);
        assert.strictEqual(slashTurn.message.text, "/review src/index.ts");

        // 4. Default L1 subtask under an active L0 coordinator gets no coordinator instructions.
        const sink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const l0BaseThread = yield* projectionStore.getThread(enabledThreadId);
        const now = yield* DateTime.now;
        const l1SubtaskId = ThreadId.make("thread:coord-inline-l1");
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:seed-inline-l1"),
              type: "thread.created",
              threadId: l1SubtaskId,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                ...l0BaseThread,
                id: l1SubtaskId,
                title: "L1 Subtask",
                coordinatorMode: undefined,
                lineage: {
                  parentThreadId: enabledThreadId,
                  relationshipToParent: "subtask",
                  rootThreadId: enabledThreadId,
                },
              },
            },
          ],
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:turn-inline-l1"),
          threadId: l1SubtaskId,
          messageId: MessageId.make("msg:inline-l1"),
          text: "Execute subtask work",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* drainWorker;

        assert.strictEqual(capturedTurns.length, 4);
        const l1Turn = capturedTurns[3]!;
        assert.isUndefined(l1Turn.coordinatorInstructions);
        assert.strictEqual(l1Turn.message.text, "Execute subtask work");

        // 5. Opt-in L1 sub-coordinator receives L1 instructions tailored to its template mode.
        const l1SubCoordId = ThreadId.make("thread:coord-inline-l1-subcoord");
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:seed-inline-l1-subcoord"),
              type: "thread.created",
              threadId: l1SubCoordId,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                ...l0BaseThread,
                id: l1SubCoordId,
                title: "L1 Story Lead",
                coordinatorMode: undefined,
                lineage: {
                  parentThreadId: enabledThreadId,
                  relationshipToParent: "subtask",
                  rootThreadId: enabledThreadId,
                },
              },
            },
          ],
        });
        yield* orchestrator.dispatch({
          type: "thread.coordinator-mode.set",
          commandId: CommandId.make("cmd:enable-inline-l1-subcoord"),
          threadId: l1SubCoordId,
          coordinatorMode: {
            enabled: true,
            templateId: GENERAL_BATCH_COORDINATOR_ROLE_TEMPLATE_ID,
            tierModelOverrides: {
              L2: { instanceId, model: "model-gamma" },
            },
          },
        });
        const persistedL1SubCoord = yield* projectionStore.getThread(l1SubCoordId);
        assert.strictEqual(persistedL1SubCoord.coordinatorMode?.enabled, true);
        assert.strictEqual(
          persistedL1SubCoord.coordinatorMode?.templateId,
          GENERAL_BATCH_COORDINATOR_ROLE_TEMPLATE_ID,
        );
        assert.strictEqual(persistedL1SubCoord.coordinatorMode?.strategy, undefined);
        assert.strictEqual(persistedL1SubCoord.coordinatorMode?.activeRoute, "background_split");
        assert.deepStrictEqual(persistedL1SubCoord.coordinatorMode?.tierModelOverrides, {
          L2: { instanceId, model: "model-gamma" },
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:turn-inline-l1-subcoord"),
          threadId: l1SubCoordId,
          messageId: MessageId.make("msg:inline-l1-subcoord"),
          text: "Produce Episode 1 scenes",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* drainWorker;

        assert.strictEqual(capturedTurns.length, 5);
        const l1SubCoordTurn = capturedTurns[4]!;
        assert.isDefined(l1SubCoordTurn.coordinatorInstructions);
        // Legacy `general-batch` falls back cleanly to the single built-in `default` template.
        assert.include(
          l1SubCoordTurn.coordinatorInstructions!,
          "## CoByte L1 Sub-Coordinator Mode (Default Coordinator)",
        );
        assert.include(
          l1SubCoordTurn.coordinatorInstructions!,
          "requested template `general-batch` was unavailable; using `default`",
        );
        assert.include(
          l1SubCoordTurn.coordinatorInstructions!,
          "- L2 (worker): `codex/model-gamma` [thread_override]",
        );
        assert.notInclude(l1SubCoordTurn.coordinatorInstructions!, "escalationRequestId");
        assert.notInclude(l1SubCoordTurn.coordinatorInstructions!, "L0 (coordinator)");
        assert.include(l1SubCoordTurn.message.text, "<cobyte_coordinator_instructions>");
        assert.include(l1SubCoordTurn.message.text, "Produce Episode 1 scenes");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "delivers coordinatorInstructions natively for Codex-style sessions without duplicating inline text and maps into buildCodexTurnStartParams",
    () => {
      const capturedTurns: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const instanceId = ProviderInstanceId.make("codex");
      const { modelSelection, layer } = makeCoordinatorTestLayer("coordinator-native-injection", {
        supportsNativeCoordinatorInstructions: true,
        capturedTurns,
        providers: sampleProviders(instanceId),
      });
      const existingWorktreePath = NodeOS.tmpdir();

      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projectId = ProjectId.make("proj:coord-native");
        const threadId = ThreadId.make("thread:coord-native-l0");

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-native-l0"),
          threadId,
          projectId,
          title: "Native Codex L0",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          coordinatorMode: {
            enabled: true,
            templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
          },
          branch: "main",
          worktreePath: existingWorktreePath,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:turn-native-l0"),
          threadId,
          messageId: MessageId.make("msg:native-l0"),
          text: "Plan and delegate work",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* drainWorker;

        assert.strictEqual(capturedTurns.length, 1);
        const turn = capturedTurns[0]!;
        assert.isDefined(turn.coordinatorInstructions);
        assert.strictEqual(turn.message.text, "Plan and delegate work");

        const withMcp = yield* buildCodexTurnStartParams({
          nativeThreadId: "native:thread:coord-native-l0",
          codexInput: [{ type: "text", text: turn.message.text, text_elements: [] }],
          runtimePolicy: {
            cwd: existingWorktreePath,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
          modelSelection,
          hasCoByteMcp: true,
          coordinatorInstructions: turn.coordinatorInstructions,
        });
        const withoutMcp = yield* buildCodexTurnStartParams({
          nativeThreadId: "native:thread:coord-native-l0",
          codexInput: [{ type: "text", text: turn.message.text, text_elements: [] }],
          runtimePolicy: {
            cwd: existingWorktreePath,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
          modelSelection,
          hasCoByteMcp: false,
          coordinatorInstructions: turn.coordinatorInstructions,
        });

        for (const params of [withMcp, withoutMcp]) {
          const entry = params.additionalContext?.cobyte_coordinator;
          assert.isDefined(entry);
          assert.strictEqual(entry!.kind, "application");
          assert.include(entry!.value, "## CoByte L0 Coordinator Mode");
          assert.isAtMost(
            Buffer.byteLength(entry!.value, "utf8"),
            CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
          );
        }
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "does not let delegated_task children inherit coordinatorMode or receive L1 sub-coordinator instructions by default",
    () => {
      const capturedTurns: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const instanceId = ProviderInstanceId.make("codex");
      const { modelSelection, layer } = makeCoordinatorTestLayer(
        "coordinator-delegated-no-inherit",
        {
          capturedTurns,
          providers: sampleProviders(instanceId),
        },
      );
      const existingWorktreePath = NodeOS.tmpdir();

      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const projectId = ProjectId.make("proj:coord-delegated-no-inherit");
        const l0Id = ThreadId.make("thread:coord-delegated-l0");

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-delegated-l0"),
          threadId: l0Id,
          projectId,
          title: "L0 Coordinator Root",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          coordinatorMode: {
            enabled: true,
            templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
            tierModelOverrides: {
              L1: { instanceId, model: "model-beta" },
              L2: { instanceId, model: "model-gamma" },
            },
          },
          branch: "main",
          worktreePath: existingWorktreePath,
          createdBy: "user",
          creationSource: "web",
        });

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:start-delegated-l0"),
          threadId: l0Id,
          messageId: MessageId.make("msg:delegated-l0"),
          text: "Split this feature into implementation and review",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* drainWorker;

        const l0Projection = yield* projectionStore.getThreadProjection(l0Id);
        const l0Run = l0Projection.runs[0]!;
        assert.isNotNull(l0Run.rootNodeId);

        const delegatedResult = yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("cmd:delegate-l1-from-l0"),
          parentThreadId: l0Id,
          parentRunId: l0Run.id,
          parentNodeId: l0Run.rootNodeId!,
          task: "Implement the feature directly",
          title: "L1 Implementer",
          modelSelection: { instanceId, model: "model-beta" },
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* drainWorker;

        const subagentEvent = delegatedResult.storedEvents.find(
          (stored) =>
            stored.event.type === "subagent.updated" && stored.event.payload.origin === "app_owned",
        );
        assert.isDefined(subagentEvent);
        const childThreadId =
          subagentEvent?.event.type === "subagent.updated"
            ? subagentEvent.event.payload.childThreadId
            : null;
        assert.isNotNull(childThreadId);

        const childThread = yield* projectionStore.getThread(childThreadId!);
        assert.isUndefined(childThread.coordinatorMode);

        assert.strictEqual(capturedTurns.length, 2);
        const l0Turn = capturedTurns[0]!;
        const childTurn = capturedTurns[1]!;
        assert.isDefined(l0Turn.coordinatorInstructions);
        assert.isUndefined(childTurn.coordinatorInstructions);
        assert.include(childTurn.message.text, "Implement the feature directly");
        assert.notInclude(childTurn.message.text, "<cobyte_coordinator_instructions>");
        assert.notInclude(childTurn.message.text, "Sub-Coordinator Mode");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "injects pay-as-you-go anti-fragmentation rules into L0 coordinator instructions when the main model profile is pay_as_you_go",
    () => {
      const capturedTurns: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const instanceId = ProviderInstanceId.make("codex");
      const { modelSelection, layer } = makeCoordinatorTestLayer("coordinator-payg-rules", {
        capturedTurns,
        providers: sampleProviders(instanceId),
        serverSettings: {
          coordinatorModelProfiles: {
            "codex/model-alpha": {
              providerInstanceId: instanceId,
              model: "model-alpha",
              tierClass: "premium",
              allowedRoles: ["plan", "execute"],
              reviewOnly: false,
              billingMode: "pay_as_you_go",
            },
          },
        },
      });

      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projectId = ProjectId.make("proj:coord-payg");
        const threadId = ThreadId.make("thread:coord-payg-l0");

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-payg-l0"),
          threadId,
          projectId,
          title: "PAYG L0 Coordinator",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          coordinatorMode: {
            enabled: true,
            templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
            tierModelOverrides: {
              L1: { instanceId, model: "model-beta" },
              L2: { instanceId, model: "model-gamma" },
            },
          },
          branch: "main",
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:start-payg-l0"),
          threadId,
          messageId: MessageId.make("msg:payg-l0"),
          text: "Investigate and implement the feature cleanly",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* drainWorker;

        assert.strictEqual(capturedTurns.length, 1);
        const turn = capturedTurns[0]!;
        assert.isDefined(turn.coordinatorInstructions);
        assert.include(turn.coordinatorInstructions!, "Cost discipline (pay-as-you-go L0");
        assert.notInclude(turn.coordinatorInstructions!, "pay-as-you-go/premium");
        assert.include(turn.coordinatorInstructions!, "1 L2 recon subtask");
        assert.include(turn.coordinatorInstructions!, "<=8000 chars");
        assert.include(turn.coordinatorInstructions!, "<=80 lines");
        assert.include(turn.coordinatorInstructions!, "No L0 ops loops");
        assert.include(turn.message.text, "<cobyte_coordinator_instructions>");
        assert.include(turn.message.text, "Cost discipline (pay-as-you-go L0");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "guards omit-target delegation under default template from inheriting a pay_as_you_go parent while honoring explicit targets",
    () =>
      Effect.gen(function* () {
        const fableId = ProviderInstanceId.make("claudeAgent_fable");
        const antigravityId = ProviderInstanceId.make("antigravity_sub");
        const codexId = ProviderInstanceId.make("codex_sub");
        const fableSelection = { instanceId: fableId, model: "claude-fable-5-2" };

        const providers: ReadonlyArray<ServerProvider> = [
          {
            ...sampleProviders(fableId)[0]!,
            instanceId: fableId,
            driver: ProviderDriverKind.make("claudeAgent"),
            models: [
              {
                slug: "claude-fable-5-2",
                name: "Claude Fable 5.2",
                isCustom: false,
                capabilities: null,
              },
            ],
          },
          {
            ...sampleProviders(codexId)[0]!,
            instanceId: codexId,
            driver: ProviderDriverKind.make("codex"),
            models: [
              {
                slug: "gpt-sub-std",
                name: "GPT Sub Standard",
                isCustom: false,
                capabilities: null,
              },
            ],
          },
          {
            ...sampleProviders(antigravityId)[0]!,
            instanceId: antigravityId,
            driver: ProviderDriverKind.make("antigravity"),
            models: [
              {
                slug: "gemini-sub-eco",
                name: "Gemini Sub Economy",
                isCustom: false,
                capabilities: null,
              },
            ],
          },
        ];

        const settingsService = yield* ServerSettings.ServerSettingsService;
        const settings = yield* settingsService.getSettings;

        // Omitting target under default template (L1/L2 unset -> follow_current) routes away from pay_as_you_go.
        const guarded = resolveCoordinatorDelegationTarget({
          coordinatorMode: {
            enabled: true,
            templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
            strategy: "auto",
          },
          settings,
          providers,
          projectId: null,
          rootModelSelection: fableSelection,
          callerTier: "L0",
          orchestrationCapableInstanceIds: new Set([fableId, codexId, antigravityId]),
        });
        assert.isTrue(guarded.ok);
        if (guarded.ok && guarded.mode === "coordinator_resolved") {
          assert.deepStrictEqual(guarded.modelSelection, {
            instanceId: antigravityId,
            model: "gemini-sub-eco",
          });
          assert.isTrue(guarded.fallbackUsed);
          assert.include(guarded.fallbackReason ?? "", "pay-as-you-go");
        }

        // Explicit tier override (or explicit caller target) is still honored.
        const explicitOverride = resolveCoordinatorDelegationTarget({
          coordinatorMode: {
            enabled: true,
            templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
            strategy: "auto",
            tierModelOverrides: { L1: fableSelection },
          },
          settings,
          providers,
          projectId: null,
          rootModelSelection: fableSelection,
          callerTier: "L0",
          orchestrationCapableInstanceIds: new Set([fableId, codexId, antigravityId]),
        });
        assert.isTrue(explicitOverride.ok);
        if (explicitOverride.ok && explicitOverride.mode === "coordinator_resolved") {
          assert.deepStrictEqual(explicitOverride.modelSelection, fableSelection);
          assert.isFalse(explicitOverride.fallbackUsed);
        }
      }).pipe(
        Effect.provide(
          ServerSettings.layerTest({
            coordinatorModelProfiles: {
              "claudeAgent_fable:claude-fable-5-2": {
                providerInstanceId: ProviderInstanceId.make("claudeAgent_fable"),
                model: "claude-fable-5-2",
                tierClass: "premium",
                allowedRoles: ["plan", "execute"],
                reviewOnly: false,
                billingMode: "pay_as_you_go",
              },
              "codex_sub:gpt-sub-std": {
                providerInstanceId: ProviderInstanceId.make("codex_sub"),
                model: "gpt-sub-std",
                tierClass: "standard",
                allowedRoles: ["execute"],
                reviewOnly: false,
                billingMode: "subscription",
              },
              "antigravity_sub:gemini-sub-eco": {
                providerInstanceId: ProviderInstanceId.make("antigravity_sub"),
                model: "gemini-sub-eco",
                tierClass: "economy",
                allowedRoles: ["execute"],
                reviewOnly: false,
                billingMode: "subscription",
              },
            },
          }).pipe(Layer.orDie),
        ),
      ),
  );

  it.effect(
    "fails over a delegated child run on runtime usage_limit to fallback model while never silently swapping an L0 root thread",
    () => {
      const capturedTurns: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const instanceId = ProviderInstanceId.make("codex");
      const { modelSelection, layer } = makeCoordinatorTestLayer("coordinator-runtime-failover", {
        capturedTurns,
        providers: sampleProviders(instanceId),
        serverSettings: {
          fallbackModelSelection: { instanceId, model: "model-gamma" },
        },
      });
      const existingWorktreePath = NodeOS.tmpdir();

      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const projectId = ProjectId.make("proj:coord-runtime-failover");
        const l0Id = ThreadId.make("thread:coord-runtime-failover-l0");

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-failover-l0"),
          threadId: l0Id,
          projectId,
          title: "L0 Failover Root",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          coordinatorMode: {
            enabled: true,
            templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
            strategy: "auto",
            tierModelOverrides: {
              L1: { instanceId, model: "model-beta" },
            },
          },
          branch: "main",
          worktreePath: existingWorktreePath,
          createdBy: "user",
          creationSource: "web",
        });

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:start-failover-l0"),
          threadId: l0Id,
          messageId: MessageId.make("msg:failover-l0"),
          text: "Delegate an implementation subtask",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* drainWorker;

        const l0Projection = yield* projectionStore.getThreadProjection(l0Id);
        const l0Run = l0Projection.runs[0]!;
        const delegatedResult = yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("cmd:delegate-failover-child"),
          parentThreadId: l0Id,
          parentRunId: l0Run.id,
          parentNodeId: l0Run.rootNodeId!,
          task: "Implement module Y cleanly",
          title: "L1 Module Y",
          modelSelection: { instanceId, model: "model-beta" },
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* drainWorker;

        const subagentEvent = delegatedResult.storedEvents.find(
          (stored) =>
            stored.event.type === "subagent.updated" && stored.event.payload.origin === "app_owned",
        );
        const childThreadId =
          subagentEvent?.event.type === "subagent.updated"
            ? subagentEvent.event.payload.childThreadId
            : null;
        assert.isNotNull(childThreadId);

        // Simulate child run failing with runtime HTTP 429 / usage_limit.
        const childBefore = yield* projectionStore.getThreadProjection(childThreadId!);
        const childRun = childBefore.runs[0]!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:child-quota-error-item"),
              type: "turn-item.updated",
              threadId: childThreadId!,
              runId: childRun.id,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("item:child-quota-error"),
                threadId: childThreadId!,
                runId: childRun.id,
                nodeId: childRun.rootNodeId,
                providerThreadId: childBefore.providerThreads[0]?.id ?? null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                type: "error",
                status: "failed",
                title: "Quota exhausted",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                failure: {
                  class: "usage_limit",
                  message: "HTTP 429 Too Many Requests: quota exhausted",
                  code: "429",
                  retryable: false,
                },
              },
            },
            {
              id: EventId.make("ev:child-quota-run-failed"),
              type: "run.updated",
              threadId: childThreadId!,
              runId: childRun.id,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                ...childRun,
                status: "failed",
                completedAt: now,
              },
            },
          ],
        });

        // Await the failover run.created event emitted by Orchestrator's eventSink reaction fiber.
        yield* sink
          .stream({ afterSequence: 0, threadId: childThreadId!, eventType: "run.created" })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.created" && stored.event.payload.id !== childRun.id,
            ),
            Stream.runHead,
          );
        yield* drainWorker;

        const childAfter = yield* projectionStore.getThreadProjection(childThreadId!);
        assert.strictEqual(childAfter.runs.length, 2);
        const failoverRun = childAfter.runs[1]!;
        assert.deepStrictEqual(failoverRun.modelSelection, { instanceId, model: "model-gamma" });
        assert.strictEqual(failoverRun.fallbackUsed, true);
        assert.include(failoverRun.fallbackReason ?? "", "⚠️ Primary model codex/model-beta");
        assert.include(failoverRun.fallbackReason ?? "", "codex/model-gamma");
        assert.strictEqual(failoverRun.delegatedTaskId, childRun.delegatedTaskId);

        // Now simulate the L0 root thread hitting usage_limit: MUST NOT silently swap models!
        const l0Before = yield* projectionStore.getThreadProjection(l0Id);
        const l0InitialRuns = l0Before.runs.length;
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:l0-quota-error-item"),
              type: "turn-item.updated",
              threadId: l0Id,
              runId: l0Run.id,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("item:l0-quota-error"),
                threadId: l0Id,
                runId: l0Run.id,
                nodeId: l0Run.rootNodeId,
                providerThreadId: l0Before.providerThreads[0]?.id ?? null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                type: "error",
                status: "failed",
                title: "Quota exhausted",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                failure: {
                  class: "usage_limit",
                  message: "HTTP 429 Too Many Requests: quota exhausted",
                  code: "429",
                  retryable: false,
                },
              },
            },
            {
              id: EventId.make("ev:l0-quota-run-failed"),
              type: "run.updated",
              threadId: l0Id,
              runId: l0Run.id,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                ...l0Run,
                status: "failed",
                completedAt: now,
              },
            },
          ],
        });
        yield* drainWorker;
        const l0After = yield* projectionStore.getThreadProjection(l0Id);
        assert.strictEqual(
          l0After.runs.length,
          l0InitialRuns,
          "L0 root thread must stop and report error rather than silently swapping models",
        );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "skips a fallback provider disabled for the thread project during runtime usage_limit failover",
    () => {
      const capturedTurns: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const instanceId = ProviderInstanceId.make("codex");
      const fallbackProviderId = ProviderInstanceId.make("claudeAgent");
      const projectId = ProjectId.make("proj:coord-project-disabled-fallback");
      const { modelSelection, layer } = makeCoordinatorTestLayer(
        "coordinator-project-disabled-fallback",
        {
          capturedTurns,
          extraAdapterInstanceIds: [fallbackProviderId],
          providers: [...sampleProviders(instanceId), ...sampleProviders(fallbackProviderId)],
          serverSettings: {
            fallbackModelSelection: { instanceId: fallbackProviderId, model: "model-gamma" },
            projectSettingsOverrides: {
              [projectId]: {
                providerInstances: {
                  [fallbackProviderId]: { enabled: false },
                },
              },
            },
          },
        },
      );
      const existingWorktreePath = NodeOS.tmpdir();

      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const l0Id = ThreadId.make("thread:coord-proj-disabled-l0");

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-proj-disabled-l0"),
          threadId: l0Id,
          projectId,
          title: "L0 Project-Scoped Failover",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          coordinatorMode: {
            enabled: true,
            templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
            strategy: "auto",
            tierModelOverrides: {
              L1: { instanceId, model: "model-beta" },
            },
          },
          branch: "main",
          worktreePath: existingWorktreePath,
          createdBy: "user",
          creationSource: "web",
        });

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:start-proj-disabled-l0"),
          threadId: l0Id,
          messageId: MessageId.make("msg:proj-disabled-l0"),
          text: "Delegate work with project-disabled fallback provider",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* drainWorker;

        const l0Projection = yield* projectionStore.getThreadProjection(l0Id);
        const l0Run = l0Projection.runs[0]!;
        const delegatedResult = yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("cmd:delegate-proj-disabled-child"),
          parentThreadId: l0Id,
          parentRunId: l0Run.id,
          parentNodeId: l0Run.rootNodeId!,
          task: "Implement module Z",
          title: "L1 Module Z",
          modelSelection: { instanceId, model: "model-beta" },
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* drainWorker;

        const subagentEvent = delegatedResult.storedEvents.find(
          (stored) =>
            stored.event.type === "subagent.updated" && stored.event.payload.origin === "app_owned",
        );
        const childThreadId =
          subagentEvent?.event.type === "subagent.updated"
            ? subagentEvent.event.payload.childThreadId
            : null;
        assert.isNotNull(childThreadId);

        const childBefore = yield* projectionStore.getThreadProjection(childThreadId!);
        const childRun = childBefore.runs[0]!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:proj-disabled-quota-item"),
              type: "turn-item.updated",
              threadId: childThreadId!,
              runId: childRun.id,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("item:proj-disabled-quota-error"),
                threadId: childThreadId!,
                runId: childRun.id,
                nodeId: childRun.rootNodeId,
                providerThreadId: childBefore.providerThreads[0]?.id ?? null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                type: "error",
                status: "failed",
                title: "Quota exhausted",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                failure: {
                  class: "usage_limit",
                  message: "HTTP 429 Too Many Requests: quota exhausted",
                  code: "429",
                  retryable: false,
                },
              },
            },
            {
              id: EventId.make("ev:proj-disabled-run-failed"),
              type: "run.updated",
              threadId: childThreadId!,
              runId: childRun.id,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                ...childRun,
                status: "failed",
                completedAt: now,
              },
            },
          ],
        });

        yield* sink
          .stream({ afterSequence: 0, threadId: childThreadId!, eventType: "run.created" })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.created" && stored.event.payload.id !== childRun.id,
            ),
            Stream.runHead,
          );
        yield* drainWorker;

        const childAfter = yield* projectionStore.getThreadProjection(childThreadId!);
        assert.strictEqual(childAfter.runs.length, 2);
        const failoverRun = childAfter.runs[1]!;
        // Must skip project-disabled claudeAgent/model-gamma and fall through to L0 (codex/model-alpha).
        assert.deepStrictEqual(failoverRun.modelSelection, { instanceId, model: "model-alpha" });
        assert.strictEqual(failoverRun.fallbackUsed, true);
        assert.include(failoverRun.fallbackReason ?? "", "codex/model-alpha");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "fails over a delegated child on HTTP 402 insufficient balance, skips other models on the depleted instance, and clears depletion on success",
    () => {
      const capturedTurns: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const codexInstanceId = ProviderInstanceId.make("codex");
      const fableInstanceId = ProviderInstanceId.make("claudeAgent_fableai");
      const clearedDepletion = Deferred.makeUnsafe<void>();
      const baseDepletionStore = makeRuntimeQuotaDepletionStore();
      const depletionStore: RuntimeQuotaDepletionStore = {
        ...baseDepletionStore,
        clearDepleted: (providerInstanceId) => {
          baseDepletionStore.clearDepleted(providerInstanceId);
          if (providerInstanceId === fableInstanceId) {
            Deferred.doneUnsafe(clearedDepletion, Exit.void);
          }
        },
      };
      const providers: ReadonlyArray<ServerProvider> = [
        ...sampleProviders(codexInstanceId),
        {
          driver: ProviderDriverKind.make("claudeAgent"),
          instanceId: fableInstanceId,
          displayName: "FableAI Claude",
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-12-08T00:00:00.000Z",
          models: [
            {
              slug: "claude-sonnet-4-6",
              name: "Claude Sonnet 4.6",
              isCustom: false,
              capabilities: null,
            },
            {
              slug: "claude-haiku-4-5",
              name: "Claude Haiku 4.5",
              isCustom: false,
              capabilities: null,
            },
          ],
          slashCommands: [],
          skills: [],
        },
      ];
      const { modelSelection, layer } = makeCoordinatorTestLayer("coordinator-402-child-failover", {
        capturedTurns,
        providers,
        extraAdapterInstanceIds: [fableInstanceId],
        serverSettings: {
          // Fallback points to another model on the same FableAI instance; 402 must skip it and jump to L0 (codex).
          fallbackModelSelection: { instanceId: fableInstanceId, model: "claude-haiku-4-5" },
        },
      });
      const existingWorktreePath = NodeOS.tmpdir();
      const isolatedLayer = layer.pipe(
        Layer.provide(Layer.succeed(RuntimeQuotaDepletionGuard, depletionStore)),
      );

      return Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const projectId = ProjectId.make("proj:coord-402-child-failover");
        const l0Id = ThreadId.make("thread:coord-402-child-l0");

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd:create-402-l0"),
          threadId: l0Id,
          projectId,
          title: "L0 402 Failover Root",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          coordinatorMode: {
            enabled: true,
            templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
            strategy: "auto",
            tierModelOverrides: {
              L1: { instanceId: fableInstanceId, model: "claude-sonnet-4-6" },
            },
          },
          branch: "main",
          worktreePath: existingWorktreePath,
          createdBy: "user",
          creationSource: "web",
        });

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("cmd:start-402-l0"),
          threadId: l0Id,
          messageId: MessageId.make("msg:402-l0"),
          text: "Delegate a task to FableAI",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* drainWorker;

        const l0Projection = yield* projectionStore.getThreadProjection(l0Id);
        const l0Run = l0Projection.runs[0]!;
        const delegatedResult = yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("cmd:delegate-402-child"),
          parentThreadId: l0Id,
          parentRunId: l0Run.id,
          parentNodeId: l0Run.rootNodeId!,
          task: "Analyze billing error",
          title: "L1 FableAI Child",
          modelSelection: { instanceId: fableInstanceId, model: "claude-sonnet-4-6" },
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* drainWorker;

        const subagentEvent = delegatedResult.storedEvents.find(
          (stored) =>
            stored.event.type === "subagent.updated" && stored.event.payload.origin === "app_owned",
        );
        const childThreadId =
          subagentEvent?.event.type === "subagent.updated"
            ? subagentEvent.event.payload.childThreadId
            : null;
        assert.isNotNull(childThreadId);

        const childBefore = yield* projectionStore.getThreadProjection(childThreadId!);
        const childRun = childBefore.runs[0]!;
        const now = yield* DateTime.now;
        const balanceError =
          "API Error: 402 Insufficient balance ($0.0169 available). Redeem a coupon at https://fableaiapi.com/dashboard/balance";
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:child-402-error-item"),
              type: "turn-item.updated",
              threadId: childThreadId!,
              runId: childRun.id,
              providerInstanceId: fableInstanceId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("item:child-402-error"),
                threadId: childThreadId!,
                runId: childRun.id,
                nodeId: childRun.rootNodeId,
                providerThreadId: childBefore.providerThreads[0]?.id ?? null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                type: "error",
                status: "failed",
                title: "Insufficient balance",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                failure: {
                  class: "usage_limit",
                  message: balanceError,
                  code: "api_error_402",
                  retryable: false,
                },
              },
            },
            {
              id: EventId.make("ev:child-402-run-failed"),
              type: "run.updated",
              threadId: childThreadId!,
              runId: childRun.id,
              providerInstanceId: fableInstanceId,
              occurredAt: now,
              payload: {
                ...childRun,
                status: "failed",
                completedAt: now,
              },
            },
          ],
        });

        yield* sink
          .stream({ afterSequence: 0, threadId: childThreadId!, eventType: "run.created" })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.created" && stored.event.payload.id !== childRun.id,
            ),
            Stream.runHead,
          );
        yield* drainWorker;

        const childAfter = yield* projectionStore.getThreadProjection(childThreadId!);
        assert.strictEqual(childAfter.runs.length, 2);
        const failoverRun = childAfter.runs[1]!;
        assert.deepStrictEqual(failoverRun.modelSelection, {
          instanceId: codexInstanceId,
          model: "model-alpha",
        });
        assert.strictEqual(failoverRun.fallbackUsed, true);
        assert.include(failoverRun.fallbackReason ?? "", "Insufficient balance");
        assert.isDefined(depletionStore.getDepleted(fableInstanceId));

        // A subsequent completed run on claudeAgent_fableai clears its runtime depletion entry immediately.
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:fable-recovered-completed"),
              type: "run.updated",
              threadId: childThreadId!,
              runId: childRun.id,
              providerInstanceId: fableInstanceId,
              occurredAt: now,
              payload: {
                ...childRun,
                status: "completed",
                completedAt: now,
              },
            },
          ],
        });
        yield* Deferred.await(clearedDepletion);
        assert.isUndefined(depletionStore.getDepleted(fableInstanceId));
      }).pipe(Effect.provide(isolatedLayer));
    },
  );
});
