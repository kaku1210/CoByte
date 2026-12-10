import CryptoKit
import Foundation
import XCTest
@testable import CoByteCore

private final class FastSyncMockTransport: RelayTransport, @unchecked Sendable {
    typealias ExchangeHandler = @Sendable (RelayHTTPRequest) async throws -> RelayHTTPResponse
    typealias StreamHandler = @Sendable (RelayHTTPRequest, TimeInterval) async throws -> AsyncThrowingStream<Data, Swift.Error>

    private let lock = NSLock()
    private var _exchangeRequests: [RelayHTTPRequest] = []
    private var _streamRequests: [RelayHTTPRequest] = []
    private var exchangeHandler: ExchangeHandler
    private var streamHandler: StreamHandler

    init(
        exchangeHandler: @escaping ExchangeHandler = { _ in RelayHTTPResponse(statusCode: 500, body: Data()) },
        streamHandler: @escaping StreamHandler = { _, _ in AsyncThrowingStream { $0.finish() } }
    ) {
        self.exchangeHandler = exchangeHandler
        self.streamHandler = streamHandler
    }

    var exchangeRequests: [RelayHTTPRequest] {
        lock.lock()
        defer { lock.unlock() }
        return _exchangeRequests
    }

    var streamRequests: [RelayHTTPRequest] {
        lock.lock()
        defer { lock.unlock() }
        return _streamRequests
    }

    func setExchangeHandler(_ handler: @escaping ExchangeHandler) {
        lock.lock()
        exchangeHandler = handler
        lock.unlock()
    }

    func setStreamHandler(_ handler: @escaping StreamHandler) {
        lock.lock()
        streamHandler = handler
        lock.unlock()
    }

    func send(_ request: RelayHTTPRequest) async throws -> RelayHTTPResponse {
        let handler: ExchangeHandler = lock.withLock {
            _exchangeRequests.append(request)
            return exchangeHandler
        }
        return try await handler(request)
    }

    func openEventStream(
        _ request: RelayHTTPRequest,
        idleTimeout: TimeInterval
    ) async throws -> AsyncThrowingStream<Data, Swift.Error> {
        let handler: StreamHandler = lock.withLock {
            _streamRequests.append(request)
            return streamHandler
        }
        return try await handler(request, idleTimeout)
    }
}

final class FastSyncPushCollabTests: XCTestCase {
    private let baseURL = URL(string: "https://relay.cobyte.test")!
    private let routeToken = "cobyte-route-token-0123456789abcdef0123456789"
    private let deviceToken = "ios-device-hint-fast-sync"

    private func makePairedSession() throws -> (
        session: RemoteSession,
        identityPrivate: P256.Signing.PrivateKey,
        toHostKey: SymmetricKey,
        toClientKey: SymmetricKey
    ) {
        let identityPrivate = try P256.Signing.PrivateKey(rawRepresentation: GoldenVector.identityPrivateScalar)
        let toHostKey = SymmetricKey(data: GoldenVector.hexToData(GoldenVector.toHostHex))
        let toClientKey = SymmetricKey(data: GoldenVector.hexToData(GoldenVector.toClientHex))
        let session = RemoteSession(
            deviceId: GoldenVector.deviceId,
            signingKey: GoldenVector.signingKey,
            writeKey: toHostKey,
            readKey: toClientKey,
            identity: identityPrivate
        )
        return (session, identityPrivate, toHostKey, toClientKey)
    }

    private static func decodeWireRequest(_ request: RelayHTTPRequest) throws -> (wire: RemoteRequest, compact: Bool) {
        if request.body.first == RequestFrame.tag.rawValue {
            let frame = try FrameDecoder.decodeRequestFrame(from: request.body)
            return (frame.toRemoteRequest(), true)
        }
        let wire = try JSONDecoder().decode(RemoteRequest.self, from: request.body)
        return (wire, false)
    }

    private static func makeSSEDataFrame(reply: RemoteReply) throws -> Data {
        let encoded = try JSONEncoder().encode(reply)
        var frame = Data("data: ".utf8)
        frame.append(encoded)
        frame.append(Data("\n\n".utf8))
        return frame
    }

    func testLocalSnapshotCachePersistsAcrossReloadsAndEnforcesBounds() throws {
        let tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("CoByteSnapshotCacheTests-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempRoot) }

        let writerCache = LocalSnapshotCache(
            rootDirectory: tempRoot,
            maxMessagesPerThread: 12,
            maxCachedThreads: 5
        )
        let scope = "https://relay.cobyte.test::env-1"
        let shell = CachedShellSnapshot(
            seq: 42,
            approvalVersion: 7,
            deviceAccess: "full",
            projects: [RelayProjectItem(id: "proj-1", title: "CoByte")],
            threads: [
                RelayThreadItem(
                    id: "thread-1",
                    projectId: "proj-1",
                    title: "Fast Sync Thread",
                    running: false,
                    updatedAtMs: 1_700_000_000_000,
                    preview: "Latest reply"
                ),
            ],
            availableModels: [
                RelayAvailableModel(
                    providerInstanceId: "inst-1",
                    providerLabel: "OpenAI",
                    model: "gpt-5.4",
                    name: "GPT-5.4"
                ),
            ],
            coordinatorTemplates: [
                RelayCoordinatorTemplateItem(
                    id: "default-coordinator",
                    name: "Default Coordinator"
                ),
            ],
            hostApprovals: []
        )
        writerCache.saveShell(shell, scope: scope, flushSynchronously: true)

        let twentyMessages = (1...20).map { idx in
            RelayThreadMessageItem(id: "m-\(idx)", role: idx.isMultiple(of: 2) ? "assistant" : "user", text: "Message \(idx)")
        }
        for threadIndex in 1...6 {
            let threadSnap = CachedThreadSnapshot(
                threadId: "thread-\(threadIndex)",
                seq: UInt64(100 + threadIndex),
                running: false,
                historyCursor: "cursor-\(threadIndex)",
                messages: twentyMessages,
                updatedAtMs: UInt64(1_000 + threadIndex)
            )
            writerCache.saveThread(threadSnap, scope: scope, flushSynchronously: true)
        }

        // Cold reader simulating fresh app launch loads from disk immediately.
        let coldReader = LocalSnapshotCache(
            rootDirectory: tempRoot,
            maxMessagesPerThread: 12,
            maxCachedThreads: 5
        )
        let loadedShell = try XCTUnwrap(coldReader.loadShell(scope: scope))
        XCTAssertEqual(loadedShell.seq, 42)
        XCTAssertEqual(loadedShell.threads.first?.title, "Fast Sync Thread")
        XCTAssertEqual(loadedShell.coordinatorTemplates.first?.id, "default-coordinator")

        // Oldest thread-1 was evicted (maxCachedThreads == 5), newest thread-6 kept tail 12 messages.
        XCTAssertNil(coldReader.loadThread(threadId: "thread-1", scope: scope))
        let loadedNewest = try XCTUnwrap(coldReader.loadThread(threadId: "thread-6", scope: scope))
        XCTAssertEqual(loadedNewest.messages.count, 12)
        XCTAssertEqual(loadedNewest.messages.first?.id, "m-9")
        XCTAssertEqual(loadedNewest.messages.last?.id, "m-20")
        XCTAssertEqual(loadedNewest.historyCursor, "cursor-6")

        coldReader.clear(scope: scope, flushSynchronously: true)
        XCTAssertNil(coldReader.loadShell(scope: scope))
        XCTAssertNil(coldReader.loadThread(threadId: "thread-6", scope: scope))
    }

    func testPushNotificationPreferencesPersistenceAndForegroundThreadSuppression() {
        let suiteName = "eat.didyou.cobyte.test.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let prefs = PushNotificationPreferences(defaults: defaults, appGroupIdentifier: nil)
        XCTAssertTrue(prefs.isPushEnabled)
        XCTAssertTrue(prefs.shouldPresentForegroundAlert(forThreadId: "thread-a", hostId: "host-a", deviceId: "device-a"))

        prefs.setActiveForegroundContext(threadId: "thread-a", hostId: "host-a", deviceId: "device-a")
        // Missing host/device identity must never suppress an active-thread banner.
        XCTAssertTrue(prefs.shouldPresentForegroundAlert(forThreadId: "thread-a"))
        XCTAssertFalse(prefs.shouldPresentForegroundAlert(forThreadId: "thread-a", hostId: "host-a", deviceId: "device-a"))
        XCTAssertTrue(prefs.shouldPresentForegroundAlert(forThreadId: "thread-b", hostId: "host-a", deviceId: "device-a"))

        prefs.isPushEnabled = false
        let reloaded = PushNotificationPreferences(defaults: defaults, appGroupIdentifier: nil)
        XCTAssertFalse(reloaded.isPushEnabled)
        XCTAssertFalse(reloaded.shouldPresentForegroundAlert(forThreadId: "thread-b", hostId: "host-a", deviceId: "device-a"))
    }

    func testStopThreadExtendedCoordinatorAndSingleRTTSnapshotParams() async throws {
        let paired = try makePairedSession()
        let transport = FastSyncMockTransport()

        transport.setExchangeHandler { request in
            let (wire, compact) = try Self.decodeWireRequest(request)
            let plaintext = try Envelope.openRequest(
                readKey: paired.toHostKey,
                identityPublicKey: paired.identityPrivate.publicKey,
                request: wire
            )
            let json = try XCTUnwrap(JSONSerialization.jsonObject(with: plaintext) as? [String: Any])
            let op = try XCTUnwrap(json["op"] as? String)
            let params = (json["params"] as? [String: Any]) ?? [:]

            let replyObject: [String: Any]
            switch op {
            case "thread.stop":
                XCTAssertEqual(params["threadId"] as? String, "thread-live-1")
                XCTAssertNotNil(params["commandId"] as? String)
                replyObject = ["seq": 50]

            case "thread.coordinator.set":
                XCTAssertEqual(params["threadId"] as? String, "thread-live-1")
                XCTAssertEqual(params["enabled"] as? Bool, true)
                XCTAssertEqual(params["strategy"] as? String, "background_split")
                XCTAssertEqual(params["templateId"] as? String, "default-coordinator")
                XCTAssertEqual(params["childRuntimeMode"] as? String, "approval-required")
                XCTAssertEqual(params["planReview"] as? String, "single_turn")
                XCTAssertEqual(params["deliveryReview"] as? String, "deep")
                XCTAssertEqual(params["preferredLocale"] as? String, "zh-Hans")
                replyObject = ["seq": 51]

            case "sync.thread":
                XCTAssertEqual(params["threadId"] as? String, "thread-live-1")
                XCTAssertEqual(params["includeChildren"] as? Bool, true)
                XCTAssertEqual(params["omitCatalog"] as? Bool, true)
                replyObject = [
                    "seq": 52,
                    "running": false,
                    "historyCursor": "older-page-1",
                    "messages": [
                        ["id": "m1", "role": "assistant", "text": "Synthesized L0 answer"],
                    ],
                    "childThreads": [
                        [
                            "id": "subtask-1",
                            "projectId": "proj-1",
                            "title": "L1 Worker",
                            "running": false,
                            "parentThreadId": "thread-live-1",
                            "relationshipToParent": "subtask",
                            "isChild": true,
                        ],
                    ],
                    "coordinator": [
                        "enabled": true,
                        "strategy": "background_split",
                        "templateId": "default-coordinator",
                        "templateName": "Default Coordinator",
                        "childRuntimeMode": "approval-required",
                        "planReview": "single_turn",
                        "deliveryReview": "deep",
                        "tiers": [
                            [
                                "tier": "L0",
                                "providerLabel": "OpenAI",
                                "model": "gpt-5.4",
                                "reasoningEffort": "high",
                            ],
                        ],
                    ],
                ]

            default:
                XCTFail("Unexpected op: \(op)")
                replyObject = ["seq": 0]
            }

            let replyBytes = try JSONSerialization.data(withJSONObject: replyObject)
            let sealed = try Envelope.sealReply(
                writeKey: paired.toClientKey,
                request: wire,
                plaintext: replyBytes
            )
            let body = compact
                ? FrameEncoder.encode(try ReplyFrame(reply: sealed))
                : try JSONEncoder().encode(sealed)
            return RelayHTTPResponse(
                statusCode: 200,
                headers: ["content-type": compact ? "application/octet-stream" : "application/json"],
                body: body
            )
        }

        let config = RelayClientConfiguration(
            baseURL: baseURL,
            routeToken: routeToken,
            deviceToken: deviceToken
        )
        let connector = try RelayClientConnector(
            configuration: config,
            session: paired.session,
            transport: transport
        )

        _ = try await connector.stopThread(threadId: "thread-live-1")
        _ = try await connector.setThreadCoordinator(
            threadId: "thread-live-1",
            enabled: true,
            strategy: "background_split",
            templateId: "default-coordinator",
            childRuntimeMode: "approval-required",
            planReview: "single_turn",
            deliveryReview: "deep",
            preferredLocale: "zh-Hans"
        )
        let snap = try await connector.fetchThreadSnapshot(
            threadId: "thread-live-1",
            afterSequence: 51,
            includeChildren: true,
            omitCatalog: true
        )
        XCTAssertEqual(snap.seq, 52)
        XCTAssertEqual(snap.historyCursor, "older-page-1")
        XCTAssertEqual(snap.childThreads?.first?.id, "subtask-1")
        XCTAssertEqual(snap.coordinator?.strategy, "background_split")
        XCTAssertEqual(snap.coordinator?.tiers?.first?.tier, "L0")
    }

    func testWatchStreamSendsWatchFlagIgnoresKeepaliveAndBuffersNewestFrames() async throws {
        let paired = try makePairedSession()
        let transport = FastSyncMockTransport()

        transport.setStreamHandler { request, _ in
            let (wire, _) = try Self.decodeWireRequest(request)
            let plaintext = try Envelope.openRequest(
                readKey: paired.toHostKey,
                identityPublicKey: paired.identityPrivate.publicKey,
                request: wire
            )
            let json = try XCTUnwrap(JSONSerialization.jsonObject(with: plaintext) as? [String: Any])
            XCTAssertEqual(json["op"] as? String, "stream.thread")
            let params = try XCTUnwrap(json["params"] as? [String: Any])
            XCTAssertEqual(params["watch"] as? Bool, true)

            return AsyncThrowingStream { continuation in
                continuation.yield(Data(": keepalive\n\n".utf8))
                // Emit 6 frames into a buffer of size 2; watch=true (.bufferingNewest(2)) must retain seq 6 (final reply).
                for seq in 1...6 {
                    let payload = #"{"seq":\#(seq),"running":\#(seq < 6),"messages":[{"id":"a1","role":"assistant","text":"chunk-\#(seq)"}]}"#
                    if let sealed = try? Envelope.sealReply(
                        writeKey: paired.toClientKey,
                        request: wire,
                        plaintext: Data(payload.utf8)
                    ), let frame = try? Self.makeSSEDataFrame(reply: sealed) {
                        continuation.yield(frame)
                    }
                }
                continuation.finish()
            }
        }

        let config = RelayClientConfiguration(
            baseURL: baseURL,
            routeToken: routeToken,
            deviceToken: deviceToken,
            maxEventBufferSize: 2
        )
        let connector = try RelayClientConnector(
            configuration: config,
            session: paired.session,
            transport: transport
        )

        let stream = try await connector.streamThreadEvents(
            threadId: "thread-watch-1",
            afterSequence: 0,
            watch: true,
            reconnectOnCleanEOF: false
        )
        // Allow producer task to flush all 6 frames into the 2-slot buffer before draining.
        try await Task.sleep(nanoseconds: 80_000_000)

        var receivedSeqs: [UInt64] = []
        var finalMessageText: String?
        for try await event in stream {
            receivedSeqs.append(event.seq)
            let decoded = try JSONDecoder().decode(RelayStreamEventPayload.self, from: event.payload)
            finalMessageText = decoded.messages?.last?.text
        }

        XCTAssertTrue(receivedSeqs.contains(6), "watch=true must retain the newest terminal reply frame")
        XCTAssertEqual(finalMessageText, "chunk-6")
    }
}
