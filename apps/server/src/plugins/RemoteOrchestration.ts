// @effect-diagnostics nodeBuiltinImport:off -- Read only message-owned attachments for paired devices.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import {
  CommandId,
  DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
  MessageId,
  ProjectId,
  resolveThreadCoordinatorStrategy,
  RuntimeRequestId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadProjection,
  type ServerProvider,
  type ServerSettings,
  type ThreadCoordinatorMode,
} from "@cobyte/contracts";
import {
  resolveCoordinatorModels,
  resolveCoordinatorRoleTemplate,
} from "@cobyte/shared/coordinator";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import type { OrchestrationEventStore } from "../persistence/OrchestrationEventStore.ts";
import { canResumeShellFrom } from "../orchestration-v2/ShellStream.ts";
import type { OrchestratorV2Shape } from "../orchestration-v2/Orchestrator.ts";
import type { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import {
  buildBoundedThreadProjection,
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
} from "../orchestration-v2/threadHistoryPaging.ts";
import type { PluginControlPlaneService } from "./PluginControlPlane.ts";

function record(input: unknown): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    throw new Error("Invalid parameters.");
  return input as Record<string, unknown>;
}

function field(input: unknown, max = 256): string {
  if (typeof input !== "string" || !input.trim() || input.length > max)
    throw new Error("Invalid field.");
  return input;
}

function sequence(input: unknown): number | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== "number" || !Number.isSafeInteger(input) || input < 0)
    throw new Error("Invalid sequence.");
  return input;
}

export interface RemoteOrchestrationExtras {
  readonly controlPlane?: PluginControlPlaneService | undefined;
  readonly getServerSettings?: (() => Promise<ServerSettings | null>) | undefined;
  readonly getProviders?: (() => Promise<ReadonlyArray<ServerProvider>>) | undefined;
}

function resolveProviderLabel(
  instanceId: string,
  providers: ReadonlyArray<ServerProvider>,
  settings: ServerSettings | null,
): string {
  const live = providers.find((provider) => provider.instanceId === instanceId);
  if (live?.displayName) return live.displayName;
  const configured =
    settings?.providerInstances[instanceId as keyof typeof settings.providerInstances];
  if (configured?.displayName) return configured.displayName;
  return instanceId;
}

function readReasoningEffort(selection: ModelSelection): string | undefined {
  const options = selection.options as Readonly<Record<string, unknown>> | undefined;
  if (!options) return undefined;
  for (const key of ["reasoningEffort", "effort", "thinkingLevel"]) {
    const val = options[key];
    if (typeof val === "string" && val.trim().length > 0) return val.trim();
  }
  return undefined;
}

function summarizeModel(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
  settings: ServerSettings | null,
) {
  const effort = readReasoningEffort(selection);
  return {
    providerInstanceId: selection.instanceId,
    providerLabel: resolveProviderLabel(selection.instanceId, providers, settings),
    model: selection.model,
    ...(effort ? { reasoningEffort: effort } : {}),
  };
}

function summarizeCoordinator(
  shell: OrchestrationV2ThreadShell,
  providers: ReadonlyArray<ServerProvider>,
  settings: ServerSettings | null,
) {
  const mode = shell.coordinatorMode ?? null;
  const strategy = resolveThreadCoordinatorStrategy(mode);
  const enabled = mode?.enabled === true && strategy !== "off";
  const templateId = mode?.templateId ?? settings?.defaultCoordinatorRoleTemplateId;
  const review = mode?.reviewSettings ?? settings?.coordinatorReviewDefaults;

  let templateName: string | undefined;
  let tiers:
    | Array<{
        readonly tier: "L0" | "L1" | "L2";
        readonly providerLabel: string;
        readonly model: string;
        readonly source: string;
      }>
    | undefined;

  if (settings) {
    try {
      const resolved = resolveCoordinatorModels({
        settings,
        providers,
        projectId: shell.projectId,
        templateId,
        tierModelOverrides: mode?.tierModelOverrides,
        rootModelSelection: shell.modelSelection,
      });
      templateName = resolved.template.name;
      tiers = (["L0", "L1", "L2"] as const).map((tier) => {
        const entry = resolved.tiers[tier];
        return {
          tier,
          providerLabel: entry.modelSelection
            ? resolveProviderLabel(entry.modelSelection.instanceId, providers, settings)
            : "Unavailable",
          model: entry.modelSelection?.model ?? "unavailable",
          source: entry.source,
        };
      });
    } catch {
      const lookup = resolveCoordinatorRoleTemplate(settings, templateId);
      templateName = lookup.template.name;
    }
  }

  return {
    enabled,
    strategy,
    ...(templateId ? { templateId } : {}),
    ...(templateName ? { templateName } : {}),
    ...(review?.planReview ? { planReview: review.planReview } : {}),
    ...(review?.deliveryReview ? { deliveryReview: review.deliveryReview } : {}),
    ...(tiers ? { tiers } : {}),
  };
}

function summarizeHostDefaults(
  providers: ReadonlyArray<ServerProvider>,
  settings: ServerSettings | null,
) {
  if (!settings) return undefined;
  const defaultTemplate = resolveCoordinatorRoleTemplate(
    settings,
    settings.defaultCoordinatorRoleTemplateId,
  ).template;
  return {
    ...(settings.defaultModelSelection
      ? { defaultModel: summarizeModel(settings.defaultModelSelection, providers, settings) }
      : {}),
    defaultCoordinatorTemplateName: defaultTemplate.name,
    defaultRuntimeMode: settings.defaultRuntimeMode,
  };
}

function computeApprovalVersion(requestIds: ReadonlyArray<string>): number {
  if (requestIds.length === 0) return 0;
  let hash = 5381;
  for (const id of requestIds) {
    for (let i = 0; i < id.length; i += 1) {
      hash = ((hash << 5) + hash + id.charCodeAt(i)) | 0;
    }
  }
  return 1 + (Math.abs(hash) % 999_999);
}

function shellRow(
  t: OrchestrationV2ThreadShell,
  providers: ReadonlyArray<ServerProvider>,
  settings: ServerSettings | null,
) {
  return {
    id: t.id,
    projectId: t.projectId,
    title: t.title,
    running: t.activeRunId !== null,
    model: summarizeModel(t.modelSelection, providers, settings),
    coordinator: summarizeCoordinator(t, providers, settings),
    runtimeMode: t.runtimeMode,
    interactionMode: t.interactionMode,
  };
}

function remoteMessage(message: OrchestrationV2ConversationMessage) {
  return {
    id: message.id,
    role: message.role,
    text: message.text,
    attachments: message.attachments.map((a) => ({
      id: JSON.stringify([message.threadId, message.id, a.id]),
      name: a.name,
      mimeType: a.mimeType,
    })),
  };
}

function pendingCards(projection: OrchestrationV2ThreadProjection) {
  const pending = new Set(
    projection.runtimeRequests.filter((r) => r.status === "pending").map((r) => r.id),
  );
  return projection.turnItems.flatMap<{
    id: string;
    kind: "question" | "approval";
    text: string;
    questions?: { id: string; text: string; options: string[] }[];
  }>((item) => {
    if (item.type === "user_input_request" && pending.has(item.requestId)) {
      return [
        {
          id: item.requestId,
          kind: "question",
          text: item.questions[0]?.header ?? "Question",
          questions: item.questions.map((q) => ({
            id: q.id,
            text: q.question,
            options: q.options.map((o) => o.value ?? o.label),
          })),
        },
      ];
    }
    if (
      item.type === "approval_request" &&
      item.requestKind === "file-read" &&
      pending.has(item.requestId)
    ) {
      return [
        {
          id: item.requestId,
          kind: "approval",
          text: item.prompt ?? item.reason ?? "Allow this file read?",
        },
      ];
    }
    return [];
  });
}

/** The paired surface only sees conversation data and cannot supply a native command or runtime mode. */
export function makeRemoteOrchestration(
  orchestrator: OrchestratorV2Shape,
  events: OrchestrationEventStore["Service"],
  projects: ProjectStoreV2["Service"],
  attachmentsDir: string,
  hostInfo?: () => Promise<{
    readonly environmentId: string;
    readonly label: string;
    readonly serverVersion?: string;
  }>,
  extras?: RemoteOrchestrationExtras,
) {
  const dispatch = async (
    op: string,
    input: unknown,
    context: { deviceId?: string; signal: AbortSignal },
  ) => {
    const params = record(input);
    const after = sequence(params.afterSequence);
    const run = <A, E>(task: Effect.Effect<A, E>) =>
      Effect.runPromise(task, { signal: context.signal });
    const loadRuntimeMeta = async () => {
      const [settings, providers] = await Promise.all([
        extras?.getServerSettings
          ? extras.getServerSettings().catch(() => null)
          : Promise.resolve(null),
        extras?.getProviders ? extras.getProviders().catch(() => []) : Promise.resolve([]),
      ]);
      return { settings, providers };
    };
    const loadPendingHostApprovals = async () => {
      if (!extras?.controlPlane) {
        return { hostApprovals: [], approvalVersion: 0 };
      }
      const list = await run(
        extras.controlPlane.approvals.listApprovals().pipe(Effect.orElseSucceed(() => [])),
      );
      const pending = list
        .filter((entry) => entry.status === "pending")
        .map((entry) => ({
          requestId: entry.requestId,
          kind: entry.kind,
          pluginId: entry.pluginId,
          riskLevel: entry.riskLevel,
          reasons: [...entry.reasons],
          summary: entry.summary,
          diffPreview: entry.diffPreview,
          status: entry.status,
          createdAt: entry.createdAt,
          expiresAt: entry.expiresAt,
        }));
      return {
        hostApprovals: pending,
        approvalVersion: computeApprovalVersion(pending.map((entry) => entry.requestId)),
      };
    };
    const replay = async (seq: number) => {
      if (
        after === undefined ||
        after <= 0 ||
        seq - after > 64 ||
        !(await run(canResumeShellFrom(events, after, seq)))
      )
        return undefined;
      return run(
        Stream.runCollect(
          events.readApplicationEvents({ afterSequence: after, throughSequence: seq }),
        ),
      );
    };
    if (op === "hb") {
      const [seq, approvalMeta] = await Promise.all([
        run(events.latestApplicationSequence),
        loadPendingHostApprovals(),
      ]);
      return approvalMeta.approvalVersion > 0 ? { seq, av: approvalMeta.approvalVersion } : { seq };
    }
    if (op === "sync.shell") {
      const [seq, approvalMeta] = await Promise.all([
        run(events.latestApplicationSequence),
        loadPendingHostApprovals(),
      ]);
      const afterAv = sequence(params.afterApprovalVersion);
      if (seq === after && (afterAv === undefined || afterAv === approvalMeta.approvalVersion)) {
        return { seq, unchanged: true };
      }
      const [{ settings, providers }, changed, rows] = await Promise.all([
        loadRuntimeMeta(),
        replay(seq),
        run(projects.listShells()),
      ]);
      const hostDefaults = summarizeHostDefaults(providers, settings);
      const catalog = rows.map((p) => ({ id: p.id, title: p.title }));
      const approvalFields = {
        ...(hostDefaults ? { hostDefaults } : {}),
        ...(approvalMeta.hostApprovals.length > 0 || extras?.controlPlane
          ? {
              hostApprovals: approvalMeta.hostApprovals,
              approvalVersion: approvalMeta.approvalVersion,
            }
          : {}),
      };
      if (changed) {
        const ids = [...new Set(changed.flatMap((e) => ("event" in e ? [e.event.threadId] : [])))];
        const snapshot = ids.length
          ? await run(orchestrator.getShellSnapshot({ threadIds: ids }))
          : undefined;
        const threads = (snapshot?.threads ?? []).map((t) => shellRow(t, providers, settings));
        const present = new Set(threads.map((t) => t.id));
        return {
          seq,
          delta: true,
          projects: catalog,
          threads,
          removedThreadIds: ids.filter((id) => !present.has(id)),
          ...approvalFields,
        };
      }
      const snapshot = await run(orchestrator.getShellSnapshot());
      return {
        seq,
        projects: catalog,
        threads: snapshot.threads.map((t) => shellRow(t, providers, settings)),
        ...approvalFields,
      };
    }

    if (op === "host.approval.respond") {
      if (!extras?.controlPlane) {
        throw new Error("Host approval control plane is unavailable.");
      }
      const requestId = field(params.requestId);
      const decision =
        params.decision === "approve" || params.decision === "reject" ? params.decision : null;
      if (!decision) throw new Error("Invalid approval decision.");
      const note =
        typeof params.note === "string" && params.note.trim().length > 0
          ? field(params.note.trim(), 500)
          : undefined;
      const actorId = context.deviceId ? `remote-device:${context.deviceId}` : "remote-device";
      const resolution = await run(
        extras.controlPlane.resolveApproval({
          requestId,
          decision,
          actor: { kind: "host-client", actorId },
          ...(note ? { note } : {}),
        }),
      );
      const seq = await run(events.latestApplicationSequence);
      return { seq, status: resolution.request.status };
    }

    if (op === "thread.create") {
      const projectId = ProjectId.make(field(params.projectId));
      const rawId = field(params.commandId);
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(rawId))
        throw new Error("Invalid command ID.");
      const commandId = CommandId.make(rawId);
      const shells = await run(projects.listShells());
      const project = shells.find((entry) => entry.id === projectId);
      if (!project) throw new Error("Unknown project.");
      let modelSelection = project.defaultModelSelection;
      if (!modelSelection) {
        const snapshot = await run(orchestrator.getShellSnapshot());
        const existingThread = snapshot.threads.find((entry) => entry.projectId === projectId);
        modelSelection = existingThread?.modelSelection ?? null;
      }
      if (!modelSelection) throw new Error("Project has no default model configured on the host.");
      const threadId = ThreadId.make(`remote-${rawId}`);
      const title =
        typeof params.title === "string" && params.title.trim().length > 0
          ? field(params.title.trim(), 200)
          : "New thread";
      const creationSource = params.source === "web" ? "web" : "mobile";
      const created = await run(
        orchestrator
          .dispatch({
            type: "thread.create",
            commandId,
            threadId,
            projectId,
            title,
            modelSelection,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource,
          })
          .pipe(
            Effect.provideService(DispatchModeLimit, {
              runtimeMode: "approval-required",
              interactionMode: "default",
            }),
            Effect.map((result) => ({ threadId, seq: result.sequence })),
          ),
      );
      return created;
    }

    const threadId = ThreadId.make(field(params.threadId));
    if (op === "sync.thread") {
      if (params.historyCursor) {
        const page = await run(
          orchestrator.getThreadHistoryPage(
            threadId,
            field(params.historyCursor, 2048),
            undefined,
            true,
          ),
        );
        const ids = page.items.flatMap(({ item }) =>
          item.type === "user_message" || item.type === "assistant_message" ? [item.messageId] : [],
        );
        const byId = await run(orchestrator.getMessagesById(threadId, ids));
        return {
          seq: page.snapshotSequence,
          messages: ids.flatMap((id) => {
            const m = byId.get(id);
            return m ? [remoteMessage(m)] : [];
          }),
          historyCursor: page.nextCursor,
        };
      }
      const seq = await run(orchestrator.getThreadEventSequence(threadId));
      if (after === seq) return { seq, unchanged: true };
      const changed = await replay(seq);
      if (changed) {
        const relevant = changed.flatMap((entry) =>
          "event" in entry && entry.event.threadId === threadId ? [entry.event] : [],
        );
        // Rebuild pending cards and presentation order when the timeline itself changes.
        const reset = relevant.some(
          (e) =>
            e.type === "runtime-request.updated" ||
            e.type.startsWith("checkpoint.") ||
            e.type.startsWith("thread.") ||
            (e.type === "turn-item.updated" &&
              ["approval_request", "user_input_request"].includes(e.payload.type)),
        );
        if (!reset) {
          const ids = [
            ...new Set(
              relevant.flatMap((e) => (e.type === "message.updated" ? [e.payload.id] : [])),
            ),
          ];
          const [messages, shell, meta] = await Promise.all([
            ids.length
              ? run(orchestrator.getMessagesById(threadId, ids))
              : new Map<MessageId, OrchestrationV2ConversationMessage>(),
            run(orchestrator.getThreadShell(threadId)),
            loadRuntimeMeta(),
          ]);
          return {
            seq,
            delta: true,
            running: shell?.activeRunId != null,
            messages: [...messages.values()].map(remoteMessage),
            ...(shell
              ? {
                  model: summarizeModel(shell.modelSelection, meta.providers, meta.settings),
                  coordinator: summarizeCoordinator(shell, meta.providers, meta.settings),
                  runtimeMode: shell.runtimeMode,
                  interactionMode: shell.interactionMode,
                }
              : {}),
          };
        }
      }
      const [snapshot, shell, meta] = await Promise.all([
        run(
          orchestrator.getThreadSnapshotWindow(threadId, {
            rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
            userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
          }),
        ),
        run(orchestrator.getThreadShell(threadId)),
        loadRuntimeMeta(),
      ]);
      const bounded = buildBoundedThreadProjection(snapshot);
      return {
        seq,
        running: shell?.activeRunId != null,
        historyCursor: bounded.historyCursor,
        messages: bounded.projection.messages.map(remoteMessage),
        cards: pendingCards(bounded.projection),
        ...(shell
          ? {
              model: summarizeModel(shell.modelSelection, meta.providers, meta.settings),
              coordinator: summarizeCoordinator(shell, meta.providers, meta.settings),
              runtimeMode: shell.runtimeMode,
              interactionMode: shell.interactionMode,
            }
          : {}),
      };
    }

    const rawId = field(params.commandId);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(rawId))
      throw new Error("Invalid command ID.");
    const commandId = CommandId.make(rawId);
    const send = (command: Parameters<OrchestratorV2Shape["dispatch"]>[0]) =>
      run(
        orchestrator.dispatch(command).pipe(
          Effect.provideService(DispatchModeLimit, {
            runtimeMode: "approval-required",
            interactionMode: "default",
          }),
          Effect.map((result) => ({ seq: result.sequence })),
        ),
      );
    if (op === "thread.coordinator.set") {
      if (typeof params.enabled !== "boolean") throw new Error("Invalid coordinator toggle.");
      const [shell, meta] = await Promise.all([
        run(orchestrator.getThreadShell(threadId)),
        loadRuntimeMeta(),
      ]);
      if (!shell) throw new Error("Unknown thread.");
      const prev = shell.coordinatorMode ?? null;
      const nextEnabled = params.enabled;
      const nextStrategy = nextEnabled
        ? prev?.strategy && prev.strategy !== "off"
          ? prev.strategy
          : "auto"
        : "off";
      const nextMode: ThreadCoordinatorMode = {
        ...prev,
        enabled: nextEnabled,
        strategy: nextStrategy,
        source: "user_menu",
        templateId:
          prev?.templateId ??
          meta.settings?.defaultCoordinatorRoleTemplateId ??
          DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      };
      return send({
        type: "thread.coordinator-mode.set",
        commandId,
        threadId,
        coordinatorMode: nextMode,
      });
    }
    if (op === "message.send")
      return send({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: params.source === "web" ? "web" : "mobile",
        commandId,
        threadId,
        messageId: MessageId.make(rawId),
        text: field(params.text, 32768),
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
    if (op !== "approval.respond" && op !== "question.respond")
      throw new Error("Forbidden operation.");
    const requestId = RuntimeRequestId.make(field(params.requestId));
    const { runtimeRequests } = await run(
      orchestrator.getThreadRecords(threadId, ["runtimeRequests"]),
    );
    const request = runtimeRequests.find((r) => r.id === requestId);
    if (
      op === "approval.respond" &&
      request?.kind === "file-read" &&
      (params.decision === "allow" || params.decision === "deny")
    ) {
      return send({
        type: "runtime-request.respond",
        commandId,
        threadId,
        requestId,
        decision: params.decision === "allow" ? "accept" : "decline",
      });
    }
    if (op === "question.respond" && request?.kind === "user_input") {
      const pairs = Object.entries(record(params.answers));
      if (!pairs.length || pairs.length > 32) throw new Error("Invalid answers.");
      const answers = Object.fromEntries(
        pairs.map(([id, value]) => [field(id), field(value, 4096)]),
      );
      return send({ type: "runtime-request.respond", commandId, threadId, requestId, answers });
    }
    throw new Error("Host approval required.");
  };

  async function* stream(input: unknown, context: { signal: AbortSignal }) {
    const params = record(input);
    const threadId = ThreadId.make(field(params.threadId));
    const afterSequence = sequence(params.afterSequence) ?? 0;
    const shell = await Effect.runPromise(orchestrator.getThreadShell(threadId), {
      signal: context.signal,
    });
    if (!shell?.activeRunId) return;
    const source = orchestrator
      .streamStoredEventsFrom({ threadId, afterSequence })
      .pipe(Stream.map((e) => ({ seq: e.sequence })));
    // A cancelled subscription must wake a pending read even if this thread is quiet.
    const reader = Stream.toReadableStream(source).getReader();
    const cancel = () => {
      void reader.cancel().catch(() => {});
    };
    context.signal.addEventListener("abort", cancel, { once: true });
    try {
      while (!context.signal.aborted) {
        const next = await reader.read();
        if (next.done) break;
        yield next.value;
      }
    } finally {
      context.signal.removeEventListener("abort", cancel);
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  async function readMedia(locator: string, context: { signal: AbortSignal }) {
    const parts: unknown = JSON.parse(locator);
    if (!Array.isArray(parts) || parts.length !== 3) throw new Error("Invalid media locator.");
    const threadId = ThreadId.make(field(parts[0]));
    const messageId = MessageId.make(field(parts[1]));
    const attachmentId = field(parts[2]);
    const messages = await Effect.runPromise(orchestrator.getMessagesById(threadId, [messageId]), {
      signal: context.signal,
    });
    const attachment = messages.get(messageId)?.attachments.find((a) => a.id === attachmentId);
    if (!attachment) throw new Error("Unknown attachment.");
    const path = resolveAttachmentPath({ attachment, attachmentsDir });
    if (!path) throw new Error("Invalid attachment path.");
    const stat = await NodeFSP.stat(path);
    if (stat.size > 32 * 1024 * 1024 || !stat.isFile())
      throw new Error("Attachment exceeds the remote size limit.");
    return {
      bytes: await NodeFS.openAsBlob(path),
      mimeType: attachment.mimeType,
      revision: JSON.stringify([attachmentId, stat.size, stat.mtimeMs, stat.ctimeMs]),
    };
  }
  return { dispatch, stream, readMedia, ...(hostInfo ? { hostInfo } : {}) };
}
