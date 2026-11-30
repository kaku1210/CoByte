// @effect-diagnostics nodeBuiltinImport:off - Tests operate on isolated temp directories.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  inspectStorageRetention,
  isProtectedAuditLogFile,
  runStorageRetentionSweep,
} from "./StorageRetentionService.ts";

const tempDirs: string[] = [];

async function makeTempRoot(): Promise<{
  readonly root: string;
  readonly logsDir: string;
  readonly attachmentsDir: string;
  readonly dbPath: string;
}> {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cobyte-retention-"));
  tempDirs.push(root);
  const logsDir = NodePath.join(root, "logs");
  const attachmentsDir = NodePath.join(root, "attachments");
  const dbPath = NodePath.join(root, "state.sqlite");
  await NodeFSP.mkdir(logsDir, { recursive: true });
  await NodeFSP.mkdir(attachmentsDir, { recursive: true });
  return { root, logsDir, attachmentsDir, dbPath };
}

async function writeAgedFile(filePath: string, sizeBytes: number, mtimeMs: number): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true });
  await NodeFSP.writeFile(filePath, Buffer.alloc(sizeBytes, 0x61));
  const seconds = mtimeMs / 1000;
  await NodeFSP.utimes(filePath, seconds, seconds);
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => NodeFSP.rm(dir, { recursive: true, force: true })),
  );
});

describe("StorageRetentionService", () => {
  it("recognizes hash-chained audit logs and rotation archives as protected", () => {
    expect(isProtectedAuditLogFile("control-plane-audit.jsonl")).toBe(true);
    expect(isProtectedAuditLogFile("control-plane-audit.jsonl.1730000000000.bak")).toBe(true);
    expect(isProtectedAuditLogFile("egress-audit.jsonl")).toBe(true);
    expect(isProtectedAuditLogFile("audit-rotation-index.json")).toBe(true);
    expect(isProtectedAuditLogFile("server-trace.ndjson")).toBe(false);
    expect(isProtectedAuditLogFile("provider/claude.log")).toBe(false);
  });

  it("prunes aged and over-cap routine logs while strictly preserving hash-chained audit files", async () => {
    const { logsDir, attachmentsDir, dbPath } = await makeTempRoot();
    const nowMs = Date.parse("2026-11-30T12:00:00.000Z");
    const twentyDaysAgo = nowMs - 20 * 86_400_000;
    const twoDaysAgo = nowMs - 2 * 86_400_000;
    const oneDayAgo = nowMs - 1 * 86_400_000;

    // Protected audit files are older than 14d AND larger than cap — must NEVER be deleted.
    await writeAgedFile(NodePath.join(logsDir, "control-plane-audit.jsonl"), 2048, twentyDaysAgo);
    await writeAgedFile(
      NodePath.join(logsDir, "control-plane-audit.jsonl.1700000000000.bak"),
      2048,
      twentyDaysAgo,
    );
    // Routine logs: one expired, two recent exceeding 1024-byte cap.
    await writeAgedFile(NodePath.join(logsDir, "old-trace.log"), 500, twentyDaysAgo);
    await writeAgedFile(NodePath.join(logsDir, "older-routine.log"), 800, twoDaysAgo);
    await writeAgedFile(NodePath.join(logsDir, "newest-routine.log"), 700, oneDayAgo);

    const report = await runStorageRetentionSweep({
      logsDir,
      attachmentsDir,
      dbPath,
      nowMs,
      policy: { logsMaxAgeDays: 14, logsMaxBytes: 1024 },
    });

    expect(report.protectedAuditFilesKept).toBe(2);
    expect(report.removedLogFiles).toBe(2); // old-trace.log + older-routine.log
    expect(report.reclaimedLogBytes).toBe(1300);
    expect(NodeFS.existsSync(NodePath.join(logsDir, "control-plane-audit.jsonl"))).toBe(true);
    expect(
      NodeFS.existsSync(NodePath.join(logsDir, "control-plane-audit.jsonl.1700000000000.bak")),
    ).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(logsDir, "old-trace.log"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(logsDir, "older-routine.log"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(logsDir, "newest-routine.log"))).toBe(true);
  });

  it("prunes oldest unreferenced orphan attachments above soft cap while keeping referenced and recent files", async () => {
    const { logsDir, attachmentsDir, dbPath } = await makeTempRoot();
    const nowMs = Date.parse("2026-11-30T12:00:00.000Z");
    const fiveHoursAgo = nowMs - 5 * 3_600_000;
    const threeHoursAgo = nowMs - 3 * 3_600_000;
    const tenMinutesAgo = nowMs - 10 * 60_000;

    await writeAgedFile(NodePath.join(attachmentsDir, "referenced-1.png"), 600, fiveHoursAgo);
    await writeAgedFile(NodePath.join(attachmentsDir, "orphan-old.png"), 700, fiveHoursAgo);
    await writeAgedFile(NodePath.join(attachmentsDir, "orphan-newer.png"), 500, threeHoursAgo);
    await writeAgedFile(NodePath.join(attachmentsDir, "in-flight.png"), 400, tenMinutesAgo);

    const report = await runStorageRetentionSweep({
      logsDir,
      attachmentsDir,
      dbPath,
      nowMs,
      referencedAttachmentIds: new Set(["referenced-1"]),
      policy: {
        attachmentsSoftCapBytes: 1600,
        orphanAttachmentGraceMs: 60 * 60 * 1_000,
      },
    });

    // Total starts at 2200 -> removing orphan-old (700) brings total to 1500 <= 1600.
    expect(report.removedOrphanAttachments).toBe(1);
    expect(report.reclaimedAttachmentBytes).toBe(700);
    expect(NodeFS.existsSync(NodePath.join(attachmentsDir, "referenced-1.png"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(attachmentsDir, "orphan-old.png"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(attachmentsDir, "orphan-newer.png"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(attachmentsDir, "in-flight.png"))).toBe(true);
  });

  it("reports SQLite + WAL + SHM sizes and flags reclaimRecommended over warning cap", async () => {
    const { logsDir, attachmentsDir, dbPath } = await makeTempRoot();
    const nowMs = Date.parse("2026-11-30T12:00:00.000Z");
    await writeAgedFile(dbPath, 3000, nowMs);
    await writeAgedFile(`${dbPath}-wal`, 1500, nowMs);
    await writeAgedFile(`${dbPath}-shm`, 500, nowMs);

    const diagnostics = await inspectStorageRetention({
      logsDir,
      attachmentsDir,
      dbPath,
      nowMs,
      policy: { dbWarningBytes: 4000 },
    });

    expect(diagnostics.database.dbBytes).toBe(3000);
    expect(diagnostics.database.walBytes).toBe(1500);
    expect(diagnostics.database.shmBytes).toBe(500);
    expect(diagnostics.database.totalBytes).toBe(5000);
    expect(diagnostics.database.overWarningCap).toBe(true);
    expect(diagnostics.database.reclaimRecommended).toBe(true);
  });
});
