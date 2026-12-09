// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@cobyte/shared/HostProcess";
import { SpawnExecutableResolution } from "@cobyte/shared/shell";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

/** Node 20.12+ cannot spawn Windows launcher scripts without a shell; the SDK cannot use these as executables. */
const WINDOWS_SHIM_EXTENSIONS: ReadonlySet<string> = new Set([".cmd", ".bat", ".ps1"]);

export const isWindowsClaudeLauncherShimPath = (filePath: string): boolean =>
  WINDOWS_SHIM_EXTENSIONS.has(NodePath.win32.extname(filePath).toLowerCase());

/**
 * npm: new packages provide bin/claude.exe; older ones need a JavaScript runtime for cli.js.
 * WinGet: Links\claude.cmd forwards to the package's native executable under ..\Packages.
 */
const PACKAGE_ENTRY_CANDIDATES = [
  ["node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"],
  ["node_modules", "@anthropic-ai", "claude-code", "cli.js"],
  ["..", "Packages", "Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe", "claude.exe"],
] as const;

const WINDOWS_PE_MAGIC_M = 0x4d;
const WINDOWS_PE_MAGIC_Z = 0x5a;
const MISSING_NATIVE_STUB_MARKERS = [
  "claude native binary not installed",
  "@anthropic-ai/claude-code/install.cjs",
] as const;

const CLAUDE_EXECUTABLE_RESOLUTION_CACHE_TTL_MS = 30_000;
const CLAUDE_EXECUTABLE_RESOLUTION_CACHE_MAX_ENTRIES = 64;

export type ExecutableFileCheck = (filePath: string) => boolean | Promise<boolean>;
type MissingNativeStubCheck = (filePath: string) => boolean | Promise<boolean>;

async function isExistingFileAsync(filePath: string): Promise<boolean> {
  try {
    return (await NodeFS.promises.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

function isMissingNativeStubHeader(header: Buffer, bytesRead: number): boolean {
  // Valid Windows PE executables always begin with the MZ DOS header.
  if (bytesRead >= 2 && header[0] === WINDOWS_PE_MAGIC_M && header[1] === WINDOWS_PE_MAGIC_Z) {
    return false;
  }
  const text = header.subarray(0, bytesRead).toString("utf8");
  return MISSING_NATIVE_STUB_MARKERS.some((marker) => text.includes(marker));
}

/**
 * `@anthropic-ai/claude-code` ships a POSIX shell stub at `bin/claude.exe` until
 * postinstall replaces it with the platform optionalDependency's PE binary.
 */
export function isWindowsClaudeMissingNativeStub(filePath: string): boolean {
  if (NodePath.win32.extname(filePath).toLowerCase() !== ".exe") {
    return false;
  }
  let fd: number | undefined;
  try {
    const stat = NodeFS.statSync(filePath);
    if (!stat.isFile()) return false;
    const probeLength = Math.min(stat.size, 512);
    if (probeLength === 0) return true;
    fd = NodeFS.openSync(filePath, "r");
    const header = Buffer.alloc(probeLength);
    const bytesRead = NodeFS.readSync(fd, header, 0, probeLength, 0);
    return isMissingNativeStubHeader(header, bytesRead);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // Ignore descriptor close errors after probing.
      }
    }
  }
}

/** Async stub probe so large Windows `.exe` reads/Defender scans never stall the server event loop. */
export async function isWindowsClaudeMissingNativeStubAsync(filePath: string): Promise<boolean> {
  if (NodePath.win32.extname(filePath).toLowerCase() !== ".exe") {
    return false;
  }
  let handle: NodeFS.promises.FileHandle | undefined;
  try {
    const stat = await NodeFS.promises.stat(filePath);
    if (!stat.isFile()) return false;
    const probeLength = Math.min(stat.size, 512);
    if (probeLength === 0) return true;
    handle = await NodeFS.promises.open(filePath, "r");
    const header = Buffer.alloc(probeLength);
    const { bytesRead } = await handle.read(header, 0, probeLength, 0);
    return isMissingNativeStubHeader(header, bytesRead);
  } catch {
    return false;
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // Ignore descriptor close errors after probing.
      }
    }
  }
}

export const ClaudeExecutableFileCheck = Context.Reference<ExecutableFileCheck>(
  "server/provider/Drivers/ClaudeExecutableFileCheck",
  {
    defaultValue: () => isExistingFileAsync,
  },
);

export const ClaudeMissingNativeStubCheck = Context.Reference<MissingNativeStubCheck>(
  "server/provider/Drivers/ClaudeMissingNativeStubCheck",
  {
    defaultValue: () => isWindowsClaudeMissingNativeStubAsync,
  },
);

interface ClaudeExecutableResolution {
  readonly sdkExecutablePath: string;
  readonly cliExecutablePath: string;
  readonly brokenNpmStubPath: string | undefined;
  readonly fellBackOnPath: boolean;
}

interface ClaudeExecutableResolutionCacheEntry {
  readonly resolution: ClaudeExecutableResolution;
  readonly expiresAtMs: number;
}

let claudeResolutionDepIdCount = 0;
const claudeResolutionDepIds = new WeakMap<object, number>();
const claudeExecutableResolutionCache = new Map<string, ClaudeExecutableResolutionCacheEntry>();
const claudeExecutableResolutionInFlight = new Map<
  string,
  Deferred.Deferred<ClaudeExecutableResolution, "aborted">
>();

function claudeResolutionDepId(dep: object): number {
  const existing = claudeResolutionDepIds.get(dep);
  if (existing !== undefined) return existing;
  const next = claudeResolutionDepIdCount++;
  claudeResolutionDepIds.set(dep, next);
  return next;
}

function readCaseInsensitiveEnv(environment: NodeJS.ProcessEnv, targetUpperKey: string): string {
  for (const [key, value] of Object.entries(environment)) {
    if (key.toUpperCase() === targetUpperKey && typeof value === "string") {
      return value;
    }
  }
  return "";
}

function writeClaudeExecutableResolutionCache(
  cacheKey: string,
  resolution: ClaudeExecutableResolution,
  nowMs: number,
): void {
  if (claudeExecutableResolutionCache.has(cacheKey)) {
    claudeExecutableResolutionCache.delete(cacheKey);
  } else if (
    claudeExecutableResolutionCache.size >= CLAUDE_EXECUTABLE_RESOLUTION_CACHE_MAX_ENTRIES
  ) {
    const oldestKey = claudeExecutableResolutionCache.keys().next().value;
    if (oldestKey !== undefined) {
      claudeExecutableResolutionCache.delete(oldestKey);
    }
  }
  claudeExecutableResolutionCache.set(cacheKey, {
    resolution,
    expiresAtMs: nowMs + CLAUDE_EXECUTABLE_RESOLUTION_CACHE_TTL_MS,
  });
}

function normalizeWin32Dir(directory: string): string {
  return NodePath.win32
    .resolve(directory)
    .replace(/[\\/]+$/, "")
    .toLowerCase();
}

function environmentWithoutPathDirs(
  environment: NodeJS.ProcessEnv,
  excludedDirs: ReadonlySet<string>,
): { readonly env: NodeJS.ProcessEnv; readonly removedAny: boolean } {
  let removedAny = false;
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(environment)) {
    if (key.toUpperCase() === "PATH" && typeof value === "string") {
      const kept = value.split(";").filter((entry) => {
        const trimmed = entry.trim().replace(/^"+|"+$/g, "");
        if (!trimmed) return false;
        const excluded = excludedDirs.has(normalizeWin32Dir(trimmed));
        if (excluded) removedAny = true;
        return !excluded;
      });
      next[key] = kept.join(";");
    } else {
      next[key] = value;
    }
  }
  return { env: next, removedAny };
}

const resolveWindowsClaudeExecutableUncached = Effect.fnUntraced(function* (
  binaryPath: string,
  environment: NodeJS.ProcessEnv,
  resolveExecutable: (
    command: string,
    platform: NodeJS.Platform,
    env: NodeJS.ProcessEnv,
  ) => string | undefined | Promise<string | undefined>,
  isFile: ExecutableFileCheck,
  isMissingNativeStub: MissingNativeStubCheck,
): Effect.fn.Return<ClaudeExecutableResolution> {
  const isBareCommand = !binaryPath.includes("/") && !binaryPath.includes("\\");
  const excludedDirs = new Set<string>();
  let searchEnv = environment;
  let firstBrokenStubPath: string | undefined;

  while (true) {
    const resolved = yield* Effect.promise(async () =>
      resolveExecutable(binaryPath, "win32", searchEnv),
    );
    if (!resolved) {
      break;
    }

    const resolvedDirKey = normalizeWin32Dir(NodePath.win32.dirname(resolved));
    if (excludedDirs.has(resolvedDirKey)) {
      break;
    }

    const extension = NodePath.win32.extname(resolved).toLowerCase();
    if (!WINDOWS_SHIM_EXTENSIONS.has(extension)) {
      if (yield* Effect.promise(async () => isMissingNativeStub(resolved))) {
        firstBrokenStubPath ??= resolved;
        if (isBareCommand) {
          excludedDirs.add(resolvedDirKey);
          const filtered = environmentWithoutPathDirs(environment, excludedDirs);
          if (filtered.removedAny) {
            searchEnv = filtered.env;
            continue;
          }
        }
        break;
      }
      const fellBackOnPath = firstBrokenStubPath !== undefined;
      if (fellBackOnPath) {
        yield* Effect.logWarning(
          "Skipped broken Windows Claude CLI missing-native-binary stub and fell back to another executable on PATH.",
          { brokenNpmStubPath: firstBrokenStubPath, fallbackExecutablePath: resolved },
        );
      }
      return {
        sdkExecutablePath: resolved,
        cliExecutablePath: fellBackOnPath ? resolved : binaryPath,
        brokenNpmStubPath: firstBrokenStubPath,
        fellBackOnPath,
      };
    }

    const shimDirectory = NodePath.win32.dirname(resolved);
    let shimHitBrokenStub = false;
    for (const entrySegments of PACKAGE_ENTRY_CANDIDATES) {
      const candidate = NodePath.win32.join(shimDirectory, ...entrySegments);
      if (yield* Effect.promise(async () => isMissingNativeStub(candidate))) {
        firstBrokenStubPath ??= candidate;
        shimHitBrokenStub = true;
        continue;
      }
      if (yield* Effect.promise(async () => isFile(candidate))) {
        const fellBackOnPath = firstBrokenStubPath !== undefined;
        const cliExecutablePath = fellBackOnPath
          ? NodePath.win32.extname(candidate).toLowerCase() === ".exe"
            ? candidate
            : resolved
          : binaryPath;
        if (fellBackOnPath) {
          yield* Effect.logWarning(
            "Skipped broken Windows Claude CLI missing-native-binary stub and fell back to another executable on PATH.",
            { brokenNpmStubPath: firstBrokenStubPath, fallbackExecutablePath: candidate },
          );
        }
        return {
          sdkExecutablePath: candidate,
          cliExecutablePath,
          brokenNpmStubPath: firstBrokenStubPath,
          fellBackOnPath,
        };
      }
    }

    if (shimHitBrokenStub && isBareCommand) {
      excludedDirs.add(resolvedDirKey);
      const filtered = environmentWithoutPathDirs(environment, excludedDirs);
      if (filtered.removedAny) {
        searchEnv = filtered.env;
        continue;
      }
      break;
    }

    if (!shimHitBrokenStub) {
      yield* Effect.logWarning(
        "Claude launcher shim resolved but no known package entry was found next to it; the Claude Agent SDK cannot spawn launcher scripts directly.",
        { binaryPath, resolvedShimPath: resolved },
      );
    }
    break;
  }

  return {
    sdkExecutablePath: binaryPath,
    cliExecutablePath: binaryPath,
    brokenNpmStubPath: firstBrokenStubPath,
    fellBackOnPath: false,
  };
});

/**
 * Resolves the Windows Claude executable for both the SDK and CLI callers, skipping
 * broken npm missing-native-binary placeholder stubs when another valid `claude` exists on PATH.
 */
export const inspectClaudeExecutableResolution = Effect.fn("inspectClaudeExecutableResolution")(
  function* (
    binaryPath: string,
    environment: NodeJS.ProcessEnv,
  ): Effect.fn.Return<ClaudeExecutableResolution> {
    const platform = yield* HostProcess.Platform;
    if (platform !== "win32") {
      return {
        sdkExecutablePath: binaryPath,
        cliExecutablePath: binaryPath,
        brokenNpmStubPath: undefined,
        fellBackOnPath: false,
      };
    }

    const resolveExecutable = yield* SpawnExecutableResolution;
    const isFile = yield* ClaudeExecutableFileCheck;
    const isMissingNativeStub = yield* ClaudeMissingNativeStubCheck;
    const cacheKey = [
      binaryPath,
      readCaseInsensitiveEnv(environment, "PATH"),
      readCaseInsensitiveEnv(environment, "PATHEXT"),
      String(claudeResolutionDepId(resolveExecutable)),
      String(claudeResolutionDepId(isFile)),
      String(claudeResolutionDepId(isMissingNativeStub)),
    ].join("\0");

    while (true) {
      const nowMs = yield* Clock.currentTimeMillis;
      const cached = claudeExecutableResolutionCache.get(cacheKey);
      if (cached !== undefined) {
        if (cached.expiresAtMs > nowMs) {
          return cached.resolution;
        }
        claudeExecutableResolutionCache.delete(cacheKey);
      }

      const existingInFlight = claudeExecutableResolutionInFlight.get(cacheKey);
      if (existingInFlight !== undefined) {
        const joined = yield* Deferred.await(existingInFlight).pipe(Effect.result);
        if (joined._tag === "Success") {
          return joined.success;
        }
        continue;
      }

      const leaderDeferred = yield* Deferred.make<ClaudeExecutableResolution, "aborted">();
      claudeExecutableResolutionInFlight.set(cacheKey, leaderDeferred);
      return yield* resolveWindowsClaudeExecutableUncached(
        binaryPath,
        environment,
        resolveExecutable,
        isFile,
        isMissingNativeStub,
      ).pipe(
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            if (claudeExecutableResolutionInFlight.get(cacheKey) === leaderDeferred) {
              claudeExecutableResolutionInFlight.delete(cacheKey);
            }
            if (Exit.isSuccess(exit)) {
              const completedAtMs = yield* Clock.currentTimeMillis;
              writeClaudeExecutableResolutionCache(cacheKey, exit.value, completedAtMs);
              yield* Deferred.succeed(leaderDeferred, exit.value);
            } else {
              yield* Deferred.fail(leaderDeferred, "aborted");
            }
          }),
        ),
      );
    }
  },
);

/** On Windows the SDK skips shell and PATH/PATHEXT lookup: bare names and .cmd shims fail. */
export const resolveClaudeSdkExecutablePath = Effect.fn("resolveClaudeSdkExecutablePath")(
  function* (binaryPath: string, environment: NodeJS.ProcessEnv): Effect.fn.Return<string> {
    return (yield* inspectClaudeExecutableResolution(binaryPath, environment)).sdkExecutablePath;
  },
);

/** Resolves a CLI executable path for direct spawning, falling back past broken Windows npm stubs. */
export const resolveClaudeCliExecutablePath = Effect.fn("resolveClaudeCliExecutablePath")(
  function* (binaryPath: string, environment: NodeJS.ProcessEnv): Effect.fn.Return<string> {
    return (yield* inspectClaudeExecutableResolution(binaryPath, environment)).cliExecutablePath;
  },
);

/**
 * Returns an effect reading the real path of the installed Claude binary.
 * Updates repoint the installed link to a new version file, so comparing this
 * detects when a live CLI process was started from an older version.
 */
export const claudeProgramReader = Effect.fn("claudeProgramReader")(function* (
  binaryPath: string,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<Effect.Effect<string | undefined>> {
  const platform = yield* HostProcess.Platform;
  const resolveExecutable = yield* SpawnExecutableResolution;
  return Effect.promise(async () => {
    try {
      const resolved = await resolveExecutable(binaryPath, platform, environment);
      return resolved === undefined ? undefined : await NodeFS.promises.realpath(resolved);
    } catch {
      return undefined;
    }
  });
});

/**
 * Reports whether an update replaced the program a live CLI process started
 * from. An unreadable path on either side reports no update.
 */
export const claudeProgramWasReplaced = (
  startedFrom: string | undefined,
  now: string | undefined,
): boolean => startedFrom !== undefined && now !== undefined && startedFrom !== now;
