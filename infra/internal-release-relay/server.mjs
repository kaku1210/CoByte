#!/usr/bin/env node
/**
 * CoByte Internal Release Relay
 *
 * Zero-dependency Node 22+ HTTP service that authenticates GitHub Actions OIDC
 * staging/promotion uploads and issues per-device bearer tokens for protected
 * Internal desktop update manifests and downloads.
 */

import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeURL from "node:url";

const crypto = NodeCrypto;
const fs = NodeFS;
const fsp = NodeFSP;
const http = NodeHttp;
const path = NodePath;
const { Transform } = NodeStream;
const { pipeline } = NodeStreamPromises;
const { pathToFileURL } = NodeURL;

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8788;
const DEFAULT_OIDC_JWKS_URL = "https://token.actions.githubusercontent.com/.well-known/jwks";
const DEFAULT_OIDC_ISSUER = "https://token.actions.githubusercontent.com";
const DEFAULT_OIDC_AUDIENCE = "cobyte-internal-release";
const DEFAULT_DEVICE_TTL_DAYS = 90;
const DEFAULT_MAX_UPLOAD_BYTES = 1024 * 1024 * 1024; // 1 GiB
const DEFAULT_MAX_JSON_BYTES = 256 * 1024; // 256 KiB
const DEFAULT_OIDC_CLOCK_SKEW_SECONDS = 60;
const DEFAULT_JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
const MIN_JWKS_REFRESH_INTERVAL_MS = 5 * 1000;

const RUN_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/;
const FILE_NAME_PATTERN = /^[A-Za-z0-9._+-]{1,255}$/;
const SHA256_HEX_PATTERN = /^(?:sha256:)?([a-f0-9]{64})$/i;
const COMMIT_SHA_PATTERN = /^[a-f0-9]{40}$/;
const DEFAULT_GITHUB_BRANCH = "main";
const DEVICE_PLATFORMS = new Set(["darwin", "linux", "win32"]);
const DEVICE_ARCHES = new Set(["arm64", "x64"]);

const TARGET_MAP = new Map([
  ["darwin-arm64", { platform: "darwin", arch: "arm64", extensions: [".zip"] }],
  ["mac-arm64", { platform: "darwin", arch: "arm64", extensions: [".zip"] }],
  ["macos-arm64", { platform: "darwin", arch: "arm64", extensions: [".zip"] }],
  ["darwin-x64", { platform: "darwin", arch: "x64", extensions: [".zip"] }],
  ["mac-x64", { platform: "darwin", arch: "x64", extensions: [".zip"] }],
  ["macos-x64", { platform: "darwin", arch: "x64", extensions: [".zip"] }],
  ["win32-x64", { platform: "win32", arch: "x64", extensions: [".exe"] }],
  ["win-x64", { platform: "win32", arch: "x64", extensions: [".exe"] }],
  ["win32-arm64", { platform: "win32", arch: "arm64", extensions: [".exe"] }],
  ["win-arm64", { platform: "win32", arch: "arm64", extensions: [".exe"] }],
  ["linux-x64", { platform: "linux", arch: "x64", extensions: [".appimage", ".deb"] }],
  ["linux-arm64", { platform: "linux", arch: "arm64", extensions: [".appimage", ".deb"] }],
]);

export const REQUIRED_TARGETS = Object.freeze([
  "darwin/arm64",
  "darwin/x64",
  "linux/x64",
  "linux/arm64",
  "win32/x64",
  "win32/arm64",
]);

const VALID_REQUIRED_TARGETS = new Set(REQUIRED_TARGETS);

function parseRequiredTargets(raw, { allowSubset = false } = {}) {
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) {
    if (allowSubset) {
      throw new Error(
        `Invalid test required targets configuration. Expected at least one target from: ${REQUIRED_TARGETS.join(", ")}.`,
      );
    }
    return [...REQUIRED_TARGETS];
  }
  const items = Array.isArray(raw)
    ? raw.map((entry) => String(entry).trim().toLowerCase())
    : typeof raw === "string"
      ? raw.split(",").map((entry) => entry.trim().toLowerCase())
      : null;
  if (!items) {
    throw new Error(
      `Invalid required targets configuration. Expected all 6 production targets: ${REQUIRED_TARGETS.join(", ")}.`,
    );
  }
  const normalized = items.filter((entry) => entry.length > 0);
  if (normalized.length === 0) {
    throw new Error(
      `Invalid required targets configuration. Expected all 6 production targets: ${REQUIRED_TARGETS.join(", ")}.`,
    );
  }
  const deduped = [...new Set(normalized)];
  for (const entry of deduped) {
    if (!VALID_REQUIRED_TARGETS.has(entry)) {
      throw new Error(
        `Invalid required target "${entry}". Expected one of: ${REQUIRED_TARGETS.join(", ")}.`,
      );
    }
  }
  if (!allowSubset) {
    const present = new Set(deduped);
    const missing = REQUIRED_TARGETS.filter((target) => !present.has(target));
    if (missing.length > 0) {
      throw new Error(
        `Production Relay requires all 6 desktop targets (${REQUIRED_TARGETS.join(", ")}); missing: ${missing.join(", ")}.`,
      );
    }
  }
  return deduped;
}

function parseBooleanFlag(raw, label) {
  if (raw === undefined || raw === null || raw === false) return false;
  if (raw === true) return true;
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if (normalized === "" || normalized === "false" || normalized === "0") return false;
    if (normalized === "true" || normalized === "1") return true;
  }
  throw new Error(`${label} must be a boolean ("true" or "false").`);
}

function collectConfiguredStringFields(source, keys) {
  const configured = [];
  for (const key of keys) {
    const value = source?.[key];
    if (typeof value === "string" && value.trim().length > 0) {
      configured.push(key);
    } else if (value !== undefined && value !== null && typeof value !== "string") {
      configured.push(key);
    }
  }
  return configured;
}

function resolveCiAuthConfig({
  ciTokenSha256,
  ciTokenDigests,
  localTestStaticCiOnly,
  configuredOidcFields,
}) {
  const digestList = [
    ...new Set([
      ...(ciTokenSha256 ? [ciTokenSha256] : []),
      ...parseSha256DigestList(ciTokenDigests, "ciTokenDigests"),
    ]),
  ];
  const hasStaticCiToken = digestList.length > 0;
  const hasOidcConfig = configuredOidcFields.length > 0;

  if (localTestStaticCiOnly) {
    if (hasOidcConfig) {
      throw new Error(
        `Static local-test CI auth (INTERNAL_RELAY_LOCAL_TEST_STATIC_CI_ONLY / localTestStaticCiOnly) is mutually exclusive with OIDC configuration (${configuredOidcFields.join(", ")}).`,
      );
    }
    if (!hasStaticCiToken) {
      throw new Error(
        "Static local-test CI auth (INTERNAL_RELAY_LOCAL_TEST_STATIC_CI_ONLY / localTestStaticCiOnly) requires INTERNAL_RELAY_CI_TOKEN_SHA256 / ciTokenSha256.",
      );
    }
    return {
      ciAuthMode: "local_test_static",
      localTestStaticCiOnly: true,
      ciTokenSha256: digestList[0],
      ciTokenSha256s: digestList,
    };
  }

  if (hasStaticCiToken) {
    throw new Error(
      "Static CI token auth (INTERNAL_RELAY_CI_TOKEN_SHA256 / ciTokenSha256 / ciTokenDigests) is forbidden in production OIDC mode. Remove static CI tokens for production, or set INTERNAL_RELAY_LOCAL_TEST_STATIC_CI_ONLY=true (localTestStaticCiOnly: true) with zero OIDC configuration for isolated local tests only.",
    );
  }

  return {
    ciAuthMode: "oidc",
    localTestStaticCiOnly: false,
    ciTokenSha256: "",
    ciTokenSha256s: [],
  };
}

class HttpError extends Error {
  constructor(status, message, reason = "error", details = undefined) {
    super(message);
    this.status = status;
    this.reason = reason;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

function sha256Hex(value) {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function timingSafeHexMatch(candidateHex, expectedHex) {
  if (
    typeof candidateHex !== "string" ||
    typeof expectedHex !== "string" ||
    candidateHex.length !== expectedHex.length
  ) {
    return false;
  }
  return crypto.timingSafeEqual(
    Buffer.from(candidateHex, "utf8"),
    Buffer.from(expectedHex, "utf8"),
  );
}

function normalizeSha256Digest(raw, label) {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return "";
  const match = SHA256_HEX_PATTERN.exec(trimmed);
  if (!match) {
    throw new Error(`${label} must be a 64-character hex SHA-256 digest.`);
  }
  return match[1].toLowerCase();
}

function parseSha256DigestList(raw, label) {
  const items = Array.isArray(raw)
    ? raw.map((entry) => String(entry).trim())
    : typeof raw === "string"
      ? raw.split(",").map((entry) => entry.trim())
      : [];
  return items
    .filter((entry) => entry.length > 0)
    .map((entry) => normalizeSha256Digest(entry, label));
}

function rejectPlaintextTokenEnvVar(env, legacyName, replacementName) {
  if (typeof env[legacyName] === "string" && env[legacyName].trim().length > 0) {
    throw new Error(
      `${legacyName} is not supported because plaintext tokens are forbidden in server configuration; configure SHA-256 digests in ${replacementName} instead.`,
    );
  }
}

function matchTokenAgainstSha256(candidateToken, expectedSha256) {
  if (
    typeof candidateToken !== "string" ||
    candidateToken.length === 0 ||
    typeof expectedSha256 !== "string" ||
    expectedSha256.length === 0
  ) {
    return false;
  }
  return timingSafeHexMatch(sha256Hex(candidateToken), expectedSha256);
}

function normalizeWorkflowRefSpec(raw, githubRepository, githubDefaultBranch) {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return "";
  const normalized =
    trimmed.startsWith(".github/") && githubRepository ? `${githubRepository}/${trimmed}` : trimmed;
  if (normalized.includes("@")) {
    return normalized;
  }
  const branch =
    typeof githubDefaultBranch === "string" && githubDefaultBranch.trim().length > 0
      ? githubDefaultBranch.trim()
      : DEFAULT_GITHUB_BRANCH;
  return `${normalized}@refs/heads/${branch}`;
}

function resolveExpectedWorkflowRef(config) {
  if (config.githubWorkflowRef) {
    return normalizeWorkflowRefSpec(
      config.githubWorkflowRef,
      config.githubRepository,
      config.githubDefaultBranch,
    );
  }
  if (config.githubWorkflow) {
    return normalizeWorkflowRefSpec(
      config.githubWorkflow,
      config.githubRepository,
      config.githubDefaultBranch,
    );
  }
  if (config.githubRepository) {
    const branch =
      typeof config.githubDefaultBranch === "string" && config.githubDefaultBranch.trim().length > 0
        ? config.githubDefaultBranch.trim()
        : DEFAULT_GITHUB_BRANCH;
    return `${config.githubRepository}/.github/workflows/release.yml@refs/heads/${branch}`;
  }
  return "";
}

function extractWorkflowRef(payload) {
  return (
    (typeof payload.job_workflow_ref === "string" && payload.job_workflow_ref.trim()) ||
    (typeof payload.workflow_ref === "string" && payload.workflow_ref.trim()) ||
    ""
  );
}

function normalizeBuildInfoPlatform(raw) {
  if (typeof raw !== "string") return "";
  const normalized = raw.trim().toLowerCase();
  if (normalized === "win" || normalized === "win32") return "win32";
  if (normalized === "mac" || normalized === "macos" || normalized === "darwin") return "darwin";
  if (normalized === "linux") return "linux";
  return "";
}

function parseBearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

function parsePositiveInt(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const parsed = Number.parseInt(String(raw), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInt(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  if (String(raw).trim().toLowerCase() === "none") return 0;
  const parsed = Number.parseInt(String(raw), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function normalizePublicBaseUrl(raw) {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    throw new Error("INTERNAL_RELAY_PUBLIC_BASE_URL must be configured.");
  }
  const parsed = URL.parse(trimmed);
  if (
    !parsed ||
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(
      "INTERNAL_RELAY_PUBLIC_BASE_URL must be a valid URL without credentials, query, or hash.",
    );
  }
  return parsed.href.replace(/\/+$/, "");
}

function validateSafeSegment(value, pattern, label) {
  if (
    typeof value !== "string" ||
    !pattern.test(value) ||
    value === "." ||
    value === ".." ||
    value.includes("..") ||
    value.includes("/") ||
    value.includes("\\")
  ) {
    throw new HttpError(400, `Invalid ${label}.`, `invalid_${label}`);
  }
  return value;
}

function resolveContainedPath(rootDir, ...segments) {
  const resolvedRoot = path.resolve(rootDir);
  const candidate = path.resolve(resolvedRoot, ...segments);
  const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
  if (candidate !== resolvedRoot && !candidate.startsWith(prefix)) {
    throw new HttpError(400, "Invalid path.", "path_traversal");
  }
  return candidate;
}

function decodeBase64Url(segment) {
  if (typeof segment !== "string" || !/^[A-Za-z0-9_-]+$/.test(segment)) {
    throw new HttpError(401, "Malformed JWT encoding.", "invalid_jwt");
  }
  return Buffer.from(segment, "base64url");
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
    ...extraHeaders,
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = DEFAULT_MAX_JSON_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) {
      throw new HttpError(413, "Request payload too large.", "payload_too_large");
    }
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new HttpError(400, "JSON body must be an object.", "invalid_json");
    }
    return parsed;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "Invalid JSON body.", "invalid_json");
  }
}

async function writeFileAtomicallyToDir(filePath, content, tmpDir, onBeforeAtomicRename) {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.mkdir(tmpDir, { recursive: true });
  const tempPath = path.join(
    tmpDir,
    `${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`,
  );
  let handle;
  let hookAborted = false;
  try {
    handle = await fsp.open(tempPath, "w", 0o600);
    await handle.writeFile(content);
    await handle.sync();
    await handle.close();
    handle = undefined;
    if (typeof onBeforeAtomicRename === "function") {
      try {
        await onBeforeAtomicRename({ targetPath: filePath, tempPath });
      } catch (hookError) {
        // Simulate abrupt process exit between temp write and rename by leaving temp in tmpDir.
        hookAborted = true;
        throw hookError;
      }
    }
    await fsp.rename(tempPath, filePath);
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    if (!hookAborted) {
      await fsp.rm(tempPath, { force: true }).catch(() => {});
    }
    throw error;
  }
}

async function pathExists(filePath) {
  try {
    await fsp.lstat(filePath);
    return true;
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

function provenanceMismatch() {
  return new HttpError(
    409,
    "Release provenance disagrees with the sealed promotion or active CI configuration.",
    "staging_provenance_mismatch",
  );
}

async function readJsonFileIfExists(filePath) {
  try {
    const raw = await fsp.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw provenanceMismatch();
    return parsed;
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return null;
    }
    if (
      error instanceof SyntaxError ||
      ["ENOTDIR", "EISDIR", "EACCES", "EPERM"].includes(error.code)
    )
      throw provenanceMismatch();
    throw error;
  }
}

function manifestsEqual(left, right) {
  if (!left || !right || typeof left !== "object" || typeof right !== "object") {
    return false;
  }
  return (
    left.channel === right.channel &&
    left.channelVisibility === right.channelVisibility &&
    left.version === right.version &&
    left.sourceBranch === right.sourceBranch &&
    left.sourceRevision === right.sourceRevision &&
    left.databaseMigration === right.databaseMigration &&
    (left.releaseNotes ?? undefined) === (right.releaseNotes ?? undefined) &&
    JSON.stringify(left.artifacts ?? []) === JSON.stringify(right.artifacts ?? []) &&
    JSON.stringify(left.sidecars) === JSON.stringify(right.sidecars)
  );
}

function promotePayloadMatchesSeal(seal, incoming) {
  if (!seal || typeof seal !== "object") {
    return false;
  }
  const sealReleaseNotes =
    typeof seal.releaseNotes === "string" && seal.releaseNotes.trim().length > 0
      ? seal.releaseNotes.trim()
      : undefined;
  const sealMigration =
    typeof seal.databaseMigration === "number"
      ? seal.databaseMigration
      : typeof seal.targetManifest?.databaseMigration === "number"
        ? seal.targetManifest.databaseMigration
        : undefined;
  return (
    seal.runId === incoming.runId &&
    seal.version === incoming.version &&
    seal.sourceBranch === incoming.sourceBranch &&
    seal.sourceRevision === incoming.sourceRevision &&
    sealReleaseNotes === incoming.releaseNotes &&
    (incoming.databaseMigration === undefined || incoming.databaseMigration === sealMigration)
  );
}

async function hashFileDigests(filePath) {
  const sha256 = crypto.createHash("sha256");
  const sha512 = crypto.createHash("sha512");
  let size = 0;
  for await (const chunk of fs.createReadStream(filePath)) {
    size += chunk.length;
    sha256.update(chunk);
    sha512.update(chunk);
  }
  return {
    sha256: sha256.digest("hex"),
    sha512: sha512.digest("base64"),
    size,
  };
}

function parseByteRange(rangeHeader, totalSize) {
  if (typeof rangeHeader !== "string" || !rangeHeader.trim()) {
    return null;
  }
  const trimmed = rangeHeader.trim();
  if (!trimmed.startsWith("bytes=") || trimmed.includes(",")) {
    return { unsatisfiable: true };
  }
  const spec = trimmed.slice("bytes=".length);
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match || (match[1] === "" && match[2] === "")) {
    return { unsatisfiable: true };
  }
  if (totalSize <= 0) {
    return { unsatisfiable: true };
  }
  let start;
  let end;
  if (match[1] === "") {
    const suffixLength = Number.parseInt(match[2], 10);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) {
      return { unsatisfiable: true };
    }
    start = Math.max(0, totalSize - suffixLength);
    end = totalSize - 1;
  } else {
    start = Number.parseInt(match[1], 10);
    end = match[2] === "" ? totalSize - 1 : Number.parseInt(match[2], 10);
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < 0 ||
      start >= totalSize ||
      end < start
    ) {
      return { unsatisfiable: true };
    }
    end = Math.min(end, totalSize - 1);
  }
  return { unsatisfiable: false, start, end };
}

function createAsyncQueue() {
  let tail = Promise.resolve();
  return function enqueue(operation) {
    const next = tail.then(operation, operation);
    tail = next.then(
      () => {},
      () => {},
    );
    return next;
  };
}

function createJwksVerifier(config) {
  let cache = {
    keysByKid: new Map(),
    fetchedAt: 0,
  };
  let inflightFetch = null;

  async function refreshJwks(force) {
    const now = Date.now();
    if (!force && cache.fetchedAt > 0 && now - cache.fetchedAt < config.jwksCacheTtlMs) {
      return cache.keysByKid;
    }
    if (force && cache.fetchedAt > 0 && now - cache.fetchedAt < MIN_JWKS_REFRESH_INTERVAL_MS) {
      return cache.keysByKid;
    }
    if (!inflightFetch) {
      inflightFetch = (async () => {
        const response = await fetch(config.oidcJwksUrl, {
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
          headers: { accept: "application/json" },
        });
        if (!response.ok) {
          throw new HttpError(
            502,
            `OIDC JWKS endpoint returned HTTP ${response.status}.`,
            "jwks_fetch_failed",
          );
        }
        const document = await response.json();
        const keys = Array.isArray(document?.keys) ? document.keys : [];
        const nextMap = new Map();
        for (const jwk of keys) {
          if (jwk && typeof jwk.kid === "string" && jwk.kty === "RSA") {
            try {
              const publicKey = crypto.createPublicKey({ key: jwk, format: "jwk" });
              nextMap.set(jwk.kid, publicKey);
            } catch {
              // Ignore malformed keys in the JWKS document.
            }
          }
        }
        cache = { keysByKid: nextMap, fetchedAt: Date.now() };
        return nextMap;
      })().finally(() => {
        inflightFetch = null;
      });
    }
    return inflightFetch;
  }

  return async function verifyOidcJwt(token, requiredEnvironment) {
    const parts = token.split(".");
    if (parts.length !== 3) {
      throw new HttpError(401, "Invalid bearer token.", "invalid_jwt");
    }
    const [headerB64, payloadB64, signatureB64] = parts;
    let header;
    let payload;
    try {
      header = JSON.parse(decodeBase64Url(headerB64).toString("utf8"));
      payload = JSON.parse(decodeBase64Url(payloadB64).toString("utf8"));
    } catch {
      throw new HttpError(401, "Malformed JWT header or payload.", "invalid_jwt");
    }
    if (!header || header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) {
      throw new HttpError(
        401,
        "Unsupported JWT algorithm or missing key ID.",
        "invalid_jwt_header",
      );
    }
    if (!payload || typeof payload !== "object") {
      throw new HttpError(401, "Malformed JWT claims.", "invalid_jwt_claims");
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const skew = config.oidcClockSkewSeconds;
    if (typeof payload.exp !== "number" || nowSec > payload.exp + skew) {
      throw new HttpError(401, "OIDC token has expired.", "oidc_expired");
    }
    if (typeof payload.nbf === "number" && nowSec + skew < payload.nbf) {
      throw new HttpError(401, "OIDC token is not yet valid.", "oidc_not_before");
    }
    if (typeof payload.iat === "number" && payload.iat > nowSec + skew) {
      throw new HttpError(401, "OIDC token issued-at time is in the future.", "oidc_future_iat");
    }
    if (payload.iss !== config.oidcIssuer) {
      throw new HttpError(403, "OIDC issuer mismatch.", "oidc_issuer_mismatch");
    }

    const audiences = Array.isArray(payload.aud)
      ? payload.aud
      : typeof payload.aud === "string"
        ? [payload.aud]
        : [];
    if (!audiences.includes(config.oidcAudience)) {
      throw new HttpError(403, "OIDC audience mismatch.", "oidc_audience_mismatch");
    }
    if (!config.githubRepository || payload.repository !== config.githubRepository) {
      throw new HttpError(
        403,
        "OIDC repository claim is not authorized.",
        "oidc_repository_mismatch",
      );
    }
    const expectedWorkflowRef = resolveExpectedWorkflowRef(config);
    const workflowRef = extractWorkflowRef(payload);
    if (!expectedWorkflowRef || !workflowRef || workflowRef !== expectedWorkflowRef) {
      throw new HttpError(403, "OIDC workflow claim is not authorized.", "oidc_workflow_mismatch");
    }
    if (requiredEnvironment && payload.environment !== requiredEnvironment) {
      throw new HttpError(
        403,
        "OIDC environment claim is not authorized.",
        "oidc_environment_mismatch",
      );
    }
    const workflowSha = typeof payload.sha === "string" ? payload.sha.trim() : "";
    if (!COMMIT_SHA_PATTERN.test(workflowSha)) {
      throw new HttpError(
        403,
        "OIDC sha claim must be a valid 40-character lowercase hex commit SHA.",
        "oidc_sha_invalid",
      );
    }

    let keysByKid = await refreshJwks(false);
    let publicKey = keysByKid.get(header.kid);
    if (!publicKey) {
      keysByKid = await refreshJwks(true);
      publicKey = keysByKid.get(header.kid);
    }
    if (!publicKey) {
      throw new HttpError(401, "Unknown OIDC signing key.", "oidc_unknown_kid");
    }

    const signature = decodeBase64Url(signatureB64);
    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, "ascii");
    const verified = crypto.verify("RSA-SHA256", signingInput, publicKey, signature);
    if (!verified) {
      throw new HttpError(401, "Invalid OIDC JWT signature.", "oidc_bad_signature");
    }

    return {
      authType: "oidc",
      actor: typeof payload.sub === "string" ? payload.sub : config.githubRepository,
      claims: payload,
      workflowSha,
      workflowRef,
    };
  };
}

const OIDC_ENV_KEYS = Object.freeze([
  "INTERNAL_RELAY_GITHUB_REPOSITORY",
  "INTERNAL_RELAY_GITHUB_WORKFLOW",
  "INTERNAL_RELAY_GITHUB_WORKFLOW_REF",
  "INTERNAL_RELAY_OIDC_REPOSITORY",
  "INTERNAL_RELAY_OIDC_WORKFLOW_REF",
  "INTERNAL_RELAY_OIDC_JWKS_URL",
  "INTERNAL_RELAY_OIDC_JWKS_URI",
  "INTERNAL_RELAY_OIDC_ISSUER",
  "INTERNAL_RELAY_OIDC_AUDIENCE",
  "INTERNAL_RELAY_OIDC_CLOCK_SKEW_SECONDS",
  "INTERNAL_RELAY_BUILD_ENVIRONMENT",
  "INTERNAL_RELAY_PUBLISH_ENVIRONMENT",
]);

const OIDC_CONFIG_KEYS = Object.freeze([
  "githubRepository",
  "githubWorkflow",
  "githubWorkflowRef",
  "oidcRepository",
  "oidcWorkflowRef",
  "oidcJwksUrl",
  "oidcJwksUri",
  "oidcJwks",
  "oidcIssuer",
  "oidcAudience",
  "oidcClockSkewSeconds",
  "buildEnvironment",
  "publishEnvironment",
]);

export function resolveRelayConfigFromEnv(env = process.env) {
  rejectPlaintextTokenEnvVar(
    env,
    "INTERNAL_RELAY_ENROLLMENT_TOKEN",
    "INTERNAL_RELAY_ENROLLMENT_TOKEN_SHA256S",
  );
  rejectPlaintextTokenEnvVar(
    env,
    "INTERNAL_RELAY_ENROLLMENT_TOKENS",
    "INTERNAL_RELAY_ENROLLMENT_TOKEN_SHA256S",
  );
  rejectPlaintextTokenEnvVar(
    env,
    "INTERNAL_RELAY_ADMIN_TOKEN",
    "INTERNAL_RELAY_ADMIN_TOKEN_SHA256",
  );
  rejectPlaintextTokenEnvVar(env, "INTERNAL_RELAY_CI_TOKEN", "INTERNAL_RELAY_CI_TOKEN_SHA256");

  const localTestStaticCiOnly = parseBooleanFlag(
    env.INTERNAL_RELAY_LOCAL_TEST_STATIC_CI_ONLY,
    "INTERNAL_RELAY_LOCAL_TEST_STATIC_CI_ONLY",
  );
  const ciTokenSha256 = normalizeSha256Digest(
    env.INTERNAL_RELAY_CI_TOKEN_SHA256,
    "INTERNAL_RELAY_CI_TOKEN_SHA256",
  );
  const ciAuth = resolveCiAuthConfig({
    ciTokenSha256,
    ciTokenDigests: env.INTERNAL_RELAY_CI_TOKEN_SHA256S,
    localTestStaticCiOnly,
    configuredOidcFields: collectConfiguredStringFields(env, OIDC_ENV_KEYS),
  });

  return {
    host: env.INTERNAL_RELAY_HOST?.trim() || DEFAULT_HOST,
    port: parseNonNegativeInt(env.INTERNAL_RELAY_PORT, DEFAULT_PORT),
    dataDir: path.resolve(env.INTERNAL_RELAY_DATA_DIR?.trim() || "./data"),
    publicBaseUrl: normalizePublicBaseUrl(env.INTERNAL_RELAY_PUBLIC_BASE_URL),
    enrollmentTokenSha256s: [
      ...new Set(
        parseSha256DigestList(
          env.INTERNAL_RELAY_ENROLLMENT_TOKEN_SHA256S,
          "INTERNAL_RELAY_ENROLLMENT_TOKEN_SHA256S",
        ),
      ),
    ],
    adminTokenSha256: normalizeSha256Digest(
      env.INTERNAL_RELAY_ADMIN_TOKEN_SHA256,
      "INTERNAL_RELAY_ADMIN_TOKEN_SHA256",
    ),
    ciAuthMode: ciAuth.ciAuthMode,
    localTestStaticCiOnly: ciAuth.localTestStaticCiOnly,
    ciTokenSha256: ciAuth.ciTokenSha256,
    ciTokenSha256s: ciAuth.ciTokenSha256s,
    oidcJwksUrl: ciAuth.localTestStaticCiOnly
      ? ""
      : env.INTERNAL_RELAY_OIDC_JWKS_URL?.trim() || DEFAULT_OIDC_JWKS_URL,
    oidcIssuer: ciAuth.localTestStaticCiOnly
      ? ""
      : env.INTERNAL_RELAY_OIDC_ISSUER?.trim() || DEFAULT_OIDC_ISSUER,
    oidcAudience: ciAuth.localTestStaticCiOnly
      ? ""
      : env.INTERNAL_RELAY_OIDC_AUDIENCE?.trim() || DEFAULT_OIDC_AUDIENCE,
    githubRepository: ciAuth.localTestStaticCiOnly
      ? ""
      : env.INTERNAL_RELAY_GITHUB_REPOSITORY?.trim() || "",
    githubWorkflow: ciAuth.localTestStaticCiOnly
      ? ""
      : env.INTERNAL_RELAY_GITHUB_WORKFLOW?.trim() || "",
    githubWorkflowRef: ciAuth.localTestStaticCiOnly
      ? ""
      : env.INTERNAL_RELAY_GITHUB_WORKFLOW_REF?.trim() || "",
    githubDefaultBranch: env.INTERNAL_RELAY_GITHUB_DEFAULT_BRANCH?.trim() || DEFAULT_GITHUB_BRANCH,
    buildEnvironment: ciAuth.localTestStaticCiOnly
      ? ""
      : env.INTERNAL_RELAY_BUILD_ENVIRONMENT?.trim() || "",
    publishEnvironment: ciAuth.localTestStaticCiOnly
      ? ""
      : env.INTERNAL_RELAY_PUBLISH_ENVIRONMENT?.trim() || "",
    deviceTtlDays: parseNonNegativeInt(env.INTERNAL_RELAY_DEVICE_TTL_DAYS, DEFAULT_DEVICE_TTL_DAYS),
    maxUploadBytes: parsePositiveInt(env.INTERNAL_RELAY_MAX_UPLOAD_BYTES, DEFAULT_MAX_UPLOAD_BYTES),
    oidcClockSkewSeconds: ciAuth.localTestStaticCiOnly
      ? undefined
      : parseNonNegativeInt(
          env.INTERNAL_RELAY_OIDC_CLOCK_SKEW_SECONDS,
          DEFAULT_OIDC_CLOCK_SKEW_SECONDS,
        ),
    jwksCacheTtlMs: parsePositiveInt(
      env.INTERNAL_RELAY_JWKS_CACHE_TTL_MS,
      DEFAULT_JWKS_CACHE_TTL_MS,
    ),
    requiredTargets: parseRequiredTargets(env.INTERNAL_RELAY_REQUIRED_TARGETS, {
      allowSubset: false,
    }),
  };
}

export function createRelayServer(rawConfig, internalOptions = {}) {
  const localTestStaticCiOnly = parseBooleanFlag(
    rawConfig.localTestStaticCiOnly,
    "localTestStaticCiOnly",
  );
  const ciTokenSha256 = normalizeSha256Digest(rawConfig.ciTokenSha256, "ciTokenSha256");
  const ciAuth = resolveCiAuthConfig({
    ciTokenSha256,
    ciTokenDigests: rawConfig.ciTokenDigests ?? rawConfig.ciTokenSha256s,
    localTestStaticCiOnly,
    configuredOidcFields: collectConfiguredStringFields(rawConfig, OIDC_CONFIG_KEYS),
  });
  const requiredTargets =
    internalOptions?.unsafeTestRequiredTargets !== undefined
      ? parseRequiredTargets(internalOptions.unsafeTestRequiredTargets, { allowSubset: true })
      : parseRequiredTargets(rawConfig.requiredTargets, { allowSubset: false });

  const config = {
    host: rawConfig.host ?? DEFAULT_HOST,
    port: rawConfig.port ?? DEFAULT_PORT,
    dataDir: path.resolve(rawConfig.dataDir),
    publicBaseUrl: normalizePublicBaseUrl(rawConfig.publicBaseUrl),
    enrollmentTokenSha256s: [
      ...new Set(parseSha256DigestList(rawConfig.enrollmentTokenSha256s, "enrollmentTokenSha256s")),
    ],
    adminTokenSha256: normalizeSha256Digest(rawConfig.adminTokenSha256, "adminTokenSha256"),
    ciAuthMode: ciAuth.ciAuthMode,
    localTestStaticCiOnly: ciAuth.localTestStaticCiOnly,
    ciTokenSha256: ciAuth.ciTokenSha256,
    ciTokenSha256s: ciAuth.ciTokenSha256s,
    oidcJwksUrl: ciAuth.localTestStaticCiOnly
      ? ""
      : (rawConfig.oidcJwksUrl ?? DEFAULT_OIDC_JWKS_URL),
    oidcIssuer: ciAuth.localTestStaticCiOnly ? "" : (rawConfig.oidcIssuer ?? DEFAULT_OIDC_ISSUER),
    oidcAudience: ciAuth.localTestStaticCiOnly
      ? ""
      : (rawConfig.oidcAudience ?? DEFAULT_OIDC_AUDIENCE),
    githubRepository: ciAuth.localTestStaticCiOnly ? "" : (rawConfig.githubRepository ?? ""),
    githubWorkflow: ciAuth.localTestStaticCiOnly
      ? ""
      : typeof rawConfig.githubWorkflow === "string"
        ? rawConfig.githubWorkflow.trim()
        : "",
    githubWorkflowRef: ciAuth.localTestStaticCiOnly
      ? ""
      : typeof rawConfig.githubWorkflowRef === "string"
        ? rawConfig.githubWorkflowRef.trim()
        : "",
    githubDefaultBranch:
      typeof rawConfig.githubDefaultBranch === "string" &&
      rawConfig.githubDefaultBranch.trim().length > 0
        ? rawConfig.githubDefaultBranch.trim()
        : DEFAULT_GITHUB_BRANCH,
    buildEnvironment: ciAuth.localTestStaticCiOnly ? "" : (rawConfig.buildEnvironment ?? ""),
    publishEnvironment: ciAuth.localTestStaticCiOnly ? "" : (rawConfig.publishEnvironment ?? ""),
    deviceTtlDays: rawConfig.deviceTtlDays ?? DEFAULT_DEVICE_TTL_DAYS,
    maxUploadBytes: rawConfig.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES,
    oidcClockSkewSeconds: ciAuth.localTestStaticCiOnly
      ? undefined
      : (rawConfig.oidcClockSkewSeconds ?? DEFAULT_OIDC_CLOCK_SKEW_SECONDS),
    jwksCacheTtlMs: rawConfig.jwksCacheTtlMs ?? DEFAULT_JWKS_CACHE_TTL_MS,
    requiredTargets,
  };

  const publicOrigin = new URL(config.publicBaseUrl).origin;
  const hooks = internalOptions?.hooks ?? {};
  const tmpRoot = path.join(config.dataDir, "tmp");
  const stagingRoot = path.join(config.dataDir, "staging");
  const stagingIncomingRoot = path.join(tmpRoot, "staging-incoming");
  const legacyStagingIncomingRoot = path.join(config.dataDir, "staging-incoming");
  const promotedRunsRoot = path.join(config.dataDir, "promoted-runs");
  const releasesRoot = path.join(config.dataDir, "releases");
  const currentDir = path.join(config.dataDir, "current");
  const currentManifestPath = path.join(currentDir, "internal.json");
  const pointerStatePath = path.join(currentDir, ".pointer-state.json");
  const devicesFilePath = path.join(config.dataDir, "devices.json");
  const auditFilePath = path.join(config.dataDir, "audit.ndjson");

  fs.mkdirSync(tmpRoot, { recursive: true });

  const verifyOidcJwt = createJwksVerifier(config);
  const enqueueDeviceMutation = createAsyncQueue();
  const enqueueAuditWrite = createAsyncQueue();
  const withPointerLock = createAsyncQueue();
  const runLocks = new Map();
  const activePromotions = new Set();

  function writeFileAtomically(filePath, content) {
    return writeFileAtomicallyToDir(filePath, content, tmpRoot, hooks.onBeforeAtomicRename);
  }

  async function sweepTmpDir() {
    await fsp.mkdir(tmpRoot, { recursive: true });
    const entries = await fsp.readdir(tmpRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      await fsp
        .rm(resolveContainedPath(tmpRoot, entry.name), { recursive: true, force: true })
        .catch(() => {});
    }
    const legacyEntries = await fsp
      .readdir(legacyStagingIncomingRoot, { withFileTypes: true })
      .catch(() => []);
    for (const entry of legacyEntries) {
      await fsp
        .rm(resolveContainedPath(legacyStagingIncomingRoot, entry.name), {
          recursive: true,
          force: true,
        })
        .catch(() => {});
    }
  }

  function extractCiProvenance(auth) {
    if (auth.authType === "oidc") {
      const repository =
        typeof auth.claims?.repository === "string" && auth.claims.repository.trim().length > 0
          ? auth.claims.repository.trim()
          : config.githubRepository || null;
      return {
        authMode: "oidc",
        repository,
        workflowSha: auth.workflowSha,
        workflowRef: auth.workflowRef,
      };
    }
    return {
      authMode: "local_test_static",
    };
  }

  function recordMatchesCiProvenance(record, runId, expected) {
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      return false;
    }
    if (record.runId !== runId || record.authMode !== expected.authMode) {
      return false;
    }
    if (expected.authMode === "oidc") {
      return (
        record.repository === expected.repository &&
        record.workflowSha === expected.workflowSha &&
        record.workflowRef === expected.workflowRef
      );
    }
    return true;
  }

  function pickProvenanceFields(source) {
    if (!source || typeof source !== "object") return {};
    return {
      ...(source.authMode === "oidc" || source.authMode === "local_test_static"
        ? { authMode: source.authMode }
        : {}),
      ...(typeof source.repository === "string" && source.repository.length > 0
        ? { repository: source.repository }
        : {}),
      ...(typeof source.workflowSha === "string" && source.workflowSha.length > 0
        ? { workflowSha: source.workflowSha }
        : {}),
      ...(typeof source.workflowRef === "string" && source.workflowRef.length > 0
        ? { workflowRef: source.workflowRef }
        : {}),
    };
  }

  function withRunLock(runId, operation) {
    let entry = runLocks.get(runId);
    if (!entry) {
      entry = { tail: Promise.resolve(), pending: 0 };
      runLocks.set(runId, entry);
    }
    entry.pending += 1;
    const next = entry.tail.then(operation, operation);
    const settled = next.then(
      () => {},
      () => {},
    );
    entry.tail = settled;
    void settled.finally(() => {
      entry.pending -= 1;
      if (entry.pending === 0 && runLocks.get(runId) === entry) {
        runLocks.delete(runId);
      }
    });
    return next;
  }

  function getPromotingSealPath(runId) {
    return resolveContainedPath(stagingRoot, runId, ".promoting.json");
  }

  function getConflictSealPath(runId) {
    return resolveContainedPath(stagingRoot, runId, ".conflict.json");
  }

  function getPromotedSealPath(runId) {
    return resolveContainedPath(stagingRoot, runId, ".promoted.json");
  }

  function getPromotedLedgerPath(runId) {
    return resolveContainedPath(promotedRunsRoot, `${runId}.json`);
  }

  function getReleaseMetaPath(version) {
    return resolveContainedPath(releasesRoot, version, ".release-meta.json");
  }

  async function isRunSealedOrPromoted(runId) {
    if (await pathExists(getConflictSealPath(runId))) {
      return { sealed: true, reason: "version_already_published" };
    }
    if (
      (await pathExists(getPromotedSealPath(runId))) ||
      (await pathExists(getPromotedLedgerPath(runId)))
    ) {
      return { sealed: true, reason: "run_already_promoted" };
    }
    if (await pathExists(getPromotingSealPath(runId))) {
      return { sealed: true, reason: "promotion_in_progress" };
    }
    return { sealed: false, reason: null };
  }

  async function readPromotedRecord(runId, pendingSeal) {
    const promoted = await readJsonFileIfExists(getPromotedSealPath(runId));
    const ledger = await readJsonFileIfExists(getPromotedLedgerPath(runId));
    const record = promoted ?? ledger;
    if (record) {
      verifySealIdentity(record);
      if (record.runId !== runId) throw provenanceMismatch();
      if (promoted && ledger) verifyReleaseMeta(promoted, ledger);
      if (pendingSeal) verifyReleaseMeta(pendingSeal, record);
    }
    return record;
  }

  async function readPointerState() {
    const rawState = await readJsonFileIfExists(pointerStatePath);
    const state = rawState ?? {
      activeSealSeq: 0,
      activeRunId: null,
      activeVersion: null,
      nextSealSeq: 1,
      allocatedRuns: {},
    };
    const { activeSealSeq, activeRunId, activeVersion, nextSealSeq } = state;
    const allocatedRuns = state.allocatedRuns === undefined ? {} : state.allocatedRuns;
    if (
      !Number.isSafeInteger(nextSealSeq) ||
      nextSealSeq < 1 ||
      !Number.isSafeInteger(activeSealSeq) ||
      activeSealSeq < 0 ||
      activeSealSeq >= nextSealSeq ||
      !allocatedRuns ||
      typeof allocatedRuns !== "object" ||
      Array.isArray(allocatedRuns) ||
      Object.entries(allocatedRuns).some(
        ([id, seq]) =>
          !RUN_ID_PATTERN.test(id) || !Number.isSafeInteger(seq) || seq < 1 || seq >= nextSealSeq,
      ) ||
      (activeSealSeq === 0
        ? activeRunId !== null || activeVersion !== null
        : typeof activeRunId !== "string" ||
          !RUN_ID_PATTERN.test(activeRunId) ||
          typeof activeVersion !== "string" ||
          !VERSION_PATTERN.test(activeVersion) ||
          (Object.hasOwn(allocatedRuns, activeRunId) &&
            allocatedRuns[activeRunId] !== activeSealSeq))
    )
      throw provenanceMismatch();

    return { nextSealSeq, activeSealSeq, activeRunId, activeVersion, allocatedRuns };
  }

  async function verifyInstalledOwner(meta, version, manifest) {
    verifySealIdentity(meta);
    if (
      meta.version !== version ||
      meta.runId === "." ||
      meta.runId.includes("..") ||
      !Number.isSafeInteger(meta.sealSeq) ||
      meta.sealSeq < 1 ||
      (await pathExists(getConflictSealPath(meta.runId)))
    )
      throw provenanceMismatch();
    let corroborated = false;
    let manifestBound = meta.manifestSha256 !== undefined;
    for (const recordPath of [
      getPromotingSealPath(meta.runId),
      getPromotedSealPath(meta.runId),
      getPromotedLedgerPath(meta.runId),
    ]) {
      const record = await readJsonFileIfExists(recordPath);
      if (record === null) continue;
      verifyReleaseMeta(meta, record);
      if (manifest) {
        if (
          record.releaseNotes !== manifest.releaseNotes ||
          (record.channel !== undefined && record.channel !== manifest.channel) ||
          (recordPath === getPromotingSealPath(meta.runId)
            ? !manifestsEqual(record.targetManifest, manifest) ||
              record.targetManifest.buildTimestamp !== manifest.buildTimestamp
            : record.artifactCount !== manifest.artifacts.length)
        )
          throw provenanceMismatch();
        if (recordPath === getPromotingSealPath(meta.runId)) manifestBound = true;
      }
      corroborated = true;
    }
    // Finalized legacy records retain only the artifact count. The configured
    // download prefix is the remaining evidence for the origin of their URLs.
    if (manifest && !manifestBound) {
      const prefix = `${config.publicBaseUrl}/downloads/${encodeURIComponent(version)}/`;
      if (
        manifest.artifacts.some(
          (artifact) =>
            typeof artifact?.url !== "string" ||
            artifact.url !== prefix + artifact.url.split("/").slice(-2).join("/"),
        )
      )
        throw provenanceMismatch();
    }
    const provenance = await readJsonFileIfExists(
      resolveContainedPath(stagingRoot, meta.runId, ".provenance.json"),
    );
    if (provenance) verifyBoundProvenance(meta, provenance);
    return corroborated;
  }

  async function verifyInstalledRelease(meta, version, manifest) {
    if (meta.formatVersion === 2) {
      if (
        !meta.targetManifest ||
        sha256Hex(JSON.stringify(meta.targetManifest)) !== meta.manifestSha256
      )
        throw provenanceMismatch();
      manifest ??= meta.targetManifest;
    }
    if (manifest) {
      verifyTargetManifest(meta, manifest);
      if (
        meta.manifestSha256 !== undefined &&
        meta.manifestSha256 !== sha256Hex(JSON.stringify(manifest))
      )
        throw provenanceMismatch();
    }
    if (!(await verifyInstalledOwner(meta, version, manifest))) throw provenanceMismatch();
    if (manifest) await verifyInstalledArtifacts(manifest, meta.formatVersion === 2);
  }

  async function readPointerRelease(version, state, manifest) {
    const meta = await readJsonFileIfExists(getReleaseMetaPath(version));
    if (meta === null) throw provenanceMismatch();
    await verifyInstalledRelease(meta, version, manifest);
    verifyPointerOwnership(state, meta);
    return meta;
  }

  async function readAndReconcilePointerState() {
    const rawState = await readPointerState();
    const currentManifest = await readJsonFileIfExists(currentManifestPath);
    // readPointerState guarantees that a zero sequence has no active version or run.
    if (currentManifest === null && rawState.activeSealSeq > 0) throw provenanceMismatch();
    let pointer = rawState;
    if (currentManifest) {
      const { version } = currentManifest;
      if (typeof version !== "string" || !VERSION_PATTERN.test(version)) throw provenanceMismatch();
      const meta = await readPointerRelease(version, rawState, currentManifest);
      if (rawState.activeVersion !== version) {
        // The manifest is written first. Verify both ends before accepting a forward step.
        if (
          meta.sealSeq <= rawState.activeSealSeq ||
          rawState.allocatedRuns[meta.runId] !== meta.sealSeq
        )
          throw provenanceMismatch();
        if (rawState.activeVersion !== null)
          await readPointerRelease(rawState.activeVersion, rawState);
        pointer = {
          ...rawState,
          activeVersion: version,
          activeRunId: meta.runId,
          activeSealSeq: meta.sealSeq,
        };
      }
    }
    return { pointer, rawState, currentManifest };
  }

  function verifyPointerOwnership(state, meta) {
    const sameVersion = state.activeVersion === meta.version;
    const sameRun = state.activeRunId === meta.runId;
    const sameSequence = state.activeSealSeq === meta.sealSeq;
    if ((sameVersion || sameRun || sameSequence) && !(sameVersion && sameRun && sameSequence)) {
      throw provenanceMismatch();
    }
    if (
      (Object.hasOwn(state.allocatedRuns, meta.runId) &&
        state.allocatedRuns[meta.runId] !== meta.sealSeq) ||
      Object.entries(state.allocatedRuns).some(
        ([runId, sealSeq]) => runId !== meta.runId && sealSeq === meta.sealSeq,
      )
    ) {
      throw provenanceMismatch();
    }
  }

  async function writePointerState(state) {
    await writeFileAtomically(pointerStatePath, `${JSON.stringify(state, null, 2)}\n`);
  }

  async function allocateSealSeq(runId) {
    return withPointerLock(async () => {
      const { pointer: state } = await readAndReconcilePointerState();
      const existingSeq = state.allocatedRuns[runId];
      if (typeof existingSeq === "number" && Number.isInteger(existingSeq) && existingSeq >= 1) {
        return existingSeq;
      }
      const sealSeq = state.nextSealSeq;
      await writePointerState({
        ...state,
        nextSealSeq: sealSeq + 1,
        allocatedRuns: {
          ...state.allocatedRuns,
          [runId]: sealSeq,
        },
      });
      return sealSeq;
    });
  }

  async function findPublishedVersionConflict(
    version,
    runId,
    { pointer, rawState, currentManifest },
    seal,
  ) {
    if (
      seal &&
      ((Object.hasOwn(rawState.allocatedRuns, runId) &&
        rawState.allocatedRuns[runId] !== seal.sealSeq) ||
        (rawState.activeRunId === runId &&
          (rawState.activeVersion !== version || rawState.activeSealSeq !== seal.sealSeq)))
    ) {
      throw provenanceMismatch();
    }
    const releaseMeta = await readJsonFileIfExists(getReleaseMetaPath(version));
    if (
      releaseMeta === null &&
      (currentManifest?.version === version ||
        pointer.activeVersion === version ||
        rawState.activeVersion === version ||
        (await pathExists(resolveContainedPath(releasesRoot, version))))
    )
      throw provenanceMismatch();
    if (releaseMeta) {
      verifyPointerOwnership(rawState, releaseMeta);
      verifyPointerOwnership(pointer, releaseMeta);
    }

    const ledgerEntries = await fsp
      .readdir(promotedRunsRoot, { withFileTypes: true })
      .catch((error) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
    for (const entry of ledgerEntries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) {
        continue;
      }
      const record = await readJsonFileIfExists(resolveContainedPath(promotedRunsRoot, entry.name));
      if (record === null) continue;
      if (
        typeof record.runId !== "string" ||
        !RUN_ID_PATTERN.test(record.runId) ||
        record.runId === "." ||
        record.runId.includes("..") ||
        entry.name !== `${record.runId}.json` ||
        typeof record.version !== "string" ||
        !VERSION_PATTERN.test(record.version)
      ) {
        throw provenanceMismatch();
      }
      if (
        record.version === version &&
        record.pointerPublished !== false &&
        !(await readJsonFileIfExists(getConflictSealPath(record.runId)))
      ) {
        verifyReleaseMeta(record, releaseMeta);
      }
    }

    if (releaseMeta !== null && releaseMeta.runId !== runId) {
      const owner = releaseMeta.runId;
      if (!(await verifyInstalledOwner(releaseMeta, version))) throw provenanceMismatch();
      return { conflict: true, existingRunId: owner };
    }

    return { conflict: false, existingRunId: null };
  }

  async function readStagingProvenance(runId) {
    const provenancePath = resolveContainedPath(stagingRoot, runId, ".provenance.json");
    const record = await readJsonFileIfExists(provenancePath);
    if (record === null) {
      throw new HttpError(
        409,
        "Staged provenance metadata is missing.",
        "staging_provenance_missing",
      );
    }
    return record;
  }

  function verifySealIdentity(seal) {
    if (
      typeof seal.runId !== "string" ||
      !RUN_ID_PATTERN.test(seal.runId) ||
      typeof seal.version !== "string" ||
      !VERSION_PATTERN.test(seal.version) ||
      typeof seal.sourceRevision !== "string" ||
      !COMMIT_SHA_PATTERN.test(seal.sourceRevision) ||
      seal.authMode !== config.ciAuthMode ||
      (seal.authMode === "oidc" &&
        (!config.githubRepository ||
          seal.repository !== config.githubRepository ||
          seal.workflowRef !== resolveExpectedWorkflowRef(config) ||
          typeof seal.workflowSha !== "string" ||
          !COMMIT_SHA_PATTERN.test(seal.workflowSha)))
    ) {
      throw provenanceMismatch();
    }
  }

  async function verifySealProvenance(seal) {
    verifySealIdentity(seal);
    verifyBoundProvenance(seal, await readStagingProvenance(seal.runId));
  }

  function verifyManifestBinding(left, right) {
    if (left.formatVersion === undefined && right.formatVersion === undefined) return;
    if (
      left.formatVersion !== 2 ||
      right.formatVersion !== 2 ||
      typeof left.manifestSha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(left.manifestSha256) ||
      left.manifestSha256 !== right.manifestSha256
    )
      throw provenanceMismatch();
  }

  function verifyBoundProvenance(seal, provenance) {
    if (
      !recordMatchesCiProvenance(provenance, seal.runId, seal) ||
      provenance.version !== seal.version ||
      provenance.sourceRevision !== seal.sourceRevision
    ) {
      throw provenanceMismatch();
    }
    verifyManifestBinding(seal, provenance);
  }

  function verifyReleaseMeta(seal, meta) {
    if (
      !recordMatchesCiProvenance(meta, seal.runId, seal) ||
      meta.version !== seal.version ||
      meta.sourceRevision !== seal.sourceRevision ||
      meta.sourceBranch !== seal.sourceBranch ||
      meta.databaseMigration !== seal.databaseMigration ||
      meta.sealedAt !== seal.sealedAt ||
      (seal.sealSeq !== undefined && meta.sealSeq !== seal.sealSeq)
    ) {
      throw provenanceMismatch();
    }
    verifyManifestBinding(seal, meta);
  }

  function verifyTargetManifest(seal, installedManifest) {
    const manifest = installedManifest ?? seal.targetManifest;
    if (
      manifest?.version !== seal.version ||
      manifest.channel !== "internal" ||
      manifest.channelVisibility !== "protected" ||
      (seal.channel !== undefined && seal.channel !== manifest.channel) ||
      manifest.sourceRevision !== seal.sourceRevision ||
      manifest.sourceBranch !== seal.sourceBranch ||
      manifest.databaseMigration !== seal.databaseMigration
    ) {
      throw provenanceMismatch();
    }
    const present = new Set(
      (Array.isArray(manifest.artifacts) ? manifest.artifacts : []).map(
        (artifact) => `${artifact?.platform}/${artifact?.arch}`,
      ),
    );
    const missing = config.requiredTargets.filter((target) => !present.has(target));
    if (missing.length > 0) {
      if (installedManifest) throw provenanceMismatch();
      throw new HttpError(
        409,
        `Sealed release is missing required target(s): ${missing.join(", ")}.`,
        "missing_required_targets",
      );
    }
  }

  // Cache only the last installed manifest's files. Repeated pointer checks in a
  // promotion can reuse digests while the file identity and timestamps agree.
  let installedDigests = new Map();
  async function verifyInstalledArtifacts(manifest, verifyFileSet) {
    const nextDigests = new Map();
    const installedFiles = new Set();
    if (verifyFileSet) {
      const root = resolveContainedPath(releasesRoot, manifest.version);
      const targets = await fsp
        .readdir(root, { withFileTypes: true })
        .catch(rejectUnreadableArtifact);
      for (const target of targets) {
        if (target.name === ".release-meta.json" && target.isFile()) continue;
        if (!target.isDirectory() || !TARGET_MAP.has(target.name)) throw provenanceMismatch();
        const dir = resolveContainedPath(root, target.name);
        const entries = await fsp
          .readdir(dir, { withFileTypes: true })
          .catch(rejectUnreadableArtifact);
        for (const entry of entries) {
          if (!entry.isFile()) throw provenanceMismatch();
          installedFiles.add(path.join(dir, entry.name));
        }
      }
    }
    const sidecars = verifyFileSet ? (manifest.sidecars ?? []) : [];
    if (!Array.isArray(sidecars)) throw provenanceMismatch();
    for (const [index, artifact] of [...manifest.artifacts, ...sidecars].entries()) {
      const isPrimary = index < manifest.artifacts.length;
      const url = typeof artifact?.url === "string" ? URL.parse(artifact.url) : null;
      if (
        !url ||
        !["https:", "http:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      )
        throw provenanceMismatch();
      const [downloads, version, target, encodedName] = url.pathname.split("/").slice(-4);
      if (downloads !== "downloads" || version !== encodeURIComponent(manifest.version))
        throw provenanceMismatch();
      const spec = TARGET_MAP.get(target);
      if (!spec || spec.platform !== artifact.platform || spec.arch !== artifact.arch)
        throw provenanceMismatch();
      // File names use the upload allowlist. '+' is its only URL-escaped character.
      const name = encodedName?.replaceAll("%2B", "+");
      if (
        !name ||
        encodeURIComponent(name) !== encodedName ||
        !FILE_NAME_PATTERN.test(name) ||
        name.includes("..") ||
        spec.extensions.some((ext) => name.toLowerCase().endsWith(ext)) !== isPrimary
      )
        throw provenanceMismatch();
      const file = resolveContainedPath(releasesRoot, manifest.version, target, name);
      if (nextDigests.has(file) || (verifyFileSet && !installedFiles.delete(file)))
        throw provenanceMismatch();
      const stat = await fsp.lstat(file, { bigint: true }).catch(rejectUnreadableArtifact);
      if (!stat.isFile()) throw provenanceMismatch();
      const identity = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("/");
      let cached = installedDigests.get(file);
      if (cached?.identity !== identity) {
        cached = { identity, digests: await hashFileDigests(file).catch(rejectUnreadableArtifact) };
      }
      const { size, sha256, sha512 } = cached.digests;
      if (size !== artifact.size || sha256 !== artifact.sha256 || sha512 !== artifact.sha512)
        throw provenanceMismatch();
      nextDigests.set(file, cached);
    }
    if (installedFiles.size) throw provenanceMismatch();
    installedDigests = nextDigests;
  }

  function rejectUnreadableArtifact(error) {
    if (["ENOENT", "ENOTDIR", "EISDIR", "EACCES", "EPERM"].includes(error.code))
      throw provenanceMismatch();
    throw error;
  }

  async function isSealAlreadyPublished(seal, currentManifest) {
    const releaseMeta = await readJsonFileIfExists(getReleaseMetaPath(seal.version));
    verifyTargetManifest(seal);
    if (!releaseMeta) return { manifestPublished: false, releasePublished: false };
    verifyReleaseMeta(seal, releaseMeta);
    await verifyInstalledRelease(releaseMeta, seal.version, seal.targetManifest);
    if (currentManifest?.version === seal.version) {
      if (!manifestsEqual(currentManifest, seal.targetManifest)) throw provenanceMismatch();
      return { manifestPublished: true, releasePublished: true };
    }
    return { manifestPublished: false, releasePublished: true };
  }

  async function publishReleaseAndPointer(
    seal,
    { releaseStagingDir = null, releaseDestDir = null, recovery = false } = {},
  ) {
    return withPointerLock(async () => {
      const snapshot = await readAndReconcilePointerState();
      const sealSeq = typeof seal.sealSeq === "number" ? seal.sealSeq : 0;

      const versionConflict = await findPublishedVersionConflict(
        seal.version,
        seal.runId,
        snapshot,
        seal,
      );
      if (versionConflict.conflict) {
        throw new HttpError(
          409,
          `Version ${seal.version} has already been published by another run.`,
          "version_already_published",
          { existingRunId: versionConflict.existingRunId },
        );
      }

      await verifySealProvenance(seal);
      const hasStagedRelease = releaseStagingDir && !(await pathExists(releaseDestDir));
      verifyTargetManifest(seal);
      if (hasStagedRelease) {
        const stagedMeta = await readJsonFileIfExists(
          resolveContainedPath(releaseStagingDir, ".release-meta.json"),
        );
        verifyReleaseMeta(seal, stagedMeta);
      }
      if (snapshot.pointer.activeSealSeq > sealSeq) {
        if (
          !hasStagedRelease &&
          !(await isSealAlreadyPublished(seal, snapshot.currentManifest)).releasePublished
        )
          throw provenanceMismatch();
        return {
          pointerPublished: false,
          superseded: true,
          supersededByRunId: snapshot.pointer.activeRunId,
        };
      }

      if (hasStagedRelease) {
        await fsp.rename(releaseStagingDir, releaseDestDir);
      } else if (releaseStagingDir) {
        await fsp.rm(releaseStagingDir, { recursive: true, force: true });
      }

      if (
        snapshot.currentManifest?.version !== seal.version &&
        typeof hooks.onBeforeWriteCurrentManifest === "function"
      ) {
        await hooks.onBeforeWriteCurrentManifest({
          runId: seal.runId,
          version: seal.version,
          sealSeq,
          recovery,
        });
      }
      const installed = await isSealAlreadyPublished(seal, snapshot.currentManifest);
      if (!installed.releasePublished) throw provenanceMismatch();
      if (!installed.manifestPublished) {
        await writeFileAtomically(
          currentManifestPath,
          `${JSON.stringify(seal.targetManifest, null, 2)}\n`,
        );
      }

      await writePointerState({
        nextSealSeq: Math.max(snapshot.pointer.nextSealSeq, sealSeq + 1),
        activeSealSeq: Math.max(snapshot.pointer.activeSealSeq, sealSeq),
        activeRunId: seal.runId,
        activeVersion: seal.version,
        allocatedRuns: {
          ...snapshot.pointer.allocatedRuns,
          ...(sealSeq > 0 ? { [seal.runId]: sealSeq } : {}),
        },
      });

      return {
        pointerPublished: true,
        superseded: false,
        supersededByRunId: null,
      };
    });
  }

  async function finalizePromotedRun(
    seal,
    { recoveredBeforeAck = false, pointerPublished = true, supersededByRunId = null } = {},
  ) {
    const runStagingDir = resolveContainedPath(stagingRoot, seal.runId);
    const artifactCount = Array.isArray(seal.targetManifest?.artifacts)
      ? seal.targetManifest.artifacts.length
      : typeof seal.artifactCount === "number"
        ? seal.artifactCount
        : 0;
    const promotedRecord = {
      runId: seal.runId,
      ...(typeof seal.sealSeq === "number" ? { sealSeq: seal.sealSeq } : {}),
      version: seal.version,
      sourceBranch: seal.sourceBranch,
      sourceRevision: seal.sourceRevision,
      ...(seal.releaseNotes !== undefined ? { releaseNotes: seal.releaseNotes } : {}),
      databaseMigration: seal.databaseMigration,
      ...pickProvenanceFields(seal),
      ...(seal.formatVersion === 2 && { formatVersion: 2, manifestSha256: seal.manifestSha256 }),
      artifactCount,
      sealedAt: seal.sealedAt,
      promotedAt: new Date().toISOString(),
      recoveredBeforeAck,
      pointerPublished,
      ...(supersededByRunId ? { supersededByRunId } : {}),
    };
    const serialized = `${JSON.stringify(promotedRecord, null, 2)}\n`;
    await writeFileAtomically(getPromotedLedgerPath(seal.runId), serialized);
    await writeFileAtomically(getPromotedSealPath(seal.runId), serialized);
    await fsp.rm(getPromotingSealPath(seal.runId), { force: true }).catch(() => {});
    const entries = await fsp.readdir(runStagingDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name === ".promoted.json" || entry.name === ".provenance.json") continue;
      await fsp
        .rm(resolveContainedPath(runStagingDir, entry.name), {
          recursive: true,
          force: true,
        })
        .catch(() => {});
    }
    return promotedRecord;
  }

  async function sealConflictingRun(seal, existingRunId = null) {
    const conflictRecord = {
      runId: seal.runId,
      ...(typeof seal.sealSeq === "number" ? { sealSeq: seal.sealSeq } : {}),
      version: seal.version,
      sourceBranch: seal.sourceBranch,
      sourceRevision: seal.sourceRevision,
      ...(seal.releaseNotes !== undefined ? { releaseNotes: seal.releaseNotes } : {}),
      databaseMigration: seal.databaseMigration,
      ...pickProvenanceFields(seal),
      reason: "version_already_published",
      ...(existingRunId ? { existingRunId } : {}),
      sealedAt: seal.sealedAt,
      conflictedAt: new Date().toISOString(),
    };
    await writeFileAtomically(
      getConflictSealPath(seal.runId),
      `${JSON.stringify(conflictRecord, null, 2)}\n`,
    );
    await fsp.rm(getPromotingSealPath(seal.runId), { force: true }).catch(() => {});
    await fsp.rm(getPromotedLedgerPath(seal.runId), { force: true });
    await fsp.rm(getPromotedSealPath(seal.runId), { force: true });
    return conflictRecord;
  }

  async function reconcilePendingPromotionsOnStartup() {
    await sweepTmpDir();
    let entries;
    try {
      entries = await fsp.readdir(stagingRoot, { withFileTypes: true });
    } catch (error) {
      if (error && error.code === "ENOENT") {
        return;
      }
      throw error;
    }

    const candidates = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !RUN_ID_PATTERN.test(entry.name)) {
        continue;
      }
      const runId = entry.name;
      const seal = await readJsonFileIfExists(getPromotingSealPath(runId)).catch(async (error) => {
        if (!(error instanceof HttpError)) throw error;
        await appendAudit({
          event: "promote_release",
          outcome: "denied",
          status: error.status,
          runId,
          reason: error.reason,
        });
        return null;
      });
      if (!seal || seal.runId !== runId || !seal.targetManifest) {
        continue;
      }
      candidates.push({
        runId,
        sealSeq: typeof seal.sealSeq === "number" ? seal.sealSeq : 0,
      });
    }
    // Reconcile highest sealSeq first so older superseded seals never transiently flash the pointer.
    candidates.sort((left, right) => right.sealSeq - left.sealSeq);

    for (const { runId } of candidates) {
      await withRunLock(runId, async () => {
        const seal = await readJsonFileIfExists(getPromotingSealPath(runId));
        if (!seal || seal.runId !== runId || !seal.targetManifest) {
          return;
        }
        if (await pathExists(getConflictSealPath(runId))) return;
        const decision = await withPointerLock(async () => {
          await verifySealProvenance(seal);
          await readPromotedRecord(runId, seal);
          const snapshot = await readAndReconcilePointerState();
          const versionConflict = await findPublishedVersionConflict(
            seal.version,
            seal.runId,
            snapshot,
            seal,
          );
          if (versionConflict.conflict) {
            return {
              action: "conflict",
              existingRunId: versionConflict.existingRunId,
              supersededByRunId: null,
            };
          }
          const published = await isSealAlreadyPublished(seal, snapshot.currentManifest);
          const sealSeq = typeof seal.sealSeq === "number" ? seal.sealSeq : 0;
          if (published.releasePublished && snapshot.pointer.activeSealSeq > sealSeq) {
            return {
              action: "superseded",
              existingRunId: null,
              supersededByRunId: snapshot.pointer.activeRunId,
            };
          }
          if (published.manifestPublished) {
            if (snapshot.pointer !== snapshot.rawState) {
              await writePointerState(snapshot.pointer);
            }
            return { action: "finalize_published", existingRunId: null, supersededByRunId: null };
          }
          if (published.releasePublished) {
            await writeFileAtomically(
              currentManifestPath,
              `${JSON.stringify(seal.targetManifest, null, 2)}\n`,
            );
            await writePointerState({
              nextSealSeq: Math.max(snapshot.pointer.nextSealSeq, sealSeq + 1),
              activeSealSeq: Math.max(snapshot.pointer.activeSealSeq, sealSeq),
              activeRunId: seal.runId,
              activeVersion: seal.version,
              allocatedRuns: {
                ...snapshot.pointer.allocatedRuns,
                ...(sealSeq > 0 ? { [seal.runId]: sealSeq } : {}),
              },
            });
            return { action: "finalize_published", existingRunId: null, supersededByRunId: null };
          }
          // Do not publish an unverified partial run on startup; keep .promoting.json intact
          // (staging stays 409) until an authenticated retry validates the staged release.
          return { action: "leave_pending", existingRunId: null, supersededByRunId: null };
        }).catch(async (error) => {
          if (!(error instanceof HttpError)) throw error;
          await appendAudit({
            event: "promote_release",
            outcome: "denied",
            status: error.status,
            runId,
            version: seal.version,
            reason: error.reason,
          });
          return { action: "leave_pending" };
        });

        if (decision.action === "conflict") {
          await sealConflictingRun(seal, decision.existingRunId);
          await appendAudit({
            event: "promote_release",
            outcome: "denied",
            status: 409,
            runId: seal.runId,
            version: seal.version,
            reason: "version_already_published",
          });
        } else if (decision.action === "superseded") {
          await finalizePromotedRun(seal, {
            recoveredBeforeAck: true,
            pointerPublished: false,
            supersededByRunId: decision.supersededByRunId,
          });
        } else if (decision.action === "finalize_published") {
          await finalizePromotedRun(seal, {
            recoveredBeforeAck: true,
            pointerPublished: true,
          });
        }
      });
    }
  }

  async function appendAudit(entry) {
    const safeEntry = {
      timestamp: new Date().toISOString(),
      event: entry.event,
      outcome: entry.outcome,
      status: entry.status,
      ...(entry.deviceId ? { deviceId: entry.deviceId } : {}),
      ...(entry.runId ? { runId: entry.runId } : {}),
      ...(entry.version ? { version: entry.version } : {}),
      ...(entry.target ? { target: entry.target } : {}),
      ...(entry.fileName ? { fileName: entry.fileName } : {}),
      ...(entry.actor ? { actor: entry.actor } : {}),
      ...(entry.reason ? { reason: entry.reason } : {}),
    };
    await enqueueAuditWrite(async () => {
      await fsp.mkdir(config.dataDir, { recursive: true });
      await fsp.appendFile(auditFilePath, `${JSON.stringify(safeEntry)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
    });
  }

  async function readDevicesStore() {
    try {
      const raw = await fsp.readFile(devicesFilePath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.devices)) {
        return { schemaVersion: 1, devices: parsed.devices };
      }
    } catch (error) {
      if (error && error.code !== "ENOENT") {
        throw error;
      }
    }
    return { schemaVersion: 1, devices: [] };
  }

  async function writeDevicesStore(store) {
    await writeFileAtomically(devicesFilePath, `${JSON.stringify(store, null, 2)}\n`);
  }

  async function authenticateCi(req, requiredEnvironment, auditEvent) {
    const token = parseBearerToken(req);
    if (!token) {
      await appendAudit({
        event: auditEvent,
        outcome: "denied",
        status: 401,
        reason: "missing_auth",
      });
      throw new HttpError(401, "Missing bearer token.", "missing_auth");
    }
    if (config.ciAuthMode === "local_test_static") {
      if (config.ciTokenSha256s.some((digest) => matchTokenAgainstSha256(token, digest))) {
        return { authType: "local_test_static", actor: "static-ci-token" };
      }
      await appendAudit({
        event: auditEvent,
        outcome: "denied",
        status: 401,
        reason: "invalid_ci_token",
      });
      throw new HttpError(401, "Invalid CI bearer token.", "invalid_ci_token");
    }
    try {
      return await verifyOidcJwt(token, requiredEnvironment);
    } catch (error) {
      await appendAudit({
        event: auditEvent,
        outcome: "denied",
        status: error instanceof HttpError ? error.status : 401,
        reason: error instanceof HttpError ? error.reason : "oidc_failed",
      });
      throw error;
    }
  }

  async function authenticateDevice(req) {
    const token = parseBearerToken(req);
    if (!token) {
      throw new HttpError(401, "Missing device bearer token.", "missing_device_token");
    }
    const candidateHash = sha256Hex(token);
    const store = await readDevicesStore();
    let matched = null;
    for (const device of store.devices) {
      if (
        typeof device?.tokenSha256 === "string" &&
        timingSafeHexMatch(candidateHash, device.tokenSha256)
      ) {
        matched = device;
      }
    }
    if (!matched) {
      throw new HttpError(401, "Invalid device token.", "invalid_device_token");
    }
    if (matched.revokedAt) {
      throw new HttpError(403, "Device token has been revoked.", "device_revoked");
    }
    if (matched.expiresAt && Number.isFinite(Date.parse(matched.expiresAt))) {
      if (Date.now() > Date.parse(matched.expiresAt)) {
        throw new HttpError(403, "Device token has expired.", "device_expired");
      }
    }
    return matched;
  }

  async function enforceOidcRunId(auth, runId, auditEvent) {
    if (auth.authType !== "oidc") return;
    const claimRunId =
      auth.claims?.run_id !== undefined && auth.claims?.run_id !== null
        ? String(auth.claims.run_id).trim()
        : "";
    if (!claimRunId || claimRunId !== runId) {
      await appendAudit({
        event: auditEvent,
        outcome: "denied",
        status: 403,
        runId,
        actor: auth.actor,
        reason: "oidc_run_id_mismatch",
      });
      throw new HttpError(
        403,
        "OIDC run_id claim does not match target runId.",
        "oidc_run_id_mismatch",
      );
    }
  }

  async function recordOrVerifyStagingProvenance(auth, runId) {
    const provenancePath = resolveContainedPath(stagingRoot, runId, ".provenance.json");
    const expectedProvenance = extractCiProvenance(auth);

    const existing = await readJsonFileIfExists(provenancePath);
    if (existing !== null) {
      if (!recordMatchesCiProvenance(existing, runId, expectedProvenance)) {
        await appendAudit({
          event: "staging_upload",
          outcome: "denied",
          status: 409,
          runId,
          actor: auth.actor,
          reason: "staging_provenance_conflict",
        });
        throw new HttpError(
          409,
          "Conflicting CI provenance for existing staging runId.",
          "staging_provenance_conflict",
        );
      }
      return;
    }
    await writeFileAtomically(
      provenancePath,
      `${JSON.stringify(
        {
          runId,
          ...expectedProvenance,
        },
        null,
        2,
      )}\n`,
    );
  }

  async function rejectLockedStagingRun(auth, runId, target, fileName) {
    const inProgress = activePromotions.has(runId);
    const sealedState = inProgress
      ? { sealed: true, reason: "promotion_in_progress" }
      : await isRunSealedOrPromoted(runId);
    if (!sealedState.sealed) return;
    const reason = sealedState.reason;
    await appendAudit({
      event: "staging_upload",
      outcome: "denied",
      status: 409,
      runId,
      target,
      fileName,
      actor: auth.actor,
      reason,
    });
    throw new HttpError(
      409,
      reason === "promotion_in_progress"
        ? "Cannot modify staged files while promotion is in progress for this runId."
        : reason === "version_already_published"
          ? "Cannot modify staged files because this runId conflicted with an already published version."
          : "Cannot modify staged files after this runId has already been promoted.",
      reason,
    );
  }

  async function handleStagingUpload(req, res, runIdRaw, targetRaw, fileNameRaw) {
    const auth = await authenticateCi(req, config.buildEnvironment || undefined, "staging_upload");
    const runId = validateSafeSegment(runIdRaw, RUN_ID_PATTERN, "runId");
    await enforceOidcRunId(auth, runId, "staging_upload");
    const target = validateSafeSegment(targetRaw, /^[a-z0-9-]+$/, "target");
    if (!TARGET_MAP.has(target)) {
      throw new HttpError(400, `Unsupported target: ${target}.`, "unsupported_target");
    }
    const fileName = validateSafeSegment(fileNameRaw, FILE_NAME_PATTERN, "fileName");

    await rejectLockedStagingRun(auth, runId, target, fileName);

    const targetDir = resolveContainedPath(stagingRoot, runId, target);
    const destPath = resolveContainedPath(targetDir, fileName);

    const declaredLength = Number.parseInt(String(req.headers["content-length"] ?? ""), 10);
    if (Number.isFinite(declaredLength) && declaredLength > config.maxUploadBytes) {
      throw new HttpError(413, "Upload exceeds configured size limit.", "upload_too_large");
    }

    await fsp.mkdir(stagingIncomingRoot, { recursive: true });
    const tempPath = path.join(
      stagingIncomingRoot,
      `.${process.pid}.${crypto.randomBytes(12).toString("hex")}.tmp`,
    );
    let receivedBytes = 0;
    const limiter = new Transform({
      transform(chunk, _encoding, callback) {
        receivedBytes += chunk.length;
        if (receivedBytes > config.maxUploadBytes) {
          callback(new HttpError(413, "Upload exceeds configured size limit.", "upload_too_large"));
          return;
        }
        callback(null, chunk);
      },
    });

    let hookAborted = false;
    try {
      await pipeline(req, limiter, fs.createWriteStream(tempPath, { mode: 0o600 }));
      await withRunLock(runId, async () => {
        await rejectLockedStagingRun(auth, runId, target, fileName);
        await recordOrVerifyStagingProvenance(auth, runId);
        await fsp.mkdir(targetDir, { recursive: true });
        if (typeof hooks.onBeforeStagingRename === "function") {
          try {
            await hooks.onBeforeStagingRename({ runId, target, fileName, tempPath, destPath });
          } catch (hookError) {
            // Simulate abrupt process exit between temp upload write and rename.
            hookAborted = true;
            throw hookError;
          }
        }
        await fsp.rename(tempPath, destPath);
      });
    } catch (error) {
      if (!hookAborted) {
        await fsp.rm(tempPath, { force: true }).catch(() => {});
      }
      throw error;
    }

    await appendAudit({
      event: "staging_upload",
      outcome: "success",
      status: 201,
      runId,
      target,
      fileName,
      actor: auth.actor,
    });
    sendJson(res, 201, { ok: true, runId, target, fileName, size: receivedBytes });
  }

  async function handlePromote(req, res, runIdRaw) {
    const auth = await authenticateCi(
      req,
      config.publishEnvironment || undefined,
      "promote_release",
    );
    const runId = validateSafeSegment(runIdRaw, RUN_ID_PATTERN, "runId");
    await enforceOidcRunId(auth, runId, "promote_release");
    const body = await readJsonBody(req);

    const version = typeof body.version === "string" ? body.version.trim() : "";
    const sourceBranch = typeof body.sourceBranch === "string" ? body.sourceBranch.trim() : "";
    const sourceRevision =
      typeof body.sourceRevision === "string" ? body.sourceRevision.trim() : "";
    const releaseNotes =
      typeof body.releaseNotes === "string" && body.releaseNotes.trim().length > 0
        ? body.releaseNotes.trim()
        : undefined;
    let databaseMigration;
    if (body.databaseMigration !== undefined && body.databaseMigration !== null) {
      if (
        typeof body.databaseMigration !== "number" ||
        !Number.isInteger(body.databaseMigration) ||
        body.databaseMigration < 1
      ) {
        throw new HttpError(
          400,
          "databaseMigration must be a positive integer.",
          "invalid_database_migration",
        );
      }
      databaseMigration = body.databaseMigration;
    }

    if (!VERSION_PATTERN.test(version)) {
      throw new HttpError(400, "Invalid version.", "invalid_version");
    }
    if (!sourceBranch) {
      throw new HttpError(400, "sourceBranch is required.", "missing_source_branch");
    }
    if (!COMMIT_SHA_PATTERN.test(sourceRevision)) {
      throw new HttpError(
        400,
        "sourceRevision must be a valid 40-character lowercase hex commit SHA.",
        "invalid_source_revision",
      );
    }

    const incomingPromote = {
      runId,
      version,
      sourceBranch,
      sourceRevision,
      releaseNotes,
      databaseMigration,
    };

    const ciProvenance = extractCiProvenance(auth);

    const artifactCount = await withRunLock(runId, async () => {
      activePromotions.add(runId);
      try {
        const existingConflict = await readJsonFileIfExists(getConflictSealPath(runId));
        const pendingSeal =
          existingConflict === null
            ? await readJsonFileIfExists(getPromotingSealPath(runId))
            : null;
        const existingPromoted =
          existingConflict === null ? await readPromotedRecord(runId, pendingSeal) : null;
        const runStagingDir = resolveContainedPath(stagingRoot, runId);

        let stagingProvenance;
        // Enforce CI provenance (authMode plus OIDC repository/workflowSha/workflowRef) BEFORE any
        // conflict, recovery, confirmation, or normal promote branch so mismatched workflow
        // identities or auth modes can never publish a pointer or mutate recovery state.
        if (existingConflict !== null) {
          if (!recordMatchesCiProvenance(existingConflict, runId, ciProvenance)) {
            throw new HttpError(
              409,
              "Conflicted run provenance disagrees with promote identity.",
              "staging_provenance_mismatch",
            );
          }
          await appendAudit({
            event: "promote_release",
            outcome: "denied",
            status: 409,
            runId,
            version: existingConflict.version ?? version,
            actor: auth.actor,
            reason: "version_already_published",
          });
          throw new HttpError(
            409,
            `Version ${existingConflict.version ?? version} has already been published by another run.`,
            "version_already_published",
          );
        } else if (pendingSeal !== null) {
          if (!recordMatchesCiProvenance(pendingSeal, runId, ciProvenance)) {
            throw new HttpError(
              409,
              "Sealed CI provenance disagrees with promote workflow identity.",
              "staging_provenance_mismatch",
            );
          }
        } else if (existingPromoted !== null) {
          if (!recordMatchesCiProvenance(existingPromoted, runId, ciProvenance)) {
            throw new HttpError(
              409,
              "Promoted run CI provenance disagrees with promote workflow identity.",
              "staging_provenance_mismatch",
            );
          }
        } else {
          if (!(await pathExists(runStagingDir))) {
            throw new HttpError(404, "No staged files found for this runId.", "staging_not_found");
          }
          stagingProvenance = await readStagingProvenance(runId);
          if (!recordMatchesCiProvenance(stagingProvenance, runId, ciProvenance)) {
            throw new HttpError(
              409,
              "Staged CI provenance disagrees with promote workflow identity.",
              "staging_provenance_mismatch",
            );
          }
          // A crash between binding the provenance and sealing the run may leave it bound.
          if (
            (stagingProvenance.version !== undefined && stagingProvenance.version !== version) ||
            (stagingProvenance.sourceRevision !== undefined &&
              stagingProvenance.sourceRevision !== sourceRevision)
          ) {
            throw provenanceMismatch();
          }
        }

        if (pendingSeal !== null) {
          await verifySealProvenance(pendingSeal);
          const payloadMatches = promotePayloadMatchesSeal(pendingSeal, incomingPromote);
          const sealSeq = typeof pendingSeal.sealSeq === "number" ? pendingSeal.sealSeq : 0;
          const pointerCheck = await withPointerLock(async () => {
            const snapshot = await readAndReconcilePointerState();
            const versionConflict = await findPublishedVersionConflict(
              pendingSeal.version,
              runId,
              snapshot,
              pendingSeal,
            );
            if (versionConflict.conflict) {
              return {
                conflict: true,
                existingRunId: versionConflict.existingRunId,
                superseded: false,
                supersededByRunId: null,
                published: { manifestPublished: false, releasePublished: false },
              };
            }
            const published = await isSealAlreadyPublished(pendingSeal, snapshot.currentManifest);
            return {
              conflict: false,
              existingRunId: null,
              superseded: snapshot.pointer.activeSealSeq > sealSeq,
              supersededByRunId: snapshot.pointer.activeRunId,
              published,
            };
          });

          if (pointerCheck.conflict) {
            await sealConflictingRun(pendingSeal, pointerCheck.existingRunId);
            await appendAudit({
              event: "promote_release",
              outcome: "denied",
              status: 409,
              runId,
              version: pendingSeal.version,
              actor: auth.actor,
              reason: "version_already_published",
            });
            throw new HttpError(
              409,
              `Version ${pendingSeal.version} has already been published by another run.`,
              "version_already_published",
            );
          }

          if (pointerCheck.superseded && pointerCheck.published.releasePublished) {
            if (!payloadMatches) {
              await appendAudit({
                event: "promote_release",
                outcome: "denied",
                status: 409,
                runId,
                version,
                actor: auth.actor,
                reason: "run_already_promoted",
              });
              throw new HttpError(
                409,
                "This runId is already sealed for promotion with different metadata.",
                "run_already_promoted",
              );
            }
            if (typeof hooks.onBeforeFinalizePromotedSeal === "function") {
              await hooks.onBeforeFinalizePromotedSeal({
                runId,
                version: pendingSeal.version,
                recovery: true,
              });
            }
            await finalizePromotedRun(pendingSeal, {
              recoveredBeforeAck: false,
              pointerPublished: false,
              supersededByRunId: pointerCheck.supersededByRunId,
            });
            return pendingSeal.targetManifest.artifacts.length;
          }

          if (pointerCheck.published.manifestPublished || pointerCheck.published.releasePublished) {
            if (!pointerCheck.published.manifestPublished && !payloadMatches) {
              await appendAudit({
                event: "promote_release",
                outcome: "denied",
                status: 409,
                runId,
                version,
                actor: auth.actor,
                reason: "run_already_promoted",
              });
              throw new HttpError(
                409,
                "This runId is already sealed for promotion with different metadata.",
                "run_already_promoted",
              );
            }
            let publishResult;
            try {
              publishResult = await publishReleaseAndPointer(pendingSeal, { recovery: true });
            } catch (error) {
              if (error instanceof HttpError && error.reason === "version_already_published") {
                await sealConflictingRun(pendingSeal, error.details?.existingRunId ?? null);
                await appendAudit({
                  event: "promote_release",
                  outcome: "denied",
                  status: 409,
                  runId,
                  version: pendingSeal.version,
                  actor: auth.actor,
                  reason: "version_already_published",
                });
              }
              throw error;
            }
            if (typeof hooks.onBeforeFinalizePromotedSeal === "function") {
              await hooks.onBeforeFinalizePromotedSeal({
                runId,
                version: pendingSeal.version,
                recovery: true,
              });
            }
            await finalizePromotedRun(pendingSeal, {
              recoveredBeforeAck: false,
              pointerPublished: publishResult.pointerPublished,
              supersededByRunId: publishResult.supersededByRunId,
            });
            if (!payloadMatches) {
              await appendAudit({
                event: "promote_release",
                outcome: "denied",
                status: 409,
                runId,
                version,
                actor: auth.actor,
                reason: "run_already_promoted",
              });
              throw new HttpError(
                409,
                "This runId has already been promoted with different metadata.",
                "run_already_promoted",
              );
            }
            return pendingSeal.targetManifest.artifacts.length;
          }

          if (!payloadMatches) {
            await appendAudit({
              event: "promote_release",
              outcome: "denied",
              status: 409,
              runId,
              version,
              actor: auth.actor,
              reason: "promotion_conflict",
            });
            throw new HttpError(
              409,
              "This runId is already sealed for promotion with different metadata.",
              "promotion_conflict",
            );
          }
        }

        if (pendingSeal === null && existingPromoted !== null) {
          if (existingPromoted.recoveredBeforeAck === true) {
            const payloadMatches = promotePayloadMatchesSeal(existingPromoted, incomingPromote);
            if (payloadMatches) {
              await verifySealProvenance(existingPromoted);
              return await withPointerLock(async () => {
                const snapshot = await readAndReconcilePointerState();
                const confirmConflict = await findPublishedVersionConflict(
                  existingPromoted.version,
                  runId,
                  snapshot,
                  existingPromoted,
                );
                if (confirmConflict.conflict) {
                  await sealConflictingRun(existingPromoted, confirmConflict.existingRunId);
                  await appendAudit({
                    event: "promote_release",
                    outcome: "denied",
                    status: 409,
                    runId,
                    version: existingPromoted.version,
                    actor: auth.actor,
                    reason: "version_already_published",
                  });
                  throw new HttpError(
                    409,
                    `Version ${existingPromoted.version} has already been published by another run.`,
                    "version_already_published",
                  );
                }
                const meta = await readJsonFileIfExists(getReleaseMetaPath(version));
                verifyReleaseMeta(existingPromoted, meta);
                await verifyInstalledRelease(
                  meta,
                  version,
                  snapshot.currentManifest?.version === version
                    ? snapshot.currentManifest
                    : undefined,
                );
                const acknowledgedRecord = {
                  ...existingPromoted,
                  recoveredBeforeAck: false,
                };
                const serializedAck = `${JSON.stringify(acknowledgedRecord, null, 2)}\n`;
                await writeFileAtomically(getPromotedLedgerPath(runId), serializedAck);
                await writeFileAtomically(getPromotedSealPath(runId), serializedAck);
                return typeof existingPromoted.artifactCount === "number"
                  ? existingPromoted.artifactCount
                  : 0;
              });
            }
          }
          await appendAudit({
            event: "promote_release",
            outcome: "denied",
            status: 409,
            runId,
            version,
            actor: auth.actor,
            reason: "run_already_promoted",
          });
          throw new HttpError(409, "This runId has already been promoted.", "run_already_promoted");
        }

        let targetEntries;
        try {
          targetEntries = await fsp.readdir(runStagingDir, { withFileTypes: true });
        } catch (error) {
          if (error && error.code === "ENOENT") {
            throw new HttpError(404, "No staged files found for this runId.", "staging_not_found");
          }
          throw error;
        }

        // Phase 1: strictly validate every staged entry, target desktop-build-info.json, and primary
        // installer artifact before creating any release directory or copying any files.
        const targetDirs = [];
        for (const entry of targetEntries) {
          if (entry.isDirectory()) {
            targetDirs.push(entry.name);
            continue;
          }
          if (
            entry.isFile() &&
            (entry.name === ".provenance.json" ||
              (pendingSeal !== null && entry.name === ".promoting.json"))
          ) {
            continue;
          }
          throw new HttpError(
            409,
            `Unexpected non-directory entry in staged run directory: ${entry.name}.`,
            "unexpected_staging_entry",
          );
        }
        targetDirs.sort();
        if (targetDirs.length === 0) {
          throw new HttpError(400, "No staged targets found for this runId.", "staging_empty");
        }

        const seenKeys = new Set();
        let latestBuildTimestamp = null;
        let stagedDatabaseMigration;
        const validatedTargets = [];

        for (const target of targetDirs) {
          const targetSpec = TARGET_MAP.get(target);
          if (!targetSpec) {
            throw new HttpError(400, `Unsupported staged target: ${target}.`, "unsupported_target");
          }
          const sourceTargetDir = resolveContainedPath(runStagingDir, target);
          const rawTargetEntries = await fsp.readdir(sourceTargetDir, { withFileTypes: true });
          const files = [];
          for (const entry of rawTargetEntries) {
            if (!entry.isFile() || entry.name.startsWith(".")) {
              throw new HttpError(
                409,
                `Unexpected entry in staged target ${target}: ${entry.name}.`,
                "unexpected_target_entry",
              );
            }
            validateSafeSegment(entry.name, FILE_NAME_PATTERN, "fileName");
            files.push(entry.name);
          }
          files.sort();

          if (!files.includes("desktop-build-info.json")) {
            throw new HttpError(
              409,
              `Staged target ${target} is missing desktop-build-info.json metadata.`,
              "missing_build_info",
            );
          }

          const buildInfoFile = resolveContainedPath(sourceTargetDir, "desktop-build-info.json");
          let buildInfo;
          try {
            buildInfo = JSON.parse(await fsp.readFile(buildInfoFile, "utf8"));
          } catch {
            throw new HttpError(
              409,
              `Malformed staged desktop-build-info.json for target ${target}.`,
              "invalid_build_info",
            );
          }
          const buildInfoArtifactVersion =
            typeof buildInfo?.artifactVersion === "string" ? buildInfo.artifactVersion : undefined;
          const buildInfoVersionField =
            typeof buildInfo?.version === "string" ? buildInfo.version : undefined;
          const buildInfoVersion = buildInfoArtifactVersion ?? buildInfoVersionField ?? "";
          const buildInfoPlatform = normalizeBuildInfoPlatform(buildInfo?.platform);
          const buildInfoArch =
            typeof buildInfo?.arch === "string" ? buildInfo.arch.trim().toLowerCase() : "";
          if (
            !buildInfo ||
            typeof buildInfo !== "object" ||
            Array.isArray(buildInfo) ||
            (buildInfoArtifactVersion !== undefined &&
              buildInfoVersionField !== undefined &&
              buildInfoArtifactVersion !== buildInfoVersionField) ||
            buildInfoVersion !== version ||
            buildInfo.sourceBranch !== sourceBranch ||
            buildInfo.sourceRevision !== sourceRevision ||
            buildInfo.channel !== "internal" ||
            buildInfoPlatform !== targetSpec.platform ||
            buildInfoArch !== targetSpec.arch
          ) {
            throw new HttpError(
              409,
              `Staged desktop-build-info.json for target ${target} disagrees with promote payload or target.`,
              "build_info_mismatch",
            );
          }
          if (
            typeof buildInfo.databaseMigration !== "number" ||
            !Number.isInteger(buildInfo.databaseMigration) ||
            buildInfo.databaseMigration < 1
          ) {
            throw new HttpError(
              409,
              `Missing or invalid positive integer databaseMigration in staged desktop-build-info.json for target ${target}.`,
              "invalid_build_info_migration",
            );
          }
          if (
            stagedDatabaseMigration !== undefined &&
            stagedDatabaseMigration !== buildInfo.databaseMigration
          ) {
            throw new HttpError(
              409,
              "Staged desktop-build-info.json files disagree on databaseMigration.",
              "build_info_migration_mismatch",
            );
          }
          if (
            databaseMigration !== undefined &&
            buildInfo.databaseMigration !== databaseMigration
          ) {
            throw new HttpError(
              409,
              `Staged databaseMigration for target ${target} disagrees with promote payload.`,
              "build_info_migration_mismatch",
            );
          }
          stagedDatabaseMigration = buildInfo.databaseMigration;
          if (
            typeof buildInfo.buildTimestamp === "string" &&
            Number.isFinite(Date.parse(buildInfo.buildTimestamp)) &&
            (latestBuildTimestamp === null || buildInfo.buildTimestamp > latestBuildTimestamp)
          ) {
            latestBuildTimestamp = buildInfo.buildTimestamp;
          }

          const filesToCopy = [];
          let targetArtifactCount = 0;
          for (const fileName of files) {
            if (fileName === "desktop-build-info.json") {
              continue;
            }
            const sourceFile = resolveContainedPath(sourceTargetDir, fileName);
            const lowerName = fileName.toLowerCase();
            const matchedExtension = targetSpec.extensions.find((ext) => lowerName.endsWith(ext));
            if (matchedExtension) {
              const dedupeKey = `${targetSpec.platform}:${targetSpec.arch}:${matchedExtension}`;
              if (seenKeys.has(dedupeKey)) {
                throw new HttpError(
                  400,
                  `Duplicate updater artifact for ${targetSpec.platform}/${targetSpec.arch} (${matchedExtension}).`,
                  "duplicate_artifact",
                );
              }
              seenKeys.add(dedupeKey);
              const stat = await fsp.stat(sourceFile);
              if (stat.size <= 0) {
                throw new HttpError(400, `Artifact ${fileName} is empty.`, "empty_artifact");
              }
              targetArtifactCount += 1;
            }
            filesToCopy.push({
              fileName,
              sourceFile,
              isPrimaryArtifact: Boolean(matchedExtension),
            });
          }

          if (targetArtifactCount === 0) {
            throw new HttpError(
              409,
              `Staged target ${target} contains no recognized desktop updater artifact.`,
              "missing_target_artifact",
            );
          }

          validatedTargets.push({ target, targetSpec, filesToCopy });
        }

        if (stagedDatabaseMigration === undefined) {
          throw new HttpError(
            409,
            "Staged release is missing verified desktop-build-info.json databaseMigration metadata.",
            "missing_build_info",
          );
        }

        const presentTargets = new Set(
          validatedTargets.map(({ targetSpec }) => `${targetSpec.platform}/${targetSpec.arch}`),
        );
        const missingTargets = config.requiredTargets.filter(
          (requiredTarget) => !presentTargets.has(requiredTarget),
        );
        if (missingTargets.length > 0) {
          throw new HttpError(
            409,
            `Staged release is missing required target(s): ${missingTargets.join(", ")}.`,
            "missing_required_targets",
          );
        }

        const preSealVersionConflict = await withPointerLock(async () => {
          const snapshot = await readAndReconcilePointerState();
          return findPublishedVersionConflict(version, runId, snapshot, pendingSeal);
        });
        if (preSealVersionConflict.conflict) {
          await sealConflictingRun(
            pendingSeal ?? {
              ...incomingPromote,
              ...ciProvenance,
              databaseMigration: stagedDatabaseMigration,
              sealedAt: new Date().toISOString(),
            },
            preSealVersionConflict.existingRunId,
          );
          await appendAudit({
            event: "promote_release",
            outcome: "denied",
            status: 409,
            runId,
            version,
            actor: auth.actor,
            reason: "version_already_published",
          });
          throw new HttpError(
            409,
            `Version ${version} has already been published by another run.`,
            "version_already_published",
          );
        }

        // Phase 2: copy validated artifacts into a fresh staging folder and atomically publish.
        await fsp.mkdir(releasesRoot, { recursive: true });
        const releaseStagingDir = path.join(
          releasesRoot,
          `.${version}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
        );
        const releaseDestDir = resolveContainedPath(releasesRoot, version);

        const artifacts = [];
        const sidecars = [];
        let sealedPromotingRecord = pendingSeal;

        try {
          await fsp.mkdir(releaseStagingDir, { recursive: true });

          for (const { target, targetSpec, filesToCopy } of validatedTargets) {
            const destTargetDir = resolveContainedPath(releaseStagingDir, target);
            await fsp.mkdir(destTargetDir, { recursive: true });

            for (const { fileName, sourceFile, isPrimaryArtifact } of filesToCopy) {
              const destFile = resolveContainedPath(destTargetDir, fileName);
              await fsp.copyFile(sourceFile, destFile);
              const digests = await hashFileDigests(destFile);
              if (isPrimaryArtifact && digests.size <= 0) {
                throw new HttpError(400, `Artifact ${fileName} is empty.`, "empty_artifact");
              }
              (isPrimaryArtifact ? artifacts : sidecars).push({
                platform: targetSpec.platform,
                arch: targetSpec.arch,
                url: `${config.publicBaseUrl}/downloads/${encodeURIComponent(version)}/${encodeURIComponent(target)}/${encodeURIComponent(fileName)}`,
                sha256: digests.sha256,
                sha512: digests.sha512,
                size: digests.size,
              });
            }
          }

          if (artifacts.length === 0) {
            throw new HttpError(
              400,
              "Staged release contains no recognized desktop updater artifacts.",
              "no_updater_artifacts",
            );
          }

          const manifest = pendingSeal?.targetManifest ?? {
            channel: "internal",
            channelVisibility: "protected",
            version,
            sourceBranch,
            sourceRevision,
            buildTimestamp:
              latestBuildTimestamp ?? stagingProvenance.buildTimestamp ?? new Date().toISOString(),
            ...(releaseNotes !== undefined ? { releaseNotes } : {}),
            databaseMigration: stagedDatabaseMigration,
            artifacts,
            ...(sidecars.length ? { sidecars } : {}),
          };

          if (
            pendingSeal !== null &&
            !manifestsEqual(pendingSeal.targetManifest, {
              ...manifest,
              artifacts,
              sidecars: pendingSeal.formatVersion === 2 && sidecars.length ? sidecars : undefined,
            })
          ) {
            throw new HttpError(
              409,
              "Staged artifacts disagree with the sealed promotion manifest for this runId.",
              "promotion_conflict",
            );
          }

          const sealedAt = pendingSeal?.sealedAt ?? new Date().toISOString();
          const sealSeq =
            typeof pendingSeal?.sealSeq === "number"
              ? pendingSeal.sealSeq
              : await allocateSealSeq(runId);
          const manifestBinding = {
            formatVersion: 2,
            manifestSha256: sha256Hex(JSON.stringify(manifest)),
          };
          if (!pendingSeal && stagingProvenance.formatVersion !== undefined)
            verifyManifestBinding(stagingProvenance, manifestBinding);
          const promotingSeal = pendingSeal ?? {
            runId,
            sealSeq,
            version,
            sourceBranch,
            sourceRevision,
            ...(releaseNotes !== undefined ? { releaseNotes } : {}),
            databaseMigration: stagedDatabaseMigration,
            ...pickProvenanceFields(ciProvenance),
            ...manifestBinding,
            targetManifest: manifest,
            sealedAt,
          };

          // Embed runId/sealSeq metadata inside the release folder and durably seal staging/<runId>
          // BEFORE releases/<version> or current/internal.json becomes externally visible.
          await writeFileAtomically(
            resolveContainedPath(releaseStagingDir, ".release-meta.json"),
            `${JSON.stringify(
              {
                runId,
                sealSeq,
                version,
                sourceBranch,
                sourceRevision,
                databaseMigration: stagedDatabaseMigration,
                formatVersion: promotingSeal.formatVersion,
                targetManifest: promotingSeal.formatVersion === 2 ? manifest : undefined,
                manifestSha256: manifestBinding.manifestSha256,
                ...pickProvenanceFields(promotingSeal),
                sealedAt,
              },
              null,
              2,
            )}\n`,
          );
          if (pendingSeal === null) {
            await writeFileAtomically(
              resolveContainedPath(runStagingDir, ".provenance.json"),
              `${JSON.stringify({ ...stagingProvenance, version, sourceRevision, buildTimestamp: manifest.buildTimestamp, ...manifestBinding }, null, 2)}\n`,
            );
            await hooks.onAfterBindStagingProvenance?.({ runId, version });
            await writeFileAtomically(
              getPromotingSealPath(runId),
              `${JSON.stringify(promotingSeal, null, 2)}\n`,
            );
          }
          sealedPromotingRecord = promotingSeal;
          if (typeof hooks.onAfterWritePromotingSeal === "function") {
            await hooks.onAfterWritePromotingSeal({
              runId,
              version,
              sealSeq,
              recovery: pendingSeal !== null,
            });
          }

          const publishResult = await publishReleaseAndPointer(promotingSeal, {
            releaseStagingDir,
            releaseDestDir,
            recovery: pendingSeal !== null,
          });
          if (publishResult.superseded) {
            await fsp.rm(releaseStagingDir, { recursive: true, force: true }).catch(() => {});
          }
          if (typeof hooks.onBeforeFinalizePromotedSeal === "function") {
            await hooks.onBeforeFinalizePromotedSeal({
              runId,
              version,
              recovery: pendingSeal !== null,
            });
          }
          await finalizePromotedRun(promotingSeal, {
            recoveredBeforeAck: false,
            pointerPublished: publishResult.pointerPublished,
            supersededByRunId: publishResult.supersededByRunId,
          });
          return manifest.artifacts.length;
        } catch (error) {
          await fsp.rm(releaseStagingDir, { recursive: true, force: true }).catch(() => {});
          if (error instanceof HttpError && error.reason === "version_already_published") {
            if (sealedPromotingRecord !== null) {
              await sealConflictingRun(sealedPromotingRecord, error.details?.existingRunId ?? null);
            }
            await appendAudit({
              event: "promote_release",
              outcome: "denied",
              status: 409,
              runId,
              version,
              actor: auth.actor,
              reason: "version_already_published",
            });
          }
          throw error;
        }
      } catch (error) {
        if (
          error instanceof HttpError &&
          (error.reason.startsWith("staging_provenance_") ||
            error.reason === "missing_required_targets")
        ) {
          await appendAudit({
            event: "promote_release",
            outcome: "denied",
            status: error.status,
            runId,
            version,
            actor: auth.actor,
            reason: error.reason,
          });
        }
        throw error;
      } finally {
        activePromotions.delete(runId);
      }
    });

    await appendAudit({
      event: "promote_release",
      outcome: "success",
      status: 200,
      runId,
      version,
      actor: auth.actor,
    });
    sendJson(res, 200, {
      ok: true,
      version,
      artifactCount,
      manifestUrl: `${config.publicBaseUrl}/internal.json`,
    });
  }

  async function handleDeviceRegister(req, res) {
    const token = parseBearerToken(req);
    const enrollmentValid =
      token !== null &&
      config.enrollmentTokenSha256s.some((expectedSha256) =>
        matchTokenAgainstSha256(token, expectedSha256),
      );
    if (!enrollmentValid) {
      await appendAudit({
        event: "device_register",
        outcome: "denied",
        status: 401,
        reason: "invalid_enrollment_token",
      });
      throw new HttpError(401, "Invalid enrollment token.", "invalid_enrollment_token");
    }

    const body = await readJsonBody(req);
    const deviceId = typeof body.deviceId === "string" ? body.deviceId.trim() : "";
    const deviceName = typeof body.deviceName === "string" ? body.deviceName.trim() : "";
    const platform = typeof body.platform === "string" ? body.platform.trim() : "";
    const arch = typeof body.arch === "string" ? body.arch.trim() : "";
    const appVersion = typeof body.appVersion === "string" ? body.appVersion.trim() : "";

    if (!deviceId || deviceId.length > 128) {
      throw new HttpError(400, "deviceId is required.", "invalid_device_id");
    }
    if (!deviceName || deviceName.length > 256) {
      throw new HttpError(400, "deviceName is required.", "invalid_device_name");
    }
    if (!DEVICE_PLATFORMS.has(platform)) {
      throw new HttpError(400, "platform must be darwin, linux, or win32.", "invalid_platform");
    }
    if (!DEVICE_ARCHES.has(arch)) {
      throw new HttpError(400, "arch must be arm64 or x64.", "invalid_arch");
    }
    if (!appVersion || appVersion.length > 128) {
      throw new HttpError(400, "appVersion is required.", "invalid_app_version");
    }

    const deviceToken = crypto.randomBytes(32).toString("base64url");
    const tokenSha256 = sha256Hex(deviceToken);
    const registeredAt = new Date().toISOString();
    const expiresAt =
      config.deviceTtlDays > 0
        ? new Date(Date.now() + config.deviceTtlDays * 24 * 60 * 60 * 1000).toISOString()
        : null;

    await enqueueDeviceMutation(async () => {
      const store = await readDevicesStore();
      const filtered = store.devices.filter((entry) => entry?.deviceId !== deviceId);
      filtered.push({
        deviceId,
        deviceName,
        platform,
        arch,
        appVersion,
        tokenSha256,
        registeredAt,
        expiresAt,
        revokedAt: null,
      });
      await writeDevicesStore({ schemaVersion: 1, devices: filtered });
    });

    await appendAudit({
      event: "device_register",
      outcome: "success",
      status: 200,
      deviceId,
    });

    sendJson(res, 200, {
      deviceId,
      deviceToken,
      registeredAt,
      expiresAt,
      relayOrigin: publicOrigin,
    });
  }

  async function handleDeviceRevoke(req, res) {
    const token = parseBearerToken(req);
    if (!token) {
      throw new HttpError(401, "Missing bearer token.", "missing_auth");
    }
    const body = await readJsonBody(req);
    const requestedDeviceId = typeof body.deviceId === "string" ? body.deviceId.trim() : "";

    const isAdmin = Boolean(
      config.adminTokenSha256 && matchTokenAgainstSha256(token, config.adminTokenSha256),
    );
    let targetDeviceId = requestedDeviceId;

    if (isAdmin) {
      if (!targetDeviceId) {
        throw new HttpError(400, "deviceId is required for admin revocation.", "missing_device_id");
      }
    } else {
      const device = await authenticateDevice(req);
      if (targetDeviceId && targetDeviceId !== device.deviceId) {
        throw new HttpError(
          403,
          "A device token may only revoke its own device.",
          "device_mismatch",
        );
      }
      targetDeviceId = device.deviceId;
    }

    const revokedAt = new Date().toISOString();
    const found = await enqueueDeviceMutation(async () => {
      const store = await readDevicesStore();
      let matched = false;
      const nextDevices = store.devices.map((entry) => {
        if (entry?.deviceId === targetDeviceId) {
          matched = true;
          return { ...entry, revokedAt: entry.revokedAt ?? revokedAt };
        }
        return entry;
      });
      if (matched) {
        await writeDevicesStore({ schemaVersion: 1, devices: nextDevices });
      }
      return matched;
    });

    if (!found) {
      throw new HttpError(404, "Device not found.", "device_not_found");
    }

    await appendAudit({
      event: "device_revoke",
      outcome: "success",
      status: 200,
      deviceId: targetDeviceId,
      actor: isAdmin ? "admin" : targetDeviceId,
    });
    sendJson(res, 200, { revoked: true, deviceId: targetDeviceId });
  }

  async function handleGetManifest(req, res, isHead) {
    let device;
    try {
      device = await authenticateDevice(req);
    } catch (error) {
      await appendAudit({
        event: "manifest_read",
        outcome: "denied",
        status: error instanceof HttpError ? error.status : 401,
        reason: error instanceof HttpError ? error.reason : "auth_failed",
      });
      throw error;
    }

    let manifestBytes;
    try {
      manifestBytes = await fsp.readFile(currentManifestPath);
    } catch (error) {
      if (error && error.code === "ENOENT") {
        throw new HttpError(404, "No internal release published yet.", "manifest_not_found");
      }
      throw error;
    }

    await appendAudit({
      event: "manifest_read",
      outcome: "success",
      status: 200,
      deviceId: device.deviceId,
    });
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "content-length": manifestBytes.length,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    });
    if (isHead) {
      res.end();
    } else {
      res.end(manifestBytes);
    }
  }

  async function handleDownload(req, res, versionRaw, targetRaw, fileNameRaw, isHead) {
    let device;
    try {
      device = await authenticateDevice(req);
    } catch (error) {
      await appendAudit({
        event: "artifact_download",
        outcome: "denied",
        status: error instanceof HttpError ? error.status : 401,
        reason: error instanceof HttpError ? error.reason : "auth_failed",
      });
      throw error;
    }

    const version = validateSafeSegment(versionRaw, VERSION_PATTERN, "version");
    const target = validateSafeSegment(targetRaw, /^[a-z0-9-]+$/, "target");
    if (!TARGET_MAP.has(target)) {
      throw new HttpError(400, `Unsupported target: ${target}.`, "unsupported_target");
    }
    const fileName = validateSafeSegment(fileNameRaw, FILE_NAME_PATTERN, "fileName");

    const filePath = resolveContainedPath(releasesRoot, version, target, fileName);
    let stat;
    try {
      stat = await fsp.stat(filePath);
    } catch (error) {
      if (error && error.code === "ENOENT") {
        throw new HttpError(404, "Artifact not found.", "artifact_not_found");
      }
      throw error;
    }
    if (!stat.isFile()) {
      throw new HttpError(404, "Artifact not found.", "artifact_not_found");
    }

    const totalSize = stat.size;
    const baseHeaders = {
      "content-type": "application/octet-stream",
      "accept-ranges": "bytes",
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    };

    const range = parseByteRange(req.headers.range, totalSize);
    if (range?.unsatisfiable) {
      res.writeHead(416, {
        ...baseHeaders,
        "content-range": `bytes */${totalSize}`,
        "content-length": 0,
      });
      res.end();
      return;
    }

    const status = range ? 206 : 200;
    const start = range ? range.start : 0;
    const end = range ? range.end : Math.max(0, totalSize - 1);
    const contentLength = totalSize === 0 ? 0 : end - start + 1;

    await appendAudit({
      event: "artifact_download",
      outcome: "success",
      status,
      deviceId: device.deviceId,
      version,
      target,
      fileName,
    });

    res.writeHead(status, {
      ...baseHeaders,
      ...(range ? { "content-range": `bytes ${start}-${end}/${totalSize}` } : {}),
      "content-length": contentLength,
    });
    if (isHead || contentLength === 0) {
      res.end();
      return;
    }
    await pipeline(fs.createReadStream(filePath, { start, end }), res);
  }

  async function handleRequest(req, res) {
    const rawUrl = req.url ?? "/";
    const method = (req.method ?? "GET").toUpperCase();

    if (rawUrl.includes("?")) {
      throw new HttpError(400, "Query strings are not allowed.", "query_string_rejected");
    }

    let pathname;
    try {
      pathname = decodeURIComponent(rawUrl);
    } catch {
      throw new HttpError(400, "Malformed URL path.", "invalid_path");
    }

    if (method === "GET" && pathname === "/healthz") {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === "POST" && pathname === "/v1/devices/register") {
      await handleDeviceRegister(req, res);
      return;
    }

    if (method === "POST" && pathname === "/v1/devices/revoke") {
      await handleDeviceRevoke(req, res);
      return;
    }

    if ((method === "GET" || method === "HEAD") && pathname === "/internal.json") {
      await handleGetManifest(req, res, method === "HEAD");
      return;
    }

    const segments = rawUrl.split("/").filter((segment) => segment.length > 0);
    if (method === "PUT" && segments.length === 4 && segments[0] === "staging") {
      await handleStagingUpload(
        req,
        res,
        decodeURIComponent(segments[1]),
        decodeURIComponent(segments[2]),
        decodeURIComponent(segments[3]),
      );
      return;
    }

    if (method === "PUT" && segments.length === 2 && segments[0] === "promote") {
      await handlePromote(req, res, decodeURIComponent(segments[1]));
      return;
    }

    if (
      (method === "GET" || method === "HEAD") &&
      segments.length === 4 &&
      segments[0] === "downloads"
    ) {
      await handleDownload(
        req,
        res,
        decodeURIComponent(segments[1]),
        decodeURIComponent(segments[2]),
        decodeURIComponent(segments[3]),
        method === "HEAD",
      );
      return;
    }

    throw new HttpError(404, "Not found.", "not_found");
  }

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch(async (error) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: error.message, code: error.reason });
        return;
      }
      console.error("[internal-release-relay] Unhandled request error:", error);
      sendJson(res, 500, { error: "Internal server error." });
    });
  });

  return { server, config, reconcilePendingPromotionsOnStartup };
}

export async function startRelayServer(rawConfig, internalOptions = {}) {
  const { server, config, reconcilePendingPromotionsOnStartup } = createRelayServer(
    rawConfig,
    internalOptions,
  );
  await fsp.mkdir(config.dataDir, { recursive: true });
  await reconcilePendingPromotionsOnStartup();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : config.port;
  return {
    server,
    config,
    port,
    url: `http://${config.host}:${port}`,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

const isMainModule =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  const config = resolveRelayConfigFromEnv(process.env);
  startRelayServer(config)
    .then(({ url }) => {
      console.log(`[internal-release-relay] Listening on ${url} (public=${config.publicBaseUrl})`);
    })
    .catch((error) => {
      console.error("[internal-release-relay] Failed to start:", error);
      process.exitCode = 1;
    });
}
