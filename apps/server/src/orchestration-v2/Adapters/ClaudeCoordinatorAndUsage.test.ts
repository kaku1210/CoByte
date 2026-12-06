import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ClaudeSettings,
  CoordinatorRoleTemplateId,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type ThreadCoordinatorMode,
} from "@cobyte/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";

import * as IdAllocator from "@cobyte/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@cobyte/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@cobyte/provider-core/server/ProviderAdapter";
import * as ClaudeAdapterV2 from "./ClaudeAdapterV2.ts";

const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const TEST_MODEL_SELECTION: ModelSelection = {
  instanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
  model: "claude-sonnet-4-6",
};

function makeTurnInput(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
  readonly attemptId: RunAttemptId;
  readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
  readonly coordinatorMode?: ThreadCoordinatorMode;
}): ProviderAdapter.ProviderAdapterV2TurnInput {
  const appThread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: input.threadId,
    projectId: ProjectId.make(`project-${input.threadId}`),
    title: "Claude coordinator policy test",
    providerInstanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
    modelSelection: TEST_MODEL_SELECTION,
    runtimeMode: input.runtimePolicy.runtimeMode,
    interactionMode: input.runtimePolicy.interactionMode,
    ...(input.coordinatorMode === undefined ? {} : { coordinatorMode: input.coordinatorMode }),
    branch: null,
    worktreePath: null,
    activeProviderThreadId: input.providerThread.id,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: input.threadId,
    },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  return {
    appThread,
    threadId: input.threadId,
    runId: RunId.make(`run-${input.attemptId}`),
    runOrdinal: 1,
    providerTurnOrdinal: 1,
    attemptId: input.attemptId,
    rootNodeId: NodeId.make(`node-${input.attemptId}`),
    providerThread: input.providerThread,
    message: {
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make(`msg-${input.attemptId}`),
      text: "Delegate work to L2.",
      attachments: [],
    },
    modelSelection: TEST_MODEL_SELECTION,
    runtimePolicy: input.runtimePolicy,
  };
}

describe("ClaudeAdapterV2 coordinator Agent blocking and inclusive cache usage", () => {
  it("resolves disallowedTools=['Agent'] only when collaboration mode and CoByte MCP are both active", () => {
    const autoMode: ThreadCoordinatorMode = {
      enabled: true,
      templateId: CoordinatorRoleTemplateId.make("fable_5_2_resident_auto"),
      strategy: "auto",
    };
    assert.deepEqual(
      ClaudeAdapterV2.claudeCoordinatorDisallowedTools({
        coordinatorMode: autoMode,
        hasCoByteMcp: true,
      }),
      ["Agent"],
    );
    assert.isUndefined(
      ClaudeAdapterV2.claudeCoordinatorDisallowedTools({
        coordinatorMode: autoMode,
        hasCoByteMcp: false,
      }),
    );
    assert.isUndefined(
      ClaudeAdapterV2.claudeCoordinatorDisallowedTools({
        coordinatorMode: { ...autoMode, strategy: "off" },
        hasCoByteMcp: true,
      }),
    );
    assert.isUndefined(
      ClaudeAdapterV2.claudeCoordinatorDisallowedTools({
        coordinatorMode: { ...autoMode, enabled: false },
        hasCoByteMcp: true,
      }),
    );
    assert.isUndefined(
      ClaudeAdapterV2.claudeCoordinatorDisallowedTools({
        coordinatorMode: undefined,
        hasCoByteMcp: true,
      }),
    );

    const basePolicy: ClaudeAdapterV2.ClaudeRuntimeQueryPolicy = {
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      installPermissionCallback: false,
    };
    const withoutDisallowed = ClaudeAdapterV2.claudeEffectiveQueryPolicyKey(basePolicy, {});
    const withDisallowed = ClaudeAdapterV2.claudeEffectiveQueryPolicyKey(
      { ...basePolicy, disallowedTools: ["Agent"] },
      {},
    );
    assert.notEqual(withoutDisallowed, withDisallowed);
  });

  it("normalizes inclusive relay usage in claudeProviderTurnTokenUsage without triggering false 2x context spikes", () => {
    const updatedAt = "2026-12-06T03:00:00.000Z";
    const spikeFree = ClaudeAdapterV2.claudeProviderTurnTokenUsage(
      {
        input_tokens: 69_473,
        cache_read_input_tokens: 69_470,
        cache_creation_input_tokens: 0,
        output_tokens: 200,
      },
      200_000,
      updatedAt,
    );
    assert.equal(spikeFree.inputTokens, 69_473);
    assert.equal(spikeFree.cachedInputTokens, 69_470);
    assert.equal(spikeFree.usedTokens, 69_673);

    // Sticky inclusive mode keeps smaller static prefix cache hits from inflating usedTokens.
    const sticky = ClaudeAdapterV2.claudeProviderTurnTokenUsage(
      {
        input_tokens: 52_000,
        cache_read_input_tokens: 4_060,
        cache_creation_input_tokens: 0,
        output_tokens: 300,
      },
      200_000,
      updatedAt,
      "",
      undefined,
      { forceInclusiveCacheRead: true },
    );
    assert.equal(sticky.inputTokens, 52_000);
    assert.equal(sticky.usedTokens, 52_300);

    // Standard Anthropic exclusive usage (cache_creation > 0) stays additive.
    const exclusive = ClaudeAdapterV2.claudeProviderTurnTokenUsage(
      {
        input_tokens: 10,
        cache_read_input_tokens: 60_000,
        cache_creation_input_tokens: 500,
        output_tokens: 200,
      },
      200_000,
      updatedAt,
      "",
      undefined,
      { forceInclusiveCacheRead: true },
    );
    assert.equal(exclusive.inputTokens, 60_510);
    assert.equal(exclusive.usedTokens, 60_710);
  });

  it.effect(
    "passes disallowedTools=['Agent'] and denies native Agent calls via canUseTool in collaboration mode with CoByte MCP",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "cobyte-claude-coord-disallowed-",
        });
        const openedOptionsHistory: Array<ClaudeAdapterV2.ClaudeAgentSdkQueryOptions> = [];
        const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
          instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
          settings: DEFAULT_CLAUDE_SETTINGS,
          environment: {},
          attachmentsDir,
          fileSystem,
          path: yield* Path.Path,
          random: yield* SecureRandom.SecureRandom,
          idAllocator,
          queryRunner: {
            allocateSessionId: Effect.succeed("native-thread-coord-disallowed"),
            open: (input) =>
              Effect.sync(() => {
                openedOptionsHistory.push(input.options);
                return {
                  messages: Stream.never,
                  offer: () => Effect.void,
                  setModel: () => Effect.void,
                  applyFlagSettings: () => Effect.void,
                  setPermissionMode: () => Effect.void,
                  renameSession: () => Effect.void,
                  backgroundTasks: () => Effect.succeed(false),
                  mcpServerStatus: Effect.succeed([]),
                  readMcpResource: () => Effect.die("unexpected MCP resource read"),
                  callMcpTool: () => Effect.die("unexpected MCP tool call"),
                  mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                  mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                  reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                  listPermissionRules: Effect.die("unexpected permission rules read"),
                  stopTask: () => Effect.void,
                  interrupt: Effect.void,
                  close: Effect.void,
                };
              }),
            forkSession: () => Effect.die("unused"),
            subagentLaunchToolUseId: () => Effect.succeed(null),
            subagentModel: () => Effect.succeed(null),
            assertComplete: Effect.void,
          },
        });

        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "auto-accept-edits",
          interactionMode: "default",
          cwd: "/workspace",
        });

        const collabThreadId = ThreadId.make("thread-claude-collab-block");
        const collabSessionId = ProviderSessionId.make("provider-session-collab-block");
        yield* mcpSessions.set({
          environmentId: EnvironmentId.make("env-test"),
          providerSessionId: collabSessionId,
          threadId: collabThreadId,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer test-token",
          browserToolsAvailable: false,
        });
        const collabRuntime = yield* adapter.openSession({
          threadId: collabThreadId,
          providerSessionId: collabSessionId,
          modelSelection: TEST_MODEL_SELECTION,
          runtimePolicy,
        });
        const collabProviderThread = yield* collabRuntime.ensureThread({
          threadId: collabThreadId,
          modelSelection: TEST_MODEL_SELECTION,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* collabRuntime.startTurn(
          makeTurnInput({
            threadId: collabThreadId,
            providerThread: collabProviderThread,
            now,
            attemptId: RunAttemptId.make("attempt-collab-block"),
            runtimePolicy,
            coordinatorMode: {
              enabled: true,
              templateId: CoordinatorRoleTemplateId.make("fable_5_2_resident_auto"),
              strategy: "auto",
            },
          }),
        );

        const collabOptions = openedOptionsHistory[0];
        assert.deepEqual(collabOptions?.disallowedTools, ["Agent"]);
        assert.isFunction(collabOptions?.canUseTool);
        const decision = yield* Effect.promise(() =>
          collabOptions!.canUseTool!(
            "Agent",
            { prompt: "Explore the codebase" },
            {
              signal: new AbortController().signal,
              toolUseID: "tool-agent-blocked",
              requestId: "req-agent-blocked",
            },
          ),
        );
        assert.isNotNull(decision);
        assert.equal(decision?.behavior, "deny");
        if (decision !== null && decision.behavior === "deny") {
          assert.include(decision.message, "delegate_task");
        }

        // Ordinary non-collaboration thread leaves native Agent available.
        const ordinaryThreadId = ThreadId.make("thread-claude-ordinary");
        const ordinarySessionId = ProviderSessionId.make("provider-session-ordinary");
        yield* mcpSessions.set({
          environmentId: EnvironmentId.make("env-test"),
          providerSessionId: ordinarySessionId,
          threadId: ordinaryThreadId,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer test-token",
          browserToolsAvailable: false,
        });
        const ordinaryRuntime = yield* adapter.openSession({
          threadId: ordinaryThreadId,
          providerSessionId: ordinarySessionId,
          modelSelection: TEST_MODEL_SELECTION,
          runtimePolicy,
        });
        const ordinaryProviderThread = yield* ordinaryRuntime.ensureThread({
          threadId: ordinaryThreadId,
          modelSelection: TEST_MODEL_SELECTION,
          runtimePolicy,
        });
        yield* ordinaryRuntime.startTurn(
          makeTurnInput({
            threadId: ordinaryThreadId,
            providerThread: ordinaryProviderThread,
            now,
            attemptId: RunAttemptId.make("attempt-ordinary"),
            runtimePolicy,
          }),
        );
        assert.isUndefined(openedOptionsHistory[1]?.disallowedTools);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );
});
