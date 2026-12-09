import Foundation
import XCTest
@testable import CoByteCore

final class LocalMediaCacheTests: XCTestCase {
    private let mib: Int64 = 1024 * 1024

    private func makeIsolatedTempDir(_ prefix: String) -> URL {
        FileManager.default.temporaryDirectory
            .appendingPathComponent("\(prefix)-\(UUID().uuidString)", isDirectory: true)
    }

    private func makeIsolatedPreferences(
        suiteSuffix: String,
        cacheCap: MediaCacheCapOption = .mb256,
        cellularCap: CellularPrefetchCapOption = .mb50
    ) -> MediaCachePreferences {
        let suiteName = "eat.didyou.cobyte.tests.media.\(suiteSuffix).\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        let prefs = MediaCachePreferences(defaults: defaults, appGroupIdentifier: nil)
        prefs.cacheCap = cacheCap
        prefs.cellularPrefetchCap = cellularCap
        return prefs
    }

    // MARK: - AC-1: HotThreadTracker Signals, Untouched PC Filtering & Top-4 Cap

    func testHotThreadTrackerSignalsLiveDwellUntouchedPCExclusionAndTopFourCap() {
        let tracker = HotThreadTracker()
        let scope = "scope-ac1"
        let baseNow: UInt64 = 1_750_000_000_000

        // 1. Freshly entered cold thread (< 20s dwell, 1 open, no action, not running) is foreground, NOT yet hot.
        tracker.recordThreadEnter(scope: scope, threadId: "thr-dwell", nowMs: baseNow)
        XCTAssertEqual(tracker.foregroundThreadId(scope: scope), "thr-dwell")
        XCTAssertFalse(tracker.isHot(scope: scope, threadId: "thr-dwell", nowMs: baseNow + 10_000))

        // 2. Live ongoing dwell >= 20s promotes foreground thread to HotSet without needing to leave.
        XCTAssertTrue(tracker.isHot(scope: scope, threadId: "thr-dwell", nowMs: baseNow + 20_000))
        tracker.recordThreadLeave(scope: scope, threadId: "thr-dwell", nowMs: baseNow + 25_000)
        XCTAssertTrue(tracker.isHot(scope: scope, threadId: "thr-dwell", nowMs: baseNow + 60_000))

        // 3. Re-opening a thread >= 2 times within 15m promotes it immediately.
        tracker.recordThreadEnter(scope: scope, threadId: "thr-reopen", nowMs: baseNow + 30_000)
        tracker.recordThreadLeave(scope: scope, threadId: "thr-reopen", nowMs: baseNow + 32_000)
        XCTAssertFalse(tracker.isHot(scope: scope, threadId: "thr-reopen", nowMs: baseNow + 33_000))
        tracker.recordThreadEnter(scope: scope, threadId: "thr-reopen", nowMs: baseNow + 35_000)
        XCTAssertTrue(tracker.isHot(scope: scope, threadId: "thr-reopen", nowMs: baseNow + 35_000))
        tracker.recordThreadLeave(scope: scope, threadId: "thr-reopen", nowMs: baseNow + 36_000)

        // 4. Explicit user interaction (send/approval/question/secret) qualifies for 45m, expires after 45m.
        tracker.recordUserInteraction(scope: scope, threadId: "thr-action", nowMs: baseNow + 40_000)
        XCTAssertTrue(tracker.isHot(scope: scope, threadId: "thr-action", nowMs: baseNow + 40_000 + 44 * 60_000))
        XCTAssertFalse(tracker.isHot(scope: scope, threadId: "thr-action", nowMs: baseNow + 40_000 + 46 * 60_000))

        // 5. Untouched PC background running thread MUST NOT enter HotSet.
        tracker.recordShellThreadState(
            scope: scope,
            threadId: "thr-pc-untouched",
            isRunning: true,
            isArchived: false,
            nowMs: baseNow + 50_000
        )
        XCTAssertFalse(tracker.isHot(scope: scope, threadId: "thr-pc-untouched", nowMs: baseNow + 55_000))

        // 6. Device-touched thread within 24h qualifies while running and for 10m after completion.
        tracker.recordThreadEnter(scope: scope, threadId: "thr-running", nowMs: baseNow + 50_000)
        tracker.recordThreadLeave(scope: scope, threadId: "thr-running", nowMs: baseNow + 51_000)
        tracker.recordShellThreadState(
            scope: scope,
            threadId: "thr-running",
            isRunning: true,
            isArchived: false,
            nowMs: baseNow + 52_000
        )
        XCTAssertTrue(tracker.isHot(scope: scope, threadId: "thr-running", nowMs: baseNow + 55_000))
        tracker.recordShellThreadState(
            scope: scope,
            threadId: "thr-running",
            isRunning: false,
            isArchived: false,
            nowMs: baseNow + 60_000
        )
        XCTAssertTrue(tracker.isHot(scope: scope, threadId: "thr-running", nowMs: baseNow + 60_000 + 9 * 60_000))
        XCTAssertFalse(tracker.isHot(scope: scope, threadId: "thr-running", nowMs: baseNow + 60_000 + 11 * 60_000))

        // 7. Archived thread is excluded immediately.
        tracker.recordShellThreadState(
            scope: scope,
            threadId: "thr-reopen",
            isRunning: false,
            isArchived: true,
            nowMs: baseNow + 61_000
        )
        XCTAssertFalse(tracker.isHot(scope: scope, threadId: "thr-reopen", nowMs: baseNow + 62_000))

        // 8. Top-4 cap keeps foreground first + 3 most recent hot threads.
        let capNow = baseNow + 100_000
        for index in 1...6 {
            tracker.recordUserInteraction(
                scope: scope,
                threadId: "thr-cap-\(index)",
                nowMs: capNow + UInt64(index) * 1_000
            )
        }
        tracker.recordThreadEnter(scope: scope, threadId: "thr-cap-1", nowMs: capNow + 7_000)
        let hotTop4 = tracker.hotThreadIds(scope: scope, nowMs: capNow + 7_000)
        XCTAssertEqual(hotTop4.count, 4)
        XCTAssertEqual(hotTop4.first, "thr-cap-1")
        XCTAssertEqual(Set(hotTop4), Set(["thr-cap-1", "thr-cap-6", "thr-cap-5", "thr-cap-4"]))
    }

    // MARK: - AC-3: Outbound Upload Staging & FIFO 3-Tuple Promotion

    func testOutboundUploadStagingAndPromotionServesOfflineWithZeroNetwork() async throws {
        let tempDir = makeIsolatedTempDir("CoByteMediaStage")
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let prefs = makeIsolatedPreferences(suiteSuffix: "ac3")
        let cache = LocalMediaCache(rootDirectory: tempDir, preferences: prefs, manifestDebounceInterval: 0.05)
        let tracker = HotThreadTracker()
        let coordinator = MediaTransferCoordinator(
            cache: cache,
            hotThreadTracker: tracker,
            snapshotCache: LocalSnapshotCache(rootDirectory: tempDir.appendingPathComponent("snaps")),
            preferences: prefs
        )

        let scope = "scope-ac3"
        let threadId = "thr-upload"
        let nowMs: UInt64 = 1_750_000_100_000
        let firstPayload = Data("first-image-bytes-123456".utf8)
        let secondPayload = Data("second-image-bytes-65432".utf8)
        XCTAssertEqual(firstPayload.count, secondPayload.count)

        await cache.stageOutboundUpload(
            data: firstPayload,
            scope: scope,
            threadId: threadId,
            fileName: "photo.jpg",
            mimeType: "IMAGE/JPEG; charset=utf-8",
            nowMs: nowMs
        )
        await cache.stageOutboundUpload(
            data: secondPayload,
            scope: scope,
            threadId: threadId,
            fileName: "photo.jpg",
            mimeType: "image/jpeg",
            nowMs: nowMs + 10
        )

        let echoedAttachments = [
            RelayAttachmentItem(
                id: "att-server-1",
                name: "photo.jpg",
                mimeType: "image/jpeg",
                sizeBytes: firstPayload.count
            ),
            RelayAttachmentItem(
                id: "att-server-2",
                name: "photo.jpg",
                mimeType: "image/jpeg",
                sizeBytes: secondPayload.count
            ),
        ]

        let context = MediaEvictionContext(maxCacheBytes: prefs.maxCacheBytes, nowMs: nowMs + 100)
        let promotedCount = await cache.promoteStagedUploads(
            for: echoedAttachments,
            scope: scope,
            threadId: threadId,
            messageId: "msg-1",
            evictionContext: context,
            nowMs: nowMs + 100
        )
        XCTAssertEqual(promotedCount, 2)

        // Serving offline (`connector: nil`) must return FIFO-matched payloads with 0 media.chunk calls.
        let (loaded1, lease1) = try await coordinator.loadOriginal(
            item: RelayAttachmentItem(id: "att-server-1", name: "photo.jpg", mimeType: "image/jpeg", sizeBytes: firstPayload.count),
            scope: scope,
            threadId: threadId,
            connector: nil
        )
        defer { lease1?.release() }
        XCTAssertEqual(loaded1, firstPayload)
        XCTAssertEqual(lease1?.fileURL.pathExtension, "jpg")

        let (loaded2, lease2) = try await coordinator.loadOriginal(
            item: RelayAttachmentItem(id: "att-server-2", name: "photo.jpg", mimeType: "image/jpeg", sizeBytes: secondPayload.count),
            scope: scope,
            threadId: threadId,
            connector: nil
        )
        defer { lease2?.release() }
        XCTAssertEqual(loaded2, secondPayload)
    }

    // MARK: - AC-5: 4-Tier Eviction, Auto-Prefetch Guard, Trim-to-Target, Leases & Reconciliation

    func testFourTierEvictionAutoPrefetchProtectionAndTrimToTargetSize() async throws {
        let tempDir = makeIsolatedTempDir("CoByteMediaEviction")
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let prefs = makeIsolatedPreferences(suiteSuffix: "ac5-evict", cacheCap: .mb256)
        let cache = LocalMediaCache(rootDirectory: tempDir, preferences: prefs, manifestDebounceInterval: 0.05)
        let scope = "scope-evict"
        let nowMs: UInt64 = 1_750_000_500_000
        let blob15MB = Data(repeating: 0x33, count: Int(15 * mib))
        let blob1MB = Data(repeating: 0x44, count: Int(1 * mib))

        let fullContext = MediaEvictionContext(
            hotThreadIds: ["thr-fg", "thr-hot-bg"],
            foregroundThreadId: "thr-fg",
            foregroundRecentAttachmentIds: ["att-fg-recent"],
            maxCacheBytes: 256 * mib,
            nowMs: nowMs
        )

        // Tier A: 4 Cold originals (60 MiB)
        for index in 1...4 {
            let stored = await cache.store(
                data: blob15MB,
                scope: scope,
                attachmentId: "att-cold-\(index)",
                kind: .original,
                threadId: "thr-cold-\(index)",
                fileName: "cold-\(index).png",
                mimeType: "image/png",
                reason: .userInitiated,
                evictionContext: fullContext,
                nowMs: nowMs - UInt64(60 - index) * 60_000
            )
            XCTAssertTrue(stored)
        }

        // Tier B: 3 Older Hot originals (45 MiB, last accessed 30m ago > 10m protection window)
        for index in 1...3 {
            let stored = await cache.store(
                data: blob15MB,
                scope: scope,
                attachmentId: "att-hot-old-\(index)",
                kind: .original,
                threadId: "thr-hot-bg",
                fileName: "hot-old-\(index).png",
                mimeType: "image/png",
                reason: .userInitiated,
                evictionContext: fullContext,
                nowMs: nowMs - UInt64(35 - index) * 60_000
            )
            XCTAssertTrue(stored)
        }

        // Tier C: Protected Active Window (2 x 15 MiB = 30 MiB: 1 foreground recent + 1 non-fg hot accessed 1m ago)
        let storedFgRecent = await cache.store(
            data: blob15MB,
            scope: scope,
            attachmentId: "att-fg-recent",
            kind: .original,
            threadId: "thr-fg",
            fileName: "fg-recent.png",
            mimeType: "image/png",
            reason: .userInitiated,
            evictionContext: fullContext,
            nowMs: nowMs - 20_000
        )
        XCTAssertTrue(storedFgRecent)
        let storedHotActive = await cache.store(
            data: blob15MB,
            scope: scope,
            attachmentId: "att-hot-active",
            kind: .original,
            threadId: "thr-hot-bg",
            fileName: "hot-active.png",
            mimeType: "image/png",
            reason: .userInitiated,
            evictionContext: fullContext,
            nowMs: nowMs - 60_000
        )
        XCTAssertTrue(storedHotActive)

        // Tier D: 2 Thumbnails (2 MiB)
        let storedThumbFg = await cache.store(
            data: blob1MB,
            scope: scope,
            attachmentId: "att-fg-recent",
            kind: .thumbnail,
            threadId: "thr-fg",
            fileName: "fg-recent.png",
            mimeType: "image/png",
            reason: .userInitiated,
            evictionContext: fullContext,
            nowMs: nowMs - 10_000
        )
        XCTAssertTrue(storedThumbFg)
        let storedThumbHot = await cache.store(
            data: blob1MB,
            scope: scope,
            attachmentId: "att-hot-active",
            kind: .thumbnail,
            threadId: "thr-hot-bg",
            fileName: "hot-active.png",
            mimeType: "image/png",
            reason: .userInitiated,
            evictionContext: fullContext,
            nowMs: nowMs - 10_000
        )
        XCTAssertTrue(storedThumbHot)

        let initialStats = await cache.stats(scope: scope, nowMs: nowMs)
        XCTAssertEqual(initialStats.totalBytes, 137 * mib)

        // 1. Trim to 100 MiB: evicts Cold Tier A first; 100% of Tier C Protected Active Window & Tier D survive.
        let trim100 = await cache.trim(scope: scope, toTargetBytes: 100 * mib, context: fullContext)
        XCTAssertLessThanOrEqual(trim100.remainingBytes, 100 * mib)
        XCTAssertGreaterThanOrEqual(trim100.freedBytes, 37 * mib)
        let after100 = (
            cold1: await cache.contains(scope: scope, attachmentId: "att-cold-1", kind: .original),
            fg: await cache.contains(scope: scope, attachmentId: "att-fg-recent", kind: .original),
            hotActive: await cache.contains(scope: scope, attachmentId: "att-hot-active", kind: .original),
            thumbFg: await cache.contains(scope: scope, attachmentId: "att-fg-recent", kind: .thumbnail),
            thumbHot: await cache.contains(scope: scope, attachmentId: "att-hot-active", kind: .thumbnail)
        )
        XCTAssertFalse(after100.cold1)
        XCTAssertTrue(after100.fg && after100.hotActive && after100.thumbFg && after100.thumbHot)

        // 2. Trim to 25 MiB: drains Tier A & B, then enters Tier C evicting non-fg hot BEFORE foreground, preserving Tier D thumbs.
        let trim25 = await cache.trim(scope: scope, toTargetBytes: 25 * mib, context: fullContext)
        XCTAssertLessThanOrEqual(trim25.remainingBytes, 25 * mib)
        let after25 = (
            hotOld: await cache.contains(scope: scope, attachmentId: "att-hot-old-1", kind: .original),
            hotActive: await cache.contains(scope: scope, attachmentId: "att-hot-active", kind: .original),
            fg: await cache.contains(scope: scope, attachmentId: "att-fg-recent", kind: .original),
            thumbFg: await cache.contains(scope: scope, attachmentId: "att-fg-recent", kind: .thumbnail),
            thumbHot: await cache.contains(scope: scope, attachmentId: "att-hot-active", kind: .thumbnail)
        )
        XCTAssertFalse(after25.hotOld || after25.hotActive)
        XCTAssertTrue(after25.fg && after25.thumbFg && after25.thumbHot)

        // 3. Auto-prefetch must NEVER evict Tier C (Protected Active Window) or Tier D (Thumbnails).
        // With maxCacheBytes = 32 MiB, protected window cap is 16 MiB so att-fg-recent (15 MiB) stays in Tier C.
        let tightContext = MediaEvictionContext(
            hotThreadIds: ["thr-fg"],
            foregroundThreadId: "thr-fg",
            foregroundRecentAttachmentIds: ["att-fg-recent"],
            maxCacheBytes: 32 * mib,
            nowMs: nowMs
        )
        let storedThumbPad = await cache.store(
            data: Data(repeating: 0x45, count: Int(14 * mib)),
            scope: scope,
            attachmentId: "att-thumb-pad",
            kind: .thumbnail,
            threadId: "thr-fg",
            fileName: "pad.webp",
            mimeType: "image/webp",
            reason: .userInitiated,
            evictionContext: tightContext,
            nowMs: nowMs
        )
        XCTAssertTrue(storedThumbPad)
        let canAdmit = await cache.canAdmitAutoPrefetch(scope: scope, incomingBytes: 4 * mib, context: tightContext)
        XCTAssertFalse(canAdmit)
        let admitted = await cache.store(
            data: Data(repeating: 0x55, count: Int(4 * mib)),
            scope: scope,
            attachmentId: "att-bg-new",
            kind: .original,
            threadId: "thr-fg",
            fileName: "bg-new.png",
            mimeType: "image/png",
            reason: .autoPrefetch,
            evictionContext: tightContext,
            nowMs: nowMs
        )
        XCTAssertFalse(admitted)
        let hasFgAfterBg = await cache.contains(scope: scope, attachmentId: "att-fg-recent", kind: .original)
        let hasThumbFgAfterBg = await cache.contains(scope: scope, attachmentId: "att-fg-recent", kind: .thumbnail)
        XCTAssertTrue(hasFgAfterBg)
        XCTAssertTrue(hasThumbFgAfterBg)
    }

    func testActiveLeaseDefersDeletionReconciliationCleansOrphansAndZeroCapUsesMemoryOnly() async throws {
        let tempDir = makeIsolatedTempDir("CoByteMediaLease")
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let prefs = makeIsolatedPreferences(suiteSuffix: "ac5-lease", cacheCap: .mb100)
        let cache = LocalMediaCache(rootDirectory: tempDir, preferences: prefs, manifestDebounceInterval: 0.02)
        let scope = "scope-lease"
        let nowMs: UInt64 = 1_750_000_800_000
        let context = MediaEvictionContext(maxCacheBytes: 100 * mib, nowMs: nowMs)

        let pdfData = Data("%PDF-1.7 sample document payload".utf8)
        let txtData = Data("plain text notes payload".utf8)
        let storedPdf = await cache.store(
            data: pdfData,
            scope: scope,
            attachmentId: "att-pdf",
            kind: .original,
            threadId: "thr-1",
            fileName: "Architecture.PDF",
            mimeType: "application/pdf",
            reason: .userInitiated,
            evictionContext: context,
            nowMs: nowMs
        )
        XCTAssertTrue(storedPdf)
        let storedTxt = await cache.store(
            data: txtData,
            scope: scope,
            attachmentId: "att-txt",
            kind: .original,
            threadId: "thr-1",
            fileName: "notes.txt",
            mimeType: "text/plain",
            reason: .userInitiated,
            evictionContext: context,
            nowMs: nowMs + 10
        )
        XCTAssertTrue(storedTxt)
        await cache.flushNow()

        // 1. Hold active lease on PDF -> trim to 0 defers deletion until releaseAsync().
        let lease = await cache.acquireLease(scope: scope, attachmentId: "att-pdf", kind: .original, nowMs: nowMs + 20)
        let unwrappedLease = try XCTUnwrap(lease)
        XCTAssertEqual(unwrappedLease.fileURL.pathExtension, "pdf")
        XCTAssertTrue(FileManager.default.fileExists(atPath: unwrappedLease.fileURL.path))

        let trimZero = await cache.trim(scope: scope, toTargetBytes: 0, context: context)
        XCTAssertGreaterThan(trimZero.deferredPinnedBytes, 0)
        XCTAssertTrue(FileManager.default.fileExists(atPath: unwrappedLease.fileURL.path))

        await unwrappedLease.releaseAsync()
        XCTAssertFalse(FileManager.default.fileExists(atPath: unwrappedLease.fileURL.path))

        // 2. Startup reconciliation: drop OS-evicted missing entries & remove unindexed orphan files.
        let storedKept = await cache.store(
            data: pdfData,
            scope: scope,
            attachmentId: "att-kept",
            kind: .original,
            threadId: "thr-1",
            fileName: "kept.pdf",
            mimeType: "application/pdf",
            reason: .userInitiated,
            evictionContext: context,
            nowMs: nowMs + 30
        )
        let storedMissing = await cache.store(
            data: txtData,
            scope: scope,
            attachmentId: "att-missing",
            kind: .original,
            threadId: "thr-1",
            fileName: "missing.txt",
            mimeType: "text/plain",
            reason: .userInitiated,
            evictionContext: context,
            nowMs: nowMs + 35
        )
        XCTAssertTrue(storedKept && storedMissing)
        await cache.flushNow()

        let missingLeaseOpt = await cache.acquireLease(scope: scope, attachmentId: "att-missing", kind: .original, nowMs: nowMs + 40)
        let missingLease = try XCTUnwrap(missingLeaseOpt)
        let missingURL = missingLease.fileURL
        await missingLease.releaseAsync()
        try FileManager.default.removeItem(at: missingURL)

        let originalsDir = missingURL.deletingLastPathComponent()
        let orphanFile = originalsDir.appendingPathComponent("unindexed-orphan.bin")
        try Data("orphan".utf8).write(to: orphanFile)
        XCTAssertTrue(FileManager.default.fileExists(atPath: orphanFile.path))

        let restartedCache = LocalMediaCache(rootDirectory: tempDir, preferences: prefs, manifestDebounceInterval: 0.02)
        let reconciledStats = await restartedCache.stats(scope: scope, nowMs: nowMs + 50)
        XCTAssertEqual(reconciledStats.originalsCount, 1)
        XCTAssertEqual(reconciledStats.totalBytes, Int64(pdfData.count))
        XCTAssertFalse(FileManager.default.fileExists(atPath: orphanFile.path))
        let hasKept = await restartedCache.contains(scope: scope, attachmentId: "att-kept", kind: .original)
        let hasMissing = await restartedCache.contains(scope: scope, attachmentId: "att-missing", kind: .original)
        XCTAssertTrue(hasKept)
        XCTAssertFalse(hasMissing)

        // 3. Cache Limit = Off (0 MB): autoPrefetch rejected, userInitiated uses memory-only LRU with zero disk writes.
        let zeroDir = makeIsolatedTempDir("CoByteMediaOff")
        defer { try? FileManager.default.removeItem(at: zeroDir) }
        let zeroPrefs = makeIsolatedPreferences(suiteSuffix: "ac5-off", cacheCap: .off)
        let zeroCache = LocalMediaCache(rootDirectory: zeroDir, preferences: zeroPrefs)
        let zeroCtx = MediaEvictionContext(maxCacheBytes: 0, nowMs: nowMs)
        let zeroAutoStored = await zeroCache.store(
            data: pdfData,
            scope: "s-off",
            attachmentId: "att-auto",
            kind: .original,
            threadId: "t1",
            fileName: "a.pdf",
            mimeType: "application/pdf",
            reason: .autoPrefetch,
            evictionContext: zeroCtx
        )
        let zeroTapStored = await zeroCache.store(
            data: pdfData,
            scope: "s-off",
            attachmentId: "att-tap",
            kind: .original,
            threadId: "t1",
            fileName: "a.pdf",
            mimeType: "application/pdf",
            reason: .userInitiated,
            evictionContext: zeroCtx
        )
        let memOnlyData = await zeroCache.readMemoryOnlyData(scope: "s-off", attachmentId: "att-tap", kind: .original)
        XCTAssertFalse(zeroAutoStored)
        XCTAssertTrue(zeroTapStored)
        XCTAssertEqual(memOnlyData, pdfData)
        XCTAssertFalse(FileManager.default.fileExists(atPath: zeroDir.path))
    }

    // MARK: - AC-6: Bilingual Labels & Dynamic Trim Banner Resolution

    func testBilingualCacheOptionsAndTrimBannersResolveAcrossLocaleSwitches() {
        XCTAssertEqual(MediaCacheCapOption.off.localizedTitle(in: .en), "Off (Memory Only)")
        XCTAssertEqual(MediaCacheCapOption.off.localizedTitle(in: .zhHans), "关闭（仅内存）")
        XCTAssertEqual(CellularPrefetchCapOption.thumbnailsOnly.localizedTitle(in: .en), "Thumbnails Only")
        XCTAssertEqual(CellularPrefetchCapOption.thumbnailsOnly.localizedTitle(in: .zhHans), "仅缩略图")

        let freedResult = MediaTrimResult(freedBytes: 42 * mib, remainingBytes: 98 * mib, evictedCount: 3, deferredPinnedBytes: 0)
        let freedBanner = MediaCacheFormatting.trimBannerMessage(result: freedResult, targetBytes: 100 * mib)
        XCTAssertEqual(freedBanner.text(in: .en), "Freed 42 MB · Remaining 98 MB")
        XCTAssertEqual(freedBanner.text(in: .zhHans), "已释放 42 MB · 当前剩余 98 MB")
        XCTAssertEqual(freedBanner.text(in: .en), "Freed 42 MB · Remaining 98 MB")

        let withinResult = MediaTrimResult(freedBytes: 0, remainingBytes: 50 * mib, evictedCount: 0, deferredPinnedBytes: 0)
        let withinBanner = MediaCacheFormatting.trimBannerMessage(result: withinResult, targetBytes: 100 * mib)
        XCTAssertEqual(withinBanner.text(in: .en), "Already within 100 MB")
        XCTAssertEqual(withinBanner.text(in: .zhHans), "当前占用已在 100 MB 以内，无需清理")
    }
}
