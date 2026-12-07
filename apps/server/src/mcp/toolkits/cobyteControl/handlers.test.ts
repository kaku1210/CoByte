import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  IsoDateTime,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
} from "@cobyte/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as HostControlService from "../../../plugins/HostControlService.ts";
import * as PluginControlPlane from "../../../plugins/PluginControlPlane.ts";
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
