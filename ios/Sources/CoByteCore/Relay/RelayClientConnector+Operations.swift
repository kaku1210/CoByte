import Foundation

public extension RelayClientConnector {
    /// Minimum chunk size (64 KiB) for encrypted `media.upload` transfers.
    static let minMediaUploadChunkBytes = 64 * 1024
    /// Maximum chunk size (256 KiB) for encrypted `media.upload` transfers.
    static let maxMediaUploadChunkBytes = 256 * 1024

    // MARK: - Chunked Media Upload (`media.upload`)

    /// Uploads a single base64-encoded media chunk via `media.upload` matching `RemoteMediaUploadStore.handleUpload`.
    func uploadMediaChunk(
        uploadId: String,
        fileName: String,
        mimeType: String,
        chunkIndex: Int,
        totalChunks: Int,
        totalBytes: Int,
        chunkData: Data,
        transport mode: RelayTransportMode? = nil
    ) async throws -> RelayMediaUploadChunkReply {
        guard chunkIndex >= 0, totalChunks > 0, chunkIndex < totalChunks else {
            throw RelayClientConnectorError.invalidConfiguration(
                LocalizedText(
                    "Invalid media chunk bounds (\(chunkIndex)/\(totalChunks)).",
                    zh: "媒体分片范围无效（\(chunkIndex)/\(totalChunks)）。"
                )
            )
        }
        let params: [String: RelayJSONValue] = [
            "uploadId": .string(uploadId),
            "fileName": .string(fileName),
            "mimeType": .string(mimeType),
            "totalBytes": .int(Int64(totalBytes)),
            "chunkIndex": .int(Int64(chunkIndex)),
            "totalChunks": .int(Int64(totalChunks)),
            "dataBase64": .string(chunkData.base64EncodedString()),
        ]
        return try await sendRequest(
            op: "media.upload",
            params: params,
            transport: mode,
            as: RelayMediaUploadChunkReply.self
        )
    }

    /// Splits binary attachment data into 64–256 KiB encrypted chunks via `media.upload`,
    /// reporting monotonic progress (`0.0...1.0`) and returning the committed attachment ID.
    func uploadAttachment(
        fileName: String,
        mimeType: String,
        data: Data,
        chunkSize: Int = 64 * 1024,
        uploadId: String = Foundation.UUID().uuidString.lowercased(),
        transport mode: RelayTransportMode? = nil,
        onProgress: (@Sendable (Double) -> Void)? = nil
    ) async throws -> RelayMediaUploadResult {
        let trimmedName = fileName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedName.isEmpty else {
            throw RelayClientConnectorError.invalidConfiguration(
                LocalizedText("Attachment fileName must not be empty.", zh: "附件文件名不能为空。")
            )
        }
        let trimmedMime = mimeType.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedMime.isEmpty else {
            throw RelayClientConnectorError.invalidConfiguration(
                LocalizedText("Attachment mimeType must not be empty.", zh: "附件 MIME 类型不能为空。")
            )
        }
        guard !data.isEmpty else {
            throw RelayClientConnectorError.invalidConfiguration(
                LocalizedText("Attachment data must not be empty.", zh: "附件数据不能为空。")
            )
        }

        let boundedChunkSize = min(
            max(chunkSize, Self.minMediaUploadChunkBytes),
            Self.maxMediaUploadChunkBytes
        )
        let totalBytes = data.count
        let totalChunks = max(1, (totalBytes + boundedChunkSize - 1) / boundedChunkSize)

        var lastReply: RelayMediaUploadChunkReply?
        for index in 0..<totalChunks {
            try Task.checkCancellation()
            let start = index * boundedChunkSize
            let end = min(totalBytes, start + boundedChunkSize)
            let slice = Data(data[start..<end])
            let reply = try await uploadMediaChunk(
                uploadId: uploadId,
                fileName: trimmedName,
                mimeType: trimmedMime,
                chunkIndex: index,
                totalChunks: totalChunks,
                totalBytes: totalBytes,
                chunkData: slice,
                transport: mode
            )
            lastReply = reply
            onProgress?(Double(index + 1) / Double(totalChunks))
        }

        guard let finalReply = lastReply, finalReply.completed, !finalReply.attachmentId.isEmpty else {
            throw RelayClientConnectorError.malformedResponse(
                LocalizedText(
                    "Host did not finalize media.upload attachment.",
                    zh: "主机未完成媒体附件上传确认。"
                )
            )
        }
        return RelayMediaUploadResult(
            uploadId: finalReply.uploadId ?? uploadId,
            attachmentId: finalReply.attachmentId,
            name: finalReply.name ?? trimmedName,
            mimeType: finalReply.mimeType ?? trimmedMime,
            sizeBytes: finalReply.sizeBytes ?? totalBytes
        )
    }

    // MARK: - Interactive Questions & Secrets

    /// Submits answers to a pending `ask_question` card (`question.respond`).
    @discardableResult
    func respondToQuestion(
        requestId: String,
        threadId: String,
        answers: [String: String],
        commandId: String = Foundation.UUID().uuidString.lowercased(),
        transport mode: RelayTransportMode? = nil
    ) async throws -> Data {
        var encodedAnswers: [String: RelayJSONValue] = [:]
        for (key, value) in answers {
            encodedAnswers[key] = .string(value)
        }
        return try await sendCommand(
            op: "question.respond",
            params: [
                "requestId": .string(requestId),
                "threadId": .string(threadId),
                "answers": .object(encodedAnswers),
            ],
            commandId: commandId,
            transport: mode
        )
    }

    /// Submits secret input values (or cancellation) directly over E2EE without local disk persistence (`secret.respond`).
    @discardableResult
    func respondToSecret(
        requestId: String,
        threadId: String,
        values: [String: String] = [:],
        cancelled: Bool = false,
        commandId: String = Foundation.UUID().uuidString.lowercased(),
        transport mode: RelayTransportMode? = nil
    ) async throws -> Data {
        var encodedValues: [String: RelayJSONValue] = [:]
        for (key, value) in values {
            encodedValues[key] = .string(value)
        }
        return try await sendCommand(
            op: "secret.respond",
            params: [
                "requestId": .string(requestId),
                "threadId": .string(threadId),
                "values": .object(encodedValues),
                "cancelled": .bool(cancelled),
            ],
            commandId: commandId,
            transport: mode
        )
    }

    // MARK: - Thread & Queue Management

    /// Performs thread organization or lifecycle mutations (`thread.manage`).
    @discardableResult
    func manageThread(
        threadId: String,
        action: RelayThreadManageAction,
        title: String? = nil,
        snoozedUntil: String? = nil,
        commandId: String = Foundation.UUID().uuidString.lowercased(),
        transport mode: RelayTransportMode? = nil
    ) async throws -> Data {
        var params: [String: RelayJSONValue] = [
            "threadId": .string(threadId),
            "action": .string(action.rawValue),
        ]
        if let title = title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            params["title"] = .string(title)
        }
        if let snoozedUntil = snoozedUntil?.trimmingCharacters(in: .whitespacesAndNewlines),
           !snoozedUntil.isEmpty
        {
            params["snoozedUntil"] = .string(snoozedUntil)
        }
        return try await sendCommand(
            op: "thread.manage",
            params: params,
            commandId: commandId,
            transport: mode
        )
    }

    /// Inspects or mutates a thread's queued follow-up messages (`thread.queue`).
    @discardableResult
    func manageQueue(
        threadId: String,
        action: RelayQueueManageAction,
        queuedRunId: String? = nil,
        text: String? = nil,
        beforeRunId: String? = nil,
        targetRunId: String? = nil,
        commandId: String = Foundation.UUID().uuidString.lowercased(),
        transport mode: RelayTransportMode? = nil
    ) async throws -> RelayQueueManageReply {
        var params: [String: RelayJSONValue] = [
            "threadId": .string(threadId),
            "action": .string(action.rawValue),
        ]
        if let queuedRunId, !queuedRunId.isEmpty {
            params["queuedRunId"] = .string(queuedRunId)
        }
        if let text {
            params["text"] = .string(text)
        }
        if let beforeRunId {
            params["beforeRunId"] = .string(beforeRunId)
        }
        if let targetRunId, !targetRunId.isEmpty {
            params["targetRunId"] = .string(targetRunId)
        }
        let data: Data
        if action == .list {
            data = try await sendRequest(op: "thread.queue", params: params, transport: mode)
        } else {
            data = try await sendCommand(
                op: "thread.queue",
                params: params,
                commandId: commandId,
                transport: mode
            )
        }
        do {
            return try JSONDecoder().decode(RelayQueueManageReply.self, from: data)
        } catch {
            let reason = LocalizedText.fromError(error)
            throw RelayClientConnectorError.malformedResponse(
                LocalizedText(
                    "Failed to decode RelayQueueManageReply: \(reason.en)",
                    zh: "解码队列管理回复失败：\(reason.zh)"
                )
            )
        }
    }

    // MARK: - Project Detail, Terminal, Git, FS & Generic RPC Bridges

    /// Fetches detailed metadata, branches, worktrees, and scripts for a project (`project.detail`).
    func fetchProjectDetail(
        projectId: String,
        transport mode: RelayTransportMode? = nil
    ) async throws -> RelayProjectDetailReply {
        try await sendRequest(
            op: "project.detail",
            params: ["projectId": .string(projectId)],
            transport: mode,
            as: RelayProjectDetailReply.self
        )
    }

    /// Interacts with host PTY terminal sessions (`terminal.session`).
    func terminalSession(
        action: RelayTerminalAction,
        sessionId: String? = nil,
        projectId: String? = nil,
        threadId: String? = nil,
        cwd: String? = nil,
        data: String? = nil,
        command: String? = nil,
        signal: String? = nil,
        cols: Int? = nil,
        rows: Int? = nil,
        cursor: Int? = nil,
        commandId: String? = nil,
        transport mode: RelayTransportMode? = nil
    ) async throws -> RelayTerminalSessionReply {
        var params: [String: RelayJSONValue] = [
            "action": .string(action.rawValue),
        ]
        if let sessionId, !sessionId.isEmpty {
            params["sessionId"] = .string(sessionId)
        }
        if let projectId, !projectId.isEmpty {
            params["projectId"] = .string(projectId)
        }
        if let threadId, !threadId.isEmpty {
            params["threadId"] = .string(threadId)
        }
        if let cwd, !cwd.isEmpty {
            params["cwd"] = .string(cwd)
        }
        if let data {
            params["data"] = .string(data)
        }
        if let command {
            params["command"] = .string(command)
        }
        if let signal, !signal.isEmpty {
            params["signal"] = .string(signal)
        }
        if let cols {
            params["cols"] = .int(Int64(cols))
        }
        if let rows {
            params["rows"] = .int(Int64(rows))
        }
        if let cursor {
            params["cursor"] = .int(Int64(cursor))
        }
        return try await sendRequest(
            op: "terminal.session",
            params: params,
            commandId: commandId,
            transport: mode,
            as: RelayTerminalSessionReply.self
        )
    }

    /// Executes host git inspection or source-control operations (`git.ops`).
    func gitOps(
        action: String,
        projectId: String,
        worktreePath: String? = nil,
        path: String? = nil,
        paths: [String]? = nil,
        staged: Bool? = nil,
        message: String? = nil,
        branch: String? = nil,
        baseRef: String? = nil,
        extraParams: [String: RelayJSONValue] = [:],
        commandId: String? = nil,
        transport mode: RelayTransportMode? = nil
    ) async throws -> RelayGitOpReply {
        var params = extraParams
        params["action"] = .string(action)
        params["projectId"] = .string(projectId)
        if let worktreePath, !worktreePath.isEmpty {
            params["worktreePath"] = .string(worktreePath)
        }
        if let path, !path.isEmpty {
            params["path"] = .string(path)
        }
        if let paths {
            params["paths"] = .array(paths.map { .string($0) })
        }
        if let staged {
            params["staged"] = .bool(staged)
        }
        if let message {
            params["message"] = .string(message)
        }
        if let branch, !branch.isEmpty {
            params["branch"] = .string(branch)
        }
        if let baseRef, !baseRef.isEmpty {
            params["baseRef"] = .string(baseRef)
        }
        return try await sendRequest(
            op: "git.ops",
            params: params,
            commandId: commandId,
            transport: mode,
            as: RelayGitOpReply.self
        )
    }

    /// Executes workspace file tree / read / search operations (`fs.ops`).
    func fsOps(
        action: String,
        projectId: String,
        worktreePath: String? = nil,
        path: String? = nil,
        query: String? = nil,
        limit: Int? = nil,
        extraParams: [String: RelayJSONValue] = [:],
        commandId: String? = nil,
        transport mode: RelayTransportMode? = nil
    ) async throws -> RelayFsOpReply {
        var params = extraParams
        params["action"] = .string(action)
        params["projectId"] = .string(projectId)
        if let worktreePath, !worktreePath.isEmpty {
            params["worktreePath"] = .string(worktreePath)
        }
        if let path, !path.isEmpty {
            params["path"] = .string(path)
        }
        if let query, !query.isEmpty {
            params["query"] = .string(query)
        }
        if let limit {
            params["limit"] = .int(Int64(limit))
        }
        return try await sendRequest(
            op: "fs.ops",
            params: params,
            commandId: commandId,
            transport: mode,
            as: RelayFsOpReply.self
        )
    }

    /// Dispatches a generic host RPC method (`rpc.call`) for embedded workbench views.
    func rpcCall(
        method: String,
        paramsJSON: RelayJSONValue = .object([:]),
        commandId: String? = nil,
        transport mode: RelayTransportMode? = nil
    ) async throws -> RelayRpcCallReply {
        try await sendRequest(
            op: "rpc.call",
            params: [
                "method": .string(method),
                "params": paramsJSON,
            ],
            commandId: commandId,
            transport: mode,
            as: RelayRpcCallReply.self
        )
    }

    /// Proxies an authenticated internal `/api/*` HTTP call to the CoByte host server over E2EE (`rpc.http`).
    func rpcHttp(
        method: String = "GET",
        path: String,
        query: [String: String]? = nil,
        headers: [String: String]? = nil,
        body: String? = nil,
        bodyBase64: String? = nil,
        transport mode: RelayTransportMode? = nil
    ) async throws -> RelayRpcHttpReply {
        var params: [String: RelayJSONValue] = [
            "method": .string(method.uppercased()),
            "path": .string(path),
        ]
        if let query, !query.isEmpty {
            params["query"] = .object(query.mapValues { .string($0) })
        }
        if let headers, !headers.isEmpty {
            params["headers"] = .object(headers.mapValues { .string($0) })
        }
        if let bodyBase64, !bodyBase64.isEmpty {
            params["bodyBase64"] = .string(bodyBase64)
        } else if let body, !body.isEmpty {
            params["bodyBase64"] = .string(Data(body.utf8).base64EncodedString())
        }
        return try await sendRequest(
            op: "rpc.http",
            params: params,
            transport: mode,
            as: RelayRpcHttpReply.self
        )
    }
}
