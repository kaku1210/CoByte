import {
  DEFAULT_EXTERNAL_COMPACTION_MID_TURN_BREAK_TOKENS,
  DEFAULT_EXTERNAL_COMPACTION_MID_TURN_MAX_AUTO_CONTINUATIONS,
  DEFAULT_EXTERNAL_COMPACTION_MID_TURN_MAX_TOOL_CALLS,
  DEFAULT_EXTERNAL_COMPACTION_RAW_TOOL_RECENT_TURNS,
  DEFAULT_EXTERNAL_COMPACTION_SUMMARY_MAX_TOKENS,
  DEFAULT_EXTERNAL_COMPACTION_TRIGGER_TOKENS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelCapabilities,
  type ServerProvider,
} from "@cobyte/contracts";
import { describe, expect, it } from "vite-plus/test";

import { deriveProviderInstanceEntries } from "../../providerInstances";
import {
  buildExternalCompactionSettingsUpdate,
  canConfigureExternalCompactionModelTraits,
  evaluateExternalCompactionTargetStatus,
  EXTERNAL_COMPACTION_MID_TURN_BREAK_BOUNDS,
  EXTERNAL_COMPACTION_MID_TURN_MAX_TOOL_CALLS_BOUNDS,
  EXTERNAL_COMPACTION_RAW_TOOL_TURNS_BOUNDS,
  EXTERNAL_COMPACTION_SUMMARY_BUDGET_BOUNDS,
  EXTERNAL_COMPACTION_TRIGGER_BOUNDS,
  parseExternalCompactionInteger,
  parseOptionalExternalCompactionInteger,
  pickExternalCompactionModelSelection,
  pickInitialExternalCompactionAnchor,
  resolveExternalCompactionEffectiveModelOptions,
} from "./providerExternalCompaction.logic";

function makeProvider(input: {
  readonly id: string;
  readonly driver?: string;
  readonly enabled?: boolean;
  readonly status?: ServerProvider["status"];
  readonly supportsTextGeneration?: boolean;
  readonly models?: ReadonlyArray<{
    slug: string;
    supportsTextGeneration?: boolean;
    capabilities?: ModelCapabilities | null;
  }>;
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(input.id),
    driver: ProviderDriverKind.make(input.driver ?? "antigravity"),
    displayName: input.id,
    enabled: input.enabled ?? true,
    installed: true,
    version: "1.0.0",
    status: input.status ?? "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    ...(input.supportsTextGeneration !== undefined
      ? { supportsTextGeneration: input.supportsTextGeneration }
      : {}),
    models: (input.models ?? [{ slug: "gemini-4-neon" }]).map((model) => ({
      slug: model.slug,
      name: model.slug,
      isCustom: false,
      capabilities: model.capabilities ?? null,
      ...(model.supportsTextGeneration !== undefined
        ? { supportsTextGeneration: model.supportsTextGeneration }
        : {}),
    })),
    slashCommands: [],
    skills: [],
  };
}

describe("providerExternalCompaction.logic", () => {
  it("parses and bounds-checks integer settings cleanly", () => {
    expect(parseExternalCompactionInteger("85,000", EXTERNAL_COMPACTION_TRIGGER_BOUNDS)).toEqual({
      ok: true,
      value: 85_000,
    });
    expect(parseExternalCompactionInteger("9999", EXTERNAL_COMPACTION_TRIGGER_BOUNDS)).toEqual({
      ok: false,
    });
    expect(parseExternalCompactionInteger("abc", EXTERNAL_COMPACTION_TRIGGER_BOUNDS)).toEqual({
      ok: false,
    });
    expect(parseExternalCompactionInteger("0", EXTERNAL_COMPACTION_RAW_TOOL_TURNS_BOUNDS)).toEqual({
      ok: true,
      value: 0,
    });
    expect(parseExternalCompactionInteger("21", EXTERNAL_COMPACTION_RAW_TOOL_TURNS_BOUNDS)).toEqual(
      {
        ok: false,
      },
    );
    expect(
      parseExternalCompactionInteger("36000", EXTERNAL_COMPACTION_SUMMARY_BUDGET_BOUNDS),
    ).toEqual({
      ok: true,
      value: 36_000,
    });
    expect(
      parseOptionalExternalCompactionInteger("", EXTERNAL_COMPACTION_MID_TURN_BREAK_BOUNDS),
    ).toEqual({
      ok: true,
      value: null,
    });
    expect(
      parseOptionalExternalCompactionInteger("95,000", EXTERNAL_COMPACTION_MID_TURN_BREAK_BOUNDS),
    ).toEqual({
      ok: true,
      value: 95_000,
    });
    expect(
      parseOptionalExternalCompactionInteger(
        "0",
        EXTERNAL_COMPACTION_MID_TURN_MAX_TOOL_CALLS_BOUNDS,
      ),
    ).toEqual({
      ok: false,
    });
  });

  it("preserves defaults and untouched fields when patching external compaction settings", () => {
    const enabled = buildExternalCompactionSettingsUpdate(undefined, { enabled: true });
    expect(enabled).toEqual({
      enabled: true,
      triggerContextTokens: DEFAULT_EXTERNAL_COMPACTION_TRIGGER_TOKENS,
      rawToolOutputRecentTurns: DEFAULT_EXTERNAL_COMPACTION_RAW_TOOL_RECENT_TURNS,
      modelSelection: null,
      summaryMaxTokens: DEFAULT_EXTERNAL_COMPACTION_SUMMARY_MAX_TOKENS,
      midTurnBreakContextTokens: DEFAULT_EXTERNAL_COMPACTION_MID_TURN_BREAK_TOKENS,
      midTurnMaxToolCalls: DEFAULT_EXTERNAL_COMPACTION_MID_TURN_MAX_TOOL_CALLS,
      midTurnMaxAutoContinuations: DEFAULT_EXTERNAL_COMPACTION_MID_TURN_MAX_AUTO_CONTINUATIONS,
    });

    const updated = buildExternalCompactionSettingsUpdate(
      { externalCompaction: enabled },
      {
        triggerContextTokens: 80_000,
        rawToolOutputRecentTurns: 2,
        midTurnBreakContextTokens: null,
        midTurnMaxToolCalls: 20,
      },
    );
    expect(updated.enabled).toBe(true);
    expect(updated.triggerContextTokens).toBe(80_000);
    expect(updated.rawToolOutputRecentTurns).toBe(2);
    expect(updated.summaryMaxTokens).toBe(DEFAULT_EXTERNAL_COMPACTION_SUMMARY_MAX_TOKENS);
    expect(updated.midTurnBreakContextTokens).toBeNull();
    expect(updated.midTurnMaxToolCalls).toBe(20);
    expect(updated.midTurnMaxAutoContinuations).toBe(
      DEFAULT_EXTERNAL_COMPACTION_MID_TURN_MAX_AUTO_CONTINUATIONS,
    );
  });

  it("reports missing, unavailable, same-channel, and ready target states accurately", () => {
    const fableId = ProviderInstanceId.make("claudeAgent_fableai");
    const neonId = ProviderInstanceId.make("antigravity_gemini_ultra_endto1217");
    const disabledId = ProviderInstanceId.make("disabled_channel");
    const providers = [
      makeProvider({
        id: fableId,
        driver: "claudeAgent",
        models: [{ slug: "claude-fable-5-2" }],
      }),
      makeProvider({
        id: neonId,
        driver: "antigravity",
        models: [{ slug: "gemini-4-neon" }, { slug: "no-text-gen", supportsTextGeneration: false }],
      }),
      makeProvider({
        id: disabledId,
        enabled: false,
        status: "disabled",
        models: [{ slug: "fast" }],
      }),
    ];
    const entries = deriveProviderInstanceEntries(providers);

    expect(
      evaluateExternalCompactionTargetStatus({
        enabled: false,
        modelSelection: null,
        currentInstanceId: fableId,
        entries,
        providers,
      }),
    ).toEqual({ status: "disabled" });

    expect(
      evaluateExternalCompactionTargetStatus({
        enabled: true,
        modelSelection: null,
        currentInstanceId: fableId,
        entries,
        providers,
      }),
    ).toEqual({ status: "missing_model" });

    expect(
      evaluateExternalCompactionTargetStatus({
        enabled: true,
        modelSelection: { instanceId: disabledId, model: "fast" },
        currentInstanceId: fableId,
        entries,
        providers,
      }),
    ).toEqual({ status: "unavailable", reason: "disabled" });

    expect(
      evaluateExternalCompactionTargetStatus({
        enabled: true,
        modelSelection: { instanceId: neonId, model: "no-text-gen" },
        currentInstanceId: fableId,
        entries,
        providers,
      }),
    ).toEqual({ status: "unavailable", reason: "unsupported" });

    expect(
      evaluateExternalCompactionTargetStatus({
        enabled: true,
        modelSelection: { instanceId: fableId, model: "claude-fable-5-2" },
        currentInstanceId: fableId,
        entries,
        providers,
      }),
    ).toEqual({ status: "same_channel_warning" });

    expect(
      evaluateExternalCompactionTargetStatus({
        enabled: true,
        modelSelection: { instanceId: neonId, model: "gemini-4-neon" },
        currentInstanceId: fableId,
        entries,
        providers,
      }),
    ).toEqual({ status: "ready" });

    // Removed/missing catalog slug must report unavailable rather than ready.
    expect(
      evaluateExternalCompactionTargetStatus({
        enabled: true,
        modelSelection: { instanceId: neonId, model: "removed-low-cost-slug" },
        currentInstanceId: fableId,
        entries,
        providers,
      }),
    ).toEqual({ status: "unavailable", reason: "not_found" });

    // Explicitly configured custom model slug is recognized as ready.
    expect(
      evaluateExternalCompactionTargetStatus({
        enabled: true,
        modelSelection: { instanceId: neonId, model: "custom-low-cost" },
        currentInstanceId: fableId,
        entries,
        providers,
        settings: {
          providerInstances: {
            [neonId]: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
              config: { customModels: [{ slug: "custom-low-cost", name: "Custom Low Cost" }] },
            },
          },
          textGenerators: {},
        },
      }),
    ).toEqual({ status: "ready" });

    // Anchor picker prefers an alternate ready channel over the same channel.
    expect(
      pickInitialExternalCompactionAnchor({
        currentInstanceId: fableId,
        entries,
        defaultTextGenerationSelection: { instanceId: fableId, model: "claude-fable-5-2" },
      }),
    ).toEqual({ instanceId: neonId, model: "gemini-4-neon" });
  });

  it("resolves effective lightweight strength defaults and seeds newly picked summarizer models", () => {
    const antigravityId = ProviderInstanceId.make("antigravity_ultra");
    const codexId = ProviderInstanceId.make("codex");
    const generatorId = ProviderInstanceId.make("openrouter-fast");
    const hydrogenCapabilities: ModelCapabilities = {
      optionDescriptors: [
        {
          id: "thought_level",
          label: "Thought level",
          type: "select",
          role: "reasoning",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High", isDefault: true },
          ],
          currentValue: "high",
        },
      ],
    };
    const codexCapabilities: ModelCapabilities = {
      optionDescriptors: [
        {
          id: "reasoningEffort",
          label: "Reasoning effort",
          type: "select",
          role: "reasoning",
          options: [
            { id: "low", label: "Low" },
            { id: "high", label: "High", isDefault: true },
          ],
          currentValue: "high",
        },
      ],
    };
    const providers = [
      makeProvider({
        id: antigravityId,
        driver: "antigravity",
        models: [
          { slug: "gemini-4-hydrogen", capabilities: hydrogenCapabilities },
          { slug: "gemini-pro-orchestrator", capabilities: { optionDescriptors: [] } },
        ],
      }),
      makeProvider({
        id: codexId,
        driver: "codex",
        models: [{ slug: "gpt-6.2-sol", capabilities: codexCapabilities }],
      }),
      makeProvider({
        id: generatorId,
        driver: "openrouter",
        models: [{ slug: "google/gemini-2.5-flash" }],
      }),
    ];
    const entries = deriveProviderInstanceEntries(providers);
    const settings = {
      textGenerators: {
        [generatorId]: {
          kind: "openaiCompatible" as const,
          label: "OpenRouter",
          baseUrl: "https://openrouter.ai/api/v1",
          apiKey: "",
          enabled: true,
        },
      },
    };

    const antigravityEntry = entries.find((entry) => entry.instanceId === antigravityId);
    expect(
      resolveExternalCompactionEffectiveModelOptions({
        selection: { instanceId: antigravityId, model: "gemini-4-hydrogen" },
        entry: antigravityEntry,
        isTextGenerator: false,
      }),
    ).toEqual([{ id: "thought_level", value: "low" }]);

    expect(
      resolveExternalCompactionEffectiveModelOptions({
        selection: {
          instanceId: antigravityId,
          model: "gemini-4-hydrogen",
          options: [{ id: "thought_level", value: "high" }],
        },
        entry: antigravityEntry,
        isTextGenerator: false,
      }),
    ).toEqual([{ id: "thought_level", value: "high" }]);

    // Newly picked provider models start with lightweight reasoning defaults.
    const pickedHydrogen = pickExternalCompactionModelSelection({
      current: null,
      instanceId: antigravityId,
      model: "gemini-4-hydrogen",
      entries,
      settings,
    });
    expect(pickedHydrogen).toEqual({
      instanceId: antigravityId,
      model: "gemini-4-hydrogen",
      options: [{ id: "thought_level", value: "low" }],
    });

    // Re-picking the exact same model keeps explicit strength overrides intact.
    const explicitHigh = {
      instanceId: antigravityId,
      model: "gemini-4-hydrogen",
      options: [{ id: "thought_level", value: "high" }],
    };
    expect(
      pickExternalCompactionModelSelection({
        current: explicitHigh,
        instanceId: antigravityId,
        model: "gemini-4-hydrogen",
        entries,
        settings,
      }),
    ).toEqual(explicitHigh);

    // Switching to another provider model seeds that model's reasoning option.
    expect(
      pickExternalCompactionModelSelection({
        current: explicitHigh,
        instanceId: codexId,
        model: "gpt-6.2-sol",
        entries,
        settings,
      }),
    ).toEqual({
      instanceId: codexId,
      model: "gpt-6.2-sol",
      options: [{ id: "reasoningEffort", value: "low" }],
    });

    // Models with no reasoning descriptors and text generators stay option-free.
    expect(
      pickExternalCompactionModelSelection({
        current: explicitHigh,
        instanceId: antigravityId,
        model: "gemini-pro-orchestrator",
        entries,
        settings,
      }),
    ).toEqual({
      instanceId: antigravityId,
      model: "gemini-pro-orchestrator",
    });
    expect(
      pickExternalCompactionModelSelection({
        current: explicitHigh,
        instanceId: generatorId,
        model: "google/gemini-2.5-flash",
        entries,
        settings,
      }),
    ).toEqual({
      instanceId: generatorId,
      model: "google/gemini-2.5-flash",
    });

    // Trait picker eligibility allows ready and same-channel warnings, excludes unavailable and text generators.
    expect(
      canConfigureExternalCompactionModelTraits({
        selection: pickedHydrogen,
        targetStatus: { status: "ready" },
        entry: antigravityEntry,
        settings,
      }),
    ).toBe(true);
    expect(
      canConfigureExternalCompactionModelTraits({
        selection: pickedHydrogen,
        targetStatus: { status: "same_channel_warning" },
        entry: antigravityEntry,
        settings,
      }),
    ).toBe(true);
    expect(
      canConfigureExternalCompactionModelTraits({
        selection: pickedHydrogen,
        targetStatus: { status: "unavailable", reason: "disabled" },
        entry: antigravityEntry,
        settings,
      }),
    ).toBe(false);
    expect(
      canConfigureExternalCompactionModelTraits({
        selection: { instanceId: generatorId, model: "google/gemini-2.5-flash" },
        targetStatus: { status: "ready" },
        entry: entries.find((entry) => entry.instanceId === generatorId),
        settings,
      }),
    ).toBe(false);
  });
});
