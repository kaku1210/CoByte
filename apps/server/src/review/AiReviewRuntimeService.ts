// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  DEFAULT_COORDINATOR_REVIEW_SETTINGS,
  DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
  IsoDateTime,
  resolveThreadCoordinatorStrategy,
  type CoordinatorAuthorizedRepairGrant,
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
  type CoordinatorRoleTemplateConfig,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type ProviderInteractionMode,
  type ProviderInstanceId,
  type RuntimeMode,
  type ServerProvider,
  type ServerSettings,
  type ThreadCoordinatorMode,
  type UsageLimitSourceSnapshots,
} from "@cobyte/contracts";
import { captureInvocationAccountingSnapshot } from "@cobyte/shared/coordinatorAccounting";
import {
  AI_REVIEW_PROTOCOL_REVISION,
  buildPriorReviewLedger,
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
  REVIEW_VERDICT_SUMMARY_MAX_CHARS,
  routeReviewFindingsToOwner,
  type PriorReviewLedger,
  type ReviewHierarchyNode,
  type ReviewManifestInputEntry,
  type ReviewManifestVerificationEntry,
} from "@cobyte/shared/aiReview";
import {
  buildNonL0FailoverChain,
  formatNonL0FailoverNotice,
  isQuotaOrServiceUnavailableError,
  resolveCoordinatorModels,
  resolveCoordinatorReviewTarget,
  resolveCoordinatorRoleTemplate,
  resolveEffectiveCoordinatorReviewSettings,
  type CoordinatorResolutionSettingsSlice,
  type ResolvedCoordinatorReviewTarget,
} from "@cobyte/shared/coordinator";
import { exhaustedHttpQuotaWindow } from "@cobyte/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import { verifyStageHandoffFiles } from "../orchestration-v2/coordinatorRouting.ts";
import {
  TextGeneratorRequestError,
  type TextGeneratorObservedResult,
} from "../textGeneration/textGeneratorDrivers.ts";
import {
  isRuntimeBillingDepletionFailure,
  RuntimeQuotaDepletionGuard,
} from "../usage/RuntimeQuotaDepletionGuard.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";

const MAX_REVIEW_RECEIPTS = 48;
const MAX_REVIEW_ATTEMPTS = 96;

function capVerdictSummary(summary: string): string {
  return summary.trim().slice(0, REVIEW_VERDICT_SUMMARY_MAX_CHARS);
}

export interface ReviewPersistenceError {
  readonly message: string;
}

export interface DeepReviewSandboxPolicy {
  readonly type: "readOnly" | "workspaceWrite";
  readonly writableRoots?: ReadonlyArray<string> | undefined;
  readonly exclusiveWritableRoots?: boolean | undefined;
  readonly networkAccess: false;
}

export interface SinglePassReviewTransport {
  readonly runIsolated: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly model: string;
    readonly modelSelection?: ModelSelection | undefined;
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
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly approvalPolicy: "never";
  readonly sandboxPolicy: DeepReviewSandboxPolicy;
  readonly authorizedRepairScope: ReadonlyArray<string>;
  readonly writableRoots: ReadonlyArray<string>;
  readonly continueChildThreadId?: string | null | undefined;
  readonly priorReviewId?: string | null | undefined;
  readonly roundOrdinal?: number | undefined;
  readonly isIncrementalFollowUp?: boolean | undefined;
}

export interface DeepReviewDispatchResult {
  readonly reviewRunId: string;
  readonly childThreadId?: string | undefined;
  readonly continuedSameSession?: boolean | undefined;
  readonly completedVerdictText?: string | undefined;
  readonly observedModel?: string | null | undefined;
  readonly observedRawModel?: string | null | undefined;
  readonly providerRequestId?: string | null | undefined;
  readonly observedProviderCalls?: number | undefined;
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
    | "joined"
    | "round_limit_escalated";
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
  readonly roundOrdinal?: number | undefined;
  readonly maxPolicyRounds?: number | undefined;
  readonly continuedSameSession?: boolean | undefined;
  readonly stopRedispatching?: boolean | undefined;
  readonly escalatedToUser?: boolean | undefined;
  readonly unresolvedBlockingFindings?: ReadonlyArray<string> | undefined;
}

interface InFlightEntry {
  readonly reviewId: string;
  readonly attemptId: string;
  readonly deferred: Deferred.Deferred<DispatchAiReviewOutcome, ReviewPersistenceError>;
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
    deferred: Deferred.Deferred<DispatchAiReviewOutcome, ReviewPersistenceError>,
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
const threadModePersistLocks = new Map<string, Semaphore.Semaphore>();
let oneTimeOverrideCounter = 0;

function getThreadModePersistLock(threadId: string): Semaphore.Semaphore {
  let lock = threadModePersistLocks.get(threadId);
  if (!lock) {
    lock = Semaphore.makeUnsafe(1);
    threadModePersistLocks.set(threadId, lock);
  }
  return lock;
}

function sameOneTimeOverride(
  left: CoordinatorOneTimeReviewOverride | null | undefined,
  right: CoordinatorOneTimeReviewOverride | null | undefined,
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

function canonicalizeWithinWorkspace(
  workspaceCwd: string | null | undefined,
  rawPaths: ReadonlyArray<string>,
): { readonly ok: true; readonly canonicalPaths: ReadonlyArray<string> } | { readonly ok: false } {
  const cwd = workspaceCwd?.trim();
  if (!cwd) return { ok: false };
  let canonicalRoot: string;
  try {
    canonicalRoot = NodeFS.realpathSync(NodePath.resolve(cwd));
  } catch {
    return { ok: false };
  }
  const canonicalPaths: Array<string> = [];
  for (const raw of rawPaths) {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: false };
    try {
      const candidate = NodeFS.realpathSync(NodePath.resolve(canonicalRoot, trimmed));
      const rel = NodePath.relative(canonicalRoot, candidate);
      if (rel === "" || rel.startsWith("..") || NodePath.isAbsolute(rel)) {
        return { ok: false };
      }
      canonicalPaths.push(candidate);
    } catch {
      return { ok: false };
    }
  }
  return { ok: true, canonicalPaths: [...new Set(canonicalPaths)] };
}

function isCanonicalPathCovered(candidate: string, allowed: ReadonlyArray<string>): boolean {
  const normalize = (p: string) => (NodePath.sep === "\\" ? p.toLowerCase() : p);
  const normCandidate = normalize(candidate);
  return allowed.some((root) => {
    const normRoot = normalize(root);
    if (normCandidate === normRoot) return true;
    const rel = NodePath.relative(normRoot, normCandidate);
    return rel !== "" && !rel.startsWith("..") && !NodePath.isAbsolute(rel);
  });
}

function validateHostAuthorizedRepairGrant(input: {
  readonly grant: CoordinatorAuthorizedRepairGrant | null | undefined;
  readonly stage: CoordinatorReviewStage;
  readonly artifactScope: string;
  readonly workspaceCwd: string | null | undefined;
  readonly requestedPaths: ReadonlyArray<string>;
  readonly now: DateTime.Utc;
}):
  | {
      readonly ok: true;
      readonly grant: CoordinatorAuthorizedRepairGrant;
      readonly canonicalWritableRoots: ReadonlyArray<string>;
    }
  | { readonly ok: false; readonly reason: string } {
  const grant = input.grant;
  if (!grant) {
    return {
      ok: false,
      reason:
        "User-authorized deep review repair requires a host-owned user repair grant (agents cannot self-authorize write scope).",
    };
  }
  if (grant.grantedBy !== "user") {
    return {
      ok: false,
      reason: "Deep review repair grant was not issued by an explicit user action.",
    };
  }
  if (grant.consumedAt !== undefined) {
    return {
      ok: false,
      reason: `Host repair grant "${grant.grantId}" has already been consumed.`,
    };
  }
  if (grant.stage !== input.stage) {
    return {
      ok: false,
      reason: `Host repair grant "${grant.grantId}" applies to stage "${grant.stage}", not "${input.stage}".`,
    };
  }
  if (
    grant.artifactScope !== undefined &&
    grant.artifactScope !== null &&
    grant.artifactScope.trim() !== input.artifactScope.trim()
  ) {
    return {
      ok: false,
      reason: `Host repair grant "${grant.grantId}" applies to artifact "${grant.artifactScope}", not "${input.artifactScope}".`,
    };
  }
  if (grant.expiresAt !== undefined && grant.expiresAt !== null) {
    const expiresMs = Date.parse(grant.expiresAt);
    if (!Number.isFinite(expiresMs) || expiresMs <= DateTime.toEpochMillis(input.now)) {
      return {
        ok: false,
        reason: `Host repair grant "${grant.grantId}" expired at ${grant.expiresAt}.`,
      };
    }
  }
  if (grant.allowedPaths.length === 0) {
    return {
      ok: false,
      reason: `Host repair grant "${grant.grantId}" has no allowed paths.`,
    };
  }
  const canonicalGranted = canonicalizeWithinWorkspace(input.workspaceCwd, grant.allowedPaths);
  if (!canonicalGranted.ok) {
    return {
      ok: false,
      reason: `Host repair grant "${grant.grantId}" contains paths outside the canonical workspace root or missing files.`,
    };
  }
  const canonicalRequested = canonicalizeWithinWorkspace(input.workspaceCwd, input.requestedPaths);
  if (!canonicalRequested.ok) {
    return {
      ok: false,
      reason:
        "Authorized deep review repair scope contains paths outside the canonical workspace root or missing files.",
    };
  }
  const outOfGrant = canonicalRequested.canonicalPaths.filter(
    (candidate) => !isCanonicalPathCovered(candidate, canonicalGranted.canonicalPaths),
  );
  if (outOfGrant.length > 0) {
    return {
      ok: false,
      reason: `Requested repair scope exceeds host user grant "${grant.grantId}": ${outOfGrant.join(", ")}.`,
    };
  }
  return {
    ok: true,
    grant,
    canonicalWritableRoots: canonicalRequested.canonicalPaths,
  };
}

/**
 * Atomically merges a review receipt/attempt/override-consumption delta into the latest
 * persisted `ThreadCoordinatorMode`, preserving unrelated collaboration settings, concurrent
 * Composer policy edits, sibling receipts, and sibling attempts.
 */
function mergeReviewStateIntoLatestCoordinatorMode(
  latestBase: ThreadCoordinatorMode,
  delta: {
    readonly activeTaskId?: string | undefined;
    readonly latestReview?: CoordinatorReviewRecord | undefined;
    readonly upsertReceiptRecord?: CoordinatorReviewRecord | undefined;
    readonly appendAttemptRecord?: CoordinatorReviewAttemptAccountingRecord | undefined;
    readonly consumeOneTimeOverride?: CoordinatorOneTimeReviewOverride | null | undefined;
    readonly consumeRepairGrantId?: string | null | undefined;
    readonly consumedAt?: IsoDateTime | undefined;
  },
): ThreadCoordinatorMode {
  let nextReviewSettings = latestBase.reviewSettings;
  if (
    delta.consumeOneTimeOverride &&
    delta.consumedAt &&
    nextReviewSettings?.oneTimeOverride &&
    nextReviewSettings.oneTimeOverride.consumedAt === undefined &&
    sameOneTimeOverride(nextReviewSettings.oneTimeOverride, delta.consumeOneTimeOverride)
  ) {
    nextReviewSettings = {
      ...nextReviewSettings,
      oneTimeOverride: {
        ...nextReviewSettings.oneTimeOverride,
        consumedAt: delta.consumedAt,
      },
    };
  }
  if (
    delta.consumeRepairGrantId &&
    delta.consumedAt &&
    nextReviewSettings?.authorizedRepairGrant &&
    nextReviewSettings.authorizedRepairGrant.consumedAt === undefined &&
    nextReviewSettings.authorizedRepairGrant.grantId === delta.consumeRepairGrantId
  ) {
    nextReviewSettings = {
      ...nextReviewSettings,
      authorizedRepairGrant: {
        ...nextReviewSettings.authorizedRepairGrant,
        consumedAt: delta.consumedAt,
      },
    };
  }
  return {
    ...latestBase,
    ...(latestBase.activeTaskId === undefined && delta.activeTaskId !== undefined
      ? { activeTaskId: delta.activeTaskId }
      : {}),
    ...(nextReviewSettings !== undefined ? { reviewSettings: nextReviewSettings } : {}),
    ...(delta.latestReview !== undefined ? { latestReview: delta.latestReview } : {}),
    ...(delta.upsertReceiptRecord !== undefined
      ? { reviewReceipts: upsertReceipt(latestBase.reviewReceipts, delta.upsertReceiptRecord) }
      : {}),
    ...(delta.appendAttemptRecord !== undefined
      ? {
          reviewAttempts: appendAccountingAttempt(
            latestBase.reviewAttempts,
            delta.appendAttemptRecord,
          ),
        }
      : {}),
  };
}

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
  readonly settings?:
    | Pick<
        CoordinatorResolutionSettingsSlice,
        | "coordinatorRoleTemplates"
        | "defaultCoordinatorRoleTemplateId"
        | "coordinatorReviewDefaults"
      >
    | undefined;
  readonly planReview?: CoordinatorReviewMode | undefined;
  readonly deliveryReview?: CoordinatorReviewMode | undefined;
  readonly scope?: "task" | "thread" | undefined;
  readonly source?: CoordinatorPolicySource | undefined;
  readonly oneTimeOverride?: CoordinatorOneTimeReviewOverride | null | undefined;
  readonly clientLocale?: string | undefined;
}): ThreadCoordinatorMode {
  const { mode } = ensureReviewThreadCoordinatorMode({
    thread: input.thread,
    defaultTemplateId: input.settings?.defaultCoordinatorRoleTemplateId,
    clientLocale: input.clientLocale,
  });
  const resolvedTemplate =
    input.settings !== undefined
      ? resolveCoordinatorRoleTemplate(input.settings, mode.templateId).template
      : undefined;
  const current =
    input.settings !== undefined
      ? resolveEffectiveCoordinatorReviewSettings({
          coordinatorMode: mode,
          template: resolvedTemplate,
          settings: input.settings,
        })
      : (mode.reviewSettings ?? DEFAULT_COORDINATOR_REVIEW_SETTINGS);
  const nextSettings: CoordinatorReviewSettings = {
    ...current,
    ...(input.planReview !== undefined
      ? {
          planReview: input.planReview,
          ...(input.scope !== undefined ? { planReviewScope: input.scope } : {}),
          ...(input.source !== undefined
            ? { planReviewSource: input.source }
            : current.planReviewSource === "default"
              ? { planReviewSource: "user_instruction" as const }
              : {}),
        }
      : {}),
    ...(input.deliveryReview !== undefined
      ? {
          deliveryReview: input.deliveryReview,
          ...(input.scope !== undefined ? { deliveryReviewScope: input.scope } : {}),
          ...(input.source !== undefined
            ? { deliveryReviewSource: input.source }
            : current.deliveryReviewSource === "default"
              ? { deliveryReviewSource: "user_instruction" as const }
              : {}),
        }
      : {}),
    ...(input.scope !== undefined ? { scope: input.scope } : {}),
    ...(input.oneTimeOverride !== undefined
      ? {
          oneTimeOverride:
            input.oneTimeOverride === null
              ? null
              : {
                  ...input.oneTimeOverride,
                  overrideId:
                    input.oneTimeOverride.overrideId ??
                    `override:${input.oneTimeOverride.stage}:${input.oneTimeOverride.requestedAt}:${++oneTimeOverrideCounter}`,
                },
        }
      : {}),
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
  readonly usageLimitSources?: UsageLimitSourceSnapshots | undefined;
  readonly orchestrationCapableInstanceIds?: ReadonlySet<ProviderInstanceId> | undefined;
  readonly workspaceCwd?: string | null | undefined;
  readonly stage: CoordinatorReviewStage;
  readonly trigger?: CoordinatorReviewTrigger | undefined;
  readonly requestedMethod?: CoordinatorReviewMethod | null | undefined;
  readonly explicitBinding?: ModelSelection | null | undefined;
  /** Optional list of implementation models to exclude from Stage-2 fallback self-review. */
  readonly implementationModels?: ReadonlyArray<ModelSelection> | undefined;
  readonly artifactScope: string;
  readonly contentFingerprint?: string | undefined;
  readonly manifestInputs?: ReadonlyArray<ReviewManifestInputEntry> | undefined;
  readonly manifestVerifications?: ReadonlyArray<ReviewManifestVerificationEntry> | undefined;
  readonly baseline?: string | undefined;
  readonly deltaDiff?: string | undefined;
  readonly continueSameSession?: boolean | undefined;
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
  /** Host-owned user repair grant; agents/MCP callers cannot self-mint write authorization. */
  readonly hostAuthorizedRepairGrant?: CoordinatorAuthorizedRepairGrant | null | undefined;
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
  /** Optional callback invoked to check whether a persisted pending deep-review child is still live across return/reconnect/restart. */
  readonly checkPendingReviewRunLive?:
    | ((
        receipt: CoordinatorReviewRecord,
      ) => Effect.Effect<"live" | "terminal" | "missing", ReviewPersistenceError>)
    | undefined;
  /** Optional callback invoked to read the thread's latest persisted `ThreadCoordinatorMode` atomically under per-thread lock. */
  readonly readLatestMode?:
    | (() => Effect.Effect<ThreadCoordinatorMode | null | undefined, ReviewPersistenceError>)
    | undefined;
  /** Optional callback to persist intermediate (`pending`) and terminal `ThreadCoordinatorMode` updates; failures propagate cleanly. */
  readonly persistMode?:
    | ((nextMode: ThreadCoordinatorMode) => Effect.Effect<void, ReviewPersistenceError>)
    | undefined;
  /** Optional hook allowing callers/tests to inspect the current artifact fingerprint at completion time to flag late results stale. */
  readonly readCurrentArtifactFingerprint?: (() => Effect.Effect<string | null>) | undefined;
}

/**
 * Dispatches an AI Review in ordinary chat or coordinator mode with strict zero-fallback target
 * resolution, atomic 8-tuple receipt/in-flight deduplication, host-owned repair boundaries,
 * and observed task-accounting capture.
 */
export const dispatchAiReview = Effect.fn("AiReviewRuntimeService.dispatchAiReview")(function* (
  input: DispatchAiReviewInput,
): Effect.fn.Return<DispatchAiReviewOutcome, ReviewPersistenceError> {
  const { mode: initialMode, taskId } = ensureReviewThreadCoordinatorMode({
    thread: input.thread,
    activeRun: input.activeRun,
    latestRun: input.latestRun,
    defaultTemplateId: input.settings.defaultCoordinatorRoleTemplateId,
    clientLocale: input.clientLocale,
  });
  const nowIso = IsoDateTime.make(DateTime.formatIso(input.now));
  const resolvedTemplate = resolveCoordinatorRoleTemplate(
    input.settings,
    initialMode.templateId,
  ).template;
  const reviewSettings = resolveEffectiveCoordinatorReviewSettings({
    coordinatorMode: initialMode,
    template: resolvedTemplate,
    settings: input.settings,
  });
  const storedPolicy: CoordinatorReviewMode =
    input.stage === "design" ? reviewSettings.planReview : reviewSettings.deliveryReview;
  const trigger: CoordinatorReviewTrigger = input.trigger ?? "policy";
  const effectiveLocale = input.clientLocale ?? initialMode.preferredLocale ?? "en";

  const matchedOneTimeOverride: CoordinatorOneTimeReviewOverride | null =
    trigger === "explicit_user_once" &&
    reviewSettings.oneTimeOverride !== undefined &&
    reviewSettings.oneTimeOverride !== null &&
    reviewSettings.oneTimeOverride.consumedAt === undefined &&
    reviewSettings.oneTimeOverride.stage === input.stage
      ? reviewSettings.oneTimeOverride
      : null;

  const persistLock = getThreadModePersistLock(input.thread.id);
  const persistReviewDelta = (delta: {
    readonly latestReview?: CoordinatorReviewRecord | undefined;
    readonly upsertReceiptRecord?: CoordinatorReviewRecord | undefined;
    readonly appendAttemptRecord?: CoordinatorReviewAttemptAccountingRecord | undefined;
    readonly consumeOneTimeOverride?: CoordinatorOneTimeReviewOverride | null | undefined;
    readonly consumeRepairGrantId?: string | null | undefined;
    readonly consumedAt?: IsoDateTime | undefined;
  }): Effect.Effect<ThreadCoordinatorMode, ReviewPersistenceError> =>
    persistLock.withPermits(1)(
      Effect.gen(function* () {
        const latestPersisted = input.readLatestMode ? yield* input.readLatestMode() : undefined;
        const baseMode = latestPersisted ?? initialMode;
        const merged = mergeReviewStateIntoLatestCoordinatorMode(baseMode, {
          activeTaskId: taskId,
          ...delta,
        });
        if (input.persistMode) {
          yield* input.persistMode(merged);
        }
        return merged;
      }),
    );

  // Automatic policy-triggered AI Review is disabled while collaboration strategy is "off".
  // Explicit one-time `$ai-review` overrides (`trigger === "explicit_user_once"`) still run.
  if (trigger === "policy" && resolveThreadCoordinatorStrategy(initialMode) === "off") {
    const updatedMode = yield* persistReviewDelta({});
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
      stopAfterDesignSignOff: input.stage === "design" && input.thread.interactionMode === "plan",
      reason:
        "Automatic policy AI review is disabled while collaboration strategy is off (use explicit $ai-review for a one-time review).",
      missingEvidence: [],
      record: null,
      updatedMode,
    };
  }

  const latestBeforeDecision =
    (input.readLatestMode ? yield* input.readLatestMode() : undefined) ?? initialMode;
  const priorLedger: PriorReviewLedger = buildPriorReviewLedger({
    receipts: latestBeforeDecision.reviewReceipts,
    taskId,
    stage: input.stage,
    artifactScope: input.artifactScope,
  });
  const priorRoundHadBlocking =
    priorLedger.latestCompletedReceipt !== null
      ? priorLedger.openBlockingFindings.length > 0
      : undefined;

  // Step 1: Decision matrix (evidence-first, policy-aware, never mutates stored policies).
  const decision = evaluateReviewDecisionMatrix({
    stage: input.stage,
    storedPolicy,
    trigger,
    requestedMethod: input.requestedMethod,
    missingObtainableEvidence: input.missingObtainableEvidence,
    isSmallVerifiedChange: input.isSmallVerifiedChange,
    hasMaterialRisk: input.hasMaterialRisk,
    packetSelfContained:
      input.packetSelfContained ??
      (priorLedger.completedRounds > 0 &&
      Boolean(input.deltaDiff?.trim()) &&
      input.needsWorkspaceInspection !== true
        ? true
        : undefined),
    needsWorkspaceInspection: input.needsWorkspaceInspection,
    isDesignOnly: input.thread.interactionMode === "plan",
    priorCompletedRounds: priorLedger.completedRounds,
    priorRoundHadBlockingFindings: priorRoundHadBlocking,
  });

  if (decision.outcome === "skip") {
    const updatedMode = yield* persistReviewDelta({});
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
      updatedMode,
      ...(priorLedger.completedRounds > 0
        ? {
            roundOrdinal: priorLedger.completedRounds,
            maxPolicyRounds: priorLedger.maxPolicyRounds,
            stopRedispatching: true,
          }
        : {}),
    };
  }

  if (decision.outcome === "return_for_evidence") {
    const routing = routeReviewFindingsToOwner({
      rootThreadId: input.thread.id,
      nodes: input.hierarchyNodes ?? [],
      affectedLeafThreadIds: input.affectedLeafThreadIds ?? [],
      verdict: "needs_evidence",
    });
    const updatedMode = yield* persistReviewDelta({});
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
      updatedMode,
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
      deltaDiff: input.deltaDiff,
      criteria: input.criteria,
      evidence: input.evidence,
      verification: input.verification,
      inputs: input.manifestInputs,
      verifications: input.manifestVerifications,
      dependencyVersions: input.dependencyVersions,
    });
  const questionDigest = computeReviewQuestionDigest(input.question, input.judgmentInstructions);

  // Step 2: Validate user-authorized repair scope against BOTH canonical workspace root AND a host-owned user grant.
  const repairScope =
    method === "deep" && input.userAuthorizedRepair === true
      ? (input.authorizedRepairScope ?? []).map((p) => p.trim()).filter((p) => p.length > 0)
      : [];
  let canonicalWritableRoots: ReadonlyArray<string> = [];
  let verifiedRepairGrantId: string | null = null;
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
        verdictSummary: capVerdictSummary(blockedReason),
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
      const updatedMode = yield* persistReviewDelta({
        latestReview: blockedRecord,
        upsertReceiptRecord: blockedRecord,
      });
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
    const workspaceRoot = input.workspaceCwd ?? input.thread.worktreePath;
    const check = verifyStageHandoffFiles({
      workspaceCwd: workspaceRoot,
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
        verdictSummary: capVerdictSummary(blockedReason),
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
      const updatedMode = yield* persistReviewDelta({
        latestReview: blockedRecord,
        upsertReceiptRecord: blockedRecord,
      });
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
    const grantValidation = validateHostAuthorizedRepairGrant({
      grant: input.hostAuthorizedRepairGrant ?? reviewSettings.authorizedRepairGrant,
      stage: input.stage,
      artifactScope: input.artifactScope,
      workspaceCwd: workspaceRoot,
      requestedPaths: repairScope,
      now: input.now,
    });
    if (!grantValidation.ok) {
      const blockedReason = grantValidation.reason;
      const blockedRecord: CoordinatorReviewRecord = {
        reviewId: `review:${taskId}:${input.stage}:blocked:${DateTime.toEpochMillis(input.now)}`,
        taskId,
        kind,
        mode: method,
        artifactVersion: contentFingerprint,
        status: "blocked",
        verdict: null,
        verdictSummary: capVerdictSummary(blockedReason),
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
      const updatedMode = yield* persistReviewDelta({
        latestReview: blockedRecord,
        upsertReceiptRecord: blockedRecord,
      });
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
        blockedCode: "repair_authorization_required",
      };
    }
    canonicalWritableRoots = grantValidation.canonicalWritableRoots;
    verifiedRepairGrantId = grantValidation.grant.grantId;
  }

  // Step 3: Resolve coordinator config for conditional-route guardrail & 3-stage review failover
  // (primary -> fallback skipping self-review -> L0 -> error/blocked).
  const resolvedCoordinatorConfig = resolveCoordinatorModels({
    settings: input.settings,
    providers: input.providers,
    projectId: input.thread.projectId,
    coordinatorMode: initialMode,
    templateId: initialMode.templateId,
    tierModelOverrides: initialMode.tierModelOverrides,
    rootModelSelection: initialMode.residentMainModelSelection ?? input.thread.modelSelection,
    orchestrationCapableInstanceIds: input.orchestrationCapableInstanceIds,
  });
  const hasActiveConditionalRoutes = resolvedCoordinatorConfig.conditionalRoutes.some(
    (route) => route.enabled,
  );
  const resolvedL0Selection: ModelSelection =
    resolvedCoordinatorConfig.tiers.L0.modelSelection ??
    initialMode.residentMainModelSelection ??
    input.thread.modelSelection;
  const implementationModels: ReadonlyArray<ModelSelection> = input.implementationModels ?? [
    input.thread.modelSelection,
    ...(resolvedCoordinatorConfig.tiers.L1.modelSelection
      ? [resolvedCoordinatorConfig.tiers.L1.modelSelection]
      : []),
    ...(resolvedCoordinatorConfig.tiers.L2.modelSelection
      ? [resolvedCoordinatorConfig.tiers.L2.modelSelection]
      : []),
  ];

  const resolveReviewCandidate = (explicitSelection?: ModelSelection | null) =>
    resolveCoordinatorReviewTarget({
      method,
      coordinatorMode: initialMode,
      settings: input.settings,
      providers: input.providers,
      projectId: input.thread.projectId,
      rootModelSelection: initialMode.residentMainModelSelection ?? input.thread.modelSelection,
      orchestrationCapableInstanceIds: input.orchestrationCapableInstanceIds,
      explicitSelection: explicitSelection ?? null,
      requireWriteAccess: method === "deep" && input.userAuthorizedRepair === true,
    });

  const depletionGuard = yield* RuntimeQuotaDepletionGuard;
  const usageLimitSourcesOption = yield* Effect.serviceOption(UsageLimitSources.UsageLimitSources);
  const effectiveUsageLimitSources: UsageLimitSourceSnapshots =
    input.usageLimitSources ??
    (Option.isSome(usageLimitSourcesOption)
      ? yield* usageLimitSourcesOption.value.current.pipe(Effect.orElseSucceed(() => []))
      : []);
  const nowMs = DateTime.toEpochMillis(input.now);
  const getDepletionReason = (binding: ModelSelection): string | null => {
    const depleted = depletionGuard.getDepleted(binding.instanceId);
    if (depleted !== undefined) {
      return depleted.reason;
    }
    const httpExhausted = exhaustedHttpQuotaWindow(
      binding.instanceId,
      effectiveUsageLimitSources,
      nowMs,
      binding.model,
    );
    if (httpExhausted !== undefined) {
      const detail = httpExhausted.window.displayValue
        ? ` (${httpExhausted.window.displayValue})`
        : "";
      return `Provider "${binding.instanceId}" quota exhausted (${httpExhausted.window.label}${detail}).`;
    }
    return null;
  };
  const triggerUsageLimitRefresh = () =>
    Option.isSome(usageLimitSourcesOption)
      ? usageLimitSourcesOption.value.refresh.pipe(
          Effect.ignoreCause({ log: true }),
          Effect.forkDetach,
        )
      : Effect.void;

  const primaryResolution = resolveReviewCandidate(input.explicitBinding);
  const primaryRequestedBinding: ModelSelection | null = primaryResolution.ok
    ? primaryResolution.resolvedBinding
    : primaryResolution.requestedBinding;
  const failoverChain = buildNonL0FailoverChain({
    primary: primaryRequestedBinding,
    fallback: resolvedCoordinatorConfig.effectiveFallbackModelSelection,
    l0: resolvedL0Selection,
    isReview: true,
    implementationModels,
    providers: input.providers,
  });

  let targetResolution: ResolvedCoordinatorReviewTarget = primaryResolution;
  let preDispatchFailoverNotice: string | null = null;
  const primaryDepletedReason = primaryResolution.ok
    ? getDepletionReason(primaryResolution.resolvedBinding)
    : null;
  if (primaryDepletedReason !== null) {
    let failoverTarget: ResolvedCoordinatorReviewTarget | null = null;
    for (const candidate of failoverChain) {
      if (candidate.stage === "primary") continue;
      if (getDepletionReason(candidate.selection) !== null) continue;
      const candidateRes = resolveReviewCandidate(candidate.selection);
      if (candidateRes.ok) {
        failoverTarget = candidateRes;
        preDispatchFailoverNotice = formatNonL0FailoverNotice({
          primary: primaryRequestedBinding,
          selected: candidateRes.resolvedBinding,
          reason: primaryDepletedReason,
        });
        break;
      }
    }
    targetResolution = failoverTarget ?? {
      ok: false,
      method,
      blockedCode: "binding_unavailable",
      requestedBinding: primaryRequestedBinding,
      reason: primaryDepletedReason,
    };
  } else if (
    !primaryResolution.ok &&
    primaryResolution.blockedCode !== "missing_binding" &&
    isQuotaOrServiceUnavailableError(primaryResolution)
  ) {
    for (const candidate of failoverChain) {
      if (candidate.stage === "primary") continue;
      if (getDepletionReason(candidate.selection) !== null) continue;
      const candidateRes = resolveReviewCandidate(candidate.selection);
      if (candidateRes.ok) {
        targetResolution = candidateRes;
        preDispatchFailoverNotice = formatNonL0FailoverNotice({
          primary: primaryRequestedBinding,
          selected: candidateRes.resolvedBinding,
          reason: primaryResolution.reason,
        });
        break;
      }
    }
  }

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
      specialistStyleGuardrail: hasActiveConditionalRoutes,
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
      verdictSummary: capVerdictSummary(targetResolution.reason),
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
    const updatedMode = yield* persistReviewDelta({
      latestReview: blockedRecord,
      upsertReceiptRecord: blockedRecord,
    });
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

  // Step 4: Build full 8-tuple review identity & perform versioned receipt + live pending deep-review lookup.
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

  const latestBeforeLookup =
    (input.readLatestMode ? yield* input.readLatestMode() : undefined) ?? initialMode;

  if (input.forceRerun !== true) {
    const lookup = findMatchingReusableReviewReceipt({
      receipts: latestBeforeLookup.reviewReceipts,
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
      const updatedMode = yield* persistReviewDelta({
        latestReview: reusedRecord,
        consumeOneTimeOverride: matchedOneTimeOverride,
        consumedAt: nowIso,
      });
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

    // Persistent deep in-flight join across dispatch return, reconnect, and server restart.
    const pendingDeepReceipts = (latestBeforeLookup.reviewReceipts ?? []).filter(
      (r) =>
        r.identityKey === identityKey &&
        r.status === "pending" &&
        r.mode === "deep" &&
        typeof r.reviewRunId === "string" &&
        r.reviewRunId.trim().length > 0,
    );
    for (let idx = pendingDeepReceipts.length - 1; idx >= 0; idx -= 1) {
      const pendingReceipt = pendingDeepReceipts[idx]!;
      const liveness = input.checkPendingReviewRunLive
        ? yield* input.checkPendingReviewRunLive(pendingReceipt)
        : "live";
      if (liveness === "live") {
        const updatedMode = yield* persistReviewDelta({
          latestReview: pendingReceipt,
          consumeOneTimeOverride: matchedOneTimeOverride,
          consumedAt: nowIso,
        });
        return {
          decision: "joined",
          taskId,
          stage: input.stage,
          method,
          trigger,
          storedPolicy,
          providerCalls: 0,
          reused: false,
          joinedInFlight: true,
          stopAfterDesignSignOff: decision.stopAfterDesignSignOff,
          reason: `Joined live pending deep review ${pendingReceipt.reviewRunId} (${pendingReceipt.attemptId ?? pendingReceipt.reviewId}) with zero duplicate child dispatches.`,
          missingEvidence: [],
          record: pendingReceipt,
          updatedMode,
        };
      }
    }
  }

  const latestPriorLedger = buildPriorReviewLedger({
    receipts: latestBeforeLookup.reviewReceipts,
    taskId,
    stage: input.stage,
    artifactScope: input.artifactScope,
  });

  // Step 4.5: Hard automatic policy round ceiling (design <= 1, delivery <= 2).
  // Explicit user requests (`trigger === "explicit_user_once"`, e.g. `$ai-review`) are exempt.
  if (
    trigger === "policy" &&
    latestPriorLedger.completedRounds >= latestPriorLedger.maxPolicyRounds
  ) {
    const latestCompleted = latestPriorLedger.latestCompletedReceipt;
    const hasUnresolvedBlocking = latestPriorLedger.openBlockingFindings.length > 0;
    if (hasUnresolvedBlocking) {
      const escalationReason = `Automatic ${input.stage} review reached the ${latestPriorLedger.maxPolicyRounds}-round limit (${latestPriorLedger.completedRounds}/${latestPriorLedger.maxPolicyRounds}) with unresolved blocking findings. Automatic re-review is halted; stop spawning rework/review loops and present the remaining blocking findings and options directly to the user for decision.`;
      const escalatedRecord: CoordinatorReviewRecord | null = latestCompleted
        ? {
            ...latestCompleted,
            roundOrdinal: latestPriorLedger.completedRounds,
            maxPolicyRounds: latestPriorLedger.maxPolicyRounds,
            stopRedispatching: true,
            escalatedToUser: true,
            nextOwner: "user",
            nextAction: escalationReason,
          }
        : null;
      const updatedMode = yield* persistReviewDelta(
        escalatedRecord
          ? { latestReview: escalatedRecord, upsertReceiptRecord: escalatedRecord }
          : {},
      );
      return {
        decision: "round_limit_escalated",
        taskId,
        stage: input.stage,
        method: null,
        trigger,
        storedPolicy,
        providerCalls: 0,
        reused: false,
        joinedInFlight: false,
        stopAfterDesignSignOff: decision.stopAfterDesignSignOff,
        reason: escalationReason,
        missingEvidence: [],
        record: escalatedRecord,
        updatedMode,
        roundOrdinal: latestPriorLedger.completedRounds,
        maxPolicyRounds: latestPriorLedger.maxPolicyRounds,
        stopRedispatching: true,
        escalatedToUser: true,
        unresolvedBlockingFindings: latestPriorLedger.openBlockingFindings,
      };
    }

    const cappedPassReason = `Automatic ${input.stage} review already completed ${latestPriorLedger.completedRounds}/${latestPriorLedger.maxPolicyRounds} round(s) with zero remaining blocking defects; skip further automatic review and proceed after local verification.`;
    const updatedMode = yield* persistReviewDelta({});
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
      reason: cappedPassReason,
      missingEvidence: [],
      record: latestCompleted,
      updatedMode,
      roundOrdinal: latestPriorLedger.completedRounds,
      maxPolicyRounds: latestPriorLedger.maxPolicyRounds,
      stopRedispatching: true,
      escalatedToUser: false,
    };
  }

  const roundOrdinal = latestPriorLedger.completedRounds + 1;
  const maxPolicyRounds = latestPriorLedger.maxPolicyRounds;

  // Step 5: Atomic in-flight join BEFORE dispatching any provider call.
  const registry = input.inFlightRegistry ?? defaultInFlightReviewRegistry;
  const joinKey = `${input.thread.id}\0${identityKey}`;
  const existingAttemptCount = (latestBeforeLookup.reviewReceipts ?? []).filter(
    (r) => r.identityKey === identityKey,
  ).length;
  const existingLogicalReviewId = (latestBeforeLookup.reviewReceipts ?? []).find(
    (r) => r.identityKey === identityKey,
  )?.originalReviewId;
  const attemptOrdinal = Math.max(
    1,
    existingAttemptCount + 1,
    nextAttemptOrdinalForIdentity(
      latestBeforeLookup.reviewReceipts,
      latestBeforeLookup.reviewAttempts,
      identityKey,
    ),
  );
  const reviewId =
    existingLogicalReviewId ?? `review:${taskId}:${input.stage}:${identityKey.slice(7, 19)}`;
  const attemptId = `attempt:${reviewId}:${attemptOrdinal}:${DateTime.toEpochMillis(input.now)}`;

  const deferred = yield* Deferred.make<DispatchAiReviewOutcome, ReviewPersistenceError>();
  const acquired = registry.acquireOrJoin(joinKey, reviewId, attemptId, deferred);
  if (!acquired.owned) {
    const joinedResult = yield* Deferred.await(acquired.entry.deferred);
    const updatedMode = matchedOneTimeOverride
      ? yield* persistReviewDelta({
          consumeOneTimeOverride: matchedOneTimeOverride,
          consumedAt: nowIso,
        })
      : joinedResult.updatedMode;
    return {
      ...joinedResult,
      decision: "joined",
      providerCalls: 0,
      reused: false,
      joinedInFlight: true,
      updatedMode,
      reason: `Joined live in-flight review attempt ${acquired.entry.attemptId} (${acquired.entry.reviewId}) with zero duplicate provider calls.`,
    };
  }

  const executeOwnedAttempt = Effect.gen(function* () {
    const resolveSameSessionContinuationId = (binding: ModelSelection): string | null => {
      if (
        method !== "deep" ||
        input.continueSameSession === false ||
        input.userAuthorizedRepair === true ||
        latestPriorLedger.completedRounds === 0 ||
        !latestPriorLedger.reusableDeepChildThreadId
      ) {
        return null;
      }
      const priorBinding = latestPriorLedger.reusableDeepBinding;
      if (!priorBinding) return null;
      if (
        priorBinding.instanceId !== binding.instanceId ||
        priorBinding.model.toLowerCase() !== binding.model.toLowerCase()
      ) {
        return null;
      }
      return latestPriorLedger.reusableDeepChildThreadId;
    };

    const buildPacketForBinding = (bindingLabel: string, sameSession: boolean) =>
      buildSendableReviewPacket({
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
        requestedBindingLabel: bindingLabel,
        responseLanguage: effectiveLocale,
        question: input.question,
        authorizedEditScope: repairScope,
        criteria: input.criteria ?? [],
        evidence: input.evidence ?? [],
        deltaDiff: input.deltaDiff,
        verification: input.verification,
        limitations: input.limitations,
        specialistStyleGuardrail: hasActiveConditionalRoutes,
        roundOrdinal,
        maxPolicyRounds,
        priorLedger: latestPriorLedger.completedRounds > 0 ? latestPriorLedger : null,
        continuedSameSession: sameSession,
      });

    let activeResolution = targetResolution;
    let activeFailoverNotice: string | null = preDispatchFailoverNotice;
    let continueChildThreadId = resolveSameSessionContinuationId(activeResolution.resolvedBinding);
    let packet = buildPacketForBinding(
      activeResolution.bindingLabel,
      continueChildThreadId !== null,
    );
    const triedReviewKeys = new Set<string>([
      `${activeResolution.resolvedBinding.instanceId}\0${activeResolution.resolvedBinding.model.toLowerCase()}`,
    ]);
    const pickNextReviewFailoverCandidate = (): Extract<
      ResolvedCoordinatorReviewTarget,
      { readonly ok: true }
    > | null => {
      for (const candidate of failoverChain) {
        const key = `${candidate.selection.instanceId}\0${candidate.selection.model.toLowerCase()}`;
        if (triedReviewKeys.has(key)) continue;
        triedReviewKeys.add(key);
        if (getDepletionReason(candidate.selection) !== null) continue;
        const nextRes = resolveReviewCandidate(candidate.selection);
        if (nextRes.ok) {
          return nextRes;
        }
      }
      return null;
    };
    const annotateSummaryWithFailover = (summary: string): string =>
      capVerdictSummary(
        activeFailoverNotice && !summary.includes(activeFailoverNotice)
          ? `${activeFailoverNotice}\n\n${summary}`
          : summary,
      );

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
      roundOrdinal,
      maxPolicyRounds,
      ...(latestPriorLedger.priorReviewId
        ? { continuedFromReviewId: latestPriorLedger.priorReviewId }
        : {}),
      status: "pending",
      verdict: null,
      verdictSummary: annotateSummaryWithFailover(
        `Review in progress (${activeResolution.bindingLabel}).`,
      ),
      trigger,
      providerInstanceId: activeResolution.resolvedBinding.instanceId,
      model: activeResolution.resolvedBinding.model,
      requestedBinding: primaryRequestedBinding ?? activeResolution.requestedBinding,
      resolvedBinding: activeResolution.resolvedBinding,
      ...(activeFailoverNotice ? { fallbackUsed: true, fallbackReason: activeFailoverNotice } : {}),
      observedModel: null,
      observationSource: "unknown",
      provenanceSource:
        method === "single_turn" ? "host_single_pass_adapter" : "host_deep_review_dispatch",
      enforcedAccessMode: activeResolution.enforcedAccessMode,
      observedToolCalls: 0,
      observedProviderCalls: 0,
      workspaceAccessGranted: method === "deep",
      ...(repairScope.length > 0 ? { writeAccessAuthorizedScope: [...repairScope] } : {}),
      responseLanguage: effectiveLocale,
      createdAt: nowIso,
    };

    yield* persistReviewDelta({
      latestReview: pendingRecord,
      upsertReceiptRecord: pendingRecord,
    });

    if (method === "single_turn") {
      if (!input.singlePassTransport) {
        const reason = "Isolated single-pass review transport is unavailable on this server.";
        const blockedRecord: CoordinatorReviewRecord = {
          ...pendingRecord,
          status: "blocked",
          verdict: null,
          blockedReason: reason,
          verdictSummary: capVerdictSummary(reason),
          manualHandoffPacket: packet,
          completedAt: nowIso,
        };
        const updatedMode = yield* persistReviewDelta({
          latestReview: blockedRecord,
          upsertReceiptRecord: blockedRecord,
        });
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

      const captureSinglePassAccountingFields = (binding: ModelSelection) => {
        const snapshot = captureInvocationAccountingSnapshot({
          providerInstanceId: binding.instanceId,
          model: binding.model,
          providers: input.providers,
          modelProfiles: input.settings.coordinatorModelProfiles,
          billingPlans: Object.values(input.settings.usageBillingPlans),
          timestampMs: DateTime.toEpochMillis(input.now),
        });
        return {
          ...(snapshot.canonicalModelAtInvocation === undefined
            ? {}
            : { canonicalModelAtInvocation: snapshot.canonicalModelAtInvocation }),
          ...(snapshot.tierClassAtInvocation === undefined
            ? {}
            : { tierClassAtInvocation: snapshot.tierClassAtInvocation }),
          ...(snapshot.billingModeAtInvocation === undefined
            ? {}
            : { billingModeAtInvocation: snapshot.billingModeAtInvocation }),
          ...(snapshot.billingModeSourceAtInvocation === undefined
            ? {}
            : { billingModeSourceAtInvocation: snapshot.billingModeSourceAtInvocation }),
          ...(snapshot.billingAccountIdAtInvocation === undefined
            ? {}
            : { billingAccountIdAtInvocation: snapshot.billingAccountIdAtInvocation }),
          ...(snapshot.connectionRateSnapshot === undefined
            ? {}
            : { connectionRateSnapshot: snapshot.connectionRateSnapshot }),
          ...(snapshot.rateUnavailableAtInvocation === undefined
            ? {}
            : { rateUnavailableAtInvocation: snapshot.rateUnavailableAtInvocation }),
        };
      };

      let totalProviderCalls = 0;
      let singlePassOutcome:
        | { readonly ok: true; readonly observed: TextGeneratorObservedResult }
        | { readonly ok: false; readonly err: TextGeneratorRequestError } = {
        ok: false,
        err: new TextGeneratorRequestError({ detail: "No review candidate attempted." }),
      };
      let lastAttemptAccountingFields = captureSinglePassAccountingFields(
        activeResolution.resolvedBinding,
      );
      let currentAttemptId = attemptId;
      let currentAttemptOrdinal = attemptOrdinal;

      while (true) {
        totalProviderCalls += 1;
        lastAttemptAccountingFields = captureSinglePassAccountingFields(
          activeResolution.resolvedBinding,
        );
        const callResult = yield* Effect.result(
          input.singlePassTransport.runIsolated({
            instanceId: activeResolution.resolvedBinding.instanceId,
            model: activeResolution.resolvedBinding.model,
            modelSelection: activeResolution.resolvedBinding,
            prompt: packet,
          }),
        );
        if (callResult._tag === "Success") {
          depletionGuard.clearDepleted(activeResolution.resolvedBinding.instanceId);
          singlePassOutcome = { ok: true, observed: callResult.success };
          break;
        }
        const err = callResult.failure;
        if (isRuntimeBillingDepletionFailure(err)) {
          depletionGuard.markDepleted({
            providerInstanceId: activeResolution.resolvedBinding.instanceId,
            reason: err.detail,
            code: /\b402\b/.test(err.detail) ? "api_error_402" : "billing_error",
            depletedAtMs: DateTime.toEpochMillis(yield* DateTime.now),
          });
          yield* triggerUsageLimitRefresh();
        }
        if (isQuotaOrServiceUnavailableError(err)) {
          const nextRes = pickNextReviewFailoverCandidate();
          if (nextRes !== null) {
            const failAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
            const failedObservedUsage: CoordinatorReviewObservedUsage | null = err.usage
              ? {
                  uncachedInputTokens: err.usage.uncachedInputTokens,
                  cachedInputTokens: err.usage.cachedInputTokens,
                  cacheCreationTokens: err.usage.cacheCreationTokens,
                  outputTokens: err.usage.outputTokens,
                  reasoningTokens: err.usage.reasoningTokens,
                  reportedCostUsd: err.usage.reportedCostUsd,
                }
              : null;
            yield* persistReviewDelta({
              appendAttemptRecord: {
                attemptId: currentAttemptId,
                attemptOrdinal: currentAttemptOrdinal,
                reviewId,
                taskId,
                stage: input.stage,
                method: "single_turn",
                providerInstanceId: activeResolution.resolvedBinding.instanceId,
                requestedBinding: primaryRequestedBinding ?? activeResolution.requestedBinding,
                dispatchedTarget: activeResolution.resolvedBinding,
                observedModel: err.observedModel ?? null,
                observedRawModel: err.observedModel ?? null,
                observationSource: err.observedModel ? "provider_usage_record" : "unknown",
                providerRequestId: err.providerRequestId ?? null,
                usageAvailable: failedObservedUsage !== null,
                usage: failedObservedUsage,
                status: "failed",
                startedAt: nowIso,
                completedAt: failAt,
                ...(input.activeRun ? { runId: input.activeRun.id } : {}),
                ...lastAttemptAccountingFields,
              },
            });
            activeFailoverNotice = formatNonL0FailoverNotice({
              primary: primaryRequestedBinding ?? activeResolution.resolvedBinding,
              selected: nextRes.resolvedBinding,
              reason: err.detail,
              runtimeQuotaHit: true,
            });
            activeResolution = nextRes;
            continueChildThreadId = resolveSameSessionContinuationId(
              activeResolution.resolvedBinding,
            );
            packet = buildPacketForBinding(
              activeResolution.bindingLabel,
              continueChildThreadId !== null,
            );
            currentAttemptOrdinal += 1;
            currentAttemptId = `${attemptId}:failover:${currentAttemptOrdinal}`;
            continue;
          }
        }
        singlePassOutcome = { ok: false, err };
        break;
      }

      const completedAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
      const activeRecordBase: CoordinatorReviewRecord = {
        ...pendingRecord,
        providerInstanceId: activeResolution.resolvedBinding.instanceId,
        model: activeResolution.resolvedBinding.model,
        resolvedBinding: activeResolution.resolvedBinding,
        enforcedAccessMode: activeResolution.enforcedAccessMode,
        ...(activeFailoverNotice
          ? { fallbackUsed: true, fallbackReason: activeFailoverNotice }
          : {}),
      };

      if (!singlePassOutcome.ok) {
        const err = singlePassOutcome.err;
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
          attemptId: currentAttemptId,
          attemptOrdinal: currentAttemptOrdinal,
          reviewId,
          taskId,
          stage: input.stage,
          method: "single_turn",
          providerInstanceId: activeResolution.resolvedBinding.instanceId,
          requestedBinding: primaryRequestedBinding ?? activeResolution.requestedBinding,
          dispatchedTarget: activeResolution.resolvedBinding,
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
          ...lastAttemptAccountingFields,
        };
        const failedRecord: CoordinatorReviewRecord = {
          ...activeRecordBase,
          status: "failed",
          verdict: null,
          verdictSummary: annotateSummaryWithFailover(
            `Single-pass review transport failed (unresolved): ${err.detail}`,
          ),
          observedModel,
          observedRawModel: observedModel,
          observationSource: observedModel !== null ? "provider_usage_record" : "unknown",
          providerRequestId,
          observedProviderCalls: totalProviderCalls,
          observedToolCalls: 0,
          workspaceAccessGranted: false,
          observedUsage,
          billingProvenanceVerified: true,
          nextOwner: input.ownerRef ?? input.thread.id,
          nextAction:
            "Attempt remained unresolved; reconcile any known receipt before issuing an explicit retry with a distinct attempt ID.",
          completedAt,
        };
        const updatedMode = yield* persistReviewDelta({
          latestReview: failedRecord,
          upsertReceiptRecord: failedRecord,
          appendAttemptRecord: attemptAccounting,
          consumeOneTimeOverride: matchedOneTimeOverride,
          consumedAt: completedAt,
        });
        return {
          decision: "dispatched" as const,
          taskId,
          stage: input.stage,
          method,
          trigger,
          storedPolicy,
          providerCalls: totalProviderCalls,
          reused: false,
          joinedInFlight: false,
          stopAfterDesignSignOff: decision.stopAfterDesignSignOff,
          reason: err.detail,
          missingEvidence: [],
          record: failedRecord,
          updatedMode,
        };
      }

      const observed = singlePassOutcome.observed;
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
        attemptId: currentAttemptId,
        attemptOrdinal: currentAttemptOrdinal,
        reviewId,
        taskId,
        stage: input.stage,
        method: "single_turn",
        providerInstanceId: activeResolution.resolvedBinding.instanceId,
        requestedBinding: primaryRequestedBinding ?? activeResolution.requestedBinding,
        dispatchedTarget: activeResolution.resolvedBinding,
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
        ...lastAttemptAccountingFields,
      };

      if (!parsedReply.ok) {
        const failedRecord: CoordinatorReviewRecord = {
          ...activeRecordBase,
          status: "failed",
          verdict: null,
          verdictSummary: annotateSummaryWithFailover(
            `Single-pass review returned an unusable reply (unresolved): ${parsedReply.reason}`,
          ),
          observedModel: observed.observedModel,
          observedRawModel: observed.observedModel,
          observationSource: observed.observedModel !== null ? "provider_usage_record" : "unknown",
          providerRequestId: observed.providerRequestId,
          observedProviderCalls: totalProviderCalls,
          observedToolCalls: 0,
          workspaceAccessGranted: false,
          observedUsage,
          billingProvenanceVerified: true,
          nextOwner: input.ownerRef ?? input.thread.id,
          nextAction:
            "Reply was malformed; do not treat as passed. Issue an explicit retry with a distinct attempt ID if needed.",
          completedAt,
        };
        const updatedMode = yield* persistReviewDelta({
          latestReview: failedRecord,
          upsertReceiptRecord: failedRecord,
          appendAttemptRecord: attemptAccounting,
          consumeOneTimeOverride: matchedOneTimeOverride,
          consumedAt: completedAt,
        });
        return {
          decision: "dispatched" as const,
          taskId,
          stage: input.stage,
          method,
          trigger,
          storedPolicy,
          providerCalls: totalProviderCalls,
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

      const latestForRepeatCheck =
        (input.readLatestMode ? yield* input.readLatestMode() : undefined) ?? latestBeforeLookup;
      const repeatedUnresolved = detectRepeatedUnresolvedFinding(
        latestForRepeatCheck.reviewReceipts,
        input.stage,
        input.artifactScope,
        contentFingerprint,
        verdictPayload.blockingFindings,
      );
      const roundLimitReachedWithBlocking =
        trigger === "policy" &&
        !isLateStale &&
        verdictPayload.verdict === "changes_required" &&
        roundOrdinal >= maxPolicyRounds;
      const routing = routeReviewFindingsToOwner({
        rootThreadId: input.thread.id,
        nodes: input.hierarchyNodes ?? [],
        affectedLeafThreadIds: input.affectedLeafThreadIds ?? [],
        repeatedUnresolvedWithoutNewEvidence: repeatedUnresolved,
        roundLimitReachedWithBlocking,
        verdict: verdictPayload.verdict,
      });

      const advisoryStop =
        !isLateStale &&
        verdictPayload.verdict === "pass" &&
        verdictPayload.advisoryFindings.length > 0;
      const shouldStopRedispatching = routing.stopRedispatching || advisoryStop;
      const escalatedToUser = routing.escalatedToUser === true;

      const terminalStatus: CoordinatorReviewStatus = isLateStale
        ? "stale"
        : mapReviewVerdictToStatus(verdictPayload.verdict);
      const terminalRecord: CoordinatorReviewRecord = {
        ...activeRecordBase,
        status: terminalStatus,
        verdict: isLateStale ? null : verdictPayload.verdict,
        verdictSummary: annotateSummaryWithFailover(verdictPayload.summary),
        ...(verdictPayload.blockingFindings.length > 0
          ? { blockingFindings: [...verdictPayload.blockingFindings] }
          : {}),
        ...(verdictPayload.advisoryFindings.length > 0
          ? { advisoryFindings: [...verdictPayload.advisoryFindings] }
          : {}),
        ...(verdictPayload.missingEvidence.length > 0
          ? { missingEvidence: [...verdictPayload.missingEvidence] }
          : {}),
        ...(verdictPayload.findings.length > 0 ? { findings: [...verdictPayload.findings] } : {}),
        ...(verdictPayload.coveredCriteria.length > 0
          ? { coveredCriteria: [...verdictPayload.coveredCriteria] }
          : {}),
        // Isolated packet-only single-pass reviewers have zero workspace access, so model-authored
        // descriptive `inspectedDependencies` must not be persisted as verified workspace reads.
        ...(activeResolution.enforcedAccessMode !== "isolated_packet_only" &&
        verdictPayload.inspectedDependencies.length > 0
          ? { inspectedDependencies: [...verdictPayload.inspectedDependencies] }
          : {}),
        ...(input.limitations && input.limitations.length > 0
          ? { limitations: [...input.limitations] }
          : {}),
        ...(shouldStopRedispatching ? { stopRedispatching: true } : {}),
        ...(escalatedToUser ? { escalatedToUser: true } : {}),
        observedModel: observed.observedModel,
        observedRawModel: observed.observedModel,
        observationSource: observed.observedModel !== null ? "provider_usage_record" : "unknown",
        providerRequestId: observed.providerRequestId,
        observedProviderCalls: totalProviderCalls,
        observedToolCalls: 0,
        workspaceAccessGranted: false,
        observedUsage,
        billingProvenanceVerified: true,
        nextOwner: routing.nextOwnerLabel,
        nextAction: advisoryStop
          ? "Passed with non-blocking advisory notes (0 blocking defects). Address worthwhile major/minor notes locally and verify gates without dispatching another automatic review round."
          : routing.nextActionSummary,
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
      const updatedMode = yield* persistReviewDelta({
        latestReview: terminalRecord,
        upsertReceiptRecord: terminalRecord,
        appendAttemptRecord: attemptAccounting,
        consumeOneTimeOverride: matchedOneTimeOverride,
        consumedAt: completedAt,
      });
      return {
        decision: "dispatched" as const,
        taskId,
        stage: input.stage,
        method,
        trigger,
        storedPolicy,
        providerCalls: totalProviderCalls,
        reused: false,
        joinedInFlight: false,
        stopAfterDesignSignOff: decision.stopAfterDesignSignOff,
        reason: isLateStale
          ? `Late review verdict received for superseded artifact ${contentFingerprint}; marked stale.`
          : escalatedToUser
            ? `${terminalRecord.verdictSummary ?? verdictPayload.summary} (Round ${roundOrdinal}/${maxPolicyRounds} limit reached with unresolved blocking findings: stop automatic re-review and escalate to user decision.)`
            : (terminalRecord.verdictSummary ?? verdictPayload.summary),
        missingEvidence: verdictPayload.missingEvidence,
        record: terminalRecord,
        updatedMode,
        roundOrdinal,
        maxPolicyRounds,
        continuedSameSession: false,
        stopRedispatching: shouldStopRedispatching,
        escalatedToUser,
        ...(escalatedToUser
          ? {
              unresolvedBlockingFindings: verdictPayload.blockingFindings,
            }
          : {}),
      };
    }

    // Deep review dispatch via bounded workspace-capable provider.
    if (!input.deepDispatcher) {
      const reason = "Deep review workspace dispatcher is unavailable on this server.";
      const blockedRecord: CoordinatorReviewRecord = {
        ...pendingRecord,
        status: "blocked",
        verdict: null,
        blockedReason: reason,
        verdictSummary: capVerdictSummary(reason),
        manualHandoffPacket: packet,
        completedAt: nowIso,
      };
      const updatedMode = yield* persistReviewDelta({
        latestReview: blockedRecord,
        upsertReceiptRecord: blockedRecord,
      });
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

    const isReadOnlyDeep = input.userAuthorizedRepair !== true;
    // Keep read-only sandbox strictly enforced; on Windows Codex uses unelevated restricted tokens
    // via `codexAppServerArgs` rather than weakening `sandboxPolicy` or granting write access.
    const sandboxPolicy: DeepReviewSandboxPolicy = isReadOnlyDeep
      ? { type: "readOnly", networkAccess: false }
      : {
          type: "workspaceWrite",
          writableRoots: canonicalWritableRoots,
          exclusiveWritableRoots: true,
          networkAccess: false,
        };
    let deepAttemptId = attemptId;
    let deepAttemptIndex = 0;
    let deepOutcome:
      | { readonly ok: true; readonly dispatched: DeepReviewDispatchResult }
      | { readonly ok: false; readonly err: { readonly message: string } } = {
      ok: false,
      err: { message: "No deep review candidate attempted." },
    };
    while (true) {
      const deepResult = yield* Effect.result(
        input.deepDispatcher.dispatchDeep({
          reviewId,
          attemptId: deepAttemptId,
          taskId,
          stage: input.stage,
          target: activeResolution.resolvedBinding,
          packet,
          readOnly: isReadOnlyDeep,
          runtimeMode: "approval-required",
          interactionMode: isReadOnlyDeep ? "plan" : "default",
          approvalPolicy: "never",
          sandboxPolicy,
          authorizedRepairScope: repairScope,
          writableRoots: canonicalWritableRoots,
          ...(continueChildThreadId !== null ? { continueChildThreadId } : {}),
          ...(latestPriorLedger.priorReviewId
            ? { priorReviewId: latestPriorLedger.priorReviewId }
            : {}),
          roundOrdinal,
          isIncrementalFollowUp: latestPriorLedger.completedRounds > 0,
        }),
      );
      if (deepResult._tag === "Success") {
        deepOutcome = { ok: true, dispatched: deepResult.success };
        break;
      }
      if (isRuntimeBillingDepletionFailure(deepResult.failure)) {
        depletionGuard.markDepleted({
          providerInstanceId: activeResolution.resolvedBinding.instanceId,
          reason: deepResult.failure.message,
          code: "api_error_402",
          depletedAtMs: DateTime.toEpochMillis(yield* DateTime.now),
        });
        yield* triggerUsageLimitRefresh();
      }
      if (isQuotaOrServiceUnavailableError(deepResult.failure)) {
        const nextRes = pickNextReviewFailoverCandidate();
        if (nextRes !== null) {
          activeFailoverNotice = formatNonL0FailoverNotice({
            primary: primaryRequestedBinding ?? activeResolution.resolvedBinding,
            selected: nextRes.resolvedBinding,
            reason: deepResult.failure.message,
            runtimeQuotaHit: true,
          });
          activeResolution = nextRes;
          continueChildThreadId = resolveSameSessionContinuationId(
            activeResolution.resolvedBinding,
          );
          packet = buildPacketForBinding(
            activeResolution.bindingLabel,
            continueChildThreadId !== null,
          );
          deepAttemptIndex += 1;
          deepAttemptId = `${attemptId}:failover:${deepAttemptIndex}`;
          continue;
        }
      }
      deepOutcome = { ok: false, err: deepResult.failure };
      break;
    }
    const completedAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const activeDeepBase: CoordinatorReviewRecord = {
      ...pendingRecord,
      providerInstanceId: activeResolution.resolvedBinding.instanceId,
      model: activeResolution.resolvedBinding.model,
      resolvedBinding: activeResolution.resolvedBinding,
      enforcedAccessMode: activeResolution.enforcedAccessMode,
      ...(activeFailoverNotice ? { fallbackUsed: true, fallbackReason: activeFailoverNotice } : {}),
    };

    if (!deepOutcome.ok) {
      const failedRecord: CoordinatorReviewRecord = {
        ...activeDeepBase,
        status: "failed",
        verdict: null,
        verdictSummary: annotateSummaryWithFailover(
          `Deep review dispatch failed: ${deepOutcome.err.message}`,
        ),
        observedProviderCalls: 0,
        billingProvenanceVerified: false,
        completedAt,
      };
      const updatedMode = yield* persistReviewDelta({
        latestReview: failedRecord,
        upsertReceiptRecord: failedRecord,
        consumeOneTimeOverride: matchedOneTimeOverride,
        consumedAt: completedAt,
      });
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
        reason: deepOutcome.err.message,
        missingEvidence: [],
        record: failedRecord,
        updatedMode,
      };
    }

    const dispatched = deepOutcome.dispatched;
    const actualContinuedSameSession =
      dispatched.continuedSameSession === true ||
      (continueChildThreadId !== null &&
        dispatched.continuedSameSession !== false &&
        dispatched.childThreadId === continueChildThreadId);

    if (dispatched.completedVerdictText !== undefined) {
      const parsed = parseStructuredReviewVerdict(dispatched.completedVerdictText);
      const currentFingerprint = input.readCurrentArtifactFingerprint
        ? yield* input.readCurrentArtifactFingerprint()
        : null;
      const isLateStale =
        currentFingerprint !== null &&
        currentFingerprint.trim().length > 0 &&
        currentFingerprint.trim() !== contentFingerprint;
      const observedCalls = dispatched.observedProviderCalls ?? 1;
      const hasObservedBilling =
        observedCalls > 0 &&
        (dispatched.observedModel != null || dispatched.providerRequestId != null);
      if (!parsed.ok) {
        const failedRecord: CoordinatorReviewRecord = {
          ...activeDeepBase,
          ...(actualContinuedSameSession ? { continuedSameSession: true } : {}),
          reviewRunId: dispatched.reviewRunId,
          ...(dispatched.childThreadId ? { childThreadId: dispatched.childThreadId } : {}),
          status: "failed",
          verdict: null,
          verdictSummary: annotateSummaryWithFailover(
            `Deep review returned an unusable reply: ${parsed.reason}`,
          ),
          observedModel: dispatched.observedModel ?? null,
          observedRawModel: dispatched.observedRawModel ?? dispatched.observedModel ?? null,
          observationSource: dispatched.observedModel != null ? "provider_turn_receipt" : "unknown",
          providerRequestId: dispatched.providerRequestId ?? null,
          observedProviderCalls: observedCalls,
          workspaceAccessGranted: true,
          billingProvenanceVerified: hasObservedBilling,
          completedAt,
        };
        const updatedMode = yield* persistReviewDelta({
          latestReview: failedRecord,
          upsertReceiptRecord: failedRecord,
          consumeOneTimeOverride: matchedOneTimeOverride,
          consumeRepairGrantId: verifiedRepairGrantId,
          consumedAt: completedAt,
        });
        return {
          decision: "dispatched" as const,
          taskId,
          stage: input.stage,
          method,
          trigger,
          storedPolicy,
          providerCalls: observedCalls,
          reused: false,
          joinedInFlight: false,
          stopAfterDesignSignOff: decision.stopAfterDesignSignOff,
          reason: parsed.reason,
          missingEvidence: [],
          record: failedRecord,
          updatedMode,
          roundOrdinal,
          maxPolicyRounds,
          continuedSameSession: actualContinuedSameSession,
          stopRedispatching: false,
          escalatedToUser: false,
        };
      }
      const verdictPayload = parsed.parsed;
      const latestForDeepRepeatCheck =
        (input.readLatestMode ? yield* input.readLatestMode() : undefined) ?? latestBeforeLookup;
      const repeatedDeepUnresolved = detectRepeatedUnresolvedFinding(
        latestForDeepRepeatCheck.reviewReceipts,
        input.stage,
        input.artifactScope,
        contentFingerprint,
        verdictPayload.blockingFindings,
      );
      const roundLimitReachedWithBlocking =
        trigger === "policy" &&
        !isLateStale &&
        verdictPayload.verdict === "changes_required" &&
        roundOrdinal >= maxPolicyRounds;
      const routing = routeReviewFindingsToOwner({
        rootThreadId: input.thread.id,
        nodes: input.hierarchyNodes ?? [],
        affectedLeafThreadIds: input.affectedLeafThreadIds ?? [],
        repeatedUnresolvedWithoutNewEvidence: repeatedDeepUnresolved,
        roundLimitReachedWithBlocking,
        verdict: verdictPayload.verdict,
      });
      const advisoryStop =
        !isLateStale &&
        verdictPayload.verdict === "pass" &&
        verdictPayload.advisoryFindings.length > 0;
      const shouldStopRedispatching = routing.stopRedispatching || advisoryStop;
      const escalatedToUser = routing.escalatedToUser === true;

      const terminalRecord: CoordinatorReviewRecord = {
        ...activeDeepBase,
        ...(actualContinuedSameSession ? { continuedSameSession: true } : {}),
        reviewRunId: dispatched.reviewRunId,
        ...(dispatched.childThreadId ? { childThreadId: dispatched.childThreadId } : {}),
        status: isLateStale ? "stale" : mapReviewVerdictToStatus(verdictPayload.verdict),
        verdict: isLateStale ? null : verdictPayload.verdict,
        verdictSummary: annotateSummaryWithFailover(verdictPayload.summary),
        ...(verdictPayload.blockingFindings.length > 0
          ? { blockingFindings: [...verdictPayload.blockingFindings] }
          : {}),
        ...(verdictPayload.advisoryFindings.length > 0
          ? { advisoryFindings: [...verdictPayload.advisoryFindings] }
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
        ...(shouldStopRedispatching ? { stopRedispatching: true } : {}),
        ...(escalatedToUser ? { escalatedToUser: true } : {}),
        observedModel: dispatched.observedModel ?? null,
        observedRawModel: dispatched.observedRawModel ?? dispatched.observedModel ?? null,
        observationSource: dispatched.observedModel != null ? "provider_turn_receipt" : "unknown",
        providerRequestId: dispatched.providerRequestId ?? null,
        observedProviderCalls: observedCalls,
        workspaceAccessGranted: true,
        billingProvenanceVerified: hasObservedBilling,
        nextOwner: routing.nextOwnerLabel,
        nextAction:
          input.userAuthorizedRepair === true
            ? "Repair modified scoped files; compute a fresh content fingerprint and rerun affected checks before parent acceptance."
            : advisoryStop
              ? "Passed with non-blocking advisory notes (0 blocking defects). Address worthwhile major/minor notes locally and verify gates without dispatching another automatic review round."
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
      const updatedMode = yield* persistReviewDelta({
        latestReview: terminalRecord,
        upsertReceiptRecord: terminalRecord,
        consumeOneTimeOverride: matchedOneTimeOverride,
        consumeRepairGrantId: verifiedRepairGrantId,
        consumedAt: completedAt,
      });
      return {
        decision: "dispatched" as const,
        taskId,
        stage: input.stage,
        method,
        trigger,
        storedPolicy,
        providerCalls: observedCalls,
        reused: false,
        joinedInFlight: false,
        stopAfterDesignSignOff: decision.stopAfterDesignSignOff,
        reason: escalatedToUser
          ? `${terminalRecord.verdictSummary ?? verdictPayload.summary} (Round ${roundOrdinal}/${maxPolicyRounds} limit reached with unresolved blocking findings: stop automatic re-review and escalate to user decision.)`
          : (terminalRecord.verdictSummary ?? verdictPayload.summary),
        missingEvidence: verdictPayload.missingEvidence,
        record: terminalRecord,
        updatedMode,
        roundOrdinal,
        maxPolicyRounds,
        continuedSameSession: actualContinuedSameSession,
        stopRedispatching: shouldStopRedispatching,
        escalatedToUser,
        ...(escalatedToUser
          ? {
              unresolvedBlockingFindings: verdictPayload.blockingFindings,
            }
          : {}),
      };
    }

    // Async child delegation proves dispatch only — NOT contacted provider calls or billing provenance.
    const activeDeepRecord: CoordinatorReviewRecord = {
      ...activeDeepBase,
      ...(actualContinuedSameSession ? { continuedSameSession: true } : {}),
      reviewRunId: dispatched.reviewRunId,
      ...(dispatched.childThreadId ? { childThreadId: dispatched.childThreadId } : {}),
      observedProviderCalls: 0,
      workspaceAccessGranted: true,
      billingProvenanceVerified: false,
      verdictSummary: annotateSummaryWithFailover(
        actualContinuedSameSession
          ? `Incremental deep review continued in same session (${activeResolution.bindingLabel}, round ${roundOrdinal}/${maxPolicyRounds}, run ${dispatched.reviewRunId}; awaiting child execution).`
          : `Deep review delegated (${activeResolution.bindingLabel}, round ${roundOrdinal}/${maxPolicyRounds}, run ${dispatched.reviewRunId}; awaiting child execution).`,
      ),
    };
    const updatedMode = yield* persistReviewDelta({
      latestReview: activeDeepRecord,
      upsertReceiptRecord: activeDeepRecord,
      consumeOneTimeOverride: matchedOneTimeOverride,
      consumeRepairGrantId: verifiedRepairGrantId,
      consumedAt: completedAt,
    });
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
      reason: annotateSummaryWithFailover(
        actualContinuedSameSession
          ? `Continued incremental deep review in existing session ${dispatched.childThreadId} (${dispatched.reviewRunId}, round ${roundOrdinal}/${maxPolicyRounds}).`
          : `Dispatched bounded deep review (${dispatched.reviewRunId}, round ${roundOrdinal}/${maxPolicyRounds}) with ${activeResolution.enforcedAccessMode}.`,
      ),
      missingEvidence: [],
      record: activeDeepRecord,
      updatedMode,
      roundOrdinal,
      maxPolicyRounds,
      continuedSameSession: actualContinuedSameSession,
      stopRedispatching: false,
      escalatedToUser: false,
    };
  });

  return yield* executeOwnedAttempt.pipe(
    Effect.tap((outcome) => Deferred.succeed(deferred, outcome)),
    Effect.tapError((error) => Deferred.fail(deferred, error)),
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
  readonly advisoryFindings?: ReadonlyArray<string> | undefined;
  readonly findings?: ReadonlyArray<CoordinatorReviewFinding> | undefined;
  readonly missingEvidence?: ReadonlyArray<string> | undefined;
  readonly coveredCriteria?: ReadonlyArray<string> | undefined;
  readonly inspectedDependencies?: ReadonlyArray<CoordinatorReviewDependencyVersion> | undefined;
  readonly currentDependencyVersions?: Readonly<Record<string, string>> | undefined;
  readonly currentArtifactFingerprint?: string | null | undefined;
  /** When true, recording a formal `passed` verdict requires explicit freshness evidence matching `contentFingerprint`. */
  readonly requireCurrentArtifactFreshness?: boolean | undefined;
  readonly reviewerModelSelection?: ModelSelection | null | undefined;
  readonly reviewRunId?: string | undefined;
  readonly childThreadId?: string | null | undefined;
  /** Host-verified pending review receipt matched from thread storage. */
  readonly verifiedPendingReceipt?: CoordinatorReviewRecord | null | undefined;
  /** Host-verified whether `reviewRunId` corresponds to a matching terminal review run on this thread. */
  readonly hostVerifiedRun?: boolean | undefined;
  /** Host-observed provider model from actual provider turn/usage events (never caller claims). */
  readonly observedModel?: string | null | undefined;
  readonly observedRawModel?: string | null | undefined;
  readonly observationSource?: CoordinatorReviewRecord["observationSource"] | undefined;
  readonly observedProviderCalls?: number | undefined;
  readonly manualHandoff?: boolean | undefined;
  /** Must ONLY be set by a trusted host user-confirmation action, never from an MCP caller flag. */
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
  readonly roundOrdinal?: number | undefined;
  readonly maxPolicyRounds?: number | undefined;
  readonly stopRedispatching?: boolean | undefined;
  readonly escalatedToUser?: boolean | undefined;
  readonly record: CoordinatorReviewRecord | null;
  readonly updatedMode: ThreadCoordinatorMode;
}

/**
 * Records a full-identity review outcome with host-verified provenance, preserving stored
 * milestone policies, `needs_evidence` separation, fail-closed formal-pass validation,
 * and stale detection on superseded artifacts.
 */
export function recordFullIdentityReviewOutcome(
  input: RecordReviewOutcomeInput,
): RecordedReviewOutcome {
  const { mode, taskId, stage, contentFingerprint, interactionMode, now } = input;
  const kind = mapReviewStageToKind(stage);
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
  const effectivePolicy: CoordinatorReviewMode =
    stage === "design"
      ? effectiveReviewSettings.planReview
      : effectiveReviewSettings.deliveryReview;
  const stopAfterPlanDelivery = stage === "design" && interactionMode === "plan";
  const nowIso = IsoDateTime.make(DateTime.formatIso(now));

  // Only policy-triggered reviews skip when collaboration strategy is off or stored policy is Off;
  // explicit_user_once still runs!
  if (
    trigger === "policy" &&
    (resolveThreadCoordinatorStrategy(mode) === "off" || effectivePolicy === "off")
  ) {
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

  const pending = input.verifiedPendingReceipt ?? null;
  const method: CoordinatorReviewMethod =
    pending?.mode ?? input.method ?? (effectivePolicy === "deep" ? "deep" : "single_turn");
  const artifactScope =
    pending?.identity?.artifactScope ??
    (input.artifactScope?.trim() || `${kind}:${contentFingerprint}`);
  const questionDigest =
    pending?.identity?.questionDigest ??
    (input.questionDigest?.trim() ||
      computeReviewQuestionDigest(`${stage} review of ${artifactScope}`));
  const resolvedBindingRevision =
    pending?.identity?.resolvedBindingRevision ??
    (input.resolvedBindingRevision?.trim() ||
      (input.reviewerModelSelection
        ? `${input.reviewerModelSelection.instanceId}/${input.reviewerModelSelection.model}`
        : "unverified-binding"));
  const protocolRevision =
    pending?.identity?.protocolRevision ??
    (input.protocolRevision?.trim() || AI_REVIEW_PROTOCOL_REVISION);

  const identity =
    pending?.identity ??
    buildReviewIdentity({
      rootTaskId: taskId,
      stage,
      artifactScope,
      contentFingerprint,
      questionDigest,
      method: mapReviewMethodToMode(method),
      resolvedBindingRevision,
      protocolRevision,
    });
  const identityKey = pending?.identityKey ?? computeReviewIdentityKey(identity);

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

  // Freshness check: compare against explicit currentArtifactFingerprint OR any newer non-stale
  // receipt recorded for the same (task, kind, artifactScope) in host storage.
  const explicitCurrentFingerprint = input.currentArtifactFingerprint?.trim() || null;
  const newerStoredReceipt = (mode.reviewReceipts ?? [])
    .slice()
    .reverse()
    .find(
      (candidate) =>
        candidate.taskId === taskId &&
        candidate.kind === kind &&
        candidate.stale !== true &&
        candidate.identity?.artifactScope === artifactScope &&
        candidate.artifactVersion !== contentFingerprint &&
        (pending === null || candidate.createdAt > pending.createdAt),
    );
  const authoritativeCurrentFingerprint =
    explicitCurrentFingerprint ?? newerStoredReceipt?.artifactVersion ?? null;
  const isLateStale =
    authoritativeCurrentFingerprint !== null &&
    authoritativeCurrentFingerprint !== contentFingerprint;

  const provenanceSource: CoordinatorReviewRecord["provenanceSource"] = input.manualHandoff
    ? "manual_handoff"
    : input.hostVerifiedRun === true
      ? "host_provider_run"
      : "caller_unverified";

  // Fail closed across EVERY entry point: neither unverified callers, unverified manual handoffs,
  // nor passes lacking current-artifact freshness evidence may establish a formal pass.
  const unverifiedCallerFormalPass =
    input.status === "passed" && provenanceSource === "caller_unverified";
  const manualCannotEstablishFormalPass =
    input.status === "passed" &&
    provenanceSource === "manual_handoff" &&
    input.manualHandoffVerifiedOrigin !== true;
  const missingFreshnessForFormalPass =
    input.requireCurrentArtifactFreshness === true &&
    input.status === "passed" &&
    explicitCurrentFingerprint === null;

  const effectiveStatus: CoordinatorReviewStatus = isLateStale
    ? "stale"
    : unverifiedCallerFormalPass || manualCannotEstablishFormalPass || missingFreshnessForFormalPass
      ? "blocked"
      : input.status;

  // Derive verdict strictly from effectiveStatus AFTER status validation so blocked/stale/failed
  // records NEVER carry a contradicting `verdict: "pass"`.
  const effectiveVerdict: CoordinatorReviewVerdict | null =
    effectiveStatus === "passed"
      ? "pass"
      : effectiveStatus === "changes_requested"
        ? "changes_required"
        : effectiveStatus === "needs_evidence"
          ? "needs_evidence"
          : null;

  const attemptOrdinal =
    (mode.reviewReceipts ?? []).filter((entry) => entry.identityKey === identityKey).length + 1;
  const reviewId = pending?.reviewId ?? `review:${taskId}:${kind}:${DateTime.toEpochMillis(now)}`;
  const attemptId = pending?.attemptId ?? `attempt:${reviewId}:${attemptOrdinal}`;

  const blockedReason = unverifiedCallerFormalPass
    ? "Formal pass rejected: reviewer execution, identity, and terminal result were not verified against host storage."
    : manualCannotEstablishFormalPass
      ? "Manual handoff response could not establish independent reviewer identity and access mode."
      : missingFreshnessForFormalPass
        ? "Formal pass withheld because current artifact freshness could not be verified (supply currentArtifactFingerprint matching the reviewed artifact)."
        : undefined;

  const observedModel =
    provenanceSource === "host_provider_run" ? (input.observedModel ?? null) : null;
  const observedRawModel =
    provenanceSource === "host_provider_run"
      ? (input.observedRawModel ?? input.observedModel ?? null)
      : null;
  const observationSource: CoordinatorReviewRecord["observationSource"] =
    provenanceSource === "host_provider_run" && observedModel !== null
      ? (input.observationSource ?? "provider_turn_receipt")
      : "unknown";
  const observedProviderCalls =
    provenanceSource === "host_provider_run" ? (input.observedProviderCalls ?? 0) : 0;
  const billingProvenanceVerified =
    provenanceSource === "host_provider_run" && observedProviderCalls > 0 && observedModel !== null;

  const recordPriorLedger = buildPriorReviewLedger({
    receipts: mode.reviewReceipts,
    taskId,
    stage,
    artifactScope,
  });
  const roundOrdinal = pending?.roundOrdinal ?? recordPriorLedger.completedRounds + 1;
  const maxPolicyRounds = pending?.maxPolicyRounds ?? recordPriorLedger.maxPolicyRounds;
  const advisoryList = input.advisoryFindings ?? pending?.advisoryFindings ?? [];
  const hasStructuredNonBlockingOnly =
    effectiveStatus === "changes_requested" &&
    input.findings !== undefined &&
    input.findings.length > 0 &&
    (input.blockingFindings === undefined || input.blockingFindings.length === 0) &&
    input.findings.every((f) => f.severity !== "blocking");
  const normalizedStatus: CoordinatorReviewStatus = hasStructuredNonBlockingOnly
    ? "passed"
    : effectiveStatus;
  const normalizedVerdict: CoordinatorReviewVerdict | null = hasStructuredNonBlockingOnly
    ? "pass"
    : effectiveVerdict;

  const roundLimitReachedWithBlocking =
    trigger === "policy" &&
    normalizedStatus === "changes_requested" &&
    roundOrdinal >= maxPolicyRounds;
  const advisoryStop =
    normalizedStatus === "passed" && (advisoryList.length > 0 || hasStructuredNonBlockingOnly);
  const shouldStopRedispatching = roundLimitReachedWithBlocking || advisoryStop;

  const record: CoordinatorReviewRecord = {
    ...pending,
    reviewId,
    attemptId,
    originalReviewId: pending?.originalReviewId ?? reviewId,
    originalAttemptId: pending?.originalAttemptId ?? attemptId,
    taskId,
    kind,
    mode: method,
    artifactVersion: contentFingerprint,
    identityKey,
    identity,
    roundOrdinal,
    maxPolicyRounds,
    status: normalizedStatus,
    verdict: normalizedVerdict,
    verdictSummary: capVerdictSummary(
      blockedReason !== undefined ? blockedReason : input.verdictSummary,
    ),
    trigger,
    provenanceSource,
    // Manual handoffs and unverified callers NEVER claim provider-observed model or billing provenance.
    observedModel,
    ...(observedRawModel !== null ? { observedRawModel } : {}),
    observationSource,
    observedProviderCalls,
    billingProvenanceVerified,
    ...(input.blockingFindings && input.blockingFindings.length > 0 && !hasStructuredNonBlockingOnly
      ? { blockingFindings: input.blockingFindings.slice(0, 20) }
      : {}),
    ...(advisoryList.length > 0 ? { advisoryFindings: advisoryList.slice(0, 20) } : {}),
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
    ...(input.childThreadId !== undefined && input.childThreadId !== null
      ? { childThreadId: input.childThreadId }
      : {}),
    ...(shouldStopRedispatching ? { stopRedispatching: true } : {}),
    ...(roundLimitReachedWithBlocking
      ? {
          escalatedToUser: true,
          nextOwner: "user",
          nextAction: `Automatic ${stage} review reached the ${maxPolicyRounds}-round limit (${roundOrdinal}/${maxPolicyRounds}) with unresolved blocking findings; stop automatic re-review and present the remaining blocking findings and tradeoffs directly to the user for decision.`,
        }
      : advisoryStop
        ? {
            nextAction:
              "Passed with non-blocking advisory notes (0 blocking defects). Address worthwhile major/minor notes locally and verify gates without dispatching another automatic review round.",
          }
        : {}),
    ...(isLateStale
      ? {
          stale: true,
          staleReason: `Artifact moved on to ${authoritativeCurrentFingerprint} before verdict for ${contentFingerprint} arrived.`,
        }
      : {}),
    ...(blockedReason !== undefined ? { blockedReason } : {}),
    createdAt: pending?.createdAt ?? nowIso,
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
    roundOrdinal,
    maxPolicyRounds,
    ...(shouldStopRedispatching ? { stopRedispatching: true } : {}),
    ...(roundLimitReachedWithBlocking ? { escalatedToUser: true } : {}),
    record,
    updatedMode: {
      ...mode,
      activeTaskId: taskId,
      latestReview: record,
      reviewReceipts: upsertReceipt(mode.reviewReceipts, record),
    },
  };
}
