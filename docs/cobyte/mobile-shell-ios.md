# CoByte Native iOS Cockpit (`ios/`)

Authoritative documentation for the **Native-First Hybrid iOS Cockpit** (`ios/`, Universal iPhone & iPad, `eat.didyou.cobyte`). CoByte pairs a 60fps native Swift/SwiftUI mobile cockpit (`CoByteCore` + `CoByteUI`) with a native ANSI/VT100 interactive PTY terminal and a pre-warmed, sandboxed `WKWebView` WebCore workbench (`CoBytePluginUI`), communicating end-to-end encrypted (E2EE) with a local or remote CoByte desktop host over LAN Direct or the zero-knowledge Relay.

> [!NOTE]
> The earlier Capacitor wrapper under `mobile-shell/` (and its workflows `.github/workflows/mobile-ios-shell.yml` / `.github/workflows/release-mobile-ios.yml`) is **superseded** by the native SwiftPM + XcodeGen cockpit in `ios/`. `mobile-shell/` is retained solely as a legacy historical reference; all active iOS development, verification, and TestFlight releases target `ios/` and `.github/workflows/release-ios-native.yml`.

---

## Architecture Overview

```text
apps/web (isolated ios-embed.html + vite.ios-embed.config.ts)
    │  node scripts/build-ios-webcore.ts  (339.1 KiB / 99.23 kB gzip, 0 Office/PDF WASM)
    ▼
ios/Sources/CoBytePluginUI/Resources/WebCore/{ios-embed.html, manifest.json}
    │
    ▼
SwiftPM Package (`ios/Package.swift`, iOS 17+ / macOS 14+)
├── CoByteCore      ── HTTP/2 AppConnectionManager, NWPathMonitor, wired LanDirectController,
│                      multi-host SessionKeychain vault, AES-256-GCM PersistentOutbox,
│                      debounced LocalSnapshotCache, direct APNs + NSE decryptor
├── CoBytePluginUI  ── Native ANSI/VT100 PTY terminal (2-row 44pt accessory bar),
│                      pre-warmed WKWebView (`cobyte-embed://`, S/M/L persistent detents),
│                      native QLPreviewController Quick Look, edge-swipe-back suppression
└── CoByteUI        ── 4-layer single-handed SwiftUI cockpit + iPad NavigationSplitView
    │
    ▼
XcodeGen Project (`ios/XcodeApp/project.yml`, TARGETED_DEVICE_FAMILY: "1,2")
├── CoByte                    (`eat.didyou.cobyte`)                     — Universal iPhone/iPad app
├── CoByteNotificationService (`eat.didyou.cobyte.NotificationService`) — E2EE APNs NSE decryptor
├── CoByteWidgetExtension     (Live Activity + WidgetKit)               — Dynamic Island & Home/Lock widgets
└── CoByteShareExtension      (iOS Share Sheet intake)                  — Encrypted outbox + media.upload
```

### Module Breakdown

1. **`CoByteCore` (`ios/Sources/CoByteCore/`)**
   - **Singleton `AppConnectionManager` & `NetworkPathMonitor`**: Replaces per-view raw HTTP/1.1 `URLSessionStreamTask` streams with a single actor-isolated HTTP/2 `URLSession.bytes(for:)` SSE pipeline + idle watchdog + `NWPathMonitor` interface observer, preventing duplicate SSE connections and 60-second silent hangs across Wi-Fi ↔ cellular switches.
   - **Wired `LanDirectController`**: Exchanges bounded LAN candidates over the active E2EE channel, verifies pinned host Ed25519 identity / TLS fingerprints, routes `/v1/remote/exchange` and `/v1/remote/events` directly over LAN, and falls back to Relay within <=5s without losing in-flight outbox items or sequence cursors.
   - **Multi-Host `SessionKeychain` Vault**: Stores multiple paired hosts inside the shared App Group Keychain (`$(AppIdentifierPrefix)eat.didyou.cobyte.shared`, `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`) with automatic one-time migration from legacy single-host `session.current` records and off-main-thread hydration.
   - **AES-256-GCM `PersistentOutbox`**: Persists queued mutations to disk encrypted with a Keychain-backed 256-bit key so commands replay idempotently by stable `requestId` across app kills and transport handoffs.
   - **Debounced `LocalSnapshotCache`**: Atomic background persistence with coalesced writes and LRU eviction, eliminating synchronous main-thread JSON I/O.
   - **Direct APNs & `ActionTokenStore`**: Decrypts E2EE push payloads inside `CoByteNotificationService` and supports broadened single-use `actionToken`s strictly scoped to `deviceAccess === "full"`.

2. **4-Layer Single-Handed `CoByteUI` (`ios/Sources/CoByteUI/`)**
   - **L1 — Full-Width Block-Frozen Message Stream**: `16pt` editorial layout with immutable AST block freezing for 60fps streaming, GFM Markdown, `13pt SF Mono` horizontally scrollable syntax-highlighted code blocks with **Copy** and **@cite**, aggregated read-only Tool Call groups, collapsible Reasoning blocks, `<80pt` bottom pinning, floating **Jump to live** pill, and top-anchor-preserving pagination.
   - **L2 — `62pt` Thumb Dock & `8pt` Quick-Switcher Strip**: One-thumb bottom controls for Threads/Projects, Workbench Sheet (S/M/L), Terminal, New Thread, and Composer focus, paired with a compact transport/Host/Project/Worktree switcher strip.
   - **L3 — Pairing, Biometrics & Hierarchy**: Native `AVFoundation` QR camera scanner (with manual paste fallback and 6-digit SAS verification), FaceID / TouchID (`LocalAuthentication`) gate, and Project → Worktree → Thread hierarchy with fuzzy search, pin/archive/snooze, swipe actions, and parent–child Subagents drill-down.
   - **L4 — Mutually Exclusive Super Composer & Pending Decision Tray**: Opening the keyboard automatically collapses any expanded Decision Tray into a compact top countdown bar; tapping the bar reverses focus. Handles `approval` (with diff preview), single/multi-select `ask_question`, masked `request_secret` (zero plaintext persistence), 10-minute TTL `hostApprovals`, voice dictation, `/slash` & `@file` menus, encrypted `media.upload`, Queue Steer/Reorder half-sheet, and graded Haptics.
   - **Universal iPad Layout**: Adapts via `NavigationSplitView` (`TARGETED_DEVICE_FAMILY: "1,2"`) with hardware keyboard shortcuts on regular horizontal size classes.

3. **Native Terminal & Pre-Warmed WebCore Workbench (`ios/Sources/CoBytePluginUI/`)**
   - **Interactive ANSI/VT100 PTY Terminal**: Native `ANSITerminalEmulator` + `NativeTerminalWorkbenchView` bound to host `terminal.session` over E2EE, supporting 256-color/TrueColor SGR, alternate screen buffer, dynamic `cols x rows` resize, and a 2-row `44pt` `TerminalAccessoryBar` (modifiers, arrows, and configurable Quick Commands).
   - **Pre-Warmed Sandboxed `WKWebView` WebCore (`339.1 KiB` / `99.23 kB` gzip)**: Built by `scripts/build-ios-webcore.ts` from the completely isolated Vite profile (`apps/web/ios-embed.html`, `apps/web/vite.ios-embed.config.ts`, `apps/web/src/ios-embed/`), stripping heavy Office/PDF WASM chunks (`@betteroffice/*`, `pdfjs-dist`, `sql.js`) and leaving PC desktop `WorkspaceDockShell` and `apps/desktop` untouched. Served locally via `cobyte-embed://` with a non-persistent `WKWebsiteDataStore` inside persistent **S (110pt Peek)** / **M (45%)** / **L (95%)** Sheet Detents, providing Unified Git Diff (with line-tap `@cite`), PR/CI/Issues, File Tree, Remote Browser Preview (`390pt`/`1280pt`), HTML Render, Control Center, and all 21 Server Settings pages.
   - **Native Quick Look & Gesture Safety**: Routes Office, PDF, and binary attachments through native `QLPreviewController` (`NativeQuickLookCoordinator`) and suppresses iOS `interactivePopGestureRecognizer` edge-swipe-back inside horizontal code, Diff, PTY, and Preview surfaces (`EdgeSwipeBackSuppression`).

4. **Native App & Ecosystem Extensions (`ios/XcodeApp/`)**
   - Shared App Group: `group.eat.didyou.cobyte`
   - Shared Keychain Access Group: `$(AppIdentifierPrefix)eat.didyou.cobyte.shared`
   - Targets generated from `ios/XcodeApp/project.yml`:
     - `CoByte` (`eat.didyou.cobyte`): Universal iPhone/iPad host app.
     - `CoByteNotificationService` (`eat.didyou.cobyte.NotificationService`): Decrypts E2EE APNs notifications before display.
     - `CoByteWidgetExtension`: ActivityKit Live Activity (Dynamic Island + Lock Screen turn progress & approval badge) and WidgetKit Home/Lock Screen widgets reading sanitized App Group snapshots.
     - `CoByteShareExtension`: Accepts shared text, URLs, images, and files into the encrypted `PersistentOutbox` + `media.upload` intake queue.

---

## Local Build & Verification

### Any Platform (Windows / Linux / macOS)

```sh
# Rebuild and verify the isolated iOS WebCore workbench bundle (SHA-256 + <1.5 MiB + zero forbidden WASM)
node scripts/build-ios-webcore.ts

# Verify zero-telemetry and core host seams
node scripts/check-zero-telemetry.ts
node scripts/check-seams.ts --base develop

# Run remote gateway & WebCore embed unit/integration tests
vp test run apps/server/src/plugins/RemoteGatewayPhase1.test.ts apps/web/src/ios-embed/iosEmbed.test.ts
```

### macOS (Xcode 16+ & XcodeGen)

```sh
# 1. Build the deterministic offline WebCore bundle
node scripts/build-ios-webcore.ts

# 2. Build and test the SwiftPM packages (CoByteCoreTests + CoBytePluginUITests)
swift build --package-path ios
swift test --package-path ios

# 3. Generate ios/XcodeApp/CoByte.xcodeproj and run an unsigned Simulator build (App + all Extensions)
brew install xcodegen   # if not installed
xcodegen generate --spec ios/XcodeApp/project.yml --project ios/XcodeApp
xcodebuild \
  -project ios/XcodeApp/CoByte.xcodeproj \
  -scheme CoByte \
  -destination "generic/platform=iOS Simulator" \
  CODE_SIGNING_ALLOWED=NO \
  build
```

---

## GitHub Actions CI & TestFlight Release

### 1. Native PR / Push CI (`.github/workflows/ios-swiftpm.yml`)

Triggered on changes to `ios/**`, `apps/web/src/ios-embed/**`, `apps/web/ios-embed.html`, `apps/web/vite.ios-embed.config.ts`, `scripts/build-ios-webcore.ts`, `.github/workflows/ios-swiftpm.yml`, or `workflow_dispatch`:

1. Runs on `macos-15` (Xcode 16+).
2. Installs workspace dependencies via `./.github/actions/setup-ci-deps` and runs `node scripts/build-ios-webcore.ts` to validate deterministic WebCore bundle generation (`ios/Sources/CoBytePluginUI/Resources/WebCore/ios-embed.html` + `manifest.json`).
3. Runs `swift build --package-path ios` and `swift test --package-path ios` (`CoByteCoreTests` + `CoBytePluginUITests`).
4. Installs/runs `xcodegen generate --spec ios/XcodeApp/project.yml --project ios/XcodeApp`.
5. Executes an unsigned iOS Simulator build (`CODE_SIGNING_ALLOWED=NO`) for scheme `CoByte`, compiling the main App and all embedded extensions (`CoByteNotificationService`, `CoByteWidgetExtension`, `CoByteShareExtension`).

### 2. Native TestFlight Release (`.github/workflows/release-ios-native.yml`)

Triggered via `workflow_dispatch` or pushing an `ios-v*` tag:

- Supports an **`unsigned_dry_run: true`** input on `workflow_dispatch` so maintainers can verify WebCore embedding, SwiftPM tests, XcodeGen generation, and Release `.xcarchive` compilation on GitHub macOS runners without configuring signing secrets.
- For signed TestFlight releases (`unsigned_dry_run: false`), the workflow imports the Apple Distribution `.p12` into an ephemeral CI keychain, installs all four provisioning profiles, generates a temporary manual-signing XcodeGen overlay (`project.ci.yml`), archives (`xcodebuild archive`), exports the signed `.ipa` (`xcodebuild -exportArchive`), uploads to TestFlight via App Store Connect API Key (`xcrun altool`), and cleans up all temporary signing files on exit.

#### Required GitHub Secrets (Signed TestFlight Builds)

| Secret                                             | Purpose                                                                                              |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `APPLE_TEAM_ID`                                    | 10-character Apple Developer Team ID                                                                 |
| `IOS_CERT_P12_BASE64`, `IOS_CERT_PASSWORD`         | Base64-encoded Apple Distribution `.p12` certificate and its export password                         |
| `IOS_PROFILE_APP_BASE64`                           | Base64-encoded App Store provisioning profile for `CoByte` (`eat.didyou.cobyte`)                     |
| `IOS_PROFILE_NSE_BASE64`                           | Base64-encoded App Store provisioning profile for `CoByteNotificationService`                        |
| `IOS_PROFILE_WIDGET_BASE64`                        | Base64-encoded App Store provisioning profile for `CoByteWidgetExtension`                            |
| `IOS_PROFILE_SHARE_BASE64`                         | Base64-encoded App Store provisioning profile for `CoByteShareExtension`                             |
| `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_KEY_P8_BASE64` | App Store Connect API Key (`.p8`, App Manager role) for TestFlight upload (`upload_testflight=true`) |

#### One-Time Apple Developer Setup

1. Register App IDs for the main app (`eat.didyou.cobyte`) and all three extensions (`CoByteNotificationService`, `CoByteWidgetExtension`, `CoByteShareExtension`) matching `ios/XcodeApp/project.yml`.
2. Enable **App Groups** (`group.eat.didyou.cobyte`) on all four App IDs, and **Push Notifications** on the main App ID.
3. Export an **Apple Distribution** certificate as `.p12` and create four **App Store** provisioning profiles (one per target).
4. Create an App Store Connect API Key (`.p8`) with App Manager permissions and store all values in GitHub repository Secrets.

---

## Superseded Legacy Reference: `mobile-shell/` (Capacitor)

Prior to `cobyte-ios-full-cockpit`, CoByte evaluated a thin Capacitor wrapper in `mobile-shell/` bundling `apps/remote/dist` (`dev.cobyte.mobile`, workflows `.github/workflows/mobile-ios-shell.yml` and `.github/workflows/release-mobile-ios.yml`). That approach was superseded because the native SwiftUI + pre-warmed WebCore hybrid architecture in `ios/` delivers 60fps native scrolling, single-handed ergonomics, native ANSI/VT100 PTY terminals, E2EE APNs NSE decryption, and zero-duplication desktop workbench parity without Capacitor runtime overhead. Keep `mobile-shell/` untouched unless performing explicit legacy cleanup.
