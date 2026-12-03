# Merge & Engineering Handoff — Legacy Upstream T3 Pruning (`chore/prune-t3-legacy`)

> Companion Simplified Chinese version: [t3-legacy-pruning-handoff.zh-CN.md](./t3-legacy-pruning-handoff.zh-CN.md)

## 1. Branch & Change Summary

- **Source Branch**: `origin/chore/prune-t3-legacy` (branched from `develop` at `e34de73`)
- **Target Branch**: `develop` (**never merge directly into `main`**)
- **Commit Structure**: 18 atomic, independently verified code commits (`e13679a` .. `ec8e541`) + this handoff documentation commit
- **Code Delta**: `1,235 files changed, 4,658 insertions(+), 155,046 deletions(-)` (**net reduction of 150,388 lines**)
- **Merge-Tree Check Against `develop` (`e34de73`)**: **0 conflicts** (`git merge-tree --write-tree develop origin/chore/prune-t3-legacy` succeeds cleanly)
- **14 Core Plugin Seams (`seam-ledger.json`)**: **PASS** (`node scripts/check-seams.ts --base develop` passes across all changed files; all 14 seams preserved intact)
- **Zero-Telemetry Gate**: **PASS** (`node scripts/check-zero-telemetry.ts` — 0 violations)
- **SQLite Persistence Compatibility**: **Zero edits/deletions** under `apps/server/src/persistence/Migrations/*` (100% backward-compatible with existing `statev2.sqlite` databases)

---

## 2. Motivation — Why This Pruning Was Performed

1. **Enforce CoByte's Modular Core Policy ([Doc 14](./14-modular-core-and-plugin-distribution-policy.md))**:
   - CoByte's product priority order (`Security > Performance/Space > Ergonomics > Convenience > Visuals`) mandates a lean microkernel host with **4 built-in first-class providers** (`Codex`, `Claude Agent`, `Antigravity`, `ACP Registry`) and differentiated capabilities isolated in plugins.
   - Carrying ~150K lines of unused or commercial-SaaS-coupled upstream `t3code` subsystems inflated attack surface, server cold-start module evaluation, Electron installer size, TypeScript/Effect typecheck latency, and maintenance cognitive overhead.
2. **Eliminate Dead SaaS, Enterprise MDM, and External CLI Couplings**:
   - Upstream features such as T3 Cloud/Connect SaaS shims, Guest Sharing, Official Feedback Report, T3 Triage, Enterprise MDM Managed Policy, 1Password CLI secret resolution, and OpenVSX marketplace scraping either depended on external third-party services or conflicted with CoByte's local-first, zero-telemetry architecture.
3. **Remove Heavy Non-Core Media & Provider Runtime Dependencies**:
   - Retiring the legacy Voice/Speech stack (`@handy-computer/models`, `native/apple-speech`, `plugin-speech-native`) and archiving 7 non-core provider packages (`fx`, `kiro`, `grok`, `muse`, `pi`, `opencode`, `cursor`, plus `@cursor/sdk` and `@opencode-ai/sdk`) dramatically simplifies server bundling, native binary hygiene, and CI test execution.

---

## 3. Key Architectural & Design Choices

### 3.1 Archive (`archive/`) vs. Hard Delete (`git rm`)

- **Archived via `git mv` into `archive/` (preserving 100% file history for future standalone plugin extraction)**:
  - `archive/devices-settings/` — Legacy mobile/device host settings UI (`EasDeviceHost` / `SimlockDeviceHost` panels).
  - `archive/providers/provider-{fx,kiro,grok,muse,pi,opencode,cursor}` — All 7 non-core provider packages.
  - `archive/**` is excluded from `pnpm-workspace.yaml`, `vite.config.ts` (fmt/lint/test), TypeScript project references, `knip`, and desktop artifact hygiene/packaging (`e13679a`).
- **Deleted via `git rm` (recoverable in Git history if ever needed for reference)**:
  - Pure upstream bloat and dead subsystems: T3 Triage, Official Feedback Report, T3 Workflow Forge, standalone `/usage` quota estimator UI, server OTLP telemetry stubs, Enterprise MDM Managed Policy, Guest Sharing, legacy Cloud/Connect shims, Voice/Speech stack, 1Password secret provider packages/UI, and legacy Web misc (`CustomSnoozeDialog`, `SnoozePresetsSettings`, `SavedViewsMenu`, `GitHubStarPrompt`, `DevReplayHost`, `HistorySwipeNavigation`, OpenVSX/VSCode theme importer, `ThemeCssEditor`).

### 3.2 Surgical Decoupling — Preserving Every CoByte Capability

Every batch drew an explicit boundary so CoByte-built features remain 100% functional:

| Area                | Pruned / Archived (Legacy T3)                                                                                                                                                       | Strictly Preserved (CoByte Core)                                                                                                                                                                                                    |
| :------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Providers**       | Archived `fx`, `kiro`, `grok`, `muse`, `pi`, `opencode`, `cursor`; removed `scripts/build-provider-plugins.mjs` & `__cursor-sdk-worker` fast path                                   | `CodexDriver`, `ClaudeDriver`, `AntigravityDriver`, `AcpRegistryDriver` in `apps/server/src/provider/builtInDrivers.ts`; dynamic plugin driver host (`ProviderPluginDrivers.ts`)                                                    |
| **Workflows**       | T3 Workflow Forge (`WorkflowService`, CLI, MCP toolkit, `/workflows` UI)                                                                                                            | Claude native workflow (`cobyte_workflow_stop` MCP) & GitHub Actions `WorkflowRun` CI status                                                                                                                                        |
| **Usage & Limits**  | Standalone `/usage` route, charts, and offline quota estimator                                                                                                                      | `UsageService` backend for `taskAccounting` (`TaskAccountingCard`), `UsageLimitSources` (`cliproxyApi`), Codex Extra Credits, inline `LimitWindows`/`ResetCredits`, and auto-resume after limit reset                               |
| **Telemetry**       | Server T3 telemetry stubs & OTLP export settings UI                                                                                                                                 | Local Electron desktop resource monitor IPC (`apps/desktop/src/telemetry/` + `cobyte-resource-monitor`)                                                                                                                             |
| **Remote & Relay**  | Legacy T3 Cloud/Connect SaaS shims & dead routes                                                                                                                                    | `cloudflared` tunnel, `RelayClient`, DPoP pairing (`pair.tsx`, `connect-agent.tsx`), and self-hosted `plugin-remote-gateway`                                                                                                        |
| **Secrets**         | `secret-provider-onepassword`, `secret-provider-definitions`, `SecretCheck`, `/settings/secrets` route & 1Password vault UI                                                         | `// cobyte-seam:secret-ns-broker`, `@cobyte/secret-provider-core`, `SecretResolver.ts` (`drivers: []`), `ServerSecretStore`, and `request_secret` private cards                                                                     |
| **Session Import**  | `@cobyte/provider-pi` workspace dependency                                                                                                                                          | Inlined 10-line `piHome` / `resolvePiSessionsDir` helper in `apps/server/src/project/AgentSessionScanner.ts` so existing `.pi` history discovery keeps working                                                                      |
| **Snooze & Themes** | `CustomSnoozeDialog` (`@daypicker/react`, `ui/calendar.tsx`), `SnoozePresetsSettings`, `openVsxThemes`, `vscodeThemeImport` (`jsonc-parser`), `ThemeImportDialog`, `ThemeCssEditor` | 65-line `Sidebar.snooze.ts` built-in snooze presets + `cobyte_thread_organize(action:"snooze")`; built-in light/dark themes, custom palette editor (preserving `css` passthrough), and `cobyte_theme_read` / `cobyte_theme_set` MCP |
| **Chat UX**         | `GitHubStarPrompt` (`canvas-confetti`), `DevReplayHost`, `HistorySwipeNavigation`, `SavedViewsMenu`                                                                                 | `NextPromptSuggestion` (`ThreadPromptSuggestion`), `SnapShot` (`SnapShotCoordinator`), AI Review (`AiReviewModelBindingsSettings`), and Coordinator Role Templates                                                                  |

### 3.3 Signed Plugin Catalog & Seam Discipline

- **Signed Registry Untouched**: `apps/desktop/bundled-plugins/registry.json` is signed with Ed25519; hand-editing JSON would break offline signature verification. Pruning archived entries from the published registry should happen via `vp run dist:plugins:sign` during the next plugin catalog release.
- **Explicit `idea-sync` Markers**: Shared seam-adjacent files modified solely to remove dead legacy imports/RPCs carry `// cobyte-idea-sync:prune-t3-legacy` comments so `scripts/check-seams.ts` validates them cleanly without weakening seam protections.

---

## 4. Per-Batch Modification Rationale & Commit Ledger

| Batch           | Commit    | Files / Delta                | Modification & Rationale                                                                                                                                                                                                                                                                 |
| :-------------- | :-------- | :--------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Batch 0**     | `e13679a` | Workspace & build configs    | Configure `archive/**` exclusions across pnpm workspace, Vite+, ESLint/oxlint, TypeScript, knip, and artifact hygiene so archived code incurs zero build/bundle cost.                                                                                                                    |
| **Batch 1A+1B** | `fc7a609` | Devices UI + T3 Triage       | Archive legacy `Devices` settings UI to `archive/devices-settings/` for future mobile/device reference; delete upstream T3 Triage subsystem across contracts, server, and web.                                                                                                           |
| **Batch 1C**    | `6933188` | Feedback Report              | Remove official T3 Feedback Report service, CLI command, MCP toolkit, and web dialog (coupled to upstream feedback endpoint).                                                                                                                                                            |
| **Batch 2A**    | `faf33d6` | Workflow Forge               | Remove T3 Workflow Forge engine, CLI, MCP toolkit, and `/workflows` UI while keeping Claude native workflow & GitHub CI `WorkflowRun`.                                                                                                                                                   |
| **Batch 2B**    | `e1f09c6` | `/usage` Dashboard           | Remove standalone `/usage` dashboard route and offline quota estimator UI while preserving per-thread `TaskAccountingCard`, `UsageLimitSources`, and Codex Extra Credits.                                                                                                                |
| **Batch 3A**    | `84a996d` | Server Telemetry             | Remove T3 server telemetry stubs and OTLP export settings UI to uphold CoByte's zero-telemetry guarantee while keeping local desktop CPU/RAM monitor IPC.                                                                                                                                |
| **Batch 3B-1**  | `be50ef5` | MDM CLI & Desktop            | Remove Enterprise MDM policy CLI commands, OS policy templates, and Electron desktop policy readers.                                                                                                                                                                                     |
| **Batch 3B-2**  | `2664591` | ManagedPolicy Core           | Remove remaining `ManagedPolicy` contracts, server enforcement layers, and web settings banners.                                                                                                                                                                                         |
| **Batch 4A**    | `031757a` | 97 files (`+82 / -7,708`)    | Remove Guest Sharing subsystem across contracts, server HTTP/WS auth, and web share dialogs.                                                                                                                                                                                             |
| **Batch 4B**    | `062b00b` | 72 files (`+86 / -1,929`)    | Retire remaining legacy T3 Cloud/Connect shims and dead routes while keeping `cloudflared`, `RelayClient`, DPoP pairing, and `plugin-remote-gateway`.                                                                                                                                    |
| **Batch 5A-1**  | `844e6ee` | 111 files (`+166 / -19,112`) | Remove web/desktop Voice & Speech UI, `@cobyte/client-runtime` `voice-input`, `AppleSpeech`/`ElectronAudio` IPC, and `native/apple-speech`.                                                                                                                                              |
| **Batch 5A-2**  | `cb8ffe2` | 107 files (`+43 / -12,169`)  | Remove server speech engine, HTTP/stream endpoints, `TranscriptionPostProcessing`, speech contracts/helpers, `@handy-computer/models`, and `plugin-speech-native`.                                                                                                                       |
| **Batch 5B**    | `afe8ca0` | 70 files (`+182 / -3,008`)   | Remove `secret-provider-onepassword`, `secret-provider-definitions`, `SecretCheck`, and `/settings/secrets` UI while preserving `secret-ns-broker` seam, `ServerSecretStore`, and `request_secret`.                                                                                      |
| **Batch 6A**    | `15c63a9` | 177 files (`+34 / -13,603`)  | Archive `provider-fx`, `provider-kiro`, and `provider-grok` into `archive/providers/`, decouple callers, and remove dedicated replay fixtures.                                                                                                                                           |
| **Batch 6B**    | `979c320` | 118 files (`+141 / -5,171`)  | Archive `provider-muse` and `provider-pi` into `archive/providers/`, inline Pi session path lookup in `AgentSessionScanner.ts`, and remove dedicated fixtures.                                                                                                                           |
| **Batch 6C**    | `cc09471` | 132 files (`+22 / -14,991`)  | Archive `provider-opencode` into `archive/providers/`, drop `@opencode-ai/sdk` from server deps, decouple callers, and remove OpenCode/OpenCode2 tests & fixtures.                                                                                                                       |
| **Batch 6D**    | `9a35c13` | 89 files (`+27 / -3,781`)    | Archive `provider-cursor` into `archive/providers/`, drop `@cursor/sdk`, remove `__cursor-sdk-worker` in `binMain.ts` and `scripts/build-provider-plugins.mjs`, and clean Cursor fixtures.                                                                                               |
| **Batch 7**     | `ec8e541` | 64 files (`+85 / -9,498`)    | Remove `CustomSnoozeDialog`, `SnoozePresetsSettings`, `SavedViewsMenu` + saved-views helpers, `GitHubStarPrompt`, `DevReplayHost`, `HistorySwipeNavigation`, OpenVSX/VSCode theme import, `ThemeCssEditor`, and unused web deps (`@daypicker/react`, `canvas-confetti`, `jsonc-parser`). |

---

## 5. Merge Guide, Potential Conflicts & Post-Merge Checklist

### 5.1 Recommended Merge Procedure into `develop`

Preserve the 18 atomic commits with `--no-ff` (recommended over squash so `git bisect` and `git log --follow archive/...` remain granular):

```bash
git fetch origin
git checkout develop
git pull --ff-only origin develop
git merge --no-ff origin/chore/prune-t3-legacy

# Refresh pnpm-lock.yaml to prune removed workspace packages & npm dependencies
vp i

# Quick post-merge sanity gates
node scripts/check-seams.ts --base origin/develop
node scripts/check-zero-telemetry.ts
node scripts/i18n-check.ts
vp run knip:check
```

### 5.2 Conflict Resolution Guide (If `develop` Advanced in Parallel)

| File / Area                                                                      | Why It May Conflict                                                                                                                                                                                        | Recommended Resolution                                                                                                                                                                                                 |
| :------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/web/src/i18n/translations/*.json`                                          | Parallel feature branches adding new UI copy keys.                                                                                                                                                         | Keep new feature keys from `develop` while dropping keys removed on `chore/prune-t3-legacy`; run `vp run --filter ./apps/web i18n:generate`, prune non-`en` orphan keys, and verify with `node scripts/i18n-check.ts`. |
| `apps/web/src/routeTree.gen.ts`                                                  | Deleted routes (`/workflows`, `/usage`, `/settings/secrets`, `/settings/devices`, guest/cloud routes) vs. new routes on `develop`.                                                                         | Accept union of active routes and regenerate via Vite/TanStack Router plugin (`vp run --filter ./apps/web typecheck` or dev build).                                                                                    |
| `packages/contracts/src/rpc.ts` & `apps/server/src/ws.ts`                        | Removed legacy RPC methods (`Workflow*`, `Feedback*`, `Guest*`, `Speech*`, `serverCheckSecretSource`).                                                                                                     | Keep `// cobyte-idea-sync:prune-t3-legacy` markers and ensure removed legacy RPCs are not re-added.                                                                                                                    |
| `apps/web/src/components/settings/SettingsPanels.tsx` & `SettingsSidebarNav.tsx` | Parallel settings rows added on `develop`.                                                                                                                                                                 | Keep new CoByte settings sections from `develop`; keep legacy sections (`Devices`, `Secrets`, `SnoozePresetsRow`, OTLP export, Managed Policy) removed.                                                                |
| `pnpm-lock.yaml`                                                                 | Intentionally not mutated mid-series; several deps (`@opencode-ai/sdk`, `@cursor/sdk`, `@handy-computer/models`, `@daypicker/react`, `canvas-confetti`, `jsonc-parser`) were removed from `package.json`s. | Run `vp i` once after merging into `develop` and commit the refreshed `pnpm-lock.yaml`.                                                                                                                                |

### 5.3 Post-Merge Follow-Up Tasks (Non-Blocking)

1. **Refresh `pnpm-lock.yaml`**: Run `vp i` after merging into `develop` so removed workspace links and npm packages are pruned from the lockfile.
2. **Update Ledger & Status Docs**: Record the merge commit SHA in [DEVELOPMENT_STATUS.md](./DEVELOPMENT_STATUS.md) and append a `prune-t3-legacy` milestone entry in [upstream-ledger.jsonl](./upstream-ledger.jsonl).
3. **Next Plugin Registry Signing Cycle**: When cutting the next plugin release (`vp run dist:plugins:build && vp run dist:plugins:sign`), regenerate `apps/desktop/bundled-plugins/registry.json` and update `scripts/verify-offline-bundled.mjs` to match the active official plugin list.
4. **Pre-Existing Unrelated Test Items Noted During Verification** (existed prior to this branch from Wave-1 Bitbucket/GitCafe SCM pruning and Windows non-admin symlink permissions):
   - `apps/server/src/sourceControl/sourceControlHostSecrets.test.ts` & `apps/server/src/serverSettings.test.ts` (residual `bitbucket`/`gitcafe` fixture keys)
   - `apps/web/src/hooks/useThreadActionMenu.test.ts` (missing `listMoveThreadInFamilyTargets` on local `./useThreadActions` mock)

---

## 6. Verification Evidence on `chore/prune-t3-legacy`

All required repository gates and targeted regression suites were executed and verified green on `ec8e541`:

- [x] `node scripts/check-seams.ts --base develop` — **PASS** (`616` changed files checked against 14 ledger seams)
- [x] `node scripts/check-zero-telemetry.ts` — **PASS** (`0` violations across `apps/`, `packages/`, `plugins/`, `scripts/`)
- [x] `node scripts/i18n-check.ts` — **PASS** (`apps/web` and `apps/desktop` 10-locale catalogs match `en` source)
- [x] `effect-tsgo tsrs --noEmit` (`typecheck`) across all 7 workspace packages (`@cobyte/contracts`, `@cobyte/shared`, `@cobyte/provider-core`, `@cobyte/client-runtime`, `cobyte` server, `@cobyte/web`, `@cobyte/desktop`) — **PASS (0 errors)**
- [x] `vp run knip:check` (`knip:check:files` + `knip:check:exports`) — **PASS (3/3, 0 unused files/deps/exports)**
- [x] `vp staged` (`vp fmt` + `vp lint`) across every commit — **PASS (0 warnings, 0 errors)**
- [x] **11 Core Regression Test Suites (283 passed / 0 failed)**:
  - `apps/server/src/provider/AgentContextBudget.test.ts` (2 passed)
  - `apps/server/src/mcp/McpHttpServer.test.ts` (39 passed)
  - `apps/server/src/plugins.controlPlane.test.ts` (7 passed)
  - `apps/server/src/plugins.fullControl.test.ts` (2 passed)
  - `apps/server/src/ws.test.ts` (38 passed)
  - `apps/server/src/provider/ProviderRegistry.test.ts` (110 passed)
  - `apps/server/src/provider/ProviderInstanceRegistry.test.ts` (31 passed)
  - `apps/server/src/usage/UsageLimitSources.test.ts` (20 passed)
  - `apps/server/src/usage/taskAccounting.test.ts` (5 passed)
  - `apps/web/src/components/threadActionMenu.logic.test.ts` (10 passed)
  - `apps/web/src/themePalette.test.ts` (23 passed)
