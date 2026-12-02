#!/usr/bin/env node
/* oxlint-disable cobyte/no-global-process-runtime -- Standalone zero-dependency Node CLI runs outside an Effect runtime. */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeZlib from "node:zlib";
import {
  buildDocumentPolicy,
  buildPagesHeaders,
  framePolicy,
} from "../../../apps/remote/headers.mjs";
import { APP_CSP, FRAME_CSP } from "../src/security.ts";

const MAX_REMOTE_GZIP_BYTES = 120 * 1024;
const REQUIRED_STATIC_FILES = [
  "index.html",
  "module.html",
  "module-frame.js",
  "manifest.webmanifest",
  "offline-worker.js",
  "icon.svg",
  "_headers",
  ".nojekyll",
];
const MODULE_FRAME_PATHS = ["/module", "/module.html", "/remote/module", "/remote/module.html"];

// Detect accidental Effect runtime bundling without false-positives on ordinary words like "side effect".
const EFFECT_BUNDLE_PATTERNS = [
  /(?:^|["'/\s])node_modules\/(?:effect|@effect\/[^/"'\s]+)/u,
  /Symbol\.for\(\s*["']effect\/[^"']+["']\s*\)/u,
  /["']@effect\/(?:platform|schema|vitest|experimental|sql)[^"']*["']/u,
  /\bfrom\s+["'](?:effect(?:\/[^"']*)?|@effect\/[^"']+)["']/u,
];

const EXTERNAL_HTML_TAG_PATTERN =
  /<(?:script|link)\b[^>]*\b(?:src|href)\s*=\s*["']\s*https?:\/\//iu;

const FORBIDDEN_WRANGLER_SECRET_PATTERN =
  /^\s*(?:COBYTE_RELAY_HOST_TOKEN|[A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PRIVATE_KEY)[A-Z0-9_]*)\s*=/iu;

/**
 * Resolve a bare HTTPS origin for split-origin static hosting, matching apps/remote/vite.config.ts.
 * @param {string | undefined} raw
 */
export function normalizeApiOrigin(raw) {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return "";
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      "API origin must be a bare HTTPS origin such as https://cobyte-relay.example.workers.dev",
    );
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(
      "API origin must be a bare HTTPS origin such as https://cobyte-relay.example.workers.dev",
    );
  }
  return parsed.origin;
}

/**
 * Strip inline TOML comments outside quoted strings.
 * @param {string} line
 */
function stripTomlComment(line) {
  let quote = "";
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Minimal deterministic TOML parser covering wrangler.toml tables, arrays of tables, strings, booleans, and string arrays.
 * @param {string} source
 */
export function parseSimpleToml(source) {
  /** @type {Record<string, unknown>} */
  const root = {};
  /** @type {Record<string, unknown>} */
  let current = root;
  const lines = source.split(/\r?\n/u);

  for (let idx = 0; idx < lines.length; idx += 1) {
    const cleaned = stripTomlComment(lines[idx] ?? "").trim();
    if (!cleaned) continue;

    if (cleaned.startsWith("[[") && cleaned.endsWith("]]")) {
      const pathParts = cleaned
        .slice(2, -2)
        .split(".")
        .map((part) => part.trim())
        .filter(Boolean);
      /** @type {Record<string, unknown>} */
      let cursor = root;
      for (let p = 0; p < pathParts.length - 1; p += 1) {
        const key = pathParts[p];
        if (!key) continue;
        if (typeof cursor[key] !== "object" || cursor[key] === null || Array.isArray(cursor[key])) {
          cursor[key] = {};
        }
        cursor = /** @type {Record<string, unknown>} */ (cursor[key]);
      }
      const leaf = pathParts[pathParts.length - 1];
      if (!leaf) throw new Error(`Invalid TOML array-of-tables header on line ${idx + 1}`);
      if (!Array.isArray(cursor[leaf])) {
        cursor[leaf] = [];
      }
      /** @type {Record<string, unknown>} */
      const item = {};
      /** @type {Array<unknown>} */ (cursor[leaf]).push(item);
      current = item;
      continue;
    }

    if (cleaned.startsWith("[") && cleaned.endsWith("]")) {
      const pathParts = cleaned
        .slice(1, -1)
        .split(".")
        .map((part) => part.trim())
        .filter(Boolean);
      /** @type {Record<string, unknown>} */
      let cursor = root;
      for (const key of pathParts) {
        if (typeof cursor[key] !== "object" || cursor[key] === null || Array.isArray(cursor[key])) {
          cursor[key] = {};
        }
        cursor = /** @type {Record<string, unknown>} */ (cursor[key]);
      }
      current = cursor;
      continue;
    }

    const eqIndex = cleaned.indexOf("=");
    if (eqIndex <= 0) {
      throw new Error(`Invalid TOML assignment on line ${idx + 1}: ${cleaned}`);
    }
    const key = cleaned.slice(0, eqIndex).trim();
    const rawValue = cleaned.slice(eqIndex + 1).trim();
    current[key] = parseTomlValue(rawValue, idx + 1);
  }

  return root;
}

/**
 * @param {string} raw
 * @param {number} lineNumber
 * @returns {unknown}
 */
function parseTomlValue(raw, lineNumber) {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (/^-?\d+$/u.test(raw)) return Number(raw);
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    return raw.slice(1, -1);
  }
  if (raw.startsWith("[") && raw.endsWith("]")) {
    const inner = raw.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(",").map((part) => parseTomlValue(part.trim(), lineNumber));
  }
  throw new Error(`Unsupported TOML value on line ${lineNumber}: ${raw}`);
}

/**
 * Validate wrangler.toml security, zero-telemetry, Durable Objects free-plan SQLite migration, and optional [assets] rules.
 * @param {string} tomlText
 * @param {{ readonly baseDir: string; readonly requireAssets?: boolean; readonly expectedAssetsDir?: string }} options
 */
export function validateWranglerToml(tomlText, options) {
  /** @type {string[]} */
  const errors = [];
  const lines = tomlText.split(/\r?\n/u);

  for (let i = 0; i < lines.length; i += 1) {
    const cleaned = stripTomlComment(lines[i] ?? "").trim();
    if (!cleaned) continue;
    if (FORBIDDEN_WRANGLER_SECRET_PATTERN.test(cleaned)) {
      errors.push(`wrangler.toml line ${i + 1} must never contain plaintext secrets: ${cleaned}`);
    }
  }

  /** @type {Record<string, unknown>} */
  let parsed = {};
  try {
    parsed = parseSimpleToml(tomlText);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
    return { ok: false, errors, parsed };
  }

  if (typeof parsed.name !== "string" || parsed.name.trim().length === 0) {
    errors.push("wrangler.toml must define a non-empty worker `name`.");
  }
  if (typeof parsed.main !== "string" || parsed.main.trim().length === 0) {
    errors.push("wrangler.toml must define `main`.");
  } else {
    const entryPath = NodePath.resolve(options.baseDir, parsed.main);
    if (!NodeFS.existsSync(entryPath)) {
      errors.push(`wrangler.toml main entrypoint does not exist: ${parsed.main}`);
    }
  }
  if (
    typeof parsed.compatibility_date !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/u.test(parsed.compatibility_date)
  ) {
    errors.push("wrangler.toml must define `compatibility_date` in YYYY-MM-DD format.");
  }

  const flags = Array.isArray(parsed.compatibility_flags) ? parsed.compatibility_flags : [];
  if (!flags.includes("enable_request_signal")) {
    errors.push("wrangler.toml must include `enable_request_signal` in `compatibility_flags`.");
  }

  const observability =
    typeof parsed.observability === "object" && parsed.observability !== null
      ? /** @type {Record<string, unknown>} */ (parsed.observability)
      : null;
  if (!observability || observability.enabled !== false) {
    errors.push(
      "wrangler.toml must explicitly set `[observability] enabled = false` for zero telemetry.",
    );
  }

  const durableObjects =
    typeof parsed.durable_objects === "object" && parsed.durable_objects !== null
      ? /** @type {Record<string, unknown>} */ (parsed.durable_objects)
      : null;
  const bindings = Array.isArray(durableObjects?.bindings) ? durableObjects.bindings : [];
  const hasRelayHubBinding = bindings.some(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      /** @type {Record<string, unknown>} */ (entry).name === "RELAY_HUB" &&
      /** @type {Record<string, unknown>} */ (entry).class_name === "RelayHub",
  );
  if (!hasRelayHubBinding) {
    errors.push("wrangler.toml must bind Durable Object `RELAY_HUB` to class `RelayHub`.");
  }

  const migrations = Array.isArray(parsed.migrations) ? parsed.migrations : [];
  const hasSqliteMigration = migrations.some((entry) => {
    if (typeof entry !== "object" || entry === null) return false;
    const classes = /** @type {Record<string, unknown>} */ (entry).new_sqlite_classes;
    return Array.isArray(classes) && classes.includes("RelayHub");
  });
  if (!hasSqliteMigration) {
    errors.push(
      'wrangler.toml must declare `new_sqlite_classes = ["RelayHub"]` for Cloudflare Workers Free Plan compatibility.',
    );
  }

  const assets =
    typeof parsed.assets === "object" && parsed.assets !== null
      ? /** @type {Record<string, unknown>} */ (parsed.assets)
      : null;
  if (options.requireAssets && !assets) {
    errors.push("Co-hosted wrangler config must define `[assets]` with `run_worker_first = true`.");
  }
  if (assets) {
    if (assets.binding !== "ASSETS") {
      errors.push('wrangler `[assets]` must set `binding = "ASSETS"`.');
    }
    if (assets.run_worker_first !== true) {
      errors.push(
        "wrangler `[assets]` must keep `run_worker_first = true` to enforce query rejection, dotfile blocking, and CSP headers.",
      );
    }
    if (typeof assets.directory !== "string" || assets.directory.trim().length === 0) {
      errors.push("wrangler `[assets]` must set `directory`.");
    } else {
      const resolvedAssets = NodePath.resolve(options.baseDir, assets.directory);
      if (!NodeFS.existsSync(resolvedAssets)) {
        errors.push(`wrangler [assets].directory does not exist: ${assets.directory}`);
      }
      if (
        options.expectedAssetsDir &&
        NodePath.resolve(resolvedAssets) !== NodePath.resolve(options.expectedAssetsDir)
      ) {
        errors.push(
          `wrangler [assets].directory (${resolvedAssets}) does not match staged assets directory (${options.expectedAssetsDir}).`,
        );
      }
    }
  }

  return { ok: errors.length === 0, errors, parsed };
}

/**
 * Parse a Cloudflare Pages `_headers` file into path -> header lines.
 * @param {string} content
 */
export function parseHeadersFile(content) {
  /** @type {Map<string, Array<{ name: string; value: string; detach: boolean }>>} */
  const sections = new Map();
  /** @type {string | null} */
  let currentPath = null;

  for (const rawLine of content.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (!/^\s/u.test(rawLine)) {
      currentPath = trimmed;
      if (!sections.has(currentPath)) sections.set(currentPath, []);
      continue;
    }
    if (!currentPath) continue;
    if (trimmed.startsWith("!")) {
      const name = trimmed.slice(1).trim();
      sections.get(currentPath)?.push({ name, value: "", detach: true });
      continue;
    }
    const colon = trimmed.indexOf(":");
    if (colon <= 0) continue;
    const name = trimmed.slice(0, colon).trim();
    const value = trimmed.slice(colon + 1).trim();
    sections.get(currentPath)?.push({ name, value, detach: false });
  }
  return sections;
}

/**
 * Verify staged static PWA assets, `_headers`, CSP, `/module` iframe framing rules, zero sourcemaps,
 * gzip bundle budget (<= 120 KiB), and zero `effect` runtime leakage.
 * @param {string} assetsDir
 * @param {{ readonly apiOrigin?: string }} [options]
 */
export async function verifyStagedAssets(assetsDir, options = {}) {
  const apiOrigin = normalizeApiOrigin(options.apiOrigin);
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const jsFiles = [];
  /** @type {string[]} */
  const cssFiles = [];
  let totalGzipBytes = 0;
  let totalRawBytes = 0;
  let fileCount = 0;

  if (!NodeFS.existsSync(assetsDir)) {
    return {
      ok: false,
      errors: [`Staged assets directory does not exist: ${assetsDir}`],
      fileCount: 0,
      totalRawBytes: 0,
      totalGzipBytes: 0,
    };
  }

  for (const required of REQUIRED_STATIC_FILES) {
    if (!NodeFS.existsSync(NodePath.join(assetsDir, required))) {
      errors.push(`Missing required staged static file: ${required}`);
    }
  }

  for (const entry of await NodeFSP.readdir(assetsDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const absPath = NodePath.resolve(entry.parentPath, entry.name);
    const relPath = NodePath.relative(assetsDir, absPath).replaceAll("\\", "/");
    const raw = await NodeFSP.readFile(absPath);
    fileCount += 1;
    totalRawBytes += raw.byteLength;
    totalGzipBytes += NodeZlib.gzipSync(raw).byteLength;

    if (relPath.endsWith(".map")) {
      errors.push(`Production static assets must not include sourcemaps: ${relPath}`);
    }
    if (relPath.endsWith(".js") || relPath.endsWith(".mjs")) {
      jsFiles.push(relPath);
      const text = raw.toString("utf8");
      for (const pattern of EFFECT_BUNDLE_PATTERNS) {
        if (pattern.test(text)) {
          errors.push(`Zero-effect bundle invariant violated in ${relPath} (matched ${pattern})`);
          break;
        }
      }
    }
    if (relPath.endsWith(".css")) {
      cssFiles.push(relPath);
    }
    if (relPath === "index.html" || relPath === "module.html") {
      const html = raw.toString("utf8");
      if (EXTERNAL_HTML_TAG_PATTERN.test(html)) {
        errors.push(`External script/stylesheet URL forbidden in ${relPath}`);
      }
    }
  }

  if (!jsFiles.some((file) => file.startsWith("assets/"))) {
    errors.push("Expected at least one compiled JS bundle under assets/.");
  }
  if (!cssFiles.some((file) => file.startsWith("assets/"))) {
    errors.push("Expected at least one compiled CSS bundle under assets/.");
  }
  if (totalGzipBytes > MAX_REMOTE_GZIP_BYTES) {
    errors.push(
      `Staged remote PWA bundle exceeds 120 KiB gzip budget: ${totalGzipBytes} bytes > ${MAX_REMOTE_GZIP_BYTES} bytes.`,
    );
  }

  // Verify `_headers` matches exact app CSP and `/module` iframe sandbox isolation policy.
  const headersPath = NodePath.join(assetsDir, "_headers");
  if (NodeFS.existsSync(headersPath)) {
    const headersText = await NodeFSP.readFile(headersPath, "utf8");
    const expectedAppCsp = buildDocumentPolicy(apiOrigin);
    const expectedHeaders = buildPagesHeaders(apiOrigin).trim();
    const sections = parseHeadersFile(headersText);

    const rootRules = sections.get("/*") ?? [];
    const rootCsp = rootRules.find(
      (rule) => !rule.detach && rule.name.toLowerCase() === "content-security-policy",
    )?.value;
    if (rootCsp !== expectedAppCsp) {
      errors.push(
        `_headers /* Content-Security-Policy mismatch.\n  expected: ${expectedAppCsp}\n  actual:   ${rootCsp ?? "<missing>"}`,
      );
    }
    for (const [headerName, expectedValue] of [
      ["referrer-policy", "no-referrer"],
      ["x-content-type-options", "nosniff"],
      ["cache-control", "no-store"],
    ]) {
      const actual = rootRules.find(
        (rule) => !rule.detach && rule.name.toLowerCase() === headerName,
      )?.value;
      if (actual !== expectedValue) {
        errors.push(`_headers /* missing or mismatched ${headerName}: ${actual ?? "<missing>"}`);
      }
    }

    for (const framePath of MODULE_FRAME_PATHS) {
      const rules = sections.get(framePath) ?? [];
      const hasDetach = rules.some(
        (rule) => rule.detach && rule.name.toLowerCase() === "content-security-policy",
      );
      const actualFrameCsp = rules.find(
        (rule) => !rule.detach && rule.name.toLowerCase() === "content-security-policy",
      )?.value;
      if (!hasDetach) {
        errors.push(
          `_headers ${framePath} must detach inherited CSP via "! Content-Security-Policy".`,
        );
      }
      if (actualFrameCsp !== framePolicy) {
        errors.push(
          `_headers ${framePath} Content-Security-Policy must match framePolicy with sandbox allow-scripts.`,
        );
      }
    }

    if (headersText.trim() !== expectedHeaders) {
      errors.push("_headers file drifted from apps/remote/headers.mjs buildPagesHeaders().");
    }
  }

  // Ensure Worker CSP constants remain strictly synchronized with apps/remote/headers.mjs.
  if (!apiOrigin && APP_CSP !== buildDocumentPolicy("")) {
    errors.push("Worker APP_CSP drifted from apps/remote/headers.mjs documentPolicy.");
  }
  if (FRAME_CSP !== framePolicy) {
    errors.push("Worker FRAME_CSP drifted from apps/remote/headers.mjs framePolicy.");
  }

  return {
    ok: errors.length === 0,
    errors,
    fileCount,
    totalRawBytes,
    totalGzipBytes,
    jsFiles,
    cssFiles,
  };
}

/**
 * Build a co-hosted wrangler TOML config referencing the staged assets directory with run_worker_first = true,
 * without mutating the committed wrangler.toml used by one-click GitHub Worker deploys.
 * @param {string} baseToml
 * @param {{ readonly mainRelative: string; readonly assetsDirRelative: string }} paths
 */
export function buildCohostedWranglerConfig(baseToml, paths) {
  const normalizedMain = paths.mainRelative.replaceAll("\\", "/");
  const normalizedAssets = paths.assetsDirRelative.replaceAll("\\", "/");

  let rewritten = baseToml.replace(
    /^(\s*main\s*=\s*)["'][^"']+["']/mu,
    `$1${JSON.stringify(normalizedMain)}`,
  );

  // Strip any active [assets] block before appending the verified co-hosted block.
  const lines = rewritten.split(/\r?\n/u);
  /** @type {string[]} */
  const filtered = [];
  let inAssetsSection = false;
  for (const line of lines) {
    const trimmed = stripTomlComment(line).trim();
    if (/^\[\[?[^\]]+\]?\]$/u.test(trimmed)) {
      inAssetsSection = trimmed === "[assets]";
    }
    if (!inAssetsSection) {
      filtered.push(line);
    }
  }
  rewritten = filtered.join("\n").trimEnd();

  return [
    "# Auto-generated by scripts/stage-deploy.mjs for local co-hosted staging/deploy.",
    "# Do not commit; .wrangler/ is gitignored.",
    rewritten,
    "",
    "[assets]",
    `directory = ${JSON.stringify(normalizedAssets)}`,
    'binding = "ASSETS"',
    "run_worker_first = true",
    "",
  ].join("\n");
}

/**
 * Verify Worker TypeScript sources contain no Node built-ins or Effect runtime imports.
 * @param {string} srcDir
 */
export async function verifyWorkerSources(srcDir) {
  /** @type {string[]} */
  const errors = [];
  for (const entry of await NodeFSP.readdir(srcDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
    const absPath = NodePath.resolve(entry.parentPath, entry.name);
    const relPath = NodePath.relative(srcDir, absPath).replaceAll("\\", "/");
    const content = await NodeFSP.readFile(absPath, "utf8");
    if (/\bfrom\s+["']node:[^"']+["']/u.test(content)) {
      errors.push(`Worker source ${relPath} must not import Node built-ins (node:*).`);
    }
    if (/\bfrom\s+["'](?:effect(?:\/[^"']*)?|@effect\/[^"']+)["']/u.test(content)) {
      errors.push(`Worker source ${relPath} must not import Effect runtime.`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Resolve a locally installed wrangler executable without triggering implicit network downloads.
 * @param {string} relayDir
 * @param {string} repoRoot
 * @param {string | undefined} explicitBin
 */
export function resolveWranglerExecutable(relayDir, repoRoot, explicitBin) {
  if (explicitBin) return explicitBin;
  const isWin = NodeOS.platform() === "win32";
  const binNames = isWin ? ["wrangler.cmd", "wrangler.exe"] : ["wrangler"];
  const candidateDirs = [
    NodePath.join(relayDir, "node_modules", ".bin"),
    NodePath.join(repoRoot, "node_modules", ".bin"),
  ];
  for (const dir of candidateDirs) {
    for (const name of binNames) {
      const full = NodePath.join(dir, name);
      if (NodeFS.existsSync(full)) return full;
    }
  }
  const locator = isWin ? "where.exe" : "which";
  const found = NodeChildProcess.spawnSync(locator, ["wrangler"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (found.status === 0 && found.stdout.trim()) {
    return found.stdout.trim().split(/\r?\n/u)[0]?.trim() ?? null;
  }
  return null;
}

/**
 * Spawn a command cross-platform, handling Windows `.cmd` / `.bat` shims safely.
 * @param {string} executable
 * @param {string[]} args
 * @param {{ readonly cwd: string; readonly env?: NodeJS.ProcessEnv; readonly stdio?: "inherit" | "pipe" }} options
 */
function runCommand(executable, args, options) {
  const isWindowsBatch = NodeOS.platform() === "win32" && /\.(?:cmd|bat)$/iu.test(executable);
  if (isWindowsBatch) {
    return NodeChildProcess.spawnSync("cmd.exe", ["/d", "/s", "/c", executable, ...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      encoding: "utf8",
      stdio: options.stdio ?? "pipe",
      windowsHide: true,
    });
  }
  return NodeChildProcess.spawnSync(executable, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    encoding: "utf8",
    stdio: options.stdio ?? "pipe",
    windowsHide: true,
  });
}

/**
 * Build apps/remote via workspace vite-plus CLI (directly via Node to avoid Windows .cmd quoting issues).
 * @param {string} repoRoot
 * @param {string} apiOrigin
 */
function buildRemoteApp(repoRoot, apiOrigin) {
  const remoteDir = NodePath.join(repoRoot, "apps", "remote");
  const vpEntry = NodePath.join(repoRoot, "node_modules", "vite-plus", "bin", "vp");
  const env = { ...process.env };
  if (apiOrigin) {
    env.COBYTE_REMOTE_API_ORIGIN = apiOrigin;
  } else {
    delete env.COBYTE_REMOTE_API_ORIGIN;
  }

  let buildResult;
  if (NodeFS.existsSync(vpEntry)) {
    buildResult = runCommand(process.execPath, [vpEntry, "build"], { cwd: remoteDir, env });
  } else {
    const vpBin = NodeOS.platform() === "win32" ? "vp.cmd" : "vp";
    buildResult = runCommand(vpBin, ["build"], { cwd: remoteDir, env });
  }
  if (buildResult.status !== 0) {
    throw new Error(
      `Failed to build apps/remote (exit ${buildResult.status ?? "unknown"}):\n${buildResult.stdout ?? ""}${buildResult.stderr ?? ""}`,
    );
  }

  const sizeCheck = runCommand(process.execPath, ["scripts/check-size.mjs"], {
    cwd: remoteDir,
    env,
  });
  if (sizeCheck.status !== 0) {
    throw new Error(
      `apps/remote bundle size check failed:\n${sizeCheck.stdout ?? ""}${sizeCheck.stderr ?? ""}`,
    );
  }
}

/**
 * Copy built static assets from apps/remote/dist into the target directory cleanly.
 * @param {string} sourceDistDir
 * @param {string} targetAssetsDir
 */
export async function copyStaticAssets(sourceDistDir, targetAssetsDir) {
  if (!NodeFS.existsSync(sourceDistDir)) {
    throw new Error(`Built apps/remote dist directory not found: ${sourceDistDir}`);
  }
  await NodeFSP.rm(targetAssetsDir, { recursive: true, force: true });
  await NodeFSP.mkdir(targetAssetsDir, { recursive: true });
  await NodeFSP.cp(sourceDistDir, targetAssetsDir, { recursive: true });
}

/** Run the staging, asset/wrangler verification, optional dry-run, and optional deploy pipeline. */
export async function stageAndVerify(options = {}) {
  const relayDir = NodePath.resolve(
    options.relayDir ?? NodePath.resolve(import.meta.dirname, ".."),
  );
  const repoRoot = NodePath.resolve(options.repoRoot ?? NodePath.resolve(relayDir, "..", ".."));
  const remoteDistDir = NodePath.join(repoRoot, "apps", "remote", "dist");
  const assetsDir = NodePath.resolve(relayDir, options.assetsDir ?? "./public");
  const apiOrigin = normalizeApiOrigin(options.apiOrigin);

  if (!options.skipBuild) {
    buildRemoteApp(repoRoot, apiOrigin);
  }

  await copyStaticAssets(remoteDistDir, assetsDir);

  const assetCheck = await verifyStagedAssets(assetsDir, { apiOrigin });
  if (!assetCheck.ok) {
    throw new Error(`Staged asset verification failed:\n- ${assetCheck.errors.join("\n- ")}`);
  }

  const sourceCheck = await verifyWorkerSources(NodePath.join(relayDir, "src"));
  if (!sourceCheck.ok) {
    throw new Error(`Worker source verification failed:\n- ${sourceCheck.errors.join("\n- ")}`);
  }

  const baseWranglerPath = NodePath.join(relayDir, "wrangler.toml");
  const baseWranglerText = await NodeFSP.readFile(baseWranglerPath, "utf8");
  const baseValidation = validateWranglerToml(baseWranglerText, {
    baseDir: relayDir,
    requireAssets: false,
  });
  if (!baseValidation.ok) {
    throw new Error(
      `Base wrangler.toml validation failed:\n- ${baseValidation.errors.join("\n- ")}`,
    );
  }

  const wranglerStateDir = NodePath.join(relayDir, ".wrangler");
  await NodeFSP.mkdir(wranglerStateDir, { recursive: true });
  const stagedConfigPath = NodePath.join(wranglerStateDir, "wrangler.cohosted.toml");
  const stagedConfigText = buildCohostedWranglerConfig(baseWranglerText, {
    mainRelative: NodePath.relative(wranglerStateDir, NodePath.join(relayDir, "src", "index.ts")),
    assetsDirRelative: NodePath.relative(wranglerStateDir, assetsDir),
  });
  await NodeFSP.writeFile(stagedConfigPath, stagedConfigText, "utf8");

  const stagedValidation = validateWranglerToml(stagedConfigText, {
    baseDir: wranglerStateDir,
    requireAssets: true,
    expectedAssetsDir: assetsDir,
  });
  if (!stagedValidation.ok) {
    throw new Error(
      `Generated co-hosted wrangler config failed validation:\n- ${stagedValidation.errors.join("\n- ")}`,
    );
  }

  // Verify the Worker entry exports default.fetch and RelayHub in Node runtime.
  const workerModule = await import(
    NodeURL.pathToFileURL(NodePath.join(relayDir, "src", "index.ts")).href
  );
  if (
    typeof workerModule.default?.fetch !== "function" ||
    typeof workerModule.RelayHub !== "function"
  ) {
    throw new Error("Worker entry src/index.ts must export default.fetch and RelayHub.");
  }

  /** @type {{ status: "passed" | "skipped" | "not_requested"; executable: string | null; message: string }} */
  let wranglerDryRun = {
    status: "not_requested",
    executable: null,
    message: "Not requested",
  };

  if (options.dryRun || options.deploy) {
    const wranglerBin = resolveWranglerExecutable(relayDir, repoRoot, options.wranglerBin);
    if (!wranglerBin) {
      if (options.requireWrangler || options.deploy) {
        throw new Error(
          `wrangler CLI is not installed locally. Install wrangler or run:\n  npx wrangler deploy ${options.deploy ? "" : "--dry-run "}--config ${stagedConfigPath}`,
        );
      }
      wranglerDryRun = {
        status: "skipped",
        executable: null,
        message:
          "wrangler CLI not installed locally; static wrangler.toml + Worker source + staged asset checks passed.",
      };
    } else {
      const outDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-cf-dryrun-"));
      try {
        const dryRunRes = runCommand(
          wranglerBin,
          ["deploy", "--dry-run", "--config", stagedConfigPath, "--outdir", outDir],
          { cwd: relayDir },
        );
        if (dryRunRes.status !== 0) {
          throw new Error(
            `wrangler deploy --dry-run failed (exit ${dryRunRes.status ?? "unknown"}):\n${dryRunRes.stdout ?? ""}${dryRunRes.stderr ?? ""}`,
          );
        }
        wranglerDryRun = {
          status: "passed",
          executable: wranglerBin,
          message: "wrangler deploy --dry-run succeeded cleanly.",
        };
      } finally {
        await NodeFSP.rm(outDir, { recursive: true, force: true });
      }

      if (options.deploy) {
        const deployRes = runCommand(wranglerBin, ["deploy", "--config", stagedConfigPath], {
          cwd: relayDir,
          stdio: "inherit",
        });
        if (deployRes.status !== 0) {
          throw new Error(`wrangler deploy failed (exit ${deployRes.status ?? "unknown"}).`);
        }
      }
    }
  }

  return {
    ok: true,
    assetsDir,
    stagedConfigPath,
    apiOrigin: apiOrigin || null,
    fileCount: assetCheck.fileCount,
    totalRawBytes: assetCheck.totalRawBytes,
    totalGzipBytes: assetCheck.totalGzipBytes,
    maxGzipBytes: MAX_REMOTE_GZIP_BYTES,
    zeroEffectBundle: true,
    headersAndCspVerified: true,
    wranglerTomlVerified: true,
    wranglerDryRun,
    deployed: Boolean(options.deploy),
  };
}

/**
 * Parse CLI arguments.
 * @param {string[]} argv
 */
function parseArgs(argv) {
  const parsed = {
    skipBuild: false,
    dryRun: false,
    deploy: false,
    requireWrangler: false,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--skip-build") parsed.skipBuild = true;
    else if (arg === "--dry-run") parsed.dryRun = true;
    else if (arg === "--deploy") parsed.deploy = true;
    else if (arg === "--require-wrangler") parsed.requireWrangler = true;
    else if (arg === "--json") parsed.json = true;
    else if (arg === "--assets-dir" && argv[i + 1]) parsed.assetsDir = argv[++i];
    else if (arg === "--api-origin" && argv[i + 1]) parsed.apiOrigin = argv[++i];
    else if (arg === "--wrangler-bin" && argv[i + 1]) parsed.wranglerBin = argv[++i];
    else if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Usage: node scripts/stage-deploy.mjs [options]",
          "",
          "Options:",
          "  --assets-dir <dir>    Target directory for staged apps/remote assets (default: ./public)",
          "  --api-origin <url>    Split-origin HTTPS API origin (COBYTE_REMOTE_API_ORIGIN)",
          "  --skip-build          Reuse existing apps/remote/dist instead of rebuilding",
          "  --dry-run             Validate wrangler.toml and run `wrangler deploy --dry-run` if available",
          "  --deploy              Stage, verify, dry-run, and deploy with wrangler",
          "  --require-wrangler    Fail if wrangler CLI is not installed locally",
          "  --wrangler-bin <path> Explicit wrangler executable path",
          "  --json                Print JSON summary output",
        ].join("\n"),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return parsed;
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url);

if (isEntrypoint) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const summary = await stageAndVerify(args);
    if (args.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(
        `[cobyte-relay-cf] PASS staged ${summary.fileCount} files (${summary.totalGzipBytes} / ${summary.maxGzipBytes} gzip bytes) -> ${summary.assetsDir}`,
      );
      console.log(
        `[cobyte-relay-cf] PASS _headers, CSP, /module iframe sandbox, zero-effect bundle, and wrangler.toml verified`,
      );
      console.log(`[cobyte-relay-cf] Staged co-hosted config: ${summary.stagedConfigPath}`);
      if (summary.wranglerDryRun.status !== "not_requested") {
        console.log(
          `[cobyte-relay-cf] wrangler dry-run: ${summary.wranglerDryRun.status.toUpperCase()} (${summary.wranglerDryRun.message})`,
        );
      }
    }
  } catch (error) {
    console.error(
      `[cobyte-relay-cf] FAILED: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}
