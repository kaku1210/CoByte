# Pre-Development Readiness & Execution Runbook — CoByte V2 Client UI (`feat/web-ui-v2`)

> Normative specifications: [docs/cobyte/web-ui-v2-design-spec.md](../../../docs/cobyte/web-ui-v2-design-spec.md) · [中文版](../../../docs/cobyte/web-ui-v2-design-spec.zh-CN.md) · [proposal.md](./proposal.md) · [design.md](./design.md) · [specs/web-ui-v2/spec.md](./specs/web-ui-v2/spec.md) · [tasks.md](./tasks.md)

## 1. Maintainer Authorization & Absolute Isolation Iron Laws (Highest Priority)

Maintainer directive for `feat/web-ui-v2`:

> Develop and iterate CoByte V2 entirely on the isolated `feat/web-ui-v2` branch/worktree while the maintainer continues running the daily `develop` desktop package undisturbed. Once V2 is 100% complete, verified, and ready for direct replacement, merge `feat/web-ui-v2` into `develop`.

Every agent and contributor working in this worktree MUST enforce four hard boundaries without exception:

1. **Isolated Branch & Worktree Only**: All edits and local `git commit` operations happen strictly on `feat/web-ui-v2` inside this isolated worktree (branched from `develop` at `c4485681`).
2. **No Uninstructed Merge or Push**: **NEVER** merge `feat/web-ui-v2` into `develop` or `main`, and **NEVER** push or tag releases without explicit maintainer instruction.
3. **Zero Mutation of Primary Repo or Live Userdata**: **NEVER** touch the primary `develop` checkout (`E:\CoByte`) and **NEVER** open, read-write, or clean `~/.cobyte/userdata` (`statev2.sqlite`) from dev servers or test suites.
4. **Zero Interference with Installed `develop` Package**: **NEVER** execute `node scripts/notify-local-update.ts` or overwrite `release/local-package.json` while the maintainer uses the `develop` desktop app.

---

## 2. Baseline Source Audit & `ui-slots-v01` Seam Migration Map

### 2.1 Strict `ui-slots-v01` Seam Host Migration Plan ([seam-ledger.json](../../../seam-ledger.json))

Because V2 removes V1's legacy right-panel wrapper and 20-page settings sidebar **100% with zero `V1 ⇄ V2` toggle residue**, the 4 plugin UI slots registered under `ui-slots-v01` migrate cleanly onto V2's frameless paper/mica hosts:

| Plugin UI Slot                                       | Current V1 Seam File & Line Anchors                                                                               | Target V2 Frameless Host                                                                                                            | Migration Phase & `check-seams.ts` Rule                                                                                                                                                                             |
| :--------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **`dockPanel`** (`PluginDockPanelHost`)              | `apps/web/src/components/chat/RightPanelSurfaceContent.tsx` (`L32`, `L92–L95`)                                    | Equal-citizen `plugin-dock` pane host inside `apps/web/src/components/workspace/` (inheriting `--pg-bg` & concentric radius tokens) | **Phase 1 / 2**: Move `// cobyte-seam:ui-slots-v01` block to the V2 `plugin-dock` host and update `seam-ledger.json` `ui-slots-v01.file` in lockstep before deleting `RightPanelSurfaceContent.tsx`.                |
| **`settingsSection`** (`PluginSettingsSidebarGroup`) | `apps/web/src/components/settings/SettingsSidebarNav.tsx` (`L56`, `L410–L412`)                                    | Group 3 (**Plugins**) inline section inside V2's consolidated 1-Canvas 5-Group `Settings` surface (`⌘,` instant filter)             | **Phase 3**: Move `// cobyte-seam:ui-slots-v01` block to V2 `Settings` host and update `seam-ledger.json` `ui-slots-v01.file` in lockstep before deleting `SettingsSidebarNav.tsx` & 20 legacy settings sub-routes. |
| **`timelineCard`** (`PluginTimelineCardHost`)        | `apps/web/src/components/chat/MessagesTimeline.tsx` (`L32–L33`, `L1472–L1486`, `L1867–L1869`)                     | Retained in `MessagesTimeline.tsx` (restyled to editorial card-free paper typography)                                               | **Phase 2**: Preserve `ui-slots-v01` tags in `MessagesTimeline.tsx` (or mark `idea-sync` / co-update ledger if refactored).                                                                                         |
| **`statusBarItem`** (`PluginStatusBarStrip`)         | `apps/web/src/components/ChatView.tsx` (`L58`, `L74`, `L2777–L2790`, `L2803–L2806`, `L4060–L4062`, `L4232–L4236`) | Retained on `ChatView.tsx` session surface (adapted for multi-instance parallel portal mounting & Slim Composer)                    | **Phase 2**: Preserve all `ui-slots-v01` tags inside `ChatView.tsx`.                                                                                                                                                |

### 2.2 V1 Legacy Containers Slated for 100% Removal (`vp run knip:check` Zero-Residue Gate)

- **Phase 1–2 Workspace Chrome Replacement**:
  - Outer fixed sidebar wrapper: `apps/web/src/components/AppSidebarLayout.tsx` & `apps/web/src/components/Sidebar.tsx` → superseded by equal-citizen `session-directory` dock node + optional `⌘B` Arc Floating Directory Drawer;
  - Embedded right panel wrapper: `apps/web/src/components/chat/RightPanelTabs.tsx` & `RightPanelSurfaceContent.tsx` → superseded by equal-citizen `diff`, `preview`, `files`, and `plugin-dock` tree nodes;
  - Bottom drawer wrapper: `apps/web/src/components/chat/ThreadTerminalDrawer.tsx` → superseded by equal-citizen `terminal` tree node (dockable beneath `session-directory`, full-width `root-bottom`, or torn off into `floats[]`).
- **Phase 3 Settings Consolidation**:
  - The ~20 fragmented `_chat.settings.*.tsx` sub-routes and `SettingsSidebarNav.tsx` → superseded by the single-canvas 5-group `Settings` pane/route with top `⌘,` (`Ctrl+,`) instant typeahead filtering and locked Zero-Telemetry badge.

---

## 3. Dual-Client Live `develop` Server (`127.0.0.1:3773`) Testing Protocol

To test V2 against live threads and providers without touching `~/.cobyte/userdata/statev2.sqlite` or interrupting the maintainer's running `develop` desktop app:

1. Keep the installed `develop` `CoByte.exe` running (serving WebSocket/HTTP RPC on `127.0.0.1:3773`).
2. Launch **only** the pure V2 Web client from this worktree using [apps/web/vite.config.ts](../../../apps/web/vite.config.ts) single-origin dev proxy (never set `VITE_HTTP_URL` or `VITE_WS_URL`):
   ```powershell
   $env:COBYTE_SINGLE_ORIGIN_DEV = "1"
   $env:COBYTE_PORT = "3773"
   vp --filter @cobyte/web dev
   ```
3. Persist V2-only client state locally so zero incompatible Wire Schema mutations hit the `develop` Server:
   - `cobyte:workspace-dock-layout:v2` — equal-citizen recursive binary/n-ary dock tree, `floats[]` coordinates, `directoryMode`, and active session panel mappings;
   - `cobyte:v2-appearance:v1` — `appearanceMode` (`'system' | 'light' | 'dark'`), `lightMaterial` (`'daylight-ice'`), `darkMaterial` (`'obsidian-aurora' | 'titanium-obsidian' | 'nebula-translucent'`), and `glassPerformanceTier` (`'auto' | 't0' | 't1' | 't2'`).

---

## 4. `Gemini-Fable-GPT` Multi-Model Orchestration & Per-Phase Commit Plan

| Phase                                                                        | Model Division (`Gemini-Fable-GPT`)                                                                                                                                                                                                                                                                                                                                                                                           | Deliverables                                                                                                                                                                                                                             | Required Verification Gates & Commit                                                                                                                                                                                                                                         |
| :--------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 1: Spatial Skeleton & Optical Material Base**                        | **GPT/Codex**: `@cobyte/client-runtime/state/workspace-layout` V2 tree + `floats[]` + `14px` root dock + `180px` clamp + unit tests.<br>**FableAI**: `1 Light + 3 Dark` CSS material tokens, Smart Breathing Seam (`0px → 7px`), tear-off float glass.<br>**Gemini**: In-place workspace shell wiring, zero-unmount portals, Electron `mica`/`under-window`, `seam-ledger.json` update.                                       | Equal-citizen dock engine, `daylight-ice` + `obsidian-aurora` (default dark) + `titanium-obsidian` + `nebula-translucent` day/night auto-follow, `Alt` quick-drag, `Layout ▾` presets.                                                   | `vp test run packages/client-runtime`, `typecheck`, `check-seams.ts --base develop`, `check-zero-telemetry.ts`, `vp fmt`, `vp lint --quiet` → `feat(web): add V2 equal-citizen dock engine and day-night glass material base`                                                |
| **Phase 2: Core Parallel Surfaces, Trough-Free Headers & V1 Chrome Removal** | **FableAI**: ①+③ trough-free paper micromark / coalesced droplet headers, ② hover stealth `[↗]/[×]` capsule, Zero-Badge directory, editorial card-free chat stream, `28px` amber approval ribbon.<br>**GPT/Codex**: Container-query `180–279px` rail logic, portal retention browser tests, `knip` legacy V1 chrome cleanup.<br>**Gemini**: Multi-session `ChatView` / `Terminal` / `Diff` / `Preview` / `Files` integration. | Simultaneous 4+ live AI sessions, `Terminal` docked beneath `Session Directory`, `⌘B` Arc drawer, `Park ≠ Destroy` lifecycle, bidirectional focus sync, removal of V1 `Sidebar.tsx` / `RightPanelTabs.tsx` / `ThreadTerminalDrawer.tsx`. | Browser portal & multi-session tests, `vp run knip:check`, `typecheck`, `check-seams.ts --base develop`, `check-zero-telemetry.ts`, `vp fmt`, `vp lint --quiet` → `feat(web): reshape parallel session surfaces and remove legacy V1 workspace chrome`                       |
| **Phase 3: 1-Canvas 5-Group Settings, Plugin Taming, i18n & Full Closure**   | **FableAI**: 1-canvas 5-group `Settings` (`⌘,` search + locked Zero-Telemetry badge), plugin token taming, Ink Bloom / Card Whisper / Aurora Follow micro-interactions, `apps/remote` `Stage-Strip`.<br>**GPT/Codex**: Settings search & regression tests, `knip` verification of 20 deleted V1 settings routes.<br>**Gemini**: 10-locale `i18n` sync, `$ai-review` delivery check, full repo gate sign-off.                  | Consolidated 5-group Settings replacing 20 V1 pages, plugin UI material inheritance, mobile `Stage-Strip` projection, 10-language translations (`en`, `de`, `es`, `fr`, `ja`, `ko`, `pt-BR`, `ru`, `sv`, `zh`).                          | `vp fmt`, `vp lint --quiet`, `vp run knip:check`, `node scripts/check-seams.ts --base develop`, `node scripts/check-zero-telemetry.ts`, `node scripts/i18n-check.ts`, `typecheck`, targeted tests → `feat(web): consolidate V2 five-group settings, plugin taming, and i18n` |

---

## 5. Pre-Development Environment Readiness Checklist (Verified on `feat/web-ui-v2`)

- [x] Isolated git worktree active on branch `feat/web-ui-v2` (based on `develop` `c4485681`), primary `E:\CoByte` checkout untouched.
- [x] Workspace dependencies linked offline from local pnpm store (`vp install --prefer-offline` — 38 workspace projects ready, `.vite-hooks/pre-commit` operational with `<worktree>\node_modules\.bin` on `PATH`).
- [x] Multi-model orchestrator capabilities verified (`gemini_ultra` / `gemini-4-carbon`, `fableAI` / `claude-fable-5-2`, `codex` / `gpt-6.2-sol` online and callable via `delegate_task`).
- [x] Baseline TypeScript compiler verified (`vp run --filter @cobyte/client-runtime typecheck` — `effect-tsgo` exit 0).
- [x] Baseline repository gates verified (`vp fmt` PASS, `node scripts/check-seams.ts --base develop` PASS, `node scripts/check-zero-telemetry.ts` PASS).
- [x] Zero business source files modified yet — ready to execute Phase 1 immediately upon maintainer command.

---

## 6. Cross-Device Continuation Handoff: V1 → V2 Reuse Map, Prototypes & Open Decisions

### 6.1 Bundled Self-Contained Interactive Prototypes (`01`–`11`) & Full V1 Control Inventory

Open or preview any file directly on any machine after checking out `feat/web-ui-v2` (full index in [prototypes/README.md](./prototypes/README.md), full `file:line` V1 audit in [v1-to-v2-full-control-inventory.md](./v1-to-v2-full-control-inventory.md)):

1. **[prototypes/11-v2-options-and-states-comparison.html](./prototypes/11-v2-options-and-states-comparison.html)** — Live **Plan A ⇄ Plan B** visual comparison for all 3 pending UX micro-decisions (`⌘,` Settings sheet vs docked split column; header `branch · PR ▾` popover vs docked `Inspector` column; unified 3-column Model+Mode popover vs explicit `Plan ▾` composer capsule) PLUS **5 V2 v1.0 runtime & narrow-column Container-Query states** (Draft multi-model parallel setup, single-session quiet paper reading, merged tabs + `28px` amber approval + queue steer, rate-limit fallback ribbon, and `>=400px` / `290px` / `190px` Vertical Rail comparison).
2. **[prototypes/10-v2-page-controls-anatomy-showroom.html](./prototypes/10-v2-page-controls-anatomy-showroom.html)** — Complete V2 v1.0 page & micro-control anatomy across 3 interactive scenes (Scene ① Session + Slim Composer 3-column Model/Traits, Collab/AI Review, Permissions, `@`/`/`, `+ New Session` Worktree, `branch · PR #42 ✓` workbench popover, `28px` amber ribbon; Scene ② `Layout ▾`, Zero-Badge directory right-click lifecycle menu vs `× Park`, project menu, `⌘K` Command Palette; Scene ③ `1-Canvas + 5-Group` Settings with 4-axis scope + `⌘,` fuzzy search + locked Zero-Telemetry badge).
3. **[prototypes/09-v2-spatial-material-showroom.html](./prototypes/09-v2-spatial-material-showroom.html)** — Equal-citizen recursive split tree (`Session Directory` + bottom-left `Terminal` + multi-column/merged sessions + tear-off floats + `⌘B` Arc drawer), Smart Breathing Seam (`0px` → `7px`), zero-badge directory, and `1 Light + 3 Dark` day/night auto-follow materials.
4. **Historical Design Comparison Trail (`01`–`08`)**: [01-macos-glass-showroom.html](./prototypes/01-macos-glass-showroom.html) through [08-v2-final-cockpit-session-list.html](./prototypes/08-v2-final-cockpit-session-list.html), preserving every multi-paradigm anti-fragmentation, header Option ①/②/③, and directory comparison evaluated during design sign-off.

### 6.2 Underlying V1 Logic Modules to Reuse Under V2 Surfaces (Zero Reinvention of RPC/State)

| V2 Surface                                     | Existing Logic / State Modules in `apps/web/src/` to Reuse                                                                                                                                                                                                                                                                         |
| :--------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **3-Column Model & Traits Popover**            | `components/chat/ProviderModelPicker.tsx`, `ModelPickerSidebar.tsx`, `ModelPickerContent.tsx`, `ComposerModelEffort.tsx`, `TraitsPicker.tsx`                                                                                                                                                                                       |
| **Collab, AI Review & Runtime Permissions**    | `components/chat/CoordinatorModeControl.tsx`, `runtimeModeConfig.ts`, `ComposerFooterControls.tsx`                                                                                                                                                                                                                                 |
| **Rich Input, `@ / $ #` Triggers & Queue**     | `components/chat/ChatComposer.tsx`, `ComposerPromptEditorTiptap`, `useComposerMenuItems.ts`, `QueuedRunsControl.tsx`, `ComposerPrimaryActions.tsx`                                                                                                                                                                                 |
| **New-Session Machine / Worktree / Branch**    | `components/BranchToolbar.tsx`, `BranchToolbarEnvironmentSelector.tsx`, `BranchToolbarEnvModeSelector.tsx`                                                                                                                                                                                                                         |
| **Header `Branch · PR` Workbench Popover**     | `components/chat/OpenInPicker.tsx`, `ProjectScriptsControl.tsx`, `GitActionsControl.logic.ts`, `ThreadDetailsPrRow.tsx`, `ThreadRelationshipsControl.tsx`, `ThreadUsageSummary.tsx`, `ThreadTaskList.tsx`                                                                                                                          |
| **Directory Context Menus & `⌘K` Palette**     | `hooks/useThreadActionMenu.ts`, `components/threadActionMenu.logic.ts`, `components/CommandPalette.tsx`, `components/sidebar/SidebarDeviceFilter.tsx`                                                                                                                                                                              |
| **1-Canvas 5-Group Settings & Control Center** | `hooks/useSettings.ts`, `components/settings/settingsSearch.ts`, `SettingsPanels.tsx`, `ProviderSettingsPanel.tsx`, `KeybindingsSettings.tsx`, `ConnectionsSettings.tsx`, `DiagnosticsSettings.tsx`, `components/plugin/CoByteControlCenterModal.tsx`, `PluginUiSlots.tsx`                                                         |
| **Retained Standalone System Guards**          | `routes/welcome.tsx` (`FirstRunGate.tsx`), `routes/pair.tsx`, `routes/connect-agent.tsx`, `components/settings/ThemeEditorHost.tsx`, `components/plugin/LegacyMigrationStartupPrompt.tsx`, `AddProjectToMachineDialog.tsx`, `WorktreeLayoutApprovalDialogHost.tsx`, `desktop/SshPasswordPromptDialog.tsx`, `ConfirmDialogHost.tsx` |

### 6.3 Three Open UX Micro-Decisions for Final Confirmation Before Coding

See Section 7.3 of [docs/cobyte/web-ui-v2-design-spec.md](../../../docs/cobyte/web-ui-v2-design-spec.md#73-three-open-ux-micro-decisions-pending-maintainer-pick-on-next-device) ([中文版](../../../docs/cobyte/web-ui-v2-design-spec.zh-CN.md)):

1. **`⌘,` Settings Default Opening Mode**: **Option A (Default)** centered large frosted-glass sheet with `[◫ Dock into Split Column]` vs **Option B** direct right-hand split column in the dock tree.
2. **Session Details & Git Workbench**: **Option A (Default)** single `branch · PR #N ✓ ▾` header micro-pill opening the frosted workbench popover (zero persistent details sidebar) vs **Option B** also keeping a dedicated dockable `Inspector` preset item.
3. **Model + Effort + `Default / Plan` Mode**: **Option A (Default)** unified 3-column frosted popover under `Model · Effort ▾` vs **Option B** splitting `Default / Plan` into a separate Slim Composer chip.

### 6.4 Resuming on Another Device (Quickstart Commands)

```bash
# Create an isolated sibling worktree tracking origin/feat/web-ui-v2 (leave main develop checkout untouched!)
git fetch origin feat/web-ui-v2
git worktree add ../CoByte-web-ui-v2 -b feat/web-ui-v2 origin/feat/web-ui-v2
cd ../CoByte-web-ui-v2
vp install
```

Then read [docs/cobyte/web-ui-v2-design-spec.zh-CN.md](../../../docs/cobyte/web-ui-v2-design-spec.zh-CN.md) + this `handoff.md`, confirm Options 1–3 above, and proceed sequentially through Phase 1 → Phase 2 → Phase 3 in [tasks.md](./tasks.md).
