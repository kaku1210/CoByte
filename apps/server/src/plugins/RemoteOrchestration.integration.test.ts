import { it } from "@effect/vitest";
import { expect } from "vite-plus/test";
import { RemoteGateway, type RemoteOperation } from "@cobyte/plugin-remote-gateway";
import { beginPair, openReply, sealRequest } from "@cobyte/surface-bridge/remote";
import {
  CommandId,
  DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
  EventId,
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@cobyte/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ApplicationEvents from "../persistence/OrchestrationEventStore.ts";
import { subscribeOrchestrationV2Thread } from "../ws.ts";
import { makeRemoteOrchestration } from "./RemoteOrchestration.ts";

import { adapter, createThread, instanceId, layer } from "./testkit/remoteSync.ts";

class MockApprovalError extends Schema.TaggedError<
  MockApprovalError,
  { readonly brand: unique symbol }
>()("MockApprovalError", {
  message: Schema.String,
}) {}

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

it.effect(
  "exposes model and coordinator tier status, supports one-click coordinator disable, and resolves host approvals atomically across remote surfaces",
  () =>
    Effect.gen(function* () {
      const { threadId, orchestrator } = yield* createThread("thread:remote-status-and-approvals");
      yield* orchestrator.dispatch({
        type: "thread.coordinator-mode.set",
        commandId: CommandId.make("pc:enable-collab"),
        threadId,
        coordinatorMode: {
          enabled: true,
          strategy: "auto",
          source: "user_menu",
          templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
        },
      });

      let pendingApprovals: Array<{
        requestId: string;
        kind: "host-settings-patch";
        pluginId: string;
        riskLevel: "high";
        reasons: ReadonlyArray<string>;
        summary: string;
        diffPreview: { before: unknown; after: unknown };
        requestedBy: { kind: "main-thread"; threadId: string };
        expectedMtimeMs: number;
        mutation: { kind: "host-settings-patch"; patch: Readonly<Record<string, unknown>> };
        status: "pending" | "approved" | "rejected" | "expired";
        createdAt: string;
        createdAtMs: number;
        expiresAt: string;
        expiresAtMs: number;
      }> = [
        {
          requestId: "req-host-1",
          kind: "host-settings-patch",
          pluginId: "host.settings",
          riskLevel: "high",
          reasons: ["high-risk-setting:defaultModelSelection"],
          summary: "Update default model on PC",
          diffPreview: {
            before: { defaultModelSelection: null },
            after: { defaultModelSelection: { instanceId: "fableai", model: "claude-opus" } },
          },
          requestedBy: { kind: "main-thread", threadId: "linked:a:thread-1" },
          expectedMtimeMs: 0,
          mutation: { kind: "host-settings-patch", patch: {} },
          status: "pending",
          createdAt: "2026-12-04T00:00:00.000Z",
          createdAtMs: 1,
          expiresAt: "2026-12-04T00:10:00.000Z",
          expiresAtMs: 600_001,
        },
      ];

      const resolvedActors: Array<string> = [];
      const mockControlPlane = {
        approvals: {
          listApprovals: () => Effect.succeed(pendingApprovals),
        },
        resolveApproval: (input: {
          readonly requestId: string;
          readonly decision: "approve" | "reject";
          readonly actor: { readonly kind: string; readonly actorId?: string };
        }) =>
          Effect.suspend(() => {
            const target = pendingApprovals.find((item) => item.requestId === input.requestId);
            if (!target || target.status !== "pending") {
              return Effect.fail(new MockApprovalError({ message: "Approval already resolved" }));
            }
            target.status = input.decision === "approve" ? "approved" : "rejected";
            resolvedActors.push(input.actor.actorId ?? input.actor.kind);
            return Effect.succeed({ request: target });
          }),
      } as unknown as Parameters<typeof makeRemoteOrchestration>[5] extends {
        readonly controlPlane?: infer C;
      }
        ? NonNullable<C>
        : never;

      const remote = makeRemoteOrchestration(
        orchestrator,
        yield* ApplicationEvents.OrchestrationEventStore,
        yield* ProjectStore.ProjectStoreV2,
        "unused-attachments",
        undefined,
        {
          controlPlane: mockControlPlane,
          getProviders: async () => [
            {
              instanceId,
              provider: "codex",
              displayName: "FableAI",
              enabled: true,
              status: "ready",
              models: [],
              supportsMultipleInstances: true,
            } as unknown as import("@cobyte/contracts").ServerProvider,
          ],
        },
      );
      const gateway = new RemoteGateway({ ...remote, audit: async () => {} });
      gateway.enable();
      const pairSurface = async () => {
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
      const ios = yield* Effect.promise(pairSurface);
      const desktopA = yield* Effect.promise(pairSurface);

      // 1. Heartbeat signals pending approval version and sync.shell exposes model + coordinator + hostApprovals.
      const hb = (yield* Effect.promise(() => ios("hb"))) as {
        seq: number;
        av?: number;
      };
      expect(hb.av).toBeGreaterThan(0);

      const shell = (yield* Effect.promise(() => ios("sync.shell"))) as {
        threads: Array<{
          id: string;
          model?: { providerLabel: string; model: string };
          coordinator?: { enabled: boolean; strategy: string };
        }>;
        hostApprovals?: Array<{ requestId: string; status: string }>;
      };
      const row = shell.threads.find((t) => t.id === threadId);
      expect(row?.model?.providerLabel).toBe("FableAI");
      expect(row?.coordinator?.enabled).toBe(true);
      expect(row?.coordinator?.strategy).toBe("auto");
      expect(shell.hostApprovals).toHaveLength(1);
      expect(shell.hostApprovals?.[0]?.requestId).toBe("req-host-1");

      // 2. One-click disable collaboration from iOS turns off coordinator mode immediately.
      yield* Effect.promise(() =>
        ios("thread.coordinator.set", {
          commandId: "44444444-4444-4444-8444-444444444444",
          enabled: false,
        }),
      );
      const threadAfter = (yield* Effect.promise(() => desktopA("sync.thread"))) as {
        model?: { providerLabel: string };
        coordinator?: { enabled: boolean; strategy: string };
      };
      expect(threadAfter.model?.providerLabel).toBe("FableAI");
      expect(threadAfter.coordinator?.enabled).toBe(false);
      expect(threadAfter.coordinator?.strategy).toBe("off");

      // 3. Resolving host approval from iOS succeeds once; second resolution from desktopA is rejected.
      const resolved = (yield* Effect.promise(() =>
        ios("host.approval.respond", {
          commandId: "55555555-5555-4555-8555-555555555555",
          requestId: "req-host-1",
          decision: "approve",
        }),
      )) as { status: string };
      expect(resolved.status).toBe("approved");
      expect(resolvedActors).toHaveLength(1);
      yield* Effect.promise(() =>
        expect(
          desktopA("host.approval.respond", {
            commandId: "66666666-6666-4666-8666-666666666666",
            requestId: "req-host-1",
            decision: "approve",
          }),
        ).rejects.toThrow(),
      );

      // Heartbeat no longer carries `av` once all pending approvals are resolved.
      const hbAfter = (yield* Effect.promise(() => desktopA("hb"))) as {
        seq: number;
        av?: number;
      };
      expect(hbAfter.av).toBeUndefined();
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "enforces full vs supervised device access on full-access threads and supports runtime, model/reasoning, coordinator, and project-optional thread creation",
  () =>
    Effect.gen(function* () {
      const { orchestrator, threadId } = yield* createThread("thread:full-access-1");
      const projects = yield* ProjectStore.ProjectStoreV2;
      const events = yield* ApplicationEvents.OrchestrationEventStore;

      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("raise:full-access-1"),
        threadId,
        runtimeMode: "full-access",
      });

      const remote = makeRemoteOrchestration(
        orchestrator,
        events,
        projects,
        "/tmp/unused-attachments",
        undefined,
        {
          getProviders: async () => [
            {
              instanceId,
              driver: ProviderDriverKind.make("codex"),
              displayName: "Codex",
              enabled: true,
              installed: true,
              version: "1.0.0",
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-01-01T00:00:00.000Z",
              models: [
                {
                  slug: "gpt-5",
                  name: "GPT-5",
                  isCustom: false,
                  capabilities: {
                    optionDescriptors: [
                      {
                        id: "reasoningEffort",
                        label: "Reasoning",
                        type: "select",
                        role: "reasoning",
                        currentValue: "medium",
                        options: [
                          { id: "low", label: "Low" },
                          { id: "medium", label: "Medium" },
                          { id: "high", label: "High" },
                        ],
                      },
                    ],
                  },
                },
              ],
              slashCommands: [],
              skills: [],
            },
          ],
        },
      );
      const gateway = new RemoteGateway({ ...remote, audit: async () => {} });
      gateway.enable();

      const pairWithAccess = async (access: "chat" | "full") => {
        const invite = await gateway.invite();
        const client = await beginPair(invite);
        await gateway.handle(client.hello);
        await gateway.confirm(client.session.deviceId, client.sas, access);
        await gateway.handle(
          await sealRequest(client.session, "pair.confirm", { sas: client.sas }),
        );
        return async (op: RemoteOperation, params: Record<string, unknown> = {}) => {
          const req = await sealRequest(client.session, op, params);
          return openReply(
            client.session,
            req,
            (await gateway.handle(req)) as Parameters<typeof openReply>[2],
          );
        };
      };

      const supervisedIos = yield* Effect.promise(() => pairWithAccess("chat"));
      const fullIos = yield* Effect.promise(() => pairWithAccess("full"));

      // Supervised device gets an explicit 422 refusal on a full-access thread.
      yield* Effect.promise(() =>
        expect(
          supervisedIos("message.send", {
            threadId,
            commandId: "77777777-7777-4777-8777-777777777777",
            text: "Should be refused",
          }),
        ).rejects.toThrow(/Full control/i),
      );

      // Full-control device succeeds on full-access thread and can update runtime, model + reasoning, and coordinator.
      const sent = yield* Effect.promise(() =>
        fullIos("message.send", {
          threadId,
          commandId: "88888888-8888-4888-8888-888888888888",
          text: "Sent from full-control iPhone",
        }),
      );
      expect(sent).toMatchObject({ seq: expect.any(Number) });

      yield* Effect.promise(() =>
        fullIos("thread.runtime-mode.set", {
          threadId,
          commandId: "99999999-9999-4999-8999-999999999999",
          runtimeMode: "auto",
        }),
      );
      yield* Effect.promise(() =>
        fullIos("thread.model.set", {
          threadId,
          commandId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          providerInstanceId: instanceId,
          model: "gpt-5",
          reasoningOptionId: "reasoningEffort",
          reasoningEffort: "high",
        }),
      );
      yield* Effect.promise(() =>
        fullIos("thread.coordinator.set", {
          threadId,
          commandId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          enabled: true,
          strategy: "background_split",
          childRuntimeMode: "auto-accept-edits",
          planReview: "single_turn",
        }),
      );

      const snapshot = (yield* Effect.promise(() => fullIos("sync.thread", { threadId }))) as {
        deviceAccess?: string;
        runtimeMode?: string;
        model?: { model: string; reasoningEffort?: string };
        coordinator?: {
          enabled: boolean;
          strategy: string;
          childRuntimeMode?: string;
          planReview?: string;
        };
        availableModels?: Array<{ model: string; reasoningOptionId?: string }>;
      };
      expect(snapshot.deviceAccess).toBe("full");
      expect(snapshot.runtimeMode).toBe("auto");
      expect(snapshot.model?.model).toBe("gpt-5");
      expect(snapshot.model?.reasoningEffort).toBe("high");
      expect(snapshot.coordinator?.enabled).toBe(true);
      expect(snapshot.coordinator?.strategy).toBe("background_split");
      expect(snapshot.coordinator?.childRuntimeMode).toBe("auto-accept-edits");
      expect(snapshot.coordinator?.planReview).toBe("single_turn");
      expect(snapshot.availableModels?.[0]).toMatchObject({
        model: "gpt-5",
        reasoningOptionId: "reasoningEffort",
      });

      // Subtask childRuntimeMode cannot exceed the parent thread's runtimeMode ("auto").
      yield* Effect.promise(() =>
        expect(
          fullIos("thread.coordinator.set", {
            threadId,
            commandId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb0",
            enabled: true,
            strategy: "auto",
            childRuntimeMode: "full-access",
          }),
        ).rejects.toThrow(/cannot exceed thread permission mode/i),
      );

      // Legacy strategy names sent by older clients normalize cleanly to current selectable strategies.
      yield* Effect.promise(() =>
        fullIos("thread.coordinator.set", {
          threadId,
          commandId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1",
          enabled: true,
          strategy: "model_relay",
        }),
      );
      const legacySnapshot = (yield* Effect.promise(() =>
        fullIos("sync.thread", { threadId, omitCatalog: true }),
      )) as {
        coordinator?: { enabled: boolean; strategy: string };
        availableModels?: unknown[];
      };
      expect(legacySnapshot.coordinator?.enabled).toBe(true);
      expect(legacySnapshot.coordinator?.strategy).toBe("auto");
      expect(legacySnapshot.availableModels).toBeUndefined();

      // Project-optional thread creation works without passing projectId.
      const created = (yield* Effect.promise(() =>
        fullIos("thread.create", {
          commandId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
          title: "Flat Mobile Thread",
        }),
      )) as { threadId: string; projectId: string; runtimeMode: string };
      expect(created.threadId).toContain("remote-");
      expect(created.projectId).toBe("project:remote-sync");
      expect(created.runtimeMode).toBe("full-access");

      // Fork a sidechat and a subtask child to verify sync.shell lineage metadata separates children from top-level threads.
      const sideChatId = ThreadId.make("thread:remote-sidechat-1");
      const subtaskId = ThreadId.make("thread:remote-subtask-1");
      yield* orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("pc:fork-sidechat"),
        sourceThreadId: threadId,
        targetThreadId: sideChatId,
        sourcePoint: { type: "latest_stable" },
        title: "Quick Sidechat",
        sideChat: true,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("pc:fork-subtask"),
        sourceThreadId: threadId,
        targetThreadId: subtaskId,
        sourcePoint: { type: "latest_stable" },
        title: "Worker Subtask",
        subtask: true,
        createdBy: "agent",
        creationSource: "mcp",
      });

      const shell = (yield* Effect.promise(() => fullIos("sync.shell"))) as {
        deviceAccess?: string;
        threads: Array<{
          id: string;
          updatedAtMs: number;
          parentThreadId?: string;
          relationshipToParent?: string;
          sideChat?: boolean;
          isChild?: boolean;
        }>;
      };
      expect(shell.deviceAccess).toBe("full");
      expect(shell.threads.length).toBeGreaterThanOrEqual(4);
      expect(shell.threads[0]!.updatedAtMs).toBeGreaterThanOrEqual(shell.threads[1]!.updatedAtMs);
      expect(shell.threads.find((t) => t.id === threadId)?.isChild).toBeUndefined();
      expect(shell.threads.find((t) => t.id === created.threadId)?.isChild).toBeUndefined();
      expect(shell.threads.find((t) => t.id === sideChatId)).toMatchObject({
        parentThreadId: threadId,
        sideChat: true,
        isChild: true,
      });
      expect(shell.threads.find((t) => t.id === subtaskId)).toMatchObject({
        parentThreadId: threadId,
        relationshipToParent: "subtask",
        isChild: true,
      });

      // sync.thread with includeChildren=true returns childThreads inline in one round-trip.
      const inlineThread = (yield* Effect.promise(() =>
        fullIos("sync.thread", { threadId, includeChildren: true, omitCatalog: true }),
      )) as {
        seq: number;
        childThreads?: Array<{ id: string; relationshipToParent?: string; sideChat?: boolean }>;
      };
      expect(inlineThread.childThreads?.map((c) => c.id)).toEqual(
        expect.arrayContaining([sideChatId, subtaskId]),
      );
      const unchangedInline = (yield* Effect.promise(() =>
        fullIos("sync.thread", {
          threadId,
          afterSequence: inlineThread.seq,
          includeChildren: true,
          omitCatalog: true,
        }),
      )) as { unchanged?: boolean };
      expect(unchangedInline.unchanged).toBe(true);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "streams live message deltas and coordinator child subtask updates over persistent watch=true SSE even when opened while idle",
  () =>
    Effect.gen(function* () {
      const { threadId, orchestrator } = yield* createThread("thread:remote-live-watch");
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const remote = makeRemoteOrchestration(
        orchestrator,
        yield* ApplicationEvents.OrchestrationEventStore,
        yield* ProjectStore.ProjectStoreV2,
        "unused-attachments",
      );
      const gateway = new RemoteGateway({ ...remote, audit: async () => {} });
      gateway.enable();

      const invite = yield* Effect.promise(() => gateway.invite());
      const client = yield* Effect.promise(() => beginPair(invite));
      yield* Effect.promise(async () => {
        await gateway.handle(client.hello);
        await gateway.confirm(client.session.deviceId, client.sas, "full");
        await gateway.handle(
          await sealRequest(client.session, "pair.confirm", { sas: client.sas }),
        );
      });

      const initialSeq = yield* orchestrator.getThreadEventSequence(threadId);
      // @effect-diagnostics-next-line abortControllerInEffect:off -- Simulates an external client AbortSignal over openEvents.
      const controller = new AbortController();
      const streamWire = yield* Effect.promise(() =>
        sealRequest(client.session, "stream.thread", {
          threadId,
          afterSequence: initialSeq,
          watch: true,
        }),
      );
      const iterator = yield* Effect.promise(() =>
        gateway.openEvents(streamWire, controller.signal),
      );

      const nextDecryptedEvent = async () => {
        const step = await iterator.next();
        if (step.done) throw new Error("Expected live watch SSE frame, got EOF");
        return (await openReply(
          client.session,
          streamWire,
          step.value as Parameters<typeof openReply>[2],
        )) as {
          seq: number;
          running?: boolean;
          messages?: Array<{ id: string; role: string; text: string }>;
          threads?: Array<{ id: string; relationshipToParent?: string }>;
        };
      };

      // 1. User sends a message on an initially idle thread while watch=true stream is already open.
      const sendWire = yield* Effect.promise(() =>
        sealRequest(client.session, "message.send", {
          threadId,
          commandId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          text: "Hello from iPhone",
        }),
      );
      yield* Effect.promise(() => gateway.handle(sendWire));

      const firstPush = yield* Effect.promise(nextDecryptedEvent);
      expect(firstPush.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
            text: "Hello from iPhone",
          }),
        ]),
      );

      // 2. Assistant streams reply chunks and spawns a coordinator child subtask across an idle delegation gap.
      const subtaskId = ThreadId.make("thread:watch-subtask-1");
      yield* orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("pc:watch-subtask"),
        sourceThreadId: threadId,
        targetThreadId: subtaskId,
        sourcePoint: { type: "latest_stable" },
        title: "L1 Specialist Subtask",
        subtask: true,
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* sink.write({
        events: [
          {
            id: EventId.make("watch:assistant-reply-1"),
            type: "message.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: MessageId.make("assistant-msg-1"),
              threadId,
              createdBy: "agent",
              creationSource: "provider",
              role: "assistant",
              text: "Instant pushed reply without extra sync.thread RTT!",
              runId: null,
              nodeId: null,
              streaming: false,
              createdAt: now,
              updatedAt: now,
              attachments: [],
            },
          },
        ],
      });

      const seenTexts: string[] = [];
      const seenChildIds: string[] = [];
      for (let i = 0; i < 4 && (seenTexts.length === 0 || seenChildIds.length === 0); i += 1) {
        const frame = yield* Effect.promise(nextDecryptedEvent);
        for (const msg of frame.messages ?? []) {
          if (msg.id === "assistant-msg-1") seenTexts.push(msg.text);
        }
        for (const child of frame.threads ?? []) {
          seenChildIds.push(child.id);
        }
      }

      controller.abort();
      yield* Effect.promise(() => iterator.return?.().catch(() => undefined) ?? Promise.resolve());

      expect(seenTexts).toContain("Instant pushed reply without extra sync.thread RTT!");
      expect(seenChildIds).toContain(subtaskId);
    }).pipe(Effect.provide(layer)),
);
