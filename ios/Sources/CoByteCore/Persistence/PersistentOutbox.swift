import CryptoKit
import Foundation

/// Delivery lifecycle state of an item persisted in `PersistentOutbox`.
public enum OutboxItemStatus: Codable, Equatable, Hashable, Sendable {
    case queued
    case sending
    case sent
    case failed(reason: String)

    /// Compact UI status symbol matching mobile optimistic message bubbles (`🕒 / ↻ / ✓ / ⚠`).
    public var badgeSymbol: String {
        switch self {
        case .queued:
            return "🕒"
        case .sending:
            return "↻"
        case .sent:
            return "✓"
        case .failed:
            return "⚠"
        }
    }

    public var localizedLabel: String {
        switch self {
        case .queued:
            return L10n.tr("Queued", zh: "排队中")
        case .sending:
            return L10n.tr("Sending…", zh: "发送中…")
        case .sent:
            return L10n.tr("Sent", zh: "已发送")
        case .failed:
            return L10n.tr("Failed", zh: "发送失败")
        }
    }

    public var isTerminalFailure: Bool {
        if case .failed = self {
            return true
        }
        return false
    }
}

/// Errors raised by `PersistentOutbox`.
public enum PersistentOutboxError: Swift.Error, Equatable, Sendable, CoByteLocalizableError {
    case invalidCommandId(String)
    case secretOperationNotPersistable
    case outboxFull(limit: Int)
    case invalidEncryptedStore
    case keyGenerationFailed

    public func errorDescription(in locale: ResolvedAppLocale) -> String {
        switch self {
        case .invalidCommandId(let value):
            return L10n.tr(
                "Outbox commandId must be a valid UUIDv4: \(value)",
                zh: "发件箱命令 ID 必须是有效的 UUIDv4：\(value)",
                locale: locale
            )
        case .secretOperationNotPersistable:
            return L10n.tr(
                "Secret submissions cannot be persisted to the disk outbox.",
                zh: "敏感凭据提交不能持久化到本地发件箱。",
                locale: locale
            )
        case .outboxFull(let limit):
            return L10n.tr(
                "Persistent outbox reached its \(limit)-entry limit.",
                zh: "离线发件箱已达到 \(limit) 条上限。",
                locale: locale
            )
        case .invalidEncryptedStore:
            return L10n.tr(
                "Encrypted persistent outbox file is corrupted or unreadable.",
                zh: "加密的离线发件箱文件已损坏或无法读取。",
                locale: locale
            )
        case .keyGenerationFailed:
            return L10n.tr(
                "Failed to load or create the Keychain outbox encryption key.",
                zh: "加载或创建钥匙串发件箱加密密钥失败。",
                locale: locale
            )
        }
    }
}

/// Single queued outbound mutation persisted encrypted on disk for offline resilience & idempotent replay.
public struct PersistentOutboxItem: Codable, Equatable, Sendable, Identifiable {
    public let commandId: String
    public let hostId: String
    public let threadId: String
    public let op: String
    public let payload: [String: RelayJSONValue]
    public let createdAtMs: UInt64
    public var status: OutboxItemStatus
    public var retryCount: Int
    public var updatedAtMs: UInt64

    public var id: String { commandId }

    public init(
        commandId: String = Foundation.UUID().uuidString.lowercased(),
        hostId: String,
        threadId: String,
        op: String,
        payload: [String: RelayJSONValue],
        createdAtMs: UInt64 = UInt64(max(0, Date().timeIntervalSince1970 * 1000.0)),
        status: OutboxItemStatus = .queued,
        retryCount: Int = 0,
        updatedAtMs: UInt64? = nil
    ) {
        self.commandId = commandId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        self.hostId = hostId
        self.threadId = threadId
        self.op = op
        self.payload = payload
        self.createdAtMs = createdAtMs
        self.status = status
        self.retryCount = retryCount
        self.updatedAtMs = updatedAtMs ?? createdAtMs
    }
}

/// Result summary returned after draining queued items for a host.
public struct PersistentOutboxDrainSummary: Equatable, Sendable {
    public let sentCount: Int
    public let failedCount: Int
    public let remainingQueuedCount: Int

    public init(sentCount: Int, failedCount: Int, remainingQueuedCount: Int) {
        self.sentCount = sentCount
        self.failedCount = failedCount
        self.remainingQueuedCount = remainingQueuedCount
    }
}

/// Actor-isolated, AES-256-GCM disk-persisted outbound mutation outbox.
/// Survives app termination and offline intervals, replaying queued commands strictly in FIFO order
/// with idempotent `commandId` deduplication once connectivity returns.
public actor PersistentOutbox {
    public static let defaultKeychainService = "com.cobyte.ios.outbox-key"
    public static let defaultKeychainAccount = "outbox.aes256.key"
    public static let defaultMaxEntries = 200
    public static let defaultMaxRetries = 5

    private static let fileMagic = Data("CBOX1".utf8)
    private static let storeAAD = Data("cobyte.outbox.v1".utf8)
    private static let storeVersion = 1

    private struct StoredOutboxDocument: Codable {
        let version: Int
        let items: [PersistentOutboxItem]
    }

    public typealias CommandExecutor = @Sendable (PersistentOutboxItem) async throws -> Void

    private let storageURL: URL
    private let keychainStorage: any KeychainStorage
    private let keychainService: String
    private let keychainAccount: String
    private let maxEntries: Int
    private let maxRetries: Int
    private let nowMs: @Sendable () -> UInt64

    private var cachedKey: SymmetricKey?
    private var items: [PersistentOutboxItem] = []
    private var isHydrated = false
    private var isDrainingHosts: Set<String> = []
    private var observers: [UUID: AsyncStream<[PersistentOutboxItem]>.Continuation] = [:]

    public init(
        storageURL: URL? = nil,
        keychainStorage: any KeychainStorage = SecurityKeychainStorage(),
        keychainService: String = PersistentOutbox.defaultKeychainService,
        keychainAccount: String = PersistentOutbox.defaultKeychainAccount,
        appGroupIdentifier: String? = PushNotificationPreferences.defaultAppGroupIdentifier,
        maxEntries: Int = PersistentOutbox.defaultMaxEntries,
        maxRetries: Int = PersistentOutbox.defaultMaxRetries,
        nowMs: @escaping @Sendable () -> UInt64 = {
            UInt64(max(0, Date().timeIntervalSince1970 * 1000.0))
        }
    ) {
        if let storageURL {
            self.storageURL = storageURL
        } else {
            let baseDir: URL
            if let group = appGroupIdentifier,
               !group.isEmpty,
               let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
            {
                baseDir = container.appendingPathComponent("CoByteOutbox", isDirectory: true)
            } else {
                let appSupport = FileManager.default.urls(
                    for: .applicationSupportDirectory,
                    in: .userDomainMask
                ).first ?? FileManager.default.temporaryDirectory
                baseDir = appSupport.appendingPathComponent("CoByteOutbox", isDirectory: true)
            }
            self.storageURL = baseDir.appendingPathComponent("outbox.enc", isDirectory: false)
        }
        self.keychainStorage = keychainStorage
        self.keychainService = keychainService
        self.keychainAccount = keychainAccount
        self.maxEntries = max(10, maxEntries)
        self.maxRetries = max(1, maxRetries)
        self.nowMs = nowMs
    }

    // MARK: - Hydration & Observation

    /// Loads and decrypts persisted outbox items from disk, resetting any crash-interrupted `.sending` entries to `.queued`.
    @discardableResult
    public func hydrate() throws -> [PersistentOutboxItem] {
        guard !isHydrated else { return items }
        isHydrated = true

        guard FileManager.default.fileExists(atPath: storageURL.path) else {
            items = []
            return items
        }

        let rawFile = try Data(contentsOf: storageURL)
        guard rawFile.count > Self.fileMagic.count,
              rawFile.prefix(Self.fileMagic.count) == Self.fileMagic
        else {
            throw PersistentOutboxError.invalidEncryptedStore
        }

        let key = try loadOrCreateStorageKey()
        let ciphertext = Data(rawFile.dropFirst(Self.fileMagic.count))
        let plaintext: Data
        do {
            plaintext = try Envelope.decrypt(ciphertext, using: key, authenticating: Self.storeAAD)
        } catch {
            throw PersistentOutboxError.invalidEncryptedStore
        }

        let document: StoredOutboxDocument
        do {
            document = try JSONDecoder().decode(StoredOutboxDocument.self, from: plaintext)
        } catch {
            throw PersistentOutboxError.invalidEncryptedStore
        }
        guard document.version == Self.storeVersion else {
            throw PersistentOutboxError.invalidEncryptedStore
        }

        var recovered = false
        let timestamp = nowMs()
        items = document.items.map { entry in
            var copy = entry
            if copy.status == .sending {
                copy.status = .queued
                copy.updatedAtMs = timestamp
                recovered = true
            }
            return copy
        }
        if recovered {
            try persistToDisk()
        }
        broadcastChanges()
        return items
    }

    /// Subscribes to live outbox snapshots whenever items are enqueued, drained, retried, or discarded.
    public func subscribeChanges() -> AsyncStream<[PersistentOutboxItem]> {
        let id = UUID()
        let (stream, continuation) = AsyncStream.makeStream(of: [PersistentOutboxItem].self)
        continuation.yield(items)
        observers[id] = continuation
        continuation.onTermination = { [weak self] _ in
            Task { await self?.removeObserver(id) }
        }
        return stream
    }

    // MARK: - Enqueue, Query, Retry & Discard

    /// Enqueues an idempotent outbound mutation and encrypts it to disk immediately.
    /// Duplicate `commandId` calls return the existing item without creating a duplicate.
    @discardableResult
    public func enqueue(
        hostId: String,
        threadId: String,
        op: String,
        payload: [String: RelayJSONValue],
        commandId: String = Foundation.UUID().uuidString.lowercased(),
        createdAtMs: UInt64? = nil
    ) throws -> PersistentOutboxItem {
        if !isHydrated {
            try hydrate()
        }
        if op == "secret.respond" {
            throw PersistentOutboxError.secretOperationNotPersistable
        }
        let normalizedId = commandId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard RelayClientConnector.isValidUUIDv4(normalizedId) else {
            throw PersistentOutboxError.invalidCommandId(commandId)
        }
        if let existing = items.first(where: { $0.commandId == normalizedId }) {
            return existing
        }

        // Evict oldest `.sent` entries first if at capacity.
        while items.count >= maxEntries {
            if let sentIdx = items.firstIndex(where: { $0.status == .sent }) {
                items.remove(at: sentIdx)
            } else {
                throw PersistentOutboxError.outboxFull(limit: maxEntries)
            }
        }

        let ts = createdAtMs ?? nowMs()
        let item = PersistentOutboxItem(
            commandId: normalizedId,
            hostId: hostId,
            threadId: threadId,
            op: op,
            payload: payload,
            createdAtMs: ts,
            status: .queued,
            retryCount: 0,
            updatedAtMs: ts
        )
        items.append(item)
        try persistToDisk()
        broadcastChanges()
        return item
    }

    /// Returns all outbox items for a given thread (optionally filtered by host), ordered oldest-first.
    public func items(forThreadId threadId: String, hostId: String? = nil) -> [PersistentOutboxItem] {
        items.filter { entry in
            entry.threadId == threadId && (hostId == nil || entry.hostId == hostId)
        }
    }

    /// Returns all `.queued` items for a host in strict FIFO order.
    public func pendingItems(forHostId hostId: String) -> [PersistentOutboxItem] {
        items.filter { $0.hostId == hostId && $0.status == .queued }
    }

    /// Returns a snapshot of every item currently in the outbox.
    public func allItems() -> [PersistentOutboxItem] {
        items
    }

    /// Resets a `.failed` item back to `.queued` so it will be replayed on the next drain.
    @discardableResult
    public func retry(commandId: String) throws -> Bool {
        if !isHydrated {
            try hydrate()
        }
        let normalized = commandId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard let idx = items.firstIndex(where: { $0.commandId == normalized }) else {
            return false
        }
        guard items[idx].status.isTerminalFailure else {
            return false
        }
        items[idx].status = .queued
        items[idx].retryCount = 0
        items[idx].updatedAtMs = nowMs()
        try persistToDisk()
        broadcastChanges()
        return true
    }

    /// Removes a specific item (failed or queued) from the outbox and persists the change.
    @discardableResult
    public func discard(commandId: String) throws -> Bool {
        if !isHydrated {
            try hydrate()
        }
        let normalized = commandId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let previousCount = items.count
        items.removeAll { $0.commandId == normalized }
        guard items.count != previousCount else { return false }
        try persistToDisk()
        broadcastChanges()
        return true
    }

    /// Removes acknowledged `.sent` items older than `olderThanMs` (or all `.sent` items if `olderThanMs == nil`).
    public func pruneSent(olderThanMs: UInt64? = nil) throws {
        if !isHydrated {
            try hydrate()
        }
        let previousCount = items.count
        items.removeAll { item in
            guard item.status == .sent else { return false }
            if let cutoff = olderThanMs {
                return item.updatedAtMs <= cutoff
            }
            return true
        }
        if items.count != previousCount {
            try persistToDisk()
            broadcastChanges()
        }
    }

    /// Clears all outbox items for a specific host (e.g. when unpairing that host).
    public func clear(hostId: String) throws {
        if !isHydrated {
            try hydrate()
        }
        let previousCount = items.count
        items.removeAll { $0.hostId == hostId }
        if items.count != previousCount {
            try persistToDisk()
            broadcastChanges()
        }
    }

    /// Clears every entry in the outbox and deletes the encrypted disk file.
    public func clearAll() throws {
        items.removeAll()
        isHydrated = true
        if FileManager.default.fileExists(atPath: storageURL.path) {
            try? FileManager.default.removeItem(at: storageURL)
        }
        broadcastChanges()
    }

    // MARK: - FIFO Drain

    /// Drains `.queued` items for `hostId` in strict FIFO order using a `RelayClientConnector`.
    @discardableResult
    public func drain(
        hostId: String,
        using connector: RelayClientConnector
    ) async -> PersistentOutboxDrainSummary {
        await drain(hostId: hostId) { item in
            _ = try await connector.sendCommand(
                op: item.op,
                params: item.payload,
                commandId: item.commandId
            )
        }
    }

    /// Drains `.queued` items for `hostId` in strict FIFO order via a custom executor.
    @discardableResult
    public func drain(
        hostId: String,
        executor: @escaping CommandExecutor
    ) async -> PersistentOutboxDrainSummary {
        if !isHydrated {
            _ = try? hydrate()
        }
        guard !isDrainingHosts.contains(hostId) else {
            return PersistentOutboxDrainSummary(
                sentCount: 0,
                failedCount: 0,
                remainingQueuedCount: pendingItems(forHostId: hostId).count
            )
        }
        isDrainingHosts.insert(hostId)
        defer { isDrainingHosts.remove(hostId) }

        var sentCount = 0
        var failedCount = 0

        while !Task.isCancelled {
            guard let nextIndex = items.firstIndex(where: { $0.hostId == hostId && $0.status == .queued }) else {
                break
            }

            items[nextIndex].status = .sending
            items[nextIndex].updatedAtMs = nowMs()
            let currentItem = items[nextIndex]
            try? persistToDisk()
            broadcastChanges()

            do {
                try await executor(currentItem)
                if let idx = items.firstIndex(where: { $0.commandId == currentItem.commandId }) {
                    items[idx].status = .sent
                    items[idx].updatedAtMs = nowMs()
                    try? persistToDisk()
                    broadcastChanges()
                }
                sentCount += 1
            } catch is CancellationError {
                if let idx = items.firstIndex(where: { $0.commandId == currentItem.commandId }) {
                    items[idx].status = .queued
                    items[idx].updatedAtMs = nowMs()
                    try? persistToDisk()
                    broadcastChanges()
                }
                break
            } catch {
                let retryable = Self.isRetryableError(error)
                if let idx = items.firstIndex(where: { $0.commandId == currentItem.commandId }) {
                    items[idx].retryCount += 1
                    items[idx].updatedAtMs = nowMs()
                    if retryable && items[idx].retryCount < maxRetries {
                        items[idx].status = .queued
                        try? persistToDisk()
                        broadcastChanges()
                        // Stop draining this host until connectivity recovers to preserve FIFO order.
                        break
                    } else {
                        items[idx].status = .failed(reason: error.localizedDescription)
                        try? persistToDisk()
                        broadcastChanges()
                        failedCount += 1
                    }
                }
            }
        }

        return PersistentOutboxDrainSummary(
            sentCount: sentCount,
            failedCount: failedCount,
            remainingQueuedCount: pendingItems(forHostId: hostId).count
        )
    }

    // MARK: - Internal Helpers

    private func removeObserver(_ id: UUID) {
        observers.removeValue(forKey: id)
    }

    private func broadcastChanges() {
        let snapshot = items
        for continuation in observers.values {
            continuation.yield(snapshot)
        }
    }

    private func loadOrCreateStorageKey() throws -> SymmetricKey {
        if let cachedKey {
            return cachedKey
        }
        if let existing = try keychainStorage.load(service: keychainService, account: keychainAccount),
           existing.count == KeyDerivation.aes256KeyByteCount
        {
            let key = SymmetricKey(data: existing)
            cachedKey = key
            return key
        }
        let generated = SymmetricKey(size: .bits256)
        let rawBytes = generated.withUnsafeBytes { Data($0) }
        do {
            try keychainStorage.save(
                data: rawBytes,
                service: keychainService,
                account: keychainAccount,
                accessible: SessionKeychain.lockScreenAccessibility
            )
        } catch {
            throw PersistentOutboxError.keyGenerationFailed
        }
        cachedKey = generated
        return generated
    }

    private func persistToDisk() throws {
        let key = try loadOrCreateStorageKey()
        let document = StoredOutboxDocument(version: Self.storeVersion, items: items)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let plaintext = try encoder.encode(document)
        let encrypted = try Envelope.encrypt(plaintext, using: key, authenticating: Self.storeAAD)
        var blob = Data()
        blob.reserveCapacity(Self.fileMagic.count + encrypted.count)
        blob.append(Self.fileMagic)
        blob.append(encrypted)

        let directory = storageURL.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        #if os(iOS)
        try blob.write(to: storageURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        #else
        try blob.write(to: storageURL, options: [.atomic])
        #endif
    }

    private static func isRetryableError(_ error: Swift.Error) -> Bool {
        if let connectorError = error as? RelayClientConnectorError {
            return connectorError.isRetryable
        }
        if let urlError = error as? URLError {
            return urlError.code != .cancelled
        }
        return false
    }
}
