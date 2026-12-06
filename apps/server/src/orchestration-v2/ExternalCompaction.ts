import {
  isOrchestrationV2WorkActive,
  MessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2MidTurnCompactionContinuation,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type ProviderTurnId,
  type RuntimeRequestId,
  type TurnItemId,
} from "@cobyte/contracts";
import type * as ProviderAdapter from "@cobyte/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@cobyte/provider-core/server/ProviderContinuationRequests";
import type { ContinuationSummaryReason } from "@cobyte/provider-core/server/textGeneration";
import {
  resolveExternalCompactionPolicy,
  type ExternalCompactionSettingsSlice,
  type ResolvedExternalCompactionPolicy,
} from "@cobyte/shared/externalCompaction";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";

export type ExternalCompactionTriggerDecision =
  | {
      readonly action: "skip";
      readonly reason:
        | "disabled"
        | "fresh_context"
        | "slash_command"
        | "native_fork"
        | "no_native_session"
        | "below_threshold"
        | "pending_background_work"
        | "already_compacted_for_run";
      readonly policy: ResolvedExternalCompactionPolicy;
      readonly usedTokens: number;
    }
  | {
      readonly action: "misconfigured";
      readonly reason: "missing_model_selection";
      readonly detail: string;
      readonly policy: ResolvedExternalCompactionPolicy;
      readonly usedTokens: number;
    }
  | {
      readonly action: "compact";
      readonly policy: ResolvedExternalCompactionPolicy;
      readonly usedTokens: number;
    };

/**
 * Evaluates whether a turn starting on an existing native provider session should
 * externally compact conversation history into a fresh native session before sending the prompt.
 */
export function evaluateTurnBoundaryExternalCompaction(input: {
  readonly settings: ExternalCompactionSettingsSlice;
  readonly thread: Pick<OrchestrationV2AppThread, "id" | "coordinatorMode">;
  readonly run: Pick<
    OrchestrationV2Run,
    "id" | "ordinal" | "freshContext" | "providerInstanceId" | "modelSelection"
  >;
  readonly providerThread: Pick<
    OrchestrationV2ProviderThread,
    "id" | "providerInstanceId" | "nativeThreadRef" | "contextUsage"
  >;
  readonly usedTokens: number;
  readonly isSlashCommand: boolean;
  readonly isNativeFork: boolean;
  readonly hasPendingNativeBackgroundWork: boolean;
  readonly alreadyCompactedForRun?: boolean | undefined;
  /** Forces external compaction even if `usedTokens < triggerContextTokens` (e.g. tool-call mid-turn break). */
  readonly forceCompaction?: boolean | undefined;
}): ExternalCompactionTriggerDecision {
  const policy = resolveExternalCompactionPolicy({
    settings: input.settings,
    instanceId: input.run.providerInstanceId,
    coordinatorMode: input.thread.coordinatorMode,
  });
  const usedTokens = Math.max(0, Math.floor(input.usedTokens));

  if (!policy.enabled) {
    return { action: "skip", reason: "disabled", policy, usedTokens };
  }
  if (input.alreadyCompactedForRun === true) {
    return { action: "skip", reason: "already_compacted_for_run", policy, usedTokens };
  }
  if (input.run.freshContext === true) {
    return { action: "skip", reason: "fresh_context", policy, usedTokens };
  }
  if (input.isSlashCommand) {
    return { action: "skip", reason: "slash_command", policy, usedTokens };
  }
  if (input.isNativeFork) {
    return { action: "skip", reason: "native_fork", policy, usedTokens };
  }
  if (input.providerThread.nativeThreadRef === null) {
    return { action: "skip", reason: "no_native_session", policy, usedTokens };
  }
  if (input.forceCompaction !== true && usedTokens < policy.triggerContextTokens) {
    return { action: "skip", reason: "below_threshold", policy, usedTokens };
  }
  if (input.hasPendingNativeBackgroundWork) {
    return { action: "skip", reason: "pending_background_work", policy, usedTokens };
  }
  if (policy.modelSelection === null) {
    return {
      action: "misconfigured",
      reason: "missing_model_selection",
      detail: `External automatic compaction is enabled for provider '${input.run.providerInstanceId}' (context ${usedTokens.toLocaleString("en-US")} >= ${policy.triggerContextTokens.toLocaleString("en-US")} tokens), but no external compaction model is selected. Configure one in Settings -> Providers.`,
      policy,
      usedTokens,
    };
  }
  return { action: "compact", policy, usedTokens };
}

export type MidTurnExternalCompactionBreakTrigger = "context_tokens" | "tool_calls";

export type MidTurnExternalCompactionBreakDecision =
  | {
      readonly action: "skip";
      readonly reason:
        | "disabled"
        | "missing_model_selection"
        | "slash_command"
        | "native_fork"
        | "pending_background_work"
        | "pending_user_request"
        | "max_auto_continuations_reached"
        | "mid_turn_disabled"
        | "below_threshold";
      readonly policy: ResolvedExternalCompactionPolicy;
      readonly usedTokens: number;
      readonly completedToolCalls: number;
      readonly autoContinuationCount: number;
    }
  | {
      readonly action: "break";
      readonly trigger: MidTurnExternalCompactionBreakTrigger;
      readonly policy: ResolvedExternalCompactionPolicy;
      readonly usedTokens: number;
      readonly completedToolCalls: number;
      readonly autoContinuationCount: number;
    };

/**
 * Evaluates whether a running root turn should pause mid-turn so CoByte can externally compact
 * the session and continue in a fresh compact native session.
 */
export function evaluateMidTurnExternalCompactionBreak(input: {
  readonly settings: ExternalCompactionSettingsSlice;
  readonly thread: Pick<OrchestrationV2AppThread, "id" | "coordinatorMode">;
  readonly run: Pick<OrchestrationV2Run, "id" | "providerInstanceId">;
  readonly usedTokens: number;
  readonly completedToolCalls: number;
  readonly isSlashCommand: boolean;
  readonly isNativeFork: boolean;
  readonly hasPendingNativeBackgroundWork: boolean;
  readonly hasPendingUserRequest: boolean;
  readonly autoContinuationCount: number;
}): MidTurnExternalCompactionBreakDecision {
  const policy = resolveExternalCompactionPolicy({
    settings: input.settings,
    instanceId: input.run.providerInstanceId,
    coordinatorMode: input.thread.coordinatorMode,
  });
  const usedTokens = Math.max(0, Math.floor(input.usedTokens));
  const completedToolCalls = Math.max(0, Math.floor(input.completedToolCalls));
  const autoContinuationCount = Math.max(0, Math.floor(input.autoContinuationCount));

  const skip = (
    reason: Extract<MidTurnExternalCompactionBreakDecision, { readonly action: "skip" }>["reason"],
  ): MidTurnExternalCompactionBreakDecision => ({
    action: "skip",
    reason,
    policy,
    usedTokens,
    completedToolCalls,
    autoContinuationCount,
  });

  if (!policy.enabled) {
    return skip("disabled");
  }
  if (policy.modelSelection === null) {
    return skip("missing_model_selection");
  }
  if (input.isSlashCommand) {
    return skip("slash_command");
  }
  if (input.isNativeFork) {
    return skip("native_fork");
  }
  if (input.hasPendingNativeBackgroundWork) {
    return skip("pending_background_work");
  }
  if (input.hasPendingUserRequest) {
    return skip("pending_user_request");
  }
  if (autoContinuationCount >= policy.midTurnMaxAutoContinuations) {
    return skip("max_auto_continuations_reached");
  }
  if (policy.midTurnBreakContextTokens === null && policy.midTurnMaxToolCalls === null) {
    return skip("mid_turn_disabled");
  }
  if (policy.midTurnBreakContextTokens !== null && usedTokens >= policy.midTurnBreakContextTokens) {
    return {
      action: "break",
      trigger: "context_tokens",
      policy,
      usedTokens,
      completedToolCalls,
      autoContinuationCount,
    };
  }
  if (policy.midTurnMaxToolCalls !== null && completedToolCalls >= policy.midTurnMaxToolCalls) {
    return {
      action: "break",
      trigger: "tool_calls",
      policy,
      usedTokens,
      completedToolCalls,
      autoContinuationCount,
    };
  }
  return skip("below_threshold");
}

const MID_TURN_COMPACTION_COUNTED_TOOL_ITEM_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> =
  new Set([
    "command_execution",
    "dynamic_tool",
    "file_change",
    "file_search",
    "web_search",
    "subagent",
  ]);

const MID_TURN_USER_BLOCKING_ITEM_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "user_input_request",
  "approval_request",
  "secret_request",
]);

export function buildMidTurnCompactionContinuationPrompt(
  decision: Extract<MidTurnExternalCompactionBreakDecision, { readonly action: "break" }>,
): string {
  const triggerDetail =
    decision.trigger === "context_tokens"
      ? `context reached ${decision.usedTokens.toLocaleString("en-US")} tokens (${decision.completedToolCalls} tool calls)`
      : `completed ${decision.completedToolCalls} tool calls (${decision.usedTokens.toLocaleString("en-US")} tokens)`;
  return `The prior turn paused automatically due to CoByte's mid-turn compaction guard (${decision.trigger}: ${triggerDetail}) and was compacted into a fresh session. Continue from the handoff summary, and delegate any remaining heavy Bash, git merge, build, or CI loops to L2/L1 where appropriate.`;
}

export function midTurnCompactionMessageId(sourceRunId: OrchestrationV2Run["id"]): MessageId {
  return MessageId.make(`message:midturn-compaction:${sourceRunId}`);
}

export interface MidTurnCompactionGuardHandle {
  readonly observeEvent: (
    event: ProviderAdapter.ProviderAdapterV2Event,
    context: {
      readonly rootTerminalSeen: boolean;
      readonly rootProviderTurnId: ProviderTurnId | null;
    },
  ) => Effect.Effect<void>;
  readonly onRootRunInterrupted: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly hasManualInterruptRequest: () => Effect.Effect<boolean, never>;
    readonly loadRunInterruptReason: () => Effect.Effect<string | undefined, never>;
  }) => Effect.Effect<void>;
}

/**
 * Per-run runtime monitor that observes live token usage and distinct completed tool items on a
 * root turn, safely interrupts once when `evaluateMidTurnExternalCompactionBreak` fires, and
 * enqueues a compacting auto-continuation on clean guard interruption.
 */
export function makeMidTurnCompactionGuard(input: {
  readonly run: OrchestrationV2Run;
  readonly appThread: OrchestrationV2AppThread;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly isSlashCommand: boolean;
  readonly isNativeFork: boolean;
  readonly getSettings: () => Effect.Effect<ExternalCompactionSettingsSlice | null>;
  readonly hasManualInterruptRequest: () => Effect.Effect<boolean, never>;
  readonly hasPendingNativeBackgroundWork: () => Effect.Effect<boolean, never>;
  readonly hasInFlightStreamingRequest?: () => Effect.Effect<boolean>;
  readonly interruptRootTurn: (providerTurnId: ProviderTurnId) => Effect.Effect<void>;
  readonly enqueueContinuation: (
    request: ProviderContinuationRequests.ProviderContinuationRequest,
  ) => Effect.Effect<void>;
}): MidTurnCompactionGuardHandle {
  const completedToolItemIds = new Set<TurnItemId>();
  const pendingRuntimeRequestIds = new Set<RuntimeRequestId>();
  const pendingUserItemIds = new Set<TurnItemId>();
  let latestUsedTokens = Math.max(0, input.providerThread.contextUsage?.usedTokens ?? 0);
  let pendingBreak: Extract<
    MidTurnExternalCompactionBreakDecision,
    { readonly action: "break" }
  > | null = null;
  let triggeredBreak: Extract<
    MidTurnExternalCompactionBreakDecision,
    { readonly action: "break" }
  > | null = null;
  let rootTurnTerminalObserved = false;
  let continuationEnqueued = false;
  const autoContinuationCount = input.run.midTurnCompactionContinuation?.continuationCount ?? 0;

  const isTerminalProviderTurn = (status: string): boolean =>
    status === "completed" ||
    status === "interrupted" ||
    status === "failed" ||
    status === "cancelled";

  return {
    observeEvent: Effect.fnUntraced(function* (event, context) {
      if (event.type === "turn.terminal" || context.rootTerminalSeen || rootTurnTerminalObserved) {
        rootTurnTerminalObserved = true;
        pendingBreak = null;
        return;
      }

      if (event.type === "runtime_request.updated") {
        if (
          event.runtimeRequest.kind !== "dynamic_tool_call" &&
          event.runtimeRequest.kind !== "auth_refresh"
        ) {
          if (event.runtimeRequest.status === "pending") {
            pendingRuntimeRequestIds.add(event.runtimeRequest.id);
          } else {
            pendingRuntimeRequestIds.delete(event.runtimeRequest.id);
          }
        }
        return;
      }

      let shouldEvaluate = false;
      let candidateTurnId: ProviderTurnId | null = context.rootProviderTurnId;

      if (
        event.type === "provider_turn.updated" &&
        event.providerTurn.providerThreadId === input.providerThread.id
      ) {
        if (isTerminalProviderTurn(event.providerTurn.status)) {
          if (
            context.rootProviderTurnId === null ||
            event.providerTurn.id === context.rootProviderTurnId
          ) {
            rootTurnTerminalObserved = true;
            pendingBreak = null;
          }
          return;
        }
        candidateTurnId ??= event.providerTurn.id;
        const usedTokens = event.providerTurn.tokenUsage?.usedTokens;
        if (typeof usedTokens === "number" && Number.isFinite(usedTokens) && usedTokens > 0) {
          const floored = Math.floor(usedTokens);
          if (floored > latestUsedTokens) {
            latestUsedTokens = floored;
          }
          shouldEvaluate = true;
        } else if (pendingBreak !== null) {
          shouldEvaluate = true;
        }
      } else if (
        event.type === "provider_thread.updated" &&
        event.providerThread.id === input.providerThread.id
      ) {
        const usedTokens = event.providerThread.contextUsage?.usedTokens;
        if (typeof usedTokens === "number" && Number.isFinite(usedTokens) && usedTokens > 0) {
          const floored = Math.floor(usedTokens);
          if (floored > latestUsedTokens) {
            latestUsedTokens = floored;
            shouldEvaluate = true;
          }
        }
        if (pendingBreak !== null) {
          shouldEvaluate = true;
        }
      } else if (
        event.type === "turn_item.updated" &&
        event.turnItem.threadId === input.run.threadId &&
        event.turnItem.runId === input.run.id
      ) {
        candidateTurnId ??= event.turnItem.providerTurnId;
        if (MID_TURN_USER_BLOCKING_ITEM_TYPES.has(event.turnItem.type)) {
          if (isOrchestrationV2WorkActive(event.turnItem.status)) {
            pendingUserItemIds.add(event.turnItem.id);
          } else {
            pendingUserItemIds.delete(event.turnItem.id);
          }
          return;
        }
        if (!isOrchestrationV2WorkActive(event.turnItem.status)) {
          if (MID_TURN_COMPACTION_COUNTED_TOOL_ITEM_TYPES.has(event.turnItem.type)) {
            const prevSize = completedToolItemIds.size;
            completedToolItemIds.add(event.turnItem.id);
            if (completedToolItemIds.size > prevSize) {
              shouldEvaluate = true;
            }
          }
          if (pendingBreak !== null) {
            shouldEvaluate = true;
          }
        }
      } else if (
        event.type === "message.updated" &&
        event.message.threadId === input.run.threadId &&
        event.message.runId === input.run.id &&
        event.message.role === "assistant" &&
        !event.message.streaming &&
        pendingBreak !== null
      ) {
        shouldEvaluate = true;
      } else if (
        event.type === "steer.updated" &&
        event.threadId === input.run.threadId &&
        event.runId === input.run.id &&
        event.status !== "pending" &&
        pendingBreak !== null
      ) {
        shouldEvaluate = true;
      } else if (
        event.type === "background_work.updated" &&
        !event.pending &&
        pendingBreak !== null
      ) {
        shouldEvaluate = true;
      }

      if (
        !shouldEvaluate ||
        triggeredBreak !== null ||
        rootTurnTerminalObserved ||
        context.rootTerminalSeen ||
        candidateTurnId === null
      ) {
        return;
      }

      if (yield* input.hasManualInterruptRequest()) {
        pendingBreak = null;
        return;
      }

      const settings = yield* input.getSettings();
      if (settings === null) return;

      const pendingBackgroundWork = yield* input
        .hasPendingNativeBackgroundWork()
        .pipe(Effect.catchCause(() => Effect.succeed(true)));

      const decision = evaluateMidTurnExternalCompactionBreak({
        settings,
        thread: input.appThread,
        run: input.run,
        usedTokens: latestUsedTokens,
        completedToolCalls: completedToolItemIds.size,
        isSlashCommand: input.isSlashCommand,
        isNativeFork: input.isNativeFork,
        hasPendingNativeBackgroundWork: pendingBackgroundWork,
        hasPendingUserRequest: pendingRuntimeRequestIds.size > 0 || pendingUserItemIds.size > 0,
        autoContinuationCount,
      });

      if (decision.action !== "break") {
        if (
          decision.reason !== "pending_user_request" &&
          decision.reason !== "pending_background_work"
        ) {
          pendingBreak = null;
        }
        return;
      }

      const inFlightStreaming =
        input.hasInFlightStreamingRequest === undefined
          ? false
          : yield* input
              .hasInFlightStreamingRequest()
              .pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(false),
                ),
              );

      if (inFlightStreaming) {
        const wasPending = pendingBreak !== null;
        pendingBreak = decision;
        if (!wasPending) {
          yield* Effect.logInfo("orchestration-v2.midturn-compaction-guard.deferred-streaming", {
            threadId: input.run.threadId,
            runId: input.run.id,
            providerTurnId: candidateTurnId,
            trigger: decision.trigger,
            usedTokens: decision.usedTokens,
            completedToolCalls: decision.completedToolCalls,
            autoContinuationCount: decision.autoContinuationCount,
          });
        }
        return;
      }

      if (yield* input.hasManualInterruptRequest()) {
        pendingBreak = null;
        return;
      }

      pendingBreak = null;
      triggeredBreak = decision;
      yield* Effect.logInfo("orchestration-v2.midturn-compaction-guard.triggered", {
        threadId: input.run.threadId,
        runId: input.run.id,
        providerTurnId: candidateTurnId,
        trigger: decision.trigger,
        usedTokens: decision.usedTokens,
        completedToolCalls: decision.completedToolCalls,
        autoContinuationCount: decision.autoContinuationCount,
      });
      yield* input.interruptRootTurn(candidateTurnId).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("orchestration-v2.midturn-compaction-guard.interrupt-failed", {
              threadId: input.run.threadId,
              runId: input.run.id,
              cause,
            }),
        ),
      );
    }),
    onRootRunInterrupted: Effect.fn("MidTurnCompactionGuard.onRootRunInterrupted")(
      function* (finalInput) {
        if (triggeredBreak === null || continuationEnqueued) {
          return;
        }
        if (pendingRuntimeRequestIds.size > 0 || pendingUserItemIds.size > 0) {
          return;
        }
        if (yield* finalInput.hasManualInterruptRequest()) {
          return;
        }
        if ((yield* finalInput.loadRunInterruptReason()) !== undefined) {
          return;
        }
        continuationEnqueued = true;
        const decision = triggeredBreak;
        const detail = buildMidTurnCompactionContinuationPrompt(decision);
        const midTurnCompaction: OrchestrationV2MidTurnCompactionContinuation = {
          sourceRunId: input.run.id,
          continuationCount: decision.autoContinuationCount + 1,
          trigger: decision.trigger,
          usedTokens: decision.usedTokens,
          completedToolCalls: decision.completedToolCalls,
        };
        yield* input.enqueueContinuation({
          threadId: input.run.threadId,
          providerThreadId: finalInput.providerThread.id,
          driver: finalInput.providerThread.driver,
          delivery: "message_text",
          messageId: midTurnCompactionMessageId(input.run.id),
          detail,
          notification: {
            source: { kind: "system" },
            outcome: "updated",
            summary: "Paused turn for mid-turn external compaction",
            detail,
          },
          midTurnCompaction,
        });
      },
    ),
  };
}

export type ProviderHandoffExternalSummaryDecision =
  | {
      readonly useExternalSummary: true;
      readonly summaryReason: ContinuationSummaryReason;
    }
  | {
      readonly useExternalSummary: false;
      readonly reason: "disabled" | "missing_model_selection" | "fits_portable_budget";
    };

/**
 * Decides whether a cross-provider or `model_relay` return-to-main handoff should use the
 * unified external structured summarizer instead of the raw 16k portable transcript selector.
 */
export function shouldUseExternalSummaryForProviderHandoff(input: {
  readonly policy: ResolvedExternalCompactionPolicy;
  readonly isModelRelayReturn: boolean;
  readonly rawHistoryBytes: number;
  readonly portableBudgetBytes: number;
}): ProviderHandoffExternalSummaryDecision {
  if (!input.policy.enabled) {
    return { useExternalSummary: false, reason: "disabled" };
  }
  if (input.policy.modelSelection === null) {
    return { useExternalSummary: false, reason: "missing_model_selection" };
  }
  if (input.isModelRelayReturn) {
    return { useExternalSummary: true, summaryReason: "model_relay_return" };
  }
  if (input.rawHistoryBytes > input.portableBudgetBytes) {
    return { useExternalSummary: true, summaryReason: "provider_handoff" };
  }
  return { useExternalSummary: false, reason: "fits_portable_budget" };
}

export const EXTERNAL_COMPACTION_SUMMARY_MESSAGE_KIND = "external_compaction_summary";

export function isExternalContinuationSummaryHandoff(
  handoff: Pick<OrchestrationV2ContextHandoff, "history">,
): boolean {
  return (
    handoff.history?.messages.some(
      (message) => message.kind === EXTERNAL_COMPACTION_SUMMARY_MESSAGE_KIND,
    ) === true
  );
}
