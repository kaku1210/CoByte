import CryptoKit
import Foundation
import Security
import XCTest
@testable import CoByteCore

private final class InMemoryKeychainStorage: KeychainStorage, @unchecked Sendable {
    private struct Entry {
        let data: Data
        let accessible: String
    }

    private let lock = NSLock()
    private var entries: [String: Entry] = [:]

    func save(data: Data, service: String, account: String, accessible: String) throws {
        lock.lock()
        defer { lock.unlock() }
        entries[storageKey(service: service, account: account)] = Entry(
            data: data,
            accessible: accessible
        )
    }

    func load(service: String, account: String) throws -> Data? {
        lock.lock()
        defer { lock.unlock() }
        return entries[storageKey(service: service, account: account)]?.data
    }

    func delete(service: String, account: String) throws {
        lock.lock()
        defer { lock.unlock() }
        entries.removeValue(forKey: storageKey(service: service, account: account))
    }

    func accessibility(service: String, account: String) -> String? {
        lock.lock()
        defer { lock.unlock() }
        return entries[storageKey(service: service, account: account)]?.accessible
    }

    private func storageKey(service: String, account: String) -> String {
        "\(service)::\(account)"
    }
}

final class SessionKeychainTests: XCTestCase {
    private func makeSampleSession(deviceId: String = DeviceUUID().rawValue) -> RemoteSession {
        RemoteSession(
            deviceId: deviceId,
            signingKey: GoldenVector.signingKey,
            writeKey: SymmetricKey(size: .bits256),
            readKey: SymmetricKey(size: .bits256),
            identity: P256.Signing.PrivateKey()
        )
    }

    private func rawBytes(_ key: SymmetricKey) -> Data {
        key.withUnsafeBytes { Data($0) }
    }

    func testSaveLoadDeleteRoundTrip() throws {
        let storage = InMemoryKeychainStorage()
        let keychain = SessionKeychain(service: "com.cobyte.ios.tests.memory", storage: storage)
        let session = makeSampleSession()
        let inviteId = "invite-track1-demo"

        let accountKey = try keychain.save(session, inviteId: inviteId)
        XCTAssertEqual(accountKey, "session.\(inviteId).\(session.deviceId)")
        XCTAssertEqual(
            storage.accessibility(service: keychain.service, account: accountKey),
            kSecAttrAccessibleWhenUnlockedThisDeviceOnly as String
        )

        let loadedByIds = try XCTUnwrap(
            keychain.load(deviceId: session.deviceId, inviteId: inviteId)
        )
        XCTAssertEqual(loadedByIds.deviceId, session.deviceId)
        XCTAssertEqual(loadedByIds.signingKey, session.signingKey)
        XCTAssertEqual(rawBytes(loadedByIds.writeKey), rawBytes(session.writeKey))
        XCTAssertEqual(rawBytes(loadedByIds.readKey), rawBytes(session.readKey))
        XCTAssertEqual(
            loadedByIds.identity.rawRepresentation,
            session.identity.rawRepresentation
        )

        let current = try XCTUnwrap(keychain.loadCurrentSession())
        XCTAssertEqual(current.deviceId, session.deviceId)
        XCTAssertEqual(rawBytes(current.writeKey), rawBytes(session.writeKey))
        XCTAssertEqual(rawBytes(current.readKey), rawBytes(session.readKey))
        XCTAssertEqual(current.identity.rawRepresentation, session.identity.rawRepresentation)

        // Verify restored keys remain cryptographically usable with Envelope/PoP.
        let plaintext = Data("ping".utf8)
        let sealed = try Envelope.sealRequest(
            session: current,
            plaintext: plaintext,
            timestampMs: 1_760_000_000_000
        )
        let opened = try Envelope.openRequest(
            readKey: session.writeKey,
            identityPublicKey: session.identity.publicKey,
            request: sealed
        )
        XCTAssertEqual(opened, plaintext)

        try keychain.delete(deviceId: session.deviceId, inviteId: inviteId)
        XCTAssertNil(try keychain.load(deviceId: session.deviceId, inviteId: inviteId))
        XCTAssertNil(try keychain.loadCurrentSession())
    }

    func testMissingKeyReturnsNil() throws {
        let keychain = SessionKeychain(
            service: "com.cobyte.ios.tests.missing",
            storage: InMemoryKeychainStorage()
        )

        XCTAssertNil(try keychain.load(accountKey: "session.missing"))
        XCTAssertNil(try keychain.load(deviceId: "missing-device", inviteId: "missing-invite"))
        XCTAssertNil(try keychain.loadCurrentSession())
        XCTAssertNoThrow(try keychain.delete(accountKey: "session.missing"))
    }

    func testOverwriteReplacesExistingSession() throws {
        let storage = InMemoryKeychainStorage()
        let keychain = SessionKeychain(service: "com.cobyte.ios.tests.overwrite", storage: storage)
        let deviceId = DeviceUUID().rawValue
        let first = makeSampleSession(deviceId: deviceId)
        let second = makeSampleSession(deviceId: deviceId)

        let key = try keychain.save(first, inviteId: "inv-1")
        try keychain.save(second, accountKey: key)

        let loaded = try XCTUnwrap(keychain.load(accountKey: key))
        XCTAssertEqual(rawBytes(loaded.writeKey), rawBytes(second.writeKey))
        XCTAssertEqual(rawBytes(loaded.readKey), rawBytes(second.readKey))
        XCTAssertEqual(loaded.identity.rawRepresentation, second.identity.rawRepresentation)
    }

    func testInvalidAccountKeyThrows() {
        let keychain = SessionKeychain(
            service: "com.cobyte.ios.tests.invalid",
            storage: InMemoryKeychainStorage()
        )

        XCTAssertThrowsError(try SessionKeychain.accountKey(deviceId: "   ")) { error in
            XCTAssertEqual(error as? SessionKeychainError, .invalidAccountKey)
        }
        XCTAssertThrowsError(try keychain.load(accountKey: "")) { error in
            XCTAssertEqual(error as? SessionKeychainError, .invalidAccountKey)
        }
    }

    func testConnectionMetadataRoundTripAndDeleteCurrentSessionCleanup() throws {
        let storage = InMemoryKeychainStorage()
        let keychain = SessionKeychain(service: "com.cobyte.ios.tests.metadata", storage: storage)
        let session = makeSampleSession()
        let metadata = RelayConnectionMetadata(
            baseURL: URL(string: "https://relay.cobyte.test")!,
            routeToken: "cobyte-route-token-0123456789abcdef0123456789",
            hostLabel: "Dev Workstation",
            environmentId: "env-123"
        )

        try keychain.save(session, inviteId: "inv-meta")
        try keychain.saveConnectionMetadata(metadata)

        let loadedMetadata = try XCTUnwrap(keychain.loadConnectionMetadata())
        XCTAssertEqual(loadedMetadata, metadata)
        XCTAssertEqual(
            loadedMetadata.makeConfiguration().exchangeURL.absoluteString,
            "https://relay.cobyte.test/v1/remote/exchange"
        )

        try keychain.deleteCurrentSession()
        XCTAssertNil(try keychain.loadCurrentSession())
        XCTAssertNil(try keychain.loadConnectionMetadata())
    }

    func testSecurityFrameworkRoundTrip() throws {
        let uniqueService = "com.cobyte.ios.tests.security.\(UUID().uuidString)"
        let keychain = SessionKeychain(service: uniqueService)
        let session = makeSampleSession()
        let inviteId = "live-invite"

        defer {
            try? keychain.delete(deviceId: session.deviceId, inviteId: inviteId)
            try? keychain.deleteCurrentSession()
        }

        do {
            XCTAssertNil(try keychain.load(deviceId: session.deviceId, inviteId: inviteId))
            XCTAssertNil(try keychain.loadCurrentSession())

            try keychain.save(session, inviteId: inviteId)

            let loaded = try XCTUnwrap(keychain.load(deviceId: session.deviceId, inviteId: inviteId))
            XCTAssertEqual(loaded.deviceId, session.deviceId)
            XCTAssertEqual(loaded.signingKey, session.signingKey)
            XCTAssertEqual(rawBytes(loaded.writeKey), rawBytes(session.writeKey))
            XCTAssertEqual(rawBytes(loaded.readKey), rawBytes(session.readKey))
            XCTAssertEqual(loaded.identity.rawRepresentation, session.identity.rawRepresentation)

            let current = try XCTUnwrap(keychain.loadCurrentSession())
            XCTAssertEqual(current.deviceId, session.deviceId)

            try keychain.delete(deviceId: session.deviceId, inviteId: inviteId)
            XCTAssertNil(try keychain.load(deviceId: session.deviceId, inviteId: inviteId))
            XCTAssertNil(try keychain.loadCurrentSession())
        } catch SessionKeychainError.unhandledStatus(let status)
            where status == errSecMissingEntitlement || status == errSecInteractionNotAllowed
        {
            throw XCTSkip("OS Keychain unavailable in headless/unsigned environment (OSStatus \(status)).")
        }
    }
}
