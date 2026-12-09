import Foundation

extension LocalMediaCache {
    // MARK: - Write Admission, 4-Tier Eviction & Trim

    /// Returns `true` if background `autoPrefetch` can admit `incomingBytes` by evicting only Tier A and Tier B.
    public func canAdmitAutoPrefetch(
        scope: String,
        incomingBytes: Int64,
        context: MediaEvictionContext
    ) -> Bool {
        guard context.maxCacheBytes > 0, incomingBytes > 0 else { return false }
        let ceiling = MediaCachePreferences.singleFileCeilingBytes(forMaxCacheBytes: context.maxCacheBytes)
        guard incomingBytes <= ceiling else { return false }

        let scopeDigest = Self.digestKey(scope)
        ensureHydrated(scopeDigest: scopeDigest)
        syncDeferredDeletions(scopeDigest: scopeDigest)

        let manifest = manifestsByScope[scopeDigest] ?? MediaCacheManifest()
        let activeBytes = activeBytesTotal(in: manifest)
        if activeBytes + incomingBytes <= context.maxCacheBytes {
            return true
        }
        let tiers = classifyTiers(in: manifest, context: context)
        let evictableAB = (tiers.tierA + tiers.tierB).reduce(Int64(0)) { $0 + $1.sizeBytes }
        return (activeBytes + incomingBytes - evictableAB) <= context.maxCacheBytes
    }

    /// Stores a thumbnail or original attachment using 4-tier write admission policy.
    /// Returns `true` if persisted to disk (or memory-only when `maxCacheBytes == 0` and `.userInitiated`).
    @discardableResult
    public func store(
        data: Data,
        scope: String,
        attachmentId: String,
        kind: MediaCacheItemKind,
        threadId: String,
        messageId: String? = nil,
        fileName: String,
        mimeType: String,
        reason: MediaWriteReason,
        evictionContext: MediaEvictionContext,
        nowMs: UInt64? = nil
    ) -> Bool {
        guard !attachmentId.isEmpty, !data.isEmpty else { return false }
        let effectiveNowMs = nowMs ?? evictionContext.nowMs
        let scopeDigest = Self.digestKey(scope)
        let key = Self.entryKey(kind: kind, attachmentId: attachmentId)
        let incomingBytes = Int64(data.count)

        if evictionContext.maxCacheBytes <= 0 {
            if reason == .userInitiated {
                storeInMemoryLRU(
                    scopeDigest: scopeDigest,
                    key: key,
                    kind: kind,
                    data: data,
                    nowMs: effectiveNowMs
                )
                return true
            }
            return false
        }

        let ceiling = MediaCachePreferences.singleFileCeilingBytes(forMaxCacheBytes: evictionContext.maxCacheBytes)
        if kind == .original && incomingBytes > ceiling {
            if reason == .userInitiated && incomingBytes <= Int64(Self.maxMemoryOriginalBytes) {
                storeInMemoryLRU(
                    scopeDigest: scopeDigest,
                    key: key,
                    kind: kind,
                    data: data,
                    nowMs: effectiveNowMs
                )
            }
            return false
        }

        ensureHydrated(scopeDigest: scopeDigest)
        syncDeferredDeletions(scopeDigest: scopeDigest)

        var manifest = manifestsByScope[scopeDigest] ?? MediaCacheManifest()
        let existingEntry = manifest.entries[key]
        let existingBytes = (existingEntry?.pendingDeleteOnUnpin == false) ? (existingEntry?.sizeBytes ?? 0) : 0
        let deltaBytes = incomingBytes - existingBytes
        let activeBytes = activeBytesTotal(in: manifest)

        if activeBytes + deltaBytes > evictionContext.maxCacheBytes {
            let tiers = classifyTiers(in: manifest, context: evictionContext, excludingKey: key)
            let allowedCandidates: [MediaCacheEntry]
            switch reason {
            case .autoPrefetch:
                let tierAB = tiers.tierA + tiers.tierB
                let evictableAB = tierAB.reduce(Int64(0)) { $0 + $1.sizeBytes }
                guard (activeBytes + deltaBytes - evictableAB) <= evictionContext.maxCacheBytes else {
                    return false
                }
                allowedCandidates = tierAB
            case .userInitiated:
                allowedCandidates = tiers.tierA + tiers.tierB + tiers.tierC + tiers.tierD
            }

            let targetBeforeWrite = max(0, evictionContext.maxCacheBytes - incomingBytes)
            _ = evictCandidates(
                allowedCandidates,
                in: &manifest,
                scopeDigest: scopeDigest,
                targetActiveBytes: targetBeforeWrite,
                initialActiveBytes: activeBytes - existingBytes
            )
            manifestsByScope[scopeDigest] = manifest
        }

        let scopedKey = Self.scopedPinKey(scopeDigest: scopeDigest, entryKey: key)
        pinRegistry.cancelPendingDelete(scopedKey: scopedKey)

        let relativePath = Self.relativePath(for: attachmentId, kind: kind, fileName: fileName, mimeType: mimeType)
        let targetURL = fileURL(scopeDigest: scopeDigest, relativePath: relativePath)
        guard writeProtectedFile(data, to: targetURL, scopeDigest: scopeDigest) else {
            return false
        }

        if let oldPath = existingEntry?.relativePath, oldPath != relativePath {
            try? FileManager.default.removeItem(at: fileURL(scopeDigest: scopeDigest, relativePath: oldPath))
        }

        manifest.entries[key] = MediaCacheEntry(
            attachmentId: attachmentId,
            kind: kind,
            threadId: threadId,
            messageId: messageId,
            fileName: fileName,
            mimeType: mimeType,
            relativePath: relativePath,
            sizeBytes: incomingBytes,
            createdAtMs: existingEntry?.createdAtMs ?? effectiveNowMs,
            lastAccessedAtMs: effectiveNowMs,
            pendingDeleteOnUnpin: false
        )
        manifestsByScope[scopeDigest] = manifest
        markDirtyAndScheduleFlush(scopeDigest: scopeDigest)

        if kind == .thumbnail {
            storeInMemoryLRU(scopeDigest: scopeDigest, key: key, kind: kind, data: data, nowMs: effectiveNowMs)
        }
        return true
    }

    /// Deterministically trims cached files in `scope` down to `targetBytes` using Tier A -> B -> C -> D order.
    @discardableResult
    public func trim(
        scope: String,
        toTargetBytes targetBytes: Int64,
        context: MediaEvictionContext
    ) -> MediaTrimResult {
        let clampedTarget = max(0, targetBytes)
        let scopeDigest = Self.digestKey(scope)
        ensureHydrated(scopeDigest: scopeDigest)
        syncDeferredDeletions(scopeDigest: scopeDigest)

        var manifest = manifestsByScope[scopeDigest] ?? MediaCacheManifest()
        let activeBytes = activeBytesTotal(in: manifest)
        guard activeBytes > clampedTarget else {
            return MediaTrimResult(
                freedBytes: 0,
                remainingBytes: onDiskBytesTotal(in: manifest),
                evictedCount: 0,
                deferredPinnedBytes: 0
            )
        }

        let tiers = classifyTiers(in: manifest, context: context)
        let ordered = tiers.tierA + tiers.tierB + tiers.tierC + tiers.tierD
        let outcome = evictCandidates(
            ordered,
            in: &manifest,
            scopeDigest: scopeDigest,
            targetActiveBytes: clampedTarget,
            initialActiveBytes: activeBytes
        )

        if clampedTarget == 0 {
            memoryCacheByScope.removeValue(forKey: scopeDigest)
        }

        manifestsByScope[scopeDigest] = manifest
        persistManifestNow(scopeDigest: scopeDigest)

        return MediaTrimResult(
            freedBytes: outcome.freedBytes,
            remainingBytes: onDiskBytesTotal(in: manifest),
            evictedCount: outcome.evictedCount,
            deferredPinnedBytes: outcome.deferredPinnedBytes
        )
    }

    // MARK: - Tier Classification & Candidate Eviction

    internal func classifyTiers(
        in manifest: MediaCacheManifest,
        context: MediaEvictionContext,
        excludingKey: String? = nil
    ) -> (tierA: [MediaCacheEntry], tierB: [MediaCacheEntry], tierC: [MediaCacheEntry], tierD: [MediaCacheEntry]) {
        let candidates = manifest.entries.values.filter { !$0.pendingDeleteOnUnpin && $0.entryKey != excludingKey }
        let originals = candidates.filter { $0.kind == .original }
        let thumbnails = candidates.filter { $0.kind == .thumbnail }

        let protectedBudget = max(0, context.maxCacheBytes / 2)
        var protectedCandidates: [MediaCacheEntry] = []
        var nonProtectedOriginals: [MediaCacheEntry] = []

        for entry in originals {
            let isForegroundRecent = context.foregroundRecentAttachmentIds.contains(entry.attachmentId)
            let isHotRecentAccess =
                context.hotThreadIds.contains(entry.threadId)
                && context.nowMs >= entry.lastAccessedAtMs
                && (context.nowMs - entry.lastAccessedAtMs) <= Self.protectedHotAccessWindowMs
            if isForegroundRecent || isHotRecentAccess {
                protectedCandidates.append(entry)
            } else {
                nonProtectedOriginals.append(entry)
            }
        }

        protectedCandidates.sort { lhs, rhs in
            let lFg = context.foregroundRecentAttachmentIds.contains(lhs.attachmentId)
            let rFg = context.foregroundRecentAttachmentIds.contains(rhs.attachmentId)
            if lFg != rFg { return lFg && !rFg }
            if lhs.lastAccessedAtMs != rhs.lastAccessedAtMs { return lhs.lastAccessedAtMs > rhs.lastAccessedAtMs }
            return lhs.attachmentId < rhs.attachmentId
        }

        var tierC: [MediaCacheEntry] = []
        var tierB: [MediaCacheEntry] = []
        var protectedBytes: Int64 = 0
        for entry in protectedCandidates {
            if protectedBytes + entry.sizeBytes <= protectedBudget {
                tierC.append(entry)
                protectedBytes += entry.sizeBytes
            } else {
                tierB.append(entry)
            }
        }

        var tierA: [MediaCacheEntry] = []
        for entry in nonProtectedOriginals {
            if context.hotThreadIds.contains(entry.threadId) {
                tierB.append(entry)
            } else {
                tierA.append(entry)
            }
        }

        tierA.sort { Self.compareByOldestThenLargest($0, $1) }
        tierB.sort { Self.compareByOldestThenLargest($0, $1) }
        tierC.sort { lhs, rhs in
            let lIsFg = (lhs.threadId == context.foregroundThreadId) ? 1 : 0
            let rIsFg = (rhs.threadId == context.foregroundThreadId) ? 1 : 0
            if lIsFg != rIsFg { return lIsFg < rIsFg }
            return Self.compareByOldestThenLargest(lhs, rhs)
        }
        let tierD = thumbnails.sorted { lhs, rhs in
            let lHot = context.hotThreadIds.contains(lhs.threadId) ? 1 : 0
            let rHot = context.hotThreadIds.contains(rhs.threadId) ? 1 : 0
            if lHot != rHot { return lHot < rHot }
            if lhs.lastAccessedAtMs != rhs.lastAccessedAtMs { return lhs.lastAccessedAtMs < rhs.lastAccessedAtMs }
            return lhs.attachmentId < rhs.attachmentId
        }
        return (tierA, tierB, tierC, tierD)
    }

    internal func evictCandidates(
        _ candidates: [MediaCacheEntry],
        in manifest: inout MediaCacheManifest,
        scopeDigest: String,
        targetActiveBytes: Int64,
        initialActiveBytes: Int64
    ) -> (freedBytes: Int64, evictedCount: Int, deferredPinnedBytes: Int64) {
        var remainingActive = initialActiveBytes
        var freedBytes: Int64 = 0
        var evictedCount = 0
        var deferredPinnedBytes: Int64 = 0

        for candidate in candidates {
            guard remainingActive > targetActiveBytes else { break }
            let key = candidate.entryKey
            guard var entry = manifest.entries[key], !entry.pendingDeleteOnUnpin else { continue }
            let url = fileURL(scopeDigest: scopeDigest, relativePath: entry.relativePath)
            let scopedKey = Self.scopedPinKey(scopeDigest: scopeDigest, entryKey: key)

            if pinRegistry.markPendingDelete(scopedKey: scopedKey, fileURL: url) {
                entry.pendingDeleteOnUnpin = true
                manifest.entries[key] = entry
                deferredPinnedBytes += entry.sizeBytes
                remainingActive -= entry.sizeBytes
            } else {
                try? FileManager.default.removeItem(at: url)
                manifest.entries.removeValue(forKey: key)
                memoryCacheByScope[scopeDigest]?.removeValue(forKey: key)
                freedBytes += entry.sizeBytes
                evictedCount += 1
                remainingActive -= entry.sizeBytes
            }
        }
        return (freedBytes, evictedCount, deferredPinnedBytes)
    }

    internal static func compareByOldestThenLargest(_ lhs: MediaCacheEntry, _ rhs: MediaCacheEntry) -> Bool {
        if lhs.lastAccessedAtMs != rhs.lastAccessedAtMs {
            return lhs.lastAccessedAtMs < rhs.lastAccessedAtMs
        }
        if lhs.sizeBytes != rhs.sizeBytes {
            return lhs.sizeBytes > rhs.sizeBytes
        }
        return lhs.attachmentId < rhs.attachmentId
    }
}
