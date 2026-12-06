import CoByteCore
import Foundation
import SwiftUI

public struct ProjectSummary: Identifiable, Hashable, Sendable {
    public let id: String
    public let title: String
    public let subtitle: String

    public init(id: String, title: String, subtitle: String = "") {
        self.id = id
        self.title = title
        self.subtitle = subtitle
    }

    public init(from item: RelayProjectItem) {
        self.init(id: item.id, title: item.title, subtitle: item.subtitle ?? "")
    }
}

public struct ProjectsListView: View {
    public let projects: [ProjectSummary]
    public let connector: RelayClientConnector?
    public let onShellSynced: (([ProjectSummary], [ThreadSummary]) -> Void)?
    public let onUnpair: (() -> Void)?
    public let onSelectProject: (ProjectSummary) -> Void

    @State private var syncedProjects: [ProjectSummary] = []
    @State private var syncedThreads: [ThreadSummary] = []
    @State private var lastShellSequence: UInt64 = 0
    @State private var isLoading = false
    @State private var errorMessage: String?

    public init(
        projects: [ProjectSummary] = [],
        connector: RelayClientConnector? = nil,
        onShellSynced: (([ProjectSummary], [ThreadSummary]) -> Void)? = nil,
        onUnpair: (() -> Void)? = nil,
        onSelectProject: @escaping (ProjectSummary) -> Void = { _ in }
    ) {
        self.projects = projects
        self.connector = connector
        self.onShellSynced = onShellSynced
        self.onUnpair = onUnpair
        self.onSelectProject = onSelectProject
    }

    private var displayedProjects: [ProjectSummary] {
        connector != nil ? syncedProjects : projects
    }

    private var streamTaskKey: String {
        connector.map { String(describing: ObjectIdentifier($0)) } ?? "static"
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
                                await refreshShellSnapshot()
                            }
                        }
                        .buttonStyle(.bordered)
                    }
                    .padding(.vertical, 4)
                }
            }

            if isLoading && displayedProjects.isEmpty {
                HStack(spacing: 10) {
                    ProgressView()
                    Text("Loading projects from relay...")
                        .foregroundStyle(.secondary)
                }
                .padding(.vertical, 8)
            } else if displayedProjects.isEmpty {
                Text("No projects available on the paired host.")
                    .foregroundStyle(.secondary)
                    .padding(.vertical, 8)
            } else {
                ForEach(displayedProjects) { project in
                    Button {
                        onSelectProject(project)
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(project.title)
                                .font(.headline)
                            if !project.subtitle.isEmpty {
                                Text(project.subtitle)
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
        .navigationTitle("Projects")
        .toolbar {
            if let onUnpair {
                ToolbarItem(placement: .automatic) {
                    Button("Unpair", role: .destructive, action: onUnpair)
                }
            }
        }
        .refreshable {
            _ = await refreshShellSnapshot()
        }
        .task(id: streamTaskKey) {
            await observeRelayProjects()
        }
    }

    @MainActor
    private func observeRelayProjects() async {
        guard let connector else { return }
        guard await refreshShellSnapshot(), !Task.isCancelled else { return }

        let targetThreadId = syncedThreads.first(where: { $0.isRunning })?.id
            ?? syncedThreads.first?.id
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
                   payload.projects != nil || payload.threads != nil
                {
                    applyStreamPayload(payload)
                } else {
                    _ = await refreshShellSnapshot()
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
    private func refreshShellSnapshot() async -> Bool {
        guard let connector else { return false }
        isLoading = true
        defer { isLoading = false }
        do {
            let afterSeq: UInt64? = lastShellSequence > 0 ? lastShellSequence : nil
            let snapshot = try await connector.fetchShellSnapshot(afterSequence: afterSeq)
            applyShellSnapshot(snapshot)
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

    @MainActor
    private func applyShellSnapshot(_ snapshot: RelayShellSnapshotReply) {
        lastShellSequence = max(lastShellSequence, snapshot.seq)
        if snapshot.unchanged == true {
            return
        }
        if let rawProjects = snapshot.projects {
            syncedProjects = rawProjects.map(ProjectSummary.init(from:))
        }
        if let rawThreads = snapshot.threads {
            let mapped = rawThreads.map(ThreadSummary.init(from:))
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
        onShellSynced?(syncedProjects, syncedThreads)
    }

    @MainActor
    private func applyStreamPayload(_ payload: RelayStreamEventPayload) {
        lastShellSequence = max(lastShellSequence, payload.seq)
        if let rawProjects = payload.projects {
            syncedProjects = rawProjects.map(ProjectSummary.init(from:))
        }
        if let rawThreads = payload.threads {
            syncedThreads = Self.mergeThreads(
                existing: syncedThreads,
                updates: rawThreads.map(ThreadSummary.init(from:)),
                removedIds: payload.removedThreadIds ?? []
            )
        }
        onShellSynced?(syncedProjects, syncedThreads)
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
