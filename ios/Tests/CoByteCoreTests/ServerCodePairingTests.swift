import CryptoKit
import Foundation
import XCTest
@testable import CoByteCore

private final class PairingMemoryKeychainStorage: KeychainStorage, @unchecked Sendable {
    private let lock = NSLock()
    private var store: [String: Data] = [:]
    private var failNextSave: Bool

    enum SaveFailure: Error { case unavailable }

    init(failNextSave: Bool = false) {
        self.failNextSave = failNextSave
    }

    func save(data: Data, service: String, account: String, accessible: String) throws {
        lock.lock()
        defer { lock.unlock() }
        if failNextSave {
            failNextSave = false
            throw SaveFailure.unavailable
        }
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

private final class PairingMockPathMonitor: NetworkPathObserving, @unchecked Sendable {
    private let lock = NSLock()
    private var snapshot: NetworkPathSnapshot
    private var onChange: (@Sendable (NetworkPathSnapshot) -> Void)?

    init(initial: NetworkPathSnapshot) {
        self.snapshot = initial
    }

    var currentSnapshot: NetworkPathSnapshot {
        lock.lock()
        defer { lock.unlock() }
        return snapshot
    }

    func start(onChange: @escaping @Sendable (NetworkPathSnapshot) -> Void) {
        lock.lock()
        self.onChange = onChange
        lock.unlock()
    }

    func stop() {
        lock.lock()
        self.onChange = nil
        lock.unlock()
    }

    func emit(_ next: NetworkPathSnapshot) {
        lock.lock()
        snapshot = next
        let handler = onChange
        lock.unlock()
        handler?(next)
    }
}

private final class ManualReleaseGate: @unchecked Sendable {
    private let lock = NSLock()
    private var released = false
    private var entered = false
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private var enterWaiters: [CheckedContinuation<Void, Never>] = []

    func waitForEntry() async {
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            lock.lock()
            if entered {
                lock.unlock()
                cont.resume()
                return
            }
            enterWaiters.append(cont)
            lock.unlock()
        }
    }

    func enterAndWaitUntilReleased() async {
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            lock.lock()
            entered = true
            let toNotify = enterWaiters
            enterWaiters.removeAll()
            if released {
                lock.unlock()
                for waiter in toNotify { waiter.resume() }
                cont.resume()
                return
            }
            waiters.append(cont)
            lock.unlock()
            for waiter in toNotify { waiter.resume() }
        }
    }

    func release() {
        lock.lock()
        released = true
        let toWake = waiters
        waiters.removeAll()
        lock.unlock()
        for waiter in toWake { waiter.resume() }
    }
}

private func nonCooperativeDelay(
    seconds: TimeInterval,
    onComplete: (@Sendable () -> Void)? = nil
) async {
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
        DispatchQueue.global().asyncAfter(deadline: .now() + seconds) {
            onComplete?()
            continuation.resume()
        }
    }
}

/// Deterministic mock CoByte Server implementing `/v1/remote/pair`, `/v1/remote/exchange`, and `/v1/remote/events`.
private final class MockCloudServerTransport: RelayTransport, @unchecked Sendable {
    private let lock = NSLock()
    private let validCode: String
    private let hostExchangePrivate: P256.KeyAgreement.PrivateKey
    private let hostSigningKeySPKI: String
    private let hostSigningFingerprint: String
    private let inviteCode: String
    let deviceId: String
    private let environmentId: String
    private let hostLabel: String
    private var lanCandidateAddresses: [String]
    private var lanProbeSucceeds: Bool
    private let lanCandidatesDelayNs: UInt64
    private let lanProbeDelayNs: UInt64
    private let nonCooperativeCandidatesDelaySeconds: TimeInterval
    private let nonCooperativeProbeDelaySeconds: TimeInterval
    private let onLateCandidatesComplete: (@Sendable () -> Void)?
    private let onLateProbeComplete: (@Sendable () -> Void)?
    private var gatedCandidatesAttemptNumber: Int?
    private var gatedCandidatesGate: ManualReleaseGate?
    private var gatedCandidatesShouldFail: Bool = false
    private var lanCandidatesCallCount: Int = 0
    private var gatedExchangeHost: String?
    private var gatedExchangeGate: ManualReleaseGate?
    private var gatedExchangeShouldFail: Bool = false
    private var gatedStreamHost: String?
    private var gatedStreamGate: ManualReleaseGate?
    private var gatedStreamShouldFail: Bool = false

    private let loseFirstPairReply: Bool
    private var pairedKeys: (exchange: String, signing: String, nonce: String)?
    private var codeConsumed = false
    private var derivedToHostKey: SymmetricKey?
    private var derivedToClientKey: SymmetricKey?
    private var clientIdentityPublicKey: P256.Signing.PublicKey?
    private var activeLanNonce: String?
    private var observedRequests: [RelayHTTPRequest] = []

    init(
        validCode: String = "PAIR-TEST-CODE-99",
        loseFirstPairReply: Bool = false,
        lanCandidateAddress: String = "100.64.10.20",
        lanCandidateAddresses: [String]? = nil,
        lanProbeSucceeds: Bool = false,
        lanCandidatesDelayNs: UInt64 = 0,
        lanProbeDelayNs: UInt64 = 0,
        nonCooperativeCandidatesDelaySeconds: TimeInterval = 0,
        nonCooperativeProbeDelaySeconds: TimeInterval = 0,
        onLateCandidatesComplete: (@Sendable () -> Void)? = nil,
        onLateProbeComplete: (@Sendable () -> Void)? = nil
    ) {
        self.loseFirstPairReply = loseFirstPairReply
        self.validCode = validCode
        self.hostExchangePrivate = P256.KeyAgreement.PrivateKey()
        self.hostSigningKeySPKI = GoldenVector.signingKey
        self.hostSigningFingerprint = LanDirectController.deriveHostKeyFingerprint(
            signingKeyBase64URL: GoldenVector.signingKey
        )
        self.inviteCode = "cobyte-server-code-salt-v1-0123456789"
        self.deviceId = DeviceUUID().rawValue
        self.environmentId = "env-cloud-01"
        self.hostLabel = "Studio Mac"
        self.lanCandidateAddresses = lanCandidateAddresses ?? [lanCandidateAddress]
        self.lanProbeSucceeds = lanProbeSucceeds
        self.lanCandidatesDelayNs = lanCandidatesDelayNs
        self.lanProbeDelayNs = lanProbeDelayNs
        self.nonCooperativeCandidatesDelaySeconds = nonCooperativeCandidatesDelaySeconds
        self.nonCooperativeProbeDelaySeconds = nonCooperativeProbeDelaySeconds
        self.onLateCandidatesComplete = onLateCandidatesComplete
        self.onLateProbeComplete = onLateProbeComplete
    }

    func setLanProbeSucceeds(_ enabled: Bool) {
        lock.lock()
        lanProbeSucceeds = enabled
        lock.unlock()
    }

    func setLanCandidateAddresses(_ addresses: [String]) {
        lock.lock()
        lanCandidateAddresses = addresses
        lock.unlock()
    }

    func gateLanCandidatesCall(attemptNumber: Int, gate: ManualReleaseGate, shouldFailAfterRelease: Bool) {
        lock.lock()
        gatedCandidatesAttemptNumber = attemptNumber
        gatedCandidatesGate = gate
        gatedCandidatesShouldFail = shouldFailAfterRelease
        lock.unlock()
    }

    func gateExchangeForHost(_ host: String, gate: ManualReleaseGate, shouldFailAfterRelease: Bool) {
        lock.lock()
        gatedExchangeHost = host
        gatedExchangeGate = gate
        gatedExchangeShouldFail = shouldFailAfterRelease
        lock.unlock()
    }

    func gateEventStreamForHost(_ host: String, gate: ManualReleaseGate, shouldFailAfterRelease: Bool) {
        lock.lock()
        gatedStreamHost = host
        gatedStreamGate = gate
        gatedStreamShouldFail = shouldFailAfterRelease
        lock.unlock()
    }

    var recordedRequests: [RelayHTTPRequest] {
        lock.lock()
        defer { lock.unlock() }
        return observedRequests
    }

    func send(_ request: RelayHTTPRequest) async throws -> RelayHTTPResponse {
        lock.lock()
        observedRequests.append(request)
        lock.unlock()

        if request.url.path.hasSuffix("/v1/remote/pair") {
            return try handlePair(request)
        }
        if request.url.path.hasSuffix("/v1/remote/exchange") {
            return try await handleExchange(request)
        }
        return RelayHTTPResponse(statusCode: 404, body: Data())
    }

    func openEventStream(
        _ request: RelayHTTPRequest,
        idleTimeout: TimeInterval
    ) async throws -> AsyncThrowingStream<Data, Swift.Error> {
        lock.lock()
        observedRequests.append(request)
        let streamGate: ManualReleaseGate?
        let shouldFail: Bool
        if let targetHost = gatedStreamHost, request.url.host == targetHost {
            streamGate = gatedStreamGate
            shouldFail = gatedStreamShouldFail
            gatedStreamHost = nil
            gatedStreamGate = nil
        } else {
            streamGate = nil
            shouldFail = false
        }
        lock.unlock()

        if let streamGate {
            await streamGate.enterAndWaitUntilReleased()
            if shouldFail {
                throw URLError(.networkConnectionLost)
            }
        }
        return AsyncThrowingStream { continuation in
            continuation.yield(Data(": keepalive\n\n".utf8))
            continuation.finish()
        }
    }

    private func handlePair(_ request: RelayHTTPRequest) throws -> RelayHTTPResponse {
        let json = try XCTUnwrap(
            JSONSerialization.jsonObject(with: request.body) as? [String: Any]
        )
        let pairingCode = (json["pairingCode"] as? String) ?? ""
        let clientPublicKey = (json["clientPublicKey"] as? String) ?? ""
        let clientSigningKey = (json["clientSigningKey"] as? String) ?? ""

        let proof = try XCTUnwrap(json["clientProof"] as? [String: Any])
        let timestamp = try XCTUnwrap(proof["timestamp"] as? NSNumber)
        let nonce = try XCTUnwrap(proof["nonce"] as? String)
        let signature = try XCTUnwrap(proof["signature"] as? String)
        let raw = try XCTUnwrap(Data(base64URLEncoded: signature))
        let message = ["cobyte.bootstrap.pair.v1", clientPublicKey, clientSigningKey, timestamp.stringValue, nonce].joined(separator: "\n")
        let signing = try KeyDerivation.signingPublicKey(spkiBase64URL: clientSigningKey)
        XCTAssertTrue(signing.isValidSignature(try P256.Signing.ECDSASignature(rawRepresentation: raw), for: Data(message.utf8)))

        lock.lock()
        let alreadyConsumed = codeConsumed
        let reclaim = pairedKeys.map { $0.exchange == clientPublicKey && $0.signing == clientSigningKey && $0.nonce != nonce } ?? false
        let loseReply = pairingCode == validCode && !alreadyConsumed && loseFirstPairReply
        if pairingCode == validCode, !alreadyConsumed || reclaim {
            codeConsumed = true
            pairedKeys = (clientPublicKey, clientSigningKey, nonce)
        }
        lock.unlock()

        if loseReply { throw URLError(.networkConnectionLost) }
        guard pairingCode == validCode, !alreadyConsumed || reclaim else {
            let errBody = Data(#"{"error":"Invalid or expired pairing code."}"#.utf8)
            return RelayHTTPResponse(statusCode: 401, body: errBody)
        }

        let hostKey = KeyDerivation.spkiBase64URL(for: hostExchangePrivate.publicKey)
        let invite = RemoteInvite(
            code: inviteCode,
            hostKey: hostKey,
            signingKey: hostSigningKeySPKI,
            expiresAt: UInt64(Date().timeIntervalSince1970 * 1000.0) + 60_000
        )
        let derived = try KeyDerivation.derivePairKeys(
            invite: invite,
            clientKey: clientPublicKey,
            deviceKey: clientSigningKey,
            deviceId: deviceId,
            localPrivateKey: hostExchangePrivate,
            remotePublicKeySPKI: clientPublicKey
        )
        let clientSigningPub = try KeyDerivation.signingPublicKey(spkiBase64URL: clientSigningKey)

        lock.lock()
        self.derivedToHostKey = derived.requestKey
        self.derivedToClientKey = derived.replyKey
        self.clientIdentityPublicKey = clientSigningPub
        lock.unlock()

        let reply = ServerCodePairResponse(
            ok: true,
            deviceId: deviceId,
            hostKey: hostKey,
            signingKey: hostSigningKeySPKI,
            code: inviteCode,
            access: "full",
            environmentId: environmentId,
            hostLabel: hostLabel
        )
        return RelayHTTPResponse(
            statusCode: 200,
            headers: ["content-type": "application/json"],
            body: try JSONEncoder().encode(reply)
        )
    }

    private func handleExchange(_ request: RelayHTTPRequest) async throws -> RelayHTTPResponse {
        lock.lock()
        let toHostKey = derivedToHostKey
        let toClientKey = derivedToClientKey
        let clientIdentity = clientIdentityPublicKey
        lock.unlock()

        guard let toHostKey, let toClientKey, let clientIdentity else {
            return RelayHTTPResponse(statusCode: 401, body: Data())
        }

        let (wire, compact): (RemoteRequest, Bool)
        if request.body.first == RequestFrame.tag.rawValue {
            let frame = try FrameDecoder.decodeRequestFrame(from: request.body)
            wire = frame.toRemoteRequest()
            compact = true
        } else {
            wire = try JSONDecoder().decode(RemoteRequest.self, from: request.body)
            compact = false
        }

        let plaintext = try Envelope.openRequest(
            readKey: toHostKey,
            identityPublicKey: clientIdentity,
            request: wire
        )
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: plaintext) as? [String: Any])
        let op = try XCTUnwrap(json["op"] as? String)

        let replyData: Data
        switch op {
        case "hb":
            lock.lock()
            let exchangeGate: ManualReleaseGate?
            let shouldFailExchange: Bool
            if let targetHost = gatedExchangeHost, request.url.host == targetHost {
                exchangeGate = gatedExchangeGate
                shouldFailExchange = gatedExchangeShouldFail
                gatedExchangeHost = nil
                gatedExchangeGate = nil
            } else {
                exchangeGate = nil
                shouldFailExchange = false
            }
            lock.unlock()
            if let exchangeGate {
                await exchangeGate.enterAndWaitUntilReleased()
                if shouldFailExchange {
                    throw URLError(.networkConnectionLost)
                }
            }
            replyData = Data(#"{"seq":7}"#.utf8)
        case "sync.shell":
            replyData = Data(
                #"{"seq":7,"projects":[{"id":"proj-cloud","title":"CoByte Cloud"}],"threads":[{"id":"thr-cloud","projectId":"proj-cloud","title":"Main","running":false}]}"#.utf8
            )
        case "lan.candidates":
            lock.lock()
            lanCandidatesCallCount += 1
            let callNum = lanCandidatesCallCount
            let gate = (gatedCandidatesAttemptNumber == callNum) ? gatedCandidatesGate : nil
            let shouldFailAfterGate = gatedCandidatesShouldFail
            lock.unlock()

            if let gate {
                await gate.enterAndWaitUntilReleased()
                if shouldFailAfterGate {
                    throw URLError(.cannotConnectToHost)
                }
            }
            if nonCooperativeCandidatesDelaySeconds > 0 {
                await nonCooperativeDelay(
                    seconds: nonCooperativeCandidatesDelaySeconds,
                    onComplete: onLateCandidatesComplete
                )
            } else if lanCandidatesDelayNs > 0 {
                try await Task.sleep(nanoseconds: lanCandidatesDelayNs)
            }
            let nowMs = UInt64(Date().timeIntervalSince1970 * 1000.0)
            let nonce = "lan-nonce-cloud-test-\(callNum)"
            lock.lock()
            activeLanNonce = nonce
            let currentAddresses = lanCandidateAddresses
            lock.unlock()
            let offer = LanCandidateExchangePayload(
                enabled: true,
                hostId: environmentId,
                windowSeconds: 60,
                issuedAt: nowMs,
                expiresAt: nowMs + 60_000,
                nonce: nonce,
                fingerprint: hostSigningFingerprint,
                candidates: currentAddresses.map { address in
                    LanCandidateEndpoint(
                        hostId: environmentId,
                        family: .ipv4,
                        address: address,
                        port: 3773,
                        scheme: .http,
                        fingerprint: hostSigningFingerprint,
                        nonce: nonce,
                        expiresAt: nowMs + 60_000
                    )
                }
            )
            replyData = try JSONEncoder().encode(offer)
        case "lan.probe":
            if nonCooperativeProbeDelaySeconds > 0 {
                await nonCooperativeDelay(
                    seconds: nonCooperativeProbeDelaySeconds,
                    onComplete: onLateProbeComplete
                )
            } else if lanProbeDelayNs > 0 {
                try await Task.sleep(nanoseconds: lanProbeDelayNs)
            }
            lock.lock()
            let shouldSucceed = lanProbeSucceeds
            let expectedNonce = activeLanNonce ?? ""
            lock.unlock()
            guard shouldSucceed else {
                throw URLError(.cannotConnectToHost)
            }
            let probeReply = LanProbeReply(
                ok: true,
                hostId: environmentId,
                fingerprint: hostSigningFingerprint,
                nonce: expectedNonce,
                echoedAt: UInt64(Date().timeIntervalSince1970 * 1000.0)
            )
            replyData = try JSONEncoder().encode(probeReply)
        default:
            replyData = Data(#"{"ok":true}"#.utf8)
        }

        let sealed = try Envelope.sealReply(
            writeKey: toClientKey,
            request: wire,
            plaintext: replyData
        )
        let encoded = compact
            ? FrameEncoder.encode(try ReplyFrame(reply: sealed))
            : try JSONEncoder().encode(sealed)
        return RelayHTTPResponse(statusCode: 200, body: encoded)
    }
}

final class ServerCodePairingTests: XCTestCase {
    func testServerURLAndCodeParserHandlesLinksBareDomainsLoopbackRejectsPlaintextPrivateHTTPAndDetectsRelayInvites() throws {
        let t3Origin = URL(string: "https://t3.didyou.eat")!

        // 1. Full PC pairing link pasted into Pairing Code field records extractedFromFullLinkOrigin.
        let fromCodeField = try ServerURLAndCodeParser.parse(
            serverURLInput: "",
            pairingCodeInput: "https://t3.didyou.eat/pair#token=XYZ123"
        )
        XCTAssertEqual(
            fromCodeField,
            .serverURLAndCode(
                serverURL: t3Origin,
                pairingCode: "XYZ123",
                extractedFromFullLinkOrigin: t3Origin
            )
        )

        // 2. Full link with query token or fragment code.
        let queryToken = try ServerURLAndCodeParser.parse(
            serverURLInput: "https://t3.didyou.eat/?token=QUERY456",
            pairingCodeInput: ""
        )
        XCTAssertEqual(
            queryToken,
            .serverURLAndCode(
                serverURL: t3Origin,
                pairingCode: "QUERY456",
                extractedFromFullLinkOrigin: t3Origin
            )
        )

        let fragmentCode = try ServerURLAndCodeParser.parse(
            serverURLInput: "https://t3.didyou.eat#code=FRAG789",
            pairingCodeInput: ""
        )
        XCTAssertEqual(
            fragmentCode,
            .serverURLAndCode(
                serverURL: t3Origin,
                pairingCode: "FRAG789",
                extractedFromFullLinkOrigin: t3Origin
            )
        )

        // 3. Custom cobyte://pair deep link.
        let customScheme = try ServerURLAndCodeParser.parse(
            serverURLInput: "",
            pairingCodeInput: "cobyte://pair?url=https%3A%2F%2Ft3.didyou.eat&token=DEEP999"
        )
        XCTAssertEqual(
            customScheme,
            .serverURLAndCode(
                serverURL: t3Origin,
                pairingCode: "DEEP999",
                extractedFromFullLinkOrigin: t3Origin
            )
        )

        // 4. Bare domain and bare domain with port default to https:// (manual code -> nil bound origin).
        let bareDomain = try ServerURLAndCodeParser.parse(
            serverURLInput: "t3.didyou.eat",
            pairingCodeInput: "CODE-1"
        )
        XCTAssertEqual(
            bareDomain,
            .serverURLAndCode(
                serverURL: t3Origin,
                pairingCode: "CODE-1",
                extractedFromFullLinkOrigin: nil
            )
        )

        let bareDomainWithPort = try ServerURLAndCodeParser.parse(
            serverURLInput: "t3.didyou.eat:8443",
            pairingCodeInput: "CODE-2"
        )
        XCTAssertEqual(
            bareDomainWithPort,
            .serverURLAndCode(
                serverURL: URL(string: "https://t3.didyou.eat:8443")!,
                pairingCode: "CODE-2",
                extractedFromFullLinkOrigin: nil
            )
        )

        // 5. Strict local loopback allows http:// for simulator testing; bare & http:// private LAN/Tailscale IPs MUST be rejected!
        XCTAssertEqual(
            try ServerURLAndCodeParser.normalizeServerURL("localhost:3773").absoluteString,
            "http://localhost:3773"
        )
        XCTAssertEqual(
            try ServerURLAndCodeParser.normalizeServerURL("http://127.0.0.1:3773").absoluteString,
            "http://127.0.0.1:3773"
        )
        XCTAssertEqual(
            try ServerURLAndCodeParser.normalizeServerURL("http://[::1]:3773").absoluteString,
            "http://[::1]:3773"
        )
        for rejected in [
            "192.168.1.10:3773",
            "10.0.0.5",
            "100.64.1.2",
            "http://192.168.1.10:3773",
            "http://100.64.1.2",
            "http://t3.didyou.eat",
        ] {
            XCTAssertThrowsError(
                try ServerURLAndCodeParser.normalizeServerURL(rejected),
                "Expected \(rejected) to be rejected for pairing"
            )
        }

        // 6. Origin binding: conflicting serverURLInput + full-link pairingCodeInput throws RelayPairingLinkError.conflictingServerOrigin.
        XCTAssertThrowsError(
            try ServerURLAndCodeParser.parse(
                serverURLInput: "https://evil.example.com",
                pairingCodeInput: "https://t3.didyou.eat/pair#token=SECRET123"
            )
        ) { error in
            guard case RelayPairingLinkError.conflictingServerOrigin = error else {
                XCTFail("Expected .conflictingServerOrigin, got \(error)")
                return
            }
        }
        XCTAssertThrowsError(
            try ServerURLAndCodeParser.parse(
                serverURLInput: "https://t3.didyou.eat:8443",
                pairingCodeInput: "https://t3.didyou.eat/pair#token=SECRET123"
            )
        ) { error in
            guard case RelayPairingLinkError.conflictingServerOrigin = error else {
                XCTFail("Expected .conflictingServerOrigin on port mismatch, got \(error)")
                return
            }
        }
        // Same normalized origin (explicit default :443 vs implicit 443) succeeds.
        let matchingDefaultPort = try ServerURLAndCodeParser.parse(
            serverURLInput: "https://t3.didyou.eat:443",
            pairingCodeInput: "https://t3.didyou.eat/pair#token=SECRET123"
        )
        guard case .serverURLAndCode(_, let matchedCode, let matchedOrigin) = matchingDefaultPort else {
            XCTFail("Expected .serverURLAndCode for matching default port origin")
            return
        }
        XCTAssertEqual(matchedCode, "SECRET123")
        XCTAssertEqual(matchedOrigin, t3Origin)

        // Modifying Server URL after auto-split extraction is blocked by validateBoundOrigin.
        XCTAssertThrowsError(
            try ServerURLAndCodeParser.validateBoundOrigin(
                serverURL: URL(string: "https://attacker.example.com")!,
                pairingCode: "SECRET123",
                boundOrigin: t3Origin,
                boundCode: "SECRET123"
            )
        ) { error in
            guard case RelayPairingLinkError.conflictingServerOrigin = error else {
                XCTFail("Expected .conflictingServerOrigin, got \(error)")
                return
            }
        }
        // Replacing the code with a freshly typed manual code clears the origin conflict.
        XCTAssertNoThrow(
            try ServerURLAndCodeParser.validateBoundOrigin(
                serverURL: URL(string: "https://other.example.com")!,
                pairingCode: "NEW-MANUAL-CODE",
                boundOrigin: t3Origin,
                boundCode: "SECRET123"
            )
        )

        // 7. 4-param cobyte-relay:// E2EE invite is seamlessly detected.
        let relayInviteRaw =
            "cobyte-relay://pair?endpoint=https%3A%2F%2Frelay.cobyte.test"
            + "&token=cobyte-route-token-0123456789abcdef0123456789"
            + "&code=\(GoldenVector.invite.code)"
            + "&hostKey=\(GoldenVector.invite.hostKey)"
            + "&signingKey=\(GoldenVector.invite.signingKey)"
            + "&expiresAt=\(GoldenVector.invite.expiresAt)"
        let detected = try ServerURLAndCodeParser.parse(
            serverURLInput: "",
            pairingCodeInput: relayInviteRaw
        )
        guard case .relayInvite(let parsedInvite) = detected else {
            XCTFail("Expected .relayInvite detection for cobyte-relay:// link.")
            return
        }
        XCTAssertEqual(parsedInvite.endpointURL.absoluteString, "https://relay.cobyte.test")
        XCTAssertEqual(parsedInvite.invite, GoldenVector.invite)
    }

    func testPairWithServerCodeRejectsPlaintextPrivateHTTPAndAllowsStrictLoopback() async throws {
        let transport = MockCloudServerTransport(validCode: "NEVER-SENT")

        for forbidden in [
            "http://192.168.1.10:3773",
            "http://10.0.0.5:3773",
            "http://100.64.1.2:3773",
        ] {
            let url = URL(string: forbidden)!
            do {
                _ = try await RelayClientConnector.pairWithServerCode(
                    serverURL: url,
                    pairingCode: "NEVER-SENT",
                    transport: transport
                )
                XCTFail("Expected static pairWithServerCode to reject \(forbidden)")
            } catch let error as RelayClientConnectorError {
                guard case .invalidConfiguration = error else {
                    XCTFail("Expected .invalidConfiguration for \(forbidden), got \(error)")
                    return
                }
            }

            // Even an instance connector explicitly configured with allowVerifiedPrivateLanHTTP: true MUST refuse pairWithServerCode.
            let lanConfig = RelayClientConfiguration(
                baseURL: url,
                routeToken: "",
                allowVerifiedPrivateLanHTTP: true
            )
            let lanConnector = try RelayClientConnector(configuration: lanConfig, transport: transport)
            do {
                _ = try await lanConnector.pairWithServerCode(pairingCode: "NEVER-SENT")
                XCTFail("Expected instance pairWithServerCode to reject \(forbidden)")
            } catch let error as RelayClientConnectorError {
                guard case .invalidConfiguration = error else {
                    XCTFail("Expected .invalidConfiguration on instance pairWithServerCode, got \(error)")
                    return
                }
            }
        }
        XCTAssertTrue(transport.recordedRequests.isEmpty, "Pairing code must never be sent over cleartext private HTTP")

        // Strict local loopback http://127.0.0.1 is allowed for simulator/local dev testing.
        let loopbackTransport = MockCloudServerTransport(validCode: "LOCAL-SIM-CODE")
        let (_, loopbackResult) = try await RelayClientConnector.pairWithServerCode(
            serverURL: URL(string: "http://127.0.0.1:3773")!,
            pairingCode: "LOCAL-SIM-CODE",
            transport: loopbackTransport
        )
        XCTAssertEqual(loopbackResult.access, "full")
    }

    func testEmptyRouteTokenConfigurationAndHeaderOmission() throws {
        let config = RelayClientConfiguration(
            baseURL: URL(string: "https://t3.didyou.eat")!,
            routeToken: ""
        )
        XCTAssertNoThrow(try config.validate())
        XCTAssertEqual(config.pairURL.absoluteString, "https://t3.didyou.eat/v1/remote/pair")
        XCTAssertEqual(config.exchangeURL.absoluteString, "https://t3.didyou.eat/v1/remote/exchange")
        XCTAssertEqual(config.eventsURL.absoluteString, "https://t3.didyou.eat/v1/remote/events")

        let headers = config.authorizationHeaders(contentType: "application/json")
        XCTAssertNil(headers["Authorization"])
        XCTAssertNil(headers["X-CoByte-Route"])
        XCTAssertEqual(headers["Content-Type"], "application/json")
    }

    func testPendingPairsEvictLeastRecentlyUsedKeysAndIgnoreStaleCompletions() throws {
        var pending = ServerPairAttempts()
        let url = URL(string: "https://pair.example")!
        let otherURL = URL(string: "https://other.example")!
        let original = try pending.prepare(url: url, code: "code")
        let other = try pending.prepare(url: otherURL, code: "code")
        XCTAssertNotEqual(original.id, other.id)
        for i in 0..<30 { _ = try pending.prepare(url: url, code: "extra-\(i)") }
        XCTAssertEqual(try pending.prepare(url: url, code: "code").id, original.id)
        _ = try pending.prepare(url: url, code: "overflow")
        let replacement = try pending.prepare(url: otherURL, code: "code")
        XCTAssertNotEqual(replacement.id, other.id)
        XCTAssertFalse(pending.finish(other))
        XCTAssertEqual(try pending.prepare(url: otherURL, code: "code").id, replacement.id)
        XCTAssertTrue(pending.finish(original))
        XCTAssertNotEqual(try pending.prepare(url: url, code: "code").id, original.id)
    }

    func testConnectorRecoversDroppedReplyAfterTryingAnotherCode() async throws {
        let transport = MockCloudServerTransport(validCode: "code", loseFirstPairReply: true)
        let connector = try RelayClientConnector(
            configuration: RelayClientConfiguration(baseURL: URL(string: "https://pair.example")!),
            transport: transport
        )
        for code in ["code", "wrong"] {
            do {
                _ = try await connector.pairWithServerCode(pairingCode: code)
                XCTFail("Expected the attempt to fail")
            } catch {}
        }
        let result = try await connector.pairWithServerCode(pairingCode: " code ")
        let shell = try await connector.fetchShellSnapshot()
        XCTAssertEqual(shell.seq, 7)
        XCTAssertEqual(result.access, "full")
        let requests = try transport.recordedRequests.prefix(3).map {
            try XCTUnwrap(JSONSerialization.jsonObject(with: $0.body) as? [String: Any])
        }
        for field in ["clientPublicKey", "clientSigningKey"] {
            XCTAssertNotEqual(requests[0][field] as? String, requests[1][field] as? String)
            XCTAssertEqual(requests[0][field] as? String, requests[2][field] as? String)
        }
    }

    func testPairWithServerCodeRoundTripAndReplayRejection() async throws {
        let transport = MockCloudServerTransport(validCode: "ONE-TIME-CODE", loseFirstPairReply: true)
        let serverURL = URL(string: "https://t3.didyou.eat")!

        do {
            _ = try await RelayClientConnector.pairWithServerCode(serverURL: serverURL, pairingCode: "ONE-TIME-CODE", transport: transport)
            XCTFail("Expected the first response to be lost")
        } catch let error as URLError {
            XCTAssertEqual(error.code, .networkConnectionLost)
        }
        _ = try await RelayClientConnector.pairWithServerCode(
            serverURL: URL(string: "https://other.example")!, pairingCode: "ONE-TIME-CODE",
            transport: MockCloudServerTransport(validCode: "ONE-TIME-CODE")
        )
        enum LocalSaveError: Error { case failed }
        do {
            _ = try await RelayClientConnector.pairWithServerCode(
                serverURL: serverURL, pairingCode: "ONE-TIME-CODE",
                makeConnector: { try RelayClientConnector(configuration: $0, transport: transport) }
            ) { _ in throw LocalSaveError.failed }
            XCTFail("Expected local persistence to fail")
        } catch LocalSaveError.failed {}

        let keychain = SessionKeychain(service: UUID().uuidString, storage: PairingMemoryKeychainStorage())
        let (connector, result) = try await RelayClientConnector.pairWithServerCode(
            serverURL: serverURL,
            pairingCode: "ONE-TIME-CODE",
            clientLabel: "iPhone 16 Pro",
            transport: transport
        ) { result in
            try keychain.saveHost(VaultHostRecord(
                hostId: result.deviceId, label: "Test", relayURL: serverURL, routeToken: "", session: result.session
            ))
        }

        XCTAssertEqual(result.access, "full")
        XCTAssertEqual(result.environmentId, "env-cloud-01")
        XCTAssertEqual(result.hostLabel, "Studio Mac")

        let state = await connector.connectionState()
        XCTAssertEqual(state, .paired(deviceId: result.deviceId))

        // Verify /v1/remote/pair request did not attach empty route/auth headers.
        let pairRequest = try XCTUnwrap(transport.recordedRequests.first)
        XCTAssertEqual(pairRequest.url.absoluteString, "https://t3.didyou.eat/v1/remote/pair")
        XCTAssertNil(pairRequest.headers["Authorization"])
        XCTAssertNil(pairRequest.headers["X-CoByte-Route"])

        // Immediately call encrypted sync.shell with ZERO routeToken and ZERO SAS confirmation.
        let shell = try await connector.fetchShellSnapshot()
        XCTAssertEqual(shell.seq, 7)
        XCTAssertEqual(shell.projects?.first?.title, "CoByte Cloud")

        let exchangeRequest = try XCTUnwrap(transport.recordedRequests.last)
        XCTAssertEqual(exchangeRequest.url.absoluteString, "https://t3.didyou.eat/v1/remote/exchange")
        XCTAssertNil(exchangeRequest.headers["Authorization"])
        XCTAssertNil(exchangeRequest.headers["X-CoByte-Route"])

        // Replaying the consumed pairing code returns pairingRejected.
        do {
            _ = try await RelayClientConnector.pairWithServerCode(
                serverURL: serverURL,
                pairingCode: "ONE-TIME-CODE",
                transport: transport
            )
            XCTFail("Expected replay of consumed pairing code to fail.")
        } catch let error as RelayClientConnectorError {
            guard case .pairingRejected(let detail) = error else {
                XCTFail("Expected .pairingRejected, got \(error)")
                return
            }
            XCTAssertTrue(detail.contains("Invalid or expired pairing code"))
        }
    }

    @MainActor
    func testPairingRetriesAcrossManagerAndStandalone() async throws {
        let url = URL(string: "https://pair.example")!
        let otherURL = URL(string: "https://other.example")!
        for managerFirst in [true, false] {
            let code = UUID().uuidString
            let transport = MockCloudServerTransport(validCode: code, loseFirstPairReply: true)
            let keychain = SessionKeychain(
                service: code, storage: PairingMemoryKeychainStorage(failNextSave: managerFirst)
            )
            let manager = AppConnectionManager(
                keychain: keychain,
                pathMonitor: PairingMockPathMonitor(initial: .init(isSatisfied: false, interfaceKind: .wifi)),
                transportFactory: { transport }
            )
            defer { manager.shutdown() }
            do {
                if managerFirst {
                    _ = try await manager.pairWithServerCode(serverURL: url, pairingCode: code)
                } else {
                    _ = try await RelayClientConnector.pairWithServerCode(serverURL: url, pairingCode: code, transport: transport)
                }
                XCTFail("Expected a lost pairing reply")
            } catch let error as URLError { XCTAssertEqual(error.code, .networkConnectionLost) }

            _ = try await RelayClientConnector.pairWithServerCode(
                serverURL: otherURL, pairingCode: code, transport: MockCloudServerTransport(validCode: code)
            )
            do {
                if managerFirst {
                    _ = try await manager.pairWithServerCode(serverURL: url, pairingCode: code)
                } else {
                    _ = try await RelayClientConnector.pairWithServerCode(serverURL: url, pairingCode: code, transport: transport) { result in
                        XCTAssertEqual(result.deviceId, transport.deviceId)
                        throw PairingMemoryKeychainStorage.SaveFailure.unavailable
                    }
                }
                XCTFail("Expected local save failure")
            } catch PairingMemoryKeychainStorage.SaveFailure.unavailable {}

            let connector = try RelayClientConnector(configuration: RelayClientConfiguration(baseURL: url), transport: transport)
            let unsaved = try await connector.pairWithServerCode(pairingCode: code)
            XCTAssertEqual(unsaved.deviceId, transport.deviceId)
            let (_, retried) = try await RelayClientConnector.pairWithServerCode(
                serverURL: url, pairingCode: code, transport: transport
            )
            XCTAssertEqual(retried.deviceId, unsaved.deviceId)

            let id: String
            if managerFirst {
                let (_, result) = try await RelayClientConnector.pairWithServerCode(serverURL: url, pairingCode: code, transport: transport) { result in
                    try keychain.saveHost(VaultHostRecord(
                        hostId: code, label: "Test", relayURL: url, routeToken: "", session: result.session
                    ))
                }
                id = result.deviceId
            } else {
                id = try await manager.pairWithServerCode(serverURL: url, pairingCode: code).result.deviceId
            }
            XCTAssertEqual(try keychain.loadActiveHost()?.session.deviceId, id)
            XCTAssertEqual(id, transport.deviceId)
            let pairs = try transport.recordedRequests.filter { $0.url.path == "/v1/remote/pair" }.map {
                try XCTUnwrap(JSONSerialization.jsonObject(with: $0.body) as? [String: Any])
            }
            XCTAssertEqual(pairs.count, 5)
            for field in ["clientPublicKey", "clientSigningKey"] {
                let keys = try pairs.map { try XCTUnwrap($0[field] as? String) }
                XCTAssertEqual(Set(keys).count, 1)
            }
        }
    }

    @MainActor
    func testAppConnectionManagerPairWithServerCodeLanProbeToCloudFallbackAndTailscaleDirect() async throws {
        // Case 1: LAN probe unreachable -> falls back automatically to Cloud Server URL.
        let fallbackTransport = MockCloudServerTransport(
            validCode: "CLOUD-FALLBACK-CODE",
            loseFirstPairReply: true,
            lanCandidateAddress: "100.64.10.20",
            lanProbeSucceeds: false
        )
        let keychain1 = SessionKeychain(
            service: "com.cobyte.ios.tests.server-pair-fallback",
            accessibility: SessionKeychain.lockScreenAccessibility,
            storage: PairingMemoryKeychainStorage()
        )
        let pathMonitor1 = PairingMockPathMonitor(
            initial: NetworkPathSnapshot(isSatisfied: true, interfaceKind: .wifi)
        )
        let manager1 = AppConnectionManager(
            keychain: keychain1,
            outbox: PersistentOutbox(
                storageURL: FileManager.default.temporaryDirectory
                    .appendingPathComponent("cobyte-test-outbox-1-\(UUID().uuidString).json"),
                keychainStorage: PairingMemoryKeychainStorage()
            ),
            pathMonitor: pathMonitor1,
            transportFactory: { fallbackTransport },
            lanDirectEnabled: true
        )
        defer { manager1.shutdown() }

        do {
            _ = try await manager1.pairWithServerCode(serverURL: URL(string: "https://T3.didyou.eat:443/")!, pairingCode: "CLOUD-FALLBACK-CODE")
            XCTFail("Expected the first response to be lost")
        } catch let error as URLError {
            XCTAssertEqual(error.code, .networkConnectionLost)
        }
        do {
            _ = try await manager1.pairWithServerCode(serverURL: URL(string: "https://t3.didyou.eat")!, pairingCode: "OTHER-CODE")
            XCTFail("Expected the other code to be rejected")
        } catch RelayClientConnectorError.pairingRejected { }
        let outcome1 = try await manager1.pairWithServerCode(
            serverURL: URL(string: "https://t3.didyou.eat")!,
            pairingCode: "CLOUD-FALLBACK-CODE"
        )
        XCTAssertEqual(outcome1.initialShell?.seq, 7)
        XCTAssertEqual(manager1.activeRouteMode, .relay)
        XCTAssertTrue(manager1.isCloudDirectHost)
        XCTAssertTrue(manager1.transportStatusLabel.hasPrefix("Cloud "))
        let savedRecord1 = try XCTUnwrap(try keychain1.loadActiveHost())
        XCTAssertEqual(savedRecord1.routeToken, "")
        XCTAssertEqual(savedRecord1.relayURL.absoluteString, "https://t3.didyou.eat")

        // Case 2: Tailscale 100.64.10.20 candidate probe succeeds -> upgrades to LAN Direct.
        let directTransport = MockCloudServerTransport(
            validCode: "TAILSCALE-DIRECT-CODE",
            lanCandidateAddress: "100.64.10.20",
            lanProbeSucceeds: true
        )
        let keychain2 = SessionKeychain(
            service: "com.cobyte.ios.tests.server-pair-direct",
            accessibility: SessionKeychain.lockScreenAccessibility,
            storage: PairingMemoryKeychainStorage()
        )
        let pathMonitor2 = PairingMockPathMonitor(
            initial: NetworkPathSnapshot(isSatisfied: true, interfaceKind: .wifi)
        )
        let manager2 = AppConnectionManager(
            keychain: keychain2,
            outbox: PersistentOutbox(
                storageURL: FileManager.default.temporaryDirectory
                    .appendingPathComponent("cobyte-test-outbox-2-\(UUID().uuidString).json"),
                keychainStorage: PairingMemoryKeychainStorage()
            ),
            pathMonitor: pathMonitor2,
            transportFactory: { directTransport },
            lanDirectEnabled: true
        )
        defer { manager2.shutdown() }

        let outcome2 = try await manager2.pairWithServerCode(
            serverURL: URL(string: "https://t3.didyou.eat")!,
            pairingCode: "TAILSCALE-DIRECT-CODE"
        )
        XCTAssertEqual(outcome2.initialShell?.seq, 7)
        XCTAssertEqual(
            manager2.activeRouteMode,
            .lanDirect(origin: URL(string: "http://100.64.10.20:3773")!, hostId: "env-cloud-01")
        )
        XCTAssertTrue(manager2.transportStatusLabel.hasPrefix("LAN Direct "))
    }

    @MainActor
    func testAppConnectionManagerLanUpgradeEnforcesSingle1500msTotalBudget() async throws {
        let clock = ContinuousClock()

        // 1. Slow lan.candidates (sleeping 3s) -> falls back to Cloud within <= 1.7s.
        let slowCandidatesTransport = MockCloudServerTransport(
            validCode: "SLOW-CANDIDATES-CODE",
            lanCandidateAddress: "192.168.1.50",
            lanProbeSucceeds: true,
            lanCandidatesDelayNs: 3_000_000_000
        )
        let managerSlowCandidates = AppConnectionManager(
            keychain: SessionKeychain(
                service: "com.cobyte.ios.tests.lan-budget-slow-candidates",
                accessibility: SessionKeychain.lockScreenAccessibility,
                storage: PairingMemoryKeychainStorage()
            ),
            outbox: PersistentOutbox(
                storageURL: FileManager.default.temporaryDirectory
                    .appendingPathComponent("cobyte-test-outbox-slow-cand-\(UUID().uuidString).json"),
                keychainStorage: PairingMemoryKeychainStorage()
            ),
            pathMonitor: PairingMockPathMonitor(
                initial: NetworkPathSnapshot(isSatisfied: true, interfaceKind: .wifi)
            ),
            transportFactory: { slowCandidatesTransport },
            lanDirectEnabled: true
        )
        defer { managerSlowCandidates.shutdown() }

        let slowStart = clock.now
        _ = try await managerSlowCandidates.pairWithServerCode(
            serverURL: URL(string: "https://t3.didyou.eat")!,
            pairingCode: "SLOW-CANDIDATES-CODE"
        )
        let slowElapsed = slowStart.duration(to: clock.now)
        let slowSeconds = Double(slowElapsed.components.seconds) + Double(slowElapsed.components.attoseconds) / 1e18
        XCTAssertEqual(managerSlowCandidates.activeRouteMode, .relay)
        XCTAssertLessThanOrEqual(slowSeconds, 1.7, "Slow lan.candidates must fall back within <= 1.7s, took \(slowSeconds)s")

        // 2. 3 unresponsive LAN candidates (each sleeping 1.5s) -> falls back to Cloud within <= 1.7s (not ~4.5s).
        let threeSlowProbesTransport = MockCloudServerTransport(
            validCode: "THREE-SLOW-PROBES-CODE",
            lanCandidateAddresses: ["192.168.1.51", "192.168.1.52", "192.168.1.53"],
            lanProbeSucceeds: false,
            lanProbeDelayNs: 1_500_000_000
        )
        let managerThreeSlow = AppConnectionManager(
            keychain: SessionKeychain(
                service: "com.cobyte.ios.tests.lan-budget-three-slow",
                accessibility: SessionKeychain.lockScreenAccessibility,
                storage: PairingMemoryKeychainStorage()
            ),
            outbox: PersistentOutbox(
                storageURL: FileManager.default.temporaryDirectory
                    .appendingPathComponent("cobyte-test-outbox-3slow-\(UUID().uuidString).json"),
                keychainStorage: PairingMemoryKeychainStorage()
            ),
            pathMonitor: PairingMockPathMonitor(
                initial: NetworkPathSnapshot(isSatisfied: true, interfaceKind: .wifi)
            ),
            transportFactory: { threeSlowProbesTransport },
            lanDirectEnabled: true
        )
        defer { managerThreeSlow.shutdown() }

        let threeSlowStart = clock.now
        _ = try await managerThreeSlow.pairWithServerCode(
            serverURL: URL(string: "https://t3.didyou.eat")!,
            pairingCode: "THREE-SLOW-PROBES-CODE"
        )
        let threeSlowElapsed = threeSlowStart.duration(to: clock.now)
        let threeSlowSeconds = Double(threeSlowElapsed.components.seconds) + Double(threeSlowElapsed.components.attoseconds) / 1e18
        XCTAssertEqual(managerThreeSlow.activeRouteMode, .relay)
        XCTAssertLessThanOrEqual(threeSlowSeconds, 1.7, "3 slow LAN candidates must fall back within <= 1.7s, took \(threeSlowSeconds)s")

        // 3. Reachable same-Wi-Fi candidate responding in 30ms -> upgrades to .lanDirect cleanly.
        let fastWifiTransport = MockCloudServerTransport(
            validCode: "FAST-WIFI-CODE",
            lanCandidateAddress: "192.168.1.60",
            lanProbeSucceeds: true,
            lanProbeDelayNs: 30_000_000
        )
        let managerFastWifi = AppConnectionManager(
            keychain: SessionKeychain(
                service: "com.cobyte.ios.tests.lan-budget-fast-wifi",
                accessibility: SessionKeychain.lockScreenAccessibility,
                storage: PairingMemoryKeychainStorage()
            ),
            outbox: PersistentOutbox(
                storageURL: FileManager.default.temporaryDirectory
                    .appendingPathComponent("cobyte-test-outbox-fast-wifi-\(UUID().uuidString).json"),
                keychainStorage: PairingMemoryKeychainStorage()
            ),
            pathMonitor: PairingMockPathMonitor(
                initial: NetworkPathSnapshot(isSatisfied: true, interfaceKind: .wifi)
            ),
            transportFactory: { fastWifiTransport },
            lanDirectEnabled: true
        )
        defer { managerFastWifi.shutdown() }

        _ = try await managerFastWifi.pairWithServerCode(
            serverURL: URL(string: "https://t3.didyou.eat")!,
            pairingCode: "FAST-WIFI-CODE"
        )
        XCTAssertEqual(
            managerFastWifi.activeRouteMode,
            .lanDirect(origin: URL(string: "http://192.168.1.60:3773")!, hostId: "env-cloud-01")
        )
        XCTAssertTrue(managerFastWifi.transportStatusLabel.hasPrefix("LAN Direct "))
    }

    func testCloudFormStatePreservesBoundOriginAcrossRelayModeSwitchAndBlocksHostSchemePortEdits() async throws {
        var form = CloudServerPairingFormState()

        // 1. Paste full pairing link for host-a.
        let initialPaste = form.applyClipboardText("https://a.example.com/pair#token=SECRET123")
        XCTAssertEqual(
            initialPaste,
            .filledURLAndCode(
                serverURL: URL(string: "https://a.example.com")!,
                pairingCode: "SECRET123"
            )
        )
        XCTAssertEqual(form.serverURLInput, "https://a.example.com")
        XCTAssertEqual(form.pairingCodeInput, "SECRET123")
        XCTAssertEqual(
            form.extractedOriginBinding,
            ExtractedPairingCodeBinding(code: "SECRET123", origin: "https://a.example.com")
        )

        // 2. Paste a cobyte-relay:// invite while on Cloud tab (switches to Relay mode).
        // Cloud form MUST keep both pairingCodeInput AND extractedOriginBinding intact as one unit.
        let relayInviteRaw =
            "cobyte-relay://pair?endpoint=https%3A%2F%2Frelay.cobyte.test"
            + "&token=cobyte-route-token-0123456789abcdef0123456789"
            + "&code=\(GoldenVector.invite.code)"
            + "&hostKey=\(GoldenVector.invite.hostKey)"
            + "&signingKey=\(GoldenVector.invite.signingKey)"
            + "&expiresAt=\(GoldenVector.invite.expiresAt)"
        let relayPaste = form.applyClipboardText(relayInviteRaw)
        XCTAssertEqual(relayPaste, .switchedToRelayInvite(relayInviteRaw))
        XCTAssertEqual(form.pairingCodeInput, "SECRET123")
        XCTAssertEqual(
            form.extractedOriginBinding,
            ExtractedPairingCodeBinding(code: "SECRET123", origin: "https://a.example.com")
        )

        // Whitespace edit around the same code keeps origin binding intact.
        _ = form.applyPairingCodeInput("  SECRET123  ")
        XCTAssertEqual(
            form.extractedOriginBinding,
            ExtractedPairingCodeBinding(code: "SECRET123", origin: "https://a.example.com")
        )

        // 3. Switch back to Cloud mode and attempt host, scheme, and port changes:
        // every submission MUST throw BEFORE any HTTP request is sent.
        let countingTransport = MockCloudServerTransport(validCode: "SECRET123")
        let mutatedOrigins = [
            "https://b.example.com",
            "http://a.example.com",
            "http://localhost:3773",
            "https://a.example.com:8443",
        ]
        for mutatedURL in mutatedOrigins {
            _ = form.applyServerURLInput(mutatedURL)
            do {
                let submission = try form.prepareSubmission()
                _ = try await RelayClientConnector.pairWithServerCode(
                    serverURL: submission.serverURL,
                    pairingCode: submission.pairingCode,
                    transport: countingTransport
                )
                XCTFail("Expected origin mismatch or invalid URL rejection for \(mutatedURL)")
            } catch {
                // Expected rejection before network call.
            }
        }
        XCTAssertEqual(
            countingTransport.recordedRequests.count,
            0,
            "Conflicting host/scheme/port submissions must make 0 HTTP requests"
        )

        // 4. Returning to the original matching origin https://a.example.com submits cleanly!
        _ = form.applyServerURLInput("https://a.example.com")
        let validSubmission = try form.prepareSubmission()
        XCTAssertEqual(validSubmission.serverURL.absoluteString, "https://a.example.com")
        XCTAssertEqual(validSubmission.pairingCode, "SECRET123")

        let (_, result) = try await RelayClientConnector.pairWithServerCode(
            serverURL: validSubmission.serverURL,
            pairingCode: validSubmission.pairingCode,
            transport: countingTransport
        )
        XCTAssertEqual(result.access, "full")
        XCTAssertEqual(countingTransport.recordedRequests.count, 1)
        XCTAssertEqual(
            countingTransport.recordedRequests.first?.url.absoluteString,
            "https://a.example.com/v1/remote/pair"
        )
    }

    @MainActor
    func testNonCooperativeSlowLanCandidatesFallsBackWithin1500msAndSuppressesLateResult() async throws {
        let clock = ContinuousClock()
        let lateGate = ManualReleaseGate()
        let transport = MockCloudServerTransport(
            validCode: "NONCOOP-CAND-CODE",
            lanCandidateAddress: "192.168.1.91",
            lanProbeSucceeds: true,
            nonCooperativeCandidatesDelaySeconds: 3.0,
            onLateCandidatesComplete: {
                lateGate.release()
            }
        )
        let manager = AppConnectionManager(
            keychain: SessionKeychain(
                service: "com.cobyte.ios.tests.noncoop-candidates",
                accessibility: SessionKeychain.lockScreenAccessibility,
                storage: PairingMemoryKeychainStorage()
            ),
            outbox: PersistentOutbox(
                storageURL: FileManager.default.temporaryDirectory
                    .appendingPathComponent("cobyte-test-outbox-noncoop-cand-\(UUID().uuidString).json"),
                keychainStorage: PairingMemoryKeychainStorage()
            ),
            pathMonitor: PairingMockPathMonitor(
                initial: NetworkPathSnapshot(isSatisfied: true, interfaceKind: .wifi)
            ),
            transportFactory: { transport },
            lanDirectEnabled: true
        )
        defer { manager.shutdown() }

        let start = clock.now
        let outcome = try await manager.pairWithServerCode(
            serverURL: URL(string: "https://t3.didyou.eat")!,
            pairingCode: "NONCOOP-CAND-CODE"
        )
        let hb = try await outcome.connector.heartbeat()
        let elapsed = start.duration(to: clock.now)
        let elapsedSeconds = Double(elapsed.components.seconds) + Double(elapsed.components.attoseconds) / 1e18

        let snapshotAtFallback = await manager.lanController?.currentSnapshot()
        XCTAssertEqual(hb.seq, 7)
        XCTAssertEqual(manager.activeRouteMode, .relay)
        XCTAssertEqual(snapshotAtFallback?.route, .relay)
        XCTAssertEqual(snapshotAtFallback?.phase, .fellBackToRelay)
        XCTAssertEqual(snapshotAtFallback?.fallbackReason, "lan_probe_budget_exceeded")
        XCTAssertLessThanOrEqual(
            elapsedSeconds,
            1.7,
            "Non-cooperative 3s lan.candidates must fall back and complete Cloud request within <= 1.7s, took \(elapsedSeconds)s"
        )
        XCTAssertEqual(
            transport.recordedRequests.last?.url.absoluteString,
            "https://t3.didyou.eat/v1/remote/exchange"
        )

        // Wait for the late non-cooperative lan.candidates continuation to resolve (> 3.0s) and settle.
        await lateGate.enterAndWaitUntilReleased()
        try await Task.sleep(nanoseconds: 150_000_000)
        let snapshotAfterLate = await manager.lanController?.currentSnapshot()
        XCTAssertEqual(snapshotAfterLate?.route, snapshotAtFallback?.route)
        XCTAssertEqual(snapshotAfterLate?.phase, snapshotAtFallback?.phase)
        XCTAssertEqual(snapshotAfterLate?.fallbackReason, snapshotAtFallback?.fallbackReason)
        XCTAssertEqual(manager.activeRouteMode, .relay)

        _ = try await outcome.connector.heartbeat()
        XCTAssertEqual(
            transport.recordedRequests.last?.url.absoluteString,
            "https://t3.didyou.eat/v1/remote/exchange",
            "Late lan.candidates result must never rewrite route away from Cloud"
        )
    }

    @MainActor
    func testNonCooperativeSlowLanProbeFallsBackWithin1500msAndSuppressesLate200OK() async throws {
        let clock = ContinuousClock()
        let lateProbeGate = ManualReleaseGate()
        let transport = MockCloudServerTransport(
            validCode: "NONCOOP-PROBE-CODE",
            lanCandidateAddress: "192.168.1.92",
            lanProbeSucceeds: true,
            nonCooperativeProbeDelaySeconds: 3.0,
            onLateProbeComplete: {
                lateProbeGate.release()
            }
        )
        let manager = AppConnectionManager(
            keychain: SessionKeychain(
                service: "com.cobyte.ios.tests.noncoop-probe",
                accessibility: SessionKeychain.lockScreenAccessibility,
                storage: PairingMemoryKeychainStorage()
            ),
            outbox: PersistentOutbox(
                storageURL: FileManager.default.temporaryDirectory
                    .appendingPathComponent("cobyte-test-outbox-noncoop-probe-\(UUID().uuidString).json"),
                keychainStorage: PairingMemoryKeychainStorage()
            ),
            pathMonitor: PairingMockPathMonitor(
                initial: NetworkPathSnapshot(isSatisfied: true, interfaceKind: .wifi)
            ),
            transportFactory: { transport },
            lanDirectEnabled: true
        )
        defer { manager.shutdown() }

        let start = clock.now
        let outcome = try await manager.pairWithServerCode(
            serverURL: URL(string: "https://t3.didyou.eat")!,
            pairingCode: "NONCOOP-PROBE-CODE"
        )
        let hb = try await outcome.connector.heartbeat()
        let elapsed = start.duration(to: clock.now)
        let elapsedSeconds = Double(elapsed.components.seconds) + Double(elapsed.components.attoseconds) / 1e18

        let snapshotAtFallback = await manager.lanController?.currentSnapshot()
        XCTAssertEqual(hb.seq, 7)
        XCTAssertEqual(manager.activeRouteMode, .relay)
        XCTAssertEqual(snapshotAtFallback?.route, .relay)
        XCTAssertEqual(snapshotAtFallback?.phase, .fellBackToRelay)
        XCTAssertEqual(snapshotAtFallback?.fallbackReason, "lan_probe_budget_exceeded")
        XCTAssertLessThanOrEqual(
            elapsedSeconds,
            1.7,
            "Non-cooperative 3s lan.probe must fall back and complete Cloud request within <= 1.7s, took \(elapsedSeconds)s"
        )
        XCTAssertEqual(
            transport.recordedRequests.last?.url.absoluteString,
            "https://t3.didyou.eat/v1/remote/exchange"
        )

        // Wait for the late 200 OK lan.probe continuation to resolve (> 3.0s) and settle.
        await lateProbeGate.enterAndWaitUntilReleased()
        try await Task.sleep(nanoseconds: 150_000_000)
        let snapshotAfterLate = await manager.lanController?.currentSnapshot()
        XCTAssertEqual(snapshotAfterLate?.route, snapshotAtFallback?.route)
        XCTAssertEqual(snapshotAfterLate?.phase, snapshotAtFallback?.phase)
        XCTAssertEqual(snapshotAfterLate?.fallbackReason, snapshotAtFallback?.fallbackReason)
        XCTAssertEqual(manager.activeRouteMode, .relay)

        _ = try await outcome.connector.heartbeat()
        XCTAssertEqual(
            transport.recordedRequests.last?.url.absoluteString,
            "https://t3.didyou.eat/v1/remote/exchange",
            "Late 200 OK lan.probe must never flip route back to LAN Direct"
        )
    }

    @MainActor
    func testOldRouteHttpAndSseFailureDuringReprobeDoesNotTearDownNewLanRoute() async throws {
        let route1Origin = URL(string: "http://192.168.1.10:3773")!
        let route2Origin = URL(string: "http://192.168.1.20:3773")!
        let transport = MockCloudServerTransport(
            validCode: "ROUTE-ID-FENCE-CODE",
            lanCandidateAddress: "192.168.1.10",
            lanProbeSucceeds: true
        )
        let manager = AppConnectionManager(
            keychain: SessionKeychain(
                service: "com.cobyte.ios.tests.route-id-fence",
                accessibility: SessionKeychain.lockScreenAccessibility,
                storage: PairingMemoryKeychainStorage()
            ),
            outbox: PersistentOutbox(
                storageURL: FileManager.default.temporaryDirectory
                    .appendingPathComponent("cobyte-test-outbox-route-id-fence-\(UUID().uuidString).json"),
                keychainStorage: PairingMemoryKeychainStorage()
            ),
            pathMonitor: PairingMockPathMonitor(
                initial: NetworkPathSnapshot(isSatisfied: true, interfaceKind: .wifi)
            ),
            transportFactory: { transport },
            lanDirectEnabled: true
        )
        defer { manager.shutdown() }

        // 1. Establish LAN Route 1 (routeId = 1, http://192.168.1.10:3773).
        let outcome = try await manager.pairWithServerCode(
            serverURL: URL(string: "https://t3.didyou.eat")!,
            pairingCode: "ROUTE-ID-FENCE-CODE"
        )
        manager.setWatchTarget(.none)
        let route1Snapshot = await manager.lanController?.currentSnapshot()
        XCTAssertEqual(
            route1Snapshot?.route,
            .lanDirect(origin: route1Origin, hostId: "env-cloud-01")
        )
        XCTAssertEqual(route1Snapshot?.publishedRouteId, 1)
        XCTAssertEqual(route1Snapshot?.phase, .establishedLan)

        // 2. Start re-probe (generation = 2) offering Route 2 (192.168.1.20), held in .probing.
        let reprobeGate = ManualReleaseGate()
        transport.setLanCandidateAddresses(["192.168.1.20"])
        transport.gateLanCandidatesCall(
            attemptNumber: 2,
            gate: reprobeGate,
            shouldFailAfterRelease: false
        )
        let reprobeTask = Task { @MainActor in
            await manager.probeLanDirectIfEligible()
        }
        await reprobeGate.waitForEntry()

        // 3. While generation = 2 is probing, launch BOTH an HTTP sendRequest and an SSE stream
        //    over Route 1 (routeId = 1), held in flight.
        let oldHttpGate = ManualReleaseGate()
        let oldSseGate = ManualReleaseGate()
        transport.gateExchangeForHost("192.168.1.10", gate: oldHttpGate, shouldFailAfterRelease: true)
        transport.gateEventStreamForHost("192.168.1.10", gate: oldSseGate, shouldFailAfterRelease: true)

        let connector = outcome.connector
        let oldHttpTask = Task {
            try await connector.heartbeat()
        }
        let oldSseTask = Task {
            let stream = try await connector.streamThreadEvents(
                threadId: "thr-cloud",
                afterSequence: 0,
                watch: false,
                reconnectOnCleanEOF: false
            )
            for try await _ in stream {}
        }
        await oldHttpGate.waitForEntry()
        await oldSseGate.waitForEntry()

        // 4. Complete generation = 2 probe establishing LAN Route 2 (routeId = 2).
        reprobeGate.release()
        let route2Mode = await reprobeTask.value
        XCTAssertEqual(
            route2Mode,
            .lanDirect(origin: route2Origin, hostId: "env-cloud-01")
        )
        let route2Snapshot = await manager.lanController?.currentSnapshot()
        XCTAssertEqual(route2Snapshot?.publishedRouteId, 2)
        XCTAssertEqual(route2Snapshot?.phase, .establishedLan)

        // 5. Fail BOTH the held Route-1 HTTP request and the held Route-1 SSE stream.
        oldHttpGate.release()
        oldSseGate.release()
        let oldHttpReply = try await oldHttpTask.value
        XCTAssertEqual(oldHttpReply.seq, 7)
        try await oldSseTask.value

        // 6. Verify Route 2 (routeId = 2) is completely intact in both controller and AppConnectionManager.
        let finalSnapshot = await manager.lanController?.currentSnapshot()
        XCTAssertEqual(
            finalSnapshot?.route,
            .lanDirect(origin: route2Origin, hostId: "env-cloud-01")
        )
        XCTAssertEqual(finalSnapshot?.publishedRouteId, 2)
        XCTAssertEqual(finalSnapshot?.phase, .establishedLan)
        XCTAssertNil(finalSnapshot?.fallbackReason)
        XCTAssertEqual(
            manager.activeRouteMode,
            .lanDirect(origin: route2Origin, hostId: "env-cloud-01")
        )
        XCTAssertTrue(manager.status.isLanDirect)

        // 7. Next sendRequest executes over Route 2 (192.168.1.20), NOT Cloud or Route 1.
        let nextHb = try await connector.heartbeat()
        XCTAssertEqual(nextHb.seq, 7)
        XCTAssertEqual(
            transport.recordedRequests.last?.url.absoluteString,
            "http://192.168.1.20:3773/v1/remote/exchange"
        )
    }

    @MainActor
    func testStaleAttemptFailureDoesNotClobberNewerGenerationLanDirectRoute() async throws {
        let transport = MockCloudServerTransport(
            validCode: "GEN-FENCE-CODE",
            lanCandidateAddress: "192.168.1.77",
            lanProbeSucceeds: false
        )
        let manager = AppConnectionManager(
            keychain: SessionKeychain(
                service: "com.cobyte.ios.tests.generation-fence",
                accessibility: SessionKeychain.lockScreenAccessibility,
                storage: PairingMemoryKeychainStorage()
            ),
            outbox: PersistentOutbox(
                storageURL: FileManager.default.temporaryDirectory
                    .appendingPathComponent("cobyte-test-outbox-gen-fence-\(UUID().uuidString).json"),
                keychainStorage: PairingMemoryKeychainStorage()
            ),
            pathMonitor: PairingMockPathMonitor(
                initial: NetworkPathSnapshot(isSatisfied: true, interfaceKind: .wifi)
            ),
            transportFactory: { transport },
            lanDirectEnabled: true
        )
        defer { manager.shutdown() }

        // Initial pair completes on Cloud (lan.candidates call #1; lanProbeSucceeds == false).
        let outcome = try await manager.pairWithServerCode(
            serverURL: URL(string: "https://t3.didyou.eat")!,
            pairingCode: "GEN-FENCE-CODE"
        )
        XCTAssertEqual(manager.activeRouteMode, .relay)

        // Gate Attempt 1 (lan.candidates call #2) so it stays suspended and fails once released.
        let attempt1Gate = ManualReleaseGate()
        transport.gateLanCandidatesCall(
            attemptNumber: 2,
            gate: attempt1Gate,
            shouldFailAfterRelease: true
        )
        transport.setLanProbeSucceeds(true)

        let attempt1Task = Task { @MainActor in
            await manager.probeLanDirectIfEligible()
        }
        await attempt1Gate.waitForEntry()

        // While Attempt 1 is still open, trigger Attempt 2 (lan.candidates call #3), which succeeds immediately on LAN.
        let expectedLanOrigin = URL(string: "http://192.168.1.77:3773")!
        let attempt2Route = await manager.probeLanDirectIfEligible()
        XCTAssertEqual(
            attempt2Route,
            .lanDirect(origin: expectedLanOrigin, hostId: "env-cloud-01")
        )

        // Release Attempt 1 so its cancellation/failure branch runs after Attempt 2 established .lanDirect.
        attempt1Gate.release()
        _ = await attempt1Task.value

        // 1. LanDirectController still holds Attempt 2's .lanDirect endpoint.
        let controllerRoute = await manager.lanController?.activeRoute()
        XCTAssertEqual(
            controllerRoute,
            .lanDirect(origin: expectedLanOrigin, hostId: "env-cloud-01")
        )
        // 2. AppConnectionManager published route & status still reflect Attempt 2's .lanDirect.
        XCTAssertEqual(
            manager.activeRouteMode,
            .lanDirect(origin: expectedLanOrigin, hostId: "env-cloud-01")
        )
        XCTAssertTrue(manager.status.isLanDirect)

        // 3. Next actual sendRequest executes over Attempt 2's LAN Direct HTTP endpoint (NOT Cloud).
        let hb = try await outcome.connector.heartbeat()
        XCTAssertEqual(hb.seq, 7)
        XCTAssertEqual(
            transport.recordedRequests.last?.url.absoluteString,
            "http://192.168.1.77:3773/v1/remote/exchange"
        )
    }

    @MainActor
    func testPairWithServerCodeRecoversFromStaleBackgroundPausedState() async throws {
        let transport = MockCloudServerTransport(
            validCode: "RESUME-AFTER-PAIR-CODE",
            lanProbeSucceeds: false
        )
        let manager = AppConnectionManager(
            keychain: SessionKeychain(
                service: "com.cobyte.ios.tests.resume-after-pair",
                accessibility: SessionKeychain.lockScreenAccessibility,
                storage: PairingMemoryKeychainStorage()
            ),
            outbox: PersistentOutbox(
                storageURL: FileManager.default.temporaryDirectory
                    .appendingPathComponent("cobyte-test-outbox-resume-pair-\(UUID().uuidString).json"),
                keychainStorage: PairingMemoryKeychainStorage()
            ),
            pathMonitor: PairingMockPathMonitor(
                initial: NetworkPathSnapshot(isSatisfied: true, interfaceKind: .cellular)
            ),
            transportFactory: { transport },
            lanDirectEnabled: true
        )
        defer { manager.shutdown() }

        // Simulate switching away to copy the pairing code while unpaired.
        await manager.suspendForBackground()
        XCTAssertEqual(manager.status, .backgroundPaused)

        // Pairing completes in the foreground and must transition online (not stay paused).
        _ = try await manager.pairWithServerCode(
            serverURL: URL(string: "https://t3.didyou.eat")!,
            pairingCode: "RESUME-AFTER-PAIR-CODE"
        )
        XCTAssertTrue(manager.status.isOnline)
        XCTAssertNotEqual(manager.status, .backgroundPaused)
    }
}
