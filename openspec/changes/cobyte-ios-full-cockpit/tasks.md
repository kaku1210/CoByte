# CoByte iOS Full Cockpit — Implementation Tasks

> **Zero-Intrusion Constraint**: Every task below MUST leave `apps/desktop`, desktop `WorkspaceDockShell`, standard `apps/web/index.html` desktop behavior, core `Orchestrator`, and all 14 seams in `seam-ledger.json` untouched with zero regressions.

## 1. Phase 1: Dual-Mode E2EE Full-RPC Tunnel & iOS Core Resilience

- [x] 1.1 Extend `packages/contracts`, `plugins/plugin-remote-gateway/src/`, and `ios/Sources/CoByteCore/Relay/` with backward-compatible wire models for incremental SSE delta events (`text.delta`, `reasoning.delta`, `tool.group.update`, `turn.item.*`, `approval.update`, `queue.update`), 64 KB AEAD chunked `media.upload` frames, and full-capability E2EE RPC/PTY operations (`secret.respond`, `thread.manage`, `thread.queue`, `project.detail`, `terminal.session`, `git.ops`, `fs.ops`, `rpc.call`, `rpc.http`).
- [x] 1.2 Extend `RemoteBridgeServices.ts`, `RemoteOrchestration.ts`, `RemoteGatewayHttp.ts`, and `plugins/plugin-remote-gateway/src/` with backward-compatible incremental `turnItems` SSE projection, encrypted chunked `media.upload` (`init`/`chunk`/`commit`/`abort`), and broadened single-use `actionToken` authorization strictly scoped to `deviceAccess === "full"`.
- [x] 1.3 Implement host-side PoP + `deviceAccess === "full"` gated full-RPC (`rpc.call`, `rpc.http`, `git.ops`, `fs.ops`, `thread.manage`, `thread.queue`, `project.detail`) and interactive PTY session bridging (`terminal.session`) over the existing zero-knowledge E2EE `/v1/remote/exchange` and `/v1/remote/events` transport in `RemoteBridgeServices.ts` & `RemoteGatewayHttp.ts` (for both Relay and LAN origins, preserving zero-knowledge relay compatibility).
- [x] 1.4 Implement singleton `AppConnectionManager` in `ios/Sources/CoByteCore/Connection/` using HTTP/2 `URLSession.bytes(for:)` + idle watchdog + `NetworkPathMonitor` (`NWPathMonitor`), replacing raw HTTP/1.1 `URLSessionStreamTask` SSE parsing and preventing duplicate SSE streams.
- [x] 1.5 Wire `LanDirectController` into `AppConnectionManager` for `/v1/remote/exchange` and `/v1/remote/events` with pinned host Ed25519 identity / TLS fingerprint verification and automatic <=5s Relay fallback.
- [x] 1.6 Upgrade `SessionKeychain` to a multi-host App Group vault (`vault.index` + per-host records) with automatic one-time migration from legacy `session.current` / `session.current.connection` and off-main-thread hydration.
- [x] 1.7 Implement encrypted disk `PersistentOutbox` (AES-256-GCM storage key in Keychain, stable `requestId` idempotent replay across app kills) and convert `LocalSnapshotCache` to debounced atomic background persistence with zero main-thread Keychain/disk I/O.
- [x] 1.8 Add unit and integration tests covering `RemoteGatewayPhase1.test.ts` (44/44 passing on Windows/Node) and `ios/Tests/CoByteCoreTests` (`LanDirectControllerTests`, `MultiHostVaultTests`, `PersistentOutboxTests`, `Phase1BStreamingAndCacheTests`).

## 2. Phase 2: Native Four-Layer Mobile Cockpit (`CoByteUI`)

- [x] 2.1 Implement L1 Full-Width Block-Frozen Message Stream (`16pt` margins, immutable render AST blocks for completed content in `BlockFrozenMarkdownView`, GFM Markdown, `13pt SF Mono` syntax-highlighted horizontally scrollable code blocks with **Copy** and **@cite**, aggregated read-only Tool Call groups, and collapsible Reasoning blocks).
- [x] 2.2 Implement L1 scroll physics and pagination in `MessageStreamView`: `isPinnedToBottom` `<80pt` threshold, floating **Jump to live** pill on upward scroll, and strict top visual anchor preservation on `historyCursor` prepend pagination.
- [x] 2.3 Build L2 `62pt` Thumb Dock (`CockpitThumbDock`) and `8pt` connection/host/project/worktree quick-switcher strip (`HostProjectWorktreeBar`) wired to `AppConnectionManager` and multi-host vault state.
- [x] 2.4 Build native `AVFoundation` QR camera pairing flow (`QRScannerSheetView`, with manual paste fallback and 6-digit SAS verification in `PairingView`) and optional FaceID / TouchID biometric gate (with passcode fallback) protecting cold launch and sensitive actions.
- [x] 2.5 Build full Project → Worktree → Thread hierarchy views (`ProjectsListView`, `ThreadsListView`, `HostsManagementView`) supporting fuzzy search, pin, archive, snooze, swipe gestures, and nested parent–child Subagents stack navigation with live running badges.
- [x] 2.6 Build mutually exclusive L4 Super Composer (`SuperComposerView`) and Pending Decision Tray (`DecisionTrayView`): automatic collapse of expanded Decision Tray into a single top countdown bar when the keyboard opens, tap-to-expand reversal, full `approval` cards with diff preview, single/multi-select `ask_question`, masked `request_secret` (zero plaintext persistence), and 10-minute TTL host approval cards.
- [x] 2.7 Add Super Composer power controls: native voice dictation (`SpeechDictationController`), `/slash` command palette and `@file` fuzzy picker menus, encrypted attachment picker (`MediaAttachmentViews` + `media.upload`), Queue Steer / Reorder / Cancel half-sheet (`TasksHubView` / `CollaborationSheetView`), and graded Haptics (`CoByteHaptics`).

## 3. Phase 3: Interactive Terminal & Pre-Warmed WebCore Workbench

- [x] 3.1 Implement native ANSI/VT100 interactive PTY terminal view (`ANSITerminalEmulator`, `NativeTerminalWorkbenchView`) in `CoBytePluginUI` bound to host `terminal.session` (256-color/TrueColor SGR, alternate screen buffer, dynamic `cols x rows` resize) with the 2-row `44pt` virtual modifier/arrow/Quick-Commands accessory bar (`TerminalAccessoryBar`).
- [x] 3.2 Create the isolated `apps/web` iOS-embed Vite profile (`apps/web/ios-embed.html`, `apps/web/vite.ios-embed.config.ts`, `apps/web/src/ios-embed/`, `scripts/build-ios-webcore.ts`) routing all RPCs/subscriptions over `window.webkit.messageHandlers.cobyteBridge` → native E2EE transport, producing a verified `339.1 KiB` (`99.23 kB` gzip) bundle with heavy offline Office/PDF WASM chunks stripped and `apps/web/index.html` + `WorkspaceDockShell` untouched.
- [x] 3.3 Implement the pre-warmed sandboxed `WKWebView` container (`PrewarmedWebCoreEngine`, `WebCoreBridgeCoordinator`, `cobyte-embed://` `WKURLSchemeHandler`, non-persistent `WKWebsiteDataStore`, WebContent termination recovery) hosted in persistent **S (110pt Peek)** / **M (45%)** / **L (95%)** Sheet Detents inside `CoBytePluginUI`.
- [x] 3.4 Wire zero-duplication workbench surfaces through `apps/web/src/ios-embed/surfaces/`: Unified Git Diff (`GitDiffSurface`) with line-tap `@cite` callback into Super Composer, Commit/Push/PR/CI Logs/Issues (`PullRequestsSurface`), File Tree (`FilesSurface`), Remote Browser Preview (`BrowserPreviewSurface` with `390pt`/`1280pt` toggle), HTML Render (`HtmlArtifactSurface`), Control Center (`ControlCenterSurface`), and all 21 Server Settings pages (`ServerSettingsSurface`), plus native `QLPreviewController` Quick Look bridge (`NativeQuickLookCoordinator`) for Office/PDF/binary attachments.
- [x] 3.5 Implement gesture disambiguation (`EdgeSwipeBackSuppression`) disabling iOS edge-swipe-back (`interactivePopGestureRecognizer`) whenever horizontal pans originate inside code blocks, Unified Git Diff, PTY Terminal, or Remote Browser Preview surfaces.

## 4. Phase 4: iOS Ecosystem Extensions & Automated Native TestFlight CI

- [x] 4.1 Add ActivityKit Live Activity target (`CoByteWidgetExtension`) rendering active turn progress, model/step state, and pending approval badge in Dynamic Island (compact, minimal, expanded) and Lock Screen.
- [x] 4.2 Add WidgetKit home/lock-screen widgets inside `CoByteWidgetExtension` (reading sanitized App Group snapshots with thread deep-links) and `CoByteShareExtension` (encrypted intake into shared `PersistentOutbox` + `media.upload`).
- [x] 4.3 Upgrade `ios/XcodeApp/project.yml` to `TARGETED_DEVICE_FAMILY: "1,2"`, register all new extension targets and shared App Group entitlements, and implement iPad `NavigationSplitView` adaptive layout with hardware keyboard shortcuts.
- [x] 4.4 Add native `ios/XcodeApp` GitHub Actions workflows under `.github/workflows/`: upgraded PR/push `ios-swiftpm.yml` (`build-ios-webcore.ts` + `swift build` + `swift test` + `xcodegen generate` + unsigned `xcodebuild` Simulator check) and `release-ios-native.yml` (`workflow_dispatch` with `unsigned_dry_run` + optional `ios-v*` tags for signed TestFlight release, leaving legacy Capacitor `mobile-shell/` untouched).

## 5. Verification Gates

- [x] 5.1 **Core Seam & Zero-Telemetry Gates**:
  - `node scripts/check-seams.ts --base develop` passes with 0 violations (14/14 seams intact, 0 desktop/Orchestrator drift).
  - `node scripts/check-zero-telemetry.ts` passes with 0 violations.
- [x] 5.2 **Repository Code Quality, i18n, WebCore Bundle & Windows/Node Automated Tests**:
  - `vp fmt` clean on edited files, `node scripts/i18n-check.ts` passes, and `node scripts/build-ios-webcore.ts` produces verified `339.1 KiB` (`99.23 kB` gzip) `ios-embed.html` + `manifest.json` with zero `@betteroffice/`, `pdfjs-dist`, or `sql.js` markers.
  - Server & WebCore automated Vitest suites pass (`apps/server/src/plugins/RemoteGatewayPhase1.test.ts` 44/44, `apps/web/src/ios-embed/iosEmbed.test.ts`).
- [ ] 5.3 **macOS CI Runner Verification (`swift build` / `swift test` / `xcodegen` / `xcodebuild`)**:
  - Pending macOS runner execution: `swift build --package-path ios`, `swift test --package-path ios` (`CoByteCoreTests` + `CoBytePluginUITests`), `xcodegen generate --spec ios/XcodeApp/project.yml --project ios/XcodeApp`, and unsigned `xcodebuild` Simulator build via `.github/workflows/ios-swiftpm.yml` + `unsigned_dry_run` archive via `.github/workflows/release-ios-native.yml`.
- [ ] 5.4 **Physical Device & TestFlight Live Soak Acceptance**:
  - Pending hardware verification: zero regression check on desktop `apps/desktop`, plus physical iPhone / iPad smoke verification (QR pairing + FaceID, LAN direct ↔ Relay failover, 60fps L1 streaming, mutually exclusive Composer/Decision Tray, PTY terminal with 2-row 44pt bar, S/M/L WebCore Diff `@cite` + Quick Look + 21 Settings pages, Live Activity, WidgetKit, Share Extension, and TestFlight install).
