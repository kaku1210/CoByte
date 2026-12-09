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
    public let reasoningOptionId: String?
    public let reasoningEffort: String?

    public init(
        providerInstanceId: String? = nil,
        providerLabel: String? = nil,
        model: String? = nil,
        reasoningOptionId: String? = nil,
        reasoningEffort: String? = nil
    ) {
        self.providerInstanceId = providerInstanceId
        self.providerLabel = providerLabel
        self.model = model
        self.reasoningOptionId = reasoningOptionId
        self.reasoningEffort = reasoningEffort
    }
}

/// Wire summary of a reasoning / thinking effort option for a model.
public struct RelayReasoningOption: Codable, Equatable, Hashable, Sendable, Identifiable {
    public let id: String
    public let label: String

    public init(id: String, label: String) {
        self.id = id
        self.label = label
    }
}

/// Wire descriptor for a host-available provider model and its reasoning effort choices.
public struct RelayAvailableModel: Codable, Equatable, Hashable, Sendable, Identifiable {
    public let providerInstanceId: String
    public let providerLabel: String
    public let model: String
    public let name: String
    public let reasoningOptionId: String?
    public let reasoningLabel: String?
    public let reasoningOptions: [RelayReasoningOption]?
    public let defaultReasoning: String?

    public var id: String { "\(providerInstanceId)::\(model)" }

    public init(
        providerInstanceId: String,
        providerLabel: String,
        model: String,
        name: String,
        reasoningOptionId: String? = nil,
        reasoningLabel: String? = nil,
        reasoningOptions: [RelayReasoningOption]? = nil,
        defaultReasoning: String? = nil
    ) {
        self.providerInstanceId = providerInstanceId
        self.providerLabel = providerLabel
        self.model = model
        self.name = name
        self.reasoningOptionId = reasoningOptionId
        self.reasoningLabel = reasoningLabel
        self.reasoningOptions = reasoningOptions
        self.defaultReasoning = defaultReasoning
    }
}

/// Wire summary of a resolved coordinator tier (`L0`, `L1`, `L2`) returned by `sync.shell` or `sync.thread`.
public struct RelayCoordinatorTierSummary: Codable, Equatable, Hashable, Sendable, Identifiable {
    public let tier: String
    public let providerLabel: String
    public let model: String
    public let reasoningEffort: String?
    public let source: String?

    public var id: String { tier }

    public init(
        tier: String,
        providerLabel: String,
        model: String,
        reasoningEffort: String? = nil,
        source: String? = nil
    ) {
        self.tier = tier
        self.providerLabel = providerLabel
        self.model = model
        self.reasoningEffort = reasoningEffort
        self.source = source
    }
}

/// Wire descriptor for a host-configured coordinator role template.
public struct RelayCoordinatorTemplateItem: Codable, Equatable, Hashable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let description: String?
    public let mode: String?
    public let childRuntimeMode: String?

    public init(
        id: String,
        name: String,
        description: String? = nil,
        mode: String? = nil,
        childRuntimeMode: String? = nil
    ) {
        self.id = id
        self.name = name
        self.description = description
        self.mode = mode
        self.childRuntimeMode = childRuntimeMode
    }
}

/// Wire summary of coordinator mode attached to a remote thread.
public struct RelayCoordinatorSummary: Codable, Equatable, Hashable, Sendable {
    public let enabled: Bool
    public let strategy: String?
    public let templateId: String?
    public let templateName: String?
    public let childRuntimeMode: String?
    public let activeRoute: String?
    public let switchStatus: String?
    public let planReview: String?
    public let deliveryReview: String?
    public let tiers: [RelayCoordinatorTierSummary]?

    public init(
        enabled: Bool,
        strategy: String? = nil,
        templateId: String? = nil,
        templateName: String? = nil,
        childRuntimeMode: String? = nil,
        activeRoute: String? = nil,
        switchStatus: String? = nil,
        planReview: String? = nil,
        deliveryReview: String? = nil,
        tiers: [RelayCoordinatorTierSummary]? = nil
    ) {
        self.enabled = enabled
        self.strategy = strategy
        self.templateId = templateId
        self.templateName = templateName
        self.childRuntimeMode = childRuntimeMode
        self.activeRoute = activeRoute
        self.switchStatus = switchStatus
        self.planReview = planReview
        self.deliveryReview = deliveryReview
        self.tiers = tiers
    }
}

/// Wire summary of a thread returned by `sync.shell` or streamed shell updates.
public struct RelayThreadItem: Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let projectId: String
    public let title: String
    public let running: Bool?
    public let updatedAtMs: UInt64?
    public let preview: String?
    public let parentThreadId: String?
    public let rootThreadId: String?
    public let relationshipToParent: String?
    public let sideChat: Bool?
    public let workflowStep: Bool?
    public let archived: Bool?
    public let isChild: Bool?
    public let runtimeMode: String?
    public let interactionMode: String?
    public let model: RelayModelSummary?
    public let coordinator: RelayCoordinatorSummary?
    public let pinned: Bool?
    public let snoozed: Bool?
    public let snoozedUntil: String?
    public let settled: Bool?
    public let branch: String?
    public let worktreePath: String?
    public let pendingApprovalCount: Int?

    /// True for subagents, subtasks, sidechats, and workflow steps that belong under their parent thread rather than the top-level list.
    public var isChildThread: Bool {
        if isChild == true || sideChat == true || workflowStep == true {
            return true
        }
        if relationshipToParent == "subagent" || relationshipToParent == "subtask" {
            return true
        }
        return id.hasPrefix("thread:delegated-task:")
    }

    public init(
        id: String,
        projectId: String,
        title: String,
        running: Bool? = nil,
        updatedAtMs: UInt64? = nil,
        preview: String? = nil,
        parentThreadId: String? = nil,
        rootThreadId: String? = nil,
        relationshipToParent: String? = nil,
        sideChat: Bool? = nil,
        workflowStep: Bool? = nil,
        archived: Bool? = nil,
        isChild: Bool? = nil,
        runtimeMode: String? = nil,
        interactionMode: String? = nil,
        model: RelayModelSummary? = nil,
        coordinator: RelayCoordinatorSummary? = nil,
        pinned: Bool? = nil,
        snoozed: Bool? = nil,
        snoozedUntil: String? = nil,
        settled: Bool? = nil,
        branch: String? = nil,
        worktreePath: String? = nil,
        pendingApprovalCount: Int? = nil
    ) {
        self.id = id
        self.projectId = projectId
        self.title = title
        self.running = running
        self.updatedAtMs = updatedAtMs
        self.preview = preview
        self.parentThreadId = parentThreadId
        self.rootThreadId = rootThreadId
        self.relationshipToParent = relationshipToParent
        self.sideChat = sideChat
        self.workflowStep = workflowStep
        self.archived = archived
        self.isChild = isChild
        self.runtimeMode = runtimeMode
        self.interactionMode = interactionMode
        self.model = model
        self.coordinator = coordinator
        self.pinned = pinned
        self.snoozed = snoozed
        self.snoozedUntil = snoozedUntil
        self.settled = settled
        self.branch = branch
        self.worktreePath = worktreePath
        self.pendingApprovalCount = pendingApprovalCount
    }
}

/// Wire conversation message returned by `sync.thread` or streamed thread updates.
public struct RelayThreadMessageItem: Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let role: String
    public let text: String
    public let attachments: [RelayAttachmentItem]?
    public let createdAtMs: UInt64?
    public let turnId: String?

    public init(
        id: String,
        role: String,
        text: String,
        attachments: [RelayAttachmentItem]? = nil,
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
}

/// Wire pending approval, question, or secret card returned by `sync.thread`.
public struct RelayPendingCard: Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let kind: String
    public let text: String
    public let command: String?
    public let filePath: String?
    public let diffPreview: String?
    public let expiresAtMs: UInt64?
    public let questions: [RelayQuestionPrompt]?
    public let secretFields: [RelaySecretField]?

    public init(
        id: String,
        kind: String,
        text: String,
        command: String? = nil,
        filePath: String? = nil,
        diffPreview: String? = nil,
        expiresAtMs: UInt64? = nil,
        questions: [RelayQuestionPrompt]? = nil,
        secretFields: [RelaySecretField]? = nil
    ) {
        self.id = id
        self.kind = kind
        self.text = text
        self.command = command
        self.filePath = filePath
        self.diffPreview = diffPreview
        self.expiresAtMs = expiresAtMs
        self.questions = questions
        self.secretFields = secretFields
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
    public let reasons: [String]?
    public let diffPreview: String?
    public let expiresAtMs: UInt64?

    public init(
        requestId: String,
        kind: String,
        pluginId: String,
        riskLevel: String,
        summary: String,
        status: String,
        reasons: [String]? = nil,
        diffPreview: String? = nil,
        expiresAtMs: UInt64? = nil
    ) {
        self.requestId = requestId
        self.kind = kind
        self.pluginId = pluginId
        self.riskLevel = riskLevel
        self.summary = summary
        self.status = status
        self.reasons = reasons
        self.diffPreview = diffPreview
        self.expiresAtMs = expiresAtMs
    }
}

/// Decrypted reply payload returned by `thread.create`.
public struct RelayCreateThreadReply: Codable, Equatable, Sendable {
    public let threadId: String
    public let projectId: String?
    public let title: String?
    public let runtimeMode: String?
    public let seq: UInt64

    public init(
        threadId: String,
        projectId: String? = nil,
        title: String? = nil,
        runtimeMode: String? = nil,
        seq: UInt64
    ) {
        self.threadId = threadId
        self.projectId = projectId
        self.title = title
        self.runtimeMode = runtimeMode
        self.seq = seq
    }
}

/// Decrypted reply payload returned by `sync.shell`.
public struct RelayShellSnapshotReply: Codable, Equatable, Sendable {
    public let seq: UInt64
    public let unchanged: Bool?
    public let delta: Bool?
    public let deviceAccess: String?
    public let projects: [RelayProjectItem]?
    public let threads: [RelayThreadItem]?
    public let removedThreadIds: [String]?
    public let availableModels: [RelayAvailableModel]?
    public let coordinatorTemplates: [RelayCoordinatorTemplateItem]?
    public let hostApprovals: [RelayHostApprovalItem]?
    public let approvalVersion: UInt64?

    public init(
        seq: UInt64,
        unchanged: Bool? = nil,
        delta: Bool? = nil,
        deviceAccess: String? = nil,
        projects: [RelayProjectItem]? = nil,
        threads: [RelayThreadItem]? = nil,
        removedThreadIds: [String]? = nil,
        availableModels: [RelayAvailableModel]? = nil,
        coordinatorTemplates: [RelayCoordinatorTemplateItem]? = nil,
        hostApprovals: [RelayHostApprovalItem]? = nil,
        approvalVersion: UInt64? = nil
    ) {
        self.seq = seq
        self.unchanged = unchanged
        self.delta = delta
        self.deviceAccess = deviceAccess
        self.projects = projects
        self.threads = threads
        self.removedThreadIds = removedThreadIds
        self.availableModels = availableModels
        self.coordinatorTemplates = coordinatorTemplates
        self.hostApprovals = hostApprovals
        self.approvalVersion = approvalVersion
    }
}

/// Decrypted reply payload returned by `sync.thread`.
public struct RelayThreadSnapshotReply: Codable, Equatable, Sendable {
    public let seq: UInt64
    public let unchanged: Bool?
    public let delta: Bool?
    public let deviceAccess: String?
    public let running: Bool?
    public let historyCursor: String?
    public let messages: [RelayThreadMessageItem]?
    public let turnItems: [RelayTurnItem]?
    public let cards: [RelayPendingCard]?
    public let queuedMessages: [RelayQueuedMessageItem]?
    public let childThreads: [RelayThreadItem]?
    public let hostApprovals: [RelayHostApprovalItem]?
    public let approvalVersion: UInt64?
    public let model: RelayModelSummary?
    public let coordinator: RelayCoordinatorSummary?
    public let runtimeMode: String?
    public let interactionMode: String?
    public let availableModels: [RelayAvailableModel]?
    public let coordinatorTemplates: [RelayCoordinatorTemplateItem]?

    public init(
        seq: UInt64,
        unchanged: Bool? = nil,
        delta: Bool? = nil,
        deviceAccess: String? = nil,
        running: Bool? = nil,
        historyCursor: String? = nil,
        messages: [RelayThreadMessageItem]? = nil,
        turnItems: [RelayTurnItem]? = nil,
        cards: [RelayPendingCard]? = nil,
        queuedMessages: [RelayQueuedMessageItem]? = nil,
        childThreads: [RelayThreadItem]? = nil,
        hostApprovals: [RelayHostApprovalItem]? = nil,
        approvalVersion: UInt64? = nil,
        model: RelayModelSummary? = nil,
        coordinator: RelayCoordinatorSummary? = nil,
        runtimeMode: String? = nil,
        interactionMode: String? = nil,
        availableModels: [RelayAvailableModel]? = nil,
        coordinatorTemplates: [RelayCoordinatorTemplateItem]? = nil
    ) {
        self.seq = seq
        self.unchanged = unchanged
        self.delta = delta
        self.deviceAccess = deviceAccess
        self.running = running
        self.historyCursor = historyCursor
        self.messages = messages
        self.turnItems = turnItems
        self.cards = cards
        self.queuedMessages = queuedMessages
        self.childThreads = childThreads
        self.hostApprovals = hostApprovals
        self.approvalVersion = approvalVersion
        self.model = model
        self.coordinator = coordinator
        self.runtimeMode = runtimeMode
        self.interactionMode = interactionMode
        self.availableModels = availableModels
        self.coordinatorTemplates = coordinatorTemplates
    }
}

/// Decrypted payload carried inside an SSE `RelayStreamEvent`.
/// Real CoByte hosts emit `{ "seq": N }` notifications, incremental text deltas (`kind == "delta"`),
/// or direct entity/structural snapshots when `watch: true`.
public struct RelayStreamEventPayload: Codable, Equatable, Sendable {
    public let seq: UInt64
    public let kind: String?
    public let threadId: String?
    public let messageId: String?
    public let role: String?
    public let appendText: String?
    public let fullLength: Int?
    public let running: Bool?
    public let projects: [RelayProjectItem]?
    public let threads: [RelayThreadItem]?
    public let removedThreadIds: [String]?
    public let messages: [RelayThreadMessageItem]?
    public let turnItems: [RelayTurnItem]?
    public let cards: [RelayPendingCard]?
    public let queuedMessages: [RelayQueuedMessageItem]?
    public let hostApprovals: [RelayHostApprovalItem]?
    public let approvalVersion: UInt64?
    public let model: RelayModelSummary?
    public let coordinator: RelayCoordinatorSummary?
    public let runtimeMode: String?
    public let interactionMode: String?

    /// True when this SSE payload carries an incremental text delta (`kind == "delta"`).
    public var isTextDelta: Bool {
        kind == "delta" && messageId != nil && appendText != nil
    }

    /// Converts this payload into a strongly-typed `RelayStreamDeltaPayload` when `isTextDelta` is true.
    public var asTextDelta: RelayStreamDeltaPayload? {
        guard kind == "delta", let messageId, let appendText else {
            return nil
        }
        return RelayStreamDeltaPayload(
            kind: "delta",
            threadId: threadId,
            messageId: messageId,
            role: role,
            appendText: appendText,
            fullLength: fullLength,
            seq: seq
        )
    }

    public init(
        seq: UInt64,
        kind: String? = nil,
        threadId: String? = nil,
        messageId: String? = nil,
        role: String? = nil,
        appendText: String? = nil,
        fullLength: Int? = nil,
        running: Bool? = nil,
        projects: [RelayProjectItem]? = nil,
        threads: [RelayThreadItem]? = nil,
        removedThreadIds: [String]? = nil,
        messages: [RelayThreadMessageItem]? = nil,
        turnItems: [RelayTurnItem]? = nil,
        cards: [RelayPendingCard]? = nil,
        queuedMessages: [RelayQueuedMessageItem]? = nil,
        hostApprovals: [RelayHostApprovalItem]? = nil,
        approvalVersion: UInt64? = nil,
        model: RelayModelSummary? = nil,
        coordinator: RelayCoordinatorSummary? = nil,
        runtimeMode: String? = nil,
        interactionMode: String? = nil
    ) {
        self.seq = seq
        self.kind = kind
        self.threadId = threadId
        self.messageId = messageId
        self.role = role
        self.appendText = appendText
        self.fullLength = fullLength
        self.running = running
        self.projects = projects
        self.threads = threads
        self.removedThreadIds = removedThreadIds
        self.messages = messages
        self.turnItems = turnItems
        self.cards = cards
        self.queuedMessages = queuedMessages
        self.hostApprovals = hostApprovals
        self.approvalVersion = approvalVersion
        self.model = model
        self.coordinator = coordinator
        self.runtimeMode = runtimeMode
        self.interactionMode = interactionMode
    }
}
