# Handoff — Coordinator Routing Hardening (`feat/coordinator-routing-hardening`)

Status: implemented & verified at `e548787` (follow-ups 1–3 below, `vp run check:changed` verdict CLEAN with zero branch-introduced regressions). Merged into local `develop`; remote push and remote-branch cleanup still pending maintainer confirmation.

Initial implementation at `c8405f1` capped delegated wake payloads and added the heavy direct turn advisory.

## Done on this branch (committed, gates green)

1. **1600-char cap on delegated wake payloads.** Each delegated completion result inlined into a parent wake message is truncated to 1600 chars, with a full-result lookup pointer appended after truncation so L0 can re-read on demand instead of accumulating raw output (`apps/server/src/orchestration-v2/Orchestrator.ts` + `DelegatedCompletionDelivery` tests).
2. **Heavy-direct-turn auto-routing advisory.** `evaluateAutoRoutingGuardrail` (`packages/shared/src/coordinator.ts`) fires in `auto` strategy when a turn stays on the `direct` route and accumulates ≥3 recon reads or ≥12k output tokens, advising L0 to consider `background_split` via `delegate_task`. Suppressed when the user explicitly pinned `direct` (rationale present) and rendered only for the L0 tier view. Wired through `ProviderTurnStartService.ts` → `buildCoordinatorInstructions` (`packages/provider-core/src/server/orchestrationInstructions.ts`) as the last role line.

Verification at `c8405f1`:

- `vp test run packages/shared/src/coordinator.test.ts` → 17/17; `vp test run apps/server/src/orchestration-v2/DelegatedCompletionDelivery.test.ts` → 68/68
- typecheck: `shared`, `provider-core`, `server` all exit 0 (no new diagnostics)
- `vp fmt`, `vp lint --quiet`, `vp run knip:check`, `node scripts/check-zero-telemetry.ts`, `node scripts/check-seams.ts --base develop` — all PASS
- No MCP registration or i18n touched by this diff.

## Follow-up implementation

1. **Advisory receipt.** L0 turn start stores the last emitted advisory in coordinator mode. A qualifying advisory repeats when recon reads increase or output reaches 150% of the last receipt's token count, rounded up.
2. **Auto route switch metrics.** The thread records counts of direct-to-split and direct-to-relay decisions in auto mode, plus the source and time of the most recent qualifying switch.
3. **Truncation metadata.** Delegated wake messages carry optional per-task `truncations` entries with task ID, original length, and inline limit. Lengths follow JavaScript string indexing.

## Verification at `e548787`

- Targeted suites: `shared/coordinator` 18/18, `contracts/coordinator` 6/6, `orchestrationV2` 32/32, `orchestrationInstructions` 13/13, `CoordinatorMode` 8/8, `coordinatorRouting` 8/8, `DelegatedCompletionDelivery` 68/68.
- `vp run check:changed` (75 changed files vs `origin/main`): format/lint/knip/browser tests PASS; unit tests 950/981 with every failure triaged to the known Windows baseline or pre-existing environment issues (evals Wave-1 pruned-module refs, `Path.layer` POSIX worktree paths, Node v24 missing `StatementSync.stat`, asar unpack under dotted `TEMP`) — **zero regressions introduced by this branch**.
- Pre-existing baseline errors untouched: `apps/server/src/plugins/RemoteOrchestration.integration.test.ts:396` typecheck error and the 3 Windows `ClaudeAdapterV2.test.ts` failures.
- `vp fmt`, `vp lint --quiet`, `vp run knip:check`, `node scripts/check-zero-telemetry.ts`, `node scripts/check-seams.ts --base develop` — all PASS.

## Remaining steps before merging into `develop`

1. ~~Run `vp run check:changed` on the branch and confirm zero new failures.~~ Done at `e548787` (verdict CLEAN).
2. ~~Merge into `develop` after verification.~~ Merged locally into `develop`; remote push/cleanup awaits maintainer confirmation.
