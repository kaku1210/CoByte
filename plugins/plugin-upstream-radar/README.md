# CoByte Upstream Radar (`builtin.upstream-radar`)

Plugin #0 for CoByte's content-based upstream tracking (`idea-sync`) against `pingdotgg/t3code`. CoByte never performs mechanical `git merge upstream`; instead, Upstream Radar operates in **Stage 1 read-only patrol** by default, pre-filtering telemetry and credential redlines, triaging changes into `A / B / C / D`, persisting idempotent records to `docs/cobyte/upstream-ledger.jsonl`, and emitting structured daily reports plus one-page Class C pluginization evaluation cards.

## Architecture

| Module             | Responsibility                                                                                                                                                                                                                                                          |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/policy.ts`    | Shared zero-telemetry & credential-read redline loader (`scripts/egress-denied-domains.json`, aligned with `check-zero-telemetry.ts` and `EgressGuard` host rules), `seam-ledger.json` brace-path expander, URL allowlist guard, and plaintext-secret config validator. |
| `src/ledger.ts`    | Heterogeneous `upstream-ledger.jsonl` parser (`baseline`, `local-divergence`, and `triage` rows) with `prSha`-keyed idempotent append and baseline-commit deduplication.                                                                                                |
| `src/triage.ts`    | Deterministic Stage 1 `A / B / C / D` classifier with manual-seam and local-divergence awareness plus `ClassCEvaluationCard` generator.                                                                                                                                 |
| `src/fetcher.ts`   | Read-only GitHub REST fetcher (`GET` only, bounded to `api.github.com`) that skips diff lookups for already-recorded `prSha`s, plus an offline fixture source.                                                                                                          |
| `src/stageGate.ts` | Explicit Stage 1 -> Stage 2 unlock state machine requiring consecutive 100% human-verified calibration rounds plus explicit maintainer unlock approval.                                                                                                                 |
| `src/reporting.ts` | Structured daily patrol report (`JSON` + Markdown), Class C evaluation card Markdown, disk artifact writer, and 12-primitive declarative `JsonNode` UI builders.                                                                                                        |
| `src/pipeline.ts`  | End-to-end Stage 1 patrol runner, stateful `UpstreamRadarRuntime` (manual + scheduled triggers, overlap guard, Class C card resolution), and `defineServerPlugin` entrypoint (`daily-scan` job + `ctx.storage.kv` summary).                                             |
| `src/patrolCli.ts` | Companion CLI entrypoint for manual and cron-driven Stage 1 patrols.                                                                                                                                                                                                    |
| `src/radar.ts`     | Package barrel re-exporting all public APIs.                                                                                                                                                                                                                            |

## Stage 1 Triage Categories

1. **Class D (Hard Pre-Filter -> `skipped`)**: Evaluated before A/B/C. Any hit against `scripts/egress-denied-domains.json` (`posthog`, `sentry`, `t3.codes` telemetry, `segment`, `mixpanel`, `amplitude`, `datadog`, `.claude.json`, `.codex/auth.json`), Clerk/hosted-cloud paths (`apps/server/src/telemetry/`, `apps/server/src/cloud/`, `apps/marketing/`), pruned workspaces, or telemetry labels is immediately marked `skipped` and recorded in `upstream-ledger.jsonl` with exact violation keys.
2. **Class A (Core Fixes, Performance, Security & Manual Seams)**: Intersects core runtime paths (`orchestration-v2`, `client-runtime`, `ws.ts`, `persistence`, `outboundHttp.ts`, `auth`) or high-sensitivity seams. Defaults to `idea-sync` + manual review when touching manual seams, `local-divergence` files, security/persistence paths, or large diffs; clean isolated core fixes are eligible for single-PR `cherry-pick` or `idea-sync`.
3. **Class B (Provider / ACP / SourceControl / Secret Adapters)**: Isolated adapter updates under `packages/provider-*`, `packages/effect-acp`, `packages/source-control-*`, `packages/secret-provider-*`, or server adapter boundaries. Provider/ACP changes are flagged with `requiresReplayFixture: true`.
4. **Class C (New Vertical Features -> `plugin`)**: New panels, MCP tools, or integrations are never merged into core monolith code. Stage 1 emits a one-page **Class C Pluginization Evaluation Card** proposing a plugin ID, `plugins/plugin-*` folder, execution tier, extension points, and `idea-sync` guardrails.

## Explicit Stage 1 -> Stage 2 Gate

- Radar defaults strictly to **`stage-1-readonly`** and never modifies main repository code silently.
- Unlocking **`stage-2-gated`** requires **two keys**:
  1. `3` consecutive human-verified calibration rounds at `100%` classification accuracy (any round below threshold resets the streak and automatically relocks Stage 2);
  2. Explicit maintainer approval (`unlockStage2`).
- Even when unlocked:
  - Class D is **permanently prohibited** from Stage 2;
  - Class C **always requires** Class C Evaluation Card review and isolated plugin authoring;
  - Class A/B emit non-mutating **`Stage2DispatchProposal`** objects (`mode: "isolated-worktree-proposal"`, `requiresHumanApproval: true`, `mutatesMainRepoDirectly: false`) with mandatory `check-zero-telemetry.ts`, `check-seams.ts`, and replay-fixture commands.

## Usage

### Companion CLI (Manual / Cron)

```bash
# Dry-run Stage 1 read-only patrol against pingdotgg/t3code
node plugins/plugin-upstream-radar/src/patrolCli.ts --dry-run

# Offline fixture run writing daily report & Class C evaluation cards
node plugins/plugin-upstream-radar/src/patrolCli.ts \
  --fixture path/to/changes.json \
  --ledger path/to/upstream-ledger.jsonl \
  --report-dir path/to/reports

# Inspect Stage 1 -> Stage 2 gate status
node plugins/plugin-upstream-radar/src/patrolCli.ts --stage2-status
```

Optional GitHub API authentication is read transiently from `GITHUB_TOKEN` or `GH_TOKEN` (or via `githubTokenSecretRef` in plugin configuration). Plaintext tokens in config files are rejected.
