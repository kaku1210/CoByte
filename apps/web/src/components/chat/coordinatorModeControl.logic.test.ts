import {
  CoordinatorRoleTemplateId,
  DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  GENERAL_BATCH_COORDINATOR_ROLE_TEMPLATE_ID,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
  type ServerSettings,
  type ThreadCoordinatorMode,
} from "@cobyte/contracts";
import { createModelSelection } from "@cobyte/shared/model";
import { describe, expect, it } from "vite-plus/test";

import {
  buildCoordinatorApplyFallbackToL0Mode,
  buildCoordinatorChildRuntimeModeChangeMode,
  buildCoordinatorConditionalRoutesMode,
  buildCoordinatorFallbackModelMode,
  buildCoordinatorResidentModelUpdateMode,
  buildCoordinatorResetSessionMode,
  buildCoordinatorReviewSettingsMode,
  buildCoordinatorStrategyChangeMode,
  buildCoordinatorTemplateSwitchMode,
  buildCoordinatorTierModelSelection,
  buildCoordinatorTierOverrideMode,
  buildCoordinatorToggleMode,
  buildCoordinatorUnifiedReviewerModelMode,
  COORDINATOR_STRATEGIES,
  COORDINATOR_TIER_OPTION_FOLLOW,
  COORDINATOR_TIER_OPTION_TEMPLATE,
  coordinatorDelegationStrategyLabel,
  coordinatorDelegationStrategyShortLabel,
  coordinatorSceneModeLabel,
  coordinatorTierRoleLabel,
  coordinatorTierShortRoleLabel,
  coordinatorTierShortSourceLabel,
  coordinatorTierSourceLabel,
  decodeCoordinatorTierOption,
  encodeCoordinatorTierModelOption,
  formatCoordinatorModelSelectionLabel,
  formatCoordinatorModelShortName,
  isCollaborationModelPickerFrozen,
  isCoordinatorChildRuntimeModeAllowed,
  isThreadCoordinatorControlVisible,
  resolveCollaborationPinnedL0SyncTarget,
  resolveCoordinatorControlState,
  resolveCoordinatorControlTier,
  resolveCoordinatorModelEffortControl,
  resolveCoordinatorTemplateL0SyncTarget,
  updateModelSelectionEffort,
} from "./coordinatorModeControl.logic";

function makeProvider(input: {
  instanceId: string;
  displayName?: string;
  enabled?: boolean;
  models: ReadonlyArray<{ slug: string; name: string }>;
}): ServerProvider {
  const instanceId = ProviderInstanceId.make(input.instanceId);
  return {
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    displayName: input.displayName ?? input.instanceId,
    enabled: input.enabled ?? true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: input.models.map((model) => ({
      slug: model.slug,
      name: model.name,
      isCustom: false,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
  };
}

describe("resolveCoordinatorControlTier & isThreadCoordinatorControlVisible", () => {
  it("resolves L0 on draft and persistent root threads, and L1 on persistent direct L1 subtasks/subagents", () => {
    expect(resolveCoordinatorControlTier({ routeKind: "draft", thread: null })).toBe("L0");
    expect(isThreadCoordinatorControlVisible({ routeKind: "draft", thread: null })).toBe(true);

    expect(
      resolveCoordinatorControlTier({
        routeKind: "server",
        thread: {
          lineage: {
            rootThreadId: ThreadId.make("root-1"),
            parentThreadId: null,
            relationshipToParent: null,
          },
          delegatedFrom: null,
        },
      }),
    ).toBe("L0");

    expect(
      resolveCoordinatorControlTier({
        routeKind: "server",
        thread: {
          lineage: {
            rootThreadId: ThreadId.make("root-1"),
            parentThreadId: ThreadId.make("root-1"),
            relationshipToParent: "subtask",
          },
          delegatedFrom: null,
        },
      }),
    ).toBe("L1");

    expect(
      resolveCoordinatorControlTier({
        routeKind: "server",
        thread: {
          lineage: {
            rootThreadId: ThreadId.make("root-1"),
            parentThreadId: ThreadId.make("root-1"),
            relationshipToParent: "subagent",
          },
          delegatedFrom: null,
        },
      }),
    ).toBe("L1");
  });

  it("hides on L2 subtasks, side chats, temporary threads, workflow steps, and remotely delegated threads", () => {
    expect(isThreadCoordinatorControlVisible({ routeKind: "server", thread: null })).toBe(false);
    expect(
      resolveCoordinatorControlTier({
        routeKind: "server",
        thread: {
          lineage: {
            rootThreadId: ThreadId.make("root-1"),
            parentThreadId: ThreadId.make("l1-child"),
            relationshipToParent: "subtask",
          },
          delegatedFrom: null,
        },
      }),
    ).toBeNull();
    expect(
      isThreadCoordinatorControlVisible({
        routeKind: "server",
        thread: {
          lineage: {
            rootThreadId: ThreadId.make("root-1"),
            parentThreadId: ThreadId.make("root-1"),
            relationshipToParent: "fork",
            sideChat: true,
          },
          delegatedFrom: null,
        },
      }),
    ).toBe(false);
    expect(
      isThreadCoordinatorControlVisible({
        routeKind: "server",
        thread: {
          lineage: {
            rootThreadId: ThreadId.make("root-1"),
            parentThreadId: null,
            relationshipToParent: null,
            temporary: true,
          },
          delegatedFrom: null,
        },
      }),
    ).toBe(false);
    expect(
      isThreadCoordinatorControlVisible({
        routeKind: "server",
        thread: {
          lineage: {
            rootThreadId: ThreadId.make("root-1"),
            parentThreadId: ThreadId.make("root-1"),
            relationshipToParent: "subtask",
            workflowStep: true,
          },
          delegatedFrom: null,
        },
      }),
    ).toBe(false);
    expect(
      isThreadCoordinatorControlVisible({
        routeKind: "server",
        thread: {
          lineage: {
            rootThreadId: ThreadId.make("root-1"),
            parentThreadId: null,
            relationshipToParent: null,
          },
          delegatedFrom: {
            environmentId: EnvironmentId.make("remote-env"),
            threadId: ThreadId.make("remote-root"),
            title: "Remote parent",
          },
        },
      }),
    ).toBe(false);
  });
});

describe("resolveCoordinatorControlState", () => {
  const providers: ReadonlyArray<ServerProvider> = [
    makeProvider({
      instanceId: "primary",
      displayName: "Primary Agent",
      models: [
        { slug: "vendor-flagship-pro", name: "Vendor Flagship Pro" },
        { slug: "vendor-balanced-standard", name: "Vendor Balanced Standard" },
        { slug: "vendor-fast-mini", name: "Vendor Fast Mini" },
      ],
    }),
  ];

  it("deterministically follows current thread model when template tiers are unpinned", () => {
    const rootSelection = createModelSelection(
      ProviderInstanceId.make("primary"),
      "vendor-flagship-pro",
    );
    const state = resolveCoordinatorControlState({
      coordinatorMode: {
        enabled: true,
        templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      },
      settings: DEFAULT_SERVER_SETTINGS,
      providers,
      projectId: null,
      rootModelSelection: rootSelection,
    });

    expect(state.enabled).toBe(true);
    expect(state.callerTier).toBe("L0");
    expect(state.visibleTiers).toEqual(["L0", "L1", "L2"]);
    expect(state.hasAnyFallback).toBe(false);
    expect(state.hasUnavailableTier).toBe(false);
    expect(state.resolved.tiers.L0.modelSelection?.model).toBe("vendor-flagship-pro");
    expect(state.resolved.tiers.L0.source).toBe("root_thread");
    expect(state.resolved.tiers.L1.modelSelection?.model).toBe("vendor-flagship-pro");
    expect(state.resolved.tiers.L1.source).toBe("root_thread");
    expect(state.resolved.tiers.L2.modelSelection?.model).toBe("vendor-flagship-pro");
    expect(state.resolved.tiers.L2.source).toBe("root_thread");
    expect(
      formatCoordinatorModelSelectionLabel(state.resolved.tiers.L1.modelSelection, providers),
    ).toBe("Primary Agent · Vendor Flagship Pro");
  });

  it("shows only L2 and inherits L0's template on first-time opt-in for callerTier='L1'", () => {
    const bModel = createModelSelection(
      ProviderInstanceId.make("primary"),
      "vendor-balanced-standard",
    );
    const settingsWithGeneralTemplate: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      coordinatorRoleTemplates: {
        [GENERAL_BATCH_COORDINATOR_ROLE_TEMPLATE_ID]: {
          name: "General Batch",
          description: "",
          mode: "general",
          preferDelegation: true,
          delegationStrategy: "tiered",
          instructions: "",
          tierModels: { L0: null, L1: null, L2: null },
        },
      },
    };
    const state = resolveCoordinatorControlState({
      coordinatorMode: null,
      settings: settingsWithGeneralTemplate,
      providers,
      projectId: null,
      rootModelSelection: bModel,
      callerTier: "L1",
      inheritedRootTemplateId: GENERAL_BATCH_COORDINATOR_ROLE_TEMPLATE_ID,
    });

    expect(state.enabled).toBe(false);
    expect(state.callerTier).toBe("L1");
    expect(state.visibleTiers).toEqual(["L2"]);
    expect(state.selectedTemplateId).toBe(GENERAL_BATCH_COORDINATOR_ROLE_TEMPLATE_ID);
    expect(state.resolved.template.mode).toBe("general");
    expect(state.resolved.tiers.L2.source).toBe("root_thread");
    expect(state.resolved.tiers.L2.modelSelection?.model).toBe("vendor-balanced-standard");
  });

  it("flags unavailable without silent model swap when a pinned tier model is missing", () => {
    const customId = CoordinatorRoleTemplateId.make("custom-ops");
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      coordinatorRoleTemplates: {
        [customId]: {
          name: "Custom Ops",
          description: "Test unavailable pin",
          mode: "code",
          preferDelegation: true,
          delegationStrategy: "tiered",
          instructions: "",
          tierModels: {
            L0: null,
            L1: createModelSelection(ProviderInstanceId.make("primary"), "removed-model-slug"),
            L2: null,
          },
        },
      },
    };
    const state = resolveCoordinatorControlState({
      coordinatorMode: { enabled: true, templateId: customId },
      settings,
      providers,
      projectId: null,
      rootModelSelection: null,
    });

    expect(state.hasUnavailableTier).toBe(true);
    expect(state.resolved.tiers.L1.fallbackUsed).toBe(false);
    expect(state.resolved.tiers.L1.modelSelection).toBeNull();
    expect(state.resolved.tiers.L1.source).toBe("unavailable");
    expect(state.resolved.tiers.L1.fallbackReason).toContain("removed-model-slug");
  });

  it("flags unavailable tiers when no providers are available and exposes simplified labels", () => {
    const state = resolveCoordinatorControlState({
      coordinatorMode: null,
      settings: DEFAULT_SERVER_SETTINGS,
      providers: [],
      projectId: null,
      rootModelSelection: null,
    });

    expect(state.enabled).toBe(false);
    expect(state.hasUnavailableTier).toBe(true);
    expect(formatCoordinatorModelSelectionLabel(null, [])).toBe("Unavailable");
    expect(formatCoordinatorModelShortName(null, [])).toBe("Unavailable");
    expect(
      formatCoordinatorModelShortName(
        createModelSelection(ProviderInstanceId.make("primary"), "vendor-balanced-standard"),
        providers,
      ),
    ).toBe("Vendor Balanced Standard");
    expect(coordinatorTierRoleLabel("L0")).toBe("L0 Coordinator");
    expect(coordinatorTierRoleLabel("L1")).toBe("L1 Task Lead");
    expect(coordinatorTierRoleLabel("L2")).toBe("L2 Worker");
    expect(coordinatorTierShortRoleLabel("L0")).toBe("Plan & coordinate");
    expect(coordinatorTierShortRoleLabel("L1")).toBe("Module lead");
    expect(coordinatorTierShortRoleLabel("L2")).toBe("Light execution");
    expect(coordinatorSceneModeLabel("code")).toBe("Code");
    expect(coordinatorSceneModeLabel("general")).toBe("General");
    expect(coordinatorTierSourceLabel("thread_override")).toBe("This thread");
    expect(coordinatorTierSourceLabel("template_configured")).toBe("Pinned");
    expect(coordinatorTierSourceLabel("root_thread")).toBe("Follows current");
    expect(coordinatorTierSourceLabel("unavailable")).toBe("Unavailable");
    expect(coordinatorTierShortSourceLabel("thread_override")).toBe("This thread");
    expect(coordinatorTierShortSourceLabel("root_thread")).toBe("Follows current");
    expect(coordinatorTierShortSourceLabel("template_configured")).toBe("Pinned");
    expect(coordinatorTierShortSourceLabel("unavailable")).toBe("Unavailable");
    expect(coordinatorDelegationStrategyLabel("tiered")).toContain("L0 / L1 / L2");
    expect(coordinatorDelegationStrategyLabel("inherit_root")).toContain("L0");
    expect(coordinatorDelegationStrategyShortLabel("tiered")).toBe("Tiered models");
    expect(coordinatorDelegationStrategyShortLabel("inherit_root")).toBe("Inherit main model");
  });

  it("supports per-thread L1/L2 overrides, preserves them on toggle, clears them on template switch, and encodes/decodes tier options", () => {
    const primaryId = ProviderInstanceId.make("primary");
    const rootSelection = createModelSelection(primaryId, "vendor-flagship-pro");
    const leadSelection = createModelSelection(primaryId, "vendor-balanced-standard");
    const fastSelection = createModelSelection(primaryId, "vendor-fast-mini");

    const withOverride = buildCoordinatorTierOverrideMode({
      enabled: true,
      templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      currentOverrides: undefined,
      tier: "L2",
      templateTierModel: null,
      nextValue: fastSelection,
    });
    expect(withOverride).toEqual({
      enabled: true,
      source: "user_menu",
      templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      tierModelOverrides: { L2: fastSelection },
    });

    // Toggling off preserves overrides; switching templates clears overrides.
    expect(
      buildCoordinatorToggleMode({
        enabled: false,
        templateId: withOverride.templateId,
        tierModelOverrides: withOverride.tierModelOverrides,
      }),
    ).toEqual({
      enabled: false,
      strategy: "off",
      source: "user_menu",
      templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      tierModelOverrides: { L2: fastSelection },
    });
    expect(
      buildCoordinatorTemplateSwitchMode({
        enabled: true,
        templateId: GENERAL_BATCH_COORDINATOR_ROLE_TEMPLATE_ID,
      }),
    ).toEqual({
      enabled: true,
      source: "user_menu",
      templateId: GENERAL_BATCH_COORDINATOR_ROLE_TEMPLATE_ID,
      tierModelOverrides: undefined,
      clearSessionOverrides: true,
    });

    // Setting null on an unpinned template tier drops the redundant override key.
    expect(
      buildCoordinatorTierOverrideMode({
        enabled: true,
        templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
        currentOverrides: { L2: fastSelection },
        tier: "L2",
        templateTierModel: null,
        nextValue: null,
      }),
    ).toEqual({
      enabled: true,
      source: "user_menu",
      templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      tierModelOverrides: undefined,
    });

    // Setting null on a pinned template tier records an explicit null follow-current override.
    expect(
      buildCoordinatorTierOverrideMode({
        enabled: true,
        templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
        currentOverrides: undefined,
        tier: "L1",
        templateTierModel: leadSelection,
        nextValue: null,
      }),
    ).toEqual({
      enabled: true,
      source: "user_menu",
      templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      tierModelOverrides: { L1: null },
    });

    // Control state resolves thread overrides and marks hasThreadOverrides.
    const state = resolveCoordinatorControlState({
      coordinatorMode: withOverride,
      settings: DEFAULT_SERVER_SETTINGS,
      providers,
      projectId: null,
      rootModelSelection: rootSelection,
    });
    expect(state.hasThreadOverrides).toBe(true);
    expect(state.resolved.tiers.L2.source).toBe("thread_override");
    expect(state.resolved.tiers.L2.modelSelection?.model).toBe("vendor-fast-mini");
    expect(state.selectableProviderGroups).toHaveLength(1);
    expect(state.selectableProviderGroups[0]?.models.map((model) => model.slug)).toEqual([
      "vendor-flagship-pro",
      "vendor-balanced-standard",
      "vendor-fast-mini",
    ]);

    const encoded = encodeCoordinatorTierModelOption(primaryId, "vendor-fast-mini");
    expect(decodeCoordinatorTierOption(encoded)).toEqual({
      kind: "model",
      selection: fastSelection,
    });
    expect(decodeCoordinatorTierOption(COORDINATOR_TIER_OPTION_TEMPLATE)).toEqual({
      kind: "template",
    });
    expect(decodeCoordinatorTierOption(COORDINATOR_TIER_OPTION_FOLLOW)).toEqual({
      kind: "follow",
    });
  });

  it("resolves model effort controls, preserves compatible options on tier switches, enforces childRuntimeMode ceiling, and resolves L0 template sync targets", () => {
    const antigravityId = ProviderInstanceId.make("antigravity");
    const claudeId = ProviderInstanceId.make("claude");
    const codexId = ProviderInstanceId.make("codex");
    const providersWithCaps: ReadonlyArray<ServerProvider> = [
      {
        ...makeProvider({
          instanceId: "antigravity",
          displayName: "Antigravity",
          models: [],
        }),
        driver: ProviderDriverKind.make("antigravity"),
        models: [
          {
            slug: "gemini-4-carbon",
            name: "Gemini 4 Carbon",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "thought_level",
                  role: "reasoning",
                  label: "Thinking",
                  type: "select",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium", isDefault: true },
                    { id: "high", label: "High" },
                    { id: "xhigh", label: "Extra High" },
                  ],
                },
              ],
            },
          },
          {
            slug: "gemini-4-neon",
            name: "Gemini 4 Neon",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "thought_level",
                  role: "reasoning",
                  label: "Thinking",
                  type: "select",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "high", label: "High", isDefault: true },
                  ],
                },
              ],
            },
          },
        ],
      },
      {
        ...makeProvider({
          instanceId: "claude",
          displayName: "Claude",
          models: [],
        }),
        driver: ProviderDriverKind.make("claudeAgent"),
        models: [
          {
            slug: "claude-opus-4-6",
            name: "Claude Opus 4.6",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  role: "reasoning",
                  label: "Effort",
                  type: "select",
                  promptInjectedValues: ["ultrathink"],
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium", isDefault: true },
                    { id: "high", label: "High" },
                    { id: "max", label: "Max" },
                    { id: "ultrathink", label: "Ultrathink" },
                  ],
                },
                {
                  id: "fastMode",
                  label: "Fast",
                  type: "boolean",
                  currentValue: false,
                },
              ],
            },
          },
          {
            slug: "claude-single-choice",
            name: "Claude Single Choice",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Effort",
                  type: "select",
                  options: [{ id: "medium", label: "Medium", isDefault: true }],
                },
              ],
            },
          },
        ],
      },
      {
        ...makeProvider({
          instanceId: "codex",
          displayName: "Codex",
          models: [],
        }),
        driver: ProviderDriverKind.make("codex"),
        models: [
          {
            slug: "gpt-5.4",
            name: "GPT-5.4",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning effort",
                  type: "select",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium", isDefault: true },
                    { id: "high", label: "High" },
                  ],
                },
              ],
            },
          },
        ],
      },
    ];

    // Defaults to model default choice and excludes prompt-injected values.
    const claudeDefault = createModelSelection(claudeId, "claude-opus-4-6");
    const claudeEffort = resolveCoordinatorModelEffortControl(claudeDefault, providersWithCaps);
    expect(claudeEffort?.descriptor.id).toBe("effort");
    expect(claudeEffort?.currentValue).toBe("medium");
    expect(claudeEffort?.choices.map((c) => c.id)).toEqual(["low", "medium", "high", "max"]);

    // Models with < 2 selectable choices return null.
    expect(
      resolveCoordinatorModelEffortControl(
        createModelSelection(claudeId, "claude-single-choice"),
        providersWithCaps,
      ),
    ).toBeNull();

    // Updating effort preserves unrelated options like fastMode.
    const updatedClaude = updateModelSelectionEffort(
      createModelSelection(claudeId, "claude-opus-4-6", [{ id: "fastMode", value: true }]),
      providersWithCaps,
      "high",
    );
    expect(updatedClaude.options).toEqual([
      { id: "fastMode", value: true },
      { id: "effort", value: "high" },
    ]);

    // Switching across providers preserves compatible reasoning effort ("high") and drops incompatible ones ("fastMode").
    const switchedToCodex = buildCoordinatorTierModelSelection({
      instanceId: codexId,
      model: "gpt-5.4",
      previousSelection: updatedClaude,
      providers: providersWithCaps,
    });
    expect(switchedToCodex).toEqual({
      instanceId: codexId,
      model: "gpt-5.4",
      options: [{ id: "reasoningEffort", value: "high" }],
    });

    // Switching to a model that lacks the previous effort value ("xhigh") falls back cleanly to defaults.
    const carbonXhigh = createModelSelection(antigravityId, "gemini-4-carbon", [
      { id: "thought_level", value: "xhigh" },
    ]);
    const switchedToNeon = buildCoordinatorTierModelSelection({
      instanceId: antigravityId,
      model: "gemini-4-neon",
      previousSelection: carbonXhigh,
      providers: providersWithCaps,
    });
    expect(switchedToNeon).toEqual({
      instanceId: antigravityId,
      model: "gemini-4-neon",
    });

    // Child runtime mode ceiling check.
    expect(isCoordinatorChildRuntimeModeAllowed("inherit", "approval-required")).toBe(true);
    expect(isCoordinatorChildRuntimeModeAllowed("approval-required", "auto-accept-edits")).toBe(
      true,
    );
    expect(isCoordinatorChildRuntimeModeAllowed("auto-accept-edits", "auto-accept-edits")).toBe(
      true,
    );
    expect(isCoordinatorChildRuntimeModeAllowed("auto", "auto-accept-edits")).toBe(false);
    expect(isCoordinatorChildRuntimeModeAllowed("full-access", "auto")).toBe(false);
    expect(isCoordinatorChildRuntimeModeAllowed("full-access", "full-access")).toBe(true);

    // childRuntimeMode is preserved across all coordinator preference mutations.
    const withChildPerm = buildCoordinatorChildRuntimeModeChangeMode({
      enabled: true,
      templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      childRuntimeMode: "auto-accept-edits",
      currentMode: {
        enabled: true,
        strategy: "auto",
        templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      },
    });
    expect(withChildPerm.childRuntimeMode).toBe("auto-accept-edits");

    expect(
      buildCoordinatorStrategyChangeMode({
        strategy: "background_split",
        templateId: withChildPerm.templateId,
        tierModelOverrides: withChildPerm.tierModelOverrides,
        currentMode: withChildPerm,
      }).childRuntimeMode,
    ).toBe("auto-accept-edits");

    expect(
      buildCoordinatorTierOverrideMode({
        enabled: true,
        templateId: withChildPerm.templateId,
        currentOverrides: undefined,
        tier: "L2",
        templateTierModel: null,
        nextValue: switchedToCodex,
        currentMode: withChildPerm,
      }).childRuntimeMode,
    ).toBe("auto-accept-edits");

    expect(
      buildCoordinatorReviewSettingsMode({
        enabled: true,
        templateId: withChildPerm.templateId,
        currentMode: withChildPerm,
        reviewSettings: { planReview: "deep", deliveryReview: "auto" },
      }).childRuntimeMode,
    ).toBe("auto-accept-edits");

    expect(
      buildCoordinatorResidentModelUpdateMode({
        enabled: true,
        templateId: withChildPerm.templateId,
        residentMainModelSelection: carbonXhigh,
        currentMode: withChildPerm,
      }),
    ).toMatchObject({
      childRuntimeMode: "auto-accept-edits",
      residentMainModelSelection: carbonXhigh,
    });

    // Template L0 sync target returns sanitized L0 selection (with options) when available, null when unavailable.
    const carbonTemplateId = CoordinatorRoleTemplateId.make("carbon-resident");
    const brokenTemplateId = CoordinatorRoleTemplateId.make("broken-l0");
    const settingsWithL0: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      coordinatorRoleTemplates: {
        [carbonTemplateId]: {
          name: "Gemini 4 Carbon Resident Auto-Coordinator",
          description: "",
          mode: "code",
          preferDelegation: true,
          delegationStrategy: "tiered",
          instructions: "",
          tierModels: {
            L0: carbonXhigh,
            L1: switchedToCodex,
            L2: null,
          },
        },
        [brokenTemplateId]: {
          name: "Broken L0",
          description: "",
          mode: "code",
          preferDelegation: true,
          delegationStrategy: "tiered",
          instructions: "",
          tierModels: {
            L0: createModelSelection(antigravityId, "missing-model"),
            L1: null,
            L2: null,
          },
        },
      },
    };
    expect(
      resolveCoordinatorTemplateL0SyncTarget({
        settings: settingsWithL0,
        providers: providersWithCaps,
        projectId: null,
        templateId: carbonTemplateId,
      }),
    ).toEqual(carbonXhigh);
    expect(
      resolveCoordinatorTemplateL0SyncTarget({
        settings: settingsWithL0,
        providers: providersWithCaps,
        projectId: null,
        templateId: brokenTemplateId,
      }),
    ).toBeNull();
    expect(
      resolveCoordinatorTemplateL0SyncTarget({
        settings: settingsWithL0,
        providers: providersWithCaps,
        projectId: null,
        templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      }),
    ).toBeNull();
  });

  it("exposes 3 selectable strategies, detects frozen model picker, and supports unified session draft builders", () => {
    const primaryId = ProviderInstanceId.make("primary");
    const l0Selection = createModelSelection(primaryId, "vendor-flagship-pro");
    const specialistSelection = createModelSelection(primaryId, "vendor-balanced-standard");
    const fallbackSelection = createModelSelection(primaryId, "vendor-fast-mini");

    expect(COORDINATOR_STRATEGIES).toEqual(["off", "auto", "background_split"]);
    expect(isCollaborationModelPickerFrozen(null)).toBe(false);
    expect(
      isCollaborationModelPickerFrozen({
        enabled: false,
        strategy: "off",
        templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      }),
    ).toBe(false);
    expect(
      isCollaborationModelPickerFrozen({
        enabled: true,
        strategy: "auto",
        templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      }),
    ).toBe(true);
    expect(
      isCollaborationModelPickerFrozen({
        enabled: true,
        strategy: "background_split",
        templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      }),
    ).toBe(true);

    // L0 tier override updates both tierModelOverrides.L0 and residentMainModelSelection.
    const withL0 = buildCoordinatorTierOverrideMode({
      enabled: true,
      templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      currentOverrides: undefined,
      tier: "L0",
      templateTierModel: null,
      nextValue: l0Selection,
    });
    expect(withL0.tierModelOverrides?.L0).toEqual(l0Selection);
    expect(withL0.residentMainModelSelection).toEqual(l0Selection);

    // Conditional routes, unified reviewer model, and fallback model builders preserve one another.
    const withRoutes = buildCoordinatorConditionalRoutesMode({
      enabled: true,
      templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      conditionalRoutes: [
        {
          id: "r1",
          enabled: true,
          condition: "UI aesthetics",
          target: specialistSelection,
        },
      ],
      currentMode: withL0,
    });
    const withReviewer = buildCoordinatorUnifiedReviewerModelMode({
      enabled: true,
      templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      currentMode: withRoutes,
      reviewSettings: { planReview: "deep", deliveryReview: "auto" },
      reviewModelSelection: specialistSelection,
    });
    const withFallback = buildCoordinatorFallbackModelMode({
      enabled: true,
      templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      fallbackModelSelection: fallbackSelection,
      currentMode: withReviewer,
    });
    expect(withFallback.conditionalRoutes).toHaveLength(1);
    expect(withFallback.reviewSettings?.reviewModelSelection).toEqual(specialistSelection);
    expect(withFallback.reviewSettings?.singleTurnModelSelection).toEqual(specialistSelection);
    expect(withFallback.reviewSettings?.deepReviewModelSelection).toEqual(specialistSelection);
    expect(withFallback.fallbackModelSelection).toEqual(fallbackSelection);

    const state = resolveCoordinatorControlState({
      coordinatorMode: withFallback,
      settings: DEFAULT_SERVER_SETTINGS,
      providers,
      projectId: null,
      rootModelSelection: l0Selection,
    });
    expect(state.hasSessionModifications).toBe(true);
    expect(state.conditionalRoutes).toHaveLength(1);
    expect(state.effectiveFallbackModelSelection).toEqual(fallbackSelection);
    expect(state.unifiedReviewerModelSelection).toEqual(specialistSelection);

    // Reset clears all session overrides back to template baseline and survives JSON RPC serialization.
    const reset = buildCoordinatorResetSessionMode({
      enabled: true,
      templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
      currentMode: withFallback,
    });
    expect(reset.tierModelOverrides).toBeUndefined();
    expect(reset.conditionalRoutes).toBeUndefined();
    expect(reset.fallbackModelSelection).toBeUndefined();
    expect(reset.reviewSettings).toBeUndefined();
    expect(reset.clearSessionOverrides).toBe(true);
    const wireReset = JSON.parse(JSON.stringify(reset)) as ThreadCoordinatorMode;
    expect(wireReset.clearSessionOverrides).toBe(true);

    // 1-click L0 quota fallback switch sets tierModelOverrides.L0 & residentMainModelSelection.
    const switchedToFallback = buildCoordinatorApplyFallbackToL0Mode({
      currentMode: withFallback,
      fallbackSelection,
    });
    expect(switchedToFallback.tierModelOverrides?.L0).toEqual(fallbackSelection);
    expect(switchedToFallback.residentMainModelSelection).toEqual(fallbackSelection);
  });

  it("resolves pinned L0 sync target for template/thread overrides only and preserves synced resident model on toggle/strategy change", () => {
    const primaryId = ProviderInstanceId.make("primary");
    const flagship = createModelSelection(primaryId, "vendor-flagship-pro");
    const balanced = createModelSelection(primaryId, "vendor-balanced-standard");
    const fast = createModelSelection(primaryId, "vendor-fast-mini");
    const missing = createModelSelection(primaryId, "removed-model");
    const pinnedTemplateId = CoordinatorRoleTemplateId.make("pinned-l0-template");
    const brokenTemplateId = CoordinatorRoleTemplateId.make("broken-l0-template");
    const settingsWithPinnedL0: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      coordinatorRoleTemplates: {
        [pinnedTemplateId]: {
          name: "Pinned L0",
          description: "",
          mode: "code",
          preferDelegation: true,
          delegationStrategy: "tiered",
          instructions: "",
          tierModels: { L0: flagship, L1: balanced, L2: fast },
        },
        [brokenTemplateId]: {
          name: "Broken L0",
          description: "",
          mode: "code",
          preferDelegation: true,
          delegationStrategy: "tiered",
          instructions: "",
          tierModels: { L0: missing, L1: null, L2: null },
        },
      },
    };

    // Template-configured pinned L0 resolves to the pinned selection.
    expect(
      resolveCollaborationPinnedL0SyncTarget({
        settings: settingsWithPinnedL0,
        providers,
        projectId: null,
        coordinatorMode: { enabled: true, strategy: "auto", templateId: pinnedTemplateId },
      }),
    ).toEqual(flagship);

    // Thread override takes precedence over template pin (and works on unpinned templates too).
    expect(
      resolveCollaborationPinnedL0SyncTarget({
        settings: settingsWithPinnedL0,
        providers,
        projectId: null,
        coordinatorMode: {
          enabled: true,
          strategy: "auto",
          templateId: pinnedTemplateId,
          tierModelOverrides: { L0: balanced },
        },
      }),
    ).toEqual(balanced);
    expect(
      resolveCollaborationPinnedL0SyncTarget({
        settings: DEFAULT_SERVER_SETTINGS,
        providers,
        projectId: null,
        coordinatorMode: {
          enabled: true,
          strategy: "auto",
          templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
          tierModelOverrides: { L0: fast },
        },
      }),
    ).toEqual(fast);

    // Unpinned template (root_thread), explicit null follow override, unavailable model, or review-only target all return null.
    expect(
      resolveCollaborationPinnedL0SyncTarget({
        settings: DEFAULT_SERVER_SETTINGS,
        providers,
        projectId: null,
        coordinatorMode: {
          enabled: true,
          strategy: "auto",
          templateId: DEFAULT_COORDINATOR_ROLE_TEMPLATE_ID,
        },
      }),
    ).toBeNull();
    expect(
      resolveCollaborationPinnedL0SyncTarget({
        settings: settingsWithPinnedL0,
        providers,
        projectId: null,
        coordinatorMode: {
          enabled: true,
          strategy: "auto",
          templateId: pinnedTemplateId,
          tierModelOverrides: { L0: null },
        },
      }),
    ).toBeNull();
    expect(
      resolveCollaborationPinnedL0SyncTarget({
        settings: settingsWithPinnedL0,
        providers,
        projectId: null,
        coordinatorMode: { enabled: true, strategy: "auto", templateId: brokenTemplateId },
      }),
    ).toBeNull();
    expect(
      resolveCollaborationPinnedL0SyncTarget({
        settings: settingsWithPinnedL0,
        providers,
        projectId: null,
        coordinatorMode: {
          enabled: true,
          strategy: "auto",
          templateId: pinnedTemplateId,
          reviewSettings: {
            planReview: "auto",
            deliveryReview: "auto",
            reviewOnlyInstanceIds: [primaryId],
          },
        },
      }),
    ).toBeNull();

    // Enabling via toggle or strategy change writes syncedResidentMainModelSelection instead of stale rootModelSelection.
    const toggledOn = buildCoordinatorToggleMode({
      enabled: true,
      templateId: pinnedTemplateId,
      tierModelOverrides: undefined,
      currentMode: { enabled: false, strategy: "off", templateId: pinnedTemplateId },
      rootModelSelection: fast,
      syncedResidentMainModelSelection: flagship,
    });
    expect(toggledOn.residentMainModelSelection).toEqual(flagship);

    const switchedToAuto = buildCoordinatorStrategyChangeMode({
      strategy: "auto",
      templateId: pinnedTemplateId,
      tierModelOverrides: undefined,
      currentMode: { enabled: false, strategy: "off", templateId: pinnedTemplateId },
      rootModelSelection: fast,
      syncedResidentMainModelSelection: flagship,
    });
    expect(switchedToAuto.residentMainModelSelection).toEqual(flagship);

    // Turning off never overwrites residentMainModelSelection with syncedResidentMainModelSelection.
    const switchedOff = buildCoordinatorStrategyChangeMode({
      strategy: "off",
      templateId: pinnedTemplateId,
      tierModelOverrides: undefined,
      currentMode: switchedToAuto,
      rootModelSelection: flagship,
      syncedResidentMainModelSelection: balanced,
    });
    expect(switchedOff.residentMainModelSelection).toEqual(flagship);

    // Active stage relay preserves stored residentMainModelSelection instead of overwriting with synced L0.
    const stageRelayMode: ThreadCoordinatorMode = {
      enabled: true,
      strategy: "auto",
      templateId: pinnedTemplateId,
      residentMainModelSelection: balanced,
      stageModelSelection: fast,
    };
    const stageRelaySwitched = buildCoordinatorStrategyChangeMode({
      strategy: "background_split",
      templateId: pinnedTemplateId,
      tierModelOverrides: undefined,
      currentMode: stageRelayMode,
      rootModelSelection: fast,
      syncedResidentMainModelSelection: flagship,
    });
    expect(stageRelaySwitched.residentMainModelSelection).toEqual(balanced);
  });
});
