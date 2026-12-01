// @effect-diagnostics nodeBuiltinImport:off -- Tests persist Stage 1 to Stage 2 gate state in temp directories.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import {
  classifyUpstreamChange,
  createDefaultStageGateState,
  DEFAULT_DENIED_TELEMETRY_POLICY,
  evaluateStage2Eligibility,
  evaluateStageGateStatus,
  isStage2Unlocked,
  lockStage2,
  readStageGateState,
  recordCalibrationRound,
  unlockStage2,
  writeStageGateState,
} from "./radar.ts";

describe("Upstream Radar Stage 1 -> Stage 2 explicit gate", () => {
  it("defaults to Stage 1 read-only mode and refuses Stage 2 unlock before 3 consecutive 100% calibration rounds", () => {
    const initial = createDefaultStageGateState({ nowIso: "2026-12-01T00:00:00.000Z" });
    const status = evaluateStageGateStatus(initial, "2026-12-01T00:00:00.000Z");
    assert.equal(status.activeStage, "stage-1-readonly");
    assert.isFalse(status.unlocked);
    assert.equal(status.consecutivePerfectRounds, 0);

    const earlyUnlock = unlockStage2(initial, {
      approvedBy: "maintainer",
      approvedAt: "2026-12-01T01:00:00.000Z",
    });
    assert.isFalse(earlyUnlock.ok);
    if (!earlyUnlock.ok) {
      assert.equal(earlyUnlock.code, "calibration-incomplete");
    }

    const r1 = recordCalibrationRound(initial, {
      verifiedBy: "maintainer",
      sampleCount: 10,
      correctCount: 10,
      verifiedAt: "2026-12-01T01:00:00.000Z",
    });
    assert.isTrue(r1.ok);
    if (!r1.ok) return;

    const r2 = recordCalibrationRound(r1.state, {
      verifiedBy: "maintainer",
      sampleCount: 10,
      correctCount: 9,
      verifiedAt: "2026-12-01T02:00:00.000Z",
    });
    assert.isTrue(r2.ok);
    if (!r2.ok) return;
    assert.equal(r2.state.consecutivePerfectRounds, 0);
  });

  it("enforces two-key unlock (3 consecutive 100% rounds + explicit approval) and auto-relocks on accuracy drop or expiry", () => {
    let state = createDefaultStageGateState({ nowIso: "2026-12-01T00:00:00.000Z" });
    const timestamps = [
      "2026-12-01T01:00:00.000Z",
      "2026-12-01T02:00:00.000Z",
      "2026-12-01T03:00:00.000Z",
    ];
    for (const ts of timestamps) {
      const next = recordCalibrationRound(state, {
        verifiedBy: "maintainer",
        sampleCount: 5,
        correctCount: 5,
        verifiedAt: ts,
      });
      assert.isTrue(next.ok);
      if (next.ok) state = next.state;
    }

    assert.equal(state.consecutivePerfectRounds, 3);
    assert.isFalse(isStage2Unlocked(state, "2026-12-01T03:30:00.000Z"));

    const unlockedRes = unlockStage2(state, {
      approvedBy: "maintainer",
      approvedAt: "2026-12-01T04:00:00.000Z",
      expiresAt: "2026-12-08T04:00:00.000Z",
      note: "3 consecutive 100% triage calibration rounds verified.",
    });
    assert.isTrue(unlockedRes.ok);
    if (!unlockedRes.ok) return;

    assert.isTrue(isStage2Unlocked(unlockedRes.state, "2026-12-01T05:00:00.000Z"));
    assert.isFalse(isStage2Unlocked(unlockedRes.state, "2026-12-09T00:00:00.000Z"));

    const regression = recordCalibrationRound(unlockedRes.state, {
      verifiedBy: "maintainer",
      sampleCount: 10,
      correctCount: 8,
      verifiedAt: "2026-12-02T00:00:00.000Z",
    });
    assert.isTrue(regression.ok);
    if (!regression.ok) return;
    assert.isFalse(isStage2Unlocked(regression.state, "2026-12-02T00:05:00.000Z"));
    assert.equal(regression.state.activeStage, "stage-1-readonly");

    const manualRelock = lockStage2(unlockedRes.state, {
      lockedBy: "maintainer",
      lockedAt: "2026-12-02T01:00:00.000Z",
      note: "Pausing Stage 2 during release freeze.",
    });
    assert.isFalse(isStage2Unlocked(manualRelock, "2026-12-02T01:05:00.000Z"));
  });

  it("blocks D and C classes unconditionally and emits non-mutating Stage 2 proposals only for A/B when unlocked", () => {
    let state = createDefaultStageGateState({
      requiredConsecutivePerfectRounds: 1,
      nowIso: "2026-12-01T00:00:00.000Z",
    });
    // Enforced 3-round floor prevents lowering requiredConsecutivePerfectRounds below 3.
    assert.equal(state.requiredConsecutivePerfectRounds, 3);
    for (const [idx, ts] of [
      "2026-12-01T01:00:00.000Z",
      "2026-12-01T01:15:00.000Z",
      "2026-12-01T01:30:00.000Z",
    ].entries()) {
      const cal = recordCalibrationRound(state, {
        roundId: `r-${idx + 1}`,
        verifiedBy: "maintainer",
        sampleCount: 4,
        correctCount: 4,
        verifiedAt: ts,
      });
      assert.isTrue(cal.ok);
      if (!cal.ok) return;
      state = cal.state;
    }

    const classAChange = {
      prSha: "aaa111222333444",
      prNumber: 410,
      title: "fix(server): avoid duplicate ws close handling",
      touchedFiles: ["apps/server/src/ws.ts"],
      diffText: `+if (closing) return;`,
    };
    const classACls = classifyUpstreamChange(classAChange, DEFAULT_DENIED_TELEMETRY_POLICY);

    const lockedVerdict = evaluateStage2Eligibility(
      state,
      classAChange,
      classACls,
      "2026-12-01T02:00:00.000Z",
    );
    assert.isFalse(lockedVerdict.eligible);
    if (!lockedVerdict.eligible) {
      assert.equal(lockedVerdict.code, "stage1-readonly-gate-locked");
    }

    const unlocked = unlockStage2(state, {
      approvedBy: "maintainer",
      approvedAt: "2026-12-01T02:05:00.000Z",
    });
    assert.isTrue(unlocked.ok);
    if (!unlocked.ok) return;

    const classAProposal = evaluateStage2Eligibility(
      unlocked.state,
      classAChange,
      classACls,
      "2026-12-01T02:10:00.000Z",
    );
    assert.isTrue(classAProposal.eligible);
    if (classAProposal.eligible) {
      assert.equal(classAProposal.proposal.mode, "isolated-worktree-proposal");
      assert.isTrue(classAProposal.proposal.requiresHumanApproval);
      assert.isFalse(classAProposal.proposal.mutatesMainRepoDirectly);
      assert.isTrue(
        classAProposal.proposal.verificationCommands.includes(
          "node scripts/check-zero-telemetry.ts",
        ),
      );
    }

    const classBChange = {
      prSha: "bbb111222333444",
      prNumber: 411,
      title: "fix(provider): retry ACP handshake",
      touchedFiles: ["packages/provider-acp/src/handshake.ts"],
      diffText: `+const retries = 2;`,
    };
    const classBCls = classifyUpstreamChange(classBChange, DEFAULT_DENIED_TELEMETRY_POLICY);
    const classBProposal = evaluateStage2Eligibility(
      unlocked.state,
      classBChange,
      classBCls,
      "2026-12-01T02:10:00.000Z",
    );
    assert.isTrue(classBProposal.eligible);
    if (classBProposal.eligible) {
      assert.isTrue(
        classBProposal.proposal.verificationCommands.includes(
          "vp test run packages/provider-testing",
        ),
      );
    }

    const classCChange = {
      prSha: "ccc111222333444",
      prNumber: 412,
      title: "feat(web): add Kanban sprint board panel",
      touchedFiles: ["apps/web/src/components/kanban/BoardPanel.tsx"],
      diffText: `+export function BoardPanel() { return null; }`,
    };
    const classCCls = classifyUpstreamChange(classCChange, DEFAULT_DENIED_TELEMETRY_POLICY);
    const classCVerdict = evaluateStage2Eligibility(
      unlocked.state,
      classCChange,
      classCCls,
      "2026-12-01T02:10:00.000Z",
    );
    assert.isFalse(classCVerdict.eligible);
    if (!classCVerdict.eligible) {
      assert.equal(classCVerdict.code, "c-class-requires-plugin-card");
    }

    const classDChange = {
      prSha: "ddd111222333444",
      prNumber: 413,
      title: "chore: send funnel metrics to posthog",
      touchedFiles: ["apps/web/src/main.tsx"],
      diffText: `+import posthog from "posthog-js";`,
    };
    const classDCls = classifyUpstreamChange(classDChange, DEFAULT_DENIED_TELEMETRY_POLICY);
    const classDVerdict = evaluateStage2Eligibility(
      unlocked.state,
      classDChange,
      classDCls,
      "2026-12-01T02:10:00.000Z",
    );
    assert.isFalse(classDVerdict.eligible);
    if (!classDVerdict.eligible) {
      assert.equal(classDVerdict.code, "d-class-prohibited");
    }
  });

  it("persists and reloads StageGateState atomically on disk", () => {
    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-radar-gate-"));
    try {
      const gatePath = NodePath.join(tmp, "stage-gate.json");
      const fresh = readStageGateState(gatePath, "2026-12-01T00:00:00.000Z");
      assert.equal(fresh.activeStage, "stage-1-readonly");

      const updated = recordCalibrationRound(fresh, {
        verifiedBy: "maintainer",
        sampleCount: 3,
        correctCount: 3,
        verifiedAt: "2026-12-01T01:00:00.000Z",
      });
      assert.isTrue(updated.ok);
      if (!updated.ok) return;

      writeStageGateState(gatePath, updated.state);
      const reloaded = readStageGateState(gatePath, "2026-12-01T02:00:00.000Z");
      assert.equal(reloaded.consecutivePerfectRounds, 1);
      assert.equal(reloaded.calibrationRounds.length, 1);
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects imperfect 29999/30000 rounds, duplicate roundIds, blank identities, tampered disk state, and offset expiry bypasses", () => {
    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-radar-gate-hard-"));
    try {
      let state = createDefaultStageGateState({ nowIso: "2026-12-01T00:00:00.000Z" });
      const blankVerifier = recordCalibrationRound(state, {
        roundId: "r-blank",
        verifiedBy: "   ",
        sampleCount: 10,
        correctCount: 10,
        verifiedAt: "2026-12-01T01:00:00.000Z",
      });
      assert.isFalse(blankVerifier.ok);

      const nearPerfect = recordCalibrationRound(state, {
        roundId: "r-imperfect",
        verifiedBy: "alice",
        sampleCount: 30_000,
        correctCount: 29_999,
        verifiedAt: "2026-12-01T01:00:00.000Z",
      });
      assert.isTrue(nearPerfect.ok);
      if (nearPerfect.ok) {
        assert.equal(nearPerfect.state.consecutivePerfectRounds, 0);
        assert.isFalse(nearPerfect.state.calibrationRounds[0]?.passed);
        assert.isTrue((nearPerfect.state.calibrationRounds[0]?.accuracyPct ?? 100) < 100);
        state = nearPerfect.state;
      }

      const dup = recordCalibrationRound(state, {
        roundId: "r-imperfect",
        verifiedBy: "alice",
        sampleCount: 10,
        correctCount: 10,
        verifiedAt: "2026-12-01T02:00:00.000Z",
      });
      assert.isFalse(dup.ok);

      // Tampered persisted JSON claiming passed: true with 29999/30000 and requiredConsecutivePerfectRounds: 1 must fail closed.
      const gatePath = NodePath.join(tmp, "tampered-gate.json");
      NodeFS.writeFileSync(
        gatePath,
        JSON.stringify({
          schemaVersion: 1,
          activeStage: "stage-2-gated",
          requiredConsecutivePerfectRounds: 1,
          requiredAccuracyPct: 50,
          minimumSamplesPerRound: 1,
          consecutivePerfectRounds: 3,
          calibrationRounds: [
            {
              roundId: "r1",
              verifiedAt: "2026-12-01T01:00:00Z",
              verifiedBy: "alice",
              sampleCount: 30000,
              correctCount: 29999,
              accuracyPct: 100,
              passed: true,
            },
          ],
          explicitUnlockApproval: {
            approved: true,
            approvedBy: "alice",
            approvedAt: "2026-12-01T02:00:00Z",
          },
          stage2AllowedCategories: ["A", "B"],
          updatedAt: "2026-12-01T02:00:00Z",
        }),
        "utf8",
      );
      const reloaded = readStageGateState(gatePath, "2026-12-01T03:00:00.000Z");
      assert.isFalse(isStage2Unlocked(reloaded, "2026-12-01T03:00:00.000Z"));
      assert.equal(reloaded.consecutivePerfectRounds, 0);

      // Build valid 3 perfect rounds, unlock with +08:00 expiry, verify parsed instant comparison & Class A provider replay command.
      let valid = createDefaultStageGateState({ nowIso: "2026-12-01T00:00:00.000Z" });
      for (let i = 1; i <= 3; i += 1) {
        const res = recordCalibrationRound(valid, {
          roundId: `ok-${i}`,
          verifiedBy: "alice",
          sampleCount: 5,
          correctCount: 5,
          verifiedAt: `2026-12-01T0${i}:00:00.000Z`,
        });
        assert.isTrue(res.ok);
        if (res.ok) valid = res.state;
      }
      const blankApprover = unlockStage2(valid, {
        approvedBy: "  ",
        approvedAt: "2026-12-01T04:00:00.000Z",
      });
      assert.isFalse(blankApprover.ok);

      const unlocked = unlockStage2(valid, {
        approvedBy: "alice",
        approvedAt: "2026-12-01T04:00:00.000Z",
        expiresAt: "2026-12-01T13:00:00+08:00", // 05:00:00Z
      });
      assert.isTrue(unlocked.ok);
      if (!unlocked.ok) return;
      assert.isTrue(isStage2Unlocked(unlocked.state, "2026-12-01T04:30:00.000Z"));
      assert.isFalse(isStage2Unlocked(unlocked.state, "2026-12-01T05:01:00.000Z"));

      // Mixed manual-seam + provider change classifies as Class A with requiresReplayFixture: true -> must include provider-testing command.
      const mixedChange = {
        prSha: "mixed111222333",
        prNumber: 499,
        title: "fix(provider): guard outbound transport in ACP adapter",
        touchedFiles: [
          "apps/server/src/outboundHttp.ts",
          "packages/provider-acp/src/server/adapter.ts",
        ],
        diffText: "+const guarded = true;",
      };
      const mixedCls = classifyUpstreamChange(mixedChange, DEFAULT_DENIED_TELEMETRY_POLICY, [
        { id: "egress-guard-mount", files: ["apps/server/src/outboundHttp.ts"], review: "manual" },
      ]);
      assert.equal(mixedCls.classification, "A");
      assert.isTrue(mixedCls.requiresReplayFixture);
      const proposal = evaluateStage2Eligibility(
        unlocked.state,
        mixedChange,
        mixedCls,
        "2026-12-01T04:30:00.000Z",
      );
      assert.isTrue(proposal.eligible);
      if (proposal.eligible) {
        assert.isTrue(
          proposal.proposal.verificationCommands.includes("vp test run packages/provider-testing"),
        );
      }

      // Incomplete diff must never be eligible for Stage 2.
      const incompleteProposal = evaluateStage2Eligibility(
        unlocked.state,
        { ...mixedChange, diffComplete: false, incompleteReasons: ["missing-patch:foo.ts"] },
        mixedCls,
        "2026-12-01T04:30:00.000Z",
      );
      assert.isFalse(incompleteProposal.eligible);
      if (!incompleteProposal.eligible) {
        assert.equal(incompleteProposal.code, "incomplete-diff-requires-manual-review");
      }
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
