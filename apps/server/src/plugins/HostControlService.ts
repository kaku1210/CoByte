// @effect-diagnostics nodeBuiltinImport:off -- Local plugin scaffolding writes manifest.json and index.ts into default ~/.cobyte/plugins.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  ClientSettingsPatch,
  DEFAULT_PROVIDER_EXTERNAL_COMPACTION_SETTINGS,
  DesktopShellSettingsPatch,
  ExternalTunnelActionInput,
  LaunchEditorInput,
  ProviderExternalCompactionSettings,
  ProviderInstanceId,
  ProviderInstanceMutation,
  QuickLocalUpdateBridgePreferencesPatch,
  ServerRemoveKeybindingInput,
  ServerSettings as ServerSettingsContract,
  ServerSettingsPatch,
  ServerUpsertKeybindingInput,
  TerminalCloseInput,
  TerminalOpenInput,
  TerminalWriteInput,
  containsSecretReference,
} from "@cobyte/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as PluginKernel from "@cobyte/plugin-kernel";
import * as Keybindings from "../keybindings.ts";
import * as DatabaseStorage from "../persistence/DatabaseStorage.ts";
import * as StorageRetentionService from "../persistence/StorageRetentionService.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as StorageCleanup from "../storageCleanup.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as ExternalTunnelService from "../tunnel/ExternalTunnelService.ts";
import { BUILTIN_PLUGIN_MANIFESTS } from "./BuiltinPluginManifests.ts";
import * as BuiltinPluginRuntime from "./BuiltinPluginRuntime.ts";
import type { LegacyImportCategory, LegacySourceBrand } from "@cobyte/plugin-sdk/legacyImporter";
import type { ProviderMappingDecision } from "@cobyte/shared/portableConfigSync";
import * as DesktopShellBridge from "./DesktopShellBridge.ts";
import { loadLegacyImporter } from "./LegacyWorkspaceImporter.ts";
import * as PortableConfigSyncService from "./PortableConfigSyncService.ts";
import * as QuickLocalUpdateBridge from "./QuickLocalUpdateBridge.ts";
import type {
  ControlPlaneApprovalRequest,
  HostApprovalMutation,
  HostSystemActionKind,
} from "./PluginApprovalStore.ts";
import {
  CONTROL_PLANE_PLUGIN_ID,
  ControlPlaneError,
  type ControlPlaneActor,
  type PluginControlPlaneService,
  type UiControlCommand,
} from "./PluginControlPlane.ts";

const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const decodeClientSettingsPatch = Schema.decodeUnknownSync(ClientSettingsPatch);
const encodeServerSettings = Schema.encodeSync(ServerSettingsContract);
const decodeProviderInstanceMutation = Schema.decodeUnknownSync(ProviderInstanceMutation);
const decodeProviderInstanceId = Schema.decodeUnknownSync(ProviderInstanceId);
const decodeExternalCompactionSettings = Schema.decodeUnknownSync(
  ProviderExternalCompactionSettings,
);
const decodeUpsertKeybinding = Schema.decodeUnknownSync(ServerUpsertKeybindingInput);
const decodeRemoveKeybinding = Schema.decodeUnknownSync(ServerRemoveKeybindingInput);
const decodeExternalTunnelAction = Schema.decodeUnknownSync(ExternalTunnelActionInput);
const decodeLaunchEditor = Schema.decodeUnknownSync(LaunchEditorInput);
const decodeTerminalOpen = Schema.decodeUnknownSync(TerminalOpenInput);
const decodeTerminalWrite = Schema.decodeUnknownSync(TerminalWriteInput);
const decodeTerminalClose = Schema.decodeUnknownSync(TerminalCloseInput);
const decodeQuickLocalUpdatePatch = Schema.decodeUnknownSync(
  QuickLocalUpdateBridgePreferencesPatch,
);
const decodeDesktopShellSettingsPatch = Schema.decodeUnknownSync(DesktopShellSettingsPatch);

const VALID_LEGACY_CATEGORIES = new Set<LegacyImportCategory>([
  "settings",
  "keybindings",
  "themes",
  "stateDb",
  "attachments",
  "usageDb",
  "secrets",
  "providerAuth",
  "acpRuntime",
  "antigravitySessions",
]);

const VALID_UI_PRIMITIVES = new Set<string>([
  "Stack",
  "Row",
  "Text",
  "Badge",
  "Card",
  "Tabs",
  "Button",
  "Toggle",
  "Select",
  "Progress",
  "StreamLog",
  "TerminalView",
]);

const LOCAL_PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const BUILTIN_ID_SET = new Set<string>([
  CONTROL_PLANE_PLUGIN_ID,
  ...BUILTIN_PLUGIN_MANIFESTS.map((m) => m.id),
]);

/** Explicit high-risk ServerSettings keys requiring live local main session + human approval. */
const HIGH_RISK_SETTINGS_KEYS: ReadonlySet<string> = new Set([
  "providerInstances",
  "providers",
  "secretProviders",
  "sourceControlHosts",
  "offeredSourceControlProviders",
  "usageLimitSources",
  "textGenerators",
  "setProviderModelOrder",
  "providerModelPreferences",
  "enableProviderUpdateChecks",
  "providerHealthRefreshInterval",
  "defaultModelSelection",
  "fallbackModelSelection",
  "textGenerationModelSelection",
  "nextPromptSuggestionModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "defaultRuntimeMode",
  "requireConnectDeviceApproval",
  "enableAgentBrowserAccess",
  "projectAgentBrowserAccessOverrides",
  "enablePreviewTunnel",
  "externalTunnel",
  "guestSharingEnabled",
  "linkedEnvironmentsEnabled",
  "enableAgentDeviceAccess",
  "enableDeviceSupport",
  "deviceOnboardingCompleted",
  "deviceHosts",
  "easDeviceHosts",
  "simlockDeviceHosts",
  "simlockDeviceHostsEnabled",
  "observability",
  "defaultProjectScripts",
  "projectScriptOverrides",
  "projectSettingsOverrides",
  "worktreesDirectory",
]);

const LOW_RISK_SETTINGS_SAFE_KEYS: ReadonlySet<string> = new Set([
  "defaultTheme",
  "defaultThemeSetAt",
  "defaultAppearance",
  "defaultAppearanceSetAt",
  "responseStreamingMode",
  "agentFeedback",
  "continueThreadsAfterServerUpdate",
  "keepAwakeWhileAgentsWork",
  "sidebarAutoSettleAfterDays",
  "sidebarAutoSettleKeepPullRequests",
  "sidebarAutoSettleOnMerge",
  "idleCompaction",
  "compactIdleThreads",
  "autoResumeLimitedThreads",
  "snoozeLimitedThreads",
  "snoozePresets",
  "hiddenThreadTags",
  "hideTaggedThreads",
  "workflowsEnabled",
  "workflowSkippedRunsKept",
  "promptSuggestionsEnabled",
  "nextPromptSuggestionsEnabled",
  "backgroundActivity",
  "backgroundActivityProfile",
  "automaticGitFetchInterval",
  "environmentIcon",
  "defaultThreadEnvMode",
  "newWorktreesStartFromOrigin",
  "worktreeSubmodules",
  "addProjectBaseDirectory",
  "ghqCloneLayout",
  "threadTitleInstructions",
  "branchNamingMode",
  "branchNamePrefix",
  "branchNameInstructions",
  "removeAgentCreditsOnMerge",
  "sourceControlWritingStyle",
  "reviewGuidesEnabled",
  "reviewGuideInstructions",
  "pullRequestMergeMethod",
  "usageHistoryRetentionDays",
  "usagePriceOverrides",
  "usageModelAliases",
  "coordinatorRoleTemplates",
  "defaultCoordinatorRoleTemplateId",
  "coordinatorModelProfiles",
  "coordinatorReviewDefaults",
  "usageBillingPlans",
  "favorites",
  "setModelFavorites",
  "setModelsHidden",
  "fastWorktreeCheckout",
  "defaultAutoPull",
  "projectAutoPullOverrides",
  "worktreeCleanup",
  "storageCleanup",
]);

const FAIL_SAFE_HIGH_RISK_SUBSTRINGS = [
  "secret",
  "token",
  "provider",
  "host",
  "tunnel",
  "device",
  "runtimemode",
  "policy",
  "otlp",
  "observability",
  "credential",
  "browseraccess",
  "guestsharing",
  "linkedenvironments",
  "modelselection",
  "projectscript",
  "textgenerator",
] as const;

/** High-risk ClientSettings keys requiring human approval (token routing, browser profiles/links, desktop capture). */
const HIGH_RISK_CLIENT_SETTINGS_KEYS: ReadonlySet<string> = new Set([
  "loadBalancingEnabled",
  "loadBalancingWeights",
  "browserProfiles",
  "browserDefaultProfileId",
  "browserSearchEngine",
  "browserCustomSearchUrl",
  "browserLinkTarget",
  "snapShotEnabled",
  "snapShotIncludeAccessibility",
]);

function classifyClientSettingsPatchRisk(patch: Readonly<Record<string, unknown>>): {
  readonly highRiskKeys: ReadonlyArray<string>;
  readonly reasons: ReadonlyArray<string>;
} {
  const highRiskKeys: Array<string> = [];
  const reasons: Array<string> = [];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (HIGH_RISK_CLIENT_SETTINGS_KEYS.has(key)) {
      highRiskKeys.push(key);
      reasons.push(`high-risk-client-setting:${key}`);
      continue;
    }
    const lower = key.toLowerCase();
    if (FAIL_SAFE_HIGH_RISK_SUBSTRINGS.some((token) => lower.includes(token))) {
      highRiskKeys.push(key);
      reasons.push(`high-risk-client-setting:${key}`);
    }
  }
  return { highRiskKeys, reasons };
}

function classifyServerSettingsPatchRisk(patch: Readonly<Record<string, unknown>>): {
  readonly highRiskKeys: ReadonlyArray<string>;
  readonly reasons: ReadonlyArray<string>;
} {
  const highRiskKeys: Array<string> = [];
  const reasons: Array<string> = [];

  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (HIGH_RISK_SETTINGS_KEYS.has(key)) {
      highRiskKeys.push(key);
      reasons.push(`high-risk-setting:${key}`);
      continue;
    }
    if (!LOW_RISK_SETTINGS_SAFE_KEYS.has(key)) {
      const lower = key.toLowerCase();
      if (FAIL_SAFE_HIGH_RISK_SUBSTRINGS.some((token) => lower.includes(token))) {
        highRiskKeys.push(key);
        reasons.push(`fail-safe-high-risk-setting:${key}`);
      }
    }
  }

  if (containsSecretReference(patch)) {
    reasons.push("contains-secret-reference");
  }

  return { highRiskKeys, reasons };
}

function isSafeInternalRoutePath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return false;
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return false;
  if (trimmed.includes("://") || trimmed.includes("\\")) return false;
  if (/[\r\n\0]/.test(trimmed)) return false;
  if (/^\s*(javascript|data|vbscript):/i.test(trimmed)) return false;
  return true;
}

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateDockPanelNode(node: unknown, depth = 0): string | undefined {
  if (depth > 8) return "UI dock panel node nesting depth exceeds limit (8).";
  if (!isPlainObject(node)) return "UI dock panel node must be a JSON object.";
  if (typeof node.t !== "string" || !VALID_UI_PRIMITIVES.has(node.t)) {
    return `Unsupported plugin UI primitive "${String(node.t)}". Allowed primitives: ${[...VALID_UI_PRIMITIVES].join(", ")}.`;
  }
  if (node.c !== undefined) {
    if (!Array.isArray(node.c)) return 'UI node children "c" must be an array.';
    for (const child of node.c) {
      const err = validateDockPanelNode(child, depth + 1);
      if (err) return err;
    }
  }
  return undefined;
}

function validateLegacyCategories(
  raw: ReadonlyArray<string> | undefined,
): ReadonlyArray<LegacyImportCategory> | undefined {
  if (!raw || raw.length === 0) return undefined;
  const out: Array<LegacyImportCategory> = [];
  for (const item of raw) {
    if (!VALID_LEGACY_CATEGORIES.has(item as LegacyImportCategory)) {
      return undefined;
    }
    if (!out.includes(item as LegacyImportCategory)) {
      out.push(item as LegacyImportCategory);
    }
  }
  return out;
}

function redactAndEncodeSettings(settings: ServerSettingsContract) {
  const redacted = ServerSettings.redactServerSettingsForClient(settings, {
    secretReferences: true,
    httpUsageLimitSources: true,
  });
  return encodeServerSettings(redacted);
}

function extractPatchPreviewBefore(
  redactedSettings: Readonly<Record<string, unknown>>,
  patch: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const before: Record<string, unknown> = {};
  for (const key of Object.keys(patch)) {
    before[key] = redactedSettings[key];
  }
  return before;
}

function actorToLabel(actor: ControlPlaneActor): string {
  if (actor.kind === "host-client") return `host:${actor.actorId}`;
  if (actor.kind === "mcp-main-thread") return `mcp-main:${actor.threadId}`;
  return `mcp:${actor.actorId}`;
}

function formatCauseMessage(cause: unknown): string {
  if (cause instanceof Error && cause.message.trim().length > 0) return cause.message;
  if (
    isPlainObject(cause) &&
    typeof cause.message === "string" &&
    cause.message.trim().length > 0
  ) {
    return cause.message;
  }
  if (isPlainObject(cause) && typeof cause.reason === "string" && cause.reason.trim().length > 0) {
    return cause.reason;
  }
  return String(cause);
}

function decodeOrFail<A>(decode: (value: unknown) => A, input: unknown, label: string) {
  return Effect.try({
    try: () => decode(input),
    catch: (cause) =>
      new ControlPlaneError({
        code: "invalid_config",
        message: `Invalid ${label}: ${formatCauseMessage(cause)}`,
      }),
  });
}

function writeScaffoldFiles(input: {
  readonly pluginsDir: string;
  readonly pluginId: string;
  readonly displayName: string;
  readonly description: string;
}) {
  const resolvedRoot = NodePath.resolve(input.pluginsDir);
  const pluginDir = NodePath.resolve(resolvedRoot, input.pluginId);
  if (pluginDir === resolvedRoot || !pluginDir.startsWith(`${resolvedRoot}${NodePath.sep}`)) {
    throw new Error("Resolved scaffold target escapes CoByte pluginsDir.");
  }
  if (NodeFS.existsSync(pluginDir)) {
    throw new Error(`Plugin directory "${pluginDir}" already exists; refusing to overwrite.`);
  }
  const manifestPath = NodePath.join(pluginDir, "manifest.json");
  const entryPath = NodePath.join(pluginDir, "index.ts");
  const manifest = {
    id: input.pluginId,
    name: input.displayName,
    version: "0.1.0",
    apiVersion: "0.1",
    description: input.description,
    execution: "trusted-worker",
    trust: "local-dev",
    entry: { server: "./index.ts" },
    permissions: {
      storage: "none",
      networkHosts: [],
    },
  };
  const entrySource = [
    `/** Local CoByte plugin scaffold: ${input.pluginId} */`,
    "export const activate = () => ({",
    `  pluginId: ${JSON.stringify(input.pluginId)},`,
    "  ready: true,",
    "});",
    "",
  ].join("\n");

  NodeFS.mkdirSync(pluginDir, { recursive: true });
  NodeFS.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  NodeFS.writeFileSync(entryPath, entrySource, "utf8");
  return { pluginDir, manifestPath, entryPath };
}

export interface HostControlDependencies {
  readonly controlPlane: PluginControlPlaneService;
  readonly serverSettings?:
    | Context.Service.Shape<typeof ServerSettings.ServerSettingsService>
    | undefined;
  readonly keybindings?: Context.Service.Shape<typeof Keybindings.Keybindings> | undefined;
  readonly hostResources?: Context.Service.Shape<typeof HostResources.HostResources> | undefined;
  readonly storageCleanup?: Context.Service.Shape<typeof StorageCleanup.StorageCleanup> | undefined;
  readonly storageRetention?:
    | Context.Service.Shape<typeof StorageRetentionService.StorageRetentionService>
    | undefined;
  readonly databaseStorage?:
    | Context.Service.Shape<typeof DatabaseStorage.DatabaseStorage>
    | undefined;
  readonly externalTunnel?:
    | Context.Service.Shape<typeof ExternalTunnelService.ExternalTunnelService>
    | undefined;
  readonly externalLauncher?:
    | Context.Service.Shape<typeof ExternalLauncher.ExternalLauncher>
    | undefined;
  readonly terminalManager?:
    | Context.Service.Shape<typeof TerminalManager.TerminalManager>
    | undefined;
}

export interface HostControlOutcome {
  readonly status: "ok" | "applied" | "approval_required";
  readonly applied: boolean;
  readonly data?: unknown;
  readonly approval?: ControlPlaneApprovalRequest | undefined;
  readonly message?: string | undefined;
}

export interface HostControlCapabilitiesCatalog {
  readonly version: "1.0";
  readonly policy: {
    readonly lowRisk: string;
    readonly highRisk: string;
    readonly secrets: string;
  };
  readonly tools: ReadonlyArray<{
    readonly name: string;
    readonly domain: string;
    readonly riskTier: "read-only" | "low-risk" | "mixed" | "high-risk";
    readonly actions: ReadonlyArray<{
      readonly action: string;
      readonly risk: "read-only" | "low-risk" | "high-risk" | "conditional";
      readonly description: string;
    }>;
  }>;
  readonly services: {
    readonly pluginControlPlane: boolean;
    readonly serverSettings: boolean;
    readonly keybindings: boolean;
    readonly hostResources: boolean;
    readonly storageCleanup: boolean;
    readonly databaseStorage: boolean;
    readonly externalTunnel: boolean;
    readonly externalLauncher: boolean;
    readonly terminalManager: boolean;
  };
  readonly activeRevision: number;
  readonly pendingApprovalsCount: number;
}

export interface HostControlServiceShape {
  readonly getCapabilitiesCatalog: () => Effect.Effect<HostControlCapabilitiesCatalog>;
  readonly readSettingsBundle: () => Effect.Effect<
    {
      readonly settings: unknown;
      readonly settingsAvailable: boolean;
      readonly clientSettings: unknown;
      readonly clientSettingsSource: "desktop-bridge" | "state-file";
      readonly keybindings: unknown;
      readonly keybindingsAvailable: boolean;
      readonly availableEditors: ReadonlyArray<string>;
      readonly externalLauncherAvailable: boolean;
      readonly highRiskSettingsKeys: ReadonlyArray<string>;
      readonly highRiskClientSettingsKeys: ReadonlyArray<string>;
    },
    ControlPlaneError
  >;
  readonly readClientSettings: () => Effect.Effect<
    {
      readonly clientSettings: unknown;
      readonly source: "desktop-bridge" | "state-file";
      readonly desktopRunning: boolean;
      readonly highRiskClientSettingsKeys: ReadonlyArray<string>;
    },
    ControlPlaneError
  >;
  readonly patchServerSettings: (input: {
    readonly patch: Readonly<Record<string, unknown>>;
    readonly actor: ControlPlaneActor;
  }) => Effect.Effect<HostControlOutcome, ControlPlaneError>;
  readonly patchClientSettings: (input: {
    readonly patch: Readonly<Record<string, unknown>>;
    readonly actor: ControlPlaneActor;
  }) => Effect.Effect<HostControlOutcome, ControlPlaneError>;
  readonly upsertKeybinding: (input: {
    readonly rule: Readonly<Record<string, unknown>>;
    readonly actor: ControlPlaneActor;
  }) => Effect.Effect<HostControlOutcome, ControlPlaneError>;
  readonly removeKeybinding: (input: {
    readonly rule: Readonly<Record<string, unknown>>;
    readonly actor: ControlPlaneActor;
  }) => Effect.Effect<HostControlOutcome, ControlPlaneError>;
  readonly updateProviderInstance: (input: {
    readonly mutation: Readonly<Record<string, unknown>>;
    readonly patch?: Readonly<Record<string, unknown>> | undefined;
    readonly actor: ControlPlaneActor;
  }) => Effect.Effect<HostControlOutcome, ControlPlaneError>;
  readonly setProviderExternalCompaction: (input: {
    readonly instanceId: string;
    readonly externalCompaction: Readonly<Record<string, unknown>>;
    readonly actor: ControlPlaneActor;
  }) => Effect.Effect<HostControlOutcome, ControlPlaneError>;
  readonly runPluginAction: (input: {
    readonly action:
      | "egress_proof"
      | "egress_audit"
      | "legacy_scan"
      | "legacy_import"
      | "invoke"
      | "scaffold_local_plugin"
      | "config_sync_status"
      | "config_sync_configure"
      | "config_sync_preview_export"
      | "config_sync_export_bundle"
      | "config_sync_inspect_bundle"
      | "config_sync_push"
      | "config_sync_pull_inspect"
      | "config_sync_apply_import";
    readonly actor: ControlPlaneActor;
    readonly pluginId?: string | undefined;
    readonly method?: string | undefined;
    readonly payload?: Readonly<Record<string, unknown>> | undefined;
    readonly customSourceDir?: string | undefined;
    readonly sourceBaseDir?: string | undefined;
    readonly sourceBrand?: LegacySourceBrand | undefined;
    readonly categories?: ReadonlyArray<string> | undefined;
    readonly overwrite?: boolean | undefined;
    readonly deferLockedStateDb?: boolean | undefined;
    readonly displayName?: string | undefined;
    readonly description?: string | undefined;
    readonly limit?: number | undefined;
  }) => Effect.Effect<HostControlOutcome, ControlPlaneError>;
  readonly runUiControl: (input: {
    readonly action: UiControlCommand["action"];
    readonly actor: ControlPlaneActor;
    readonly tab?: "plugins" | "xray" | "bots" | "sync" | "import" | undefined;
    readonly pluginId?: string | undefined;
    readonly node?: unknown;
    readonly path?: string | undefined;
    readonly message?: string | undefined;
    readonly level?: "info" | "success" | "warning" | "error" | undefined;
  }) => Effect.Effect<HostControlOutcome, ControlPlaneError>;
  readonly runSystemControl: (input: {
    readonly action: "status" | "open_editor" | HostSystemActionKind;
    readonly actor: ControlPlaneActor;
    readonly payload?: Readonly<Record<string, unknown>> | undefined;
  }) => Effect.Effect<HostControlOutcome, ControlPlaneError>;
}

export class HostControlService extends Context.Service<
  HostControlService,
  HostControlServiceShape
>()("cobyte/plugins/HostControlService") {}

/** Unified CoByte host control facade coordinating settings, plugins, UI bus, system actions, and human approvals. */
export const makeHostControlService = (deps: HostControlDependencies): HostControlServiceShape => {
  const { controlPlane } = deps;

  const assertMainSessionForHighRisk = Effect.fn("HostControlService.assertMainSessionForHighRisk")(
    function* (
      actor: ControlPlaneActor,
      targetId: string,
      operation: string,
      reasons: ReadonlyArray<string>,
    ) {
      if (actor.kind === "mcp-main-thread") {
        return {
          kind: "main-thread" as const,
          threadId: actor.threadId,
          ...(actor.providerInstanceId !== undefined
            ? { providerInstanceId: actor.providerInstanceId }
            : {}),
        };
      }
      if (actor.kind === "host-client") {
        return undefined;
      }
      yield* controlPlane.approvals.recordAudit({
        event: "privileged_denied_non_main",
        pluginId: targetId,
        operation,
        reasons,
        actor: actor.actorId,
        reason: actor.reason,
      });
      return yield* new ControlPlaneError({
        code: "main_session_required",
        pluginId: targetId,
        message: `Privileged CoByte action "${operation}" requires a live local main CoByte session (${actor.reason}).`,
      });
    },
  );

  const executeHostMutation = Effect.fn("HostControlService.executeHostMutation")(
    function* (input: {
      readonly request: ControlPlaneApprovalRequest;
      readonly mutation: HostApprovalMutation;
      readonly actorId: string;
    }): Effect.fn.Return<unknown, ControlPlaneError> {
      const { mutation, request, actorId } = input;
      if (mutation.kind === "host-settings-patch") {
        if (!deps.serverSettings) {
          return yield* new ControlPlaneError({
            code: "service_unavailable",
            requestId: request.requestId,
            message: "ServerSettingsService is unavailable on this CoByte host.",
          });
        }
        const decoded = yield* decodeOrFail(
          decodeServerSettingsPatch,
          mutation.patch,
          "ServerSettingsPatch",
        );
        const updated = yield* deps.serverSettings.updateSettings(decoded).pipe(
          Effect.mapError(
            (err) =>
              new ControlPlaneError({
                code: "action_failed",
                requestId: request.requestId,
                message: `Failed applying approved settings patch: ${formatCauseMessage(err)}`,
              }),
          ),
        );
        yield* controlPlane.approvals.recordAudit({
          event: "host_settings_applied",
          requestId: request.requestId,
          actorId,
          keys: Object.keys(mutation.patch),
        });
        return {
          settings: redactAndEncodeSettings(updated),
        };
      }

      if (mutation.kind === "client-settings-patch") {
        const decoded = yield* decodeOrFail(
          decodeClientSettingsPatch,
          mutation.patch,
          "ClientSettingsPatch",
        );
        const applied = yield* DesktopShellBridge.applyClientSettingsPatch(controlPlane.stateDir, {
          patch: decoded,
          requestedBy: actorId,
        });
        yield* controlPlane.emitClientSettingsUpdated({
          patch: mutation.patch,
          settings: applied.settings,
        });
        yield* controlPlane.approvals.recordAudit({
          event: "client_settings_applied",
          requestId: request.requestId,
          actorId,
          keys: Object.keys(mutation.patch),
          source: applied.source,
        });
        return {
          clientSettings: applied.settings,
          source: applied.source,
        };
      }

      if (mutation.kind === "provider-mutation") {
        if (!deps.serverSettings) {
          return yield* new ControlPlaneError({
            code: "service_unavailable",
            requestId: request.requestId,
            message: "ServerSettingsService is unavailable on this CoByte host.",
          });
        }
        const decodedMutation = yield* decodeOrFail(
          decodeProviderInstanceMutation,
          mutation.mutation,
          "ProviderInstanceMutation",
        );
        const decodedPatch =
          mutation.patch !== undefined
            ? yield* decodeOrFail(decodeServerSettingsPatch, mutation.patch, "ServerSettingsPatch")
            : undefined;
        const updated = yield* deps.serverSettings
          .updateProviderInstance(decodedMutation, decodedPatch)
          .pipe(
            Effect.mapError(
              (err) =>
                new ControlPlaneError({
                  code: "action_failed",
                  requestId: request.requestId,
                  message: `Failed applying approved provider mutation: ${formatCauseMessage(err)}`,
                }),
            ),
          );
        yield* controlPlane.approvals.recordAudit({
          event: "host_provider_mutation_applied",
          requestId: request.requestId,
          actorId,
          operation: decodedMutation.operation,
          instanceId: decodedMutation.instanceId,
        });
        return {
          providerInstances: redactAndEncodeSettings(updated).providerInstances,
        };
      }

      if (mutation.kind === "legacy-import") {
        const categories = validateLegacyCategories(mutation.categories);
        if (!categories) {
          return yield* new ControlPlaneError({
            code: "invalid_config",
            requestId: request.requestId,
            message: "Invalid legacy import categories in approval payload.",
          });
        }
        const { runLegacyReadOnlyImport } = yield* loadLegacyImporter(controlPlane);
        const report = yield* Effect.tryPromise({
          try: () =>
            runLegacyReadOnlyImport({
              sourceBaseDir: mutation.sourceBaseDir,
              sourceBrand: mutation.sourceBrand,
              targetStateDir: controlPlane.stateDir,
              categories,
              overwrite: mutation.overwrite,
              deferLockedStateDb: mutation.deferLockedStateDb,
            }),
          catch: (cause) =>
            new ControlPlaneError({
              code: "action_failed",
              requestId: request.requestId,
              message: `Legacy ByteDock / T3 Code Plus / T3 Code read-only import failed: ${formatCauseMessage(cause)}`,
            }),
        });
        yield* controlPlane.approvals.recordAudit({
          event: "host_legacy_import_applied",
          requestId: request.requestId,
          actorId,
          sourceBaseDir: mutation.sourceBaseDir,
          categories,
          restartRequired: report.restartRequired,
        });
        return report;
      }

      if (mutation.kind === "config-sync") {
        const syncDeps: PortableConfigSyncService.PortableConfigSyncDependencies = {
          stateDir: controlPlane.stateDir,
          controlPlane,
          serverSettings: deps.serverSettings,
          keybindings: deps.keybindings,
        };
        if (mutation.action === "push") {
          return yield* PortableConfigSyncService.pushPortableConfigSync(syncDeps, {
            commitMessage:
              typeof mutation.payload.commitMessage === "string"
                ? mutation.payload.commitMessage
                : undefined,
            pushRemote: mutation.payload.pushRemote === true,
            actor: actorId,
          });
        }
        const sections =
          mutation.payload.sections &&
          typeof mutation.payload.sections === "object" &&
          !Array.isArray(mutation.payload.sections)
            ? (mutation.payload.sections as {
                readonly settings?: boolean | undefined;
                readonly clientSettings?: boolean | undefined;
                readonly plugins?: boolean | undefined;
                readonly keybindings?: boolean | undefined;
                readonly themes?: boolean | undefined;
              })
            : undefined;
        const providerMappings =
          mutation.payload.providerMappings &&
          typeof mutation.payload.providerMappings === "object" &&
          !Array.isArray(mutation.payload.providerMappings)
            ? (mutation.payload.providerMappings as Readonly<
                Record<string, ProviderMappingDecision>
              >)
            : undefined;
        return yield* PortableConfigSyncService.applyPortableConfigSyncImport(syncDeps, {
          bundle: mutation.payload.bundle,
          bundleJson:
            typeof mutation.payload.bundleJson === "string"
              ? mutation.payload.bundleJson
              : undefined,
          filePath:
            typeof mutation.payload.filePath === "string" ? mutation.payload.filePath : undefined,
          sections,
          providerMappings,
          actor: actorId,
        });
      }

      // mutation.kind === "system-action"
      const action = mutation.action;
      if (action === "storage_cleanup") {
        if (!deps.storageCleanup) {
          return yield* new ControlPlaneError({
            code: "service_unavailable",
            requestId: request.requestId,
            message: "StorageCleanup service is unavailable.",
          });
        }
        const report = yield* deps.storageCleanup.runNow.pipe(
          Effect.mapError(
            (err) =>
              new ControlPlaneError({
                code: "action_failed",
                requestId: request.requestId,
                message: `Storage cleanup failed: ${formatCauseMessage(err)}`,
              }),
          ),
        );
        const retentionSweep = deps.storageRetention
          ? yield* deps.storageRetention.sweep().pipe(Effect.orElseSucceed(() => null))
          : null;
        yield* controlPlane.approvals.recordAudit({
          event: "host_system_action_applied",
          requestId: request.requestId,
          actorId,
          action,
          ...(retentionSweep
            ? {
                removedLogFiles: retentionSweep.removedLogFiles,
                removedOrphanAttachments: retentionSweep.removedOrphanAttachments,
              }
            : {}),
        });
        return retentionSweep ? { ...report, retentionSweep } : report;
      }

      if (action === "quick_local_update") {
        const operation =
          mutation.payload.operation === "configure"
            ? ("configure" as const)
            : ("install" as const);
        const preferences =
          operation === "configure"
            ? yield* decodeOrFail(
                decodeQuickLocalUpdatePatch,
                mutation.payload.preferences ?? {},
                "QuickLocalUpdateBridgePreferencesPatch",
              )
            : undefined;
        const result = yield* QuickLocalUpdateBridge.triggerQuickLocalUpdate(
          controlPlane.stateDir,
          {
            action: operation,
            triggerOrigin: "local-ai",
            requestedBy: actorId,
            targetVersion:
              typeof mutation.payload.targetVersion === "string"
                ? mutation.payload.targetVersion
                : undefined,
            preferences,
          },
        );
        yield* controlPlane.approvals.recordAudit({
          event: "host_system_action_applied",
          requestId: request.requestId,
          actorId,
          action,
          operation,
          updateRequestId: result.requestId,
          state: result.state,
          targetVersion: result.targetVersion,
        });
        return result;
      }

      if (action === "desktop_shell_control") {
        const operation =
          mutation.payload.operation === "relaunch"
            ? ("relaunch" as const)
            : ("configure" as const);
        const patch =
          operation === "configure"
            ? yield* decodeOrFail(
                decodeDesktopShellSettingsPatch,
                mutation.payload.patch ?? {},
                "DesktopShellSettingsPatch",
              )
            : undefined;
        const result = yield* DesktopShellBridge.triggerDesktopShellControl(controlPlane.stateDir, {
          action: operation,
          requestedBy: actorId,
          patch,
        });
        yield* controlPlane.approvals.recordAudit({
          event: "host_system_action_applied",
          requestId: request.requestId,
          actorId,
          action,
          operation,
          shellRequestId: result.requestId,
          state: result.state,
        });
        return result;
      }

      if (action === "database_reclaim") {
        if (!deps.databaseStorage) {
          return yield* new ControlPlaneError({
            code: "service_unavailable",
            requestId: request.requestId,
            message: "DatabaseStorage service is unavailable.",
          });
        }
        yield* deps.databaseStorage.requestReclaim.pipe(
          Effect.mapError(
            (err) =>
              new ControlPlaneError({
                code: "action_failed",
                requestId: request.requestId,
                message: `Database reclaim failed: ${formatCauseMessage(err)}`,
              }),
          ),
        );
        yield* controlPlane.approvals.recordAudit({
          event: "host_system_action_applied",
          requestId: request.requestId,
          actorId,
          action,
        });
        return { reclaimScheduled: true, restartTriggered: true };
      }

      if (action === "tunnel_action") {
        if (!deps.externalTunnel) {
          return yield* new ControlPlaneError({
            code: "service_unavailable",
            requestId: request.requestId,
            message: "ExternalTunnelService is unavailable.",
          });
        }
        const decoded = yield* decodeOrFail(
          decodeExternalTunnelAction,
          mutation.payload,
          "ExternalTunnelActionInput",
        );
        const status = yield* deps.externalTunnel.action(decoded).pipe(
          Effect.mapError(
            (err) =>
              new ControlPlaneError({
                code: "action_failed",
                requestId: request.requestId,
                message: `External tunnel action failed: ${formatCauseMessage(err)}`,
              }),
          ),
        );
        yield* controlPlane.approvals.recordAudit({
          event: "host_system_action_applied",
          requestId: request.requestId,
          actorId,
          action,
          tunnelAction: decoded.action,
        });
        return status;
      }

      if (!deps.terminalManager) {
        return yield* new ControlPlaneError({
          code: "service_unavailable",
          requestId: request.requestId,
          message: "TerminalManager service is unavailable.",
        });
      }

      if (action === "terminal_open") {
        const decoded = yield* decodeOrFail(
          decodeTerminalOpen,
          mutation.payload,
          "TerminalOpenInput",
        );
        const snapshot = yield* deps.terminalManager.open(decoded).pipe(
          Effect.mapError(
            (err) =>
              new ControlPlaneError({
                code: "action_failed",
                requestId: request.requestId,
                message: `Terminal open failed: ${formatCauseMessage(err)}`,
              }),
          ),
        );
        yield* controlPlane.approvals.recordAudit({
          event: "host_system_action_applied",
          requestId: request.requestId,
          actorId,
          action,
          threadId: decoded.threadId,
          terminalId: decoded.terminalId,
        });
        return snapshot;
      }

      if (action === "terminal_write") {
        const decoded = yield* decodeOrFail(
          decodeTerminalWrite,
          mutation.payload,
          "TerminalWriteInput",
        );
        yield* deps.terminalManager.write(decoded).pipe(
          Effect.mapError(
            (err) =>
              new ControlPlaneError({
                code: "action_failed",
                requestId: request.requestId,
                message: `Terminal write failed: ${formatCauseMessage(err)}`,
              }),
          ),
        );
        yield* controlPlane.approvals.recordAudit({
          event: "host_system_action_applied",
          requestId: request.requestId,
          actorId,
          action,
          threadId: decoded.threadId,
          terminalId: decoded.terminalId,
        });
        return { written: true, threadId: decoded.threadId, terminalId: decoded.terminalId };
      }

      const decoded = yield* decodeOrFail(
        decodeTerminalClose,
        mutation.payload,
        "TerminalCloseInput",
      );
      yield* deps.terminalManager.close(decoded).pipe(
        Effect.mapError(
          (err) =>
            new ControlPlaneError({
              code: "action_failed",
              requestId: request.requestId,
              message: `Terminal close failed: ${formatCauseMessage(err)}`,
            }),
        ),
      );
      yield* controlPlane.approvals.recordAudit({
        event: "host_system_action_applied",
        requestId: request.requestId,
        actorId,
        action,
        threadId: decoded.threadId,
        ...(decoded.terminalId !== undefined ? { terminalId: decoded.terminalId } : {}),
      });
      return { closed: true, threadId: decoded.threadId };
    },
  );

  // Register unified host mutation executor on the shared PluginControlPlane singleton.
  controlPlane.setHostMutationExecutor(executeHostMutation);

  const getCapabilitiesCatalog: HostControlServiceShape["getCapabilitiesCatalog"] = Effect.fn(
    "HostControlService.getCapabilitiesCatalog",
  )(function* () {
    const state = yield* controlPlane.getState();
    return {
      version: "1.0" as const,
      policy: {
        lowRisk:
          "Read operations, normal plugin toggles/configs, non-privileged server settings, keybindings, UI control, open_editor, and safe local plugin scaffolding apply directly.",
        highRisk:
          "Firewall relaxations, unapproved local plugins, high-risk settings, provider instance mutations, legacy ByteDock / T3 Code Plus / T3 Code import, storage cleanup, database reclaim, external tunnel actions, and terminal control require a live local main CoByte session and human approval in CoByte Control Center.",
        secrets:
          "Plaintext secrets are never read, echoed, or accepted in configs/settings; always use secretRef / request_secret.",
      },
      tools: [
        {
          name: "cobyte_capabilities_catalog",
          domain: "discovery",
          riskTier: "read-only",
          actions: [
            {
              action: "catalog",
              risk: "read-only",
              description:
                "Return full CoByte AI control capabilities, risk tiers, and live host service availability.",
            },
          ],
        },
        {
          name: "cobyte_config_read",
          domain: "plugins",
          riskTier: "read-only",
          actions: [
            {
              action: "read",
              risk: "read-only",
              description:
                "Read plugins.yml path, ~/.cobyte/plugins path, active revision, plugin states, egress policy, diagnostics, and approvals.",
            },
          ],
        },
        {
          name: "cobyte_plugin_set_enabled",
          domain: "plugins",
          riskTier: "mixed",
          actions: [
            {
              action: "set_enabled",
              risk: "conditional",
              description:
                "Enable/disable normal plugins directly; disabling egress-guard or enabling unapproved local plugins requires main-session approval.",
            },
          ],
        },
        {
          name: "cobyte_plugin_config_patch",
          domain: "plugins",
          riskTier: "mixed",
          actions: [
            {
              action: "patch_config",
              risk: "conditional",
              description:
                "Schema-validated hot-reload patch for plugin config; firewall/permission expansions require main-session approval.",
            },
          ],
        },
        {
          name: "cobyte_plugins_reload",
          domain: "plugins",
          riskTier: "low-risk",
          actions: [
            {
              action: "reload",
              risk: "low-risk",
              description:
                "Re-read plugins.yml and scan ~/.cobyte/plugins with hot reload and diagnostics.",
            },
          ],
        },
        {
          name: "cobyte_settings_control",
          domain: "settings",
          riskTier: "mixed",
          actions: [
            {
              action: "read",
              risk: "read-only",
              description:
                "Read redacted ServerSettings, ClientSettings, resolved keybindings, and available editors.",
            },
            {
              action: "read_client_settings",
              risk: "read-only",
              description:
                "Read desktop/web ClientSettings (UI, notifications, typography, diffs, composer, SnapShot, browser defaults, load balancing).",
            },
            {
              action: "patch_settings",
              risk: "conditional",
              description:
                "Patch ServerSettings (low-risk keys apply directly; high-risk keys require human approval; plaintext secrets rejected).",
            },
            {
              action: "patch_client_settings",
              risk: "conditional",
              description:
                "Patch ClientSettings (UI/display/interaction preferences apply directly; load balancing, browser profiles/search, and SnapShot capture require human approval).",
            },
            {
              action: "upsert_keybinding",
              risk: "low-risk",
              description: "Upsert a CoByte keybinding rule immediately.",
            },
            {
              action: "remove_keybinding",
              risk: "low-risk",
              description: "Remove a CoByte keybinding rule immediately.",
            },
            {
              action: "set_external_compaction",
              risk: "low-risk",
              description:
                "Enable, disable, or tune per-provider external automatic compaction without touching provider credentials.",
            },
            {
              action: "update_provider",
              risk: "high-risk",
              description:
                "Create, upsert, or remove a provider instance (main-session + human approval required).",
            },
          ],
        },
        {
          name: "cobyte_plugin_action",
          domain: "plugins-actions",
          riskTier: "mixed",
          actions: [
            {
              action: "egress_proof",
              risk: "low-risk",
              description: "Run live + detached dual-segment EgressProof firewall verification.",
            },
            {
              action: "egress_audit",
              risk: "read-only",
              description: "Read current Egress Guard policy, audit counters, and recent events.",
            },
            {
              action: "legacy_scan",
              risk: "read-only",
              description: "Scan local ByteDock / T3 Code Plus / T3 Code directories read-only.",
            },
            {
              action: "legacy_import",
              risk: "high-risk",
              description:
                "Request read-only import from ByteDock / T3 Code Plus / T3 Code into CoByte (main-session + human approval required).",
            },
            {
              action: "invoke",
              risk: "low-risk",
              description: "Invoke an enabled non-privileged plugin RPC method.",
            },
            {
              action: "scaffold_local_plugin",
              risk: "low-risk",
              description:
                "Create a safe disabled/unapproved local plugin skeleton in ~/.cobyte/plugins.",
            },
            {
              action: "config_sync_status",
              risk: "read-only",
              description: "Read portable Git config sync repository and snapshot status.",
            },
            {
              action: "config_sync_preview_export",
              risk: "read-only",
              description: "Dry-run zero-secret portable settings and plugins export summary.",
            },
            {
              action: "config_sync_export_bundle",
              risk: "read-only",
              description:
                "Export a self-contained, zero-secret single-file JSON config bundle (providers, coordinator templates, plugins, keybindings, themes).",
            },
            {
              action: "config_sync_inspect_bundle",
              risk: "read-only",
              description:
                "Inspect a single-file portable JSON config bundle (from filePath or inline JSON) and return suggested local provider mappings for conversational import.",
            },
            {
              action: "config_sync_pull_inspect",
              risk: "read-only",
              description:
                "Inspect a pulled portable config snapshot and suggested local provider mappings.",
            },
            {
              action: "config_sync_configure",
              risk: "low-risk",
              description: "Configure local Git sync directory, remote URL, and branch.",
            },
            {
              action: "config_sync_push",
              risk: "high-risk",
              description:
                "Export, commit, and optionally push sanitized portable config to Git (main-session + human approval required).",
            },
            {
              action: "config_sync_apply_import",
              risk: "high-risk",
              description:
                "Apply a single-file JSON bundle (filePath/bundle/bundleJson) or pulled Git config snapshot with explicit provider mappings (main-session + human approval required).",
            },
          ],
        },
        {
          name: "cobyte_ui_control",
          domain: "ui",
          riskTier: "low-risk",
          actions: [
            {
              action: "open_control_center",
              risk: "low-risk",
              description:
                "Open CoByte Control Center modal on 'plugins', 'xray', 'bots', 'sync', or 'import' tab.",
            },
            {
              action: "close_control_center",
              risk: "low-risk",
              description: "Close CoByte Control Center modal.",
            },
            {
              action: "open_dock_panel",
              risk: "low-risk",
              description:
                "Render a validated 12-primitive JsonNode in the right plugin dock panel.",
            },
            {
              action: "close_dock_panel",
              risk: "low-risk",
              description: "Close the active right plugin dock panel.",
            },
            {
              action: "navigate",
              risk: "low-risk",
              description: "Navigate to a safe internal CoByte route starting with '/'.",
            },
            {
              action: "notify",
              risk: "low-risk",
              description: "Display a non-blocking status notification banner in the CoByte UI.",
            },
          ],
        },
        {
          name: "cobyte_system_control",
          domain: "system",
          riskTier: "mixed",
          actions: [
            {
              action: "status",
              risk: "read-only",
              description:
                "Read CPU/RAM telemetry, storage cleanup report, database storage status, external tunnel status, and available editors.",
            },
            {
              action: "open_editor",
              risk: "low-risk",
              description: "Open a local path in an installed desktop editor or file manager.",
            },
            {
              action: "quick_local_update",
              risk: "conditional",
              description:
                "Inspect, configure switches, or trigger unattended Quick Local Update on a packaged Windows desktop host (status=read-only, check=low-risk, configure/install=high-risk requiring local main session + human approval).",
            },
            {
              action: "desktop_shell_control",
              risk: "conditional",
              description:
                "Inspect or configure Electron desktop shell settings (updateChannel, serverExposureMode, tailscaleServe, wslBackend, localEnvironmentEnabled) or relaunch the desktop app (status=read-only, configure/relaunch=high-risk requiring local main session + human approval).",
            },
            {
              action: "storage_cleanup",
              risk: "high-risk",
              description:
                "Run StorageCleanup immediately (main-session + human approval required).",
            },
            {
              action: "database_reclaim",
              risk: "high-risk",
              description:
                "Request offline SQLite reclaim (restarts CoByte server; main-session + human approval required).",
            },
            {
              action: "tunnel_action",
              risk: "high-risk",
              description:
                "Execute external tunnel action start/stop/restart/check/acknowledgeAlert (main-session + human approval required).",
            },
            {
              action: "terminal_open",
              risk: "high-risk",
              description:
                "Open a host PTY terminal session (main-session + human approval required).",
            },
            {
              action: "terminal_write",
              risk: "high-risk",
              description:
                "Write input to a host PTY terminal session (main-session + human approval required).",
            },
            {
              action: "terminal_close",
              risk: "high-risk",
              description:
                "Close host PTY terminal session(s) (main-session + human approval required).",
            },
          ],
        },
      ],
      services: {
        pluginControlPlane: true,
        serverSettings: deps.serverSettings !== undefined,
        keybindings: deps.keybindings !== undefined,
        hostResources: deps.hostResources !== undefined,
        storageCleanup: deps.storageCleanup !== undefined,
        databaseStorage: deps.databaseStorage !== undefined,
        externalTunnel: deps.externalTunnel !== undefined,
        externalLauncher: deps.externalLauncher !== undefined,
        terminalManager: deps.terminalManager !== undefined,
      },
      activeRevision: state.activeRevision,
      pendingApprovalsCount: state.approvals.filter((a) => a.status === "pending").length,
    };
  });

  const readSettingsBundle: HostControlServiceShape["readSettingsBundle"] = Effect.fn(
    "HostControlService.readSettingsBundle",
  )(function* () {
    const settings = deps.serverSettings
      ? yield* deps.serverSettings.getSettings.pipe(
          Effect.map(redactAndEncodeSettings),
          Effect.mapError(
            (err) =>
              new ControlPlaneError({
                code: "action_failed",
                message: `Failed reading ServerSettings: ${formatCauseMessage(err)}`,
              }),
          ),
        )
      : null;

    const keybindings = deps.keybindings
      ? yield* deps.keybindings.getSnapshot.pipe(
          Effect.mapError(
            (err) =>
              new ControlPlaneError({
                code: "action_failed",
                message: `Failed reading Keybindings: ${formatCauseMessage(err)}`,
              }),
          ),
        )
      : null;

    const availableEditors = deps.externalLauncher
      ? yield* deps.externalLauncher.resolveAvailableEditors()
      : [];

    const clientSnap = yield* DesktopShellBridge.readClientSettingsSnapshot(controlPlane.stateDir);

    return {
      settings,
      settingsAvailable: deps.serverSettings !== undefined,
      clientSettings: clientSnap.settings,
      clientSettingsSource: clientSnap.source,
      keybindings,
      keybindingsAvailable: deps.keybindings !== undefined,
      availableEditors,
      externalLauncherAvailable: deps.externalLauncher !== undefined,
      highRiskSettingsKeys: [...HIGH_RISK_SETTINGS_KEYS].sort(),
      highRiskClientSettingsKeys: [...HIGH_RISK_CLIENT_SETTINGS_KEYS].sort(),
    };
  });

  const readClientSettings: HostControlServiceShape["readClientSettings"] = Effect.fn(
    "HostControlService.readClientSettings",
  )(function* () {
    const snap = yield* DesktopShellBridge.readClientSettingsSnapshot(controlPlane.stateDir);
    return {
      clientSettings: snap.settings,
      source: snap.source,
      desktopRunning: snap.desktopRunning,
      highRiskClientSettingsKeys: [...HIGH_RISK_CLIENT_SETTINGS_KEYS].sort(),
    };
  });

  const patchClientSettings: HostControlServiceShape["patchClientSettings"] = Effect.fn(
    "HostControlService.patchClientSettings",
  )(function* (input) {
    const secretHit = PluginKernel.findPlaintextSecretViolation(input.patch, "clientSettings");
    if (secretHit) {
      return yield* new ControlPlaneError({
        code: "invalid_config",
        message: secretHit,
      });
    }
    const decodedPatch = yield* decodeOrFail(
      decodeClientSettingsPatch,
      input.patch,
      "ClientSettingsPatch",
    );
    const { highRiskKeys, reasons } = classifyClientSettingsPatchRisk(input.patch);

    if (input.actor.kind !== "host-client" && reasons.length > 0) {
      const requestedBy = yield* assertMainSessionForHighRisk(
        input.actor,
        "host.client-settings",
        "patch_client_settings",
        reasons,
      );
      if (requestedBy) {
        const currentSnap = yield* DesktopShellBridge.readClientSettingsSnapshot(
          controlPlane.stateDir,
        );
        const req = yield* controlPlane.createHostApproval({
          kind: "client-settings-patch",
          targetId: "host.client-settings",
          reasons,
          summary: `Update high-risk CoByte desktop client settings: ${(highRiskKeys.length > 0 ? highRiskKeys : reasons).join(", ")}`,
          diffPreview: {
            before: extractPatchPreviewBefore(
              currentSnap.settings as unknown as Readonly<Record<string, unknown>>,
              input.patch,
            ),
            after: input.patch,
          },
          requestedBy,
          mutation: {
            kind: "client-settings-patch",
            patch: input.patch,
          },
        });
        return {
          status: "approval_required",
          applied: false,
          approval: req,
          message: `High-risk CoByte desktop client settings change requires human approval (requestId: ${req.requestId}).`,
        } satisfies HostControlOutcome;
      }
    }

    const applied = yield* DesktopShellBridge.applyClientSettingsPatch(controlPlane.stateDir, {
      patch: decodedPatch,
      requestedBy: actorToLabel(input.actor),
    });
    yield* controlPlane.emitClientSettingsUpdated({
      patch: input.patch,
      settings: applied.settings,
    });
    yield* controlPlane.approvals.recordAudit({
      event: "client_settings_applied",
      actor: actorToLabel(input.actor),
      keys: Object.keys(input.patch),
      source: applied.source,
    });
    return {
      status: "applied",
      applied: true,
      data: {
        clientSettings: applied.settings,
        source: applied.source,
      },
    } satisfies HostControlOutcome;
  });

  const patchServerSettings: HostControlServiceShape["patchServerSettings"] = Effect.fn(
    "HostControlService.patchServerSettings",
  )(function* (input) {
    if (!deps.serverSettings) {
      return yield* new ControlPlaneError({
        code: "service_unavailable",
        message: "ServerSettingsService is unavailable on this CoByte host.",
      });
    }
    const secretHit = PluginKernel.findPlaintextSecretViolation(input.patch, "settings");
    if (secretHit) {
      return yield* new ControlPlaneError({
        code: "invalid_config",
        message: secretHit,
      });
    }
    const decodedPatch = yield* decodeOrFail(
      decodeServerSettingsPatch,
      input.patch,
      "ServerSettingsPatch",
    );
    const { highRiskKeys, reasons } = classifyServerSettingsPatchRisk(input.patch);

    if (input.actor.kind !== "host-client" && reasons.length > 0) {
      const requestedBy = yield* assertMainSessionForHighRisk(
        input.actor,
        "host.settings",
        "patch_settings",
        reasons,
      );
      if (requestedBy) {
        const currentRedacted = yield* deps.serverSettings.getSettings.pipe(
          Effect.map(redactAndEncodeSettings),
          Effect.mapError(
            (err) =>
              new ControlPlaneError({
                code: "action_failed",
                message: `Failed reading current settings for diff preview: ${formatCauseMessage(err)}`,
              }),
          ),
        );
        const req = yield* controlPlane.createHostApproval({
          kind: "host-settings-patch",
          targetId: "host.settings",
          reasons,
          summary: `Update high-risk CoByte host settings: ${(highRiskKeys.length > 0 ? highRiskKeys : reasons).join(", ")}`,
          diffPreview: {
            before: extractPatchPreviewBefore(
              currentRedacted as unknown as Readonly<Record<string, unknown>>,
              input.patch,
            ),
            after: input.patch,
          },
          requestedBy,
          mutation: {
            kind: "host-settings-patch",
            patch: input.patch,
          },
        });
        return {
          status: "approval_required",
          applied: false,
          approval: req,
          message: `High-risk CoByte settings change requires human approval in Control Center (requestId: ${req.requestId}).`,
        } satisfies HostControlOutcome;
      }
    }

    const updated = yield* deps.serverSettings.updateSettings(decodedPatch).pipe(
      Effect.mapError(
        (err) =>
          new ControlPlaneError({
            code: "action_failed",
            message: `Failed updating ServerSettings: ${formatCauseMessage(err)}`,
          }),
      ),
    );
    yield* controlPlane.approvals.recordAudit({
      event: "host_settings_applied",
      actor: actorToLabel(input.actor),
      keys: Object.keys(input.patch),
    });
    return {
      status: "applied",
      applied: true,
      data: {
        settings: redactAndEncodeSettings(updated),
      },
    } satisfies HostControlOutcome;
  });

  const upsertKeybinding: HostControlServiceShape["upsertKeybinding"] = Effect.fn(
    "HostControlService.upsertKeybinding",
  )(function* (input) {
    if (!deps.keybindings) {
      return yield* new ControlPlaneError({
        code: "service_unavailable",
        message: "Keybindings service is unavailable on this CoByte host.",
      });
    }
    const decoded = yield* decodeOrFail(
      decodeUpsertKeybinding,
      input.rule,
      "ServerUpsertKeybindingInput",
    );
    const snapshot = yield* deps.keybindings.upsertKeybindingRule(decoded).pipe(
      Effect.mapError(
        (err) =>
          new ControlPlaneError({
            code: "action_failed",
            message: `Failed upserting keybinding: ${formatCauseMessage(err)}`,
          }),
      ),
    );
    yield* controlPlane.approvals.recordAudit({
      event: "host_keybinding_upserted",
      actor: actorToLabel(input.actor),
      key: decoded.key,
      command: decoded.command,
    });
    return { status: "applied", applied: true, data: snapshot } satisfies HostControlOutcome;
  });

  const removeKeybinding: HostControlServiceShape["removeKeybinding"] = Effect.fn(
    "HostControlService.removeKeybinding",
  )(function* (input) {
    if (!deps.keybindings) {
      return yield* new ControlPlaneError({
        code: "service_unavailable",
        message: "Keybindings service is unavailable on this CoByte host.",
      });
    }
    const decoded = yield* decodeOrFail(
      decodeRemoveKeybinding,
      input.rule,
      "ServerRemoveKeybindingInput",
    );
    const snapshot = yield* deps.keybindings.removeKeybindingRule(decoded).pipe(
      Effect.mapError(
        (err) =>
          new ControlPlaneError({
            code: "action_failed",
            message: `Failed removing keybinding: ${formatCauseMessage(err)}`,
          }),
      ),
    );
    yield* controlPlane.approvals.recordAudit({
      event: "host_keybinding_removed",
      actor: actorToLabel(input.actor),
      key: decoded.key,
      command: decoded.command,
    });
    return { status: "applied", applied: true, data: snapshot } satisfies HostControlOutcome;
  });

  const updateProviderInstance: HostControlServiceShape["updateProviderInstance"] = Effect.fn(
    "HostControlService.updateProviderInstance",
  )(function* (input) {
    if (!deps.serverSettings) {
      return yield* new ControlPlaneError({
        code: "service_unavailable",
        message: "ServerSettingsService is unavailable on this CoByte host.",
      });
    }
    const secretHit =
      PluginKernel.findPlaintextSecretViolation(input.mutation, "providerMutation") ??
      (input.patch !== undefined
        ? PluginKernel.findPlaintextSecretViolation(input.patch, "settings")
        : undefined);
    if (secretHit) {
      return yield* new ControlPlaneError({
        code: "invalid_config",
        message: secretHit,
      });
    }
    const decodedMutation = yield* decodeOrFail(
      decodeProviderInstanceMutation,
      input.mutation,
      "ProviderInstanceMutation",
    );
    const decodedPatch =
      input.patch !== undefined
        ? yield* decodeOrFail(decodeServerSettingsPatch, input.patch, "ServerSettingsPatch")
        : undefined;

    const reasons = [
      `provider-instance-${decodedMutation.operation}:${decodedMutation.instanceId}`,
    ];
    if (input.actor.kind !== "host-client") {
      const requestedBy = yield* assertMainSessionForHighRisk(
        input.actor,
        `host.provider:${decodedMutation.instanceId}`,
        "update_provider",
        reasons,
      );
      if (requestedBy) {
        const currentRedacted = yield* deps.serverSettings.getSettings.pipe(
          Effect.map(redactAndEncodeSettings),
          Effect.mapError(
            (err) =>
              new ControlPlaneError({
                code: "action_failed",
                message: `Failed reading provider settings: ${formatCauseMessage(err)}`,
              }),
          ),
        );
        const req = yield* controlPlane.createHostApproval({
          kind: "provider-mutation",
          targetId: `host.provider:${decodedMutation.instanceId}`,
          reasons,
          summary: `${decodedMutation.operation} provider instance "${decodedMutation.instanceId}"`,
          diffPreview: {
            before: currentRedacted.providerInstances?.[decodedMutation.instanceId] ?? null,
            after: decodedMutation,
          },
          requestedBy,
          mutation: {
            kind: "provider-mutation",
            mutation: input.mutation,
            ...(input.patch !== undefined ? { patch: input.patch } : {}),
          },
        });
        return {
          status: "approval_required",
          applied: false,
          approval: req,
          message: `Provider instance change requires human approval in Control Center (requestId: ${req.requestId}).`,
        } satisfies HostControlOutcome;
      }
    }

    const updated = yield* deps.serverSettings
      .updateProviderInstance(decodedMutation, decodedPatch)
      .pipe(
        Effect.mapError(
          (err) =>
            new ControlPlaneError({
              code: "action_failed",
              message: `Failed updating provider instance: ${formatCauseMessage(err)}`,
            }),
        ),
      );
    return {
      status: "applied",
      applied: true,
      data: {
        providerInstances: redactAndEncodeSettings(updated).providerInstances,
      },
    } satisfies HostControlOutcome;
  });

  const setProviderExternalCompaction: HostControlServiceShape["setProviderExternalCompaction"] =
    Effect.fn("HostControlService.setProviderExternalCompaction")(function* (input) {
      if (!deps.serverSettings) {
        return yield* new ControlPlaneError({
          code: "service_unavailable",
          message: "ServerSettingsService is unavailable on this CoByte host.",
        });
      }
      const secretHit = PluginKernel.findPlaintextSecretViolation(
        input.externalCompaction,
        "externalCompaction",
      );
      if (secretHit) {
        return yield* new ControlPlaneError({
          code: "invalid_config",
          message: secretHit,
        });
      }
      const instanceId = yield* decodeOrFail(
        decodeProviderInstanceId,
        input.instanceId,
        "ProviderInstanceId",
      );
      const current = yield* deps.serverSettings.getSettings.pipe(
        Effect.mapError(
          (err) =>
            new ControlPlaneError({
              code: "action_failed",
              message: `Failed reading ServerSettings: ${formatCauseMessage(err)}`,
            }),
        ),
      );
      const existing = current.providerInstances[instanceId];
      if (!existing) {
        return yield* new ControlPlaneError({
          code: "invalid_config",
          message: `Provider instance "${instanceId}" was not found.`,
        });
      }
      const mergedCompaction = {
        ...(existing.externalCompaction ?? DEFAULT_PROVIDER_EXTERNAL_COMPACTION_SETTINGS),
        ...input.externalCompaction,
      };
      const decodedCompaction = yield* decodeOrFail(
        decodeExternalCompactionSettings,
        mergedCompaction,
        "ProviderExternalCompactionSettings",
      );
      const updated = yield* deps.serverSettings
        .updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: {
            ...existing,
            externalCompaction: decodedCompaction,
          },
        })
        .pipe(
          Effect.mapError(
            (err) =>
              new ControlPlaneError({
                code: "action_failed",
                message: `Failed updating provider external compaction: ${formatCauseMessage(err)}`,
              }),
          ),
        );
      return {
        status: "applied",
        applied: true,
        data: {
          instanceId,
          externalCompaction:
            redactAndEncodeSettings(updated).providerInstances?.[instanceId]?.externalCompaction ??
            decodedCompaction,
        },
      } satisfies HostControlOutcome;
    });

  const runPluginAction: HostControlServiceShape["runPluginAction"] = Effect.fn(
    "HostControlService.runPluginAction",
  )(function* (input) {
    if (input.action === "egress_audit") {
      const events = controlPlane.kernel.egress.getEvents();
      const maxItems = Math.max(1, Math.min(200, Math.trunc(input.limit ?? 50)));
      return {
        status: "ok",
        applied: false,
        data: {
          policy: controlPlane.kernel.egress.getPolicy(),
          blockedCount: events.filter((e) => e.verdict === "egress-denied").length,
          allowedCount: events.filter(
            (e) => e.verdict === "whitelist" || e.verdict === "loopback-allowed",
          ).length,
          totalEvents: events.length,
          recentEvents: events.slice(-maxItems),
          disclosures: PluginKernel.EGRESS_HONEST_DISCLOSURES,
        },
      } satisfies HostControlOutcome;
    }

    if (input.action === "egress_proof") {
      const proof = yield* Effect.sync(() =>
        controlPlane.kernel.egress.generateEgressProof({ runDetachedProbes: true }),
      );
      return { status: "ok", applied: true, data: proof } satisfies HostControlOutcome;
    }

    if (input.action === "legacy_scan") {
      const { discoverLegacySourcesReadOnly, scanLegacySourceReadOnly } =
        yield* loadLegacyImporter(controlPlane);
      const result = yield* Effect.sync(() => {
        const discovered = discoverLegacySourcesReadOnly();
        const custom =
          input.customSourceDir && input.customSourceDir.trim().length > 0
            ? [
                scanLegacySourceReadOnly({
                  baseDir: input.customSourceDir.trim(),
                  brand: "custom",
                }),
              ]
            : [];
        return {
          targetStateDir: controlPlane.stateDir,
          sources: [...discovered, ...custom],
        };
      });
      return { status: "ok", applied: false, data: result } satisfies HostControlOutcome;
    }

    if (input.action === "legacy_import") {
      const sourceBaseDir = input.sourceBaseDir?.trim();
      const categories = validateLegacyCategories(input.categories);
      if (!sourceBaseDir || !categories) {
        return yield* new ControlPlaneError({
          code: "invalid_config",
          pluginId: "builtin.legacy-importer",
          message:
            'legacy_import requires non-empty sourceBaseDir and valid categories (subset of "settings" | "keybindings" | "themes" | "stateDb" | "attachments" | "usageDb" | "secrets" | "providerAuth" | "acpRuntime" | "antigravitySessions").',
        });
      }
      const overwrite = input.overwrite ?? true;
      const importerCfg = yield* controlPlane.getPluginConfig("builtin.legacy-importer");
      const deferLockedStateDb =
        input.deferLockedStateDb ?? Boolean(importerCfg.deferLockedStateDb ?? true);
      const reasons = [`legacy-import-categories:${categories.join(",")}`];

      if (input.actor.kind !== "host-client") {
        const requestedBy = yield* assertMainSessionForHighRisk(
          input.actor,
          "builtin.legacy-importer",
          "legacy_import",
          reasons,
        );
        if (requestedBy) {
          const req = yield* controlPlane.createHostApproval({
            kind: "legacy-import",
            targetId: "builtin.legacy-importer",
            reasons,
            summary: `Import legacy data (${categories.join(", ")}) read-only from ${sourceBaseDir}`,
            diffPreview: {
              before: { targetStateDir: controlPlane.stateDir },
              after: {
                sourceBaseDir,
                sourceBrand: input.sourceBrand ?? "custom",
                categories,
                overwrite,
                deferLockedStateDb,
              },
            },
            requestedBy,
            mutation: {
              kind: "legacy-import",
              sourceBaseDir,
              ...(input.sourceBrand !== undefined ? { sourceBrand: input.sourceBrand } : {}),
              categories,
              overwrite,
              deferLockedStateDb,
            },
          });
          return {
            status: "approval_required",
            applied: false,
            approval: req,
            message: `Legacy ByteDock / T3 Code Plus / T3 Code read-only import requires human approval in Control Center (requestId: ${req.requestId}).`,
          } satisfies HostControlOutcome;
        }
      }

      const { runLegacyReadOnlyImport } = yield* loadLegacyImporter(controlPlane);
      const report = yield* Effect.tryPromise({
        try: () =>
          runLegacyReadOnlyImport({
            sourceBaseDir,
            sourceBrand: input.sourceBrand,
            targetStateDir: controlPlane.stateDir,
            categories,
            overwrite,
            deferLockedStateDb,
          }),
        catch: (cause) =>
          new ControlPlaneError({
            code: "action_failed",
            pluginId: "builtin.legacy-importer",
            message: `Legacy import failed: ${formatCauseMessage(cause)}`,
          }),
      });
      return { status: "applied", applied: true, data: report } satisfies HostControlOutcome;
    }

    if (input.action === "scaffold_local_plugin") {
      const pluginId = input.pluginId?.trim() ?? "";
      if (
        !LOCAL_PLUGIN_ID_RE.test(pluginId) ||
        pluginId.includes("..") ||
        pluginId.includes("/") ||
        pluginId.includes("\\")
      ) {
        return yield* new ControlPlaneError({
          code: "invalid_config",
          message: `Invalid local pluginId "${pluginId}". Must match ^[a-z0-9][a-z0-9._-]{1,63}$ without ".." or path separators.`,
        });
      }
      if (BUILTIN_ID_SET.has(pluginId)) {
        return yield* new ControlPlaneError({
          code: "invalid_config",
          pluginId,
          message: `Local plugin id "${pluginId}" collides with a builtin CoByte plugin.`,
        });
      }
      const displayName = input.displayName?.trim() || pluginId;
      const description =
        input.description?.trim() || `Local CoByte plugin scaffold for ${pluginId}.`;
      const created = yield* Effect.try({
        try: () =>
          writeScaffoldFiles({
            pluginsDir: controlPlane.pluginsDir,
            pluginId,
            displayName,
            description,
          }),
        catch: (cause) =>
          new ControlPlaneError({
            code: "invalid_config",
            pluginId,
            message: formatCauseMessage(cause),
          }),
      });
      const reload = yield* controlPlane.reloadFromDisk({ reason: `scaffold:${pluginId}` });
      yield* controlPlane.approvals.recordAudit({
        event: "local_plugin_scaffolded",
        pluginId,
        actor: actorToLabel(input.actor),
        pluginDir: created.pluginDir,
      });
      return {
        status: "applied",
        applied: true,
        data: {
          pluginId,
          ...created,
          approved: false,
          status: "disabled",
          activeRevision: reload.activeRevision,
        },
        message: `Created local plugin scaffold "${pluginId}" in disabled/unapproved state. Use cobyte_plugin_set_enabled to request human approval when ready.`,
      } satisfies HostControlOutcome;
    }

    if (
      input.action === "config_sync_status" ||
      input.action === "config_sync_configure" ||
      input.action === "config_sync_preview_export" ||
      input.action === "config_sync_export_bundle" ||
      input.action === "config_sync_inspect_bundle" ||
      input.action === "config_sync_push" ||
      input.action === "config_sync_pull_inspect" ||
      input.action === "config_sync_apply_import"
    ) {
      const syncDeps: PortableConfigSyncService.PortableConfigSyncDependencies = {
        stateDir: controlPlane.stateDir,
        controlPlane,
        serverSettings: deps.serverSettings,
        keybindings: deps.keybindings,
      };
      const payload = input.payload ?? {};

      if (input.action === "config_sync_status") {
        const data = yield* PortableConfigSyncService.getPortableConfigSyncStatus(syncDeps);
        return { status: "ok", applied: false, data } satisfies HostControlOutcome;
      }
      if (input.action === "config_sync_preview_export") {
        const data = yield* PortableConfigSyncService.previewPortableConfigExport(syncDeps);
        return { status: "ok", applied: false, data } satisfies HostControlOutcome;
      }
      if (input.action === "config_sync_export_bundle") {
        const clientSettings =
          payload.clientSettings &&
          typeof payload.clientSettings === "object" &&
          !Array.isArray(payload.clientSettings)
            ? (payload.clientSettings as Readonly<Record<string, unknown>>)
            : undefined;
        const data = yield* PortableConfigSyncService.exportPortableConfigBundle(syncDeps, {
          clientSettings,
        });
        return { status: "ok", applied: false, data } satisfies HostControlOutcome;
      }
      if (input.action === "config_sync_inspect_bundle") {
        const data = yield* PortableConfigSyncService.inspectPortableConfigBundle(syncDeps, {
          bundle: payload.bundle,
          bundleJson: typeof payload.bundleJson === "string" ? payload.bundleJson : undefined,
          filePath: typeof payload.filePath === "string" ? payload.filePath : undefined,
        });
        return { status: "ok", applied: false, data } satisfies HostControlOutcome;
      }
      if (input.action === "config_sync_pull_inspect") {
        const data = yield* PortableConfigSyncService.pullInspectPortableConfigSync(syncDeps, {
          pullRemote: payload.pullRemote === true,
        });
        return { status: "ok", applied: false, data } satisfies HostControlOutcome;
      }
      if (input.action === "config_sync_configure") {
        const secretHit = PluginKernel.findPlaintextSecretViolation(payload, "configSync");
        if (secretHit) {
          return yield* new ControlPlaneError({
            code: "invalid_config",
            message: secretHit,
          });
        }
        const data = yield* PortableConfigSyncService.configurePortableConfigSync(syncDeps, {
          repoDir: typeof payload.repoDir === "string" ? payload.repoDir : undefined,
          remoteUrl: typeof payload.remoteUrl === "string" ? payload.remoteUrl : undefined,
          branch: typeof payload.branch === "string" ? payload.branch : undefined,
        });
        return { status: "applied", applied: true, data } satisfies HostControlOutcome;
      }

      const syncAction = input.action === "config_sync_push" ? "push" : "apply_import";
      const secretHit = PluginKernel.findPlaintextSecretViolation(payload, "configSync");
      if (secretHit) {
        return yield* new ControlPlaneError({
          code: "invalid_config",
          message: secretHit,
        });
      }

      const hasSingleFileSource =
        (typeof payload.filePath === "string" && payload.filePath.trim().length > 0) ||
        (typeof payload.bundleJson === "string" && payload.bundleJson.trim().length > 0) ||
        (payload.bundle !== undefined && payload.bundle !== null);

      if (input.actor.kind !== "host-client") {
        const reasons = [`portable-config-sync:${syncAction}`];
        const requestedBy = yield* assertMainSessionForHighRisk(
          input.actor,
          CONTROL_PLANE_PLUGIN_ID,
          input.action,
          reasons,
        );
        if (requestedBy) {
          let approvalSummary: string;
          let diffBefore: Record<string, unknown>;
          let diffAfter: Record<string, unknown>;

          if (syncAction === "apply_import" && hasSingleFileSource) {
            const inspected = yield* PortableConfigSyncService.inspectPortableConfigBundle(
              syncDeps,
              {
                bundle: payload.bundle,
                bundleJson: typeof payload.bundleJson === "string" ? payload.bundleJson : undefined,
                filePath: typeof payload.filePath === "string" ? payload.filePath : undefined,
              },
            );
            if (!inspected.secretAuditPassed) {
              return yield* new ControlPlaneError({
                code: "invalid_config",
                message: `Import rejected by zero-secret gate: ${inspected.secretViolation ?? "secret detected"}`,
              });
            }
            const sourceLabel =
              inspected.filePath ?? `JSON bundle from ${inspected.manifest.sourceHost}`;
            approvalSummary = `Import portable CoByte JSON config (${sourceLabel}) with provider mappings`;
            diffBefore = {
              source: inspected.source,
              ...(inspected.filePath ? { filePath: inspected.filePath } : {}),
              sourceHost: inspected.manifest.sourceHost,
              exportedAt: inspected.manifest.exportedAt,
            };
            diffAfter = {
              sections: payload.sections ?? inspected.sections,
              providerMappings: payload.providerMappings ?? {},
              sourceProviders: inspected.sourceProviders.map((p) => ({
                sourceInstanceId: p.sourceInstanceId,
                driver: p.driver,
                ...(p.displayName !== undefined ? { displayName: p.displayName } : {}),
              })),
            };
          } else {
            const currentStatus =
              yield* PortableConfigSyncService.getPortableConfigSyncStatus(syncDeps);
            approvalSummary =
              syncAction === "push"
                ? `Export and commit portable CoByte config to ${currentStatus.config.repoDir}${payload.pushRemote === true ? " (and push to remote)" : ""}`
                : `Import portable CoByte config from ${currentStatus.config.repoDir} with provider mappings`;
            diffBefore = {
              repoDir: currentStatus.config.repoDir,
              branch: currentStatus.config.branch,
            };
            diffAfter = { ...payload };
          }

          const req = yield* controlPlane.createHostApproval({
            kind: "config-sync",
            targetId: CONTROL_PLANE_PLUGIN_ID,
            reasons,
            summary: approvalSummary,
            diffPreview: {
              before: diffBefore,
              after: diffAfter,
            },
            requestedBy,
            mutation: {
              kind: "config-sync",
              action: syncAction,
              payload,
            },
          });
          return {
            status: "approval_required",
            applied: false,
            approval: req,
            message: `Portable config sync (${syncAction}) requires human approval in Control Center (requestId: ${req.requestId}).`,
          } satisfies HostControlOutcome;
        }
      }

      if (syncAction === "push") {
        const data = yield* PortableConfigSyncService.pushPortableConfigSync(syncDeps, {
          commitMessage:
            typeof payload.commitMessage === "string" ? payload.commitMessage : undefined,
          pushRemote: payload.pushRemote === true,
          actor: actorToLabel(input.actor),
        });
        return { status: "applied", applied: true, data } satisfies HostControlOutcome;
      }

      const sections =
        payload.sections && typeof payload.sections === "object" && !Array.isArray(payload.sections)
          ? (payload.sections as {
              readonly settings?: boolean | undefined;
              readonly clientSettings?: boolean | undefined;
              readonly plugins?: boolean | undefined;
              readonly keybindings?: boolean | undefined;
              readonly themes?: boolean | undefined;
            })
          : undefined;
      const providerMappings =
        payload.providerMappings &&
        typeof payload.providerMappings === "object" &&
        !Array.isArray(payload.providerMappings)
          ? (payload.providerMappings as Readonly<Record<string, ProviderMappingDecision>>)
          : undefined;
      const data = yield* PortableConfigSyncService.applyPortableConfigSyncImport(syncDeps, {
        bundle: payload.bundle,
        bundleJson: typeof payload.bundleJson === "string" ? payload.bundleJson : undefined,
        filePath: typeof payload.filePath === "string" ? payload.filePath : undefined,
        sections,
        providerMappings,
        actor: actorToLabel(input.actor),
      });
      return { status: "applied", applied: true, data } satisfies HostControlOutcome;
    }

    // input.action === "invoke"
    const pluginId = input.pluginId?.trim() ?? "";
    const method = input.method?.trim() ?? "";
    if (!pluginId || !method) {
      return yield* new ControlPlaneError({
        code: "invalid_config",
        message: 'Plugin invoke requires non-empty "pluginId" and "method".',
      });
    }
    if (pluginId === CONTROL_PLANE_PLUGIN_ID) {
      return yield* new ControlPlaneError({
        code: "host_client_required",
        pluginId,
        message:
          'Direct MCP invocation of "builtin.control-plane" is forbidden; use dedicated cobyte_* tools and human approval.',
      });
    }
    if (pluginId === "builtin.legacy-importer" && method === "import") {
      return yield* new ControlPlaneError({
        code: "main_session_required",
        pluginId,
        message:
          'Use action="legacy_import" so legacy ByteDock / T3 Code Plus / T3 Code import passes through CoByte human approval.',
      });
    }
    const callerKind: "host-client" | "mcp" =
      input.actor.kind === "host-client" ? "host-client" : "mcp";
    if (callerKind === "mcp") {
      const hostOnlyBotsMethods = new Set(["resolveGate", "upsertBot", "updateSoul", "deleteBot"]);
      if (
        (pluginId === "builtin.bots-core" && hostOnlyBotsMethods.has(method)) ||
        (PluginKernel.isBotChannelPluginId(pluginId) && method !== "status")
      ) {
        return yield* new ControlPlaneError({
          code: "host_client_required",
          pluginId,
          message: `Direct MCP invocation of "${pluginId}.${method}" is forbidden; this operation requires a local CoByte host UI client.`,
        });
      }
    }
    const enabled = yield* controlPlane.isPluginEnabled(pluginId);
    if (!enabled) {
      return yield* new ControlPlaneError({
        code: "plugin_disabled",
        pluginId,
        message: `Plugin "${pluginId}" is currently disabled or unknown.`,
      });
    }
    const result = yield* BuiltinPluginRuntime.invokeBuiltinPluginMethod({
      kernel: controlPlane.kernel,
      controlPlane,
      targetStateDir: controlPlane.stateDir,
      pluginId,
      method,
      payload: input.payload ?? {},
      hostActorId: actorToLabel(input.actor),
      callerKind,
    }).pipe(
      Effect.mapError(
        (err) =>
          new ControlPlaneError({
            code: "action_failed",
            pluginId,
            message: err.message,
          }),
      ),
    );
    return { status: "ok", applied: true, data: result } satisfies HostControlOutcome;
  });

  const runUiControl: HostControlServiceShape["runUiControl"] = Effect.fn(
    "HostControlService.runUiControl",
  )(function* (input) {
    if (input.action === "open_control_center") {
      const tab = input.tab ?? "plugins";
      const command = yield* controlPlane.emitUiCommand({
        action: "open_control_center",
        tab,
        actor: actorToLabel(input.actor),
      });
      return { status: "applied", applied: true, data: command } satisfies HostControlOutcome;
    }

    if (input.action === "close_control_center") {
      const command = yield* controlPlane.emitUiCommand({
        action: "close_control_center",
        actor: actorToLabel(input.actor),
      });
      return { status: "applied", applied: true, data: command } satisfies HostControlOutcome;
    }

    if (input.action === "open_dock_panel") {
      const pluginId = input.pluginId?.trim() ?? "";
      if (!pluginId) {
        return yield* new ControlPlaneError({
          code: "invalid_config",
          message: 'open_dock_panel requires a non-empty "pluginId".',
        });
      }
      const nodeErr = validateDockPanelNode(input.node);
      if (nodeErr) {
        return yield* new ControlPlaneError({
          code: "invalid_config",
          pluginId,
          message: nodeErr,
        });
      }
      const command = yield* controlPlane.emitUiCommand({
        action: "open_dock_panel",
        pluginId,
        node: input.node,
        actor: actorToLabel(input.actor),
      });
      return { status: "applied", applied: true, data: command } satisfies HostControlOutcome;
    }

    if (input.action === "close_dock_panel") {
      const command = yield* controlPlane.emitUiCommand({
        action: "close_dock_panel",
        actor: actorToLabel(input.actor),
      });
      return { status: "applied", applied: true, data: command } satisfies HostControlOutcome;
    }

    if (input.action === "navigate") {
      const targetPath = input.path ?? "";
      if (!isSafeInternalRoutePath(targetPath)) {
        return yield* new ControlPlaneError({
          code: "invalid_config",
          message: `Unsafe navigation path "${targetPath}". Only relative internal paths starting with "/" (no "//", protocol, or script schemes) are allowed.`,
        });
      }
      const command = yield* controlPlane.emitUiCommand({
        action: "navigate",
        path: targetPath.trim(),
        actor: actorToLabel(input.actor),
      });
      return { status: "applied", applied: true, data: command } satisfies HostControlOutcome;
    }

    // notify
    const message = input.message?.trim() ?? "";
    if (!message || message.length > 500) {
      return yield* new ControlPlaneError({
        code: "invalid_config",
        message: "UI notify message must be 1 to 500 characters.",
      });
    }
    const command = yield* controlPlane.emitUiCommand({
      action: "notify",
      message,
      level: input.level ?? "info",
      actor: actorToLabel(input.actor),
    });
    return { status: "applied", applied: true, data: command } satisfies HostControlOutcome;
  });

  const runSystemControl: HostControlServiceShape["runSystemControl"] = Effect.fn(
    "HostControlService.runSystemControl",
  )(function* (input) {
    if (input.action === "status") {
      const hostResources = deps.hostResources
        ? yield* deps.hostResources.read.pipe(
            Effect.map((snapshot) => ({ available: true as const, snapshot })),
          )
        : { available: false as const };

      const storageCleanup = deps.storageCleanup
        ? yield* deps.storageCleanup.latestReport.pipe(
            Effect.map((latestReport) => ({ available: true as const, latestReport })),
          )
        : { available: false as const };

      const storageRetention = deps.storageRetention
        ? yield* deps.storageRetention
            .inspect()
            .pipe(Effect.map((diagnostics) => ({ available: true as const, diagnostics })))
        : { available: false as const };

      const databaseStorage = deps.databaseStorage
        ? yield* Stream.runHead(deps.databaseStorage.status).pipe(
            Effect.map((head) => ({
              available: true as const,
              status: Option.getOrElse(head, () => null),
            })),
          )
        : { available: false as const };

      const externalTunnel = deps.externalTunnel
        ? yield* deps.externalTunnel.getStatus.pipe(
            Effect.map((status) => ({ available: true as const, status })),
            Effect.catch((err) =>
              Effect.succeed({ available: true as const, error: formatCauseMessage(err) }),
            ),
          )
        : { available: false as const };

      const externalLauncher = deps.externalLauncher
        ? yield* deps.externalLauncher.resolveAvailableEditors().pipe(
            Effect.map((availableEditors) => ({
              available: true as const,
              availableEditors,
            })),
          )
        : { available: false as const };

      const quickLocalUpdate = yield* QuickLocalUpdateBridge.getQuickLocalUpdateStatus(
        controlPlane.stateDir,
      );
      const desktopShell = yield* DesktopShellBridge.getDesktopShellStatus(controlPlane.stateDir);

      return {
        status: "ok",
        applied: false,
        data: {
          hostResources,
          storageCleanup,
          storageRetention,
          databaseStorage,
          externalTunnel,
          externalLauncher,
          terminalManager: { available: deps.terminalManager !== undefined },
          quickLocalUpdate,
          desktopShell,
        },
      } satisfies HostControlOutcome;
    }

    if (input.action === "quick_local_update") {
      const payload = input.payload ?? {};
      const operation =
        payload.operation === "status" ||
        payload.operation === "check" ||
        payload.operation === "configure" ||
        payload.operation === "install"
          ? payload.operation
          : "status";

      if (operation === "status") {
        const data = yield* QuickLocalUpdateBridge.getQuickLocalUpdateStatus(controlPlane.stateDir);
        return { status: "ok", applied: false, data } satisfies HostControlOutcome;
      }

      if (operation === "check") {
        const data = yield* QuickLocalUpdateBridge.triggerQuickLocalUpdate(controlPlane.stateDir, {
          action: "check",
          triggerOrigin: "local-ai",
          requestedBy: actorToLabel(input.actor),
        });
        return { status: "applied", applied: true, data } satisfies HostControlOutcome;
      }
    }

    if (input.action === "desktop_shell_control") {
      const payload = input.payload ?? {};
      const operation =
        payload.operation === "status" ||
        payload.operation === "configure" ||
        payload.operation === "relaunch"
          ? payload.operation
          : "status";

      if (operation === "status") {
        const data = yield* DesktopShellBridge.getDesktopShellStatus(controlPlane.stateDir);
        return { status: "ok", applied: false, data } satisfies HostControlOutcome;
      }
    }

    if (input.action === "open_editor") {
      if (!deps.externalLauncher) {
        return yield* new ControlPlaneError({
          code: "service_unavailable",
          message: "ExternalLauncher service is unavailable on this CoByte host.",
        });
      }
      const decoded = yield* decodeOrFail(
        decodeLaunchEditor,
        input.payload ?? {},
        "LaunchEditorInput",
      );
      yield* deps.externalLauncher.launchEditor(decoded).pipe(
        Effect.mapError(
          (err) =>
            new ControlPlaneError({
              code: "action_failed",
              message: `Failed launching editor: ${formatCauseMessage(err)}`,
            }),
        ),
      );
      yield* controlPlane.approvals.recordAudit({
        event: "host_editor_launched",
        actor: actorToLabel(input.actor),
        editor: decoded.editor,
        cwd: decoded.cwd,
      });
      return {
        status: "applied",
        applied: true,
        data: { launched: true, editor: decoded.editor, cwd: decoded.cwd },
      } satisfies HostControlOutcome;
    }

    // High-risk system actions -> validate availability & payload, enforce main session + human approval.
    const payload = input.payload ?? {};
    const action: HostSystemActionKind = input.action;
    const reasons: Array<string> = [`system-action:${action}`];
    let summary = `Execute CoByte system action: ${action}`;
    let diffPreviewBefore: unknown = { action, status: "pending" };
    let diffPreviewAfter: unknown = { action, payload };

    if (action === "storage_cleanup") {
      if (!deps.storageCleanup) {
        return yield* new ControlPlaneError({
          code: "service_unavailable",
          message: "StorageCleanup service is unavailable on this CoByte host.",
        });
      }
      summary = "Run CoByte StorageCleanup immediately (deletes expired worktrees/logs/artifacts)";
    } else if (action === "database_reclaim") {
      if (!deps.databaseStorage) {
        return yield* new ControlPlaneError({
          code: "service_unavailable",
          message: "DatabaseStorage service is unavailable on this CoByte host.",
        });
      }
      reasons.push("restarts-cobyte-server");
      summary =
        "Reclaim SQLite database free space (approving will restart the CoByte server for offline VACUUM)";
    } else if (action === "tunnel_action") {
      if (!deps.externalTunnel) {
        return yield* new ControlPlaneError({
          code: "service_unavailable",
          message: "ExternalTunnelService is unavailable on this CoByte host.",
        });
      }
      const decoded = yield* decodeOrFail(
        decodeExternalTunnelAction,
        payload,
        "ExternalTunnelActionInput",
      );
      reasons.push(`tunnel-op:${decoded.action}`);
      summary = `Execute external tunnel action "${decoded.action}"`;
    } else if (action === "terminal_open") {
      if (!deps.terminalManager) {
        return yield* new ControlPlaneError({
          code: "service_unavailable",
          message: "TerminalManager service is unavailable on this CoByte host.",
        });
      }
      const decoded = yield* decodeOrFail(decodeTerminalOpen, payload, "TerminalOpenInput");
      summary = `Open host terminal "${decoded.terminalId}" in ${decoded.cwd}`;
    } else if (action === "terminal_write") {
      if (!deps.terminalManager) {
        return yield* new ControlPlaneError({
          code: "service_unavailable",
          message: "TerminalManager service is unavailable on this CoByte host.",
        });
      }
      const decoded = yield* decodeOrFail(decodeTerminalWrite, payload, "TerminalWriteInput");
      summary = `Write command input to host terminal "${decoded.terminalId}"`;
    } else if (action === "quick_local_update") {
      const current = yield* QuickLocalUpdateBridge.getQuickLocalUpdateStatus(
        controlPlane.stateDir,
      );
      if (!current.bridge || !current.desktopRunning) {
        return yield* new ControlPlaneError({
          code: "service_unavailable",
          message:
            "The CoByte desktop client is not running with Quick Local Update bridge support on this host.",
        });
      }
      if (!current.bridge.supported || !current.bridge.localAllowed) {
        return yield* new ControlPlaneError({
          code: "invalid_config",
          message: "Quick Local Update is available only on packaged Windows desktop builds.",
        });
      }
      if (payload.operation === "configure") {
        const patch = yield* decodeOrFail(
          decodeQuickLocalUpdatePatch,
          payload.preferences ?? {},
          "QuickLocalUpdateBridgePreferencesPatch",
        );
        const changedKeys = Object.keys(patch).filter(
          (key) => (patch as Record<string, unknown>)[key] !== undefined,
        );
        if (changedKeys.length === 0) {
          return yield* new ControlPlaneError({
            code: "invalid_config",
            message: "quick_local_update configure requires at least one setting in preferences.",
          });
        }
        const beforePrefs = {
          checkingEnabled: current.bridge.checkingEnabled,
          quickUpdateEnabled: current.bridge.quickUpdateEnabled,
          autoInstallQuickUpdate: current.bridge.autoInstallQuickUpdate,
          allowRemoteQuickUpdate: current.bridge.allowRemoteQuickUpdate,
          sourcePath: current.bridge.sourcePath,
        };
        const afterPrefs = {
          checkingEnabled: patch.checkingEnabled ?? beforePrefs.checkingEnabled,
          quickUpdateEnabled: patch.quickUpdateEnabled ?? beforePrefs.quickUpdateEnabled,
          autoInstallQuickUpdate:
            patch.autoInstallQuickUpdate ?? beforePrefs.autoInstallQuickUpdate,
          allowRemoteQuickUpdate:
            patch.allowRemoteQuickUpdate ?? beforePrefs.allowRemoteQuickUpdate,
          sourcePath: patch.sourcePath !== undefined ? patch.sourcePath : beforePrefs.sourcePath,
        };
        reasons.push("modifies-desktop-update-settings");
        if (patch.autoInstallQuickUpdate === true) {
          reasons.push("enables-auto-install-quick-update");
        }
        if (patch.allowRemoteQuickUpdate === true) {
          reasons.push("enables-remote-quick-update");
        }
        summary = `Update Quick Local Update switches (${changedKeys.join(", ")})`;
        diffPreviewBefore = beforePrefs;
        diffPreviewAfter = afterPrefs;
      } else {
        if (!current.bridge.checkingEnabled) {
          return yield* new ControlPlaneError({
            code: "invalid_config",
            message: "Update checks are disabled in Desktop Settings on this machine.",
          });
        }
        if (!current.bridge.quickUpdateEnabled) {
          return yield* new ControlPlaneError({
            code: "invalid_config",
            message: "Quick Local Update is disabled in Desktop Settings on this machine.",
          });
        }
        if (current.bridge.local.status !== "available" || !current.bridge.local.latest) {
          return yield* new ControlPlaneError({
            code: "invalid_config",
            message:
              current.bridge.local.message ??
              `No installable local package is ready (status: ${current.bridge.local.status}).`,
          });
        }
        const requestedTarget =
          typeof payload.targetVersion === "string" && payload.targetVersion.trim().length > 0
            ? payload.targetVersion.trim()
            : current.bridge.local.latest;
        if (requestedTarget !== current.bridge.local.latest) {
          return yield* new ControlPlaneError({
            code: "invalid_config",
            message: `Available local package version is ${current.bridge.local.latest}, not requested ${requestedTarget}.`,
          });
        }
        reasons.push("restarts-cobyte-desktop");
        summary = `Install Quick Local Update ${current.bridge.installedVersion} -> ${requestedTarget} (quits, installs silently, and relaunches CoByte)`;
        diffPreviewBefore = { installedVersion: current.bridge.installedVersion };
        diffPreviewAfter = { targetVersion: requestedTarget };
      }
    } else if (action === "desktop_shell_control") {
      const current = yield* DesktopShellBridge.getDesktopShellStatus(controlPlane.stateDir);
      if (!current.bridge || !current.desktopRunning) {
        return yield* new ControlPlaneError({
          code: "service_unavailable",
          message:
            "The CoByte desktop client is not running with desktop shell control bridge support on this host.",
        });
      }
      if (payload.operation === "relaunch") {
        reasons.push("restarts-cobyte-desktop");
        summary = `Relaunch CoByte Desktop (${current.bridge.appVersion})`;
        diffPreviewBefore = { appVersion: current.bridge.appVersion, state: "running" };
        diffPreviewAfter = { action: "relaunch" };
      } else {
        const patch = yield* decodeOrFail(
          decodeDesktopShellSettingsPatch,
          payload.patch ?? {},
          "DesktopShellSettingsPatch",
        );
        const changedKeys = Object.keys(patch).filter(
          (key) => (patch as Record<string, unknown>)[key] !== undefined,
        );
        if (changedKeys.length === 0) {
          return yield* new ControlPlaneError({
            code: "invalid_config",
            message: "desktop_shell_control configure requires at least one setting in patch.",
          });
        }
        reasons.push("modifies-desktop-shell-settings");
        if (
          patch.serverExposureMode !== undefined ||
          patch.tailscaleServeEnabled !== undefined ||
          patch.tailscaleServePort !== undefined ||
          patch.localEnvironmentEnabled !== undefined ||
          patch.wslOnly !== undefined ||
          patch.wslBackendEnabled !== undefined ||
          patch.wslDistro !== undefined
        ) {
          reasons.push("restarts-cobyte-desktop");
        }
        summary = `Update Electron desktop shell settings (${changedKeys.join(", ")})`;
        diffPreviewBefore = current.bridge.settings;
        diffPreviewAfter = { ...current.bridge.settings, ...patch };
      }
    } else if (action === "terminal_close") {
      if (!deps.terminalManager) {
        return yield* new ControlPlaneError({
          code: "service_unavailable",
          message: "TerminalManager service is unavailable on this CoByte host.",
        });
      }
      const decoded = yield* decodeOrFail(decodeTerminalClose, payload, "TerminalCloseInput");
      summary = `Close host terminal${decoded.terminalId ? ` "${decoded.terminalId}"` : "s"} for thread ${decoded.threadId}`;
    }

    const targetId = `host.system:${action}`;
    if (input.actor.kind !== "host-client") {
      const requestedBy = yield* assertMainSessionForHighRisk(
        input.actor,
        targetId,
        action,
        reasons,
      );
      if (requestedBy) {
        const req = yield* controlPlane.createHostApproval({
          kind: "system-action",
          targetId,
          reasons,
          summary,
          diffPreview: {
            before: diffPreviewBefore,
            after: diffPreviewAfter,
          },
          requestedBy,
          mutation: {
            kind: "system-action",
            action,
            payload,
          },
        });
        return {
          status: "approval_required",
          applied: false,
          approval: req,
          message: `System action "${action}" requires human approval in CoByte Control Center (requestId: ${req.requestId}).`,
        } satisfies HostControlOutcome;
      }
    }

    // Direct host-client invocation path.
    const hostResult = yield* executeHostMutation({
      request: {
        requestId: "host-direct",
        kind: "system-action",
        pluginId: targetId,
        riskLevel: "high",
        reasons,
        summary,
        diffPreview: { before: null, after: payload },
        requestedBy: { kind: "main-thread", threadId: "host-client" },
        expectedMtimeMs: 0,
        mutation: { kind: "system-action", action, payload },
        status: "approved",
        createdAt: "",
        createdAtMs: 0,
        expiresAt: "",
        expiresAtMs: 0,
      },
      mutation: { kind: "system-action", action, payload },
      actorId: actorToLabel(input.actor),
    });
    return { status: "applied", applied: true, data: hostResult } satisfies HostControlOutcome;
  });

  return {
    getCapabilitiesCatalog,
    readSettingsBundle,
    readClientSettings,
    patchServerSettings,
    patchClientSettings,
    upsertKeybinding,
    removeKeybinding,
    updateProviderInstance,
    setProviderExternalCompaction,
    runPluginAction,
    runUiControl,
    runSystemControl,
  };
};
