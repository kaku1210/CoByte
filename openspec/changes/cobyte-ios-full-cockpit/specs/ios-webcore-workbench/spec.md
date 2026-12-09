# iOS Interactive Terminal and Pre-Warmed WebCore Workbench

## Purpose

Specify the native ANSI/VT100 interactive PTY terminal and the pre-warmed sandboxed `WKWebView` workbench hosted in persistent S/M/L sheet detents over an isolated `apps/web` embed build (`ios-embed.html` + `iOSBridgePlatformLayer`), delivering full desktop workbench parity with zero code duplication and zero intrusion into PC desktop builds.

## ADDED Requirements

### Requirement: Native ANSI/VT100 interactive PTY terminal with 2-row 44pt accessory bar

`CoBytePluginUI` SHALL provide a native interactive ANSI/VT100 terminal view bound to `/v1/remote/ws-tunnel` `pty` channels (`pty.open`, `pty.input`, `pty.output`, `pty.resize`, `pty.close`). The terminal MUST render ANSI 256-color/TrueColor attributes and alternate screen buffers, dynamically transmit terminal dimensions on layout/keyboard resize, and present a 2-row `44pt`-per-row virtual accessory bar providing modifier keys (`ESC`, `TAB`, sticky `CTRL`, `ALT`), arrow keys, symbols, and configurable Quick Commands.

#### Scenario: User sends sticky CTRL+C and Quick Command in mobile terminal

- **WHEN** the user opens a host PTY terminal in `CoBytePluginUI`, taps sticky `CTRL` followed by `C` (or taps the `Ctrl+C` Quick Command on the 2-row 44pt accessory bar)
- **THEN** the client encodes `0x03` into an encrypted `pty.input` tunnel frame, clears sticky modifier state, and renders the host terminal's ANSI response in real time

#### Scenario: Keyboard appearance resizes remote PTY columns and rows

- **WHEN** the iOS keyboard opens or the device rotates between portrait and landscape while a PTY session is active
- **THEN** the terminal view recalculates visible columns and rows and sends a debounced `pty.resize` frame so host CLI tools reflow cleanly

### Requirement: Pre-warmed sandboxed WKWebView in S/M/L persistent sheet detents

`CoBytePluginUI` SHALL host a single pre-warmed, sandboxed `WKWebView` using a non-persistent `WKWebsiteDataStore` and custom `cobyte-embed://` `WKURLSchemeHandler` inside a persistent multi-detent sheet supporting **S (110pt Peek)**, **M (45%)**, and **L (95%)** detents. If iOS terminates the web content process under memory pressure, `CoBytePluginUI` MUST automatically reload the embed shell and restore the active workbench route without disturbing the L1 chat stream.

#### Scenario: Opening Unified Git Diff from L2 Thumb Dock renders immediately

- **WHEN** the user taps the Git Diff action in the L2 Thumb Dock after app startup pre-warming has completed
- **THEN** the persistent sheet opens to the configured detent (S/M/L) with the pre-warmed `WKWebView` switching routes over the native bridge in under 150ms without full HTML cold boot

#### Scenario: WebKit process termination recovers cleanly

- **WHEN** iOS triggers `webViewWebContentProcessDidTerminate` while the app is backgrounded or under memory pressure
- **THEN** `CoBytePluginUI` reloads `cobyte-embed://ios-embed.html`, re-attaches `iOSBridgePlatformLayer` to the live `AppConnectionManager` tunnel, and restores the active workbench surface without losing L1 chat state

### Requirement: Isolated apps/web iOS-embed Vite profile and iOSBridgePlatformLayer

`apps/web` SHALL provide an isolated Vite build entry (`apps/web/ios-embed.html`, dedicated embed config, and `apps/web/src/ios-embed/` containing `iOSBridgePlatformLayer`) that routes all RPC calls and event subscriptions exclusively through `window.webkit.messageHandlers.cobyteBridge` into the native E2EE `/v1/remote/ws-tunnel`. This embed profile MUST NOT modify `apps/web/index.html`, desktop `WorkspaceDockShell`, or `apps/desktop` bundle outputs, and MUST strip heavy offline Office/PDF WASM chunks in favor of native iOS `QLPreviewController` Quick Look.

#### Scenario: Desktop web build remains completely unaffected by iOS embed profile

- **WHEN** standard web or desktop production builds run (`apps/web/index.html` and `apps/desktop`)
- **THEN** zero iOS bridge modules are included in desktop bundles and `WorkspaceDockShell` exhibits zero behavioral or layout regressions

#### Scenario: Opening a PDF or Office document triggers native iOS Quick Look

- **WHEN** the user taps a `.pdf`, `.docx`, or `.xlsx` file inside the embedded File Tree or thread attachment list
- **THEN** `iOSBridgePlatformLayer` requests native encrypted download via 64 KB `media.download` and presents Apple's native `QLPreviewController` instead of loading offline Office/PDF WASM inside `WKWebView`

### Requirement: Zero-duplication desktop workbench parity and line-tap @cite

The embedded WebCore workbench SHALL expose Unified Git Diff (with line-tap **@cite** injecting `path:startLine-endLine` back into the native L4 Super Composer), Commit/Push/PR/Review Threads/CI Logs/Issues, File Tree, Remote Browser Preview with `390pt` / `1280pt` viewport toggle, HTML Render, CoByte Control Center, and all 21 Server Settings pages (`/settings/*`) using the existing `apps/web` view modules.

#### Scenario: Tapping diff lines cites them into native Super Composer

- **WHEN** the user selects one or more lines in Unified Git Diff inside the M or L workbench sheet and taps **@cite**
- **THEN** `iOSBridgePlatformLayer` posts a structured citation payload to native `CoByteUI`, inserting `@path:startLine-endLine` into the Super Composer and collapsing the sheet to Peek (S) if requested

#### Scenario: Remote Browser Preview switches between mobile and desktop viewports

- **WHEN** the user opens Remote Browser Preview in the workbench sheet and toggles the viewport control between `390pt` and `1280pt`
- **THEN** the preview updates its target viewport width cleanly while preserving pinch/pan interaction inside the sheet

#### Scenario: All 21 Server Settings pages and Control Center operate through E2EE tunnel

- **WHEN** the user opens Settings or Control Center inside the embedded workbench on a `deviceAccess === "full"` paired device
- **THEN** all 21 `/settings/*` routes and Control Center panels load live host state and submit authorized mutations through `iOSBridgePlatformLayer` over `/v1/remote/ws-tunnel` while respecting host-side `PluginApprovalStore` gating

### Requirement: Edge-swipe-back gesture suppression on horizontal interactive surfaces

Native navigation containers MUST disable iOS interactive edge-swipe-back (`interactivePopGestureRecognizer`) whenever a touch or pan gesture originates inside horizontal `13pt SF Mono` code blocks, Unified Git Diff panes, the native PTY Terminal, or Remote Browser Preview viewports.

#### Scenario: Horizontal pan in code block or Git Diff does not pop navigation stack

- **WHEN** the user drags horizontally from near the left screen edge inside a syntax-highlighted code block, Unified Git Diff, PTY Terminal, or Remote Browser Preview
- **THEN** the content scrolls horizontally without triggering the iOS navigation back-swipe transition
