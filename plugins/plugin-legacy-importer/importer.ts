// @effect-diagnostics nodeBuiltinImport:off -- Read-only legacy importer inspects filesystem paths and snapshots SQLite via node:sqlite.
// @effect-diagnostics globalDate:off -- Import receipts stamp wall-clock ISO timestamps.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeWorkerThreads from "node:worker_threads";

import type {
  LegacySourceBrand,
  LegacyCategorySummary,
  LegacySourceScanResult,
  LegacyImportOptions,
  LegacyImportedCategoryOutcome,
  LegacyImportReport,
} from "../../packages/plugin-sdk/src/legacyImporter.ts";
import { resolveLegacyReadOnlyImportCandidates } from "../../packages/shared/src/cobytePaths.ts";
import {
  TUNNEL_META_FILENAME,
  acquireKernelExclusiveFileLock,
  fsyncParentDirPosix,
  generatePosixLauncherScript,
  generateWindowsLauncherScript,
  isLegacyT3EnvironmentHealthUrl,
  parseLegacyTunnelLauncherDefaults,
  upgradeLegacyTunnelHealthUrl,
  validateTunnelSshTarget,
} from "../../packages/shared/src/externalTunnelLauncher.ts";

/** Infers legacy source brand from the resolved root folder name (handling optional trailing userdata/). */
export function inferLegacySourceBrand(baseDir: string): LegacySourceBrand {
  const rootName = NodePath.basename(resolveLegacyRootDir(baseDir)).toLowerCase();
  if (rootName === ".bytedock") return "bytedock";
  if (rootName === ".t3-plus") return "t3-plus";
  if (rootName === ".t3") return "t3";
  return "custom";
}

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

const SETTINGS_FILES = ["settings.json", "client-settings.json", "desktop-settings.json"] as const;
const PENDING_STATE_DB_FILENAME = "statev2.sqlite.pending-import";
const PENDING_USAGE_DB_FILENAME = "usage-estimates.sqlite.pending-import";
const LEGACY_IMPORT_RECEIPT_FILENAME = "legacy-import-receipt.json";
const ACP_RELEASE_ID_PATTERN = /^[a-f0-9]{64}$/u;
const ANTIGRAVITY_TOKEN_FILENAMES = ["antigravity-oauth-token", "acp_token.json"] as const;
const ANTIGRAVITY_PROFILE_METADATA_FILES = [
  "settings.json",
  "installation_id",
  "jetski_state.pbtxt",
] as const;
const ANTIGRAVITY_PROFILE_ROOT_FILES = ["t3-runtime-modes.json"] as const;
const ANTIGRAVITY_SESSION_SUBDIRS = ["conversations", "brain"] as const;
const ANTIGRAVITY_SESSION_DB_FILENAME = "conversation_summaries.db";
const ANTIGRAVITY_SESSION_EXTRA_FILES = ["jetbox_summaries_proto.pb"] as const;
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

interface SupplementarySourceRef {
  readonly brand: LegacySourceBrand;
  readonly baseDir: string;
  readonly userdataDir: string;
}

function legacyBrandDisplayName(brand: LegacySourceBrand): string {
  switch (brand) {
    case "bytedock":
      return "ByteDock";
    case "t3-plus":
      return "T3 Code Plus";
    case "t3":
      return "T3 Code";
    case "custom":
      return "custom source";
  }
}

/**
 * Resolves sibling read-only legacy sources for supplementing Antigravity profiles whose token
 * is absent in the primary source. Uses the parent of the primary legacy root so isolated test
 * directories never touch the real user home.
 */
function resolveSupplementarySources(
  primaryBaseDir: string,
  explicitDirs?: ReadonlyArray<string>,
): ReadonlyArray<SupplementarySourceRef> {
  const primaryRoot = resolveLegacyRootDir(primaryBaseDir);
  const primaryUserdata = NodePath.resolve(resolveUserdataDir(primaryBaseDir));
  const candidates: Array<{ readonly baseDir: string; readonly brand: LegacySourceBrand }> = [];

  if (explicitDirs !== undefined) {
    for (const dir of explicitDirs) {
      const trimmed = dir.trim();
      if (!trimmed) continue;
      candidates.push({ baseDir: trimmed, brand: inferLegacySourceBrand(trimmed) });
    }
  } else if (inferLegacySourceBrand(primaryBaseDir) !== "custom") {
    const parentHome = NodePath.dirname(primaryRoot);
    for (const candidate of resolveLegacyReadOnlyImportCandidates(parentHome, NodePath.join)) {
      candidates.push({ baseDir: candidate.baseDir, brand: candidate.sourceBrand });
    }
  }

  const seen = new Set<string>([primaryUserdata.toLowerCase()]);
  const result: Array<SupplementarySourceRef> = [];
  for (const candidate of candidates) {
    if (!NodeFS.existsSync(candidate.baseDir) || isSymbolicLinkSafe(candidate.baseDir)) continue;
    const userdataDir = NodePath.resolve(resolveUserdataDir(candidate.baseDir));
    const key = userdataDir.toLowerCase();
    if (seen.has(key) || !NodeFS.existsSync(userdataDir) || isSymbolicLinkSafe(userdataDir)) {
      continue;
    }
    seen.add(key);
    result.push({
      brand: candidate.brand,
      baseDir: candidate.baseDir,
      userdataDir,
    });
  }
  return result;
}

function readSafeFileStat(filePath: string): NodeFS.Stats | null {
  if (!NodeFS.existsSync(filePath) || isSymbolicLinkSafe(filePath)) return null;
  try {
    const stat = NodeFS.statSync(filePath);
    return stat.isFile() ? stat : null;
  } catch {
    return null;
  }
}

function readSafeDirExists(dirPath: string): boolean {
  if (!NodeFS.existsSync(dirPath) || isSymbolicLinkSafe(dirPath)) return false;
  try {
    return NodeFS.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function hasAntigravityTokenFile(acpDir: string): boolean {
  return ANTIGRAVITY_TOKEN_FILENAMES.some(
    (filename) => readSafeFileStat(NodePath.join(acpDir, filename)) !== null,
  );
}

/** Collects Antigravity profile hashes present on disk or declared in settings.json. */
function collectExpectedAntigravityProfileHashes(userdataDir: string): ReadonlyArray<string> {
  const hashes = new Set<string>();
  const antigravityRoot = NodePath.join(userdataDir, "providers", "antigravity");
  if (readSafeDirExists(antigravityRoot)) {
    try {
      for (const entry of NodeFS.readdirSync(antigravityRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        hashes.add(entry.name);
      }
    } catch {
      // Ignore unreadable directory during read-only scan.
    }
  }

  const settingsPath = NodePath.join(userdataDir, "settings.json");
  if (readSafeFileStat(settingsPath) !== null) {
    try {
      const parsed = JSON.parse(NodeFS.readFileSync(settingsPath, "utf8")) as {
        readonly providerInstances?: Readonly<Record<string, { readonly driver?: unknown }>>;
      };
      if (parsed.providerInstances && typeof parsed.providerInstances === "object") {
        for (const [instanceId, cfg] of Object.entries(parsed.providerInstances)) {
          if (cfg?.driver === "antigravity" && instanceId.trim().length > 0) {
            const hash = NodeCrypto.createHash("sha256").update(instanceId).digest("hex");
            hashes.add(hash);
          }
        }
      }
    } catch {
      // Malformed settings.json should not break read-only scanning.
    }
  }

  return [...hashes].sort();
}

interface ProviderAuthFileEntry {
  readonly relSegments: ReadonlyArray<string>;
  readonly sourcePath: string;
  readonly bytes: number;
}

interface ProviderAuthScanResult {
  readonly available: boolean;
  readonly antigravityAccounts: number;
  readonly supplementedAntigravityAccounts: number;
  readonly supplementedFromBrands: ReadonlyArray<LegacySourceBrand>;
  readonly codexAccounts: number;
  readonly files: ReadonlyArray<ProviderAuthFileEntry>;
  readonly fileCount: number;
  readonly totalBytes: number;
}

/**
 * Inspects `<userdata>/providers/` read-only for auth/metadata files, and supplements any
 * Antigravity profile missing a token from sibling legacy sources without overwriting primary tokens.
 */
function inspectProviderAuthReadOnly(
  userdataDir: string,
  supplementarySources: ReadonlyArray<SupplementarySourceRef> = [],
): ProviderAuthScanResult {
  const files: Array<ProviderAuthFileEntry> = [];
  let antigravityAccounts = 0;
  let supplementedAntigravityAccounts = 0;
  const supplementedBrands = new Set<LegacySourceBrand>();
  let codexAccounts = 0;

  const antigravityRoot = NodePath.join(userdataDir, "providers", "antigravity");
  const expectedHashes = collectExpectedAntigravityProfileHashes(userdataDir);

  for (const profileHash of expectedHashes) {
    const primaryProfileDir = NodePath.join(antigravityRoot, profileHash);
    const primaryAcpDir = NodePath.join(primaryProfileDir, "antigravity-acp");
    const primaryHasToken =
      readSafeDirExists(primaryAcpDir) && hasAntigravityTokenFile(primaryAcpDir);

    let tokenSource: { readonly profileDir: string; readonly acpDir: string } | null = null;
    let supplementedBrand: LegacySourceBrand | null = null;

    if (primaryHasToken) {
      tokenSource = { profileDir: primaryProfileDir, acpDir: primaryAcpDir };
    } else {
      for (const sup of supplementarySources) {
        const supProfileDir = NodePath.join(
          sup.userdataDir,
          "providers",
          "antigravity",
          profileHash,
        );
        const supAcpDir = NodePath.join(supProfileDir, "antigravity-acp");
        if (readSafeDirExists(supAcpDir) && hasAntigravityTokenFile(supAcpDir)) {
          tokenSource = { profileDir: supProfileDir, acpDir: supAcpDir };
          supplementedBrand = sup.brand;
          break;
        }
      }
    }

    if (!tokenSource) continue;

    let accountHasFiles = false;
    for (const filename of ANTIGRAVITY_TOKEN_FILENAMES) {
      const candidate = NodePath.join(tokenSource.acpDir, filename);
      const stat = readSafeFileStat(candidate);
      if (!stat) continue;
      files.push({
        relSegments: ["providers", "antigravity", profileHash, "antigravity-acp", filename],
        sourcePath: candidate,
        bytes: stat.size,
      });
      accountHasFiles = true;
    }

    for (const filename of ANTIGRAVITY_PROFILE_METADATA_FILES) {
      const primaryCandidate = NodePath.join(primaryAcpDir, filename);
      const fallbackCandidate = NodePath.join(tokenSource.acpDir, filename);
      const primaryStat = readSafeFileStat(primaryCandidate);
      const stat = primaryStat ?? readSafeFileStat(fallbackCandidate);
      const chosenPath = primaryStat ? primaryCandidate : fallbackCandidate;
      if (!stat) continue;
      files.push({
        relSegments: ["providers", "antigravity", profileHash, "antigravity-acp", filename],
        sourcePath: chosenPath,
        bytes: stat.size,
      });
      accountHasFiles = true;
    }

    for (const filename of ANTIGRAVITY_PROFILE_ROOT_FILES) {
      const primaryCandidate = NodePath.join(primaryProfileDir, filename);
      const fallbackCandidate = NodePath.join(tokenSource.profileDir, filename);
      const primaryStat = readSafeFileStat(primaryCandidate);
      const stat = primaryStat ?? readSafeFileStat(fallbackCandidate);
      const chosenPath = primaryStat ? primaryCandidate : fallbackCandidate;
      if (!stat) continue;
      files.push({
        relSegments: ["providers", "antigravity", profileHash, filename],
        sourcePath: chosenPath,
        bytes: stat.size,
      });
      accountHasFiles = true;
    }

    if (accountHasFiles) {
      antigravityAccounts += 1;
      if (supplementedBrand !== null) {
        supplementedAntigravityAccounts += 1;
        supplementedBrands.add(supplementedBrand);
      }
    }
  }

  const codexRoot = NodePath.join(userdataDir, "providers", "codex");
  if (readSafeDirExists(codexRoot)) {
    let instanceEntries: ReadonlyArray<NodeFS.Dirent> = [];
    try {
      instanceEntries = NodeFS.readdirSync(codexRoot, { withFileTypes: true });
    } catch {
      instanceEntries = [];
    }
    for (const instanceEntry of instanceEntries) {
      if (!instanceEntry.isDirectory() || instanceEntry.isSymbolicLink()) continue;
      const shadowDir = NodePath.join(codexRoot, instanceEntry.name, "shadow");
      if (!readSafeDirExists(shadowDir)) continue;
      const authFile = NodePath.join(shadowDir, CODEX_SHADOW_AUTH_FILENAME);
      const stat = readSafeFileStat(authFile);
      if (!stat) continue;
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
    }
  }

  const totalBytes = files.reduce((acc, entry) => acc + entry.bytes, 0);
  return {
    available: files.length > 0,
    antigravityAccounts,
    supplementedAntigravityAccounts,
    supplementedFromBrands: [...supplementedBrands],
    codexAccounts,
    files,
    fileCount: files.length,
    totalBytes,
  };
}

function formatProviderAuthDetail(meta: ProviderAuthScanResult): string {
  const parts: Array<string> = [];
  if (meta.antigravityAccounts > 0) {
    const base = `${meta.antigravityAccounts} Antigravity ${meta.antigravityAccounts === 1 ? "account" : "accounts"}`;
    if (meta.supplementedAntigravityAccounts > 0) {
      const fromLabels = meta.supplementedFromBrands.map(legacyBrandDisplayName).join("/");
      parts.push(
        `${base} (${meta.supplementedAntigravityAccounts} supplemented from ${fromLabels})`,
      );
    } else {
      parts.push(base);
    }
  }
  if (meta.codexAccounts > 0) {
    parts.push(`${meta.codexAccounts} Codex ${meta.codexAccounts === 1 ? "account" : "accounts"}`);
  }
  return parts.length > 0 ? parts.join(" · ") : "Antigravity / Codex account sign-in tokens";
}

interface AntigravitySessionProfileEntry {
  readonly profileHash: string;
  readonly sourceAcpDir: string;
  readonly hasConversations: boolean;
  readonly hasBrain: boolean;
  readonly hasSummaryDb: boolean;
  readonly extraFiles: ReadonlyArray<string>;
  readonly fileCount: number;
  readonly totalBytes: number;
}

interface AntigravitySessionsScanResult {
  readonly available: boolean;
  readonly profileCount: number;
  readonly profiles: ReadonlyArray<AntigravitySessionProfileEntry>;
  readonly fileCount: number;
  readonly totalBytes: number;
}

/**
 * Inspects native Antigravity session continuation directories (`conversations/`, `brain/`,
 * `conversation_summaries.db`, `jetbox_summaries_proto.pb`) strictly read-only.
 */
function inspectAntigravitySessionsReadOnly(userdataDir: string): AntigravitySessionsScanResult {
  const antigravityRoot = NodePath.join(userdataDir, "providers", "antigravity");
  if (!readSafeDirExists(antigravityRoot)) {
    return { available: false, profileCount: 0, profiles: [], fileCount: 0, totalBytes: 0 };
  }

  let profileEntries: ReadonlyArray<NodeFS.Dirent> = [];
  try {
    profileEntries = NodeFS.readdirSync(antigravityRoot, { withFileTypes: true });
  } catch {
    profileEntries = [];
  }

  const profiles: Array<AntigravitySessionProfileEntry> = [];
  let totalFiles = 0;
  let totalBytes = 0;

  for (const profileEntry of profileEntries) {
    if (!profileEntry.isDirectory() || profileEntry.isSymbolicLink()) continue;
    const acpDir = NodePath.join(antigravityRoot, profileEntry.name, "antigravity-acp");
    if (!readSafeDirExists(acpDir)) continue;

    let profileFiles = 0;
    let profileBytes = 0;
    let hasConversations = false;
    let hasBrain = false;

    for (const subDirName of ANTIGRAVITY_SESSION_SUBDIRS) {
      const subDirPath = NodePath.join(acpDir, subDirName);
      if (!readSafeDirExists(subDirPath)) continue;
      const stat = measurePathStats(subDirPath);
      if (stat.fileCount > 0) {
        if (subDirName === "conversations") hasConversations = true;
        if (subDirName === "brain") hasBrain = true;
        profileFiles += stat.fileCount;
        profileBytes += stat.totalBytes;
      }
    }

    const summaryDbStat = readSafeFileStat(NodePath.join(acpDir, ANTIGRAVITY_SESSION_DB_FILENAME));
    const hasSummaryDb = summaryDbStat !== null;
    if (summaryDbStat) {
      profileFiles += 1;
      profileBytes += summaryDbStat.size;
    }

    const extraFiles: Array<string> = [];
    for (const filename of ANTIGRAVITY_SESSION_EXTRA_FILES) {
      const stat = readSafeFileStat(NodePath.join(acpDir, filename));
      if (!stat) continue;
      extraFiles.push(filename);
      profileFiles += 1;
      profileBytes += stat.size;
    }

    if (profileFiles > 0) {
      profiles.push({
        profileHash: profileEntry.name,
        sourceAcpDir: acpDir,
        hasConversations,
        hasBrain,
        hasSummaryDb,
        extraFiles,
        fileCount: profileFiles,
        totalBytes: profileBytes,
      });
      totalFiles += profileFiles;
      totalBytes += profileBytes;
    }
  }

  return {
    available: profiles.length > 0,
    profileCount: profiles.length,
    profiles,
    fileCount: totalFiles,
    totalBytes,
  };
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
      if (entry.isSymbolicLink()) continue;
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
  readonly supplementarySourceDirs?: ReadonlyArray<string> | undefined;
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
  const supplementarySources = resolveSupplementarySources(
    input.baseDir,
    input.supplementarySourceDirs,
  );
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
  const providerAuthMeta = inspectProviderAuthReadOnly(userdataDir, supplementarySources);
  const acpMeta = inspectAcpRuntimeReadOnly(resolveLegacyRootDir(input.baseDir));
  const antigravitySessionsMeta = inspectAntigravitySessionsReadOnly(userdataDir);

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
    {
      category: "antigravitySessions",
      available: antigravitySessionsMeta.available,
      fileCount: antigravitySessionsMeta.fileCount,
      totalBytes: antigravitySessionsMeta.totalBytes,
      detail: antigravitySessionsMeta.available
        ? `${antigravitySessionsMeta.profileCount} Antigravity ${antigravitySessionsMeta.profileCount === 1 ? "profile" : "profiles"} (conversations + brain)`
        : "Antigravity conversations/ & brain/",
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
      acpMeta.available ||
      antigravitySessionsMeta.available,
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

interface SafeTargetWriteGuard {
  readonly targetRootDir: string;
  readonly sourceRootDir?: string;
}

const IMPORTER_FORBIDDEN_LEGACY_NAMES = [".t3", ".t3-plus", ".bytedock"] as const;

function resolveLongestExistingRealpath(inputPath: string): string {
  const resolved = NodePath.resolve(inputPath);
  const trailing: string[] = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = NodeFS.realpathSync(cursor);
      return trailing.length > 0 ? NodePath.join(real, ...trailing.reverse()) : real;
    } catch {
      const parent = NodePath.dirname(cursor);
      if (parent === cursor) return resolved;
      trailing.push(NodePath.basename(cursor));
      cursor = parent;
    }
  }
}

function isLexicallyInsideLegacyRoot(candidatePath: string, sourceRootDir?: string): boolean {
  const homeDir = NodeOS.homedir();
  const lexical = NodePath.resolve(candidatePath);
  const resolvedHome = NodePath.resolve(homeDir);
  for (const name of IMPORTER_FORBIDDEN_LEGACY_NAMES) {
    if (isPathWithinDir(lexical, NodePath.join(resolvedHome, name))) {
      return true;
    }
  }
  if (sourceRootDir && isPathWithinDir(lexical, NodePath.resolve(sourceRootDir))) {
    return true;
  }
  return false;
}

function isInsideLegacyRoot(candidatePath: string, sourceRootDir?: string): boolean {
  // Lexical-first check BEFORE calling realpathSync.
  if (isLexicallyInsideLegacyRoot(candidatePath, sourceRootDir)) {
    return true;
  }
  const homeDir = NodeOS.homedir();
  const homeBases = new Set<string>([NodePath.resolve(homeDir)]);
  try {
    homeBases.add(NodeFS.realpathSync(homeDir));
  } catch {
    // ignore missing homedir
  }
  const forbiddenRoots: string[] = [];
  for (const base of homeBases) {
    for (const name of IMPORTER_FORBIDDEN_LEGACY_NAMES) {
      const leg = NodePath.join(base, name);
      forbiddenRoots.push(leg);
      try {
        forbiddenRoots.push(NodeFS.realpathSync(leg));
      } catch {
        // ignore missing legacy dir
      }
    }
  }
  if (sourceRootDir) {
    forbiddenRoots.push(NodePath.resolve(sourceRootDir));
    try {
      forbiddenRoots.push(NodeFS.realpathSync(sourceRootDir));
    } catch {
      // ignore
    }
  }
  const real = resolveLongestExistingRealpath(NodePath.resolve(candidatePath));
  return forbiddenRoots.some((root) => isPathWithinDir(real, root));
}

function assertNoReparsePointAncestors(candidatePath: string, sourceRootDir?: string): void {
  const resolved = NodePath.resolve(candidatePath);
  if (isInsideLegacyRoot(resolved, sourceRootDir)) {
    throw new Error(`Refusing to write inside legacy profile directory: ${resolved}`);
  }
  const parsed = NodePath.parse(resolved);
  const rootPrefix = parsed.root;
  const remainder = resolved.slice(rootPrefix.length);
  const parts = remainder.split(/[\\/]+/).filter((s) => s.length > 0 && s !== ".");
  // oxlint-disable-next-line cobyte/no-global-process-runtime -- synchronous importer runs outside Effect context
  const isDarwin = NodeOS.platform() === "darwin";
  let cursor = rootPrefix;
  for (let i = 0; i < parts.length; i += 1) {
    cursor = NodePath.join(cursor, parts[i]!);
    if (isDarwin && i === 0 && (parts[0] === "var" || parts[0] === "tmp" || parts[0] === "etc")) {
      continue;
    }
    try {
      const st = NodeFS.lstatSync(cursor);
      if (st.isSymbolicLink()) {
        throw new Error(
          `Refusing to write through symbolic link or directory junction ancestor: ${cursor}`,
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        throw error;
      }
      break;
    }
  }
}

/**
 * Walks every existing ancestor and target path component using `lstatSync` + `realpathSync`
 * and aborts before any mkdir or write if any component/target is a symlink/NTFS junction,
 * escapes `realpathSync(targetRootDir)`, or enters a legacy root (`~/.t3`, `~/.t3-plus`, `~/.bytedock`).
 */
function assertSafeTargetWritePath(targetPath: string, guard: SafeTargetWriteGuard): void {
  const resolvedRoot = NodePath.resolve(guard.targetRootDir);
  assertNoReparsePointAncestors(resolvedRoot, guard.sourceRootDir);
  if (isSymbolicLinkSafe(resolvedRoot)) {
    throw new Error(
      `Refusing to write into symbolic link or directory junction root: ${resolvedRoot}`,
    );
  }
  const realRoot = resolveLongestExistingRealpath(resolvedRoot);
  if (isInsideLegacyRoot(realRoot, guard.sourceRootDir)) {
    throw new Error(`Refusing to write inside legacy profile directory: ${realRoot}`);
  }

  const resolvedTarget = NodePath.resolve(targetPath);
  if (!isPathWithinDir(resolvedTarget, resolvedRoot)) {
    throw new Error(
      `Refusing to write outside target profile root (${resolvedRoot}): ${resolvedTarget}`,
    );
  }

  const rel = NodePath.relative(resolvedRoot, resolvedTarget);
  const segments = rel.split(/[\\/]+/).filter((s) => s.length > 0 && s !== ".");
  let cursor = resolvedRoot;
  for (const segment of segments) {
    cursor = NodePath.join(cursor, segment);
    try {
      const st = NodeFS.lstatSync(cursor);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to write through symbolic link or directory junction: ${cursor}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        throw error;
      }
      break;
    }
  }

  const realTarget = resolveLongestExistingRealpath(resolvedTarget);
  if (!isPathWithinDir(realTarget, realRoot)) {
    throw new Error(
      `Target path escapes real target profile root (${realRoot}): ${resolvedTarget} -> ${realTarget}`,
    );
  }
  if (isInsideLegacyRoot(realTarget, guard.sourceRootDir)) {
    throw new Error(
      `Refusing to write into legacy profile path: ${resolvedTarget} -> ${realTarget}`,
    );
  }
}

async function publishStagedFileNonOverwriting(tmpDest: string, dest: string): Promise<boolean> {
  try {
    await NodeFS.promises.link(tmpDest, dest);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EEXIST") {
      return false;
    }
    try {
      await NodeFS.promises.copyFile(tmpDest, dest, NodeFS.constants.COPYFILE_EXCL);
      return true;
    } catch (copyErr) {
      if ((copyErr as NodeJS.ErrnoException | undefined)?.code === "EEXIST") {
        return false;
      }
      throw copyErr;
    }
  }
}

async function copyFileSafe(
  src: string,
  dest: string,
  overwrite: boolean,
  guard?: SafeTargetWriteGuard,
): Promise<{ readonly copied: boolean; readonly bytes: number }> {
  if (!NodeFS.existsSync(src)) return { copied: false, bytes: 0 };
  if (guard) {
    assertSafeTargetWritePath(dest, guard);
  }
  if (NodeFS.existsSync(dest) && !overwrite) {
    return { copied: false, bytes: 0 };
  }
  const tmpDest = `${dest}.cobyte-import-tmp`;
  const bakDest = `${dest}.pre-import.bak`;
  if (guard) {
    assertSafeTargetWritePath(tmpDest, guard);
    if (overwrite) {
      assertSafeTargetWritePath(bakDest, guard);
    }
  }
  await NodeFS.promises.mkdir(NodePath.dirname(dest), { recursive: true });
  if (NodeFS.existsSync(dest) && overwrite) {
    await NodeFS.promises.copyFile(dest, bakDest);
  }
  await NodeFS.promises.copyFile(src, tmpDest);
  try {
    if (!overwrite) {
      const published = await publishStagedFileNonOverwriting(tmpDest, dest);
      if (!published) {
        return { copied: false, bytes: 0 };
      }
      fsyncParentDirPosix(dest);
    } else {
      await NodeFS.promises.rename(tmpDest, dest);
      fsyncParentDirPosix(dest);
    }
  } finally {
    await NodeFS.promises.rm(tmpDest, { force: true }).catch(() => {});
  }
  return { copied: true, bytes: NodeFS.statSync(dest).size };
}

async function copyDirectorySafe(
  srcDir: string,
  destDir: string,
  overwrite: boolean,
  guard?: SafeTargetWriteGuard,
): Promise<{ readonly filesCopied: number; readonly bytesCopied: number }> {
  if (!NodeFS.existsSync(srcDir)) return { filesCopied: 0, bytesCopied: 0 };
  if (guard) {
    assertSafeTargetWritePath(destDir, guard);
  }
  let filesCopied = 0;
  let bytesCopied = 0;

  const walk = async (currentSrc: string, currentDest: string): Promise<void> => {
    if (guard) {
      assertSafeTargetWritePath(currentDest, guard);
    }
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
        const res = await copyFileSafe(srcPath, destPath, overwrite, guard);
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
const snapshotBatchWorkerSource = `
const { workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
for (const item of workerData.items) {
  const db = new DatabaseSync(item.sourceDbPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.prepare("VACUUM INTO ?").run(item.tmpPath);
  } finally {
    db.close();
  }
}
`;

const SQLITE_HEADER_MAGIC = Buffer.from("SQLite format 3\0", "ascii");

function isSqliteDatabaseFile(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = NodeFS.openSync(filePath, "r");
    const header = Buffer.alloc(16);
    const bytesRead = NodeFS.readSync(fd, header, 0, 16, 0);
    return bytesRead === 16 && header.equals(SQLITE_HEADER_MAGIC);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // Ignore close error on read-only descriptor.
      }
    }
  }
}

/** Publishes consistent, compact snapshots of one or more SQLite sources, folding WAL pages in one worker. */
async function snapshotSqliteBatchReadOnly(
  pairs: ReadonlyArray<{ readonly sourceDbPath: string; readonly destinationPath: string }>,
): Promise<{ readonly filesCopied: number; readonly bytesCopied: number }> {
  if (pairs.length === 0) return { filesCopied: 0, bytesCopied: 0 };
  const items = pairs.map((pair) => {
    NodeFS.mkdirSync(NodePath.dirname(pair.destinationPath), { recursive: true });
    const tmpPath = `${pair.destinationPath}.vacuum-tmp`;
    if (NodeFS.existsSync(tmpPath)) {
      NodeFS.rmSync(tmpPath, { force: true });
    }
    return { ...pair, tmpPath };
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const worker = new NodeWorkerThreads.Worker(snapshotBatchWorkerSource, {
        eval: true,
        workerData: { items },
      });
      worker.once("error", reject);
      worker.once("exit", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`Legacy SQLite snapshot worker exited with code ${code}.`));
      });
    });
    let bytesCopied = 0;
    for (const item of items) {
      await NodeFS.promises.rename(item.tmpPath, item.destinationPath);
      bytesCopied += NodeFS.statSync(item.destinationPath).size;
    }
    return { filesCopied: items.length, bytesCopied };
  } finally {
    for (const item of items) {
      await NodeFS.promises.rm(item.tmpPath, { force: true });
    }
  }
}

/** Publishes a consistent, compact snapshot of the source, including committed WAL pages. */
async function snapshotSqliteReadOnly(
  sourceDbPath: string,
  destinationPath: string,
): Promise<number> {
  const res = await snapshotSqliteBatchReadOnly([{ sourceDbPath, destinationPath }]);
  return res.bytesCopied;
}

const activeImportTargets = new Set<string>();

export type LegacyImportFailureStage =
  | "before_settings_stage"
  | "before_asset_stage"
  | "before_asset_commit"
  | "mid_asset_commit"
  | "before_settings_publish";

type LegacyImportRunOptions = LegacyImportOptions & {
  readonly beforeSettingsPublish?: (settingsPath: string) => void;
  readonly failureInjection?: (stage: LegacyImportFailureStage, detail?: string) => void;
};

const DERIVED_TUNNEL_LOG_FILENAMES = [
  "cobyte-tunnel.log",
  "t3-tunnel.log",
  "hysteria.log",
  "hysteria.err.log",
  "frpc.log",
  "frpc.err.log",
  "ssh-fwd.log",
  "ssh-fwd.err.log",
] as const;

const IMPORT_LOCK_FILENAME = ".import.lock";
const TUNNEL_IMPORT_PENDING_JOURNAL_FILENAME = ".tunnel-import-pending.json";

/**
 * Executes a non-destructive read-only import from ByteDock, T3 Code Plus, or T3 Code into `~/.cobyte/userdata`.
 * Resolves after the receipt is written. Only one import may own a target's staging files at a time.
 */
export async function runLegacyReadOnlyImport(
  options: LegacyImportRunOptions,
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

function isPathWithinDir(candidatePath: string, rootDir: string): boolean {
  const expanded = candidatePath.trim();
  if (!expanded) return false;
  const resolvedCandidate = NodePath.resolve(expanded).toLowerCase();
  const resolvedRoot = NodePath.resolve(rootDir).toLowerCase();
  const sep = NodePath.sep.toLowerCase();
  return (
    resolvedCandidate === resolvedRoot ||
    resolvedCandidate.startsWith(
      resolvedRoot.endsWith(sep) ? resolvedRoot : `${resolvedRoot}${sep}`,
    )
  );
}

function expandTildePath(inputPath: string): string {
  const trimmed = inputPath.trim();
  if (!trimmed) return "";
  if (trimmed === "~") return NodeOS.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return NodePath.join(NodeOS.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function sanitizeLegacySettingsForTunnelConflict(rawText: string, sourceRootDir: string): string {
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return rawText;
    }
    const obj = parsed as Record<string, unknown>;
    const ext = obj.externalTunnel;
    if (typeof ext === "object" && ext !== null && !Array.isArray(ext)) {
      const extObj = ext as Record<string, unknown>;
      const entryPath =
        typeof extObj.entryPath === "string" ? expandTildePath(extObj.entryPath) : "";
      const logPath = typeof extObj.logPath === "string" ? expandTildePath(extObj.logPath) : "";
      const hasLegacyPath =
        (entryPath.length > 0 && isInsideLegacyRoot(entryPath, sourceRootDir)) ||
        (logPath.length > 0 && isInsideLegacyRoot(logPath, sourceRootDir));
      if (hasLegacyPath) {
        delete obj.externalTunnel;
        return JSON.stringify(obj, null, 2);
      }
    }
    return rawText;
  } catch {
    return rawText;
  }
}

function hasNonEmptyTunnelTarget(targetTunnelDir: string): boolean {
  try {
    const st = NodeFS.lstatSync(targetTunnelDir);
    if (st.isSymbolicLink()) return true;
    if (!st.isDirectory()) return true;
    return NodeFS.readdirSync(targetTunnelDir).length > 0;
  } catch {
    return false;
  }
}

function preflightValidateCopyDestinations(
  srcDir: string,
  destDir: string,
  guard: SafeTargetWriteGuard,
): void {
  assertSafeTargetWritePath(destDir, guard);
  if (!readSafeDirExists(srcDir)) return;
  for (const entry of NodeFS.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    if (LEGACY_IMPORT_DENYLIST.has(entry.name)) continue;
    if (entry.name.toLowerCase().includes("clerk")) continue;
    const srcPath = NodePath.join(srcDir, entry.name);
    const destPath = NodePath.join(destDir, entry.name);
    assertSafeTargetWritePath(destPath, guard);
    if (entry.isDirectory()) {
      preflightValidateCopyDestinations(srcPath, destPath, guard);
    }
  }
}

/**
 * Pre-validates ALL settings & derived tunnel target segments BEFORE the first `mkdirSync` so
 * any symlink/NTFS junction (including lower derived `tunnel/config` paths) rejects with 0 target dirs created.
 */
function preflightValidateSettingsAndTunnelTargets(input: {
  readonly sourceRootDir: string;
  readonly targetBaseDir: string;
  readonly targetStateDir: string;
}): {
  readonly settingsGuard: SafeTargetWriteGuard;
  readonly tunnelGuard: SafeTargetWriteGuard;
} {
  const targetTunnelDir = NodePath.join(input.targetBaseDir, "tunnel");
  const settingsGuard: SafeTargetWriteGuard = {
    targetRootDir: isPathWithinDir(input.targetStateDir, input.targetBaseDir)
      ? input.targetBaseDir
      : input.targetStateDir,
    sourceRootDir: input.sourceRootDir,
  };
  const tunnelGuard: SafeTargetWriteGuard = {
    targetRootDir: input.targetBaseDir,
    sourceRootDir: input.sourceRootDir,
  };

  assertSafeTargetWritePath(input.targetBaseDir, tunnelGuard);
  assertSafeTargetWritePath(input.targetStateDir, settingsGuard);
  for (const filename of SETTINGS_FILES) {
    const dest = NodePath.join(input.targetStateDir, filename);
    assertSafeTargetWritePath(dest, settingsGuard);
    assertSafeTargetWritePath(`${dest}.cobyte-import-tmp`, settingsGuard);
  }
  assertSafeTargetWritePath(
    NodePath.join(input.targetStateDir, "settings.json.pre-import.bak"),
    settingsGuard,
  );
  assertSafeTargetWritePath(
    NodePath.join(input.targetStateDir, IMPORT_LOCK_FILENAME),
    settingsGuard,
  );
  assertSafeTargetWritePath(
    NodePath.join(input.targetStateDir, TUNNEL_IMPORT_PENDING_JOURNAL_FILENAME),
    settingsGuard,
  );
  assertSafeTargetWritePath(
    NodePath.join(input.targetStateDir, `${TUNNEL_IMPORT_PENDING_JOURNAL_FILENAME}.tmp`),
    settingsGuard,
  );
  assertSafeTargetWritePath(targetTunnelDir, tunnelGuard);
  assertSafeTargetWritePath(NodePath.join(targetTunnelDir, "bin"), tunnelGuard);
  assertSafeTargetWritePath(NodePath.join(targetTunnelDir, "config"), tunnelGuard);
  assertSafeTargetWritePath(NodePath.join(targetTunnelDir, "logs"), tunnelGuard);
  for (const logFile of DERIVED_TUNNEL_LOG_FILENAMES) {
    assertSafeTargetWritePath(NodePath.join(targetTunnelDir, "logs", logFile), tunnelGuard);
  }
  assertSafeTargetWritePath(NodePath.join(targetTunnelDir, "cobyte-tunnel.ps1"), tunnelGuard);
  assertSafeTargetWritePath(NodePath.join(targetTunnelDir, "cobyte-tunnel.cmd"), tunnelGuard);
  assertSafeTargetWritePath(NodePath.join(targetTunnelDir, "cobyte-tunnel.sh"), tunnelGuard);
  assertSafeTargetWritePath(NodePath.join(targetTunnelDir, TUNNEL_META_FILENAME), tunnelGuard);
  assertSafeTargetWritePath(
    NodePath.join(targetTunnelDir, `${TUNNEL_META_FILENAME}.cobyte-import-tmp`),
    tunnelGuard,
  );

  const sourceTunnelDir = NodePath.join(input.sourceRootDir, "tunnel");
  if (!isSymbolicLinkSafe(sourceTunnelDir)) {
    const sourceLogsDir = NodePath.join(sourceTunnelDir, "logs");
    if (isSymbolicLinkSafe(sourceLogsDir)) {
      throw new Error(
        `Refusing legacy tunnel import: source logs directory is a symlink/reparse point (${sourceLogsDir}).`,
      );
    }
    for (const logFile of DERIVED_TUNNEL_LOG_FILENAMES) {
      const srcLogPath = NodePath.join(sourceLogsDir, logFile);
      if (isSymbolicLinkSafe(srcLogPath)) {
        throw new Error(
          `Refusing legacy tunnel import: source log file is a symlink/reparse point (${srcLogPath}).`,
        );
      }
    }
    if (readSafeDirExists(sourceLogsDir)) {
      for (const entry of NodeFS.readdirSync(sourceLogsDir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) {
          throw new Error(
            `Refusing legacy tunnel import: source log entry is a symlink/reparse point (${NodePath.join(sourceLogsDir, entry.name)}).`,
          );
        }
      }
    }
    preflightValidateCopyDestinations(
      NodePath.join(sourceTunnelDir, "bin"),
      NodePath.join(targetTunnelDir, "bin"),
      tunnelGuard,
    );
    preflightValidateCopyDestinations(
      NodePath.join(sourceTunnelDir, "config"),
      NodePath.join(targetTunnelDir, "config"),
      tunnelGuard,
    );
  }

  return { settingsGuard, tunnelGuard };
}

function writeExclusiveFileFsync(targetPath: string, data: string | Buffer, mode?: number): number {
  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  const fd = NodeFS.openSync(
    targetPath,
    NodeFS.constants.O_CREAT | NodeFS.constants.O_EXCL | NodeFS.constants.O_WRONLY,
    mode ?? 0o600,
  );
  try {
    NodeFS.writeSync(fd, bytes, 0, bytes.length);
    NodeFS.fsyncSync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
  // oxlint-disable-next-line cobyte/no-global-process-runtime -- synchronous importer runs outside Effect context
  if (mode !== undefined && NodeOS.platform() !== "win32") {
    NodeFS.chmodSync(targetPath, mode);
  }
  return bytes.length;
}

function writeAtomicJsonFsync(targetPath: string, payload: unknown): void {
  const tmpPath = `${targetPath}.tmp.${process.pid}.${NodeCrypto.randomBytes(6).toString("hex")}`;
  try {
    writeExclusiveFileFsync(tmpPath, JSON.stringify(payload, null, 2));
    NodeFS.renameSync(tmpPath, targetPath);
    fsyncParentDirPosix(targetPath);
  } catch (error) {
    try {
      NodeFS.unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup failure
    }
    throw error;
  }
}

interface StagedTunnelAssetEntry {
  readonly relPath: string;
  readonly stagedPath: string;
  readonly destPath: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly mode?: number;
}

interface TunnelImportPendingJournal {
  readonly version: 1;
  readonly transactionId: string;
  readonly canonicalSourceRoot: string;
  readonly expectedAssets: Record<string, { readonly sha256: string }>;
  readonly createdAssets: ReadonlyArray<string>;
}

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/u;

function sha256Bytes(data: string | Buffer): string {
  return NodeCrypto.createHash("sha256").update(data).digest("hex");
}

function readRegularFileSha256(filePath: string): string | null {
  try {
    const st = NodeFS.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return sha256Bytes(NodeFS.readFileSync(filePath));
  } catch {
    return null;
  }
}

function normalizeCanonicalSourceRoot(sourceRootDir: string): string {
  const resolved = NodePath.resolve(sourceRootDir);
  let real = resolved;
  try {
    real = NodeFS.realpathSync(resolved);
  } catch {
    real = resolved;
  }
  // oxlint-disable-next-line cobyte/no-global-process-runtime -- synchronous importer runs outside Effect context
  if (NodeOS.platform() === "win32") {
    const stripped = real.startsWith("\\\\?\\") ? real.slice(4) : real;
    return NodePath.win32
      .normalize(stripped)
      .replace(/[\\/]+$/, "")
      .toLowerCase();
  }
  const normalized = NodePath.posix.normalize(real);
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
}

function isValidRelativeAssetPath(relPath: string): boolean {
  if (
    typeof relPath !== "string" ||
    relPath.length === 0 ||
    relPath.startsWith("/") ||
    relPath.startsWith("\\") ||
    relPath.includes("\0") ||
    relPath.includes("\\")
  ) {
    return false;
  }
  const parts = relPath.split("/");
  return parts.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

function parseTunnelImportPendingJournal(raw: string): TunnelImportPendingJournal {
  if (!raw.trim()) {
    throw new Error("Corrupted tunnel import pending journal: file is empty.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Corrupted tunnel import pending journal: invalid JSON (${error instanceof Error ? error.message : String(error)}).`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Corrupted tunnel import pending journal: root must be a JSON object.");
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1) {
    throw new Error("Corrupted tunnel import pending journal: unsupported version.");
  }
  if (typeof obj.transactionId !== "string" || obj.transactionId.trim().length === 0) {
    throw new Error("Corrupted tunnel import pending journal: missing transactionId.");
  }
  if (typeof obj.canonicalSourceRoot !== "string" || obj.canonicalSourceRoot.trim().length === 0) {
    throw new Error("Corrupted tunnel import pending journal: missing canonicalSourceRoot.");
  }
  if (
    typeof obj.expectedAssets !== "object" ||
    obj.expectedAssets === null ||
    Array.isArray(obj.expectedAssets)
  ) {
    throw new Error("Corrupted tunnel import pending journal: expectedAssets must be an object.");
  }
  const expectedAssets: Record<string, { readonly sha256: string }> = {};
  for (const [relPath, meta] of Object.entries(obj.expectedAssets as Record<string, unknown>)) {
    if (!isValidRelativeAssetPath(relPath)) {
      throw new Error(`Corrupted tunnel import pending journal: invalid asset key (${relPath}).`);
    }
    if (typeof meta !== "object" || meta === null || Array.isArray(meta)) {
      throw new Error(`Corrupted tunnel import pending journal: invalid asset entry (${relPath}).`);
    }
    const sha = (meta as Record<string, unknown>).sha256;
    if (typeof sha !== "string" || !SHA256_HEX_PATTERN.test(sha)) {
      throw new Error(`Corrupted tunnel import pending journal: invalid sha256 (${relPath}).`);
    }
    expectedAssets[relPath] = { sha256: sha };
  }
  if (!Array.isArray(obj.createdAssets)) {
    throw new Error("Corrupted tunnel import pending journal: createdAssets must be an array.");
  }
  const seenCreated = new Set<string>();
  const createdAssets: string[] = [];
  for (const item of obj.createdAssets) {
    if (typeof item !== "string" || !(item in expectedAssets) || seenCreated.has(item)) {
      throw new Error(
        `Corrupted tunnel import pending journal: invalid createdAssets entry (${String(item)}).`,
      );
    }
    seenCreated.add(item);
    createdAssets.push(item);
  }
  return {
    version: 1,
    transactionId: obj.transactionId.trim(),
    canonicalSourceRoot: obj.canonicalSourceRoot.trim(),
    expectedAssets,
    createdAssets,
  };
}

function stageSourceDirectoryFiles(
  srcDir: string,
  stagedSubDir: string,
  destSubDir: string,
  relPrefix: string,
  entriesOut: StagedTunnelAssetEntry[],
): void {
  if (!readSafeDirExists(srcDir)) return;
  NodeFS.mkdirSync(stagedSubDir, { recursive: true });
  for (const entry of NodeFS.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    if (LEGACY_IMPORT_DENYLIST.has(entry.name)) continue;
    if (entry.name.toLowerCase().includes("clerk")) continue;
    const srcPath = NodePath.join(srcDir, entry.name);
    const stagedPath = NodePath.join(stagedSubDir, entry.name);
    const destPath = NodePath.join(destSubDir, entry.name);
    const relPath = `${relPrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      stageSourceDirectoryFiles(srcPath, stagedPath, destPath, relPath, entriesOut);
    } else if (entry.isFile()) {
      const srcStat = readSafeFileStat(srcPath);
      if (srcStat === null) continue;
      const buf = NodeFS.readFileSync(srcPath);
      const bytes = writeExclusiveFileFsync(stagedPath, buf, srcStat.mode & 0o777);
      entriesOut.push({
        relPath,
        stagedPath,
        destPath,
        bytes,
        sha256: sha256Bytes(buf),
        mode: srcStat.mode & 0o777,
      });
    }
  }
}

function ensureDirTrackingCreated(
  dirPath: string,
  guard: SafeTargetWriteGuard,
  createdDirs: string[],
): void {
  assertSafeTargetWritePath(dirPath, guard);
  if (NodeFS.existsSync(dirPath)) return;
  const toCreate: string[] = [];
  let cur = NodePath.resolve(dirPath);
  while (!NodeFS.existsSync(cur)) {
    toCreate.push(cur);
    const parent = NodePath.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  toCreate.reverse();
  for (const d of toCreate) {
    assertSafeTargetWritePath(d, guard);
    NodeFS.mkdirSync(d);
    createdDirs.push(d);
  }
}

/**
 * Under `.import.lock`, stages tunnel assets + `settings.json`, journals `.tunnel-import-pending.json`,
 * commits assets atomically, and publishes `settings.json` via `linkSync`/`renameSync` with rollback & retry recovery.
 */
async function importSettingsAndTunnelAtomically(input: {
  readonly sourceRootDir: string;
  readonly sourceUserdataDir: string;
  readonly targetBaseDir: string;
  readonly targetStateDir: string;
  readonly overwrite: boolean;
  readonly settingsGuard: SafeTargetWriteGuard;
  readonly tunnelGuard: SafeTargetWriteGuard;
  readonly beforeSettingsPublish?: (settingsPath: string) => void;
  readonly failureInjection?: (stage: LegacyImportFailureStage, detail?: string) => void;
}): Promise<{
  readonly foundAny: boolean;
  readonly filesCopied: number;
  readonly bytesCopied: number;
}> {
  const targetSettingsPath = NodePath.join(input.targetStateDir, "settings.json");
  const sourceSettingsPath = NodePath.join(input.sourceUserdataDir, "settings.json");
  const targetTunnelDir = NodePath.join(input.targetBaseDir, "tunnel");
  const sourceTunnelDir = NodePath.join(input.sourceRootDir, "tunnel");
  const sourceBinDir = NodePath.join(sourceTunnelDir, "bin");
  const sourceConfigDir = NodePath.join(sourceTunnelDir, "config");
  const importLockPath = NodePath.join(input.targetStateDir, IMPORT_LOCK_FILENAME);
  const pendingJournalPath = NodePath.join(
    input.targetStateDir,
    TUNNEL_IMPORT_PENDING_JOURNAL_FILENAME,
  );

  assertSafeTargetWritePath(importLockPath, input.settingsGuard);
  assertSafeTargetWritePath(pendingJournalPath, input.settingsGuard);
  await NodeFS.promises.mkdir(input.targetStateDir, { recursive: true });

  // Acquire kernel-released exclusive `.import.lock` (UV_FS_O_EXLOCK on Windows, flock(2) on POSIX).
  const importLock = await acquireKernelExclusiveFileLock(importLockPath, {
    timeoutMs: 15_000,
    createDirIfMissing: false,
  });

  let stagingDir: string | null = null;
  try {
    const currentCanonicalSourceRoot = normalizeCanonicalSourceRoot(input.sourceRootDir);
    const pendingJournalExists = NodeFS.existsSync(pendingJournalPath);
    const settingsPreExisted = NodeFS.existsSync(targetSettingsPath);
    let priorJournal: TunnelImportPendingJournal | null = null;
    if (pendingJournalExists) {
      assertSafeTargetWritePath(pendingJournalPath, input.settingsGuard);
      const journalRaw = NodeFS.readFileSync(pendingJournalPath, "utf8");
      priorJournal = parseTunnelImportPendingJournal(journalRaw);
      if (priorJournal.canonicalSourceRoot !== currentCanonicalSourceRoot) {
        throw new Error(
          `Pending tunnel import journal conflict: journal belongs to source root "${priorJournal.canonicalSourceRoot}", not "${currentCanonicalSourceRoot}".`,
        );
      }
      if (!input.overwrite && settingsPreExisted) {
        throw new Error(
          "Pending tunnel import journal conflict: target settings.json already exists while .tunnel-import-pending.json is present.",
        );
      }
    }

    const sourceSettingsExists = NodeFS.existsSync(sourceSettingsPath);
    const rawSourceSettings = sourceSettingsExists
      ? NodeFS.readFileSync(sourceSettingsPath, "utf8")
      : null;

    let parsedSettings: Record<string, unknown> | null = null;
    let extTunnel: Record<string, unknown> | null = null;
    if (rawSourceSettings !== null) {
      try {
        const raw = JSON.parse(rawSourceSettings) as unknown;
        if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
          parsedSettings = raw as Record<string, unknown>;
          if (
            typeof parsedSettings.externalTunnel === "object" &&
            parsedSettings.externalTunnel !== null &&
            !Array.isArray(parsedSettings.externalTunnel)
          ) {
            extTunnel = parsedSettings.externalTunnel as Record<string, unknown>;
          }
        }
      } catch {
        parsedSettings = null;
      }
    }

    const hasSourceTunnelAssets =
      !isSymbolicLinkSafe(sourceTunnelDir) &&
      (readSafeDirExists(sourceBinDir) || readSafeDirExists(sourceConfigDir));

    const existingEntryPath = typeof extTunnel?.entryPath === "string" ? extTunnel.entryPath : "";
    const existingLogPath = typeof extTunnel?.logPath === "string" ? extTunnel.logPath : "";
    const existingHealthUrl = typeof extTunnel?.healthUrl === "string" ? extTunnel.healthUrl : "";
    const pointsIntoLegacySource =
      isPathWithinDir(expandTildePath(existingEntryPath), input.sourceRootDir) ||
      isPathWithinDir(expandTildePath(existingLogPath), input.sourceRootDir);

    const upgradedHealthUrl = existingHealthUrl
      ? upgradeLegacyTunnelHealthUrl(existingHealthUrl)
      : "";
    const allowLegacyEnvironmentFallback = existingHealthUrl
      ? isLegacyT3EnvironmentHealthUrl(existingHealthUrl)
      : false;

    const needTunnelAssetMigration = hasSourceTunnelAssets || pointsIntoLegacySource;
    const tunnelPreExisted = hasNonEmptyTunnelTarget(targetTunnelDir);
    const isRetryRecovery = !input.overwrite && priorJournal !== null && !settingsPreExisted;

    let foundAny = sourceSettingsExists || needTunnelAssetMigration || existingHealthUrl.length > 0;
    let filesCopied = 0;
    let bytesCopied = 0;

    // Step 1: Up-front conflict check under `.import.lock` (0 tunnel assets committed on conflict!).
    if (!input.overwrite && settingsPreExisted && priorJournal === null) {
      for (const filename of SETTINGS_FILES) {
        if (filename === "settings.json") continue;
        const src = NodePath.join(input.sourceUserdataDir, filename);
        if (!NodeFS.existsSync(src)) continue;
        foundAny = true;
        const dest = NodePath.join(input.targetStateDir, filename);
        const res = await copyFileSafe(src, dest, input.overwrite, input.settingsGuard);
        if (res.copied) {
          filesCopied += 1;
          bytesCopied += res.bytes;
        }
      }
      return { foundAny, filesCopied, bytesCopied };
    }

    // oxlint-disable-next-line cobyte/no-global-process-runtime -- synchronous importer runs outside Effect context
    const isWin = NodeOS.platform() === "win32";
    const targetEntryPath = NodePath.join(
      targetTunnelDir,
      isWin ? "cobyte-tunnel.ps1" : "cobyte-tunnel.sh",
    );
    const targetLogPath = NodePath.join(targetTunnelDir, "logs", "cobyte-tunnel.log");

    const shouldCommitTunnelAssets =
      needTunnelAssetMigration &&
      (input.overwrite || isRetryRecovery || (!settingsPreExisted && !tunnelPreExisted));

    // Prepare final transformed settings.json content in memory BEFORE staging.
    let finalSettingsContent: string | null = rawSourceSettings;
    if (rawSourceSettings !== null) {
      if (!input.overwrite && !isRetryRecovery && tunnelPreExisted) {
        // Pre-existing tunnel/ without settings.json: sanitize legacy externalTunnel paths and leave tunnel/ untouched.
        finalSettingsContent = sanitizeLegacySettingsForTunnelConflict(
          rawSourceSettings,
          input.sourceRootDir,
        );
      } else if (shouldCommitTunnelAssets && parsedSettings !== null) {
        parsedSettings.externalTunnel = {
          ...extTunnel,
          entryPath: targetEntryPath,
          logPath: targetLogPath,
          ...(upgradedHealthUrl ? { healthUrl: upgradedHealthUrl } : {}),
          ...(allowLegacyEnvironmentFallback ? { allowLegacyHealthFallback: true } : {}),
        };
        finalSettingsContent = JSON.stringify(parsedSettings, null, 2);
      } else if (
        parsedSettings !== null &&
        extTunnel !== null &&
        upgradedHealthUrl &&
        (upgradedHealthUrl !== existingHealthUrl || allowLegacyEnvironmentFallback)
      ) {
        // healthUrl-only legacy import (no tunnel assets, blank entryPath): persist allowLegacyHealthFallback in settings.json!
        parsedSettings.externalTunnel = {
          ...extTunnel,
          healthUrl: upgradedHealthUrl,
          ...(allowLegacyEnvironmentFallback ? { allowLegacyHealthFallback: true } : {}),
        };
        finalSettingsContent = JSON.stringify(parsedSettings, null, 2);
      }
    }

    // Step 2: Stage ALL tunnel assets, generated launchers, tunnel-meta.json, and settings.json into an exclusive staging dir.
    const nonce = NodeCrypto.randomBytes(6).toString("hex");
    stagingDir = NodePath.join(input.targetStateDir, `.import-staging-${process.pid}-${nonce}`);
    assertSafeTargetWritePath(stagingDir, input.settingsGuard);
    NodeFS.mkdirSync(stagingDir, { mode: 0o700 });

    const stagedSettingsPath = NodePath.join(stagingDir, "settings.json");
    let stagedSettingsBytes = 0;
    if (finalSettingsContent !== null) {
      input.failureInjection?.("before_settings_stage", stagedSettingsPath);
      stagedSettingsBytes = writeExclusiveFileFsync(stagedSettingsPath, finalSettingsContent);
    }

    const stagedTunnelAssets: StagedTunnelAssetEntry[] = [];
    if (shouldCommitTunnelAssets) {
      if (
        NodePath.resolve(sourceTunnelDir) === NodePath.resolve(targetTunnelDir) ||
        isSymbolicLinkSafe(targetTunnelDir)
      ) {
        throw new Error(
          "Source and target external tunnel directories must be distinct non-symlinks.",
        );
      }

      const stagingTunnelDir = NodePath.join(stagingDir, "tunnel");
      input.failureInjection?.("before_asset_stage", stagingTunnelDir);
      NodeFS.mkdirSync(stagingTunnelDir, { recursive: true });

      stageSourceDirectoryFiles(
        sourceBinDir,
        NodePath.join(stagingTunnelDir, "bin"),
        NodePath.join(targetTunnelDir, "bin"),
        "bin",
        stagedTunnelAssets,
      );
      stageSourceDirectoryFiles(
        sourceConfigDir,
        NodePath.join(stagingTunnelDir, "config"),
        NodePath.join(targetTunnelDir, "config"),
        "config",
        stagedTunnelAssets,
      );

      // Parse legacy launcher defaults read-only before generating hardened CoByte launchers.
      let legacyScriptText = "";
      for (const candidateName of [
        "t3-tunnel.ps1",
        "t3-tunnel.sh",
        "cobyte-tunnel.ps1",
        "cobyte-tunnel.sh",
      ]) {
        const candidatePath = NodePath.join(sourceTunnelDir, candidateName);
        if (readSafeFileStat(candidatePath) !== null) {
          try {
            legacyScriptText = NodeFS.readFileSync(candidatePath, "utf8");
            break;
          } catch {
            // ignore unreadable legacy script
          }
        }
      }
      const defaults = parseLegacyTunnelLauncherDefaults(legacyScriptText);
      const validatedSshTarget = validateTunnelSshTarget(defaults.sshTarget);

      if (isWin) {
        const psScript = generateWindowsLauncherScript({
          installDir: targetTunnelDir,
          mode: defaults.mode,
          sshTarget: validatedSshTarget,
          remotePort: defaults.remotePort,
          localPort: defaults.localPort,
        });
        const stagedPs = NodePath.join(stagingTunnelDir, "cobyte-tunnel.ps1");
        stagedTunnelAssets.push({
          relPath: "cobyte-tunnel.ps1",
          stagedPath: stagedPs,
          destPath: targetEntryPath,
          bytes: writeExclusiveFileFsync(stagedPs, psScript),
          sha256: sha256Bytes(psScript),
        });
        const cmdContent = `@echo off\r\npowershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0cobyte-tunnel.ps1" %*\r\n`;
        const stagedCmd = NodePath.join(stagingTunnelDir, "cobyte-tunnel.cmd");
        stagedTunnelAssets.push({
          relPath: "cobyte-tunnel.cmd",
          stagedPath: stagedCmd,
          destPath: NodePath.join(targetTunnelDir, "cobyte-tunnel.cmd"),
          bytes: writeExclusiveFileFsync(stagedCmd, cmdContent),
          sha256: sha256Bytes(cmdContent),
        });
      } else {
        const shScript = generatePosixLauncherScript({
          installDir: targetTunnelDir,
          mode: defaults.mode,
          sshTarget: validatedSshTarget,
          remotePort: defaults.remotePort,
          localPort: defaults.localPort,
        });
        const stagedSh = NodePath.join(stagingTunnelDir, "cobyte-tunnel.sh");
        stagedTunnelAssets.push({
          relPath: "cobyte-tunnel.sh",
          stagedPath: stagedSh,
          destPath: targetEntryPath,
          bytes: writeExclusiveFileFsync(stagedSh, shScript, 0o755),
          sha256: sha256Bytes(shScript),
          mode: 0o755,
        });
      }

      const metaBody = JSON.stringify(
        {
          healthUrl: upgradedHealthUrl,
          allowLegacyEnvironmentFallback,
          mode: defaults.mode,
          remotePort: defaults.remotePort,
          localPort: defaults.localPort,
          sshTarget: validatedSshTarget,
        },
        null,
        2,
      );
      const stagedMeta = NodePath.join(stagingTunnelDir, TUNNEL_META_FILENAME);
      stagedTunnelAssets.push({
        relPath: TUNNEL_META_FILENAME,
        stagedPath: stagedMeta,
        destPath: NodePath.join(targetTunnelDir, TUNNEL_META_FILENAME),
        bytes: writeExclusiveFileFsync(stagedMeta, metaBody),
        sha256: sha256Bytes(metaBody),
      });

      // Validate all staged files are present & safe before touching target.
      for (const entry of stagedTunnelAssets) {
        const st = readSafeFileStat(entry.stagedPath);
        if (st === null) {
          throw new Error(`Staged tunnel asset validation failed: ${entry.relPath}`);
        }
        assertSafeTargetWritePath(entry.destPath, input.tunnelGuard);
      }
    }

    // Step 3: Write validated `.tunnel-import-pending.json` journal and commit staged tunnel assets atomically.
    const newlyCreatedTunnelDirs: string[] = [];
    const expectedAssetsMap: Record<string, { readonly sha256: string }> = {};
    for (const entry of stagedTunnelAssets) {
      expectedAssetsMap[entry.relPath] = { sha256: entry.sha256 };
    }
    const transactionId = priorJournal?.transactionId ?? NodeCrypto.randomUUID();
    const journalExpectedAssets: Record<string, { readonly sha256: string }> = priorJournal
      ? { ...priorJournal.expectedAssets, ...expectedAssetsMap }
      : expectedAssetsMap;
    const journalCreatedAssets: string[] = priorJournal ? [...priorJournal.createdAssets] : [];
    const journalCreatedSet = new Set<string>(journalCreatedAssets);

    const persistPendingJournal = () => {
      writeAtomicJsonFsync(pendingJournalPath, {
        version: 1,
        transactionId,
        canonicalSourceRoot: currentCanonicalSourceRoot,
        expectedAssets: journalExpectedAssets,
        createdAssets: journalCreatedAssets,
      } satisfies TunnelImportPendingJournal);
    };

    const removePendingJournalBestEffort = () => {
      try {
        if (NodeFS.existsSync(pendingJournalPath)) {
          NodeFS.unlinkSync(pendingJournalPath);
          fsyncParentDirPosix(pendingJournalPath);
        }
      } catch {
        // ignore cleanup failure
      }
    };

    const rollbackDigestVerifiedCreatedAssets = () => {
      for (const relPath of [...journalCreatedAssets].reverse()) {
        const expectedSha = journalExpectedAssets[relPath]?.sha256;
        if (!expectedSha) continue;
        const targetPath = NodePath.join(targetTunnelDir, ...relPath.split("/"));
        const actualSha = readRegularFileSha256(targetPath);
        if (actualSha !== expectedSha) continue;
        try {
          NodeFS.unlinkSync(targetPath);
          fsyncParentDirPosix(targetPath);
        } catch {
          // ignore rollback unlink errors
        }
      }
      for (const createdDir of [...newlyCreatedTunnelDirs].reverse()) {
        try {
          NodeFS.rmdirSync(createdDir);
        } catch {
          // ignore non-empty or already removed dirs
        }
      }
      // Best-effort remove empty standard tunnel dirs left behind during recovery rollback.
      for (const relDir of ["bin", "config", "logs", ""]) {
        const dirPath = relDir ? NodePath.join(targetTunnelDir, relDir) : targetTunnelDir;
        try {
          NodeFS.rmdirSync(dirPath);
        } catch {
          // ignore non-empty or absent dirs
        }
      }
    };

    const verifyExistingAssetOwnedByJournal = (entry: StagedTunnelAssetEntry): boolean => {
      if (!isRetryRecovery || priorJournal === null) return false;
      if (!journalCreatedSet.has(entry.relPath)) return false;
      const recordedSha = priorJournal.expectedAssets[entry.relPath]?.sha256;
      if (!recordedSha || recordedSha !== entry.sha256) return false;
      const onDiskSha = readRegularFileSha256(entry.destPath);
      return onDiskSha !== null && onDiskSha === recordedSha;
    };

    let tunnelFilesCommitted = 0;
    let tunnelBytesCommitted = 0;

    if (shouldCommitTunnelAssets) {
      // First-time overwrite:false pre-check BEFORE creating journal or committing ANY asset.
      if (!input.overwrite && !isRetryRecovery) {
        if (NodeFS.existsSync(targetSettingsPath)) {
          throw new Error(
            "Tunnel import conflict: target settings.json already exists before commit.",
          );
        }
        for (const entry of stagedTunnelAssets) {
          if (NodeFS.existsSync(entry.destPath)) {
            throw new Error(
              `Tunnel import conflict: target tunnel file already exists (${entry.relPath}).`,
            );
          }
        }
      }

      // Recovery pre-check: NEVER overwrite unrelated or digest-mismatched target files!
      if (!input.overwrite && isRetryRecovery) {
        for (const entry of stagedTunnelAssets) {
          if (NodeFS.existsSync(entry.destPath) && !verifyExistingAssetOwnedByJournal(entry)) {
            rollbackDigestVerifiedCreatedAssets();
            removePendingJournalBestEffort();
            throw new Error(
              `Tunnel import recovery conflict: existing target file "${entry.relPath}" does not match transaction journal digest.`,
            );
          }
        }
      }

      persistPendingJournal();
      input.failureInjection?.("before_asset_commit", pendingJournalPath);

      ensureDirTrackingCreated(targetTunnelDir, input.tunnelGuard, newlyCreatedTunnelDirs);
      ensureDirTrackingCreated(
        NodePath.join(targetTunnelDir, "logs"),
        input.tunnelGuard,
        newlyCreatedTunnelDirs,
      );

      for (let i = 0; i < stagedTunnelAssets.length; i += 1) {
        const entry = stagedTunnelAssets[i]!;
        if (i > 0) {
          input.failureInjection?.("mid_asset_commit", entry.relPath);
        }
        assertSafeTargetWritePath(entry.destPath, input.tunnelGuard);
        ensureDirTrackingCreated(
          NodePath.dirname(entry.destPath),
          input.tunnelGuard,
          newlyCreatedTunnelDirs,
        );

        if (!input.overwrite && isRetryRecovery && NodeFS.existsSync(entry.destPath)) {
          if (verifyExistingAssetOwnedByJournal(entry)) {
            continue;
          }
          rollbackDigestVerifiedCreatedAssets();
          removePendingJournalBestEffort();
          throw new Error(
            `Tunnel import recovery conflict: target file "${entry.relPath}" was modified or unrelated.`,
          );
        }

        const tmpDest = `${entry.destPath}.cobyte-import-tmp.${process.pid}.${NodeCrypto.randomBytes(4).toString("hex")}`;
        assertSafeTargetWritePath(tmpDest, input.tunnelGuard);
        const bytes = NodeFS.readFileSync(entry.stagedPath);
        writeExclusiveFileFsync(tmpDest, bytes, entry.mode);
        try {
          if (!input.overwrite) {
            try {
              NodeFS.linkSync(tmpDest, entry.destPath);
              NodeFS.unlinkSync(tmpDest);
              fsyncParentDirPosix(entry.destPath);
              if (!journalCreatedSet.has(entry.relPath)) {
                journalCreatedSet.add(entry.relPath);
                journalCreatedAssets.push(entry.relPath);
                persistPendingJournal();
              }
              tunnelFilesCommitted += 1;
              tunnelBytesCommitted += entry.bytes;
            } catch (err) {
              try {
                NodeFS.unlinkSync(tmpDest);
              } catch {
                // ignore
              }
              if ((err as NodeJS.ErrnoException | undefined)?.code === "EEXIST") {
                if (isRetryRecovery && verifyExistingAssetOwnedByJournal(entry)) {
                  continue;
                }
                rollbackDigestVerifiedCreatedAssets();
                removePendingJournalBestEffort();
                throw new Error(
                  `Tunnel import conflict: target tunnel file already exists (${entry.relPath}).`,
                );
              }
              throw err;
            }
          } else {
            const existedBefore = NodeFS.existsSync(entry.destPath);
            NodeFS.renameSync(tmpDest, entry.destPath);
            fsyncParentDirPosix(entry.destPath);
            if (!existedBefore && !journalCreatedSet.has(entry.relPath)) {
              journalCreatedSet.add(entry.relPath);
              journalCreatedAssets.push(entry.relPath);
              persistPendingJournal();
            }
            tunnelFilesCommitted += 1;
            tunnelBytesCommitted += entry.bytes;
          }
        } catch (error) {
          try {
            if (NodeFS.existsSync(tmpDest)) NodeFS.unlinkSync(tmpDest);
          } catch {
            // ignore
          }
          throw error;
        }
      }
    }

    // Step 4: Atomically publish `settings.json` from its fsynced staged file.
    let settingsConflictAborted = false;
    if (finalSettingsContent !== null) {
      assertSafeTargetWritePath(targetSettingsPath, input.settingsGuard);
      input.beforeSettingsPublish?.(targetSettingsPath);
      input.failureInjection?.("before_settings_publish", targetSettingsPath);
      if (!input.overwrite) {
        try {
          NodeFS.linkSync(stagedSettingsPath, targetSettingsPath);
          NodeFS.unlinkSync(stagedSettingsPath);
          fsyncParentDirPosix(targetSettingsPath);
          filesCopied += 1;
          bytesCopied += stagedSettingsBytes;
        } catch (err) {
          if ((err as NodeJS.ErrnoException | undefined)?.code === "EEXIST") {
            settingsConflictAborted = true;
            // Roll back ONLY digest-verified createdAssets if a raced writer won settings.json!
            rollbackDigestVerifiedCreatedAssets();
            tunnelFilesCommitted = 0;
            tunnelBytesCommitted = 0;
          } else {
            throw err;
          }
        }
      } else {
        NodeFS.renameSync(stagedSettingsPath, targetSettingsPath);
        fsyncParentDirPosix(targetSettingsPath);
        filesCopied += 1;
        bytesCopied += stagedSettingsBytes;
      }
    }

    if (!settingsConflictAborted) {
      filesCopied += tunnelFilesCommitted;
      bytesCopied += tunnelBytesCommitted;
    }

    // Step 5: Remove `.tunnel-import-pending.json` now that commit (or clean conflict rollback) completed.
    removePendingJournalBestEffort();

    // Step 6: Copy auxiliary settings files (client-settings.json, desktop-settings.json).
    for (const filename of SETTINGS_FILES) {
      if (filename === "settings.json") continue;
      const src = NodePath.join(input.sourceUserdataDir, filename);
      if (!NodeFS.existsSync(src)) continue;
      foundAny = true;
      const dest = NodePath.join(input.targetStateDir, filename);
      const res = await copyFileSafe(src, dest, input.overwrite, input.settingsGuard);
      if (res.copied) {
        filesCopied += 1;
        bytesCopied += res.bytes;
      }
    }

    return { foundAny, filesCopied, bytesCopied };
  } finally {
    if (stagingDir !== null) {
      try {
        NodeFS.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // ignore staging cleanup failure
      }
    }
    try {
      await importLock.release();
    } catch {
      // ignore lock release failure
    }
  }
}

/** Copies the selection in order, then publishes its receipt for the next launch. */
async function copyLegacyCategories(options: LegacyImportRunOptions): Promise<LegacyImportReport> {
  const sourceUserdataDir = resolveUserdataDir(options.sourceBaseDir);
  const sourceBrand: LegacySourceBrand =
    options.sourceBrand ?? inferLegacySourceBrand(options.sourceBaseDir);

  // Guardrail: never allow importing into the same directory as the source.
  if (NodePath.resolve(sourceUserdataDir) === NodePath.resolve(options.targetStateDir)) {
    throw new Error("Source and target CoByte userdata directories must be distinct.");
  }

  // Validate ALL existing ancestor and lower derived target segments BEFORE the very first mkdirSync!
  const sourceRootDirEarly = resolveLegacyRootDir(options.sourceBaseDir);
  const targetBaseDirEarly = resolveTargetBaseDir(options.targetStateDir, options.targetBaseDir);
  const targetTunnelDirEarly = NodePath.join(targetBaseDirEarly, "tunnel");
  assertNoReparsePointAncestors(targetBaseDirEarly, sourceRootDirEarly);
  assertNoReparsePointAncestors(options.targetStateDir, sourceRootDirEarly);
  assertNoReparsePointAncestors(targetTunnelDirEarly, sourceRootDirEarly);

  const preflightGuards = options.categories.includes("settings")
    ? preflightValidateSettingsAndTunnelTargets({
        sourceRootDir: sourceRootDirEarly,
        targetBaseDir: targetBaseDirEarly,
        targetStateDir: options.targetStateDir,
      })
    : null;

  NodeFS.mkdirSync(options.targetStateDir, { recursive: true });
  const overwrite = options.overwrite ?? false;
  const deferLockedStateDb = options.deferLockedStateDb ?? false;
  const outcomes: Array<LegacyImportedCategoryOutcome> = [];
  let restartRequired = false;

  for (const category of options.categories) {
    switch (category) {
      case "settings": {
        const guards =
          preflightGuards ??
          preflightValidateSettingsAndTunnelTargets({
            sourceRootDir: sourceRootDirEarly,
            targetBaseDir: targetBaseDirEarly,
            targetStateDir: options.targetStateDir,
          });
        const settingsOutcome = await importSettingsAndTunnelAtomically({
          sourceRootDir: sourceRootDirEarly,
          sourceUserdataDir,
          targetBaseDir: targetBaseDirEarly,
          targetStateDir: options.targetStateDir,
          overwrite,
          settingsGuard: guards.settingsGuard,
          tunnelGuard: guards.tunnelGuard,
          ...(options.beforeSettingsPublish !== undefined
            ? { beforeSettingsPublish: options.beforeSettingsPublish }
            : {}),
          ...(options.failureInjection !== undefined
            ? { failureInjection: options.failureInjection }
            : {}),
        });
        outcomes.push({
          category,
          status: !settingsOutcome.foundAny
            ? "skipped-missing"
            : settingsOutcome.filesCopied > 0
              ? "imported"
              : "skipped-exists",
          filesCopied: settingsOutcome.filesCopied,
          bytesCopied: settingsOutcome.bytesCopied,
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
        const supplementarySources = resolveSupplementarySources(
          options.sourceBaseDir,
          options.supplementarySourceDirs,
        );
        const authMeta = inspectProviderAuthReadOnly(sourceUserdataDir, supplementarySources);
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

      case "antigravitySessions": {
        const sessionsMeta = inspectAntigravitySessionsReadOnly(sourceUserdataDir);
        if (!sessionsMeta.available) {
          outcomes.push({ category, status: "skipped-missing", filesCopied: 0, bytesCopied: 0 });
          break;
        }
        const targetAntigravityDir = NodePath.join(
          options.targetStateDir,
          "providers",
          "antigravity",
        );
        if (isSymbolicLinkSafe(targetAntigravityDir)) {
          throw new Error("Target Antigravity directory must not be a symbolic link.");
        }
        let filesCopied = 0;
        let bytesCopied = 0;
        const sqlitePairs: Array<{
          readonly sourceDbPath: string;
          readonly destinationPath: string;
        }> = [];

        const prepareSqliteDestination = async (destDb: string): Promise<boolean> => {
          if (isSymbolicLinkSafe(destDb)) return false;
          if (NodeFS.existsSync(destDb) && !overwrite) return false;
          if (NodeFS.existsSync(destDb)) {
            await NodeFS.promises.copyFile(destDb, `${destDb}.pre-import.bak`);
            for (const suffix of ["-wal", "-shm"]) {
              const sidecar = `${destDb}${suffix}`;
              if (NodeFS.existsSync(sidecar)) {
                await NodeFS.promises.rm(sidecar, { force: true });
              }
            }
          }
          return true;
        };

        for (const profile of sessionsMeta.profiles) {
          const targetAcpDir = NodePath.join(
            targetAntigravityDir,
            profile.profileHash,
            "antigravity-acp",
          );
          if (
            isSymbolicLinkSafe(targetAcpDir) ||
            isSymbolicLinkSafe(NodePath.dirname(targetAcpDir))
          ) {
            continue;
          }

          if (profile.hasConversations) {
            const srcConvDir = NodePath.join(profile.sourceAcpDir, "conversations");
            const destConvDir = NodePath.join(targetAcpDir, "conversations");
            if (!isSymbolicLinkSafe(destConvDir)) {
              await NodeFS.promises.mkdir(destConvDir, { recursive: true });
              for (const entry of await NodeFS.promises.readdir(srcConvDir, {
                withFileTypes: true,
              })) {
                if (entry.isSymbolicLink() || LEGACY_IMPORT_DENYLIST.has(entry.name)) continue;
                if (entry.name.endsWith("-wal") || entry.name.endsWith("-shm")) continue;
                const srcEntry = NodePath.join(srcConvDir, entry.name);
                const destEntry = NodePath.join(destConvDir, entry.name);
                if (entry.isDirectory()) {
                  const res = await copyDirectorySafe(srcEntry, destEntry, overwrite);
                  filesCopied += res.filesCopied;
                  bytesCopied += res.bytesCopied;
                } else if (entry.isFile()) {
                  if (entry.name.endsWith(".db") && isSqliteDatabaseFile(srcEntry)) {
                    if (await prepareSqliteDestination(destEntry)) {
                      sqlitePairs.push({ sourceDbPath: srcEntry, destinationPath: destEntry });
                    }
                  } else {
                    const res = await copyFileSafe(srcEntry, destEntry, overwrite);
                    if (res.copied) {
                      filesCopied += 1;
                      bytesCopied += res.bytes;
                    }
                  }
                }
              }
            }
          }

          if (profile.hasBrain) {
            const srcBrainDir = NodePath.join(profile.sourceAcpDir, "brain");
            const destBrainDir = NodePath.join(targetAcpDir, "brain");
            if (!isSymbolicLinkSafe(destBrainDir)) {
              const res = await copyDirectorySafe(srcBrainDir, destBrainDir, overwrite);
              filesCopied += res.filesCopied;
              bytesCopied += res.bytesCopied;
            }
          }

          if (profile.hasSummaryDb) {
            const srcDb = NodePath.join(profile.sourceAcpDir, ANTIGRAVITY_SESSION_DB_FILENAME);
            const destDb = NodePath.join(targetAcpDir, ANTIGRAVITY_SESSION_DB_FILENAME);
            if (isSqliteDatabaseFile(srcDb) && (await prepareSqliteDestination(destDb))) {
              sqlitePairs.push({ sourceDbPath: srcDb, destinationPath: destDb });
            }
          }

          for (const filename of profile.extraFiles) {
            const srcFile = NodePath.join(profile.sourceAcpDir, filename);
            const destFile = NodePath.join(targetAcpDir, filename);
            if (isSymbolicLinkSafe(destFile)) continue;
            const res = await copyFileSafe(srcFile, destFile, overwrite);
            if (res.copied) {
              filesCopied += 1;
              bytesCopied += res.bytes;
            }
          }
        }

        const sqliteRes = await snapshotSqliteBatchReadOnly(sqlitePairs);
        filesCopied += sqliteRes.filesCopied;
        bytesCopied += sqliteRes.bytesCopied;

        if (filesCopied > 0 && deferLockedStateDb) {
          restartRequired = true;
        }
        outcomes.push({
          category,
          status: filesCopied > 0 ? "imported" : "skipped-exists",
          filesCopied,
          bytesCopied,
          targetPath: targetAntigravityDir,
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
