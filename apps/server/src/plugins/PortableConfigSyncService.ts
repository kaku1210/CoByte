// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalDateInEffect:off globalJsonInEffect:off -- Portable config sync manages a local Git repository and sanitized config snapshots under ~/.cobyte.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  ServerSettings as ServerSettingsContract,
  ServerSettingsPatch,
  ServerUpsertKeybindingInput,
  type ServerSettings,
} from "@cobyte/contracts";
import * as PluginKernel from "@cobyte/plugin-kernel";
import {
  PORTABLE_CONFIG_BUNDLE_FORMAT,
  PORTABLE_CONFIG_SYNC_SCHEMA_VERSION,
  buildSuggestedProviderMappings,
  extractPortableClientSettings,
  extractPortablePluginsSnapshot,
  extractPortableSettingsSnapshot,
  materializeImportedSettings,
  mergePortablePluginConfig,
  parsePortableConfigBundle,
  sanitizePortableValue,
  type CreatedProviderStubSummary,
  type LocalProviderSummary,
  type MappedProviderSummary,
  type PortableConfigBundle,
  type PortablePluginsSnapshot,
  type PortableSettingsSnapshot,
  type PortableSyncManifest,
  type ProviderMappingDecision,
  type ProviderMappingSuggestion,
} from "@cobyte/shared/portableConfigSync";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as Keybindings from "../keybindings.ts";
import type * as ServerSettingsModule from "../serverSettings.ts";
import { ControlPlaneError, type PluginControlPlaneService } from "./PluginControlPlane.ts";

const CONFIG_SYNC_FILE_NAME = "config-sync.json";
const DEFAULT_SYNC_SUBDIR = "config-sync";
const DEFAULT_SYNC_BRANCH = "main";
const MANIFEST_FILE_NAME = "cobyte-sync-manifest.json";
const SETTINGS_FILE_NAME = "settings.portable.json";
const PLUGINS_FILE_NAME = "plugins.portable.json";
const KEYBINDINGS_FILE_NAME = "keybindings.json";
const THEMES_DIR_NAME = "themes";
const EGRESS_GUARD_PLUGIN_ID = "builtin.egress-guard";

const VALID_BRANCH_RE = /^[A-Za-z0-9._/-]{1,120}$/;
const VALID_THEME_FILE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}\.json$/;
const MAX_BUNDLE_JSON_BYTES = 10 * 1024 * 1024;

const SYNC_GITIGNORE = [
  "# CoByte Portable Config Sync: never commit runtime state, secrets, or machine credentials.",
  "*.secret*",
  "*.key",
  "*.pem",
  ".env",
  ".env.*",
  "statev2.sqlite*",
  "secrets/",
  "providerAuth/",
  "antigravitySessions/",
  "attachments/",
  "logs/",
  "",
].join("\n");

const encodeServerSettings = Schema.encodeSync(ServerSettingsContract);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const decodeUpsertKeybindingOption = Schema.decodeUnknownOption(ServerUpsertKeybindingInput);
const isControlPlaneError = Schema.is(ControlPlaneError);

export interface PortableConfigSyncConfig {
  readonly repoDir: string;
  readonly remoteUrl: string;
  readonly branch: string;
  readonly lastExportAt?: string | undefined;
  readonly lastImportAt?: string | undefined;
}

export interface PortableConfigSyncGitStatus {
  readonly repoExists: boolean;
  readonly isGitRepo: boolean;
  readonly currentBranch: string | null;
  readonly configuredRemoteUrl: string | null;
  readonly headCommitSha: string | null;
  readonly headCommitSubject: string | null;
  readonly headCommitDate: string | null;
  readonly hasUncommittedChanges: boolean;
}

export interface PortableConfigSyncStatus {
  readonly config: PortableConfigSyncConfig;
  readonly git: PortableConfigSyncGitStatus;
  readonly hasSnapshot: boolean;
  readonly snapshotManifest: PortableSyncManifest | null;
}

export interface PortableConfigExportPreview {
  readonly manifest: PortableSyncManifest;
  readonly files: ReadonlyArray<string>;
  readonly secretAuditPassed: boolean;
  readonly strippedFieldCount: number;
  readonly providers: PortableSettingsSnapshot["providers"];
}

export interface PortableConfigPushResult {
  readonly repoDir: string;
  readonly branch: string;
  readonly committed: boolean;
  readonly commitSha: string | null;
  readonly pushed: boolean;
  readonly remoteUrl: string | null;
  readonly manifest: PortableSyncManifest;
  readonly filesWritten: ReadonlyArray<string>;
}

export interface PortableConfigPullInspectResult {
  readonly repoDir: string;
  readonly branch: string;
  readonly pulledFromRemote: boolean;
  readonly manifest: PortableSyncManifest;
  readonly secretAuditPassed: boolean;
  readonly secretViolation?: string | undefined;
  readonly sourceProviders: PortableSettingsSnapshot["providers"];
  readonly localProviders: ReadonlyArray<LocalProviderSummary>;
  readonly suggestedMappings: ReadonlyArray<ProviderMappingSuggestion>;
  readonly sections: {
    readonly settings: boolean;
    readonly plugins: boolean;
    readonly keybindings: boolean;
    readonly themes: boolean;
  };
  readonly pluginsCount: number;
  readonly keybindingsCount: number;
  readonly themeFiles: ReadonlyArray<string>;
}

export interface PortableConfigBundleExportResult {
  readonly bundle: PortableConfigBundle;
  readonly suggestedFileName: string;
  readonly manifest: PortableSyncManifest;
  readonly secretAuditPassed: boolean;
  readonly strippedFieldCount: number;
}

export interface PortableConfigBundleInspectResult {
  readonly source: "file" | "inline";
  readonly filePath?: string | undefined;
  readonly manifest: PortableSyncManifest;
  readonly secretAuditPassed: boolean;
  readonly secretViolation?: string | undefined;
  readonly sourceProviders: PortableSettingsSnapshot["providers"];
  readonly localProviders: ReadonlyArray<LocalProviderSummary>;
  readonly suggestedMappings: ReadonlyArray<ProviderMappingSuggestion>;
  readonly sections: {
    readonly settings: boolean;
    readonly clientSettings: boolean;
    readonly plugins: boolean;
    readonly keybindings: boolean;
    readonly themes: boolean;
  };
  readonly clientSettingsKeyCount: number;
  readonly pluginsCount: number;
  readonly keybindingsCount: number;
  readonly themeFiles: ReadonlyArray<string>;
}

export interface PortableConfigApplyImportResult {
  readonly source: "file" | "inline" | "git-repo";
  readonly appliedSections: ReadonlyArray<string>;
  readonly mappedProviders: ReadonlyArray<MappedProviderSummary>;
  readonly createdStubs: ReadonlyArray<CreatedProviderStubSummary>;
  readonly skippedProviders: ReadonlyArray<string>;
  readonly pluginsUpdated: ReadonlyArray<string>;
  readonly pluginsSkipped: ReadonlyArray<string>;
  readonly keybindingsApplied: number;
  readonly themesImported: ReadonlyArray<string>;
  readonly clientSettingsPatch?: Readonly<Record<string, unknown>> | undefined;
  readonly warnings: ReadonlyArray<string>;
  readonly importedAt: string;
}

export interface PortableConfigSyncDependencies {
  readonly stateDir: string;
  readonly controlPlane: PluginControlPlaneService;
  readonly serverSettings?: ServerSettingsModule.ServerSettingsService["Service"] | undefined;
  readonly keybindings?: Keybindings.Keybindings["Service"] | undefined;
}

function defaultRepoDir(stateDir: string): string {
  return NodePath.join(stateDir, DEFAULT_SYNC_SUBDIR);
}

function syncConfigPath(stateDir: string): string {
  return NodePath.join(stateDir, CONFIG_SYNC_FILE_NAME);
}

function validateBranchName(branch: string): string {
  const trimmed = branch.trim();
  if (
    trimmed.length === 0 ||
    trimmed.startsWith("-") ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.includes("..") ||
    !VALID_BRANCH_RE.test(trimmed)
  ) {
    throw new ControlPlaneError({
      code: "invalid_config",
      message: `Invalid Git branch name "${branch}".`,
    });
  }
  return trimmed;
}

function validateRemoteUrl(remoteUrl: string): string {
  const trimmed = remoteUrl.trim();
  if (trimmed.length === 0) return "";
  if (trimmed.startsWith("-") || /[\r\n\0]/.test(trimmed)) {
    throw new ControlPlaneError({
      code: "invalid_config",
      message: "Git remote URL cannot start with '-' or contain control characters.",
    });
  }
  // Reject URLs embedding credentials in userinfo (e.g. https://token@host/...).
  if (/^https?:\/\/[^/\s@]+@/.test(trimmed)) {
    throw new ControlPlaneError({
      code: "invalid_config",
      message:
        "Git remote URL must not embed plaintext credentials or tokens. Use SSH keys or Git credential helpers instead.",
    });
  }
  return trimmed;
}

function validateRepoDir(repoDir: string, fallback: string): string {
  const trimmed = repoDir.trim();
  if (trimmed.length === 0) return fallback;
  if (trimmed.startsWith("-") || /[\r\n\0]/.test(trimmed)) {
    throw new ControlPlaneError({
      code: "invalid_config",
      message: "Sync repository path cannot start with '-' or contain control characters.",
    });
  }
  return NodePath.resolve(trimmed);
}

function readSyncConfig(stateDir: string): PortableConfigSyncConfig {
  const fallback: PortableConfigSyncConfig = {
    repoDir: defaultRepoDir(stateDir),
    remoteUrl: "",
    branch: DEFAULT_SYNC_BRANCH,
  };
  const filePath = syncConfigPath(stateDir);
  if (!NodeFS.existsSync(filePath)) return fallback;
  try {
    const raw = JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as Partial<
      Record<keyof PortableConfigSyncConfig, unknown>
    >;
    return {
      repoDir:
        typeof raw.repoDir === "string" && raw.repoDir.trim().length > 0
          ? NodePath.resolve(raw.repoDir.trim())
          : fallback.repoDir,
      remoteUrl: typeof raw.remoteUrl === "string" ? raw.remoteUrl.trim() : "",
      branch:
        typeof raw.branch === "string" && raw.branch.trim().length > 0
          ? raw.branch.trim()
          : DEFAULT_SYNC_BRANCH,
      ...(typeof raw.lastExportAt === "string" ? { lastExportAt: raw.lastExportAt } : {}),
      ...(typeof raw.lastImportAt === "string" ? { lastImportAt: raw.lastImportAt } : {}),
    };
  } catch {
    return fallback;
  }
}

function writeSyncConfig(stateDir: string, config: PortableConfigSyncConfig): void {
  NodeFS.mkdirSync(stateDir, { recursive: true });
  const target = syncConfigPath(stateDir);
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  NodeFS.writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  NodeFS.renameSync(tmp, target);
}

function runGit(
  cwd: string,
  args: ReadonlyArray<string>,
  options?: { readonly allowFailure?: boolean },
): { readonly ok: boolean; readonly stdout: string; readonly stderr: string } {
  try {
    const stdout = NodeChildProcess.execFileSync("git", [...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
      },
    });
    return { ok: true, stdout: stdout.trim(), stderr: "" };
  } catch (err) {
    const e = err as {
      readonly stdout?: string | Buffer;
      readonly stderr?: string | Buffer;
      readonly message?: string;
    };
    const stdout = typeof e.stdout === "string" ? e.stdout.trim() : String(e.stdout ?? "").trim();
    const stderr =
      typeof e.stderr === "string"
        ? e.stderr.trim()
        : String(e.stderr ?? e.message ?? "git failed").trim();
    if (options?.allowFailure) {
      return { ok: false, stdout, stderr };
    }
    throw new ControlPlaneError({
      code: "action_failed",
      message: `Git command failed (git ${args[0] ?? ""}): ${stderr || stdout || "unknown error"}`,
    });
  }
}

function inspectGitRepo(repoDir: string): PortableConfigSyncGitStatus {
  const repoExists = NodeFS.existsSync(repoDir);
  if (!repoExists || !NodeFS.existsSync(NodePath.join(repoDir, ".git"))) {
    return {
      repoExists,
      isGitRepo: false,
      currentBranch: null,
      configuredRemoteUrl: null,
      headCommitSha: null,
      headCommitSubject: null,
      headCommitDate: null,
      hasUncommittedChanges: false,
    };
  }
  const branchRes = runGit(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"], { allowFailure: true });
  const remoteRes = runGit(repoDir, ["remote", "get-url", "origin"], { allowFailure: true });
  const headRes = runGit(repoDir, ["log", "-1", "--format=%H%x1f%s%x1f%cI"], {
    allowFailure: true,
  });
  const statusRes = runGit(repoDir, ["status", "--porcelain"], { allowFailure: true });

  let headCommitSha: string | null = null;
  let headCommitSubject: string | null = null;
  let headCommitDate: string | null = null;
  if (headRes.ok && headRes.stdout.length > 0) {
    const [sha, subject, date] = headRes.stdout.split("\x1f");
    headCommitSha = sha || null;
    headCommitSubject = subject || null;
    headCommitDate = date || null;
  }

  return {
    repoExists: true,
    isGitRepo: true,
    currentBranch: branchRes.ok && branchRes.stdout ? branchRes.stdout : null,
    configuredRemoteUrl: remoteRes.ok && remoteRes.stdout ? remoteRes.stdout : null,
    headCommitSha,
    headCommitSubject,
    headCommitDate,
    hasUncommittedChanges: statusRes.ok && statusRes.stdout.length > 0,
  };
}

function readLocalKeybindingRules(stateDir: string): {
  readonly rules: ReadonlyArray<Record<string, unknown>>;
  readonly strippedCount: number;
} {
  const filePath = NodePath.join(stateDir, KEYBINDINGS_FILE_NAME);
  if (!NodeFS.existsSync(filePath)) return { rules: [], strippedCount: 0 };
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return { rules: [], strippedCount: 0 };
    const sanitized = sanitizePortableValue(parsed);
    const rules = Array.isArray(sanitized.value)
      ? (sanitized.value.filter(
          (entry) => entry !== null && typeof entry === "object" && !Array.isArray(entry),
        ) as ReadonlyArray<Record<string, unknown>>)
      : [];
    return { rules, strippedCount: sanitized.strippedCount };
  } catch {
    return { rules: [], strippedCount: 0 };
  }
}

function readLocalThemes(stateDir: string): {
  readonly themes: ReadonlyArray<{
    readonly fileName: string;
    readonly content: Readonly<Record<string, unknown>>;
  }>;
  readonly strippedCount: number;
} {
  const themesDir = NodePath.join(stateDir, THEMES_DIR_NAME);
  if (!NodeFS.existsSync(themesDir)) return { themes: [], strippedCount: 0 };
  let strippedCount = 0;
  const themes: Array<{
    readonly fileName: string;
    readonly content: Readonly<Record<string, unknown>>;
  }> = [];
  for (const entry of NodeFS.readdirSync(themesDir, { withFileTypes: true })) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    if (!VALID_THEME_FILE_RE.test(entry.name)) continue;
    try {
      const parsed = JSON.parse(
        NodeFS.readFileSync(NodePath.join(themesDir, entry.name), "utf8"),
      ) as unknown;
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const sanitized = sanitizePortableValue(parsed);
      strippedCount += sanitized.strippedCount;
      if (
        sanitized.value !== null &&
        typeof sanitized.value === "object" &&
        !Array.isArray(sanitized.value)
      ) {
        themes.push({
          fileName: entry.name,
          content: sanitized.value as Readonly<Record<string, unknown>>,
        });
      }
    } catch {
      // Skip malformed theme JSON files on export.
    }
  }
  themes.sort((a, b) => a.fileName.localeCompare(b.fileName));
  return { themes, strippedCount };
}

function auditBundleZeroSecrets(input: {
  readonly settingsSnapshot: PortableSettingsSnapshot | null;
  readonly clientSettings?: Readonly<Record<string, unknown>> | null | undefined;
  readonly pluginsSnapshot: PortablePluginsSnapshot | null;
  readonly keybindings: ReadonlyArray<unknown>;
  readonly themes: ReadonlyArray<{ readonly fileName: string; readonly content: unknown }>;
}): string | undefined {
  if (input.settingsSnapshot) {
    const hit = PluginKernel.findPlaintextSecretViolation(input.settingsSnapshot, "settings");
    if (hit) return hit;
  }
  if (input.clientSettings) {
    const hit = PluginKernel.findPlaintextSecretViolation(input.clientSettings, "clientSettings");
    if (hit) return hit;
  }
  if (input.pluginsSnapshot) {
    const hit = PluginKernel.findPlaintextSecretViolation(input.pluginsSnapshot, "plugins");
    if (hit) return hit;
  }
  const kbHit = PluginKernel.findPlaintextSecretViolation(input.keybindings, "keybindings");
  if (kbHit) return kbHit;
  for (const theme of input.themes) {
    const hit = PluginKernel.findPlaintextSecretViolation(
      theme.content,
      `themes.${theme.fileName}`,
    );
    if (hit) return hit;
  }
  return undefined;
}

function sanitizeFileSlug(value: string): string {
  const cleaned = value
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 48) : "cobyte-host";
}

function readSingleFileBundleInput(input: {
  readonly bundle?: unknown;
  readonly bundleJson?: string | undefined;
  readonly filePath?: string | undefined;
}): {
  readonly bundle: PortableConfigBundle;
  readonly source: "file" | "inline";
  readonly filePath?: string | undefined;
} | null {
  if (typeof input.filePath === "string" && input.filePath.trim().length > 0) {
    const trimmed = input.filePath.trim();
    if (/[\r\n\0]/.test(trimmed)) {
      throw new ControlPlaneError({
        code: "invalid_config",
        message: "Config bundle filePath cannot contain control characters.",
      });
    }
    const resolvedPath = NodePath.resolve(trimmed);
    if (!resolvedPath.toLowerCase().endsWith(".json")) {
      throw new ControlPlaneError({
        code: "invalid_config",
        message: "Portable config bundle filePath must point to a .json file.",
      });
    }
    if (!NodeFS.existsSync(resolvedPath)) {
      throw new ControlPlaneError({
        code: "invalid_config",
        message: `Portable config bundle file not found: "${resolvedPath}".`,
      });
    }
    const stat = NodeFS.lstatSync(resolvedPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new ControlPlaneError({
        code: "invalid_config",
        message: `Portable config bundle path must be a regular file: "${resolvedPath}".`,
      });
    }
    if (stat.size > MAX_BUNDLE_JSON_BYTES) {
      throw new ControlPlaneError({
        code: "invalid_config",
        message: `Portable config bundle exceeds the ${Math.floor(MAX_BUNDLE_JSON_BYTES / (1024 * 1024))} MiB size limit.`,
      });
    }
    const rawText = NodeFS.readFileSync(resolvedPath, "utf8");
    const bundle = parsePortableConfigBundle(rawText);
    return { bundle, source: "file", filePath: resolvedPath };
  }

  if (typeof input.bundleJson === "string" && input.bundleJson.trim().length > 0) {
    if (Buffer.byteLength(input.bundleJson, "utf8") > MAX_BUNDLE_JSON_BYTES) {
      throw new ControlPlaneError({
        code: "invalid_config",
        message: `Portable config bundle JSON exceeds the ${Math.floor(MAX_BUNDLE_JSON_BYTES / (1024 * 1024))} MiB size limit.`,
      });
    }
    return { bundle: parsePortableConfigBundle(input.bundleJson), source: "inline" };
  }

  if (input.bundle !== undefined && input.bundle !== null) {
    return { bundle: parsePortableConfigBundle(input.bundle), source: "inline" };
  }

  return null;
}

function buildLocalProviderSummaries(
  settings: ServerSettings | undefined,
): ReadonlyArray<LocalProviderSummary> {
  if (!settings) return [];
  return Object.entries(settings.providerInstances)
    .map(([instanceId, config]) => ({
      instanceId,
      driver: String(config.driver),
      ...(config.displayName !== undefined ? { displayName: config.displayName } : {}),
      enabled: config.enabled !== false,
    }))
    .toSorted((a, b) => a.instanceId.localeCompare(b.instanceId));
}

function readSnapshotManifest(repoDir: string): PortableSyncManifest | null {
  const manifestPath = NodePath.join(repoDir, MANIFEST_FILE_NAME);
  if (!NodeFS.existsSync(manifestPath)) return null;
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8")) as PortableSyncManifest;
    if (parsed && typeof parsed === "object" && parsed.schemaVersion === 1) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export const getPortableConfigSyncStatus = Effect.fn("PortableConfigSyncService.getStatus")(
  function* (deps: PortableConfigSyncDependencies) {
    return yield* Effect.sync(() => {
      const config = readSyncConfig(deps.stateDir);
      const git = inspectGitRepo(config.repoDir);
      const snapshotManifest = readSnapshotManifest(config.repoDir);
      return {
        config,
        git,
        hasSnapshot: snapshotManifest !== null,
        snapshotManifest,
      } satisfies PortableConfigSyncStatus;
    });
  },
);

export const configurePortableConfigSync = Effect.fn("PortableConfigSyncService.configure")(
  function* (
    deps: PortableConfigSyncDependencies,
    input: {
      readonly repoDir?: string | undefined;
      readonly remoteUrl?: string | undefined;
      readonly branch?: string | undefined;
    },
  ) {
    return yield* Effect.try({
      try: () => {
        const current = readSyncConfig(deps.stateDir);
        const next: PortableConfigSyncConfig = {
          ...current,
          repoDir:
            input.repoDir !== undefined
              ? validateRepoDir(input.repoDir, defaultRepoDir(deps.stateDir))
              : current.repoDir,
          remoteUrl:
            input.remoteUrl !== undefined ? validateRemoteUrl(input.remoteUrl) : current.remoteUrl,
          branch: input.branch !== undefined ? validateBranchName(input.branch) : current.branch,
        };
        writeSyncConfig(deps.stateDir, next);
        return {
          config: next,
          git: inspectGitRepo(next.repoDir),
          hasSnapshot: readSnapshotManifest(next.repoDir) !== null,
          snapshotManifest: readSnapshotManifest(next.repoDir),
        } satisfies PortableConfigSyncStatus;
      },
      catch: (err) =>
        isControlPlaneError(err)
          ? err
          : new ControlPlaneError({
              code: "invalid_config",
              message: err instanceof Error ? err.message : String(err),
            }),
    });
  },
);

const buildExportBundle = Effect.fn("PortableConfigSyncService.buildExportBundle")(function* (
  deps: PortableConfigSyncDependencies,
) {
  const settings = deps.serverSettings
    ? yield* deps.serverSettings.getSettings.pipe(
        Effect.mapError(
          (err) =>
            new ControlPlaneError({
              code: "action_failed",
              message: `Failed reading ServerSettings for export: ${String(err)}`,
            }),
        ),
      )
    : undefined;
  const controlState = yield* deps.controlPlane.getState();

  const encodedSettings = settings
    ? (encodeServerSettings(settings) as unknown as Readonly<Record<string, unknown>>)
    : {};
  const settingsSnapshot = extractPortableSettingsSnapshot(encodedSettings);
  const pluginsSnapshot = extractPortablePluginsSnapshot(controlState.plugins);
  const { rules: keybindings, strippedCount: kbStripped } = readLocalKeybindingRules(deps.stateDir);
  const { themes, strippedCount: themeStripped } = readLocalThemes(deps.stateDir);

  const secretHit = auditBundleZeroSecrets({
    settingsSnapshot,
    pluginsSnapshot,
    keybindings,
    themes,
  });
  if (secretHit !== undefined) {
    return yield* new ControlPlaneError({
      code: "invalid_config",
      message: `Export aborted by zero-secret gate: ${secretHit}`,
    });
  }

  const totalStripped =
    settingsSnapshot.strippedFieldCount +
    pluginsSnapshot.strippedFieldCount +
    kbStripped +
    themeStripped;
  const templatesObj = (settingsSnapshot.portableSettings.coordinatorRoleTemplates ?? {}) as Record<
    string,
    unknown
  >;
  const profilesObj = (settingsSnapshot.portableSettings.coordinatorModelProfiles ?? {}) as Record<
    string,
    unknown
  >;

  const manifest: PortableSyncManifest = {
    schemaVersion: PORTABLE_CONFIG_SYNC_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    sourceHost: NodeOS.hostname() || "cobyte-host",
    sections: {
      settings: true,
      plugins: true,
      keybindings: keybindings.length > 0,
      themes: themes.length > 0,
    },
    summary: {
      providersCount: settingsSnapshot.providers.length,
      coordinatorTemplatesCount: Object.keys(templatesObj).length,
      coordinatorProfilesCount: Object.keys(profilesObj).length,
      pluginsCount: pluginsSnapshot.plugins.length,
      keybindingsCount: keybindings.length,
      themesCount: themes.length,
      strippedFieldCount: totalStripped,
    },
    secretAuditPassed: true,
  };

  const files = [
    ".gitignore",
    MANIFEST_FILE_NAME,
    SETTINGS_FILE_NAME,
    PLUGINS_FILE_NAME,
    KEYBINDINGS_FILE_NAME,
    ...themes.map((t) => `${THEMES_DIR_NAME}/${t.fileName}`),
  ];

  return {
    manifest,
    settingsSnapshot,
    pluginsSnapshot,
    keybindings,
    themes,
    files,
    strippedFieldCount: totalStripped,
  };
});

export const previewPortableConfigExport = Effect.fn("PortableConfigSyncService.previewExport")(
  function* (deps: PortableConfigSyncDependencies) {
    const bundle = yield* buildExportBundle(deps);
    return {
      manifest: bundle.manifest,
      files: bundle.files,
      secretAuditPassed: true,
      strippedFieldCount: bundle.strippedFieldCount,
      providers: bundle.settingsSnapshot.providers,
    } satisfies PortableConfigExportPreview;
  },
);

export const exportPortableConfigBundle = Effect.fn("PortableConfigSyncService.exportBundle")(
  function* (
    deps: PortableConfigSyncDependencies,
    input?: {
      readonly clientSettings?: Readonly<Record<string, unknown>> | undefined;
    },
  ) {
    const built = yield* buildExportBundle(deps);
    const extractedClient =
      input?.clientSettings !== undefined
        ? extractPortableClientSettings(input.clientSettings)
        : { clientSettings: {}, strippedCount: 0 };
    const clientSettingsObj =
      Object.keys(extractedClient.clientSettings).length > 0
        ? extractedClient.clientSettings
        : null;

    if (clientSettingsObj) {
      const clientSecretHit = auditBundleZeroSecrets({
        settingsSnapshot: null,
        clientSettings: clientSettingsObj,
        pluginsSnapshot: null,
        keybindings: [],
        themes: [],
      });
      if (clientSecretHit !== undefined) {
        return yield* new ControlPlaneError({
          code: "invalid_config",
          message: `Export aborted by zero-secret gate: ${clientSecretHit}`,
        });
      }
    }

    const totalStripped = built.strippedFieldCount + extractedClient.strippedCount;
    const clientSettingsCount = clientSettingsObj ? Object.keys(clientSettingsObj).length : 0;
    const manifest: PortableSyncManifest = {
      ...built.manifest,
      sections: {
        ...built.manifest.sections,
        clientSettings: clientSettingsCount > 0,
      },
      summary: {
        ...built.manifest.summary,
        clientSettingsCount,
        strippedFieldCount: totalStripped,
      },
    };

    const bundle: PortableConfigBundle = {
      format: PORTABLE_CONFIG_BUNDLE_FORMAT,
      schemaVersion: PORTABLE_CONFIG_SYNC_SCHEMA_VERSION,
      manifest,
      settings: built.settingsSnapshot,
      clientSettings: clientSettingsObj,
      plugins: built.pluginsSnapshot,
      keybindings: built.keybindings,
      themes: built.themes,
    };

    const dateStamp = manifest.exportedAt.slice(0, 10);
    const suggestedFileName = `cobyte-config-${sanitizeFileSlug(manifest.sourceHost)}-${dateStamp}.json`;

    return {
      bundle,
      suggestedFileName,
      manifest,
      secretAuditPassed: true,
      strippedFieldCount: totalStripped,
    } satisfies PortableConfigBundleExportResult;
  },
);

export const inspectPortableConfigBundle = Effect.fn("PortableConfigSyncService.inspectBundle")(
  function* (
    deps: PortableConfigSyncDependencies,
    input: {
      readonly bundle?: unknown;
      readonly bundleJson?: string | undefined;
      readonly filePath?: string | undefined;
    },
  ) {
    const loaded = yield* Effect.try({
      try: () => {
        const res = readSingleFileBundleInput(input);
        if (!res) {
          throw new ControlPlaneError({
            code: "invalid_config",
            message:
              'Provide "filePath", "bundleJson", or "bundle" to inspect a portable config JSON.',
          });
        }
        return res;
      },
      catch: (err) =>
        isControlPlaneError(err)
          ? err
          : new ControlPlaneError({
              code: "invalid_config",
              message: err instanceof Error ? err.message : String(err),
            }),
    });

    const parsed = loaded.bundle;
    const secretViolation = auditBundleZeroSecrets({
      settingsSnapshot: parsed.settings,
      clientSettings: parsed.clientSettings ?? null,
      pluginsSnapshot: parsed.plugins,
      keybindings: parsed.keybindings,
      themes: parsed.themes,
    });

    const currentSettings = deps.serverSettings
      ? yield* deps.serverSettings.getSettings.pipe(
          Effect.mapError(
            (err) =>
              new ControlPlaneError({
                code: "action_failed",
                message: `Failed reading local ServerSettings: ${String(err)}`,
              }),
          ),
        )
      : undefined;
    const localProviders = buildLocalProviderSummaries(currentSettings);
    const sourceProviders = parsed.settings?.providers ?? [];
    const suggestedMappings = buildSuggestedProviderMappings(sourceProviders, localProviders);
    const clientSettingsKeyCount =
      parsed.clientSettings !== null && parsed.clientSettings !== undefined
        ? Object.keys(parsed.clientSettings).length
        : 0;

    return {
      source: loaded.source,
      ...(loaded.filePath !== undefined ? { filePath: loaded.filePath } : {}),
      manifest: parsed.manifest,
      secretAuditPassed: secretViolation === undefined,
      ...(secretViolation !== undefined ? { secretViolation } : {}),
      sourceProviders,
      localProviders,
      suggestedMappings,
      sections: {
        settings: parsed.settings !== null,
        clientSettings: clientSettingsKeyCount > 0,
        plugins: parsed.plugins !== null,
        keybindings: parsed.keybindings.length > 0,
        themes: parsed.themes.length > 0,
      },
      clientSettingsKeyCount,
      pluginsCount: parsed.plugins?.plugins.length ?? 0,
      keybindingsCount: parsed.keybindings.length,
      themeFiles: parsed.themes.map((t) => t.fileName),
    } satisfies PortableConfigBundleInspectResult;
  },
);

function ensureGitRepoInitialized(repoDir: string, branch: string, remoteUrl: string): void {
  NodeFS.mkdirSync(repoDir, { recursive: true });
  if (!NodeFS.existsSync(NodePath.join(repoDir, ".git"))) {
    const initBranch = runGit(repoDir, ["init", "-b", branch], { allowFailure: true });
    if (!initBranch.ok) {
      runGit(repoDir, ["init"]);
      runGit(repoDir, ["checkout", "-B", branch], { allowFailure: true });
    }
  } else {
    // Keep or switch to target branch cleanly if commits already exist.
    const current = runGit(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"], { allowFailure: true });
    if (current.ok && current.stdout !== branch && current.stdout !== "HEAD") {
      const checkout = runGit(repoDir, ["checkout", branch], { allowFailure: true });
      if (!checkout.ok) {
        runGit(repoDir, ["checkout", "-B", branch]);
      }
    }
  }

  // Ensure local repo has author identity fallback so automated commits never fail on fresh machines.
  const userName = runGit(repoDir, ["config", "user.name"], { allowFailure: true });
  if (!userName.ok || !userName.stdout) {
    runGit(repoDir, ["config", "user.name", "CoByte Sync"]);
  }
  const userEmail = runGit(repoDir, ["config", "user.email"], { allowFailure: true });
  if (!userEmail.ok || !userEmail.stdout) {
    runGit(repoDir, ["config", "user.email", "cobyte-sync@local"]);
  }

  if (remoteUrl.length > 0) {
    const existingRemote = runGit(repoDir, ["remote", "get-url", "origin"], { allowFailure: true });
    if (!existingRemote.ok) {
      runGit(repoDir, ["remote", "add", "origin", "--", remoteUrl]);
    } else if (existingRemote.stdout !== remoteUrl) {
      runGit(repoDir, ["remote", "set-url", "origin", "--", remoteUrl]);
    }
  }
}

export const pushPortableConfigSync = Effect.fn("PortableConfigSyncService.push")(function* (
  deps: PortableConfigSyncDependencies,
  input?: {
    readonly commitMessage?: string | undefined;
    readonly pushRemote?: boolean | undefined;
    readonly actor?: string | undefined;
  },
) {
  const config = readSyncConfig(deps.stateDir);
  const branch = validateBranchName(config.branch);
  const remoteUrl = validateRemoteUrl(config.remoteUrl);
  const bundle = yield* buildExportBundle(deps);

  const result = yield* Effect.try({
    try: () => {
      ensureGitRepoInitialized(config.repoDir, branch, remoteUrl);

      NodeFS.writeFileSync(NodePath.join(config.repoDir, ".gitignore"), SYNC_GITIGNORE, "utf8");
      NodeFS.writeFileSync(
        NodePath.join(config.repoDir, MANIFEST_FILE_NAME),
        `${JSON.stringify(bundle.manifest, null, 2)}\n`,
        "utf8",
      );
      NodeFS.writeFileSync(
        NodePath.join(config.repoDir, SETTINGS_FILE_NAME),
        `${JSON.stringify(bundle.settingsSnapshot, null, 2)}\n`,
        "utf8",
      );
      NodeFS.writeFileSync(
        NodePath.join(config.repoDir, PLUGINS_FILE_NAME),
        `${JSON.stringify(bundle.pluginsSnapshot, null, 2)}\n`,
        "utf8",
      );
      NodeFS.writeFileSync(
        NodePath.join(config.repoDir, KEYBINDINGS_FILE_NAME),
        `${JSON.stringify(bundle.keybindings, null, 2)}\n`,
        "utf8",
      );

      const themesOutDir = NodePath.join(config.repoDir, THEMES_DIR_NAME);
      NodeFS.mkdirSync(themesOutDir, { recursive: true });
      const exportedThemeNames = new Set(bundle.themes.map((t) => t.fileName));
      for (const existing of NodeFS.readdirSync(themesOutDir, { withFileTypes: true })) {
        if (existing.isFile() && !exportedThemeNames.has(existing.name)) {
          NodeFS.unlinkSync(NodePath.join(themesOutDir, existing.name));
        }
      }
      for (const theme of bundle.themes) {
        NodeFS.writeFileSync(
          NodePath.join(themesOutDir, theme.fileName),
          `${JSON.stringify(theme.content, null, 2)}\n`,
          "utf8",
        );
      }

      runGit(config.repoDir, ["add", "-A"]);
      const diffCached = runGit(config.repoDir, ["diff", "--cached", "--quiet"], {
        allowFailure: true,
      });
      let committed = false;
      if (!diffCached.ok) {
        const message =
          input?.commitMessage?.trim() ||
          `chore(cobyte-sync): export portable config from ${bundle.manifest.sourceHost}`;
        runGit(config.repoDir, ["commit", "-m", message]);
        committed = true;
      }

      const headShaRes = runGit(config.repoDir, ["rev-parse", "HEAD"], { allowFailure: true });
      const commitSha = headShaRes.ok && headShaRes.stdout ? headShaRes.stdout : null;

      let pushed = false;
      if (input?.pushRemote === true) {
        if (remoteUrl.length === 0) {
          throw new ControlPlaneError({
            code: "invalid_config",
            message: "Configure a Git remote URL before pushing to remote.",
          });
        }
        runGit(config.repoDir, ["push", "-u", "origin", branch]);
        pushed = true;
      }

      writeSyncConfig(deps.stateDir, {
        ...config,
        lastExportAt: bundle.manifest.exportedAt,
      });

      return {
        repoDir: config.repoDir,
        branch,
        committed,
        commitSha,
        pushed,
        remoteUrl: remoteUrl.length > 0 ? remoteUrl : null,
        manifest: bundle.manifest,
        filesWritten: bundle.files,
      } satisfies PortableConfigPushResult;
    },
    catch: (err) =>
      isControlPlaneError(err)
        ? err
        : new ControlPlaneError({
            code: "action_failed",
            message: err instanceof Error ? err.message : String(err),
          }),
  });

  yield* deps.controlPlane.approvals.recordAudit({
    event: "portable_config_sync_pushed",
    actor: input?.actor ?? "host-client",
    repoDir: result.repoDir,
    branch: result.branch,
    committed: result.committed,
    pushed: result.pushed,
    commitSha: result.commitSha,
    strippedFieldCount: bundle.strippedFieldCount,
  });

  return result;
});

function readPulledBundleFromDisk(repoDir: string): {
  readonly manifest: PortableSyncManifest;
  readonly settingsSnapshot: PortableSettingsSnapshot | null;
  readonly pluginsSnapshot: PortablePluginsSnapshot | null;
  readonly keybindings: ReadonlyArray<Record<string, unknown>>;
  readonly themes: ReadonlyArray<{
    readonly fileName: string;
    readonly content: Readonly<Record<string, unknown>>;
  }>;
} {
  const manifest = readSnapshotManifest(repoDir);
  if (!manifest) {
    throw new ControlPlaneError({
      code: "invalid_config",
      message: `No valid CoByte sync snapshot (${MANIFEST_FILE_NAME}) found in "${repoDir}".`,
    });
  }

  let settingsSnapshot: PortableSettingsSnapshot | null = null;
  const settingsPath = NodePath.join(repoDir, SETTINGS_FILE_NAME);
  if (NodeFS.existsSync(settingsPath)) {
    const parsed = JSON.parse(
      NodeFS.readFileSync(settingsPath, "utf8"),
    ) as PortableSettingsSnapshot;
    if (parsed && parsed.schemaVersion === 1 && Array.isArray(parsed.providers)) {
      settingsSnapshot = parsed;
    }
  }

  let pluginsSnapshot: PortablePluginsSnapshot | null = null;
  const pluginsPath = NodePath.join(repoDir, PLUGINS_FILE_NAME);
  if (NodeFS.existsSync(pluginsPath)) {
    const parsed = JSON.parse(NodeFS.readFileSync(pluginsPath, "utf8")) as PortablePluginsSnapshot;
    if (parsed && parsed.schemaVersion === 1 && Array.isArray(parsed.plugins)) {
      pluginsSnapshot = parsed;
    }
  }

  let keybindings: Array<Record<string, unknown>> = [];
  const keybindingsPath = NodePath.join(repoDir, KEYBINDINGS_FILE_NAME);
  if (NodeFS.existsSync(keybindingsPath)) {
    const parsed = JSON.parse(NodeFS.readFileSync(keybindingsPath, "utf8")) as unknown;
    if (Array.isArray(parsed)) {
      keybindings = parsed.filter(
        (entry): entry is Record<string, unknown> =>
          entry !== null && typeof entry === "object" && !Array.isArray(entry),
      );
    }
  }

  const themes: Array<{
    readonly fileName: string;
    readonly content: Readonly<Record<string, unknown>>;
  }> = [];
  const themesDir = NodePath.join(repoDir, THEMES_DIR_NAME);
  if (NodeFS.existsSync(themesDir)) {
    for (const entry of NodeFS.readdirSync(themesDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      if (!VALID_THEME_FILE_RE.test(entry.name)) continue;
      const parsed = JSON.parse(
        NodeFS.readFileSync(NodePath.join(themesDir, entry.name), "utf8"),
      ) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        themes.push({
          fileName: entry.name,
          content: parsed as Readonly<Record<string, unknown>>,
        });
      }
    }
    themes.sort((a, b) => a.fileName.localeCompare(b.fileName));
  }

  return { manifest, settingsSnapshot, pluginsSnapshot, keybindings, themes };
}

export const pullInspectPortableConfigSync = Effect.fn("PortableConfigSyncService.pullInspect")(
  function* (
    deps: PortableConfigSyncDependencies,
    input?: {
      readonly pullRemote?: boolean | undefined;
    },
  ) {
    const config = readSyncConfig(deps.stateDir);
    const branch = validateBranchName(config.branch);
    const remoteUrl = validateRemoteUrl(config.remoteUrl);

    let pulledFromRemote = false;
    if (input?.pullRemote === true) {
      yield* Effect.try({
        try: () => {
          if (remoteUrl.length === 0) {
            throw new ControlPlaneError({
              code: "invalid_config",
              message: "Configure a Git remote URL before pulling from remote.",
            });
          }
          const hasGit = NodeFS.existsSync(NodePath.join(config.repoDir, ".git"));
          if (!hasGit) {
            NodeFS.mkdirSync(NodePath.dirname(config.repoDir), { recursive: true });
            runGit(NodePath.dirname(config.repoDir), [
              "clone",
              "--branch",
              branch,
              "--single-branch",
              "--",
              remoteUrl,
              config.repoDir,
            ]);
          } else {
            ensureGitRepoInitialized(config.repoDir, branch, remoteUrl);
            runGit(config.repoDir, ["pull", "--ff-only", "origin", branch]);
          }
          pulledFromRemote = true;
        },
        catch: (err) =>
          isControlPlaneError(err)
            ? err
            : new ControlPlaneError({
                code: "action_failed",
                message: err instanceof Error ? err.message : String(err),
              }),
      });
    }

    const parsed = yield* Effect.try({
      try: () => readPulledBundleFromDisk(config.repoDir),
      catch: (err) =>
        isControlPlaneError(err)
          ? err
          : new ControlPlaneError({
              code: "invalid_config",
              message: err instanceof Error ? err.message : String(err),
            }),
    });

    const secretViolation = auditBundleZeroSecrets({
      settingsSnapshot: parsed.settingsSnapshot,
      pluginsSnapshot: parsed.pluginsSnapshot,
      keybindings: parsed.keybindings,
      themes: parsed.themes,
    });

    const currentSettings = deps.serverSettings
      ? yield* deps.serverSettings.getSettings.pipe(
          Effect.mapError(
            (err) =>
              new ControlPlaneError({
                code: "action_failed",
                message: `Failed reading local ServerSettings: ${String(err)}`,
              }),
          ),
        )
      : undefined;
    const localProviders = buildLocalProviderSummaries(currentSettings);
    const sourceProviders = parsed.settingsSnapshot?.providers ?? [];
    const suggestedMappings = buildSuggestedProviderMappings(sourceProviders, localProviders);

    return {
      repoDir: config.repoDir,
      branch,
      pulledFromRemote,
      manifest: parsed.manifest,
      secretAuditPassed: secretViolation === undefined,
      ...(secretViolation !== undefined ? { secretViolation } : {}),
      sourceProviders,
      localProviders,
      suggestedMappings,
      sections: {
        settings: parsed.settingsSnapshot !== null,
        plugins: parsed.pluginsSnapshot !== null,
        keybindings: parsed.keybindings.length > 0,
        themes: parsed.themes.length > 0,
      },
      pluginsCount: parsed.pluginsSnapshot?.plugins.length ?? 0,
      keybindingsCount: parsed.keybindings.length,
      themeFiles: parsed.themes.map((t) => t.fileName),
    } satisfies PortableConfigPullInspectResult;
  },
);

export const applyPortableConfigSyncImport = Effect.fn("PortableConfigSyncService.applyImport")(
  function* (
    deps: PortableConfigSyncDependencies,
    input: {
      readonly bundle?: unknown;
      readonly bundleJson?: string | undefined;
      readonly filePath?: string | undefined;
      readonly sections?:
        | {
            readonly settings?: boolean | undefined;
            readonly clientSettings?: boolean | undefined;
            readonly plugins?: boolean | undefined;
            readonly keybindings?: boolean | undefined;
            readonly themes?: boolean | undefined;
          }
        | undefined;
      readonly providerMappings?: Readonly<Record<string, ProviderMappingDecision>> | undefined;
      readonly actor?: string | undefined;
    },
  ) {
    const config = readSyncConfig(deps.stateDir);
    const loaded = yield* Effect.try({
      try: () => {
        const singleFile = readSingleFileBundleInput({
          bundle: input.bundle,
          bundleJson: input.bundleJson,
          filePath: input.filePath,
        });
        if (singleFile) {
          return {
            source: singleFile.source,
            manifest: singleFile.bundle.manifest,
            settingsSnapshot: singleFile.bundle.settings,
            clientSettings: singleFile.bundle.clientSettings ?? null,
            pluginsSnapshot: singleFile.bundle.plugins,
            keybindings: singleFile.bundle.keybindings,
            themes: singleFile.bundle.themes,
          };
        }
        const fromDisk = readPulledBundleFromDisk(config.repoDir);
        return {
          source: "git-repo" as const,
          manifest: fromDisk.manifest,
          settingsSnapshot: fromDisk.settingsSnapshot,
          clientSettings: null,
          pluginsSnapshot: fromDisk.pluginsSnapshot,
          keybindings: fromDisk.keybindings,
          themes: fromDisk.themes,
        };
      },
      catch: (err) =>
        isControlPlaneError(err)
          ? err
          : new ControlPlaneError({
              code: "invalid_config",
              message: err instanceof Error ? err.message : String(err),
            }),
    });
    const parsed = loaded;

    const secretViolation = auditBundleZeroSecrets({
      settingsSnapshot: parsed.settingsSnapshot,
      clientSettings: parsed.clientSettings,
      pluginsSnapshot: parsed.pluginsSnapshot,
      keybindings: parsed.keybindings,
      themes: parsed.themes,
    });
    if (secretViolation !== undefined) {
      return yield* new ControlPlaneError({
        code: "invalid_config",
        message: `Import rejected by zero-secret gate: ${secretViolation}`,
      });
    }

    const wantSettings = input.sections?.settings !== false;
    const wantClientSettings = input.sections?.clientSettings !== false;
    const wantPlugins = input.sections?.plugins !== false;
    const wantKeybindings = input.sections?.keybindings !== false;
    const wantThemes = input.sections?.themes !== false;

    const appliedSections: Array<string> = [];
    const warnings: Array<string> = [];
    let mappedProviders: ReadonlyArray<MappedProviderSummary> = [];
    let createdStubs: ReadonlyArray<CreatedProviderStubSummary> = [];
    let skippedProviders: ReadonlyArray<string> = [];
    const pluginsUpdated: Array<string> = [];
    const pluginsSkipped: Array<string> = [];
    let keybindingsApplied = 0;
    const themesImported: Array<string> = [];

    if (wantSettings && parsed.settingsSnapshot !== null) {
      if (!deps.serverSettings) {
        warnings.push("ServerSettingsService unavailable; skipped settings import.");
      } else {
        const currentSettings = yield* deps.serverSettings.getSettings.pipe(
          Effect.mapError(
            (err) =>
              new ControlPlaneError({
                code: "action_failed",
                message: `Failed reading local ServerSettings: ${String(err)}`,
              }),
          ),
        );
        const localProviders = buildLocalProviderSummaries(currentSettings);
        const defaultSuggestions = buildSuggestedProviderMappings(
          parsed.settingsSnapshot.providers,
          localProviders,
        );
        const effectiveMappings: Record<string, ProviderMappingDecision> = {};
        for (const suggestion of defaultSuggestions) {
          effectiveMappings[suggestion.sourceInstanceId] =
            input.providerMappings?.[suggestion.sourceInstanceId] ?? suggestion.defaultDecision;
        }

        const materialized = materializeImportedSettings({
          currentSettings,
          snapshot: parsed.settingsSnapshot,
          mappings: effectiveMappings,
        });
        mappedProviders = materialized.mappedProviders;
        createdStubs = materialized.createdStubs;
        skippedProviders = materialized.skippedProviders;
        warnings.push(...materialized.warnings);

        for (const mutation of materialized.providerMutations) {
          yield* deps.serverSettings.updateProviderInstance(mutation).pipe(
            Effect.mapError(
              (err) =>
                new ControlPlaneError({
                  code: "action_failed",
                  message: `Failed applying provider mapping mutation for "${mutation.instanceId}": ${String(err)}`,
                }),
            ),
          );
        }

        if (Object.keys(materialized.settingsPatch).length > 0) {
          const validatedPatch = yield* Effect.try({
            try: () => decodeServerSettingsPatch(materialized.settingsPatch),
            catch: (err) =>
              new ControlPlaneError({
                code: "invalid_config",
                message: `Imported portable settings patch failed schema validation: ${String(err)}`,
              }),
          });
          yield* deps.serverSettings.updateSettings(validatedPatch).pipe(
            Effect.mapError(
              (err) =>
                new ControlPlaneError({
                  code: "action_failed",
                  message: `Failed applying imported settings patch: ${String(err)}`,
                }),
            ),
          );
        }
        appliedSections.push("settings");
      }
    }

    if (wantPlugins && parsed.pluginsSnapshot !== null) {
      const controlState = yield* deps.controlPlane.getState();
      const localPluginsById = new Map(controlState.plugins.map((entry) => [entry.id, entry]));
      const hostActor = {
        kind: "host-client" as const,
        actorId: input.actor ?? "config-sync-import",
      };

      for (const entry of parsed.pluginsSnapshot.plugins) {
        const local = localPluginsById.get(entry.pluginId);
        if (!local) {
          pluginsSkipped.push(`${entry.pluginId} (not installed locally)`);
          continue;
        }
        if (entry.pluginId === EGRESS_GUARD_PLUGIN_ID) {
          pluginsSkipped.push(`${entry.pluginId} (firewall policy kept local for safety)`);
          continue;
        }
        if (local.trust === "local-dev" && !local.approved && entry.enabled) {
          pluginsSkipped.push(`${entry.pluginId} (unapproved local plugin requires manual review)`);
          continue;
        }

        let changed = false;
        if (Object.keys(entry.config).length > 0) {
          const mergedConfig = mergePortablePluginConfig(local.config, entry.config);
          const patchResult = yield* deps.controlPlane
            .patchPluginConfig({
              pluginId: entry.pluginId,
              patch: mergedConfig,
              actor: hostActor,
            })
            .pipe(
              Effect.catch((err) => {
                warnings.push(
                  `Skipped config patch for plugin "${entry.pluginId}": ${err.message}`,
                );
                return Effect.succeed(null);
              }),
            );
          if (patchResult !== null && patchResult.status === "applied") {
            changed = true;
          }
        }
        if (local.enabled !== entry.enabled) {
          const toggleResult = yield* deps.controlPlane
            .setPluginEnabled({
              pluginId: entry.pluginId,
              enabled: entry.enabled,
              actor: hostActor,
            })
            .pipe(
              Effect.catch((err) => {
                warnings.push(
                  `Skipped enable toggle for plugin "${entry.pluginId}": ${err.message}`,
                );
                return Effect.succeed(null);
              }),
            );
          if (toggleResult !== null && toggleResult.status === "applied") {
            changed = true;
          }
        }
        if (changed) {
          pluginsUpdated.push(entry.pluginId);
        }
      }
      appliedSections.push("plugins");
    }

    if (wantKeybindings && parsed.keybindings.length > 0) {
      if (!deps.keybindings) {
        warnings.push("Keybindings service unavailable; skipped keybindings import.");
      } else {
        for (const rawRule of parsed.keybindings) {
          const decoded = Option.getOrUndefined(decodeUpsertKeybindingOption(rawRule));
          if (!decoded) {
            warnings.push("Skipped invalid keybinding rule in sync snapshot.");
            continue;
          }
          yield* deps.keybindings.upsertKeybindingRule(decoded).pipe(
            Effect.catch((err) => {
              warnings.push(`Failed importing keybinding "${decoded.command}": ${String(err)}`);
              return Effect.void;
            }),
          );
          keybindingsApplied += 1;
        }
        appliedSections.push("keybindings");
      }
    }

    if (wantThemes && parsed.themes.length > 0) {
      yield* Effect.try({
        try: () => {
          const targetDir = NodePath.join(deps.stateDir, THEMES_DIR_NAME);
          NodeFS.mkdirSync(targetDir, { recursive: true });
          for (const theme of parsed.themes) {
            if (!VALID_THEME_FILE_RE.test(theme.fileName)) continue;
            const dest = NodePath.join(targetDir, theme.fileName);
            const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`;
            NodeFS.writeFileSync(tmp, `${JSON.stringify(theme.content, null, 2)}\n`, "utf8");
            NodeFS.renameSync(tmp, dest);
            themesImported.push(theme.fileName);
          }
        },
        catch: (err) =>
          new ControlPlaneError({
            code: "io_error",
            message: `Failed importing custom themes: ${err instanceof Error ? err.message : String(err)}`,
          }),
      });
      if (themesImported.length > 0) {
        appliedSections.push("themes");
      }
    }

    let clientSettingsPatch: Readonly<Record<string, unknown>> | undefined;
    if (wantClientSettings && parsed.clientSettings !== null) {
      const sanitizedClient = extractPortableClientSettings(parsed.clientSettings).clientSettings;
      if (Object.keys(sanitizedClient).length > 0) {
        clientSettingsPatch = sanitizedClient;
        appliedSections.push("clientSettings");
      }
    }

    const importedAt = new Date().toISOString();
    writeSyncConfig(deps.stateDir, {
      ...config,
      lastImportAt: importedAt,
    });

    yield* deps.controlPlane.approvals.recordAudit({
      event: "portable_config_sync_imported",
      source: parsed.source,
      actor: input.actor ?? "host-client",
      appliedSections,
      mappedProviderCount: mappedProviders.length,
      createdStubCount: createdStubs.length,
      skippedProviderCount: skippedProviders.length,
      pluginsUpdated,
      keybindingsApplied,
      themesImported,
    });

    return {
      source: parsed.source,
      appliedSections,
      mappedProviders,
      createdStubs,
      skippedProviders,
      pluginsUpdated,
      pluginsSkipped,
      keybindingsApplied,
      themesImported,
      ...(clientSettingsPatch !== undefined ? { clientSettingsPatch } : {}),
      warnings,
      importedAt,
    } satisfies PortableConfigApplyImportResult;
  },
);
