import {
  CoordinatorRoleTemplateId,
  DEFAULT_EXTERNAL_COMPACTION_MID_TURN_BREAK_TOKENS,
  DEFAULT_EXTERNAL_COMPACTION_MID_TURN_MAX_AUTO_CONTINUATIONS,
  DEFAULT_EXTERNAL_COMPACTION_MID_TURN_MAX_TOOL_CALLS,
  DEFAULT_EXTERNAL_COMPACTION_RAW_TOOL_RECENT_TURNS,
  DEFAULT_EXTERNAL_COMPACTION_SUMMARY_MAX_TOKENS,
  DEFAULT_EXTERNAL_COMPACTION_TRIGGER_TOKENS,
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings,
} from "@cobyte/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  readProviderExternalCompactionSettings,
  resolveExternalCompactionPolicy,
  withDefaultExternalCompactionReasoningOption,
} from "./externalCompaction.ts";

const fableInstanceId = ProviderInstanceId.make("claudeAgent_fableai");
const neonSelection = {
  instanceId: ProviderInstanceId.make("antigravity_gemini_ultra_endto1217"),
  model: "gemini-4-neon",
};

function settingsWithFableCompaction(
  override?: Partial<ServerSettings>,
): Pick<
  ServerSettings,
  "providerInstances" | "coordinatorRoleTemplates" | "defaultCoordinatorRoleTemplateId"
> {
  return {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      [fableInstanceId]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        externalCompaction: {
          enabled: true,
          triggerContextTokens: 85_000,
          rawToolOutputRecentTurns: 3,
          modelSelection: neonSelection,
          summaryMaxTokens: 36_000,
        },
      },
    },
    ...override,
  };
}

describe("resolveExternalCompactionPolicy", () => {
  it("defaults to disabled when a provider instance omits externalCompaction", () => {
    expect(readProviderExternalCompactionSettings(undefined)).toEqual({
      enabled: false,
      triggerContextTokens: DEFAULT_EXTERNAL_COMPACTION_TRIGGER_TOKENS,
      rawToolOutputRecentTurns: DEFAULT_EXTERNAL_COMPACTION_RAW_TOOL_RECENT_TURNS,
      modelSelection: null,
      summaryMaxTokens: DEFAULT_EXTERNAL_COMPACTION_SUMMARY_MAX_TOKENS,
      midTurnBreakContextTokens: DEFAULT_EXTERNAL_COMPACTION_MID_TURN_BREAK_TOKENS,
      midTurnMaxToolCalls: DEFAULT_EXTERNAL_COMPACTION_MID_TURN_MAX_TOOL_CALLS,
      midTurnMaxAutoContinuations: DEFAULT_EXTERNAL_COMPACTION_MID_TURN_MAX_AUTO_CONTINUATIONS,
    });

    const policy = resolveExternalCompactionPolicy({
      settings: DEFAULT_SERVER_SETTINGS,
      instanceId: fableInstanceId,
      coordinatorMode: null,
    });
    expect(policy.enabled).toBe(false);
    expect(policy.triggerSource).toBe("provider_instance");
    expect(policy.midTurnBreakContextTokens).toBe(
      DEFAULT_EXTERNAL_COMPACTION_MID_TURN_BREAK_TOKENS,
    );
    expect(policy.midTurnMaxToolCalls).toBe(DEFAULT_EXTERNAL_COMPACTION_MID_TURN_MAX_TOOL_CALLS);
    expect(policy.midTurnMaxAutoContinuations).toBe(
      DEFAULT_EXTERNAL_COMPACTION_MID_TURN_MAX_AUTO_CONTINUATIONS,
    );
  });

  it("applies the provider instance threshold to ordinary chats and coordinator mode without override", () => {
    const settings = settingsWithFableCompaction();

    const ordinary = resolveExternalCompactionPolicy({
      settings,
      instanceId: fableInstanceId,
      coordinatorMode: null,
    });
    expect(ordinary).toEqual({
      enabled: true,
      triggerContextTokens: 85_000,
      triggerSource: "provider_instance",
      providerTriggerContextTokens: 85_000,
      templateTriggerOverrideTokens: null,
      rawToolOutputRecentTurns: 3,
      modelSelection: neonSelection,
      summaryMaxTokens: 36_000,
      midTurnBreakContextTokens: DEFAULT_EXTERNAL_COMPACTION_MID_TURN_BREAK_TOKENS,
      midTurnMaxToolCalls: DEFAULT_EXTERNAL_COMPACTION_MID_TURN_MAX_TOOL_CALLS,
      midTurnMaxAutoContinuations: DEFAULT_EXTERNAL_COMPACTION_MID_TURN_MAX_AUTO_CONTINUATIONS,
    });

    const coordinatorNoOverride = resolveExternalCompactionPolicy({
      settings,
      instanceId: fableInstanceId,
      coordinatorMode: {
        enabled: true,
        templateId: CoordinatorRoleTemplateId.make("default"),
      },
    });
    expect(coordinatorNoOverride.triggerContextTokens).toBe(85_000);
    expect(coordinatorNoOverride.triggerSource).toBe("provider_instance");
    expect(coordinatorNoOverride.templateTriggerOverrideTokens).toBeNull();
  });

  it("applies CoordinatorRoleTemplate externalCompactionTriggerTokens override only when coordinator mode is active", () => {
    const templateId = CoordinatorRoleTemplateId.make("fable-coordinator");
    const settings = settingsWithFableCompaction({
      coordinatorRoleTemplates: {
        [templateId]: {
          name: "Fable Coordinator",
          description: "Compact earlier in L0 coordinator sessions",
          mode: "code",
          tierModels: { L0: null, L1: null, L2: null },
          preferDelegation: true,
          delegationStrategy: "tiered",
          instructions: "",
          externalCompactionTriggerTokens: 65_000,
        },
      },
    });

    const coordinatorActive = resolveExternalCompactionPolicy({
      settings,
      instanceId: fableInstanceId,
      coordinatorMode: {
        enabled: true,
        templateId,
      },
    });
    expect(coordinatorActive.triggerContextTokens).toBe(65_000);
    expect(coordinatorActive.triggerSource).toBe("coordinator_template");
    expect(coordinatorActive.providerTriggerContextTokens).toBe(85_000);
    expect(coordinatorActive.templateTriggerOverrideTokens).toBe(65_000);
    expect(coordinatorActive.rawToolOutputRecentTurns).toBe(3);
    expect(coordinatorActive.summaryMaxTokens).toBe(36_000);
    expect(coordinatorActive.modelSelection).toEqual(neonSelection);

    const coordinatorDisabled = resolveExternalCompactionPolicy({
      settings,
      instanceId: fableInstanceId,
      coordinatorMode: {
        enabled: false,
        templateId,
      },
    });
    expect(coordinatorDisabled.triggerContextTokens).toBe(85_000);
    expect(coordinatorDisabled.triggerSource).toBe("provider_instance");
    expect(coordinatorDisabled.templateTriggerOverrideTokens).toBeNull();
    expect(coordinatorActive.midTurnBreakContextTokens).toBe(81_250);
    expect(coordinatorDisabled.midTurnBreakContextTokens).toBe(
      DEFAULT_EXTERNAL_COMPACTION_MID_TURN_BREAK_TOKENS,
    );
  });

  it("preserves explicit null disables and enforces midTurnBreakContextTokens >= triggerContextTokens", () => {
    const disabledSettings = settingsWithFableCompaction({
      providerInstances: {
        [fableInstanceId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          externalCompaction: {
            enabled: true,
            triggerContextTokens: 85_000,
            rawToolOutputRecentTurns: 3,
            modelSelection: neonSelection,
            summaryMaxTokens: 36_000,
            midTurnBreakContextTokens: null,
            midTurnMaxToolCalls: null,
            midTurnMaxAutoContinuations: 4,
          },
        },
      },
    });
    const disabledPolicy = resolveExternalCompactionPolicy({
      settings: disabledSettings,
      instanceId: fableInstanceId,
      coordinatorMode: null,
    });
    expect(disabledPolicy.midTurnBreakContextTokens).toBeNull();
    expect(disabledPolicy.midTurnMaxToolCalls).toBeNull();
    expect(disabledPolicy.midTurnMaxAutoContinuations).toBe(4);

    const floorSettings = settingsWithFableCompaction({
      providerInstances: {
        [fableInstanceId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          externalCompaction: {
            enabled: true,
            triggerContextTokens: 110_000,
            rawToolOutputRecentTurns: 3,
            modelSelection: neonSelection,
            summaryMaxTokens: 36_000,
            midTurnBreakContextTokens: 90_000,
          },
        },
      },
    });
    const floorPolicy = resolveExternalCompactionPolicy({
      settings: floorSettings,
      instanceId: fableInstanceId,
      coordinatorMode: null,
    });
    expect(floorPolicy.midTurnBreakContextTokens).toBe(110_000);
  });
});

describe("withDefaultExternalCompactionReasoningOption", () => {
  it("selects a supported lightweight option from descriptors and skips non-reasoning models", () => {
    const hydrogenSelection = {
      instanceId: ProviderInstanceId.make("antigravity_gemini_ultra_endto1217"),
      model: "gemini-4-hydrogen",
    };

    expect(
      withDefaultExternalCompactionReasoningOption(hydrogenSelection, {
        driverKind: "antigravity",
        optionDescriptors: [
          {
            id: "thought_level",
            label: "Thought level",
            type: "select",
            role: "reasoning",
            options: [
              { id: "minimal", label: "Minimal" },
              { id: "high", label: "High", isDefault: true },
            ],
            currentValue: "high",
          },
        ],
      }),
    ).toEqual({
      ...hydrogenSelection,
      options: [{ id: "thought_level", value: "minimal" }],
    });

    // Models whose capabilities explicitly declare no reasoning descriptor stay untouched.
    expect(
      withDefaultExternalCompactionReasoningOption(hydrogenSelection, {
        driverKind: "antigravity",
        optionDescriptors: [],
      }),
    ).toEqual(hydrogenSelection);
  });

  it("falls back to driver defaults when descriptors are unknown and preserves explicit options", () => {
    expect(
      withDefaultExternalCompactionReasoningOption(neonSelection, {
        driverKind: "antigravity",
      }),
    ).toEqual({
      ...neonSelection,
      options: [{ id: "thought_level", value: "low" }],
    });

    const explicitHigh = {
      ...neonSelection,
      options: [{ id: "thought_level", value: "high" }],
    };
    expect(
      withDefaultExternalCompactionReasoningOption(explicitHigh, {
        driverKind: "antigravity",
      }),
    ).toEqual(explicitHigh);
  });
});
