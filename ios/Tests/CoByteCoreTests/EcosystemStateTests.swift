import Foundation
import XCTest
@testable import CoByteCore

final class EcosystemStateTests: XCTestCase {
    private var tempDirectoryURL: URL!

    override func setUpWithError() throws {
        try super.setUpWithError()
        let base = FileManager.default.temporaryDirectory
            .appendingPathComponent("CoByteEcosystemStateTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        tempDirectoryURL = base
    }

    override func tearDownWithError() throws {
        if let tempDirectoryURL, FileManager.default.fileExists(atPath: tempDirectoryURL.path) {
            try? FileManager.default.removeItem(at: tempDirectoryURL)
        }
        tempDirectoryURL = nil
        try super.tearDownWithError()
    }

    func testWidgetCockpitSnapshotAtomicRoundTripOverwriteAndClear() throws {
        let writer = WidgetSnapshotStore(
            baseDirectoryURL: tempDirectoryURL,
            reloadDebounceInterval: 0,
            onReloadTimelines: {}
        )
        let reader = WidgetSnapshotStore(
            baseDirectoryURL: tempDirectoryURL,
            reloadDebounceInterval: 0,
            onReloadTimelines: {}
        )

        XCTAssertNil(reader.read())

        let initial = WidgetCockpitSnapshot(
            hostLabel: "Office Workstation",
            transportMode: "LAN",
            latencyMs: 4,
            pendingDecisionCount: 2,
            runningThreadCount: 3,
            recentThreads: [
                WidgetThreadEntry(
                    id: "thread-alpha",
                    title: "Ship iOS Widget & Live Activity",
                    projectTitle: "CoByte",
                    isRunning: true,
                    hasPendingDecision: true,
                    updatedAtMs: 1_733_640_000_000
                ),
                WidgetThreadEntry(
                    id: "thread-beta",
                    title: "Refactor Relay Transport",
                    projectTitle: "CoByte",
                    isRunning: false,
                    hasPendingDecision: false,
                    updatedAtMs: 1_733_639_000_000
                ),
            ],
            updatedAtMs: 1_733_640_000_123
        )

        try writer.write(initial, triggerReload: false)
        XCTAssertTrue(FileManager.default.fileExists(atPath: writer.snapshotFileURL.path))
        XCTAssertEqual(writer.snapshotFileURL.lastPathComponent, WidgetSnapshotStore.snapshotFileName)
        XCTAssertEqual(reader.read(), initial)

        // Verify atomic overwrite with updated transport and zero pending decisions.
        let updated = WidgetCockpitSnapshot(
            hostLabel: "Office Workstation",
            transportMode: "Relay",
            latencyMs: 38,
            pendingDecisionCount: 0,
            runningThreadCount: 1,
            recentThreads: [
                WidgetThreadEntry(
                    id: "thread-alpha",
                    title: "Ship iOS Widget & Live Activity",
                    projectTitle: "CoByte",
                    isRunning: true,
                    hasPendingDecision: false,
                    updatedAtMs: 1_733_640_060_000
                ),
            ],
            updatedAtMs: 1_733_640_060_456
        )
        try writer.write(updated, triggerReload: false)
        XCTAssertEqual(reader.read(), updated)

        // Clear removes file cleanly.
        try writer.clear(triggerReload: false)
        XCTAssertNil(reader.read())
        XCTAssertFalse(FileManager.default.fileExists(atPath: writer.snapshotFileURL.path))
    }

    func testWidgetSnapshotStoreDebouncesRapidReloads() throws {
        final class CounterBox: @unchecked Sendable {
            private let lock = NSLock()
            private var _count = 0
            func increment() {
                lock.lock()
                _count += 1
                lock.unlock()
            }
            var value: Int {
                lock.lock()
                defer { lock.unlock() }
                return _count
            }
        }

        let reloads = CounterBox()
        let store = WidgetSnapshotStore(
            baseDirectoryURL: tempDirectoryURL,
            reloadDebounceInterval: 0.25,
            onReloadTimelines: {
                reloads.increment()
            }
        )

        for idx in 0..<5 {
            try store.write(
                WidgetCockpitSnapshot(
                    hostLabel: "Dev Box",
                    transportMode: "LAN",
                    latencyMs: idx + 1,
                    pendingDecisionCount: 0,
                    runningThreadCount: 1,
                    recentThreads: [],
                    updatedAtMs: UInt64(1_733_640_000_000 + idx)
                ),
                triggerReload: true
            )
        }

        // First write fires immediately; subsequent writes within 250ms coalesce into a single trailing reload.
        XCTAssertEqual(reloads.value, 1)

        let expectation = expectation(description: "Coalesced trailing timeline reload fires")
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.4) {
            expectation.fulfill()
        }
        wait(for: [expectation], timeout: 2.0)

        XCTAssertEqual(reloads.value, 2)
    }

    func testShareInboxQueueEnqueuePeekDequeueAndFileCleanup() throws {
        let queue = ShareInboxQueue(baseDirectoryURL: tempDirectoryURL)

        XCTAssertTrue(queue.peekAll().isEmpty)

        // Reject completely empty payloads.
        XCTAssertThrowsError(try queue.enqueue(text: "   ", urlString: nil, attachmentInputs: [])) { error in
            XCTAssertEqual(error as? ShareInboxQueueError, .emptyPayload)
        }

        let imageBytes = Data([0xFF, 0xD8, 0xFF, 0xE0, 0x01, 0x02, 0x03, 0x04])
        let logBytes = Data("ERROR: build failed at line 42\n".utf8)

        let first = try queue.enqueue(
            id: "share-payload-1",
            createdAtMs: 1_733_640_100_000,
            text: "Please inspect this crash screenshot and log.",
            urlString: "https://github.com/kaku1210/CoByte/issues/1",
            attachmentInputs: [
                ShareInboxAttachmentInput(fileName: "crash.jpg", mimeType: "image/jpeg", data: imageBytes),
                ShareInboxAttachmentInput(fileName: "../nested/build.log", mimeType: "text/plain", data: logBytes),
            ]
        )

        let second = try queue.enqueue(
            id: "share-payload-2",
            createdAtMs: 1_733_640_200_000,
            text: "Quick follow-up note",
            urlString: nil,
            attachmentInputs: []
        )

        XCTAssertEqual(first.attachments.count, 2)
        XCTAssertEqual(first.attachments[1].fileName, "build.log")

        let peeked = queue.peekAll()
        XCTAssertEqual(peeked, [first, second])

        // Verify staged attachment bytes round-trip cleanly from disk.
        XCTAssertEqual(try queue.readAttachmentData(for: first.attachments[0]), imageBytes)
        XCTAssertEqual(try queue.readAttachmentData(for: first.attachments[1]), logBytes)

        let firstFileURL = try XCTUnwrap(queue.resolveFileURL(for: first.attachments[0]))
        XCTAssertTrue(FileManager.default.fileExists(atPath: firstFileURL.path))

        // Verify path traversal is strictly rejected.
        let malicious = SharedInboxFile(
            fileName: "passwd",
            mimeType: "text/plain",
            relativePath: "../../etc/passwd"
        )
        XCTAssertNil(queue.resolveFileURL(for: malicious))
        XCTAssertThrowsError(try queue.readAttachmentData(for: malicious))

        // Marking first payload consumed removes it from manifest and deletes its staged files & directory.
        try queue.markConsumed(ids: [first.id])
        XCTAssertFalse(FileManager.default.fileExists(atPath: firstFileURL.path))
        let payloadDir = queue.inboxDirectoryURL.appendingPathComponent(first.id, isDirectory: true)
        XCTAssertFalse(FileManager.default.fileExists(atPath: payloadDir.path))
        XCTAssertEqual(queue.peekAll(), [second])

        // Dequeue remaining payload with cleanup leaves manifest empty.
        let dequeued = try queue.dequeueAll(cleanupFiles: true)
        XCTAssertEqual(dequeued, [second])
        XCTAssertTrue(queue.peekAll().isEmpty)
    }

    func testShareInboxPayloadFormattedPromptTextAvoidsDuplicateURL() {
        let combined = SharedInboxPayload(
            id: "p1",
            text: "Review this PR",
            urlString: "https://example.com/pr/12"
        )
        XCTAssertEqual(combined.formattedPromptText, "Review this PR\nhttps://example.com/pr/12")

        let alreadyContainsURL = SharedInboxPayload(
            id: "p2",
            text: "Check https://example.com/pr/12 please",
            urlString: "https://example.com/pr/12"
        )
        XCTAssertEqual(alreadyContainsURL.formattedPromptText, "Check https://example.com/pr/12 please")

        let urlOnly = SharedInboxPayload(
            id: "p3",
            text: nil,
            urlString: "https://example.com/docs"
        )
        XCTAssertEqual(urlOnly.formattedPromptText, "https://example.com/docs")
    }

    @MainActor
    func testLiveActivityAttributesCodableAndControllerLifecycle() async throws {
        let attributes = CoByteRunActivityAttributes(
            threadId: "thread-live-1",
            hostLabel: "Studio Mac",
            projectTitle: "CoByte"
        )
        let state = CoByteRunActivityAttributes.ContentState(
            threadTitle: "Implement Phase 4A",
            phase: CoByteRunActivityPhase.waitingDecision.rawValue,
            statusLine: "Action required: 1 pending decision",
            completedSteps: 2,
            totalSteps: 5,
            pendingDecisions: 1,
            transportBadge: "LAN"
        )

        let encodedState = try JSONEncoder().encode(state)
        let decodedState = try JSONDecoder().decode(
            CoByteRunActivityAttributes.ContentState.self,
            from: encodedState
        )
        XCTAssertEqual(decodedState, state)

        let controller = CoByteLiveActivityController(minUpdateInterval: 0.5)
        await controller.syncActivity(attributes: attributes, state: state)
        #if !(canImport(ActivityKit) && os(iOS))
        XCTAssertEqual(controller.activeThreadId, "thread-live-1")
        XCTAssertEqual(controller.lastContentState, state)
        #endif

        let doneState = CoByteRunActivityAttributes.ContentState(
            threadTitle: "Implement Phase 4A",
            phase: CoByteRunActivityPhase.completed.rawValue,
            statusLine: "Run completed",
            completedSteps: 5,
            totalSteps: 5,
            pendingDecisions: 0,
            transportBadge: "LAN"
        )
        await controller.endActivity(
            threadId: "thread-live-1",
            finalState: doneState,
            dismissalPolicy: .immediate
        )
        XCTAssertNil(controller.activeThreadId)
    }
}
