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

private struct RuntimeModeChoice: Identifiable, Hashable {
    let id: String
    let label: String

    static let all: [RuntimeModeChoice] = [
        RuntimeModeChoice(id: "approval-required", label: "Approval"),
        RuntimeModeChoice(id: "auto-accept-edits", label: "Auto Edits"),
        RuntimeModeChoice(id: "auto", label: "Auto"),
        RuntimeModeChoice(id: "full-access", label: "Full Access"),
    ]

    static func label(for id: String) -> String {
        all.first(where: { $0.id == id })?.label ?? id
    }
}

private struct CoordinatorChoice: Identifiable, Hashable {
    let id: String
    let enabled: Bool
    let strategy: String
    let label: String

    static let all: [CoordinatorChoice] = [
        CoordinatorChoice(id: "off", enabled: false, strategy: "off", label: "Off"),
        CoordinatorChoice(id: "auto", enabled: true, strategy: "auto", label: "Auto"),
        CoordinatorChoice(id: "model_relay", enabled: true, strategy: "model_relay", label: "Model Relay"),
        CoordinatorChoice(id: "background_split", enabled: true, strategy: "background_split", label: "Parallel Split"),
        CoordinatorChoice(id: "split_and_relay", enabled: true, strategy: "split_and_relay", label: "Split + Relay"),
    ]

    static func label(enabled: Bool, strategy: String?) -> String {
        guard enabled else { return "Off" }
        let key = strategy ?? "auto"
        return all.first(where: { $0.strategy == key })?.label ?? "Auto"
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
    public let deviceAccess: String?
    public let childThreads: [ThreadSummary]
    public let isChildThread: Bool
    public let connector: RelayClientConnector?
    public let onSendMessage: (String) -> Void
    public let onRespondApproval: ((ApprovalPrompt, Bool) -> Void)?
    public let onSelectChildThread: ((ThreadSummary) -> Void)?
    public let onThreadsUpdated: (([ThreadSummary]) -> Void)?

    @Environment(\.scenePhase) private var scenePhase

    @State private var draftText = ""
    @State private var syncedMessages: [StreamMessage] = []
    @State private var syncedApprovals: [ApprovalPrompt] = []
    @State private var syncedChildThreads: [ThreadSummary] = []
    @State private var hasLoadedChildThreads = false
    @State private var currentRuntimeMode: String
    @State private var currentModel: RelayModelSummary?
    @State private var currentCoordinator: RelayCoordinatorSummary?
    @State private var syncedModels: [RelayAvailableModel]
    @State private var currentDeviceAccess: String?
    @State private var lastThreadSequence: UInt64 = 0
    @State private var isLoading = false
    @State private var isThreadRunning = false
    @State private var awaitingReplyAfterSend = false
    @State private var streamSessionNonce = 0
    @State private var isSending = false
    @State private var isUpdatingControl = false
    @State private var isModelPickerPresented = false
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
        deviceAccess: String? = nil,
        childThreads: [ThreadSummary] = [],
        isChildThread: Bool = false,
        connector: RelayClientConnector? = nil,
        onSendMessage: @escaping (String) -> Void = { _ in },
        onRespondApproval: ((ApprovalPrompt, Bool) -> Void)? = nil,
        onSelectChildThread: ((ThreadSummary) -> Void)? = nil,
        onThreadsUpdated: (([ThreadSummary]) -> Void)? = nil,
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
        self.deviceAccess = deviceAccess
        self.childThreads = childThreads
        self.isChildThread = isChildThread
        self.connector = connector
        self.onSendMessage = onSendMessage
        self.onRespondApproval = onRespondApproval
        self.onSelectChildThread = onSelectChildThread
        self.onThreadsUpdated = onThreadsUpdated
        _ = onUnpair

        _currentRuntimeMode = State(initialValue: initialRuntimeMode ?? "approval-required")
        _currentModel = State(initialValue: initialModel)
        _currentCoordinator = State(initialValue: initialCoordinator)
        _syncedModels = State(initialValue: availableModels)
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

    private var subagentsPillLabel: String {
        displayedChildThreads.isEmpty ? "Subagents" : "Subagents · \(displayedChildThreads.count)"
    }

    private var activeModels: [RelayAvailableModel] {
        syncedModels.isEmpty ? availableModels : syncedModels
    }

    private var streamTaskKey: String {
        let connectorId = connector.map { String(describing: ObjectIdentifier($0)) } ?? "static"
        return "\(connectorId)::\(threadId ?? "none")::\(streamSessionNonce)"
    }

    private var scrollBottomSignature: String {
        let last = displayedMessages.last
        return "\(displayedMessages.count)::\(last?.id ?? "")::\(last?.text.count ?? 0)::\(isThreadRunning ? 1 : 0)"
    }

    private var modelPillLabel: String {
        let modelName = currentModel?.model ?? "Model"
        if let effort = currentModel?.reasoningEffort, !effort.isEmpty {
            return "\(modelName) · \(effort)"
        }
        return modelName
    }

    private var coordinatorPillLabel: String {
        let enabled = currentCoordinator?.enabled ?? false
        return "Collab: \(CoordinatorChoice.label(enabled: enabled, strategy: currentCoordinator?.strategy))"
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

            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 12) {
                        if isLoading && displayedMessages.isEmpty {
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
                            if isThreadRunning {
                                HStack(spacing: 8) {
                                    ProgressView()
                                        .controlSize(.small)
                                    Text("Thinking...")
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
                    if isThreadRunning {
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
                TextField("Message CoByte...", text: $draftText, axis: .vertical)
                    .lineLimit(1...4)
                    .textFieldStyle(.roundedBorder)
                    .onSubmit {
                        submitDraft()
                    }

                Button("Send") {
                    submitDraft()
                }
                .buttonStyle(.borderedProminent)
                .disabled(
                    isSending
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
        .sheet(isPresented: $isSubagentsSheetPresented) {
            subagentsSheet
        }
        .onChange(of: scenePhase) { _, newPhase in
            if newPhase == .active {
                streamSessionNonce &+= 1
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: CoByteUINotifications.pushNotificationOpened)) { _ in
            streamSessionNonce &+= 1
        }
        .task(id: streamTaskKey) {
            await observeThreadStream()
        }
    }

    @ViewBuilder
    private var controlBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                // 1. Permission mode (runtimeMode)
                Menu {
                    ForEach(RuntimeModeChoice.all) { choice in
                        Button {
                            Task {
                                await updateRuntimeMode(choice.id)
                            }
                        } label: {
                            if currentRuntimeMode == choice.id {
                                Label(choice.label, systemImage: "checkmark")
                            } else {
                                Text(choice.label)
                            }
                        }
                    }
                } label: {
                    pillLabel(
                        icon: "lock.shield",
                        text: RuntimeModeChoice.label(for: currentRuntimeMode)
                    )
                }
                .disabled(connector == nil || isUpdatingControl)

                // 2. Model + Thinking / Reasoning Effort
                Button {
                    openModelPicker()
                } label: {
                    pillLabel(icon: "cpu", text: modelPillLabel)
                }
                .buttonStyle(.plain)
                .disabled(connector == nil || isUpdatingControl)

                // 3. Coordinator / Auto-collaboration mode
                Menu {
                    ForEach(CoordinatorChoice.all) { choice in
                        Button {
                            Task {
                                await updateCoordinator(enabled: choice.enabled, strategy: choice.strategy)
                            }
                        } label: {
                            let activeStrategy = (currentCoordinator?.enabled ?? false)
                                ? (currentCoordinator?.strategy ?? "auto")
                                : "off"
                            if activeStrategy == choice.strategy {
                                Label(choice.label, systemImage: "checkmark")
                            } else {
                                Text(choice.label)
                            }
                        }
                    }
                } label: {
                    pillLabel(icon: "person.2.wave.2", text: coordinatorPillLabel)
                }
                .disabled(connector == nil || isUpdatingControl)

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
    private func refreshChildThreads() async {
        guard let connector, let threadId, !threadId.isEmpty else { return }
        isRefreshingSubagents = true
        defer { isRefreshingSubagents = false }
        if let shell = try? await connector.fetchShellSnapshot(),
           let rawThreads = shell.threads
        {
            let all = rawThreads.map(ThreadSummary.init(from:))
            syncedChildThreads = ThreadSummary.childThreads(of: threadId, in: all)
            hasLoadedChildThreads = true
            onThreadsUpdated?(all)
        }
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
        guard !trimmed.isEmpty, !isSending else { return }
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
    private func updateCoordinator(enabled: Bool, strategy: String) async {
        guard let connector, let threadId, !threadId.isEmpty else { return }
        let previous = currentCoordinator
        currentCoordinator = RelayCoordinatorSummary(enabled: enabled, strategy: strategy)
        isUpdatingControl = true
        errorMessage = nil
        defer { isUpdatingControl = false }
        do {
            try await connector.setThreadCoordinator(
                threadId: threadId,
                enabled: enabled,
                strategy: strategy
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
        guard synced, !Task.isCancelled else { return }

        var idleStartupChecks = 0
        var reconnectBackoffNs: UInt64 = 500_000_000

        while !Task.isCancelled && scenePhase == .active && (isThreadRunning || awaitingReplyAfterSend) {
            var sawEvents = false
            do {
                let stream = try await connector.streamThreadEvents(
                    threadId: threadId,
                    afterSequence: lastThreadSequence,
                    reconnectOnCleanEOF: false
                )
                for try await event in stream {
                    if Task.isCancelled { return }
                    sawEvents = true
                    reconnectBackoffNs = 500_000_000
                    if let payload = try? JSONDecoder().decode(RelayStreamEventPayload.self, from: event.payload),
                       payload.messages != nil || payload.cards != nil || payload.hostApprovals != nil
                    {
                        lastThreadSequence = max(lastThreadSequence, payload.seq)
                        if let rawMessages = payload.messages {
                            syncedMessages = Self.mergeMessages(
                                existing: syncedMessages,
                                updates: rawMessages.map(StreamMessage.init(from:))
                            )
                        }
                        if payload.cards != nil || payload.hostApprovals != nil {
                            let cardApprovals = (payload.cards ?? []).compactMap(ApprovalPrompt.init(from:))
                            let hostApprovals = (payload.hostApprovals ?? []).compactMap(ApprovalPrompt.init(from:))
                            syncedApprovals = cardApprovals + hostApprovals
                        }
                    } else {
                        _ = await refreshThreadState()
                    }
                }
            } catch is CancellationError {
                return
            } catch RelayClientConnectorError.cancelled {
                return
            } catch {
                // If the screen is locking or backgrounding, wait for the next foreground resume instead of showing stale errors.
                if scenePhase != .active || Task.isCancelled {
                    return
                }
                errorMessage = error.localizedDescription
            }

            if Task.isCancelled || scenePhase != .active { return }

            // Always catch up once after stream EOF or error so the final committed assistant reply renders immediately.
            let refreshed = await refreshThreadState()
            if Task.isCancelled || scenePhase != .active { return }

            if !isThreadRunning {
                if awaitingReplyAfterSend && !sawEvents && idleStartupChecks < 6 {
                    idleStartupChecks += 1
                    try? await Task.sleep(nanoseconds: 500_000_000)
                    continue
                }
                awaitingReplyAfterSend = false
                break
            }

            idleStartupChecks = 0
            if !refreshed || !sawEvents {
                try? await Task.sleep(nanoseconds: reconnectBackoffNs)
                reconnectBackoffNs = min(4_000_000_000, reconnectBackoffNs * 2)
            }
        }
    }

    @MainActor
    @discardableResult
    private func refreshThreadState(forceFull: Bool = false) async -> Bool {
        guard let connector, let threadId, !threadId.isEmpty else { return false }
        isLoading = true
        defer { isLoading = false }
        do {
            let previousAssistantCount = syncedMessages.filter { $0.role == .assistant }.count
            let previousLastAssistantText = syncedMessages.last(where: { $0.role == .assistant })?.text
            let afterSeq: UInt64? = (!forceFull && lastThreadSequence > 0) ? lastThreadSequence : nil
            let snapshot = try await connector.fetchThreadSnapshot(
                threadId: threadId,
                afterSequence: afterSeq
            )
            lastThreadSequence = max(lastThreadSequence, snapshot.seq)
            if let running = snapshot.running {
                isThreadRunning = running
            }
            if let access = snapshot.deviceAccess {
                currentDeviceAccess = access
            }
            if let models = snapshot.availableModels, !models.isEmpty {
                syncedModels = models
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
                if let rawMessages = snapshot.messages {
                    let mapped = rawMessages.map(StreamMessage.init(from:))
                    if snapshot.delta == true {
                        syncedMessages = Self.mergeMessages(existing: syncedMessages, updates: mapped)
                    } else {
                        syncedMessages = mapped
                    }
                }
                let nextAssistantCount = syncedMessages.filter { $0.role == .assistant }.count
                let nextLastAssistantText = syncedMessages.last(where: { $0.role == .assistant })?.text
                if !isThreadRunning,
                   nextAssistantCount > previousAssistantCount || nextLastAssistantText != previousLastAssistantText
                {
                    awaitingReplyAfterSend = false
                }
                var approvals = (snapshot.cards ?? []).compactMap(ApprovalPrompt.init(from:))
                if let shell = try? await connector.fetchShellSnapshot() {
                    if let rawHostApprovals = shell.hostApprovals {
                        approvals.append(contentsOf: rawHostApprovals.compactMap(ApprovalPrompt.init(from:)))
                    }
                    if let rawThreads = shell.threads {
                        let all = rawThreads.map(ThreadSummary.init(from:))
                        syncedChildThreads = ThreadSummary.childThreads(of: threadId, in: all)
                        hasLoadedChildThreads = true
                        onThreadsUpdated?(all)
                    }
                }
                syncedApprovals = approvals
            }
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
            streamSessionNonce &+= 1
        } catch {
            syncedMessages.removeAll { $0.id == commandId }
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
            onRespondApproval?(approval, allow)
            await refreshThreadState()
        } catch {
            errorMessage = "Approval request failed: \(error.localizedDescription)"
        }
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
