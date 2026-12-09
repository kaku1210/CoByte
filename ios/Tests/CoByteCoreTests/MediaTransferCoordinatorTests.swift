import CryptoKit
import Foundation
import XCTest
@testable import CoByteCore

private final class MediaMockTransport: RelayTransport, @unchecked Sendable {
    typealias Handler = @Sendable (RelayHTTPRequest) async throws -> RelayHTTPResponse

    private let lock = NSLock()
    private var handler: Handler

    init(handler: @escaping Handler) {
        self.handler = handler
    }

    func send(_ request: RelayHTTPRequest) async throws -> RelayHTTPResponse {
        let current: Handler
        lock.lock()
        current = handler
        lock.unlock()
        return try await current(request)
    }

    func openEventStream(
        _ request: RelayHTTPRequest,
        idleTimeout: TimeInterval
    ) async throws -> AsyncThrowingStream<Data, Swift.Error> {
        AsyncThrowingStream { $0.finish() }
    }
}

private final class TransferTelemetryBox: @unchecked Sendable {
    private let lock = NSLock()
    private var ops: [(op: String, attachmentId: String?)] = []
    private var thumbAttemptsById: [String: Int] = [:]
    private var currentThumbConcurrency = 0
    private var maxThumbConcurrency = 0
    private var syncThreadAfterSeq: [UInt64] = []

    func record(op: String, attachmentId: String? = nil) {
        lock.lock()
        ops.append((op, attachmentId))
        lock.unlock()
    }

    func recordSyncThread(afterSeq: UInt64?) {
        lock.lock()
        if let afterSeq { syncThreadAfterSeq.append(afterSeq) }
        lock.unlock()
    }

    func enterThumb(attachmentId: String) -> Int {
        lock.lock()
        defer { lock.unlock() }
        currentThumbConcurrency += 1
        maxThumbConcurrency = max(maxThumbConcurrency, currentThumbConcurrency)
        let next = (thumbAttemptsById[attachmentId] ?? 0) + 1
        thumbAttemptsById[attachmentId] = next
        return next
    }

    func exitThumb() {
        lock.lock()
        currentThumbConcurrency = max(0, currentThumbConcurrency - 1)
        lock.unlock()
    }

    var snapshotOps: [(op: String, attachmentId: String?)] {
        lock.lock()
        defer { lock.unlock() }
        return ops
    }

    var peakThumbConcurrency: Int {
        lock.lock()
        defer { lock.unlock() }
        return maxThumbConcurrency
    }

    var recordedAfterSequences: [UInt64] {
        lock.lock()
        defer { lock.unlock() }
        return syncThreadAfterSeq
    }
}

final class MediaTransferCoordinatorTests: XCTestCase {
    private let relayURL = URL(string: "https://relay.cobyte.test")!
    private let routeToken = "cobyte-route-token-0123456789abcdef0123456789"
    private let mib: Int64 = 1024 * 1024

    private func makeSession() throws -> (
        session: RemoteSession,
        identity: P256.Signing.PrivateKey,
        toHostKey: SymmetricKey,
        toClientKey: SymmetricKey
    ) {
        let identity = try P256.Signing.PrivateKey(rawRepresentation: GoldenVector.identityPrivateScalar)
        let toHostKey = SymmetricKey(data: GoldenVector.hexToData(GoldenVector.toHostHex))
        let toClientKey = SymmetricKey(data: GoldenVector.hexToData(GoldenVector.toClientHex))
        let session = RemoteSession(
            deviceId: GoldenVector.deviceId,
            signingKey: GoldenVector.signingKey,
            writeKey: toHostKey,
            readKey: toClientKey,
            identity: identity
        )
        return (session, identity, toHostKey, toClientKey)
    }

    private func makeIsolatedPreferences(
        suiteSuffix: String,
        cacheCap: MediaCacheCapOption = .mb256,
        cellularCap: CellularPrefetchCapOption = .mb50
    ) -> MediaCachePreferences {
        let suiteName = "eat.didyou.cobyte.tests.coord.\(suiteSuffix).\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        let prefs = MediaCachePreferences(defaults: defaults, appGroupIdentifier: nil)
        prefs.cacheCap = cacheCap
        prefs.cellularPrefetchCap = cellularCap
        return prefs
    }

    private static func decodeWireRequest(_ request: RelayHTTPRequest) throws -> (wire: RemoteRequest, compact: Bool) {
        if request.body.first == RequestFrame.tag.rawValue {
            let frame = try FrameDecoder.decodeRequestFrame(from: request.body)
            return (frame.toRemoteRequest(), true)
        }
        return (try JSONDecoder().decode(RemoteRequest.self, from: request.body), false)
    }

    private static func makeSealedReply(
        _ replyObj: [String: Any],
        wire: RemoteRequest,
        compact: Bool,
        toClientKey: SymmetricKey
    ) throws -> RelayHTTPResponse {
        let replyBytes = try JSONSerialization.data(withJSONObject: replyObj)
        let sealed = try Envelope.sealReply(
            writeKey: toClientKey,
            request: wire,
            plaintext: replyBytes
        )
        let body = compact ? FrameEncoder.encode(try ReplyFrame(reply: sealed)) : try JSONEncoder().encode(sealed)
        return RelayHTTPResponse(
            statusCode: 200,
            headers: ["content-type": compact ? "application/octet-stream" : "application/json"],
            body: body
        )
    }

    // MARK: - AC-2: Non-Foreground HotSet Sync, Offline Cache, Busy Backoff & MIME Filtering

    func testNonForegroundHotThreadSyncOfflineRetrievalBusyBackoffAndMimeFilter() async throws {
        let paired = try makeSession()
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("CoByteMediaCoordAC2-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let prefs = makeIsolatedPreferences(suiteSuffix: "ac2", cacheCap: .mb256, cellularCap: .mb50)
        let mediaCache = LocalMediaCache(rootDirectory: tempDir.appendingPathComponent("media"), preferences: prefs, manifestDebounceInterval: 0.02)
        let snapshotCache = LocalSnapshotCache(rootDirectory: tempDir.appendingPathComponent("snaps"), debounceInterval: 0.02)
        let tracker = HotThreadTracker()
        let nowMs: UInt64 = 1_750_100_000_000
        let scope = "scope-ac2"

        // Foreground is thr-fg; non-foreground HotSet thread is thr-hot-bg (qualified via user interaction).
        tracker.recordThreadEnter(scope: scope, threadId: "thr-fg", nowMs: nowMs)
        tracker.recordUserInteraction(scope: scope, threadId: "thr-hot-bg", nowMs: nowMs - 1_000)

        // Seed existing cached snapshot at seq 5 so sync uses incremental afterSequence = 5.
        await snapshotCache.saveThreadAsync(
            CachedThreadSnapshot(
                threadId: "thr-hot-bg",
                seq: 5,
                messages: [
                    RelayThreadMessageItem(id: "m-old", role: "user", text: "Earlier msg", createdAtMs: nowMs - 60_000),
                ],
                updatedAtMs: nowMs - 60_000
            ),
            scope: scope
        )

        let thumbImg1 = Data("webp-thumb-img1".utf8)
        let thumbImg2 = Data("webp-thumb-img2".utf8)
        let origImg1 = Data(repeating: 0x11, count: 64 * 1024)
        let origPdf = Data("%PDF-1.7 report".utf8)
        let telemetry = TransferTelemetryBox()

        let transport = MediaMockTransport { request in
            let (wire, compact) = try Self.decodeWireRequest(request)
            let plaintext = try Envelope.openRequest(
                readKey: paired.toHostKey,
                identityPublicKey: paired.identity.publicKey,
                request: wire
            )
            let json = try XCTUnwrap(JSONSerialization.jsonObject(with: plaintext) as? [String: Any])
            let op = try XCTUnwrap(json["op"] as? String)
            let params = (json["params"] as? [String: Any]) ?? [:]

            switch op {
            case "sync.thread":
                telemetry.record(op: op)
                if let afterNum = params["afterSequence"] as? NSNumber {
                    telemetry.recordSyncThread(afterSeq: afterNum.uint64Value)
                }
                XCTAssertEqual(params["omitCatalog"] as? Bool, true)
                let replyObj: [String: Any] = [
                    "seq": 6,
                    "delta": true,
                    "running": false,
                    "messages": [
                        [
                            "id": "m-new",
                            "role": "assistant",
                            "text": "Generated assets",
                            "createdAtMs": nowMs,
                            "attachments": [
                                ["id": "att-img-1", "name": "shot1.png", "mimeType": "image/png", "sizeBytes": origImg1.count],
                                ["id": "att-img-2", "name": "shot2.png", "mimeType": "image/png", "sizeBytes": 16_000],
                                ["id": "att-pdf-1", "name": "spec.pdf", "mimeType": "application/pdf", "sizeBytes": origPdf.count],
                            ],
                        ],
                    ],
                ]
                return try Self.makeSealedReply(replyObj, wire: wire, compact: compact, toClientKey: paired.toClientKey)

            case "media.thumb":
                let attId = try XCTUnwrap(params["attachmentId"] as? String)
                telemetry.record(op: op, attachmentId: attId)
                let attempt = telemetry.enterThumb(attachmentId: attId)
                defer { telemetry.exitThumb() }
                try await Task.sleep(nanoseconds: 10_000_000)

                // Simulate "Thumbnail queue busy" on attempts 1 & 2 for att-img-1; succeed on attempt 3.
                if attId == "att-img-1" && attempt <= 2 {
                    return RelayHTTPResponse(
                        statusCode: 400,
                        headers: ["content-type": "text/plain"],
                        body: Data("Thumbnail queue busy".utf8)
                    )
                }
                let payload = (attId == "att-img-1") ? thumbImg1 : thumbImg2
                let replyObj: [String: Any] = [
                    "index": 0,
                    "total": 1,
                    "mimeType": "image/webp",
                    "data": payload.base64EncodedString(),
                ]
                return try Self.makeSealedReply(replyObj, wire: wire, compact: compact, toClientKey: paired.toClientKey)

            case "media.chunk":
                let attId = try XCTUnwrap(params["attachmentId"] as? String)
                telemetry.record(op: op, attachmentId: attId)
                let payload: Data
                let mime: String
                if attId == "att-img-1" {
                    payload = origImg1
                    mime = "image/png"
                } else if attId == "att-pdf-1" {
                    payload = origPdf
                    mime = "application/pdf"
                } else {
                    payload = Data(repeating: 0x22, count: 16_000)
                    mime = "image/png"
                }
                let replyObj: [String: Any] = [
                    "index": 0,
                    "total": 1,
                    "mimeType": mime,
                    "data": payload.base64EncodedString(),
                ]
                return try Self.makeSealedReply(replyObj, wire: wire, compact: compact, toClientKey: paired.toClientKey)

            default:
                XCTFail("Unexpected op: \(op)")
                return RelayHTTPResponse(statusCode: 404, body: Data())
            }
        }

        let connector = try RelayClientConnector(
            configuration: RelayClientConfiguration(baseURL: relayURL, routeToken: routeToken),
            session: paired.session,
            transport: transport
        )
        let coordinator = MediaTransferCoordinator(
            cache: mediaCache,
            hotThreadTracker: tracker,
            snapshotCache: snapshotCache,
            preferences: prefs,
            nowMsProvider: { nowMs },
            thumbRetryDelaysNs: [5_000_000, 10_000_000],
            hotSyncDebounceNs: 5_000_000
        )

        await coordinator.scheduleNonForegroundHotThreadSync(
            threadId: "thr-hot-bg",
            immediate: true,
            scope: scope,
            connector: connector,
            networkPath: NetworkPathSnapshot(isSatisfied: true, interfaceKind: .wifi),
            routeMode: .relay
        )
        await coordinator.waitForIdlePrefetches()

        // 1. Incremental snapshot merged & saved.
        XCTAssertEqual(telemetry.recordedAfterSequences, [5])
        let merged = await snapshotCache.loadThreadAsync(threadId: "thr-hot-bg", scope: scope)
        XCTAssertEqual(merged?.seq, 6)
        XCTAssertEqual(merged?.messages.map(\.id), ["m-old", "m-new"])

        // 2. Background thumbnail concurrency never exceeded 1, busy retried cleanly, PDF skipped media.thumb.
        XCTAssertEqual(telemetry.peakThumbConcurrency, 1)
        let thumbIds = telemetry.snapshotOps.filter { $0.op == "media.thumb" }.compactMap(\.attachmentId)
        XCTAssertEqual(thumbIds.filter { $0 == "att-img-1" }.count, 3)
        XCTAssertFalse(thumbIds.contains("att-pdf-1"))

        let opCountBeforeOffline = telemetry.snapshotOps.count

        // 3. Offline retrieval (`connector: nil`) serves prefetched thumbnail & originals with 0 network calls.
        let offlineThumb = try await coordinator.loadThumbnail(
            item: RelayAttachmentItem(id: "att-img-1", name: "shot1.png", mimeType: "image/png", sizeBytes: origImg1.count),
            scope: scope,
            threadId: "thr-hot-bg",
            connector: nil
        )
        XCTAssertEqual(offlineThumb, thumbImg1)

        let (offlineOrig, lease) = try await coordinator.loadOriginal(
            item: RelayAttachmentItem(id: "att-img-1", name: "shot1.png", mimeType: "image/png", sizeBytes: origImg1.count),
            scope: scope,
            threadId: "thr-hot-bg",
            connector: nil
        )
        defer { lease?.release() }
        XCTAssertEqual(offlineOrig, origImg1)
        XCTAssertEqual(telemetry.snapshotOps.count, opCountBeforeOffline)

        // 4. Unsupported MIME (`application/pdf`) fails locally without sending `media.thumb`.
        do {
            _ = try await coordinator.loadThumbnail(
                item: RelayAttachmentItem(id: "att-pdf-1", name: "spec.pdf", mimeType: "application/pdf", sizeBytes: origPdf.count),
                scope: scope,
                threadId: "thr-hot-bg",
                connector: connector
            )
            XCTFail("Expected unsupportedThumbnailType error for application/pdf")
        } catch let error as MediaTransferError {
            XCTAssertEqual(error, .unsupportedThumbnailType(mimeType: "application/pdf"))
        }
    }

    // MARK: - AC-4: Cellular 5 MiB Gate, 24h Budget Refund, Constrained Mode & User Tap Bypass

    func testCellularPrefetchTierGatingBudgetRefundConstrainedModeAndUserTapBypass() async throws {
        let paired = try makeSession()
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("CoByteMediaCoordAC4-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let prefs = makeIsolatedPreferences(suiteSuffix: "ac4", cacheCap: .mb256, cellularCap: .mb25)
        let mediaCache = LocalMediaCache(rootDirectory: tempDir.appendingPathComponent("media"), preferences: prefs, manifestDebounceInterval: 0.02)
        let tracker = HotThreadTracker()
        let nowMs: UInt64 = 1_750_200_000_000
        let scope = "scope-ac4"

        tracker.recordThreadEnter(scope: scope, threadId: "thr-cell", nowMs: nowMs - 30_000)
        XCTAssertTrue(tracker.isHot(scope: scope, threadId: "thr-cell", nowMs: nowMs))

        let small3MB = Data(repeating: 0x0A, count: Int(3 * mib))
        let big8MB = Data(repeating: 0x0B, count: Int(8 * mib))
        let thumbBytes = Data("thumb-cell".utf8)
        let telemetry = TransferTelemetryBox()

        let transport = MediaMockTransport { request in
            let (wire, compact) = try Self.decodeWireRequest(request)
            let plaintext = try Envelope.openRequest(
                readKey: paired.toHostKey,
                identityPublicKey: paired.identity.publicKey,
                request: wire
            )
            let json = try XCTUnwrap(JSONSerialization.jsonObject(with: plaintext) as? [String: Any])
            let op = try XCTUnwrap(json["op"] as? String)
            let params = (json["params"] as? [String: Any]) ?? [:]
            let attId = params["attachmentId"] as? String
            telemetry.record(op: op, attachmentId: attId)

            if op == "media.thumb" {
                return try Self.makeSealedReply(
                    ["index": 0, "total": 1, "mimeType": "image/webp", "data": thumbBytes.base64EncodedString()],
                    wire: wire,
                    compact: compact,
                    toClientKey: paired.toClientKey
                )
            }
            if op == "media.chunk" {
                if attId == "att-fail-4m" {
                    return RelayHTTPResponse(
                        statusCode: 400,
                        headers: ["content-type": "text/plain"],
                        body: Data("Attachment missing".utf8)
                    )
                }
                let payload = (attId == "att-user-8m") ? big8MB : small3MB
                return try Self.makeSealedReply(
                    ["index": 0, "total": 1, "mimeType": "image/png", "data": payload.base64EncodedString()],
                    wire: wire,
                    compact: compact,
                    toClientKey: paired.toClientKey
                )
            }
            return RelayHTTPResponse(statusCode: 404, body: Data())
        }

        let connector = try RelayClientConnector(
            configuration: RelayClientConfiguration(baseURL: relayURL, routeToken: routeToken),
            session: paired.session,
            transport: transport
        )
        let coordinator = MediaTransferCoordinator(
            cache: mediaCache,
            hotThreadTracker: tracker,
            snapshotCache: LocalSnapshotCache(rootDirectory: tempDir.appendingPathComponent("snaps")),
            preferences: prefs,
            nowMsProvider: { nowMs },
            thumbRetryDelaysNs: [5_000_000]
        )

        // 4 messages: m-old is outside latest 3 AND > 2h old; m-latest holds small (3 MiB), oversize (6 MiB), and failing (4 MiB).
        let messages: [RelayThreadMessageItem] = [
            RelayThreadMessageItem(
                id: "m-old",
                role: "assistant",
                text: "Old",
                attachments: [
                    RelayAttachmentItem(id: "att-old-2m", name: "old.png", mimeType: "image/png", sizeBytes: Int(2 * mib)),
                ],
                createdAtMs: nowMs - 3 * 3600 * 1000
            ),
            RelayThreadMessageItem(id: "m-2", role: "user", text: "2", createdAtMs: nowMs - 5_000),
            RelayThreadMessageItem(id: "m-3", role: "user", text: "3", createdAtMs: nowMs - 4_000),
            RelayThreadMessageItem(
                id: "m-latest",
                role: "assistant",
                text: "Latest",
                attachments: [
                    RelayAttachmentItem(id: "att-small-3m", name: "small.png", mimeType: "image/png", sizeBytes: Int(3 * mib)),
                    RelayAttachmentItem(id: "att-oversize-6m", name: "big.png", mimeType: "image/png", sizeBytes: Int(6 * mib)),
                    RelayAttachmentItem(id: "att-fail-4m", name: "fail.png", mimeType: "image/png", sizeBytes: Int(4 * mib)),
                ],
                createdAtMs: nowMs - 1_000
            ),
        ]

        let cellularPath = NetworkPathSnapshot(
            isSatisfied: true,
            interfaceKind: .cellular,
            isExpensive: true,
            isConstrained: false
        )
        await coordinator.schedulePrefetchForMessages(
            messages,
            threadId: "thr-cell",
            scope: scope,
            connector: connector,
            networkPath: cellularPath,
            routeMode: .relay
        )
        await coordinator.waitForIdlePrefetches()

        let chunkIds = telemetry.snapshotOps.filter { $0.op == "media.chunk" }.compactMap(\.attachmentId)
        XCTAssertTrue(chunkIds.contains("att-small-3m"))
        XCTAssertFalse(chunkIds.contains("att-oversize-6m"))
        XCTAssertFalse(chunkIds.contains("att-old-2m"))
        // Failed 4 MiB download MUST refund its reservation -> cellular 24h usage equals exactly 3 MiB.
        let statsAfterCell = await mediaCache.stats(scope: scope, nowMs: nowMs)
        XCTAssertEqual(statsAfterCell.cellularPrefetchUsed24hBytes, 3 * mib)

        // Low Data Mode (`isConstrained == true`): 0 originals prefetched even for Hot foreground thread; thumbnails still run.
        let constrainedMsgs = [
            RelayThreadMessageItem(
                id: "m-constrained",
                role: "assistant",
                text: "Constrained",
                attachments: [
                    RelayAttachmentItem(id: "att-constrained-1m", name: "c.png", mimeType: "image/png", sizeBytes: Int(1 * mib)),
                ],
                createdAtMs: nowMs
            ),
        ]
        await coordinator.schedulePrefetchForMessages(
            constrainedMsgs,
            threadId: "thr-cell",
            scope: scope,
            connector: connector,
            networkPath: NetworkPathSnapshot(isSatisfied: true, interfaceKind: .cellular, isExpensive: true, isConstrained: true),
            routeMode: .relay
        )
        await coordinator.waitForIdlePrefetches()
        let hasConstrainedOrig = await mediaCache.contains(scope: scope, attachmentId: "att-constrained-1m", kind: .original)
        let hasConstrainedThumb = await mediaCache.contains(scope: scope, attachmentId: "att-constrained-1m", kind: .thumbnail)
        XCTAssertFalse(hasConstrainedOrig)
        XCTAssertTrue(hasConstrainedThumb)

        // Exhausted / thumbnails-only cellular cap: user-initiated tap on an 8 MiB file MUST succeed and NOT charge cellular 24h budget!
        prefs.cellularPrefetchCap = .thumbnailsOnly
        let (tappedData, tappedLease) = try await coordinator.loadOriginal(
            item: RelayAttachmentItem(id: "att-user-8m", name: "manual.png", mimeType: "image/png", sizeBytes: Int(8 * mib)),
            scope: scope,
            threadId: "thr-cell",
            connector: connector
        )
        defer { tappedLease?.release() }
        XCTAssertEqual(tappedData.count, Int(8 * mib))
        let statsAfterUserTap = await mediaCache.stats(scope: scope, nowMs: nowMs)
        XCTAssertEqual(statsAfterUserTap.cellularPrefetchUsed24hBytes, 3 * mib)
    }
}
