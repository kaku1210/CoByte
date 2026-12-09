import CryptoKit
import Foundation
import XCTest
@testable import CoByteCore

private final class Phase1BMemoryKeychainStorage: KeychainStorage, @unchecked Sendable {
    private let lock = NSLock()
    private var store: [String: Data] = [:]

    func save(data: Data, service: String, account: String, accessible: String) throws {
        lock.lock()
        defer { lock.unlock() }
        store["\(service)::\(account)"] = data
    }

    func load(service: String, account: String) throws -> Data? {
        lock.lock()
        defer { lock.unlock() }
        return store["\(service)::\(account)"]
    }

    func delete(service: String, account: String) throws {
        lock.lock()
        defer { lock.unlock() }
        store.removeValue(forKey: "\(service)::\(account)")
    }
}

private final class MockNetworkPathMonitor: NetworkPathObserving, @unchecked Sendable {
    private let lock = NSLock()
    private var snapshot: NetworkPathSnapshot
    private var handler: (@Sendable (NetworkPathSnapshot) -> Void)?

    init(initial: NetworkPathSnapshot = NetworkPathSnapshot(isSatisfied: true, interfaceKind: .wifi)) {
        self.snapshot = initial
    }

    var currentSnapshot: NetworkPathSnapshot {
        lock.lock()
        defer { lock.unlock() }
        return snapshot
    }

    func start(onChange: @escaping @Sendable (NetworkPathSnapshot) -> Void) {
        lock.lock()
        handler = onChange
        lock.unlock()
    }

    func stop() {
        lock.lock()
        handler = nil
        lock.unlock()
    }

    func emit(_ next: NetworkPathSnapshot) {
        lock.lock()
        snapshot = next
        let callback = handler
        lock.unlock()
        callback?(next)
    }
}

private final class Phase1BMockTransport: RelayTransport, @unchecked Sendable {
    typealias ExchangeHandler = @Sendable (RelayHTTPRequest) async throws -> RelayHTTPResponse
    typealias StreamHandler = @Sendable (RelayHTTPRequest, TimeInterval) async throws -> AsyncThrowingStream<Data, Swift.Error>

    private let lock = NSLock()
    private var exchangeHandler: ExchangeHandler
    private var streamHandler: StreamHandler
    private var _openedStreams = 0
    private var _terminatedStreams = 0

    init(
        exchangeHandler: @escaping ExchangeHandler = { _ in RelayHTTPResponse(statusCode: 500, body: Data()) },
        streamHandler: @escaping StreamHandler = { _, _ in AsyncThrowingStream { $0.finish() } }
    ) {
        self.exchangeHandler = exchangeHandler
        self.streamHandler = streamHandler
    }

    var openedStreams: Int {
        lock.lock()
        defer { lock.unlock() }
        return _openedStreams
    }

    var terminatedStreams: Int {
        lock.lock()
        defer { lock.unlock() }
        return _terminatedStreams
    }

    func markStreamTerminated() {
        lock.lock()
        _terminatedStreams += 1
        lock.unlock()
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
        let handler: ExchangeHandler
        lock.lock()
        handler = exchangeHandler
        lock.unlock()
        return try await handler(request)
    }

    func openEventStream(
        _ request: RelayHTTPRequest,
        idleTimeout: TimeInterval
    ) async throws -> AsyncThrowingStream<Data, Swift.Error> {
        let handler: StreamHandler
        lock.lock()
        _openedStreams += 1
        handler = streamHandler
        lock.unlock()
        return try await handler(request, idleTimeout)
    }
}

private final class LockedStringList: @unchecked Sendable {
    private let lock = NSLock()
    private var values: [String] = []

    func append(_ value: String) {
        lock.lock()
        values.append(value)
        lock.unlock()
    }

    var snapshot: [String] {
        lock.lock()
        defer { lock.unlock() }
        return values
    }
}

private final class LockedProgressList: @unchecked Sendable {
    private let lock = NSLock()
    private var values: [Double] = []

    func append(_ value: Double) {
        lock.lock()
        values.append(value)
        lock.unlock()
    }

    var snapshot: [Double] {
        lock.lock()
        defer { lock.unlock() }
        return values
    }
}

final class Phase1BStreamingAndCacheTests: XCTestCase {
    private let relayURL = URL(string: "https://relay.cobyte.test")!
    private let routeToken = "cobyte-route-token-0123456789abcdef0123456789"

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

    private static func decodeWireRequest(_ request: RelayHTTPRequest) throws -> (wire: RemoteRequest, compact: Bool) {
        if request.body.first == RequestFrame.tag.rawValue {
            let frame = try FrameDecoder.decodeRequestFrame(from: request.body)
            return (frame.toRemoteRequest(), true)
        }
        return (try JSONDecoder().decode(RemoteRequest.self, from: request.body), false)
    }

    func testIncrementalDeltaFramesAndRichTurnItemsQuestionSecretDecoding() throws {
        // 1. Incremental delta frame decoding & application.
        let delta1JSON = #"{"kind":"delta","threadId":"thr-1","messageId":"m-ai-1","role":"assistant","appendText":"Hello ","fullLength":6,"seq":10}"#
        let delta2JSON = #"{"kind":"delta","threadId":"thr-1","messageId":"m-ai-1","role":"assistant","appendText":"world!","fullLength":12,"seq":11}"#
        let deltaBadLengthJSON = #"{"kind":"delta","threadId":"thr-1","messageId":"m-ai-1","role":"assistant","appendText":"?","fullLength":99,"seq":12}"#

        let event1 = RelayStreamEvent(threadId: "thr-1", seq: 10, payload: Data(delta1JSON.utf8))
        let event2 = RelayStreamEvent(threadId: "thr-1", seq: 11, payload: Data(delta2JSON.utf8))
        let event3 = RelayStreamEvent(threadId: "thr-1", seq: 12, payload: Data(deltaBadLengthJSON.utf8))

        XCTAssertTrue(event1.isDelta)
        guard case .delta(let d1) = event1.decodedFrame(),
              case .delta(let d2) = event2.decodedFrame(),
              case .delta(let d3) = event3.decodedFrame()
        else {
            return XCTFail("Expected .delta stream frames")
        }

        let res1 = RelayStreamDeltaApplier.apply(d1, to: [])
        XCTAssertFalse(res1.needsResync)
        XCTAssertEqual(res1.messages.first?.text, "Hello ")

        let res2 = RelayStreamDeltaApplier.apply(d2, to: res1.messages)
        XCTAssertFalse(res2.needsResync)
        XCTAssertEqual(res2.messages.first?.text, "Hello world!")

        let res3 = RelayStreamDeltaApplier.apply(d3, to: res2.messages)
        XCTAssertTrue(res3.needsResync)

        // 2. Rich structural snapshot decoding (`turnItems`, `cards` with questions & secrets, `queuedMessages`).
        let richSnapshotJSON = #"""
        {
          "seq": 25,
          "running": true,
          "messages": [
            {
              "id": "m-1",
              "role": "user",
              "text": "Check this screenshot",
              "createdAtMs": 1700000001000,
              "turnId": "turn-1",
              "attachments": [
                {"id": "att-1", "name": "screen.png", "mimeType": "image/png", "sizeBytes": 42000, "width": 1170, "height": 2532}
              ]
            }
          ],
          "turnItems": [
            {
              "id": "ti-1",
              "turnId": "turn-1",
              "kind": "tool_call",
              "title": "Read file",
              "status": "completed",
              "toolName": "read_file",
              "filePath": "ios/Package.swift",
              "durationMs": 14
            },
            {
              "id": "ti-2",
              "turnId": "turn-1",
              "kind": "task_list",
              "title": "Checklist",
              "steps": [
                {"id": "s1", "text": "Wire models", "status": "completed"},
                {"id": "s2", "text": "Add tests", "status": "running"}
              ]
            }
          ],
          "cards": [
            {
              "id": "card-q1",
              "kind": "question",
              "text": "Choose deployment target",
              "expiresAtMs": 1700000600000,
              "questions": [
                {"id": "q1", "question": "Platform?", "options": ["iOS", "macOS"], "isMultiSelect": true}
              ]
            },
            {
              "id": "card-sec1",
              "kind": "secret",
              "text": "Provide API token",
              "secretFields": [
                {"name": "token", "label": "API Token", "placeholder": "sk-..."}
              ]
            }
          ],
          "queuedMessages": [
            {"id": "q-msg-1", "text": "Follow up after tests", "createdAtMs": 1700000002000}
          ]
        }
        """#
        let snapEvent = RelayStreamEvent(threadId: "thr-1", seq: 25, payload: Data(richSnapshotJSON.utf8))
        XCTAssertFalse(snapEvent.isDelta)
        guard case .snapshot(let payload) = snapEvent.decodedFrame() else {
            return XCTFail("Expected .snapshot stream frame")
        }
        XCTAssertEqual(payload.messages?.first?.attachments?.first?.width, 1170)
        XCTAssertEqual(payload.turnItems?.count, 2)
        XCTAssertEqual(payload.turnItems?.last?.steps?.count, 2)
        XCTAssertEqual(payload.cards?.first?.questions?.first?.options, ["iOS", "macOS"])
        XCTAssertEqual(payload.cards?.last?.secretFields?.first?.name, "token")
        XCTAssertEqual(payload.queuedMessages?.first?.id, "q-msg-1")
    }

    func testPhase1ATypedOperationsAndChunkedMediaUpload() async throws {
        let paired = try makeSession()
        let recordedOps = LockedStringList()
        let transport = Phase1BMockTransport()

        transport.setExchangeHandler { request in
            let (wire, compact) = try Self.decodeWireRequest(request)
            let plaintext = try Envelope.openRequest(
                readKey: paired.toHostKey,
                identityPublicKey: paired.identity.publicKey,
                request: wire
            )
            let json = try XCTUnwrap(JSONSerialization.jsonObject(with: plaintext) as? [String: Any])
            let op = try XCTUnwrap(json["op"] as? String)
            let params = (json["params"] as? [String: Any]) ?? [:]
            recordedOps.append(op)

            let replyObj: [String: Any]
            switch op {
            case "media.upload":
                let chunkIndex = try XCTUnwrap(params["chunkIndex"] as? Int)
                let total = try XCTUnwrap(params["totalChunks"] as? Int)
                let totalBytes = try XCTUnwrap(params["totalBytes"] as? Int)
                XCTAssertNotNil(params["dataBase64"] as? String)
                let isFinal = chunkIndex == total - 1
                replyObj = [
                    "attachmentId": isFinal ? "att-committed-99" : "",
                    "completed": isFinal,
                    "name": params["fileName"] as? String ?? "photo.jpg",
                    "mimeType": params["mimeType"] as? String ?? "image/jpeg",
                    "sizeBytes": totalBytes,
                ]
            case "message.send":
                XCTAssertEqual(params["attachmentIds"] as? [String], ["att-committed-99"])
                XCTAssertEqual(params["steer"] as? Bool, true)
                replyObj = ["seq": 10]
            case "question.respond":
                XCTAssertEqual(params["requestId"] as? String, "card-q1")
                replyObj = ["seq": 11]
            case "secret.respond":
                XCTAssertEqual(params["cancelled"] as? Bool, false)
                replyObj = ["ok": true, "seq": 12]
            case "thread.manage":
                XCTAssertEqual(params["action"] as? String, "pin")
                replyObj = ["ok": true, "seq": 13]
            case "thread.queue":
                XCTAssertEqual(params["action"] as? String, "steer")
                replyObj = ["ok": true, "threadId": "thr-1", "action": "steer", "seq": 14]
            case "project.detail":
                replyObj = [
                    "projectId": "proj-1",
                    "title": "CoByte",
                    "workspaceRoot": "/repo",
                    "currentBranch": "develop",
                    "branches": ["develop", "main"],
                ]
            case "thread.create":
                XCTAssertEqual(params["branch"] as? String, "feat/ios")
                XCTAssertEqual(params["worktreeMode"] as? String, "worktree")
                XCTAssertEqual(params["model"] as? String, "gpt-5.4")
                replyObj = ["threadId": "thr-new-1", "projectId": "proj-1", "seq": 15]
            case "terminal.session":
                replyObj = [
                    "sessionId": "pty-1",
                    "outputChunk": "$ ",
                    "nextCursor": 2,
                    "running": true,
                    "cwd": "/repo",
                ]
            case "git.ops":
                replyObj = [
                    "ok": true,
                    "branch": "develop",
                    "ahead": 0,
                    "behind": 0,
                    "files": [],
                ]
            case "fs.ops":
                replyObj = [
                    "path": "ios",
                    "entries": [
                        [
                            "path": "ios/Package.swift",
                            "name": "Package.swift",
                            "kind": "file",
                            "sizeBytes": 512,
                            "mtimeMs": 1700000000000,
                        ],
                    ],
                    "truncated": false,
                ]
            case "rpc.call":
                replyObj = ["ok": true, "environmentId": "local", "label": "CoByte Host"]
            case "rpc.http":
                replyObj = [
                    "status": 200,
                    "headers": ["content-type": "application/json"],
                    "bodyBase64": Data(#"{"healthy":true}"#.utf8).base64EncodedString(),
                ]
            default:
                XCTFail("Unexpected op \(op)")
                replyObj = ["ok": false]
            }

            let replyBytes = try JSONSerialization.data(withJSONObject: replyObj)
            let sealed = try Envelope.sealReply(
                writeKey: paired.toClientKey,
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

        let connector = try RelayClientConnector(
            configuration: RelayClientConfiguration(baseURL: relayURL, routeToken: routeToken),
            session: paired.session,
            transport: transport
        )

        // 150 KiB payload splits into 3 chunks of 64 KiB.
        let sampleData = Data(repeating: 0xAB, count: 150 * 1024)
        let progressList = LockedProgressList()
        let uploaded = try await connector.uploadAttachment(
            fileName: "photo.jpg",
            mimeType: "image/jpeg",
            data: sampleData,
            chunkSize: 64 * 1024
        ) { fraction in
            progressList.append(fraction)
        }
        XCTAssertEqual(uploaded.attachmentId, "att-committed-99")
        XCTAssertEqual(progressList.snapshot.count, 3)
        XCTAssertEqual(progressList.snapshot.last ?? 0, 1.0, accuracy: 0.0001)

        _ = try await connector.sendMessage(
            threadId: "thr-1",
            text: "Steer with photo",
            attachmentIds: [uploaded.attachmentId],
            steer: true
        )
        _ = try await connector.respondToQuestion(
            requestId: "card-q1",
            threadId: "thr-1",
            answers: ["q1": "iOS"]
        )
        _ = try await connector.respondToSecret(
            requestId: "card-sec1",
            threadId: "thr-1",
            values: ["token": "sk-test"]
        )
        _ = try await connector.manageThread(threadId: "thr-1", action: .pin)
        let queueReply = try await connector.manageQueue(
            threadId: "thr-1",
            action: .steer,
            queuedRunId: "q-1"
        )
        XCTAssertEqual(queueReply.ok, true)

        let detail = try await connector.fetchProjectDetail(projectId: "proj-1")
        XCTAssertEqual(detail.projectId, "proj-1")
        XCTAssertEqual(detail.currentBranch, "develop")

        let created = try await connector.createThread(
            projectId: "proj-1",
            title: "iOS Cockpit",
            runtimeMode: "approval-required",
            branch: "feat/ios",
            worktreeMode: "worktree",
            providerInstanceId: "openai",
            model: "gpt-5.4",
            reasoningEffort: "high"
        )
        XCTAssertEqual(created.threadId, "thr-new-1")

        let term = try await connector.terminalSession(action: .open, projectId: "proj-1", cols: 80, rows: 24)
        XCTAssertEqual(term.sessionId, "pty-1")
        XCTAssertEqual(term.outputChunk, "$ ")

        let git = try await connector.gitOps(action: "status", projectId: "proj-1")
        XCTAssertEqual(git.branch, "develop")

        let fs = try await connector.fsOps(action: "list", projectId: "proj-1", path: "ios")
        XCTAssertEqual(fs.entries?.first?.name, "Package.swift")
        XCTAssertEqual(fs.entries?.first?.isDirectory, false)

        let rpc = try await connector.rpcCall(method: "server.probe", paramsJSON: .object([:]))
        XCTAssertEqual(rpc.ok, true)

        let http = try await connector.rpcHttp(method: "GET", path: "/api/health")
        XCTAssertEqual(http.status, 200)
        XCTAssertEqual(http.decodedBodyText(), #"{"healthy":true}"#)

        XCTAssertEqual(recordedOps.snapshot.filter { $0 == "media.upload" }.count, 3)
    }

    func testDebouncedLocalSnapshotCacheCoalescesStreamingWrites() async throws {
        let tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("CoByteDebouncedCacheTests-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempRoot) }

        let cache = LocalSnapshotCache(
            rootDirectory: tempRoot,
            maxMessagesPerThread: 50,
            maxCachedThreads: 10,
            debounceInterval: 0.08,
            pruneInterval: 60.0,
            pruneWriteThreshold: 16
        )

        // Burst 12 rapid streaming updates -> memory is always immediately fresh, disk coalesces to 1 write.
        for step in 1...12 {
            let snap = CachedThreadSnapshot(
                threadId: "thr-stream",
                seq: UInt64(step),
                running: step < 12,
                messages: [RelayThreadMessageItem(id: "m1", role: "assistant", text: "Token \(step)")],
                turnItems: [RelayTurnItem(id: "ti-1", kind: "reasoning", title: "Thinking")]
            )
            await cache.saveThreadAsync(snap, scope: "scope-1")
        }

        XCTAssertEqual(cache.loadThreadFromMemory(threadId: "thr-stream", scope: "scope-1")?.seq, 12)
        let metricsBeforeDebounce = await cache.persistenceMetrics()
        XCTAssertEqual(metricsBeforeDebounce.diskWrites, 0)

        // Wait for debounce window to fire once.
        try await Task.sleep(nanoseconds: 160_000_000)
        let metricsAfterDebounce = await cache.persistenceMetrics()
        XCTAssertEqual(metricsAfterDebounce.diskWrites, 1)
        XCTAssertEqual(metricsAfterDebounce.pruneScans, 0)

        // Cold async read recovers final coalesced snapshot including `turnItems`.
        let coldReader = LocalSnapshotCache(rootDirectory: tempRoot)
        let hydrated = await coldReader.loadThreadAsync(threadId: "thr-stream", scope: "scope-1")
        XCTAssertEqual(hydrated?.seq, 12)
        XCTAssertEqual(hydrated?.messages.first?.text, "Token 12")
        XCTAssertEqual(hydrated?.turnItems?.first?.kind, "reasoning")
    }

    @MainActor
    func testAppConnectionManagerSingleStreamNetworkHandoffAndBackgroundLifecycle() async throws {
        let paired = try makeSession()
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("CoByteAppConnTests-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let keychainStorage = Phase1BMemoryKeychainStorage()
        let keychain = SessionKeychain(
            service: "com.cobyte.ios.tests.conn",
            accessibility: SessionKeychain.lockScreenAccessibility,
            storage: keychainStorage
        )
        _ = try keychain.saveHost(
            VaultHostRecord(
                hostId: "host-main",
                label: "Main PC",
                environmentId: "env-main",
                relayURL: relayURL,
                routeToken: routeToken,
                session: paired.session
            ),
            makeActive: true
        )

        let outbox = PersistentOutbox(
            storageURL: tempDir.appendingPathComponent("outbox.enc"),
            keychainStorage: keychainStorage,
            appGroupIdentifier: nil
        )
        let cache = LocalSnapshotCache(
            rootDirectory: tempDir.appendingPathComponent("cache", isDirectory: true),
            debounceInterval: 0.5
        )
        let pathMonitor = MockNetworkPathMonitor(
            initial: NetworkPathSnapshot(isSatisfied: true, interfaceKind: .wifi)
        )
        let transport = Phase1BMockTransport()
        let nowMs = UInt64(Date().timeIntervalSince1970 * 1000)
        let expectedFp = LanDirectController.deriveHostKeyFingerprint(signingKeyBase64URL: paired.session.signingKey)

        transport.setExchangeHandler { request in
            let (wire, compact) = try Self.decodeWireRequest(request)
            let plaintext = try Envelope.openRequest(
                readKey: paired.toHostKey,
                identityPublicKey: paired.identity.publicKey,
                request: wire
            )
            let json = try XCTUnwrap(JSONSerialization.jsonObject(with: plaintext) as? [String: Any])
            let op = try XCTUnwrap(json["op"] as? String)
            let replyObj: [String: Any]
            switch op {
            case "lan.candidates":
                replyObj = [
                    "enabled": true,
                    "hostId": "host-main",
                    "windowSeconds": 60,
                    "issuedAt": nowMs,
                    "expiresAt": nowMs + 60_000,
                    "nonce": "n-lan-1",
                    "fingerprint": expectedFp,
                    "candidates": [
                        [
                            "hostId": "host-main",
                            "family": "ipv4",
                            "address": "192.168.1.50",
                            "port": 3773,
                            "scheme": "http",
                            "fingerprint": expectedFp,
                            "nonce": "n-lan-1",
                            "expiresAt": nowMs + 60_000,
                        ],
                    ],
                ]
            case "hb":
                replyObj = ["seq": 5]
            default:
                replyObj = ["seq": 6]
            }
            let replyBytes = try JSONSerialization.data(withJSONObject: replyObj)
            let sealed = try Envelope.sealReply(
                writeKey: paired.toClientKey,
                request: wire,
                plaintext: replyBytes
            )
            let body = compact ? FrameEncoder.encode(try ReplyFrame(reply: sealed)) : try JSONEncoder().encode(sealed)
            return RelayHTTPResponse(statusCode: 200, body: body)
        }

        transport.setStreamHandler { [weak transport] _, _ in
            AsyncThrowingStream { continuation in
                continuation.onTermination = { _ in
                    transport?.markStreamTerminated()
                }
            }
        }

        let manager = AppConnectionManager(
            keychain: keychain,
            outbox: outbox,
            snapshotCache: cache,
            pathMonitor: pathMonitor,
            transportFactory: { transport },
            lanProbeHandlerFactory: { _, _, _ in
                { candidate, _ in
                    LanProbeReply(
                        ok: true,
                        hostId: candidate.hostId,
                        fingerprint: candidate.fingerprint,
                        nonce: candidate.nonce,
                        echoedAt: nowMs
                    )
                }
            },
            lanDirectEnabled: true
        )
        defer { manager.shutdown() }

        await manager.bootstrap()
        XCTAssertTrue(manager.isBootstrapped)
        XCTAssertEqual(manager.activeHost?.hostId, "host-main")
        XCTAssertTrue(manager.status.isLanDirect)

        // Single active stream: switching .shell -> .thread("thr-1") terminates the first stream cleanly.
        manager.setWatchTarget(.shell)
        try await Task.sleep(nanoseconds: 40_000_000)
        XCTAssertEqual(transport.openedStreams, 1)

        manager.setWatchTarget(.thread("thr-1"))
        try await Task.sleep(nanoseconds: 40_000_000)
        XCTAssertEqual(transport.openedStreams, 2)
        XCTAssertGreaterThanOrEqual(transport.terminatedStreams, 1)

        // Switching Wi-Fi -> Cellular immediately falls back from LAN Direct to Relay.
        pathMonitor.emit(NetworkPathSnapshot(isSatisfied: true, interfaceKind: .cellular, isExpensive: true))
        try await Task.sleep(nanoseconds: 60_000_000)
        XCTAssertEqual(manager.activeRouteMode, .relay)
        if case .onlineRelay = manager.status {
            // Expected online relay state.
        } else {
            XCTFail("Expected onlineRelay after switching to cellular, got \(manager.status)")
        }

        // Backgrounding cancels active streams and pauses polling.
        await manager.suspendForBackground()
        XCTAssertEqual(manager.status, .backgroundPaused)

        // Resuming restores online state cleanly.
        await manager.resumeFromBackground()
        XCTAssertTrue(manager.status.isOnline)
    }

    func testCoByteDateFormattersFormattingAndCountdowns() {
        let formatters = CoByteDateFormatters(locale: Locale(identifier: "en_US_POSIX"))
        let nowMs: UInt64 = 1_700_000_000_000
        let twoMinutesAgo = nowMs - 120_000
        let rel = formatters.relativeTime(
            fromMs: twoMinutesAgo,
            relativeTo: Date(timeIntervalSince1970: TimeInterval(nowMs) / 1000.0)
        )
        XCTAssertFalse(rel.isEmpty)
        XCTAssertEqual(formatters.relativeTime(fromMs: 0), "")
        XCTAssertEqual(formatters.countdownString(untilMs: nowMs + 65_000, nowMs: nowMs), "01:05")
        XCTAssertEqual(formatters.countdownString(untilMs: nowMs - 1_000, nowMs: nowMs), "Expired")
        XCTAssertNotNil(formatters.parseISO8601("2026-12-08T14:30:00Z"))
        XCTAssertNotNil(formatters.parseISO8601("2026-12-08T14:30:00.123Z"))
    }
}
