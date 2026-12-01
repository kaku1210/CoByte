#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off -- Companion Stage 1 patrol CLI reads repo files and invokes Node URL/path helpers.
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  createFixtureUpstreamSource,
  DEFAULT_UPSTREAM_BASE_BRANCH,
  DEFAULT_UPSTREAM_REPO,
  type FetchLike,
} from "./fetcher.ts";
import {
  createDefaultUpstreamRadarConfig,
  resolveDefaultRepoRoot,
  resolveDefaultStageGatePath,
  runUpstreamPatrol,
} from "./pipeline.ts";
import { evaluateStageGateStatus, readStageGateState } from "./stageGate.ts";

export interface PatrolCliArgs {
  readonly help: boolean;
  readonly stage2Status: boolean;
  readonly dryRun: boolean;
  readonly json: boolean;
  readonly forceIdeaSync: boolean;
  readonly useWatermarkSince: boolean;
  readonly includeDirectCommits: boolean;
  readonly upstreamRepo: string;
  readonly baseBranch: string;
  readonly limit: number;
  readonly sinceIso?: string | undefined;
  readonly fixturePath?: string | undefined;
  readonly ledgerPath?: string | undefined;
  readonly seamLedgerPath?: string | undefined;
  readonly telemetryPolicyPath?: string | undefined;
  readonly stageGatePath?: string | undefined;
  readonly reportDir?: string | undefined;
}

export type ParsePatrolCliResult =
  | { readonly ok: true; readonly args: PatrolCliArgs }
  | { readonly ok: false; readonly error: string };

export const PATROL_CLI_USAGE = [
  "Usage: node plugins/plugin-upstream-radar/src/patrolCli.ts [options]",
  "",
  "Stage 1 read-only upstream patrol for pingdotgg/t3code (zero-telemetry gate + A/B/C/D triage).",
  "",
  "Options:",
  `  --repo <owner/repo>     Upstream GitHub repo (default: ${DEFAULT_UPSTREAM_REPO})`,
  `  --branch <name>         Upstream base branch (default: ${DEFAULT_UPSTREAM_BASE_BRANCH})`,
  "  --since <iso>           Only evaluate PRs/commits merged/committed at or after ISO timestamp",
  "  --since-watermark       Use latest timestamp from upstream-ledger.jsonl as --since cutoff",
  "  --limit <1..100>        Max PRs and direct commits per run (default: 30)",
  "  --no-commits            Inspect merged PRs only; skip direct commits",
  "  --fixture <path>        Load candidate changes from a local JSON file (pass --dry-run to skip ledger/report writes)",
  "  --ledger <path>         Path to upstream-ledger.jsonl",
  "  --seams <path>          Path to seam-ledger.json",
  "  --policy <path>         Path to egress-denied-domains.json",
  "  --gate <path>           Path to Stage 1 -> Stage 2 gate state JSON",
  "  --report-dir <dir>      Persist daily report & Class C pluginization cards to directory",
  "  --force-idea-sync       Prefer idea-sync over cherry-pick for Class A/B recommendations",
  "  --dry-run               Do not append to upstream-ledger.jsonl or write report files",
  "  --json                  Output machine-readable JSON report to stdout",
  "  --stage2-status         Print Stage 1 -> Stage 2 gate status and exit",
  "  --help, -h              Show this usage text",
  "",
  "Environment:",
  "  GITHUB_TOKEN / GH_TOKEN Optional transient GitHub API token (never written to disk/logs).",
].join("\n");

export function parsePatrolCliArgs(argv: ReadonlyArray<string>): ParsePatrolCliResult {
  let help = false;
  let stage2Status = false;
  let dryRun = false;
  let json = false;
  let forceIdeaSync = false;
  let useWatermarkSince = false;
  let includeDirectCommits = true;
  let upstreamRepo = DEFAULT_UPSTREAM_REPO;
  let baseBranch = DEFAULT_UPSTREAM_BASE_BRANCH;
  let limit = 30;
  let sinceIso: string | undefined;
  let fixturePath: string | undefined;
  let ledgerPath: string | undefined;
  let seamLedgerPath: string | undefined;
  let telemetryPolicyPath: string | undefined;
  let stageGatePath: string | undefined;
  let reportDir: string | undefined;

  const takeValue = (index: number): string | undefined => {
    const val = argv[index + 1];
    if (val === undefined || val.startsWith("--")) {
      return undefined;
    }
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--stage2-status") {
      stage2Status = true;
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--force-idea-sync") {
      forceIdeaSync = true;
      continue;
    }
    if (arg === "--since-watermark") {
      useWatermarkSince = true;
      continue;
    }
    if (arg === "--no-commits") {
      includeDirectCommits = false;
      continue;
    }
    if (arg === "--repo") {
      const value = takeValue(i);
      if (!value) return { ok: false, error: "Missing value for --repo." };
      upstreamRepo = value;
      i += 1;
      continue;
    }
    if (arg === "--branch") {
      const value = takeValue(i);
      if (!value) return { ok: false, error: "Missing value for --branch." };
      baseBranch = value;
      i += 1;
      continue;
    }
    if (arg === "--since") {
      const value = takeValue(i);
      if (!value) return { ok: false, error: "Missing value for --since." };
      if (!Number.isFinite(Date.parse(value))) {
        return { ok: false, error: `Invalid ISO timestamp for --since: "${value}".` };
      }
      sinceIso = value;
      i += 1;
      continue;
    }
    if (arg === "--limit") {
      const value = takeValue(i);
      if (!value || !/^\d+$/.test(value)) {
        return { ok: false, error: "Invalid value for --limit; expected integer 1..100." };
      }
      limit = Number.parseInt(value, 10);
      if (limit < 1 || limit > 100) {
        return { ok: false, error: "--limit must be between 1 and 100." };
      }
      i += 1;
      continue;
    }
    if (arg === "--fixture") {
      const value = takeValue(i);
      if (!value) return { ok: false, error: "Missing value for --fixture." };
      fixturePath = value;
      i += 1;
      continue;
    }
    if (arg === "--ledger") {
      const value = takeValue(i);
      if (!value) return { ok: false, error: "Missing value for --ledger." };
      ledgerPath = value;
      i += 1;
      continue;
    }
    if (arg === "--seams") {
      const value = takeValue(i);
      if (!value) return { ok: false, error: "Missing value for --seams." };
      seamLedgerPath = value;
      i += 1;
      continue;
    }
    if (arg === "--policy") {
      const value = takeValue(i);
      if (!value) return { ok: false, error: "Missing value for --policy." };
      telemetryPolicyPath = value;
      i += 1;
      continue;
    }
    if (arg === "--gate") {
      const value = takeValue(i);
      if (!value) return { ok: false, error: "Missing value for --gate." };
      stageGatePath = value;
      i += 1;
      continue;
    }
    if (arg === "--report-dir") {
      const value = takeValue(i);
      if (!value) return { ok: false, error: "Missing value for --report-dir." };
      reportDir = value;
      i += 1;
      continue;
    }
    return { ok: false, error: `Unknown argument "${arg}". Pass --help for usage.` };
  }

  return {
    ok: true,
    args: {
      help,
      stage2Status,
      dryRun,
      json,
      forceIdeaSync,
      useWatermarkSince,
      includeDirectCommits,
      upstreamRepo,
      baseBranch,
      limit,
      ...(sinceIso !== undefined ? { sinceIso } : {}),
      ...(fixturePath !== undefined ? { fixturePath } : {}),
      ...(ledgerPath !== undefined ? { ledgerPath } : {}),
      ...(seamLedgerPath !== undefined ? { seamLedgerPath } : {}),
      ...(telemetryPolicyPath !== undefined ? { telemetryPolicyPath } : {}),
      ...(stageGatePath !== undefined ? { stageGatePath } : {}),
      ...(reportDir !== undefined ? { reportDir } : {}),
    },
  };
}

export interface PatrolCliDependencies {
  readonly repoRoot?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly fetchImpl?: FetchLike | undefined;
  readonly nowIso?: string | undefined;
  readonly stdout?: ((text: string) => void) | undefined;
  readonly stderr?: ((text: string) => void) | undefined;
}

/** Runs the Upstream Radar Stage 1 CLI with injectable I/O for deterministic tests and cron jobs. */
export async function runPatrolCli(
  argv: ReadonlyArray<string>,
  deps: PatrolCliDependencies = {},
): Promise<number> {
  const writeOut = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const writeErr = deps.stderr ?? ((text: string) => process.stderr.write(text));

  const parsed = parsePatrolCliArgs(argv);
  if (!parsed.ok) {
    writeErr(`[upstream-radar] ${parsed.error}\n`);
    return 2;
  }
  const args = parsed.args;
  if (args.help) {
    writeOut(`${PATROL_CLI_USAGE}\n`);
    return 0;
  }

  const repoRoot = deps.repoRoot ?? resolveDefaultRepoRoot(import.meta.dirname);
  const defaults = createDefaultUpstreamRadarConfig(repoRoot);

  const resolvedGatePath = args.stageGatePath
    ? NodePath.resolve(args.stageGatePath)
    : resolveDefaultStageGatePath(repoRoot);

  if (args.stage2Status) {
    const state = readStageGateState(resolvedGatePath, deps.nowIso);
    const status = evaluateStageGateStatus(state, deps.nowIso);
    writeOut(`${JSON.stringify(status, null, 2)}\n`);
    return 0;
  }

  const env = deps.env ?? process.env;
  const resolveAuthToken = () => {
    const token = env.GITHUB_TOKEN ?? env.GH_TOKEN;
    return token && token.trim().length > 0 ? token.trim() : undefined;
  };

  try {
    const result = await runUpstreamPatrol({
      repoRoot,
      trigger: "cli",
      sinceIso: args.sinceIso,
      nowIso: deps.nowIso,
      fetchImpl: deps.fetchImpl,
      resolveAuthToken,
      ...(args.fixturePath
        ? { source: createFixtureUpstreamSource(NodePath.resolve(args.fixturePath)) }
        : {}),
      config: {
        upstreamRepo: args.upstreamRepo,
        baseBranch: args.baseBranch,
        maxPullRequestsPerRun: args.limit,
        maxCommitsPerRun: args.includeDirectCommits ? args.limit : 0,
        includeDirectCommits: args.includeDirectCommits,
        dryRun: args.dryRun,
        forceIdeaSync: args.forceIdeaSync,
        useLedgerWatermarkSince: args.useWatermarkSince,
        ledgerPath: args.ledgerPath ? NodePath.resolve(args.ledgerPath) : defaults.ledgerPath,
        seamLedgerPath: args.seamLedgerPath
          ? NodePath.resolve(args.seamLedgerPath)
          : defaults.seamLedgerPath,
        telemetryPolicyPath: args.telemetryPolicyPath
          ? NodePath.resolve(args.telemetryPolicyPath)
          : defaults.telemetryPolicyPath,
        stageGatePath: resolvedGatePath,
        ...(args.reportDir ? { reportOutputDir: NodePath.resolve(args.reportDir) } : {}),
      },
    });

    if (args.json) {
      writeOut(`${JSON.stringify(result.report, null, 2)}\n`);
    } else {
      writeOut(`${result.markdownReport}\n`);
    }
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    writeErr(`[upstream-radar] Patrol failed: ${message}\n`);
    return 1;
  }
}

const isDirectExecution =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));

if (isDirectExecution) {
  runPatrolCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(
        `[upstream-radar] Unhandled error: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exitCode = 1;
    },
  );
}
