# CoByte iOS Full Cockpit — Technical Design

## Context

The repository baseline (`develop`) provides:

- `infra/cobyte-relay/`: Go zero-knowledge reverse-WebSocket + `yamux` blind relay exposing `/v1/host/connect`, `/v1/remote/exchange`, and `/v1/remote/events`.
- `plugins/plugin-remote-gateway/src/` & `apps/server/src/plugins/{RemoteGatewayHttp.ts,RemoteOrchestration.ts}`: Host-side E2EE gateway (`cobyte.pair.v1`, `cobyte.req.v1`, `cobyte.reply.v1`), `0xc1`/`0xc2` framing, 64 KB AEAD media chunking, LAN direct candidate/probe handling, and direct APNs push delivery.
- `ios/`: SwiftPM four-module package (`CoByteCore`, `CoByteUI`, `CoBytePluginUI`, `CoByteApp`) and XcodeGen project (`ios/XcodeApp/project.yml`, currently `TARGETED_DEVICE_FAMILY: "1"`) with `CoByte` and `CoByteNotificationService` targets.
- `apps/web/`: React/Vite desktop-class web client containing Unified Git Diff (`@pierre/diffs`), Source Control/PR/CI Logs/Issues, File Tree, Remote Browser Preview, HTML Render, Control Center, and 21 Server Settings routes (`/settings/*`).

This design upgrades CoByte's iOS client into a full-parity, 60fps native mobile cockpit while enforcing **100% zero intrusion** into PC desktop (`apps/desktop`), desktop `WorkspaceDockShell`, core `Orchestrator`, and the 14 registered seams in `seam-ledger.json`.

---

## Architecture & Seam-Preservation Matrix

All server and web integrations reuse existing registered seams or live inside plugin/isolated-entry boundaries. No new seam is added to `seam-ledger.json`, and zero lines inside `apps/desktop`, desktop `WorkspaceDockShell`, or core `Orchestrator` are mutated.

| Pillar                                   | Primary Code Locations                                                                                                                                                                          | Seam / Isolation Boundary                                                                                                                                                       |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dual-Mode E2EE Full-RPC & PTY Tunnel     | `plugins/plugin-remote-gateway/src/`, `apps/server/src/plugins/{RemoteGatewayHttp.ts,RemoteOrchestration.ts}`, `packages/contracts/src/`, `packages/surface-bridge/src/`, `infra/cobyte-relay/` | Extends existing `builtin.remote-gateway` routes and handlers (`kernel-mount`, `rpc-plugins`, `plugins-rpc-handlers`); zero edits to core `Orchestrator` or `seam-ledger.json`. |
| iOS `CoByteCore` Resilience Engine       | `ios/Sources/CoByteCore/{Connection,Relay,Transport,Persistence,Crypto,Push}/`, `ios/Tests/CoByteCoreTests/`                                                                                    | Pure SwiftPM module; zero Node/desktop coupling.                                                                                                                                |
| Native Four-Layer Cockpit                | `ios/Sources/CoByteUI/`                                                                                                                                                                         | Pure SwiftUI module consuming `CoByteCore` state snapshots and actions.                                                                                                         |
| Interactive Terminal & WebCore Workbench | `ios/Sources/CoBytePluginUI/`, `apps/web/ios-embed.html`, `apps/web/vite.ios-embed.config.ts`, `apps/web/src/ios-embed/`                                                                        | Isolated Vite entry + `iOSBridgePlatformLayer` reusing existing web view components read-only; zero edits to `apps/web/index.html`, `WorkspaceDockShell`, or `apps/desktop`.    |
| iOS Ecosystem & Native CI                | `ios/XcodeApp/{project.yml,App,LiveActivity,WidgetExtension,ShareExtension}/`, `.github/workflows/`                                                                                             | Dedicated native iOS targets and XcodeGen + SwiftPM workflows; legacy `mobile-shell/` untouched.                                                                                |

---

## Pillar 1: Dual-Mode E2EE Full-RPC & PTY Multiplex Tunnel

### 1.1 Backward-Compatible HTTP/SSE Enrichment

Existing `/v1/remote/exchange` and `/v1/remote/events` endpoints remain 100% compatible with Phase 1 `chat`-access clients:

- **Incremental Text Delta & Rich `turnItems` SSE**: Extend `RemoteOrchestration.ts` event projection to emit compact incremental frames (`text.delta`, `reasoning.delta`, `tool.group.update`, `turn.item.upsert`, `turn.item.final`, `approval.update`, `queue.update`) keyed by monotonic `seq` while preserving coarse snapshot fallback (`afterSequence` / `resumeFrom`) when cursors fall behind the ring buffer.
- **Encrypted Chunked `media.upload`**: Mirror existing 64 KB AEAD download chunking (`plugins/plugin-remote-gateway/src/media.ts`) with upload operations (`media.upload.init`, `media.upload.chunk`, `media.upload.commit`, `media.upload.abort`). Each 64 KB chunk is independently encrypted with a derived per-chunk nonce and AAD binding `(uploadId, chunkIndex, isFinal, deviceId)`. The host verifies digest and size caps before persisting into the thread attachment store.
- **Broadened `actionToken` for `deviceAccess === "full"`**: When a paired device has `deviceAccess === "full"`, short-lived single-use `actionToken`s issued for push notifications and quick actions may authorize expanded full-cockpit quick actions (tool approval, `ask_question` single-choice response, turn interrupt/steer, and queued turn trigger) while continuing to enforce strict one-time consumption, expiry, PoP binding, and audit logging. Devices with `chat` or `readonly` access remain restricted to their existing scope.

### 1.2 Multiplexed E2EE Full-RPC & PTY Tunnel (`/v1/remote/ws-tunnel`)

To support low-latency bidirectional RPC (Git Diff, File Tree, Settings, PR/CI, Remote Browser Preview) and interactive PTY terminal sessions without polling or exposing unencrypted frames:

- **Relay Blind Pass-Through (`infra/cobyte-relay`)**: Add `wsTunnelPath = "/v1/remote/ws-tunnel"` alongside `/v1/remote/exchange` and `/v1/remote/events`. The relay validates the bearer route token and rate/concurrency quotas (`maxStreamsPerHost`, `maxStreamsPerPeer`, `maxStreamsPerDevice`), upgrades the client connection to WebSocket, opens a `yamux` stream to the registered host, and blindly forwards opaque binary frames without inspecting or decrypting payloads.
- **Host Authentication Gate (`RemoteGatewayHttp.ts` + `plugin-remote-gateway`)**:
  - The first binary frame on `/v1/remote/ws-tunnel` MUST be a PoP-signed `cobyte.req.v1` handshake proving the device holds its ECDSA-P256 identity key, falls within the ±30s timestamp window, presents a fresh nonce, and holds `deviceAccess === "full"`.
  - Any non-`full` device (`chat`, `readonly`, revoked, or failed PoP) is terminated immediately with a close code and audit entry before any RPC or PTY channel opens.
- **Encrypted Binary Multiplex Frames**:
  - After handshake, all frames travel inside AEAD-encrypted `0xc1`/`0xc2` (or versioned tunnel extension `0xc3` multiplexed channel frame) using the session's directional keys (`toHost` / `toClient`) and monotonic per-direction frame counters to prevent reordering or replay.
  - Logical channel types:
    - `rpc` (`channelId = 0`): Request/response/subscription envelopes mapping directly to CoByte host RPC methods (`orchestration.*`, `git.*`, `fs.*`, `scm.*`, `preview.*`, `settings.*`, `controlPlane.*`), subject to server-side `RpcAuthorization` and `PluginApprovalStore` policies.
    - `pty` (`channelId >= 1`): Interactive terminal channels (`pty.open`, `pty.input`, `pty.output`, `pty.resize`, `pty.close`) bridged to host PTY sessions with bounded backpressure (flow-control window) so fast terminal output never starves RPC or chat streams.
  - **Direct LAN Support**: `RemoteGatewayHttp.ts` exposes the identical `/v1/remote/ws-tunnel` handler on the host LAN endpoint so `LanDirectController` can run the same E2EE tunnel locally with zero protocol divergence.

---

## Pillar 2: iOS `CoByteCore` Resilience & Zero-Jank Engine

### 2.1 `AppConnectionManager` Singleton (HTTP/2 Streaming & Network Path Monitoring)

- Replace per-view `RelayClientConnector` instances and raw HTTP/1.1 `URLSessionStreamTask` SSE parsing with a process-wide actor-isolated `AppConnectionManager`:
  - **Single Active Stream Guarantee**: Only one SSE stream and at most one `/v1/remote/ws-tunnel` WebSocket exist per active host session, eliminating dual-SSE storms during view transitions or SwiftUI body re-evaluations.
  - **HTTP/2 `URLSession.bytes(for:)`**: Consume `/v1/remote/events` via `URLSession.bytes(for:)` with explicit idle-watchdog timeouts (heartbeat interval + grace), eliminating raw HTTP/1.1 `URLSessionStreamTask` 60-second silent stalls on Wi-Fi ↔ 5G switches.
  - **`NWPathMonitor` Integration**: Observe network interface transitions (Wi-Fi, cellular, constrained/expensive, unsatisfied). On interface change or foreground return, proactively cancel stalled streams, trigger LAN candidate re-evaluation when on Wi-Fi, and reconnect with jittered exponential backoff (`0.5s → 1s → 2s → 4s → 8s`, capped at `15s`).
  - **Connection State Projection**: Publish a single observable state machine (`offline`, `connecting`, `connected(transport: .lanDirect | .relay)`, `reconnecting(attempt:)`, `authRequired`, `revoked`) consumed by L2 status strip, Live Activity, and WebCore bridge.

### 2.2 Wired `LanDirectController`

- Wire `LanDirectController` directly into `AppConnectionManager` transport selection:
  - Periodically (and on Wi-Fi path transitions) exchange bounded 60s LAN candidates over the active E2EE Relay channel (`lan.candidates`).
  - Validate private RFC1918/ULA IP addresses and verify the pinned host Ed25519 identity / TLS fingerprint during `lan.probe` (max 3 attempts).
  - Once verified, route `/v1/remote/exchange`, `/v1/remote/events`, and `/v1/remote/ws-tunnel` over the LAN origin using the identical E2EE directional keys and PoP signatures.
  - On any LAN timeout, fingerprint mismatch, or socket drop, automatically fall back to Relay within ≤5 seconds without dropping in-flight outbox items or resetting `afterSequence`.

### 2.3 Multi-Host `SessionKeychain` Vault & Seamless Migration

- Extend `SessionKeychain` from single-host pointers (`session.current` / `session.current.connection`) to an indexed multi-host vault (`vault.index` + `vault.host.<hostId>.session` + `vault.host.<hostId>.connection` + `vault.activeHostId`):
  - **Automatic One-Time Migration**: On first vault read, if legacy `session.current` exists and `vault.index` is absent, atomically migrate the legacy session and connection metadata into the vault as the active host and retain clean rollback safety until the vault write succeeds.
  - **Shared App Group Access**: Store vault items in the shared Keychain access group with `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` so the Notification Service Extension, WidgetKit, Live Activity, and Share Extension can authenticate/decrypt while locked without prompting.
  - **Zero Main-Thread Keychain Reads**: Hydrate the active vault index and session handle once on a dedicated background actor during bootstrap; UI reads only immutable in-memory summaries.

### 2.4 Encrypted Disk `PersistentOutbox`

- Replace the in-memory-only outbox in `RelayClientConnector` with an actor-backed `PersistentOutbox`:
  - Persists pending mutating commands (`requestId`, `hostId`, `threadId`, `op`, encrypted payload blob, `createdAt`, `attemptCount`, `state: queued | sending | acked | failed`) inside `Application Support/CoByteOutbox/` encrypted with a Keychain-backed 256-bit AES-GCM storage key (`NSFileProtectionCompleteUntilFirstUserAuthentication`).
  - Guarantees idempotent replay across app kills, cold launches, and LAN ↔ Relay handoffs using stable `requestId` deduplication (`🕒 → ✓ → ✓✓`).
  - Prunes acknowledged entries after confirmation and surfaces terminal errors (e.g., revoked session or rejected command) with explicit retry/discard actions.

### 2.5 Debounced Background `LocalSnapshotCache`

- Eliminate 35ms full-JSON disk thrashing and synchronous main-thread disk reads in `LocalSnapshotCache`:
  - Split persistence into per-host shell snapshots and per-thread delta/snapshot files, written atomically (`Data.write(..., options: .atomic)`) on a serial `.utility` background actor.
  - Coalesce rapid SSE updates with a trailing debounce window (e.g. `400ms` during active streaming, immediate flush on `scenePhase == .background` or turn completion).
  - Never block the main actor on disk decoding; launch renders cached in-memory state asynchronously hydrated within <16ms frame budgets, with LRU eviction bounded by `maxCachedThreads` and `maxMessagesPerThread`.

---

## Pillar 3: Native Four-Layer Mobile Cockpit (`CoByteUI`)

### 3.1 Four-Layer Spatial Architecture

1. **L1 — Full-Width Block-Frozen Message Stream**:
   - **Layout**: Full-width edge-to-edge editorial stream with `16pt` horizontal margins (no heavy nested bubble chrome on assistant responses).
   - **Block Freezing**: Completed Markdown/code/tool blocks are parsed once into immutable value-type render ASTs keyed by `(messageId, blockIndex, contentHash)` so streaming tokens only re-layout the active tail block at 60fps.
   - **GFM Markdown & Code Blocks**: Native rendering of headings, lists, blockquotes, tables, inline code, and fenced code blocks rendered in `13pt SF Mono` inside a horizontally scrollable container with syntax highlighting, one-tap **Copy**, and **@cite** (injects file/snippet citation into the Super Composer).
   - **Aggregated Read-Only Tool Call Groups & Reasoning Blocks**: Consecutive read-only tool calls (e.g., file reads, greps, listings) collapse into a single summary disclosure row (`Read 5 files · 3 searches`) expandable on tap; model reasoning/thinking traces render in a distinct muted collapsible Reasoning block.
   - **Scroll Physics & Pagination**: Maintain `isPinnedToBottom` whenever the viewport bottom is within `<80pt` of content bottom; scrolling up immediately disengages auto-scroll and shows a floating **Jump to live** pill with unread-delta badge. Loading older history (`historyCursor`) prepends pages with strict top anchor preservation (zero viewport jump).
2. **L2 — 62pt Thumb Dock & 8pt Quick-Switcher Strip**:
   - **8pt Top/Docked Status Strip**: Compact high-density strip displaying active connection transport dot (LAN Direct / Relay / Reconnecting), Host switcher, Project switcher, and Worktree/Branch switcher, each opening a single-tap selector sheet.
   - **62pt Thumb Dock**: Bottom ergonomics zone housing one-thumb primary triggers (Threads/Projects Drawer, Workbench Sheet S/M/L launcher, Terminal quick toggle, New Thread, and Composer focus) within natural thumb reach.
3. **L3 — Navigation, Pairing & Hierarchy**:
   - **QR Camera Pairing + FaceID Gate**: Native `AVFoundation` QR scanner reading `cobyte.pair.v1` invites (plus manual paste fallback), 6-digit SAS verification screen, and optional FaceID / TouchID (`LocalAuthentication` with passcode fallback) gating app unlock and sensitive actions (`request_secret`, host revocation, high-risk approval confirmation).
   - **Full Project / Worktree / Thread Tree**: Collapsible Project → Worktree → Thread hierarchy supporting instant fuzzy search, Pin, Archive, Snooze, trailing/leading swipe gestures, and nested parent–child **Subagents** stack indicators with live running badges and drill-down navigation.
4. **L4 — Mutually Exclusive Super Composer & Pending Decision Tray**:
   - **Mutual Exclusion Contract**: When the software keyboard opens for the Super Composer, any expanded Pending Decision Tray automatically collapses into a single compact top countdown/badge bar (showing pending count + nearest TTL countdown); tapping the bar dismisses the keyboard and expands the full Decision Tray.
   - **Pending Decision Tray Cards**:
     - `approval`: Full command/file diff preview, risk tier badge, Approve / Approve Session / Deny actions.
     - `ask_question`: Single-select and multi-select option lists plus custom free-text "Other" input.
     - `request_secret`: Secure masked `SecureField` (one input per secret field, zero clipboard/log/snapshot echo) transmitted directly over E2EE without writing plaintext to disk.
     - Host Control-Plane Approvals (`PluginApprovalStore`, 10m TTL): Live countdown timer, action summary, and explicit Approve / Reject controls (respecting host-side local/remote policy enforcement).
   - **Super Composer Capabilities**: Auto-expanding multiline input, model/reasoning/runtime-mode pills, native iOS speech-to-text voice dictation, `/slash` command palette and `@file` fuzzy picker popovers, encrypted photo/file attachment picker (via 64 KB `media.upload`), Queue Steer / Reorder / Cancel half-sheet for queued turns, and graded `UIImpactFeedbackGenerator` / `UINotificationFeedbackGenerator` Haptics (light on token/selection, medium on send/snap detent, warning/error on denial/disconnect).

---

## Pillar 4: Interactive Terminal & Pre-Warmed Embedded WebCore Workbench

### 4.1 Native Interactive ANSI/VT100 PTY Terminal (`CoBytePluginUI`)

- Native GPU-friendly terminal emulator view connected to `/v1/remote/ws-tunnel` `pty` channels (`pty.open`, `pty.input`, `pty.output`, `pty.resize`, `pty.close`).
- Supports full ANSI 256-color / TrueColor SGR attributes, cursor addressing, alternate screen buffer, dynamic `cols × rows` resize on orientation/keyboard changes, and pinch-to-zoom font sizing.
- **2-Row 44pt Virtual Accessory Bar**:
  - Row 1 (Modifiers & Navigation): `ESC`, `TAB`, `CTRL` (sticky toggle), `ALT`, `↑`, `↓`, `←`, `→`, `|`, `/`.
  - Row 2 (Quick Commands & Session Controls): Configurable one-tap snippets (`git status`, `git diff`, `Ctrl+C`, `clear`, `↑ Enter`), terminal tab switcher, and keyboard dismiss.

### 4.2 Pre-Warmed Sandboxed `WKWebView` Workbench & Isolated `apps/web` Embed Profile

Rather than re-implementing 20+ complex desktop surfaces in SwiftUI (causing logic drift and maintenance debt), `CoBytePluginUI` hosts a single pre-warmed, sandboxed `WKWebView` inside a persistent multi-detent sheet:

- **Persistent Sheet Detents**:
  - **S (110pt Peek)**: Shows active workbench context bar (e.g. diff file count, PR/CI status, active preview URL) while keeping L1 message stream readable.
  - **M (45% Half)**: Side-by-side workflow for inspecting diffs, files, or browser previews alongside live agent output.
  - **L (95% Full)**: Full-screen workbench for deep code review, PR management, Control Center, or Settings.
- **Pre-Warming & Lifecycle**: Initialize the single `WKWebView` with a dedicated non-persistent `WKWebsiteDataStore` and custom `WKURLSchemeHandler` (`cobyte-embed://`) during idle app startup so opening any workbench tab renders in `<150ms`.
- **Isolated `apps/web` Build Profile (`ios-embed.html` + `iOSBridgePlatformLayer`)**:
  - Add an isolated Vite build configuration (`apps/web/vite.ios-embed.config.ts` targeting `apps/web/ios-embed.html` and `apps/web/src/ios-embed/main.tsx`) bundled directly into the iOS app resources (and verifiable via CI asset integrity checks).
  - `iOSBridgePlatformLayer` implements the client RPC/event transport over `window.webkit.messageHandlers.cobyteBridge` ↔ native `AppConnectionManager` E2EE `/v1/remote/ws-tunnel`, eliminating direct browser networking, cookies, or credential storage inside `WKWebView`.
  - **Bundle Pruning & Native Quick Look**: Exclude heavy offline Office/PDF WASM chunks (`sql.js`, PDF/DOCX/XLSX WASM renderers) from the `ios-embed` Vite rollup graph. Tapping Office, PDF, image, or binary attachments invokes a bridge command that streams the encrypted file via 64 KB `media.download` into a temporary file-protected path and presents native iOS `QLPreviewController` Quick Look.
  - **Zero-Duplication Surfaces Exposed**:
    1. Unified Git Diff (`@pierre/diffs`) with line-tap **@cite** bridge callback injecting `path:startLine-endLine` directly into the native Super Composer.
    2. Source Control: Stage/Unstage, Commit, Push, Pull Requests, Review Threads, CI Logs, and Issues.
    3. Workspace File Tree & Read-Only Code Viewer.
    4. Remote Browser Preview with one-tap `390pt` (Mobile) / `1280pt` (Desktop) viewport toggle.
    5. HTML Render viewer.
    6. CoByte Control Center (Plugins, X-Ray, Bots, Sync, Import status & approvals).
    7. All 21 Server Settings pages (`/settings/*` from `SettingsSidebarNav.tsx`).
- **Gesture Disambiguation**: Native `UIGestureRecognizerDelegate` and SwiftUI gesture coordination MUST disable iOS interactive pop (`edge-swipe-back`) whenever a pan gesture originates inside horizontal code blocks, Unified Git Diff panes, the PTY Terminal, or Remote Browser Preview viewports so horizontal scrolling never accidentally pops the conversation route.

---

## Pillar 5: iOS Ecosystem & Automated Native TestFlight CI

### 5.1 Live Activity, WidgetKit, Share Extension & iPad SplitView

- **Live Activity (`ActivityKit`)**: Display active turn state, agent/model name, elapsed step progress, and pending approval badge in the Dynamic Island (compact, minimal, expanded) and Lock Screen. Updated via local state transitions and silent/content-available push triggers.
- **WidgetKit (`CoByteWidgets`)**: Small and Medium Home Screen / Lock Screen widgets showing active host connection state, pending approval count, and most recent running threads using the shared App Group snapshot store (zero sensitive prompt/secret plaintext in widget timelines).
- **Share Extension (`CoByteShareExtension`)**: Accept shared URLs, text snippets, images, and files from iOS Share Sheet, allowing the user to pick a target Host + Project/Thread and enqueue an encrypted `PersistentOutbox` + `media.upload` draft seamlessly.
- **iPad Adaptive Layout**: Update `ios/XcodeApp/project.yml` to `TARGETED_DEVICE_FAMILY: "1,2"`. On regular horizontal size classes (`horizontalSizeClass == .regular`), render a 3-column / 2-column `NavigationSplitView` (Projects/Threads sidebar + L1 Stream/Composer + docked Workbench/Terminal inspector) with hardware keyboard shortcuts (`⌘K`, `⌘Enter`, `⌘\`).

### 5.2 Native XcodeGen + SwiftPM + TestFlight CI Pipeline

- Keep `.github/workflows/ios-swiftpm.yml` as the fast PR gate for `ios/` SwiftPM library compilation and unit tests (`swift build` / `swift test`).
- Add native `ios/XcodeApp` CI workflows under `.github/workflows/`:
  1. **PR / Push Unsigned Native Build Check (`ios-xcodeapp-ci.yml`)**: Builds `apps/web` `ios-embed` bundle, copies assets into `ios/XcodeApp/Resources/WebEmbed/`, generates the Xcode project with `xcodegen generate`, runs `swift test --package-path ios`, and performs an unsigned `xcodebuild build` for `generic/platform=iOS Simulator` covering all targets (`CoByte`, `CoByteNotificationService`, `CoByteWidgets`, `CoByteShareExtension`).
  2. **Signed TestFlight Release (`release-ios-native.yml`)**: `workflow_dispatch` on `main` (or maintainer-confirmed release tag) that builds the verified `ios-embed` bundle, generates `CoByte.xcodeproj` via XcodeGen, imports Apple signing certificate & per-target provisioning profiles from GitHub Secrets, archives (`xcodebuild archive`), exports the IPA (`xcodebuild -exportArchive`), and uploads to App Store Connect / TestFlight via App Store Connect API key (`xcrun altool` / `notarytool`). Zero telemetry flags enforced throughout.

---

## Failure Modes & Recovery

| Failure Mode                                                         | Detection                                           | Recovery Behavior                                                                                                                                                                              |
| -------------------------------------------------------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Wi-Fi ↔ Cellular handoff drops SSE or WS tunnel                      | `NWPathMonitor` path change or HTTP/2 idle watchdog | Immediately tear down stale stream, cancel duplicate tasks, reconnect with jittered backoff, replay `afterSequence` + `PersistentOutbox`.                                                      |
| LAN direct probe fails or host Ed25519 fingerprint mismatches        | `LanDirectController` probe verification            | Abort LAN switch immediately, log non-sensitive diagnostic event, stay on / fall back to Relay within ≤5s.                                                                                     |
| Unauthorized `chat` device attempts `/v1/remote/ws-tunnel`           | Host PoP + `deviceAccess` check on handshake        | Close WebSocket immediately with policy violation code, write tamper-evident audit entry, surface clear upgrade notice on client.                                                              |
| App killed while commands are in flight                              | `PersistentOutbox` encrypted disk journal           | Reload pending entries on next launch, replay idempotently using original `requestId` so host deduplicates without double-execution.                                                           |
| `WKWebView` web content process terminates under iOS memory pressure | `webViewWebContentProcessDidTerminate`              | Automatically reload `cobyte-embed://ios-embed.html`, re-bind `iOSBridgePlatformLayer` to the live `AppConnectionManager`, restore last route/diff scroll anchor without losing L1 chat state. |
| PTY floods stdout (e.g. `cat` of huge file)                          | Tunnel channel flow-control window                  | Apply per-channel backpressure on the PTY channel while keeping `channelId = 0` RPC/approvals responsive.                                                                                      |

---

## Privacy, Security & Zero-Telemetry Invariants

- **Strict E2EE & PoP**: Every `/v1/remote/exchange`, `/v1/remote/events`, and `/v1/remote/ws-tunnel` frame is encrypted with directional AES-256-GCM keys (`toHost` / `toClient`) and authenticated with ECDSA-P256 PoP within ±30s + nonce replay rejection.
- **Zero Plaintext Secrets**: `request_secret` inputs never touch `LocalSnapshotCache`, `PersistentOutbox` plaintext logs, `WKWebView` storage, or Crash/Widget timelines.
- **Sandboxed WebCore**: `WKWebView` loads only bundled `cobyte-embed://` assets (with strict CSP blocking external script execution and network leaks outside the native E2EE bridge; Remote Browser Preview frames stream through authenticated host preview RPCs).
- **Zero Telemetry**: Verified by `node scripts/check-zero-telemetry.ts`; no analytics SDKs, crash telemetry endpoints, or external CLI credential readers are introduced.
