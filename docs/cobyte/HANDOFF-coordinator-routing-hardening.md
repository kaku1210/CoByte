# Handoff — Coordinator Routing Hardening (`feat/coordinator-routing-hardening`)

Status: implemented & verified, **not yet merged into `develop`** (kept on the branch, pushed to remote for continued development elsewhere).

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

## Remaining steps before merging into `develop`

1. Run `vp run check:changed` on the branch and confirm zero new failures.
2. Merge into `develop` after verification and maintainer confirmation.
