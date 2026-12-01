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
      1,
      options?.requiredConsecutivePerfectRounds ?? DEFAULT_REQUIRED_CALIBRATION_ROUNDS,
    ),
    requiredAccuracyPct: Math.min(
      100,
      Math.max(1, options?.requiredAccuracyPct ?? DEFAULT_REQUIRED_ACCURACY_PCT),
    ),
    minimumSamplesPerRound: Math.max(1, options?.minimumSamplesPerRound ?? 1),
    consecutivePerfectRounds: 0,
    calibrationRounds: [],
    explicitUnlockApproval: { approved: false },
    stage2AllowedCategories: ["A", "B"],
    updatedAt: nowIso,
  };
}

function computeTrailingPassStreak(rounds: ReadonlyArray<CalibrationRoundRecord>): number {
  let streak = 0;
  for (let i = rounds.length - 1; i >= 0; i -= 1) {
    if (rounds[i]?.passed) {
      streak += 1;
    } else {
      break;
    }
  }
  return streak;
}

export function evaluateStageGateStatus(
  state: StageGateState,
  nowIso?: string,
): StageGateStatusSnapshot {
  const now = nowIso ?? new Date().toISOString();
  const calibrationSatisfied =
    state.consecutivePerfectRounds >= state.requiredConsecutivePerfectRounds;
  const approvalNotExpired =
    !state.explicitUnlockApproval.expiresAt || state.explicitUnlockApproval.expiresAt > now;
  const explicitApprovalActive = state.explicitUnlockApproval.approved && approvalNotExpired;
  const unlocked =
    state.activeStage === "stage-2-gated" && calibrationSatisfied && explicitApprovalActive;

  let reason: string;
  if (unlocked) {
    reason = `Stage 2 gated proposals unlocked (${state.consecutivePerfectRounds}/${state.requiredConsecutivePerfectRounds} consecutive ${state.requiredAccuracyPct}% calibration rounds + explicit approval by ${state.explicitUnlockApproval.approvedBy ?? "maintainer"}).`;
  } else if (!calibrationSatisfied) {
    reason = `Locked in Stage 1 read-only mode: ${state.consecutivePerfectRounds}/${state.requiredConsecutivePerfectRounds} consecutive ${state.requiredAccuracyPct}% human-verified calibration rounds completed.`;
  } else if (!state.explicitUnlockApproval.approved) {
    reason = `Calibration threshold met (${state.consecutivePerfectRounds}/${state.requiredConsecutivePerfectRounds}), awaiting explicit human unlock approval to enter Stage 2.`;
  } else if (!approvalNotExpired) {
    reason = "Explicit Stage 2 unlock approval has expired; reverted to Stage 1 read-only mode.";
  } else {
    reason = "Locked in Stage 1 read-only mode.";
  }

  return {
    activeStage: unlocked ? "stage-2-gated" : "stage-1-readonly",
    unlocked,
    calibrationSatisfied,
    consecutivePerfectRounds: state.consecutivePerfectRounds,
    requiredConsecutivePerfectRounds: state.requiredConsecutivePerfectRounds,
    requiredAccuracyPct: state.requiredAccuracyPct,
    explicitApprovalActive,
    reason,
  };
}

export function isStage2Unlocked(state: StageGateState, nowIso?: string): boolean {
  return evaluateStageGateStatus(state, nowIso).unlocked;
}

/**
 * Records one human-verified Stage 1 triage accuracy round.
 * Any round below the accuracy threshold resets the streak and automatically relocks Stage 2.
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

  const verifiedAt = input.verifiedAt ?? new Date().toISOString();
  const accuracyPct = Math.round((input.correctCount / input.sampleCount) * 10000) / 100;
  const passed = accuracyPct >= state.requiredAccuracyPct;
  const roundId =
    input.roundId ?? `cal-${state.calibrationRounds.length + 1}-${verifiedAt.slice(0, 10)}`;

  const nextRounds: ReadonlyArray<CalibrationRoundRecord> = [
    ...state.calibrationRounds,
    {
      roundId,
      verifiedAt,
      verifiedBy: input.verifiedBy.trim() || "maintainer",
      sampleCount: input.sampleCount,
      correctCount: input.correctCount,
      accuracyPct,
      passed,
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
    },
  ];
  const nextStreak = computeTrailingPassStreak(nextRounds);

  return {
    ok: true,
    state: {
      ...state,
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
  if (state.consecutivePerfectRounds < state.requiredConsecutivePerfectRounds) {
    return {
      ok: false,
      code: "calibration-incomplete",
      message: `Cannot unlock Stage 2: only ${state.consecutivePerfectRounds}/${state.requiredConsecutivePerfectRounds} consecutive ${state.requiredAccuracyPct}% calibration rounds completed.`,
    };
  }

  const approvedAt = input.approvedAt ?? new Date().toISOString();
  return {
    ok: true,
    state: {
      ...state,
      activeStage: "stage-2-gated",
      explicitUnlockApproval: {
        approved: true,
        approvedBy: input.approvedBy.trim() || "maintainer",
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

function buildVerificationCommands(
  classification: UpstreamClassification,
  category: "A" | "B",
): ReadonlyArray<string> {
  const commands: Array<string> = [
    "node scripts/check-zero-telemetry.ts",
    "node scripts/check-seams.ts --base develop",
    "vp run check:changed",
  ];
  if (category === "B" && classification.requiresReplayFixture) {
    commands.push("vp test run packages/provider-testing");
  }
  return commands;
}

/**
 * Evaluates whether a classified upstream change may produce a Stage 2 isolated-worktree proposal.
 * Class D is unconditionally prohibited, Class C requires a plugin card, and Stage 1 blocks all dispatch.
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
      verificationCommands: buildVerificationCommands(classification, category),
      createdAt,
    },
  };
}

export function readStageGateState(gateFilePath: string, nowIso?: string): StageGateState {
  if (!NodeFS.existsSync(gateFilePath)) {
    return createDefaultStageGateState({ nowIso });
  }
  const parsed = JSON.parse(NodeFS.readFileSync(gateFilePath, "utf8")) as StageGateState;
  const streak = computeTrailingPassStreak(parsed.calibrationRounds ?? []);
  return {
    ...createDefaultStageGateState({ nowIso }),
    ...parsed,
    consecutivePerfectRounds: streak,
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
