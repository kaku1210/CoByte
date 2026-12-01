// @effect-diagnostics nodeBuiltinImport:off -- Reads shared zero-telemetry and seam-ledger JSON policies from disk.
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

export interface DeniedTelemetryPolicy {
  readonly schemaVersion: number;
  readonly deniedDomains: ReadonlyArray<string>;
  readonly deniedPackages: ReadonlyArray<string>;
  readonly deniedCredentialReads: ReadonlyArray<string>;
}

export interface UpstreamFileStat {
  readonly path: string;
  readonly status?: "added" | "modified" | "removed" | "renamed" | undefined;
  readonly additions?: number | undefined;
  readonly deletions?: number | undefined;
}

export interface UpstreamChangeInput {
  readonly prSha: string;
  readonly prNumber?: number | undefined;
  readonly title: string;
  readonly touchedFiles: ReadonlyArray<string>;
  readonly diffText: string;
  readonly author?: string | undefined;
  readonly body?: string | undefined;
  readonly labels?: ReadonlyArray<string> | undefined;
  readonly url?: string | undefined;
  readonly sourceKind?: "pr" | "commit" | undefined;
  readonly baseRef?: string | undefined;
  readonly mergedAt?: string | undefined;
  readonly committedAt?: string | undefined;
  readonly additions?: number | undefined;
  readonly deletions?: number | undefined;
  readonly changedFileStats?: ReadonlyArray<UpstreamFileStat> | undefined;
  /** False when GitHub omitted file patches, hit pagination limits, or truncated diff scanning. */
  readonly diffComplete?: boolean | undefined;
  readonly incompleteReasons?: ReadonlyArray<string> | undefined;
  /** Pre-scanned D-class violations captured from full file patches prior to report diff truncation. */
  readonly preScannedDClassViolations?: ReadonlyArray<ClassDViolation> | undefined;
}

export type ClassDViolationKind =
  | "domain"
  | "package"
  | "credential-read"
  | "marker"
  | "path"
  | "label";

export interface ClassDViolation {
  readonly kind: ClassDViolationKind;
  readonly hitKey: string;
  readonly match: string;
  readonly source: "egress-policy" | "zero-telemetry-gate" | "hosted-boundary";
  readonly detail: string;
}

export interface SeamLookupEntry {
  readonly id: string;
  readonly files: ReadonlyArray<string>;
  readonly review: "auto" | "manual";
  readonly mode?: "strict" | "diverged" | undefined;
  readonly driftThresholdPct?: number | undefined;
}

interface RawSeamLedgerEntry {
  readonly id: string;
  readonly file: string;
  readonly review: "auto" | "manual";
  readonly mode?: "strict" | "diverged" | undefined;
  readonly driftThresholdPct?: number | undefined;
}

interface RawSeamLedgerDocument {
  readonly schemaVersion: number;
  readonly version?: string | undefined;
  readonly seams: ReadonlyArray<RawSeamLedgerEntry>;
}

/** Baseline policy mirroring scripts/egress-denied-domains.json and EgressGuard defaults. */
export const DEFAULT_DENIED_TELEMETRY_POLICY: DeniedTelemetryPolicy = {
  schemaVersion: 1,
  deniedDomains: [
    "posthog.com",
    "us.i.posthog.com",
    "eu.i.posthog.com",
    "app.posthog.com",
    "sentry.io",
    "ingest.sentry.io",
    "ingest.t3.codes",
    "telemetry.t3.codes",
    "events.t3.codes",
    "api.segment.io",
    "api.mixpanel.com",
    "api.amplitude.com",
    "datadoghq.com",
  ],
  deniedPackages: [
    "posthog-js",
    "posthog-node",
    "@sentry/node",
    "@sentry/browser",
    "@sentry/electron",
    "@sentry/react",
    "@sentry/react-native",
  ],
  deniedCredentialReads: [".claude.json", ".codex/auth.json"],
};

const HOSTED_CLOUD_PATH_PATTERNS: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly reason: string;
}> = [
  {
    pattern: /^apps\/server\/src\/telemetry\//,
    reason: "Upstream telemetry pipeline path is prohibited in CoByte.",
  },
  {
    pattern: /^apps\/server\/src\/cloud\//,
    reason: "Upstream hosted commercial cloud path is outside CoByte local-first scope.",
  },
  {
    pattern: /^apps\/marketing\//,
    reason: "Pruned upstream marketing site is excluded from CoByte.",
  },
  {
    pattern: /^packages\/issue-tracker-linear\//,
    reason: "Pruned Linear issue-tracker workspace is excluded from CoByte core.",
  },
  {
    pattern:
      /^packages\/source-control-(?:azure-devops|bitbucket|forgejo|gitcafe|tanstack-source|cursor-origin)\//,
    reason: "Pruned retired source-control workspace is excluded from CoByte core.",
  },
];

const CLASS_D_DIFF_MARKERS: ReadonlyArray<{
  readonly regex: RegExp;
  readonly label: string;
}> = [
  { regex: /\bCLERK_PUBLISHABLE_KEY\b/, label: "CLERK_PUBLISHABLE_KEY" },
  { regex: /\bVITE_CLERK_/, label: "VITE_CLERK_" },
  {
    regex: /@clerk\/(?:clerk-js|electron|electron-passkeys|react|expo|backend)\b/,
    label: "@clerk/*",
  },
  { regex: /\b(?:ClerkProvider|clerkClient)\b/, label: "ClerkSDK" },
  { regex: /\bposthog\b/i, label: "posthog" },
  { regex: /\bsentry\b/i, label: "sentry" },
  { regex: /\bT3_TELEMETRY\b/i, label: "T3_TELEMETRY" },
  { regex: /@segment\/analytics|cdn\.segment\.com/i, label: "segment-analytics" },
  {
    regex: /\bmixpanel-browser\b|@amplitude\/analytics|@datadog\/browser-rum/i,
    label: "analytics-sdk",
  },
];

const DENIED_LABELS: ReadonlySet<string> = new Set([
  "telemetry",
  "analytics",
  "posthog",
  "sentry",
  "clerk",
  "marketing",
  "hosted-cloud",
]);

const CREDENTIAL_READ_CALL_RE = /(?:readFile|openSync|createReadStream|readFileString|join\()/;
const URL_EXTRACTION_RE = /https?:\/\/([A-Za-z0-9.-]+)(?::\d+)?/gi;

const SENSITIVE_CONFIG_KEY_RE =
  /(^|[_-])(token|api[_-]?key|aes[_-]?key|encrypt[_-]?key|password|passwd|secret|private[_-]?key|access[_-]?key|client[_-]?secret|app[_-]?secret|auth[_-]?header|bearer)($|[_-])/i;

const PLAINTEXT_SECRET_VALUE_PATTERNS: ReadonlyArray<RegExp> = [
  /^sk-[A-Za-z0-9_-]{12,}$/,
  /^gh[pousr]_[A-Za-z0-9_]{12,}$/,
  /^github_pat_[A-Za-z0-9_]{20,}$/,
  /^xox[baprs]-[A-Za-z0-9-]{10,}$/,
  /^AIza[0-9A-Za-z_-]{20,}$/,
  /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/,
];

const SAFE_SECRET_REF_VALUE_RE =
  /^(?:cobyte\.[a-z0-9_]+\.[A-Za-z0-9_-]{1,128}|secret-ref:[A-Za-z0-9._:-]+|\$secret:[A-Za-z0-9._:-]+|\[REDACTED\])$/;

function dedupeNormalizedStrings(
  items: ReadonlyArray<string>,
  lowercase = false,
): ReadonlyArray<string> {
  const seen = new Set<string>();
  const result: Array<string> = [];
  for (const raw of items) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = lowercase ? trimmed.toLowerCase() : trimmed;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(lowercase ? key : trimmed);
    }
  }
  return result;
}

function normalizeHost(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
}

/** Mirrors EgressGuard hostMatchesRule semantics for exact, subdomain, and wildcard rules. */
export function matchesHostPattern(hostRaw: string, patternRaw: string): boolean {
  const host = normalizeHost(hostRaw);
  const pattern = normalizeHost(patternRaw);
  if (!host || !pattern) return false;
  if (pattern === "*" || pattern === "**") return true;
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(1);
    return host.endsWith(suffix) && host.length > suffix.length;
  }
  return host === pattern || host.endsWith(`.${pattern}`);
}

export function loadDeniedTelemetryPolicy(policyPath: string): DeniedTelemetryPolicy {
  const parsed = JSON.parse(NodeFS.readFileSync(policyPath, "utf8")) as DeniedTelemetryPolicy;
  return mergeDeniedTelemetryPolicy(parsed);
}

/** Loads policyPath when present, otherwise falls back to the built-in EgressGuard baseline. */
export function loadDeniedTelemetryPolicyOrDefault(policyPath?: string): {
  readonly policy: DeniedTelemetryPolicy;
  readonly loadedFromDisk: boolean;
} {
  if (policyPath && NodeFS.existsSync(policyPath)) {
    return { policy: loadDeniedTelemetryPolicy(policyPath), loadedFromDisk: true };
  }
  return { policy: DEFAULT_DENIED_TELEMETRY_POLICY, loadedFromDisk: false };
}

/** Merges optional runtime EgressGuard deny rules without ever weakening the baseline policy. */
export function mergeDeniedTelemetryPolicy(
  base: Partial<DeniedTelemetryPolicy>,
  extra?: Partial<DeniedTelemetryPolicy>,
): DeniedTelemetryPolicy {
  return {
    schemaVersion: base.schemaVersion ?? DEFAULT_DENIED_TELEMETRY_POLICY.schemaVersion,
    deniedDomains: dedupeNormalizedStrings(
      [
        ...DEFAULT_DENIED_TELEMETRY_POLICY.deniedDomains,
        ...(base.deniedDomains ?? []),
        ...(extra?.deniedDomains ?? []),
      ],
      true,
    ),
    deniedPackages: dedupeNormalizedStrings([
      ...DEFAULT_DENIED_TELEMETRY_POLICY.deniedPackages,
      ...(base.deniedPackages ?? []),
      ...(extra?.deniedPackages ?? []),
    ]),
    deniedCredentialReads: dedupeNormalizedStrings([
      ...DEFAULT_DENIED_TELEMETRY_POLICY.deniedCredentialReads,
      ...(base.deniedCredentialReads ?? []),
      ...(extra?.deniedCredentialReads ?? []),
    ]),
  };
}

function extractUrlHosts(text: string): ReadonlyArray<string> {
  const hosts = new Set<string>();
  URL_EXTRACTION_RE.lastIndex = 0;
  let match = URL_EXTRACTION_RE.exec(text);
  while (match !== null) {
    const candidate = match[1];
    if (candidate) {
      hosts.add(normalizeHost(candidate));
    }
    match = URL_EXTRACTION_RE.exec(text);
  }
  return [...hosts];
}

function stripDiffPrefix(line: string): string {
  if (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ")) {
    return line.slice(1);
  }
  return line;
}

/**
 * Extracts active/added lines from unified diffs so telemetry-removal cleanups (deletion-only `-` lines)
 * are not misclassified as active telemetry additions. Raw non-unified fixtures are scanned intact.
 */
function extractActiveDiffLines(diffText: string): {
  readonly lines: ReadonlyArray<string>;
  readonly isDeletionOnlyDiff: boolean;
} {
  const rawLines = diffText.split(/\r?\n/);
  let hasAddedLine = false;
  let hasRemovedLine = false;
  let hasUnifiedMarkers = false;
  const addedLines: Array<string> = [];

  for (const line of rawLines) {
    if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@")) {
      hasUnifiedMarkers = true;
      continue;
    }
    if (line.startsWith("+")) {
      hasUnifiedMarkers = true;
      hasAddedLine = true;
      addedLines.push(line.slice(1));
      continue;
    }
    if (line.startsWith("-")) {
      hasUnifiedMarkers = true;
      hasRemovedLine = true;
      continue;
    }
    if (line.startsWith(" ")) {
      hasUnifiedMarkers = true;
    }
  }

  if (hasUnifiedMarkers) {
    return {
      lines: addedLines,
      isDeletionOnlyDiff: hasRemovedLine && !hasAddedLine,
    };
  }
  return {
    lines: rawLines,
    isDeletionOnlyDiff: false,
  };
}

/** Scans raw added/active code lines directly for D-class violations (used before truncating large patches). */
export function scanActiveCodeForClassDViolations(
  activeLines: ReadonlyArray<string>,
  policy: DeniedTelemetryPolicy,
): ReadonlyArray<ClassDViolation> {
  const effectivePolicy = mergeDeniedTelemetryPolicy(policy);
  const violations = new Map<string, ClassDViolation>();
  const addViolation = (violation: ClassDViolation): void => {
    if (!violations.has(violation.hitKey)) {
      violations.set(violation.hitKey, violation);
    }
  };

  const activeText = activeLines.join("\n");
  if (!activeText.trim()) {
    return [];
  }
  const lower = activeText.toLowerCase();
  const urlHosts = extractUrlHosts(activeText);

  for (const domain of effectivePolicy.deniedDomains) {
    const normalizedDomain = domain.toLowerCase();
    const matchedHost = urlHosts.find((host) => matchesHostPattern(host, normalizedDomain));
    if (matchedHost || lower.includes(normalizedDomain)) {
      addViolation({
        kind: "domain",
        hitKey: `denied-domain:${domain}`,
        match: matchedHost ?? domain,
        source: "egress-policy",
        detail: `Matched denied telemetry domain "${domain}"${matchedHost && matchedHost !== normalizedDomain ? ` via host "${matchedHost}"` : ""}.`,
      });
    }
  }

  for (const pkg of effectivePolicy.deniedPackages) {
    const lowerPkg = pkg.toLowerCase();
    const hasQuotedPackage =
      lower.includes(`"${lowerPkg}"`) ||
      lower.includes(`'${lowerPkg}'`) ||
      lower.includes(`"${lowerPkg}/`) ||
      lower.includes(`'${lowerPkg}/`);
    if (hasQuotedPackage || lower.includes(lowerPkg)) {
      addViolation({
        kind: "package",
        hitKey: `denied-package:${pkg}`,
        match: pkg,
        source: "zero-telemetry-gate",
        detail: `Matched prohibited telemetry package "${pkg}".`,
      });
    }
  }

  for (const cred of effectivePolicy.deniedCredentialReads) {
    const lowerCred = cred.toLowerCase();
    const hasActiveRead = activeLines.some((rawLine) => {
      const code = stripDiffPrefix(rawLine);
      return code.toLowerCase().includes(lowerCred) && CREDENTIAL_READ_CALL_RE.test(code);
    });
    if (hasActiveRead || lower.includes(lowerCred)) {
      addViolation({
        kind: "credential-read",
        hitKey: `denied-credential-read:${cred}`,
        match: cred,
        source: "zero-telemetry-gate",
        detail: hasActiveRead
          ? `Detected active external CLI credential read targeting "${cred}".`
          : `Detected reference to prohibited external CLI credential path "${cred}".`,
      });
    }
  }

  for (const marker of CLASS_D_DIFF_MARKERS) {
    if (marker.regex.test(activeText)) {
      addViolation({
        kind: "marker",
        hitKey: `denied-marker:${marker.regex.source}`,
        match: marker.label,
        source: "hosted-boundary",
        detail: `Matched prohibited telemetry or commercial cloud marker (${marker.label}).`,
      });
    }
  }

  return [...violations.values()];
}

/**
 * Evaluates Stage 1 zero-telemetry, EgressGuard denied domains, and credential-read redlines.
 * Active-code rules scan added/resulting lines (not deletion-only cleanups or prose-only mentions).
 */
export function detectClassDViolations(
  change: UpstreamChangeInput,
  policy: DeniedTelemetryPolicy,
): ReadonlyArray<ClassDViolation> {
  const effectivePolicy = mergeDeniedTelemetryPolicy(policy);
  const violations = new Map<string, ClassDViolation>();
  const addViolation = (violation: ClassDViolation): void => {
    if (!violations.has(violation.hitKey)) {
      violations.set(violation.hitKey, violation);
    }
  };

  for (const preScanned of change.preScannedDClassViolations ?? []) {
    addViolation(preScanned);
  }

  const { lines: activeDiffLines, isDeletionOnlyDiff } = extractActiveDiffLines(change.diffText);
  for (const hit of scanActiveCodeForClassDViolations(activeDiffLines, effectivePolicy)) {
    addViolation(hit);
  }

  // Only scan title/body as a fallback when no diff text was supplied at all (e.g. metadata-only input),
  // never overriding a deletion-only telemetry-removal PR.
  if (!change.diffText.trim() && !isDeletionOnlyDiff) {
    for (const hit of scanActiveCodeForClassDViolations(
      [change.title, change.body ?? ""],
      effectivePolicy,
    )) {
      addViolation(hit);
    }
  }

  for (const file of change.touchedFiles) {
    const norm = file.replace(/\\/g, "/");
    for (const rule of HOSTED_CLOUD_PATH_PATTERNS) {
      if (rule.pattern.test(norm)) {
        addViolation({
          kind: "path",
          hitKey: `denied-path:${norm}`,
          match: norm,
          source: "hosted-boundary",
          detail: rule.reason,
        });
      }
    }
  }

  for (const label of change.labels ?? []) {
    const normalizedLabel = label.trim().toLowerCase();
    if (DENIED_LABELS.has(normalizedLabel)) {
      addViolation({
        kind: "label",
        hitKey: `denied-label:${normalizedLabel}`,
        match: normalizedLabel,
        source: "hosted-boundary",
        detail: `Upstream PR carries prohibited category label "${normalizedLabel}".`,
      });
    }
  }

  return [...violations.values()];
}

/**
 * Stage 1 hard zero-telemetry & credential-harvesting gate.
 * Any hit against egress-denied-domains.json or hosted-telemetry patterns demotes to Class D.
 */
export function detectClassDHits(
  change: UpstreamChangeInput,
  policy: DeniedTelemetryPolicy,
): ReadonlyArray<string> {
  return detectClassDViolations(change, policy).map((violation) => violation.hitKey);
}

/** Expands a single brace-group path like `dir/{a.ts,b/c.ts}` into concrete repo-relative POSIX paths. */
export function expandSeamLedgerPaths(pattern: string): ReadonlyArray<string> {
  const normalized = pattern.replace(/\\/g, "/");
  const match = /^(.*)\{([^}]+)\}(.*)$/.exec(normalized);
  if (!match) return [normalized];
  const prefix = match[1] ?? "";
  const body = match[2] ?? "";
  const suffix = match[3] ?? "";
  return body
    .split(",")
    .map((part) => `${prefix}${part.trim()}${suffix}`)
    .filter((expanded) => expanded.length > 0);
}

/** Loads seam-ledger.json and expands brace patterns into concrete SeamLookupEntry records. */
export function loadSeamLookupEntries(seamLedgerPath: string): ReadonlyArray<SeamLookupEntry> {
  if (!NodeFS.existsSync(seamLedgerPath)) return [];
  const doc = JSON.parse(NodeFS.readFileSync(seamLedgerPath, "utf8")) as RawSeamLedgerDocument;
  return (doc.seams ?? []).map((entry) => ({
    id: entry.id,
    files: expandSeamLedgerPaths(entry.file),
    review: entry.review,
    mode: entry.mode,
    driftThresholdPct: entry.driftThresholdPct,
  }));
}

function isPrivateOrLoopbackHost(host: string): boolean {
  const normalized = normalizeHost(host);
  if (
    normalized === "localhost" ||
    normalized === "0.0.0.0" ||
    normalized === "::1" ||
    normalized === "::" ||
    normalized.endsWith(".localhost") ||
    normalized.endsWith(".local") ||
    normalized.endsWith(".internal")
  ) {
    return true;
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(normalized);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
  }
  if (normalized.includes(":")) {
    const lower = normalized.toLowerCase();
    if (
      lower.startsWith("fc") ||
      lower.startsWith("fd") ||
      lower.startsWith("fe8") ||
      lower.startsWith("fe9") ||
      lower.startsWith("fea") ||
      lower.startsWith("feb") ||
      lower.startsWith("::ffff:127.") ||
      lower.startsWith("::ffff:10.") ||
      lower.startsWith("::ffff:169.254.") ||
      lower.startsWith("::ffff:192.168.")
    ) {
      return true;
    }
  }
  return false;
}

/** Restricts runtime allowedHosts strictly to the intersection permitted by manifest networkHosts. */
export function intersectAllowedHosts(
  requestedHosts: ReadonlyArray<string>,
  manifestHosts: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const normalizedManifest = dedupeNormalizedStrings(manifestHosts, true);
  if (requestedHosts.length === 0) return normalizedManifest;
  const normalizedRequested = dedupeNormalizedStrings(requestedHosts, true);
  return normalizedRequested.filter(
    (requested) =>
      requested !== "*" &&
      requested !== "**" &&
      normalizedManifest.some((allowed) => matchesHostPattern(requested, allowed)),
  );
}

/** Checks that a target HTTP endpoint is HTTPS, has no userinfo or private host, and is on the manifest allowlist. */
export function validateRadarNetworkUrl(
  rawUrl: string,
  allowedHosts: ReadonlyArray<string>,
  policy: DeniedTelemetryPolicy = DEFAULT_DENIED_TELEMETRY_POLICY,
  options?: {
    readonly hasAuthToken?: boolean | undefined;
    readonly allowInsecureLoopbackHttp?: boolean | undefined;
  },
): { readonly ok: true; readonly host: string } | { readonly ok: false; readonly reason: string } {
  let parsed: NodeURL.URL;
  try {
    parsed = new NodeURL.URL(rawUrl);
  } catch {
    return { ok: false, reason: `Invalid URL "${rawUrl}".` };
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return { ok: false, reason: "URL userinfo credentials are forbidden for radar fetch." };
  }
  const host = normalizeHost(parsed.hostname);
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (parsed.protocol === "http:") {
    if (options?.hasAuthToken) {
      return { ok: false, reason: "Refusing to send authentication credentials over plain HTTP." };
    }
    if (!options?.allowInsecureLoopbackHttp || !isLoopback) {
      return {
        ok: false,
        reason: `HTTPS is required for radar fetch (received "${parsed.protocol}").`,
      };
    }
  } else if (parsed.protocol !== "https:") {
    return { ok: false, reason: `Unsupported protocol "${parsed.protocol}" for radar fetch.` };
  }
  if (isPrivateOrLoopbackHost(host) && !(options?.allowInsecureLoopbackHttp && isLoopback)) {
    return {
      ok: false,
      reason: `Host "${host}" targets a private, loopback, or link-local address.`,
    };
  }
  const effectivePolicy = mergeDeniedTelemetryPolicy(policy);
  for (const denied of effectivePolicy.deniedDomains) {
    if (matchesHostPattern(host, denied)) {
      return {
        ok: false,
        reason: `Host "${host}" is blocked by EgressGuard denied domain "${denied}".`,
      };
    }
  }
  if (!allowedHosts.some((rule) => matchesHostPattern(host, rule))) {
    return {
      ok: false,
      reason: `Host "${host}" is not in declared networkHosts (${allowedHosts.join(", ")}).`,
    };
  }
  return { ok: true, host };
}

function isSecretRefKey(key: string): boolean {
  const lower = key.toLowerCase();
  return lower.endsWith("secretref") || lower.endsWith("tokenref") || lower.endsWith("keyref");
}

function isSafeSecretReference(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length === 0 || SAFE_SECRET_REF_VALUE_RE.test(trimmed);
}

/** Rejects inline plaintext credentials or token-like values in radar configuration payloads. */
export function findPlaintextSecretViolationInRadarConfig(
  value: unknown,
  path = "config",
): string | undefined {
  if (typeof value === "string") {
    if (!isSafeSecretReference(value)) {
      const trimmed = value.trim();
      for (const pattern of PLAINTEXT_SECRET_VALUE_PATTERNS) {
        if (pattern.test(trimmed)) {
          return `Plaintext secret-like value is forbidden at "${path}". Supply a secretRef or transient env resolver instead.`;
        }
      }
    }
    return undefined;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findPlaintextSecretViolationInRadarConfig(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return undefined;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const childPath = `${path}.${key}`;
      if (isSecretRefKey(key)) {
        if (typeof entry !== "string" || !isSafeSecretReference(entry)) {
          return `Secret reference field "${childPath}" must be a valid secretRef (never a plaintext secret).`;
        }
        continue;
      }
      const splitKey = key.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
      if (SENSITIVE_CONFIG_KEY_RE.test(splitKey)) {
        if (typeof entry === "string" && !isSafeSecretReference(entry)) {
          return `Plaintext credential field "${childPath}" is forbidden in radar config. Use githubTokenSecretRef instead.`;
        }
        if (entry !== undefined && entry !== null && typeof entry !== "string") {
          return `Sensitive credential field "${childPath}" cannot store inline values in radar config.`;
        }
      }
      const nested = findPlaintextSecretViolationInRadarConfig(entry, childPath);
      if (nested) return nested;
    }
  }
  return undefined;
}
