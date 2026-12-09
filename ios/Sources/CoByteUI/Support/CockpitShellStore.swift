import CoByteCore
import CoBytePluginUI
import Combine
import Foundation

/// Persists non-secret per-thread composer drafts in memory and `UserDefaults` so switching tabs,
/// inspecting the Workbench Sheet, or locking the phone never loses typed prompts.
@MainActor
public final class ComposerDraftStore: ObservableObject {
    private static let storagePrefix = "cobyte.cockpit.draft.v1."

    @Published private var drafts: [String: String] = [:]
    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    public func draft(for threadId: String) -> String {
        guard !threadId.isEmpty else { return "" }
        if let cached = drafts[threadId] {
            return cached
        }
        let persisted = defaults.string(forKey: Self.storagePrefix + threadId) ?? ""
        drafts[threadId] = persisted
        return persisted
    }

    public func setDraft(_ text: String, for threadId: String) {
        guard !threadId.isEmpty else { return }
        if drafts[threadId] == text {
            return
        }
        drafts[threadId] = text
        if text.isEmpty {
            defaults.removeObject(forKey: Self.storagePrefix + threadId)
        } else {
            defaults.set(text, forKey: Self.storagePrefix + threadId)
        }
    }

    public func appendSnippet(_ snippet: String, to threadId: String) {
        guard !threadId.isEmpty, !snippet.isEmpty else { return }
        let current = draft(for: threadId)
        let separator = (current.isEmpty || current.hasSuffix(" ") || current.hasSuffix("\n")) ? "" : " "
        setDraft(current + separator + snippet, for: threadId)
    }

    public func clearDraft(for threadId: String) {
        setDraft("", for: threadId)
    }
}

/// Centralized shell state store backed by `AppConnectionManager` and asynchronous `LocalSnapshotCache`.
/// Consumes the single active SSE stream from `AppConnectionManager` so stacked views never spawn
/// competing HTTP/2 streams.
@MainActor
public final class CockpitShellStore: ObservableObject {
    @Published public var projects: [ProjectSummary] = []
    @Published public var threads: [ThreadSummary] = []
    @Published public var availableModels: [RelayAvailableModel] = []
    @Published public var coordinatorTemplates: [RelayCoordinatorTemplateItem] = []
    @Published public var hostApprovals: [RelayHostApprovalItem] = []
    @Published public var deviceAccess: String?
    @Published public var activeProjectId: String?
    @Published public var projectDetailsById: [String: RelayProjectDetailReply] = [:]
    @Published public var selectedBranchByProject: [String: String] = [:]
    @Published public var selectedWorktreeByProject: [String: String] = [:]
    @Published public var isLoading = false
    @Published public var hasLoaded = false
    @Published public var errorMessage: LocalizedBannerMessage?

    public private(set) var lastShellSequence: UInt64 = 0
    public private(set) var lastApprovalVersion: UInt64?

    private var eventStreamTask: Task<Void, Never>?
    private var observedScope: String?
    private weak var observedConnectionManager: AppConnectionManager?

    public init() {}

    deinit {
        eventStreamTask?.cancel()
    }

    // MARK: - Derived Selectors

    public var activeProject: ProjectSummary? {
        guard let activeProjectId else { return nil }
        return projects.first(where: { $0.id == activeProjectId })
    }

    public var pendingHostApprovals: [RelayHostApprovalItem] {
        hostApprovals.filter { $0.status == "pending" }
    }

    public var runningThreads: [ThreadSummary] {
        threads.filter { $0.isRunning && !$0.archived }
    }

    public var totalPendingAttentionCount: Int {
        let threadApprovalCount = threads.reduce(0) { $0 + $1.pendingApprovalCount }
        return threadApprovalCount + pendingHostApprovals.count
    }

    public var activeBadgeTaskCount: Int {
        runningThreads.count + totalPendingAttentionCount
    }

    public func activeBranch(for projectId: String?) -> String? {
        guard let projectId, !projectId.isEmpty else { return nil }
        if let selected = selectedBranchByProject[projectId], !selected.isEmpty {
            return selected
        }
        return projectDetailsById[projectId]?.currentBranch
    }

    public func activeWorktreePath(for projectId: String?) -> String? {
        guard let projectId, !projectId.isEmpty else { return nil }
        if let selected = selectedWorktreeByProject[projectId], !selected.isEmpty {
            return selected
        }
        return projectDetailsById[projectId]?.workspaceRoot
    }

    public func thread(for id: String) -> ThreadSummary? {
        threads.first(where: { $0.id == id })
    }

    public func parentThread(for child: ThreadSummary) -> ThreadSummary? {
        if let parentId = child.parentThreadId, let direct = thread(for: parentId) {
            return direct
        }
        if let rootId = child.rootThreadId, rootId != child.id, let root = thread(for: rootId) {
            return root
        }
        return nil
    }

    public func quickCommands(for projectId: String?) -> [CoByteQuickCommandItem] {
        guard let projectId, let scripts = projectDetailsById[projectId]?.scripts else {
            return []
        }
        return scripts.map { script in
            CoByteQuickCommandItem(
                id: script.id,
                name: script.name,
                command: script.command,
                icon: script.icon
            )
        }
    }

    // MARK: - Asynchronous Hydration & Single-Stream Subscription

    /// Hydrates cached shell state off the main thread (`LocalSnapshotCache.loadShellAsync`)
    /// without ever blocking app startup or SwiftUI `body`.
    public func hydrateFromCacheAsync(
        snapshotCache: LocalSnapshotCache,
        scope: String
    ) async {
        if observedScope != scope {
            observedScope = scope
            resetStateForHostSwitch()
        }
        if let cached = await snapshotCache.loadShellAsync(scope: scope) {
            applyCachedShell(cached)
        }
    }

    /// Subscribes to `AppConnectionManager`'s single active SSE event fan-out for shell updates.
    public func startObservingEvents(
        connectionManager: AppConnectionManager,
        fallbackConnector: RelayClientConnector?,
        snapshotCache: LocalSnapshotCache,
        scope: String
    ) {
        observedConnectionManager = connectionManager
        observedScope = scope
        eventStreamTask?.cancel()
        eventStreamTask = Task { @MainActor [weak self] in
            let stream = connectionManager.subscribeEvents()
            for await event in stream {
                guard let self, !Task.isCancelled else { return }
                guard event.threadId == "shell" else { continue }
                if let payload = event.decodedPayload(),
                   payload.threads != nil
                       || payload.projects != nil
                       || payload.removedThreadIds != nil
                       || payload.hostApprovals != nil
                {
                    self.applyStreamPayload(
                        payload,
                        scope: scope,
                        connector: connectionManager.connector ?? fallbackConnector
                    )
                    await self.persistShellAsync(snapshotCache: snapshotCache, scope: scope)
                } else {
                    await self.refreshShell(
                        connector: connectionManager.connector ?? fallbackConnector,
                        snapshotCache: snapshotCache,
                        scope: scope,
                        forceFull: false
                    )
                }
            }
        }
    }

    public func stopObservingEvents() {
        eventStreamTask?.cancel()
        eventStreamTask = nil
    }

    public func resetStateForHostSwitch() {
        projects = []
        threads = []
        availableModels = []
        coordinatorTemplates = []
        hostApprovals = []
        deviceAccess = nil
        activeProjectId = nil
        projectDetailsById = [:]
        selectedBranchByProject = [:]
        selectedWorktreeByProject = [:]
        lastShellSequence = 0
        lastApprovalVersion = nil
        hasLoaded = false
        errorMessage = nil
    }

    // MARK: - Remote Operations

    @discardableResult
    public func refreshShell(
        connector: RelayClientConnector?,
        snapshotCache: LocalSnapshotCache,
        scope: String,
        forceFull: Bool = false
    ) async -> Bool {
        guard let connector else { return false }
        if !hasLoaded {
            isLoading = true
        }
        defer { isLoading = false }

        do {
            let afterSeq: UInt64? = (!forceFull && lastShellSequence > 0) ? lastShellSequence : nil
            let omitCatalog = !forceFull && !availableModels.isEmpty
            let snapshot = try await connector.fetchShellSnapshot(
                afterSequence: afterSeq,
                afterApprovalVersion: !forceFull ? lastApprovalVersion : nil,
                omitCatalog: omitCatalog
            )
            applyShellReply(snapshot, scope: scope, connector: connector)
            errorMessage = nil
            await persistShellAsync(snapshotCache: snapshotCache, scope: scope)
            return true
        } catch is CancellationError {
            return false
        } catch RelayClientConnectorError.cancelled {
            return false
        } catch {
            if !hasLoaded {
                errorMessage = LocalizedBannerMessage(error: error)
            }
            return false
        }
    }

    @discardableResult
    public func loadProjectDetail(
        projectId: String,
        connector: RelayClientConnector?
    ) async -> RelayProjectDetailReply? {
        guard let connector, !projectId.isEmpty else { return projectDetailsById[projectId] }
        do {
            let detail = try await connector.fetchProjectDetail(projectId: projectId)
            projectDetailsById[projectId] = detail
            if selectedBranchByProject[projectId] == nil, let branch = detail.currentBranch {
                selectedBranchByProject[projectId] = branch
            }
            if selectedWorktreeByProject[projectId] == nil, let root = detail.workspaceRoot {
                selectedWorktreeByProject[projectId] = root
            }
            return detail
        } catch {
            return projectDetailsById[projectId]
        }
    }

    public func mergeThreadUpdates(
        _ updates: [ThreadSummary],
        removedIds: [String] = [],
        snapshotCache: LocalSnapshotCache? = nil,
        scope: String? = nil
    ) {
        threads = Self.mergeThreads(existing: threads, updates: updates, removedIds: removedIds)
        if let snapshotCache, let scope {
            Task { @MainActor in
                await persistShellAsync(snapshotCache: snapshotCache, scope: scope)
            }
        }
    }

    public func mergeCatalog(
        models: [RelayAvailableModel],
        templates: [RelayCoordinatorTemplateItem]
    ) {
        if !models.isEmpty {
            availableModels = models
        }
        if !templates.isEmpty {
            coordinatorTemplates = templates
        }
    }

    public func removeHostApprovalLocally(requestId: String) {
        hostApprovals.removeAll { $0.requestId == requestId }
    }

    // MARK: - Internal Snapshot Application

    private func applyCachedShell(_ cached: CachedShellSnapshot) {
        lastShellSequence = max(lastShellSequence, cached.seq)
        lastApprovalVersion = cached.approvalVersion
        deviceAccess = cached.deviceAccess
        projects = cached.projects.map(ProjectSummary.init(from:))
        threads = Self.sortThreads(cached.threads.map(ThreadSummary.init(from:)))
        availableModels = cached.availableModels
        coordinatorTemplates = cached.coordinatorTemplates
        hostApprovals = cached.hostApprovals
        hasLoaded = true
        if let scope = observedScope {
            for thread in threads {
                HotThreadTracker.shared.recordShellThreadState(
                    scope: scope,
                    threadId: thread.id,
                    isRunning: thread.isRunning,
                    isArchived: thread.archived
                )
            }
        }
    }

    private func applyShellReply(
        _ snapshot: RelayShellSnapshotReply,
        scope: String,
        connector: RelayClientConnector?
    ) {
        let previousById = Dictionary(uniqueKeysWithValues: threads.map { ($0.id, $0) })
        lastShellSequence = max(lastShellSequence, snapshot.seq)
        if let av = snapshot.approvalVersion {
            lastApprovalVersion = av
        }
        if let access = snapshot.deviceAccess {
            deviceAccess = access
        }
        if let rawProjects = snapshot.projects {
            projects = rawProjects.map(ProjectSummary.init(from:))
        }
        if let models = snapshot.availableModels, !models.isEmpty {
            availableModels = models
        }
        if let templates = snapshot.coordinatorTemplates, !templates.isEmpty {
            coordinatorTemplates = templates
        }
        if let approvals = snapshot.hostApprovals {
            hostApprovals = approvals
        }
        if snapshot.unchanged != true, let rawThreads = snapshot.threads {
            let mapped = rawThreads.map(ThreadSummary.init(from:))
            let removed = snapshot.removedThreadIds ?? []
            if snapshot.delta == true {
                threads = Self.mergeThreads(
                    existing: threads,
                    updates: mapped,
                    removedIds: removed
                )
            } else {
                threads = Self.sortThreads(mapped)
            }
            updateHotThreadTracking(
                previousById: previousById,
                updatedThreads: mapped,
                removedIds: removed,
                scope: scope,
                connector: connector
            )
        }
        hasLoaded = true
    }

    private func applyStreamPayload(
        _ payload: RelayStreamEventPayload,
        scope: String,
        connector: RelayClientConnector?
    ) {
        let previousById = Dictionary(uniqueKeysWithValues: threads.map { ($0.id, $0) })
        lastShellSequence = max(lastShellSequence, payload.seq)
        if let av = payload.approvalVersion {
            lastApprovalVersion = av
        }
        if let rawProjects = payload.projects {
            projects = rawProjects.map(ProjectSummary.init(from:))
        }
        if let approvals = payload.hostApprovals {
            hostApprovals = approvals
        }
        let removed = payload.removedThreadIds ?? []
        if let rawThreads = payload.threads {
            let mapped = rawThreads.map(ThreadSummary.init(from:))
            threads = Self.mergeThreads(
                existing: threads,
                updates: mapped,
                removedIds: removed
            )
            updateHotThreadTracking(
                previousById: previousById,
                updatedThreads: mapped,
                removedIds: removed,
                scope: scope,
                connector: connector
            )
        } else if !removed.isEmpty {
            threads = Self.mergeThreads(
                existing: threads,
                updates: [],
                removedIds: removed
            )
            HotThreadTracker.shared.removeThreads(scope: scope, threadIds: removed)
        }
        hasLoaded = true
        errorMessage = nil
    }

    private func updateHotThreadTracking(
        previousById: [String: ThreadSummary],
        updatedThreads: [ThreadSummary],
        removedIds: [String],
        scope: String,
        connector: RelayClientConnector?
    ) {
        let tracker = observedConnectionManager?.hotThreadTracker ?? HotThreadTracker.shared
        let coordinator = observedConnectionManager?.mediaTransferCoordinator ?? MediaTransferCoordinator.shared
        if !removedIds.isEmpty {
            tracker.removeThreads(scope: scope, threadIds: removedIds)
        }
        let networkPath = observedConnectionManager?.networkPath ?? NetworkPathSnapshot()
        let routeMode = observedConnectionManager?.activeRouteMode ?? .relay
        let foregroundId = tracker.foregroundThreadId(scope: scope)

        for thread in updatedThreads {
            let previous = previousById[thread.id]
            tracker.recordShellThreadState(
                scope: scope,
                threadId: thread.id,
                isRunning: thread.isRunning,
                isArchived: thread.archived
            )
            guard !thread.archived, thread.id != foregroundId else { continue }
            let completedTurn = (previous?.isRunning == true) && !thread.isRunning
            let advancedTimestamp = (previous != nil) && thread.updatedAtMs > (previous?.updatedAtMs ?? 0)
            if completedTurn || advancedTimestamp {
                Task {
                    await coordinator.scheduleNonForegroundHotThreadSync(
                        threadId: thread.id,
                        immediate: completedTurn,
                        scope: scope,
                        connector: connector,
                        networkPath: networkPath,
                        routeMode: routeMode
                    )
                }
            }
        }
    }

    public func persistShellAsync(snapshotCache: LocalSnapshotCache, scope: String) async {
        let snapshot = CachedShellSnapshot(
            seq: lastShellSequence,
            approvalVersion: lastApprovalVersion,
            deviceAccess: deviceAccess,
            projects: projects.map { RelayProjectItem(id: $0.id, title: $0.title, subtitle: $0.subtitle.isEmpty ? nil : $0.subtitle) },
            threads: threads.map { $0.toRelayItem() },
            availableModels: availableModels,
            coordinatorTemplates: coordinatorTemplates,
            hostApprovals: hostApprovals
        )
        await snapshotCache.saveShellAsync(snapshot, scope: scope)
    }

    public static func sortThreads(_ items: [ThreadSummary]) -> [ThreadSummary] {
        items.enumerated()
            .sorted { lhs, rhs in
                if lhs.element.pinned != rhs.element.pinned {
                    return lhs.element.pinned && !rhs.element.pinned
                }
                if lhs.element.updatedAtMs != rhs.element.updatedAtMs {
                    return lhs.element.updatedAtMs > rhs.element.updatedAtMs
                }
                return lhs.offset < rhs.offset
            }
            .map(\.element)
    }

    public static func mergeThreads(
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
        return sortThreads(order.compactMap { byId[$0] })
    }
}
