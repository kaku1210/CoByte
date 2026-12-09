# iOS Native Four-Layer Cockpit and Core Resilience

## Purpose

Specify the resilient `CoByteCore` networking, storage, and multi-host vault architecture and the four-layer native SwiftUI mobile cockpit (`CoByteUI`) delivering 60fps streaming, zero main-thread I/O jank, QR + FaceID security, full project/worktree/thread/subagent management, and mutually exclusive Super Composer and Pending Decision Tray workflows.

## ADDED Requirements

### Requirement: Singleton AppConnectionManager with HTTP/2 streaming and NWPathMonitor

`CoByteCore` SHALL provide a process-wide actor-isolated `AppConnectionManager` singleton that manages at most one active `/v1/remote/events` SSE stream and at most one `/v1/remote/ws-tunnel` connection per active host session. SSE consumption MUST use HTTP/2 `URLSession.bytes(for:)` with an explicit heartbeat idle watchdog and `NWPathMonitor` path-change handling, completely replacing raw HTTP/1.1 `URLSessionStreamTask` SSE parsing.

#### Scenario: View navigation does not create duplicate SSE connections

- **WHEN** the user rapidly navigates between the Thread list, Message Stream, Subagent thread, and Workbench sheet
- **THEN** `AppConnectionManager` maintains exactly one active `/v1/remote/events` stream for the active host without spawning duplicate SSE connections

#### Scenario: Wi-Fi to cellular transition recovers without 60-second hang

- **WHEN** `NWPathMonitor` reports an interface transition or the HTTP/2 stream breaches the heartbeat idle watchdog
- **THEN** `AppConnectionManager` immediately cancels the stalled task, reconnects with jittered exponential backoff, and resumes from the last acknowledged `seq` without waiting 60 seconds

### Requirement: Wired LanDirectController with pinned host Ed25519 fingerprint and automatic Relay fallback

`AppConnectionManager` SHALL wire `LanDirectController` into active transport selection so `/v1/remote/exchange`, `/v1/remote/events`, and `/v1/remote/ws-tunnel` switch automatically to verified private LAN origins after validating the host's pinned Ed25519 identity / TLS fingerprint within the 60-second candidate window, and fall back to Relay within 5 seconds on failure.

#### Scenario: Same-LAN Wi-Fi host upgrades transparently to LAN direct

- **WHEN** the device joins Wi-Fi on the same LAN as a paired host and `lan.probe` validates the private candidate and pinned host fingerprint
- **THEN** `AppConnectionManager` routes exchange, SSE, and `/v1/remote/ws-tunnel` over the LAN origin using unchanged E2EE directional keys and PoP signatures, and updates the L2 status indicator to LAN Direct

#### Scenario: Fingerprint mismatch or LAN drop falls back to Relay automatically

- **WHEN** a LAN probe fails fingerprint pinning or an active LAN socket disconnects
- **THEN** `LanDirectController` aborts the LAN path and `AppConnectionManager` resumes over Relay within 5 seconds without dropping queued outbox commands or losing `afterSequence`

### Requirement: Multi-host SessionKeychain vault with lossless legacy migration

`SessionKeychain` SHALL support storing, switching, updating, and revoking multiple paired PC hosts in a shared Keychain access group vault (`vault.index` + per-host records) and SHALL transparently migrate legacy single-host `session.current` / `session.current.connection` entries on first load without requiring re-pairing. Keychain reads MUST execute off the main thread.

#### Scenario: Existing Phase 1 user upgrades with legacy session.current

- **WHEN** the upgraded app launches on a device containing legacy `session.current` and `session.current.connection` Keychain items without `vault.index`
- **THEN** `SessionKeychain` migrates the session into the multi-host vault off the main thread, marks it active, and reconnects automatically without prompting for re-pairing

#### Scenario: User switches between two paired hosts

- **WHEN** the user selects a secondary paired host from the L2 host quick-switcher strip
- **THEN** `AppConnectionManager` cleanly tears down the prior host's SSE/WS connections, loads the target host's E2EE credentials from the vault, renders its cached shell snapshot, and connects to the target host

### Requirement: Encrypted disk PersistentOutbox and debounced background LocalSnapshotCache

`CoByteCore` SHALL persist pending mutating commands in an AES-256-GCM encrypted disk `PersistentOutbox` with stable `requestId` idempotent replay across app restarts and transport failovers. `LocalSnapshotCache` SHALL coalesce snapshot writes with debounced atomic persistence on a background utility actor and MUST NOT perform synchronous Keychain or disk I/O on the main thread.

#### Scenario: App terminates while user message is queued offline

- **WHEN** the user sends a prompt while offline, the iOS process is terminated, and the user relaunches once connectivity returns
- **THEN** `PersistentOutbox` decrypts the queued command on a background actor and replays it with the original `requestId` until acknowledged (`🕒 → ✓ → ✓✓`) without creating duplicate messages on the host

#### Scenario: High-frequency streaming tokens do not thrash disk or block UI frames

- **WHEN** the active thread receives 30+ `text.delta` SSE events per second
- **THEN** `LocalSnapshotCache` coalesces disk serialization behind a background debounce window and writes atomically off the main thread, maintaining smooth 60fps scrolling with zero 35ms UI stalls

### Requirement: L1 full-width block-frozen message stream and scroll physics

`CoByteUI` SHALL render L1 conversations as a full-width stream with `16pt` horizontal margins, block-frozen immutable render nodes for completed content, GFM Markdown, `13pt SF Mono` syntax-highlighted horizontally scrollable code blocks with **Copy** and **@cite** actions, aggregated collapsible read-only Tool Call groups, and collapsible Reasoning blocks. Auto-scroll pinning (`isPinnedToBottom`) MUST engage within `<80pt` of the bottom, disengage on upward user scroll to show a floating **Jump to live** pill, and preserve top visual anchor position when paginating older history.

#### Scenario: Streaming updates only re-layout the active tail block

- **WHEN** new `text.delta` tokens arrive on a thread containing prior Markdown paragraphs, code blocks, and collapsed tool groups
- **THEN** completed blocks remain frozen without re-parsing, `13pt SF Mono` code blocks remain horizontally scrollable with **Copy** and **@cite**, and the stream auto-scrolls only if `isPinnedToBottom` is within `80pt` of the bottom

#### Scenario: User scrolls up during streaming and taps Jump to live

- **WHEN** the user scrolls more than `80pt` above the bottom while the agent is streaming
- **THEN** auto-scroll disengages immediately, a floating **Jump to live** pill appears, and tapping the pill smoothly scrolls back to the bottom and re-engages pinning

#### Scenario: Loading older history preserves viewport anchor

- **WHEN** the user reaches the top of the loaded message window and triggers `historyCursor` pagination
- **THEN** older messages prepend cleanly while keeping the previously visible topmost message anchored at the same vertical offset

### Requirement: L2 62pt Thumb Dock, 8pt quick-switcher strip, QR pairing, FaceID, and Project/Worktree/Thread tree

`CoByteUI` SHALL provide a `62pt` bottom Thumb Dock paired with an `8pt` connection/host/project/worktree quick-switcher strip, native `AVFoundation` QR camera pairing with 6-digit SAS verification, optional FaceID/TouchID biometric gate (with passcode fallback), and a full Project → Worktree → Thread hierarchy supporting fuzzy search, pin, archive, snooze, swipe gestures, and parent–child Subagents stack navigation.

#### Scenario: User pairs a new host via QR scanner and enables FaceID

- **WHEN** the user scans a host pairing QR code, confirms the 6-digit SAS matches the PC host, and enables FaceID protection
- **THEN** the host is stored in the multi-host vault and subsequent cold launches or sensitive secret actions require FaceID/passcode verification before revealing session contents

#### Scenario: User navigates nested Subagents from parent thread

- **WHEN** a parent coordinator thread spawns child subagent threads
- **THEN** the thread tree and L1 header display the parent–child Subagents stack with live running states, allowing one-tap drill-down and return without losing the parent thread's scroll position

### Requirement: Mutually exclusive Super Composer and Pending Decision Tray

`CoByteUI` SHALL enforce strict mutual exclusion between the Super Composer keyboard and the Pending Decision Tray: opening the software keyboard MUST collapse any expanded Decision Tray into a single compact top countdown bar, and tapping that bar MUST dismiss the keyboard and re-expand the tray. The Decision Tray MUST support full `approval` cards with diff preview, single/multi-select `ask_question` cards, masked `request_secret` cards (zero plaintext persistence), and 10-minute TTL host approvals. The Super Composer MUST support native voice dictation, `/slash` and `@file` menus, encrypted attachments, a queue steer/reorder/cancel half-sheet, and graded Haptics.

#### Scenario: Keyboard presentation collapses Pending Decision Tray to countdown bar

- **WHEN** a pending `approval` or 10-minute TTL host approval card is expanded and the user focuses the Super Composer text field to open the keyboard
- **THEN** the Decision Tray smoothly collapses into a single compact countdown bar displaying the pending count and nearest TTL, leaving unobstructed space for typing; tapping the bar dismisses the keyboard and expands the full Decision Tray

#### Scenario: Masked request_secret submits without plaintext persistence

- **WHEN** an agent triggers a `request_secret` card and the user enters a value into the masked `SecureField` and submits
- **THEN** `CoByteCore` transmits the secret directly over the E2EE channel without writing the plaintext value to `LocalSnapshotCache`, logs, clipboard, or unencrypted disk storage

#### Scenario: User steers or reorders queued turns via half-sheet

- **WHEN** multiple follow-up messages are queued on an active thread and the user opens the queue badge in the Super Composer
- **THEN** a half-sheet lists queued turns in execution order with controls to promote to steer, reorder, edit, or cancel, firing graded haptic feedback on confirmation
