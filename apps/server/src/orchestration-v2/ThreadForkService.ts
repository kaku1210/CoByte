import {
  ContextTransferId,
  isTaskChildLineage,
  OrchestrationV2Actor,
  OrchestrationV2AppThread,
  OrchestrationV2ContextSourcePoint,
  OrchestrationV2ContextTransfer,
  OrchestrationV2CreationSource,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurnTokenUsage,
  OrchestrationV2Run,
  OrchestrationV2SubtaskSourceAnchor,
  OrchestrationV2ThreadProjection,
  ThreadId,
} from "@cobyte/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export interface ThreadForkPlanV2 {
  readonly targetThread: OrchestrationV2AppThread;
  readonly transfer: OrchestrationV2ContextTransfer;
}

export class ThreadForkPlanError extends Schema.TaggedError<ThreadForkPlanError>()(
  "ThreadForkPlanError",
  {
    sourceThreadId: ThreadId,
    targetThreadId: ThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/** waiting means provider-finished with checkpoint capture pending. */
export function isForkableSourceRunStatus(status: OrchestrationV2Run["status"]): boolean {
  return (
    status === "completed" ||
    status === "waiting" ||
    status === "failed" ||
    status === "interrupted" ||
    status === "cancelled"
  );
}

export function forkableSourceRunStatusError(
  run: Pick<OrchestrationV2Run, "id" | "status">,
): string {
  return `Fork source run ${run.id} is ${run.status}; in-progress and rolled-back runs cannot be forked.`;
}

export interface ThreadForkServiceV2Shape {
  readonly plan: (input: {
    readonly sourceProjection: Pick<OrchestrationV2ThreadProjection, "thread">;
    /** Null only for a side chat or subtask whose parent has no stable run yet. */
    readonly sourceRun: OrchestrationV2Run | null;
    readonly sourceProviderThread: OrchestrationV2ProviderThread | undefined;
    readonly sourceTokenUsage?: OrchestrationV2ProviderTurnTokenUsage | undefined;
    readonly canonicalSourcePoint: OrchestrationV2ContextSourcePoint;
    readonly transferId: ContextTransferId;
    readonly targetThreadId: ThreadId;
    readonly title?: string;
    readonly sideChat?: boolean;
    readonly sideChatOwnerThreadId?: ThreadId;
    readonly temporary?: boolean;
    readonly subtask?: boolean;
    readonly sourceAnchor?: OrchestrationV2SubtaskSourceAnchor;
    readonly createdBy: OrchestrationV2Actor;
    readonly creationSource: OrchestrationV2CreationSource;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<ThreadForkPlanV2, ThreadForkPlanError>;
}

export class ThreadForkServiceV2 extends Context.Service<
  ThreadForkServiceV2,
  ThreadForkServiceV2Shape
>()("cobyte/orchestration-v2/ThreadForkService/ThreadForkServiceV2") {}

export const layer: Layer.Layer<ThreadForkServiceV2> = Layer.succeed(
  ThreadForkServiceV2,
  ThreadForkServiceV2.of({
    plan: Effect.fn("ThreadForkService.plan")(function* (input) {
      const { sourceRun } = input;
      const sourceLineage = input.sourceProjection.thread.lineage;
      if (input.subtask && input.sideChat) {
        return yield* new ThreadForkPlanError({
          sourceThreadId: input.sourceProjection.thread.id,
          targetThreadId: input.targetThreadId,
          cause: "A thread cannot be both a side chat and a subtask.",
        });
      }
      if (input.subtask && input.temporary) {
        return yield* new ThreadForkPlanError({
          sourceThreadId: input.sourceProjection.thread.id,
          targetThreadId: input.targetThreadId,
          cause: "Subtasks cannot be temporary.",
        });
      }
      if (input.temporary && !input.sideChat) {
        return yield* new ThreadForkPlanError({
          sourceThreadId: input.sourceProjection.thread.id,
          targetThreadId: input.targetThreadId,
          cause: "Only side chats can be temporary.",
        });
      }
      if (input.subtask && sourceLineage.sideChat) {
        return yield* new ThreadForkPlanError({
          sourceThreadId: input.sourceProjection.thread.id,
          targetThreadId: input.targetThreadId,
          cause: "A side chat cannot start a subtask.",
        });
      }
      // A task a linked environment delegated here belongs to a remote thread tree.
      if (
        input.sideChat &&
        (sourceLineage.sideChat || input.sourceProjection.thread.delegatedFrom !== undefined)
      ) {
        return yield* new ThreadForkPlanError({
          sourceThreadId: input.sourceProjection.thread.id,
          targetThreadId: input.targetThreadId,
          cause: sourceLineage.sideChat
            ? "A side chat cannot start another side chat."
            : "A subagent cannot start a side chat.",
        });
      }
      if (
        sourceRun !== null &&
        !isForkableSourceRunStatus(sourceRun.status) &&
        !(input.subtask && (sourceRun.status === "running" || sourceRun.status === "starting"))
      ) {
        return yield* new ThreadForkPlanError({
          sourceThreadId: input.sourceProjection.thread.id,
          targetThreadId: input.targetThreadId,
          cause: forkableSourceRunStatusError(sourceRun),
        });
      }
      // The remote parent delegated the source thread, not its forks; neither workflowRun nor
      // L0 coordinator mode is inherited by subtasks, side chats, or forked threads.
      const {
        delegatedFrom: _delegatedFrom,
        workflowRun: _workflowRun,
        sourceAnchor: _sourceAnchor,
        coordinatorMode: _coordinatorMode,
        ...inherited
      } = input.sourceProjection.thread;
      const resolvedSourceAnchor: OrchestrationV2SubtaskSourceAnchor | undefined =
        input.subtask || input.sideChat
          ? {
              sourceThreadId:
                input.sourceAnchor?.sourceThreadId ?? input.sourceProjection.thread.id,
              ...(input.sourceAnchor?.sourceRunId !== undefined
                ? { sourceRunId: input.sourceAnchor.sourceRunId }
                : sourceRun !== null
                  ? { sourceRunId: sourceRun.id }
                  : {}),
              ...(input.sourceAnchor?.sourceMessageId !== undefined
                ? { sourceMessageId: input.sourceAnchor.sourceMessageId }
                : {}),
              ...(input.sourceAnchor?.sourceTurnItemId !== undefined
                ? { sourceTurnItemId: input.sourceAnchor.sourceTurnItemId }
                : {}),
              ...(input.sourceAnchor?.sourceOrdinal !== undefined
                ? { sourceOrdinal: input.sourceAnchor.sourceOrdinal }
                : sourceRun !== null
                  ? { sourceOrdinal: sourceRun.ordinal }
                  : {}),
              ...(input.sourceAnchor?.excerpt !== undefined
                ? { excerpt: input.sourceAnchor.excerpt }
                : {}),
            }
          : undefined;
      const targetThread: OrchestrationV2AppThread = {
        ...inherited,
        // PR context follows the conversation; watching remains the source thread's responsibility.
        pullRequests: input.sourceProjection.thread.pullRequests?.map(
          ({ watch: _watch, ...link }) => link,
        ),
        createdBy: input.createdBy,
        creationSource: input.creationSource,
        id: input.targetThreadId,
        title:
          input.title ??
          (input.subtask ? "New subtask" : `${input.sourceProjection.thread.title} fork`),
        // The source's title job and rename stay with the source thread.
        titleRegeneration: null,
        titleRenamed: false,
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: input.sideChat
            ? (input.sideChatOwnerThreadId ??
              (isTaskChildLineage(sourceLineage)
                ? sourceLineage.rootThreadId
                : input.sourceProjection.thread.id))
            : input.sourceProjection.thread.id,
          relationshipToParent: input.subtask ? "subtask" : "fork",
          rootThreadId: input.sourceProjection.thread.lineage.rootThreadId,
          ...(input.sideChat ? { sideChat: true } : {}),
          ...(input.temporary ? { temporary: true } : {}),
        },
        ...(resolvedSourceAnchor === undefined ? {} : { sourceAnchor: resolvedSourceAnchor }),
        forkedFrom:
          input.subtask || sourceRun === null
            ? null
            : { type: "run", threadId: input.sourceProjection.thread.id, runId: sourceRun.id },
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        snoozedUntil: null,
        snoozedAt: null,
        lastSnoozeWakeAt: null,
        pinnedAt: null,
        pinOrderKey: null,
        activeOrderKey: null,
        autoSettleDisabledAt: null,
        // A guest link belongs to the thread it was made for.
        guestShare: null,
        lastVisitedAt: null,
        // A fork is a new thread; it does not inherit how often the source was opened.
        opens: null,
        deletedAt: null,
      };
      const transfer: OrchestrationV2ContextTransfer = {
        id: input.transferId,
        type: "fork",
        sourceThreadId: input.sourceProjection.thread.id,
        targetThreadId: input.targetThreadId,
        sourcePoint: input.canonicalSourcePoint,
        basePoint: null,
        sourceProviderInstanceId:
          sourceRun?.providerInstanceId ?? input.sourceProjection.thread.providerInstanceId,
        // Only native forks retain this context; portable handoffs and subtasks rebuild it.
        sourceTokenUsage:
          !input.subtask &&
          (sourceRun?.status === "completed" || sourceRun?.status === "waiting") &&
          input.sourceProviderThread?.nativeThreadRef?.strength === "strong"
            ? input.sourceTokenUsage
            : undefined,
        targetProviderInstanceId: null,
        targetRunId: null,
        status: "pending",
        resolution: null,
        createdBy: input.createdBy,
        error:
          input.subtask || input.sourceProviderThread?.nativeThreadRef?.strength === "strong"
            ? null
            : "Source provider thread does not expose a strong native thread ref.",
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
        consumedAt: null,
      };
      return { targetThread, transfer };
    }),
  }),
);
