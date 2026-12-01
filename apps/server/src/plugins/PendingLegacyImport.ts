// @effect-diagnostics nodeBuiltinImport:off -- Restore previously approved pending database snapshots before opening SQLite.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const PENDING_STATE_DB_FILENAME = "statev2.sqlite.pending-import";
const PENDING_USAGE_DB_FILENAME = "usage-estimates.sqlite.pending-import";

function promotePendingSqliteFile(
  stateDir: string,
  pendingFilename: string,
  targetFilename: string,
): boolean {
  const stagedPath = NodePath.join(stateDir, pendingFilename);
  const targetDb = NodePath.join(stateDir, targetFilename);
  // Sweep orphaned vacuum-tmp artifacts left by an interrupted or locked live import.
  for (const staleTmp of [`${targetDb}.vacuum-tmp`, `${stagedPath}.vacuum-tmp`]) {
    if (NodeFS.existsSync(staleTmp)) {
      NodeFS.rmSync(staleTmp, { force: true });
    }
  }
  if (!NodeFS.existsSync(stagedPath)) return false;
  if (NodeFS.existsSync(targetDb)) {
    NodeFS.copyFileSync(targetDb, `${targetDb}.pre-import.bak`);
    for (const suffix of ["-wal", "-shm"]) {
      const sidecar = `${targetDb}${suffix}`;
      if (NodeFS.existsSync(sidecar)) {
        NodeFS.rmSync(sidecar, { force: true });
      }
    }
  }
  NodeFS.renameSync(stagedPath, targetDb);
  return true;
}

/**
 * Promotes staged `statev2.sqlite.pending-import` and `usage-estimates.sqlite.pending-import`
 * snapshots before CoByte opens its SQLite databases.
 */
export function applyPendingStateDbImportIfPresent(stateDir: string): boolean {
  const promotedState = promotePendingSqliteFile(
    stateDir,
    PENDING_STATE_DB_FILENAME,
    "statev2.sqlite",
  );
  const promotedUsage = promotePendingSqliteFile(
    stateDir,
    PENDING_USAGE_DB_FILENAME,
    "usage-estimates.sqlite",
  );
  return promotedState || promotedUsage;
}
