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
  buildPriorReviewLedger,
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
  MAX_POLICY_DELIVERY_REVIEW_ROUNDS,
  MAX_POLICY_DESIGN_REVIEW_ROUNDS,
  normalizeReviewScopeLineageKey,
  parseStandaloneStructuredReviewVerdict,
  parseStructuredReviewVerdict,
  REVIEW_VERDICT_SUMMARY_MAX_CHARS,
  resolveMaxPolicyReviewRounds,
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

describe("parseStandaloneStructuredReviewVerdict", () => {
  it("parses standalone bare JSON with echoed stage/method/artifact metadata", () => {
    const payload = {
      review_id: "rev_101",
      attempt_id: "att_202",
      stage: "plan",
      method: "single-pass",
      artifact: `apps/web/src/components/chat/AiReviewVerdictReportCard.tsx ${"x".repeat(500)}`,
      content_fingerprint: "sha256:abcd1234",
      verdict: "pass",
      summary: "All scoped design criteria are satisfied.",
      covered_criteria: ["No restyle violations", "Strict parser guards"],
      findings: [],
      missing_or_unverified: [],
      inspected_dependencies: [],
    };
    const res = parseStandaloneStructuredReviewVerdict(`  ${JSON.stringify(payload)}  `);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.parsed.verdict).toBe("pass");
      expect(res.parsed.echoedStage).toBe("design");
      expect(res.parsed.echoedMethod).toBe("single-pass");
      expect(res.parsed.echoedArtifact?.length).toBe(400);
      expect(res.parsed.echoedReviewId).toBe("rev_101");
      expect(res.parsed.echoedAttemptId).toBe("att_202");
      expect(res.parsed.echoedContentFingerprint).toBe("sha256:abcd1234");
      expect(JSON.parse(res.rawJson)).toEqual(payload);
    }
  });

  it("parses a standalone fenced json block with zero surrounding prose", () => {
    const fenced = [
      "```json",
      JSON.stringify(
        {
          stage: "delivery",
          method: "deep",
          artifact: "packages/shared/src/aiReview.ts",
          verdict: "changes_required",
          summary: "Found one blocking defect.",
          findings: [
            {
              severity: "blocking",
              affected_criterion: "Strict parser",
              evidence: "Prose around JSON was accepted.",
              effect: "Normal messages render as review cards.",
              corrective_action: "Anchor fence regex.",
              verification_criterion: "Prose-wrapped JSON returns ok: false.",
            },
          ],
          missing_or_unverified: [],
        },
        null,
        2,
      ),
      "```",
    ].join("\n");

    const res = parseStandaloneStructuredReviewVerdict(fenced);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.parsed.verdict).toBe("changes_required");
      expect(res.parsed.echoedStage).toBe("delivery");
      expect(res.parsed.echoedMethod).toBe("deep");
      expect(res.parsed.echoedArtifact).toBe("packages/shared/src/aiReview.ts");
      expect(res.parsed.findings).toHaveLength(1);
    }
  });

  it("rejects prose before or after JSON, bare verdict-only JSON, unrelated JSON, and partial streaming JSON", () => {
    const validJson = JSON.stringify({
      verdict: "pass",
      summary: "All good.",
      findings: [],
    });

    expect(parseStandaloneStructuredReviewVerdict(`Here is the review:\n${validJson}`).ok).toBe(
      false,
    );
    expect(parseStandaloneStructuredReviewVerdict(`${validJson}\nLet me know!`).ok).toBe(false);
    expect(
      parseStandaloneStructuredReviewVerdict(`Summary:\n\`\`\`json\n${validJson}\n\`\`\``).ok,
    ).toBe(false);
    expect(
      parseStandaloneStructuredReviewVerdict(`\`\`\`json\n${validJson}\n\`\`\`\nDone.`).ok,
    ).toBe(false);
    expect(parseStandaloneStructuredReviewVerdict('{"verdict":"pass"}').ok).toBe(false);
    expect(parseStandaloneStructuredReviewVerdict('{"verdict":"pass","foo":123}').ok).toBe(false);
    expect(
      parseStandaloneStructuredReviewVerdict('{"summary":"not a verdict","findings":[]}').ok,
    ).toBe(false);
    expect(
      parseStandaloneStructuredReviewVerdict('{"verdict":"pass","summary":"partial streaming'),
    ).toEqual({
      ok: false,
      reason: expect.any(String),
    });
    expect(
      parseStandaloneStructuredReviewVerdict('```json\n{"verdict":"pass","summary":"partial'),
    ).toEqual({
      ok: false,
      reason: expect.any(String),
    });

    // Generic business JSON with verdict + summary (no AI review protocol signal) must be rejected.
    expect(
      parseStandaloneStructuredReviewVerdict(
        JSON.stringify({
          verdict: "pass",
          summary: "Backup integrity check passed.",
          backup_id: "bk1",
        }),
      ).ok,
    ).toBe(false);
    expect(
      parseStandaloneStructuredReviewVerdict(
        JSON.stringify({
          verdict: "pass",
          stage: "delivery",
          summary: "Stage alone without method or artifact is not enough.",
        }),
      ).ok,
    ).toBe(false);
  });

  it("accepts stage paired with method or artifact as a standalone AI review signal", () => {
    const withMethod = parseStandaloneStructuredReviewVerdict(
      JSON.stringify({
        stage: "delivery",
        method: "single-pass",
        verdict: "pass",
        summary: "Verified cleanly.",
      }),
    );
    expect(withMethod.ok).toBe(true);

    const withArtifactScope = parseStandaloneStructuredReviewVerdict(
      JSON.stringify({
        stage: "plan",
        artifact_scope: "openspec/changes/x/design.md",
        verdict: "needs_evidence",
        summary: "Missing rollback details.",
      }),
    );
    expect(withArtifactScope.ok).toBe(true);
  });

  it("rejects non-string verdict values without throwing TypeError", () => {
    const cases = [
      '{"verdict":{"toString":null},"summary":"Invalid verdict field type"}',
      '{"verdict":{"toString":null},"summary":"Invalid verdict field type","findings":[]}',
      '{"verdict":["pass"],"summary":"Array verdict","findings":[]}',
      '{"verdict":123,"summary":"Numeric verdict","findings":[]}',
      '{"verdict":true,"summary":"Boolean verdict","findings":[]}',
      '{"verdict":null,"summary":"Null verdict","findings":[]}',
    ];

    for (const raw of cases) {
      const strict = parseStructuredReviewVerdict(raw);
      expect(strict.ok).toBe(false);
      if (!strict.ok) {
        expect(strict.reason).toContain("non-string verdict");
      }

      const standalone = parseStandaloneStructuredReviewVerdict(raw);
      expect(standalone.ok).toBe(false);
    }
  });

  it("requires fenced code blocks to place opening and closing fences on dedicated lines", () => {
    const payload = JSON.stringify({
      verdict: "pass",
      summary: "All checks green.",
      findings: [],
    });

    // Dedicated-line fences with LF, CRLF, trailing spaces, and outer blank lines succeed.
    expect(
      parseStandaloneStructuredReviewVerdict(`\n\n\`\`\`json   \r\n${payload}\r\n\`\`\`  \n\n`).ok,
    ).toBe(true);

    // Single-line fence must be rejected.
    expect(parseStandaloneStructuredReviewVerdict(`\`\`\`json ${payload} \`\`\``).ok).toBe(false);

    // Closing fence on the same line right after `}` must be rejected.
    expect(parseStandaloneStructuredReviewVerdict(`\`\`\`json\n${payload}\`\`\``).ok).toBe(false);

    // Opening fence on the same line right before `{` must be rejected.
    expect(parseStandaloneStructuredReviewVerdict(`\`\`\`json ${payload}\n\`\`\``).ok).toBe(false);

    // Missing closing fence must be rejected.
    expect(parseStandaloneStructuredReviewVerdict(`\`\`\`json\n${payload}`).ok).toBe(false);

    // Prose after closing fence must be rejected.
    expect(
      parseStandaloneStructuredReviewVerdict(`\`\`\`json\n${payload}\n\`\`\`\nTrailing prose.`).ok,
    ).toBe(false);
  });
});

describe("AI Review convergence, severity gate, and Prior Review Ledger", () => {
  it("normalizes versioned scope suffixes into one lineage key while keeping distinct scopes separate", () => {
    expect(resolveMaxPolicyReviewRounds("design")).toBe(MAX_POLICY_DESIGN_REVIEW_ROUNDS);
    expect(resolveMaxPolicyReviewRounds("delivery")).toBe(MAX_POLICY_DELIVERY_REVIEW_ROUNDS);
    expect(MAX_POLICY_DESIGN_REVIEW_ROUNDS).toBe(1);
    expect(MAX_POLICY_DELIVERY_REVIEW_ROUNDS).toBe(2);

    const baseKey = normalizeReviewScopeLineageKey("Mobile Remote Architecture");
    expect(normalizeReviewScopeLineageKey("Mobile Remote Architecture v2")).toBe(baseKey);
    expect(normalizeReviewScopeLineageKey("mobile-remote-architecture-v3")).toBe(baseKey);
    expect(normalizeReviewScopeLineageKey("Mobile Remote Architecture (Design v4)")).toBe(baseKey);
    expect(normalizeReviewScopeLineageKey("Mobile Remote Architecture - round 2")).toBe(baseKey);
    expect(normalizeReviewScopeLineageKey("Desktop Shell Architecture")).not.toBe(baseKey);
  });

  it("enforces the physical severity gate: non-blocking changes_required normalizes to pass while real blocking findings stay changes_required", () => {
    const advisoryOnly = parseStructuredReviewVerdict(
      JSON.stringify({
        verdict: "changes_required",
        summary: "Found naming and edge-comment suggestions.",
        covered_criteria: ["C1: Auth check"],
        findings: [
          {
            id: "A1",
            severity: "major",
            summary: "Extract duplicate helper into shared module.",
            corrective_action: "Move helper into utils.",
          },
          {
            id: "A2",
            severity: "minor",
            summary: "Rename flag for clarity.",
          },
        ],
      }),
    );
    expect(advisoryOnly.ok).toBe(true);
    if (advisoryOnly.ok) {
      expect(advisoryOnly.parsed.verdict).toBe("pass");
      expect(advisoryOnly.parsed.downgradedNonBlockingVerdict).toBe(true);
      expect(advisoryOnly.parsed.blockingFindings).toEqual([]);
      expect(advisoryOnly.parsed.advisoryFindings).toHaveLength(2);
      expect(advisoryOnly.parsed.findings).toHaveLength(2);
    }

    const withBlocking = parseStructuredReviewVerdict(
      JSON.stringify({
        verdict: "changes_required",
        summary: "Found auth bypass plus one minor naming note.",
        findings: [
          {
            id: "B1",
            severity: "blocking",
            summary: "Unauthenticated request bypasses token check.",
          },
          {
            id: "A1",
            severity: "minor",
            summary: "Optional comment cleanup.",
          },
        ],
      }),
    );
    expect(withBlocking.ok).toBe(true);
    if (withBlocking.ok) {
      expect(withBlocking.parsed.verdict).toBe("changes_required");
      expect(withBlocking.parsed.downgradedNonBlockingVerdict).toBeUndefined();
      expect(withBlocking.parsed.blockingFindings).toEqual([
        "[B1] Unauthenticated request bypasses token check.",
      ]);
      expect(withBlocking.parsed.advisoryFindings).toEqual(["[A1] Optional comment cleanup."]);
    }
  });

  it("builds a host-verified Prior Review Ledger, renders incremental deltaDiff scope lock, and converges Auto decision matrix & user escalation", () => {
    const reviewerBinding = createModelSelection(ProviderInstanceId.make("codex-rev"), "gpt-5.4");
    const round1Receipt: CoordinatorReviewRecord = {
      reviewId: "review:r1",
      attemptId: "attempt:r1",
      taskId: "task:conv-1",
      kind: "delivery",
      mode: "deep",
      artifactVersion: "sha256:v1",
      identity: buildReviewIdentity({
        rootTaskId: "task:conv-1",
        stage: "delivery",
        artifactScope: "tunnel-fix-v1",
        contentFingerprint: "sha256:v1",
        questionDigest: "sha256:q1",
        method: "deep",
        resolvedBindingRevision: "sha256:b1",
        protocolRevision: AI_REVIEW_PROTOCOL_REVISION,
      }),
      status: "changes_requested",
      verdict: "changes_required",
      provenanceSource: "host_deep_review_dispatch",
      childThreadId: "thread:deep-child-1",
      resolvedBinding: reviewerBinding,
      coveredCriteria: ["C1: Reconnect backoff works"],
      blockingFindings: ["[B1] Missing socket teardown on retry timeout"],
      advisoryFindings: ["[A1] Consider shorter log prefix"],
      createdAt: IsoDateTime.make("2026-12-09T10:00:00.000Z"),
      completedAt: IsoDateTime.make("2026-12-09T10:03:00.000Z"),
    };

    const ledger = buildPriorReviewLedger({
      receipts: [round1Receipt],
      taskId: "task:conv-1",
      stage: "delivery",
      artifactScope: "tunnel-fix-v2",
    });
    expect(ledger).not.toBeNull();
    expect(ledger?.completedRounds).toBe(1);
    expect(ledger?.reusableDeepChildThreadId).toBe("thread:deep-child-1");
    expect(ledger?.reusableDeepBinding).toEqual(reviewerBinding);
    expect(ledger?.acceptedCriteria).toEqual(["C1: Reconnect backoff works"]);
    expect(ledger?.openBlockingFindings).toEqual(["[B1] Missing socket teardown on retry timeout"]);
    expect(ledger?.deferredAdvisoryItems).toEqual(["[A1] Consider shorter log prefix"]);

    const packet = buildSendableReviewPacket({
      reviewId: "review:r2",
      attemptId: "attempt:r2",
      rootTaskId: "task:conv-1",
      ownerRef: "thread:l0",
      executorRef: "thread:l0",
      stage: "delivery",
      method: "deep",
      artifactScope: "tunnel-fix-v2",
      contentFingerprint: "sha256:v2",
      requestedBindingLabel: "codex-rev / gpt-5.4",
      responseLanguage: "en",
      question: "Verify B1 socket teardown fix",
      criteria: ["C1: Reconnect backoff works", "C2: Socket closes cleanly on retry timeout"],
      evidence: ["src/tunnel.ts"],
      verification: ["vp test tunnel.test.ts: PASS"],
      deltaDiff: "@@ -42,3 +42,5 @@\n+ socket.destroy();",
      priorLedger: ledger,
      roundOrdinal: 2,
      maxPolicyRounds: 2,
    });
    expect(packet).toContain("Review round: 2 of 2");
    expect(packet).toContain("=== PRIOR REVIEW LEDGER (HOST-VERIFIED) ===");
    expect(packet).toContain("[B1] Missing socket teardown on retry timeout");
    expect(packet).toContain("[A1] Consider shorter log prefix");
    expect(packet).toContain("Incremental re-review scope lock:");
    expect(packet).toContain("Incremental diff since prior reviewed version:");
    expect(packet).toContain("socket.destroy();");

    // Auto convergence: self-contained Round 2 delta downgrades to single_turn; small low-risk skips
    const round2SelfContained = evaluateReviewDecisionMatrix({
      stage: "delivery",
      storedPolicy: "auto",
      trigger: "policy",
      packetSelfContained: true,
      needsWorkspaceInspection: false,
      priorCompletedRounds: 1,
      priorRoundHadBlockingFindings: true,
    });
    expect(round2SelfContained.outcome).toBe("dispatch");
    expect(round2SelfContained.method).toBe("single_turn");

    const smallLowRiskEvenWithInspectFlag = evaluateReviewDecisionMatrix({
      stage: "delivery",
      storedPolicy: "auto",
      trigger: "policy",
      isSmallVerifiedChange: true,
      hasMaterialRisk: false,
      needsWorkspaceInspection: true,
    });
    expect(smallLowRiskEvenWithInspectFlag.outcome).toBe("skip");

    // Round-limit escalation routing hands decision directly to user
    const escalatedRoute = routeReviewFindingsToOwner({
      rootThreadId: "thread:l0",
      nodes: [{ threadId: "thread:l0", parentThreadId: null, role: "Root Coordinator" }],
      verdict: "changes_required",
      roundLimitReachedWithBlocking: true,
    });
    expect(escalatedRoute.routingKind).toBe("escalate_user_decision_round_limit");
    expect(escalatedRoute.stopRedispatching).toBe(true);
    expect(escalatedRoute.escalatedToUser).toBe(true);
    expect(escalatedRoute.nextOwnerLabel).toBe("user");
  });
});
