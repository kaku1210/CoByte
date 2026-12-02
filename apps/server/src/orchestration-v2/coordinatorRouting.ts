// @effect-diagnostics nodeBuiltinImport:off -- Stage handoff file verification checks referenced workspace paths on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
  IsoDateTime,
  isTaskChildLineage,
  resolveThreadCoordinatorStrategy,
  type CoordinatorExecutionRoute,
  type CoordinatorPolicySource,
  type CoordinatorReviewMode,
  type CoordinatorReviewRecord,
  type CoordinatorReviewStatus,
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
  type ServerSettings,
  type ThreadCoordinatorMode,
} from "@cobyte/contracts";
import { captureInvocationAccountingSnapshot } from "@cobyte/shared/coordinatorAccounting";
import { resolveCoordinatorSwitchPresetInstruction } from "@cobyte/shared/coordinatorSwitchInstructions";
import * as DateTime from "effect/DateTime";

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
  >;
}): string | undefined {
  const { thread, runs, runId, command } = input;
  if (command.coordinatorTaskId !== undefined && command.coordinatorTaskId.trim().length > 0) {
    return command.coordinatorTaskId;
  }
  const mode = thread.coordinatorMode;
  const latestRun = runs.at(-1);
  if (mode?.enabled === true) {
    const existingTaskId = mode.activeTaskId ?? latestRun?.coordinatorTaskId;
    const isContinuationStep =
      command.coordinatorStepKind !== undefined &&
      CONTINUATION_STEP_KINDS.has(command.coordinatorStepKind);
    const hasContinuationLink =
      command.senderThreadId !== undefined ||
      command.restartContinuationOfRunId !== undefined ||
      command.manualContinuationOfRunId !== undefined ||
      command.usageLimitContinuationOfRunId !== undefined;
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
    | "senderThreadId"
    | "restartContinuationOfRunId"
    | "manualContinuationOfRunId"
    | "usageLimitContinuationOfRunId"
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
  };
}

export function buildInitialAttemptTargetFields(input: {
  readonly modelSelection: ModelSelection;
  readonly metadata: CoordinatorRunMetadata;
  readonly settings?:
    | Pick<ServerSettings, "coordinatorModelProfiles" | "usageBillingPlans">
    | undefined;
  readonly timestampMs?: number | null | undefined;
}): Pick<
  OrchestrationV2RunAttempt,
  | "expectedTarget"
  | "expectedTargetSource"
  | "dispatchedTarget"
  | "tierClassAtInvocation"
  | "billingModeAtInvocation"
  | "billingAccountIdAtInvocation"
  | "connectionRateSnapshot"
> {
  const snapshot =
    input.settings === undefined
      ? undefined
      : captureInvocationAccountingSnapshot({
          providerInstanceId: input.modelSelection.instanceId,
          model: input.modelSelection.model,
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
    ...(snapshot?.tierClassAtInvocation === undefined
      ? {}
      : { tierClassAtInvocation: snapshot.tierClassAtInvocation }),
    ...(snapshot?.billingModeAtInvocation === undefined
      ? {}
      : { billingModeAtInvocation: snapshot.billingModeAtInvocation }),
    ...(snapshot?.billingAccountIdAtInvocation === undefined
      ? {}
      : { billingAccountIdAtInvocation: snapshot.billingAccountIdAtInvocation }),
    ...(snapshot?.connectionRateSnapshot === undefined
      ? {}
      : { connectionRateSnapshot: snapshot.connectionRateSnapshot }),
  };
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

/**
 * Evaluates a user-initiated collaboration strategy or tier change, handling both idle
 * and mid-run switches without interrupting active tool calls or emitting extra model calls.
 */
export function evaluateCoordinatorModeSwitch(
  input: EvaluateCoordinatorModeSwitchInput,
): EvaluatedCoordinatorModeSwitch {
  const {
    thread,
    nextMode,
    activeRun,
    activeTurnItems,
    supportsActiveSteering,
    activeSteeringInterruptsTools,
    now,
  } = input;

  const previousMode = thread.coordinatorMode ?? null;
  const previousStrategy = resolveThreadCoordinatorStrategy(previousMode);
  const rawNextStrategy = resolveThreadCoordinatorStrategy(nextMode);
  const nextStrategy: CoordinatorStrategy =
    rawNextStrategy === "legacy" ? "background_split" : rawNextStrategy;
  const effectiveLocale =
    input.clientLocale ?? nextMode?.preferredLocale ?? previousMode?.preferredLocale ?? "en";
  const nowIso = IsoDateTime.make(DateTime.formatIso(now));
  const isRunning = activeRun !== undefined && ACTIVE_RUN_STATUSES.has(activeRun.status);

  // Internal route/stage/review persistence should not trigger a mid-run strategy switch steer.
  const isPolicyMetadataOnlyUpdate =
    nextMode !== null &&
    previousMode !== null &&
    (nextMode.source === "model_auto" ||
      (previousStrategy === nextStrategy &&
        previousMode.enabled === nextMode.enabled &&
        previousMode.templateId === nextMode.templateId &&
        JSON.stringify(previousMode.tierModelOverrides ?? null) ===
          JSON.stringify(nextMode.tierModelOverrides ?? null)));
  if (isPolicyMetadataOnlyUpdate) {
    const merged: ThreadCoordinatorMode = {
      ...previousMode,
      ...nextMode,
      policyVersion: previousMode.policyVersion ?? nextMode.policyVersion ?? 1,
      residentMainModelSelection:
        nextMode.residentMainModelSelection ??
        previousMode.residentMainModelSelection ??
        thread.modelSelection,
      preferredLocale: effectiveLocale,
    };
    return {
      coordinatorMode: merged,
      switchReceipt: merged.switchReceipt ?? null,
      steeringInstruction: null,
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
  const relayPermitted =
    nextStrategy === "auto" || nextStrategy === "model_relay" || nextStrategy === "split_and_relay";
  const nextHasTierOverrides =
    nextMode !== null && Object.prototype.hasOwnProperty.call(nextMode, "tierModelOverrides");
  const nextTierModelOverrides = nextHasTierOverrides
    ? nextMode.tierModelOverrides
    : previousMode?.tierModelOverrides;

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
    ...previousMode,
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
  return {
    ...adopted,
    activeTaskId: taskId,
    activeRoute: route,
    activeRouteRationale: decision.rationale,
    ...(stageId === undefined ? {} : { activeStageId: stageId }),
    routeHistory: history,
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
  readonly taskId: string;
  readonly kind: "plan" | "delivery";
  readonly artifactVersion: string;
  readonly status: CoordinatorReviewStatus;
  readonly verdictSummary: string;
  readonly blockingFindings?: ReadonlyArray<string> | undefined;
  readonly missingEvidence?: ReadonlyArray<string> | undefined;
  readonly reviewerModelSelection?: ModelSelection | null | undefined;
  readonly reviewRunId?: string | undefined;
  readonly interactionMode: ProviderInteractionMode;
  readonly forceRerun?: boolean | undefined;
  readonly now: DateTime.Utc;
}

export interface EvaluatedCoordinatorReviewAction {
  readonly skipped: boolean;
  readonly reused: boolean;
  readonly effectiveMode: CoordinatorReviewMode;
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
 * Records or reuses an independent plan/delivery review outcome while honoring review mode,
 * task + artifact + policy deduplication, failure preservation, and plan-only boundaries.
 */
export function evaluateCoordinatorReviewAction(
  input: EvaluateCoordinatorReviewActionInput,
): EvaluatedCoordinatorReviewAction {
  const { mode, taskId, kind, artifactVersion, interactionMode, now } = input;
  const effectiveMode: CoordinatorReviewMode =
    kind === "plan"
      ? (mode.reviewSettings?.planReview ?? "auto")
      : (mode.reviewSettings?.deliveryReview ?? "auto");
  const stopAfterPlanDelivery = kind === "plan" && interactionMode === "plan";
  const nowIso = IsoDateTime.make(DateTime.formatIso(now));

  if (effectiveMode === "off") {
    return {
      skipped: true,
      reused: false,
      effectiveMode,
      stopAfterPlanDelivery,
      record: null,
      updatedMode: mode,
    };
  }

  const concreteMode: "single_turn" | "deep" = effectiveMode === "deep" ? "deep" : "single_turn";
  const priorRecords: ReadonlyArray<CoordinatorReviewRecord> = [
    ...(mode.reviewHistory ?? []),
    ...(mode.latestReview &&
    !(mode.reviewHistory ?? []).some((item) => item.reviewId === mode.latestReview?.reviewId)
      ? [mode.latestReview]
      : []),
  ];

  // Only reuse a prior pass when task, phase, artifact identity/version, and review policy all match,
  // attributable reviewer evidence exists, AND the incoming review is not reporting a failure/block.
  let reusable: CoordinatorReviewRecord | undefined;
  if (input.forceRerun !== true && input.status === "passed") {
    for (let i = priorRecords.length - 1; i >= 0; i -= 1) {
      const candidate = priorRecords[i]!;
      if (
        candidate.taskId === taskId &&
        candidate.kind === kind &&
        candidate.artifactVersion === artifactVersion &&
        candidate.mode === concreteMode &&
        candidate.status === "passed" &&
        hasAttributableReviewerEvidence(candidate)
      ) {
        reusable = candidate;
        break;
      }
    }
  }

  if (reusable !== undefined) {
    const reusedRecord: CoordinatorReviewRecord = {
      ...reusable,
      reusedFromReviewId: reusable.reusedFromReviewId ?? reusable.reviewId,
      completedAt: nowIso,
    };
    return {
      skipped: false,
      reused: true,
      effectiveMode,
      stopAfterPlanDelivery,
      record: reusedRecord,
      updatedMode: { ...mode, latestReview: reusedRecord },
    };
  }

  const record: CoordinatorReviewRecord = {
    reviewId: `review:${taskId}:${kind}:${DateTime.toEpochMillis(now)}`,
    taskId,
    kind,
    mode: concreteMode,
    artifactVersion,
    status: input.status,
    verdictSummary: input.verdictSummary.trim().slice(0, 600),
    ...(input.blockingFindings === undefined || input.blockingFindings.length === 0
      ? {}
      : { blockingFindings: input.blockingFindings.slice(0, 20) }),
    ...(input.missingEvidence === undefined || input.missingEvidence.length === 0
      ? {}
      : { missingEvidence: input.missingEvidence.slice(0, 20) }),
    ...(input.reviewerModelSelection
      ? {
          providerInstanceId: input.reviewerModelSelection.instanceId,
          model: input.reviewerModelSelection.model,
        }
      : {}),
    ...(input.reviewRunId !== undefined && input.reviewRunId.trim().length > 0
      ? { reviewRunId: input.reviewRunId.trim() }
      : {}),
    createdAt: nowIso,
    completedAt: nowIso,
  };

  const reviewHistory = [...priorRecords, record].slice(-MAX_REVIEW_HISTORY);

  return {
    skipped: false,
    reused: false,
    effectiveMode,
    stopAfterPlanDelivery,
    record,
    updatedMode: { ...mode, latestReview: record, reviewHistory },
  };
}
