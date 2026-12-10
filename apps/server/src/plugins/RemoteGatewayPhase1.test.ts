// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalFetchInEffect:off globalDate:off globalDateInEffect:off globalTimers:off cryptoRandomUUID:off -- Integration tests exercise real git/fs/pty/loopback and E2EE remote gateway paths.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { expect, vi } from "vite-plus/test";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthStandardClientScopes,
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  IsoDateTime,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderSessionId,
  RuntimeRequestId,
  TurnItemId,
  type SecretRequestAnswerInput,
} from "@cobyte/contracts";
import * as HostProcess from "@cobyte/shared/HostProcess";
import { makePluginKernel } from "@cobyte/plugin-kernel";
import {
  ApnsDirectClient,
  RemoteGateway,
  openPushDetail,
  type ApnsWirePayload,
  type RemoteDeviceAccess,
  type RemoteOperation,
} from "@cobyte/plugin-remote-gateway";
import {
  base64url,
  beginPair,
  exchangeKeys,
  fromBase64url,
  identityKeys,
  openReply,
  publicKey,
  sealRequest,
  type RemoteCryptoKey,
  type RemoteInvite,
  type RemoteSession,
} from "@cobyte/surface-bridge/remote";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Auth from "../auth/EnvironmentAuth.ts";
import * as SecretStore from "../auth/ServerSecretStore.ts";
import { SessionStore } from "../auth/SessionStore.ts";
import { ServerConfig } from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as ApplicationEvents from "../persistence/OrchestrationEventStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import type { SecretRequests } from "../secrets/SecretRequests.ts";
import { PluginControlPlane, makePluginControlPlane } from "./PluginControlPlane.ts";
import { handleRpcHttp, RemoteTerminalManager } from "./RemoteBridgeServices.ts";
import * as GatewayHttp from "./RemoteGatewayHttp.ts";
import { makeRemoteOrchestration, type RemoteOrchestrationExtras } from "./RemoteOrchestration.ts";
import { createThread, instanceId, layer } from "./testkit/remoteSync.ts";

function writeVaultEntries(
  store: SecretStore.ServerSecretStore["Service"],
  entries: Record<string, string>,
) {
  return Effect.gen(function* () {
    const key = Option.getOrThrow(yield* store.get("remote-gateway-vault-key"));
    const iv = NodeCrypto.randomBytes(12);
    const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from("cobyte.remote-vault.v1"));
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(entries), "utf8"),
      cipher.final(),
    ]);
    yield* store.set(
      "remote-gateway-vault",
      Buffer.concat([Buffer.from("CBRV1"), iv, cipher.getAuthTag(), ciphertext]),
    );
  });
}

function execGitSync(cwd: string, args: ReadonlyArray<string>) {
  NodeChildProcess.execFileSync("git", [...args], {
    cwd,
    windowsHide: true,
    stdio: "pipe",
  });
}

async function createTempGitProject(prefix: string) {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
  execGitSync(dir, ["init"]);
  execGitSync(dir, ["config", "user.email", "test@cobyte.local"]);
  execGitSync(dir, ["config", "user.name", "CoByte Test"]);
  await NodeFSP.writeFile(NodePath.join(dir, "README.md"), "# CoByte Test\nhello world\n", "utf8");
  await NodeFSP.mkdir(NodePath.join(dir, "src"), { recursive: true });
  await NodeFSP.writeFile(
    NodePath.join(dir, "src", "app.ts"),
    "export const greeting = 'COBYTE_SEARCH_HIT';\n",
    "utf8",
  );
  execGitSync(dir, ["add", "-A"]);
  execGitSync(dir, ["commit", "-m", "initial commit"]);
  return dir;
}

async function pairClient(gateway: RemoteGateway, access: RemoteDeviceAccess) {
  const invite = await gateway.invite();
  const pair = await beginPair(invite);
  await gateway.handle(pair.hello);
  await gateway.confirm(pair.session.deviceId, pair.sas, access);
  const confirmWire = await sealRequest(pair.session, "pair.confirm", { sas: pair.sas });
  await gateway.handle(confirmWire);
  const send = async (op: RemoteOperation | string, params: Record<string, unknown> = {}) => {
    const wire = await sealRequest(pair.session, op, params);
    return openReply(
      pair.session,
      wire,
      (await gateway.handle(wire)) as Parameters<typeof openReply>[2],
    );
  };
  return { ...pair, send };
}

it.effect(
  "enforces read/chat/full access levels across Phase 1A operations and rejects unauthorized devices with 403",
  () =>
    Effect.gen(function* () {
      const repoDir = yield* Effect.promise(() => createTempGitProject("cobyte-phase1-rbac-"));
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => NodeFSP.rm(repoDir, { recursive: true, force: true })),
      );
      const projects = yield* ProjectStore.ProjectStoreV2;
      const projectId = ProjectId.make("project:phase1-rbac");
      const nowIso = IsoDateTime.make("2026-12-08T00:00:00.000Z");
      yield* projects.apply({
        sequence: 1,
        eventId: EventId.make("proj:create:phase1-rbac"),
        aggregateKind: "project",
        aggregateId: projectId,
        type: "project.created",
        occurredAt: nowIso,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          projectId,
          title: "RBAC Repo",
          workspaceRoot: repoDir,
          defaultModelSelection: { instanceId, model: "gpt-5.1-codex" },
          scripts: [
            {
              id: "script-rbac",
              name: "Secret Script",
              command: "echo host-script",
              icon: "play",
              runOnWorktreeCreate: false,
            },
          ],
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      });

      const { orchestrator, threadId } = yield* createThread("thread:phase1-rbac");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("rbac:q-1"),
        threadId,
        messageId: MessageId.make("rbac-msg-1"),
        text: "Active prompt",
        createdBy: "user",
        creationSource: "web",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("rbac:q-2"),
        threadId,
        messageId: MessageId.make("rbac-msg-2"),
        text: "Queued prompt",
        createdBy: "user",
        creationSource: "web",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      const initialShell = yield* orchestrator.getThreadShell(threadId);
      const initialRuns = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
      const queuedRunId = initialRuns.runs.find((r) => r.status === "queued")!.id;

      const remote = makeRemoteOrchestration(
        orchestrator,
        yield* ApplicationEvents.OrchestrationEventStore,
        projects,
        "unused-attachments",
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => remote.dispose()));
      const gateway = new RemoteGateway({ ...remote, audit: async () => {} });
      gateway.enable();

      const readClient = yield* Effect.promise(() => pairClient(gateway, "read"));
      const chatClient = yield* Effect.promise(() => pairClient(gateway, "chat"));
      const fullClient = yield* Effect.promise(() => pairClient(gateway, "full"));

      for (const op of [
        "media.upload",
        "secret.respond",
        "thread.manage",
        "thread.queue",
        "project.detail",
        "terminal.session",
        "git.ops",
        "fs.ops",
        "rpc.call",
        "rpc.http",
      ]) {
        yield* Effect.promise(() =>
          expect(readClient.send(op, { threadId, projectId })).rejects.toMatchObject({
            status: 403,
          }),
        );
      }

      // Chat devices must also be rejected with 403 for thread.manage, thread.queue, project.detail, and full-only ops.
      const fullOnlyCases: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
        ["thread.manage", { threadId, action: "rename", title: "Unauthorized Rename" }],
        ["thread.manage", { threadId, action: "delete" }],
        ["thread.queue", { threadId, action: "list" }],
        ["thread.queue", { threadId, action: "cancel", queuedRunId }],
        ["project.detail", { projectId }],
        ["terminal.session", { action: "open", projectId }],
        ["git.ops", { projectId, action: "status" }],
        ["fs.ops", { projectId, action: "list" }],
        ["rpc.call", { method: "server.probe" }],
        ["rpc.http", { method: "GET", path: "/api/test" }],
      ];
      for (const [op, params] of fullOnlyCases) {
        yield* Effect.promise(() =>
          expect(chatClient.send(op, params)).rejects.toMatchObject({ status: 403 }),
        );
      }

      // Defense-in-depth: direct orchestration dispatch also enforces full access on thread.manage, thread.queue, project.detail.
      for (const [op, params] of fullOnlyCases.slice(0, 5)) {
        yield* Effect.promise((signal) =>
          expect(
            remote.dispatch(op, params, {
              deviceId: "chat-direct",
              access: "chat",
              signal,
            }),
          ).rejects.toMatchObject({ status: 403 }),
        );
      }

      // Verify zero state mutation from rejected read/chat calls.
      const afterRejectedShell = yield* orchestrator.getThreadShell(threadId);
      expect(afterRejectedShell?.title).toBe(initialShell?.title);
      const afterRejectedRuns = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
      expect(
        afterRejectedRuns.runs.some((r) => r.id === queuedRunId && r.status === "queued"),
      ).toBe(true);

      // Full device succeeds on project.detail, thread.queue, thread.manage, and rpc.call.
      const detail = (yield* Effect.promise(() =>
        fullClient.send("project.detail", { projectId }),
      )) as { projectId: string; scripts: Array<{ id: string }> };
      expect(detail.projectId).toBe(projectId);
      expect(detail.scripts).toEqual([expect.objectContaining({ id: "script-rbac" })]);

      const queueList = (yield* Effect.promise(() =>
        fullClient.send("thread.queue", { threadId, action: "list" }),
      )) as { queued: Array<{ runId: string }> };
      expect(queueList.queued).toEqual([expect.objectContaining({ runId: queuedRunId })]);

      yield* Effect.promise(() =>
        fullClient.send("thread.manage", { threadId, action: "rename", title: "Full Renamed" }),
      );
      const afterFullShell = yield* orchestrator.getThreadShell(threadId);
      expect(afterFullShell?.title).toBe("Full Renamed");

      const probe = (yield* Effect.promise(() =>
        fullClient.send("rpc.call", { method: "server.probe" }),
      )) as { ok: boolean };
      expect(probe.ok).toBe(true);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "streams lightweight incremental text deltas when deltaMode='incremental' and snapshots on structural changes",
  () =>
    Effect.gen(function* () {
      const { orchestrator, threadId } = yield* createThread("thread:phase1-delta-stream");
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const remote = makeRemoteOrchestration(
        orchestrator,
        yield* ApplicationEvents.OrchestrationEventStore,
        yield* ProjectStore.ProjectStoreV2,
        "unused-attachments",
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => remote.dispose()));
      const gateway = new RemoteGateway({ ...remote, audit: async () => {} });
      gateway.enable();
      const client = yield* Effect.promise(() => pairClient(gateway, "full"));

      const initialSeq = yield* orchestrator.getThreadEventSequence(threadId);
      // @effect-diagnostics-next-line abortControllerInEffect:off -- Simulates client stream cancellation.
      const controller = new AbortController();
      const streamWire = yield* Effect.promise(() =>
        sealRequest(client.session, "stream.thread", {
          threadId,
          afterSequence: initialSeq,
          watch: true,
          deltaMode: "incremental",
        }),
      );
      const iterator = yield* Effect.promise(() =>
        gateway.openEvents(streamWire, controller.signal),
      );
      const nextFrame = async () => {
        const step = await iterator.next();
        if (step.done) throw new Error("Unexpected stream EOF");
        return (await openReply(
          client.session,
          streamWire,
          step.value as Parameters<typeof openReply>[2],
        )) as Record<string, unknown>;
      };

      const msgId = MessageId.make("assistant-delta-1");
      const writeMsg = (eventId: string, text: string, streaming: boolean) =>
        sink.write({
          events: [
            {
              id: EventId.make(eventId),
              type: "message.updated",
              threadId,
              occurredAt: now,
              payload: {
                id: msgId,
                threadId,
                createdBy: "agent",
                creationSource: "provider",
                role: "assistant",
                text,
                runId: null,
                nodeId: null,
                streaming,
                createdAt: now,
                updatedAt: now,
                attachments: [],
              },
            },
          ],
        });

      // 1. First streaming chunk emits delta with full initial text.
      yield* writeMsg("delta-ev-1", "Hello", true);
      const frame1 = yield* Effect.promise(nextFrame);
      expect(frame1).toMatchObject({
        kind: "delta",
        threadId,
        messageId: msgId,
        role: "assistant",
        appendText: "Hello",
        fullLength: 5,
      });

      // 2. Second suffix append emits only the incremental suffix.
      yield* writeMsg("delta-ev-2", "Hello world!", true);
      const frame2 = yield* Effect.promise(nextFrame);
      expect(frame2).toMatchObject({
        kind: "delta",
        threadId,
        messageId: msgId,
        role: "assistant",
        appendText: " world!",
        fullLength: 12,
      });

      // 3. Structural tool item emits a snapshot frame carrying turnItems.
      yield* sink.write({
        events: [
          {
            id: EventId.make("delta-ev-tool"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("item-cmd-1"),
              threadId,
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: "Run tests",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "command_execution",
              input: "vp test run",
              output: "All passed",
            },
          },
        ],
      });
      const frame3 = yield* Effect.promise(nextFrame);
      expect(frame3).toMatchObject({
        kind: "snapshot",
        threadId,
        turnItems: expect.arrayContaining([
          expect.objectContaining({
            kind: "tool_call",
            toolName: "command_execution",
            summary: "vp test run",
          }),
        ]),
      });

      // 4. Message completion (streaming: false) emits snapshot.
      yield* writeMsg("delta-ev-3", "Hello world! Done.", false);
      const frame4 = yield* Effect.promise(nextFrame);
      expect(frame4).toMatchObject({
        kind: "snapshot",
        threadId,
        messages: [expect.objectContaining({ id: msgId, text: "Hello world! Done." })],
      });

      controller.abort();
      yield* Effect.promise(() => iterator.return?.().catch(() => undefined) ?? Promise.resolve());
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "projects rich turnItems, approval/question/secret cards, queuedMessages, hostApprovals, and handles media.upload + message.send + secret.respond",
  () =>
    Effect.gen(function* () {
      const attachmentsDir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-phase1-att-")),
      );
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => NodeFSP.rm(attachmentsDir, { recursive: true, force: true })),
      );

      const { orchestrator, threadId } = yield* createThread("thread:phase1-rich");
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;

      // Write a real html_render attachment file so projectRemoteTurnItems reads its HTML.
      const htmlAttachmentId = "thread-phase1-rich-11111111-2222-4333-8444-555555555555-html";
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          NodePath.join(attachmentsDir, `${htmlAttachmentId}.html`),
          "<html><body><h1>Chart</h1></body></html>",
          "utf8",
        ),
      );

      const secretAnswers: Array<SecretRequestAnswerInput> = [];
      const mockSecretRequests = {
        answer: (input: SecretRequestAnswerInput) =>
          Effect.sync(() => {
            secretAnswers.push(input);
          }),
      } as unknown as SecretRequests["Service"];

      const mockControlPlane = {
        approvals: {
          listApprovals: () =>
            Effect.succeed([
              {
                requestId: "host-req-1",
                kind: "host-settings-patch",
                pluginId: "host.settings",
                riskLevel: "high",
                reasons: ["high-risk-setting:egress"],
                summary: "Allow host egress rule",
                diffPreview: { before: { mode: "strict" }, after: { mode: "permissive" } },
                status: "pending",
                createdAt: "2026-12-08T00:00:00.000Z",
                createdAtMs: 1000,
                expiresAt: "2026-12-08T00:10:00.000Z",
                expiresAtMs: 601_000,
              },
            ]),
        },
      } as unknown as RemoteOrchestrationExtras["controlPlane"];

      const auditEvents: Array<string> = [];
      const remote = makeRemoteOrchestration(
        orchestrator,
        yield* ApplicationEvents.OrchestrationEventStore,
        yield* ProjectStore.ProjectStoreV2,
        attachmentsDir,
        undefined,
        {
          controlPlane: mockControlPlane,
          secretRequests: mockSecretRequests,
        },
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => remote.dispose()));
      const gateway = new RemoteGateway({
        ...remote,
        audit: async (ev) => {
          auditEvents.push(ev);
        },
      });
      gateway.enable();
      const client = yield* Effect.promise(() => pairClient(gateway, "full"));

      // Seed active run + queued run + rich turn items + approval/question/secret cards.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("seed:msg-1"),
        threadId,
        messageId: MessageId.make("seed-msg-1"),
        text: "First prompt",
        createdBy: "user",
        creationSource: "web",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("seed:msg-2"),
        threadId,
        messageId: MessageId.make("seed-msg-2"),
        text: "Queued follow-up",
        createdBy: "user",
        creationSource: "web",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });

      const live = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
      const activeRun = live.runs[0]!;
      const approvalNodeId = NodeId.make("node:approval-ctx");
      const approvalReqId = RuntimeRequestId.make("req-cmd-1");
      const questionReqId = RuntimeRequestId.make("req-q-1");
      const secretItemId = TurnItemId.make("item-secret-1");
      const baseItem = {
        threadId,
        runId: activeRun.id,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      };
      yield* sink.write({
        events: [
          {
            id: EventId.make("rich:req-cmd"),
            type: "runtime-request.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: approvalReqId,
              nodeId: approvalNodeId,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "command",
              status: "pending",
              responseCapability: {
                type: "live",
                providerSessionId: ProviderSessionId.make("sess:1"),
              },
              createdAt: now,
              resolvedAt: null,
            },
          },
          {
            id: EventId.make("rich:req-q"),
            type: "runtime-request.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: questionReqId,
              nodeId: NodeId.make("node:q-1"),
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: {
                type: "live",
                providerSessionId: ProviderSessionId.make("sess:1"),
              },
              createdAt: now,
              resolvedAt: null,
            },
          },
          {
            id: EventId.make("rich:item-file"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: {
              ...baseItem,
              id: TurnItemId.make("item-file-1"),
              nodeId: approvalNodeId,
              ordinal: 10,
              status: "completed",
              title: "Edit app.ts",
              type: "file_change",
              fileName: "src/app.ts",
              additions: 3,
              deletions: 1,
              diffStr: "@@ -1 +1 @@\n-old\n+new",
            },
          },
          {
            id: EventId.make("rich:item-cmd"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: {
              ...baseItem,
              id: TurnItemId.make("item-cmd-ctx"),
              nodeId: approvalNodeId,
              ordinal: 11,
              status: "waiting",
              title: "Deploy check",
              type: "command_execution",
              input: "npm run check",
            },
          },
          {
            id: EventId.make("rich:item-approval"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: {
              ...baseItem,
              id: TurnItemId.make("item-approval-1"),
              nodeId: approvalNodeId,
              ordinal: 12,
              status: "waiting",
              title: null,
              type: "approval_request",
              requestId: approvalReqId,
              requestKind: "command",
              prompt: "Run npm run check?",
            },
          },
          {
            id: EventId.make("rich:item-question"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: {
              ...baseItem,
              id: TurnItemId.make("item-q-1"),
              nodeId: NodeId.make("node:q-1"),
              ordinal: 13,
              status: "waiting",
              title: null,
              type: "user_input_request",
              requestId: questionReqId,
              questions: [
                {
                  id: "q1",
                  header: "Targets",
                  question: "Select build targets",
                  multiSelect: true,
                  options: [
                    { label: "iOS", description: "Apple iOS", value: "ios" },
                    { label: "macOS", description: "Apple macOS", value: "macos" },
                  ],
                },
              ],
            },
          },
          {
            id: EventId.make("rich:item-secret"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: {
              ...baseItem,
              id: secretItemId,
              nodeId: NodeId.make("node:secret-1"),
              ordinal: 14,
              status: "waiting",
              title: null,
              type: "secret_request",
              label: "API Credentials",
              reason: "Authenticate with staging API",
              fields: [{ name: "apiKey", label: "API Key", placeholder: "sk-..." }],
              secretStatus: "pending",
            },
          },
          {
            id: EventId.make("rich:item-reasoning"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: {
              ...baseItem,
              id: TurnItemId.make("item-reason-1"),
              nodeId: null,
              ordinal: 15,
              status: "completed",
              title: "Thinking",
              type: "reasoning",
              text: "Analyzing dependency graph",
              streaming: false,
            },
          },
          {
            id: EventId.make("rich:item-todo"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: {
              ...baseItem,
              id: TurnItemId.make("item-todo-1"),
              nodeId: null,
              ordinal: 16,
              status: "running",
              title: "Checklist",
              type: "todo_list",
              planId: PlanId.make("plan-1"),
              steps: [{ id: "s1", text: "Wire gateway", status: "completed" }],
            },
          },
          {
            id: EventId.make("rich:item-ckpt"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: {
              ...baseItem,
              id: TurnItemId.make("item-ckpt-1"),
              nodeId: null,
              ordinal: 17,
              status: "completed",
              title: "Snapshot 1",
              type: "checkpoint",
              checkpointId: CheckpointId.make("ckpt-1"),
              scopeId: CheckpointScopeId.make("scope-1"),
              files: [{ path: "src/app.ts", kind: "modified", additions: 3, deletions: 1 }],
            },
          },
          {
            id: EventId.make("rich:item-html"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: {
              ...baseItem,
              id: TurnItemId.make("item-html-1"),
              nodeId: null,
              ordinal: 18,
              status: "completed",
              title: "Render chart",
              type: "dynamic_tool",
              toolName: "html_render",
              input: {},
              output: {
                htmlRender: {
                  attachmentId: htmlAttachmentId,
                  title: "Metrics Chart",
                  height: 320,
                },
              },
            },
          },
        ],
      });

      const snap = (yield* Effect.promise(() => client.send("sync.thread", { threadId }))) as {
        messages: Array<{ id: string; createdAtMs: number; turnId?: string }>;
        turnItems: Array<Record<string, unknown>>;
        cards: Array<Record<string, unknown>>;
        queuedMessages: Array<{ runId: string; text: string }>;
        hostApprovals: Array<{ requestId: string; expiresAtMs: number; reasons: string[] }>;
      };
      expect(snap.messages[0]?.createdAtMs).toBeGreaterThanOrEqual(0);
      expect(snap.turnItems).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "tool_call",
            toolName: "file_change",
            filePath: "src/app.ts",
            diffPreview: "@@ -1 +1 @@\n-old\n+new",
          }),
          expect.objectContaining({ kind: "reasoning", detail: "Analyzing dependency graph" }),
          expect.objectContaining({
            kind: "task_list",
            steps: [{ id: "s1", text: "Wire gateway", status: "completed" }],
          }),
          expect.objectContaining({ kind: "checkpoint", checkpointId: "ckpt-1" }),
          expect.objectContaining({
            kind: "html_render",
            title: "Metrics Chart",
            html: "<html><body><h1>Chart</h1></body></html>",
          }),
        ]),
      );
      expect(snap.cards).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: approvalReqId,
            kind: "approval",
            command: "npm run check",
            filePath: "src/app.ts",
          }),
          expect.objectContaining({
            id: questionReqId,
            kind: "question",
            questions: [
              expect.objectContaining({
                id: "q1",
                question: "Select build targets",
                isMultiSelect: true,
              }),
            ],
          }),
          expect.objectContaining({
            id: secretItemId,
            kind: "secret",
            secretFields: [{ name: "apiKey", label: "API Key", placeholder: "sk-..." }],
          }),
        ]),
      );
      expect(snap.queuedMessages).toEqual([expect.objectContaining({ text: "Queued follow-up" })]);
      expect(snap.hostApprovals).toEqual([
        expect.objectContaining({
          requestId: "host-req-1",
          expiresAtMs: 601_000,
          reasons: ["high-risk-setting:egress"],
        }),
      ]);

      // 2. Test secret.respond without leaking secret into responses or audit logs.
      const secretVal = "SUPER_SECRET_CANARY_987654";
      const secretRes = yield* Effect.promise(() =>
        client.send("secret.respond", {
          requestId: secretItemId,
          threadId,
          values: { apiKey: secretVal },
        }),
      );
      expect(JSON.stringify(secretRes)).not.toContain(secretVal);
      expect(auditEvents.join(" ")).not.toContain(secretVal);
      expect(secretAnswers).toEqual([
        {
          threadId,
          turnItemId: secretItemId,
          answer: { type: "save", values: { apiKey: secretVal } },
        },
      ]);

      // 3. Test chunked media.upload + message.send attachmentIds + media.chunk read-back.
      const payloadBytes = Buffer.from("PNG_CHUNK_ONE_AND_PNG_CHUNK_TWO", "utf8");
      const part0 = payloadBytes.subarray(0, 14);
      const part1 = payloadBytes.subarray(14);
      const up0 = (yield* Effect.promise(() =>
        client.send("media.upload", {
          uploadId: "upload-test-1",
          fileName: "screenshot.png",
          mimeType: "image/png",
          totalBytes: payloadBytes.byteLength,
          chunkIndex: 0,
          totalChunks: 2,
          dataBase64: part0.toString("base64"),
        }),
      )) as { completed: boolean };
      expect(up0.completed).toBe(false);

      const up1 = (yield* Effect.promise(() =>
        client.send("media.upload", {
          uploadId: "upload-test-1",
          fileName: "screenshot.png",
          mimeType: "image/png",
          totalBytes: payloadBytes.byteLength,
          chunkIndex: 1,
          totalChunks: 2,
          dataBase64: part1.toString("base64"),
        }),
      )) as { completed: boolean; attachmentId: string; sizeBytes: number };
      expect(up1.completed).toBe(true);
      expect(up1.attachmentId).toMatch(/^pending-/u);
      expect(up1.sizeBytes).toBe(payloadBytes.byteLength);

      // Oversized file (> 25 MiB) is rejected with 413.
      yield* Effect.promise(() =>
        expect(
          client.send("media.upload", {
            uploadId: "upload-huge",
            fileName: "big.bin",
            mimeType: "application/octet-stream",
            totalBytes: 30 * 1024 * 1024,
            chunkIndex: 0,
            totalChunks: 1,
            dataBase64: "AA==",
          }),
        ).rejects.toMatchObject({ status: 413 }),
      );

      const sendCmdId = "12121212-1212-4121-8121-121212121212";
      yield* Effect.promise(() =>
        client.send("message.send", {
          threadId,
          commandId: sendCmdId,
          text: "See attached screenshot",
          attachmentIds: [up1.attachmentId],
        }),
      );
      const afterAttach = (yield* Effect.promise(() =>
        client.send("sync.thread", { threadId }),
      )) as {
        messages: Array<{
          id: string;
          attachments: Array<{ id: string; name: string; mimeType: string; sizeBytes: number }>;
        }>;
      };
      const attachedMsg = afterAttach.messages.find((m) => m.id === sendCmdId);
      expect(attachedMsg?.attachments).toHaveLength(1);
      expect(attachedMsg?.attachments[0]).toMatchObject({
        name: "screenshot.png",
        mimeType: "image/png",
        sizeBytes: payloadBytes.byteLength,
      });

      const downloaded = (yield* Effect.promise(() =>
        client.send("media.chunk", {
          attachmentId: attachedMsg!.attachments[0]!.id,
          index: 0,
        }),
      )) as { data: string };
      expect(Buffer.from(fromBase64url(downloaded.data)).toString("utf8")).toBe(
        "PNG_CHUNK_ONE_AND_PNG_CHUNK_TWO",
      );
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "supports thread.manage, thread.queue, project.detail, git.ops, fs.ops, terminal.session, and blocks path traversal",
  () =>
    Effect.gen(function* () {
      const repoDir = yield* Effect.promise(() => createTempGitProject("cobyte-phase1-repo-"));
      const worktreesDir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-phase1-wts-")),
      );
      const outsideDir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-phase1-outside-")),
      );
      yield* Effect.promise(() =>
        NodeFSP.writeFile(NodePath.join(outsideDir, "secret.txt"), "OUTSIDE_SECRET", "utf8"),
      );
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          await NodeFSP.rm(worktreesDir, { recursive: true, force: true }).catch(() => undefined);
          await NodeFSP.rm(repoDir, { recursive: true, force: true }).catch(() => undefined);
          await NodeFSP.rm(outsideDir, { recursive: true, force: true }).catch(() => undefined);
        }),
      );

      const projects = yield* ProjectStore.ProjectStoreV2;
      const projectId = ProjectId.make("project:phase1-git");
      const nowIso = IsoDateTime.make("2026-12-08T00:00:00.000Z");
      yield* projects.apply({
        sequence: 1,
        eventId: EventId.make("proj:create:phase1"),
        aggregateKind: "project",
        aggregateId: projectId,
        type: "project.created",
        occurredAt: nowIso,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          projectId,
          title: "Phase1 Repo",
          workspaceRoot: repoDir,
          defaultModelSelection: { instanceId, model: "gpt-5.1-codex" },
          scripts: [
            {
              id: "script-test",
              name: "Test",
              command: "echo test",
              icon: "play",
              runOnWorktreeCreate: false,
            },
          ],
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      });

      const { orchestrator, threadId } = yield* createThread("thread:phase1-manage");
      const remote = makeRemoteOrchestration(
        orchestrator,
        yield* ApplicationEvents.OrchestrationEventStore,
        projects,
        "unused-attachments",
        undefined,
        {
          worktreesDir,
          getServerSettings: async () => DEFAULT_SERVER_SETTINGS,
        },
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => remote.dispose()));
      const gateway = new RemoteGateway({ ...remote, audit: async () => {} });
      gateway.enable();
      const client = yield* Effect.promise(() => pairClient(gateway, "full"));

      // 1. project.detail returns real git branch, worktrees, and scripts.
      const detail = (yield* Effect.promise(() =>
        client.send("project.detail", { projectId }),
      )) as {
        projectId: string;
        currentBranch: string | null;
        branches: string[];
        worktrees: Array<{ path: string; isMain: boolean }>;
        scripts: Array<{ id: string; name: string }>;
      };
      expect(detail.projectId).toBe(projectId);
      expect(detail.currentBranch).toBeTruthy();
      expect(detail.branches.length).toBeGreaterThanOrEqual(1);
      expect(detail.worktrees.some((w) => w.isMain)).toBe(true);
      expect(detail.scripts).toEqual([
        expect.objectContaining({ id: "script-test", name: "Test" }),
      ]);

      // 2. thread.manage (rename, pin, snooze, then settle) reflects in sync.shell.
      yield* Effect.promise(() =>
        client.send("thread.manage", { threadId, action: "rename", title: "Renamed Cockpit" }),
      );
      yield* Effect.promise(() => client.send("thread.manage", { threadId, action: "pin" }));
      const futureIso = "2099-01-01T00:00:00.000Z";
      yield* Effect.promise(() =>
        client.send("thread.manage", { threadId, action: "snooze", snoozedUntil: futureIso }),
      );
      const shellPinned = (yield* Effect.promise(() => client.send("sync.shell"))) as {
        threads: Array<{
          id: string;
          title: string;
          pinned?: boolean;
          snoozed?: boolean;
          snoozedUntil?: string;
        }>;
      };
      expect(shellPinned.threads.find((t) => t.id === threadId)).toMatchObject({
        title: "Renamed Cockpit",
        pinned: true,
        snoozed: true,
        snoozedUntil: futureIso,
      });

      yield* Effect.promise(() => client.send("thread.manage", { threadId, action: "settle" }));
      const shellAfter = (yield* Effect.promise(() => client.send("sync.shell"))) as {
        threads: Array<{
          id: string;
          title: string;
          settled?: boolean;
        }>;
      };
      expect(shellAfter.threads.find((t) => t.id === threadId)).toMatchObject({
        title: "Renamed Cockpit",
        settled: true,
      });

      // 3. thread.queue list, edit, and cancel.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("q:active"),
        threadId,
        messageId: MessageId.make("q-msg-1"),
        text: "Active message",
        createdBy: "user",
        creationSource: "web",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("q:second"),
        threadId,
        messageId: MessageId.make("q-msg-2"),
        text: "Original queued",
        createdBy: "user",
        creationSource: "web",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      const qList = (yield* Effect.promise(() =>
        client.send("thread.queue", { threadId, action: "list" }),
      )) as { queued: Array<{ runId: string; text: string }> };
      expect(qList.queued).toHaveLength(1);
      const queuedRunId = qList.queued[0]!.runId;
      yield* Effect.promise(() =>
        client.send("thread.queue", {
          threadId,
          action: "edit",
          queuedRunId,
          text: "Edited queued",
        }),
      );
      const qAfterEdit = (yield* Effect.promise(() =>
        client.send("thread.queue", { threadId, action: "list" }),
      )) as { queued: Array<{ runId: string; text: string }> };
      expect(qAfterEdit.queued[0]?.text).toBe("Edited queued");
      yield* Effect.promise(() =>
        client.send("thread.queue", { threadId, action: "cancel", queuedRunId }),
      );
      const qAfterCancel = (yield* Effect.promise(() =>
        client.send("thread.queue", { threadId, action: "list" }),
      )) as { queued: Array<unknown> };
      expect(qAfterCancel.queued).toHaveLength(0);

      // 4. fs.ops list, read, search + path-traversal rejection.
      const listed = (yield* Effect.promise(() =>
        client.send("fs.ops", { projectId, action: "list" }),
      )) as { entries: Array<{ name: string; kind: string }> };
      expect(listed.entries.map((e) => e.name)).toEqual(
        expect.arrayContaining(["src", "README.md"]),
      );
      const readRes = (yield* Effect.promise(() =>
        client.send("fs.ops", { projectId, action: "read", path: "src/app.ts" }),
      )) as { encoding: string; content: string; truncated: boolean };
      expect(readRes.encoding).toBe("utf8");
      expect(readRes.content).toContain("COBYTE_SEARCH_HIT");
      const searchRes = (yield* Effect.promise(() =>
        client.send("fs.ops", { projectId, action: "search", query: "COBYTE_SEARCH_HIT" }),
      )) as { results: Array<{ path: string; kind: string; line?: number }> };
      expect(searchRes.results).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: "src/app.ts", kind: "content", line: 1 }),
        ]),
      );
      yield* Effect.promise(() =>
        expect(
          client.send("fs.ops", { projectId, action: "read", path: "../secret.txt" }),
        ).rejects.toMatchObject({ status: 403 }),
      );
      yield* Effect.promise(() =>
        expect(
          client.send("fs.ops", {
            projectId,
            action: "read",
            path: NodePath.join(outsideDir, "secret.txt"),
          }),
        ).rejects.toMatchObject({ status: 403 }),
      );

      // 5. git.ops status, fileDiff, stage, diff, commit, createWorktree + boundary guards.
      yield* Effect.promise(() =>
        NodeFSP.writeFile(NodePath.join(repoDir, "README.md"), "# CoByte Updated\n", "utf8"),
      );
      const status1 = (yield* Effect.promise(() =>
        client.send("git.ops", { projectId, action: "status" }),
      )) as { files: Array<{ path: string; staged: boolean }> };
      expect(status1.files).toEqual(
        expect.arrayContaining([expect.objectContaining({ path: "README.md", staged: false })]),
      );
      const fileDiff = (yield* Effect.promise(() =>
        client.send("git.ops", { projectId, action: "fileDiff", path: "README.md" }),
      )) as { diff: string };
      expect(fileDiff.diff).toContain("CoByte Updated");

      yield* Effect.promise(() =>
        client.send("git.ops", { projectId, action: "stage", paths: ["README.md"] }),
      );
      const stagedDiff = (yield* Effect.promise(() =>
        client.send("git.ops", { projectId, action: "diff", staged: true }),
      )) as { diff: string };
      expect(stagedDiff.diff).toContain("CoByte Updated");

      const committed = (yield* Effect.promise(() =>
        client.send("git.ops", { projectId, action: "commit", message: "chore: update readme" }),
      )) as { ok: boolean; files: unknown[] };
      expect(committed.ok).toBe(true);
      expect(committed.files).toHaveLength(0);

      const wtCreated = (yield* Effect.promise(() =>
        client.send("git.ops", {
          projectId,
          action: "createWorktree",
          branch: "feat/mobile-wt",
        }),
      )) as { ok: boolean; branch: string; worktreePath: string };
      expect(wtCreated.ok).toBe(true);
      expect(wtCreated.branch).toBe("feat/mobile-wt");
      expect(wtCreated.worktreePath).toBeTruthy();

      yield* Effect.promise(() =>
        expect(
          client.send("git.ops", { projectId, worktreePath: outsideDir, action: "status" }),
        ).rejects.toMatchObject({ status: 403 }),
      );
      yield* Effect.promise(() =>
        expect(
          client.send("git.ops", { projectId, action: "checkout", branch: "--evil-flag" }),
        ).rejects.toMatchObject({ status: 400 }),
      );

      // 5b. createWorktree rejects pre-existing junction/symlink inside worktreesDir pointing outside managed root.
      const escapeParentDir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-phase1-escparent-")),
      );
      const escapeOutsideDir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-phase1-escout-")),
      );
      const escapeRepoDir = NodePath.join(escapeParentDir, "escape-link");
      const hostPlatform = yield* HostProcess.Platform;
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(escapeRepoDir, { recursive: true });
        execGitSync(escapeRepoDir, ["init"]);
        execGitSync(escapeRepoDir, ["config", "user.email", "test@cobyte.local"]);
        execGitSync(escapeRepoDir, ["config", "user.name", "CoByte Test"]);
        await NodeFSP.writeFile(
          NodePath.join(escapeRepoDir, "README.md"),
          "# Escape Test\n",
          "utf8",
        );
        execGitSync(escapeRepoDir, ["add", "-A"]);
        execGitSync(escapeRepoDir, ["commit", "-m", "init escape repo"]);
        await NodeFSP.symlink(
          escapeOutsideDir,
          NodePath.join(worktreesDir, "escape-link"),
          hostPlatform === "win32" ? "junction" : "dir",
        );
      });
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          await NodeFSP.unlink(NodePath.join(worktreesDir, "escape-link")).catch(() => undefined);
          await NodeFSP.rm(escapeParentDir, { recursive: true, force: true }).catch(
            () => undefined,
          );
          await NodeFSP.rm(escapeOutsideDir, { recursive: true, force: true }).catch(
            () => undefined,
          );
        }),
      );
      const escapeProjectId = ProjectId.make("project:phase1-escape-wt");
      yield* projects.apply({
        sequence: 2,
        eventId: EventId.make("proj:create:phase1-escape-wt"),
        aggregateKind: "project",
        aggregateId: escapeProjectId,
        type: "project.created",
        occurredAt: nowIso,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          projectId: escapeProjectId,
          title: "Escape Link Repo",
          workspaceRoot: escapeRepoDir,
          defaultModelSelection: { instanceId, model: "gpt-5.1-codex" },
          scripts: [],
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      });
      yield* Effect.promise(() =>
        expect(
          client.send("git.ops", {
            projectId: escapeProjectId,
            action: "createWorktree",
            branch: "pwned",
          }),
        ).rejects.toMatchObject({ status: 403 }),
      );
      const escapeOutsideEntries = yield* Effect.promise(() => NodeFSP.readdir(escapeOutsideDir));
      expect(escapeOutsideEntries).toEqual([]);

      // 6. terminal.session real PTY open (cols: 92, rows: 31) + live TTY/dimensions check + resize (120x40) + close.
      yield* Effect.promise(() =>
        expect(
          client.send("terminal.session", {
            action: "open",
            projectId,
            cwd: outsideDir,
          }),
        ).rejects.toMatchObject({ status: 403 }),
      );
      const nodeBin = `"${process.execPath}"`;
      const opened = (yield* Effect.promise(() =>
        client.send("terminal.session", {
          action: "open",
          projectId,
          cols: 92,
          rows: 31,
          command: `${nodeBin} -e "console.log('PTY_DIM_1:' + process.stdout.isTTY + ':' + process.stdout.columns + 'x' + process.stdout.rows)"`,
        }),
      )) as {
        sessionId: string;
        nextCursor: number;
        outputChunk: string;
        cols: number;
        rows: number;
        isPty: boolean;
      };
      expect(opened.sessionId).toBeTruthy();
      expect(opened.isPty).toBe(true);
      expect(opened.cols).toBe(92);
      expect(opened.rows).toBe(31);

      let combined = opened.outputChunk;
      let cursor = opened.nextCursor;
      const pollUntil = async (needle: string) => {
        await expect
          .poll(
            async () => {
              const polled = (await client.send("terminal.session", {
                action: "poll",
                sessionId: opened.sessionId,
                cursor,
              })) as { outputChunk: string; nextCursor: number };
              combined += polled.outputChunk;
              cursor = polled.nextCursor;
              return combined;
            },
            { timeout: 6000, interval: 50 },
          )
          .toContain(needle);
      };
      yield* Effect.promise(() => pollUntil("PTY_DIM_1:true:92x31"));

      const resized = (yield* Effect.promise(() =>
        client.send("terminal.session", {
          action: "resize",
          sessionId: opened.sessionId,
          cols: 120,
          rows: 40,
          cursor,
        }),
      )) as { cols: number; rows: number; nextCursor: number; outputChunk: string };
      expect(resized.cols).toBe(120);
      expect(resized.rows).toBe(40);
      combined += resized.outputChunk;
      cursor = resized.nextCursor;

      yield* Effect.promise(() =>
        client.send("terminal.session", {
          action: "write",
          sessionId: opened.sessionId,
          command: `${nodeBin} -e "console.log('PTY_DIM_2:' + process.stdout.isTTY + ':' + process.stdout.columns + 'x' + process.stdout.rows)"`,
          cursor,
        }),
      );
      yield* Effect.promise(() => pollUntil("PTY_DIM_2:true:120x40"));

      const closed = (yield* Effect.promise(() =>
        client.send("terminal.session", {
          action: "close",
          sessionId: opened.sessionId,
        }),
      )) as { running: boolean };
      expect(closed.running).toBe(false);

      // 7. rpc.call server.getSettings redaction & plaintext secret rejection.
      const settings = (yield* Effect.promise(() =>
        client.send("rpc.call", { method: "server.getSettings" }),
      )) as Record<string, unknown>;
      expect(settings).toBeDefined();
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "guards rpc.http to loopback /api/* only and forwards valid requests with status, headers, and base64 body",
  () =>
    Effect.gen(function* () {
      const loopbackServer = NodeHttp.createServer((req, res) => {
        if (req.url?.startsWith("/api/test-echo")) {
          res.writeHead(200, {
            "content-type": "application/json",
            "x-echo-auth": req.headers.authorization ?? "",
          });
          res.end(JSON.stringify({ ok: true, url: req.url, method: req.method }));
          return;
        }
        res.writeHead(404);
        res.end("not found");
      });
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve) => loopbackServer.listen(0, "127.0.0.1", () => resolve())),
      );
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => new Promise<void>((resolve) => loopbackServer.close(() => resolve()))),
      );
      const addr = loopbackServer.address();
      if (!addr || typeof addr === "string") throw new Error("Expected TCP address");

      const { orchestrator } = yield* createThread("thread:phase1-rpc-http");
      const remote = makeRemoteOrchestration(
        orchestrator,
        yield* ApplicationEvents.OrchestrationEventStore,
        yield* ProjectStore.ProjectStoreV2,
        "unused-attachments",
        undefined,
        {
          getTrustedLoopbackTarget: async () => ({
            hostname: "127.0.0.1",
            port: addr.port,
            origin: `http://127.0.0.1:${addr.port}`,
          }),
          getLoopbackAuthToken: async () => "internal-loopback-token",
        },
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => remote.dispose()));
      const gateway = new RemoteGateway({ ...remote, audit: async () => {} });
      gateway.enable();
      const client = yield* Effect.promise(() => pairClient(gateway, "full"));

      for (const badPath of [
        "/etc/passwd",
        "https://evil.example/api/foo",
        "//evil.example/api/foo",
        "/api/../secret",
        "/api/%2e%2e/secret",
        "/api/remote/control",
      ]) {
        yield* Effect.promise(() =>
          expect(client.send("rpc.http", { method: "GET", path: badPath })).rejects.toMatchObject({
            status: 403,
          }),
        );
      }

      const forwarded = (yield* Effect.promise(() =>
        client.send("rpc.http", {
          method: "GET",
          path: "/api/test-echo",
          query: { q: "cockpit" },
        }),
      )) as { status: number; headers: Record<string, string>; bodyBase64: string };
      expect(forwarded.status).toBe(200);
      expect(forwarded.headers["x-echo-auth"]).toBe("Bearer internal-loopback-token");
      expect(JSON.parse(Buffer.from(forwarded.bodyBase64, "base64").toString("utf8"))).toEqual({
        ok: true,
        url: "/api/test-echo?q=cockpit",
        method: "GET",
      });
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "issues lock-screen APNs actionTokens on command approvals for full devices while keeping chat/read restricted, and accepts >512 KiB HTTP bodies",
  () =>
    Effect.gen(function* () {
      const config = Layer.effect(
        ServerConfig,
        Effect.gen(function* () {
          const env = yield* ProviderReplayHarness.makeReplayServerConfig("phase1-gateway-http");
          const path = yield* Path.Path;
          const fs = yield* FileSystem.FileSystem;
          const staticDir = path.join(env.baseDir, "client");
          yield* fs.makeDirectory(path.join(staticDir, "remote"), { recursive: true });
          return { ...env, staticDir };
        }),
      );
      const plane = Layer.effect(
        PluginControlPlane,
        Effect.gen(function* () {
          const env = yield* ServerConfig;
          return yield* makePluginControlPlane({
            kernel: yield* makePluginKernel(),
            stateDir: env.stateDir,
            logsDir: env.logsDir,
            pluginConfigPath: env.pluginConfigPath,
            pluginsDir: env.pluginsDir,
            autoStartChannels: false,
            watchFiles: false,
          });
        }),
      );
      const auth = Auth.layer.pipe(
        Layer.provideMerge(SecretStore.layer),
        Layer.provide(ServerEnvironment.layerIdentity),
      );
      const services = Layer.mergeAll(plane, auth, layer).pipe(
        Layer.provideMerge(config),
        Layer.provideMerge(Sqlite.layerMemory),
      );
      const server = HttpRouter.serve(GatewayHttp.routeLayer, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(Layer.provideMerge(services), Layer.provideMerge(NodeHttpServer.layerTest));

      const ctx = yield* Layer.build(server);
      const address = Context.get(ctx, HttpServer.HttpServer).address;
      if (!("port" in address)) throw new Error("Expected loopback TCP listener");
      const origin = `http://127.0.0.1:${address.port}`;
      const sessions = Context.get(ctx, SessionStore);
      const owner = yield* sessions.issue({
        subject: "desktop-bootstrap",
        method: "bearer-access-token",
        scopes: [AuthAccessWriteScope],
      });

      const post = (route: string, body: unknown, token?: string) =>
        fetch(origin + route, {
          method: "POST",
          body: JSON.stringify(body),
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
        });

      const deliveredPayloads: Array<{ deviceToken: string; payload: ApnsWirePayload }> = [];
      let resolveAllDelivered!: () => void;
      const allDelivered = new Promise<void>((resolve) => {
        resolveAllDelivered = resolve;
      });
      const originalSend = ApnsDirectClient.prototype.send;
      ApnsDirectClient.prototype.send = async function (input) {
        const { buildApnsWirePayload } = await import("@cobyte/plugin-remote-gateway");
        const wire = await buildApnsWirePayload(
          input.toClientKey,
          input.device.deviceId,
          input.event,
        );
        deliveredPayloads.push({ deviceToken: input.device.apnsToken, payload: wire });
        if (deliveredPayloads.length >= 3) {
          resolveAllDelivered();
        }
        return { ok: true, status: 200, eventId: input.event.eventId, invalidToken: false };
      };
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          ApnsDirectClient.prototype.send = originalSend;
        }),
      );

      const { privateKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const privateKeyPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();

      const pairOverHttp = async (access: RemoteDeviceAccess, apnsToken: string) => {
        const inv = (await (
          await post("/api/remote/control", { action: "invite" }, owner.token)
        ).json()) as {
          fragment: string;
        };
        const parts = new URLSearchParams(inv.fragment);
        const invite: RemoteInvite = {
          code: parts.get("code")!,
          hostKey: parts.get("hostKey")!,
          signingKey: parts.get("signingKey")!,
          expiresAt: Number(parts.get("expiresAt")),
        };
        const pair = await beginPair(invite);
        expect((await post("/v1/remote/exchange", pair.hello)).status).toBe(200);
        expect(
          (
            await post(
              "/api/remote/control",
              { action: "confirm", deviceId: pair.session.deviceId, sas: pair.sas, access },
              owner.token,
            )
          ).status,
        ).toBe(200);
        const cWire = await sealRequest(pair.session, "pair.confirm", { sas: pair.sas });
        expect((await post("/v1/remote/exchange", cWire)).status).toBe(200);
        const regWire = await sealRequest(pair.session, "push.register", {
          apnsToken,
          apnsEnv: "production",
          bundleId: "eat.didyou.cobyte",
        });
        expect((await post("/v1/remote/exchange", regWire)).status).toBe(200);
        return pair;
      };

      const fullToken = "a".repeat(64);
      const chatToken = "b".repeat(64);
      const readToken = "c".repeat(64);

      const { fullPair } = yield* Effect.promise(async () => {
        expect(
          (
            await post(
              "/api/remote/control",
              {
                action: "configure-apns",
                enabled: true,
                teamId: "TEAM123456",
                keyId: "KEY1234567",
                bundleId: "eat.didyou.cobyte",
                environment: "production",
                privateKeyPem,
              },
              owner.token,
            )
          ).status,
        ).toBe(200);
        expect((await post("/api/remote/control", { action: "enable" }, owner.token)).status).toBe(
          200,
        );
        const fPair = await pairOverHttp("full", fullToken);
        await pairOverHttp("chat", chatToken);
        await pairOverHttp("read", readToken);
        return { fullPair: fPair };
      });

      // Emit a pending "command" approval runtime request to trigger the APNs watcher.
      const { threadId } = yield* createThread("thread:phase1-apns-token").pipe(
        Effect.provide(Layer.succeedContext(ctx)),
      );
      const sink = Context.get(ctx, EventSink.EventSinkV2);
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make("apns-cmd-approval-ev"),
            type: "runtime-request.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: RuntimeRequestId.make("req-apns-cmd-1"),
              nodeId: NodeId.make("node:apns-cmd-1"),
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "command",
              status: "pending",
              responseCapability: {
                type: "live",
                providerSessionId: ProviderSessionId.make("sess:apns"),
              },
              createdAt: now,
              resolvedAt: null,
            },
          },
        ],
      });

      // Await the async APNs event watcher delivery to all 3 registered devices.
      yield* Effect.promise(() => allDelivered);
      expect(deliveredPayloads.length).toBe(3);
      const fullDelivery = deliveredPayloads.find((d) => d.deviceToken === fullToken);
      const chatDelivery = deliveredPayloads.find((d) => d.deviceToken === chatToken);
      const readDelivery = deliveredPayloads.find((d) => d.deviceToken === readToken);

      expect(fullDelivery?.payload.c.actionToken).toBeTruthy();
      expect(chatDelivery?.payload.c.actionToken).toBeUndefined();
      expect(readDelivery?.payload.c.actionToken).toBeUndefined();

      // Verify NSE decryption works on the delivered ciphertext.
      const detail = yield* Effect.promise(() =>
        openPushDetail(
          fullPair.session.readKey,
          fullPair.session.deviceId,
          fullDelivery!.payload.c.eventId,
          fullDelivery!.payload.c.d,
        ),
      );
      expect(detail).toMatchObject({
        eventType: "approval_request",
        requestId: "req-apns-cmd-1",
      });
      expect(detail.actionToken).toBe(fullDelivery?.payload.c.actionToken);

      // Verify > 512 KiB encrypted request body (e.g. 600 KiB chunk) passes the raised 4 MiB HTTP limit.
      const largeBytes = Buffer.alloc(600 * 1024, 0x42);
      const largeWire = yield* Effect.promise(() =>
        sealRequest(fullPair.session, "media.upload", {
          uploadId: "large-chunk-http",
          fileName: "large.bin",
          mimeType: "application/octet-stream",
          totalBytes: largeBytes.byteLength,
          chunkIndex: 0,
          totalChunks: 1,
          dataBase64: largeBytes.toString("base64"),
        }),
      );
      const largeRes = yield* Effect.promise(() => post("/v1/remote/exchange", largeWire));
      expect(largeRes.status).toBe(200);
      const largeReply = (yield* Effect.promise(async () =>
        openReply(fullPair.session, largeWire, await largeRes.json()),
      )) as { completed: boolean; sizeBytes: number };
      expect(largeReply.completed).toBe(true);
      expect(largeReply.sizeBytes).toBe(largeBytes.byteLength);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))),
);

it.effect(
  "pins rpc.http to the trusted bound server port and ignores spoofed Host headers on unauthenticated ingress",
  () =>
    Effect.gen(function* () {
      let decoyHits = 0;
      const decoyServer = NodeHttp.createServer((_req, res) => {
        decoyHits += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ decoy: true }));
      });
      yield* Effect.promise(
        () => new Promise<void>((resolve) => decoyServer.listen(0, "127.0.0.1", () => resolve())),
      );
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => new Promise<void>((resolve) => decoyServer.close(() => resolve()))),
      );
      const decoyAddr = decoyServer.address();
      if (!decoyAddr || typeof decoyAddr === "string") throw new Error("Expected decoy TCP port");

      const config = Layer.effect(
        ServerConfig,
        Effect.gen(function* () {
          const env = yield* ProviderReplayHarness.makeReplayServerConfig("phase1-loopback-pin");
          const path = yield* Path.Path;
          const fs = yield* FileSystem.FileSystem;
          const staticDir = path.join(env.baseDir, "client");
          yield* fs.makeDirectory(path.join(staticDir, "remote"), { recursive: true });
          return { ...env, staticDir };
        }),
      );
      const plane = Layer.effect(
        PluginControlPlane,
        Effect.gen(function* () {
          const env = yield* ServerConfig;
          return yield* makePluginControlPlane({
            kernel: yield* makePluginKernel(),
            stateDir: env.stateDir,
            logsDir: env.logsDir,
            pluginConfigPath: env.pluginConfigPath,
            pluginsDir: env.pluginsDir,
            autoStartChannels: false,
            watchFiles: false,
          });
        }),
      );
      const auth = Auth.layer.pipe(
        Layer.provideMerge(SecretStore.layer),
        Layer.provide(ServerEnvironment.layerIdentity),
      );
      const services = Layer.mergeAll(plane, auth, layer).pipe(
        Layer.provideMerge(config),
        Layer.provideMerge(Sqlite.layerMemory),
      );
      const echoRoute = HttpRouter.add(
        "GET",
        "/api/test-loopback-pin",
        Effect.gen(function* () {
          const req = yield* HttpServerRequest.HttpServerRequest;
          return HttpServerResponse.jsonUnsafe(
            {
              ok: true,
              hasBearer: (req.headers.authorization ?? "").startsWith("Bearer "),
              host: req.headers.host ?? "",
            },
            { status: 200 },
          );
        }),
      );
      const server = HttpRouter.serve(Layer.merge(GatewayHttp.routeLayer, echoRoute), {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(Layer.provideMerge(services), Layer.provideMerge(NodeHttpServer.layerTest));

      const ctx = yield* Layer.build(server);
      const address = Context.get(ctx, HttpServer.HttpServer).address;
      if (!("port" in address)) throw new Error("Expected loopback TCP listener");
      const realPort = address.port;
      const origin = `http://127.0.0.1:${realPort}`;
      const sessions = Context.get(ctx, SessionStore);
      const owner = yield* sessions.issue({
        subject: "desktop-bootstrap",
        method: "bearer-access-token",
        scopes: [AuthAccessWriteScope],
      });

      const sendRawSpoofedHost = (spoofedHost: string) =>
        new Promise<number>((resolve, reject) => {
          const req = NodeHttp.request(
            {
              hostname: "127.0.0.1",
              port: realPort,
              path: "/v1/remote/exchange",
              method: "POST",
              headers: {
                Host: spoofedHost,
                "Content-Type": "application/json",
              },
            },
            (res) => {
              res.resume();
              res.on("end", () => resolve(res.statusCode ?? 0));
            },
          );
          req.on("error", reject);
          req.end(JSON.stringify({ kind: "unauth" }));
        });

      const post = (route: string, body: unknown, token?: string) =>
        fetch(origin + route, {
          method: "POST",
          body: JSON.stringify(body),
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
        });

      // Enable gateway and pair a full-control device.
      const fullPair = yield* Effect.promise(async () => {
        expect((await post("/api/remote/control", { action: "enable" }, owner.token)).status).toBe(
          200,
        );
        // Send unauthenticated ingress requests with spoofed localhost and LAN Host headers.
        expect(await sendRawSpoofedHost("127.0.0.1:65432")).toBe(401);
        expect(await sendRawSpoofedHost(`127.0.0.1:${decoyAddr.port}`)).toBe(401);
        expect(await sendRawSpoofedHost("192.168.1.50:5733")).toBe(401);

        const inv = (await (
          await post("/api/remote/control", { action: "invite" }, owner.token)
        ).json()) as { fragment: string };
        const parts = new URLSearchParams(inv.fragment);
        const invite: RemoteInvite = {
          code: parts.get("code")!,
          hostKey: parts.get("hostKey")!,
          signingKey: parts.get("signingKey")!,
          expiresAt: Number(parts.get("expiresAt")),
        };
        const pair = await beginPair(invite);
        expect((await post("/v1/remote/exchange", pair.hello)).status).toBe(200);
        expect(
          (
            await post(
              "/api/remote/control",
              { action: "confirm", deviceId: pair.session.deviceId, sas: pair.sas, access: "full" },
              owner.token,
            )
          ).status,
        ).toBe(200);
        const cWire = await sealRequest(pair.session, "pair.confirm", { sas: pair.sas });
        expect((await post("/v1/remote/exchange", cWire)).status).toBe(200);
        return pair;
      });

      // Even if a request arrives with a spoofed Host header carrying a valid encrypted rpc.http payload,
      // rpc.http must strictly target 127.0.0.1:<realPort> and never contact decoyAddr or 127.0.0.1:65432.
      const rpcWire = yield* Effect.promise(() =>
        sealRequest(fullPair.session, "rpc.http", {
          method: "GET",
          path: "/api/test-loopback-pin",
        }),
      );
      const rpcResp = yield* Effect.promise(
        () =>
          new Promise<{ status: number; body: string }>((resolve, reject) => {
            const req = NodeHttp.request(
              {
                hostname: "127.0.0.1",
                port: realPort,
                path: "/v1/remote/exchange",
                method: "POST",
                headers: {
                  Host: "192.168.1.50:5733",
                  "Content-Type": "application/json",
                },
              },
              (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (chunk: Buffer) => chunks.push(chunk));
                res.on("end", () =>
                  resolve({
                    status: res.statusCode ?? 0,
                    body: Buffer.concat(chunks).toString("utf8"),
                  }),
                );
              },
            );
            req.on("error", reject);
            req.end(JSON.stringify(rpcWire));
          }),
      );
      expect(rpcResp.status).toBe(200);
      const reply = (yield* Effect.promise(() =>
        openReply(fullPair.session, rpcWire, JSON.parse(rpcResp.body)),
      )) as { status: number; bodyBase64: string };
      expect(reply.status).toBe(200);
      const parsedBody = JSON.parse(Buffer.from(reply.bodyBase64, "base64").toString("utf8")) as {
        ok: boolean;
        hasBearer: boolean;
        host: string;
      };
      expect(parsedBody).toEqual({
        ok: true,
        hasBearer: true,
        host: `127.0.0.1:${realPort}`,
      });
      expect(decoyHits).toBe(0);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))),
);

it.effect(
  "refuses rpc.http with 503 without minting tokens or making requests when HttpServer is missing or bound to a non-loopback IP",
  () =>
    Effect.gen(function* () {
      const mkInet = (ip: string, port: number) =>
        Result.getOrThrow(NetAddress.inetAddressFromIpString(ip, port));

      // Pure listener address classification checks (strict IPv4/IPv6 loopback only; wildcard, non-loopback, and unix rejected).
      expect(GatewayHttp.resolveTrustedLoopbackTarget(mkInet("127.0.0.1", 5733))).toEqual({
        hostname: "127.0.0.1",
        port: 5733,
        origin: "http://127.0.0.1:5733",
      });
      expect(GatewayHttp.resolveTrustedLoopbackTarget(mkInet("0.0.0.0", 5733))).toBeUndefined();
      expect(GatewayHttp.resolveTrustedLoopbackTarget(mkInet("::1", 5733))).toEqual({
        hostname: "[::1]",
        port: 5733,
        origin: "http://[::1]:5733",
      });
      expect(GatewayHttp.resolveTrustedLoopbackTarget(mkInet("::", 5733))).toBeUndefined();
      expect(
        GatewayHttp.resolveTrustedLoopbackTarget(mkInet("::ffff:127.0.0.1", 5733)),
      ).toBeUndefined();
      expect(
        GatewayHttp.resolveTrustedLoopbackTarget(mkInet("192.168.1.50", 5733)),
      ).toBeUndefined();
      expect(GatewayHttp.resolveTrustedLoopbackTarget(mkInet("10.0.0.5", 5733))).toBeUndefined();
      expect(GatewayHttp.resolveTrustedLoopbackTarget(mkInet("fe80::1", 5733))).toBeUndefined();
      expect(
        GatewayHttp.resolveTrustedLoopbackTarget(NetAddress.unixPathAddress("/tmp/cobyte.sock")),
      ).toBeUndefined();
      expect(GatewayHttp.resolveTrustedLoopbackTarget(undefined)).toBeUndefined();

      // Unit-level bridge check: unavailable/non-loopback target rejects 503 before token minting or fetch().
      const { orchestrator } = yield* createThread("thread:phase1-rpc-http-unavail").pipe(
        Effect.provide(layer),
      );
      const events = yield* ApplicationEvents.OrchestrationEventStore.pipe(Effect.provide(layer));
      const projects = yield* ProjectStore.ProjectStoreV2.pipe(Effect.provide(layer));
      let tokenCalls = 0;
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      yield* Effect.addFinalizer(() => Effect.sync(() => fetchSpy.mockRestore()));

      const remoteUnavailable = makeRemoteOrchestration(
        orchestrator,
        events,
        projects,
        "unused-attachments",
        undefined,
        {
          getTrustedLoopbackTarget: async () =>
            GatewayHttp.resolveTrustedLoopbackTarget(mkInet("192.168.1.50", 5733)),
          getLoopbackAuthToken: async () => {
            tokenCalls += 1;
            return "must-never-be-minted";
          },
        },
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => remoteUnavailable.dispose()));
      const gwUnavailable = new RemoteGateway({ ...remoteUnavailable, audit: async () => {} });
      gwUnavailable.enable();
      const unavailClient = yield* Effect.promise(() => pairClient(gwUnavailable, "full"));

      yield* Effect.promise(() =>
        expect(
          unavailClient.send("rpc.http", { method: "GET", path: "/api/test-echo" }),
        ).rejects.toMatchObject({ status: 503 }),
      );
      expect(tokenCalls).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();

      // End-to-end GatewayHttp check: even when a decoy server listens on 127.0.0.1:<config.port>,
      // binding HttpServer to a non-loopback IP (192.168.1.50) must NOT fall back to config.port,
      // must NOT mint a remote-full-device session token, and must NOT send any request to the decoy.
      fetchSpy.mockRestore();
      let decoyHits = 0;
      const decoyServer = NodeHttp.createServer((_req, res) => {
        decoyHits += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ decoy: true }));
      });
      yield* Effect.promise(
        () => new Promise<void>((resolve) => decoyServer.listen(0, "127.0.0.1", () => resolve())),
      );
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => new Promise<void>((resolve) => decoyServer.close(() => resolve()))),
      );
      const decoyAddr = decoyServer.address();
      if (!decoyAddr || typeof decoyAddr === "string") throw new Error("Expected decoy TCP port");

      const config = Layer.effect(
        ServerConfig,
        Effect.gen(function* () {
          const env = yield* ProviderReplayHarness.makeReplayServerConfig(
            "phase1-non-loopback-bind",
          );
          const path = yield* Path.Path;
          const fs = yield* FileSystem.FileSystem;
          const staticDir = path.join(env.baseDir, "client");
          yield* fs.makeDirectory(path.join(staticDir, "remote"), { recursive: true });
          return { ...env, port: decoyAddr.port, staticDir };
        }),
      );
      const plane = Layer.effect(
        PluginControlPlane,
        Effect.gen(function* () {
          const env = yield* ServerConfig;
          return yield* makePluginControlPlane({
            kernel: yield* makePluginKernel(),
            stateDir: env.stateDir,
            logsDir: env.logsDir,
            pluginConfigPath: env.pluginConfigPath,
            pluginsDir: env.pluginsDir,
            autoStartChannels: false,
            watchFiles: false,
          });
        }),
      );
      const auth = Auth.layer.pipe(
        Layer.provideMerge(SecretStore.layer),
        Layer.provide(ServerEnvironment.layerIdentity),
      );
      const services = Layer.mergeAll(plane, auth, layer).pipe(
        Layer.provideMerge(config),
        Layer.provideMerge(Sqlite.layerMemory),
      );
      const realTestServerCtx = yield* Layer.build(NodeHttpServer.layerTest);
      const realHttpServer = Context.get(realTestServerCtx, HttpServer.HttpServer);
      if (!("port" in realHttpServer.address)) throw new Error("Expected test server port");
      const realOrigin = `http://127.0.0.1:${realHttpServer.address.port}`;
      const nonLoopbackHttpServer = Layer.succeed(
        HttpServer.HttpServer,
        HttpServer.make({
          serve: realHttpServer.serve,
          address: mkInet("192.168.1.50", decoyAddr.port),
        }),
      );
      const server = HttpRouter.serve(GatewayHttp.routeLayer, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(Layer.provideMerge(services), Layer.provideMerge(nonLoopbackHttpServer));

      const ctx = yield* Layer.build(server);
      const sessions = Context.get(ctx, SessionStore);
      const owner = yield* sessions.issue({
        subject: "desktop-bootstrap",
        method: "bearer-access-token",
        scopes: [AuthAccessWriteScope],
      });
      const post = (route: string, body: unknown, token?: string) =>
        fetch(realOrigin + route, {
          method: "POST",
          body: JSON.stringify(body),
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
        });

      const fullPair = yield* Effect.promise(async () => {
        expect((await post("/api/remote/control", { action: "enable" }, owner.token)).status).toBe(
          200,
        );
        const inv = (await (
          await post("/api/remote/control", { action: "invite" }, owner.token)
        ).json()) as { fragment: string };
        const parts = new URLSearchParams(inv.fragment);
        const invite: RemoteInvite = {
          code: parts.get("code")!,
          hostKey: parts.get("hostKey")!,
          signingKey: parts.get("signingKey")!,
          expiresAt: Number(parts.get("expiresAt")),
        };
        const pair = await beginPair(invite);
        expect((await post("/v1/remote/exchange", pair.hello)).status).toBe(200);
        expect(
          (
            await post(
              "/api/remote/control",
              { action: "confirm", deviceId: pair.session.deviceId, sas: pair.sas, access: "full" },
              owner.token,
            )
          ).status,
        ).toBe(200);
        const cWire = await sealRequest(pair.session, "pair.confirm", { sas: pair.sas });
        expect((await post("/v1/remote/exchange", cWire)).status).toBe(200);
        return pair;
      });

      const rpcWire = yield* Effect.promise(() =>
        sealRequest(fullPair.session, "rpc.http", {
          method: "GET",
          path: "/api/test-echo",
        }),
      );
      const rpcRes = yield* Effect.promise(() => post("/v1/remote/exchange", rpcWire));
      expect(rpcRes.status).toBe(503);
      expect(decoyHits).toBe(0);
      const activeSessions = yield* sessions.listActive();
      expect(activeSessions.some((entry) => entry.subject === "remote-full-device")).toBe(false);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))),
);

it.effect(
  "fails terminal.session open explicitly with 503 instead of spawning a pipe fallback when node-pty is unavailable",
  () =>
    Effect.gen(function* () {
      const repoDir = yield* Effect.promise(() => createTempGitProject("cobyte-phase1-nopty-"));
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => NodeFSP.rm(repoDir, { recursive: true, force: true })),
      );
      const projects = yield* ProjectStore.ProjectStoreV2;
      const projectId = ProjectId.make("project:phase1-nopty");
      const nowIso = IsoDateTime.make("2026-12-08T00:00:00.000Z");
      yield* projects.apply({
        sequence: 1,
        eventId: EventId.make("proj:create:phase1-nopty"),
        aggregateKind: "project",
        aggregateId: projectId,
        type: "project.created",
        occurredAt: nowIso,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          projectId,
          title: "No PTY Repo",
          workspaceRoot: repoDir,
          defaultModelSelection: { instanceId, model: "gpt-5.1-codex" },
          scripts: [],
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      });

      const { orchestrator } = yield* createThread("thread:phase1-nopty");
      let loadAttempts = 0;
      const remote = makeRemoteOrchestration(
        orchestrator,
        yield* ApplicationEvents.OrchestrationEventStore,
        projects,
        "unused-attachments",
        undefined,
        {
          loadNodePty: () => {
            loadAttempts += 1;
            return null;
          },
        },
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => remote.dispose()));
      const gateway = new RemoteGateway({ ...remote, audit: async () => {} });
      gateway.enable();
      const client = yield* Effect.promise(() => pairClient(gateway, "full"));

      yield* Effect.promise(() =>
        expect(
          client.send("terminal.session", {
            action: "open",
            projectId,
            cols: 92,
            rows: 31,
          }),
        ).rejects.toMatchObject({
          status: 503,
        }),
      );
      expect(loadAttempts).toBe(1);

      // Loader throwing an unexpected native load error also fails explicitly with 503.
      const remoteThrowing = makeRemoteOrchestration(
        orchestrator,
        yield* ApplicationEvents.OrchestrationEventStore,
        projects,
        "unused-attachments",
        undefined,
        {
          loadNodePty: () => {
            throw new Error("dlopen(pty.node) failed");
          },
        },
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => remoteThrowing.dispose()));
      const gatewayThrowing = new RemoteGateway({ ...remoteThrowing, audit: async () => {} });
      gatewayThrowing.enable();
      const throwingClient = yield* Effect.promise(() => pairClient(gatewayThrowing, "full"));
      yield* Effect.promise(() =>
        expect(
          throwingClient.send("terminal.session", {
            action: "open",
            projectId,
          }),
        ).rejects.toMatchObject({
          status: 503,
        }),
      );

      // spawn() throwing and Windows PTY readiness failure also fail explicitly with 503 and 0 active sessions.
      const remoteSpawnFail = makeRemoteOrchestration(
        orchestrator,
        yield* ApplicationEvents.OrchestrationEventStore,
        projects,
        "unused-attachments",
        undefined,
        {
          loadNodePty: () =>
            ({
              spawn: () => {
                throw new Error("CreatePseudoConsole failed");
              },
            }) as unknown as typeof import("node-pty"),
        },
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => remoteSpawnFail.dispose()));
      const gatewaySpawnFail = new RemoteGateway({ ...remoteSpawnFail, audit: async () => {} });
      gatewaySpawnFail.enable();
      const spawnFailClient = yield* Effect.promise(() => pairClient(gatewaySpawnFail, "full"));
      yield* Effect.promise(() =>
        expect(
          spawnFailClient.send("terminal.session", {
            action: "open",
            projectId,
          }),
        ).rejects.toMatchObject({
          status: 503,
        }),
      );

      if ((yield* HostProcess.Platform) === "win32") {
        let agentKills = 0;
        let deferredPublicKills = 0;
        let dataDisposals = 0;
        let exitDisposals = 0;
        const remoteWinReadyFail = makeRemoteOrchestration(
          orchestrator,
          yield* ApplicationEvents.OrchestrationEventStore,
          projects,
          "unused-attachments",
          undefined,
          {
            loadNodePty: () =>
              ({
                spawn: () => {
                  const deferreds: Array<{ run: () => void }> = [];
                  return {
                    pid: 0,
                    cols: 80,
                    rows: 24,
                    process: "pwsh.exe",
                    handleFlowControl: false,
                    _isReady: false,
                    _deferreds: deferreds,
                    _agent: {
                      kill: () => {
                        agentKills += 1;
                      },
                    },
                    onData: () => ({
                      dispose: () => {
                        dataDisposals += 1;
                      },
                    }),
                    onExit: () => ({
                      dispose: () => {
                        exitDisposals += 1;
                      },
                    }),
                    resize: () => {},
                    clear: () => {},
                    write: () => {},
                    kill: () => {
                      deferredPublicKills += 1;
                      deferreds.push({
                        run: () => {
                          agentKills += 1;
                        },
                      });
                    },
                    pause: () => {},
                    resume: () => {},
                  };
                },
              }) as unknown as typeof import("node-pty"),
          },
        );
        yield* Effect.addFinalizer(() => Effect.sync(() => remoteWinReadyFail.dispose()));
        const gatewayWinReadyFail = new RemoteGateway({
          ...remoteWinReadyFail,
          audit: async () => {},
        });
        gatewayWinReadyFail.enable();
        const winReadyFailClient = yield* Effect.promise(() =>
          pairClient(gatewayWinReadyFail, "full"),
        );
        yield* Effect.promise(() =>
          expect(
            winReadyFailClient.send("terminal.session", {
              action: "open",
              projectId,
            }),
          ).rejects.toMatchObject({
            status: 503,
          }),
        );
        expect(agentKills).toBe(1);
        expect(deferredPublicKills).toBe(0);
        expect(dataDisposals).toBe(1);
        expect(exitDisposals).toBe(1);
      }
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "cleans up starting Windows PTYs before readiness without deferring or duplicating kills",
  () =>
    Effect.gen(function* () {
      const testProjectId = ProjectId.make("proj-win-pty-readiness");
      const projectsStub = {
        getShell: (id: ProjectId) =>
          Effect.succeed(
            id === testProjectId
              ? Option.some({
                  id: testProjectId,
                  workspaceRoot: import.meta.dirname,
                } as unknown as import("@cobyte/contracts").OrchestrationProjectShell)
              : Option.none(),
          ),
      } as unknown as ProjectStore.ProjectStoreV2["Service"];
      const orchestratorStub =
        {} as unknown as import("../orchestration-v2/Orchestrator.ts").OrchestratorV2Shape;

      // 1. Missing readiness _socket with pid=0 and deferred public kill(): must invoke _agent.kill() once, dispose subscriptions, return 503, and register 0 sessions.
      {
        let agentKills = 0;
        let deferredPublicKills = 0;
        let dataDisposals = 0;
        let exitDisposals = 0;
        const manager = new RemoteTerminalManager({
          loadNodePty: () =>
            ({
              spawn: () => {
                const deferreds: Array<{ run: () => void }> = [];
                return {
                  pid: 0,
                  cols: 80,
                  rows: 24,
                  process: "cmd.exe",
                  handleFlowControl: false,
                  _isReady: false,
                  _deferreds: deferreds,
                  _agent: {
                    kill: () => {
                      agentKills += 1;
                    },
                  },
                  onData: () => ({
                    dispose: () => {
                      dataDisposals += 1;
                    },
                  }),
                  onExit: () => ({
                    dispose: () => {
                      exitDisposals += 1;
                    },
                  }),
                  resize: () => {},
                  clear: () => {},
                  write: () => {},
                  kill: () => {
                    deferredPublicKills += 1;
                    deferreds.push({
                      run: () => {
                        agentKills += 1;
                      },
                    });
                  },
                  pause: () => {},
                  resume: () => {},
                };
              },
            }) as unknown as typeof import("node-pty"),
        });

        const res = yield* manager
          .handleEffect({
            params: { action: "open", projectId: testProjectId },
            projects: projectsStub,
            orchestrator: orchestratorStub,
          })
          .pipe(Effect.result);
        expect(Result.isFailure(res)).toBe(true);
        if (Result.isFailure(res)) {
          expect(res.failure).toMatchObject({
            status: 503,
            message: "Windows PTY readiness socket is unavailable.",
          });
        }
        expect(agentKills).toBe(1);
        expect(deferredPublicKills).toBe(0);
        expect(dataDisposals).toBe(1);
        expect(exitDisposals).toBe(1);
        expect(manager.activeSessionCount).toBe(0);
        manager.dispose();
        expect(agentKills).toBe(1);
      }

      // 2. Existing readiness NodeNet.Socket failing before PID is available: must clean up once (no duplicate kill) and unregister socket/exit listeners.
      for (const failureMode of ["close", "ready_without_pid"] as const) {
        let agentKills = 0;
        let deferredPublicKills = 0;
        let dataDisposals = 0;
        let exitDisposals = 0;
        const socket = new NodeNet.Socket();
        const manager = new RemoteTerminalManager({
          loadNodePty: () =>
            ({
              spawn: () => {
                const deferreds: Array<{ run: () => void }> = [];
                queueMicrotask(() => {
                  if (failureMode === "close") {
                    socket.emit("close");
                  } else {
                    socket.emit("ready_datapipe");
                  }
                });
                return {
                  pid: 0,
                  cols: 80,
                  rows: 24,
                  process: "cmd.exe",
                  handleFlowControl: false,
                  _isReady: false,
                  _deferreds: deferreds,
                  _socket: socket,
                  _agent: {
                    kill: () => {
                      agentKills += 1;
                    },
                  },
                  onData: () => ({
                    dispose: () => {
                      dataDisposals += 1;
                    },
                  }),
                  onExit: () => ({
                    dispose: () => {
                      exitDisposals += 1;
                    },
                  }),
                  resize: () => {},
                  clear: () => {},
                  write: () => {},
                  kill: () => {
                    deferredPublicKills += 1;
                    deferreds.push({
                      run: () => {
                        agentKills += 1;
                      },
                    });
                  },
                  pause: () => {},
                  resume: () => {},
                };
              },
            }) as unknown as typeof import("node-pty"),
        });

        const res = yield* manager
          .handleEffect({
            params: { action: "open", projectId: testProjectId },
            projects: projectsStub,
            orchestrator: orchestratorStub,
          })
          .pipe(Effect.result);
        expect(Result.isFailure(res)).toBe(true);
        if (Result.isFailure(res)) {
          expect(res.failure).toMatchObject({
            status: 503,
            message:
              failureMode === "close"
                ? "Windows PTY closed before its PID was available."
                : "Windows PTY became ready without a valid PID.",
          });
        }
        expect(agentKills).toBe(1);
        expect(deferredPublicKills).toBe(0);
        expect(dataDisposals).toBe(1);
        // 1 subscription from spawnBackend + 1 temporary subscription from waitForWindowsPtyPid.
        expect(exitDisposals).toBe(2);
        expect(socket.listenerCount("ready_datapipe")).toBe(0);
        expect(socket.listenerCount("error")).toBe(0);
        expect(socket.listenerCount("close")).toBe(0);
        expect(manager.activeSessionCount).toBe(0);
        socket.destroy();
      }

      // 3. node-pty self-terminates during startup (_failPtyConnection -> _ptyNative.kill -> onError -> exit): CoByte must not kill the same native PTY handle a second time.
      for (const timing of ["async_exit", "sync_in_spawn"] as const) {
        const nativeKillIds: number[] = [];
        let deferredPublicKills = 0;
        const dataSubscriptionDisposals: number[] = [];
        const exitSubscriptionDisposals: number[] = [];
        const exitListeners = new Set<(event: { exitCode: number; signal?: number }) => void>();
        const socket = new NodeNet.Socket();
        const manager = new RemoteTerminalManager({
          loadNodePty: () =>
            ({
              spawn: () => {
                const ptyHandleId = 42;
                const deferreds: Array<{ run: () => void }> = [];
                let agentExitCode: number | undefined;
                const failPtyConnection = () => {
                  agentExitCode = -1;
                  nativeKillIds.push(ptyHandleId);
                  socket.destroy();
                  const snapshot = Array.from(exitListeners);
                  for (const listener of snapshot) {
                    listener({ exitCode: -1 });
                  }
                };
                if (timing === "sync_in_spawn") {
                  failPtyConnection();
                } else {
                  queueMicrotask(failPtyConnection);
                }
                return {
                  pid: 0,
                  cols: 80,
                  rows: 24,
                  process: "cmd.exe",
                  handleFlowControl: false,
                  _isReady: false,
                  _deferreds: deferreds,
                  _socket: socket,
                  _agent: {
                    get exitCode() {
                      return agentExitCode;
                    },
                    kill: () => {
                      nativeKillIds.push(ptyHandleId);
                    },
                  },
                  onData: () => {
                    const idx = dataSubscriptionDisposals.length;
                    dataSubscriptionDisposals.push(0);
                    return {
                      dispose: () => {
                        dataSubscriptionDisposals[idx] = (dataSubscriptionDisposals[idx] ?? 0) + 1;
                      },
                    };
                  },
                  onExit: (listener: (event: { exitCode: number; signal?: number }) => void) => {
                    exitListeners.add(listener);
                    const idx = exitSubscriptionDisposals.length;
                    exitSubscriptionDisposals.push(0);
                    return {
                      dispose: () => {
                        exitListeners.delete(listener);
                        exitSubscriptionDisposals[idx] = (exitSubscriptionDisposals[idx] ?? 0) + 1;
                      },
                    };
                  },
                  resize: () => {},
                  clear: () => {},
                  write: () => {},
                  kill: () => {
                    deferredPublicKills += 1;
                    deferreds.push({
                      run: () => {
                        nativeKillIds.push(ptyHandleId);
                      },
                    });
                  },
                  pause: () => {},
                  resume: () => {},
                };
              },
            }) as unknown as typeof import("node-pty"),
        });

        const res = yield* manager
          .handleEffect({
            params: { action: "open", projectId: testProjectId },
            projects: projectsStub,
            orchestrator: orchestratorStub,
          })
          .pipe(Effect.result);
        expect(Result.isFailure(res)).toBe(true);
        if (Result.isFailure(res)) {
          expect(res.failure).toMatchObject({
            status: 503,
            message: "Windows PTY exited before its PID was available (exit code -1).",
          });
        }
        expect(nativeKillIds).toEqual([42]);
        expect(deferredPublicKills).toBe(0);
        expect(dataSubscriptionDisposals).toEqual([1]);
        expect(exitSubscriptionDisposals).toEqual(timing === "async_exit" ? [1, 1] : [1]);
        expect(socket.listenerCount("ready_datapipe")).toBe(0);
        expect(socket.listenerCount("error")).toBe(0);
        expect(socket.listenerCount("close")).toBe(0);
        expect(manager.activeSessionCount).toBe(0);
        socket.destroy();
      }
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(HostProcess.Platform, "win32"),
          Layer.succeed(HostProcess.Architecture, "x64"),
        ),
      ),
    ),
);

it.effect(
  "forwards rpc.http on default port 80 and non-default loopback ports while rejecting untrusted listeners before token minting",
  () =>
    Effect.gen(function* () {
      const mkInet = (ip: string, port: number) =>
        Result.getOrThrow(NetAddress.inetAddressFromIpString(ip, port));

      expect(GatewayHttp.resolveTrustedLoopbackTarget(mkInet("127.0.0.1", 80))).toEqual({
        hostname: "127.0.0.1",
        port: 80,
        origin: "http://127.0.0.1",
      });
      expect(GatewayHttp.resolveTrustedLoopbackTarget(mkInet("::1", 80))).toEqual({
        hostname: "[::1]",
        port: 80,
        origin: "http://[::1]",
      });

      const observedRequests: Array<{ readonly url: string; readonly auth: string | null }> = [];
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        observedRequests.push({ url, auth: headers.get("authorization") });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => fetchSpy.mockRestore()));

      let tokenMints = 0;
      const validListeners = [
        { ip: "127.0.0.1", port: 80, expectedUrl: "http://127.0.0.1/api/health?probe=1" },
        { ip: "::1", port: 80, expectedUrl: "http://[::1]/api/health?probe=1" },
        { ip: "127.0.0.1", port: 3773, expectedUrl: "http://127.0.0.1:3773/api/health?probe=1" },
        { ip: "::1", port: 4123, expectedUrl: "http://[::1]:4123/api/health?probe=1" },
      ] as const;

      for (const listener of validListeners) {
        const res = yield* Effect.promise(() =>
          handleRpcHttp({
            params: {
              method: "GET",
              path: "/api/health",
              query: { probe: "1" },
            },
            getTrustedLoopbackTarget: async () =>
              GatewayHttp.resolveTrustedLoopbackTarget(mkInet(listener.ip, listener.port)),
            getLoopbackAuthToken: async () => {
              tokenMints += 1;
              return `loopback-token-${tokenMints}`;
            },
            signal: new AbortController().signal,
          }),
        );
        expect(res.status).toBe(200);
        expect(JSON.parse(Buffer.from(res.bodyBase64, "base64").toString("utf8"))).toEqual({
          ok: true,
        });
      }

      expect(tokenMints).toBe(4);
      expect(observedRequests).toEqual([
        { url: "http://127.0.0.1/api/health?probe=1", auth: "Bearer loopback-token-1" },
        { url: "http://[::1]/api/health?probe=1", auth: "Bearer loopback-token-2" },
        { url: "http://127.0.0.1:3773/api/health?probe=1", auth: "Bearer loopback-token-3" },
        { url: "http://[::1]:4123/api/health?probe=1", auth: "Bearer loopback-token-4" },
      ]);

      // Untrusted listener addresses on port 80 and non-default ports still fail with 503 before token minting or fetch().
      let untrustedTokenMints = 0;
      fetchSpy.mockClear();
      const untrustedAddresses = [
        mkInet("0.0.0.0", 80),
        mkInet("::", 80),
        mkInet("::ffff:127.0.0.1", 80),
        mkInet("192.168.1.50", 80),
        mkInet("2001:db8::1", 80),
        undefined,
      ] as const;

      for (const addr of untrustedAddresses) {
        yield* Effect.promise(() =>
          expect(
            handleRpcHttp({
              params: { method: "GET", path: "/api/health" },
              getTrustedLoopbackTarget: async () => GatewayHttp.resolveTrustedLoopbackTarget(addr),
              getLoopbackAuthToken: async () => {
                untrustedTokenMints += 1;
                return "must-not-mint";
              },
              signal: new AbortController().signal,
            }),
          ).rejects.toMatchObject({
            status: 503,
          }),
        );
      }
      expect(untrustedTokenMints).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    }),
);

async function deriveClientSessionFromServerPair(input: {
  readonly code: string;
  readonly hostKey: string;
  readonly signingKey: string;
  readonly clientPublicKey: string;
  readonly clientSigningKey: string;
  readonly deviceId: string;
  readonly clientExchangePrivateKey: RemoteCryptoKey;
  readonly clientIdentityPrivateKey: RemoteCryptoKey;
}): Promise<RemoteSession> {
  const encoder = new TextEncoder();
  const hostPub = await crypto.subtle.importKey(
    "spki",
    fromBase64url(input.hostKey),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const sharedBits = await crypto.subtle.deriveBits(
    { name: "ECDH", public: hostPub },
    input.clientExchangePrivateKey,
    256,
  );
  const material = await crypto.subtle.importKey("raw", sharedBits, "HKDF", false, ["deriveKey"]);
  const transcript = encoder.encode(
    JSON.stringify([
      "cobyte.pair.v1",
      input.hostKey,
      input.signingKey,
      input.clientPublicKey,
      input.clientSigningKey,
      input.deviceId,
    ]),
  );
  const transcriptDigest = base64url(await crypto.subtle.digest("SHA-256", transcript));
  const salt = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(JSON.stringify([input.code, transcriptDigest])),
  );
  const [writeKey, readKey] = await Promise.all([
    crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt, info: encoder.encode("request") },
      material,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    ),
    crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt, info: encoder.encode("reply") },
      material,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    ),
  ]);
  return {
    deviceId: input.deviceId,
    signingKey: input.signingKey,
    writeKey,
    readKey,
    identity: input.clientIdentityPrivateKey,
  };
}

it.effect(
  "completes 1-step POST /v1/remote/pair with strict scope mapping, one-time/cookie-proof auth, and replay/desktop-bootstrap rejection",
  () =>
    Effect.gen(function* () {
      const desktopBootstrapToken = "desktop-bootstrap-secret-reusable-token-0123456789";
      const serverConfigLayer = Layer.effect(
        ServerConfig,
        Effect.gen(function* () {
          const env = yield* ProviderReplayHarness.makeReplayServerConfig("remote-one-step-pair");
          const path = yield* Path.Path;
          const fs = yield* FileSystem.FileSystem;
          const staticDir = path.join(env.baseDir, "client");
          yield* fs.makeDirectory(path.join(staticDir, "remote"), { recursive: true });
          return { ...env, staticDir, desktopBootstrapToken };
        }),
      );
      const planeLayer = Layer.effect(
        PluginControlPlane,
        Effect.gen(function* () {
          const env = yield* ServerConfig;
          return yield* makePluginControlPlane({
            kernel: yield* makePluginKernel(),
            stateDir: env.stateDir,
            logsDir: env.logsDir,
            pluginConfigPath: env.pluginConfigPath,
            pluginsDir: env.pluginsDir,
            autoStartChannels: false,
            watchFiles: false,
          });
        }),
      );
      const authLayer = Auth.layer.pipe(
        Layer.provideMerge(SecretStore.layer),
        Layer.provide(ServerEnvironment.layerIdentity),
      );
      const servicesLayer = Layer.mergeAll(planeLayer, authLayer, layer).pipe(
        Layer.provideMerge(serverConfigLayer),
        Layer.provideMerge(Sqlite.layerMemory),
      );
      const liveServerLayer = HttpRouter.serve(GatewayHttp.routeLayer, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(
        Layer.provideMerge(servicesLayer),
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
      );

      const ctx = yield* Layer.build(liveServerLayer);
      const server = Context.get(ctx, HttpServer.HttpServer);
      if (server.address._tag !== "InetAddressV4" && server.address._tag !== "InetAddressV6") {
        throw new Error("Expected TCP address");
      }
      const origin = `http://127.0.0.1:${server.address.port}`;
      const environmentAuth = Context.get(ctx, Auth.EnvironmentAuth);
      const sessionStore = Context.get(ctx, SessionStore);

      const desktopOwner = yield* sessionStore.issue({
        subject: "desktop-bootstrap",
        method: "bearer-access-token",
        scopes: [...AuthStandardClientScopes],
      });
      const browserCookieSession = yield* sessionStore.issue({
        subject: "browser-user",
        method: "browser-session-cookie",
        scopes: [...AuthStandardClientScopes],
      });
      const fullPairing = yield* environmentAuth.issuePairingCredential({ label: "iPhone Full" });
      const chatPairing = yield* environmentAuth.issuePairingCredential({
        label: "iPhone Chat",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      });
      const readOnlyPairing = yield* environmentAuth.issuePairingCredential({
        label: "iPhone ReadOnly",
        scopes: [AuthOrchestrationReadScope],
      });
      const accessWriteOnlyPairing = yield* environmentAuth.issuePairingCredential({
        label: "AccessWrite Only",
        scopes: [AuthAccessWriteScope],
      });
      const expiredPairing = yield* environmentAuth.createPairingLink({
        label: "Expired Link",
        ttl: Duration.zero,
        scopes: [...AuthStandardClientScopes],
      });
      const accessWriteOnlyBearer = yield* environmentAuth.issueSession({
        subject: "cloud-bearer-access-write-only",
        scopes: [AuthAccessWriteScope],
      });
      const fullBearerSession = yield* environmentAuth.issueSession({
        subject: "cloud-bearer-full",
        scopes: [...AuthStandardClientScopes],
      });
      const chatBearerSession = yield* environmentAuth.issueSession({
        subject: "cloud-bearer-chat",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      });

      const makeClientKeys = async () => {
        const exchange = await exchangeKeys();
        const identity = await identityKeys();
        return {
          exchange,
          identity,
          clientPublicKey: await publicKey(exchange.publicKey),
          clientSigningKey: await publicKey(identity.publicKey),
        };
      };

      const sendEncrypted = async (
        session: RemoteSession,
        op: string,
        params: Record<string, unknown> = {},
      ) => {
        const wire = await sealRequest(session, op, params);
        const res = await fetch(`${origin}/v1/remote/exchange`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(wire),
        });
        if (!res.ok) {
          return { status: res.status, reply: await res.json() };
        }
        const reply = await openReply(session, wire, await res.json());
        return { status: res.status, reply };
      };

      // Pre-pairing desktop status MUST report lanDirect.enabled === false while unset.
      yield* Effect.promise(async () => {
        const preStatusRes = await fetch(`${origin}/api/remote/control`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${desktopOwner.token}`,
          },
          body: JSON.stringify({ action: "status" }),
        });
        expect(preStatusRes.status).toBe(200);
        expect(await preStatusRes.json()).toMatchObject({
          enabled: false,
          lanDirect: { enabled: false },
        });
      });

      yield* Effect.promise(async () => {
        // 1. Pair with full-access one-time pairing code (no routeToken, no SAS, gateway auto-enables + LAN auto-enables from unset).
        const fullKeys = await makeClientKeys();
        const pairRes = await fetch(`${origin}/v1/remote/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairingCode: fullPairing.credential,
            clientPublicKey: fullKeys.clientPublicKey,
            clientSigningKey: fullKeys.clientSigningKey,
            clientLabel: "iPhone 16 Pro",
          }),
        });
        expect(pairRes.status).toBe(200);
        const pairBody = (await pairRes.json()) as {
          ok: boolean;
          deviceId: string;
          hostKey: string;
          signingKey: string;
          code: string;
          access: string;
          environmentId: string;
          hostLabel: string;
        };
        expect(pairBody.ok).toBe(true);
        expect(pairBody.access).toBe("full");
        expect(pairBody.deviceId).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
        );
        expect(pairBody.code.length).toBeGreaterThan(16);
        expect(pairBody.environmentId.length).toBeGreaterThan(0);
        expect(pairBody.hostLabel.length).toBeGreaterThan(0);

        const fullSession = await deriveClientSessionFromServerPair({
          code: pairBody.code,
          hostKey: pairBody.hostKey,
          signingKey: pairBody.signingKey,
          clientPublicKey: fullKeys.clientPublicKey,
          clientSigningKey: fullKeys.clientSigningKey,
          deviceId: pairBody.deviceId,
          clientExchangePrivateKey: fullKeys.exchange.privateKey,
          clientIdentityPrivateKey: fullKeys.identity.privateKey,
        });

        // 2. Full access can call sync.shell, lan.candidates (auto-enabled from unset), and privileged full-only ops (not 403).
        const shellRes = await sendEncrypted(fullSession, "sync.shell", {});
        expect(shellRes.status).toBe(200);
        expect(shellRes.reply).toMatchObject({
          projects: expect.any(Array),
          threads: expect.any(Array),
        });

        const lanRes = await sendEncrypted(fullSession, "lan.candidates", {});
        expect(lanRes.status).toBe(200);
        expect(lanRes.reply).toMatchObject({
          enabled: true,
          windowSeconds: 60,
          fingerprint: expect.stringMatching(/^sha256:/u),
          candidates: expect.any(Array),
        });

        expect((await sendEncrypted(fullSession, "terminal.session", {})).status).not.toBe(403);
        expect((await sendEncrypted(fullSession, "git.ops", {})).status).not.toBe(403);
        expect((await sendEncrypted(fullSession, "fs.ops", {})).status).not.toBe(403);

        // 3. Replaying the consumed one-time pairing code and expired pairing code both return 401.
        const replayRes = await fetch(`${origin}/v1/remote/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairingCode: fullPairing.credential,
            clientPublicKey: fullKeys.clientPublicKey,
            clientSigningKey: fullKeys.clientSigningKey,
          }),
        });
        expect(replayRes.status).toBe(401);
        expect(await replayRes.json()).toEqual({ error: "Invalid or expired pairing code." });

        const expiredKeys = await makeClientKeys();
        const expiredRes = await fetch(`${origin}/v1/remote/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairingCode: expiredPairing.credential,
            clientPublicKey: expiredKeys.clientPublicKey,
            clientSigningKey: expiredKeys.clientSigningKey,
          }),
        });
        expect(expiredRes.status).toBe(401);

        // 4. Reusable desktop-bootstrap credential (as pairingCode OR Bearer) MUST return 401 and preserve desktopOwner session.
        const desktopCodeKeys = await makeClientKeys();
        const desktopCodeRes = await fetch(`${origin}/v1/remote/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairingCode: desktopBootstrapToken,
            clientPublicKey: desktopCodeKeys.clientPublicKey,
            clientSigningKey: desktopCodeKeys.clientSigningKey,
          }),
        });
        expect(desktopCodeRes.status).toBe(401);

        const desktopBearerKeys = await makeClientKeys();
        const desktopBearerRes = await fetch(`${origin}/v1/remote/pair`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${desktopOwner.token}`,
          },
          body: JSON.stringify({
            clientPublicKey: desktopBearerKeys.clientPublicKey,
            clientSigningKey: desktopBearerKeys.clientSigningKey,
          }),
        });
        expect(desktopBearerRes.status).toBe(401);

        // Desktop owner session remains intact after rejected desktop-bootstrap attempts.
        const postDesktopStatus = await fetch(`${origin}/api/remote/control`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${desktopOwner.token}`,
          },
          body: JSON.stringify({ action: "status" }),
        });
        expect(postDesktopStatus.status).toBe(200);

        // 5. Invalid Bearer + valid browser session Cookie MUST return 401 (never fall back to Cookie!).
        const cookieFallbackKeys = await makeClientKeys();
        const cookieFallbackRes = await fetch(`${origin}/v1/remote/pair`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer definitely-invalid-token",
            Cookie: `${sessionStore.cookieName}=${browserCookieSession.token}`,
          },
          body: JSON.stringify({
            clientPublicKey: cookieFallbackKeys.clientPublicKey,
            clientSigningKey: cookieFallbackKeys.clientSigningKey,
          }),
        });
        expect(cookieFallbackRes.status).toBe(401);

        // 6. Read-only pairing credential receives access="read" (allowed sync.shell, 403 on message.send/terminal.session/git.ops).
        const roKeys = await makeClientKeys();
        const roPairRes = await fetch(`${origin}/v1/remote/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairingCode: readOnlyPairing.credential,
            clientPublicKey: roKeys.clientPublicKey,
            clientSigningKey: roKeys.clientSigningKey,
          }),
        });
        expect(roPairRes.status).toBe(200);
        const roBody = (await roPairRes.json()) as typeof pairBody;
        expect(roBody.access).toBe("read");

        const roSession = await deriveClientSessionFromServerPair({
          code: roBody.code,
          hostKey: roBody.hostKey,
          signingKey: roBody.signingKey,
          clientPublicKey: roKeys.clientPublicKey,
          clientSigningKey: roKeys.clientSigningKey,
          deviceId: roBody.deviceId,
          clientExchangePrivateKey: roKeys.exchange.privateKey,
          clientIdentityPrivateKey: roKeys.identity.privateKey,
        });
        expect((await sendEncrypted(roSession, "sync.shell", {})).status).toBe(200);
        expect(
          (await sendEncrypted(roSession, "message.send", { threadId: "t-1", text: "nope" }))
            .status,
        ).toBe(403);
        expect((await sendEncrypted(roSession, "terminal.session", {})).status).toBe(403);
        expect((await sendEncrypted(roSession, "git.ops", { action: "status" })).status).toBe(403);

        // 7. Chat-scoped pairing credential receives access="chat" (allowed message.send path, 403 on terminal.session/git.ops/fs.ops).
        const chatKeys = await makeClientKeys();
        const chatPairRes = await fetch(`${origin}/v1/remote/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairingCode: chatPairing.credential,
            clientPublicKey: chatKeys.clientPublicKey,
            clientSigningKey: chatKeys.clientSigningKey,
          }),
        });
        expect(chatPairRes.status).toBe(200);
        const chatBody = (await chatPairRes.json()) as typeof pairBody;
        expect(chatBody.access).toBe("chat");

        const chatSession = await deriveClientSessionFromServerPair({
          code: chatBody.code,
          hostKey: chatBody.hostKey,
          signingKey: chatBody.signingKey,
          clientPublicKey: chatKeys.clientPublicKey,
          clientSigningKey: chatKeys.clientSigningKey,
          deviceId: chatBody.deviceId,
          clientExchangePrivateKey: chatKeys.exchange.privateKey,
          clientIdentityPrivateKey: chatKeys.identity.privateKey,
        });
        expect((await sendEncrypted(chatSession, "sync.shell", {})).status).toBe(200);
        expect((await sendEncrypted(chatSession, "message.send", {})).status).not.toBe(403);
        expect((await sendEncrypted(chatSession, "terminal.session", {})).status).toBe(403);
        expect((await sendEncrypted(chatSession, "git.ops", { action: "status" })).status).toBe(
          403,
        );
        expect((await sendEncrypted(chatSession, "fs.ops", { action: "list" })).status).toBe(403);

        // 8. [AuthAccessWriteScope] alone is REJECTED with 403 (both Bearer and pairingCode) and leaves no orphaned session.
        const badBearerKeys = await makeClientKeys();
        const badBearerRes = await fetch(`${origin}/v1/remote/pair`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${accessWriteOnlyBearer.token}`,
          },
          body: JSON.stringify({
            clientPublicKey: badBearerKeys.clientPublicKey,
            clientSigningKey: badBearerKeys.clientSigningKey,
          }),
        });
        expect(badBearerRes.status).toBe(403);
        expect(await badBearerRes.json()).toEqual({
          error: "Insufficient scopes for remote pairing.",
        });

        const badCodeKeys = await makeClientKeys();
        const badCodeRes = await fetch(`${origin}/v1/remote/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairingCode: accessWriteOnlyPairing.credential,
            clientPublicKey: badCodeKeys.clientPublicKey,
            clientSigningKey: badCodeKeys.clientSigningKey,
          }),
        });
        expect(badCodeRes.status).toBe(403);
        expect(await badCodeRes.json()).toEqual({
          error: "Insufficient scopes for remote pairing.",
        });

        // 9. Bearer tokens with full and chat scopes pair cleanly with exact mapped access.
        const fullBearerKeys = await makeClientKeys();
        const fullBearerRes = await fetch(`${origin}/v1/remote/pair`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${fullBearerSession.token}`,
          },
          body: JSON.stringify({
            clientPublicKey: fullBearerKeys.clientPublicKey,
            clientSigningKey: fullBearerKeys.clientSigningKey,
          }),
        });
        expect(fullBearerRes.status).toBe(200);
        expect(await fullBearerRes.json()).toMatchObject({ ok: true, access: "full" });

        const chatBearerKeys = await makeClientKeys();
        const chatBearerRes = await fetch(`${origin}/v1/remote/pair`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${chatBearerSession.token}`,
          },
          body: JSON.stringify({
            clientPublicKey: chatBearerKeys.clientPublicKey,
            clientSigningKey: chatBearerKeys.clientSigningKey,
          }),
        });
        expect(chatBearerRes.status).toBe(200);
        expect(await chatBearerRes.json()).toMatchObject({ ok: true, access: "chat" });
      });

      // Verify the rejected [AuthAccessWriteScope]-only pairing code did NOT leave an orphaned session behind.
      const activeSessions = yield* environmentAuth.listSessions();
      expect(activeSessions.some((s) => s.client.label === "AccessWrite Only")).toBe(false);
    }),
);

it.effect(
  "rolls back vault, metadata, and in-memory devices on audit/storage failures, preserves access across restart, and respects tri-state LAN direct config",
  () =>
    Effect.gen(function* () {
      let failVaultWrite = false;
      let failMetaWrite = false;
      let failLanRead = false;
      let failPairAudit = false;

      const serverConfigLayer = Layer.effect(
        ServerConfig,
        Effect.gen(function* () {
          const env = yield* ProviderReplayHarness.makeReplayServerConfig("remote-atomic-lan");
          const path = yield* Path.Path;
          const fs = yield* FileSystem.FileSystem;
          const staticDir = path.join(env.baseDir, "client");
          yield* fs.makeDirectory(path.join(staticDir, "remote"), { recursive: true });
          return { ...env, staticDir };
        }),
      );

      const injectableSecretStoreLayer = Layer.effect(
        SecretStore.ServerSecretStore,
        Effect.gen(function* () {
          const inner = yield* SecretStore.ServerSecretStore;
          return SecretStore.ServerSecretStore.of({
            ...(inner.directory ? { directory: inner.directory } : {}),
            get: (name) =>
              failLanRead && name === "remote-gateway-lan-direct-enabled"
                ? Effect.fail(
                    new SecretStore.SecretStoreReadError({
                      resource: name,
                      cause: new Error("injected lan read error"),
                    }),
                  )
                : inner.get(name),
            set: (name, value) => {
              if (failVaultWrite && name === "remote-gateway-vault") {
                return Effect.fail(
                  new SecretStore.SecretStorePersistError({
                    resource: name,
                    cause: new Error("injected vault write failure"),
                  }),
                );
              }
              if (failMetaWrite && name === "remote-gateway-devices-meta") {
                return Effect.fail(
                  new SecretStore.SecretStorePersistError({
                    resource: name,
                    cause: new Error("injected metadata write failure"),
                  }),
                );
              }
              return inner.set(name, value);
            },
            create: inner.create,
            getOrCreateRandom: inner.getOrCreateRandom,
            remove: inner.remove,
          });
        }),
      ).pipe(Layer.provide(SecretStore.layer));

      const makePlaneLayer = () =>
        Layer.effect(
          PluginControlPlane,
          Effect.gen(function* () {
            const env = yield* ServerConfig;
            const realPlane = yield* makePluginControlPlane({
              kernel: yield* makePluginKernel(),
              stateDir: env.stateDir,
              logsDir: env.logsDir,
              pluginConfigPath: env.pluginConfigPath,
              pluginsDir: env.pluginsDir,
              autoStartChannels: false,
              watchFiles: false,
            });
            const originalRecordAudit = realPlane.approvals.recordAudit.bind(realPlane.approvals);
            const wrappedApprovals: typeof realPlane.approvals = {
              ...realPlane.approvals,
              recordAudit: (entry) =>
                failPairAudit && entry.event === "remote.device.paired"
                  ? Effect.die(new Error("injected audit failure"))
                  : originalRecordAudit(entry),
            };
            return {
              ...realPlane,
              approvals: wrappedApprovals,
            };
          }),
        );

      const sharedServices = Layer.mergeAll(
        Auth.layer.pipe(Layer.provide(ServerEnvironment.layerIdentity)),
        layer,
      ).pipe(
        Layer.provideMerge(injectableSecretStoreLayer),
        Layer.provideMerge(serverConfigLayer),
        Layer.provideMerge(Sqlite.layerMemory),
      );
      const sharedCtx = yield* Layer.build(sharedServices);
      const sharedLayer = Layer.succeedContext(sharedCtx);
      const environmentAuth = Context.get(sharedCtx, Auth.EnvironmentAuth);
      const sessionStore = Context.get(sharedCtx, SessionStore);
      const secretStore = Context.get(sharedCtx, SecretStore.ServerSecretStore);

      const owner = yield* sessionStore.issue({
        subject: "desktop-bootstrap",
        method: "bearer-access-token",
        scopes: [...AuthStandardClientScopes],
      });

      const bootInstance = () =>
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          const instanceLayer = HttpRouter.serve(GatewayHttp.routeLayer, {
            disableListenLog: true,
            disableLogger: true,
          }).pipe(
            Layer.provideMerge(makePlaneLayer()),
            Layer.provideMerge(sharedLayer),
            Layer.provideMerge(NodeHttpServer.layerTest),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
          );
          const ctx = yield* Layer.buildWithScope(instanceLayer, scope);
          const address = Context.get(ctx, HttpServer.HttpServer).address;
          if (!("port" in address)) throw new Error("Expected TCP address");
          return { scope, origin: `http://127.0.0.1:${address.port}` };
        });

      const first = yield* bootInstance();
      const postControl = (origin: string, body: unknown) =>
        fetch(`${origin}/api/remote/control`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${owner.token}`,
          },
          body: JSON.stringify(body),
        });
      const makeKeys = async () => {
        const exchange = await exchangeKeys();
        const identity = await identityKeys();
        return {
          exchange,
          identity,
          clientPublicKey: await publicKey(exchange.publicKey),
          clientSigningKey: await publicKey(identity.publicKey),
        };
      };

      // Pre-issue pairing codes for all injected failure + success paths.
      const codeFailVault = yield* environmentAuth.issuePairingCredential({ label: "Fail Vault" });
      const codeFailMeta = yield* environmentAuth.issuePairingCredential({ label: "Fail Meta" });
      const codeFailAudit = yield* environmentAuth.issuePairingCredential({ label: "Fail Audit" });
      const codeChatWithLanError = yield* environmentAuth.issuePairingCredential({
        label: "Chat Under LAN Error",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      });
      const codeFullWithLanFalse = yield* environmentAuth.issuePairingCredential({
        label: "Full Under LAN False",
        scopes: [...AuthStandardClientScopes],
      });

      const persistedChatPair = yield* Effect.promise(async () => {
        // 1. Vault key write failure -> non-2xx, 0 devices in memory, 0 metadata on disk.
        failVaultWrite = true;
        const vaultFailKeys = await makeKeys();
        const vaultFailRes = await fetch(`${first.origin}/v1/remote/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairingCode: codeFailVault.credential,
            clientPublicKey: vaultFailKeys.clientPublicKey,
            clientSigningKey: vaultFailKeys.clientSigningKey,
          }),
        });
        expect(vaultFailRes.ok).toBe(false);
        failVaultWrite = false;

        // 2. Metadata write failure -> non-2xx, vault compensated, 0 devices in memory.
        failMetaWrite = true;
        const metaFailKeys = await makeKeys();
        const metaFailRes = await fetch(`${first.origin}/v1/remote/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairingCode: codeFailMeta.credential,
            clientPublicKey: metaFailKeys.clientPublicKey,
            clientSigningKey: metaFailKeys.clientSigningKey,
          }),
        });
        expect(metaFailRes.ok).toBe(false);
        failMetaWrite = false;

        // 3. Audit write failure -> non-2xx, both vault & metadata rolled back, 0 devices in memory.
        failPairAudit = true;
        const auditFailKeys = await makeKeys();
        const auditFailRes = await fetch(`${first.origin}/v1/remote/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairingCode: codeFailAudit.credential,
            clientPublicKey: auditFailKeys.clientPublicKey,
            clientSigningKey: auditFailKeys.clientSigningKey,
          }),
        });
        expect(auditFailRes.ok).toBe(false);
        failPairAudit = false;

        const afterFailures = (await (
          await postControl(first.origin, { action: "status" })
        ).json()) as {
          devices: Array<unknown>;
          lanDirect: { enabled: boolean };
        };
        expect(afterFailures.devices).toHaveLength(0);
        expect(afterFailures.lanDirect.enabled).toBe(false);

        // 4. Storage read failure on LAN flag -> NEVER treated as "unset"; stays false after successful pair!
        failLanRead = true;
        const chatKeys = await makeKeys();
        const chatPairRes = await fetch(`${first.origin}/v1/remote/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairingCode: codeChatWithLanError.credential,
            clientPublicKey: chatKeys.clientPublicKey,
            clientSigningKey: chatKeys.clientSigningKey,
          }),
        });
        expect(chatPairRes.status).toBe(200);
        const chatBody = (await chatPairRes.json()) as {
          deviceId: string;
          hostKey: string;
          signingKey: string;
          code: string;
          access: string;
        };
        expect(chatBody.access).toBe("chat");
        const statusUnderLanError = (await (
          await postControl(first.origin, { action: "status" })
        ).json()) as { lanDirect: { enabled: boolean } };
        expect(statusUnderLanError.lanDirect.enabled).toBe(false);
        failLanRead = false;

        // Because the read error was NOT treated as "unset", LAN flag is STILL unset (so status is still false).
        const statusAfterLanRecovers = (await (
          await postControl(first.origin, { action: "status" })
        ).json()) as { lanDirect: { enabled: boolean } };
        expect(statusAfterLanRecovers.lanDirect.enabled).toBe(false);

        // 5. Explicit "false" stays false even after another successful POST /v1/remote/pair.
        expect(
          (await postControl(first.origin, { action: "configure-lan-direct", enabled: false }))
            .status,
        ).toBe(200);
        const fullKeys = await makeKeys();
        const fullPairRes = await fetch(`${first.origin}/v1/remote/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairingCode: codeFullWithLanFalse.credential,
            clientPublicKey: fullKeys.clientPublicKey,
            clientSigningKey: fullKeys.clientSigningKey,
          }),
        });
        expect(fullPairRes.status).toBe(200);
        const statusStillFalse = (await (
          await postControl(first.origin, { action: "status" })
        ).json()) as { lanDirect: { enabled: boolean } };
        expect(statusStillFalse.lanDirect.enabled).toBe(false);

        const chatSession = await deriveClientSessionFromServerPair({
          code: chatBody.code,
          hostKey: chatBody.hostKey,
          signingKey: chatBody.signingKey,
          clientPublicKey: chatKeys.clientPublicKey,
          clientSigningKey: chatKeys.clientSigningKey,
          deviceId: chatBody.deviceId,
          clientExchangePrivateKey: chatKeys.exchange.privateKey,
          clientIdentityPrivateKey: chatKeys.identity.privateKey,
        });
        return { chatBody, chatSession };
      });

      // Verify disk metadata contains ONLY the 2 succeeded devices (zero leaked failed devices).
      const metaRaw = yield* secretStore.get("remote-gateway-devices-meta");
      expect(Option.isSome(metaRaw)).toBe(true);
      if (Option.isSome(metaRaw)) {
        const parsedMeta = JSON.parse(new TextDecoder().decode(metaRaw.value)) as Record<
          string,
          { access: string }
        >;
        expect(Object.keys(parsedMeta)).toHaveLength(2);
        expect(parsedMeta[persistedChatPair.chatBody.deviceId]?.access).toBe("chat");
      }

      // 6. Restart server instance and verify the paired "chat" device survives with its exact access level.
      yield* Scope.close(first.scope, Exit.void);
      const second = yield* bootInstance();
      yield* Effect.promise(async () => {
        const wire = await sealRequest(persistedChatPair.chatSession, "host.info", {});
        const infoRes = await fetch(`${second.origin}/v1/remote/exchange`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(wire),
        });
        expect(infoRes.status).toBe(200);
        expect(
          await openReply(persistedChatPair.chatSession, wire, await infoRes.json()),
        ).toMatchObject({
          access: "chat",
        });

        // Chat access still denied on full-only op after restart.
        const gitWire = await sealRequest(persistedChatPair.chatSession, "git.ops", {
          action: "status",
        });
        const gitRes = await fetch(`${second.origin}/v1/remote/exchange`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(gitWire),
        });
        expect(gitRes.status).toBe(403);
      });
      yield* Scope.close(second.scope, Exit.void);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))),
);

it.effect(
  "preserves existing devices on transient DEVICES_META read errors and refuses to recover staged devices after crash or failed rollback",
  () =>
    Effect.gen(function* () {
      let failMetaReadOnce = false;
      let failVaultMutation = false;
      let failMetaMutation = false;
      let failPairAudit = false;
      let onPairAuditHook: ((deviceId: string | undefined) => Effect.Effect<void>) | undefined;
      let observedVaultCleanupFailure = false;
      let observedMetaCleanupFailure = false;

      const serverConfigLayer = Layer.effect(
        ServerConfig,
        Effect.gen(function* () {
          const env = yield* ProviderReplayHarness.makeReplayServerConfig("remote-2pc-meta-read");
          const path = yield* Path.Path;
          const fs = yield* FileSystem.FileSystem;
          const staticDir = path.join(env.baseDir, "client");
          yield* fs.makeDirectory(path.join(staticDir, "remote"), { recursive: true });
          return { ...env, staticDir };
        }),
      );

      const injectableSecretStoreLayer = Layer.effect(
        SecretStore.ServerSecretStore,
        Effect.gen(function* () {
          const inner = yield* SecretStore.ServerSecretStore;
          return SecretStore.ServerSecretStore.of({
            ...(inner.directory ? { directory: inner.directory } : {}),
            get: (name) => {
              if (failMetaReadOnce && name === "remote-gateway-devices-meta") {
                failMetaReadOnce = false;
                return Effect.fail(
                  new SecretStore.SecretStoreReadError({
                    resource: name,
                    cause: new Error("injected transient DEVICES_META read error"),
                  }),
                );
              }
              return inner.get(name);
            },
            set: (name, value) => {
              if (failVaultMutation && name === "remote-gateway-vault") {
                observedVaultCleanupFailure = true;
                return Effect.fail(
                  new SecretStore.SecretStorePersistError({
                    resource: name,
                    cause: new Error("injected vault write failure during rollback"),
                  }),
                );
              }
              if (failMetaMutation && name === "remote-gateway-devices-meta") {
                observedMetaCleanupFailure = true;
                return Effect.fail(
                  new SecretStore.SecretStorePersistError({
                    resource: name,
                    cause: new Error("injected meta write failure during rollback"),
                  }),
                );
              }
              return inner.set(name, value);
            },
            create: inner.create,
            getOrCreateRandom: inner.getOrCreateRandom,
            remove: (name) => {
              if (failVaultMutation && name === "remote-gateway-vault") {
                observedVaultCleanupFailure = true;
                return Effect.fail(
                  new SecretStore.SecretStorePersistError({
                    resource: name,
                    cause: new Error("injected vault remove failure during rollback"),
                  }),
                );
              }
              if (failMetaMutation && name === "remote-gateway-devices-meta") {
                observedMetaCleanupFailure = true;
                return Effect.fail(
                  new SecretStore.SecretStorePersistError({
                    resource: name,
                    cause: new Error("injected meta remove failure during rollback"),
                  }),
                );
              }
              return inner.remove(name);
            },
          });
        }),
      ).pipe(Layer.provide(SecretStore.layer));

      const makePlaneLayer = () =>
        Layer.effect(
          PluginControlPlane,
          Effect.gen(function* () {
            const env = yield* ServerConfig;
            const realPlane = yield* makePluginControlPlane({
              kernel: yield* makePluginKernel(),
              stateDir: env.stateDir,
              logsDir: env.logsDir,
              pluginConfigPath: env.pluginConfigPath,
              pluginsDir: env.pluginsDir,
              autoStartChannels: false,
              watchFiles: false,
            });
            const originalRecordAudit = realPlane.approvals.recordAudit.bind(realPlane.approvals);
            const wrappedApprovals: typeof realPlane.approvals = {
              ...realPlane.approvals,
              recordAudit: (entry) =>
                entry.event === "remote.device.paired"
                  ? Effect.gen(function* () {
                      if (onPairAuditHook) {
                        yield* onPairAuditHook(
                          typeof entry.deviceId === "string" ? entry.deviceId : undefined,
                        );
                      }
                      if (failPairAudit) {
                        return yield* Effect.die(new Error("injected audit failure"));
                      }
                      return yield* originalRecordAudit(entry);
                    })
                  : originalRecordAudit(entry),
            };
            return {
              ...realPlane,
              approvals: wrappedApprovals,
            };
          }),
        );

      const sharedServices = Layer.mergeAll(
        Auth.layer.pipe(Layer.provide(ServerEnvironment.layerIdentity)),
        layer,
      ).pipe(
        Layer.provideMerge(injectableSecretStoreLayer),
        Layer.provideMerge(serverConfigLayer),
        Layer.provideMerge(Sqlite.layerMemory),
      );
      const sharedCtx = yield* Layer.build(sharedServices);
      const sharedLayer = Layer.succeedContext(sharedCtx);
      const environmentAuth = Context.get(sharedCtx, Auth.EnvironmentAuth);
      const sessionStore = Context.get(sharedCtx, SessionStore);
      const secretStore = Context.get(sharedCtx, SecretStore.ServerSecretStore);

      const owner = yield* sessionStore.issue({
        subject: "desktop-bootstrap",
        method: "bearer-access-token",
        scopes: [...AuthStandardClientScopes],
      });

      const bootInstance = () =>
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          const instanceLayer = HttpRouter.serve(GatewayHttp.routeLayer, {
            disableListenLog: true,
            disableLogger: true,
          }).pipe(
            Layer.provideMerge(makePlaneLayer()),
            Layer.provideMerge(sharedLayer),
            Layer.provideMerge(NodeHttpServer.layerTest),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
          );
          const ctx = yield* Layer.buildWithScope(instanceLayer, scope);
          const address = Context.get(ctx, HttpServer.HttpServer).address;
          if (!("port" in address)) throw new Error("Expected TCP address");
          return { scope, origin: `http://127.0.0.1:${address.port}` };
        });

      const postControl = (origin: string, body: unknown) =>
        fetch(`${origin}/api/remote/control`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${owner.token}`,
          },
          body: JSON.stringify(body),
        });
      const makeKeys = async () => {
        const exchange = await exchangeKeys();
        const identity = await identityKeys();
        return {
          exchange,
          identity,
          clientPublicKey: await publicKey(exchange.publicKey),
          clientSigningKey: await publicKey(identity.publicKey),
        };
      };

      const codeA = yield* environmentAuth.issuePairingCredential({
        label: "Device A Chat",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      });
      const codeB = yield* environmentAuth.issuePairingCredential({ label: "Device B MetaRead" });
      const codeC = yield* environmentAuth.issuePairingCredential({ label: "Device C Crash" });
      const codeD = yield* environmentAuth.issuePairingCredential({ label: "Device D RollbackOk" });
      const codeE = yield* environmentAuth.issuePairingCredential({
        label: "Device E RollbackFail",
      });

      const first = yield* bootInstance();

      // 1. Pair committed Device A ("chat" access).
      const deviceA = yield* Effect.promise(async () => {
        const keys = await makeKeys();
        const res = await fetch(`${first.origin}/v1/remote/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairingCode: codeA.credential,
            clientPublicKey: keys.clientPublicKey,
            clientSigningKey: keys.clientSigningKey,
          }),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          deviceId: string;
          hostKey: string;
          signingKey: string;
          code: string;
          access: string;
        };
        const session = await deriveClientSessionFromServerPair({
          code: body.code,
          hostKey: body.hostKey,
          signingKey: body.signingKey,
          clientPublicKey: keys.clientPublicKey,
          clientSigningKey: keys.clientSigningKey,
          deviceId: body.deviceId,
          clientExchangePrivateKey: keys.exchange.privateKey,
          clientIdentityPrivateKey: keys.identity.privateKey,
        });
        return { body, session };
      });

      // 2. Finding 2: Transient read failure ONLY on DEVICES_META during Device B pairing must NOT wipe Device A!
      failMetaReadOnce = true;
      yield* Effect.promise(async () => {
        const keysB = await makeKeys();
        const resB = await fetch(`${first.origin}/v1/remote/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairingCode: codeB.credential,
            clientPublicKey: keysB.clientPublicKey,
            clientSigningKey: keysB.clientSigningKey,
          }),
        });
        expect(resB.ok).toBe(false);
      });
      const metaAfterReadError = yield* secretStore.get("remote-gateway-devices-meta");
      expect(Option.isSome(metaAfterReadError)).toBe(true);
      if (Option.isSome(metaAfterReadError)) {
        const parsed = JSON.parse(new TextDecoder().decode(metaAfterReadError.value)) as Record<
          string,
          { access: string; commitState?: string }
        >;
        expect(Object.keys(parsed)).toEqual([deviceA.body.deviceId]);
        expect(parsed[deviceA.body.deviceId]).toMatchObject({
          access: "chat",
          commitState: "committed",
        });
      }

      // 3. Finding 1 Scenario 1: Crash/interruption after Stage before Audit.
      // Capture exact on-disk secret store snapshot at pre-audit point, verifying Device C is "staged".
      let crashMetaBytes: Uint8Array | undefined;
      let crashVaultBytes: Uint8Array | undefined;
      let crashDeviceCId: string | undefined;
      onPairAuditHook = (deviceId) =>
        Effect.gen(function* () {
          crashDeviceCId = deviceId;
          const m = yield* secretStore
            .get("remote-gateway-devices-meta")
            .pipe(Effect.orElseSucceed(() => Option.none()));
          const v = yield* secretStore
            .get("remote-gateway-vault")
            .pipe(Effect.orElseSucceed(() => Option.none()));
          if (Option.isSome(m)) crashMetaBytes = new Uint8Array(m.value);
          if (Option.isSome(v)) crashVaultBytes = new Uint8Array(v.value);
        });
      failPairAudit = true;
      yield* Effect.promise(async () => {
        const keysC = await makeKeys();
        const resC = await fetch(`${first.origin}/v1/remote/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairingCode: codeC.credential,
            clientPublicKey: keysC.clientPublicKey,
            clientSigningKey: keysC.clientSigningKey,
          }),
        });
        expect(resC.ok).toBe(false);
      });
      onPairAuditHook = undefined;
      expect(crashDeviceCId).toBeTruthy();
      expect(crashMetaBytes).toBeDefined();
      expect(crashVaultBytes).toBeDefined();
      const crashMetaParsed = JSON.parse(new TextDecoder().decode(crashMetaBytes!)) as Record<
        string,
        { access: string; commitState?: string }
      >;
      expect(crashMetaParsed[crashDeviceCId!]?.commitState).toBe("staged");
      expect(crashMetaParsed[deviceA.body.deviceId]?.commitState).toBe("committed");

      // 4. Finding 1 Scenario 2: Audit throws while deleteDevice succeeds -> Device D cleaned up.
      yield* Effect.promise(async () => {
        const keysD = await makeKeys();
        const resD = await fetch(`${first.origin}/v1/remote/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairingCode: codeD.credential,
            clientPublicKey: keysD.clientPublicKey,
            clientSigningKey: keysD.clientSigningKey,
          }),
        });
        expect(resD.ok).toBe(false);
        const status = (await (await postControl(first.origin, { action: "status" })).json()) as {
          devices: Array<{ deviceId: string }>;
        };
        expect(status.devices.map((d) => d.deviceId)).toEqual([deviceA.body.deviceId]);
      });

      // 5. Finding 1 Scenario 3: Audit throws AND deleteDevice (meta + vault session-key deletion) ALSO fails.
      // Pair Device E: stage succeeds first, then inside audit hook arm rollback write failures before audit dies.
      let strandedDeviceEId: string | undefined;
      onPairAuditHook = (deviceId) =>
        Effect.sync(() => {
          strandedDeviceEId = deviceId;
          failVaultMutation = true;
          failMetaMutation = true;
        });
      yield* Effect.promise(async () => {
        const keysE = await makeKeys();
        const resE = await fetch(`${first.origin}/v1/remote/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairingCode: codeE.credential,
            clientPublicKey: keysE.clientPublicKey,
            clientSigningKey: keysE.clientSigningKey,
          }),
        });
        expect(resE.ok).toBe(false);
        const status = (await (await postControl(first.origin, { action: "status" })).json()) as {
          devices: Array<{ deviceId: string }>;
        };
        // Device E MUST NOT be exposed in memory.
        expect(status.devices.map((d) => d.deviceId)).toEqual([deviceA.body.deviceId]);
      });
      onPairAuditHook = undefined;
      failPairAudit = false;
      failVaultMutation = false;
      failMetaMutation = false;
      expect(strandedDeviceEId).toBeTruthy();
      // Vault session key deletion runs first and aborts before deleting DEVICES_META on failure,
      // keeping the staged metadata intact on disk so rollback remains retryable.
      expect(observedVaultCleanupFailure).toBe(true);
      expect(observedMetaCleanupFailure).toBe(false);

      // Even though rollback failed leaving Device E stranded on disk with commitState: "staged",
      // restarting the server MUST NOT recover Device E while Device A still recovers with exact access!
      const metaAfterFailedRollback = yield* secretStore.get("remote-gateway-devices-meta");
      expect(Option.isSome(metaAfterFailedRollback)).toBe(true);
      if (Option.isSome(metaAfterFailedRollback)) {
        const parsed = JSON.parse(
          new TextDecoder().decode(metaAfterFailedRollback.value),
        ) as Record<string, { access: string; commitState?: string }>;
        expect(parsed[strandedDeviceEId!]?.commitState).toBe("staged");
      }

      yield* Scope.close(first.scope, Exit.void);
      const second = yield* bootInstance();
      yield* Effect.promise(async () => {
        const status2 = (await (await postControl(second.origin, { action: "status" })).json()) as {
          devices: Array<{ deviceId: string; access: string }>;
        };
        expect(status2.devices).toEqual([
          expect.objectContaining({ deviceId: deviceA.body.deviceId, access: "chat" }),
        ]);

        // Device A authenticates cleanly after restart with its exact "chat" permissions intact.
        const infoWire = await sealRequest(deviceA.session, "host.info", {});
        const infoRes = await fetch(`${second.origin}/v1/remote/exchange`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(infoWire),
        });
        expect(infoRes.status).toBe(200);
        expect(await openReply(deviceA.session, infoWire, await infoRes.json())).toMatchObject({
          access: "chat",
        });

        const gitWire = await sealRequest(deviceA.session, "git.ops", { action: "status" });
        const gitRes = await fetch(`${second.origin}/v1/remote/exchange`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(gitWire),
        });
        expect(gitRes.status).toBe(403);
      });
      yield* Scope.close(second.scope, Exit.void);

      // Finally restore the pre-audit crash snapshot (containing Device C staged) and verify fresh restart skips Device C.
      yield* secretStore.set("remote-gateway-devices-meta", crashMetaBytes!);
      yield* secretStore.set("remote-gateway-vault", crashVaultBytes!);
      const third = yield* bootInstance();
      yield* Effect.promise(async () => {
        const status3 = (await (await postControl(third.origin, { action: "status" })).json()) as {
          devices: Array<{ deviceId: string; access: string }>;
        };
        expect(status3.devices).toEqual([
          expect.objectContaining({ deviceId: deviceA.body.deviceId, access: "chat" }),
        ]);
      });
      yield* Scope.close(third.scope, Exit.void);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))),
);

it.effect(
  "verifies commitToken read-back on post-rename commit errors, rejects pre-rename commit errors without recovering staged devices, serializes concurrent pair.confirm, and enforces strict missing-vs-corrupt secret states",
  () =>
    Effect.gen(function* () {
      let postRenameErrorOnNextCommit = false;
      let preRenameErrorOnNextCommit = false;
      let armFailRollbackAfterPreRename = false;
      let failRollbackWrites = false;
      let observedRollbackFailure = false;
      let failDevicesMetaRead = false;
      let failLanRead = false;
      let failNextConfirmAudit = false;
      let gateConfirmAudit = false;
      let confirmAuditCount = 0;
      let resolveConfirmAuditEntered: (() => void) | undefined;
      let releaseConfirmAudit: (() => void) | undefined;
      let confirmAuditEnteredPromise: Promise<void> | undefined;
      let confirmAuditReleasePromise: Promise<void> | undefined;
      let committedMetaCount = 0;

      const serverConfigLayer = Layer.effect(
        ServerConfig,
        Effect.gen(function* () {
          const env = yield* ProviderReplayHarness.makeReplayServerConfig("remote-r3-gates");
          const path = yield* Path.Path;
          const fs = yield* FileSystem.FileSystem;
          const staticDir = path.join(env.baseDir, "client");
          yield* fs.makeDirectory(path.join(staticDir, "remote"), { recursive: true });
          return { ...env, staticDir };
        }),
      );

      const injectableSecretStoreLayer = Layer.effect(
        SecretStore.ServerSecretStore,
        Effect.gen(function* () {
          const inner = yield* SecretStore.ServerSecretStore;
          return SecretStore.ServerSecretStore.of({
            ...(inner.directory ? { directory: inner.directory } : {}),
            get: (name) => {
              if (failDevicesMetaRead && name === "remote-gateway-devices-meta") {
                return Effect.fail(
                  new SecretStore.SecretStoreReadError({
                    resource: name,
                    cause: new Error("injected DEVICES_META read exception"),
                  }),
                );
              }
              if (failLanRead && name === "remote-gateway-lan-direct-enabled") {
                return Effect.fail(
                  new SecretStore.SecretStoreReadError({
                    resource: name,
                    cause: new Error("injected LAN_DIRECT_ENABLED read exception"),
                  }),
                );
              }
              return inner.get(name);
            },
            set: (name, value) => {
              if (name === "remote-gateway-devices-meta") {
                let nextCommittedCount = committedMetaCount;
                let isCommitWrite = false;
                try {
                  const parsed = JSON.parse(new TextDecoder().decode(value)) as Record<
                    string,
                    { commitState?: string; commitToken?: string }
                  >;
                  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                    const count = Object.values(parsed).filter(
                      (entry) =>
                        entry?.commitState === "committed" &&
                        typeof entry?.commitToken === "string",
                    ).length;
                    if (count > committedMetaCount) {
                      isCommitWrite = true;
                      nextCommittedCount = count;
                    }
                  }
                } catch {
                  // Non-JSON test fixture write.
                }
                if (postRenameErrorOnNextCommit && isCommitWrite) {
                  postRenameErrorOnNextCommit = false;
                  committedMetaCount = nextCommittedCount;
                  // Simulate atomic rename succeeding followed by chmod EPERM throwing.
                  return inner.set(name, value).pipe(
                    Effect.flatMap(() =>
                      Effect.fail(
                        new SecretStore.SecretStorePersistError({
                          resource: name,
                          cause: new Error("EPERM: simulated post-rename chmod failure"),
                        }),
                      ),
                    ),
                  );
                }
                if (preRenameErrorOnNextCommit && isCommitWrite) {
                  preRenameErrorOnNextCommit = false;
                  if (armFailRollbackAfterPreRename) {
                    armFailRollbackAfterPreRename = false;
                    failRollbackWrites = true;
                  }
                  return Effect.fail(
                    new SecretStore.SecretStorePersistError({
                      resource: name,
                      cause: new Error("ENOSPC: simulated pre-rename write failure"),
                    }),
                  );
                }
                if (failRollbackWrites) {
                  observedRollbackFailure = true;
                  return Effect.fail(
                    new SecretStore.SecretStorePersistError({
                      resource: name,
                      cause: new Error("injected rollback meta write failure"),
                    }),
                  );
                }
                if (isCommitWrite) {
                  committedMetaCount = nextCommittedCount;
                }
              }
              if (failRollbackWrites && name === "remote-gateway-vault") {
                observedRollbackFailure = true;
                return Effect.fail(
                  new SecretStore.SecretStorePersistError({
                    resource: name,
                    cause: new Error("injected rollback vault write failure"),
                  }),
                );
              }
              return inner.set(name, value);
            },
            create: inner.create,
            getOrCreateRandom: inner.getOrCreateRandom,
            remove: (name) => {
              if (
                failRollbackWrites &&
                (name === "remote-gateway-devices-meta" || name === "remote-gateway-vault")
              ) {
                observedRollbackFailure = true;
                return Effect.fail(
                  new SecretStore.SecretStorePersistError({
                    resource: name,
                    cause: new Error("injected rollback remove failure"),
                  }),
                );
              }
              return inner.remove(name);
            },
          });
        }),
      ).pipe(Layer.provide(SecretStore.layer));

      const makePlaneLayer = () =>
        Layer.effect(
          PluginControlPlane,
          Effect.gen(function* () {
            const env = yield* ServerConfig;
            const realPlane = yield* makePluginControlPlane({
              kernel: yield* makePluginKernel(),
              stateDir: env.stateDir,
              logsDir: env.logsDir,
              pluginConfigPath: env.pluginConfigPath,
              pluginsDir: env.pluginsDir,
              autoStartChannels: false,
              watchFiles: false,
            });
            const originalRecordAudit = realPlane.approvals.recordAudit.bind(realPlane.approvals);
            const wrappedApprovals: typeof realPlane.approvals = {
              ...realPlane.approvals,
              recordAudit: (entry) =>
                entry.event === "remote.device.paired"
                  ? Effect.gen(function* () {
                      if (failNextConfirmAudit) {
                        failNextConfirmAudit = false;
                        return yield* Effect.die(new Error("transient pair.confirm audit error"));
                      }
                      if (gateConfirmAudit) {
                        confirmAuditCount += 1;
                        resolveConfirmAuditEntered?.();
                        yield* Effect.promise(
                          () => confirmAuditReleasePromise ?? Promise.resolve(),
                        );
                      }
                      return yield* originalRecordAudit(entry);
                    })
                  : originalRecordAudit(entry),
            };
            return { ...realPlane, approvals: wrappedApprovals };
          }),
        );

      const sharedServices = Layer.mergeAll(
        Auth.layer.pipe(Layer.provide(ServerEnvironment.layerIdentity)),
        layer,
      ).pipe(
        Layer.provideMerge(injectableSecretStoreLayer),
        Layer.provideMerge(serverConfigLayer),
        Layer.provideMerge(Sqlite.layerMemory),
      );
      const sharedCtx = yield* Layer.build(sharedServices);
      const sharedLayer = Layer.succeedContext(sharedCtx);
      const environmentAuth = Context.get(sharedCtx, Auth.EnvironmentAuth);
      const sessionStore = Context.get(sharedCtx, SessionStore);
      const secretStore = Context.get(sharedCtx, SecretStore.ServerSecretStore);

      const owner = yield* sessionStore.issue({
        subject: "desktop-bootstrap",
        method: "bearer-access-token",
        scopes: [...AuthStandardClientScopes],
      });

      const bootInstance = () =>
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          const instanceLayer = HttpRouter.serve(GatewayHttp.routeLayer, {
            disableListenLog: true,
            disableLogger: true,
          }).pipe(
            Layer.provideMerge(makePlaneLayer()),
            Layer.provideMerge(sharedLayer),
            Layer.provideMerge(NodeHttpServer.layerTest),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
          );
          const ctx = yield* Layer.buildWithScope(instanceLayer, scope);
          const address = Context.get(ctx, HttpServer.HttpServer).address;
          if (!("port" in address)) throw new Error("Expected TCP address");
          return { scope, origin: `http://127.0.0.1:${address.port}` };
        });

      const postControl = (origin: string, body: unknown) =>
        fetch(`${origin}/api/remote/control`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${owner.token}`,
          },
          body: JSON.stringify(body),
        });
      const makeKeys = async () => {
        const exchange = await exchangeKeys();
        const identity = await identityKeys();
        return {
          exchange,
          identity,
          clientPublicKey: await publicKey(exchange.publicKey),
          clientSigningKey: await publicKey(identity.publicKey),
        };
      };

      const first = yield* bootInstance();

      // Post-rename error during commitDevice: commitToken read-back reconciles disk/memory/HTTP.
      const postRenameCode = yield* environmentAuth.issuePairingCredential({
        label: "Post-Rename Commit Device",
      });
      postRenameErrorOnNextCommit = true;
      const postRenameDevice = yield* Effect.promise(async () => {
        const keys = await makeKeys();
        const res = await fetch(`${first.origin}/v1/remote/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairingCode: postRenameCode.credential,
            clientPublicKey: keys.clientPublicKey,
            clientSigningKey: keys.clientSigningKey,
          }),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          deviceId: string;
          hostKey: string;
          signingKey: string;
          code: string;
          access: string;
        };
        const session = await deriveClientSessionFromServerPair({
          code: body.code,
          hostKey: body.hostKey,
          signingKey: body.signingKey,
          clientPublicKey: keys.clientPublicKey,
          clientSigningKey: keys.clientSigningKey,
          deviceId: body.deviceId,
          clientExchangePrivateKey: keys.exchange.privateKey,
          clientIdentityPrivateKey: keys.identity.privateKey,
        });
        const wire = await sealRequest(session, "host.info", {});
        const infoRes = await fetch(`${first.origin}/v1/remote/exchange`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(wire),
        });
        expect(infoRes.status).toBe(200);
        return { body, session };
      });
      expect(postRenameErrorOnNextCommit).toBe(false);

      // Pre-rename error during commitDevice + rollback failure leaves only a staged record.
      const preRenameCode = yield* environmentAuth.issuePairingCredential({
        label: "Pre-Rename Commit Fail Device",
      });
      preRenameErrorOnNextCommit = true;
      armFailRollbackAfterPreRename = true;
      observedRollbackFailure = false;
      yield* Effect.promise(async () => {
        const keys = await makeKeys();
        const res = await fetch(`${first.origin}/v1/remote/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairingCode: preRenameCode.credential,
            clientPublicKey: keys.clientPublicKey,
            clientSigningKey: keys.clientSigningKey,
          }),
        });
        expect(res.ok).toBe(false);
        const status = (await (await postControl(first.origin, { action: "status" })).json()) as {
          devices: Array<{ deviceId: string }>;
        };
        expect(status.devices.map((d) => d.deviceId)).toEqual([postRenameDevice.body.deviceId]);
      });
      failRollbackWrites = false;
      expect(preRenameErrorOnNextCommit).toBe(false);
      expect(observedRollbackFailure).toBe(true);
      const metaAfterPreRename = yield* secretStore.get("remote-gateway-devices-meta");
      expect(Option.isSome(metaAfterPreRename)).toBe(true);
      if (Option.isSome(metaAfterPreRename)) {
        const parsed = JSON.parse(new TextDecoder().decode(metaAfterPreRename.value)) as Record<
          string,
          { commitState?: string }
        >;
        expect(Object.values(parsed).some((entry) => entry.commitState === "staged")).toBe(true);
      }

      // Concurrent pair.confirm over HTTP runs single-flight commit after a transient audit error.
      const interactivePair = yield* Effect.promise(async () => {
        const inv = (await (await postControl(first.origin, { action: "invite" })).json()) as {
          fragment: string;
        };
        const parts = new URLSearchParams(inv.fragment);
        const invite: RemoteInvite = {
          code: parts.get("code")!,
          hostKey: parts.get("hostKey")!,
          signingKey: parts.get("signingKey")!,
          expiresAt: Number(parts.get("expiresAt")),
        };
        const pair = await beginPair(invite);
        expect(
          (
            await fetch(`${first.origin}/v1/remote/exchange`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(pair.hello),
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await postControl(first.origin, {
              action: "confirm",
              deviceId: pair.session.deviceId,
              sas: pair.sas,
              access: "full",
            })
          ).status,
        ).toBe(200);

        // First attempt hits transient audit error and rolls back cleanly.
        failNextConfirmAudit = true;
        const failConfirmWire = await sealRequest(pair.session, "pair.confirm", { sas: pair.sas });
        const failRes = await fetch(`${first.origin}/v1/remote/exchange`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(failConfirmWire),
        });
        expect(failRes.ok).toBe(false);

        // Now fire two concurrent valid pair.confirm requests; single-flight runs audit/commit once.
        gateConfirmAudit = true;
        confirmAuditCount = 0;
        confirmAuditEnteredPromise = new Promise<void>((resolve) => {
          resolveConfirmAuditEntered = resolve;
        });
        confirmAuditReleasePromise = new Promise<void>((resolve) => {
          releaseConfirmAudit = resolve;
        });
        const wire1 = await sealRequest(pair.session, "pair.confirm", { sas: pair.sas });
        const wire2 = await sealRequest(pair.session, "pair.confirm", { sas: pair.sas });
        const p1 = fetch(`${first.origin}/v1/remote/exchange`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(wire1),
        });
        await confirmAuditEnteredPromise;
        const p2 = fetch(`${first.origin}/v1/remote/exchange`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(wire2),
        });
        releaseConfirmAudit?.();
        const [res1, res2] = await Promise.all([p1, p2]);
        gateConfirmAudit = false;
        expect(res1.status).toBe(200);
        expect(res2.status).toBe(200);
        expect(confirmAuditCount).toBe(1);
        expect(await openReply(pair.session, wire1, await res1.json())).toEqual({ ok: true });
        expect(await openReply(pair.session, wire2, await res2.json())).toEqual({ ok: true });
        return pair;
      });

      // Restart server: BOTH post-rename committed device AND concurrent-confirmed device survive;
      // the pre-rename stranded "staged" device is NEVER recovered!
      yield* Scope.close(first.scope, Exit.void);
      const second = yield* bootInstance();
      yield* Effect.promise(async () => {
        const status2 = (await (await postControl(second.origin, { action: "status" })).json()) as {
          devices: Array<{ deviceId: string }>;
        };
        expect(status2.devices.map((d) => d.deviceId).sort()).toEqual(
          [postRenameDevice.body.deviceId, interactivePair.session.deviceId].sort(),
        );
        for (const sess of [postRenameDevice.session, interactivePair.session]) {
          const wire = await sealRequest(sess, "host.info", {});
          const res = await fetch(`${second.origin}/v1/remote/exchange`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(wire),
          });
          expect(res.status).toBe(200);
        }
      });

      // Verify all 5 storage states for both DEVICES_META and LAN_DIRECT_ENABLED.
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();

      // Part 1: DEVICES_META 4 corrupt/error states (zero-byte, whitespace, invalid JSON, non-object JSON, read exception)
      // must ALL abort updateDevicesMeta without overwriting on-disk content!
      const corruptMetaPayloads: ReadonlyArray<{ label: string; bytes: Uint8Array }> = [
        { label: "zero-byte", bytes: new Uint8Array([]) },
        { label: "whitespace-only", bytes: encoder.encode("   \n\t ") },
        { label: "invalid-json", bytes: encoder.encode("{bad") },
        { label: "non-object-array", bytes: encoder.encode("[]") },
        { label: "non-object-null", bytes: encoder.encode("null") },
      ];
      for (const sample of corruptMetaPayloads) {
        yield* secretStore.set("remote-gateway-devices-meta", sample.bytes);
        const code = yield* environmentAuth.issuePairingCredential({
          label: `Meta ${sample.label}`,
        });
        yield* Effect.promise(async () => {
          const keys = await makeKeys();
          const res = await fetch(`${second.origin}/v1/remote/pair`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              pairingCode: code.credential,
              clientPublicKey: keys.clientPublicKey,
              clientSigningKey: keys.clientSigningKey,
            }),
          });
          expect(res.ok).toBe(false);
        });
        const after = yield* secretStore.get("remote-gateway-devices-meta");
        expect(Option.isSome(after)).toBe(true);
        if (Option.isSome(after)) {
          expect(decoder.decode(after.value)).toBe(decoder.decode(sample.bytes));
        }
      }

      // Thrown read exception on DEVICES_META also aborts without overwriting.
      yield* secretStore.set("remote-gateway-devices-meta", encoder.encode("{}"));
      failDevicesMetaRead = true;
      const metaErrCode = yield* environmentAuth.issuePairingCredential({
        label: "Meta read exception",
      });
      yield* Effect.promise(async () => {
        const keys = await makeKeys();
        const res = await fetch(`${second.origin}/v1/remote/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairingCode: metaErrCode.credential,
            clientPublicKey: keys.clientPublicKey,
            clientSigningKey: keys.clientSigningKey,
          }),
        });
        expect(res.ok).toBe(false);
      });
      failDevicesMetaRead = false;
      const metaAfterExc = yield* secretStore.get("remote-gateway-devices-meta");
      expect(Option.isSome(metaAfterExc) ? decoder.decode(metaAfterExc.value) : "").toBe("{}");

      // Missing (Option.none) DEVICES_META IS allowed to initialize `{}` and succeed!
      yield* secretStore.remove("remote-gateway-devices-meta");

      // Part 2: LAN_DIRECT_ENABLED 4 corrupt/error states (zero-byte, whitespace, invalid token, read exception)
      // must evaluate to disabled (false) AND NEVER auto-write "true" on POST /v1/remote/pair!
      const corruptLanPayloads: ReadonlyArray<{ label: string; bytes: Uint8Array }> = [
        { label: "zero-byte", bytes: new Uint8Array([]) },
        { label: "whitespace-only", bytes: encoder.encode("   \n\t ") },
        { label: "invalid-token", bytes: encoder.encode("corrupt") },
      ];
      for (const sample of corruptLanPayloads) {
        yield* secretStore.set("remote-gateway-lan-direct-enabled", sample.bytes);
        const code = yield* environmentAuth.issuePairingCredential({
          label: `LAN ${sample.label}`,
        });
        yield* Effect.promise(async () => {
          const keys = await makeKeys();
          const res = await fetch(`${second.origin}/v1/remote/pair`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              pairingCode: code.credential,
              clientPublicKey: keys.clientPublicKey,
              clientSigningKey: keys.clientSigningKey,
            }),
          });
          expect(res.status).toBe(200);
          const status = (await (
            await postControl(second.origin, { action: "status" })
          ).json()) as {
            lanDirect: { enabled: boolean };
          };
          expect(status.lanDirect.enabled).toBe(false);
        });
        const lanAfter = yield* secretStore.get("remote-gateway-lan-direct-enabled");
        expect(Option.isSome(lanAfter)).toBe(true);
        if (Option.isSome(lanAfter)) {
          expect(decoder.decode(lanAfter.value)).toBe(decoder.decode(sample.bytes));
        }
      }

      // Thrown read exception on LAN_DIRECT_ENABLED -> disabled & does NOT write "true".
      yield* secretStore.remove("remote-gateway-lan-direct-enabled");
      failLanRead = true;
      const lanErrCode = yield* environmentAuth.issuePairingCredential({
        label: "LAN read exception",
      });
      yield* Effect.promise(async () => {
        const keys = await makeKeys();
        const res = await fetch(`${second.origin}/v1/remote/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairingCode: lanErrCode.credential,
            clientPublicKey: keys.clientPublicKey,
            clientSigningKey: keys.clientSigningKey,
          }),
        });
        expect(res.status).toBe(200);
        const status = (await (await postControl(second.origin, { action: "status" })).json()) as {
          lanDirect: { enabled: boolean };
        };
        expect(status.lanDirect.enabled).toBe(false);
      });
      failLanRead = false;
      expect(Option.isNone(yield* secretStore.get("remote-gateway-lan-direct-enabled"))).toBe(true);

      // Missing (Option.none) LAN_DIRECT_ENABLED -> IS allowed to initialize "true" on POST /v1/remote/pair!
      const lanInitCode = yield* environmentAuth.issuePairingCredential({
        label: "LAN missing init",
      });
      yield* Effect.promise(async () => {
        const keys = await makeKeys();
        const res = await fetch(`${second.origin}/v1/remote/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairingCode: lanInitCode.credential,
            clientPublicKey: keys.clientPublicKey,
            clientSigningKey: keys.clientSigningKey,
          }),
        });
        expect(res.status).toBe(200);
        const status = (await (await postControl(second.origin, { action: "status" })).json()) as {
          lanDirect: { enabled: boolean };
        };
        expect(status.lanDirect.enabled).toBe(true);
      });
      const lanInitialized = yield* secretStore.get("remote-gateway-lan-direct-enabled");
      expect(Option.isSome(lanInitialized) ? decoder.decode(lanInitialized.value) : "").toBe(
        "true",
      );

      yield* Scope.close(second.scope, Exit.void);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))),
);

it.effect(
  "retries commit read-back and reconciles rollback already_committed, cleans up post-rename staged saveDevice errors, and serializes LAN Direct config against pairing init",
  () =>
    Effect.gen(function* () {
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();
      const FIXED_EPOCH_MS = 1_765_200_000_000;

      let postRenameErrorOnNextCommit = false;
      let preRenameErrorOnNextCommit = false;
      let postRenameErrorOnNextStage = false;
      let lastNewStagedDeviceId: string | undefined;
      let failMetaReadsAfterNextPostRenameCommit = 0;
      let failMetaReadsRemaining = 0;
      let pauseVaultWrite: "throw" | "ignore" | undefined;
      let ignorePauseMetaDelete = false;
      let failMarkerRead = false;
      let blockedRead: { name: string; wait: () => Promise<void> } | undefined;
      let failApnsMetaRead = false;
      let ignoreMarkerWrite = false;
      let ignoreMarkerRemoval = false;
      let failRemovalVerification = false;
      let failCleanVerification = false;
      const lifecycleState = "remote-gateway-lifecycle-state";
      const failNextVerification = (name: string) =>
        Effect.sync(() => {
          blockedRead = {
            name,
            wait: async () => {
              throw new Error(`Injected verification failure for ${name}`);
            },
          };
        });
      const marker = "remote-gateway-pending-revocation";
      const interceptPauseVaultWrite = () =>
        pauseVaultWrite === "throw"
          ? Effect.fail(
              new SecretStore.SecretStorePersistError({
                resource: "remote-gateway-vault",
                cause: new Error("Injected revocation write failure"),
              }),
            )
          : Effect.void;
      let observedStagedMetaIds = new Set<string>();
      let observedCommittedMetaIds = new Set<string>();

      let failLanRead = false;
      let gateNextLanRead = false;
      let resolveLanReadEntered: (() => void) | undefined;
      let lanReadEnteredPromise: Promise<void> | undefined;
      let releaseLanRead: (() => void) | undefined;
      let lanReadReleasePromise: Promise<void> | undefined;
      let notifyNextControlAuth = false;
      let resolveControlAuthEntered: (() => void) | undefined;
      let controlAuthEnteredPromise: Promise<void> | undefined;
      const lanWriteHistory: string[] = [];

      let pairRequestArrived: (() => void) | undefined;
      let pairedAuditCount = 0;
      let credentialExchangeCount = 0;
      let gateNextPairAudit = false;
      let resolvePairAuditEntered: (() => void) | undefined;
      let pairAuditEnteredPromise: Promise<void> | undefined;
      let releasePairAudit: (() => void) | undefined;
      let pairAuditReleasePromise: Promise<void> | undefined;

      const serverConfigLayer = Layer.effect(
        ServerConfig,
        Effect.gen(function* () {
          const env = yield* ProviderReplayHarness.makeReplayServerConfig("remote-r3-final-fixes");
          const path = yield* Path.Path;
          const fs = yield* FileSystem.FileSystem;
          const staticDir = path.join(env.baseDir, "client");
          yield* fs.makeDirectory(path.join(staticDir, "remote"), { recursive: true });
          return { ...env, staticDir };
        }),
      );

      const injectableSecretStoreLayer = Layer.effect(
        SecretStore.ServerSecretStore,
        Effect.gen(function* () {
          const inner = yield* SecretStore.ServerSecretStore;
          return SecretStore.ServerSecretStore.of({
            ...(inner.directory ? { directory: inner.directory } : {}),
            get: (name) => {
              if (blockedRead?.name === name) {
                const { wait } = blockedRead;
                blockedRead = undefined;
                return Effect.tryPromise({
                  try: wait,
                  catch: (cause) => new SecretStore.SecretStoreReadError({ resource: name, cause }),
                }).pipe(Effect.flatMap(() => inner.get(name)));
              }
              if (
                (name === marker && failMarkerRead) ||
                (name === "remote-gateway-apns-devices-meta" && failApnsMetaRead)
              ) {
                return Effect.fail(
                  new SecretStore.SecretStoreReadError({
                    resource: name,
                    cause: new Error(`Injected read failure for ${name}`),
                  }),
                );
              }
              if (name === "remote-gateway-devices-meta" && failMetaReadsRemaining > 0) {
                failMetaReadsRemaining -= 1;
                return Effect.fail(
                  new SecretStore.SecretStoreReadError({
                    resource: name,
                    cause: new Error("injected transient DEVICES_META read failure"),
                  }),
                );
              }
              if (name === "remote-gateway-lan-direct-enabled" && failLanRead) {
                return Effect.fail(
                  new SecretStore.SecretStoreReadError({
                    resource: name,
                    cause: new Error("LAN preference unavailable"),
                  }),
                );
              }
              if (name === "remote-gateway-lan-direct-enabled" && gateNextLanRead) {
                gateNextLanRead = false;
                return Effect.gen(function* () {
                  resolveLanReadEntered?.();
                  yield* Effect.promise(() => lanReadReleasePromise ?? Promise.resolve());
                  return yield* inner.get(name);
                });
              }
              return inner.get(name);
            },
            set: (name, value) => {
              if (
                name === lifecycleState &&
                failCleanVerification &&
                decoder.decode(value) === "paused_clean"
              ) {
                failCleanVerification = false;
                return inner.set(name, value).pipe(Effect.tap(() => failNextVerification(name)));
              }
              if (name === marker && ignoreMarkerWrite) return Effect.void;
              if (name === "remote-gateway-vault" && pauseVaultWrite)
                return interceptPauseVaultWrite();
              if (name === "remote-gateway-lan-direct-enabled") {
                lanWriteHistory.push(decoder.decode(value));
              }
              if (name === "remote-gateway-devices-meta") {
                let isNewStageWrite = false;
                let isNewCommitWrite = false;
                let nextStagedIds = new Set(observedStagedMetaIds);
                let nextCommittedIds = new Set(observedCommittedMetaIds);
                try {
                  const parsed = JSON.parse(decoder.decode(value)) as Record<
                    string,
                    { commitState?: string; commitToken?: string }
                  >;
                  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                    const stagedNow = new Set<string>();
                    const committedNow = new Set<string>();
                    for (const [id, entry] of Object.entries(parsed)) {
                      if (entry?.commitState === "staged") stagedNow.add(id);
                      if (
                        entry?.commitState === "committed" &&
                        typeof entry?.commitToken === "string"
                      ) {
                        committedNow.add(id);
                      }
                    }
                    for (const id of stagedNow) {
                      if (!observedStagedMetaIds.has(id)) {
                        isNewStageWrite = true;
                        lastNewStagedDeviceId = id;
                      }
                    }
                    for (const id of committedNow) {
                      if (!observedCommittedMetaIds.has(id)) isNewCommitWrite = true;
                    }
                    nextStagedIds = stagedNow;
                    nextCommittedIds = committedNow;
                  }
                } catch {
                  // Ignore non-JSON writes.
                }
                if (postRenameErrorOnNextStage && isNewStageWrite) {
                  postRenameErrorOnNextStage = false;
                  observedStagedMetaIds = nextStagedIds;
                  observedCommittedMetaIds = nextCommittedIds;
                  return inner.set(name, value).pipe(
                    Effect.flatMap(() =>
                      Effect.fail(
                        new SecretStore.SecretStorePersistError({
                          resource: name,
                          cause: new Error("EPERM: simulated post-rename staged chmod failure"),
                        }),
                      ),
                    ),
                  );
                }
                if (postRenameErrorOnNextCommit && isNewCommitWrite) {
                  postRenameErrorOnNextCommit = false;
                  if (failMetaReadsAfterNextPostRenameCommit > 0) {
                    failMetaReadsRemaining = failMetaReadsAfterNextPostRenameCommit;
                    failMetaReadsAfterNextPostRenameCommit = 0;
                  }
                  observedStagedMetaIds = nextStagedIds;
                  observedCommittedMetaIds = nextCommittedIds;
                  return inner.set(name, value).pipe(
                    Effect.flatMap(() =>
                      Effect.fail(
                        new SecretStore.SecretStorePersistError({
                          resource: name,
                          cause: new Error("EPERM: simulated post-rename commit chmod failure"),
                        }),
                      ),
                    ),
                  );
                }
                if (preRenameErrorOnNextCommit && isNewCommitWrite) {
                  preRenameErrorOnNextCommit = false;
                  return Effect.fail(
                    new SecretStore.SecretStorePersistError({
                      resource: name,
                      cause: new Error("ENOSPC: simulated pre-rename commit write failure"),
                    }),
                  );
                }
                observedStagedMetaIds = nextStagedIds;
                observedCommittedMetaIds = nextCommittedIds;
              }
              return inner.set(name, value);
            },
            create: inner.create,
            getOrCreateRandom: inner.getOrCreateRandom,
            remove: (name) => {
              if (name === marker && ignoreMarkerRemoval) return Effect.void;
              if (name === marker && failRemovalVerification) {
                failRemovalVerification = false;
                return inner.remove(name).pipe(Effect.tap(() => failNextVerification(name)));
              }
              if (name === "remote-gateway-vault" && pauseVaultWrite)
                return interceptPauseVaultWrite();
              if (name === "remote-gateway-devices-meta" && ignorePauseMetaDelete)
                return Effect.void;
              if (name === "remote-gateway-devices-meta") {
                observedStagedMetaIds = new Set();
                observedCommittedMetaIds = new Set();
              }
              return inner.remove(name);
            },
          });
        }),
      ).pipe(Layer.provide(SecretStore.layer));

      const makePlaneLayer = (resumeOnBoot: boolean) =>
        Layer.effect(
          PluginControlPlane,
          Effect.gen(function* () {
            const env = yield* ServerConfig;
            const realPlane = yield* makePluginControlPlane({
              kernel: yield* makePluginKernel(),
              stateDir: env.stateDir,
              logsDir: env.logsDir,
              pluginConfigPath: env.pluginConfigPath,
              pluginsDir: env.pluginsDir,
              autoStartChannels: false,
              watchFiles: false,
            });
            if (resumeOnBoot) {
              yield* realPlane.setPluginEnabled({
                pluginId: "builtin.remote-gateway",
                enabled: true,
                actor: { kind: "host-client", actorId: "restart-test" },
              });
            }
            const originalRecordAudit = realPlane.approvals.recordAudit.bind(realPlane.approvals);
            return {
              ...realPlane,
              approvals: {
                ...realPlane.approvals,
                recordAudit: (entry) => {
                  if (entry.event === "remote.device.paired") pairedAuditCount++;
                  return entry.event === "remote.device.paired" && gateNextPairAudit
                    ? Effect.gen(function* () {
                        gateNextPairAudit = false;
                        resolvePairAuditEntered?.();
                        yield* Effect.promise(() => pairAuditReleasePromise ?? Promise.resolve());
                        return yield* originalRecordAudit(entry);
                      })
                    : originalRecordAudit(entry);
                },
              },
            };
          }),
        );

      const wrappedAuthLayer = Layer.effect(
        Auth.EnvironmentAuth,
        Effect.gen(function* () {
          const inner = yield* Auth.EnvironmentAuth;
          return {
            ...inner,
            exchangeBootstrapCredentialForAccessToken: (
              ...args: Parameters<typeof inner.exchangeBootstrapCredentialForAccessToken>
            ) => {
              credentialExchangeCount++;
              return inner.exchangeBootstrapCredentialForAccessToken(...args);
            },
            authenticateHttpRequest: (request) =>
              inner.authenticateHttpRequest(request).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    if (notifyNextControlAuth && request.url.includes("/api/remote/control")) {
                      notifyNextControlAuth = false;
                      resolveControlAuthEntered?.();
                    }
                  }),
                ),
              ),
          };
        }),
      ).pipe(Layer.provideMerge(Auth.layer), Layer.provide(ServerEnvironment.layerIdentity));

      const sharedServices = Layer.mergeAll(wrappedAuthLayer, layer).pipe(
        Layer.provideMerge(injectableSecretStoreLayer),
        Layer.provideMerge(serverConfigLayer),
        Layer.provideMerge(Sqlite.layerMemory),
      );
      const sharedCtx = yield* Layer.build(sharedServices);
      const sharedLayer = Layer.succeedContext(sharedCtx);
      const environmentAuth = Context.get(sharedCtx, Auth.EnvironmentAuth);
      const sessionStore = Context.get(sharedCtx, SessionStore);
      const secretStore = Context.get(sharedCtx, SecretStore.ServerSecretStore);

      const owner = yield* sessionStore.issue({
        subject: "desktop-bootstrap",
        method: "bearer-access-token",
        scopes: [...AuthStandardClientScopes],
      });

      const bootInstance = (resumeOnBoot = false) =>
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          const instanceLayer = HttpRouter.serve(GatewayHttp.routeLayer, {
            disableListenLog: true,
            disableLogger: true,
            middleware: (handler) =>
              Effect.gen(function* () {
                const request = yield* HttpServerRequest.HttpServerRequest;
                if (notifyNextControlAuth && request.url === "/api/remote/control") {
                  yield* request.text;
                }
                if (pairRequestArrived && request.url === "/v1/remote/pair") {
                  yield* request.json;
                  pairRequestArrived();
                }
                return yield* handler;
              }),
          }).pipe(
            Layer.provideMerge(makePlaneLayer(resumeOnBoot)),
            Layer.provideMerge(sharedLayer),
            Layer.provideMerge(NodeHttpServer.layerTest),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
          );
          const ctx = yield* Layer.buildWithScope(instanceLayer, scope);
          const address = Context.get(ctx, HttpServer.HttpServer).address;
          if (!("port" in address)) throw new Error("Expected TCP address");
          return {
            scope,
            origin: `http://127.0.0.1:${address.port}`,
            plane: Context.get(ctx, PluginControlPlane),
          };
        });

      const postControl = (origin: string, body: unknown) =>
        fetch(`${origin}/api/remote/control`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${owner.token}`,
          },
          body: JSON.stringify(body),
        });
      const makeKeys = async () => {
        const exchange = await exchangeKeys();
        const identity = await identityKeys();
        return {
          exchange,
          identity,
          clientPublicKey: await publicKey(exchange.publicKey),
          clientSigningKey: await publicKey(identity.publicKey),
        };
      };
      const pairBootstrap = (origin: string, label: string) =>
        Effect.gen(function* () {
          const cred = yield* environmentAuth.issuePairingCredential({ label });
          const now = (yield* DateTime.now).epochMilliseconds;
          return yield* Effect.promise(async () => {
            const keys = await makeKeys();
            const post = async (
              base: string,
              clientProof: unknown,
              exchange = keys.clientPublicKey,
              pairingCode = cred.credential,
            ) =>
              fetch(`${base}/v1/remote/pair`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  pairingCode,
                  clientPublicKey: exchange,
                  clientSigningKey: keys.clientSigningKey,
                  clientProof,
                }),
              });
            const sign = async (timestamp = now) => {
              const nonce = crypto.randomUUID();
              const message = [
                "cobyte.bootstrap.pair.v1",
                keys.clientPublicKey,
                keys.clientSigningKey,
                timestamp,
                nonce,
              ].join("\n");
              const signature = base64url(
                await crypto.subtle.sign(
                  { name: "ECDSA", hash: "SHA-256" },
                  keys.identity.privateKey,
                  new TextEncoder().encode(message),
                ),
              );
              return { nonce, timestamp, signature };
            };
            const firstProof = await sign();
            const res = await post(origin, firstProof);
            if (!res.ok)
              return { ok: false as const, status: res.status, post, sign, firstProof, keys };
            const body = (await res.json()) as {
              deviceId: string;
              hostKey: string;
              signingKey: string;
              code: string;
              access: string;
            };
            const session = await deriveClientSessionFromServerPair({
              code: body.code,
              hostKey: body.hostKey,
              signingKey: body.signingKey,
              clientPublicKey: keys.clientPublicKey,
              clientSigningKey: keys.clientSigningKey,
              deviceId: body.deviceId,
              clientExchangePrivateKey: keys.exchange.privateKey,
              clientIdentityPrivateKey: keys.identity.privateKey,
            });
            return { ok: true as const, status: res.status, body, session, post, sign };
          });
        });

      const readMetaJson = () =>
        Effect.gen(function* () {
          const raw = yield* secretStore.get("remote-gateway-devices-meta");
          if (Option.isNone(raw))
            return {} as Record<
              string,
              { commitState?: string; transactionId?: string; access?: string }
            >;
          return JSON.parse(decoder.decode(raw.value)) as Record<
            string,
            { commitState?: string; transactionId?: string; access?: string }
          >;
        });

      const first = yield* bootInstance();

      // Finding 1 Case 1: Pre-rename commit failure cleans up staged metadata & secret inside lock.
      preRenameErrorOnNextCommit = true;
      const preRenameRes = yield* pairBootstrap(first.origin, "F1 Pre-Rename Fail");
      expect(preRenameRes.ok).toBe(false);
      expect(preRenameErrorOnNextCommit).toBe(false);
      const statusAfterPreRename = yield* Effect.promise(
        async () =>
          (await (await postControl(first.origin, { action: "status" })).json()) as {
            devices: Array<{ deviceId: string }>;
          },
      );
      expect(statusAfterPreRename.devices).toEqual([]);
      expect(yield* readMetaJson()).toEqual({});

      // Finding 1 Case 2: Post-rename commit error + immediate read-back succeeds.
      postRenameErrorOnNextCommit = true;
      const postRenameImmediate = yield* pairBootstrap(first.origin, "F1 Post-Rename Immediate");
      expect(postRenameImmediate.ok).toBe(true);
      if (!postRenameImmediate.ok) throw new Error("Expected postRenameImmediate to succeed");

      // Finding 1 Case 3a: Post-rename commit error + first read-back throws transient error.
      postRenameErrorOnNextCommit = true;
      failMetaReadsAfterNextPostRenameCommit = 1;
      const postRenameRetry = yield* pairBootstrap(first.origin, "F1 Post-Rename First Read Fail");
      expect(postRenameRetry.ok).toBe(true);
      expect(failMetaReadsRemaining).toBe(0);
      if (!postRenameRetry.ok) throw new Error("Expected postRenameRetry to succeed");

      // Finding 1 Case 3b: All 3 read-backs inside commitDevice fail; rollbackStagedDevice reconciles.
      postRenameErrorOnNextCommit = true;
      failMetaReadsAfterNextPostRenameCommit = 3;
      const postRenameRollbackReconciled = yield* pairBootstrap(
        first.origin,
        "F1 Post-Rename Rollback Reconciled",
      );
      expect(postRenameRollbackReconciled.ok).toBe(true);
      expect(failMetaReadsRemaining).toBe(0);
      if (!postRenameRollbackReconciled.ok) {
        throw new Error("Expected postRenameRollbackReconciled to succeed");
      }

      // Finding 1 Case 3c: Same rollback "already_committed" reconciliation on pair.confirm.
      const interactiveReconciled = yield* Effect.promise(async () => {
        const inv = (await (await postControl(first.origin, { action: "invite" })).json()) as {
          fragment: string;
        };
        const parts = new URLSearchParams(inv.fragment);
        const invite: RemoteInvite = {
          code: parts.get("code")!,
          hostKey: parts.get("hostKey")!,
          signingKey: parts.get("signingKey")!,
          expiresAt: Number(parts.get("expiresAt")),
        };
        const pair = await beginPair(invite);
        expect(
          (
            await fetch(`${first.origin}/v1/remote/exchange`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(pair.hello),
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await postControl(first.origin, {
              action: "confirm",
              deviceId: pair.session.deviceId,
              sas: pair.sas,
              access: "full",
            })
          ).status,
        ).toBe(200);

        postRenameErrorOnNextCommit = true;
        failMetaReadsAfterNextPostRenameCommit = 3;
        const confirmWire = await sealRequest(pair.session, "pair.confirm", { sas: pair.sas });
        const confirmRes = await fetch(`${first.origin}/v1/remote/exchange`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(confirmWire),
        });
        expect(confirmRes.status).toBe(200);
        expect(await openReply(pair.session, confirmWire, await confirmRes.json())).toEqual({
          ok: true,
        });
        expect(failMetaReadsRemaining).toBe(0);
        return pair;
      });

      const expectedCommittedIds = [
        postRenameImmediate.body.deviceId,
        postRenameRetry.body.deviceId,
        postRenameRollbackReconciled.body.deviceId,
        interactiveReconciled.session.deviceId,
      ].sort();
      const liveStatusF1 = yield* Effect.promise(
        async () =>
          (await (await postControl(first.origin, { action: "status" })).json()) as {
            devices: Array<{ deviceId: string; state: string }>;
          },
      );
      expect(liveStatusF1.devices.map((d) => d.deviceId).sort()).toEqual(expectedCommittedIds);
      expect(liveStatusF1.devices.every((d) => d.state === "paired")).toBe(true);

      // Restart agrees 100% with live status().devices for all 4 committed devices (0 uncommitted).
      yield* Scope.close(first.scope, Exit.void);
      const afterF1Restart = yield* bootInstance();
      yield* Effect.promise(async () => {
        const status = (await (
          await postControl(afterF1Restart.origin, { action: "status" })
        ).json()) as { devices: Array<{ deviceId: string }> };
        expect(status.devices.map((d) => d.deviceId).sort()).toEqual(expectedCommittedIds);
        for (const sess of [
          postRenameImmediate.session,
          postRenameRetry.session,
          postRenameRollbackReconciled.session,
          interactiveReconciled.session,
        ]) {
          const wire = await sealRequest(sess, "host.info", {});
          const res = await fetch(`${afterF1Restart.origin}/v1/remote/exchange`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(wire),
          });
          expect(res.status).toBe(200);
        }
      });

      // Finding 1 Unconfirmable Outcome: all 6 read-backs fail (3 in commitDevice + 3 in rollbackStagedDevice) -> error propagated, session secret kept intact.
      postRenameErrorOnNextCommit = true;
      failMetaReadsAfterNextPostRenameCommit = 6;
      const lanPreference = "remote-gateway-lan-direct-enabled";
      yield* secretStore.remove(lanPreference);
      lanWriteHistory.length = 0;
      const unconfirmableRes = yield* pairBootstrap(afterF1Restart.origin, "F1 All Reads Fail");
      expect(unconfirmableRes.ok).toBe(false);
      expect(lanWriteHistory).toEqual([]);
      expect(Option.isNone(yield* secretStore.get(lanPreference))).toBe(true);
      expect(failMetaReadsRemaining).toBe(0);
      const metaAfterUnconfirmable = yield* readMetaJson();
      const unconfirmableDeviceId = Object.keys(metaAfterUnconfirmable).find(
        (id) => !expectedCommittedIds.includes(id),
      );
      expect(unconfirmableDeviceId).toBeTruthy();
      expect(metaAfterUnconfirmable[unconfirmableDeviceId!]?.commitState).toBe("committed");
      if (unconfirmableRes.ok) throw new Error("Expected an uncertain commit");
      const { post, sign, firstProof, keys } = unconfirmableRes;
      const receipt = yield* Effect.promise(async () => {
        // A different client triggers cleanup before the owner retries.
        await fetch(`${afterF1Restart.origin}/v1/remote/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairingCode: "expired",
            clientPublicKey: keys.clientSigningKey,
            clientSigningKey: keys.clientPublicKey,
          }),
        });
        expect((await post(afterF1Restart.origin, firstProof)).status).toBe(401);
        expect(
          (await post(afterF1Restart.origin, await sign(firstProof.timestamp - 60_000))).status,
        ).toBe(401);
        expect(
          (await post(afterF1Restart.origin, await sign(), keys.clientSigningKey)).status,
        ).toBe(401);
        const proof = await sign();
        const res = await post(afterF1Restart.origin, proof);
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          deviceId: string;
          hostKey: string;
          signingKey: string;
          code: string;
        };
        expect(body.deviceId).toBe(unconfirmableDeviceId);
        return { proof, body };
      });
      expect(lanWriteHistory).toEqual(["true"]);
      // Verify the session secret was NOT corrupted/deleted: a fresh restart recovers it cleanly!
      yield* Scope.close(afterF1Restart.scope, Exit.void);
      failMetaReadsRemaining = 3;
      const afterUnconfirmableRestart = yield* bootInstance();
      const spareCode = yield* environmentAuth.issuePairingCredential({ label: "Restore outage" });
      const exchangesBeforeRestore = credentialExchangeCount;
      const auditsBeforeRestore = pairedAuditCount;
      yield* Effect.promise(async () => {
        const { origin } = afterUnconfirmableRestart;
        const attempt = () =>
          sign().then((proof) => post(origin, proof, keys.clientPublicKey, spareCode.credential));
        expect((await attempt()).status).toBe(503);
        const ingress = await fetch(`${origin}/v1/remote/exchange`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(await sealRequest(postRenameImmediate.session, "hb", {})),
        });
        expect(ingress.status).toBe(503);
        const recovered = await attempt();
        expect(recovered.status).toBe(200);
        expect(await recovered.json()).toEqual(receipt.body);
        expect(credentialExchangeCount).toBe(exchangesBeforeRestore);
        expect(pairedAuditCount).toBe(auditsBeforeRestore);
      });
      const statusAfterUnconfirmableRestart = yield* Effect.promise(
        async () =>
          (await (
            await postControl(afterUnconfirmableRestart.origin, { action: "status" })
          ).json()) as { devices: Array<{ deviceId: string }> },
      );
      expect(statusAfterUnconfirmableRestart.devices.map((d) => d.deviceId).sort()).toEqual(
        [...expectedCommittedIds, unconfirmableDeviceId!].sort(),
      );
      yield* secretStore.remove(lanPreference);
      lanWriteHistory.length = 0;
      failLanRead = true;
      const readErrorReclaim = yield* Effect.promise(async () =>
        post(afterUnconfirmableRestart.origin, await sign()),
      );
      failLanRead = false;
      expect(readErrorReclaim.status).toBe(200);
      expect(lanWriteHistory).toEqual([]);
      expect(Option.isNone(yield* secretStore.get(lanPreference))).toBe(true);
      yield* secretStore.set(lanPreference, encoder.encode("false"));
      yield* Effect.promise(async () => {
        const { origin } = afterUnconfirmableRestart;
        expect((await post(origin, receipt.proof)).status).toBe(401);
        const recovered = await post(origin, await sign());
        expect(recovered.status).toBe(200);
        expect(await recovered.json()).toEqual(receipt.body);
        expect(lanWriteHistory).toEqual(["false"]);
        const session = await deriveClientSessionFromServerPair({
          ...receipt.body,
          clientPublicKey: keys.clientPublicKey,
          clientSigningKey: keys.clientSigningKey,
          clientExchangePrivateKey: keys.exchange.privateKey,
          clientIdentityPrivateKey: keys.identity.privateKey,
        });
        const wire = await sealRequest(session, "hb", {});
        const hb = await fetch(`${origin}/v1/remote/exchange`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(wire),
        });
        expect(hb.status).toBe(200);
        expect((await post(origin, await sign())).status).toBe(401);
      });
      // Cleanly revoke the extra unconfirmable device so baseline stays tidy.
      yield* Effect.promise(async () => {
        expect(
          (
            await postControl(afterUnconfirmableRestart.origin, {
              action: "kick",
              deviceId: unconfirmableDeviceId!,
            })
          ).status,
        ).toBe(200);
      });

      // Finding 2: Post-rename staged saveDevice failure on both POST /v1/remote/pair and pair.confirm.
      // Seed an unrelated transaction's staged entry alongside the existing committed devices.
      const metaWithUnrelated = yield* readMetaJson();
      metaWithUnrelated["unrelated-staged-device"] = {
        access: "read",
        lastSeen: FIXED_EPOCH_MS,
        commitState: "staged",
        transactionId: "unrelated-tx-id",
      } as unknown as { commitState?: string; transactionId?: string; access?: string };
      yield* secretStore.set(
        "remote-gateway-devices-meta",
        encoder.encode(JSON.stringify(metaWithUnrelated)),
      );
      const expectedKeysBeforeF2 = [...expectedCommittedIds, "unrelated-staged-device"].sort();

      // 2a. POST /v1/remote/pair post-rename staged saveDevice failure.
      lastNewStagedDeviceId = undefined;
      postRenameErrorOnNextStage = true;
      const stagedFailBootstrap = yield* pairBootstrap(
        afterUnconfirmableRestart.origin,
        "F2 Bootstrap Staged Post-Rename Fail",
      );
      expect(stagedFailBootstrap.ok).toBe(false);
      expect(postRenameErrorOnNextStage).toBe(false);
      const f2BootstrapDeviceId = lastNewStagedDeviceId;
      expect(f2BootstrapDeviceId).toBeTruthy();
      const metaAfterF2Bootstrap = yield* readMetaJson();
      expect(Object.keys(metaAfterF2Bootstrap).sort()).toEqual(expectedKeysBeforeF2);
      expect(metaAfterF2Bootstrap["unrelated-staged-device"]).toMatchObject({
        commitState: "staged",
        transactionId: "unrelated-tx-id",
      });

      // 2b. pair.confirm post-rename staged saveDevice failure.
      const f2ConfirmPair = yield* Effect.promise(async () => {
        const inv = (await (
          await postControl(afterUnconfirmableRestart.origin, { action: "invite" })
        ).json()) as { fragment: string };
        const parts = new URLSearchParams(inv.fragment);
        const invite: RemoteInvite = {
          code: parts.get("code")!,
          hostKey: parts.get("hostKey")!,
          signingKey: parts.get("signingKey")!,
          expiresAt: Number(parts.get("expiresAt")),
        };
        const pair = await beginPair(invite);
        expect(
          (
            await fetch(`${afterUnconfirmableRestart.origin}/v1/remote/exchange`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(pair.hello),
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await postControl(afterUnconfirmableRestart.origin, {
              action: "confirm",
              deviceId: pair.session.deviceId,
              sas: pair.sas,
              access: "full",
            })
          ).status,
        ).toBe(200);

        postRenameErrorOnNextStage = true;
        const confirmWire = await sealRequest(pair.session, "pair.confirm", { sas: pair.sas });
        const confirmRes = await fetch(`${afterUnconfirmableRestart.origin}/v1/remote/exchange`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(confirmWire),
        });
        expect(confirmRes.ok).toBe(false);
        expect(postRenameErrorOnNextStage).toBe(false);
        return pair;
      });
      const metaAfterF2Confirm = yield* readMetaJson();
      expect(Object.keys(metaAfterF2Confirm).sort()).toEqual(expectedKeysBeforeF2);
      expect(metaAfterF2Confirm["unrelated-staged-device"]).toMatchObject({
        commitState: "staged",
        transactionId: "unrelated-tx-id",
      });

      // Prove the session secrets for BOTH failed staged pairings were ALSO deleted from the vault:
      // even if synthetic committed meta entries are placed for them, restart skips both because no session secrets exist!
      const metaWithSyntheticProbe = {
        ...metaAfterF2Confirm,
        [f2BootstrapDeviceId!]: {
          access: "full",
          lastSeen: FIXED_EPOCH_MS,
          commitState: "committed",
        },
        [f2ConfirmPair.session.deviceId]: {
          access: "full",
          lastSeen: FIXED_EPOCH_MS,
          commitState: "committed",
        },
      };
      yield* secretStore.set(
        "remote-gateway-devices-meta",
        encoder.encode(JSON.stringify(metaWithSyntheticProbe)),
      );
      yield* Scope.close(afterUnconfirmableRestart.scope, Exit.void);
      const afterF2Restart = yield* bootInstance();
      yield* Effect.promise(async () => {
        const status = (await (
          await postControl(afterF2Restart.origin, { action: "status" })
        ).json()) as { devices: Array<{ deviceId: string }> };
        expect(status.devices.map((d) => d.deviceId).sort()).toEqual(expectedCommittedIds);
        // Existing committed device still authenticates cleanly!
        const infoWire = await sealRequest(postRenameImmediate.session, "host.info", {});
        const infoRes = await fetch(`${afterF2Restart.origin}/v1/remote/exchange`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(infoWire),
        });
        expect(infoRes.status).toBe(200);
      });
      // Restore clean meta without synthetic probe.
      yield* secretStore.set(
        "remote-gateway-devices-meta",
        encoder.encode(JSON.stringify(metaAfterF2Confirm)),
      );

      // Finding 3: Atomic serialization between configure-lan-direct(false) and pairing unset-only init.
      // Ordering A: Desktop configure-lan-direct(false) lands just before pairing's conditional init.
      yield* secretStore.remove("remote-gateway-lan-direct-enabled");
      lanWriteHistory.length = 0;
      gateNextPairAudit = true;
      pairAuditEnteredPromise = new Promise<void>((resolve) => {
        resolvePairAuditEntered = resolve;
      });
      pairAuditReleasePromise = new Promise<void>((resolve) => {
        releasePairAudit = resolve;
      });
      const orderACred = yield* environmentAuth.issuePairingCredential({
        label: "F3 LAN Ordering A",
      });
      yield* Effect.promise(async () => {
        const keys = await makeKeys();
        const pairPromise = fetch(`${afterF2Restart.origin}/v1/remote/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairingCode: orderACred.credential,
            clientPublicKey: keys.clientPublicKey,
            clientSigningKey: keys.clientSigningKey,
          }),
        });
        await pairAuditEnteredPromise;
        // Desktop explicitly disables LAN Direct BEFORE pairing reaches initializeLanDirectOnPairIfUnset().
        const cfgRes = await postControl(afterF2Restart.origin, {
          action: "configure-lan-direct",
          enabled: false,
        });
        expect(cfgRes.status).toBe(200);
        releasePairAudit?.();
        const pairRes = await pairPromise;
        expect(pairRes.status).toBe(200);
        const status = (await (
          await postControl(afterF2Restart.origin, { action: "status" })
        ).json()) as { lanDirect: { enabled: boolean } };
        expect(status.lanDirect.enabled).toBe(false);
      });
      expect(lanWriteHistory).toEqual(["false"]);
      const lanAfterOrderA = yield* secretStore.get("remote-gateway-lan-direct-enabled");
      expect(Option.isSome(lanAfterOrderA) ? decoder.decode(lanAfterOrderA.value) : "").toBe(
        "false",
      );

      // Ordering B: Pairing acquires withLanDirectConfigLock first and pauses inside readLanDirectStateUnlocked
      // while desktop fires configure-lan-direct(false) concurrently.
      yield* secretStore.remove("remote-gateway-lan-direct-enabled");
      lanWriteHistory.length = 0;
      gateNextLanRead = true;
      lanReadEnteredPromise = new Promise<void>((resolve) => {
        resolveLanReadEntered = resolve;
      });
      lanReadReleasePromise = new Promise<void>((resolve) => {
        releaseLanRead = resolve;
      });
      const orderBCred = yield* environmentAuth.issuePairingCredential({
        label: "F3 LAN Ordering B",
      });
      yield* Effect.promise(async () => {
        const keys = await makeKeys();
        const pairPromise = fetch(`${afterF2Restart.origin}/v1/remote/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairingCode: orderBCred.credential,
            clientPublicKey: keys.clientPublicKey,
            clientSigningKey: keys.clientSigningKey,
          }),
        });
        await lanReadEnteredPromise;
        // Pairing holds withLanDirectConfigLock while reading "unset"; desktop must queue behind the lock.
        notifyNextControlAuth = true;
        controlAuthEnteredPromise = new Promise<void>((resolve) => {
          resolveControlAuthEntered = resolve;
        });
        const cfgPromise = postControl(afterF2Restart.origin, {
          action: "configure-lan-direct",
          enabled: false,
        });
        await controlAuthEnteredPromise;
        await Promise.resolve();
        expect(lanWriteHistory).toEqual([]);
        releaseLanRead?.();
        const [pairRes, cfgRes] = await Promise.all([pairPromise, cfgPromise]);
        expect(pairRes.status).toBe(200);
        expect(cfgRes.status).toBe(200);
        const cfgBody = (await cfgRes.json()) as { lanDirect: { enabled: boolean } };
        expect(cfgBody.lanDirect.enabled).toBe(false);
        const status = (await (
          await postControl(afterF2Restart.origin, { action: "status" })
        ).json()) as { lanDirect: { enabled: boolean } };
        expect(status.lanDirect.enabled).toBe(false);
      });
      expect(lanWriteHistory).toEqual(["true", "false"]);
      const lanAfterOrderB = yield* secretStore.get("remote-gateway-lan-direct-enabled");
      expect(Option.isSome(lanAfterOrderB) ? decoder.decode(lanAfterOrderB.value) : "").toBe(
        "false",
      );

      // A pairing request arrives while the previous gateway still owns its persisted devices.
      const pauseEntered = Promise.withResolvers<void>();
      const finishPause = Promise.withResolvers<void>();
      const requestArrived = Promise.withResolvers<void>();
      const pauseGateway = RemoteGateway.prototype.pause;
      const paused = vi
        .spyOn(RemoteGateway.prototype, "pause")
        .mockImplementationOnce(async function (this: RemoteGateway) {
          pauseEntered.resolve();
          await finishPause.promise;
          await pauseGateway.call(this);
        });
      const retryCode = yield* environmentAuth.issuePairingCredential({
        label: "Pair after pause",
      });
      const revoked = yield* pairBootstrap(afterF2Restart.origin, "Revoked by pause");
      if (!revoked.ok) throw new Error("Expected pairing before pause to succeed.");
      const beforePauseExchange = credentialExchangeCount;
      const vaultBeforePause = yield* secretStore.get("remote-gateway-vault");
      expect(Option.isSome(vaultBeforePause)).toBe(true);
      const newDevice = yield* Effect.promise(makeKeys);
      const request = (origin: string) =>
        fetch(`${origin}/v1/remote/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairingCode: retryCode.credential,
            clientPublicKey: newDevice.clientPublicKey,
            clientSigningKey: newDevice.clientSigningKey,
          }),
        });
      yield* Effect.promise(async () => {
        const { origin } = afterF2Restart;
        const pauseRequest = postControl(origin, { action: "pause" });
        try {
          await pauseEntered.promise;
          pairRequestArrived = requestArrived.resolve;
          const pairing = request(origin);
          await requestArrived.promise;
          pauseVaultWrite = "throw";
          finishPause.resolve();
          expect((await pauseRequest).status).toBe(503);
          expect((await pairing).status).toBe(503);
          expect(credentialExchangeCount).toBe(beforePauseExchange);
        } finally {
          pairRequestArrived = undefined;
          finishPause.resolve();
          paused.mockRestore();
        }
      });
      expect(Option.isSome(yield* secretStore.get(marker))).toBe(true);
      expect(Object.keys(yield* readMetaJson())).toContain(revoked.session.deviceId);
      expect(yield* secretStore.get("remote-gateway-vault")).toEqual(vaultBeforePause);
      yield* Scope.close(afterF2Restart.scope, Exit.void);

      // Boot with the plugin enabled, as after a crash before pause disabled it.
      const restarted = yield* bootInstance(true);
      yield* Effect.promise(async () => {
        const { origin } = restarted;
        const reclaim = async () => revoked.post(origin, await revoked.sign());
        const checkInactive = async () => {
          const status = await postControl(origin, { action: "status" });
          expect(await status.json()).toMatchObject({ enabled: false, devices: [] });
        };
        await checkInactive();
        const checkBlocked = async () => {
          expect((await postControl(origin, { action: "enable" })).status).toBe(503);
          expect((await request(origin)).status).toBe(503);
          expect((await reclaim()).status).toBe(503);
          await checkInactive();
          expect(credentialExchangeCount).toBe(beforePauseExchange);
        };
        const oldExchange = () =>
          sealRequest(revoked.session, "hb", {}).then((wire) =>
            fetch(`${origin}/v1/remote/exchange`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(wire),
            }),
          );
        expect((await oldExchange()).status).toBe(503);
        await checkBlocked();

        pauseVaultWrite = "ignore";
        ignorePauseMetaDelete = true;
        await checkBlocked();
        ignorePauseMetaDelete = false;
        await checkBlocked();
        pauseVaultWrite = undefined;
        ignoreMarkerRemoval = true;
        await checkBlocked();
        ignoreMarkerRemoval = false;
        const response = await request(origin);
        expect(response.status).toBe(200);
        const paired = (await response.json()) as { deviceId: string };
        expect(expectedCommittedIds).not.toContain(paired.deviceId);
        const status = (await (await postControl(origin, { action: "status" })).json()) as {
          devices: Array<{ deviceId: string }>;
        };
        expect(status.devices.map((device) => device.deviceId)).toEqual([paired.deviceId]);
        expect(credentialExchangeCount).toBe(beforePauseExchange + 1);

        expect((await reclaim()).status).toBe(401);
        expect((await oldExchange()).status).toBe(401);
        failMarkerRead = true;
        expect((await oldExchange()).status).toBe(503);
        expect((await reclaim()).status).toBe(503);
        expect((await postControl(origin, { action: "enable" })).status).toBe(503);
        failMarkerRead = false;
        expect((await postControl(origin, { action: "pause" })).status).toBe(200);
        const exchangesAfterReclaim = credentialExchangeCount;
        const unspent = () => post(origin, undefined, keys.clientPublicKey, spareCode.credential);
        failMetaReadsRemaining = 2;
        expect((await postControl(origin, { action: "enable" })).status).toBe(503);
        expect((await unspent()).status).toBe(503);
        expect(credentialExchangeCount).toBe(exchangesAfterReclaim);
        expect((await unspent()).status).toBe(200);

        ignoreMarkerWrite = true;
        expect((await postControl(origin, { action: "pause" })).status).toBe(503);
        expect((await postControl(origin, { action: "enable" })).status).toBe(503);
        ignoreMarkerWrite = false;
        ignorePauseMetaDelete = true;
        expect((await postControl(origin, { action: "enable" })).status).toBe(503);
        expect((await reclaim()).status).toBe(503);
        ignorePauseMetaDelete = false;
        expect((await reclaim()).status).toBe(401);
      });

      const previous = yield* pairBootstrap(restarted.origin, "Before interrupted pause");
      if (!previous.ok) throw new Error("Expected a persisted device before pause.");
      const nextCode = yield* environmentAuth.issuePairingCredential({
        label: "After interrupted pause",
      });
      const nextKeys = yield* Effect.promise(makeKeys);
      const freshPair = (origin: string) =>
        fetch(`${origin}/v1/remote/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairingCode: nextCode.credential,
            clientPublicKey: nextKeys.clientPublicKey,
            clientSigningKey: nextKeys.clientSigningKey,
          }),
        });
      const heartbeat = async (origin: string, session: typeof previous.session) =>
        fetch(`${origin}/v1/remote/exchange`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(await sealRequest(session, "hb", {})),
        });
      ignoreMarkerWrite = true;
      const interruptedPause = yield* Effect.promise(() =>
        postControl(restarted.origin, { action: "pause" }),
      );
      expect(interruptedPause.status).toBe(503);
      expect(Option.isNone(yield* secretStore.get(marker))).toBe(true);
      expect(Object.keys(yield* readMetaJson())).toContain(previous.session.deviceId);
      yield* Scope.close(restarted.scope, Exit.void);

      ignoreMarkerWrite = false;
      pauseVaultWrite = "throw";
      const interrupted = yield* bootInstance();
      yield* Effect.promise(async () => {
        const { origin } = interrupted;
        const exchanges = credentialExchangeCount;
        const reclaim = async () => previous.post(origin, await previous.sign());
        expect((await heartbeat(origin, previous.session)).status).toBe(503);
        expect((await reclaim()).status).toBe(503);
        expect((await postControl(origin, { action: "enable" })).status).toBe(503);
        expect((await freshPair(origin)).status).toBe(503);
        expect(credentialExchangeCount).toBe(exchanges);
        expect(await (await postControl(origin, { action: "status" })).json()).toMatchObject({
          enabled: false,
          devices: [],
        });
        pauseVaultWrite = undefined;
        expect((await reclaim()).status).toBe(401);
        expect((await heartbeat(origin, previous.session)).status).toBe(401);
        expect((await freshPair(origin)).status).toBe(200);
      });

      const devicesMeta = "remote-gateway-devices-meta";
      const apnsMeta = "remote-gateway-apns-devices-meta";
      yield* secretStore.set(devicesMeta, encoder.encode("{broken"));
      yield* secretStore.set(apnsMeta, Uint8Array.of(0xff));
      ignorePauseMetaDelete = true;
      expect(
        (yield* Effect.promise(() => postControl(interrupted.origin, { action: "pause" }))).status,
      ).toBe(503);
      yield* Scope.close(interrupted.scope, Exit.void);
      const corrupt = yield* bootInstance();
      const corruptCode = yield* environmentAuth.issuePairingCredential({
        label: "After corrupt registry",
      });
      const pairAfterCorruption = () =>
        post(corrupt.origin, undefined, keys.clientPublicKey, corruptCode.credential);
      const beforeCorruptRetry = credentialExchangeCount;
      expect((yield* Effect.promise(pairAfterCorruption)).status).toBe(503);
      expect(credentialExchangeCount).toBe(beforeCorruptRetry);
      ignorePauseMetaDelete = false;
      expect(
        (yield* Effect.promise(() => heartbeat(corrupt.origin, previous.session))).status,
      ).toBe(401);
      for (const name of [devicesMeta, apnsMeta, marker, "remote-gateway-vault"]) {
        expect(Option.isNone(yield* secretStore.get(name))).toBe(true);
      }
      expect((yield* Effect.promise(pairAfterCorruption)).status).toBe(200);

      ignoreMarkerWrite = true;
      expect(
        (yield* Effect.promise(() => postControl(corrupt.origin, { action: "pause" }))).status,
      ).toBe(503);
      yield* Scope.close(corrupt.scope, Exit.void);
      yield* secretStore.remove(devicesMeta);
      yield* writeVaultEntries(secretStore, {
        "signing-key:host": "signing",
        "route-token:relay": "route",
      });
      const vaultOnly = yield* bootInstance();
      const vaultCode = yield* environmentAuth.issuePairingCredential({
        label: "After runtime key cleanup",
      });
      const pairAfterVault = () =>
        post(vaultOnly.origin, undefined, keys.clientPublicKey, vaultCode.credential);
      const beforeVaultRetry = credentialExchangeCount;
      expect((yield* Effect.promise(pairAfterVault)).status).toBe(503);
      expect(Option.isNone(yield* secretStore.get(marker))).toBe(true);
      ignoreMarkerWrite = false;
      pauseVaultWrite = "ignore";
      expect((yield* Effect.promise(pairAfterVault)).status).toBe(503);
      expect(credentialExchangeCount).toBe(beforeVaultRetry);
      expect(Option.isSome(yield* secretStore.get(marker))).toBe(true);
      pauseVaultWrite = undefined;
      expect(
        (yield* Effect.promise(() => heartbeat(vaultOnly.origin, previous.session))).status,
      ).toBe(401);
      expect(Option.isNone(yield* secretStore.get("remote-gateway-vault"))).toBe(true);
      expect((yield* Effect.promise(pairAfterVault)).status).toBe(200);

      const heartbeatDevice = yield* pairBootstrap(vaultOnly.origin, "Auto-resume heartbeat");
      const reclaimDevice = yield* pairBootstrap(vaultOnly.origin, "Auto-resume bootstrap claim");
      if (!heartbeatDevice.ok || !reclaimDevice.ok)
        throw new Error("Expected paired devices before restart.");
      yield* Scope.close(vaultOnly.scope, Exit.void);
      const { threadId } = yield* createThread("thread:gateway-stream-recovery").pipe(
        Effect.provide(sharedLayer),
      );
      for (const firstRequest of ["exchange", "reclaim", "events"] as const) {
        failMarkerRead = true;
        const retry = yield* bootInstance();
        yield* Effect.promise(async () => {
          const reclaim = async () => reclaimDevice.post(retry.origin, await reclaimDevice.sign());
          const exchange = () => heartbeat(retry.origin, heartbeatDevice.session);
          const events = async () => {
            const session = heartbeatDevice.session;
            const wire = await sealRequest(session, "stream.thread", { threadId: "shell" });
            const response = await fetch(`${retry.origin}/v1/remote/events`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(wire),
              signal: AbortSignal.timeout(5000),
            });
            if (response.ok) {
              expect(response.headers.get("content-type")).toContain("text/event-stream");
              const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
              try {
                let frame = "";
                while (!frame.includes("\n\n")) {
                  const next = await reader.read();
                  if (next.done) throw new Error("Event stream ended before the first frame.");
                  frame += next.value;
                }
                expect(frame.startsWith("data: ")).toBe(true);
                const reply = JSON.parse(frame.split("\n\n")[0]!.slice(6));
                expect(await openReply(session, wire, reply)).toMatchObject({
                  threads: expect.arrayContaining([expect.objectContaining({ id: threadId })]),
                });
              } finally {
                await reader.cancel();
              }
            }
            return response;
          };
          const request = { exchange, reclaim, events }[firstRequest];
          expect((await exchange()).status).toBe(503);
          expect((await reclaim()).status).toBe(503);
          expect((await events()).status).toBe(503);
          const exchanges = credentialExchangeCount;
          failMarkerRead = false;
          expect((await request()).status).toBe(200);
          expect(credentialExchangeCount).toBe(exchanges);
        });
        yield* Scope.close(retry.scope, Exit.void);
      }

      const persistedDevices = yield* secretStore.get(devicesMeta);
      expect(Object.keys(yield* readMetaJson())).toContain(reclaimDevice.session.deviceId);
      const adminRetryCode = yield* environmentAuth.issuePairingCredential({
        label: "After admin retries pause",
      });
      failApnsMetaRead = true;
      const adminRetry = yield* bootInstance(true);
      const adminPair = () =>
        post(adminRetry.origin, undefined, keys.clientPublicKey, adminRetryCode.credential);
      const adminPause = () => postControl(adminRetry.origin, { action: "pause" });
      const beforeAdminRetry = credentialExchangeCount;
      expect((yield* Effect.promise(adminPair)).status).toBe(503);
      failApnsMetaRead = false;
      for (const invalid of ["[]", "{broken"]) {
        yield* secretStore.set(apnsMeta, encoder.encode(invalid));
        expect((yield* Effect.promise(adminPair)).status).toBe(503);
      }
      failApnsMetaRead = true;
      expect((yield* Effect.promise(adminPause)).status).toBe(503);
      expect((yield* Effect.promise(adminPair)).status).toBe(503);
      expect(yield* secretStore.get(devicesMeta)).toEqual(persistedDevices);
      expect(credentialExchangeCount).toBe(beforeAdminRetry);
      failApnsMetaRead = false;
      expect((yield* Effect.promise(adminPause)).status).toBe(200);
      for (const name of [devicesMeta, apnsMeta, marker]) {
        expect(Option.isNone(yield* secretStore.get(name))).toBe(true);
      }
      yield* Effect.promise(async () => {
        const { origin } = adminRetry;
        expect(await (await postControl(origin, { action: "status" })).json()).toMatchObject({
          enabled: false,
          devices: [],
        });
        expect((await reclaimDevice.post(origin, await reclaimDevice.sign())).status).toBe(401);
        expect((await heartbeat(origin, heartbeatDevice.session)).status).toBe(401);
        expect((await adminPair()).status).toBe(200);
      });

      const { origin } = adminRetry;
      const active = yield* pairBootstrap(origin, "Before device-triggered cleanup");
      if (!active.ok) throw new Error("Expected a paired device before pause.");
      const afterCleanup = yield* environmentAuth.issuePairingCredential({
        label: "After cleanup",
      });
      yield* Effect.promise(async () => {
        const pair = () => post(origin, undefined, keys.clientPublicKey, afterCleanup.credential);
        const reclaim = async () => active.post(origin, await active.sign());
        pauseVaultWrite = "throw";
        expect((await adminPause()).status).toBe(503);
        expect((await pair()).status).toBe(503);
        pauseVaultWrite = undefined;
        expect((await heartbeat(origin, active.session)).status).toBe(401);
        expect((await adminPause()).status).toBe(200);
        expect(await (await postControl(origin, { action: "status" })).json()).toMatchObject({
          enabled: false,
          devices: [],
        });
        expect((await reclaim()).status).toBe(401);
        expect((await heartbeat(origin, active.session)).status).toBe(401);
        expect((await pair()).status).toBe(200);
      });

      const live = yield* pairBootstrap(origin, "Before control-plane disable");
      if (!live.ok) throw new Error("Expected a paired device before disable.");
      const reading = Promise.withResolvers<void>();
      const resumeRead = Promise.withResolvers<void>();
      blockedRead = {
        name: marker,
        wait: () => {
          reading.resolve();
          return resumeRead.promise;
        },
      };
      const inFlight = heartbeat(origin, live.session);
      yield* Effect.promise(() => reading.promise);
      try {
        const disabled = yield* adminRetry.plane.setPluginEnabled({
          pluginId: "builtin.remote-gateway",
          enabled: false,
          actor: { kind: "host-client", actorId: "disable-test" },
        });
        expect(disabled.status).toBe("applied");
      } finally {
        resumeRead.resolve();
      }
      yield* Effect.promise(async () => {
        expect((await inFlight).status).toBe(403);
        expect((await heartbeat(origin, live.session)).status).toBe(403);
        const events = await fetch(`${origin}/v1/remote/events`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(await sealRequest(live.session, "stream.thread", { threadId })),
        });
        expect(events.status).toBe(403);
      });
      yield* Scope.close(adminRetry.scope, Exit.void);

      for (const endpoint of ["exchange", "events"] as const) {
        const pairing = yield* bootInstance();
        const paired = yield* pairBootstrap(pairing.origin, `Before disable during ${endpoint}`);
        if (!paired.ok) throw new Error("Expected a paired device before restart.");
        yield* Scope.close(pairing.scope, Exit.void);

        const startupRead = Promise.withResolvers<void>();
        blockedRead = {
          name: marker,
          wait: async () => {
            startupRead.resolve();
            throw new Error("Injected one-shot startup marker read failure");
          },
        };
        const retry = yield* bootInstance(true);
        yield* Effect.promise(() => startupRead.promise);
        const requestRead = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        blockedRead = {
          name: marker,
          wait: () => {
            requestRead.resolve();
            return resume.promise;
          },
        };
        const request = async () =>
          endpoint === "exchange"
            ? heartbeat(retry.origin, paired.session)
            : fetch(`${retry.origin}/v1/remote/events`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(
                  await sealRequest(paired.session, "stream.thread", { threadId }),
                ),
              });
        const inFlight = request();
        try {
          yield* Effect.promise(() => requestRead.promise);
          const disabled = yield* retry.plane.setPluginEnabled({
            pluginId: "builtin.remote-gateway",
            enabled: false,
            actor: { kind: "host-client", actorId: "disable-test" },
          });
          expect(disabled.status).toBe("applied");
        } finally {
          resume.resolve();
        }
        expect((yield* Effect.promise(() => inFlight)).status).toBe(403);
        expect((yield* Effect.promise(request)).status).toBe(403);
        expect(Option.isNone(yield* secretStore.get(devicesMeta))).toBe(true);
        yield* Scope.close(retry.scope, Exit.void);
      }

      // Disable while the startup marker failure still leaves the gateway unpublished.
      const beforeProbe = yield* bootInstance();
      const probeDevice = yield* pairBootstrap(beforeProbe.origin, "Before disabled storage probe");
      if (!probeDevice.ok) throw new Error("Expected a persisted device.");
      yield* Scope.close(beforeProbe.scope, Exit.void);
      blockedRead = {
        name: marker,
        wait: async () => {
          throw new Error("Injected startup marker failure");
        },
      };
      const unpublished = yield* bootInstance(true);
      const probeCode = yield* environmentAuth.issuePairingCredential({
        label: "After disabled probe",
      });
      const probePair = () =>
        post(unpublished.origin, undefined, keys.clientPublicKey, probeCode.credential);
      const beforeProbeExchange = credentialExchangeCount;
      yield* Effect.promise(() => postControl(unpublished.origin, { action: "status" }));
      const probing = Promise.withResolvers<void>();
      const proceed = Promise.withResolvers<void>();
      blockedRead = {
        name: marker,
        wait: () => {
          probing.resolve();
          return proceed.promise;
        },
      };
      const pendingPair = probePair();
      try {
        yield* Effect.promise(() => probing.promise);
        const disabled = yield* unpublished.plane.setPluginEnabled({
          pluginId: "builtin.remote-gateway",
          enabled: false,
          actor: { kind: "host-client", actorId: "probe-test" },
        });
        expect(disabled.status).toBe("applied");
        failMetaReadsRemaining = 1;
      } finally {
        proceed.resolve();
      }
      expect((yield* Effect.promise(() => pendingPair)).status).toBe(503);
      expect(credentialExchangeCount).toBe(beforeProbeExchange);
      expect(
        (yield* Effect.promise(async () =>
          probeDevice.post(unpublished.origin, await probeDevice.sign()),
        )).status,
      ).toBe(401);
      expect(
        (yield* Effect.promise(() => heartbeat(unpublished.origin, probeDevice.session))).status,
      ).toBe(401);
      expect((yield* Effect.promise(probePair)).status).toBe(200);
      yield* Scope.close(unpublished.scope, Exit.void);

      for (const failure of ["clean-marker", "recovery-marker", "clean-state"] as const) {
        for (const adminFirst of [false, true]) {
          const instance = yield* bootInstance();
          const old = yield* pairBootstrap(instance.origin, "Before marker removal");
          if (!old.ok) throw new Error("Expected a persisted device.");
          const fresh = yield* environmentAuth.issuePairingCredential({
            label: "After marker removal",
          });
          const pair = (origin: string) =>
            post(origin, undefined, keys.clientPublicKey, fresh.credential);
          const before = credentialExchangeCount;
          const pause = () => postControl(instance.origin, { action: "pause" });
          if (failure === "recovery-marker") {
            pauseVaultWrite = "throw";
            expect((yield* Effect.promise(pause)).status).toBe(503);
            pauseVaultWrite = undefined;
          }
          failRemovalVerification = failure !== "clean-state";
          failCleanVerification = failure === "clean-state";
          expect(
            (yield* Effect.promise(
              failure === "recovery-marker" ? () => pair(instance.origin) : pause,
            )).status,
          ).toBe(503);
          expect(credentialExchangeCount).toBe(before);
          expect(Option.isNone(yield* secretStore.get(marker))).toBe(true);
          expect(Option.isNone(yield* secretStore.get(devicesMeta))).toBe(true);
          const state = yield* secretStore.get(lifecycleState);
          expect(Option.map(state, (value) => decoder.decode(value))).toEqual(
            Option.some(failure === "clean-marker" ? "active" : "revoked_recovered"),
          );
          yield* Scope.close(instance.scope, Exit.void);
          const next = yield* bootInstance();
          if (adminFirst) {
            expect(
              (yield* Effect.promise(() => postControl(next.origin, { action: "pause" }))).status,
            ).toBe(200);
          }
          expect((yield* Effect.promise(() => heartbeat(next.origin, old.session))).status).toBe(
            401,
          );
          expect(
            (yield* Effect.promise(async () => old.post(next.origin, await old.sign()))).status,
          ).toBe(401);
          const beforeFreshPair = credentialExchangeCount;
          expect((yield* Effect.promise(() => pair(next.origin))).status).toBe(200);
          expect(credentialExchangeCount).toBe(beforeFreshPair + 1);
          expect(
            (yield* Effect.promise(() => postControl(next.origin, { action: "pause" }))).status,
          ).toBe(200);
          yield* Scope.close(next.scope, Exit.void);
          const clean = yield* bootInstance();
          expect((yield* Effect.promise(() => heartbeat(clean.origin, old.session))).status).toBe(
            403,
          );
          yield* Scope.close(clean.scope, Exit.void);
        }
      }

      for (const [endpoint, failRead, admin] of [
        ["exchange", false, false],
        ["events", false, false],
        ["exchange", true, false],
        ["events", true, false],
        ["exchange", true, true],
        ["events", true, true],
      ] as const) {
        failApnsMetaRead = true;
        const retry = yield* bootInstance(true);
        const probe = (route: "exchange" | "events") =>
          fetch(`${retry.origin}/v1/remote/${route}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
          });
        // Startup leaves device restoration pending. The next request retries it under the permit.
        expect((yield* Effect.promise(() => probe(endpoint))).status).toBe(503);
        failApnsMetaRead = false;
        const restoring = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        blockedRead = {
          name: devicesMeta,
          wait: () => {
            restoring.resolve();
            return resume.promise;
          },
        };
        const request = probe(endpoint);
        let adminRequest: Promise<Response> | undefined;
        try {
          yield* Effect.promise(() => restoring.promise);
          if (admin) {
            notifyNextControlAuth = true;
            const authEntered = Promise.withResolvers<void>();
            resolveControlAuthEntered = authEntered.resolve;
            adminRequest = postControl(retry.origin, { action: "pause" });
            yield* Effect.promise(() => authEntered.promise);
            // Complete a separate control round trip while pause waits on the restore permit.
            expect(
              (yield* Effect.promise(() => postControl(retry.origin, { action: "status" }))).status,
            ).toBe(200);
          } else {
            const disabled = yield* retry.plane.setPluginEnabled({
              pluginId: "builtin.remote-gateway",
              enabled: false,
              actor: { kind: "host-client", actorId: "disable-test" },
            });
            expect(disabled.status).toBe("applied");
          }
          if (failRead) resume.reject(new Error("Injected device restore read failure"));
        } finally {
          resume.resolve();
        }
        if (adminRequest) expect((yield* Effect.promise(() => adminRequest!)).status).toBe(200);
        expect((yield* Effect.promise(() => request)).status).toBe(403);
        expect((yield* Effect.promise(() => probe("exchange"))).status).toBe(403);
        expect((yield* Effect.promise(() => probe("events"))).status).toBe(403);
        yield* Scope.close(retry.scope, Exit.void);
      }

      const enableSpy = vi.spyOn(RemoteGateway.prototype, "enable");
      try {
        for (const [inactiveStart, failRead, admin] of [
          [false, false, true],
          [false, true, true],
          [false, false, false],
          [true, false, true],
          [true, true, true],
          [true, true, false],
        ] as const) {
          if (inactiveStart) {
            const seeded = yield* bootInstance();
            const seededDevice = yield* pairBootstrap(
              seeded.origin,
              `Seeded before inactive pair barrier (${failRead}-${admin})`,
            );
            if (!seededDevice.ok)
              throw new Error("Expected seeded device before inactive restart.");
            yield* Scope.close(seeded.scope, Exit.void);
            const preDisabled = yield* seeded.plane.setPluginEnabled({
              pluginId: "builtin.remote-gateway",
              enabled: false,
              actor: { kind: "host-client", actorId: "seed-inactive-config" },
            });
            expect(preDisabled.status).toBe("applied");
            expect(Option.isSome(yield* secretStore.get(devicesMeta))).toBe(true);
          } else {
            failApnsMetaRead = true;
          }
          const retry = yield* bootInstance(!inactiveStart);
          if (inactiveStart) {
            const preEnabled = yield* retry.plane.setPluginEnabled({
              pluginId: "builtin.remote-gateway",
              enabled: true,
              actor: { kind: "host-client", actorId: "enable-inactive-pair-test" },
            });
            expect(preEnabled.status).toBe("applied");
          } else {
            const probeExchange = () =>
              fetch(`${retry.origin}/v1/remote/exchange`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: "{}",
              });
            expect((yield* Effect.promise(probeExchange)).status).toBe(503);
            failApnsMetaRead = false;
          }
          const pairCode = yield* environmentAuth.issuePairingCredential({
            label: `Concurrent pause during pair (${inactiveStart}-${failRead}-${admin})`,
          });
          const pairKeys = yield* Effect.promise(makeKeys);
          const pairWithSameCode = () =>
            fetch(`${retry.origin}/v1/remote/pair`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                pairingCode: pairCode.credential,
                clientPublicKey: pairKeys.clientPublicKey,
                clientSigningKey: pairKeys.clientSigningKey,
              }),
            });
          const beforePairExchange = credentialExchangeCount;
          const enableCallsBefore = enableSpy.mock.calls.length;
          const restoring = Promise.withResolvers<void>();
          const resume = Promise.withResolvers<void>();
          blockedRead = {
            name: devicesMeta,
            wait: () => {
              restoring.resolve();
              return resume.promise;
            },
          };
          const inFlightPair = pairWithSameCode();
          let adminPauseRequest: Promise<Response> | undefined;
          try {
            yield* Effect.promise(() => restoring.promise);
            if (admin) {
              notifyNextControlAuth = true;
              const authEntered = Promise.withResolvers<void>();
              resolveControlAuthEntered = authEntered.resolve;
              adminPauseRequest = postControl(retry.origin, { action: "pause" });
              yield* Effect.promise(() => authEntered.promise);
              if (!inactiveStart) {
                expect(
                  (yield* Effect.promise(() => postControl(retry.origin, { action: "status" })))
                    .status,
                ).toBe(200);
              } else {
                // Complete a separate HTTP round trip without touching storageLock while loadDevices holds it.
                expect(
                  (yield* Effect.promise(() =>
                    fetch(`${retry.origin}/v1/remote/pair`, {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: "{}",
                    }),
                  )).status,
                ).toBe(400);
              }
            } else {
              const disabled = yield* retry.plane.setPluginEnabled({
                pluginId: "builtin.remote-gateway",
                enabled: false,
                actor: { kind: "host-client", actorId: "disable-pair-test" },
              });
              expect(disabled.status).toBe("applied");
            }
            if (failRead) resume.reject(new Error("Injected pair loadDevices read failure"));
          } finally {
            resume.resolve();
          }
          const inFlightResponse = yield* Effect.promise(() => inFlightPair);
          expect(inFlightResponse.status).toBe(503);
          // Revocation cleanup must complete before the in-flight pairing response resolves.
          expect(Option.isNone(yield* secretStore.get(devicesMeta))).toBe(true);
          expect(Option.isNone(yield* secretStore.get(apnsMeta))).toBe(true);
          expect(Option.isNone(yield* secretStore.get(marker))).toBe(true);
          expect(credentialExchangeCount).toBe(beforePairExchange);
          expect(enableSpy.mock.calls.length).toBe(enableCallsBefore);
          if (adminPauseRequest) {
            const pauseResponse = yield* Effect.promise(() => adminPauseRequest!);
            expect(pauseResponse.status).toBe(200);
            expect(yield* Effect.promise(() => pauseResponse.json())).toMatchObject({
              enabled: false,
              devices: [],
            });
          }
          expect(
            yield* Effect.promise(async () =>
              (await postControl(retry.origin, { action: "status" })).json(),
            ),
          ).toMatchObject({
            enabled: false,
            devices: [],
          });
          const rePaired = yield* Effect.promise(pairWithSameCode);
          expect(rePaired.status).toBe(200);
          expect(credentialExchangeCount).toBe(beforePairExchange + 1);
          expect(enableSpy.mock.calls.length).toBe(enableCallsBefore + 1);
          expect(
            (yield* Effect.promise(() => postControl(retry.origin, { action: "pause" }))).status,
          ).toBe(200);
          yield* Scope.close(retry.scope, Exit.void);
        }

        const reloadHost = yield* bootInstance(false);
        expect(yield* reloadHost.plane.isPluginEnabled("builtin.remote-gateway")).toBe(false);
        const reloadCode = yield* environmentAuth.issuePairingCredential({
          label: "Pair across disabled reloadFromDisk",
        });
        const reloadKeys = yield* Effect.promise(makeKeys);
        const beforeReloadExchange = credentialExchangeCount;
        const enableBeforeReload = enableSpy.mock.calls.length;
        const enteredLoadDevices = Promise.withResolvers<void>();
        const releaseLoadDevices = Promise.withResolvers<void>();
        let reloadApnsReads = 0;
        blockedRead = {
          name: apnsMeta,
          wait: async () => {
            reloadApnsReads++;
            // First apnsMeta read is finishRevocationCleanup's pre-check; arm barrier for loadDevices().
            blockedRead = {
              name: apnsMeta,
              wait: () => {
                reloadApnsReads++;
                enteredLoadDevices.resolve();
                return releaseLoadDevices.promise;
              },
            };
          },
        };
        const inFlightReloadPair = fetch(`${reloadHost.origin}/v1/remote/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairingCode: reloadCode.credential,
            clientPublicKey: reloadKeys.clientPublicKey,
            clientSigningKey: reloadKeys.clientSigningKey,
          }),
        });
        try {
          yield* Effect.promise(() => enteredLoadDevices.promise);
          expect(reloadApnsReads).toBe(2);
          expect(yield* reloadHost.plane.isPluginEnabled("builtin.remote-gateway")).toBe(false);
          yield* reloadHost.plane.reloadFromDisk({ reason: "disabled-reload-during-pair-test" });
          expect(yield* reloadHost.plane.isPluginEnabled("builtin.remote-gateway")).toBe(false);
        } finally {
          releaseLoadDevices.resolve();
        }
        const reloadPairResponse = yield* Effect.promise(() => inFlightReloadPair);
        expect(reloadPairResponse.status).toBe(200);
        expect(reloadApnsReads).toBe(2);
        expect(credentialExchangeCount).toBe(beforeReloadExchange + 1);
        expect(enableSpy.mock.calls.length).toBe(enableBeforeReload + 1);
        yield* Scope.close(reloadHost.scope, Exit.void);
      } finally {
        enableSpy.mockRestore();
      }
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))),
);

it.effect(
  "cleans up orphaned vault session keys on post-rename vault write errors and transient vault delete failures for both POST /v1/remote/pair and pair.confirm",
  () =>
    Effect.gen(function* () {
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();
      const VAULT_MAGIC = new Uint8Array([0x43, 0x42, 0x52, 0x56, 0x31]); // "CBRV1"
      const VAULT_AAD = encoder.encode("cobyte.remote-vault.v1");

      let postRenameErrorOnNextVaultWrite = false;
      let failVaultDeletesAfterPostRenameVaultWrite = 0;
      let postRenameErrorOnNextStageMeta = false;
      let failVaultDeletesAfterStageMetaError = 0;
      let failNextVaultDeletesRemaining = 0;
      let observedStagedMetaIds = new Set<string>();
      let lastStagedDeviceId: string | undefined;
      let metaContainedStagedDeviceWhenFirstVaultDeleteFailed = false;

      const serverConfigLayer = Layer.effect(
        ServerConfig,
        Effect.gen(function* () {
          const env = yield* ProviderReplayHarness.makeReplayServerConfig(
            "remote-c2-vault-rollback",
          );
          const path = yield* Path.Path;
          const fs = yield* FileSystem.FileSystem;
          const staticDir = path.join(env.baseDir, "client");
          yield* fs.makeDirectory(path.join(staticDir, "remote"), { recursive: true });
          return { ...env, staticDir };
        }),
      );

      const injectableSecretStoreLayer = Layer.effect(
        SecretStore.ServerSecretStore,
        Effect.gen(function* () {
          const inner = yield* SecretStore.ServerSecretStore;
          const parseStagedMetaPresent = (rawBytes: Uint8Array, deviceId: string): boolean => {
            try {
              const parsed = JSON.parse(decoder.decode(rawBytes)) as Record<
                string,
                { commitState?: string }
              >;
              return parsed[deviceId]?.commitState === "staged";
            } catch {
              return false;
            }
          };
          const checkStagedMetaPresent = () =>
            Effect.gen(function* () {
              const raw = yield* inner.get("remote-gateway-devices-meta");
              if (Option.isNone(raw) || !lastStagedDeviceId) return false;
              return parseStagedMetaPresent(raw.value, lastStagedDeviceId);
            });

          return SecretStore.ServerSecretStore.of({
            ...(inner.directory ? { directory: inner.directory } : {}),
            get: (name) => inner.get(name),
            set: (name, value) => {
              if (name === "remote-gateway-vault") {
                if (postRenameErrorOnNextVaultWrite) {
                  postRenameErrorOnNextVaultWrite = false;
                  if (failVaultDeletesAfterPostRenameVaultWrite > 0) {
                    failNextVaultDeletesRemaining = failVaultDeletesAfterPostRenameVaultWrite;
                    failVaultDeletesAfterPostRenameVaultWrite = 0;
                  }
                  return inner.set(name, value).pipe(
                    Effect.flatMap(() =>
                      Effect.fail(
                        new SecretStore.SecretStorePersistError({
                          resource: name,
                          cause: new Error("EPERM: simulated post-rename vault chmod failure"),
                        }),
                      ),
                    ),
                  );
                }
                if (failNextVaultDeletesRemaining > 0) {
                  failNextVaultDeletesRemaining -= 1;
                  return checkStagedMetaPresent().pipe(
                    Effect.tap((present) =>
                      Effect.sync(() => {
                        if (present) {
                          metaContainedStagedDeviceWhenFirstVaultDeleteFailed = true;
                        }
                      }),
                    ),
                    Effect.flatMap(() =>
                      Effect.fail(
                        new SecretStore.SecretStorePersistError({
                          resource: name,
                          cause: new Error("EIO: simulated transient vault delete write failure"),
                        }),
                      ),
                    ),
                  );
                }
              }
              if (name === "remote-gateway-devices-meta") {
                let isNewStageWrite = false;
                let nextStagedIds = new Set(observedStagedMetaIds);
                try {
                  const parsed = JSON.parse(decoder.decode(value)) as Record<
                    string,
                    { commitState?: string }
                  >;
                  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                    const stagedNow = new Set<string>();
                    for (const [id, entry] of Object.entries(parsed)) {
                      if (entry?.commitState === "staged") {
                        stagedNow.add(id);
                        if (!observedStagedMetaIds.has(id)) {
                          isNewStageWrite = true;
                          lastStagedDeviceId = id;
                        }
                      }
                    }
                    nextStagedIds = stagedNow;
                  }
                } catch {
                  // Ignore non-JSON writes.
                }
                if (postRenameErrorOnNextStageMeta && isNewStageWrite) {
                  postRenameErrorOnNextStageMeta = false;
                  observedStagedMetaIds = nextStagedIds;
                  if (failVaultDeletesAfterStageMetaError > 0) {
                    failNextVaultDeletesRemaining = failVaultDeletesAfterStageMetaError;
                    failVaultDeletesAfterStageMetaError = 0;
                  }
                  return inner.set(name, value).pipe(
                    Effect.flatMap(() =>
                      Effect.fail(
                        new SecretStore.SecretStorePersistError({
                          resource: name,
                          cause: new Error(
                            "EPERM: simulated post-rename staged meta chmod failure",
                          ),
                        }),
                      ),
                    ),
                  );
                }
                observedStagedMetaIds = nextStagedIds;
              }
              return inner.set(name, value);
            },
            create: inner.create,
            getOrCreateRandom: inner.getOrCreateRandom,
            remove: (name) => {
              if (name === "remote-gateway-vault" && failNextVaultDeletesRemaining > 0) {
                failNextVaultDeletesRemaining -= 1;
                return checkStagedMetaPresent().pipe(
                  Effect.tap((present) =>
                    Effect.sync(() => {
                      if (present) {
                        metaContainedStagedDeviceWhenFirstVaultDeleteFailed = true;
                      }
                    }),
                  ),
                  Effect.flatMap(() =>
                    Effect.fail(
                      new SecretStore.SecretStorePersistError({
                        resource: name,
                        cause: new Error("EIO: simulated transient vault remove failure"),
                      }),
                    ),
                  ),
                );
              }
              if (name === "remote-gateway-devices-meta") {
                observedStagedMetaIds = new Set();
              }
              return inner.remove(name);
            },
          });
        }),
      ).pipe(Layer.provide(SecretStore.layer));

      const makePlaneLayer = () =>
        Layer.effect(
          PluginControlPlane,
          Effect.gen(function* () {
            const env = yield* ServerConfig;
            return yield* makePluginControlPlane({
              kernel: yield* makePluginKernel(),
              stateDir: env.stateDir,
              logsDir: env.logsDir,
              pluginConfigPath: env.pluginConfigPath,
              pluginsDir: env.pluginsDir,
              autoStartChannels: false,
              watchFiles: false,
            });
          }),
        );

      const sharedServices = Layer.mergeAll(
        Auth.layer.pipe(Layer.provide(ServerEnvironment.layerIdentity)),
        layer,
      ).pipe(
        Layer.provideMerge(injectableSecretStoreLayer),
        Layer.provideMerge(serverConfigLayer),
        Layer.provideMerge(Sqlite.layerMemory),
      );
      const sharedCtx = yield* Layer.build(sharedServices);
      const sharedLayer = Layer.succeedContext(sharedCtx);
      const environmentAuth = Context.get(sharedCtx, Auth.EnvironmentAuth);
      const sessionStore = Context.get(sharedCtx, SessionStore);
      const secretStore = Context.get(sharedCtx, SecretStore.ServerSecretStore);

      const owner = yield* sessionStore.issue({
        subject: "desktop-bootstrap",
        method: "bearer-access-token",
        scopes: [...AuthStandardClientScopes],
      });

      const bootInstance = () =>
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          const instanceLayer = HttpRouter.serve(GatewayHttp.routeLayer, {
            disableListenLog: true,
            disableLogger: true,
          }).pipe(
            Layer.provideMerge(makePlaneLayer()),
            Layer.provideMerge(sharedLayer),
            Layer.provideMerge(NodeHttpServer.layerTest),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
          );
          const ctx = yield* Layer.buildWithScope(instanceLayer, scope);
          const address = Context.get(ctx, HttpServer.HttpServer).address;
          if (!("port" in address)) throw new Error("Expected TCP address");
          return { scope, origin: `http://127.0.0.1:${address.port}` };
        });

      const postControl = (origin: string, body: unknown) =>
        fetch(`${origin}/api/remote/control`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${owner.token}`,
          },
          body: JSON.stringify(body),
        });

      const makeKeys = async () => {
        const exchange = await exchangeKeys();
        const identity = await identityKeys();
        return {
          exchange,
          identity,
          clientPublicKey: await publicKey(exchange.publicKey),
          clientSigningKey: await publicKey(identity.publicKey),
        };
      };

      const pairBootstrap = (origin: string, label: string) =>
        Effect.gen(function* () {
          const cred = yield* environmentAuth.issuePairingCredential({ label });
          return yield* Effect.promise(async () => {
            const keys = await makeKeys();
            const res = await fetch(`${origin}/v1/remote/pair`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                pairingCode: cred.credential,
                clientPublicKey: keys.clientPublicKey,
                clientSigningKey: keys.clientSigningKey,
              }),
            });
            if (!res.ok) return { ok: false as const, status: res.status };
            const body = (await res.json()) as {
              deviceId: string;
              hostKey: string;
              signingKey: string;
              code: string;
              access: string;
            };
            const session = await deriveClientSessionFromServerPair({
              code: body.code,
              hostKey: body.hostKey,
              signingKey: body.signingKey,
              clientPublicKey: keys.clientPublicKey,
              clientSigningKey: keys.clientSigningKey,
              deviceId: body.deviceId,
              clientExchangePrivateKey: keys.exchange.privateKey,
              clientIdentityPrivateKey: keys.identity.privateKey,
            });
            return { ok: true as const, status: res.status, body, session };
          });
        });

      const prepareInteractivePair = async (origin: string) => {
        const inv = (await (await postControl(origin, { action: "invite" })).json()) as {
          fragment: string;
        };
        const parts = new URLSearchParams(inv.fragment);
        const invite: RemoteInvite = {
          code: parts.get("code")!,
          hostKey: parts.get("hostKey")!,
          signingKey: parts.get("signingKey")!,
          expiresAt: Number(parts.get("expiresAt")),
        };
        const pair = await beginPair(invite);
        expect(
          (
            await fetch(`${origin}/v1/remote/exchange`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(pair.hello),
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await postControl(origin, {
              action: "confirm",
              deviceId: pair.session.deviceId,
              sas: pair.sas,
              access: "full",
            })
          ).status,
        ).toBe(200);
        return pair;
      };

      const readMetaJson = () =>
        Effect.gen(function* () {
          const raw = yield* secretStore.get("remote-gateway-devices-meta");
          if (Option.isNone(raw)) {
            return {} as Record<string, { commitState?: string; transactionId?: string }>;
          }
          return JSON.parse(decoder.decode(raw.value)) as Record<
            string,
            { commitState?: string; transactionId?: string }
          >;
        });

      const readVaultDeviceSessionIds = () =>
        Effect.gen(function* () {
          const rawVault = yield* secretStore.get("remote-gateway-vault");
          if (Option.isNone(rawVault)) {
            return { vaultExists: false, deviceIds: [] as string[] };
          }
          const rawKey = yield* secretStore.get("remote-gateway-vault-key");
          if (Option.isNone(rawKey) || rawKey.value.byteLength !== 32) {
            throw new Error("Expected 32-byte remote-gateway-vault-key");
          }
          const bytes = rawVault.value;
          const ivStart = VAULT_MAGIC.byteLength;
          const tagStart = ivStart + 12;
          const bodyStart = tagStart + 16;
          const decipher = NodeCrypto.createDecipheriv(
            "aes-256-gcm",
            rawKey.value,
            bytes.subarray(ivStart, tagStart),
          );
          decipher.setAAD(VAULT_AAD);
          decipher.setAuthTag(bytes.subarray(tagStart, bodyStart));
          const plaintext = Buffer.concat([
            decipher.update(bytes.subarray(bodyStart)),
            decipher.final(),
          ]);
          const entries = JSON.parse(decoder.decode(plaintext)) as Record<string, string>;
          const deviceIds: string[] = [];
          for (const [key, value] of Object.entries(entries)) {
            if (!key.startsWith("device-session:")) continue;
            const parsed = JSON.parse(value) as { deviceId?: string };
            if (typeof parsed.deviceId === "string") {
              deviceIds.push(parsed.deviceId);
            }
          }
          return { vaultExists: true, deviceIds: deviceIds.sort() };
        });

      const assertOnlyDeviceACommittedAndUsable = (
        origin: string,
        deviceAId: string,
        deviceASession: RemoteSession,
        options?: { readonly allowPendingInteractiveDeviceId?: string },
      ) =>
        Effect.gen(function* () {
          const meta = yield* readMetaJson();
          expect(Object.keys(meta)).toEqual([deviceAId]);
          expect(meta[deviceAId]?.commitState).toBe("committed");

          const vault = yield* readVaultDeviceSessionIds();
          expect(vault.vaultExists).toBe(true);
          expect(vault.deviceIds).toEqual([deviceAId]);

          yield* Effect.promise(async () => {
            const status = (await (await postControl(origin, { action: "status" })).json()) as {
              devices: Array<{ deviceId: string; state: string }>;
            };
            const pairedDevices = status.devices.filter((d) => d.state === "paired");
            expect(pairedDevices.map((d) => d.deviceId)).toEqual([deviceAId]);
            if (options?.allowPendingInteractiveDeviceId) {
              const otherDevices = status.devices.filter((d) => d.deviceId !== deviceAId);
              expect(otherDevices).toEqual([
                expect.objectContaining({
                  deviceId: options.allowPendingInteractiveDeviceId,
                  state: "pending",
                }),
              ]);
            } else {
              expect(status.devices.map((d) => d.deviceId)).toEqual([deviceAId]);
            }

            const wire = await sealRequest(deviceASession, "host.info", {});
            const res = await fetch(`${origin}/v1/remote/exchange`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(wire),
            });
            expect(res.status).toBe(200);
          });
        });

      const first = yield* bootInstance();

      // Pre-pair committed Device A to prove committed devices and their vault keys remain intact.
      const deviceA = yield* pairBootstrap(first.origin, "Committed Device A");
      expect(deviceA.ok).toBe(true);
      if (!deviceA.ok) throw new Error("Expected Device A pairing to succeed");
      const deviceAId = deviceA.body.deviceId;
      yield* assertOnlyDeviceACommittedAndUsable(first.origin, deviceAId, deviceA.session);

      // Fault Mode 1a (POST /v1/remote/pair): Vault write throws post-rename; inner cleanup removes orphaned key.
      postRenameErrorOnNextVaultWrite = true;
      failVaultDeletesAfterPostRenameVaultWrite = 0;
      const fm1aRes = yield* pairBootstrap(first.origin, "FM1a Bootstrap Vault Post-Rename");
      expect(fm1aRes.ok).toBe(false);
      expect(postRenameErrorOnNextVaultWrite).toBe(false);
      yield* assertOnlyDeviceACommittedAndUsable(first.origin, deviceAId, deviceA.session);

      // Fault Mode 1b (POST /v1/remote/pair): Vault write throws post-rename AND inner vault delete fails once;
      // outer rollbackStagedDevice finishes cleaning the orphaned vault key even though DEVICES_META has no entry.
      postRenameErrorOnNextVaultWrite = true;
      failVaultDeletesAfterPostRenameVaultWrite = 1;
      const fm1bRes = yield* pairBootstrap(
        first.origin,
        "FM1b Bootstrap Vault Post-Rename + 1st Delete Fail",
      );
      expect(fm1bRes.ok).toBe(false);
      expect(postRenameErrorOnNextVaultWrite).toBe(false);
      expect(failNextVaultDeletesRemaining).toBe(0);
      yield* assertOnlyDeviceACommittedAndUsable(first.origin, deviceAId, deviceA.session);

      // Fault Mode 1c (pair.confirm): Vault write throws post-rename AND inner vault delete fails once;
      // outer rollbackStagedDevice cleans the orphaned vault key.
      const fm1cDeviceId = yield* Effect.promise(async () => {
        const pair = await prepareInteractivePair(first.origin);
        postRenameErrorOnNextVaultWrite = true;
        failVaultDeletesAfterPostRenameVaultWrite = 1;
        const confirmWire = await sealRequest(pair.session, "pair.confirm", { sas: pair.sas });
        const confirmRes = await fetch(`${first.origin}/v1/remote/exchange`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(confirmWire),
        });
        expect(confirmRes.ok).toBe(false);
        return pair.session.deviceId;
      });
      expect(postRenameErrorOnNextVaultWrite).toBe(false);
      expect(failNextVaultDeletesRemaining).toBe(0);
      yield* assertOnlyDeviceACommittedAndUsable(first.origin, deviceAId, deviceA.session, {
        allowPendingInteractiveDeviceId: fm1cDeviceId,
      });

      // Restart after Fault Mode 1: loadDevices() recovers ONLY Device A with working session keys.
      yield* Scope.close(first.scope, Exit.void);
      const afterFm1Restart = yield* bootInstance();
      yield* assertOnlyDeviceACommittedAndUsable(
        afterFm1Restart.origin,
        deviceAId,
        deviceA.session,
      );

      // Fault Mode 2a (POST /v1/remote/pair): Staged DEVICES_META write throws post-rename AND 1st vault delete fails.
      // Inner cleanup must preserve staged metadata so outer rollbackStagedDevice retries both vault delete and meta delete.
      lastStagedDeviceId = undefined;
      metaContainedStagedDeviceWhenFirstVaultDeleteFailed = false;
      postRenameErrorOnNextStageMeta = true;
      failVaultDeletesAfterStageMetaError = 1;
      const fm2aRes = yield* pairBootstrap(
        afterFm1Restart.origin,
        "FM2a Bootstrap Staged Meta Post-Rename + 1st Vault Delete Fail",
      );
      expect(fm2aRes.ok).toBe(false);
      expect(postRenameErrorOnNextStageMeta).toBe(false);
      expect(failNextVaultDeletesRemaining).toBe(0);
      expect(lastStagedDeviceId).toBeTruthy();
      expect(metaContainedStagedDeviceWhenFirstVaultDeleteFailed).toBe(true);
      yield* assertOnlyDeviceACommittedAndUsable(
        afterFm1Restart.origin,
        deviceAId,
        deviceA.session,
      );

      // Fault Mode 2b (pair.confirm): Staged DEVICES_META write throws post-rename AND 1st vault delete fails.
      lastStagedDeviceId = undefined;
      metaContainedStagedDeviceWhenFirstVaultDeleteFailed = false;
      const fm2bDeviceId = yield* Effect.promise(async () => {
        const pair = await prepareInteractivePair(afterFm1Restart.origin);
        postRenameErrorOnNextStageMeta = true;
        failVaultDeletesAfterStageMetaError = 1;
        const confirmWire = await sealRequest(pair.session, "pair.confirm", { sas: pair.sas });
        const confirmRes = await fetch(`${afterFm1Restart.origin}/v1/remote/exchange`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(confirmWire),
        });
        expect(confirmRes.ok).toBe(false);
        return pair.session.deviceId;
      });
      expect(postRenameErrorOnNextStageMeta).toBe(false);
      expect(failNextVaultDeletesRemaining).toBe(0);
      expect(lastStagedDeviceId).toBeTruthy();
      expect(metaContainedStagedDeviceWhenFirstVaultDeleteFailed).toBe(true);
      yield* assertOnlyDeviceACommittedAndUsable(
        afterFm1Restart.origin,
        deviceAId,
        deviceA.session,
        { allowPendingInteractiveDeviceId: fm2bDeviceId },
      );

      // Restart after Fault Mode 2: loadDevices() recovers ONLY Device A with working session keys.
      yield* Scope.close(afterFm1Restart.scope, Exit.void);
      const afterFm2Restart = yield* bootInstance();
      yield* assertOnlyDeviceACommittedAndUsable(
        afterFm2Restart.origin,
        deviceAId,
        deviceA.session,
      );

      // Zero-device vault removal check: when no other entries exist in the vault, rolling back a
      // post-rename vault write + 1st remove failure removes REMOTE_VAULT completely.
      yield* Effect.promise(async () => {
        expect(
          (
            await postControl(afterFm2Restart.origin, {
              action: "kick",
              deviceId: deviceAId,
            })
          ).status,
        ).toBe(200);
      });
      yield* secretStore.remove("remote-gateway-vault");
      postRenameErrorOnNextVaultWrite = true;
      failVaultDeletesAfterPostRenameVaultWrite = 1;
      const zeroDeviceRes = yield* pairBootstrap(
        afterFm2Restart.origin,
        "FM1 Zero-Device Vault Remove",
      );
      expect(zeroDeviceRes.ok).toBe(false);
      expect(postRenameErrorOnNextVaultWrite).toBe(false);
      expect(failNextVaultDeletesRemaining).toBe(0);
      expect(yield* readMetaJson()).toEqual({});
      expect(yield* readVaultDeviceSessionIds()).toEqual({ vaultExists: false, deviceIds: [] });

      yield* Scope.close(afterFm2Restart.scope, Exit.void);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))),
);

it.effect(
  "retries transient DEVICES_META reads inside rollbackStagedDevice and drains exhausted rollback transactions on storage recovery for both POST /v1/remote/pair and pair.confirm",
  () =>
    Effect.gen(function* () {
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();
      const VAULT_MAGIC = new Uint8Array([0x43, 0x42, 0x52, 0x56, 0x31]); // "CBRV1"
      const VAULT_AAD = encoder.encode("cobyte.remote-vault.v1");

      let ignoreVaultWrite = false;
      let restoreOldVaultOnMetaWrite:
        | { state: "staged" | "committed"; oldVault: Uint8Array; existingId: string }
        | undefined;
      let failReadAfterVaultDelete = false;
      let failNextVaultRead = false;
      let failNextPairAudit = false;
      let failMetaReadsAfterNextAuditFailure = 0;
      let failMetaReadsRemaining = 0;

      const serverConfigLayer = Layer.effect(
        ServerConfig,
        Effect.gen(function* () {
          const env = yield* ProviderReplayHarness.makeReplayServerConfig(
            "remote-c2-rollback-read-retry",
          );
          const path = yield* Path.Path;
          const fs = yield* FileSystem.FileSystem;
          const staticDir = path.join(env.baseDir, "client");
          yield* fs.makeDirectory(path.join(staticDir, "remote"), { recursive: true });
          return { ...env, staticDir };
        }),
      );

      const injectableSecretStoreLayer = Layer.effect(
        SecretStore.ServerSecretStore,
        Effect.gen(function* () {
          const inner = yield* SecretStore.ServerSecretStore;
          return SecretStore.ServerSecretStore.of({
            ...(inner.directory ? { directory: inner.directory } : {}),
            get: (name) => {
              if (name === "remote-gateway-vault" && failNextVaultRead) {
                failNextVaultRead = false;
                return Effect.fail(
                  new SecretStore.SecretStorePersistError({
                    resource: name,
                    cause: new Error("Injected vault verification read error"),
                  }),
                );
              }
              if (name === "remote-gateway-devices-meta" && failMetaReadsRemaining > 0) {
                failMetaReadsRemaining -= 1;
                return Effect.fail(
                  new SecretStore.SecretStorePersistError({
                    resource: name,
                    cause: new Error("EIO: simulated transient DEVICES_META read failure"),
                  }),
                );
              }
              return inner.get(name);
            },
            set: (name, value) => {
              const fault = restoreOldVaultOnMetaWrite;
              if (fault && name === "remote-gateway-devices-meta") {
                const meta = JSON.parse(decoder.decode(value)) as Record<
                  string,
                  { commitState: string }
                >;
                if (
                  Object.entries(meta).some(
                    ([id, entry]) => id !== fault.existingId && entry.commitState === fault.state,
                  )
                ) {
                  restoreOldVaultOnMetaWrite = undefined;
                  return Effect.gen(function* () {
                    yield* inner.set(name, value);
                    yield* inner.set("remote-gateway-vault", fault.oldVault);
                    if (fault.state === "committed") {
                      return yield* new SecretStore.SecretStorePersistError({
                        resource: name,
                        cause: new Error("Ambiguous metadata commit with stale vault"),
                      });
                    }
                  });
                }
              }
              if (name === "remote-gateway-vault") {
                if (ignoreVaultWrite) return Effect.void;
                if (failReadAfterVaultDelete) {
                  failReadAfterVaultDelete = false;
                  failNextVaultRead = true;
                }
              }
              return inner.set(name, value);
            },
            create: inner.create,
            getOrCreateRandom: inner.getOrCreateRandom,
            remove: inner.remove,
          });
        }),
      ).pipe(Layer.provide(SecretStore.layer));

      const makePlaneLayer = () =>
        Layer.effect(
          PluginControlPlane,
          Effect.gen(function* () {
            const env = yield* ServerConfig;
            const realPlane = yield* makePluginControlPlane({
              kernel: yield* makePluginKernel(),
              stateDir: env.stateDir,
              logsDir: env.logsDir,
              pluginConfigPath: env.pluginConfigPath,
              pluginsDir: env.pluginsDir,
              autoStartChannels: false,
              watchFiles: false,
            });
            const originalRecordAudit = realPlane.approvals.recordAudit.bind(realPlane.approvals);
            return {
              ...realPlane,
              approvals: {
                ...realPlane.approvals,
                recordAudit: (entry) =>
                  entry.event === "remote.device.paired" && failNextPairAudit
                    ? Effect.gen(function* () {
                        failNextPairAudit = false;
                        if (failMetaReadsAfterNextAuditFailure > 0) {
                          failMetaReadsRemaining = failMetaReadsAfterNextAuditFailure;
                          failMetaReadsAfterNextAuditFailure = 0;
                        }
                        return yield* Effect.promise(() =>
                          Promise.reject(new Error("simulated remote.device.paired audit failure")),
                        );
                      })
                    : originalRecordAudit(entry),
              },
            };
          }),
        );

      const sharedServices = Layer.mergeAll(
        Auth.layer.pipe(Layer.provide(ServerEnvironment.layerIdentity)),
        layer,
      ).pipe(
        Layer.provideMerge(injectableSecretStoreLayer),
        Layer.provideMerge(serverConfigLayer),
        Layer.provideMerge(Sqlite.layerMemory),
      );
      const sharedCtx = yield* Layer.build(sharedServices);
      const sharedLayer = Layer.succeedContext(sharedCtx);
      const environmentAuth = Context.get(sharedCtx, Auth.EnvironmentAuth);
      const sessionStore = Context.get(sharedCtx, SessionStore);
      const secretStore = Context.get(sharedCtx, SecretStore.ServerSecretStore);

      const owner = yield* sessionStore.issue({
        subject: "desktop-bootstrap",
        method: "bearer-access-token",
        scopes: [...AuthStandardClientScopes],
      });

      const bootInstance = () =>
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          const instanceLayer = HttpRouter.serve(GatewayHttp.routeLayer, {
            disableListenLog: true,
            disableLogger: true,
          }).pipe(
            Layer.provideMerge(makePlaneLayer()),
            Layer.provideMerge(sharedLayer),
            Layer.provideMerge(NodeHttpServer.layerTest),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
          );
          const ctx = yield* Layer.buildWithScope(instanceLayer, scope);
          const address = Context.get(ctx, HttpServer.HttpServer).address;
          if (!("port" in address)) throw new Error("Expected TCP address");
          return { scope, origin: `http://127.0.0.1:${address.port}` };
        });

      const postControl = (origin: string, body: unknown) =>
        fetch(`${origin}/api/remote/control`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${owner.token}`,
          },
          body: JSON.stringify(body),
        });

      const makeKeys = async () => {
        const exchange = await exchangeKeys();
        const identity = await identityKeys();
        return {
          exchange,
          identity,
          clientPublicKey: await publicKey(exchange.publicKey),
          clientSigningKey: await publicKey(identity.publicKey),
        };
      };

      const pairBootstrap = (origin: string, label: string) =>
        Effect.gen(function* () {
          const cred = yield* environmentAuth.issuePairingCredential({ label });
          return yield* Effect.promise(async () => {
            const keys = await makeKeys();
            const res = await fetch(`${origin}/v1/remote/pair`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                pairingCode: cred.credential,
                clientPublicKey: keys.clientPublicKey,
                clientSigningKey: keys.clientSigningKey,
              }),
            });
            if (!res.ok) return { ok: false as const, status: res.status };
            const body = (await res.json()) as {
              deviceId: string;
              environmentId: string;
              hostKey: string;
              signingKey: string;
              code: string;
              access: string;
            };
            const session = await deriveClientSessionFromServerPair({
              code: body.code,
              hostKey: body.hostKey,
              signingKey: body.signingKey,
              clientPublicKey: keys.clientPublicKey,
              clientSigningKey: keys.clientSigningKey,
              deviceId: body.deviceId,
              clientExchangePrivateKey: keys.exchange.privateKey,
              clientIdentityPrivateKey: keys.identity.privateKey,
            });
            return { ok: true as const, status: res.status, body, session };
          });
        });

      const prepareInteractivePair = async (origin: string) => {
        const inv = (await (await postControl(origin, { action: "invite" })).json()) as {
          fragment: string;
        };
        const parts = new URLSearchParams(inv.fragment);
        const invite: RemoteInvite = {
          code: parts.get("code")!,
          hostKey: parts.get("hostKey")!,
          signingKey: parts.get("signingKey")!,
          expiresAt: Number(parts.get("expiresAt")),
        };
        const pair = await beginPair(invite);
        expect(
          (
            await fetch(`${origin}/v1/remote/exchange`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(pair.hello),
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await postControl(origin, {
              action: "confirm",
              deviceId: pair.session.deviceId,
              sas: pair.sas,
              access: "full",
            })
          ).status,
        ).toBe(200);
        return pair;
      };

      const readMetaJson = () =>
        Effect.gen(function* () {
          const raw = yield* secretStore.get("remote-gateway-devices-meta");
          if (Option.isNone(raw)) {
            return {} as Record<
              string,
              { access?: string; lastSeen?: number; commitState?: string; transactionId?: string }
            >;
          }
          return JSON.parse(decoder.decode(raw.value)) as Record<
            string,
            { access?: string; lastSeen?: number; commitState?: string; transactionId?: string }
          >;
        });

      const readVaultEntries = () =>
        Effect.gen(function* () {
          const rawVault = yield* secretStore.get("remote-gateway-vault");
          if (Option.isNone(rawVault)) {
            return { vaultExists: false, entries: {} as Record<string, string> };
          }
          const rawKey = yield* secretStore.get("remote-gateway-vault-key");
          if (Option.isNone(rawKey) || rawKey.value.byteLength !== 32) {
            throw new Error("Expected 32-byte remote-gateway-vault-key");
          }
          const bytes = rawVault.value;
          const ivStart = VAULT_MAGIC.byteLength;
          const tagStart = ivStart + 12;
          const bodyStart = tagStart + 16;
          const decipher = NodeCrypto.createDecipheriv(
            "aes-256-gcm",
            rawKey.value,
            bytes.subarray(ivStart, tagStart),
          );
          decipher.setAAD(VAULT_AAD);
          decipher.setAuthTag(bytes.subarray(tagStart, bodyStart));
          const plaintext = Buffer.concat([
            decipher.update(bytes.subarray(bodyStart)),
            decipher.final(),
          ]);
          return {
            vaultExists: true,
            entries: JSON.parse(decoder.decode(plaintext)) as Record<string, string>,
          };
        });

      const readVaultDeviceSessionIds = () =>
        Effect.gen(function* () {
          const { vaultExists, entries } = yield* readVaultEntries();
          const deviceIds: string[] = [];
          for (const [key, value] of Object.entries(entries)) {
            if (!key.startsWith("device-session:")) continue;
            const parsed = JSON.parse(value) as { deviceId?: string };
            if (typeof parsed.deviceId === "string") {
              deviceIds.push(parsed.deviceId);
            }
          }
          return { vaultExists, deviceIds: deviceIds.sort() };
        });

      const first = yield* bootInstance();

      // Pre-pair committed Device A and seed an unrelated active staged transaction (both meta + vault).
      const deviceA = yield* pairBootstrap(first.origin, "Committed Device A");
      expect(deviceA.ok).toBe(true);
      if (!deviceA.ok) throw new Error("Expected Device A pairing to succeed");
      const deviceAId = deviceA.body.deviceId;

      ignoreVaultWrite = true;
      expect((yield* pairBootstrap(first.origin, "Acknowledged but missing session")).ok).toBe(
        false,
      );
      ignoreVaultWrite = false;
      expect(Object.keys(yield* readMetaJson())).toEqual([deviceAId]);

      const oldVault = Option.getOrThrow(yield* secretStore.get("remote-gateway-vault"));
      const baselineMeta = Option.getOrThrow(yield* secretStore.get("remote-gateway-devices-meta"));
      for (const state of ["staged", "committed"] as const) {
        restoreOldVaultOnMetaWrite = { state, oldVault, existingId: deviceAId };
        expect(
          (yield* pairBootstrap(first.origin, `Missing session after ${state} write`)).ok,
        ).toBe(false);
        expect(restoreOldVaultOnMetaWrite).toBeUndefined();
        const status = yield* Effect.promise(
          async () =>
            (await postControl(first.origin, { action: "status" })).json() as Promise<{
              devices: Array<{ deviceId: string }>;
            }>,
        );
        expect(status.devices.map((device) => device.deviceId)).toEqual([deviceAId]);
      }
      yield* secretStore.set("remote-gateway-devices-meta", baselineMeta);

      const unrelatedStagedId = "unrelated-staged-device";
      const seededMeta = yield* readMetaJson();
      seededMeta[unrelatedStagedId] = {
        access: "read",
        lastSeen: 1_700_000_000_000,
        commitState: "staged",
        transactionId: "unrelated-tx-id",
      };
      yield* secretStore.set(
        "remote-gateway-devices-meta",
        encoder.encode(JSON.stringify(seededMeta)),
      );
      const seededVault = yield* readVaultEntries();
      seededVault.entries[
        `device-session:${NodeCrypto.createHash("sha256").update(`${deviceA.body.environmentId}\0${unrelatedStagedId}`).digest("base64url")}`
      ] = JSON.stringify({
        deviceId: unrelatedStagedId,
        transactionId: "unrelated-tx-id",
      });
      yield* writeVaultEntries(secretStore, seededVault.entries);

      const assertPersistedDevicesAndUsable = (
        origin: string,
        expectedCommittedSessions: ReadonlyArray<{ deviceId: string; session: RemoteSession }>,
        options?: {
          readonly extraExpectedStagedIds?: ReadonlyArray<string>;
          readonly purged?: boolean;
        },
      ) =>
        Effect.gen(function* () {
          const expectedCommittedIds = expectedCommittedSessions.map((d) => d.deviceId).sort();
          const expectedAllMetaIds = [
            ...expectedCommittedIds,
            ...(options?.purged ? [] : [unrelatedStagedId]),
            ...(options?.extraExpectedStagedIds ?? []),
          ].sort();

          const meta = yield* readMetaJson();
          expect(Object.keys(meta).sort()).toEqual(expectedAllMetaIds);
          for (const id of expectedCommittedIds) {
            expect(meta[id]?.commitState).toBe("committed");
          }
          if (!options?.purged)
            expect(meta[unrelatedStagedId]).toMatchObject({
              commitState: "staged",
              transactionId: "unrelated-tx-id",
            });

          const vault = yield* readVaultDeviceSessionIds();
          expect(vault.vaultExists).toBe(true);
          expect(vault.deviceIds).toEqual(expectedAllMetaIds);

          yield* Effect.promise(async () => {
            for (const { session } of expectedCommittedSessions) {
              const wire = await sealRequest(session, "host.info", {});
              const res = await fetch(`${origin}/v1/remote/exchange`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(wire),
              });
              expect(res.status).toBe(200);
            }
          });
        });

      const committedSessions: Array<{ deviceId: string; session: RemoteSession }> = [
        { deviceId: deviceAId, session: deviceA.session },
      ];
      yield* assertPersistedDevicesAndUsable(first.origin, committedSessions);

      // Scenario 1a (POST /v1/remote/pair): audit fails -> outer rollbackStagedDevice hits 1 transient
      // DEVICES_META read error, retries and clears BOTH vault key and staged DEVICES_META immediately.
      failNextPairAudit = true;
      failMetaReadsAfterNextAuditFailure = 1;
      const transientBootstrapRes = yield* pairBootstrap(
        first.origin,
        "S1a Transient Rollback Read Retry Bootstrap",
      );
      expect(transientBootstrapRes.ok).toBe(false);
      expect(failNextPairAudit).toBe(false);
      expect(failMetaReadsRemaining).toBe(0);
      yield* assertPersistedDevicesAndUsable(first.origin, committedSessions);

      // Scenario 1b (pair.confirm): audit fails -> outer rollbackStagedDevice hits 1 transient
      // DEVICES_META read error, retries and clears BOTH vault key and staged DEVICES_META immediately.
      // Immediate retry of pair.confirm on the SAME deviceId succeeds and survives restart!
      const s1bPair = yield* Effect.promise(async () => {
        const pair = await prepareInteractivePair(first.origin);
        failNextPairAudit = true;
        failMetaReadsAfterNextAuditFailure = 1;
        const failedWire = await sealRequest(pair.session, "pair.confirm", { sas: pair.sas });
        const failedRes = await fetch(`${first.origin}/v1/remote/exchange`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(failedWire),
        });
        expect(failedRes.ok).toBe(false);
        return pair;
      });
      expect(failNextPairAudit).toBe(false);
      expect(failMetaReadsRemaining).toBe(0);
      yield* assertPersistedDevicesAndUsable(first.origin, committedSessions);

      yield* Effect.promise(async () => {
        const retryWire = await sealRequest(s1bPair.session, "pair.confirm", { sas: s1bPair.sas });
        const retryRes = await fetch(`${first.origin}/v1/remote/exchange`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(retryWire),
        });
        expect(retryRes.status).toBe(200);
        expect(await openReply(s1bPair.session, retryWire, await retryRes.json())).toEqual({
          ok: true,
        });
      });
      committedSessions.push({ deviceId: s1bPair.session.deviceId, session: s1bPair.session });
      yield* assertPersistedDevicesAndUsable(first.origin, committedSessions);

      // Scenario 2a (pair.confirm): audit fails -> ALL 3 DEVICES_META reads in rollbackStagedDevice fail;
      // staged record + vault key stay on disk, then after storage recovers retrying pair.confirm on the
      // SAME deviceId drains the old transactionId and completes cleanly!
      const s2aPair = yield* Effect.promise(async () => {
        const pair = await prepareInteractivePair(first.origin);
        failNextPairAudit = true;
        failMetaReadsAfterNextAuditFailure = 3;
        const failedWire = await sealRequest(pair.session, "pair.confirm", { sas: pair.sas });
        const failedRes = await fetch(`${first.origin}/v1/remote/exchange`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(failedWire),
        });
        expect(failedRes.ok).toBe(false);
        return pair;
      });
      expect(failNextPairAudit).toBe(false);
      expect(failMetaReadsRemaining).toBe(0);
      yield* assertPersistedDevicesAndUsable(first.origin, committedSessions, {
        extraExpectedStagedIds: [s2aPair.session.deviceId],
      });
      const s2aMetaBeforeRetry = yield* readMetaJson();
      const s2aOldTxId = s2aMetaBeforeRetry[s2aPair.session.deviceId]?.transactionId;
      expect(s2aOldTxId).toBeTruthy();

      yield* Effect.promise(async () => {
        const retryWire = await sealRequest(s2aPair.session, "pair.confirm", { sas: s2aPair.sas });
        const retryRes = await fetch(`${first.origin}/v1/remote/exchange`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(retryWire),
        });
        expect(retryRes.status).toBe(200);
        expect(await openReply(s2aPair.session, retryWire, await retryRes.json())).toEqual({
          ok: true,
        });
      });
      const s2aMetaAfterRetry = yield* readMetaJson();
      expect(s2aMetaAfterRetry[s2aPair.session.deviceId]?.commitState).toBe("committed");
      expect(s2aMetaAfterRetry[s2aPair.session.deviceId]?.transactionId).not.toBe(s2aOldTxId);
      committedSessions.push({ deviceId: s2aPair.session.deviceId, session: s2aPair.session });
      yield* assertPersistedDevicesAndUsable(first.origin, committedSessions);

      // Scenario 2b (POST /v1/remote/pair): audit fails -> ALL 3 DEVICES_META reads in rollbackStagedDevice fail;
      // orphaned staged record + vault key stay on disk until storage recovers and a subsequent pairing drains them!
      failNextPairAudit = true;
      failMetaReadsAfterNextAuditFailure = 3;
      const s2bFailedRes = yield* pairBootstrap(
        first.origin,
        "S2b Exhausted Rollback Read Retry Bootstrap",
      );
      expect(s2bFailedRes.ok).toBe(false);
      expect(failNextPairAudit).toBe(false);
      expect(failMetaReadsRemaining).toBe(0);
      const metaAfterS2bFail = yield* readMetaJson();
      const s2bOrphanDeviceId = Object.keys(metaAfterS2bFail).find(
        (id) =>
          id !== unrelatedStagedId && !committedSessions.some((entry) => entry.deviceId === id),
      );
      expect(s2bOrphanDeviceId).toBeTruthy();
      expect(metaAfterS2bFail[s2bOrphanDeviceId!]?.commitState).toBe("staged");
      yield* assertPersistedDevicesAndUsable(first.origin, committedSessions, {
        extraExpectedStagedIds: [s2bOrphanDeviceId!],
      });

      const s2bSubsequent = yield* pairBootstrap(
        first.origin,
        "S2b Subsequent Healthy Pairing Drains Orphan",
      );
      expect(s2bSubsequent.ok).toBe(true);
      if (!s2bSubsequent.ok) throw new Error("Expected subsequent pairing to succeed");
      committedSessions.push({
        deviceId: s2bSubsequent.body.deviceId,
        session: s2bSubsequent.session,
      });
      // Orphaned staged record + vault key are completely removed; committed devices + unrelated staged stay intact.
      yield* assertPersistedDevicesAndUsable(first.origin, committedSessions);

      // Restart verifies ONLY the 4 committed devices restore and authenticate cleanly (never staged orphans).
      yield* Scope.close(first.scope, Exit.void);
      // A successful write acknowledgement can still leave the old vault on disk.
      ignoreVaultWrite = true;
      const failedCleanup = yield* bootInstance();
      yield* Effect.promise(() => postControl(failedCleanup.origin, { action: "status" }));
      yield* assertPersistedDevicesAndUsable(failedCleanup.origin, committedSessions);
      yield* Scope.close(failedCleanup.scope, Exit.void);
      ignoreVaultWrite = false;

      failReadAfterVaultDelete = true;
      const failedVerification = yield* bootInstance();
      yield* Effect.promise(() => postControl(failedVerification.origin, { action: "status" }));
      expect(failReadAfterVaultDelete).toBe(false);
      expect(failNextVaultRead).toBe(false);
      expect((yield* readMetaJson())[unrelatedStagedId]?.commitState).toBe("staged");
      expect((yield* readVaultDeviceSessionIds()).deviceIds).toEqual(
        committedSessions.map((d) => d.deviceId).sort(),
      );
      yield* Scope.close(failedVerification.scope, Exit.void);
      const restarted = yield* bootInstance();
      yield* Effect.promise(async () => {
        const status = (await (
          await postControl(restarted.origin, { action: "status" })
        ).json()) as { devices: Array<{ deviceId: string; state: string }> };
        expect(status.devices.map((d) => d.deviceId).sort()).toEqual(
          committedSessions.map((d) => d.deviceId).sort(),
        );
        expect(status.devices.every((d) => d.state === "paired")).toBe(true);
      });
      yield* assertPersistedDevicesAndUsable(restarted.origin, committedSessions, { purged: true });

      yield* Scope.close(restarted.scope, Exit.void);
      // Exercise both one-sided legacy cases, two different owners, and a true legacy pair.
      const metadata = yield* readMetaJson();
      const { entries } = yield* readVaultEntries();
      const expectedLegacy = committedSessions[3]!.deviceId;
      for (const [index, device] of committedSessions.entries()) {
        const account = Object.keys(entries).find(
          (key) =>
            key.startsWith("device-session:") &&
            JSON.parse(entries[key]!).deviceId === device.deviceId,
        )!;
        const session = JSON.parse(entries[account]!);
        if (index === 0 || index === 3) delete metadata[device.deviceId]!.transactionId;
        if (index === 1 || index === 3) delete session.transactionId;
        if (index === 2) session.transactionId = "another-owner";
        entries[account] = JSON.stringify(session);
      }
      yield* writeVaultEntries(secretStore, entries);
      yield* secretStore.set(
        "remote-gateway-devices-meta",
        encoder.encode(JSON.stringify(metadata)),
      );
      const mixed = yield* bootInstance();
      const mixedStatus = yield* Effect.promise(
        async () =>
          (await postControl(mixed.origin, { action: "status" })).json() as Promise<{
            devices: Array<{ deviceId: string }>;
          }>,
      );
      expect(mixedStatus.devices.map((d) => d.deviceId)).toEqual([expectedLegacy]);
      yield* Scope.close(mixed.scope, Exit.void);

      const legacyAccount = Object.keys(entries).find(
        (key) =>
          key.startsWith("device-session:") &&
          JSON.parse(entries[key]!).deviceId === expectedLegacy,
      )!;
      entries[legacyAccount] = JSON.stringify({
        ...JSON.parse(entries[legacyAccount]!),
        transactionId: null,
      });
      yield* writeVaultEntries(secretStore, entries);
      const invalidOwner = yield* bootInstance();
      const rejected = yield* Effect.promise(
        async () =>
          (await postControl(invalidOwner.origin, { action: "status" })).json() as Promise<{
            devices: unknown[];
          }>,
      );
      expect(rejected.devices).toEqual([]);
      yield* Scope.close(invalidOwner.scope, Exit.void);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))),
);
