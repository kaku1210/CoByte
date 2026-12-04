# Handoff — Coordinator Routing Hardening (`feat/coordinator-routing-hardening`)

Status: implemented & verified, **not yet merged into `develop`** (kept on the branch, pushed to remote for continued development elsewhere).

Last local head: `c8405f1` feat(coordinator): cap delegated wake payloads at 1600 chars and add heavy-direct-turn advisory

## Done on this branch (committed, gates green)

1. **1600-char cap on delegated wake payloads.** Each delegated completion result inlined into a parent wake message is truncated to 1600 chars, with a full-result lookup pointer appended after truncation so L0 can re-read on demand instead of accumulating raw output (`apps/server/src/orchestration-v2/Orchestrator.ts` + `DelegatedCompletionDelivery` tests).
2. **Heavy-direct-turn auto-routing advisory.** `evaluateAutoRoutingGuardrail` (`packages/shared/src/coordinator.ts`) fires in `auto` strategy when a turn stays on the `direct` route and accumulates ≥3 recon reads or ≥12k output tokens, advising L0 to consider `background_split` via `delegate_task`. Suppressed when the user explicitly pinned `direct` (rationale present) and rendered only for the L0 tier view. Wired through `ProviderTurnStartService.ts` → `buildCoordinatorInstructions` (`packages/provider-core/src/server/orchestrationInstructions.ts`) as the last role line.

Verification at `c8405f1`:

- `vp test run packages/shared/src/coordinator.test.ts` → 17/17; `vp test run apps/server/src/orchestration-v2/DelegatedCompletionDelivery.test.ts` → 68/68
- typecheck: `shared`, `provider-core`, `server` all exit 0 (no new diagnostics)
- `vp fmt`, `vp lint --quiet`, `vp run knip:check`, `node scripts/check-zero-telemetry.ts`, `node scripts/check-seams.ts --base develop` — all PASS
- No MCP registration or i18n touched by this diff.

## Open items (deliberately NOT implemented — deferred to later development)

1. **Advisory acknowledgment loop.** The advisory is emitted but L0 has no ack/dismiss mechanism; consider a lightweight receipt so repeated advisories can be suppressed for a thread/run.
2. **Relay state matrix for auto-mode route switches.** No branch changes yet for tracking direct → `background_split` / `model_relay` switches (state transitions + metrics attribution for auto-route changes).
3. **Truncation metadata for wake payloads.** The 1600-char truncation currently appends a plain lookup pointer; structured metadata (truncation flag, original length, result id) is not yet attached to wake items.
4. **Runtime regression baseline not verified.** Targeted tests/gates above are green, but a full `vp run check:changed` (or affected-suite run) has not been executed before merge.

## Remaining steps before merging into `develop`

1. Implement or consciously de-scope open items 1–3 (see `.agents/skills/cobyte-dev-workflow/SKILL.md` develop flow).
2. Run `vp run check:changed` on the branch and confirm zero failures (skip i18n check unless copy changes).
3. Merge into `develop` once verified; per repo policy no unasked push/merge/package — this branch itself is pushed for continued work, merge is still pending maintainer decision.
