import {
  DEFAULT_EXTERNAL_COMPACTION_RAW_TOOL_RECENT_TURNS,
  DEFAULT_EXTERNAL_COMPACTION_SUMMARY_MAX_TOKENS,
  DEFAULT_EXTERNAL_COMPACTION_TRIGGER_TOKENS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@cobyte/contracts";
import { describe, expect, it } from "vite-plus/test";

import { deriveProviderInstanceEntries } from "../../providerInstances";
import {
  buildExternalCompactionSettingsUpdate,
  evaluateExternalCompactionTargetStatus,
  EXTERNAL_COMPACTION_RAW_TOOL_TURNS_BOUNDS,
  EXTERNAL_COMPACTION_SUMMARY_BUDGET_BOUNDS,
  EXTERNAL_COMPACTION_TRIGGER_BOUNDS,
  parseExternalCompactionInteger,
  pickInitialExternalCompactionAnchor,
} from "./providerExternalCompaction.logic";

function makeProvider(input: {
  readonly id: string;
  readonly driver?: string;
  readonly enabled?: boolean;
  readonly status?: ServerProvider["status"];
  readonly supportsTextGeneration?: boolean;
  readonly models?: ReadonlyArray<{ slug: string; supportsTextGeneration?: boolean }>;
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
      capabilities: null,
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
  });

  it("preserves defaults and untouched fields when patching external compaction settings", () => {
    const enabled = buildExternalCompactionSettingsUpdate(undefined, { enabled: true });
    expect(enabled).toEqual({
      enabled: true,
      triggerContextTokens: DEFAULT_EXTERNAL_COMPACTION_TRIGGER_TOKENS,
      rawToolOutputRecentTurns: DEFAULT_EXTERNAL_COMPACTION_RAW_TOOL_RECENT_TURNS,
      modelSelection: null,
      summaryMaxTokens: DEFAULT_EXTERNAL_COMPACTION_SUMMARY_MAX_TOKENS,
    });

    const updated = buildExternalCompactionSettingsUpdate(
      { externalCompaction: enabled },
      { triggerContextTokens: 80_000, rawToolOutputRecentTurns: 2 },
    );
    expect(updated.enabled).toBe(true);
    expect(updated.triggerContextTokens).toBe(80_000);
    expect(updated.rawToolOutputRecentTurns).toBe(2);
    expect(updated.summaryMaxTokens).toBe(DEFAULT_EXTERNAL_COMPACTION_SUMMARY_MAX_TOKENS);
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
});
