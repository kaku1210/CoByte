import CryptoKit
import Foundation
import XCTest
@testable import CoByteCore

private final class PairingMemoryKeychainStorage: KeychainStorage, @unchecked Sendable {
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

/// Deterministic mock CoByte Server implementing `/v1/remote/pair`, `/v1/remote/exchange`, and `/v1/remote/events`.
private final class MockCloudServerTransport: RelayTransport, @unchecked Sendable {
    private let lock = NSLock()
    private let validCode: String
    private let hostExchangePrivate: P256.KeyAgreement.PrivateKey
    private let hostSigningKeySPKI: String
    private let hostSigningFingerprint: String
    private let inviteCode: String
    private let deviceId: String
    private let environmentId: String
    private let hostLabel: String
    private let lanCandidateAddresses: [String]
    private let lanProbeSucceeds: Bool
    private let lanCandidatesDelayNs: UInt64
    private let lanProbeDelayNs: UInt64

    private var codeConsumed = false
    private var derivedToHostKey: SymmetricKey?
    private var derivedToClientKey: SymmetricKey?
    private var clientIdentityPublicKey: P256.Signing.PublicKey?
    private var activeLanNonce: String?
    private var observedRequests: [RelayHTTPRequest] = []

    init(
        validCode: String = "PAIR-TEST-CODE-99",
        lanCandidateAddress: String = "100.64.10.20",
        lanCandidateAddresses: [String]? = nil,
        lanProbeSucceeds: Bool = false,
        lanCandidatesDelayNs: UInt64 = 0,
        lanProbeDelayNs: UInt64 = 0
    ) {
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
        lock.unlock()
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

        lock.lock()
        let alreadyConsumed = codeConsumed
        if pairingCode == validCode && !alreadyConsumed {
            codeConsumed = true
        }
        lock.unlock()

        guard pairingCode == validCode, !alreadyConsumed else {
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
            replyData = Data(#"{"seq":7}"#.utf8)
        case "sync.shell":
            replyData = Data(
                #"{"seq":7,"projects":[{"id":"proj-cloud","title":"CoByte Cloud"}],"threads":[{"id":"thr-cloud","projectId":"proj-cloud","title":"Main","running":false}]}"#.utf8
            )
        case "lan.candidates":
            if lanCandidatesDelayNs > 0 {
                try await Task.sleep(nanoseconds: lanCandidatesDelayNs)
            }
            let nowMs = UInt64(Date().timeIntervalSince1970 * 1000.0)
            let nonce = "lan-nonce-cloud-test-1"
            lock.lock()
            activeLanNonce = nonce
            lock.unlock()
            let offer = LanCandidateExchangePayload(
                enabled: true,
                hostId: environmentId,
                windowSeconds: 60,
                issuedAt: nowMs,
                expiresAt: nowMs + 60_000,
                nonce: nonce,
                fingerprint: hostSigningFingerprint,
                candidates: lanCandidateAddresses.map { address in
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
            if lanProbeDelayNs > 0 {
                try await Task.sleep(nanoseconds: lanProbeDelayNs)
            }
            guard lanProbeSucceeds else {
                throw URLError(.cannotConnectToHost)
            }
            lock.lock()
            let expectedNonce = activeLanNonce ?? ""
            lock.unlock()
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

    func testPairWithServerCodeRoundTripAndReplayRejection() async throws {
        let transport = MockCloudServerTransport(validCode: "ONE-TIME-CODE")
        let serverURL = URL(string: "https://t3.didyou.eat")!

        let (connector, result) = try await RelayClientConnector.pairWithServerCode(
            serverURL: serverURL,
            pairingCode: "ONE-TIME-CODE",
            clientLabel: "iPhone 16 Pro",
            transport: transport
        )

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

        let exchangeRequest = try XCTUnwrap(transport.recordedRequests.dropFirst().first)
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
    func testAppConnectionManagerPairWithServerCodeLanProbeToCloudFallbackAndTailscaleDirect() async throws {
        // Case 1: LAN probe unreachable -> falls back automatically to Cloud Server URL.
        let fallbackTransport = MockCloudServerTransport(
            validCode: "CLOUD-FALLBACK-CODE",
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
}
