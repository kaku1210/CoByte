import Foundation

// MARK: - Media Cache Preferences & Options

/// User-selectable disk cap for the local attachment & thumbnail cache.
public enum MediaCacheCapOption: Int64, CaseIterable, Codable, Hashable, Sendable, Identifiable {
    case off = 0
    case mb100 = 104_857_600
    case mb256 = 268_435_456
    case mb512 = 536_870_912
    case gb1 = 1_073_741_824

    public var id: Int64 { rawValue }

    public var maxBytes: Int64 { rawValue }

    public func localizedTitle(in locale: ResolvedAppLocale = AppLanguagePreferences.shared.resolvedLocale) -> String {
        switch self {
        case .off:
            return L10n.tr("Off (Memory Only)", zh: "关闭（仅内存）", locale: locale)
        case .mb100:
            return "100 MB"
        case .mb256:
            return L10n.tr("256 MB (Recommended)", zh: "256 MB（推荐）", locale: locale)
        case .mb512:
            return "512 MB"
        case .gb1:
            return "1 GB"
        }
    }

    public func shortCapLabel(in locale: ResolvedAppLocale = AppLanguagePreferences.shared.resolvedLocale) -> String {
        switch self {
        case .off:
            return L10n.tr("Off", zh: "关闭", locale: locale)
        case .mb100:
            return "100 MB"
        case .mb256:
            return "256 MB"
        case .mb512:
            return "512 MB"
        case .gb1:
            return "1 GB"
        }
    }
}

/// User-selectable rolling 24-hour cellular auto-prefetch budget cap.
public enum CellularPrefetchCapOption: Int64, CaseIterable, Codable, Hashable, Sendable, Identifiable {
    case thumbnailsOnly = 0
    case mb25 = 26_214_400
    case mb50 = 52_428_800
    case mb150 = 157_286_400

    public var id: Int64 { rawValue }

    public var maxBytes: Int64 { rawValue }

    public func localizedTitle(in locale: ResolvedAppLocale = AppLanguagePreferences.shared.resolvedLocale) -> String {
        switch self {
        case .thumbnailsOnly:
            return L10n.tr("Thumbnails Only", zh: "仅缩略图", locale: locale)
        case .mb25:
            return L10n.tr("25 MB / 24h", zh: "25 MB / 24 小时", locale: locale)
        case .mb50:
            return L10n.tr("50 MB / 24h (Recommended)", zh: "50 MB / 24 小时（推荐）", locale: locale)
        case .mb150:
            return L10n.tr("150 MB / 24h", zh: "150 MB / 24 小时", locale: locale)
        }
    }

    public func shortCapLabel(in locale: ResolvedAppLocale = AppLanguagePreferences.shared.resolvedLocale) -> String {
        switch self {
        case .thumbnailsOnly:
            return L10n.tr("Thumbnails Only", zh: "仅缩略图", locale: locale)
        case .mb25:
            return "25 MB"
        case .mb50:
            return "50 MB"
        case .mb150:
            return "150 MB"
        }
    }
}

public extension Notification.Name {
    static let cobyteMediaCachePreferencesDidChange = Notification.Name(
        "eat.didyou.cobyte.mediaCachePreferencesDidChange"
    )
}

/// Thread-safe preferences store for local media cache limits and cellular auto-prefetch caps.
/// Mirrors `AppLanguagePreferences` isolation under XCTest so unit tests never leak state.
public final class MediaCachePreferences: @unchecked Sendable {
    public static let defaultAppGroupIdentifier = AppLanguagePreferences.defaultAppGroupIdentifier
    public static let cacheCapStorageKey = "cobyte.mediaCache.maxCapBytes"
    public static let cellularPrefetchCapStorageKey = "cobyte.mediaCache.cellularPrefetchCapBytes"

    public static let shared = MediaCachePreferences()

    private let defaults: UserDefaults
    private let lock = NSLock()

    public init(
        defaults: UserDefaults? = nil,
        appGroupIdentifier: String? = defaultAppGroupIdentifier
    ) {
        let runningUnderXCTest =
            ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil ||
            NSClassFromString("XCTestCase") != nil

        if let defaults {
            self.defaults = defaults
        } else if runningUnderXCTest {
            let testDefaults = UserDefaults(suiteName: "eat.didyou.cobyte.xctest.mediaCache") ?? .standard
            testDefaults.removeObject(forKey: Self.cacheCapStorageKey)
            testDefaults.removeObject(forKey: Self.cellularPrefetchCapStorageKey)
            self.defaults = testDefaults
        } else if let group = appGroupIdentifier, !group.isEmpty, let sharedDefaults = UserDefaults(suiteName: group) {
            self.defaults = sharedDefaults
        } else {
            self.defaults = .standard
        }
    }

    public var cacheCap: MediaCacheCapOption {
        get {
            lock.lock()
            defer { lock.unlock() }
            guard let stored = defaults.object(forKey: Self.cacheCapStorageKey) as? NSNumber,
                  let option = MediaCacheCapOption(rawValue: stored.int64Value)
            else {
                return .mb256
            }
            return option
        }
        set {
            lock.lock()
            defaults.set(NSNumber(value: newValue.rawValue), forKey: Self.cacheCapStorageKey)
            lock.unlock()
            NotificationCenter.default.post(name: .cobyteMediaCachePreferencesDidChange, object: self)
        }
    }

    public var cellularPrefetchCap: CellularPrefetchCapOption {
        get {
            lock.lock()
            defer { lock.unlock() }
            guard let stored = defaults.object(forKey: Self.cellularPrefetchCapStorageKey) as? NSNumber,
                  let option = CellularPrefetchCapOption(rawValue: stored.int64Value)
            else {
                return .mb50
            }
            return option
        }
        set {
            lock.lock()
            defaults.set(NSNumber(value: newValue.rawValue), forKey: Self.cellularPrefetchCapStorageKey)
            lock.unlock()
            NotificationCenter.default.post(name: .cobyteMediaCachePreferencesDidChange, object: self)
        }
    }

    public var maxCacheBytes: Int64 {
        cacheCap.maxBytes
    }

    public var cellularPrefetchCapBytes: Int64 {
        cellularPrefetchCap.maxBytes
    }

    public var singleFileCeilingBytes: Int64 {
        Self.singleFileCeilingBytes(forMaxCacheBytes: maxCacheBytes)
    }

    /// Maximum single-file disk cache size (`min(25 MiB, maxCacheBytes / 4)`), or `0` when disk cache is off.
    public static func singleFileCeilingBytes(forMaxCacheBytes maxBytes: Int64) -> Int64 {
        guard maxBytes > 0 else { return 0 }
        return min(25 * 1024 * 1024, maxBytes / 4)
    }
}

// MARK: - Media Cache Wire & Domain Models

/// Decoded reply returned by `media.thumb` and `media.chunk` over E2EE Relay/LAN.
public struct RelayMediaChunkReply: Codable, Equatable, Sendable {
    public let index: Int
    public let total: Int
    public let mimeType: String
    public let data: String

    public init(index: Int, total: Int, mimeType: String, data: String) {
        self.index = index
        self.total = total
        self.mimeType = mimeType
        self.data = data
    }
}

/// Distinguishes cached preview thumbnails from full original attachments.
public enum MediaCacheItemKind: String, Codable, Hashable, Sendable {
    case thumbnail
    case original
}

/// Controls eviction aggressiveness when admitting new cached bytes.
public enum MediaWriteReason: Equatable, Sendable {
    /// Background prefetch may only evict Tier A (cold originals) and Tier B (older hot originals).
    case autoPrefetch
    /// Explicit user tap or outbound upload may evict across Tiers A -> B -> C -> D.
    case userInitiated
}

/// Snapshot of active conversation state used by the 4-tier deterministic eviction engine.
public struct MediaEvictionContext: Equatable, Sendable {
    public let hotThreadIds: Set<String>
    public let foregroundThreadId: String?
    public let foregroundRecentAttachmentIds: Set<String>
    public let maxCacheBytes: Int64
    public let nowMs: UInt64

    public init(
        hotThreadIds: Set<String> = [],
        foregroundThreadId: String? = nil,
        foregroundRecentAttachmentIds: Set<String> = [],
        maxCacheBytes: Int64 = MediaCacheCapOption.mb256.maxBytes,
        nowMs: UInt64 = LocalMediaCache.currentNowMs()
    ) {
        self.hotThreadIds = hotThreadIds
        self.foregroundThreadId = foregroundThreadId
        self.foregroundRecentAttachmentIds = foregroundRecentAttachmentIds
        self.maxCacheBytes = max(0, maxCacheBytes)
        self.nowMs = nowMs
    }
}

/// Aggregated disk usage and rolling 24h cellular prefetch metrics for one host scope.
public struct MediaCacheScopeStats: Equatable, Sendable {
    public static let empty = MediaCacheScopeStats()

    public let originalsBytes: Int64
    public let thumbnailsBytes: Int64
    public let totalBytes: Int64
    public let originalsCount: Int
    public let thumbnailsCount: Int
    public let cellularPrefetchUsed24hBytes: Int64

    public init(
        originalsBytes: Int64 = 0,
        thumbnailsBytes: Int64 = 0,
        originalsCount: Int = 0,
        thumbnailsCount: Int = 0,
        cellularPrefetchUsed24hBytes: Int64 = 0
    ) {
        self.originalsBytes = originalsBytes
        self.thumbnailsBytes = thumbnailsBytes
        self.totalBytes = originalsBytes + thumbnailsBytes
        self.originalsCount = originalsCount
        self.thumbnailsCount = thumbnailsCount
        self.cellularPrefetchUsed24hBytes = cellularPrefetchUsed24hBytes
    }
}

/// Result returned by `LocalMediaCache.trim(scope:toTargetBytes:context:)`.
public struct MediaTrimResult: Equatable, Sendable {
    public let freedBytes: Int64
    public let remainingBytes: Int64
    public let evictedCount: Int
    public let deferredPinnedBytes: Int64

    public init(
        freedBytes: Int64 = 0,
        remainingBytes: Int64 = 0,
        evictedCount: Int = 0,
        deferredPinnedBytes: Int64 = 0
    ) {
        self.freedBytes = freedBytes
        self.remainingBytes = remainingBytes
        self.evictedCount = evictedCount
        self.deferredPinnedBytes = deferredPinnedBytes
    }
}

/// Active reader lease pinning a cached file on disk so concurrent eviction defers file removal until release.
public final class MediaCacheFileLease: @unchecked Sendable {
    public let fileURL: URL
    public let attachmentId: String
    public let kind: MediaCacheItemKind

    private let lock = NSLock()
    private var isReleased = false
    private let onReleaseSync: @Sendable () -> Void
    private let onReleaseAsync: @Sendable () async -> Void

    internal init(
        fileURL: URL,
        attachmentId: String,
        kind: MediaCacheItemKind,
        onReleaseSync: @escaping @Sendable () -> Void,
        onReleaseAsync: @escaping @Sendable () async -> Void
    ) {
        self.fileURL = fileURL
        self.attachmentId = attachmentId
        self.kind = kind
        self.onReleaseSync = onReleaseSync
        self.onReleaseAsync = onReleaseAsync
    }

    deinit {
        release()
    }

    /// Idempotently releases this reader pin and immediately deletes the file if eviction deferred it.
    public func release() {
        guard claimRelease() else { return }
        onReleaseSync()
        let asyncCleanup = onReleaseAsync
        Task.detached(priority: .utility) {
            await asyncCleanup()
        }
    }

    /// Idempotently releases this reader pin and awaits manifest cleanup (useful in deterministic tests).
    public func releaseAsync() async {
        guard claimRelease() else { return }
        onReleaseSync()
        await onReleaseAsync()
    }

    private func claimRelease() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if isReleased {
            return false
        }
        isReleased = true
        return true
    }
}

/// Localized errors thrown by `MediaTransferCoordinator`.
public enum MediaTransferError: Swift.Error, Equatable, Sendable, CoByteLocalizableError {
    case unsupportedThumbnailType(mimeType: String)
    case thumbnailTooLarge(sizeBytes: Int)
    case offlineCacheMiss
    case invalidMediaPayload

    public func errorDescription(in locale: ResolvedAppLocale) -> String {
        switch self {
        case .unsupportedThumbnailType(let mimeType):
            return L10n.tr(
                "Thumbnails are not supported for \(mimeType).",
                zh: "不支持为 \(mimeType) 生成缩略图。",
                locale: locale
            )
        case .thumbnailTooLarge(let sizeBytes):
            return L10n.tr(
                "Attachment (\(sizeBytes) bytes) exceeds the thumbnail limit.",
                zh: "附件大小（\(sizeBytes) 字节）超过缩略图限制。",
                locale: locale
            )
        case .offlineCacheMiss:
            return L10n.tr(
                "No active host connection and this attachment is not cached locally.",
                zh: "当前未连接主机，且该附件尚未缓存在本地。",
                locale: locale
            )
        case .invalidMediaPayload:
            return L10n.tr(
                "Received invalid base64url media data.",
                zh: "收到的媒体 base64url 数据无效。",
                locale: locale
            )
        }
    }
}

/// Formatting and bilingual banner helpers shared by `SettingsHubView` and unit tests.
public enum MediaCacheFormatting {
    public static func formatMegabytes(_ bytes: Int64) -> String {
        let clamped = max(0, bytes)
        let mb = Double(clamped) / 1_048_576.0
        if clamped == 0 {
            return "0 MB"
        }
        if clamped % 1_048_576 == 0 {
            return "\(clamped / 1_048_576) MB"
        }
        return String(format: "%.1f MB", locale: Locale(identifier: "en_US_POSIX"), mb)
    }

    public static func trimBannerMessage(
        result: MediaTrimResult,
        targetBytes: Int64
    ) -> LocalizedBannerMessage {
        let targetText = formatMegabytes(targetBytes)
        if result.freedBytes == 0 && result.deferredPinnedBytes == 0 {
            return LocalizedBannerMessage(
                "Already within \(targetText)",
                zh: "当前占用已在 \(targetText) 以内，无需清理"
            )
        }
        let freedText = formatMegabytes(result.freedBytes)
        let remainingText = formatMegabytes(result.remainingBytes)
        return LocalizedBannerMessage(
            "Freed \(freedText) · Remaining \(remainingText)",
            zh: "已释放 \(freedText) · 当前剩余 \(remainingText)"
        )
    }
}
