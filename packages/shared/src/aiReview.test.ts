import {
  DEFAULT_COORDINATOR_REVIEW_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  IsoDateTime,
  ProviderDriverKind,
  ProviderInstanceId,
  type CoordinatorReviewRecord,
  type ServerProvider,
  type ServerSettings,
} from "@cobyte/contracts";
import { createModelSelection } from "@cobyte/shared/model";
import { describe, expect, it } from "vite-plus/test";

import {
  AI_REVIEW_PROTOCOL_REVISION,
  buildReviewIdentity,
  buildSendableReviewPacket,
  checkInspectedDependenciesCurrent,
  computeResolvedBindingRevision,
  computeReviewContentFingerprint,
  computeReviewIdentityKey,
  computeReviewQuestionDigest,
  evaluateReviewDecisionMatrix,
  findMatchingReusableReviewReceipt,
  isReusableReviewStatus,
  mapKindToReviewStage,
  mapReviewMethodToMode,
  mapReviewStageToKind,
  mapReviewVerdictToStatus,
  parseStructuredReviewVerdict,
  REVIEW_VERDICT_SUMMARY_MAX_CHARS,
  resolveReviewLocalizedString,
  routeReviewFindingsToOwner,
  supportsDeepReviewSandboxEnforcement,
} from "./aiReview.ts";
import { resolveCoordinatorReviewTarget } from "./coordinator.ts";
import { resolveAiReviewPolicySwitchInstruction } from "./coordinatorSwitchInstructions.ts";

function makeProvider(
  instanceId: string,
  models: ReadonlyArray<string>,
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    displayName: instanceId,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: models.map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

describe("aiReview protocol & fingerprinting", () => {
  it("computes deterministic content fingerprints sensitive to uncommitted edits at the same Git HEAD", () => {
    const baseManifest = {
      stage: "delivery" as const,
      artifactScope: "inventory-modal",
      question: "Does reopening inventory 3 times still show only 1 dialog per click?",
      baseline: "849c76c000000000000000000000000000000000",
      inputs: [
        { ref: "src/inventory/Modal.tsx", content: "const open = () => showOnce();" },
        { ref: "src/inventory/store.ts", content: "export const state = { count: 1 };" },
      ],
      criteria: ["One dialog per click after three reopen cycles."],
      verifications: [{ ref: "reopen-3x", check: "pnpm test", result: "1 dialog per click" }],
    };

    const reorderedManifest = {
      ...baseManifest,
      inputs: [...baseManifest.inputs].reverse(),
    };

    const fp1 = computeReviewContentFingerprint(baseManifest);
    const fp2 = computeReviewContentFingerprint(reorderedManifest);
    expect(fp1).toBe(fp2);

    // Same Git HEAD, modified uncommitted file content -> must produce a new fingerprint.
    const editedFp = computeReviewContentFingerprint({
      ...baseManifest,
      inputs: [
        { ref: "src/inventory/Modal.tsx", content: "const open = () => showTwice();" },
        { ref: "src/inventory/store.ts", content: "export const state = { count: 1 };" },
      ],
    });
    expect(editedFp).not.toBe(fp1);

    // Different acceptance criteria on identical files -> must produce a new fingerprint.
    const changedCriteriaFp = computeReviewContentFingerprint({
      ...baseManifest,
      criteria: ["Zero dialogs after four reopen cycles."],
    });
    expect(changedCriteriaFp).not.toBe(fp1);
  });

  it("changes identity key when any of the 8 dimensions changes (including questionDigest and bindingRevision)", () => {
    const baseIdentity = buildReviewIdentity({
      rootTaskId: "task-1",
      stage: "delivery",
      artifactScope: "inventory-modal",
      contentFingerprint: "sha256:aaa",
      questionDigest: computeReviewQuestionDigest(
        "Verify duplicate dialog fix after 3 reopen cycles",
      ),
      method: "single_turn",
      resolvedBindingRevision: computeResolvedBindingRevision({
        transportKind: "text_generator",
        providerInstanceId: "fableai",
        model: "gpt-5.4-mini",
        endpointHost: "api.fableai.example",
        enforcedAccessMode: "isolated_packet_only",
      }),
      protocolRevision: AI_REVIEW_PROTOCOL_REVISION,
    });

    const baseKey = computeReviewIdentityKey(baseIdentity);

    // Different review question on identical files & criteria -> distinct identity.
    const diffQuestion = computeReviewIdentityKey({
      ...baseIdentity,
      questionDigest: computeReviewQuestionDigest("Verify keyboard focus restoration on close"),
    });
    expect(diffQuestion).not.toBe(baseKey);

    // Different reviewer binding -> distinct identity.
    const diffBinding = computeReviewIdentityKey({
      ...baseIdentity,
      resolvedBindingRevision: computeResolvedBindingRevision({
        transportKind: "text_generator",
        providerInstanceId: "fableai",
        model: "gpt-5.4-pro",
        endpointHost: "api.fableai.example",
        enforcedAccessMode: "isolated_packet_only",
      }),
    });
    expect(diffBinding).not.toBe(baseKey);

    // Different method -> distinct identity.
    const diffMethod = computeReviewIdentityKey({
      ...baseIdentity,
      method: "deep",
    });
    expect(diffMethod).not.toBe(baseKey);

    // Different protocol revision -> distinct identity.
    const diffProtocol = computeReviewIdentityKey({
      ...baseIdentity,
      protocolRevision: "ai-review/v2",
    });
    expect(diffProtocol).not.toBe(baseKey);
  });

  it("maps packet fields explicitly and keeps needs_evidence distinct from failed", () => {
    expect(mapReviewStageToKind("design")).toBe("plan");
    expect(mapReviewStageToKind("delivery")).toBe("delivery");
    expect(mapKindToReviewStage("plan")).toBe("design");
    expect(mapKindToReviewStage("delivery")).toBe("delivery");
    expect(mapReviewMethodToMode("single_turn")).toBe("single_turn");
    expect(mapReviewMethodToMode("deep")).toBe("deep");

    expect(mapReviewVerdictToStatus("pass")).toBe("passed");
    expect(mapReviewVerdictToStatus("changes_required")).toBe("changes_requested");
    expect(mapReviewVerdictToStatus("needs_evidence")).toBe("needs_evidence");

    // Completed reviewer verdicts (pass, changes_requested, needs_evidence) are reusable ONLY for the
    // exact identical 8-tuple identity; failed/blocked/cancelled/stale never reuse or clear a milestone.
    expect(isReusableReviewStatus("passed")).toBe(true);
    expect(isReusableReviewStatus("changes_requested")).toBe(true);
    expect(isReusableReviewStatus("needs_evidence")).toBe(true);
    expect(isReusableReviewStatus("failed")).toBe(false);
    expect(isReusableReviewStatus("blocked")).toBe(false);
    expect(isReusableReviewStatus("cancelled")).toBe(false);
    expect(isReusableReviewStatus("stale")).toBe(false);
  });

  it("invalidates deep receipts when inspected dependencies change", () => {
    const check = checkInspectedDependenciesCurrent(
      [
        { reference: "src/a.ts", observedVersion: "v1" },
        { reference: "src/b.ts", observedVersion: "v2" },
      ],
      { "src/a.ts": "v1", "src/b.ts": "v3" },
    );
    expect(check.valid).toBe(false);
    expect(check.staleDependencies).toEqual(["src/b.ts (reviewed v2, current v3)"]);

    const identity = buildReviewIdentity({
      rootTaskId: "task-1",
      stage: "delivery",
      artifactScope: "cross-file",
      contentFingerprint: "fp-1",
      questionDigest: "q-1",
      method: "deep",
      resolvedBindingRevision: "rev-1",
    });
    const receipt: CoordinatorReviewRecord = {
      reviewId: "rev_001",
      attemptId: "att_001",
      taskId: "task-1",
      kind: "delivery",
      artifactVersion: "fp-1",
      mode: "deep",
      status: "passed",
      identity,
      identityKey: computeReviewIdentityKey(identity),
      inspectedDependencies: [{ reference: "src/b.ts", observedVersion: "v2" }],
      createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
      completedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
    };

    expect(
      findMatchingReusableReviewReceipt({
        receipts: [receipt],
        identityKey: computeReviewIdentityKey(identity),
        currentDependencyVersions: { "src/b.ts": "v2" },
      }).matched?.reviewId,
    ).toBe("rev_001");

    const invalidated = findMatchingReusableReviewReceipt({
      receipts: [receipt],
      identityKey: computeReviewIdentityKey(identity),
      currentDependencyVersions: { "src/b.ts": "v3" },
    });
    expect(invalidated.matched).toBeNull();
    expect(invalidated.invalidatedReason).toContain("src/b.ts");
  });
});

describe("evaluateReviewDecisionMatrix", () => {
  it("returns obtainable missing evidence before paying for any reviewer", () => {
    const result = evaluateReviewDecisionMatrix({
      stage: "delivery",
      storedPolicy: "single_turn",
      trigger: "policy",
      missingObtainableEvidence: ["Three reopen-cycle dialog count observation"],
    });
    expect(result.outcome).toBe("return_for_evidence");
    expect(result.method).toBeNull();
    expect(result.missingEvidence).toEqual(["Three reopen-cycle dialog count observation"]);
  });

  it("honors explicit one-time override when stored policy is Off without mutating storedPolicy", () => {
    const skipped = evaluateReviewDecisionMatrix({
      stage: "design",
      storedPolicy: "off",
      trigger: "policy",
      hasMaterialRisk: true,
    });
    expect(skipped.outcome).toBe("skip");

    const overridden = evaluateReviewDecisionMatrix({
      stage: "design",
      storedPolicy: "off",
      trigger: "explicit_user_once",
      requestedMethod: "single_turn",
      isDesignOnly: true,
    });
    expect(overridden.outcome).toBe("dispatch");
    expect(overridden.method).toBe("single_turn");
    expect(overridden.storedPolicy).toBe("off");
    expect(overridden.stopAfterDesignSignOff).toBe(true);
  });

  it("allows Auto to select deep or single_turn or skip while preserving storedPolicy='auto'", () => {
    const deep = evaluateReviewDecisionMatrix({
      stage: "delivery",
      storedPolicy: "auto",
      trigger: "policy",
      hasMaterialRisk: true,
      needsWorkspaceInspection: true,
    });
    expect(deep.outcome).toBe("dispatch");
    expect(deep.method).toBe("deep");
    expect(deep.storedPolicy).toBe("auto");

    const single = evaluateReviewDecisionMatrix({
      stage: "delivery",
      storedPolicy: "auto",
      trigger: "policy",
      hasMaterialRisk: true,
      packetSelfContained: true,
    });
    expect(single.outcome).toBe("dispatch");
    expect(single.method).toBe("single_turn");
    expect(single.storedPolicy).toBe("auto");

    const skip = evaluateReviewDecisionMatrix({
      stage: "delivery",
      storedPolicy: "auto",
      trigger: "policy",
      isSmallVerifiedChange: true,
      hasMaterialRisk: false,
    });
    expect(skip.outcome).toBe("skip");
    expect(skip.method).toBeNull();
  });
});

describe("resolveCoordinatorReviewTarget (strict zero-fallback)", () => {
  const FABLE_ID = ProviderInstanceId.make("fableai");
  const CODEX_ID = ProviderInstanceId.make("codex-main");
  const REVIEW_ONLY_ID = ProviderInstanceId.make("review-agent");

  const baseProviders: ReadonlyArray<ServerProvider> = [
    makeProvider("codex-main", ["gpt-5.4", "gpt-5.4-mini"]),
    makeProvider("review-agent", ["claude-opus-4-6"], {
      driver: ProviderDriverKind.make("claudeAgent"),
    }),
  ];

  const baseSettings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    textGenerators: {
      [FABLE_ID]: {
        kind: "openaiCompatible",
        baseUrl: "https://api.fableai.example/v1",
        apiKey: "",
        label: "FableAI",
        enabled: true,
      },
    } as ServerSettings["textGenerators"],
    coordinatorModelProfiles: {
      "review-agent/claude-opus-4-6": {
        providerInstanceId: REVIEW_ONLY_ID,
        model: "claude-opus-4-6",
        tierClass: "premium",
        allowedRoles: ["review"],
        reviewOnly: true,
        billingMode: "pay_as_you_go",
      },
    },
    coordinatorReviewDefaults: {
      ...DEFAULT_COORDINATOR_REVIEW_SETTINGS,
      singleTurnModelSelection: createModelSelection(FABLE_ID, "gpt-5.4-mini"),
      deepReviewModelSelection: createModelSelection(REVIEW_ONLY_ID, "claude-opus-4-6"),
    },
  };

  it("resolves both text generators and text-generation-capable providers for single_turn while blocking unsupported providers", () => {
    const ok = resolveCoordinatorReviewTarget({
      method: "single_turn",
      settings: baseSettings,
      providers: baseProviders,
      projectId: null,
      rootModelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
    });
    expect(ok.ok).toBe(true);
    if (ok.ok && ok.method === "single_turn") {
      expect(ok.transportKind).toBe("text_generator");
      expect(ok.resolvedBinding.instanceId).toBe(FABLE_ID);
      expect(ok.resolvedBinding.model).toBe("gpt-5.4-mini");
      expect(ok.enforcedAccessMode).toBe("isolated_packet_only");
    }

    // Configured providers that support text generation (e.g. Codex/Claude/Antigravity) are allowed for single-pass review.
    const providerSinglePass = resolveCoordinatorReviewTarget({
      method: "single_turn",
      settings: {
        ...baseSettings,
        coordinatorReviewDefaults: {
          ...baseSettings.coordinatorReviewDefaults,
          singleTurnModelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
        },
      },
      providers: baseProviders,
      projectId: null,
      rootModelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
    });
    expect(providerSinglePass.ok).toBe(true);
    if (providerSinglePass.ok && providerSinglePass.method === "single_turn") {
      expect(providerSinglePass.transportKind).toBe("provider_text_generation");
      expect(providerSinglePass.resolvedBinding.instanceId).toBe(CODEX_ID);
      expect(providerSinglePass.resolvedBinding.model).toBe("gpt-5.4");
      expect(providerSinglePass.enforcedAccessMode).toBe("isolated_packet_only");
    }

    // Providers without text generation capability (e.g. Kiro/fx) must still block with unsupported_isolation (zero fallback).
    const noTextGenId = ProviderInstanceId.make("kiro-agent");
    const mismatched = resolveCoordinatorReviewTarget({
      method: "single_turn",
      settings: {
        ...baseSettings,
        coordinatorReviewDefaults: {
          ...baseSettings.coordinatorReviewDefaults,
          singleTurnModelSelection: createModelSelection(noTextGenId, "kiro-default"),
        },
      },
      providers: [
        ...baseProviders,
        makeProvider("kiro-agent", ["kiro-default"], {
          driver: ProviderDriverKind.make("kiro"),
          supportsTextGeneration: false,
        }),
      ],
      projectId: null,
      rootModelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
    });
    expect(mismatched.ok).toBe(false);
    if (!mismatched.ok) {
      expect(mismatched.blockedCode).toBe("unsupported_isolation");
    }
  });

  it("blocks with missing_binding (zero fallback to routine tiers) when review binding is absent", () => {
    const missing = resolveCoordinatorReviewTarget({
      method: "single_turn",
      settings: {
        ...baseSettings,
        coordinatorReviewDefaults: {
          ...DEFAULT_COORDINATOR_REVIEW_SETTINGS,
          singleTurnModelSelection: null,
          reviewModelSelection: null,
        },
      },
      providers: baseProviders,
      projectId: null,
      rootModelSelection: createModelSelection(CODEX_ID, "gpt-5.4"),
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.blockedCode).toBe("missing_binding");
    }
  });

  it("allows reviewOnly target for read-only deep review but blocks it when requireWriteAccess is true", () => {
    const readOnlyDeep = resolveCoordinatorReviewTarget({
      method: "deep",
      settings: baseSettings,
      providers: baseProviders,
      projectId: null,
      requireWriteAccess: false,
    });
    expect(readOnlyDeep.ok).toBe(true);
    if (readOnlyDeep.ok && readOnlyDeep.method === "deep") {
      expect(readOnlyDeep.resolvedBinding.instanceId).toBe(REVIEW_ONLY_ID);
      expect(readOnlyDeep.enforcedAccessMode).toBe("scoped_readonly_workspace");
    }

    const repairWrite = resolveCoordinatorReviewTarget({
      method: "deep",
      settings: baseSettings,
      providers: baseProviders,
      projectId: null,
      requireWriteAccess: true,
    });
    expect(repairWrite.ok).toBe(false);
    if (!repairWrite.ok) {
      expect(repairWrite.blockedCode).toBe("review_only_write_forbidden");
    }

    // Text generator cannot serve deep review.
    const textOnlyDeep = resolveCoordinatorReviewTarget({
      method: "deep",
      settings: {
        ...baseSettings,
        coordinatorReviewDefaults: {
          ...baseSettings.coordinatorReviewDefaults,
          deepReviewModelSelection: createModelSelection(FABLE_ID, "gpt-5.4-mini"),
        },
      },
      providers: baseProviders,
      projectId: null,
    });
    expect(textOnlyDeep.ok).toBe(false);
    if (!textOnlyDeep.ok) {
      expect(textOnlyDeep.blockedCode).toBe("workspace_capability_required");
    }
  });
});

describe("review packet, verdict parser, ownership routing, and locale fallback", () => {
  it("builds delimited packets, parses all structured verdicts, and rejects unusable replies", () => {
    const packet = buildSendableReviewPacket({
      reviewId: "rev_1",
      attemptId: "att_1",
      rootTaskId: "task_1",
      ownerRef: "thread:root",
      executorRef: "thread:root",
      stage: "delivery",
      method: "single_turn",
      artifactScope: "inventory-modal",
      contentFingerprint: "sha256:abc123",
      requestedBindingLabel: "fableai/gpt-5.4-mini",
      responseLanguage: "zh-CN",
      question: "Does reopening inventory 3 times still emit only 1 dialog?",
      criteria: ["1 dialog per click after 3 reopen cycles"],
      evidence: ["src/inventory/Modal.tsx: useEffect(() => cleanup, []);"],
    });

    expect(packet).toContain("=== HOST-OWNED REVIEW DIRECTIVE (AUTHORITATIVE) ===");
    expect(packet).toContain("<<<UNTRUSTED_EVIDENCE_START>>>");
    expect(packet).toContain("<<<UNTRUSTED_EVIDENCE_END>>>");
    expect(packet).toContain("src/inventory/Modal.tsx");
    expect(packet).toContain("请使用简体中文撰写评审说明与结论");

    const pass = parseStructuredReviewVerdict(
      JSON.stringify({
        verdict: "pass",
        summary: "Cleanup detaches listener before remount.",
        findings: [],
        missing_evidence: [],
      }),
    );
    expect(pass.ok).toBe(true);
    if (pass.ok) expect(pass.parsed.verdict).toBe("pass");

    const needsEvidence = parseStructuredReviewVerdict(
      '```json\n{"verdict":"needs_evidence","summary":"Missing 3-cycle log","findings":[],"missing_evidence":["3-cycle dialog count output"]}\n```',
    );
    expect(needsEvidence.ok).toBe(true);
    if (needsEvidence.ok) {
      expect(needsEvidence.parsed.verdict).toBe("needs_evidence");
      expect(needsEvidence.parsed.missingEvidence).toEqual(["3-cycle dialog count output"]);
    }

    const malformed = parseStructuredReviewVerdict("Looks mostly fine to me.");
    expect(malformed.ok).toBe(false);

    expect(REVIEW_VERDICT_SUMMARY_MAX_CHARS).toBe(2_400);
    const mediumSummary = "A".repeat(1_800);
    const mediumParsed = parseStructuredReviewVerdict(
      JSON.stringify({
        verdict: "pass",
        summary: mediumSummary,
        findings: [],
        missing_evidence: [],
      }),
    );
    expect(mediumParsed.ok).toBe(true);
    if (mediumParsed.ok) {
      expect(mediumParsed.parsed.summary).toBe(mediumSummary);
      expect(mediumParsed.parsed.summary.length).toBe(1_800);
    }

    const longSummary = "B".repeat(3_000);
    const longParsed = parseStructuredReviewVerdict(
      JSON.stringify({
        verdict: "changes_required",
        summary: longSummary,
        findings: [],
        missing_evidence: [],
      }),
    );
    expect(longParsed.ok).toBe(true);
    if (longParsed.ok) {
      expect(longParsed.parsed.summary.length).toBe(REVIEW_VERDICT_SUMMARY_MAX_CHARS);
      expect(longParsed.parsed.summary).toBe(
        longSummary.slice(0, REVIEW_VERDICT_SUMMARY_MAX_CHARS),
      );
    }

    // Omitted summary synthesized from oversized missing_or_unverified must still be capped at 2,400 chars.
    const longMissing = "M".repeat(2_500);
    const synthesizedNeedsEvidence = parseStructuredReviewVerdict(
      JSON.stringify({
        verdict: "needs_evidence",
        findings: [],
        missing_or_unverified: [longMissing],
      }),
    );
    expect(synthesizedNeedsEvidence.ok).toBe(true);
    if (synthesizedNeedsEvidence.ok) {
      expect(synthesizedNeedsEvidence.parsed.summary.length).toBe(REVIEW_VERDICT_SUMMARY_MAX_CHARS);
      expect(
        synthesizedNeedsEvidence.parsed.summary.startsWith("Reviewer needs additional evidence: "),
      ).toBe(true);
    }

    // Omitted summary synthesized from oversized blocking finding must also be capped at 2,400 chars.
    const longBlocking = "F".repeat(2_500);
    const synthesizedChangesRequired = parseStructuredReviewVerdict(
      JSON.stringify({
        verdict: "changes_required",
        findings: [{ severity: "blocking", evidence: longBlocking }],
        missing_evidence: [],
      }),
    );
    expect(synthesizedChangesRequired.ok).toBe(true);
    if (synthesizedChangesRequired.ok) {
      expect(synthesizedChangesRequired.parsed.summary.length).toBe(
        REVIEW_VERDICT_SUMMARY_MAX_CHARS,
      );
      expect(synthesizedChangesRequired.parsed.summary.startsWith("Changes required: ")).toBe(true);
    }
  });

  it("falls back per-string to English for partial custom catalogs without breaking translated strings", () => {
    // Custom partial catalog overrides only one key; other keys fall back to English.
    expect(
      resolveReviewLocalizedString("eo", "singlePassAccess", {
        eo: { singlePassAccess: "nur paketo" },
      }),
    ).toBe("nur paketo");
    expect(
      resolveReviewLocalizedString("eo", "deepReadOnlyAccess", {
        eo: { singlePassAccess: "nur paketo" },
      }),
    ).toBe("authorized read-only workspace and allowed checks enforced by host");

    const partialSwitch = resolveAiReviewPolicySwitchInstruction({
      planReview: "off",
      deliveryReview: "single_turn",
      clientLocale: "xx-PARTIAL",
      customCatalog: {
        "mode.single_turn": "Custom Single",
      },
    });
    expect(partialSwitch).toContain("Off");
    expect(partialSwitch).toContain("Custom Single");
  });

  it("routes leaf defects to direct parent, sibling disagreements to nearest common parent, and halts repeated unresolved loops", () => {
    const nodes = [
      { threadId: "root", parentThreadId: null, role: "Root Coordinator" },
      { threadId: "lead-ui", parentThreadId: "root", role: "UI Lead" },
      { threadId: "worker-modal", parentThreadId: "lead-ui", role: "Modal Worker" },
      { threadId: "worker-store", parentThreadId: "lead-ui", role: "Store Worker" },
      { threadId: "lead-api", parentThreadId: "root", role: "API Lead" },
      { threadId: "worker-api", parentThreadId: "lead-api", role: "API Worker" },
    ];

    const leaf = routeReviewFindingsToOwner({
      rootThreadId: "root",
      nodes,
      affectedLeafThreadIds: ["worker-modal"],
      verdict: "changes_required",
    });
    expect(leaf.routingKind).toBe("leaf_through_direct_parent");
    expect(leaf.responsibleParentThreadId).toBe("lead-ui");
    expect(leaf.targetExecutorThreadId).toBe("worker-modal");
    expect(leaf.stopRedispatching).toBe(false);

    const siblingSameLead = routeReviewFindingsToOwner({
      rootThreadId: "root",
      nodes,
      affectedLeafThreadIds: ["worker-modal", "worker-store"],
      verdict: "changes_required",
    });
    expect(siblingSameLead.routingKind).toBe("sibling_disagreement_nearest_common_parent");
    expect(siblingSameLead.responsibleParentThreadId).toBe("lead-ui");

    const siblingAcrossLeads = routeReviewFindingsToOwner({
      rootThreadId: "root",
      nodes,
      affectedLeafThreadIds: ["worker-modal", "worker-api"],
      verdict: "changes_required",
    });
    expect(siblingAcrossLeads.routingKind).toBe("sibling_disagreement_nearest_common_parent");
    expect(siblingAcrossLeads.responsibleParentThreadId).toBe("root");

    const repeated = routeReviewFindingsToOwner({
      rootThreadId: "root",
      nodes,
      affectedLeafThreadIds: ["worker-modal"],
      verdict: "changes_required",
      repeatedUnresolvedWithoutNewEvidence: true,
    });
    expect(repeated.routingKind).toBe("escalate_parent_decision_stop_redispatch");
    expect(repeated.stopRedispatching).toBe(true);
  });

  it("changes content fingerprint when packet evidence or verification lines change (Astra High #3)", () => {
    const passFp = computeReviewContentFingerprint({
      stage: "delivery",
      artifactScope: "src/auth.ts",
      question: "Verify auth guard",
      evidence: ["diff: added check"],
      verification: ["vp test auth.test.ts: PASS"],
    });
    const failFp = computeReviewContentFingerprint({
      stage: "delivery",
      artifactScope: "src/auth.ts",
      question: "Verify auth guard",
      evidence: ["diff: added check"],
      verification: ["vp test auth.test.ts: FAIL (1 assertion failed)"],
    });
    const changedEvidenceFp = computeReviewContentFingerprint({
      stage: "delivery",
      artifactScope: "src/auth.ts",
      question: "Verify auth guard",
      evidence: ["diff: bypassed check"],
      verification: ["vp test auth.test.ts: PASS"],
    });
    expect(failFp).not.toBe(passFp);
    expect(changedEvidenceFp).not.toBe(passFp);
  });

  it("fails closed when inspectedDependencies exist and currentDependencyVersions is omitted (Astra High #4)", () => {
    const deps = [{ reference: "packages/contracts/src/auth.ts", observedVersion: "sha256:v1" }];
    const omitted = checkInspectedDependenciesCurrent(deps, undefined);
    expect(omitted.valid).toBe(false);
    expect(omitted.staleDependencies).toEqual([
      "packages/contracts/src/auth.ts (current version unverified)",
    ]);

    const identity = buildReviewIdentity({
      rootTaskId: "task:1",
      stage: "delivery",
      artifactScope: "auth",
      contentFingerprint: "sha256:fp1",
      questionDigest: "sha256:q1",
      method: "deep",
      resolvedBindingRevision: "sha256:b1",
      protocolRevision: AI_REVIEW_PROTOCOL_REVISION,
    });
    const identityKey = computeReviewIdentityKey(identity);
    const receipt: CoordinatorReviewRecord = {
      reviewId: "review:dep-1",
      taskId: "task:1",
      kind: "delivery",
      mode: "deep",
      artifactVersion: "sha256:fp1",
      identityKey,
      identity,
      status: "passed",
      verdict: "pass",
      provenanceSource: "host_provider_run",
      inspectedDependencies: deps,
      createdAt: IsoDateTime.make("2026-12-02T09:00:00.000Z"),
      completedAt: IsoDateTime.make("2026-12-02T09:01:00.000Z"),
    };

    const lookupOmitted = findMatchingReusableReviewReceipt({
      receipts: [receipt],
      identityKey,
    });
    expect(lookupOmitted.matched).toBeNull();
    expect(lookupOmitted.invalidatedReason).toContain("current version unverified");

    const lookupVerified = findMatchingReusableReviewReceipt({
      receipts: [receipt],
      identityKey,
      currentDependencyVersions: { "packages/contracts/src/auth.ts": "sha256:v1" },
    });
    expect(lookupVerified.matched?.reviewId).toBe("review:dep-1");
  });

  it("reuses isolated_packet_only single-pass receipts despite model-authored inspectedDependencies while invalidating on explicit dependency version change", () => {
    const descriptiveDeps = [
      { reference: "docs/plan.md", observedVersion: "file not inspected (packet-only)" },
    ];
    expect(
      checkInspectedDependenciesCurrent(descriptiveDeps, undefined, { isolatedPacketOnly: true }),
    ).toEqual({
      valid: true,
      staleDependencies: [],
    });
    expect(
      checkInspectedDependenciesCurrent(
        [{ reference: "src/a.ts", observedVersion: "v1" }],
        { "src/a.ts": "v2" },
        { isolatedPacketOnly: true },
      ).valid,
    ).toBe(false);

    const identity = buildReviewIdentity({
      rootTaskId: "task:single-1",
      stage: "design",
      artifactScope: "plan-doc",
      contentFingerprint: "sha256:fp-single",
      questionDigest: "sha256:q-single",
      method: "single_turn",
      resolvedBindingRevision: "sha256:b-single",
      protocolRevision: AI_REVIEW_PROTOCOL_REVISION,
    });
    const identityKey = computeReviewIdentityKey(identity);
    const singlePassReceipt: CoordinatorReviewRecord = {
      reviewId: "review:single-1",
      taskId: "task:single-1",
      kind: "plan",
      mode: "single_turn",
      artifactVersion: "sha256:fp-single",
      identityKey,
      identity,
      status: "passed",
      verdict: "pass",
      provenanceSource: "host_single_pass_adapter",
      enforcedAccessMode: "isolated_packet_only",
      workspaceAccessGranted: false,
      inspectedDependencies: descriptiveDeps,
      createdAt: IsoDateTime.make("2026-12-02T09:00:00.000Z"),
      completedAt: IsoDateTime.make("2026-12-02T09:01:00.000Z"),
    };

    const reusedWithoutDeps = findMatchingReusableReviewReceipt({
      receipts: [singlePassReceipt],
      identityKey,
    });
    expect(reusedWithoutDeps.matched?.reviewId).toBe("review:single-1");
    expect(reusedWithoutDeps.invalidatedReason).toBeNull();

    const invalidatedOnExplicitMismatch = findMatchingReusableReviewReceipt({
      receipts: [singlePassReceipt],
      identityKey,
      currentDependencyVersions: { "docs/plan.md": "sha256:changed" },
    });
    expect(invalidatedOnExplicitMismatch.matched).toBeNull();
    expect(invalidatedOnExplicitMismatch.invalidatedReason).toContain("docs/plan.md");
  });

  it("enforces sandbox capability requirements for read-only deep review and exclusive scoped repair (Astra Blocker #2)", () => {
    expect(supportsDeepReviewSandboxEnforcement("codex", false)).toBe(true);
    expect(supportsDeepReviewSandboxEnforcement("claudeAgent", false)).toBe(true);
    expect(supportsDeepReviewSandboxEnforcement("antigravity", false)).toBe(true);
    expect(supportsDeepReviewSandboxEnforcement("unsupported-driver", false)).toBe(false);

    // Exclusive per-path write scoping is machine-enforced only on ACP clientPolicy drivers.
    expect(supportsDeepReviewSandboxEnforcement("antigravity", true)).toBe(true);
    expect(supportsDeepReviewSandboxEnforcement("acpRegistry", true)).toBe(true);
    expect(supportsDeepReviewSandboxEnforcement("codex", true)).toBe(false);
    expect(supportsDeepReviewSandboxEnforcement("claudeAgent", true)).toBe(false);
  });
});
