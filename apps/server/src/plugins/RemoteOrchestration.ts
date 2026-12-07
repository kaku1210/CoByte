// @effect-diagnostics nodeBuiltinImport:off -- Read only message-owned attachments for paired devices.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import {
  CommandId,
  DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
  isListedThreadLineage,
  isRuntimeModeAbove,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  resolveThreadCoordinatorStrategy,
  RuntimeRequestId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadProjection,
  type ProviderOptionSelection,
  type RuntimeMode,
  type SelectProviderOptionDescriptor,
  type ServerProvider,
  type ServerSettings,
  type ThreadCoordinatorMode,
} from "@cobyte/contracts";
import { RemoteError, type RemoteDeviceAccess } from "@cobyte/plugin-remote-gateway";
import {
  resolveCoordinatorModels,
  resolveCoordinatorRoleTemplate,
} from "@cobyte/shared/coordinator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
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

const REASONING_OPTION_KEYS = [
  "thought_level",
  "reasoningEffort",
  "effort",
  "thinkingLevel",
] as const;
const VALID_RUNTIME_MODES: ReadonlySet<string> = new Set([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);
const VALID_COORDINATOR_STRATEGIES: ReadonlySet<string> = new Set([
  "off",
  "auto",
  "model_relay",
  "background_split",
  "split_and_relay",
]);

function findReasoningDescriptor(
  providers: ReadonlyArray<ServerProvider>,
  instanceId: string,
  modelSlug: string,
): SelectProviderOptionDescriptor | undefined {
  const provider = providers.find((p) => p.instanceId === instanceId);
  const model = provider?.models.find((m) => m.slug === modelSlug);
  const descriptors = model?.capabilities?.optionDescriptors;
  if (!descriptors) return undefined;
  return descriptors.find(
    (d): d is SelectProviderOptionDescriptor =>
      d.type === "select" &&
      (d.role === "reasoning" || (REASONING_OPTION_KEYS as readonly string[]).includes(d.id)),
  );
}

function readReasoningSelection(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
): { readonly optionId?: string; readonly effort?: string } {
  const desc = findReasoningDescriptor(providers, selection.instanceId, selection.model);
  const candidateKeys = desc ? [desc.id, ...REASONING_OPTION_KEYS] : [...REASONING_OPTION_KEYS];
  const rawOptions = selection.options as unknown;
  if (Array.isArray(rawOptions)) {
    for (const key of candidateKeys) {
      const hit = (rawOptions as ReadonlyArray<ProviderOptionSelection>).find(
        (entry) =>
          entry.id === key && typeof entry.value === "string" && entry.value.trim().length > 0,
      );
      if (hit && typeof hit.value === "string") {
        return { optionId: hit.id, effort: hit.value.trim() };
      }
    }
  } else if (rawOptions && typeof rawOptions === "object") {
    const rec = rawOptions as Readonly<Record<string, unknown>>;
    for (const key of candidateKeys) {
      const val = rec[key];
      if (typeof val === "string" && val.trim().length > 0) {
        return { optionId: key, effort: val.trim() };
      }
    }
  }
  return desc
    ? { optionId: desc.id, ...(desc.currentValue ? { effort: desc.currentValue } : {}) }
    : {};
}

function summarizeAvailableModels(
  providers: ReadonlyArray<ServerProvider>,
  settings: ServerSettings | null,
) {
  const out: Array<{
    readonly providerInstanceId: string;
    readonly providerLabel: string;
    readonly model: string;
    readonly name: string;
    readonly reasoningOptionId?: string;
    readonly reasoningLabel?: string;
    readonly reasoningOptions?: ReadonlyArray<{ readonly id: string; readonly label: string }>;
    readonly defaultReasoning?: string;
  }> = [];
  for (const provider of providers) {
    if (!provider.enabled || provider.models.length === 0) continue;
    const providerLabel = resolveProviderLabel(provider.instanceId, providers, settings);
    for (const model of provider.models) {
      if (model.isLegacy === true) continue;
      const reasoningDesc = model.capabilities?.optionDescriptors?.find(
        (d): d is SelectProviderOptionDescriptor =>
          d.type === "select" &&
          (d.role === "reasoning" || (REASONING_OPTION_KEYS as readonly string[]).includes(d.id)),
      );
      out.push({
        providerInstanceId: provider.instanceId,
        providerLabel,
        model: model.slug,
        name: model.name,
        ...(reasoningDesc
          ? {
              reasoningOptionId: reasoningDesc.id,
              reasoningLabel: reasoningDesc.label,
              reasoningOptions: reasoningDesc.options.map((o) => ({ id: o.id, label: o.label })),
              ...(reasoningDesc.currentValue
                ? { defaultReasoning: reasoningDesc.currentValue }
                : {}),
            }
          : {}),
      });
    }
  }
  return out;
}

function summarizeModel(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
  settings: ServerSettings | null,
) {
  const { optionId, effort } = readReasoningSelection(selection, providers);
  return {
    providerInstanceId: selection.instanceId,
    providerLabel: resolveProviderLabel(selection.instanceId, providers, settings),
    model: selection.model,
    ...(optionId ? { reasoningOptionId: optionId } : {}),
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
  const rawPreview = t.latestVisibleMessage?.text?.trim().replace(/\s+/gu, " ") ?? "";
  const preview = rawPreview.length > 120 ? `${rawPreview.slice(0, 120)}...` : rawPreview;
  const listed = isListedThreadLineage(t.lineage);
  return {
    id: t.id,
    projectId: t.projectId,
    title: t.title,
    running: t.activeRunId !== null,
    updatedAtMs: DateTime.toEpochMillis(t.updatedAt),
    ...(preview ? { preview } : {}),
    ...(t.lineage.parentThreadId ? { parentThreadId: t.lineage.parentThreadId } : {}),
    ...(t.lineage.rootThreadId !== t.id ? { rootThreadId: t.lineage.rootThreadId } : {}),
    ...(t.lineage.relationshipToParent
      ? { relationshipToParent: t.lineage.relationshipToParent }
      : {}),
    ...(t.lineage.sideChat === true ? { sideChat: true } : {}),
    ...(t.lineage.workflowStep === true ? { workflowStep: true } : {}),
    ...(t.archivedAt !== null ? { archived: true } : {}),
    ...(!listed ? { isChild: true } : {}),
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

function pendingCards(projection: OrchestrationV2ThreadProjection, includeAllApprovals = false) {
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
      (includeAllApprovals || item.requestKind === "file-read") &&
      pending.has(item.requestId)
    ) {
      return [
        {
          id: item.requestId,
          kind: "approval",
          text: item.prompt ?? item.reason ?? "Allow this action?",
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
    context: { deviceId?: string; access?: RemoteDeviceAccess; signal: AbortSignal },
  ) => {
    const params = record(input);
    const after = sequence(params.afterSequence);
    const deviceAccess: RemoteDeviceAccess = context.access ?? "chat";
    const maxRuntimeMode: RuntimeMode =
      deviceAccess === "full" ? "full-access" : "approval-required";
    const run = <A, E>(task: Effect.Effect<A, E>) =>
      Effect.runPromise(task, { signal: context.signal });
    const dispatchWithLimit = async (
      command: Parameters<OrchestratorV2Shape["dispatch"]>[0],
    ): Promise<{ readonly seq: number }> => {
      const refused = await run(Ref.make<DispatchModeRefusal | undefined>(undefined));
      try {
        return await run(
          orchestrator.dispatch(command).pipe(
            Effect.provideService(DispatchModeLimit, {
              runtimeMode: maxRuntimeMode,
              interactionMode: "default",
              refused,
            }),
            Effect.map((result) => ({ seq: result.sequence })),
          ),
        );
      } catch (error) {
        const refusal = await run(Ref.get(refused));
        if (refusal !== undefined) {
          throw new RemoteError(
            422,
            `Thread permission mode (${refusal.runtimeMode}) exceeds this device's access. Grant Full control in CoByte desktop Remote access.`,
          );
        }
        if (error instanceof RemoteError) throw error;
        throw new RemoteError(
          400,
          error instanceof Error && error.message.trim().length > 0
            ? error.message
            : "Remote command failed.",
        );
      }
    };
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
      const availableModels = summarizeAvailableModels(providers, settings);
      const catalog = rows.map((p) => ({ id: p.id, title: p.title }));
      const approvalFields = {
        deviceAccess,
        ...(availableModels.length > 0 ? { availableModels } : {}),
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
        const threads = (snapshot?.threads ?? [])
          .map((t) => shellRow(t, providers, settings))
          .toSorted((a, b) => b.updatedAtMs - a.updatedAtMs);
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
        threads: snapshot.threads
          .map((t) => shellRow(t, providers, settings))
          .toSorted((a, b) => b.updatedAtMs - a.updatedAtMs),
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
      const rawId = field(params.commandId);
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(rawId))
        throw new RemoteError(400, "Invalid command ID.");
      const commandId = CommandId.make(rawId);
      const [shells, meta] = await Promise.all([run(projects.listShells()), loadRuntimeMeta()]);
      let projectId: ProjectId;
      let existingThreads: ReadonlyArray<OrchestrationV2ThreadShell> | undefined;
      let explicitProject = false;
      if (typeof params.projectId === "string" && params.projectId.trim().length > 0) {
        projectId = ProjectId.make(field(params.projectId));
        explicitProject = true;
      } else {
        const snapshot = await run(orchestrator.getShellSnapshot());
        existingThreads = snapshot.threads;
        const validProjectIds = new Set(shells.map((entry) => entry.id));
        const sortedThreads = [...snapshot.threads].toSorted(
          (a, b) => DateTime.toEpochMillis(b.updatedAt) - DateTime.toEpochMillis(a.updatedAt),
        );
        const latestRegisteredThread =
          sortedThreads.find(
            (t) =>
              t.archivedAt === null &&
              isListedThreadLineage(t.lineage) &&
              validProjectIds.has(t.projectId),
          ) ?? sortedThreads.find((t) => validProjectIds.has(t.projectId));
        const fallbackProjectId =
          latestRegisteredThread?.projectId ?? shells[0]?.id ?? sortedThreads[0]?.projectId;
        if (!fallbackProjectId) throw new RemoteError(400, "No project available on the host.");
        projectId = fallbackProjectId;
      }
      const project = shells.find((entry) => entry.id === projectId);
      if (explicitProject && !project) throw new RemoteError(400, "Unknown project.");
      let modelSelection =
        project?.defaultModelSelection ?? meta.settings?.defaultModelSelection ?? null;
      if (!modelSelection) {
        const threads = existingThreads ?? (await run(orchestrator.getShellSnapshot())).threads;
        const existingThread = threads.find((entry) => entry.projectId === projectId);
        modelSelection = existingThread?.modelSelection ?? threads[0]?.modelSelection ?? null;
      }
      if (!modelSelection)
        throw new RemoteError(400, "Project has no default model configured on the host.");
      const requestedMode =
        typeof params.runtimeMode === "string" && VALID_RUNTIME_MODES.has(params.runtimeMode)
          ? (params.runtimeMode as RuntimeMode)
          : undefined;
      if (requestedMode && isRuntimeModeAbove(requestedMode, maxRuntimeMode)) {
        throw new RemoteError(
          422,
          `Requested permission mode (${requestedMode}) requires Full control access on the host PC.`,
        );
      }
      const initialRuntimeMode: RuntimeMode =
        requestedMode ??
        (deviceAccess === "full"
          ? (meta.settings?.defaultRuntimeMode ?? "full-access")
          : "approval-required");
      const threadId = ThreadId.make(`remote-${rawId}`);
      const title =
        typeof params.title === "string" && params.title.trim().length > 0
          ? field(params.title.trim(), 200)
          : "New thread";
      const creationSource = params.source === "web" ? "web" : "mobile";
      const result = await dispatchWithLimit({
        type: "thread.create",
        commandId,
        threadId,
        projectId,
        title,
        modelSelection,
        runtimeMode: initialRuntimeMode,
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource,
      });
      return { threadId, projectId, title, runtimeMode: initialRuntimeMode, seq: result.seq };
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
      const availableModels = summarizeAvailableModels(meta.providers, meta.settings);
      return {
        seq,
        deviceAccess,
        running: shell?.activeRunId != null,
        historyCursor: bounded.historyCursor,
        messages: bounded.projection.messages.map(remoteMessage),
        cards: pendingCards(bounded.projection, deviceAccess === "full"),
        ...(availableModels.length > 0 ? { availableModels } : {}),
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
      throw new RemoteError(400, "Invalid command ID.");
    const commandId = CommandId.make(rawId);
    const send = dispatchWithLimit;
    if (op === "thread.runtime-mode.set") {
      if (typeof params.runtimeMode !== "string" || !VALID_RUNTIME_MODES.has(params.runtimeMode)) {
        throw new RemoteError(400, "Invalid runtime permission mode.");
      }
      const nextRuntimeMode = params.runtimeMode as RuntimeMode;
      if (isRuntimeModeAbove(nextRuntimeMode, maxRuntimeMode)) {
        throw new RemoteError(
          422,
          `Permission mode (${nextRuntimeMode}) requires Full control access on the host PC.`,
        );
      }
      return send({
        type: "thread.runtime-mode.set",
        commandId,
        threadId,
        runtimeMode: nextRuntimeMode,
      });
    }
    if (op === "thread.model.set") {
      const nextModel = field(params.model, 256);
      const [shell, meta] = await Promise.all([
        run(orchestrator.getThreadShell(threadId)),
        loadRuntimeMeta(),
      ]);
      if (!shell) throw new RemoteError(400, "Unknown thread.");
      const nextInstanceId =
        typeof params.providerInstanceId === "string" && params.providerInstanceId.trim().length > 0
          ? ProviderInstanceId.make(field(params.providerInstanceId, 256))
          : shell.modelSelection.instanceId;
      const sameModel =
        nextInstanceId === shell.modelSelection.instanceId &&
        nextModel === shell.modelSelection.model;
      const desc = findReasoningDescriptor(meta.providers, nextInstanceId, nextModel);
      const explicitOptionId =
        typeof params.reasoningOptionId === "string" && params.reasoningOptionId.trim().length > 0
          ? field(params.reasoningOptionId.trim(), 64)
          : undefined;
      const reasoningOptionId = explicitOptionId ?? desc?.id ?? "reasoningEffort";
      const reasoningKeys = new Set<string>([reasoningOptionId, ...REASONING_OPTION_KEYS]);
      const preservedOptions: ProviderOptionSelection[] =
        sameModel && Array.isArray(shell.modelSelection.options)
          ? shell.modelSelection.options.filter((entry) => !reasoningKeys.has(entry.id))
          : [];
      const hasReasoningParam = "reasoningEffort" in params;
      let nextOptions: ProviderOptionSelection[] | undefined =
        preservedOptions.length > 0 ? [...preservedOptions] : undefined;
      if (hasReasoningParam) {
        if (
          typeof params.reasoningEffort === "string" &&
          params.reasoningEffort.trim().length > 0
        ) {
          const effortValue = field(params.reasoningEffort.trim(), 64);
          nextOptions = [
            ...(preservedOptions ?? []),
            { id: reasoningOptionId, value: effortValue },
          ];
        }
      } else if (sameModel) {
        const currentReasoning = readReasoningSelection(shell.modelSelection, meta.providers);
        if (currentReasoning.effort) {
          nextOptions = [
            ...(preservedOptions ?? []),
            { id: currentReasoning.optionId ?? reasoningOptionId, value: currentReasoning.effort },
          ];
        }
      }
      const nextSelection: ModelSelection = {
        instanceId: nextInstanceId,
        model: nextModel,
        ...(nextOptions && nextOptions.length > 0 ? { options: nextOptions } : {}),
      };
      return send({
        type: "thread.model-selection.set",
        commandId,
        threadId,
        modelSelection: nextSelection,
      });
    }
    if (op === "thread.coordinator.set") {
      if (typeof params.enabled !== "boolean")
        throw new RemoteError(400, "Invalid coordinator toggle.");
      const [shell, meta] = await Promise.all([
        run(orchestrator.getThreadShell(threadId)),
        loadRuntimeMeta(),
      ]);
      if (!shell) throw new RemoteError(400, "Unknown thread.");
      const prev = shell.coordinatorMode ?? null;
      const nextEnabled = params.enabled;
      const requestedStrategy =
        typeof params.strategy === "string" && VALID_COORDINATOR_STRATEGIES.has(params.strategy)
          ? (params.strategy as ThreadCoordinatorMode["strategy"])
          : undefined;
      const nextStrategy = nextEnabled
        ? requestedStrategy && requestedStrategy !== "off"
          ? requestedStrategy
          : prev?.strategy && prev.strategy !== "off"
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
      throw new RemoteError(400, "Forbidden operation.");
    const requestId = RuntimeRequestId.make(field(params.requestId));
    const { runtimeRequests } = await run(
      orchestrator.getThreadRecords(threadId, ["runtimeRequests"]),
    );
    const request = runtimeRequests.find((r) => r.id === requestId);
    const approvalAllowed =
      request !== undefined &&
      (deviceAccess === "full" ? request.kind !== "user_input" : request.kind === "file-read");
    if (
      op === "approval.respond" &&
      approvalAllowed &&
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
      if (!pairs.length || pairs.length > 32) throw new RemoteError(400, "Invalid answers.");
      const answers = Object.fromEntries(
        pairs.map(([id, value]) => [field(id), field(value, 4096)]),
      );
      return send({ type: "runtime-request.respond", commandId, threadId, requestId, answers });
    }
    throw new RemoteError(422, "Host approval required for this request.");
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
