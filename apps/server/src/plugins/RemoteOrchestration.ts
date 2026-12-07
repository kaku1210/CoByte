// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Read message-owned attachments and coalesce live remote SSE bursts.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import {
  CommandId,
  CoordinatorRoleTemplateId,
  DEFAULT_COORDINATOR_REVIEW_SETTINGS,
  DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
  isListedThreadLineage,
  isOlderSettledThreadShell,
  isRuntimeModeAbove,
  MessageId,
  normalizeCoordinatorStrategy,
  ProjectId,
  ProviderInstanceId,
  resolveThreadCoordinatorStrategy,
  RuntimeRequestId,
  ThreadId,
  type CoordinatorChildRuntimeMode,
  type CoordinatorReviewMode,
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
  hasCoordinatorRoleTemplate,
  resolveCoordinatorModels,
  resolveCoordinatorRoleTemplate,
  resolveCoordinatorRoleTemplates,
  resolveEffectiveCoordinatorChildRuntimeMode,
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
import type { ActiveShellIndexEntry } from "../orchestration-v2/ProjectionStore.ts";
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
const VALID_CHILD_RUNTIME_MODES: ReadonlySet<string> = new Set([
  "inherit",
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);
const VALID_COORDINATOR_REVIEW_MODES: ReadonlySet<string> = new Set([
  "auto",
  "off",
  "single_turn",
  "deep",
]);
const REMOTE_REPLAY_MAX_GAP = 1_000;
const REMOTE_NEWEST_SETTLED_KEPT = 50;
const REMOTE_MAX_IDLE_CHILD_SHELLS = 160;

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

function summarizeCoordinatorTemplates(settings: ServerSettings | null) {
  if (!settings) return [];
  return resolveCoordinatorRoleTemplates(settings).map((template) => ({
    id: template.id,
    name: template.name,
    description: template.description,
    mode: template.mode,
    childRuntimeMode: template.childRuntimeMode ?? "inherit",
  }));
}

function summarizeCoordinator(
  shell: OrchestrationV2ThreadShell,
  providers: ReadonlyArray<ServerProvider>,
  settings: ServerSettings | null,
  options?: { readonly lightweight?: boolean },
) {
  const mode = shell.coordinatorMode ?? null;
  const strategy = resolveThreadCoordinatorStrategy(mode);
  const enabled = mode?.enabled === true && strategy !== "off";
  const templateId = mode?.templateId ?? settings?.defaultCoordinatorRoleTemplateId;
  const review = mode?.reviewSettings ?? settings?.coordinatorReviewDefaults;
  const childRuntimeMode = resolveEffectiveCoordinatorChildRuntimeMode({
    coordinatorMode: mode,
    settings,
  });

  if (options?.lightweight === true && !enabled) {
    return {
      enabled: false,
      strategy: "off" as const,
      ...(templateId ? { templateId } : {}),
      childRuntimeMode,
    };
  }

  let templateName: string | undefined;
  let tiers:
    | Array<{
        readonly tier: "L0" | "L1" | "L2";
        readonly providerLabel: string;
        readonly model: string;
        readonly reasoningEffort?: string;
        readonly source: string;
      }>
    | undefined;

  if (settings) {
    try {
      const resolved = resolveCoordinatorModels({
        settings,
        providers,
        projectId: shell.projectId,
        coordinatorMode: mode,
        templateId,
        tierModelOverrides: mode?.tierModelOverrides,
        rootModelSelection: shell.modelSelection,
      });
      templateName = resolved.template.name;
      tiers = (["L0", "L1", "L2"] as const).map((tier) => {
        const entry = resolved.tiers[tier];
        const effort = entry.modelSelection
          ? readReasoningSelection(entry.modelSelection, providers).effort
          : undefined;
        return {
          tier,
          providerLabel: entry.modelSelection
            ? resolveProviderLabel(entry.modelSelection.instanceId, providers, settings)
            : "Unavailable",
          model: entry.modelSelection?.model ?? "unavailable",
          ...(effort ? { reasoningEffort: effort } : {}),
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
    childRuntimeMode,
    ...(mode?.activeRoute ? { activeRoute: mode.activeRoute } : {}),
    ...(mode?.switchReceipt?.status ? { switchStatus: mode.switchReceipt.status } : {}),
    ...(review?.planReview ? { planReview: review.planReview } : {}),
    ...(review?.deliveryReview ? { deliveryReview: review.deliveryReview } : {}),
    ...(tiers ? { tiers } : {}),
  };
}

function selectRemoteShellThreadIds(
  index: ReadonlyArray<ActiveShellIndexEntry>,
  nowMs: number,
): ReadonlyArray<ThreadId> | undefined {
  if (index.length <= REMOTE_NEWEST_SETTLED_KEPT + REMOTE_MAX_IDLE_CHILD_SHELLS) {
    return undefined;
  }
  const settledTimes: number[] = [];
  for (const entry of index) {
    if (
      isListedThreadLineage(entry.lineage) &&
      entry.settledOverride === "settled" &&
      entry.settledAt !== null
    ) {
      settledTimes.push(DateTime.toEpochMillis(entry.settledAt));
    }
  }
  settledTimes.sort((a, b) => b - a);
  const olderSettledBeforeMs = settledTimes[REMOTE_NEWEST_SETTLED_KEPT - 1];

  const keptTopLevelIds = new Set<string>();
  const selectedIds: ThreadId[] = [];
  const deferredChildEntries: ActiveShellIndexEntry[] = [];

  for (const entry of index) {
    if (isListedThreadLineage(entry.lineage)) {
      const snoozedActive =
        entry.snoozedUntil != null && DateTime.toEpochMillis(entry.snoozedUntil) > nowMs;
      const keepTop =
        olderSettledBeforeMs === undefined ||
        !isOlderSettledThreadShell(entry, olderSettledBeforeMs) ||
        entry.pinnedAt !== null ||
        snoozedActive ||
        entry.mayBeLive ||
        entry.hasRemoteTasks;
      if (keepTop) {
        keptTopLevelIds.add(entry.id);
        selectedIds.push(entry.id);
      }
    } else if (entry.mayBeLive || entry.hasRemoteTasks || entry.lineage.sideChat === true) {
      selectedIds.push(entry.id);
    } else {
      deferredChildEntries.push(entry);
    }
  }

  let idleChildrenKept = 0;
  for (const child of deferredChildEntries) {
    if (idleChildrenKept >= REMOTE_MAX_IDLE_CHILD_SHELLS) break;
    const parentId = child.lineage.parentThreadId;
    if (
      (parentId !== null && keptTopLevelIds.has(parentId)) ||
      keptTopLevelIds.has(child.lineage.rootThreadId)
    ) {
      selectedIds.push(child.id);
      idleChildrenKept += 1;
    }
  }

  return selectedIds.length < index.length ? selectedIds : undefined;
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
    coordinator: summarizeCoordinator(t, providers, settings, { lightweight: true }),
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
        seq - after > REMOTE_REPLAY_MAX_GAP ||
        !(await run(canResumeShellFrom(events, after, seq)))
      )
        return undefined;
      return run(
        Stream.runCollect(
          events.readApplicationEvents({ afterSequence: after, throughSequence: seq }),
        ),
      );
    };
    const loadChildShellRows = async (
      parentId: ThreadId,
      providers: ReadonlyArray<ServerProvider>,
      settings: ServerSettings | null,
    ) => {
      const index = await run(orchestrator.listActiveShellIndex());
      const childIds = index.flatMap((entry) =>
        entry.id !== parentId &&
        !isListedThreadLineage(entry.lineage) &&
        (entry.lineage.parentThreadId === parentId || entry.lineage.rootThreadId === parentId)
          ? [entry.id]
          : [],
      );
      if (childIds.length === 0) return [];
      const snapshot = await run(orchestrator.getShellSnapshot({ threadIds: childIds }));
      return snapshot.threads
        .map((t) => shellRow(t, providers, settings))
        .toSorted((a, b) => b.updatedAtMs - a.updatedAtMs);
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
      const omitCatalog = params.omitCatalog === true;
      const includeCatalog = params.includeCatalog === true;
      const [{ settings, providers }, changed, rows] = await Promise.all([
        loadRuntimeMeta(),
        replay(seq),
        run(projects.listShells()),
      ]);
      const catalog = rows.map((p) => ({ id: p.id, title: p.title }));
      const baseApprovalFields = {
        deviceAccess,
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
        const availableModels = includeCatalog ? summarizeAvailableModels(providers, settings) : [];
        const coordinatorTemplates = includeCatalog ? summarizeCoordinatorTemplates(settings) : [];
        return {
          seq,
          delta: true,
          projects: catalog,
          threads,
          removedThreadIds: ids.filter((id) => !present.has(id)),
          ...baseApprovalFields,
          ...(availableModels.length > 0 ? { availableModels } : {}),
          ...(coordinatorTemplates.length > 0 ? { coordinatorTemplates } : {}),
        };
      }
      const index = await run(orchestrator.listActiveShellIndex());
      const selectedIds = selectRemoteShellThreadIds(
        index,
        DateTime.toEpochMillis(await run(DateTime.now)),
      );
      const snapshot = await run(
        selectedIds
          ? orchestrator.getShellSnapshot({ threadIds: selectedIds })
          : orchestrator.getShellSnapshot(),
      );
      const hostDefaults = summarizeHostDefaults(providers, settings);
      const availableModels = omitCatalog ? [] : summarizeAvailableModels(providers, settings);
      const coordinatorTemplates = omitCatalog ? [] : summarizeCoordinatorTemplates(settings);
      return {
        seq,
        projects: catalog,
        threads: snapshot.threads
          .map((t) => shellRow(t, providers, settings))
          .toSorted((a, b) => b.updatedAtMs - a.updatedAtMs),
        ...baseApprovalFields,
        ...(hostDefaults ? { hostDefaults } : {}),
        ...(availableModels.length > 0 ? { availableModels } : {}),
        ...(coordinatorTemplates.length > 0 ? { coordinatorTemplates } : {}),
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
      const includeChildren = params.includeChildren === true;
      const omitCatalog = params.omitCatalog === true;
      const [threadSeq, globalSeq, approvalMeta] = await Promise.all([
        run(orchestrator.getThreadEventSequence(threadId)),
        includeChildren ? run(events.latestApplicationSequence) : Promise.resolve(0),
        includeChildren
          ? loadPendingHostApprovals()
          : Promise.resolve({ hostApprovals: [], approvalVersion: 0 }),
      ]);
      const effectiveSeq = includeChildren ? Math.max(threadSeq, globalSeq) : threadSeq;
      const afterAv = sequence(params.afterApprovalVersion);
      if (
        after !== undefined &&
        after >= effectiveSeq &&
        (!includeChildren || afterAv === undefined || afterAv === approvalMeta.approvalVersion)
      ) {
        return { seq: Math.max(effectiveSeq, after), unchanged: true };
      }
      if (includeChildren && after !== undefined && after >= threadSeq) {
        const meta = await loadRuntimeMeta();
        const childThreads = await loadChildShellRows(threadId, meta.providers, meta.settings);
        return {
          seq: Math.max(effectiveSeq, after),
          delta: true,
          deviceAccess,
          childThreads,
          hostApprovals: approvalMeta.hostApprovals,
          approvalVersion: approvalMeta.approvalVersion,
        };
      }
      const changed = threadSeq > (after ?? 0) ? await replay(threadSeq) : undefined;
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
          const childThreads = includeChildren
            ? await loadChildShellRows(threadId, meta.providers, meta.settings)
            : undefined;
          return {
            seq: effectiveSeq,
            delta: true,
            deviceAccess,
            running: shell?.activeRunId != null,
            messages: [...messages.values()].map(remoteMessage),
            ...(childThreads !== undefined
              ? {
                  childThreads,
                  hostApprovals: approvalMeta.hostApprovals,
                  approvalVersion: approvalMeta.approvalVersion,
                }
              : {}),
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
      const availableModels = omitCatalog
        ? []
        : summarizeAvailableModels(meta.providers, meta.settings);
      const coordinatorTemplates = omitCatalog ? [] : summarizeCoordinatorTemplates(meta.settings);
      const childThreads = includeChildren
        ? await loadChildShellRows(threadId, meta.providers, meta.settings)
        : undefined;
      return {
        seq: effectiveSeq,
        deviceAccess,
        running: shell?.activeRunId != null,
        historyCursor: bounded.historyCursor,
        messages: bounded.projection.messages.map(remoteMessage),
        cards: pendingCards(bounded.projection, deviceAccess === "full"),
        ...(childThreads !== undefined
          ? {
              childThreads,
              hostApprovals: approvalMeta.hostApprovals,
              approvalVersion: approvalMeta.approvalVersion,
            }
          : {}),
        ...(availableModels.length > 0 ? { availableModels } : {}),
        ...(coordinatorTemplates.length > 0 ? { coordinatorTemplates } : {}),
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
    if (op === "thread.stop") {
      return send({
        type: "thread.stop",
        commandId,
        threadId,
      });
    }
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
          ? normalizeCoordinatorStrategy(
              params.strategy as ThreadCoordinatorMode["strategy"] & string,
            )
          : undefined;
      const prevStrategy = prev?.strategy ? normalizeCoordinatorStrategy(prev.strategy) : undefined;
      const nextStrategy = nextEnabled
        ? requestedStrategy && requestedStrategy !== "off"
          ? requestedStrategy
          : prevStrategy && prevStrategy !== "off"
            ? prevStrategy
            : "auto"
        : "off";

      let nextTemplateId =
        prev?.templateId ??
        meta.settings?.defaultCoordinatorRoleTemplateId ??
        DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID;
      let templateChanged = false;
      if (typeof params.templateId === "string" && params.templateId.trim().length > 0) {
        const candidateId = CoordinatorRoleTemplateId.make(field(params.templateId.trim(), 64));
        if (meta.settings && !hasCoordinatorRoleTemplate(meta.settings, candidateId)) {
          throw new RemoteError(400, `Unknown coordinator role template "${candidateId}".`);
        }
        templateChanged = candidateId !== prev?.templateId;
        nextTemplateId = candidateId;
      }

      let nextChildRuntimeMode = prev?.childRuntimeMode;
      if (
        typeof params.childRuntimeMode === "string" &&
        params.childRuntimeMode.trim().length > 0
      ) {
        if (!VALID_CHILD_RUNTIME_MODES.has(params.childRuntimeMode)) {
          throw new RemoteError(400, "Invalid child runtime permission mode.");
        }
        const candidateMode = params.childRuntimeMode as CoordinatorChildRuntimeMode;
        if (candidateMode !== "inherit") {
          if (isRuntimeModeAbove(candidateMode, maxRuntimeMode)) {
            throw new RemoteError(
              422,
              `Subtask permission mode (${candidateMode}) requires Full control access on the host PC.`,
            );
          }
          if (isRuntimeModeAbove(candidateMode, shell.runtimeMode)) {
            throw new RemoteError(
              422,
              `Subtask permission mode (${candidateMode}) cannot exceed thread permission mode (${shell.runtimeMode}).`,
            );
          }
        }
        nextChildRuntimeMode = candidateMode;
      }

      const planReview =
        typeof params.planReview === "string" &&
        VALID_COORDINATOR_REVIEW_MODES.has(params.planReview)
          ? (params.planReview as CoordinatorReviewMode)
          : undefined;
      const deliveryReview =
        typeof params.deliveryReview === "string" &&
        VALID_COORDINATOR_REVIEW_MODES.has(params.deliveryReview)
          ? (params.deliveryReview as CoordinatorReviewMode)
          : undefined;
      const nextReviewSettings =
        planReview !== undefined || deliveryReview !== undefined
          ? {
              ...(prev?.reviewSettings ??
                meta.settings?.coordinatorReviewDefaults ??
                DEFAULT_COORDINATOR_REVIEW_SETTINGS),
              ...(planReview !== undefined ? { planReview } : {}),
              ...(deliveryReview !== undefined ? { deliveryReview } : {}),
            }
          : prev?.reviewSettings;

      const preferredLocale =
        typeof params.preferredLocale === "string" && params.preferredLocale.trim().length > 0
          ? field(params.preferredLocale.trim(), 32)
          : prev?.preferredLocale;

      const nextMode: ThreadCoordinatorMode = {
        ...prev,
        enabled: nextEnabled,
        strategy: nextStrategy,
        source: "user_menu",
        templateId: nextTemplateId,
        ...(nextChildRuntimeMode !== undefined ? { childRuntimeMode: nextChildRuntimeMode } : {}),
        ...(nextReviewSettings !== undefined ? { reviewSettings: nextReviewSettings } : {}),
        ...(preferredLocale !== undefined ? { preferredLocale } : {}),
      };

      const coordResult = await send({
        type: "thread.coordinator-mode.set",
        commandId,
        threadId,
        coordinatorMode: nextMode,
        ...(preferredLocale !== undefined ? { clientLocale: preferredLocale } : {}),
      });

      // Sync pinned L0 model selection when enabling collaboration or switching templates.
      if (nextEnabled && meta.settings && (prev?.enabled !== true || templateChanged)) {
        try {
          const resolved = resolveCoordinatorModels({
            settings: meta.settings,
            providers: meta.providers,
            projectId: shell.projectId,
            coordinatorMode: nextMode,
            templateId: nextTemplateId,
            tierModelOverrides: nextMode.tierModelOverrides,
            rootModelSelection: shell.modelSelection,
            allowReviewOnly: false,
          });
          const l0 = resolved.tiers.L0;
          if (
            (l0.source === "template_configured" || l0.source === "thread_override") &&
            l0.modelSelection !== null &&
            JSON.stringify(l0.modelSelection) !== JSON.stringify(shell.modelSelection)
          ) {
            const lastHex = rawId.at(-1)!.toLowerCase();
            const toggledHex = lastHex === "0" ? "1" : "0";
            const syncModelCommandId = CommandId.make(`${rawId.slice(0, -1)}${toggledHex}`);
            return await send({
              type: "thread.model-selection.set",
              commandId: syncModelCommandId,
              threadId,
              modelSelection: l0.modelSelection,
            });
          }
        } catch {
          // Keep coordinator toggle applied if optional L0 model resolution fails.
        }
      }
      return coordResult;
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

  async function* stream(
    input: unknown,
    context: { deviceId?: string; access?: RemoteDeviceAccess; signal: AbortSignal },
  ) {
    const params = record(input);
    const rawTarget = field(params.threadId);
    const afterSequence = sequence(params.afterSequence) ?? 0;
    const watch = params.watch === true || rawTarget === "shell";
    const deviceAccess: RemoteDeviceAccess = context.access ?? "chat";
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
          summary: entry.summary,
          status: entry.status,
        }));
      return {
        hostApprovals: pending,
        approvalVersion: computeApprovalVersion(pending.map((entry) => entry.requestId)),
      };
    };

    if (!watch) {
      const threadId = ThreadId.make(rawTarget);
      const shell = await run(orchestrator.getThreadShell(threadId));
      if (!shell?.activeRunId) return;
      const source = orchestrator
        .streamStoredEventsFrom({ threadId, afterSequence })
        .pipe(Stream.map((e) => ({ seq: e.sequence })));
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
      return;
    }

    const source = orchestrator.streamStoredEventsFrom({ afterSequence });
    const reader = Stream.toReadableStream(source).getReader();
    const cancel = () => {
      void reader.cancel().catch(() => {});
    };
    context.signal.addEventListener("abort", cancel, { once: true });

    const isShellWatch = rawTarget === "shell";
    const targetThreadId = isShellWatch ? null : ThreadId.make(rawTarget);
    const coalesceMs = isShellWatch ? 60 : 35;
    const familyCache = new Map<string, "self" | "child" | "other">();
    if (targetThreadId) {
      familyCache.set(targetThreadId, "self");
    }

    const classifyThread = async (candidateId: ThreadId): Promise<"self" | "child" | "other"> => {
      const cached = familyCache.get(candidateId);
      if (cached !== undefined) return cached;
      if (!targetThreadId) return "other";
      const shell = await run(
        orchestrator.getThreadShell(candidateId).pipe(Effect.orElseSucceed(() => null)),
      );
      if (!shell) return "other";
      const role =
        shell.id === targetThreadId
          ? "self"
          : !isListedThreadLineage(shell.lineage) &&
              (shell.lineage.parentThreadId === targetThreadId ||
                shell.lineage.rootThreadId === targetThreadId)
            ? "child"
            : "other";
      familyCache.set(candidateId, role);
      if (familyCache.size > 512) {
        const firstKey = familyCache.keys().next().value;
        if (firstKey !== undefined && firstKey !== targetThreadId) {
          familyCache.delete(firstKey);
        }
      }
      return role;
    };

    try {
      const nextRead = () => reader.read();
      type ReadStep = Awaited<ReturnType<typeof nextRead>>;
      type StoredStreamItem = Exclude<ReadStep, { done: true }>["value"];
      let pendingRead: Promise<ReadStep> | null = nextRead();
      while (!context.signal.aborted) {
        const currentRead: Promise<ReadStep> = pendingRead ?? nextRead();
        pendingRead = null;
        const first: ReadStep = await currentRead;
        if (first.done || context.signal.aborted) break;

        const batch: StoredStreamItem[] = [first.value];
        const deadline = performance.now() + coalesceMs;
        while (!context.signal.aborted && batch.length < 128) {
          const remaining = deadline - performance.now();
          if (remaining <= 0) break;
          if (pendingRead === null) {
            pendingRead = nextRead();
          }
          let timer: ReturnType<typeof setTimeout> | undefined;
          const raced = await Promise.race([
            pendingRead,
            new Promise<"timeout">((resolve) => {
              timer = setTimeout(() => resolve("timeout"), remaining);
            }),
          ]);
          if (timer !== undefined) clearTimeout(timer);
          if (raced === "timeout") break;
          pendingRead = null;
          if (raced.done) break;
          batch.push(raced.value);
        }
        if (context.signal.aborted) break;

        let maxSeq = afterSequence;
        for (const item of batch) {
          if (item.sequence > maxSeq) maxSeq = item.sequence;
        }

        if (isShellWatch) {
          const dirtyIds = [...new Set(batch.map((item) => item.event.threadId))];
          const [snapshot, meta, approvalMeta] = await Promise.all([
            dirtyIds.length > 0
              ? run(orchestrator.getShellSnapshot({ threadIds: dirtyIds }))
              : Promise.resolve(undefined),
            loadRuntimeMeta(),
            loadPendingHostApprovals(),
          ]);
          const threads = (snapshot?.threads ?? [])
            .map((t) => shellRow(t, meta.providers, meta.settings))
            .toSorted((a, b) => b.updatedAtMs - a.updatedAtMs);
          const present = new Set(threads.map((t) => t.id));
          yield {
            seq: maxSeq,
            threads,
            removedThreadIds: dirtyIds.filter((id) => !present.has(id)),
            ...(approvalMeta.hostApprovals.length > 0 || extras?.controlPlane
              ? {
                  hostApprovals: approvalMeta.hostApprovals,
                  approvalVersion: approvalMeta.approvalVersion,
                }
              : {}),
          };
          continue;
        }

        // Thread + child family live push path
        const messageUpdates = new Map<string, ReturnType<typeof remoteMessage>>();
        const dirtyChildIds = new Set<ThreadId>();
        let sawRelevant = false;
        let needShellMeta = false;
        let needCards = false;
        let latestRunRunning: boolean | undefined;

        for (const stored of batch) {
          const ev = stored.event;
          const role = await classifyThread(ev.threadId);
          if (role === "other") continue;
          sawRelevant = true;
          if (role === "child") {
            dirtyChildIds.add(ev.threadId);
            continue;
          }
          if (ev.type === "message.updated") {
            messageUpdates.set(ev.payload.id, remoteMessage(ev.payload));
          } else if (ev.type === "run.updated") {
            const terminal =
              ev.payload.status === "completed" ||
              ev.payload.status === "failed" ||
              ev.payload.status === "cancelled" ||
              ev.payload.status === "interrupted";
            if (terminal) {
              needShellMeta = true;
            } else {
              latestRunRunning = true;
            }
          } else if (
            ev.type === "runtime-request.updated" ||
            (ev.type === "turn-item.updated" &&
              ["approval_request", "user_input_request"].includes(ev.payload.type))
          ) {
            needCards = true;
            needShellMeta = true;
          } else if (ev.type.startsWith("thread.") || ev.type.startsWith("checkpoint.")) {
            needShellMeta = true;
          }
        }

        if (!sawRelevant || !targetThreadId) continue;

        const needMeta = needShellMeta || needCards || dirtyChildIds.size > 0;
        const [shell, meta, childSnapshot, windowSnapshot, approvalMeta] = await Promise.all([
          needShellMeta ? run(orchestrator.getThreadShell(targetThreadId)) : Promise.resolve(null),
          needMeta ? loadRuntimeMeta() : Promise.resolve({ settings: null, providers: [] }),
          dirtyChildIds.size > 0
            ? run(orchestrator.getShellSnapshot({ threadIds: [...dirtyChildIds] }))
            : Promise.resolve(undefined),
          needCards
            ? run(
                orchestrator.getThreadSnapshotWindow(targetThreadId, {
                  rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
                  userTurnLimit: 2,
                }),
              )
            : Promise.resolve(undefined),
          needCards
            ? loadPendingHostApprovals()
            : Promise.resolve({ hostApprovals: undefined, approvalVersion: undefined }),
        ]);

        const resolvedRunning = needShellMeta ? shell?.activeRunId != null : latestRunRunning;
        const childRows = (childSnapshot?.threads ?? [])
          .map((t) => shellRow(t, meta.providers, meta.settings))
          .toSorted((a, b) => b.updatedAtMs - a.updatedAtMs);
        const cards = windowSnapshot
          ? pendingCards(
              buildBoundedThreadProjection(windowSnapshot).projection,
              deviceAccess === "full",
            )
          : undefined;

        yield {
          seq: maxSeq,
          ...(resolvedRunning !== undefined ? { running: resolvedRunning } : {}),
          ...(messageUpdates.size > 0 ? { messages: [...messageUpdates.values()] } : {}),
          ...(cards !== undefined ? { cards } : {}),
          ...(approvalMeta.hostApprovals !== undefined
            ? {
                hostApprovals: approvalMeta.hostApprovals,
                approvalVersion: approvalMeta.approvalVersion,
              }
            : {}),
          ...(childRows.length > 0 ? { threads: childRows } : {}),
          ...(needShellMeta && shell
            ? {
                model: summarizeModel(shell.modelSelection, meta.providers, meta.settings),
                coordinator: summarizeCoordinator(shell, meta.providers, meta.settings),
                runtimeMode: shell.runtimeMode,
                interactionMode: shell.interactionMode,
              }
            : {}),
        };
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
