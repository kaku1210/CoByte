// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Integration test exercises local bare Git repo and temp directories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceMutation,
  type ServerSettings,
  type ServerSettingsPatch,
  type ServerUpsertKeybindingInput,
} from "@cobyte/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { it } from "@effect/vitest";
import { afterEach, describe, expect } from "vite-plus/test";

import { applyProviderInstanceMutation } from "../serverSettings.ts";
import type { PluginControlPlaneService } from "./PluginControlPlane.ts";
import {
  applyPortableConfigSyncImport,
  configurePortableConfigSync,
  exportPortableConfigBundle,
  getPortableConfigSyncStatus,
  inspectPortableConfigBundle,
  previewPortableConfigExport,
  pullInspectPortableConfigSync,
  pushPortableConfigSync,
  type PortableConfigSyncDependencies,
} from "./PortableConfigSyncService.ts";

const tempDirs: Array<string> = [];

function mkTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && NodeFS.existsSync(dir)) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createFakeHost(initial: {
  readonly stateDir: string;
  readonly settings: ServerSettings;
  readonly plugins: Array<{
    id: string;
    enabled: boolean;
    trust: string;
    version: string;
    config: Record<string, unknown>;
    approved?: boolean;
  }>;
}): {
  readonly deps: PortableConfigSyncDependencies;
  readonly getSettings: () => ServerSettings;
  readonly getUpsertedKeybindings: () => ReadonlyArray<ServerUpsertKeybindingInput>;
  readonly getPlugins: () => ReadonlyArray<{ id: string; enabled: boolean; config: unknown }>;
  readonly getAudits: () => ReadonlyArray<Record<string, unknown>>;
} {
  let settings = initial.settings;
  const plugins = initial.plugins.map((p) => ({
    ...p,
    config: structuredClone(p.config),
  }));
  const upsertedKeybindings: Array<ServerUpsertKeybindingInput> = [];
  const audits: Array<Record<string, unknown>> = [];

  const serverSettings = {
    getSettings: Effect.sync(() => settings),
    updateSettings: (patch: ServerSettingsPatch) =>
      Effect.sync(() => {
        settings = {
          ...settings,
          ...(patch as Partial<ServerSettings>),
        };
        return settings;
      }),
    updateProviderInstance: (mutation: ProviderInstanceMutation, patch?: ServerSettingsPatch) =>
      Effect.sync(() => {
        settings = applyProviderInstanceMutation(settings, mutation);
        if (patch) {
          settings = {
            ...settings,
            ...(patch as Partial<ServerSettings>),
          };
        }
        return settings;
      }),
  } as unknown as NonNullable<PortableConfigSyncDependencies["serverSettings"]>;

  const keybindings = {
    upsertKeybindingRule: (rule: ServerUpsertKeybindingInput) =>
      Effect.sync(() => {
        upsertedKeybindings.push(rule);
        return { keybindings: [], issues: [] };
      }),
  } as unknown as NonNullable<PortableConfigSyncDependencies["keybindings"]>;

  const controlPlane = {
    stateDir: initial.stateDir,
    approvals: {
      recordAudit: (event: Readonly<Record<string, unknown>>) =>
        Effect.sync(() => {
          audits.push({ ...event });
        }),
    },
    getState: () =>
      Effect.sync(() => ({
        plugins: plugins.map((p) => ({
          id: p.id,
          name: p.id,
          version: p.version,
          revision: 1,
          execution: "trusted-worker",
          trust: p.trust,
          status: p.enabled ? ("active" as const) : ("disabled" as const),
          enabled: p.enabled,
          approved: p.approved ?? true,
          config: p.config,
        })),
      })),
    patchPluginConfig: (input: { pluginId: string; patch: Readonly<Record<string, unknown>> }) =>
      Effect.sync(() => {
        const entry = plugins.find((p) => p.id === input.pluginId);
        if (entry) {
          entry.config = { ...entry.config, ...input.patch };
        }
        return {
          status: "applied" as const,
          pluginId: input.pluginId,
          enabled: entry?.enabled ?? false,
          pluginStatus: "active" as const,
          config: entry?.config ?? {},
          activeRevision: 2,
          mtimeMs: 1_700_000_000_000,
        };
      }),
    setPluginEnabled: (input: { pluginId: string; enabled: boolean }) =>
      Effect.sync(() => {
        const entry = plugins.find((p) => p.id === input.pluginId);
        if (entry) {
          entry.enabled = input.enabled;
        }
        return {
          status: "applied" as const,
          pluginId: input.pluginId,
          enabled: input.enabled,
          pluginStatus: input.enabled ? ("active" as const) : ("disabled" as const),
          config: entry?.config ?? {},
          activeRevision: 2,
          mtimeMs: 1_700_000_000_000,
        };
      }),
  } as unknown as PluginControlPlaneService;

  return {
    deps: {
      stateDir: initial.stateDir,
      controlPlane,
      serverSettings,
      keybindings,
    },
    getSettings: () => settings,
    getUpsertedKeybindings: () => upsertedKeybindings,
    getPlugins: () => plugins.map((p) => ({ id: p.id, enabled: p.enabled, config: p.config })),
    getAudits: () => audits,
  };
}

describe("PortableConfigSyncService", () => {
  it.effect(
    "exports secret-free config to a bare Git remote and imports on a second machine with provider mapping",
    () =>
      Effect.gen(function* () {
        const bareRemoteDir = mkTempDir("cobyte-sync-remote-");
        NodeChildProcess.execFileSync("git", ["init", "--bare", "-b", "main"], {
          cwd: bareRemoteDir,
          stdio: "ignore",
        });

        const machineADir = mkTempDir("cobyte-sync-a-");
        const machineBDir = mkTempDir("cobyte-sync-b-");

        // Seed Machine A themes and keybindings on disk.
        NodeFS.mkdirSync(NodePath.join(machineADir, "themes"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(machineADir, "themes", "midnight.json"),
          JSON.stringify({ name: "Midnight", appearance: "dark", accent: "#38bdf8" }),
          "utf8",
        );
        NodeFS.writeFileSync(
          NodePath.join(machineADir, "keybindings.json"),
          JSON.stringify([{ key: "mod+shift+k", command: "chat.new" }]),
          "utf8",
        );

        const hostA = createFakeHost({
          stateDir: machineADir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            defaultModelSelection: {
              instanceId: ProviderInstanceId.make("fable_a"),
              model: "fable-5.2",
            },
            textGenerationModelSelection: {
              instanceId: ProviderInstanceId.make("gemini_a"),
              model: "gemini-4-hydrogen",
            },
            coordinatorRoleTemplates: {
              fable_5_2_resident_auto: {
                name: "Fable 5.2 Resident",
                description: "Hybrid L0/L1/L2",
                mode: "code",
                tierModels: {
                  L0: { instanceId: ProviderInstanceId.make("fable_a"), model: "fable-5.2" },
                  L1: { instanceId: ProviderInstanceId.make("gemini_a"), model: "gemini-4-neon" },
                  L2: { instanceId: ProviderInstanceId.make("unused_a"), model: "claude-sonnet" },
                },
                preferDelegation: true,
                delegationStrategy: "tiered",
                instructions: "",
                externalCompactionTriggerTokens: 85_000,
              },
            } as ServerSettings["coordinatorRoleTemplates"],
            providerInstances: {
              [ProviderInstanceId.make("fable_a")]: {
                driver: ProviderDriverKind.make("codex"),
                displayName: "FableAI Primary",
                enabled: true,
                environment: [
                  {
                    name: "OPENAI_API_KEY",
                    value: "sk-proj-supersecretkey12345678901234567890",
                    sensitive: true,
                  },
                ],
                config: {
                  apiKey: "sk-proj-supersecretkey12345678901234567890",
                  binaryPath: "C:\\Users\\alice\\codex.exe",
                  customModels: ["fable-5.2"],
                },
                externalCompaction: {
                  enabled: true,
                  triggerContextTokens: 85_000,
                  rawToolOutputRecentTurns: 2,
                  modelSelection: {
                    instanceId: ProviderInstanceId.make("gemini_a"),
                    model: "gemini-4-hydrogen",
                  },
                  summaryMaxTokens: 2_500,
                  midTurnBreakContextTokens: 95_000,
                  midTurnMaxToolCalls: 30,
                  midTurnMaxAutoContinuations: 2,
                },
              },
              [ProviderInstanceId.make("gemini_a")]: {
                driver: ProviderDriverKind.make("antigravity"),
                displayName: "Gemini Ultra A",
                enabled: true,
              },
              [ProviderInstanceId.make("unused_a")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                displayName: "Old Claude",
                enabled: false,
              },
            },
          },
          plugins: [
            {
              id: "builtin.egress-guard",
              enabled: false,
              trust: "builtin",
              version: "0.1.0",
              config: { mode: "audit-only" },
            },
            {
              id: "builtin.token-optimizer",
              enabled: true,
              trust: "builtin",
              version: "0.1.0",
              config: {
                retentionDays: 14,
                apiToken: "ghp_123456789012345678901234567890123456",
              },
            },
          ],
        });

        // Configure Machine A and push to bare Git remote.
        const cfgA = yield* configurePortableConfigSync(hostA.deps, {
          remoteUrl: bareRemoteDir,
          branch: "main",
        });
        expect(cfgA.config.remoteUrl).toBe(bareRemoteDir);

        const preview = yield* previewPortableConfigExport(hostA.deps);
        expect(preview.secretAuditPassed).toBe(true);
        expect(preview.strippedFieldCount).toBeGreaterThanOrEqual(3);

        const pushed = yield* pushPortableConfigSync(hostA.deps, { pushRemote: true });
        expect(pushed.committed).toBe(true);
        expect(pushed.pushed).toBe(true);
        expect(pushed.commitSha).toBeTruthy();

        // Ensure zero secrets landed in the Git repo files.
        const exportedSettingsText = NodeFS.readFileSync(
          NodePath.join(pushed.repoDir, "settings.portable.json"),
          "utf8",
        );
        const exportedPluginsText = NodeFS.readFileSync(
          NodePath.join(pushed.repoDir, "plugins.portable.json"),
          "utf8",
        );
        expect(exportedSettingsText).not.toContain("sk-proj-");
        expect(exportedSettingsText).not.toContain("codex.exe");
        expect(exportedPluginsText).not.toContain("ghp_");

        // Set up Machine B with its own local Antigravity provider and local plugin secretRef.
        const hostB = createFakeHost({
          stateDir: machineBDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              [ProviderInstanceId.make("gemini_b")]: {
                driver: ProviderDriverKind.make("antigravity"),
                displayName: "Local Gemini B",
                enabled: true,
                config: { homePath: "D:\\machine-b\\antigravity" },
              },
            },
          },
          plugins: [
            {
              id: "builtin.egress-guard",
              enabled: true,
              trust: "builtin",
              version: "0.1.0",
              config: { mode: "strict" },
            },
            {
              id: "builtin.token-optimizer",
              enabled: false,
              trust: "builtin",
              version: "0.1.0",
              config: {
                retentionDays: 7,
                webhookSecretRef: "secret:local_machine_b_secret",
              },
            },
          ],
        });

        yield* configurePortableConfigSync(hostB.deps, {
          remoteUrl: bareRemoteDir,
          branch: "main",
        });

        const inspect = yield* pullInspectPortableConfigSync(hostB.deps, { pullRemote: true });
        expect(inspect.pulledFromRemote).toBe(true);
        expect(inspect.secretAuditPassed).toBe(true);
        expect(inspect.themeFiles).toEqual(["midnight.json"]);
        expect(inspect.keybindingsCount).toBe(1);

        const bySource = new Map(inspect.suggestedMappings.map((m) => [m.sourceInstanceId, m]));
        expect(bySource.get("gemini_a")?.defaultDecision).toMatchObject({
          mode: "map_existing",
          targetInstanceId: "gemini_b",
        });
        expect(bySource.get("fable_a")?.defaultDecision).toMatchObject({
          mode: "create_stub",
          targetInstanceId: "fable_a",
        });

        const applied = yield* applyPortableConfigSyncImport(hostB.deps, {
          sections: { settings: true, plugins: true, keybindings: true, themes: true },
          providerMappings: {
            gemini_a: { mode: "map_existing", targetInstanceId: "gemini_b" },
            fable_a: {
              mode: "create_stub",
              targetInstanceId: "fable_b_stub",
              displayName: "FableAI (Configure Key)",
            },
            unused_a: { mode: "skip" },
          },
        });

        expect(applied.appliedSections).toEqual(["settings", "plugins", "keybindings", "themes"]);
        expect(applied.createdStubs).toEqual([
          {
            sourceInstanceId: "fable_a",
            targetInstanceId: "fable_b_stub",
            driver: "codex",
            displayName: "FableAI (Configure Key)",
          },
        ]);
        expect(applied.skippedProviders).toEqual(["unused_a"]);
        expect(applied.themesImported).toEqual(["midnight.json"]);
        expect(applied.keybindingsApplied).toBe(1);

        // Verify Machine B settings & providers.
        const settingsB = hostB.getSettings();
        const localGemini = settingsB.providerInstances[ProviderInstanceId.make("gemini_b")];
        expect(localGemini?.config).toEqual({ homePath: "D:\\machine-b\\antigravity" });

        const newStub = settingsB.providerInstances[ProviderInstanceId.make("fable_b_stub")];
        expect(newStub?.enabled).toBe(false);
        expect(newStub?.driver).toBe("codex");
        expect(newStub?.externalCompaction?.modelSelection).toEqual({
          instanceId: "gemini_b",
          model: "gemini-4-hydrogen",
        });
        expect(newStub?.externalCompaction?.midTurnBreakContextTokens).toBe(95_000);
        expect(newStub?.externalCompaction?.midTurnMaxToolCalls).toBe(30);

        const tplB = (settingsB.coordinatorRoleTemplates as Record<string, any>)
          .fable_5_2_resident_auto;
        expect(tplB.tierModels.L0?.instanceId).toBe("fable_b_stub");
        expect(tplB.tierModels.L1?.instanceId).toBe("gemini_b");
        expect(tplB.tierModels.L2).toBeNull();

        // Verify Egress Guard stayed strict & enabled, while token-optimizer merged cleanly keeping local secretRef.
        const pluginsB = hostB.getPlugins();
        const egressB = pluginsB.find((p) => p.id === "builtin.egress-guard");
        expect(egressB?.enabled).toBe(true);
        expect(egressB?.config).toEqual({ mode: "strict" });

        const optB = pluginsB.find((p) => p.id === "builtin.token-optimizer");
        expect(optB?.enabled).toBe(true);
        expect(optB?.config).toEqual({
          retentionDays: 14,
          webhookSecretRef: "secret:local_machine_b_secret",
        });

        // Verify theme file landed on disk.
        expect(NodeFS.existsSync(NodePath.join(machineBDir, "themes", "midnight.json"))).toBe(true);

        const statusB = yield* getPortableConfigSyncStatus(hostB.deps);
        expect(statusB.hasSnapshot).toBe(true);
        expect(statusB.config.lastImportAt).toBeTruthy();
      }),
  );

  it.effect(
    "rejects tampered snapshots containing plaintext secrets and credentialed remote URLs",
    () =>
      Effect.gen(function* () {
        const stateDir = mkTempDir("cobyte-sync-tamper-");
        const host = createFakeHost({
          stateDir,
          settings: DEFAULT_SERVER_SETTINGS,
          plugins: [],
        });

        const badRemoteExit = yield* Effect.exit(
          configurePortableConfigSync(host.deps, {
            remoteUrl: "https://user:ghp_secret@github.com/org/repo.git",
          }),
        );
        expect(Exit.isFailure(badRemoteExit)).toBe(true);
        if (Exit.isFailure(badRemoteExit)) {
          expect(String(badRemoteExit.cause)).toMatch(/must not embed plaintext credentials/i);
        }

        const repoDir = NodePath.join(stateDir, "config-sync");
        NodeFS.mkdirSync(repoDir, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(repoDir, "cobyte-sync-manifest.json"),
          JSON.stringify({
            schemaVersion: 1,
            exportedAt: "2026-12-03T10:00:00.000Z",
            sourceHost: "attacker",
            sections: { settings: true, plugins: false, keybindings: false, themes: false },
            summary: {
              providersCount: 0,
              coordinatorTemplatesCount: 0,
              coordinatorProfilesCount: 0,
              pluginsCount: 0,
              keybindingsCount: 0,
              themesCount: 0,
              strippedFieldCount: 0,
            },
            secretAuditPassed: true,
          }),
          "utf8",
        );
        NodeFS.writeFileSync(
          NodePath.join(repoDir, "settings.portable.json"),
          JSON.stringify({
            schemaVersion: 1,
            portableSettings: {
              apiKey: "sk-proj-leakedtoken12345678901234567890",
            },
            providers: [],
            strippedFieldCount: 0,
          }),
          "utf8",
        );

        const inspect = yield* pullInspectPortableConfigSync(host.deps);
        expect(inspect.secretAuditPassed).toBe(false);
        expect(inspect.secretViolation).toBeTruthy();

        const importExit = yield* Effect.exit(applyPortableConfigSyncImport(host.deps, {}));
        expect(Exit.isFailure(importExit)).toBe(true);
        if (Exit.isFailure(importExit)) {
          expect(String(importExit.cause)).toMatch(/zero-secret gate/i);
        }
      }),
  );

  it.effect(
    "exports, inspects, and imports a single-file JSON bundle with provider mapping and client UI preferences",
    () =>
      Effect.gen(function* () {
        const machineADir = mkTempDir("cobyte-bundle-a-");
        const machineBDir = mkTempDir("cobyte-bundle-b-");
        const exportDir = mkTempDir("cobyte-bundle-file-");

        const hostA = createFakeHost({
          stateDir: machineADir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            defaultRuntimeMode: "auto-accept-edits",
            defaultModelSelection: {
              instanceId: ProviderInstanceId.make("fableAI"),
              model: "fable-5.2",
            },
            providerInstances: {
              [ProviderInstanceId.make("claudeAgent")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                displayName: "Claude Official",
                enabled: true,
              },
              [ProviderInstanceId.make("fableAI")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                displayName: "FableAI Proxy",
                enabled: true,
                environment: [
                  {
                    name: "ANTHROPIC_API_KEY",
                    value: "sk-ant-should-never-appear-1234567890",
                    sensitive: true,
                  },
                ],
                config: {
                  baseUrl: "https://fable.example.com",
                  apiKey: "sk-ant-should-never-appear-1234567890",
                },
              },
            },
          },
          plugins: [
            {
              id: "builtin.token-optimizer",
              enabled: true,
              trust: "builtin",
              version: "0.1.0",
              config: { steadyStateTargetPct: 92 },
            },
          ],
        });

        const exported = yield* exportPortableConfigBundle(hostA.deps, {
          clientSettings: {
            language: "zh-CN",
            chatWidth: "wide",
            sendShortcut: "mod-enter",
            voiceMicrophones: [{ id: "device-local-mic", label: "Mic" }],
          },
        });
        expect(exported.secretAuditPassed).toBe(true);
        expect(exported.suggestedFileName).toMatch(/^cobyte-config-.*\.json$/);
        expect(exported.bundle.clientSettings).toEqual({
          language: "zh-CN",
          chatWidth: "wide",
          sendShortcut: "mod-enter",
        });
        const bundleText = JSON.stringify(exported.bundle, null, 2);
        expect(bundleText).not.toContain("sk-ant-");
        expect(bundleText).not.toContain("device-local-mic");

        const bundleFilePath = NodePath.join(exportDir, exported.suggestedFileName);
        NodeFS.writeFileSync(bundleFilePath, bundleText, "utf8");

        const hostB = createFakeHost({
          stateDir: machineBDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              [ProviderInstanceId.make("claudeAgent")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                displayName: "My Local Claude",
                enabled: true,
              },
            },
          },
          plugins: [
            {
              id: "builtin.token-optimizer",
              enabled: false,
              trust: "builtin",
              version: "0.1.0",
              config: { steadyStateTargetPct: 80 },
            },
          ],
        });

        const inspectedFromFile = yield* inspectPortableConfigBundle(hostB.deps, {
          filePath: bundleFilePath,
        });
        expect(inspectedFromFile.source).toBe("file");
        expect(inspectedFromFile.secretAuditPassed).toBe(true);
        expect(inspectedFromFile.sections.clientSettings).toBe(true);
        expect(inspectedFromFile.clientSettingsKeyCount).toBe(3);

        const bySource = new Map(
          inspectedFromFile.suggestedMappings.map((m) => [m.sourceInstanceId, m]),
        );
        expect(bySource.get("claudeAgent")?.defaultDecision.mode).toBe("map_existing");
        // Custom same-driver provider defaults to creating a separate unconfigured stub.
        expect(bySource.get("fableAI")?.defaultDecision.mode).toBe("create_stub");

        const applied = yield* applyPortableConfigSyncImport(hostB.deps, {
          filePath: bundleFilePath,
          sections: {
            settings: true,
            clientSettings: true,
            plugins: true,
            keybindings: false,
            themes: false,
          },
          providerMappings: {
            claudeAgent: { mode: "map_existing", targetInstanceId: "claudeAgent" },
            codex: { mode: "skip" },
            fableAI: {
              mode: "create_stub",
              targetInstanceId: "fable_empty_stub",
              displayName: "FableAI (Fill API Key)",
            },
          },
        });

        expect(applied.source).toBe("file");
        expect(applied.appliedSections).toEqual(["settings", "plugins", "clientSettings"]);
        expect(applied.clientSettingsPatch).toEqual({
          language: "zh-CN",
          chatWidth: "wide",
          sendShortcut: "mod-enter",
        });
        expect(applied.createdStubs).toHaveLength(1);
        expect(applied.createdStubs[0]?.targetInstanceId).toBe("fable_empty_stub");

        const settingsB = hostB.getSettings();
        expect(settingsB.defaultRuntimeMode).toBe("auto-accept-edits");
        expect(settingsB.defaultModelSelection).toEqual({
          instanceId: "fable_empty_stub",
          model: "fable-5.2",
        });
        const stub = settingsB.providerInstances[ProviderInstanceId.make("fable_empty_stub")];
        expect(stub?.enabled).toBe(false);
        expect(stub?.displayName).toBe("FableAI (Fill API Key)");
        expect(stub?.config).toEqual({ baseUrl: "https://fable.example.com" });

        // Tampered JSON file with plaintext secret is rejected cleanly.
        const poisonedPath = NodePath.join(exportDir, "poisoned.json");
        NodeFS.writeFileSync(
          poisonedPath,
          JSON.stringify({
            ...exported.bundle,
            clientSettings: {
              language: "zh-CN",
              leakedToken: "ghp_123456789012345678901234567890123456",
            },
          }),
          "utf8",
        );
        const poisonedInspect = yield* inspectPortableConfigBundle(hostB.deps, {
          filePath: poisonedPath,
        });
        expect(poisonedInspect.secretAuditPassed).toBe(false);
        const poisonedApply = yield* Effect.exit(
          applyPortableConfigSyncImport(hostB.deps, { filePath: poisonedPath }),
        );
        expect(Exit.isFailure(poisonedApply)).toBe(true);
      }),
  );
});
