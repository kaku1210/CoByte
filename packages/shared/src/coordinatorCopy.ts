import type {
  CoordinatorExecutionRoute,
  CoordinatorReviewMode,
  CoordinatorSceneMode,
  CoordinatorStrategy,
  CoordinatorSwitchDeliveryKind,
  CoordinatorSwitchReceiptStatus,
  CoordinatorTier,
  CoordinatorTierResolutionSource,
  ModelObservationSource,
  ModelTargetOrigin,
} from "@cobyte/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export const COORDINATOR_STRATEGY_LABELS = {
  off: msg("Normal chat"),
  auto: msg("Auto"),
  model_relay: msg("Model relay"),
  background_split: msg("Background split"),
  split_and_relay: msg("Split + relay"),
} as const satisfies Record<CoordinatorStrategy, string>;

export const COORDINATOR_STRATEGY_DESCRIPTIONS = {
  off: msg("Handle messages directly in this chat without auto-routing or delegation."),
  auto: msg(
    "Let the main session pick direct work, model relay, background split, or split + relay based on acceptance criteria.",
  ),
  model_relay: msg(
    "Plan and verify in this main chat while handing off sequential implementation stages to the pinned execution model.",
  ),
  background_split: msg(
    "Delegate independently verifiable modules or investigations in parallel and verify their evidence here.",
  ),
  split_and_relay: msg(
    "Split independent branches in parallel and apply model relay inside branches with long routine execution.",
  ),
} as const satisfies Record<CoordinatorStrategy, string>;

export const COORDINATOR_ROUTE_LABELS = {
  direct: msg("Main session"),
  model_relay: msg("Model relay"),
  background_split: msg("Background split"),
  split_and_relay: msg("Split + relay"),
} as const satisfies Record<CoordinatorExecutionRoute, string>;

export const COORDINATOR_REVIEW_MODE_LABELS = {
  auto: msg("Auto"),
  off: msg("Off"),
  single_turn: msg("Single-pass review"),
  deep: msg("Deep review"),
} as const satisfies Record<CoordinatorReviewMode, string>;

export const COORDINATOR_REVIEW_STAGE_LABELS = {
  design: msg("At design sign-off"),
  delivery: msg("Before feature delivery"),
} as const;

export const COORDINATOR_REVIEW_STATUS_LABELS = {
  pending: msg("Review pending"),
  passed: msg("Passed"),
  changes_requested: msg("Changes required"),
  needs_evidence: msg("Needs evidence"),
  blocked: msg("Blocked"),
  failed: msg("Failed"),
  cancelled: msg("Cancelled"),
  stale: msg("Stale"),
} as const;

export const COORDINATOR_SWITCH_RECEIPT_LABELS = {
  pending: msg("Pending"),
  delivered: msg("Delivered"),
  adopted: msg("Adopted"),
  saved_for_next_task: msg("Saved for next task"),
} as const satisfies Record<CoordinatorSwitchReceiptStatus, string>;

export const COORDINATOR_SWITCH_DELIVERY_DESCRIPTIONS = {
  immediate: msg("Strategy saved for this session."),
  safe_steer: msg("Short instruction delivered to the active turn; awaiting adoption."),
  queued_next_stage: msg("Saved; applies at the next turn or stage boundary."),
  tool_in_progress_defer: msg(
    "Active tool finishes first; new strategy applies at the next stage.",
  ),
  post_completion_preference: msg("Saved as the preference for the next task."),
} as const satisfies Record<CoordinatorSwitchDeliveryKind, string>;

export const COORDINATOR_TIER_ROLE_LABELS = {
  L0: msg("L0 Coordinator"),
  L1: msg("L1 Task Lead"),
  L2: msg("L2 Worker"),
} as const satisfies Record<CoordinatorTier, string>;

export const COORDINATOR_TIER_SHORT_ROLE_LABELS = {
  L0: msg("Plan & coordinate"),
  L1: msg("Module lead"),
  L2: msg("Light execution"),
} as const satisfies Record<CoordinatorTier, string>;

export const COORDINATOR_SCENE_MODE_LABELS = {
  code: msg("Code"),
  general: msg("General"),
} as const satisfies Record<CoordinatorSceneMode, string>;

export const COORDINATOR_TIER_SOURCE_LABELS = {
  thread_override: msg("This thread"),
  template_configured: msg("Pinned"),
  root_thread: msg("Follows current"),
  dynamic_available: msg("Follows current"),
  fallback_available: msg("Fallback"),
  unavailable: msg("Unavailable"),
} as const satisfies Record<CoordinatorTierResolutionSource, string>;

export const MODEL_TARGET_ORIGIN_LABELS = {
  user_explicit: msg("User specified"),
  thread_override: msg("Thread override"),
  template_configured: msg("Template pin"),
  follow_current: msg("Follow current"),
  model_proposed: msg("Model proposed"),
  stage_relay: msg("Stage relay"),
  review_only: msg("Review only"),
  legacy_inherit: msg("Inherited"),
} as const satisfies Record<ModelTargetOrigin, string>;

export const MODEL_OBSERVATION_SOURCE_LABELS = {
  provider_turn_receipt: msg("Provider receipt"),
  provider_usage_record: msg("Native usage"),
  provider_request_echo: msg("Request echo only"),
  late_usage_backfill: msg("Late usage backfill"),
  unknown: msg("Unknown"),
} as const satisfies Record<ModelObservationSource, string>;

export function coordinatorStrategyLabel(
  strategy: CoordinatorStrategy | "legacy",
  resolve: MFunctionType = mFallback,
): string {
  if (strategy === "legacy") {
    return resolve(msg("Legacy coordinator"));
  }
  return resolve(COORDINATOR_STRATEGY_LABELS[strategy]);
}

export function coordinatorRouteLabel(
  route: CoordinatorExecutionRoute,
  resolve: MFunctionType = mFallback,
): string {
  return resolve(COORDINATOR_ROUTE_LABELS[route]);
}

export function coordinatorSwitchReceiptLabel(
  status: CoordinatorSwitchReceiptStatus,
  resolve: MFunctionType = mFallback,
): string {
  return resolve(COORDINATOR_SWITCH_RECEIPT_LABELS[status]);
}

export function coordinatorSwitchDeliveryDescription(
  kind: CoordinatorSwitchDeliveryKind,
  resolve: MFunctionType = mFallback,
): string {
  return resolve(COORDINATOR_SWITCH_DELIVERY_DESCRIPTIONS[kind]);
}

export function coordinatorReviewModeLabel(
  mode: CoordinatorReviewMode,
  resolve: MFunctionType = mFallback,
): string {
  return resolve(COORDINATOR_REVIEW_MODE_LABELS[mode]);
}

export function coordinatorReviewStageLabel(
  stage: "design" | "delivery",
  resolve: MFunctionType = mFallback,
): string {
  return resolve(COORDINATOR_REVIEW_STAGE_LABELS[stage]);
}

export function coordinatorReviewStatusLabel(
  status: keyof typeof COORDINATOR_REVIEW_STATUS_LABELS,
  resolve: MFunctionType = mFallback,
): string {
  return resolve(COORDINATOR_REVIEW_STATUS_LABELS[status]);
}

export function modelTargetOriginLabel(
  origin: ModelTargetOrigin,
  resolve: MFunctionType = mFallback,
): string {
  return resolve(MODEL_TARGET_ORIGIN_LABELS[origin]);
}

export function modelObservationSourceLabel(
  source: ModelObservationSource,
  resolve: MFunctionType = mFallback,
): string {
  return resolve(MODEL_OBSERVATION_SOURCE_LABELS[source]);
}
