import CoByteCore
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

    public init(id: String = UUID().uuidString, role: Role, text: String) {
        self.id = id
        self.role = role
        self.text = text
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
        self.init(id: item.id, role: resolvedRole, text: item.text)
    }

    public func toRelayItem() -> RelayThreadMessageItem {
        RelayThreadMessageItem(id: id, role: role.rawValue, text: text)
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

public struct MessageStreamView: View {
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
    public let snapshotCache: LocalSnapshotCache
    public let cacheScope: String
    public let pushPreferences: PushNotificationPreferences
    public let onSendMessage: (String) -> Void
    public let onRespondApproval: ((ApprovalPrompt, Bool) -> Void)?
    public let onSelectChildThread: ((ThreadSummary) -> Void)?
    public let onThreadsUpdated: (([ThreadSummary]) -> Void)?
    public let onCatalogSynced: (([RelayAvailableModel], [RelayCoordinatorTemplateItem]) -> Void)?

    @Environment(\.scenePhase) private var scenePhase

    @State private var draftText = ""
    @State private var syncedMessages: [StreamMessage]
    @State private var cachedCards: [RelayPendingCard]
    @State private var cachedHostApprovals: [RelayHostApprovalItem]
    @State private var syncedApprovals: [ApprovalPrompt]
    @State private var syncedChildThreads: [ThreadSummary]
    @State private var hasLoadedChildThreads: Bool
    @State private var hasHydratedThread: Bool
    @State private var historyCursor: String?
    @State private var isLoadingOlderHistory = false
    @State private var currentRuntimeMode: String
    @State private var currentModel: RelayModelSummary?
    @State private var currentCoordinator: RelayCoordinatorSummary?
    @State private var syncedModels: [RelayAvailableModel]
    @State private var syncedTemplates: [RelayCoordinatorTemplateItem]
    @State private var currentDeviceAccess: String?
    @State private var lastThreadSequence: UInt64
    @State private var lastApprovalVersion: UInt64?
    @State private var streamFrameCounter: UInt64 = 0
    @State private var isLoading = false
    @State private var isThreadRunning: Bool
    @State private var isStoppingThread = false
    @State private var awaitingReplyAfterSend = false
    @State private var streamSessionNonce = 0
    @State private var isSending = false
    @State private var isUpdatingControl = false
    @State private var isModelPickerPresented = false
    @State private var isCollaborationSheetPresented = false
    @State private var isSubagentsSheetPresented = false
    @State private var isRefreshingSubagents = false
    @State private var draftSelectedModelId = ""
    @State private var draftReasoningEffort = ""
    @State private var resolvingApprovalIds: Set<String> = []
    @State private var errorMessage: String?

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
        onUnpair: (() -> Void)? = nil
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
        self.snapshotCache = snapshotCache
        self.cacheScope = cacheScope
        self.pushPreferences = pushPreferences
        self.onSendMessage = onSendMessage
        self.onRespondApproval = onRespondApproval
        self.onSelectChildThread = onSelectChildThread
        self.onThreadsUpdated = onThreadsUpdated
        self.onCatalogSynced = onCatalogSynced
        _ = onUnpair

        let cached: CachedThreadSnapshot?
        if connector != nil, let threadId, !threadId.isEmpty {
            cached = snapshotCache.loadThread(threadId: threadId, scope: cacheScope)
        } else {
            cached = nil
        }

        let initialCards = cached?.cards ?? []
        let initialHostApprovals = cached?.hostApprovals ?? []
        let initialApprovals = initialCards.compactMap(ApprovalPrompt.init(from:))
            + initialHostApprovals.compactMap(ApprovalPrompt.init(from:))

        _syncedMessages = State(initialValue: cached?.messages.map(StreamMessage.init(from:)) ?? [])
        _cachedCards = State(initialValue: initialCards)
        _cachedHostApprovals = State(initialValue: initialHostApprovals)
        _syncedApprovals = State(initialValue: initialApprovals)
        _syncedChildThreads = State(
            initialValue: cached?.childThreads.map(ThreadSummary.init(from:)) ?? childThreads
        )
        _hasLoadedChildThreads = State(initialValue: cached != nil)
        _hasHydratedThread = State(initialValue: cached != nil)
        _historyCursor = State(initialValue: cached?.historyCursor)
        _lastThreadSequence = State(initialValue: cached?.seq ?? 0)
        _lastApprovalVersion = State(initialValue: cached?.approvalVersion)
        _isThreadRunning = State(initialValue: cached?.running ?? false)
        _currentRuntimeMode = State(
            initialValue: cached?.runtimeMode ?? initialRuntimeMode ?? "approval-required"
        )
        _currentModel = State(initialValue: cached?.model ?? initialModel)
        _currentCoordinator = State(initialValue: cached?.coordinator ?? initialCoordinator)
        _syncedModels = State(initialValue: availableModels)
        _syncedTemplates = State(initialValue: coordinatorTemplates)
        _currentDeviceAccess = State(initialValue: deviceAccess)
    }

    private var displayedMessages: [StreamMessage] {
        connector != nil ? syncedMessages : messages
    }

    private var displayedApprovals: [ApprovalPrompt] {
        connector != nil ? syncedApprovals : pendingApprovals
    }

    private var displayedChildThreads: [ThreadSummary] {
        hasLoadedChildThreads ? syncedChildThreads : childThreads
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

    private var subagentsPillLabel: String {
        displayedChildThreads.isEmpty ? "Subagents" : "Subagents · \(displayedChildThreads.count)"
    }

    private var activeModels: [RelayAvailableModel] {
        syncedModels.isEmpty ? availableModels : syncedModels
    }

    private var activeTemplates: [RelayCoordinatorTemplateItem] {
        syncedTemplates.isEmpty ? coordinatorTemplates : syncedTemplates
    }

    private var streamTaskKey: String {
        let connectorId = connector.map { String(describing: ObjectIdentifier($0)) } ?? "static"
        return "\(connectorId)::\(threadId ?? "none")::\(streamSessionNonce)"
    }

    private var scrollBottomSignature: String {
        let last = displayedMessages.last
        return "\(displayedMessages.count)::\(last?.id ?? "")::\(last?.text.count ?? 0)::\(isWorkInProgress ? 1 : 0)"
    }

    private var modelPillLabel: String {
        let modelName = currentModel?.model ?? "Model"
        if let effort = currentModel?.reasoningEffort, !effort.isEmpty {
            return "\(modelName) · \(effort)"
        }
        return modelName
    }

    private var coordinatorPillLabel: String {
        CollaborationPolicy.pillLabel(for: currentCoordinator)
    }

    public var body: some View {
        VStack(spacing: 0) {
            if let errorMessage {
                HStack(spacing: 8) {
                    Text(errorMessage)
                        .font(.footnote)
                        .foregroundStyle(.red)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if connector != nil {
                        Button("Retry") {
                            Task {
                                await refreshThreadState()
                            }
                        }
                        .buttonStyle(.bordered)
                    }
                }
                .padding(.horizontal)
                .padding(.vertical, 6)
                .background(Color.red.opacity(0.08))
            }

            if isSupervisedDeviceBlockedByThreadPermission {
                Text("This thread uses \(CollaborationPolicy.RuntimePermissionOption.threadLabel(for: currentRuntimeMode)) permissions. Pair with Full control on desktop or create a new supervised thread to send messages.")
                    .font(.caption)
                    .foregroundStyle(.orange)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal)
                    .padding(.vertical, 6)
                    .background(Color.orange.opacity(0.1))
            }

            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 12) {
                        if connector != nil, let cursor = historyCursor, !cursor.isEmpty {
                            HStack {
                                Spacer()
                                Button {
                                    Task {
                                        await loadOlderHistory(cursor: cursor)
                                    }
                                } label: {
                                    if isLoadingOlderHistory {
                                        HStack(spacing: 6) {
                                            ProgressView()
                                                .controlSize(.small)
                                            Text("Loading earlier messages...")
                                        }
                                        .font(.caption)
                                    } else {
                                        Text("Load Earlier Messages")
                                            .font(.caption)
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
                                Text("Syncing messages...")
                                    .foregroundStyle(.secondary)
                            }
                            .padding(.vertical, 8)
                        } else if displayedMessages.isEmpty {
                            Text("No messages yet. Send a message below to start.")
                                .foregroundStyle(.secondary)
                                .padding(.vertical, 8)
                        } else {
                            ForEach(displayedMessages) { message in
                                messageRow(message)
                                    .id(message.id)
                            }
                            if isWorkInProgress {
                                HStack(spacing: 8) {
                                    ProgressView()
                                        .controlSize(.small)
                                    Text(
                                        isThreadRunning
                                            ? "Thinking..."
                                            : "Collaborating across subtasks..."
                                    )
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                }
                                .padding(.vertical, 4)
                                .id("cobyte-running-indicator")
                            }
                        }
                    }
                    .padding()
                }
                .refreshable {
                    await refreshThreadState(forceFull: true)
                }
                .onChange(of: scrollBottomSignature) { _, _ in
                    guard !isLoadingOlderHistory else { return }
                    if isWorkInProgress {
                        proxy.scrollTo("cobyte-running-indicator", anchor: .bottom)
                    } else if let lastId = displayedMessages.last?.id {
                        proxy.scrollTo(lastId, anchor: .bottom)
                    }
                }
            }

            if !displayedApprovals.isEmpty {
                Divider()
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(displayedApprovals) { approval in
                        approvalRow(approval)
                    }
                }
                .padding(.horizontal)
                .padding(.vertical, 8)
                .background(Color.orange.opacity(0.08))
            }

            Divider()

            controlBar

            HStack(spacing: 8) {
                TextField(
                    isReadOnlyDevice ? "Read-only pairing" : "Message CoByte...",
                    text: $draftText,
                    axis: .vertical
                )
                .lineLimit(1...4)
                .textFieldStyle(.roundedBorder)
                .disabled(isReadOnlyDevice || isSupervisedDeviceBlockedByThreadPermission)
                .onSubmit {
                    submitDraft()
                }

                if connector != nil && isWorkInProgress {
                    Button(role: .destructive) {
                        Task {
                            await stopActiveRun()
                        }
                    } label: {
                        if isStoppingThread {
                            ProgressView()
                                .controlSize(.small)
                        } else {
                            Image(systemName: "stop.fill")
                        }
                    }
                    .buttonStyle(.bordered)
                    .disabled(isStoppingThread || isReadOnlyDevice || isSupervisedDeviceBlockedByThreadPermission)
                    .accessibilityLabel("Stop Run")
                }

                Button("Send") {
                    submitDraft()
                }
                .buttonStyle(.borderedProminent)
                .disabled(
                    isSending
                        || isReadOnlyDevice
                        || isSupervisedDeviceBlockedByThreadPermission
                        || draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                )
            }
            .padding(.horizontal)
            .padding(.top, 8)
            .padding(.bottom, 12)
        }
        .navigationTitle(threadTitle)
        .sheet(isPresented: $isModelPickerPresented) {
            modelPickerSheet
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
                    Task {
                        await applyCoordinatorUpdate(update)
                    }
                },
                onOpenSubagents: onSelectChildThread != nil ? {
                    isCollaborationSheetPresented = false
                    Task { @MainActor in
                        try? await Task.sleep(nanoseconds: 200_000_000)
                        isSubagentsSheetPresented = true
                        await refreshChildThreads()
                    }
                } : nil,
                onCancel: {
                    isCollaborationSheetPresented = false
                }
            )
        }
        .sheet(isPresented: $isSubagentsSheetPresented) {
            subagentsSheet
        }
        .onAppear {
            updateForegroundPushFocus(isVisible: true)
        }
        .onDisappear {
            updateForegroundPushFocus(isVisible: false)
        }
        .onChange(of: scenePhase) { _, newPhase in
            updateForegroundPushFocus(isVisible: newPhase == .active)
            if newPhase == .active {
                streamSessionNonce &+= 1
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: CoByteUINotifications.pushNotificationOpened)) { notification in
            let pushedThreadId = notification.userInfo?[CoByteUINotifications.threadIdUserInfoKey] as? String
            if pushedThreadId == nil || pushedThreadId == threadId {
                Task {
                    await refreshThreadState()
                }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: CoByteUINotifications.pushNotificationReceived)) { notification in
            let pushedThreadId = notification.userInfo?[CoByteUINotifications.threadIdUserInfoKey] as? String
            if pushedThreadId == nil || pushedThreadId == threadId {
                Task {
                    await refreshThreadState()
                }
            }
        }
        .task(id: streamTaskKey) {
            await observeThreadStream()
        }
    }

    @ViewBuilder
    private var controlBar: some View {
        let controlsDisabled = connector == nil || isUpdatingControl || isReadOnlyDevice || isSupervisedDeviceBlockedByThreadPermission

        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                // 1. Permission mode (runtimeMode)
                Menu {
                    ForEach(CollaborationPolicy.RuntimePermissionOption.threadOptions) { choice in
                        let allowed = CollaborationPolicy.isThreadRuntimeModeAllowed(
                            choice.id,
                            deviceAccess: currentDeviceAccess
                        )
                        Button {
                            Task {
                                await updateRuntimeMode(choice.id)
                            }
                        } label: {
                            if currentRuntimeMode == choice.id {
                                Label(choice.label, systemImage: "checkmark")
                            } else if !allowed {
                                Label("\(choice.label) (Full Control Only)", systemImage: "lock")
                            } else {
                                Text(choice.label)
                            }
                        }
                        .disabled(!allowed)
                    }
                } label: {
                    pillLabel(
                        icon: "lock.shield",
                        text: CollaborationPolicy.RuntimePermissionOption.threadLabel(for: currentRuntimeMode)
                    )
                }
                .disabled(controlsDisabled)

                // 2. Model + Thinking / Reasoning Effort
                Button {
                    openModelPicker()
                } label: {
                    pillLabel(icon: "cpu", text: modelPillLabel)
                }
                .buttonStyle(.plain)
                .disabled(controlsDisabled)

                // 3. Coordinator / Auto-collaboration mode sheet
                Button {
                    isCollaborationSheetPresented = true
                } label: {
                    pillLabel(icon: "person.2.wave.2", text: coordinatorPillLabel)
                }
                .buttonStyle(.plain)
                .disabled(connector == nil || isUpdatingControl || isSupervisedDeviceBlockedByThreadPermission)

                // 4. Subagents & Sidechats
                if onSelectChildThread != nil && (!isChildThread || !displayedChildThreads.isEmpty) {
                    Button {
                        isSubagentsSheetPresented = true
                        Task {
                            await refreshChildThreads()
                        }
                    } label: {
                        HStack(spacing: 4) {
                            if hasRunningChildThread {
                                Circle()
                                    .fill(Color.green)
                                    .frame(width: 6, height: 6)
                            }
                            Image(systemName: "square.stack.3d.up")
                                .font(.caption2)
                            Text(subagentsPillLabel)
                                .font(.caption)
                                .lineLimit(1)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(
                            Capsule()
                                .fill(Color.secondary.opacity(0.14))
                        )
                        .foregroundStyle(.primary)
                    }
                    .buttonStyle(.plain)
                }

                if isUpdatingControl {
                    ProgressView()
                        .controlSize(.small)
                }
            }
            .padding(.horizontal)
            .padding(.top, 8)
        }
    }

    private func pillLabel(icon: String, text: String) -> some View {
        HStack(spacing: 4) {
            Image(systemName: icon)
                .font(.caption2)
            Text(text)
                .font(.caption)
                .lineLimit(1)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(
            Capsule()
                .fill(Color.secondary.opacity(0.14))
        )
        .foregroundStyle(.primary)
    }

    @ViewBuilder
    private var modelPickerSheet: some View {
        let selectedDescriptor = activeModels.first(where: { $0.id == draftSelectedModelId })
        let reasoningChoices = selectedDescriptor?.reasoningOptions ?? []
        let groupedProviders = Dictionary(grouping: activeModels, by: \.providerLabel)
        let sortedProviders = groupedProviders.keys.sorted()

        NavigationStack {
            List {
                if !reasoningChoices.isEmpty {
                    Section(selectedDescriptor?.reasoningLabel ?? "Thinking Effort") {
                        ForEach(reasoningChoices) { choice in
                            Button {
                                draftReasoningEffort = choice.id
                            } label: {
                                HStack {
                                    Text(choice.label)
                                        .foregroundStyle(.primary)
                                    Spacer()
                                    if draftReasoningEffort == choice.id {
                                        Image(systemName: "checkmark")
                                            .foregroundStyle(Color.accentColor)
                                    }
                                }
                            }
                        }
                    }
                }

                if activeModels.isEmpty {
                    Section("Model") {
                        Text("No models reported by host yet. Pull to refresh the conversation first.")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                } else {
                    ForEach(sortedProviders, id: \.self) { provider in
                        Section(provider) {
                            ForEach(groupedProviders[provider] ?? []) { item in
                                Button {
                                    draftSelectedModelId = item.id
                                    if let options = item.reasoningOptions, !options.isEmpty {
                                        if !options.contains(where: { $0.id == draftReasoningEffort }) {
                                            draftReasoningEffort = item.defaultReasoning ?? options.first?.id ?? ""
                                        }
                                    } else {
                                        draftReasoningEffort = ""
                                    }
                                } label: {
                                    HStack {
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(item.name)
                                                .foregroundStyle(.primary)
                                            if item.name != item.model {
                                                Text(item.model)
                                                    .font(.caption2)
                                                    .foregroundStyle(.secondary)
                                            }
                                        }
                                        Spacer()
                                        if draftSelectedModelId == item.id {
                                            Image(systemName: "checkmark")
                                                .foregroundStyle(Color.accentColor)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            .navigationTitle("Model & Thinking")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        isModelPickerPresented = false
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Apply") {
                        isModelPickerPresented = false
                        if let chosen = activeModels.first(where: { $0.id == draftSelectedModelId }) {
                            Task {
                                await updateModel(chosen, reasoningEffort: draftReasoningEffort)
                            }
                        }
                    }
                    .disabled(activeModels.first(where: { $0.id == draftSelectedModelId }) == nil)
                }
            }
        }
    }

    private func openModelPicker() {
        if let providerId = currentModel?.providerInstanceId,
           let modelSlug = currentModel?.model
        {
            let targetId = "\(providerId)::\(modelSlug)"
            if activeModels.contains(where: { $0.id == targetId }) {
                draftSelectedModelId = targetId
            } else if let bySlug = activeModels.first(where: { $0.model == modelSlug }) {
                draftSelectedModelId = bySlug.id
            } else {
                draftSelectedModelId = activeModels.first?.id ?? ""
            }
        } else {
            draftSelectedModelId = activeModels.first?.id ?? ""
        }
        let selected = activeModels.first(where: { $0.id == draftSelectedModelId })
        if let currentEffort = currentModel?.reasoningEffort, !currentEffort.isEmpty {
            draftReasoningEffort = currentEffort
        } else {
            draftReasoningEffort = selected?.defaultReasoning ?? selected?.reasoningOptions?.first?.id ?? ""
        }
        isModelPickerPresented = true
    }

    @ViewBuilder
    private var subagentsSheet: some View {
        NavigationStack {
            List {
                if isRefreshingSubagents && displayedChildThreads.isEmpty {
                    HStack(spacing: 10) {
                        ProgressView()
                        Text("Loading subagents...")
                            .foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 8)
                } else if displayedChildThreads.isEmpty {
                    Text("No subagents or sidechats in this conversation yet.")
                        .foregroundStyle(.secondary)
                        .padding(.vertical, 8)
                } else {
                    ForEach(displayedChildThreads) { child in
                        Button {
                            isSubagentsSheetPresented = false
                            onSelectChildThread?(child)
                        } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                HStack(spacing: 6) {
                                    if child.isRunning {
                                        Circle()
                                            .fill(Color.green)
                                            .frame(width: 8, height: 8)
                                    }
                                    Text(child.title)
                                        .font(.headline)
                                        .lineLimit(1)
                                    Spacer(minLength: 4)
                                    if child.updatedAtMs > 0 {
                                        Text(Self.formatRelativeTime(ms: child.updatedAtMs))
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                    }
                                }
                                HStack(spacing: 6) {
                                    Text(child.childKindLabel)
                                        .font(.caption2)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(
                                            Capsule()
                                                .fill(Color.accentColor.opacity(0.14))
                                        )
                                        .foregroundStyle(Color.accentColor)
                                    if let modelName = child.model?.model, !modelName.isEmpty {
                                        Text(modelName)
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                            .lineLimit(1)
                                    }
                                }
                                if !child.preview.isEmpty {
                                    Text(child.preview)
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
            .navigationTitle("Subagents")
            .refreshable {
                await refreshChildThreads()
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") {
                        isSubagentsSheetPresented = false
                    }
                }
            }
        }
    }

    @MainActor
    private func updateForegroundPushFocus(isVisible: Bool) {
        guard let threadId, !threadId.isEmpty else { return }
        if isVisible && scenePhase == .active {
            pushPreferences.activeForegroundThreadId = threadId
        } else if pushPreferences.activeForegroundThreadId == threadId {
            pushPreferences.activeForegroundThreadId = nil
        }
    }

    @MainActor
    private func refreshChildThreads() async {
        guard connector != nil, let threadId, !threadId.isEmpty else { return }
        isRefreshingSubagents = true
        defer { isRefreshingSubagents = false }
        _ = await refreshThreadState(forceFull: true)
    }

    @ViewBuilder
    private func messageRow(_ message: StreamMessage) -> some View {
        HStack {
            if message.role == .user {
                Spacer(minLength: 40)
            }

            VStack(alignment: .leading, spacing: 4) {
                Text(message.role.rawValue.capitalized)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Text(message.text)
                    .font(.body)
                    .textSelection(.enabled)
            }
            .padding(10)
            .background(
                RoundedRectangle(cornerRadius: 10)
                    .fill(
                        message.role == .user
                            ? Color.accentColor.opacity(0.18)
                            : Color.secondary.opacity(0.12)
                    )
            )

            if message.role != .user {
                Spacer(minLength: 40)
            }
        }
    }

    @ViewBuilder
    private func approvalRow(_ approval: ApprovalPrompt) -> some View {
        let isBusy = resolvingApprovalIds.contains(approval.id)
        VStack(alignment: .leading, spacing: 6) {
            Text(approval.isHostApproval ? "Host Approval Required" : "Approval Required")
                .font(.caption)
                .bold()
                .foregroundStyle(.orange)
            Text(approval.text)
                .font(.footnote)
            HStack(spacing: 8) {
                Button("Approve") {
                    Task {
                        await respondToApproval(approval, allow: true)
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(isBusy)

                Button("Deny", role: .destructive) {
                    Task {
                        await respondToApproval(approval, allow: false)
                    }
                }
                .buttonStyle(.bordered)
                .disabled(isBusy)

                if isBusy {
                    ProgressView()
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func submitDraft() {
        let trimmed = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !isSending, !isReadOnlyDevice, !isSupervisedDeviceBlockedByThreadPermission else {
            return
        }
        draftText = ""
        if let connector, let threadId, !threadId.isEmpty {
            Task {
                await sendMessageViaRelay(connector: connector, threadId: threadId, text: trimmed)
            }
        } else {
            onSendMessage(trimmed)
        }
    }

    @MainActor
    private func stopActiveRun() async {
        guard let connector, let threadId, !threadId.isEmpty, !isStoppingThread else { return }
        isStoppingThread = true
        errorMessage = nil
        defer { isStoppingThread = false }
        do {
            try await connector.stopThread(threadId: threadId)
            awaitingReplyAfterSend = false
            await refreshThreadState()
        } catch {
            errorMessage = "Failed to stop run: \(error.localizedDescription)"
        }
    }

    @MainActor
    private func loadOlderHistory(cursor: String) async {
        guard let connector, let threadId, !threadId.isEmpty, !isLoadingOlderHistory else { return }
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
            persistThreadCache()
        } catch {
            errorMessage = "Failed to load earlier messages: \(error.localizedDescription)"
        }
    }

    @MainActor
    private func updateRuntimeMode(_ nextMode: String) async {
        guard let connector, let threadId, !threadId.isEmpty else { return }
        let previous = currentRuntimeMode
        currentRuntimeMode = nextMode
        isUpdatingControl = true
        errorMessage = nil
        defer { isUpdatingControl = false }
        do {
            try await connector.setThreadRuntimeMode(threadId: threadId, runtimeMode: nextMode)
            await refreshThreadState()
        } catch {
            currentRuntimeMode = previous
            errorMessage = "Permission update failed: \(error.localizedDescription)"
        }
    }

    @MainActor
    private func updateModel(_ chosen: RelayAvailableModel, reasoningEffort: String) async {
        guard let connector, let threadId, !threadId.isEmpty else { return }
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
        errorMessage = nil
        defer { isUpdatingControl = false }
        do {
            try await connector.setThreadModel(
                threadId: threadId,
                providerInstanceId: chosen.providerInstanceId,
                model: chosen.model,
                reasoningOptionId: chosen.reasoningOptionId,
                reasoningEffort: chosen.reasoningOptions != nil ? normalizedEffort : nil
            )
            await refreshThreadState()
        } catch {
            currentModel = previous
            errorMessage = "Model update failed: \(error.localizedDescription)"
        }
    }

    @MainActor
    private func applyCoordinatorUpdate(_ update: CoordinatorConfigurationUpdate) async {
        guard let connector, let threadId, !threadId.isEmpty else { return }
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
        errorMessage = nil
        defer { isUpdatingControl = false }
        do {
            try await connector.setThreadCoordinator(
                threadId: threadId,
                enabled: update.enabled,
                strategy: update.strategy,
                templateId: update.templateId,
                childRuntimeMode: update.childRuntimeMode,
                planReview: update.planReview,
                deliveryReview: update.deliveryReview,
                preferredLocale: Locale.preferredLanguages.first
            )
            await refreshThreadState()
        } catch {
            currentCoordinator = previous
            errorMessage = "Collaboration update failed: \(error.localizedDescription)"
        }
    }

    @MainActor
    private func observeThreadStream() async {
        guard let connector, let threadId, !threadId.isEmpty else { return }

        // On iOS unlock, the first request can transiently fail while sockets wake; retry once cleanly.
        var synced = await refreshThreadState()
        if !synced, !Task.isCancelled, scenePhase == .active {
            try? await Task.sleep(nanoseconds: 600_000_000)
            if Task.isCancelled { return }
            synced = await refreshThreadState()
        }
        guard (synced || hasHydratedThread), !Task.isCancelled else { return }

        var reconnectBackoffNs: UInt64 = 500_000_000

        while !Task.isCancelled && scenePhase == .active {
            do {
                let stream = try await connector.streamThreadEvents(
                    threadId: threadId,
                    afterSequence: lastThreadSequence,
                    watch: true,
                    reconnectOnCleanEOF: true
                )
                for try await event in stream {
                    if Task.isCancelled || scenePhase != .active { return }
                    streamFrameCounter &+= 1
                    reconnectBackoffNs = 500_000_000

                    if let payload = try? JSONDecoder().decode(RelayStreamEventPayload.self, from: event.payload),
                       Self.hasDirectStreamFields(payload)
                    {
                        applyStreamPayload(payload, threadId: threadId)
                    } else {
                        _ = await refreshThreadState()
                    }
                }
            } catch is CancellationError {
                return
            } catch RelayClientConnectorError.cancelled {
                return
            } catch {
                if scenePhase != .active || Task.isCancelled {
                    return
                }
                if !hasHydratedThread {
                    errorMessage = error.localizedDescription
                }
            }

            if Task.isCancelled || scenePhase != .active { return }

            try? await Task.sleep(nanoseconds: reconnectBackoffNs)
            reconnectBackoffNs = min(4_000_000_000, reconnectBackoffNs * 2)
            if Task.isCancelled || scenePhase != .active { return }
            _ = await refreshThreadState()
        }
    }

    @MainActor
    private func applyStreamPayload(_ payload: RelayStreamEventPayload, threadId: String) {
        let previousAssistantCount = syncedMessages.filter { $0.role == .assistant }.count
        let previousLastAssistantText = syncedMessages.last(where: { $0.role == .assistant })?.text

        lastThreadSequence = max(lastThreadSequence, payload.seq)
        if let av = payload.approvalVersion {
            lastApprovalVersion = av
        }
        if let running = payload.running {
            isThreadRunning = running
        }
        if let mode = payload.runtimeMode, !mode.isEmpty {
            currentRuntimeMode = mode
        }
        if let model = payload.model {
            currentModel = model
        }
        if let coordinator = payload.coordinator {
            currentCoordinator = coordinator
        }
        if let rawMessages = payload.messages {
            syncedMessages = Self.mergeMessages(
                existing: syncedMessages,
                updates: rawMessages.map(StreamMessage.init(from:))
            )
        }
        if let cards = payload.cards {
            cachedCards = cards
        }
        if let hostApprovals = payload.hostApprovals {
            cachedHostApprovals = hostApprovals
        }
        if payload.cards != nil || payload.hostApprovals != nil {
            syncedApprovals = cachedCards.compactMap(ApprovalPrompt.init(from:))
                + cachedHostApprovals.compactMap(ApprovalPrompt.init(from:))
        }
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

        let nextAssistantCount = syncedMessages.filter { $0.role == .assistant }.count
        let nextLastAssistantText = syncedMessages.last(where: { $0.role == .assistant })?.text
        if !isWorkInProgress,
           nextAssistantCount > previousAssistantCount || nextLastAssistantText != previousLastAssistantText
        {
            awaitingReplyAfterSend = false
        }

        hasHydratedThread = true
        errorMessage = nil
        persistThreadCache()
    }

    @MainActor
    @discardableResult
    private func refreshThreadState(forceFull: Bool = false) async -> Bool {
        guard let connector, let threadId, !threadId.isEmpty else { return false }
        if !hasHydratedThread && syncedMessages.isEmpty {
            isLoading = true
        }
        defer { isLoading = false }
        do {
            let previousAssistantCount = syncedMessages.filter { $0.role == .assistant }.count
            let previousLastAssistantText = syncedMessages.last(where: { $0.role == .assistant })?.text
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
            if let av = snapshot.approvalVersion {
                lastApprovalVersion = av
            }
            if let running = snapshot.running {
                isThreadRunning = running
            }
            if let access = snapshot.deviceAccess {
                currentDeviceAccess = access
            }
            var syncedNewCatalog = false
            if let models = snapshot.availableModels, !models.isEmpty {
                syncedModels = models
                syncedNewCatalog = true
            }
            if let templates = snapshot.coordinatorTemplates, !templates.isEmpty {
                syncedTemplates = templates
                syncedNewCatalog = true
            }
            if syncedNewCatalog {
                onCatalogSynced?(activeModels, activeTemplates)
            }
            if let mode = snapshot.runtimeMode, !mode.isEmpty {
                currentRuntimeMode = mode
            }
            if let model = snapshot.model {
                currentModel = model
            }
            if let coordinator = snapshot.coordinator {
                currentCoordinator = coordinator
            }
            if snapshot.unchanged != true {
                if snapshot.delta != true {
                    let nextCursor = snapshot.historyCursor?.trimmingCharacters(in: .whitespacesAndNewlines)
                    historyCursor = (nextCursor?.isEmpty == false) ? nextCursor : nil
                }
                if let rawMessages = snapshot.messages {
                    let mapped = rawMessages.map(StreamMessage.init(from:))
                    if snapshot.delta == true {
                        syncedMessages = Self.mergeMessages(existing: syncedMessages, updates: mapped)
                    } else {
                        syncedMessages = mapped
                    }
                }
                if let cards = snapshot.cards {
                    cachedCards = cards
                }
                if let rawHostApprovals = snapshot.hostApprovals {
                    cachedHostApprovals = rawHostApprovals
                }
                if snapshot.cards != nil || snapshot.hostApprovals != nil || snapshot.delta != true {
                    syncedApprovals = cachedCards.compactMap(ApprovalPrompt.init(from:))
                        + cachedHostApprovals.compactMap(ApprovalPrompt.init(from:))
                }
                if let rawChildren = snapshot.childThreads {
                    let mappedChildren = rawChildren.map(ThreadSummary.init(from:))
                    syncedChildThreads = ThreadSummary.childThreads(of: threadId, in: mappedChildren)
                    hasLoadedChildThreads = true
                    onThreadsUpdated?(mappedChildren)
                }

                let nextAssistantCount = syncedMessages.filter { $0.role == .assistant }.count
                let nextLastAssistantText = syncedMessages.last(where: { $0.role == .assistant })?.text
                if !isWorkInProgress,
                   nextAssistantCount > previousAssistantCount || nextLastAssistantText != previousLastAssistantText
                {
                    awaitingReplyAfterSend = false
                }
            }
            hasHydratedThread = true
            errorMessage = nil
            persistThreadCache()
            return true
        } catch is CancellationError {
            return false
        } catch RelayClientConnectorError.cancelled {
            return false
        } catch {
            if !hasHydratedThread {
                errorMessage = error.localizedDescription
            }
            return false
        }
    }

    @MainActor
    private func sendMessageViaRelay(
        connector: RelayClientConnector,
        threadId: String,
        text: String
    ) async {
        isSending = true
        errorMessage = nil
        let commandId = UUID().uuidString.lowercased()
        let optimistic = StreamMessage(id: commandId, role: .user, text: text)
        syncedMessages = Self.mergeMessages(existing: syncedMessages, updates: [optimistic])
        persistThreadCache()
        let framesBeforeSend = streamFrameCounter
        defer { isSending = false }

        do {
            try await connector.sendMessage(
                threadId: threadId,
                text: text,
                commandId: commandId
            )
            onSendMessage(text)
            awaitingReplyAfterSend = true
            isThreadRunning = true

            // Keep the persistent watch=true SSE stream open without tearing it down; if no SSE frame
            // arrives within 1.8s (e.g., network interface handoff stalled the open stream), perform a
            // non-disruptive catch-up sync and recycle the stream only if still silent.
            Task { @MainActor in
                try? await Task.sleep(nanoseconds: 1_800_000_000)
                guard !Task.isCancelled, scenePhase == .active, streamFrameCounter == framesBeforeSend else {
                    return
                }
                await refreshThreadState()
                try? await Task.sleep(nanoseconds: 2_000_000_000)
                guard !Task.isCancelled,
                      scenePhase == .active,
                      streamFrameCounter == framesBeforeSend,
                      (isWorkInProgress || awaitingReplyAfterSend)
                else {
                    return
                }
                streamSessionNonce &+= 1
            }
        } catch {
            syncedMessages.removeAll { $0.id == commandId }
            persistThreadCache()
            if draftText.isEmpty {
                draftText = text
            }
            errorMessage = "Failed to send message: \(error.localizedDescription)"
        }
    }

    @MainActor
    private func respondToApproval(_ approval: ApprovalPrompt, allow: Bool) async {
        guard let connector else {
            onRespondApproval?(approval, allow)
            return
        }
        resolvingApprovalIds.insert(approval.id)
        errorMessage = nil
        defer { resolvingApprovalIds.remove(approval.id) }

        do {
            if approval.isHostApproval {
                try await connector.respondToHostApproval(
                    requestId: approval.id,
                    approve: allow
                )
            } else if let threadId, !threadId.isEmpty {
                try await connector.respondToApproval(
                    threadId: threadId,
                    requestId: approval.id,
                    allow: allow
                )
            }
            syncedApprovals.removeAll { $0.id == approval.id }
            cachedCards.removeAll { $0.id == approval.id }
            cachedHostApprovals.removeAll { $0.requestId == approval.id }
            persistThreadCache()
            onRespondApproval?(approval, allow)
            await refreshThreadState()
        } catch {
            errorMessage = "Approval request failed: \(error.localizedDescription)"
        }
    }

    @MainActor
    private func persistThreadCache() {
        guard connector != nil, let threadId, !threadId.isEmpty else { return }
        let snapshot = CachedThreadSnapshot(
            threadId: threadId,
            seq: lastThreadSequence,
            approvalVersion: lastApprovalVersion,
            running: isThreadRunning,
            historyCursor: historyCursor,
            messages: syncedMessages.map { $0.toRelayItem() },
            cards: cachedCards,
            hostApprovals: cachedHostApprovals,
            childThreads: syncedChildThreads.map { $0.toRelayItem() },
            model: currentModel,
            coordinator: currentCoordinator,
            runtimeMode: currentRuntimeMode
        )
        snapshotCache.saveThread(snapshot, scope: cacheScope)
    }

    private static func hasDirectStreamFields(_ payload: RelayStreamEventPayload) -> Bool {
        payload.messages != nil
            || payload.cards != nil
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

    private static func formatRelativeTime(ms: UInt64) -> String {
        let date = Date(timeIntervalSince1970: TimeInterval(ms) / 1000.0)
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = .abbreviated
        return formatter.localizedString(for: date, relativeTo: Date())
    }
}
