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
