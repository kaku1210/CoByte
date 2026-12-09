import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  RunId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { ExternalCompactionTriggerTokens } from "./externalCompaction.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

const COORDINATOR_ROLE_TEMPLATE_ID_MAX_LENGTH = 64;
const COORDINATOR_ROLE_TEMPLATE_NAME_MAX_LENGTH = 80;
const COORDINATOR_ROLE_TEMPLATE_DESCRIPTION_MAX_LENGTH = 240;
const COORDINATOR_ROLE_TEMPLATE_INSTRUCTIONS_MAX_LENGTH = 2000;
export const COORDINATOR_ROLE_TEMPLATE_MAX_COUNT = 32;
export const COORDINATOR_CONDITIONAL_ROUTE_MAX_COUNT = 5;
export const COORDINATOR_CONDITIONAL_ROUTE_CONDITION_MAX_LENGTH = 240;

export const CoordinatorConditionalRoute = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  condition: TrimmedNonEmptyString.check(
    Schema.isMaxLength(COORDINATOR_CONDITIONAL_ROUTE_CONDITION_MAX_LENGTH),
  ),
  target: ModelSelection,
});
export type CoordinatorConditionalRoute = typeof CoordinatorConditionalRoute.Type;

/**
 * Review execution policy for independent plan and delivery review checkpoints.
 */
export const CoordinatorReviewMode = Schema.Literals(["auto", "off", "single_turn", "deep"]);
export type CoordinatorReviewMode = typeof CoordinatorReviewMode.Type;

export const CoordinatorTemplateReviewSettings = Schema.Struct({
  planReview: Schema.optional(CoordinatorReviewMode),
  deliveryReview: Schema.optional(CoordinatorReviewMode),
  reviewModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
});
export type CoordinatorTemplateReviewSettings = typeof CoordinatorTemplateReviewSettings.Type;

export const CoordinatorRoleTemplateId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(COORDINATOR_ROLE_TEMPLATE_ID_MAX_LENGTH),
  Schema.isPattern(/^[^\p{Cc}]+$/u),
).pipe(Schema.brand("CoordinatorRoleTemplateId"));
export type CoordinatorRoleTemplateId = typeof CoordinatorRoleTemplateId.Type;

export const DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID: CoordinatorRoleTemplateId =
  CoordinatorRoleTemplateId.make("default");

export const GENERAL_BATCH_COORDINATOR_ROLE_TEMPLATE_ID: CoordinatorRoleTemplateId =
  CoordinatorRoleTemplateId.make("general-batch");

export const CoordinatorTier = Schema.Literals(["L0", "L1", "L2"]);
export type CoordinatorTier = typeof CoordinatorTier.Type;

export const CoordinatorSceneMode = Schema.Literals(["code", "general"]);
export type CoordinatorSceneMode = typeof CoordinatorSceneMode.Type;

export const CoordinatorDelegationStrategy = Schema.Literals(["tiered", "inherit_root"]);
export type CoordinatorDelegationStrategy = typeof CoordinatorDelegationStrategy.Type;

export const CoordinatorChildRuntimeMode = Schema.Literals([
  "inherit",
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);
export type CoordinatorChildRuntimeMode = typeof CoordinatorChildRuntimeMode.Type;

export const CoordinatorTierModelSelections = Schema.Struct({
  L0: Schema.NullOr(ModelSelection).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  L1: Schema.NullOr(ModelSelection).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  L2: Schema.NullOr(ModelSelection).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
});
export type CoordinatorTierModelSelections = typeof CoordinatorTierModelSelections.Type;

export const DEFAULT_COORDINATOR_TIER_MODEL_SELECTIONS: CoordinatorTierModelSelections = {
  L0: null,
  L1: null,
  L2: null,
};

/**
 * Persisted coordinator role template configuration stored under `ServerSettings.coordinatorRoleTemplates`.
 * All tier models default to `null` so runtime resolution follows the current coordinating thread
 * unless a tier is explicitly pinned.
 */
export const CoordinatorRoleTemplateConfig = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(COORDINATOR_ROLE_TEMPLATE_NAME_MAX_LENGTH)),
  description: TrimmedString.check(
    Schema.isMaxLength(COORDINATOR_ROLE_TEMPLATE_DESCRIPTION_MAX_LENGTH),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /** Scene mode controlling whether instructions include code/worktree guidance or general deliverable guidance. */
  mode: CoordinatorSceneMode.pipe(Schema.withDecodingDefault(Effect.succeed("code" as const))),
  tierModels: CoordinatorTierModelSelections.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_COORDINATOR_TIER_MODEL_SELECTIONS)),
  ),
  /** Constrain the coordinator to focus on decomposition, delegation, review, and synthesis. */
  preferDelegation: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** Legacy strategy field kept for backward compatibility with persisted settings. */
  delegationStrategy: CoordinatorDelegationStrategy.pipe(
    Schema.withDecodingDefault(Effect.succeed("tiered" as const)),
  ),
  /** Optional extra coordinator guidance appended when this template is active. */
  instructions: TrimmedString.check(
    Schema.isMaxLength(COORDINATOR_ROLE_TEMPLATE_INSTRUCTIONS_MAX_LENGTH),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /** Optional context-token threshold override for external compaction in coordinator mode. */
  externalCompactionTriggerTokens: Schema.optional(Schema.NullOr(ExternalCompactionTriggerTokens)),
  /** Optional default child runtime mode for delegated subtasks under this template. */
  childRuntimeMode: Schema.optional(CoordinatorChildRuntimeMode),
  /** Optional ordered conditional specialist routing rules (max 5). */
  conditionalRoutes: Schema.optional(
    Schema.Array(CoordinatorConditionalRoute).check(
      Schema.isMaxLength(COORDINATOR_CONDITIONAL_ROUTE_MAX_COUNT),
    ),
  ),
  /** Optional template-scoped AI Review policy & unified reviewer model binding. */
  reviewSettings: Schema.optional(CoordinatorTemplateReviewSettings),
  /** Optional template-scoped fallback model when a non-L0 tier or specialist hits quota/unavailability. */
  fallbackModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
});
export type CoordinatorRoleTemplateConfig = typeof CoordinatorRoleTemplateConfig.Type;

export const CoordinatorRoleTemplate = Schema.Struct({
  id: CoordinatorRoleTemplateId,
  builtIn: Schema.Boolean,
  ...CoordinatorRoleTemplateConfig.fields,
});
export type CoordinatorRoleTemplate = typeof CoordinatorRoleTemplate.Type;

export const CoordinatorRoleTemplatesMap = Schema.Record(
  CoordinatorRoleTemplateId,
  CoordinatorRoleTemplateConfig,
).check(
  Schema.makeFilter(
    (templates) =>
      Object.keys(templates).length <= COORDINATOR_ROLE_TEMPLATE_MAX_COUNT ||
      `At most ${COORDINATOR_ROLE_TEMPLATE_MAX_COUNT} coordinator role templates are allowed.`,
  ),
);
export type CoordinatorRoleTemplatesMap = typeof CoordinatorRoleTemplatesMap.Type;

export const BUILT_IN_COORDINATOR_ROLE_TEMPLATE_CONFIG: CoordinatorRoleTemplateConfig = {
  name: "Default Coordinator",
  description:
    "Coordinate engineering workflows: plan, delegate implementation to L1/L2, review outputs, and synthesize results.",
  mode: "code",
  tierModels: DEFAULT_COORDINATOR_TIER_MODEL_SELECTIONS,
  preferDelegation: true,
  delegationStrategy: "tiered",
  instructions: "",
  externalCompactionTriggerTokens: null,
  conditionalRoutes: [],
};

export const BUILT_IN_COORDINATOR_ROLE_TEMPLATE: CoordinatorRoleTemplate = {
  id: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
  builtIn: true,
  ...BUILT_IN_COORDINATOR_ROLE_TEMPLATE_CONFIG,
};

export const BUILT_IN_COORDINATOR_ROLE_TEMPLATES: ReadonlyArray<CoordinatorRoleTemplate> = [
  BUILT_IN_COORDINATOR_ROLE_TEMPLATE,
];

export const BUILT_IN_COORDINATOR_ROLE_TEMPLATE_BY_ID: ReadonlyMap<
  CoordinatorRoleTemplateId,
  CoordinatorRoleTemplate
> = new Map(BUILT_IN_COORDINATOR_ROLE_TEMPLATES.map((template) => [template.id, template]));

export function isBuiltInCoordinatorRoleTemplateId(id: string): id is CoordinatorRoleTemplateId {
  return BUILT_IN_COORDINATOR_ROLE_TEMPLATE_BY_ID.has(id as CoordinatorRoleTemplateId);
}

/**
 * Per-thread overrides for coordinator tiers (`L0`, `L1`, `L2`):
 * omitted inherits from template, `ModelSelection` pins for this thread, `null` forces follow-current.
 */
export const CoordinatorTierModelOverrides = Schema.Struct({
  L0: Schema.optional(Schema.NullOr(ModelSelection)),
  L1: Schema.optional(Schema.NullOr(ModelSelection)),
  L2: Schema.optional(Schema.NullOr(ModelSelection)),
});
export type CoordinatorTierModelOverrides = typeof CoordinatorTierModelOverrides.Type;

export const SELECTABLE_COORDINATOR_STRATEGIES = ["off", "auto", "background_split"] as const;
export type SelectableCoordinatorStrategy = (typeof SELECTABLE_COORDINATOR_STRATEGIES)[number];

/**
 * User-selected collaboration strategy in the composer menu.
 * New threads default to `"off"` (normal chat); enabling collaboration defaults to `"auto"`.
 * Legacy `"model_relay"` and `"split_and_relay"` remain decodable for historical SQLite events.
 */
export const CoordinatorStrategy = Schema.Literals([
  "off",
  "auto",
  "model_relay",
  "background_split",
  "split_and_relay",
]);
export type CoordinatorStrategy = typeof CoordinatorStrategy.Type;

/** Normalizes legacy persisted strategies (`model_relay` -> `auto`, `split_and_relay` -> `background_split`). */
export function normalizeCoordinatorStrategy(
  strategy: CoordinatorStrategy,
): SelectableCoordinatorStrategy {
  switch (strategy) {
    case "model_relay":
      return "auto";
    case "split_and_relay":
      return "background_split";
    case "off":
    case "auto":
    case "background_split":
      return strategy;
  }
}

/**
 * Concrete execution route adopted for the current step/stage of a task.
 * Kept separate from `CoordinatorStrategy` so UI and projections distinguish user policy from runtime route.
 */
export const CoordinatorExecutionRoute = Schema.Literals([
  "direct",
  "model_relay",
  "background_split",
  "split_and_relay",
]);
export type CoordinatorExecutionRoute = typeof CoordinatorExecutionRoute.Type;

export const CoordinatorPolicyScope = Schema.Literals(["thread", "task", "stage"]);
export type CoordinatorPolicyScope = typeof CoordinatorPolicyScope.Type;

export const CoordinatorPolicySource = Schema.Literals([
  "default",
  "user_menu",
  "user_instruction",
  "legacy_template",
  "model_auto",
]);
export type CoordinatorPolicySource = typeof CoordinatorPolicySource.Type;

export const CoordinatorStepKind = Schema.Literals([
  "plan",
  "direct",
  "relay",
  "delegate",
  "verify",
  "review_plan",
  "review_delivery",
  "rework",
]);
export type CoordinatorStepKind = typeof CoordinatorStepKind.Type;

export const CoordinatorSwitchReceiptStatus = Schema.Literals([
  "pending",
  "delivered",
  "adopted",
  "saved_for_next_task",
]);
export type CoordinatorSwitchReceiptStatus = typeof CoordinatorSwitchReceiptStatus.Type;

export const CoordinatorSwitchDeliveryKind = Schema.Literals([
  "immediate",
  "safe_steer",
  "queued_next_stage",
  "tool_in_progress_defer",
  "post_completion_preference",
]);
export type CoordinatorSwitchDeliveryKind = typeof CoordinatorSwitchDeliveryKind.Type;

/**
 * Server-owned receipt tracking when a mid-run collaboration mode change is persisted,
 * delivered as a short instruction, or adopted by a concrete execution action.
 */
export const CoordinatorSwitchReceipt = Schema.Struct({
  policyVersion: NonNegativeInt,
  requestedStrategy: CoordinatorStrategy,
  status: CoordinatorSwitchReceiptStatus,
  deliveryKind: CoordinatorSwitchDeliveryKind,
  boundTaskId: Schema.NullOr(TrimmedNonEmptyString),
  boundRunId: Schema.NullOr(TrimmedNonEmptyString),
  boundStageId: Schema.NullOr(TrimmedNonEmptyString),
  commandId: Schema.optional(TrimmedNonEmptyString),
  clientLocale: Schema.optional(TrimmedNonEmptyString),
  presetInstruction: Schema.optional(Schema.NullOr(Schema.String)),
  reason: Schema.optional(Schema.NullOr(Schema.String)),
  updatedAt: IsoDateTime,
});
export type CoordinatorSwitchReceipt = typeof CoordinatorSwitchReceipt.Type;

export const CoordinatorReviewStage = Schema.Literals(["design", "delivery"]);
export type CoordinatorReviewStage = typeof CoordinatorReviewStage.Type;

export const CoordinatorReviewMethod = Schema.Literals(["single_turn", "deep"]);
export type CoordinatorReviewMethod = typeof CoordinatorReviewMethod.Type;

export const CoordinatorReviewTrigger = Schema.Literals(["policy", "explicit_user_once"]);
export type CoordinatorReviewTrigger = typeof CoordinatorReviewTrigger.Type;

export const CoordinatorReviewVerdict = Schema.Literals([
  "pass",
  "changes_required",
  "needs_evidence",
]);
export type CoordinatorReviewVerdict = typeof CoordinatorReviewVerdict.Type;

export const CoordinatorReviewProvenanceSource = Schema.Literals([
  "host_single_pass_adapter",
  "host_deep_review_dispatch",
  "host_provider_run",
  "manual_handoff",
  "caller_unverified",
]);
export type CoordinatorReviewProvenanceSource = typeof CoordinatorReviewProvenanceSource.Type;

export const CoordinatorReviewEnforcedAccessMode = Schema.Literals([
  "isolated_packet_only",
  "scoped_readonly_workspace",
  "authorized_scoped_repair",
  "unverified",
]);
export type CoordinatorReviewEnforcedAccessMode = typeof CoordinatorReviewEnforcedAccessMode.Type;

/**
 * Explicit one-time review override (e.g., `$ai-review` or natural-language once request),
 * stored separately from persistent milestone policies so applying it never mutates saved choices.
 */
export const CoordinatorOneTimeReviewOverride = Schema.Struct({
  overrideId: Schema.optional(TrimmedNonEmptyString),
  stage: CoordinatorReviewStage,
  method: Schema.optional(Schema.NullOr(CoordinatorReviewMethod)),
  artifactScope: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  requestedAt: IsoDateTime,
  consumedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
});
export type CoordinatorOneTimeReviewOverride = typeof CoordinatorOneTimeReviewOverride.Type;

/**
 * Host-owned user authorization granting a bounded deep-review scoped repair over explicit
 * canonical workspace paths. Agents and MCP callers cannot self-mint this grant.
 */
export const CoordinatorAuthorizedRepairGrant = Schema.Struct({
  grantId: TrimmedNonEmptyString,
  stage: CoordinatorReviewStage,
  artifactScope: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  allowedPaths: Schema.Array(TrimmedNonEmptyString),
  grantedBy: Schema.Literal("user"),
  grantedAt: IsoDateTime,
  expiresAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  consumedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
});
export type CoordinatorAuthorizedRepairGrant = typeof CoordinatorAuthorizedRepairGrant.Type;

export const CoordinatorReviewSettings = Schema.Struct({
  planReview: CoordinatorReviewMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("auto" as const)),
  ),
  deliveryReview: CoordinatorReviewMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("auto" as const)),
  ),
  scope: Schema.optional(Schema.Literals(["task", "thread"])),
  planReviewScope: Schema.optional(Schema.Literals(["task", "thread"])),
  deliveryReviewScope: Schema.optional(Schema.Literals(["task", "thread"])),
  planReviewSource: Schema.optional(CoordinatorPolicySource),
  deliveryReviewSource: Schema.optional(CoordinatorPolicySource),
  oneTimeOverride: Schema.optional(Schema.NullOr(CoordinatorOneTimeReviewOverride)),
  authorizedRepairGrant: Schema.optional(Schema.NullOr(CoordinatorAuthorizedRepairGrant)),
  singleTurnModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  deepReviewModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  reviewModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  reviewOnlyInstanceIds: Schema.optional(Schema.Array(ProviderInstanceId)),
});
export type CoordinatorReviewSettings = typeof CoordinatorReviewSettings.Type;

export const DEFAULT_COORDINATOR_REVIEW_SETTINGS: CoordinatorReviewSettings = {
  planReview: "auto",
  deliveryReview: "auto",
};

export const CoordinatorReviewStatus = Schema.Literals([
  "pending",
  "passed",
  "changes_requested",
  "needs_evidence",
  "blocked",
  "failed",
  "cancelled",
  "stale",
]);
export type CoordinatorReviewStatus = typeof CoordinatorReviewStatus.Type;

export const CoordinatorReviewIdentity = Schema.Struct({
  rootTaskId: TrimmedNonEmptyString,
  stage: CoordinatorReviewStage,
  artifactScope: TrimmedNonEmptyString,
  contentFingerprint: TrimmedNonEmptyString,
  questionDigest: TrimmedNonEmptyString,
  method: CoordinatorReviewMethod,
  resolvedBindingRevision: TrimmedNonEmptyString,
  protocolRevision: TrimmedNonEmptyString,
});
export type CoordinatorReviewIdentity = typeof CoordinatorReviewIdentity.Type;

export const CoordinatorReviewFinding = Schema.Struct({
  severity: Schema.Literals(["blocking", "major", "minor", "info"]),
  affectedCriterion: Schema.optional(Schema.String),
  evidence: Schema.String,
  effect: Schema.optional(Schema.String),
  correctiveAction: Schema.optional(Schema.String),
  verificationCriterion: Schema.optional(Schema.String),
  ownerThreadId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  ownerRole: Schema.optional(Schema.String),
});
export type CoordinatorReviewFinding = typeof CoordinatorReviewFinding.Type;

export const CoordinatorReviewDependencyVersion = Schema.Struct({
  reference: TrimmedNonEmptyString,
  observedVersion: TrimmedNonEmptyString,
});
export type CoordinatorReviewDependencyVersion = typeof CoordinatorReviewDependencyVersion.Type;

export const CoordinatorReviewObservedUsage = Schema.Struct({
  uncachedInputTokens: NonNegativeInt,
  cachedInputTokens: NonNegativeInt,
  cacheCreationTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  reasoningTokens: NonNegativeInt,
  reportedCostUsd: Schema.optional(Schema.NullOr(Schema.Finite)),
});
export type CoordinatorReviewObservedUsage = typeof CoordinatorReviewObservedUsage.Type;

export const CoordinatorReviewRecord = Schema.Struct({
  reviewId: TrimmedNonEmptyString,
  taskId: Schema.optional(TrimmedNonEmptyString),
  kind: Schema.Literals(["plan", "delivery"]),
  mode: Schema.Literals(["single_turn", "deep"]),
  artifactVersion: TrimmedNonEmptyString,
  status: CoordinatorReviewStatus,
  verdictSummary: Schema.optional(Schema.NullOr(Schema.String)),
  blockingFindings: Schema.optional(Schema.Array(Schema.String)),
  advisoryFindings: Schema.optional(Schema.Array(Schema.String)),
  missingEvidence: Schema.optional(Schema.Array(Schema.String)),
  roundOrdinal: Schema.optional(PositiveInt),
  maxPolicyRounds: Schema.optional(PositiveInt),
  continuedFromReviewId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  continuedSameSession: Schema.optional(Schema.Boolean),
  stopRedispatching: Schema.optional(Schema.Boolean),
  escalatedToUser: Schema.optional(Schema.Boolean),
  providerInstanceId: Schema.optional(Schema.NullOr(ProviderInstanceId)),
  model: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  reviewRunId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  childThreadId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  reusedFromReviewId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  identityKey: Schema.optional(TrimmedNonEmptyString),
  identity: Schema.optional(CoordinatorReviewIdentity),
  attemptId: Schema.optional(TrimmedNonEmptyString),
  originalReviewId: Schema.optional(TrimmedNonEmptyString),
  originalAttemptId: Schema.optional(TrimmedNonEmptyString),
  trigger: Schema.optional(CoordinatorReviewTrigger),
  verdict: Schema.optional(Schema.NullOr(CoordinatorReviewVerdict)),
  provenanceSource: Schema.optional(CoordinatorReviewProvenanceSource),
  requestedBinding: Schema.optional(Schema.NullOr(ModelSelection)),
  resolvedBinding: Schema.optional(Schema.NullOr(ModelSelection)),
  observedModel: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  observedRawModel: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  observationSource: Schema.optional(
    Schema.Literals([
      "provider_turn_receipt",
      "provider_usage_record",
      "provider_request_echo",
      "late_usage_backfill",
      "unknown",
    ]),
  ),
  providerRequestId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  responseLanguage: Schema.optional(TrimmedNonEmptyString),
  enforcedAccessMode: Schema.optional(CoordinatorReviewEnforcedAccessMode),
  observedToolCalls: Schema.optional(NonNegativeInt),
  observedProviderCalls: Schema.optional(NonNegativeInt),
  workspaceAccessGranted: Schema.optional(Schema.Boolean),
  writeAccessAuthorizedScope: Schema.optional(Schema.Array(Schema.String)),
  findings: Schema.optional(Schema.Array(CoordinatorReviewFinding)),
  coveredCriteria: Schema.optional(Schema.Array(Schema.String)),
  limitations: Schema.optional(Schema.Array(Schema.String)),
  inspectedDependencies: Schema.optional(Schema.Array(CoordinatorReviewDependencyVersion)),
  nextOwner: Schema.optional(Schema.NullOr(Schema.String)),
  nextAction: Schema.optional(Schema.NullOr(Schema.String)),
  stale: Schema.optional(Schema.Boolean),
  staleReason: Schema.optional(Schema.NullOr(Schema.String)),
  blockedReason: Schema.optional(Schema.NullOr(Schema.String)),
  manualHandoffPacket: Schema.optional(Schema.NullOr(Schema.String)),
  observedUsage: Schema.optional(Schema.NullOr(CoordinatorReviewObservedUsage)),
  billingProvenanceVerified: Schema.optional(Schema.Boolean),
  reworkParentThreadId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  reworkTargetThreadId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  fallbackUsed: Schema.optional(Schema.Boolean),
  fallbackReason: Schema.optional(Schema.NullOr(Schema.String)),
  createdAt: IsoDateTime,
  completedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
});
export type CoordinatorReviewRecord = typeof CoordinatorReviewRecord.Type;

export const ModelTierClass = Schema.Literals(["premium", "standard", "economy", "unknown"]);
export type ModelTierClass = typeof ModelTierClass.Type;

export const BillingModeResolutionSource = Schema.Literals([
  "profile",
  "plan_inference",
  "provider_hint",
  "unknown",
]);
export type BillingModeResolutionSource = typeof BillingModeResolutionSource.Type;

export const CurrencyCode = TrimmedNonEmptyString.check(
  Schema.isMaxLength(16),
  Schema.isPattern(/^[A-Z]{3,8}$/),
);
export type CurrencyCode = typeof CurrencyCode.Type;

const NonNegativeFiniteRate = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

/**
 * Per-connection model rate snapshot (currency-aware, preserving custom cache read/write/1h pricing
 * and rate version so identical model names across different channels stay accurately priced).
 */
export const ConnectionModelRateSnapshot = Schema.Struct({
  currency: CurrencyCode.pipe(Schema.withDecodingDefault(Effect.succeed("USD"))),
  inputCostPerMillionTokens: NonNegativeFiniteRate,
  outputCostPerMillionTokens: NonNegativeFiniteRate,
  cacheReadCostPerMillionTokens: Schema.optionalKey(NonNegativeFiniteRate),
  cacheWriteCostPerMillionTokens: Schema.optionalKey(NonNegativeFiniteRate),
  cacheWrite1hCostPerMillionTokens: Schema.optionalKey(NonNegativeFiniteRate),
  rateVersion: Schema.optionalKey(TrimmedNonEmptyString),
  effectiveFrom: Schema.optionalKey(IsoDateTime),
});
export type ConnectionModelRateSnapshot = typeof ConnectionModelRateSnapshot.Type;

/**
 * Host-observed provider request accounting record for isolated text-only single-pass review calls,
 * including billed failures and explicit retries, projected once per distinct `attemptId` into
 * `TaskAccountingAttemptEntry`.
 */
export const CoordinatorReviewAttemptAccountingRecord = Schema.Struct({
  attemptId: TrimmedNonEmptyString,
  attemptOrdinal: PositiveInt,
  reviewId: TrimmedNonEmptyString,
  taskId: TrimmedNonEmptyString,
  stage: CoordinatorReviewStage,
  method: CoordinatorReviewMethod,
  providerInstanceId: ProviderInstanceId,
  requestedBinding: Schema.NullOr(ModelSelection),
  dispatchedTarget: ModelSelection,
  observedModel: Schema.NullOr(TrimmedNonEmptyString),
  observedRawModel: Schema.NullOr(TrimmedNonEmptyString),
  observationSource: Schema.Literals([
    "provider_turn_receipt",
    "provider_usage_record",
    "provider_request_echo",
    "late_usage_backfill",
    "unknown",
  ]),
  providerRequestId: Schema.NullOr(TrimmedNonEmptyString),
  usageAvailable: Schema.Boolean,
  usage: Schema.NullOr(CoordinatorReviewObservedUsage),
  status: Schema.Literals(["completed", "failed", "interrupted", "cancelled"]),
  startedAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
  runId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  /** Frozen invocation-time accounting snapshot so later settings edits do not reprice historical review calls. */
  canonicalModelAtInvocation: Schema.optional(TrimmedNonEmptyString),
  tierClassAtInvocation: Schema.optional(ModelTierClass),
  billingModeAtInvocation: Schema.optional(
    Schema.Literals(["subscription", "pay_as_you_go", "hybrid", "unknown"]),
  ),
  billingModeSourceAtInvocation: Schema.optional(BillingModeResolutionSource),
  billingAccountIdAtInvocation: Schema.optional(TrimmedNonEmptyString),
  connectionRateSnapshot: Schema.optional(ConnectionModelRateSnapshot),
  rateUnavailableAtInvocation: Schema.optional(Schema.Boolean),
});
export type CoordinatorReviewAttemptAccountingRecord =
  typeof CoordinatorReviewAttemptAccountingRecord.Type;

export const CoordinatorRouteDecision = Schema.Struct({
  taskId: TrimmedNonEmptyString,
  stageId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  route: CoordinatorExecutionRoute,
  rationale: Schema.String,
  policyVersion: NonNegativeInt,
  source: CoordinatorPolicySource,
  targetTier: Schema.optional(CoordinatorTier),
  handoffModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  budgetConstraint: Schema.optional(Schema.NullOr(Schema.String)),
  deadlineConstraint: Schema.optional(Schema.NullOr(Schema.String)),
  planAuthorizedOnly: Schema.optional(Schema.Boolean),
  decidedAt: IsoDateTime,
});
export type CoordinatorRouteDecision = typeof CoordinatorRouteDecision.Type;

/** Origin of the intended model target before dispatch resolution. */
export const ModelTargetOrigin = Schema.Literals([
  "user_explicit",
  "thread_override",
  "template_configured",
  "follow_current",
  "model_proposed",
  "stage_relay",
  "review_only",
  "legacy_inherit",
]);
export type ModelTargetOrigin = typeof ModelTargetOrigin.Type;

/**
 * Provenance of the observed model identity for an execution attempt.
 * Request-echo adapters supply dispatch evidence rather than independent provider verification.
 */
export const ModelObservationSource = Schema.Literals([
  "provider_turn_receipt",
  "provider_usage_record",
  "provider_request_echo",
  "late_usage_backfill",
  "unknown",
]);
export type ModelObservationSource = typeof ModelObservationSource.Type;

/**
 * Per-attempt execution target evidence separating expected target, concrete dispatched target,
 * and provider-verifiable observed model identity. Retained across retries and failures.
 */
export const AttemptModelEvidence = Schema.Struct({
  attemptId: TrimmedNonEmptyString,
  attemptOrdinal: PositiveInt,
  runId: Schema.optional(TrimmedNonEmptyString),
  stageId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  taskId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  expectedTarget: Schema.NullOr(ModelSelection),
  expectedSource: ModelTargetOrigin,
  dispatchedTarget: ModelSelection,
  dispatchedAt: IsoDateTime,
  observedModel: Schema.NullOr(TrimmedNonEmptyString),
  observedRawModel: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  observedCanonicalModel: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  observationSource: ModelObservationSource,
  observedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  mismatchDetected: Schema.Boolean,
  mismatchDetail: Schema.optional(Schema.NullOr(Schema.String)),
  backfilled: Schema.optional(Schema.Boolean),
  status: Schema.optional(TrimmedNonEmptyString),
});
export type AttemptModelEvidence = typeof AttemptModelEvidence.Type;

/**
 * Per-thread coordinator mode configuration persisted on `OrchestrationV2AppThread`
 * (for L0 root coordinators and L1 opt-in sub-coordinators).
 * Legacy records omitting `strategy` preserve existing template & override behavior until explicitly switched.
 */
export const CoordinatorAdvisoryState = Schema.Struct({
  runId: RunId,
  reconReads: NonNegativeInt,
  directExecutionOps: Schema.optional(NonNegativeInt),
  outputTokens: NonNegativeInt,
  emittedAt: Schema.DateTimeUtc,
});
export type CoordinatorAdvisoryState = typeof CoordinatorAdvisoryState.Type;

const CoordinatorRouteSwitchMetrics = Schema.Struct({
  directToSplit: NonNegativeInt,
  directToRelay: NonNegativeInt,
  lastSwitch: Schema.NullOr(
    Schema.Struct({
      from: CoordinatorExecutionRoute,
      to: CoordinatorExecutionRoute,
      source: CoordinatorPolicySource,
      at: Schema.DateTimeUtc,
    }),
  ),
});

export const ThreadCoordinatorMode = Schema.Struct({
  enabled: Schema.Boolean,
  templateId: CoordinatorRoleTemplateId.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID)),
  ),
  tierModelOverrides: Schema.optional(CoordinatorTierModelOverrides),
  /** Per-session conditional specialist routing rules; `undefined`/`null` inherits from template. */
  conditionalRoutes: Schema.optional(
    Schema.NullOr(
      Schema.Array(CoordinatorConditionalRoute).check(
        Schema.isMaxLength(COORDINATOR_CONDITIONAL_ROUTE_MAX_COUNT),
      ),
    ),
  ),
  /** Per-session fallback model override; `undefined` inherits template/settings, `null` disables fallback. */
  fallbackModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  /** Per-session coordinator guidance override; `undefined`/`null` inherits template instructions. */
  instructionsOverride: Schema.optional(
    Schema.NullOr(
      TrimmedString.check(Schema.isMaxLength(COORDINATOR_ROLE_TEMPLATE_INSTRUCTIONS_MAX_LENGTH)),
    ),
  ),
  /** Per-thread child runtime mode override for delegated subtasks (never exceeds parent mode). */
  childRuntimeMode: Schema.optional(CoordinatorChildRuntimeMode),
  strategy: Schema.optional(CoordinatorStrategy),
  scope: Schema.optional(CoordinatorPolicyScope),
  source: Schema.optional(CoordinatorPolicySource),
  policyVersion: Schema.optional(NonNegativeInt),
  activeTaskId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  activeRoute: Schema.optional(Schema.NullOr(CoordinatorExecutionRoute)),
  activeRouteRationale: Schema.optional(Schema.NullOr(Schema.String)),
  activeStageId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  /** User's resident main-chat model preserved across sequential stage relays. */
  residentMainModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  /** Active stage executor model during a sequential model relay. */
  stageModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  /** Initiating client locale for running-switch status and short steering instructions. */
  preferredLocale: Schema.optional(TrimmedNonEmptyString),
  switchReceipt: Schema.optional(Schema.NullOr(CoordinatorSwitchReceipt)),
  reviewSettings: Schema.optional(CoordinatorReviewSettings),
  /** UI summary of the most recent review outcome; full-identity lookup uses `reviewReceipts`. */
  latestReview: Schema.optional(Schema.NullOr(CoordinatorReviewRecord)),
  /** Bounded full-identity versioned review receipts persisted across reload and reconnect. */
  reviewReceipts: Schema.optional(Schema.Array(CoordinatorReviewRecord)),
  /** Bounded review history preserving prior plan/delivery review passes and rework findings. */
  reviewHistory: Schema.optional(Schema.Array(CoordinatorReviewRecord)),
  /** Host-observed request/usage records for isolated review calls fed into task accounting. */
  reviewAttempts: Schema.optional(Schema.Array(CoordinatorReviewAttemptAccountingRecord)),
  routeHistory: Schema.optional(Schema.Array(CoordinatorRouteDecision)),
  routeSwitchMetrics: Schema.optional(CoordinatorRouteSwitchMetrics),
  advisoryState: Schema.optional(Schema.NullOr(CoordinatorAdvisoryState)),
  /** Transient wire signal instructing server merge to clear all session overrides back to template inheritance. */
  clearSessionOverrides: Schema.optional(Schema.Boolean),
});
export type ThreadCoordinatorMode = typeof ThreadCoordinatorMode.Type;

export const ThreadCoordinatorModeJson = ThreadCoordinatorMode.mapFields((fields) => ({
  ...fields,
  advisoryState: Schema.optional(Schema.NullOr(Schema.toCodecJson(CoordinatorAdvisoryState))),
  routeSwitchMetrics: Schema.optional(Schema.toCodecJson(CoordinatorRouteSwitchMetrics)),
}));

/**
 * Ergonomic per-thread coordinator and AI Review configuration input for MCP tools
 * (`cobyte_thread_configure`, `cobyte_thread_launch`, `create_threads`).
 */
export const CoordinatorThreadConfigInput = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  strategy: Schema.optional(CoordinatorStrategy),
  templateId: Schema.optional(CoordinatorRoleTemplateId),
  tierModelOverrides: Schema.optional(Schema.NullOr(CoordinatorTierModelOverrides)),
  conditionalRoutes: Schema.optional(
    Schema.NullOr(
      Schema.Array(CoordinatorConditionalRoute).check(
        Schema.isMaxLength(COORDINATOR_CONDITIONAL_ROUTE_MAX_COUNT),
      ),
    ),
  ),
  fallbackModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  instructionsOverride: Schema.optional(
    Schema.NullOr(
      TrimmedString.check(Schema.isMaxLength(COORDINATOR_ROLE_TEMPLATE_INSTRUCTIONS_MAX_LENGTH)),
    ),
  ),
  childRuntimeMode: Schema.optional(CoordinatorChildRuntimeMode),
  planReview: Schema.optional(CoordinatorReviewMode),
  deliveryReview: Schema.optional(CoordinatorReviewMode),
  reviewScope: Schema.optional(Schema.Literals(["task", "thread"])),
  preferredLocale: Schema.optional(TrimmedNonEmptyString),
});
export type CoordinatorThreadConfigInput = typeof CoordinatorThreadConfigInput.Type;

/** True for pre-auto-routing threads that saved `enabled: true` without an explicit `strategy`. */
export function isLegacyThreadCoordinatorMode(
  mode: ThreadCoordinatorMode | null | undefined,
): boolean {
  return mode?.enabled === true && mode.strategy === undefined;
}

/**
 * Resolves the effective collaboration strategy for a thread while normalizing legacy persisted
 * strategies (`model_relay` -> `auto`, `split_and_relay` -> `background_split`) and keeping
 * legacy enabled records distinct from an explicit `"auto"` opt-in.
 */
export function resolveThreadCoordinatorStrategy(
  mode: ThreadCoordinatorMode | null | undefined,
): SelectableCoordinatorStrategy | "legacy" {
  if (!mode || !mode.enabled) {
    return "off";
  }
  if (mode.strategy === undefined) {
    return "legacy";
  }
  return normalizeCoordinatorStrategy(mode.strategy);
}

export const CoordinatorTierResolutionSource = Schema.Literals([
  "thread_override",
  "template_configured",
  "root_thread",
  "dynamic_available",
  "fallback_available",
  "unavailable",
]);
export type CoordinatorTierResolutionSource = typeof CoordinatorTierResolutionSource.Type;

export const ResolvedCoordinatorTierModel = Schema.Struct({
  tier: CoordinatorTier,
  modelSelection: Schema.NullOr(ModelSelection),
  configuredModelSelection: Schema.NullOr(ModelSelection),
  source: CoordinatorTierResolutionSource,
  fallbackUsed: Schema.Boolean,
  fallbackReason: Schema.NullOr(Schema.String),
});
export type ResolvedCoordinatorTierModel = typeof ResolvedCoordinatorTierModel.Type;

export const ResolvedCoordinatorTierModels = Schema.Struct({
  L0: ResolvedCoordinatorTierModel,
  L1: ResolvedCoordinatorTierModel,
  L2: ResolvedCoordinatorTierModel,
});
export type ResolvedCoordinatorTierModels = typeof ResolvedCoordinatorTierModels.Type;

export const ResolvedCoordinatorConfiguration = Schema.Struct({
  template: CoordinatorRoleTemplate,
  requestedTemplateId: CoordinatorRoleTemplateId,
  templateFallbackUsed: Schema.Boolean,
  templateFallbackReason: Schema.NullOr(Schema.String),
  tiers: ResolvedCoordinatorTierModels,
  conditionalRoutes: Schema.Array(CoordinatorConditionalRoute).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  effectiveInstructions: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  effectiveReviewSettings: CoordinatorReviewSettings.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_COORDINATOR_REVIEW_SETTINGS)),
  ),
  effectiveFallbackModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
});
export type ResolvedCoordinatorConfiguration = typeof ResolvedCoordinatorConfiguration.Type;
