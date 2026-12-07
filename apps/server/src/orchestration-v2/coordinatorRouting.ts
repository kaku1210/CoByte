// @effect-diagnostics nodeBuiltinImport:off -- Stage handoff file verification checks referenced workspace paths on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  DEFAULT_COORDINATOR_REVIEW_SETTINGS,
  DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
  IsoDateTime,
  isTaskChildLineage,
  resolveThreadCoordinatorStrategy,
  type CoordinatorExecutionRoute,
  type CoordinatorPolicySource,
  type CoordinatorReviewMethod,
  type CoordinatorReviewMode,
  type CoordinatorReviewRecord,
  type CoordinatorReviewSettings,
  type CoordinatorReviewStatus,
  type CoordinatorReviewTrigger,
  type CoordinatorRoleTemplateConfig,
  type CoordinatorRouteDecision,
  type CoordinatorStepKind,
  type CoordinatorStrategy,
  type CoordinatorSwitchDeliveryKind,
  type CoordinatorSwitchReceipt,
  type CoordinatorSwitchReceiptStatus,
  type ModelSelection,
  type ModelTargetOrigin,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2TurnItem,
  type ProviderInteractionMode,
  type RunId,
  type ServerProvider,
  type ServerSettings,
  type ThreadCoordinatorMode,
} from "@cobyte/contracts";
import {
  resolveCoordinatorRoleTemplate,
  resolveEffectiveCoordinatorReviewSettings,
  type CoordinatorResolutionSettingsSlice,
} from "@cobyte/shared/coordinator";
import { captureInvocationAccountingSnapshot } from "@cobyte/shared/coordinatorAccounting";
import {
  resolveAiReviewPolicySwitchInstruction,
  resolveCoordinatorSwitchPresetInstruction,
} from "@cobyte/shared/coordinatorSwitchInstructions";
import * as DateTime from "effect/DateTime";
import { recordFullIdentityReviewOutcome } from "../review/AiReviewRuntimeService.ts";

function mergeReviewReceiptsByKey(
  previous: ReadonlyArray<CoordinatorReviewRecord> | undefined,
  incoming: ReadonlyArray<CoordinatorReviewRecord> | undefined,
): Array<CoordinatorReviewRecord> | undefined {
  if (previous === undefined && incoming === undefined) return undefined;
  const merged = [...(previous ?? [])];
  for (const next of incoming ?? []) {
    const idx = merged.findIndex(
      (entry) =>
        entry.reviewId === next.reviewId && (entry.attemptId ?? "") === (next.attemptId ?? ""),
    );
    if (idx >= 0) {
      merged[idx] = next;
    } else {
      merged.push(next);
    }
  }
  return merged.slice(-48);
}

function mergeReviewAttemptsById(
  previous: ThreadCoordinatorMode["reviewAttempts"],
  incoming: ThreadCoordinatorMode["reviewAttempts"],
): ThreadCoordinatorMode["reviewAttempts"] {
  if (previous === undefined && incoming === undefined) return undefined;
  const merged = [...(previous ?? [])];
  for (const next of incoming ?? []) {
    const idx = merged.findIndex((entry) => entry.attemptId === next.attemptId);
    if (idx >= 0) {
      merged[idx] = next;
    } else {
      merged.push(next);
    }
  }
  return merged.slice(-96);
}

function sameOneTimeOverrideIdentity(
  left: CoordinatorReviewSettings["oneTimeOverride"],
  right: CoordinatorReviewSettings["oneTimeOverride"],
): boolean {
  if (!left || !right) return false;
  if (left.overrideId && right.overrideId) {
    return left.overrideId === right.overrideId;
  }
  return (
    left.requestedAt === right.requestedAt &&
    left.stage === right.stage &&
    (left.method ?? null) === (right.method ?? null) &&
    (left.artifactScope ?? null) === (right.artifactScope ?? null)
  );
}

const ACTIVE_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

const ACTIVE_TOOL_ITEM_TYPES = new Set<string>([
  "command_execution",
  "file_change",
  "mcp_tool_call",
  "tool_call",
  "dynamic_tool",
  "dynamic_tool_call",
]);

const CONTINUATION_STEP_KINDS = new Set<CoordinatorStepKind>([
  "relay",
  "delegate",
  "review_plan",
  "review_delivery",
  "rework",
  "verify",
]);

const MAX_ROUTE_HISTORY = 24;
const MAX_REVIEW_HISTORY = 16;

function hasInProgressToolCall(turnItems: ReadonlyArray<OrchestrationV2TurnItem>): boolean {
  return turnItems.some(
    (item) =>
      (item.status === "running" || item.status === "pending") &&
      ACTIVE_TOOL_ITEM_TYPES.has(item.type),
  );
}

/**
 * Allocates or reuses a top-level `coordinatorTaskId` so main-session planning, stage relays,
 * subagents, reviews, and rework roll up to one task while a fresh goal after completion starts a new task.
 */
function resolveCoordinatorTaskIdForRun(input: {
  readonly thread: OrchestrationV2AppThread;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly runId: RunId;
  readonly command: Pick<
    Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
    | "coordinatorTaskId"
    | "coordinatorStepKind"
    | "senderThreadId"
    | "restartContinuationOfRunId"
    | "manualContinuationOfRunId"
    | "usageLimitContinuationOfRunId"
    | "midTurnCompactionContinuation"
  >;
}): string | undefined {
  const { thread, runs, runId, command } = input;
  if (command.coordinatorTaskId !== undefined && command.coordinatorTaskId.trim().length > 0) {
    return command.coordinatorTaskId;
  }
  const mode = thread.coordinatorMode;
  const latestRun = runs.at(-1);
  const hasReviewTracking =
    mode?.reviewSettings !== undefined ||
    mode?.activeTaskId != null ||
    command.coordinatorStepKind === "review_plan" ||
    command.coordinatorStepKind === "review_delivery";
  if (mode?.enabled === true || hasReviewTracking) {
    const existingTaskId = mode?.activeTaskId ?? latestRun?.coordinatorTaskId;
    const isContinuationStep =
      command.coordinatorStepKind !== undefined &&
      CONTINUATION_STEP_KINDS.has(command.coordinatorStepKind);
    const hasContinuationLink =
      command.senderThreadId !== undefined ||
      command.restartContinuationOfRunId !== undefined ||
      command.manualContinuationOfRunId !== undefined ||
      command.usageLimitContinuationOfRunId !== undefined ||
      command.midTurnCompactionContinuation !== undefined;
    const hasActiveRun = runs.some((run) => ACTIVE_RUN_STATUSES.has(run.status));
    const isThreadSettled = thread.settledOverride === "settled" || thread.settledAt !== null;
    if (
      existingTaskId !== undefined &&
      (isContinuationStep || hasContinuationLink || hasActiveRun) &&
      !isThreadSettled
    ) {
      return existingTaskId;
    }
    return `task:${runId}`;
  }
  if (isTaskChildLineage(thread.lineage)) {
    return latestRun?.coordinatorTaskId;
  }
  return undefined;
}

export interface CoordinatorRunMetadata {
  readonly coordinatorTaskId?: string | undefined;
  readonly coordinatorStageId?: string | undefined;
  readonly coordinatorRoute?: CoordinatorExecutionRoute | undefined;
  readonly coordinatorStepKind?: CoordinatorStepKind | undefined;
  readonly expectedTarget?: ModelSelection | null | undefined;
  readonly expectedTargetSource?: ModelTargetOrigin | undefined;
  readonly fallbackUsed?: boolean | undefined;
  readonly fallbackReason?: string | null | undefined;
}

export function buildCoordinatorRunMetadata(input: {
  readonly thread: OrchestrationV2AppThread;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly runId: RunId;
  readonly modelSelection: ModelSelection;
  readonly command: Pick<
    Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
    | "coordinatorTaskId"
    | "coordinatorStageId"
    | "coordinatorRoute"
    | "coordinatorStepKind"
    | "expectedTarget"
    | "expectedTargetSource"
    | "fallbackUsed"
    | "fallbackReason"
    | "senderThreadId"
    | "restartContinuationOfRunId"
    | "manualContinuationOfRunId"
    | "usageLimitContinuationOfRunId"
    | "midTurnCompactionContinuation"
  >;
}): CoordinatorRunMetadata {
  const { thread, runs, runId, modelSelection, command } = input;
  const coordinatorTaskId = resolveCoordinatorTaskIdForRun({ thread, runs, runId, command });
  const mode = thread.coordinatorMode;
  const coordinatorStageId = command.coordinatorStageId ?? mode?.activeStageId ?? undefined;
  const coordinatorRoute: CoordinatorExecutionRoute | undefined =
    command.coordinatorRoute ??
    (mode?.enabled === true ? (mode.activeRoute ?? "direct") : undefined);
  const coordinatorStepKind: CoordinatorStepKind | undefined =
    command.coordinatorStepKind ?? (mode?.enabled === true ? "direct" : undefined);
  const expectedTarget = command.expectedTarget ?? modelSelection;
  const expectedTargetSource: ModelTargetOrigin =
    command.expectedTargetSource ?? (mode?.enabled === true ? "follow_current" : "legacy_inherit");

  return {
    ...(coordinatorTaskId === undefined ? {} : { coordinatorTaskId }),
    ...(coordinatorStageId === undefined ? {} : { coordinatorStageId }),
    ...(coordinatorRoute === undefined ? {} : { coordinatorRoute }),
    ...(coordinatorStepKind === undefined ? {} : { coordinatorStepKind }),
    expectedTarget,
    expectedTargetSource,
    ...(command.fallbackUsed === undefined ? {} : { fallbackUsed: command.fallbackUsed }),
    ...(command.fallbackReason === undefined ? {} : { fallbackReason: command.fallbackReason }),
  };
}

export function buildInitialAttemptTargetFields(input: {
  readonly modelSelection: ModelSelection;
  readonly metadata: CoordinatorRunMetadata;
  readonly canonicalModel?: string | undefined;
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
  readonly modelAliases?:
    | Readonly<Record<string, string>>
    | ReadonlyMap<string, string>
    | undefined;
  readonly settings?:
    | Pick<ServerSettings, "coordinatorModelProfiles" | "usageBillingPlans">
    | undefined;
  readonly timestampMs?: number | null | undefined;
}): Pick<
  OrchestrationV2RunAttempt,
  | "expectedTarget"
  | "expectedTargetSource"
  | "dispatchedTarget"
  | "canonicalModelAtInvocation"
  | "tierClassAtInvocation"
  | "billingModeAtInvocation"
  | "billingModeSourceAtInvocation"
  | "billingAccountIdAtInvocation"
  | "connectionRateSnapshot"
  | "rateUnavailableAtInvocation"
> {
  const snapshot =
    input.settings === undefined
      ? undefined
      : captureInvocationAccountingSnapshot({
          providerInstanceId: input.modelSelection.instanceId,
          model: input.modelSelection.model,
          ...(input.canonicalModel === undefined ? {} : { canonicalModel: input.canonicalModel }),
          ...(input.providers === undefined ? {} : { providers: input.providers }),
          ...(input.modelAliases === undefined ? {} : { modelAliases: input.modelAliases }),
          modelProfiles: input.settings.coordinatorModelProfiles,
          billingPlans: Object.values(input.settings.usageBillingPlans),
          timestampMs: input.timestampMs,
        });
  return {
    ...(input.metadata.expectedTarget === undefined
      ? {}
      : { expectedTarget: input.metadata.expectedTarget }),
    ...(input.metadata.expectedTargetSource === undefined
      ? {}
      : { expectedTargetSource: input.metadata.expectedTargetSource }),
    dispatchedTarget: input.modelSelection,
    ...(snapshot?.canonicalModelAtInvocation === undefined
      ? {}
      : { canonicalModelAtInvocation: snapshot.canonicalModelAtInvocation }),
    ...(snapshot?.tierClassAtInvocation === undefined
      ? {}
      : { tierClassAtInvocation: snapshot.tierClassAtInvocation }),
    ...(snapshot?.billingModeAtInvocation === undefined
      ? {}
      : { billingModeAtInvocation: snapshot.billingModeAtInvocation }),
    ...(snapshot?.billingModeSourceAtInvocation === undefined
      ? {}
      : { billingModeSourceAtInvocation: snapshot.billingModeSourceAtInvocation }),
    ...(snapshot?.billingAccountIdAtInvocation === undefined
      ? {}
      : { billingAccountIdAtInvocation: snapshot.billingAccountIdAtInvocation }),
    ...(snapshot?.connectionRateSnapshot === undefined
      ? {}
      : { connectionRateSnapshot: snapshot.connectionRateSnapshot }),
    ...(snapshot?.rateUnavailableAtInvocation === undefined
      ? {}
      : { rateUnavailableAtInvocation: snapshot.rateUnavailableAtInvocation }),
  };
}

/** True when a run returns execution from a `model_relay` / `split_and_relay` stage back to the resident main model. */
export function isModelRelayReturnToMainRun(
  run: Pick<OrchestrationV2Run, "coordinatorRoute" | "coordinatorStepKind"> | undefined,
): boolean {
  if (run === undefined) return false;
  return (
    run.coordinatorStepKind === "verify" &&
    (run.coordinatorRoute === "model_relay" || run.coordinatorRoute === "split_and_relay")
  );
}

export interface EvaluateCoordinatorModeSwitchInput {
  readonly thread: OrchestrationV2AppThread;
  readonly nextMode: ThreadCoordinatorMode | null;
  readonly activeRun: OrchestrationV2Run | undefined;
  readonly activeTurnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly supportsActiveSteering: boolean;
  readonly activeSteeringInterruptsTools: boolean;
  readonly commandId?: string | undefined;
  readonly clientLocale?: string | undefined;
  readonly now: DateTime.Utc;
}

export interface EvaluatedCoordinatorModeSwitch {
  readonly coordinatorMode: ThreadCoordinatorMode | null;
  readonly switchReceipt: CoordinatorSwitchReceipt | null;
  readonly steeringInstruction: string | null;
}

function defaultRouteForStrategy(strategy: CoordinatorStrategy): CoordinatorExecutionRoute {
  switch (strategy) {
    case "model_relay":
      return "model_relay";
    case "background_split":
      return "background_split";
    case "split_and_relay":
      return "split_and_relay";
    case "auto":
    case "off":
      return "direct";
  }
}

function stripCoordinatorSessionOverrides(mode: ThreadCoordinatorMode): ThreadCoordinatorMode {
  const {
    tierModelOverrides: _tiers,
    conditionalRoutes: _routes,
    fallbackModelSelection: _fallback,
    instructionsOverride: _instructions,
    childRuntimeMode: _childRuntime,
    reviewSettings: _review,
    clearSessionOverrides: _clear,
    ...rest
  } = mode;
  return rest;
}

/**
 * Evaluates a user-initiated collaboration strategy or tier change, handling both idle
 * and mid-run switches without interrupting active tool calls or emitting extra model calls.
 */
export function evaluateCoordinatorModeSwitch(
  input: EvaluateCoordinatorModeSwitchInput,
): EvaluatedCoordinatorModeSwitch {
  const {
    thread,
    nextMode: rawNextMode,
    activeRun,
    activeTurnItems,
    supportsActiveSteering,
    activeSteeringInterruptsTools,
    now,
  } = input;

  const previousMode = thread.coordinatorMode ?? null;
  const clearingSessionOverrides =
    rawNextMode !== null &&
    rawNextMode.clearSessionOverrides === true &&
    rawNextMode.source !== "model_auto";
  const nextMode: ThreadCoordinatorMode | null =
    rawNextMode === null
      ? null
      : (() => {
          const { clearSessionOverrides: _clear, ...rest } = rawNextMode;
          return rest;
        })();
  const mergeBasePreviousMode: ThreadCoordinatorMode | null =
    previousMode === null
      ? null
      : clearingSessionOverrides
        ? stripCoordinatorSessionOverrides(previousMode)
        : previousMode;
  const previousStrategy = resolveThreadCoordinatorStrategy(previousMode);
  const rawNextStrategy = resolveThreadCoordinatorStrategy(nextMode);
  const nextStrategy: CoordinatorStrategy =
    rawNextStrategy === "legacy" ? "background_split" : rawNextStrategy;
  const effectiveLocale =
    input.clientLocale ?? nextMode?.preferredLocale ?? previousMode?.preferredLocale ?? "en";
  const nowIso = IsoDateTime.make(DateTime.formatIso(now));
  const isRunning = activeRun !== undefined && ACTIVE_RUN_STATUSES.has(activeRun.status);

  const previousReview: CoordinatorReviewSettings =
    previousMode?.reviewSettings ?? DEFAULT_COORDINATOR_REVIEW_SETTINGS;
  const nextReview: CoordinatorReviewSettings = clearingSessionOverrides
    ? (nextMode?.reviewSettings ?? DEFAULT_COORDINATOR_REVIEW_SETTINGS)
    : (nextMode?.reviewSettings ??
      previousMode?.reviewSettings ??
      DEFAULT_COORDINATOR_REVIEW_SETTINGS);
  const reviewPolicyChanged =
    nextMode !== null &&
    (previousReview.planReview !== nextReview.planReview ||
      previousReview.deliveryReview !== nextReview.deliveryReview ||
      JSON.stringify(previousReview.oneTimeOverride ?? null) !==
        JSON.stringify(nextReview.oneTimeOverride ?? null));
  const collaborationChanged =
    previousStrategy !== nextStrategy ||
    (previousMode?.enabled ?? false) !== (nextMode?.enabled ?? false) ||
    (previousMode !== null &&
      nextMode !== null &&
      (previousMode.templateId !== nextMode.templateId ||
        JSON.stringify(previousMode.tierModelOverrides ?? null) !==
          JSON.stringify(nextMode.tierModelOverrides ?? null)));

  // Internal route/stage/review receipt persistence should not trigger a mid-run steer,
  // and must preserve concurrent user policy edits plus sibling review receipts/attempts.
  const isPolicyMetadataOnlyUpdate =
    nextMode !== null &&
    (nextMode.source === "model_auto" || (!collaborationChanged && !reviewPolicyChanged));
  if (isPolicyMetadataOnlyUpdate) {
    const preserveUserOwnedFields = nextMode.source === "model_auto" && previousMode !== null;
    const prevSettings = mergeBasePreviousMode?.reviewSettings;
    const nextSettings = nextMode.reviewSettings;
    let mergedReviewSettings: CoordinatorReviewSettings | undefined =
      preserveUserOwnedFields && prevSettings !== undefined
        ? { ...prevSettings }
        : nextSettings !== undefined
          ? { ...prevSettings, ...nextSettings }
          : prevSettings;
    if (preserveUserOwnedFields && prevSettings !== undefined && nextSettings !== undefined) {
      // Allow model_auto only to mark the exact matching oneTimeOverride/authorizedRepairGrant consumed.
      if (
        prevSettings.oneTimeOverride &&
        nextSettings.oneTimeOverride &&
        nextSettings.oneTimeOverride.consumedAt !== undefined &&
        sameOneTimeOverrideIdentity(prevSettings.oneTimeOverride, nextSettings.oneTimeOverride)
      ) {
        mergedReviewSettings = {
          ...mergedReviewSettings!,
          oneTimeOverride: {
            ...prevSettings.oneTimeOverride,
            consumedAt: nextSettings.oneTimeOverride.consumedAt,
          },
        };
      }
      if (
        prevSettings.authorizedRepairGrant &&
        nextSettings.authorizedRepairGrant &&
        nextSettings.authorizedRepairGrant.consumedAt !== undefined &&
        prevSettings.authorizedRepairGrant.grantId === nextSettings.authorizedRepairGrant.grantId
      ) {
        mergedReviewSettings = {
          ...mergedReviewSettings!,
          authorizedRepairGrant: {
            ...prevSettings.authorizedRepairGrant,
            consumedAt: nextSettings.authorizedRepairGrant.consumedAt,
          },
        };
      }
    }
    const mergedReceipts = mergeReviewReceiptsByKey(
      previousMode?.reviewReceipts,
      nextMode.reviewReceipts,
    );
    const mergedAttempts = mergeReviewAttemptsById(
      previousMode?.reviewAttempts,
      nextMode.reviewAttempts,
    );
    const merged: ThreadCoordinatorMode = {
      ...mergeBasePreviousMode,
      ...nextMode,
      ...(preserveUserOwnedFields
        ? {
            enabled: previousMode.enabled,
            strategy: previousMode.strategy,
            templateId: previousMode.templateId,
            ...(previousMode.tierModelOverrides !== undefined
              ? { tierModelOverrides: previousMode.tierModelOverrides }
              : {}),
            ...(previousMode.conditionalRoutes !== undefined
              ? { conditionalRoutes: previousMode.conditionalRoutes }
              : {}),
            ...(previousMode.fallbackModelSelection !== undefined
              ? { fallbackModelSelection: previousMode.fallbackModelSelection }
              : {}),
            ...(previousMode.instructionsOverride !== undefined
              ? { instructionsOverride: previousMode.instructionsOverride }
              : {}),
            ...(previousMode.childRuntimeMode !== undefined
              ? { childRuntimeMode: previousMode.childRuntimeMode }
              : nextMode.childRuntimeMode !== undefined
                ? { childRuntimeMode: undefined }
                : {}),
            ...(previousMode.scope !== undefined ? { scope: previousMode.scope } : {}),
            ...(previousMode.source !== undefined ? { source: previousMode.source } : {}),
          }
        : {}),
      ...(mergedReviewSettings !== undefined ? { reviewSettings: mergedReviewSettings } : {}),
      policyVersion: previousMode?.policyVersion ?? nextMode.policyVersion ?? 1,
      residentMainModelSelection:
        nextMode.residentMainModelSelection ??
        previousMode?.residentMainModelSelection ??
        thread.modelSelection,
      preferredLocale: effectiveLocale,
      ...(mergedReceipts !== undefined ? { reviewReceipts: mergedReceipts } : {}),
      ...(mergedAttempts !== undefined ? { reviewAttempts: mergedAttempts } : {}),
    };
    return {
      coordinatorMode: merged,
      switchReceipt: merged.switchReceipt ?? null,
      steeringInstruction: null,
    };
  }

  // Review-policy-only edit (in ordinary chat OR coordinator mode, idle OR mid-run):
  // persists immediately, keeps collaboration strategy and main chat model unchanged,
  // leaves in-flight review attempts untouched, and notifies a steering-capable live run.
  if (nextMode !== null && !collaborationChanged && reviewPolicyChanged) {
    const policyVersion = (previousMode?.policyVersion ?? 0) + 1;
    let deliveryKind: CoordinatorSwitchDeliveryKind;
    let status: CoordinatorSwitchReceiptStatus;
    let steeringInstruction: string | null = null;
    let reason: string;

    if (!isRunning) {
      deliveryKind = "immediate";
      status = "adopted";
      reason = "AI Review policy saved for the next review decision.";
    } else if (hasInProgressToolCall(activeTurnItems) || activeSteeringInterruptsTools) {
      deliveryKind = "tool_in_progress_defer";
      status = "pending";
      reason =
        "A tool call is running; the updated AI Review policy applies at the next pending review decision.";
    } else if (supportsActiveSteering) {
      deliveryKind = "safe_steer";
      status = "delivered";
      steeringInstruction = resolveAiReviewPolicySwitchInstruction({
        planReview: nextReview.planReview,
        deliveryReview: nextReview.deliveryReview,
        clientLocale: effectiveLocale,
      });
      reason = "Delivered AI Review policy update to the active run for pending decisions.";
    } else {
      deliveryKind = "queued_next_stage";
      status = "pending";
      reason =
        "Active session does not support mid-turn steering; updated AI Review policy applies to the next pending review decision.";
    }

    const boundTaskId =
      nextMode.activeTaskId ?? previousMode?.activeTaskId ?? activeRun?.coordinatorTaskId ?? null;
    const boundStageId =
      nextMode.activeStageId ??
      previousMode?.activeStageId ??
      activeRun?.coordinatorStageId ??
      null;
    const switchReceipt: CoordinatorSwitchReceipt = {
      policyVersion,
      requestedStrategy: nextStrategy,
      status,
      deliveryKind,
      boundTaskId,
      boundRunId: activeRun?.id ?? null,
      boundStageId,
      ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
      clientLocale: effectiveLocale,
      ...(steeringInstruction === null ? {} : { presetInstruction: steeringInstruction }),
      reason,
      updatedAt: nowIso,
    };

    const mergedReceipts = mergeReviewReceiptsByKey(
      previousMode?.reviewReceipts,
      nextMode.reviewReceipts,
    );
    const mergedAttempts = mergeReviewAttemptsById(
      previousMode?.reviewAttempts,
      nextMode.reviewAttempts,
    );
    const merged: ThreadCoordinatorMode = {
      ...mergeBasePreviousMode,
      ...nextMode,
      enabled: previousMode?.enabled ?? nextMode.enabled,
      strategy: previousMode?.strategy ?? nextMode.strategy ?? nextStrategy,
      templateId:
        previousMode?.templateId ?? nextMode.templateId ?? DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      policyVersion,
      ...(clearingSessionOverrides
        ? nextMode.reviewSettings !== undefined
          ? { reviewSettings: nextMode.reviewSettings }
          : {}
        : {
            reviewSettings: {
              ...previousMode?.reviewSettings,
              ...nextReview,
              ...(previousMode?.reviewSettings?.authorizedRepairGrant !== undefined &&
              nextReview.authorizedRepairGrant === undefined
                ? { authorizedRepairGrant: previousMode.reviewSettings.authorizedRepairGrant }
                : {}),
            },
          }),
      residentMainModelSelection:
        previousMode?.residentMainModelSelection ??
        nextMode.residentMainModelSelection ??
        thread.modelSelection,
      preferredLocale: effectiveLocale,
      switchReceipt,
      ...(mergedReceipts !== undefined ? { reviewReceipts: mergedReceipts } : {}),
      ...(mergedAttempts !== undefined ? { reviewAttempts: mergedAttempts } : {}),
      ...(previousMode?.latestReview !== undefined && nextMode.latestReview === undefined
        ? { latestReview: previousMode.latestReview }
        : {}),
    };
    return {
      coordinatorMode: merged,
      switchReceipt,
      steeringInstruction,
    };
  }

  // Already in Normal chat (`off`) with no prior coordinator mode -> do not send a redundant steer.
  if (
    previousMode === null &&
    nextMode !== null &&
    nextMode.enabled === false &&
    nextStrategy === "off"
  ) {
    return {
      coordinatorMode: {
        ...nextMode,
        enabled: false,
        strategy: "off",
        policyVersion: 1,
        preferredLocale: effectiveLocale,
      },
      switchReceipt: null,
      steeringInstruction: null,
    };
  }

  // If turning collaboration off while idle, clear coordinator mode cleanly.
  if (nextMode === null && !isRunning) {
    return {
      coordinatorMode: null,
      switchReceipt: null,
      steeringInstruction: null,
    };
  }

  const policyVersion = (previousMode?.policyVersion ?? 0) + 1;

  let deliveryKind: CoordinatorSwitchDeliveryKind;
  let status: CoordinatorSwitchReceiptStatus;
  let steeringInstruction: string | null = null;
  let reason: string;

  if (!isRunning) {
    deliveryKind = "immediate";
    status = "adopted";
    reason = "Applied immediately for the next turn.";
  } else if (hasInProgressToolCall(activeTurnItems) || activeSteeringInterruptsTools) {
    deliveryKind = "tool_in_progress_defer";
    status = "pending";
    reason =
      "A tool call is currently running; the new collaboration strategy will apply at the next safe boundary.";
  } else if (supportsActiveSteering) {
    deliveryKind = "safe_steer";
    status = "delivered";
    steeringInstruction = resolveCoordinatorSwitchPresetInstruction(nextStrategy, effectiveLocale);
    reason = "Delivered safely to the active run for the next route decision.";
  } else {
    deliveryKind = "queued_next_stage";
    status = "pending";
    reason =
      "Active session does not support mid-turn steering; new collaboration strategy will apply at the next stage or turn.";
  }

  const boundTaskId =
    nextMode?.activeTaskId ?? previousMode?.activeTaskId ?? activeRun?.coordinatorTaskId ?? null;
  const boundStageId =
    nextMode?.activeStageId ?? previousMode?.activeStageId ?? activeRun?.coordinatorStageId ?? null;

  const switchReceipt: CoordinatorSwitchReceipt = {
    policyVersion,
    requestedStrategy: nextStrategy,
    status,
    deliveryKind,
    boundTaskId,
    boundRunId: activeRun?.id ?? null,
    boundStageId,
    ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
    clientLocale: effectiveLocale,
    ...(steeringInstruction === null ? {} : { presetInstruction: steeringInstruction }),
    reason,
    updatedAt: nowIso,
  };

  const residentMainModelSelection =
    nextMode?.residentMainModelSelection ??
    previousMode?.residentMainModelSelection ??
    thread.modelSelection;

  const baseEnabled = nextMode?.enabled === true;
  const strategyChanged = previousStrategy !== nextStrategy;
  const relayPermitted = nextStrategy === "auto";
  const nextHasTierOverrides =
    nextMode !== null && Object.prototype.hasOwnProperty.call(nextMode, "tierModelOverrides");
  const nextTierModelOverrides = nextHasTierOverrides
    ? nextMode.tierModelOverrides
    : mergeBasePreviousMode?.tierModelOverrides;
  const nextHasConditionalRoutes =
    nextMode !== null && Object.prototype.hasOwnProperty.call(nextMode, "conditionalRoutes");
  const nextConditionalRoutes = nextHasConditionalRoutes
    ? nextMode.conditionalRoutes
    : mergeBasePreviousMode?.conditionalRoutes;
  const nextHasFallbackModelSelection =
    nextMode !== null && Object.prototype.hasOwnProperty.call(nextMode, "fallbackModelSelection");
  const nextFallbackModelSelection = nextHasFallbackModelSelection
    ? nextMode.fallbackModelSelection
    : mergeBasePreviousMode?.fallbackModelSelection;
  const nextHasInstructionsOverride =
    nextMode !== null && Object.prototype.hasOwnProperty.call(nextMode, "instructionsOverride");
  const nextInstructionsOverride = nextHasInstructionsOverride
    ? nextMode.instructionsOverride
    : mergeBasePreviousMode?.instructionsOverride;
  const nextHasChildRuntimeMode =
    nextMode !== null && Object.prototype.hasOwnProperty.call(nextMode, "childRuntimeMode");
  const nextChildRuntimeMode = nextHasChildRuntimeMode
    ? nextMode.childRuntimeMode
    : mergeBasePreviousMode?.childRuntimeMode;

  const isRouteCompatibleWithStrategy = (
    route: CoordinatorExecutionRoute | null | undefined,
    strategy: CoordinatorStrategy,
  ): route is CoordinatorExecutionRoute => {
    if (route === undefined || route === null) return false;
    if (strategy === "off") return false;
    if (strategy === "background_split") {
      return route === "direct" || route === "background_split";
    }
    return true;
  };

  const resolvedActiveRoute: CoordinatorExecutionRoute | undefined = !baseEnabled
    ? undefined
    : isRouteCompatibleWithStrategy(nextMode?.activeRoute, nextStrategy)
      ? nextMode.activeRoute
      : !strategyChanged && isRouteCompatibleWithStrategy(previousMode?.activeRoute, nextStrategy)
        ? previousMode.activeRoute
        : defaultRouteForStrategy(nextStrategy);

  const preserveLegacySemantics = rawNextStrategy === "legacy";
  const resolvedMode: ThreadCoordinatorMode = {
    ...mergeBasePreviousMode,
    ...nextMode,
    enabled: baseEnabled,
    templateId:
      nextMode?.templateId ?? previousMode?.templateId ?? DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
    ...(preserveLegacySemantics ? { strategy: undefined } : { strategy: nextStrategy }),
    scope: nextMode?.scope ?? previousMode?.scope ?? "thread",
    source: nextMode?.source ?? "user_menu",
    policyVersion,
    residentMainModelSelection,
    preferredLocale: effectiveLocale,
    switchReceipt,
    ...(nextTierModelOverrides === undefined
      ? { tierModelOverrides: undefined }
      : { tierModelOverrides: nextTierModelOverrides }),
    ...(nextConditionalRoutes !== undefined
      ? { conditionalRoutes: nextConditionalRoutes }
      : nextHasConditionalRoutes
        ? { conditionalRoutes: undefined }
        : {}),
    ...(nextFallbackModelSelection !== undefined
      ? { fallbackModelSelection: nextFallbackModelSelection }
      : nextHasFallbackModelSelection
        ? { fallbackModelSelection: undefined }
        : {}),
    ...(nextInstructionsOverride !== undefined
      ? { instructionsOverride: nextInstructionsOverride }
      : nextHasInstructionsOverride
        ? { instructionsOverride: undefined }
        : {}),
    ...(nextChildRuntimeMode !== undefined
      ? { childRuntimeMode: nextChildRuntimeMode }
      : nextHasChildRuntimeMode
        ? { childRuntimeMode: undefined }
        : {}),
    ...(!baseEnabled || !relayPermitted
      ? {
          activeStageId: null,
          stageModelSelection: null,
        }
      : {}),
    ...(resolvedActiveRoute === undefined
      ? { activeRoute: undefined }
      : { activeRoute: resolvedActiveRoute }),
  };

  return {
    coordinatorMode: resolvedMode,
    switchReceipt,
    steeringInstruction,
  };
}

/**
 * Transitions a pending or delivered mid-run switch receipt to `adopted` once the next
 * execution step, route decision, delegation, or stage handoff takes effect.
 */
export function markCoordinatorSwitchAdopted(
  mode: ThreadCoordinatorMode | null | undefined,
  now: DateTime.Utc,
  activeTaskId?: string | undefined,
): ThreadCoordinatorMode | undefined {
  if (mode === null || mode === undefined) return undefined;
  const receipt = mode.switchReceipt;
  const needsReceiptUpdate =
    receipt !== undefined &&
    receipt !== null &&
    (receipt.status === "pending" || receipt.status === "delivered");
  const needsTaskIdUpdate = activeTaskId !== undefined && mode.activeTaskId !== activeTaskId;
  if (!needsReceiptUpdate && !needsTaskIdUpdate) {
    return undefined;
  }
  const nowIso = IsoDateTime.make(DateTime.formatIso(now));
  return {
    ...mode,
    ...(activeTaskId === undefined ? {} : { activeTaskId }),
    ...(needsReceiptUpdate
      ? {
          switchReceipt: {
            ...receipt,
            status: "adopted",
            boundTaskId: activeTaskId ?? receipt.boundTaskId,
            updatedAt: nowIso,
          },
        }
      : {}),
  };
}

/**
 * Appends a bounded route decision entry onto `ThreadCoordinatorMode`.
 */
export function appendCoordinatorRouteDecision(input: {
  readonly mode: ThreadCoordinatorMode;
  readonly taskId: string;
  readonly route: CoordinatorExecutionRoute;
  readonly rationale: string;
  readonly source?: CoordinatorPolicySource | undefined;
  readonly stageId?: string | undefined;
  readonly handoffModelSelection?: ModelSelection | null | undefined;
  readonly budgetConstraint?: string | null | undefined;
  readonly deadlineConstraint?: string | null | undefined;
  readonly planAuthorizedOnly?: boolean | undefined;
  readonly now: DateTime.Utc;
}): ThreadCoordinatorMode {
  const { mode, taskId, route, rationale, stageId, now } = input;
  const nowIso = IsoDateTime.make(DateTime.formatIso(now));
  const decision: CoordinatorRouteDecision = {
    taskId,
    ...(stageId === undefined ? {} : { stageId }),
    route,
    rationale: rationale.trim().slice(0, 400),
    policyVersion: mode.policyVersion ?? 1,
    source: input.source ?? "model_auto",
    ...(input.handoffModelSelection === undefined
      ? {}
      : { handoffModelSelection: input.handoffModelSelection }),
    ...(input.budgetConstraint === undefined ? {} : { budgetConstraint: input.budgetConstraint }),
    ...(input.deadlineConstraint === undefined
      ? {}
      : { deadlineConstraint: input.deadlineConstraint }),
    ...(input.planAuthorizedOnly === undefined
      ? {}
      : { planAuthorizedOnly: input.planAuthorizedOnly }),
    decidedAt: nowIso,
  };
  const history = [...(mode.routeHistory ?? []), decision].slice(-MAX_ROUTE_HISTORY);
  const adopted = markCoordinatorSwitchAdopted(mode, now, taskId) ?? mode;
  const routeSwitchMetrics =
    resolveThreadCoordinatorStrategy(mode) === "auto" &&
    mode.activeRoute === "direct" &&
    (route === "background_split" || route === "model_relay")
      ? {
          directToSplit:
            (mode.routeSwitchMetrics?.directToSplit ?? 0) + Number(route === "background_split"),
          directToRelay:
            (mode.routeSwitchMetrics?.directToRelay ?? 0) + Number(route === "model_relay"),
          lastSwitch: { from: mode.activeRoute, to: route, source: decision.source, at: now },
        }
      : mode.routeSwitchMetrics;
  return {
    ...adopted,
    activeTaskId: taskId,
    activeRoute: route,
    activeRouteRationale: decision.rationale,
    ...(stageId === undefined ? {} : { activeStageId: stageId }),
    routeHistory: history,
    ...(routeSwitchMetrics === undefined ? {} : { routeSwitchMetrics }),
  };
}

export interface StageHandoffFileCheckResult {
  readonly ok: boolean;
  readonly verifiedFiles: ReadonlyArray<string>;
  readonly missingFiles: ReadonlyArray<string>;
}

function isPathInsideCanonicalRoot(canonicalRoot: string, canonicalTarget: string): boolean {
  const caseInsensitive = NodePath.sep === "\\";
  const normalizedRoot = caseInsensitive ? canonicalRoot.toLowerCase() : canonicalRoot;
  const normalizedTarget = caseInsensitive ? canonicalTarget.toLowerCase() : canonicalTarget;
  const rel = NodePath.relative(normalizedRoot, normalizedTarget);
  if (rel === "") return false;
  if (rel === ".." || rel.startsWith(`..${NodePath.sep}`) || NodePath.isAbsolute(rel)) {
    return false;
  }
  return true;
}

/**
 * Verifies referenced workspace files exist as regular files strictly inside the canonical
 * workspace/project root before executing a stage-boundary handoff so a relay never passes
 * stale, fabricated, directory, or escaping symlink paths across models.
 */
export function verifyStageHandoffFiles(input: {
  readonly workspaceCwd: string | null | undefined;
  readonly referencedFiles: ReadonlyArray<string>;
}): StageHandoffFileCheckResult {
  const verifiedFiles: Array<string> = [];
  const missingFiles: Array<string> = [];

  let canonicalRoot: string | null = null;
  if (input.workspaceCwd && input.workspaceCwd.trim().length > 0) {
    try {
      const resolved = NodeFS.realpathSync(NodePath.resolve(input.workspaceCwd));
      if (NodeFS.statSync(resolved).isDirectory()) {
        canonicalRoot = resolved;
      }
    } catch {
      canonicalRoot = null;
    }
  }

  for (const rawPath of input.referencedFiles) {
    const trimmed = rawPath.trim();
    if (trimmed.length === 0) continue;
    if (canonicalRoot === null) {
      missingFiles.push(trimmed);
      continue;
    }
    const candidatePath = NodePath.isAbsolute(trimmed)
      ? NodePath.resolve(trimmed)
      : NodePath.resolve(canonicalRoot, trimmed);
    try {
      const canonicalTarget = NodeFS.realpathSync(candidatePath);
      const stat = NodeFS.statSync(canonicalTarget);
      if (stat.isFile() && isPathInsideCanonicalRoot(canonicalRoot, canonicalTarget)) {
        verifiedFiles.push(trimmed);
      } else {
        missingFiles.push(trimmed);
      }
    } catch {
      missingFiles.push(trimmed);
    }
  }

  return {
    ok: missingFiles.length === 0,
    verifiedFiles,
    missingFiles,
  };
}

export interface EvaluateCoordinatorReviewActionInput {
  readonly mode: ThreadCoordinatorMode;
  readonly template?: Pick<CoordinatorRoleTemplateConfig, "reviewSettings"> | null | undefined;
  readonly settings?:
    | Pick<
        CoordinatorResolutionSettingsSlice,
        | "coordinatorRoleTemplates"
        | "defaultCoordinatorRoleTemplateId"
        | "coordinatorReviewDefaults"
      >
    | undefined;
  readonly taskId: string;
  readonly kind: "plan" | "delivery";
  readonly artifactVersion: string;
  readonly status: CoordinatorReviewStatus;
  readonly verdictSummary: string;
  readonly blockingFindings?: ReadonlyArray<string> | undefined;
  readonly missingEvidence?: ReadonlyArray<string> | undefined;
  readonly reviewerModelSelection?: ModelSelection | null | undefined;
  readonly reviewRunId?: string | undefined;
  readonly trigger?: CoordinatorReviewTrigger | undefined;
  readonly method?: CoordinatorReviewMethod | undefined;
  readonly artifactScope?: string | undefined;
  readonly questionDigest?: string | undefined;
  readonly resolvedBindingRevision?: string | undefined;
  readonly protocolRevision?: string | undefined;
  readonly currentArtifactFingerprint?: string | null | undefined;
  readonly hostVerifiedRun?: boolean | undefined;
  readonly manualHandoff?: boolean | undefined;
  readonly manualHandoffVerifiedOrigin?: boolean | undefined;
  readonly interactionMode: ProviderInteractionMode;
  readonly forceRerun?: boolean | undefined;
  readonly now: DateTime.Utc;
}

export interface EvaluatedCoordinatorReviewAction {
  readonly skipped: boolean;
  readonly reused: boolean;
  readonly stale: boolean;
  readonly effectiveMode: CoordinatorReviewMode;
  readonly method: CoordinatorReviewMethod;
  readonly trigger: CoordinatorReviewTrigger;
  readonly stopAfterPlanDelivery: boolean;
  readonly record: CoordinatorReviewRecord | null;
  readonly updatedMode: ThreadCoordinatorMode;
}

function hasAttributableReviewerEvidence(record: CoordinatorReviewRecord): boolean {
  return (
    (record.providerInstanceId !== undefined &&
      record.providerInstanceId !== null &&
      record.model !== undefined &&
      record.model !== null &&
      record.model.trim().length > 0) ||
    (record.reviewRunId !== undefined &&
      record.reviewRunId !== null &&
      record.reviewRunId.trim().length > 0)
  );
}

/**
 * Records or reuses an independent plan/delivery review outcome using full-identity versioned
 * receipts while preserving backward compatibility for legacy `latestReview`-only threads.
 */
export function evaluateCoordinatorReviewAction(
  input: EvaluateCoordinatorReviewActionInput,
): EvaluatedCoordinatorReviewAction {
  const { mode, taskId, kind, artifactVersion, interactionMode, now } = input;
  const stage = kind === "delivery" ? "delivery" : "design";
  const trigger: CoordinatorReviewTrigger = input.trigger ?? "policy";
  const resolvedTemplate =
    input.template !== undefined
      ? input.template
      : input.settings !== undefined
        ? resolveCoordinatorRoleTemplate(input.settings, mode.templateId).template
        : undefined;
  const effectiveReviewSettings = resolveEffectiveCoordinatorReviewSettings({
    coordinatorMode: mode,
    template: resolvedTemplate,
    settings: input.settings,
  });
  const effectiveMode: CoordinatorReviewMode =
    kind === "plan" ? effectiveReviewSettings.planReview : effectiveReviewSettings.deliveryReview;

  // Bridge pre-Track-3b threads that only persisted `latestReview` without `reviewReceipts`.
  const bridgedReceipts: ReadonlyArray<CoordinatorReviewRecord> =
    mode.reviewReceipts && mode.reviewReceipts.length > 0
      ? mode.reviewReceipts
      : mode.latestReview
        ? [
            {
              ...mode.latestReview,
              provenanceSource:
                mode.latestReview.provenanceSource ??
                (mode.latestReview.reviewRunId ||
                (mode.latestReview.providerInstanceId && mode.latestReview.model)
                  ? "host_provider_run"
                  : "caller_unverified"),
            },
          ]
        : [];

  // Merge prior legacy `reviewHistory` and `latestReview` into `priorRecords` so unchanged
  // earlier passes remain reusable even after subsequent review outcomes on other phases/artifacts.
  const concreteMode: CoordinatorReviewMethod =
    input.method ?? (effectiveMode === "deep" ? "deep" : "single_turn");
  const priorRecords: ReadonlyArray<CoordinatorReviewRecord> = [
    ...(mode.reviewHistory ?? []),
    ...(mode.latestReview &&
    !(mode.reviewHistory ?? []).some((item) => item.reviewId === mode.latestReview?.reviewId)
      ? [mode.latestReview]
      : []),
  ];
  let reusableLegacy: CoordinatorReviewRecord | undefined;
  if (
    input.forceRerun !== true &&
    trigger === "policy" &&
    effectiveMode !== "off" &&
    input.status === "passed" &&
    input.questionDigest === undefined &&
    input.resolvedBindingRevision === undefined
  ) {
    for (let i = priorRecords.length - 1; i >= 0; i -= 1) {
      const candidate = priorRecords[i]!;
      if (
        candidate.identityKey === undefined &&
        candidate.taskId === taskId &&
        candidate.kind === kind &&
        candidate.artifactVersion === artifactVersion &&
        candidate.mode === concreteMode &&
        candidate.status === "passed" &&
        candidate.provenanceSource !== "caller_unverified" &&
        hasAttributableReviewerEvidence(candidate)
      ) {
        reusableLegacy = candidate;
        break;
      }
    }
  }
  if (reusableLegacy !== undefined) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(now));
    const reusedRecord: CoordinatorReviewRecord = {
      ...reusableLegacy,
      reusedFromReviewId: reusableLegacy.reusedFromReviewId ?? reusableLegacy.reviewId,
      originalReviewId: reusableLegacy.originalReviewId ?? reusableLegacy.reviewId,
      completedAt: nowIso,
    };
    return {
      skipped: false,
      reused: true,
      stale: false,
      effectiveMode,
      method: concreteMode,
      trigger,
      stopAfterPlanDelivery: kind === "plan" && interactionMode === "plan",
      record: reusedRecord,
      updatedMode: { ...mode, latestReview: reusedRecord },
    };
  }

  const outcome = recordFullIdentityReviewOutcome({
    mode:
      mode.reviewReceipts === undefined && bridgedReceipts.length > 0
        ? { ...mode, reviewReceipts: [...bridgedReceipts] }
        : mode,
    template: resolvedTemplate,
    settings: input.settings,
    taskId,
    stage,
    trigger,
    method: input.method,
    artifactScope: input.artifactScope,
    contentFingerprint: artifactVersion,
    questionDigest: input.questionDigest,
    resolvedBindingRevision: input.resolvedBindingRevision,
    protocolRevision: input.protocolRevision,
    status: input.status,
    verdictSummary: input.verdictSummary,
    blockingFindings: input.blockingFindings,
    missingEvidence: input.missingEvidence,
    currentArtifactFingerprint: input.currentArtifactFingerprint,
    reviewerModelSelection: input.reviewerModelSelection,
    reviewRunId: input.reviewRunId,
    hostVerifiedRun: input.hostVerifiedRun === true,
    manualHandoff: input.manualHandoff,
    manualHandoffVerifiedOrigin: input.manualHandoffVerifiedOrigin,
    interactionMode,
    forceRerun: input.forceRerun,
    now,
  });

  const reviewHistory =
    outcome.record !== null && !outcome.reused
      ? [...priorRecords, outcome.record].slice(-MAX_REVIEW_HISTORY)
      : mode.reviewHistory;

  return {
    skipped: outcome.skipped,
    reused: outcome.reused,
    stale: outcome.stale,
    effectiveMode: outcome.effectivePolicy,
    method: outcome.method,
    trigger: outcome.trigger,
    stopAfterPlanDelivery: outcome.stopAfterPlanDelivery,
    record: outcome.record,
    updatedMode: {
      ...outcome.updatedMode,
      ...(reviewHistory !== undefined ? { reviewHistory } : {}),
    },
  };
}
