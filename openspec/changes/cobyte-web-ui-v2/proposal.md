# CoByte V2 Client UI: "Still as Paper, Fluid as Glass" & Equal-Citizen Recursive Workspace

## Why

CoByte V1 inherited an IDE-era 4-layer nested wrapper hierarchy (outer `Sidebar.tsx` → `DockviewAdapter.tsx` → embedded `RightPanelTabs.tsx` → bottom `ThreadTerminalDrawer.tsx`), `1px` dark-gray border boxes, full-width gray tab troughs, and ~20 fragmented settings pages. For multi-agent engineering workflows where developers supervise 4 or more parallel AI sessions for 8–10 hours continuously, V1 hits three structural walls:

1. **Sessions Are Trapped in Single-Stage Chrome**: Parallel agent monitoring and workspace utilities (`Session Directory`, `Terminal`, `Diff`, `Preview`, `Project Files`) live in mutually isolated silos rather than sharing one spatial canvas.
2. **Visual Line Fatigue & High-Refresh GPU Hazards**: Persistent `1px` grid dividers, card-in-card-in-bubble chat nesting, and unbudgeted blur layers create visual clutter and threaten 144Hz/240Hz frame pacing.
3. **Dual-Track Legacy Debt Risk**: Keeping V1 alongside V2 behind a `V1 ⇄ V2` runtime toggle would permanently couple new spatial primitives to legacy `Sidebar.tsx` / `RightPanelTabs.tsx` wrappers. Instead, reshaping `apps/web/src/` cleanly in-place on `feat/web-ui-v2` — while running the pure V2 client concurrently against the live production V1 Server (`127.0.0.1:3773`) during development — achieves zero-interruption dogfooding with zero legacy code residue.

## What Changes

- **100% Equal-Citizen Unified Recursive Dock Tree (`@cobyte/client-runtime/state/workspace-layout`)**:
  - Abolish V1's 4-layer wrapper silos (`Sidebar.tsx`, `RightPanelTabs.tsx`, `ThreadTerminalDrawer.tsx`).
  - Promote multiple parallel AI sessions (`session:<environmentId>:<threadId>`) and `session-directory`, `terminal`, `diff`, `preview`, `files`, `settings`, and `plugin-dock` to equal first-class nodes in a single recursive split tree (`DockSplitNode | DockGroupNode`) plus a frameless floating glass layer (`floats[]`).
  - Keep `session-directory` freely splittable/mergeable inside the tree (e.g., docking `terminal` directly beneath `session-directory`), while supporting an optional **Arc Floating Directory Drawer** mode (`⌘B` / `Ctrl+B`).
  - Support 5 Unity-grade drag zones: center hinge merge (`⊕`, `>25%` inner inset), 4-edge local split (`<=25%` edge band), `14px` outermost root-perimeter full-span dock (`root-top`, `root-bottom`, `root-left`, `root-right`), tear-off frameless floating window (`↗` or top-bar float pill), and `Alt + drag` from any panel body, backed by zero-unmount `React.createPortal` hosting.
- **"Still as Paper, Fluid as Glass" & Smart Breathing Seam**:
  - Static 99% state: `0px` inter-pane gaps and `0px` solid divider lines inside a single rounded canvas (`14px–18px`), separating adjacent columns solely through `2%–4%` paper/mica color-temperature or transmission steps (`tone-0..tone-3`).
  - Active drag state: opens a `7px` **Smart Breathing Seam**, rounds panes into `13px` frosted-glass cards, and reveals a pure-gradient `2.5px` magnetic guide rail (strictly zero real-time `backdrop-filter` resampling on moving rails for locked 144Hz/240Hz performance), settling back in `180ms`.
- **Day/Night Auto-Follow & `1 Light + 3 Dark` Optical Material System**:
  - `appearanceMode: 'system' | 'light' | 'dark'` (default `'system'`, tracking Electron `nativeTheme` and `prefers-color-scheme: dark` in real time).
  - Default Light: **`daylight-ice`** (Daylight Ice — translucent frosted frame + `94%` silver specular rim + 4-tier 100% opaque cold Xuan-paper sheets `#FFFFFF / #F1F5FC / #F7F9FE / #EBF1FA`).
  - Default Dark: **`obsidian-aurora`** (Obsidian Aurora Glass — smoked crystal frame + top-left `22%` specular refraction rim + 4-tier `89%–93%` micro-translucent obsidian mica sheets + `10%` smoked crystal active pill with `24%` top silver filament; strictly zero inverted white stickers or chalky gray haze).
  - Two optional dark materials retained in Settings → Layout & Appearance: **`titanium-obsidian`** (`#141519 / #101115 / #181A20 / #0C0D10`) and **`nebula-translucent`** (`64%–80%` transmission gradient).
  - Native platform base: macOS Electron `hiddenInset` + `under-window` vibrancy; Windows 11 Electron main shell `mica` + high-saturation overlay blur + `T0 / T1 / T2` adaptive glass performance tiers.
- **Trough-Free Micromark Headers, Stealth Aux Controls & Zero-Badge Session Directory**:
  - Replace full-width gray tab troughs and generic `"Main Chat"` labels with real session titles + semantic status dots: borderless paper micromarks when `tabs.length === 1`, and coalesced mist capsule tracks + droplet/smoked crystal pills when `tabs.length >= 2`.
  - Top-right `[↗ Tear off]` and `[× Park off-canvas]` pure-icon capsule remains `opacity: 0` until panel hover; clicking `×` strictly parks the session off-canvas without terminating or archiving background agent runs.
  - Zero-Badge Session Directory strictly bans mini-grid stamps, `1·Stack` tags, and `4/6` count pills, expressing state purely through regular muted ink (`440`) for off-canvas, semibold primary ink (`650`) for on-canvas, and a single `--accent-soft` highlight synchronized bidirectionally with canvas focus.
- **Engineering Guardrails, 100% V1 UI Eradication & Dual-Client Single-V1-Server Workflow**:
  - 5-tier Container Queries (`180px` hard column floor, `180–279px` vertical capsule rail, never-collapsing Slim Composer), `28px` amber in-place background approval ribbon (`PluginApprovalStore`), 3 micro-interactions (Ink Bloom, Card Whisper, Aurora Follow), 20 settings pages consolidated into 1 paper canvas + 5 groups (`⌘,` instant filter + locked Zero-Telemetry badge), plugin UI material token inheritance, and mobile `Stage-Strip` horizontal droplet projection.
  - Reshape `apps/web/src/` in-place with **100% V1 UI eradication** (no `V1 ⇄ V2` switch), migrate `ui-slots-v01` in `seam-ledger.json` directly onto V2 frameless hosts, and validate daily via a pure V2 Web client (`COBYTE_SINGLE_ORIGIN_DEV=1 COBYTE_PORT=3773`) connected concurrently alongside the live V1 `CoByte.exe` to the same V1 Server (`127.0.0.1:3773`) with 100% Wire Schema compatibility.

## Capabilities

### New Capabilities

- `web-ui-v2` specifies the "Still as Paper, Fluid as Glass" material constitution, Day/Night auto-follow (`1 Light + 3 Dark` materials & `T0/T1/T2` tiers), 100% equal-citizen unified recursive dock tree (`floats[]` + Arc drawer), trough-free micromark headers, `Park ≠ Destroy` lifecycle, zero-badge session directory, narrow-column guardrails, in-place approval ribbon, 1-canvas 5-group settings, mobile `Stage-Strip` projection, and 100% V1 eradication with dual-client live V1 Server compatibility.

### Modified Capabilities

None in server wire contracts during transitional dogfooding; V2 layout topology and appearance tokens persist in client-side state (`uiStateStore` / `localStorage`) so the V2 client interoperates seamlessly with an unpatched V1 Server.

## Impact

Affects `packages/client-runtime/src/state/workspaceLayout.ts`, `apps/web/src/` (in-place V2 replacement removing legacy V1 layout/settings wrappers), `apps/desktop/src/` (`BrowserWindow` `mica` / `under-window` vibrancy & `nativeTheme` bridge), `apps/remote/` (`Stage-Strip` mobile session projection), `apps/web/src/i18n/translations/*.json` (10 locales), and `seam-ledger.json` (`ui-slots-v01` host mapping). Full visual and CSS token tables are archived in [docs/cobyte/web-ui-v2-design-spec.md](../../../docs/cobyte/web-ui-v2-design-spec.md) ([中文版](../../../docs/cobyte/web-ui-v2-design-spec.zh-CN.md)).
