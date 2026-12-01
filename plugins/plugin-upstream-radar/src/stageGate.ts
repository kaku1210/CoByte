// @effect-diagnostics nodeBuiltinImport:off -- Persists Stage 1 to Stage 2 calibration & unlock state atomically via node:fs.
// @effect-diagnostics globalDate:off -- Stamps calibration and unlock transitions when caller omits an explicit ISO timestamp.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { UpstreamChangeInput } from "./policy.ts";
import type { AbsorptionStrategy, UpstreamClass, UpstreamClassification } from "./triage.ts";

export type RadarStage = "stage-1-readonly" | "stage-2-gated";

export interface CalibrationRoundRecord {
  readonly roundId: string;
  readonly verifiedAt: string;
  readonly verifiedBy: string;
  readonly sampleCount: number;
  readonly correctCount: number;
  readonly accuracyPct: number;
  readonly passed: boolean;
  readonly notes?: string | undefined;
}

export interface Stage2UnlockApproval {
  readonly approved: boolean;
  readonly approvedBy?: string | undefined;
  readonly approvedAt?: string | undefined;
  readonly expiresAt?: string | undefined;
  readonly note?: string | undefined;
}

export interface StageGateState {
  readonly schemaVersion: 1;
  readonly activeStage: RadarStage;
  readonly requiredConsecutivePerfectRounds: number;
  readonly requiredAccuracyPct: number;
  readonly minimumSamplesPerRound: number;
  readonly consecutivePerfectRounds: number;
  readonly calibrationRounds: ReadonlyArray<CalibrationRoundRecord>;
  readonly explicitUnlockApproval: Stage2UnlockApproval;
  readonly stage2AllowedCategories: ReadonlyArray<"A" | "B">;
  readonly updatedAt: string;
}

export interface StageGateStatusSnapshot {
  readonly activeStage: RadarStage;
  readonly unlocked: boolean;
  readonly calibrationSatisfied: boolean;
  readonly consecutivePerfectRounds: number;
  readonly requiredConsecutivePerfectRounds: number;
  readonly requiredAccuracyPct: number;
  readonly explicitApprovalActive: boolean;
  readonly reason: string;
}

export interface Stage2DispatchProposal {
  readonly proposalId: string;
  readonly mode: "isolated-worktree-proposal";
  readonly prSha: string;
  readonly prNumber?: number | undefined;
  readonly title: string;
  readonly classification: "A" | "B";
  readonly strategy: Extract<AbsorptionStrategy, "cherry-pick" | "idea-sync">;
  readonly suggestedBranch: string;
  readonly requiresHumanApproval: true;
  readonly mutatesMainRepoDirectly: false;
  readonly touchedSeams: ReadonlyArray<string>;
  readonly divergedFiles: ReadonlyArray<string>;
  readonly verificationCommands: ReadonlyArray<string>;
  readonly createdAt: string;
}

export type Stage2EligibilityResult =
  | {
      readonly eligible: true;
      readonly proposal: Stage2DispatchProposal;
    }
  | {
      readonly eligible: false;
      readonly code:
        | "d-class-prohibited"
        | "c-class-requires-plugin-card"
        | "incomplete-diff-requires-manual-review"
        | "stage1-readonly-gate-locked";
      readonly reason: string;
    };

export type StageGateTransitionResult =
  | {
      readonly ok: true;
      readonly state: StageGateState;
    }
  | {
      readonly ok: false;
      readonly code: "invalid-calibration" | "calibration-incomplete";
      readonly message: string;
    };

export const DEFAULT_REQUIRED_CALIBRATION_ROUNDS = 3;
export const DEFAULT_REQUIRED_ACCURACY_PCT = 100;

function parseIsoInstantMs(iso: string | undefined): number | undefined {
  if (typeof iso !== "string" || iso.trim().length === 0) return undefined;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function isCalibrationRoundPassing(
  sampleCount: number,
  correctCount: number,
  minimumSamplesPerRound: number,
  requiredAccuracyPct: number,
): boolean {
  if (
    !Number.isInteger(sampleCount) ||
    !Number.isInteger(correctCount) ||
    sampleCount < minimumSamplesPerRound ||
    correctCount < 0 ||
    correctCount > sampleCount
  ) {
    return false;
  }
  if (requiredAccuracyPct >= 100) {
    return correctCount === sampleCount;
  }
  return correctCount * 100 >= requiredAccuracyPct * sampleCount;
}

function computeExactAccuracyPct(sampleCount: number, correctCount: number): number {
  if (sampleCount <= 0) return 0;
  if (correctCount === sampleCount) return 100;
  // Floor to 2 decimals when imperfect so 29999/30000 never rounds up to 100.
  return Math.min(99.99, Math.floor((correctCount / sampleCount) * 10000) / 100);
}

/** Creates the default Stage 1 read-only gate state; Stage 2 is always locked by default. */
export function createDefaultStageGateState(options?: {
  readonly requiredConsecutivePerfectRounds?: number | undefined;
  readonly requiredAccuracyPct?: number | undefined;
  readonly minimumSamplesPerRound?: number | undefined;
  readonly nowIso?: string | undefined;
}): StageGateState {
  const nowIso = options?.nowIso ?? new Date().toISOString();
  return {
    schemaVersion: 1,
    activeStage: "stage-1-readonly",
    requiredConsecutivePerfectRounds: Math.max(
      DEFAULT_REQUIRED_CALIBRATION_ROUNDS,
      Math.trunc(options?.requiredConsecutivePerfectRounds ?? DEFAULT_REQUIRED_CALIBRATION_ROUNDS),
    ),
    requiredAccuracyPct: DEFAULT_REQUIRED_ACCURACY_PCT,
    minimumSamplesPerRound: Math.max(1, Math.trunc(options?.minimumSamplesPerRound ?? 1)),
    consecutivePerfectRounds: 0,
    calibrationRounds: [],
    explicitUnlockApproval: { approved: false },
    stage2AllowedCategories: ["A", "B"],
    updatedAt: nowIso,
  };
}

function validateAndDeriveStreak(
  rounds: ReadonlyArray<CalibrationRoundRecord>,
  minimumSamplesPerRound: number,
  requiredAccuracyPct: number,
): { readonly valid: boolean; readonly streak: number } {
  const seenRoundIds = new Set<string>();
  const derivedPassed: Array<boolean> = [];
  for (const round of rounds) {
    if (
      !round ||
      typeof round.roundId !== "string" ||
      round.roundId.trim().length === 0 ||
      typeof round.verifiedBy !== "string" ||
      round.verifiedBy.trim().length === 0 ||
      parseIsoInstantMs(round.verifiedAt) === undefined ||
      seenRoundIds.has(round.roundId.trim())
    ) {
      return { valid: false, streak: 0 };
    }
    seenRoundIds.add(round.roundId.trim());
    derivedPassed.push(
      isCalibrationRoundPassing(
        round.sampleCount,
        round.correctCount,
        minimumSamplesPerRound,
        requiredAccuracyPct,
      ),
    );
  }
  let streak = 0;
  for (let i = derivedPassed.length - 1; i >= 0; i -= 1) {
    if (derivedPassed[i]) {
      streak += 1;
    } else {
      break;
    }
  }
  return { valid: true, streak };
}

export function evaluateStageGateStatus(
  state: StageGateState,
  nowIso?: string,
): StageGateStatusSnapshot {
  const now = nowIso ?? new Date().toISOString();
  const nowMs = parseIsoInstantMs(now);
  const enforcedRequiredRounds = Math.max(
    DEFAULT_REQUIRED_CALIBRATION_ROUNDS,
    Math.trunc(state.requiredConsecutivePerfectRounds || DEFAULT_REQUIRED_CALIBRATION_ROUNDS),
  );
  const enforcedRequiredAccuracy = DEFAULT_REQUIRED_ACCURACY_PCT;
  const enforcedMinSamples = Math.max(1, Math.trunc(state.minimumSamplesPerRound || 1));
  const derived = validateAndDeriveStreak(
    state.calibrationRounds,
    enforcedMinSamples,
    enforcedRequiredAccuracy,
  );
  const effectiveStreak = derived.valid ? derived.streak : 0;
  const calibrationSatisfied = derived.valid && effectiveStreak >= enforcedRequiredRounds;

  const approverValid =
    typeof state.explicitUnlockApproval.approvedBy === "string" &&
    state.explicitUnlockApproval.approvedBy.trim().length > 0;
  const expiresMs =
    state.explicitUnlockApproval.expiresAt !== undefined
      ? parseIsoInstantMs(state.explicitUnlockApproval.expiresAt)
      : undefined;
  const approvalNotExpired =
    state.explicitUnlockApproval.expiresAt === undefined
      ? true
      : nowMs !== undefined && expiresMs !== undefined && expiresMs > nowMs;
  const explicitApprovalActive =
    state.explicitUnlockApproval.approved && approverValid && approvalNotExpired;
  const unlocked =
    state.activeStage === "stage-2-gated" && calibrationSatisfied && explicitApprovalActive;

  let reason: string;
  if (unlocked) {
    reason = `Stage 2 gated proposals unlocked (${effectiveStreak}/${enforcedRequiredRounds} consecutive ${enforcedRequiredAccuracy}% calibration rounds + explicit approval by ${state.explicitUnlockApproval.approvedBy}).`;
  } else if (!derived.valid) {
    reason =
      "Locked in Stage 1 read-only mode: calibration history failed integrity validation (duplicate round ID, missing verifier, or invalid timestamp).";
  } else if (!calibrationSatisfied) {
    reason = `Locked in Stage 1 read-only mode: ${effectiveStreak}/${enforcedRequiredRounds} consecutive ${enforcedRequiredAccuracy}% human-verified calibration rounds completed.`;
  } else if (!state.explicitUnlockApproval.approved || !approverValid) {
    reason = `Calibration threshold met (${effectiveStreak}/${enforcedRequiredRounds}), awaiting explicit human unlock approval to enter Stage 2.`;
  } else if (!approvalNotExpired) {
    reason = "Explicit Stage 2 unlock approval has expired; reverted to Stage 1 read-only mode.";
  } else {
    reason = "Locked in Stage 1 read-only mode.";
  }

  return {
    activeStage: unlocked ? "stage-2-gated" : "stage-1-readonly",
    unlocked,
    calibrationSatisfied,
    consecutivePerfectRounds: effectiveStreak,
    requiredConsecutivePerfectRounds: enforcedRequiredRounds,
    requiredAccuracyPct: enforcedRequiredAccuracy,
    explicitApprovalActive,
    reason,
  };
}

export function isStage2Unlocked(state: StageGateState, nowIso?: string): boolean {
  return evaluateStageGateStatus(state, nowIso).unlocked;
}

/**
 * Records one human-verified Stage 1 triage accuracy round.
 * Any round below exact 100% accuracy resets the streak and automatically relocks Stage 2.
 */
export function recordCalibrationRound(
  state: StageGateState,
  input: {
    readonly verifiedBy: string;
    readonly sampleCount: number;
    readonly correctCount: number;
    readonly verifiedAt?: string | undefined;
    readonly roundId?: string | undefined;
    readonly notes?: string | undefined;
  },
): StageGateTransitionResult {
  const verifiedBy = input.verifiedBy.trim();
  if (!verifiedBy) {
    return {
      ok: false,
      code: "invalid-calibration",
      message: "verifiedBy must be a non-empty maintainer identity.",
    };
  }
  const verifiedAt = input.verifiedAt ?? new Date().toISOString();
  if (parseIsoInstantMs(verifiedAt) === undefined) {
    return {
      ok: false,
      code: "invalid-calibration",
      message: `Invalid verifiedAt ISO timestamp "${verifiedAt}".`,
    };
  }
  if (
    !Number.isInteger(input.sampleCount) ||
    !Number.isInteger(input.correctCount) ||
    input.sampleCount < state.minimumSamplesPerRound ||
    input.correctCount < 0 ||
    input.correctCount > input.sampleCount
  ) {
    return {
      ok: false,
      code: "invalid-calibration",
      message: `Invalid calibration counts: sampleCount must be >= ${state.minimumSamplesPerRound} and 0 <= correctCount <= sampleCount.`,
    };
  }

  const roundId = (
    input.roundId ?? `cal-${state.calibrationRounds.length + 1}-${verifiedAt.slice(0, 10)}`
  ).trim();
  if (!roundId) {
    return {
      ok: false,
      code: "invalid-calibration",
      message: "roundId must be a non-empty identifier.",
    };
  }
  if (state.calibrationRounds.some((existing) => existing.roundId.trim() === roundId)) {
    return {
      ok: false,
      code: "invalid-calibration",
      message: `Duplicate calibration roundId "${roundId}" is rejected.`,
    };
  }

  const enforcedAccuracy = DEFAULT_REQUIRED_ACCURACY_PCT;
  const accuracyPct = computeExactAccuracyPct(input.sampleCount, input.correctCount);
  const passed = isCalibrationRoundPassing(
    input.sampleCount,
    input.correctCount,
    state.minimumSamplesPerRound,
    enforcedAccuracy,
  );

  const nextRounds: ReadonlyArray<CalibrationRoundRecord> = [
    ...state.calibrationRounds,
    {
      roundId,
      verifiedAt,
      verifiedBy,
      sampleCount: input.sampleCount,
      correctCount: input.correctCount,
      accuracyPct,
      passed,
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
    },
  ];
  const derived = validateAndDeriveStreak(
    nextRounds,
    state.minimumSamplesPerRound,
    enforcedAccuracy,
  );
  const nextStreak = derived.valid ? derived.streak : 0;

  return {
    ok: true,
    state: {
      ...state,
      requiredConsecutivePerfectRounds: Math.max(
        DEFAULT_REQUIRED_CALIBRATION_ROUNDS,
        state.requiredConsecutivePerfectRounds,
      ),
      requiredAccuracyPct: enforcedAccuracy,
      // Any calibration drop immediately revokes Stage 2 unlock to enforce safety-first triage.
      activeStage: passed ? state.activeStage : "stage-1-readonly",
      consecutivePerfectRounds: nextStreak,
      calibrationRounds: nextRounds,
      explicitUnlockApproval: passed ? state.explicitUnlockApproval : { approved: false },
      updatedAt: verifiedAt,
    },
  };
}

/** Explicitly unlocks Stage 2 gated proposals only after the required consecutive calibration streak is met. */
export function unlockStage2(
  state: StageGateState,
  input: {
    readonly approvedBy: string;
    readonly approvedAt?: string | undefined;
    readonly expiresAt?: string | undefined;
    readonly note?: string | undefined;
  },
): StageGateTransitionResult {
  const approvedBy = input.approvedBy.trim();
  if (!approvedBy) {
    return {
      ok: false,
      code: "invalid-calibration",
      message: "approvedBy must be a non-empty maintainer identity.",
    };
  }
  const approvedAt = input.approvedAt ?? new Date().toISOString();
  const approvedAtMs = parseIsoInstantMs(approvedAt);
  if (approvedAtMs === undefined) {
    return {
      ok: false,
      code: "invalid-calibration",
      message: `Invalid approvedAt ISO timestamp "${approvedAt}".`,
    };
  }
  if (input.expiresAt !== undefined) {
    const expiresMs = parseIsoInstantMs(input.expiresAt);
    if (expiresMs === undefined || expiresMs <= approvedAtMs) {
      return {
        ok: false,
        code: "invalid-calibration",
        message: "expiresAt must be a valid ISO timestamp strictly after approvedAt.",
      };
    }
  }

  const currentStatus = evaluateStageGateStatus(state, approvedAt);
  if (!currentStatus.calibrationSatisfied) {
    return {
      ok: false,
      code: "calibration-incomplete",
      message: `Cannot unlock Stage 2: only ${currentStatus.consecutivePerfectRounds}/${currentStatus.requiredConsecutivePerfectRounds} consecutive ${currentStatus.requiredAccuracyPct}% calibration rounds completed.`,
    };
  }

  return {
    ok: true,
    state: {
      ...state,
      requiredConsecutivePerfectRounds: currentStatus.requiredConsecutivePerfectRounds,
      requiredAccuracyPct: currentStatus.requiredAccuracyPct,
      consecutivePerfectRounds: currentStatus.consecutivePerfectRounds,
      activeStage: "stage-2-gated",
      explicitUnlockApproval: {
        approved: true,
        approvedBy,
        approvedAt,
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
      },
      updatedAt: approvedAt,
    },
  };
}

/** Immediately relocks the radar into Stage 1 read-only triage mode. */
export function lockStage2(
  state: StageGateState,
  input?: {
    readonly lockedBy?: string | undefined;
    readonly lockedAt?: string | undefined;
    readonly note?: string | undefined;
  },
): StageGateState {
  const lockedAt = input?.lockedAt ?? new Date().toISOString();
  return {
    ...state,
    activeStage: "stage-1-readonly",
    explicitUnlockApproval: {
      approved: false,
      ...(input?.lockedBy ? { approvedBy: input.lockedBy } : {}),
      ...(input?.note ? { note: input.note } : {}),
    },
    updatedAt: lockedAt,
  };
}

function buildVerificationCommands(classification: UpstreamClassification): ReadonlyArray<string> {
  const commands: Array<string> = [
    "node scripts/check-zero-telemetry.ts",
    "node scripts/check-seams.ts --base develop",
    "vp run check:changed",
  ];
  if (classification.requiresReplayFixture) {
    commands.push("vp test run packages/provider-testing");
  }
  return commands;
}

/**
 * Evaluates whether a classified upstream change may produce a Stage 2 isolated-worktree proposal.
 * Class D is unconditionally prohibited, Class C requires a plugin card, incomplete diffs stay in
 * manual review, and Stage 1 blocks all dispatch.
 */
export function evaluateStage2Eligibility(
  state: StageGateState,
  change: UpstreamChangeInput,
  classification: UpstreamClassification,
  nowIso?: string,
): Stage2EligibilityResult {
  const category: UpstreamClass = classification.classification;
  if (category === "D") {
    return {
      eligible: false,
      code: "d-class-prohibited",
      reason:
        "Class D telemetry/credential/hosted changes are permanently prohibited from Stage 2.",
    };
  }
  if (change.diffComplete === false) {
    return {
      eligible: false,
      code: "incomplete-diff-requires-manual-review",
      reason:
        "Incomplete upstream diff cannot receive Stage 2 clearance; inspect manually and rescan.",
    };
  }
  if (category === "C") {
    return {
      eligible: false,
      code: "c-class-requires-plugin-card",
      reason:
        "Class C vertical features must be reviewed via a Class C Pluginization Evaluation Card and authored as isolated plugins.",
    };
  }

  const status = evaluateStageGateStatus(state, nowIso);
  if (!status.unlocked) {
    return {
      eligible: false,
      code: "stage1-readonly-gate-locked",
      reason: status.reason,
    };
  }

  const createdAt = nowIso ?? new Date().toISOString();
  const strategy: Extract<AbsorptionStrategy, "cherry-pick" | "idea-sync"> =
    classification.recommendedStrategy === "cherry-pick" ? "cherry-pick" : "idea-sync";
  const shortSha = change.prSha.slice(0, 8);
  const branchTag = change.prNumber !== undefined ? `pr-${change.prNumber}-${shortSha}` : shortSha;
  const proposalId = `stage2-${NodeCrypto.createHash("sha256").update(`${change.prSha}:${createdAt}`).digest("hex").slice(0, 10)}`;

  return {
    eligible: true,
    proposal: {
      proposalId,
      mode: "isolated-worktree-proposal",
      prSha: change.prSha,
      ...(change.prNumber !== undefined ? { prNumber: change.prNumber } : {}),
      title: change.title,
      classification: category,
      strategy,
      suggestedBranch: `feat/upstream-${category.toLowerCase()}-${branchTag}`,
      requiresHumanApproval: true,
      mutatesMainRepoDirectly: false,
      touchedSeams: classification.touchedSeams,
      divergedFiles: classification.divergedFiles ?? [],
      verificationCommands: buildVerificationCommands(classification),
      createdAt,
    },
  };
}

export function readStageGateState(gateFilePath: string, nowIso?: string): StageGateState {
  const defaults = createDefaultStageGateState({ nowIso });
  if (!NodeFS.existsSync(gateFilePath)) {
    return defaults;
  }
  let parsed: Partial<StageGateState>;
  try {
    const raw = JSON.parse(NodeFS.readFileSync(gateFilePath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return defaults;
    }
    parsed = raw as Partial<StageGateState>;
  } catch {
    return defaults;
  }

  const minimumSamplesPerRound = Math.max(
    1,
    typeof parsed.minimumSamplesPerRound === "number" &&
      Number.isFinite(parsed.minimumSamplesPerRound)
      ? Math.trunc(parsed.minimumSamplesPerRound)
      : defaults.minimumSamplesPerRound,
  );
  const requiredConsecutivePerfectRounds = Math.max(
    DEFAULT_REQUIRED_CALIBRATION_ROUNDS,
    typeof parsed.requiredConsecutivePerfectRounds === "number" &&
      Number.isFinite(parsed.requiredConsecutivePerfectRounds)
      ? Math.trunc(parsed.requiredConsecutivePerfectRounds)
      : defaults.requiredConsecutivePerfectRounds,
  );
  const requiredAccuracyPct = DEFAULT_REQUIRED_ACCURACY_PCT;

  const rawRounds = Array.isArray(parsed.calibrationRounds) ? parsed.calibrationRounds : [];
  const validatedRounds: Array<CalibrationRoundRecord> = [];
  const seenRoundIds = new Set<string>();
  let corrupted = false;
  for (const round of rawRounds) {
    if (
      !round ||
      typeof round !== "object" ||
      typeof round.roundId !== "string" ||
      round.roundId.trim().length === 0 ||
      typeof round.verifiedBy !== "string" ||
      round.verifiedBy.trim().length === 0 ||
      parseIsoInstantMs(round.verifiedAt) === undefined ||
      !Number.isInteger(round.sampleCount) ||
      !Number.isInteger(round.correctCount) ||
      round.sampleCount < minimumSamplesPerRound ||
      round.correctCount < 0 ||
      round.correctCount > round.sampleCount ||
      seenRoundIds.has(round.roundId.trim())
    ) {
      corrupted = true;
      break;
    }
    const roundId = round.roundId.trim();
    seenRoundIds.add(roundId);
    const passed = isCalibrationRoundPassing(
      round.sampleCount,
      round.correctCount,
      minimumSamplesPerRound,
      requiredAccuracyPct,
    );
    validatedRounds.push({
      roundId,
      verifiedAt: round.verifiedAt,
      verifiedBy: round.verifiedBy.trim(),
      sampleCount: round.sampleCount,
      correctCount: round.correctCount,
      accuracyPct: computeExactAccuracyPct(round.sampleCount, round.correctCount),
      passed,
      ...(typeof round.notes === "string" ? { notes: round.notes } : {}),
    });
  }

  if (corrupted) {
    return defaults;
  }

  const derived = validateAndDeriveStreak(
    validatedRounds,
    minimumSamplesPerRound,
    requiredAccuracyPct,
  );
  const rawApproval = parsed.explicitUnlockApproval;
  const approvalValid =
    rawApproval !== undefined &&
    rawApproval !== null &&
    typeof rawApproval === "object" &&
    rawApproval.approved === true &&
    typeof rawApproval.approvedBy === "string" &&
    rawApproval.approvedBy.trim().length > 0 &&
    (rawApproval.expiresAt === undefined || parseIsoInstantMs(rawApproval.expiresAt) !== undefined);
  const explicitUnlockApproval: Stage2UnlockApproval =
    approvalValid && rawApproval
      ? {
          approved: true,
          approvedBy: rawApproval.approvedBy!.trim(),
          ...(typeof rawApproval.approvedAt === "string"
            ? { approvedAt: rawApproval.approvedAt }
            : {}),
          ...(typeof rawApproval.expiresAt === "string"
            ? { expiresAt: rawApproval.expiresAt }
            : {}),
          ...(typeof rawApproval.note === "string" ? { note: rawApproval.note } : {}),
        }
      : { approved: false };

  const candidate: StageGateState = {
    schemaVersion: 1,
    activeStage:
      parsed.activeStage === "stage-2-gated" &&
      derived.valid &&
      derived.streak >= requiredConsecutivePerfectRounds &&
      explicitUnlockApproval.approved
        ? "stage-2-gated"
        : "stage-1-readonly",
    requiredConsecutivePerfectRounds,
    requiredAccuracyPct,
    minimumSamplesPerRound,
    consecutivePerfectRounds: derived.valid ? derived.streak : 0,
    calibrationRounds: validatedRounds,
    explicitUnlockApproval,
    stage2AllowedCategories: ["A", "B"],
    updatedAt:
      typeof parsed.updatedAt === "string" && parseIsoInstantMs(parsed.updatedAt) !== undefined
        ? parsed.updatedAt
        : defaults.updatedAt,
  };
  const status = evaluateStageGateStatus(candidate, nowIso);
  return {
    ...candidate,
    activeStage: status.activeStage,
    consecutivePerfectRounds: status.consecutivePerfectRounds,
  };
}

/** Atomically writes Stage 1 to Stage 2 gate state via temp-file rename. */
export function writeStageGateState(gateFilePath: string, state: StageGateState): void {
  const dir = NodePath.dirname(gateFilePath);
  NodeFS.mkdirSync(dir, { recursive: true });
  const tempPath = `${gateFilePath}.tmp-${NodeCrypto.randomBytes(4).toString("hex")}`;
  NodeFS.writeFileSync(tempPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  NodeFS.renameSync(tempPath, gateFilePath);
}
