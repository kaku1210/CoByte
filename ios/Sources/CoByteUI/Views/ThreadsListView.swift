import CoByteCore
import Foundation
import SwiftUI

public struct ThreadSummary: Identifiable, Hashable, Sendable {
    public let id: String
    public let projectId: String
    public let title: String
    public let preview: String
    public let isRunning: Bool

    public init(
        id: String,
        projectId: String,
        title: String,
        preview: String = "",
        isRunning: Bool = false
    ) {
        self.id = id
        self.projectId = projectId
        self.title = title
        self.preview = preview
        self.isRunning = isRunning
    }

    public init(from item: RelayThreadItem) {
        let running = item.running ?? false
        let derivedPreview: String
        if let preview = item.preview, !preview.isEmpty {
            derivedPreview = preview
        } else if running {
            derivedPreview = "Running"
        } else if let model = item.model?.model, !model.isEmpty {
            derivedPreview = model
        } else {
            derivedPreview = ""
        }
        self.init(
            id: item.id,
            projectId: item.projectId,
            title: item.title,
            preview: derivedPreview,
            isRunning: running
        )
    }
}

public struct ThreadsListView: View {
    public let projectId: String?
    public let projectTitle: String
    public let threads: [ThreadSummary]
    public let connector: RelayClientConnector?
    public let onSelectThread: (ThreadSummary) -> Void

    @State private var syncedThreads: [ThreadSummary] = []
    @State private var hasLoaded = false
    @State private var lastShellSequence: UInt64 = 0
    @State private var isLoading = false
    @State private var errorMessage: String?

    public init(
        projectId: String? = nil,
        projectTitle: String = "Threads",
        threads: [ThreadSummary] = [],
        connector: RelayClientConnector? = nil,
        onSelectThread: @escaping (ThreadSummary) -> Void = { _ in }
    ) {
        self.projectId = projectId
        self.projectTitle = projectTitle
        self.threads = threads
        self.connector = connector
        self.onSelectThread = onSelectThread
    }

    private var displayedThreads: [ThreadSummary] {
        if connector != nil && hasLoaded {
            return syncedThreads
        }
        return threads
    }

    private var streamTaskKey: String {
        let connectorId = connector.map { String(describing: ObjectIdentifier($0)) } ?? "static"
        return "\(connectorId)::\(projectId ?? "all")"
    }

    public var body: some View {
        List {
            if let errorMessage {
                Section {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(errorMessage)
                            .font(.footnote)
                            .foregroundStyle(.red)
                        Button("Retry") {
                            Task {
                                await refreshThreads()
                            }
                        }
                        .buttonStyle(.bordered)
                    }
                    .padding(.vertical, 4)
                }
            }

            if isLoading && displayedThreads.isEmpty {
                HStack(spacing: 10) {
                    ProgressView()
                    Text("Loading threads from relay...")
                        .foregroundStyle(.secondary)
                }
                .padding(.vertical, 8)
            } else if displayedThreads.isEmpty {
                Text("No threads in this project yet.")
                    .foregroundStyle(.secondary)
                    .padding(.vertical, 8)
            } else {
                ForEach(displayedThreads) { thread in
                    Button {
                        onSelectThread(thread)
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(thread.title)
                                .font(.headline)
                            if !thread.preview.isEmpty {
                                Text(thread.preview)
                                    .font(.subheadline)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.vertical, 4)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .navigationTitle(projectTitle)
        .refreshable {
            await refreshThreads()
        }
        .task(id: streamTaskKey) {
            await observeRelayThreads()
        }
    }

    @MainActor
    private func observeRelayThreads() async {
        guard let connector else { return }
        guard await refreshThreads(), !Task.isCancelled else { return }

        let targetThreadId = displayedThreads.first(where: { $0.isRunning })?.id
            ?? displayedThreads.first?.id
            ?? projectId
            ?? "shell"
        do {
            let stream = try await connector.streamThreadEvents(
                threadId: targetThreadId,
                afterSequence: lastShellSequence,
                reconnectOnCleanEOF: false
            )
            for try await event in stream {
                if Task.isCancelled { break }
                if let payload = try? JSONDecoder().decode(RelayStreamEventPayload.self, from: event.payload),
                   let rawThreads = payload.threads
                {
                    lastShellSequence = max(lastShellSequence, payload.seq)
                    let updates = filterThreads(rawThreads.map(ThreadSummary.init(from:)))
                    syncedThreads = Self.mergeThreads(
                        existing: syncedThreads,
                        updates: updates,
                        removedIds: payload.removedThreadIds ?? []
                    )
                    hasLoaded = true
                } else {
                    _ = await refreshThreads()
                }
            }
        } catch is CancellationError {
            return
        } catch RelayClientConnectorError.cancelled {
            return
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    @MainActor
    @discardableResult
    private func refreshThreads() async -> Bool {
        guard let connector else { return false }
        isLoading = true
        defer { isLoading = false }
        do {
            let afterSeq: UInt64? = lastShellSequence > 0 ? lastShellSequence : nil
            let snapshot = try await connector.fetchShellSnapshot(afterSequence: afterSeq)
            lastShellSequence = max(lastShellSequence, snapshot.seq)
            if snapshot.unchanged != true, let rawThreads = snapshot.threads {
                let mapped = filterThreads(rawThreads.map(ThreadSummary.init(from:)))
                if snapshot.delta == true {
                    syncedThreads = Self.mergeThreads(
                        existing: syncedThreads,
                        updates: mapped,
                        removedIds: snapshot.removedThreadIds ?? []
                    )
                } else {
                    syncedThreads = mapped
                }
            }
            hasLoaded = true
            errorMessage = nil
            return true
        } catch is CancellationError {
            return false
        } catch RelayClientConnectorError.cancelled {
            return false
        } catch {
            errorMessage = error.localizedDescription
            return false
        }
    }

    private func filterThreads(_ items: [ThreadSummary]) -> [ThreadSummary] {
        guard let projectId, !projectId.isEmpty else {
            return items
        }
        return items.filter { $0.projectId == projectId }
    }

    private static func mergeThreads(
        existing: [ThreadSummary],
        updates: [ThreadSummary],
        removedIds: [String]
    ) -> [ThreadSummary] {
        let removedSet = Set(removedIds)
        var byId: [String: ThreadSummary] = [:]
        var order: [String] = []
        for thread in existing where !removedSet.contains(thread.id) {
            byId[thread.id] = thread
            order.append(thread.id)
        }
        for thread in updates where !removedSet.contains(thread.id) {
            if byId[thread.id] == nil {
                order.append(thread.id)
            }
            byId[thread.id] = thread
        }
        return order.compactMap { byId[$0] }
    }
}
