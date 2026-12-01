# Coordinator Auto-Routing & Top-Level Task Accounting — Reviewer & Merge Handoff

> **Branch**: `feat/coordinator-auto-routing` (branched from `develop` at `addc3ad`)
> **Status**: Implementation complete; 6-package `effect-tsgo` typecheck, `check-seams`, `check-zero-telemetry`, 10-language `i18n-check`, `vp fmt`, `vp lint`, and `vp run knip:check` all pass with 0 errors. Runtime test suites were intentionally deferred per parallel-track instructions.

---

## 1. Commits Included on This Branch

1. `5a48e2c` — `feat(coordinator): add auto routing, attempt model evidence, and task accounting`
   - **Contracts (`packages/contracts/src/`)**:
     - `coordinator.ts`: 5-strategy model (`off`, `auto`, `model_relay`, `background_split`, `split_and_relay`), 4 execution routes (`direct`, `model_relay`, `background_split`, `split_and_relay`), mid-run `CoordinatorSwitchReceipt`, `CoordinatorReviewSettings` (including `singleTurnModelSelection`, `deepReviewModelSelection`, `scope`, `reviewOnlyInstanceIds`), `CoordinatorReviewRecord`, `CoordinatorRouteDecision`, `AttemptModelEvidence`, and backward-compatible legacy helpers.
     - `usageAccounting.ts`: Effect Schema contracts for `CoordinatorModelProfile`, `BillingCyclePlanRecord`, `ExclusiveTokenBreakdown`, `TaskCostBreakdown` (Ledger 1), `BillingPeriodActualLedger` (Ledger 2), `TaskDurationMetrics`, `TaskAccountingLedger`, `TaskAccountingSummary`, and paired A/B comparison contracts.
     - `usage.ts`, `settings.ts`, `orchestrationV2.ts`, `orchestratorMcp.ts` (output schemas only — 0 byte impact on input schemas / context budget), `familyCollaborationOverview.ts`.
   - **Pure Shared Engines (`packages/shared/src/`)**:
     - `coordinator.ts`: panel-aligned `resolveCoordinatorDelegationTarget` and `isReviewOnlyModelTarget` / `resolveReviewOnlyInstanceIds`.
     - `coordinatorEvidence.ts`: canonicalization preserving raw model IDs, `isVerifiedModelObservationSource`, `buildAttemptModelEvidence`, `collectRunAttemptEvidence`.
     - `coordinatorAccounting.ts`: streaming/terminal deduplication, parent-aggregate vs child-detail reconciliation, exclusive token channels, frozen model tier classification, two-ledger cost accounting, short-window non-multiplication guardrail, multi-currency safety, and E2E wall-clock duration.
     - `coordinatorComparison.ts`: paired A/B comparison evaluator (`evaluateTaskComparisonPair`, `aggregateTaskComparisonReports`).
     - `coordinatorSwitchInstructions.ts` & `coordinatorCopy.ts`: 10-locale mid-run steering copy and UI labels (`gt-i18n` `msg()`).
   - **Server Orchestration, Routing, & Usage (`apps/server/src/`, `packages/provider-core/src/`)**:
     - `orchestration-v2/coordinatorRouting.ts` & `Orchestrator.ts`: top-level `coordinatorTaskId` allocation/reuse, safe mid-run switch evaluation & direct `liveSession.steerTurn` (downgrading cleanly to `saved_for_next_task` without spawning extra turns after turn completion), stage handoff workspace file verification (`verifyStageHandoffFiles`), and review recording/deduplication.
     - `packages/provider-core/src/server/orchestrationInstructions.ts` & `ProviderTurnStartService.ts`: concise 4-route Auto/Relay/Split main-session instructions (legacy threads unchanged; `COBYTE_ORCHESTRATION_SECTIONS` untouched).
     - `mcp/OrchestratorMcpService.ts`: panel-aligned delegation target resolution, review-only execution guard, loud failure on unavailable pinned tier, and per-attempt model evidence on `task_status` / `thread_read` / `capabilities`.
     - `mcp/toolkits/cobyteControl/tools.ts` & `handlers.ts`: `cobyte_coordinator_route` (`select_route`, `handoff_stage`, `return_to_main`, `record_review`) mounted through `CoByteControlToolkit` (lazy discovery via `// cobyte-seam:mcp-dynamic-bridge`, 0 bytes added to `McpHttpServer.layerTools`).
     - `orchestration-v2/FamilyCollaborationOverviewService.ts`: attaches `coordinatorTaskId`, `activeRoute`, `attemptEvidence`, and mismatch highlights to collaboration overview nodes.
     - `usage/taskAccounting.ts` & `usage/UsageService.ts`: family-wide top-level task accounting (reusing the single transcript scan pass), late native usage model backfill, legacy `thread_level` coverage separation, and environment-wide Billing-Period Actual Spend.
   - **Web UI, i18n, & Docs (`apps/web/src/`, `packages/client-runtime/src/`, `docs/user/`)**:
     - `CoordinatorModeControl.tsx` & `coordinatorModeControl.logic.ts`: 10-locale `gt-react` Composer Collaboration menu with 1-click 5-strategy checkmark list, resident main-chat vs active stage executor display, live switch receipt banner, and collapsible `Advanced (Template & tier models)` section.
     - `TaskAccountingCard.tsx`, `BillingActualsSection.tsx`, `ThreadUsageSummary.tsx` (`By task` view), `UsagePage.tsx` (`Billing-period actual spend` section), and `FamilyCollaborationOverviewPanel.tsx` (route + model evidence + mismatch badges).
     - 10-language web i18n catalog sync (+130 keys across `en`, `de`, `es`, `fr`, `ja`, `ko`, `pt-BR`, `ru`, `sv`, `zh`).
     - User docs updated: `docs/user/composer.md`, `docs/user/portable-handoffs.md`, `docs/user/usage.md`.
2. This handoff documentation (`docs/cobyte/coordinator-auto-routing-handoff.md` and `.zh-CN.md`).

---

## 2. Explicit Scope Boundaries Preserved

- **Not modified (parallel-track isolation)**:
  - `docs/cobyte/DEVELOPMENT_STATUS.md`
  - `openspec/*` (including `openspec/changes/add-coordinator-auto-routing/tasks.md`)
  - `plugins/*`, `infra/*`, `apps/remote/`, `apps/server/src/cloud/`
  - All 16 strict seam-guarded files in `seam-ledger.json` (`apps/server/src/mcp/McpHttpServer.ts`, `apps/server/src/orchestration-v2/RunExecutionService.ts`, `apps/web/src/components/chat/ChatView.tsx`, `apps/server/src/rpc.ts`, `apps/server/src/ws.ts`, `apps/server/src/server.ts`, etc.).
- **Clean boundary with Track 3a / Track 3b (AI Review UI & `$ai-review` Skill)**:
  - Track 2 intentionally does **not** add the standalone circular AI Review composer button, Settings first-screen review model bindings UI, or `$ai-review` Skill.
  - Instead, Track 2 provides the underlying hooks (`CoordinatorReviewSettings.singleTurnModelSelection` / `deepReviewModelSelection` / `scope` / `reviewOnlyInstanceIds`, `resolveCoordinatorDelegationTarget` review roles, and `cobyte_coordinator_route` `record_review`) so Track 3a/3b can integrate directly without contract churn.

---

## 3. Merge & Conflict Guidance for Reviewers

1. **i18n JSON merges (`apps/web/src/i18n/translations/*.json`)**
   - This branch adds 130 new keys across all 10 web locale files via `gt generate`.
   - If sibling branches (e.g., `feat/desktop-relay-connector`, `feat/workspace-dockview-pinned`) also added keys to `apps/web/src/i18n/translations/*.json`, merge both sets of keys (or take the combined code and re-run `node node_modules/gt/bin/main.js generate` inside `apps/web`, restoring translations from both branches), then verify with `node scripts/i18n-check.ts` and `vp fmt`.
2. **`packages/shared/package.json`**
   - Adds 5 subpath exports: `./coordinatorAccounting`, `./coordinatorComparison`, `./coordinatorCopy`, `./coordinatorEvidence`, `./coordinatorSwitchInstructions`. If another branch also adds exports, keep both sets cleanly sorted.
3. **`packages/contracts/src/settings.ts` & `packages/shared/src/serverSettings.ts`**
   - Adds 3 backward-compatible optional settings maps (`coordinatorModelProfiles`, `coordinatorReviewDefaults`, `usageBillingPlans`) with empty defaults. Keep additive merges cleanly if another branch adds settings fields.
4. **Backward compatibility of `UsageSummary`**
   - `USAGE_CONTRACT_VERSION` was intentionally **not** bumped; `taskAccounting` is optional on `UsageSummary`, and `coordinatorTaskId` / `includeTaskAccounting` are optional on `UsageSummaryInput`, so mixed-version clients/environments stay compatible.
5. **Post-merge housekeeping**
   - Once merged and tested on `develop`, update `openspec/changes/add-coordinator-auto-routing/tasks.md` and `docs/cobyte/DEVELOPMENT_STATUS.md` to record Track 2 completion.

---

## 4. Reviewer Verification Checklist

Run these commands after merging into a workspace with dependencies installed (`vp i`):

```bash
# 1. Static & repository gates (already verified passing on this branch)
node scripts/check-seams.ts --base develop
node scripts/check-zero-telemetry.ts
node scripts/i18n-check.ts
vp fmt --check
vp lint --quiet
vp run knip:check

# 2. Typecheck all touched packages (already verified 6/6 PASS)
vp run --filter @cobyte/contracts --filter @cobyte/shared --filter @cobyte/provider-core --filter @cobyte/client-runtime --filter cobyte --filter @cobyte/web typecheck

# 3. Deferred runtime & regression test suites to run before releasing
vp test run apps/server/src/provider/AgentContextBudget.test.ts
vp test run apps/server/src/mcp/McpHttpServer.test.ts
vp test run apps/server/src/plugins.controlPlane.test.ts apps/server/src/plugins.fullControl.test.ts
vp test run apps/server/src/mcp/OrchestratorMcpService.test.ts
vp test run apps/server/src/usage/
vp test run packages/shared/src/coordinator.test.ts
vp test run apps/web/src/components/chat/CoordinatorModeControl.test.tsx apps/web/src/components/chat/coordinatorModeControl.logic.test.ts
vp test run apps/web/src/components/chat/ThreadUsageSummary.test.tsx
vp test run apps/web/src/reactCompilerCoverage.test.ts
```

### Recommended Manual E2E Smoke Check

1. **Composer Collaboration menu**: Open a new thread and verify default mode is **Normal chat**. Switch to **Auto**, **Model relay**, **Background split**, and **Split + relay** with single clicks; expand **Advanced (Template & tier models)** to pin an economy L2/L1 model and configure plan/delivery review modes.
2. **Mid-run switching**: Start a long run, switch strategy mid-run, and confirm the **Switch receipt** updates (`Pending` / `Delivered` / `Adopted` / `Saved for next task`), running tools are not interrupted, and switching near turn end never triggers an unprompted extra turn.
3. **Target resolution & model evidence**: Trigger a delegation with an omitted target while a lower-cost L1/L2 tier is pinned — confirm it dispatches to the pinned tier (never silently inherits an expensive parent model) and fails loudly if the pinned tier is unavailable. Inspect `Attempt model evidence` in **Thread usage → By task** and in **Multi-Agent Collaboration Tree**.
4. **Top-level task accounting & Billing-Period Actual Spend**:
   - Open **Thread details → Thread usage → By task** and verify mutually exclusive token channels, frozen premium/standard/economy totals, task resource cost vs public API equivalent, wall-clock E2E duration, and per-attempt evidence (including retries/failures and any mismatch badge).
   - Open a pre-existing thread created before this change and confirm it reports **Thread-level coverage** rather than misattributing historical turns to the newest task.
   - Open **Usage** and verify **Billing-period actual spend** appears separately from API-equivalent totals.

---

## 5. Key Invariants to Audit

- **Zero context-budget regression**: `cobyte_coordinator_route` is registered inside `CoByteControlToolkit` (lazy discovery), `COBYTE_ORCHESTRATION_SECTIONS` is untouched, and `orchestratorMcp.ts` only extended output schemas. `AgentContextBudget.test.ts` should remain strictly within budget.
- **No silent downgrade or expensive parent inheritance**: When a thread pins an economy L1/L2 model and the model omits `target`, server resolution selects the pinned tier and errors loudly if unavailable rather than silently running on the expensive main model.
- **Resident main-chat model protection**: Under `background_split` (or `off`/`legacy`), the server strictly rejects `cobyte_coordinator_route(handoff_stage)` and relay `select_route` calls so the main chat never switches models. Under `auto` / `model_relay` / `split_and_relay`, if a stage-relay run finishes, fails, cancels, or is interrupted without chaining another relay or calling `return_to_main`, `Orchestrator.restoreResidentMainAfterStageRelay` automatically restores `thread.modelSelection` to `residentMainModelSelection` and clears `stageModelSelection` (while manual user model changes update `residentMainModelSelection`).
- **Review-only model isolation**: Models marked `reviewOnly` (via `coordinatorModelProfiles` or `reviewOnlyInstanceIds`) are rejected for routine execution and stage handoffs, and allowed only for review roles.
- **Honest model evidence**: `provider_request_echo` is never promoted to verified execution; raw observed model IDs are preserved alongside canonicalized slugs; retries and failed attempts remain visible; late native usage backfill upgrades `unknown` / `provider_request_echo` records with `backfilled: true`.
- **Two-ledger cost integrity**:
  - Exclusive token channels (`uncachedInput + cacheRead + cacheWrite + output = totalTokens`; `reasoningTokens` is detail-only and never double-counted).
  - Short-window / shared-pool quotas (`five_hour`, `daily`, `weekly`, `shared_pool`) are never multiplied by monthly subscription fees.
  - Multi-currency totals stay separated per currency unless an explicit `ExchangeRateSnapshot` is supplied.
  - Ledger 2 (`BillingPeriodActualLedger`) counts each subscription plan once per billing cycle and stays strictly separate from public API-equivalent estimates.
- **Zero telemetry & zero plaintext secrets**: Verified via `node scripts/check-zero-telemetry.ts`; no external telemetry SDKs or plaintext credentials added.
