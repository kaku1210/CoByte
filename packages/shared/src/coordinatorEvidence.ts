import {
  IsoDateTime,
  type AttemptModelEvidence,
  type ModelObservationSource,
  type ModelSelection,
  type ModelTargetOrigin,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type ServerProvider,
} from "@cobyte/contracts";
import * as DateTime from "effect/DateTime";

export interface ObservedModelResolution {
  readonly rawModel: string;
  readonly canonicalModel: string;
}

/**
 * Strips trailing provider release-date suffixes (e.g. `-20250929`, `@20250514`) only when comparing
 * canonical identities; the original raw identifier is always preserved separately.
 */
function stripReleaseDateSuffix(model: string): string {
  return model.replace(/(?:[-@](?:20\d{6}|\d{4}-\d{2}-\d{2}))$/u, "");
}

/**
 * Resolves a reliable canonical model slug from explicit aliases or provider catalog metadata while
 * preserving the original raw model string verbatim.
 */
export function canonicalizeObservedModel(
  rawModel: string,
  options?: {
    readonly providerInstanceId?: string | undefined;
    readonly modelAliases?:
      | Readonly<Record<string, string>>
      | ReadonlyMap<string, string>
      | undefined;
    readonly providers?: ReadonlyArray<ServerProvider> | undefined;
  },
): ObservedModelResolution {
  const trimmed = rawModel.trim();
  const aliases = options?.modelAliases;
  const aliasFromMap =
    aliases === undefined
      ? undefined
      : aliases instanceof Map
        ? aliases.get(trimmed)
        : Object.hasOwn(aliases, trimmed)
          ? (aliases as Readonly<Record<string, string>>)[trimmed]
          : undefined;
  if (aliasFromMap !== undefined && aliasFromMap.trim().length > 0) {
    return { rawModel: trimmed, canonicalModel: aliasFromMap.trim() };
  }

  const provider =
    options?.providerInstanceId !== undefined
      ? options.providers?.find((candidate) => candidate.instanceId === options.providerInstanceId)
      : undefined;
  if (provider !== undefined) {
    const lowered = trimmed.toLowerCase();
    const matched = provider.models.find(
      (candidate) =>
        candidate.slug.toLowerCase() === lowered ||
        candidate.aliases?.some((alias) => alias.toLowerCase() === lowered),
    );
    if (matched !== undefined) {
      return { rawModel: trimmed, canonicalModel: matched.slug };
    }
    const stripped = stripReleaseDateSuffix(lowered);
    if (stripped !== lowered) {
      const strippedMatch = provider.models.find(
        (candidate) =>
          candidate.slug.toLowerCase() === stripped ||
          candidate.aliases?.some((alias) => alias.toLowerCase() === stripped),
      );
      if (strippedMatch !== undefined) {
        return { rawModel: trimmed, canonicalModel: strippedMatch.slug };
      }
    }
  }

  return { rawModel: trimmed, canonicalModel: trimmed };
}

function modelsEquivalent(
  dispatched: string,
  observedCanonical: string,
  options?: Parameters<typeof canonicalizeObservedModel>[1],
): boolean {
  const left = canonicalizeObservedModel(dispatched, options).canonicalModel.toLowerCase();
  const right = observedCanonical.trim().toLowerCase();
  if (left === right) return true;
  return stripReleaseDateSuffix(left) === stripReleaseDateSuffix(right);
}

/** Whether an observation source constitutes independent provider verification (not mere request echo). */
export function isVerifiedModelObservationSource(source: ModelObservationSource): boolean {
  return (
    source === "provider_turn_receipt" ||
    source === "provider_usage_record" ||
    source === "late_usage_backfill"
  );
}

export interface BuildAttemptEvidenceInput {
  readonly attempt: Pick<
    OrchestrationV2RunAttempt,
    | "id"
    | "runId"
    | "attemptOrdinal"
    | "status"
    | "startedAt"
    | "completedAt"
    | "expectedTarget"
    | "expectedTargetSource"
    | "dispatchedTarget"
    | "modelEvidence"
  >;
  readonly run: Pick<
    OrchestrationV2Run,
    | "id"
    | "modelSelection"
    | "requestedAt"
    | "startedAt"
    | "coordinatorTaskId"
    | "coordinatorStageId"
    | "expectedTarget"
    | "expectedTargetSource"
  > & { readonly status?: OrchestrationV2Run["status"] | undefined };
  readonly providerTurns: ReadonlyArray<
    Pick<
      OrchestrationV2ProviderTurn,
      | "id"
      | "runAttemptId"
      | "ordinal"
      | "model"
      | "observedModelRaw"
      | "observationSource"
      | "observedAt"
      | "completedAt"
      | "startedAt"
      | "turnTokenUsage"
    >
  >;
  readonly lateUsageObservation?: {
    readonly model: string;
    readonly observedAt?: IsoDateTime | undefined;
  } | null;
  readonly modelAliases?:
    | Readonly<Record<string, string>>
    | ReadonlyMap<string, string>
    | undefined;
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
}

/**
 * Constructs per-attempt model evidence retaining expected target, concrete dispatched target,
 * provider-verifiable observed model, raw alias identity, mismatch flags, and late backfills.
 */
export function buildAttemptModelEvidence(input: BuildAttemptEvidenceInput): AttemptModelEvidence {
  const { attempt, run, providerTurns, lateUsageObservation, modelAliases, providers } = input;
  const dispatchedTarget: ModelSelection = attempt.dispatchedTarget ?? run.modelSelection;
  const expectedTarget: ModelSelection | null =
    attempt.expectedTarget !== undefined
      ? attempt.expectedTarget
      : run.expectedTarget !== undefined
        ? run.expectedTarget
        : dispatchedTarget;
  const expectedSource: ModelTargetOrigin =
    attempt.expectedTargetSource ?? run.expectedTargetSource ?? "legacy_inherit";

  const attemptTurns = providerTurns
    .filter((turn) => turn.runAttemptId === attempt.id)
    .sort((left, right) => left.ordinal - right.ordinal);

  const canonicalOpts = {
    providerInstanceId: dispatchedTarget.instanceId,
    modelAliases,
    providers,
  };

  // Select the newest verified provider turn observation first; never allow a newer
  // request-echo record to shadow an earlier verified provider receipt.
  let rawObserved: string | null = null;
  let observationSource: ModelObservationSource = "unknown";
  let observedAt: IsoDateTime | null = null;
  let backfilled = attempt.modelEvidence?.backfilled === true;

  let bestUnverifiedRaw: string | null = null;
  let bestUnverifiedSource: ModelObservationSource = "unknown";
  let bestUnverifiedObservedAt: IsoDateTime | null = null;

  for (let i = attemptTurns.length - 1; i >= 0; i -= 1) {
    const turn = attemptTurns[i]!;
    const reported = turn.observedModelRaw ?? turn.model ?? turn.turnTokenUsage?.models?.[0];
    if (reported === undefined || reported.trim().length === 0) continue;
    const candidateSource: ModelObservationSource =
      turn.observationSource ?? "provider_turn_receipt";
    const timestamp = turn.observedAt ?? turn.completedAt ?? turn.startedAt;
    const candidateObservedAt = timestamp ? IsoDateTime.make(DateTime.formatIso(timestamp)) : null;
    if (isVerifiedModelObservationSource(candidateSource)) {
      rawObserved = reported.trim();
      observationSource = candidateSource;
      observedAt = candidateObservedAt;
      break;
    }
    if (bestUnverifiedRaw === null) {
      bestUnverifiedRaw = reported.trim();
      bestUnverifiedSource = candidateSource;
      bestUnverifiedObservedAt = candidateObservedAt;
    }
  }

  // If no verified turn receipt was found, preserve any previously verified stored attempt evidence
  // before falling back to an unverified request-echo observation.
  if (
    rawObserved === null &&
    attempt.modelEvidence !== undefined &&
    isVerifiedModelObservationSource(attempt.modelEvidence.observationSource) &&
    (attempt.modelEvidence.observedRawModel ?? attempt.modelEvidence.observedModel) !== null
  ) {
    rawObserved = attempt.modelEvidence.observedRawModel ?? attempt.modelEvidence.observedModel;
    observationSource = attempt.modelEvidence.observationSource;
    observedAt = attempt.modelEvidence.observedAt ?? null;
  }

  if (rawObserved === null && bestUnverifiedRaw !== null) {
    rawObserved = bestUnverifiedRaw;
    observationSource = bestUnverifiedSource;
    observedAt = bestUnverifiedObservedAt;
  } else if (
    rawObserved === null &&
    attempt.modelEvidence !== undefined &&
    (attempt.modelEvidence.observedRawModel ?? attempt.modelEvidence.observedModel) !== null
  ) {
    rawObserved = attempt.modelEvidence.observedRawModel ?? attempt.modelEvidence.observedModel;
    observationSource = attempt.modelEvidence.observationSource;
    observedAt = attempt.modelEvidence.observedAt ?? null;
  }

  // Late native usage backfill fills unknown or request-echo-only observations.
  if (
    lateUsageObservation &&
    lateUsageObservation.model.trim().length > 0 &&
    (rawObserved === null || !isVerifiedModelObservationSource(observationSource))
  ) {
    rawObserved = lateUsageObservation.model.trim();
    observationSource = "late_usage_backfill";
    observedAt = lateUsageObservation.observedAt ?? observedAt;
    backfilled = true;
  }

  const canonicalized =
    rawObserved !== null ? canonicalizeObservedModel(rawObserved, canonicalOpts) : null;
  // Request-echo adapters only prove dispatch; do not misrepresent echo as provider-verified execution.
  const verified = isVerifiedModelObservationSource(observationSource);
  const observedModel = verified && canonicalized !== null ? canonicalized.canonicalModel : null;
  const mismatchDetected =
    verified &&
    canonicalized !== null &&
    !modelsEquivalent(dispatchedTarget.model, canonicalized.canonicalModel, canonicalOpts);
  const mismatchDetail = mismatchDetected
    ? `Dispatched "${dispatchedTarget.model}" on "${dispatchedTarget.instanceId}", but provider reported "${canonicalized!.rawModel}".`
    : null;

  const dispatchedAtDate = attempt.startedAt ?? run.startedAt ?? run.requestedAt;

  return {
    attemptId: attempt.id,
    attemptOrdinal: attempt.attemptOrdinal,
    runId: run.id,
    ...(run.coordinatorStageId === undefined ? {} : { stageId: run.coordinatorStageId }),
    ...(run.coordinatorTaskId === undefined ? {} : { taskId: run.coordinatorTaskId }),
    expectedTarget,
    expectedSource,
    dispatchedTarget,
    dispatchedAt: IsoDateTime.make(
      dispatchedAtDate ? DateTime.formatIso(dispatchedAtDate) : "1970-01-01T00:00:00.000Z",
    ),
    observedModel,
    observedRawModel: canonicalized?.rawModel ?? null,
    observedCanonicalModel: canonicalized?.canonicalModel ?? null,
    observationSource,
    ...(observedAt === null ? {} : { observedAt }),
    mismatchDetected,
    ...(mismatchDetail === null ? {} : { mismatchDetail }),
    ...(backfilled ? { backfilled: true } : {}),
    status: attempt.status,
  };
}

/**
 * Builds ordered per-attempt model evidence for every attempt of a run (including failed,
 * retried, interrupted, and superseded attempts).
 */
export function collectRunAttemptEvidence(input: {
  readonly run: BuildAttemptEvidenceInput["run"];
  readonly attempts: ReadonlyArray<BuildAttemptEvidenceInput["attempt"]>;
  readonly providerTurns: BuildAttemptEvidenceInput["providerTurns"];
  readonly lateUsageByAttemptId?: ReadonlyMap<
    string,
    { readonly model: string; readonly observedAt?: IsoDateTime | undefined }
  >;
  readonly modelAliases?:
    | Readonly<Record<string, string>>
    | ReadonlyMap<string, string>
    | undefined;
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
}): ReadonlyArray<AttemptModelEvidence> {
  const runAttempts = (input.attempts ?? [])
    .filter((attempt) => attempt.runId === input.run.id)
    .sort((left, right) => left.attemptOrdinal - right.attemptOrdinal);

  if (runAttempts.length === 0) {
    // Synthesize a dispatch entry before the first attempt row commits, preserving terminal run status
    // rather than falsely reporting a finished/failed/cancelled run as "pending".
    const dispatched = input.run.modelSelection;
    const rawRunStatus = input.run.status;
    const syntheticStatus =
      rawRunStatus === "completed" ||
      rawRunStatus === "failed" ||
      rawRunStatus === "cancelled" ||
      rawRunStatus === "interrupted" ||
      rawRunStatus === "running"
        ? rawRunStatus
        : "pending";
    return [
      {
        attemptId: `${input.run.id}:${syntheticStatus}`,
        attemptOrdinal: 1,
        runId: input.run.id,
        ...(input.run.coordinatorStageId === undefined
          ? {}
          : { stageId: input.run.coordinatorStageId }),
        ...(input.run.coordinatorTaskId === undefined
          ? {}
          : { taskId: input.run.coordinatorTaskId }),
        expectedTarget: input.run.expectedTarget ?? dispatched,
        expectedSource: input.run.expectedTargetSource ?? "legacy_inherit",
        dispatchedTarget: dispatched,
        dispatchedAt: IsoDateTime.make(
          (input.run.startedAt ?? input.run.requestedAt)
            ? DateTime.formatIso((input.run.startedAt ?? input.run.requestedAt)!)
            : "1970-01-01T00:00:00.000Z",
        ),
        observedModel: null,
        observedRawModel: null,
        observedCanonicalModel: null,
        observationSource: "unknown",
        mismatchDetected: false,
        status: syntheticStatus,
      },
    ];
  }

  return runAttempts.map((attempt) =>
    buildAttemptModelEvidence({
      attempt,
      run: input.run,
      providerTurns: input.providerTurns,
      lateUsageObservation: input.lateUsageByAttemptId?.get(attempt.id) ?? null,
      modelAliases: input.modelAliases,
      providers: input.providers,
    }),
  );
}
