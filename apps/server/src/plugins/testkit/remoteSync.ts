import {
  CommandId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@cobyte/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { ProviderAdapterV2 } from "@cobyte/provider-core/server/ProviderAdapter";
import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as ApplicationEvents from "../../persistence/OrchestrationEventStore.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";

export const instanceId = ProviderInstanceId.make("codex");
export const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No external provider should start during synchronization"),
} satisfies ProviderAdapterV2["Service"];
const runtime = ProviderReplayHarness.layerWithRegistry(
  { name: "remote-three-surface" },
  ProviderAdapterRegistry.layerFromAdapters([adapter]),
  { databaseLayer: Sqlite.layerMemory, runEffectWorker: false },
);
export const layer = Layer.mergeAll(
  runtime,
  ProjectStore.layer,
  ApplicationEvents.layer,
  ThreadManagement.layer.pipe(
    Layer.provide(Layer.mergeAll(runtime, CommandReceiptStore.layer, ServerSettings.layerTest({}))),
  ),
).pipe(Layer.provide(Sqlite.layerMemory));

export const createThread = (id: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make(id);
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create:" + id),
      threadId,
      projectId: ProjectId.make("project:remote-sync"),
      title: id,
      modelSelection: { instanceId, model: "gpt-5.1-codex" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    return { threadId, orchestrator };
  });
