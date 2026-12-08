# CoByte V2 Client UI Architecture & Spatial Topology Design

> Normative visual tokens and CSS matrices: [docs/cobyte/web-ui-v2-design-spec.md](../../../docs/cobyte/web-ui-v2-design-spec.md) ([中文版](../../../docs/cobyte/web-ui-v2-design-spec.zh-CN.md)) · Pre-development isolation & seam migration runbook: [handoff.md](./handoff.md).

## 1. Architecture Overview & State Ownership

| Subsystem                            | Authoritative Owner                                                                 | Responsibilities & Invariants                                                                                                                                                                                                                                                                                                                                                              |
| :----------------------------------- | :---------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Equal-Citizen Dock Tree & Floats** | `@cobyte/client-runtime/state/workspace-layout`                                     | Pure deterministic state tree (`root: DockLayoutNode`, `floats: readonly DockFloatingGroup[]`, `panels`, `directoryMode: 'docked' \| 'arc-drawer'`, `focusedSessionPanelId`). Persisted under `cobyte:workspace-dock-layout:v2` with defensive schema decoding and fallback presets.                                                                                                       |
| **Day/Night & Material Engine**      | `apps/web/src/` (`uiStateStore` + appearance hook) & `apps/desktop` (`nativeTheme`) | Manages `appearanceMode: 'system' \| 'light' \| 'dark'` (default `'system'`), `lightMaterial: 'daylight-ice'`, `darkMaterial: 'obsidian-aurora' \| 'titanium-obsidian' \| 'nebula-translucent'` (default `'obsidian-aurora'`), and `glassPerformanceTier: 'auto' \| 't0' \| 't1' \| 't2'`. Persisted client-side (`cobyte:v2-appearance:v1`) for 100% V1 Server Wire Schema compatibility. |
| **Zero-Unmount Portal Host**         | `apps/web/src/components/workspace/`                                                | Renders every active `session:<envId>:<threadId>`, `terminal`, `diff`, `preview`, `files`, `settings`, and `plugin-dock` inside stable `React.createPortal` slots keyed by panel ID so splits, tab merges, tear-offs, and preset switches never unmount active streams or composer drafts.                                                                                                 |
| **Plugin UI Seam (`ui-slots-v01`)**  | `apps/web/src/` + [seam-ledger.json](../../../seam-ledger.json)                     | Migrates the 4 registered `ui-slots-v01` plugin slots directly onto V2's frameless paper/mica hosts (`plugin-dock` pane, V2 conversation timeline, V2 5-group Settings plugins section, and V2 session header/composer slots), keeping `@cobyte/plugin-ui-renderer` strictly zero-`effect` and inheriting `--pg-bg` / radius ladder tokens.                                                |
| **Dual-Client Live Server Bridge**   | `apps/web/vite.config.ts` (`COBYTE_SINGLE_ORIGIN_DEV=1` + `COBYTE_PORT=3773`)       | Proxies `/api`, `/ws`, `/oauth`, and `/.well-known` from the pure V2 Vite dev client directly to the live production V1 Server (`127.0.0.1:3773`) hosted by `CoByte.exe`, never opening `~/.cobyte/userdata/statev2.sqlite` directly.                                                                                                                                                      |

## 2. In-Place V1 Eradication & Zero-Downtime Development Strategy

### Why In-Place Replacement Over a `V1 ⇄ V2` Toggle

Maintaining V1's 4-layer nested wrappers (`Sidebar.tsx`, `RightPanelTabs.tsx`, `ThreadTerminalDrawer.tsx`, and 20 settings sub-routes) alongside V2 behind a runtime switch would force dual mounting contracts across routes, double bundle weight, and leave fragile legacy coupling across strict seams. Therefore:

1. **100% Legacy UI Removal on `feat/web-ui-v2`**: `apps/web/src/` is reshaped directly in-place. Superseded V1 layout shells, full-width gray tab bars, `1px` bordered nested chat cards, and the 20 scattered settings pages are deleted outright (`vp run knip:check` enforces zero dead exports/files).
2. **Seam Ledger Co-Evolution**: The 4 `ui-slots-v01` anchors in `seam-ledger.json` move cleanly onto their V2 host components in lockstep so `node scripts/check-seams.ts --base develop` passes without orphaned V1 files.
3. **Dual Clients Against Single Live V1 Server**:
   - Production V1 `CoByte.exe` runs continuously as the stable host for `apps/server` (`127.0.0.1:3773`) and `statev2.sqlite`.
   - Developers launch only the pure V2 Web client (`COBYTE_SINGLE_ORIGIN_DEV=1 COBYTE_PORT=3773 vp --filter @cobyte/web dev`) or connect via CoByte native environment pairing.
   - Because CoByte's server is event-sourced over WebSocket RPC, both V1 and V2 clients stay synchronized within milliseconds. If V2 reloads during HMR or hits a work-in-progress UI bug, the user continues immediately in the open V1 window while background agents run uninterrupted.
   - Because V2's new layout tree and material tokens live in client storage (`uiStateStore` / `localStorage`), zero incompatible RPC/Wire mutations are required against the running V1 Server.

## 3. Spatial Topology & Drag-and-Drop Mechanics

### Equal-Citizen Panel Descriptor Model

Every workspace entity maps to a unified `DockPanelDescriptor`:

- `session`: `id = "session:<environmentId>:<threadId>"` (multiple concurrent instances supported)
- `session-directory`: `id = "session-directory"` (dockable anywhere in `root` or detached into `'arc-drawer'` via `⌘B` / `Ctrl+B`)
- `terminal`, `diff`, `preview`, `files`, `settings`, `plugin-dock:<pluginId>`, `quick-commands`, `workspace-scratchpad`, `workspace-inspector`

### Hit-Testing & Smart Breathing Seam Choreography

1. **Drag Initiation**: `pointerdown` + `> 5px` movement on any `.s-tab`, `.sess-row`, or `Alt + pointerdown` on any panel body activates `breathing-open` on `.win-main`:
   - Inter-pane `.seam-row` / `.seam-col` transitions from `0px` to `7px`;
   - `.panel-group` transitions `border-radius` from `0px` to `13px` with frosted card sheen;
   - `.seam::after` illuminates a `2.5px` pure CSS gradient rail (`--seam-glow`, **zero `backdrop-filter`** on moving dividers).
2. **Drop Resolution Priority**:
   - **Top-Bar Float Zone** (`clientY <= floatPill.bottom + 4`): Tears panel off into `floats[]` (`15px` radius, `blur(28px) saturate(200%)`, clamped `4px` within arena, `nwse-resize` min `180×120px`).
   - **Outermost Root Perimeter** (`14px` band inside `.dock-arena`): Wraps `root` in a `25% / 75%` root `DockSplitNode` (`root-top` 100% width, `root-bottom` 100% width spanning beneath directory + sessions, `root-left` full-height leftmost column, `root-right` full-height rightmost column).
   - **Group Local 4-Way Split** (`min(rx, 1-rx, ry, 1-ry) <= 0.25`): Splits target `DockGroupNode` `50/50` (`left/right` horizontal or `top/bottom` vertical), subject to the `180px` minimum inline width floor (narrower targets gently recommend `center` hinge merge).
   - **Group Center Hinge Merge** (`min(rx, 1-rx, ry, 1-ry) > 0.25`): Stacks panel into target `DockGroupNode.panelIds` and activates it.
3. **Park Off-Canvas (`×`)**: Removes a session panel from `root` / `floats[]` while leaving its server thread and active runs untouched (`Park ≠ Destroy`). Disabled on the last remaining docked panel so the canvas never empties.

## 4. Optical Material Engine & High-Refresh Guardrails

- **Auto-Follow Resolution**: When `appearanceMode === 'system'`, an atomic listener tracks Electron `nativeTheme` IPC updates and `window.matchMedia('(prefers-color-scheme: dark)')`, resolving to `daylight-ice` in light environments and `darkMaterial` (default `obsidian-aurora`, optionally `titanium-obsidian` or `nebula-translucent`) in dark environments.
- **Anti-Chalkiness & Light-as-Structure**:
  - `daylight-ice` keeps all 4 reading sheets 100% opaque (`#FFFFFF`, `#F1F5FC`, `#F7F9FE`, `#EBF1FA`) inside a `36%` frosted outer frame with a `94%` top specular rim.
  - `obsidian-aurora` uses a `56%` smoked crystal outer frame (`rgba(7,10,18,0.56)`), a `22%` top-left specular refraction rim, `89%–93%` micro-translucent obsidian mica sheets, `#EEF2FB` cold-white ink, and a `10%` smoked crystal active pill with a `24%` top silver filament (never an inverted pure-white tab sticker).
- **Platform & GPU Tiering**:
  - macOS Electron: `titleBarStyle: 'hiddenInset'` + `vibrancy: 'under-window'`.
  - Windows 11 Electron: OS-composited `backgroundMaterial: 'mica'` on main window; CSS `backdrop-filter` restricted to tear-off floats, Arc drawer, and popovers.
  - Automatic `T0` (0 live blur on battery / `prefers-reduced-transparency`), `T1` (`16px / 140%` on 1080p non-Retina), and `T2` (`32px / 200%`, `<= 4` static layers on Retina / `>= 144Hz`).

## 5. Failure Semantics, Edge Cases & Guardrails

- **Corrupt Persisted Layout JSON**: `decodePersistedWorkspaceLayout` validates panel descriptors, ratios, and `floats[]` coordinates, falling back cleanly to the `underdir` / `standard` default layout without throwing or blanking the window.
- **Extreme Multi-Column Splits**: CSS Container Queries (`container-type: inline-size`) step down across `>=560px` (Full), `400–559px` (Compact), `280–399px` (Micro — Slim Composer never collapses), `180–279px` (Vertical Capsule Rail with Peek), and `<180px` (engine hard floor rejecting narrower splits).
- **Background Merged-Tab Approvals**: High-risk `PluginApprovalStore` requests on non-active merged tabs surface a `28px` amber frosted-glass ribbon at the top of that specific column (with 10-min TTL countdown and local main-session `[Approve] / [Deny]` guards) rather than blocking sibling columns with a modal overlay.
- **Remote Mobile Viewport**: `apps/remote` maps multi-session desktop workspaces onto a top horizontal **Stage-Strip** droplet session filmstrip for 1:1 full-screen session takeover instead of squeezing desktop columns horizontally.
