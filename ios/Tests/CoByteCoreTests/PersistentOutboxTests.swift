import Foundation
import XCTest
@testable import CoByteCore

private final class OutboxMemoryKeychainStorage: KeychainStorage, @unchecked Sendable {
    private let lock = NSLock()
    private var entries: [String: Data] = [:]

    func save(data: Data, service: String, account: String, accessible: String) throws {
        lock.lock()
        defer { lock.unlock() }
        entries["\(service)::\(account)"] = data
    }

    func load(service: String, account: String) throws -> Data? {
        lock.lock()
        defer { lock.unlock() }
        return entries["\(service)::\(account)"]
    }

    func delete(service: String, account: String) throws {
        lock.lock()
        defer { lock.unlock() }
        entries.removeValue(forKey: "\(service)::\(account)")
    }
}

private actor ExecutedOrderRecorder {
    private(set) var commandIds: [String] = []

    func record(_ commandId: String) {
        commandIds.append(commandId)
    }
}

final class PersistentOutboxTests: XCTestCase {
    private func makeTempStoreURL() -> URL {
        FileManager.default.temporaryDirectory
            .appendingPathComponent("CoByteOutboxTests-\(UUID().uuidString)", isDirectory: true)
            .appendingPathComponent("outbox.enc", isDirectory: false)
    }

    func testEncryptedPersistenceSurvivesRestartAndReplaysIdempotentlyInFIFOOrder() async throws {
        let storeURL = makeTempStoreURL()
        defer { try? FileManager.default.removeItem(at: storeURL.deletingLastPathComponent()) }
        let keychainStorage = OutboxMemoryKeychainStorage()

        let cmd1 = "11111111-1111-4111-8111-111111111111"
        let cmd2 = "22222222-2222-4222-8222-222222222222"

        let writerOutbox = PersistentOutbox(
            storageURL: storeURL,
            keychainStorage: keychainStorage,
            appGroupIdentifier: nil
        )
        let first = try await writerOutbox.enqueue(
            hostId: "host-1",
            threadId: "thread-offline-1",
            op: "message.send",
            payload: ["text": .string("SUBWAY_SECRET_MESSAGE_ALPHA")],
            commandId: cmd1,
            createdAtMs: 1_000
        )
        let duplicate = try await writerOutbox.enqueue(
            hostId: "host-1",
            threadId: "thread-offline-1",
            op: "message.send",
            payload: ["text": .string("SUBWAY_SECRET_MESSAGE_ALPHA")],
            commandId: cmd1,
            createdAtMs: 1_001
        )
        XCTAssertEqual(first.commandId, duplicate.commandId)

        _ = try await writerOutbox.enqueue(
            hostId: "host-1",
            threadId: "thread-offline-1",
            op: "message.send",
            payload: ["text": .string("SUBWAY_SECRET_MESSAGE_BETA")],
            commandId: cmd2,
            createdAtMs: 2_000
        )

        // Verify disk file is AES-GCM encrypted (no plaintext message or threadId leakage).
        let rawDiskBytes = try Data(contentsOf: storeURL)
        XCTAssertEqual(rawDiskBytes.prefix(5), Data("CBOX1".utf8))
        let rawASCII = String(decoding: rawDiskBytes, as: UTF8.self)
        XCTAssertFalse(rawASCII.contains("SUBWAY_SECRET_MESSAGE_ALPHA"))
        XCTAssertFalse(rawASCII.contains("thread-offline-1"))

        // Simulate cold restart with a brand-new PersistentOutbox reading the same file & Keychain key.
        let restartedOutbox = PersistentOutbox(
            storageURL: storeURL,
            keychainStorage: keychainStorage,
            appGroupIdentifier: nil
        )
        let restoredItems = try await restartedOutbox.hydrate()
        XCTAssertEqual(restoredItems.map(\.commandId), [cmd1, cmd2])
        XCTAssertEqual(restoredItems.map(\.status), [.queued, .queued])
        XCTAssertEqual(restoredItems.first?.status.badgeSymbol, "🕒")

        // Drain FIFO order when back online.
        let recorder = ExecutedOrderRecorder()
        let summary = await restartedOutbox.drain(hostId: "host-1") { item in
            await recorder.record(item.commandId)
        }
        XCTAssertEqual(summary, PersistentOutboxDrainSummary(sentCount: 2, failedCount: 0, remainingQueuedCount: 0))
        let executed = await recorder.commandIds
        XCTAssertEqual(executed, [cmd1, cmd2])

        let threadItems = await restartedOutbox.items(forThreadId: "thread-offline-1", hostId: "host-1")
        XCTAssertEqual(threadItems.map(\.status), [.sent, .sent])
        XCTAssertEqual(threadItems.first?.status.badgeSymbol, "✓")
    }

    func testRetryableFailurePreservesFIFOWhileTerminalFailureAllowsManualRetryOrDiscard() async throws {
        let storeURL = makeTempStoreURL()
        defer { try? FileManager.default.removeItem(at: storeURL.deletingLastPathComponent()) }
        let keychainStorage = OutboxMemoryKeychainStorage()

        let outbox = PersistentOutbox(
            storageURL: storeURL,
            keychainStorage: keychainStorage,
            appGroupIdentifier: nil,
            maxRetries: 3
        )
        let retryCmd = "33333333-3333-4333-8333-333333333333"
        let blockedCmd = "44444444-4444-4444-8444-444444444444"

        _ = try await outbox.enqueue(
            hostId: "host-1",
            threadId: "thr-1",
            op: "message.send",
            payload: ["text": .string("first")],
            commandId: retryCmd
        )
        _ = try await outbox.enqueue(
            hostId: "host-1",
            threadId: "thr-1",
            op: "message.send",
            payload: ["text": .string("second")],
            commandId: blockedCmd
        )

        // Transient offline failure stops drain and keeps both queued in FIFO order.
        let transientSummary = await outbox.drain(hostId: "host-1") { _ in
            throw URLError(.notConnectedToInternet)
        }
        XCTAssertEqual(transientSummary.sentCount, 0)
        XCTAssertEqual(transientSummary.failedCount, 0)
        XCTAssertEqual(transientSummary.remainingQueuedCount, 2)

        // Terminal 403 forbidden marks first item failed and continues to second item.
        let terminalSummary = await outbox.drain(hostId: "host-1") { item in
            if item.commandId == retryCmd {
                throw RelayClientConnectorError.forbidden
            }
        }
        XCTAssertEqual(terminalSummary.sentCount, 1)
        XCTAssertEqual(terminalSummary.failedCount, 1)
        XCTAssertEqual(terminalSummary.remainingQueuedCount, 0)

        let afterTerminal = await outbox.items(forThreadId: "thr-1", hostId: "host-1")
        XCTAssertEqual(afterTerminal.first?.status.badgeSymbol, "⚠")

        // Manual retry resets failed item back to `.queued`, then succeeds.
        let retried = try await outbox.retry(commandId: retryCmd)
        XCTAssertTrue(retried)
        let retryDrain = await outbox.drain(hostId: "host-1") { _ in }
        XCTAssertEqual(retryDrain.sentCount, 1)

        // Discard removes item cleanly.
        let discarded = try await outbox.discard(commandId: blockedCmd)
        XCTAssertTrue(discarded)
        let remaining = await outbox.items(forThreadId: "thr-1", hostId: "host-1")
        XCTAssertEqual(remaining.map(\.commandId), [retryCmd])
    }

    func testRefusesPersistingSecretRespondToDisk() async throws {
        let storeURL = makeTempStoreURL()
        defer { try? FileManager.default.removeItem(at: storeURL.deletingLastPathComponent()) }
        let outbox = PersistentOutbox(
            storageURL: storeURL,
            keychainStorage: OutboxMemoryKeychainStorage(),
            appGroupIdentifier: nil
        )
        do {
            _ = try await outbox.enqueue(
                hostId: "host-1",
                threadId: "thr-1",
                op: "secret.respond",
                payload: ["values": .object(["apiKey": .string("sk-never-disk")])]
            )
            XCTFail("Expected secretOperationNotPersistable error")
        } catch let error as PersistentOutboxError {
            XCTAssertEqual(error, .secretOperationNotPersistable)
        }
    }
}
