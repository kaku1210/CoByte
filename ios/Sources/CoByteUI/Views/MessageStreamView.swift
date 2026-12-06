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

public struct MessageStreamView: View {
    public let threadId: String?
    public let threadTitle: String
    public let messages: [StreamMessage]
    public let pendingApprovals: [ApprovalPrompt]
    public let connector: RelayClientConnector?
    public let onSendMessage: (String) -> Void
    public let onRespondApproval: ((ApprovalPrompt, Bool) -> Void)?
    public let onUnpair: (() -> Void)?

    @State private var draftText = ""
    @State private var syncedMessages: [StreamMessage] = []
    @State private var syncedApprovals: [ApprovalPrompt] = []
    @State private var lastThreadSequence: UInt64 = 0
    @State private var isLoading = false
    @State private var isSending = false
    @State private var resolvingApprovalIds: Set<String> = []
    @State private var errorMessage: String?

    public init(
        threadId: String? = nil,
        threadTitle: String = "Messages",
        messages: [StreamMessage] = [],
        pendingApprovals: [ApprovalPrompt] = [],
        connector: RelayClientConnector? = nil,
        onSendMessage: @escaping (String) -> Void = { _ in },
        onRespondApproval: ((ApprovalPrompt, Bool) -> Void)? = nil,
        onUnpair: (() -> Void)? = nil
    ) {
        self.threadId = threadId
        self.threadTitle = threadTitle
        self.messages = messages
        self.pendingApprovals = pendingApprovals
        self.connector = connector
        self.onSendMessage = onSendMessage
        self.onRespondApproval = onRespondApproval
        self.onUnpair = onUnpair
    }

    private var displayedMessages: [StreamMessage] {
        connector != nil ? syncedMessages : messages
    }

    private var displayedApprovals: [ApprovalPrompt] {
        connector != nil ? syncedApprovals : pendingApprovals
    }

    private var streamTaskKey: String {
        let connectorId = connector.map { String(describing: ObjectIdentifier($0)) } ?? "static"
        return "\(connectorId)::\(threadId ?? "none")"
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
                                Text("Syncing messages from relay...")
                                    .foregroundStyle(.secondary)
                            }
                            .padding(.vertical, 8)
                        } else if displayedMessages.isEmpty {
                            Text("No messages in this thread yet.")
                                .foregroundStyle(.secondary)
                                .padding(.vertical, 8)
                        } else {
                            ForEach(displayedMessages) { message in
                                messageRow(message)
                                    .id(message.id)
                            }
                        }
                    }
                    .padding()
                }
                .onChange(of: displayedMessages.count) { _, _ in
                    if let lastId = displayedMessages.last?.id {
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
            .padding()
        }
        .navigationTitle(threadTitle)
        .toolbar {
            if let onUnpair {
                ToolbarItem(placement: .automatic) {
                    Button("Unpair", role: .destructive, action: onUnpair)
                }
            }
        }
        .task(id: streamTaskKey) {
            await observeThreadStream()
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
    private func observeThreadStream() async {
        guard let connector, let threadId, !threadId.isEmpty else { return }
        guard await refreshThreadState(), !Task.isCancelled else { return }

        do {
            let stream = try await connector.streamThreadEvents(
                threadId: threadId,
                afterSequence: lastThreadSequence,
                reconnectOnCleanEOF: false
            )
            for try await event in stream {
                if Task.isCancelled { break }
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
            errorMessage = error.localizedDescription
        }
    }

    @MainActor
    @discardableResult
    private func refreshThreadState() async -> Bool {
        guard let connector, let threadId, !threadId.isEmpty else { return false }
        isLoading = true
        defer { isLoading = false }
        do {
            let afterSeq: UInt64? = lastThreadSequence > 0 ? lastThreadSequence : nil
            let snapshot = try await connector.fetchThreadSnapshot(
                threadId: threadId,
                afterSequence: afterSeq
            )
            lastThreadSequence = max(lastThreadSequence, snapshot.seq)
            if snapshot.unchanged != true {
                if let rawMessages = snapshot.messages {
                    let mapped = rawMessages.map(StreamMessage.init(from:))
                    if snapshot.delta == true {
                        syncedMessages = Self.mergeMessages(existing: syncedMessages, updates: mapped)
                    } else {
                        syncedMessages = mapped
                    }
                }
                var approvals = (snapshot.cards ?? []).compactMap(ApprovalPrompt.init(from:))
                if let shell = try? await connector.fetchShellSnapshot(),
                   let rawHostApprovals = shell.hostApprovals
                {
                    approvals.append(contentsOf: rawHostApprovals.compactMap(ApprovalPrompt.init(from:)))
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
            await refreshThreadState()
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
}
