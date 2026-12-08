// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off cryptoRandomUUID:off -- Read message-owned attachments, coalesce live remote SSE bursts, and bridge remote host operations.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import {
  CommandId,
  CoordinatorRoleTemplateId,
  DEFAULT_COORDINATOR_REVIEW_SETTINGS,
  DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
  GitRefName,
  IsoDateTime,
  isListedThreadLineage,
  isOlderSettledThreadShell,
  isRuntimeModeAbove,
  MessageId,
  normalizeCoordinatorStrategy,
  ProjectId,
  ProviderInstanceId,
  resolveThreadCoordinatorStrategy,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
  type ChatAttachment,
  type CoordinatorChildRuntimeMode,
  type CoordinatorReviewMode,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadProjection,
  type ProviderInteractionMode,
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
import { htmlRenderFromToolItem } from "@cobyte/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { resolveAttachmentPath, resolveAttachmentPathById } from "../attachmentStore.ts";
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
import type { SecretRequests } from "../secrets/SecretRequests.ts";
import type { PluginControlPlaneService } from "./PluginControlPlane.ts";
import {
  handleFsOps,
  handleGitOps,
  handleRpcCall,
  handleRpcHttp,
  listGitProjectDetails,
  RemoteMediaUploadStore,
  RemoteTerminalManager,
  type TrustedLoopbackTarget,
} from "./RemoteBridgeServices.ts";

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
  readonly secretRequests?: SecretRequests["Service"] | undefined;
  readonly worktreesDir?: string | undefined;
  readonly getServerSettings?: (() => Promise<ServerSettings | null>) | undefined;
  readonly updateServerSettings?:
    | ((patch: Readonly<Record<string, unknown>>) => Promise<ServerSettings | null>)
    | undefined;
  readonly getProviders?: (() => Promise<ReadonlyArray<ServerProvider>>) | undefined;
  readonly getTrustedLoopbackTarget?:
    | (() => Promise<TrustedLoopbackTarget | undefined>)
    | undefined;
  readonly getLoopbackAuthToken?: (() => Promise<string | null>) | undefined;
  readonly invokeRpc?: ((method: string, params: unknown) => Promise<unknown>) | undefined;
  readonly loadNodePty?: (() => typeof import("node-pty") | null) | undefined;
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
  const snoozedUntilIso = t.snoozedUntil != null ? DateTime.formatIso(t.snoozedUntil) : undefined;
  const snoozedActive =
    t.snoozedUntil != null && DateTime.toEpochMillis(t.snoozedUntil) > Date.now();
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
    ...(t.pinnedAt != null ? { pinned: true } : {}),
    ...(snoozedUntilIso !== undefined
      ? { snoozed: snoozedActive, snoozedUntil: snoozedUntilIso }
      : {}),
    ...(t.settledOverride === "settled" || t.settledAt !== null ? { settled: true } : {}),
    ...(t.branch ? { branch: t.branch } : {}),
    ...(t.worktreePath ? { worktreePath: t.worktreePath } : {}),
    ...(t.pendingRuntimeRequest !== null ? { pendingApprovalCount: 1 } : {}),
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
    createdAtMs: DateTime.toEpochMillis(message.createdAt),
    ...(message.runId ? { turnId: message.runId } : {}),
    attachments: message.attachments.map((a) => ({
      id: JSON.stringify([message.threadId, message.id, a.id]),
      name: a.name,
      mimeType: a.mimeType,
      sizeBytes: a.sizeBytes,
    })),
  };
}

function compactUnknownText(value: unknown, maxChars: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed.slice(0, maxChars) : undefined;
  }
  try {
    const serialized = JSON.stringify(value);
    return serialized ? serialized.slice(0, maxChars) : undefined;
  } catch {
    return undefined;
  }
}

async function readBoundedHtmlRender(
  attachmentsDir: string,
  attachmentId: string,
): Promise<string> {
  const path = resolveAttachmentPathById({ attachmentsDir, attachmentId });
  if (!path) return "";
  try {
    const stat = await NodeFSP.stat(path);
    if (!stat.isFile() || stat.size > 512 * 1024) return "";
    const content = await NodeFSP.readFile(path, "utf8");
    return content.slice(0, 256 * 1024);
  } catch {
    return "";
  }
}

async function projectRemoteTurnItems(
  projection: OrchestrationV2ThreadProjection,
  attachmentsDir: string,
) {
  const out: Array<Record<string, unknown>> = [];
  for (const item of projection.turnItems) {
    const turnId = item.runId ?? item.providerTurnId ?? undefined;
    const durationMs =
      item.startedAt !== null && item.completedAt !== null
        ? Math.max(
            0,
            DateTime.toEpochMillis(item.completedAt) - DateTime.toEpochMillis(item.startedAt),
          )
        : undefined;

    if (item.type === "command_execution") {
      out.push({
        id: item.id,
        ...(turnId ? { turnId } : {}),
        kind: "tool_call",
        title: item.title ?? "Command",
        toolName: "command_execution",
        status: item.status,
        summary: item.input.slice(0, 240),
        detail: (item.output ?? item.input).slice(0, 8192),
        ...(durationMs !== undefined ? { durationMs } : {}),
      });
      continue;
    }
    if (item.type === "file_change") {
      const counts =
        item.additions !== undefined || item.deletions !== undefined
          ? ` (+${item.additions ?? 0}/-${item.deletions ?? 0})`
          : "";
      out.push({
        id: item.id,
        ...(turnId ? { turnId } : {}),
        kind: "tool_call",
        title: item.title ?? item.fileName,
        toolName: "file_change",
        status: item.status,
        summary: `${item.fileName}${counts}`,
        filePath: item.fileName,
        ...(item.diffStr ? { diffPreview: item.diffStr.slice(0, 8192) } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      });
      continue;
    }
    if (item.type === "file_search") {
      const detail = item.results
        ? item.results
            .slice(0, 30)
            .map((r) => `${r.fileName}${r.line !== undefined ? `:${r.line}` : ""}`)
            .join("\n")
        : undefined;
      out.push({
        id: item.id,
        ...(turnId ? { turnId } : {}),
        kind: "tool_call",
        title: item.title ?? "File search",
        toolName: "file_search",
        status: item.status,
        summary: item.pattern ?? `${item.results?.length ?? 0} matches`,
        ...(detail ? { detail } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      });
      continue;
    }
    if (item.type === "web_search") {
      const detail = item.results
        ? item.results
            .slice(0, 10)
            .map((r) => `${r.title ?? ""} ${r.url ?? ""}`.trim())
            .filter((line) => line.length > 0)
            .join("\n")
        : undefined;
      out.push({
        id: item.id,
        ...(turnId ? { turnId } : {}),
        kind: "tool_call",
        title: item.title ?? "Web search",
        toolName: "web_search",
        status: item.status,
        summary: item.patterns?.join(", ") ?? `${item.results?.length ?? 0} results`,
        ...(detail ? { detail } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      });
      continue;
    }
    if (item.type === "dynamic_tool") {
      const htmlRef = htmlRenderFromToolItem(item);
      if (htmlRef) {
        const html = await readBoundedHtmlRender(attachmentsDir, htmlRef.attachmentId);
        out.push({
          id: item.id,
          ...(turnId ? { turnId } : {}),
          kind: "html_render",
          title: htmlRef.title,
          html,
        });
        continue;
      }
      if (
        item.toolName === "html_render" &&
        typeof item.input === "object" &&
        item.input !== null &&
        typeof (item.input as Record<string, unknown>).html === "string"
      ) {
        const inp = item.input as Record<string, unknown>;
        out.push({
          id: item.id,
          ...(turnId ? { turnId } : {}),
          kind: "html_render",
          title: typeof inp.title === "string" && inp.title.trim() ? inp.title.trim() : "HTML",
          html: (inp.html as string).slice(0, 256 * 1024),
        });
        continue;
      }
      const summary = compactUnknownText(item.input, 240);
      const detail = compactUnknownText(item.output ?? item.input, 8192);
      out.push({
        id: item.id,
        ...(turnId ? { turnId } : {}),
        kind: "tool_call",
        title: item.title ?? item.toolName ?? "Tool",
        toolName: item.toolName ?? "tool",
        status: item.status,
        ...(summary ? { summary } : {}),
        ...(detail ? { detail } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      });
      continue;
    }
    if (item.type === "reasoning") {
      out.push({
        id: item.id,
        ...(turnId ? { turnId } : {}),
        kind: "reasoning",
        title: item.title ?? "Reasoning",
        detail: item.text.slice(0, 8192),
        status: item.status,
      });
      continue;
    }
    if (item.type === "todo_list") {
      out.push({
        id: item.id,
        ...(turnId ? { turnId } : {}),
        kind: "task_list",
        title: item.title ?? "Tasks",
        status: item.status,
        steps: item.steps.map((step) => ({
          id: step.id,
          text: step.text,
          status: step.status,
        })),
      });
      continue;
    }
    if (item.type === "checkpoint") {
      const count = item.filesTotal?.count ?? item.files.length;
      const additions =
        item.filesTotal?.additions ?? item.files.reduce((sum, f) => sum + f.additions, 0);
      const deletions =
        item.filesTotal?.deletions ?? item.files.reduce((sum, f) => sum + f.deletions, 0);
      out.push({
        id: item.id,
        ...(turnId ? { turnId } : {}),
        kind: "checkpoint",
        checkpointId: item.checkpointId,
        title: item.title ?? "Checkpoint",
        summary: `${count} file${count === 1 ? "" : "s"} (+${additions}/-${deletions})`,
        status: item.status,
      });
    }
  }
  return out;
}

function projectQueuedMessages(projection: OrchestrationV2ThreadProjection) {
  const messageById = new Map(projection.messages.map((m) => [m.id, m]));
  return projection.runs
    .filter((r) => r.status === "queued")
    .toSorted((a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal))
    .map((r) => {
      const msg = messageById.get(r.userMessageId);
      return {
        runId: r.id,
        messageId: r.userMessageId,
        text: msg?.text ?? "",
        queuePosition: r.queuePosition ?? r.ordinal,
        createdAtMs: DateTime.toEpochMillis(r.requestedAt),
      };
    });
}

function pendingCards(projection: OrchestrationV2ThreadProjection, includeAllApprovals = false) {
  const pending = new Set(
    projection.runtimeRequests.filter((r) => r.status === "pending").map((r) => r.id),
  );
  const itemsById = new Map(projection.turnItems.map((item) => [item.id, item]));
  const itemsByNode = new Map<string, (typeof projection.turnItems)[number][]>();
  for (const item of projection.turnItems) {
    if (item.nodeId) {
      const bucket = itemsByNode.get(item.nodeId) ?? [];
      bucket.push(item);
      itemsByNode.set(item.nodeId, bucket);
    }
  }
  return projection.turnItems.flatMap<Record<string, unknown>>((item) => {
    if (item.type === "user_input_request" && pending.has(item.requestId)) {
      return [
        {
          id: item.requestId,
          kind: "question",
          text: item.questions[0]?.header ?? "Question",
          questions: item.questions.map((q) => ({
            id: q.id,
            text: q.question,
            question: q.question,
            options: q.options.map((o) => o.value ?? o.label),
            isMultiSelect: q.multiSelect === true,
          })),
        },
      ];
    }
    if (
      item.type === "approval_request" &&
      (includeAllApprovals || item.requestKind === "file-read") &&
      pending.has(item.requestId)
    ) {
      const related = [
        ...(item.parentItemId ? [itemsById.get(item.parentItemId)] : []),
        ...(item.nodeId ? (itemsByNode.get(item.nodeId) ?? []) : []),
      ];
      const cmdItem = related.find((r) => r?.type === "command_execution");
      const fileItem = related.find((r) => r?.type === "file_change");
      const command =
        cmdItem && cmdItem.type === "command_execution"
          ? cmdItem.input
          : item.requestKind === "command"
            ? item.prompt
            : undefined;
      const filePath = fileItem && fileItem.type === "file_change" ? fileItem.fileName : undefined;
      const diffPreview =
        fileItem && fileItem.type === "file_change" && fileItem.diffStr
          ? fileItem.diffStr.slice(0, 4096)
          : undefined;
      return [
        {
          id: item.requestId,
          kind: "approval",
          requestKind: item.requestKind,
          text: item.prompt ?? item.reason ?? "Allow this action?",
          ...(command ? { command } : {}),
          ...(filePath ? { filePath } : {}),
          ...(diffPreview ? { diffPreview } : {}),
        },
      ];
    }
    if (item.type === "secret_request" && item.secretStatus === "pending") {
      const secretFields = item.fields
        ? item.fields.map((f) => ({
            name: f.name,
            label: f.label,
            ...(f.placeholder ? { placeholder: f.placeholder } : {}),
          }))
        : [
            {
              name: "secret",
              label: item.label,
              ...(item.placeholder ? { placeholder: item.placeholder } : {}),
            },
          ];
      return [
        {
          id: item.id,
          kind: "secret",
          text: item.reason || item.label,
          label: item.label,
          ...(item.url ? { url: item.url } : {}),
          secretFields,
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
  const mediaUploads = new RemoteMediaUploadStore({ attachmentsDir });
  const terminalManager = new RemoteTerminalManager(
    extras?.loadNodePty ? { loadNodePty: extras.loadNodePty } : undefined,
  );
  const resolveCommandId = (
    raw: unknown,
    allowGenerated = false,
  ): {
    readonly rawId: string;
    readonly commandId: CommandId;
  } => {
    if (allowGenerated && (raw === undefined || raw === null || raw === "")) {
      const generated = NodeCrypto.randomUUID();
      return { rawId: generated, commandId: CommandId.make(generated) };
    }
    const rawId = field(raw);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(rawId)) {
      throw new RemoteError(400, "Invalid command ID.");
    }
    return { rawId, commandId: CommandId.make(rawId) };
  };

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
      interactionModeLimit: ProviderInteractionMode = "default",
    ): Promise<{ readonly seq: number }> => {
      const refused = await run(Ref.make<DispatchModeRefusal | undefined>(undefined));
      try {
        return await run(
          orchestrator.dispatch(command).pipe(
            Effect.provideService(DispatchModeLimit, {
              runtimeMode: maxRuntimeMode,
              interactionMode: interactionModeLimit,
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
          expiresAtMs: entry.expiresAtMs,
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

    if (op === "media.upload") {
      if (deviceAccess === "read") {
        throw new RemoteError(403, "Read-only device");
      }
      return mediaUploads.handleUpload(params, context.deviceId ?? "remote");
    }

    if (op === "secret.respond") {
      if (deviceAccess === "read") {
        throw new RemoteError(403, "Read-only device");
      }
      if (!extras?.secretRequests) {
        throw new RemoteError(503, "Secret request service is unavailable.");
      }
      const requestId = TurnItemId.make(field(params.requestId));
      const cancelled = params.cancelled === true;
      let targetThreadId: ThreadId | undefined;
      if (typeof params.threadId === "string" && params.threadId.trim().length > 0) {
        targetThreadId = ThreadId.make(field(params.threadId));
      } else {
        const snapshot = await run(orchestrator.getShellSnapshot());
        for (const candidate of snapshot.threads) {
          const recs = await run(
            orchestrator.getThreadRecords(candidate.id, ["turnItems"], {
              turnItemTypes: ["secret_request"],
              messageRoles: [],
            }),
          );
          if (recs.turnItems.some((item) => item.id === requestId)) {
            targetThreadId = candidate.id;
            break;
          }
        }
      }
      if (!targetThreadId) {
        throw new RemoteError(404, "Secret request thread not found.");
      }
      const { turnItems } = await run(
        orchestrator.getThreadRecords(targetThreadId, ["turnItems"], {
          turnItemTypes: ["secret_request"],
          messageRoles: [],
        }),
      );
      const item = turnItems.find((candidate) => candidate.id === requestId);
      if (!item || item.type !== "secret_request") {
        throw new RemoteError(404, "Secret request not found.");
      }
      // Plaintext secret values are forwarded straight to SecretRequests and never logged or audited.
      if (cancelled) {
        await run(
          extras.secretRequests.answer({
            threadId: targetThreadId,
            turnItemId: requestId,
            answer: { type: "decline" },
          }),
        );
      } else {
        const rawValues = record(params.values);
        const sanitized: Record<string, string> = {};
        for (const [k, v] of Object.entries(rawValues)) {
          if (typeof v === "string" && v.trim().length > 0 && v.length <= 16_384) {
            sanitized[k] = TrimmedNonEmptyString.make(v.trim());
          }
        }
        if (item.fields !== undefined) {
          await run(
            extras.secretRequests.answer({
              threadId: targetThreadId,
              turnItemId: requestId,
              answer: { type: "save", values: sanitized },
            }),
          );
        } else {
          const singleSecret = sanitized.secret ?? Object.values(sanitized)[0];
          if (!singleSecret) {
            throw new RemoteError(400, "Secret value required.");
          }
          await run(
            extras.secretRequests.answer({
              threadId: targetThreadId,
              turnItemId: requestId,
              answer: { type: "save", secret: singleSecret },
            }),
          );
        }
      }
      const seq = await run(events.latestApplicationSequence);
      return {
        ok: true,
        requestId,
        threadId: targetThreadId,
        status: cancelled ? "declined" : "saved",
        seq,
      };
    }

    if (op === "project.detail") {
      if (deviceAccess !== "full") {
        throw new RemoteError(403, "Full control access required.");
      }
      const projectId = ProjectId.make(field(params.projectId));
      const projectOpt = await run(projects.getShell(projectId));
      if (Option.isNone(projectOpt)) {
        throw new RemoteError(404, "Unknown project.");
      }
      const project = projectOpt.value;
      const git = await listGitProjectDetails(project.workspaceRoot);
      return {
        projectId: project.id,
        title: project.title,
        workspaceRoot: project.workspaceRoot,
        currentBranch: git.currentBranch,
        branches: git.branches,
        worktrees: git.worktrees,
        scripts: project.scripts.map((s) => ({
          id: s.id,
          name: s.name,
          command: s.command,
          ...(s.icon ? { icon: s.icon } : {}),
        })),
      };
    }

    if (
      op === "terminal.session" ||
      op === "git.ops" ||
      op === "fs.ops" ||
      op === "rpc.call" ||
      op === "rpc.http"
    ) {
      if (deviceAccess !== "full") {
        throw new RemoteError(403, "Full control access required.");
      }
      if (op === "terminal.session") {
        return terminalManager.handle({
          params,
          projects,
          orchestrator,
          worktreesDir: extras?.worktreesDir,
          run,
        });
      }
      if (op === "git.ops") {
        return handleGitOps({
          params,
          projects,
          worktreesDir: extras?.worktreesDir,
          run,
        });
      }
      if (op === "fs.ops") {
        return handleFsOps({
          params,
          projects,
          worktreesDir: extras?.worktreesDir,
          run,
        });
      }
      if (op === "rpc.http") {
        return handleRpcHttp({
          params,
          getTrustedLoopbackTarget: extras?.getTrustedLoopbackTarget,
          getLoopbackAuthToken: extras?.getLoopbackAuthToken,
          signal: context.signal,
        });
      }
      return handleRpcCall(params, {
        orchestrator,
        projects,
        controlPlane: extras?.controlPlane,
        getServerSettings: extras?.getServerSettings,
        updateServerSettings: extras?.updateServerSettings,
        getProviders: extras?.getProviders,
        hostInfo,
        invokeRpc: extras?.invokeRpc,
        run,
      });
    }

    if (op === "thread.create") {
      const { rawId, commandId } = resolveCommandId(params.commandId, true);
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
      if (typeof params.model === "string" && params.model.trim().length > 0) {
        const explicitModel = field(params.model.trim(), 256);
        const explicitInstance =
          typeof params.providerInstanceId === "string" &&
          params.providerInstanceId.trim().length > 0
            ? ProviderInstanceId.make(field(params.providerInstanceId.trim(), 256))
            : (modelSelection?.instanceId ?? meta.providers[0]?.instanceId);
        if (!explicitInstance) {
          throw new RemoteError(400, "Provider instance is required for the requested model.");
        }
        const desc = findReasoningDescriptor(meta.providers, explicitInstance, explicitModel);
        const effort =
          typeof params.reasoningEffort === "string" && params.reasoningEffort.trim().length > 0
            ? field(params.reasoningEffort.trim(), 64)
            : undefined;
        modelSelection = {
          instanceId: explicitInstance,
          model: explicitModel,
          ...(effort ? { options: [{ id: desc?.id ?? "reasoningEffort", value: effort }] } : {}),
        };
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
      const interactionMode: ProviderInteractionMode =
        params.interactionMode === "plan" ? "plan" : "default";
      let branch: string | null =
        typeof params.branch === "string" && params.branch.trim().length > 0
          ? GitRefName.make(field(params.branch.trim(), 200))
          : null;
      let worktreePath: string | null = null;
      if (params.worktreeMode === "worktree" && project) {
        if (deviceAccess !== "full") {
          throw new RemoteError(403, "Creating a worktree requires Full control access.");
        }
        const wtBranch = branch ?? GitRefName.make(`remote-${rawId.slice(0, 8)}`);
        const createdWt = await handleGitOps({
          params: {
            projectId,
            action: "createWorktree",
            branch: wtBranch,
          },
          projects,
          worktreesDir: extras?.worktreesDir,
          run,
        });
        if ("worktreePath" in createdWt && typeof createdWt.worktreePath === "string") {
          worktreePath = TrimmedNonEmptyString.make(createdWt.worktreePath);
          branch = wtBranch;
        }
      }
      const threadId = ThreadId.make(`remote-${rawId}`);
      const title =
        typeof params.title === "string" && params.title.trim().length > 0
          ? field(params.title.trim(), 200)
          : "New thread";
      const creationSource = params.source === "web" ? "web" : "mobile";
      const result = await dispatchWithLimit(
        {
          type: "thread.create",
          commandId,
          threadId,
          projectId,
          title,
          modelSelection,
          runtimeMode: initialRuntimeMode,
          interactionMode,
          branch,
          worktreePath,
          createdBy: "user",
          creationSource,
        },
        interactionMode,
      );
      return {
        threadId,
        projectId,
        title,
        runtimeMode: initialRuntimeMode,
        interactionMode,
        ...(branch ? { branch } : {}),
        ...(worktreePath ? { worktreePath } : {}),
        seq: result.seq,
      };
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
        includeChildren || extras?.controlPlane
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
        // Rebuild pending cards, turn items, and presentation order when structural timeline events land.
        const reset = relevant.some(
          (e) =>
            e.type === "runtime-request.updated" ||
            e.type.startsWith("checkpoint.") ||
            e.type.startsWith("thread.") ||
            (e.type === "turn-item.updated" &&
              [
                "approval_request",
                "user_input_request",
                "secret_request",
                "command_execution",
                "file_change",
                "file_search",
                "web_search",
                "reasoning",
                "todo_list",
                "checkpoint",
                "dynamic_tool",
              ].includes(e.payload.type)),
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
      const [turnItems, childThreads] = await Promise.all([
        projectRemoteTurnItems(bounded.projection, attachmentsDir),
        includeChildren
          ? loadChildShellRows(threadId, meta.providers, meta.settings)
          : Promise.resolve(undefined),
      ]);
      const queuedMessages = projectQueuedMessages(bounded.projection);
      const availableModels = omitCatalog
        ? []
        : summarizeAvailableModels(meta.providers, meta.settings);
      const coordinatorTemplates = omitCatalog ? [] : summarizeCoordinatorTemplates(meta.settings);
      return {
        seq: effectiveSeq,
        deviceAccess,
        running: shell?.activeRunId != null,
        historyCursor: bounded.historyCursor,
        messages: bounded.projection.messages.map(remoteMessage),
        turnItems,
        cards: pendingCards(bounded.projection, deviceAccess === "full"),
        queuedMessages,
        ...(childThreads !== undefined ? { childThreads } : {}),
        ...(childThreads !== undefined ||
        approvalMeta.hostApprovals.length > 0 ||
        extras?.controlPlane
          ? {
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

    if (op === "thread.manage") {
      if (deviceAccess !== "full") {
        throw new RemoteError(403, "Full control access required.");
      }
      const action = field(params.action, 32);
      const { commandId } = resolveCommandId(params.commandId, true);
      let res: { readonly seq: number };
      if (action === "rename") {
        const title = TrimmedNonEmptyString.make(field(params.title, 200).trim());
        res = await dispatchWithLimit({
          type: "thread.metadata.update",
          commandId,
          threadId,
          title,
        });
      } else if (action === "pin") {
        res = await dispatchWithLimit({ type: "thread.pin", commandId, threadId });
      } else if (action === "unpin") {
        res = await dispatchWithLimit({ type: "thread.unpin", commandId, threadId });
      } else if (action === "archive") {
        res = await dispatchWithLimit({ type: "thread.archive", commandId, threadId });
      } else if (action === "unarchive") {
        res = await dispatchWithLimit({ type: "thread.unarchive", commandId, threadId });
      } else if (action === "settle") {
        res = await dispatchWithLimit({ type: "thread.settle", commandId, threadId });
      } else if (action === "unsettle") {
        res = await dispatchWithLimit({
          type: "thread.unsettle",
          commandId,
          threadId,
          reason: "user",
        });
      } else if (action === "snooze") {
        const rawUntil = field(params.snoozedUntil, 64).trim();
        const parsed = Date.parse(rawUntil);
        if (!Number.isFinite(parsed)) {
          throw new RemoteError(400, "Invalid snoozedUntil ISO timestamp.");
        }
        res = await dispatchWithLimit({
          type: "thread.snooze",
          commandId,
          threadId,
          snoozedUntil: IsoDateTime.make(new Date(parsed).toISOString()),
        });
      } else if (action === "unsnooze") {
        res = await dispatchWithLimit({
          type: "thread.unsnooze",
          commandId,
          threadId,
          reason: "user",
        });
      } else if (action === "delete") {
        res = await dispatchWithLimit({ type: "thread.delete", commandId, threadId });
      } else {
        throw new RemoteError(400, `Unsupported thread.manage action: ${action}`);
      }
      return { ok: true, threadId, action, seq: res.seq };
    }

    if (op === "thread.queue") {
      if (deviceAccess !== "full") {
        throw new RemoteError(403, "Full control access required.");
      }
      const action = field(params.action, 32);
      if (action === "list") {
        const records = await run(orchestrator.getThreadRecords(threadId, ["runs", "messages"]));
        const msgMap = new Map(records.messages.map((m) => [m.id, m]));
        const queued = records.runs
          .filter((r) => r.status === "queued")
          .toSorted((a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal))
          .map((r) => {
            const msg = msgMap.get(r.userMessageId);
            return {
              runId: r.id,
              messageId: r.userMessageId,
              text: msg?.text ?? "",
              queuePosition: r.queuePosition ?? r.ordinal,
              createdAtMs: DateTime.toEpochMillis(r.requestedAt),
            };
          });
        return { threadId, queued };
      }
      const { commandId } = resolveCommandId(params.commandId, true);
      const queuedRunId = RunId.make(field(params.queuedRunId));
      if (action === "edit") {
        const text = field(params.text, 32768);
        const res = await dispatchWithLimit({
          type: "queued-run.edit",
          commandId,
          threadId,
          runId: queuedRunId,
          text,
        });
        return { ok: true, threadId, action, seq: res.seq };
      }
      if (action === "cancel") {
        const res = await dispatchWithLimit({
          type: "queued-run.cancel",
          commandId,
          threadId,
          runId: queuedRunId,
        });
        return { ok: true, threadId, action, seq: res.seq };
      }
      if (action === "reorder") {
        const beforeRunId =
          typeof params.beforeRunId === "string" && params.beforeRunId.trim().length > 0
            ? RunId.make(field(params.beforeRunId))
            : null;
        const res = await dispatchWithLimit({
          type: "queued-run.reorder",
          commandId,
          threadId,
          runId: queuedRunId,
          beforeRunId,
        });
        return { ok: true, threadId, action, seq: res.seq };
      }
      if (action === "steer") {
        let targetRunId: RunId | null =
          typeof params.targetRunId === "string" && params.targetRunId.trim().length > 0
            ? RunId.make(field(params.targetRunId))
            : null;
        if (!targetRunId) {
          const shell = await run(orchestrator.getThreadShell(threadId));
          targetRunId = shell?.activeRunId ?? null;
        }
        if (!targetRunId) {
          throw new RemoteError(409, "No active run to steer.");
        }
        const res = await dispatchWithLimit({
          type: "queued-message.promote-to-steer",
          commandId,
          threadId,
          queuedRunId,
          targetRunId,
        });
        return { ok: true, threadId, action, seq: res.seq };
      }
      throw new RemoteError(400, `Unsupported thread.queue action: ${action}`);
    }

    const { rawId, commandId } = resolveCommandId(
      params.commandId,
      op === "approval.respond" && typeof params.eventId === "string",
    );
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
    if (op === "message.send") {
      const attachmentIds = Array.isArray(params.attachmentIds)
        ? params.attachmentIds.filter(
            (id): id is string => typeof id === "string" && id.trim().length > 0,
          )
        : [];
      const attachments: ChatAttachment[] =
        attachmentIds.length > 0 ? await mediaUploads.claimForThread(threadId, attachmentIds) : [];
      const text =
        attachments.length > 0 && (params.text === "" || params.text === undefined)
          ? ""
          : field(params.text, 32768);
      let dispatchMode:
        | { readonly type: "queue_after_active" }
        | { readonly type: "steer_active"; readonly targetRunId: RunId } = {
        type: "queue_after_active",
      };
      if (params.steer === true) {
        const shell = await run(orchestrator.getThreadShell(threadId));
        if (shell?.activeRunId) {
          dispatchMode = { type: "steer_active", targetRunId: shell.activeRunId };
        }
      }
      return send({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: params.source === "web" ? "web" : "mobile",
        commandId,
        threadId,
        messageId: MessageId.make(rawId),
        text,
        attachments,
        dispatchMode,
      });
    }
    if (op !== "approval.respond" && op !== "question.respond")
      throw new RemoteError(400, "Forbidden operation.");
    const requestId = RuntimeRequestId.make(field(params.requestId ?? params.targetId));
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
          reasons: [...entry.reasons],
          summary: entry.summary,
          diffPreview: entry.diffPreview,
          status: entry.status,
          createdAt: entry.createdAt,
          expiresAt: entry.expiresAt,
          expiresAtMs: entry.expiresAtMs,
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
    const incrementalDelta = !isShellWatch && params.deltaMode === "incremental";
    const coalesceMs = isShellWatch ? 60 : 35;
    const familyCache = new Map<string, "self" | "child" | "other">();
    const lastMessageText = new Map<string, string>();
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
        const messageStreaming = new Map<string, boolean>();
        const dirtyChildIds = new Set<ThreadId>();
        let sawRelevant = false;
        let needShellMeta = false;
        let needCards = false;
        let needTurnItems = false;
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
            messageStreaming.set(ev.payload.id, ev.payload.streaming === true);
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
              ["approval_request", "user_input_request", "secret_request"].includes(
                ev.payload.type,
              ))
          ) {
            needCards = true;
            needShellMeta = true;
          } else if (
            ev.type === "turn-item.updated" &&
            [
              "command_execution",
              "file_change",
              "file_search",
              "web_search",
              "reasoning",
              "todo_list",
              "checkpoint",
              "dynamic_tool",
            ].includes(ev.payload.type)
          ) {
            needTurnItems = true;
          } else if (ev.type.startsWith("thread.") || ev.type.startsWith("checkpoint.")) {
            needShellMeta = true;
            if (ev.type.startsWith("checkpoint.")) {
              needTurnItems = true;
            }
          }
        }

        if (!sawRelevant || !targetThreadId) continue;

        if (
          incrementalDelta &&
          !needShellMeta &&
          !needCards &&
          !needTurnItems &&
          dirtyChildIds.size === 0 &&
          messageUpdates.size === 1
        ) {
          const onlyMsg = [...messageUpdates.values()][0]!;
          const isStreaming = messageStreaming.get(onlyMsg.id) === true;
          const prevText = lastMessageText.get(onlyMsg.id);
          const isSuffixAppend =
            isStreaming &&
            ((prevText !== undefined &&
              onlyMsg.text.startsWith(prevText) &&
              onlyMsg.text.length > prevText.length) ||
              (prevText === undefined && onlyMsg.text.length > 0));
          if (isSuffixAppend) {
            const appendText =
              prevText !== undefined ? onlyMsg.text.slice(prevText.length) : onlyMsg.text;
            lastMessageText.set(onlyMsg.id, onlyMsg.text);
            yield {
              kind: "delta" as const,
              threadId: targetThreadId,
              messageId: onlyMsg.id,
              role: onlyMsg.role,
              appendText,
              fullLength: onlyMsg.text.length,
              seq: maxSeq,
            };
            continue;
          }
        }

        for (const msg of messageUpdates.values()) {
          lastMessageText.set(msg.id, msg.text);
        }

        const needWindow = needCards || (incrementalDelta && needTurnItems);
        const needMeta = needShellMeta || needCards || dirtyChildIds.size > 0;
        const [shell, meta, childSnapshot, windowSnapshot, approvalMeta] = await Promise.all([
          needShellMeta ? run(orchestrator.getThreadShell(targetThreadId)) : Promise.resolve(null),
          needMeta ? loadRuntimeMeta() : Promise.resolve({ settings: null, providers: [] }),
          dirtyChildIds.size > 0
            ? run(orchestrator.getShellSnapshot({ threadIds: [...dirtyChildIds] }))
            : Promise.resolve(undefined),
          needWindow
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
        const boundedProjection = windowSnapshot
          ? buildBoundedThreadProjection(windowSnapshot).projection
          : undefined;
        const cards =
          needCards && boundedProjection
            ? pendingCards(boundedProjection, deviceAccess === "full")
            : undefined;
        const turnItems =
          incrementalDelta && needTurnItems && boundedProjection
            ? await projectRemoteTurnItems(boundedProjection, attachmentsDir)
            : undefined;

        const baseFrame = {
          seq: maxSeq,
          ...(resolvedRunning !== undefined ? { running: resolvedRunning } : {}),
          ...(messageUpdates.size > 0 ? { messages: [...messageUpdates.values()] } : {}),
          ...(turnItems !== undefined ? { turnItems } : {}),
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
        yield incrementalDelta
          ? { kind: "snapshot" as const, threadId: targetThreadId, ...baseFrame }
          : baseFrame;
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
  return {
    dispatch,
    stream,
    readMedia,
    dispose: () => terminalManager.dispose(),
    ...(hostInfo ? { hostInfo } : {}),
  };
}
