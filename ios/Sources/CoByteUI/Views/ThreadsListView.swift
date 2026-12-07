import CoByteCore
import Foundation
import SwiftUI
#if os(iOS)
import UIKit
#endif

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

    public var collaborationBadgeLabel: String? {
        guard coordinator?.enabled == true else { return nil }
        switch coordinator?.strategy {
        case "background_split", "split_and_relay":
            return "Split"
        case "off":
            return nil
        default:
            return "Collab"
        }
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

    public func toRelayItem() -> RelayThreadItem {
        RelayThreadItem(
            id: id,
            projectId: projectId,
            title: title,
            running: isRunning,
            updatedAtMs: updatedAtMs,
            preview: preview.isEmpty ? nil : preview,
            parentThreadId: parentThreadId,
            rootThreadId: rootThreadId,
            relationshipToParent: relationshipToParent,
            sideChat: sideChat ? true : nil,
            workflowStep: workflowStep ? true : nil,
            archived: archived ? true : nil,
            isChild: isChildThread ? true : nil,
            runtimeMode: runtimeMode,
            model: model,
            coordinator: coordinator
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
    public let snapshotCache: LocalSnapshotCache
    public let cacheScope: String
    public let pushPreferences: PushNotificationPreferences
    public let hostLabel: String?
    public let relayEndpoint: String?
    public let onShellSynced: (([RelayAvailableModel], [RelayCoordinatorTemplateItem], String?) -> Void)?
    public let onThreadsUpdated: (([ThreadSummary]) -> Void)?
    public let onTogglePushNotifications: ((Bool) async -> PushToggleOutcome)?
    public let onUnpair: (() -> Void)?
    public let onSelectThread: (ThreadSummary) -> Void

    @Environment(\.scenePhase) private var scenePhase

    @State private var syncedThreads: [ThreadSummary]
    @State private var cachedProjects: [RelayProjectItem]
    @State private var cachedModels: [RelayAvailableModel]
    @State private var cachedTemplates: [RelayCoordinatorTemplateItem]
    @State private var cachedHostApprovals: [RelayHostApprovalItem]
    @State private var hasLoaded: Bool
    @State private var lastShellSequence: UInt64
    @State private var lastApprovalVersion: UInt64?
    @State private var refreshNonce = 0
    @State private var isLoading = false
    @State private var isCreatingThread = false
    @State private var deviceAccess: String?
    @State private var errorMessage: String?
    @State private var isSettingsPresented = false
    @State private var isConfirmingUnpair = false
    @State private var pushNotificationsEnabled: Bool
    @State private var isUpdatingPushSetting = false
    @State private var pushSystemPermissionDenied = false
    @State private var pushStatusNotice: String?
    @State private var cacheClearedNotice = false

    public init(
        projectId: String? = nil,
        projectTitle: String = "Conversations",
        threads: [ThreadSummary] = [],
        connector: RelayClientConnector? = nil,
        snapshotCache: LocalSnapshotCache = .shared,
        cacheScope: String = "default",
        pushPreferences: PushNotificationPreferences = .shared,
        hostLabel: String? = nil,
        relayEndpoint: String? = nil,
        onShellSynced: (([RelayAvailableModel], [RelayCoordinatorTemplateItem], String?) -> Void)? = nil,
        onThreadsUpdated: (([ThreadSummary]) -> Void)? = nil,
        onTogglePushNotifications: ((Bool) async -> PushToggleOutcome)? = nil,
        onUnpair: (() -> Void)? = nil,
        onSelectThread: @escaping (ThreadSummary) -> Void = { _ in }
    ) {
        self.projectId = projectId
        self.projectTitle = projectTitle
        self.threads = threads
        self.connector = connector
        self.snapshotCache = snapshotCache
        self.cacheScope = cacheScope
        self.pushPreferences = pushPreferences
        self.hostLabel = hostLabel
        self.relayEndpoint = relayEndpoint
        self.onShellSynced = onShellSynced
        self.onThreadsUpdated = onThreadsUpdated
        self.onTogglePushNotifications = onTogglePushNotifications
        self.onUnpair = onUnpair
        self.onSelectThread = onSelectThread

        let cached = connector != nil ? snapshotCache.loadShell(scope: cacheScope) : nil
        let initialAll = cached?.threads.map(ThreadSummary.init(from:)) ?? []
        let filteredInitial: [ThreadSummary]
        if let projectId, !projectId.isEmpty {
            filteredInitial = initialAll.filter { $0.projectId == projectId }
        } else {
            filteredInitial = initialAll
        }

        _syncedThreads = State(initialValue: filteredInitial)
        _cachedProjects = State(initialValue: cached?.projects ?? [])
        _cachedModels = State(initialValue: cached?.availableModels ?? [])
        _cachedTemplates = State(initialValue: cached?.coordinatorTemplates ?? [])
        _cachedHostApprovals = State(initialValue: cached?.hostApprovals ?? [])
        _hasLoaded = State(initialValue: cached != nil)
        _lastShellSequence = State(initialValue: cached?.seq ?? 0)
        _lastApprovalVersion = State(initialValue: cached?.approvalVersion)
        _deviceAccess = State(initialValue: cached?.deviceAccess)
        _pushNotificationsEnabled = State(initialValue: pushPreferences.isPushEnabled)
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
                                if let collabLabel = thread.collaborationBadgeLabel {
                                    Text(collabLabel)
                                        .font(.caption2)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 1)
                                        .background(
                                            Capsule()
                                                .fill(Color.accentColor.opacity(0.14))
                                        )
                                        .foregroundStyle(Color.accentColor)
                                }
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

                if onUnpair != nil || onTogglePushNotifications != nil {
                    Button {
                        pushNotificationsEnabled = pushPreferences.isPushEnabled
                        cacheClearedNotice = false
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
                pushNotificationsEnabled = pushPreferences.isPushEnabled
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
                Section {
                    Toggle(
                        isOn: Binding(
                            get: { pushNotificationsEnabled },
                            set: { nextValue in
                                handlePushToggleChanged(nextValue)
                            }
                        )
                    ) {
                        HStack(spacing: 8) {
                            Label("Push Notifications", systemImage: "bell.badge")
                            if isUpdatingPushSetting {
                                ProgressView()
                                    .controlSize(.small)
                            }
                        }
                    }
                    .disabled(isUpdatingPushSetting)

                    if pushSystemPermissionDenied {
                        VStack(alignment: .leading, spacing: 6) {
                            Text("Notifications are turned off for CoByte in iOS System Settings.")
                                .font(.footnote)
                                .foregroundStyle(.orange)
                            #if os(iOS)
                            Button("Open iOS Notification Settings") {
                                if let url = URL(string: UIApplication.openSettingsURLString) {
                                    UIApplication.shared.open(url)
                                }
                            }
                            .font(.footnote)
                            #endif
                        }
                        .padding(.vertical, 2)
                    } else if let pushStatusNotice, !pushStatusNotice.isEmpty {
                        Text(pushStatusNotice)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                } header: {
                    Text("Notifications")
                } footer: {
                    Text(
                        pushNotificationsEnabled
                            ? "Receive encrypted alerts when tasks complete or wait for your approval. Alerts for the conversation currently open on screen are muted automatically."
                            : "Push notifications are off. APNs delivery on your CoByte desktop host is revoked until you turn notifications back on."
                    )
                }

                Section {
                    Button {
                        snapshotCache.clear(scope: cacheScope)
                        cacheClearedNotice = true
                        Task {
                            await refreshThreads(forceFull: true)
                        }
                    } label: {
                        HStack {
                            Label("Clear Local Message Cache", systemImage: "arrow.triangle.2.circlepath")
                            Spacer()
                            if cacheClearedNotice {
                                Text("Cleared")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                } header: {
                    Text("Storage")
                } footer: {
                    Text("Conversations and recent messages are cached locally on this iPhone for instant opening.")
                }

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
                        Text("Disconnecting removes this device's saved encryption session, local message cache, and APNs push registration. You will need to pair again from CoByte desktop.")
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

    private func handlePushToggleChanged(_ nextEnabled: Bool) {
        guard !isUpdatingPushSetting else { return }
        pushNotificationsEnabled = nextEnabled
        pushSystemPermissionDenied = false
        pushStatusNotice = nil

        guard let onTogglePushNotifications else {
            pushPreferences.isPushEnabled = nextEnabled
            return
        }

        isUpdatingPushSetting = true
        Task { @MainActor in
            defer { isUpdatingPushSetting = false }
            let outcome = await onTogglePushNotifications(nextEnabled)
            switch outcome {
            case .updated(let enabled):
                pushNotificationsEnabled = enabled
                pushStatusNotice = enabled
                    ? "Push notifications enabled."
                    : "Push notifications turned off."
            case .systemPermissionDenied:
                pushNotificationsEnabled = false
                pushSystemPermissionDenied = true
            case .failed(let reason):
                pushNotificationsEnabled = pushPreferences.isPushEnabled
                pushStatusNotice = reason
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
            lastShellSequence = max(lastShellSequence, reply.seq)
            syncedThreads = Self.mergeThreads(existing: syncedThreads, updates: [created], removedIds: [])
            persistShellCache()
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
        if hasLoaded {
            onThreadsUpdated?(syncedThreads)
            if !cachedModels.isEmpty || !cachedTemplates.isEmpty || deviceAccess != nil {
                onShellSynced?(cachedModels, cachedTemplates, deviceAccess)
            }
        }

        var synced = await refreshThreads()
        if !synced, !Task.isCancelled, scenePhase == .active {
            try? await Task.sleep(nanoseconds: 600_000_000)
            if Task.isCancelled { return }
            synced = await refreshThreads()
        }
        guard (synced || hasLoaded), !Task.isCancelled else { return }

        var backoffNs: UInt64 = 600_000_000
        while !Task.isCancelled && scenePhase == .active {
            do {
                let stream = try await connector.streamThreadEvents(
                    threadId: "shell",
                    afterSequence: lastShellSequence,
                    watch: true,
                    reconnectOnCleanEOF: true
                )
                for try await event in stream {
                    if Task.isCancelled || scenePhase != .active { return }
                    backoffNs = 600_000_000
                    if let payload = try? JSONDecoder().decode(RelayStreamEventPayload.self, from: event.payload),
                       payload.threads != nil || payload.removedThreadIds != nil || payload.hostApprovals != nil
                    {
                        lastShellSequence = max(lastShellSequence, payload.seq)
                        if let av = payload.approvalVersion {
                            lastApprovalVersion = av
                        }
                        if let approvals = payload.hostApprovals {
                            cachedHostApprovals = approvals
                        }
                        if let rawThreads = payload.threads {
                            let updates = filterThreads(rawThreads.map(ThreadSummary.init(from:)))
                            syncedThreads = Self.mergeThreads(
                                existing: syncedThreads,
                                updates: updates,
                                removedIds: payload.removedThreadIds ?? []
                            )
                        } else if let removed = payload.removedThreadIds, !removed.isEmpty {
                            syncedThreads = Self.mergeThreads(
                                existing: syncedThreads,
                                updates: [],
                                removedIds: removed
                            )
                        }
                        hasLoaded = true
                        errorMessage = nil
                        persistShellCache()
                        onThreadsUpdated?(syncedThreads)
                    } else {
                        _ = await refreshThreads()
                    }
                }
            } catch is CancellationError {
                return
            } catch RelayClientConnectorError.cancelled {
                return
            } catch {
                if Task.isCancelled || scenePhase != .active {
                    return
                }
                if !hasLoaded {
                    errorMessage = error.localizedDescription
                }
            }

            if Task.isCancelled || scenePhase != .active { return }
            try? await Task.sleep(nanoseconds: backoffNs)
            backoffNs = min(5_000_000_000, backoffNs * 2)
            _ = await refreshThreads()
        }
    }

    @MainActor
    @discardableResult
    private func refreshThreads(forceFull: Bool = false) async -> Bool {
        guard let connector else { return false }
        if !hasLoaded {
            isLoading = true
        }
        defer { isLoading = false }
        do {
            let afterSeq: UInt64? = (!forceFull && lastShellSequence > 0) ? lastShellSequence : nil
            let omitCatalog = !forceFull && !cachedModels.isEmpty
            let snapshot = try await connector.fetchShellSnapshot(
                afterSequence: afterSeq,
                afterApprovalVersion: !forceFull ? lastApprovalVersion : nil,
                omitCatalog: omitCatalog
            )
            lastShellSequence = max(lastShellSequence, snapshot.seq)
            if let av = snapshot.approvalVersion {
                lastApprovalVersion = av
            }
            if let approvals = snapshot.hostApprovals {
                cachedHostApprovals = approvals
            }
            if let access = snapshot.deviceAccess {
                deviceAccess = access
            }
            if let projects = snapshot.projects, !projects.isEmpty {
                cachedProjects = projects
            }
            if let models = snapshot.availableModels, !models.isEmpty {
                cachedModels = models
            }
            if let templates = snapshot.coordinatorTemplates, !templates.isEmpty {
                cachedTemplates = templates
            }
            if !cachedModels.isEmpty || !cachedTemplates.isEmpty || snapshot.deviceAccess != nil {
                onShellSynced?(cachedModels, cachedTemplates, deviceAccess)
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
            persistShellCache()
            return true
        } catch is CancellationError {
            return false
        } catch RelayClientConnectorError.cancelled {
            return false
        } catch {
            if !hasLoaded {
                errorMessage = error.localizedDescription
            }
            return false
        }
    }

    @MainActor
    private func persistShellCache() {
        guard projectId == nil || projectId?.isEmpty == true else { return }
        let snapshot = CachedShellSnapshot(
            seq: lastShellSequence,
            approvalVersion: lastApprovalVersion,
            deviceAccess: deviceAccess,
            projects: cachedProjects,
            threads: syncedThreads.map { $0.toRelayItem() },
            availableModels: cachedModels,
            coordinatorTemplates: cachedTemplates,
            hostApprovals: cachedHostApprovals
        )
        snapshotCache.saveShell(snapshot, scope: cacheScope)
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
