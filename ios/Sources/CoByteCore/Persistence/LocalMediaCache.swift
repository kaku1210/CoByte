import Foundation

/// Scoped, file-protected local disk + memory media cache with 4-tier LRU eviction,
/// active reader leases, rolling 24h cellular budget accounting, and outbound upload staging.
public actor LocalMediaCache {
    public static let shared = LocalMediaCache()
    public static let defaultManifestDebounceInterval: TimeInterval = 2.0
    public static let cellularBudgetWindowMs: UInt64 = 24 * 3600 * 1000
    public static let protectedHotAccessWindowMs: UInt64 = 10 * 60 * 1000
    public static let stagedUploadTTLMs: UInt64 = 5 * 60 * 1000
    public static let maxStagedUploads: Int = 16

    internal static let maxMemoryThumbsPerScope = 64
    internal static let maxMemoryOriginalsPerScope = 8
    internal static let maxMemoryOriginalBytes = 16 * 1024 * 1024

    internal let rootDirectory: URL
    internal let preferences: MediaCachePreferences
    internal let manifestDebounceInterval: TimeInterval
    internal let pinRegistry = MediaPinRegistry()

    internal var manifestsByScope: [String: MediaCacheManifest] = [:]
    internal var hydratedScopes: Set<String> = []
    internal var dirtyScopes: Set<String> = []
    internal var flushTask: Task<Void, Never>?

    internal var inFlightCellularReservations: [String: [UUID: Int64]] = [:]
    internal var stagedUploads: [StagedOutboundUpload] = []
    internal var memoryCacheByScope: [String: [String: MemoryCacheEntry]] = [:]

    public init(
        rootDirectory: URL? = nil,
        preferences: MediaCachePreferences = .shared,
        manifestDebounceInterval: TimeInterval = LocalMediaCache.defaultManifestDebounceInterval
    ) {
        if let rootDirectory {
            self.rootDirectory = rootDirectory
        } else {
            let caches = FileManager.default.urls(
                for: .cachesDirectory,
                in: .userDomainMask
            ).first ?? FileManager.default.temporaryDirectory
            self.rootDirectory = caches.appendingPathComponent("CoByteMediaCache", isDirectory: true)
        }
        self.preferences = preferences
        self.manifestDebounceInterval = max(0.01, manifestDebounceInterval)
    }

    // MARK: - Reading & Active Leases

    /// Returns cached bytes from memory or disk, updating `lastAccessedAtMs` and scheduling a debounced manifest flush.
    public func readData(
        scope: String,
        attachmentId: String,
        kind: MediaCacheItemKind,
        nowMs: UInt64 = LocalMediaCache.currentNowMs()
    ) -> Data? {
        guard !attachmentId.isEmpty else { return nil }
        let scopeDigest = Self.digestKey(scope)
        let key = Self.entryKey(kind: kind, attachmentId: attachmentId)

        if var memMap = memoryCacheByScope[scopeDigest], var hit = memMap[key] {
            hit.lastAccessedAtMs = nowMs
            memMap[key] = hit
            memoryCacheByScope[scopeDigest] = memMap
            touchDiskEntryIfPresent(scopeDigest: scopeDigest, key: key, nowMs: nowMs)
            return hit.data
        }

        ensureHydrated(scopeDigest: scopeDigest)
        syncDeferredDeletions(scopeDigest: scopeDigest)

        guard var manifest = manifestsByScope[scopeDigest],
              var entry = manifest.entries[key],
              !entry.pendingDeleteOnUnpin
        else {
            return nil
        }

        let fileURL = fileURL(scopeDigest: scopeDigest, relativePath: entry.relativePath)
        guard let data = try? Data(contentsOf: fileURL) else {
            manifest.entries.removeValue(forKey: key)
            manifestsByScope[scopeDigest] = manifest
            markDirtyAndScheduleFlush(scopeDigest: scopeDigest)
            return nil
        }

        entry.lastAccessedAtMs = nowMs
        manifest.entries[key] = entry
        manifestsByScope[scopeDigest] = manifest
        markDirtyAndScheduleFlush(scopeDigest: scopeDigest)

        if kind == .thumbnail {
            storeInMemoryLRU(scopeDigest: scopeDigest, key: key, kind: kind, data: data, nowMs: nowMs)
        }
        return data
    }

    /// Reads bytes purely from the bounded in-memory LRU without touching disk.
    public func readMemoryOnlyData(
        scope: String,
        attachmentId: String,
        kind: MediaCacheItemKind,
        nowMs: UInt64 = LocalMediaCache.currentNowMs()
    ) -> Data? {
        guard !attachmentId.isEmpty else { return nil }
        let scopeDigest = Self.digestKey(scope)
        let key = Self.entryKey(kind: kind, attachmentId: attachmentId)
        guard var memMap = memoryCacheByScope[scopeDigest], var hit = memMap[key] else {
            return nil
        }
        hit.lastAccessedAtMs = nowMs
        memMap[key] = hit
        memoryCacheByScope[scopeDigest] = memMap
        return hit.data
    }

    /// Returns `true` when the item currently exists on disk (or in memory) and is not marked pending deletion.
    public func contains(scope: String, attachmentId: String, kind: MediaCacheItemKind) -> Bool {
        guard !attachmentId.isEmpty else { return false }
        let scopeDigest = Self.digestKey(scope)
        let key = Self.entryKey(kind: kind, attachmentId: attachmentId)
        if memoryCacheByScope[scopeDigest]?[key] != nil {
            return true
        }
        ensureHydrated(scopeDigest: scopeDigest)
        syncDeferredDeletions(scopeDigest: scopeDigest)
        guard let entry = manifestsByScope[scopeDigest]?.entries[key], !entry.pendingDeleteOnUnpin else {
            return false
        }
        let url = fileURL(scopeDigest: scopeDigest, relativePath: entry.relativePath)
        return FileManager.default.fileExists(atPath: url.path)
    }

    /// Acquires a pinned reader lease for an on-disk cached file so concurrent eviction defers deletion until release.
    public func acquireLease(
        scope: String,
        attachmentId: String,
        kind: MediaCacheItemKind,
        nowMs: UInt64 = LocalMediaCache.currentNowMs()
    ) -> MediaCacheFileLease? {
        guard !attachmentId.isEmpty else { return nil }
        let scopeDigest = Self.digestKey(scope)
        let key = Self.entryKey(kind: kind, attachmentId: attachmentId)
        ensureHydrated(scopeDigest: scopeDigest)
        syncDeferredDeletions(scopeDigest: scopeDigest)

        guard var manifest = manifestsByScope[scopeDigest],
              var entry = manifest.entries[key],
              !entry.pendingDeleteOnUnpin
        else {
            return nil
        }

        let url = fileURL(scopeDigest: scopeDigest, relativePath: entry.relativePath)
        guard FileManager.default.fileExists(atPath: url.path) else {
            manifest.entries.removeValue(forKey: key)
            manifestsByScope[scopeDigest] = manifest
            markDirtyAndScheduleFlush(scopeDigest: scopeDigest)
            return nil
        }

        entry.lastAccessedAtMs = nowMs
        manifest.entries[key] = entry
        manifestsByScope[scopeDigest] = manifest
        markDirtyAndScheduleFlush(scopeDigest: scopeDigest)

        let scopedKey = Self.scopedPinKey(scopeDigest: scopeDigest, entryKey: key)
        pinRegistry.increment(scopedKey: scopedKey)
        let registry = pinRegistry

        return MediaCacheFileLease(
            fileURL: url,
            attachmentId: attachmentId,
            kind: kind,
            onReleaseSync: {
                _ = registry.decrementAndDeleteIfDeferred(scopedKey: scopedKey)
            },
            onReleaseAsync: { [weak self] in
                await self?.finalizeUnpinnedDeletions(scopeDigest: scopeDigest)
            }
        )
    }

    // MARK: - Metrics & Rolling 24h Cellular Budget

    public func stats(
        scope: String,
        nowMs: UInt64 = LocalMediaCache.currentNowMs()
    ) -> MediaCacheScopeStats {
        let scopeDigest = Self.digestKey(scope)
        ensureHydrated(scopeDigest: scopeDigest)
        syncDeferredDeletions(scopeDigest: scopeDigest)

        var manifest = manifestsByScope[scopeDigest] ?? MediaCacheManifest()
        if pruneExpiredCellularCharges(in: &manifest, nowMs: nowMs) > 0 {
            manifestsByScope[scopeDigest] = manifest
            markDirtyAndScheduleFlush(scopeDigest: scopeDigest)
        }

        var originalsBytes: Int64 = 0
        var thumbnailsBytes: Int64 = 0
        var originalsCount = 0
        var thumbnailsCount = 0
        for entry in manifest.entries.values where !entry.pendingDeleteOnUnpin {
            switch entry.kind {
            case .original:
                originalsBytes += entry.sizeBytes
                originalsCount += 1
            case .thumbnail:
                thumbnailsBytes += entry.sizeBytes
                thumbnailsCount += 1
            }
        }
        let cellular24h = manifest.cellularCharges.reduce(Int64(0)) { $0 + $1.bytes }
        return MediaCacheScopeStats(
            originalsBytes: originalsBytes,
            thumbnailsBytes: thumbnailsBytes,
            originalsCount: originalsCount,
            thumbnailsCount: thumbnailsCount,
            cellularPrefetchUsed24hBytes: cellular24h
        )
    }

    /// Reserves bytes from the rolling 24h cellular auto-prefetch budget; returns `nil` if the cap would be exceeded.
    public func reserveCellularPrefetch(
        scope: String,
        bytes: Int64,
        capBytes: Int64,
        nowMs: UInt64 = LocalMediaCache.currentNowMs()
    ) -> UUID? {
        guard bytes > 0, capBytes > 0 else { return nil }
        let scopeDigest = Self.digestKey(scope)
        ensureHydrated(scopeDigest: scopeDigest)

        var manifest = manifestsByScope[scopeDigest] ?? MediaCacheManifest()
        if pruneExpiredCellularCharges(in: &manifest, nowMs: nowMs) > 0 {
            manifestsByScope[scopeDigest] = manifest
            markDirtyAndScheduleFlush(scopeDigest: scopeDigest)
        }

        let used = manifest.cellularCharges.reduce(Int64(0)) { $0 + $1.bytes }
        let reserved = (inFlightCellularReservations[scopeDigest] ?? [:]).values.reduce(Int64(0), +)
        guard used + reserved + bytes <= capBytes else {
            return nil
        }

        let reservationId = UUID()
        var map = inFlightCellularReservations[scopeDigest] ?? [:]
        map[reservationId] = bytes
        inFlightCellularReservations[scopeDigest] = map
        return reservationId
    }

    public func commitCellularPrefetch(
        scope: String,
        reservationId: UUID,
        actualBytes: Int64,
        nowMs: UInt64 = LocalMediaCache.currentNowMs()
    ) {
        let scopeDigest = Self.digestKey(scope)
        ensureHydrated(scopeDigest: scopeDigest)
        inFlightCellularReservations[scopeDigest]?.removeValue(forKey: reservationId)

        guard actualBytes > 0 else { return }
        var manifest = manifestsByScope[scopeDigest] ?? MediaCacheManifest()
        _ = pruneExpiredCellularCharges(in: &manifest, nowMs: nowMs)
        manifest.cellularCharges.append(CellularPrefetchCharge(timestampMs: nowMs, bytes: actualBytes))
        manifestsByScope[scopeDigest] = manifest
        markDirtyAndScheduleFlush(scopeDigest: scopeDigest)
    }

    public func refundCellularPrefetch(scope: String, reservationId: UUID) {
        let scopeDigest = Self.digestKey(scope)
        inFlightCellularReservations[scopeDigest]?.removeValue(forKey: reservationId)
    }

    // MARK: - Outbound Upload Staging (0-Redownload Promotion)

    public func stageOutboundUpload(
        data: Data,
        scope: String,
        threadId: String,
        fileName: String,
        mimeType: String,
        maxCacheBytes: Int64? = nil,
        nowMs: UInt64 = LocalMediaCache.currentNowMs()
    ) {
        guard !data.isEmpty, !threadId.isEmpty else { return }
        pruneExpiredStagedUploads(nowMs: nowMs)
        let cap = maxCacheBytes ?? preferences.maxCacheBytes
        let ceiling = MediaCachePreferences.singleFileCeilingBytes(forMaxCacheBytes: cap)
        guard ceiling > 0, Int64(data.count) <= ceiling else { return }

        stagedUploads.append(
            StagedOutboundUpload(
                scopeDigest: Self.digestKey(scope),
                threadId: threadId,
                fileName: fileName,
                normalizedMimeType: Self.normalizeMimeType(mimeType),
                sizeBytes: data.count,
                data: data,
                stagedAtMs: nowMs
            )
        )
        if stagedUploads.count > Self.maxStagedUploads {
            stagedUploads.removeFirst(stagedUploads.count - Self.maxStagedUploads)
        }
    }

    /// Matches echoed attachments against staged outbound uploads `(sizeBytes, mimeType, fileName)` FIFO and caches them locally.
    @discardableResult
    public func promoteStagedUploads(
        for attachments: [RelayAttachmentItem],
        scope: String,
        threadId: String,
        messageId: String?,
        evictionContext: MediaEvictionContext,
        nowMs: UInt64? = nil
    ) -> Int {
        guard !attachments.isEmpty, !threadId.isEmpty else { return 0 }
        let effectiveNowMs = nowMs ?? evictionContext.nowMs
        pruneExpiredStagedUploads(nowMs: effectiveNowMs)
        let scopeDigest = Self.digestKey(scope)
        var promoted = 0

        for item in attachments {
            if contains(scope: scope, attachmentId: item.id, kind: .original) {
                continue
            }
            let targetMime = Self.normalizeMimeType(item.mimeType)
            guard let index = stagedUploads.firstIndex(where: { staged in
                staged.scopeDigest == scopeDigest
                    && staged.threadId == threadId
                    && staged.sizeBytes == item.sizeBytes
                    && staged.normalizedMimeType == targetMime
                    && staged.fileName == item.name
            }) else {
                continue
            }

            let staged = stagedUploads.remove(at: index)
            if store(
                data: staged.data,
                scope: scope,
                attachmentId: item.id,
                kind: .original,
                threadId: threadId,
                messageId: messageId,
                fileName: item.name,
                mimeType: item.mimeType,
                reason: .userInitiated,
                evictionContext: evictionContext,
                nowMs: effectiveNowMs
            ) {
                promoted += 1
            }
        }
        return promoted
    }

    // MARK: - Flush & Clear

    public func flushNow() {
        flushTask?.cancel()
        flushTask = nil
        let pending = dirtyScopes
        dirtyScopes.removeAll(keepingCapacity: true)
        for scopeDigest in pending {
            persistManifestNow(scopeDigest: scopeDigest)
        }
    }

    public func clearAsync(scope: String) {
        let scopeDigest = Self.digestKey(scope)
        manifestsByScope.removeValue(forKey: scopeDigest)
        hydratedScopes.remove(scopeDigest)
        dirtyScopes.remove(scopeDigest)
        inFlightCellularReservations.removeValue(forKey: scopeDigest)
        memoryCacheByScope.removeValue(forKey: scopeDigest)
        stagedUploads.removeAll { $0.scopeDigest == scopeDigest }
        pinRegistry.clearScope(prefix: "\(scopeDigest)::")
        try? FileManager.default.removeItem(at: scopeDirectoryURL(scopeDigest: scopeDigest))
    }

    public func clearAllAsync() {
        flushTask?.cancel()
        flushTask = nil
        manifestsByScope.removeAll()
        hydratedScopes.removeAll()
        dirtyScopes.removeAll()
        inFlightCellularReservations.removeAll()
        memoryCacheByScope.removeAll()
        stagedUploads.removeAll()
        pinRegistry.clearAll()
        try? FileManager.default.removeItem(at: rootDirectory)
    }
}
