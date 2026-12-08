# CoByte iOS Full Cockpit — Implementation Tasks

> **Zero-Intrusion Constraint**: Every task below MUST leave `apps/desktop`, desktop `WorkspaceDockShell`, standard `apps/web/index.html` desktop behavior, core `Orchestrator`, and all 14 seams in `seam-ledger.json` untouched with zero regressions.

## 1. Phase 1: Dual-Mode E2EE Full-RPC Tunnel & iOS Core Resilience

- [ ] 1.1 Extend `packages/contracts` and `packages/surface-bridge` with wire schemas and TS ↔ Swift golden vectors for incremental SSE delta events (`text.delta`, `reasoning.delta`, `tool.group.update`, `turn.item.*`, `approval.update`, `queue.update`), 64 KB AEAD chunked `media.upload` frames, and `/v1/remote/ws-tunnel` multiplexed `rpc` / `pty` frames.
- [ ] 1.2 Extend `RemoteOrchestration.ts`, `RemoteGatewayHttp.ts`, and `plugins/plugin-remote-gateway/src/` with backward-compatible incremental `turnItems` SSE projection, encrypted chunked `media.upload` (`init`/`chunk`/`commit`/`abort`), and broadened single-use `actionToken` authorization strictly scoped to `deviceAccess === "full"`.
- [ ] 1.3 Add `/v1/remote/ws-tunnel` zero-knowledge binary pass-through in `infra/cobyte-relay/` (with route-token validation and per-host/peer/device stream quotas) and host-side PoP + `deviceAccess === "full"` handshake gating, full-RPC channel forwarding (`channelId = 0`), and flow-controlled PTY channel bridging (`channelId >= 1`) in `RemoteGatewayHttp.ts` (for both Relay and LAN origins).
- [ ] 1.4 Implement singleton `AppConnectionManager` in `ios/Sources/CoByteCore/` using HTTP/2 `URLSession.bytes(for:)` + idle watchdog + `NWPathMonitor`, replacing raw HTTP/1.1 `URLSessionStreamTask` SSE parsing and preventing duplicate SSE streams.
- [ ] 1.5 Wire `LanDirectController` into `AppConnectionManager` for `/v1/remote/exchange`, `/v1/remote/events`, and `/v1/remote/ws-tunnel` with pinned host Ed25519 identity / TLS fingerprint verification and automatic ≤5s Relay fallback.
- [ ] 1.6 Upgrade `SessionKeychain` to a multi-host App Group vault (`vault.index` + per-host records) with automatic one-time migration from legacy `session.current` / `session.current.connection` and off-main-thread hydration.
- [ ] 1.7 Implement encrypted disk `PersistentOutbox` (AES-256-GCM storage key in Keychain, stable `requestId` idempotent replay across app kills) and convert `LocalSnapshotCache` to debounced atomic background persistence with zero main-thread Keychain/disk I/O.
- [ ] 1.8 Add unit and integration tests covering `RemoteGatewayHttp`, `RemoteOrchestration`, `infra/cobyte-relay` `/v1/remote/ws-tunnel` PoP/access gates, and `ios/Tests/CoByteCoreTests` (connection manager, LAN fallback, vault migration, encrypted outbox replay, debounced cache).

## 2. Phase 2: Native Four-Layer Mobile Cockpit (`CoByteUI`)

- [ ] 2.1 Implement L1 Full-Width Block-Frozen Message Stream (`16pt` margins, immutable render AST blocks for completed content, GFM Markdown, `13pt SF Mono` syntax-highlighted horizontally scrollable code blocks with **Copy** and **@cite**, aggregated read-only Tool Call groups, and collapsible Reasoning blocks).
- [ ] 2.2 Implement L1 scroll physics and pagination: `isPinnedToBottom` `<80pt` threshold, floating **Jump to live** pill on upward scroll, and strict top visual anchor preservation on `historyCursor` prepend pagination.
- [ ] 2.3 Build L2 `62pt` Thumb Dock and `8pt` connection/host/project/worktree quick-switcher strip wired to `AppConnectionManager` and multi-host vault state.
- [ ] 2.4 Build native `AVFoundation` QR camera pairing flow (with manual paste fallback and 6-digit SAS verification) and optional FaceID / TouchID biometric gate (with passcode fallback) protecting cold launch and sensitive actions.
- [ ] 2.5 Build full Project → Worktree → Thread hierarchy view supporting fuzzy search, pin, archive, snooze, swipe gestures, and nested parent–child Subagents stack navigation with live running badges.
- [ ] 2.6 Build mutually exclusive L4 Super Composer and Pending Decision Tray: automatic collapse of expanded Decision Tray into a single top countdown bar when the keyboard opens, tap-to-expand reversal, full `approval` cards with diff preview, single/multi-select `ask_question`, masked `request_secret` (zero plaintext persistence), and 10-minute TTL host approval cards.
- [ ] 2.7 Add Super Composer power controls: native voice dictation, `/slash` command palette and `@file` fuzzy picker menus, encrypted attachment picker (`media.upload`), Queue Steer / Reorder / Cancel half-sheet, and graded Haptics.

## 3. Phase 3: Interactive Terminal & Pre-Warmed WebCore Workbench

- [ ] 3.1 Implement native ANSI/VT100 interactive PTY terminal view in `CoBytePluginUI` bound to `/v1/remote/ws-tunnel` `pty` channels (256-color/TrueColor SGR, alternate screen buffer, dynamic `cols × rows` resize) with the 2-row `44pt` virtual modifier/arrow/Quick-Commands accessory bar.
- [ ] 3.2 Create the isolated `apps/web` iOS-embed Vite profile (`apps/web/ios-embed.html`, `apps/web/vite.ios-embed.config.ts`, `apps/web/src/ios-embed/` with `iOSBridgePlatformLayer`) routing all RPCs/subscriptions over `window.webkit.messageHandlers.cobyteBridge` → native E2EE `/v1/remote/ws-tunnel`, stripping heavy offline Office/PDF WASM chunks, and keeping `apps/web/index.html` and `WorkspaceDockShell` completely untouched.
- [ ] 3.3 Implement the pre-warmed sandboxed `WKWebView` container (`cobyte-embed://` `WKURLSchemeHandler`, non-persistent `WKWebsiteDataStore`, WebContent termination recovery) hosted in persistent **S (110pt Peek)** / **M (45%)** / **L (95%)** Sheet Detents inside `CoBytePluginUI`.
- [ ] 3.4 Wire zero-duplication workbench surfaces through `iOSBridgePlatformLayer`: Unified Git Diff with line-tap `@cite` callback into Super Composer, Commit/Push/PR/CI Logs/Issues, File Tree, Remote Browser Preview (`390pt`/`1280pt` toggle), HTML Render, Control Center, and all 21 Server Settings pages (`/settings/*`), plus native `QLPreviewController` Quick Look bridge for Office/PDF/binary attachments.
- [ ] 3.5 Implement gesture disambiguation disabling iOS edge-swipe-back (`interactivePopGestureRecognizer`) whenever horizontal pans originate inside code blocks, Unified Git Diff, PTY Terminal, or Remote Browser Preview surfaces.

## 4. Phase 4: iOS Ecosystem Extensions & Automated Native TestFlight CI

- [ ] 4.1 Add ActivityKit Live Activity target (`CoByteLiveActivity` / Widget extension) rendering active turn progress, model/step state, and pending approval badge in Dynamic Island (compact, minimal, expanded) and Lock Screen.
- [ ] 4.2 Add `CoByteWidgets` WidgetKit extension (Small and Medium Home/Lock Screen widgets reading sanitized App Group snapshots with thread deep-links) and `CoByteShareExtension` (encrypted intake into shared `PersistentOutbox` + `media.upload`).
- [ ] 4.3 Upgrade `ios/XcodeApp/project.yml` to `TARGETED_DEVICE_FAMILY: "1,2"`, register all new extension targets and shared App Group entitlements, and implement iPad `NavigationSplitView` adaptive layout with hardware keyboard shortcuts.
- [ ] 4.4 Add native `ios/XcodeApp` GitHub Actions workflows under `.github/workflows/`: unsigned PR/push `ios-embed` + `swift test` + `xcodegen generate` + `xcodebuild` Simulator gate, and manual `workflow_dispatch` signed TestFlight release pipeline on `main` (without touching legacy Capacitor `mobile-shell/`).

## 5. Verification Gates

- [ ] 5.1 **Core Seam & Zero-Telemetry Gates**:
  - `node scripts/check-seams.ts --base develop` passes with 0 violations (14/14 seams intact, 0 desktop/Orchestrator drift).
  - `node scripts/check-zero-telemetry.ts` passes with 0 violations.
- [ ] 5.2 **Repository Code Quality, i18n & Typecheck Gates**:
  - `vp fmt --check`, `vp lint --quiet`, `vp run knip:check`, and `node scripts/i18n-check.ts` pass with 0 errors.
  - Affected workspace packages (`@cobyte/contracts`, `@cobyte/surface-bridge`, `@cobyte/plugin-remote-gateway`, `@cobyte/server`, `@cobyte/web`) pass `effect-tsgo tsrs --noEmit`.
  - Both standard desktop web build (`apps/web/index.html`) and isolated iOS embed build (`apps/web/ios-embed.html`) succeed with verified exclusion of Office/PDF WASM from the iOS embed bundle.
- [ ] 5.3 **Server, Relay & Native iOS Automated Tests**:
  - Targeted Vitest suites pass (`RemoteGatewayHttp.integration.test.ts`, `RemoteOrchestration.integration.test.ts`, `plugins/plugin-remote-gateway/src/*.test.ts`, `packages/surface-bridge/src/*.test.ts`).
  - `go test ./...` passes in `infra/cobyte-relay`.
  - `swift build --package-path ios`, `swift test --package-path ios`, `xcodegen generate`, and unsigned `xcodebuild` Simulator build pass on macOS CI.
- [ ] 5.4 **Device & Regression Acceptance**:
  - Zero regression confirmed on desktop `apps/desktop` and `WorkspaceDockShell`.
  - Physical iPhone / iPad smoke verification: QR pairing + FaceID, LAN direct ↔ Relay failover, 60fps L1 streaming, mutually exclusive Composer/Decision Tray, PTY terminal with 2-row 44pt bar, S/M/L WebCore Diff `@cite` + Quick Look + 21 Settings pages, Live Activity, WidgetKit, Share Extension, and TestFlight install.
