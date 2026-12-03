import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  CoordinatorRoleTemplateConfig,
  DEFAULT_EXTERNAL_COMPACTION_RAW_TOOL_RECENT_TURNS,
  DEFAULT_EXTERNAL_COMPACTION_SUMMARY_MAX_TOKENS,
  DEFAULT_EXTERNAL_COMPACTION_TRIGGER_TOKENS,
  DEFAULT_PROVIDER_EXTERNAL_COMPACTION_SETTINGS,
  ProviderDriverKind,
  ProviderExternalCompactionSettings,
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "./index.ts";

const decodeCompaction = Schema.decodeUnknownSync(ProviderExternalCompactionSettings);
const decodeInstance = Schema.decodeUnknownSync(ProviderInstanceConfig);
const decodeTemplate = Schema.decodeUnknownSync(CoordinatorRoleTemplateConfig);

describe("ProviderExternalCompactionSettings contract", () => {
  it("fills sensible defaults when decoding empty or partial objects", () => {
    expect(decodeCompaction({})).toEqual(DEFAULT_PROVIDER_EXTERNAL_COMPACTION_SETTINGS);
    expect(decodeCompaction({ enabled: true })).toEqual({
      enabled: true,
      triggerContextTokens: DEFAULT_EXTERNAL_COMPACTION_TRIGGER_TOKENS,
      rawToolOutputRecentTurns: DEFAULT_EXTERNAL_COMPACTION_RAW_TOOL_RECENT_TURNS,
      modelSelection: null,
      summaryMaxTokens: DEFAULT_EXTERNAL_COMPACTION_SUMMARY_MAX_TOKENS,
    });
  });

  it("decodes explicit provider instance settings and remains backward compatible when omitted", () => {
    const legacy = decodeInstance({
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Fable",
    });
    expect(legacy.externalCompaction).toBeUndefined();

    const configured = decodeInstance({
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Fable",
      externalCompaction: {
        enabled: true,
        triggerContextTokens: 82_000,
        rawToolOutputRecentTurns: 2,
        modelSelection: {
          instanceId: ProviderInstanceId.make("antigravity_gemini_ultra_endto1217"),
          model: "gemini-4-neon",
        },
        summaryMaxTokens: 38_000,
      },
    });
    expect(configured.externalCompaction).toEqual({
      enabled: true,
      triggerContextTokens: 82_000,
      rawToolOutputRecentTurns: 2,
      modelSelection: {
        instanceId: "antigravity_gemini_ultra_endto1217",
        model: "gemini-4-neon",
      },
      summaryMaxTokens: 38_000,
    });
  });

  it("rejects out-of-range compaction parameters", () => {
    expect(() => decodeCompaction({ triggerContextTokens: 9_999 })).toThrow();
    expect(() => decodeCompaction({ triggerContextTokens: 1_000_001 })).toThrow();
    expect(() => decodeCompaction({ rawToolOutputRecentTurns: -1 })).toThrow();
    expect(() => decodeCompaction({ rawToolOutputRecentTurns: 21 })).toThrow();
    expect(() => decodeCompaction({ summaryMaxTokens: 1_999 })).toThrow();
    expect(() => decodeCompaction({ summaryMaxTokens: 120_001 })).toThrow();
    expect(() => decodeCompaction({ midTurnBreakContextTokens: 9_999 })).toThrow();
    expect(() => decodeCompaction({ midTurnBreakContextTokens: 1_000_001 })).toThrow();
    expect(() => decodeCompaction({ midTurnMaxToolCalls: 0 })).toThrow();
    expect(() => decodeCompaction({ midTurnMaxToolCalls: 501 })).toThrow();
    expect(() => decodeCompaction({ midTurnMaxAutoContinuations: -1 })).toThrow();
    expect(() => decodeCompaction({ midTurnMaxAutoContinuations: 6 })).toThrow();
  });

  it("supports backward-compatible optional mid-turn break settings including null to disable", () => {
    const withMidTurn = decodeCompaction({
      enabled: true,
      midTurnBreakContextTokens: 110_000,
      midTurnMaxToolCalls: 25,
      midTurnMaxAutoContinuations: 3,
    });
    expect(withMidTurn.midTurnBreakContextTokens).toBe(110_000);
    expect(withMidTurn.midTurnMaxToolCalls).toBe(25);
    expect(withMidTurn.midTurnMaxAutoContinuations).toBe(3);

    const disabledMidTurn = decodeCompaction({
      enabled: true,
      midTurnBreakContextTokens: null,
      midTurnMaxToolCalls: null,
      midTurnMaxAutoContinuations: 0,
    });
    expect(disabledMidTurn.midTurnBreakContextTokens).toBeNull();
    expect(disabledMidTurn.midTurnMaxToolCalls).toBeNull();
    expect(disabledMidTurn.midTurnMaxAutoContinuations).toBe(0);
  });

  it("supports optional externalCompactionTriggerTokens override on CoordinatorRoleTemplateConfig", () => {
    const base = {
      name: "Strict Coordinator",
      description: "Triggers external compaction earlier",
      mode: "code",
      tierModels: { L0: null, L1: null, L2: null },
      preferDelegation: true,
      delegationStrategy: "tiered",
      instructions: "",
    };

    const legacyTemplate = decodeTemplate(base);
    expect(legacyTemplate.externalCompactionTriggerTokens).toBeUndefined();

    const overridden = decodeTemplate({
      ...base,
      externalCompactionTriggerTokens: 65_000,
    });
    expect(overridden.externalCompactionTriggerTokens).toBe(65_000);

    expect(() =>
      decodeTemplate({
        ...base,
        externalCompactionTriggerTokens: 5_000,
      }),
    ).toThrow();
  });
});
