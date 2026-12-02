import type {
  OrchestrationV2AppThread,
  OrchestrationV2ContextHandoff,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
} from "@cobyte/contracts";
import type { ContinuationSummaryReason } from "@cobyte/provider-core/server/textGeneration";
import {
  resolveExternalCompactionPolicy,
  type ExternalCompactionSettingsSlice,
  type ResolvedExternalCompactionPolicy,
} from "@cobyte/shared/externalCompaction";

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
  if (usedTokens < policy.triggerContextTokens) {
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
