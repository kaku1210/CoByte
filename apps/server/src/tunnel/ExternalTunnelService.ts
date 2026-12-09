// Node fs/child_process/os/path and Web fetch/timers are used by the standalone
// OS process manager, GitHub release downloader, and HTTP health prober.
// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalTimers:off globalDate:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTls from "node:tls";

import {
  DEFAULT_EXTERNAL_TUNNEL_SETTINGS,
  ExternalTunnelOperationError,
  type ExternalTunnelActionInput,
  type ExternalTunnelAlert,
  type ExternalTunnelAlertCode,
  type ExternalTunnelBundleExportInput,
  type ExternalTunnelBundleExportResult,
  type ExternalTunnelBundleImportInput,
  type ExternalTunnelCandidate,
  type ExternalTunnelCandidateKind,
  type ExternalTunnelHealthState,
  type ExternalTunnelInstallEvent,
  type ExternalTunnelInstallInput,
  type ExternalTunnelInstalledTool,
  type ExternalTunnelMode,
  type ExternalTunnelScanEvent,
  type ExternalTunnelScanInput,
  type ExternalTunnelSettings,
  type ExternalTunnelStatus,
  type ExternalTunnelToolName,
} from "@cobyte/contracts";
import * as HostProcess from "@cobyte/shared/HostProcess";
import {
  DEFAULT_TUNNEL_SUPERVISOR_STATE,
  EMPTY_RUNTIME_CHILDREN_RECORD,
  TUNNEL_ALIVE_LOCK_FILENAME,
  TUNNEL_CONTROL_LOCK_FILENAME,
  TUNNEL_LEGACY_SUPERVISOR_STATE_FILENAME,
  TUNNEL_META_FILENAME,
  TUNNEL_RUNTIME_CHILDREN_FILENAME,
  TUNNEL_SUPERVISOR_INITIALIZED_FILENAME,
  TUNNEL_SUPERVISOR_STATE_FILENAME,
  computeTunnelConfigFingerprint,
  downgradeCobyteToLegacyT3HealthUrl,
  encodePowerShellSingleQuotedLiteral,
  fsyncParentDirPosix,
  generatePosixLauncherScript,
  generateWindowsLauncherScript,
  isEnvironmentHealthUrl,
  isJsonMediaType,
  isLegacyT3EnvironmentHealthUrl,
  normalizeProcessImagePath,
  normalizeTunnelPath,
  probeSupervisorLifetimeLock,
  readProcessIdentity,
  readRuntimeChildren,
  readSupervisorState,
  terminateVerifiedProcesses,
  upgradeLegacyTunnelHealthUrl,
  validateEnvironmentHealthPayload,
  validateTunnelSshTarget,
  verifyProcessIdentity,
  withTunnelControlLock,
  writeRuntimeChildrenAtomic,
  writeSupervisorStateAtomic,
  type ProcessIdentityInfo,
  type TunnelRuntimeChildRecord,
  type TunnelRuntimeChildrenRecord,
  type VerifiedProcessTarget,
  type VerifiedTerminationOutcome,
} from "@cobyte/shared/externalTunnelLauncher";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";

const isExternalTunnelOperationError = Schema.is(ExternalTunnelOperationError);

interface PersistedRuntimeState {
  readonly pid: number | null;
  readonly creationFileTime: string | null;
  readonly imagePath: string | null;
  readonly startedAt: string | null;
  readonly entryPath: string;
  readonly logPath: string;
}

interface PortableTunnelBundle {
  readonly version: 1;
  readonly targetHostName: string;
  readonly serverAddress?: string;
  readonly sni?: string;
  readonly hy2Auth?: string;
  readonly frpToken?: string;
  readonly remotePort: number;
  readonly localPort?: number;
  readonly sshTarget?: string;
  readonly healthUrl?: string;
  readonly mode?: ExternalTunnelMode;
}

interface MonitorRuntimeState {
  readonly status: ExternalTunnelStatus;
  readonly consecutiveHealthFailures: number;
  readonly autoHealAttempts: number;
  readonly nextAutoHealAtMs: number;
  readonly acknowledgedAlertId: string | null;
  readonly acknowledgedCodeCooldown: {
    readonly code: ExternalTunnelAlertCode;
    readonly untilMs: number;
  } | null;
  readonly lastObservedAlertCode: ExternalTunnelAlertCode | null;
  readonly pid: number | null;
  readonly creationFileTime: string | null;
  readonly imagePath: string | null;
  readonly startedAt: string | null;
}

export interface ExternalTunnelProcessController {
  readonly probeLifetimeLock: (rootDir: string, platform: NodeJS.Platform) => Promise<boolean>;
  readonly readIdentity: (
    pid: number,
    platform: NodeJS.Platform,
  ) => Promise<ProcessIdentityInfo | null>;
  readonly verifyIdentity: (
    target: VerifiedProcessTarget,
    platform: NodeJS.Platform,
  ) => Promise<boolean>;
  readonly terminateVerified: (
    targets: ReadonlyArray<VerifiedProcessTarget>,
    options?: {
      readonly waitMs?: number;
      readonly platform?: NodeJS.Platform;
      readonly rootDir?: string;
    },
  ) => Promise<ReadonlyArray<VerifiedTerminationOutcome>>;
}

export interface ExternalTunnelServiceOptions {
  readonly scheduledTaskRegistrar?: (input: {
    readonly installDir: string;
    readonly entryPath: string;
  }) => Promise<void>;
  readonly stopTimeoutMs?: number;
  readonly monitorInitialDelayMs?: number;
  readonly monitorPollIntervalMs?: number;
  readonly homeDir?: string;
  readonly expectedEnvironmentId?: string | null;
  readonly nowMs?: () => number;
  readonly maxAutoHealAttempts?: number;
  readonly baseAutoHealCooldownMs?: number;
  readonly acknowledgedAlertCooldownMs?: number;
  readonly processController?: Partial<ExternalTunnelProcessController>;
}

const DEFAULT_PROCESS_CONTROLLER: ExternalTunnelProcessController = {
  probeLifetimeLock: probeSupervisorLifetimeLock,
  readIdentity: readProcessIdentity,
  verifyIdentity: verifyProcessIdentity,
  terminateVerified: terminateVerifiedProcesses,
};

async function defaultWindowsScheduledTaskRegistrar(input: {
  readonly installDir: string;
  readonly entryPath: string;
}): Promise<void> {
  const psEntryPath = encodePowerShellSingleQuotedLiteral(input.entryPath);
  const script = `
$ErrorActionPreference = 'Stop'
$entryPath = ${psEntryPath}
$taskArg = '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $entryPath + '"'
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $taskArg
$triggerLogon = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$triggerRep = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
Register-ScheduledTask -TaskName 'CoByteExternalTunnel' -Action $action -Trigger @($triggerLogon, $triggerRep) -Settings $settings -Force | Out-Null
`;
  await execSimple("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], 15_000);
}

export class ExternalTunnelService extends Context.Service<
  ExternalTunnelService,
  {
    readonly getStatus: Effect.Effect<ExternalTunnelStatus, ExternalTunnelOperationError>;
    readonly subscribe: Effect.Effect<{
      readonly initial: ExternalTunnelStatus;
      readonly changes: Stream.Stream<ExternalTunnelStatus>;
    }>;
    readonly action: (
      input: ExternalTunnelActionInput,
    ) => Effect.Effect<ExternalTunnelStatus, ExternalTunnelOperationError>;
    readonly scan: (
      input: ExternalTunnelScanInput,
    ) => Stream.Stream<ExternalTunnelScanEvent, ExternalTunnelOperationError>;
    readonly install: (
      input: ExternalTunnelInstallInput,
    ) => Stream.Stream<ExternalTunnelInstallEvent, ExternalTunnelOperationError>;
    readonly exportBundle: (
      input: ExternalTunnelBundleExportInput,
    ) => Effect.Effect<ExternalTunnelBundleExportResult, ExternalTunnelOperationError>;
    readonly importBundle: (
      input: ExternalTunnelBundleImportInput,
    ) => Stream.Stream<ExternalTunnelInstallEvent, ExternalTunnelOperationError>;
  }
>()("cobyte/tunnel/ExternalTunnelService") {}

const HYSTERIA_DEFAULT_VERSION = "2.14.0";
const FRP_DEFAULT_VERSION = "0.72.0";
const MAX_SCAN_DIRS = 4000;
const MAX_SCAN_CANDIDATES = 60;
const SCAN_YIELD_EVERY_DIRS = 25;
const HEALTH_TIMEOUT_MS = 15_000;
const LOCAL_SOCKS5_CONNECT_TIMEOUT_MS = 2_000;
const MAX_HEALTH_RESPONSE_BYTES = 1024 * 1024;
const UNHEALTHY_CONSECUTIVE_FAILURES = 3;
const ACKNOWLEDGED_ALERT_COOLDOWN_MS = 60 * 60_000;
const RECENT_LOG_LINES = 80;

const SKIP_SCAN_DIR_NAMES = new Set([
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  ".t3",
  ".t3-plus",
  ".bytedock",
  "windows",
  "system32",
  "winsxs",
  "$recycle.bin",
  "system volume information",
  "perflogs",
  "recovery",
  ".cache",
  "caches",
  "temp",
  "tmp",
  "dist",
  "build",
  "target",
  "__pycache__",
  ".venv",
  "venv",
  ".pnpm-store",
  ".npm",
]);

const FORBIDDEN_LEGACY_DIR_NAMES = [".t3", ".t3-plus", ".bytedock"] as const;

function expandUserPath(inputPath: string, homeDir: string = NodeOS.homedir()): string {
  const trimmed = inputPath.trim();
  if (!trimmed) return "";
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return NodePath.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

function defaultTunnelDir(homeDir: string = NodeOS.homedir()): string {
  return NodePath.join(homeDir, ".cobyte", "tunnel");
}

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
      if (parent === cursor) {
        return resolved;
      }
      trailing.push(NodePath.basename(cursor));
      cursor = parent;
    }
  }
}

function isWithinNormalizedRoot(candidateNorm: string, rootNorm: string): boolean {
  if (!candidateNorm || !rootNorm) return false;
  if (candidateNorm === rootNorm) return true;
  const sep = NodePath.sep.toLowerCase();
  const prefix = rootNorm.endsWith(sep) ? rootNorm : `${rootNorm}${sep}`;
  return candidateNorm.startsWith(prefix);
}

function isLexicallyInsideLegacyRoot(expandedPath: string, homeDir: string): boolean {
  const lexicalNorm = normalizeTunnelPath(NodePath.resolve(expandedPath));
  const resolvedHome = NodePath.resolve(homeDir);
  for (const name of FORBIDDEN_LEGACY_DIR_NAMES) {
    const legacyNorm = normalizeTunnelPath(NodePath.join(resolvedHome, name));
    if (isWithinNormalizedRoot(lexicalNorm, legacyNorm)) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true if `candidatePath` (lexically FIRST, BEFORE calling realpathSync, or via realpath
 * of its longest existing prefix) resolves inside `<homeDir>/{.t3, .t3-plus, .bytedock}`.
 */
function isForbiddenLegacyPath(candidatePath: string, homeDir: string = NodeOS.homedir()): boolean {
  const expanded = expandUserPath(candidatePath, homeDir);
  if (!expanded) return false;

  // 1) Lexical-first check BEFORE calling realpathSync so we never even realpath inside a legacy root.
  if (isLexicallyInsideLegacyRoot(expanded, homeDir)) {
    return true;
  }

  const homeBases = new Set<string>([NodePath.resolve(homeDir)]);
  try {
    homeBases.add(NodeFS.realpathSync(homeDir));
  } catch {
    // homeDir may not exist in synthetic tests
  }

  const legacyRootsNorm = new Set<string>();
  for (const base of homeBases) {
    for (const name of FORBIDDEN_LEGACY_DIR_NAMES) {
      const legacyDir = NodePath.join(base, name);
      legacyRootsNorm.add(normalizeTunnelPath(legacyDir));
      try {
        legacyRootsNorm.add(normalizeTunnelPath(NodeFS.realpathSync(legacyDir)));
      } catch {
        // legacy dir may not exist
      }
    }
  }

  const realNorm = normalizeTunnelPath(resolveLongestExistingRealpath(expanded));
  for (const legacyNorm of legacyRootsNorm) {
    if (isWithinNormalizedRoot(realNorm, legacyNorm)) {
      return true;
    }
  }
  return false;
}

function makeLegacyPathError(field: string, value: string): ExternalTunnelOperationError {
  return new ExternalTunnelOperationError({
    code: "legacy_path_forbidden",
    message: `Refusing to access legacy directory or reparse point (${field}: ${value}). CoByte must never read or mutate ~/.t3, ~/.t3-plus, or ~/.bytedock directly; use Legacy Importer instead.`,
  });
}

function isSymbolicLinkOrJunction(targetPath: string): boolean {
  try {
    return NodeFS.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function isMacOsSystemTopLevelSymlink(cursor: string): boolean {
  // oxlint-disable-next-line cobyte/no-global-process-runtime -- pure platform check matching NodeFS.lstatSync behavior
  if (NodeOS.platform() !== "darwin") return false;
  return cursor === "/var" || cursor === "/tmp" || cursor === "/etc";
}

/**
 * Checks that `targetPath` is lexically outside legacy roots, walks EVERY existing path segment
 * from filesystem root (`/`, `C:\`, `D:\`) down to `targetPath` via `lstatSync` (both inside and
 * outside `homeDir`), rejects any symlink/junction reparse point, and verifies `realpathSync`
 * does not enter a legacy root.
 */
function assertSafePathNoSymlinkChain(targetPath: string, homeDir: string, field: string): void {
  const expanded = expandUserPath(targetPath, homeDir);
  if (!expanded) return;
  if (isLexicallyInsideLegacyRoot(expanded, homeDir)) {
    throw makeLegacyPathError(field, targetPath);
  }
  const resolvedTarget = NodePath.resolve(expanded);
  const parsedRoot = NodePath.parse(resolvedTarget).root;
  const tail = resolvedTarget.slice(parsedRoot.length);
  const segments = tail.split(/[\\/]+/).filter((s) => s.length > 0 && s !== ".");
  let cursor = parsedRoot;
  for (const seg of segments) {
    cursor = NodePath.join(cursor, seg);
    try {
      const st = NodeFS.lstatSync(cursor);
      if (st.isSymbolicLink() && !isMacOsSystemTopLevelSymlink(cursor)) {
        throw makeLegacyPathError(field, cursor);
      }
    } catch (error) {
      if (isExternalTunnelOperationError(error)) throw error;
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        break;
      }
      throw error;
    }
  }
  if (isForbiddenLegacyPath(resolvedTarget, homeDir)) {
    throw makeLegacyPathError(field, targetPath);
  }
}

/**
 * Enforces lexical-first legacy check AND walks every existing segment from `rootDir` down to
 * `targetPath` via `lstatSync`, rejecting any intermediate dir or target file symlink/junction
 * as well as any `realpathSync` escape from `rootDir` or into `<homeDir>/{.t3,.t3-plus,.bytedock}`.
 */
function assertSafeTunnelSubpath(
  rootDir: string,
  targetPath: string,
  homeDir: string,
  field: string,
): void {
  assertSafePathNoSymlinkChain(rootDir, homeDir, field);
  assertSafePathNoSymlinkChain(targetPath, homeDir, field);
  const resolvedRoot = NodePath.resolve(expandUserPath(rootDir, homeDir));
  const resolvedTarget = NodePath.resolve(expandUserPath(targetPath, homeDir));
  if (isSymbolicLinkOrJunction(resolvedRoot)) {
    throw makeLegacyPathError(field, resolvedRoot);
  }
  if (
    !isWithinNormalizedRoot(normalizeTunnelPath(resolvedTarget), normalizeTunnelPath(resolvedRoot))
  ) {
    throw makeLegacyPathError(field, resolvedTarget);
  }
  const rel = NodePath.relative(resolvedRoot, resolvedTarget);
  const segments = rel.split(/[\\/]+/).filter((s) => s.length > 0 && s !== ".");
  let cursor = resolvedRoot;
  for (const segment of segments) {
    cursor = NodePath.join(cursor, segment);
    try {
      const st = NodeFS.lstatSync(cursor);
      if (st.isSymbolicLink()) {
        throw makeLegacyPathError(field, cursor);
      }
    } catch (error) {
      if (isExternalTunnelOperationError(error)) throw error;
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        throw error;
      }
      break;
    }
  }
  const realRoot = normalizeTunnelPath(resolveLongestExistingRealpath(resolvedRoot));
  const realTarget = normalizeTunnelPath(resolveLongestExistingRealpath(resolvedTarget));
  if (!isWithinNormalizedRoot(realTarget, realRoot)) {
    throw makeLegacyPathError(field, resolvedTarget);
  }
}

function assertSafeTunnelWorkspace(rootDir: string, homeDir: string, field: string): void {
  const subpaths = [
    rootDir,
    NodePath.join(rootDir, "bin"),
    NodePath.join(rootDir, "config"),
    NodePath.join(rootDir, "logs"),
    NodePath.join(rootDir, "config", "hysteria.yaml"),
    NodePath.join(rootDir, "config", "frpc.toml"),
    NodePath.join(rootDir, TUNNEL_META_FILENAME),
    NodePath.join(rootDir, `${TUNNEL_META_FILENAME}.tmp`),
    NodePath.join(rootDir, TUNNEL_CONTROL_LOCK_FILENAME),
    NodePath.join(rootDir, TUNNEL_SUPERVISOR_STATE_FILENAME),
    NodePath.join(rootDir, `${TUNNEL_SUPERVISOR_STATE_FILENAME}.tmp`),
    NodePath.join(rootDir, TUNNEL_LEGACY_SUPERVISOR_STATE_FILENAME),
    NodePath.join(rootDir, `${TUNNEL_LEGACY_SUPERVISOR_STATE_FILENAME}.tmp`),
    NodePath.join(rootDir, TUNNEL_RUNTIME_CHILDREN_FILENAME),
    NodePath.join(rootDir, `${TUNNEL_RUNTIME_CHILDREN_FILENAME}.tmp`),
    NodePath.join(rootDir, TUNNEL_SUPERVISOR_INITIALIZED_FILENAME),
    NodePath.join(rootDir, `${TUNNEL_SUPERVISOR_INITIALIZED_FILENAME}.tmp`),
    NodePath.join(rootDir, TUNNEL_ALIVE_LOCK_FILENAME),
    NodePath.join(rootDir, "cobyte-tunnel.ps1"),
    NodePath.join(rootDir, "cobyte-tunnel.cmd"),
    NodePath.join(rootDir, "cobyte-tunnel.sh"),
    NodePath.join(rootDir, "logs", "cobyte-tunnel.log"),
    NodePath.join(rootDir, "logs", "t3-tunnel.log"),
    NodePath.join(rootDir, "logs", "hysteria.log"),
    NodePath.join(rootDir, "logs", "hysteria.err.log"),
    NodePath.join(rootDir, "logs", "frpc.log"),
    NodePath.join(rootDir, "logs", "frpc.err.log"),
    NodePath.join(rootDir, "logs", "ssh-fwd.log"),
    NodePath.join(rootDir, "logs", "ssh-fwd.err.log"),
  ];
  for (const sub of subpaths) {
    assertSafeTunnelSubpath(rootDir, sub, homeDir, field);
  }
}

function isTunnelWorkspaceSafe(
  rootDir: string,
  homeDir: string,
  extraPaths: ReadonlyArray<string> = [],
): boolean {
  try {
    assertSafeTunnelWorkspace(rootDir, homeDir, "entryPath");
    for (const p of extraPaths) {
      if (!p.trim()) continue;
      const expanded = expandUserPath(p, homeDir);
      if (!expanded) continue;
      if (
        isWithinNormalizedRoot(
          normalizeTunnelPath(NodePath.resolve(expanded)),
          normalizeTunnelPath(NodePath.resolve(rootDir)),
        )
      ) {
        assertSafeTunnelSubpath(rootDir, expanded, homeDir, "logPath");
      } else {
        assertSafePathNoSymlinkChain(expanded, homeDir, "logPath");
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function parseCommandArgs(rawArgs: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escaping = false;

  for (let i = 0; i < rawArgs.length; i += 1) {
    const ch = rawArgs[i]!;
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote === '"') {
      escaping = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    args.push(current);
  }
  return args;
}

function isProcessAlive(pid: number | null): boolean {
  if (pid === null || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

export function classifyTunnelCandidate(filePath: string): {
  readonly kind: ExternalTunnelCandidateKind;
  readonly label: string;
  readonly confidence: "high" | "medium" | "low";
} | null {
  // Normalize Windows separators so Windows paths classify identically on POSIX hosts.
  const rawBase = NodePath.basename(filePath.replaceAll("\\", "/"));
  const base = rawBase.toLowerCase();
  const ext = NodePath.extname(base);
  const isScript = ext === ".ps1" || ext === ".cmd" || ext === ".bat" || ext === ".sh";
  const isExe = ext === ".exe" || ext === "";

  if (
    base === "cobyte-tunnel.ps1" ||
    base === "cobyte-tunnel.cmd" ||
    base === "cobyte-tunnel.sh" ||
    base === "cobyte-tunnel.bat"
  ) {
    return {
      kind: "launcher",
      label: `CoByte Tunnel Launcher (${rawBase})`,
      confidence: "high",
    };
  }
  if (
    base === "t3-tunnel.ps1" ||
    base === "t3-tunnel.cmd" ||
    base === "t3-tunnel.sh" ||
    base === "t3-tunnel.bat"
  ) {
    return {
      kind: "launcher",
      label: `T3 Tunnel Launcher (${rawBase})`,
      confidence: "high",
    };
  }
  if (
    (base === "hysteria.exe" ||
      base === "hysteria" ||
      base === "hysteria2.exe" ||
      base === "hysteria2") &&
    isExe
  ) {
    return {
      kind: "hysteria",
      label: `Hysteria2 Client (${rawBase})`,
      confidence: "high",
    };
  }
  if ((base === "frpc.exe" || base === "frpc") && isExe) {
    return {
      kind: "frpc",
      label: `FRP Client (${rawBase})`,
      confidence: "high",
    };
  }
  if ((base === "cloudflared.exe" || base === "cloudflared") && isExe) {
    return {
      kind: "cloudflared",
      label: `Cloudflared (${rawBase})`,
      confidence: "high",
    };
  }
  if (
    isScript &&
    /cobyte.*tunnel|tunnel.*cobyte|t3.*tunnel|tunnel.*t3|hy2.*tunnel|frp.*tunnel/.test(base)
  ) {
    return {
      kind: "launcher",
      label: `Tunnel Script (${rawBase})`,
      confidence: "high",
    };
  }
  if (isScript && /(autossh|ssh.*tunnel|tunnel.*ssh|vps.*tunnel|reverse.*ssh)/.test(base)) {
    return {
      kind: "ssh_script",
      label: `SSH Tunnel Script (${rawBase})`,
      confidence: "medium",
    };
  }
  if (isScript && /tunnel|frpc|hysteria/.test(base)) {
    return {
      kind: "other",
      label: `External Script (${rawBase})`,
      confidence: "low",
    };
  }
  return null;
}

export interface LogDiagnosis {
  readonly code: ExternalTunnelAlertCode;
  readonly severity: "error" | "warning";
  readonly title: string;
  readonly detail: string;
  readonly hint: string;
}

export function diagnoseTunnelLogs(lines: ReadonlyArray<string>): LogDiagnosis | null {
  if (lines.length === 0) return null;
  // Inspect only the tail window so recovered older logs don't trigger stale alerts
  // if a newer healthy marker appeared after them.
  let startIdx = Math.max(0, lines.length - 40);
  for (let i = lines.length - 1; i >= startIdx; i -= 1) {
    const lower = lines[i]!.toLowerCase();
    if (
      lower.includes("connected to server") ||
      lower.includes("start proxy success") ||
      lower.includes("tunnel healthy") ||
      lower.includes("hy2 connected")
    ) {
      startIdx = i + 1;
      break;
    }
  }
  const relevant = lines.slice(startIdx);
  if (relevant.length === 0) return null;
  const joined = relevant.join("\n");

  if (
    /pua:win32\/frproxy|operation did not complete successfully because the file contains a virus|unwanted software|frpc.*access is denied|access is denied.*frpc|eacces.*frpc|frpc.*拒绝访问|拒绝访问.*frpc|包含病毒|潜在不需要的软件/i.test(
      joined,
    )
  ) {
    return {
      code: "av_blocked",
      severity: "error",
      title: "Tunnel binary blocked by antivirus (Windows Defender)",
      detail: extractLastMatchingLine(
        relevant,
        /pua|virus|unwanted|access is denied|eacces|拒绝访问|包含病毒|潜在不需要的软件/i,
      ),
      hint: "Windows Defender often flags frpc.exe as PUA:Win32/FRProxy and forces a slower SSH-over-Hysteria2 fallback. Allow frpc.exe in Windows Security Protection History or add the tunnel bin folder to Defender exclusions.",
    };
  }

  if (
    /(authentication failed|auth.*failed|invalid.*password|status code 40[134]|failed to connect to server.*quic|tls:.*certificate|x509:|handshake.*timeout|failed to dial.*443|hysteria.*fatal|no recent network activity)/i.test(
      joined,
    )
  ) {
    return {
      code: "hy2_auth_or_handshake",
      severity: "error",
      title: "Hysteria2 connection or authentication failed",
      detail: extractLastMatchingLine(
        relevant,
        /auth|password|40[134]|quic|tls|x509|handshake|443|fatal|failed to connect/i,
      ),
      hint: "If you changed the VPS hy2.service password, port, or TLS domain/certificate, update local config/hysteria.yaml to match and click Restart.",
    };
  }

  if (
    /(token in login doesn't match|authorization failed|login to server failed|connect to server error|dial tcp.*10873|socks5.*connection refused|frpc.*error|proxy.*already exists)/i.test(
      joined,
    )
  ) {
    return {
      code: "frp_auth_or_connect",
      severity: "error",
      title: "FRP tunnel authentication or upstream connection failed",
      detail: extractLastMatchingLine(
        relevant,
        /token|authorization|login to server|connect to server|10873|socks5|already exists|frpc/i,
      ),
      hint: "Verify config/frpc.toml auth.token matches VPS /etc/frp/frps.toml, port is not occupied, and local Hysteria2 socks5 (127.0.0.1:10873) is running.",
    };
  }

  return null;
}

function extractLastMatchingLine(lines: ReadonlyArray<string>, pattern: RegExp): string {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (pattern.test(lines[i]!)) {
      return lines[i]!.trim().slice(0, 320);
    }
  }
  return (lines[lines.length - 1] ?? "").trim().slice(0, 320);
}

async function readRecentLogLines(
  logPath: string,
  maxLines = RECENT_LOG_LINES,
  homeDir: string = NodeOS.homedir(),
): Promise<string[]> {
  const expanded = expandUserPath(logPath, homeDir);
  if (!expanded) return [];
  try {
    assertSafePathNoSymlinkChain(expanded, homeDir, "logPath");
  } catch {
    return [];
  }
  try {
    const stat = await NodeFSP.lstat(expanded);
    if (stat.isSymbolicLink() || !stat.isFile()) return [];
    const readSize = Math.min(stat.size, 64 * 1024);
    const fh = await NodeFSP.open(expanded, "r");
    try {
      const buf = Buffer.alloc(readSize);
      await fh.read(buf, 0, readSize, stat.size - readSize);
      const text = buf.toString("utf8");
      const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
      return lines.slice(-maxLines);
    } finally {
      await fh.close();
    }
  } catch {
    return [];
  }
}

function resolveTunnelRootDir(
  entryPath: string,
  homeDir: string = NodeOS.homedir(),
): string | null {
  const expanded = expandUserPath(entryPath, homeDir);
  if (!expanded) return null;
  const dir = NodePath.dirname(expanded);
  return NodePath.basename(dir).toLowerCase() === "bin" ? NodePath.dirname(dir) : dir;
}

function defaultLogPathForEntry(entryPath: string, homeDir: string = NodeOS.homedir()): string {
  const expanded = expandUserPath(entryPath, homeDir);
  if (!expanded) {
    return NodePath.join(defaultTunnelDir(homeDir), "logs", "cobyte-tunnel.log");
  }
  if (isForbiddenLegacyPath(expanded, homeDir)) {
    return "";
  }
  const base = NodePath.basename(expanded.replaceAll("\\", "/")).toLowerCase();
  const rootDir = resolveTunnelRootDir(expanded, homeDir) ?? NodePath.dirname(expanded);
  const candidateLogsDir = NodePath.join(rootDir, "logs");
  const cobyteLog = NodePath.join(candidateLogsDir, "cobyte-tunnel.log");
  const legacyLog = NodePath.join(candidateLogsDir, "t3-tunnel.log");
  if (base.startsWith("t3-tunnel")) {
    return NodeFS.existsSync(cobyteLog) ? cobyteLog : legacyLog;
  }
  return NodeFS.existsSync(cobyteLog) || !NodeFS.existsSync(legacyLog) ? cobyteLog : legacyLog;
}

function resolveLaunchCommand(
  entryPath: string,
  rawArgs: string,
  platform: NodeJS.Platform,
): { readonly command: string; readonly args: string[] } {
  const parsedArgs = parseCommandArgs(rawArgs);
  const ext = NodePath.extname(entryPath).toLowerCase();
  if (platform === "win32") {
    if (ext === ".ps1") {
      return {
        command: "powershell.exe",
        args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", entryPath, ...parsedArgs],
      };
    }
    if (ext === ".cmd" || ext === ".bat") {
      return {
        command: "cmd.exe",
        args: ["/d", "/c", entryPath, ...parsedArgs],
      };
    }
    return { command: entryPath, args: parsedArgs };
  }
  if (ext === ".sh") {
    return { command: "/bin/sh", args: [entryPath, ...parsedArgs] };
  }
  return { command: entryPath, args: parsedArgs };
}

export interface LocalSocks5Proxy {
  readonly host: string;
  readonly port: number;
}

export interface HealthProbeResult {
  readonly ok: boolean;
  readonly statusCode: number | null;
  readonly latencyMs: number | null;
  readonly errorMessage: string | null;
  readonly errorCode?: "invalid_payload" | "environment_mismatch" | null;
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return (
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "0.0.0.0" ||
    normalized === "::" ||
    /^127(?:\.\d{1,3}){3}$/.test(normalized)
  );
}

/**
 * Extracts a loopback `socks5.listen` endpoint from `config/hysteria.yaml`.
 * Rejects non-loopback hosts so health probes only dial local tunnel proxies.
 */
export function parseHysteriaSocks5Listen(yamlText: string): LocalSocks5Proxy | null {
  const lines = yamlText.split(/\r?\n/);
  let inSocks5Block = false;
  let socks5Indent = 0;

  for (const rawLine of lines) {
    const withoutComment = rawLine.replace(/\s+#.*$/, "");
    if (!withoutComment.trim()) continue;
    const indent = withoutComment.length - withoutComment.trimStart().length;
    const trimmed = withoutComment.trim();

    if (!inSocks5Block) {
      if (indent === 0 && /^socks5\s*:\s*$/.test(trimmed)) {
        inSocks5Block = true;
        socks5Indent = indent;
      }
      continue;
    }

    if (indent <= socks5Indent) {
      inSocks5Block = false;
      continue;
    }

    const listenMatch = /^listen\s*:\s*(.+)$/.exec(trimmed);
    if (!listenMatch) continue;
    const rawValue = listenMatch[1]!.trim().replace(/^["']|["']$/g, "");
    if (!rawValue) return null;

    let rawHost = "";
    let rawPort = "";
    const ipv6Match = /^\[([^\]]+)\]:(\d+)$/.exec(rawValue);
    if (ipv6Match) {
      rawHost = ipv6Match[1]!.trim();
      rawPort = ipv6Match[2]!;
    } else if (rawValue.startsWith(":")) {
      rawHost = "127.0.0.1";
      rawPort = rawValue.slice(1);
    } else {
      const lastColon = rawValue.lastIndexOf(":");
      if (lastColon <= 0) return null;
      rawHost = rawValue.slice(0, lastColon).trim();
      rawPort = rawValue.slice(lastColon + 1).trim();
    }

    if (!/^\d+$/.test(rawPort)) return null;
    const port = Number.parseInt(rawPort, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    if (!isLoopbackHostname(rawHost)) return null;

    const normalizedHost = rawHost.toLowerCase();
    const host =
      normalizedHost === "::1" || normalizedHost === "::"
        ? "::1"
        : normalizedHost === "0.0.0.0" || normalizedHost === "localhost"
          ? "127.0.0.1"
          : rawHost;
    return { host, port };
  }

  return null;
}

function readHysteriaLocalSocks5Proxy(
  tunnelRootDir: string,
  homeDir: string,
): LocalSocks5Proxy | null {
  const hy2Path = NodePath.join(tunnelRootDir, "config", "hysteria.yaml");
  try {
    assertSafeTunnelSubpath(tunnelRootDir, hy2Path, homeDir, "hysteria.yaml");
    const stat = NodeFS.lstatSync(hy2Path);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    return parseHysteriaSocks5Listen(NodeFS.readFileSync(hy2Path, "utf8"));
  } catch {
    return null;
  }
}

function formatFetchErrorMessage(error: unknown, timeoutMs: number): string {
  const msg = error instanceof Error ? error.message : String(error);
  if (msg.includes("aborted")) {
    return `Request timed out after ${timeoutMs}ms`;
  }
  const cause =
    error instanceof Error && typeof error.cause === "object" && error.cause !== null
      ? (error.cause as { readonly code?: unknown; readonly message?: unknown })
      : null;
  const causeCode =
    cause && typeof cause.code === "string" && cause.code.trim().length > 0
      ? cause.code.trim()
      : null;
  if (causeCode && !msg.includes(causeCode)) {
    return `${msg} (${causeCode})`;
  }
  return msg;
}

function evaluateProbeResponse(input: {
  readonly status: number;
  readonly statusText: string;
  readonly contentType: string;
  readonly bodyText: string;
  readonly latencyMs: number;
  readonly requireEnvJson: boolean;
  readonly expectedEnvironmentId?: string | null | undefined;
  readonly isLegacyEndpoint?: boolean | undefined;
}): HealthProbeResult {
  if (input.requireEnvJson) {
    if (input.status < 200 || input.status >= 300) {
      return {
        ok: false,
        statusCode: input.status,
        latencyMs: input.latencyMs,
        errorMessage: `HTTP ${input.status} ${input.statusText}`.trim(),
        errorCode: null,
      };
    }
    if (!isJsonMediaType(input.contentType)) {
      return {
        ok: false,
        statusCode: input.status,
        latencyMs: input.latencyMs,
        errorMessage: `Unexpected content-type for environment health endpoint: ${input.contentType || "missing"}`,
        errorCode: "invalid_payload",
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(input.bodyText) as unknown;
    } catch {
      return {
        ok: false,
        statusCode: input.status,
        latencyMs: input.latencyMs,
        errorMessage: "Environment health endpoint returned invalid JSON",
        errorCode: "invalid_payload",
      };
    }
    const validation = validateEnvironmentHealthPayload(parsed, {
      expectedEnvironmentId: input.expectedEnvironmentId,
      isLegacyEndpoint: input.isLegacyEndpoint,
    });
    return {
      ok: validation.ok,
      statusCode: input.status,
      latencyMs: input.latencyMs,
      errorMessage: validation.ok ? null : validation.reason,
      errorCode: validation.ok ? null : validation.code,
    };
  }

  const ok = input.status >= 200 && input.status < 400;
  return {
    ok,
    statusCode: input.status,
    latencyMs: input.latencyMs,
    errorMessage: ok ? null : `HTTP ${input.status} ${input.statusText}`.trim(),
    errorCode: null,
  };
}

function readExactFromPausedSocket(
  socket: NodeNet.Socket,
  length: number,
  deadlineMs: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) {
      reject(new Error("SOCKS5 handshake timed out"));
      return;
    }

    const chunks: Buffer[] = [];
    let collected = 0;

    const cleanup = () => {
      clearTimeout(timer);
      socket.off("readable", onReadable);
      socket.off("error", onError);
      socket.off("end", onClose);
      socket.off("close", onClose);
    };

    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };

    const onClose = () => {
      cleanup();
      reject(new Error("SOCKS5 proxy closed connection during handshake"));
    };

    const onReadable = () => {
      while (collected < length) {
        const chunk = socket.read(length - collected) as Buffer | null;
        if (chunk === null) break;
        chunks.push(chunk);
        collected += chunk.length;
      }
      if (collected === length) {
        cleanup();
        resolve(chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, length));
      }
    };

    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("SOCKS5 handshake timed out"));
    }, remaining);

    socket.on("readable", onReadable);
    socket.once("error", onError);
    socket.once("end", onClose);
    socket.once("close", onClose);
    onReadable();
  });
}

async function fetchViaLocalSocks5(
  targetUrl: string,
  proxy: LocalSocks5Proxy,
  timeoutMs: number,
): Promise<{
  readonly status: number;
  readonly statusText: string;
  readonly contentType: string;
  readonly bodyText: string;
}> {
  const parsedUrl = new URL(targetUrl);
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error(`Unsupported protocol for SOCKS5 health probe: ${parsedUrl.protocol}`);
  }

  const isHttps = parsedUrl.protocol === "https:";
  const targetHost = parsedUrl.hostname.replace(/^\[|\]$/g, "");
  const targetPort = parsedUrl.port ? Number.parseInt(parsedUrl.port, 10) : isHttps ? 443 : 80;
  const hostBytes = Buffer.from(targetHost, "utf8");
  if (hostBytes.length === 0 || hostBytes.length > 255) {
    throw new Error("Invalid hostname length for SOCKS5 CONNECT");
  }

  const deadlineMs = Date.now() + timeoutMs;
  const connectTimeoutMs = Math.min(LOCAL_SOCKS5_CONNECT_TIMEOUT_MS, timeoutMs);

  const rawSocket = await new Promise<NodeNet.Socket>((resolve, reject) => {
    const sock = NodeNet.createConnection({ host: proxy.host, port: proxy.port });
    sock.pause();
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error("Local SOCKS5 proxy connection timed out"));
    }, connectTimeoutMs);

    const onConnect = () => {
      clearTimeout(timer);
      sock.off("error", onError);
      resolve(sock);
    };
    const onError = (err: Error) => {
      clearTimeout(timer);
      sock.off("connect", onConnect);
      sock.destroy();
      reject(err);
    };
    sock.once("connect", onConnect);
    sock.once("error", onError);
  });

  let tunnelSocket: NodeNet.Socket | NodeTls.TLSSocket = rawSocket;
  try {
    // RFC 1928 greeting: SOCKS5 + 1 auth method (no auth).
    rawSocket.write(Buffer.from([0x05, 0x01, 0x00]));
    const greetingReply = await readExactFromPausedSocket(rawSocket, 2, deadlineMs);
    if (greetingReply[0] !== 0x05 || greetingReply[1] !== 0x00) {
      throw new Error(`SOCKS5 proxy rejected no-auth method (0x${greetingReply[1]?.toString(16)})`);
    }

    // RFC 1928 CONNECT using ATYP 0x03 (remote DNS resolution via tunnel).
    const connectReq = Buffer.alloc(7 + hostBytes.length);
    connectReq[0] = 0x05;
    connectReq[1] = 0x01;
    connectReq[2] = 0x00;
    connectReq[3] = 0x03;
    connectReq[4] = hostBytes.length;
    hostBytes.copy(connectReq, 5);
    connectReq.writeUInt16BE(targetPort, 5 + hostBytes.length);
    rawSocket.write(connectReq);

    const replyHead = await readExactFromPausedSocket(rawSocket, 4, deadlineMs);
    if (replyHead[0] !== 0x05 || replyHead[1] !== 0x00) {
      throw new Error(`SOCKS5 CONNECT failed (reply=0x${replyHead[1]?.toString(16)})`);
    }
    const atyp = replyHead[3];
    if (atyp === 0x01) {
      await readExactFromPausedSocket(rawSocket, 6, deadlineMs);
    } else if (atyp === 0x03) {
      const lenBuf = await readExactFromPausedSocket(rawSocket, 1, deadlineMs);
      await readExactFromPausedSocket(rawSocket, lenBuf[0]! + 2, deadlineMs);
    } else if (atyp === 0x04) {
      await readExactFromPausedSocket(rawSocket, 18, deadlineMs);
    } else {
      throw new Error(`SOCKS5 CONNECT returned unsupported address type 0x${atyp?.toString(16)}`);
    }

    if (isHttps) {
      tunnelSocket = NodeTls.connect({
        socket: rawSocket,
        servername: targetHost,
        rejectUnauthorized: true,
      });
    } else {
      rawSocket.resume();
    }

    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) {
      throw new Error(`Request timed out after ${timeoutMs}ms`);
    }

    return await new Promise((resolve, reject) => {
      const requestModule = isHttps ? NodeHttps : NodeHttp;
      const req = requestModule.request(
        {
          protocol: parsedUrl.protocol,
          hostname: targetHost,
          port: targetPort,
          path: `${parsedUrl.pathname}${parsedUrl.search}`,
          method: "GET",
          agent: false,
          headers: {
            host: parsedUrl.host,
            "cache-control": "no-cache",
            connection: "close",
          },
          createConnection: () => tunnelSocket,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          res.on("data", (chunk: Buffer | string) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            totalBytes += buf.length;
            if (totalBytes > MAX_HEALTH_RESPONSE_BYTES) {
              req.destroy(new Error("Health probe response exceeded size limit"));
              return;
            }
            chunks.push(buf);
          });
          res.once("end", () => {
            clearTimeout(reqTimer);
            const rawCt = res.headers["content-type"];
            const contentType = Array.isArray(rawCt) ? rawCt.join(", ") : (rawCt ?? "");
            resolve({
              status: res.statusCode ?? 0,
              statusText: res.statusMessage ?? "",
              contentType,
              bodyText: Buffer.concat(chunks).toString("utf8"),
            });
          });
          res.once("error", (err) => {
            clearTimeout(reqTimer);
            reject(err);
          });
        },
      );

      const reqTimer = setTimeout(() => {
        req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
      }, remainingMs);

      req.once("error", (err) => {
        clearTimeout(reqTimer);
        reject(err);
      });
      req.end();
    });
  } catch (err) {
    tunnelSocket.destroy();
    rawSocket.destroy();
    throw err;
  }
}

async function probeSingleHealthUrl(
  targetUrl: string,
  requireEnvJson: boolean,
  options?: {
    readonly expectedEnvironmentId?: string | null | undefined;
    readonly isLegacyEndpoint?: boolean | undefined;
    readonly localSocks5Proxy?: LocalSocks5Proxy | null | undefined;
    readonly allowLoopbackProxyTarget?: boolean | undefined;
  },
): Promise<HealthProbeResult> {
  const startedAt = Date.now();
  let shouldTryLocalSocks5 = false;
  if (options?.localSocks5Proxy) {
    try {
      const parsed = new URL(targetUrl);
      const isHttpLike = parsed.protocol === "http:" || parsed.protocol === "https:";
      shouldTryLocalSocks5 =
        isHttpLike &&
        (options.allowLoopbackProxyTarget === true || !isLoopbackHostname(parsed.hostname));
    } catch {
      shouldTryLocalSocks5 = false;
    }
  }

  // Prefer the tunnel's own local SOCKS5 proxy for non-loopback targets so switching
  // system/Clash proxy nodes cannot cause false health-check alerts. Fall back to
  // standard fetch immediately if the local SOCKS5 transport is unreachable.
  if (shouldTryLocalSocks5 && options?.localSocks5Proxy) {
    try {
      const proxied = await fetchViaLocalSocks5(
        targetUrl,
        options.localSocks5Proxy,
        HEALTH_TIMEOUT_MS,
      );
      return evaluateProbeResponse({
        status: proxied.status,
        statusText: proxied.statusText,
        contentType: proxied.contentType,
        bodyText: proxied.bodyText,
        latencyMs: Date.now() - startedAt,
        requireEnvJson,
        expectedEnvironmentId: options.expectedEnvironmentId,
        isLegacyEndpoint: options.isLegacyEndpoint,
      });
    } catch {
      // Local SOCKS5 unavailable or handshake failed; fall through to default fetch.
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  try {
    const response = await fetch(targetUrl, {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
      headers: { "cache-control": "no-cache" },
    });
    const bodyText = requireEnvJson ? await response.text() : "";
    return evaluateProbeResponse({
      status: response.status,
      statusText: response.statusText,
      contentType: response.headers.get("content-type") ?? "",
      bodyText,
      latencyMs: Date.now() - startedAt,
      requireEnvJson,
      expectedEnvironmentId: options?.expectedEnvironmentId,
      isLegacyEndpoint: options?.isLegacyEndpoint,
    });
  } catch (error) {
    return {
      ok: false,
      statusCode: null,
      latencyMs: Date.now() - startedAt,
      errorMessage: formatFetchErrorMessage(error, HEALTH_TIMEOUT_MS),
      errorCode: null,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeHealthUrl(
  url: string,
  options?: {
    readonly allowLegacyEnvironmentFallback?: boolean | undefined;
    readonly expectedEnvironmentId?: string | null | undefined;
    readonly localSocks5Proxy?: LocalSocks5Proxy | null | undefined;
    readonly allowLoopbackProxyTarget?: boolean | undefined;
  },
): Promise<HealthProbeResult> {
  const trimmed = url.trim();
  if (!trimmed) {
    return { ok: false, statusCode: null, latencyMs: null, errorMessage: null, errorCode: null };
  }
  const envEndpoint = isEnvironmentHealthUrl(trimmed);
  const isLegacyInput = isLegacyT3EnvironmentHealthUrl(trimmed);
  const upgraded = upgradeLegacyTunnelHealthUrl(trimmed);
  if (isLegacyInput || (options?.allowLegacyEnvironmentFallback === true && envEndpoint)) {
    const primaryUrl = upgraded;
    const fallbackUrl = isLegacyInput ? trimmed : downgradeCobyteToLegacyT3HealthUrl(primaryUrl);
    const primary = await probeSingleHealthUrl(primaryUrl, true, {
      expectedEnvironmentId: options?.expectedEnvironmentId,
      isLegacyEndpoint: false,
      localSocks5Proxy: options?.localSocks5Proxy,
      allowLoopbackProxyTarget: options?.allowLoopbackProxyTarget,
    });
    if (primary.statusCode !== 404 || !fallbackUrl || fallbackUrl === primaryUrl) {
      return primary;
    }
    return probeSingleHealthUrl(fallbackUrl, true, {
      expectedEnvironmentId: options?.expectedEnvironmentId,
      isLegacyEndpoint: true,
      localSocks5Proxy: options?.localSocks5Proxy,
      allowLoopbackProxyTarget: options?.allowLoopbackProxyTarget,
    });
  }
  return probeSingleHealthUrl(trimmed, envEndpoint, {
    expectedEnvironmentId: options?.expectedEnvironmentId,
    isLegacyEndpoint: isLegacyInput,
    localSocks5Proxy: options?.localSocks5Proxy,
    allowLoopbackProxyTarget: options?.allowLoopbackProxyTarget,
  });
}

function readAllowLegacyFallbackFromMeta(tunnelRootDir: string, homeDir: string): boolean {
  const metaPath = NodePath.join(tunnelRootDir, TUNNEL_META_FILENAME);
  try {
    assertSafeTunnelSubpath(tunnelRootDir, metaPath, homeDir, "tunnel-meta.json");
    if (!NodeFS.existsSync(metaPath)) return false;
    const parsed = JSON.parse(NodeFS.readFileSync(metaPath, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
    return (parsed as Record<string, unknown>).allowLegacyEnvironmentFallback === true;
  } catch {
    return false;
  }
}

function formatIsoFromMs(ms: number): string {
  return new Date(ms).toISOString();
}

function makeAlert(
  prev: ExternalTunnelAlert | null,
  acknowledgedAlertId: string | null,
  diagnosis: LogDiagnosis,
): ExternalTunnelAlert {
  if (prev !== null && prev.code === diagnosis.code) {
    return {
      ...prev,
      severity: diagnosis.severity,
      title: diagnosis.title,
      detail: diagnosis.detail || prev.detail,
      hint: diagnosis.hint,
      acknowledgedAt:
        prev.acknowledgedAt ?? (acknowledgedAlertId === prev.id ? new Date().toISOString() : null),
    };
  }
  const now = new Date().toISOString();
  return {
    id: `${diagnosis.code}:${Date.now()}`,
    severity: diagnosis.severity,
    code: diagnosis.code,
    title: diagnosis.title,
    detail: diagnosis.detail,
    hint: diagnosis.hint,
    detectedAt: now,
    acknowledgedAt: null,
  };
}

function buildHysteriaAssetInfo(
  version: string,
  platform: NodeJS.Platform,
  hostArch: NodeJS.Architecture,
): {
  readonly url: string;
  readonly fileName: string;
  readonly binaryName: string;
  readonly archive: "none";
} {
  const arch = hostArch === "arm64" ? "arm64" : "amd64";
  if (platform === "win32") {
    const fileName = `hysteria-windows-${arch}.exe`;
    return {
      url: `https://github.com/apernet/hysteria/releases/download/app%2Fv${version}/${fileName}`,
      fileName,
      binaryName: "hysteria.exe",
      archive: "none",
    };
  }
  if (platform === "darwin") {
    const fileName = `hysteria-darwin-${arch}`;
    return {
      url: `https://github.com/apernet/hysteria/releases/download/app%2Fv${version}/${fileName}`,
      fileName,
      binaryName: "hysteria",
      archive: "none",
    };
  }
  const fileName = `hysteria-linux-${arch}`;
  return {
    url: `https://github.com/apernet/hysteria/releases/download/app%2Fv${version}/${fileName}`,
    fileName,
    binaryName: "hysteria",
    archive: "none",
  };
}

function buildFrpcAssetInfo(
  version: string,
  platform: NodeJS.Platform,
  hostArch: NodeJS.Architecture,
): {
  readonly url: string;
  readonly fileName: string;
  readonly binaryName: string;
  readonly archive: "zip" | "targz";
} {
  const arch = hostArch === "arm64" ? "arm64" : "amd64";
  if (platform === "win32") {
    const fileName = `frp_${version}_windows_${arch}.zip`;
    return {
      url: `https://github.com/fatedier/frp/releases/download/v${version}/${fileName}`,
      fileName,
      binaryName: "frpc.exe",
      archive: "zip",
    };
  }
  const osName = platform === "darwin" ? "darwin" : "linux";
  const fileName = `frp_${version}_${osName}_${arch}.tar.gz`;
  return {
    url: `https://github.com/fatedier/frp/releases/download/v${version}/${fileName}`,
    fileName,
    binaryName: "frpc",
    archive: "targz",
  };
}

async function downloadFileWithProgress(
  url: string,
  destPath: string,
  installDir: string,
  homeDir: string,
  onProgress: (loadedBytes: number, totalBytes: number | null) => void,
): Promise<void> {
  // Guard BOTH destPath and legacy/static `.downloading` + unique temp path root-to-leaf BEFORE fetch/open!
  const parentDir = NodePath.dirname(destPath);
  assertSafeTunnelSubpath(installDir, parentDir, homeDir, "installDir");
  assertSafeTunnelSubpath(installDir, destPath, homeDir, "installDir");
  assertSafeTunnelSubpath(installDir, `${destPath}.downloading`, homeDir, "installDir");
  const nonce = NodeCrypto.randomBytes(6).toString("hex");
  const tempPath = `${destPath}.downloading-${process.pid}-${nonce}`;
  assertSafeTunnelSubpath(installDir, tempPath, homeDir, "installDir");

  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok || response.body === null) {
    throw new Error(`Download failed (${response.status} ${response.statusText}) for ${url}`);
  }
  const contentLengthHeader = response.headers.get("content-length");
  const totalBytes =
    contentLengthHeader !== null && /^\d+$/.test(contentLengthHeader)
      ? Number.parseInt(contentLengthHeader, 10)
      : null;

  assertSafeTunnelSubpath(installDir, parentDir, homeDir, "installDir");
  await NodeFSP.mkdir(parentDir, { recursive: true });
  assertSafeTunnelSubpath(installDir, destPath, homeDir, "installDir");
  assertSafeTunnelSubpath(installDir, `${destPath}.downloading`, homeDir, "installDir");
  assertSafeTunnelSubpath(installDir, tempPath, homeDir, "installDir");

  const fd = NodeFS.openSync(
    tempPath,
    NodeFS.constants.O_CREAT | NodeFS.constants.O_EXCL | NodeFS.constants.O_WRONLY,
    0o600,
  );
  let fdClosed = false;
  const closeFdOnce = () => {
    if (fdClosed) return;
    fdClosed = true;
    NodeFS.closeSync(fd);
  };

  let loaded = 0;
  let lastReportAt = 0;
  const reader = response.body.getReader();

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      let written = 0;
      while (written < chunk.byteLength) {
        written += NodeFS.writeSync(fd, chunk, written, chunk.byteLength - written);
      }
      loaded += chunk.byteLength;
      const now = Date.now();
      if (now - lastReportAt >= 120) {
        lastReportAt = now;
        onProgress(loaded, totalBytes);
      }
    }
    NodeFS.fsyncSync(fd);
    closeFdOnce();
    onProgress(loaded, totalBytes);
    assertSafeTunnelSubpath(installDir, destPath, homeDir, "installDir");
    assertSafeTunnelSubpath(installDir, tempPath, homeDir, "installDir");
    NodeFS.renameSync(tempPath, destPath);
    fsyncParentDirPosix(destPath);
  } catch (err) {
    try {
      await reader.cancel().catch(() => {});
    } catch {
      // ignore reader cancel error
    }
    try {
      closeFdOnce();
    } catch {
      // ignore close error on failure path
    }
    await NodeFSP.rm(tempPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function extractFrpcBinary(
  archivePath: string,
  archiveType: "zip" | "targz",
  installDir: string,
  binDir: string,
  binaryName: string,
  platform: NodeJS.Platform,
  homeDir: string,
): Promise<string> {
  const tmpExtractDir = NodePath.join(binDir, `_extract_${Date.now()}`);
  const targetPath = NodePath.join(binDir, binaryName);
  assertSafeTunnelSubpath(installDir, tmpExtractDir, homeDir, "installDir");
  assertSafeTunnelSubpath(installDir, targetPath, homeDir, "installDir");
  await NodeFSP.mkdir(tmpExtractDir, { recursive: true });
  try {
    if (archiveType === "zip") {
      await execSimple("powershell.exe", [
        "-NoProfile",
        "-Command",
        `Expand-Archive -Path '${archivePath.replace(/'/g, "''")}' -DestinationPath '${tmpExtractDir.replace(/'/g, "''")}' -Force`,
      ]);
    } else {
      await execSimple("tar", ["-xzf", archivePath, "-C", tmpExtractDir]);
    }
    const found = await findFileRecursive(tmpExtractDir, binaryName);
    if (!found) {
      throw new Error(`Could not find ${binaryName} inside ${archivePath}`);
    }
    assertSafeTunnelSubpath(installDir, found, homeDir, "installDir");
    assertSafeTunnelSubpath(installDir, targetPath, homeDir, "installDir");
    await NodeFSP.copyFile(found, targetPath);
    if (platform !== "win32") {
      await NodeFSP.chmod(targetPath, 0o755);
    }
    return targetPath;
  } finally {
    await NodeFSP.rm(tmpExtractDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function findFileRecursive(rootDir: string, targetName: string): Promise<string | null> {
  const entries = await NodeFSP.readdir(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = NodePath.join(rootDir, entry.name);
    if (entry.isFile() && entry.name.toLowerCase() === targetName.toLowerCase()) {
      return full;
    }
    if (entry.isDirectory()) {
      const nested = await findFileRecursive(full, targetName);
      if (nested) return nested;
    }
  }
  return null;
}

function execSimple(
  command: string,
  args: string[],
  timeoutMs = 30_000,
): Promise<{
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(command, args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      reject(new Error(`Command timed out: ${command}`));
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function hasExpectedExecutableMagic(
  header: Buffer,
  bytesRead: number,
  platform: NodeJS.Platform,
): boolean {
  if (platform === "win32") {
    return bytesRead >= 2 && header[0] === 0x4d && header[1] === 0x5a; // MZ
  }
  if (platform === "linux") {
    return (
      bytesRead >= 4 &&
      header[0] === 0x7f &&
      header[1] === 0x45 &&
      header[2] === 0x4c &&
      header[3] === 0x46
    ); // \x7fELF
  }
  if (platform === "darwin") {
    if (bytesRead < 4) return false;
    const magic = header.readUInt32BE(0);
    return (
      magic === 0xfeedface ||
      magic === 0xcefaedfe ||
      magic === 0xfeedfacf ||
      magic === 0xcffaedfe ||
      magic === 0xcafebabe ||
      magic === 0xbebafeca
    );
  }
  return bytesRead >= 2;
}

/**
 * Non-executing binary inspection for `runInstall`: opens read-only (`O_RDONLY`), verifies first 4
 * executable magic bytes, and surfaces AV quarantine read failures without ever spawning the binary.
 */
async function inspectInstalledBinaryReadOnly(
  binaryPath: string,
  knownVersion: string | null,
  platform: NodeJS.Platform,
): Promise<{
  readonly version: string | null;
  readonly blockedByAv: boolean;
  readonly note?: string;
}> {
  let fh: NodeFSP.FileHandle | null = null;
  try {
    fh = await NodeFSP.open(binaryPath, NodeFS.constants.O_RDONLY);
    const header = Buffer.alloc(4);
    const { bytesRead } = await fh.read(header, 0, 4, 0);
    if (!hasExpectedExecutableMagic(header, bytesRead, platform)) {
      return {
        version: knownVersion,
        blockedByAv: false,
        note: "Binary header does not match expected platform executable magic bytes.",
      };
    }
    return {
      version: knownVersion,
      blockedByAv: false,
    };
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    const message = err?.message ?? String(error);
    const isAv =
      err?.code === "EACCES" ||
      err?.code === "EPERM" ||
      err?.code === "EBUSY" ||
      /access is denied|virus|unwanted|pua|拒绝访问|包含病毒|潜在不需要的软件/i.test(message);
    return {
      version: null,
      blockedByAv: isAv,
      note: isAv
        ? "Blocked by antivirus / Windows Defender (e.g. PUA:Win32/FRProxy). Launcher will automatically fall back to SSH over Hysteria2 unless you add an exclusion."
        : message,
    };
  } finally {
    if (fh !== null) {
      await fh.close().catch(() => {});
    }
  }
}

function buildHysteriaYaml(options: {
  readonly serverAddress: string;
  readonly sni: string;
  readonly hy2Auth: string;
}): string {
  const server = options.serverAddress.includes(":")
    ? options.serverAddress
    : `${options.serverAddress}:443`;
  return `server: ${server}
auth: ${options.hy2Auth}

tls:
  sni: ${options.sni}

bandwidth:
  up: 100 mbps
  down: 500 mbps

socks5:
  listen: 127.0.0.1:10873

tcpForwarding:
  - listen: 127.0.0.1:10222
    remote: 127.0.0.1:22
`;
}

function buildFrpcToml(options: {
  readonly frpToken: string;
  readonly remotePort: number;
  readonly localPort: number;
  readonly proxyName: string;
}): string {
  return `serverAddr = "127.0.0.1"
serverPort = 7000

auth.method = "token"
auth.token = "${options.frpToken}"

transport.proxyURL = "socks5://127.0.0.1:10873"
transport.tls.enable = true
transport.poolCount = 4
transport.heartbeatInterval = 15
transport.heartbeatTimeout = 45
transport.tcpMux = true
transport.tcpMuxKeepaliveInterval = 20

loginFailExit = false

[[proxies]]
name = "${options.proxyName}"
type = "tcp"
localIP = "127.0.0.1"
localPort = ${options.localPort}
remotePort = ${options.remotePort}
`;
}

function buildCaddySnippet(domain: string, remotePort: number): string {
  return `${domain} {
\treverse_proxy 127.0.0.1:${remotePort} {
\t\tflush_interval -1
\t\thealth_uri /.well-known/cobyte/environment
\t\thealth_interval 30s
\t\thealth_timeout 8s
\t\thealth_fails 3
\t\thealth_passes 1
\t\ttransport http {
\t\t\tdial_timeout 3s
\t\t\tresponse_header_timeout 9s
\t\t}
\t}
}`;
}

function parseSimpleConfigValue(text: string, regex: RegExp): string | undefined {
  const match = text.match(regex);
  return match?.[1]?.trim();
}

type TunnelStartSource = "manual" | "install_autostart" | "auto_heal";

const make = Effect.fn("ExternalTunnelService.make")(function* (
  serviceOptions?: ExternalTunnelServiceOptions,
) {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const hostPlatform = yield* HostProcess.Platform;
  const hostArch = yield* HostProcess.Architecture;
  const pubsub = yield* PubSub.unbounded<ExternalTunnelStatus>();
  const lifecycleGate = yield* Semaphore.make(1);

  const stopTimeoutMs = serviceOptions?.stopTimeoutMs ?? 3000;
  const monitorInitialDelayMs = serviceOptions?.monitorInitialDelayMs ?? 6000;
  const monitorPollIntervalMs = serviceOptions?.monitorPollIntervalMs;
  const maxAutoHealAttempts = Math.max(1, serviceOptions?.maxAutoHealAttempts ?? 5);
  const baseAutoHealCooldownMs = Math.max(0, serviceOptions?.baseAutoHealCooldownMs ?? 5_000);
  const acknowledgedAlertCooldownMs = Math.max(
    0,
    serviceOptions?.acknowledgedAlertCooldownMs ?? ACKNOWLEDGED_ALERT_COOLDOWN_MS,
  );
  const homeDir = serviceOptions?.homeDir ?? NodeOS.homedir();
  const currentNowMs = serviceOptions?.nowMs
    ? Effect.sync(serviceOptions.nowMs)
    : Clock.currentTimeMillis;

  const expectedEnvironmentId = yield* Effect.gen(function* () {
    if (serviceOptions?.expectedEnvironmentId === null) {
      return null;
    }
    if (
      typeof serviceOptions?.expectedEnvironmentId === "string" &&
      serviceOptions.expectedEnvironmentId.trim().length > 0
    ) {
      return serviceOptions.expectedEnvironmentId.trim();
    }
    const serverEnvOpt = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
    if (Option.isSome(serverEnvOpt)) {
      const id = yield* serverEnvOpt.value.getEnvironmentId.pipe(Effect.orElseSucceed(() => ""));
      if (id.trim().length > 0) return id.trim();
    }
    const serverIdentityOpt = yield* Effect.serviceOption(
      ServerEnvironment.ServerEnvironmentIdentity,
    );
    if (Option.isSome(serverIdentityOpt)) {
      const id = yield* serverIdentityOpt.value.getEnvironmentId.pipe(
        Effect.orElseSucceed(() => ""),
      );
      if (id.trim().length > 0) return id.trim();
    }
    return yield* Effect.sync(() => {
      try {
        assertSafePathNoSymlinkChain(serverConfig.environmentIdPath, homeDir, "environmentIdPath");
        if (NodeFS.existsSync(serverConfig.environmentIdPath)) {
          const raw = NodeFS.readFileSync(serverConfig.environmentIdPath, "utf8").trim();
          if (raw.length > 0) return raw;
        }
      } catch {
        // Ignore missing, symlinked, or unreadable environment-id file.
      }
      return null;
    });
  });

  const scheduledTaskRegistrar =
    serviceOptions?.scheduledTaskRegistrar ?? defaultWindowsScheduledTaskRegistrar;
  const processController: ExternalTunnelProcessController = {
    probeLifetimeLock:
      serviceOptions?.processController?.probeLifetimeLock ??
      DEFAULT_PROCESS_CONTROLLER.probeLifetimeLock,
    readIdentity:
      serviceOptions?.processController?.readIdentity ?? DEFAULT_PROCESS_CONTROLLER.readIdentity,
    verifyIdentity:
      serviceOptions?.processController?.verifyIdentity ??
      DEFAULT_PROCESS_CONTROLLER.verifyIdentity,
    terminateVerified:
      serviceOptions?.processController?.terminateVerified ??
      DEFAULT_PROCESS_CONTROLLER.terminateVerified,
  };

  const stateFilePath = NodePath.join(serverConfig.baseDir, "external-tunnel-state.json");

  const assertSafePersistedStatePath = (targetPath: string): void => {
    assertSafePathNoSymlinkChain(serverConfig.baseDir, homeDir, "external-tunnel-state.json");
    assertSafePathNoSymlinkChain(targetPath, homeDir, "external-tunnel-state.json");
    assertSafeTunnelSubpath(
      serverConfig.baseDir,
      targetPath,
      homeDir,
      "external-tunnel-state.json",
    );
  };

  const loadPersistedRuntime = (): PersistedRuntimeState => {
    try {
      assertSafePersistedStatePath(stateFilePath);
      const raw = NodeFS.readFileSync(stateFilePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedRuntimeState>;
      return {
        pid: typeof parsed.pid === "number" ? parsed.pid : null,
        creationFileTime:
          typeof parsed.creationFileTime === "string" && parsed.creationFileTime.length > 0
            ? parsed.creationFileTime
            : null,
        imagePath:
          typeof parsed.imagePath === "string" && parsed.imagePath.length > 0
            ? parsed.imagePath
            : null,
        startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : null,
        entryPath: typeof parsed.entryPath === "string" ? parsed.entryPath : "",
        logPath: typeof parsed.logPath === "string" ? parsed.logPath : "",
      };
    } catch {
      return {
        pid: null,
        creationFileTime: null,
        imagePath: null,
        startedAt: null,
        entryPath: "",
        logPath: "",
      };
    }
  };

  const savePersistedRuntime = (next: PersistedRuntimeState): void => {
    let tmpPath: string | null = null;
    try {
      assertSafePersistedStatePath(stateFilePath);
      const stateDir = NodePath.dirname(stateFilePath);
      NodeFS.mkdirSync(stateDir, { recursive: true });
      const nonce = NodeCrypto.randomBytes(6).toString("hex");
      tmpPath = `${stateFilePath}.tmp.${process.pid}.${nonce}`;
      assertSafePersistedStatePath(tmpPath);
      const payload = JSON.stringify(next, null, 2);
      const fd = NodeFS.openSync(
        tmpPath,
        NodeFS.constants.O_CREAT | NodeFS.constants.O_EXCL | NodeFS.constants.O_WRONLY,
        0o600,
      );
      try {
        NodeFS.writeSync(fd, payload, 0, "utf8");
        NodeFS.fsyncSync(fd);
      } finally {
        NodeFS.closeSync(fd);
      }
      assertSafePersistedStatePath(stateFilePath);
      NodeFS.renameSync(tmpPath, stateFilePath);
      tmpPath = null;
      fsyncParentDirPosix(stateFilePath, hostPlatform);
    } catch {
      if (tmpPath !== null) {
        try {
          NodeFS.unlinkSync(tmpPath);
        } catch {
          // ignore temp cleanup failure
        }
      }
      // Best-effort persistence; never fail tunnel operations on state file write error.
    }
  };

  const legacyPathError = (field: string, value: string) => makeLegacyPathError(field, value);

  const initialSettings = yield* serverSettings.getSettings.pipe(
    Effect.map((s) => s.externalTunnel),
    Effect.orElseSucceed(() => DEFAULT_EXTERNAL_TUNNEL_SETTINGS),
  );
  const initialRootDirCandidate = resolveTunnelRootDir(initialSettings.entryPath, homeDir);
  const initialLegacyBlocked =
    isForbiddenLegacyPath(initialSettings.entryPath, homeDir) ||
    isForbiddenLegacyPath(initialSettings.logPath, homeDir) ||
    (initialRootDirCandidate !== null &&
      !isTunnelWorkspaceSafe(initialRootDirCandidate, homeDir, [
        initialSettings.entryPath,
        initialSettings.logPath,
      ]));
  const persisted = loadPersistedRuntime();
  const initialPid =
    !initialLegacyBlocked &&
    persisted.pid !== null &&
    persisted.creationFileTime !== null &&
    isProcessAlive(persisted.pid)
      ? persisted.pid
      : null;
  const initialRootDir = initialLegacyBlocked ? null : initialRootDirCandidate;
  const initialSupState = initialRootDir !== null ? readSupervisorState(initialRootDir) : null;

  const initialStatus: ExternalTunnelStatus = {
    configured:
      initialSettings.entryPath.trim().length > 0 || initialSettings.healthUrl.trim().length > 0,
    running: initialPid !== null,
    pid: initialPid,
    startedAt: initialPid !== null ? persisted.startedAt : null,
    entryPath: initialSettings.entryPath,
    healthUrl: initialSettings.healthUrl,
    logPath: initialLegacyBlocked
      ? initialSettings.logPath
      : initialSettings.logPath ||
        (initialSettings.entryPath
          ? defaultLogPathForEntry(initialSettings.entryPath, homeDir)
          : ""),
    healthState: "unknown",
    healthLatencyMs: null,
    healthStatusCode: null,
    lastCheckedAt: null,
    alert: null,
    recentLogs: [],
    autoStartPaused: initialLegacyBlocked
      ? true
      : initialSupState !== null
        ? initialSupState.state.paused || initialSupState.stateCorrupted
        : false,
  };

  const stateRef = yield* Ref.make<MonitorRuntimeState>({
    status: initialStatus,
    consecutiveHealthFailures: 0,
    autoHealAttempts: 0,
    nextAutoHealAtMs: 0,
    acknowledgedAlertId: null,
    acknowledgedCodeCooldown: null,
    lastObservedAlertCode: null,
    pid: initialPid,
    creationFileTime: initialPid !== null ? persisted.creationFileTime : null,
    imagePath: initialPid !== null ? persisted.imagePath : null,
    startedAt: initialPid !== null ? persisted.startedAt : null,
  });

  const publishStatus = (status: ExternalTunnelStatus) =>
    PubSub.publish(pubsub, status).pipe(Effect.as(status));

  const readTunnelSettings = serverSettings.getSettings.pipe(
    Effect.map((s) => s.externalTunnel),
    Effect.orElseSucceed(() => DEFAULT_EXTERNAL_TUNNEL_SETTINGS),
  );

  const reconcileSupervisorConfigFingerprintLocked = (
    tunnelRootDir: string,
    rawArgs: string,
  ): ReturnType<typeof readSupervisorState> => {
    const latest = readSupervisorState(tunnelRootDir);
    if (latest.stateCorrupted) return latest;
    const currentFp = computeTunnelConfigFingerprint(tunnelRootDir, { rawArgs });
    if (latest.state.configFingerprint !== "" && latest.state.configFingerprint !== currentFp) {
      const resetState = {
        ...latest.state,
        consecutiveFailures: 0,
        nextRetryAtMs: 0,
        consecutiveAuthFailures: 0,
        circuitOpenReason: null,
        configFingerprint: currentFp,
      };
      writeSupervisorStateAtomic(tunnelRootDir, resetState);
      return {
        ...latest,
        state: resetState,
      };
    }
    return latest;
  };

  const inspectLiveSupervisor = async (
    tunnelRootDir: string | null,
    fallback: {
      readonly pid: number | null;
      readonly creationFileTime: string | null;
      readonly imagePath: string | null;
    },
  ): Promise<{ readonly alive: boolean; readonly pid: number | null }> => {
    if (tunnelRootDir && NodeFS.existsSync(tunnelRootDir)) {
      const runtime = readRuntimeChildren(tunnelRootDir);
      let checkedSupervisorTarget: {
        readonly pid: number;
        readonly creationFileTime: string;
        readonly imagePath: string | null;
      } | null = null;
      if (
        !runtime.corrupted &&
        runtime.record.supervisorPid !== null &&
        runtime.record.supervisorCreationFileTime !== null
      ) {
        checkedSupervisorTarget = {
          pid: runtime.record.supervisorPid,
          creationFileTime: runtime.record.supervisorCreationFileTime,
          imagePath: runtime.record.supervisorImagePath ?? null,
        };
        const verified = await processController.verifyIdentity(
          checkedSupervisorTarget,
          hostPlatform,
        );
        if (verified) {
          return { alive: true, pid: runtime.record.supervisorPid };
        }
      }
      const lockHeld = await processController.probeLifetimeLock(tunnelRootDir, hostPlatform);
      if (lockHeld) {
        const pid = runtime.record.supervisorPid ?? fallback.pid;
        return { alive: true, pid };
      }
      if (
        fallback.pid !== null &&
        fallback.creationFileTime !== null &&
        checkedSupervisorTarget !== null &&
        fallback.pid === checkedSupervisorTarget.pid &&
        fallback.creationFileTime === checkedSupervisorTarget.creationFileTime &&
        (fallback.imagePath ?? null) === checkedSupervisorTarget.imagePath
      ) {
        return { alive: false, pid: null };
      }
    }
    if (fallback.pid !== null && fallback.creationFileTime !== null) {
      const verified = await processController.verifyIdentity(
        {
          pid: fallback.pid,
          creationFileTime: fallback.creationFileTime,
          imagePath: fallback.imagePath,
        },
        hostPlatform,
      );
      if (verified) {
        return { alive: true, pid: fallback.pid };
      }
    }
    return { alive: false, pid: null };
  };

  const refreshStatus = Effect.fn("ExternalTunnelService.refreshStatus")(function* (options?: {
    readonly runHealthProbe?: boolean;
  }) {
    const settings = yield* readTunnelSettings;
    const current = yield* Ref.get(stateRef);
    const entryPath = settings.entryPath.trim();
    const healthUrl = settings.healthUrl.trim();
    const configured = entryPath.length > 0 || healthUrl.length > 0;
    const nowMs = yield* currentNowMs;

    // Hard boundary: NEVER read or write inside ~/.t3, ~/.t3-plus, ~/.bytedock, or any symlink/junction subpath.
    const legacyEntryBlocked = isForbiddenLegacyPath(entryPath, homeDir);
    const legacyLogBlocked = isForbiddenLegacyPath(settings.logPath, homeDir);
    const tunnelRootDir = legacyEntryBlocked ? null : resolveTunnelRootDir(entryPath, homeDir);
    const effectiveLogCandidate =
      settings.logPath.trim() ||
      (!legacyEntryBlocked && entryPath ? defaultLogPathForEntry(entryPath, homeDir) : "");
    const subpathBlocked = yield* Effect.sync(() => {
      try {
        if (!legacyEntryBlocked && entryPath) {
          assertSafePathNoSymlinkChain(entryPath, homeDir, "entryPath");
        }
        if (!legacyLogBlocked && effectiveLogCandidate) {
          assertSafePathNoSymlinkChain(effectiveLogCandidate, homeDir, "logPath");
        }
        if (tunnelRootDir !== null) {
          assertSafeTunnelWorkspace(tunnelRootDir, homeDir, "entryPath");
          if (entryPath) {
            assertSafeTunnelSubpath(tunnelRootDir, entryPath, homeDir, "entryPath");
          }
          if (
            effectiveLogCandidate &&
            isWithinNormalizedRoot(
              normalizeTunnelPath(NodePath.resolve(expandUserPath(effectiveLogCandidate, homeDir))),
              normalizeTunnelPath(NodePath.resolve(tunnelRootDir)),
            )
          ) {
            assertSafeTunnelSubpath(tunnelRootDir, effectiveLogCandidate, homeDir, "logPath");
          }
        }
        return false;
      } catch {
        return true;
      }
    });
    if (legacyEntryBlocked || legacyLogBlocked || subpathBlocked) {
      const blockedAlert = settings.alertOnFailure
        ? makeAlert(current.status.alert, current.acknowledgedAlertId, {
            code: "config_missing",
            severity: "error",
            title: "Legacy tunnel path is forbidden",
            detail: `Configured tunnel path or subpath resolves to a symlink/junction or legacy profile (~/.t3, ~/.t3-plus, or ~/.bytedock): ${legacyEntryBlocked || subpathBlocked ? entryPath : settings.logPath}`,
            hint: "Migrate your tunnel configuration into ~/.cobyte/tunnel using Legacy Importer or One-Click Install.",
          })
        : null;
      const blockedStatus: ExternalTunnelStatus = {
        configured,
        running: false,
        pid: null,
        startedAt: null,
        entryPath,
        healthUrl,
        logPath: settings.logPath.trim(),
        healthState: "unknown",
        healthLatencyMs: null,
        healthStatusCode: null,
        lastCheckedAt: current.status.lastCheckedAt,
        alert: blockedAlert,
        recentLogs: [],
        autoStartPaused: true,
      };
      yield* Ref.set(stateRef, {
        ...current,
        status: blockedStatus,
        pid: null,
        creationFileTime: null,
        imagePath: null,
        startedAt: null,
        lastObservedAlertCode: blockedAlert?.code ?? null,
      });
      return yield* publishStatus(blockedStatus);
    }

    const effectiveLogPath =
      settings.logPath.trim() || (entryPath ? defaultLogPathForEntry(entryPath, homeDir) : "");

    const wasRunning = current.status.running || current.pid !== null;
    const liveCheck = yield* Effect.promise(() =>
      inspectLiveSupervisor(tunnelRootDir, {
        pid: current.pid,
        creationFileTime: current.creationFileTime,
        imagePath: current.imagePath,
      }),
    );
    const alive = liveCheck.alive;
    const pid = liveCheck.pid;
    const startedAt = alive ? current.startedAt : null;

    if (wasRunning && !alive) {
      savePersistedRuntime({
        pid: null,
        creationFileTime: null,
        imagePath: null,
        startedAt: null,
        entryPath,
        logPath: effectiveLogPath,
      });
    }

    let supervisorRead =
      tunnelRootDir && NodeFS.existsSync(tunnelRootDir) ? readSupervisorState(tunnelRootDir) : null;
    if (
      tunnelRootDir !== null &&
      supervisorRead !== null &&
      !supervisorRead.stateCorrupted &&
      supervisorRead.fromLegacyStateFile
    ) {
      const migrated = yield* Effect.promise(() =>
        withTunnelControlLock(
          tunnelRootDir,
          () => {
            const latest = readSupervisorState(tunnelRootDir);
            if (!latest.stateCorrupted && latest.fromLegacyStateFile) {
              writeSupervisorStateAtomic(tunnelRootDir, latest.state);
              return readSupervisorState(tunnelRootDir);
            }
            return latest;
          },
          { platform: hostPlatform, createDirIfMissing: false },
        ).catch(() => supervisorRead),
      );
      if (migrated) supervisorRead = migrated;
    }
    if (
      tunnelRootDir !== null &&
      supervisorRead !== null &&
      !supervisorRead.stateCorrupted &&
      supervisorRead.state.configFingerprint !== ""
    ) {
      const expectedFp = computeTunnelConfigFingerprint(tunnelRootDir, { rawArgs: settings.args });
      if (supervisorRead.state.configFingerprint !== expectedFp) {
        const updated = yield* Effect.promise(() =>
          withTunnelControlLock(
            tunnelRootDir,
            () => reconcileSupervisorConfigFingerprintLocked(tunnelRootDir, settings.args),
            { platform: hostPlatform },
          ).catch(() => supervisorRead),
        );
        if (updated) supervisorRead = updated;
      }
    }
    const autoStartPaused =
      supervisorRead !== null
        ? supervisorRead.state.paused || supervisorRead.stateCorrupted
        : false;

    const recentLogs = yield* Effect.promise(() =>
      readRecentLogLines(effectiveLogPath, RECENT_LOG_LINES, homeDir),
    );
    const logDiagnosis = diagnoseTunnelLogs(recentLogs);

    let healthState: ExternalTunnelHealthState = current.status.healthState;
    let healthLatencyMs = current.status.healthLatencyMs;
    let healthStatusCode = current.status.healthStatusCode;
    let lastCheckedAt = current.status.lastCheckedAt;
    let consecutiveHealthFailures = current.consecutiveHealthFailures;
    let healthErrorMessage: string | null = null;
    let healthErrorCode: "invalid_payload" | "environment_mismatch" | null = null;
    let freshProbeHealthy = false;

    if (healthUrl.length > 0 && (options?.runHealthProbe ?? true)) {
      const hasTunnelRoot = tunnelRootDir !== null && NodeFS.existsSync(tunnelRootDir);
      const allowLegacyFallback =
        settings.allowLegacyHealthFallback ||
        (hasTunnelRoot ? readAllowLegacyFallbackFromMeta(tunnelRootDir, homeDir) : false);
      const localSocks5Proxy = hasTunnelRoot
        ? readHysteriaLocalSocks5Proxy(tunnelRootDir, homeDir)
        : null;
      const probe = yield* Effect.promise(() =>
        probeHealthUrl(healthUrl, {
          allowLegacyEnvironmentFallback: allowLegacyFallback,
          expectedEnvironmentId,
          localSocks5Proxy,
        }),
      );
      healthLatencyMs = probe.latencyMs;
      healthStatusCode = probe.statusCode;
      lastCheckedAt = formatIsoFromMs(yield* currentNowMs);
      if (probe.ok) {
        healthState = "healthy";
        consecutiveHealthFailures = 0;
        freshProbeHealthy = true;
      } else if (probe.errorCode === "environment_mismatch") {
        // Foreign environment answered 200 on healthUrl: always mark unhealthy and propagate mismatch!
        consecutiveHealthFailures += 1;
        healthErrorMessage = probe.errorMessage;
        healthErrorCode = "environment_mismatch";
        healthState = "unhealthy";
      } else if (autoStartPaused && !alive) {
        // After an intentional stop/pause, an offline health endpoint is expected:
        // show Stopped + Auto-start paused instead of raising a spurious health_check_failed error.
        healthState = "unknown";
        consecutiveHealthFailures = 0;
        healthErrorMessage = null;
      } else {
        consecutiveHealthFailures += 1;
        healthErrorMessage = probe.errorMessage;
        healthErrorCode = probe.errorCode ?? null;
        healthState =
          consecutiveHealthFailures >= UNHEALTHY_CONSECUTIVE_FAILURES || (wasRunning && !alive)
            ? "unhealthy"
            : "degraded";
      }
    } else if (healthUrl.length === 0) {
      healthState = alive ? "healthy" : "unknown";
      healthLatencyMs = null;
      healthStatusCode = null;
    }

    // Reset persisted failure/auth counters ONLY when a FRESH health probe ran in THIS refreshStatus call and succeeded.
    if (
      freshProbeHealthy &&
      tunnelRootDir !== null &&
      supervisorRead !== null &&
      !supervisorRead.stateCorrupted &&
      (supervisorRead.state.consecutiveFailures > 0 ||
        supervisorRead.state.consecutiveAuthFailures > 0 ||
        supervisorRead.state.nextRetryAtMs > 0 ||
        supervisorRead.state.circuitOpenReason !== null)
    ) {
      yield* Effect.promise(() =>
        withTunnelControlLock(
          tunnelRootDir,
          () => {
            const latest = readSupervisorState(tunnelRootDir);
            if (latest.stateCorrupted) return;
            writeSupervisorStateAtomic(tunnelRootDir, {
              ...latest.state,
              consecutiveFailures: 0,
              consecutiveAuthFailures: 0,
              nextRetryAtMs: 0,
              circuitOpenReason: null,
            });
          },
          { platform: hostPlatform },
        ).catch(() => {}),
      );
    }

    let nextAlert: ExternalTunnelAlert | null =
      current.status.alert?.code === "config_missing" ? null : current.status.alert;
    if (!settings.alertOnFailure) {
      nextAlert = null;
    } else if (supervisorRead?.stateCorrupted) {
      nextAlert = makeAlert(current.status.alert, current.acknowledgedAlertId, {
        code: "config_missing",
        severity: "error",
        title: "External tunnel supervisor state corrupted",
        detail:
          supervisorRead.errorMessage ??
          "Persisted .supervisor.json failed validation; auto-start failed closed.",
        hint: "Click Start or Restart after verifying no conflicting tunnel process is running to reset supervisor state.",
      });
    } else if (healthErrorCode === "environment_mismatch") {
      nextAlert = makeAlert(current.status.alert, current.acknowledgedAlertId, {
        code: "health_check_failed",
        severity: "error",
        title: "External tunnel environment mismatch (environment_mismatch)",
        detail:
          healthErrorMessage ??
          `Health probe to ${healthUrl} returned a foreign environment (environment_mismatch).`,
        hint: "Verify the tunnel remote port and reverse proxy route to this CoByte server instance.",
      });
    } else if (autoStartPaused && !alive && healthState === "unknown") {
      if (nextAlert?.code === "health_check_failed" || nextAlert?.code === "process_exited") {
        nextAlert = null;
      }
    } else if (logDiagnosis !== null && healthState !== "healthy") {
      nextAlert = makeAlert(current.status.alert, current.acknowledgedAlertId, logDiagnosis);
    } else if (wasRunning && !alive && settings.enabled && !autoStartPaused) {
      nextAlert = makeAlert(current.status.alert, current.acknowledgedAlertId, {
        code: "process_exited",
        severity: "error",
        title: "External tunnel process exited unexpectedly",
        detail:
          recentLogs[recentLogs.length - 1] ??
          `Managed process (PID ${current.pid}) stopped unexpectedly.`,
        hint: "Check the recent tunnel logs below, verify VPS credentials/ports, or click Restart.",
      });
    } else if (healthUrl.length > 0 && healthState === "unhealthy") {
      nextAlert = makeAlert(current.status.alert, current.acknowledgedAlertId, {
        code: logDiagnosis?.code ?? "health_check_failed",
        severity: "error",
        title: logDiagnosis?.title ?? "External tunnel health check failed",
        detail:
          logDiagnosis?.detail ??
          `Health probe to ${healthUrl} failed (${healthErrorMessage ?? "unreachable"}).`,
        hint:
          logDiagnosis?.hint ??
          "Verify the tunnel is running, VPS hy2/frps/Caddy services are up, and your hy2 password or port has not changed.",
      });
    } else if (healthState === "healthy") {
      nextAlert = null;
    }

    const activeCooldown =
      current.acknowledgedCodeCooldown !== null && nowMs < current.acknowledgedCodeCooldown.untilMs
        ? current.acknowledgedCodeCooldown
        : null;
    if (
      nextAlert !== null &&
      nextAlert.acknowledgedAt === null &&
      activeCooldown !== null &&
      activeCooldown.code === nextAlert.code
    ) {
      nextAlert = {
        ...nextAlert,
        acknowledgedAt: formatIsoFromMs(nowMs),
      };
    }

    const nextStatus: ExternalTunnelStatus = {
      configured,
      running: alive,
      pid,
      startedAt,
      entryPath,
      healthUrl,
      logPath: effectiveLogPath,
      healthState,
      healthLatencyMs,
      healthStatusCode,
      lastCheckedAt,
      alert: nextAlert,
      recentLogs,
      autoStartPaused,
    };

    yield* Ref.update(stateRef, (latest) => ({
      ...latest,
      status: nextStatus,
      consecutiveHealthFailures,
      autoHealAttempts: freshProbeHealthy ? 0 : latest.autoHealAttempts,
      nextAutoHealAtMs: freshProbeHealthy ? 0 : latest.nextAutoHealAtMs,
      acknowledgedAlertId:
        nextAlert === null
          ? null
          : nextAlert.acknowledgedAt !== null
            ? nextAlert.id
            : latest.acknowledgedAlertId,
      acknowledgedCodeCooldown: activeCooldown,
      lastObservedAlertCode: nextAlert?.code ?? null,
      pid,
      creationFileTime: alive ? latest.creationFileTime : null,
      imagePath: alive ? latest.imagePath : null,
      startedAt,
    }));

    return yield* publishStatus(nextStatus);
  });

  const startTunnelUnlocked = Effect.fn("ExternalTunnelService.startTunnelUnlocked")(function* (
    source: TunnelStartSource,
  ) {
    const settings = yield* readTunnelSettings;
    const entryPath = expandUserPath(settings.entryPath, homeDir);
    if (!entryPath) {
      return yield* new ExternalTunnelOperationError({
        code: "config_missing",
        message: "Configure an external tunnel entry path first (or run One-Click Install).",
      });
    }
    const tunnelRootDir = resolveTunnelRootDir(entryPath, homeDir);
    const startPathError = yield* Effect.sync(() => {
      try {
        assertSafePathNoSymlinkChain(entryPath, homeDir, "entryPath");
        if (settings.logPath.trim()) {
          assertSafePathNoSymlinkChain(settings.logPath, homeDir, "logPath");
        }
        if (tunnelRootDir !== null) {
          assertSafeTunnelWorkspace(tunnelRootDir, homeDir, "entryPath");
          assertSafeTunnelSubpath(tunnelRootDir, entryPath, homeDir, "entryPath");
        }
        return null;
      } catch (err) {
        return isExternalTunnelOperationError(err)
          ? err
          : legacyPathError("entryPath", settings.entryPath);
      }
    });
    if (startPathError !== null) {
      return yield* startPathError;
    }

    const exists = yield* Effect.promise(() =>
      NodeFSP.lstat(entryPath)
        .then((s) => !s.isSymbolicLink() && s.isFile())
        .catch(() => false),
    );
    if (!exists) {
      return yield* new ExternalTunnelOperationError({
        code: "config_missing",
        message: `Tunnel entry file not found: ${entryPath}`,
      });
    }
    const nowMs = yield* currentNowMs;
    const current = yield* Ref.get(stateRef);
    const isManualStart = source === "manual" || source === "install_autostart";
    if (isManualStart) {
      yield* Ref.update(stateRef, (s) => ({
        ...s,
        autoHealAttempts: 0,
        nextAutoHealAtMs: 0,
      }));
    }

    if (tunnelRootDir !== null) {
      const gateDecision = yield* Effect.tryPromise({
        try: () =>
          withTunnelControlLock(
            tunnelRootDir,
            async () => {
              const lockHeld = await processController.probeLifetimeLock(
                tunnelRootDir,
                hostPlatform,
              );
              const runtimeRead = readRuntimeChildren(tunnelRootDir);
              let verifiedSupervisorAlive = false;
              if (
                !runtimeRead.corrupted &&
                runtimeRead.record.supervisorPid !== null &&
                runtimeRead.record.supervisorCreationFileTime !== null
              ) {
                verifiedSupervisorAlive = await processController.verifyIdentity(
                  {
                    pid: runtimeRead.record.supervisorPid,
                    creationFileTime: runtimeRead.record.supervisorCreationFileTime,
                    imagePath: runtimeRead.record.supervisorImagePath ?? null,
                  },
                  hostPlatform,
                );
              }
              const supervisorRead = reconcileSupervisorConfigFingerprintLocked(
                tunnelRootDir,
                settings.args,
              );

              if (lockHeld || verifiedSupervisorAlive) {
                if (
                  isManualStart &&
                  !supervisorRead.stateCorrupted &&
                  supervisorRead.state.paused
                ) {
                  writeSupervisorStateAtomic(tunnelRootDir, {
                    ...supervisorRead.state,
                    paused: false,
                    circuitOpenReason: null,
                    nextRetryAtMs: 0,
                    stopRequestedInstance: null,
                  });
                }
                return "already_running" as const;
              }

              if (!isManualStart) {
                if (
                  supervisorRead.stateCorrupted ||
                  supervisorRead.state.paused ||
                  supervisorRead.state.circuitOpenReason !== null ||
                  nowMs < supervisorRead.state.nextRetryAtMs ||
                  runtimeRead.corrupted
                ) {
                  return "blocked" as const;
                }
              } else {
                const fingerprint = computeTunnelConfigFingerprint(tunnelRootDir, {
                  rawArgs: settings.args,
                });
                writeSupervisorStateAtomic(tunnelRootDir, {
                  ...DEFAULT_TUNNEL_SUPERVISOR_STATE,
                  paused: false,
                  configFingerprint: fingerprint,
                });
                if (runtimeRead.corrupted) {
                  writeRuntimeChildrenAtomic(tunnelRootDir, EMPTY_RUNTIME_CHILDREN_RECORD);
                }
              }

              return "proceed" as const;
            },
            { platform: hostPlatform },
          ),
        catch: (error) =>
          new ExternalTunnelOperationError({
            code: "control_lock_failed",
            message: `Failed to acquire tunnel control lock: ${error instanceof Error ? error.message : String(error)}`,
          }),
      });

      if (gateDecision === "already_running") {
        return yield* refreshStatus({ runHealthProbe: true });
      }
      if (gateDecision === "blocked") {
        return yield* refreshStatus({ runHealthProbe: false });
      }
    } else if (current.pid !== null && current.creationFileTime !== null) {
      const stillAlive = yield* Effect.promise(() =>
        processController.verifyIdentity(
          {
            pid: current.pid!,
            creationFileTime: current.creationFileTime!,
            imagePath: current.imagePath,
          },
          hostPlatform,
        ),
      );
      if (stillAlive) {
        return yield* refreshStatus({ runHealthProbe: true });
      }
    }

    const effectiveLogPath =
      expandUserPath(settings.logPath, homeDir) || defaultLogPathForEntry(entryPath, homeDir);
    const logPathError = yield* Effect.sync(() => {
      try {
        assertSafePathNoSymlinkChain(effectiveLogPath, homeDir, "logPath");
        if (
          tunnelRootDir !== null &&
          isWithinNormalizedRoot(
            normalizeTunnelPath(NodePath.resolve(effectiveLogPath)),
            normalizeTunnelPath(NodePath.resolve(tunnelRootDir)),
          )
        ) {
          assertSafeTunnelSubpath(tunnelRootDir, effectiveLogPath, homeDir, "logPath");
        }
        return null;
      } catch (err) {
        return isExternalTunnelOperationError(err)
          ? err
          : legacyPathError("logPath", effectiveLogPath);
      }
    });
    if (logPathError !== null) {
      return yield* logPathError;
    }
    const { command, args } = resolveLaunchCommand(entryPath, settings.args, hostPlatform);

    const spawned = yield* Effect.tryPromise({
      try: async () => {
        await NodeFSP.mkdir(NodePath.dirname(effectiveLogPath), { recursive: true });
        const outFd = NodeFS.openSync(effectiveLogPath, "a");
        try {
          const spawnEnv = expectedEnvironmentId
            ? { ...process.env, COBYTE_EXPECTED_ENVIRONMENT_ID: expectedEnvironmentId }
            : process.env;
          const child = NodeChildProcess.spawn(command, args, {
            cwd: NodePath.dirname(entryPath),
            env: spawnEnv,
            // On Windows, libuv's `detached: true` uses DETACHED_PROCESS, which causes
            // PowerShell 5.1 to exit 0 before executing the launcher script.
            detached: hostPlatform !== "win32",
            windowsHide: true,
            stdio: ["ignore", outFd, outFd],
          });
          const spawnError = await new Promise<Error | null>((resolve) => {
            let settled = false;
            const done = (err: Error | null) => {
              if (settled) return;
              settled = true;
              resolve(err);
            };
            child.once("error", (err) => done(err));
            child.once("spawn", () => done(null));
            setTimeout(() => done(null), 150);
          });
          if (spawnError !== null) {
            throw spawnError;
          }
          const pid = child.pid ?? null;
          const identity =
            pid !== null ? await processController.readIdentity(pid, hostPlatform) : null;
          child.unref();
          return {
            pid,
            creationFileTime: identity?.creationFileTime ?? null,
            imagePath: identity?.imagePath ?? null,
          };
        } finally {
          NodeFS.closeSync(outFd);
        }
      },
      catch: (error) => {
        const err = error as NodeJS.ErrnoException;
        const isAv =
          err?.code === "EACCES" ||
          err?.code === "EPERM" ||
          /access is denied|virus|unwanted|pua/i.test(err?.message ?? "");
        return new ExternalTunnelOperationError({
          code: isAv ? "av_blocked" : "spawn_failed",
          message: isAv
            ? `Launch blocked by system permissions or antivirus (${err?.message ?? String(error)}).`
            : `Failed to launch tunnel process: ${err?.message ?? String(error)}`,
        });
      },
    });

    const startedAt = formatIsoFromMs(yield* currentNowMs);
    savePersistedRuntime({
      pid: spawned.pid,
      creationFileTime: spawned.creationFileTime,
      imagePath: spawned.imagePath,
      startedAt,
      entryPath,
      logPath: effectiveLogPath,
    });

    yield* Ref.update(stateRef, (s) => ({
      ...s,
      pid: spawned.pid,
      creationFileTime: spawned.creationFileTime,
      imagePath: spawned.imagePath,
      startedAt,
      consecutiveHealthFailures: 0,
      acknowledgedCodeCooldown: null,
    }));

    yield* Effect.sleep(Duration.millis(600));
    return yield* refreshStatus({ runHealthProbe: true });
  });

  const stopTunnelCoreUnlocked = Effect.fn("ExternalTunnelService.stopTunnelCoreUnlocked")(
    function* (options: { readonly persistPaused: boolean }) {
      const settings = yield* readTunnelSettings;
      const current = yield* Ref.get(stateRef);
      const entryPath = settings.entryPath.trim() || current.status.entryPath.trim();
      const tunnelRootDir = resolveTunnelRootDir(entryPath, homeDir);
      const stopPathError = yield* Effect.sync(() => {
        try {
          if (entryPath) {
            assertSafePathNoSymlinkChain(entryPath, homeDir, "entryPath");
          }
          if (settings.logPath.trim()) {
            assertSafePathNoSymlinkChain(settings.logPath, homeDir, "logPath");
          }
          if (tunnelRootDir !== null) {
            assertSafeTunnelWorkspace(tunnelRootDir, homeDir, "entryPath");
            if (entryPath) {
              assertSafeTunnelSubpath(tunnelRootDir, entryPath, homeDir, "entryPath");
            }
          }
          return null;
        } catch (err) {
          return isExternalTunnelOperationError(err)
            ? err
            : legacyPathError("entryPath", entryPath || settings.logPath);
        }
      });
      if (stopPathError !== null) {
        return yield* stopPathError;
      }

      const hasTrackedProcess = current.pid !== null && current.creationFileTime !== null;
      if (tunnelRootDir === null && !hasTrackedProcess) {
        return yield* new ExternalTunnelOperationError({
          code: "config_missing",
          message: "Configure an external tunnel entry path before stopping or pausing auto-start.",
        });
      }

      if (tunnelRootDir !== null) {
        const rootIsDir = yield* Effect.sync(() => {
          try {
            return NodeFS.statSync(tunnelRootDir).isDirectory();
          } catch {
            return false;
          }
        });
        if (!rootIsDir) {
          return yield* new ExternalTunnelOperationError({
            code: "config_missing",
            message:
              "Tunnel launcher directory does not exist; cannot persist auto-start pause state.",
          });
        }
      }

      const isConfirmedStopped = (outcome: VerifiedTerminationOutcome | undefined): boolean =>
        outcome?.status === "exited" ||
        outcome?.status === "terminated" ||
        outcome?.status === "reused";

      const makeInstanceKey = (
        pid: number,
        creationFileTime: string,
        imagePath: string | null | undefined,
      ): string =>
        `${pid}:${creationFileTime}:${normalizeProcessImagePath(imagePath ?? "", hostPlatform)}`;

      const buildOutcomeLookup = (outcomes: ReadonlyArray<VerifiedTerminationOutcome>) => {
        const byFullKey = new Map<string, VerifiedTerminationOutcome>();
        const byPidFtNoImg = new Map<string, VerifiedTerminationOutcome>();
        for (const outcome of outcomes) {
          if (outcome.imagePath !== undefined) {
            byFullKey.set(
              makeInstanceKey(outcome.pid, outcome.creationFileTime, outcome.imagePath),
              outcome,
            );
          } else {
            byPidFtNoImg.set(`${outcome.pid}:${outcome.creationFileTime}`, outcome);
          }
        }
        return (target: VerifiedProcessTarget): VerifiedTerminationOutcome | undefined =>
          byFullKey.get(makeInstanceKey(target.pid, target.creationFileTime, target.imagePath)) ??
          byPidFtNoImg.get(`${target.pid}:${target.creationFileTime}`);
      };

      let timedOutPids: number[] = [];
      let accessDeniedPids: number[] = [];
      let abortedForPause = false;

      if (tunnelRootDir !== null) {
        const readDirStatOrThrowEnoent = (): { readonly dev: number; readonly ino: number } => {
          let st: NodeFS.Stats | null = null;
          try {
            st = NodeFS.statSync(tunnelRootDir);
          } catch {
            st = null;
          }
          if (!st || !st.isDirectory()) {
            const err = new Error(
              "Tunnel launcher directory does not exist; cannot persist auto-start pause state.",
            ) as NodeJS.ErrnoException;
            err.code = "ENOENT";
            throw err;
          }
          return { dev: st.dev, ino: st.ino };
        };

        const verifySameDirOrThrowEnoent = (expected: {
          readonly dev: number;
          readonly ino: number;
        }): void => {
          const currentStat = readDirStatOrThrowEnoent();
          if (
            expected.ino !== 0 &&
            currentStat.ino !== 0 &&
            (currentStat.dev !== expected.dev || currentStat.ino !== expected.ino)
          ) {
            const err = new Error(
              "Tunnel launcher directory was replaced during stop operation.",
            ) as NodeJS.ErrnoException;
            err.code = "ENOENT";
            throw err;
          }
        };

        const collectTargetsLocked = () => {
          const runtimeRead = readRuntimeChildren(tunnelRootDir);
          const targets: VerifiedProcessTarget[] = [];
          const seenInstanceKeys = new Set<string>();
          const pushUniqueTarget = (target: VerifiedProcessTarget): boolean => {
            const key = makeInstanceKey(target.pid, target.creationFileTime, target.imagePath);
            if (seenInstanceKeys.has(key)) return false;
            seenInstanceKeys.add(key);
            targets.push(target);
            return true;
          };

          let supervisorTarget: VerifiedProcessTarget | null = null;
          if (
            !runtimeRead.corrupted &&
            runtimeRead.record.supervisorPid !== null &&
            runtimeRead.record.supervisorCreationFileTime !== null
          ) {
            supervisorTarget = {
              role: "supervisor",
              pid: runtimeRead.record.supervisorPid,
              creationFileTime: runtimeRead.record.supervisorCreationFileTime,
              imagePath: runtimeRead.record.supervisorImagePath ?? null,
            };
            pushUniqueTarget(supervisorTarget);
          }
          const childEntries: ReadonlyArray<TunnelRuntimeChildRecord> = runtimeRead.corrupted
            ? runtimeRead.parseableEntries
            : runtimeRead.record.children;
          for (const child of childEntries) {
            pushUniqueTarget({
              role: child.role,
              pid: child.pid,
              creationFileTime: child.creationFileTime,
              imagePath: child.imagePath,
            });
          }

          // Fallback tracked process from external-tunnel-state.json: deduplicate by full instance identity (pid, creationFileTime, imagePath), never bare pid.
          let fallbackTarget: VerifiedProcessTarget | null = null;
          if (current.pid !== null && current.creationFileTime !== null) {
            const candidate: VerifiedProcessTarget = {
              role: "supervisor",
              pid: current.pid,
              creationFileTime: current.creationFileTime,
              imagePath: current.imagePath,
            };
            if (pushUniqueTarget(candidate)) {
              fallbackTarget = candidate;
            } else if (
              supervisorTarget === null ||
              makeInstanceKey(
                supervisorTarget.pid,
                supervisorTarget.creationFileTime,
                supervisorTarget.imagePath,
              ) !== makeInstanceKey(candidate.pid, candidate.creationFileTime, candidate.imagePath)
            ) {
              fallbackTarget = candidate;
            }
          }

          return { runtimeRead, targets, supervisorTarget, fallbackTarget, childEntries };
        };

        const reconcileOutcomesLocked = (
          outcomes: ReadonlyArray<VerifiedTerminationOutcome>,
          plan: ReturnType<typeof collectTargetsLocked>,
          expectedDirStat: { readonly dev: number; readonly ino: number },
        ) => {
          verifySameDirOrThrowEnoent(expectedDirStat);
          const lookupOutcome = buildOutcomeLookup(outcomes);
          const survivingTimedOut: number[] = [];
          const survivingAccessDenied: number[] = [];
          let nextSupervisorPid: number | null = null;
          let nextSupervisorFt: string | null = null;
          let nextSupervisorImg: string | null = null;

          if (plan.supervisorTarget !== null) {
            const supOutcome = lookupOutcome(plan.supervisorTarget);
            if (!isConfirmedStopped(supOutcome)) {
              if (supOutcome?.status === "timeout") {
                survivingTimedOut.push(plan.supervisorTarget.pid);
              } else {
                survivingAccessDenied.push(plan.supervisorTarget.pid);
              }
              nextSupervisorPid = plan.supervisorTarget.pid;
              nextSupervisorFt = plan.supervisorTarget.creationFileTime;
              nextSupervisorImg = plan.supervisorTarget.imagePath ?? null;
            }
          }

          if (plan.fallbackTarget !== null) {
            const fbOutcome = lookupOutcome(plan.fallbackTarget);
            if (!isConfirmedStopped(fbOutcome)) {
              if (fbOutcome?.status === "timeout") {
                survivingTimedOut.push(plan.fallbackTarget.pid);
              } else {
                survivingAccessDenied.push(plan.fallbackTarget.pid);
              }
              if (nextSupervisorPid === null) {
                nextSupervisorPid = plan.fallbackTarget.pid;
                nextSupervisorFt = plan.fallbackTarget.creationFileTime;
                nextSupervisorImg = plan.fallbackTarget.imagePath ?? null;
              }
            }
          }

          const retainedChildren: TunnelRuntimeChildRecord[] = [];
          for (const child of plan.childEntries) {
            const childOutcome = lookupOutcome({
              role: child.role,
              pid: child.pid,
              creationFileTime: child.creationFileTime,
              imagePath: child.imagePath,
            });
            if (!isConfirmedStopped(childOutcome)) {
              if (childOutcome?.status === "timeout") {
                survivingTimedOut.push(child.pid);
              } else {
                survivingAccessDenied.push(child.pid);
              }
              retainedChildren.push(child);
            }
          }

          // Retain any unexited/unverified/missing-result entries; remove confirmed-exited/reused entries atomically without ever recreating tunnelRootDir!
          if (
            plan.runtimeRead.exists ||
            retainedChildren.length > 0 ||
            nextSupervisorPid !== null
          ) {
            const nextRecord: TunnelRuntimeChildrenRecord = {
              supervisorPid: nextSupervisorPid,
              supervisorCreationFileTime: nextSupervisorFt,
              supervisorImagePath: nextSupervisorImg,
              children: retainedChildren,
            };
            writeRuntimeChildrenAtomic(tunnelRootDir, nextRecord, {
              createDirIfMissing: false,
              expectedDirStat,
            });
          }

          return { survivingTimedOut, survivingAccessDenied, abortedForPause: false };
        };

        const stopOutcome = yield* Effect.tryPromise({
          try: async () => {
            if (options.persistPaused) {
              return withTunnelControlLock(
                tunnelRootDir,
                async () => {
                  const expectedDirStat = readDirStatOrThrowEnoent();
                  const prevSup = readSupervisorState(tunnelRootDir);
                  writeSupervisorStateAtomic(
                    tunnelRootDir,
                    {
                      ...(prevSup.stateCorrupted ? DEFAULT_TUNNEL_SUPERVISOR_STATE : prevSup.state),
                      paused: true,
                      stopRequestedInstance: null,
                    },
                    { createDirIfMissing: false, expectedDirStat },
                  );
                  const plan = collectTargetsLocked();
                  const outcomes = await processController.terminateVerified(plan.targets, {
                    waitMs: stopTimeoutMs,
                    platform: hostPlatform,
                    rootDir: tunnelRootDir,
                  });
                  return reconcileOutcomesLocked(outcomes, plan, expectedDirStat);
                },
                { platform: hostPlatform, createDirIfMissing: false },
              );
            }

            // Cooperative verified restart (`persistPaused: false`):
            // Phase 1 (locked): write `stopRequestedInstance = "<pid>:<ft>"` while keeping `paused: false`.
            const phase1 = await withTunnelControlLock(
              tunnelRootDir,
              () => {
                const expectedDirStat = readDirStatOrThrowEnoent();
                const prevSup = readSupervisorState(tunnelRootDir);
                if (
                  prevSup.stateCorrupted ||
                  prevSup.state.paused ||
                  prevSup.state.circuitOpenReason !== null
                ) {
                  return { abortedForPause: true as const };
                }
                const plan = collectTargetsLocked();
                const coopTarget = plan.supervisorTarget ?? plan.fallbackTarget;
                const stopRequestedKey =
                  coopTarget !== null ? `${coopTarget.pid}:${coopTarget.creationFileTime}` : null;
                if (stopRequestedKey !== null) {
                  writeSupervisorStateAtomic(
                    tunnelRootDir,
                    {
                      ...prevSup.state,
                      paused: false,
                      stopRequestedInstance: stopRequestedKey,
                    },
                    { createDirIfMissing: false, expectedDirStat },
                  );
                }
                return {
                  abortedForPause: false as const,
                  expectedDirStat,
                  plan,
                  stopRequestedKey,
                };
              },
              { platform: hostPlatform, createDirIfMissing: false },
            );

            if (phase1.abortedForPause) {
              return {
                survivingTimedOut: [] as number[],
                survivingAccessDenied: [] as number[],
                abortedForPause: true,
              };
            }

            // Phase 2 (unlocked): wait for cooperative supervisor stop (and kernel-bound fallback if needed).
            const outcomes = await processController.terminateVerified(phase1.plan.targets, {
              waitMs: stopTimeoutMs,
              platform: hostPlatform,
              rootDir: tunnelRootDir,
            });

            // Phase 3 (locked): verify dir identity, clear stopRequestedInstance if still ours, and reconcile runtime children.
            return withTunnelControlLock(
              tunnelRootDir,
              () => {
                verifySameDirOrThrowEnoent(phase1.expectedDirStat);
                if (phase1.stopRequestedKey !== null) {
                  const curSup = readSupervisorState(tunnelRootDir);
                  if (
                    !curSup.stateCorrupted &&
                    curSup.state.stopRequestedInstance === phase1.stopRequestedKey
                  ) {
                    writeSupervisorStateAtomic(
                      tunnelRootDir,
                      {
                        ...curSup.state,
                        stopRequestedInstance: null,
                      },
                      { createDirIfMissing: false, expectedDirStat: phase1.expectedDirStat },
                    );
                  }
                }
                return reconcileOutcomesLocked(outcomes, phase1.plan, phase1.expectedDirStat);
              },
              { platform: hostPlatform, createDirIfMissing: false },
            );
          },
          catch: (error) => {
            if (isExternalTunnelOperationError(error)) {
              return error;
            }
            const code = (error as NodeJS.ErrnoException | undefined)?.code;
            if (code === "ENOENT") {
              return new ExternalTunnelOperationError({
                code: "config_missing",
                message:
                  "Tunnel launcher directory does not exist; cannot persist auto-start pause state.",
              });
            }
            return new ExternalTunnelOperationError({
              code: "stop_failed",
              message: `Failed to stop external tunnel: ${error instanceof Error ? error.message : String(error)}`,
            });
          },
        });
        timedOutPids = stopOutcome.survivingTimedOut;
        accessDeniedPids = stopOutcome.survivingAccessDenied;
        abortedForPause = stopOutcome.abortedForPause;
      } else if (current.pid !== null && current.creationFileTime !== null) {
        const fallbackTarget: VerifiedProcessTarget = {
          role: "supervisor",
          pid: current.pid,
          creationFileTime: current.creationFileTime,
          imagePath: current.imagePath,
        };
        const outcomes = yield* Effect.promise(() =>
          processController.terminateVerified([fallbackTarget], {
            waitMs: stopTimeoutMs,
            platform: hostPlatform,
          }),
        );
        const lookupOutcome = buildOutcomeLookup(outcomes);
        const fbOutcome = lookupOutcome(fallbackTarget);
        if (!isConfirmedStopped(fbOutcome)) {
          if (fbOutcome?.status === "timeout") timedOutPids.push(fallbackTarget.pid);
          else accessDeniedPids.push(fallbackTarget.pid);
        }
      }

      if (abortedForPause) {
        return { stopped: false as const, abortedForPause: true as const };
      }

      if (timedOutPids.length > 0 || accessDeniedPids.length > 0) {
        if (options.persistPaused) {
          yield* Ref.update(stateRef, (s) => ({
            ...s,
            status: {
              ...s.status,
              autoStartPaused: true,
            },
          }));
        }
        if (timedOutPids.length > 0) {
          return yield* new ExternalTunnelOperationError({
            code: "stop_timeout",
            message: `Timed out waiting for tunnel process(es) to exit (retained PIDs: ${timedOutPids.join(", ")}).${options.persistPaused ? " Auto-start remains paused." : ""}`,
          });
        }
        return yield* new ExternalTunnelOperationError({
          code: "stop_failed",
          message: `Access denied or unverified identity while stopping tunnel process(es) (retained PIDs: ${accessDeniedPids.join(", ")}).${options.persistPaused ? " Auto-start remains paused." : ""}`,
        });
      }

      savePersistedRuntime({
        pid: null,
        creationFileTime: null,
        imagePath: null,
        startedAt: null,
        entryPath: current.status.entryPath,
        logPath: current.status.logPath,
      });
      yield* Ref.update(stateRef, (s) => ({
        ...s,
        pid: null,
        creationFileTime: null,
        imagePath: null,
        startedAt: null,
        consecutiveHealthFailures: options.persistPaused ? 0 : s.consecutiveHealthFailures,
        status: {
          ...s.status,
          running: false,
          pid: null,
          startedAt: null,
          healthState: options.persistPaused ? ("unknown" as const) : s.status.healthState,
          healthLatencyMs: options.persistPaused ? null : s.status.healthLatencyMs,
          healthStatusCode: options.persistPaused ? null : s.status.healthStatusCode,
          autoStartPaused:
            options.persistPaused && tunnelRootDir !== null ? true : s.status.autoStartPaused,
          alert: s.status.alert?.code === "process_exited" ? null : s.status.alert,
        },
      }));
      return { stopped: true as const, abortedForPause: false as const };
    },
  );

  const stopTunnelUnlocked: Effect.Effect<ExternalTunnelStatus, ExternalTunnelOperationError> =
    Effect.gen(function* () {
      const settings = yield* readTunnelSettings;
      yield* stopTunnelCoreUnlocked({ persistPaused: true });
      return yield* refreshStatus({ runHealthProbe: settings.healthUrl.trim().length > 0 });
    });

  const startTunnel = (source: TunnelStartSource) =>
    lifecycleGate.withPermits(1)(startTunnelUnlocked(source));
  const stopTunnel = lifecycleGate.withPermits(1)(stopTunnelUnlocked);
  const restartTunnel = lifecycleGate.withPermits(1)(
    stopTunnelUnlocked.pipe(
      Effect.andThen(Effect.sleep(Duration.millis(300))),
      Effect.andThen(startTunnelUnlocked("manual")),
    ),
  );

  const acknowledgeAlert: Effect.Effect<ExternalTunnelStatus> = Effect.gen(function* () {
    const nowMs = yield* currentNowMs;
    const now = formatIsoFromMs(nowMs);
    const updated = yield* Ref.modify(stateRef, (s) => {
      if (s.status.alert === null) {
        return [s.status, s] as const;
      }
      const nextAlert: ExternalTunnelAlert = {
        ...s.status.alert,
        acknowledgedAt: now,
      };
      const nextStatus: ExternalTunnelStatus = {
        ...s.status,
        alert: nextAlert,
      };
      return [
        nextStatus,
        {
          ...s,
          acknowledgedAlertId: nextAlert.id,
          acknowledgedCodeCooldown: {
            code: nextAlert.code,
            untilMs: nowMs + acknowledgedAlertCooldownMs,
          },
          status: nextStatus,
        },
      ] as const;
    });
    return yield* publishStatus(updated);
  });

  const attemptAutoHeal = (options: { readonly restartRunningUnhealthy: boolean }) =>
    lifecycleGate.withPermits(1)(
      Effect.gen(function* () {
        // Re-read latest settings.enabled and persisted supervisor paused/circuit state immediately before acting.
        const latestSettings = yield* readTunnelSettings;
        if (!latestSettings.enabled) return;
        const entryPath = expandUserPath(latestSettings.entryPath, homeDir);
        if (!entryPath) return;
        const tunnelRootDir = resolveTunnelRootDir(entryPath, homeDir);
        const nowMs = yield* currentNowMs;

        if (tunnelRootDir !== null && NodeFS.existsSync(tunnelRootDir)) {
          const supRead = readSupervisorState(tunnelRootDir);
          if (
            supRead.stateCorrupted ||
            supRead.state.paused ||
            supRead.state.circuitOpenReason !== null ||
            nowMs < supRead.state.nextRetryAtMs
          ) {
            return;
          }
          const rtRead = readRuntimeChildren(tunnelRootDir);
          if (rtRead.corrupted) {
            return;
          }
        }

        // Consume server-side recovery budget & exponential cooldown BEFORE executing recovery (even if spawn fails).
        const budgetGranted = yield* Ref.modify(stateRef, (s) => {
          if (s.autoHealAttempts >= maxAutoHealAttempts || nowMs < s.nextAutoHealAtMs) {
            return [false, s] as const;
          }
          const nextAttempts = s.autoHealAttempts + 1;
          const cooldownMs = baseAutoHealCooldownMs * 2 ** (nextAttempts - 1);
          return [
            true,
            {
              ...s,
              autoHealAttempts: nextAttempts,
              nextAutoHealAtMs: nowMs + cooldownMs,
            },
          ] as const;
        });
        if (!budgetGranted) return;

        if (options.restartRunningUnhealthy) {
          const stopResult = yield* stopTunnelCoreUnlocked({ persistPaused: false }).pipe(
            Effect.result,
          );
          if (stopResult._tag === "Failure" || !stopResult.success.stopped) {
            return;
          }
          // Re-check latest settings.enabled and paused right before spawning fresh supervisor.
          const postStopSettings = yield* readTunnelSettings;
          if (!postStopSettings.enabled) return;
          if (tunnelRootDir !== null && NodeFS.existsSync(tunnelRootDir)) {
            const postSup = readSupervisorState(tunnelRootDir);
            if (
              postSup.stateCorrupted ||
              postSup.state.paused ||
              postSup.state.circuitOpenReason !== null
            ) {
              return;
            }
          }
        }

        yield* startTunnelUnlocked("auto_heal").pipe(Effect.ignore);
      }),
    );

  // Continuous background monitor & active self-healing fiber (stops with server scope).
  yield* Effect.gen(function* () {
    yield* Effect.sleep(Duration.millis(monitorInitialDelayMs));
    while (true) {
      const settings = yield* readTunnelSettings;
      const beforeState = yield* Ref.get(stateRef);
      const shouldMonitor =
        settings.enabled ||
        settings.healthUrl.trim().length > 0 ||
        beforeState.pid !== null ||
        beforeState.status.running;
      if (shouldMonitor) {
        const refreshed = yield* refreshStatus({
          runHealthProbe: settings.healthUrl.trim().length > 0,
        }).pipe(Effect.option);
        if (refreshed._tag === "Some") {
          const st = refreshed.value;
          const afterState = yield* Ref.get(stateRef);
          const latestSettings = yield* readTunnelSettings;
          const entryPath = latestSettings.entryPath.trim();
          const healthUrl = latestSettings.healthUrl.trim();
          const canAutoHeal =
            latestSettings.enabled &&
            entryPath.length > 0 &&
            st.healthState !== "healthy" &&
            !st.autoStartPaused &&
            st.alert?.code !== "av_blocked" &&
            st.alert?.code !== "config_missing";
          const shouldHealStopped =
            canAutoHeal &&
            !st.running &&
            ((healthUrl.length > 0 &&
              afterState.consecutiveHealthFailures >= UNHEALTHY_CONSECUTIVE_FAILURES) ||
              (beforeState.status.running && !st.running) ||
              healthUrl.length === 0);
          const shouldHealRunningUnhealthy =
            canAutoHeal &&
            st.running &&
            healthUrl.length > 0 &&
            afterState.consecutiveHealthFailures >= UNHEALTHY_CONSECUTIVE_FAILURES;
          if (shouldHealRunningUnhealthy) {
            yield* attemptAutoHeal({ restartRunningUnhealthy: true }).pipe(Effect.ignore);
          } else if (shouldHealStopped) {
            yield* attemptAutoHeal({ restartRunningUnhealthy: false }).pipe(Effect.ignore);
          }
        }
      }
      const sleepMs =
        monitorPollIntervalMs !== undefined
          ? Math.max(10, monitorPollIntervalMs)
          : Math.max(5, Math.min(3600, settings.monitorIntervalSec || 30)) * 1000;
      yield* Effect.sleep(Duration.millis(sleepMs));
    }
  }).pipe(Effect.forkScoped);

  const scan = (
    input: ExternalTunnelScanInput,
  ): Stream.Stream<ExternalTunnelScanEvent, ExternalTunnelOperationError> =>
    Stream.callback<ExternalTunnelScanEvent, ExternalTunnelOperationError>((queue) => {
      const emit = (event: ExternalTunnelScanEvent) => {
        Queue.offerUnsafe(queue, event);
      };

      return Effect.tryPromise({
        try: async () => {
          const root = expandUserPath(input.searchPath || homeDir, homeDir);
          assertSafePathNoSymlinkChain(root, homeDir, "searchPath");
          const lstat = await NodeFSP.lstat(root).catch(() => null);
          if (!lstat) {
            throw new ExternalTunnelOperationError({
              code: "scan_path_not_found",
              message: `Search path does not exist: ${root}`,
            });
          }
          if (lstat.isSymbolicLink()) {
            throw new ExternalTunnelOperationError({
              code: "legacy_path_forbidden",
              message: `Refusing to scan symbolic link or directory junction: ${root}`,
            });
          }

          const candidates: ExternalTunnelCandidate[] = [];
          const seenPaths = new Set<string>();
          const maxDepth = Math.max(1, Math.min(8, input.maxDepth ?? 5));

          const addCandidate = async (filePath: string) => {
            const normalized = NodePath.resolve(filePath);
            try {
              assertSafePathNoSymlinkChain(normalized, homeDir, "searchPath");
              assertSafeTunnelSubpath(root, normalized, homeDir, "searchPath");
            } catch {
              return;
            }
            if (seenPaths.has(normalized)) return;
            const match = classifyTunnelCandidate(normalized);
            if (!match) return;
            seenPaths.add(normalized);
            const candidateLog = defaultLogPathForEntry(normalized, homeDir);
            let logExists = false;
            if (candidateLog.length > 0) {
              try {
                assertSafePathNoSymlinkChain(candidateLog, homeDir, "logPath");
                const logStat = await NodeFSP.lstat(candidateLog);
                logExists = !logStat.isSymbolicLink() && logStat.isFile();
              } catch {
                logExists = false;
              }
            }
            candidates.push({
              path: normalized,
              kind: match.kind,
              label: match.label,
              confidence: match.confidence,
              suggestedLogPath: logExists ? candidateLog : null,
            });
          };

          if (lstat.isFile()) {
            await addCandidate(root);
            emit({
              type: "complete",
              scannedDirs: 1,
              scannedFiles: 1,
              truncated: false,
              candidates,
            });
            return;
          }

          const dirQueue: Array<{ readonly dir: string; readonly depth: number }> = [
            { dir: NodePath.resolve(root), depth: 0 },
          ];
          let scannedDirs = 0;
          let scannedFiles = 0;
          let truncated = false;
          let lastEmitAt = 0;
          let lastCandidateCount = 0;

          while (dirQueue.length > 0) {
            if (scannedDirs >= MAX_SCAN_DIRS || candidates.length >= MAX_SCAN_CANDIDATES) {
              truncated = true;
              break;
            }
            const next = dirQueue.shift()!;
            if (isForbiddenLegacyPath(next.dir, homeDir)) continue;
            scannedDirs += 1;

            let entries: NodeFS.Dirent[];
            try {
              entries = await NodeFSP.readdir(next.dir, { withFileTypes: true });
            } catch {
              continue;
            }

            for (const entry of entries) {
              if (entry.isSymbolicLink()) continue;
              const fullPath = NodePath.join(next.dir, entry.name);
              if (isForbiddenLegacyPath(fullPath, homeDir)) continue;
              if (entry.isFile()) {
                scannedFiles += 1;
                await addCandidate(fullPath);
              } else if (entry.isDirectory() && next.depth < maxDepth) {
                if (!SKIP_SCAN_DIR_NAMES.has(entry.name.toLowerCase())) {
                  dirQueue.push({ dir: fullPath, depth: next.depth + 1 });
                }
              }
            }

            // @effect-diagnostics-next-line globalDateInEffect:off - Wall-clock throttle for scan progress streaming.
            const now = Date.now();
            if (now - lastEmitAt >= 120 || candidates.length !== lastCandidateCount) {
              lastEmitAt = now;
              lastCandidateCount = candidates.length;
              const estTotal = Math.max(scannedDirs + dirQueue.length, 1);
              const percent = Math.min(99, Math.round((scannedDirs / estTotal) * 100));
              emit({
                type: "progress",
                scannedDirs,
                scannedFiles,
                currentDir: next.dir,
                percent,
                candidates: [...candidates],
              });
            }

            // Yield to Node event loop periodically so T3 Server stays completely responsive.
            if (scannedDirs % SCAN_YIELD_EVERY_DIRS === 0) {
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
          }

          const confidenceRank = { high: 0, medium: 1, low: 2 } as const;
          const kindRank: Record<ExternalTunnelCandidateKind, number> = {
            launcher: 0,
            hysteria: 1,
            frpc: 2,
            ssh_script: 3,
            cloudflared: 4,
            other: 5,
          };
          candidates.sort(
            (a, b) =>
              confidenceRank[a.confidence] - confidenceRank[b.confidence] ||
              kindRank[a.kind] - kindRank[b.kind] ||
              a.path.localeCompare(b.path),
          );

          emit({
            type: "complete",
            scannedDirs,
            scannedFiles,
            truncated,
            candidates,
          });
        },
        catch: (error) =>
          isExternalTunnelOperationError(error)
            ? error
            : new ExternalTunnelOperationError({
                code: "scan_failed",
                message: error instanceof Error ? error.message : String(error),
              }),
      }).pipe(
        Effect.catch((error) => Queue.fail(queue, error).pipe(Effect.ignore)),
        Effect.andThen(Queue.end(queue).pipe(Effect.ignore)),
        Effect.forkDetach,
      );
    });

  const runInstall = (
    input: ExternalTunnelInstallInput,
  ): Stream.Stream<ExternalTunnelInstallEvent, ExternalTunnelOperationError> =>
    Stream.callback<ExternalTunnelInstallEvent, ExternalTunnelOperationError>((queue) => {
      const emit = (event: ExternalTunnelInstallEvent) => {
        Queue.offerUnsafe(queue, event);
      };
      const emitProgress = async (stage: string, message: string, percent: number) => {
        emit({
          type: "progress",
          stage,
          message,
          percent: Math.max(0, Math.min(100, Math.round(percent))),
        });
      };

      return Effect.gen(function* () {
        const prepared = yield* Effect.tryPromise({
          try: async () => {
            const installDir = NodePath.resolve(
              expandUserPath(input.installDir || defaultTunnelDir(homeDir), homeDir),
            );
            assertSafeTunnelWorkspace(installDir, homeDir, "installDir");
            const binDir = NodePath.join(installDir, "bin");
            const configDir = NodePath.join(installDir, "config");
            const logDir = NodePath.join(installDir, "logs");
            const logPath = NodePath.join(logDir, "cobyte-tunnel.log");
            assertSafeTunnelSubpath(installDir, logPath, homeDir, "installDir");
            const tools: ReadonlyArray<ExternalTunnelToolName> =
              input.tools !== undefined ? input.tools : ["hysteria", "frpc"];
            const mode: ExternalTunnelMode = input.mode ?? "auto";
            const remotePort = input.remotePort ?? 3773;
            const localPort = input.localPort ?? 3773;
            const rawSshTarget = input.sshTarget ?? "my-vps";
            const sshTarget = validateTunnelSshTarget(
              rawSshTarget.trim().length === 0 ? "my-vps" : rawSshTarget,
            );

            for (const tool of tools) {
              if (tool === "hysteria") {
                const asset = buildHysteriaAssetInfo(
                  HYSTERIA_DEFAULT_VERSION,
                  hostPlatform,
                  hostArch,
                );
                const hy2BinPath = NodePath.join(binDir, asset.binaryName);
                assertSafeTunnelSubpath(installDir, hy2BinPath, homeDir, "installDir");
                assertSafeTunnelSubpath(
                  installDir,
                  `${hy2BinPath}.downloading`,
                  homeDir,
                  "installDir",
                );
              } else if (tool === "frpc") {
                const asset = buildFrpcAssetInfo(FRP_DEFAULT_VERSION, hostPlatform, hostArch);
                const frpcBinPath = NodePath.join(binDir, asset.binaryName);
                const frpcArchivePath = NodePath.join(binDir, asset.fileName);
                assertSafeTunnelSubpath(installDir, frpcBinPath, homeDir, "installDir");
                assertSafeTunnelSubpath(installDir, frpcArchivePath, homeDir, "installDir");
                assertSafeTunnelSubpath(
                  installDir,
                  `${frpcArchivePath}.downloading`,
                  homeDir,
                  "installDir",
                );
              }
            }

            await emitProgress("prepare", `Preparing directories in ${installDir}`, 5);
            await NodeFSP.mkdir(binDir, { recursive: true });
            await NodeFSP.mkdir(configDir, { recursive: true });
            await NodeFSP.mkdir(logDir, { recursive: true });

            const installedTools: ExternalTunnelInstalledTool[] = [];
            const perToolSpan = Math.floor(65 / Math.max(1, tools.length));
            let basePercent = 10;

            for (const tool of tools) {
              if (tool === "hysteria") {
                const asset = buildHysteriaAssetInfo(
                  HYSTERIA_DEFAULT_VERSION,
                  hostPlatform,
                  hostArch,
                );
                const targetPath = NodePath.join(binDir, asset.binaryName);
                assertSafeTunnelSubpath(installDir, targetPath, homeDir, "installDir");
                const alreadyExists = await NodeFSP.lstat(targetPath)
                  .then((s) => !s.isSymbolicLink() && s.isFile() && s.size > 1_000_000)
                  .catch(() => false);
                if (!alreadyExists) {
                  await emitProgress(
                    "download_hysteria",
                    `Downloading ${asset.fileName}...`,
                    basePercent,
                  );
                  await downloadFileWithProgress(
                    asset.url,
                    targetPath,
                    installDir,
                    homeDir,
                    (loaded, total) => {
                      const ratio = total && total > 0 ? loaded / total : 0.5;
                      void emitProgress(
                        "download_hysteria",
                        `Downloading hysteria (${(loaded / 1024 / 1024).toFixed(1)} MB${total ? ` / ${(total / 1024 / 1024).toFixed(1)} MB` : ""})`,
                        basePercent + ratio * (perToolSpan - 5),
                      );
                    },
                  );
                  if (hostPlatform !== "win32") {
                    await NodeFSP.chmod(targetPath, 0o755);
                  }
                } else {
                  await emitProgress(
                    "download_hysteria",
                    `Reusing existing ${asset.binaryName}`,
                    basePercent + perToolSpan - 5,
                  );
                }
                const inspection = await inspectInstalledBinaryReadOnly(
                  targetPath,
                  alreadyExists ? null : HYSTERIA_DEFAULT_VERSION,
                  hostPlatform,
                );
                installedTools.push({
                  tool: "hysteria",
                  path: targetPath,
                  version: inspection.version,
                  blockedByAv: inspection.blockedByAv,
                  ...(inspection.note ? { note: inspection.note } : {}),
                });
              } else if (tool === "frpc") {
                const asset = buildFrpcAssetInfo(FRP_DEFAULT_VERSION, hostPlatform, hostArch);
                const targetPath = NodePath.join(binDir, asset.binaryName);
                assertSafeTunnelSubpath(installDir, targetPath, homeDir, "installDir");
                const alreadyExists = await NodeFSP.lstat(targetPath)
                  .then((s) => !s.isSymbolicLink() && s.isFile() && s.size > 1_000_000)
                  .catch(() => false);
                if (!alreadyExists) {
                  const archivePath = NodePath.join(binDir, asset.fileName);
                  assertSafeTunnelSubpath(installDir, archivePath, homeDir, "installDir");
                  await emitProgress(
                    "download_frpc",
                    `Downloading ${asset.fileName}...`,
                    basePercent,
                  );
                  await downloadFileWithProgress(
                    asset.url,
                    archivePath,
                    installDir,
                    homeDir,
                    (loaded, total) => {
                      const ratio = total && total > 0 ? loaded / total : 0.5;
                      void emitProgress(
                        "download_frpc",
                        `Downloading frpc (${(loaded / 1024 / 1024).toFixed(1)} MB${total ? ` / ${(total / 1024 / 1024).toFixed(1)} MB` : ""})`,
                        basePercent + ratio * (perToolSpan - 8),
                      );
                    },
                  );
                  await emitProgress(
                    "extract_frpc",
                    `Extracting ${asset.binaryName}...`,
                    basePercent + perToolSpan - 6,
                  );
                  await extractFrpcBinary(
                    archivePath,
                    asset.archive,
                    installDir,
                    binDir,
                    asset.binaryName,
                    hostPlatform,
                    homeDir,
                  );
                  await NodeFSP.rm(archivePath, { force: true }).catch(() => {});
                } else {
                  await emitProgress(
                    "download_frpc",
                    `Reusing existing ${asset.binaryName}`,
                    basePercent + perToolSpan - 5,
                  );
                }
                const inspection = await inspectInstalledBinaryReadOnly(
                  targetPath,
                  alreadyExists ? null : FRP_DEFAULT_VERSION,
                  hostPlatform,
                );
                installedTools.push({
                  tool: "frpc",
                  path: targetPath,
                  version: inspection.version,
                  blockedByAv: inspection.blockedByAv,
                  ...(inspection.note ? { note: inspection.note } : {}),
                });
              }
              basePercent += perToolSpan;
            }

            await emitProgress(
              "configure",
              "Writing tunnel configuration & launcher scripts...",
              82,
            );

            if (input.serverAddress && input.hy2Auth) {
              const hy2YamlPath = NodePath.join(configDir, "hysteria.yaml");
              assertSafeTunnelSubpath(installDir, hy2YamlPath, homeDir, "installDir");
              const sni = (input.sni || input.serverAddress.split(":")[0] || "example.com").trim();
              await NodeFSP.writeFile(
                hy2YamlPath,
                buildHysteriaYaml({
                  serverAddress: input.serverAddress.trim(),
                  sni,
                  hy2Auth: input.hy2Auth.trim(),
                }),
                "utf8",
              );
            }

            if (input.frpToken) {
              const frpcTomlPath = NodePath.join(configDir, "frpc.toml");
              assertSafeTunnelSubpath(installDir, frpcTomlPath, homeDir, "installDir");
              await NodeFSP.writeFile(
                frpcTomlPath,
                buildFrpcToml({
                  frpToken: input.frpToken.trim(),
                  remotePort,
                  localPort,
                  proxyName: `t3-${remotePort}`,
                }),
                "utf8",
              );
            }

            let entryPath: string;
            if (hostPlatform === "win32") {
              entryPath = NodePath.join(installDir, "cobyte-tunnel.ps1");
              assertSafeTunnelSubpath(installDir, entryPath, homeDir, "installDir");
              await NodeFSP.writeFile(
                entryPath,
                generateWindowsLauncherScript({
                  installDir,
                  mode,
                  sshTarget,
                  remotePort,
                  localPort,
                }),
                "utf8",
              );
              const cmdPath = NodePath.join(installDir, "cobyte-tunnel.cmd");
              assertSafeTunnelSubpath(installDir, cmdPath, homeDir, "installDir");
              await NodeFSP.writeFile(
                cmdPath,
                `@echo off\r\npowershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0cobyte-tunnel.ps1" %*\r\n`,
                "utf8",
              );
            } else {
              entryPath = NodePath.join(installDir, "cobyte-tunnel.sh");
              assertSafeTunnelSubpath(installDir, entryPath, homeDir, "installDir");
              await NodeFSP.writeFile(
                entryPath,
                generatePosixLauncherScript({
                  installDir,
                  mode,
                  sshTarget,
                  remotePort,
                  localPort,
                }),
                "utf8",
              );
              await NodeFSP.chmod(entryPath, 0o755);
            }

            const rawHealthUrl = input.healthUrl !== undefined ? input.healthUrl.trim() : "";
            const upgradedHealthUrl = rawHealthUrl
              ? upgradeLegacyTunnelHealthUrl(rawHealthUrl)
              : "";
            const allowLegacyEnvironmentFallback = rawHealthUrl
              ? isLegacyT3EnvironmentHealthUrl(rawHealthUrl)
              : false;
            const metaFilePath = NodePath.join(installDir, TUNNEL_META_FILENAME);
            assertSafeTunnelSubpath(installDir, metaFilePath, homeDir, "installDir");
            await NodeFSP.writeFile(
              metaFilePath,
              // @effect-diagnostics-next-line globalJsonInEffect:off - Plain serializable tunnel-meta.json record.
              JSON.stringify(
                {
                  healthUrl: upgradedHealthUrl,
                  allowLegacyEnvironmentFallback,
                  ...(expectedEnvironmentId ? { expectedEnvironmentId } : {}),
                  mode,
                  remotePort,
                  localPort,
                  sshTarget,
                },
                null,
                2,
              ),
              "utf8",
            );

            if (hostPlatform === "win32") {
              await scheduledTaskRegistrar({ installDir, entryPath }).catch(() => {});
            }

            return {
              installDir,
              entryPath,
              logPath,
              installedTools,
              upgradedHealthUrl,
              allowLegacyEnvironmentFallback,
            };
          },
          catch: (error) =>
            isExternalTunnelOperationError(error)
              ? error
              : new ExternalTunnelOperationError({
                  code: "install_failed",
                  message: error instanceof Error ? error.message : String(error),
                }),
        });

        emit({
          type: "progress",
          stage: "save_settings",
          message: "Updating CoByte external tunnel settings...",
          percent: 92,
        });

        const currentSettings = yield* readTunnelSettings;
        const nextSettings: ExternalTunnelSettings = {
          ...currentSettings,
          enabled: true,
          entryPath: prepared.entryPath,
          logPath: prepared.logPath,
          ...(input.healthUrl !== undefined
            ? {
                healthUrl: prepared.upgradedHealthUrl,
                allowLegacyHealthFallback: prepared.allowLegacyEnvironmentFallback,
              }
            : {}),
        };
        yield* serverSettings.updateSettings({ externalTunnel: nextSettings }).pipe(Effect.ignore);

        let status: ExternalTunnelStatus;
        if (input.autoStart) {
          emit({
            type: "progress",
            stage: "start",
            message: "Starting external tunnel...",
            percent: 96,
          });
          status = yield* startTunnel("install_autostart").pipe(
            Effect.catch(() => refreshStatus({ runHealthProbe: true })),
          );
        } else {
          status = yield* refreshStatus({ runHealthProbe: true });
        }

        emit({
          type: "complete",
          installDir: prepared.installDir,
          entryPath: prepared.entryPath,
          logPath: prepared.logPath,
          installedTools: prepared.installedTools,
          status,
        });
      }).pipe(
        Effect.catch((error) => Queue.fail(queue, error).pipe(Effect.ignore)),
        Effect.andThen(Queue.end(queue).pipe(Effect.ignore)),
        Effect.forkDetach,
      );
    });

  const exportBundle = Effect.fn("ExternalTunnelService.exportBundle")(function* (
    input: ExternalTunnelBundleExportInput,
  ) {
    const settings = yield* readTunnelSettings;
    const hostSlug =
      input.targetHostName
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, "-")
        .replace(/^-+|-+$/g, "") || "host";
    const remotePort = Math.max(1024, Math.min(65535, input.remotePort));

    const baseDir = settings.entryPath.trim()
      ? (resolveTunnelRootDir(settings.entryPath, homeDir) ??
        NodePath.dirname(expandUserPath(settings.entryPath, homeDir)))
      : defaultTunnelDir(homeDir);
    const hy2ConfigPath = NodePath.join(baseDir, "config", "hysteria.yaml");
    const frpConfigPath = NodePath.join(baseDir, "config", "frpc.toml");
    const exportPathError = yield* Effect.sync(() => {
      try {
        if (settings.entryPath.trim()) {
          assertSafePathNoSymlinkChain(settings.entryPath, homeDir, "entryPath");
        }
        assertSafeTunnelSubpath(baseDir, baseDir, homeDir, "entryPath");
        assertSafeTunnelSubpath(baseDir, NodePath.join(baseDir, "config"), homeDir, "entryPath");
        assertSafeTunnelSubpath(baseDir, hy2ConfigPath, homeDir, "entryPath");
        assertSafeTunnelSubpath(baseDir, frpConfigPath, homeDir, "entryPath");
        return null;
      } catch (err) {
        return isExternalTunnelOperationError(err) ? err : legacyPathError("entryPath", baseDir);
      }
    });
    if (exportPathError !== null) {
      return yield* exportPathError;
    }
    const hy2Text = yield* Effect.promise(() =>
      NodeFSP.readFile(hy2ConfigPath, "utf8").catch(() => ""),
    );
    const frpText = yield* Effect.promise(() =>
      NodeFSP.readFile(frpConfigPath, "utf8").catch(() => ""),
    );

    const serverAddress =
      parseSimpleConfigValue(hy2Text, /^server:\s*(.+)$/m) ?? "vps.example.com:443";
    const sni = parseSimpleConfigValue(hy2Text, /^\s*sni:\s*(.+)$/m) ?? "example.com";
    const hy2Auth = parseSimpleConfigValue(hy2Text, /^auth:\s*(.+)$/m);
    const frpToken = parseSimpleConfigValue(frpText, /^auth\.token\s*=\s*"([^"]+)"/m);

    const subdomain = input.subdomain?.trim() || `t3-${hostSlug}.${sni.replace(/^www\./, "")}`;
    const includeCreds = input.includeCredentials === true;

    const bundle: PortableTunnelBundle = {
      version: 1,
      targetHostName: input.targetHostName.trim() || hostSlug,
      serverAddress,
      sni,
      ...(includeCreds && hy2Auth ? { hy2Auth } : { hy2Auth: "<REPLACE_WITH_HY2_AUTH>" }),
      ...(includeCreds && frpToken ? { frpToken } : { frpToken: "<REPLACE_WITH_FRP_TOKEN>" }),
      remotePort,
      localPort: 3773,
      healthUrl: `https://${subdomain}/.well-known/cobyte/environment`,
      mode: "auto",
    };

    const caddySnippet = buildCaddySnippet(subdomain, remotePort);
    const summary = `New host "${bundle.targetHostName}" -> ${subdomain} (VPS 127.0.0.1:${remotePort} -> local 127.0.0.1:3773).`;

    return {
      // @effect-diagnostics-next-line globalJsonInEffect:off - PortableTunnelBundle is a plain serializable record.
      bundleJson: JSON.stringify(bundle, null, 2),
      caddySnippet,
      summary,
    };
  });

  const importBundle = (
    input: ExternalTunnelBundleImportInput,
  ): Stream.Stream<ExternalTunnelInstallEvent, ExternalTunnelOperationError> => {
    let parsed: PortableTunnelBundle;
    try {
      const raw = JSON.parse(input.bundleJson) as Partial<PortableTunnelBundle>;
      if (raw.version !== 1 || typeof raw.remotePort !== "number") {
        return Stream.fail(
          new ExternalTunnelOperationError({
            code: "invalid_bundle",
            message: "Invalid tunnel bundle JSON (expected version: 1 and numeric remotePort).",
          }),
        );
      }
      parsed = raw as PortableTunnelBundle;
    } catch (error) {
      return Stream.fail(
        new ExternalTunnelOperationError({
          code: "invalid_bundle",
          message: `Failed to parse bundle JSON: ${error instanceof Error ? error.message : String(error)}`,
        }),
      );
    }

    const hy2Auth =
      parsed.hy2Auth && !parsed.hy2Auth.startsWith("<REPLACE_") ? parsed.hy2Auth : undefined;
    const frpToken =
      parsed.frpToken && !parsed.frpToken.startsWith("<REPLACE_") ? parsed.frpToken : undefined;

    return runInstall({
      ...(input.installDir ? { installDir: input.installDir } : {}),
      tools: input.autoInstallTools === false ? [] : ["hysteria", "frpc"],
      ...(parsed.serverAddress ? { serverAddress: parsed.serverAddress } : {}),
      ...(parsed.sni ? { sni: parsed.sni } : {}),
      ...(hy2Auth ? { hy2Auth } : {}),
      ...(frpToken ? { frpToken } : {}),
      remotePort: parsed.remotePort,
      localPort: parsed.localPort ?? 3773,
      ...(parsed.sshTarget ? { sshTarget: parsed.sshTarget } : {}),
      ...(parsed.healthUrl ? { healthUrl: parsed.healthUrl } : {}),
      ...(parsed.mode ? { mode: parsed.mode } : {}),
      autoStart: input.autoStart ?? false,
    });
  };

  return {
    getStatus: refreshStatus({ runHealthProbe: false }),
    subscribe: Effect.gen(function* () {
      const initial = yield* Ref.get(stateRef).pipe(Effect.map((s) => s.status));
      return {
        initial,
        changes: Stream.fromPubSub(pubsub),
      };
    }),
    action: (input) => {
      switch (input.action) {
        case "start":
          return startTunnel("manual");
        case "stop":
          return stopTunnel;
        case "restart":
          return restartTunnel;
        case "check":
          return refreshStatus({ runHealthProbe: true });
        case "acknowledgeAlert":
          return acknowledgeAlert;
      }
    },
    scan,
    install: runInstall,
    exportBundle,
    importBundle,
  } satisfies ExternalTunnelService["Service"];
});

export const makeLayer = (options?: ExternalTunnelServiceOptions) =>
  Layer.effect(ExternalTunnelService, make(options));

export const layer = makeLayer();
