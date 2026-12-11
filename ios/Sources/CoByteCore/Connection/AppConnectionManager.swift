import Combine
import Foundation

/// Single-source-of-truth connection lifecycle state published by `AppConnectionManager`.
public enum AppConnectionStatus: Equatable, Sendable {
    case onlineLan(latencyMs: Int)
    case onlineRelay(latencyMs: Int)
    case reconnecting(attempt: Int)
    case offlineCached
    case backgroundPaused

    public var isOnline: Bool {
        switch self {
        case .onlineLan, .onlineRelay:
            return true
        case .reconnecting, .offlineCached, .backgroundPaused:
            return false
        }
    }

    public var isLanDirect: Bool {
        if case .onlineLan = self {
            return true
        }
        return false
    }

    public var latencyMs: Int? {
        switch self {
        case .onlineLan(let ms), .onlineRelay(let ms):
            return ms
        case .reconnecting, .offlineCached, .backgroundPaused:
            return nil
        }
    }

    public var shortLabel: String {
        switch self {
        case .onlineLan(let ms):
            return L10n.tr("LAN \(ms)ms", zh: "局域网 \(ms)ms")
        case .onlineRelay(let ms):
            return L10n.tr("Relay \(ms)ms", zh: "中继 \(ms)ms")
        case .reconnecting(let attempt):
            return attempt > 0
                ? L10n.tr("Reconnecting (\(attempt))", zh: "正在重连（\(attempt)）")
                : L10n.tr("Connecting...", zh: "正在连接…")
        case .offlineCached:
            return L10n.tr("Offline", zh: "离线")
        case .backgroundPaused:
            return L10n.tr("Paused", zh: "已暂停")
        }
    }
}

/// Authenticated navigation target resolved when tapping a push notification.
public struct PushNotificationNavigationTarget: Equatable, Sendable {
    public let hostId: String?
    public let deviceId: String?
    public let threadId: String?
    public let switchedHost: Bool

    public init(
        hostId: String?,
        deviceId: String?,
        threadId: String?,
        switchedHost: Bool
    ) {
        self.hostId = hostId
        self.deviceId = deviceId
        self.threadId = threadId
        self.switchedHost = switchedHost
    }
}

/// Active multiplexed SSE watch target managed by `AppConnectionManager`.
public enum StreamWatchTarget: Equatable, Hashable, Sendable {
    case none
    case shell
    case thread(String)

    public var wireThreadId: String? {
        switch self {
        case .none:
            return nil
        case .shell:
            return "shell"
        case .thread(let threadId):
            let trimmed = threadId.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }
    }
}

/// Process-wide coordinator serving as the single source of truth for:
/// - In-memory cached multi-host Keychain vault state (eliminating synchronous `SecItemCopyMatching` in SwiftUI `body`),
/// - Single active HTTP/2 SSE watch stream (eliminating dual-SSE storms across stacked navigation views),
/// - `NWPathMonitor` Wi-Fi <-> Cellular interface transitions and automatic LAN Direct <-> Relay handoff,
/// - `suspendForBackground()` / coalesced `resumeFromBackground()`, and
/// - Encrypted `PersistentOutbox` FIFO replay on reconnect.
@MainActor
public final class AppConnectionManager: ObservableObject {
    public static let shared = AppConnectionManager()

    public typealias TransportFactory = @Sendable () -> any RelayTransport
    public typealias LanProbeHandlerFactory = @Sendable (
        _ configuration: RelayClientConfiguration,
        _ session: RemoteSession,
        _ transport: any RelayTransport
    ) -> LanDirectController.ProbeHandler

    // MARK: - Published Observable State

    @Published public private(set) var status: AppConnectionStatus = .offlineCached
    @Published public private(set) var activeHost: VaultHostSummary?
    @Published public private(set) var pairedHosts: [VaultHostSummary] = []
    @Published public private(set) var networkPath: NetworkPathSnapshot
    @Published public private(set) var activeWatchTarget: StreamWatchTarget = .none
    @Published public private(set) var activeRouteMode: TransportRouteMode = .relay
    @Published public private(set) var outboxItems: [PersistentOutboxItem] = []
    @Published public private(set) var isBootstrapped: Bool = false
    @Published public private(set) var lanDirectEnabled: Bool

    // MARK: - Dependencies & Runtime Handles

    public let keychain: SessionKeychain
    public let outbox: PersistentOutbox
    public let snapshotCache: LocalSnapshotCache
    public let mediaCache: LocalMediaCache
    public let hotThreadTracker: HotThreadTracker
    public let mediaTransferCoordinator: MediaTransferCoordinator

    private let pathMonitor: any NetworkPathObserving
    private let transportFactory: TransportFactory
    private let lanProbeHandlerFactory: LanProbeHandlerFactory
    private let resumeCoalesceWindow: TimeInterval

    private var activeRecord: VaultHostRecord?
    private let pendingServerPairs: PendingServerPairs
    private var activeConnector: RelayClientConnector?
    private var activeLanController: LanDirectController?
    private var activeTransport: (any RelayTransport)?

    private var isBackgrounded: Bool = false
    private var isPathMonitorStarted: Bool = false
    private var activeStreamTask: Task<Void, Never>?
    private var streamGeneration: UInt64 = 0
    private var lanProbeTask: Task<TransportRouteMode, Never>?
    private var lanAttemptGeneration: UInt64 = 0
    private var outboxObserverTask: Task<Void, Never>?
    private var resumeTask: Task<Void, Never>?
    private var lastResumeStartedAt: Date?

    private var lastSequenceByTarget: [StreamWatchTarget: UInt64] = [:]
    private var eventSubscribers: [UUID: AsyncStream<RelayStreamEvent>.Continuation] = [:]
    private var statusSubscribers: [UUID: AsyncStream<AppConnectionStatus>.Continuation] = [:]

    public init(
        keychain: SessionKeychain = SessionKeychain(accessibility: SessionKeychain.lockScreenAccessibility),
        outbox: PersistentOutbox = PersistentOutbox(),
        snapshotCache: LocalSnapshotCache = .shared,
        mediaCache: LocalMediaCache = .shared,
        hotThreadTracker: HotThreadTracker = .shared,
        mediaTransferCoordinator: MediaTransferCoordinator = .shared,
        pathMonitor: any NetworkPathObserving = SystemNetworkPathMonitor(),
        transportFactory: @escaping TransportFactory = { URLSessionRelayTransport() },
        lanProbeHandlerFactory: @escaping LanProbeHandlerFactory = { config, session, transport in
            LanDirectController.makeLiveProbeHandler(
                configuration: config,
                session: session,
                transport: transport
            )
        },
        lanDirectEnabled: Bool = true,
        pendingServerPairs: PendingServerPairs = .shared,
        resumeCoalesceWindow: TimeInterval = 0.25
    ) {
        self.keychain = keychain
        self.outbox = outbox
        self.snapshotCache = snapshotCache
        self.mediaCache = mediaCache
        self.hotThreadTracker = hotThreadTracker
        self.mediaTransferCoordinator = mediaTransferCoordinator
        self.pathMonitor = pathMonitor
        self.pendingServerPairs = pendingServerPairs
        self.transportFactory = transportFactory
        self.lanProbeHandlerFactory = lanProbeHandlerFactory
        self.lanDirectEnabled = lanDirectEnabled
        self.resumeCoalesceWindow = max(0.0, resumeCoalesceWindow)
        self.networkPath = pathMonitor.currentSnapshot
    }

    // MARK: - Cached In-Memory Accessors (Zero Keychain I/O in SwiftUI `body`)

    /// Returns the active `RelayClientConnector`, or `nil` when unpaired.
    public var connector: RelayClientConnector? {
        activeConnector
    }

    /// Returns the active `LanDirectController`, or `nil` when unpaired.
    public var lanController: LanDirectController? {
        activeLanController
    }

    /// Returns cached `RelayConnectionMetadata` from memory without touching the Keychain.
    public var cachedConnectionMetadata: RelayConnectionMetadata? {
        activeRecord?.makeConnectionMetadata()
    }

    /// True when the active host uses a direct Cloud Server URL (`routeToken` is empty).
    public var isCloudDirectHost: Bool {
        activeRecord?.routeToken.isEmpty == true
    }

    /// Human-readable transport status badge distinguishing `LAN Direct`, `Cloud`, and `Relay`.
    public var transportStatusLabel: String {
        switch status {
        case .onlineLan(let ms):
            return L10n.tr("LAN Direct \(ms)ms", zh: "局域网直连 \(ms)ms")
        case .onlineRelay(let ms):
            return isCloudDirectHost
                ? L10n.tr("Cloud \(ms)ms", zh: "云端直连 \(ms)ms")
                : L10n.tr("Relay \(ms)ms", zh: "中继连接 \(ms)ms")
        case .reconnecting(let attempt):
            return attempt > 0
                ? L10n.tr("Reconnecting (\(attempt))", zh: "正在重连（\(attempt)）")
                : L10n.tr("Connecting...", zh: "正在连接…")
        case .offlineCached:
            return L10n.tr("Offline", zh: "离线")
        case .backgroundPaused:
            return L10n.tr("Paused", zh: "已暂停")
        }
    }

    /// Returns the snapshot cache scope string for the active host without touching the Keychain.
    public var activeCacheScope: String {
        if let activeHost {
            if let envId = activeHost.environmentId, !envId.isEmpty {
                return "\(activeHost.relayURL.absoluteString)::\(envId)"
            }
            return "\(activeHost.relayURL.absoluteString)::\(activeHost.hostId)"
        }
        return "default"
    }

    /// Returns outbox items filtered for a specific thread from the in-memory published snapshot.
    public func outboxItems(forThreadId threadId: String) -> [PersistentOutboxItem] {
        let hostId = activeHost?.hostId
        return outboxItems.filter { entry in
            entry.threadId == threadId && (hostId == nil || entry.hostId == hostId)
        }
    }

    // MARK: - Subscriptions

    /// Subscribes to decrypted `RelayStreamEvent` frames produced by the single active SSE stream.
    public func subscribeEvents() -> AsyncStream<RelayStreamEvent> {
        let id = UUID()
        let (stream, continuation) = AsyncStream.makeStream(of: RelayStreamEvent.self)
        eventSubscribers[id] = continuation
        continuation.onTermination = { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.eventSubscribers.removeValue(forKey: id)
            }
        }
        return stream
    }

    /// Subscribes to `AppConnectionStatus` transitions.
    public func subscribeStatus() -> AsyncStream<AppConnectionStatus> {
        let id = UUID()
        let (stream, continuation) = AsyncStream.makeStream(of: AppConnectionStatus.self)
        continuation.yield(status)
        statusSubscribers[id] = continuation
        continuation.onTermination = { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.statusSubscribers.removeValue(forKey: id)
            }
        }
        return stream
    }

    // MARK: - Bootstrap & Multi-Host Management

    /// Hydrates the multi-host Keychain vault and encrypted `PersistentOutbox` off the main thread,
    /// starts `NWPathMonitor`, and prepares the active host connector.
    public func bootstrap() async {
        guard !isBootstrapped else { return }

        let keychainRef = self.keychain
        let hydratedVault: (hosts: [VaultHostSummary], active: VaultHostRecord?) = await Task.detached(
            priority: .userInitiated
        ) {
            let hosts = (try? keychainRef.listHosts()) ?? []
            let active = try? keychainRef.loadActiveHost()
            return (hosts, active)
        }.value

        let hydratedOutbox = (try? await outbox.hydrate()) ?? []
        self.pairedHosts = hydratedVault.hosts
        self.outboxItems = hydratedOutbox
        startOutboxObserver()

        if let record = hydratedVault.active {
            await installActiveHostRecord(record)
            _ = await snapshotCache.hydrateAsync(scope: activeCacheScope)
        } else {
            updateStatus(.offlineCached)
        }

        startNetworkPathMonitoring()
        isBootstrapped = true

        if activeConnector != nil, !isBackgrounded, networkPath.isSatisfied {
            await runOnlineHandshakeAndDrain()
        }
    }

    /// Persists a paired host into the multi-host vault, refreshes the in-memory directory,
    /// and optionally switches to it immediately.
    @discardableResult
    public func saveAndActivateHost(
        _ record: VaultHostRecord,
        makeActive: Bool = true
    ) async throws -> VaultHostSummary {
        let keychainRef = self.keychain
        let summary = try await Task.detached(priority: .userInitiated) {
            try keychainRef.saveHost(record, makeActive: makeActive)
        }.value
        await activateSavedHost(record, makeActive: makeActive)
        return summary
    }

    private func activateSavedHost(_ record: VaultHostRecord, makeActive: Bool) async {
        let keychainRef = self.keychain
        let updatedList = await Task.detached(priority: .userInitiated) {
            (try? keychainRef.listHosts()) ?? []
        }.value
        self.pairedHosts = updatedList

        if makeActive || activeHost == nil {
            await installActiveHostRecord(record)
            if !isBackgrounded, networkPath.isSatisfied {
                await runOnlineHandshakeAndDrain()
                restartActiveWatchIfNeeded()
            }
        }
    }

    /// Completes 1-step Cloud Server URL + Pairing Code pairing via `POST /v1/remote/pair`,
    /// saves the E2EE session to Keychain (`routeToken: ""`), enables `LanDirectController` by default,
    /// triggers automatic LAN Direct probing with Cloud fallback, opens the live SSE watch, and fetches initial `sync.shell`.
    @discardableResult
    public func pairWithServerCode(
        serverURL: URL,
        pairingCode: String,
        clientLabel: String? = nil
    ) async throws -> (
        connector: RelayClientConnector,
        result: ServerCodePairResult,
        summary: VaultHostSummary,
        initialShell: RelayShellSnapshotReply?
    ) {
        let attempt = try await pendingServerPairs.prepare(url: serverURL, code: pairingCode)
        let transport = transportFactory()
        let pairedConnector = try RelayClientConnector(
            configuration: RelayClientConfiguration(baseURL: attempt.key.url),
            transport: transport
        )
        let pairResult = try await pairedConnector.exchangeServerCode(attempt, clientLabel: clientLabel)

        let trimmedEnvId = pairResult.environmentId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let hostId: String
        if let trimmedEnvId, !trimmedEnvId.isEmpty {
            hostId = trimmedEnvId
        } else {
            hostId = "host-\(pairResult.deviceId)"
        }
        let trimmedLabel = pairResult.hostLabel?.trimmingCharacters(in: .whitespacesAndNewlines)
        let hostLabel = (trimmedLabel?.isEmpty == false)
            ? trimmedLabel!
            : (serverURL.host ?? L10n.tr("CoByte Host", zh: "CoByte 主机"))

        let record = VaultHostRecord(
            hostId: hostId,
            label: hostLabel,
            environmentId: pairResult.environmentId,
            relayURL: attempt.key.url,
            routeToken: "",
            deviceAccess: pairResult.access,
            session: pairResult.session
        )

        // Interactive pairing succeeds in the foreground; clear any stale background pause
        // left over from app-switching before pairing so handshake, SSE, and outbox drain run.
        isBackgrounded = false
        lanDirectEnabled = true
        startNetworkPathMonitoring()
        let summary = try await pendingServerPairs.finish(attempt, requireLatest: true) { [keychain] in
            try keychain.saveHost(record, makeActive: true)
        }
        await activateSavedHost(record, makeActive: true)

        if activeWatchTarget == .none {
            setWatchTarget(.shell)
        }

        let liveConnector = activeConnector ?? pairedConnector
        let initialShell = try? await liveConnector.fetchShellSnapshot()
        if let seq = initialShell?.seq {
            recordSequence(seq, for: .shell)
        }
        return (liveConnector, pairResult, summary, initialShell)
    }

    /// Switches the active connection to another paired host in the Keychain vault.
    public func switchHost(hostId: String) async throws {
        let previousScope = activeCacheScope
        if case .thread(let previousThreadId) = activeWatchTarget {
            hotThreadTracker.recordThreadLeave(scope: previousScope, threadId: previousThreadId)
        }
        await mediaTransferCoordinator.cancelAll()

        let keychainRef = self.keychain
        let record = try await Task.detached(priority: .userInitiated) {
            try keychainRef.setActiveHost(hostId: hostId)
        }.value
        let updatedList = await Task.detached(priority: .userInitiated) {
            (try? keychainRef.listHosts()) ?? []
        }.value
        self.pairedHosts = updatedList
        await installActiveHostRecord(record)
        _ = await snapshotCache.hydrateAsync(scope: activeCacheScope)
        if case .thread(let currentThreadId) = activeWatchTarget {
            hotThreadTracker.recordThreadEnter(scope: activeCacheScope, threadId: currentThreadId)
        }

        if !isBackgrounded, networkPath.isSatisfied {
            await runOnlineHandshakeAndDrain()
            restartActiveWatchIfNeeded()
        }
    }

    /// Resolves and activates the paired host matching `hostId` or `deviceId` (switching away from
    /// the currently active host when needed). Returns `(summary, switchedHost)`, or `nil` when no paired host matches.
    @discardableResult
    public func activateHostMatching(
        hostId: String?,
        deviceId: String?
    ) async throws -> (host: VaultHostSummary, switchedHost: Bool)? {
        let trimmedHostId = hostId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedDeviceId = deviceId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedHostId = (trimmedHostId?.isEmpty == false) ? trimmedHostId : nil
        let normalizedDeviceId = (trimmedDeviceId?.isEmpty == false) ? trimmedDeviceId : nil

        guard normalizedHostId != nil || normalizedDeviceId != nil else {
            return nil
        }

        if let current = activeHost {
            let hostMatches = normalizedHostId == nil || current.hostId == normalizedHostId
            let deviceMatches = normalizedDeviceId == nil || current.deviceId == normalizedDeviceId
            if hostMatches && deviceMatches {
                return (current, false)
            }
        }

        var resolvedHostId: String?
        if let normalizedHostId {
            if let summary = pairedHosts.first(where: {
                $0.hostId == normalizedHostId
                    && (normalizedDeviceId == nil || $0.deviceId == normalizedDeviceId)
            }) {
                resolvedHostId = summary.hostId
            }
        }
        if resolvedHostId == nil, let normalizedDeviceId {
            if let summary = pairedHosts.first(where: { $0.deviceId == normalizedDeviceId }) {
                resolvedHostId = summary.hostId
            }
        }

        if resolvedHostId == nil {
            let keychainRef = self.keychain
            resolvedHostId = await Task.detached(priority: .userInitiated) {
                if let normalizedHostId,
                   let record = try? keychainRef.loadHost(hostId: normalizedHostId),
                   normalizedDeviceId == nil || record.session.deviceId == normalizedDeviceId
                {
                    return record.hostId
                }
                if let normalizedDeviceId,
                   let record = try? keychainRef.loadHost(forDeviceId: normalizedDeviceId)
                {
                    return record.hostId
                }
                return nil
            }.value
        }

        guard let targetHostId = resolvedHostId else {
            return nil
        }

        if activeHost?.hostId == targetHostId, let current = activeHost {
            return (current, false)
        }

        try await switchHost(hostId: targetHostId)
        guard let activated = activeHost else {
            return nil
        }
        return (activated, true)
    }

    /// Decrypts a tapped push notification against the multi-host vault, activates the matched paired host
    /// if it is not currently active, and returns the resolved navigation target (`hostId`, `deviceId`, `threadId`).
    public func routeNotificationTap(
        userInfo: [AnyHashable: Any],
        fallbackTitle: String? = nil,
        fallbackBody: String? = nil
    ) async throws -> PushNotificationNavigationTarget? {
        guard let authenticated = PushNotificationActionRouter.resolveAuthenticatedHost(
            userInfo: userInfo,
            keychain: keychain
        ) else {
            return nil
        }
        let targetHostId = authenticated.host.hostId.trimmingCharacters(in: .whitespacesAndNewlines)
        let targetDeviceId = authenticated.host.session.deviceId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !targetHostId.isEmpty || !targetDeviceId.isEmpty else {
            return nil
        }

        let activation = try await activateHostMatching(
            hostId: targetHostId.isEmpty ? nil : targetHostId,
            deviceId: targetDeviceId.isEmpty ? nil : targetDeviceId
        )
        guard let activation else {
            return nil
        }

        return PushNotificationNavigationTarget(
            hostId: activation.host.hostId,
            deviceId: activation.host.deviceId,
            threadId: authenticated.decrypted.detail?.threadId,
            switchedHost: activation.switchedHost
        )
    }

    /// Deletes a paired host from the vault, clears its outbox/cache, and transitions to the next host if needed.
    public func removeHost(hostId: String) async throws {
        let wasActive = activeHost?.hostId == hostId
        let keychainRef = self.keychain

        // Resolve all possible cache scopes BEFORE deleting the host from the Keychain.
        var scopesToClear: Set<String> = []
        if let matchedSummary = (activeHost?.hostId == hostId ? activeHost : nil)
            ?? pairedHosts.first(where: { $0.hostId == hostId })
        {
            scopesToClear.insert("\(matchedSummary.relayURL.absoluteString)::\(matchedSummary.hostId)")
            if let envId = matchedSummary.environmentId, !envId.isEmpty {
                scopesToClear.insert("\(matchedSummary.relayURL.absoluteString)::\(envId)")
            }
        }
        let storedRecord: VaultHostRecord? = await Task.detached(priority: .userInitiated) {
            try? keychainRef.loadHost(hostId: hostId)
        }.value
        if let storedRecord {
            scopesToClear.insert("\(storedRecord.relayURL.absoluteString)::\(storedRecord.hostId)")
            if let envId = storedRecord.environmentId, !envId.isEmpty {
                scopesToClear.insert("\(storedRecord.relayURL.absoluteString)::\(envId)")
            }
        }

        if wasActive {
            cancelActiveStream()
            cancelLanProbe()
            await mediaTransferCoordinator.cancelAll()
        }
        try? await outbox.clear(hostId: hostId)
        for scope in scopesToClear {
            await snapshotCache.clearAsync(scope: scope)
            await mediaCache.clearAsync(scope: scope)
            hotThreadTracker.clearScope(scope)
        }
        try await Task.detached(priority: .userInitiated) {
            try keychainRef.deleteHost(hostId: hostId)
        }.value
        let refreshed: (hosts: [VaultHostSummary], active: VaultHostRecord?) = await Task.detached(
            priority: .userInitiated
        ) {
            let hosts = (try? keychainRef.listHosts()) ?? []
            let active = try? keychainRef.loadActiveHost()
            return (hosts, active)
        }.value
        self.pairedHosts = refreshed.hosts

        if wasActive {
            if let nextRecord = refreshed.active {
                await installActiveHostRecord(nextRecord)
                if !isBackgrounded, networkPath.isSatisfied {
                    await runOnlineHandshakeAndDrain()
                    restartActiveWatchIfNeeded()
                }
            } else {
                activeRecord = nil
                activeHost = nil
                activeConnector = nil
                activeLanController = nil
                activeTransport = nil
                activeRouteMode = .relay
                updateStatus(.offlineCached)
            }
        }
    }

    /// Enables or disables automatic LAN Direct probing and routing.
    public func setLanDirectEnabled(_ enabled: Bool) async {
        lanDirectEnabled = enabled
        if let lanController = activeLanController {
            await lanController.setEnabled(enabled)
            activeRouteMode = await lanController.activeRoute()
        }
        if !enabled {
            cancelLanProbe()
            if case .onlineLan(let ms) = status {
                updateStatus(.onlineRelay(latencyMs: ms))
            }
            restartActiveWatchIfNeeded()
        } else if !isBackgrounded, networkPath.supportsLanDirect {
            await probeLanDirectIfEligible()
        }
    }

    // MARK: - Single Active Multiplexed SSE Stream

    /// Transitions the single active SSE stream to `target` (`.shell`, `.thread(id)`, or `.none`).
    /// Any previously open SSE stream is cancelled before the new stream starts, preventing dual-SSE storms.
    public func setWatchTarget(
        _ target: StreamWatchTarget,
        afterSequence: UInt64? = nil
    ) {
        if let afterSequence {
            let current = lastSequenceByTarget[target] ?? 0
            lastSequenceByTarget[target] = max(current, afterSequence)
        }

        if activeWatchTarget == target, activeStreamTask != nil, !isBackgrounded {
            return
        }

        let previousTarget = activeWatchTarget
        activeWatchTarget = target
        if previousTarget != target {
            let scope = activeCacheScope
            if case .thread(let oldThreadId) = previousTarget {
                hotThreadTracker.recordThreadLeave(scope: scope, threadId: oldThreadId)
            }
            if case .thread(let newThreadId) = target {
                hotThreadTracker.recordThreadEnter(scope: scope, threadId: newThreadId)
            }
        }
        cancelActiveStream()

        guard target != .none,
              !isBackgrounded,
              networkPath.isSatisfied,
              activeConnector != nil
        else {
            return
        }
        startSingleWatchStream(for: target)
    }

    /// Updates the known sequence cursor for a watch target (for example after an explicit `sync.shell` or `sync.thread`).
    public func recordSequence(_ seq: UInt64, for target: StreamWatchTarget) {
        let current = lastSequenceByTarget[target] ?? 0
        if seq > current {
            lastSequenceByTarget[target] = seq
        }
    }

    /// Returns the last known sequence cursor for a watch target.
    public func lastSequence(for target: StreamWatchTarget) -> UInt64 {
        lastSequenceByTarget[target] ?? 0
    }

    // MARK: - Persistent Outbox Enqueue & Replay

    /// Persists an idempotent mutation in the encrypted `PersistentOutbox` and immediately drains
    /// if the active host is currently reachable.
    @discardableResult
    public func enqueueCommand(
        threadId: String,
        op: String,
        payload: [String: RelayJSONValue],
        commandId: String = Foundation.UUID().uuidString.lowercased()
    ) async throws -> PersistentOutboxItem {
        guard let hostId = activeHost?.hostId else {
            throw RelayClientConnectorError.notPaired
        }
        let item = try await outbox.enqueue(
            hostId: hostId,
            threadId: threadId,
            op: op,
            payload: payload,
            commandId: commandId
        )
        if !threadId.isEmpty {
            hotThreadTracker.recordUserInteraction(scope: activeCacheScope, threadId: threadId)
        }
        if !isBackgrounded, networkPath.isSatisfied, activeConnector != nil {
            Task { @MainActor [weak self] in
                await self?.drainOutboxForActiveHost()
            }
        }
        return item
    }

    /// Drains all queued `PersistentOutbox` items for the active host in strict FIFO order.
    @discardableResult
    public func drainOutboxForActiveHost() async -> PersistentOutboxDrainSummary? {
        guard let hostId = activeHost?.hostId,
              let connector = activeConnector,
              !isBackgrounded,
              networkPath.isSatisfied
        else {
            return nil
        }
        return await outbox.drain(hostId: hostId, using: connector)
    }

    // MARK: - Foreground / Background Lifecycle

    /// Suspends all SSE streams and probing when the app enters background, flushing cached snapshots and media manifests to disk.
    public func suspendForBackground() async {
        isBackgrounded = true
        if case .thread(let currentThreadId) = activeWatchTarget {
            hotThreadTracker.recordThreadLeave(scope: activeCacheScope, threadId: currentThreadId)
        }
        resumeTask?.cancel()
        resumeTask = nil
        cancelLanProbe()
        cancelActiveStream()
        await mediaTransferCoordinator.cancelAll()
        updateStatus(.backgroundPaused)
        await snapshotCache.flushNow()
        await mediaCache.flushNow()
    }

    /// Coalesced foreground resume: probes connectivity/LAN once, drains `PersistentOutbox`,
    /// and resumes the single active SSE stream from its last seen sequence.
    public func resumeFromBackground() async {
        isBackgrounded = false
        if case .thread(let currentThreadId) = activeWatchTarget {
            hotThreadTracker.recordThreadEnter(scope: activeCacheScope, threadId: currentThreadId)
        }

        if let existing = resumeTask,
           let startedAt = lastResumeStartedAt,
           Date().timeIntervalSince(startedAt) <= resumeCoalesceWindow
        {
            await existing.value
            return
        }

        lastResumeStartedAt = Date()
        let task = Task { @MainActor [weak self] in
            guard let self, !self.isBackgrounded else { return }
            guard self.activeConnector != nil else {
                self.updateStatus(.offlineCached)
                return
            }
            guard self.networkPath.isSatisfied else {
                self.updateStatus(.offlineCached)
                return
            }
            await self.runOnlineHandshakeAndDrain()
            guard !self.isBackgrounded else { return }
            self.restartActiveWatchIfNeeded()
        }
        resumeTask = task
        await task.value
        if resumeTask == task {
            resumeTask = nil
        }
    }

    /// Shuts down path monitoring and active stream tasks (for deterministic cleanup in tests).
    public func shutdown() {
        isPathMonitorStarted = false
        pathMonitor.stop()
        cancelActiveStream()
        cancelLanProbe()
        outboxObserverTask?.cancel()
        outboxObserverTask = nil
        resumeTask?.cancel()
        resumeTask = nil
        let coordinator = mediaTransferCoordinator
        Task { await coordinator.cancelAll() }
    }

    // MARK: - LAN Direct Probing & Network Transitions

    private func cancelLanProbe() {
        lanAttemptGeneration &+= 1
        lanProbeTask?.cancel()
        lanProbeTask = nil
    }

    /// Fetches bounded 60s `lan.candidates` over the active E2EE channel and probes private LAN peers
    /// under a single monotonic 1.5s `ContinuousClock` deadline across fetch + all candidate probes.
    @discardableResult
    public func probeLanDirectIfEligible() async -> TransportRouteMode {
        guard lanDirectEnabled,
              !isBackgrounded,
              networkPath.supportsLanDirect,
              let connector = activeConnector,
              let lanController = activeLanController,
              let record = activeRecord
        else {
            return .relay
        }

        cancelLanProbe()
        let probeSequence = lanAttemptGeneration

        let generation = await lanController.beginUpgradeAttempt(enableIfNeeded: true)
        guard lanAttemptGeneration == probeSequence,
              lanDirectEnabled,
              !isBackgrounded,
              activeLanController === lanController
        else {
            let snapshot = await lanController.currentSnapshot()
            if activeLanController === lanController {
                activeRouteMode = snapshot.route
            }
            return snapshot.route
        }

        let clock = ContinuousClock()
        let deadline = clock.now + LanDirectController.totalFallbackBudget

        let probeTask = Task<TransportRouteMode, Never> {
            do {
                _ = try await LanDirectController.raceAgainstDeadline(deadline: deadline) {
                    let offer = try await connector.fetchLanCandidates()
                    try Task.checkCancellation()
                    guard clock.now < deadline else {
                        throw URLError(.timedOut)
                    }
                    return await lanController.evaluateOffer(
                        offer,
                        expectedSigningKey: record.session.signingKey,
                        generation: generation,
                        deadline: deadline
                    )
                }
                return await lanController.currentSnapshot().route
            } catch is CancellationError {
                return await lanController.fallbackProbeAttemptToRelay(
                    reason: "lan_probe_cancelled",
                    generation: generation
                ).route
            } catch let urlError as URLError where urlError.code == .timedOut {
                return await lanController.fallbackProbeAttemptToRelay(
                    reason: "lan_probe_budget_exceeded",
                    generation: generation
                ).route
            } catch {
                let reason: String
                if Task.isCancelled {
                    reason = "lan_probe_cancelled"
                } else if clock.now >= deadline {
                    reason = "lan_probe_budget_exceeded"
                } else {
                    reason = "lan_candidates_failed"
                }
                return await lanController.fallbackProbeAttemptToRelay(
                    reason: reason,
                    generation: generation
                ).route
            }
        }
        lanProbeTask = probeTask

        _ = await withTaskCancellationHandler {
            await probeTask.value
        } onCancel: {
            probeTask.cancel()
        }

        if lanProbeTask == probeTask {
            lanProbeTask = nil
        }

        guard activeLanController === lanController else {
            return .relay
        }

        let snapshot = await lanController.currentSnapshot()
        guard snapshot.generation == generation,
              lanAttemptGeneration == probeSequence,
              lanDirectEnabled,
              !isBackgrounded
        else {
            // A newer generation owns the controller; preserve its authoritative route.
            activeRouteMode = snapshot.route
            return snapshot.route
        }

        activeRouteMode = snapshot.route
        if case .lanDirect(let origin, _) = snapshot.route {
            let latency = snapshot.latencyMs ?? 2
            updateStatus(.onlineLan(latencyMs: latency))
            let keychainRef = self.keychain
            let hostId = record.hostId
            let nowMs = UInt64(max(0, Date().timeIntervalSince1970 * 1000.0))
            Task.detached(priority: .utility) {
                _ = try? keychainRef.updateHostMetadata(
                    hostId: hostId,
                    lastKnownLanURL: Optional<URL?>(origin),
                    lastConnectedAtMs: nowMs
                )
            }
        }
        return snapshot.route
    }

    private func startNetworkPathMonitoring() {
        guard !isPathMonitorStarted else { return }
        isPathMonitorStarted = true
        pathMonitor.start { [weak self] nextSnapshot in
            Task { @MainActor [weak self] in
                await self?.handleNetworkPathChange(nextSnapshot)
            }
        }
    }

    private func handleNetworkPathChange(_ next: NetworkPathSnapshot) async {
        let previous = networkPath
        networkPath = next

        guard !isBackgrounded else { return }

        if !next.isSatisfied {
            cancelActiveStream()
            cancelLanProbe()
            await mediaTransferCoordinator.cancelAll()
            if let lanController = activeLanController {
                _ = await lanController.resetToRelay(reason: "network_unsatisfied")
                activeRouteMode = .relay
            }
            updateStatus(.offlineCached)
            return
        }

        let interfaceChanged = previous.interfaceKind != next.interfaceKind || !previous.isSatisfied
        guard interfaceChanged else { return }

        // Immediately tear down any stale SSE stream on interface switch (no 60s half-open hang).
        cancelActiveStream()

        if !next.supportsLanDirect, let lanController = activeLanController {
            _ = await lanController.resetToRelay(reason: "network_interface_\(next.interfaceKind.rawValue)")
            activeRouteMode = .relay
        }

        guard activeConnector != nil else { return }
        updateStatus(.reconnecting(attempt: 1))
        await runOnlineHandshakeAndDrain()
        restartActiveWatchIfNeeded()
    }

    // MARK: - Internal Stream & Lifecycle Plumbing

    private func installActiveHostRecord(_ record: VaultHostRecord) async {
        cancelActiveStream()
        cancelLanProbe()
        lastSequenceByTarget.removeAll()

        let transport = transportFactory()
        let config = record.makeConfiguration()
        let probeHandler = lanProbeHandlerFactory(config, record.session, transport)
        let lanController = LanDirectController(probeHandler: probeHandler)
        await lanController.setEnabled(lanDirectEnabled)

        let connector = try? RelayClientConnector(
            configuration: config,
            session: record.session,
            transport: transport,
            lanController: lanController
        )

        self.activeRecord = record
        self.activeHost = record.summary
        self.activeTransport = transport
        self.activeLanController = lanController
        self.activeConnector = connector
        self.activeRouteMode = .relay
    }

    private func runOnlineHandshakeAndDrain() async {
        guard let connector = activeConnector, !isBackgrounded, networkPath.isSatisfied else {
            return
        }

        if lanDirectEnabled && networkPath.supportsLanDirect {
            let lanRoute = await probeLanDirectIfEligible()
            if case .lanDirect = lanRoute {
                _ = await drainOutboxForActiveHost()
                return
            }
        }

        let start = Date()
        do {
            _ = try await connector.heartbeat()
            let latencyMs = max(1, Int((Date().timeIntervalSince(start) * 1000.0).rounded()))
            let route = await activeLanController?.activeRoute() ?? .relay
            activeRouteMode = route
            switch route {
            case .lanDirect:
                updateStatus(.onlineLan(latencyMs: latencyMs))
            case .relay:
                updateStatus(.onlineRelay(latencyMs: latencyMs))
            }
            _ = await drainOutboxForActiveHost()
        } catch is CancellationError {
            return
        } catch {
            if !networkPath.isSatisfied {
                updateStatus(.offlineCached)
            } else {
                updateStatus(.reconnecting(attempt: 1))
            }
        }
    }

    private func restartActiveWatchIfNeeded() {
        guard activeWatchTarget != .none,
              !isBackgrounded,
              networkPath.isSatisfied,
              activeConnector != nil
        else {
            return
        }
        cancelActiveStream()
        startSingleWatchStream(for: activeWatchTarget)
    }

    private func startSingleWatchStream(for target: StreamWatchTarget) {
        guard let wireThreadId = target.wireThreadId,
              let connector = activeConnector
        else {
            return
        }

        streamGeneration &+= 1
        let generation = streamGeneration
        let startCursor = lastSequenceByTarget[target] ?? 0

        activeStreamTask = Task { @MainActor [weak self] in
            var cursor = startCursor
            var attempt = 0

            while !Task.isCancelled {
                guard let self,
                      self.streamGeneration == generation,
                      !self.isBackgrounded,
                      self.networkPath.isSatisfied
                else {
                    return
                }

                do {
                    let stream = try await connector.streamThreadEvents(
                        threadId: wireThreadId,
                        afterSequence: cursor,
                        watch: true,
                        deltaMode: target == .shell ? nil : "incremental",
                        reconnectOnCleanEOF: true
                    )
                    for try await event in stream {
                        if Task.isCancelled || self.streamGeneration != generation || self.isBackgrounded {
                            return
                        }
                        attempt = 0
                        if event.seq > cursor {
                            cursor = event.seq
                            self.recordSequence(event.seq, for: target)
                        }
                        if !self.status.isOnline {
                            let route = await self.activeLanController?.activeRoute() ?? .relay
                            self.activeRouteMode = route
                            if case .lanDirect = route {
                                let ms = await self.activeLanController?.lastLatencyMs() ?? 2
                                self.updateStatus(.onlineLan(latencyMs: ms))
                            } else {
                                self.updateStatus(.onlineRelay(latencyMs: 50))
                            }
                        }
                        self.broadcastStreamEvent(event)
                    }
                } catch is CancellationError {
                    return
                } catch RelayClientConnectorError.cancelled {
                    return
                } catch {
                    if Task.isCancelled || self.streamGeneration != generation || self.isBackgrounded {
                        return
                    }
                    if !self.networkPath.isSatisfied {
                        self.updateStatus(.offlineCached)
                        return
                    }
                    attempt += 1
                    self.updateStatus(.reconnecting(attempt: attempt))
                    let delaySeconds = min(15.0, 0.5 * pow(2.0, Double(min(attempt - 1, 5))))
                    try? await Task.sleep(nanoseconds: UInt64(delaySeconds * 1_000_000_000.0))
                }
            }
        }
    }

    private func cancelActiveStream() {
        streamGeneration &+= 1
        activeStreamTask?.cancel()
        activeStreamTask = nil
    }

    private func startOutboxObserver() {
        outboxObserverTask?.cancel()
        let outboxRef = self.outbox
        outboxObserverTask = Task { @MainActor [weak self] in
            let stream = await outboxRef.subscribeChanges()
            for await items in stream {
                if Task.isCancelled { return }
                self?.outboxItems = items
            }
        }
    }

    private func updateStatus(_ next: AppConnectionStatus) {
        guard status != next else { return }
        status = next
        for continuation in statusSubscribers.values {
            continuation.yield(next)
        }
    }

    private func broadcastStreamEvent(_ event: RelayStreamEvent) {
        for continuation in eventSubscribers.values {
            continuation.yield(event)
        }
    }
}
