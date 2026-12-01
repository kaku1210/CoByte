var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// plugins/plugin-legacy-importer/importer.ts
var importer_exports = {};
__export(importer_exports, {
  discoverLegacySourcesReadOnly: () => discoverLegacySourcesReadOnly,
  hasLegacyImportReceipt: () => hasLegacyImportReceipt,
  inferLegacySourceBrand: () => inferLegacySourceBrand,
  resolveAcpPlatformArch: () => resolveAcpPlatformArch,
  runLegacyReadOnlyImport: () => runLegacyReadOnlyImport,
  scanLegacySourceReadOnly: () => scanLegacySourceReadOnly
});
module.exports = __toCommonJS(importer_exports);
var NodeCrypto = __toESM(require("node:crypto"), 1);
var NodeFS = __toESM(require("node:fs"), 1);
var NodeOS = __toESM(require("node:os"), 1);
var NodePath = __toESM(require("node:path"), 1);
var NodeSqlite = __toESM(require("node:sqlite"), 1);
var NodeWorkerThreads = __toESM(require("node:worker_threads"), 1);

// packages/shared/src/cobytePaths.ts
function resolveLegacyReadOnlyImportCandidates(homeDirectory, joinPath) {
  const bytedockBase = joinPath(homeDirectory, ".bytedock");
  const plusBase = joinPath(homeDirectory, ".t3-plus");
  const officialBase = joinPath(homeDirectory, ".t3");
  return [
    {
      sourceBrand: "bytedock",
      baseDir: bytedockBase,
      settingsPath: joinPath(bytedockBase, "userdata", "settings.json"),
      keybindingsPath: joinPath(bytedockBase, "userdata", "keybindings.json")
    },
    {
      sourceBrand: "t3-plus",
      baseDir: plusBase,
      settingsPath: joinPath(plusBase, "userdata", "settings.json"),
      keybindingsPath: joinPath(plusBase, "userdata", "keybindings.json")
    },
    {
      sourceBrand: "t3",
      baseDir: officialBase,
      settingsPath: joinPath(officialBase, "userdata", "settings.json"),
      keybindingsPath: joinPath(officialBase, "userdata", "keybindings.json")
    }
  ];
}

// plugins/plugin-legacy-importer/importer.ts
function inferLegacySourceBrand(baseDir) {
  const rootName = NodePath.basename(resolveLegacyRootDir(baseDir)).toLowerCase();
  if (rootName === ".bytedock") return "bytedock";
  if (rootName === ".t3-plus") return "t3-plus";
  if (rootName === ".t3") return "t3";
  return "custom";
}
var LEGACY_IMPORT_DENYLIST = /* @__PURE__ */ new Set([
  "clerk",
  "anonymous-id",
  "usage-host-id",
  "server-runtime.json",
  "server-owner.sqlite",
  "server-owner.sqlite-journal",
  "logs",
  "antigravity-tmp",
  "caches",
  "backups"
]);
var SETTINGS_FILES = ["settings.json", "client-settings.json", "desktop-settings.json"];
var PENDING_STATE_DB_FILENAME = "statev2.sqlite.pending-import";
var PENDING_USAGE_DB_FILENAME = "usage-estimates.sqlite.pending-import";
var LEGACY_IMPORT_RECEIPT_FILENAME = "legacy-import-receipt.json";
var ACP_RELEASE_ID_PATTERN = /^[a-f0-9]{64}$/u;
var ANTIGRAVITY_TOKEN_FILENAMES = ["antigravity-oauth-token", "acp_token.json"];
var ANTIGRAVITY_PROFILE_METADATA_FILES = [
  "settings.json",
  "installation_id",
  "jetski_state.pbtxt"
];
var ANTIGRAVITY_PROFILE_ROOT_FILES = ["t3-runtime-modes.json"];
var ANTIGRAVITY_SESSION_SUBDIRS = ["conversations", "brain"];
var ANTIGRAVITY_SESSION_DB_FILENAME = "conversation_summaries.db";
var ANTIGRAVITY_SESSION_EXTRA_FILES = ["jetbox_summaries_proto.pb"];
var CODEX_SHADOW_AUTH_FILENAME = "auth.json";
function resolveUserdataDir(baseDir) {
  const nested = NodePath.join(baseDir, "userdata");
  if (NodeFS.existsSync(nested) && NodeFS.statSync(nested).isDirectory()) {
    return nested;
  }
  return baseDir;
}
function resolveLegacyRootDir(baseDir) {
  const normalized = NodePath.resolve(baseDir);
  if (NodePath.basename(normalized).toLowerCase() === "userdata") {
    return NodePath.dirname(normalized);
  }
  return normalized;
}
function resolveTargetBaseDir(targetStateDir, explicitTargetBaseDir) {
  if (explicitTargetBaseDir && explicitTargetBaseDir.trim().length > 0) {
    return NodePath.resolve(explicitTargetBaseDir);
  }
  const normalized = NodePath.resolve(targetStateDir);
  if (NodePath.basename(normalized).toLowerCase() === "userdata") {
    return NodePath.dirname(normalized);
  }
  return normalized;
}
function resolveAcpPlatformArch() {
  return `${NodeOS.platform()}-${NodeOS.arch()}`;
}
function isSymbolicLinkSafe(targetPath) {
  try {
    return NodeFS.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}
function inspectAcpRuntimeReadOnly(rootDir, platformArch = resolveAcpPlatformArch()) {
  const toolsDir = NodePath.join(rootDir, "tools");
  const acpDir = NodePath.join(toolsDir, "antigravity-acp");
  const managedDir = NodePath.join(acpDir, platformArch);
  const empty = {
    available: false,
    platformArch,
    releaseId: null,
    version: null,
    sourceManagedDir: managedDir,
    sourceVersionDir: null,
    fileCount: 0,
    totalBytes: 0
  };
  if (!NodeFS.existsSync(managedDir) || isSymbolicLinkSafe(toolsDir) || isSymbolicLinkSafe(acpDir) || isSymbolicLinkSafe(managedDir)) {
    return empty;
  }
  const activePath = NodePath.join(managedDir, "active.json");
  const versionsDir = NodePath.join(managedDir, "versions");
  if (!NodeFS.existsSync(activePath) || isSymbolicLinkSafe(activePath) || isSymbolicLinkSafe(versionsDir)) {
    return empty;
  }
  let releaseId = null;
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(activePath, "utf8"));
    if (typeof parsed.releaseId === "string" && ACP_RELEASE_ID_PATTERN.test(parsed.releaseId)) {
      releaseId = parsed.releaseId;
    }
  } catch {
    return empty;
  }
  if (!releaseId) return empty;
  const versionDir = NodePath.join(versionsDir, releaseId);
  if (!NodeFS.existsSync(versionDir) || isSymbolicLinkSafe(versionDir) || !NodeFS.statSync(versionDir).isDirectory()) {
    return empty;
  }
  const recordPath = NodePath.join(versionDir, ".install-complete.json");
  if (!NodeFS.existsSync(recordPath) || isSymbolicLinkSafe(recordPath)) {
    return empty;
  }
  let version = null;
  let executableName = null;
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(recordPath, "utf8"));
    if (parsed.releaseId !== releaseId) return empty;
    if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
      version = parsed.version.trim();
    }
    if (typeof parsed.executable?.name === "string" && parsed.executable.name.length > 0 && !parsed.executable.name.includes("/") && !parsed.executable.name.includes("\\")) {
      executableName = parsed.executable.name;
    }
  } catch {
    return empty;
  }
  if (!executableName) return empty;
  const executablePath = NodePath.join(versionDir, executableName);
  if (!NodeFS.existsSync(executablePath) || isSymbolicLinkSafe(executablePath) || !NodeFS.statSync(executablePath).isFile()) {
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
    totalBytes: versionStats.totalBytes + activeStats.totalBytes
  };
}
function legacyBrandDisplayName(brand) {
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
function resolveSupplementarySources(primaryBaseDir, explicitDirs) {
  const primaryRoot = resolveLegacyRootDir(primaryBaseDir);
  const primaryUserdata = NodePath.resolve(resolveUserdataDir(primaryBaseDir));
  const candidates = [];
  if (explicitDirs !== void 0) {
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
  const seen = /* @__PURE__ */ new Set([primaryUserdata.toLowerCase()]);
  const result = [];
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
      userdataDir
    });
  }
  return result;
}
function readSafeFileStat(filePath) {
  if (!NodeFS.existsSync(filePath) || isSymbolicLinkSafe(filePath)) return null;
  try {
    const stat = NodeFS.statSync(filePath);
    return stat.isFile() ? stat : null;
  } catch {
    return null;
  }
}
function readSafeDirExists(dirPath) {
  if (!NodeFS.existsSync(dirPath) || isSymbolicLinkSafe(dirPath)) return false;
  try {
    return NodeFS.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}
function hasAntigravityTokenFile(acpDir) {
  return ANTIGRAVITY_TOKEN_FILENAMES.some(
    (filename) => readSafeFileStat(NodePath.join(acpDir, filename)) !== null
  );
}
function collectExpectedAntigravityProfileHashes(userdataDir) {
  const hashes = /* @__PURE__ */ new Set();
  const antigravityRoot = NodePath.join(userdataDir, "providers", "antigravity");
  if (readSafeDirExists(antigravityRoot)) {
    try {
      for (const entry of NodeFS.readdirSync(antigravityRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        hashes.add(entry.name);
      }
    } catch {
    }
  }
  const settingsPath = NodePath.join(userdataDir, "settings.json");
  if (readSafeFileStat(settingsPath) !== null) {
    try {
      const parsed = JSON.parse(NodeFS.readFileSync(settingsPath, "utf8"));
      if (parsed.providerInstances && typeof parsed.providerInstances === "object") {
        for (const [instanceId, cfg] of Object.entries(parsed.providerInstances)) {
          if (cfg?.driver === "antigravity" && instanceId.trim().length > 0) {
            const hash = NodeCrypto.createHash("sha256").update(instanceId).digest("hex");
            hashes.add(hash);
          }
        }
      }
    } catch {
    }
  }
  return [...hashes].sort();
}
function inspectProviderAuthReadOnly(userdataDir, supplementarySources = []) {
  const files = [];
  let antigravityAccounts = 0;
  let supplementedAntigravityAccounts = 0;
  const supplementedBrands = /* @__PURE__ */ new Set();
  let codexAccounts = 0;
  const antigravityRoot = NodePath.join(userdataDir, "providers", "antigravity");
  const expectedHashes = collectExpectedAntigravityProfileHashes(userdataDir);
  for (const profileHash of expectedHashes) {
    const primaryProfileDir = NodePath.join(antigravityRoot, profileHash);
    const primaryAcpDir = NodePath.join(primaryProfileDir, "antigravity-acp");
    const primaryHasToken = readSafeDirExists(primaryAcpDir) && hasAntigravityTokenFile(primaryAcpDir);
    let tokenSource = null;
    let supplementedBrand = null;
    if (primaryHasToken) {
      tokenSource = { profileDir: primaryProfileDir, acpDir: primaryAcpDir };
    } else {
      for (const sup of supplementarySources) {
        const supProfileDir = NodePath.join(
          sup.userdataDir,
          "providers",
          "antigravity",
          profileHash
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
        bytes: stat.size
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
        bytes: stat.size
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
        bytes: stat.size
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
    let instanceEntries = [];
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
          CODEX_SHADOW_AUTH_FILENAME
        ],
        sourcePath: authFile,
        bytes: stat.size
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
    totalBytes
  };
}
function formatProviderAuthDetail(meta) {
  const parts = [];
  if (meta.antigravityAccounts > 0) {
    const base = `${meta.antigravityAccounts} Antigravity ${meta.antigravityAccounts === 1 ? "account" : "accounts"}`;
    if (meta.supplementedAntigravityAccounts > 0) {
      const fromLabels = meta.supplementedFromBrands.map(legacyBrandDisplayName).join("/");
      parts.push(`${base} (${meta.supplementedAntigravityAccounts} supplemented from ${fromLabels})`);
    } else {
      parts.push(base);
    }
  }
  if (meta.codexAccounts > 0) {
    parts.push(`${meta.codexAccounts} Codex ${meta.codexAccounts === 1 ? "account" : "accounts"}`);
  }
  return parts.length > 0 ? parts.join(" \xB7 ") : "Antigravity / Codex account sign-in tokens";
}
function inspectAntigravitySessionsReadOnly(userdataDir) {
  const antigravityRoot = NodePath.join(userdataDir, "providers", "antigravity");
  if (!readSafeDirExists(antigravityRoot)) {
    return { available: false, profileCount: 0, profiles: [], fileCount: 0, totalBytes: 0 };
  }
  let profileEntries = [];
  try {
    profileEntries = NodeFS.readdirSync(antigravityRoot, { withFileTypes: true });
  } catch {
    profileEntries = [];
  }
  const profiles = [];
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
    const extraFiles = [];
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
        totalBytes: profileBytes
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
    totalBytes
  };
}
function hasLegacyImportReceipt(targetStateDir) {
  return NodeFS.existsSync(NodePath.join(targetStateDir, LEGACY_IMPORT_RECEIPT_FILENAME));
}
function measurePathStats(targetPath) {
  if (!NodeFS.existsSync(targetPath)) return { fileCount: 0, totalBytes: 0 };
  const stat = NodeFS.statSync(targetPath);
  if (stat.isFile()) {
    return { fileCount: 1, totalBytes: stat.size };
  }
  if (!stat.isDirectory()) return { fileCount: 0, totalBytes: 0 };
  let fileCount = 0;
  let totalBytes = 0;
  const stack = [targetPath];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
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
        }
      }
    }
  }
  return { fileCount, totalBytes };
}
function inspectSqliteCountsReadOnly(dbPath) {
  if (!NodeFS.existsSync(dbPath)) {
    return { compatible: false, projectCount: null, threadCount: null };
  }
  let db;
  try {
    db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    const tableSet = new Set(tables.map((t) => t.name));
    const projectTable = tableSet.has("projection_projects") ? "projection_projects" : tableSet.has("projects") ? "projects" : null;
    const threadTable = tableSet.has("orchestration_v2_projection_threads") ? "orchestration_v2_projection_threads" : tableSet.has("projection_threads") ? "projection_threads" : tableSet.has("threads") ? "threads" : null;
    const projectCount = projectTable ? Number(
      db.prepare(`SELECT COUNT(*) AS cnt FROM ${projectTable}`).get()?.cnt ?? 0
    ) : null;
    const threadCount = threadTable ? Number(
      db.prepare(`SELECT COUNT(*) AS cnt FROM ${threadTable}`).get()?.cnt ?? 0
    ) : null;
    return {
      compatible: tableSet.size > 0,
      projectCount,
      threadCount
    };
  } catch {
    return { compatible: false, projectCount: null, threadCount: null };
  } finally {
    db?.close();
  }
}
function scanLegacySourceReadOnly(input) {
  const brand = input.brand ?? inferLegacySourceBrand(input.baseDir);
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
      excludedTelemetryItems: []
    };
  }
  const userdataDir = resolveUserdataDir(input.baseDir);
  const supplementarySources = resolveSupplementarySources(
    input.baseDir,
    input.supplementarySourceDirs
  );
  const excludedTelemetryItems = [];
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
  const categories = [
    {
      category: "settings",
      available: settingsFiles > 0,
      fileCount: settingsFiles,
      totalBytes: settingsBytes,
      detail: "settings.json / client-settings.json / desktop-settings.json"
    },
    {
      category: "keybindings",
      available: keybindingsStat.fileCount > 0,
      fileCount: keybindingsStat.fileCount,
      totalBytes: keybindingsStat.totalBytes,
      detail: "keybindings.json"
    },
    {
      category: "themes",
      available: themesStat.fileCount > 0,
      fileCount: themesStat.fileCount,
      totalBytes: themesStat.totalBytes,
      detail: "themes/"
    },
    {
      category: "stateDb",
      available: stateDbStat.fileCount > 0,
      fileCount: stateDbStat.fileCount,
      totalBytes: stateDbStat.totalBytes,
      detail: sqliteMeta.projectCount !== null || sqliteMeta.threadCount !== null ? `statev2.sqlite (${sqliteMeta.projectCount ?? 0} projects, ${sqliteMeta.threadCount ?? 0} threads)` : "statev2.sqlite"
    },
    {
      category: "attachments",
      available: attachmentsStat.fileCount > 0,
      fileCount: attachmentsStat.fileCount,
      totalBytes: attachmentsStat.totalBytes,
      detail: "attachments/"
    },
    {
      category: "usageDb",
      available: usageDbStat.fileCount > 0,
      fileCount: usageDbStat.fileCount,
      totalBytes: usageDbStat.totalBytes,
      detail: "usage-estimates.sqlite"
    },
    {
      category: "secrets",
      available: secretsStat.fileCount > 0,
      fileCount: secretsStat.fileCount,
      totalBytes: secretsStat.totalBytes,
      detail: "secrets/ (provider keys only, excludes clerk & telemetry)"
    },
    {
      category: "providerAuth",
      available: providerAuthMeta.available,
      fileCount: providerAuthMeta.fileCount,
      totalBytes: providerAuthMeta.totalBytes,
      detail: formatProviderAuthDetail(providerAuthMeta)
    },
    {
      category: "acpRuntime",
      available: acpMeta.available,
      fileCount: acpMeta.fileCount,
      totalBytes: acpMeta.totalBytes,
      detail: acpMeta.available ? `Antigravity ACP${acpMeta.version ? ` v${acpMeta.version}` : ""} (${acpMeta.platformArch})` : `Antigravity ACP (${acpMeta.platformArch})`
    },
    {
      category: "antigravitySessions",
      available: antigravitySessionsMeta.available,
      fileCount: antigravitySessionsMeta.fileCount,
      totalBytes: antigravitySessionsMeta.totalBytes,
      detail: antigravitySessionsMeta.available ? `${antigravitySessionsMeta.profileCount} Antigravity ${antigravitySessionsMeta.profileCount === 1 ? "profile" : "profiles"} (conversations + brain)` : "Antigravity conversations/ & brain/"
    }
  ];
  return {
    brand,
    baseDir: input.baseDir,
    userdataDir,
    exists: true,
    schemaCompatible: sqliteMeta.compatible || settingsFiles > 0 || keybindingsStat.fileCount > 0 || providerAuthMeta.available || acpMeta.available || antigravitySessionsMeta.available,
    projectCount: sqliteMeta.projectCount,
    threadCount: sqliteMeta.threadCount,
    categories,
    excludedTelemetryItems
  };
}
function discoverLegacySourcesReadOnly(homeDir = NodeOS.homedir()) {
  const candidates = resolveLegacyReadOnlyImportCandidates(homeDir, NodePath.join);
  return candidates.map(
    (c) => scanLegacySourceReadOnly({ baseDir: c.baseDir, brand: c.sourceBrand })
  );
}
async function copyFileSafe(src, dest, overwrite) {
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
async function copyDirectorySafe(srcDir, destDir, overwrite) {
  if (!NodeFS.existsSync(srcDir)) return { filesCopied: 0, bytesCopied: 0 };
  let filesCopied = 0;
  let bytesCopied = 0;
  const walk = async (currentSrc, currentDest) => {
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
var snapshotBatchWorkerSource = `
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
var SQLITE_HEADER_MAGIC = Buffer.from("SQLite format 3\0", "ascii");
function isSqliteDatabaseFile(filePath) {
  let fd;
  try {
    fd = NodeFS.openSync(filePath, "r");
    const header = Buffer.alloc(16);
    const bytesRead = NodeFS.readSync(fd, header, 0, 16, 0);
    return bytesRead === 16 && header.equals(SQLITE_HEADER_MAGIC);
  } catch {
    return false;
  } finally {
    if (fd !== void 0) {
      try {
        NodeFS.closeSync(fd);
      } catch {
      }
    }
  }
}
async function snapshotSqliteBatchReadOnly(pairs) {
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
    await new Promise((resolve2, reject) => {
      const worker = new NodeWorkerThreads.Worker(snapshotBatchWorkerSource, {
        eval: true,
        workerData: { items }
      });
      worker.once("error", reject);
      worker.once("exit", (code) => {
        if (code === 0) resolve2();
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
async function snapshotSqliteReadOnly(sourceDbPath, destinationPath) {
  const res = await snapshotSqliteBatchReadOnly([{ sourceDbPath, destinationPath }]);
  return res.bytesCopied;
}
var activeImportTargets = /* @__PURE__ */ new Set();
async function runLegacyReadOnlyImport(options) {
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
async function copyLegacyCategories(options) {
  const sourceUserdataDir = resolveUserdataDir(options.sourceBaseDir);
  const sourceBrand = options.sourceBrand ?? inferLegacySourceBrand(options.sourceBaseDir);
  if (NodePath.resolve(sourceUserdataDir) === NodePath.resolve(options.targetStateDir)) {
    throw new Error("Source and target CoByte userdata directories must be distinct.");
  }
  NodeFS.mkdirSync(options.targetStateDir, { recursive: true });
  const overwrite = options.overwrite ?? false;
  const deferLockedStateDb = options.deferLockedStateDb ?? false;
  const outcomes = [];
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
          targetPath: options.targetStateDir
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
            targetPath: dest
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
            targetPath: destDir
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
            targetPath: targetDb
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
            targetPath: stagedPath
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
            targetPath: targetDb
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
            targetPath: targetDb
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
            targetPath: stagedPath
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
            targetPath: targetDb
          });
        }
        break;
      }
      case "providerAuth": {
        const supplementarySources = resolveSupplementarySources(
          options.sourceBaseDir,
          options.supplementarySourceDirs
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
          targetPath: targetProvidersDir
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
          "antigravity"
        );
        if (isSymbolicLinkSafe(targetAntigravityDir)) {
          throw new Error("Target Antigravity directory must not be a symbolic link.");
        }
        let filesCopied = 0;
        let bytesCopied = 0;
        const sqlitePairs = [];
        const prepareSqliteDestination = async (destDb) => {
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
            "antigravity-acp"
          );
          if (isSymbolicLinkSafe(targetAcpDir) || isSymbolicLinkSafe(NodePath.dirname(targetAcpDir))) {
            continue;
          }
          if (profile.hasConversations) {
            const srcConvDir = NodePath.join(profile.sourceAcpDir, "conversations");
            const destConvDir = NodePath.join(targetAcpDir, "conversations");
            if (!isSymbolicLinkSafe(destConvDir)) {
              await NodeFS.promises.mkdir(destConvDir, { recursive: true });
              for (const entry of await NodeFS.promises.readdir(srcConvDir, {
                withFileTypes: true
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
            if (isSqliteDatabaseFile(srcDb) && await prepareSqliteDestination(destDb)) {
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
          targetPath: targetAntigravityDir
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
          acpMeta.platformArch
        );
        if (NodePath.resolve(acpMeta.sourceManagedDir) === NodePath.resolve(targetManagedDir)) {
          throw new Error(
            "Source and target Antigravity ACP runtime directories must be distinct."
          );
        }
        const targetVersionsDir = NodePath.join(targetManagedDir, "versions");
        const targetVersionDir = NodePath.join(targetVersionsDir, acpMeta.releaseId);
        const targetActivePath = NodePath.join(targetManagedDir, "active.json");
        if (isSymbolicLinkSafe(targetManagedDir) || isSymbolicLinkSafe(targetVersionsDir) || isSymbolicLinkSafe(targetVersionDir) || isSymbolicLinkSafe(targetActivePath)) {
          throw new Error("Target Antigravity ACP runtime path must not be a symbolic link.");
        }
        const versionRes = await copyDirectorySafe(
          acpMeta.sourceVersionDir,
          targetVersionDir,
          overwrite
        );
        const activeRes = await copyFileSafe(
          NodePath.join(acpMeta.sourceManagedDir, "active.json"),
          targetActivePath,
          overwrite
        );
        const filesCopied = versionRes.filesCopied + (activeRes.copied ? 1 : 0);
        const bytesCopied = versionRes.bytesCopied + activeRes.bytes;
        if (filesCopied > 0 && deferLockedStateDb) {
          restartRequired = true;
        }
        outcomes.push({
          category,
          status: filesCopied > 0 ? "imported" : "skipped-exists",
          filesCopied,
          bytesCopied,
          targetPath: targetManagedDir
        });
        break;
      }
    }
  }
  const report = {
    sourceBrand,
    sourceBaseDir: options.sourceBaseDir,
    sourceUserdataDir,
    targetStateDir: options.targetStateDir,
    importedAt: (/* @__PURE__ */ new Date()).toISOString(),
    sourceReadOnlyVerified: true,
    restartRequired,
    outcomes
  };
  const receiptPath = NodePath.join(options.targetStateDir, LEGACY_IMPORT_RECEIPT_FILENAME);
  NodeFS.writeFileSync(receiptPath, JSON.stringify(report, null, 2), "utf8");
  return report;
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  discoverLegacySourcesReadOnly,
  hasLegacyImportReceipt,
  inferLegacySourceBrand,
  resolveAcpPlatformArch,
  runLegacyReadOnlyImport,
  scanLegacySourceReadOnly
});
