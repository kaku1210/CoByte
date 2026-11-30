import { it } from "@effect/vitest";
import { expect } from "vite-plus/test";
import { RemoteGateway } from "@cobyte/plugin-remote-gateway";
import { beginPair, openReply, sealRequest } from "@cobyte/surface-bridge/remote";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProviderSessionId,
  RuntimeRequestId,
  TurnItemId,
} from "@cobyte/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ApplicationEvents from "../persistence/OrchestrationEventStore.ts";
import { subscribeOrchestrationV2Thread } from "../ws.ts";
import { makeRemoteOrchestration } from "./RemoteOrchestration.ts";

import { adapter, createThread, instanceId, layer } from "./testkit/remoteSync.ts";

const openThread = (id: string) =>
  Effect.gen(function* () {
    const { threadId, orchestrator } = yield* createThread(id);
    const remote = makeRemoteOrchestration(
      orchestrator,
      yield* ApplicationEvents.OrchestrationEventStore,
      yield* ProjectStore.ProjectStoreV2,
      "unused-attachments",
    );
    const gateway = new RemoteGateway({ ...remote, audit: async () => {} });
    gateway.enable();
    const surface = async () => {
      const { hello, session, sas } = await beginPair(await gateway.invite());
      await gateway.handle(hello);
      await gateway.confirm(session.deviceId, sas);
      const send = async (op: string, params: Record<string, unknown> = {}) => {
        const wire = await sealRequest(session, op, { threadId, ...params });
        return openReply(session, wire, await gateway.handle(wire));
      };
      await send("pair.confirm", { sas });
      return send;
    };
    const mobile = yield* Effect.promise(surface);
    const web = yield* Effect.promise(surface);
    return { orchestrator, threadId, mobile, web };
  });
it.effect(
  "publishes native messages to both remote views and delivers an idempotent remote post on the desktop WS subscription",
  () =>
    Effect.gen(function* () {
      const { orchestrator, mobile, web, threadId } = yield* openThread("thread:remote-messages");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("pc:send"),
        threadId,
        messageId: MessageId.make("pc-message"),
        text: "Desktop message",
        createdBy: "user",
        creationSource: "web",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      for (const client of [mobile, web]) {
        expect(yield* Effect.promise(() => client("sync.thread"))).toMatchObject({
          messages: expect.arrayContaining([
            expect.objectContaining({ id: "pc-message", text: "Desktop message" }),
          ]),
        });
      }
      const commandId = "11111111-1111-4111-8111-111111111111";
      const cursor = yield* orchestrator.getThreadEventSequence(threadId);
      const desktop = yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: cursor });
      const received = yield* desktop.pipe(
        Stream.filter(
          (frame) =>
            frame.kind === "event" &&
            frame.event.type === "message.updated" &&
            frame.event.payload.id === commandId,
        ),
        Stream.runHead,
        Effect.forkScoped,
      );
      const params = { commandId, text: "Mobile message" };
      const [first, retry] = yield* Effect.promise(() =>
        Promise.all([mobile("message.send", params), mobile("message.send", params)]),
      );
      expect(retry).toEqual(first);
      expect(Option.isSome(yield* Fiber.join(received))).toBe(true);
      const delta = yield* Effect.promise(() => web("sync.thread", { afterSequence: cursor }));
      expect(delta).toMatchObject({
        delta: true,
        messages: [expect.objectContaining({ id: commandId, text: "Mobile message" })],
      });
      const shell = yield* Effect.promise(() => web("sync.shell", { afterSequence: cursor }));
      expect(shell).toMatchObject({
        delta: true,
        threads: expect.arrayContaining([expect.objectContaining({ id: threadId })]),
      });
      for (const client of [mobile, web]) {
        const view = yield* Effect.promise(() => client("sync.thread"));
        expect(view).toHaveProperty("messages");
        const rows = (view as { messages: { id: string; text: string }[] }).messages.filter(
          (m) => m.id === commandId,
        );
        expect(rows).toEqual([expect.objectContaining({ text: "Mobile message" })]);
      }
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "propagates safe approval and question terminal states across remote views and desktop, rejecting high-risk requests",
  () =>
    Effect.gen(function* () {
      const { orchestrator, mobile, web, threadId } = yield* openThread("thread:remote-cards");
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const sessionId = ProviderSessionId.make("session:paired-test");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("pc:cards"),
        threadId,
        messageId: MessageId.make("message:card-request"),
        text: "Review these files",
        createdBy: "user",
        creationSource: "web",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      const live = yield* orchestrator.getThreadRecords(threadId, ["runs", "attempts"]);
      const [run] = live.runs;
      const attempt = live.attempts.find((a) => a.id === run?.activeAttemptId);
      if (!run || !attempt) throw new Error("Expected an active provider attempt");
      const { providerThreadId, rootNodeId } = attempt;
      // A provider-start event carries the original mode. The native control guard rejects
      // approvals on legacy or unrelated attempts that lack this provenance.
      yield* sink.write({
        events: [
          {
            id: EventId.make("cards:attempt"),
            type: "run-attempt.updated",
            threadId,
            occurredAt: now,
            payload: {
              ...attempt,
              status: "running",
              startedAt: now,
              startedModes: { runtimeMode: "approval-required", interactionMode: "default" },
            },
          },
        ],
      });
      yield* sink.write({
        events: [
          {
            id: EventId.make("attach"),
            type: "provider-session.attached",
            threadId,
            occurredAt: now,
            payload: {
              id: sessionId,
              driver: adapter.driver,
              providerInstanceId: instanceId,
              status: "ready",
              cwd: "/repo",
              model: "gpt-5.1-codex",
              capabilities: CodexProviderCapabilitiesV2,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
          },
        ],
      });
      for (const [index, kind] of (["file-read", "user_input", "command"] as const).entries()) {
        const requestId = RuntimeRequestId.make(kind);
        const nodeId = NodeId.make("node:" + kind);
        const itemBase = {
          id: TurnItemId.make("item:" + kind),
          threadId,
          runId: run.id,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: index,
          status: "waiting" as const,
          title: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          requestId,
        };
        yield* sink.write({
          events: [
            {
              id: EventId.make("request:" + kind),
              type: "runtime-request.updated",
              threadId,
              occurredAt: now,
              payload: {
                id: requestId,
                nodeId,
                providerTurnId: null,
                nativeRequestRef: null,
                kind,
                status: "pending",
                responseCapability: { type: "live", providerSessionId: sessionId },
                createdAt: now,
                resolvedAt: null,
              },
            },
            {
              id: EventId.make("node:" + kind),
              type: "node.updated",
              threadId,
              occurredAt: now,
              payload: {
                id: nodeId,
                threadId,
                runId: run.id,
                parentNodeId: rootNodeId,
                rootNodeId,
                kind: kind === "user_input" ? "user_input_request" : "approval_request",
                status: "waiting",
                countsForRun: false,
                providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                runtimeRequestId: requestId,
                checkpointScopeId: null,
                startedAt: now,
                completedAt: null,
              },
            },
            {
              id: EventId.make("item:" + kind),
              type: "turn-item.updated",
              threadId,
              occurredAt: now,
              payload:
                kind === "user_input"
                  ? {
                      ...itemBase,
                      type: "user_input_request",
                      questions: [
                        {
                          id: "environment",
                          header: "Target",
                          question: "Which environment?",
                          options: [],
                        },
                      ],
                    }
                  : {
                      ...itemBase,
                      type: "approval_request",
                      requestKind: kind,
                      prompt: "Review permission",
                    },
            },
          ],
        });
      }
      for (const client of [mobile, web]) {
        expect(yield* Effect.promise(() => client("sync.thread"))).toMatchObject({
          cards: [
            expect.objectContaining({ id: "file-read" }),
            expect.objectContaining({ id: "user_input" }),
          ],
        });
      }
      const cursor = yield* orchestrator.getThreadEventSequence(threadId);
      const desktop = yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: cursor });
      const seen = yield* desktop.pipe(
        Stream.filter(
          (frame) =>
            frame.kind === "event" &&
            frame.event.type === "runtime-request.updated" &&
            frame.event.payload.status === "resolved",
        ),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const approval = {
        commandId: "22222222-2222-4222-8222-222222222222",
        requestId: "file-read",
        decision: "allow",
      };
      yield* Effect.promise(() =>
        expect(mobile("approval.respond", { ...approval, requestId: "command" })).rejects.toThrow(),
      );
      const first = yield* Effect.promise(() => mobile("approval.respond", approval));
      expect(yield* Effect.promise(() => mobile("approval.respond", approval))).toEqual(first);
      yield* Effect.promise(() =>
        web("question.respond", {
          commandId: "33333333-3333-4333-8333-333333333333",
          requestId: "user_input",
          answers: { environment: "test" },
        }),
      );
      expect(yield* Fiber.join(seen)).toHaveLength(2);
      for (const client of [mobile, web])
        expect(yield* Effect.promise(() => client("sync.thread"))).toMatchObject({ cards: [] });
      const { runtimeRequests } = yield* orchestrator.getThreadRecords(threadId, [
        "runtimeRequests",
      ]);
      expect(runtimeRequests.map((r) => [r.id, r.status])).toEqual(
        expect.arrayContaining([
          ["file-read", "resolved"],
          ["user_input", "resolved"],
          ["command", "pending"],
        ]),
      );
    }).pipe(Effect.provide(layer)),
);
