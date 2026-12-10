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

The client SHALL expose `appearanceMode` (`'system' | 'light' | 'dark'`, defaulting to `'system'`), `lightMaterial` (defaulting to `'daylight-ice'`), and `darkMaterial` (`'obsidian-aurora' | 'titanium-obsidian' | 'nebula-translucent'`, defaulting to `'obsidian-aurora'`). Under `'system'`, the client SHALL follow Electron `nativeTheme` and CSS `(prefers-color-scheme: dark)` changes in real time. Both `'titanium-obsidian'` and `'nebula-translucent'` SHALL remain selectable in Settings → Appearance & Layout. Desktop shells SHALL use `hiddenInset` + `under-window` vibrancy on macOS, main-window OS `mica` on Windows 11, and adaptive `T0 / T1 / T2` glass performance tiers.

#### Scenario: Automatic day-to-night transition under default settings

- **WHEN** `appearanceMode` is `'system'` and the host OS switches from light mode to dark mode
- **THEN** the workspace transitions automatically from `daylight-ice` (100% opaque cold Xuan-paper tones `#FFFFFF / #F1F5FC / #F7F9FE / #EBF1FA` inside a frosted glass frame) to `obsidian-aurora` (`89%–93%` micro-translucent obsidian mica sheets, top-left `22%` specular rim, and `10%` smoked crystal active pills without inverted pure-white tab stickers)

#### Scenario: Selecting an optional dark material or T0 battery fallback

- **WHEN** the user selects `titanium-obsidian` or `nebula-translucent` in Settings, or the device enters `prefers-reduced-transparency: reduce` / battery `T0` tier
- **THEN** the selected dark material tokens apply immediately, and `T0` disables live CSS `backdrop-filter` layers in favor of solid mica surfaces plus static micro-grain

### Requirement: Equal-Citizen Unified Recursive Dock Tree & Tear-Off Floats

All parallel AI sessions (`session:<environmentId>:<threadId>`) and workspace utilities (`session-directory`, `terminal`, `diff`, `preview`, `files`, `settings`, `plugin-dock`) SHALL share one recursive split tree (`DockSplitNode | DockGroupNode`) plus a frameless floating glass layer (`floats[]`). `session-directory` SHALL NOT be hardcoded outside the split tree and SHALL also support an optional `⌘B` (`Ctrl+B`) Arc Floating Directory Drawer mode. Dragging any node (from its header, directory row, or via `Alt + pointerdown` strictly on non-interactive panel body areas — explicitly excluding editors/inputs, active text selections, buttons, links, menus, and scrollbars) SHALL support 5 drop zones (center hinge merge `> 25%`, 4-edge local split `<= 25%`, `14px` root-perimeter full-span dock, and tear-off floating window) while preserving mounted panel state via zero-unmount portals.

#### Scenario: Docking Terminal directly beneath Session Directory alongside parallel sessions

- **WHEN** the user drags `terminal` to the bottom `<= 25%` edge of `session-directory` while three AI sessions run in sibling columns
- **THEN** the left column splits vertically into `session-directory` above `terminal`, and none of the active AI sessions unmount, drop streaming tokens, or lose unsent composer text

#### Scenario: Toggling Arc Floating Directory Drawer (`⌘B`)

- **WHEN** the user triggers `⌘B` (`Ctrl+B`) or selects the Arc Drawer layout preset
- **THEN** `session-directory` detaches from the docked split tree into a left-edge slide-out frosted-glass overlay, allowing parallel session columns to occupy `100%` of the window width

### Requirement: Trough-Free `36px` Session Headers, Pruned Micro-Menus, Side Chat & `Park ≠ Destroy`

Panels SHALL NOT render full-width gray tab troughs, standalone global window topbars, generic placeholder titles (`"Main Chat"`), or bloated 15–19 row header menus. The full window SHALL act as the equal-citizen split canvas with automatic native window-controls safe insets (`138px` top-right on Windows/Linux top-rightmost pane; `72px` top-left on macOS top-leftmost pane; `⌘K` global palette). Single-tab session headers (`36px`, `tabs.length === 1`) SHALL render a `6px` 6-state status dot (`running` emerald, `thinking` ice-blue, `approval/question` amber, `error` coral, `unread completed` glowing white, `idle` muted gray), `13px` bold title (double-click rename; child/side-chat column prepends `← Parent ⁄`), and a 1-size-smaller monospace `⑂ branch · #PR ✓ ▾` trigger; the right side SHALL remain blank at rest except for live symbol+count badges (`↳ N`, `>_ M`, `💬 K`), while hover fades in `[🔍 Find ⌘F]`, `[⋯]`, `[↗ / ↙]`, and `[× Park]`. Multi-tab hinge headers (`tabs.length >= 2`) SHALL coalesce a smoked crystal / water-droplet capsule rail (live dots on background tabs, hover-only tiny `×` per tab, drag tab to split) plus one active-session `⑂ branch ▾`. Header menus SHALL be pruned to two micro-menus (zero section headers, zero duplicates): `⑂ branch ▾` (3–4 rows Pure Git Workbench: `Worktree/Local · Copy path`, `N files +X -Y · Open Diff`, `Switch branch ▸` + Local-only `Move to Worktree`, `[Commit] [Push ↑N]`, conditional `● PR #N · CI state`) and `⋯` (4 compact rows: `Open in Cursor (⌘O · ▸)`, project scripts, `Note · Servers · Automations ▸` secondary flyout hosting `ThreadDetailsPanel.tsx:296-313` Thread Note / Dev Servers / Thread Automations also reachable via `⌘K`, and muted `Context % · $cost ▸` footnote). Clicking `×` SHALL park a session off-canvas without terminating, deleting, or archiving the thread. `×` SHALL be hidden ONLY on the last remaining primary top-level panel; if the last remaining docked panel is a Side Chat (or child subagent pane), `×` SHALL remain active and navigate/restore that slot back to its `parentThreadId` session (or a clean New Session draft if the parent was deleted) so the user is never trapped and the canvas never empties. Side Chats (triggered via selection `Ask Side Chat`, `/btw` / `/side`, or the composer `💬` icon that folds into `+` below `340px`) SHALL open as an adjacent right-hand split column (`~58% : 42%`, or hinge-merge when `>= 3` columns are open) with a violet top filament, `← Parent ⁄ ● Side Chat · title`, `[↩ Merge back]`, and `[×]`, and SHALL enforce a 3-state concurrency-safe close contract: ① unsent local-only draft discards local state; ② server-created `forkSideChat` thread unmounts from the dock tree and delegates cleanup to server-authoritative `deleteThread({ threadId, onlyIfUnused: true })` (`useRightPanelSurfaceClose.ts:72-84` → `Orchestrator.ts:18479-18490`) so concurrent turns from another client are never lost; ③ used Side Chat (has messages/runs) parks off-canvas and remains recoverable via parent `💬 N` or indented directory child rows.

#### Scenario: Merging two sessions then parking one off-canvas

- **WHEN** a second session is dropped into the center zone of a single-session column and the user later clicks the hover-revealed `×` button on the active session
- **THEN** the header first coalesces from a borderless paper micromark into a 2-tab smoked crystal / droplet rail on merge, and clicking `×` removes that session from the canvas back to single-tab micromark mode while its background agent run continues uninterrupted in `session-directory`

#### Scenario: Side Chat 3-state close and last-remaining-pane exit

- **WHEN** the user closes a used Side Chat with `×`, versus closing a server-created `forkSideChat` thread with `×`, versus closing a Side Chat when it is the last remaining docked panel on the canvas
- **THEN** a used Side Chat parks off-canvas and remains recoverable via parent `💬 N` and indented directory sub-rows; a server-created `forkSideChat` thread unmounts and delegates conditional deletion to `deleteThread({ threadId, onlyIfUnused: true })` (preserving it if another client concurrently sent a turn); and when the Side Chat is the sole remaining docked pane, `×` stays visible and restores the slot to `parentThreadId` (or a clean New Session draft if deleted)

### Requirement: Block 1 Minimalist Session Directory (`220px`, `tone-1`) with Live-Only Symbol Badges & Bidirectional Focus Sync

`session-directory` (`220px` default, `tone-1`, dockable or `⌘B` / `8px` left-edge Arc Drawer) SHALL render a `30px` draggable top bar (inline `/` or `⌘P` full-text/title/project search, tail `🖥 N` machine filter hidden at `0px` on single-machine setups and shown only for `>= 2` machines, `+` New Session with `Shift+Click` split, hover-only `◧` collapse), a middle tree (conditional `Pinned`, project headers with hover `+` and full context menu, session rows with `6px` 6-state dot + `440` off-canvas / `650` on-canvas / `--accent-soft` `680` single bidirectional focus weight + tail dynamic symbol badge `↳ N · >_ M · 💬 K` shown ONLY when live subagents, background processes/scripts, or side chats exist and expanding indented child rows on click, collapsed `▸ Settled · N`, conditional `Scratch / No Project`, `Shift/Ctrl` multi-select bottom bulk bar `Settle / Archive / Delete`, and full right-click lifecycle menu), and a `32px` bottom bar (conditional `26px` update-ready / 5s undo pill above footer, left `Archive · N` slide-up drawer, right 4 ghost icons `>_`, `±`, `◫`, `⚙`). Static mini-grid stamps, `1·Stack / Full-Width` tags, and `4/6 On-Screen` counters SHALL remain strictly prohibited.

#### Scenario: Moving focus across parallel session columns

- **WHEN** four sessions are open on the canvas (two off-canvas) and the user moves focus from column 1 (`Session A`) to column 3 (`Session C`)
- **THEN** the four open sessions render in weight `650`, the two off-canvas sessions render in muted weight `440`, and the single `--accent-soft` directory highlight moves immediately from `Session A` to `Session C` with zero static suffix badges

### Requirement: Unified 4-Gesture Interaction Grammar, Drag Hit-Testing Priority, `refCount` & V1 Wire Mapping

All V2 micro-controls SHALL obey the Unified 4-Gesture Grammar: (1) Minimal Resting Beacons (`6px` dots, `38×38px` thumbs, `24px` pills, symbol+count badges; zero wordy status pills or trailing `View Diff ▸` / `Configure ▾` / `Edit` buttons); (2) Hover = Detail Preview + Secondary Actions (composer thumb high-res crop + note + `[↳ Insert at caret] [✎ Edit]`; 6-line inline diff peek on `Edit` rows; 3-line terminal tail on `>_ 1`; live subagent status on `↳ 2`; queued prompts + `[⚡ Steer]` on `Queued · N`); (3) Direct Click = 1-Click Primary/Edit Action (markup canvas / note editor on composer attachments, in-place resend edit on user prompts, pop latest queued prompt back into composer on `Queued · N`, open `Diff` on `Edit` rows, open/restore panel on `>_ 1`/`💬 1`/`↳ N`, expand inline accordion anywhere on Settings Provider/Plugin rows); and (4) Deterministic Drag Priority & Two-Layer Reference Integrity:

- `Alt + pointerdown` panel body dragging SHALL trigger ONLY on non-interactive panel body areas (excluding editors/inputs, active text selections, buttons, links, menus, and scrollbars).
- **Priority 1 — Highlighted Plain-Text Selection Drag** (native `text/plain` without `application/x-cobyte-v2-object` handle MIME): SHALL NEVER trigger spatial dock splits and SHALL NEVER convert into a capsule; it drops raw editable characters directly at the composer caret (structured citation uses the selection bar `Cite` action).
- **Priority 2 — V2 UI-Object Handle Drag** (`application/x-cobyte-v2-object` from top source thumbs/pills, directory rows, `Edit` rows, subagent rows, or diff gutter handles): when the pointer is inside an active `.composer-drop-zone`, **Composer Citation/Attachment Drop SHALL take precedence** over panel spatial dock zones; outside `.composer-drop-zone`, it resolves across the 5 spatial dock zones (`float`, `14px` `root-perimeter`, `<= 25%` 4-way split, `> 25%` center hinge).
- **Reference Counting (`refCount`) & Dangling-Ref Prevention**: Layer-1 top source `↳` badge SHALL stay lit whenever `countInlineRefs(contextId) >= 1`; pressing `Backspace` on one Layer-2 inline pill SHALL remove only that inline pointer, decrement `refCount`, and extinguish `↳` ONLY when `refCount` reaches `0`. Clicking `×` on a Layer-1 top source SHALL delete the source attachment/context record AND atomically remove all linked Layer-2 `cobyte-context://` inline nodes matching that `contextId` from the composer editor so zero dangling references can be sent or persisted.
- **100% V1 Wire Mapping (`packages/contracts/src/orchestrationV2.ts:2981-2983` & `packages/contracts/src/composerContext.ts:299-319`)**: Layer-1 uploaded media/files SHALL serialize to `attachments[]`; `context` SHALL use `OrchestrationMessageContext` (`{ version: 1, records: [...] }`) containing preview/diff/quote/thread records plus `image`/`file` context records bound to uploaded `attachmentId`s (reusing `useComposerSend.ts` post-upload `attachmentId` rebinding); and Layer-2 inline pills SHALL serialize into `text` via `formatInlineContextReference` (`packages/shared/src/composerContextReferences.ts:146-153`) as `cobyte-context://` Markdown links (`[Image: ...; ref=...]` and `<cobyte_context version="1">` belong strictly to the downstream `projectComposerContextForProvider` projection stage at lines `402-435`, never persisted as raw message wire fields), ensuring V1 Server schema decoding, concurrent V1 Desktop rendering, and lossless two-layer re-hydration on click-to-edit resend.

#### Scenario: Drag priority, multi-ref `↳` counting, and atomic Layer-1 `×` cleanup

- **WHEN** the user drags highlighted plain text (`text/plain`) into `.composer-drop-zone`, then drags a `38×38px` Layer-1 thumbnail (`application/x-cobyte-v2-object`) twice into the composer sentence (creating two `cobyte-context://` inline reference pills bound to that `contextId`), presses `Backspace` on the second pill, and then clicks `×` on the Layer-1 thumbnail
- **THEN** the plain-text drag drops editable characters without triggering dock splits; dragging the thumbnail inside `.composer-drop-zone` inserts inline pills rather than opening a spatial dock split and sets `refCount = 2` (`↳` lit); `Backspace` on one pill decrements `refCount` to `1` keeping `↳` lit; and clicking `×` on Layer-1 deletes the source AND atomically removes the remaining linked Layer-2 `cobyte-context://` inline node so zero dangling context links remain

### Requirement: Block 3 Draft State, Block 4 Timeline & Separated Approval Ribbons, Block 5 Slim Composer & 4-in-1 Popover, Block 6 `34px` Aux Panels

Opening a New Session SHALL create zero empty DB threads prior to the first message, present a 100% clean paper center with a bottom-anchored composer, display `idle dot + New Session · project-name ▾` in the header, and place a single-line progressive isolation pill strip (`🖥 Machine ▾` hidden at `0px` on single-machine + `Local · branch ▾` or `⑂ Worktree ▾` + `base: origin/develop ▾` with `#PR` checkout) `8px` above the composer that collapses to `0px` in `160ms` on first send. In the Messages Timeline, user prompts SHALL render left-aligned without avatars (`> 8` lines auto-fold, click text to edit/resend, hover `↩ · ❐`), read-only tool/thinking steps SHALL fold to 1 summary line (`1.5px` left wire expand), file-mutating `Edit` rows SHALL stay exposed without trailing button text, and pinned micro-ribbons directly above the composer (`0px` when inactive) SHALL host the `25px` Thread Task Progress micro-bar (`✓ 3/5 · step... [Expand ▴]`, auto-hiding when done), the Ice-Blue Quota Cooldown Ribbon (`Switch to fallback / Snooze`), and **strictly separated approval ribbons**:

1. **Control-Plane High-Risk Approvals (`PluginApprovalStore`, `BuiltinPluginRuntime.ts:372-388`, `resolveApproval`)**: 10-min TTL, local active main-session initiation only, authenticated human host resolution via `hostMutationExecutor`, hash-chained audit log; SHALL render **ONLY one-time `[Approve]` / `[Reject]`** (**NEVER** `Always allow` or any session-wide bypass), keeping the active-tab `30px` composer-top ribbon, background merged-tab `28px` column-top ribbon, and Settings Category 6 `Privacy & Firewall` queue synchronized on the same server `requestId`.
2. **Provider Runtime Tool/Command Approvals (`ProviderApprovalDecision`, `ComposerPendingApprovalActions.tsx:29-39`)**: SHALL render **`[Approve]`**, capability-gated **`[Always allow ▾]`** (`acceptForSession` ONLY when supported by that provider), and **`[Decline]`** (plus `Cancel` when exposed).

The Slim Composer resting bottom bar SHALL show `+` (`Upload`, `SnapShot markup`, `Draft Stash`), `Model ▾` (`Opus 5.5 ▾` + short non-default suffix such as `· Plan`), `💬`, and `↑` (context hidden `< 75%`, amber `78% · Compact` at `>= 75%`), separating `Queued · N` from `■` Stop during runs (`↵ Queue` + `⚡` `⌘Enter` Steer + `■` while typing) and opening a single-column 4-in-1 popover (`~260px`, 8 rows: 3–4 starred models with inline primary `Effort` plus compact `⚡` Fast toggle when supported only on the selected row + `⌘1..3`, **`All Models / Model Traits & Parallel ▸`** secondary flyout exposing 100% of provider-specific extended traits `serviceTier`/`fastMode`, `ultracode`, `thinking` boolean, `contextWindow`, and `agent`/session options alongside fuzzy search & draft `Shift+Click` parallel launch, hairline, `Mode (⇧Tab): [Default | Plan]`, `Collab: [Off | Auto | Split] + ⚙▸`, `Permissions: Full Access ▸`). Auxiliary panels (`Terminal`, `Diff`, `Preview`) SHALL render `34px` trough-free headers with park-preserving PTYs, hover `Split ⇄ Unified`, line `+` code annotation, and `✎ Annotate` DOM/crop markup.

#### Scenario: Sending the first prompt from a New Session draft

- **WHEN** the user opens a New Session, selects `⑂ Worktree ▾` with `base: origin/develop`, and sends their first message
- **THEN** no empty thread row exists in storage beforehand, the composer stays bottom-anchored without vertical jump, the thread is created on send, and the isolation pill strip collapses to `0px` within `160ms`

#### Scenario: Separating `PluginApprovalStore` high-risk control-plane approval from `ProviderApprovalDecision`

- **WHEN** an active session triggers a `PluginApprovalStore` control-plane approval request versus a provider runtime `ProviderApprovalDecision` tool approval (for a provider supporting `acceptForSession`)
- **THEN** the `PluginApprovalStore` `30px` ribbon displays ONLY one-time `[Approve]` and `[Reject]` (zero `Always allow` control) synchronized by `requestId` with Settings Category 6 `Privacy & Firewall`, whereas the `ProviderApprovalDecision` `30px` ribbon displays `[Approve]`, capability-gated `[Always allow ▾]`, and `[Decline]`

### Requirement: Narrow-Column Container Queries, Background Control-Plane Ribbon, Block 7 In-Place 7-Category Settings & V1-Compatible Mobile `Stage-Strip`

Each docked group SHALL enforce a `180px` minimum inline width floor, degrade to a vertical capsule rail at `180–279px`, fold `💬` into `+` below `340px`, and never collapse the bottom Slim Composer. High-risk `PluginApprovalStore` requests in background merged tabs SHALL render a `28px` amber frosted-glass ribbon at the top of that column with ONLY one-time `[Approve]` / `[Reject]` actions (never `Always allow`), 10-min TTL countdown, and local main-session host guard, synchronized on the same `requestId` as the active-tab `30px` ribbon and Settings Category 6 queue rather than blocking sibling columns with a modal. `⌘,` Settings SHALL open in-place over the right workspace area with zero dark modal backdrop (keeping `session-directory` visible, `Esc` / `← Back` return, single `40px` top bar with cross-category fuzzy search and `[◫ Side-by-Side Appearance]` split-column toggle), organizing all 25 legacy settings sub-routes and 5 `CoByte Control Center` tabs into 7 pure-text left categories (`General & Workspace`, `Models & Agents`, `Appearance & Layout`, `Plugins & Extensions`, `Bots & Remote`, `Privacy & Firewall` with immutable Zero-Telemetry locked badge + Egress Guard L1 + 10-min TTL one-time `[Approve]`/`[Reject]` `PluginApprovalStore` queue & hash-chained audit log, and `Storage, Diagnostics & Updates`) with zero resting `Inherit Global` gray badges (hover `Set for project ▾`, active override ice-blue `Only <project> ×`), buttonless Provider/Plugin accordion rows, and a deterministic legacy deep-link resolver mapping all 25 `/settings/<subroute>` paths plus historical aliases (`integrations` → Category 2 Browser & Integrations; `beta` / `labs` → Category 7 Labs) while preserving `?scope=` (`?project=`, `?machine=`, `?checkout=`, `?environmentId=`) override targeting and `#hash` control scroll/focus. Mobile remote clients (`apps/remote`) SHALL derive their horizontal `Stage-Strip` droplet filmstrip deterministically from V1 Server's already-synchronized thread shell stream (active/running/pending-approval/unread non-settled sessions ordered by live activity, pin state, and recency) combined with client-local `cobyte:remote-stage-strip:v1` pinned/selected session state for 1:1 takeover and reconnect — without claiming cross-device projection of desktop-local split-tree pixel geometry over V1 wire.

#### Scenario: Background merged session requests high-risk `PluginApprovalStore` approval while user types in sibling column

- **WHEN** a background tab in column 1 triggers a `PluginApprovalStore` approval request while the user is typing in column 2
- **THEN** column 1 displays a `28px` amber frosted-glass ribbon with ONLY one-time `[Approve]` / `[Reject]` actions (no `Always allow`), 10-min TTL countdown, and synchronized state with Settings Category 6 `Privacy & Firewall`, while column 2's composer focus is not blocked by a full-window modal

#### Scenario: Opening `⌘,` Settings, resolving legacy deep-links, and switching to side-by-side live appearance tuning

- **WHEN** the user opens `/settings/integrations?scope=project:foo#browser-profiles` or `/settings/beta`, or presses `⌘,` and clicks `[◫ Side-by-Side Appearance]`
- **THEN** legacy `/settings/integrations` resolves into Category 2 (`Models & Agents` Browser & Integrations) with the scoped project override pre-activated and `#browser-profiles` scrolled/focused, `/settings/beta` resolves into Category 7 (`Storage, Diagnostics & Updates` Labs), and clicking `[◫ Side-by-Side Appearance]` shrinks the in-place paper sheet into a right-hand split column beside live chat/code with zero dark modal backdrop

### Requirement: 100% V1 UI Eradication, Atomic Per-Phase `ui-slots-v01` Cutover & Dual-Client Single-V1-Server Compatibility

`feat/web-ui-v2` SHALL reshape `apps/web/src/` in-place with zero `V1 ⇄ V2` toggle switch and execute an atomic per-phase host and `ui-slots-v01` seam cutover (`seam-ledger.json`) with zero duplicate mounts or broken intermediate gates:

- **Phase 1**: Reshape `apps/web/src/components/workspace/WorkspaceDockShell.tsx` (mounted by `apps/web/src/routes/_chat.tsx`) in-place from `dockview` to V2 `UnifiedDockTree` + zero-unmount Portal host and atomically migrate `dockPanel` (`PluginDockPanelHost`) onto V2's `plugin-dock` pane host while existing timeline, status/header, and settings `ui-slots-v01` hosts remain mounted inside V2 portal slots (`check-seams.ts` PASS).
- **Phase 2**: Atomically migrate `timelineCard` (`PluginTimelineCardHost`) and `statusBarItem` (`PluginStatusBarStrip`) onto V2 timeline/composer hosts AND delete superseded `apps/web/src/components/Sidebar.tsx` (`AppSidebarLayout.tsx`), `apps/web/src/components/RightPanelTabs.tsx` (`chat/RightPanelSurfaceContent.tsx`), and `apps/web/src/components/ThreadTerminalDrawer.tsx` in the same Phase 2 commit (`check-seams.ts` + `knip:check` PASS).
- **Phase 3**: Replace `apps/web/src/routes/_chat.settings.tsx`, the 25 legacy settings sub-route files, `SettingsSidebarNav.tsx`, and `CoByteControlCenterModal.tsx` with V2's In-Place 7-Category Settings surface AND atomically migrate `settingsSection` (`PluginSettingsSidebarGroup`) onto Category 4 (`Plugins & Extensions`) in the same Phase 3 commit (`check-seams.ts` + `knip:check` PASS).

During development, the pure V2 Web client SHALL connect cleanly to a live running V1 Server (`COBYTE_SINGLE_ORIGIN_DEV=1` + `COBYTE_PORT=3773` or environment pairing) without directly accessing `statev2.sqlite` or breaking V1 Wire Schema compatibility.

#### Scenario: Concurrent V1 Desktop and pure V2 Web client connected to one live V1 Server

- **WHEN** production V1 `CoByte.exe` hosts `127.0.0.1:3773` and the pure V2 client connects via single-origin Vite proxy while persisting V2 layout and material choices in client storage
- **THEN** both clients observe real-time thread and turn updates simultaneously without `statev2.sqlite` lock contention or Wire Schema errors, and each phase commit passes `check-seams.ts` plus `knip:check` with zero duplicate `ui-slots-v01` mounts or orphaned V1 UI wrappers
