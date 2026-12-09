import CryptoKit
import Foundation
import XCTest
@testable import CoByteCore

private final class HostIsolationKeychainStorage: KeychainStorage, @unchecked Sendable {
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

private final class HostIsolationNetworkMonitor: NetworkPathObserving, @unchecked Sendable {
    private let snapshot: NetworkPathSnapshot

    init(initial: NetworkPathSnapshot) {
        self.snapshot = initial
    }

    var currentSnapshot: NetworkPathSnapshot { snapshot }
    func start(onChange: @escaping @Sendable (NetworkPathSnapshot) -> Void) {}
    func stop() {}
}

private final class HostIsolationStubTransport: RelayTransport, @unchecked Sendable {
    func send(_ request: RelayHTTPRequest) async throws -> RelayHTTPResponse {
        RelayHTTPResponse(statusCode: 503, body: Data())
    }

    func openEventStream(
        _ request: RelayHTTPRequest,
        idleTimeout: TimeInterval
    ) async throws -> AsyncThrowingStream<Data, Swift.Error> {
        AsyncThrowingStream { $0.finish() }
    }
}

final class MediaCacheHostIsolationTests: XCTestCase {
    private let relayURL = URL(string: "https://relay.cobyte.test")!
    private let mib: Int64 = 1024 * 1024

    // MARK: - AC-5: Host Removal Cache Scope Isolation

    @MainActor
    func testAppConnectionManagerRemoveHostIsolatesMediaAndSnapshotCaches() async throws {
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

        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("CoByteHostIsolation-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let keychainStorage = HostIsolationKeychainStorage()
        let keychain = SessionKeychain(
            service: "com.cobyte.ios.tests.host-isolation",
            accessibility: SessionKeychain.lockScreenAccessibility,
            storage: keychainStorage
        )
        let hostA = VaultHostRecord(
            hostId: "host-a",
            label: "Host A",
            environmentId: "env-a",
            relayURL: relayURL,
            routeToken: "token-host-a-0123456789abcdef0123456789",
            session: session
        )
        let hostB = VaultHostRecord(
            hostId: "host-b",
            label: "Host B",
            environmentId: "env-b",
            relayURL: relayURL,
            routeToken: "token-host-b-0123456789abcdef0123456789",
            session: session
        )
        _ = try keychain.saveHost(hostA, makeActive: true)
        _ = try keychain.saveHost(hostB, makeActive: false)

        let suiteName = "eat.didyou.cobyte.tests.hostiso.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.removePersistentDomain(forName: suiteName)
        let prefs = MediaCachePreferences(defaults: defaults, appGroupIdentifier: nil)

        let snapshotCache = LocalSnapshotCache(rootDirectory: tempDir.appendingPathComponent("snaps"), debounceInterval: 0.02)
        let mediaCache = LocalMediaCache(rootDirectory: tempDir.appendingPathComponent("media"), preferences: prefs, manifestDebounceInterval: 0.02)
        let tracker = HotThreadTracker()
        let coordinator = MediaTransferCoordinator(
            cache: mediaCache,
            hotThreadTracker: tracker,
            snapshotCache: snapshotCache,
            preferences: prefs
        )
        let outbox = PersistentOutbox(
            storageURL: tempDir.appendingPathComponent("outbox.enc"),
            keychainStorage: keychainStorage,
            appGroupIdentifier: nil
        )
        let transport = HostIsolationStubTransport()
        let manager = AppConnectionManager(
            keychain: keychain,
            outbox: outbox,
            snapshotCache: snapshotCache,
            mediaCache: mediaCache,
            hotThreadTracker: tracker,
            mediaTransferCoordinator: coordinator,
            pathMonitor: HostIsolationNetworkMonitor(initial: NetworkPathSnapshot(isSatisfied: false, interfaceKind: .other)),
            transportFactory: { transport },
            lanDirectEnabled: false
        )
        defer { manager.shutdown() }

        let scopeA = "\(hostA.relayURL.absoluteString)::env-a"
        let scopeB = "\(hostB.relayURL.absoluteString)::env-b"
        XCTAssertNotEqual(scopeA, scopeB)

        let ctx = MediaEvictionContext(maxCacheBytes: 100 * mib)
        await snapshotCache.saveThreadAsync(CachedThreadSnapshot(threadId: "t-a", seq: 1), scope: scopeA)
        await snapshotCache.saveThreadAsync(CachedThreadSnapshot(threadId: "t-b", seq: 1), scope: scopeB)
        let storedA = await mediaCache.store(
            data: Data("host-a-media".utf8),
            scope: scopeA,
            attachmentId: "att-a",
            kind: .original,
            threadId: "t-a",
            fileName: "a.png",
            mimeType: "image/png",
            reason: .userInitiated,
            evictionContext: ctx
        )
        let storedB = await mediaCache.store(
            data: Data("host-b-media".utf8),
            scope: scopeB,
            attachmentId: "att-b",
            kind: .original,
            threadId: "t-b",
            fileName: "b.png",
            mimeType: "image/png",
            reason: .userInitiated,
            evictionContext: ctx
        )
        XCTAssertTrue(storedA && storedB)
        tracker.recordUserInteraction(scope: scopeA, threadId: "t-a")
        tracker.recordUserInteraction(scope: scopeB, threadId: "t-b")

        await manager.bootstrap()
        try await manager.removeHost(hostId: "host-a")

        let snapA = await snapshotCache.loadThreadAsync(threadId: "t-a", scope: scopeA)
        let snapB = await snapshotCache.loadThreadAsync(threadId: "t-b", scope: scopeB)
        let hasMediaA = await mediaCache.contains(scope: scopeA, attachmentId: "att-a", kind: .original)
        let hasMediaB = await mediaCache.contains(scope: scopeB, attachmentId: "att-b", kind: .original)
        XCTAssertNil(snapA)
        XCTAssertNotNil(snapB)
        XCTAssertFalse(hasMediaA)
        XCTAssertTrue(hasMediaB)
        XCTAssertTrue(tracker.hotThreadIds(scope: scopeA).isEmpty)
        XCTAssertEqual(tracker.hotThreadIds(scope: scopeB), ["t-b"])
    }
}
