import CoByteCore
import CoBytePluginUI
import Combine
import Foundation
import SwiftUI

public struct StreamMessage: Identifiable, Hashable, Sendable {
    public enum Role: String, Hashable, Sendable {
        case user
        case assistant
        case system
    }

    public let id: String
    public let role: Role
    public let text: String
    public let attachments: [RelayAttachmentItem]
    public let createdAtMs: UInt64?
    public let turnId: String?

    public init(
        id: String = UUID().uuidString,
        role: Role,
        text: String,
        attachments: [RelayAttachmentItem] = [],
        createdAtMs: UInt64? = nil,
        turnId: String? = nil
    ) {
        self.id = id
        self.role = role
        self.text = text
        self.attachments = attachments
        self.createdAtMs = createdAtMs
        self.turnId = turnId
    }

    public init(from item: RelayThreadMessageItem) {
        let resolvedRole: Role
        switch item.role.lowercased() {
        case "user":
            resolvedRole = .user
        case "assistant":
            resolvedRole = .assistant
        default:
            resolvedRole = .system
        }
        self.init(
            id: item.id,
            role: resolvedRole,
            text: item.text,
            attachments: item.attachments ?? [],
            createdAtMs: item.createdAtMs,
            turnId: item.turnId
        )
    }

    public func toRelayItem() -> RelayThreadMessageItem {
        RelayThreadMessageItem(
            id: id,
            role: role.rawValue,
            text: text,
            attachments: attachments.isEmpty ? nil : attachments,
            createdAtMs: createdAtMs,
            turnId: turnId
        )
    }
}

public struct ApprovalPrompt: Identifiable, Hashable, Sendable {
    public let id: String
    public let text: String
    public let isHostApproval: Bool

    public init(id: String, text: String, isHostApproval: Bool = false) {
        self.id = id
        self.text = text
        self.isHostApproval = isHostApproval
    }

    public init?(from card: RelayPendingCard) {
        guard card.kind == "approval" else { return nil }
        self.init(id: card.id, text: card.text, isHostApproval: false)
    }

    public init?(from hostApproval: RelayHostApprovalItem) {
        guard hostApproval.status == "pending" else { return nil }
        self.init(id: hostApproval.requestId, text: hostApproval.summary, isHostApproval: true)
    }
}

private struct BottomSentinelMaxYKey: PreferenceKey {
    static var defaultValue: CGFloat = .infinity
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = nextValue()
    }
}

public struct MessageStreamView: View {
    @ObservedObject private var language = AppLanguageController.shared

    public let threadId: String?
    public let threadTitle: String
    public let messages: [StreamMessage]
    public let pendingApprovals: [ApprovalPrompt]
    public let initialRuntimeMode: String?
    public let initialModel: RelayModelSummary?
    public let initialCoordinator: RelayCoordinatorSummary?
    public let availableModels: [RelayAvailableModel]
    public let coordinatorTemplates: [RelayCoordinatorTemplateItem]
    public let deviceAccess: String?
    public let childThreads: [ThreadSummary]
    public let isChildThread: Bool
    public let connector: RelayClientConnector?
    public let connectionManager: AppConnectionManager?
    public let projectId: String?
    public let projectTitle: String?
    public let worktreePath: String?
    public let branch: String?
    public let draftStore: ComposerDraftStore?
    public let snapshotCache: LocalSnapshotCache
    public let cacheScope: String
    public let pushPreferences: PushNotificationPreferences
    public let onSendMessage: (String) -> Void
    public let onRespondApproval: ((ApprovalPrompt, Bool) -> Void)?
    public let onSelectChildThread: ((ThreadSummary) -> Void)?
    public let onThreadsUpdated: (([ThreadSummary]) -> Void)?
    public let onCatalogSynced: (([RelayAvailableModel], [RelayCoordinatorTemplateItem]) -> Void)?
    public let onOpenWorkbench: ((CoByteWorkbenchTab, String?, String?) -> Void)?

    @Environment(\.scenePhase) private var scenePhase
    @FocusState private var isComposerFocused: Bool

    @State private var draftText = ""
    @State private var syncedMessages: [StreamMessage] = []
    @State private var syncedTurnItems: [RelayTurnItem] = []
    @State private var cachedCards: [RelayPendingCard] = []
    @State private var cachedHostApprovals: [RelayHostApprovalItem] = []
    @State private var queuedMessages: [RelayQueuedMessageItem] = []
    @State private var syncedChildThreads: [ThreadSummary]
    @State private var hasLoadedChildThreads = false
    @State private var hasHydratedThread = false
    @State private var historyCursor: String?
    @State private var isLoadingOlderHistory = false

    @State private var currentRuntimeMode: String
    @State private var currentModel: RelayModelSummary?
    @State private var currentCoordinator: RelayCoordinatorSummary?
    @State private var syncedModels: [RelayAvailableModel]
    @State private var syncedTemplates: [RelayCoordinatorTemplateItem]
    @State private var currentDeviceAccess: String?
    @State private var lastThreadSequence: UInt64 = 0
    @State private var lastApprovalVersion: UInt64?

    @State private var isLoading = false
    @State private var isThreadRunning = false
    @State private var isStoppingThread = false
    @State private var isSending = false
    @State private var isUpdatingControl = false
    @State private var resolvingDecisionIds: Set<String> = []
    @State private var observedOutboxItems: [PersistentOutboxItem] = []
    @State private var errorMessage: LocalizedBannerMessage?

    // Scroll pinning state (strict < 80pt threshold)
    @State private var isPinnedToBottom = true
    @State private var viewportHeight: CGFloat = 600

    // 40ms (~25 FPS) streaming delta coalescer state
    @State private var pendingDeltaMessages: [RelayThreadMessageItem]?
    @State private var deltaFlushTask: Task<Void, Never>?

    // Sheets & alerts
    @State private var isConfigSheetPresented = false
    @State private var isCollaborationSheetPresented = false
    @State private var isSubagentsSheetPresented = false
    @State private var isRefreshingSubagents = false
    @State private var checkpointPendingRollback: RelayTurnItem?
    @StateObject private var quickLookCoordinator = NativeQuickLookCoordinator()
    @State private var fallbackLightboxItem: RelayAttachmentItem?

    public init(
        threadId: String? = nil,
        threadTitle: String = "Messages",
        messages: [StreamMessage] = [],
        pendingApprovals: [ApprovalPrompt] = [],
        initialRuntimeMode: String? = nil,
        initialModel: RelayModelSummary? = nil,
        initialCoordinator: RelayCoordinatorSummary? = nil,
        availableModels: [RelayAvailableModel] = [],
        coordinatorTemplates: [RelayCoordinatorTemplateItem] = [],
        deviceAccess: String? = nil,
        childThreads: [ThreadSummary] = [],
        isChildThread: Bool = false,
        connector: RelayClientConnector? = nil,
        snapshotCache: LocalSnapshotCache = .shared,
        cacheScope: String = "default",
        pushPreferences: PushNotificationPreferences = .shared,
        onSendMessage: @escaping (String) -> Void = { _ in },
        onRespondApproval: ((ApprovalPrompt, Bool) -> Void)? = nil,
        onSelectChildThread: ((ThreadSummary) -> Void)? = nil,
        onThreadsUpdated: (([ThreadSummary]) -> Void)? = nil,
        onCatalogSynced: (([RelayAvailableModel], [RelayCoordinatorTemplateItem]) -> Void)? = nil,
        onUnpair: (() -> Void)? = nil,
        connectionManager: AppConnectionManager? = nil,
        projectId: String? = nil,
        projectTitle: String? = nil,
        worktreePath: String? = nil,
        branch: String? = nil,
        draftStore: ComposerDraftStore? = nil,
        onOpenWorkbench: ((CoByteWorkbenchTab, String?, String?) -> Void)? = nil
    ) {
        self.threadId = threadId
        self.threadTitle = threadTitle
        self.messages = messages
        self.pendingApprovals = pendingApprovals
        self.initialRuntimeMode = initialRuntimeMode
        self.initialModel = initialModel
        self.initialCoordinator = initialCoordinator
        self.availableModels = availableModels
        self.coordinatorTemplates = coordinatorTemplates
        self.deviceAccess = deviceAccess
        self.childThreads = childThreads
        self.isChildThread = isChildThread
        self.connector = connector
        self.connectionManager = connectionManager
        self.projectId = projectId
        self.projectTitle = projectTitle
        self.worktreePath = worktreePath
        self.branch = branch
        self.draftStore = draftStore
        self.snapshotCache = snapshotCache
        self.cacheScope = cacheScope
        self.pushPreferences = pushPreferences
        self.onSendMessage = onSendMessage
        self.onRespondApproval = onRespondApproval
        self.onSelectChildThread = onSelectChildThread
        self.onThreadsUpdated = onThreadsUpdated
        self.onCatalogSynced = onCatalogSynced
        self.onOpenWorkbench = onOpenWorkbench
        _ = onUnpair

        // Zero synchronous disk I/O in init(); async hydration runs in `.task`.
        _syncedChildThreads = State(initialValue: childThreads)
        _currentRuntimeMode = State(initialValue: initialRuntimeMode ?? "approval-required")
        _currentModel = State(initialValue: initialModel)
        _currentCoordinator = State(initialValue: initialCoordinator)
        _syncedModels = State(initialValue: availableModels)
        _syncedTemplates = State(initialValue: coordinatorTemplates)
        _currentDeviceAccess = State(initialValue: deviceAccess)
    }

    private var effectiveConnector: RelayClientConnector? {
        connectionManager?.connector ?? connector
    }

    private var displayedMessages: [StreamMessage] {
        effectiveConnector != nil ? syncedMessages : messages
    }

    private var displayedCards: [RelayPendingCard] {
        if effectiveConnector != nil {
            return cachedCards
        }
        return pendingApprovals
            .filter { !$0.isHostApproval }
            .map { RelayPendingCard(id: $0.id, kind: "approval", text: $0.text) }
    }

    private var displayedHostApprovals: [RelayHostApprovalItem] {
        if effectiveConnector != nil {
            return cachedHostApprovals.filter { $0.status == "pending" }
        }
        return pendingApprovals
            .filter(\.isHostApproval)
            .map {
                RelayHostApprovalItem(
                    requestId: $0.id,
                    kind: "host",
                    pluginId: "core",
                    riskLevel: "high",
                    summary: $0.text,
                    status: "pending"
                )
            }
    }

    private var displayedChildThreads: [ThreadSummary] {
        hasLoadedChildThreads ? syncedChildThreads : childThreads
    }

    private var visibleOutboxItems: [PersistentOutboxItem] {
        guard let connectionManager, let threadId, !threadId.isEmpty else { return [] }
        let syncedIds = Set(syncedMessages.map(\.id))
        let hostId = connectionManager.activeHost?.hostId
        let source = observedOutboxItems.isEmpty
            ? connectionManager.outboxItems(forThreadId: threadId)
            : observedOutboxItems.filter { $0.threadId == threadId && (hostId == nil || $0.hostId == hostId) }
        return source.filter { item in
            guard item.op == "message.send" else { return false }
            if item.status == .sent && syncedIds.contains(item.commandId) {
                return false
            }
            return item.status != .sent
        }
    }

    private var hasRunningChildThread: Bool {
        displayedChildThreads.contains(where: \.isRunning)
    }

    private var isWorkInProgress: Bool {
        isThreadRunning || hasRunningChildThread
    }

    private var isSupervisedDeviceBlockedByThreadPermission: Bool {
        guard currentDeviceAccess == "chat" else { return false }
        return CollaborationPolicy.isRuntimeModeAbove(currentRuntimeMode, ceiling: "approval-required")
    }

    private var isReadOnlyDevice: Bool {
        currentDeviceAccess == "read"
    }

    private var activeModels: [RelayAvailableModel] {
        syncedModels.isEmpty ? availableModels : syncedModels
    }

    private var activeTemplates: [RelayCoordinatorTemplateItem] {
        syncedTemplates.isEmpty ? coordinatorTemplates : syncedTemplates
    }

    private var modelSummaryLabel: String {
        let modelName = currentModel?.model ?? L10n.tr("Model", zh: "模型")
        if let effort = currentModel?.reasoningEffort, !effort.isEmpty {
            return "\(modelName) · \(effort)"
        }
        return modelName
    }

    private var permissionLabel: String {
        CollaborationPolicy.RuntimePermissionOption.threadLabel(for: currentRuntimeMode)
    }

    private var scrollBottomSignature: String {
        let last = displayedMessages.last
        return "\(displayedMessages.count)::\(last?.id ?? "")::\(last?.text.count ?? 0)::\(syncedTurnItems.count)::\(visibleOutboxItems.count)::\(isWorkInProgress ? 1 : 0)"
    }

    private var streamTaskKey: String {
        let hostKey = connectionManager?.activeHost?.hostId
            ?? connector.map { String(describing: ObjectIdentifier($0)) }
            ?? "static"
        return "\(hostKey)::\(threadId ?? "none")"
    }

    public var body: some View {
        VStack(spacing: 0) {
            if let errorMessage {
                HStack(spacing: 8) {
                    Text(errorMessage.text(in: language.resolvedLocale))
                        .font(.footnote)
                        .foregroundStyle(.red)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if effectiveConnector != nil {
                        Button(L10n.tr("Retry", zh: "重试")) {
                            Task { _ = await refreshThreadState(forceFull: false) }
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.mini)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 6)
                .background(Color.red.opacity(0.08))
            }

            if isSupervisedDeviceBlockedByThreadPermission {
                Text(
                    L10n.tr(
                        "This thread uses \(permissionLabel) permissions. Pair with Full control on desktop or create a supervised thread to send messages.",
                        zh: "当前会话使用「\(permissionLabel)」权限。请在桌面端以完全控制模式配对，或新建受监管会话以发送消息。"
                    )
                )
                .font(.caption)
                .foregroundStyle(.orange)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 16)
                .padding(.vertical, 6)
                .background(Color.orange.opacity(0.1))
            }

            // Full-Width 120Hz Block-Frozen Message Stream
            GeometryReader { outerGeo in
                ScrollViewReader { proxy in
                    ZStack(alignment: .bottom) {
                        ScrollView {
                            LazyVStack(alignment: .leading, spacing: 14) {
                                // Earlier History Pagination Trigger
                                if effectiveConnector != nil, let cursor = historyCursor, !cursor.isEmpty {
                                    HStack {
                                        Spacer()
                                        Button {
                                            Task { await loadOlderHistory(cursor: cursor, proxy: proxy) }
                                        } label: {
                                            if isLoadingOlderHistory {
                                                HStack(spacing: 6) {
                                                    ProgressView().controlSize(.small)
                                                    Text(L10n.tr("Loading earlier messages...", zh: "正在加载更早的消息..."))
                                                }
                                                .font(.caption)
                                            } else {
                                                Label(L10n.tr("Load Earlier Messages", zh: "加载更早的消息"), systemImage: "arrow.up.circle")
                                                    .font(.caption.weight(.medium))
                                            }
                                        }
                                        .buttonStyle(.bordered)
                                        .controlSize(.small)
                                        .disabled(isLoadingOlderHistory)
                                        Spacer()
                                    }
                                    .padding(.bottom, 4)
                                }

                                if isLoading && !hasHydratedThread && displayedMessages.isEmpty {
                                    HStack(spacing: 10) {
                                        ProgressView()
                                        Text(L10n.tr("Syncing conversation...", zh: "正在同步会话..."))
                                            .foregroundStyle(.secondary)
                                    }
                                    .padding(.vertical, 12)
                                } else if displayedMessages.isEmpty && visibleOutboxItems.isEmpty {
                                    VStack(alignment: .leading, spacing: 6) {
                                        Text(L10n.tr("Ready to collaborate.", zh: "随时开始协作。"))
                                            .font(.headline)
                                        Text(L10n.tr("Type a prompt, use / for commands, or @ to cite project files.", zh: "输入提示词，使用 / 调用命令，或使用 @ 引用项目文件。"))
                                            .font(.subheadline)
                                            .foregroundStyle(.secondary)
                                    }
                                    .padding(.vertical, 16)
                                } else {
                                    ForEach(displayedMessages) { message in
                                        fullWidthMessageRow(message)
                                            .id(message.id)
                                    }

                                    if !syncedTurnItems.isEmpty {
                                        TurnItemsTimelineView(
                                            items: syncedTurnItems,
                                            onOpenGitDiff: { filePath in
                                                onOpenWorkbench?(.gitDiff, filePath, nil)
                                            },
                                            onOpenTerminal: {
                                                onOpenWorkbench?(.terminal, nil, nil)
                                            },
                                            onOpenHtmlArtifact: { html in
                                                onOpenWorkbench?(.htmlArtifact, nil, html)
                                            },
                                            onRollbackCheckpoint: { checkpoint in
                                                checkpointPendingRollback = checkpoint
                                            },
                                            onQuoteText: { quoted in
                                                appendQuoteToDraft(quoted)
                                            }
                                        )
                                        .id("cobyte-turn-items-tail")
                                    }

                                    ForEach(visibleOutboxItems) { outboxItem in
                                        OutboxMessageRowView(
                                            item: outboxItem,
                                            onRetry: { cmdId in
                                                Task { await retryOutboxItem(cmdId) }
                                            },
                                            onDiscard: { cmdId in
                                                Task { await discardOutboxItem(cmdId) }
                                            }
                                        )
                                        .id("outbox-\(outboxItem.commandId)")
                                    }

                                    if isWorkInProgress {
                                        HStack(spacing: 8) {
                                            ProgressView().controlSize(.small)
                                            Text(
                                                isThreadRunning
                                                    ? L10n.tr("Working...", zh: "正在处理...")
                                                    : L10n.tr("Collaborating across subtasks...", zh: "正在跨子任务协作...")
                                            )
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                        }
                                        .padding(.vertical, 4)
                                        .id("cobyte-running-indicator")
                                    }
                                }

                                // Bottom Sentinel tracking scroll pin threshold (< 80pt)
                                Color.clear
                                    .frame(height: 1)
                                    .id("cobyte-bottom-sentinel")
                                    .background(
                                        GeometryReader { sentinelGeo in
                                            Color.clear.preference(
                                                key: BottomSentinelMaxYKey.self,
                                                value: sentinelGeo.frame(in: .named("cobyte-stream-scroll")).maxY
                                            )
                                        }
                                    )
                            }
                            .padding(.horizontal, 16)
                            .padding(.vertical, 12)
                        }
                        .coordinateSpace(name: "cobyte-stream-scroll")
                        .scrollDismissesKeyboard(.interactively)
                        .refreshable {
                            _ = await refreshThreadState(forceFull: true)
                        }
                        .onPreferenceChange(BottomSentinelMaxYKey.self) { sentinelMaxY in
                            let distanceFromBottom = sentinelMaxY - viewportHeight
                            let nextPinned = distanceFromBottom <= 80
                            if isPinnedToBottom != nextPinned {
                                isPinnedToBottom = nextPinned
                            }
                        }
                        .onChange(of: scrollBottomSignature) { _, _ in
                            guard !isLoadingOlderHistory, isPinnedToBottom else { return }
                            proxy.scrollTo("cobyte-bottom-sentinel", anchor: .bottom)
                        }

                        // Floating "↓ Jump to Live" Pill when scrolled up
                        if !isPinnedToBottom && !displayedMessages.isEmpty {
                            Button {
                                CoByteHaptics.selection()
                                isPinnedToBottom = true
                                withAnimation(.easeOut(duration: 0.22)) {
                                    proxy.scrollTo("cobyte-bottom-sentinel", anchor: .bottom)
                                }
                            } label: {
                                Label(
                                    isWorkInProgress ? L10n.tr("Jump to Live", zh: "跳至实时输出") : L10n.tr("Latest", zh: "最新消息"),
                                    systemImage: "arrow.down"
                                )
                                .font(.caption.weight(.semibold))
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 8)
                                    .background(Capsule().fill(Color.accentColor))
                                    .foregroundStyle(.white)
                                    .shadow(color: Color.black.opacity(0.18), radius: 6, y: 2)
                            }
                            .buttonStyle(.plain)
                            .padding(.bottom, 12)
                            .transition(.move(edge: .bottom).combined(with: .opacity))
                        }
                    }
                    .onAppear {
                        viewportHeight = outerGeo.size.height
                    }
                    .onChange(of: outerGeo.size.height) { _, nextHeight in
                        viewportHeight = nextHeight
                    }
                }
            }

            // Mutually Exclusive Pending Decision Tray (36pt bar when keyboard is focused)
            DecisionTrayView(
                cards: displayedCards,
                hostApprovals: displayedHostApprovals,
                resolvingIds: resolvingDecisionIds,
                isCollapsedForKeyboard: isComposerFocused,
                onRequestExpand: {
                    isComposerFocused = false
                    CoByteClipboard.dismissKeyboard()
                },
                onRespondApproval: { card, allow in
                    Task { await respondToToolApproval(card, allow: allow) }
                },
                onRespondQuestion: { card, answers in
                    Task { await respondToQuestionCard(card, answers: answers) }
                },
                onRespondSecret: { card, values, cancelled in
                    Task { await respondToSecretCard(card, values: values, cancelled: cancelled) }
                },
                onRespondHostApproval: { item, approve in
                    Task { await respondToHostApprovalCard(item, approve: approve) }
                }
            )

            // Super Composer
            SuperComposerView(
                draftText: $draftText,
                isFocused: $isComposerFocused,
                projectId: projectId,
                worktreePath: worktreePath,
                threadId: threadId,
                cacheScope: cacheScope,
                modelSummaryLabel: modelSummaryLabel,
                permissionLabel: permissionLabel,
                queuedCount: queuedMessages.count,
                isWorkInProgress: isWorkInProgress,
                isSending: isSending,
                isStopping: isStoppingThread,
                isDisabled: isReadOnlyDevice || isSupervisedDeviceBlockedByThreadPermission,
                disabledPlaceholder: isReadOnlyDevice
                    ? L10n.tr("Read-only pairing", zh: "只读配对")
                    : L10n.tr("Permission restricted", zh: "权限受限"),
                connector: effectiveConnector,
                onSend: { text, attachmentIds in
                    submitComposerMessage(text: text, attachmentIds: attachmentIds)
                },
                onStopRun: {
                    Task { await stopActiveRun() }
                },
                onOpenConfigSheet: {
                    isConfigSheetPresented = true
                },
                onOpenWorkbench: onOpenWorkbench != nil ? { tab in
                    onOpenWorkbench?(tab, nil, nil)
                } : nil
            )
        }
        .navigationTitle(threadTitle == "Messages" ? L10n.tr("Messages", zh: "消息") : threadTitle)
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        #endif
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                if !displayedChildThreads.isEmpty, onSelectChildThread != nil {
                    Button {
                        CoByteHaptics.selection()
                        isSubagentsSheetPresented = true
                        Task { await refreshChildThreads() }
                    } label: {
                        HStack(spacing: 4) {
                            if hasRunningChildThread {
                                Circle().fill(Color.green).frame(width: 6, height: 6)
                            }
                            Image(systemName: "square.stack.3d.up")
                            Text("\(displayedChildThreads.count)")
                                .font(.caption.monospacedDigit())
                        }
                    }
                    .accessibilityLabel(L10n.tr("Subagents", zh: "子代理"))
                }

                if let onOpenWorkbench {
                    Button {
                        CoByteHaptics.detentSnap()
                        isComposerFocused = false
                        onOpenWorkbench(.gitDiff, nil, nil)
                    } label: {
                        Image(systemName: "wrench.and.screwdriver")
                    }
                    .accessibilityLabel(L10n.tr("Open Workbench", zh: "打开工作台"))
                }
            }
        }
        .sheet(isPresented: $isConfigSheetPresented) {
            ComposerConfigSheetView(
                threadId: threadId,
                currentRuntimeMode: currentRuntimeMode,
                currentModel: currentModel,
                currentCoordinator: currentCoordinator,
                availableModels: activeModels,
                deviceAccess: currentDeviceAccess,
                childThreadCount: displayedChildThreads.count,
                hasRunningChildThread: hasRunningChildThread,
                queuedMessages: queuedMessages,
                isUpdatingControl: isUpdatingControl,
                onUpdateRuntimeMode: { nextMode in
                    Task { await updateRuntimeMode(nextMode) }
                },
                onUpdateModel: { chosen, effort in
                    isConfigSheetPresented = false
                    Task { await updateModel(chosen, reasoningEffort: effort) }
                },
                onOpenCollaboration: {
                    isConfigSheetPresented = false
                    Task { @MainActor in
                        try? await Task.sleep(nanoseconds: 180_000_000)
                        isCollaborationSheetPresented = true
                    }
                },
                onOpenSubagents: onSelectChildThread != nil ? {
                    isConfigSheetPresented = false
                    Task { @MainActor in
                        try? await Task.sleep(nanoseconds: 180_000_000)
                        isSubagentsSheetPresented = true
                        await refreshChildThreads()
                    }
                } : nil,
                onManageQueue: { action, item, editedText, beforeRunId in
                    Task { await handleQueueAction(action: action, item: item, text: editedText, beforeRunId: beforeRunId) }
                },
                onClose: { isConfigSheetPresented = false }
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $isCollaborationSheetPresented) {
            CollaborationSheetView(
                currentCoordinator: currentCoordinator,
                templates: activeTemplates,
                parentRuntimeMode: currentRuntimeMode,
                deviceAccess: currentDeviceAccess,
                childThreadCount: displayedChildThreads.count,
                hasRunningChildThread: hasRunningChildThread,
                isSaving: isUpdatingControl,
                onApply: { update in
                    isCollaborationSheetPresented = false
                    Task { await applyCoordinatorUpdate(update) }
                },
                onOpenSubagents: onSelectChildThread != nil ? {
                    isCollaborationSheetPresented = false
                    Task { @MainActor in
                        try? await Task.sleep(nanoseconds: 200_000_000)
                        isSubagentsSheetPresented = true
                        await refreshChildThreads()
                    }
                } : nil,
                onCancel: { isCollaborationSheetPresented = false }
            )
        }
        .sheet(isPresented: $isSubagentsSheetPresented) {
            subagentsSheet
        }
        .sheet(item: $quickLookCoordinator.activeItem) { previewItem in
            NativeQuickLookSheetView(item: previewItem) {
                quickLookCoordinator.dismissAndCleanup()
            }
        }
        .sheet(item: $fallbackLightboxItem) { item in
            MediaLightboxSheetView(
                item: item,
                threadId: threadId ?? "",
                cacheScope: cacheScope,
                connector: effectiveConnector,
                onClose: { fallbackLightboxItem = nil }
            )
        }
        .alert(
            L10n.tr("Rollback to Checkpoint?", zh: "回滚到检查点？"),
            isPresented: Binding(
                get: { checkpointPendingRollback != nil },
                set: { if !$0 { checkpointPendingRollback = nil } }
            ),
            presenting: checkpointPendingRollback
        ) { checkpoint in
            Button(L10n.tr("Cancel", zh: "取消"), role: .cancel) { checkpointPendingRollback = nil }
            Button(L10n.tr("Rollback", zh: "回滚"), role: .destructive) {
                checkpointPendingRollback = nil
                Task { await rollbackToCheckpoint(checkpoint) }
            }
        } message: { checkpoint in
            Text(
                L10n.tr(
                    "Restore workspace files to checkpoint \"\(checkpoint.title)\"? Uncommitted changes after this checkpoint may be reverted.",
                    zh: "要将工作区文件恢复到检查点“\(checkpoint.title)”吗？此检查点之后未提交的更改可能会被还原。"
                )
            )
        }
        .onAppear {
            if let threadId, let draftStore {
                draftText = draftStore.draft(for: threadId)
            }
            updateForegroundPushFocus(isVisible: true)
            if let connectionManager, let threadId, !threadId.isEmpty {
                connectionManager.setWatchTarget(.thread(threadId), afterSequence: lastThreadSequence)
            }
        }
        .onDisappear {
            deltaFlushTask?.cancel()
            flushPendingDeltasNow()
            quickLookCoordinator.dismissAndCleanup()
            updateForegroundPushFocus(isVisible: false)
            if let connectionManager {
                connectionManager.setWatchTarget(.shell)
            }
        }
        .onChange(of: draftText) { _, nextDraft in
            if let threadId, let draftStore {
                draftStore.setDraft(nextDraft, for: threadId)
            }
        }
        .onReceive(
            draftStore?.objectWillChange.eraseToAnyPublisher()
                ?? Empty<Void, Never>().eraseToAnyPublisher()
        ) { _ in
            guard let threadId, let draftStore else { return }
            let external = draftStore.draft(for: threadId)
            if external != draftText {
                draftText = external
            }
        }
        .onReceive(
            connectionManager?.$outboxItems.eraseToAnyPublisher()
                ?? Empty<[PersistentOutboxItem], Never>().eraseToAnyPublisher()
        ) { items in
            observedOutboxItems = items
        }
        .onChange(of: scenePhase) { _, newPhase in
            updateForegroundPushFocus(isVisible: newPhase == .active)
            if newPhase == .active {
                Task { _ = await refreshThreadState(forceFull: false) }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: CoByteUINotifications.pushNotificationOpened)) { notification in
            guard notificationMatchesActiveHost(notification.userInfo) else { return }
            let pushedThreadId = (notification.userInfo?[CoByteUINotifications.threadIdUserInfoKey] as? String)?
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if pushedThreadId == nil || pushedThreadId?.isEmpty == true || pushedThreadId == threadId {
                Task { _ = await refreshThreadState(forceFull: false) }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: CoByteUINotifications.pushNotificationReceived)) { notification in
            guard notificationMatchesActiveHost(notification.userInfo) else { return }
            let pushedThreadId = (notification.userInfo?[CoByteUINotifications.threadIdUserInfoKey] as? String)?
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if pushedThreadId == nil || pushedThreadId?.isEmpty == true || pushedThreadId == threadId {
                Task { _ = await refreshThreadState(forceFull: false) }
            }
        }
        .task(id: streamTaskKey) {
            await hydrateAndObserveThread()
        }
    }

    // MARK: - Full-Width Message Row (Reclaims 80pt Width)

    @ViewBuilder
    private func fullWidthMessageRow(_ message: StreamMessage) -> some View {
        ContextualSwipeRow(
            actionTitle: L10n.tr("Quote", zh: "引用"),
            actionIcon: "quote.bubble.fill",
            actionTint: .accentColor,
            onAction: {
                CoByteHaptics.lightImpact()
                appendQuoteToDraft(message.text)
            }
        ) {
            if message.role == .user {
                HStack {
                    Spacer(minLength: 44)
                    VStack(alignment: .trailing, spacing: 6) {
                        if !message.attachments.isEmpty {
                            MediaAttachmentStripView(
                                attachments: message.attachments,
                                threadId: threadId ?? "",
                                cacheScope: cacheScope,
                                connector: effectiveConnector,
                                onInspectDocument: { item in
                                    openDocumentAttachment(item)
                                }
                            )
                        }
                        if !message.text.isEmpty {
                            Text(message.text)
                                .font(.body)
                                .foregroundStyle(.primary)
                                .textSelection(.enabled)
                                .padding(.horizontal, 13)
                                .padding(.vertical, 9)
                                .background(
                                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                                        .fill(Color.accentColor.opacity(0.18))
                                )
                        }
                    }
                }
            } else {
                // Full-width assistant / system row with zero spacer waste
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 6) {
                        Text(
                            message.role == .assistant
                                ? (currentModel?.model ?? L10n.tr("Assistant", zh: "助手"))
                                : L10n.tr("System", zh: "系统")
                        )
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)
                        if let created = message.createdAtMs, created > 0 {
                            Text(CoByteDateFormatters.shared.shortTime(fromMs: created))
                                .font(.caption2)
                                .foregroundStyle(.tertiary)
                        }
                        Spacer()
                    }

                    if !message.attachments.isEmpty {
                        MediaAttachmentStripView(
                            attachments: message.attachments,
                            threadId: threadId ?? "",
                            cacheScope: cacheScope,
                            connector: effectiveConnector,
                            onInspectDocument: { item in
                                openDocumentAttachment(item)
                            }
                        )
                    }

                    if !message.text.isEmpty {
                        BlockFrozenMarkdownView(
                            markdown: message.text,
                            onCiteCode: { language, code in
                                let firstLine = code.components(separatedBy: "\n").first ?? ""
                                let snippet = firstLine.trimmingCharacters(in: .whitespaces).prefix(60)
                                let tag = language?.isEmpty == false ? language! : "code"
                                appendTextToDraft("`[\(tag)] \(snippet)` ")
                            }
                        )
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.vertical, 2)
            }
        }
    }

    // MARK: - Subagents Sheet

    @ViewBuilder
    private var subagentsSheet: some View {
        NavigationStack {
            List {
                if isRefreshingSubagents && displayedChildThreads.isEmpty {
                    HStack(spacing: 10) {
                        ProgressView()
                        Text(L10n.tr("Loading subagents...", zh: "正在加载子代理...")).foregroundStyle(.secondary)
                    }
                } else if displayedChildThreads.isEmpty {
                    Text(L10n.tr("No subagents or sidechats in this conversation yet.", zh: "此会话中暂无子代理或旁白会话。"))
                        .foregroundStyle(.secondary)
                } else {
                    ForEach(displayedChildThreads) { child in
                        Button {
                            isSubagentsSheetPresented = false
                            onSelectChildThread?(child)
                        } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                HStack(spacing: 6) {
                                    if child.isRunning {
                                        Circle().fill(Color.green).frame(width: 8, height: 8)
                                    }
                                    Text(child.title).font(.headline).lineLimit(1)
                                    Spacer()
                                    if child.updatedAtMs > 0 {
                                        Text(CoByteDateFormatters.shared.relativeTime(fromMs: child.updatedAtMs))
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                    }
                                }
                                HStack(spacing: 6) {
                                    Text(child.childKindLabel)
                                        .font(.caption2)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(Capsule().fill(Color.accentColor.opacity(0.14)))
                                        .foregroundStyle(Color.accentColor)
                                    if let modelName = child.model?.model, !modelName.isEmpty {
                                        Text(modelName).font(.caption2).foregroundStyle(.secondary)
                                    }
                                }
                                if !child.preview.isEmpty {
                                    let previewText = (child.isRunning && (child.preview == "Running..." || child.preview == "运行中..."))
                                        ? L10n.tr("Running...", zh: "运行中...")
                                        : child.preview
                                    Text(previewText)
                                        .font(.subheadline)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(2)
                                }
                            }
                            .padding(.vertical, 4)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .navigationTitle(L10n.tr("Subagents", zh: "子代理"))
            .refreshable { await refreshChildThreads() }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.tr("Done", zh: "完成")) { isSubagentsSheetPresented = false }
                }
            }
        }
    }

    // MARK: - Async Hydration & Single-Stream Observation

    @MainActor
    private func hydrateAndObserveThread() async {
        guard let threadId, !threadId.isEmpty else { return }

        // 1. Asynchronous cache hydration (zero main-thread disk stalls, works offline)
        if (effectiveConnector != nil || messages.isEmpty),
           let cached = await snapshotCache.loadThreadAsync(threadId: threadId, scope: cacheScope)
        {
            applyCachedThreadSnapshot(cached)
        }

        guard effectiveConnector != nil else { return }

        // 2. Initial sync snapshot
        _ = await refreshThreadState(forceFull: false)

        // 3. Consume single active SSE stream from AppConnectionManager (no duplicate stream!)
        if let connectionManager {
            connectionManager.setWatchTarget(.thread(threadId), afterSequence: lastThreadSequence)
            let stream = connectionManager.subscribeEvents()
            for await event in stream {
                if Task.isCancelled { return }
                guard event.threadId == threadId else { continue }
                await handleIncomingStreamEvent(event, threadId: threadId)
            }
        } else if let connector {
            // Standalone fallback only when MessageStreamView is embedded without AppConnectionManager
            do {
                let stream = try await connector.streamThreadEvents(
                    threadId: threadId,
                    afterSequence: lastThreadSequence,
                    watch: true,
                    deltaMode: "incremental",
                    reconnectOnCleanEOF: true
                )
                for try await event in stream {
                    if Task.isCancelled || scenePhase != .active { return }
                    await handleIncomingStreamEvent(event, threadId: threadId)
                }
            } catch {
                // Non-fatal fallback stream end
            }
        }
    }

    @MainActor
    private func handleIncomingStreamEvent(_ event: RelayStreamEvent, threadId: String) async {
        lastThreadSequence = max(lastThreadSequence, event.seq)
        guard let frame = event.decodedFrame() else {
            _ = await refreshThreadState(forceFull: false)
            return
        }

        switch frame {
        case .delta(let delta):
            // 40ms (~25 FPS) coalesced incremental delta application (zero disk write per token!)
            let base = pendingDeltaMessages ?? syncedMessages.map { $0.toRelayItem() }
            let result = RelayStreamDeltaApplier.apply(delta, to: base)
            pendingDeltaMessages = result.messages
            isThreadRunning = true
            scheduleCoalescedDeltaFlush()
            if result.needsResync {
                flushPendingDeltasNow()
                _ = await refreshThreadState(forceFull: false)
            }

        case .snapshot(let payload):
            flushPendingDeltasNow()
            if Self.hasDirectStreamFields(payload) {
                applyStreamPayload(payload, threadId: threadId)
                await persistThreadCacheAsync()
            } else {
                _ = await refreshThreadState(forceFull: false)
            }
        }
    }

    @MainActor
    private func scheduleCoalescedDeltaFlush() {
        guard deltaFlushTask == nil else { return }
        deltaFlushTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 40_000_000) // ~25 FPS coalescing
            guard !Task.isCancelled else { return }
            flushPendingDeltasNow()
        }
    }

    @MainActor
    private func flushPendingDeltasNow() {
        deltaFlushTask?.cancel()
        deltaFlushTask = nil
        guard let buffered = pendingDeltaMessages else { return }
        pendingDeltaMessages = nil
        syncedMessages = buffered.map(StreamMessage.init(from:))
        hasHydratedThread = true
    }

    @MainActor
    private func applyCachedThreadSnapshot(_ cached: CachedThreadSnapshot) {
        lastThreadSequence = max(lastThreadSequence, cached.seq)
        lastApprovalVersion = cached.approvalVersion
        isThreadRunning = cached.running
        historyCursor = cached.historyCursor
        syncedMessages = cached.messages.map(StreamMessage.init(from:))
        syncedTurnItems = cached.turnItems ?? []
        cachedCards = cached.cards
        queuedMessages = cached.queuedMessages ?? []
        cachedHostApprovals = cached.hostApprovals
        syncedChildThreads = cached.childThreads.map(ThreadSummary.init(from:))
        hasLoadedChildThreads = true
        if let model = cached.model { currentModel = model }
        if let coord = cached.coordinator { currentCoordinator = coord }
        if let mode = cached.runtimeMode, !mode.isEmpty { currentRuntimeMode = mode }
        hasHydratedThread = true
        syncMediaCacheAndPrefetch(for: syncedMessages)
    }

    @MainActor
    private func applyStreamPayload(_ payload: RelayStreamEventPayload, threadId: String) {
        lastThreadSequence = max(lastThreadSequence, payload.seq)
        if let av = payload.approvalVersion { lastApprovalVersion = av }
        if let running = payload.running { isThreadRunning = running }
        if let mode = payload.runtimeMode, !mode.isEmpty { currentRuntimeMode = mode }
        if let model = payload.model { currentModel = model }
        if let coord = payload.coordinator { currentCoordinator = coord }
        if let rawMessages = payload.messages {
            syncedMessages = Self.mergeMessages(
                existing: syncedMessages,
                updates: rawMessages.map(StreamMessage.init(from:))
            )
        }
        if let items = payload.turnItems {
            syncedTurnItems = items
        }
        if let cards = payload.cards { cachedCards = cards }
        if let queued = payload.queuedMessages { queuedMessages = queued }
        if let approvals = payload.hostApprovals { cachedHostApprovals = approvals }
        if let rawThreads = payload.threads {
            let mapped = rawThreads.map(ThreadSummary.init(from:))
            syncedChildThreads = Self.mergeChildThreads(
                parentId: threadId,
                existing: syncedChildThreads,
                updates: mapped,
                removedIds: payload.removedThreadIds ?? []
            )
            hasLoadedChildThreads = true
            onThreadsUpdated?(mapped)
        }
        hasHydratedThread = true
        errorMessage = nil
        syncMediaCacheAndPrefetch(for: syncedMessages)
    }

    @MainActor
    @discardableResult
    private func refreshThreadState(forceFull: Bool = false) async -> Bool {
        guard let connector = effectiveConnector, let threadId, !threadId.isEmpty else { return false }
        if !hasHydratedThread && syncedMessages.isEmpty {
            isLoading = true
        }
        defer { isLoading = false }

        do {
            let afterSeq: UInt64? = (!forceFull && lastThreadSequence > 0) ? lastThreadSequence : nil
            let omitCatalog = !forceFull && !activeModels.isEmpty && !activeTemplates.isEmpty
            let snapshot = try await connector.fetchThreadSnapshot(
                threadId: threadId,
                afterSequence: afterSeq,
                afterApprovalVersion: !forceFull ? lastApprovalVersion : nil,
                includeChildren: true,
                omitCatalog: omitCatalog
            )
            lastThreadSequence = max(lastThreadSequence, snapshot.seq)
            connectionManager?.recordSequence(snapshot.seq, for: .thread(threadId))
            if let av = snapshot.approvalVersion { lastApprovalVersion = av }
            if let running = snapshot.running { isThreadRunning = running }
            if let access = snapshot.deviceAccess { currentDeviceAccess = access }

            var catalogUpdated = false
            if let models = snapshot.availableModels, !models.isEmpty {
                syncedModels = models
                catalogUpdated = true
            }
            if let templates = snapshot.coordinatorTemplates, !templates.isEmpty {
                syncedTemplates = templates
                catalogUpdated = true
            }
            if catalogUpdated {
                onCatalogSynced?(activeModels, activeTemplates)
            }
            if let mode = snapshot.runtimeMode, !mode.isEmpty { currentRuntimeMode = mode }
            if let model = snapshot.model { currentModel = model }
            if let coord = snapshot.coordinator { currentCoordinator = coord }

            if snapshot.unchanged != true {
                if snapshot.delta != true {
                    let nextCursor = snapshot.historyCursor?.trimmingCharacters(in: .whitespacesAndNewlines)
                    historyCursor = (nextCursor?.isEmpty == false) ? nextCursor : nil
                }
                if let rawMessages = snapshot.messages {
                    let mapped = rawMessages.map(StreamMessage.init(from:))
                    syncedMessages = snapshot.delta == true
                        ? Self.mergeMessages(existing: syncedMessages, updates: mapped)
                        : mapped
                }
                if let items = snapshot.turnItems {
                    syncedTurnItems = items
                }
                if let cards = snapshot.cards { cachedCards = cards }
                if let queued = snapshot.queuedMessages { queuedMessages = queued }
                if let approvals = snapshot.hostApprovals { cachedHostApprovals = approvals }
                if let rawChildren = snapshot.childThreads {
                    let mappedChildren = rawChildren.map(ThreadSummary.init(from:))
                    syncedChildThreads = ThreadSummary.childThreads(of: threadId, in: mappedChildren)
                    hasLoadedChildThreads = true
                    onThreadsUpdated?(mappedChildren)
                }
            }
            hasHydratedThread = true
            errorMessage = nil
            syncMediaCacheAndPrefetch(for: syncedMessages)
            await persistThreadCacheAsync()
            return true
        } catch is CancellationError {
            return false
        } catch RelayClientConnectorError.cancelled {
            return false
        } catch {
            if !hasHydratedThread {
                errorMessage = LocalizedBannerMessage(error: error)
            }
            return false
        }
    }

    // MARK: - Outbound Mutations (PersistentOutbox + Direct Fallback)

    private func submitComposerMessage(text: String, attachmentIds: [String]) {
        guard !isSending, !isReadOnlyDevice, !isSupervisedDeviceBlockedByThreadPermission else { return }
        draftText = ""
        if let threadId {
            draftStore?.clearDraft(for: threadId)
        }
        isPinnedToBottom = true

        guard let threadId, !threadId.isEmpty else {
            onSendMessage(text)
            return
        }
        (connectionManager?.hotThreadTracker ?? HotThreadTracker.shared)
            .recordUserInteraction(scope: cacheScope, threadId: threadId)

        if let connectionManager, connectionManager.activeHost != nil {
            Task {
                await sendViaPersistentOutbox(
                    connectionManager: connectionManager,
                    threadId: threadId,
                    text: text,
                    attachmentIds: attachmentIds
                )
            }
        } else if let connector = effectiveConnector {
            Task {
                await sendDirectlyViaRelay(
                    connector: connector,
                    threadId: threadId,
                    text: text,
                    attachmentIds: attachmentIds
                )
            }
        } else {
            onSendMessage(text)
        }
    }

    @MainActor
    private func sendViaPersistentOutbox(
        connectionManager: AppConnectionManager,
        threadId: String,
        text: String,
        attachmentIds: [String]
    ) async {
        isSending = true
        errorMessage = nil
        defer { isSending = false }

        var payload: [String: RelayJSONValue] = [
            "threadId": .string(threadId),
            "text": .string(text),
            "source": .string("mobile"),
        ]
        if !attachmentIds.isEmpty {
            payload["attachmentIds"] = .array(attachmentIds.map { .string($0) })
        }

        do {
            _ = try await connectionManager.enqueueCommand(
                threadId: threadId,
                op: "message.send",
                payload: payload
            )
            onSendMessage(text)
            if connectionManager.status.isOnline {
                isThreadRunning = true
            }
        } catch {
            errorMessage = LocalizedBannerMessage(prefix: "Failed to queue message", zh: "消息入队失败", error: error)
            if draftText.isEmpty { draftText = text }
            CoByteHaptics.rigidError()
        }
    }

    @MainActor
    private func sendDirectlyViaRelay(
        connector: RelayClientConnector,
        threadId: String,
        text: String,
        attachmentIds: [String]
    ) async {
        isSending = true
        errorMessage = nil
        let commandId = UUID().uuidString.lowercased()
        let optimistic = StreamMessage(id: commandId, role: .user, text: text)
        syncedMessages = Self.mergeMessages(existing: syncedMessages, updates: [optimistic])
        defer { isSending = false }

        do {
            _ = try await connector.sendMessage(
                threadId: threadId,
                text: text,
                attachmentIds: attachmentIds.isEmpty ? nil : attachmentIds,
                commandId: commandId
            )
            onSendMessage(text)
            isThreadRunning = true
            await persistThreadCacheAsync()
        } catch {
            syncedMessages.removeAll { $0.id == commandId }
            if draftText.isEmpty { draftText = text }
            errorMessage = LocalizedBannerMessage(prefix: "Failed to send message", zh: "消息发送失败", error: error)
            CoByteHaptics.rigidError()
        }
    }

    @MainActor
    private func retryOutboxItem(_ commandId: String) async {
        guard let connectionManager else { return }
        _ = try? await connectionManager.outbox.retry(commandId: commandId)
        _ = await connectionManager.drainOutboxForActiveHost()
    }

    @MainActor
    private func discardOutboxItem(_ commandId: String) async {
        guard let connectionManager else { return }
        _ = try? await connectionManager.outbox.discard(commandId: commandId)
    }

    @MainActor
    private func stopActiveRun() async {
        guard let connector = effectiveConnector, let threadId, !threadId.isEmpty, !isStoppingThread else { return }
        isStoppingThread = true
        errorMessage = nil
        defer { isStoppingThread = false }
        do {
            _ = try await connector.stopThread(threadId: threadId)
            _ = await refreshThreadState(forceFull: false)
        } catch {
            errorMessage = LocalizedBannerMessage(prefix: "Failed to stop run", zh: "停止运行失败", error: error)
            CoByteHaptics.rigidError()
        }
    }

    @MainActor
    private func loadOlderHistory(cursor: String, proxy: ScrollViewProxy) async {
        guard let connector = effectiveConnector, let threadId, !threadId.isEmpty, !isLoadingOlderHistory else { return }
        let anchorId = displayedMessages.first?.id
        isLoadingOlderHistory = true
        errorMessage = nil
        defer { isLoadingOlderHistory = false }
        do {
            let page = try await connector.fetchThreadSnapshot(
                threadId: threadId,
                historyCursor: cursor
            )
            if let rawMessages = page.messages, !rawMessages.isEmpty {
                let older = rawMessages.map(StreamMessage.init(from:))
                syncedMessages = Self.prependMessages(older: older, existing: syncedMessages)
            }
            let nextCursor = page.historyCursor?.trimmingCharacters(in: .whitespacesAndNewlines)
            historyCursor = (nextCursor?.isEmpty == false) ? nextCursor : nil
            await persistThreadCacheAsync()
            if let anchorId {
                proxy.scrollTo(anchorId, anchor: .top)
            }
        } catch {
            errorMessage = LocalizedBannerMessage(prefix: "Failed to load earlier messages", zh: "加载更早消息失败", error: error)
        }
    }

    // MARK: - Decision Tray Handlers

    @MainActor
    private func respondToToolApproval(_ card: RelayPendingCard, allow: Bool) async {
        guard let connector = effectiveConnector, let threadId, !threadId.isEmpty else {
            onRespondApproval?(ApprovalPrompt(id: card.id, text: card.text, isHostApproval: false), allow)
            return
        }
        resolvingDecisionIds.insert(card.id)
        defer { resolvingDecisionIds.remove(card.id) }
        do {
            _ = try await connector.respondToApproval(threadId: threadId, requestId: card.id, allow: allow)
            (connectionManager?.hotThreadTracker ?? HotThreadTracker.shared)
                .recordUserInteraction(scope: cacheScope, threadId: threadId)
            cachedCards.removeAll { $0.id == card.id }
            await persistThreadCacheAsync()
            onRespondApproval?(ApprovalPrompt(id: card.id, text: card.text, isHostApproval: false), allow)
            _ = await refreshThreadState(forceFull: false)
        } catch {
            errorMessage = LocalizedBannerMessage(prefix: "Approval response failed", zh: "审批提交失败", error: error)
            CoByteHaptics.rigidError()
        }
    }

    @MainActor
    private func respondToQuestionCard(_ card: RelayPendingCard, answers: [String: String]) async {
        guard let connector = effectiveConnector, let threadId, !threadId.isEmpty else { return }
        resolvingDecisionIds.insert(card.id)
        defer { resolvingDecisionIds.remove(card.id) }
        do {
            _ = try await connector.respondToQuestion(requestId: card.id, threadId: threadId, answers: answers)
            (connectionManager?.hotThreadTracker ?? HotThreadTracker.shared)
                .recordUserInteraction(scope: cacheScope, threadId: threadId)
            cachedCards.removeAll { $0.id == card.id }
            await persistThreadCacheAsync()
            _ = await refreshThreadState(forceFull: false)
        } catch {
            errorMessage = LocalizedBannerMessage(prefix: "Failed to submit answer", zh: "提交回答失败", error: error)
            CoByteHaptics.rigidError()
        }
    }

    @MainActor
    private func respondToSecretCard(_ card: RelayPendingCard, values: [String: String], cancelled: Bool) async {
        guard let connector = effectiveConnector, let threadId, !threadId.isEmpty else { return }
        resolvingDecisionIds.insert(card.id)
        defer { resolvingDecisionIds.remove(card.id) }
        do {
            _ = try await connector.respondToSecret(
                requestId: card.id,
                threadId: threadId,
                values: values,
                cancelled: cancelled
            )
            (connectionManager?.hotThreadTracker ?? HotThreadTracker.shared)
                .recordUserInteraction(scope: cacheScope, threadId: threadId)
            cachedCards.removeAll { $0.id == card.id }
            await persistThreadCacheAsync()
            _ = await refreshThreadState(forceFull: false)
        } catch {
            errorMessage = LocalizedBannerMessage(prefix: "Secret submission failed", zh: "提交密钥失败", error: error)
            CoByteHaptics.rigidError()
        }
    }

    @MainActor
    private func respondToHostApprovalCard(_ item: RelayHostApprovalItem, approve: Bool) async {
        guard let connector = effectiveConnector else {
            onRespondApproval?(ApprovalPrompt(id: item.requestId, text: item.summary, isHostApproval: true), approve)
            return
        }
        resolvingDecisionIds.insert(item.requestId)
        defer { resolvingDecisionIds.remove(item.requestId) }
        do {
            _ = try await connector.respondToHostApproval(requestId: item.requestId, approve: approve)
            cachedHostApprovals.removeAll { $0.requestId == item.requestId }
            await persistThreadCacheAsync()
            onRespondApproval?(ApprovalPrompt(id: item.requestId, text: item.summary, isHostApproval: true), approve)
            _ = await refreshThreadState(forceFull: false)
        } catch {
            errorMessage = LocalizedBannerMessage(prefix: "Host approval failed", zh: "主机审批失败", error: error)
            CoByteHaptics.rigidError()
        }
    }

    // MARK: - Config, Queue & Checkpoint Operations

    @MainActor
    private func updateRuntimeMode(_ nextMode: String) async {
        guard let connector = effectiveConnector, let threadId, !threadId.isEmpty else { return }
        let previous = currentRuntimeMode
        currentRuntimeMode = nextMode
        isUpdatingControl = true
        defer { isUpdatingControl = false }
        do {
            _ = try await connector.setThreadRuntimeMode(threadId: threadId, runtimeMode: nextMode)
            _ = await refreshThreadState(forceFull: false)
        } catch {
            currentRuntimeMode = previous
            errorMessage = LocalizedBannerMessage(prefix: "Permission update failed", zh: "权限更新失败", error: error)
        }
    }

    @MainActor
    private func updateModel(_ chosen: RelayAvailableModel, reasoningEffort: String) async {
        guard let connector = effectiveConnector, let threadId, !threadId.isEmpty else { return }
        let previous = currentModel
        let normalizedEffort = reasoningEffort.trimmingCharacters(in: .whitespacesAndNewlines)
        currentModel = RelayModelSummary(
            providerInstanceId: chosen.providerInstanceId,
            providerLabel: chosen.providerLabel,
            model: chosen.model,
            reasoningOptionId: chosen.reasoningOptionId,
            reasoningEffort: normalizedEffort.isEmpty ? nil : normalizedEffort
        )
        isUpdatingControl = true
        defer { isUpdatingControl = false }
        do {
            _ = try await connector.setThreadModel(
                threadId: threadId,
                providerInstanceId: chosen.providerInstanceId,
                model: chosen.model,
                reasoningOptionId: chosen.reasoningOptionId,
                reasoningEffort: chosen.reasoningOptions != nil ? normalizedEffort : nil
            )
            _ = await refreshThreadState(forceFull: false)
        } catch {
            currentModel = previous
            errorMessage = LocalizedBannerMessage(prefix: "Model update failed", zh: "模型更新失败", error: error)
        }
    }

    @MainActor
    private func applyCoordinatorUpdate(_ update: CoordinatorConfigurationUpdate) async {
        guard let connector = effectiveConnector, let threadId, !threadId.isEmpty else { return }
        let previous = currentCoordinator
        currentCoordinator = RelayCoordinatorSummary(
            enabled: update.enabled,
            strategy: update.strategy,
            templateId: update.templateId ?? previous?.templateId,
            templateName: previous?.templateName,
            childRuntimeMode: update.childRuntimeMode,
            activeRoute: previous?.activeRoute,
            switchStatus: previous?.switchStatus,
            planReview: update.planReview,
            deliveryReview: update.deliveryReview,
            tiers: previous?.tiers
        )
        isUpdatingControl = true
        defer { isUpdatingControl = false }
        do {
            _ = try await connector.setThreadCoordinator(
                threadId: threadId,
                enabled: update.enabled,
                strategy: update.strategy,
                templateId: update.templateId,
                childRuntimeMode: update.childRuntimeMode,
                planReview: update.planReview,
                deliveryReview: update.deliveryReview,
                preferredLocale: AppLanguagePreferences.shared.resolvedLocale.rawValue
            )
            _ = await refreshThreadState(forceFull: false)
        } catch {
            currentCoordinator = previous
            errorMessage = LocalizedBannerMessage(prefix: "Collaboration update failed", zh: "协作配置更新失败", error: error)
        }
    }

    @MainActor
    private func handleQueueAction(
        action: RelayQueueManageAction,
        item: RelayQueuedMessageItem,
        text: String?,
        beforeRunId: String?
    ) async {
        guard let connector = effectiveConnector, let threadId, !threadId.isEmpty else { return }
        do {
            let reply = try await connector.manageQueue(
                threadId: threadId,
                action: action,
                queuedRunId: item.runId ?? item.id,
                text: text,
                beforeRunId: beforeRunId
            )
            if let updatedQueue = reply.queued {
                queuedMessages = updatedQueue
            } else {
                _ = await refreshThreadState(forceFull: false)
            }
            CoByteHaptics.success()
        } catch {
            errorMessage = LocalizedBannerMessage(prefix: "Queue action failed", zh: "队列操作失败", error: error)
            CoByteHaptics.rigidError()
        }
    }

    @MainActor
    private func rollbackToCheckpoint(_ checkpoint: RelayTurnItem) async {
        guard let connector = effectiveConnector, let threadId, !threadId.isEmpty else { return }
        guard let checkpointId = checkpoint.checkpointId, !checkpointId.isEmpty else { return }
        do {
            _ = try await connector.rpcCall(
                method: "orchestration.v2.checkpoint.revert",
                paramsJSON: .object([
                    "threadId": .string(threadId),
                    "checkpointId": .string(checkpointId),
                ])
            )
            CoByteHaptics.success()
            _ = await refreshThreadState(forceFull: true)
        } catch {
            errorMessage = LocalizedBannerMessage(prefix: "Checkpoint rollback failed", zh: "检查点回滚失败", error: error)
            CoByteHaptics.rigidError()
        }
    }

    @MainActor
    private func refreshChildThreads() async {
        guard effectiveConnector != nil, let threadId, !threadId.isEmpty else { return }
        isRefreshingSubagents = true
        defer { isRefreshingSubagents = false }
        _ = await refreshThreadState(forceFull: true)
    }

    // MARK: - Helpers

    private func appendQuoteToDraft(_ text: String) {
        let excerpt = text
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .components(separatedBy: "\n")
            .prefix(3)
            .map { "> \($0)" }
            .joined(separator: "\n")
        guard !excerpt.isEmpty else { return }
        let prefix = draftText.isEmpty ? "" : "\(draftText)\n\n"
        draftText = prefix + excerpt + "\n\n"
        isComposerFocused = true
    }

    private func appendTextToDraft(_ snippet: String) {
        let sep = (draftText.isEmpty || draftText.hasSuffix(" ") || draftText.hasSuffix("\n")) ? "" : " "
        draftText += sep + snippet
    }

    @MainActor
    private func notificationMatchesActiveHost(_ userInfo: [AnyHashable: Any]?) -> Bool {
        PushNotificationActionRouter.notificationMatchesActiveHost(
            userInfo: userInfo,
            activeHostId: connectionManager?.activeHost?.hostId,
            activeDeviceId: connectionManager?.activeHost?.deviceId
        )
    }

    @MainActor
    private func updateForegroundPushFocus(isVisible: Bool) {
        guard let threadId, !threadId.isEmpty else { return }
        if isVisible && scenePhase == .active {
            pushPreferences.setActiveForegroundContext(
                threadId: threadId,
                hostId: connectionManager?.activeHost?.hostId,
                deviceId: connectionManager?.activeHost?.deviceId
            )
        } else {
            pushPreferences.clearActiveForegroundContext(ifThreadId: threadId)
        }
    }

    @MainActor
    private func persistThreadCacheAsync() async {
        guard effectiveConnector != nil, let threadId, !threadId.isEmpty else { return }
        let snapshot = CachedThreadSnapshot(
            threadId: threadId,
            seq: lastThreadSequence,
            approvalVersion: lastApprovalVersion,
            running: isThreadRunning,
            historyCursor: historyCursor,
            messages: syncedMessages.map { $0.toRelayItem() },
            turnItems: syncedTurnItems.isEmpty ? nil : syncedTurnItems,
            cards: cachedCards,
            queuedMessages: queuedMessages.isEmpty ? nil : queuedMessages,
            hostApprovals: cachedHostApprovals,
            childThreads: syncedChildThreads.map { $0.toRelayItem() },
            model: currentModel,
            coordinator: currentCoordinator,
            runtimeMode: currentRuntimeMode
        )
        await snapshotCache.saveThreadAsync(snapshot, scope: cacheScope)
    }

    @MainActor
    private func openDocumentAttachment(_ item: RelayAttachmentItem) {
        #if os(iOS) && canImport(QuickLook) && canImport(UIKit)
        let activeThreadId = threadId ?? ""
        let scope = cacheScope
        let activeConnector = effectiveConnector
        Task { @MainActor in
            await quickLookCoordinator.openAttachmentPreview(
                item: item,
                threadId: activeThreadId,
                scope: scope,
                connector: activeConnector
            )
            if quickLookCoordinator.activeItem == nil && quickLookCoordinator.errorMessage != nil {
                quickLookCoordinator.errorMessage = nil
                fallbackLightboxItem = item
            }
        }
        #else
        fallbackLightboxItem = item
        #endif
    }

    @MainActor
    private func syncMediaCacheAndPrefetch(for messages: [StreamMessage]) {
        guard let threadId, !threadId.isEmpty else { return }
        let tracker = connectionManager?.hotThreadTracker ?? HotThreadTracker.shared
        let mediaCache = connectionManager?.mediaCache ?? LocalMediaCache.shared
        let coordinator = connectionManager?.mediaTransferCoordinator ?? MediaTransferCoordinator.shared
        let scope = cacheScope
        let activeConnector = effectiveConnector
        let networkPath = connectionManager?.networkPath ?? NetworkPathSnapshot()
        let routeMode = connectionManager?.activeRouteMode ?? .relay

        let recentAttachmentIds = Set(messages.suffix(3).flatMap { $0.attachments.map(\.id) })
        tracker.setForegroundRecentAttachmentIds(
            scope: scope,
            threadId: threadId,
            attachmentIds: recentAttachmentIds
        )

        let relayMessages = messages.map { $0.toRelayItem() }
        let promotionCandidates = Array(relayMessages.suffix(6)).filter { !($0.attachments ?? []).isEmpty }
        Task {
            if !promotionCandidates.isEmpty {
                let context = tracker.evictionContext(
                    scope: scope,
                    maxCacheBytes: MediaCachePreferences.shared.maxCacheBytes
                )
                for msg in promotionCandidates {
                    _ = await mediaCache.promoteStagedUploads(
                        for: msg.attachments ?? [],
                        scope: scope,
                        threadId: threadId,
                        messageId: msg.id,
                        evictionContext: context
                    )
                }
            }
            await coordinator.schedulePrefetchForMessages(
                relayMessages,
                threadId: threadId,
                scope: scope,
                connector: activeConnector,
                networkPath: networkPath,
                routeMode: routeMode
            )
        }
    }

    private static func hasDirectStreamFields(_ payload: RelayStreamEventPayload) -> Bool {
        payload.messages != nil
            || payload.turnItems != nil
            || payload.cards != nil
            || payload.queuedMessages != nil
            || payload.hostApprovals != nil
            || payload.threads != nil
            || payload.running != nil
            || payload.model != nil
            || payload.coordinator != nil
            || payload.runtimeMode != nil
    }

    private static func mergeChildThreads(
        parentId: String,
        existing: [ThreadSummary],
        updates: [ThreadSummary],
        removedIds: [String]
    ) -> [ThreadSummary] {
        let removedSet = Set(removedIds)
        var byId: [String: ThreadSummary] = [:]
        for item in existing where !removedSet.contains(item.id) {
            byId[item.id] = item
        }
        for item in updates where !removedSet.contains(item.id) {
            byId[item.id] = item
        }
        return ThreadSummary.childThreads(of: parentId, in: Array(byId.values))
    }

    private static func prependMessages(
        older: [StreamMessage],
        existing: [StreamMessage]
    ) -> [StreamMessage] {
        var seen: Set<String> = []
        var combined: [StreamMessage] = []
        combined.reserveCapacity(older.count + existing.count)
        for item in older where seen.insert(item.id).inserted {
            combined.append(item)
        }
        for item in existing where seen.insert(item.id).inserted {
            combined.append(item)
        }
        return combined
    }

    private static func mergeMessages(
        existing: [StreamMessage],
        updates: [StreamMessage]
    ) -> [StreamMessage] {
        var byId: [String: StreamMessage] = [:]
        var order: [String] = []
        for message in existing {
            byId[message.id] = message
            order.append(message.id)
        }
        for message in updates {
            if byId[message.id] == nil {
                order.append(message.id)
            }
            byId[message.id] = message
        }
        return order.compactMap { byId[$0] }
    }
}
