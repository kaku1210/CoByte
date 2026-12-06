import Foundation

/// Wire summary of a project returned by `sync.shell` or streamed shell updates.
public struct RelayProjectItem: Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let title: String
    public let subtitle: String?

    public init(id: String, title: String, subtitle: String? = nil) {
        self.id = id
        self.title = title
        self.subtitle = subtitle
    }
}

/// Wire summary of the model attached to a remote thread.
public struct RelayModelSummary: Codable, Equatable, Hashable, Sendable {
    public let providerInstanceId: String?
    public let providerLabel: String?
    public let model: String?

    public init(
        providerInstanceId: String? = nil,
        providerLabel: String? = nil,
        model: String? = nil
    ) {
        self.providerInstanceId = providerInstanceId
        self.providerLabel = providerLabel
        self.model = model
    }
}

/// Wire summary of a thread returned by `sync.shell` or streamed shell updates.
public struct RelayThreadItem: Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let projectId: String
    public let title: String
    public let running: Bool?
    public let preview: String?
    public let runtimeMode: String?
    public let interactionMode: String?
    public let model: RelayModelSummary?

    public init(
        id: String,
        projectId: String,
        title: String,
        running: Bool? = nil,
        preview: String? = nil,
        runtimeMode: String? = nil,
        interactionMode: String? = nil,
        model: RelayModelSummary? = nil
    ) {
        self.id = id
        self.projectId = projectId
        self.title = title
        self.running = running
        self.preview = preview
        self.runtimeMode = runtimeMode
        self.interactionMode = interactionMode
        self.model = model
    }
}

/// Wire conversation message returned by `sync.thread` or streamed thread updates.
public struct RelayThreadMessageItem: Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let role: String
    public let text: String

    public init(id: String, role: String, text: String) {
        self.id = id
        self.role = role
        self.text = text
    }
}

/// Wire pending approval or question card returned by `sync.thread`.
public struct RelayPendingCard: Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let kind: String
    public let text: String

    public init(id: String, kind: String, text: String) {
        self.id = id
        self.kind = kind
        self.text = text
    }
}

/// Wire host control-plane approval returned by `sync.shell`.
public struct RelayHostApprovalItem: Codable, Equatable, Hashable, Sendable {
    public let requestId: String
    public let kind: String
    public let pluginId: String
    public let riskLevel: String
    public let summary: String
    public let status: String

    public init(
        requestId: String,
        kind: String,
        pluginId: String,
        riskLevel: String,
        summary: String,
        status: String
    ) {
        self.requestId = requestId
        self.kind = kind
        self.pluginId = pluginId
        self.riskLevel = riskLevel
        self.summary = summary
        self.status = status
    }
}

/// Decrypted reply payload returned by `sync.shell`.
public struct RelayShellSnapshotReply: Codable, Equatable, Sendable {
    public let seq: UInt64
    public let unchanged: Bool?
    public let delta: Bool?
    public let projects: [RelayProjectItem]?
    public let threads: [RelayThreadItem]?
    public let removedThreadIds: [String]?
    public let hostApprovals: [RelayHostApprovalItem]?
    public let approvalVersion: UInt64?

    public init(
        seq: UInt64,
        unchanged: Bool? = nil,
        delta: Bool? = nil,
        projects: [RelayProjectItem]? = nil,
        threads: [RelayThreadItem]? = nil,
        removedThreadIds: [String]? = nil,
        hostApprovals: [RelayHostApprovalItem]? = nil,
        approvalVersion: UInt64? = nil
    ) {
        self.seq = seq
        self.unchanged = unchanged
        self.delta = delta
        self.projects = projects
        self.threads = threads
        self.removedThreadIds = removedThreadIds
        self.hostApprovals = hostApprovals
        self.approvalVersion = approvalVersion
    }
}

/// Decrypted reply payload returned by `sync.thread`.
public struct RelayThreadSnapshotReply: Codable, Equatable, Sendable {
    public let seq: UInt64
    public let unchanged: Bool?
    public let delta: Bool?
    public let running: Bool?
    public let historyCursor: String?
    public let messages: [RelayThreadMessageItem]?
    public let cards: [RelayPendingCard]?

    public init(
        seq: UInt64,
        unchanged: Bool? = nil,
        delta: Bool? = nil,
        running: Bool? = nil,
        historyCursor: String? = nil,
        messages: [RelayThreadMessageItem]? = nil,
        cards: [RelayPendingCard]? = nil
    ) {
        self.seq = seq
        self.unchanged = unchanged
        self.delta = delta
        self.running = running
        self.historyCursor = historyCursor
        self.messages = messages
        self.cards = cards
    }
}

/// Decrypted payload carried inside an SSE `RelayStreamEvent`.
/// Real CoByte hosts emit `{ "seq": N }` notifications; extended relay streams may also embed entities directly.
public struct RelayStreamEventPayload: Codable, Equatable, Sendable {
    public let seq: UInt64
    public let projects: [RelayProjectItem]?
    public let threads: [RelayThreadItem]?
    public let removedThreadIds: [String]?
    public let messages: [RelayThreadMessageItem]?
    public let cards: [RelayPendingCard]?
    public let hostApprovals: [RelayHostApprovalItem]?

    public init(
        seq: UInt64,
        projects: [RelayProjectItem]? = nil,
        threads: [RelayThreadItem]? = nil,
        removedThreadIds: [String]? = nil,
        messages: [RelayThreadMessageItem]? = nil,
        cards: [RelayPendingCard]? = nil,
        hostApprovals: [RelayHostApprovalItem]? = nil
    ) {
        self.seq = seq
        self.projects = projects
        self.threads = threads
        self.removedThreadIds = removedThreadIds
        self.messages = messages
        self.cards = cards
        self.hostApprovals = hostApprovals
    }
}
