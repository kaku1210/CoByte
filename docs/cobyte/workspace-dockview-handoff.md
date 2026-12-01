# Reviewer & Merge Handoff — Track 6: Dockview Multi-Pane Workspace Shell & Pinned Quick Commands

> Companion Chinese version: [workspace-dockview-handoff.zh-CN.md](./workspace-dockview-handoff.zh-CN.md)

## 1. Branch & Scope Summary

- **Feature branch**: `feat/workspace-dockview-pinned` (branched from `addc3ad`)
- **Primary implementation commit**: `66f13de` (`feat(web): add Dockview multi-pane workspace shell and Pinned Quick Commands`)
- **Target integration branch**: `develop` (do **not** merge directly into `main`)
- **New third-party dependencies**: **None** (`pnpm-lock.yaml` untouched; Track-3 first-party compiled React Dockview implementation)
- **Strict seam files (`seam-ledger.json`)**: **None modified** (`ChatView.tsx`, `RightPanelSurfaceContent.tsx`, `SettingsSidebarNav.tsx`, `MessagesTimeline.tsx` remain clean)
- **Parallel-dev write boundary respected**: No edits under `CoordinatorModeControl.tsx`, `apps/web/src/components/usage/`, `apps/server/`, `plugins/`, `infra/`, or `docs/cobyte/DEVELOPMENT_STATUS.md`.

### What Was Delivered

1. **Dockview Multi-Pane Workspace Shell**
   - Pure split-tree layout engine in `packages/client-runtime/src/state/workspaceLayout.ts` (exported via `@cobyte/client-runtime/state/workspace-layout`): horizontal/vertical splits, 5-zone drag-to-dock (`left`, `right`, `top`, `bottom`, `center`), tab reordering, 15% min-ratio clamped resizing, 4 presets (`single`, `chat-plugin-right`, `chat-bottom-dock`, `three-column`), defensive persistence decoding, and one-click reset.
   - React adapter & shell in `apps/web/src/components/workspace/DockviewAdapter.tsx` and `WorkspaceDockShell.tsx`, mounted in `apps/web/src/routes/_chat.tsx`.
   - Reuses the existing `PluginDockPanelHost` (`dockPanel` slot) inside the `plugin-dock` pane and adds 3 dockable built-in panes: `WorkspaceScratchpadPane`, `QuickCommandsDockPane`, and `WorkspaceInspectorPane`.
2. **Pinned Quick Commands**
   - Pure state & validation model in `packages/client-runtime/src/state/pinnedQuickCommands.ts` (exported via `@cobyte/client-runtime/state/pinned-quick-commands`): `prompt`, `workspace-action`, and `palette-query` commands, CRUD, pin/unpin, reorder/move, reset defaults, and 8 starter commands.
   - Collapsible bottom strip (`PinnedQuickCommandsBar.tsx`, `@dnd-kit/sortable` drag-to-reorder, layout menu, reset layout button), full management dialog (`PinnedQuickCommandDialog.tsx`), and executor hook (`useQuickCommandExecutor.ts`, supporting 16 workspace actions + composer prompt insert/append + command palette query).
3. **10-Locale i18n Synchronization**
   - Updated all 10 translation catalogs under `apps/web/src/i18n/translations/*.json` (`en`, `de`, `es`, `fr`, `ja`, `ko`, `pt-BR`, `ru`, `sv`, `zh`) with 144 new keys and 0 removed keys.

---

## 2. Key Architectural Invariants for Reviewers

1. **Zero-Unmount Portal Hosting for `ChatView` & `PluginDockPanelHost`**
   - `DockviewAdapter.tsx` mounts panel content via `React.createPortal` into stable host slots managed by `DockPanelHostSlot` (`useLayoutEffect` + `useStableCallback`).
   - Splitting, dragging tabs across groups, toggling maximize/restore, applying presets, or resetting layout does **not** unmount `ThreadRouteView` / `ChatView` or drop active streams and composer drafts.
2. **Single-Pane Default & Titlebar / Electron WCO Compatibility**
   - Default layout is a single `workspace-main` pane with `showSinglePaneHeader: false`, and `PinnedQuickCommandsBar` sits at the bottom (`h-9`). This keeps the top `52px` titlebar (`SidebarControl`, `ChatHeader`, `WorkspaceTitlebarControls`, macOS traffic lights, Windows WCO) unobstructed by default.
   - When multi-pane splits or the optional single-pane header are visible, `DockviewAdapter.tsx` applies WCO top-right inset padding to top-right panel groups.
   - `ThreadRouteView` accepts an optional `embeddedInDockShell?: boolean` prop (default `false`) so `_chat.tsx` renders one `<SidebarInset>` inside `WorkspaceDockShell` instead of double-nesting `<SidebarInset className="h-dvh">`.
3. **`PluginDockPanelHost` Coexistence with Seam 11a (`RightPanelSurfaceContent.tsx`)**
   - `RightPanelSurfaceContent.tsx` is a strict seam file and was intentionally not edited.
   - `PluginDockPanelHost` gained a backwards-compatible `variant?: "right-panel" | "dockview"` prop (defaults to `"right-panel"`).
   - `WorkspaceDockShell` watches `PluginSlotStore` (`activeDockPluginId` / `activeDockTree`) and automatically opens/focuses the `plugin-dock` Dockview pane whenever a plugin or MCP `cobyte_ui_control` pushes a `dockPanel` payload. Closing the `plugin-dock` pane calls `clearActivePluginDockPanel()`.
   - In normal chat usage, `RightPanelSurfaceContent` only hits `if (surface === null) return pluginDockPanel` when `rightPanelOpen` is `true` AND `renderedRightPanelSurface === null`. If the reviewer later wishes to retire the legacy `right-panel` fallback entirely, coordinate it as a deliberate `seam-ledger.json` change.
4. **Locale-Dynamic Built-In Quick Command Labels**
   - Built-in quick commands store `label: ""` alongside `builtinKey` in persistence so switching UI language immediately updates their display text via `resolveQuickCommandLabel(...)` rather than freezing an old locale string in `localStorage`.
5. **Client Persistence Keys (Isolated & Defensively Decoded)**
   - `cobyte:workspace-dock-layout:v1` (`WorkspaceDockLayoutState`)
   - `cobyte:pinned-quick-commands:v1` (`PinnedQuickCommandsState`)
   - `cobyte:workspace-scratchpad:v1` (scratchpad text)
   - Corrupt or partial payloads fall back safely to defaults via `decodePersistedWorkspaceLayout` and `decodePersistedPinnedQuickCommands`.

---

## 3. Merge Watchpoints & Post-Merge Steps

### Current Merge Simulation Against `develop`

- Dry-run check (`git merge-tree --write-tree develop HEAD` against `develop` at `85c7920`) completes with **zero conflicts** (`apps/web/src/i18n/translations/zh.json` auto-merges cleanly with `9023cd6`).

### Potential Conflict Areas When Integrating Multiple Parallel Tracks

| File(s)                                                 | Why It May Conflict                                               | How to Resolve Safely                                                                                                                                                     |
| ------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/web/src/i18n/translations/*.json`                 | Other parallel tracks may add UI strings to the same 10 catalogs. | Keep keys from both branches, run `gt generate` if needed, then verify with `node scripts/i18n-check.ts`.                                                                 |
| `packages/client-runtime/package.json`                  | Other tracks may add new subpath exports under `"exports"`.       | Keep additive entries `./state/workspace-layout` and `./state/pinned-quick-commands` alongside sibling exports.                                                           |
| `apps/web/src/routes/_chat.tsx` & `ThreadRouteView.tsx` | Other tracks may adjust route overlays or props.                  | Preserve `<WorkspaceDockShell target={shownTarget} background={modalOpen}>` wrapping `<ThreadRouteView ... embeddedInDockShell />` so `SidebarInset` is not nested twice. |
| `apps/web/src/components/plugin/PluginUiSlots.tsx`      | Plugin UI slot updates from sibling tracks.                       | Preserve `variant?: "right-panel"                                                                                                                                         | "dockview"`and`data-cobyte-dock-host={variant}`on`PluginDockPanelHost`. |

### Post-Merge Housecleaning (Owned by Integrator on `develop`)

- Record Track 6 completion and commit SHA in `docs/cobyte/DEVELOPMENT_STATUS.md` (intentionally left untouched on this branch per parallel-dev rules).
- Optionally link this handoff/architecture note from `docs/cobyte/README.md` if you want it indexed long-term (or archive/remove after Track 6 settles on `develop`).

---

## 4. Verification Status & Required Reviewer Checks Before Merging

### Already Verified on This Branch (Static & Policy Gates)

- [x] `vp run --filter @cobyte/client-runtime typecheck` — PASS
- [x] `apps/web` `effect-tsgo tsrs --noEmit` — PASS
- [x] `vp lint --report-unused-disable-directives` on all 16 changed/new code files — PASS (0 errors, 0 warnings)
- [x] React Compiler (`oxc-transform-react`) on all 14 changed/new `apps/web/src` files — PASS (14/14)
- [x] `node scripts/i18n-check.ts` (all 10 locales) — PASS
- [x] `knip` (`apps/web` + `packages/client-runtime`) — PASS
- [x] `node scripts/check-seams.ts --base develop` — PASS
- [x] `node scripts/check-zero-telemetry.ts` — PASS

### Intentionally Deferred (Must Be Executed by Reviewer / CI Before Merge)

> Per parallel-development instructions, runtime test suites (`vp test`, browser tests, E2E) were skipped during branch implementation. Please run the following before merging into `develop`:

1. **Automated Test & Changed Checks**
   ```bash
   vp run check:changed
   vp test run packages/client-runtime apps/web
   ```
2. **Manual UI & Electron Desktop Smoke Checklist**
   - [ ] **Split & Drag-to-Dock**: Open a thread, type unsent text into the composer, split right/down, drag panes onto all 5 drop zones (`left`/`right`/`top`/`bottom`/`center`), reorder tabs, drag splitter handles (mouse + keyboard Arrow/Home + double-click equalize), and maximize/restore a group. Confirm the chat thread does **not** remount and composer text stays intact.
   - [ ] **Persistence & Reset**: Reload the page and confirm the split layout, scratchpad notes, and pinned commands persist. Click **Reset layout** and confirm clean return to single-pane default.
   - [ ] **Plugin Dock Integration**: Trigger `open_dock_panel` (from a plugin or MCP `cobyte_ui_control`) and verify `plugin-dock` opens/focuses inside Dockview, renders the `PluginNodeRenderer` tree, and closes cleanly without duplicating inside the chat right panel.
   - [ ] **Pinned Quick Commands**: Collapse/expand the bottom bar, drag-reorder pinned items, trigger each built-in type (`prompt`, `workspace-action`, `palette-query`), create/edit/pin/unpin/delete custom commands in the dialog, and switch locale (`en` ↔ `zh`) to confirm built-in labels localize dynamically.
   - [ ] **Desktop Window Chrome & Narrow Viewport**: Verify top-right controls do not collide with Windows WCO or macOS traffic lights in both single-pane default and split/header-visible modes, and verify the chat view remains usable at narrow widths.

---

## 5. Suggested Follow-Up Enhancements (Non-Blocking)

- Add focused Vitest unit suites for `packages/client-runtime/src/state/workspaceLayout.ts` and `pinnedQuickCommands.ts`, plus a browser test covering Dockview split/reset persistence without unmounting `ChatView`.
- Optionally wire dedicated keybindings / command-palette entries for Dockview split & reset commands in a follow-up PR.
