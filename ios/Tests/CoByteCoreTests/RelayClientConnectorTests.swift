import CryptoKit
import Foundation
import XCTest
@testable import CoByteCore

// MARK: - Deterministic Mock Transport

private final class MockRelayTransport: RelayTransport, @unchecked Sendable {
    typealias ExchangeHandler = @Sendable (RelayHTTPRequest) async throws -> RelayHTTPResponse
    typealias StreamHandler = @Sendable (RelayHTTPRequest, TimeInterval) async throws -> AsyncThrowingStream<Data, Swift.Error>

    private let lock = NSLock()
    private var _exchangeRequests: [RelayHTTPRequest] = []
    private var _streamRequests: [RelayHTTPRequest] = []
    private var exchangeHandler: ExchangeHandler
    private var streamHandler: StreamHandler

    init(
        exchangeHandler: @escaping ExchangeHandler = { _ in
            RelayHTTPResponse(statusCode: 500, body: Data())
        },
        streamHandler: @escaping StreamHandler = { _, _ in
            AsyncThrowingStream { $0.finish() }
        }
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
        let handler: ExchangeHandler
        lock.lock()
        _exchangeRequests.append(request)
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
        _streamRequests.append(request)
        handler = streamHandler
        lock.unlock()
        return try await handler(request, idleTimeout)
    }
}

private final class AsyncGate: @unchecked Sendable {
    private let lock = NSLock()
    private var opened = false
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private var arrivalWaiters: [CheckedContinuation<Void, Never>] = []
    private var arrivals = 0

    func markArrivedAndWait() async {
        let shouldWait: Bool = {
            lock.lock()
            arrivals += 1
            let toNotify = arrivalWaiters
            arrivalWaiters.removeAll()
            let wait = !opened
            lock.unlock()
            for waiter in toNotify {
                waiter.resume()
            }
            return wait
        }()
        guard shouldWait else { return }
        await withCheckedContinuation { continuation in
            lock.lock()
            if opened {
                lock.unlock()
                continuation.resume()
            } else {
                waiters.append(continuation)
                lock.unlock()
            }
        }
    }

    func waitForArrival() async {
        await withCheckedContinuation { continuation in
            lock.lock()
            if arrivals > 0 {
                lock.unlock()
                continuation.resume()
            } else {
                arrivalWaiters.append(continuation)
                lock.unlock()
            }
        }
    }

    func open() {
        lock.lock()
        opened = true
        let toResume = waiters
        waiters.removeAll()
        lock.unlock()
        for waiter in toResume {
            waiter.resume()
        }
    }
}

private final class LockedRecorder<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var values: [T] = []

    func append(_ value: T) {
        lock.lock()
        values.append(value)
        lock.unlock()
    }

    var snapshot: [T] {
        lock.lock()
        defer { lock.unlock() }
        return values
    }
}

private final class LockedCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var value = 0

    func incrementAndGet() -> Int {
        lock.lock()
        defer { lock.unlock() }
        value += 1
        return value
    }

    var current: Int {
        lock.lock()
        defer { lock.unlock() }
        return value
    }
}

private struct GoldenTestSession: @unchecked Sendable {
    let session: RemoteSession
    let hostPrivate: P256.KeyAgreement.PrivateKey
    let clientPrivate: P256.KeyAgreement.PrivateKey
    let identityPrivate: P256.Signing.PrivateKey
    let toHostKey: SymmetricKey
    let toClientKey: SymmetricKey
}

// MARK: - RelayClientConnectorTests

final class RelayClientConnectorTests: XCTestCase {
    private let baseURL = URL(string: "https://relay.cobyte.test")!
    private let routeToken = "cobyte-route-token-0123456789abcdef0123456789"
    private let deviceToken = "ios-device-hint-01"

    private func makeGoldenSession() throws -> GoldenTestSession {
        let hostPrivate = try P256.KeyAgreement.PrivateKey(rawRepresentation: GoldenVector.hostPrivateScalar)
        let clientPrivate = try P256.KeyAgreement.PrivateKey(rawRepresentation: GoldenVector.clientPrivateScalar)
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
        return GoldenTestSession(
            session: session,
            hostPrivate: hostPrivate,
            clientPrivate: clientPrivate,
            identityPrivate: identityPrivate,
            toHostKey: toHostKey,
            toClientKey: toClientKey
        )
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

    // MARK: 1. Full PairHello -> Invite Exchange -> Session Derivation Against Golden Vectors

    func testPairHelloInviteExchangeAndSessionDerivationGoldenRoundTrip() async throws {
        let golden = try makeGoldenSession()
        let expectedRouteHeader = Data(SHA256.hash(data: Data(routeToken.utf8))).base64URLEncodedString()
        XCTAssertEqual(expectedRouteHeader.count, 43)

        let transport = MockRelayTransport()
        let hostConfirmedFlag = LockedCounter()

        transport.setExchangeHandler { [expectedRouteHeader, routeToken, deviceToken] request in
            XCTAssertEqual(request.url.path, "/v1/remote/exchange")
            XCTAssertEqual(request.headers["Authorization"], "Bearer \(routeToken)")
            XCTAssertEqual(request.headers["X-CoByte-Route"], expectedRouteHeader)
            XCTAssertEqual(request.headers["X-CoByte-Device"], deviceToken)

            // Step 1: JSON PairHello exchange
            if request.body.first != RequestFrame.tag.rawValue,
               let hello = try? JSONDecoder().decode(PairHello.self, from: request.body),
               hello.kind == "hello"
            {
                XCTAssertEqual(request.headers["Content-Type"], "application/json")
                XCTAssertEqual(hello.deviceId, GoldenVector.deviceId)
                XCTAssertEqual(hello.clientKey, GoldenVector.clientKey)
                XCTAssertEqual(hello.deviceKey, GoldenVector.deviceKey)
                XCTAssertEqual(hello.proof, GoldenVector.pairProof)

                // Simulate host-side receivePair verification against Track 0 golden vectors.
                let hostDerived = try KeyDerivation.derivePairKeys(
                    invite: GoldenVector.invite,
                    clientKey: hello.clientKey,
                    deviceKey: hello.deviceKey,
                    deviceId: hello.deviceId,
                    localPrivateKey: golden.hostPrivate,
                    remotePublicKeySPKI: hello.clientKey
                )
                XCTAssertEqual(hostDerived.sas, GoldenVector.sas)
                try KeyDerivation.verifyPairProof(
                    hello.proof,
                    using: hostDerived.requestKey,
                    transcript: hostDerived.transcript
                )
                return RelayHTTPResponse(
                    statusCode: 200,
                    headers: ["content-type": "application/json"],
                    body: Data(#"{"ok":true}"#.utf8)
                )
            }

            // Step 2+: Authenticated binary 0xc1 or JSON RemoteRequest
            let (wire, compact) = try Self.decodeWireRequest(request)
            let plaintext = try Envelope.openRequest(
                readKey: golden.toHostKey,
                identityPublicKey: golden.identityPrivate.publicKey,
                request: wire
            )

            if plaintext == GoldenVector.reqPlaintext {
                // Return exact Track 0 golden 0xc2 binary reply or JSON reply.
                let reply = GoldenVector.wireReply
                let responseBody = compact
                    ? FrameEncoder.encode(try ReplyFrame(reply: reply))
                    : try JSONEncoder().encode(reply)
                return RelayHTTPResponse(
                    statusCode: 200,
                    headers: ["content-type": compact ? "application/octet-stream" : "application/json"],
                    body: responseBody
                )
            }

            // Handle pair.confirm
            let json = try XCTUnwrap(
                JSONSerialization.jsonObject(with: plaintext) as? [String: Any]
            )
            XCTAssertEqual(json["op"] as? String, "pair.confirm")
            let params = try XCTUnwrap(json["params"] as? [String: Any])
            XCTAssertEqual(params["sas"] as? String, GoldenVector.sas)
            if hostConfirmedFlag.incrementAndGet() == 1 {
                // The host committed the session but the confirmation reply was lost.
                throw URLError(.networkConnectionLost)
            }

            let reply = try Envelope.sealReply(
                writeKey: golden.toClientKey,
                request: wire,
                plaintext: Data(#"{"ok":true}"#.utf8)
            )
            let responseBody = compact
                ? FrameEncoder.encode(try ReplyFrame(reply: reply))
                : try JSONEncoder().encode(reply)
            return RelayHTTPResponse(
                statusCode: 200,
                headers: ["content-type": "application/octet-stream"],
                body: responseBody
            )
        }

        let config = RelayClientConfiguration(
            baseURL: baseURL,
            routeToken: routeToken,
            deviceToken: deviceToken,
            preferBinaryTransport: true,
            maxRequestRetries: 0
        )
        let connector = try RelayClientConnector(
            configuration: config,
            transport: transport,
            nowMs: { GoldenVector.reqTime },
            nonceProvider: { Nonce(rawValue: GoldenVector.reqIv)! }
        )

        // 1. Pair via JSON PairHello
        let pairResult = try await connector.pair(
            invite: GoldenVector.invite,
            deviceId: try XCTUnwrap(DeviceUUID(rawValue: GoldenVector.deviceId)),
            exchangeKey: golden.clientPrivate,
            identityKey: golden.identityPrivate,
            proofNonce: try XCTUnwrap(Nonce(rawValue: GoldenVector.pairProofIv))
        )

        XCTAssertEqual(pairResult.sas, GoldenVector.sas)
        XCTAssertEqual(pairResult.hello.proof, GoldenVector.pairProof)
        XCTAssertEqual(
            GoldenVector.dataToHex(pairResult.session.writeKey.withUnsafeBytes { Data($0) }),
            GoldenVector.toHostHex
        )
        XCTAssertEqual(
            GoldenVector.dataToHex(pairResult.session.readKey.withUnsafeBytes { Data($0) }),
            GoldenVector.toClientHex
        )
        let pendingState = await connector.connectionState()
        XCTAssertEqual(
            pendingState,
            .pendingConfirmation(deviceId: GoldenVector.deviceId, sas: GoldenVector.sas)
        )

        // 2. Confirm pairing via binary 0xc1 transport
        do {
            try await connector.confirmPairing(nonce: .random())
            XCTFail("Expected the first confirmation reply to be lost")
        } catch {
            XCTAssertEqual(hostConfirmedFlag.current, 1)
        }
        try await connector.confirmPairing(nonce: .random())
        XCTAssertEqual(hostConfirmedFlag.current, 2)
        let pairedState = await connector.connectionState()
        XCTAssertEqual(pairedState, .paired(deviceId: GoldenVector.deviceId))

        // 3. Send golden plaintext request over binary 0xc1 and verify 0xc2 reply decryption
        let reqNonce = try XCTUnwrap(Nonce(rawValue: GoldenVector.reqIv))
        let binaryReply = try await connector.sendPlaintext(
            GoldenVector.reqPlaintext,
            transport: .binary,
            timestampMs: GoldenVector.reqTime,
            nonce: reqNonce
        )
        XCTAssertEqual(binaryReply, GoldenVector.replyPlaintext)

        let binarySent = try XCTUnwrap(transport.exchangeRequests.last)
        XCTAssertEqual(binarySent.headers["Content-Type"], "application/octet-stream")
        XCTAssertEqual(binarySent.body.first, RequestFrame.tag.rawValue)
        let decodedC1 = try FrameDecoder.decodeRequestFrame(from: binarySent.body)
        XCTAssertEqual(decodedC1.deviceId.rawValue, GoldenVector.deviceId)
        XCTAssertEqual(decodedC1.timestampMs, GoldenVector.reqTime)
        XCTAssertEqual(decodedC1.nonce, reqNonce)
        XCTAssertEqual(decodedC1.payload.base64URLEncodedString(), GoldenVector.reqBody)
        XCTAssertTrue(PoP.verify(decodedC1, using: golden.identityPrivate.publicKey))

        // 4. Verify JSON transport mode also round-trips {iv, body} reply cleanly
        let jsonReply = try await connector.sendPlaintext(
            GoldenVector.reqPlaintext,
            transport: .json,
            timestampMs: GoldenVector.reqTime,
            nonce: reqNonce
        )
        XCTAssertEqual(jsonReply, GoldenVector.replyPlaintext)
        let jsonSent = try XCTUnwrap(transport.exchangeRequests.last)
        XCTAssertEqual(jsonSent.headers["Content-Type"], "application/json")
        XCTAssertNotEqual(jsonSent.body.first, RequestFrame.tag.rawValue)
    }

    // MARK: 2. commandId Deduplication in In-Memory Outbox

    func testCommandIdDeduplicationSkipsDuplicateSendsAndReturnsStoredFuture() async throws {
        let golden = try makeGoldenSession()
        let gate = AsyncGate()
        let sendCounter = LockedCounter()
        let commandId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"

        let transport = MockRelayTransport(
            exchangeHandler: { request in
                let sendIndex = sendCounter.incrementAndGet()
                let (wire, compact) = try Self.decodeWireRequest(request)
                let plaintext = try Envelope.openRequest(
                    readKey: golden.toHostKey,
                    identityPublicKey: golden.identityPrivate.publicKey,
                    request: wire
                )
                let parsed = try XCTUnwrap(
                    JSONSerialization.jsonObject(with: plaintext) as? [String: Any]
                )
                let params = try XCTUnwrap(parsed["params"] as? [String: Any])
                let receivedCommandId = try XCTUnwrap(params["commandId"] as? String)

                // Hold the first request open so concurrent duplicate callers hit the in-flight future.
                if sendIndex == 1 {
                    await gate.markArrivedAndWait()
                }

                let replyPlaintext = Data(
                    #"{"seq":\#(sendIndex * 10),"commandId":"\#(receivedCommandId)"}"#.utf8
                )
                let sealedReply = try Envelope.sealReply(
                    writeKey: golden.toClientKey,
                    request: wire,
                    plaintext: replyPlaintext
                )
                let body = compact
                    ? FrameEncoder.encode(try ReplyFrame(reply: sealedReply))
                    : try JSONEncoder().encode(sealedReply)
                return RelayHTTPResponse(statusCode: 200, body: body)
            }
        )

        let config = RelayClientConfiguration(
            baseURL: baseURL,
            routeToken: routeToken,
            preferBinaryTransport: true,
            maxRequestRetries: 0
        )
        let connector = try RelayClientConnector(
            configuration: config,
            session: golden.session,
            transport: transport
        )

        // Fire 3 concurrent requests with the exact same UUIDv4 commandId.
        async let firstCall = connector.sendCommand(
            op: "message.send",
            params: ["threadId": .string("t-1"), "text": .string("hello")],
            commandId: commandId
        )
        await gate.waitForArrival()

        async let secondCall = connector.sendCommand(
            op: "message.send",
            params: ["threadId": .string("t-1"), "text": .string("hello")],
            commandId: commandId.uppercased()
        )
        async let thirdCall = connector.sendCommand(
            op: "message.send",
            params: ["threadId": .string("t-1"), "text": .string("hello")],
            commandId: commandId
        )

        let inFlightStats = await connector.outboxStats()
        XCTAssertEqual(inFlightStats, RelayOutboxStats(inFlightCount: 1, completedCount: 0))
        XCTAssertEqual(sendCounter.current, 1)

        gate.open()

        let (result1, result2, result3) = try await (firstCall, secondCall, thirdCall)
        let expectedPayload = Data(#"{"seq":10,"commandId":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"}"#.utf8)
        XCTAssertEqual(result1, expectedPayload)
        XCTAssertEqual(result2, expectedPayload)
        XCTAssertEqual(result3, expectedPayload)
        XCTAssertEqual(sendCounter.current, 1)

        let completedStats = await connector.outboxStats()
        XCTAssertEqual(completedStats, RelayOutboxStats(inFlightCount: 0, completedCount: 1))

        // A subsequent duplicate call after completion must also skip send and return cached result.
        let fourthResult = try await connector.sendCommand(
            op: "message.send",
            params: ["threadId": .string("t-1"), "text": .string("hello")],
            commandId: commandId
        )
        XCTAssertEqual(fourthResult, expectedPayload)
        XCTAssertEqual(sendCounter.current, 1)

        // A distinct UUIDv4 commandId must send normally.
        let secondCommandId = "11111111-2222-4333-9444-555555555555"
        let fifthResult = try await connector.sendCommand(
            op: "message.send",
            params: ["threadId": .string("t-1"), "text": .string("next")],
            commandId: secondCommandId
        )
        XCTAssertEqual(
            fifthResult,
            Data(#"{"seq":20,"commandId":"11111111-2222-4333-9444-555555555555"}"#.utf8)
        )
        XCTAssertEqual(sendCounter.current, 2)

        // Invalid non-UUIDv4 commandId must fail before hitting transport.
        do {
            _ = try await connector.sendCommand(op: "message.send", commandId: "not-a-uuid-v4")
            XCTFail("Expected invalidCommandId error")
        } catch let error as RelayClientConnectorError {
            XCTAssertEqual(error, .invalidCommandId("not-a-uuid-v4"))
        }
        XCTAssertEqual(sendCounter.current, 2)
    }

    // MARK: 3. SSE afterSequence Incremental Recovery After Mid-Stream Disconnect

    func testSSEDisconnectReconnectsWithBackoffAndResumesFromAfterSequence() async throws {
        let golden = try makeGoldenSession()
        let attemptCounter = LockedCounter()
        let recordedAfterSequences = LockedRecorder<UInt64>()
        let recordedSleepDelays = LockedRecorder<TimeInterval>()
        let openingRequests = LockedRecorder<RemoteRequest>()

        let transport = MockRelayTransport(
            streamHandler: { request, _ in
                XCTAssertEqual(request.url.path, "/v1/remote/events")
                XCTAssertEqual(request.headers["Accept"], "text/event-stream")

                let (openingWire, _) = try Self.decodeWireRequest(request)
                openingRequests.append(openingWire)
                let plaintext = try Envelope.openRequest(
                    readKey: golden.toHostKey,
                    identityPublicKey: golden.identityPrivate.publicKey,
                    request: openingWire
                )
                let parsed = try XCTUnwrap(
                    JSONSerialization.jsonObject(with: plaintext) as? [String: Any]
                )
                XCTAssertEqual(parsed["op"] as? String, "stream.thread")
                let params = try XCTUnwrap(parsed["params"] as? [String: Any])
                XCTAssertEqual(params["threadId"] as? String, "thread-recovery")
                // Verify resumeFrom is NEVER used on /v1/remote/*
                XCTAssertNil(params["resumeFrom"])
                let afterSequence = try XCTUnwrap((params["afterSequence"] as? NSNumber)?.uint64Value)
                recordedAfterSequences.append(afterSequence)

                let attempt = attemptCounter.incrementAndGet()
                return AsyncThrowingStream { continuation in
                    do {
                        if attempt == 1 {
                            XCTAssertEqual(afterSequence, 0)
                            let frame1 = try Self.makeSSEDataFrame(
                                reply: try Envelope.sealReply(
                                    writeKey: golden.toClientKey,
                                    request: openingWire,
                                    plaintext: Data(#"{"seq":1,"kind":"delta"}"#.utf8)
                                )
                            )
                            let frame2 = try Self.makeSSEDataFrame(
                                reply: try Envelope.sealReply(
                                    writeKey: golden.toClientKey,
                                    request: openingWire,
                                    plaintext: Data(#"{"seq":2,"kind":"delta"}"#.utf8)
                                )
                            )
                            // Split frame1 across two chunks to also verify incremental SSE framing.
                            let split = frame1.count / 2
                            continuation.yield(Data(frame1[..<split]))
                            continuation.yield(Data(frame1[split...]))
                            continuation.yield(frame2)
                            // Simulate abrupt mid-stream disconnect before seq 3.
                            continuation.finish(
                                throwing: RelayClientConnectorError.streamDisconnected("Simulated TCP reset")
                            )
                        } else {
                            XCTAssertEqual(afterSequence, 2)
                            // Include an overlapping seq=2 frame (must be skipped) followed by seq=3 and seq=4,
                            // all encrypted using the NEW opening-stream request's AAD.
                            let overlap2 = try Self.makeSSEDataFrame(
                                reply: try Envelope.sealReply(
                                    writeKey: golden.toClientKey,
                                    request: openingWire,
                                    plaintext: Data(#"{"seq":2,"kind":"overlap"}"#.utf8)
                                )
                            )
                            let frame3 = try Self.makeSSEDataFrame(
                                reply: try Envelope.sealReply(
                                    writeKey: golden.toClientKey,
                                    request: openingWire,
                                    plaintext: Data(#"{"seq":3,"kind":"recovered"}"#.utf8)
                                )
                            )
                            let frame4 = try Self.makeSSEDataFrame(
                                reply: try Envelope.sealReply(
                                    writeKey: golden.toClientKey,
                                    request: openingWire,
                                    plaintext: Data(#"{"seq":4,"kind":"done"}"#.utf8)
                                )
                            )
                            continuation.yield(overlap2 + frame3 + frame4)
                            continuation.finish()
                        }
                    } catch {
                        continuation.finish(throwing: error)
                    }
                }
            }
        )

        let reconnectPolicy = RelayReconnectPolicy(
            initialDelay: 0.5,
            maxDelay: 8.0,
            multiplier: 2.0,
            jitterFactor: 0.2,
            maxAttempts: 3
        )
        let config = RelayClientConfiguration(
            baseURL: baseURL,
            routeToken: routeToken,
            reconnectPolicy: reconnectPolicy,
            maxEventBufferSize: 16
        )
        let connector = try RelayClientConnector(
            configuration: config,
            session: golden.session,
            transport: transport,
            sleep: { delay in
                recordedSleepDelays.append(delay)
            },
            jitterProvider: { 0.75 }
        )

        let recovered = try await connector.drainThreadEventsUntilIdle(
            threadId: "thread-recovery",
            afterSequence: 0
        )

        XCTAssertEqual(recovered.map(\.seq), [1, 2, 3, 4])
        XCTAssertEqual(recovered.map(\.threadId), Array(repeating: "thread-recovery", count: 4))
        XCTAssertEqual(recovered[1].payload, Data(#"{"seq":2,"kind":"delta"}"#.utf8))
        XCTAssertEqual(recovered[2].payload, Data(#"{"seq":3,"kind":"recovered"}"#.utf8))
        XCTAssertEqual(recovered[3].payload, Data(#"{"seq":4,"kind":"done"}"#.utf8))
        let lastSeq = await connector.lastSeenSequence(for: "thread-recovery")
        XCTAssertEqual(lastSeq, 4)

        XCTAssertEqual(attemptCounter.current, 2)
        XCTAssertEqual(recordedAfterSequences.snapshot, [0, 2])
        // Expected jittered delay for attempt 0: base=0.5, span=0.1, [0.4, 0.6], unit=0.75 -> 0.55
        XCTAssertEqual(recordedSleepDelays.snapshot.count, 1)
        XCTAssertEqual(recordedSleepDelays.snapshot[0], 0.55, accuracy: 0.0001)

        // Confirm reconnect used a fresh opening-stream nonce (distinct AAD).
        let openings = openingRequests.snapshot
        XCTAssertEqual(openings.count, 2)
        XCTAssertNotEqual(openings[0].nonce, openings[1].nonce)
    }

    // MARK: 4. Configuration Validation, Non-Retryable 403, Bounded Drain & Framing Parsers

    func testConfigurationValidationAndAuthHeaders() throws {
        let valid = RelayClientConfiguration(
            baseURL: URL(string: "http://127.0.0.1:8787")!,
            routeToken: routeToken,
            deviceToken: String(repeating: "a", count: 96)
        )
        XCTAssertNoThrow(try valid.validate())
        XCTAssertEqual(valid.exchangeURL.absoluteString, "http://127.0.0.1:8787/v1/remote/exchange")
        XCTAssertEqual(valid.eventsURL.absoluteString, "http://127.0.0.1:8787/v1/remote/events")

        let oversizedDevice = RelayClientConfiguration(
            baseURL: baseURL,
            routeToken: routeToken,
            deviceToken: String(repeating: "x", count: 97)
        )
        XCTAssertThrowsError(try oversizedDevice.validate())

        let insecureRemote = RelayClientConfiguration(
            baseURL: URL(string: "http://relay.example.com")!,
            routeToken: routeToken
        )
        XCTAssertThrowsError(try insecureRemote.validate())
    }

    func testSSEForbiddenDoesNotRetryAndBoundedDrainCapsOutput() async throws {
        let golden = try makeGoldenSession()
        let forbiddenAttempts = LockedCounter()
        let forbiddenTransport = MockRelayTransport(
            streamHandler: { _, _ in
                _ = forbiddenAttempts.incrementAndGet()
                throw RelayClientConnectorError.forbidden
            }
        )
        let forbiddenConnector = try RelayClientConnector(
            configuration: RelayClientConfiguration(
                baseURL: baseURL,
                routeToken: routeToken,
                reconnectPolicy: RelayReconnectPolicy(initialDelay: 0.01, maxAttempts: 5)
            ),
            session: golden.session,
            transport: forbiddenTransport,
            sleep: { _ in }
        )

        do {
            _ = try await forbiddenConnector.drainThreadEventsUntilIdle(threadId: "t-forbidden")
            XCTFail("Expected forbidden error")
        } catch let error as RelayClientConnectorError {
            XCTAssertEqual(error, .forbidden)
        }
        XCTAssertEqual(forbiddenAttempts.current, 1)

        // Verify bounded buffer drain stops at maxEventBufferSize even if stream yields more events.
        let burstTransport = MockRelayTransport(
            streamHandler: { request, _ in
                let (openingWire, _) = try Self.decodeWireRequest(request)
                return AsyncThrowingStream { continuation in
                    do {
                        for seq in UInt64(1)...UInt64(10) {
                            let frame = try Self.makeSSEDataFrame(
                                reply: try Envelope.sealReply(
                                    writeKey: golden.toClientKey,
                                    request: openingWire,
                                    plaintext: Data(#"{"seq":\#(seq)}"#.utf8)
                                )
                            )
                            continuation.yield(frame)
                        }
                        continuation.finish()
                    } catch {
                        continuation.finish(throwing: error)
                    }
                }
            }
        )
        let boundedConnector = try RelayClientConnector(
            configuration: RelayClientConfiguration(
                baseURL: baseURL,
                routeToken: routeToken,
                maxEventBufferSize: 3
            ),
            session: golden.session,
            transport: burstTransport
        )
        let drained = try await boundedConnector.drainThreadEventsUntilIdle(threadId: "t-burst")
        XCTAssertEqual(drained.map(\.seq), [1, 2, 3])
    }

    func testHTTP11ChunkedSSEFramingParsers() throws {
        var headParser = HTTPResponseHeadParser()
        let rawResponse = Data(
            (
                "HTTP/1.1 200 OK\r\n"
                + "Content-Type: text/event-stream\r\n"
                + "Transfer-Encoding: chunked\r\n"
                + "Cache-Control: no-store\r\n\r\n"
                + "18\r\n"
                + "data: {\"iv\":\"a\",\"body\":\"b\"}"
            ).utf8
        )
        // Deliberately verify exact chunk byte length parsing on separate clean chunked stream.
        let headOnly = Data(
            (
                "HTTP/1.1 200 OK\r\n"
                + "Content-Type: text/event-stream\r\n"
                + "Transfer-Encoding: chunked\r\n\r\n"
            ).utf8
        )
        XCTAssertNotNil(try headParser.append(rawResponse))

        var headParser2 = HTTPResponseHeadParser()
        let parsedHead = try XCTUnwrap(try headParser2.append(headOnly))
        XCTAssertEqual(parsedHead.statusCode, 200)
        XCTAssertEqual(parsedHead.headers["content-type"], "text/event-stream")
        XCTAssertEqual(parsedHead.headers["transfer-encoding"], "chunked")

        let ssePayload = Data(": keepalive\n\ndata: {\"iv\":\"iv1\",\"body\":\"b1\"}\r\n\r\n".utf8)
        let chunkHex = String(ssePayload.count, radix: 16)
        var chunkedWire = Data("\(chunkHex)\r\n".utf8)
        chunkedWire.append(ssePayload)
        chunkedWire.append(Data("\r\n0\r\n\r\n".utf8))

        var chunkDecoder = HTTPChunkedBodyDecoder()
        let part1 = try chunkDecoder.decode(Data(chunkedWire.prefix(12)))
        let part2 = try chunkDecoder.decode(Data(chunkedWire.dropFirst(12)))
        XCTAssertTrue(chunkDecoder.isFinished)

        var sseParser = SSEEventParser()
        let events = try sseParser.push(part1) + sseParser.push(part2) + sseParser.finish()
        XCTAssertEqual(events, [Data(#"{"iv":"iv1","body":"b1"}"#.utf8)])
    }

    // MARK: 5. HTTP 401 PoP Nonce Security Rejection vs Transient Retry

    func testSendCommandAndRequest401PopSecurityRejectionDoesNotRetry() async throws {
        let golden = try makeGoldenSession()
        let cases: [(name: String, headers: [String: String], body: Data, expectedCode: String)] = [
            (
                "json-error-code",
                ["content-type": "application/json"],
                Data(#"{"error":{"code":"pop_nonce_expired","message":"Nonce outside 30s window"}}"#.utf8),
                "pop_nonce_expired"
            ),
            (
                "header-invalid-signature",
                ["X-CoByte-Error": "invalid_signature"],
                Data(),
                "invalid_signature"
            ),
            (
                "plaintext-nonce-expired",
                [:],
                Data("nonce_expired".utf8),
                "nonce_expired"
            ),
        ]

        for testCase in cases {
            let attemptCounter = LockedCounter()
            let recordedSleeps = LockedRecorder<TimeInterval>()
            let responseHeaders = testCase.headers
            let responseBody = testCase.body
            let transport = MockRelayTransport(
                exchangeHandler: { _ in
                    _ = attemptCounter.incrementAndGet()
                    return RelayHTTPResponse(
                        statusCode: 401,
                        headers: responseHeaders,
                        body: responseBody
                    )
                }
            )
            let config = RelayClientConfiguration(
                baseURL: baseURL,
                routeToken: routeToken,
                reconnectPolicy: RelayReconnectPolicy(initialDelay: 0.25, maxDelay: 4.0, jitterFactor: 0.0),
                maxRequestRetries: 3
            )
            let connector = try RelayClientConnector(
                configuration: config,
                session: golden.session,
                transport: transport,
                sleep: { delay in
                    recordedSleeps.append(delay)
                }
            )

            do {
                _ = try await connector.sendCommand(
                    op: "message.send",
                    params: ["threadId": .string("t-pop"), "text": .string("hi")]
                )
                XCTFail("Expected non-retryable popSecurityRejection for \(testCase.name)")
            } catch let error as RelayClientConnectorError {
                guard case .popSecurityRejection(let code, _) = error else {
                    XCTFail("Unexpected error for \(testCase.name): \(error)")
                    continue
                }
                XCTAssertEqual(code, testCase.expectedCode, "Mismatch for \(testCase.name)")
                XCTAssertFalse(error.isRetryable)
            }

            XCTAssertEqual(attemptCounter.current, 1, "PoP 401 must not retry (\(testCase.name))")
            XCTAssertTrue(recordedSleeps.snapshot.isEmpty, "PoP 401 must not backoff (\(testCase.name))")
        }
    }

    func testSendCommandTransient401RetriesWithBackoffAndRecovers() async throws {
        let golden = try makeGoldenSession()
        let attemptCounter = LockedCounter()
        let recordedSleeps = LockedRecorder<TimeInterval>()
        let seenNonces = LockedRecorder<String>()

        let transport = MockRelayTransport(
            exchangeHandler: { request in
                let attempt = attemptCounter.incrementAndGet()
                let (wire, compact) = try Self.decodeWireRequest(request)
                seenNonces.append(wire.nonce)

                if attempt == 1 {
                    return RelayHTTPResponse(
                        statusCode: 401,
                        headers: ["content-type": "application/json"],
                        body: Data(#"{"error":"route_temporarily_unavailable"}"#.utf8)
                    )
                }

                _ = try Envelope.openRequest(
                    readKey: golden.toHostKey,
                    identityPublicKey: golden.identityPrivate.publicKey,
                    request: wire
                )
                let reply = try Envelope.sealReply(
                    writeKey: golden.toClientKey,
                    request: wire,
                    plaintext: Data(#"{"seq":7}"#.utf8)
                )
                let body = compact
                    ? FrameEncoder.encode(try ReplyFrame(reply: reply))
                    : try JSONEncoder().encode(reply)
                return RelayHTTPResponse(statusCode: 200, body: body)
            }
        )

        let config = RelayClientConfiguration(
            baseURL: baseURL,
            routeToken: routeToken,
            reconnectPolicy: RelayReconnectPolicy(initialDelay: 0.5, maxDelay: 8.0, jitterFactor: 0.2),
            maxRequestRetries: 2
        )
        let connector = try RelayClientConnector(
            configuration: config,
            session: golden.session,
            transport: transport,
            sleep: { delay in
                recordedSleeps.append(delay)
            },
            jitterProvider: { 0.5 }
        )

        let replyData = try await connector.sendCommand(
            op: "message.send",
            params: ["threadId": .string("t-1"), "text": .string("retry-ok")]
        )
        XCTAssertEqual(replyData, Data(#"{"seq":7}"#.utf8))
        XCTAssertEqual(attemptCounter.current, 2)
        XCTAssertEqual(recordedSleeps.snapshot.count, 1)
        XCTAssertEqual(recordedSleeps.snapshot[0], 0.5, accuracy: 0.0001)
        let nonces = seenNonces.snapshot
        XCTAssertEqual(nonces.count, 2)
        XCTAssertNotEqual(nonces[0], nonces[1])
    }

    func testStreamThreadEvents401SeparatesPopSecurityFromTransientReconnect() async throws {
        let golden = try makeGoldenSession()

        // 1. PoP security 401 must immediately terminate stream without reconnecting.
        let popAttempts = LockedCounter()
        let popSleeps = LockedRecorder<TimeInterval>()
        let popTransport = MockRelayTransport(
            streamHandler: { _, _ in
                _ = popAttempts.incrementAndGet()
                throw RelayClientConnector.mapHTTPStatusError(
                    statusCode: 401,
                    headers: ["content-type": "application/json"],
                    body: Data(#"{"error":{"code":"pop_nonce_expired"}}"#.utf8)
                )
            }
        )
        let popConnector = try RelayClientConnector(
            configuration: RelayClientConfiguration(
                baseURL: baseURL,
                routeToken: routeToken,
                reconnectPolicy: RelayReconnectPolicy(initialDelay: 0.2, maxAttempts: 4)
            ),
            session: golden.session,
            transport: popTransport,
            sleep: { popSleeps.append($0) }
        )

        do {
            _ = try await popConnector.drainThreadEventsUntilIdle(threadId: "t-pop-sse")
            XCTFail("Expected popSecurityRejection")
        } catch let error as RelayClientConnectorError {
            XCTAssertEqual(error, .popSecurityRejection(code: "pop_nonce_expired", detail: nil))
        }
        XCTAssertEqual(popAttempts.current, 1)
        XCTAssertTrue(popSleeps.snapshot.isEmpty)

        // 2. Transient 401 without PoP security signal must backoff and reconnect with a fresh nonce.
        let transientAttempts = LockedCounter()
        let transientSleeps = LockedRecorder<TimeInterval>()
        let openingNonces = LockedRecorder<String>()
        let transientTransport = MockRelayTransport(
            streamHandler: { request, _ in
                let (openingWire, _) = try Self.decodeWireRequest(request)
                openingNonces.append(openingWire.nonce)
                let attempt = transientAttempts.incrementAndGet()
                if attempt == 1 {
                    throw RelayClientConnector.mapHTTPStatusError(
                        statusCode: 401,
                        headers: [:],
                        body: Data()
                    )
                }
                return AsyncThrowingStream { continuation in
                    do {
                        let frame = try Self.makeSSEDataFrame(
                            reply: try Envelope.sealReply(
                                writeKey: golden.toClientKey,
                                request: openingWire,
                                plaintext: Data(#"{"seq":1}"#.utf8)
                            )
                        )
                        continuation.yield(frame)
                        continuation.finish()
                    } catch {
                        continuation.finish(throwing: error)
                    }
                }
            }
        )
        let transientConnector = try RelayClientConnector(
            configuration: RelayClientConfiguration(
                baseURL: baseURL,
                routeToken: routeToken,
                reconnectPolicy: RelayReconnectPolicy(initialDelay: 0.5, maxDelay: 4.0, jitterFactor: 0.0, maxAttempts: 3)
            ),
            session: golden.session,
            transport: transientTransport,
            sleep: { transientSleeps.append($0) }
        )

        let events = try await transientConnector.drainThreadEventsUntilIdle(threadId: "t-transient-sse")
        XCTAssertEqual(events.map(\.seq), [1])
        XCTAssertEqual(transientAttempts.current, 2)
        XCTAssertEqual(transientSleeps.snapshot, [0.5])
        XCTAssertEqual(openingNonces.snapshot.count, 2)
        XCTAssertNotEqual(openingNonces.snapshot[0], openingNonces.snapshot[1])
    }

    // MARK: 6. Pairing Link Parsing, SAS Base32/Base64 Formatting & Typed Relay Ops

    func testRelayPairingLinkParsingAndSASBase32Base64Formatting() throws {
        let deepLink =
            "cobyte-relay://pair?endpoint=https%3A%2F%2Frelay.cobyte.test&token=\(routeToken)"
            + "&code=\(GoldenVector.invite.code)"
            + "&hostKey=\(GoldenVector.invite.hostKey)"
            + "&signingKey=\(GoldenVector.invite.signingKey)"
            + "&expiresAt=\(GoldenVector.invite.expiresAt)"
        let parsedDeepLink = try RelayPairingLink.parse(deepLink)
        XCTAssertEqual(parsedDeepLink.endpointURL.absoluteString, "https://relay.cobyte.test")
        XCTAssertEqual(parsedDeepLink.routeToken, routeToken)
        XCTAssertEqual(parsedDeepLink.invite, GoldenVector.invite)
        XCTAssertEqual(
            parsedDeepLink.makeConfiguration().exchangeURL.absoluteString,
            "https://relay.cobyte.test/v1/remote/exchange"
        )

        let loopbackHostLink =
            "http://127.0.0.1:8787/remote/#code=\(GoldenVector.invite.code)"
            + "&hostKey=\(GoldenVector.invite.hostKey)"
            + "&signingKey=\(GoldenVector.invite.signingKey)"
            + "&expiresAt=\(GoldenVector.invite.expiresAt)"
            + "&routeToken=\(routeToken)"
        let parsedLoopback = try RelayPairingLink.parse(loopbackHostLink)
        XCTAssertEqual(parsedLoopback.endpointURL.absoluteString, "http://127.0.0.1:8787")
        XCTAssertEqual(parsedLoopback.routeToken, routeToken)
        XCTAssertEqual(parsedLoopback.invite, GoldenVector.invite)

        XCTAssertThrowsError(try RelayPairingLink.parse("cobyte-relay://pair?token=\(routeToken)")) { error in
            XCTAssertEqual(error as? RelayPairingLinkError, .missingEndpoint)
        }
        XCTAssertThrowsError(
            try RelayPairingLink.parse("cobyte-relay://pair?endpoint=https://relay.cobyte.test")
        ) { error in
            XCTAssertEqual(error as? RelayPairingLinkError, .incompleteInvite)
        }

        // Direct/Cloud URL pairing links without a routeToken are valid.
        let directCloudLink =
            "https://t3.didyou.eat/#code=\(GoldenVector.invite.code)"
            + "&hostKey=\(GoldenVector.invite.hostKey)"
            + "&signingKey=\(GoldenVector.invite.signingKey)"
            + "&expiresAt=\(GoldenVector.invite.expiresAt)"
        let parsedDirectCloud = try RelayPairingLink.parse(directCloudLink)
        XCTAssertEqual(parsedDirectCloud.endpointURL.absoluteString, "https://t3.didyou.eat")
        XCTAssertEqual(parsedDirectCloud.routeToken, "")
        let directHeaders = parsedDirectCloud.makeConfiguration().authorizationHeaders(contentType: "application/json")
        XCTAssertNil(directHeaders["Authorization"])
        XCTAssertNil(directHeaders["X-CoByte-Route"])

        // Verify RFC 4648 unpadded Base32 test vector and PairResult SAS helpers.
        XCTAssertEqual(KeyDerivation.formatSASBase32(from: Data("foob".utf8)), "MZXW6YQ")
        let golden = try makeGoldenSession()
        let pairResult = try KeyDerivation.beginPair(
            invite: GoldenVector.invite,
            deviceId: try XCTUnwrap(DeviceUUID(rawValue: GoldenVector.deviceId)),
            exchangeKey: golden.clientPrivate,
            identityKey: golden.identityPrivate,
            proofNonce: try XCTUnwrap(Nonce(rawValue: GoldenVector.pairProofIv))
        )
        XCTAssertEqual(pairResult.sas, GoldenVector.sas)
        XCTAssertEqual(pairResult.sasBase64, pairResult.sasBytes.base64EncodedString())
        XCTAssertFalse(pairResult.sasBase32.isEmpty)
    }

    func testTypedShellThreadMessageAndApprovalHelpersRoundTrip() async throws {
        let golden = try makeGoldenSession()
        let recordedOps = LockedRecorder<String>()

        let transport = MockRelayTransport(
            exchangeHandler: { request in
                let (wire, compact) = try Self.decodeWireRequest(request)
                let plaintext = try Envelope.openRequest(
                    readKey: golden.toHostKey,
                    identityPublicKey: golden.identityPrivate.publicKey,
                    request: wire
                )
                let json = try XCTUnwrap(
                    JSONSerialization.jsonObject(with: plaintext) as? [String: Any]
                )
                let op = try XCTUnwrap(json["op"] as? String)
                recordedOps.append(op)

                let replyJSON: String
                switch op {
                case "sync.shell":
                    replyJSON = #"{"seq":10,"projects":[{"id":"proj-1","title":"CoByte"}],"threads":[{"id":"thr-1","projectId":"proj-1","title":"Main","running":true}]}"#
                case "sync.thread":
                    replyJSON = #"{"seq":11,"running":true,"messages":[{"id":"m-1","role":"assistant","text":"Hello"}],"cards":[{"id":"req-1","kind":"approval","text":"Allow read?"}]}"#
                case "message.send", "approval.respond", "host.approval.respond":
                    replyJSON = #"{"seq":12}"#
                default:
                    replyJSON = #"{}"#
                }
                let sealed = try Envelope.sealReply(
                    writeKey: golden.toClientKey,
                    request: wire,
                    plaintext: Data(replyJSON.utf8)
                )
                let body = compact
                    ? FrameEncoder.encode(try ReplyFrame(reply: sealed))
                    : try JSONEncoder().encode(sealed)
                return RelayHTTPResponse(statusCode: 200, body: body)
            }
        )

        let connector = try RelayClientConnector(
            configuration: RelayClientConfiguration(
                baseURL: baseURL,
                routeToken: routeToken,
                maxRequestRetries: 0
            ),
            session: golden.session,
            transport: transport
        )

        let shell = try await connector.fetchShellSnapshot()
        XCTAssertEqual(shell.seq, 10)
        XCTAssertEqual(shell.projects?.map(\.id), ["proj-1"])
        XCTAssertEqual(shell.threads?.map(\.id), ["thr-1"])

        let thread = try await connector.fetchThreadSnapshot(threadId: "thr-1")
        XCTAssertEqual(thread.seq, 11)
        XCTAssertEqual(thread.messages?.map(\.text), ["Hello"])
        XCTAssertEqual(thread.cards?.map(\.id), ["req-1"])

        _ = try await connector.sendMessage(threadId: "thr-1", text: "Ping")
        _ = try await connector.respondToApproval(threadId: "thr-1", requestId: "req-1", allow: true)
        _ = try await connector.respondToHostApproval(requestId: "host-req-1", approve: false)

        XCTAssertEqual(
            recordedOps.snapshot,
            ["sync.shell", "sync.thread", "message.send", "approval.respond", "host.approval.respond"]
        )
    }

    func testCreateThreadAndThreadControlMutationsAndExtendedSnapshots() async throws {
        let golden = try makeGoldenSession()
        let recordedOps = LockedRecorder<String>()
        let transport = MockRelayTransport(
            exchangeHandler: { request in
                let (wire, compact) = try Self.decodeWireRequest(request)
                let plaintext = try Envelope.openRequest(
                    readKey: golden.toHostKey,
                    identityPublicKey: golden.identityPrivate.publicKey,
                    request: wire
                )
                let json = try XCTUnwrap(
                    JSONSerialization.jsonObject(with: plaintext) as? [String: Any]
                )
                let op = try XCTUnwrap(json["op"] as? String)
                recordedOps.append(op)
                let replyJSON: String
                switch op {
                case "thread.create":
                    replyJSON = #"{"threadId":"remote-new-1","projectId":"proj-1","title":"New thread","runtimeMode":"full-access","seq":20}"#
                case "thread.runtime-mode.set", "thread.model.set", "thread.coordinator.set":
                    replyJSON = #"{"seq":21}"#
                case "sync.shell":
                    replyJSON = #"{"seq":22,"deviceAccess":"full","threads":[{"id":"remote-new-1","projectId":"proj-1","title":"New thread","updatedAtMs":2000,"runtimeMode":"full-access"}],"availableModels":[{"providerInstanceId":"p-1","providerLabel":"Antigravity","model":"gemini-4-neon","name":"Gemini 4 Neon","reasoningOptionId":"thought_level","reasoningLabel":"Thought Level","reasoningOptions":[{"id":"medium","label":"Medium"},{"id":"xhigh","label":"Extra High"}],"defaultReasoning":"xhigh"}]}"#
                case "sync.thread":
                    replyJSON = #"{"seq":23,"deviceAccess":"full","runtimeMode":"auto","model":{"providerInstanceId":"p-1","providerLabel":"Antigravity","model":"gemini-4-neon","reasoningOptionId":"thought_level","reasoningEffort":"xhigh"},"coordinator":{"enabled":true,"strategy":"model_relay"},"messages":[]}"#
                default:
                    replyJSON = #"{}"#
                }
                let sealed = try Envelope.sealReply(
                    writeKey: golden.toClientKey,
                    request: wire,
                    plaintext: Data(replyJSON.utf8)
                )
                let body = compact
                    ? FrameEncoder.encode(try ReplyFrame(reply: sealed))
                    : try JSONEncoder().encode(sealed)
                return RelayHTTPResponse(statusCode: 200, body: body)
            }
        )

        let connector = try RelayClientConnector(
            configuration: RelayClientConfiguration(
                baseURL: baseURL,
                routeToken: routeToken,
                maxRequestRetries: 0
            ),
            session: golden.session,
            transport: transport
        )

        let created = try await connector.createThread()
        XCTAssertEqual(created.threadId, "remote-new-1")
        XCTAssertEqual(created.runtimeMode, "full-access")

        _ = try await connector.setThreadRuntimeMode(threadId: "remote-new-1", runtimeMode: "auto")
        _ = try await connector.setThreadModel(
            threadId: "remote-new-1",
            providerInstanceId: "p-1",
            model: "gemini-4-neon",
            reasoningOptionId: "thought_level",
            reasoningEffort: "xhigh"
        )
        _ = try await connector.setThreadCoordinator(
            threadId: "remote-new-1",
            enabled: true,
            strategy: "model_relay"
        )

        let shell = try await connector.fetchShellSnapshot()
        XCTAssertEqual(shell.deviceAccess, "full")
        XCTAssertEqual(shell.threads?.first?.updatedAtMs, 2000)
        XCTAssertEqual(shell.availableModels?.first?.reasoningOptionId, "thought_level")
        XCTAssertEqual(shell.availableModels?.first?.reasoningOptions?.count, 2)

        let thread = try await connector.fetchThreadSnapshot(threadId: "remote-new-1")
        XCTAssertEqual(thread.runtimeMode, "auto")
        XCTAssertEqual(thread.model?.reasoningEffort, "xhigh")
        XCTAssertEqual(thread.coordinator?.strategy, "model_relay")

        XCTAssertEqual(
            recordedOps.snapshot,
            [
                "thread.create",
                "thread.runtime-mode.set",
                "thread.model.set",
                "thread.coordinator.set",
                "sync.shell",
                "sync.thread",
            ]
        )
    }

    func testShellDecodesChildSubagentAndSidechatLineageFields() throws {
        let json = #"""
        {
          "seq": 42,
          "threads": [
            {
              "id": "thread-root",
              "projectId": "proj-1",
              "title": "Main Conversation",
              "updatedAtMs": 3000
            },
            {
              "id": "thread-fork",
              "projectId": "proj-1",
              "title": "Plain Fork",
              "parentThreadId": "thread-root",
              "relationshipToParent": "fork",
              "updatedAtMs": 2900
            },
            {
              "id": "thread-sidechat",
              "projectId": "proj-1",
              "title": "Quick Sidechat",
              "parentThreadId": "thread-root",
              "rootThreadId": "thread-root",
              "relationshipToParent": "fork",
              "sideChat": true,
              "isChild": true,
              "updatedAtMs": 2800
            },
            {
              "id": "thread-subagent",
              "projectId": "proj-1",
              "title": "Research Subagent",
              "parentThreadId": "thread-root",
              "rootThreadId": "thread-root",
              "relationshipToParent": "subagent",
              "isChild": true,
              "updatedAtMs": 2700
            },
            {
              "id": "thread:delegated-task:legacy-fallback",
              "projectId": "proj-1",
              "title": "Legacy Delegated Subagent",
              "updatedAtMs": 2600
            }
          ]
        }
        """#
        let decoded = try JSONDecoder().decode(RelayShellSnapshotReply.self, from: Data(json.utf8))
        let threads = try XCTUnwrap(decoded.threads)
        XCTAssertEqual(threads.count, 5)
        XCTAssertFalse(threads[0].isChildThread)
        XCTAssertFalse(threads[1].isChildThread)
        XCTAssertTrue(threads[2].isChildThread)
        XCTAssertEqual(threads[2].sideChat, true)
        XCTAssertEqual(threads[2].parentThreadId, "thread-root")
        XCTAssertTrue(threads[3].isChildThread)
        XCTAssertEqual(threads[3].relationshipToParent, "subagent")
        XCTAssertTrue(threads[4].isChildThread)
    }
}
