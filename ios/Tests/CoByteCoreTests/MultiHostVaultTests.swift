import CryptoKit
import Foundation
import XCTest
@testable import CoByteCore

private final class VaultMemoryKeychainStorage: KeychainStorage, @unchecked Sendable {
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

final class MultiHostVaultTests: XCTestCase {
    private func makeSession(deviceId: String = DeviceUUID().rawValue, keyByte: UInt8) -> RemoteSession {
        let key = SymmetricKey(data: Data(repeating: keyByte, count: 32))
        return RemoteSession(
            deviceId: deviceId,
            signingKey: GoldenVector.signingKey,
            writeKey: key,
            readKey: key,
            identity: P256.Signing.PrivateKey()
        )
    }

    func testMultiHostCRUDActiveSwitchingAndPromotionOnDelete() throws {
        let storage = VaultMemoryKeychainStorage()
        let keychain = SessionKeychain(
            service: "com.cobyte.ios.tests.vault",
            accessibility: SessionKeychain.lockScreenAccessibility,
            storage: storage
        )

        let hostA = VaultHostRecord(
            hostId: "host-workstation",
            label: "Office PC",
            environmentId: "env-office",
            relayURL: URL(string: "https://relay-a.cobyte.test")!,
            routeToken: "cobyte-route-token-office-0123456789abcdef01",
            deviceToken: "dev-office",
            lastKnownLanURL: URL(string: "http://192.168.1.10:3773"),
            deviceAccess: "full",
            pairedAtMs: 1_700_000_000_000,
            lastConnectedAtMs: 1_700_000_100_000,
            session: makeSession(keyByte: 0x11)
        )
        let hostB = VaultHostRecord(
            hostId: "host-laptop",
            label: "MacBook Pro",
            environmentId: "env-mbp",
            relayURL: URL(string: "https://relay-b.cobyte.test")!,
            routeToken: "cobyte-route-token-laptop-0123456789abcdef02",
            deviceToken: "dev-mbp",
            lastKnownLanURL: nil,
            deviceAccess: "chat",
            pairedAtMs: 1_700_000_200_000,
            lastConnectedAtMs: nil,
            session: makeSession(keyByte: 0x22)
        )

        _ = try keychain.saveHost(hostA, makeActive: true)
        _ = try keychain.saveHost(hostB, makeActive: false)

        let listed = try keychain.listHosts()
        XCTAssertEqual(listed.map(\.hostId), ["host-workstation", "host-laptop"])
        XCTAssertEqual(try keychain.activeHostId(), "host-workstation")
        XCTAssertEqual(try keychain.loadActiveHost(), hostA)
        XCTAssertEqual(try keychain.loadCurrentSession()?.deviceId, hostA.session.deviceId)
        XCTAssertEqual(try keychain.loadConnectionMetadata()?.baseURL, hostA.relayURL)

        // Update metadata on secondary host without mutating E2EE keys.
        let updatedB = try XCTUnwrap(
            try keychain.updateHostMetadata(
                hostId: "host-laptop",
                label: "Travel MacBook",
                lastKnownLanURL: Optional<URL?>(URL(string: "http://10.0.0.9:3773")),
                deviceAccess: Optional<String?>("full"),
                lastConnectedAtMs: 1_700_000_500_000
            )
        )
        XCTAssertEqual(updatedB.label, "Travel MacBook")
        XCTAssertEqual(updatedB.lastKnownLanURL?.absoluteString, "http://10.0.0.9:3773")
        XCTAssertEqual(updatedB.deviceAccess, "full")

        // Switch active host to hostB -> legacy pointers automatically reflect hostB.
        let switched = try keychain.setActiveHost(hostId: "host-laptop")
        XCTAssertEqual(switched.hostId, "host-laptop")
        XCTAssertEqual(try keychain.activeHostId(), "host-laptop")
        XCTAssertEqual(try keychain.loadCurrentSession()?.deviceId, hostB.session.deviceId)
        XCTAssertEqual(try keychain.loadConnectionMetadata()?.baseURL, hostB.relayURL)

        // Deleting active hostB promotes hostA back to active.
        try keychain.deleteHost(hostId: "host-laptop")
        XCTAssertEqual(try keychain.listHosts().map(\.hostId), ["host-workstation"])
        XCTAssertEqual(try keychain.activeHostId(), "host-workstation")
        XCTAssertEqual(try keychain.loadCurrentSession()?.deviceId, hostA.session.deviceId)

        // Deleting last remaining host clears active state cleanly.
        try keychain.deleteHost(hostId: "host-workstation")
        XCTAssertTrue(try keychain.listHosts().isEmpty)
        XCTAssertNil(try keychain.activeHostId())
        XCTAssertNil(try keychain.loadCurrentSession())
        XCTAssertNil(try keychain.loadConnectionMetadata())
    }

    func testSeamlessLegacySessionMigrationIntoMultiHostVault() throws {
        let storage = VaultMemoryKeychainStorage()
        let keychain = SessionKeychain(service: "com.cobyte.ios.tests.migrate", storage: storage)

        // Write legacy single-host `session.current` + `session.current.connection`.
        let legacySession = makeSession(keyByte: 0x33)
        let legacyMetadata = RelayConnectionMetadata(
            baseURL: URL(string: "https://legacy-relay.cobyte.test")!,
            routeToken: "cobyte-legacy-route-token-0123456789abcdef",
            deviceToken: "legacy-dev",
            hostLabel: "Legacy Studio PC",
            environmentId: "env-legacy-studio"
        )
        try keychain.save(legacySession, inviteId: "legacy-invite", markAsCurrent: true)
        try keychain.saveConnectionMetadata(legacyMetadata)

        // First multi-host read automatically migrates legacy session without data loss.
        let hosts = try keychain.listHosts()
        XCTAssertEqual(hosts.count, 1)
        XCTAssertEqual(hosts.first?.hostId, "env-legacy-studio")
        XCTAssertEqual(hosts.first?.label, "Legacy Studio PC")
        XCTAssertEqual(hosts.first?.relayURL, legacyMetadata.baseURL)
        XCTAssertEqual(hosts.first?.deviceId, legacySession.deviceId)
        XCTAssertEqual(try keychain.activeHostId(), "env-legacy-studio")

        let loadedSession = try XCTUnwrap(try keychain.loadSession(forHostId: "env-legacy-studio"))
        XCTAssertEqual(loadedSession.deviceId, legacySession.deviceId)
        XCTAssertEqual(
            loadedSession.readKey.withUnsafeBytes { Data($0) },
            legacySession.readKey.withUnsafeBytes { Data($0) }
        )
    }

    func testMultiHostNSEDecryptsNotificationsFromAnyPairedPC() throws {
        let storage = VaultMemoryKeychainStorage()
        let keychain = SessionKeychain(
            service: "com.cobyte.ios.tests.nse",
            accessibility: SessionKeychain.lockScreenAccessibility,
            storage: storage
        )

        let sessionA = makeSession(deviceId: "11111111-1111-4111-8111-111111111111", keyByte: 0x41)
        let sessionB = makeSession(deviceId: "22222222-2222-4222-8222-222222222222", keyByte: 0x42)

        _ = try keychain.saveHost(
            VaultHostRecord(
                hostId: "pc-alpha",
                label: "PC Alpha",
                relayURL: URL(string: "https://alpha.cobyte.test")!,
                routeToken: "cobyte-route-token-alpha-0123456789abcdef",
                session: sessionA
            ),
            makeActive: true
        )
        _ = try keychain.saveHost(
            VaultHostRecord(
                hostId: "pc-beta",
                label: "PC Beta",
                relayURL: URL(string: "https://beta.cobyte.test")!,
                routeToken: "cobyte-route-token-beta-0123456789abcdef0",
                session: sessionB
            ),
            makeActive: false
        )

        // Encrypt a push notification originating from NON-active secondary host PC Beta.
        let detail = APNsPushDetail(
            eventType: .approvalRequest,
            threadId: "thr-beta-9",
            projectId: "proj-beta",
            requestId: "req-beta-1",
            summary: "PC Beta wants to run git push"
        )
        let ciphertext = try APNsPayloadDecryptor.encryptDetail(
            detail,
            using: sessionB.readKey,
            deviceId: sessionB.deviceId,
            eventId: "evt-beta-1"
        )

        // Case 1: Push payload includes explicit `hostId` hint.
        let userInfoWithHint: [AnyHashable: Any] = [
            "aps": [
                "alert": ["title": "Approval needed", "body": "Open CoByte to review."],
                "mutable-content": 1,
            ],
            "c": [
                "v": 1,
                "eventId": "evt-beta-1",
                "eventType": "approval_request",
                "d": ciphertext,
                "hostId": "pc-beta",
            ],
        ]
        let decryptedHint = APNsPayloadDecryptor.processNotification(
            userInfo: userInfoWithHint,
            keychain: keychain
        )
        XCTAssertTrue(decryptedHint.didDecrypt)
        XCTAssertEqual(decryptedHint.body, "PC Beta wants to run git push")
        XCTAssertEqual(decryptedHint.detail?.threadId, "thr-beta-9")

        // Case 2: Push payload omits `hostId` and `deviceId` -> fallback scan across all stored host sessions still decrypts!
        let userInfoNoHint: [AnyHashable: Any] = [
            "aps": [
                "alert": ["title": "Approval needed", "body": "Open CoByte to review."],
                "mutable-content": 1,
            ],
            "c": [
                "v": 1,
                "eventId": "evt-beta-1",
                "eventType": "approval_request",
                "d": ciphertext,
            ],
        ]
        let decryptedFallback = APNsPayloadDecryptor.processNotification(
            userInfo: userInfoNoHint,
            keychain: keychain
        )
        XCTAssertTrue(decryptedFallback.didDecrypt)
        XCTAssertEqual(decryptedFallback.body, "PC Beta wants to run git push")
        XCTAssertEqual(decryptedFallback.detail?.requestId, "req-beta-1")
    }
}
