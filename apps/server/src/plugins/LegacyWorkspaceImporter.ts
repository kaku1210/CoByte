// @effect-diagnostics nodeBuiltinImport:off -- Read-only legacy importer inspects filesystem paths and snapshots SQLite via node:sqlite.
// @effect-diagnostics globalDate:off -- Import receipts stamp wall-clock ISO timestamps.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeWorkerThreads from "node:worker_threads";

import { resolveLegacyReadOnlyImportCandidates } from "@cobyte/shared/cobytePaths";

export type LegacySourceBrand = "bytedock" | "t3-plus" | "t3" | "custom";

/** Infers legacy source brand from the resolved root folder name (handling optional trailing userdata/). */
export function inferLegacySourceBrand(baseDir: string): LegacySourceBrand {
  const rootName = NodePath.basename(resolveLegacyRootDir(baseDir)).toLowerCase();
  if (rootName === ".bytedock") return "bytedock";
  if (rootName === ".t3-plus") return "t3-plus";
  if (rootName === ".t3") return "t3";
  return "custom";
}

export type LegacyImportCategory =
  | "settings"
  | "keybindings"
  | "themes"
  | "stateDb"
  | "attachments"
  | "usageDb"
  | "secrets"
  | "providerAuth"
  | "acpRuntime";

const LEGACY_IMPORT_DENYLIST: ReadonlySet<string> = new Set([
  "clerk",
  "anonymous-id",
  "usage-host-id",
  "server-runtime.json",
  "server-owner.sqlite",
  "server-owner.sqlite-journal",
  "logs",
  "antigravity-tmp",
  "caches",
  "backups",
]);

export interface LegacyCategorySummary {
  readonly category: LegacyImportCategory;
  readonly available: boolean;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly detail: string;
}

export interface LegacySourceScanResult {
  readonly brand: LegacySourceBrand;
  readonly baseDir: string;
  readonly userdataDir: string;
  readonly exists: boolean;
  readonly schemaCompatible: boolean;
  readonly projectCount: number | null;
  readonly threadCount: number | null;
  readonly categories: ReadonlyArray<LegacyCategorySummary>;
  readonly excludedTelemetryItems: ReadonlyArray<string>;
}

export interface LegacyImportOptions {
  readonly sourceBaseDir: string;
  readonly sourceBrand?: LegacySourceBrand | undefined;
  readonly targetStateDir: string;
  readonly targetBaseDir?: string | undefined;
  readonly categories: ReadonlyArray<LegacyImportCategory>;
  readonly overwrite?: boolean | undefined;
  readonly deferLockedStateDb?: boolean | undefined;
}

export interface LegacyImportedCategoryOutcome {
  readonly category: LegacyImportCategory;
  readonly status: "imported" | "staged-for-restart" | "skipped-exists" | "skipped-missing";
  readonly filesCopied: number;
  readonly bytesCopied: number;
  readonly targetPath?: string | undefined;
}

export interface LegacyImportReport {
  readonly sourceBrand: LegacySourceBrand;
  readonly sourceBaseDir: string;
  readonly sourceUserdataDir: string;
  readonly targetStateDir: string;
  readonly importedAt: string;
  readonly sourceReadOnlyVerified: true;
  readonly restartRequired: boolean;
  readonly outcomes: ReadonlyArray<LegacyImportedCategoryOutcome>;
}

const SETTINGS_FILES = ["settings.json", "client-settings.json", "desktop-settings.json"] as const;
const PENDING_STATE_DB_FILENAME = "statev2.sqlite.pending-import";
const PENDING_USAGE_DB_FILENAME = "usage-estimates.sqlite.pending-import";
const LEGACY_IMPORT_RECEIPT_FILENAME = "legacy-import-receipt.json";
const ACP_RELEASE_ID_PATTERN = /^[a-f0-9]{64}$/u;
const ANTIGRAVITY_TOKEN_FILENAMES = ["antigravity-oauth-token", "acp_token.json"] as const;
const ANTIGRAVITY_PROFILE_AUTH_FILES = [
  "antigravity-oauth-token",
  "acp_token.json",
  "settings.json",
] as const;
const CODEX_SHADOW_AUTH_FILENAME = "auth.json";

function resolveUserdataDir(baseDir: string): string {
  const nested = NodePath.join(baseDir, "userdata");
  if (NodeFS.existsSync(nested) && NodeFS.statSync(nested).isDirectory()) {
    return nested;
  }
  return baseDir;
}

function resolveLegacyRootDir(baseDir: string): string {
  const normalized = NodePath.resolve(baseDir);
  if (NodePath.basename(normalized).toLowerCase() === "userdata") {
    return NodePath.dirname(normalized);
  }
  return normalized;
}

function resolveTargetBaseDir(targetStateDir: string, explicitTargetBaseDir?: string): string {
  if (explicitTargetBaseDir && explicitTargetBaseDir.trim().length > 0) {
    return NodePath.resolve(explicitTargetBaseDir);
  }
  const normalized = NodePath.resolve(targetStateDir);
  if (NodePath.basename(normalized).toLowerCase() === "userdata") {
    return NodePath.dirname(normalized);
  }
  return normalized;
}

/** Resolves the managed Antigravity ACP `<platform>-<arch>` folder name for the current host. */
export function resolveAcpPlatformArch(): string {
  // oxlint-disable-next-line cobyte/no-global-process-runtime -- synchronous filesystem scanner runs outside Effect context
  return `${NodeOS.platform()}-${NodeOS.arch()}`;
}

function isSymbolicLinkSafe(targetPath: string): boolean {
  try {
    return NodeFS.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

interface AcpRuntimeScanResult {
  readonly available: boolean;
  readonly platformArch: string;
  readonly releaseId: string | null;
  readonly version: string | null;
  readonly sourceManagedDir: string;
  readonly sourceVersionDir: string | null;
  readonly fileCount: number;
  readonly totalBytes: number;
}

/**
 * Inspects a ByteDock / T3 Code Plus / T3 Code managed Antigravity ACP runtime strictly read-only.
 * Rejects symlinked roots or version directories to mirror AntigravityInstallation security checks.
 */
function inspectAcpRuntimeReadOnly(
  rootDir: string,
  platformArch: string = resolveAcpPlatformArch(),
): AcpRuntimeScanResult {
  const toolsDir = NodePath.join(rootDir, "tools");
  const acpDir = NodePath.join(toolsDir, "antigravity-acp");
  const managedDir = NodePath.join(acpDir, platformArch);
  const empty: AcpRuntimeScanResult = {
    available: false,
    platformArch,
    releaseId: null,
    version: null,
    sourceManagedDir: managedDir,
    sourceVersionDir: null,
    fileCount: 0,
    totalBytes: 0,
  };
  if (
    !NodeFS.existsSync(managedDir) ||
    isSymbolicLinkSafe(toolsDir) ||
    isSymbolicLinkSafe(acpDir) ||
    isSymbolicLinkSafe(managedDir)
  ) {
    return empty;
  }
  const activePath = NodePath.join(managedDir, "active.json");
  const versionsDir = NodePath.join(managedDir, "versions");
  if (
    !NodeFS.existsSync(activePath) ||
    isSymbolicLinkSafe(activePath) ||
    isSymbolicLinkSafe(versionsDir)
  ) {
    return empty;
  }
  let releaseId: string | null = null;
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(activePath, "utf8")) as {
      readonly releaseId?: unknown;
    };
    if (typeof parsed.releaseId === "string" && ACP_RELEASE_ID_PATTERN.test(parsed.releaseId)) {
      releaseId = parsed.releaseId;
    }
  } catch {
    return empty;
  }
  if (!releaseId) return empty;

  const versionDir = NodePath.join(versionsDir, releaseId);
  if (
    !NodeFS.existsSync(versionDir) ||
    isSymbolicLinkSafe(versionDir) ||
    !NodeFS.statSync(versionDir).isDirectory()
  ) {
    return empty;
  }
  const recordPath = NodePath.join(versionDir, ".install-complete.json");
  if (!NodeFS.existsSync(recordPath) || isSymbolicLinkSafe(recordPath)) {
    return empty;
  }
  let version: string | null = null;
  let executableName: string | null = null;
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(recordPath, "utf8")) as {
      readonly releaseId?: unknown;
      readonly version?: unknown;
      readonly executable?: { readonly name?: unknown; readonly bytes?: unknown };
    };
    if (parsed.releaseId !== releaseId) return empty;
    if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
      version = parsed.version.trim();
    }
    if (
      typeof parsed.executable?.name === "string" &&
      parsed.executable.name.length > 0 &&
      !parsed.executable.name.includes("/") &&
      !parsed.executable.name.includes("\\")
    ) {
      executableName = parsed.executable.name;
    }
  } catch {
    return empty;
  }
  if (!executableName) return empty;
  const executablePath = NodePath.join(versionDir, executableName);
  if (
    !NodeFS.existsSync(executablePath) ||
    isSymbolicLinkSafe(executablePath) ||
    !NodeFS.statSync(executablePath).isFile()
  ) {
    return empty;
  }

  const versionStats = measurePathStats(versionDir);
  const activeStats = measurePathStats(activePath);
  return {
    available: versionStats.fileCount > 0,
    platformArch,
    releaseId,
    version,
    sourceManagedDir: managedDir,
    sourceVersionDir: versionDir,
    fileCount: versionStats.fileCount + activeStats.fileCount,
    totalBytes: versionStats.totalBytes + activeStats.totalBytes,
  };
}

interface ProviderAuthFileEntry {
  readonly relSegments: ReadonlyArray<string>;
  readonly sourcePath: string;
  readonly bytes: number;
}

interface ProviderAuthScanResult {
  readonly available: boolean;
  readonly antigravityAccounts: number;
  readonly codexAccounts: number;
  readonly files: ReadonlyArray<ProviderAuthFileEntry>;
  readonly fileCount: number;
  readonly totalBytes: number;
}

/**
 * Inspects isolated provider sign-in files under `<userdata>/providers/` strictly read-only.
 * Copies only per-account auth files (Antigravity OAuth tokens + settings, Codex shadow auth)
 * and deliberately skips caches, logs, brain artifacts, and junctions.
 */
function inspectProviderAuthReadOnly(userdataDir: string): ProviderAuthScanResult {
  const providersDir = NodePath.join(userdataDir, "providers");
  const files: Array<ProviderAuthFileEntry> = [];
  let antigravityAccounts = 0;
  let codexAccounts = 0;

  if (!NodeFS.existsSync(providersDir) || isSymbolicLinkSafe(providersDir)) {
    return {
      available: false,
      antigravityAccounts: 0,
      codexAccounts: 0,
      files: [],
      fileCount: 0,
      totalBytes: 0,
    };
  }

  const antigravityRoot = NodePath.join(providersDir, "antigravity");
  if (
    NodeFS.existsSync(antigravityRoot) &&
    !isSymbolicLinkSafe(antigravityRoot) &&
    NodeFS.statSync(antigravityRoot).isDirectory()
  ) {
    let profileEntries: ReadonlyArray<NodeFS.Dirent> = [];
    try {
      profileEntries = NodeFS.readdirSync(antigravityRoot, { withFileTypes: true });
    } catch {
      profileEntries = [];
    }
    for (const profileEntry of profileEntries) {
      if (!profileEntry.isDirectory() || profileEntry.isSymbolicLink()) continue;
      const profileDir = NodePath.join(antigravityRoot, profileEntry.name);
      const acpDir = NodePath.join(profileDir, "antigravity-acp");
      if (!NodeFS.existsSync(acpDir) || isSymbolicLinkSafe(acpDir)) continue;
      try {
        if (!NodeFS.statSync(acpDir).isDirectory()) continue;
      } catch {
        continue;
      }

      const hasToken = ANTIGRAVITY_TOKEN_FILENAMES.some((filename) => {
        const candidate = NodePath.join(acpDir, filename);
        if (!NodeFS.existsSync(candidate) || isSymbolicLinkSafe(candidate)) return false;
        try {
          return NodeFS.statSync(candidate).isFile();
        } catch {
          return false;
        }
      });
      if (!hasToken) continue;

      let accountHasFiles = false;
      for (const filename of ANTIGRAVITY_PROFILE_AUTH_FILES) {
        const candidate = NodePath.join(acpDir, filename);
        if (!NodeFS.existsSync(candidate) || isSymbolicLinkSafe(candidate)) continue;
        try {
          const stat = NodeFS.statSync(candidate);
          if (!stat.isFile()) continue;
          files.push({
            relSegments: [
              "providers",
              "antigravity",
              profileEntry.name,
              "antigravity-acp",
              filename,
            ],
            sourcePath: candidate,
            bytes: stat.size,
          });
          accountHasFiles = true;
        } catch {
          // Ignore unreadable transient files during read-only scan.
        }
      }
      if (accountHasFiles) {
        antigravityAccounts += 1;
      }
    }
  }

  const codexRoot = NodePath.join(providersDir, "codex");
  if (
    NodeFS.existsSync(codexRoot) &&
    !isSymbolicLinkSafe(codexRoot) &&
    NodeFS.statSync(codexRoot).isDirectory()
  ) {
    let instanceEntries: ReadonlyArray<NodeFS.Dirent> = [];
    try {
      instanceEntries = NodeFS.readdirSync(codexRoot, { withFileTypes: true });
    } catch {
      instanceEntries = [];
    }
    for (const instanceEntry of instanceEntries) {
      if (!instanceEntry.isDirectory() || instanceEntry.isSymbolicLink()) continue;
      const shadowDir = NodePath.join(codexRoot, instanceEntry.name, "shadow");
      if (!NodeFS.existsSync(shadowDir) || isSymbolicLinkSafe(shadowDir)) continue;
      const authFile = NodePath.join(shadowDir, CODEX_SHADOW_AUTH_FILENAME);
      if (!NodeFS.existsSync(authFile) || isSymbolicLinkSafe(authFile)) continue;
      try {
        const stat = NodeFS.statSync(authFile);
        if (!stat.isFile()) continue;
        files.push({
          relSegments: [
            "providers",
            "codex",
            instanceEntry.name,
            "shadow",
            CODEX_SHADOW_AUTH_FILENAME,
          ],
          sourcePath: authFile,
          bytes: stat.size,
        });
        codexAccounts += 1;
      } catch {
        // Ignore unreadable transient files during read-only scan.
      }
    }
  }

  const totalBytes = files.reduce((acc, entry) => acc + entry.bytes, 0);
  return {
    available: files.length > 0,
    antigravityAccounts,
    codexAccounts,
    files,
    fileCount: files.length,
    totalBytes,
  };
}

function formatProviderAuthDetail(meta: ProviderAuthScanResult): string {
  const parts: Array<string> = [];
  if (meta.antigravityAccounts > 0) {
    parts.push(
      `${meta.antigravityAccounts} Antigravity ${meta.antigravityAccounts === 1 ? "account" : "accounts"}`,
    );
  }
  if (meta.codexAccounts > 0) {
    parts.push(`${meta.codexAccounts} Codex ${meta.codexAccounts === 1 ? "account" : "accounts"}`);
  }
  return parts.length > 0 ? parts.join(" · ") : "Antigravity / Codex account sign-in tokens";
}

/** Returns true when a legacy read-only import receipt already exists in the CoByte state dir. */
export function hasLegacyImportReceipt(targetStateDir: string): boolean {
  return NodeFS.existsSync(NodePath.join(targetStateDir, LEGACY_IMPORT_RECEIPT_FILENAME));
}

function measurePathStats(targetPath: string): {
  readonly fileCount: number;
  readonly totalBytes: number;
} {
  if (!NodeFS.existsSync(targetPath)) return { fileCount: 0, totalBytes: 0 };
  const stat = NodeFS.statSync(targetPath);
  if (stat.isFile()) {
    return { fileCount: 1, totalBytes: stat.size };
  }
  if (!stat.isDirectory()) return { fileCount: 0, totalBytes: 0 };

  let fileCount = 0;
  let totalBytes = 0;
  const stack: Array<string> = [targetPath];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: ReadonlyArray<NodeFS.Dirent>;
    try {
      entries = NodeFS.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (LEGACY_IMPORT_DENYLIST.has(entry.name)) continue;
      const full = NodePath.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        fileCount += 1;
        try {
          totalBytes += NodeFS.statSync(full).size;
        } catch {
          // Ignore unreadable transient files during read-only scan.
        }
      }
    }
  }
  return { fileCount, totalBytes };
}

function inspectSqliteCountsReadOnly(dbPath: string): {
  readonly compatible: boolean;
  readonly projectCount: number | null;
  readonly threadCount: number | null;
} {
  if (!NodeFS.existsSync(dbPath)) {
    return { compatible: false, projectCount: null, threadCount: null };
  }
  let db: NodeSqlite.DatabaseSync | undefined;
  try {
    db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as unknown as ReadonlyArray<{ readonly name: string }>;
    const tableSet = new Set(tables.map((t) => t.name));

    const projectTable = tableSet.has("projection_projects")
      ? "projection_projects"
      : tableSet.has("projects")
        ? "projects"
        : null;
    const threadTable = tableSet.has("orchestration_v2_projection_threads")
      ? "orchestration_v2_projection_threads"
      : tableSet.has("projection_threads")
        ? "projection_threads"
        : tableSet.has("threads")
          ? "threads"
          : null;

    const projectCount = projectTable
      ? Number(
          (
            db.prepare(`SELECT COUNT(*) AS cnt FROM ${projectTable}`).get() as
              | { readonly cnt: number }
              | undefined
          )?.cnt ?? 0,
        )
      : null;
    const threadCount = threadTable
      ? Number(
          (
            db.prepare(`SELECT COUNT(*) AS cnt FROM ${threadTable}`).get() as
              | { readonly cnt: number }
              | undefined
          )?.cnt ?? 0,
        )
      : null;

    return {
      compatible: tableSet.size > 0,
      projectCount,
      threadCount,
    };
  } catch {
    return { compatible: false, projectCount: null, threadCount: null };
  } finally {
    db?.close();
  }
}

/**
 * Scans a ByteDock (`~/.bytedock`), T3 Code Plus (`~/.t3-plus`), or T3 Code (`~/.t3`) directory
 * strictly read-only. All three share the `<root>/userdata/` layout and SQLite v2 schema.
 */
export function scanLegacySourceReadOnly(input: {
  readonly baseDir: string;
  readonly brand?: LegacySourceBrand | undefined;
}): LegacySourceScanResult {
  const brand: LegacySourceBrand = input.brand ?? inferLegacySourceBrand(input.baseDir);

  if (!NodeFS.existsSync(input.baseDir)) {
    return {
      brand,
      baseDir: input.baseDir,
      userdataDir: NodePath.join(input.baseDir, "userdata"),
      exists: false,
      schemaCompatible: false,
      projectCount: null,
      threadCount: null,
      categories: [],
      excludedTelemetryItems: [],
    };
  }

  const userdataDir = resolveUserdataDir(input.baseDir);
  const excludedTelemetryItems: Array<string> = [];
  for (const name of LEGACY_IMPORT_DENYLIST) {
    if (NodeFS.existsSync(NodePath.join(userdataDir, name))) {
      excludedTelemetryItems.push(name);
    }
  }

  let settingsFiles = 0;
  let settingsBytes = 0;
  for (const file of SETTINGS_FILES) {
    const stat = measurePathStats(NodePath.join(userdataDir, file));
    settingsFiles += stat.fileCount;
    settingsBytes += stat.totalBytes;
  }

  const keybindingsStat = measurePathStats(NodePath.join(userdataDir, "keybindings.json"));
  const themesStat = measurePathStats(NodePath.join(userdataDir, "themes"));
  const stateDbPath = NodePath.join(userdataDir, "statev2.sqlite");
  const stateDbStat = measurePathStats(stateDbPath);
  const sqliteMeta = inspectSqliteCountsReadOnly(stateDbPath);
  const attachmentsStat = measurePathStats(NodePath.join(userdataDir, "attachments"));
  const usageDbStat = measurePathStats(NodePath.join(userdataDir, "usage-estimates.sqlite"));
  const secretsStat = measurePathStats(NodePath.join(userdataDir, "secrets"));
  const providerAuthMeta = inspectProviderAuthReadOnly(userdataDir);
  const acpMeta = inspectAcpRuntimeReadOnly(resolveLegacyRootDir(input.baseDir));

  const categories: ReadonlyArray<LegacyCategorySummary> = [
    {
      category: "settings",
      available: settingsFiles > 0,
      fileCount: settingsFiles,
      totalBytes: settingsBytes,
      detail: "settings.json / client-settings.json / desktop-settings.json",
    },
    {
      category: "keybindings",
      available: keybindingsStat.fileCount > 0,
      fileCount: keybindingsStat.fileCount,
      totalBytes: keybindingsStat.totalBytes,
      detail: "keybindings.json",
    },
    {
      category: "themes",
      available: themesStat.fileCount > 0,
      fileCount: themesStat.fileCount,
      totalBytes: themesStat.totalBytes,
      detail: "themes/",
    },
    {
      category: "stateDb",
      available: stateDbStat.fileCount > 0,
      fileCount: stateDbStat.fileCount,
      totalBytes: stateDbStat.totalBytes,
      detail:
        sqliteMeta.projectCount !== null || sqliteMeta.threadCount !== null
          ? `statev2.sqlite (${sqliteMeta.projectCount ?? 0} projects, ${sqliteMeta.threadCount ?? 0} threads)`
          : "statev2.sqlite",
    },
    {
      category: "attachments",
      available: attachmentsStat.fileCount > 0,
      fileCount: attachmentsStat.fileCount,
      totalBytes: attachmentsStat.totalBytes,
      detail: "attachments/",
    },
    {
      category: "usageDb",
      available: usageDbStat.fileCount > 0,
      fileCount: usageDbStat.fileCount,
      totalBytes: usageDbStat.totalBytes,
      detail: "usage-estimates.sqlite",
    },
    {
      category: "secrets",
      available: secretsStat.fileCount > 0,
      fileCount: secretsStat.fileCount,
      totalBytes: secretsStat.totalBytes,
      detail: "secrets/ (provider keys only, excludes clerk & telemetry)",
    },
    {
      category: "providerAuth",
      available: providerAuthMeta.available,
      fileCount: providerAuthMeta.fileCount,
      totalBytes: providerAuthMeta.totalBytes,
      detail: formatProviderAuthDetail(providerAuthMeta),
    },
    {
      category: "acpRuntime",
      available: acpMeta.available,
      fileCount: acpMeta.fileCount,
      totalBytes: acpMeta.totalBytes,
      detail: acpMeta.available
        ? `Antigravity ACP${acpMeta.version ? ` v${acpMeta.version}` : ""} (${acpMeta.platformArch})`
        : `Antigravity ACP (${acpMeta.platformArch})`,
    },
  ];

  return {
    brand,
    baseDir: input.baseDir,
    userdataDir,
    exists: true,
    schemaCompatible:
      sqliteMeta.compatible ||
      settingsFiles > 0 ||
      keybindingsStat.fileCount > 0 ||
      providerAuthMeta.available ||
      acpMeta.available,
    projectCount: sqliteMeta.projectCount,
    threadCount: sqliteMeta.threadCount,
    categories,
    excludedTelemetryItems,
  };
}

/** Auto-discovers `~/.bytedock` (ByteDock), `~/.t3-plus` (T3 Code Plus), and `~/.t3` (T3 Code) read-only. */
export function discoverLegacySourcesReadOnly(
  homeDir: string = NodeOS.homedir(),
): ReadonlyArray<LegacySourceScanResult> {
  const candidates = resolveLegacyReadOnlyImportCandidates(homeDir, NodePath.join);
  return candidates.map((c) =>
    scanLegacySourceReadOnly({ baseDir: c.baseDir, brand: c.sourceBrand }),
  );
}

async function copyFileSafe(
  src: string,
  dest: string,
  overwrite: boolean,
): Promise<{ readonly copied: boolean; readonly bytes: number }> {
  if (!NodeFS.existsSync(src)) return { copied: false, bytes: 0 };
  if (NodeFS.existsSync(dest) && !overwrite) {
    return { copied: false, bytes: 0 };
  }
  await NodeFS.promises.mkdir(NodePath.dirname(dest), { recursive: true });
  if (NodeFS.existsSync(dest) && overwrite) {
    await NodeFS.promises.copyFile(dest, `${dest}.pre-import.bak`);
  }
  const tmpDest = `${dest}.cobyte-import-tmp`;
  await NodeFS.promises.copyFile(src, tmpDest);
  await NodeFS.promises.rename(tmpDest, dest);
  return { copied: true, bytes: NodeFS.statSync(dest).size };
}

async function copyDirectorySafe(
  srcDir: string,
  destDir: string,
  overwrite: boolean,
): Promise<{ readonly filesCopied: number; readonly bytesCopied: number }> {
  if (!NodeFS.existsSync(srcDir)) return { filesCopied: 0, bytesCopied: 0 };
  let filesCopied = 0;
  let bytesCopied = 0;

  const walk = async (currentSrc: string, currentDest: string): Promise<void> => {
    await NodeFS.promises.mkdir(currentDest, { recursive: true });
    for (const entry of await NodeFS.promises.readdir(currentSrc, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      if (LEGACY_IMPORT_DENYLIST.has(entry.name)) continue;
      if (entry.name.toLowerCase().includes("clerk")) continue;
      const srcPath = NodePath.join(currentSrc, entry.name);
      const destPath = NodePath.join(currentDest, entry.name);
      if (entry.isDirectory()) {
        await walk(srcPath, destPath);
      } else if (entry.isFile()) {
        const res = await copyFileSafe(srcPath, destPath, overwrite);
        if (res.copied) {
          filesCopied += 1;
          bytesCopied += res.bytes;
        }
      }
    }
  };

  await walk(srcDir, destDir);
  return { filesCopied, bytesCopied };
}

// VACUUM INTO is synchronous. Running it on the RPC thread drops the desktop heartbeat on large databases.
// Like the server's V1 snapshot worker, this uses only Node built-ins so the packaged app needs no worker asset.
const snapshotWorkerSource = `
const { workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(workerData.sourceDbPath, { readOnly: true });
try {
  db.prepare("VACUUM INTO ?").run(workerData.tmpPath);
} finally {
  db.close();
}
`;

/** Publishes a consistent, compact snapshot of the source, including committed WAL pages. */
async function snapshotSqliteReadOnly(
  sourceDbPath: string,
  destinationPath: string,
): Promise<number> {
  NodeFS.mkdirSync(NodePath.dirname(destinationPath), { recursive: true });
  const tmpPath = `${destinationPath}.vacuum-tmp`;
  if (NodeFS.existsSync(tmpPath)) {
    NodeFS.rmSync(tmpPath, { force: true });
  }
  try {
    await new Promise<void>((resolve, reject) => {
      const worker = new NodeWorkerThreads.Worker(snapshotWorkerSource, {
        eval: true,
        workerData: { sourceDbPath, tmpPath },
      });
      worker.once("error", reject);
      worker.once("exit", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`Legacy SQLite snapshot worker exited with code ${code}.`));
      });
    });
    await NodeFS.promises.rename(tmpPath, destinationPath);
  } finally {
    await NodeFS.promises.rm(tmpPath, { force: true });
  }
  return NodeFS.statSync(destinationPath).size;
}

const activeImportTargets = new Set<string>();

/**
 * Executes a non-destructive read-only import from ByteDock, T3 Code Plus, or T3 Code into `~/.cobyte/userdata`.
 * Resolves after the receipt is written. Only one import may own a target's staging files at a time.
 */
export async function runLegacyReadOnlyImport(
  options: LegacyImportOptions,
): Promise<LegacyImportReport> {
  const target = NodePath.resolve(options.targetStateDir);
  if (activeImportTargets.has(target))
    throw new Error("A legacy import is already running for this CoByte profile.");
  activeImportTargets.add(target);
  try {
    return await copyLegacyCategories(options);
  } finally {
    activeImportTargets.delete(target);
  }
}

/** Copies the selection in order, then publishes its receipt for the next launch. */
async function copyLegacyCategories(options: LegacyImportOptions): Promise<LegacyImportReport> {
  const sourceUserdataDir = resolveUserdataDir(options.sourceBaseDir);
  const sourceBrand: LegacySourceBrand =
    options.sourceBrand ?? inferLegacySourceBrand(options.sourceBaseDir);

  // Guardrail: never allow importing into the same directory as the source.
  if (NodePath.resolve(sourceUserdataDir) === NodePath.resolve(options.targetStateDir)) {
    throw new Error("Source and target CoByte userdata directories must be distinct.");
  }

  NodeFS.mkdirSync(options.targetStateDir, { recursive: true });
  const overwrite = options.overwrite ?? false;
  const deferLockedStateDb = options.deferLockedStateDb ?? false;
  const outcomes: Array<LegacyImportedCategoryOutcome> = [];
  let restartRequired = false;

  for (const category of options.categories) {
    switch (category) {
      case "settings": {
        let copiedCount = 0;
        let copiedBytes = 0;
        let foundAny = false;
        for (const filename of SETTINGS_FILES) {
          const src = NodePath.join(sourceUserdataDir, filename);
          if (!NodeFS.existsSync(src)) continue;
          foundAny = true;
          const dest = NodePath.join(options.targetStateDir, filename);
          const res = await copyFileSafe(src, dest, overwrite);
          if (res.copied) {
            copiedCount += 1;
            copiedBytes += res.bytes;
          }
        }
        outcomes.push({
          category,
          status: !foundAny ? "skipped-missing" : copiedCount > 0 ? "imported" : "skipped-exists",
          filesCopied: copiedCount,
          bytesCopied: copiedBytes,
          targetPath: options.targetStateDir,
        });
        break;
      }

      case "keybindings": {
        const src = NodePath.join(sourceUserdataDir, "keybindings.json");
        const dest = NodePath.join(options.targetStateDir, "keybindings.json");
        if (!NodeFS.existsSync(src)) {
          outcomes.push({ category, status: "skipped-missing", filesCopied: 0, bytesCopied: 0 });
        } else {
          const res = await copyFileSafe(src, dest, overwrite);
          outcomes.push({
            category,
            status: res.copied ? "imported" : "skipped-exists",
            filesCopied: res.copied ? 1 : 0,
            bytesCopied: res.bytes,
            targetPath: dest,
          });
        }
        break;
      }

      case "themes":
      case "attachments":
      case "secrets": {
        const srcDir = NodePath.join(sourceUserdataDir, category);
        const destDir = NodePath.join(options.targetStateDir, category);
        if (!NodeFS.existsSync(srcDir)) {
          outcomes.push({ category, status: "skipped-missing", filesCopied: 0, bytesCopied: 0 });
        } else {
          const res = await copyDirectorySafe(srcDir, destDir, overwrite);
          outcomes.push({
            category,
            status: res.filesCopied > 0 ? "imported" : "skipped-exists",
            filesCopied: res.filesCopied,
            bytesCopied: res.bytesCopied,
            targetPath: destDir,
          });
        }
        break;
      }

      case "stateDb": {
        const srcDb = NodePath.join(sourceUserdataDir, "statev2.sqlite");
        const targetDb = NodePath.join(options.targetStateDir, "statev2.sqlite");
        if (!NodeFS.existsSync(srcDb)) {
          outcomes.push({ category, status: "skipped-missing", filesCopied: 0, bytesCopied: 0 });
          break;
        }
        if (NodeFS.existsSync(targetDb) && !overwrite && !deferLockedStateDb) {
          outcomes.push({
            category,
            status: "skipped-exists",
            filesCopied: 0,
            bytesCopied: 0,
            targetPath: targetDb,
          });
          break;
        }
        if (deferLockedStateDb) {
          const stagedPath = NodePath.join(options.targetStateDir, PENDING_STATE_DB_FILENAME);
          const bytes = await snapshotSqliteReadOnly(srcDb, stagedPath);
          restartRequired = true;
          outcomes.push({
            category,
            status: "staged-for-restart",
            filesCopied: 1,
            bytesCopied: bytes,
            targetPath: stagedPath,
          });
        } else {
          if (NodeFS.existsSync(targetDb)) {
            await NodeFS.promises.copyFile(targetDb, `${targetDb}.pre-import.bak`);
          }
          const bytes = await snapshotSqliteReadOnly(srcDb, targetDb);
          outcomes.push({
            category,
            status: "imported",
            filesCopied: 1,
            bytesCopied: bytes,
            targetPath: targetDb,
          });
        }
        break;
      }

      case "usageDb": {
        const srcDb = NodePath.join(sourceUserdataDir, "usage-estimates.sqlite");
        const targetDb = NodePath.join(options.targetStateDir, "usage-estimates.sqlite");
        if (!NodeFS.existsSync(srcDb)) {
          outcomes.push({ category, status: "skipped-missing", filesCopied: 0, bytesCopied: 0 });
          break;
        }
        if (NodeFS.existsSync(targetDb) && !overwrite && !deferLockedStateDb) {
          outcomes.push({
            category,
            status: "skipped-exists",
            filesCopied: 0,
            bytesCopied: 0,
            targetPath: targetDb,
          });
          break;
        }
        if (deferLockedStateDb) {
          const stagedPath = NodePath.join(options.targetStateDir, PENDING_USAGE_DB_FILENAME);
          const bytes = await snapshotSqliteReadOnly(srcDb, stagedPath);
          restartRequired = true;
          outcomes.push({
            category,
            status: "staged-for-restart",
            filesCopied: 1,
            bytesCopied: bytes,
            targetPath: stagedPath,
          });
        } else {
          if (NodeFS.existsSync(targetDb)) {
            await NodeFS.promises.copyFile(targetDb, `${targetDb}.pre-import.bak`);
          }
          const bytes = await snapshotSqliteReadOnly(srcDb, targetDb);
          outcomes.push({
            category,
            status: "imported",
            filesCopied: 1,
            bytesCopied: bytes,
            targetPath: targetDb,
          });
        }
        break;
      }

      case "providerAuth": {
        const authMeta = inspectProviderAuthReadOnly(sourceUserdataDir);
        if (!authMeta.available) {
          outcomes.push({ category, status: "skipped-missing", filesCopied: 0, bytesCopied: 0 });
          break;
        }
        const targetProvidersDir = NodePath.join(options.targetStateDir, "providers");
        if (isSymbolicLinkSafe(targetProvidersDir)) {
          throw new Error("Target provider auth directory must not be a symbolic link.");
        }
        let filesCopied = 0;
        let bytesCopied = 0;
        for (const entry of authMeta.files) {
          const destPath = NodePath.join(options.targetStateDir, ...entry.relSegments);
          if (isSymbolicLinkSafe(destPath) || isSymbolicLinkSafe(NodePath.dirname(destPath))) {
            continue;
          }
          const res = await copyFileSafe(entry.sourcePath, destPath, overwrite);
          if (res.copied) {
            filesCopied += 1;
            bytesCopied += res.bytes;
          }
        }
        if (filesCopied > 0 && deferLockedStateDb) {
          restartRequired = true;
        }
        outcomes.push({
          category,
          status: filesCopied > 0 ? "imported" : "skipped-exists",
          filesCopied,
          bytesCopied,
          targetPath: targetProvidersDir,
        });
        break;
      }

      case "acpRuntime": {
        const acpMeta = inspectAcpRuntimeReadOnly(resolveLegacyRootDir(options.sourceBaseDir));
        if (!acpMeta.available || !acpMeta.releaseId || !acpMeta.sourceVersionDir) {
          outcomes.push({ category, status: "skipped-missing", filesCopied: 0, bytesCopied: 0 });
          break;
        }
        const targetBaseDir = resolveTargetBaseDir(options.targetStateDir, options.targetBaseDir);
        const targetManagedDir = NodePath.join(
          targetBaseDir,
          "tools",
          "antigravity-acp",
          acpMeta.platformArch,
        );
        if (NodePath.resolve(acpMeta.sourceManagedDir) === NodePath.resolve(targetManagedDir)) {
          throw new Error(
            "Source and target Antigravity ACP runtime directories must be distinct.",
          );
        }
        const targetVersionsDir = NodePath.join(targetManagedDir, "versions");
        const targetVersionDir = NodePath.join(targetVersionsDir, acpMeta.releaseId);
        const targetActivePath = NodePath.join(targetManagedDir, "active.json");
        if (
          isSymbolicLinkSafe(targetManagedDir) ||
          isSymbolicLinkSafe(targetVersionsDir) ||
          isSymbolicLinkSafe(targetVersionDir) ||
          isSymbolicLinkSafe(targetActivePath)
        ) {
          throw new Error("Target Antigravity ACP runtime path must not be a symbolic link.");
        }

        const versionRes = await copyDirectorySafe(
          acpMeta.sourceVersionDir,
          targetVersionDir,
          overwrite,
        );
        const activeRes = await copyFileSafe(
          NodePath.join(acpMeta.sourceManagedDir, "active.json"),
          targetActivePath,
          overwrite,
        );
        const filesCopied = versionRes.filesCopied + (activeRes.copied ? 1 : 0);
        const bytesCopied = versionRes.bytesCopied + activeRes.bytes;
        if (filesCopied > 0 && deferLockedStateDb) {
          // AntigravityInstallation caches active.json on server boot; relaunching activates it cleanly.
          restartRequired = true;
        }
        outcomes.push({
          category,
          status: filesCopied > 0 ? "imported" : "skipped-exists",
          filesCopied,
          bytesCopied,
          targetPath: targetManagedDir,
        });
        break;
      }
    }
  }

  const report: LegacyImportReport = {
    sourceBrand,
    sourceBaseDir: options.sourceBaseDir,
    sourceUserdataDir,
    targetStateDir: options.targetStateDir,
    importedAt: new Date().toISOString(),
    sourceReadOnlyVerified: true,
    restartRequired,
    outcomes,
  };

  const receiptPath = NodePath.join(options.targetStateDir, LEGACY_IMPORT_RECEIPT_FILENAME);
  NodeFS.writeFileSync(receiptPath, JSON.stringify(report, null, 2), "utf8");
  return report;
}

function promotePendingSqliteFile(
  stateDir: string,
  pendingFilename: string,
  targetFilename: string,
): boolean {
  const stagedPath = NodePath.join(stateDir, pendingFilename);
  const targetDb = NodePath.join(stateDir, targetFilename);
  // Sweep orphaned vacuum-tmp artifacts left by an interrupted or locked live import.
  for (const staleTmp of [`${targetDb}.vacuum-tmp`, `${stagedPath}.vacuum-tmp`]) {
    if (NodeFS.existsSync(staleTmp)) {
      NodeFS.rmSync(staleTmp, { force: true });
    }
  }
  if (!NodeFS.existsSync(stagedPath)) return false;
  if (NodeFS.existsSync(targetDb)) {
    NodeFS.copyFileSync(targetDb, `${targetDb}.pre-import.bak`);
    for (const suffix of ["-wal", "-shm"]) {
      const sidecar = `${targetDb}${suffix}`;
      if (NodeFS.existsSync(sidecar)) {
        NodeFS.rmSync(sidecar, { force: true });
      }
    }
  }
  NodeFS.renameSync(stagedPath, targetDb);
  return true;
}

/**
 * Promotes staged `statev2.sqlite.pending-import` and `usage-estimates.sqlite.pending-import`
 * snapshots before CoByte opens its SQLite databases.
 */
export function applyPendingStateDbImportIfPresent(stateDir: string): boolean {
  const promotedState = promotePendingSqliteFile(
    stateDir,
    PENDING_STATE_DB_FILENAME,
    "statev2.sqlite",
  );
  const promotedUsage = promotePendingSqliteFile(
    stateDir,
    PENDING_USAGE_DB_FILENAME,
    "usage-estimates.sqlite",
  );
  return promotedState || promotedUsage;
}
