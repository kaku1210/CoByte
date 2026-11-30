// @effect-diagnostics nodeBuiltinImport:off - Storage retention scans local userdata directories with explicit bounds.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { shouldRecommendDatabaseCompaction, type DatabaseStorageStatus } from "@cobyte/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { sweepStalePendingAttachments } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as DatabaseStorage from "./DatabaseStorage.ts";

const DAY_MS = 86_400_000;
const ORPHAN_ATTACHMENT_GRACE_MS = 60 * 60 * 1_000;

export interface StorageRetentionPolicy {
  readonly logsMaxAgeDays: number;
  readonly logsMaxBytes: number;
  readonly attachmentsSoftCapBytes: number;
  readonly dbWarningBytes: number;
  readonly orphanAttachmentGraceMs: number;
}

export const DEFAULT_STORAGE_RETENTION_POLICY: StorageRetentionPolicy = {
  logsMaxAgeDays: 14,
  logsMaxBytes: 64 * 1024 * 1024,
  attachmentsSoftCapBytes: 256 * 1024 * 1024,
  dbWarningBytes: 512 * 1024 * 1024,
  orphanAttachmentGraceMs: ORPHAN_ATTACHMENT_GRACE_MS,
};

export interface StorageRetentionBucketStats {
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly protectedFileCount: number;
  readonly overSoftCap: boolean;
}

export interface StorageRetentionDatabaseDiagnostics {
  readonly dbBytes: number;
  readonly walBytes: number;
  readonly shmBytes: number;
  readonly totalBytes: number;
  readonly overWarningCap: boolean;
  readonly reclaimRecommended: boolean;
  readonly databaseStorageStatus: DatabaseStorageStatus | null;
}

export interface StorageRetentionDiagnostics {
  readonly evaluatedAt: string;
  readonly policy: StorageRetentionPolicy;
  readonly logs: StorageRetentionBucketStats;
  readonly attachments: StorageRetentionBucketStats;
  readonly database: StorageRetentionDatabaseDiagnostics;
}

export interface StorageRetentionSweepReport {
  readonly sweptAt: string;
  readonly removedLogFiles: number;
  readonly reclaimedLogBytes: number;
  readonly protectedAuditFilesKept: number;
  readonly removedPendingAttachments: number;
  readonly removedOrphanAttachments: number;
  readonly reclaimedAttachmentBytes: number;
  readonly diagnosticsAfter: StorageRetentionDiagnostics;
}

interface ScannedFile {
  readonly path: string;
  readonly relativePath: string;
  readonly baseName: string;
  readonly size: number;
  readonly mtimeMs: number;
}

/**
 * Hash-chained security audit logs (`control-plane-audit.jsonl`, `egress-audit.jsonl`,
 * rotated `.bak` segments, and audit index/rotation metadata) are never pruned by routine
 * log retention caps.
 */
export function isProtectedAuditLogFile(relativeOrBasePath: string): boolean {
  const baseName = NodePath.basename(relativeOrBasePath).toLowerCase();
  if (baseName.includes("control-plane-audit")) return true;
  if (baseName.includes("egress-audit")) return true;
  if (baseName.includes("audit-index")) return true;
  if (baseName.includes("audit-rotation")) return true;
  if (/audit.*\.jsonl(?:\.\d+\.bak)?$/i.test(baseName)) return true;
  return false;
}

async function scanDirectoryFiles(rootDir: string): Promise<ScannedFile[]> {
  if (!NodeFS.existsSync(rootDir)) return [];
  const results: ScannedFile[] = [];
  const stack: Array<{ readonly dir: string; readonly relPrefix: string }> = [
    { dir: rootDir, relPrefix: "" },
  ];

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) break;
    let entries: NodeFS.Dirent[];
    try {
      entries = await NodeFSP.readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = NodePath.join(current.dir, entry.name);
      const relPath = current.relPrefix ? `${current.relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        stack.push({ dir: fullPath, relPrefix: relPath });
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        const stat = await NodeFSP.stat(fullPath);
        results.push({
          path: fullPath,
          relativePath: relPath,
          baseName: entry.name,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        });
      } catch {
        continue;
      }
    }
  }
  return results;
}

async function fileSizeIfExists(filePath: string): Promise<number> {
  try {
    const stat = await NodeFSP.stat(filePath);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

export async function inspectStorageRetention(input: {
  readonly logsDir: string;
  readonly attachmentsDir: string;
  readonly dbPath: string;
  readonly policy?: Partial<StorageRetentionPolicy>;
  readonly databaseStorageStatus?: DatabaseStorageStatus | null;
  readonly nowMs: number;
}): Promise<StorageRetentionDiagnostics> {
  const policy: StorageRetentionPolicy = {
    ...DEFAULT_STORAGE_RETENTION_POLICY,
    ...input.policy,
  };
  const nowMs = input.nowMs;
  const [logFiles, attachmentFiles, dbBytes, walBytes, shmBytes] = await Promise.all([
    scanDirectoryFiles(input.logsDir),
    scanDirectoryFiles(input.attachmentsDir),
    fileSizeIfExists(input.dbPath),
    fileSizeIfExists(`${input.dbPath}-wal`),
    fileSizeIfExists(`${input.dbPath}-shm`),
  ]);

  let logBytes = 0;
  let protectedLogCount = 0;
  for (const file of logFiles) {
    logBytes += file.size;
    if (isProtectedAuditLogFile(file.relativePath)) {
      protectedLogCount += 1;
    }
  }

  let attachmentBytes = 0;
  for (const file of attachmentFiles) {
    attachmentBytes += file.size;
  }

  const totalDbBytes = dbBytes + walBytes + shmBytes;
  const dbStatus = input.databaseStorageStatus ?? null;
  const reclaimRecommended =
    (dbStatus !== null && shouldRecommendDatabaseCompaction(dbStatus)) ||
    totalDbBytes > policy.dbWarningBytes;

  return {
    evaluatedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
    policy,
    logs: {
      fileCount: logFiles.length,
      totalBytes: logBytes,
      protectedFileCount: protectedLogCount,
      overSoftCap: logBytes > policy.logsMaxBytes,
    },
    attachments: {
      fileCount: attachmentFiles.length,
      totalBytes: attachmentBytes,
      protectedFileCount: 0,
      overSoftCap: attachmentBytes > policy.attachmentsSoftCapBytes,
    },
    database: {
      dbBytes,
      walBytes,
      shmBytes,
      totalBytes: totalDbBytes,
      overWarningCap: totalDbBytes > policy.dbWarningBytes,
      reclaimRecommended,
      databaseStorageStatus: dbStatus,
    },
  };
}

/**
 * Enforces `~/.cobyte/userdata` retention soft caps for routine logs and unreferenced orphan attachments,
 * while hard-protecting hash-chained audit logs and reporting SQLite/WAL sizes without unapproved compaction.
 */
export async function runStorageRetentionSweep(input: {
  readonly logsDir: string;
  readonly attachmentsDir: string;
  readonly dbPath: string;
  readonly policy?: Partial<StorageRetentionPolicy>;
  readonly referencedAttachmentIds?: ReadonlySet<string>;
  readonly databaseStorageStatus?: DatabaseStorageStatus | null;
  readonly nowMs: number;
}): Promise<StorageRetentionSweepReport> {
  const policy: StorageRetentionPolicy = {
    ...DEFAULT_STORAGE_RETENTION_POLICY,
    ...input.policy,
  };
  const nowMs = input.nowMs;
  const maxAgeCutoffMs = nowMs - policy.logsMaxAgeDays * DAY_MS;

  // 1. Prune non-audit log files by age first, then oldest-first until under `logsMaxBytes`.
  const logFiles = await scanDirectoryFiles(input.logsDir);
  let protectedAuditFilesKept = 0;
  const eligibleLogs: ScannedFile[] = [];
  for (const file of logFiles) {
    if (isProtectedAuditLogFile(file.relativePath)) {
      protectedAuditFilesKept += 1;
    } else {
      eligibleLogs.push(file);
    }
  }
  eligibleLogs.sort((left, right) => left.mtimeMs - right.mtimeMs);

  let removedLogFiles = 0;
  let reclaimedLogBytes = 0;
  let remainingEligibleBytes = eligibleLogs.reduce((acc, file) => acc + file.size, 0);

  for (const file of eligibleLogs) {
    const expired = file.mtimeMs < maxAgeCutoffMs;
    const overCap = remainingEligibleBytes > policy.logsMaxBytes;
    if (!expired && !overCap) continue;
    try {
      await NodeFSP.rm(file.path, { force: true });
      removedLogFiles += 1;
      reclaimedLogBytes += file.size;
      remainingEligibleBytes = Math.max(0, remainingEligibleBytes - file.size);
    } catch {
      // File may be open/locked on Windows; skip cleanly without crashing.
    }
  }

  // 2. Sweep stale pending uploads (reusing attachmentStore.ts), then prune oldest orphan attachments if over soft cap.
  const removedPendingAttachments = sweepStalePendingAttachments({
    attachmentsDir: input.attachmentsDir,
    nowMs,
  }).deleted;
  let removedOrphanAttachments = 0;
  let reclaimedAttachmentBytes = 0;

  const attachmentFiles = await scanDirectoryFiles(input.attachmentsDir);
  let totalAttachmentBytes = attachmentFiles.reduce((acc, file) => acc + file.size, 0);
  if (totalAttachmentBytes > policy.attachmentsSoftCapBytes) {
    const referenced = input.referencedAttachmentIds ?? new Set<string>();
    const orphanCandidates = attachmentFiles
      .filter((file) => {
        if (nowMs - file.mtimeMs < policy.orphanAttachmentGraceMs) return false;
        const stem = NodePath.parse(file.baseName).name;
        if (referenced.has(file.baseName) || referenced.has(stem)) return false;
        return true;
      })
      .toSorted((left, right) => left.mtimeMs - right.mtimeMs);

    for (const candidate of orphanCandidates) {
      if (totalAttachmentBytes <= policy.attachmentsSoftCapBytes) break;
      try {
        await NodeFSP.rm(candidate.path, { force: true });
        removedOrphanAttachments += 1;
        reclaimedAttachmentBytes += candidate.size;
        totalAttachmentBytes = Math.max(0, totalAttachmentBytes - candidate.size);
      } catch {
        // Skip locked file cleanly.
      }
    }
  }

  const diagnosticsAfter = await inspectStorageRetention({
    logsDir: input.logsDir,
    attachmentsDir: input.attachmentsDir,
    dbPath: input.dbPath,
    policy,
    databaseStorageStatus: input.databaseStorageStatus ?? null,
    nowMs,
  });

  return {
    sweptAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
    removedLogFiles,
    reclaimedLogBytes,
    protectedAuditFilesKept,
    removedPendingAttachments,
    removedOrphanAttachments,
    reclaimedAttachmentBytes,
    diagnosticsAfter,
  };
}

export class StorageRetentionService extends Context.Service<
  StorageRetentionService,
  {
    readonly inspect: (
      policyOverride?: Partial<StorageRetentionPolicy>,
    ) => Effect.Effect<StorageRetentionDiagnostics>;
    readonly sweep: (options?: {
      readonly policyOverride?: Partial<StorageRetentionPolicy>;
      readonly referencedAttachmentIds?: ReadonlySet<string>;
    }) => Effect.Effect<StorageRetentionSweepReport>;
  }
>()("cobyte/persistence/StorageRetentionService") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const databaseStorage = Option.getOrUndefined(
    yield* Effect.serviceOption(DatabaseStorage.DatabaseStorage),
  );

  const readLatestDbStatus = Effect.gen(function* () {
    if (!databaseStorage) return null;
    const latest = yield* databaseStorage.status.pipe(
      Stream.take(1),
      Stream.runHead,
      Effect.timeoutOption("2 seconds"),
      Effect.orElseSucceed(() => Option.none<Option.Option<DatabaseStorageStatus | null>>()),
    );
    return Option.isSome(latest) && Option.isSome(latest.value) ? latest.value.value : null;
  });

  const inspect: Context.Service.Shape<typeof StorageRetentionService>["inspect"] = Effect.fn(
    "StorageRetentionService.inspect",
  )(function* (policyOverride?: Partial<StorageRetentionPolicy>) {
    const nowMs = yield* Clock.currentTimeMillis;
    const databaseStorageStatus = yield* readLatestDbStatus;
    return yield* Effect.promise(() =>
      inspectStorageRetention({
        logsDir: config.logsDir,
        attachmentsDir: config.attachmentsDir,
        dbPath: config.dbPath,
        ...(policyOverride ? { policy: policyOverride } : {}),
        databaseStorageStatus,
        nowMs,
      }),
    );
  });

  const sweep: Context.Service.Shape<typeof StorageRetentionService>["sweep"] = Effect.fn(
    "StorageRetentionService.sweep",
  )(function* (options?: {
    readonly policyOverride?: Partial<StorageRetentionPolicy>;
    readonly referencedAttachmentIds?: ReadonlySet<string>;
  }) {
    const nowMs = yield* Clock.currentTimeMillis;
    const databaseStorageStatus = yield* readLatestDbStatus;
    return yield* Effect.promise(() =>
      runStorageRetentionSweep({
        logsDir: config.logsDir,
        attachmentsDir: config.attachmentsDir,
        dbPath: config.dbPath,
        ...(options?.policyOverride ? { policy: options.policyOverride } : {}),
        ...(options?.referencedAttachmentIds
          ? { referencedAttachmentIds: options.referencedAttachmentIds }
          : {}),
        databaseStorageStatus,
        nowMs,
      }),
    );
  });

  return StorageRetentionService.of({ inspect, sweep });
});

export const layer = Layer.effect(StorageRetentionService, make);
