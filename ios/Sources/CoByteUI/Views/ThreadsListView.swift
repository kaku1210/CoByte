import CoByteCore
import CoBytePluginUI
import Combine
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
    public let pinned: Bool
    public let snoozed: Bool
    public let snoozedUntil: String?
    public let settled: Bool
    public let branch: String?
    public let worktreePath: String?
    public let pendingApprovalCount: Int
    public let interactionMode: String?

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
        coordinator: RelayCoordinatorSummary? = nil,
        pinned: Bool = false,
        snoozed: Bool = false,
        snoozedUntil: String? = nil,
        settled: Bool = false,
        branch: String? = nil,
        worktreePath: String? = nil,
        pendingApprovalCount: Int = 0,
        interactionMode: String? = nil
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
        self.pinned = pinned
        self.snoozed = snoozed
        self.snoozedUntil = snoozedUntil
        self.settled = settled
        self.branch = branch
        self.worktreePath = worktreePath
        self.pendingApprovalCount = pendingApprovalCount
        self.interactionMode = interactionMode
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
            coordinator: item.coordinator,
            pinned: item.pinned ?? false,
            snoozed: item.snoozed ?? false,
            snoozedUntil: item.snoozedUntil,
            settled: item.settled ?? false,
            branch: item.branch,
            worktreePath: item.worktreePath,
            pendingApprovalCount: item.pendingApprovalCount ?? 0,
            interactionMode: item.interactionMode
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
            interactionMode: interactionMode,
            model: model,
            coordinator: coordinator,
            pinned: pinned ? true : nil,
            snoozed: snoozed ? true : nil,
            snoozedUntil: snoozedUntil,
            settled: settled ? true : nil,
            branch: branch,
            worktreePath: worktreePath,
            pendingApprovalCount: pendingApprovalCount > 0 ? pendingApprovalCount : nil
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

private enum ThreadListFilter: String, CaseIterable, Identifiable {
    case active = "Active"
    case running = "Running"
    case attention = "Needs Review"
    case archived = "Archived"

    var id: String { rawValue }
}

public struct ThreadsListView: View {
    public let projectId: String?
    public let projectTitle: String
    public let threads: [ThreadSummary]
    public let connector: RelayClientConnector?
    public let connectionManager: AppConnectionManager?
    public let shellStore: CockpitShellStore?
    public let snapshotCache: LocalSnapshotCache
    public let cacheScope: String
    public let pushPreferences: PushNotificationPreferences
    public let hostLabel: String?
    public let relayEndpoint: String?
    public let onShellSynced: (([RelayAvailableModel], [RelayCoordinatorTemplateItem], String?) -> Void)?
    public let onThreadsUpdated: (([ThreadSummary]) -> Void)?
    public let onTogglePushNotifications: ((Bool) async -> PushToggleOutcome)?
    public let onUnpair: (() -> Void)?
    public let onOpenWorkbench: ((CoByteWorkbenchTab, String?, String?) -> Void)?
    public let onSelectThread: (ThreadSummary) -> Void

    @State private var standaloneThreads: [ThreadSummary] = []
    @State private var standaloneProjects: [ProjectSummary] = []
    @State private var standaloneModels: [RelayAvailableModel] = []
    @State private var standaloneTemplates: [RelayCoordinatorTemplateItem] = []
    @State private var standaloneDeviceAccess: String?
    @State private var standaloneHasLoaded = false
    @State private var standaloneIsLoading = false
    @State private var standaloneError: String?

    @State private var selectedProjectFilterId: String?
    @State private var activeFilter: ThreadListFilter = .active
    @State private var searchQuery = ""
    @State private var expandedParentIds: Set<String> = []
    @State private var isNewThreadSheetPresented = false
    @State private var isProjectsSheetPresented = false
    @State private var threadBeingRenamed: ThreadSummary?
    @State private var renameDraftText = ""
    @State private var threadPendingDeletion: ThreadSummary?
    @State private var actionNotice: String?
    @State private var shellRevision: UInt64 = 0

    public init(
        projectId: String? = nil,
        projectTitle: String = "Threads",
        threads: [ThreadSummary] = [],
        connector: RelayClientConnector? = nil,
        connectionManager: AppConnectionManager? = nil,
        shellStore: CockpitShellStore? = nil,
        snapshotCache: LocalSnapshotCache = .shared,
        cacheScope: String = "default",
        pushPreferences: PushNotificationPreferences = .shared,
        hostLabel: String? = nil,
        relayEndpoint: String? = nil,
        onShellSynced: (([RelayAvailableModel], [RelayCoordinatorTemplateItem], String?) -> Void)? = nil,
        onThreadsUpdated: (([ThreadSummary]) -> Void)? = nil,
        onTogglePushNotifications: ((Bool) async -> PushToggleOutcome)? = nil,
        onUnpair: (() -> Void)? = nil,
        onOpenWorkbench: ((CoByteWorkbenchTab, String?, String?) -> Void)? = nil,
        onSelectThread: @escaping (ThreadSummary) -> Void = { _ in }
    ) {
        self.projectId = projectId
        self.projectTitle = projectTitle
        self.threads = threads
        self.connector = connector
        self.connectionManager = connectionManager
        self.shellStore = shellStore
        self.snapshotCache = snapshotCache
        self.cacheScope = cacheScope
        self.pushPreferences = pushPreferences
        self.hostLabel = hostLabel
        self.relayEndpoint = relayEndpoint
        self.onShellSynced = onShellSynced
        self.onThreadsUpdated = onThreadsUpdated
        self.onTogglePushNotifications = onTogglePushNotifications
        self.onUnpair = onUnpair
        self.onOpenWorkbench = onOpenWorkbench
        self.onSelectThread = onSelectThread
        _selectedProjectFilterId = State(initialValue: projectId)
    }

    private var effectiveConnector: RelayClientConnector? {
        connectionManager?.connector ?? connector
    }

    private var effectiveProjects: [ProjectSummary] {
        if let shellStore {
            return shellStore.projects
        }
        return standaloneProjects
    }

    private var effectiveModels: [RelayAvailableModel] {
        shellStore?.availableModels ?? standaloneModels
    }

    private var effectiveDeviceAccess: String? {
        shellStore?.deviceAccess ?? standaloneDeviceAccess
    }

    private var allThreadPool: [ThreadSummary] {
        if let shellStore {
            return shellStore.hasLoaded ? shellStore.threads : threads
        }
        if effectiveConnector != nil && standaloneHasLoaded {
            return standaloneThreads
        }
        return threads
    }

    private var effectiveProjectFilter: String? {
        if let projectId, !projectId.isEmpty {
            return projectId
        }
        return shellStore?.activeProjectId ?? selectedProjectFilterId
    }

    private var filteredTopLevelThreads: [ThreadSummary] {
        let projectScope = effectiveProjectFilter
        let query = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        let filtered = allThreadPool.filter { thread in
            if thread.isChildThread {
                return false
            }
            if let projectScope, !projectScope.isEmpty, thread.projectId != projectScope {
                return false
            }
            switch activeFilter {
            case .active:
                if thread.archived { return false }
            case .running:
                if thread.archived || !thread.isRunning { return false }
            case .attention:
                if thread.archived || thread.pendingApprovalCount == 0 { return false }
            case .archived:
                if !thread.archived { return false }
            }
            if !query.isEmpty {
                let inTitle = thread.title.lowercased().contains(query)
                let inPreview = thread.preview.lowercased().contains(query)
                let inBranch = (thread.branch ?? "").lowercased().contains(query)
                if !inTitle && !inPreview && !inBranch {
                    return false
                }
            }
            return true
        }
        return CockpitShellStore.sortThreads(filtered)
    }

    private var pinnedThreads: [ThreadSummary] {
        activeFilter == .archived ? [] : filteredTopLevelThreads.filter(\.pinned)
    }

    private var regularThreads: [ThreadSummary] {
        activeFilter == .archived ? filteredTopLevelThreads : filteredTopLevelThreads.filter { !$0.pinned }
    }

    private var isCurrentlyLoading: Bool {
        shellStore?.isLoading ?? standaloneIsLoading
    }

    private var currentErrorMessage: String? {
        shellStore?.errorMessage ?? standaloneError
    }

    public var body: some View {
        let _ = shellRevision
        List {
            if let errorMsg = currentErrorMessage {
                Section {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(errorMsg)
                            .font(.footnote)
                            .foregroundStyle(.red)
                        Button("Retry") {
                            Task { await performRefresh(forceFull: true) }
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                    }
                    .padding(.vertical, 2)
                }
            }

            if let actionNotice {
                Section {
                    HStack {
                        Text(actionNotice)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        Spacer()
                        Button {
                            self.actionNotice = nil
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .foregroundStyle(.secondary)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            // Project filter pills & status chips
            Section {
                VStack(alignment: .leading, spacing: 10) {
                    if projectId == nil && !effectiveProjects.isEmpty {
                        projectPillsStrip
                    }
                    filterChipsStrip
                }
                .listRowInsets(EdgeInsets(top: 6, leading: 12, bottom: 6, trailing: 12))
                .listRowBackground(Color.clear)
            }

            if isCurrentlyLoading && filteredTopLevelThreads.isEmpty {
                HStack(spacing: 10) {
                    ProgressView()
                    Text("Syncing conversations...")
                        .foregroundStyle(.secondary)
                }
                .padding(.vertical, 12)
            } else if filteredTopLevelThreads.isEmpty {
                emptyStateView
            } else {
                if !pinnedThreads.isEmpty {
                    Section("Pinned") {
                        ForEach(pinnedThreads) { thread in
                            threadRowWithChildren(thread)
                        }
                    }
                }

                if !regularThreads.isEmpty {
                    Section(activeFilter == .archived ? "Archived" : (pinnedThreads.isEmpty ? "Conversations" : "Recent")) {
                        ForEach(regularThreads) { thread in
                            threadRowWithChildren(thread)
                        }
                    }
                }
            }
        }
        #if os(iOS)
        .listStyle(.insetGrouped)
        #endif
        .searchable(text: $searchQuery, prompt: "Search threads or branches")
        .navigationTitle(projectTitle)
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                if effectiveConnector != nil && effectiveDeviceAccess != "read" {
                    Button {
                        CoByteHaptics.selection()
                        isNewThreadSheetPresented = true
                    } label: {
                        Image(systemName: "square.and.pencil")
                    }
                    .accessibilityLabel("New Thread")
                }
            }
        }
        .refreshable {
            await performRefresh(forceFull: true)
        }
        .sheet(isPresented: $isNewThreadSheetPresented) {
            NewThreadSheetView(
                projects: effectiveProjects,
                defaultProjectId: effectiveProjectFilter,
                availableModels: effectiveModels,
                deviceAccess: effectiveDeviceAccess,
                connector: effectiveConnector,
                shellStore: shellStore,
                onThreadCreated: { created in
                    isNewThreadSheetPresented = false
                    if let shellStore {
                        shellStore.mergeThreadUpdates(
                            [created],
                            snapshotCache: snapshotCache,
                            scope: cacheScope
                        )
                    } else {
                        standaloneThreads = CockpitShellStore.mergeThreads(
                            existing: standaloneThreads,
                            updates: [created],
                            removedIds: []
                        )
                    }
                    onThreadsUpdated?(allThreadPool)
                    onSelectThread(created)
                },
                onCancel: {
                    isNewThreadSheetPresented = false
                }
            )
        }
        .sheet(isPresented: $isProjectsSheetPresented) {
            NavigationStack {
                ProjectsListView(
                    projects: effectiveProjects,
                    connector: effectiveConnector,
                    shellStore: shellStore,
                    onOpenWorkbench: { tab, proj, wtPath in
                        isProjectsSheetPresented = false
                        onOpenWorkbench?(tab, proj.id, wtPath)
                    },
                    onSelectProject: { project in
                        isProjectsSheetPresented = false
                        setActiveProjectFilter(project.id)
                    }
                )
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Done") { isProjectsSheetPresented = false }
                    }
                }
            }
        }
        .alert(
            "Rename Thread",
            isPresented: Binding(
                get: { threadBeingRenamed != nil },
                set: { if !$0 { threadBeingRenamed = nil } }
            ),
            presenting: threadBeingRenamed
        ) { target in
            TextField("Thread title", text: $renameDraftText)
            Button("Cancel", role: .cancel) {
                threadBeingRenamed = nil
            }
            Button("Save") {
                let nextTitle = renameDraftText.trimmingCharacters(in: .whitespacesAndNewlines)
                threadBeingRenamed = nil
                if !nextTitle.isEmpty {
                    Task { await runThreadAction(target, action: .rename, title: nextTitle) }
                }
            }
        } message: { _ in
            Text("Enter a new title for this conversation.")
        }
        .alert(
            "Delete Thread?",
            isPresented: Binding(
                get: { threadPendingDeletion != nil },
                set: { if !$0 { threadPendingDeletion = nil } }
            ),
            presenting: threadPendingDeletion
        ) { target in
            Button("Cancel", role: .cancel) {
                threadPendingDeletion = nil
            }
            Button("Delete", role: .destructive) {
                threadPendingDeletion = nil
                Task { await runThreadAction(target, action: .delete) }
            }
        } message: { target in
            Text("Permanently remove \"\(target.title)\" from the host?")
        }
        .onReceive(
            shellStore?.objectWillChange.eraseToAnyPublisher()
                ?? Empty<Void, Never>().eraseToAnyPublisher()
        ) { _ in
            shellRevision &+= 1
        }
        .task(id: cacheScope) {
            if shellStore == nil {
                await hydrateStandaloneAsync()
            } else if let shellStore, !shellStore.hasLoaded {
                await performRefresh(forceFull: false)
            }
        }
    }

    // MARK: - Subviews

    private var projectPillsStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                projectFilterChip(id: nil, title: "All Projects")
                ForEach(effectiveProjects) { project in
                    projectFilterChip(id: project.id, title: project.title)
                }
                Button {
                    CoByteHaptics.selection()
                    isProjectsSheetPresented = true
                } label: {
                    Label("Worktrees", systemImage: "folder.badge.gearshape")
                        .font(.caption.weight(.medium))
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(Capsule().fill(CoByteTheme.surfaceSecondary))
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func projectFilterChip(id: String?, title: String) -> some View {
        let isSelected = effectiveProjectFilter == id
        return Button {
            CoByteHaptics.selection()
            setActiveProjectFilter(id)
        } label: {
            Text(title)
                .font(.caption.weight(isSelected ? .semibold : .medium))
                .padding(.horizontal, 11)
                .padding(.vertical, 6)
                .background(
                    Capsule()
                        .fill(isSelected ? Color.accentColor : CoByteTheme.surfaceSecondary)
                )
                .foregroundStyle(isSelected ? Color.white : .primary)
        }
        .buttonStyle(.plain)
    }

    private var filterChipsStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(ThreadListFilter.allCases) { filter in
                    let isSelected = activeFilter == filter
                    Button {
                        CoByteHaptics.selection()
                        activeFilter = filter
                    } label: {
                        Text(filter.rawValue)
                            .font(.caption2.weight(isSelected ? .semibold : .medium))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(
                                Capsule()
                                    .fill(isSelected ? Color.primary.opacity(0.14) : Color.clear)
                            )
                            .overlay(
                                Capsule()
                                    .strokeBorder(
                                        isSelected ? Color.primary.opacity(0.28) : CoByteTheme.separator.opacity(0.6),
                                        lineWidth: 0.8
                                    )
                            )
                            .foregroundStyle(isSelected ? .primary : .secondary)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    private var emptyStateView: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(searchQuery.isEmpty ? "No conversations match this filter." : "No results for \"\(searchQuery)\".")
                .font(.subheadline)
                .foregroundStyle(.secondary)
            if effectiveConnector != nil && effectiveDeviceAccess != "read" {
                Button {
                    isNewThreadSheetPresented = true
                } label: {
                    Label("New Conversation", systemImage: "square.and.pencil")
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
            }
        }
        .padding(.vertical, 12)
    }

    @ViewBuilder
    private func threadRowWithChildren(_ thread: ThreadSummary) -> some View {
        let children = ThreadSummary.childThreads(of: thread.id, in: allThreadPool)
        let isExpanded = expandedParentIds.contains(thread.id)

        VStack(alignment: .leading, spacing: 6) {
            Button {
                CoByteHaptics.selection()
                onSelectThread(thread)
            } label: {
                threadRowContent(thread, childCount: children.count, hasRunningChild: children.contains(where: \.isRunning))
            }
            .buttonStyle(.plain)

            if !children.isEmpty {
                Button {
                    CoByteHaptics.selection()
                    withAnimation(.easeInOut(duration: 0.18)) {
                        if isExpanded {
                            expandedParentIds.remove(thread.id)
                        } else {
                            expandedParentIds.insert(thread.id)
                        }
                    }
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                            .font(.caption2.weight(.semibold))
                        Text("\(children.count) \(children.count == 1 ? "subagent" : "subagents")")
                            .font(.caption2.weight(.semibold))
                        if children.contains(where: \.isRunning) {
                            Circle()
                                .fill(Color.green)
                                .frame(width: 6, height: 6)
                        }
                        Spacer()
                    }
                    .foregroundStyle(Color.accentColor)
                    .padding(.vertical, 2)
                }
                .buttonStyle(.plain)

                if isExpanded {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(children) { child in
                            Button {
                                CoByteHaptics.selection()
                                onSelectThread(child)
                            } label: {
                                HStack(spacing: 8) {
                                    Rectangle()
                                        .fill(Color.accentColor.opacity(0.35))
                                        .frame(width: 2)
                                    if child.isRunning {
                                        Circle()
                                            .fill(Color.green)
                                            .frame(width: 6, height: 6)
                                    }
                                    VStack(alignment: .leading, spacing: 2) {
                                        HStack(spacing: 5) {
                                            Text(child.title)
                                                .font(.caption.weight(.semibold))
                                                .foregroundStyle(.primary)
                                                .lineLimit(1)
                                            Text(child.childKindLabel)
                                                .font(.caption2)
                                                .padding(.horizontal, 5)
                                                .padding(.vertical, 1)
                                                .background(Capsule().fill(CoByteTheme.surfaceSecondary))
                                                .foregroundStyle(.secondary)
                                        }
                                        if !child.preview.isEmpty {
                                            Text(child.preview)
                                                .font(.caption2)
                                                .foregroundStyle(.secondary)
                                                .lineLimit(1)
                                        }
                                    }
                                    Spacer(minLength: 4)
                                    Image(systemName: "chevron.right")
                                        .font(.caption2)
                                        .foregroundStyle(.tertiary)
                                }
                                .padding(.vertical, 3)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.leading, 8)
                }
            }
        }
        .padding(.vertical, 3)
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            if effectiveConnector != nil {
                Button {
                    Task { await runThreadAction(thread, action: thread.pinned ? .unpin : .pin) }
                } label: {
                    Label(thread.pinned ? "Unpin" : "Pin", systemImage: thread.pinned ? "pin.slash" : "pin.fill")
                }
                .tint(.orange)
            }
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            if effectiveConnector != nil {
                Button(role: .destructive) {
                    threadPendingDeletion = thread
                } label: {
                    Label("Delete", systemImage: "trash")
                }
                Button {
                    Task { await runThreadAction(thread, action: thread.archived ? .unarchive : .archive) }
                } label: {
                    Label(
                        thread.archived ? "Unarchive" : "Archive",
                        systemImage: thread.archived ? "tray.and.arrow.up" : "archivebox"
                    )
                }
                .tint(.indigo)
                Button {
                    Task { await runThreadAction(thread, action: thread.settled ? .unsettle : .settle) }
                } label: {
                    Label(
                        thread.settled ? "Reopen" : "Settle",
                        systemImage: thread.settled ? "arrow.uturn.backward" : "checkmark.circle"
                    )
                }
                .tint(.green)
            }
        }
        .contextMenu {
            if effectiveConnector != nil {
                Button {
                    Task { await runThreadAction(thread, action: thread.pinned ? .unpin : .pin) }
                } label: {
                    Label(thread.pinned ? "Unpin" : "Pin", systemImage: thread.pinned ? "pin.slash" : "pin")
                }

                Button {
                    renameDraftText = thread.title
                    threadBeingRenamed = thread
                } label: {
                    Label("Rename", systemImage: "pencil")
                }

                Menu {
                    if thread.snoozed {
                        Button("Unsnooze") {
                            Task { await runThreadAction(thread, action: .unsnooze) }
                        }
                    }
                    Button("1 Hour") {
                        Task { await runThreadAction(thread, action: .snooze, snoozedUntil: Self.isoDate(addingHours: 1)) }
                    }
                    Button("4 Hours") {
                        Task { await runThreadAction(thread, action: .snooze, snoozedUntil: Self.isoDate(addingHours: 4)) }
                    }
                    Button("Tomorrow 9:00 AM") {
                        Task { await runThreadAction(thread, action: .snooze, snoozedUntil: Self.isoTomorrowMorning()) }
                    }
                } label: {
                    Label("Snooze", systemImage: "clock.badge.checkmark")
                }

                Button {
                    Task { await runThreadAction(thread, action: thread.settled ? .unsettle : .settle) }
                } label: {
                    Label(thread.settled ? "Unsettle" : "Settle", systemImage: "checkmark.seal")
                }

                Button {
                    Task { await runThreadAction(thread, action: thread.archived ? .unarchive : .archive) }
                } label: {
                    Label(thread.archived ? "Unarchive" : "Archive", systemImage: "archivebox")
                }

                if thread.isRunning {
                    Button(role: .destructive) {
                        Task { await stopRunningThread(thread) }
                    } label: {
                        Label("Stop Run", systemImage: "stop.circle")
                    }
                }

                Divider()

                Button(role: .destructive) {
                    threadPendingDeletion = thread
                } label: {
                    Label("Delete Thread", systemImage: "trash")
                }
            }
        }
    }

    private func threadRowContent(
        _ thread: ThreadSummary,
        childCount: Int,
        hasRunningChild: Bool
    ) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 6) {
                if thread.isRunning || hasRunningChild {
                    Circle()
                        .fill(Color.green)
                        .frame(width: 8, height: 8)
                }
                if thread.pinned {
                    Image(systemName: "pin.fill")
                        .font(.caption2)
                        .foregroundStyle(.orange)
                }
                Text(thread.title)
                    .font(.headline)
                    .foregroundStyle(.primary)
                    .lineLimit(1)

                Spacer(minLength: 4)

                if thread.pendingApprovalCount > 0 {
                    Text("\(thread.pendingApprovalCount)")
                        .font(.caption2.weight(.bold).monospacedDigit())
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(Color.orange))
                        .foregroundStyle(.white)
                }

                if thread.updatedAtMs > 0 {
                    Text(CoByteDateFormatters.shared.relativeTime(fromMs: thread.updatedAtMs))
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

            HStack(spacing: 6) {
                if let branch = thread.branch, !branch.isEmpty {
                    Label(branch, systemImage: "arrow.triangle.branch")
                        .font(.caption2.monospaced())
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                if let collab = thread.collaborationBadgeLabel {
                    Text(collab)
                        .font(.caption2.weight(.medium))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .background(Capsule().fill(Color.accentColor.opacity(0.14)))
                        .foregroundStyle(Color.accentColor)
                }
                if thread.snoozed {
                    Label("Snoozed", systemImage: "moon.zzz.fill")
                        .font(.caption2)
                        .foregroundStyle(.purple)
                }
                if thread.settled {
                    Label("Settled", systemImage: "checkmark.circle.fill")
                        .font(.caption2)
                        .foregroundStyle(.green)
                }
                if childCount > 0 {
                    Spacer(minLength: 0)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    // MARK: - Actions

    private func setActiveProjectFilter(_ id: String?) {
        selectedProjectFilterId = id
        shellStore?.activeProjectId = id
    }

    @MainActor
    private func hydrateStandaloneAsync() async {
        guard effectiveConnector != nil else { return }
        if let cached = await snapshotCache.loadShellAsync(scope: cacheScope) {
            standaloneProjects = cached.projects.map(ProjectSummary.init(from:))
            standaloneThreads = cached.threads.map(ThreadSummary.init(from:))
            standaloneModels = cached.availableModels
            standaloneTemplates = cached.coordinatorTemplates
            standaloneDeviceAccess = cached.deviceAccess
            standaloneHasLoaded = true
        }
        await performRefresh(forceFull: false)
    }

    @MainActor
    private func performRefresh(forceFull: Bool) async {
        if let shellStore {
            let ok = await shellStore.refreshShell(
                connector: effectiveConnector,
                snapshotCache: snapshotCache,
                scope: cacheScope,
                forceFull: forceFull
            )
            if ok {
                onShellSynced?(shellStore.availableModels, shellStore.coordinatorTemplates, shellStore.deviceAccess)
                onThreadsUpdated?(shellStore.threads)
            }
            return
        }

        guard let connector = effectiveConnector else { return }
        if !standaloneHasLoaded {
            standaloneIsLoading = true
        }
        defer { standaloneIsLoading = false }
        do {
            let snapshot = try await connector.fetchShellSnapshot(afterSequence: nil, omitCatalog: false)
            if let rawProjects = snapshot.projects {
                standaloneProjects = rawProjects.map(ProjectSummary.init(from:))
            }
            if let rawThreads = snapshot.threads {
                standaloneThreads = CockpitShellStore.sortThreads(rawThreads.map(ThreadSummary.init(from:)))
            }
            if let models = snapshot.availableModels {
                standaloneModels = models
            }
            if let templates = snapshot.coordinatorTemplates {
                standaloneTemplates = templates
            }
            standaloneDeviceAccess = snapshot.deviceAccess
            standaloneHasLoaded = true
            standaloneError = nil
            onShellSynced?(standaloneModels, standaloneTemplates, standaloneDeviceAccess)
            onThreadsUpdated?(standaloneThreads)
        } catch {
            if !standaloneHasLoaded {
                standaloneError = error.localizedDescription
            }
        }
    }

    @MainActor
    private func runThreadAction(
        _ thread: ThreadSummary,
        action: RelayThreadManageAction,
        title: String? = nil,
        snoozedUntil: String? = nil
    ) async {
        guard let connector = effectiveConnector else { return }
        do {
            _ = try await connector.manageThread(
                threadId: thread.id,
                action: action,
                title: title,
                snoozedUntil: snoozedUntil
            )
            CoByteHaptics.success()
            if action == .delete {
                shellStore?.mergeThreadUpdates([], removedIds: [thread.id], snapshotCache: snapshotCache, scope: cacheScope)
                standaloneThreads.removeAll { $0.id == thread.id }
            }
            await performRefresh(forceFull: true)
        } catch {
            actionNotice = "Action failed: \(error.localizedDescription)"
            CoByteHaptics.rigidError()
        }
    }

    @MainActor
    private func stopRunningThread(_ thread: ThreadSummary) async {
        guard let connector = effectiveConnector else { return }
        do {
            _ = try await connector.stopThread(threadId: thread.id)
            CoByteHaptics.warning()
            await performRefresh(forceFull: true)
        } catch {
            actionNotice = "Failed to stop run: \(error.localizedDescription)"
            CoByteHaptics.rigidError()
        }
    }

    private static func isoDate(addingHours hours: Int) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        let date = Date().addingTimeInterval(TimeInterval(hours * 3600))
        return formatter.string(from: date)
    }

    private static func isoTomorrowMorning() -> String {
        let calendar = Calendar.current
        let tomorrow = calendar.date(byAdding: .day, value: 1, to: Date()) ?? Date().addingTimeInterval(86400)
        let morning = calendar.date(bySettingHour: 9, minute: 0, second: 0, of: tomorrow) ?? tomorrow
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.string(from: morning)
    }
}
