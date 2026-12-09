import CryptoKit
import Foundation

/// Persisted shell snapshot cached locally on disk for instant 0-RTT startup rendering.
public struct CachedShellSnapshot: Codable, Equatable, Sendable {
    public let seq: UInt64
    public let approvalVersion: UInt64?
    public let deviceAccess: String?
    public let projects: [RelayProjectItem]
    public let threads: [RelayThreadItem]
    public let availableModels: [RelayAvailableModel]
    public let coordinatorTemplates: [RelayCoordinatorTemplateItem]
    public let hostApprovals: [RelayHostApprovalItem]
    public let updatedAtMs: UInt64

    public init(
        seq: UInt64,
        approvalVersion: UInt64? = nil,
        deviceAccess: String? = nil,
        projects: [RelayProjectItem] = [],
        threads: [RelayThreadItem] = [],
        availableModels: [RelayAvailableModel] = [],
        coordinatorTemplates: [RelayCoordinatorTemplateItem] = [],
        hostApprovals: [RelayHostApprovalItem] = [],
        updatedAtMs: UInt64 = UInt64(max(0, Date().timeIntervalSince1970 * 1000))
    ) {
        self.seq = seq
        self.approvalVersion = approvalVersion
        self.deviceAccess = deviceAccess
        self.projects = projects
        self.threads = threads
        self.availableModels = availableModels
        self.coordinatorTemplates = coordinatorTemplates
        self.hostApprovals = hostApprovals
        self.updatedAtMs = updatedAtMs
    }
}

/// Persisted conversation snapshot cached locally on disk for instant 0-RTT thread opening.
public struct CachedThreadSnapshot: Codable, Equatable, Sendable {
    public let threadId: String
    public let seq: UInt64
    public let approvalVersion: UInt64?
    public let running: Bool
    public let historyCursor: String?
    public let messages: [RelayThreadMessageItem]
    public let turnItems: [RelayTurnItem]?
    public let cards: [RelayPendingCard]
    public let queuedMessages: [RelayQueuedMessageItem]?
    public let hostApprovals: [RelayHostApprovalItem]
    public let childThreads: [RelayThreadItem]
    public let model: RelayModelSummary?
    public let coordinator: RelayCoordinatorSummary?
    public let runtimeMode: String?
    public let updatedAtMs: UInt64

    public init(
        threadId: String,
        seq: UInt64,
        approvalVersion: UInt64? = nil,
        running: Bool = false,
        historyCursor: String? = nil,
        messages: [RelayThreadMessageItem] = [],
        turnItems: [RelayTurnItem]? = nil,
        cards: [RelayPendingCard] = [],
        queuedMessages: [RelayQueuedMessageItem]? = nil,
        hostApprovals: [RelayHostApprovalItem] = [],
        childThreads: [RelayThreadItem] = [],
        model: RelayModelSummary? = nil,
        coordinator: RelayCoordinatorSummary? = nil,
        runtimeMode: String? = nil,
        updatedAtMs: UInt64 = UInt64(max(0, Date().timeIntervalSince1970 * 1000))
    ) {
        self.threadId = threadId
        self.seq = seq
        self.approvalVersion = approvalVersion
        self.running = running
        self.historyCursor = historyCursor
        self.messages = messages
        self.turnItems = turnItems
        self.cards = cards
        self.queuedMessages = queuedMessages
        self.hostApprovals = hostApprovals
        self.childThreads = childThreads
        self.model = model
        self.coordinator = coordinator
        self.runtimeMode = runtimeMode
        self.updatedAtMs = updatedAtMs
    }
}

/// Background actor coordinating debounced atomic disk writes and throttled LRU directory pruning
/// so rapid SSE streaming never stalls the main actor or hammers flash storage.
private actor SnapshotDiskCoordinator {
    private struct PendingShellWrite {
        let url: URL
        let snapshot: CachedShellSnapshot
    }

    private struct PendingThreadWrite {
        let scopeDigest: String
        let url: URL
        let threadsDir: URL
        let snapshot: CachedThreadSnapshot
    }

    private let debounceInterval: TimeInterval
    private let pruneInterval: TimeInterval
    private let pruneWriteThreshold: Int
    private let maxCachedThreads: Int

    private var pendingShells: [String: PendingShellWrite] = [:]
    private var pendingThreads: [String: PendingThreadWrite] = [:]
    private var debounceTask: Task<Void, Never>?
    private var lastPruneByScope: [String: Date] = [:]
    private var newThreadWritesByScope: [String: Int] = [:]
    private var knownThreadFilesByScope: [String: Set<String>] = [:]
    private var completedDiskWrites: Int = 0
    private var completedPruneScans: Int = 0

    init(
        debounceInterval: TimeInterval,
        pruneInterval: TimeInterval,
        pruneWriteThreshold: Int,
        maxCachedThreads: Int
    ) {
        self.debounceInterval = max(0.01, debounceInterval)
        self.pruneInterval = max(1.0, pruneInterval)
        self.pruneWriteThreshold = max(1, pruneWriteThreshold)
        self.maxCachedThreads = maxCachedThreads
    }

    func enqueueShell(scopeDigest: String, url: URL, snapshot: CachedShellSnapshot, immediate: Bool) {
        pendingShells[scopeDigest] = PendingShellWrite(url: url, snapshot: snapshot)
        if immediate {
            flushPendingNow(forcePrune: false)
        } else {
            scheduleDebouncedFlush()
        }
    }

    func enqueueThread(
        scopeDigest: String,
        threadId: String,
        url: URL,
        threadsDir: URL,
        snapshot: CachedThreadSnapshot,
        immediate: Bool
    ) {
        let key = "\(scopeDigest)::\(threadId)"
        pendingThreads[key] = PendingThreadWrite(
            scopeDigest: scopeDigest,
            url: url,
            threadsDir: threadsDir,
            snapshot: snapshot
        )
        if knownThreadFilesByScope[scopeDigest, default: []].insert(threadId).inserted {
            newThreadWritesByScope[scopeDigest, default: 0] += 1
        }
        if immediate {
            flushPendingNow(forcePrune: false)
        } else {
            scheduleDebouncedFlush()
        }
    }

    func flushNow(forcePrune: Bool = false) {
        debounceTask?.cancel()
        debounceTask = nil
        flushPendingNow(forcePrune: forcePrune)
    }

    func removeScope(scopeDigest: String, directory: URL) {
        pendingShells.removeValue(forKey: scopeDigest)
        pendingThreads = pendingThreads.filter { $0.value.scopeDigest != scopeDigest }
        lastPruneByScope.removeValue(forKey: scopeDigest)
        newThreadWritesByScope.removeValue(forKey: scopeDigest)
        knownThreadFilesByScope.removeValue(forKey: scopeDigest)
        try? FileManager.default.removeItem(at: directory)
    }

    func removeAll(rootDirectory: URL) {
        debounceTask?.cancel()
        debounceTask = nil
        pendingShells.removeAll()
        pendingThreads.removeAll()
        lastPruneByScope.removeAll()
        newThreadWritesByScope.removeAll()
        knownThreadFilesByScope.removeAll()
        try? FileManager.default.removeItem(at: rootDirectory)
    }

    func loadShellFromDisk(url: URL) -> CachedShellSnapshot? {
        guard let data = try? Data(contentsOf: url),
              let decoded = try? JSONDecoder().decode(CachedShellSnapshot.self, from: data)
        else {
            return nil
        }
        return decoded
    }

    func loadThreadFromDisk(url: URL, expectedThreadId: String) -> CachedThreadSnapshot? {
        guard let data = try? Data(contentsOf: url),
              let decoded = try? JSONDecoder().decode(CachedThreadSnapshot.self, from: data),
              decoded.threadId == expectedThreadId
        else {
            return nil
        }
        return decoded
    }

    func metrics() -> (diskWrites: Int, pruneScans: Int) {
        (completedDiskWrites, completedPruneScans)
    }

    private func scheduleDebouncedFlush() {
        debounceTask?.cancel()
        let delayNs = UInt64(debounceInterval * 1_000_000_000.0)
        debounceTask = Task { [weak self] in
            do {
                try await Task.sleep(nanoseconds: delayNs)
            } catch {
                return
            }
            await self?.flushPendingNow(forcePrune: false)
        }
    }

    private func flushPendingNow(forcePrune: Bool) {
        let shells = pendingShells
        let threads = pendingThreads
        pendingShells.removeAll(keepingCapacity: true)
        pendingThreads.removeAll(keepingCapacity: true)

        for (_, entry) in shells {
            if LocalSnapshotCache.writeAtomicJSON(entry.snapshot, to: entry.url) {
                completedDiskWrites += 1
            }
        }

        var touchedDirsByScope: [String: URL] = [:]
        for (_, entry) in threads {
            if LocalSnapshotCache.writeAtomicJSON(entry.snapshot, to: entry.url) {
                completedDiskWrites += 1
                touchedDirsByScope[entry.scopeDigest] = entry.threadsDir
            }
        }

        let now = Date()
        for (scopeDigest, threadsDir) in touchedDirsByScope {
            let lastPrune = lastPruneByScope[scopeDigest]
            let newWrites = newThreadWritesByScope[scopeDigest] ?? 0
            let intervalElapsed = lastPrune.map { now.timeIntervalSince($0) >= pruneInterval } ?? false
            let thresholdReached = newWrites >= pruneWriteThreshold
            if forcePrune || intervalElapsed || thresholdReached {
                LocalSnapshotCache.pruneDiskThreadsIfNeeded(in: threadsDir, maxFiles: maxCachedThreads)
                lastPruneByScope[scopeDigest] = now
                newThreadWritesByScope[scopeDigest] = 0
                completedPruneScans += 1
            }
        }
    }
}

/// Thread-safe in-memory LRU + debounced async disk snapshot cache providing instant first-frame
/// conversation list and message history rendering without synchronous streaming disk stalls.
public final class LocalSnapshotCache: @unchecked Sendable {
    public static let shared = LocalSnapshotCache()
    public static let defaultMaxMessagesPerThread = 250
    public static let defaultMaxCachedThreads = 80
    public static let defaultDebounceInterval: TimeInterval = 1.5
    public static let defaultPruneInterval: TimeInterval = 60.0
    public static let defaultPruneWriteThreshold: Int = 16

    private let rootDirectory: URL
    private let maxMessagesPerThread: Int
    private let maxCachedThreads: Int
    private let lock = NSLock()
    private let diskActor: SnapshotDiskCoordinator
    private let syncIOQueue = DispatchQueue(label: "eat.didyou.cobyte.snapshot-cache.sync", qos: .utility)

    private var shellByScope: [String: CachedShellSnapshot] = [:]
    private var threadsByScope: [String: [String: CachedThreadSnapshot]] = [:]

    public init(
        rootDirectory: URL? = nil,
        maxMessagesPerThread: Int = LocalSnapshotCache.defaultMaxMessagesPerThread,
        maxCachedThreads: Int = LocalSnapshotCache.defaultMaxCachedThreads,
        debounceInterval: TimeInterval = LocalSnapshotCache.defaultDebounceInterval,
        pruneInterval: TimeInterval = LocalSnapshotCache.defaultPruneInterval,
        pruneWriteThreshold: Int = LocalSnapshotCache.defaultPruneWriteThreshold
    ) {
        if let rootDirectory {
            self.rootDirectory = rootDirectory
        } else {
            let appSupport = FileManager.default.urls(
                for: .applicationSupportDirectory,
                in: .userDomainMask
            ).first ?? FileManager.default.temporaryDirectory
            self.rootDirectory = appSupport.appendingPathComponent("CoByteSnapshotCache", isDirectory: true)
        }
        let resolvedMessages = max(10, maxMessagesPerThread)
        let resolvedThreads = max(5, maxCachedThreads)
        self.maxMessagesPerThread = resolvedMessages
        self.maxCachedThreads = resolvedThreads
        self.diskActor = SnapshotDiskCoordinator(
            debounceInterval: debounceInterval,
            pruneInterval: pruneInterval,
            pruneWriteThreshold: pruneWriteThreshold,
            maxCachedThreads: resolvedThreads
        )
    }

    // MARK: - Non-Blocking Async & In-Memory APIs (Preferred for Phase 2 UI)

    /// Returns the cached shell snapshot purely from in-memory LRU without touching disk.
    public func loadShellFromMemory(scope: String) -> CachedShellSnapshot? {
        let normalizedScope = Self.digestKey(scope)
        lock.lock()
        defer { lock.unlock() }
        return shellByScope[normalizedScope]
    }

    /// Returns the cached thread snapshot purely from in-memory LRU without touching disk.
    public func loadThreadFromMemory(threadId: String, scope: String) -> CachedThreadSnapshot? {
        guard !threadId.isEmpty else { return nil }
        let normalizedScope = Self.digestKey(scope)
        lock.lock()
        defer { lock.unlock() }
        return threadsByScope[normalizedScope]?[threadId]
    }

    /// Loads the cached shell snapshot asynchronously off the main thread and warms the in-memory cache.
    public func loadShellAsync(scope: String) async -> CachedShellSnapshot? {
        if let memoryHit = loadShellFromMemory(scope: scope) {
            return memoryHit
        }
        let normalizedScope = Self.digestKey(scope)
        let url = shellFileURL(scopeDigest: normalizedScope)
        guard let decoded = await diskActor.loadShellFromDisk(url: url) else {
            return nil
        }
        lock.lock()
        if shellByScope[normalizedScope] == nil {
            shellByScope[normalizedScope] = decoded
        }
        let resolved = shellByScope[normalizedScope]
        lock.unlock()
        return resolved
    }

    /// Loads a cached thread snapshot asynchronously off the main thread and warms the in-memory cache.
    public func loadThreadAsync(threadId: String, scope: String) async -> CachedThreadSnapshot? {
        guard !threadId.isEmpty else { return nil }
        if let memoryHit = loadThreadFromMemory(threadId: threadId, scope: scope) {
            return memoryHit
        }
        let normalizedScope = Self.digestKey(scope)
        let url = threadFileURL(scopeDigest: normalizedScope, threadId: threadId)
        guard let decoded = await diskActor.loadThreadFromDisk(url: url, expectedThreadId: threadId) else {
            return nil
        }
        lock.lock()
        var map = threadsByScope[normalizedScope] ?? [:]
        if map[threadId] == nil {
            map[threadId] = decoded
            threadsByScope[normalizedScope] = map
        }
        let resolved = map[threadId]
        lock.unlock()
        return resolved
    }

    /// Hydrates the shell snapshot for `scope` into memory asynchronously.
    @discardableResult
    public func hydrateAsync(scope: String) async -> CachedShellSnapshot? {
        await loadShellAsync(scope: scope)
    }

    /// Saves a shell snapshot immediately in memory and schedules a debounced (1.5s) atomic disk write.
    public func saveShellAsync(
        _ snapshot: CachedShellSnapshot,
        scope: String,
        immediate: Bool = false
    ) async {
        let normalizedScope = Self.digestKey(scope)
        lock.lock()
        shellByScope[normalizedScope] = snapshot
        lock.unlock()

        let url = shellFileURL(scopeDigest: normalizedScope)
        await diskActor.enqueueShell(
            scopeDigest: normalizedScope,
            url: url,
            snapshot: snapshot,
            immediate: immediate
        )
    }

    /// Saves a thread snapshot immediately in memory and schedules a debounced (1.5s) atomic disk write.
    public func saveThreadAsync(
        _ snapshot: CachedThreadSnapshot,
        scope: String,
        immediate: Bool = false
    ) async {
        guard !snapshot.threadId.isEmpty else { return }
        let normalizedScope = Self.digestKey(scope)
        let bounded = storeBoundedThreadInMemory(snapshot, scopeDigest: normalizedScope)
        let url = threadFileURL(scopeDigest: normalizedScope, threadId: snapshot.threadId)
        let threadsDir = threadsDirectoryURL(scopeDigest: normalizedScope)
        await diskActor.enqueueThread(
            scopeDigest: normalizedScope,
            threadId: snapshot.threadId,
            url: url,
            threadsDir: threadsDir,
            snapshot: bounded,
            immediate: immediate
        )
    }

    /// Immediately flushes all pending debounced shell and thread snapshots to disk (e.g. on backgrounding or turn end).
    public func flushNow(forcePrune: Bool = false) async {
        await diskActor.flushNow(forcePrune: forcePrune)
    }

    /// Asynchronously clears all cached snapshots for a specific scope.
    public func clearAsync(scope: String) async {
        let normalizedScope = Self.digestKey(scope)
        lock.lock()
        shellByScope.removeValue(forKey: normalizedScope)
        threadsByScope.removeValue(forKey: normalizedScope)
        lock.unlock()

        let dir = scopeDirectoryURL(scopeDigest: normalizedScope)
        await diskActor.removeScope(scopeDigest: normalizedScope, directory: dir)
    }

    /// Asynchronously clears all cached snapshots across every scope.
    public func clearAllAsync() async {
        lock.lock()
        shellByScope.removeAll()
        threadsByScope.removeAll()
        lock.unlock()

        await diskActor.removeAll(rootDirectory: rootDirectory)
    }

    /// Diagnostic counters reporting completed disk writes and directory prune scans.
    public func persistenceMetrics() async -> (diskWrites: Int, pruneScans: Int) {
        await diskActor.metrics()
    }

    // MARK: - Backward-Compatible Synchronous APIs (Used by Existing Views & Tests)

    /// Loads the cached shell snapshot from memory or disk.
    public func loadShell(scope: String) -> CachedShellSnapshot? {
        if let hit = loadShellFromMemory(scope: scope) {
            return hit
        }
        let normalizedScope = Self.digestKey(scope)
        let url = shellFileURL(scopeDigest: normalizedScope)
        guard let data = try? Data(contentsOf: url),
              let decoded = try? JSONDecoder().decode(CachedShellSnapshot.self, from: data)
        else {
            return nil
        }

        lock.lock()
        if shellByScope[normalizedScope] == nil {
            shellByScope[normalizedScope] = decoded
        }
        let resolved = shellByScope[normalizedScope]
        lock.unlock()
        return resolved
    }

    /// Saves the latest shell snapshot immediately in memory and schedules a debounced background write
    /// (or flushes synchronously when `flushSynchronously == true`).
    public func saveShell(_ snapshot: CachedShellSnapshot, scope: String, flushSynchronously: Bool = false) {
        let normalizedScope = Self.digestKey(scope)
        lock.lock()
        shellByScope[normalizedScope] = snapshot
        lock.unlock()

        let url = shellFileURL(scopeDigest: normalizedScope)
        if flushSynchronously {
            syncIOQueue.sync {
                _ = Self.writeAtomicJSON(snapshot, to: url)
            }
        } else {
            let actorRef = diskActor
            Task.detached(priority: .utility) {
                await actorRef.enqueueShell(
                    scopeDigest: normalizedScope,
                    url: url,
                    snapshot: snapshot,
                    immediate: false
                )
            }
        }
    }

    /// Loads a cached thread conversation snapshot from memory or disk.
    public func loadThread(threadId: String, scope: String) -> CachedThreadSnapshot? {
        guard !threadId.isEmpty else { return nil }
        if let hit = loadThreadFromMemory(threadId: threadId, scope: scope) {
            return hit
        }
        let normalizedScope = Self.digestKey(scope)
        let url = threadFileURL(scopeDigest: normalizedScope, threadId: threadId)
        guard let data = try? Data(contentsOf: url),
              let decoded = try? JSONDecoder().decode(CachedThreadSnapshot.self, from: data),
              decoded.threadId == threadId
        else {
            return nil
        }

        lock.lock()
        var map = threadsByScope[normalizedScope] ?? [:]
        if map[threadId] == nil {
            map[threadId] = decoded
            threadsByScope[normalizedScope] = map
        }
        let resolved = map[threadId]
        lock.unlock()
        return resolved
    }

    /// Saves a thread snapshot immediately in memory (bounding retained tail messages)
    /// and schedules a debounced background disk write (or flushes synchronously when `flushSynchronously == true`).
    public func saveThread(
        _ snapshot: CachedThreadSnapshot,
        scope: String,
        flushSynchronously: Bool = false
    ) {
        guard !snapshot.threadId.isEmpty else { return }
        let normalizedScope = Self.digestKey(scope)
        let bounded = storeBoundedThreadInMemory(snapshot, scopeDigest: normalizedScope)
        let url = threadFileURL(scopeDigest: normalizedScope, threadId: snapshot.threadId)
        let threadsDir = threadsDirectoryURL(scopeDigest: normalizedScope)

        if flushSynchronously {
            let limit = self.maxCachedThreads
            syncIOQueue.sync {
                _ = Self.writeAtomicJSON(bounded, to: url)
                Self.pruneDiskThreadsIfNeeded(in: threadsDir, maxFiles: limit)
            }
        } else {
            let actorRef = diskActor
            let threadId = snapshot.threadId
            Task.detached(priority: .utility) {
                await actorRef.enqueueThread(
                    scopeDigest: normalizedScope,
                    threadId: threadId,
                    url: url,
                    threadsDir: threadsDir,
                    snapshot: bounded,
                    immediate: false
                )
            }
        }
    }

    /// Clears all cached snapshots for a specific device scope.
    public func clear(scope: String, flushSynchronously: Bool = false) {
        let normalizedScope = Self.digestKey(scope)
        lock.lock()
        shellByScope.removeValue(forKey: normalizedScope)
        threadsByScope.removeValue(forKey: normalizedScope)
        lock.unlock()

        let dir = scopeDirectoryURL(scopeDigest: normalizedScope)
        if flushSynchronously {
            syncIOQueue.sync {
                try? FileManager.default.removeItem(at: dir)
            }
        } else {
            let actorRef = diskActor
            Task.detached(priority: .utility) {
                await actorRef.removeScope(scopeDigest: normalizedScope, directory: dir)
            }
        }
    }

    /// Clears all cached snapshots across every scope (used on unpair or explicit cache reset).
    public func clearAll(flushSynchronously: Bool = false) {
        lock.lock()
        shellByScope.removeAll()
        threadsByScope.removeAll()
        lock.unlock()

        let dir = rootDirectory
        if flushSynchronously {
            syncIOQueue.sync {
                try? FileManager.default.removeItem(at: dir)
            }
        } else {
            let actorRef = diskActor
            Task.detached(priority: .utility) {
                await actorRef.removeAll(rootDirectory: dir)
            }
        }
    }

    // MARK: - Internal Helpers

    private func storeBoundedThreadInMemory(
        _ snapshot: CachedThreadSnapshot,
        scopeDigest: String
    ) -> CachedThreadSnapshot {
        let boundedMessages: [RelayThreadMessageItem]
        if snapshot.messages.count > maxMessagesPerThread {
            boundedMessages = Array(snapshot.messages.suffix(maxMessagesPerThread))
        } else {
            boundedMessages = snapshot.messages
        }
        let bounded = CachedThreadSnapshot(
            threadId: snapshot.threadId,
            seq: snapshot.seq,
            approvalVersion: snapshot.approvalVersion,
            running: snapshot.running,
            historyCursor: snapshot.historyCursor,
            messages: boundedMessages,
            turnItems: snapshot.turnItems,
            cards: snapshot.cards,
            queuedMessages: snapshot.queuedMessages,
            hostApprovals: snapshot.hostApprovals,
            childThreads: snapshot.childThreads,
            model: snapshot.model,
            coordinator: snapshot.coordinator,
            runtimeMode: snapshot.runtimeMode,
            updatedAtMs: snapshot.updatedAtMs
        )

        lock.lock()
        var map = threadsByScope[scopeDigest] ?? [:]
        map[snapshot.threadId] = bounded
        if map.count > maxCachedThreads {
            let sortedKeys = map.values
                .sorted { $0.updatedAtMs < $1.updatedAtMs }
                .prefix(map.count - maxCachedThreads)
                .map(\.threadId)
            for evictedId in sortedKeys where evictedId != snapshot.threadId {
                map.removeValue(forKey: evictedId)
            }
        }
        threadsByScope[scopeDigest] = map
        lock.unlock()
        return bounded
    }

    private func scopeDirectoryURL(scopeDigest: String) -> URL {
        rootDirectory.appendingPathComponent(scopeDigest, isDirectory: true)
    }

    private func shellFileURL(scopeDigest: String) -> URL {
        scopeDirectoryURL(scopeDigest: scopeDigest).appendingPathComponent("shell.json", isDirectory: false)
    }

    private func threadsDirectoryURL(scopeDigest: String) -> URL {
        scopeDirectoryURL(scopeDigest: scopeDigest).appendingPathComponent("threads", isDirectory: true)
    }

    private func threadFileURL(scopeDigest: String, threadId: String) -> URL {
        let fileDigest = Self.digestKey(threadId)
        return threadsDirectoryURL(scopeDigest: scopeDigest)
            .appendingPathComponent("\(fileDigest).json", isDirectory: false)
    }

    private static func digestKey(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let input = trimmed.isEmpty ? "default" : trimmed
        return Data(SHA256.hash(data: Data(input.utf8))).base64URLEncodedString()
    }

    @discardableResult
    internal static func writeAtomicJSON<T: Encodable>(_ value: T, to url: URL) -> Bool {
        let directory = url.deletingLastPathComponent()
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let data = try JSONEncoder().encode(value)
            #if os(iOS)
            try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            #else
            try data.write(to: url, options: [.atomic])
            #endif
            return true
        } catch {
            // Cache persistence is best-effort and never blocks live UI rendering.
            return false
        }
    }

    internal static func pruneDiskThreadsIfNeeded(in directory: URL, maxFiles: Int) {
        guard let urls = try? FileManager.default.contentsOfDirectory(
            at: directory,
            includingPropertiesForKeys: [.contentModificationDateKey],
            options: [.skipsHiddenFiles]
        ), urls.count > maxFiles else {
            return
        }
        let sorted = urls.sorted { lhs, rhs in
            let leftDate = (try? lhs.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            let rightDate = (try? rhs.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            return leftDate < rightDate
        }
        for stale in sorted.prefix(urls.count - maxFiles) {
            try? FileManager.default.removeItem(at: stale)
        }
    }
}
