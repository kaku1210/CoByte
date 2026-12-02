import {
  DEFAULT_COORDINATOR_REVIEW_SETTINGS,
  DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
  IsoDateTime,
  type CoordinatorOneTimeReviewOverride,
  type CoordinatorPolicySource,
  type CoordinatorReviewAttemptAccountingRecord,
  type CoordinatorReviewDependencyVersion,
  type CoordinatorReviewFinding,
  type CoordinatorReviewMethod,
  type CoordinatorReviewMode,
  type CoordinatorReviewObservedUsage,
  type CoordinatorReviewRecord,
  type CoordinatorReviewSettings,
  type CoordinatorReviewStage,
  type CoordinatorReviewStatus,
  type CoordinatorReviewTrigger,
  type CoordinatorReviewVerdict,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type ProviderInteractionMode,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
  type ThreadCoordinatorMode,
} from "@cobyte/contracts";
import {
  AI_REVIEW_PROTOCOL_REVISION,
  buildReviewIdentity,
  buildSendableReviewPacket,
  computeReviewContentFingerprint,
  computeReviewIdentityKey,
  computeReviewQuestionDigest,
  evaluateReviewDecisionMatrix,
  findMatchingReusableReviewReceipt,
  mapReviewMethodToMode,
  mapReviewStageToKind,
  mapReviewVerdictToStatus,
  parseStructuredReviewVerdict,
  routeReviewFindingsToOwner,
  type ReviewHierarchyNode,
  type ReviewManifestInputEntry,
  type ReviewManifestVerificationEntry,
} from "@cobyte/shared/aiReview";
import {
  resolveCoordinatorReviewTarget,
  type ResolvedCoordinatorReviewTarget,
} from "@cobyte/shared/coordinator";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import { verifyStageHandoffFiles } from "../orchestration-v2/coordinatorRouting.ts";
import type {
  TextGeneratorObservedResult,
  TextGeneratorRequestError,
} from "../textGeneration/textGeneratorDrivers.ts";

const MAX_REVIEW_RECEIPTS = 48;
const MAX_REVIEW_ATTEMPTS = 96;

export interface SinglePassReviewTransport {
  readonly runIsolated: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly model: string;
    readonly prompt: string;
  }) => Effect.Effect<TextGeneratorObservedResult, TextGeneratorRequestError>;
}

export interface DeepReviewDispatchRequest {
  readonly reviewId: string;
  readonly attemptId: string;
  readonly taskId: string;
  readonly stage: CoordinatorReviewStage;
  readonly target: ModelSelection;
  readonly packet: string;
  readonly readOnly: boolean;
  readonly authorizedRepairScope: ReadonlyArray<string>;
}

export interface DeepReviewDispatchResult {
  readonly reviewRunId: string;
  readonly childThreadId?: string | undefined;
  readonly completedVerdictText?: string | undefined;
  readonly observedModel?: string | null | undefined;
  readonly observedRawModel?: string | null | undefined;
  readonly providerRequestId?: string | null | undefined;
}

export interface DeepReviewDispatcher {
  readonly dispatchDeep: (
    request: DeepReviewDispatchRequest,
  ) => Effect.Effect<DeepReviewDispatchResult, { readonly message: string }>;
}

export interface DispatchAiReviewOutcome {
  readonly decision:
    | "skip"
    | "return_for_evidence"
    | "blocked"
    | "dispatched"
    | "reused"
    | "joined";
  readonly taskId: string;
  readonly stage: CoordinatorReviewStage;
  readonly method: CoordinatorReviewMethod | null;
  readonly trigger: CoordinatorReviewTrigger;
  readonly storedPolicy: CoordinatorReviewMode;
  readonly providerCalls: number;
  readonly reused: boolean;
  readonly joinedInFlight: boolean;
  readonly stopAfterDesignSignOff: boolean;
  readonly reason: string;
  readonly missingEvidence: ReadonlyArray<string>;
  readonly record: CoordinatorReviewRecord | null;
  readonly updatedMode: ThreadCoordinatorMode;
  readonly manualHandoffPacket?: string | undefined;
  readonly blockedCode?: string | undefined;
}

interface InFlightEntry {
  readonly reviewId: string;
  readonly attemptId: string;
  readonly deferred: Deferred.Deferred<DispatchAiReviewOutcome>;
}

/**
 * Atomic per-(thread, 8-tuple identityKey) join registry preventing duplicate concurrent
 * provider dispatches for identical review requests across reconnects, callbacks, and handoffs.
 */
export class InFlightReviewRegistry {
  private readonly entries = new Map<string, InFlightEntry>();

  tryGet(key: string): InFlightEntry | undefined {
    return this.entries.get(key);
  }

  /** Atomically registers an in-flight entry if absent, returning the existing entry on collision. */
  acquireOrJoin(
    key: string,
    reviewId: string,
    attemptId: string,
    deferred: Deferred.Deferred<DispatchAiReviewOutcome>,
  ):
    | { readonly owned: true; readonly entry: InFlightEntry }
    | { readonly owned: false; readonly entry: InFlightEntry } {
    const existing = this.entries.get(key);
    if (existing !== undefined) {
      return { owned: false, entry: existing };
    }
    const entry: InFlightEntry = { reviewId, attemptId, deferred };
    this.entries.set(key, entry);
    return { owned: true, entry };
  }

  release(key: string, entry: InFlightEntry): void {
    if (this.entries.get(key) === entry) {
      this.entries.delete(key);
    }
  }
}

const defaultInFlightReviewRegistry = new InFlightReviewRegistry();

/**
 * Ensures a thread has a base `ThreadCoordinatorMode` carrier (keeping `enabled: false` and
 * `strategy: "off"` in ordinary chat!) and a stable root `activeTaskId` before any review dispatch.
 */
export function ensureReviewThreadCoordinatorMode(input: {
  readonly thread: Pick<OrchestrationV2AppThread, "id" | "modelSelection" | "coordinatorMode">;
  readonly activeRun?: Pick<OrchestrationV2Run, "id" | "coordinatorTaskId"> | undefined;
  readonly latestRun?: Pick<OrchestrationV2Run, "id" | "coordinatorTaskId"> | undefined;
  readonly defaultTemplateId?: ThreadCoordinatorMode["templateId"] | undefined;
  readonly clientLocale?: string | undefined;
}): { readonly mode: ThreadCoordinatorMode; readonly taskId: string } {
  const existing = input.thread.coordinatorMode ?? null;
  const taskId =
    existing?.activeTaskId ??
    input.activeRun?.coordinatorTaskId ??
    input.latestRun?.coordinatorTaskId ??
    (input.activeRun ? `task:${input.activeRun.id}` : undefined) ??
    (input.latestRun ? `task:${input.latestRun.id}` : undefined) ??
    `task:thread:${input.thread.id}`;

  const mode: ThreadCoordinatorMode = existing
    ? {
        ...existing,
        activeTaskId: taskId,
        reviewSettings: existing.reviewSettings ?? DEFAULT_COORDINATOR_REVIEW_SETTINGS,
        ...(input.clientLocale ? { preferredLocale: input.clientLocale } : {}),
      }
    : {
        enabled: false,
        templateId: input.defaultTemplateId ?? DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
        strategy: "off",
        scope: "thread",
        source: "default",
        policyVersion: 1,
        activeTaskId: taskId,
        residentMainModelSelection: input.thread.modelSelection,
        reviewSettings: DEFAULT_COORDINATOR_REVIEW_SETTINGS,
        ...(input.clientLocale ? { preferredLocale: input.clientLocale } : {}),
      };

  return { mode, taskId };
}

/**
 * Updates one or both scoped milestone review policies (or records/clears an explicit one-time
 * `$ai-review` override) without mutating collaboration mode, main chat model, or unrelated rows.
 */
export function applyReviewPolicyUpdate(input: {
  readonly thread: Pick<OrchestrationV2AppThread, "id" | "modelSelection" | "coordinatorMode">;
  readonly planReview?: CoordinatorReviewMode | undefined;
  readonly deliveryReview?: CoordinatorReviewMode | undefined;
  readonly scope?: "task" | "thread" | undefined;
  readonly source?: CoordinatorPolicySource | undefined;
  readonly oneTimeOverride?: CoordinatorOneTimeReviewOverride | null | undefined;
  readonly clientLocale?: string | undefined;
}): ThreadCoordinatorMode {
  const { mode } = ensureReviewThreadCoordinatorMode({
    thread: input.thread,
    clientLocale: input.clientLocale,
  });
  const current = mode.reviewSettings ?? DEFAULT_COORDINATOR_REVIEW_SETTINGS;
  const nextSettings: CoordinatorReviewSettings = {
    ...current,
    ...(input.planReview !== undefined
      ? {
          planReview: input.planReview,
          ...(input.scope !== undefined ? { planReviewScope: input.scope } : {}),
          ...(input.source !== undefined ? { planReviewSource: input.source } : {}),
        }
      : {}),
    ...(input.deliveryReview !== undefined
      ? {
          deliveryReview: input.deliveryReview,
          ...(input.scope !== undefined ? { deliveryReviewScope: input.scope } : {}),
          ...(input.source !== undefined ? { deliveryReviewSource: input.source } : {}),
        }
      : {}),
    ...(input.scope !== undefined ? { scope: input.scope } : {}),
    ...(input.oneTimeOverride !== undefined ? { oneTimeOverride: input.oneTimeOverride } : {}),
  };
  return {
    ...mode,
    source: input.source ?? "user_instruction",
    reviewSettings: nextSettings,
    ...(input.clientLocale ? { preferredLocale: input.clientLocale } : {}),
  };
}

function upsertReceipt(
  receipts: ReadonlyArray<CoordinatorReviewRecord> | undefined,
  next: CoordinatorReviewRecord,
): Array<CoordinatorReviewRecord> {
  const list = [...(receipts ?? [])];
  const existingIdx = list.findIndex(
    (entry) =>
      entry.reviewId === next.reviewId && (entry.attemptId ?? "") === (next.attemptId ?? ""),
  );
  if (existingIdx >= 0) {
    list[existingIdx] = next;
  } else {
    list.push(next);
  }
  return list.slice(-MAX_REVIEW_RECEIPTS);
}

function appendAccountingAttempt(
  attempts: ReadonlyArray<CoordinatorReviewAttemptAccountingRecord> | undefined,
  next: CoordinatorReviewAttemptAccountingRecord,
): Array<CoordinatorReviewAttemptAccountingRecord> {
  const list = [...(attempts ?? [])];
  const existingIdx = list.findIndex((entry) => entry.attemptId === next.attemptId);
  if (existingIdx >= 0) {
    list[existingIdx] = next;
  } else {
    list.push(next);
  }
  return list.slice(-MAX_REVIEW_ATTEMPTS);
}

function nextAttemptOrdinalForIdentity(
  receipts: ReadonlyArray<CoordinatorReviewRecord> | undefined,
  attempts: ReadonlyArray<CoordinatorReviewAttemptAccountingRecord> | undefined,
  identityKey: string,
): number {
  const receiptCount = (receipts ?? []).filter((r) => r.identityKey === identityKey).length;
  const attemptIds = new Set((attempts ?? []).map((a) => a.attemptId));
  return Math.max(receiptCount, 0) + (attemptIds.size > 0 ? 1 : 1);
}

function detectRepeatedUnresolvedFinding(
  receipts: ReadonlyArray<CoordinatorReviewRecord> | undefined,
  stage: CoordinatorReviewStage,
  artifactScope: string,
  contentFingerprint: string,
  blockingFindings: ReadonlyArray<string>,
): boolean {
  if (blockingFindings.length === 0 || !receipts || receipts.length === 0) return false;
  const kind = mapReviewStageToKind(stage);
  const signature = [...blockingFindings].sort().join("\0");
  return receipts.some(
    (prior) =>
      prior.kind === kind &&
      prior.status === "changes_requested" &&
      prior.identity?.artifactScope === artifactScope &&
      prior.artifactVersion === contentFingerprint &&
      prior.blockingFindings !== undefined &&
      [...prior.blockingFindings].sort().join("\0") === signature,
  );
}

export interface DispatchAiReviewInput {
  readonly thread: Pick<
    OrchestrationV2AppThread,
    "id" | "projectId" | "modelSelection" | "interactionMode" | "worktreePath" | "coordinatorMode"
  >;
  readonly activeRun?: Pick<OrchestrationV2Run, "id" | "coordinatorTaskId"> | undefined;
  readonly latestRun?: Pick<OrchestrationV2Run, "id" | "coordinatorTaskId"> | undefined;
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly orchestrationCapableInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
  readonly workspaceCwd?: string | null | undefined;
  readonly stage: CoordinatorReviewStage;
  readonly trigger?: CoordinatorReviewTrigger | undefined;
  readonly requestedMethod?: CoordinatorReviewMethod | null | undefined;
  readonly explicitBinding?: ModelSelection | null | undefined;
  readonly artifactScope: string;
  readonly contentFingerprint?: string | undefined;
  readonly manifestInputs?: ReadonlyArray<ReviewManifestInputEntry> | undefined;
  readonly manifestVerifications?: ReadonlyArray<ReviewManifestVerificationEntry> | undefined;
  readonly baseline?: string | undefined;
  readonly question: string;
  readonly judgmentInstructions?: ReadonlyArray<string> | undefined;
  readonly criteria?: ReadonlyArray<string> | undefined;
  readonly evidence?: ReadonlyArray<string> | undefined;
  readonly verification?: ReadonlyArray<string> | undefined;
  readonly missingObtainableEvidence?: ReadonlyArray<string> | undefined;
  readonly limitations?: ReadonlyArray<string> | undefined;
  readonly dependencyVersions?: Readonly<Record<string, string>> | undefined;
  readonly isSmallVerifiedChange?: boolean | undefined;
  readonly hasMaterialRisk?: boolean | undefined;
  readonly packetSelfContained?: boolean | undefined;
  readonly needsWorkspaceInspection?: boolean | undefined;
  readonly userAuthorizedRepair?: boolean | undefined;
  readonly authorizedRepairScope?: ReadonlyArray<string> | undefined;
  readonly forceRerun?: boolean | undefined;
  readonly clientLocale?: string | undefined;
  readonly ownerRef?: string | undefined;
  readonly executorRef?: string | undefined;
  readonly hierarchyNodes?: ReadonlyArray<ReviewHierarchyNode> | undefined;
  readonly affectedLeafThreadIds?: ReadonlyArray<string> | undefined;
  readonly now: DateTime.Utc;
  readonly singlePassTransport?: SinglePassReviewTransport | undefined;
  readonly deepDispatcher?: DeepReviewDispatcher | undefined;
  readonly inFlightRegistry?: InFlightReviewRegistry | undefined;
  /** Optional callback invoked to read the thread's latest persisted `ThreadCoordinatorMode` right before finalizing a late response. */
  readonly readLatestMode?:
    | (() => Effect.Effect<ThreadCoordinatorMode | null | undefined>)
    | undefined;
  /** Optional callback to persist intermediate (`pending`) and terminal `ThreadCoordinatorMode` updates. */
  readonly persistMode?: ((nextMode: ThreadCoordinatorMode) => Effect.Effect<void>) | undefined;
  /** Optional hook allowing callers/tests to inspect the current artifact fingerprint at completion time to flag late results stale. */
  readonly readCurrentArtifactFingerprint?: (() => Effect.Effect<string | null>) | undefined;
}

/**
 * Dispatches an AI Review in ordinary chat or coordinator mode with strict zero-fallback target
 * resolution, atomic 8-tuple receipt/in-flight deduplication, and observed task-accounting capture.
 */
export const dispatchAiReview = Effect.fn("AiReviewRuntimeService.dispatchAiReview")(function* (
  input: DispatchAiReviewInput,
): Effect.fn.Return<DispatchAiReviewOutcome> {
  const { mode: initialMode, taskId } = ensureReviewThreadCoordinatorMode({
    thread: input.thread,
    activeRun: input.activeRun,
    latestRun: input.latestRun,
    defaultTemplateId: input.settings.defaultCoordinatorRoleTemplateId,
    clientLocale: input.clientLocale,
  });
  const nowIso = IsoDateTime.make(DateTime.formatIso(input.now));
  const reviewSettings = initialMode.reviewSettings ?? DEFAULT_COORDINATOR_REVIEW_SETTINGS;
  const storedPolicy: CoordinatorReviewMode =
    input.stage === "design" ? reviewSettings.planReview : reviewSettings.deliveryReview;
  const trigger: CoordinatorReviewTrigger = input.trigger ?? "policy";
  const effectiveLocale = input.clientLocale ?? initialMode.preferredLocale ?? "en";

  // Step 1: Decision matrix (evidence-first, policy-aware, never mutates stored policies).
  const decision = evaluateReviewDecisionMatrix({
    stage: input.stage,
    storedPolicy,
    trigger,
    requestedMethod: input.requestedMethod,
    missingObtainableEvidence: input.missingObtainableEvidence,
    isSmallVerifiedChange: input.isSmallVerifiedChange,
    hasMaterialRisk: input.hasMaterialRisk,
    packetSelfContained: input.packetSelfContained,
    needsWorkspaceInspection: input.needsWorkspaceInspection,
    isDesignOnly: input.thread.interactionMode === "plan",
  });

  if (decision.outcome === "skip") {
    if (input.persistMode) {
      yield* input.persistMode(initialMode);
    }
    return {
      decision: "skip",
      taskId,
      stage: input.stage,
      method: null,
      trigger,
      storedPolicy,
      providerCalls: 0,
      reused: false,
      joinedInFlight: false,
      stopAfterDesignSignOff: decision.stopAfterDesignSignOff,
      reason: decision.reason,
      missingEvidence: [],
      record: null,
      updatedMode: initialMode,
    };
  }

  if (decision.outcome === "return_for_evidence") {
    const routing = routeReviewFindingsToOwner({
      rootThreadId: input.thread.id,
      nodes: input.hierarchyNodes ?? [],
      affectedLeafThreadIds: input.affectedLeafThreadIds ?? [],
      verdict: "needs_evidence",
    });
    if (input.persistMode) {
      yield* input.persistMode(initialMode);
    }
    return {
      decision: "return_for_evidence",
      taskId,
      stage: input.stage,
      method: null,
      trigger,
      storedPolicy,
      providerCalls: 0,
      reused: false,
      joinedInFlight: false,
      stopAfterDesignSignOff: decision.stopAfterDesignSignOff,
      reason: `${decision.reason} Next owner: ${routing.nextOwnerLabel}.`,
      missingEvidence: decision.missingEvidence,
      record: null,
      updatedMode: initialMode,
    };
  }

  const method = decision.method!;
  const kind = mapReviewStageToKind(input.stage);
  const contentFingerprint =
    input.contentFingerprint?.trim() ||
    computeReviewContentFingerprint({
      stage: input.stage,
      artifactScope: input.artifactScope,
      question: input.question,
      judgmentInstructions: input.judgmentInstructions,
      baseline: input.baseline,
      criteria: input.criteria,
      inputs: input.manifestInputs,
      verifications: input.manifestVerifications,
      dependencyVersions: input.dependencyVersions,
    });
  const questionDigest = computeReviewQuestionDigest(input.question, input.judgmentInstructions);

  // Step 2: Validate user-authorized repair scope against canonical workspace root (if requested).
  const repairScope =
    method === "deep" && input.userAuthorizedRepair === true
      ? (input.authorizedRepairScope ?? []).map((p) => p.trim()).filter((p) => p.length > 0)
      : [];
  if (method === "deep" && input.userAuthorizedRepair === true) {
    if (repairScope.length === 0) {
      const blockedReason =
        "User-authorized deep review repair requires an explicit non-empty file scope inside the workspace root.";
      const blockedRecord: CoordinatorReviewRecord = {
        reviewId: `review:${taskId}:${input.stage}:blocked:${DateTime.toEpochMillis(input.now)}`,
        taskId,
        kind,
        mode: method,
        artifactVersion: contentFingerprint,
        status: "blocked",
        verdict: null,
        verdictSummary: blockedReason,
        blockedReason,
        trigger,
        provenanceSource: "host_deep_review_dispatch",
        enforcedAccessMode: "scoped_readonly_workspace",
        observedProviderCalls: 0,
        observedToolCalls: 0,
        workspaceAccessGranted: false,
        responseLanguage: effectiveLocale,
        createdAt: nowIso,
        completedAt: nowIso,
      };
      const updatedMode: ThreadCoordinatorMode = {
        ...initialMode,
        latestReview: blockedRecord,
        reviewReceipts: upsertReceipt(initialMode.reviewReceipts, blockedRecord),
      };
      if (input.persistMode) yield* input.persistMode(updatedMode);
      return {
        decision: "blocked",
        taskId,
        stage: input.stage,
        method,
        trigger,
        storedPolicy,
        providerCalls: 0,
        reused: false,
        joinedInFlight: false,
        stopAfterDesignSignOff: decision.stopAfterDesignSignOff,
        reason: blockedReason,
        missingEvidence: [],
        record: blockedRecord,
        updatedMode,
        blockedCode: "invalid_repair_scope",
      };
    }
    const check = verifyStageHandoffFiles({
      workspaceCwd: input.workspaceCwd ?? input.thread.worktreePath,
      referencedFiles: repairScope,
    });
    if (!check.ok) {
      const blockedReason = `Authorized deep review repair scope rejected paths outside canonical workspace root or missing regular files: ${check.missingFiles.join(", ")}`;
      const blockedRecord: CoordinatorReviewRecord = {
        reviewId: `review:${taskId}:${input.stage}:blocked:${DateTime.toEpochMillis(input.now)}`,
        taskId,
        kind,
        mode: method,
        artifactVersion: contentFingerprint,
        status: "blocked",
        verdict: null,
        verdictSummary: blockedReason,
        blockedReason,
        trigger,
        provenanceSource: "host_deep_review_dispatch",
        enforcedAccessMode: "scoped_readonly_workspace",
        observedProviderCalls: 0,
        observedToolCalls: 0,
        workspaceAccessGranted: false,
        responseLanguage: effectiveLocale,
        createdAt: nowIso,
        completedAt: nowIso,
      };
      const updatedMode: ThreadCoordinatorMode = {
        ...initialMode,
        latestReview: blockedRecord,
        reviewReceipts: upsertReceipt(initialMode.reviewReceipts, blockedRecord),
      };
      if (input.persistMode) yield* input.persistMode(updatedMode);
      return {
        decision: "blocked",
        taskId,
        stage: input.stage,
        method,
        trigger,
        storedPolicy,
        providerCalls: 0,
        reused: false,
        joinedInFlight: false,
        stopAfterDesignSignOff: decision.stopAfterDesignSignOff,
        reason: blockedReason,
        missingEvidence: [],
        record: blockedRecord,
        updatedMode,
        blockedCode: "invalid_repair_scope",
      };
    }
  }

  // Step 3: Strict method-specific target resolution with ZERO fallback to routine tiers.
  const targetResolution: ResolvedCoordinatorReviewTarget = resolveCoordinatorReviewTarget({
    method,
    coordinatorMode: initialMode,
    settings: input.settings,
    providers: input.providers,
    projectId: input.thread.projectId,
    rootModelSelection: initialMode.residentMainModelSelection ?? input.thread.modelSelection,
    orchestrationCapableInstanceIds: input.orchestrationCapableInstanceIds,
    explicitSelection: input.explicitBinding,
    requireWriteAccess: method === "deep" && input.userAuthorizedRepair === true,
  });

  if (!targetResolution.ok) {
    const manualReviewId = `review:${taskId}:${input.stage}:handoff:${DateTime.toEpochMillis(input.now)}`;
    const manualAttemptId = `attempt:${manualReviewId}:0`;
    const manualPacket = buildSendableReviewPacket({
      reviewId: manualReviewId,
      attemptId: manualAttemptId,
      rootTaskId: taskId,
      ownerRef: input.ownerRef ?? input.thread.id,
      executorRef: input.executorRef ?? input.thread.id,
      stage: input.stage,
      method,
      artifactScope: input.artifactScope,
      contentFingerprint,
      requestedBindingLabel: targetResolution.requestedBinding
        ? `${targetResolution.requestedBinding.instanceId} / ${targetResolution.requestedBinding.model}`
        : "(unconfigured)",
      responseLanguage: effectiveLocale,
      question: input.question,
      authorizedEditScope: repairScope,
      criteria: input.criteria ?? [],
      evidence: input.evidence ?? [],
      verification: input.verification,
      limitations: [
        ...(input.limitations ?? []),
        `Prepared awaiting reviewer: ${targetResolution.reason}`,
      ],
    });
    const blockedRecord: CoordinatorReviewRecord = {
      reviewId: manualReviewId,
      attemptId: manualAttemptId,
      originalReviewId: manualReviewId,
      originalAttemptId: manualAttemptId,
      taskId,
      kind,
      mode: method,
      artifactVersion: contentFingerprint,
      status: "blocked",
      verdict: null,
      verdictSummary: targetResolution.reason,
      blockedReason: targetResolution.reason,
      manualHandoffPacket: manualPacket,
      trigger,
      requestedBinding: targetResolution.requestedBinding,
      resolvedBinding: null,
      observedModel: null,
      observationSource: "unknown",
      provenanceSource:
        method === "single_turn" ? "host_single_pass_adapter" : "host_deep_review_dispatch",
      enforcedAccessMode: "unverified",
      observedProviderCalls: 0,
      observedToolCalls: 0,
      workspaceAccessGranted: false,
      responseLanguage: effectiveLocale,
      nextOwner: input.ownerRef ?? input.thread.id,
      nextAction:
        "Configure a compatible reviewer binding in Settings → AI Review or forward the prepared packet manually.",
      billingProvenanceVerified: false,
      createdAt: nowIso,
      completedAt: nowIso,
    };
    const updatedMode: ThreadCoordinatorMode = {
      ...initialMode,
      latestReview: blockedRecord,
      reviewReceipts: upsertReceipt(initialMode.reviewReceipts, blockedRecord),
    };
    if (input.persistMode) yield* input.persistMode(updatedMode);
    return {
      decision: "blocked",
      taskId,
      stage: input.stage,
      method,
      trigger,
      storedPolicy,
      providerCalls: 0,
      reused: false,
      joinedInFlight: false,
      stopAfterDesignSignOff: decision.stopAfterDesignSignOff,
      reason: targetResolution.reason,
      missingEvidence: [],
      record: blockedRecord,
      updatedMode,
      manualHandoffPacket: manualPacket,
      blockedCode: targetResolution.blockedCode,
    };
  }

  // Step 4: Build full 8-tuple review identity & perform versioned receipt lookup.
  const identity = buildReviewIdentity({
    rootTaskId: taskId,
    stage: input.stage,
    artifactScope: input.artifactScope,
    contentFingerprint,
    questionDigest,
    method,
    resolvedBindingRevision: targetResolution.bindingRevision,
    protocolRevision: AI_REVIEW_PROTOCOL_REVISION,
  });
  const identityKey = computeReviewIdentityKey(identity);

  if (input.forceRerun !== true) {
    const lookup = findMatchingReusableReviewReceipt({
      receipts: initialMode.reviewReceipts,
      identityKey,
      currentDependencyVersions: input.dependencyVersions,
    });
    if (lookup.matched !== null) {
      const original = lookup.matched;
      const reusedRecord: CoordinatorReviewRecord = {
        ...original,
        reusedFromReviewId: original.originalReviewId ?? original.reviewId,
        originalReviewId: original.originalReviewId ?? original.reviewId,
        originalAttemptId: original.originalAttemptId ?? original.attemptId,
      };
      const updatedMode: ThreadCoordinatorMode = {
        ...initialMode,
        latestReview: reusedRecord,
      };
      if (input.persistMode) yield* input.persistMode(updatedMode);
      return {
        decision: "reused",
        taskId,
        stage: input.stage,
        method,
        trigger,
        storedPolicy,
        providerCalls: 0,
        reused: true,
        joinedInFlight: false,
        stopAfterDesignSignOff: decision.stopAfterDesignSignOff,
        reason: `Reused matching ${input.stage} ${method === "deep" ? "deep" : "single-pass"} verdict (${original.status}) from ${reusedRecord.originalReviewId} with zero additional provider calls.`,
        missingEvidence: original.missingEvidence ?? [],
        record: reusedRecord,
        updatedMode,
      };
    }
  }

  // Step 5: Atomic in-flight join BEFORE dispatching any provider call.
  const registry = input.inFlightRegistry ?? defaultInFlightReviewRegistry;
  const joinKey = `${input.thread.id}\0${identityKey}`;
  const existingAttemptCount = (initialMode.reviewReceipts ?? []).filter(
    (r) => r.identityKey === identityKey,
  ).length;
  const existingLogicalReviewId = (initialMode.reviewReceipts ?? []).find(
    (r) => r.identityKey === identityKey,
  )?.originalReviewId;
  const attemptOrdinal = Math.max(
    1,
    existingAttemptCount + 1,
    nextAttemptOrdinalForIdentity(
      initialMode.reviewReceipts,
      initialMode.reviewAttempts,
      identityKey,
    ),
  );
  const reviewId =
    existingLogicalReviewId ?? `review:${taskId}:${input.stage}:${identityKey.slice(7, 19)}`;
  const attemptId = `attempt:${reviewId}:${attemptOrdinal}:${DateTime.toEpochMillis(input.now)}`;

  const deferred = yield* Deferred.make<DispatchAiReviewOutcome>();
  const acquired = registry.acquireOrJoin(joinKey, reviewId, attemptId, deferred);
  if (!acquired.owned) {
    const joinedResult = yield* Deferred.await(acquired.entry.deferred);
    return {
      ...joinedResult,
      decision: "joined",
      providerCalls: 0,
      reused: false,
      joinedInFlight: true,
      reason: `Joined live in-flight review attempt ${acquired.entry.attemptId} (${acquired.entry.reviewId}) with zero duplicate provider calls.`,
    };
  }

  const executeOwnedAttempt = Effect.gen(function* () {
    const packet = buildSendableReviewPacket({
      reviewId,
      attemptId,
      rootTaskId: taskId,
      ownerRef: input.ownerRef ?? input.thread.id,
      executorRef: input.executorRef ?? input.thread.id,
      stage: input.stage,
      method,
      artifactScope: input.artifactScope,
      contentFingerprint,
      protocolRevision: AI_REVIEW_PROTOCOL_REVISION,
      requestedBindingLabel: targetResolution.bindingLabel,
      responseLanguage: effectiveLocale,
      question: input.question,
      authorizedEditScope: repairScope,
      criteria: input.criteria ?? [],
      evidence: input.evidence ?? [],
      verification: input.verification,
      limitations: input.limitations,
    });

    const pendingRecord: CoordinatorReviewRecord = {
      reviewId,
      attemptId,
      originalReviewId: reviewId,
      originalAttemptId: attemptId,
      taskId,
      kind,
      mode: method,
      artifactVersion: contentFingerprint,
      identityKey,
      identity,
      status: "pending",
      verdict: null,
      verdictSummary: `Review in progress (${targetResolution.bindingLabel}).`,
      trigger,
      providerInstanceId: targetResolution.resolvedBinding.instanceId,
      model: targetResolution.resolvedBinding.model,
      requestedBinding: targetResolution.requestedBinding,
      resolvedBinding: targetResolution.resolvedBinding,
      observedModel: null,
      observationSource: "unknown",
      provenanceSource:
        method === "single_turn" ? "host_single_pass_adapter" : "host_deep_review_dispatch",
      enforcedAccessMode: targetResolution.enforcedAccessMode,
      observedToolCalls: 0,
      observedProviderCalls: 0,
      workspaceAccessGranted: method === "deep",
      ...(repairScope.length > 0 ? { writeAccessAuthorizedScope: [...repairScope] } : {}),
      responseLanguage: effectiveLocale,
      createdAt: nowIso,
    };

    const modeWithPending: ThreadCoordinatorMode = {
      ...initialMode,
      latestReview: pendingRecord,
      reviewReceipts: upsertReceipt(initialMode.reviewReceipts, pendingRecord),
    };
    if (input.persistMode) {
      yield* input.persistMode(modeWithPending);
    }

    // Consume one-time override only on explicit_user_once dispatch without mutating stored policies!
    const consumeOneTimeOverride = (base: ThreadCoordinatorMode): ThreadCoordinatorMode => {
      if (trigger !== "explicit_user_once" || !base.reviewSettings?.oneTimeOverride) {
        return base;
      }
      return {
        ...base,
        reviewSettings: {
          ...base.reviewSettings,
          oneTimeOverride: {
            ...base.reviewSettings.oneTimeOverride,
            consumedAt: nowIso,
          },
        },
      };
    };

    if (method === "single_turn") {
      if (!input.singlePassTransport) {
        const reason = "Isolated single-pass review transport is unavailable on this server.";
        const blockedRecord: CoordinatorReviewRecord = {
          ...pendingRecord,
          status: "blocked",
          blockedReason: reason,
          verdictSummary: reason,
          manualHandoffPacket: packet,
          completedAt: nowIso,
        };
        const latestBase =
          (input.readLatestMode ? yield* input.readLatestMode() : undefined) ?? modeWithPending;
        const updatedMode: ThreadCoordinatorMode = {
          ...latestBase,
          latestReview: blockedRecord,
          reviewReceipts: upsertReceipt(latestBase.reviewReceipts, blockedRecord),
        };
        if (input.persistMode) yield* input.persistMode(updatedMode);
        return {
          decision: "blocked" as const,
          taskId,
          stage: input.stage,
          method,
          trigger,
          storedPolicy,
          providerCalls: 0,
          reused: false,
          joinedInFlight: false,
          stopAfterDesignSignOff: decision.stopAfterDesignSignOff,
          reason,
          missingEvidence: [],
          record: blockedRecord,
          updatedMode,
          manualHandoffPacket: packet,
          blockedCode: "transport_unavailable",
        };
      }

      const callResult = yield* Effect.result(
        input.singlePassTransport.runIsolated({
          instanceId: targetResolution.resolvedBinding.instanceId,
          model: targetResolution.resolvedBinding.model,
          prompt: packet,
        }),
      );
      const completedAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
      const latestBase =
        (input.readLatestMode ? yield* input.readLatestMode() : undefined) ?? modeWithPending;

      if (callResult._tag === "Failure") {
        const err = callResult.failure;
        const observedModel = err.observedModel ?? null;
        const providerRequestId = err.providerRequestId ?? null;
        const observedUsage: CoordinatorReviewObservedUsage | null = err.usage
          ? {
              uncachedInputTokens: err.usage.uncachedInputTokens,
              cachedInputTokens: err.usage.cachedInputTokens,
              cacheCreationTokens: err.usage.cacheCreationTokens,
              outputTokens: err.usage.outputTokens,
              reasoningTokens: err.usage.reasoningTokens,
              reportedCostUsd: err.usage.reportedCostUsd,
            }
          : null;
        const attemptAccounting: CoordinatorReviewAttemptAccountingRecord = {
          attemptId,
          attemptOrdinal,
          reviewId,
          taskId,
          stage: input.stage,
          method: "single_turn",
          providerInstanceId: targetResolution.resolvedBinding.instanceId,
          requestedBinding: targetResolution.requestedBinding,
          dispatchedTarget: targetResolution.resolvedBinding,
          observedModel,
          observedRawModel: observedModel,
          observationSource: observedModel !== null ? "provider_usage_record" : "unknown",
          providerRequestId,
          usageAvailable: observedUsage !== null,
          usage: observedUsage,
          status: "failed",
          startedAt: nowIso,
          completedAt,
          ...(input.activeRun ? { runId: input.activeRun.id } : {}),
        };
        const failedRecord: CoordinatorReviewRecord = {
          ...pendingRecord,
          status: "failed",
          verdict: null,
          verdictSummary: `Single-pass review transport failed (unresolved): ${err.detail}`,
          observedModel,
          observedRawModel: observedModel,
          observationSource: observedModel !== null ? "provider_usage_record" : "unknown",
          providerRequestId,
          observedProviderCalls: 1,
          observedToolCalls: 0,
          workspaceAccessGranted: false,
          observedUsage,
          billingProvenanceVerified: true,
          nextOwner: input.ownerRef ?? input.thread.id,
          nextAction:
            "Attempt remained unresolved; reconcile any known receipt before issuing an explicit retry with a distinct attempt ID.",
          completedAt,
        };
        const updatedMode: ThreadCoordinatorMode = consumeOneTimeOverride({
          ...latestBase,
          latestReview: failedRecord,
          reviewReceipts: upsertReceipt(latestBase.reviewReceipts, failedRecord),
          reviewAttempts: appendAccountingAttempt(latestBase.reviewAttempts, attemptAccounting),
        });
        if (input.persistMode) yield* input.persistMode(updatedMode);
        return {
          decision: "dispatched" as const,
          taskId,
          stage: input.stage,
          method,
          trigger,
          storedPolicy,
          providerCalls: 1,
          reused: false,
          joinedInFlight: false,
          stopAfterDesignSignOff: decision.stopAfterDesignSignOff,
          reason: err.detail,
          missingEvidence: [],
          record: failedRecord,
          updatedMode,
        };
      }

      const observed = callResult.success;
      const observedUsage: CoordinatorReviewObservedUsage | null = observed.usage
        ? {
            uncachedInputTokens: observed.usage.uncachedInputTokens,
            cachedInputTokens: observed.usage.cachedInputTokens,
            cacheCreationTokens: observed.usage.cacheCreationTokens,
            outputTokens: observed.usage.outputTokens,
            reasoningTokens: observed.usage.reasoningTokens,
            reportedCostUsd: observed.usage.reportedCostUsd,
          }
        : null;
      const parsedReply = parseStructuredReviewVerdict(observed.text);

      const attemptAccounting: CoordinatorReviewAttemptAccountingRecord = {
        attemptId,
        attemptOrdinal,
        reviewId,
        taskId,
        stage: input.stage,
        method: "single_turn",
        providerInstanceId: targetResolution.resolvedBinding.instanceId,
        requestedBinding: targetResolution.requestedBinding,
        dispatchedTarget: targetResolution.resolvedBinding,
        observedModel: observed.observedModel,
        observedRawModel: observed.observedModel,
        observationSource: observed.observedModel !== null ? "provider_usage_record" : "unknown",
        providerRequestId: observed.providerRequestId,
        usageAvailable: observedUsage !== null,
        usage: observedUsage,
        status: parsedReply.ok ? "completed" : "failed",
        startedAt: nowIso,
        completedAt,
        ...(input.activeRun ? { runId: input.activeRun.id } : {}),
      };

      if (!parsedReply.ok) {
        const failedRecord: CoordinatorReviewRecord = {
          ...pendingRecord,
          status: "failed",
          verdict: null,
          verdictSummary: `Single-pass review returned an unusable reply (unresolved): ${parsedReply.reason}`,
          observedModel: observed.observedModel,
          observedRawModel: observed.observedModel,
          observationSource: observed.observedModel !== null ? "provider_usage_record" : "unknown",
          providerRequestId: observed.providerRequestId,
          observedProviderCalls: 1,
          observedToolCalls: 0,
          workspaceAccessGranted: false,
          observedUsage,
          billingProvenanceVerified: true,
          nextOwner: input.ownerRef ?? input.thread.id,
          nextAction:
            "Reply was malformed; do not treat as passed. Issue an explicit retry with a distinct attempt ID if needed.",
          completedAt,
        };
        const updatedMode: ThreadCoordinatorMode = consumeOneTimeOverride({
          ...latestBase,
          latestReview: failedRecord,
          reviewReceipts: upsertReceipt(latestBase.reviewReceipts, failedRecord),
          reviewAttempts: appendAccountingAttempt(latestBase.reviewAttempts, attemptAccounting),
        });
        if (input.persistMode) yield* input.persistMode(updatedMode);
        return {
          decision: "dispatched" as const,
          taskId,
          stage: input.stage,
          method,
          trigger,
          storedPolicy,
          providerCalls: 1,
          reused: false,
          joinedInFlight: false,
          stopAfterDesignSignOff: decision.stopAfterDesignSignOff,
          reason: parsedReply.reason,
          missingEvidence: [],
          record: failedRecord,
          updatedMode,
        };
      }

      const verdictPayload = parsedReply.parsed;
      const currentFingerprint = input.readCurrentArtifactFingerprint
        ? yield* input.readCurrentArtifactFingerprint()
        : null;
      const isLateStale =
        currentFingerprint !== null &&
        currentFingerprint.trim().length > 0 &&
        currentFingerprint.trim() !== contentFingerprint;

      const repeatedUnresolved = detectRepeatedUnresolvedFinding(
        latestBase.reviewReceipts,
        input.stage,
        input.artifactScope,
        contentFingerprint,
        verdictPayload.blockingFindings,
      );
      const routing = routeReviewFindingsToOwner({
        rootThreadId: input.thread.id,
        nodes: input.hierarchyNodes ?? [],
        affectedLeafThreadIds: input.affectedLeafThreadIds ?? [],
        repeatedUnresolvedWithoutNewEvidence: repeatedUnresolved,
        verdict: verdictPayload.verdict,
      });

      const terminalStatus: CoordinatorReviewStatus = isLateStale
        ? "stale"
        : mapReviewVerdictToStatus(verdictPayload.verdict);
      const terminalRecord: CoordinatorReviewRecord = {
        ...pendingRecord,
        status: terminalStatus,
        verdict: verdictPayload.verdict,
        verdictSummary: verdictPayload.summary,
        ...(verdictPayload.blockingFindings.length > 0
          ? { blockingFindings: [...verdictPayload.blockingFindings] }
          : {}),
        ...(verdictPayload.missingEvidence.length > 0
          ? { missingEvidence: [...verdictPayload.missingEvidence] }
          : {}),
        ...(verdictPayload.findings.length > 0 ? { findings: [...verdictPayload.findings] } : {}),
        ...(verdictPayload.coveredCriteria.length > 0
          ? { coveredCriteria: [...verdictPayload.coveredCriteria] }
          : {}),
        ...(verdictPayload.inspectedDependencies.length > 0
          ? { inspectedDependencies: [...verdictPayload.inspectedDependencies] }
          : {}),
        ...(input.limitations && input.limitations.length > 0
          ? { limitations: [...input.limitations] }
          : {}),
        observedModel: observed.observedModel,
        observedRawModel: observed.observedModel,
        observationSource: observed.observedModel !== null ? "provider_usage_record" : "unknown",
        providerRequestId: observed.providerRequestId,
        observedProviderCalls: 1,
        observedToolCalls: 0,
        workspaceAccessGranted: false,
        observedUsage,
        billingProvenanceVerified: true,
        nextOwner: routing.nextOwnerLabel,
        nextAction: routing.nextActionSummary,
        reworkParentThreadId: routing.responsibleParentThreadId,
        reworkTargetThreadId: routing.targetExecutorThreadId,
        ...(isLateStale
          ? {
              stale: true,
              staleReason: `Artifact changed to ${currentFingerprint} while review of ${contentFingerprint} was in flight.`,
            }
          : {}),
        completedAt,
      };
      const updatedMode: ThreadCoordinatorMode = consumeOneTimeOverride({
        ...latestBase,
        latestReview: terminalRecord,
        reviewReceipts: upsertReceipt(latestBase.reviewReceipts, terminalRecord),
        reviewAttempts: appendAccountingAttempt(latestBase.reviewAttempts, attemptAccounting),
      });
      if (input.persistMode) yield* input.persistMode(updatedMode);
      return {
        decision: "dispatched" as const,
        taskId,
        stage: input.stage,
        method,
        trigger,
        storedPolicy,
        providerCalls: 1,
        reused: false,
        joinedInFlight: false,
        stopAfterDesignSignOff: decision.stopAfterDesignSignOff,
        reason: isLateStale
          ? `Late review verdict received for superseded artifact ${contentFingerprint}; marked stale.`
          : verdictPayload.summary,
        missingEvidence: verdictPayload.missingEvidence,
        record: terminalRecord,
        updatedMode,
      };
    }

    // Deep review dispatch via bounded workspace-capable provider.
    if (!input.deepDispatcher) {
      const reason = "Deep review workspace dispatcher is unavailable on this server.";
      const blockedRecord: CoordinatorReviewRecord = {
        ...pendingRecord,
        status: "blocked",
        blockedReason: reason,
        verdictSummary: reason,
        manualHandoffPacket: packet,
        completedAt: nowIso,
      };
      const latestBase =
        (input.readLatestMode ? yield* input.readLatestMode() : undefined) ?? modeWithPending;
      const updatedMode: ThreadCoordinatorMode = {
        ...latestBase,
        latestReview: blockedRecord,
        reviewReceipts: upsertReceipt(latestBase.reviewReceipts, blockedRecord),
      };
      if (input.persistMode) yield* input.persistMode(updatedMode);
      return {
        decision: "blocked" as const,
        taskId,
        stage: input.stage,
        method,
        trigger,
        storedPolicy,
        providerCalls: 0,
        reused: false,
        joinedInFlight: false,
        stopAfterDesignSignOff: decision.stopAfterDesignSignOff,
        reason,
        missingEvidence: [],
        record: blockedRecord,
        updatedMode,
        manualHandoffPacket: packet,
        blockedCode: "transport_unavailable",
      };
    }

    const deepResult = yield* Effect.result(
      input.deepDispatcher.dispatchDeep({
        reviewId,
        attemptId,
        taskId,
        stage: input.stage,
        target: targetResolution.resolvedBinding,
        packet,
        readOnly: input.userAuthorizedRepair !== true,
        authorizedRepairScope: repairScope,
      }),
    );
    const completedAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const latestBase =
      (input.readLatestMode ? yield* input.readLatestMode() : undefined) ?? modeWithPending;

    if (deepResult._tag === "Failure") {
      const failedRecord: CoordinatorReviewRecord = {
        ...pendingRecord,
        status: "failed",
        verdict: null,
        verdictSummary: `Deep review dispatch failed: ${deepResult.failure.message}`,
        completedAt,
      };
      const updatedMode: ThreadCoordinatorMode = consumeOneTimeOverride({
        ...latestBase,
        latestReview: failedRecord,
        reviewReceipts: upsertReceipt(latestBase.reviewReceipts, failedRecord),
      });
      if (input.persistMode) yield* input.persistMode(updatedMode);
      return {
        decision: "dispatched" as const,
        taskId,
        stage: input.stage,
        method,
        trigger,
        storedPolicy,
        providerCalls: 0,
        reused: false,
        joinedInFlight: false,
        stopAfterDesignSignOff: decision.stopAfterDesignSignOff,
        reason: deepResult.failure.message,
        missingEvidence: [],
        record: failedRecord,
        updatedMode,
      };
    }

    const dispatched = deepResult.success;
    if (dispatched.completedVerdictText !== undefined) {
      const parsed = parseStructuredReviewVerdict(dispatched.completedVerdictText);
      const currentFingerprint = input.readCurrentArtifactFingerprint
        ? yield* input.readCurrentArtifactFingerprint()
        : null;
      const isLateStale =
        currentFingerprint !== null &&
        currentFingerprint.trim().length > 0 &&
        currentFingerprint.trim() !== contentFingerprint;
      if (!parsed.ok) {
        const failedRecord: CoordinatorReviewRecord = {
          ...pendingRecord,
          reviewRunId: dispatched.reviewRunId,
          status: "failed",
          verdict: null,
          verdictSummary: `Deep review returned an unusable reply: ${parsed.reason}`,
          observedModel: dispatched.observedModel ?? null,
          observedRawModel: dispatched.observedRawModel ?? dispatched.observedModel ?? null,
          observationSource: dispatched.observedModel != null ? "provider_turn_receipt" : "unknown",
          providerRequestId: dispatched.providerRequestId ?? null,
          observedProviderCalls: 1,
          workspaceAccessGranted: true,
          billingProvenanceVerified: true,
          completedAt,
        };
        const updatedMode: ThreadCoordinatorMode = consumeOneTimeOverride({
          ...latestBase,
          latestReview: failedRecord,
          reviewReceipts: upsertReceipt(latestBase.reviewReceipts, failedRecord),
        });
        if (input.persistMode) yield* input.persistMode(updatedMode);
        return {
          decision: "dispatched" as const,
          taskId,
          stage: input.stage,
          method,
          trigger,
          storedPolicy,
          providerCalls: 1,
          reused: false,
          joinedInFlight: false,
          stopAfterDesignSignOff: decision.stopAfterDesignSignOff,
          reason: parsed.reason,
          missingEvidence: [],
          record: failedRecord,
          updatedMode,
        };
      }
      const verdictPayload = parsed.parsed;
      const routing = routeReviewFindingsToOwner({
        rootThreadId: input.thread.id,
        nodes: input.hierarchyNodes ?? [],
        affectedLeafThreadIds: input.affectedLeafThreadIds ?? [],
        verdict: verdictPayload.verdict,
      });
      const terminalRecord: CoordinatorReviewRecord = {
        ...pendingRecord,
        reviewRunId: dispatched.reviewRunId,
        status: isLateStale ? "stale" : mapReviewVerdictToStatus(verdictPayload.verdict),
        verdict: verdictPayload.verdict,
        verdictSummary: verdictPayload.summary,
        ...(verdictPayload.blockingFindings.length > 0
          ? { blockingFindings: [...verdictPayload.blockingFindings] }
          : {}),
        ...(verdictPayload.missingEvidence.length > 0
          ? { missingEvidence: [...verdictPayload.missingEvidence] }
          : {}),
        ...(verdictPayload.findings.length > 0 ? { findings: [...verdictPayload.findings] } : {}),
        ...(verdictPayload.coveredCriteria.length > 0
          ? { coveredCriteria: [...verdictPayload.coveredCriteria] }
          : {}),
        ...(verdictPayload.inspectedDependencies.length > 0
          ? { inspectedDependencies: [...verdictPayload.inspectedDependencies] }
          : {}),
        observedModel: dispatched.observedModel ?? null,
        observedRawModel: dispatched.observedRawModel ?? dispatched.observedModel ?? null,
        observationSource: dispatched.observedModel != null ? "provider_turn_receipt" : "unknown",
        providerRequestId: dispatched.providerRequestId ?? null,
        observedProviderCalls: 1,
        workspaceAccessGranted: true,
        billingProvenanceVerified: true,
        nextOwner: routing.nextOwnerLabel,
        nextAction:
          input.userAuthorizedRepair === true
            ? "Repair modified scoped files; compute a fresh content fingerprint and rerun affected checks before parent acceptance."
            : routing.nextActionSummary,
        reworkParentThreadId: routing.responsibleParentThreadId,
        reworkTargetThreadId: routing.targetExecutorThreadId,
        ...(isLateStale
          ? {
              stale: true,
              staleReason: `Artifact changed to ${currentFingerprint} while deep review of ${contentFingerprint} was in flight.`,
            }
          : {}),
        completedAt,
      };
      const updatedMode: ThreadCoordinatorMode = consumeOneTimeOverride({
        ...latestBase,
        latestReview: terminalRecord,
        reviewReceipts: upsertReceipt(latestBase.reviewReceipts, terminalRecord),
      });
      if (input.persistMode) yield* input.persistMode(updatedMode);
      return {
        decision: "dispatched" as const,
        taskId,
        stage: input.stage,
        method,
        trigger,
        storedPolicy,
        providerCalls: 1,
        reused: false,
        joinedInFlight: false,
        stopAfterDesignSignOff: decision.stopAfterDesignSignOff,
        reason: verdictPayload.summary,
        missingEvidence: verdictPayload.missingEvidence,
        record: terminalRecord,
        updatedMode,
      };
    }

    const activeDeepRecord: CoordinatorReviewRecord = {
      ...pendingRecord,
      reviewRunId: dispatched.reviewRunId,
      observedProviderCalls: 1,
      workspaceAccessGranted: true,
      billingProvenanceVerified: true,
      verdictSummary: `Deep review dispatched (${targetResolution.bindingLabel}, run ${dispatched.reviewRunId}).`,
    };
    const updatedMode: ThreadCoordinatorMode = consumeOneTimeOverride({
      ...latestBase,
      latestReview: activeDeepRecord,
      reviewReceipts: upsertReceipt(latestBase.reviewReceipts, activeDeepRecord),
    });
    if (input.persistMode) yield* input.persistMode(updatedMode);
    return {
      decision: "dispatched" as const,
      taskId,
      stage: input.stage,
      method,
      trigger,
      storedPolicy,
      providerCalls: 1,
      reused: false,
      joinedInFlight: false,
      stopAfterDesignSignOff: decision.stopAfterDesignSignOff,
      reason: `Dispatched bounded deep review (${dispatched.reviewRunId}) with ${targetResolution.enforcedAccessMode}.`,
      missingEvidence: [],
      record: activeDeepRecord,
      updatedMode,
    };
  });

  return yield* executeOwnedAttempt.pipe(
    Effect.tap((outcome) => Deferred.succeed(deferred, outcome)),
    Effect.onInterrupt(() =>
      Deferred.succeed(deferred, {
        decision: "blocked",
        taskId,
        stage: input.stage,
        method,
        trigger,
        storedPolicy,
        providerCalls: 0,
        reused: false,
        joinedInFlight: false,
        stopAfterDesignSignOff: decision.stopAfterDesignSignOff,
        reason: "Review dispatch was interrupted before completion.",
        missingEvidence: [],
        record: null,
        updatedMode: initialMode,
      }),
    ),
    Effect.ensuring(Effect.sync(() => registry.release(joinKey, acquired.entry))),
  );
});

export interface RecordReviewOutcomeInput {
  readonly mode: ThreadCoordinatorMode;
  readonly taskId: string;
  readonly stage: CoordinatorReviewStage;
  readonly trigger?: CoordinatorReviewTrigger | undefined;
  readonly method?: CoordinatorReviewMethod | undefined;
  readonly artifactScope?: string | undefined;
  readonly contentFingerprint: string;
  readonly questionDigest?: string | undefined;
  readonly resolvedBindingRevision?: string | undefined;
  readonly protocolRevision?: string | undefined;
  readonly status: CoordinatorReviewStatus;
  readonly verdict?: CoordinatorReviewVerdict | null | undefined;
  readonly verdictSummary: string;
  readonly blockingFindings?: ReadonlyArray<string> | undefined;
  readonly findings?: ReadonlyArray<CoordinatorReviewFinding> | undefined;
  readonly missingEvidence?: ReadonlyArray<string> | undefined;
  readonly coveredCriteria?: ReadonlyArray<string> | undefined;
  readonly inspectedDependencies?: ReadonlyArray<CoordinatorReviewDependencyVersion> | undefined;
  readonly currentDependencyVersions?: Readonly<Record<string, string>> | undefined;
  readonly currentArtifactFingerprint?: string | null | undefined;
  readonly reviewerModelSelection?: ModelSelection | null | undefined;
  readonly reviewRunId?: string | undefined;
  /** Host-verified whether `reviewRunId` corresponds to an actual run or host attempt. */
  readonly hostVerifiedRun?: boolean | undefined;
  readonly manualHandoff?: boolean | undefined;
  readonly manualHandoffVerifiedOrigin?: boolean | undefined;
  readonly interactionMode: ProviderInteractionMode;
  readonly forceRerun?: boolean | undefined;
  readonly now: DateTime.Utc;
}

export interface RecordedReviewOutcome {
  readonly skipped: boolean;
  readonly reused: boolean;
  readonly stale: boolean;
  readonly effectivePolicy: CoordinatorReviewMode;
  readonly method: CoordinatorReviewMethod;
  readonly trigger: CoordinatorReviewTrigger;
  readonly stopAfterPlanDelivery: boolean;
  readonly record: CoordinatorReviewRecord | null;
  readonly updatedMode: ThreadCoordinatorMode;
}

/**
 * Records a full-identity review outcome with host-verified provenance, preserving stored
 * milestone policies, `needs_evidence` separation, and stale detection on superseded artifacts.
 */
export function recordFullIdentityReviewOutcome(
  input: RecordReviewOutcomeInput,
): RecordedReviewOutcome {
  const { mode, taskId, stage, contentFingerprint, interactionMode, now } = input;
  const kind = mapReviewStageToKind(stage);
  const trigger: CoordinatorReviewTrigger = input.trigger ?? "policy";
  const effectivePolicy: CoordinatorReviewMode =
    stage === "design"
      ? (mode.reviewSettings?.planReview ?? "auto")
      : (mode.reviewSettings?.deliveryReview ?? "auto");
  const stopAfterPlanDelivery = stage === "design" && interactionMode === "plan";
  const nowIso = IsoDateTime.make(DateTime.formatIso(now));

  // Only policy-triggered reviews skip when stored policy is Off; explicit_user_once still runs!
  if (trigger === "policy" && effectivePolicy === "off") {
    return {
      skipped: true,
      reused: false,
      stale: false,
      effectivePolicy,
      method: input.method ?? "single_turn",
      trigger,
      stopAfterPlanDelivery,
      record: null,
      updatedMode: mode,
    };
  }

  const method: CoordinatorReviewMethod =
    input.method ?? (effectivePolicy === "deep" ? "deep" : "single_turn");
  const artifactScope = input.artifactScope?.trim() || `${kind}:${contentFingerprint}`;
  const questionDigest =
    input.questionDigest?.trim() ||
    computeReviewQuestionDigest(`${stage} review of ${artifactScope}`);
  const resolvedBindingRevision =
    input.resolvedBindingRevision?.trim() ||
    (input.reviewerModelSelection
      ? `${input.reviewerModelSelection.instanceId}/${input.reviewerModelSelection.model}`
      : "unverified-binding");
  const protocolRevision = input.protocolRevision?.trim() || AI_REVIEW_PROTOCOL_REVISION;

  const identity = buildReviewIdentity({
    rootTaskId: taskId,
    stage,
    artifactScope,
    contentFingerprint,
    questionDigest,
    method: mapReviewMethodToMode(method),
    resolvedBindingRevision,
    protocolRevision,
  });
  const identityKey = computeReviewIdentityKey(identity);

  if (input.forceRerun !== true) {
    const lookup = findMatchingReusableReviewReceipt({
      receipts: mode.reviewReceipts,
      identityKey,
      currentDependencyVersions: input.currentDependencyVersions,
    });
    if (
      lookup.matched !== null &&
      (input.status === "passed" || input.status === lookup.matched.status)
    ) {
      const original = lookup.matched;
      const reusedRecord: CoordinatorReviewRecord = {
        ...original,
        reusedFromReviewId: original.originalReviewId ?? original.reviewId,
        originalReviewId: original.originalReviewId ?? original.reviewId,
        originalAttemptId: original.originalAttemptId ?? original.attemptId,
      };
      return {
        skipped: false,
        reused: true,
        stale: false,
        effectivePolicy,
        method,
        trigger,
        stopAfterPlanDelivery,
        record: reusedRecord,
        updatedMode: {
          ...mode,
          latestReview: reusedRecord,
        },
      };
    }
  }

  const isLateStale =
    input.currentArtifactFingerprint !== undefined &&
    input.currentArtifactFingerprint !== null &&
    input.currentArtifactFingerprint.trim().length > 0 &&
    input.currentArtifactFingerprint.trim() !== contentFingerprint;

  const provenanceSource: CoordinatorReviewRecord["provenanceSource"] = input.manualHandoff
    ? "manual_handoff"
    : input.hostVerifiedRun === true
      ? "host_provider_run"
      : "caller_unverified";

  const manualCannotEstablishFormalPass =
    input.manualHandoff === true &&
    input.status === "passed" &&
    input.manualHandoffVerifiedOrigin !== true;

  const effectiveStatus: CoordinatorReviewStatus = isLateStale
    ? "stale"
    : manualCannotEstablishFormalPass
      ? "blocked"
      : input.status;

  const derivedVerdict: CoordinatorReviewVerdict | null =
    input.verdict !== undefined
      ? input.verdict
      : input.status === "passed"
        ? "pass"
        : input.status === "changes_requested"
          ? "changes_required"
          : input.status === "needs_evidence"
            ? "needs_evidence"
            : null;

  const attemptOrdinal =
    (mode.reviewReceipts ?? []).filter((entry) => entry.identityKey === identityKey).length + 1;
  const reviewId = `review:${taskId}:${kind}:${DateTime.toEpochMillis(now)}`;
  const attemptId = `attempt:${reviewId}:${attemptOrdinal}`;

  const record: CoordinatorReviewRecord = {
    reviewId,
    attemptId,
    originalReviewId: reviewId,
    originalAttemptId: attemptId,
    taskId,
    kind,
    mode: method,
    artifactVersion: contentFingerprint,
    identityKey,
    identity,
    status: effectiveStatus,
    verdict: derivedVerdict,
    verdictSummary: manualCannotEstablishFormalPass
      ? "Manual handoff lacked verifiable reviewer origin; recorded as advisory/blocked instead of passing."
      : input.verdictSummary.trim().slice(0, 600),
    trigger,
    provenanceSource,
    // Manual handoffs NEVER claim provider-observed model or billing provenance from pasted text.
    observedModel: null,
    observationSource: "unknown",
    billingProvenanceVerified: provenanceSource === "host_provider_run",
    ...(input.blockingFindings && input.blockingFindings.length > 0
      ? { blockingFindings: input.blockingFindings.slice(0, 20) }
      : {}),
    ...(input.findings && input.findings.length > 0 ? { findings: [...input.findings] } : {}),
    ...(input.missingEvidence && input.missingEvidence.length > 0
      ? { missingEvidence: input.missingEvidence.slice(0, 20) }
      : {}),
    ...(input.coveredCriteria && input.coveredCriteria.length > 0
      ? { coveredCriteria: input.coveredCriteria.slice(0, 20) }
      : {}),
    ...(input.inspectedDependencies && input.inspectedDependencies.length > 0
      ? { inspectedDependencies: [...input.inspectedDependencies] }
      : {}),
    ...(input.reviewerModelSelection
      ? {
          providerInstanceId: input.reviewerModelSelection.instanceId,
          model: input.reviewerModelSelection.model,
          requestedBinding: input.reviewerModelSelection,
        }
      : {}),
    ...(input.reviewRunId !== undefined && input.reviewRunId.trim().length > 0
      ? { reviewRunId: input.reviewRunId.trim() }
      : {}),
    ...(isLateStale
      ? {
          stale: true,
          staleReason: `Artifact moved on to ${input.currentArtifactFingerprint} before verdict for ${contentFingerprint} arrived.`,
        }
      : {}),
    ...(manualCannotEstablishFormalPass
      ? {
          blockedReason:
            "Manual handoff response could not establish independent reviewer identity and access mode.",
        }
      : {}),
    createdAt: nowIso,
    completedAt: nowIso,
  };

  return {
    skipped: false,
    reused: false,
    stale: isLateStale,
    effectivePolicy,
    method,
    trigger,
    stopAfterPlanDelivery,
    record,
    updatedMode: {
      ...mode,
      activeTaskId: taskId,
      latestReview: record,
      reviewReceipts: upsertReceipt(mode.reviewReceipts, record),
    },
  };
}
