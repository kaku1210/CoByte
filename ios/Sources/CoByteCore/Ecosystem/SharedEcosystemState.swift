import Foundation
#if canImport(WidgetKit)
import WidgetKit
#endif

/// Resolves the shared App Group container directory used by the main app,
/// WidgetKit extension, Live Activities, and Share Extension.
/// Falls back to a dedicated subdirectory inside Caches on macOS/SwiftPM test runners.
public enum CoByteEcosystemContainer {
    public static let appGroupIdentifier = "group.eat.didyou.cobyte"

    public static func resolveBaseDirectory(
        appGroupIdentifier: String = appGroupIdentifier,
        fileManager: FileManager = .default
    ) -> URL {
        if !appGroupIdentifier.isEmpty,
           let groupURL = fileManager.containerURL(forSecurityApplicationGroupIdentifier: appGroupIdentifier)
        {
            return groupURL
        }
        let fallbackRoot = fileManager.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? fileManager.temporaryDirectory
        return fallbackRoot.appendingPathComponent("CoByteEcosystem", isDirectory: true)
    }
}

/// Compact thread summary surfaced inside Home Screen / Lock Screen widgets.
public struct WidgetThreadEntry: Codable, Equatable, Hashable, Identifiable, Sendable {
    public let id: String
    public let title: String
    public let projectTitle: String
    public let isRunning: Bool
    public let hasPendingDecision: Bool
    public let updatedAtMs: UInt64

    public init(
        id: String,
        title: String,
        projectTitle: String,
        isRunning: Bool,
        hasPendingDecision: Bool,
        updatedAtMs: UInt64
    ) {
        self.id = id
        self.title = title
        self.projectTitle = projectTitle
        self.isRunning = isRunning
        self.hasPendingDecision = hasPendingDecision
        self.updatedAtMs = updatedAtMs
    }
}

/// Atomic snapshot shared between the main CoByte app and `CoByteWidgetExtension`.
public struct WidgetCockpitSnapshot: Codable, Equatable, Sendable {
    public let hostLabel: String?
    public let transportMode: String
    public let latencyMs: Int?
    public let pendingDecisionCount: Int
    public let runningThreadCount: Int
    public let recentThreads: [WidgetThreadEntry]
    public let updatedAtMs: UInt64

    public init(
        hostLabel: String? = nil,
        transportMode: String = "Offline",
        latencyMs: Int? = nil,
        pendingDecisionCount: Int = 0,
        runningThreadCount: Int = 0,
        recentThreads: [WidgetThreadEntry] = [],
        updatedAtMs: UInt64 = UInt64(max(0, Date().timeIntervalSince1970 * 1000.0))
    ) {
        self.hostLabel = hostLabel
        self.transportMode = transportMode
        self.latencyMs = latencyMs
        self.pendingDecisionCount = pendingDecisionCount
        self.runningThreadCount = runningThreadCount
        self.recentThreads = recentThreads
        self.updatedAtMs = updatedAtMs
    }

    public static var empty: WidgetCockpitSnapshot {
        WidgetCockpitSnapshot(
            hostLabel: nil,
            transportMode: "Offline",
            latencyMs: nil,
            pendingDecisionCount: 0,
            runningThreadCount: 0,
            recentThreads: [],
            updatedAtMs: UInt64(max(0, Date().timeIntervalSince1970 * 1000.0))
        )
    }

    public static var placeholder: WidgetCockpitSnapshot {
        AppLanguagePreferences.shared.refreshResolvedLocale()
        let nowMs = UInt64(max(0, Date().timeIntervalSince1970 * 1000.0))
        return WidgetCockpitSnapshot(
            hostLabel: L10n.tr("Dev Workstation", zh: "开发工作站"),
            transportMode: "LAN",
            latencyMs: 6,
            pendingDecisionCount: 1,
            runningThreadCount: 2,
            recentThreads: [
                WidgetThreadEntry(
                    id: "preview-thread-1",
                    title: L10n.tr("Implement iOS Widget & Live Activity", zh: "实现 iOS 小组件与实时活动"),
                    projectTitle: "CoByte",
                    isRunning: true,
                    hasPendingDecision: true,
                    updatedAtMs: nowMs
                ),
                WidgetThreadEntry(
                    id: "preview-thread-2",
                    title: L10n.tr("Audit Relay E2EE Transport", zh: "审计中继端到端加密传输"),
                    projectTitle: "CoByte",
                    isRunning: true,
                    hasPendingDecision: false,
                    updatedAtMs: nowMs > 60_000 ? nowMs - 60_000 : nowMs
                ),
            ],
            updatedAtMs: nowMs
        )
    }
}

/// Thread-safe atomic persistence store for `WidgetCockpitSnapshot` with debounced WidgetKit reloads.
public final class WidgetSnapshotStore: @unchecked Sendable {
    public static let shared = WidgetSnapshotStore()
    public static let snapshotFileName = "cockpit-widget-snapshot.json"

    private let baseDirectoryURL: URL
    private let fileManager: FileManager
    private let reloadDebounceInterval: TimeInterval
    private let reloadQueue: DispatchQueue
    private let onReloadTimelines: @Sendable () -> Void
    private let lock = NSLock()
    private var lastReloadDate: Date?
    private var pendingReloadWorkItem: DispatchWorkItem?

    public init(
        baseDirectoryURL: URL? = nil,
        appGroupIdentifier: String = CoByteEcosystemContainer.appGroupIdentifier,
        fileManager: FileManager = .default,
        reloadDebounceInterval: TimeInterval = 2.0,
        onReloadTimelines: (@Sendable () -> Void)? = nil
    ) {
        self.baseDirectoryURL = baseDirectoryURL
            ?? CoByteEcosystemContainer.resolveBaseDirectory(
                appGroupIdentifier: appGroupIdentifier,
                fileManager: fileManager
            )
        self.fileManager = fileManager
        self.reloadDebounceInterval = max(0.0, reloadDebounceInterval)
        self.reloadQueue = DispatchQueue(label: "eat.didyou.cobyte.widget-snapshot-reload", qos: .utility)
        self.onReloadTimelines = onReloadTimelines ?? {
            #if canImport(WidgetKit)
            WidgetCenter.shared.reloadAllTimelines()
            #endif
        }
    }

    public var snapshotFileURL: URL {
        baseDirectoryURL.appendingPathComponent(Self.snapshotFileName, isDirectory: false)
    }

    /// Reads the latest persisted `WidgetCockpitSnapshot`, or `nil` if absent or unreadable.
    public func read() -> WidgetCockpitSnapshot? {
        lock.lock()
        let url = snapshotFileURL
        lock.unlock()

        guard let data = try? Data(contentsOf: url) else {
            return nil
        }
        return try? JSONDecoder().decode(WidgetCockpitSnapshot.self, from: data)
    }

    /// Atomically writes `snapshot` to `cockpit-widget-snapshot.json` and optionally triggers a debounced reload.
    public func write(_ snapshot: WidgetCockpitSnapshot, triggerReload: Bool = true) throws {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let data = try encoder.encode(snapshot)

        lock.lock()
        let directory = baseDirectoryURL
        let fileURL = snapshotFileURL
        do {
            try fileManager.createDirectory(at: directory, withIntermediateDirectories: true)
            try data.write(to: fileURL, options: [.atomic])
        } catch {
            lock.unlock()
            throw error
        }
        lock.unlock()

        if triggerReload {
            scheduleDebouncedReload()
        }
    }

    /// Removes the persisted widget snapshot (e.g. after unpairing all hosts) and refreshes widgets.
    public func clear(triggerReload: Bool = true) throws {
        lock.lock()
        let fileURL = snapshotFileURL
        var removeError: Error?
        if fileManager.fileExists(atPath: fileURL.path) {
            do {
                try fileManager.removeItem(at: fileURL)
            } catch {
                removeError = error
            }
        }
        lock.unlock()

        if let removeError {
            throw removeError
        }
        if triggerReload {
            reloadTimelinesNow()
        }
    }

    /// Immediately requests a WidgetKit timeline reload and cancels any pending debounced reload.
    public func reloadTimelinesNow() {
        lock.lock()
        pendingReloadWorkItem?.cancel()
        pendingReloadWorkItem = nil
        lastReloadDate = Date()
        let callback = onReloadTimelines
        lock.unlock()

        callback()
    }

    private func scheduleDebouncedReload() {
        let now = Date()
        lock.lock()
        if reloadDebounceInterval <= 0 {
            pendingReloadWorkItem?.cancel()
            pendingReloadWorkItem = nil
            lastReloadDate = now
            let callback = onReloadTimelines
            lock.unlock()
            callback()
            return
        }

        if let lastReloadDate, now.timeIntervalSince(lastReloadDate) < reloadDebounceInterval {
            if pendingReloadWorkItem != nil {
                lock.unlock()
                return
            }
            let delay = max(0.05, reloadDebounceInterval - now.timeIntervalSince(lastReloadDate))
            let workItem = DispatchWorkItem { [weak self] in
                guard let self else { return }
                self.lock.lock()
                self.pendingReloadWorkItem = nil
                self.lastReloadDate = Date()
                let callback = self.onReloadTimelines
                self.lock.unlock()
                callback()
            }
            pendingReloadWorkItem = workItem
            lock.unlock()
            reloadQueue.asyncAfter(deadline: .now() + delay, execute: workItem)
            return
        }

        pendingReloadWorkItem?.cancel()
        pendingReloadWorkItem = nil
        lastReloadDate = now
        let callback = onReloadTimelines
        lock.unlock()
        callback()
    }
}

/// Metadata pointing to a file staged inside the App Group `share-inbox/` folder.
public struct SharedInboxFile: Codable, Equatable, Hashable, Identifiable, Sendable {
    public var id: String { relativePath }
    public let fileName: String
    public let mimeType: String
    public let relativePath: String

    public init(fileName: String, mimeType: String, relativePath: String) {
        self.fileName = fileName
        self.mimeType = mimeType
        self.relativePath = relativePath
    }
}

/// In-memory binary attachment payload passed to `ShareInboxQueue.enqueue(...)`.
public struct ShareInboxAttachmentInput: Equatable, Sendable {
    public let fileName: String
    public let mimeType: String
    public let data: Data

    public init(fileName: String, mimeType: String, data: Data) {
        self.fileName = fileName
        self.mimeType = mimeType
        self.data = data
    }
}

/// Payload queued by `CoByteShareExtension` and consumed by the main CoByte app.
public struct SharedInboxPayload: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let createdAtMs: UInt64
    public let text: String?
    public let urlString: String?
    public let attachments: [SharedInboxFile]

    public init(
        id: String = UUID().uuidString.lowercased(),
        createdAtMs: UInt64 = UInt64(max(0, Date().timeIntervalSince1970 * 1000.0)),
        text: String? = nil,
        urlString: String? = nil,
        attachments: [SharedInboxFile] = []
    ) {
        self.id = id
        self.createdAtMs = createdAtMs
        self.text = text
        self.urlString = urlString
        self.attachments = attachments
    }

    /// Combines shared text and URL cleanly without duplicating the URL when already embedded in text.
    public var formattedPromptText: String {
        let trimmedText = text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let trimmedURL = urlString?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        switch (trimmedText.isEmpty, trimmedURL.isEmpty) {
        case (true, true):
            return ""
        case (false, true):
            return trimmedText
        case (true, false):
            return trimmedURL
        case (false, false):
            if trimmedText.contains(trimmedURL) {
                return trimmedText
            }
            return "\(trimmedText)\n\(trimmedURL)"
        }
    }
}

/// Errors raised by `ShareInboxQueue` operations.
public enum ShareInboxQueueError: Error, Equatable, Sendable, CoByteLocalizableError {
    case emptyPayload
    case invalidAttachmentPath(String)

    public func errorDescription(in locale: ResolvedAppLocale) -> String {
        switch self {
        case .emptyPayload:
            return L10n.tr(
                "Cannot enqueue an empty share payload.",
                zh: "无法将空的分享内容加入队列。",
                locale: locale
            )
        case .invalidAttachmentPath(let path):
            return L10n.tr(
                "Invalid share inbox attachment path: \(path)",
                zh: "无效的分享收件箱附件路径：\(path)",
                locale: locale
            )
        }
    }
}

/// Thread-safe, atomic cross-process Share Inbox queue backed by App Group `share-inbox/`.
public final class ShareInboxQueue: @unchecked Sendable {
    public static let shared = ShareInboxQueue()
    public static let directoryName = "share-inbox"
    public static let manifestFileName = "queue.json"

    private let baseDirectoryURL: URL
    private let fileManager: FileManager
    private let lock = NSLock()

    public init(
        baseDirectoryURL: URL? = nil,
        appGroupIdentifier: String = CoByteEcosystemContainer.appGroupIdentifier,
        fileManager: FileManager = .default
    ) {
        self.baseDirectoryURL = baseDirectoryURL
            ?? CoByteEcosystemContainer.resolveBaseDirectory(
                appGroupIdentifier: appGroupIdentifier,
                fileManager: fileManager
            )
        self.fileManager = fileManager
    }

    public var inboxDirectoryURL: URL {
        baseDirectoryURL.appendingPathComponent(Self.directoryName, isDirectory: true)
    }

    public var manifestFileURL: URL {
        inboxDirectoryURL.appendingPathComponent(Self.manifestFileName, isDirectory: false)
    }

    /// Stages binary attachment data into `share-inbox/<payloadId>/` and atomically appends a payload to the queue.
    @discardableResult
    public func enqueue(
        id: String = UUID().uuidString.lowercased(),
        createdAtMs: UInt64 = UInt64(max(0, Date().timeIntervalSince1970 * 1000.0)),
        text: String? = nil,
        urlString: String? = nil,
        attachmentInputs: [ShareInboxAttachmentInput] = []
    ) throws -> SharedInboxPayload {
        let normalizedText = Self.nonEmptyTrimmed(text)
        let normalizedURL = Self.nonEmptyTrimmed(urlString)
        guard normalizedText != nil || normalizedURL != nil || !attachmentInputs.isEmpty else {
            throw ShareInboxQueueError.emptyPayload
        }

        let safePayloadId = Self.sanitizePathComponent(id, fallback: UUID().uuidString.lowercased())

        lock.lock()
        defer { lock.unlock() }

        try fileManager.createDirectory(at: inboxDirectoryURL, withIntermediateDirectories: true)

        var stagedFiles: [SharedInboxFile] = []
        if !attachmentInputs.isEmpty {
            let payloadDir = inboxDirectoryURL.appendingPathComponent(safePayloadId, isDirectory: true)
            try fileManager.createDirectory(at: payloadDir, withIntermediateDirectories: true)

            for (index, input) in attachmentInputs.enumerated() {
                let sanitizedName = Self.sanitizeFileName(input.fileName, fallback: "attachment-\(index + 1).bin")
                let storedName = "\(index)-\(sanitizedName)"
                let relativePath = "\(safePayloadId)/\(storedName)"
                let destinationURL = payloadDir.appendingPathComponent(storedName, isDirectory: false)
                try input.data.write(to: destinationURL, options: [.atomic])
                stagedFiles.append(
                    SharedInboxFile(
                        fileName: sanitizedName,
                        mimeType: Self.nonEmptyTrimmed(input.mimeType) ?? "application/octet-stream",
                        relativePath: relativePath
                    )
                )
            }
        }

        let payload = SharedInboxPayload(
            id: safePayloadId,
            createdAtMs: createdAtMs,
            text: normalizedText,
            urlString: normalizedURL,
            attachments: stagedFiles
        )
        var existing = readManifestUnlocked()
        existing.append(payload)
        try writeManifestUnlocked(existing)
        return payload
    }

    /// Enqueues an already-constructed `SharedInboxPayload` atomically.
    @discardableResult
    public func enqueue(_ payload: SharedInboxPayload) throws -> SharedInboxPayload {
        let hasText = Self.nonEmptyTrimmed(payload.text) != nil
        let hasURL = Self.nonEmptyTrimmed(payload.urlString) != nil
        guard hasText || hasURL || !payload.attachments.isEmpty else {
            throw ShareInboxQueueError.emptyPayload
        }

        lock.lock()
        defer { lock.unlock() }

        try fileManager.createDirectory(at: inboxDirectoryURL, withIntermediateDirectories: true)
        var existing = readManifestUnlocked()
        existing.append(payload)
        try writeManifestUnlocked(existing)
        return payload
    }

    /// Returns all pending payloads without mutating the queue or deleting staged files.
    public func peekAll() -> [SharedInboxPayload] {
        lock.lock()
        defer { lock.unlock() }
        return readManifestUnlocked()
    }

    /// Atomically pops all pending payloads from the manifest.
    /// Set `cleanupFiles: true` to delete staged attachment files immediately; otherwise call `cleanupFiles(for:)` after reading them.
    public func dequeueAll(cleanupFiles: Bool = false) throws -> [SharedInboxPayload] {
        lock.lock()
        defer { lock.unlock() }

        let current = readManifestUnlocked()
        guard !current.isEmpty else {
            return []
        }
        try writeManifestUnlocked([])
        if cleanupFiles {
            removeFilesUnlocked(for: current)
        }
        return current
    }

    /// Marks specific payload IDs as consumed, removing them from the manifest and deleting their staged files.
    public func markConsumed(ids: [String]) throws {
        let targetIds = Set(ids)
        guard !targetIds.isEmpty else { return }

        lock.lock()
        defer { lock.unlock() }

        let current = readManifestUnlocked()
        let consumed = current.filter { targetIds.contains($0.id) }
        let remaining = current.filter { !targetIds.contains($0.id) }
        try writeManifestUnlocked(remaining)
        removeFilesUnlocked(for: consumed)
    }

    /// Deletes staged attachment files and payload folders for previously dequeued payloads.
    public func cleanupFiles(for payloads: [SharedInboxPayload]) {
        guard !payloads.isEmpty else { return }
        lock.lock()
        defer { lock.unlock() }
        removeFilesUnlocked(for: payloads)
    }

    /// Resolves a `SharedInboxFile` relative path safely within `share-inbox/`, rejecting path traversal attempts.
    public func resolveFileURL(for file: SharedInboxFile) -> URL? {
        let trimmed = file.relativePath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.hasPrefix("/") else {
            return nil
        }
        let root = inboxDirectoryURL.standardizedFileURL
        let candidate = root.appendingPathComponent(trimmed).standardizedFileURL
        let rootPrefix = root.path.hasSuffix("/") ? root.path : root.path + "/"
        guard candidate.path.hasPrefix(rootPrefix) else {
            return nil
        }
        return candidate
    }

    /// Reads the raw bytes of a staged attachment inside `share-inbox/`.
    public func readAttachmentData(for file: SharedInboxFile) throws -> Data {
        guard let url = resolveFileURL(for: file) else {
            throw ShareInboxQueueError.invalidAttachmentPath(file.relativePath)
        }
        return try Data(contentsOf: url)
    }

    // MARK: - Internal Helpers

    private func readManifestUnlocked() -> [SharedInboxPayload] {
        guard let data = try? Data(contentsOf: manifestFileURL) else {
            return []
        }
        return (try? JSONDecoder().decode([SharedInboxPayload].self, from: data)) ?? []
    }

    private func writeManifestUnlocked(_ payloads: [SharedInboxPayload]) throws {
        try fileManager.createDirectory(at: inboxDirectoryURL, withIntermediateDirectories: true)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let data = try encoder.encode(payloads)
        try data.write(to: manifestFileURL, options: [.atomic])
    }

    private func removeFilesUnlocked(for payloads: [SharedInboxPayload]) {
        let root = inboxDirectoryURL.standardizedFileURL
        let rootPrefix = root.path.hasSuffix("/") ? root.path : root.path + "/"

        for payload in payloads {
            for attachment in payload.attachments {
                if let fileURL = resolveFileURL(for: attachment),
                   fileManager.fileExists(atPath: fileURL.path)
                {
                    try? fileManager.removeItem(at: fileURL)
                }
            }
            let payloadDirName = Self.sanitizePathComponent(payload.id, fallback: "")
            if !payloadDirName.isEmpty {
                let payloadDir = root.appendingPathComponent(payloadDirName, isDirectory: true).standardizedFileURL
                if payloadDir.path.hasPrefix(rootPrefix), fileManager.fileExists(atPath: payloadDir.path) {
                    try? fileManager.removeItem(at: payloadDir)
                }
            }
        }
    }

    private static func nonEmptyTrimmed(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty
        else {
            return nil
        }
        return trimmed
    }

    private static func sanitizePathComponent(_ raw: String, fallback: String) -> String {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_"))
        let cleaned = raw.unicodeScalars
            .map { allowed.contains($0) ? Character($0) : "-" }
        let collapsed = String(cleaned).trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        return collapsed.isEmpty ? fallback : String(collapsed.prefix(80))
    }

    private static func sanitizeFileName(_ raw: String, fallback: String) -> String {
        let baseName = (raw as NSString).lastPathComponent
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: ".-_ "))
        let cleaned = String(
            baseName.unicodeScalars.map { allowed.contains($0) ? Character($0) : "_" }
        ).trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.isEmpty || cleaned == "." || cleaned == ".." {
            return fallback
        }
        return String(cleaned.prefix(120))
    }
}
