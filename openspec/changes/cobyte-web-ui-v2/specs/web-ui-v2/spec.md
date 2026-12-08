# CoByte V2 Client UI Specification (`web-ui-v2`)

## Purpose

Define the observable visual, spatial topology, material, performance, and migration contracts for CoByte V2 across Web, Electron Desktop (`macOS` and `Windows 11`), and Mobile Remote clients.

## ADDED Requirements

### Requirement: "Still as Paper, Fluid as Glass" Canvas & Smart Breathing Seam

In static reading and coding states, the workspace SHALL render all docked panel groups inside one unified rounded canvas (`border-radius: 14px–18px`) with `0px` inter-pane gaps and `0px` solid divider lines, separating adjacent panes solely through `2%–4%` paper/mica color-temperature or transmission steps (`tone-0` through `tone-3`). During an active drag gesture (`> 5px` pointer movement), the workspace SHALL activate the Smart Breathing Seam (`7px` inter-pane gap, `13px` panel card radius, and a pure CSS gradient `2.5px` magnetic guide rail with zero real-time `backdrop-filter` resampling on moving dividers) and settle back to `0px` within `180ms` on release.

#### Scenario: Multi-column static reading state

- **WHEN** four or more panes are docked side-by-side and no drag gesture is active
- **THEN** inter-pane gaps and solid `1px` divider borders remain `0px`, and adjacent columns are distinguished by `tone-0..tone-3` surface values inside one unified rounded sheet

#### Scenario: Active panel or splitter drag on a high-refresh display

- **WHEN** the user drags a panel header, directory row, `Alt`-body handle, or seam splitter beyond `5px`
- **THEN** docked groups retract by `7px` with `13px` rounded corners, the moving guide rail renders via pure CSS gradient/opacity without real-time `backdrop-filter` resampling, and releasing the pointer restores the `0px` unified sheet within `180ms`

### Requirement: Day/Night Auto-Follow & `1 Light + 3 Dark` Optical Material System

The client SHALL expose `appearanceMode` (`'system' | 'light' | 'dark'`, defaulting to `'system'`), `lightMaterial` (defaulting to `'daylight-ice'`), and `darkMaterial` (`'obsidian-aurora' | 'titanium-obsidian' | 'nebula-translucent'`, defaulting to `'obsidian-aurora'`). Under `'system'`, the client SHALL follow Electron `nativeTheme` and CSS `(prefers-color-scheme: dark)` changes in real time. Both `'titanium-obsidian'` and `'nebula-translucent'` SHALL remain selectable in Settings → Layout & Appearance. Desktop shells SHALL use `hiddenInset` + `under-window` vibrancy on macOS, main-window OS `mica` on Windows 11, and adaptive `T0 / T1 / T2` glass performance tiers.

#### Scenario: Automatic day-to-night transition under default settings

- **WHEN** `appearanceMode` is `'system'` and the host OS switches from light mode to dark mode
- **THEN** the workspace transitions automatically from `daylight-ice` (100% opaque cold Xuan-paper tones `#FFFFFF / #F1F5FC / #F7F9FE / #EBF1FA` inside a frosted glass frame) to `obsidian-aurora` (`89%–93%` micro-translucent obsidian mica sheets, top-left `22%` specular rim, and `10%` smoked crystal active pills without inverted pure-white tab stickers)

#### Scenario: Selecting an optional dark material or T0 battery fallback

- **WHEN** the user selects `titanium-obsidian` or `nebula-translucent` in Settings, or the device enters `prefers-reduced-transparency: reduce` / battery `T0` tier
- **THEN** the selected dark material tokens apply immediately, and `T0` disables live CSS `backdrop-filter` layers in favor of solid mica surfaces plus static micro-grain

### Requirement: Equal-Citizen Unified Recursive Dock Tree & Tear-Off Floats

All parallel AI sessions (`session:<environmentId>:<threadId>`) and workspace utilities (`session-directory`, `terminal`, `diff`, `preview`, `files`, `settings`, `plugin-dock`) SHALL share one recursive split tree (`DockSplitNode | DockGroupNode`) plus a frameless floating glass layer (`floats[]`). `session-directory` SHALL NOT be hardcoded outside the split tree and SHALL also support an optional `⌘B` (`Ctrl+B`) Arc Floating Directory Drawer mode. Dragging any node (from its header, directory row, or via `Alt + pointerdown` on any panel body) SHALL support 5 drop zones (center hinge merge `> 25%`, 4-edge local split `<= 25%`, `14px` root-perimeter full-span dock, and tear-off floating window) while preserving mounted panel state via zero-unmount portals.

#### Scenario: Docking Terminal directly beneath Session Directory alongside parallel sessions

- **WHEN** the user drags `terminal` to the bottom `<= 25%` edge of `session-directory` while three AI sessions run in sibling columns
- **THEN** the left column splits vertically into `session-directory` above `terminal`, and none of the active AI sessions unmount, drop streaming tokens, or lose unsent composer text

#### Scenario: Toggling Arc Floating Directory Drawer (`⌘B`)

- **WHEN** the user triggers `⌘B` (`Ctrl+B`) or selects the Arc Drawer layout preset
- **THEN** `session-directory` detaches from the docked split tree into a left-edge slide-out frosted-glass overlay, allowing parallel session columns to occupy `100%` of the window width

### Requirement: Trough-Free Micromark Headers, Stealth Aux Capsule & `Park ≠ Destroy`

Panels SHALL NOT render full-width gray tab troughs or generic placeholder titles (`"Main Chat"`). Single-tab groups (`tabs.length === 1`) SHALL print the status dot and real session title directly onto the paper/mica surface; multi-tab groups (`tabs.length >= 2`) SHALL coalesce a rounded mist capsule track with an elevated droplet/smoked crystal active pill. Top-right `[↗]` (tear off) and `[×]` (park) icon controls SHALL remain `opacity: 0` at rest and appear only on panel hover. Clicking `×` SHALL park the session off-canvas without terminating, deleting, or archiving the thread.

#### Scenario: Merging two sessions then parking one off-canvas

- **WHEN** a second session is dropped into the center zone of a single-session column and the user later clicks the hover-revealed `×` button on the active session
- **THEN** the header first coalesces from a borderless paper micromark into a 2-tab capsule strip on merge, and clicking `×` removes that session from the canvas back to single-tab micromark mode while its background agent run continues uninterrupted in `session-directory`

### Requirement: Zero-Badge Minimalist Session Directory with Bidirectional Focus Sync

`session-directory` rows SHALL display only a semantic status dot and session title, strictly omitting mini-grid layout stamps, `1·Stack / Full-Width` tags, and `4/6 On-Screen` counter pills. Off-canvas sessions SHALL render in muted regular weight (`440`), on-canvas sessions SHALL render in primary semibold weight (`650`), and only the currently focused session SHALL display a soft `--accent-soft` highlight synchronized bidirectionally with pointer/keyboard focus across canvas panes.

#### Scenario: Moving focus across parallel session columns

- **WHEN** four sessions are open on the canvas (two off-canvas) and the user moves focus from column 1 (`Session A`) to column 3 (`Session C`)
- **THEN** the four open sessions render in weight `650`, the two off-canvas sessions render in muted weight `440`, and the single `--accent-soft` directory highlight moves immediately from `Session A` to `Session C` with zero suffix badges

### Requirement: Narrow-Column Container Queries, In-Place Approval Ribbon, 5-Group Settings & Mobile `Stage-Strip`

Each docked group SHALL enforce a `180px` minimum inline width floor, degrade to a vertical capsule rail at `180–279px`, and never collapse the bottom Slim Composer. High-risk `PluginApprovalStore` requests in background merged tabs SHALL render a `28px` amber frosted-glass ribbon at the top of that column rather than a full-window modal. Settings SHALL consolidate into 1 paper canvas with 5 groups (`⌘,` instant filter + locked Zero-Telemetry badge). Mobile remote clients (`apps/remote`) SHALL project multi-column desktop sessions into a horizontal `Stage-Strip` droplet filmstrip for 1:1 session takeover.

#### Scenario: Background merged session requests high-risk approval while user types in sibling column

- **WHEN** a background tab in column 1 triggers a `PluginApprovalStore` approval request while the user is typing in column 2
- **THEN** column 1 displays a `28px` amber frosted-glass ribbon with inline `[Approve]` / `[Deny]` actions and TTL indicator, and column 2's composer focus is not blocked by a full-window modal

### Requirement: 100% V1 UI Eradication & Dual-Client Single-V1-Server Compatibility

`feat/web-ui-v2` SHALL reshape `apps/web/src/` in-place, completely removing legacy V1 `Sidebar.tsx`, `RightPanelTabs.tsx`, `ThreadTerminalDrawer.tsx`, the ~20 fragmented settings pages, and any `V1 ⇄ V2` toggle switch, while migrating `ui-slots-v01` in `seam-ledger.json` directly onto V2 frameless hosts. During development, the pure V2 Web client SHALL connect cleanly to a live running V1 Server (`COBYTE_SINGLE_ORIGIN_DEV=1` + `COBYTE_PORT=3773` or environment pairing) without directly accessing `statev2.sqlite` or breaking V1 Wire Schema compatibility.

#### Scenario: Concurrent V1 Desktop and pure V2 Web client connected to one live V1 Server

- **WHEN** production V1 `CoByte.exe` hosts `127.0.0.1:3773` and the pure V2 client connects via single-origin Vite proxy while persisting V2 layout and material choices in client storage
- **THEN** both clients observe real-time thread and turn updates simultaneously without `statev2.sqlite` lock contention or Wire Schema errors, and `check-seams.ts` plus `knip:check` pass with zero orphaned V1 UI wrappers once the migration completes
