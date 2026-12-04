// @effect-diagnostics nodeBuiltinImport:off -- Uses NTFS hardlinks and streaming SHA-256 for fast differential local update staging.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

class LocalUpdateStagingError extends Schema.TaggedError<LocalUpdateStagingError>()(
  "LocalUpdateStagingError",
  {
    cause: Schema.Defect(),
  },
) {}

const STALE_TEMP_DIR_AGE_MS = 10 * 60 * 1000;
const STAGE_DIR_PREFIX = ".cobyte-update-stage-";
const BACKUP_DIR_PREFIX = ".cobyte-update-backup-";
const UNINSTALLER_BASENAME = "Uninstall CoByte.exe";

export interface PrepareStagedLocalUpdateInput {
  readonly unpackedSourceDir: string;
  readonly installDirectory: string;
  readonly executableName: string;
  readonly targetVersion: string;
}

export interface StagedLocalUpdateResult {
  readonly stageDirectory: string;
  readonly hardlinkedFiles: number;
  readonly copiedFiles: number;
}

function hashFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = NodeCrypto.createHash("sha256");
    const stream = NodeFS.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function filesHaveSameContent(firstPath: string, secondPath: string): Promise<boolean> {
  const [firstStat, secondStat] = await Promise.all([
    NodeFSP.stat(firstPath),
    NodeFSP.stat(secondPath),
  ]);
  if (!firstStat.isFile() || !secondStat.isFile() || firstStat.size !== secondStat.size) {
    return false;
  }
  const [firstHash, secondHash] = await Promise.all([
    hashFileSha256(firstPath),
    hashFileSha256(secondPath),
  ]);
  return firstHash === secondHash;
}

async function collectRelativeFiles(rootDir: string, prefix = ""): Promise<string[]> {
  const currentDir = prefix ? NodePath.join(rootDir, prefix) : rootDir;
  const entries = await NodeFSP.readdir(currentDir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const relative = prefix ? NodePath.join(prefix, entry.name) : entry.name;
    if (entry.isDirectory()) {
      files.push(...(await collectRelativeFiles(rootDir, relative)));
    } else if (entry.isFile()) {
      files.push(relative);
    }
  }
  return files;
}

async function pruneStaleUpdateDirs(parentDir: string, nowMs: number): Promise<void> {
  const entries = await NodeFSP.readdir(parentDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!entry.name.startsWith(STAGE_DIR_PREFIX) && !entry.name.startsWith(BACKUP_DIR_PREFIX)) {
      continue;
    }
    const fullPath = NodePath.join(parentDir, entry.name);
    const stat = await NodeFSP.stat(fullPath).catch(() => null);
    if (!stat || nowMs - stat.mtimeMs < STALE_TEMP_DIR_AGE_MS) continue;
    await NodeFSP.rm(fullPath, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function linkOrCopyFile(
  sourceFile: string,
  currentFile: string,
  destFile: string,
): Promise<"hardlinked" | "copied"> {
  await NodeFSP.mkdir(NodePath.dirname(destFile), { recursive: true });
  const identical = await filesHaveSameContent(sourceFile, currentFile).catch(() => false);
  if (identical) {
    try {
      await NodeFSP.link(currentFile, destFile);
      return "hardlinked";
    } catch {
      // Cross-volume or non-hardlink filesystem; fall through to copy.
    }
  }
  await NodeFSP.copyFile(sourceFile, destFile);
  return "copied";
}

/**
 * Prepares a complete sibling copy of the unpacked build on the same volume as the running
 * installation while CoByte stays open, hardlinking unchanged files from the current install
 * so only modified payloads are written and the post-quit switch is an instant directory rename.
 */
export const prepareStagedLocalUpdate = Effect.fn("desktop.updateCenter.prepareStagedLocalUpdate")(
  function* (input: PrepareStagedLocalUpdateInput) {
    const parentDir = NodePath.dirname(input.installDirectory);
    if (!parentDir || parentDir === input.installDirectory) {
      return Option.none<StagedLocalUpdateResult>();
    }
    const nowMs = yield* Clock.currentTimeMillis;
    const safeVersion = input.targetVersion.replace(/[^a-zA-Z0-9._-]+/g, "-");
    const stageDirectory = NodePath.join(parentDir, `${STAGE_DIR_PREFIX}${safeVersion}-${nowMs}`);

    return yield* Effect.tryPromise({
      try: async (): Promise<Option.Option<StagedLocalUpdateResult>> => {
        const sourceExe = NodePath.join(input.unpackedSourceDir, input.executableName);
        const sourceExeStat = await NodeFSP.stat(sourceExe).catch(() => null);
        if (!sourceExeStat?.isFile()) {
          return Option.none();
        }

        await pruneStaleUpdateDirs(parentDir, nowMs);
        await NodeFSP.mkdir(stageDirectory, { recursive: true });

        try {
          const relativeFiles = await collectRelativeFiles(input.unpackedSourceDir);
          if (relativeFiles.length === 0) {
            await NodeFSP.rm(stageDirectory, { recursive: true, force: true }).catch(
              () => undefined,
            );
            return Option.none();
          }

          let hardlinkedFiles = 0;
          let copiedFiles = 0;
          let nextIndex = 0;
          const workerCount = Math.min(4, relativeFiles.length);
          const workers = Array.from({ length: workerCount }, async () => {
            while (true) {
              const index = nextIndex++;
              if (index >= relativeFiles.length) break;
              const relative = relativeFiles[index]!;
              const sourceFile = NodePath.join(input.unpackedSourceDir, relative);
              const currentFile = NodePath.join(input.installDirectory, relative);
              const destFile = NodePath.join(stageDirectory, relative);
              const mode = await linkOrCopyFile(sourceFile, currentFile, destFile);
              if (mode === "hardlinked") hardlinkedFiles += 1;
              else copiedFiles += 1;
            }
          });
          await Promise.all(workers);

          // Preserve the NSIS uninstaller from the current installation if the unpacked folder lacks one.
          const currentUninstaller = NodePath.join(input.installDirectory, UNINSTALLER_BASENAME);
          const stagedUninstaller = NodePath.join(stageDirectory, UNINSTALLER_BASENAME);
          const [hasCurrentUninstaller, hasStagedUninstaller] = await Promise.all([
            NodeFSP.stat(currentUninstaller)
              .then((stat) => stat.isFile())
              .catch(() => false),
            NodeFSP.stat(stagedUninstaller)
              .then((stat) => stat.isFile())
              .catch(() => false),
          ]);
          if (hasCurrentUninstaller && !hasStagedUninstaller) {
            try {
              await NodeFSP.link(currentUninstaller, stagedUninstaller);
            } catch {
              await NodeFSP.copyFile(currentUninstaller, stagedUninstaller);
            }
          }

          // Verify key payload files exist with expected sizes before allowing a swap.
          const stagedExeStat = await NodeFSP.stat(
            NodePath.join(stageDirectory, input.executableName),
          ).catch(() => null);
          if (!stagedExeStat?.isFile() || stagedExeStat.size !== sourceExeStat.size) {
            throw new Error("Staged executable size verification failed.");
          }

          return Option.some({
            stageDirectory,
            hardlinkedFiles,
            copiedFiles,
          });
        } catch (error) {
          await NodeFSP.rm(stageDirectory, { recursive: true, force: true }).catch(() => undefined);
          throw error;
        }
      },
      catch: (cause) => new LocalUpdateStagingError({ cause }),
    }).pipe(Effect.orElseSucceed(() => Option.none<StagedLocalUpdateResult>()));
  },
);
