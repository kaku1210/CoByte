import CoByteCore
import CoBytePluginUI
import Foundation
import SwiftUI

public enum CoByteUINotifications {
    public static let pushNotificationOpened = Notification.Name("CoBytePushNotificationOpened")
    public static let pushNotificationReceived = Notification.Name("CoBytePushNotificationReceived")
    public static let threadIdUserInfoKey = "threadId"
}

public enum PushToggleOutcome: Equatable, Sendable {
    case updated(enabled: Bool)
    case systemPermissionDenied
    case failed(String)
}

public enum CoByteRoute: Hashable, Sendable {
    case threads(ProjectSummary)
    case messages(ThreadSummary)
}

/// Native 4-Layer Single-Handed CoByte Cockpit root view (`L0` Background, `L1` Content Canvas,
/// `L2` 62pt Bottom Thumb Dock / iPad Split Sidebar, `L3` Persistent S/M/L Workbench Sheet Detents).
public struct CoByteRootView: View {
    public let hasActiveSession: Bool
    public let startInMessageStream: Bool
    public let projects: [ProjectSummary]
    public let threads: [ThreadSummary]
    public let messages: [StreamMessage]
    public let connector: RelayClientConnector?
    public let sessionKeychain: SessionKeychain
    public let snapshotCache: LocalSnapshotCache
    public let cacheScope: String?
    public let pushPreferences: PushNotificationPreferences
    public let statusBanner: String?
    public let onCompletePairing: (RemoteSession, RemoteInvite) -> Void
    public let onRelaySessionEstablished: ((RelayClientConnector, RemoteSession, RelayPairingLink) -> Void)?
    public let onSendMessage: (ThreadSummary, String) -> Void
    public let onTogglePushNotifications: ((Bool) async -> PushToggleOutcome)?
    public let onUnpair: () -> Void

    @Environment(\.scenePhase) private var scenePhase
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    #endif

    @StateObject private var connectionManager: AppConnectionManager
    @StateObject private var shellStore = CockpitShellStore()
    @StateObject private var draftStore = ComposerDraftStore()

    // Navigation & Tab State
    @State private var activeTab: CockpitTab = .threads
    @State private var navigationPath: [CoByteRoute] = []
    @State private var selectedSplitThread: ThreadSummary?

    // L3 Persistent Workbench Sheet Detents
    @State private var isWorkbenchPresented = false
    @State private var workbenchTab: CoByteWorkbenchTab = .gitDiff
    @State private var workbenchDetentLevel: CoByteSheetDetentLevel = .half
    @State private var workbenchPresentationDetent: PresentationDetent = .fraction(0.46)
    @State private var workbenchOverrideProjectId: String?
    @State private var workbenchOverrideWorktreePath: String?
    @State private var workbenchInitialFilePath: String?
    @State private var workbenchInitialHtmlPayload: String?

    public init(
        hasActiveSession: Bool = true,
        startInMessageStream: Bool = false,
        projects: [ProjectSummary] = [],
        threads: [ThreadSummary] = [],
        messages: [StreamMessage] = [],
        connector: RelayClientConnector? = nil,
        sessionKeychain: SessionKeychain = SessionKeychain(),
        snapshotCache: LocalSnapshotCache = .shared,
        cacheScope: String? = nil,
        pushPreferences: PushNotificationPreferences = .shared,
        statusBanner: String? = nil,
        onCompletePairing: @escaping (RemoteSession, RemoteInvite) -> Void = { _, _ in },
        onRelaySessionEstablished: ((RelayClientConnector, RemoteSession, RelayPairingLink) -> Void)? = nil,
        onSendMessage: @escaping (ThreadSummary, String) -> Void = { _, _ in },
        onTogglePushNotifications: ((Bool) async -> PushToggleOutcome)? = nil,
        onUnpair: @escaping () -> Void = {}
    ) {
        self.hasActiveSession = hasActiveSession
        self.startInMessageStream = startInMessageStream
        self.projects = projects
        self.threads = threads
        self.messages = messages
        self.connector = connector
        self.sessionKeychain = sessionKeychain
        self.snapshotCache = snapshotCache
        self.cacheScope = cacheScope
        self.pushPreferences = pushPreferences
        self.statusBanner = statusBanner
        self.onCompletePairing = onCompletePairing
        self.onRelaySessionEstablished = onRelaySessionEstablished
        self.onSendMessage = onSendMessage
        self.onTogglePushNotifications = onTogglePushNotifications
        self.onUnpair = onUnpair

        // Zero Keychain or disk I/O in init() — AppConnectionManager bootstraps asynchronously in `.task`.
        _connectionManager = StateObject(
            wrappedValue: AppConnectionManager(
                keychain: sessionKeychain,
                snapshotCache: snapshotCache
            )
        )
    }

    private var isEffectiveSessionActive: Bool {
        hasActiveSession || connectionManager.activeHost != nil
    }

    private var effectiveConnector: RelayClientConnector? {
        connectionManager.connector ?? connector
    }

    private var resolvedCacheScope: String {
        if connectionManager.activeHost != nil {
            return connectionManager.activeCacheScope
        }
        if let cacheScope, !cacheScope.isEmpty {
            return cacheScope
        }
        return "default"
    }

    private var isCompactLayout: Bool {
        #if os(iOS)
        return horizontalSizeClass == .compact
        #else
        return false
        #endif
    }

    private var activeThread: ThreadSummary? {
        if isCompactLayout {
            if case .messages(let thread) = navigationPath.last {
                return shellStore.thread(for: thread.id) ?? thread
            }
            return nil
        }
        if let selected = selectedSplitThread {
            return shellStore.thread(for: selected.id) ?? selected
        }
        return nil
    }

    private var shouldShowCompactThumbDock: Bool {
        guard isCompactLayout else { return false }
        if activeTab == .threads && !navigationPath.isEmpty {
            return false
        }
        return true
    }

    private var activeWorkbenchContext: CoByteWorkbenchContext {
        let projectId = workbenchOverrideProjectId
            ?? activeThread?.projectId
            ?? shellStore.activeProjectId
            ?? shellStore.projects.first?.id
        let projectTitle = shellStore.projects.first(where: { $0.id == projectId })?.title
        let worktree = workbenchOverrideWorktreePath
            ?? activeThread?.worktreePath
            ?? shellStore.activeWorktreePath(for: projectId)
        let branch = activeThread?.branch ?? shellStore.activeBranch(for: projectId)

        return CoByteWorkbenchContext(
            projectId: projectId,
            projectTitle: projectTitle,
            worktreePath: worktree,
            branch: branch,
            threadId: activeThread?.id,
            initialFilePath: workbenchInitialFilePath,
            initialHtmlPayload: workbenchInitialHtmlPayload,
            quickCommands: shellStore.quickCommands(for: projectId)
        )
    }

    public var body: some View {
        Group {
            if isEffectiveSessionActive {
                cockpitShell
            } else {
                NavigationStack {
                    PairingView(
                        sessionKeychain: sessionKeychain,
                        connectionManager: connectionManager,
                        onCompletePairing: onCompletePairing,
                        onRelaySessionEstablished: { establishedConnector, session, link in
                            onRelaySessionEstablished?(establishedConnector, session, link)
                        }
                    )
                }
            }
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            if let statusBanner, !statusBanner.isEmpty {
                Text(statusBanner)
                    .font(.footnote)
                    .foregroundStyle(.red)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 6)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.red.opacity(0.1))
            }
        }
        .sheet(isPresented: $isWorkbenchPresented) {
            CoByteWorkbenchHostView(
                connectionManager: connectionManager,
                context: activeWorkbenchContext,
                activeTab: $workbenchTab,
                detentLevel: $workbenchDetentLevel,
                onInsertCitation: { citation in
                    handleInsertCitation(citation)
                },
                onClose: {
                    isWorkbenchPresented = false
                }
            )
            .presentationDetents(
                [.height(110), .fraction(0.46), .large],
                selection: $workbenchPresentationDetent
            )
            .presentationBackgroundInteraction(.enabled(upThrough: .height(110)))
            .presentationDragIndicator(.visible)
        }
        .onChange(of: workbenchPresentationDetent) { _, nextDetent in
            let mapped = Self.detentLevel(for: nextDetent)
            if workbenchDetentLevel != mapped {
                workbenchDetentLevel = mapped
                CoByteHaptics.detentSnap()
            }
        }
        .onChange(of: workbenchDetentLevel) { _, nextLevel in
            let mapped = Self.presentationDetent(for: nextLevel)
            if workbenchPresentationDetent != mapped {
                workbenchPresentationDetent = mapped
            }
        }
        .task {
            await bootstrapCockpit()
        }
        .onChange(of: hasActiveSession) { _, isActive in
            Task { @MainActor in
                if isActive {
                    await bootstrapCockpit()
                } else {
                    shellStore.stopObservingEvents()
                    shellStore.resetStateForHostSwitch()
                    navigationPath = []
                    selectedSplitThread = nil
                    isWorkbenchPresented = false
                    connectionManager.setWatchTarget(.none)
                }
            }
        }
        .onChange(of: connectionManager.activeHost?.hostId) { _, _ in
            Task { @MainActor in
                navigationPath = []
                selectedSplitThread = nil
                await hydrateAndSyncActiveHost()
            }
        }
        .onChange(of: scenePhase) { _, newPhase in
            Task { @MainActor in
                switch newPhase {
                case .background:
                    await connectionManager.suspendForBackground()
                case .active:
                    guard isEffectiveSessionActive else { return }
                    await connectionManager.resumeFromBackground()
                    await shellStore.refreshShell(
                        connector: effectiveConnector,
                        snapshotCache: snapshotCache,
                        scope: resolvedCacheScope,
                        forceFull: false
                    )
                case .inactive:
                    break
                @unknown default:
                    break
                }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: CoByteUINotifications.pushNotificationOpened)) { notification in
            guard isEffectiveSessionActive else { return }
            guard let targetThreadId = notification.userInfo?[CoByteUINotifications.threadIdUserInfoKey] as? String,
                  !targetThreadId.isEmpty
            else {
                return
            }
            Task { @MainActor in
                await handleDeepLinkToThread(targetThreadId: targetThreadId)
            }
        }
    }

    // MARK: - Adaptive Compact (iPhone) vs Regular (iPad / macOS) Shell

    @ViewBuilder
    private var cockpitShell: some View {
        if isCompactLayout {
            compactPhoneShell
        } else {
            regularSplitShell
        }
    }

    private var compactPhoneShell: some View {
        VStack(spacing: 0) {
            HostProjectWorktreeBar(
                connectionManager: connectionManager,
                shellStore: shellStore,
                activeThreadBranch: activeThread?.branch,
                fallbackHostLabel: connectionManager.cachedConnectionMetadata?.hostLabel,
                onContextSwitched: {
                    Task {
                        await shellStore.refreshShell(
                            connector: effectiveConnector,
                            snapshotCache: snapshotCache,
                            scope: resolvedCacheScope,
                            forceFull: false
                        )
                    }
                }
            )

            Group {
                switch activeTab {
                case .threads, .workbench:
                    NavigationStack(path: $navigationPath) {
                        threadsListRoot
                            .navigationDestination(for: CoByteRoute.self) { route in
                                destinationView(for: route)
                            }
                    }

                case .tasks:
                    NavigationStack {
                        TasksHubView(
                            connectionManager: connectionManager,
                            shellStore: shellStore,
                            fallbackConnector: connector,
                            onSelectThread: { thread in
                                openThreadPreservingParentStack(thread)
                            },
                            onRefresh: {
                                _ = await shellStore.refreshShell(
                                    connector: effectiveConnector,
                                    snapshotCache: snapshotCache,
                                    scope: resolvedCacheScope,
                                    forceFull: true
                                )
                            }
                        )
                    }

                case .hosts:
                    NavigationStack {
                        HostsManagementView(
                            connectionManager: connectionManager,
                            sessionKeychain: sessionKeychain,
                            onHostSwitched: { _ in
                                activeTab = .threads
                            },
                            onAddedHost: { established, session, link in
                                onRelaySessionEstablished?(established, session, link)
                            },
                            onAllHostsRemoved: {
                                onUnpair()
                            }
                        )
                    }

                case .settings:
                    NavigationStack {
                        SettingsHubView(
                            connectionManager: connectionManager,
                            shellStore: shellStore,
                            snapshotCache: snapshotCache,
                            cacheScope: resolvedCacheScope,
                            pushPreferences: pushPreferences,
                            onTogglePushNotifications: onTogglePushNotifications,
                            onOpenWorkbenchTab: { tab in
                                openWorkbench(tab: tab, detent: .large)
                            },
                            onUnpair: handleActiveHostUnpair
                        )
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)

            if shouldShowCompactThumbDock {
                CockpitThumbDock(
                    activeTab: $activeTab,
                    tasksBadgeCount: shellStore.activeBadgeTaskCount,
                    connectionStatus: connectionManager.status,
                    isWorkbenchPresented: isWorkbenchPresented,
                    onToggleWorkbench: {
                        if isWorkbenchPresented {
                            isWorkbenchPresented = false
                        } else {
                            openWorkbench(tab: workbenchTab, detent: .half)
                        }
                    }
                )
            }
        }
    }

    private var regularSplitShell: some View {
        NavigationSplitView {
            VStack(spacing: 0) {
                HostProjectWorktreeBar(
                    connectionManager: connectionManager,
                    shellStore: shellStore,
                    activeThreadBranch: activeThread?.branch,
                    fallbackHostLabel: connectionManager.cachedConnectionMetadata?.hostLabel
                )

                Picker("Section", selection: $activeTab) {
                    Text("Threads").tag(CockpitTab.threads)
                    Text("Tasks").tag(CockpitTab.tasks)
                    Text("Hosts").tag(CockpitTab.hosts)
                    Text("Settings").tag(CockpitTab.settings)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)

                Group {
                    switch activeTab {
                    case .threads, .workbench:
                        threadsListRoot
                    case .tasks:
                        TasksHubView(
                            connectionManager: connectionManager,
                            shellStore: shellStore,
                            fallbackConnector: connector,
                            onSelectThread: { thread in
                                selectedSplitThread = thread
                            },
                            onRefresh: {
                                _ = await shellStore.refreshShell(
                                    connector: effectiveConnector,
                                    snapshotCache: snapshotCache,
                                    scope: resolvedCacheScope,
                                    forceFull: true
                                )
                            }
                        )
                    case .hosts:
                        HostsManagementView(
                            connectionManager: connectionManager,
                            sessionKeychain: sessionKeychain,
                            onAddedHost: { established, session, link in
                                onRelaySessionEstablished?(established, session, link)
                            },
                            onAllHostsRemoved: { onUnpair() }
                        )
                    case .settings:
                        SettingsHubView(
                            connectionManager: connectionManager,
                            shellStore: shellStore,
                            snapshotCache: snapshotCache,
                            cacheScope: resolvedCacheScope,
                            pushPreferences: pushPreferences,
                            onTogglePushNotifications: onTogglePushNotifications,
                            onOpenWorkbenchTab: { tab in
                                openWorkbench(tab: tab, detent: .large)
                            },
                            onUnpair: handleActiveHostUnpair
                        )
                    }
                }
            }
        } detail: {
            NavigationStack(path: $navigationPath) {
                if let thread = selectedSplitThread {
                    messageStream(for: thread)
                        .navigationDestination(for: CoByteRoute.self) { route in
                            destinationView(for: route)
                        }
                } else {
                    VStack(spacing: 12) {
                        Image(systemName: "bubble.left.and.bubble.right")
                            .font(.system(size: 40))
                            .foregroundStyle(.secondary)
                        Text("Select a Conversation")
                            .font(.headline)
                        Text("Choose a thread from the sidebar or open the Workbench.")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                        Button {
                            openWorkbench(tab: .gitDiff, detent: .half)
                        } label: {
                            Label("Open Workbench", systemImage: "wrench.and.screwdriver")
                        }
                        .buttonStyle(.borderedProminent)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
        }
    }

    // MARK: - View Builders

    private var threadsListRoot: some View {
        ThreadsListView(
            projectId: nil,
            projectTitle: "CoByte",
            threads: threads,
            connector: effectiveConnector,
            connectionManager: connectionManager,
            shellStore: shellStore,
            snapshotCache: snapshotCache,
            cacheScope: resolvedCacheScope,
            pushPreferences: pushPreferences,
            hostLabel: connectionManager.activeHost?.label,
            relayEndpoint: connectionManager.activeHost?.relayURL.absoluteString,
            onTogglePushNotifications: onTogglePushNotifications,
            onUnpair: handleActiveHostUnpair,
            onOpenWorkbench: { tab, projId, wtPath in
                workbenchOverrideProjectId = projId
                workbenchOverrideWorktreePath = wtPath
                openWorkbench(tab: tab, detent: .half)
            },
            onSelectThread: { thread in
                if isCompactLayout {
                    navigationPath.append(.messages(thread))
                } else {
                    navigationPath = []
                    selectedSplitThread = thread
                }
            }
        )
    }

    @ViewBuilder
    private func destinationView(for route: CoByteRoute) -> some View {
        switch route {
        case .threads(let project):
            ThreadsListView(
                projectId: project.id,
                projectTitle: project.title,
                threads: threads.filter { $0.projectId == project.id },
                connector: effectiveConnector,
                connectionManager: connectionManager,
                shellStore: shellStore,
                snapshotCache: snapshotCache,
                cacheScope: resolvedCacheScope,
                pushPreferences: pushPreferences,
                hostLabel: connectionManager.activeHost?.label,
                relayEndpoint: connectionManager.activeHost?.relayURL.absoluteString,
                onTogglePushNotifications: onTogglePushNotifications,
                onUnpair: handleActiveHostUnpair,
                onOpenWorkbench: { tab, projId, wtPath in
                    workbenchOverrideProjectId = projId
                    workbenchOverrideWorktreePath = wtPath
                    openWorkbench(tab: tab, detent: .half)
                },
                onSelectThread: { thread in
                    navigationPath.append(.messages(thread))
                }
            )

        case .messages(let thread):
            messageStream(for: thread)
        }
    }

    private func messageStream(for thread: ThreadSummary) -> some View {
        let sourceThreads = shellStore.threads.isEmpty ? threads : shellStore.threads
        let latest = sourceThreads.first(where: { $0.id == thread.id }) ?? thread
        let projTitle = shellStore.projects.first(where: { $0.id == latest.projectId })?.title

        return MessageStreamView(
            threadId: latest.id,
            threadTitle: latest.title,
            messages: messages,
            initialRuntimeMode: latest.runtimeMode,
            initialModel: latest.model,
            initialCoordinator: latest.coordinator,
            availableModels: shellStore.availableModels,
            coordinatorTemplates: shellStore.coordinatorTemplates,
            deviceAccess: shellStore.deviceAccess,
            childThreads: ThreadSummary.childThreads(of: latest.id, in: sourceThreads),
            isChildThread: latest.isChildThread,
            connector: effectiveConnector,
            snapshotCache: snapshotCache,
            cacheScope: resolvedCacheScope,
            pushPreferences: pushPreferences,
            onSendMessage: { text in
                onSendMessage(latest, text)
            },
            onSelectChildThread: { child in
                navigationPath.append(.messages(child))
            },
            onThreadsUpdated: { updated in
                shellStore.mergeThreadUpdates(
                    updated,
                    snapshotCache: snapshotCache,
                    scope: resolvedCacheScope
                )
            },
            onCatalogSynced: { models, templates in
                shellStore.mergeCatalog(models: models, templates: templates)
            },
            connectionManager: connectionManager,
            projectId: latest.projectId,
            projectTitle: projTitle,
            worktreePath: latest.worktreePath ?? shellStore.activeWorktreePath(for: latest.projectId),
            branch: latest.branch ?? shellStore.activeBranch(for: latest.projectId),
            draftStore: draftStore,
            onOpenWorkbench: { tab, filePath, htmlPayload in
                workbenchOverrideProjectId = latest.projectId
                workbenchOverrideWorktreePath = latest.worktreePath
                workbenchInitialFilePath = filePath
                workbenchInitialHtmlPayload = htmlPayload
                openWorkbench(tab: tab, detent: htmlPayload != nil ? .large : .half)
            }
        )
    }

    // MARK: - Lifecycle, Workbench & Deep-Link Stack Preservation

    @MainActor
    private func bootstrapCockpit() async {
        await connectionManager.bootstrap()
        guard isEffectiveSessionActive else { return }
        await hydrateAndSyncActiveHost()
        if startInMessageStream,
           navigationPath.isEmpty,
           let first = shellStore.threads.first(where: { !$0.isChildThread && !$0.archived }) ?? threads.first
        {
            if isCompactLayout {
                navigationPath = [.messages(first)]
            } else {
                selectedSplitThread = first
            }
        }
    }

    @MainActor
    private func hydrateAndSyncActiveHost() async {
        let scope = resolvedCacheScope
        await shellStore.hydrateFromCacheAsync(snapshotCache: snapshotCache, scope: scope)
        shellStore.startObservingEvents(
            connectionManager: connectionManager,
            fallbackConnector: connector,
            snapshotCache: snapshotCache,
            scope: scope
        )
        if activeThread == nil {
            connectionManager.setWatchTarget(.shell, afterSequence: shellStore.lastShellSequence)
        }
        _ = await shellStore.refreshShell(
            connector: effectiveConnector,
            snapshotCache: snapshotCache,
            scope: scope,
            forceFull: false
        )
    }

    private func openWorkbench(
        tab: CoByteWorkbenchTab,
        detent: CoByteSheetDetentLevel
    ) {
        workbenchTab = tab
        workbenchDetentLevel = detent
        workbenchPresentationDetent = Self.presentationDetent(for: detent)
        isWorkbenchPresented = true
    }

    private func handleInsertCitation(_ citation: CoByteWorkbenchCitation) {
        CoByteHaptics.selection()
        guard let threadId = activeThread?.id, !threadId.isEmpty else { return }
        draftStore.appendSnippet(citation.formattedMention + " ", to: threadId)
        // Drop to peek detent so the user sees the inserted citation in the Super Composer immediately.
        workbenchDetentLevel = .peek
        workbenchPresentationDetent = .height(110)
    }

    private func handleActiveHostUnpair() {
        Task { @MainActor in
            if let hostId = connectionManager.activeHost?.hostId {
                try? await connectionManager.removeHost(hostId: hostId)
            }
            if connectionManager.pairedHosts.isEmpty {
                onUnpair()
            }
        }
    }

    @MainActor
    private func handleDeepLinkToThread(targetThreadId: String) async {
        if let current = activeThread, current.id == targetThreadId {
            return
        }
        let currentPool = shellStore.threads.isEmpty ? threads : shellStore.threads
        if let matched = currentPool.first(where: { $0.id == targetThreadId }) {
            openThreadPreservingParentStack(matched)
            return
        }
        _ = await shellStore.refreshShell(
            connector: effectiveConnector,
            snapshotCache: snapshotCache,
            scope: resolvedCacheScope,
            forceFull: true
        )
        if let matched = shellStore.thread(for: targetThreadId) {
            openThreadPreservingParentStack(matched)
        }
    }

    /// Preserves `[parentThread, childThread]` navigation stack when deep-linking into a subagent
    /// so the user can always swipe or tap Back to return to the parent conversation.
    private func openThreadPreservingParentStack(_ target: ThreadSummary) {
        activeTab = .threads
        if target.isChildThread, let parent = shellStore.parentThread(for: target) {
            if isCompactLayout {
                navigationPath = [.messages(parent), .messages(target)]
            } else {
                selectedSplitThread = parent
                navigationPath = [.messages(target)]
            }
        } else {
            if isCompactLayout {
                navigationPath = [.messages(target)]
            } else {
                selectedSplitThread = target
                navigationPath = []
            }
        }
    }

    private static func presentationDetent(for level: CoByteSheetDetentLevel) -> PresentationDetent {
        switch level {
        case .peek:
            return .height(110)
        case .half:
            return .fraction(0.46)
        case .large:
            return .large
        }
    }

    private static func detentLevel(for detent: PresentationDetent) -> CoByteSheetDetentLevel {
        if detent == .height(110) {
            return .peek
        }
        if detent == .large {
            return .large
        }
        return .half
    }
}
