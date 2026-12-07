import {
  CoordinatorRoleTemplateId,
  DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
  DEFAULT_SERVER_SETTINGS,
  GENERAL_BATCH_COORDINATOR_ROLE_TEMPLATE_ID,
  isLegacyThreadCoordinatorMode,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  resolveThreadCoordinatorStrategy,
  RunId,
  ThreadCoordinatorMode,
  type ServerProvider,
  type ServerProviderModel,
  type ServerSettings,
} from "@cobyte/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  buildPayAsYouGoAntiFragmentationRules,
  countDirectExecutionOps,
  countReconReadItems,
  evaluateAutoRoutingGuardrail,
  shouldSuppressAutoRoutingAdvisory,
  turnOutputTokens,
  buildThreadCoordinatorModeFromConfig,
  hasCoordinatorRoleTemplate,
  isPayAsYouGoOrPremiumMainModel,
  resolveCoordinatorDelegationTarget,
  resolveCoordinatorModels,
  resolveCoordinatorReviewTarget,
  resolveCoordinatorRoleTemplate,
  resolveCoordinatorRoleTemplates,
  resolveEffectiveCoordinatorChildRuntimeMode,
  type CoordinatorResolutionSettingsSlice,
} from "./coordinator.ts";
import { applyServerSettingsPatch } from "./serverSettings.ts";

function makeModel(
  slug: string,
  overrides: Partial<ServerProviderModel> = {},
): ServerProviderModel {
  return {
    slug,
    name: slug,
    isCustom: false,
    capabilities: null,
    ...overrides,
  };
}

function makeProvider(
  instanceId: string,
  models: ReadonlyArray<ServerProviderModel>,
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    driver: ProviderDriverKind.make("codex"),
    instanceId: ProviderInstanceId.make(instanceId),
    displayName: instanceId,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-21T00:00:00.000Z",
    models,
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

function settingsWith(overrides: Partial<ServerSettings>): ServerSettings {
  return {
    ...DEFAULT_SERVER_SETTINGS,
    ...overrides,
  };
}

describe("coordinator role template settings & lookup", () => {
  it("merges, overrides, deletes, and preserves built-in default templates via applyServerSettingsPatch", () => {
    const customId = CoordinatorRoleTemplateId.make("arch-lead");
    const patched = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      defaultCoordinatorRoleTemplateId: customId,
      coordinatorRoleTemplates: {
        [customId]: {
          name: "Architecture Lead",
          description: "Strict delegation",
          mode: "code",
          tierModels: { L0: null, L1: null, L2: null },
          preferDelegation: true,
          delegationStrategy: "tiered",
          instructions: "Keep L0 focused on planning.",
        },
      },
    });

    expect(hasCoordinatorRoleTemplate(patched, DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID)).toBe(true);
    expect(hasCoordinatorRoleTemplate(patched, GENERAL_BATCH_COORDINATOR_ROLE_TEMPLATE_ID)).toBe(
      true,
    );
    expect(hasCoordinatorRoleTemplate(patched, customId)).toBe(true);
    expect(hasCoordinatorRoleTemplate(patched, CoordinatorRoleTemplateId.make("missing-tpl"))).toBe(
      false,
    );
    expect(patched.defaultCoordinatorRoleTemplateId).toBe(customId);

    const templates = resolveCoordinatorRoleTemplates(patched);
    expect(templates.map((t) => t.id)).toEqual([
      DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      GENERAL_BATCH_COORDINATOR_ROLE_TEMPLATE_ID,
      customId,
    ]);
    expect(templates[0]?.builtIn).toBe(true);
    expect(templates[0]?.mode).toBe("code");
    expect(templates[1]?.builtIn).toBe(true);
    expect(templates[1]?.mode).toBe("general");
    expect(templates[2]?.builtIn).toBe(false);

    // Setting defaultCoordinatorRoleTemplateId to the built-in general-batch preset is preserved.
    const generalDefault = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      defaultCoordinatorRoleTemplateId: GENERAL_BATCH_COORDINATOR_ROLE_TEMPLATE_ID,
    });
    expect(generalDefault.defaultCoordinatorRoleTemplateId).toBe(
      GENERAL_BATCH_COORDINATOR_ROLE_TEMPLATE_ID,
    );

    // Deleting the active default custom template resets defaultCoordinatorRoleTemplateId to "default".
    const afterDelete = applyServerSettingsPatch(patched, {
      coordinatorRoleTemplates: {
        [customId]: null,
      },
    });
    expect(hasCoordinatorRoleTemplate(afterDelete, customId)).toBe(false);
    expect(afterDelete.defaultCoordinatorRoleTemplateId).toBe(DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID);
  });

  it("falls back gracefully when resolving a deleted custom template id", () => {
    const deletedId = CoordinatorRoleTemplateId.make("deleted-template");
    const lookup = resolveCoordinatorRoleTemplate(DEFAULT_SERVER_SETTINGS, deletedId);
    expect(lookup.template.id).toBe(DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID);
    expect(lookup.requestedTemplateId).toBe(deletedId);
    expect(lookup.templateFallbackUsed).toBe(true);
    expect(lookup.templateFallbackReason).toContain("deleted-template");
  });
});

describe("resolveCoordinatorModels", () => {
  it("deterministically follows the current coordinating thread model when tiers are unpinned", () => {
    const providerA = makeProvider("provider-alpha", [
      makeModel("alpha-top", { name: "Alpha Pro" }),
      makeModel("alpha-balanced", { name: "Alpha Balanced" }),
      makeModel("alpha-lite", { name: "Alpha Fast Mini" }),
    ]);

    const resolved = resolveCoordinatorModels({
      settings: DEFAULT_SERVER_SETTINGS,
      providers: [providerA],
      projectId: null,
      rootModelSelection: {
        instanceId: ProviderInstanceId.make("provider-alpha"),
        model: "alpha-balanced",
      },
    });

    expect(resolved.templateFallbackUsed).toBe(false);
    expect(resolved.tiers.L0).toMatchObject({
      source: "root_thread",
      fallbackUsed: false,
      modelSelection: { instanceId: "provider-alpha", model: "alpha-balanced" },
    });
    expect(resolved.tiers.L1).toMatchObject({
      source: "root_thread",
      fallbackUsed: false,
      modelSelection: { instanceId: "provider-alpha", model: "alpha-balanced" },
    });
    expect(resolved.tiers.L2).toMatchObject({
      source: "root_thread",
      fallbackUsed: false,
      modelSelection: { instanceId: "provider-alpha", model: "alpha-balanced" },
    });
  });

  it("falls back to the first visible provider model when no rootModelSelection is supplied", () => {
    const provider = makeProvider("duo-provider", [
      makeModel("duo-first"),
      makeModel("duo-second"),
    ]);
    const resolved = resolveCoordinatorModels({
      settings: DEFAULT_SERVER_SETTINGS,
      providers: [provider],
      projectId: null,
    });
    expect(resolved.tiers.L0).toMatchObject({
      source: "root_thread",
      modelSelection: { instanceId: "duo-provider", model: "duo-first" },
    });
    expect(resolved.tiers.L1.modelSelection?.model).toBe("duo-first");
    expect(resolved.tiers.L2.modelSelection?.model).toBe("duo-first");
  });

  it("supports cross-provider pinned template models, aliases, and option descriptor filtering", () => {
    const providerA = makeProvider("provider-a", [
      makeModel("a-architect", {
        aliases: ["a-arch-alias"],
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Effort",
              type: "select",
              options: [
                { id: "medium", label: "Medium" },
                { id: "high", label: "High" },
              ],
            },
          ],
        },
      }),
    ]);
    const providerB = makeProvider("provider-b", [makeModel("b-builder"), makeModel("b-quick")]);

    const customId = CoordinatorRoleTemplateId.make("cross-provider");
    const settings = settingsWith({
      coordinatorRoleTemplates: {
        [customId]: {
          name: "Cross Provider",
          description: "",
          mode: "code",
          tierModels: {
            L0: {
              instanceId: ProviderInstanceId.make("provider-a"),
              model: "a-arch-alias",
              options: [
                { id: "effort", value: "high" },
                { id: "unknown-option", value: "nope" },
              ],
            },
            L1: {
              instanceId: ProviderInstanceId.make("provider-b"),
              model: "b-builder",
            },
            L2: {
              instanceId: ProviderInstanceId.make("provider-b"),
              model: "b-quick",
            },
          },
          preferDelegation: true,
          delegationStrategy: "tiered",
          instructions: "",
        },
      },
    });

    const resolved = resolveCoordinatorModels({
      settings,
      providers: [providerA, providerB],
      projectId: null,
      templateId: customId,
    });

    expect(resolved.tiers.L0).toMatchObject({
      source: "template_configured",
      fallbackUsed: false,
      modelSelection: {
        instanceId: "provider-a",
        model: "a-architect",
        options: [{ id: "effort", value: "high" }],
      },
    });
    expect(resolved.tiers.L1).toMatchObject({
      source: "template_configured",
      fallbackUsed: false,
      modelSelection: { instanceId: "provider-b", model: "b-builder" },
    });
    expect(resolved.tiers.L2).toMatchObject({
      source: "template_configured",
      fallbackUsed: false,
      modelSelection: { instanceId: "provider-b", model: "b-quick" },
    });
  });

  it("marks pinned tiers unavailable with explicit reasons instead of silently substituting another model", () => {
    const projectId = ProjectId.make("project:alpha");
    const disabledProvider = makeProvider("provider-disabled", [makeModel("m-disabled")], {
      enabled: false,
    });
    const unauthProvider = makeProvider("provider-unauth", [makeModel("m-unauth")], {
      auth: { status: "unauthenticated" },
    });
    const projectDisabledProvider = makeProvider("provider-proj-off", [makeModel("m-proj-off")]);
    const liveProvider = makeProvider("provider-live", [
      makeModel("live-top"),
      makeModel("live-mid"),
      makeModel("live-mini"),
    ]);

    const tplId = CoordinatorRoleTemplateId.make("unavailable-pin-test");
    const settings = settingsWith({
      projectSettingsOverrides: {
        [projectId]: {
          providerInstances: {
            [ProviderInstanceId.make("provider-proj-off")]: { enabled: false },
          },
        },
      },
      coordinatorRoleTemplates: {
        [tplId]: {
          name: "Unavailable Pin Test",
          description: "",
          mode: "code",
          tierModels: {
            L0: { instanceId: ProviderInstanceId.make("provider-disabled"), model: "m-disabled" },
            L1: { instanceId: ProviderInstanceId.make("provider-unauth"), model: "m-unauth" },
            L2: {
              instanceId: ProviderInstanceId.make("provider-proj-off"),
              model: "m-proj-off",
            },
          },
          preferDelegation: true,
          delegationStrategy: "tiered",
          instructions: "",
        },
      },
    });

    const resolved = resolveCoordinatorModels({
      settings,
      providers: [disabledProvider, unauthProvider, projectDisabledProvider, liveProvider],
      projectId,
      templateId: tplId,
      rootModelSelection: {
        instanceId: ProviderInstanceId.make("provider-live"),
        model: "live-top",
      },
    });

    expect(resolved.tiers.L0).toMatchObject({
      source: "unavailable",
      fallbackUsed: false,
      modelSelection: null,
    });
    expect(resolved.tiers.L0.fallbackReason).toContain("disabled");

    expect(resolved.tiers.L1).toMatchObject({
      source: "unavailable",
      fallbackUsed: false,
      modelSelection: null,
    });
    expect(resolved.tiers.L1.fallbackReason).toContain("not authenticated");

    expect(resolved.tiers.L2).toMatchObject({
      source: "unavailable",
      fallbackUsed: false,
      modelSelection: null,
    });
    expect(resolved.tiers.L2.fallbackReason).toContain("disabled for this project");
  });

  it("supports callerTier='L1' where unpinned L2 follows B's model and pinned L2 honors template", () => {
    const providerA = makeProvider("provider-a", [makeModel("a-cheap"), makeModel("a-lead")]);
    const providerB = makeProvider("provider-b", [makeModel("b-expensive")]);
    const tplId = CoordinatorRoleTemplateId.make("drama-batch");
    const settings = settingsWith({
      coordinatorRoleTemplates: {
        [tplId]: {
          name: "Drama Batch",
          description: "",
          mode: "general",
          tierModels: {
            L0: null,
            L1: null,
            L2: { instanceId: ProviderInstanceId.make("provider-b"), model: "b-expensive" },
          },
          preferDelegation: true,
          delegationStrategy: "tiered",
          instructions: "",
        },
      },
    });

    const pinnedL2 = resolveCoordinatorModels({
      settings,
      providers: [providerA, providerB],
      projectId: null,
      templateId: tplId,
      callerTier: "L1",
      rootModelSelection: {
        instanceId: ProviderInstanceId.make("provider-a"),
        model: "a-cheap",
      },
    });

    expect(pinnedL2.template.mode).toBe("general");
    expect(pinnedL2.tiers.L1).toMatchObject({
      source: "root_thread",
      modelSelection: { instanceId: "provider-a", model: "a-cheap" },
    });
    expect(pinnedL2.tiers.L2).toMatchObject({
      source: "template_configured",
      modelSelection: { instanceId: "provider-b", model: "b-expensive" },
    });

    const unpinnedL2 = resolveCoordinatorModels({
      settings: DEFAULT_SERVER_SETTINGS,
      providers: [providerA, providerB],
      projectId: null,
      templateId: GENERAL_BATCH_COORDINATOR_ROLE_TEMPLATE_ID,
      callerTier: "L1",
      rootModelSelection: {
        instanceId: ProviderInstanceId.make("provider-a"),
        model: "a-lead",
      },
    });

    expect(unpinnedL2.template.mode).toBe("general");
    expect(unpinnedL2.tiers.L2).toMatchObject({
      source: "root_thread",
      modelSelection: { instanceId: "provider-a", model: "a-lead" },
    });
  });

  it("returns unavailable tiers gracefully when no usable provider or model is available", () => {
    const unavailableProvider = makeProvider("provider-err", [makeModel("err-model")], {
      status: "error",
      message: "CLI missing",
    });

    const resolved = resolveCoordinatorModels({
      settings: DEFAULT_SERVER_SETTINGS,
      providers: [unavailableProvider],
      projectId: null,
    });

    expect(resolved.tiers.L0).toMatchObject({
      source: "unavailable",
      modelSelection: null,
      fallbackUsed: false,
    });
    expect(resolved.tiers.L0.fallbackReason).toContain("No enabled and available");
    expect(resolved.tiers.L1.source).toBe("unavailable");
    expect(resolved.tiers.L2.source).toBe("unavailable");
  });

  it("applies per-thread tierModelOverrides above template pins, supports explicit null follow-current, and reports unavailable overrides without silent swap", () => {
    const providerA = makeProvider("provider-a", [
      makeModel("a-root"),
      makeModel("a-lead"),
      makeModel("a-fast"),
    ]);
    const providerB = makeProvider("provider-b", [makeModel("b-specialist")]);
    const tplId = CoordinatorRoleTemplateId.make("pinned-both");
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      coordinatorRoleTemplates: {
        [tplId]: {
          name: "Pinned Both",
          description: "",
          mode: "code",
          tierModels: {
            L0: null,
            L1: { instanceId: ProviderInstanceId.make("provider-a"), model: "a-lead" },
            L2: { instanceId: ProviderInstanceId.make("provider-b"), model: "b-specialist" },
          },
          preferDelegation: true,
          delegationStrategy: "tiered",
          instructions: "",
        },
      },
    };

    // Override L1 back to follow-current (null) and pin L2 to a different available model.
    const overridden = resolveCoordinatorModels({
      settings,
      providers: [providerA, providerB],
      projectId: null,
      templateId: tplId,
      tierModelOverrides: {
        L1: null,
        L2: { instanceId: ProviderInstanceId.make("provider-a"), model: "a-fast" },
      },
      rootModelSelection: {
        instanceId: ProviderInstanceId.make("provider-a"),
        model: "a-root",
      },
    });

    expect(overridden.tiers.L0).toMatchObject({
      source: "root_thread",
      modelSelection: { instanceId: "provider-a", model: "a-root" },
    });
    expect(overridden.tiers.L1).toMatchObject({
      source: "root_thread",
      modelSelection: { instanceId: "provider-a", model: "a-root" },
      configuredModelSelection: null,
    });
    expect(overridden.tiers.L2).toMatchObject({
      source: "thread_override",
      modelSelection: { instanceId: "provider-a", model: "a-fast" },
      configuredModelSelection: { instanceId: "provider-a", model: "a-fast" },
      fallbackUsed: false,
    });

    // Unavailable thread override must report unavailable (no silent swap).
    const unavailableOverride = resolveCoordinatorModels({
      settings,
      providers: [providerA, providerB],
      projectId: null,
      templateId: tplId,
      tierModelOverrides: {
        L2: { instanceId: ProviderInstanceId.make("provider-b"), model: "removed-model" },
      },
      rootModelSelection: {
        instanceId: ProviderInstanceId.make("provider-a"),
        model: "a-root",
      },
    });
    expect(unavailableOverride.tiers.L1.source).toBe("template_configured");
    expect(unavailableOverride.tiers.L2).toMatchObject({
      source: "unavailable",
      modelSelection: null,
      fallbackUsed: false,
    });
    expect(unavailableOverride.tiers.L2.fallbackReason).toContain("removed-model");

    // L1 sub-coordinator respects its own L2 thread override while keeping L1 on its own thread model.
    const l1WithL2Override = resolveCoordinatorModels({
      settings: DEFAULT_SERVER_SETTINGS,
      providers: [providerA, providerB],
      projectId: null,
      templateId: GENERAL_BATCH_COORDINATOR_ROLE_TEMPLATE_ID,
      callerTier: "L1",
      tierModelOverrides: {
        L1: { instanceId: ProviderInstanceId.make("provider-a"), model: "a-fast" },
        L2: { instanceId: ProviderInstanceId.make("provider-b"), model: "b-specialist" },
      },
      rootModelSelection: {
        instanceId: ProviderInstanceId.make("provider-a"),
        model: "a-lead",
      },
    });
    expect(l1WithL2Override.tiers.L1).toMatchObject({
      source: "root_thread",
      modelSelection: { instanceId: "provider-a", model: "a-lead" },
    });
    expect(l1WithL2Override.tiers.L2).toMatchObject({
      source: "thread_override",
      modelSelection: { instanceId: "provider-b", model: "b-specialist" },
    });
  });
});

describe("legacy coordinator mode compatibility & panel-aligned delegation target resolution (1.1 & 1.2)", () => {
  const providerA = makeProvider("provider-a", [
    makeModel("a-premium"),
    makeModel("a-standard"),
    makeModel("a-economy-mini"),
  ]);
  const providerB = makeProvider("provider-b", [makeModel("b-economy"), makeModel("b-reviewer")]);

  const pinnedTplId = CoordinatorRoleTemplateId.make("pinned-econ");
  const settingsWithPinned = settingsWith({
    coordinatorRoleTemplates: {
      [pinnedTplId]: {
        name: "Pinned Economy",
        description: "",
        mode: "code",
        tierModels: {
          L0: null,
          L1: null,
          L2: { instanceId: ProviderInstanceId.make("provider-b"), model: "b-economy" },
        },
        preferDelegation: true,
        delegationStrategy: "tiered",
        instructions: "",
      },
    },
    coordinatorModelProfiles: {
      "provider-b:b-reviewer": {
        providerInstanceId: ProviderInstanceId.make("provider-b"),
        model: "b-reviewer",
        tierClass: "premium",
        allowedRoles: ["review_only"],
        reviewOnly: true,
        billingMode: "subscription",
      },
    },
    textGenerators: {
      [ProviderInstanceId.make("text-reviewer")]: {
        kind: "openaiCompatible",
        baseUrl: "https://review.example/v1",
        apiKey: "",
        label: "Text Reviewer",
        enabled: true,
      },
    } as ServerSettings["textGenerators"],
    coordinatorReviewDefaults: {
      planReview: "single_turn",
      deliveryReview: "deep",
      singleTurnModelSelection: {
        instanceId: ProviderInstanceId.make("text-reviewer"),
        model: "review-mini",
      },
      deepReviewModelSelection: {
        instanceId: ProviderInstanceId.make("provider-b"),
        model: "b-reviewer",
      },
    },
  });

  const rootPremium = {
    instanceId: ProviderInstanceId.make("provider-a"),
    model: "a-premium",
  };

  it("1.1: decodes and resolves all four legacy ThreadCoordinatorMode shapes without forcing auto strategy", () => {
    const decodeMode = Schema.decodeUnknownSync(ThreadCoordinatorMode);

    // 1) Closed legacy record -> normal chat ("off")
    const legacyOff = decodeMode({ enabled: false, templateId: "default" });
    expect(isLegacyThreadCoordinatorMode(legacyOff)).toBe(false);
    expect(resolveThreadCoordinatorStrategy(legacyOff)).toBe("off");

    // 2) Enabled legacy template record without strategy -> stays "legacy"
    const legacyTemplate = decodeMode({ enabled: true, templateId: pinnedTplId });
    expect(isLegacyThreadCoordinatorMode(legacyTemplate)).toBe(true);
    expect(resolveThreadCoordinatorStrategy(legacyTemplate)).toBe("legacy");

    // 3) Legacy explicit follow-current override (L1: null)
    const legacyFollow = decodeMode({
      enabled: true,
      templateId: pinnedTplId,
      tierModelOverrides: { L1: null },
    });
    expect(isLegacyThreadCoordinatorMode(legacyFollow)).toBe(true);
    const followResolved = resolveCoordinatorDelegationTarget({
      coordinatorMode: legacyFollow,
      settings: settingsWithPinned,
      providers: [providerA, providerB],
      projectId: null,
      rootModelSelection: rootPremium,
      callerTier: "L0",
    });
    expect(followResolved).toMatchObject({
      ok: true,
      mode: "coordinator_resolved",
      targetTier: "L1",
      modelSelection: rootPremium,
      expectedSource: "follow_current",
    });

    // 4) Legacy pinned model record (L2 override)
    const legacyPinned = decodeMode({
      enabled: true,
      templateId: "default",
      tierModelOverrides: {
        L2: { instanceId: ProviderInstanceId.make("provider-a"), model: "a-economy-mini" },
      },
    });
    expect(isLegacyThreadCoordinatorMode(legacyPinned)).toBe(true);
    const pinnedResolved = resolveCoordinatorDelegationTarget({
      coordinatorMode: legacyPinned,
      settings: settingsWithPinned,
      providers: [providerA, providerB],
      projectId: null,
      rootModelSelection: rootPremium,
      callerTier: "L0",
    });
    expect(pinnedResolved).toMatchObject({
      ok: true,
      mode: "coordinator_resolved",
      targetTier: "L2",
      modelSelection: { instanceId: "provider-a", model: "a-economy-mini" },
      expectedSource: "thread_override",
    });
  });

  it("1.2: resolves omitted targets to pinned economy tier, fails loudly when unavailable, and isolates review-only connections", () => {
    const autoPinnedMode: ThreadCoordinatorMode = {
      enabled: true,
      templateId: pinnedTplId,
      strategy: "auto",
    };

    // Omitted target with pinned economy L2 resolves to L2 (never inherits expensive L0 parent).
    const economyResolved = resolveCoordinatorDelegationTarget({
      coordinatorMode: autoPinnedMode,
      settings: settingsWithPinned,
      providers: [providerA, providerB],
      projectId: null,
      rootModelSelection: rootPremium,
      callerTier: "L0",
    });
    expect(economyResolved).toMatchObject({
      ok: true,
      mode: "coordinator_resolved",
      targetTier: "L2",
      modelSelection: { instanceId: "provider-b", model: "b-economy" },
      expectedSource: "template_configured",
    });

    // When pinned target provider is unavailable, fail loudly with reason (no silent fallback to L0).
    const unavailableResult = resolveCoordinatorDelegationTarget({
      coordinatorMode: autoPinnedMode,
      settings: settingsWithPinned,
      providers: [providerA],
      projectId: null,
      rootModelSelection: rootPremium,
      callerTier: "L0",
    });
    expect(unavailableResult.ok).toBe(false);
    if (!unavailableResult.ok) {
      expect(unavailableResult.targetTier).toBe("L2");
      expect(unavailableResult.expectedSource).toBe("template_configured");
      expect(unavailableResult.reason).toContain("provider-b");
    }

    // Single-turn review resolves strictly through the isolated text-only review resolver (never workspace delegation),
    // deep review resolves to the review-only provider, and routine execution rejects review-only.
    const singleTurnReviewTarget = resolveCoordinatorReviewTarget({
      method: "single_turn",
      coordinatorMode: autoPinnedMode,
      settings: settingsWithPinned,
      providers: [providerA, providerB],
      projectId: null,
      rootModelSelection: rootPremium,
    });
    expect(singleTurnReviewTarget).toMatchObject({
      ok: true,
      method: "single_turn",
      transportKind: "text_generator",
      resolvedBinding: { instanceId: "text-reviewer", model: "review-mini" },
    });

    const singleTurnDelegationBlocked = resolveCoordinatorDelegationTarget({
      coordinatorMode: autoPinnedMode,
      settings: settingsWithPinned,
      providers: [providerA, providerB],
      projectId: null,
      rootModelSelection: rootPremium,
      callerTier: "L0",
      role: "single_turn_review",
    });
    expect(singleTurnDelegationBlocked.ok).toBe(false);
    if (!singleTurnDelegationBlocked.ok) {
      expect(singleTurnDelegationBlocked.reason).toContain(
        "isolated single-pass review dispatcher",
      );
    }

    const deepReviewResolved = resolveCoordinatorDelegationTarget({
      coordinatorMode: autoPinnedMode,
      settings: settingsWithPinned,
      providers: [providerA, providerB],
      projectId: null,
      rootModelSelection: rootPremium,
      callerTier: "L0",
      role: "deep_review",
    });
    expect(deepReviewResolved).toMatchObject({
      ok: true,
      mode: "coordinator_resolved",
      targetTier: "review",
      modelSelection: { instanceId: "provider-b", model: "b-reviewer" },
      expectedSource: "review_only",
    });

    const routineOnReviewOnly = resolveCoordinatorDelegationTarget({
      coordinatorMode: {
        enabled: true,
        templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
        strategy: "auto",
        tierModelOverrides: {
          L2: { instanceId: ProviderInstanceId.make("provider-b"), model: "b-reviewer" },
        },
      },
      settings: settingsWithPinned,
      providers: [providerA, providerB],
      projectId: null,
      rootModelSelection: rootPremium,
      callerTier: "L0",
      role: "execution",
    });
    expect(routineOnReviewOnly.ok).toBe(false);
    if (!routineOnReviewOnly.ok) {
      expect(routineOnReviewOnly.reason).toContain("review-only");
    }
  });

  it("builds and merges ThreadCoordinatorMode from ergonomic MCP coordinator config", () => {
    const customTemplateId = CoordinatorRoleTemplateId.make("fable_5_2_resident_auto");
    const rootModel = {
      instanceId: ProviderInstanceId.make("fableAI"),
      model: "claude-fable-5-2",
    };
    const settings = {
      defaultCoordinatorRoleTemplateId: customTemplateId,
      coordinatorReviewDefaults: {
        planReview: "auto" as const,
        deliveryReview: "deep" as const,
      },
    };

    const enabledAuto = buildThreadCoordinatorModeFromConfig({
      config: { strategy: "auto", planReview: "single_turn" },
      rootModelSelection: rootModel,
      settings,
    });
    expect(enabledAuto).toMatchObject({
      enabled: true,
      strategy: "auto",
      templateId: customTemplateId,
      residentMainModelSelection: rootModel,
      source: "user_instruction",
      reviewSettings: {
        planReview: "single_turn",
        deliveryReview: "deep",
      },
    });

    // Review-only update on an ordinary (off) thread keeps coordinator mode off.
    const ordinaryReviewOnly = buildThreadCoordinatorModeFromConfig({
      config: { deliveryReview: "off", reviewScope: "task" },
      currentMode: null,
      rootModelSelection: rootModel,
      settings,
    });
    expect(ordinaryReviewOnly.enabled).toBe(false);
    expect(ordinaryReviewOnly.strategy).toBe("off");
    expect(ordinaryReviewOnly.reviewSettings).toMatchObject({
      planReview: "auto",
      deliveryReview: "off",
      scope: "task",
    });

    // Switching strategy during an active stage relay keeps the original residentMainModelSelection.
    const relayed = buildThreadCoordinatorModeFromConfig({
      config: { strategy: "model_relay" },
      currentMode: {
        ...enabledAuto,
        stageModelSelection: {
          instanceId: ProviderInstanceId.make("gemini_ultra"),
          model: "gemini-4-neon",
        },
      },
      rootModelSelection: {
        instanceId: ProviderInstanceId.make("gemini_ultra"),
        model: "gemini-4-neon",
      },
      settings,
    });
    expect(relayed.residentMainModelSelection).toEqual(rootModel);
    expect(relayed.strategy).toBe("model_relay");

    // Disabling forces strategy to "off".
    const disabled = buildThreadCoordinatorModeFromConfig({
      config: { enabled: false },
      currentMode: enabledAuto,
      rootModelSelection: rootModel,
      settings,
    });
    expect(disabled.enabled).toBe(false);
    expect(disabled.strategy).toBe("off");

    // Locale precedence: explicit config.preferredLocale > currentMode.preferredLocale > defaultLocale.
    const withDefaultLocale = buildThreadCoordinatorModeFromConfig({
      config: { strategy: "auto" },
      currentMode: null,
      rootModelSelection: rootModel,
      settings,
      defaultLocale: "zh-CN",
    });
    expect(withDefaultLocale.preferredLocale).toBe("zh-CN");

    const preservedLocale = buildThreadCoordinatorModeFromConfig({
      config: { strategy: "model_relay" },
      currentMode: withDefaultLocale,
      rootModelSelection: rootModel,
      settings,
      defaultLocale: "en-US",
    });
    expect(preservedLocale.preferredLocale).toBe("zh-CN");

    const overriddenLocale = buildThreadCoordinatorModeFromConfig({
      config: { strategy: "auto", preferredLocale: "ja-JP" },
      currentMode: withDefaultLocale,
      rootModelSelection: rootModel,
      settings,
      defaultLocale: "en-US",
    });
    expect(overriddenLocale.preferredLocale).toBe("ja-JP");
  });

  it("identifies pay-as-you-go/premium main models and renders compact anti-fragmentation rules", () => {
    expect(isPayAsYouGoOrPremiumMainModel(undefined)).toBe(false);
    expect(
      isPayAsYouGoOrPremiumMainModel({ billingMode: "subscription", tierClass: "standard" }),
    ).toBe(false);
    expect(
      isPayAsYouGoOrPremiumMainModel({ billingMode: "subscription", tierClass: "economy" }),
    ).toBe(false);
    expect(
      isPayAsYouGoOrPremiumMainModel({ billingMode: "pay_as_you_go", tierClass: "standard" }),
    ).toBe(true);
    expect(
      isPayAsYouGoOrPremiumMainModel({ billingMode: "subscription", tierClass: "premium" }),
    ).toBe(true);
    expect(isPayAsYouGoOrPremiumMainModel({ billingMode: "pay_as_you_go" })).toBe(true);

    const codeRules = buildPayAsYouGoAntiFragmentationRules("code").join("\n");
    expect(codeRules).toContain("1 L2 recon subtask");
    expect(codeRules).toContain("<=1500 chars");
    expect(codeRules).toContain("<=80 lines");
    expect(codeRules).toContain("parallel");
    expect(codeRules).toContain("No L0 ops loops");
    expect(codeRules).toContain("git merges");
    expect(codeRules).toContain("CI polling");
    expect(new TextEncoder().encode(codeRules).length).toBeLessThan(900);

    const generalRules = buildPayAsYouGoAntiFragmentationRules("general").join("\n");
    expect(generalRules).toContain("1 L2 recon subtask");
    expect(generalRules).toContain("<=1500 chars");
    expect(generalRules).toContain("<=80 lines");
    expect(generalRules).toContain("No L0 ops loops");
    expect(generalRules).not.toContain("test ");
    expect(generalRules).not.toContain("worktree");
  });

  it("guards omit-target delegation from inheriting a pay-as-you-go parent model when a subscription execute profile is available", () => {
    const fableId = ProviderInstanceId.make("claudeAgent_fable");
    const subEcoId = ProviderInstanceId.make("antigravity_sub");
    const subStdId = ProviderInstanceId.make("codex_sub");
    const reviewOnlyId = ProviderInstanceId.make("review_sub");
    const fableProvider = makeProvider(fableId, [
      makeModel("claude-fable-5-2", { name: "Claude Fable 5.2" }),
    ]);
    const subEcoProvider = makeProvider(subEcoId, [
      makeModel("gemini-eco", { name: "Gemini Eco" }),
    ]);
    const subStdProvider = makeProvider(subStdId, [makeModel("gpt-std", { name: "GPT Std" })]);
    const reviewOnlyProvider = makeProvider(reviewOnlyId, [
      makeModel("review-eco", { name: "Review Eco" }),
    ]);

    const baseSettings: CoordinatorResolutionSettingsSlice = {
      ...DEFAULT_SERVER_SETTINGS,
      coordinatorModelProfiles: {
        "claudeAgent_fable:claude-fable-5-2": {
          providerInstanceId: fableId,
          model: "claude-fable-5-2",
          tierClass: "premium",
          allowedRoles: ["plan", "execute"],
          reviewOnly: false,
          billingMode: "pay_as_you_go",
        },
        "codex_sub:gpt-std": {
          providerInstanceId: subStdId,
          model: "gpt-std",
          tierClass: "standard",
          allowedRoles: ["execute"],
          reviewOnly: false,
          billingMode: "subscription",
        },
        "antigravity_sub:gemini-eco": {
          providerInstanceId: subEcoId,
          model: "gemini-eco",
          tierClass: "economy",
          allowedRoles: ["execute"],
          reviewOnly: false,
          billingMode: "subscription",
        },
        "review_sub:review-eco": {
          providerInstanceId: reviewOnlyId,
          model: "review-eco",
          tierClass: "economy",
          allowedRoles: ["execute", "review"],
          reviewOnly: true,
          billingMode: "subscription",
        },
      },
    };
    const defaultMode: ThreadCoordinatorMode = {
      enabled: true,
      templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      strategy: "auto",
    };

    // Prefers economy subscription execute profile over standard, ignoring reviewOnly.
    const guardedEco = resolveCoordinatorDelegationTarget({
      coordinatorMode: defaultMode,
      settings: baseSettings,
      providers: [fableProvider, subStdProvider, subEcoProvider, reviewOnlyProvider],
      projectId: null,
      rootModelSelection: { instanceId: fableId, model: "claude-fable-5-2" },
      callerTier: "L0",
      orchestrationCapableInstanceIds: new Set([fableId, subEcoId, subStdId, reviewOnlyId]),
    });
    expect(guardedEco).toMatchObject({
      ok: true,
      mode: "coordinator_resolved",
      targetTier: "L1",
      modelSelection: { instanceId: subEcoId, model: "gemini-eco" },
      expectedTarget: { instanceId: subEcoId, model: "gemini-eco" },
      expectedSource: "follow_current",
      fallbackUsed: true,
    });
    if (guardedEco.ok && guardedEco.mode === "coordinator_resolved") {
      expect(guardedEco.fallbackReason).toContain("pay-as-you-go");
      expect(guardedEco.resolvedConfig.tiers.L1.source).toBe("fallback_available");
      expect(guardedEco.resolvedConfig.tiers.L1.fallbackUsed).toBe(true);
    }

    // Falls back to standard subscription execute profile when economy provider is not orchestration-capable.
    const guardedStd = resolveCoordinatorDelegationTarget({
      coordinatorMode: defaultMode,
      settings: baseSettings,
      providers: [fableProvider, subStdProvider, subEcoProvider, reviewOnlyProvider],
      projectId: null,
      rootModelSelection: { instanceId: fableId, model: "claude-fable-5-2" },
      callerTier: "L0",
      orchestrationCapableInstanceIds: new Set([fableId, subStdId, reviewOnlyId]),
    });
    expect(guardedStd).toMatchObject({
      ok: true,
      mode: "coordinator_resolved",
      modelSelection: { instanceId: subStdId, model: "gpt-std" },
      fallbackUsed: true,
    });

    // When no eligible subscription execute profile is available, inherits root model safely.
    const noFallback = resolveCoordinatorDelegationTarget({
      coordinatorMode: defaultMode,
      settings: baseSettings,
      providers: [fableProvider, reviewOnlyProvider],
      projectId: null,
      rootModelSelection: { instanceId: fableId, model: "claude-fable-5-2" },
      callerTier: "L0",
      orchestrationCapableInstanceIds: new Set([fableId, reviewOnlyId]),
    });
    expect(noFallback).toMatchObject({
      ok: true,
      mode: "coordinator_resolved",
      modelSelection: { instanceId: fableId, model: "claude-fable-5-2" },
      fallbackUsed: false,
    });

    // Subscription parents do not trigger the pay_as_you_go guard.
    const subscriptionParent = resolveCoordinatorDelegationTarget({
      coordinatorMode: defaultMode,
      settings: baseSettings,
      providers: [fableProvider, subStdProvider, subEcoProvider],
      projectId: null,
      rootModelSelection: { instanceId: subStdId, model: "gpt-std" },
      callerTier: "L0",
      orchestrationCapableInstanceIds: new Set([fableId, subEcoId, subStdId]),
    });
    expect(subscriptionParent).toMatchObject({
      ok: true,
      mode: "coordinator_resolved",
      modelSelection: { instanceId: subStdId, model: "gpt-std" },
      fallbackUsed: false,
    });
  });
});

describe("auto routing guardrail (advisory auto-route nudge)", () => {
  it("counts recon read items across searches and read-family tools", () => {
    expect(
      countReconReadItems([
        { type: "file_search" },
        { type: "web_search" },
        { type: "dynamic_tool", toolName: "read" },
        { type: "dynamic_tool", toolName: "mcp__cobyte__cobyte_thread_read" },
        { type: "dynamic_tool", toolName: "Bash" },
        { type: "dynamic_tool", toolName: "task_status" },
        { type: "file_change" },
      ]),
    ).toBe(5);
    // null tool names and unknown tools never count.
    expect(countReconReadItems([{ type: "dynamic_tool", toolName: null }])).toBe(0);
    expect(countReconReadItems([{ type: "dynamic_tool", toolName: "Edit" }])).toBe(0);
  });

  it("reads output tokens from complete turn usage, falling back to provider-reported", () => {
    expect(
      turnOutputTokens({
        turnTokenUsage: { usageStatus: "complete", outputTokens: 4200 },
        tokenUsage: { outputTokens: 999 },
      }),
    ).toBe(4200);
    expect(
      turnOutputTokens({
        turnTokenUsage: { usageStatus: "partial" },
        tokenUsage: { outputTokens: 13_000 },
      }),
    ).toBe(13_000);
    expect(turnOutputTokens({})).toBe(0);
  });

  it("advises background_split only for heavy direct turns in auto mode", () => {
    const base = {
      strategy: "auto" as const,
      activeRoute: "direct" as const,
      explicitDirectOverride: false,
      reconReads: 0,
      outputTokens: 0,
    };
    expect(evaluateAutoRoutingGuardrail(base)).toBeNull();
    expect(evaluateAutoRoutingGuardrail({ ...base, reconReads: 3 })).toMatchInlineSnapshot(
      `"- Advisory: this turn is already heavy in direct mode (3 recon reads, 0k output tokens). Consider \`background_split\` via \`delegate_task\` for the remaining work instead of continuing directly."`,
    );
    expect(
      evaluateAutoRoutingGuardrail({ ...base, reconReads: 2, outputTokens: 12_000 }),
    ).toContain("12k output tokens");
    // Explicit user overrides and non-auto strategies are silent.
    expect(
      evaluateAutoRoutingGuardrail({ ...base, reconReads: 9, explicitDirectOverride: true }),
    ).toBeNull();
    expect(
      evaluateAutoRoutingGuardrail({ ...base, reconReads: 9, strategy: "model_relay" }),
    ).toBeNull();
    expect(
      evaluateAutoRoutingGuardrail({ ...base, reconReads: 9, activeRoute: "model_relay" }),
    ).toBeNull();
    // Custom thresholds stay honored.
    expect(
      evaluateAutoRoutingGuardrail({ ...base, reconReads: 1, reconReadThreshold: 1 }),
    ).toContain("1 recon reads");
    // Direct shell/edit execution ops count toward the guardrail budget too.
    expect(
      countDirectExecutionOps([
        { type: "command_execution" },
        { type: "file_change" },
        { type: "file_search" },
      ]),
    ).toBe(2);
    expect(
      evaluateAutoRoutingGuardrail({ ...base, reconReads: 1, directExecutionOps: 2 }),
    ).toContain("2 direct shell/edit ops");
    // Pay-as-you-go / premium L0 tightens the threshold to 2 direct tool ops with a firm stop directive.
    expect(
      evaluateAutoRoutingGuardrail({
        ...base,
        reconReads: 1,
        directExecutionOps: 0,
        payAsYouGoOrPremiumMainModel: true,
      }),
    ).toBeNull();
    const paygStop = evaluateAutoRoutingGuardrail({
      ...base,
      reconReads: 1,
      directExecutionOps: 1,
      payAsYouGoOrPremiumMainModel: true,
    });
    expect(paygStop).toContain("STOP continuing in direct mode");
    expect(paygStop).toContain("1 recon reads, 1 direct shell/edit ops");
    // Newly created strategy="auto" threads omit activeRoute and default to direct.
    expect(
      evaluateAutoRoutingGuardrail({
        ...base,
        activeRoute: undefined,
        reconReads: 1,
        directExecutionOps: 1,
        payAsYouGoOrPremiumMainModel: true,
      }),
    ).toContain("STOP continuing in direct mode");
    expect(
      evaluateAutoRoutingGuardrail({
        ...base,
        activeRoute: null,
        reconReads: 3,
      }),
    ).toContain("3 recon reads");
  });

  it("suppresses repeated advisories until reads increase, direct ops increase, or tokens reach 150% rounded up", () => {
    const state = {
      runId: RunId.make("run:advisory"),
      reconReads: 3,
      directExecutionOps: 1,
      outputTokens: 12_001,
      emittedAt: DateTime.makeUnsafe("2026-10-01T12:00:00.000Z"),
    };
    expect(shouldSuppressAutoRoutingAdvisory(undefined, 3, 12_001)).toBe(false);
    expect(shouldSuppressAutoRoutingAdvisory(null, 3, 12_001)).toBe(false);
    expect(shouldSuppressAutoRoutingAdvisory(state, 3, 12_001, 1)).toBe(true);
    expect(shouldSuppressAutoRoutingAdvisory(state, 3, 18_001, 1)).toBe(true);
    expect(shouldSuppressAutoRoutingAdvisory(state, 3, 18_002, 1)).toBe(false);
    expect(shouldSuppressAutoRoutingAdvisory(state, 4, 12_001, 1)).toBe(false);
    expect(shouldSuppressAutoRoutingAdvisory(state, 3, 12_001, 2)).toBe(false);
  });

  it("resolves and preserves coordinator childRuntimeMode across template lookup and config merges", () => {
    const templateId = CoordinatorRoleTemplateId.make("strict-template");
    const settings = settingsWith({
      coordinatorRoleTemplates: {
        [templateId]: {
          name: "Strict Template",
          description: "",
          mode: "code",
          tierModels: { L0: null, L1: null, L2: null },
          preferDelegation: true,
          delegationStrategy: "tiered",
          instructions: "",
          childRuntimeMode: "auto-accept-edits",
        },
      },
    });

    const lookup = resolveCoordinatorRoleTemplate(settings, templateId);
    expect(lookup.template.childRuntimeMode).toBe("auto-accept-edits");
    expect(
      resolveCoordinatorRoleTemplates(settings).find((entry) => entry.id === templateId)
        ?.childRuntimeMode,
    ).toBe("auto-accept-edits");

    // Thread override takes precedence over template, template over default "inherit".
    expect(
      resolveEffectiveCoordinatorChildRuntimeMode({
        coordinatorMode: { templateId, childRuntimeMode: "approval-required" },
        template: lookup.template,
      }),
    ).toBe("approval-required");
    expect(
      resolveEffectiveCoordinatorChildRuntimeMode({
        coordinatorMode: { templateId },
        template: lookup.template,
      }),
    ).toBe("auto-accept-edits");
    expect(
      resolveEffectiveCoordinatorChildRuntimeMode({
        coordinatorMode: { templateId },
        settings,
      }),
    ).toBe("auto-accept-edits");
    expect(
      resolveEffectiveCoordinatorChildRuntimeMode({
        coordinatorMode: { templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID },
        settings,
      }),
    ).toBe("inherit");

    // buildThreadCoordinatorModeFromConfig preserves and overrides childRuntimeMode.
    const initial = buildThreadCoordinatorModeFromConfig({
      config: { enabled: true, templateId, childRuntimeMode: "auto" },
      settings,
    });
    expect(initial.childRuntimeMode).toBe("auto");
    const preserved = buildThreadCoordinatorModeFromConfig({
      config: { strategy: "background_split" },
      currentMode: initial,
      settings,
    });
    expect(preserved.childRuntimeMode).toBe("auto");
    const updated = buildThreadCoordinatorModeFromConfig({
      config: { childRuntimeMode: "inherit" },
      currentMode: preserved,
      settings,
    });
    expect(updated.childRuntimeMode).toBe("inherit");
  });
});
