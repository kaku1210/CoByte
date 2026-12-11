import CoByteCore
import CoBytePluginUI
import Foundation
import SwiftUI

public enum CoByteUINotifications {
    public static let pushNotificationOpened = Notification.Name("CoBytePushNotificationOpened")
    public static let pushNotificationReceived = Notification.Name("CoBytePushNotificationReceived")
    public static let threadIdUserInfoKey = "threadId"
    public static let hostIdUserInfoKey = "hostId"
    public static let deviceIdUserInfoKey = "deviceId"
}

private struct PendingDeepLinkTarget: Equatable {
    let threadId: String
    let hostId: String?
    let deviceId: String?
    let requireHostIdentity: Bool

    init(
        threadId: String,
        hostId: String?,
        deviceId: String?,
        requireHostIdentity: Bool = false
    ) {
        self.threadId = threadId
        self.hostId = hostId
        self.deviceId = deviceId
        self.requireHostIdentity = requireHostIdentity
    }
}

public enum PushToggleOutcome: Equatable, Sendable {
    case updated(enabled: Bool)
    case systemPermissionDenied
    case failed(LocalizedBannerMessage)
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
    public let statusBanner: LocalizedBannerMessage?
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
    @ObservedObject private var language = AppLanguageController.shared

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

    // Native iOS Ecosystem State (Deep-Link Pairing, Share Inbox, Widget & Live Activity Sync)
    @State private var incomingPairingRequest: IncomingPairingRequest?
    @State private var pendingShareBatch: ShareInboxBatch?
    @State private var stagedSharePayloadsForCleanup: [SharedInboxPayload] = []
    @State private var isNewThreadFromSharePresented = false
    @State private var pendingDeepLinkTarget: PendingDeepLinkTarget?
    @State private var isHandlingDeepLinkHostSwitch = false
    @State private var pendingShareInboxOpen = false
    @State private var isConsumingShareInbox = false
    @State private var ecosystemNoticeBanner: LocalizedBannerMessage?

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
        statusBanner: LocalizedBannerMessage? = nil,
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
            quickCommands: shellStore.quickCommands(for: projectId),
            locale: language.resolvedLocale.rawValue
        )
    }

    private var ecosystemSyncFingerprint: String {
        let hostId = connectionManager.activeHost?.hostId ?? ""
        let latestThread = shellStore.threads.first
        return [
            hostId,
            connectionManager.status.shortLabel,
            String(shellStore.lastShellSequence),
            String(shellStore.threads.count),
            String(shellStore.runningThreads.count),
            String(shellStore.totalPendingAttentionCount),
            latestThread?.id ?? "",
            String(latestThread?.updatedAtMs ?? 0),
            activeThread?.id ?? "",
            String(isEffectiveSessionActive),
            language.resolvedLocale.rawValue,
        ].joined(separator: "|")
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
            topBannerInset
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
        .sheet(item: $incomingPairingRequest) { request in
            NavigationStack {
                DeepLinkPairingSheet(
                    initialLink: request.rawLink,
                    sessionKeychain: sessionKeychain,
                    connectionManager: connectionManager,
                    isAddingAdditionalHost: isEffectiveSessionActive,
                    onCompletePairing: onCompletePairing,
                    onRelaySessionEstablished: { establishedConnector, session, link in
                        onRelaySessionEstablished?(establishedConnector, session, link)
                    },
                    onDismiss: {
                        incomingPairingRequest = nil
                    }
                )
            }
        }
        .sheet(item: $pendingShareBatch, onDismiss: {
            if !stagedSharePayloadsForCleanup.isEmpty {
                ShareInboxQueue.shared.cleanupFiles(for: stagedSharePayloadsForCleanup)
                stagedSharePayloadsForCleanup = []
            }
        }) { batch in
            ShareInboxComposerSheet(
                payloads: batch.payloads,
                projects: shellStore.projects.isEmpty ? projects : shellStore.projects,
                threads: (shellStore.threads.isEmpty ? threads : shellStore.threads)
                    .filter { !$0.archived && !$0.isChildThread },
                activeThreadId: activeThread?.id,
                defaultProjectId: activeThread?.projectId ?? shellStore.activeProjectId ?? shellStore.projects.first?.id,
                connector: effectiveConnector,
                deviceAccess: shellStore.deviceAccess,
                onInsertIntoDraft: { thread, text in
                    draftStore.appendSnippet(text, to: thread.id)
                    ShareInboxQueue.shared.cleanupFiles(for: batch.payloads)
                    stagedSharePayloadsForCleanup = []
                    pendingShareBatch = nil
                    openThreadPreservingParentStack(thread)
                    showEcosystemNotice(
                        LocalizedBannerMessage("Shared content inserted into draft.", zh: "已将分享内容插入草稿。")
                    )
                },
                onSentToThread: { thread in
                    shellStore.mergeThreadUpdates(
                        [thread],
                        snapshotCache: snapshotCache,
                        scope: resolvedCacheScope
                    )
                    ShareInboxQueue.shared.cleanupFiles(for: batch.payloads)
                    stagedSharePayloadsForCleanup = []
                    pendingShareBatch = nil
                    openThreadPreservingParentStack(thread)
                    showEcosystemNotice(
                        LocalizedBannerMessage(
                            "Shared content sent to \(thread.title).",
                            zh: "已将分享内容发送至「\(thread.title)」。"
                        )
                    )
                },
                onOpenFullNewThreadSheet: { combinedText in
                    if !combinedText.isEmpty {
                        CoByteClipboard.copy(combinedText)
                    }
                    ShareInboxQueue.shared.cleanupFiles(for: batch.payloads)
                    stagedSharePayloadsForCleanup = []
                    pendingShareBatch = nil
                    isNewThreadFromSharePresented = true
                },
                onDiscard: {
                    ShareInboxQueue.shared.cleanupFiles(for: batch.payloads)
                    stagedSharePayloadsForCleanup = []
                    pendingShareBatch = nil
                }
            )
        }
        .sheet(isPresented: $isNewThreadFromSharePresented) {
            NewThreadSheetView(
                projects: shellStore.projects.isEmpty ? projects : shellStore.projects,
                defaultProjectId: shellStore.activeProjectId ?? shellStore.projects.first?.id,
                availableModels: shellStore.availableModels,
                deviceAccess: shellStore.deviceAccess,
                connector: effectiveConnector,
                shellStore: shellStore,
                onThreadCreated: { created in
                    isNewThreadFromSharePresented = false
                    shellStore.mergeThreadUpdates(
                        [created],
                        snapshotCache: snapshotCache,
                        scope: resolvedCacheScope
                    )
                    openThreadPreservingParentStack(created)
                },
                onCancel: {
                    isNewThreadFromSharePresented = false
                }
            )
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
        .task {
            // Defer WebCore WKWebView warm-up slightly so initial cockpit render remains 0-block.
            try? await Task.sleep(nanoseconds: 200_000_000)
            PrewarmedWebCoreEngine.shared.prewarmIfNeeded()
        }
        .onOpenURL { url in
            handleIncomingURL(url)
        }
        .onChange(of: ecosystemSyncFingerprint) { _, _ in
            Task { @MainActor in
                await syncEcosystemSurfaces()
            }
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
                    try? WidgetSnapshotStore.shared.clear()
                    await CoByteLiveActivityController.shared.endActivity(dismissalPolicy: .immediate)
                }
            }
        }
        .onChange(of: connectionManager.activeHost?.hostId) { _, _ in
            guard !isHandlingDeepLinkHostSwitch else { return }
            Task { @MainActor in
                navigationPath = []
                selectedSplitThread = nil
                pushPreferences.activeForegroundThreadId = nil
                pushPreferences.activeForegroundHostId = connectionManager.activeHost?.hostId
                pushPreferences.activeForegroundDeviceId = connectionManager.activeHost?.deviceId
                await hydrateAndSyncActiveHost()
            }
        }
        .onChange(of: scenePhase) { _, newPhase in
            Task { @MainActor in
                switch newPhase {
                case .background:
                    await syncEcosystemSurfaces(isEnteringBackground: true)
                    await connectionManager.suspendForBackground()
                case .active:
                    language.syncFromPreferences()
                    // Always clear background pause on foreground return, including before
                    // pairing completes (e.g. after switching apps to copy a pairing code).
                    await connectionManager.resumeFromBackground()
                    guard isEffectiveSessionActive else { return }
                    await shellStore.refreshShell(
                        connector: effectiveConnector,
                        snapshotCache: snapshotCache,
                        scope: resolvedCacheScope,
                        forceFull: false
                    )
                    await syncEcosystemSurfaces()
                    consumePendingShareInboxIfNeeded()
                case .inactive:
                    break
                @unknown default:
                    break
                }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: CoByteUINotifications.pushNotificationOpened)) { notification in
            handlePushNotificationOpened(notification)
        }
        .environment(\.locale, language.swiftLocale)
    }

    @ViewBuilder
    private var topBannerInset: some View {
        VStack(spacing: 0) {
            if let statusBanner, !statusBanner.isEmpty {
                Text(statusBanner.text(in: language.resolvedLocale))
                    .font(.footnote)
                    .foregroundStyle(.red)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 6)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.red.opacity(0.1))
            }
            if let ecosystemNoticeBanner, !ecosystemNoticeBanner.isEmpty {
                HStack(spacing: 8) {
                    Image(systemName: "tray.and.arrow.down.fill")
                        .font(.caption.weight(.semibold))
                    Text(ecosystemNoticeBanner.text(in: language.resolvedLocale))
                        .font(.footnote)
                        .lineLimit(2)
                    Spacer(minLength: 4)
                    Button {
                        self.ecosystemNoticeBanner = nil
                    } label: {
                        Image(systemName: "xmark")
                            .font(.caption2.weight(.bold))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(L10n.tr("Dismiss Notice", zh: "关闭提示"))
                }
                .foregroundStyle(Color.accentColor)
                .padding(.horizontal, 14)
                .padding(.vertical, 7)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.accentColor.opacity(0.12))
            }
        }
    }

    private func handlePushNotificationOpened(_ notification: Notification) {
        guard let targetThreadId = (notification.userInfo?[CoByteUINotifications.threadIdUserInfoKey] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines),
            !targetThreadId.isEmpty
        else {
            return
        }
        let rawHostId = (notification.userInfo?[CoByteUINotifications.hostIdUserInfoKey] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let rawDeviceId = (notification.userInfo?[CoByteUINotifications.deviceIdUserInfoKey] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let targetHostId = (rawHostId?.isEmpty == false) ? rawHostId : nil
        let targetDeviceId = (rawDeviceId?.isEmpty == false) ? rawDeviceId : nil
        guard targetHostId != nil || targetDeviceId != nil else {
            return
        }
        if isEffectiveSessionActive && connectionManager.isBootstrapped {
            Task { @MainActor in
                await handleDeepLinkToThread(
                    targetThreadId: targetThreadId,
                    hostId: targetHostId,
                    deviceId: targetDeviceId,
                    requireHostIdentity: true
                )
            }
        } else {
            pendingDeepLinkTarget = PendingDeepLinkTarget(
                threadId: targetThreadId,
                hostId: targetHostId,
                deviceId: targetDeviceId,
                requireHostIdentity: true
            )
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

                Picker(L10n.tr("Section", zh: "栏目"), selection: $activeTab) {
                    Text(CockpitTab.threads.title).tag(CockpitTab.threads)
                    Text(CockpitTab.tasks.title).tag(CockpitTab.tasks)
                    Text(CockpitTab.hosts.title).tag(CockpitTab.hosts)
                    Text(CockpitTab.settings.title).tag(CockpitTab.settings)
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
                        Text(L10n.tr("Select a Conversation", zh: "选择一个对话"))
                            .font(.headline)
                        Text(L10n.tr("Choose a thread from the sidebar or open the Workbench.", zh: "从侧边栏选择对话，或打开工作台。"))
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                        Button {
                            openWorkbench(tab: .gitDiff, detent: .half)
                        } label: {
                            Label(L10n.tr("Open Workbench", zh: "打开工作台"), systemImage: "wrench.and.screwdriver")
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
        if scenePhase == .active && connectionManager.status == .backgroundPaused {
            await connectionManager.resumeFromBackground()
        }
        await hydrateAndSyncActiveHost()
        if let pendingTarget = pendingDeepLinkTarget {
            pendingDeepLinkTarget = nil
            await handleDeepLinkToThread(
                targetThreadId: pendingTarget.threadId,
                hostId: pendingTarget.hostId,
                deviceId: pendingTarget.deviceId,
                requireHostIdentity: pendingTarget.requireHostIdentity
            )
        } else if startInMessageStream,
                  navigationPath.isEmpty,
                  let first = shellStore.threads.first(where: { !$0.isChildThread && !$0.archived }) ?? threads.first
        {
            if isCompactLayout {
                navigationPath = [.messages(first)]
            } else {
                selectedSplitThread = first
            }
        }
        if pendingShareInboxOpen {
            pendingShareInboxOpen = false
        }
        consumePendingShareInboxIfNeeded()
    }

    @MainActor
    private func hydrateAndSyncActiveHost() async {
        pushPreferences.activeForegroundHostId = connectionManager.activeHost?.hostId
        pushPreferences.activeForegroundDeviceId = connectionManager.activeHost?.deviceId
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
        await syncEcosystemSurfaces()
        _ = await shellStore.refreshShell(
            connector: effectiveConnector,
            snapshotCache: snapshotCache,
            scope: scope,
            forceFull: false
        )
        await syncEcosystemSurfaces()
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
    private func handleDeepLinkToThread(
        targetThreadId: String,
        hostId: String? = nil,
        deviceId: String? = nil,
        requireHostIdentity: Bool = false
    ) async {
        let trimmedHostId = hostId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedDeviceId = deviceId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedHostId = (trimmedHostId?.isEmpty == false) ? trimmedHostId : nil
        let normalizedDeviceId = (trimmedDeviceId?.isEmpty == false) ? trimmedDeviceId : nil

        if requireHostIdentity && normalizedHostId == nil && normalizedDeviceId == nil {
            return
        }

        var switchedHost = false
        if normalizedHostId != nil || normalizedDeviceId != nil {
            let active = connectionManager.activeHost
            let hostAlreadyMatches = normalizedHostId == nil || active?.hostId == normalizedHostId
            let deviceAlreadyMatches = normalizedDeviceId == nil || active?.deviceId == normalizedDeviceId
            if !(hostAlreadyMatches && deviceAlreadyMatches) {
                isHandlingDeepLinkHostSwitch = true
                defer { isHandlingDeepLinkHostSwitch = false }

                let activation = try? await connectionManager.activateHostMatching(
                    hostId: normalizedHostId,
                    deviceId: normalizedDeviceId
                )
                guard let activation else {
                    return
                }
                if activation.switchedHost {
                    switchedHost = true
                    shellStore.resetStateForHostSwitch()
                    navigationPath = []
                    selectedSplitThread = nil
                    pushPreferences.activeForegroundThreadId = nil
                    await hydrateAndSyncActiveHost()
                }
            }
        }

        if !switchedHost, let current = activeThread, current.id == targetThreadId {
            return
        }
        let currentPool = (switchedHost || !shellStore.threads.isEmpty) ? shellStore.threads : threads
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

    // MARK: - Native Ecosystem Deep Links, Share Inbox, Widget Snapshot & Live Activity Sync

    @MainActor
    private func handleIncomingURL(_ url: URL) {
        let raw = url.absoluteString
        let scheme = url.scheme?.lowercased() ?? ""

        // 1. Pairing link (`cobyte-relay://...` or `#code=...` universal/web invite link)
        if scheme == "cobyte-relay" || raw.contains("#code=") || (try? RelayPairingLink.parse(raw)) != nil {
            isWorkbenchPresented = false
            incomingPairingRequest = IncomingPairingRequest(rawLink: raw)
            return
        }

        guard scheme == "cobyte" else { return }
        let host = url.host?.lowercased() ?? ""
        let pathSegments = url.pathComponents.filter { $0 != "/" && !$0.isEmpty }

        // 2. Widget / Live Activity deep link (`cobyte://thread/<threadId>[?hostId=...&deviceId=...]`)
        if host == "thread" || host == "threads" {
            let queryItems = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
            let queryId = queryItems?
                .first(where: { $0.name == "id" || $0.name == "threadId" })?
                .value
            let rawHostId = queryItems?.first(where: { $0.name == "hostId" })?.value
            let rawDeviceId = queryItems?.first(where: { $0.name == "deviceId" })?.value
            let rawThreadId = pathSegments.first ?? queryId
            guard let rawThreadId, !rawThreadId.isEmpty else { return }
            let targetThreadId = rawThreadId.removingPercentEncoding ?? rawThreadId
            let targetHostId = rawHostId?.removingPercentEncoding ?? rawHostId
            let targetDeviceId = rawDeviceId?.removingPercentEncoding ?? rawDeviceId

            if isEffectiveSessionActive && connectionManager.isBootstrapped {
                Task { @MainActor in
                    await handleDeepLinkToThread(
                        targetThreadId: targetThreadId,
                        hostId: targetHostId,
                        deviceId: targetDeviceId
                    )
                }
            } else {
                pendingDeepLinkTarget = PendingDeepLinkTarget(
                    threadId: targetThreadId,
                    hostId: targetHostId,
                    deviceId: targetDeviceId
                )
            }
            return
        }

        // 3. Share Extension handoff (`cobyte://share-inbox`)
        if host == "share-inbox" || host == "share" {
            if isEffectiveSessionActive {
                consumePendingShareInboxIfNeeded()
            } else {
                pendingShareInboxOpen = true
            }
        }
    }

    @MainActor
    private func consumePendingShareInboxIfNeeded() {
        guard isEffectiveSessionActive, !isConsumingShareInbox, pendingShareBatch == nil else {
            return
        }
        let queued = ShareInboxQueue.shared.peekAll()
        guard !queued.isEmpty else { return }

        isConsumingShareInbox = true
        defer { isConsumingShareInbox = false }

        guard let payloads = try? ShareInboxQueue.shared.dequeueAll(cleanupFiles: false),
              !payloads.isEmpty
        else {
            return
        }

        let hasAttachments = payloads.contains { !$0.attachments.isEmpty }
        let combinedText = payloads
            .map(\.formattedPromptText)
            .filter { !$0.isEmpty }
            .joined(separator: "\n\n")

        // If user is already inside a thread and shared text/URL only, populate the Super Composer directly.
        if !hasAttachments, let currentThread = activeThread, !combinedText.isEmpty {
            draftStore.appendSnippet(combinedText, to: currentThread.id)
            ShareInboxQueue.shared.cleanupFiles(for: payloads)
            CoByteHaptics.success()
            showEcosystemNotice(
                LocalizedBannerMessage("Shared content added to composer draft.", zh: "已将分享内容添加到输入框草稿。")
            )
            return
        }

        isWorkbenchPresented = false
        stagedSharePayloadsForCleanup = payloads
        pendingShareBatch = ShareInboxBatch(payloads: payloads)
    }

    @MainActor
    private func showEcosystemNotice(_ message: LocalizedBannerMessage) {
        ecosystemNoticeBanner = message
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 3_500_000_000)
            if ecosystemNoticeBanner == message {
                ecosystemNoticeBanner = nil
            }
        }
    }

    @MainActor
    private func syncEcosystemSurfaces(isEnteringBackground: Bool = false) async {
        guard isEffectiveSessionActive else { return }

        let transportMode: String
        switch connectionManager.status {
        case .onlineLan:
            transportMode = "LAN"
        case .onlineRelay:
            transportMode = "Relay"
        case .backgroundPaused:
            if case .lanDirect = connectionManager.activeRouteMode {
                transportMode = "LAN"
            } else if effectiveConnector != nil {
                transportMode = "Relay"
            } else {
                transportMode = "Offline"
            }
        case .reconnecting, .offlineCached:
            transportMode = "Offline"
        }

        let hostLabel = connectionManager.activeHost?.label
            ?? connectionManager.cachedConnectionMetadata?.hostLabel
        let projectById = Dictionary(
            (shellStore.projects.isEmpty ? projects : shellStore.projects).map { ($0.id, $0.title) },
            uniquingKeysWith: { first, _ in first }
        )
        let sourceThreads = shellStore.threads.isEmpty ? threads : shellStore.threads
        let topLevelThreads = sourceThreads.filter { !$0.archived && !$0.isChildThread }

        let recentWidgetEntries = topLevelThreads.prefix(5).map { thread in
            WidgetThreadEntry(
                id: thread.id,
                title: thread.title,
                projectTitle: projectById[thread.projectId] ?? L10n.tr("Workspace", zh: "工作区"),
                isRunning: thread.isRunning,
                hasPendingDecision: thread.pendingApprovalCount > 0,
                updatedAtMs: thread.updatedAtMs
            )
        }

        let snapshot = WidgetCockpitSnapshot(
            hostLabel: hostLabel,
            transportMode: transportMode,
            latencyMs: connectionManager.status.latencyMs,
            pendingDecisionCount: shellStore.totalPendingAttentionCount,
            runningThreadCount: shellStore.runningThreads.count,
            recentThreads: Array(recentWidgetEntries)
        )
        try? WidgetSnapshotStore.shared.write(snapshot, triggerReload: true)
        if isEnteringBackground {
            WidgetSnapshotStore.shared.reloadTimelinesNow()
        }

        await syncLiveActivity(
            sourceThreads: sourceThreads,
            projectById: projectById,
            hostLabel: hostLabel ?? L10n.tr("CoByte Host", zh: "CoByte 主机"),
            transportBadge: transportMode
        )
    }

    @MainActor
    private func syncLiveActivity(
        sourceThreads: [ThreadSummary],
        projectById: [String: String],
        hostLabel: String,
        transportBadge: String
    ) async {
        let activePendingThread: ThreadSummary? = {
            if let current = activeThread, current.pendingApprovalCount > 0 {
                return current
            }
            return sourceThreads.first(where: { !$0.archived && $0.pendingApprovalCount > 0 })
        }()

        let activeRunningThread: ThreadSummary? = {
            if let current = activeThread, current.isRunning {
                return current
            }
            return sourceThreads.first(where: { !$0.archived && $0.isRunning })
        }()

        let hostApprovalCount = shellStore.pendingHostApprovals.count
        let primaryThread = activePendingThread
            ?? activeRunningThread
            ?? (hostApprovalCount > 0 ? (activeThread ?? sourceThreads.first(where: { !$0.archived })) : nil)

        if let target = primaryThread {
            let pendingCount = target.pendingApprovalCount + hostApprovalCount
            let phase: String
            let statusLine: String
            if pendingCount > 0 {
                phase = CoByteRunActivityPhase.waitingDecision.rawValue
                statusLine = pendingCount == 1
                    ? L10n.tr("Action required: 1 pending decision", zh: "需要处理：1 项待审批")
                    : L10n.tr("Action required: \(pendingCount) pending decisions", zh: "需要处理：\(pendingCount) 项待审批")
            } else {
                phase = CoByteRunActivityPhase.running.rawValue
                let preview = target.preview.trimmingCharacters(in: .whitespacesAndNewlines)
                statusLine = preview.isEmpty ? L10n.tr("Agent running...", zh: "智能体运行中…") : preview
            }

            let children = ThreadSummary.childThreads(of: target.id, in: sourceThreads)
            let totalSteps = children.count
            let completedSteps = children.filter { !$0.isRunning }.count

            let attributes = CoByteRunActivityAttributes(
                threadId: target.id,
                hostLabel: hostLabel,
                projectTitle: projectById[target.projectId] ?? L10n.tr("Workspace", zh: "工作区")
            )
            let state = CoByteRunActivityAttributes.ContentState(
                threadTitle: target.title,
                phase: phase,
                statusLine: statusLine,
                completedSteps: completedSteps,
                totalSteps: totalSteps,
                pendingDecisions: pendingCount,
                transportBadge: transportBadge
            )
            await CoByteLiveActivityController.shared.syncActivity(attributes: attributes, state: state)
            return
        }

        if let trackedThreadId = CoByteLiveActivityController.shared.activeThreadId {
            let finishedThread = sourceThreads.first(where: { $0.id == trackedThreadId })
            let finalState = CoByteRunActivityAttributes.ContentState(
                threadTitle: finishedThread?.title ?? L10n.tr("CoByte Run", zh: "CoByte 任务"),
                phase: CoByteRunActivityPhase.completed.rawValue,
                statusLine: L10n.tr("Run completed", zh: "运行已完成"),
                completedSteps: 1,
                totalSteps: 1,
                pendingDecisions: 0,
                transportBadge: transportBadge
            )
            await CoByteLiveActivityController.shared.endActivity(
                threadId: trackedThreadId,
                finalState: finalState,
                dismissalPolicy: .after(90)
            )
        }
    }
}

// MARK: - Ecosystem Support Models & Sheets

private struct IncomingPairingRequest: Identifiable {
    let id = UUID()
    let rawLink: String
}

private struct ShareInboxBatch: Identifiable {
    let id = UUID()
    let payloads: [SharedInboxPayload]
}

/// Pre-filled pairing flow presented when the app is opened via a `cobyte-relay://` or `#code=` deep link.
private struct DeepLinkPairingSheet: View {
    let initialLink: String
    let sessionKeychain: SessionKeychain
    let connectionManager: AppConnectionManager
    let isAddingAdditionalHost: Bool
    let onCompletePairing: (RemoteSession, RemoteInvite) -> Void
    let onRelaySessionEstablished: (RelayClientConnector, RemoteSession, RelayPairingLink) -> Void
    let onDismiss: () -> Void

    @ObservedObject private var language = AppLanguageController.shared
    @State private var inviteLinkInput: String
    @State private var parsedLink: RelayPairingLink?
    @State private var activeConnector: RelayClientConnector?
    @State private var pendingPair: KeyDerivation.PairResult?
    @State private var isPairing = false
    @State private var isConfirming = false
    @State private var statusMessage: LocalizedBannerMessage?
    @State private var errorMessage: LocalizedBannerMessage?
    @State private var showFullPairingView = false

    init(
        initialLink: String,
        sessionKeychain: SessionKeychain,
        connectionManager: AppConnectionManager,
        isAddingAdditionalHost: Bool,
        onCompletePairing: @escaping (RemoteSession, RemoteInvite) -> Void,
        onRelaySessionEstablished: @escaping (RelayClientConnector, RemoteSession, RelayPairingLink) -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.initialLink = initialLink
        self.sessionKeychain = sessionKeychain
        self.connectionManager = connectionManager
        self.isAddingAdditionalHost = isAddingAdditionalHost
        self.onCompletePairing = onCompletePairing
        self.onRelaySessionEstablished = onRelaySessionEstablished
        self.onDismiss = onDismiss
        _inviteLinkInput = State(initialValue: initialLink)
    }

    var body: some View {
        Group {
            if showFullPairingView {
                PairingView(
                    sessionKeychain: sessionKeychain,
                    connectionManager: connectionManager,
                    isAddingAdditionalHost: isAddingAdditionalHost,
                    onCompletePairing: onCompletePairing,
                    onRelaySessionEstablished: onRelaySessionEstablished,
                    onDismiss: onDismiss
                )
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        VStack(alignment: .leading, spacing: 8) {
                            HStack {
                                Label(L10n.tr("Incoming Pairing Link", zh: "收到配对链接"), systemImage: "link.badge.plus")
                                    .font(.headline)
                                Spacer()
                                if let parsedLink {
                                    TimelineView(.periodic(from: .now, by: 1.0)) { context in
                                        let nowMs = UInt64(max(0, context.date.timeIntervalSince1970 * 1000.0))
                                        Text(CoByteDateFormatters.shared.countdownString(untilMs: parsedLink.invite.expiresAt, nowMs: nowMs))
                                            .font(.caption2.weight(.semibold).monospacedDigit())
                                            .padding(.horizontal, 8)
                                            .padding(.vertical, 3)
                                            .background(Capsule().fill(Color.accentColor.opacity(0.16)))
                                            .foregroundStyle(Color.accentColor)
                                    }
                                }
                            }

                            TextField(L10n.tr("Pairing link", zh: "配对链接"), text: $inviteLinkInput)
                                .textFieldStyle(.roundedBorder)
                                .autocorrectionDisabled()
                                #if os(iOS)
                                .textInputAutocapitalization(.never)
                                #endif

                            if let parsedLink {
                                if let hostLabel = parsedLink.hostLabel, !hostLabel.isEmpty {
                                    Text(L10n.tr("Host: \(hostLabel)", zh: "主机：\(hostLabel)"))
                                        .font(.caption.weight(.medium))
                                }
                                Text(L10n.tr("Endpoint: \(parsedLink.endpointURL.absoluteString)", zh: "端点：\(parsedLink.endpointURL.absoluteString)"))
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }

                            HStack(spacing: 10) {
                                Button(L10n.tr("Reconnect Handshake", zh: "重新握手")) {
                                    Task { await startHandshake() }
                                }
                                .buttonStyle(.bordered)
                                .disabled(isPairing || isConfirming)

                                Button(L10n.tr("Open Full Pairing", zh: "打开完整配对页面")) {
                                    showFullPairingView = true
                                }
                                .buttonStyle(.borderless)
                                .font(.caption.weight(.semibold))
                            }
                        }
                        .padding(14)
                        .background(CoByteTheme.surfaceSecondary, in: RoundedRectangle(cornerRadius: 14))

                        VStack(alignment: .leading, spacing: 12) {
                            Text(L10n.tr("Verify 6-Digit SAS Code", zh: "核对 6 位 SAS 验证码"))
                                .font(.subheadline.weight(.semibold))

                            if let pendingPair {
                                VStack(spacing: 6) {
                                    Text(pendingPair.sas)
                                        .font(.system(size: 34, weight: .bold, design: .monospaced))
                                        .tracking(4)
                                        .textSelection(.enabled)
                                    Text("Base32: \(pendingPair.sasBase32)")
                                        .font(.system(.caption2, design: .monospaced))
                                        .foregroundStyle(.secondary)
                                }
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 10)
                                .background(CoByteTheme.surfacePrimary, in: RoundedRectangle(cornerRadius: 10))
                            } else if isPairing {
                                HStack(spacing: 8) {
                                    ProgressView()
                                    Text(L10n.tr("Contacting host over E2EE relay...", zh: "正在通过端到端加密中继连接主机…"))
                                        .font(.subheadline)
                                        .foregroundStyle(.secondary)
                                }
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 12)
                            } else {
                                Text(L10n.tr("Tap Reconnect Handshake to derive the 6-digit SAS code.", zh: "点击「重新握手」以生成 6 位 SAS 验证码。"))
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }

                            Button {
                                Task { await confirmSAS() }
                            } label: {
                                HStack(spacing: 6) {
                                    if isConfirming {
                                        ProgressView().controlSize(.small)
                                    }
                                    Text(L10n.tr("Codes Match — Confirm Pairing", zh: "验证码一致 — 确认配对"))
                                        .font(.subheadline.weight(.semibold))
                                }
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 4)
                            }
                            .buttonStyle(.borderedProminent)
                            .disabled(pendingPair == nil || activeConnector == nil || isPairing || isConfirming)
                        }
                        .padding(14)
                        .background(CoByteTheme.surfaceSecondary, in: RoundedRectangle(cornerRadius: 14))

                        if let statusMessage {
                            Text(statusMessage.text(in: language.resolvedLocale))
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                                .padding(12)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(CoByteTheme.surfaceSecondary, in: RoundedRectangle(cornerRadius: 12))
                        }

                        if let errorMessage {
                            Text(errorMessage.text(in: language.resolvedLocale))
                                .font(.footnote)
                                .foregroundStyle(.red)
                                .padding(12)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(Color.red.opacity(0.08), in: RoundedRectangle(cornerRadius: 12))
                        }
                    }
                    .padding(16)
                }
                .navigationTitle(isAddingAdditionalHost ? L10n.tr("Add Paired Host", zh: "添加已配对主机") : L10n.tr("Pair Device", zh: "配对设备"))
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button(L10n.tr("Close", zh: "关闭"), action: onDismiss)
                    }
                }
                .task {
                    await startHandshake()
                }
            }
        }
    }

    @MainActor
    private func startHandshake() async {
        isPairing = true
        errorMessage = nil
        statusMessage = nil
        defer { isPairing = false }

        do {
            let link = try RelayPairingLink.parse(inviteLinkInput)
            guard !link.isExpired() else {
                throw RelayPairingLinkError.expiredInvite
            }
            let connector = try RelayClientConnector(configuration: link.makeConfiguration())
            let result = try await connector.pair(invite: link.invite)
            parsedLink = link
            activeConnector = connector
            pendingPair = result
            CoByteHaptics.lightImpact()
            let target = link.hostLabel ?? link.endpointURL.host ?? link.endpointURL.absoluteString
            statusMessage = LocalizedBannerMessage(
                "PairHello accepted by \(target). Approve the matching SAS on the host, then confirm.",
                zh: "\(target) 已接受配对请求。请在主机端核对并批准一致的 SAS 验证码，然后确认。"
            )
        } catch {
            parsedLink = nil
            activeConnector = nil
            pendingPair = nil
            errorMessage = LocalizedBannerMessage(prefix: "Pairing failed", zh: "配对失败", error: error)
            CoByteHaptics.rigidError()
        }
    }

    @MainActor
    private func confirmSAS() async {
        guard let pendingPair, let connector = activeConnector, let parsedLink else { return }
        isConfirming = true
        errorMessage = nil
        defer { isConfirming = false }

        do {
            try await connector.confirmPairing(sas: pendingPair.sas)
            let hostId: String
            if let envId = parsedLink.environmentId?.trimmingCharacters(in: .whitespacesAndNewlines),
               !envId.isEmpty
            {
                hostId = envId
            } else {
                hostId = "host-\(pendingPair.session.deviceId)"
            }
            let hostLabel = parsedLink.hostLabel
                ?? parsedLink.endpointURL.host
                ?? L10n.tr("CoByte Host", zh: "CoByte 主机")

            let record = VaultHostRecord(
                hostId: hostId,
                label: hostLabel,
                environmentId: parsedLink.environmentId,
                relayURL: parsedLink.endpointURL,
                routeToken: parsedLink.routeToken,
                deviceToken: parsedLink.deviceToken,
                session: pendingPair.session
            )
            try await connectionManager.saveAndActivateHost(record, makeActive: true)
            CoByteHaptics.success()
            onRelaySessionEstablished(connector, pendingPair.session, parsedLink)
            onCompletePairing(pendingPair.session, parsedLink.invite)
            onDismiss()
        } catch RelayClientConnectorError.conflict(_) {
            errorMessage = LocalizedBannerMessage(
                "Confirm the matching 6-digit SAS on the host PC first, then tap Confirm Pairing again.",
                zh: "请先在电脑主机端确认一致的 6 位 SAS 验证码，然后再点击「确认配对」。"
            )
            CoByteHaptics.warning()
        } catch {
            errorMessage = LocalizedBannerMessage(prefix: "Confirmation failed", zh: "确认失败", error: error)
            CoByteHaptics.rigidError()
        }
    }
}

/// Sheet consuming pending `ShareInboxQueue` items from the iOS Share Extension, uploading staged files over E2EE
/// into either an existing thread or a newly created thread.
private struct ShareInboxComposerSheet: View {
    enum DestinationMode: String, CaseIterable, Identifiable {
        case existingThread = "existing"
        case newThread = "new"

        var id: String { rawValue }
    }

    let payloads: [SharedInboxPayload]
    let projects: [ProjectSummary]
    let threads: [ThreadSummary]
    let activeThreadId: String?
    let defaultProjectId: String?
    let connector: RelayClientConnector?
    let deviceAccess: String?
    let onInsertIntoDraft: (ThreadSummary, String) -> Void
    let onSentToThread: (ThreadSummary) -> Void
    let onOpenFullNewThreadSheet: (String) -> Void
    let onDiscard: () -> Void

    @ObservedObject private var language = AppLanguageController.shared
    @State private var destinationMode: DestinationMode
    @State private var selectedThreadId: String
    @State private var selectedProjectId: String
    @State private var newThreadTitle = ""
    @State private var promptText: String
    @State private var isSubmitting = false
    @State private var uploadProgressText: LocalizedBannerMessage?
    @State private var errorMessage: LocalizedBannerMessage?

    private var allAttachments: [SharedInboxFile] {
        payloads.flatMap(\.attachments)
    }

    init(
        payloads: [SharedInboxPayload],
        projects: [ProjectSummary],
        threads: [ThreadSummary],
        activeThreadId: String?,
        defaultProjectId: String?,
        connector: RelayClientConnector?,
        deviceAccess: String?,
        onInsertIntoDraft: @escaping (ThreadSummary, String) -> Void,
        onSentToThread: @escaping (ThreadSummary) -> Void,
        onOpenFullNewThreadSheet: @escaping (String) -> Void,
        onDiscard: @escaping () -> Void
    ) {
        self.payloads = payloads
        self.projects = projects
        self.threads = threads
        self.activeThreadId = activeThreadId
        self.defaultProjectId = defaultProjectId
        self.connector = connector
        self.deviceAccess = deviceAccess
        self.onInsertIntoDraft = onInsertIntoDraft
        self.onSentToThread = onSentToThread
        self.onOpenFullNewThreadSheet = onOpenFullNewThreadSheet
        self.onDiscard = onDiscard

        let combined = payloads
            .map(\.formattedPromptText)
            .filter { !$0.isEmpty }
            .joined(separator: "\n\n")
        _promptText = State(initialValue: combined)

        let preferredThreadId = activeThreadId ?? threads.first?.id ?? ""
        _selectedThreadId = State(initialValue: preferredThreadId)
        _selectedProjectId = State(initialValue: defaultProjectId ?? projects.first?.id ?? "")
        _destinationMode = State(initialValue: preferredThreadId.isEmpty ? .newThread : .existingThread)
    }

    private var selectedThread: ThreadSummary? {
        threads.first(where: { $0.id == selectedThreadId })
    }

    var body: some View {
        NavigationStack {
            Form {
                if let errorMessage {
                    Section {
                        Text(errorMessage.text(in: language.resolvedLocale))
                            .font(.footnote)
                            .foregroundStyle(.red)
                    }
                }

                Section(L10n.tr("Destination", zh: "发送目标")) {
                    Picker(L10n.tr("Target", zh: "目标类型"), selection: $destinationMode) {
                        Text(L10n.tr("Existing Thread", zh: "已有对话")).tag(DestinationMode.existingThread)
                        Text(L10n.tr("New Thread", zh: "新建对话")).tag(DestinationMode.newThread)
                    }
                    .pickerStyle(.segmented)
                    .disabled(threads.isEmpty)

                    if destinationMode == .existingThread, !threads.isEmpty {
                        Picker(L10n.tr("Thread", zh: "对话"), selection: $selectedThreadId) {
                            ForEach(threads.prefix(20)) { thread in
                                Text(thread.title).tag(thread.id)
                            }
                        }
                    } else {
                        if !projects.isEmpty {
                            Picker(L10n.tr("Project", zh: "项目"), selection: $selectedProjectId) {
                                ForEach(projects) { project in
                                    Text(project.title).tag(project.id)
                                }
                            }
                        }
                        TextField(L10n.tr("Thread title (optional)", zh: "对话标题（可选）"), text: $newThreadTitle)
                        Button {
                            onOpenFullNewThreadSheet(promptText)
                        } label: {
                            Label(L10n.tr("Configure Branch / Worktree in New Thread", zh: "在新建对话中配置分支 / Worktree"), systemImage: "arrow.triangle.branch")
                                .font(.footnote)
                        }
                    }
                }

                Section(L10n.tr("Shared Prompt", zh: "分享内容")) {
                    TextField(L10n.tr("Add instructions for CoByte...", zh: "为 CoByte 添加说明…"), text: $promptText, axis: .vertical)
                        .lineLimit(3...8)
                }

                if !allAttachments.isEmpty {
                    Section(L10n.tr("Shared Attachments (\(allAttachments.count))", zh: "分享的附件（\(allAttachments.count)）")) {
                        ForEach(allAttachments) { file in
                            HStack(spacing: 10) {
                                Image(systemName: file.mimeType.hasPrefix("image/") ? "photo.fill" : "doc.fill")
                                    .foregroundStyle(Color.accentColor)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(file.fileName)
                                        .font(.subheadline)
                                        .lineLimit(1)
                                    Text(file.mimeType)
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                }

                if let uploadProgressText {
                    Section {
                        HStack(spacing: 10) {
                            ProgressView()
                                .controlSize(.small)
                            Text(uploadProgressText.text(in: language.resolvedLocale))
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                    }
                }

                if destinationMode == .existingThread,
                   allAttachments.isEmpty,
                   let thread = selectedThread
                {
                    Section {
                        Button {
                            onInsertIntoDraft(thread, promptText)
                        } label: {
                            Label(L10n.tr("Insert into Composer Draft Instead", zh: "改为插入到输入框草稿"), systemImage: "square.and.pencil")
                        }
                        .disabled(isSubmitting || promptText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
            }
            .navigationTitle(L10n.tr("Shared to CoByte", zh: "分享至 CoByte"))
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.tr("Discard", zh: "丢弃"), role: .destructive, action: onDiscard)
                        .disabled(isSubmitting)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        Task { await submitSharedContent() }
                    } label: {
                        if isSubmitting {
                            ProgressView().controlSize(.small)
                        } else {
                            Text(L10n.tr("Send", zh: "发送")).fontWeight(.semibold)
                        }
                    }
                    .disabled(
                        isSubmitting
                            || connector == nil
                            || deviceAccess == "read"
                            || (promptText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && allAttachments.isEmpty)
                    )
                }
            }
        }
    }

    @MainActor
    private func submitSharedContent() async {
        guard let connector, !isSubmitting else { return }
        isSubmitting = true
        errorMessage = nil
        uploadProgressText = nil
        defer {
            isSubmitting = false
            uploadProgressText = nil
        }

        do {
            var attachmentIds: [String] = []
            for (index, file) in allAttachments.enumerated() {
                uploadProgressText = LocalizedBannerMessage(
                    "Encrypting & uploading \(file.fileName) (\(index + 1)/\(allAttachments.count))...",
                    zh: "正在加密并上传 \(file.fileName)（\(index + 1)/\(allAttachments.count)）…"
                )
                let data = try ShareInboxQueue.shared.readAttachmentData(for: file)
                let result = try await connector.uploadAttachment(
                    fileName: file.fileName,
                    mimeType: file.mimeType,
                    data: data
                )
                attachmentIds.append(result.attachmentId)
            }

            let trimmedPrompt = promptText.trimmingCharacters(in: .whitespacesAndNewlines)
            let finalText = trimmedPrompt.isEmpty
                ? L10n.tr("Shared \(allAttachments.count) attachment(s).", zh: "已分享 \(allAttachments.count) 个附件。")
                : trimmedPrompt

            if destinationMode == .existingThread, let thread = selectedThread {
                uploadProgressText = LocalizedBannerMessage("Sending message...", zh: "正在发送消息…")
                _ = try await connector.sendMessage(
                    threadId: thread.id,
                    text: finalText,
                    attachmentIds: attachmentIds.isEmpty ? nil : attachmentIds
                )
                CoByteHaptics.success()
                onSentToThread(thread)
                return
            }

            uploadProgressText = LocalizedBannerMessage("Creating thread...", zh: "正在创建对话…")
            let trimmedTitle = newThreadTitle.trimmingCharacters(in: .whitespacesAndNewlines)
            let createdReply = try await connector.createThread(
                projectId: selectedProjectId.isEmpty ? nil : selectedProjectId,
                title: trimmedTitle.isEmpty ? nil : trimmedTitle
            )
            _ = try await connector.sendMessage(
                threadId: createdReply.threadId,
                text: finalText,
                attachmentIds: attachmentIds.isEmpty ? nil : attachmentIds
            )
            let createdSummary = ThreadSummary(
                id: createdReply.threadId,
                projectId: createdReply.projectId ?? selectedProjectId,
                title: createdReply.title ?? (trimmedTitle.isEmpty ? L10n.tr("Shared Thread", zh: "分享的对话") : trimmedTitle),
                preview: finalText,
                isRunning: true,
                updatedAtMs: UInt64(max(0, Date().timeIntervalSince1970 * 1000.0)),
                runtimeMode: createdReply.runtimeMode
            )
            CoByteHaptics.success()
            onSentToThread(createdSummary)
        } catch {
            errorMessage = LocalizedBannerMessage(prefix: "Could not send shared content", zh: "无法发送分享内容", error: error)
            CoByteHaptics.rigidError()
        }
    }
}
