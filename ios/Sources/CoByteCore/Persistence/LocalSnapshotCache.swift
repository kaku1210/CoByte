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
    public let cards: [RelayPendingCard]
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
        cards: [RelayPendingCard] = [],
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
        self.cards = cards
        self.hostApprovals = hostApprovals
        self.childThreads = childThreads
        self.model = model
        self.coordinator = coordinator
        self.runtimeMode = runtimeMode
        self.updatedAtMs = updatedAtMs
    }
}

/// Thread-safe in-memory + disk snapshot cache providing instant first-frame conversation list and
/// message history rendering while incremental `afterSequence` sync runs in the background.
public final class LocalSnapshotCache: @unchecked Sendable {
    public static let shared = LocalSnapshotCache()
    public static let defaultMaxMessagesPerThread = 250
    public static let defaultMaxCachedThreads = 80

    private let rootDirectory: URL
    private let maxMessagesPerThread: Int
    private let maxCachedThreads: Int
    private let lock = NSLock()
    private let ioQueue = DispatchQueue(label: "eat.didyou.cobyte.snapshot-cache", qos: .utility)

    private var shellByScope: [String: CachedShellSnapshot] = [:]
    private var threadsByScope: [String: [String: CachedThreadSnapshot]] = [:]

    public init(
        rootDirectory: URL? = nil,
        maxMessagesPerThread: Int = LocalSnapshotCache.defaultMaxMessagesPerThread,
        maxCachedThreads: Int = LocalSnapshotCache.defaultMaxCachedThreads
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
        self.maxMessagesPerThread = max(10, maxMessagesPerThread)
        self.maxCachedThreads = max(5, maxCachedThreads)
    }

    /// Loads the cached shell snapshot synchronously from memory or disk.
    public func loadShell(scope: String) -> CachedShellSnapshot? {
        let normalizedScope = Self.digestKey(scope)
        lock.lock()
        if let hit = shellByScope[normalizedScope] {
            lock.unlock()
            return hit
        }
        lock.unlock()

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

    /// Saves the latest shell snapshot immediately in memory and persists it atomically on a background queue.
    public func saveShell(_ snapshot: CachedShellSnapshot, scope: String, flushSynchronously: Bool = false) {
        let normalizedScope = Self.digestKey(scope)
        lock.lock()
        shellByScope[normalizedScope] = snapshot
        lock.unlock()

        let url = shellFileURL(scopeDigest: normalizedScope)
        let writeBlock: @Sendable () -> Void = {
            Self.writeAtomicJSON(snapshot, to: url)
        }
        if flushSynchronously {
            ioQueue.sync(execute: writeBlock)
        } else {
            ioQueue.async(execute: writeBlock)
        }
    }

    /// Loads a cached thread conversation snapshot synchronously from memory or disk.
    public func loadThread(threadId: String, scope: String) -> CachedThreadSnapshot? {
        guard !threadId.isEmpty else { return nil }
        let normalizedScope = Self.digestKey(scope)
        lock.lock()
        if let hit = threadsByScope[normalizedScope]?[threadId] {
            lock.unlock()
            return hit
        }
        lock.unlock()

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

    /// Saves a thread conversation snapshot immediately in memory (bounding retained tail messages)
    /// and persists it atomically on disk.
    public func saveThread(
        _ snapshot: CachedThreadSnapshot,
        scope: String,
        flushSynchronously: Bool = false
    ) {
        guard !snapshot.threadId.isEmpty else { return }
        let normalizedScope = Self.digestKey(scope)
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
            cards: snapshot.cards,
            hostApprovals: snapshot.hostApprovals,
            childThreads: snapshot.childThreads,
            model: snapshot.model,
            coordinator: snapshot.coordinator,
            runtimeMode: snapshot.runtimeMode,
            updatedAtMs: snapshot.updatedAtMs
        )

        lock.lock()
        var map = threadsByScope[normalizedScope] ?? [:]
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
        threadsByScope[normalizedScope] = map
        lock.unlock()

        let url = threadFileURL(scopeDigest: normalizedScope, threadId: snapshot.threadId)
        let threadsDir = threadsDirectoryURL(scopeDigest: normalizedScope)
        let limit = self.maxCachedThreads
        let writeBlock: @Sendable () -> Void = {
            Self.writeAtomicJSON(bounded, to: url)
            Self.pruneDiskThreadsIfNeeded(in: threadsDir, maxFiles: limit)
        }
        if flushSynchronously {
            ioQueue.sync(execute: writeBlock)
        } else {
            ioQueue.async(execute: writeBlock)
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
        let removeBlock: @Sendable () -> Void = {
            try? FileManager.default.removeItem(at: dir)
        }
        if flushSynchronously {
            ioQueue.sync(execute: removeBlock)
        } else {
            ioQueue.async(execute: removeBlock)
        }
    }

    /// Clears all cached snapshots across every scope (used on unpair or explicit cache reset).
    public func clearAll(flushSynchronously: Bool = false) {
        lock.lock()
        shellByScope.removeAll()
        threadsByScope.removeAll()
        lock.unlock()

        let dir = rootDirectory
        let removeBlock: @Sendable () -> Void = {
            try? FileManager.default.removeItem(at: dir)
        }
        if flushSynchronously {
            ioQueue.sync(execute: removeBlock)
        } else {
            ioQueue.async(execute: removeBlock)
        }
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

    private static func writeAtomicJSON<T: Encodable>(_ value: T, to url: URL) {
        let directory = url.deletingLastPathComponent()
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let data = try JSONEncoder().encode(value)
            #if os(iOS)
            try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            #else
            try data.write(to: url, options: [.atomic])
            #endif
        } catch {
            // Cache persistence is best-effort and never blocks live UI rendering.
        }
    }

    private static func pruneDiskThreadsIfNeeded(in directory: URL, maxFiles: Int) {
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
