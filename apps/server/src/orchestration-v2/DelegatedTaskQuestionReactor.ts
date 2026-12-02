import {
  CommandId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type RuntimeRequestId,
  type ThreadId,
  type UserInputQuestion,
} from "@cobyte/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { reportLabel } from "@cobyte/provider-core/server/notification";
import * as KeyedLock from "@cobyte/shared/KeyedLock";

import { forkParked } from "../serverActivation.ts";
import {
  delegatedTaskQuestionCatchupMessageId,
  delegatedTaskQuestionMessageId,
} from "./delegatedTaskQuestionIds.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const INLINE_QUESTION_MAX_TOTAL_CHARS = 1_600;
const INLINE_QUESTION_MAX_TEXT_CHARS = 280;
const INLINE_QUESTION_MAX_OPTION_CHARS = 80;
const INLINE_QUESTION_MAX_OPTIONS = 6;

function compactInlineText(value: string, maxChars: number): string {
  const normalized = value.replace(/\s+/gu, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1))}…`;
}

function formatInlineQuestionSummary(
  questions: ReadonlyArray<UserInputQuestion>,
): string | undefined {
  if (questions.length === 0) return undefined;
  const lines = ["Question(s) from delegated task:"];
  let totalChars = lines[0]!.length;
  for (const question of questions) {
    const prompt = compactInlineText(question.question, INLINE_QUESTION_MAX_TEXT_CHARS);
    const optionLabels = question.options
      .slice(0, INLINE_QUESTION_MAX_OPTIONS)
      .map((option) => compactInlineText(option.label, INLINE_QUESTION_MAX_OPTION_CHARS))
      .filter((label) => label.length > 0);
    const remainingOptions = question.options.length - optionLabels.length;
    const optionsSuffix =
      optionLabels.length > 0
        ? ` (options: ${optionLabels.join(", ")}${remainingOptions > 0 ? `, +${remainingOptions} more` : ""})`
        : "";
    const line = `- [id: ${JSON.stringify(question.id)}] ${prompt}${optionsSuffix}`;
    if (totalChars + line.length + 1 > INLINE_QUESTION_MAX_TOTAL_CHARS) {
      lines.push(
        `- ... (${questions.length - (lines.length - 1)} more question(s); read via action "read")`,
      );
      break;
    }
    lines.push(line);
    totalChars += line.length + 1;
  }
  return lines.join("\n");
}

export class DelegatedTaskQuestionReactor extends Context.Service<
  DelegatedTaskQuestionReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("cobyte/orchestration-v2/DelegatedTaskQuestionReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  const wakeParent = Effect.fnUntraced(function* (
    task: OrchestrationV2Subagent,
    request: OrchestrationV2RuntimeRequest,
    options?: { readonly catchup?: boolean },
  ) {
    if (task.childThreadId === null) return;
    const catchup = options?.catchup === true;
    const key = `${task.threadId}:${request.id}`;
    const label = reportLabel(task.title?.trim() || task.prompt);
    const baseSituation =
      request.responseCapability.type === "message"
        ? `Delegated task ${task.id} asked a question and is still working.`
        : `Delegated task ${task.id} is blocked on a question and cannot continue until it is answered.`;
    const situation = catchup
      ? `Still pending after your previous turn finished: ${baseSituation}`
      : baseSituation;
    const childItems = yield* projections.getThreadRecords(task.childThreadId, ["turnItems"]).pipe(
      Effect.map((records) => records.turnItems),
      Effect.orElseSucceed(() => []),
    );
    const questionItem = childItems.find(
      (item) => item.type === "user_input_request" && item.requestId === request.id,
    );
    const inlineQuestions =
      questionItem?.type === "user_input_request"
        ? formatInlineQuestionSummary(questionItem.questions)
        : undefined;
    const actionGuidance = `Answer it directly with cobyte_pending_request (action: "respond", threadId: "${task.childThreadId}", requestId: "${request.id}", answers keyed by question id; load cobyte_pending_request via ToolSearch/tool_search if deferred) whenever the answer follows from the task, codebase, or user's instructions, and do not bounce routine child questions to the user. If you need full option details or previews first, read it with cobyte_pending_request action read, threadId ${task.childThreadId}, and requestId ${request.id}. Only ask the user if a genuine user decision is missing, then forward the user's answer to the child. If it is no longer pending, it was answered or dismissed.`;
    const text =
      inlineQuestions === undefined
        ? `${situation} ${actionGuidance}`
        : `${situation}\n${inlineQuestions}\n${actionGuidance}`;
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(
        catchup
          ? `server:delegated-task-question-catchup:${key}`
          : `server:delegated-task-question:${key}`,
      ),
      threadId: task.threadId,
      messageId: catchup
        ? delegatedTaskQuestionCatchupMessageId(task.threadId, request.id)
        : delegatedTaskQuestionMessageId(task.threadId, request.id),
      text,
      notification: {
        source: { kind: "delegated_task", taskIds: [task.id], childThreadId: task.childThreadId },
        outcome: "updated",
        summary: `Delegated task${label === undefined ? "" : ` "${label}"`} has a question`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const cancelQueuedWakes = Effect.fnUntraced(function* (
    parentThreadId: ThreadId,
    requestIds: ReadonlyArray<RuntimeRequestId>,
  ) {
    const parent = yield* projections.getThreadRecords(parentThreadId, ["runs"]);
    for (const requestId of requestIds) {
      const key = `${parentThreadId}:${requestId}`;
      const candidates = [
        {
          messageId: delegatedTaskQuestionMessageId(parentThreadId, requestId),
          cancelCommandId: CommandId.make(`server:delegated-task-question-cancel:${key}`),
        },
        {
          messageId: delegatedTaskQuestionCatchupMessageId(parentThreadId, requestId),
          cancelCommandId: CommandId.make(`server:delegated-task-question-catchup-cancel:${key}`),
        },
      ];
      for (const { messageId, cancelCommandId } of candidates) {
        const queued = parent.runs.find(
          (run) => run.status === "queued" && run.userMessageId === messageId,
        );
        if (queued === undefined) continue;
        yield* engine
          .dispatch({
            type: "queued-run.cancel",
            commandId: cancelCommandId,
            threadId: parentThreadId,
            runId: queued.id,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("cancelling a delegated task question wake failed", {
                threadId: parentThreadId,
                requestId,
                cause,
              }),
            ),
          );
      }
    }
  });

  // Runs for every domain event; most events return before any work is needed.
  const handle: DelegatedTaskQuestionReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type === "run.updated") {
        if (!["completed", "failed", "waiting"].includes(event.payload.status)) return;
        const parent = yield* projections.getThreadRecords(event.threadId, [
          "subagents",
          "messages",
          "runtimeRequests",
        ]);
        if (parent.thread.archivedAt !== null || parent.thread.deletedAt !== null) return;
        const parentAwaitingUser = parent.runtimeRequests.some(
          (request) => request.status === "pending",
        );
        for (const task of parent.subagents) {
          if (
            task.origin !== "app_owned" ||
            task.completionDelivery?.state === "disposed" ||
            task.childThreadId === null ||
            ["completed", "failed", "cancelled", "interrupted"].includes(task.status)
          ) {
            continue;
          }
          const settledOnlyCatchupEligible =
            task.runId === event.payload.id && task.completionWake === "settled_only";
          const hasSteeredWakeForTask = parent.messages.some(
            (message) =>
              message.runId === event.payload.id &&
              event.payload.userMessageId !== message.id &&
              message.notification?.source.kind === "delegated_task" &&
              message.notification.source.taskIds.includes(task.id) &&
              message.id.startsWith(`message:delegated-task-question:${event.threadId}:`),
          );
          if (!settledOnlyCatchupEligible && (!hasSteeredWakeForTask || parentAwaitingUser)) {
            continue;
          }
          const child = yield* projections.getThreadRecords(task.childThreadId, [
            "runtimeRequests",
          ]);
          for (const request of child.runtimeRequests) {
            if (request.kind !== "user_input" || request.status !== "pending") {
              continue;
            }
            if (settledOnlyCatchupEligible && request.responseCapability.type === "live") {
              yield* wakeParent(task, request).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("catching up a delegated task question failed", {
                    taskId: task.id,
                    requestId: request.id,
                    cause,
                  }),
                ),
              );
              continue;
            }
            if (parentAwaitingUser) continue;
            const initialMessageId = delegatedTaskQuestionMessageId(event.threadId, request.id);
            const initialMessage = parent.messages.find(
              (message) => message.id === initialMessageId,
            );
            const steeredIntoFinishedRun =
              initialMessage !== undefined &&
              initialMessage.runId === event.payload.id &&
              event.payload.userMessageId !== initialMessage.id &&
              initialMessage.notification?.source.kind === "delegated_task" &&
              initialMessage.notification.source.taskIds.includes(task.id);
            if (!steeredIntoFinishedRun) continue;
            const catchupMessageId = delegatedTaskQuestionCatchupMessageId(
              event.threadId,
              request.id,
            );
            if (parent.messages.some((message) => message.id === catchupMessageId)) continue;
            yield* wakeParent(task, request, { catchup: true }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("catching up a steered delegated task question failed", {
                  taskId: task.id,
                  requestId: request.id,
                  cause,
                }),
              ),
            );
          }
        }
        return;
      }
      if (event.type === "subagent.updated") {
        const task = event.payload;
        if (
          task.origin !== "app_owned" ||
          task.childThreadId === null ||
          !["completed", "failed", "cancelled", "interrupted"].includes(task.status)
        ) {
          return;
        }
        // A settled task can no longer use an answer to its still-pending questions.
        const { runtimeRequests } = yield* projections.getThreadRecords(task.childThreadId, [
          "runtimeRequests",
        ]);
        const questions = runtimeRequests.filter((request) => request.kind === "user_input");
        if (questions.length === 0) return;
        const child = yield* projections.getThreadRecords(task.childThreadId, ["runs", "nodes"]);
        const taskRunIds = new Set(
          child.runs
            .filter(
              (run) =>
                run.delegatedTaskId === task.id ||
                (run.delegatedTaskId === undefined &&
                  child.thread.forkedFrom?.type === "node" &&
                  child.thread.forkedFrom.nodeId === task.id),
            )
            .map((run) => run.id),
        );
        const taskNodeIds = new Set(
          child.nodes
            .filter((node) => node.runId !== null && taskRunIds.has(node.runId))
            .map((node) => node.id),
        );
        yield* cancelQueuedWakes(
          task.threadId,
          questions
            .filter((request) => taskNodeIds.has(request.nodeId))
            .map((request) => request.id),
        );
        return;
      }
      if (event.type !== "runtime-request.updated" || event.payload.kind !== "user_input") {
        return;
      }
      const child = yield* projections.getThread(event.threadId);
      const parentThreadId = child.lineage.parentThreadId;
      if (parentThreadId === null) return;
      const request = yield* projections.getRuntimeRequest(event.threadId, event.payload.id);
      if (event.payload.status !== "pending" || request?.status !== "pending") {
        yield* cancelQueuedWakes(parentThreadId, [event.payload.id]);
        return;
      }
      const parent = yield* projections.getThreadRecords(parentThreadId, ["subagents", "runs"]);
      const { runs } = yield* projections.getThreadRecords(child.id, ["runs"]);
      const run =
        runs.find((run) => run.id === event.runId) ??
        runs.toSorted((a, b) => b.ordinal - a.ordinal)[0];
      const taskId =
        run?.delegatedTaskId ??
        (child.forkedFrom?.type === "node" ? child.forkedFrom.nodeId : undefined);
      const task = parent.subagents.find(
        (candidate) => candidate.origin === "app_owned" && candidate.id === taskId,
      );
      if (
        task === undefined ||
        parent.thread.archivedAt !== null ||
        parent.thread.deletedAt !== null
      ) {
        return;
      }
      // A blocking delegate_task wait delivers the question itself.
      if (
        task.completionWake === "settled_only" &&
        event.payload.responseCapability.type === "live" &&
        parent.runs.some(
          (run) =>
            run.id === task.runId &&
            (run.status === "preparing" || run.status === "starting" || run.status === "running"),
        )
      ) {
        return;
      }
      yield* wakeParent(task, request);
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("waking the parent of a delegated task question failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  // Every wake and cancel goes to the parent, so keying by it keeps a question's wake ahead of
  // its task's cancel while a busy parent's lock delays only that parent's reactions.
  const parentOf = (event: OrchestrationV2DomainEvent) => {
    switch (event.type) {
      case "run.updated":
        return Effect.succeed(event.threadId);
      case "subagent.updated":
        return Effect.succeed(event.payload.threadId);
      case "runtime-request.updated":
        return event.payload.kind === "user_input"
          ? projections
              .getThread(event.threadId)
              .pipe(Effect.map((child) => child.lineage.parentThreadId))
          : Effect.succeed(null);
      default:
        return Effect.succeed(null);
    }
  };

  const start: DelegatedTaskQuestionReactor["Service"]["start"] = Effect.fn(
    "DelegatedTaskQuestionReactor.start",
  )(function* () {
    const parentReactions = yield* KeyedLock.makeRunner<ThreadId>();
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) =>
        parentOf(event).pipe(
          Effect.flatMap((parentThreadId) =>
            parentThreadId === null
              ? Effect.void
              : parentReactions.run(parentThreadId, handle(event)),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("finding the parent of a delegated task question failed", {
              threadId: event.threadId,
              cause,
            }),
          ),
        ),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("delegated task question event stream failed", { cause }),
        ),
      ),
    );
  });

  return { start, handle } satisfies DelegatedTaskQuestionReactor["Service"];
});

export const layer = Layer.effect(DelegatedTaskQuestionReactor, make);
