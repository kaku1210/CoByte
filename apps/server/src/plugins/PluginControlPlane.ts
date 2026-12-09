// @effect-diagnostics nodeBuiltinImport:off -- Control plane scans default ~/.cobyte/plugins and watches plugins.yml on disk.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@cobyte/shared/HostProcess";

import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type PluginsStreamEvent,
} from "@cobyte/contracts";
import * as PluginKernel from "@cobyte/plugin-kernel";
import {
  isApiVersionCompatible,
  resolveHostPlatform,
  selectRegistryAssetForPlatform,
  type CoBytePluginManifest,
  type PluginHostPlatform,
  type PluginRegistryEntry,
  type PluginRuntimeDescriptor,
} from "@cobyte/plugin-kernel";

import { isAuthenticInstallation } from "./OfficialPluginCatalog.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import {
  BotChannelError,
  type BotChannelWebSocketFactory,
  type BotsThreadBridge,
} from "./BotChannelRouter.ts";
import { makeBotsCoreService, type BotsCoreService } from "./BotsCoreService.ts";
import { BUILTIN_METHODS, BUILTIN_PLUGIN_MANIFESTS } from "./BuiltinPluginManifests.ts";
import {
  makeOfficialBotChannelsManager,
  type BotChannelCatalogEntry,
  type OfficialBotChannelsManager,
} from "./channels/OfficialBotChannelsManager.ts";
import type { NapCatChannelService } from "./NapCatChannelService.ts";
import { transportForChannel } from "./channels/BotTransportPlugins.ts";
import {
  makePluginApprovalStore,
  type ApprovalKind,
  type ControlPlaneApprovalRequest,
  type HostApprovalMutation,
  type PluginApprovalStoreService,
} from "./PluginApprovalStore.ts";
import {
  makeTokenOptimizerTelemetry,
  CONTEXT_XRAY_PLUGIN_ID,
  type TokenOptimizerTelemetryService,
} from "./TokenOptimizerTelemetry.ts";

export const CONTROL_PLANE_PLUGIN_ID = "builtin.control-plane";
export const CONTROL_PLANE_EVENTS_TOPIC = "events";

export class ControlPlaneError extends Schema.TaggedError<ControlPlaneError>()(
  "ControlPlaneError",
  {
    code: Schema.Literals([
      "plugin_not_found",
      "invalid_config",
      "stale_config",
      "main_session_required",
      "host_client_required",
      "plugin_disabled",
      "approval_not_found",
      "approval_expired",
      "approval_already_resolved",
      "service_unavailable",
      "action_failed",
      "io_error",
    ]),
    message: Schema.String,
    pluginId: Schema.optionalKey(Schema.String),
    requestId: Schema.optionalKey(Schema.String),
  },
) {}

export interface UiControlCommand {
  readonly commandId: string;
  readonly action:
    | "open_control_center"
    | "close_control_center"
    | "open_dock_panel"
    | "close_dock_panel"
    | "navigate"
    | "notify";
  readonly tab?: "plugins" | "xray" | "bots" | "sync" | "import" | undefined;
  readonly pluginId?: string | undefined;
  readonly node?: unknown;
  readonly path?: string | undefined;
  readonly message?: string | undefined;
  readonly level?: "info" | "success" | "warning" | "error" | undefined;
  readonly issuedAt: string;
  readonly actor: string;
}

export type HostMutationExecutor = (input: {
  readonly request: ControlPlaneApprovalRequest;
  readonly mutation: HostApprovalMutation;
  readonly actorId: string;
}) => Effect.Effect<unknown, ControlPlaneError>;

export type ControlPlaneActor =
  | { readonly kind: "host-client"; readonly actorId: string }
  | {
      readonly kind: "mcp-main-thread";
      readonly threadId: string;
      readonly providerInstanceId?: string | undefined;
    }
  | {
      readonly kind: "mcp-non-main";
      readonly reason: string;
      readonly actorId: string;
    };

export interface ConfigDiagnostic {
  readonly filePath: string;
  readonly pluginId?: string | undefined;
  readonly message: string;
  readonly observedAt: string;
}

export interface ControlPlanePluginEntry {
  readonly transportPluginId?: string;
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly revision: number;
  readonly execution: CoBytePluginManifest["execution"];
  readonly trust: CoBytePluginManifest["trust"];
  readonly status: "active" | "degraded" | "disabled";
  readonly enabled: boolean;
  readonly config: Readonly<Record<string, unknown>>;
  readonly approved: boolean;
  readonly permissionsFingerprint?: string | undefined;
  readonly sourcePath?: string | undefined;
  readonly bundled?: boolean | undefined;
  readonly overridden?: boolean | undefined;
  readonly bundledVersion?: string | undefined;
  readonly activeVersion?: string | undefined;
  readonly previousVersion?: string | undefined;
  readonly entryMode?: CoBytePluginManifest["entryMode"] | undefined;
  readonly runtimeKind?: CoBytePluginManifest["runtimeKind"] | undefined;
  readonly defaultEnabled?: boolean | undefined;
  readonly description?: string | undefined;
  readonly diskSizeBytes?: number | undefined;
  readonly restartRequired?: boolean | undefined;
  readonly clientAssets?: CoBytePluginManifest["clientAssets"] | undefined;
}

export interface ControlPlaneRegistryCatalogItem {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly minApiVersion: string;
  readonly description?: string | undefined;
  readonly runtimeKind?: CoBytePluginManifest["runtimeKind"] | undefined;
  readonly trust?: PluginRegistryEntry["trust"] | undefined;
  readonly defaultEnabled?: boolean | undefined;
  readonly signatureVerified: boolean;
  readonly compatible: boolean;
  readonly incompatibleReason?: string | undefined;
  readonly platformLabel: string;
  readonly downloadSizeBytes?: number | undefined;
  readonly installed: boolean;
  readonly installedVersion?: string | undefined;
  readonly updateAvailable: boolean;
  readonly permissions?: CoBytePluginManifest["permissions"] | undefined;
}

export interface ControlPlaneRegistryCatalog {
  readonly hostPlatform: PluginHostPlatform;
  readonly signatureVerified: boolean;
  readonly keyId?: string | undefined;
  readonly generatedAt?: string | undefined;
  readonly entries: ReadonlyArray<ControlPlaneRegistryCatalogItem>;
}

export interface ControlPlaneStateSnapshot {
  readonly pluginConfigPath: string;
  readonly pluginsDir: string;
  readonly bundledPluginsDir?: string | undefined;
  readonly mtimeMs: number;
  readonly activeRevision: number;
  readonly plugins: ReadonlyArray<ControlPlanePluginEntry>;
  readonly egressPolicy: PluginKernel.EgressPolicy;
  readonly lastConfigDiagnostic?: ConfigDiagnostic | undefined;
  readonly lastReloadDiagnostic?: PluginKernel.HotReloadErrorDiagnostic | undefined;
  readonly approvals: ReadonlyArray<ControlPlaneApprovalRequest>;
  readonly restartRequiredPlugins?: ReadonlyArray<string> | undefined;
  readonly pendingCleanupCount?: number | undefined;
  readonly hostPlatform?: PluginHostPlatform | undefined;
}

export type ControlPlaneMutationOutcome =
  | {
      readonly status: "applied";
      readonly pluginId: string;
      readonly enabled: boolean;
      readonly pluginStatus: "active" | "degraded" | "disabled";
      readonly config: Readonly<Record<string, unknown>>;
      readonly activeRevision: number;
      readonly mtimeMs: number;
    }
  | {
      readonly status: "approval_required";
      readonly request: ControlPlaneApprovalRequest;
    };

export interface ControlPlaneReloadOutcome {
  readonly status: "reloaded" | "skipped-unchanged" | "kept-previous-on-error";
  readonly previousRevision: number;
  readonly activeRevision: number;
  readonly mtimeMs: number;
  readonly plugins: ReadonlyArray<ControlPlanePluginEntry>;
  readonly configDiagnostic?: ConfigDiagnostic | undefined;
  readonly reloadDiagnostic?: PluginKernel.HotReloadErrorDiagnostic | undefined;
}

export interface ControlPlaneApprovalResolution {
  readonly request: ControlPlaneApprovalRequest;
  readonly applied?:
    | Extract<ControlPlaneMutationOutcome, { readonly status: "applied" }>
    | undefined;
  readonly hostResult?: unknown;
}

interface DiscoveredPlugin {
  readonly manifest: CoBytePluginManifest;
  readonly entryPath: string;
  readonly sourcePath: string;
  readonly permissionsFingerprint: string;
  readonly officialTreeDigest?: string | undefined;
  readonly layer: "bundled" | "user";
  readonly diskSizeBytes: number;
}

interface InternalRuntimeState {
  readonly mtimeMs: number;
  readonly enabledByPlugin: Readonly<Record<string, boolean>>;
  readonly configByPlugin: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly activeVersionByPlugin: Readonly<Record<string, string>>;
  readonly previousVersionByPlugin: Readonly<Record<string, string>>;
  readonly bundledPlugins: ReadonlyArray<DiscoveredPlugin>;
  readonly localPlugins: ReadonlyArray<DiscoveredPlugin>;
  readonly degradedLocalPluginIds: ReadonlySet<string>;
  readonly restartRequiredPluginIds: ReadonlySet<string>;
  readonly pendingCleanupCount: number;
  readonly hadLoadedDynamicPlugins: boolean;
  readonly lastConfigDiagnostic: ConfigDiagnostic | undefined;
  readonly lastReloadDiagnostic: PluginKernel.HotReloadErrorDiagnostic | undefined;
  readonly cursor: number;
}

export interface PluginControlPlaneService {
  readonly kernel: PluginKernel.PluginKernelService;
  readonly approvals: PluginApprovalStoreService;
  readonly tokenOptimizer: TokenOptimizerTelemetryService;
  readonly botsCore: BotsCoreService;
  readonly napcat: NapCatChannelService;
  readonly officialChannels: OfficialBotChannelsManager;
  readonly stateDir: string;
  readonly pluginConfigPath: string;
  readonly pluginsDir: string;
  readonly bundledPluginsDir?: string | undefined;
  readonly setThreadBridge: (bridge: BotsThreadBridge | undefined) => void;
  readonly listChannelCatalog: () => Effect.Effect<ReadonlyArray<BotChannelCatalogEntry>>;
  readonly getState: () => Effect.Effect<ControlPlaneStateSnapshot>;
  readonly listDescriptors: () => Effect.Effect<ReadonlyArray<PluginRuntimeDescriptor>>;
  readonly isPluginEnabled: (pluginId: string) => Effect.Effect<boolean>;
  readonly getPluginConfig: (pluginId: string) => Effect.Effect<Readonly<Record<string, unknown>>>;
  readonly setPluginEnabled: (input: {
    readonly pluginId: string;
    readonly enabled: boolean;
    readonly expectedMtimeMs?: number | undefined;
    readonly actor: ControlPlaneActor;
  }) => Effect.Effect<ControlPlaneMutationOutcome, ControlPlaneError>;
  readonly patchPluginConfig: (input: {
    readonly pluginId: string;
    readonly patch: Readonly<Record<string, unknown>>;
    readonly expectedMtimeMs?: number | undefined;
    readonly actor: ControlPlaneActor;
  }) => Effect.Effect<ControlPlaneMutationOutcome, ControlPlaneError>;
  readonly revertBundledPlugin: (input: {
    readonly pluginId: string;
    readonly actor: ControlPlaneActor;
  }) => Effect.Effect<
    {
      readonly pluginId: string;
      readonly revertedToVersion: string;
      readonly restartRequired: boolean;
      readonly activeRevision: number;
    },
    ControlPlaneError
  >;
  readonly uninstallPlugin: (input: {
    readonly pluginId: string;
    readonly deleteData?: boolean | undefined;
    readonly actor: ControlPlaneActor;
  }) => Effect.Effect<
    {
      readonly pluginId: string;
      readonly uninstalled: boolean;
      readonly pendingCleanup: boolean;
      readonly deletedData: boolean;
      readonly activeRevision: number;
    },
    ControlPlaneError
  >;
  readonly installCatalogPlugin: (input: {
    readonly pluginId: string;
    readonly actor: ControlPlaneActor;
  }) => Effect.Effect<
    { readonly pluginId: string; readonly version: string; readonly activeRevision: number },
    ControlPlaneError
  >;
  readonly resolveOfficialPluginRoot: (pluginId: string) => Effect.Effect<string | undefined>;
  readonly getRegistryCatalog: () => Effect.Effect<ControlPlaneRegistryCatalog>;
  readonly resolveClientAssetFile: (input: {
    readonly pluginId: string;
    readonly version: string;
    readonly relativeAssetPath: string;
  }) => Effect.Effect<
    | { readonly ok: true; readonly filePath: string; readonly expectedSha256?: string | undefined }
    | { readonly ok: false; readonly status: 400 | 403 | 404 | 409; readonly message: string }
  >;
  readonly onPluginsSynced: (
    listener: (state: { readonly enabledByPlugin: Readonly<Record<string, boolean>> }) => void,
  ) => () => void;
  readonly setHostMutationExecutor: (executor: HostMutationExecutor) => void;
  readonly createHostApproval: (input: {
    readonly kind: ApprovalKind;
    readonly targetId: string;
    readonly reasons: ReadonlyArray<string>;
    readonly summary: string;
    readonly diffPreview: { readonly before: unknown; readonly after: unknown };
    readonly requestedBy: ControlPlaneApprovalRequest["requestedBy"];
    readonly mutation: HostApprovalMutation;
  }) => Effect.Effect<ControlPlaneApprovalRequest>;
  readonly emitUiCommand: (
    command: Omit<UiControlCommand, "commandId" | "issuedAt">,
  ) => Effect.Effect<UiControlCommand>;
  readonly emitClientSettingsUpdated: (input: {
    readonly patch: Readonly<Record<string, unknown>>;
    readonly settings: unknown;
  }) => Effect.Effect<void>;
  readonly getLastUiCommand: () => Effect.Effect<UiControlCommand | undefined>;
  readonly resolveApproval: (input: {
    readonly requestId: string;
    readonly decision: "approve" | "reject";
    readonly actor: ControlPlaneActor;
    readonly note?: string | undefined;
  }) => Effect.Effect<ControlPlaneApprovalResolution, ControlPlaneError>;
  readonly reloadFromDisk: (options?: {
    readonly reason?: string | undefined;
  }) => Effect.Effect<ControlPlaneReloadOutcome>;
  readonly subscribeEvents: () => Stream.Stream<PluginsStreamEvent>;
}

export class PluginControlPlane extends Context.Service<
  PluginControlPlane,
  PluginControlPlaneService
>()("cobyte/plugins/PluginControlPlane") {}

const BUILTIN_BY_ID = new Map<string, CoBytePluginManifest>(
  BUILTIN_PLUGIN_MANIFESTS.map((m) => [m.id, m]),
);

const CONTROL_PLANE_METHODS: ReadonlyArray<{
  readonly method: string;
  readonly minScopes: ReadonlyArray<string>;
}> = [
  { method: "getState", minScopes: [AuthOrchestrationReadScope] },
  { method: "listApprovals", minScopes: [AuthOrchestrationReadScope] },
  { method: "installCatalogPlugin", minScopes: [AuthOrchestrationOperateScope] },
  { method: "getRegistryCatalog", minScopes: [AuthOrchestrationReadScope] },
  { method: CONTROL_PLANE_EVENTS_TOPIC, minScopes: [AuthOrchestrationReadScope] },
  { method: "setEnabled", minScopes: [AuthOrchestrationOperateScope] },
  { method: "patchConfig", minScopes: [AuthOrchestrationOperateScope] },
  { method: "resolveApproval", minScopes: [AuthOrchestrationOperateScope] },
  { method: "revertBundled", minScopes: [AuthOrchestrationOperateScope] },
  { method: "uninstallPlugin", minScopes: [AuthOrchestrationOperateScope] },
  { method: "configSyncStatus", minScopes: [AuthOrchestrationReadScope] },
  { method: "configSyncConfigure", minScopes: [AuthOrchestrationOperateScope] },
  { method: "configSyncPreviewExport", minScopes: [AuthOrchestrationReadScope] },
  { method: "configSyncExportBundle", minScopes: [AuthOrchestrationReadScope] },
  { method: "configSyncInspectBundle", minScopes: [AuthOrchestrationReadScope] },
  { method: "configSyncPush", minScopes: [AuthOrchestrationOperateScope] },
  { method: "configSyncPullInspect", minScopes: [AuthOrchestrationReadScope] },
  { method: "configSyncApplyImport", minScopes: [AuthOrchestrationOperateScope] },
  { method: "quickLocalUpdateStatus", minScopes: [AuthOrchestrationReadScope] },
  { method: "quickLocalUpdateTrigger", minScopes: [AuthOrchestrationOperateScope] },
];

function notifySyncListeners(
  listeners: ReadonlySet<
    (state: { readonly enabledByPlugin: Readonly<Record<string, boolean>> }) => void
  >,
  enabledByPlugin: Readonly<Record<string, boolean>>,
): void {
  for (const listener of listeners) {
    try {
      listener({ enabledByPlugin });
    } catch {
      // Keep plugin sync resilient to observer errors.
    }
  }
}

function tryRemoveEmptyDir(dirPath: string): void {
  try {
    if (NodeFS.existsSync(dirPath) && NodeFS.readdirSync(dirPath).length === 0) {
      NodeFS.rmdirSync(dirPath);
    }
  } catch {
    // Best-effort cleanup of empty parent folder.
  }
}

function isoFromMs(ms: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

function isJsonEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function getDefaultPluginEnabled(pluginId: string): boolean {
  if (pluginId === "builtin.remote-gateway" || PluginKernel.isBotChannelPluginId(pluginId)) {
    return false;
  }
  return BUILTIN_BY_ID.has(pluginId);
}

function buildDefaultState(): InternalRuntimeState {
  const enabledByPlugin: Record<string, boolean> = {};
  const configByPlugin: Record<string, Readonly<Record<string, unknown>>> = {};
  for (const manifest of BUILTIN_PLUGIN_MANIFESTS) {
    enabledByPlugin[manifest.id] = getDefaultPluginEnabled(manifest.id);
    configByPlugin[manifest.id] = PluginKernel.getDefaultPluginConfig(manifest.id);
  }
  return {
    mtimeMs: 0,
    enabledByPlugin,
    configByPlugin,
    activeVersionByPlugin: {},
    previousVersionByPlugin: {},
    bundledPlugins: [],
    localPlugins: [],
    degradedLocalPluginIds: new Set(),
    restartRequiredPluginIds: new Set(),
    pendingCleanupCount: 0,
    hadLoadedDynamicPlugins: false,
    lastConfigDiagnostic: undefined,
    lastReloadDiagnostic: undefined,
    cursor: 0,
  };
}

/**
 * Resolves the read-only bundled official plugins directory for packaged desktop builds
 * (`resources/bundled-plugins`) or dev workspace checkouts (`apps/desktop/bundled-plugins`).
 */
export function resolveDefaultBundledPluginsDir(): string | undefined {
  const envOverride = process.env.COBYTE_BUNDLED_PLUGINS_DIR?.trim();
  if (envOverride && NodeFS.existsSync(envOverride)) {
    return NodePath.resolve(envOverride);
  }
  const resourcesPath = (process as NodeJS.Process & { readonly resourcesPath?: string })
    .resourcesPath;
  if (typeof resourcesPath === "string" && resourcesPath.length > 0) {
    const packagedDir = NodePath.join(resourcesPath, "bundled-plugins");
    if (NodeFS.existsSync(packagedDir)) {
      return packagedDir;
    }
  }
  // When Electron spawns `resources/{server,app}.asar/apps/server/dist/bin.mjs` with
  // `ELECTRON_RUN_AS_NODE=1`, `process.resourcesPath` is unset, so probe ASAR-sibling resources too.
  const relativeCandidates = [
    NodePath.resolve(import.meta.dirname, "../../../../bundled-plugins"),
    NodePath.resolve(import.meta.dirname, "../../../bundled-plugins"),
    NodePath.resolve(import.meta.dirname, "../../../desktop/bundled-plugins"),
  ];
  for (const candidate of relativeCandidates) {
    if (NodeFS.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function isValidManifestObject(raw: unknown): raw is CoBytePluginManifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const m = raw as Partial<CoBytePluginManifest>;
  const apiCompatible =
    m.apiVersion === "0.1" ||
    (typeof m.apiVersion === "string" &&
      isApiVersionCompatible(
        PluginKernel.DEFAULT_PLUGIN_API_VERSION,
        typeof m.minApiVersion === "string" ? m.minApiVersion : m.apiVersion,
      ));
  return (
    typeof m.id === "string" &&
    m.id.trim().length > 0 &&
    typeof m.name === "string" &&
    m.name.trim().length > 0 &&
    typeof m.version === "string" &&
    apiCompatible &&
    typeof m.execution === "string" &&
    typeof m.trust === "string" &&
    m.permissions !== undefined &&
    typeof m.permissions === "object"
  );
}

function findManifestPath(dirPath: string): string | undefined {
  const v2Path = NodePath.join(dirPath, "cobyte-plugin.json");
  if (NodeFS.existsSync(v2Path)) return v2Path;
  const legacyPath = NodePath.join(dirPath, "manifest.json");
  if (NodeFS.existsSync(legacyPath)) return legacyPath;
  return undefined;
}

function computeDirectorySizeBytes(rootDir: string, maxFiles = 2000): number {
  let total = 0;
  let seen = 0;
  const stack: Array<string> = [rootDir];
  while (stack.length > 0 && seen < maxFiles) {
    const current = stack.pop();
    if (!current) continue;
    let entries: ReadonlyArray<NodeFS.Dirent>;
    try {
      entries = NodeFS.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (seen >= maxFiles) break;
      const fullPath = NodePath.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        seen += 1;
        try {
          total += NodeFS.statSync(fullPath).size;
        } catch {
          // Ignore transient race during scan.
        }
      }
    }
  }
  return total;
}

function compareSemverDesc(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10));
  const pb = b.split(".").map((n) => Number.parseInt(n, 10));
  for (let i = 0; i < 3; i += 1) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}

function resolvePluginRootForEntry(
  containerDir: string,
  pluginDirName: string,
  layer: "bundled" | "user",
  activeVersionsByPlugin: Readonly<Record<string, string>>,
): { readonly pluginRoot: string; readonly manifestPath: string } | undefined {
  const flatManifest = findManifestPath(containerDir);
  if (flatManifest) {
    return { pluginRoot: containerDir, manifestPath: flatManifest };
  }
  if (layer !== "user") return undefined;

  const preferredVersion = activeVersionsByPlugin[pluginDirName];
  if (preferredVersion) {
    const versionDir = NodePath.join(containerDir, preferredVersion);
    if (NodeFS.existsSync(versionDir)) {
      const manifestPath = findManifestPath(versionDir);
      if (manifestPath) {
        return { pluginRoot: versionDir, manifestPath };
      }
    }
  }

  let subdirs: ReadonlyArray<NodeFS.Dirent> = [];
  try {
    subdirs = NodeFS.readdirSync(containerDir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  const versionCandidates = subdirs
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort(compareSemverDesc);

  for (const versionName of versionCandidates) {
    const candidateRoot = NodePath.join(containerDir, versionName);
    const manifestPath = findManifestPath(candidateRoot);
    if (manifestPath) {
      return { pluginRoot: candidateRoot, manifestPath };
    }
  }
  return undefined;
}

function scanPluginsDirectory(
  pluginsDir: string | undefined,
  options: {
    readonly layer: "bundled" | "user";
    readonly catalogVerified?: boolean | undefined;
    readonly officialDigest?: (id: string, version: string) => string | undefined;
    readonly activeVersionsByPlugin?: Readonly<Record<string, string>> | undefined;
  },
): {
  readonly discovered: ReadonlyArray<DiscoveredPlugin>;
  readonly errors: ReadonlyArray<PluginKernel.HotReloadErrorDiagnostic>;
} {
  if (!pluginsDir || !NodeFS.existsSync(pluginsDir)) {
    return { discovered: [], errors: [] };
  }
  const discovered: Array<DiscoveredPlugin> = [];
  const errors: Array<PluginKernel.HotReloadErrorDiagnostic> = [];
  const activeVersions = options.activeVersionsByPlugin ?? {};

  let entries: ReadonlyArray<NodeFS.Dirent> = [];
  try {
    entries = NodeFS.readdirSync(pluginsDir, { withFileTypes: true });
  } catch (cause) {
    return {
      discovered: [],
      errors: [
        {
          pluginId: options.layer === "bundled" ? "bundled-scan" : "local-scan",
          tag: "ScanError",
          file: pluginsDir,
          line: 1,
          column: 1,
          message: cause instanceof Error ? cause.message : String(cause),
        },
      ],
    };
  }

  for (const dir of entries) {
    if (!dir.isDirectory() || dir.name.startsWith(".")) continue;
    const containerDir = NodePath.join(pluginsDir, dir.name);
    const resolved = resolvePluginRootForEntry(
      containerDir,
      dir.name,
      options.layer,
      activeVersions,
    );
    if (!resolved) continue;
    const { pluginRoot, manifestPath } = resolved;

    try {
      const parsed = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8")) as unknown;
      if (!isValidManifestObject(parsed)) {
        errors.push({
          pluginId: dir.name,
          tag: "ManifestValidationError",
          file: manifestPath,
          line: 1,
          column: 1,
          message:
            "Invalid plugin manifest schema (requires id, name, version, compatible apiVersion, execution, trust, permissions).",
        });
        continue;
      }
      if (BUILTIN_BY_ID.has(parsed.id) || parsed.id === CONTROL_PLANE_PLUGIN_ID) {
        errors.push({
          pluginId: parsed.id,
          tag: "ManifestValidationError",
          file: manifestPath,
          line: 1,
          column: 1,
          message: `Plugin id "${parsed.id}" collides with a builtin CoByte plugin.`,
        });
        continue;
      }
      const relativeEntry =
        parsed.entry?.server ??
        (parsed.entryMode === "prebuilt" &&
        NodeFS.existsSync(NodePath.join(pluginRoot, "dist/server.cjs"))
          ? "./dist/server.cjs"
          : NodeFS.existsSync(NodePath.join(pluginRoot, "index.ts"))
            ? "./index.ts"
            : "./index.js");
      const entryPath = NodePath.resolve(pluginRoot, relativeEntry);
      const resolvedRoot = NodePath.resolve(pluginRoot);
      if (entryPath !== resolvedRoot && !entryPath.startsWith(`${resolvedRoot}${NodePath.sep}`)) {
        errors.push({
          pluginId: parsed.id,
          tag: "ManifestValidationError",
          file: manifestPath,
          line: 1,
          column: 1,
          message: `Plugin entry path "${relativeEntry}" escapes its plugin directory.`,
        });
        continue;
      }
      const digest =
        options.layer === "bundled"
          ? options.officialDigest?.(parsed.id, parsed.version)
          : activeVersions[parsed.id] === parsed.version
            ? options.officialDigest?.(parsed.id, parsed.version)
            : undefined;
      const versionDirOk =
        options.layer === "bundled"
          ? dir.name === parsed.id
          : dir.name === parsed.id && NodePath.basename(pluginRoot) === parsed.version;
      const officialTreeDigest =
        (options.layer !== "bundled" || options.catalogVerified === true) &&
        digest &&
        versionDirOk &&
        isAuthenticInstallation(pluginRoot, digest)
          ? digest
          : undefined;
      if (options.layer === "bundled" && officialTreeDigest === undefined) {
        errors.push({
          pluginId: parsed.id,
          tag: "BundledIntegrityError",
          file: manifestPath,
          line: 1,
          column: 1,
          message:
            options.catalogVerified !== true
              ? `Bundled plugin "${parsed.id}" rejected: signed official catalog is missing or failed Ed25519 signature verification.`
              : !digest
                ? `Bundled plugin "${parsed.id}@${parsed.version}" rejected: missing verified official catalog entry or treeSha256.`
                : `Bundled plugin "${parsed.id}@${parsed.version}" rejected: treeSha256 integrity verification failed.`,
        });
      }
      discovered.push({
        manifest:
          options.layer === "user"
            ? {
                ...parsed,
                trust: officialTreeDigest
                  ? "builtin"
                  : parsed.trust === "local-dev"
                    ? "local-dev"
                    : "community",
              }
            : parsed,
        officialTreeDigest,
        entryPath,
        sourcePath: pluginRoot,
        permissionsFingerprint: PluginKernel.computePluginPermissionsFingerprint(parsed),
        layer: options.layer,
        diskSizeBytes: computeDirectorySizeBytes(pluginRoot),
      });
    } catch (cause) {
      errors.push({
        pluginId: dir.name,
        tag: "ManifestParseError",
        file: manifestPath,
        line: 1,
        column: 1,
        message: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }

  return {
    discovered: discovered.sort((a, b) => a.manifest.id.localeCompare(b.manifest.id)),
    errors,
  };
}

/** Singleton control plane coordinating plugins.yml, default ~/.cobyte/plugins watcher, hot reload, MCP mutations, and human approvals. */
export const makePluginControlPlane = Effect.fn("PluginControlPlane.make")(function* (options: {
  readonly kernel: PluginKernel.PluginKernelService;
  readonly stateDir: string;
  readonly logsDir: string;
  readonly pluginConfigPath: string;
  readonly pluginsDir: string;
  readonly bundledPluginsDir?: string | undefined;
  readonly registryDir?: string | undefined;
  readonly archiveMirrorDir?: string | undefined;
  readonly registryCatalogProvider?:
    | (() => Effect.Effect<{
        readonly signatureVerified: boolean;
        readonly keyId?: string | undefined;
        readonly generatedAt?: string | undefined;
        readonly entries: ReadonlyArray<PluginRegistryEntry>;
      }>)
    | undefined;
  readonly secretStore?: ServerSecretStore.ServerSecretStore["Service"] | undefined;
  readonly getWorkspaceRoots?: (() => Effect.Effect<ReadonlyArray<string>>) | undefined;
  readonly fetchImpl?: typeof globalThis.fetch | undefined;
  readonly webSocketFactory?: BotChannelWebSocketFactory | undefined;
  readonly autoStartChannels?: boolean | undefined;
  readonly watchFiles?: boolean | undefined;
  readonly approvalTtlMs?: number | undefined;
}) {
  const catalogDir = options.registryDir ?? options.bundledPluginsDir;
  const releaseCatalog =
    catalogDir && NodeFS.existsSync(NodePath.join(catalogDir, "registry.json"))
      ? yield* PluginKernel.readOfficialCatalog(catalogDir).pipe(
          Effect.tapError((err) => Effect.logError("Plugin catalog rejected", err)),
          Effect.option,
        )
      : Option.none<PluginKernel.PluginRegistryDocument>();
  const registry = Option.getOrUndefined(releaseCatalog);
  const [systemPlatform, systemArch] = yield* Effect.all([
    HostProcess.Platform,
    HostProcess.Architecture,
  ]);
  const officialPlatform = resolveHostPlatform(systemPlatform, systemArch) ?? "noarch";
  function officialAsset(id: string, version?: string) {
    const entry = registry?.plugins.find(
      (p) => p.id === id && p.trust === "official" && (!version || p.version === version),
    );
    const asset = entry && selectRegistryAssetForPlatform(entry, officialPlatform);
    return entry && asset?.treeSha256 ? { entry, asset } : undefined;
  }
  const serviceScope = yield* Scope.Scope;
  const opGate = yield* Semaphore.make(1);
  // Strict lock hierarchy: approvalGate -> opGate (never reverse) so approved host mutations
  // (e.g. portable config import updating plugins) can safely call controlPlane mutations without deadlocking.
  const approvalGate = yield* Semaphore.make(1);
  const configService = yield* PluginKernel.makePluginConfigService(options.pluginConfigPath);
  const approvals = yield* makePluginApprovalStore({
    stateDir: options.stateDir,
    logsDir: options.logsDir,
    defaultTtlMs: options.approvalTtlMs,
  });
  const tokenOptimizer = makeTokenOptimizerTelemetry(options.kernel, serviceScope);
  const stateRef = yield* Ref.make<InternalRuntimeState>(buildDefaultState());
  const lastWrittenMtimeRef = yield* Ref.make<number | undefined>(undefined);
  const lastUiCommandRef = yield* Ref.make<UiControlCommand | undefined>(undefined);
  const eventsPubSub = yield* PubSub.unbounded<PluginsStreamEvent>();
  const expirationFibers = new Map<string, Fiber.Fiber<void, never>>();
  let hostMutationExecutor: HostMutationExecutor | undefined;
  let currentThreadBridge: BotsThreadBridge | undefined;
  let persistChannelPatchImpl:
    | ((input: {
        readonly pluginId: string;
        readonly computePatch: (
          prevConfig: Readonly<Record<string, unknown>>,
        ) => Readonly<Record<string, unknown>> | null;
        readonly actorSummary: string;
      }) => Effect.Effect<void, BotChannelError>)
    | undefined;

  const emitControlEvent = Effect.fn("PluginControlPlane.emitControlEvent")(function* (
    kind: string,
    payload: Readonly<Record<string, unknown>>,
  ) {
    const active = yield* options.kernel.revisions.active();
    const cursor = yield* Ref.modify(stateRef, (s) => {
      const nextCursor = s.cursor + 1;
      return [nextCursor, { ...s, cursor: nextCursor }] as const;
    });
    yield* PubSub.publish(eventsPubSub, {
      cursor: String(cursor),
      revision: active.rev,
      pluginId: CONTROL_PLANE_PLUGIN_ID,
      topic: CONTROL_PLANE_EVENTS_TOPIC,
      qos: "interactive",
      payload: { ...payload, kind },
    });
  });

  const expireDueAndEmit = Effect.fn("PluginControlPlane.expireDueAndEmit")(function* () {
    const result = yield* approvals.expireDue();
    if (result.expiredIds.length > 0) {
      for (const expiredId of result.expiredIds) {
        expirationFibers.delete(expiredId);
      }
      yield* emitControlEvent("approval-expired", {
        requestIds: result.expiredIds,
        pendingApprovals: result.pendingCount,
      });
    }
    return result;
  });

  const scheduleApprovalExpiration = Effect.fn("PluginControlPlane.scheduleApprovalExpiration")(
    function* (req: ControlPlaneApprovalRequest) {
      const nowMs = yield* Clock.currentTimeMillis;
      const delayMs = Math.max(0, req.expiresAtMs - nowMs);
      const watcher = yield* Effect.forkIn(
        Effect.sleep(Duration.millis(delayMs)).pipe(
          Effect.andThen(expireDueAndEmit()),
          Effect.ensuring(
            Effect.sync(() => {
              expirationFibers.delete(req.requestId);
            }),
          ),
          Effect.ignoreCause({ log: true }),
        ),
        serviceScope,
      );
      expirationFibers.set(req.requestId, watcher);
    },
  );

  const cancelApprovalExpiration = (requestId: string) => {
    const watcher = expirationFibers.get(requestId);
    if (!watcher) return Effect.void;
    expirationFibers.delete(requestId);
    return Fiber.interrupt(watcher);
  };

  const exposedApprovals: PluginApprovalStoreService = {
    ...approvals,
    listApprovals: () => expireDueAndEmit().pipe(Effect.andThen(approvals.listApprovals())),
  };

  const bootNowMs = yield* Clock.currentTimeMillis;
  const botsCore = makeBotsCoreService({
    stateDir: options.stateDir,
    emitEvent: (kind, payload) => emitControlEvent(kind, payload),
    initialNowMs: bootNowMs,
  });
  const hasControlPlaneApproval = (requestId: string) =>
    exposedApprovals
      .listApprovals()
      .pipe(Effect.map((list) => list.some((a) => a.requestId === requestId)));
  const officialChannels = yield* makeOfficialBotChannelsManager({
    kernel: options.kernel,
    botsCore,
    secretStore: options.secretStore,
    getThreadBridge: () => currentThreadBridge,
    getWorkspaceRoots: options.getWorkspaceRoots,
    hasControlPlaneApproval,
    bindAllowlist: (bindInput) => {
      if (!persistChannelPatchImpl) {
        return Effect.fail(
          new BotChannelError({ message: "Control plane persistence is not initialized." }),
        );
      }
      return persistChannelPatchImpl({
        pluginId: bindInput.pluginId,
        actorSummary: "channel-pairing-bind",
        computePatch: (prevConfig) => {
          const patch: Record<string, unknown> = {};
          if (bindInput.addUserId) {
            const current = Array.isArray(prevConfig.allowedUserIds)
              ? prevConfig.allowedUserIds.filter((v): v is string => typeof v === "string")
              : [];
            if (!current.includes(bindInput.addUserId)) {
              patch.allowedUserIds = [...current, bindInput.addUserId];
            }
          }
          if (bindInput.addGroupId && "allowedGroupIds" in prevConfig) {
            const current = Array.isArray(prevConfig.allowedGroupIds)
              ? prevConfig.allowedGroupIds.filter((v): v is string => typeof v === "string")
              : [];
            if (!current.includes(bindInput.addGroupId)) {
              patch.allowedGroupIds = [...current, bindInput.addGroupId];
            }
          }
          return Object.keys(patch).length > 0 ? patch : null;
        },
      });
    },
    applyImportedConfig: (importInput) => {
      if (!persistChannelPatchImpl) {
        return Effect.fail(
          new BotChannelError({ message: "Control plane persistence is not initialized." }),
        );
      }
      return persistChannelPatchImpl({
        pluginId: importInput.pluginId,
        actorSummary: "host:local-config-import",
        computePatch: () => importInput.patch,
      });
    },
    emitEvent: (kind, payload) => emitControlEvent(kind, payload),
    fetchImpl: options.fetchImpl,
    webSocketFactory: options.webSocketFactory,
    autoStartChannels: options.autoStartChannels,
  });

  const napcat = officialChannels.napcat;

  // Ensure builtin manifests and broker methods are registered once on the shared kernel.
  const registerBuiltinsOnce = Effect.gen(function* () {
    const existing = yield* options.kernel.listDescriptors();
    const active =
      existing.length > 0
        ? yield* options.kernel.revisions.active()
        : yield* options.kernel.revisions.installRevision({
            manifests: BUILTIN_PLUGIN_MANIFESTS,
          });
    for (const spec of BUILTIN_METHODS) {
      yield* options.kernel.broker.registerMethod({
        pluginId: spec.pluginId,
        method: spec.method,
        revision: active.rev,
        methodMinScopes: spec.minScopes,
        manifestScopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      });
    }
    for (const spec of CONTROL_PLANE_METHODS) {
      yield* options.kernel.broker.registerMethod({
        pluginId: CONTROL_PLANE_PLUGIN_ID,
        method: spec.method,
        revision: active.rev,
        methodMinScopes: spec.minScopes,
        manifestScopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      });
    }
    yield* botsCore.attachKernelHooks(options.kernel, active.rev);
  });

  const syncListeners = new Set<
    (state: { readonly enabledByPlugin: Readonly<Record<string, boolean>> }) => void
  >();

  interface ResolvedDynamicPlugin {
    readonly effective: DiscoveredPlugin;
    readonly bundled?: DiscoveredPlugin | undefined;
    readonly overridden: boolean;
    readonly approved: boolean;
    readonly effectiveEnabled: boolean;
  }

  const resolveDynamicPlugins = Effect.fn("PluginControlPlane.resolveDynamicPlugins")(function* (
    st: InternalRuntimeState,
  ) {
    const localById = new Map<string, DiscoveredPlugin>(
      st.localPlugins.map((p) => [p.manifest.id, p]),
    );
    const bundledIds = new Set<string>();
    const resolved: Array<ResolvedDynamicPlugin> = [];

    for (const bundled of st.bundledPlugins) {
      const id = bundled.manifest.id;
      bundledIds.add(id);
      const userOverride = localById.get(id);
      let overrideApproved = false;
      if (userOverride) {
        overrideApproved =
          userOverride.officialTreeDigest !== undefined ||
          (yield* approvals.isLocalPluginApproved(id, userOverride.permissionsFingerprint));
      }
      const bundledAuthentic = Boolean(
        registry !== undefined &&
        bundled.officialTreeDigest !== undefined &&
        isAuthenticInstallation(bundled.sourcePath, bundled.officialTreeDigest),
      );
      const useOverride = Boolean(userOverride && overrideApproved);
      const effective = useOverride ? userOverride! : bundled;
      const approved = useOverride ? true : bundledAuthentic;
      const defaultEnabled = bundled.manifest.defaultEnabled !== false;
      const explicitEnabled = st.enabledByPlugin[id];
      const effectiveEnabled =
        approved && (explicitEnabled !== undefined ? explicitEnabled : defaultEnabled);
      resolved.push({
        effective,
        bundled,
        overridden: useOverride,
        approved,
        effectiveEnabled,
      });
    }

    for (const local of st.localPlugins) {
      const id = local.manifest.id;
      if (bundledIds.has(id)) continue;
      const approved =
        local.officialTreeDigest !== undefined ||
        (yield* approvals.isLocalPluginApproved(id, local.permissionsFingerprint));
      const effectiveEnabled = approved && st.enabledByPlugin[id] === true;
      resolved.push({
        effective: local,
        overridden: false,
        approved,
        effectiveEnabled,
      });
    }

    return resolved as ReadonlyArray<ResolvedDynamicPlugin>;
  });

  const syncRuntimeEffects = Effect.fn("PluginControlPlane.syncRuntimeEffects")(function* (
    next: InternalRuntimeState,
  ) {
    const resolvedEnabled: Record<string, boolean> = {};
    for (const manifest of BUILTIN_PLUGIN_MANIFESTS) {
      const enabled = next.enabledByPlugin[manifest.id] ?? getDefaultPluginEnabled(manifest.id);
      resolvedEnabled[manifest.id] = enabled;
      yield* options.kernel.hooks.setPluginEnabled(manifest.id, enabled);
      options.kernel.mcpBridge.setPluginEnabled(manifest.id, enabled);
    }
    const dynamicPlugins = yield* resolveDynamicPlugins(next);
    for (const entry of dynamicPlugins) {
      const id = entry.effective.manifest.id;
      resolvedEnabled[id] = entry.effectiveEnabled;
      yield* options.kernel.hooks.setPluginEnabled(id, entry.effectiveEnabled);
      options.kernel.mcpBridge.setPluginEnabled(id, entry.effectiveEnabled);
    }
    const egressCfg =
      next.configByPlugin["builtin.egress-guard"] ??
      PluginKernel.getDefaultPluginConfig("builtin.egress-guard");
    const effectivePolicy = PluginKernel.buildEffectiveEgressPolicy(egressCfg);
    options.kernel.egress.updatePolicy(effectivePolicy);

    const botsCfg =
      next.configByPlugin["builtin.bots-core"] ??
      PluginKernel.getDefaultPluginConfig("builtin.bots-core");
    botsCore.syncConfig(botsCfg);
    const roots = new Map<string, string>();
    for (const item of dynamicPlugins) {
      const plugin = item.effective;
      if (
        plugin.manifest.id.startsWith("official.transport-") &&
        plugin.officialTreeDigest &&
        item.effectiveEnabled &&
        !next.degradedLocalPluginIds.has(plugin.manifest.id) &&
        isAuthenticInstallation(plugin.sourcePath, plugin.officialTreeDigest)
      ) {
        roots.set(plugin.manifest.id, plugin.sourcePath);
      }
    }
    const failures = yield* officialChannels.syncAll({
      roots,
      enabledByPlugin: resolvedEnabled,
      configByPlugin: next.configByPlugin,
      botsConfig: botsCfg,
    });
    for (const channel of PluginKernel.BOT_CHANNEL_PLUGIN_IDS) {
      resolvedEnabled[channel] = officialChannels.isActive(channel);
      yield* options.kernel.hooks.setPluginEnabled(channel, resolvedEnabled[channel]);
      options.kernel.mcpBridge.setPluginEnabled(channel, resolvedEnabled[channel]);
    }
    notifySyncListeners(syncListeners, resolvedEnabled);
    return failures;
  });

  const buildPluginEntries = Effect.fn("PluginControlPlane.buildPluginEntries")(function* (
    st: InternalRuntimeState,
    activeRev: number,
  ) {
    const list: Array<ControlPlanePluginEntry> = [];
    for (const manifest of BUILTIN_PLUGIN_MANIFESTS) {
      const transport = transportForChannel(manifest.id);
      const enabled = transport
        ? officialChannels.isActive(manifest.id)
        : (st.enabledByPlugin[manifest.id] ?? getDefaultPluginEnabled(manifest.id));
      list.push({
        id: manifest.id,
        ...(transport ? { transportPluginId: transport.plugin } : {}),
        name: manifest.name,
        version: manifest.version,
        revision: activeRev,
        execution: manifest.execution,
        trust: manifest.trust,
        status: enabled ? "active" : "disabled",
        enabled,
        config: st.configByPlugin[manifest.id] ?? PluginKernel.getDefaultPluginConfig(manifest.id),
        approved: true,
        ...(manifest.entryMode !== undefined ? { entryMode: manifest.entryMode } : {}),
        ...(manifest.runtimeKind !== undefined ? { runtimeKind: manifest.runtimeKind } : {}),
        ...(manifest.description !== undefined ? { description: manifest.description } : {}),
      });
    }
    const dynamicPlugins = yield* resolveDynamicPlugins(st);
    for (const item of dynamicPlugins) {
      const target = item.effective;
      const id = target.manifest.id;
      const isDegraded = st.degradedLocalPluginIds.has(id);
      list.push({
        id,
        name: target.manifest.name,
        version: target.manifest.version,
        revision: activeRev,
        execution: target.manifest.execution,
        trust: target.manifest.trust,
        status: isDegraded ? "degraded" : item.effectiveEnabled ? "active" : "disabled",
        enabled: item.effectiveEnabled,
        config: st.configByPlugin[id] ?? {},
        approved: item.approved,
        permissionsFingerprint: target.permissionsFingerprint,
        sourcePath: target.sourcePath,
        bundled: item.bundled !== undefined,
        overridden: item.overridden,
        ...(item.bundled ? { bundledVersion: item.bundled.manifest.version } : {}),
        ...(st.activeVersionByPlugin[id] ? { activeVersion: st.activeVersionByPlugin[id] } : {}),
        ...(st.previousVersionByPlugin[id]
          ? { previousVersion: st.previousVersionByPlugin[id] }
          : {}),
        ...(target.manifest.entryMode !== undefined
          ? { entryMode: target.manifest.entryMode }
          : {}),
        ...(target.manifest.runtimeKind !== undefined
          ? { runtimeKind: target.manifest.runtimeKind }
          : {}),
        ...(target.manifest.defaultEnabled !== undefined
          ? { defaultEnabled: target.manifest.defaultEnabled }
          : {}),
        ...(target.manifest.description !== undefined
          ? { description: target.manifest.description }
          : {}),
        diskSizeBytes: target.diskSizeBytes,
        restartRequired: st.restartRequiredPluginIds.has(id),
        ...(target.manifest.clientAssets ? { clientAssets: target.manifest.clientAssets } : {}),
      });
    }
    return list as ReadonlyArray<ControlPlanePluginEntry>;
  });

  const reloadUnlocked = Effect.fn("PluginControlPlane.reloadUnlocked")(function* (reason: string) {
    const nowMs = yield* Clock.currentTimeMillis;
    const prevRev = (yield* options.kernel.revisions.active()).rev;
    const prevState = yield* Ref.get(stateRef);
    const readRes = yield* configService.readSafe();

    let nextMtimeMs = prevState.mtimeMs;
    let nextEnabled = { ...prevState.enabledByPlugin };
    let nextConfigs = { ...prevState.configByPlugin };
    let nextActiveVersions = { ...prevState.activeVersionByPlugin };
    let nextPreviousVersions = { ...prevState.previousVersionByPlugin };
    let nextConfigDiag: ConfigDiagnostic | undefined = undefined;
    let configChanged = false;

    if (!readRes.ok) {
      nextConfigDiag = {
        filePath: readRes.filePath,
        message: readRes.message,
        observedAt: isoFromMs(nowMs),
      };
    } else {
      const candidateEnabled: Record<string, boolean> = {};
      const candidateConfigs: Record<string, Readonly<Record<string, unknown>>> = {};
      const candidateActiveVersions: Record<string, string> = {};
      const candidatePreviousVersions: Record<string, string> = {};
      for (const manifest of BUILTIN_PLUGIN_MANIFESTS) {
        candidateEnabled[manifest.id] = getDefaultPluginEnabled(manifest.id);
        candidateConfigs[manifest.id] = PluginKernel.getDefaultPluginConfig(manifest.id);
      }

      let validationError: { readonly pluginId: string; readonly message: string } | undefined;
      for (const [pluginId, rawEntry] of Object.entries(readRes.snapshot.document.plugins)) {
        if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
          validationError = {
            pluginId,
            message: `Plugin entry "${pluginId}" in plugins.yml must be an object.`,
          };
          break;
        }
        if (rawEntry.enabled !== undefined && typeof rawEntry.enabled !== "boolean") {
          validationError = {
            pluginId,
            message: `Plugin "${pluginId}" field "enabled" must be a boolean.`,
          };
          break;
        }
        if (rawEntry.enabled !== undefined) {
          candidateEnabled[pluginId] = rawEntry.enabled;
        }
        if (typeof rawEntry.activeVersion === "string" && rawEntry.activeVersion.length > 0) {
          candidateActiveVersions[pluginId] = rawEntry.activeVersion;
        }
        if (typeof rawEntry.previousVersion === "string" && rawEntry.previousVersion.length > 0) {
          candidatePreviousVersions[pluginId] = rawEntry.previousVersion;
        }
        const validated = PluginKernel.validatePluginConfig(pluginId, rawEntry.config);
        if (!validated.ok) {
          validationError = { pluginId, message: validated.message };
          break;
        }
        candidateConfigs[pluginId] = validated.config;
      }

      if (validationError) {
        // Preserve previous valid in-memory config snapshot on any validation failure.
        nextConfigDiag = {
          filePath: options.pluginConfigPath,
          pluginId: validationError.pluginId,
          message: validationError.message,
          observedAt: isoFromMs(nowMs),
        };
      } else {
        configChanged =
          readRes.snapshot.mtimeMs !== prevState.mtimeMs ||
          !isJsonEqual(candidateEnabled, prevState.enabledByPlugin) ||
          !isJsonEqual(candidateConfigs, prevState.configByPlugin) ||
          !isJsonEqual(candidateActiveVersions, prevState.activeVersionByPlugin);
        nextMtimeMs = readRes.snapshot.mtimeMs;
        nextEnabled = candidateEnabled;
        nextConfigs = candidateConfigs;
        nextActiveVersions = candidateActiveVersions;
        nextPreviousVersions = candidatePreviousVersions;
        nextConfigDiag = undefined;
      }
    }

    const bundledScan = scanPluginsDirectory(options.bundledPluginsDir, {
      layer: "bundled",
      catalogVerified: registry !== undefined,
      officialDigest: (id, version) => officialAsset(id, version)?.asset.treeSha256,
    });
    const userScan = scanPluginsDirectory(options.pluginsDir, {
      layer: "user",
      activeVersionsByPlugin: nextActiveVersions,
      officialDigest: (id, version) => officialAsset(id, version)?.asset.treeSha256,
    });
    const combinedScanErrors = [...bundledScan.errors, ...userScan.errors];

    const candidateState: InternalRuntimeState = {
      ...prevState,
      mtimeMs: nextMtimeMs,
      enabledByPlugin: nextEnabled,
      configByPlugin: nextConfigs,
      activeVersionByPlugin: nextActiveVersions,
      previousVersionByPlugin: nextPreviousVersions,
      bundledPlugins: bundledScan.discovered,
      localPlugins: userScan.discovered,
    };

    const dynamicPlugins = yield* resolveDynamicPlugins(candidateState);
    const degraded = new Set<string>();
    const nextRestartRequired = new Set<string>(prevState.restartRequiredPluginIds);
    const approvedEnabledSources: Array<PluginKernel.HotReloadPluginSource> = [];
    for (const item of dynamicPlugins) {
      if (item.effective.layer === "bundled" && !item.approved) {
        degraded.add(item.effective.manifest.id);
      }
      if (item.effectiveEnabled) {
        approvedEnabledSources.push({
          manifest: item.effective.manifest,
          entryPath: item.effective.entryPath,
          entryMode: item.effective.manifest.entryMode,
        });
      }
    }

    let reloadStatus: ControlPlaneReloadOutcome["status"] = "skipped-unchanged";
    let nextReloadDiag: PluginKernel.HotReloadErrorDiagnostic | undefined = combinedScanErrors[0];
    let nextHadLoadedDynamicPlugins = prevState.hadLoadedDynamicPlugins;

    if (approvedEnabledSources.length > 0 || prevState.hadLoadedDynamicPlugins) {
      const hr = yield* options.kernel.hotReload.reloadFromSources(approvedEnabledSources, {
        nowMs,
        extraManifests: BUILTIN_PLUGIN_MANIFESTS,
      });
      if (hr.status === "kept-previous-on-error") {
        reloadStatus = "kept-previous-on-error";
        nextReloadDiag = hr.error;
        degraded.add(hr.error.pluginId);
      } else if (hr.status === "reloaded") {
        reloadStatus = "reloaded";
        nextReloadDiag = combinedScanErrors[0];
        nextHadLoadedDynamicPlugins = approvedEnabledSources.length > 0;
        for (const restartId of hr.restartRequiredPlugins ?? []) {
          nextRestartRequired.add(restartId);
        }
      }
    } else if (combinedScanErrors.length > 0) {
      reloadStatus = "kept-previous-on-error";
    } else if (
      configChanged ||
      prevState.localPlugins.length !== userScan.discovered.length ||
      prevState.bundledPlugins.length !== bundledScan.discovered.length
    ) {
      reloadStatus = "reloaded";
    }

    if (nextConfigDiag !== undefined && reloadStatus !== "kept-previous-on-error") {
      reloadStatus = "kept-previous-on-error";
    }

    const xray = dynamicPlugins.find(
      (plugin) => plugin.effective.manifest.id === CONTEXT_XRAY_PLUGIN_ID,
    );
    const observerSource =
      xray?.effective.officialTreeDigest &&
      xray.effectiveEnabled &&
      !degraded.has(CONTEXT_XRAY_PLUGIN_ID) &&
      (nextEnabled["builtin.token-optimizer"] ?? getDefaultPluginEnabled("builtin.token-optimizer"))
        ? { root: xray.effective.sourcePath, digest: xray.effective.officialTreeDigest }
        : undefined;
    yield* tokenOptimizer.sync(observerSource, (yield* options.kernel.revisions.active()).rev).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          degraded.add(CONTEXT_XRAY_PLUGIN_ID);
          reloadStatus = "kept-previous-on-error";
          nextReloadDiag = {
            pluginId: CONTEXT_XRAY_PLUGIN_ID,
            tag: error._tag,
            file: observerSource?.root ?? "",
            line: 1,
            column: 1,
            message: error.message,
          };
        }),
      ),
    );
    const nextState: InternalRuntimeState = {
      ...candidateState,
      degradedLocalPluginIds: degraded,
      restartRequiredPluginIds: nextRestartRequired,
      hadLoadedDynamicPlugins: nextHadLoadedDynamicPlugins,
      lastConfigDiagnostic: nextConfigDiag,
      lastReloadDiagnostic: nextReloadDiag,
    };
    yield* Ref.set(stateRef, nextState);
    const failures = yield* syncRuntimeEffects(nextState);
    for (const failure of failures) degraded.add(failure.pluginId);
    const firstFailure = failures[0];
    if (firstFailure) {
      nextReloadDiag = {
        pluginId: firstFailure.pluginId,
        tag: "ChannelLoadError",
        file: "",
        line: 1,
        column: 1,
        message: firstFailure.message,
      };
      reloadStatus = "kept-previous-on-error";
    }
    if (firstFailure)
      yield* Ref.set(stateRef, { ...nextState, lastReloadDiagnostic: nextReloadDiag });

    const activeRev = (yield* options.kernel.revisions.active()).rev;
    const plugins = yield* buildPluginEntries(nextState, activeRev);

    if (configChanged || reloadStatus !== "skipped-unchanged" || nextConfigDiag !== undefined) {
      yield* approvals.recordAudit({
        event: "reload_from_disk",
        reason,
        status: reloadStatus,
        activeRevision: activeRev,
        ...(nextConfigDiag ? { configDiagnostic: nextConfigDiag.message } : {}),
        ...(nextReloadDiag ? { reloadDiagnostic: nextReloadDiag.message } : {}),
      });
      yield* emitControlEvent("state-updated", {
        reason,
        status: reloadStatus,
        activeRevision: activeRev,
      });
    }

    return {
      status: reloadStatus,
      previousRevision: prevRev,
      activeRevision: activeRev,
      mtimeMs: nextState.mtimeMs,
      plugins,
      ...(nextConfigDiag ? { configDiagnostic: nextConfigDiag } : {}),
      ...(nextReloadDiag ? { reloadDiagnostic: nextReloadDiag } : {}),
    } satisfies ControlPlaneReloadOutcome;
  });

  const findKnownPlugin = (
    st: InternalRuntimeState,
    pluginId: string,
  ):
    | { readonly kind: "builtin"; readonly manifest: CoBytePluginManifest }
    | {
        readonly kind: "bundled";
        readonly bundled: DiscoveredPlugin;
        readonly localOverride?: DiscoveredPlugin | undefined;
      }
    | { readonly kind: "local"; readonly local: DiscoveredPlugin }
    | undefined => {
    const builtin = BUILTIN_BY_ID.get(pluginId);
    if (builtin) return { kind: "builtin", manifest: builtin };
    const bundled = st.bundledPlugins.find((p) => p.manifest.id === pluginId);
    const local = st.localPlugins.find((p) => p.manifest.id === pluginId);
    if (bundled) return { kind: "bundled", bundled, localOverride: local };
    if (local) return { kind: "local", local };
    return undefined;
  };

  const applyPersistedMutationUnlocked = Effect.fn(
    "PluginControlPlane.applyPersistedMutationUnlocked",
  )(function* (args: {
    readonly pluginId: string;
    readonly expectedMtimeMs: number;
    readonly enabled?: boolean | undefined;
    readonly config?: Readonly<Record<string, unknown>> | undefined;
    readonly approvedLocalFingerprint?: string | undefined;
    readonly actorSummary: string;
  }) {
    const updatedSnap = yield* configService
      .updatePluginConfig({
        pluginId: args.pluginId,
        expectedMtimeMs: args.expectedMtimeMs,
        ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
        ...(args.config !== undefined ? { config: args.config } : {}),
      })
      .pipe(
        Effect.mapError((err) =>
          err._tag === "StaleConfigWriteError"
            ? new ControlPlaneError({
                code: "stale_config",
                pluginId: args.pluginId,
                message: `plugins.yml changed on disk (expected mtime ${err.expectedMtimeMs}, actual ${err.actualMtimeMs}). Re-read config and retry.`,
              })
            : new ControlPlaneError({
                code: "io_error",
                pluginId: args.pluginId,
                message: `Failed writing plugins.yml: ${String(err.cause)}`,
              }),
        ),
      );
    yield* Ref.set(lastWrittenMtimeRef, updatedSnap.mtimeMs);

    if (args.approvedLocalFingerprint) {
      yield* approvals.recordLocalPluginApproval({
        pluginId: args.pluginId,
        permissionsFingerprint: args.approvedLocalFingerprint,
        approvedBy: args.actorSummary,
      });
    }

    const outcome = yield* reloadUnlocked(`mutation:${args.pluginId}`);
    const entry = outcome.plugins.find((p) => p.id === args.pluginId);
    const fallbackEnabled = getDefaultPluginEnabled(args.pluginId);
    const effectiveEnabled = entry?.enabled ?? args.enabled ?? fallbackEnabled;
    yield* approvals.recordAudit({
      event: "config_applied",
      pluginId: args.pluginId,
      actor: args.actorSummary,
      enabled: effectiveEnabled,
      mtimeMs: updatedSnap.mtimeMs,
    });

    return {
      status: "applied",
      pluginId: args.pluginId,
      enabled: effectiveEnabled,
      pluginStatus: entry?.status ?? (effectiveEnabled ? "active" : "disabled"),
      config: entry?.config ?? args.config ?? {},
      activeRevision: outcome.activeRevision,
      mtimeMs: updatedSnap.mtimeMs,
    } satisfies Extract<ControlPlaneMutationOutcome, { readonly status: "applied" }>;
  });

  persistChannelPatchImpl = (input) =>
    opGate.withPermits(1)(
      Effect.gen(function* () {
        const attemptWrite = Effect.gen(function* () {
          const st = yield* Ref.get(stateRef);
          const prevConfig =
            st.configByPlugin[input.pluginId] ??
            PluginKernel.getDefaultPluginConfig(input.pluginId);
          const patch = input.computePatch(prevConfig);
          if (!patch) return;
          const validated = PluginKernel.validatePluginConfig(input.pluginId, patch, prevConfig);
          if (!validated.ok) {
            return yield* new BotChannelError({ message: validated.message });
          }
          yield* applyPersistedMutationUnlocked({
            pluginId: input.pluginId,
            expectedMtimeMs: st.mtimeMs,
            config: validated.config,
            actorSummary: input.actorSummary,
          });
        });

        return yield* attemptWrite.pipe(
          Effect.catchIf(
            (err): err is ControlPlaneError =>
              err._tag === "ControlPlaneError" && err.code === "stale_config",
            () => reloadUnlocked("channel-persist-retry").pipe(Effect.andThen(attemptWrite)),
          ),
          Effect.mapError((err) =>
            err._tag === "BotChannelError"
              ? err
              : new BotChannelError({
                  message:
                    err._tag === "ControlPlaneError"
                      ? err.message
                      : `Failed persisting channel configuration for "${input.pluginId}".`,
                }),
          ),
        );
      }),
    );

  const setPluginEnabled: PluginControlPlaneService["setPluginEnabled"] = (input) =>
    opGate.withPermits(1)(
      Effect.gen(function* () {
        // Refresh local plugin scan if pluginId not yet in memory.
        let st = yield* Ref.get(stateRef);
        let found = findKnownPlugin(st, input.pluginId);
        if (!found) {
          yield* reloadUnlocked("discover-before-toggle");
          st = yield* Ref.get(stateRef);
          found = findKnownPlugin(st, input.pluginId);
        }
        if (!found) {
          return yield* new ControlPlaneError({
            code: "plugin_not_found",
            pluginId: input.pluginId,
            message: `Unknown plugin "${input.pluginId}".`,
          });
        }

        const isFirewall = input.pluginId === "builtin.egress-guard";
        if (isFirewall && input.actor.kind === "mcp-non-main") {
          yield* approvals.recordAudit({
            event: "firewall_denied_non_main",
            pluginId: input.pluginId,
            operation: "setEnabled",
            enabled: input.enabled,
            actor: input.actor.actorId,
            reason: input.actor.reason,
          });
          return yield* new ControlPlaneError({
            code: "main_session_required",
            pluginId: input.pluginId,
            message: `Firewall policy for "builtin.egress-guard" can only be modified from a live local main CoByte session (${input.actor.reason}).`,
          });
        }

        const isBotChannel = PluginKernel.isBotChannelPluginId(input.pluginId);
        if (isBotChannel && input.actor.kind === "mcp-non-main") {
          yield* approvals.recordAudit({
            event: "channel_denied_non_main",
            pluginId: input.pluginId,
            operation: "setEnabled",
            enabled: input.enabled,
            actor: input.actor.actorId,
            reason: input.actor.reason,
          });
          return yield* new ControlPlaneError({
            code: "main_session_required",
            pluginId: input.pluginId,
            message: `Bot channel "${input.pluginId}" can only be toggled from a live local main CoByte session (${input.actor.reason}).`,
          });
        }

        const transport = transportForChannel(input.pluginId);
        if (transport && input.enabled && !(yield* resolveOfficialPluginRoot(transport.plugin))) {
          return yield* new ControlPlaneError({
            code: "plugin_disabled",
            pluginId: input.pluginId,
            message: "Install and enable " + transport.plugin + " before enabling this channel.",
          });
        }

        const expectedMtimeMs = input.expectedMtimeMs ?? st.mtimeMs;
        const prevEnabled =
          found.kind === "builtin"
            ? (st.enabledByPlugin[input.pluginId] ?? getDefaultPluginEnabled(input.pluginId))
            : found.kind === "bundled"
              ? (st.enabledByPlugin[input.pluginId] ??
                found.bundled.manifest.defaultEnabled !== false)
              : st.enabledByPlugin[input.pluginId] === true;

        // Determine if human approval is required for MCP callers.
        if (input.actor.kind !== "host-client") {
          const reasons: Array<string> = [];
          let approvalKind: "plugin-toggle" | "local-plugin-enable" = "plugin-toggle";
          let localFingerprint: string | undefined;

          if (isFirewall && !input.enabled) {
            reasons.push("disable-egress-guard");
          }
          if (input.pluginId === "builtin.bots-core" && !input.enabled) {
            reasons.push("disable-bots-core-soul-guard");
          }
          if (isBotChannel && input.enabled && !prevEnabled) {
            reasons.push(
              input.pluginId === "community.napcat-qq"
                ? "enable-napcat-qq-channel"
                : `enable-bot-channel:${input.pluginId}`,
            );
          }
          if (found.kind === "local" && input.enabled) {
            const fp = found.local.permissionsFingerprint;
            localFingerprint = fp;
            const alreadyApproved = yield* approvals.isLocalPluginApproved(input.pluginId, fp);
            if (!alreadyApproved) {
              const prevFp = yield* approvals.getApprovedFingerprint(input.pluginId);
              approvalKind = "local-plugin-enable";
              reasons.push(
                prevFp ? "local-plugin-permission-escalation" : "unapproved-local-plugin",
              );
            }
          }

          if (reasons.length > 0) {
            if (input.actor.kind !== "mcp-main-thread") {
              yield* approvals.recordAudit({
                event: "privileged_denied_non_main",
                pluginId: input.pluginId,
                operation: "setEnabled",
                reasons,
                actor: input.actor.actorId,
              });
              return yield* new ControlPlaneError({
                code: "main_session_required",
                pluginId: input.pluginId,
                message: `Privileged plugin action on "${input.pluginId}" requires a live local main CoByte session.`,
              });
            }
            yield* expireDueAndEmit();
            const req = yield* approvals
              .createApproval({
                kind: approvalKind,
                pluginId: input.pluginId,
                reasons,
                summary:
                  approvalKind === "local-plugin-enable"
                    ? `Enable local plugin ${input.pluginId} (${found.kind === "local" ? found.local.manifest.trust : "local-dev"})`
                    : `${input.enabled ? "Enable" : "Disable"} ${input.pluginId}`,
                diffPreview: {
                  before: { enabled: prevEnabled },
                  after: {
                    enabled: input.enabled,
                    ...(found.kind === "local"
                      ? { permissions: found.local.manifest.permissions }
                      : {}),
                  },
                },
                requestedBy: {
                  kind: "main-thread",
                  threadId: input.actor.threadId,
                  ...(input.actor.providerInstanceId !== undefined
                    ? { providerInstanceId: input.actor.providerInstanceId }
                    : {}),
                },
                expectedMtimeMs,
                mutation: {
                  kind: "set-enabled",
                  pluginId: input.pluginId,
                  enabled: input.enabled,
                  ...(localFingerprint !== undefined
                    ? { permissionsFingerprint: localFingerprint }
                    : {}),
                },
              })
              .pipe(
                Effect.mapError(
                  (err) =>
                    new ControlPlaneError({
                      code: "invalid_config",
                      pluginId: input.pluginId,
                      message: err.message,
                    }),
                ),
              );
            const pendingApprovals = yield* approvals.getPendingCount();
            yield* emitControlEvent("approval-created", {
              requestId: req.requestId,
              approvalKind: req.kind,
              pluginId: req.pluginId,
              summary: req.summary,
              reasons: req.reasons,
              expiresAt: req.expiresAt,
              pendingApprovals,
            });
            yield* scheduleApprovalExpiration(req);
            return {
              status: "approval_required",
              request: req,
            } satisfies ControlPlaneMutationOutcome;
          }
        }

        const approvedLocalFingerprint =
          input.actor.kind === "host-client" && input.enabled
            ? found.kind === "local"
              ? found.local.permissionsFingerprint
              : found.kind === "bundled" && found.localOverride
                ? found.localOverride.permissionsFingerprint
                : undefined
            : undefined;
        return yield* applyPersistedMutationUnlocked({
          pluginId: input.pluginId,
          expectedMtimeMs,
          enabled: input.enabled,
          approvedLocalFingerprint,
          actorSummary:
            input.actor.kind === "host-client"
              ? `host:${input.actor.actorId}`
              : input.actor.kind === "mcp-main-thread"
                ? `mcp-main:${input.actor.threadId}`
                : `mcp:${input.actor.actorId}`,
        });
      }),
    );

  const patchPluginConfig: PluginControlPlaneService["patchPluginConfig"] = (input) =>
    opGate.withPermits(1)(
      Effect.gen(function* () {
        let st = yield* Ref.get(stateRef);
        let found = findKnownPlugin(st, input.pluginId);
        if (!found) {
          yield* reloadUnlocked("discover-before-patch");
          st = yield* Ref.get(stateRef);
          found = findKnownPlugin(st, input.pluginId);
        }
        if (!found) {
          return yield* new ControlPlaneError({
            code: "plugin_not_found",
            pluginId: input.pluginId,
            message: `Unknown plugin "${input.pluginId}".`,
          });
        }

        const isFirewall = input.pluginId === "builtin.egress-guard";
        if (isFirewall && input.actor.kind === "mcp-non-main") {
          yield* approvals.recordAudit({
            event: "firewall_denied_non_main",
            pluginId: input.pluginId,
            operation: "patchConfig",
            actor: input.actor.actorId,
            reason: input.actor.reason,
          });
          return yield* new ControlPlaneError({
            code: "main_session_required",
            pluginId: input.pluginId,
            message: `Firewall rules for "builtin.egress-guard" can only be changed from a live local main CoByte session (${input.actor.reason}).`,
          });
        }

        if (
          PluginKernel.isBotChannelPluginId(input.pluginId) &&
          input.actor.kind === "mcp-non-main"
        ) {
          yield* approvals.recordAudit({
            event: "channel_denied_non_main",
            pluginId: input.pluginId,
            operation: "patchConfig",
            actor: input.actor.actorId,
            reason: input.actor.reason,
          });
          return yield* new ControlPlaneError({
            code: "main_session_required",
            pluginId: input.pluginId,
            message: `Bot channel "${input.pluginId}" configuration can only be changed from a live local main CoByte session (${input.actor.reason}).`,
          });
        }

        const prevConfig =
          st.configByPlugin[input.pluginId] ?? PluginKernel.getDefaultPluginConfig(input.pluginId);
        const validated = PluginKernel.validatePluginConfig(
          input.pluginId,
          input.patch,
          prevConfig,
        );
        if (!validated.ok) {
          return yield* new ControlPlaneError({
            code: "invalid_config",
            pluginId: input.pluginId,
            message: validated.message,
          });
        }

        const expectedMtimeMs = input.expectedMtimeMs ?? st.mtimeMs;
        const privilege = PluginKernel.assessConfigPatchPrivilege({
          pluginId: input.pluginId,
          prevConfig,
          nextConfig: validated.config,
          rawPatch: input.patch,
        });

        if (input.actor.kind !== "host-client" && privilege.requiresApproval) {
          if (input.actor.kind !== "mcp-main-thread") {
            yield* approvals.recordAudit({
              event: "privileged_denied_non_main",
              pluginId: input.pluginId,
              operation: "patchConfig",
              reasons: privilege.reasons,
              actor: input.actor.actorId,
            });
            return yield* new ControlPlaneError({
              code: "main_session_required",
              pluginId: input.pluginId,
              message: `Privileged config change for "${input.pluginId}" requires a live local main CoByte session.`,
            });
          }

          yield* expireDueAndEmit();
          const req = yield* approvals
            .createApproval({
              kind: "plugin-config-patch",
              pluginId: input.pluginId,
              reasons: privilege.reasons,
              summary: `Update privileged config for ${input.pluginId}: ${privilege.reasons.join(", ")}`,
              diffPreview: {
                before: prevConfig,
                after: validated.config,
              },
              requestedBy: {
                kind: "main-thread",
                threadId: input.actor.threadId,
                ...(input.actor.providerInstanceId !== undefined
                  ? { providerInstanceId: input.actor.providerInstanceId }
                  : {}),
              },
              expectedMtimeMs,
              mutation: {
                kind: "patch-config",
                pluginId: input.pluginId,
                nextConfig: validated.config,
              },
            })
            .pipe(
              Effect.mapError(
                (err) =>
                  new ControlPlaneError({
                    code: "invalid_config",
                    pluginId: input.pluginId,
                    message: err.message,
                  }),
              ),
            );
          const pendingApprovals = yield* approvals.getPendingCount();
          yield* emitControlEvent("approval-created", {
            requestId: req.requestId,
            approvalKind: req.kind,
            pluginId: req.pluginId,
            summary: req.summary,
            reasons: req.reasons,
            expiresAt: req.expiresAt,
            pendingApprovals,
          });
          yield* scheduleApprovalExpiration(req);
          return {
            status: "approval_required",
            request: req,
          } satisfies ControlPlaneMutationOutcome;
        }

        return yield* applyPersistedMutationUnlocked({
          pluginId: input.pluginId,
          expectedMtimeMs,
          config: validated.config,
          actorSummary:
            input.actor.kind === "host-client"
              ? `host:${input.actor.actorId}`
              : input.actor.kind === "mcp-main-thread"
                ? `mcp-main:${input.actor.threadId}`
                : `mcp:${input.actor.actorId}`,
        });
      }),
    );

  const resolveApproval: PluginControlPlaneService["resolveApproval"] = (input) =>
    approvalGate.withPermits(1)(
      Effect.gen(function* () {
        if (input.actor.kind !== "host-client") {
          return yield* new ControlPlaneError({
            code: "host_client_required",
            requestId: input.requestId,
            message:
              "Approval requests can only be approved or rejected by an authenticated human host client.",
          });
        }

        yield* expireDueAndEmit();
        const pending = yield* approvals.assertPendingForResolution(input.requestId).pipe(
          Effect.mapError(
            (err) =>
              new ControlPlaneError({
                code: err.code === "invalid_expected_mtime" ? "invalid_config" : err.code,
                requestId: err.requestId,
                message: err.message,
              }),
          ),
        );

        if (input.decision === "reject") {
          const rejected = yield* approvals
            .finalizeResolution({
              requestId: pending.requestId,
              decision: "rejected",
              resolvedBy: input.actor.actorId,
              note: input.note,
            })
            .pipe(
              Effect.mapError(
                (err) =>
                  new ControlPlaneError({
                    code: err.code === "invalid_expected_mtime" ? "invalid_config" : err.code,
                    requestId: err.requestId,
                    message: err.message,
                  }),
              ),
            );
          yield* cancelApprovalExpiration(rejected.requestId);
          const pendingApprovals = yield* approvals.getPendingCount();
          yield* emitControlEvent("approval-resolved", {
            requestId: rejected.requestId,
            decision: "rejected",
            pendingApprovals,
          });
          return { request: rejected } satisfies ControlPlaneApprovalResolution;
        }

        let applied:
          | Extract<ControlPlaneMutationOutcome, { readonly status: "applied" }>
          | undefined;
        let hostResult: unknown;

        if (pending.mutation.kind === "set-enabled") {
          const mutation = pending.mutation;
          applied = yield* opGate.withPermits(1)(
            applyPersistedMutationUnlocked({
              pluginId: mutation.pluginId,
              expectedMtimeMs: pending.expectedMtimeMs,
              enabled: mutation.enabled,
              approvedLocalFingerprint: mutation.permissionsFingerprint,
              actorSummary: `host-approved:${input.actor.actorId}`,
            }),
          );
        } else if (pending.mutation.kind === "patch-config") {
          const mutation = pending.mutation;
          applied = yield* opGate.withPermits(1)(
            applyPersistedMutationUnlocked({
              pluginId: mutation.pluginId,
              expectedMtimeMs: pending.expectedMtimeMs,
              config: mutation.nextConfig,
              actorSummary: `host-approved:${input.actor.actorId}`,
            }),
          );
        } else {
          const hostActorId = input.actor.actorId;
          const executor = hostMutationExecutor;
          if (!executor) {
            return yield* new ControlPlaneError({
              code: "service_unavailable",
              requestId: pending.requestId,
              message: `Host mutation executor is unavailable for approval "${pending.kind}".`,
            });
          }
          hostResult = yield* executor({
            request: pending,
            mutation: pending.mutation,
            actorId: hostActorId,
          }).pipe(
            Effect.tapError((err) =>
              approvals.recordAudit({
                event: "host_mutation_failed",
                requestId: pending.requestId,
                kind: pending.kind,
                pluginId: pending.pluginId,
                actorId: hostActorId,
                code: err.code,
                message: err.message,
              }),
            ),
          );
        }

        const approved = yield* approvals
          .finalizeResolution({
            requestId: pending.requestId,
            decision: "approved",
            resolvedBy: input.actor.actorId,
            note: input.note,
          })
          .pipe(
            Effect.mapError(
              (err) =>
                new ControlPlaneError({
                  code: err.code === "invalid_expected_mtime" ? "invalid_config" : err.code,
                  requestId: err.requestId,
                  message: err.message,
                }),
            ),
          );
        yield* cancelApprovalExpiration(approved.requestId);
        const pendingApprovals = yield* approvals.getPendingCount();
        yield* emitControlEvent("approval-resolved", {
          requestId: approved.requestId,
          decision: "approved",
          kind: approved.kind,
          pendingApprovals,
        });
        return {
          request: approved,
          ...(applied !== undefined ? { applied } : {}),
          ...(hostResult !== undefined ? { hostResult } : {}),
        } satisfies ControlPlaneApprovalResolution;
      }),
    );

  const reloadFromDisk: PluginControlPlaneService["reloadFromDisk"] = (opts) =>
    opGate.withPermits(1)(reloadUnlocked(opts?.reason ?? "manual-reload"));

  const getState: PluginControlPlaneService["getState"] = Effect.fn("PluginControlPlane.getState")(
    function* () {
      const [st, active, approvalList, platform, arch] = yield* Effect.all([
        Ref.get(stateRef),
        options.kernel.revisions.active(),
        exposedApprovals.listApprovals(),
        HostProcess.Platform,
        HostProcess.Architecture,
      ]);
      const plugins = yield* buildPluginEntries(st, active.rev);
      const restartRequiredPlugins = [...st.restartRequiredPluginIds].sort();
      return {
        pluginConfigPath: options.pluginConfigPath,
        pluginsDir: options.pluginsDir,
        ...(options.bundledPluginsDir ? { bundledPluginsDir: options.bundledPluginsDir } : {}),
        mtimeMs: st.mtimeMs,
        activeRevision: active.rev,
        plugins,
        egressPolicy: options.kernel.egress.getPolicy(),
        ...(st.lastConfigDiagnostic ? { lastConfigDiagnostic: st.lastConfigDiagnostic } : {}),
        ...(st.lastReloadDiagnostic ? { lastReloadDiagnostic: st.lastReloadDiagnostic } : {}),
        approvals: approvalList,
        ...(restartRequiredPlugins.length > 0 ? { restartRequiredPlugins } : {}),
        ...(st.pendingCleanupCount > 0 ? { pendingCleanupCount: st.pendingCleanupCount } : {}),
        hostPlatform: resolveHostPlatform(platform, arch) ?? "noarch",
      } satisfies ControlPlaneStateSnapshot;
    },
  );

  const listDescriptors: PluginControlPlaneService["listDescriptors"] = () =>
    getState().pipe(
      Effect.map((state) =>
        state.plugins.map((p): PluginRuntimeDescriptor => ({
          id: p.id,
          name: p.name,
          version: p.version,
          revision: p.revision,
          execution: p.execution,
          trust: p.trust,
          status: p.status,
          ...(p.bundled !== undefined ? { bundled: p.bundled } : {}),
          ...(p.overridden !== undefined ? { overridden: p.overridden } : {}),
          ...(p.entryMode !== undefined ? { entryMode: p.entryMode } : {}),
          ...(p.runtimeKind !== undefined ? { runtimeKind: p.runtimeKind } : {}),
          ...(p.restartRequired !== undefined ? { restartRequired: p.restartRequired } : {}),
        })),
      ),
    );

  const isPluginEnabled: PluginControlPlaneService["isPluginEnabled"] = (pluginId) =>
    Ref.get(stateRef).pipe(
      Effect.flatMap((st) => {
        if (transportForChannel(pluginId))
          return Effect.succeed(officialChannels.isActive(pluginId));
        if (BUILTIN_BY_ID.has(pluginId)) {
          return Effect.succeed(st.enabledByPlugin[pluginId] ?? getDefaultPluginEnabled(pluginId));
        }
        const bundled = st.bundledPlugins.find((p) => p.manifest.id === pluginId);
        if (bundled) {
          const explicit = st.enabledByPlugin[pluginId];
          return Effect.succeed(
            explicit !== undefined ? explicit : bundled.manifest.defaultEnabled !== false,
          );
        }
        const local = st.localPlugins.find((p) => p.manifest.id === pluginId);
        if (!local || st.degradedLocalPluginIds.has(pluginId)) return Effect.succeed(false);
        if (local.officialTreeDigest) return Effect.succeed(st.enabledByPlugin[pluginId] === true);
        return approvals
          .isLocalPluginApproved(pluginId, local.permissionsFingerprint)
          .pipe(Effect.map((approved) => approved && st.enabledByPlugin[pluginId] === true));
      }),
    );

  const revertBundledPlugin: PluginControlPlaneService["revertBundledPlugin"] = (input) =>
    opGate.withPermits(1)(
      Effect.gen(function* () {
        if (input.actor.kind !== "host-client") {
          return yield* new ControlPlaneError({
            code: "host_client_required",
            pluginId: input.pluginId,
            message: "Reverting a bundled plugin requires an authenticated local host UI client.",
          });
        }
        const st = yield* Ref.get(stateRef);
        const bundled = st.bundledPlugins.find((p) => p.manifest.id === input.pluginId);
        if (!bundled) {
          return yield* new ControlPlaneError({
            code: "plugin_not_found",
            pluginId: input.pluginId,
            message: `Plugin "${input.pluginId}" is not a bundled official plugin.`,
          });
        }

        const userOverride = st.localPlugins.find((p) => p.manifest.id === input.pluginId);
        const userContainerDir = NodePath.join(options.pluginsDir, input.pluginId);
        let pendingCleanup = false;
        if (userOverride) {
          const isVersionedDir =
            NodePath.resolve(userOverride.sourcePath) ===
            NodePath.resolve(userContainerDir, userOverride.manifest.version);
          if (isVersionedDir) {
            const removeResult = yield* PluginKernel.uninstallPluginVersion({
              pluginId: input.pluginId,
              version: userOverride.manifest.version,
              pluginsDir: options.pluginsDir,
              stateDir: options.stateDir,
              configService,
              expectedMtimeMs: st.mtimeMs,
              purgeData: false,
            }).pipe(
              Effect.mapError(
                (err) =>
                  new ControlPlaneError({
                    code: "action_failed",
                    pluginId: input.pluginId,
                    message: err.message,
                  }),
              ),
            );
            pendingCleanup = removeResult.pendingCleanup;
            tryRemoveEmptyDir(userContainerDir);
          } else if (NodeFS.existsSync(userContainerDir)) {
            yield* Effect.try({
              try: () => NodeFS.rmSync(userContainerDir, { recursive: true, force: true }),
              catch: (cause) =>
                new ControlPlaneError({
                  code: "io_error",
                  pluginId: input.pluginId,
                  message: `Failed removing user override directory: ${String(cause)}`,
                }),
            });
          }
          // Restore default enabled state for the bundled plugin after clearing user override.
          const afterUninstall = yield* configService.read();
          const restoredSnap = yield* configService
            .updatePluginConfig({
              pluginId: input.pluginId,
              expectedMtimeMs: afterUninstall.mtimeMs,
              enabled: bundled.manifest.defaultEnabled !== false,
              activeVersion: null,
              previousVersion: null,
            })
            .pipe(
              Effect.mapError(
                (err) =>
                  new ControlPlaneError({
                    code: "io_error",
                    pluginId: input.pluginId,
                    message: `Failed updating plugins.yml after bundled revert: ${String(err)}`,
                  }),
              ),
            );
          yield* Ref.set(lastWrittenMtimeRef, restoredSnap.mtimeMs);
        }

        if (pendingCleanup) {
          yield* Ref.update(stateRef, (cur) => ({
            ...cur,
            pendingCleanupCount: cur.pendingCleanupCount + 1,
            restartRequiredPluginIds: new Set([...cur.restartRequiredPluginIds, input.pluginId]),
          }));
        }

        const outcome = yield* reloadUnlocked(`revert-bundled:${input.pluginId}`);
        const postState = yield* Ref.get(stateRef);
        const restartRequired =
          pendingCleanup || postState.restartRequiredPluginIds.has(input.pluginId);
        yield* approvals.recordAudit({
          event: "bundled_plugin_reverted",
          pluginId: input.pluginId,
          revertedToVersion: bundled.manifest.version,
          actor: `host:${input.actor.actorId}`,
          restartRequired,
        });
        return {
          pluginId: input.pluginId,
          revertedToVersion: bundled.manifest.version,
          restartRequired,
          activeRevision: outcome.activeRevision,
        };
      }),
    );

  const uninstallPlugin: PluginControlPlaneService["uninstallPlugin"] = (input) =>
    opGate.withPermits(1)(
      Effect.gen(function* () {
        if (input.actor.kind !== "host-client") {
          return yield* new ControlPlaneError({
            code: "host_client_required",
            pluginId: input.pluginId,
            message: "Uninstalling a plugin requires an authenticated local host UI client.",
          });
        }
        const st = yield* Ref.get(stateRef);
        if (BUILTIN_BY_ID.has(input.pluginId)) {
          return yield* new ControlPlaneError({
            code: "action_failed",
            pluginId: input.pluginId,
            message: `Core builtin plugin "${input.pluginId}" cannot be uninstalled.`,
          });
        }
        const userPlugin = st.localPlugins.find((p) => p.manifest.id === input.pluginId);
        if (!userPlugin) {
          return yield* new ControlPlaneError({
            code: "plugin_not_found",
            pluginId: input.pluginId,
            message: `Installed plugin "${input.pluginId}" was not found in ${options.pluginsDir}.`,
          });
        }

        const userContainerDir = NodePath.join(options.pluginsDir, input.pluginId);
        const isVersionedDir =
          NodePath.resolve(userPlugin.sourcePath) ===
          NodePath.resolve(userContainerDir, userPlugin.manifest.version);
        const pluginDataDir = NodePath.join(options.stateDir, "plugin-data");

        let pendingCleanup = false;
        let deletedData = false;
        if (isVersionedDir) {
          const res = yield* PluginKernel.uninstallPluginVersion({
            pluginId: input.pluginId,
            version: userPlugin.manifest.version,
            pluginsDir: options.pluginsDir,
            stateDir: options.stateDir,
            configService,
            expectedMtimeMs: st.mtimeMs,
            purgeData: input.deleteData === true,
            pluginDataDir,
          }).pipe(
            Effect.mapError(
              (err) =>
                new ControlPlaneError({
                  code: "action_failed",
                  pluginId: input.pluginId,
                  message: err.message,
                }),
            ),
          );
          pendingCleanup = res.pendingCleanup;
          deletedData = res.purgedData;
          tryRemoveEmptyDir(userContainerDir);
        } else {
          yield* configService
            .updatePluginConfig({
              pluginId: input.pluginId,
              expectedMtimeMs: st.mtimeMs,
              enabled: false,
              activeVersion: null,
              previousVersion: null,
            })
            .pipe(
              Effect.mapError(
                (err) =>
                  new ControlPlaneError({
                    code: "io_error",
                    pluginId: input.pluginId,
                    message: `Failed updating plugins.yml during uninstall: ${String(err)}`,
                  }),
              ),
            );
          if (NodeFS.existsSync(userContainerDir)) {
            yield* Effect.try({
              try: () => NodeFS.rmSync(userContainerDir, { recursive: true, force: true }),
              catch: (cause) =>
                new ControlPlaneError({
                  code: "io_error",
                  pluginId: input.pluginId,
                  message: `Failed removing plugin directory: ${String(cause)}`,
                }),
            });
          }
        }

        const afterSnap = yield* configService.read();
        yield* Ref.set(lastWrittenMtimeRef, afterSnap.mtimeMs);
        if (pendingCleanup) {
          yield* Ref.update(stateRef, (cur) => ({
            ...cur,
            pendingCleanupCount: cur.pendingCleanupCount + 1,
            restartRequiredPluginIds: new Set([...cur.restartRequiredPluginIds, input.pluginId]),
          }));
        }

        const outcome = yield* reloadUnlocked(`uninstall:${input.pluginId}`);
        yield* approvals.recordAudit({
          event: "plugin_uninstalled",
          pluginId: input.pluginId,
          actor: `host:${input.actor.actorId}`,
          pendingCleanup,
          deletedData,
        });
        return {
          pluginId: input.pluginId,
          uninstalled: true,
          pendingCleanup,
          deletedData,
          activeRevision: outcome.activeRevision,
        };
      }),
    );

  const resolveOfficialPluginRoot: PluginControlPlaneService["resolveOfficialPluginRoot"] =
    Effect.fn("PluginControlPlane.resolveOfficialPluginRoot")(function* (id) {
      if (registry === undefined) {
        return undefined;
      }
      const st = yield* Ref.get(stateRef);
      if (st.degradedLocalPluginIds.has(id)) {
        return undefined;
      }
      const dynamicPlugins = yield* resolveDynamicPlugins(st);
      const resolved = dynamicPlugins.find((p) => p.effective.manifest.id === id);
      if (!resolved || !resolved.approved || !resolved.effectiveEnabled) {
        return undefined;
      }
      const digest =
        resolved.effective.officialTreeDigest ??
        officialAsset(id, resolved.effective.manifest.version)?.asset.treeSha256;
      return Boolean(digest && isAuthenticInstallation(resolved.effective.sourcePath, digest))
        ? resolved.effective.sourcePath
        : undefined;
    });

  const installCatalogPlugin: PluginControlPlaneService["installCatalogPlugin"] = (input) =>
    opGate.withPermits(1)(
      Effect.gen(function* () {
        const { pluginId, actor } = input;
        if (actor.kind !== "host-client")
          return yield* new ControlPlaneError({
            code: "host_client_required",
            pluginId,
            message: "Install plugins from the authenticated host UI.",
          });
        const selected = officialAsset(pluginId);
        if (
          !selected ||
          !isApiVersionCompatible(
            PluginKernel.DEFAULT_PLUGIN_API_VERSION,
            selected.entry.minApiVersion,
          )
        ) {
          return yield* new ControlPlaneError({
            code: "plugin_not_found",
            pluginId,
            message: "No verified compatible release is available for this plugin.",
          });
        }
        const { entry, asset } = selected;
        const config = yield* configService.read();
        const mirror = options.archiveMirrorDir;
        const bytes = mirror
          ? yield* Effect.try({
              try: () => {
                const file = NodePath.basename(new URL(asset.url).pathname);
                if (!/^[a-zA-Z0-9_.-]+\.tgz$/.test(file))
                  throw new Error("Invalid plugin archive name.");
                return NodeFS.readFileSync(NodePath.join(mirror, file));
              },
              catch: (cause) =>
                new ControlPlaneError({ code: "io_error", pluginId, message: String(cause) }),
            })
          : yield* PluginKernel.downloadVerifiedPluginTarball({
              pluginId,
              url: asset.url,
              expectedSha256: asset.sha256,
              egressGuard: options.kernel.egress,
            }).pipe(
              Effect.map((download) => download.bytes),
              Effect.mapError(
                (e) =>
                  new ControlPlaneError({ code: "action_failed", pluginId, message: e.message }),
              ),
            );
        yield* PluginKernel.installPluginFromTarball({
          pluginsDir: options.pluginsDir,
          configService,
          tarballBytes: bytes,
          expectedSha256: asset.sha256,
          expectedRegistryEntry: entry,
          expectedMtimeMs: config.mtimeMs,
        }).pipe(
          Effect.mapError(
            (e) => new ControlPlaneError({ code: "action_failed", pluginId, message: e.message }),
          ),
        );
        const outcome = yield* reloadUnlocked(`install:${pluginId}`);
        if (!(yield* resolveOfficialPluginRoot(pluginId))) {
          return yield* new ControlPlaneError({
            code: "action_failed",
            pluginId,
            message:
              outcome.reloadDiagnostic?.message ??
              "Installed plugin failed verification or activation.",
          });
        }
        yield* approvals.recordAudit({
          event: "catalog_plugin_installed",
          pluginId,
          version: entry.version,
          actor: actor.actorId,
        });
        return { pluginId, version: entry.version, activeRevision: outcome.activeRevision };
      }),
    );

  const getRegistryCatalog: PluginControlPlaneService["getRegistryCatalog"] = Effect.fn(
    "PluginControlPlane.getRegistryCatalog",
  )(function* () {
    const [platform, arch] = yield* Effect.all([HostProcess.Platform, HostProcess.Architecture]);
    const hostPlatform = resolveHostPlatform(platform, arch) ?? "noarch";
    const st = yield* Ref.get(stateRef);
    const dynamicPlugins = yield* resolveDynamicPlugins(st);
    const installedById = new Map<string, string>(
      dynamicPlugins.map((p) => [p.effective.manifest.id, p.effective.manifest.version]),
    );

    const rawCatalog = options.registryCatalogProvider
      ? yield* options.registryCatalogProvider()
      : {
          signatureVerified: registry !== undefined,
          keyId: registry?.keyId,
          generatedAt: registry?.generatedAt,
          entries: registry?.plugins ?? [],
        };

    const items: Array<ControlPlaneRegistryCatalogItem> = rawCatalog.entries.map((entry) => {
      const apiOk = isApiVersionCompatible(
        PluginKernel.DEFAULT_PLUGIN_API_VERSION,
        entry.minApiVersion,
      );
      const selectedAsset = selectRegistryAssetForPlatform(entry, hostPlatform);
      const compatible = apiOk && selectedAsset !== undefined;
      const incompatibleReason = !apiOk
        ? `Requires CoByte Plugin API >= ${entry.minApiVersion}`
        : selectedAsset === undefined
          ? `No asset available for ${hostPlatform}`
          : undefined;
      const installedVersion = installedById.get(entry.id);
      const installed = installedVersion !== undefined;
      const updateAvailable =
        installedVersion !== undefined && compareSemverDesc(entry.version, installedVersion) < 0;
      return {
        id: entry.id,
        name: entry.name,
        version: entry.version,
        minApiVersion: entry.minApiVersion,
        ...(entry.description ? { description: entry.description } : {}),
        ...(entry.runtimeKind ? { runtimeKind: entry.runtimeKind } : {}),
        ...(entry.trust ? { trust: entry.trust } : {}),
        ...(entry.defaultEnabled !== undefined ? { defaultEnabled: entry.defaultEnabled } : {}),
        signatureVerified: rawCatalog.signatureVerified,
        compatible,
        ...(incompatibleReason ? { incompatibleReason } : {}),
        platformLabel: selectedAsset?.platform ?? hostPlatform,
        ...(selectedAsset?.sizeBytes !== undefined
          ? { downloadSizeBytes: selectedAsset.sizeBytes }
          : {}),
        installed,
        ...(installedVersion ? { installedVersion } : {}),
        updateAvailable,
        ...(entry.permissions ? { permissions: entry.permissions } : {}),
      };
    });

    return {
      hostPlatform,
      signatureVerified: rawCatalog.signatureVerified,
      ...(rawCatalog.keyId ? { keyId: rawCatalog.keyId } : {}),
      ...(rawCatalog.generatedAt ? { generatedAt: rawCatalog.generatedAt } : {}),
      entries: items,
    } satisfies ControlPlaneRegistryCatalog;
  });

  const resolveClientAssetFile: PluginControlPlaneService["resolveClientAssetFile"] = Effect.fn(
    "PluginControlPlane.resolveClientAssetFile",
  )(function* (input) {
    if (
      input.relativeAssetPath.length === 0 ||
      input.relativeAssetPath.includes("\0") ||
      input.relativeAssetPath.includes("\\") ||
      input.relativeAssetPath.startsWith("/")
    ) {
      return { ok: false as const, status: 400 as const, message: "Invalid plugin asset path." };
    }
    const segments = input.relativeAssetPath.split("/");
    if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
      return {
        ok: false as const,
        status: 400 as const,
        message: "Path traversal segments are not allowed in plugin client asset paths.",
      };
    }

    const st = yield* Ref.get(stateRef);
    const dynamicPlugins = yield* resolveDynamicPlugins(st);
    const matched = dynamicPlugins.find((p) => p.effective.manifest.id === input.pluginId);
    if (!matched) {
      return { ok: false as const, status: 404 as const, message: "Plugin not found." };
    }
    if (matched.effective.manifest.version !== input.version) {
      return {
        ok: false as const,
        status: 404 as const,
        message: "Requested plugin version does not match active version.",
      };
    }
    if (matched.effective.layer === "bundled") {
      if (registry === undefined || matched.effective.officialTreeDigest === undefined) {
        return {
          ok: false as const,
          status: 403 as const,
          message: "Bundled plugin failed catalog signature or integrity verification.",
        };
      }
      if (
        !isAuthenticInstallation(matched.effective.sourcePath, matched.effective.officialTreeDigest)
      ) {
        return {
          ok: false as const,
          status: 409 as const,
          message: "Bundled plugin failed treeSha256 integrity verification.",
        };
      }
    }
    if (!matched.approved || !matched.effectiveEnabled) {
      return { ok: false as const, status: 403 as const, message: "Plugin is disabled." };
    }

    const assetRoot = NodePath.resolve(matched.effective.sourcePath, "client");
    const candidatePath = NodePath.resolve(assetRoot, ...segments);
    if (candidatePath !== assetRoot && !candidatePath.startsWith(`${assetRoot}${NodePath.sep}`)) {
      return {
        ok: false as const,
        status: 400 as const,
        message: "Resolved plugin asset escapes client directory.",
      };
    }
    if (!NodeFS.existsSync(candidatePath) || !NodeFS.statSync(candidatePath).isFile()) {
      return {
        ok: false as const,
        status: 404 as const,
        message: "Plugin client asset not found.",
      };
    }

    const declaredAsset = matched.effective.manifest.clientAssets?.find(
      (asset) =>
        asset.path === input.relativeAssetPath ||
        asset.path === `client/${input.relativeAssetPath}` ||
        asset.path === `./client/${input.relativeAssetPath}`,
    );

    return {
      ok: true as const,
      filePath: candidatePath,
      ...(declaredAsset?.sha256 ? { expectedSha256: declaredAsset.sha256 } : {}),
    };
  });

  const onPluginsSynced: PluginControlPlaneService["onPluginsSynced"] = (listener) => {
    syncListeners.add(listener);
    return () => {
      syncListeners.delete(listener);
    };
  };

  const listChannelCatalog = officialChannels.listChannelCatalog;

  const getPluginConfig: PluginControlPlaneService["getPluginConfig"] = (pluginId) =>
    Ref.get(stateRef).pipe(
      Effect.map(
        (st) => st.configByPlugin[pluginId] ?? PluginKernel.getDefaultPluginConfig(pluginId),
      ),
    );

  const setHostMutationExecutor: PluginControlPlaneService["setHostMutationExecutor"] = (
    executor,
  ) => {
    hostMutationExecutor = executor;
  };

  const createHostApproval: PluginControlPlaneService["createHostApproval"] = Effect.fn(
    "PluginControlPlane.createHostApproval",
  )(function* (input) {
    yield* expireDueAndEmit();
    const st = yield* Ref.get(stateRef);
    const req = yield* approvals
      .createApproval({
        kind: input.kind,
        pluginId: input.targetId,
        reasons: input.reasons,
        summary: input.summary,
        diffPreview: input.diffPreview,
        requestedBy: input.requestedBy,
        expectedMtimeMs: st.mtimeMs,
        mutation: input.mutation,
      })
      .pipe(Effect.orDie);
    const pendingApprovals = yield* approvals.getPendingCount();
    yield* emitControlEvent("approval-created", {
      requestId: req.requestId,
      approvalKind: req.kind,
      targetId: req.pluginId,
      pluginId: req.pluginId,
      summary: req.summary,
      reasons: req.reasons,
      expiresAt: req.expiresAt,
      pendingApprovals,
    });
    yield* scheduleApprovalExpiration(req);
    return req;
  });

  const emitUiCommand: PluginControlPlaneService["emitUiCommand"] = Effect.fn(
    "PluginControlPlane.emitUiCommand",
  )(function* (command) {
    const nowMs = yield* Clock.currentTimeMillis;
    const fullCommand: UiControlCommand = {
      ...command,
      commandId: NodeCrypto.randomUUID(),
      issuedAt: isoFromMs(nowMs),
    };
    yield* Ref.set(lastUiCommandRef, fullCommand);
    yield* approvals.recordAudit({
      event: "ui_command_emitted",
      commandId: fullCommand.commandId,
      action: fullCommand.action,
      actor: fullCommand.actor,
      ...(fullCommand.path !== undefined ? { path: fullCommand.path } : {}),
      ...(fullCommand.pluginId !== undefined ? { pluginId: fullCommand.pluginId } : {}),
    });
    yield* emitControlEvent("ui-command", { command: fullCommand });
    return fullCommand;
  });

  const emitClientSettingsUpdated: PluginControlPlaneService["emitClientSettingsUpdated"] = (
    input,
  ) =>
    emitControlEvent("client-settings-updated", {
      patch: input.patch,
      settings: input.settings,
    });

  const getLastUiCommand: PluginControlPlaneService["getLastUiCommand"] = () =>
    Ref.get(lastUiCommandRef);

  const subscribeEvents: PluginControlPlaneService["subscribeEvents"] = () =>
    Stream.fromPubSub(eventsPubSub);

  // Boot sequence: apply pending Windows EBUSY plugin cleanups safely before loading plugins.
  const initialConfigRead = yield* configService.readSafe();
  const activePluginPaths: Array<string> = [];
  if (initialConfigRead.ok) {
    for (const [pluginId, entry] of Object.entries(initialConfigRead.snapshot.document.plugins)) {
      if (entry.activeVersion) {
        activePluginPaths.push(NodePath.join(options.pluginsDir, pluginId, entry.activeVersion));
      }
    }
  }
  const startupCleanup = PluginKernel.applyPendingPluginCleanups({
    stateDir: options.stateDir,
    pluginsDir: options.pluginsDir,
    activePluginPaths: new Set(activePluginPaths),
  });
  if (startupCleanup.remaining.length > 0) {
    yield* Ref.update(stateRef, (cur) => ({
      ...cur,
      pendingCleanupCount: startupCleanup.remaining.length,
    }));
  }

  // Register builtins, load initial plugins.yml, bundled official plugins & user pluginsDir.
  yield* registerBuiltinsOnce;
  yield* reloadFromDisk({ reason: "boot" });
  yield* expireDueAndEmit();

  // Optional live fs.watch with 150ms debounce and self-write bounce suppression.
  if (options.watchFiles !== false) {
    const watchTrigger = yield* Queue.sliding<string>(8);
    const configDir = NodePath.dirname(options.pluginConfigPath);
    const configFileName = NodePath.basename(options.pluginConfigPath);
    NodeFS.mkdirSync(configDir, { recursive: true });
    NodeFS.mkdirSync(options.pluginsDir, { recursive: true });

    const attachWatcher = (
      targetDir: string,
      recursive: boolean,
      onFilename: (filename: string | null) => void,
    ) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          try {
            return NodeFS.watch(targetDir, { recursive }, (_eventType, filename) => {
              onFilename(typeof filename === "string" ? filename : null);
            });
          } catch {
            return undefined;
          }
        }),
        (watcher) =>
          Effect.sync(() => {
            try {
              watcher?.close();
            } catch {
              // Best-effort watcher teardown.
            }
          }),
      );

    yield* attachWatcher(configDir, false, (filename) => {
      if (!filename || filename === configFileName) {
        Queue.offerUnsafe(watchTrigger, "fs-config");
      }
    });
    yield* attachWatcher(options.pluginsDir, true, () => {
      Queue.offerUnsafe(watchTrigger, "fs-plugins");
    });

    yield* Stream.fromQueue(watchTrigger).pipe(
      Stream.debounce(Duration.millis(150)),
      Stream.runForEach((reason) =>
        Effect.gen(function* () {
          if (reason === "fs-config" && NodeFS.existsSync(options.pluginConfigPath)) {
            const diskMtime = Math.trunc(NodeFS.statSync(options.pluginConfigPath).mtimeMs);
            const lastWritten = yield* Ref.get(lastWrittenMtimeRef);
            if (lastWritten !== undefined && diskMtime === lastWritten) {
              return;
            }
          }
          yield* reloadFromDisk({ reason });
        }).pipe(Effect.ignoreCause({ log: true })),
      ),
      Effect.forkScoped,
    );
  }

  return {
    kernel: options.kernel,
    approvals: exposedApprovals,
    tokenOptimizer,
    botsCore,
    napcat,
    officialChannels,
    stateDir: options.stateDir,
    pluginConfigPath: options.pluginConfigPath,
    pluginsDir: options.pluginsDir,
    ...(options.bundledPluginsDir ? { bundledPluginsDir: options.bundledPluginsDir } : {}),
    setThreadBridge: (bridge) => {
      currentThreadBridge = bridge;
      napcat.setThreadBridge(bridge);
    },
    listChannelCatalog,
    getState,
    listDescriptors,
    isPluginEnabled,
    getPluginConfig,
    setPluginEnabled,
    patchPluginConfig,
    revertBundledPlugin,
    uninstallPlugin,
    installCatalogPlugin,
    resolveOfficialPluginRoot,
    getRegistryCatalog,
    resolveClientAssetFile,
    onPluginsSynced,
    setHostMutationExecutor,
    createHostApproval,
    emitUiCommand,
    emitClientSettingsUpdated,
    getLastUiCommand,
    resolveApproval,
    reloadFromDisk,
    subscribeEvents,
  } satisfies PluginControlPlaneService;
});

export const layer = Layer.effect(
  PluginControlPlane,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const kernel = yield* PluginKernel.PluginKernel;
    const maybeSecretStore = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
    const maybeProjectStore = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
    const getWorkspaceRoots: () => Effect.Effect<ReadonlyArray<string>> = () =>
      Option.match(maybeProjectStore, {
        onNone: () => Effect.succeed([]),
        onSome: (projectStore) =>
          projectStore.listShells().pipe(
            Effect.map((projects) => {
              const roots = new Set<string>();
              for (const project of projects) {
                if (project.workspaceRoot.trim().length > 0) {
                  roots.add(project.workspaceRoot);
                }
                for (const folder of project.trackedFolders ?? []) {
                  if (folder.path.trim().length > 0) {
                    roots.add(folder.path);
                  }
                }
              }
              return [...roots];
            }),
            Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
          ),
      });
    return yield* makePluginControlPlane({
      kernel,
      stateDir: config.stateDir,
      logsDir: config.logsDir,
      pluginConfigPath: config.pluginConfigPath,
      pluginsDir: config.pluginsDir,
      bundledPluginsDir: resolveDefaultBundledPluginsDir(),
      registryDir: Option.getOrUndefined(
        yield* Config.String("COBYTE_PLUGIN_REGISTRY_DIR").pipe(Config.option),
      ),
      archiveMirrorDir: Option.getOrUndefined(
        yield* Config.String("COBYTE_PLUGIN_ARCHIVE_MIRROR").pipe(Config.option),
      ),
      secretStore: Option.getOrUndefined(maybeSecretStore),
      getWorkspaceRoots,
      watchFiles: true,
    });
  }),
);
