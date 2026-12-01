// @effect-diagnostics nodeBuiltinImport:off -- Persists and reads upstream-ledger.jsonl via node:fs.
// @effect-diagnostics globalDate:off -- Fallback timestamp stamps triage entries when caller omits recordedAt.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { UpstreamChangeInput } from "./policy.ts";
import type { AbsorptionStrategy, UpstreamClass, UpstreamClassification } from "./triage.ts";

export type UpstreamLedgerDecision =
  | "pending_review"
  | "queued_stage2"
  | "needs_plugin_eval"
  | "ported"
  | "ported_as_plugin"
  | "skipped";

export interface UpstreamBaselineRecord {
  readonly schemaVersion: number;
  readonly kind: "baseline";
  readonly upstreamRepo: string;
  readonly secondaryUpstream?: string | undefined;
  readonly upstreamCommit: string;
  readonly upstreamRelease?: string | undefined;
  readonly syncPolicy?: string | undefined;
  readonly recordedAt: string;
  readonly note?: string | undefined;
}

export interface UpstreamLocalDivergenceRecord {
  readonly schemaVersion: number;
  readonly kind: "local-divergence";
  readonly upstreamCommit: string;
  readonly baseline?: string | undefined;
  readonly change?: string | undefined;
  readonly file: string;
  readonly reason: string;
  readonly regression?: string | undefined;
}

export interface UpstreamLedgerEntry {
  readonly prSha: string;
  readonly prNumber?: number | undefined;
  readonly title: string;
  readonly classification: UpstreamClass;
  readonly strategy: AbsorptionStrategy;
  readonly dClassHits: ReadonlyArray<string>;
  readonly touchedSeams: ReadonlyArray<string>;
  readonly recordedAt: string;
  readonly notes?: string | undefined;
  readonly schemaVersion?: number | undefined;
  readonly kind?: "triage" | undefined;
  readonly upstreamRepo?: string | undefined;
  readonly sourceKind?: "pr" | "commit" | undefined;
  readonly url?: string | undefined;
  readonly author?: string | undefined;
  readonly decision?: UpstreamLedgerDecision | undefined;
  readonly reason?: string | undefined;
  readonly targetPlugin?: string | undefined;
  readonly localCommit?: string | undefined;
  readonly verifiedWith?: string | undefined;
  readonly processedAt?: string | undefined;
  readonly upstreamTimestamp?: string | undefined;
}

export interface UpstreamLedgerDocument {
  readonly baseline?: UpstreamBaselineRecord | undefined;
  readonly localDivergences: ReadonlyArray<UpstreamLocalDivergenceRecord>;
  readonly triageEntries: ReadonlyArray<UpstreamLedgerEntry>;
  readonly knownPrShas: ReadonlySet<string>;
  readonly divergedFiles: ReadonlySet<string>;
  readonly watermarkIso?: string | undefined;
  readonly malformedLines: ReadonlyArray<{ readonly line: number; readonly error: string }>;
}

export function normalizePrSha(sha: string): string {
  return sha.trim().toLowerCase();
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isBaselineRecord(
  record: Record<string, unknown>,
): record is UpstreamBaselineRecord & Record<string, unknown> {
  return (
    record.kind === "baseline" &&
    typeof record.upstreamRepo === "string" &&
    typeof record.upstreamCommit === "string"
  );
}

function isLocalDivergenceRecord(
  record: Record<string, unknown>,
): record is UpstreamLocalDivergenceRecord & Record<string, unknown> {
  return record.kind === "local-divergence" && typeof record.file === "string";
}

function isTriageEntry(
  record: Record<string, unknown>,
): record is UpstreamLedgerEntry & Record<string, unknown> {
  return typeof record.prSha === "string" && record.prSha.trim().length > 0;
}

/**
 * Reads heterogeneous upstream-ledger.jsonl records (baseline, local-divergence, and triage rows)
 * while building fast SHA deduplication and local-divergence lookup sets.
 */
export function readUpstreamLedgerDocument(ledgerFilePath: string): UpstreamLedgerDocument {
  if (!NodeFS.existsSync(ledgerFilePath)) {
    return {
      localDivergences: [],
      triageEntries: [],
      knownPrShas: new Set<string>(),
      divergedFiles: new Set<string>(),
      malformedLines: [],
    };
  }
  const raw = NodeFS.readFileSync(ledgerFilePath, "utf8").trim();
  if (!raw) {
    return {
      localDivergences: [],
      triageEntries: [],
      knownPrShas: new Set<string>(),
      divergedFiles: new Set<string>(),
      malformedLines: [],
    };
  }

  let baseline: UpstreamBaselineRecord | undefined;
  const localDivergences: Array<UpstreamLocalDivergenceRecord> = [];
  const triageEntries: Array<UpstreamLedgerEntry> = [];
  const knownPrShas = new Set<string>();
  const divergedFiles = new Set<string>();
  const malformedLines: Array<{ readonly line: number; readonly error: string }> = [];

  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? "").trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      malformedLines.push({
        line: i + 1,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (!isObjectRecord(parsed)) {
      malformedLines.push({ line: i + 1, error: "Expected JSON object record." });
      continue;
    }
    if (isBaselineRecord(parsed)) {
      baseline = parsed;
      continue;
    }
    if (isLocalDivergenceRecord(parsed)) {
      localDivergences.push(parsed);
      divergedFiles.add(parsed.file.replace(/\\/g, "/"));
      continue;
    }
    if (isTriageEntry(parsed)) {
      triageEntries.push(parsed);
      knownPrShas.add(normalizePrSha(parsed.prSha));
    }
  }

  let watermarkIso: string | undefined;
  let watermarkMs = -Infinity;
  const considerWatermark = (iso: string | undefined): void => {
    if (!iso) return;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && ms > watermarkMs) {
      watermarkMs = ms;
      watermarkIso = new Date(ms).toISOString();
    }
  };
  considerWatermark(baseline?.recordedAt);
  for (const entry of triageEntries) {
    // Prefer upstream merge/commit timestamp over local processing clock so watermarks never skip unseen merges.
    considerWatermark(entry.upstreamTimestamp ?? entry.recordedAt);
  }

  return {
    ...(baseline !== undefined ? { baseline } : {}),
    localDivergences,
    triageEntries,
    knownPrShas,
    divergedFiles,
    ...(watermarkIso !== undefined ? { watermarkIso } : {}),
    malformedLines,
  };
}

/** Returns triage entries from upstream-ledger.jsonl, skipping baseline and local-divergence metadata lines. */
export function readUpstreamLedger(ledgerFilePath: string): ReadonlyArray<UpstreamLedgerEntry> {
  return readUpstreamLedgerDocument(ledgerFilePath).triageEntries;
}

/** Checks whether a candidate SHA is already recorded as a triage entry or equals the baseline commit. */
export function isShaRecordedInLedger(doc: UpstreamLedgerDocument, prSha: string): boolean {
  const normalized = normalizePrSha(prSha);
  if (!normalized) return false;
  if (doc.knownPrShas.has(normalized)) return true;
  if (doc.baseline?.upstreamCommit) {
    const baselineSha = normalizePrSha(doc.baseline.upstreamCommit);
    if (
      baselineSha.length >= 7 &&
      (normalized === baselineSha ||
        normalized.startsWith(baselineSha) ||
        baselineSha.startsWith(normalized))
    ) {
      return true;
    }
  }
  return false;
}

const LEDGER_LOCK_STALE_MS = 30_000;
const LEDGER_LOCK_RETRY_LIMIT = 200;

function withLedgerFileLock<T>(ledgerFilePath: string, fn: () => T): T {
  NodeFS.mkdirSync(NodePath.dirname(ledgerFilePath), { recursive: true });
  const lockPath = `${ledgerFilePath}.lock`;
  let lockFd: number | undefined;

  for (let attempt = 0; attempt < LEDGER_LOCK_RETRY_LIMIT; attempt += 1) {
    try {
      lockFd = NodeFS.openSync(lockPath, "wx");
      NodeFS.writeSync(lockFd, `${process.pid}:${Date.now()}\n`);
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EEXIST") throw err;
      try {
        const stat = NodeFS.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > LEDGER_LOCK_STALE_MS) {
          NodeFS.unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      // Yield synchronously for a short bounded slice using Atomics.wait so concurrent CLI/scheduler processes serialize cleanly.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    }
  }
  if (lockFd === undefined) {
    throw new Error(`Timed out acquiring upstream ledger lock "${lockPath}".`);
  }

  try {
    return fn();
  } finally {
    try {
      NodeFS.closeSync(lockFd);
    } catch {
      // ignore close errors
    }
    try {
      NodeFS.unlinkSync(lockPath);
    } catch {
      // ignore unlink errors
    }
  }
}

/**
 * Idempotent JSONL ledger keyed on normalized `prSha`, serialized across processes via lockfile.
 * Repeated runs with the same `prSha` are guaranteed no-ops (returns `{ appended: false }`).
 */
export function recordUpstreamLedgerEntry(
  ledgerFilePath: string,
  entry: UpstreamLedgerEntry,
): { readonly appended: boolean; readonly existing?: UpstreamLedgerEntry | undefined } {
  return withLedgerFileLock(ledgerFilePath, () => {
    const normalizedTarget = normalizePrSha(entry.prSha);
    const existingEntries = readUpstreamLedger(ledgerFilePath);
    const duplicate = existingEntries.find((e) => normalizePrSha(e.prSha) === normalizedTarget);
    if (duplicate) {
      return { appended: false, existing: duplicate };
    }
    NodeFS.appendFileSync(ledgerFilePath, `${JSON.stringify(entry)}\n`, "utf8");
    return { appended: true };
  });
}

/** Appends a batch of triage entries idempotently by `prSha` with cross-process serialization. */
export function recordUpstreamLedgerEntries(
  ledgerFilePath: string,
  entries: ReadonlyArray<UpstreamLedgerEntry>,
): {
  readonly appended: ReadonlyArray<UpstreamLedgerEntry>;
  readonly skippedDuplicates: ReadonlyArray<string>;
} {
  if (entries.length === 0) {
    return { appended: [], skippedDuplicates: [] };
  }
  return withLedgerFileLock(ledgerFilePath, () => {
    const doc = readUpstreamLedgerDocument(ledgerFilePath);
    const seen = new Set<string>(doc.knownPrShas);
    const appended: Array<UpstreamLedgerEntry> = [];
    const skippedDuplicates: Array<string> = [];
    const linesToWrite: Array<string> = [];

    for (const entry of entries) {
      const normalized = normalizePrSha(entry.prSha);
      if (seen.has(normalized) || isShaRecordedInLedger(doc, normalized)) {
        skippedDuplicates.push(entry.prSha);
        continue;
      }
      seen.add(normalized);
      appended.push(entry);
      linesToWrite.push(`${JSON.stringify(entry)}\n`);
    }

    if (linesToWrite.length > 0) {
      NodeFS.appendFileSync(ledgerFilePath, linesToWrite.join(""), "utf8");
    }
    return { appended, skippedDuplicates };
  });
}

export function defaultDecisionForClassification(
  classification: UpstreamClassification,
): UpstreamLedgerDecision {
  switch (classification.classification) {
    case "D":
      return "skipped";
    case "C":
      return "needs_plugin_eval";
    case "A":
    case "B":
      return "pending_review";
  }
}

export function buildLedgerEntryFromClassification(
  change: UpstreamChangeInput,
  classification: UpstreamClassification,
  options?: {
    readonly upstreamRepo?: string | undefined;
    readonly recordedAt?: string | undefined;
    readonly decision?: UpstreamLedgerDecision | undefined;
    readonly targetPlugin?: string | undefined;
    readonly notes?: string | undefined;
  },
): UpstreamLedgerEntry {
  const timestamp = options?.recordedAt ?? new Date().toISOString();
  const upstreamTimestamp = change.mergedAt ?? change.committedAt;
  const decision = options?.decision ?? defaultDecisionForClassification(classification);
  return {
    schemaVersion: 1,
    kind: "triage",
    ...(options?.upstreamRepo !== undefined ? { upstreamRepo: options.upstreamRepo } : {}),
    ...(change.sourceKind !== undefined ? { sourceKind: change.sourceKind } : {}),
    prSha: change.prSha,
    ...(change.prNumber !== undefined ? { prNumber: change.prNumber } : {}),
    title: change.title,
    ...(change.url !== undefined ? { url: change.url } : {}),
    ...(change.author !== undefined ? { author: change.author } : {}),
    classification: classification.classification,
    strategy: classification.recommendedStrategy,
    decision,
    dClassHits: classification.dClassHits,
    touchedSeams: classification.touchedSeams,
    reason: classification.reason,
    ...(options?.targetPlugin !== undefined ? { targetPlugin: options.targetPlugin } : {}),
    recordedAt: timestamp,
    processedAt: timestamp,
    ...(upstreamTimestamp !== undefined ? { upstreamTimestamp } : {}),
    notes: options?.notes ?? classification.reason,
  };
}
