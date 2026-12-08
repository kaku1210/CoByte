/* oxlint-disable cobyte/no-global-process-runtime -- Packaging must compare the build host with the executable target. */
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");

function parseSafeFeedUrl(raw, allowSearch) {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return undefined;
  const url = URL.parse(trimmed);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    (!allowSearch && url.search)
  ) {
    throw new Error(`Invalid HTTPS desktop update feed URL: ${trimmed}`);
  }
  return url.href;
}

function parseSafeGitHubRepository(raw) {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/[\r\n]/.test(trimmed)) {
    throw new Error(`Invalid desktop stable update repository: ${trimmed}`);
  }
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(trimmed);
  if (!match || match[1] === "." || match[1] === ".." || match[2] === "." || match[2] === "..") {
    throw new Error(`Invalid desktop stable update repository: ${trimmed}`);
  }
  return `${match[1]}/${match[2]}`;
}

function injectAppUpdateFeedUrls(resourcesDir, env = process.env) {
  const appUpdateYmlPath = path.join(resourcesDir, "app-update.yml");
  if (!fs.existsSync(appUpdateYmlPath)) {
    return false;
  }
  const existing = fs.readFileSync(appUpdateYmlPath, "utf8");
  const providerMatch = /^\s*provider:\s*(.+?)\s*$/m.exec(existing);
  const provider = providerMatch
    ? providerMatch[1]
        .replace(/^['"]|['"]$/g, "")
        .trim()
        .toLowerCase()
    : "";
  const betaFeedUrl = parseSafeFeedUrl(env.COBYTE_APP_UPDATE_BETA_FEED_URL, true);
  const internalFeedUrl = parseSafeFeedUrl(env.COBYTE_APP_UPDATE_INTERNAL_FEED_URL, false);
  const stableUpdateRepository = parseSafeGitHubRepository(env.COBYTE_APP_UPDATE_STABLE_REPOSITORY);
  if (provider !== "github" && !stableUpdateRepository) {
    throw new Error(
      `Missing or invalid COBYTE_APP_UPDATE_STABLE_REPOSITORY while patching non-GitHub app-update.yml (provider=${provider || "unknown"}).`,
    );
  }
  if (!betaFeedUrl && !internalFeedUrl && !stableUpdateRepository) {
    return false;
  }
  const lines = existing
    .split(/\r?\n/)
    .filter(
      (line) =>
        line.length > 0 &&
        !/^(?:betaUpdateFeedUrl|internalUpdateFeedUrl|stableUpdateRepository):/.test(line),
    );
  if (betaFeedUrl) {
    lines.push(`betaUpdateFeedUrl: ${betaFeedUrl}`);
  }
  if (internalFeedUrl) {
    lines.push(`internalUpdateFeedUrl: ${internalFeedUrl}`);
  }
  if (stableUpdateRepository) {
    lines.push(`stableUpdateRepository: ${stableUpdateRepository}`);
  }
  fs.writeFileSync(appUpdateYmlPath, `${lines.join("\n")}\n`, "utf8");
  console.log(
    `[app-update-yml] Injected channel feed metadata (beta=${Boolean(betaFeedUrl)}, internal=${Boolean(internalFeedUrl)}, stableRepo=${Boolean(stableUpdateRepository)})`,
  );
  return true;
}

function resolveResourcesDir(appOutDir, electronPlatformName, product) {
  if (typeof appOutDir !== "string" || appOutDir.length === 0) {
    return undefined;
  }
  if (electronPlatformName === "darwin") {
    return typeof product === "string" && product.length > 0
      ? path.join(appOutDir, `${product}.app`, "Contents", "Resources")
      : undefined;
  }
  return path.join(appOutDir, "resources");
}

// Run against the final ASAR layout: after EXE editing on Windows, before signing on macOS.
async function prepareServerCompileCache({ appOutDir, electronPlatformName, arch, packager }) {
  if (!["darwin", "win32", "linux"].includes(electronPlatformName)) {
    console.log(`[server-compile-cache] Skipping unsupported target ${electronPlatformName}`);
    return;
  }
  const product = packager?.appInfo?.productFilename;
  const resources = resolveResourcesDir(appOutDir, electronPlatformName, product);
  // Inject channel feed URLs before untrusted-bundle or cross-arch early returns when layout metadata is available.
  if (resources) {
    injectAppUpdateFeedUrls(resources, process.env);
  }
  // Generating the cache runs the bundle, and a PR preview's bundle must never run next to signing secrets.
  if (process.env.COBYTE_DESKTOP_UNTRUSTED_BUNDLE === "true") {
    console.log("[server-compile-cache] Skipping untrusted bundle");
    return;
  }
  const targetArch = ["ia32", "x64", "armv7l", "arm64", "universal"][arch];
  const runsWithRosetta =
    electronPlatformName === "darwin" &&
    process.platform === "darwin" &&
    process.arch === "arm64" &&
    targetArch === "x64";
  if (
    electronPlatformName !== process.platform ||
    (targetArch !== process.arch && !runsWithRosetta)
  ) {
    console.log(
      `[server-compile-cache] Skipping unexecutable target ${electronPlatformName}/${targetArch}`,
    );
    return;
  }
  const executable =
    electronPlatformName === "darwin"
      ? path.join(appOutDir, `${product}.app`, "Contents", "MacOS", product)
      : path.join(
          appOutDir,
          electronPlatformName === "win32" ? `${product}.exe` : packager.executableName,
        );
  const helper = path.join(
    resources,
    "app.asar",
    "apps/desktop/dist-electron/serverCompileCache.cjs",
  );
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
  for (const name of Object.keys(env)) {
    if (name.startsWith("NODE_") || name.startsWith("COBYTE_")) delete env[name];
  }
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "t3-release-cache-"));
  env.COBYTE_HOME = state;
  let result;
  try {
    // Run a script file, not -e: -e defines a global __filename of "[eval]", which
    // @effect/platform-node passes to createRequire and fails on.
    const runner = path.join(state, "prepare-server-compile-cache-runner.cjs");
    fs.writeFileSync(
      runner,
      `require(${JSON.stringify(helper)}).generatePreparedServerCache(${JSON.stringify(resources)}).then(()=>process.exit(0),e=>{console.error(e);process.exit(1)})`,
    );
    result = spawnSync(executable, [runner], { env, encoding: "utf8", timeout: 120000 });
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
  if (result.status !== 0)
    throw new Error(`Server compile cache generation failed: ${result.error || result.stderr}`);
  console.log("[server-compile-cache] Prepared server bytecode with packaged Electron");
}

prepareServerCompileCache.injectAppUpdateFeedUrls = injectAppUpdateFeedUrls;
module.exports = prepareServerCompileCache;
