import Foundation

// MARK: - Rich Message, Turn & Interaction Wire Models

/// Wire metadata for a media or file attachment associated with a conversation message.
public struct RelayAttachmentItem: Codable, Equatable, Hashable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let mimeType: String
    public let sizeBytes: Int
    public let width: Int?
    public let height: Int?

    public init(
        id: String,
        name: String,
        mimeType: String,
        sizeBytes: Int,
        width: Int? = nil,
        height: Int? = nil
    ) {
        self.id = id
        self.name = name
        self.mimeType = mimeType
        self.sizeBytes = sizeBytes
        self.width = width
        self.height = height
    }
}

/// Wire checklist step inside a `task_list` `RelayTurnItem`.
public struct RelayTaskStepItem: Codable, Equatable, Hashable, Sendable, Identifiable {
    public let id: String
    public let text: String
    public let status: String
    public let detail: String?

    public init(
        id: String,
        text: String,
        status: String,
        detail: String? = nil
    ) {
        self.id = id
        self.text = text
        self.status = status
        self.detail = detail
    }
}

/// Rich structured turn item emitted alongside messages in `sync.thread` and SSE snapshots.
/// Supported `kind` values include `"tool_call"`, `"reasoning"`, `"task_list"`,
/// `"checkpoint"`, `"html_render"`, and `"system"`.
public struct RelayTurnItem: Codable, Equatable, Hashable, Sendable, Identifiable {
    public let id: String
    public let turnId: String?
    public let kind: String
    public let title: String
    public let status: String?
    public let summary: String?
    public let detail: String?
    public let toolName: String?
    public let filePath: String?
    public let diffPreview: String?
    public let durationMs: Int?
    public let steps: [RelayTaskStepItem]?
    public let checkpointId: String?
    public let html: String?
    public let createdAtMs: UInt64?

    public init(
        id: String,
        turnId: String? = nil,
        kind: String,
        title: String,
        status: String? = nil,
        summary: String? = nil,
        detail: String? = nil,
        toolName: String? = nil,
        filePath: String? = nil,
        diffPreview: String? = nil,
        durationMs: Int? = nil,
        steps: [RelayTaskStepItem]? = nil,
        checkpointId: String? = nil,
        html: String? = nil,
        createdAtMs: UInt64? = nil
    ) {
        self.id = id
        self.turnId = turnId
        self.kind = kind
        self.title = title
        self.status = status
        self.summary = summary
        self.detail = detail
        self.toolName = toolName
        self.filePath = filePath
        self.diffPreview = diffPreview
        self.durationMs = durationMs
        self.steps = steps
        self.checkpointId = checkpointId
        self.html = html
        self.createdAtMs = createdAtMs
    }
}

/// Single interactive question prompt inside a pending `question` / `ask_question` card.
public struct RelayQuestionPrompt: Codable, Equatable, Hashable, Sendable {
    public let id: String?
    public let question: String
    public let options: [String]
    public let isMultiSelect: Bool?

    /// Stable identifier suitable for SwiftUI list diffing even when the host omits `id`.
    public var stableId: String {
        if let id, !id.isEmpty {
            return id
        }
        return question
    }

    public init(
        id: String? = nil,
        question: String,
        options: [String],
        isMultiSelect: Bool? = nil
    ) {
        self.id = id
        self.question = question
        self.options = options
        self.isMultiSelect = isMultiSelect
    }
}

/// Single secret input field inside a pending `request_secret` card.
public struct RelaySecretField: Codable, Equatable, Hashable, Sendable, Identifiable {
    public let name: String
    public let label: String
    public let placeholder: String?

    public var id: String { name }

    public init(
        name: String,
        label: String,
        placeholder: String? = nil
    ) {
        self.name = name
        self.label = label
        self.placeholder = placeholder
    }
}

/// Wire summary of a queued message waiting to execute on a busy thread.
/// Accepts both Phase 1A `{ runId, messageId, text, queuePosition, createdAtMs }` and `{ id, text, createdAtMs }`.
public struct RelayQueuedMessageItem: Codable, Equatable, Hashable, Sendable, Identifiable {
    public let id: String
    public let runId: String?
    public let messageId: String?
    public let text: String
    public let queuePosition: Int?
    public let createdAtMs: UInt64?

    enum CodingKeys: String, CodingKey {
        case id
        case runId
        case messageId
        case text
        case queuePosition
        case createdAtMs
    }

    public init(
        id: String,
        runId: String? = nil,
        messageId: String? = nil,
        text: String,
        queuePosition: Int? = nil,
        createdAtMs: UInt64? = nil
    ) {
        self.id = id
        self.runId = runId ?? id
        self.messageId = messageId
        self.text = text
        self.queuePosition = queuePosition
        self.createdAtMs = createdAtMs
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let decodedRunId = try container.decodeIfPresent(String.self, forKey: .runId)
        let decodedId = try container.decodeIfPresent(String.self, forKey: .id)
        let decodedMessageId = try container.decodeIfPresent(String.self, forKey: .messageId)
        guard let resolvedId = decodedId ?? decodedRunId ?? decodedMessageId else {
            throw DecodingError.keyNotFound(
                CodingKeys.id,
                DecodingError.Context(
                    codingPath: decoder.codingPath,
                    debugDescription: "Expected id, runId, or messageId in RelayQueuedMessageItem."
                )
            )
        }
        self.id = resolvedId
        self.runId = decodedRunId ?? resolvedId
        self.messageId = decodedMessageId
        self.text = try container.decodeIfPresent(String.self, forKey: .text) ?? ""
        self.queuePosition = try container.decodeIfPresent(Int.self, forKey: .queuePosition)
        self.createdAtMs = try container.decodeIfPresent(UInt64.self, forKey: .createdAtMs)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encodeIfPresent(runId, forKey: .runId)
        try container.encodeIfPresent(messageId, forKey: .messageId)
        try container.encode(text, forKey: .text)
        try container.encodeIfPresent(queuePosition, forKey: .queuePosition)
        try container.encodeIfPresent(createdAtMs, forKey: .createdAtMs)
    }
}

// MARK: - Incremental Delta Frames

/// Compact incremental token/text delta frame emitted over `/v1/remote/events` when `kind == "delta"`.
public struct RelayStreamDeltaPayload: Codable, Equatable, Hashable, Sendable {
    public let kind: String
    public let threadId: String?
    public let messageId: String
    public let role: String?
    public let appendText: String
    public let fullLength: Int?
    public let seq: UInt64

    public init(
        kind: String = "delta",
        threadId: String? = nil,
        messageId: String,
        role: String? = nil,
        appendText: String,
        fullLength: Int? = nil,
        seq: UInt64
    ) {
        self.kind = kind
        self.threadId = threadId
        self.messageId = messageId
        self.role = role
        self.appendText = appendText
        self.fullLength = fullLength
        self.seq = seq
    }
}

/// Decoded representation of a decrypted SSE `RelayStreamEvent`.
public enum RelayDecodedStreamFrame: Equatable, Sendable {
    case delta(RelayStreamDeltaPayload)
    case snapshot(RelayStreamEventPayload)
}

/// Result of applying a `RelayStreamDeltaPayload` to an existing message list.
public struct RelayDeltaApplyResult: Equatable, Sendable {
    public let messages: [RelayThreadMessageItem]
    /// True when `fullLength` mismatched the assembled length, indicating the caller should trigger a snapshot catch-up.
    public let needsResync: Bool

    public init(messages: [RelayThreadMessageItem], needsResync: Bool) {
        self.messages = messages
        self.needsResync = needsResync
    }
}

/// Pure helpers for applying incremental text delta frames onto message buffers without full re-decoding.
public enum RelayStreamDeltaApplier {
    /// Applies a delta frame to `messages`, appending to the matching `messageId` or inserting a new message.
    public static func apply(
        _ delta: RelayStreamDeltaPayload,
        to messages: [RelayThreadMessageItem]
    ) -> RelayDeltaApplyResult {
        var updated = messages
        if let index = updated.firstIndex(where: { $0.id == delta.messageId }) {
            let existing = updated[index]
            let nextText = existing.text + delta.appendText
            let needsResync: Bool
            if let expectedLength = delta.fullLength {
                needsResync = nextText.count != expectedLength && nextText.utf16.count != expectedLength
            } else {
                needsResync = false
            }
            updated[index] = RelayThreadMessageItem(
                id: existing.id,
                role: delta.role ?? existing.role,
                text: nextText,
                attachments: existing.attachments,
                createdAtMs: existing.createdAtMs,
                turnId: existing.turnId
            )
            return RelayDeltaApplyResult(messages: updated, needsResync: needsResync)
        }

        let created = RelayThreadMessageItem(
            id: delta.messageId,
            role: delta.role ?? "assistant",
            text: delta.appendText
        )
        updated.append(created)
        let needsResync: Bool
        if let expectedLength = delta.fullLength {
            needsResync = created.text.count != expectedLength && created.text.utf16.count != expectedLength
        } else {
            needsResync = false
        }
        return RelayDeltaApplyResult(messages: updated, needsResync: needsResync)
    }
}

// MARK: - Phase 1A Operation Request & Reply Models

/// Decrypted reply returned by a single `media.upload` chunk request (`RemoteMediaUploadStore.handleUpload`).
public struct RelayMediaUploadChunkReply: Codable, Equatable, Sendable {
    public let attachmentId: String
    public let completed: Bool
    public let name: String?
    public let mimeType: String?
    public let sizeBytes: Int?
    public let uploadId: String?

    public init(
        attachmentId: String,
        completed: Bool,
        name: String? = nil,
        mimeType: String? = nil,
        sizeBytes: Int? = nil,
        uploadId: String? = nil
    ) {
        self.attachmentId = attachmentId
        self.completed = completed
        self.name = name
        self.mimeType = mimeType
        self.sizeBytes = sizeBytes
        self.uploadId = uploadId
    }
}

/// Final result returned after uploading all chunks of an attachment via `uploadAttachment`.
public struct RelayMediaUploadResult: Codable, Equatable, Sendable {
    public let uploadId: String
    public let attachmentId: String
    public let name: String
    public let mimeType: String
    public let sizeBytes: Int

    public init(
        uploadId: String,
        attachmentId: String,
        name: String,
        mimeType: String,
        sizeBytes: Int
    ) {
        self.uploadId = uploadId
        self.attachmentId = attachmentId
        self.name = name
        self.mimeType = mimeType
        self.sizeBytes = sizeBytes
    }
}

/// Thread lifecycle management actions supported by `thread.manage`.
public enum RelayThreadManageAction: String, Codable, Equatable, Hashable, Sendable {
    case pin
    case unpin
    case snooze
    case unsnooze
    case settle
    case unsettle
    case archive
    case unarchive
    case rename
    case delete
}

/// Queued message management actions supported by `thread.queue`.
public enum RelayQueueManageAction: String, Codable, Equatable, Hashable, Sendable {
    case list
    case edit
    case cancel
    case reorder
    case steer
}

/// Decrypted reply returned by `thread.queue`.
public struct RelayQueueManageReply: Codable, Equatable, Sendable {
    public let ok: Bool?
    public let threadId: String?
    public let action: String?
    public let seq: UInt64?
    public let queued: [RelayQueuedMessageItem]?

    /// Convenience alias for `queued`.
    public var queuedMessages: [RelayQueuedMessageItem]? { queued }

    enum CodingKeys: String, CodingKey {
        case ok
        case threadId
        case action
        case seq
        case queued
        case queuedMessages
    }

    public init(
        ok: Bool? = nil,
        threadId: String? = nil,
        action: String? = nil,
        seq: UInt64? = nil,
        queued: [RelayQueuedMessageItem]? = nil
    ) {
        self.ok = ok
        self.threadId = threadId
        self.action = action
        self.seq = seq
        self.queued = queued
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = try container.decodeIfPresent(Bool.self, forKey: .ok)
        self.threadId = try container.decodeIfPresent(String.self, forKey: .threadId)
        self.action = try container.decodeIfPresent(String.self, forKey: .action)
        self.seq = try container.decodeIfPresent(UInt64.self, forKey: .seq)
        self.queued = try container.decodeIfPresent([RelayQueuedMessageItem].self, forKey: .queued)
            ?? (try container.decodeIfPresent([RelayQueuedMessageItem].self, forKey: .queuedMessages))
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encodeIfPresent(ok, forKey: .ok)
        try container.encodeIfPresent(threadId, forKey: .threadId)
        try container.encodeIfPresent(action, forKey: .action)
        try container.encodeIfPresent(seq, forKey: .seq)
        try container.encodeIfPresent(queued, forKey: .queued)
    }
}

/// Worktree entry returned by `project.detail`.
public struct RelayWorktreeItem: Codable, Equatable, Hashable, Sendable, Identifiable {
    public let path: String
    public let branch: String?
    public let isMain: Bool?

    public var id: String { path }

    public init(path: String, branch: String? = nil, isMain: Bool? = nil) {
        self.path = path
        self.branch = branch
        self.isMain = isMain
    }
}

/// Saved project script returned by `project.detail`.
public struct RelayProjectScriptItem: Codable, Equatable, Hashable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let command: String
    public let icon: String?

    public init(id: String, name: String, command: String, icon: String? = nil) {
        self.id = id
        self.name = name
        self.command = command
        self.icon = icon
    }
}

/// Decrypted reply returned by `project.detail`.
public struct RelayProjectDetailReply: Codable, Equatable, Sendable {
    public let projectId: String
    public let title: String
    public let workspaceRoot: String?
    public let currentBranch: String?
    public let branches: [String]?
    public let worktrees: [RelayWorktreeItem]?
    public let scripts: [RelayProjectScriptItem]?

    public var id: String { projectId }

    enum CodingKeys: String, CodingKey {
        case projectId
        case id
        case title
        case workspaceRoot
        case currentBranch
        case defaultBranch
        case branches
        case worktrees
        case scripts
    }

    public init(
        projectId: String,
        title: String,
        workspaceRoot: String? = nil,
        currentBranch: String? = nil,
        branches: [String]? = nil,
        worktrees: [RelayWorktreeItem]? = nil,
        scripts: [RelayProjectScriptItem]? = nil
    ) {
        self.projectId = projectId
        self.title = title
        self.workspaceRoot = workspaceRoot
        self.currentBranch = currentBranch
        self.branches = branches
        self.worktrees = worktrees
        self.scripts = scripts
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let resolvedId = try container.decodeIfPresent(String.self, forKey: .projectId)
            ?? (try container.decode(String.self, forKey: .id))
        self.projectId = resolvedId
        self.title = try container.decode(String.self, forKey: .title)
        self.workspaceRoot = try container.decodeIfPresent(String.self, forKey: .workspaceRoot)
        self.currentBranch = try container.decodeIfPresent(String.self, forKey: .currentBranch)
            ?? (try container.decodeIfPresent(String.self, forKey: .defaultBranch))
        self.branches = try container.decodeIfPresent([String].self, forKey: .branches)
        self.worktrees = try container.decodeIfPresent([RelayWorktreeItem].self, forKey: .worktrees)
        self.scripts = try container.decodeIfPresent([RelayProjectScriptItem].self, forKey: .scripts)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(projectId, forKey: .projectId)
        try container.encode(title, forKey: .title)
        try container.encodeIfPresent(workspaceRoot, forKey: .workspaceRoot)
        try container.encodeIfPresent(currentBranch, forKey: .currentBranch)
        try container.encodeIfPresent(branches, forKey: .branches)
        try container.encodeIfPresent(worktrees, forKey: .worktrees)
        try container.encodeIfPresent(scripts, forKey: .scripts)
    }
}

/// Actions supported by `terminal.session` (`RemoteTerminalManager.handle`).
public enum RelayTerminalAction: String, Codable, Equatable, Hashable, Sendable {
    case open
    case poll
    case write
    case resize
    case signal
    case close
}

/// Decrypted reply returned by `terminal.session`.
public struct RelayTerminalSessionReply: Codable, Equatable, Sendable {
    public let sessionId: String
    public let outputChunk: String
    public let nextCursor: Int
    public let running: Bool
    public let exitCode: Int?
    public let cwd: String?

    public init(
        sessionId: String,
        outputChunk: String = "",
        nextCursor: Int = 0,
        running: Bool = true,
        exitCode: Int? = nil,
        cwd: String? = nil
    ) {
        self.sessionId = sessionId
        self.outputChunk = outputChunk
        self.nextCursor = nextCursor
        self.running = running
        self.exitCode = exitCode
        self.cwd = cwd
    }
}

/// Single changed file entry returned by `git.ops`.
public struct RelayGitFileChange: Codable, Equatable, Hashable, Sendable, Identifiable {
    public let path: String
    public let status: String
    public let staged: Bool
    public let additions: Int
    public let deletions: Int

    public var id: String { "\(staged ? "staged" : "unstaged"):\(path)" }

    public init(
        path: String,
        status: String,
        staged: Bool,
        additions: Int = 0,
        deletions: Int = 0
    ) {
        self.path = path
        self.status = status
        self.staged = staged
        self.additions = additions
        self.deletions = deletions
    }
}

/// Decrypted reply returned by `git.ops`.
public struct RelayGitOpReply: Codable, Equatable, Sendable {
    public let ok: Bool?
    public let branch: String?
    public let ahead: Int?
    public let behind: Int?
    public let files: [RelayGitFileChange]?
    public let diff: String?
    public let output: String?
    public let worktreePath: String?

    public init(
        ok: Bool? = nil,
        branch: String? = nil,
        ahead: Int? = nil,
        behind: Int? = nil,
        files: [RelayGitFileChange]? = nil,
        diff: String? = nil,
        output: String? = nil,
        worktreePath: String? = nil
    ) {
        self.ok = ok
        self.branch = branch
        self.ahead = ahead
        self.behind = behind
        self.files = files
        self.diff = diff
        self.output = output
        self.worktreePath = worktreePath
    }
}

/// Single file, directory, or symlink entry returned by `fs.ops` (`action == "list"`).
public struct RelayFsEntry: Codable, Equatable, Hashable, Sendable, Identifiable {
    public let name: String
    public let path: String
    public let kind: String
    public let sizeBytes: Int?
    public let mtimeMs: Int64?

    public var id: String { path }
    public var isDirectory: Bool { kind == "directory" }

    public init(
        name: String,
        path: String,
        kind: String,
        sizeBytes: Int? = nil,
        mtimeMs: Int64? = nil
    ) {
        self.name = name
        self.path = path
        self.kind = kind
        self.sizeBytes = sizeBytes
        self.mtimeMs = mtimeMs
    }
}

/// Single file or content match returned by `fs.ops` (`action == "search"`).
public struct RelayFsSearchResult: Codable, Equatable, Hashable, Sendable, Identifiable {
    public let path: String
    public let kind: String
    public let line: Int?
    public let preview: String?

    public var id: String { "\(kind):\(path):\(line ?? 0)" }

    public init(path: String, kind: String, line: Int? = nil, preview: String? = nil) {
        self.path = path
        self.kind = kind
        self.line = line
        self.preview = preview
    }
}

/// Decrypted reply returned by `fs.ops` (`list`, `read`, or `search`).
public struct RelayFsOpReply: Codable, Equatable, Sendable {
    public let path: String?
    public let entries: [RelayFsEntry]?
    public let query: String?
    public let results: [RelayFsSearchResult]?
    public let sizeBytes: Int?
    public let truncated: Bool?
    public let encoding: String?
    public let content: String?

    public init(
        path: String? = nil,
        entries: [RelayFsEntry]? = nil,
        query: String? = nil,
        results: [RelayFsSearchResult]? = nil,
        sizeBytes: Int? = nil,
        truncated: Bool? = nil,
        encoding: String? = nil,
        content: String? = nil
    ) {
        self.path = path
        self.entries = entries
        self.query = query
        self.results = results
        self.sizeBytes = sizeBytes
        self.truncated = truncated
        self.encoding = encoding
        self.content = content
    }
}

/// Decrypted reply returned by `rpc.call`. Preserves arbitrary JSON payloads returned directly by host RPC handlers.
public struct RelayRpcCallReply: Codable, Equatable, Sendable {
    public let raw: RelayJSONValue

    public var ok: Bool? {
        if case .object(let map) = raw, case .bool(let flag) = map["ok"] {
            return flag
        }
        return nil
    }

    public var result: RelayJSONValue {
        if case .object(let map) = raw, let wrapped = map["result"] {
            return wrapped
        }
        return raw
    }

    public var error: String? {
        if case .object(let map) = raw, case .string(let message) = map["error"] {
            return message
        }
        return nil
    }

    public init(raw: RelayJSONValue) {
        self.raw = raw
    }

    public init(from decoder: Decoder) throws {
        self.raw = try RelayJSONValue(from: decoder)
    }

    public func encode(to encoder: Encoder) throws {
        try raw.encode(to: encoder)
    }
}

/// Decrypted reply returned by `rpc.http`.
public struct RelayRpcHttpReply: Codable, Equatable, Sendable {
    public let status: Int
    public let headers: [String: String]?
    public let bodyBase64: String?

    public init(
        status: Int,
        headers: [String: String]? = nil,
        bodyBase64: String? = nil
    ) {
        self.status = status
        self.headers = headers
        self.bodyBase64 = bodyBase64
    }

    /// Decodes `bodyBase64` into raw response bytes.
    public func decodedBodyData() -> Data? {
        guard let bodyBase64 else { return nil }
        return Data(base64Encoded: bodyBase64)
    }

    /// Decodes `bodyBase64` into a UTF-8 string when valid UTF-8.
    public func decodedBodyText() -> String? {
        decodedBodyData().flatMap { String(data: $0, encoding: .utf8) }
    }
}
