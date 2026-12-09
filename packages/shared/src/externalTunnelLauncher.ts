// Pure Node-stdlib launcher state, locking, identity verification, and legacy migration helpers.
// Zero Effect dependencies so apps/server and plugins/plugin-legacy-importer can share this module.
// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  encodePosixSingleQuotedLiteral,
  encodePowerShellSingleQuotedLiteral,
  generatePosixLauncherScript,
  generateWindowsLauncherScript,
  type ExternalTunnelLauncherMode,
  type ExternalTunnelLauncherScriptOptions,
} from "./externalTunnelLauncherScripts.ts";

export {
  encodePosixSingleQuotedLiteral,
  encodePowerShellSingleQuotedLiteral,
  generatePosixLauncherScript,
  generateWindowsLauncherScript,
  type ExternalTunnelLauncherMode,
  type ExternalTunnelLauncherScriptOptions,
};

function currentPlatform(): NodeJS.Platform {
  // oxlint-disable-next-line cobyte/no-global-process-runtime -- Pure zero-Effect Node-stdlib module shared with standalone plugins.
  return NodeOS.platform();
}

export const TUNNEL_CONTROL_LOCK_FILENAME = ".control.lock";
export const TUNNEL_SUPERVISOR_STATE_FILENAME = ".supervisor.json";
export const TUNNEL_LEGACY_SUPERVISOR_STATE_FILENAME = ".supervisor-state.json";
export const TUNNEL_SUPERVISOR_INITIALIZED_FILENAME = ".supervisor.initialized";
export const TUNNEL_RUNTIME_CHILDREN_FILENAME = ".runtime-children.json";
export const TUNNEL_ALIVE_LOCK_FILENAME = ".supervisor.alive.lock";
export const TUNNEL_META_FILENAME = "tunnel-meta.json";

export const TUNNEL_BACKOFF_SCHEDULE_MS = [
  5_000, 15_000, 30_000, 60_000, 180_000, 300_000,
] as const;

// libuv UV_FS_O_EXLOCK on Windows sets dwShareMode = 0 (FileShare.None) on a non-inheritable handle.
const UV_FS_O_EXLOCK = 0x10000000;

export interface TunnelSupervisorState {
  readonly paused: boolean;
  readonly consecutiveFailures: number;
  readonly nextRetryAtMs: number;
  readonly configFingerprint: string;
  readonly consecutiveAuthFailures: number;
  readonly circuitOpenReason: string | null;
  readonly stopRequestedInstance?: string | null;
}

export const DEFAULT_TUNNEL_SUPERVISOR_STATE: TunnelSupervisorState = {
  paused: false,
  consecutiveFailures: 0,
  nextRetryAtMs: 0,
  configFingerprint: "",
  consecutiveAuthFailures: 0,
  circuitOpenReason: null,
  stopRequestedInstance: null,
};

export interface SupervisorStateReadResult {
  readonly state: TunnelSupervisorState;
  readonly stateCorrupted: boolean;
  readonly initialized: boolean;
  readonly errorMessage: string | null;
  readonly fromLegacyStateFile?: boolean;
}

export interface AtomicWriteOptions {
  readonly createDirIfMissing?: boolean;
  readonly expectedDirStat?: { readonly dev: number; readonly ino: number } | null;
}

export type TunnelChildRole = "hysteria" | "forwarder" | "frpc" | "ssh";

export interface TunnelRuntimeChildRecord {
  readonly role: TunnelChildRole;
  readonly pid: number;
  readonly creationFileTime: string;
  readonly imagePath: string;
}

export interface TunnelRuntimeChildrenRecord {
  readonly supervisorPid: number | null;
  readonly supervisorCreationFileTime: string | null;
  readonly supervisorImagePath?: string | null;
  readonly children: ReadonlyArray<TunnelRuntimeChildRecord>;
}

export const EMPTY_RUNTIME_CHILDREN_RECORD: TunnelRuntimeChildrenRecord = {
  supervisorPid: null,
  supervisorCreationFileTime: null,
  supervisorImagePath: null,
  children: [],
};

export interface RuntimeChildrenReadResult {
  readonly record: TunnelRuntimeChildrenRecord;
  readonly exists: boolean;
  readonly corrupted: boolean;
  readonly parseableEntries: ReadonlyArray<TunnelRuntimeChildRecord>;
}

export interface TunnelControlLockHandle {
  readonly lockPath: string;
  readonly release: () => Promise<void>;
}

export interface LegacyTunnelLauncherDefaults {
  readonly mode: ExternalTunnelLauncherMode;
  readonly remotePort: number;
  readonly localPort: number;
  readonly sshTarget: string;
}

export interface VerifiedProcessTarget {
  readonly role?: string;
  readonly pid: number;
  readonly creationFileTime: string;
  readonly imagePath?: string | null;
}

export type ProcessIdentityState = "alive_match" | "exited_or_reused" | "unknown";

export interface ProcessIdentityInfo {
  readonly pid: number;
  readonly creationFileTime: string;
  readonly imagePath: string;
}

export type VerifiedTerminationStatus =
  | "exited"
  | "terminated"
  | "timeout"
  | "reused"
  | "access_denied"
  | "unverified_alive";

export interface VerifiedTerminationOutcome {
  readonly pid: number;
  readonly creationFileTime: string;
  readonly imagePath?: string | null;
  readonly status: VerifiedTerminationStatus;
}

export type PosixBoundProcessTerminator = (
  target: VerifiedProcessTarget,
  waitMs: number,
) => Promise<VerifiedTerminationStatus>;

export type PosixFlockProvider = "python3" | "perl" | "flock";

const inProcessLockQueues = new Map<string, Promise<void>>();

export function normalizeProcessImagePath(
  filePath: string,
  platform: NodeJS.Platform = currentPlatform(),
): string {
  const trimmed = filePath.trim();
  if (!trimmed) return "";
  if (platform === "win32") {
    const stripped = trimmed.startsWith("\\\\?\\") ? trimmed.slice(4) : trimmed;
    const normalized = NodePath.win32.normalize(stripped);
    return normalized.replace(/[\\/]+$/, "").toLowerCase();
  }
  const cleaned = trimmed.endsWith(" (deleted)") ? trimmed.slice(0, -" (deleted)".length) : trimmed;
  const normalized = NodePath.posix.normalize(cleaned);
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
}

export function normalizeTunnelPath(
  filePath: string,
  platform: NodeJS.Platform = currentPlatform(),
): string {
  const trimmed = filePath.trim();
  if (!trimmed) return "";
  if (platform === "win32") {
    const stripped = trimmed.startsWith("\\\\?\\") ? trimmed.slice(4) : trimmed;
    const resolved = NodePath.resolve(stripped);
    return resolved.replace(/[\\/]+$/, "").toLowerCase();
  }
  const resolved = NodePath.posix.resolve(trimmed);
  return resolved.length > 1 ? resolved.replace(/\/+$/, "") : resolved;
}

/** Computes the 16-hex-char directory hash matching PowerShell Get-DirHash. */
export function computeTunnelDirHash(rootDir: string): string {
  const norm = normalizeTunnelPath(rootDir);
  return NodeCrypto.createHash("sha256").update(norm, "utf8").digest("hex").slice(0, 16);
}

export function windowsSupervisorMutexName(rootDir: string): string {
  return `Local\\CoByteExternalTunnelSupervisor_${computeTunnelDirHash(rootDir)}`;
}

/** Lossless 64-bit FILETIME comparison using canonical decimal strings / BigInt (never JS number). */
export function compareCreationFileTime(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ta = a.trim();
  const tb = b.trim();
  if (!ta || !tb) return false;
  if (/^\d+$/.test(ta) && /^\d+$/.test(tb)) {
    return BigInt(ta) === BigInt(tb);
  }
  return ta === tb;
}

export function computeBackoffDelayMs(consecutiveFailures: number): number {
  const index = Math.max(
    0,
    Math.min(Math.floor(consecutiveFailures) - 1, TUNNEL_BACKOFF_SCHEDULE_MS.length - 1),
  );
  return TUNNEL_BACKOFF_SCHEDULE_MS[index] ?? TUNNEL_BACKOFF_SCHEDULE_MS[0];
}

export function isEnvironmentHealthUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const normPath = parsed.pathname.replace(/\/+$/, "");
    return /\/\.well-known\/(?:cobyte|t3)\/environment$/i.test(normPath);
  } catch {
    const withoutQuery = trimmed.split(/[?#]/, 1)[0] ?? "";
    const normPath = withoutQuery.replace(/\/+$/, "");
    return /\/\.well-known\/(?:cobyte|t3)\/environment$/i.test(normPath);
  }
}

export function isLegacyT3EnvironmentHealthUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const normPath = parsed.pathname.replace(/\/+$/, "");
    return /\/\.well-known\/t3\/environment$/i.test(normPath);
  } catch {
    const withoutQuery = trimmed.split(/[?#]/, 1)[0] ?? "";
    const normPath = withoutQuery.replace(/\/+$/, "");
    return /\/\.well-known\/t3\/environment$/i.test(normPath);
  }
}

/** Rewrites trailing `/.well-known/t3/environment` to `/.well-known/cobyte/environment`, preserving query params. */
export function upgradeLegacyTunnelHealthUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    const normPath = parsed.pathname.replace(/\/+$/, "");
    if (/\/\.well-known\/t3\/environment$/i.test(normPath)) {
      parsed.pathname = normPath.replace(
        /\/\.well-known\/t3\/environment$/i,
        "/.well-known/cobyte/environment",
      );
      return parsed.toString();
    }
    return trimmed;
  } catch {
    return trimmed.replace(
      /\/\.well-known\/t3\/environment\/?(?=[?#]|$)/i,
      "/.well-known/cobyte/environment",
    );
  }
}

/** Rewrites trailing `/.well-known/cobyte/environment` back to `/.well-known/t3/environment` for 404-only legacy fallback, preserving query params. */
export function downgradeCobyteToLegacyT3HealthUrl(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const normPath = parsed.pathname.replace(/\/+$/, "");
    if (/\/\.well-known\/cobyte\/environment$/i.test(normPath)) {
      parsed.pathname = normPath.replace(
        /\/\.well-known\/cobyte\/environment$/i,
        "/.well-known/t3/environment",
      );
      return parsed.toString();
    }
    return null;
  } catch {
    const withoutQuery = trimmed.split(/[?#]/, 1)[0] ?? "";
    const normPath = withoutQuery.replace(/\/+$/, "");
    if (!/\/\.well-known\/cobyte\/environment$/i.test(normPath)) return null;
    return trimmed.replace(
      /\/\.well-known\/cobyte\/environment\/?(?=[?#]|$)/i,
      "/.well-known/t3/environment",
    );
  }
}

/** Exact MIME essence check: rejects `text/plain; x=application/json`, HTML, etc. */
export function isJsonMediaType(contentType: string | null | undefined): boolean {
  if (typeof contentType !== "string") return false;
  const essence = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  return essence === "application/json";
}

export interface EnvironmentHealthPayloadValidationOptions {
  readonly expectedEnvironmentId?: string | null | undefined;
  readonly isLegacyEndpoint?: boolean | undefined;
}

export type EnvironmentHealthPayloadValidationResult =
  | { readonly ok: true; readonly environmentId: string }
  | {
      readonly ok: false;
      readonly code: "invalid_payload" | "environment_mismatch";
      readonly reason: string;
    };

/**
 * Validates environment health JSON: requires non-empty `environmentId` (never `ok:true` alone),
 * descriptor fields (`serverVersion`, `platform.os`, `platform.arch`) on primary, and exact
 * `expectedEnvironmentId` match when supplied.
 */
export function validateEnvironmentHealthPayload(
  parsed: unknown,
  options?: EnvironmentHealthPayloadValidationOptions,
): EnvironmentHealthPayloadValidationResult {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      code: "invalid_payload",
      reason: "Environment health payload must be a plain JSON object",
    };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.ok === false) {
    return {
      ok: false,
      code: "invalid_payload",
      reason: "Environment health payload reported ok=false",
    };
  }
  const rawEnvId = typeof obj.environmentId === "string" ? obj.environmentId.trim() : "";
  if (rawEnvId.length === 0) {
    return {
      ok: false,
      code: "invalid_payload",
      reason: "Environment health JSON missing non-empty string environmentId",
    };
  }
  if (!options?.isLegacyEndpoint) {
    const serverVersion = typeof obj.serverVersion === "string" ? obj.serverVersion.trim() : "";
    const platform = obj.platform;
    const platformObj =
      typeof platform === "object" && platform !== null && !Array.isArray(platform)
        ? (platform as Record<string, unknown>)
        : null;
    const platformOs = typeof platformObj?.os === "string" ? platformObj.os.trim() : "";
    const platformArch = typeof platformObj?.arch === "string" ? platformObj.arch.trim() : "";
    if (!serverVersion || !platformOs || !platformArch) {
      return {
        ok: false,
        code: "invalid_payload",
        reason:
          "Environment health JSON missing ExecutionEnvironmentDescriptor fields (serverVersion, platform.os, platform.arch)",
      };
    }
  }
  const expectedEnvId =
    typeof options?.expectedEnvironmentId === "string" ? options.expectedEnvironmentId.trim() : "";
  if (expectedEnvId.length > 0 && rawEnvId !== expectedEnvId) {
    return {
      ok: false,
      code: "environment_mismatch",
      reason: `environment_mismatch: expected ${expectedEnvId}, got ${rawEnvId}`,
    };
  }
  return { ok: true, environmentId: rawEnvId };
}

/** Convenience boolean wrapper around strict `validateEnvironmentHealthPayload`. */
export function isValidEnvironmentHealthPayload(
  parsed: unknown,
  options?: EnvironmentHealthPayloadValidationOptions,
): boolean {
  return validateEnvironmentHealthPayload(parsed, options).ok;
}

function decodePowerShellSingleQuotedLiteral(rawInner: string): string {
  return rawInner.replace(/''/g, "'");
}

function decodePosixSingleQuotedLiteral(rawInner: string): string {
  return rawInner.replace(/'\\''/g, "'");
}

/** Extracts mode, remotePort, localPort, and sshTarget defaults from legacy/current launcher scripts. */
export function parseLegacyTunnelLauncherDefaults(
  scriptText: string,
): LegacyTunnelLauncherDefaults {
  let mode: ExternalTunnelLauncherMode = "auto";
  const psMode = scriptText.match(/\$(?:Default)?Mode\s*=\s*["'](auto|frp|ssh)["']/i);
  const shMode = scriptText.match(
    /(?:DEFAULT_)?MODE=(?:'(auto|frp|ssh)'|"(?:\$\{1:-)?(auto|frp|ssh)\}?")/i,
  );
  const rawMode = (psMode?.[1] ?? shMode?.[1] ?? shMode?.[2] ?? "auto").toLowerCase();
  if (rawMode === "auto" || rawMode === "frp" || rawMode === "ssh") {
    mode = rawMode;
  }

  const psRemote = scriptText.match(/\$(?:Default)?RemotePort\s*=\s*(\d+)/);
  const shRemote = scriptText.match(/(?:DEFAULT_)?REMOTE_PORT=(?:'(\d+)'|"(?:\$\{[^}]+:-)?(\d+)")/);
  const parsedRemote = Number.parseInt(
    psRemote?.[1] ?? shRemote?.[1] ?? shRemote?.[2] ?? "3773",
    10,
  );
  const remotePort =
    Number.isInteger(parsedRemote) && parsedRemote >= 1 && parsedRemote <= 65535
      ? parsedRemote
      : 3773;

  const psLocal = scriptText.match(/\$(?:Default)?LocalPort\s*=\s*(\d+)/);
  const shLocal = scriptText.match(/(?:DEFAULT_)?LOCAL_PORT=(?:'(\d+)'|"(?:\$\{[^}]+:-)?(\d+)")/);
  const parsedLocal = Number.parseInt(psLocal?.[1] ?? shLocal?.[1] ?? shLocal?.[2] ?? "3773", 10);
  const localPort =
    Number.isInteger(parsedLocal) && parsedLocal >= 1 && parsedLocal <= 65535 ? parsedLocal : 3773;

  const psSshSingle = scriptText.match(/\$(?:Default)?SshTarget\s*=\s*'((?:''|[^'])*)'/);
  const psSshDouble = scriptText.match(/\$(?:Default)?SshTarget\s*=\s*"([^"]*)"/);
  const shSshSingle = scriptText.match(/(?:DEFAULT_)?SSH_TARGET='((?:'\\''|[^'])*)'/);
  const shSshDouble = scriptText.match(/(?:DEFAULT_)?SSH_TARGET="([^"]*)"/);
  const rawSsh =
    psSshSingle?.[1] !== undefined
      ? decodePowerShellSingleQuotedLiteral(psSshSingle[1])
      : psSshDouble?.[1] !== undefined
        ? psSshDouble[1]
        : shSshSingle?.[1] !== undefined
          ? decodePosixSingleQuotedLiteral(shSshSingle[1])
          : (shSshDouble?.[1] ?? "my-vps");
  const sshTarget = rawSsh.trim() || "my-vps";

  return { mode, remotePort, localPort, sshTarget };
}

function tokenizeRawArgs(rawArgs: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let escaping = false;
  for (let i = 0; i < rawArgs.length; i += 1) {
    const ch = rawArgs[i]!;
    if (escaping) {
      cur += ch;
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote === '"') {
      escaping = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (quote !== null) {
    throw new Error("Unterminated quote in launcher CLI arguments.");
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

export interface ParsedLauncherCliArgs {
  readonly mode?: ExternalTunnelLauncherMode;
  readonly remotePort?: number;
  readonly localPort?: number;
  readonly sshTarget?: string;
  readonly force?: boolean;
}

function parseStrictCliPort(raw: string, label: string): number {
  if (!/^[0-9]+$/.test(raw)) {
    throw new Error(`Invalid ${label}: ${raw} (expected integer 1..65535).`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid ${label}: ${raw} (expected integer 1..65535).`);
  }
  return parsed;
}

function parseStrictCliMode(raw: string): ExternalTunnelLauncherMode {
  if (raw === "auto" || raw === "frp" || raw === "ssh") {
    return raw;
  }
  throw new Error(`Invalid mode: ${raw} (expected case-sensitive "auto", "frp", or "ssh").`);
}

export function validateTunnelSshTarget(raw: string): string {
  if (/[\0\r\n]/.test(raw)) {
    throw new Error("Invalid sshTarget: NUL, CR, and LF control characters are forbidden.");
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error("Invalid sshTarget: value cannot be empty.");
  }
  if (trimmed.startsWith("-")) {
    throw new Error("Invalid sshTarget: leading '-' option prefix is forbidden.");
  }
  if (/\s/.test(trimmed)) {
    throw new Error("Invalid sshTarget: whitespace characters are forbidden.");
  }
  return trimmed;
}

function parseStrictCliSshTarget(raw: string): string {
  return validateTunnelSshTarget(raw);
}

/**
 * Strictly parses launcher CLI tokens with exact parity across Node, Windows PS1 (C#), and POSIX SH.
 * Rejects invalid modes/ports/sshTarget, unknown flags, missing flag values, and excess positionals.
 */
export function parseLauncherCliTokens(tokens: ReadonlyArray<string>): ParsedLauncherCliArgs {
  let mode: ExternalTunnelLauncherMode | undefined;
  let remotePort: number | undefined;
  let localPort: number | undefined;
  let sshTarget: string | undefined;
  let force: boolean | undefined;
  let positionalIdx = 0;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.startsWith("-")) {
      const eqIdx = tok.indexOf("=");
      const flagPart = eqIdx > 0 ? tok.slice(0, eqIdx) : tok;
      const hasInline = eqIdx > 0;
      const inlineValue = hasInline ? tok.slice(eqIdx + 1) : undefined;
      const lower = flagPart.toLowerCase();

      if (lower === "-force" || lower === "--force") {
        if (hasInline) {
          if (inlineValue === "true") force = true;
          else if (inlineValue === "false") force = false;
          else throw new Error(`Invalid value for ${flagPart}: ${inlineValue}`);
        } else {
          force = true;
        }
        continue;
      }

      const readValue = (): string => {
        if (hasInline) return inlineValue!;
        if (i + 1 >= tokens.length) {
          throw new Error(`Missing value for ${flagPart}.`);
        }
        i += 1;
        return tokens[i]!;
      };

      if (lower === "-mode" || lower === "--mode") {
        mode = parseStrictCliMode(readValue());
        continue;
      }
      if (lower === "-remoteport" || lower === "--remote-port") {
        remotePort = parseStrictCliPort(readValue(), "remotePort");
        continue;
      }
      if (lower === "-localport" || lower === "--local-port") {
        localPort = parseStrictCliPort(readValue(), "localPort");
        continue;
      }
      if (lower === "-sshtarget" || lower === "--ssh-target") {
        sshTarget = parseStrictCliSshTarget(readValue());
        continue;
      }
      throw new Error(`Unknown launcher CLI flag: ${tok}`);
    }

    if (positionalIdx === 0) {
      mode = parseStrictCliMode(tok);
    } else if (positionalIdx === 1) {
      remotePort = parseStrictCliPort(tok, "remotePort");
    } else if (positionalIdx === 2) {
      localPort = parseStrictCliPort(tok, "localPort");
    } else if (positionalIdx === 3) {
      sshTarget = parseStrictCliSshTarget(tok);
    } else {
      throw new Error(`Unexpected positional launcher argument: ${tok}`);
    }
    positionalIdx += 1;
  }

  return {
    ...(mode !== undefined ? { mode } : {}),
    ...(remotePort !== undefined ? { remotePort } : {}),
    ...(localPort !== undefined ? { localPort } : {}),
    ...(sshTarget !== undefined ? { sshTarget } : {}),
    ...(force !== undefined ? { force } : {}),
  };
}

/** Parses raw launcher CLI argument string strictly identically across Node, PS1, and SH. */
export function parseLauncherCliArgs(rawArgs: string | undefined): ParsedLauncherCliArgs {
  if (!rawArgs || !rawArgs.trim()) return {};
  return parseLauncherCliTokens(tokenizeRawArgs(rawArgs));
}

function sha256FileOrMissing(filePath: string): string {
  try {
    const content = NodeFS.readFileSync(filePath);
    return NodeCrypto.createHash("sha256").update(content).digest("hex");
  } catch {
    return "missing";
  }
}

/**
 * Canonical SHA-256 config fingerprint shared across Node, Windows PS1, and POSIX SH:
 * `v1\nmode=<mode>\nremotePort=<int>\nlocalPort=<int>\nsshTarget=<str>\nhysteria=<hexOrMissing>\nfrpc=<hexOrMissing>`
 */
export function computeTunnelConfigFingerprint(
  rootDir: string,
  args?: {
    readonly mode?: string;
    readonly remotePort?: number;
    readonly localPort?: number;
    readonly sshTarget?: string;
    readonly rawArgs?: string;
  },
): string {
  let mode = "auto";
  let remotePort = 3773;
  let localPort = 3773;
  let sshTarget = "my-vps";

  // 1) Read defaults from launcher script in rootDir if present.
  for (const scriptName of ["cobyte-tunnel.ps1", "cobyte-tunnel.sh"]) {
    const scriptPath = NodePath.join(rootDir, scriptName);
    try {
      if (NodeFS.existsSync(scriptPath)) {
        const parsed = parseLegacyTunnelLauncherDefaults(NodeFS.readFileSync(scriptPath, "utf8"));
        mode = parsed.mode;
        remotePort = parsed.remotePort;
        localPort = parsed.localPort;
        sshTarget = parsed.sshTarget;
        break;
      }
    } catch {
      // ignore unreadable script
    }
  }

  // 2) Overlay tunnel-meta.json if present.
  try {
    const metaPath = NodePath.join(rootDir, TUNNEL_META_FILENAME);
    if (NodeFS.existsSync(metaPath)) {
      const meta = JSON.parse(NodeFS.readFileSync(metaPath, "utf8")) as Record<string, unknown>;
      if (typeof meta === "object" && meta !== null && !Array.isArray(meta)) {
        if (
          typeof meta.mode === "string" &&
          (meta.mode.trim() === "auto" || meta.mode.trim() === "frp" || meta.mode.trim() === "ssh")
        ) {
          mode = meta.mode.trim();
        }
        if (
          typeof meta.remotePort === "number" &&
          Number.isInteger(meta.remotePort) &&
          meta.remotePort >= 1 &&
          meta.remotePort <= 65535
        ) {
          remotePort = meta.remotePort;
        }
        if (
          typeof meta.localPort === "number" &&
          Number.isInteger(meta.localPort) &&
          meta.localPort >= 1 &&
          meta.localPort <= 65535
        ) {
          localPort = meta.localPort;
        }
        if (typeof meta.sshTarget === "string") {
          try {
            sshTarget = validateTunnelSshTarget(meta.sshTarget);
          } catch {
            // ignore invalid sshTarget in tunnel-meta.json
          }
        }
      }
    }
  } catch {
    // ignore invalid tunnel-meta.json
  }

  // 3) Overlay parsed rawArgs, then explicit args overrides.
  const argOverrides = parseLauncherCliArgs(args?.rawArgs);
  if (argOverrides.mode !== undefined) mode = argOverrides.mode;
  if (argOverrides.remotePort !== undefined) remotePort = argOverrides.remotePort;
  if (argOverrides.localPort !== undefined) localPort = argOverrides.localPort;
  if (argOverrides.sshTarget !== undefined) sshTarget = argOverrides.sshTarget;

  if (args?.mode !== undefined) mode = args.mode.trim().toLowerCase();
  if (args?.remotePort !== undefined && Number.isInteger(args.remotePort)) {
    remotePort = args.remotePort;
  }
  if (args?.localPort !== undefined && Number.isInteger(args.localPort)) {
    localPort = args.localPort;
  }
  if (args?.sshTarget !== undefined) sshTarget = args.sshTarget;

  const hysteriaHex = sha256FileOrMissing(NodePath.join(rootDir, "config", "hysteria.yaml"));
  const frpcHex = sha256FileOrMissing(NodePath.join(rootDir, "config", "frpc.toml"));
  const canonical = `v1\nmode=${mode}\nremotePort=${remotePort}\nlocalPort=${localPort}\nsshTarget=${sshTarget}\nhysteria=${hysteriaHex}\nfrpc=${frpcHex}`;
  return NodeCrypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

function isPidAliveBasic(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function fsyncParentDirPosix(
  targetPath: string,
  platform: NodeJS.Platform = currentPlatform(),
): void {
  if (platform === "win32") return;
  const dirPath = NodePath.dirname(targetPath);
  let dirFd: number | null = null;
  try {
    dirFd = NodeFS.openSync(dirPath, NodeFS.constants.O_RDONLY);
    NodeFS.fsyncSync(dirFd);
  } catch {
    // Some virtual/network POSIX filesystems reject fsync on directory FDs (EINVAL/EBADF).
  } finally {
    if (dirFd !== null) {
      try {
        NodeFS.closeSync(dirFd);
      } catch {
        // ignore
      }
    }
  }
}

function verifyExistingDirectoryIdentity(
  dirPath: string,
  expectedDirStat?: { readonly dev: number; readonly ino: number } | null,
): void {
  let st: NodeFS.Stats;
  try {
    st = NodeFS.statSync(dirPath);
  } catch (error) {
    const err = new Error(`Directory does not exist: ${dirPath}`) as NodeJS.ErrnoException;
    err.code = "ENOENT";
    err.cause = error;
    throw err;
  }
  if (!st.isDirectory()) {
    const err = new Error(`Path is not a directory: ${dirPath}`) as NodeJS.ErrnoException;
    err.code = "ENOENT";
    throw err;
  }
  if (
    expectedDirStat &&
    expectedDirStat.ino !== 0 &&
    st.ino !== 0 &&
    (st.dev !== expectedDirStat.dev || st.ino !== expectedDirStat.ino)
  ) {
    const err = new Error(`Directory identity changed: ${dirPath}`) as NodeJS.ErrnoException;
    err.code = "ENOENT";
    throw err;
  }
}

function atomicWriteSync(targetPath: string, content: string, options?: AtomicWriteOptions): void {
  const parentDir = NodePath.dirname(targetPath);
  if (options?.createDirIfMissing === false) {
    verifyExistingDirectoryIdentity(parentDir, options.expectedDirStat);
  } else {
    NodeFS.mkdirSync(parentDir, { recursive: true });
  }
  const tmpPath = `${targetPath}.tmp`;
  const fd = NodeFS.openSync(tmpPath, "w");
  try {
    NodeFS.writeSync(fd, content, 0, "utf8");
    NodeFS.fsyncSync(fd);
  } finally {
    NodeFS.closeSync(fd);
  }
  try {
    if (options?.createDirIfMissing === false) {
      verifyExistingDirectoryIdentity(parentDir, options.expectedDirStat);
    }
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

function detectPosixFlockProvider(
  preferred?: PosixFlockProvider,
  env?: NodeJS.ProcessEnv,
): PosixFlockProvider | null {
  const candidates: ReadonlyArray<PosixFlockProvider> = preferred
    ? [preferred]
    : ["python3", "perl", "flock"];
  for (const candidate of candidates) {
    const check = NodeChildProcess.spawnSync(candidate, ["--version"], {
      stdio: "ignore",
      ...(env ? { env } : {}),
    });
    if (!check.error) return candidate;
  }
  return null;
}

const PYTHON_CLOSE_EXTRA_FDS_SNIPPET = [
  "def _close_extra_fds():",
  "  for _d in ('/proc/self/fd', '/dev/fd'):",
  "    if os.path.isdir(_d):",
  "      for _n in os.listdir(_d):",
  "        try:",
  "          _fd = int(_n)",
  "          if _fd >= 3: os.close(_fd)",
  "        except OSError:",
  "          pass",
  "      return",
  "  os.closerange(3, 1024)",
  "_close_extra_fds()",
].join("\n");

const PERL_CLOSE_EXTRA_FDS_SNIPPET = [
  "$^F = 2;",
  "if (opendir(my $dh, '/proc/self/fd') || opendir($dh, '/dev/fd')) {",
  "  my @fds = grep { /^\\d+$/ && $_ >= 3 } readdir($dh);",
  "  closedir($dh);",
  "  for my $n (@fds) { POSIX::close($n); }",
  "} else {",
  "  POSIX::close($_) for 3..1023;",
  "}",
].join(" ");

async function acquirePosixFlockHolder(
  lockPath: string,
  timeoutMs: number,
  options?: { readonly provider?: PosixFlockProvider; readonly env?: NodeJS.ProcessEnv },
): Promise<{ readonly release: () => Promise<void> }> {
  const provider = detectPosixFlockProvider(options?.provider, options?.env);
  if (provider === null) {
    throw new Error(
      "No kernel flock(2) provider (python3, perl, or flock) available on PATH; failing closed.",
    );
  }

  let command: string;
  let args: string[];
  const timeoutSec = Math.max(0.05, timeoutMs / 1000);

  if (provider === "python3") {
    command = "python3";
    args = [
      "-c",
      [
        "import fcntl, os, sys, time",
        PYTHON_CLOSE_EXTRA_FDS_SNIPPET,
        "path = sys.argv[1]",
        "deadline = time.monotonic() + float(sys.argv[2])",
        "fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)",
        "os.set_inheritable(fd, False)",
        "while True:",
        "  try:",
        "    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)",
        "    break",
        "  except BlockingIOError:",
        "    if time.monotonic() >= deadline:",
        "      sys.exit(2)",
        "    time.sleep(0.025)",
        "sys.stdout.write('LOCKED\\n')",
        "sys.stdout.flush()",
        "sys.stdin.read()",
      ].join("\n"),
      lockPath,
      String(timeoutSec),
    ];
  } else if (provider === "perl") {
    command = "perl";
    args = [
      "-MPOSIX=close",
      "-MFcntl=:flock",
      "-MTime::HiRes=time,sleep",
      "-e",
      [
        PERL_CLOSE_EXTRA_FDS_SNIPPET,
        "my ($path, $timeout) = @ARGV;",
        "my $deadline = time() + $timeout;",
        "open(my $fh, '+>>', $path) or exit 3;",
        "while (!flock($fh, LOCK_EX | LOCK_NB)) {",
        "  exit 2 if time() >= $deadline;",
        "  sleep 0.025;",
        "}",
        "select((select(STDOUT), $| = 1)[0]);",
        'print "LOCKED\\n";',
        "local $/; my $eof = <STDIN>;",
      ].join(" "),
      lockPath,
      String(timeoutSec),
    ];
  } else {
    // Spawn flock directly with Node as the child command (no /bin/sh wrapper leaking FDs).
    command = "flock";
    args = [
      "-w",
      String(Math.ceil(timeoutSec)),
      lockPath,
      process.execPath,
      "-e",
      'process.stdout.write("LOCKED\\n"); process.stdin.resume(); process.stdin.on("end", () => process.exit(0));',
    ];
  }

  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(command, args, {
      stdio: ["pipe", "pipe", "ignore"],
      ...(options?.env ? { env: options.env } : {}),
    });
    let settled = false;
    let outBuf = "";

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(new Error(`Timed out waiting for external tunnel control lock: ${lockPath}`));
    }, timeoutMs + 1000);

    const release = async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise<void>((done) => {
        let closed = false;
        const finish = () => {
          if (closed) return;
          closed = true;
          done();
        };
        const killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          finish();
        }, 1500);
        child.once("exit", () => {
          clearTimeout(killTimer);
          finish();
        });
        try {
          child.stdin?.end();
        } catch {
          // ignore
        }
      });
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      outBuf += chunk.toString("utf8");
      if (!settled && outBuf.includes("LOCKED")) {
        settled = true;
        clearTimeout(timer);
        resolve({ release });
      }
    });
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.once("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new Error(
          code === 2
            ? `Timed out waiting for external tunnel control lock: ${lockPath}`
            : `Failed to acquire POSIX flock control lock (${code}): ${lockPath}`,
        ),
      );
    });
  });
}

/**
 * Acquires a kernel-owned exclusive file lock on an arbitrary lock file path:
 * - Windows: `UV_FS_O_EXLOCK` (`FileShare.None` non-inheritable NT kernel handle, released by OS on exit/kill).
 * - POSIX: kernel `flock(2)` via non-inheritable lock-holder (released by OS on exit/SIGKILL).
 */
export async function acquireKernelExclusiveFileLock(
  lockPath: string,
  options?: {
    readonly timeoutMs?: number;
    readonly platform?: NodeJS.Platform;
    readonly posixProvider?: PosixFlockProvider;
    readonly env?: NodeJS.ProcessEnv;
    readonly createDirIfMissing?: boolean;
  },
): Promise<TunnelControlLockHandle> {
  const platform = options?.platform ?? currentPlatform();
  const timeoutMs = options?.timeoutMs ?? 15_000;
  const createDirIfMissing = options?.createDirIfMissing ?? true;
  const parentDir = NodePath.dirname(lockPath);
  if (createDirIfMissing) {
    NodeFS.mkdirSync(parentDir, { recursive: true });
  } else {
    verifyExistingDirectoryIdentity(parentDir);
  }
  const queueKey = normalizeTunnelPath(lockPath, platform);

  // Serialize concurrent callers within the same Node process first.
  const prev = inProcessLockQueues.get(queueKey) ?? Promise.resolve();
  let releaseQueue!: () => void;
  const next = new Promise<void>((resolve) => {
    releaseQueue = resolve;
  });
  const chained = prev.then(() => next);
  inProcessLockQueues.set(queueKey, chained);
  await prev;

  const releaseInProcess = () => {
    releaseQueue();
    if (inProcessLockQueues.get(queueKey) === chained) {
      inProcessLockQueues.delete(queueKey);
    }
  };

  const deadline = Date.now() + timeoutMs;

  if (platform === "win32") {
    const winExLockFlags = NodeFS.constants.O_CREAT | NodeFS.constants.O_RDWR | UV_FS_O_EXLOCK;
    while (true) {
      try {
        const lockFd = NodeFS.openSync(lockPath, winExLockFlags);
        let released = false;
        return {
          lockPath,
          release: async () => {
            if (released) return;
            released = true;
            try {
              NodeFS.closeSync(lockFd);
            } finally {
              releaseInProcess();
            }
          },
        };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code !== "EBUSY" && code !== "EACCES" && code !== "EPERM" && code !== "EAGAIN") {
          releaseInProcess();
          throw error;
        }
        if (Date.now() >= deadline) {
          releaseInProcess();
          throw new Error(`Timed out waiting for exclusive file lock: ${lockPath}`);
        }
        await sleepMs(25);
      }
    }
  }

  // POSIX: real kernel flock(2) on `lockPath`.
  try {
    const holder = await acquirePosixFlockHolder(lockPath, timeoutMs, {
      ...(options?.posixProvider ? { provider: options.posixProvider } : {}),
      ...(options?.env ? { env: options.env } : {}),
    });
    let released = false;
    return {
      lockPath,
      release: async () => {
        if (released) return;
        released = true;
        try {
          await holder.release();
        } finally {
          releaseInProcess();
        }
      },
    };
  } catch (error) {
    releaseInProcess();
    throw error;
  }
}

/**
 * Acquires the kernel-owned exclusive `$RootDir/.control.lock`:
 * - Windows: `UV_FS_O_EXLOCK` (`FileShare.None` non-inheritable NT kernel handle, zero unlinks, zero age theft).
 * - POSIX: kernel `flock(2)` via non-inheritable lock-holder (fails closed if no flock provider exists).
 */
export async function acquireTunnelControlLock(
  rootDir: string,
  options?: {
    readonly timeoutMs?: number;
    readonly platform?: NodeJS.Platform;
    readonly posixProvider?: PosixFlockProvider;
    readonly env?: NodeJS.ProcessEnv;
    readonly createDirIfMissing?: boolean;
  },
): Promise<TunnelControlLockHandle> {
  return acquireKernelExclusiveFileLock(
    NodePath.join(rootDir, TUNNEL_CONTROL_LOCK_FILENAME),
    options,
  );
}

export async function withTunnelControlLock<T>(
  rootDir: string,
  fn: () => Promise<T> | T,
  options?: {
    readonly timeoutMs?: number;
    readonly platform?: NodeJS.Platform;
    readonly posixProvider?: PosixFlockProvider;
    readonly env?: NodeJS.ProcessEnv;
    readonly createDirIfMissing?: boolean;
  },
): Promise<T> {
  const handle = await acquireTunnelControlLock(rootDir, options);
  try {
    return await fn();
  } finally {
    await handle.release();
  }
}

function isMacSystemTopLevelSymlink(cursor: string): boolean {
  if (currentPlatform() !== "darwin") return false;
  return cursor === "/var" || cursor === "/tmp" || cursor === "/etc";
}

function assertSafeRootToLeafPath(targetPath: string): void {
  const resolved = NodePath.resolve(targetPath);
  const parsed = NodePath.parse(resolved);
  const tail = resolved.slice(parsed.root.length);
  const segments = tail.split(/[\\/]+/).filter(Boolean);
  let cursor = parsed.root;
  for (const segment of segments) {
    cursor = NodePath.join(cursor, segment);
    try {
      const st = NodeFS.lstatSync(cursor);
      if (st.isSymbolicLink() && !isMacSystemTopLevelSymlink(cursor)) {
        throw new Error(`Refusing symlink/reparse point in supervisor state path: ${cursor}`);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") break;
      throw error;
    }
  }
}

/**
 * Reads `.supervisor.json` (with upgrade fallback to legacy `.supervisor-state.json` after root-to-leaf
 * symlink checks on both) fail-closed with strict field & type validation.
 * Distinguishes clean initial absence from missing/corrupted state after `.supervisor.initialized`.
 */
export function readSupervisorState(rootDir: string): SupervisorStateReadResult {
  const statePath = NodePath.join(rootDir, TUNNEL_SUPERVISOR_STATE_FILENAME);
  const legacyStatePath = NodePath.join(rootDir, TUNNEL_LEGACY_SUPERVISOR_STATE_FILENAME);
  const initPath = NodePath.join(rootDir, TUNNEL_SUPERVISOR_INITIALIZED_FILENAME);

  try {
    assertSafeRootToLeafPath(rootDir);
    assertSafeRootToLeafPath(statePath);
    assertSafeRootToLeafPath(legacyStatePath);
    assertSafeRootToLeafPath(initPath);
  } catch (error) {
    return {
      state: {
        ...DEFAULT_TUNNEL_SUPERVISOR_STATE,
        paused: true,
        circuitOpenReason: "state_corrupted",
      },
      stateCorrupted: true,
      initialized: true,
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  }

  const initialized = NodeFS.existsSync(initPath);
  const canonicalExists = NodeFS.existsSync(statePath);
  const legacyExists = !canonicalExists && NodeFS.existsSync(legacyStatePath);
  const activePath = canonicalExists ? statePath : legacyExists ? legacyStatePath : null;

  if (activePath === null) {
    if (initialized) {
      return {
        state: {
          ...DEFAULT_TUNNEL_SUPERVISOR_STATE,
          paused: true,
          circuitOpenReason: "state_corrupted",
        },
        stateCorrupted: true,
        initialized: true,
        errorMessage: "Supervisor state file is missing after initialization (fail-closed).",
      };
    }
    return {
      state: { ...DEFAULT_TUNNEL_SUPERVISOR_STATE },
      stateCorrupted: false,
      initialized: false,
      errorMessage: null,
    };
  }

  try {
    const raw = NodeFS.readFileSync(activePath, "utf8");
    if (raw.trim().length === 0) {
      throw new Error("Supervisor state file is empty.");
    }
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("Supervisor state must be a JSON object.");
    }
    const obj = parsed as Record<string, unknown>;
    const paused = obj.paused;
    const consecutiveFailures = obj.consecutiveFailures;
    const nextRetryAtMs = obj.nextRetryAtMs;
    const configFingerprint = obj.configFingerprint;
    const consecutiveAuthFailures = obj.consecutiveAuthFailures;
    const circuitOpenReason = obj.circuitOpenReason;
    const rawStopRequestedInstance = obj.stopRequestedInstance;

    if (typeof paused !== "boolean") {
      throw new Error("Supervisor state 'paused' must be a boolean.");
    }
    if (
      typeof consecutiveFailures !== "number" ||
      !Number.isSafeInteger(consecutiveFailures) ||
      consecutiveFailures < 0
    ) {
      throw new Error("Supervisor state 'consecutiveFailures' must be a non-negative safe int.");
    }
    if (typeof nextRetryAtMs !== "number" || !Number.isFinite(nextRetryAtMs) || nextRetryAtMs < 0) {
      throw new Error("Supervisor state 'nextRetryAtMs' must be a finite number >= 0.");
    }
    if (typeof configFingerprint !== "string") {
      throw new Error("Supervisor state 'configFingerprint' must be a string.");
    }
    if (
      typeof consecutiveAuthFailures !== "number" ||
      !Number.isSafeInteger(consecutiveAuthFailures) ||
      consecutiveAuthFailures < 0
    ) {
      throw new Error(
        "Supervisor state 'consecutiveAuthFailures' must be a non-negative safe int.",
      );
    }
    if (
      circuitOpenReason !== null &&
      (typeof circuitOpenReason !== "string" || circuitOpenReason.length === 0)
    ) {
      throw new Error("Supervisor state 'circuitOpenReason' must be null or a non-empty string.");
    }
    let stopRequestedInstance: string | null = null;
    if (rawStopRequestedInstance !== undefined && rawStopRequestedInstance !== null) {
      if (
        typeof rawStopRequestedInstance !== "string" ||
        rawStopRequestedInstance.trim().length === 0
      ) {
        throw new Error(
          "Supervisor state 'stopRequestedInstance' must be null or a non-empty string.",
        );
      }
      stopRequestedInstance = rawStopRequestedInstance.trim();
    }

    return {
      state: {
        paused,
        consecutiveFailures,
        nextRetryAtMs,
        configFingerprint,
        consecutiveAuthFailures,
        circuitOpenReason,
        stopRequestedInstance,
      },
      stateCorrupted: false,
      initialized: true,
      errorMessage: null,
      ...(legacyExists ? { fromLegacyStateFile: true } : {}),
    };
  } catch (error) {
    return {
      state: {
        ...DEFAULT_TUNNEL_SUPERVISOR_STATE,
        paused: true,
        circuitOpenReason: "state_corrupted",
      },
      stateCorrupted: true,
      initialized: true,
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Atomically persists `.supervisor.json` (and touches `.supervisor.initialized`, cleaning legacy `.supervisor-state.json` best-effort). Caller should hold `.control.lock`. */
export function writeSupervisorStateAtomic(
  rootDir: string,
  state: TunnelSupervisorState,
  options?: AtomicWriteOptions,
): void {
  const initPath = NodePath.join(rootDir, TUNNEL_SUPERVISOR_INITIALIZED_FILENAME);
  if (!NodeFS.existsSync(initPath)) {
    atomicWriteSync(initPath, "1", options);
  }
  const statePath = NodePath.join(rootDir, TUNNEL_SUPERVISOR_STATE_FILENAME);
  const normalizedState: TunnelSupervisorState = {
    paused: state.paused,
    consecutiveFailures: state.consecutiveFailures,
    nextRetryAtMs: state.nextRetryAtMs,
    configFingerprint: state.configFingerprint,
    consecutiveAuthFailures: state.consecutiveAuthFailures,
    circuitOpenReason: state.circuitOpenReason,
    stopRequestedInstance: state.stopRequestedInstance ?? null,
  };
  atomicWriteSync(statePath, JSON.stringify(normalizedState, null, 2), options);
  const legacyStatePath = NodePath.join(rootDir, TUNNEL_LEGACY_SUPERVISOR_STATE_FILENAME);
  try {
    const st = NodeFS.lstatSync(legacyStatePath);
    if (!st.isSymbolicLink() && st.isFile()) {
      NodeFS.unlinkSync(legacyStatePath);
      fsyncParentDirPosix(legacyStatePath);
    }
  } catch {
    // ignore missing or unremovable legacy file
  }
}

function isValidChildRole(value: unknown): value is TunnelChildRole {
  return value === "hysteria" || value === "forwarder" || value === "frpc" || value === "ssh";
}

function parseStrictChildEntry(item: unknown): TunnelRuntimeChildRecord | null {
  if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
  const obj = item as Record<string, unknown>;
  if (
    !isValidChildRole(obj.role) ||
    typeof obj.pid !== "number" ||
    !Number.isSafeInteger(obj.pid) ||
    obj.pid <= 0 ||
    typeof obj.creationFileTime !== "string" ||
    obj.creationFileTime.trim().length === 0 ||
    typeof obj.imagePath !== "string" ||
    obj.imagePath.trim().length === 0
  ) {
    return null;
  }
  return {
    role: obj.role,
    pid: obj.pid,
    creationFileTime: obj.creationFileTime,
    imagePath: obj.imagePath,
  };
}

function extractPartialChildEntries(raw: string): TunnelRuntimeChildRecord[] {
  const entries: TunnelRuntimeChildRecord[] = [];
  const pattern =
    /\{[^{}]*"role"\s*:\s*"(hysteria|forwarder|frpc|ssh)"[^{}]*"pid"\s*:\s*(\d+)[^{}]*"creationFileTime"\s*:\s*"([^"]+)"[^{}]*"imagePath"\s*:\s*"([^"]+)"[^{}]*\}/g;
  for (const match of raw.matchAll(pattern)) {
    const role = match[1];
    const pid = Number.parseInt(match[2] ?? "", 10);
    const creationFileTime = match[3] ?? "";
    const imagePath = match[4] ?? "";
    if (
      isValidChildRole(role) &&
      Number.isSafeInteger(pid) &&
      pid > 0 &&
      creationFileTime.trim().length > 0 &&
      imagePath.trim().length > 0
    ) {
      entries.push({ role, pid, creationFileTime, imagePath });
    }
  }
  return entries;
}

/**
 * Reads `.runtime-children.json` with strict schema validation.
 * Any missing/wrong-typed field marks `corrupted: true` (failing closed for spawn/auto_heal),
 * while salvaging individually valid child entries into `parseableEntries` strictly for `stopTunnel` verification.
 */
export function readRuntimeChildren(rootDir: string): RuntimeChildrenReadResult {
  const childrenPath = NodePath.join(rootDir, TUNNEL_RUNTIME_CHILDREN_FILENAME);
  if (!NodeFS.existsSync(childrenPath)) {
    return {
      record: EMPTY_RUNTIME_CHILDREN_RECORD,
      exists: false,
      corrupted: false,
      parseableEntries: [],
    };
  }
  let raw = "";
  try {
    raw = NodeFS.readFileSync(childrenPath, "utf8");
    if (raw.trim().length === 0) {
      throw new Error("Empty runtime-children.json");
    }
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("runtime-children.json must be an object");
    }
    const obj = parsed as Record<string, unknown>;
    const salvaged: TunnelRuntimeChildRecord[] = [];
    if (Array.isArray(obj.children)) {
      for (const item of obj.children) {
        const strict = parseStrictChildEntry(item);
        if (strict) salvaged.push(strict);
      }
    }

    const supBothNull = obj.supervisorPid === null && obj.supervisorCreationFileTime === null;
    const supBothValid =
      typeof obj.supervisorPid === "number" &&
      Number.isSafeInteger(obj.supervisorPid) &&
      obj.supervisorPid > 0 &&
      typeof obj.supervisorCreationFileTime === "string" &&
      obj.supervisorCreationFileTime.trim().length > 0;
    const supImageValid =
      obj.supervisorImagePath === undefined ||
      obj.supervisorImagePath === null ||
      typeof obj.supervisorImagePath === "string";

    if (
      (!supBothNull && !supBothValid) ||
      !supImageValid ||
      !Array.isArray(obj.children) ||
      salvaged.length !== obj.children.length
    ) {
      return {
        record: EMPTY_RUNTIME_CHILDREN_RECORD,
        exists: true,
        corrupted: true,
        parseableEntries: salvaged,
      };
    }

    const record: TunnelRuntimeChildrenRecord = {
      supervisorPid: supBothValid ? (obj.supervisorPid as number) : null,
      supervisorCreationFileTime: supBothValid ? (obj.supervisorCreationFileTime as string) : null,
      supervisorImagePath:
        typeof obj.supervisorImagePath === "string" ? obj.supervisorImagePath : null,
      children: salvaged,
    };
    return { record, exists: true, corrupted: false, parseableEntries: salvaged };
  } catch {
    return {
      record: EMPTY_RUNTIME_CHILDREN_RECORD,
      exists: true,
      corrupted: true,
      parseableEntries: extractPartialChildEntries(raw),
    };
  }
}

/** Atomically persists `.runtime-children.json`. Caller should hold `.control.lock`. */
export function writeRuntimeChildrenAtomic(
  rootDir: string,
  record: TunnelRuntimeChildrenRecord,
  options?: AtomicWriteOptions,
): void {
  const childrenPath = NodePath.join(rootDir, TUNNEL_RUNTIME_CHILDREN_FILENAME);
  atomicWriteSync(childrenPath, JSON.stringify(record, null, 2), options);
}

function runWindowsWin32Helper(
  scriptBody: string,
  envVars: Readonly<Record<string, string>>,
  timeoutMs = 15_000,
): Promise<{ readonly stdout: string; readonly stderr: string; readonly code: number | null }> {
  return new Promise((resolve) => {
    const encoded = Buffer.from(scriptBody, "utf16le").toString("base64");
    const child = NodeChildProcess.spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      {
        windowsHide: true,
        env: { ...process.env, ...envVars },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: {
      readonly stdout: string;
      readonly stderr: string;
      readonly code: number | null;
    }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish({ stdout, stderr: `${stderr}\nTimed out`, code: -1 });
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (err) => {
      finish({ stdout, stderr: err.message, code: -1 });
    });
    // Wait for "close" rather than "exit" so stdout/stderr pipes fully drain before parsing.
    child.once("close", (code) => {
      finish({ stdout, stderr, code });
    });
  });
}

const WIN32_INSPECT_HELPER_CS = `
using System;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class CoByteTunnelControlWin32 {
  private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  private const uint PROCESS_TERMINATE = 0x0001;
  private const uint SYNCHRONIZE = 0x00100000;
  private const uint MUTEX_MODIFY_STATE = 0x0001;
  private const uint WAIT_OBJECT_0 = 0x00000000;
  private const uint WAIT_ABANDONED = 0x00000080;
  private const int ERROR_ACCESS_DENIED = 5;
  private const int ERROR_INVALID_PARAMETER = 87;

  [StructLayout(LayoutKind.Sequential)]
  private struct FILETIME {
    public uint dwLowDateTime;
    public uint dwHighDateTime;
  }

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetProcessTimes(IntPtr hProcess, out FILETIME c, out FILETIME e, out FILETIME k, out FILETIME u);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool QueryFullProcessImageNameW(IntPtr hProcess, uint dwFlags, StringBuilder sb, ref uint sz);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool TerminateProcess(IntPtr hProcess, uint code);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern uint WaitForSingleObject(IntPtr h, uint ms);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CloseHandle(IntPtr h);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr OpenMutexW(uint access, bool inherit, string name);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool ReleaseMutex(IntPtr h);

  private static string NormalizePath(string path) {
    if (string.IsNullOrEmpty(path)) return "";
    string p = path.Trim();
    if (p.StartsWith(@"\\\\?\\", StringComparison.Ordinal)) p = p.Substring(4);
    try { p = Path.GetFullPath(p); } catch {}
    return p.TrimEnd('\\\\', '/').ToLowerInvariant();
  }

  private static string ReadFileTime(IntPtr h) {
    FILETIME c, e, k, u;
    if (!GetProcessTimes(h, out c, out e, out k, out u)) return "";
    ulong ft = ((ulong)c.dwHighDateTime << 32) | (ulong)c.dwLowDateTime;
    return ft.ToString(CultureInfo.InvariantCulture);
  }

  private static string ReadImagePath(IntPtr h) {
    uint sz = 32768;
    var sb = new StringBuilder((int)sz);
    if (!QueryFullProcessImageNameW(h, 0, sb, ref sz)) return "";
    return NormalizePath(sb.ToString(0, (int)sz));
  }

  public static string ReadIdentity(int pid) {
    if (pid <= 0) return "";
    IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, false, pid);
    if (h == IntPtr.Zero) return "";
    try {
      if (WaitForSingleObject(h, 0) == WAIT_OBJECT_0) return "";
      string ft = ReadFileTime(h);
      string img = ReadImagePath(h);
      if (string.IsNullOrEmpty(ft) || string.IsNullOrEmpty(img)) return "";
      return ft + "|" + img;
    } finally {
      CloseHandle(h);
    }
  }

  public static bool IsMutexHeld(string name) {
    IntPtr h = OpenMutexW(SYNCHRONIZE | MUTEX_MODIFY_STATE, false, name);
    if (h == IntPtr.Zero) return Marshal.GetLastWin32Error() == ERROR_ACCESS_DENIED;
    try {
      uint w = WaitForSingleObject(h, 0);
      if (w == WAIT_OBJECT_0 || w == WAIT_ABANDONED) {
        ReleaseMutex(h);
        return false;
      }
      return true;
    } finally {
      CloseHandle(h);
    }
  }

  // Returns "alive_match" | "exited_or_reused" | "unknown"
  public static string VerifyAliveState(int pid, string expectedFt, string expectedImg) {
    if (pid <= 0 || string.IsNullOrEmpty(expectedFt)) return "unknown";
    IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, false, pid);
    if (h == IntPtr.Zero) {
      int err = Marshal.GetLastWin32Error();
      return err == ERROR_INVALID_PARAMETER ? "exited_or_reused" : "unknown";
    }
    try {
      if (WaitForSingleObject(h, 0) == WAIT_OBJECT_0) return "exited_or_reused";
      string ft = ReadFileTime(h);
      string img = ReadImagePath(h);
      if (string.IsNullOrEmpty(ft) || string.IsNullOrEmpty(img)) return "unknown";
      if (!string.Equals(ft, expectedFt, StringComparison.Ordinal)) return "exited_or_reused";
      if (!string.IsNullOrEmpty(expectedImg) && !string.Equals(img, NormalizePath(expectedImg), StringComparison.Ordinal)) {
        return "exited_or_reused";
      }
      return "alive_match";
    } finally {
      CloseHandle(h);
    }
  }

  // Returns "exited" | "terminated" | "timeout" | "reused" | "access_denied"
  public static string TerminateVerified(int pid, string expectedFt, string expectedImg, int waitMs) {
    if (pid <= 0 || string.IsNullOrEmpty(expectedFt)) return "access_denied";
    IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE, false, pid);
    if (h == IntPtr.Zero) {
      int err = Marshal.GetLastWin32Error();
      if (err == ERROR_INVALID_PARAMETER) return "exited";
      string state = VerifyAliveState(pid, expectedFt, expectedImg);
      if (state == "exited_or_reused") {
        IntPtr hq = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, false, pid);
        if (hq == IntPtr.Zero) {
          return Marshal.GetLastWin32Error() == ERROR_INVALID_PARAMETER ? "exited" : "access_denied";
        }
        try {
          if (WaitForSingleObject(hq, 0) == WAIT_OBJECT_0) return "exited";
          return "reused";
        } finally {
          CloseHandle(hq);
        }
      }
      return "access_denied";
    }
    try {
      if (WaitForSingleObject(h, 0) == WAIT_OBJECT_0) return "exited";
      string ft = ReadFileTime(h);
      if (string.IsNullOrEmpty(ft)) {
        return WaitForSingleObject(h, 0) == WAIT_OBJECT_0 ? "exited" : "access_denied";
      }
      if (!string.Equals(ft, expectedFt, StringComparison.Ordinal)) return "reused";
      if (!string.IsNullOrEmpty(expectedImg)) {
        string img = ReadImagePath(h);
        if (string.IsNullOrEmpty(img)) {
          return WaitForSingleObject(h, 0) == WAIT_OBJECT_0 ? "exited" : "access_denied";
        }
        if (!string.Equals(img, NormalizePath(expectedImg), StringComparison.Ordinal)) return "reused";
      }
      if (!TerminateProcess(h, 1)) {
        if (WaitForSingleObject(h, 0) == WAIT_OBJECT_0) return "exited";
        return "access_denied";
      }
      uint w = WaitForSingleObject(h, (uint)Math.Max(0, waitMs));
      return w == WAIT_OBJECT_0 ? "terminated" : "timeout";
    } finally {
      CloseHandle(h);
    }
  }
}
`;

const WIN32_INSPECT_HELPER_HASH = NodeCrypto.createHash("sha256")
  .update(WIN32_INSPECT_HELPER_CS)
  .digest("hex")
  .slice(0, 16);

let win32HelperDllCompileInFlight: Promise<string | null> | null = null;

async function isNonEmptyFile(filePath: string): Promise<boolean> {
  try {
    const stat = await NodeFS.promises.stat(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

/**
 * Compiles `WIN32_INSPECT_HELPER_CS` once into a content-hashed temp DLL so repeated
 * Windows tunnel probes load via `Assembly.LoadFrom` without invoking `csc.exe` every tick.
 */
async function ensureWindowsWin32HelperDll(): Promise<string | null> {
  const dllPath = NodePath.join(
    NodeOS.tmpdir(),
    `cobyte-tunnel-win32-${WIN32_INSPECT_HELPER_HASH}.dll`,
  );
  if (await isNonEmptyFile(dllPath)) {
    return dllPath;
  }
  if (win32HelperDllCompileInFlight !== null) {
    return win32HelperDllCompileInFlight;
  }
  const compilePromise = (async (): Promise<string | null> => {
    const tmpDll = `${dllPath}.${process.pid}.${Date.now()}.tmp.dll`;
    try {
      const compileScript = `
Add-Type -TypeDefinition @'
${WIN32_INSPECT_HELPER_CS}
'@ -OutputAssembly $env:COBYTE_WIN32_HELPER_OUT
`;
      const res = await runWindowsWin32Helper(
        compileScript,
        { COBYTE_WIN32_HELPER_OUT: tmpDll },
        20_000,
      );
      if (res.code !== 0 || !(await isNonEmptyFile(tmpDll))) {
        return null;
      }
      try {
        await NodeFS.promises.rename(tmpDll, dllPath);
      } catch {
        // Another process may have already placed or loaded the identical content-hashed DLL.
      }
      return (await isNonEmptyFile(dllPath)) ? dllPath : null;
    } catch {
      return null;
    } finally {
      await NodeFS.promises.rm(tmpDll, { force: true }).catch(() => {});
    }
  })();
  win32HelperDllCompileInFlight = compilePromise;
  try {
    return await compilePromise;
  } finally {
    if (win32HelperDllCompileInFlight === compilePromise) {
      win32HelperDllCompileInFlight = null;
    }
  }
}

async function runWindowsWin32HelperWithType(
  bodyScript: string,
  envVars: Readonly<Record<string, string>>,
  timeoutMs = 15_000,
): Promise<{ readonly stdout: string; readonly stderr: string; readonly code: number | null }> {
  const dllPath = await ensureWindowsWin32HelperDll();
  if (dllPath !== null) {
    const fastScript = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[void][System.Reflection.Assembly]::LoadFrom($env:COBYTE_WIN32_HELPER_DLL)
${bodyScript}
`;
    const fastRes = await runWindowsWin32Helper(
      fastScript,
      { ...envVars, COBYTE_WIN32_HELPER_DLL: dllPath },
      timeoutMs,
    );
    if (fastRes.code === 0 || fastRes.stdout.trim().length > 0) {
      return fastRes;
    }
  }
  const inlineScript = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -TypeDefinition @'
${WIN32_INSPECT_HELPER_CS}
'@
${bodyScript}
`;
  return runWindowsWin32Helper(inlineScript, envVars, timeoutMs);
}

function readMacOsProcPidPathSync(pid: number): string {
  const pyRes = NodeChildProcess.spawnSync(
    "python3",
    [
      "-c",
      [
        "import ctypes, sys",
        "pid = int(sys.argv[1])",
        "lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib')",
        "buf = ctypes.create_string_buffer(4096)",
        "n = lib.proc_pidpath(ctypes.c_int(pid), buf, ctypes.c_uint32(4096))",
        "if n > 0: sys.stdout.write(buf.value.decode('utf-8', 'ignore'))",
      ].join("\n"),
      String(pid),
    ],
    { encoding: "utf8" },
  );
  if (!pyRes.error && pyRes.status === 0) {
    const p = (pyRes.stdout ?? "").trim();
    if (p.startsWith("/")) return p;
  }
  const commRes = NodeChildProcess.spawnSync("ps", ["-p", String(pid), "-o", "comm="], {
    encoding: "utf8",
  });
  const comm = (commRes.stdout ?? "").trim();
  if (comm.startsWith("/") && NodeFS.existsSync(comm)) {
    return comm;
  }
  return "";
}

function readPosixProcessIdentitySync(
  pid: number,
):
  | { readonly state: "ok"; readonly creationFileTime: string; readonly imagePath: string }
  | { readonly state: "exited" }
  | { readonly state: "unknown" } {
  if (!Number.isInteger(pid) || pid <= 0) return { state: "unknown" };
  const procStatPath = `/proc/${pid}/stat`;
  if (NodeFS.existsSync("/proc")) {
    try {
      const statRaw = NodeFS.readFileSync(procStatPath, "utf8");
      const closeIdx = statRaw.lastIndexOf(")");
      if (closeIdx < 0) return { state: "unknown" };
      const fields = statRaw
        .slice(closeIdx + 1)
        .trim()
        .split(/\s+/);
      const stateChar = fields[0];
      if (stateChar === "Z" || stateChar === "X") return { state: "exited" };
      // Field 22 in /proc/<pid>/stat is index 19 after ')'.
      const startTimeTicks = fields[19];
      if (!startTimeTicks || !/^\d+$/.test(startTimeTicks)) return { state: "unknown" };
      let imagePath = "";
      try {
        imagePath = NodeFS.readlinkSync(`/proc/${pid}/exe`);
      } catch {
        return { state: "unknown" };
      }
      if (imagePath.endsWith(" (deleted)")) {
        imagePath = imagePath.slice(0, -" (deleted)".length);
      }
      if (!imagePath) return { state: "unknown" };
      return {
        state: "ok",
        creationFileTime: `proc:${startTimeTicks}`,
        imagePath,
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ESRCH") return { state: "exited" };
      return { state: "unknown" };
    }
  }

  // macOS / BSD fallback: read lstart and real executable path independently (never fallbackImg).
  const lstartRes = NodeChildProcess.spawnSync("ps", ["-p", String(pid), "-o", "stat=,lstart="], {
    encoding: "utf8",
  });
  if (lstartRes.error) return { state: "unknown" };
  const line = (lstartRes.stdout ?? "").trim();
  if (!line) {
    return isPidAliveBasic(pid) ? { state: "unknown" } : { state: "exited" };
  }
  const firstSpace = line.search(/\s/);
  const statCol = firstSpace > 0 ? line.slice(0, firstSpace) : line;
  if (statCol.startsWith("Z")) return { state: "exited" };
  const lstart = firstSpace > 0 ? line.slice(firstSpace).trim() : "";
  if (!lstart) return { state: "unknown" };
  const realImage = readMacOsProcPidPathSync(pid);
  if (!realImage) return { state: "unknown" };
  return {
    state: "ok",
    creationFileTime: `lstart:${lstart}`,
    imagePath: realImage,
  };
}

export function posixImageMatches(actualImg: string, expectedImg: string): boolean {
  if (!expectedImg) return true;
  if (!actualImg) return false;
  const normActual = normalizeProcessImagePath(actualImg, "linux");
  const normExpected = normalizeProcessImagePath(expectedImg, "linux");
  if (expectedImg.includes("/")) {
    return normActual === normExpected;
  }
  if (normActual === normExpected) return true;
  return NodePath.posix.basename(normActual) === NodePath.posix.basename(normExpected);
}

/** Reads the OS-verified `(creationFileTime, imagePath)` identity of a running PID. */
export async function readProcessIdentity(
  pid: number,
  platform: NodeJS.Platform = currentPlatform(),
): Promise<ProcessIdentityInfo | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (platform === "win32") {
    const res = await runWindowsWin32HelperWithType(
      `[Console]::WriteLine([CoByteTunnelControlWin32]::ReadIdentity([int]$env:COBYTE_PID))`,
      { COBYTE_PID: String(pid) },
    );
    const line = res.stdout.trim().split(/\r?\n/).at(-1) ?? "";
    const sepIdx = line.indexOf("|");
    if (sepIdx <= 0) return null;
    const creationFileTime = line.slice(0, sepIdx).trim();
    const imagePath = line.slice(sepIdx + 1).trim();
    if (!creationFileTime || !imagePath) return null;
    return { pid, creationFileTime, imagePath };
  }
  const posix = readPosixProcessIdentitySync(pid);
  if (posix.state !== "ok") return null;
  return { pid, creationFileTime: posix.creationFileTime, imagePath: posix.imagePath };
}

/** Non-blocking probe of the kernel lifetime supervisor lock (`.supervisor.alive.lock` via UV_FS_O_EXLOCK / flock, plus Win32 named Mutex). */
export async function probeSupervisorLifetimeLock(
  rootDir: string,
  platform: NodeJS.Platform = currentPlatform(),
): Promise<boolean> {
  const aliveLockPath = NodePath.join(rootDir, TUNNEL_ALIVE_LOCK_FILENAME);
  if (platform === "win32") {
    try {
      const handle = await NodeFS.promises.open(
        aliveLockPath,
        NodeFS.constants.O_RDWR | UV_FS_O_EXLOCK,
      );
      await handle.close().catch(() => {});
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "EBUSY" || code === "EACCES" || code === "EPERM" || code === "EAGAIN") {
        return true;
      }
    }
    const mutexName = windowsSupervisorMutexName(rootDir);
    const res = await runWindowsWin32HelperWithType(
      `[Console]::WriteLine($(if ([CoByteTunnelControlWin32]::IsMutexHeld($env:COBYTE_MUTEX_NAME)) { "HELD" } else { "FREE" }))`,
      { COBYTE_MUTEX_NAME: mutexName },
    );
    return res.stdout.trim().endsWith("HELD");
  }

  if (!NodeFS.existsSync(aliveLockPath)) return false;
  const provider = detectPosixFlockProvider();
  if (provider === "python3") {
    const probe = NodeChildProcess.spawnSync(
      "python3",
      [
        "-c",
        "import fcntl, os, sys; fd=os.open(sys.argv[1], os.O_RDWR); fcntl.flock(fd, fcntl.LOCK_EX|fcntl.LOCK_NB)",
        aliveLockPath,
      ],
      { stdio: "ignore" },
    );
    return !probe.error && probe.status !== 0;
  }
  if (provider === "perl") {
    const probe = NodeChildProcess.spawnSync(
      "perl",
      [
        "-MFcntl=:flock",
        "-e",
        "open(my $f, '+<', $ARGV[0]) or exit 0; exit(flock($f, LOCK_EX|LOCK_NB) ? 0 : 1)",
        aliveLockPath,
      ],
      { stdio: "ignore" },
    );
    return !probe.error && probe.status !== 0;
  }
  if (provider === "flock") {
    const probe = NodeChildProcess.spawnSync("flock", ["-n", aliveLockPath, "true"], {
      stdio: "ignore",
    });
    return !probe.error && probe.status !== 0;
  }
  return false;
}

/** 3-state verification of a process identity: `"alive_match" | "exited_or_reused" | "unknown"`. */
export async function verifyProcessIdentityState(
  target: VerifiedProcessTarget,
  platform: NodeJS.Platform = currentPlatform(),
): Promise<ProcessIdentityState> {
  if (!Number.isInteger(target.pid) || target.pid <= 0 || !target.creationFileTime.trim()) {
    return "unknown";
  }
  if (platform === "win32") {
    const res = await runWindowsWin32HelperWithType(
      `[Console]::WriteLine([CoByteTunnelControlWin32]::VerifyAliveState([int]$env:COBYTE_PID, $env:COBYTE_FT, $env:COBYTE_IMG))`,
      {
        COBYTE_PID: String(target.pid),
        COBYTE_FT: target.creationFileTime,
        COBYTE_IMG: target.imagePath ?? "",
      },
    );
    const out = res.stdout.trim().split(/\r?\n/).at(-1)?.trim();
    if (out === "alive_match" || out === "exited_or_reused" || out === "unknown") {
      return out;
    }
    return "unknown";
  }

  const posix = readPosixProcessIdentitySync(target.pid);
  if (posix.state === "exited") return "exited_or_reused";
  if (posix.state === "unknown") return "unknown";
  if (!compareCreationFileTime(posix.creationFileTime, target.creationFileTime)) {
    return "exited_or_reused";
  }
  if (target.imagePath && !posixImageMatches(posix.imagePath, target.imagePath)) {
    return "exited_or_reused";
  }
  return "alive_match";
}

/** Verifies whether a PID is currently alive with the exact recorded creationFileTime (and optional imagePath). */
export async function verifyProcessIdentity(
  target: VerifiedProcessTarget,
  platform: NodeJS.Platform = currentPlatform(),
): Promise<boolean> {
  return (await verifyProcessIdentityState(target, platform)) === "alive_match";
}

const LINUX_PIDFD_TERMINATE_PY = [
  "import ctypes, ctypes.util, errno, os, select, signal, sys, time",
  "pid = int(sys.argv[1])",
  "expected_ft = sys.argv[2]",
  "expected_img = sys.argv[3]",
  "wait_ms = int(sys.argv[4])",
  "libc = ctypes.CDLL(ctypes.util.find_library('c') or 'libc.so.6', use_errno=True)",
  "SYS_pidfd_open = 434",
  "SYS_pidfd_send_signal = 424",
  "def read_identity(p):",
  "  try:",
  "    with open(f'/proc/{p}/stat', 'r') as f: raw = f.read()",
  "    idx = raw.rfind(')')",
  "    if idx < 0: return ('unknown', '', '')",
  "    fields = raw[idx+1:].strip().split()",
  "    if len(fields) <= 19: return ('unknown', '', '')",
  "    if fields[0] in ('Z', 'X'): return ('exited', '', '')",
  "    ticks = fields[19]",
  "    try: img = os.readlink(f'/proc/{p}/exe')",
  "    except OSError: return ('unknown', '', '')",
  "    if img.endswith(' (deleted)'): img = img[:-10]",
  "    if not img: return ('unknown', '', '')",
  "    return ('ok', f'proc:{ticks}', img)",
  "  except (FileNotFoundError, ProcessLookupError): return ('exited', '', '')",
  "  except OSError: return ('unknown', '', '')",
  "def img_matches(actual, expected):",
  "  if not expected: return True",
  "  if not actual: return False",
  "  if actual.endswith(' (deleted)'): actual = actual[:-10]",
  "  na = os.path.normpath(actual)",
  "  ne = os.path.normpath(expected)",
  "  if len(na) > 1: na = na.rstrip('/')",
  "  if len(ne) > 1: ne = ne.rstrip('/')",
  "  if '/' in expected: return na == ne",
  "  return na == ne or os.path.basename(na) == os.path.basename(ne)",
  "pidfd = -1",
  "try:",
  "  if hasattr(os, 'pidfd_open'):",
  "    pidfd = os.pidfd_open(pid, 0)",
  "  else:",
  "    pidfd = libc.syscall(SYS_pidfd_open, ctypes.c_int(pid), ctypes.c_uint(0))",
  "    if pidfd < 0:",
  "      err = ctypes.get_errno()",
  "      raise OSError(err, os.strerror(err))",
  "except OSError as e:",
  "  if e.errno == errno.ESRCH: print('exited')",
  "  elif e.errno == errno.ENOSYS: print('unverified_alive')",
  "  else: print('access_denied')",
  "  sys.exit(0)",
  "try:",
  "  st, ft, img = read_identity(pid)",
  "  if st == 'exited': print('exited'); sys.exit(0)",
  "  if st == 'unknown': print('unverified_alive'); sys.exit(0)",
  "  if ft != expected_ft or not img_matches(img, expected_img): print('reused'); sys.exit(0)",
  "  rc = libc.syscall(SYS_pidfd_send_signal, ctypes.c_int(pidfd), ctypes.c_int(signal.SIGTERM), ctypes.c_void_p(0), ctypes.c_uint(0))",
  "  if rc < 0:",
  "    err = ctypes.get_errno()",
  "    print('exited' if err == errno.ESRCH else 'access_denied')",
  "    sys.exit(0)",
  "  deadline = time.monotonic() + max(0.0, wait_ms / 1000.0)",
  "  kill_sent = False",
  "  while time.monotonic() < deadline:",
  "    r, _, _ = select.select([pidfd], [], [], 0.05)",
  "    if r: print('terminated'); sys.exit(0)",
  "    if not kill_sent and (deadline - time.monotonic()) <= (wait_ms / 2000.0):",
  "      kill_sent = True",
  "      libc.syscall(SYS_pidfd_send_signal, ctypes.c_int(pidfd), ctypes.c_int(signal.SIGKILL), ctypes.c_void_p(0), ctypes.c_uint(0))",
  "  r, _, _ = select.select([pidfd], [], [], 0)",
  "  print('terminated' if r else 'timeout')",
  "finally:",
  "  os.close(pidfd)",
].join("\n");

async function terminatePosixLinuxPidfd(
  target: VerifiedProcessTarget,
  waitMs: number,
): Promise<VerifiedTerminationStatus> {
  return new Promise((resolve) => {
    const child = NodeChildProcess.spawn(
      "python3",
      [
        "-c",
        LINUX_PIDFD_TERMINATE_PY,
        String(target.pid),
        target.creationFileTime,
        target.imagePath ?? "",
        String(Math.max(0, waitMs)),
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    let stdout = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      resolve("timeout");
    }, waitMs + 2000);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.once("error", () => {
      clearTimeout(timer);
      resolve("unverified_alive");
    });
    child.once("exit", () => {
      clearTimeout(timer);
      const out = stdout.trim().split(/\r?\n/).at(-1)?.trim();
      if (
        out === "exited" ||
        out === "terminated" ||
        out === "timeout" ||
        out === "reused" ||
        out === "access_denied" ||
        out === "unverified_alive"
      ) {
        resolve(out);
      } else {
        resolve("unverified_alive");
      }
    });
  });
}

function classifyPosixIdentityAgainstTarget(
  target: VerifiedProcessTarget,
  read: ReturnType<typeof readPosixProcessIdentitySync>,
): "alive_match" | "exited" | "reused" | "unknown" {
  if (read.state === "exited") return "exited";
  if (read.state === "unknown") return "unknown";
  if (
    !compareCreationFileTime(read.creationFileTime, target.creationFileTime) ||
    (target.imagePath && !posixImageMatches(read.imagePath, target.imagePath))
  ) {
    return "reused";
  }
  return "alive_match";
}

/**
 * Single-handle / kernel-bound verified termination (`exited | terminated | timeout | reused | access_denied | unverified_alive`).
 * On POSIX, waits briefly for cooperative exit, then uses Linux `pidfd_open` + `pidfd_send_signal` (never bare `process.kill(pid)`).
 */
export async function terminateVerifiedProcesses(
  targets: ReadonlyArray<VerifiedProcessTarget>,
  options?: {
    readonly waitMs?: number;
    readonly platform?: NodeJS.Platform;
    readonly rootDir?: string;
    readonly cooperativeWaitMs?: number;
    readonly posixBoundProcessTerminator?: PosixBoundProcessTerminator;
    readonly posixIdentityReader?: (pid: number) => ReturnType<typeof readPosixProcessIdentitySync>;
  },
): Promise<ReadonlyArray<VerifiedTerminationOutcome>> {
  if (targets.length === 0) return [];
  const waitMs = options?.waitMs ?? 3000;
  const platform = options?.platform ?? currentPlatform();

  if (platform === "win32") {
    const payload = JSON.stringify(
      targets.map((t) => ({
        pid: t.pid,
        creationFileTime: t.creationFileTime,
        imagePath: t.imagePath ?? "",
      })),
    );
    const body = `
$items = ConvertFrom-Json -InputObject $env:COBYTE_TARGETS
$waitMs = [int]$env:COBYTE_WAIT_MS
$out = @()
foreach ($item in $items) {
  $status = [CoByteTunnelControlWin32]::TerminateVerified([int]$item.pid, [string]$item.creationFileTime, [string]$item.imagePath, $waitMs)
  $out += [ordered]@{ pid = [int]$item.pid; creationFileTime = [string]$item.creationFileTime; imagePath = [string]$item.imagePath; status = $status }
}
[Console]::WriteLine((ConvertTo-Json -InputObject @($out) -Compress))
`;
    const res = await runWindowsWin32HelperWithType(
      body,
      { COBYTE_TARGETS: payload, COBYTE_WAIT_MS: String(waitMs) },
      Math.max(15_000, targets.length * (waitMs + 2000)),
    );
    try {
      const lines = res.stdout.trim().split(/\r?\n/);
      const lastLine = lines[lines.length - 1] ?? "[]";
      const parsed = JSON.parse(lastLine) as
        | VerifiedTerminationOutcome
        | VerifiedTerminationOutcome[];
      return Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      return targets.map((t) => ({
        pid: t.pid,
        creationFileTime: t.creationFileTime,
        imagePath: t.imagePath ?? null,
        status: "access_denied",
      }));
    }
  }

  // POSIX: Step 1 — wait briefly for cooperative supervisor exit after `paused: true` was committed.
  const identityReader = options?.posixIdentityReader ?? readPosixProcessIdentitySync;
  const resolvedStatuses = new Map<number, VerifiedTerminationStatus>();
  const validTargets: Array<{ readonly index: number; readonly target: VerifiedProcessTarget }> =
    [];
  for (let i = 0; i < targets.length; i += 1) {
    const target = targets[i]!;
    if (!Number.isInteger(target.pid) || target.pid <= 0 || !target.creationFileTime.trim()) {
      resolvedStatuses.set(i, "access_denied");
    } else {
      validTargets.push({ index: i, target });
    }
  }

  const coopBudgetMs = options?.cooperativeWaitMs ?? Math.min(800, waitMs);
  const coopDeadline = Date.now() + Math.max(0, coopBudgetMs);
  while (validTargets.length > 0) {
    let anyStillPending = false;
    for (const { index, target } of validTargets) {
      if (resolvedStatuses.has(index)) continue;
      const cls = classifyPosixIdentityAgainstTarget(target, identityReader(target.pid));
      if (cls === "exited" || cls === "reused") {
        resolvedStatuses.set(index, cls);
      } else {
        anyStillPending = true;
      }
    }
    const lockHeld = options?.rootDir
      ? await probeSupervisorLifetimeLock(options.rootDir, platform)
      : false;
    if (!anyStillPending && !lockHeld) {
      break;
    }
    if (Date.now() >= coopDeadline) {
      break;
    }
    await sleepMs(50);
  }

  // Step 2 — for any target still alive, use ONLY a kernel-bound terminator (pidfd on Linux or injected test seam).
  // Never send an unbound process.kill(pid) across a PID-reuse race window.
  const canUseLinuxPidfd =
    !options?.posixBoundProcessTerminator &&
    platform === "linux" &&
    NodeFS.existsSync("/proc") &&
    detectPosixFlockProvider("python3") === "python3";

  const outcomes: VerifiedTerminationOutcome[] = [];
  for (let i = 0; i < targets.length; i += 1) {
    const target = targets[i]!;
    const already = resolvedStatuses.get(i);
    if (already !== undefined) {
      outcomes.push({
        pid: target.pid,
        creationFileTime: target.creationFileTime,
        imagePath: target.imagePath ?? null,
        status: already,
      });
      continue;
    }

    if (options?.posixBoundProcessTerminator) {
      const status = await options.posixBoundProcessTerminator(target, waitMs);
      outcomes.push({
        pid: target.pid,
        creationFileTime: target.creationFileTime,
        imagePath: target.imagePath ?? null,
        status,
      });
      continue;
    }

    if (canUseLinuxPidfd) {
      const status = await terminatePosixLinuxPidfd(target, waitMs);
      outcomes.push({
        pid: target.pid,
        creationFileTime: target.creationFileTime,
        imagePath: target.imagePath ?? null,
        status,
      });
      continue;
    }

    // No kernel handle/pidfd binding available on this POSIX platform after cooperative stop window:
    // re-check once and fail closed as unverified_alive (preserving paused:true and identity records).
    const finalCls = classifyPosixIdentityAgainstTarget(target, identityReader(target.pid));
    const finalStatus: VerifiedTerminationStatus =
      finalCls === "exited" || finalCls === "reused" ? finalCls : "unverified_alive";
    outcomes.push({
      pid: target.pid,
      creationFileTime: target.creationFileTime,
      imagePath: target.imagePath ?? null,
      status: finalStatus,
    });
  }
  return outcomes;
}
