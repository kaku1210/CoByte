import Foundation

/// Unified offline-first media loader, priority-queued thumbnail/chunk transfer coordinator,
/// and multi-thread background prefetch scheduler for CoByte iOS.
public actor MediaTransferCoordinator {
    public static let shared = MediaTransferCoordinator()

    public static let maxThumbSourceBytes: Int = 16 * 1024 * 1024
    public static let cellularOriginalCapBytes: Int64 = 5 * 1024 * 1024
    public static let wifiHotOriginalCapBytes: Int64 = 20 * 1024 * 1024
    public static let wifiNonHotImageCapBytes: Int64 = 2 * 1024 * 1024
    public static let cellularFreshMessageWindowMs: UInt64 = 2 * 3600 * 1000

    private static let supportedThumbnailMimes: Set<String> = [
        "image/jpeg",
        "image/jpg",
        "image/png",
        "image/webp",
        "image/gif",
        "image/avif",
    ]

    internal static let maxTotalThumbConcurrency = 2
    internal static let maxBackgroundThumbConcurrency = 1
    internal static let maxBackgroundOriginalConcurrency = 1

    internal struct SlotWaiter {
        let id: UUID
        let continuation: CheckedContinuation<Void, Error>
    }

    internal struct TrackedTask {
        let token: UUID
        let task: Task<Void, Never>
    }

    internal let cache: LocalMediaCache
    internal let hotThreadTracker: HotThreadTracker
    internal let snapshotCache: LocalSnapshotCache
    internal let preferences: MediaCachePreferences
    internal let nowMsProvider: @Sendable () -> UInt64
    internal let thumbRetryDelaysNs: [UInt64]
    internal let hotSyncDebounceNs: UInt64

    internal var activeThumbCount = 0
    internal var activeBgThumbCount = 0
    internal var fgThumbWaiters: [SlotWaiter] = []
    internal var bgThumbWaiters: [SlotWaiter] = []

    internal var activeBgOriginalCount = 0
    internal var bgOriginalWaiters: [SlotWaiter] = []
    internal var cancelledWaiterIds: Set<UUID> = []

    internal var inFlightForegroundThumbs: [String: Task<Data, Error>] = [:]
    internal var inFlightBackgroundTasks: [String: TrackedTask] = [:]
    internal var inFlightHotSyncTasks: [String: TrackedTask] = [:]

    public init(
        cache: LocalMediaCache = .shared,
        hotThreadTracker: HotThreadTracker = .shared,
        snapshotCache: LocalSnapshotCache = .shared,
        preferences: MediaCachePreferences = .shared,
        nowMsProvider: @escaping @Sendable () -> UInt64 = { LocalMediaCache.currentNowMs() },
        thumbRetryDelaysNs: [UInt64] = [250_000_000, 600_000_000],
        hotSyncDebounceNs: UInt64 = 2_000_000_000
    ) {
        self.cache = cache
        self.hotThreadTracker = hotThreadTracker
        self.snapshotCache = snapshotCache
        self.preferences = preferences
        self.nowMsProvider = nowMsProvider
        self.thumbRetryDelaysNs = thumbRetryDelaysNs
        self.hotSyncDebounceNs = hotSyncDebounceNs
    }

    /// Returns `true` when the host can generate a raster thumbnail for `item`.
    public static func isSupportedThumbnailItem(_ item: RelayAttachmentItem) -> Bool {
        guard item.sizeBytes > 0, item.sizeBytes <= maxThumbSourceBytes else { return false }
        let normalized = LocalMediaCache.normalizeMimeType(item.mimeType)
        return supportedThumbnailMimes.contains(normalized)
    }

    // MARK: - Unified Offline-First Foreground Loaders

    /// Loads a thumbnail offline-first from `LocalMediaCache`, falling back to `media.thumb` with concurrency cap and busy backoff.
    public func loadThumbnail(
        item: RelayAttachmentItem,
        scope: String,
        threadId: String,
        connector: RelayClientConnector?
    ) async throws -> Data {
        let nowMs = nowMsProvider()
        if let cached = await cache.readData(
            scope: scope,
            attachmentId: item.id,
            kind: .thumbnail,
            nowMs: nowMs
        ) {
            return cached
        }

        guard Self.isSupportedThumbnailItem(item) else {
            if item.sizeBytes > Self.maxThumbSourceBytes {
                throw MediaTransferError.thumbnailTooLarge(sizeBytes: item.sizeBytes)
            }
            throw MediaTransferError.unsupportedThumbnailType(mimeType: item.mimeType)
        }
        guard let connector else {
            throw MediaTransferError.offlineCacheMiss
        }

        let key = "\(LocalMediaCache.digestKey(scope))::thumb::\(item.id)"
        if let existing = inFlightForegroundThumbs[key] {
            return try await existing.value
        }

        let task = Task<Data, Error> { [weak self] in
            guard let self else { throw CancellationError() }
            return try await self.executeForegroundThumbnailFetch(
                item: item,
                scope: scope,
                threadId: threadId,
                connector: connector
            )
        }
        inFlightForegroundThumbs[key] = task
        defer { inFlightForegroundThumbs.removeValue(forKey: key) }
        return try await task.value
    }

    /// Loads an original attachment offline-first from `LocalMediaCache`, falling back to chunked `media.chunk`.
    /// User-initiated loads are never blocked by or charged against the cellular auto-prefetch budget.
    public func loadOriginal(
        item: RelayAttachmentItem,
        scope: String,
        threadId: String,
        messageId: String? = nil,
        connector: RelayClientConnector?,
        onProgress: (@Sendable (Double) -> Void)? = nil
    ) async throws -> (data: Data, lease: MediaCacheFileLease?) {
        let nowMs = nowMsProvider()
        if let lease = await cache.acquireLease(
            scope: scope,
            attachmentId: item.id,
            kind: .original,
            nowMs: nowMs
        ) {
            if let data = try? Data(contentsOf: lease.fileURL) {
                onProgress?(1.0)
                return (data, lease)
            }
            lease.release()
        }
        if let memData = await cache.readMemoryOnlyData(
            scope: scope,
            attachmentId: item.id,
            kind: .original,
            nowMs: nowMs
        ) {
            onProgress?(1.0)
            return (memData, nil)
        }

        guard let connector else {
            throw MediaTransferError.offlineCacheMiss
        }

        let assembled = try await downloadOriginalChunks(
            attachmentId: item.id,
            connector: connector,
            onProgress: onProgress
        )

        let finishNowMs = nowMsProvider()
        let maxBytes = preferences.maxCacheBytes
        let context = hotThreadTracker.evictionContext(
            scope: scope,
            maxCacheBytes: maxBytes,
            nowMs: finishNowMs
        )
        let stored = await cache.store(
            data: assembled,
            scope: scope,
            attachmentId: item.id,
            kind: .original,
            threadId: threadId,
            messageId: messageId,
            fileName: item.name,
            mimeType: item.mimeType,
            reason: .userInitiated,
            evictionContext: context,
            nowMs: finishNowMs
        )

        if stored && maxBytes > 0 {
            let lease = await cache.acquireLease(
                scope: scope,
                attachmentId: item.id,
                kind: .original,
                nowMs: finishNowMs
            )
            return (assembled, lease)
        }
        return (assembled, nil)
    }

    // MARK: - Background Multi-Thread Prefetch Scheduler

    /// Enqueues eligible thumbnails and originals for `messages` according to the active network tier and `HotSet`.
    public func schedulePrefetchForMessages(
        _ messages: [RelayThreadMessageItem],
        threadId: String,
        scope: String,
        connector: RelayClientConnector?,
        networkPath: NetworkPathSnapshot,
        routeMode: TransportRouteMode
    ) {
        guard let connector, !threadId.isEmpty, !messages.isEmpty else { return }
        guard networkPath.isSatisfied else { return }
        let maxCacheBytes = preferences.maxCacheBytes
        guard maxCacheBytes > 0 else { return }

        let nowMs = nowMsProvider()
        let hotIds = Set(hotThreadTracker.hotThreadIds(scope: scope, nowMs: nowMs))
        let foregroundId = hotThreadTracker.foregroundThreadId(scope: scope)
        let isForeground = (threadId == foregroundId)
        let isHot = hotIds.contains(threadId)

        let isLanDirect: Bool
        if case .lanDirect = routeMode {
            isLanDirect = true
        } else {
            isLanDirect = false
        }

        let isCellularOrExpensive = (networkPath.interfaceKind == .cellular || networkPath.isExpensive) && !isLanDirect
        let ceiling = MediaCachePreferences.singleFileCeilingBytes(forMaxCacheBytes: maxCacheBytes)

        let messageWindowCount: Int
        let allowOriginals: Bool
        let originalsImagesOnly: Bool
        let originalSizeCap: Int64
        let requiresCellularBudget: Bool
        let requireRecentMessageOrLatest3: Bool

        if networkPath.isConstrained {
            guard isForeground else { return }
            messageWindowCount = 10
            allowOriginals = false
            originalsImagesOnly = false
            originalSizeCap = 0
            requiresCellularBudget = false
            requireRecentMessageOrLatest3 = false
        } else if isCellularOrExpensive {
            if isHot {
                messageWindowCount = 10
                allowOriginals = true
                originalsImagesOnly = false
                originalSizeCap = min(Self.cellularOriginalCapBytes, ceiling)
                requiresCellularBudget = true
                requireRecentMessageOrLatest3 = true
            } else if isForeground {
                messageWindowCount = 10
                allowOriginals = false
                originalsImagesOnly = false
                originalSizeCap = 0
                requiresCellularBudget = false
                requireRecentMessageOrLatest3 = false
            } else {
                return
            }
        } else {
            if isHot {
                messageWindowCount = 15
                allowOriginals = true
                originalsImagesOnly = false
                originalSizeCap = min(Self.wifiHotOriginalCapBytes, ceiling)
                requiresCellularBudget = false
                requireRecentMessageOrLatest3 = false
            } else if isForeground {
                messageWindowCount = 10
                allowOriginals = true
                originalsImagesOnly = true
                originalSizeCap = min(Self.wifiNonHotImageCapBytes, ceiling)
                requiresCellularBudget = false
                requireRecentMessageOrLatest3 = false
            } else {
                return
            }
        }

        let recentSlice = Array(messages.suffix(messageWindowCount))
        let latestThreeStart = max(0, recentSlice.count - 3)

        for (offsetFromEnd, message) in recentSlice.reversed().enumerated() {
            let forwardIndex = recentSlice.count - 1 - offsetFromEnd
            let attachments = message.attachments ?? []
            guard !attachments.isEmpty else { continue }

            let isWithinLatest3 = forwardIndex >= latestThreeStart
            let isWithin2Hours: Bool = {
                guard let createdAtMs = message.createdAtMs, nowMs >= createdAtMs else { return false }
                return (nowMs - createdAtMs) <= Self.cellularFreshMessageWindowMs
            }()

            for item in attachments {
                if Self.isSupportedThumbnailItem(item) {
                    enqueueBackgroundThumbnail(
                        item: item,
                        threadId: threadId,
                        messageId: message.id,
                        scope: scope,
                        connector: connector
                    )
                }

                guard allowOriginals, originalSizeCap > 0 else { continue }
                let sizeBytes = Int64(item.sizeBytes)
                guard sizeBytes > 0, sizeBytes <= originalSizeCap else { continue }
                if originalsImagesOnly && !LocalMediaCache.normalizeMimeType(item.mimeType).hasPrefix("image/") {
                    continue
                }
                if requireRecentMessageOrLatest3 && !(isWithinLatest3 || isWithin2Hours) {
                    continue
                }

                enqueueBackgroundOriginal(
                    item: item,
                    threadId: threadId,
                    messageId: message.id,
                    scope: scope,
                    connector: connector,
                    requiresCellularBudget: requiresCellularBudget
                )
            }
        }
    }

    /// Triggers a debounced (or immediate on turn completion) incremental `sync.thread` for a non-foreground `HotSet` thread,
    /// saves the merged snapshot, and schedules media prefetching for its latest 10 messages.
    public func scheduleNonForegroundHotThreadSync(
        threadId: String,
        immediate: Bool,
        scope: String,
        connector: RelayClientConnector?,
        networkPath: NetworkPathSnapshot,
        routeMode: TransportRouteMode
    ) {
        guard let connector, !threadId.isEmpty else { return }
        guard networkPath.isSatisfied, !networkPath.isConstrained, preferences.maxCacheBytes > 0 else { return }

        let nowMs = nowMsProvider()
        guard hotThreadTracker.foregroundThreadId(scope: scope) != threadId else { return }
        guard hotThreadTracker.hotThreadIds(scope: scope, nowMs: nowMs).contains(threadId) else { return }

        let key = "\(LocalMediaCache.digestKey(scope))::\(threadId)"
        inFlightHotSyncTasks[key]?.task.cancel()

        let token = UUID()
        let debounceNs = immediate ? 0 : hotSyncDebounceNs
        let task = Task { [weak self] in
            guard let self else { return }
            if debounceNs > 0 {
                do {
                    try await Task.sleep(nanoseconds: debounceNs)
                } catch {
                    await self.clearHotSyncTask(key: key, token: token)
                    return
                }
            }
            if !Task.isCancelled {
                await self.runNonForegroundHotThreadSync(
                    threadId: threadId,
                    scope: scope,
                    connector: connector,
                    networkPath: networkPath,
                    routeMode: routeMode
                )
            }
            await self.clearHotSyncTask(key: key, token: token)
        }
        inFlightHotSyncTasks[key] = TrackedTask(token: token, task: task)
    }

    /// Cancels all queued and in-flight background prefetches and hot-thread sync tasks.
    public func cancelAll() {
        for entry in inFlightBackgroundTasks.values {
            entry.task.cancel()
        }
        inFlightBackgroundTasks.removeAll()
        for entry in inFlightHotSyncTasks.values {
            entry.task.cancel()
        }
        inFlightHotSyncTasks.removeAll()
    }

    /// Awaits completion of all currently scheduled background prefetch and hot-thread sync tasks (deterministic test helper).
    public func waitForIdlePrefetches() async {
        while !inFlightHotSyncTasks.isEmpty || !inFlightBackgroundTasks.isEmpty {
            let syncs = inFlightHotSyncTasks.values.map(\.task)
            for task in syncs {
                await task.value
            }
            let bgTasks = inFlightBackgroundTasks.values.map(\.task)
            for task in bgTasks {
                await task.value
            }
        }
    }
}
