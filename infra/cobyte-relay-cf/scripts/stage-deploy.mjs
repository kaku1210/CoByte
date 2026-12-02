#!/usr/bin/env node
/* oxlint-disable cobyte/no-global-process-runtime -- Standalone zero-dependency Node CLI runs outside an Effect runtime. */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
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
export const STAGING_OWNER_MARKER = ".cobyte-cf-staged";
const REQUIRED_STATIC_FILES = [
  "index.html",
  "module.html",
  "module-frame.js",
  "module-frame.css",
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

const FORBIDDEN_SECRET_KEY_PATTERN =
  /^(?:COBYTE_RELAY_HOST_TOKEN|.*(?:SECRET|TOKEN|PASSWORD|PRIVATE_KEY).*)$/iu;

const ALLOWED_WRANGLER_VARS = new Set(["ALLOWED_ORIGINS"]);
const UNSAFE_EXISTING_DIR_MARKERS = [
  ".git",
  "package.json",
  "wrangler.toml",
  "tsconfig.json",
  "src",
  "scripts",
  "test",
];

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
 * Decode a TOML basic string (`"..."`) without echoing raw input in errors.
 * @param {string} raw
 * @param {number} lineNumber
 */
function decodeTomlBasicString(raw, lineNumber) {
  let out = "";
  for (let i = 1; i < raw.length - 1; i += 1) {
    const ch = raw[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    i += 1;
    if (i >= raw.length - 1) {
      throw new Error(`Invalid TOML escape sequence on line ${lineNumber}`);
    }
    const esc = raw[i];
    switch (esc) {
      case "b":
        out += "\b";
        break;
      case "t":
        out += "\t";
        break;
      case "n":
        out += "\n";
        break;
      case "f":
        out += "\f";
        break;
      case "r":
        out += "\r";
        break;
      case '"':
        out += '"';
        break;
      case "\\":
        out += "\\";
        break;
      case "u": {
        const hex = raw.slice(i + 1, i + 5);
        if (!/^[0-9a-fA-F]{4}$/u.test(hex)) {
          throw new Error(`Invalid TOML unicode escape on line ${lineNumber}`);
        }
        out += String.fromCodePoint(Number.parseInt(hex, 16));
        i += 4;
        break;
      }
      case "U": {
        const hex = raw.slice(i + 1, i + 9);
        if (!/^[0-9a-fA-F]{8}$/u.test(hex)) {
          throw new Error(`Invalid TOML unicode escape on line ${lineNumber}`);
        }
        const codePoint = Number.parseInt(hex, 16);
        if (codePoint > 0x10ffff) {
          throw new Error(`Invalid TOML unicode escape on line ${lineNumber}`);
        }
        out += String.fromCodePoint(codePoint);
        i += 8;
        break;
      }
      default:
        throw new Error(`Invalid TOML escape sequence on line ${lineNumber}`);
    }
  }
  return out;
}

/**
 * Find the first top-level `=` outside quotes and brackets/braces.
 * @param {string} text
 */
function findTopLevelEquals(text) {
  let quote = "";
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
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
    if (ch === "[" || ch === "{") {
      depth += 1;
      continue;
    }
    if (ch === "]" || ch === "}") {
      depth -= 1;
      continue;
    }
    if (ch === "=" && depth === 0) {
      return i;
    }
  }
  return -1;
}

/**
 * Split a comma-delimited TOML list (array or inline table) outside quotes and nested delimiters.
 * @param {string} inner
 * @param {number} lineNumber
 */
function splitTopLevelCommas(inner, lineNumber) {
  /** @type {string[]} */
  const parts = [];
  let quote = "";
  let escaped = false;
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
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
    if (ch === "[" || ch === "{") {
      depth += 1;
      continue;
    }
    if (ch === "]" || ch === "}") {
      depth -= 1;
      if (depth < 0) {
        throw new Error(`Unbalanced TOML delimiter on line ${lineNumber}`);
      }
      continue;
    }
    if (ch === "," && depth === 0) {
      parts.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (quote || depth !== 0) {
    throw new Error(`Unterminated TOML expression on line ${lineNumber}`);
  }
  const tail = inner.slice(start).trim();
  if (tail.length > 0) parts.push(tail);
  return parts;
}

/**
 * Parse a TOML dotted/quoted key path (e.g., `vars."COBYTE_RELAY_HOST_TOKEN"`).
 * @param {string} rawKey
 * @param {number} lineNumber
 * @returns {string[]}
 */
function parseTomlKeyPath(rawKey, lineNumber) {
  /** @type {string[]} */
  const parts = [];
  let i = 0;
  const len = rawKey.length;
  while (i < len) {
    while (i < len && /\s/u.test(rawKey[i] ?? "")) i += 1;
    if (i >= len) break;
    const ch = rawKey[i];
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      let escaped = false;
      while (j < len) {
        const c = rawKey[j];
        if (escaped) {
          escaped = false;
          j += 1;
          continue;
        }
        if (ch === '"' && c === "\\") {
          escaped = true;
          j += 1;
          continue;
        }
        if (c === ch) break;
        j += 1;
      }
      if (j >= len || rawKey[j] !== ch) {
        throw new Error(`Unterminated quoted TOML key on line ${lineNumber}`);
      }
      const token = rawKey.slice(i, j + 1);
      parts.push(ch === '"' ? decodeTomlBasicString(token, lineNumber) : token.slice(1, -1));
      i = j + 1;
    } else {
      let j = i;
      while (j < len && /[A-Za-z0-9_-]/u.test(rawKey[j] ?? "")) j += 1;
      if (j === i) {
        throw new Error(`Invalid TOML key on line ${lineNumber}`);
      }
      parts.push(rawKey.slice(i, j));
      i = j;
    }
    while (i < len && /\s/u.test(rawKey[i] ?? "")) i += 1;
    if (i < len) {
      if (rawKey[i] !== ".") {
        throw new Error(`Invalid TOML dotted key on line ${lineNumber}`);
      }
      i += 1;
      while (i < len && /\s/u.test(rawKey[i] ?? "")) i += 1;
      if (i >= len) {
        throw new Error(`Trailing dot in TOML key on line ${lineNumber}`);
      }
    }
  }
  if (parts.length === 0) {
    throw new Error(`Empty TOML key on line ${lineNumber}`);
  }
  return parts;
}

/** Parse a TOML value without echoing raw values into thrown errors. */
function parseTomlValue(raw, lineNumber, pathPrefix, keyEntries) {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/u.test(raw)) return Number(raw);
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    return decodeTomlBasicString(raw, lineNumber);
  }
  if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) {
    return raw.slice(1, -1);
  }
  if (raw.startsWith("[") && raw.endsWith("]")) {
    const inner = raw.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevelCommas(inner, lineNumber)
      .filter((part) => part.length > 0)
      .map((part) => parseTomlValue(part, lineNumber, pathPrefix, keyEntries));
  }
  if (raw.startsWith("{") && raw.endsWith("}")) {
    const inner = raw.slice(1, -1).trim();
    /** @type {Record<string, unknown>} */
    const table = {};
    if (!inner) return table;
    for (const part of splitTopLevelCommas(inner, lineNumber)) {
      if (!part) continue;
      const eq = findTopLevelEquals(part);
      if (eq <= 0) {
        throw new Error(`Invalid TOML inline table entry on line ${lineNumber}`);
      }
      const subPath = parseTomlKeyPath(part.slice(0, eq).trim(), lineNumber);
      const valRaw = part.slice(eq + 1).trim();
      const fullPath = [...pathPrefix, ...subPath];
      keyEntries.push({ path: fullPath, line: lineNumber });
      setNestedTomlValue(
        table,
        subPath,
        parseTomlValue(valRaw, lineNumber, fullPath, keyEntries),
        lineNumber,
      );
    }
    return table;
  }
  throw new Error(`Unsupported TOML value on line ${lineNumber}`);
}

/** Assign a value at a dotted key path inside a TOML table object. */
function setNestedTomlValue(target, keyPath, value, lineNumber) {
  let cursor = target;
  for (let i = 0; i < keyPath.length - 1; i += 1) {
    const segment = keyPath[i];
    if (!segment) continue;
    const existing = cursor[segment];
    if (existing === undefined) {
      const next = {};
      cursor[segment] = next;
      cursor = next;
    } else if (typeof existing === "object" && existing !== null && !Array.isArray(existing)) {
      cursor = /** @type {Record<string, unknown>} */ (existing);
    } else {
      throw new Error(`Conflicting TOML table path on line ${lineNumber}`);
    }
  }
  const leaf = keyPath[keyPath.length - 1];
  if (!leaf) throw new Error(`Invalid TOML key on line ${lineNumber}`);
  cursor[leaf] = value;
}

/**
 * Parse a TOML document and capture decoded key paths with line numbers for security validation.
 * @param {string} source
 */
function parseSimpleTomlDocument(source) {
  /** @type {Record<string, unknown>} */
  const root = {};
  /** @type {Record<string, unknown>} */
  let current = root;
  /** @type {string[]} */
  let currentPath = [];
  /** @type {Array<{ path: string[]; line: number }>} */
  const keyEntries = [];
  const lines = source.split(/\r?\n/u);

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNumber = idx + 1;
    const cleaned = stripTomlComment(lines[idx] ?? "").trim();
    if (!cleaned) continue;

    if (cleaned.startsWith("[[") && cleaned.endsWith("]]")) {
      const pathParts = parseTomlKeyPath(cleaned.slice(2, -2).trim(), lineNumber);
      keyEntries.push({ path: pathParts, line: lineNumber });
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
      if (!leaf) throw new Error(`Invalid TOML array-of-tables header on line ${lineNumber}`);
      if (!Array.isArray(cursor[leaf])) {
        cursor[leaf] = [];
      }
      /** @type {Record<string, unknown>} */
      const item = {};
      /** @type {Array<unknown>} */ (cursor[leaf]).push(item);
      current = item;
      currentPath = pathParts;
      continue;
    }

    if (cleaned.startsWith("[") && cleaned.endsWith("]")) {
      const pathParts = parseTomlKeyPath(cleaned.slice(1, -1).trim(), lineNumber);
      keyEntries.push({ path: pathParts, line: lineNumber });
      /** @type {Record<string, unknown>} */
      let cursor = root;
      for (const key of pathParts) {
        if (typeof cursor[key] !== "object" || cursor[key] === null || Array.isArray(cursor[key])) {
          cursor[key] = {};
        }
        cursor = /** @type {Record<string, unknown>} */ (cursor[key]);
      }
      current = cursor;
      currentPath = pathParts;
      continue;
    }

    const eqIndex = findTopLevelEquals(cleaned);
    if (eqIndex <= 0) {
      throw new Error(`Invalid TOML assignment on line ${lineNumber}`);
    }
    const keyPath = parseTomlKeyPath(cleaned.slice(0, eqIndex).trim(), lineNumber);
    const rawValue = cleaned.slice(eqIndex + 1).trim();
    const fullPath = [...currentPath, ...keyPath];
    keyEntries.push({ path: fullPath, line: lineNumber });
    const parsedValue = parseTomlValue(rawValue, lineNumber, fullPath, keyEntries);
    setNestedTomlValue(current, keyPath, parsedValue, lineNumber);
  }

  return { parsed: root, keyEntries };
}

/**
 * Deterministic TOML parser covering wrangler.toml tables, arrays of tables, quoted/dotted keys,
 * strings, booleans, numbers, arrays, and inline tables.
 * @param {string} source
 */
export function parseSimpleToml(source) {
  return parseSimpleTomlDocument(source).parsed;
}

/**
 * Validate wrangler.toml security, zero-telemetry, Durable Objects free-plan SQLite migration,
 * allowlisted Worker [vars], and optional [assets] rules without echoing any input values.
 * @param {string} tomlText
 * @param {{ readonly baseDir: string; readonly requireAssets?: boolean; readonly expectedAssetsDir?: string }} options
 */
export function validateWranglerToml(tomlText, options) {
  /** @type {string[]} */
  const errors = [];

  /** @type {Record<string, unknown>} */
  let parsed = {};
  /** @type {Array<{ path: string[]; line: number }>} */
  let keyEntries = [];
  try {
    const doc = parseSimpleTomlDocument(tomlText);
    parsed = doc.parsed;
    keyEntries = doc.keyEntries;
  } catch (error) {
    errors.push(error instanceof Error ? error.message : "Failed to parse wrangler.toml");
    return { ok: false, errors, parsed };
  }

  /** @type {Map<string, number>} */
  const keyLineMap = new Map();
  const flaggedSecretKeys = new Set();
  for (const entry of keyEntries) {
    const joined = entry.path.join(".");
    keyLineMap.set(joined, entry.line);
    if (entry.path.some((segment) => FORBIDDEN_SECRET_KEY_PATTERN.test(segment))) {
      flaggedSecretKeys.add(joined);
      errors.push(
        `wrangler.toml line ${entry.line} key "${joined}" must never contain plaintext secrets.`,
      );
    }
  }

  /**
   * Enforce strict allowlist on `[vars]` and `[env.<name>.vars]`.
   * @param {unknown} varsValue
   * @param {string[]} scopeParts
   */
  const validateVarsTable = (varsValue, scopeParts) => {
    if (varsValue === undefined) return;
    const scopeName = scopeParts.join(".");
    if (typeof varsValue !== "object" || varsValue === null || Array.isArray(varsValue)) {
      errors.push(`wrangler.toml [${scopeName}] must be a table.`);
      return;
    }
    for (const [varKey, varVal] of Object.entries(varsValue)) {
      const fullKey = [...scopeParts, varKey].join(".");
      if (flaggedSecretKeys.has(fullKey) || FORBIDDEN_SECRET_KEY_PATTERN.test(varKey)) {
        if (!flaggedSecretKeys.has(fullKey)) {
          const line = keyLineMap.get(fullKey);
          errors.push(
            `wrangler.toml${line ? ` line ${line}` : ""} key "${fullKey}" must never contain plaintext secrets.`,
          );
        }
        continue;
      }
      if (!ALLOWED_WRANGLER_VARS.has(varKey)) {
        const line = keyLineMap.get(fullKey);
        errors.push(
          `wrangler.toml [${scopeName}] key "${varKey}"${line ? ` (line ${line})` : ""} is not in the supported non-secret allowlist (${Array.from(ALLOWED_WRANGLER_VARS).join(", ")}).`,
        );
        continue;
      }
      if (varKey === "ALLOWED_ORIGINS" && typeof varVal !== "string") {
        errors.push(`wrangler.toml [${scopeName}].ALLOWED_ORIGINS must be a string.`);
      }
    }
  };

  validateVarsTable(parsed.vars, ["vars"]);
  if (typeof parsed.env === "object" && parsed.env !== null && !Array.isArray(parsed.env)) {
    for (const [envName, envTable] of Object.entries(parsed.env)) {
      if (typeof envTable === "object" && envTable !== null && !Array.isArray(envTable)) {
        validateVarsTable(/** @type {Record<string, unknown>} */ (envTable).vars, [
          "env",
          envName,
          "vars",
        ]);
      }
    }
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
 * Extract the build-time precache file array from `offline-worker.js`.
 * @param {string} workerText
 */
function parseOfflineWorkerPrecacheList(workerText) {
  if (/\bRELEASE_FILES\b/u.test(workerText) || /\bRELEASE_HASH\b/u.test(workerText)) {
    return {
      ok: false,
      error:
        "offline-worker.js contains unreplaced build placeholders (RELEASE_FILES/RELEASE_HASH).",
      files: [],
    };
  }
  const match = workerText.match(/const\s+list\s*=\s*(\[[\s\S]*?\])\s*\.map\(/u);
  if (!match?.[1]) {
    return {
      ok: false,
      error: 'offline-worker.js is missing build-time precache array ("const list = [...].map(").',
      files: [],
    };
  }
  try {
    const parsed = JSON.parse(match[1]);
    if (
      !Array.isArray(parsed) ||
      parsed.length === 0 ||
      !parsed.every((entry) => typeof entry === "string" && entry.trim().length > 0)
    ) {
      return {
        ok: false,
        error: "offline-worker.js precache array must be a non-empty list of file paths.",
        files: [],
      };
    }
    return { ok: true, error: null, files: /** @type {string[]} */ (parsed) };
  } catch {
    return {
      ok: false,
      error: "offline-worker.js precache array is not valid JSON.",
      files: [],
    };
  }
}

/** Verify staged static assets, _headers/CSP, precache completeness, gzip budget, and Vite zero-effect proof. */
export async function verifyStagedAssets(assetsDir, options = {}) {
  const apiOrigin = normalizeApiOrigin(options.apiOrigin);
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const jsFiles = [];
  /** @type {string[]} */
  const cssFiles = [];
  /** @type {Map<string, string>} */
  const assetJsDigests = new Map();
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
      zeroEffectProofVerified: false,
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
    if (relPath === STAGING_OWNER_MARKER) continue;

    const raw = await NodeFSP.readFile(absPath);
    fileCount += 1;
    totalRawBytes += raw.byteLength;
    totalGzipBytes += NodeZlib.gzipSync(raw).byteLength;

    if (relPath.endsWith(".map")) {
      errors.push(`Production static assets must not include sourcemaps: ${relPath}`);
    }
    if (relPath.endsWith(".js") || relPath.endsWith(".mjs")) {
      jsFiles.push(relPath);
      if (relPath.startsWith("assets/")) {
        assetJsDigests.set(relPath, NodeCrypto.createHash("sha256").update(raw).digest("hex"));
      }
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

  // Verify every precache entry referenced by offline-worker.js actually exists so cache.addAll() succeeds.
  const offlineWorkerPath = NodePath.join(assetsDir, "offline-worker.js");
  if (NodeFS.existsSync(offlineWorkerPath)) {
    const workerText = await NodeFSP.readFile(offlineWorkerPath, "utf8");
    const parsedList = parseOfflineWorkerPrecacheList(workerText);
    if (!parsedList.ok) {
      errors.push(parsedList.error ?? "Invalid offline-worker.js precache manifest.");
    } else {
      const resolvedRoot = NodePath.resolve(assetsDir);
      for (const entryPath of parsedList.files) {
        if (
          entryPath.startsWith("/") ||
          entryPath.includes("..") ||
          entryPath.includes("?") ||
          entryPath.includes("#")
        ) {
          errors.push(`Invalid offline-worker.js precache path: ${entryPath}`);
          continue;
        }
        const candidate = NodePath.resolve(resolvedRoot, entryPath);
        const rel = NodePath.relative(resolvedRoot, candidate);
        if (rel.startsWith("..") || NodePath.isAbsolute(rel) || !NodeFS.existsSync(candidate)) {
          errors.push(
            `offline-worker.js precache entry is missing from staged assets: ${entryPath}`,
          );
        }
      }
    }
  }

  // Verify Vite module-graph zero-effect proof when required or provided.
  let zeroEffectProofVerified = false;
  const requireProof = options.requireZeroEffectProof ?? Boolean(options.zeroEffectManifestPath);
  if (requireProof) {
    const manifestPath = options.zeroEffectManifestPath;
    if (!manifestPath || !NodeFS.existsSync(manifestPath)) {
      errors.push(
        "Missing Vite module-graph zero-effect manifest (apps/remote/node_modules/.cache/zero-effect-manifest.json). Rebuild apps/remote before staging.",
      );
    } else {
      try {
        const manifest = JSON.parse(await NodeFSP.readFile(manifestPath, "utf8"));
        const chunks =
          manifest &&
          typeof manifest === "object" &&
          manifest.verifiedBy === "vite-guardBundle" &&
          typeof manifest.chunks === "object" &&
          manifest.chunks !== null &&
          !Array.isArray(manifest.chunks)
            ? /** @type {Record<string, unknown>} */ (manifest.chunks)
            : null;
        if (!chunks) {
          errors.push("Invalid Vite module-graph zero-effect manifest format.");
        } else {
          let allMatched = assetJsDigests.size > 0;
          for (const [relPath, actualDigest] of assetJsDigests) {
            if (chunks[relPath] !== actualDigest) {
              allMatched = false;
              errors.push(
                `Missing or stale Vite module-graph zero-effect proof for ${relPath}. Rebuild apps/remote before staging.`,
              );
            }
          }
          zeroEffectProofVerified = allMatched;
        }
      } catch {
        errors.push("Failed to parse Vite module-graph zero-effect manifest JSON.");
      }
    }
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
    zeroEffectProofVerified,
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
 * Normalize paths for overlap checks across POSIX and Windows case-insensitive filesystems.
 * @param {string} targetPath
 */
function normalizeComparePath(targetPath) {
  const resolved = NodePath.resolve(targetPath);
  return NodeOS.platform() === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Return true when `ancestor` is identical to `child` or contains `child`.
 * @param {string} ancestor
 * @param {string} child
 */
function isSameOrAncestorPath(ancestor, child) {
  const normAncestor = normalizeComparePath(ancestor);
  const normChild = normalizeComparePath(child);
  const rel = NodePath.relative(normAncestor, normChild);
  return rel === "" || (!rel.startsWith("..") && !NodePath.isAbsolute(rel));
}

/** Reject overlapping build/source paths or unowned non-empty staging destinations. */
export async function assertSafeTargetAssetsDir(sourceDistDir, targetAssetsDir, context = {}) {
  const resolvedSource = NodePath.resolve(sourceDistDir);
  const resolvedTarget = NodePath.resolve(targetAssetsDir);
  const targetRoot = NodePath.parse(resolvedTarget).root;

  if (normalizeComparePath(resolvedTarget) === normalizeComparePath(targetRoot)) {
    throw new Error(`Refusing to stage into filesystem root: ${resolvedTarget}`);
  }
  if (
    isSameOrAncestorPath(resolvedTarget, resolvedSource) ||
    isSameOrAncestorPath(resolvedSource, resolvedTarget)
  ) {
    throw new Error(
      `Refusing to stage into a directory that overlaps build source (${resolvedSource}): ${resolvedTarget}`,
    );
  }
  if (context.repoRoot) {
    const resolvedRepo = NodePath.resolve(context.repoRoot);
    if (isSameOrAncestorPath(resolvedTarget, resolvedRepo)) {
      throw new Error(
        `Refusing to stage into repository root or ancestor (${resolvedRepo}): ${resolvedTarget}`,
      );
    }
    const gitDir = NodePath.join(resolvedRepo, ".git");
    if (
      isSameOrAncestorPath(resolvedTarget, gitDir) ||
      isSameOrAncestorPath(gitDir, resolvedTarget)
    ) {
      throw new Error(`Refusing to stage into .git directory: ${resolvedTarget}`);
    }
  }
  if (context.relayDir) {
    const resolvedRelay = NodePath.resolve(context.relayDir);
    if (isSameOrAncestorPath(resolvedTarget, resolvedRelay)) {
      throw new Error(
        `Refusing to stage into relay root or ancestor (${resolvedRelay}): ${resolvedTarget}`,
      );
    }
    for (const protectedSubdir of ["src", "scripts", "test", "node_modules", ".wrangler"]) {
      const protectedPath = NodePath.join(resolvedRelay, protectedSubdir);
      if (
        isSameOrAncestorPath(resolvedTarget, protectedPath) ||
        isSameOrAncestorPath(protectedPath, resolvedTarget)
      ) {
        throw new Error(
          `Refusing to stage into protected relay directory (${protectedPath}): ${resolvedTarget}`,
        );
      }
    }
  }

  if (!NodeFS.existsSync(resolvedTarget)) return;

  const stat = await NodeFSP.lstat(resolvedTarget);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(
      `Refusing to overwrite non-directory or symlink staging destination: ${resolvedTarget}`,
    );
  }

  const entries = await NodeFSP.readdir(resolvedTarget);
  if (entries.length === 0) return;

  for (const unsafeMarker of UNSAFE_EXISTING_DIR_MARKERS) {
    if (entries.includes(unsafeMarker)) {
      throw new Error(
        `Refusing to replace existing directory containing "${unsafeMarker}": ${resolvedTarget}`,
      );
    }
  }
  if (!entries.includes(STAGING_OWNER_MARKER)) {
    throw new Error(
      `Refusing to replace existing non-empty directory without staging ownership marker (${STAGING_OWNER_MARKER}): ${resolvedTarget}`,
    );
  }
}

/**
 * Atomically commit a verified temporary staging directory into `targetAssetsDir`.
 * @param {string} stagingTempDir
 * @param {string} targetAssetsDir
 */
async function commitStagedDirectory(stagingTempDir, targetAssetsDir) {
  const parentDir = NodePath.dirname(targetAssetsDir);
  /** @type {string | null} */
  let backupDir = null;

  if (NodeFS.existsSync(targetAssetsDir)) {
    backupDir = NodePath.join(
      parentDir,
      `.cobyte-cf-backup-${Date.now()}-${NodeCrypto.randomBytes(4).toString("hex")}`,
    );
    await NodeFSP.rename(targetAssetsDir, backupDir);
  }

  try {
    await NodeFSP.rename(stagingTempDir, targetAssetsDir);
  } catch (error) {
    if (backupDir && NodeFS.existsSync(backupDir) && !NodeFS.existsSync(targetAssetsDir)) {
      await NodeFSP.rename(backupDir, targetAssetsDir).catch(() => {});
    }
    throw error;
  }

  if (backupDir) {
    await NodeFSP.rm(backupDir, { recursive: true, force: true });
  }
}

/** Stage built static assets via a temporary directory into an owned destination. */
export async function copyStaticAssets(sourceDistDir, targetAssetsDir, context = {}) {
  if (!NodeFS.existsSync(sourceDistDir)) {
    throw new Error(`Built apps/remote dist directory not found: ${sourceDistDir}`);
  }
  await assertSafeTargetAssetsDir(sourceDistDir, targetAssetsDir, context);
  const parentDir = NodePath.dirname(NodePath.resolve(targetAssetsDir));
  await NodeFSP.mkdir(parentDir, { recursive: true });
  const tempDir = await NodeFSP.mkdtemp(NodePath.join(parentDir, ".cobyte-cf-stage-"));
  try {
    await NodeFSP.cp(sourceDistDir, tempDir, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(tempDir, STAGING_OWNER_MARKER),
      JSON.stringify({ stagedBy: "cobyte-relay-cf/stage-deploy", version: 1 }) + "\n",
      "utf8",
    );
    await commitStagedDirectory(tempDir, NodePath.resolve(targetAssetsDir));
  } finally {
    if (NodeFS.existsSync(tempDir)) {
      await NodeFSP.rm(tempDir, { recursive: true, force: true });
    }
  }
}

/** Run the staging, asset/wrangler verification, optional dry-run, and optional deploy pipeline. */
export async function stageAndVerify(options = {}) {
  const relayDir = NodePath.resolve(
    options.relayDir ?? NodePath.resolve(import.meta.dirname, ".."),
  );
  const repoRoot = NodePath.resolve(options.repoRoot ?? NodePath.resolve(relayDir, "..", ".."));
  const remoteDistDir = NodePath.join(repoRoot, "apps", "remote", "dist");
  const zeroEffectManifestPath =
    options.zeroEffectManifestPath ??
    NodePath.join(
      repoRoot,
      "apps",
      "remote",
      "node_modules",
      ".cache",
      "zero-effect-manifest.json",
    );
  const assetsDir = NodePath.resolve(relayDir, options.assetsDir ?? "./public");
  const apiOrigin = normalizeApiOrigin(options.apiOrigin);
  const staticOnly = Boolean(options.staticOnly);

  if (apiOrigin && !staticOnly) {
    throw new Error(
      `Split-origin --api-origin (${apiOrigin}) is incompatible with co-hosted Worker deployment because the Worker enforces a strict same-origin CSP (connect-src 'self'). Pass --static-only to stage split-origin static assets for Cloudflare Pages / GitHub Pages, or omit --api-origin for co-hosted Worker deployment.`,
    );
  }
  if (staticOnly && (options.dryRun || options.deploy)) {
    throw new Error(
      "--static-only cannot be combined with --dry-run or --deploy (static-only mode stages assets for external static hosting without generating a co-hosted Worker config).",
    );
  }

  // Validate target destination safety BEFORE building or mutating anything on disk.
  await assertSafeTargetAssetsDir(remoteDistDir, assetsDir, { relayDir, repoRoot });

  if (!options.skipBuild) {
    buildRemoteApp(repoRoot, apiOrigin);
  }
  if (!NodeFS.existsSync(remoteDistDir)) {
    throw new Error(`Built apps/remote dist directory not found: ${remoteDistDir}`);
  }

  // Stage into a fresh temporary directory and validate everything BEFORE touching `assetsDir`.
  const assetsParent = NodePath.dirname(assetsDir);
  await NodeFSP.mkdir(assetsParent, { recursive: true });
  const stagingTempDir = await NodeFSP.mkdtemp(NodePath.join(assetsParent, ".cobyte-cf-stage-"));
  let assetCheck;
  let baseWranglerText = "";
  try {
    await NodeFSP.cp(remoteDistDir, stagingTempDir, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(stagingTempDir, STAGING_OWNER_MARKER),
      JSON.stringify({ stagedBy: "cobyte-relay-cf/stage-deploy", version: 1 }) + "\n",
      "utf8",
    );

    assetCheck = await verifyStagedAssets(stagingTempDir, {
      apiOrigin,
      zeroEffectManifestPath,
      requireZeroEffectProof: true,
    });
    if (!assetCheck.ok) {
      throw new Error(`Staged asset verification failed:\n- ${assetCheck.errors.join("\n- ")}`);
    }

    if (!staticOnly) {
      const sourceCheck = await verifyWorkerSources(NodePath.join(relayDir, "src"));
      if (!sourceCheck.ok) {
        throw new Error(`Worker source verification failed:\n- ${sourceCheck.errors.join("\n- ")}`);
      }

      const baseWranglerPath = NodePath.join(relayDir, "wrangler.toml");
      baseWranglerText = await NodeFSP.readFile(baseWranglerPath, "utf8");
      const baseValidation = validateWranglerToml(baseWranglerText, {
        baseDir: relayDir,
        requireAssets: false,
      });
      if (!baseValidation.ok) {
        throw new Error(
          `Base wrangler.toml validation failed:\n- ${baseValidation.errors.join("\n- ")}`,
        );
      }
    }

    await commitStagedDirectory(stagingTempDir, assetsDir);
  } finally {
    if (NodeFS.existsSync(stagingTempDir)) {
      await NodeFSP.rm(stagingTempDir, { recursive: true, force: true });
    }
  }

  if (staticOnly) {
    return {
      ok: true,
      mode: "static-only",
      assetsDir,
      stagedConfigPath: null,
      apiOrigin: apiOrigin || null,
      fileCount: assetCheck.fileCount,
      totalRawBytes: assetCheck.totalRawBytes,
      totalGzipBytes: assetCheck.totalGzipBytes,
      maxGzipBytes: MAX_REMOTE_GZIP_BYTES,
      zeroEffectBundle: assetCheck.zeroEffectProofVerified,
      headersAndCspVerified: true,
      wranglerTomlVerified: false,
      wranglerDryRun: {
        status: "not_requested",
        executable: null,
        message: "Static-only staging skips co-hosted Worker deployment.",
      },
      deployed: false,
    };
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
      const allowSkip =
        Boolean(options.allowMissingWrangler) && !options.deploy && !options.requireWrangler;
      if (!allowSkip) {
        throw new Error(
          `wrangler CLI is not installed locally. Install wrangler (or pass --allow-missing-wrangler for static-only dry-run verification) or run:\n  npx wrangler deploy ${options.deploy ? "" : "--dry-run "}--config ${stagedConfigPath}`,
        );
      }
      wranglerDryRun = {
        status: "skipped",
        executable: null,
        message:
          "wrangler CLI not installed locally (skipped via --allow-missing-wrangler); static wrangler.toml + Worker source + staged asset checks passed.",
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
    mode: "cohosted",
    assetsDir,
    stagedConfigPath,
    apiOrigin: null,
    fileCount: assetCheck.fileCount,
    totalRawBytes: assetCheck.totalRawBytes,
    totalGzipBytes: assetCheck.totalGzipBytes,
    maxGzipBytes: MAX_REMOTE_GZIP_BYTES,
    zeroEffectBundle: assetCheck.zeroEffectProofVerified,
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
    staticOnly: false,
    requireWrangler: false,
    allowMissingWrangler: false,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--skip-build") parsed.skipBuild = true;
    else if (arg === "--dry-run") parsed.dryRun = true;
    else if (arg === "--deploy") parsed.deploy = true;
    else if (arg === "--static-only") parsed.staticOnly = true;
    else if (arg === "--require-wrangler") parsed.requireWrangler = true;
    else if (arg === "--allow-missing-wrangler") parsed.allowMissingWrangler = true;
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
          "  --assets-dir <dir>         Target directory for staged apps/remote assets (default: ./public)",
          "  --api-origin <url>         Split-origin HTTPS API origin (requires --static-only)",
          "  --static-only              Stage and verify static PWA assets only (for Pages / GitHub Pages)",
          "  --skip-build               Reuse existing apps/remote/dist (requires Vite zero-effect manifest)",
          "  --dry-run                  Validate wrangler.toml and run `wrangler deploy --dry-run` (fails if Wrangler missing)",
          "  --allow-missing-wrangler   Allow --dry-run to report SKIPPED when wrangler CLI is not installed locally",
          "  --deploy                   Stage, verify, dry-run, and deploy with wrangler",
          "  --require-wrangler         Fail if wrangler CLI is not installed locally (default for --dry-run/--deploy)",
          "  --wrangler-bin <path>      Explicit wrangler executable path",
          "  --json                     Print JSON summary output",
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
        `[cobyte-relay-cf] PASS _headers, CSP, /module iframe sandbox, precache, and Vite zero-effect proof verified`,
      );
      if (summary.stagedConfigPath) {
        console.log(`[cobyte-relay-cf] Staged co-hosted config: ${summary.stagedConfigPath}`);
      }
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
