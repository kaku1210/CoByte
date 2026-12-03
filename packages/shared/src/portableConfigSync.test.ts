import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings,
} from "@cobyte/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  PORTABLE_CONFIG_BUNDLE_FORMAT,
  buildSuggestedProviderMappings,
  extractPortableClientSettings,
  extractPortablePluginsSnapshot,
  extractPortableSettingsSnapshot,
  materializeImportedSettings,
  mergePortablePluginConfig,
  parsePortableConfigBundle,
} from "./portableConfigSync.ts";

describe("portableConfigSync", () => {
  it("strips plaintext secrets, secretRefs, environment vars, and machine paths on export", () => {
    const encodedSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultCoordinatorRoleTemplateId: "fable_5_2_resident_auto",
      coordinatorRoleTemplates: {
        fable_5_2_resident_auto: {
          name: "Fable 5.2 Resident Auto",
          description: "Hybrid L0/L1/L2 coordinator",
          mode: "code",
          tierModels: {
            L0: { instanceId: "fable_src", model: "fable-5.2" },
            L1: { instanceId: "gemini_src", model: "gemini-4-neon" },
            L2: { instanceId: "gemini_src", model: "gemini-4-hydrogen" },
          },
          preferDelegation: true,
          delegationStrategy: "tiered",
          instructions: "",
          externalCompactionTriggerTokens: 85_000,
        },
      },
      providerInstances: {
        fable_src: {
          driver: "codex",
          displayName: "FableAI Primary",
          enabled: true,
          environment: [
            {
              name: "OPENAI_API_KEY",
              value: "sk-proj-secret12345678901234567890",
              sensitive: true,
            },
          ],
          config: {
            apiKey: "sk-proj-secret12345678901234567890",
            binaryPath: "C:\\Users\\alice\\bin\\codex.exe",
            baseUrl: "https://api.example.com/v1",
            customModels: ["fable-5.2"],
          },
          externalCompaction: {
            enabled: true,
            triggerContextTokens: 85_000,
            targetContextTokens: 65_000,
            preserveRecentTurns: 4,
            rawToolOutputRecentTurns: 2,
            modelSelection: { instanceId: "gemini_src", model: "gemini-4-hydrogen" },
            summaryMaxTokens: 2_500,
            midTurnBreakContextTokens: 95_000,
            midTurnMaxToolCalls: 30,
            midTurnMaxAutoContinuations: 2,
          },
        },
        gemini_src: {
          driver: "antigravity",
          displayName: "Gemini Ultra",
          enabled: true,
          config: {
            baseUrl: "https://user:pass@secret.example.com/v1",
            customModels: ["gemini-4-neon", "gemini-4-hydrogen"],
          },
        },
      },
      textGenerators: {
        tg_secret: {
          kind: "openaiCompatible",
          baseUrl: "https://api.example.com/v1",
          apiKey: "sk-proj-should-never-export",
          enabled: true,
        },
      },
    };

    const snapshot = extractPortableSettingsSnapshot(encodedSettings);
    const serialized = JSON.stringify(snapshot);

    expect(serialized).not.toContain("sk-proj-");
    expect(serialized).not.toContain("codex.exe");
    expect(serialized).not.toContain("user:pass@");
    expect(serialized).not.toContain("textGenerators");
    expect(snapshot.strippedFieldCount).toBeGreaterThanOrEqual(4);

    const fable = snapshot.providers.find((p) => p.sourceInstanceId === "fable_src");
    expect(fable?.safeConfig).toEqual({
      baseUrl: "https://api.example.com/v1",
      customModels: ["fable-5.2"],
    });
    expect(fable?.externalCompaction?.midTurnBreakContextTokens).toBe(95_000);
    expect(fable?.externalCompaction?.midTurnMaxToolCalls).toBe(30);
    expect(fable?.referencedBy).toContain("template:fable_5_2_resident_auto.L0");

    const gemini = snapshot.providers.find((p) => p.sourceInstanceId === "gemini_src");
    expect(gemini?.safeConfig).toEqual({
      customModels: ["gemini-4-neon", "gemini-4-hydrogen"],
    });
    expect(gemini?.referencedBy).toContain("externalCompaction:fable_src");
  });

  it("suggests mapping matching local providers and creating unconfigured stubs for unmatched ones", () => {
    const snapshot = extractPortableSettingsSnapshot({
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        gemini_src: { driver: "antigravity", displayName: "Gemini Work", enabled: true },
        fable_src: { driver: "codex", displayName: "FableAI", enabled: true },
        claude_src: { driver: "claudeAgent", displayName: "Claude", enabled: true },
      },
    });

    const suggestions = buildSuggestedProviderMappings(snapshot.providers, [
      {
        instanceId: "gemini_local",
        driver: "antigravity",
        displayName: "Local Gemini",
        enabled: true,
      },
      {
        instanceId: "claude_src",
        driver: "claudeAgent",
        displayName: "Local Claude",
        enabled: true,
      },
    ]);

    const bySource = new Map(suggestions.map((s) => [s.sourceInstanceId, s]));
    expect(bySource.get("claude_src")?.defaultDecision).toEqual({
      mode: "map_existing",
      targetInstanceId: "claude_src",
      updateExternalCompaction: false,
    });
    expect(bySource.get("gemini_src")?.defaultDecision).toEqual({
      mode: "map_existing",
      targetInstanceId: "gemini_local",
      updateExternalCompaction: false,
    });
    expect(bySource.get("fable_src")?.defaultDecision).toEqual({
      mode: "create_stub",
      targetInstanceId: "fable_src",
      displayName: "FableAI",
    });
  });

  it("rewrites all coordinator, profile, review, and external compaction provider IDs on import", () => {
    const snapshot = extractPortableSettingsSnapshot({
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection: { instanceId: "fable_src", model: "fable-5.2" },
      fallbackModelSelection: { instanceId: "skipped_src", model: "legacy-1" },
      textGenerationModelSelection: { instanceId: "fable_src", model: "fable-5.2" },
      coordinatorRoleTemplates: {
        fable_5_2_resident_auto: {
          name: "Fable 5.2 Resident",
          description: "",
          mode: "code",
          tierModels: {
            L0: { instanceId: "fable_src", model: "fable-5.2" },
            L1: { instanceId: "gemini_src", model: "gemini-4-neon" },
            L2: { instanceId: "skipped_src", model: "legacy-1" },
          },
          preferDelegation: true,
          delegationStrategy: "tiered",
          instructions: "",
          externalCompactionTriggerTokens: 85_000,
        },
      },
      coordinatorModelProfiles: {
        "fable_src:fable-5.2": {
          providerInstanceId: "fable_src",
          model: "fable-5.2",
          tierClass: "premium",
          allowedRoles: ["plan", "review"],
          reviewOnly: false,
          billingMode: "pay_as_you_go",
        },
        "gemini_src:gemini-4-neon": {
          providerInstanceId: "gemini_src",
          model: "gemini-4-neon",
          tierClass: "standard",
          allowedRoles: ["execute"],
          reviewOnly: false,
          billingMode: "subscription",
        },
        "skipped_src:legacy-1": {
          providerInstanceId: "skipped_src",
          model: "legacy-1",
          tierClass: "economy",
          allowedRoles: ["execute"],
          reviewOnly: false,
          billingMode: "subscription",
        },
      },
      coordinatorReviewDefaults: {
        planReview: "auto",
        deliveryReview: "single_turn",
        singleTurnModelSelection: { instanceId: "fable_src", model: "fable-5.2" },
        reviewOnlyInstanceIds: ["fable_src", "skipped_src"],
      },
      providerInstances: {
        fable_src: {
          driver: "codex",
          displayName: "FableAI",
          enabled: true,
          externalCompaction: {
            enabled: true,
            triggerContextTokens: 85_000,
            targetContextTokens: 65_000,
            preserveRecentTurns: 4,
            rawToolOutputRecentTurns: 2,
            modelSelection: { instanceId: "gemini_src", model: "gemini-4-hydrogen" },
            summaryMaxTokens: 2_500,
            midTurnBreakContextTokens: 95_000,
            midTurnMaxToolCalls: 30,
            midTurnMaxAutoContinuations: 2,
          },
        },
        gemini_src: {
          driver: "antigravity",
          displayName: "Gemini Ultra",
          enabled: true,
        },
        skipped_src: {
          driver: "claudeAgent",
          displayName: "Unused",
          enabled: false,
        },
      },
    });

    const currentSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [ProviderInstanceId.make("gemini_local")]: {
          driver: ProviderDriverKind.make("antigravity"),
          displayName: "My Local Gemini",
          enabled: true,
          config: { homePath: "D:\\local\\antigravity" },
        },
      },
    };

    const result = materializeImportedSettings({
      currentSettings,
      snapshot,
      mappings: {
        gemini_src: { mode: "map_existing", targetInstanceId: "gemini_local" },
        fable_src: {
          mode: "create_stub",
          targetInstanceId: "fable_new_stub",
          displayName: "FableAI (Needs Key)",
        },
        skipped_src: { mode: "skip" },
      },
    });

    expect(result.mappedProviders).toHaveLength(1);
    expect(result.createdStubs).toEqual([
      {
        sourceInstanceId: "fable_src",
        targetInstanceId: "fable_new_stub",
        driver: "codex",
        displayName: "FableAI (Needs Key)",
      },
    ]);
    expect(result.skippedProviders).toEqual(["skipped_src"]);

    // Newly created stub must start disabled and have rewritten compaction modelSelection.
    const createMutation = result.providerMutations.find((m) => m.operation === "create");
    expect(createMutation).toBeDefined();
    if (createMutation && createMutation.operation === "create") {
      expect(createMutation.instanceId).toBe("fable_new_stub");
      expect(createMutation.instance.enabled).toBe(false);
      expect(createMutation.instance.externalCompaction?.modelSelection).toEqual({
        instanceId: "gemini_local",
        model: "gemini-4-hydrogen",
      });
      expect(createMutation.instance.externalCompaction?.midTurnBreakContextTokens).toBe(95_000);
    }

    // Settings patch rewrites all references and drops skipped provider cleanly.
    expect(result.settingsPatch.defaultModelSelection).toEqual({
      instanceId: "fable_new_stub",
      model: "fable-5.2",
    });
    expect(result.settingsPatch.fallbackModelSelection).toBeNull();
    const tpl = (result.settingsPatch.coordinatorRoleTemplates as Record<string, any>)
      ?.fable_5_2_resident_auto;
    expect(tpl.tierModels.L0?.instanceId).toBe("fable_new_stub");
    expect(tpl.tierModels.L1?.instanceId).toBe("gemini_local");
    expect(tpl.tierModels.L2).toBeNull();

    const profiles = result.settingsPatch.coordinatorModelProfiles as Record<string, any>;
    expect(Object.keys(profiles).sort()).toEqual([
      "fable_new_stub:fable-5.2",
      "gemini_local:gemini-4-neon",
    ]);
    expect(profiles["fable_new_stub:fable-5.2"].providerInstanceId).toBe("fable_new_stub");
    expect(result.settingsPatch.coordinatorReviewDefaults?.reviewOnlyInstanceIds).toEqual([
      "fable_new_stub",
    ]);
  });

  it("sanitizes plugin configs on export and preserves local secretRefs on merge", () => {
    const pluginsSnapshot = extractPortablePluginsSnapshot([
      {
        id: "builtin.channel-feishu",
        enabled: true,
        trust: "builtin",
        version: "0.1.0",
        config: {
          mode: "ws",
          appSecretRef: "secret:feishu_app_secret",
          appSecret: "sk-proj-should-be-stripped-1234567890",
          nested: { keep: true, token: "xoxb-1234567890-abcdef123456" },
        },
      },
    ]);

    expect(pluginsSnapshot.strippedFieldCount).toBe(3);
    expect(pluginsSnapshot.plugins[0]?.config).toEqual({
      mode: "ws",
      nested: { keep: true },
    });

    const merged = mergePortablePluginConfig(
      {
        mode: "webhook",
        appSecretRef: "secret:local_feishu_secret",
        nested: { keep: false, tokenRef: "secret:local_token" },
      },
      pluginsSnapshot.plugins[0]!.config,
    );
    expect(merged).toEqual({
      mode: "ws",
      appSecretRef: "secret:local_feishu_secret",
      nested: { keep: true, tokenRef: "secret:local_token" },
    });
  });

  it("avoids collapsing a custom same-driver provider into an exact-matched built-in provider by default", () => {
    const snapshot = extractPortableSettingsSnapshot({
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        claudeAgent: { driver: "claudeAgent", displayName: "Claude", enabled: true },
        fableAI: { driver: "claudeAgent", displayName: "FableAI", enabled: true },
      },
    });

    const suggestions = buildSuggestedProviderMappings(snapshot.providers, [
      { instanceId: "claudeAgent", driver: "claudeAgent", displayName: "Claude", enabled: true },
    ]);
    const bySource = new Map(suggestions.map((s) => [s.sourceInstanceId, s]));

    expect(bySource.get("claudeAgent")?.defaultDecision).toEqual({
      mode: "map_existing",
      targetInstanceId: "claudeAgent",
      updateExternalCompaction: false,
    });
    expect(bySource.get("fableAI")?.defaultDecision).toEqual({
      mode: "create_stub",
      targetInstanceId: "fableAI",
      displayName: "FableAI",
    });
    expect(bySource.get("fableAI")?.matchingLocalInstanceIds).toEqual(["claudeAgent"]);
  });

  it("extracts allowlisted client settings and parses single-file JSON bundles", () => {
    const extracted = extractPortableClientSettings({
      language: "zh-CN",
      chatWidth: "wide",
      sendShortcut: "mod-enter",
      browserProfiles: [{ id: "work", name: "Work" }],
      onboardingCompletedAt: "2026-12-01T00:00:00.000Z",
    });
    expect(extracted.clientSettings).toEqual({
      language: "zh-CN",
      chatWidth: "wide",
      sendShortcut: "mod-enter",
    });

    const settings = extractPortableSettingsSnapshot({
      ...DEFAULT_SERVER_SETTINGS,
      defaultRuntimeMode: "auto-accept-edits",
      providerInstances: {
        fableAI: { driver: "claudeAgent", displayName: "FableAI", enabled: true },
      },
    });
    expect(settings.portableSettings.defaultRuntimeMode).toBe("auto-accept-edits");

    const parsed = parsePortableConfigBundle(
      JSON.stringify({
        format: PORTABLE_CONFIG_BUNDLE_FORMAT,
        schemaVersion: 1,
        manifest: {
          schemaVersion: 1,
          exportedAt: "2026-12-03T05:00:00.000Z",
          sourceHost: "workstation-a",
          sections: {
            settings: true,
            clientSettings: true,
            plugins: false,
            keybindings: false,
            themes: false,
          },
          summary: {
            providersCount: 1,
            coordinatorTemplatesCount: 0,
            coordinatorProfilesCount: 0,
            clientSettingsCount: 3,
            pluginsCount: 0,
            keybindingsCount: 0,
            themesCount: 0,
            strippedFieldCount: 0,
          },
          secretAuditPassed: true,
        },
        settings,
        clientSettings: extracted.clientSettings,
        plugins: null,
        keybindings: [],
        themes: [
          { fileName: "../escape.json", content: {} },
          { fileName: "nord.json", content: { name: "Nord" } },
        ],
      }),
    );

    expect(parsed.manifest.sourceHost).toBe("workstation-a");
    expect(parsed.manifest.sections.clientSettings).toBe(true);
    expect(parsed.manifest.summary.clientSettingsCount).toBe(3);
    expect(parsed.themes).toEqual([{ fileName: "nord.json", content: { name: "Nord" } }]);

    expect(() => parsePortableConfigBundle({ format: "unknown", schemaVersion: 1 })).toThrow(
      /Unsupported portable config bundle format/,
    );
  });
});
