// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type ThreadCoordinatorMode,
} from "@cobyte/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import {
  evaluateCoordinatorModeSwitch,
  evaluateCoordinatorReviewAction,
  verifyStageHandoffFiles,
} from "./coordinatorRouting.ts";

const INSTANCE_ID = ProviderInstanceId.make("codex-primary");
const NOW = DateTime.makeUnsafe("2026-10-01T12:00:00.000Z");

describe("coordinatorRouting regression fixes (B3, H5, H6, M1)", () => {
  it("B3: refuses to let a passing review from task A override a failing review for task B", () => {
    const mode: ThreadCoordinatorMode = {
      enabled: true,
      templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      strategy: "auto",
      reviewSettings: { planReview: "auto", deliveryReview: "auto" },
      latestReview: {
        reviewId: "review:task-A:delivery:1",
        taskId: "task-A",
        kind: "delivery",
        mode: "single_turn",
        artifactVersion: "v1",
        status: "passed",
        providerInstanceId: INSTANCE_ID,
        model: "gpt-6.2-astra",
        createdAt: "2026-10-01T11:00:00.000Z" as never,
        completedAt: "2026-10-01T11:05:00.000Z" as never,
      },
    };

    const result = evaluateCoordinatorReviewAction({
      mode,
      taskId: "task-B",
      kind: "delivery",
      artifactVersion: "v1",
      status: "changes_requested",
      verdictSummary: "Found regression in task B.",
      blockingFindings: ["Broken invariant"],
      reviewerModelSelection: { instanceId: INSTANCE_ID, model: "gpt-6.2-astra" },
      interactionMode: "default",
      now: NOW,
    });
    expect(result.reused).toBe(false);
    expect(result.record?.taskId).toBe("task-B");
    expect(result.record?.status).toBe("changes_requested");

    // Same task + same artifact + same mode + incoming passed -> reuses cleanly.
    const reuseResult = evaluateCoordinatorReviewAction({
      mode,
      taskId: "task-A",
      kind: "delivery",
      artifactVersion: "v1",
      status: "passed",
      verdictSummary: "Unchanged.",
      reviewerModelSelection: { instanceId: INSTANCE_ID, model: "gpt-6.2-astra" },
      interactionMode: "default",
      now: NOW,
    });
    expect(reuseResult.reused).toBe(true);
    expect(reuseResult.record?.taskId).toBe("task-A");
  });

  it("H5: verifyStageHandoffFiles accepts regular files inside canonical root and rejects directories or escaping paths", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-handoff-check-"));
    const outside = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cobyte-handoff-outside-"));
    try {
      const validFile = NodePath.join(root, "src", "file.ts");
      const subDir = NodePath.join(root, "src");
      const outsideFile = NodePath.join(outside, "secret.txt");
      NodeFS.mkdirSync(subDir, { recursive: true });
      NodeFS.writeFileSync(validFile, "export const ok = true;\n", "utf8");
      NodeFS.writeFileSync(outsideFile, "outside", "utf8");

      const okCheck = verifyStageHandoffFiles({
        workspaceCwd: root,
        referencedFiles: ["src/file.ts"],
      });
      expect(okCheck.ok).toBe(true);
      expect(okCheck.verifiedFiles).toEqual(["src/file.ts"]);

      const badCheck = verifyStageHandoffFiles({
        workspaceCwd: root,
        referencedFiles: ["src", outsideFile, "../missing.ts"],
      });
      expect(badCheck.ok).toBe(false);
      expect(badCheck.missingFiles).toEqual(["src", outsideFile, "../missing.ts"]);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
      NodeFS.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("H6 & M1: defers mid-run steer when dynamic_tool is running and resets obsolete activeRoute when switching strategies", () => {
    const thread = {
      id: ThreadId.make("thread:route-1"),
      modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5" },
      coordinatorMode: {
        enabled: true,
        templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
        strategy: "model_relay",
        activeRoute: "model_relay",
        stageModelSelection: { instanceId: INSTANCE_ID, model: "gpt-5-mini" },
        tierModelOverrides: { L2: { instanceId: INSTANCE_ID, model: "gpt-5-mini" } },
        policyVersion: 2,
      },
    } as unknown as OrchestrationV2AppThread;

    const evaluated = evaluateCoordinatorModeSwitch({
      thread,
      nextMode: {
        enabled: true,
        templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
        strategy: "background_split",
        tierModelOverrides: undefined,
      },
      activeRun: {
        id: RunId.make("run:active-1"),
        status: "running",
      } as never,
      activeTurnItems: [
        {
          id: "item-1",
          type: "dynamic_tool",
          status: "running",
        } as never,
      ],
      supportsActiveSteering: true,
      activeSteeringInterruptsTools: false,
      now: NOW,
    });

    expect(evaluated.switchReceipt?.deliveryKind).toBe("tool_in_progress_defer");
    expect(evaluated.switchReceipt?.status).toBe("pending");
    expect(evaluated.steeringInstruction).toBeNull();
    expect(evaluated.coordinatorMode?.activeRoute).toBe("background_split");
    expect(evaluated.coordinatorMode?.stageModelSelection).toBeNull();
    expect(evaluated.coordinatorMode?.tierModelOverrides).toBeUndefined();
  });

  it("rejects caller-supplied formal pass without explicit hostVerifiedRun and preserves concurrent receipts/policy edits on model_auto", () => {
    const baseMode: ThreadCoordinatorMode = {
      enabled: false,
      templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      strategy: "off",
      policyVersion: 3,
      reviewSettings: { planReview: "deep", deliveryReview: "single_turn" },
      reviewReceipts: [
        {
          reviewId: "review:existing",
          attemptId: "attempt:existing:1",
          taskId: "task-1",
          kind: "plan",
          mode: "single_turn",
          artifactVersion: "v1",
          status: "passed",
          verdict: "pass",
          provenanceSource: "host_single_pass_adapter",
          createdAt: "2026-10-01T11:00:00.000Z" as never,
          completedAt: "2026-10-01T11:01:00.000Z" as never,
        },
      ],
    };

    // Unverified formal pass must NOT infer host verification from reviewRunId or model alone.
    const spoofed = evaluateCoordinatorReviewAction({
      mode: baseMode,
      taskId: "task-1",
      kind: "delivery",
      artifactVersion: "v2",
      status: "passed",
      verdictSummary: "Caller claims passed.",
      reviewRunId: "run:unrelated-1",
      reviewerModelSelection: { instanceId: INSTANCE_ID, model: "gpt-6.2-astra" },
      interactionMode: "default",
      now: NOW,
    });
    expect(spoofed.record?.provenanceSource).toBe("caller_unverified");
    expect(spoofed.record?.status).toBe("blocked");
    expect(spoofed.record?.verdict).toBeNull();

    // Concurrent model_auto receipt persistence preserves user-updated policy and existing sibling receipts.
    const thread = {
      id: ThreadId.make("thread:route-2"),
      modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5" },
      coordinatorMode: baseMode,
    } as unknown as OrchestrationV2AppThread;

    const merged = evaluateCoordinatorModeSwitch({
      thread,
      activeRun: undefined,
      activeTurnItems: [],
      supportsActiveSteering: false,
      activeSteeringInterruptsTools: false,
      nextMode: {
        enabled: false,
        templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
        strategy: "off",
        source: "model_auto",
        reviewSettings: { planReview: "off", deliveryReview: "off" },
        reviewReceipts: [
          {
            reviewId: "review:sibling",
            attemptId: "attempt:sibling:1",
            taskId: "task-1",
            kind: "delivery",
            mode: "single_turn",
            artifactVersion: "v2",
            status: "changes_requested",
            verdict: "changes_required",
            provenanceSource: "host_single_pass_adapter",
            createdAt: "2026-10-01T12:00:00.000Z" as never,
            completedAt: "2026-10-01T12:01:00.000Z" as never,
          },
        ],
      },
      now: NOW,
    });
    expect(merged.coordinatorMode?.reviewSettings?.planReview).toBe("deep");
    expect(merged.coordinatorMode?.reviewSettings?.deliveryReview).toBe("single_turn");
    expect(merged.coordinatorMode?.reviewReceipts?.map((r) => r.reviewId)).toEqual([
      "review:existing",
      "review:sibling",
    ]);
  });
});
