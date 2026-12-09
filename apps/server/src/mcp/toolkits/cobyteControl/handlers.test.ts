import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_COORDINATOR_REVIEW_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2Subagent,
  type ServerProvider,
  type ServerSettings,
  type ThreadCoordinatorMode,
} from "@cobyte/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as HostControlService from "../../../plugins/HostControlService.ts";
import * as PluginControlPlane from "../../../plugins/PluginControlPlane.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as CoByteControlHandlers from "./handlers.ts";
import { CoByteControlToolkit } from "./tools.ts";

const ROOT_THREAD_ID = ThreadId.make("thread:l0-root");
const L1_THREAD_ID = ThreadId.make("thread:l1-branch");
const REVIEW_CHILD_THREAD_ID = ThreadId.make("thread:l2-deep-review");
const L1_RUN_ID = RunId.make("run:l1-active");
const L1_ROOT_NODE_ID = NodeId.make("node:l1-root");
const REVIEW_SUBAGENT_ID = NodeId.make("node:l2-review-sub");
const REVIEWER_INSTANCE_ID = ProviderInstanceId.make("claude-reviewer");

const makeL1Thread = (): OrchestrationV2AppThread =>
  ({
    id: L1_THREAD_ID,
    projectId: ProjectId.make("project:test"),
    title: "L1 branch sub-coordinator",
    lineage: {
      rootThreadId: ROOT_THREAD_ID,
      parentThreadId: ROOT_THREAD_ID,
      relationshipToParent: "subtask",
    },
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    createdAt: DateTime.makeUnsafe("2026-12-02T10:00:00.000Z"),
    coordinatorMode: {
      enabled: true,
      templateId: "default" as never,
      strategy: "split_and_relay",
      activeTaskId: "task:l1-branch-1",
      reviewReceipts: [
        {
          reviewId: "rev:l1-deep-1",
          taskId: "task:l1-branch-1",
          kind: "delivery",
          mode: "deep",
          artifactVersion: "sha256:branch-v1",
          status: "pending",
          providerInstanceId: REVIEWER_INSTANCE_ID,
          model: "claude-opus-4-6",
          reviewRunId: REVIEW_SUBAGENT_ID,
          childThreadId: REVIEW_CHILD_THREAD_ID,
          provenanceSource: "host_deep_review_dispatch",
          resolvedBinding: { instanceId: REVIEWER_INSTANCE_ID, model: "claude-opus-4-6" },
          createdAt: IsoDateTime.make("2026-12-02T10:01:00.000Z"),
        },
      ],
    },
  }) as unknown as OrchestrationV2AppThread;

const makeL1Run = (): OrchestrationV2Run =>
  ({
    id: L1_RUN_ID,
    ordinal: 1,
    status: "running",
    rootNodeId: L1_ROOT_NODE_ID,
    coordinatorTaskId: "task:l1-branch-1",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    requestedAt: DateTime.makeUnsafe("2026-12-02T10:00:00.000Z"),
    startedAt: DateTime.makeUnsafe("2026-12-02T10:00:00.000Z"),
    completedAt: null,
  }) as unknown as OrchestrationV2Run;

const makeCompletedDeepReviewSubagent = (): OrchestrationV2Subagent =>
  ({
    id: REVIEW_SUBAGENT_ID,
    childThreadId: REVIEW_CHILD_THREAD_ID,
    status: "completed",
    coordinatorStepKind: "review_delivery",
    coordinatorTaskId: "task:l1-branch-1",
    providerInstanceId: REVIEWER_INSTANCE_ID,
    model: "claude-opus-4-6",
    executedModel: "claude-opus-4-6",
    result: JSON.stringify({
      verdict: "pass",
      summary: "Branch diff verified cleanly.",
      findings: [],
      covered_criteria: ["unit tests"],
      limitations: [],
      inspected_dependencies: [],
      next_action: "Report pass to L0.",
    }),
  }) as unknown as OrchestrationV2Subagent;

const makeLayer = (dispatchedCommands: Array<unknown>) => {
  const l1Thread = makeL1Thread();
  const l1Run = makeL1Run();
  const deepSubagent = makeCompletedDeepReviewSubagent();

  return McpToolAccess.HandlersLayer.layer(CoByteControlHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        NodeCrypto.layer,
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("environment:test"),
          requestNamespace: "client:l1",
          thread: {
            threadId: L1_THREAD_ID,
            providerSessionId: "session-l1",
            providerInstanceId: ProviderInstanceId.make("codex"),
            subagent: true,
          },
          client: { sessionId: "session-l1", label: "L1", access: "full-access" },
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        Layer.mock(PluginControlPlane.PluginControlPlane)({} as never),
        Layer.mock(HostControlService.HostControlService)({} as never),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (threadId) =>
            Effect.succeed({
              ...McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: L1_RUN_ID }),
              lineage: l1Thread.lineage,
            }),
          getThreadRecords: (threadId) => {
            if (threadId === L1_THREAD_ID) {
              return Effect.succeed({
                thread: l1Thread,
                runs: [l1Run],
                subagents: [deepSubagent],
                attempts: [],
                providerTurns: [],
              } as never);
            }
            return Effect.succeed({
              thread: { id: REVIEW_CHILD_THREAD_ID } as never,
              runs: [],
              subagents: [],
              attempts: [],
              providerTurns: [
                {
                  status: "completed",
                  model: "claude-opus-4-6",
                  observedModelRaw: "claude-opus-4-6",
                  observationSource: "provider_turn_receipt",
                },
              ],
            } as never);
          },
          dispatch: (cmd) =>
            Effect.sync(() => {
              dispatchedCommands.push(cmd);
              return { storedEvents: [] } as never;
            }),
        }),
      ),
    ),
  );
};

it.effect(
  "Astra High #1: allows L1 sub-coordinator to finalize its own host-verified branch review receipt while rejecting unverified or manual sign-off",
  () =>
    Effect.gen(function* () {
      const dispatched: Array<unknown> = [];
      const layer = makeLayer(dispatched);

      const callRoute = (input: Record<string, unknown>) =>
        Effect.gen(function* () {
          const toolkit = yield* CoByteControlToolkit;
          return yield* toolkit.handle("cobyte_coordinator_route", input as never).pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((parts) => parts.at(-1)?.result),
          );
        }).pipe(Effect.provide(layer));

      // 1. Host-verified completed deep review dispatched on L1's own thread -> succeeds!
      const verifiedResult = (yield* callRoute({
        action: "record_review",
        reviewPhase: "delivery",
        reviewMethod: "deep",
        artifactVersion: "sha256:branch-v1",
        currentArtifactFingerprint: "sha256:branch-v1",
        reviewStatus: "passed",
        reviewRunId: REVIEW_SUBAGENT_ID,
        providerInstanceId: REVIEWER_INSTANCE_ID,
        model: "claude-opus-4-6",
        summary: "Branch deep review passed.",
      })) as {
        readonly applied?: boolean;
        readonly data?: { readonly record?: { readonly status?: string } };
      };
      expect(verifiedResult?.applied).toBe(true);
      expect(verifiedResult?.data?.record?.status).toBe("passed");
      expect(dispatched).toHaveLength(1);

      // 2. Unverified L1 record_review (wrong/fabricated runId) -> rejected with capability_denied!
      const unverifiedResult = yield* callRoute({
        action: "record_review",
        reviewPhase: "delivery",
        reviewMethod: "deep",
        artifactVersion: "sha256:branch-v1",
        currentArtifactFingerprint: "sha256:branch-v1",
        reviewStatus: "passed",
        reviewRunId: "node:fabricated-run",
        providerInstanceId: REVIEWER_INSTANCE_ID,
        model: "claude-opus-4-6",
      });
      expect(unverifiedResult).toMatchObject({ code: "capability_denied" });

      // 3. Manual handoff sign-off on L1 -> rejected with capability_denied (restricted to L0)!
      const manualResult = yield* callRoute({
        action: "record_review",
        reviewPhase: "delivery",
        reviewMethod: "deep",
        artifactVersion: "sha256:branch-v1",
        currentArtifactFingerprint: "sha256:branch-v1",
        reviewStatus: "passed",
        reviewRunId: REVIEW_SUBAGENT_ID,
        manualHandoff: true,
      });
      expect(manualResult).toMatchObject({ code: "capability_denied" });
      expect(dispatched).toHaveLength(1);
    }),
);

it.effect(
  "cobyte_coordinator_route accepts both flat arguments and compact payload through McpHttpServer decoding",
  () =>
    Effect.gen(function* () {
      const dispatched: Array<unknown> = [];
      const baseLayer = makeLayer(dispatched);
      const serverLayer = McpHttpServer.layerToolSearch.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(baseLayer),
      );

      const client = McpSchema.McpServerClient.of({
        clientId: 1,
        protocolVersion: "2025-06-18",
        clientCapabilities: {},
        clientInfo: { name: "cobyte-route-test", version: "0.1.0" },
        initializePayload: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "cobyte-route-test", version: "0.1.0" },
        },
        getClient: Effect.die("unused"),
      });

      const callViaMcp = (args: Record<string, unknown>) =>
        Effect.gen(function* () {
          const mcp = yield* McpServer.McpServer;
          return yield* mcp
            .callTool({ name: "cobyte_coordinator_route", arguments: args })
            .pipe(Effect.provideService(McpSchema.McpServerClient, client));
        });

      const sharedReviewFields = {
        reviewPhase: "delivery",
        reviewMethod: "deep",
        artifactVersion: "sha256:branch-v1",
        currentArtifactFingerprint: "sha256:branch-v1",
        reviewStatus: "passed",
        reviewRunId: REVIEW_SUBAGENT_ID,
        providerInstanceId: REVIEWER_INSTANCE_ID,
        model: "claude-opus-4-6",
      };

      yield* Effect.gen(function* () {
        const flatRes = yield* callViaMcp({
          action: "record_review",
          ...sharedReviewFields,
          summary: "Flat arguments passed.",
        });
        expect(flatRes.isError).toBeFalsy();
        expect((flatRes.structuredContent as { readonly applied?: boolean }).applied).toBe(true);

        const payloadRes = yield* callViaMcp({
          action: "record_review",
          payload: {
            ...sharedReviewFields,
            summary: "Payload arguments passed.",
          },
        });
        expect(payloadRes.isError).toBeFalsy();
        expect((payloadRes.structuredContent as { readonly applied?: boolean }).applied).toBe(true);

        const unknownPayloadRes = yield* callViaMcp({
          action: "record_review",
          payload: { bogusKey: 123 },
        });
        expect(unknownPayloadRes.isError).toBe(true);

        const invalidPayloadRes = yield* callViaMcp({
          action: "record_review",
          payload: { reviewPhase: "invalid_phase" },
        });
        expect(invalidPayloadRes.isError).toBe(true);
      }).pipe(Effect.provide(serverLayer));
    }),
);

it.effect(
  "cobyte_coordinator_route continues Round 2 Deep Review in the same child session via message.dispatch, matches newest subagent on record_review, and halts/escalates to user at the round cap",
  () =>
    Effect.gen(function* () {
      const l0RunId = RunId.make("run:l0-conv-1");
      const l0RootNodeId = NodeId.make("node:l0-conv-root");
      const mainInstanceId = ProviderInstanceId.make("codex");
      let coordinatorMode: ThreadCoordinatorMode | null = {
        enabled: true,
        templateId: "default" as never,
        strategy: "auto",
        activeTaskId: "task:conv-mcp-1",
        reviewSettings: {
          planReview: "deep",
          deliveryReview: "deep",
          deepReviewModelSelection: {
            instanceId: REVIEWER_INSTANCE_ID,
            model: "claude-opus-4-6",
          },
        },
        reviewReceipts: [],
      };

      const subagents: Array<OrchestrationV2Subagent> = [];
      const childThreads = new Map<
        ThreadId,
        {
          archivedAt: DateTime.Utc | null;
          deletedAt: DateTime.Utc | null;
          runs: Array<OrchestrationV2Run>;
        }
      >();
      const dispatchedCommands: Array<OrchestrationV2ServerCommand> = [];
      let subSeq = 0;

      const providers: ReadonlyArray<ServerProvider> = [
        {
          instanceId: mainInstanceId,
          driver: ProviderDriverKind.make("codex"),
          displayName: "Codex",
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-12-09T00:00:00.000Z",
          models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
          slashCommands: [],
          skills: [],
        },
        {
          instanceId: REVIEWER_INSTANCE_ID,
          driver: ProviderDriverKind.make("claudeAgent"),
          displayName: "Claude Reviewer",
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-12-09T00:00:00.000Z",
          models: [
            { slug: "claude-opus-4-6", name: "Claude Opus", isCustom: false, capabilities: null },
          ],
          slashCommands: [],
          skills: [],
        },
      ];

      const settings: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        coordinatorReviewDefaults: {
          ...DEFAULT_COORDINATOR_REVIEW_SETTINGS,
          deepReviewModelSelection: {
            instanceId: REVIEWER_INSTANCE_ID,
            model: "claude-opus-4-6",
          },
        },
      };

      const l0Run = {
        id: l0RunId,
        ordinal: 1,
        status: "running",
        rootNodeId: l0RootNodeId,
        coordinatorTaskId: "task:conv-mcp-1",
        modelSelection: { instanceId: mainInstanceId, model: "gpt-5.4" },
        requestedAt: DateTime.makeUnsafe("2026-12-09T10:00:00.000Z"),
        startedAt: DateTime.makeUnsafe("2026-12-09T10:00:00.000Z"),
        completedAt: null,
      } as unknown as OrchestrationV2Run;

      const getL0Thread = (): OrchestrationV2AppThread =>
        ({
          id: ROOT_THREAD_ID,
          projectId: ProjectId.make("project:test"),
          title: "L0 Coordinator",
          lineage: {
            rootThreadId: ROOT_THREAD_ID,
            parentThreadId: null,
            relationshipToParent: null,
          },
          modelSelection: { instanceId: mainInstanceId, model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          worktreePath: "D:/workspace/repo",
          createdAt: DateTime.makeUnsafe("2026-12-09T10:00:00.000Z"),
          coordinatorMode,
        }) as unknown as OrchestrationV2AppThread;

      const layer = McpToolAccess.HandlersLayer.layer(CoByteControlHandlers.layer).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            NodeCrypto.layer,
            Layer.succeed(McpInvocationContext.McpInvocationContext, {
              environmentId: EnvironmentId.make("environment:test"),
              requestNamespace: "client:l0",
              thread: {
                threadId: ROOT_THREAD_ID,
                providerSessionId: "session-l0",
                providerInstanceId: mainInstanceId,
                subagent: false,
              },
              client: { sessionId: "session-l0", label: "L0", access: "full-access" },
              capabilities: new Set(["orchestration" as const]),
              issuedAt: 0,
            }),
            Layer.mock(PluginControlPlane.PluginControlPlane)({} as never),
            Layer.mock(HostControlService.HostControlService)({} as never),
            Layer.mock(ServerSettingsService.ServerSettingsService)({
              getSettings: Effect.succeed(settings),
            } as never),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed(providers),
            } as never),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (threadId) =>
                Effect.succeed(
                  McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: l0RunId }),
                ),
              getThreadRecords: (threadId) =>
                Effect.sync(() => {
                  if (threadId === ROOT_THREAD_ID) {
                    return {
                      thread: getL0Thread(),
                      runs: [l0Run],
                      subagents: [...subagents],
                      attempts: [],
                      providerTurns: [],
                    } as never;
                  }
                  const childState = childThreads.get(threadId);
                  return {
                    thread: {
                      id: threadId,
                      deletedAt: childState?.deletedAt ?? null,
                      archivedAt: childState?.archivedAt ?? null,
                      lineage: {
                        rootThreadId: ROOT_THREAD_ID,
                        parentThreadId: ROOT_THREAD_ID,
                        relationshipToParent: "subagent",
                      },
                      modelSelection: {
                        instanceId: REVIEWER_INSTANCE_ID,
                        model: "claude-opus-4-6",
                      },
                    },
                    runs: childState?.runs ?? [],
                    subagents: [],
                    attempts: [],
                    providerTurns: [
                      {
                        status: "completed",
                        model: "claude-opus-4-6",
                        observedModelRaw: "claude-opus-4-6",
                        observationSource: "provider_turn_receipt",
                      },
                    ],
                  } as never;
                }),
              dispatch: (cmd) =>
                Effect.sync(() => {
                  dispatchedCommands.push(cmd);
                  if (cmd.type === "thread.coordinator-mode.set") {
                    coordinatorMode = cmd.coordinatorMode;
                    return { storedEvents: [] } as never;
                  }
                  if (cmd.type === "delegated_task.request") {
                    subSeq += 1;
                    const childId = ThreadId.make(`thread:deep-child-${subSeq}`);
                    const subId = NodeId.make(`node:deep-sub-${subSeq}`);
                    childThreads.set(childId, { archivedAt: null, deletedAt: null, runs: [] });
                    const sub = {
                      id: subId,
                      childThreadId: childId,
                      status: "running",
                      coordinatorStepKind: cmd.coordinatorStepKind,
                      coordinatorTaskId: cmd.coordinatorTaskId,
                      providerInstanceId: cmd.modelSelection.instanceId,
                      model: cmd.modelSelection.model,
                      executedModel: cmd.modelSelection.model,
                      result: null,
                    } as unknown as OrchestrationV2Subagent;
                    subagents.push(sub);
                    return {
                      storedEvents: [{ event: { type: "subagent.updated", payload: sub } }],
                    } as never;
                  }
                  if (cmd.type === "message.dispatch") {
                    subSeq += 1;
                    const subId = NodeId.make(`node:deep-sub-${subSeq}`);
                    const sub = {
                      id: subId,
                      childThreadId: cmd.threadId,
                      status: "running",
                      coordinatorStepKind: cmd.coordinatorStepKind,
                      coordinatorTaskId: cmd.coordinatorTaskId,
                      providerInstanceId: cmd.modelSelection?.instanceId ?? REVIEWER_INSTANCE_ID,
                      model: cmd.modelSelection?.model ?? "claude-opus-4-6",
                      executedModel: cmd.modelSelection?.model ?? "claude-opus-4-6",
                      result: null,
                    } as unknown as OrchestrationV2Subagent;
                    subagents.push(sub);
                    return {
                      storedEvents: [{ event: { type: "subagent.updated", payload: sub } }],
                    } as never;
                  }
                  return { storedEvents: [] } as never;
                }),
            }),
          ),
        ),
      );

      const callRoute = (input: Record<string, unknown>) =>
        Effect.gen(function* () {
          const toolkit = yield* CoByteControlToolkit;
          return yield* toolkit.handle("cobyte_coordinator_route", input as never).pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((parts) => parts.at(-1)?.result),
          );
        }).pipe(Effect.provide(layer));

      // Round 1: dispatch_review creates childThreadId thread:deep-child-1 via delegated_task.request
      const r1Dispatch = (yield* callRoute({
        action: "dispatch_review",
        reviewPhase: "delivery",
        reviewTrigger: "policy",
        reviewMethod: "deep",
        artifactScope: "feature-auth-v1",
        artifactVersion: "sha256:auth-v1",
        question: "Verify auth middleware",
        criteria: ["C1: Rejects expired token", "C2: Preserves refresh cookie"],
        evidence: ["src/auth.ts"],
        verification: ["vp test auth.test.ts: PASS"],
      })) as {
        readonly data: {
          readonly decision: string;
          readonly roundOrdinal: number;
          readonly maxPolicyRounds: number;
          readonly continuedSameSession: boolean;
          readonly record?: {
            readonly reviewRunId?: string;
            readonly childThreadId?: string;
          };
        };
      };
      expect(r1Dispatch.data.decision).toBe("dispatched");
      expect(r1Dispatch.data.roundOrdinal).toBe(1);
      expect(r1Dispatch.data.maxPolicyRounds).toBe(2);
      expect(r1Dispatch.data.continuedSameSession).toBe(false);
      expect(r1Dispatch.data.record?.reviewRunId).toBe("node:deep-sub-1");
      expect(r1Dispatch.data.record?.childThreadId).toBe("thread:deep-child-1");

      // Simulate Round 1 subagent completion with 1 blocking + 1 minor finding
      subagents[0] = {
        ...subagents[0]!,
        status: "completed",
        result: JSON.stringify({
          verdict: "changes_required",
          summary: "Expired token bypasses clock-skew check.",
          covered_criteria: ["C2: Preserves refresh cookie"],
          findings: [
            {
              id: "B1",
              severity: "blocking",
              summary: "Expired token accepted when exp === 0.",
            },
            {
              id: "A1",
              severity: "minor",
              summary: "Rename skewMs parameter.",
            },
          ],
        }),
      } as unknown as OrchestrationV2Subagent;

      const r1Record = (yield* callRoute({
        action: "record_review",
        reviewPhase: "delivery",
        reviewMethod: "deep",
        artifactScope: "feature-auth-v1",
        artifactVersion: "sha256:auth-v1",
        currentArtifactFingerprint: "sha256:auth-v1",
        reviewStatus: "changes_requested",
        reviewRunId: "node:deep-sub-1",
      })) as {
        readonly data: {
          readonly roundOrdinal: number;
          readonly stopRedispatching: boolean;
          readonly escalatedToUser: boolean;
          readonly record?: {
            readonly blockingFindings?: ReadonlyArray<string>;
            readonly advisoryFindings?: ReadonlyArray<string>;
          };
        };
      };
      expect(r1Record.data.roundOrdinal).toBe(1);
      expect(r1Record.data.stopRedispatching).toBe(false);
      expect(r1Record.data.escalatedToUser).toBe(false);
      expect(r1Record.data.record?.blockingFindings).toEqual([
        "[B1] Expired token accepted when exp === 0.",
      ]);
      expect(r1Record.data.record?.advisoryFindings).toEqual(["[A1] Rename skewMs parameter."]);

      // Round 2: dispatch_review with deltaDiff continues the SAME childThreadId via message.dispatch!
      const r2Dispatch = (yield* callRoute({
        action: "dispatch_review",
        reviewPhase: "delivery",
        reviewTrigger: "policy",
        reviewMethod: "deep",
        artifactScope: "feature-auth-v2",
        artifactVersion: "sha256:auth-v2",
        deltaDiff: "@@ -22,2 +22,3 @@\n+ if (!token.exp || token.exp <= nowSec) return deny();",
        question: "Verify B1 exp<=0 fix",
        criteria: ["C1: Rejects expired token", "C2: Preserves refresh cookie"],
        evidence: ["src/auth.ts"],
        verification: ["vp test auth.test.ts: PASS (exp===0 rejected)"],
      })) as {
        readonly data: {
          readonly decision: string;
          readonly roundOrdinal: number;
          readonly continuedSameSession: boolean;
          readonly record?: {
            readonly reviewRunId?: string;
            readonly childThreadId?: string;
          };
        };
      };
      expect(r2Dispatch.data.decision).toBe("dispatched");
      expect(r2Dispatch.data.roundOrdinal).toBe(2);
      expect(r2Dispatch.data.continuedSameSession).toBe(true);
      expect(r2Dispatch.data.record?.reviewRunId).toBe("node:deep-sub-2");
      expect(r2Dispatch.data.record?.childThreadId).toBe("thread:deep-child-1");

      const messageDispatches = dispatchedCommands.filter(
        (
          cmd,
        ): cmd is Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }> =>
          cmd.type === "message.dispatch",
      );
      expect(messageDispatches).toHaveLength(1);
      expect(messageDispatches[0]?.threadId).toBe("thread:deep-child-1");
      expect(messageDispatches[0]?.text).toContain("=== PRIOR REVIEW LEDGER (HOST-VERIFIED) ===");
      expect(messageDispatches[0]?.text).toContain("[B1] Expired token accepted when exp === 0.");
      expect(messageDispatches[0]?.text).toContain("token.exp <= nowSec");
      expect(
        dispatchedCommands.filter((cmd) => cmd.type === "delegated_task.request"),
      ).toHaveLength(1);

      // Simulate Round 2 subagent completion STILL returning a blocking finding (on the same childThreadId!)
      subagents[1] = {
        ...subagents[1]!,
        status: "completed",
        result: JSON.stringify({
          verdict: "changes_required",
          summary: "Negative exp bypasses check when parsed as NaN.",
          findings: [
            {
              id: "B2",
              severity: "blocking",
              summary: "NaN exp bypasses token.exp <= nowSec comparison.",
            },
          ],
        }),
      } as unknown as OrchestrationV2Subagent;

      const r2Record = (yield* callRoute({
        action: "record_review",
        reviewPhase: "delivery",
        reviewMethod: "deep",
        artifactScope: "feature-auth-v2",
        artifactVersion: "sha256:auth-v2",
        currentArtifactFingerprint: "sha256:auth-v2",
        reviewStatus: "changes_requested",
        reviewRunId: "node:deep-sub-2",
      })) as {
        readonly message: string;
        readonly data: {
          readonly roundOrdinal: number;
          readonly maxPolicyRounds: number;
          readonly stopRedispatching: boolean;
          readonly escalatedToUser: boolean;
          readonly record?: {
            readonly nextOwner?: string;
            readonly blockingFindings?: ReadonlyArray<string>;
          };
        };
      };
      expect(r2Record.data.roundOrdinal).toBe(2);
      expect(r2Record.data.maxPolicyRounds).toBe(2);
      expect(r2Record.data.stopRedispatching).toBe(true);
      expect(r2Record.data.escalatedToUser).toBe(true);
      expect(r2Record.data.record?.nextOwner).toBe("user");
      expect(r2Record.data.record?.blockingFindings).toEqual([
        "[B2] NaN exp bypasses token.exp <= nowSec comparison.",
      ]);
      expect(r2Record.message).toContain("Automatic re-review is halted");

      // Round 3 policy dispatch_review immediately halts and escalates to user with 0 child dispatches!
      const cmdCountBeforeR3 = dispatchedCommands.filter(
        (cmd) => cmd.type === "delegated_task.request" || cmd.type === "message.dispatch",
      ).length;
      const r3Dispatch = (yield* callRoute({
        action: "dispatch_review",
        reviewPhase: "delivery",
        reviewTrigger: "policy",
        reviewMethod: "deep",
        artifactScope: "feature-auth-v3",
        artifactVersion: "sha256:auth-v3",
        question: "Attempt automatic Round 3",
      })) as {
        readonly data: {
          readonly decision: string;
          readonly providerCalls: number;
          readonly stopRedispatching: boolean;
          readonly escalatedToUser: boolean;
          readonly unresolvedBlockingFindings: ReadonlyArray<string>;
        };
      };
      expect(r3Dispatch.data.decision).toBe("round_limit_escalated");
      expect(r3Dispatch.data.providerCalls).toBe(0);
      expect(r3Dispatch.data.stopRedispatching).toBe(true);
      expect(r3Dispatch.data.escalatedToUser).toBe(true);
      expect(r3Dispatch.data.unresolvedBlockingFindings).toEqual([
        "[B2] NaN exp bypasses token.exp <= nowSec comparison.",
      ]);
      expect(
        dispatchedCommands.filter(
          (cmd) => cmd.type === "delegated_task.request" || cmd.type === "message.dispatch",
        ).length,
      ).toBe(cmdCountBeforeR3);

      // Archived child thread fallback: explicit user one-time review on archived child spawns a fresh child carrying the Prior Review Ledger
      childThreads.set(ThreadId.make("thread:deep-child-1"), {
        archivedAt: DateTime.makeUnsafe("2026-12-09T10:10:00.000Z"),
        deletedAt: null,
        runs: [],
      });
      const explicitFallbackDispatch = (yield* callRoute({
        action: "dispatch_review",
        reviewPhase: "delivery",
        reviewTrigger: "explicit_user_once",
        reviewMethod: "deep",
        artifactScope: "feature-auth-v3",
        artifactVersion: "sha256:auth-v3",
        deltaDiff: "+ if (!Number.isFinite(token.exp) || token.exp <= nowSec) return deny();",
        question: "User requested explicit re-review after NaN fix",
      })) as {
        readonly data: {
          readonly decision: string;
          readonly continuedSameSession: boolean;
          readonly record?: {
            readonly childThreadId?: string;
          };
        };
      };
      expect(explicitFallbackDispatch.data.decision).toBe("dispatched");
      expect(explicitFallbackDispatch.data.continuedSameSession).toBe(false);
      expect(explicitFallbackDispatch.data.record?.childThreadId).toBe("thread:deep-child-3");
      const freshDelegations = dispatchedCommands.filter(
        (
          cmd,
        ): cmd is Extract<
          OrchestrationV2ServerCommand,
          { readonly type: "delegated_task.request" }
        > => cmd.type === "delegated_task.request",
      );
      expect(freshDelegations).toHaveLength(2);
      expect(freshDelegations[1]?.task).toContain("=== PRIOR REVIEW LEDGER (HOST-VERIFIED) ===");
      expect(freshDelegations[1]?.task).toContain("Number.isFinite(token.exp)");
    }),
);
