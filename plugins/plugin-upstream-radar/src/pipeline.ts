// @effect-diagnostics nodeBuiltinImport:off -- Resolves repository paths and persists Class C review state atomically via node:fs/node:path.
// @effect-diagnostics globalDate:off -- Provides wall-clock ISO timestamps for standalone sync/async patrol runs when caller omits nowIso.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import type { CoBytePluginManifest } from "@cobyte/plugin-sdk/manifest";
import { defineServerPlugin, type PluginServerContext } from "@cobyte/plugin-sdk/server";

import {
  createGitHubUpstreamSource,
  DEFAULT_GITHUB_API_BASE_URL,
  DEFAULT_RADAR_ALLOWED_HOSTS,
  DEFAULT_UPSTREAM_BASE_BRANCH,
  DEFAULT_UPSTREAM_REPO,
  type FetchLike,
  type UpstreamChangeSource,
} from "./fetcher.ts";
import {
  buildLedgerEntryFromClassification,
  isShaRecordedInLedger,
  normalizePrSha,
  readUpstreamLedgerDocument,
  recordUpstreamLedgerEntries,
  type UpstreamLedgerDecision,
  type UpstreamLedgerEntry,
} from "./ledger.ts";
import {
  findPlaintextSecretViolationInRadarConfig,
  intersectAllowedHosts,
  loadDeniedTelemetryPolicyOrDefault,
  loadSeamLookupEntries,
  mergeDeniedTelemetryPolicy,
  validateRadarNetworkUrl,
  type DeniedTelemetryPolicy,
  type SeamLookupEntry,
  type UpstreamChangeInput,
} from "./policy.ts";
import {
  buildRadarPanelTree,
  buildUpstreamDailyReport,
  renderDailyReportMarkdown,
  writePatrolReportArtifacts,
  type RadarPanelJsonNode,
  type RadarTriggerKind,
  type UpstreamDailyReport,
  type WrittenPatrolArtifacts,
} from "./reporting.ts";
import {
  createDefaultStageGateState,
  evaluateStage2Eligibility,
  evaluateStageGateStatus,
  lockStage2,
  readStageGateState,
  recordCalibrationRound,
  unlockStage2,
  writeStageGateState,
  type Stage2DispatchProposal,
  type Stage2EligibilityResult,
  type StageGateState,
  type StageGateStatusSnapshot,
  type StageGateTransitionResult,
} from "./stageGate.ts";
import {
  buildClassCEvaluationCard,
  classifyUpstreamChange,
  type ClassCEvaluationCard,
  type UpstreamClassification,
} from "./triage.ts";

export const DEFAULT_SCHEDULE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MIN_SCHEDULE_INTERVAL_MS = 5 * 60 * 1000;

export const UPSTREAM_RADAR_MANIFEST: CoBytePluginManifest = {
  id: "builtin.upstream-radar",
  name: "Upstream Radar",
  description:
    "Stage 1 read-only upstream patrol, D-class zero-telemetry pre-filter, A/B/C/D triage, Class C pluginization cards, and explicit Stage 1 to Stage 2 gating.",
  version: "0.2.0",
  apiVersion: "0.1.0",
  execution: "declarative",
  trust: "builtin",
  entry: { server: "src/radar.ts" },
  permissions: {
    rpcScopes: ["orchestration:read"],
    networkHosts: ["api.github.com"],
    secretNamespaces: ["cobyte.upstream_radar"],
    storage: "kv",
  },
  contributes: {
    panels: [
      {
        id: "upstream-radar",
        titleI18n: "radar.panel.title",
        icon: "radar",
        mode: "declarative",
        defaultArea: "right",
      },
    ],
    commands: [
      { id: "upstream-radar.runPatrol", titleI18n: "radar.command.runPatrol" },
      { id: "upstream-radar.stage2Status", titleI18n: "radar.command.stage2Status" },
    ],
    timelineRenderers: [{ id: "upstream-class-c-eval-card", matchType: "plugin-card" }],
  },
};

export interface UpstreamRadarConfig {
  readonly upstreamRepo: string;
  readonly baseBranch: string;
  readonly apiBaseUrl: string;
  readonly allowedNetworkHosts: ReadonlyArray<string>;
  readonly githubTokenSecretRef?: string | undefined;
  readonly scheduleEnabled: boolean;
  readonly scheduleIntervalMs: number;
  readonly maxPullRequestsPerRun: number;
  readonly maxCommitsPerRun: number;
  readonly includeDirectCommits: boolean;
  readonly dryRun: boolean;
  readonly forceIdeaSync: boolean;
  readonly useLedgerWatermarkSince: boolean;
  readonly ledgerPath: string;
  readonly seamLedgerPath: string;
  readonly telemetryPolicyPath: string;
  readonly stageGatePath?: string | undefined;
  readonly reportOutputDir?: string | undefined;
  readonly extraDeniedDomains: ReadonlyArray<string>;
}

export type UpstreamRadarConfigValidationResult =
  | { readonly ok: true; readonly config: UpstreamRadarConfig }
  | { readonly ok: false; readonly message: string };

export class UpstreamPatrolExecutionError extends Schema.TaggedError<
  UpstreamPatrolExecutionError,
  { readonly brand: unique symbol }
>()("UpstreamPatrolExecutionError", {
  stage: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return `Upstream radar patrol error (${this.stage}): ${this.detail}`;
  }
}

export function resolveDefaultRepoRoot(fromDir: string = import.meta.dirname): string {
  return NodePath.resolve(fromDir, "../../..");
}

/** Shared Stage 1 -> Stage 2 gate path used consistently by CLI status checks and patrol runs. */
export function resolveDefaultStageGatePath(repoRoot: string = resolveDefaultRepoRoot()): string {
  return NodePath.join(repoRoot, ".cobyte", "upstream-radar-stage-gate.json");
}

function isPathInsideDirectory(candidatePath: string, directoryPath: string): boolean {
  const resolvedCandidate = NodePath.resolve(candidatePath);
  const resolvedDir = NodePath.resolve(directoryPath);
  const rel = NodePath.relative(resolvedDir, resolvedCandidate);
  return rel === "" || (!rel.startsWith("..") && !NodePath.isAbsolute(rel));
}

function validateTrustedServerOutputPath(
  fieldName: string,
  candidatePath: string,
  allowedDirs: ReadonlyArray<string>,
  allowedExactFiles: ReadonlyArray<string> = [],
): string | undefined {
  const resolved = NodePath.resolve(candidatePath);
  if (allowedExactFiles.some((exact) => NodePath.resolve(exact) === resolved)) {
    return undefined;
  }
  if (allowedDirs.some((dir) => isPathInsideDirectory(resolved, dir))) {
    return undefined;
  }
  return `Server plugin config "${fieldName}" ("${candidatePath}") resolves outside trusted radar storage boundaries.`;
}

interface PersistedClassCCardsDocument {
  readonly schemaVersion: 1;
  readonly pendingCards: ReadonlyArray<ClassCEvaluationCard>;
  readonly resolutions: ReadonlyArray<ClassCCardResolution>;
}

function resolveClassCCardsStatePath(config: UpstreamRadarConfig): string | undefined {
  if (config.stageGatePath) {
    return NodePath.join(
      NodePath.dirname(config.stageGatePath),
      "upstream-radar-class-c-cards.json",
    );
  }
  if (config.reportOutputDir) {
    return NodePath.join(config.reportOutputDir, "class-c-cards-state.json");
  }
  return undefined;
}

function readPersistedClassCCards(statePath: string | undefined): PersistedClassCCardsDocument {
  if (!statePath || !NodeFS.existsSync(statePath)) {
    return { schemaVersion: 1, pendingCards: [], resolutions: [] };
  }
  try {
    const raw = JSON.parse(
      NodeFS.readFileSync(statePath, "utf8"),
    ) as Partial<PersistedClassCCardsDocument>;
    return {
      schemaVersion: 1,
      pendingCards: Array.isArray(raw.pendingCards) ? raw.pendingCards : [],
      resolutions: Array.isArray(raw.resolutions) ? raw.resolutions : [],
    };
  } catch {
    return { schemaVersion: 1, pendingCards: [], resolutions: [] };
  }
}

function writePersistedClassCCards(
  statePath: string | undefined,
  doc: PersistedClassCCardsDocument,
): void {
  if (!statePath) return;
  NodeFS.mkdirSync(NodePath.dirname(statePath), { recursive: true });
  const tempPath = `${statePath}.tmp-${NodeCrypto.randomBytes(4).toString("hex")}`;
  NodeFS.writeFileSync(tempPath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
  NodeFS.renameSync(tempPath, statePath);
}

export function createDefaultUpstreamRadarConfig(
  repoRoot: string = resolveDefaultRepoRoot(),
): UpstreamRadarConfig {
  return {
    upstreamRepo: DEFAULT_UPSTREAM_REPO,
    baseBranch: DEFAULT_UPSTREAM_BASE_BRANCH,
    apiBaseUrl: DEFAULT_GITHUB_API_BASE_URL,
    allowedNetworkHosts: [...DEFAULT_RADAR_ALLOWED_HOSTS],
    scheduleEnabled: true,
    scheduleIntervalMs: DEFAULT_SCHEDULE_INTERVAL_MS,
    maxPullRequestsPerRun: 30,
    maxCommitsPerRun: 30,
    includeDirectCommits: true,
    dryRun: false,
    forceIdeaSync: false,
    useLedgerWatermarkSince: false,
    ledgerPath: NodePath.join(repoRoot, "docs", "cobyte", "upstream-ledger.jsonl"),
    seamLedgerPath: NodePath.join(repoRoot, "seam-ledger.json"),
    telemetryPolicyPath: NodePath.join(repoRoot, "scripts", "egress-denied-domains.json"),
    extraDeniedDomains: [],
  };
}

/** Validates radar configuration, enforcing zero plaintext secrets and declared host allowlists. */
export function validateUpstreamRadarConfig(
  rawInput: Readonly<Record<string, unknown>> | Partial<UpstreamRadarConfig> | undefined,
  repoRoot?: string,
): UpstreamRadarConfigValidationResult {
  const secretViolation = findPlaintextSecretViolationInRadarConfig(
    rawInput ?? {},
    "plugins.builtin.upstream-radar.config",
  );
  if (secretViolation) {
    return { ok: false, message: secretViolation };
  }

  const defaults = createDefaultUpstreamRadarConfig(repoRoot);
  const input = (rawInput ?? {}) as Partial<UpstreamRadarConfig>;
  const manifestHosts =
    UPSTREAM_RADAR_MANIFEST.permissions.networkHosts ?? DEFAULT_RADAR_ALLOWED_HOSTS;
  const requestedHosts =
    input.allowedNetworkHosts && input.allowedNetworkHosts.length > 0
      ? [...input.allowedNetworkHosts]
      : defaults.allowedNetworkHosts;
  // Runtime config may only narrow manifest permissions, never expand beyond declared networkHosts.
  const intersectedHosts = intersectAllowedHosts(requestedHosts, manifestHosts);
  if (intersectedHosts.length === 0) {
    return {
      ok: false,
      message: `allowedNetworkHosts (${requestedHosts.join(", ")}) must remain within manifest networkHosts (${manifestHosts.join(", ")}).`,
    };
  }
  if (
    input.githubTokenSecretRef !== undefined &&
    input.githubTokenSecretRef.trim().length > 0 &&
    !input.githubTokenSecretRef.trim().startsWith("cobyte.upstream_radar.")
  ) {
    return {
      ok: false,
      message: `githubTokenSecretRef must belong to declared secret namespace "cobyte.upstream_radar.*".`,
    };
  }

  const merged: UpstreamRadarConfig = {
    ...defaults,
    ...input,
    allowedNetworkHosts: intersectedHosts,
    extraDeniedDomains: input.extraDeniedDomains ? [...input.extraDeniedDomains] : [],
  };

  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(merged.upstreamRepo.trim())) {
    return {
      ok: false,
      message: `Invalid upstreamRepo "${merged.upstreamRepo}". Expected "owner/repo".`,
    };
  }
  if (!merged.baseBranch.trim()) {
    return { ok: false, message: "baseBranch must be a non-empty branch name." };
  }
  if (
    !Number.isFinite(merged.scheduleIntervalMs) ||
    merged.scheduleIntervalMs < MIN_SCHEDULE_INTERVAL_MS
  ) {
    return {
      ok: false,
      message: `scheduleIntervalMs must be at least ${MIN_SCHEDULE_INTERVAL_MS}ms (5 minutes).`,
    };
  }
  if (
    !Number.isInteger(merged.maxPullRequestsPerRun) ||
    merged.maxPullRequestsPerRun < 1 ||
    merged.maxPullRequestsPerRun > 100
  ) {
    return { ok: false, message: "maxPullRequestsPerRun must be an integer between 1 and 100." };
  }
  if (
    !Number.isInteger(merged.maxCommitsPerRun) ||
    merged.maxCommitsPerRun < 0 ||
    merged.maxCommitsPerRun > 100
  ) {
    return { ok: false, message: "maxCommitsPerRun must be an integer between 0 and 100." };
  }

  const extraPolicy = mergeDeniedTelemetryPolicy({
    deniedDomains: merged.extraDeniedDomains,
  });
  const urlCheck = validateRadarNetworkUrl(
    merged.apiBaseUrl,
    merged.allowedNetworkHosts,
    extraPolicy,
  );
  if (!urlCheck.ok) {
    return { ok: false, message: urlCheck.reason };
  }

  return { ok: true, config: merged };
}

export interface UpstreamPatrolRunOptions {
  readonly config?: Partial<UpstreamRadarConfig> | undefined;
  readonly repoRoot?: string | undefined;
  readonly trigger?: RadarTriggerKind | undefined;
  readonly sinceIso?: string | undefined;
  readonly nowIso?: string | undefined;
  readonly source?: UpstreamChangeSource | undefined;
  readonly fetchImpl?: FetchLike | undefined;
  readonly resolveAuthToken?: (() => Promise<string | undefined> | string | undefined) | undefined;
  readonly resolveSecretRef?:
    | ((secretRef: string) => Promise<string | undefined> | string | undefined)
    | undefined;
  readonly policyOverride?: DeniedTelemetryPolicy | undefined;
  readonly seamsOverride?: ReadonlyArray<SeamLookupEntry> | undefined;
  readonly stageGateStateOverride?: StageGateState | undefined;
  /** Re-evaluated right before Stage 2 proposal publication to prevent revoke/expiry races during fetch. */
  readonly resolveStageGateState?: (() => StageGateState) | undefined;
  readonly abortSignal?: AbortSignal | undefined;
  readonly requestTimeoutMs?: number | undefined;
}

export interface UpstreamPatrolRunResult {
  readonly config: UpstreamRadarConfig;
  readonly report: UpstreamDailyReport;
  readonly markdownReport: string;
  readonly panelTree: RadarPanelJsonNode;
  readonly appendedEntries: ReadonlyArray<UpstreamLedgerEntry>;
  readonly stage2Proposals: ReadonlyArray<Stage2DispatchProposal>;
  readonly writtenArtifacts?: WrittenPatrolArtifacts | undefined;
}

/**
 * Executes one Stage 1 read-only patrol cycle:
 * fetch upstream PRs/commits -> deduplicate by prSha -> D-class pre-filter -> A/B/C triage ->
 * generate daily report & Class C cards -> evaluate Stage 2 gate -> append idempotent ledger rows.
 */
export async function runUpstreamPatrol(
  options: UpstreamPatrolRunOptions = {},
): Promise<UpstreamPatrolRunResult> {
  const validation = validateUpstreamRadarConfig(options.config, options.repoRoot);
  if (!validation.ok) {
    throw new UpstreamPatrolExecutionError({
      stage: "config-validation",
      detail: validation.message,
    });
  }
  const config = validation.config;
  const trigger = options.trigger ?? "manual";
  const warnings: Array<string> = [];

  let basePolicy: DeniedTelemetryPolicy;
  if (options.policyOverride) {
    basePolicy = options.policyOverride;
  } else {
    const loaded = loadDeniedTelemetryPolicyOrDefault(config.telemetryPolicyPath);
    basePolicy = loaded.policy;
    if (!loaded.loadedFromDisk) {
      warnings.push(
        `Policy file "${config.telemetryPolicyPath}" not found; using built-in EgressGuard baseline policy.`,
      );
    }
  }
  const effectivePolicy = mergeDeniedTelemetryPolicy(basePolicy, {
    deniedDomains: config.extraDeniedDomains,
  });

  const seams = options.seamsOverride ?? loadSeamLookupEntries(config.seamLedgerPath);
  const ledgerDoc = readUpstreamLedgerDocument(config.ledgerPath);
  if (ledgerDoc.malformedLines.length > 0) {
    warnings.push(
      `Skipped ${ledgerDoc.malformedLines.length} malformed line(s) while reading ${config.ledgerPath}.`,
    );
  }

  const resolveEffectiveAuthToken = async (): Promise<string | undefined> => {
    if (options.resolveAuthToken) {
      const direct = await options.resolveAuthToken();
      if (direct && direct.trim().length > 0) return direct.trim();
    }
    if (config.githubTokenSecretRef && options.resolveSecretRef) {
      const resolved = await options.resolveSecretRef(config.githubTokenSecretRef);
      if (resolved && resolved.trim().length > 0) return resolved.trim();
    }
    return undefined;
  };

  const source =
    options.source ??
    createGitHubUpstreamSource({
      apiBaseUrl: config.apiBaseUrl,
      allowedHosts: config.allowedNetworkHosts,
      manifestAllowedHosts: UPSTREAM_RADAR_MANIFEST.permissions.networkHosts,
      telemetryPolicy: effectivePolicy,
      fetchImpl: options.fetchImpl,
      resolveAuthToken: resolveEffectiveAuthToken,
      ...(options.requestTimeoutMs !== undefined
        ? { requestTimeoutMs: options.requestTimeoutMs }
        : {}),
    });

  const effectiveSinceIso =
    options.sinceIso ?? (config.useLedgerWatermarkSince ? ledgerDoc.watermarkIso : undefined);

  const fetchResult = await source.fetchChanges({
    upstreamRepo: config.upstreamRepo,
    baseBranch: config.baseBranch,
    sinceIso: effectiveSinceIso,
    maxPullRequests: config.maxPullRequestsPerRun,
    maxCommits: config.maxCommitsPerRun,
    includeDirectCommits: config.includeDirectCommits,
    knownPrShas: ledgerDoc.knownPrShas,
    ...(options.abortSignal !== undefined ? { abortSignal: options.abortSignal } : {}),
  });
  warnings.push(...fetchResult.warnings);

  // Recheck current gate state & publication instant AFTER network fetch so mid-fetch locks/expiries apply immediately.
  const publicationNowIso = options.nowIso ?? new Date().toISOString();
  const stageGateState =
    options.resolveStageGateState?.() ??
    options.stageGateStateOverride ??
    (config.stageGatePath
      ? readStageGateState(config.stageGatePath, publicationNowIso)
      : createDefaultStageGateState({ nowIso: publicationNowIso }));
  const stageGateStatus = evaluateStageGateStatus(stageGateState, publicationNowIso);

  const deduplicatedShas: Array<string> = [...fetchResult.skippedKnownShas];
  const seenBatchShas = new Set<string>();
  const triaged: Array<{
    readonly change: UpstreamChangeInput;
    readonly classification: UpstreamClassification;
    readonly decision: UpstreamLedgerDecision;
  }> = [];
  const classCEvaluationCards: Array<ClassCEvaluationCard> = [];
  const stage2Proposals: Array<Stage2DispatchProposal> = [];
  const entriesToRecord: Array<UpstreamLedgerEntry> = [];

  for (const change of fetchResult.changes) {
    const normalizedSha = normalizePrSha(change.prSha);
    if (seenBatchShas.has(normalizedSha) || isShaRecordedInLedger(ledgerDoc, normalizedSha)) {
      deduplicatedShas.push(change.prSha);
      continue;
    }
    seenBatchShas.add(normalizedSha);

    const classification = classifyUpstreamChange(change, effectivePolicy, seams, {
      divergedFiles: ledgerDoc.divergedFiles,
      forceIdeaSync: config.forceIdeaSync,
    });

    const isIncompleteNonD = change.diffComplete === false && classification.classification !== "D";

    let decision: UpstreamLedgerDecision;
    let targetPlugin: string | undefined;

    if (classification.classification === "D") {
      decision = "skipped";
    } else if (isIncompleteNonD) {
      decision = "pending_review";
      warnings.push(
        `Change ${change.prSha.slice(0, 10)} had an incomplete diff (${(change.incompleteReasons ?? ["truncated"]).join(", ")}); routed to manual review and omitted from durable ledger so it remains eligible for rescan.`,
      );
    } else if (classification.classification === "C") {
      decision = "needs_plugin_eval";
      const card = buildClassCEvaluationCard(change, classification, {
        upstreamRepo: config.upstreamRepo,
        generatedAt: publicationNowIso,
      });
      classCEvaluationCards.push(card);
      targetPlugin = card.proposedPluginId;
    } else {
      const eligibility = evaluateStage2Eligibility(
        stageGateState,
        change,
        classification,
        publicationNowIso,
      );
      if (eligibility.eligible) {
        decision = "queued_stage2";
        stage2Proposals.push(eligibility.proposal);
      } else {
        decision = "pending_review";
      }
    }

    triaged.push({ change, classification, decision });
    if (!isIncompleteNonD) {
      entriesToRecord.push(
        buildLedgerEntryFromClassification(change, classification, {
          upstreamRepo: config.upstreamRepo,
          recordedAt: publicationNowIso,
          decision,
          targetPlugin,
        }),
      );
    }
  }

  // Persist report & Class C card artifacts BEFORE appending to the deduplicating ledger so a write failure never hides unreviewed SHAs.
  const preliminaryReport = buildUpstreamDailyReport({
    generatedAt: publicationNowIso,
    trigger,
    upstreamRepo: config.upstreamRepo,
    baseBranch: config.baseBranch,
    baselineCommit: ledgerDoc.baseline?.upstreamCommit,
    dryRun: config.dryRun,
    stage2Gate: stageGateStatus,
    fetchedCount: fetchResult.changes.length + fetchResult.skippedKnownShas.length,
    deduplicatedShas,
    ledgerAppendedCount: config.dryRun ? 0 : entriesToRecord.length,
    triaged,
    classCEvaluationCards,
    stage2Proposals,
    warnings,
  });

  const writtenArtifacts =
    !config.dryRun && config.reportOutputDir
      ? writePatrolReportArtifacts(config.reportOutputDir, preliminaryReport)
      : undefined;

  let appendedEntries: ReadonlyArray<UpstreamLedgerEntry> = [];
  if (!config.dryRun && entriesToRecord.length > 0) {
    const persisted = recordUpstreamLedgerEntries(config.ledgerPath, entriesToRecord);
    appendedEntries = persisted.appended;
    for (const dup of persisted.skippedDuplicates) {
      deduplicatedShas.push(dup);
    }
  }

  const report =
    appendedEntries.length === preliminaryReport.summary.ledgerAppendedCount
      ? preliminaryReport
      : buildUpstreamDailyReport({
          generatedAt: publicationNowIso,
          trigger,
          upstreamRepo: config.upstreamRepo,
          baseBranch: config.baseBranch,
          baselineCommit: ledgerDoc.baseline?.upstreamCommit,
          dryRun: config.dryRun,
          stage2Gate: stageGateStatus,
          fetchedCount: fetchResult.changes.length + fetchResult.skippedKnownShas.length,
          deduplicatedShas,
          ledgerAppendedCount: appendedEntries.length,
          triaged,
          classCEvaluationCards,
          stage2Proposals,
          warnings,
        });

  if (!config.dryRun && config.reportOutputDir && report !== preliminaryReport) {
    writePatrolReportArtifacts(config.reportOutputDir, report);
  }

  return {
    config,
    report,
    markdownReport: renderDailyReportMarkdown(report),
    panelTree: buildRadarPanelTree(report),
    appendedEntries,
    stage2Proposals,
    ...(writtenArtifacts !== undefined ? { writtenArtifacts } : {}),
  };
}

export interface ClassCCardResolution {
  readonly cardId: string;
  readonly prSha: string;
  readonly decision: "approve_plugin_port" | "defer" | "skip";
  readonly resolvedBy: string;
  readonly resolvedAt: string;
  readonly proposedPluginId: string;
  readonly note?: string | undefined;
}

export interface UpstreamRadarRuntimeStatus {
  readonly pluginId: string;
  readonly stageGate: StageGateStatusSnapshot;
  readonly scheduleEnabled: boolean;
  readonly scheduleIntervalMs: number;
  readonly upstreamRepo: string;
  readonly baseBranch: string;
  readonly isPatrolRunning: boolean;
  readonly lastRunAt?: string | undefined;
  readonly lastReportId?: string | undefined;
  readonly pendingClassCCards: number;
  readonly lastSummary?: UpstreamDailyReport["summary"] | undefined;
}

export interface UpstreamRadarRuntime {
  readonly getConfig: () => UpstreamRadarConfig;
  readonly getStatus: (nowIso?: string) => UpstreamRadarRuntimeStatus;
  readonly runManualPatrol: (
    overrides?: Omit<UpstreamPatrolRunOptions, "trigger">,
  ) => Promise<UpstreamPatrolRunResult>;
  readonly runScheduledPatrol: (
    overrides?: Omit<UpstreamPatrolRunOptions, "trigger">,
  ) => Promise<UpstreamPatrolRunResult>;
  readonly getStageGateState: () => StageGateState;
  readonly recordCalibrationRound: (input: {
    readonly verifiedBy: string;
    readonly sampleCount: number;
    readonly correctCount: number;
    readonly verifiedAt?: string | undefined;
    readonly notes?: string | undefined;
  }) => StageGateTransitionResult;
  readonly unlockStage2: (input: {
    readonly approvedBy: string;
    readonly approvedAt?: string | undefined;
    readonly expiresAt?: string | undefined;
    readonly note?: string | undefined;
  }) => StageGateTransitionResult;
  readonly lockStage2: (input?: {
    readonly lockedBy?: string | undefined;
    readonly lockedAt?: string | undefined;
    readonly note?: string | undefined;
  }) => StageGateState;
  readonly requestStage2Proposal: (
    prSha: string,
    nowIso?: string,
  ) => Stage2EligibilityResult | undefined;
  readonly listClassCEvaluationCards: () => ReadonlyArray<ClassCEvaluationCard>;
  readonly resolveClassCCard: (input: {
    readonly cardId: string;
    readonly decision: "approve_plugin_port" | "defer" | "skip";
    readonly resolvedBy: string;
    readonly resolvedAt?: string | undefined;
    readonly note?: string | undefined;
  }) => ClassCCardResolution | undefined;
  readonly getPanelTree: () => RadarPanelJsonNode;
}

export interface CreateUpstreamRadarRuntimeOptions {
  readonly config?: Partial<UpstreamRadarConfig> | undefined;
  readonly repoRoot?: string | undefined;
  readonly source?: UpstreamChangeSource | undefined;
  readonly fetchImpl?: FetchLike | undefined;
  readonly resolveAuthToken?: (() => Promise<string | undefined> | string | undefined) | undefined;
  readonly resolveSecretRef?:
    | ((secretRef: string) => Promise<string | undefined> | string | undefined)
    | undefined;
  readonly policyOverride?: DeniedTelemetryPolicy | undefined;
  readonly seamsOverride?: ReadonlyArray<SeamLookupEntry> | undefined;
  readonly initialStageGateState?: StageGateState | undefined;
  readonly nowIso?: string | undefined;
  readonly trustedStorageDir?: string | undefined;
}

/** Creates a stateful Upstream Radar runtime supporting manual/scheduled triggers and Stage 1 to Stage 2 gating. */
export function createUpstreamRadarRuntime(
  options: CreateUpstreamRadarRuntimeOptions = {},
): UpstreamRadarRuntime {
  const validation = validateUpstreamRadarConfig(options.config, options.repoRoot);
  if (!validation.ok) {
    throw new UpstreamPatrolExecutionError({
      stage: "runtime-init",
      detail: validation.message,
    });
  }
  const config = validation.config;
  let stageGateState: StageGateState =
    options.initialStageGateState ??
    (config.stageGatePath
      ? readStageGateState(config.stageGatePath, options.nowIso)
      : createDefaultStageGateState({ nowIso: options.nowIso }));

  let inFlightPatrol: Promise<UpstreamPatrolRunResult> | undefined;
  let lastResult: UpstreamPatrolRunResult | undefined;
  const triagedBySha = new Map<
    string,
    { readonly change: UpstreamChangeInput; readonly classification: UpstreamClassification }
  >();
  const cardsStatePath = resolveClassCCardsStatePath(config);
  const loadedCardsDoc = readPersistedClassCCards(cardsStatePath);
  const pendingClassCCards = new Map<string, ClassCEvaluationCard>(
    loadedCardsDoc.pendingCards.map((card) => [card.cardId, card]),
  );
  const classCCardResolutions: Array<ClassCCardResolution> = [...loadedCardsDoc.resolutions];

  const persistClassCCards = (): void => {
    writePersistedClassCCards(cardsStatePath, {
      schemaVersion: 1,
      pendingCards: [...pendingClassCCards.values()],
      resolutions: classCCardResolutions,
    });
  };

  const commitGateState = (nextState: StageGateState): void => {
    // Persist gate changes BEFORE exposing them in memory so disk failures never diverge runtime safety state.
    if (config.stageGatePath) {
      writeStageGateState(config.stageGatePath, nextState);
    }
    stageGateState = nextState;
  };

  const executePatrol = async (
    trigger: RadarTriggerKind,
    overrides?: Omit<UpstreamPatrolRunOptions, "trigger">,
  ): Promise<UpstreamPatrolRunResult> => {
    // Coalesce concurrent patrol invocations so ledger writes never race across manual/scheduled runs.
    if (inFlightPatrol) {
      return inFlightPatrol;
    }
    const pending = (async () => {
      const result = await runUpstreamPatrol({
        ...overrides,
        config: { ...config, ...overrides?.config },
        repoRoot: overrides?.repoRoot ?? options.repoRoot,
        trigger,
        source: overrides?.source ?? options.source,
        fetchImpl: overrides?.fetchImpl ?? options.fetchImpl,
        resolveAuthToken: overrides?.resolveAuthToken ?? options.resolveAuthToken,
        resolveSecretRef: overrides?.resolveSecretRef ?? options.resolveSecretRef,
        policyOverride: overrides?.policyOverride ?? options.policyOverride,
        seamsOverride: overrides?.seamsOverride ?? options.seamsOverride,
        ...(overrides?.stageGateStateOverride
          ? { stageGateStateOverride: overrides.stageGateStateOverride }
          : { resolveStageGateState: () => stageGateState }),
      });
      lastResult = result;
      for (const item of result.report.items) {
        triagedBySha.set(normalizePrSha(item.prSha), {
          change: {
            prSha: item.prSha,
            prNumber: item.prNumber,
            title: item.title,
            url: item.url,
            author: item.author,
            sourceKind: item.sourceKind,
            touchedFiles: [],
            diffText: "",
          },
          classification: {
            prSha: item.prSha,
            classification: item.classification,
            recommendedStrategy: item.recommendedStrategy,
            dClassHits: item.dClassHits,
            touchedSeams: item.touchedSeams,
            divergedFiles: item.divergedFiles,
            requiresManualReview: item.requiresManualReview,
            requiresReplayFixture: item.requiresReplayFixture,
            diffLineCount: item.diffLineCount,
            driftRisk: item.driftRisk,
            reason: item.reason,
          },
        });
      }
      if (result.report.classCEvaluationCards.length > 0) {
        for (const card of result.report.classCEvaluationCards) {
          pendingClassCCards.set(card.cardId, card);
        }
        persistClassCCards();
      }
      return result;
    })();

    inFlightPatrol = pending;
    try {
      return await pending;
    } finally {
      if (inFlightPatrol === pending) {
        inFlightPatrol = undefined;
      }
    }
  };

  return {
    getConfig: () => config,
    getStatus: (nowIso) => ({
      pluginId: UPSTREAM_RADAR_MANIFEST.id,
      stageGate: evaluateStageGateStatus(stageGateState, nowIso),
      scheduleEnabled: config.scheduleEnabled,
      scheduleIntervalMs: config.scheduleIntervalMs,
      upstreamRepo: config.upstreamRepo,
      baseBranch: config.baseBranch,
      isPatrolRunning: inFlightPatrol !== undefined,
      ...(lastResult ? { lastRunAt: lastResult.report.generatedAt } : {}),
      ...(lastResult ? { lastReportId: lastResult.report.reportId } : {}),
      pendingClassCCards: pendingClassCCards.size,
      ...(lastResult ? { lastSummary: lastResult.report.summary } : {}),
    }),
    runManualPatrol: (overrides) => executePatrol("manual", overrides),
    runScheduledPatrol: (overrides) => executePatrol("scheduled", overrides),
    getStageGateState: () => stageGateState,
    recordCalibrationRound: (input) => {
      const transition = recordCalibrationRound(stageGateState, input);
      if (transition.ok) {
        commitGateState(transition.state);
      }
      return transition;
    },
    unlockStage2: (input) => {
      const transition = unlockStage2(stageGateState, input);
      if (transition.ok) {
        commitGateState(transition.state);
      }
      return transition;
    },
    lockStage2: (input) => {
      const next = lockStage2(stageGateState, input);
      commitGateState(next);
      return stageGateState;
    },
    requestStage2Proposal: (prSha, nowIso) => {
      const record = triagedBySha.get(normalizePrSha(prSha));
      if (!record) return undefined;
      return evaluateStage2Eligibility(
        stageGateState,
        record.change,
        record.classification,
        nowIso,
      );
    },
    listClassCEvaluationCards: () => [...pendingClassCCards.values()],
    resolveClassCCard: (input) => {
      const card = pendingClassCCards.get(input.cardId);
      if (!card) return undefined;
      const resolution: ClassCCardResolution = {
        cardId: card.cardId,
        prSha: card.prSha,
        decision: input.decision,
        resolvedBy: input.resolvedBy,
        resolvedAt: input.resolvedAt ?? new Date().toISOString(),
        proposedPluginId: card.proposedPluginId,
        ...(input.note !== undefined ? { note: input.note } : {}),
      };
      if (input.decision !== "defer") {
        pendingClassCCards.delete(input.cardId);
      }
      classCCardResolutions.push(resolution);
      persistClassCCards();
      return resolution;
    },
    getPanelTree: () => buildRadarPanelTree(lastResult?.report),
  };
}

function serializeCompactPatrolSummary(report: UpstreamDailyReport): string {
  return JSON.stringify({
    reportId: report.reportId,
    generatedAt: report.generatedAt,
    stage: report.stage,
    trigger: report.trigger,
    upstreamRepo: report.upstreamRepo,
    summary: report.summary,
    gateUnlocked: report.stage2Gate.unlocked,
  });
}

function serializePatrolErrorRecord(message: string, recordedAt: string): string {
  return JSON.stringify({ message: message.slice(0, 1024), recordedAt });
}

function formatEpochIso(ms: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

/**
 * Host server plugin factory mounting Upstream Radar onto ctx.scheduler ("daily-scan") and ctx.storage.kv.
 * Remains strictly Stage 1 read-only by default and binds scheduled jobs to the plugin revision Scope.
 */
export function createUpstreamRadarServerPlugin(
  runtimeOverrides?: Omit<CreateUpstreamRadarRuntimeOptions, "config">,
) {
  const activate = Effect.fn("pluginUpstreamRadar.activate")(function* (ctx: PluginServerContext) {
    const rawConfig = yield* ctx.getConfig();
    const repoRoot = runtimeOverrides?.repoRoot ?? resolveDefaultRepoRoot();
    const validation = validateUpstreamRadarConfig(rawConfig, repoRoot);
    if (!validation.ok) {
      return yield* new UpstreamPatrolExecutionError({
        stage: "plugin-activate",
        detail: validation.message,
      });
    }
    const config = validation.config;

    // Host server plugins must stay confined to trusted radar storage directories (never arbitrary repo source files).
    const trustedStorageRoot =
      runtimeOverrides?.trustedStorageDir ?? NodePath.join(repoRoot, ".cobyte", "upstream-radar");
    const defaultLedgerPath = NodePath.join(repoRoot, "docs", "cobyte", "upstream-ledger.jsonl");
    const ledgerCheck = validateTrustedServerOutputPath(
      "ledgerPath",
      config.ledgerPath,
      [trustedStorageRoot],
      [defaultLedgerPath],
    );
    if (ledgerCheck) {
      return yield* new UpstreamPatrolExecutionError({
        stage: "plugin-activate",
        detail: ledgerCheck,
      });
    }
    if (config.stageGatePath) {
      const gateCheck = validateTrustedServerOutputPath(
        "stageGatePath",
        config.stageGatePath,
        [trustedStorageRoot],
        [resolveDefaultStageGatePath(repoRoot)],
      );
      if (gateCheck) {
        return yield* new UpstreamPatrolExecutionError({
          stage: "plugin-activate",
          detail: gateCheck,
        });
      }
    }
    if (config.reportOutputDir) {
      const reportCheck = validateTrustedServerOutputPath(
        "reportOutputDir",
        config.reportOutputDir,
        [trustedStorageRoot],
      );
      if (reportCheck) {
        return yield* new UpstreamPatrolExecutionError({
          stage: "plugin-activate",
          detail: reportCheck,
        });
      }
    }

    const nowMs = yield* Clock.currentTimeMillis;
    const runtime = createUpstreamRadarRuntime({
      ...runtimeOverrides,
      repoRoot,
      config,
      nowIso: formatEpochIso(nowMs),
    });

    const runPatrolJob = Effect.fn("pluginUpstreamRadar.scheduledPatrol")(function* () {
      const tickMs = yield* Clock.currentTimeMillis;
      const tickIso = formatEpochIso(tickMs);
      const outcome = yield* Effect.exit(
        Effect.tryPromise({
          try: () => runtime.runScheduledPatrol({ nowIso: tickIso }),
          catch: (cause) =>
            new UpstreamPatrolExecutionError({
              stage: "scheduled-patrol",
              detail: cause instanceof Error ? cause.message : String(cause),
            }),
        }),
      );
      if (Exit.isSuccess(outcome)) {
        yield* Effect.exit(
          ctx.storage.kv.set(
            "patrol",
            "latest-summary",
            serializeCompactPatrolSummary(outcome.value.report),
          ),
        );
        return;
      }
      yield* Effect.exit(
        ctx.storage.kv.set(
          "patrol",
          "last-error",
          serializePatrolErrorRecord(String(outcome.cause), tickIso),
        ),
      );
    });

    if (config.scheduleEnabled) {
      yield* ctx.scheduler.schedule({
        id: "daily-scan",
        intervalMs: config.scheduleIntervalMs,
        run: () => runPatrolJob(),
      });
    }
  });

  defineServerPlugin({ manifest: UPSTREAM_RADAR_MANIFEST, activate });
  return {
    manifest: UPSTREAM_RADAR_MANIFEST,
    activate,
  } as const;
}

export const upstreamRadarServerPlugin = createUpstreamRadarServerPlugin();
