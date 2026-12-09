import CryptoKit
import Foundation

// MARK: - Internal Manifest, Pin & Staging Structures

internal struct CellularPrefetchCharge: Codable, Equatable, Sendable {
    let timestampMs: UInt64
    let bytes: Int64
}

internal struct MediaCacheEntry: Codable, Equatable, Sendable {
    let attachmentId: String
    let kind: MediaCacheItemKind
    let threadId: String
    let messageId: String?
    let fileName: String
    let mimeType: String
    let relativePath: String
    let sizeBytes: Int64
    let createdAtMs: UInt64
    var lastAccessedAtMs: UInt64
    var pendingDeleteOnUnpin: Bool

    var entryKey: String {
        LocalMediaCache.entryKey(kind: kind, attachmentId: attachmentId)
    }
}

internal struct MediaCacheManifest: Codable, Equatable, Sendable {
    var version: Int = 1
    var entries: [String: MediaCacheEntry] = [:]
    var cellularCharges: [CellularPrefetchCharge] = []
}

internal struct StagedOutboundUpload: Sendable {
    let scopeDigest: String
    let threadId: String
    let fileName: String
    let normalizedMimeType: String
    let sizeBytes: Int
    let data: Data
    let stagedAtMs: UInt64
}

internal struct MemoryCacheEntry: Sendable {
    let data: Data
    var lastAccessedAtMs: UInt64
}

/// Lock-protected pin tracker enabling synchronous deferred deletion on `MediaCacheFileLease.release()`.
internal final class MediaPinRegistry: @unchecked Sendable {
    private let lock = NSLock()
    private var pinCounts: [String: Int] = [:]
    private var pendingDeleteURLs: [String: URL] = [:]
    private var deletedSinceSync: Set<String> = []

    func increment(scopedKey: String) {
        lock.lock()
        pinCounts[scopedKey, default: 0] += 1
        lock.unlock()
    }

    func markPendingDelete(scopedKey: String, fileURL: URL) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if pinCounts[scopedKey, default: 0] > 0 {
            pendingDeleteURLs[scopedKey] = fileURL
            return true
        }
        return false
    }

    func cancelPendingDelete(scopedKey: String) {
        lock.lock()
        pendingDeleteURLs.removeValue(forKey: scopedKey)
        deletedSinceSync.remove(scopedKey)
        lock.unlock()
    }

    func decrementAndDeleteIfDeferred(scopedKey: String) -> Bool {
        var urlToDelete: URL?
        lock.lock()
        let next = max(0, pinCounts[scopedKey, default: 0] - 1)
        if next == 0 {
            pinCounts.removeValue(forKey: scopedKey)
            if let deferred = pendingDeleteURLs.removeValue(forKey: scopedKey) {
                urlToDelete = deferred
                deletedSinceSync.insert(scopedKey)
            }
        } else {
            pinCounts[scopedKey] = next
        }
        lock.unlock()

        if let urlToDelete {
            try? FileManager.default.removeItem(at: urlToDelete)
            return true
        }
        return false
    }

    func drainDeletedKeys() -> Set<String> {
        lock.lock()
        defer { lock.unlock() }
        let drained = deletedSinceSync
        deletedSinceSync.removeAll(keepingCapacity: true)
        return drained
    }

    func clearScope(prefix: String) {
        lock.lock()
        pinCounts = pinCounts.filter { !$0.key.hasPrefix(prefix) }
        pendingDeleteURLs = pendingDeleteURLs.filter { !$0.key.hasPrefix(prefix) }
        deletedSinceSync = deletedSinceSync.filter { !$0.hasPrefix(prefix) }
        lock.unlock()
    }

    func clearAll() {
        lock.lock()
        pinCounts.removeAll()
        pendingDeleteURLs.removeAll()
        deletedSinceSync.removeAll()
        lock.unlock()
    }
}

// MARK: - Hydration, Disk I/O & Helpers

extension LocalMediaCache {
    internal func ensureHydrated(scopeDigest: String) {
        guard !hydratedScopes.contains(scopeDigest) else { return }
        hydratedScopes.insert(scopeDigest)

        let scopeDir = scopeDirectoryURL(scopeDigest: scopeDigest)
        let manifestURL = manifestFileURL(scopeDigest: scopeDigest)
        var manifest: MediaCacheManifest
        if let data = try? Data(contentsOf: manifestURL),
           let decoded = try? JSONDecoder().decode(MediaCacheManifest.self, from: data)
        {
            manifest = decoded
        } else {
            manifest = MediaCacheManifest()
        }

        var changed = false
        var validRelativePaths: Set<String> = []
        for (key, entry) in manifest.entries {
            if entry.pendingDeleteOnUnpin {
                try? FileManager.default.removeItem(at: fileURL(scopeDigest: scopeDigest, relativePath: entry.relativePath))
                manifest.entries.removeValue(forKey: key)
                changed = true
                continue
            }
            let url = fileURL(scopeDigest: scopeDigest, relativePath: entry.relativePath)
            guard let values = try? url.resourceValues(forKeys: [.fileSizeKey]),
                  let fileSize = values.fileSize,
                  Int64(fileSize) == entry.sizeBytes
            else {
                try? FileManager.default.removeItem(at: url)
                manifest.entries.removeValue(forKey: key)
                changed = true
                continue
            }
            validRelativePaths.insert(entry.relativePath)
        }

        for subdir in ["thumbs", "originals"] {
            let dirURL = scopeDir.appendingPathComponent(subdir, isDirectory: true)
            guard let files = try? FileManager.default.contentsOfDirectory(
                at: dirURL,
                includingPropertiesForKeys: nil,
                options: [.skipsHiddenFiles]
            ) else {
                continue
            }
            for file in files {
                let rel = "\(subdir)/\(file.lastPathComponent)"
                if !validRelativePaths.contains(rel) {
                    try? FileManager.default.removeItem(at: file)
                }
            }
        }

        manifestsByScope[scopeDigest] = manifest
        if changed {
            markDirtyAndScheduleFlush(scopeDigest: scopeDigest)
        }
    }

    internal func finalizeUnpinnedDeletions(scopeDigest: String) {
        syncDeferredDeletions(scopeDigest: scopeDigest)
    }

    internal func syncDeferredDeletions(scopeDigest: String) {
        let deleted = pinRegistry.drainDeletedKeys()
        guard !deleted.isEmpty else { return }
        for scopedKey in deleted {
            let parts = scopedKey.split(separator: "::", maxSplits: 1).map(String.init)
            guard parts.count == 2 else { continue }
            let deletedScope = parts[0]
            let entryKey = parts[1]
            if var manifest = manifestsByScope[deletedScope], manifest.entries.removeValue(forKey: entryKey) != nil {
                manifestsByScope[deletedScope] = manifest
                memoryCacheByScope[deletedScope]?.removeValue(forKey: entryKey)
                markDirtyAndScheduleFlush(scopeDigest: deletedScope)
            }
        }
        _ = scopeDigest
    }

    internal func touchDiskEntryIfPresent(scopeDigest: String, key: String, nowMs: UInt64) {
        guard var manifest = manifestsByScope[scopeDigest],
              var entry = manifest.entries[key],
              !entry.pendingDeleteOnUnpin
        else {
            return
        }
        entry.lastAccessedAtMs = nowMs
        manifest.entries[key] = entry
        manifestsByScope[scopeDigest] = manifest
        markDirtyAndScheduleFlush(scopeDigest: scopeDigest)
    }

    internal func storeInMemoryLRU(
        scopeDigest: String,
        key: String,
        kind: MediaCacheItemKind,
        data: Data,
        nowMs: UInt64
    ) {
        var map = memoryCacheByScope[scopeDigest] ?? [:]
        map[key] = MemoryCacheEntry(data: data, lastAccessedAtMs: nowMs)
        let prefix = "\(kind.rawValue)::"
        let limit = (kind == .thumbnail) ? Self.maxMemoryThumbsPerScope : Self.maxMemoryOriginalsPerScope
        let matching = map.filter { $0.key.hasPrefix(prefix) }
        if matching.count > limit {
            let oldest = matching
                .sorted { $0.value.lastAccessedAtMs < $1.value.lastAccessedAtMs }
                .prefix(matching.count - limit)
            for (staleKey, _) in oldest where staleKey != key {
                map.removeValue(forKey: staleKey)
            }
        }
        memoryCacheByScope[scopeDigest] = map
    }

    internal func markDirtyAndScheduleFlush(scopeDigest: String) {
        dirtyScopes.insert(scopeDigest)
        flushTask?.cancel()
        let delayNs = UInt64(manifestDebounceInterval * 1_000_000_000.0)
        flushTask = Task { [weak self] in
            do {
                try await Task.sleep(nanoseconds: delayNs)
            } catch {
                return
            }
            await self?.flushNow()
        }
    }

    internal func persistManifestNow(scopeDigest: String) {
        guard let manifest = manifestsByScope[scopeDigest] else { return }
        let url = manifestFileURL(scopeDigest: scopeDigest)
        guard let data = try? JSONEncoder().encode(manifest) else { return }
        _ = writeProtectedFile(data, to: url, scopeDigest: scopeDigest)
        dirtyScopes.remove(scopeDigest)
    }

    @discardableResult
    internal func writeProtectedFile(_ data: Data, to url: URL, scopeDigest: String) -> Bool {
        do {
            try FileManager.default.createDirectory(at: rootDirectory, withIntermediateDirectories: true)
            Self.excludeFromBackup(rootDirectory)
            let scopeDir = scopeDirectoryURL(scopeDigest: scopeDigest)
            try FileManager.default.createDirectory(at: scopeDir, withIntermediateDirectories: true)
            Self.excludeFromBackup(scopeDir)
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            #if os(iOS)
            try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            #else
            try data.write(to: url, options: [.atomic])
            #endif
            return true
        } catch {
            return false
        }
    }

    internal func pruneExpiredCellularCharges(in manifest: inout MediaCacheManifest, nowMs: UInt64) -> Int {
        let before = manifest.cellularCharges.count
        manifest.cellularCharges.removeAll { charge in
            nowMs > charge.timestampMs && (nowMs - charge.timestampMs) > Self.cellularBudgetWindowMs
        }
        return before - manifest.cellularCharges.count
    }

    internal func pruneExpiredStagedUploads(nowMs: UInt64) {
        stagedUploads.removeAll { staged in
            nowMs > staged.stagedAtMs && (nowMs - staged.stagedAtMs) > Self.stagedUploadTTLMs
        }
    }

    internal func activeBytesTotal(in manifest: MediaCacheManifest) -> Int64 {
        manifest.entries.values.reduce(Int64(0)) { sum, entry in
            entry.pendingDeleteOnUnpin ? sum : sum + entry.sizeBytes
        }
    }

    internal func onDiskBytesTotal(in manifest: MediaCacheManifest) -> Int64 {
        manifest.entries.values.reduce(Int64(0)) { $0 + $1.sizeBytes }
    }

    internal func scopeDirectoryURL(scopeDigest: String) -> URL {
        rootDirectory.appendingPathComponent(scopeDigest, isDirectory: true)
    }

    internal func manifestFileURL(scopeDigest: String) -> URL {
        scopeDirectoryURL(scopeDigest: scopeDigest).appendingPathComponent("manifest.json", isDirectory: false)
    }

    internal func fileURL(scopeDigest: String, relativePath: String) -> URL {
        scopeDirectoryURL(scopeDigest: scopeDigest).appendingPathComponent(relativePath, isDirectory: false)
    }

    internal static func excludeFromBackup(_ directoryURL: URL) {
        var mutable = directoryURL
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? mutable.setResourceValues(values)
    }

    internal static func entryKey(kind: MediaCacheItemKind, attachmentId: String) -> String {
        "\(kind.rawValue)::\(attachmentId)"
    }

    internal static func scopedPinKey(scopeDigest: String, entryKey: String) -> String {
        "\(scopeDigest)::\(entryKey)"
    }

    public static func currentNowMs() -> UInt64 {
        UInt64(max(0, Date().timeIntervalSince1970 * 1000.0))
    }

    public static func digestKey(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let input = trimmed.isEmpty ? "default" : trimmed
        return Data(SHA256.hash(data: Data(input.utf8))).base64URLEncodedString()
    }

    public static func normalizeMimeType(_ raw: String) -> String {
        let base = raw.lowercased().split(separator: ";").first.map(String.init) ?? ""
        return base.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    internal static func relativePath(
        for attachmentId: String,
        kind: MediaCacheItemKind,
        fileName: String,
        mimeType: String
    ) -> String {
        let idDigest = digestKey(attachmentId)
        switch kind {
        case .thumbnail:
            return "thumbs/\(idDigest).webp"
        case .original:
            let ext = safeFileExtension(fileName: fileName, mimeType: mimeType)
            return "originals/\(idDigest).\(ext)"
        }
    }

    public static func safeFileExtension(fileName: String, mimeType: String) -> String {
        let rawExt = (fileName as NSString).pathExtension.lowercased()
        let filtered = String(rawExt.unicodeScalars.filter { scalar in
            let v = scalar.value
            return (v >= 97 && v <= 122) || (v >= 48 && v <= 57)
        })
        if !filtered.isEmpty && filtered.count <= 8 {
            return filtered == "jpeg" ? "jpg" : filtered
        }
        switch normalizeMimeType(mimeType) {
        case "application/pdf": return "pdf"
        case "image/png": return "png"
        case "image/jpeg", "image/jpg": return "jpg"
        case "image/webp": return "webp"
        case "image/gif": return "gif"
        case "image/avif": return "avif"
        case "image/heic": return "heic"
        case "image/svg+xml": return "svg"
        case "text/markdown": return "md"
        case "text/plain": return "txt"
        case "application/json", "text/json": return "json"
        case "text/html": return "html"
        case "text/csv": return "csv"
        case "application/zip": return "zip"
        default: return "bin"
        }
    }
}
