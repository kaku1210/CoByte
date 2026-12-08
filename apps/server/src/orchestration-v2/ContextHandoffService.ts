import {
  type ModelSelection,
  type OrchestrationV2AppThread,
  OrchestrationV2ContextHandoff,
  type OrchestrationV2SubtaskSourceAnchor,
  type OrchestrationV2TurnItem,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  type ThreadCoordinatorMode,
  ThreadId,
  TurnItemId,
} from "@cobyte/contracts";
import {
  foldOldToolOutputs,
  formatFoldedTranscriptForSummarizer,
  renderContinuationSummary,
  type ToolOutputFoldingStats,
} from "@cobyte/provider-core/server/externalCompaction";
import type {
  ContinuationSummaryReason,
  SubtaskSummaryGenerationResult,
} from "@cobyte/provider-core/server/textGeneration";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffTokenCapConfig,
  handoffCoverage,
  historicalMessage,
  historyCost,
  renderHistory,
  selectHistory,
} from "@cobyte/provider-core/server/handoffBudget";
import * as IdAllocator from "@cobyte/provider-core/server/IdAllocator";
import {
  resolveExternalCompactionPolicy,
  type ResolvedExternalCompactionPolicy,
} from "@cobyte/shared/externalCompaction";
import { createOrchestrationV2TurnItemVisibility } from "@cobyte/shared/orchestrationV2Timeline";
import { resolveProjectSettings } from "@cobyte/shared/projectSettings";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import {
  findExplicitHighThinkingOption,
  formatExternalCompactionTimeoutDiagnostic,
  withDefaultExternalCompactionReasoningOption,
} from "../textGeneration/TextGenerationPresets.ts";
import { turnItemsSinceContextBoundary } from "./contextBoundary.ts";
import {
  EXTERNAL_COMPACTION_SUMMARY_MESSAGE_KIND,
  shouldUseExternalSummaryForProviderHandoff,
} from "./ExternalCompaction.ts";
import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";
import * as SubtaskSummaryCacheService from "./SubtaskSummaryCacheService.ts";

export class ExternalCompactionSummarizationError extends Schema.TaggedError<ExternalCompactionSummarizationError>()(
  "ExternalCompactionSummarizationError",
  {
    reason: Schema.Literals([
      "missing_model_selection",
      "service_unavailable",
      "empty_history",
      "model_unavailable",
      "timeout",
      "budget_exceeded",
    ]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface ExternalCompactionHandoffResult {
  readonly handoff: OrchestrationV2ContextHandoff;
  readonly estimatedSummaryTokens: number;
  readonly truncated: boolean;
  readonly foldingStats: ToolOutputFoldingStats;
  readonly summarizerModel: ModelSelection;
}

export class ContextHandoffPrepareError extends Schema.TaggedError<ContextHandoffPrepareError>()(
  "ContextHandoffPrepareError",
  {
    threadId: ThreadId,
    targetRunId: RunId,
    fromProviderThreadIds: Schema.Array(ProviderThreadId),
    toProviderThreadId: ProviderThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to prepare context handoff for run ${this.targetRunId} in thread ${this.threadId}.`;
  }
}

export const ContextHandoffServiceV2Error = Schema.Union([ContextHandoffPrepareError]);
export type ContextHandoffServiceV2Error = typeof ContextHandoffServiceV2Error.Type;

export interface ContextHandoffServiceV2Shape {
  readonly prepareLegacyImport: (input: {
    readonly threadId: ThreadId;
    readonly targetRunId: RunId;
    readonly toProviderThreadId: ProviderThreadId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
  readonly prepareForkDelta: (input: {
    readonly sourceThreadId: ThreadId;
    readonly targetThreadId: ThreadId;
    readonly targetRunId: RunId;
    readonly transferId: OrchestrationV2ContextHandoff["transferId"];
    readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
    readonly toProviderThreadId: ProviderThreadId;
    readonly fromProviderInstanceId: ProviderInstanceId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
    readonly deltaItems: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
  readonly prepareProviderHandoff: (input: {
    readonly threadId: ThreadId;
    /** Thread the items came from, when it is not `threadId` (a fork's source). */
    readonly sourceThreadId?: ThreadId;
    readonly threadTitle?: string | undefined;
    readonly projectId?: ProjectId | null | undefined;
    readonly cwd?: string | null | undefined;
    readonly coordinatorMode?:
      | Pick<ThreadCoordinatorMode, "enabled" | "templateId">
      | null
      | undefined;
    readonly isModelRelayReturn?: boolean | undefined;
    readonly earlyConstraintItems?: ReadonlyArray<OrchestrationV2TurnItem> | undefined;
    readonly targetRunId: RunId;
    readonly transferId: OrchestrationV2ContextHandoff["transferId"];
    readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
    readonly toProviderThreadId: ProviderThreadId;
    readonly fromProviderInstanceId: ProviderInstanceId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
    readonly runs?: ReadonlyArray<OrchestrationV2Run>;
    readonly strategy: Extract<
      OrchestrationV2ContextHandoff["strategy"],
      "delta_since_target_last_seen" | "full_thread_summary"
    >;
    readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly additionalContext?: string | undefined;
    readonly summaryTimeoutMs?: number | undefined;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
  /** Folds older tool outputs and summarizes conversation history via an external model into a 4-section continuation handoff. */
  readonly prepareExternalCompactionHandoff: (input: {
    readonly threadId: ThreadId;
    readonly sourceThreadId?: ThreadId;
    readonly threadTitle: string;
    readonly projectId?: ProjectId | null | undefined;
    readonly cwd?: string | null | undefined;
    readonly targetRunId: RunId;
    readonly transferId: OrchestrationV2ContextHandoff["transferId"];
    readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
    readonly toProviderThreadId: ProviderThreadId;
    readonly fromProviderInstanceId: ProviderInstanceId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
    readonly runs?: ReadonlyArray<OrchestrationV2Run>;
    readonly strategy: Extract<
      OrchestrationV2ContextHandoff["strategy"],
      "delta_since_target_last_seen" | "full_thread_summary"
    >;
    readonly reason: ContinuationSummaryReason;
    readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly additionalContext?: string | undefined;
    readonly policy: ResolvedExternalCompactionPolicy;
    /** Optional target delivery byte budget used to fit and preflight the serialized summary before rotating. */
    readonly receivingDeliveryBudgetBytes?: number | undefined;
    readonly timeoutMs?: number | undefined;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<
    ExternalCompactionHandoffResult,
    ExternalCompactionSummarizationError | ContextHandoffServiceV2Error
  >;
  /** Parent activity after the fork point, prepended to a side chat's first provider turn. */
  readonly prepareSideChatContext: (input: {
    readonly threadId: ThreadId;
    readonly parentThreadId: ThreadId;
    readonly targetRunId: RunId;
    readonly transferId: NonNullable<OrchestrationV2ContextHandoff["transferId"]>;
    readonly toProviderThreadId: ProviderThreadId;
    readonly fromProviderInstanceId: ProviderInstanceId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
    readonly parentItems: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
  /** Budgeted semantic summary (with cached LLM generation + MVP skeleton fallback) for a subtask's first turn. */
  readonly prepareSubtaskContext: (input: {
    readonly threadId: ThreadId;
    readonly parentThreadId: ThreadId;
    readonly parentTitle: string;
    readonly parentGoal?: string | null | undefined;
    readonly sourceAnchor?: OrchestrationV2SubtaskSourceAnchor | undefined;
    readonly targetRunId: RunId;
    readonly transferId: NonNullable<OrchestrationV2ContextHandoff["transferId"]>;
    readonly toProviderThreadId: ProviderThreadId;
    readonly fromProviderInstanceId: ProviderInstanceId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
    readonly parentItems: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly createdAt: DateTime.Utc;
    readonly cwd?: string | null | undefined;
    readonly projectId?: ProjectId | null | undefined;
    readonly modelSelection?: ModelSelection | null | undefined;
    readonly summaryTimeoutMs?: number | undefined;
    readonly maxSummaryChars?: number | undefined;
    readonly strategyVersion?: string | undefined;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
  /** Aggregated multi-source merge-back handoff with shared budget and per-source guaranteed floor. */
  readonly prepareMultiMergeBack: (input: {
    readonly targetThreadId: ThreadId;
    readonly targetRunId: RunId;
    readonly transferId: NonNullable<OrchestrationV2ContextHandoff["transferId"]>;
    readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
    readonly toProviderThreadId: ProviderThreadId;
    readonly fromProviderInstanceId: ProviderInstanceId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly sources: ReadonlyArray<{
      readonly sourceThreadId: ThreadId;
      readonly sourceTitle: string;
      readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
      readonly deltaItems: ReadonlyArray<OrchestrationV2TurnItem>;
    }>;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
}

export class ContextHandoffServiceV2 extends Context.Service<
  ContextHandoffServiceV2,
  ContextHandoffServiceV2Shape
>()("cobyte/orchestration-v2/ContextHandoffService/ContextHandoffServiceV2") {}

function compactText(text: string, maxLength = 240): string {
  const compacted = text.replace(/\s+/g, " ").trim();
  if (maxLength <= 0) {
    return "";
  }
  if (compacted.length <= maxLength) {
    return compacted;
  }
  if (maxLength <= 3) {
    const last = compacted.charCodeAt(maxLength - 1);
    return compacted.slice(0, last >= 0xd800 && last <= 0xdbff ? maxLength - 1 : maxLength);
  }
  const end = maxLength - 3;
  const last = compacted.charCodeAt(end - 1);
  return `${compacted.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end)}...`;
}

export function visibleDeltaRunOrdinals(
  projection: { readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal">> },
  items: ReadonlyArray<Pick<OrchestrationV2TurnItem, "runId">>,
): OrchestrationV2ContextHandoff["coveredRunOrdinals"] {
  const ordinalByRunId = new Map(projection.runs.map((run) => [run.id, run.ordinal]));
  let from = Infinity;
  let to = -Infinity;
  for (const item of items) {
    const ordinal = item.runId === null ? undefined : ordinalByRunId.get(item.runId);
    if (ordinal === undefined) continue;
    from = Math.min(from, ordinal);
    to = Math.max(to, ordinal);
  }
  return from === Infinity ? { from: 1, to: 1 } : { from, to };
}

/** Drops rolled-back runs and cancelled queued messages, which are not part of the conversation. */
export function visibleConversationItems(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts">,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlyArray<OrchestrationV2TurnItem> {
  const visible = createOrchestrationV2TurnItemVisibility({
    runs: projection.runs,
    attempts: projection.attempts,
    items,
  });
  return items.filter(visible);
}

type ForkHistorySource = Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "attempts">;

/** Visible rows of `source`'s own runs through `throughRun` since its latest `/clear` boundary. */
const readOwnHistoryItems = Effect.fn("orchestrationV2.contextHandoff.readOwnHistoryItems")(
  function* (
    projectionStore: Pick<ProjectionStoreV2Shape, "getThreadRecords" | "getForkSourceRunIds">,
    source: ForkHistorySource,
    throughRun: Pick<OrchestrationV2Run, "ordinal">,
    fork: OrchestrationV2AppThread,
  ) {
    // Only run-anchored forks snapshot `fork_run_ids_json`; side chats and subtasks do not.
    const inheritedRunIds =
      fork.lineage.sideChat ||
      fork.lineage.relationshipToParent === "subtask" ||
      fork.forkedFrom?.type !== "run"
        ? null
        : new Set(yield* projectionStore.getForkSourceRunIds(fork.id));
    const throughRuns = source.runs
      .filter((run) => run.ordinal <= throughRun.ordinal && (inheritedRunIds?.has(run.id) ?? true))
      .map((run) =>
        run.status === "rolled_back" && inheritedRunIds !== null
          ? {
              ...run,
              status: run.startedAt === null ? ("cancelled" as const) : ("completed" as const),
            }
          : run,
      );
    const { turnItems } = yield* projectionStore.getThreadRecords(source.thread.id, ["turnItems"], {
      turnItemRunIds: [
        ...throughRuns.map((run) => run.id),
        ...(source.thread.historyOrigin === "v1_import" ? [null] : []),
      ],
    });
    const bounded = turnItemsSinceContextBoundary({ runs: throughRuns, turnItems });
    return {
      items: visibleConversationItems(
        { runs: throughRuns, attempts: source.attempts },
        bounded.turnItems,
      ),
      cleared: bounded.boundary > 0,
    };
  },
);

/** History `thread` shows from its fork ancestors, oldest first. Side chats inherit no rows. */
export const readInheritedHandoffItems = Effect.fn(
  "orchestrationV2.contextHandoff.readInheritedHandoffItems",
)(function* (
  projectionStore: Pick<ProjectionStoreV2Shape, "getThreadRecords" | "getForkSourceRunIds">,
  thread: OrchestrationV2AppThread,
) {
  const segments: Array<ReadonlyArray<OrchestrationV2TurnItem>> = [];
  const seen = new Set([thread.id]);
  let current = thread;
  while (
    current.forkedFrom?.type === "run" &&
    current.lineage.sideChat !== true &&
    !seen.has(current.forkedFrom.threadId)
  ) {
    const { threadId, runId } = current.forkedFrom;
    seen.add(threadId);
    const source = yield* projectionStore
      .getThreadRecords(threadId, ["runs", "attempts"])
      .pipe(Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }));
    const forkRun = source?.runs.find((run) => run.id === runId);
    if (source === null || forkRun === undefined) break;
    const own = yield* readOwnHistoryItems(projectionStore, source, forkRun, current);
    segments.unshift(own.items);
    if (own.cleared) break;
    current = source.thread;
  }
  return segments.flat();
});

/** What a portable fork from `throughRun` of `source` carries: inherited rows, then its own. */
export const readForkHistoryItems = Effect.fn(
  "orchestrationV2.contextHandoff.readForkHistoryItems",
)(function* (
  projectionStore: Pick<ProjectionStoreV2Shape, "getThreadRecords" | "getForkSourceRunIds">,
  source: ForkHistorySource,
  throughRun: Pick<OrchestrationV2Run, "ordinal">,
  fork: OrchestrationV2AppThread,
) {
  const own = yield* readOwnHistoryItems(projectionStore, source, throughRun, fork);
  if (own.cleared) return own.items;
  return [...(yield* readInheritedHandoffItems(projectionStore, source.thread)), ...own.items];
});

function summarizeDeltaItem(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "user_message":
      return `- User: ${compactText(item.text)}`;
    case "assistant_message":
      return `- Assistant: ${compactText(item.text)}`;
    case "command_execution":
      return `- Command: ${compactText(item.input)}`;
    case "file_change":
      return `- File change: ${compactText(item.changes?.length ? item.changes.map((change) => change.path).join(", ") : item.fileName)}`;
    case "checkpoint":
      return `- Checkpoint: ${item.files.length} files`;
    case "handoff":
      return `- Handoff: ${compactText(item.summary ?? item.strategy)}`;
    default:
      return null;
  }
}

function makeForkDeltaSummary(input: {
  readonly sourceThreadId: ThreadId;
  readonly targetThreadId: ThreadId;
  readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
  readonly deltaItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): string {
  const itemLines = input.deltaItems.flatMap((item) => {
    const line = summarizeDeltaItem(item);
    return line === null ? [] : [line];
  });
  return [
    "Merge-back context from forked conversation.",
    `Source thread: ${input.sourceThreadId}`,
    `Target thread: ${input.targetThreadId}`,
    `Covered fork runs: ${input.coveredRunOrdinals.from}-${input.coveredRunOrdinals.to}`,
    "",
    "Fork delta:",
    ...(itemLines.length === 0 ? ["- No user-visible delta items."] : itemLines),
  ].join("\n");
}

const MULTI_MERGE_BACK_MAX_CHARS = 12_000;
const MULTI_MERGE_BACK_MAX_CONCLUSION_CHARS = 1_200;
const MULTI_MERGE_BACK_TRAILER_MAX_RESERVE = 1_200;

function buildOmittedSourcesTrailer(
  omittedSourceIds: ReadonlyArray<ThreadId>,
  maxChars: number,
): string {
  const count = omittedSourceIds.length;
  if (count === 0 || maxChars <= 0) return "";
  const prefix = `- Omitted ${count} additional child thread(s) due to shared merge-back budget (recover via cobyte_thread_read({ threadId, view: "activity" })): `;
  const fallback = `- Omitted ${count} additional child thread(s) due to shared merge-back budget (use cobyte_thread_read).`;
  if (prefix.length >= maxChars) {
    return fallback.length <= maxChars ? fallback : compactText(fallback, maxChars);
  }
  const listed: Array<string> = [];
  let used = prefix.length;
  for (let i = 0; i < count; i++) {
    const id = omittedSourceIds[i]!;
    const remainingAfter = count - i - 1;
    const sep = listed.length === 0 ? "" : ", ";
    const moreSuffix = remainingAfter > 0 ? `, ... (+${remainingAfter} more)` : "";
    if (used + sep.length + id.length + moreSuffix.length <= maxChars) {
      listed.push(id);
      used += sep.length + id.length;
    } else {
      break;
    }
  }
  if (listed.length === 0) {
    return fallback.length <= maxChars ? fallback : compactText(fallback, maxChars);
  }
  const unlisted = count - listed.length;
  return unlisted > 0
    ? `${prefix}${listed.join(", ")}, ... (+${unlisted} more)`
    : `${prefix}${listed.join(", ")}`;
}

function makeMultiMergeBackSummary(input: {
  readonly targetThreadId: ThreadId;
  readonly sources: ReadonlyArray<{
    readonly sourceThreadId: ThreadId;
    readonly sourceTitle: string;
    readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
    readonly deltaItems: ReadonlyArray<OrchestrationV2TurnItem>;
  }>;
}): string {
  const header = `Merged context from ${input.sources.length} child threads into ${input.targetThreadId}:`;
  if (input.sources.length === 0) {
    return header.length <= MULTI_MERGE_BACK_MAX_CHARS
      ? header
      : compactText(header, MULTI_MERGE_BACK_MAX_CHARS);
  }

  const omittedMarker = "- Earlier items omitted due to shared merge-back budget.";
  const omittedMarkerCost = 1 + omittedMarker.length;

  const sections = input.sources.map((source) => {
    const allLines = source.deltaItems.flatMap((item) => {
      const line = summarizeDeltaItem(item);
      return line === null ? [] : [line];
    });
    const lastAssistant = source.deltaItems.findLast((item) => item.type === "assistant_message");
    const hasAssistantConclusion = lastAssistant?.type === "assistant_message";
    const floorPrefix = hasAssistantConclusion ? "- Conclusion: " : "";
    const rawFloorBody = hasAssistantConclusion
      ? compactText(lastAssistant.text, MULTI_MERGE_BACK_MAX_CONCLUSION_CHARS)
      : (allLines.at(-1) ?? "- No user-visible delta items.");
    const fullFloorLine = `${floorPrefix}${rawFloorBody}`;
    const extraLines = hasAssistantConclusion
      ? allLines.filter((line) => line !== `- Assistant: ${compactText(lastAssistant.text)}`)
      : allLines.slice(0, -1);
    const titleLine = `### ${compactText(source.sourceTitle, 120)} (${source.sourceThreadId}, runs ${source.coveredRunOrdinals.from}-${source.coveredRunOrdinals.to})`;
    const backRefLine = `Full history: cobyte_thread_read({ threadId: "${source.sourceThreadId}", view: "activity" })`;
    return {
      sourceThreadId: source.sourceThreadId,
      titleLine,
      backRefLine,
      skeletonChars: 3 + titleLine.length + backRefLine.length,
      floorPrefix,
      rawFloorBody,
      fullFloorLine,
      floorLine: null as string | null,
      extraLines,
      keptExtras: [] as Array<string>,
      omitted: false,
      omittedMarkerReserved: false,
    };
  });

  // Step 1: Reserve header + minimal per-source skeletons (title + recovery pointer) first.
  // If too many sources exceed the hard cap even as skeletons, keep the first N sources and
  // append a concise recoverable omission trailer listing omitted source IDs/count.
  const totalAllSkeletons = sections.reduce((sum, section) => sum + section.skeletonChars, 0);
  let includedSections = sections;
  let omittedTrailer = "";

  if (header.length + totalAllSkeletons > MULTI_MERGE_BACK_MAX_CHARS) {
    let chosenN = 0;
    let chosenTrailer = "";
    let prefixSkeletonChars = 0;
    for (let n = 0; n < sections.length; n++) {
      if (n > 0) {
        prefixSkeletonChars += sections[n - 1]!.skeletonChars;
      }
      const remainingForTrailer =
        MULTI_MERGE_BACK_MAX_CHARS - header.length - prefixSkeletonChars - 2;
      if (remainingForTrailer <= 0) break;
      const omittedIds = sections.slice(n).map((section) => section.sourceThreadId);
      const desiredTrailer = buildOmittedSourcesTrailer(
        omittedIds,
        MULTI_MERGE_BACK_TRAILER_MAX_RESERVE,
      );
      const minTrailer = buildOmittedSourcesTrailer(omittedIds, 180);
      if (remainingForTrailer >= desiredTrailer.length) {
        chosenN = n;
        chosenTrailer = desiredTrailer;
      } else if (remainingForTrailer >= minTrailer.length && chosenTrailer === "") {
        chosenN = n;
        chosenTrailer = buildOmittedSourcesTrailer(omittedIds, remainingForTrailer);
      }
    }
    if (chosenTrailer === "") {
      const omittedIds = sections.map((section) => section.sourceThreadId);
      const available = Math.max(0, MULTI_MERGE_BACK_MAX_CHARS - header.length - 2);
      chosenTrailer = buildOmittedSourcesTrailer(omittedIds, available);
    }
    includedSections = sections.slice(0, chosenN);
    omittedTrailer = chosenTrailer;
  }

  const trailerChars = omittedTrailer.length > 0 ? 2 + omittedTrailer.length : 0;
  const skeletonFixedChars =
    header.length +
    includedSections.reduce((sum, section) => sum + section.skeletonChars, 0) +
    trailerChars;
  let remaining = Math.max(0, MULTI_MERGE_BACK_MAX_CHARS - skeletonFixedChars);

  // Step 2: Reserve per-section omission markers up front when doing so still leaves meaningful
  // conclusion budget; otherwise conclusions take priority and markers only use leftover budget.
  const sectionsWithExtras = includedSections.filter((section) => section.extraLines.length > 0);
  const minConclusionReservePerSection = 48;
  const reserveMarkersUpFront =
    sectionsWithExtras.length > 0 &&
    remaining >=
      sectionsWithExtras.length * omittedMarkerCost +
        includedSections.length * minConclusionReservePerSection;
  if (reserveMarkersUpFront) {
    for (const section of sectionsWithExtras) {
      section.omittedMarkerReserved = true;
      remaining -= omittedMarkerCost;
    }
  }

  // Step 3: Allocate remaining budget fairly (max-min water-filling) across included conclusions.
  if (includedSections.length > 0 && remaining > 0) {
    const desiredCosts = includedSections.map((section) => 1 + section.fullFloorLine.length);
    const alloc = new Array<number>(includedSections.length).fill(0);
    let activeIndices = includedSections.map((_, idx) => idx);
    let pool = remaining;
    while (activeIndices.length > 0 && pool > 0) {
      const share = Math.floor(pool / activeIndices.length);
      if (share === 0) {
        for (const idx of activeIndices) {
          if (pool <= 0) break;
          if (alloc[idx]! < desiredCosts[idx]!) {
            alloc[idx]! += 1;
            pool -= 1;
          }
        }
        break;
      }
      const nextActive: Array<number> = [];
      let distributed = 0;
      for (const idx of activeIndices) {
        const need = desiredCosts[idx]! - alloc[idx]!;
        if (need <= share) {
          alloc[idx]! += need;
          distributed += need;
        } else {
          alloc[idx]! += share;
          distributed += share;
          nextActive.push(idx);
        }
      }
      pool -= distributed;
      activeIndices = nextActive;
    }

    for (let idx = 0; idx < includedSections.length; idx++) {
      const section = includedSections[idx]!;
      const budget = alloc[idx]!;
      const minUsableCost = 1 + section.floorPrefix.length + 4;
      if (budget < minUsableCost) continue;
      const maxLineChars = budget - 1;
      const rendered =
        maxLineChars >= section.fullFloorLine.length
          ? section.fullFloorLine
          : `${section.floorPrefix}${compactText(section.rawFloorBody, maxLineChars - section.floorPrefix.length)}`;
      const actualCost = 1 + rendered.length;
      if (actualCost <= remaining) {
        section.floorLine = rendered;
        remaining -= actualCost;
      }
    }
  }

  // Reserve omission markers for any sections with extras that weren't reserved up front.
  if (!reserveMarkersUpFront) {
    for (const section of sectionsWithExtras) {
      if (remaining >= omittedMarkerCost) {
        section.omittedMarkerReserved = true;
        remaining -= omittedMarkerCost;
      }
    }
  }

  // Step 4: Distribute remaining shared budget fairly across extra lines (round-robin, newest first).
  const cursors = includedSections.map((section) => section.extraLines.length - 1);
  let progressed = true;
  while (progressed && remaining > 0) {
    progressed = false;
    for (let index = 0; index < includedSections.length; index++) {
      const section = includedSections[index]!;
      const cursor = cursors[index]!;
      if (cursor < 0) continue;
      const line = section.extraLines[cursor]!;
      const isLastRemainingExtra = cursor === 0;
      const releaseBonus =
        isLastRemainingExtra && section.omittedMarkerReserved ? omittedMarkerCost : 0;
      const netCost = line.length + 1 - releaseBonus;
      if (netCost <= remaining) {
        section.keptExtras.unshift(line);
        remaining -= netCost;
        if (isLastRemainingExtra && section.omittedMarkerReserved) {
          section.omittedMarkerReserved = false;
        }
        cursors[index] = cursor - 1;
        progressed = true;
      } else {
        if (section.omittedMarkerReserved) {
          section.omitted = true;
        }
        cursors[index] = -1;
      }
    }
  }
  for (let index = 0; index < includedSections.length; index++) {
    const section = includedSections[index]!;
    if (cursors[index]! >= 0 && section.omittedMarkerReserved) {
      section.omitted = true;
    }
  }

  const summary = [
    header,
    ...includedSections.flatMap((section) => [
      "",
      section.titleLine,
      ...(section.omitted ? [omittedMarker] : []),
      ...section.keptExtras,
      ...(section.floorLine !== null ? [section.floorLine] : []),
      section.backRefLine,
    ]),
    ...(omittedTrailer.length > 0 ? ["", omittedTrailer] : []),
  ].join("\n");

  return summary.length <= MULTI_MERGE_BACK_MAX_CHARS
    ? summary
    : compactText(summary, MULTI_MERGE_BACK_MAX_CHARS);
}

const SIDE_CHAT_CONTEXT_MAX_CHARS = 8_000;

/** Oldest first; raw parent items are summarized only until the context cap is reached. */
export function makeSideChatContext(input: {
  readonly parentThreadId: ThreadId;
  readonly digest: ReadonlyArray<string | OrchestrationV2TurnItem>;
}): string {
  const framing =
    "You are in a side chat beside the main thread. The main thread may still be running in the same worktree. Answer the user's questions; do not continue or redo the main thread's task.";
  const header = "Main thread activity since this side chat's starting point:";
  const truncated = "- Earlier items truncated.";
  const footer = `Use cobyte_thread_read on thread ${input.parentThreadId} to see the main thread's live state.`;
  const kept: Array<string> = [];
  let omitted = false;
  // The cap covers the whole block, so the fixed lines are reserved before any digest line.
  let remaining =
    SIDE_CHAT_CONTEXT_MAX_CHARS - [framing, "", header, truncated, "", footer].join("\n").length;
  for (let index = input.digest.length - 1; index >= 0; index--) {
    const item = input.digest[index]!;
    const line = typeof item === "string" ? item : summarizeDeltaItem(item);
    if (line === null) continue;
    if (line.length + 1 > remaining) {
      omitted = true;
      break;
    }
    kept.unshift(line);
    remaining -= line.length + 1;
  }
  return [
    framing,
    ...(kept.length === 0 ? [] : ["", header, ...(omitted ? [truncated] : []), ...kept]),
    "",
    footer,
  ].join("\n");
}

/** Side chat and subtask inline contexts are prepended verbatim, never replayed as history. */
export const isSideChatContextHandoff = (handoff: OrchestrationV2ContextHandoff): boolean =>
  handoff.strategy === "manual_context" && handoff.transferId != null;

const SUBTASK_CONTEXT_MAX_CHARS = 8_000;
const SUBTASK_CONTEXT_MIN_MAX_CHARS = 256;
const DEFAULT_SUBTASK_SUMMARY_TIMEOUT_MS = 12_000;
const SUBTASK_SUMMARY_CONVERSATION_EXCERPT_MAX_CHARS = 28_000;
const SUBTASK_SUMMARY_MIN_BODY_CHARS = 160;

type SubtaskSummaryFallbackReason = "timeout" | "model_unavailable" | "budget_exceeded";

interface SubtaskSummaryFallbackNotice {
  readonly reason: SubtaskSummaryFallbackReason;
  readonly detail: string;
}

class SubtaskSummaryFallbackError extends Schema.TaggedError<SubtaskSummaryFallbackError>()(
  "SubtaskSummaryFallbackError",
  {
    reason: Schema.Literals(["timeout", "model_unavailable", "budget_exceeded"]),
    detail: Schema.String,
  },
) {}

function subtaskCutoffParts(input: {
  readonly sourceAnchor?: OrchestrationV2SubtaskSourceAnchor | undefined;
  readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
}): ReadonlyArray<string> {
  return [
    input.sourceAnchor?.sourceRunId ? `run=${input.sourceAnchor.sourceRunId}` : null,
    input.sourceAnchor?.sourceOrdinal !== undefined
      ? `ordinal=${input.sourceAnchor.sourceOrdinal}`
      : input.coveredRunOrdinals.to > 0
        ? `runs=${input.coveredRunOrdinals.from}-${input.coveredRunOrdinals.to}`
        : null,
    input.sourceAnchor?.sourceMessageId ? `message=${input.sourceAnchor.sourceMessageId}` : null,
    input.sourceAnchor?.sourceTurnItemId ? `item=${input.sourceAnchor.sourceTurnItemId}` : null,
  ].filter((part): part is string => part !== null);
}

function buildSubtaskReadBackAnchor(input: {
  readonly parentThreadId: ThreadId;
  readonly sourceAnchor?: OrchestrationV2SubtaskSourceAnchor | undefined;
  readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
  readonly parentItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): string {
  const anchorItemId =
    input.sourceAnchor?.sourceTurnItemId ?? input.parentItems.at(-1)?.id ?? undefined;
  const anchorParts = [
    input.sourceAnchor?.sourceRunId ? `run=${input.sourceAnchor.sourceRunId}` : null,
    input.sourceAnchor?.sourceOrdinal !== undefined
      ? `ordinal=${input.sourceAnchor.sourceOrdinal}`
      : input.coveredRunOrdinals.to > 0
        ? `runs=${input.coveredRunOrdinals.from}-${input.coveredRunOrdinals.to}`
        : null,
    input.sourceAnchor?.sourceMessageId ? `message=${input.sourceAnchor.sourceMessageId}` : null,
    anchorItemId ? `item=${anchorItemId}` : null,
  ].filter((part): part is string => part !== null);
  const anchorSuffix = anchorParts.length > 0 ? ` (cutoff anchor: ${anchorParts.join(", ")})` : "";
  return `Use cobyte_thread_read({ threadId: "${input.parentThreadId}", view: "activity" }) to inspect full parent history or later updates${anchorSuffix}.`;
}

function buildSubtaskBaseMetadataLines(input: {
  readonly parentThreadId: ThreadId;
  readonly parentTitle: string;
  readonly parentGoal?: string | null | undefined;
  readonly sourceAnchor?: OrchestrationV2SubtaskSourceAnchor | undefined;
  readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
}): ReadonlyArray<string> {
  const cutoffParts = subtaskCutoffParts(input);
  return [
    `Parent thread: ${compactText(input.parentTitle, 140)} (${input.parentThreadId})`,
    ...(input.sourceAnchor?.sourceThreadId &&
    input.sourceAnchor.sourceThreadId !== input.parentThreadId
      ? [`Escalated from sibling L1 subtask: ${input.sourceAnchor.sourceThreadId}`]
      : []),
    ...(cutoffParts.length > 0 ? [`Source cutoff: ${cutoffParts.join(", ")}`] : []),
    ...(input.parentGoal && input.parentGoal.trim().length > 0
      ? [`Parent goal: ${compactText(input.parentGoal, 600)}`]
      : []),
    ...(input.sourceAnchor?.excerpt
      ? [`Selected excerpt: ${compactText(input.sourceAnchor.excerpt, 2_000)}`]
      : []),
  ];
}

function formatSubtaskConversationExcerpt(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  maxChars = SUBTASK_SUMMARY_CONVERSATION_EXCERPT_MAX_CHARS,
): string {
  const entries: Array<string> = [];
  for (const item of items) {
    let body: string | null = null;
    switch (item.type) {
      case "user_message":
        body = `User: ${item.text.trim()}`;
        break;
      case "assistant_message":
        body = `Assistant: ${item.text.trim()}`;
        break;
      case "command_execution":
        body = `Command (exit=${item.exitCode ?? "unknown"}): ${compactText(item.input, 400)}`;
        break;
      case "file_change": {
        const paths = item.changes?.length
          ? item.changes.map((change) => `${change.operation}:${change.path}`).join(", ")
          : item.fileName;
        body = `File change: ${compactText(paths, 400)}`;
        break;
      }
      case "checkpoint":
        body = `Checkpoint: ${item.files.length} files`;
        break;
      case "handoff":
        body = `Handoff: ${compactText(item.summary ?? item.strategy, 500)}`;
        break;
      default:
        body = null;
        break;
    }
    if (body === null || body.length === 0) continue;
    entries.push(`[#${item.ordinal} item=${item.id}] ${body}`);
  }
  if (entries.length === 0) return "";

  const truncatedHeader = "[Earlier parent items truncated]";
  const kept: Array<string> = [];
  let omitted = false;
  let remaining = maxChars - truncatedHeader.length - 1;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    if (entry.length + 1 <= remaining) {
      kept.unshift(entry);
      remaining -= entry.length + 1;
      continue;
    }
    if (kept.length === 0 && remaining > 40) {
      kept.unshift(compactText(entry, remaining));
      remaining = 0;
    }
    omitted = true;
    break;
  }
  return [...(omitted ? [truncatedHeader] : []), ...kept].join("\n");
}

function formatSemanticBulletSection(title: string, items: ReadonlyArray<string>): Array<string> {
  const cleaned = items.map((item) => item.trim()).filter((item) => item.length > 0);
  if (cleaned.length === 0) return [];
  return [`${title}:`, ...cleaned.map((item) => `- ${item}`)];
}

function renderSemanticSubtaskContext(input: {
  readonly parentThreadId: ThreadId;
  readonly parentTitle: string;
  readonly parentGoal?: string | null | undefined;
  readonly sourceAnchor?: OrchestrationV2SubtaskSourceAnchor | undefined;
  readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
  readonly parentItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly summary: SubtaskSummaryGenerationResult;
  readonly strategyVersion: string;
  readonly cacheOutcome: SubtaskSummaryCacheService.SubtaskSummaryCacheOutcome;
  readonly modelInstanceId?: ProviderInstanceId | null | undefined;
  readonly modelSlug?: string | null | undefined;
}): string {
  const framing = `You are working in a dedicated subtask branched from parent thread ${input.parentThreadId}. Proceed with the user's instructions for this subtask; coordinate carefully if the parent shares this workspace.`;
  const modelTag =
    input.modelInstanceId && input.modelSlug
      ? `, model=${input.modelInstanceId}/${input.modelSlug}`
      : "";
  const metadataLines = [
    ...buildSubtaskBaseMetadataLines(input),
    `Context summary mode: semantic (${input.strategyVersion}, ${input.cacheOutcome}${modelTag})`,
  ];
  const header = "Parent semantic summary up to source cutoff:";
  const bodyLines: Array<string> = [
    ...(input.summary.goal.trim().length > 0 ? [`Goal: ${input.summary.goal.trim()}`] : []),
    ...(input.summary.summary.trim().length > 0
      ? [`Summary: ${input.summary.summary.trim()}`]
      : []),
    ...formatSemanticBulletSection("Constraints", input.summary.constraints),
    ...formatSemanticBulletSection("Decisions", input.summary.decisions),
    ...formatSemanticBulletSection("Open questions", input.summary.openQuestions),
    ...formatSemanticBulletSection("Key anchors", input.summary.keyAnchors),
  ];
  const footer = buildSubtaskReadBackAnchor(input);
  return [framing, "", ...metadataLines, "", header, ...bodyLines, "", footer].join("\n");
}

/** Budgeted structured skeleton from the parent cutoff, never framed as a read-only side chat. */
function makeSubtaskContext(input: {
  readonly parentThreadId: ThreadId;
  readonly parentTitle: string;
  readonly parentGoal?: string | null | undefined;
  readonly sourceAnchor?: OrchestrationV2SubtaskSourceAnchor | undefined;
  readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
  readonly digest: ReadonlyArray<string | OrchestrationV2TurnItem>;
  readonly parentItems?: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly maxChars?: number | undefined;
  readonly fallback?: SubtaskSummaryFallbackNotice | undefined;
}): string {
  const maxChars = Math.max(
    SUBTASK_CONTEXT_MIN_MAX_CHARS,
    Math.floor(input.maxChars ?? SUBTASK_CONTEXT_MAX_CHARS),
  );
  const framing = `You are working in a dedicated subtask branched from parent thread ${input.parentThreadId}. Proceed with the user's instructions for this subtask; coordinate carefully if the parent shares this workspace.`;
  const fallbackLine =
    input.fallback === undefined
      ? null
      : `Context summary fallback: mvp_skeleton (reason=${input.fallback.reason}: ${compactText(input.fallback.detail, 200)})`;
  const metadataLines = [
    ...buildSubtaskBaseMetadataLines(input),
    ...(fallbackLine === null ? [] : [fallbackLine]),
  ];
  const header = "Parent context up to source cutoff:";
  const truncated = "- Earlier items truncated.";
  const footer = buildSubtaskReadBackAnchor({
    parentThreadId: input.parentThreadId,
    sourceAnchor: input.sourceAnchor,
    coveredRunOrdinals: input.coveredRunOrdinals,
    parentItems:
      input.parentItems ??
      input.digest.filter((entry): entry is OrchestrationV2TurnItem => typeof entry !== "string"),
  });
  const kept: Array<string> = [];
  let omitted = false;
  let remaining =
    maxChars - [framing, "", ...metadataLines, "", header, truncated, "", footer].join("\n").length;
  for (let index = input.digest.length - 1; index >= 0; index--) {
    const item = input.digest[index]!;
    const line = typeof item === "string" ? item : summarizeDeltaItem(item);
    if (line === null) continue;
    if (line.length + 1 > remaining) {
      omitted = true;
      break;
    }
    kept.unshift(line);
    remaining -= line.length + 1;
  }
  const fullRendered = [
    framing,
    "",
    ...metadataLines,
    ...(kept.length === 0 ? [] : ["", header, ...(omitted ? [truncated] : []), ...kept]),
    "",
    footer,
  ].join("\n");
  if (fullRendered.length <= maxChars) {
    return fullRendered;
  }

  // Tight-budget fallback: preserve framing, fallback reason, and cobyte_thread_read anchor within maxChars.
  const compactFraming = `Subtask of parent thread ${input.parentThreadId}.`;
  const essentialFooter =
    footer.length <= maxChars - 80
      ? footer
      : `Use cobyte_thread_read({ threadId: "${input.parentThreadId}", view: "activity" }) to inspect parent history.`;
  const compactFallback =
    input.fallback === undefined
      ? null
      : `Context summary fallback: mvp_skeleton (reason=${input.fallback.reason})`;
  const candidateBase = [
    compactFraming,
    ...(compactFallback === null ? [] : [compactFallback]),
    essentialFooter,
  ].join("\n");
  if (candidateBase.length <= maxChars) {
    return candidateBase;
  }
  return [...(compactFallback === null ? [] : [compactFallback]), essentialFooter]
    .join("\n")
    .slice(0, maxChars);
}

function makeLegacyImportSummary(items: ReadonlyArray<OrchestrationV2TurnItem>): string {
  const sections = items.flatMap((item) => {
    switch (item.type) {
      case "user_message":
        return [{ label: "User", body: item.text }];
      case "assistant_message":
        return [{ label: "Assistant", body: item.text }];
      default:
        return [];
    }
  });
  const header =
    "Imported conversation history from the previous CoByte orchestrator. Use it as context; do not repeat it unless the user asks.";
  const maxChars = 32_000;
  const selected: Array<string> = [];
  let remaining = maxChars - header.length - 2;
  for (const section of sections.toReversed()) {
    if (remaining <= 0) break;
    const fullSection = `${section.label}:\n${section.body}`;
    if (fullSection.length <= remaining) {
      selected.unshift(fullSection);
      remaining -= fullSection.length + 2;
      continue;
    }

    const prefix = `${section.label}:\n... `;
    const bodyBudget = remaining - prefix.length;
    if (bodyBudget <= 0) continue;

    const initialStart = section.body.length - bodyBudget;
    let bodyStart = Math.max(0, initialStart);
    if (
      bodyStart > 0 &&
      !/\s/.test(section.body[bodyStart - 1] ?? "") &&
      !/\s/.test(section.body[bodyStart] ?? "")
    ) {
      const nextWhitespace = section.body.slice(bodyStart).search(/\s/);
      if (nextWhitespace !== -1) {
        bodyStart += nextWhitespace;
      }
    }
    const codeUnitAtStart = section.body.charCodeAt(bodyStart);
    const codeUnitBeforeStart = section.body.charCodeAt(bodyStart - 1);
    if (
      codeUnitAtStart >= 0xdc00 &&
      codeUnitAtStart <= 0xdfff &&
      codeUnitBeforeStart >= 0xd800 &&
      codeUnitBeforeStart <= 0xdbff
    ) {
      bodyStart += 1;
    }
    const bodySuffix = section.body.slice(bodyStart).trimStart();
    if (bodySuffix.length === 0) continue;

    const suffix = `${prefix}${bodySuffix}`;
    selected.unshift(suffix);
    remaining -= suffix.length + 2;
  }
  return [header, ...selected].join("\n\n");
}

const DEFAULT_EXTERNAL_COMPACTION_SUMMARY_TIMEOUT_MS = 60_000;

function mergeUniqueItemsOldestFirst(
  earlyItems: ReadonlyArray<OrchestrationV2TurnItem> | undefined,
  primaryItems: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlyArray<OrchestrationV2TurnItem> {
  if (earlyItems === undefined || earlyItems.length === 0) {
    return primaryItems;
  }
  const seen = new Set<string>();
  const merged: Array<OrchestrationV2TurnItem> = [];
  for (const item of [...earlyItems, ...primaryItems]) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push(item);
  }
  return merged;
}

const makeContextHandoffService = Effect.fn("orchestrationV2.ContextHandoffService.layer")(
  function* () {
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const textGenerationOption = yield* Effect.serviceOption(TextGeneration.TextGeneration);
    const summaryCacheOption = yield* Effect.serviceOption(
      SubtaskSummaryCacheService.SubtaskSummaryCacheService,
    );
    const serverSettingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const tokenCap = yield* handoffTokenCapConfig.pipe(
      Effect.orElseSucceed(() => DEFAULT_HANDOFF_TOKEN_CAP),
    );

    const prepareLegacyImport = Effect.fn("orchestrationV2.contextHandoff.prepareLegacyImport")(
      function* (input: {
        readonly threadId: ThreadId;
        readonly targetRunId: RunId;
        readonly toProviderThreadId: ProviderThreadId;
        readonly toProviderInstanceId: ProviderInstanceId;
        readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
        readonly createdAt: DateTime.Utc;
      }) {
        const handoffId = yield* idAllocator.allocate
          .contextHandoff({
            threadId: input.threadId,
            fromProviderInstanceId: ProviderInstanceId.make("legacy"),
            toProviderInstanceId: input.toProviderInstanceId,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ContextHandoffPrepareError({
                  threadId: input.threadId,
                  targetRunId: input.targetRunId,
                  fromProviderThreadIds: [],
                  toProviderThreadId: input.toProviderThreadId,
                  cause,
                }),
            ),
          );
        const coverage = handoffCoverage({ ...input, coveredRunOrdinals: { from: 1, to: 1 } });
        const selected = selectHistory({
          messages: input.items.flatMap((item) => {
            const message = historicalMessage(item);
            return message === null ? [] : [message];
          }),
          coverage,
          budget: tokenCap,
        });
        return {
          id: handoffId,
          transferId: null,
          threadId: input.threadId,
          targetRunId: input.targetRunId,
          fromProviderThreadIds: [],
          toProviderThreadId: input.toProviderThreadId,
          coveredRunOrdinals: { from: 1, to: 1 },
          strategy: "manual_context",
          status: "ready",
          summaryMessageId: null,
          summaryText: makeLegacyImportSummary(input.items),
          history: {
            messages: selected.messages,
            coverage,
            omittedItems: selected.omittedItems,
            omittedItemIds: selected.omittedItemIds,
          },
          createdByProviderInstanceId: null,
          createdAt: input.createdAt,
          updatedAt: input.createdAt,
        } satisfies OrchestrationV2ContextHandoff;
      },
    );

    const prepareForkDelta = Effect.fn("orchestrationV2.contextHandoff.prepareForkDelta")(
      function* (input: {
        readonly sourceThreadId: ThreadId;
        readonly targetThreadId: ThreadId;
        readonly targetRunId: RunId;
        readonly transferId: OrchestrationV2ContextHandoff["transferId"];
        readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
        readonly toProviderThreadId: ProviderThreadId;
        readonly fromProviderInstanceId: ProviderInstanceId;
        readonly toProviderInstanceId: ProviderInstanceId;
        readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
        readonly deltaItems: ReadonlyArray<OrchestrationV2TurnItem>;
        readonly createdAt: DateTime.Utc;
      }) {
        const handoffId = yield* idAllocator.allocate
          .contextHandoff({
            threadId: input.targetThreadId,
            fromProviderInstanceId: input.fromProviderInstanceId,
            toProviderInstanceId: input.toProviderInstanceId,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ContextHandoffPrepareError({
                  threadId: input.targetThreadId,
                  targetRunId: input.targetRunId,
                  fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
                  toProviderThreadId: input.toProviderThreadId,
                  cause,
                }),
            ),
          );
        const coverage = handoffCoverage({
          threadId: input.sourceThreadId,
          coveredRunOrdinals: input.coveredRunOrdinals,
          items: input.deltaItems,
        });
        const selected = selectHistory({
          messages: input.deltaItems.flatMap((item) => {
            const message = historicalMessage(item);
            return message === null ? [] : [message];
          }),
          coverage,
          budget: tokenCap,
        });
        return {
          id: handoffId,
          transferId: input.transferId,
          threadId: input.targetThreadId,
          targetRunId: input.targetRunId,
          fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
          toProviderThreadId: input.toProviderThreadId,
          coveredRunOrdinals: input.coveredRunOrdinals,
          strategy: "fork_delta_summary",
          status: "ready",
          summaryMessageId: null,
          summaryText: makeForkDeltaSummary(input),
          history: {
            messages: selected.messages,
            coverage,
            omittedItems: selected.omittedItems,
            omittedItemIds: selected.omittedItemIds,
          },
          createdByProviderInstanceId: null,
          createdAt: input.createdAt,
          updatedAt: input.createdAt,
        } satisfies OrchestrationV2ContextHandoff;
      },
    );

    const prepareExternalCompactionHandoff: ContextHandoffServiceV2Shape["prepareExternalCompactionHandoff"] =
      Effect.fn("orchestrationV2.contextHandoff.prepareExternalCompactionHandoff")(
        function* (input) {
          const configuredSummarizerModel = input.policy.modelSelection;
          if (configuredSummarizerModel === null) {
            return yield* new ExternalCompactionSummarizationError({
              reason: "missing_model_selection",
              detail: `External compaction is enabled for '${input.toProviderInstanceId}', but no external compaction model is configured.`,
            });
          }
          if (Option.isNone(textGenerationOption)) {
            return yield* new ExternalCompactionSummarizationError({
              reason: "service_unavailable",
              detail: "Text generation service is unavailable for external compaction.",
            });
          }
          const summarizerDriver = Option.isSome(serverSettingsOption)
            ? yield* serverSettingsOption.value.getSettings.pipe(
                Effect.map(
                  (settings) =>
                    settings.providerInstances[configuredSummarizerModel.instanceId]?.driver,
                ),
                Effect.orElseSucceed(() => undefined),
              )
            : undefined;
          const summarizerModel = withDefaultExternalCompactionReasoningOption(
            configuredSummarizerModel,
            { driverKind: summarizerDriver },
          );
          const folded = foldOldToolOutputs({
            items: input.items,
            runs: input.runs,
            rawToolOutputRecentTurns: input.policy.rawToolOutputRecentTurns,
          });
          const formatted = formatFoldedTranscriptForSummarizer({
            items: folded.items,
            runs: input.runs,
          });
          if (formatted.transcript.trim().length === 0) {
            return yield* new ExternalCompactionSummarizationError({
              reason: "empty_history",
              detail: "No conversation items were available to summarize.",
            });
          }
          const timeoutMs = Math.max(
            1,
            Math.floor(input.timeoutMs ?? DEFAULT_EXTERNAL_COMPACTION_SUMMARY_TIMEOUT_MS),
          );
          const generated = yield* textGenerationOption.value
            .generateContinuationSummary({
              cwd: input.cwd?.trim() || ".",
              threadId: input.sourceThreadId ?? input.threadId,
              threadTitle: input.threadTitle,
              reason: input.reason,
              coveredRunOrdinals: input.coveredRunOrdinals,
              conversationTranscript: formatted.transcript,
              additionalContext: input.additionalContext,
              summaryMaxTokens: input.policy.summaryMaxTokens,
              modelSelection: summarizerModel,
              projectId: input.projectId,
            })
            .pipe(
              Effect.mapError(
                (error) =>
                  new ExternalCompactionSummarizationError({
                    reason: "model_unavailable",
                    detail: compactText(
                      error.message || "External continuation summary model call failed.",
                      260,
                    ),
                    cause: error,
                  }),
              ),
              Effect.timeoutOrElse({
                duration: Duration.millis(timeoutMs),
                orElse: () => {
                  const highThinkingOption = findExplicitHighThinkingOption(summarizerModel);
                  const detail = formatExternalCompactionTimeoutDiagnostic({
                    timeoutMs,
                    modelSelection: summarizerModel,
                  });
                  return Effect.logWarning(
                    "External continuation summary timed out; recommend lower thinking level or faster model",
                    {
                      threadId: input.threadId,
                      instanceId: summarizerModel.instanceId,
                      model: summarizerModel.model,
                      timeoutMs,
                      ...(highThinkingOption
                        ? {
                            thinkingOptionId: highThinkingOption.id,
                            thinkingOptionValue: highThinkingOption.value,
                          }
                        : {}),
                    },
                  ).pipe(
                    Effect.andThen(
                      Effect.fail(
                        new ExternalCompactionSummarizationError({
                          reason: "timeout",
                          detail,
                        }),
                      ),
                    ),
                  );
                },
              }),
            );
          const handoffId = yield* idAllocator.allocate
            .contextHandoff({
              threadId: input.threadId,
              fromProviderInstanceId: input.fromProviderInstanceId,
              toProviderInstanceId: input.toProviderInstanceId,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ContextHandoffPrepareError({
                    threadId: input.threadId,
                    targetRunId: input.targetRunId,
                    fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
                    toProviderThreadId: input.toProviderThreadId,
                    cause,
                  }),
              ),
            );
          const coverage = handoffCoverage({
            threadId: input.sourceThreadId ?? input.threadId,
            coveredRunOrdinals: input.coveredRunOrdinals,
            items: input.items,
            additionalContext: `External structured continuation summary (${input.reason}, summarizer=${summarizerModel.instanceId}/${summarizerModel.model}, foldedToolOutputs=${folded.stats.foldedToolCount}, rawRecentTurns=${folded.stats.recentRawTurns}).`,
          });
          const summaryItemId = TurnItemId.make(`external-summary:${handoffId}`);
          const omittedItemIds = input.items.slice(-20).map((item) => item.id);
          const buildSummaryMessage = (text: string) => ({
            role: "assistant" as const,
            text,
            threadId: input.sourceThreadId ?? input.threadId,
            runId: null,
            itemId: summaryItemId,
            providerThreadId: input.toProviderThreadId,
            status: "completed" as const,
            kind: EXTERNAL_COMPACTION_SUMMARY_MESSAGE_KIND,
          });
          let rendered = renderContinuationSummary({
            threadId: input.sourceThreadId ?? input.threadId,
            coveredRunOrdinals: input.coveredRunOrdinals,
            reason: input.reason,
            summarizerModel,
            summary: generated,
            summaryMaxTokens: input.policy.summaryMaxTokens,
            foldedStats: folded.stats,
            additionalContext: input.additionalContext,
          });
          if (input.receivingDeliveryBudgetBytes !== undefined) {
            const receivingBudget = Math.max(0, Math.floor(input.receivingDeliveryBudgetBytes));
            const rawDeliveryCoverage = `Context handoff (${input.strategy}):\n${coverage}`;
            const deliveryCoverage =
              historyCost([], rawDeliveryCoverage) > Math.min(4_000, receivingBudget / 2)
                ? `Context handoff (${input.strategy}). 1 handoff records; detailed coverage references omitted. Recover an omitted item only when the request needs it, with cobyte_thread_read({threadId:"${input.sourceThreadId ?? input.threadId}",view:"activity",itemId:"<omitted item ID>",maxCharsPerItem:4000}); continue long text with textOffset=nextTextOffset until null. Follow fork/handoff source references in activity. Items included below need no read.`
                : rawDeliveryCoverage;
            let fitsReceivingBudget = false;
            let currentMaxBytes = Buffer.byteLength(rendered.text, "utf8");
            for (let attemptIndex = 0; attemptIndex < 5; attemptIndex += 1) {
              const selected = selectHistory({
                messages: [buildSummaryMessage(rendered.text)],
                coverage: deliveryCoverage,
                omittedItems: input.items.length,
                omittedItemIds,
                budget: receivingBudget,
              });
              const retainedSummary = selected.messages.some(
                (message) => message.itemId === summaryItemId,
              );
              if (
                retainedSummary &&
                historyCost(selected.messages, selected.context) <= receivingBudget
              ) {
                fitsReceivingBudget = true;
                break;
              }
              const availableForMessage = receivingBudget - historyCost([], selected.context) - 768;
              if (availableForMessage < 320) {
                break;
              }
              const nextMaxBytes =
                attemptIndex === 0
                  ? Math.min(currentMaxBytes - 1, Math.floor(availableForMessage * 0.85))
                  : Math.floor(Math.min(currentMaxBytes, availableForMessage) * 0.72);
              if (nextMaxBytes < 256) {
                break;
              }
              currentMaxBytes = nextMaxBytes;
              rendered = renderContinuationSummary({
                threadId: input.sourceThreadId ?? input.threadId,
                coveredRunOrdinals: input.coveredRunOrdinals,
                reason: input.reason,
                summarizerModel,
                summary: generated,
                summaryMaxTokens: input.policy.summaryMaxTokens,
                foldedStats: folded.stats,
                additionalContext: input.additionalContext,
                maxBytes: currentMaxBytes,
              });
            }
            if (!fitsReceivingBudget) {
              return yield* new ExternalCompactionSummarizationError({
                reason: "budget_exceeded",
                detail: `Rendered continuation summary could not fit within the receiving model's delivery budget (${receivingBudget} bytes).`,
              });
            }
          }
          const handoff: OrchestrationV2ContextHandoff = {
            id: handoffId,
            transferId: input.transferId,
            threadId: input.threadId,
            targetRunId: input.targetRunId,
            fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
            toProviderThreadId: input.toProviderThreadId,
            coveredRunOrdinals: input.coveredRunOrdinals,
            strategy: input.strategy,
            status: "ready",
            summaryMessageId: null,
            summaryText: rendered.text,
            history: {
              messages: [buildSummaryMessage(rendered.text)],
              coverage,
              omittedItems: input.items.length,
              omittedItemIds,
            },
            createdByProviderInstanceId: summarizerModel.instanceId,
            createdAt: input.createdAt,
            updatedAt: input.createdAt,
          };
          return {
            handoff,
            estimatedSummaryTokens: rendered.estimatedTokens,
            truncated: rendered.truncated,
            foldingStats: folded.stats,
            summarizerModel,
          } satisfies ExternalCompactionHandoffResult;
        },
      );

    const prepareProviderHandoff: ContextHandoffServiceV2Shape["prepareProviderHandoff"] =
      Effect.fn("orchestrationV2.contextHandoff.prepareProviderHandoff")(function* (input) {
        const combinedItems = mergeUniqueItemsOldestFirst(input.earlyConstraintItems, input.items);
        let itemsForPortable = combinedItems;
        let effectiveAdditionalContext = input.additionalContext;

        if (Option.isSome(serverSettingsOption)) {
          const settings = yield* serverSettingsOption.value.getSettings.pipe(
            Effect.orElseSucceed(() => null),
          );
          if (settings !== null) {
            const policy = resolveExternalCompactionPolicy({
              settings,
              instanceId: input.toProviderInstanceId,
              coordinatorMode: input.coordinatorMode,
            });
            if (policy.enabled) {
              const rawMessages = combinedItems.flatMap((item) => {
                const message = historicalMessage(item);
                return message === null ? [] : [message];
              });
              const rawHistoryBytes = rawMessages.reduce(
                (sum, message) => sum + Buffer.byteLength(message.text, "utf8"),
                0,
              );
              const decision = shouldUseExternalSummaryForProviderHandoff({
                policy,
                isModelRelayReturn: input.isModelRelayReturn === true,
                rawHistoryBytes,
                portableBudgetBytes: tokenCap,
              });
              if (decision.useExternalSummary) {
                const externalResult = yield* Effect.result(
                  prepareExternalCompactionHandoff({
                    threadId: input.threadId,
                    ...(input.sourceThreadId === undefined
                      ? {}
                      : { sourceThreadId: input.sourceThreadId }),
                    threadTitle: input.threadTitle ?? "(untitled)",
                    projectId: input.projectId,
                    cwd: input.cwd,
                    targetRunId: input.targetRunId,
                    transferId: input.transferId,
                    fromProviderThreadIds: input.fromProviderThreadIds,
                    toProviderThreadId: input.toProviderThreadId,
                    fromProviderInstanceId: input.fromProviderInstanceId,
                    toProviderInstanceId: input.toProviderInstanceId,
                    coveredRunOrdinals: input.coveredRunOrdinals,
                    ...(input.runs === undefined ? {} : { runs: input.runs }),
                    strategy: input.strategy,
                    reason: decision.summaryReason,
                    items: combinedItems,
                    additionalContext: input.additionalContext,
                    policy,
                    timeoutMs: input.summaryTimeoutMs,
                    createdAt: input.createdAt,
                  }),
                );
                if (externalResult._tag === "Success") {
                  return externalResult.success.handoff;
                }
                yield* Effect.logWarning(
                  "External continuation summary unavailable for provider handoff; falling back to folded portable history",
                  {
                    threadId: input.threadId,
                    targetRunId: input.targetRunId,
                    toProviderInstanceId: input.toProviderInstanceId,
                    reason: externalResult.failure.message,
                  },
                );
                const fallbackNotice = `External continuation summary unavailable (${compactText(externalResult.failure.message, 220)}); fell back to folded portable history handoff.`;
                effectiveAdditionalContext = effectiveAdditionalContext
                  ? `${effectiveAdditionalContext}\n${fallbackNotice}`
                  : fallbackNotice;
              }
              // Even on portable fallback or missing summarizer, fold older verbose tool outputs first.
              itemsForPortable = foldOldToolOutputs({
                items: combinedItems,
                runs: input.runs,
                rawToolOutputRecentTurns: policy.rawToolOutputRecentTurns,
              }).items;
            }
          }
        }

        const handoffId = yield* idAllocator.allocate
          .contextHandoff({
            threadId: input.threadId,
            fromProviderInstanceId: input.fromProviderInstanceId,
            toProviderInstanceId: input.toProviderInstanceId,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ContextHandoffPrepareError({
                  threadId: input.threadId,
                  targetRunId: input.targetRunId,
                  fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
                  toProviderThreadId: input.toProviderThreadId,
                  cause,
                }),
            ),
          );
        const runStatuses = new Map(input.runs?.map((run) => [run.id, run.status]));
        const coverage = handoffCoverage({
          ...input,
          threadId: input.sourceThreadId ?? input.threadId,
          items: itemsForPortable,
          additionalContext: effectiveAdditionalContext,
        });
        const selected = selectHistory({
          messages: itemsForPortable.flatMap((item) => {
            const message = historicalMessage(item);
            return message === null
              ? []
              : [
                  {
                    ...message,
                    ...(item.runId === null ? {} : { runStatus: runStatuses.get(item.runId) }),
                  },
                ];
          }),
          coverage,
          budget: tokenCap,
        });
        return {
          id: handoffId,
          transferId: input.transferId,
          threadId: input.threadId,
          targetRunId: input.targetRunId,
          fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
          toProviderThreadId: input.toProviderThreadId,
          coveredRunOrdinals: input.coveredRunOrdinals,
          strategy: input.strategy,
          status: "ready",
          summaryMessageId: null,
          summaryText: renderHistory(selected.messages, selected.context),
          history: {
            messages: selected.messages,
            coverage,
            omittedItems: selected.omittedItems,
            omittedItemIds: selected.omittedItemIds,
          },
          createdByProviderInstanceId: null,
          createdAt: input.createdAt,
          updatedAt: input.createdAt,
        } satisfies OrchestrationV2ContextHandoff;
      });

    const prepareSideChatContext = Effect.fn(
      "orchestrationV2.contextHandoff.prepareSideChatContext",
    )(function* (input: Parameters<ContextHandoffServiceV2Shape["prepareSideChatContext"]>[0]) {
      const handoffId = yield* idAllocator.allocate
        .contextHandoff({
          threadId: input.threadId,
          fromProviderInstanceId: input.fromProviderInstanceId,
          toProviderInstanceId: input.toProviderInstanceId,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ContextHandoffPrepareError({
                threadId: input.threadId,
                targetRunId: input.targetRunId,
                fromProviderThreadIds: [],
                toProviderThreadId: input.toProviderThreadId,
                cause,
              }),
          ),
        );
      return {
        id: handoffId,
        transferId: input.transferId,
        threadId: input.threadId,
        targetRunId: input.targetRunId,
        fromProviderThreadIds: [],
        toProviderThreadId: input.toProviderThreadId,
        coveredRunOrdinals: input.coveredRunOrdinals,
        strategy: "manual_context",
        status: "ready",
        summaryMessageId: null,
        summaryText: makeSideChatContext({
          parentThreadId: input.parentThreadId,
          digest: input.parentItems,
        }),
        createdByProviderInstanceId: null,
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      } satisfies OrchestrationV2ContextHandoff;
    });

    const prepareSubtaskContext = Effect.fn("orchestrationV2.contextHandoff.prepareSubtaskContext")(
      function* (input: Parameters<ContextHandoffServiceV2Shape["prepareSubtaskContext"]>[0]) {
        const handoffId = yield* idAllocator.allocate
          .contextHandoff({
            threadId: input.threadId,
            fromProviderInstanceId: input.fromProviderInstanceId,
            toProviderInstanceId: input.toProviderInstanceId,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ContextHandoffPrepareError({
                  threadId: input.threadId,
                  targetRunId: input.targetRunId,
                  fromProviderThreadIds: [],
                  toProviderThreadId: input.toProviderThreadId,
                  cause,
                }),
            ),
          );

        const maxSummaryChars = Math.max(
          SUBTASK_CONTEXT_MIN_MAX_CHARS,
          Math.floor(input.maxSummaryChars ?? SUBTASK_CONTEXT_MAX_CHARS),
        );
        const strategyVersion =
          input.strategyVersion?.trim() ||
          SubtaskSummaryCacheService.DEFAULT_SUBTASK_SUMMARY_STRATEGY_VERSION;
        const timeoutMs = Math.max(
          1,
          Math.floor(input.summaryTimeoutMs ?? DEFAULT_SUBTASK_SUMMARY_TIMEOUT_MS),
        );
        const conversationExcerpt = formatSubtaskConversationExcerpt(input.parentItems);

        const makeFallbackSummary = (fallback?: SubtaskSummaryFallbackNotice) =>
          makeSubtaskContext({
            parentThreadId: input.parentThreadId,
            parentTitle: input.parentTitle,
            parentGoal: input.parentGoal,
            sourceAnchor: input.sourceAnchor,
            coveredRunOrdinals: input.coveredRunOrdinals,
            digest: input.parentItems,
            parentItems: input.parentItems,
            maxChars: maxSummaryChars,
            fallback,
          });

        const summaryText =
          conversationExcerpt.length === 0
            ? makeFallbackSummary()
            : yield* Effect.gen(function* () {
                if (Option.isNone(textGenerationOption)) {
                  return yield* new SubtaskSummaryFallbackError({
                    reason: "model_unavailable",
                    detail: "Text generation service is unavailable.",
                  });
                }

                let resolvedModelSelection: ModelSelection | null = input.modelSelection ?? null;
                if (resolvedModelSelection === null && Option.isSome(serverSettingsOption)) {
                  resolvedModelSelection = yield* serverSettingsOption.value.getSettings.pipe(
                    Effect.map(
                      (settings) =>
                        resolveProjectSettings(settings, input.projectId ?? null).settings
                          .textGenerationModelSelection,
                    ),
                    Effect.orElseSucceed(() => null),
                  );
                }
                if (resolvedModelSelection === null) {
                  return yield* new SubtaskSummaryFallbackError({
                    reason: "model_unavailable",
                    detail: "No text generation model is configured for subtask summary.",
                  });
                }

                const wrapperOverhead = renderSemanticSubtaskContext({
                  parentThreadId: input.parentThreadId,
                  parentTitle: input.parentTitle,
                  parentGoal: input.parentGoal,
                  sourceAnchor: input.sourceAnchor,
                  coveredRunOrdinals: input.coveredRunOrdinals,
                  parentItems: input.parentItems,
                  summary: {
                    goal: "",
                    constraints: [],
                    decisions: [],
                    openQuestions: [],
                    keyAnchors: [],
                    summary: "",
                  },
                  strategyVersion,
                  cacheOutcome: "coalesced",
                  modelInstanceId: resolvedModelSelection.instanceId,
                  modelSlug: resolvedModelSelection.model,
                }).length;
                const semanticBodyBudget = maxSummaryChars - wrapperOverhead;
                if (semanticBodyBudget < SUBTASK_SUMMARY_MIN_BODY_CHARS) {
                  return yield* new SubtaskSummaryFallbackError({
                    reason: "budget_exceeded",
                    detail: `Remaining semantic summary budget (${Math.max(0, semanticBodyBudget)} chars) is below the ${SUBTASK_SUMMARY_MIN_BODY_CHARS}-char minimum.`,
                  });
                }

                const cutoffText = subtaskCutoffParts({
                  sourceAnchor: input.sourceAnchor,
                  coveredRunOrdinals: input.coveredRunOrdinals,
                }).join(", ");
                const resolvedCwd = input.cwd?.trim() || ".";
                const textGeneration = textGenerationOption.value;
                const selectedModel = resolvedModelSelection;

                const generateSummary = Effect.gen(function* () {
                  const generated = yield* textGeneration
                    .generateSubtaskSummary({
                      cwd: resolvedCwd,
                      parentThreadId: input.parentThreadId,
                      parentTitle: input.parentTitle,
                      parentGoal: input.parentGoal,
                      ...(cutoffText.length > 0 ? { sourceCutoff: cutoffText } : {}),
                      ...(input.sourceAnchor?.excerpt
                        ? { selectedExcerpt: input.sourceAnchor.excerpt }
                        : {}),
                      conversationExcerpt,
                      maxSummaryChars: semanticBodyBudget,
                      strategyVersion,
                      modelSelection: selectedModel,
                      projectId: input.projectId,
                    })
                    .pipe(
                      Effect.mapError(
                        (error) =>
                          new SubtaskSummaryFallbackError({
                            reason: "model_unavailable",
                            detail: compactText(
                              error.message || "Subtask summary model call failed.",
                              200,
                            ),
                          }),
                      ),
                      Effect.timeoutOrElse({
                        duration: Duration.millis(timeoutMs),
                        orElse: () =>
                          Effect.fail(
                            new SubtaskSummaryFallbackError({
                              reason: "timeout",
                              detail: `Semantic summary generation timed out after ${timeoutMs}ms.`,
                            }),
                          ),
                      }),
                    );

                  if (generated.goal.trim().length === 0 && generated.summary.trim().length === 0) {
                    return yield* new SubtaskSummaryFallbackError({
                      reason: "model_unavailable",
                      detail: "Model returned an empty semantic subtask summary.",
                    });
                  }

                  const candidateRendered = renderSemanticSubtaskContext({
                    parentThreadId: input.parentThreadId,
                    parentTitle: input.parentTitle,
                    parentGoal: input.parentGoal,
                    sourceAnchor: input.sourceAnchor,
                    coveredRunOrdinals: input.coveredRunOrdinals,
                    parentItems: input.parentItems,
                    summary: generated,
                    strategyVersion,
                    cacheOutcome: "coalesced",
                    modelInstanceId: selectedModel.instanceId,
                    modelSlug: selectedModel.model,
                  });
                  if (candidateRendered.length > maxSummaryChars) {
                    return yield* new SubtaskSummaryFallbackError({
                      reason: "budget_exceeded",
                      detail: `Semantic summary rendered ${candidateRendered.length} chars, exceeding the ${maxSummaryChars}-char context budget.`,
                    });
                  }

                  return {
                    summary: generated,
                    modelInstanceId: selectedModel.instanceId,
                    modelSlug: selectedModel.model,
                  } satisfies SubtaskSummaryCacheService.SubtaskSummaryGeneratedValue;
                });

                const lookupResult: {
                  readonly summary: SubtaskSummaryGenerationResult;
                  readonly outcome: SubtaskSummaryCacheService.SubtaskSummaryCacheOutcome;
                  readonly modelInstanceId: ProviderInstanceId | null;
                  readonly modelSlug: string | null;
                } = Option.isSome(summaryCacheOption)
                  ? yield* summaryCacheOption.value
                      .getOrGenerate({
                        key: SubtaskSummaryCacheService.buildSubtaskSummaryCacheKey({
                          parentThreadId: input.parentThreadId,
                          parentTitle: input.parentTitle,
                          parentGoal: input.parentGoal,
                          sourceAnchor: input.sourceAnchor,
                          coveredRunOrdinals: input.coveredRunOrdinals,
                          parentItems: input.parentItems,
                          maxSummaryChars,
                          strategyVersion,
                        }),
                        metadata: {
                          sourceRunId: input.sourceAnchor?.sourceRunId ?? null,
                          sourceOrdinal: input.sourceAnchor?.sourceOrdinal ?? null,
                          sourceMessageId: input.sourceAnchor?.sourceMessageId ?? null,
                          sourceTurnItemId:
                            input.sourceAnchor?.sourceTurnItemId ??
                            input.parentItems.at(-1)?.id ??
                            null,
                        },
                        generate: generateSummary,
                      })
                      .pipe(
                        Effect.timeoutOrElse({
                          duration: Duration.millis(timeoutMs),
                          orElse: () =>
                            Effect.fail(
                              new SubtaskSummaryFallbackError({
                                reason: "timeout",
                                detail: `Timed out waiting ${timeoutMs}ms for cached semantic summary.`,
                              }),
                            ),
                        }),
                        Effect.map(({ entry, outcome }) => ({
                          summary: entry.summary,
                          outcome,
                          modelInstanceId: entry.modelInstanceId,
                          modelSlug: entry.modelSlug,
                        })),
                      )
                  : yield* generateSummary.pipe(
                      Effect.map((generated) => ({
                        summary: generated.summary,
                        outcome: "generated" as const,
                        modelInstanceId: generated.modelInstanceId ?? null,
                        modelSlug: generated.modelSlug ?? null,
                      })),
                    );

                const rendered = renderSemanticSubtaskContext({
                  parentThreadId: input.parentThreadId,
                  parentTitle: input.parentTitle,
                  parentGoal: input.parentGoal,
                  sourceAnchor: input.sourceAnchor,
                  coveredRunOrdinals: input.coveredRunOrdinals,
                  parentItems: input.parentItems,
                  summary: lookupResult.summary,
                  strategyVersion,
                  cacheOutcome: lookupResult.outcome,
                  modelInstanceId: lookupResult.modelInstanceId,
                  modelSlug: lookupResult.modelSlug,
                });
                if (rendered.length > maxSummaryChars) {
                  return yield* new SubtaskSummaryFallbackError({
                    reason: "budget_exceeded",
                    detail: `Rendered semantic summary (${rendered.length} chars) exceeded the ${maxSummaryChars}-char context budget.`,
                  });
                }
                return rendered;
              }).pipe(
                Effect.catchTags({
                  SubtaskSummaryFallbackError: (fallback) =>
                    Effect.logDebug("Falling back to deterministic MVP subtask skeleton", {
                      threadId: input.threadId,
                      parentThreadId: input.parentThreadId,
                      reason: fallback.reason,
                      detail: fallback.detail,
                    }).pipe(
                      Effect.as(
                        makeFallbackSummary({
                          reason: fallback.reason,
                          detail: fallback.detail,
                        }),
                      ),
                    ),
                }),
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.interrupt
                    : Effect.logWarning(
                        "Unexpected defect preparing semantic subtask summary; falling back to MVP skeleton",
                        {
                          threadId: input.threadId,
                          parentThreadId: input.parentThreadId,
                          cause,
                        },
                      ).pipe(
                        Effect.as(
                          makeFallbackSummary({
                            reason: "model_unavailable",
                            detail: "Unexpected error during semantic summary generation.",
                          }),
                        ),
                      ),
                ),
              );

        return {
          id: handoffId,
          transferId: input.transferId,
          threadId: input.threadId,
          targetRunId: input.targetRunId,
          fromProviderThreadIds: [],
          toProviderThreadId: input.toProviderThreadId,
          coveredRunOrdinals: input.coveredRunOrdinals,
          strategy: "manual_context",
          status: "ready",
          summaryMessageId: null,
          summaryText,
          createdByProviderInstanceId: null,
          createdAt: input.createdAt,
          updatedAt: input.createdAt,
        } satisfies OrchestrationV2ContextHandoff;
      },
    );

    const prepareMultiMergeBack = Effect.fn("orchestrationV2.contextHandoff.prepareMultiMergeBack")(
      function* (input: Parameters<ContextHandoffServiceV2Shape["prepareMultiMergeBack"]>[0]) {
        const handoffId = yield* idAllocator.allocate
          .contextHandoff({
            threadId: input.targetThreadId,
            fromProviderInstanceId: input.fromProviderInstanceId,
            toProviderInstanceId: input.toProviderInstanceId,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ContextHandoffPrepareError({
                  threadId: input.targetThreadId,
                  targetRunId: input.targetRunId,
                  fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
                  toProviderThreadId: input.toProviderThreadId,
                  cause,
                }),
            ),
          );
        const minFrom = Math.min(...input.sources.map((source) => source.coveredRunOrdinals.from));
        const maxTo = Math.max(...input.sources.map((source) => source.coveredRunOrdinals.to));
        return {
          id: handoffId,
          transferId: input.transferId,
          threadId: input.targetThreadId,
          targetRunId: input.targetRunId,
          fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
          toProviderThreadId: input.toProviderThreadId,
          coveredRunOrdinals: {
            from: Number.isFinite(minFrom) ? minFrom : 1,
            to: Number.isFinite(maxTo) ? maxTo : 1,
          },
          strategy: "fork_delta_summary",
          status: "ready",
          summaryMessageId: null,
          summaryText: makeMultiMergeBackSummary({
            targetThreadId: input.targetThreadId,
            sources: input.sources,
          }),
          createdByProviderInstanceId: null,
          createdAt: input.createdAt,
          updatedAt: input.createdAt,
        } satisfies OrchestrationV2ContextHandoff;
      },
    );

    return ContextHandoffServiceV2.of({
      prepareLegacyImport,
      prepareForkDelta,
      prepareProviderHandoff,
      prepareExternalCompactionHandoff,
      prepareSideChatContext,
      prepareSubtaskContext,
      prepareMultiMergeBack,
    });
  },
);

export const layer: Layer.Layer<ContextHandoffServiceV2, never, IdAllocator.IdAllocatorV2> =
  Layer.effect(ContextHandoffServiceV2, makeContextHandoffService());
