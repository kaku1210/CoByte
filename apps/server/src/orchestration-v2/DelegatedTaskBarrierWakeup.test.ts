import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProviderDriverKind,
  ThreadId,
} from "@cobyte/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Stream from "effect/Stream";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import {
  layerTest,
  modelSelection,
  Offers,
  seedLiveParent,
} from "./DelegatedTaskWakeup.testkit.ts";

it.layer(layerTest)("delegated task barrier", (it) => {
  it.effect.each(["single", "success", "failure", "cancel", "user", "recovery", "parent"] as const)(
    "delivers the expected results on %s",
    (scenario) =>
      Effect.gen(function* () {
        const engine = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const offers = yield* Offers;
        const key = `barrier-${scenario}`;
        const { threadId, runId, rootNodeId } = yield* seedLiveParent(key);
        const now = yield* DateTime.now;
        const cmd = (name: string) => CommandId.make(`command:${key}:${name}`);
        const projection = engine.getThreadProjection(threadId);
        const wakeOffers = SubscriptionRef.get(offers).pipe(
          Effect.map((items) => items.filter((item) => item.threadId === threadId)),
        );
        const count = scenario === "single" ? 1 : scenario === "cancel" ? 2 : 3;
        for (let n = 0; n < count; n++) {
          const common = {
            commandId: cmd(`delegate-${n}`),
            parentThreadId: threadId,
            parentRunId: runId,
            parentNodeId: rootNodeId,
            task: `Task ${n}`,
            modelSelection,
            completionWake: "always" as const,
          };
          if (scenario === "cancel" && n === 1) {
            yield* engine.dispatch({
              ...common,
              type: "delegated_task.request",
              createdBy: "agent",
              creationSource: "server",
              runtimeMode: "full-access",
              interactionMode: "default",
            });
          } else {
            yield* engine.dispatch({
              ...common,
              type: "delegated_task.remote.request",
              driver: ProviderDriverKind.make("remote"),
              remoteChild: {
                environmentId: EnvironmentId.make("box"),
                threadId: ThreadId.make(`remote-${key}-${n}`),
                label: "Box",
              },
            });
          }
        }
        const tasks = (yield* projection).subagents.toSorted((a, b) =>
          a.prompt.localeCompare(b.prompt),
        );
        const endParent = Effect.gen(function* () {
          const parent = (yield* projection).runs.find((r) => r.id === runId)!;
          yield* sink.write({
            commandId:
              scenario === "parent"
                ? cmd("parent-end")
                : CommandId.make(`command:runtime-reconcile:${key}`),
            events: [
              {
                type: "run.updated",
                id: EventId.make(`event:${key}:parent-end`),
                threadId,
                runId,
                occurredAt: now,
                payload: { ...parent, status: "completed", completedAt: now },
              },
            ],
          });
        });
        if (scenario !== "parent" && scenario !== "recovery" && scenario !== "single")
          yield* endParent;
        const finish = (n: number, status: "completed" | "failed" = "completed") =>
          engine.dispatch({
            type: "delegated_task.remote.complete",
            commandId: cmd(`finish-${n}`),
            parentThreadId: threadId,
            taskId: tasks[n]!.id,
            status,
            result: `Result ${n}`,
            stoppedThere: "ran-out",
          });
        yield* finish(0, scenario === "failure" ? "failed" : "completed");
        if (scenario === "failure" || scenario === "single") {
          assert.lengthOf(yield* wakeOffers, 1);
          return;
        }
        assert.isEmpty(yield* wakeOffers);
        if (scenario === "user") {
          yield* engine.dispatch({
            type: "message.dispatch",
            commandId: cmd("user"),
            threadId,
            messageId: MessageId.make(key),
            createdBy: "user",
            creationSource: "web",
            text: "Continue with my update",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          assert.isTrue((yield* projection).messages.some((m) => m.id === key));
        } else if (scenario === "cancel") {
          yield* engine.cancelDelegatedTask({
            parentThreadId: threadId,
            taskId: tasks[1]!.id,
            command: {
              type: "thread.stop",
              threadId: tasks[1]!.childThreadId!,
              commandId: cmd("cancel"),
              stopDelegatedTasks: false,
            },
            stopDescendants: () => Effect.void,
          });
        } else {
          yield* finish(2);
          assert.isEmpty(yield* wakeOffers);
          if (scenario === "recovery") yield* engine.recoverDelegatedTasks;
          assert.isEmpty(yield* wakeOffers);
          yield* finish(1);
          if (scenario === "parent" || scenario === "recovery") {
            assert.isEmpty(yield* wakeOffers);
            yield* endParent;
            if (scenario === "recovery") yield* engine.recoverDelegatedTasks;
            else
              yield* SubscriptionRef.changes(offers).pipe(
                Stream.filter((items) => items.some((item) => item.threadId === threadId)),
                Stream.runHead,
              );
          }
        }
        if (scenario === "success") assert.lengthOf(yield* wakeOffers, 1);
        const wake = (yield* wakeOffers)[0]?.delegatedCompletion;
        assert.isDefined(wake);
        const owner = (yield* projection).runs.find((r) => r.id === runId)!;
        const delivery = owner.delegatedCompletion!.delivery!;
        const ids = (scenario === "cancel" || scenario === "user" ? [tasks[0]!] : tasks)
          .map((t) => t.id)
          .sort();
        assert.deepEqual(delivery.taskIds, ids);
        // Replay of a reserved generation uses the same message id even if the last offer was lost.
        if (scenario === "recovery") yield* engine.recoverDelegatedTasks;
        for (const request of yield* wakeOffers) {
          assert.equal(request.delegatedCompletion?.messageId, delivery.messageId);
        }
        yield* engine.dispatch({
          type: "message.dispatch",
          threadId,
          commandId: cmd("wake"),
          messageId: delivery.messageId,
          createdBy: "agent",
          creationSource: "server",
          text: "Task results",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          delegatedCompletion: {
            parentRunId: runId,
            generation: delivery.generation,
            taskIds: ids,
          },
        });
        yield* engine.dispatch({
          type: "notification.delivery.accept",
          commandId: cmd("accept"),
          threadId,
          messageId: delivery.messageId,
        });
        const after = yield* projection;
        assert.lengthOf(
          after.messages.filter((m) => m.delegatedCompletion !== undefined),
          1,
        );
        assert.lengthOf(
          after.runs.filter((r) => r.userMessageId === delivery.messageId),
          1,
        );
        assert.deepEqual(
          after.subagents
            .filter((t) => t.completionDelivery?.state === "delivered")
            .map((t) => t.id)
            .sort(),
          ids,
        );
      }),
  );
});
