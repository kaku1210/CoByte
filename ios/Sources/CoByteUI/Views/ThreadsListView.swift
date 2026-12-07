import CoByteCore
import Foundation
import SwiftUI

public struct ThreadSummary: Identifiable, Hashable, Sendable {
    public let id: String
    public let projectId: String
    public let title: String
    public let preview: String
    public let isRunning: Bool
    public let updatedAtMs: UInt64
    public let parentThreadId: String?
    public let rootThreadId: String?
    public let relationshipToParent: String?
    public let sideChat: Bool
    public let workflowStep: Bool
    public let archived: Bool
    public let isChild: Bool
    public let runtimeMode: String?
    public let model: RelayModelSummary?
    public let coordinator: RelayCoordinatorSummary?

    /// True for subagents, subtasks, sidechats, and workflow steps excluded from the top-level conversation list.
    public var isChildThread: Bool {
        isChild
            || sideChat
            || workflowStep
            || relationshipToParent == "subagent"
            || relationshipToParent == "subtask"
            || id.hasPrefix("thread:delegated-task:")
    }

    public var childKindLabel: String {
        if sideChat {
            return "Sidechat"
        }
        if workflowStep {
            return "Workflow"
        }
        if relationshipToParent == "subtask" {
            return "Subtask"
        }
        return "Subagent"
    }

    public init(
        id: String,
        projectId: String,
        title: String,
        preview: String = "",
        isRunning: Bool = false,
        updatedAtMs: UInt64 = 0,
        parentThreadId: String? = nil,
        rootThreadId: String? = nil,
        relationshipToParent: String? = nil,
        sideChat: Bool = false,
        workflowStep: Bool = false,
        archived: Bool = false,
        isChild: Bool = false,
        runtimeMode: String? = nil,
        model: RelayModelSummary? = nil,
        coordinator: RelayCoordinatorSummary? = nil
    ) {
        self.id = id
        self.projectId = projectId
        self.title = title
        self.preview = preview
        self.isRunning = isRunning
        self.updatedAtMs = updatedAtMs
        self.parentThreadId = parentThreadId
        self.rootThreadId = rootThreadId
        self.relationshipToParent = relationshipToParent
        self.sideChat = sideChat
        self.workflowStep = workflowStep
        self.archived = archived
        self.isChild = isChild
        self.runtimeMode = runtimeMode
        self.model = model
        self.coordinator = coordinator
    }

    public init(from item: RelayThreadItem) {
        let running = item.running ?? false
        let derivedPreview: String
        if let preview = item.preview, !preview.isEmpty {
            derivedPreview = preview
        } else if running {
            derivedPreview = "Running..."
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
            isRunning: running,
            updatedAtMs: item.updatedAtMs ?? 0,
            parentThreadId: item.parentThreadId,
            rootThreadId: item.rootThreadId,
            relationshipToParent: item.relationshipToParent,
            sideChat: item.sideChat ?? false,
            workflowStep: item.workflowStep ?? false,
            archived: item.archived ?? false,
            isChild: item.isChildThread,
            runtimeMode: item.runtimeMode,
            model: item.model,
            coordinator: item.coordinator
        )
    }

    public static func childThreads(of parentId: String, in allThreads: [ThreadSummary]) -> [ThreadSummary] {
        allThreads
            .filter { candidate in
                candidate.id != parentId
                    && candidate.isChildThread
                    && !candidate.archived
                    && (candidate.parentThreadId == parentId || candidate.rootThreadId == parentId)
            }
            .sorted { lhs, rhs in
                if lhs.isRunning != rhs.isRunning {
                    return lhs.isRunning && !rhs.isRunning
                }
                if lhs.updatedAtMs != rhs.updatedAtMs {
                    return lhs.updatedAtMs > rhs.updatedAtMs
                }
                return lhs.title.localizedCaseInsensitiveCompare(rhs.title) == .orderedAscending
            }
    }
}

public struct ThreadsListView: View {
    public let projectId: String?
    public let projectTitle: String
    public let threads: [ThreadSummary]
    public let connector: RelayClientConnector?
    public let hostLabel: String?
    public let relayEndpoint: String?
    public let onShellSynced: (([RelayAvailableModel], String?) -> Void)?
    public let onThreadsUpdated: (([ThreadSummary]) -> Void)?
    public let onUnpair: (() -> Void)?
    public let onSelectThread: (ThreadSummary) -> Void

    @Environment(\.scenePhase) private var scenePhase

    @State private var syncedThreads: [ThreadSummary] = []
    @State private var hasLoaded = false
    @State private var lastShellSequence: UInt64 = 0
    @State private var refreshNonce = 0
    @State private var isLoading = false
    @State private var isCreatingThread = false
    @State private var deviceAccess: String?
    @State private var errorMessage: String?
    @State private var isSettingsPresented = false
    @State private var isConfirmingUnpair = false

    public init(
        projectId: String? = nil,
        projectTitle: String = "Conversations",
        threads: [ThreadSummary] = [],
        connector: RelayClientConnector? = nil,
        hostLabel: String? = nil,
        relayEndpoint: String? = nil,
        onShellSynced: (([RelayAvailableModel], String?) -> Void)? = nil,
        onThreadsUpdated: (([ThreadSummary]) -> Void)? = nil,
        onUnpair: (() -> Void)? = nil,
        onSelectThread: @escaping (ThreadSummary) -> Void = { _ in }
    ) {
        self.projectId = projectId
        self.projectTitle = projectTitle
        self.threads = threads
        self.connector = connector
        self.hostLabel = hostLabel
        self.relayEndpoint = relayEndpoint
        self.onShellSynced = onShellSynced
        self.onThreadsUpdated = onThreadsUpdated
        self.onUnpair = onUnpair
        self.onSelectThread = onSelectThread
    }

    private var displayedThreads: [ThreadSummary] {
        let base = (connector != nil && hasLoaded) ? syncedThreads : threads
        let topLevel = base.filter { !$0.isChildThread && !$0.archived }
        return Self.sortNewestFirst(topLevel)
    }

    private var streamTaskKey: String {
        let connectorId = connector.map { String(describing: ObjectIdentifier($0)) } ?? "static"
        return "\(connectorId)::\(projectId ?? "all")::\(refreshNonce)"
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
                    Text("Loading conversations...")
                        .foregroundStyle(.secondary)
                }
                .padding(.vertical, 8)
            } else if displayedThreads.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text("No conversations yet.")
                        .foregroundStyle(.secondary)
                    if connector != nil {
                        Button("New Conversation") {
                            Task {
                                await createNewThread()
                            }
                        }
                        .buttonStyle(.borderedProminent)
                        .disabled(isCreatingThread)
                    }
                }
                .padding(.vertical, 8)
            } else {
                ForEach(displayedThreads) { thread in
                    Button {
                        onSelectThread(thread)
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 6) {
                                if thread.isRunning {
                                    Circle()
                                        .fill(Color.green)
                                        .frame(width: 8, height: 8)
                                }
                                Text(thread.title)
                                    .font(.headline)
                                    .lineLimit(1)
                                Spacer(minLength: 4)
                                if thread.updatedAtMs > 0 {
                                    Text(Self.formatRelativeTime(ms: thread.updatedAtMs))
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                            }
                            if !thread.preview.isEmpty {
                                Text(thread.preview)
                                    .font(.subheadline)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(2)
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
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                if connector != nil {
                    Button {
                        Task {
                            await createNewThread()
                        }
                    } label: {
                        if isCreatingThread {
                            ProgressView()
                        } else {
                            Image(systemName: "square.and.pencil")
                        }
                    }
                    .accessibilityLabel("New Conversation")
                    .disabled(isCreatingThread)
                }

                if onUnpair != nil {
                    Button {
                        isSettingsPresented = true
                    } label: {
                        Image(systemName: "gearshape")
                    }
                    .accessibilityLabel("Settings")
                }
            }
        }
        .sheet(isPresented: $isSettingsPresented) {
            settingsSheet
        }
        .refreshable {
            await refreshThreads(forceFull: true)
        }
        .onChange(of: scenePhase) { _, newPhase in
            if newPhase == .active {
                refreshNonce &+= 1
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: CoByteUINotifications.pushNotificationOpened)) { _ in
            refreshNonce &+= 1
        }
        .task(id: streamTaskKey) {
            await observeRelayThreads()
        }
    }

    @ViewBuilder
    private var settingsSheet: some View {
        NavigationStack {
            List {
                Section("Connection") {
                    if let hostLabel, !hostLabel.isEmpty {
                        LabeledContent("Host", value: hostLabel)
                    }
                    if let relayEndpoint, !relayEndpoint.isEmpty {
                        LabeledContent("Relay", value: relayEndpoint)
                    }
                    if let deviceAccess, !deviceAccess.isEmpty {
                        LabeledContent("Permission", value: Self.accessLabel(deviceAccess))
                    }
                }

                if let onUnpair {
                    Section {
                        Button("Disconnect & Unpair", role: .destructive) {
                            isConfirmingUnpair = true
                        }
                    } footer: {
                        Text("Disconnecting removes this device's saved encryption session and APNs push registration. You will need to pair again from CoByte desktop.")
                    }
                    .alert("Disconnect from Host?", isPresented: $isConfirmingUnpair) {
                        Button("Cancel", role: .cancel) {}
                        Button("Disconnect", role: .destructive) {
                            isSettingsPresented = false
                            onUnpair()
                        }
                    } message: {
                        Text("You will need to scan a new pairing code on your PC to reconnect.")
                    }
                }
            }
            .navigationTitle("Settings")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") {
                        isSettingsPresented = false
                    }
                }
            }
        }
    }

    @MainActor
    private func createNewThread() async {
        guard let connector, !isCreatingThread else { return }
        isCreatingThread = true
        errorMessage = nil
        defer { isCreatingThread = false }
        do {
            let reply = try await connector.createThread(projectId: projectId)
            let created = ThreadSummary(
                id: reply.threadId,
                projectId: reply.projectId ?? projectId ?? "",
                title: reply.title ?? "New thread",
                preview: "",
                isRunning: false,
                updatedAtMs: UInt64(Date().timeIntervalSince1970 * 1000),
                runtimeMode: reply.runtimeMode
            )
            syncedThreads = Self.mergeThreads(existing: syncedThreads, updates: [created], removedIds: [])
            onThreadsUpdated?(syncedThreads)
            hasLoaded = true
            onSelectThread(created)
        } catch {
            errorMessage = "Failed to create conversation: \(error.localizedDescription)"
        }
    }

    @MainActor
    private func observeRelayThreads() async {
        guard let connector else { return }
        var synced = await refreshThreads()
        if !synced, !Task.isCancelled, scenePhase == .active {
            try? await Task.sleep(nanoseconds: 600_000_000)
            if Task.isCancelled { return }
            synced = await refreshThreads()
        }
        guard synced, !Task.isCancelled else { return }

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
                    onThreadsUpdated?(syncedThreads)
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
    private func refreshThreads(forceFull: Bool = false) async -> Bool {
        guard let connector else { return false }
        isLoading = true
        defer { isLoading = false }
        do {
            let afterSeq: UInt64? = (!forceFull && lastShellSequence > 0) ? lastShellSequence : nil
            let snapshot = try await connector.fetchShellSnapshot(afterSequence: afterSeq)
            lastShellSequence = max(lastShellSequence, snapshot.seq)
            if let access = snapshot.deviceAccess {
                deviceAccess = access
            }
            if let models = snapshot.availableModels {
                onShellSynced?(models, snapshot.deviceAccess)
            } else if snapshot.deviceAccess != nil {
                onShellSynced?([], snapshot.deviceAccess)
            }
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
                onThreadsUpdated?(syncedThreads)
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

    private static func sortNewestFirst(_ items: [ThreadSummary]) -> [ThreadSummary] {
        items.enumerated()
            .sorted { lhs, rhs in
                if lhs.element.updatedAtMs != rhs.element.updatedAtMs {
                    return lhs.element.updatedAtMs > rhs.element.updatedAtMs
                }
                return lhs.offset < rhs.offset
            }
            .map(\.element)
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
        return sortNewestFirst(order.compactMap { byId[$0] })
    }

    private static func accessLabel(_ raw: String) -> String {
        switch raw {
        case "full":
            return "Full control"
        case "read":
            return "Read only"
        default:
            return "Supervised chat"
        }
    }

    private static func formatRelativeTime(ms: UInt64) -> String {
        let date = Date(timeIntervalSince1970: TimeInterval(ms) / 1000.0)
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = .abbreviated
        return formatter.localizedString(for: date, relativeTo: Date())
    }
}
