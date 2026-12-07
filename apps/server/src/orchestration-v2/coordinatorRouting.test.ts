// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  CoordinatorRoleTemplateId,
  DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
  DEFAULT_SERVER_SETTINGS,
  isLegacyThreadCoordinatorMode,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type CurrencyCode,
  type OrchestrationV2AppThread,
  type ThreadCoordinatorMode,
} from "@cobyte/contracts";
import { resetCoordinatorSessionOverrides } from "@cobyte/shared/coordinator";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import {
  appendCoordinatorRouteDecision,
  buildInitialAttemptTargetFields,
  evaluateCoordinatorModeSwitch,
  evaluateCoordinatorReviewAction,
  markCoordinatorSwitchAdopted,
  verifyStageHandoffFiles,
} from "./coordinatorRouting.ts";

const INSTANCE_ID = ProviderInstanceId.make("codex-primary");
const NOW = DateTime.makeUnsafe("2026-10-01T12:00:00.000Z");

describe("auto route switch metrics", () => {
  const mode = {
    enabled: true,
    templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
    strategy: "auto",
    activeRoute: "direct",
  } satisfies ThreadCoordinatorMode;
  const decision = { taskId: "task:route", rationale: "Escalating work", now: NOW };

  it("counts direct-to-split and direct-to-relay switches with their source", () => {
    const split = appendCoordinatorRouteDecision({ ...decision, mode, route: "background_split" });
    expect(split.routeSwitchMetrics).toEqual({
      directToSplit: 1,
      directToRelay: 0,
      lastSwitch: { from: "direct", to: "background_split", source: "model_auto", at: NOW },
    });
    const direct = appendCoordinatorRouteDecision({ ...decision, mode: split, route: "direct" });
    expect(direct.routeSwitchMetrics).toEqual(split.routeSwitchMetrics);
    const relay = appendCoordinatorRouteDecision({
      ...decision,
      mode: direct,
      route: "model_relay",
      source: "user_menu",
    });
    expect(relay.routeSwitchMetrics).toEqual({
      directToSplit: 1,
      directToRelay: 1,
      lastSwitch: { from: "direct", to: "model_relay", source: "user_menu", at: NOW },
    });
  });

  it("does not count a direct-to-split decision under a non-auto strategy", () => {
    const split = appendCoordinatorRouteDecision({
      ...decision,
      mode: { ...mode, strategy: "background_split" },
      route: "background_split",
    });
    expect(split.activeRoute).toBe("background_split");
    expect(split.routeSwitchMetrics).toBeUndefined();
  });
});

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
      enabled: true,
      templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      strategy: "auto",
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

    // Policy-triggered review is skipped when strategy is off (normal chat), while explicit one-time still runs.
    const offSkipped = evaluateCoordinatorReviewAction({
      mode: { ...baseMode, enabled: false, strategy: "off" },
      taskId: "task-1",
      kind: "delivery",
      artifactVersion: "v2",
      status: "passed",
      verdictSummary: "Should skip.",
      interactionMode: "default",
      now: NOW,
    });
    expect(offSkipped.skipped).toBe(true);
    expect(offSkipped.record).toBeNull();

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

  it("1.1 & 2.2: preserves legacy semantics on tier edits and covers safe steer, queue-only, duplicate click, late selection, and adoption", () => {
    const activeRun = {
      id: RunId.make("run:active-switch"),
      status: "running",
      coordinatorTaskId: "task:active-switch",
      coordinatorStageId: "stage-1",
    } as never;

    // Legacy thread edited only for tier override keeps strategy undefined (still legacy).
    const legacyThread = {
      id: ThreadId.make("thread:legacy-edit"),
      modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5" },
      coordinatorMode: {
        enabled: true,
        templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      },
    } as unknown as OrchestrationV2AppThread;
    const legacyEdit = evaluateCoordinatorModeSwitch({
      thread: legacyThread,
      nextMode: {
        enabled: true,
        templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
        tierModelOverrides: { L2: { instanceId: INSTANCE_ID, model: "gpt-5-mini" } },
      },
      activeRun: undefined,
      activeTurnItems: [],
      supportsActiveSteering: true,
      activeSteeringInterruptsTools: false,
      now: NOW,
    });
    expect(isLegacyThreadCoordinatorMode(legacyEdit.coordinatorMode)).toBe(true);

    // Already-off thread receiving Normal chat mid-run sends zero spurious steer.
    const normalThread = {
      id: ThreadId.make("thread:normal-off"),
      modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5" },
      coordinatorMode: null,
    } as unknown as OrchestrationV2AppThread;
    const noopOff = evaluateCoordinatorModeSwitch({
      thread: normalThread,
      nextMode: {
        enabled: false,
        strategy: "off",
        templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      },
      activeRun,
      activeTurnItems: [],
      supportsActiveSteering: true,
      activeSteeringInterruptsTools: false,
      now: NOW,
    });
    expect(noopOff.steeringInstruction).toBeNull();
    expect(noopOff.switchReceipt).toBeNull();

    // Safe mid-run steer in zh-CN delivers localized short instruction, and unknown locale falls back to English.
    const safeSteerZh = evaluateCoordinatorModeSwitch({
      thread: normalThread,
      nextMode: {
        enabled: true,
        strategy: "model_relay",
        templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      },
      activeRun,
      activeTurnItems: [],
      supportsActiveSteering: true,
      activeSteeringInterruptsTools: false,
      commandId: "cmd-1",
      clientLocale: "zh-CN",
      now: NOW,
    });
    expect(safeSteerZh.switchReceipt?.deliveryKind).toBe("safe_steer");
    expect(safeSteerZh.switchReceipt?.status).toBe("delivered");
    // Legacy `model_relay` normalizes to `auto`.
    expect(safeSteerZh.coordinatorMode?.strategy).toBe("auto");
    expect(safeSteerZh.steeringInstruction).toContain("自动");

    // Duplicate click for the same strategy does not double-steer or bump policyVersion.
    const threadAfterRelay = {
      ...normalThread,
      coordinatorMode: safeSteerZh.coordinatorMode,
    } as unknown as OrchestrationV2AppThread;
    const dupClick = evaluateCoordinatorModeSwitch({
      thread: threadAfterRelay,
      nextMode: {
        enabled: true,
        strategy: "model_relay",
        templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      },
      activeRun,
      activeTurnItems: [],
      supportsActiveSteering: true,
      activeSteeringInterruptsTools: false,
      commandId: "cmd-2",
      clientLocale: "zh-CN",
      now: NOW,
    });
    expect(dupClick.steeringInstruction).toBeNull();
    expect(dupClick.coordinatorMode?.policyVersion).toBe(
      safeSteerZh.coordinatorMode?.policyVersion,
    );

    // Queue-only adapter + late-arriving new selection before adoption keeps ONLY the latest pending selection.
    const lateSwitch = evaluateCoordinatorModeSwitch({
      thread: threadAfterRelay,
      nextMode: {
        enabled: true,
        strategy: "background_split",
        templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      },
      activeRun,
      activeTurnItems: [],
      supportsActiveSteering: false,
      activeSteeringInterruptsTools: false,
      commandId: "cmd-3",
      clientLocale: "xx-UNKNOWN",
      now: NOW,
    });
    expect(lateSwitch.switchReceipt?.deliveryKind).toBe("queued_next_stage");
    expect(lateSwitch.switchReceipt?.status).toBe("pending");
    expect(lateSwitch.switchReceipt?.requestedStrategy).toBe("background_split");
    expect(lateSwitch.coordinatorMode?.policyVersion).toBe(
      (safeSteerZh.coordinatorMode?.policyVersion ?? 0) + 1,
    );

    // Adoption transitions pending -> adopted when execution starts or route decision lands.
    const adopted = markCoordinatorSwitchAdopted(
      lateSwitch.coordinatorMode,
      NOW,
      "task:active-switch",
    );
    expect(adopted?.switchReceipt?.status).toBe("adopted");
    expect(adopted?.activeTaskId).toBe("task:active-switch");
  });

  it("2.3 & 3.2: preserves reviewHistory across phases, records missingEvidence, stops at plan delivery, propagates constraints, and freezes invocation snapshots", () => {
    const mode0: ThreadCoordinatorMode = {
      enabled: true,
      templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      strategy: "auto",
      reviewSettings: { planReview: "single_turn", deliveryReview: "single_turn" },
    };

    // Route decision propagates user budget and deadline constraints.
    const routed = appendCoordinatorRouteDecision({
      mode: mode0,
      taskId: "task:review-flow",
      route: "model_relay",
      rationale: "Clear stage boundary with tight budget.",
      budgetConstraint: "CNY 5.00 max extra cash",
      deadlineConstraint: "15m",
      planAuthorizedOnly: true,
      now: NOW,
    });
    expect(routed.routeHistory?.[0]?.budgetConstraint).toBe("CNY 5.00 max extra cash");
    expect(routed.routeHistory?.[0]?.deadlineConstraint).toBe("15m");
    expect(routed.routeHistory?.[0]?.planAuthorizedOnly).toBe(true);

    // Plan review passes in plan-only interactionMode -> stopAfterPlanDelivery === true.
    const planPass = evaluateCoordinatorReviewAction({
      mode: routed,
      taskId: "task:review-flow",
      kind: "plan",
      artifactVersion: "plan-v1",
      status: "passed",
      verdictSummary: "Plan verified.",
      reviewerModelSelection: { instanceId: INSTANCE_ID, model: "gpt-6.2-astra" },
      hostVerifiedRun: true,
      interactionMode: "plan",
      now: NOW,
    });
    expect(planPass.stopAfterPlanDelivery).toBe(true);
    expect(planPass.reused).toBe(false);

    // Delivery review requests changes with missingEvidence (preserves plan-v1 in reviewHistory).
    const deliveryFail = evaluateCoordinatorReviewAction({
      mode: planPass.updatedMode,
      taskId: "task:review-flow",
      kind: "delivery",
      artifactVersion: "diff-v1",
      status: "changes_requested",
      verdictSummary: "Missing edge-case test output.",
      missingEvidence: ["export-edge test output"],
      reviewerModelSelection: { instanceId: INSTANCE_ID, model: "gpt-6.2-astra" },
      interactionMode: "default",
      now: DateTime.makeUnsafe("2026-10-01T12:05:00.000Z"),
    });
    expect(deliveryFail.record?.missingEvidence).toEqual(["export-edge test output"]);
    expect(deliveryFail.updatedMode.reviewHistory).toHaveLength(2);

    // Re-checking unchanged plan-v1 STILL reuses the earlier passed plan review (single-turn called once).
    const planReuse = evaluateCoordinatorReviewAction({
      mode: deliveryFail.updatedMode,
      taskId: "task:review-flow",
      kind: "plan",
      artifactVersion: "plan-v1",
      status: "passed",
      verdictSummary: "Re-checking unchanged plan.",
      reviewerModelSelection: { instanceId: INSTANCE_ID, model: "gpt-6.2-astra" },
      interactionMode: "plan",
      now: DateTime.makeUnsafe("2026-10-01T12:06:00.000Z"),
    });
    expect(planReuse.reused).toBe(true);
    expect(planReuse.record?.reusedFromReviewId).toBe(planPass.record?.reviewId);

    // Invocation-time attempt snapshot freezes model tier and channel rate.
    const attemptFields = buildInitialAttemptTargetFields({
      modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5-mini" },
      metadata: {
        expectedTarget: { instanceId: INSTANCE_ID, model: "gpt-5-mini" },
        expectedTargetSource: "template_configured",
      },
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        coordinatorModelProfiles: {
          [`${INSTANCE_ID}:gpt-5-mini`]: {
            providerInstanceId: INSTANCE_ID,
            model: "gpt-5-mini",
            tierClass: "economy",
            allowedRoles: ["execute"],
            reviewOnly: false,
            billingMode: "pay_as_you_go",
            billingAccountId: "acct-econ",
            rate: {
              currency: "CNY" as CurrencyCode,
              inputCostPerMillionTokens: 1.5,
              outputCostPerMillionTokens: 6.0,
              cacheReadCostPerMillionTokens: 0.15,
              rateVersion: "econ-v3",
            },
          },
        },
      },
      timestampMs: DateTime.toEpochMillis(NOW),
    });
    expect(attemptFields.tierClassAtInvocation).toBe("economy");
    expect(attemptFields.billingModeAtInvocation).toBe("pay_as_you_go");
    expect(attemptFields.billingAccountIdAtInvocation).toBe("acct-econ");
    expect(attemptFields.connectionRateSnapshot?.rateVersion).toBe("econ-v3");
  });

  it("preserves childRuntimeMode across strategy switches, review updates, and model_auto relays", () => {
    const thread = {
      id: ThreadId.make("thread:child-mode-preserve"),
      modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5" },
      coordinatorMode: {
        enabled: true,
        templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
        strategy: "model_relay",
        childRuntimeMode: "auto-accept-edits",
        policyVersion: 2,
      },
    } as unknown as OrchestrationV2AppThread;

    // Strategy switch omitting childRuntimeMode preserves prior setting.
    const switched = evaluateCoordinatorModeSwitch({
      thread,
      nextMode: {
        enabled: true,
        templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
        strategy: "background_split",
      },
      activeRun: undefined,
      activeTurnItems: [],
      supportsActiveSteering: true,
      activeSteeringInterruptsTools: false,
      now: NOW,
    });
    expect(switched.coordinatorMode?.childRuntimeMode).toBe("auto-accept-edits");

    // model_auto metadata/relay updates must never overwrite or clear user-owned childRuntimeMode.
    const modelAuto = evaluateCoordinatorModeSwitch({
      thread: { ...thread, coordinatorMode: switched.coordinatorMode },
      nextMode: {
        enabled: true,
        templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
        strategy: "background_split",
        source: "model_auto",
        childRuntimeMode: "full-access",
        activeRoute: "background_split",
      },
      activeRun: undefined,
      activeTurnItems: [],
      supportsActiveSteering: true,
      activeSteeringInterruptsTools: false,
      now: NOW,
    });
    expect(modelAuto.coordinatorMode?.childRuntimeMode).toBe("auto-accept-edits");

    // Explicit user update changes childRuntimeMode without emitting a mid-run steer.
    const explicitUpdate = evaluateCoordinatorModeSwitch({
      thread: { ...thread, coordinatorMode: modelAuto.coordinatorMode },
      nextMode: {
        enabled: true,
        templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
        strategy: "background_split",
        childRuntimeMode: "approval-required",
      },
      activeRun: undefined,
      activeTurnItems: [],
      supportsActiveSteering: true,
      activeSteeringInterruptsTools: false,
      now: NOW,
    });
    expect(explicitUpdate.coordinatorMode?.childRuntimeMode).toBe("approval-required");
    expect(explicitUpdate.steeringInstruction).toBeNull();
  });

  it("clears all 5 session override types back to template inheritance across JSON RPC round-trip on Reset", () => {
    const customTemplateId = CoordinatorRoleTemplateId.make("team-custom");
    const populatedMode: ThreadCoordinatorMode = {
      enabled: true,
      templateId: customTemplateId,
      strategy: "auto",
      policyVersion: 3,
      tierModelOverrides: {
        L0: { instanceId: INSTANCE_ID, model: "override-l0" },
        L1: { instanceId: INSTANCE_ID, model: "override-l1" },
      },
      conditionalRoutes: [
        {
          id: "route-ui",
          enabled: true,
          condition: "UI layout changes",
          target: { instanceId: INSTANCE_ID, model: "specialist-ui" },
        },
      ],
      fallbackModelSelection: { instanceId: INSTANCE_ID, model: "fallback-model" },
      instructionsOverride: "Session-specific instructions.",
      childRuntimeMode: "approval-required",
      reviewSettings: {
        planReview: "deep",
        deliveryReview: "single_turn",
        reviewModelSelection: { instanceId: INSTANCE_ID, model: "reviewer-custom" },
      },
    };

    const thread = {
      id: ThreadId.make("thread:reset-json-rpc"),
      modelSelection: { instanceId: INSTANCE_ID, model: "gpt-5" },
      coordinatorMode: populatedMode,
    } as unknown as OrchestrationV2AppThread;

    // Simulate WebSocket JSON RPC serialization dropping undefined keys.
    const resetWirePayload = JSON.parse(
      JSON.stringify(resetCoordinatorSessionOverrides({ ...populatedMode, source: "user_menu" })),
    ) as ThreadCoordinatorMode;
    expect(resetWirePayload.clearSessionOverrides).toBe(true);

    const afterReset = evaluateCoordinatorModeSwitch({
      thread,
      nextMode: resetWirePayload,
      activeRun: undefined,
      activeTurnItems: [],
      supportsActiveSteering: true,
      activeSteeringInterruptsTools: false,
      now: NOW,
    });

    expect(afterReset.coordinatorMode?.tierModelOverrides).toBeUndefined();
    expect(afterReset.coordinatorMode?.conditionalRoutes).toBeUndefined();
    expect(afterReset.coordinatorMode?.fallbackModelSelection).toBeUndefined();
    expect(afterReset.coordinatorMode?.instructionsOverride).toBeUndefined();
    expect(afterReset.coordinatorMode?.childRuntimeMode).toBeUndefined();
    expect(afterReset.coordinatorMode?.reviewSettings).toBeUndefined();
    expect(afterReset.coordinatorMode?.clearSessionOverrides).toBeUndefined();

    // Metadata-only branch (only instructions/routes/fallback overridden, no tier/review change).
    const metadataOnlyMode: ThreadCoordinatorMode = {
      enabled: true,
      templateId: customTemplateId,
      strategy: "auto",
      policyVersion: 3,
      conditionalRoutes: populatedMode.conditionalRoutes,
      fallbackModelSelection: null,
      instructionsOverride: "Only metadata overrides.",
    };
    const resetMetadataWire = JSON.parse(
      JSON.stringify(
        resetCoordinatorSessionOverrides({ ...metadataOnlyMode, source: "user_menu" }),
      ),
    ) as ThreadCoordinatorMode;
    const afterMetadataReset = evaluateCoordinatorModeSwitch({
      thread: { ...thread, coordinatorMode: metadataOnlyMode },
      nextMode: resetMetadataWire,
      activeRun: undefined,
      activeTurnItems: [],
      supportsActiveSteering: true,
      activeSteeringInterruptsTools: false,
      now: NOW,
    });
    expect(afterMetadataReset.coordinatorMode?.conditionalRoutes).toBeUndefined();
    expect(afterMetadataReset.coordinatorMode?.fallbackModelSelection).toBeUndefined();
    expect(afterMetadataReset.coordinatorMode?.instructionsOverride).toBeUndefined();
    expect(afterMetadataReset.coordinatorMode?.clearSessionOverrides).toBeUndefined();

    // Review-policy-only branch (only reviewSettings overridden, no tier/strategy change).
    const reviewOnlyMode: ThreadCoordinatorMode = {
      enabled: true,
      templateId: customTemplateId,
      strategy: "auto",
      policyVersion: 3,
      reviewSettings: {
        planReview: "deep",
        deliveryReview: "off",
      },
    };
    const resetReviewWire = JSON.parse(
      JSON.stringify(resetCoordinatorSessionOverrides({ ...reviewOnlyMode, source: "user_menu" })),
    ) as ThreadCoordinatorMode;
    const afterReviewReset = evaluateCoordinatorModeSwitch({
      thread: { ...thread, coordinatorMode: reviewOnlyMode },
      nextMode: resetReviewWire,
      activeRun: undefined,
      activeTurnItems: [],
      supportsActiveSteering: true,
      activeSteeringInterruptsTools: false,
      now: NOW,
    });
    expect(afterReviewReset.coordinatorMode?.reviewSettings).toBeUndefined();
    expect(afterReviewReset.coordinatorMode?.clearSessionOverrides).toBeUndefined();
  });

  it("honors template review policy in evaluateCoordinatorReviewAction when session reviewSettings is omitted", () => {
    const mode: ThreadCoordinatorMode = {
      enabled: true,
      templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      strategy: "auto",
    };

    const skippedByTemplate = evaluateCoordinatorReviewAction({
      mode,
      template: {
        reviewSettings: {
          planReview: "off",
          deliveryReview: "deep",
        },
      },
      taskId: "task:tpl-review-off",
      kind: "plan",
      artifactVersion: "v1",
      status: "passed",
      verdictSummary: "Should skip via template planReview=off",
      interactionMode: "default",
      now: NOW,
    });
    expect(skippedByTemplate.skipped).toBe(true);
    expect(skippedByTemplate.effectiveMode).toBe("off");

    const deepFromTemplate = evaluateCoordinatorReviewAction({
      mode,
      template: {
        reviewSettings: {
          planReview: "off",
          deliveryReview: "deep",
        },
      },
      taskId: "task:tpl-review-deep",
      kind: "delivery",
      artifactVersion: "v1",
      status: "changes_requested",
      verdictSummary: "Template requested deep delivery review",
      interactionMode: "default",
      now: NOW,
    });
    expect(deepFromTemplate.skipped).toBe(false);
    expect(deepFromTemplate.effectiveMode).toBe("deep");
    expect(deepFromTemplate.method).toBe("deep");
  });
});
