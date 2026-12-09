import Foundation

extension MediaTransferCoordinator {
    // MARK: - Internal Execution

    internal func executeForegroundThumbnailFetch(
        item: RelayAttachmentItem,
        scope: String,
        threadId: String,
        connector: RelayClientConnector
    ) async throws -> Data {
        try await acquireThumbSlot(isBackground: false)
        defer { releaseThumbSlot(isBackground: false) }

        let bytes = try await fetchThumbnailWithRetry(attachmentId: item.id, connector: connector)
        let nowMs = nowMsProvider()
        let context = hotThreadTracker.evictionContext(
            scope: scope,
            maxCacheBytes: preferences.maxCacheBytes,
            nowMs: nowMs
        )
        _ = await cache.store(
            data: bytes,
            scope: scope,
            attachmentId: item.id,
            kind: .thumbnail,
            threadId: threadId,
            fileName: item.name,
            mimeType: item.mimeType,
            reason: .userInitiated,
            evictionContext: context,
            nowMs: nowMs
        )
        return bytes
    }

    internal func enqueueBackgroundThumbnail(
        item: RelayAttachmentItem,
        threadId: String,
        messageId: String?,
        scope: String,
        connector: RelayClientConnector
    ) {
        let dedupeKey = "\(LocalMediaCache.digestKey(scope))::thumb::\(item.id)"
        guard inFlightBackgroundTasks[dedupeKey] == nil else { return }

        let token = UUID()
        let task = Task(priority: .utility) { [weak self] in
            guard let self else { return }
            await self.runBackgroundThumbnail(
                item: item,
                threadId: threadId,
                messageId: messageId,
                scope: scope,
                connector: connector
            )
            await self.clearBackgroundTask(key: dedupeKey, token: token)
        }
        inFlightBackgroundTasks[dedupeKey] = TrackedTask(token: token, task: task)
    }

    internal func enqueueBackgroundOriginal(
        item: RelayAttachmentItem,
        threadId: String,
        messageId: String?,
        scope: String,
        connector: RelayClientConnector,
        requiresCellularBudget: Bool
    ) {
        let dedupeKey = "\(LocalMediaCache.digestKey(scope))::original::\(item.id)"
        guard inFlightBackgroundTasks[dedupeKey] == nil else { return }

        let token = UUID()
        let task = Task(priority: .utility) { [weak self] in
            guard let self else { return }
            await self.runBackgroundOriginal(
                item: item,
                threadId: threadId,
                messageId: messageId,
                scope: scope,
                connector: connector,
                requiresCellularBudget: requiresCellularBudget
            )
            await self.clearBackgroundTask(key: dedupeKey, token: token)
        }
        inFlightBackgroundTasks[dedupeKey] = TrackedTask(token: token, task: task)
    }

    internal func runBackgroundThumbnail(
        item: RelayAttachmentItem,
        threadId: String,
        messageId: String?,
        scope: String,
        connector: RelayClientConnector
    ) async {
        guard !Task.isCancelled else { return }
        if await cache.contains(scope: scope, attachmentId: item.id, kind: .thumbnail) {
            return
        }
        do {
            try await acquireThumbSlot(isBackground: true)
        } catch {
            return
        }
        defer { releaseThumbSlot(isBackground: true) }

        guard !Task.isCancelled else { return }
        if await cache.contains(scope: scope, attachmentId: item.id, kind: .thumbnail) {
            return
        }

        let nowMs = nowMsProvider()
        let context = hotThreadTracker.evictionContext(
            scope: scope,
            maxCacheBytes: preferences.maxCacheBytes,
            nowMs: nowMs
        )
        guard await cache.canAdmitAutoPrefetch(scope: scope, incomingBytes: 32 * 1024, context: context) else {
            return
        }

        guard let bytes = try? await fetchThumbnailWithRetry(attachmentId: item.id, connector: connector),
              !Task.isCancelled
        else {
            return
        }
        let storeNow = nowMsProvider()
        let storeCtx = hotThreadTracker.evictionContext(
            scope: scope,
            maxCacheBytes: preferences.maxCacheBytes,
            nowMs: storeNow
        )
        _ = await cache.store(
            data: bytes,
            scope: scope,
            attachmentId: item.id,
            kind: .thumbnail,
            threadId: threadId,
            messageId: messageId,
            fileName: item.name,
            mimeType: item.mimeType,
            reason: .autoPrefetch,
            evictionContext: storeCtx,
            nowMs: storeNow
        )
    }

    internal func runBackgroundOriginal(
        item: RelayAttachmentItem,
        threadId: String,
        messageId: String?,
        scope: String,
        connector: RelayClientConnector,
        requiresCellularBudget: Bool
    ) async {
        guard !Task.isCancelled else { return }
        if await cache.contains(scope: scope, attachmentId: item.id, kind: .original) {
            return
        }
        do {
            try await acquireBgOriginalSlot()
        } catch {
            return
        }
        defer { releaseBgOriginalSlot() }

        guard !Task.isCancelled else { return }
        if await cache.contains(scope: scope, attachmentId: item.id, kind: .original) {
            return
        }

        let nowMs = nowMsProvider()
        let context = hotThreadTracker.evictionContext(
            scope: scope,
            maxCacheBytes: preferences.maxCacheBytes,
            nowMs: nowMs
        )
        let expectedBytes = Int64(item.sizeBytes)
        guard await cache.canAdmitAutoPrefetch(scope: scope, incomingBytes: expectedBytes, context: context) else {
            return
        }

        var reservationId: UUID?
        if requiresCellularBudget {
            let capBytes = preferences.cellularPrefetchCapBytes
            guard let id = await cache.reserveCellularPrefetch(
                scope: scope,
                bytes: expectedBytes,
                capBytes: capBytes,
                nowMs: nowMs
            ) else {
                return
            }
            reservationId = id
        }

        do {
            let assembled = try await downloadOriginalChunks(
                attachmentId: item.id,
                connector: connector,
                onProgress: nil
            )
            try Task.checkCancellation()
            let doneNow = nowMsProvider()
            if let reservationId {
                await cache.commitCellularPrefetch(
                    scope: scope,
                    reservationId: reservationId,
                    actualBytes: Int64(assembled.count),
                    nowMs: doneNow
                )
            }
            let doneCtx = hotThreadTracker.evictionContext(
                scope: scope,
                maxCacheBytes: preferences.maxCacheBytes,
                nowMs: doneNow
            )
            _ = await cache.store(
                data: assembled,
                scope: scope,
                attachmentId: item.id,
                kind: .original,
                threadId: threadId,
                messageId: messageId,
                fileName: item.name,
                mimeType: item.mimeType,
                reason: .autoPrefetch,
                evictionContext: doneCtx,
                nowMs: doneNow
            )
        } catch {
            if let reservationId {
                await cache.refundCellularPrefetch(scope: scope, reservationId: reservationId)
            }
        }
    }

    internal func runNonForegroundHotThreadSync(
        threadId: String,
        scope: String,
        connector: RelayClientConnector,
        networkPath: NetworkPathSnapshot,
        routeMode: TransportRouteMode
    ) async {
        let nowMs = nowMsProvider()
        guard hotThreadTracker.foregroundThreadId(scope: scope) != threadId else { return }
        guard hotThreadTracker.hotThreadIds(scope: scope, nowMs: nowMs).contains(threadId) else { return }

        let existing = await snapshotCache.loadThreadAsync(threadId: threadId, scope: scope)
        let afterSeq = existing?.seq
        guard let reply = try? await connector.fetchThreadSnapshot(
            threadId: threadId,
            afterSequence: afterSeq,
            omitCatalog: true
        ), !Task.isCancelled else {
            return
        }

        let merged = Self.mergeThreadSnapshot(
            existing: existing,
            reply: reply,
            threadId: threadId,
            nowMs: nowMsProvider()
        )
        await snapshotCache.saveThreadAsync(merged, scope: scope)

        let recentMessages = Array(merged.messages.suffix(10))
        schedulePrefetchForMessages(
            recentMessages,
            threadId: threadId,
            scope: scope,
            connector: connector,
            networkPath: networkPath,
            routeMode: routeMode
        )
    }

    internal func fetchThumbnailWithRetry(
        attachmentId: String,
        connector: RelayClientConnector
    ) async throws -> Data {
        var attempt = 0
        while true {
            try Task.checkCancellation()
            do {
                let reply = try await connector.sendRequest(
                    op: "media.thumb",
                    params: [
                        "attachmentId": .string(attachmentId),
                        "index": .int(0),
                    ],
                    as: RelayMediaChunkReply.self
                )
                guard let bytes = Data(base64URLEncoded: reply.data) ?? Data(base64Encoded: reply.data) else {
                    throw MediaTransferError.invalidMediaPayload
                }
                return bytes
            } catch {
                if attempt < thumbRetryDelaysNs.count, Self.isThumbnailQueueBusy(error) {
                    let delay = thumbRetryDelaysNs[attempt]
                    attempt += 1
                    try await Task.sleep(nanoseconds: delay)
                    continue
                }
                throw error
            }
        }
    }

    internal func downloadOriginalChunks(
        attachmentId: String,
        connector: RelayClientConnector,
        onProgress: (@Sendable (Double) -> Void)?
    ) async throws -> Data {
        var assembled = Data()
        var index = 0
        var total = 1
        while index < total {
            try Task.checkCancellation()
            let reply = try await connector.sendRequest(
                op: "media.chunk",
                params: [
                    "attachmentId": .string(attachmentId),
                    "index": .int(Int64(index)),
                ],
                as: RelayMediaChunkReply.self
            )
            total = max(1, reply.total)
            guard let chunk = Data(base64URLEncoded: reply.data) ?? Data(base64Encoded: reply.data) else {
                throw MediaTransferError.invalidMediaPayload
            }
            assembled.append(chunk)
            index += 1
            onProgress?(Double(index) / Double(total))
        }
        return assembled
    }

    // MARK: - Priority Slot Helpers

    internal func acquireThumbSlot(isBackground: Bool) async throws {
        try Task.checkCancellation()
        if canGrantThumbSlot(isBackground: isBackground) {
            activeThumbCount += 1
            if isBackground { activeBgThumbCount += 1 }
            return
        }
        let waiterId = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                if Task.isCancelled || cancelledWaiterIds.remove(waiterId) != nil {
                    continuation.resume(throwing: CancellationError())
                    return
                }
                let waiter = SlotWaiter(id: waiterId, continuation: continuation)
                if isBackground {
                    bgThumbWaiters.append(waiter)
                } else {
                    fgThumbWaiters.append(waiter)
                }
            }
        } onCancel: {
            Task { await self.cancelThumbWaiter(id: waiterId, isBackground: isBackground) }
        }
    }

    private func canGrantThumbSlot(isBackground: Bool) -> Bool {
        guard activeThumbCount < Self.maxTotalThumbConcurrency else { return false }
        if isBackground {
            return activeBgThumbCount < Self.maxBackgroundThumbConcurrency && fgThumbWaiters.isEmpty
        }
        return true
    }

    internal func releaseThumbSlot(isBackground: Bool) {
        activeThumbCount = max(0, activeThumbCount - 1)
        if isBackground {
            activeBgThumbCount = max(0, activeBgThumbCount - 1)
        }
        if !fgThumbWaiters.isEmpty && activeThumbCount < Self.maxTotalThumbConcurrency {
            let next = fgThumbWaiters.removeFirst()
            activeThumbCount += 1
            next.continuation.resume()
            return
        }
        if !bgThumbWaiters.isEmpty
            && activeThumbCount < Self.maxTotalThumbConcurrency
            && activeBgThumbCount < Self.maxBackgroundThumbConcurrency
        {
            let next = bgThumbWaiters.removeFirst()
            activeThumbCount += 1
            activeBgThumbCount += 1
            next.continuation.resume()
        }
    }

    private func cancelThumbWaiter(id: UUID, isBackground: Bool) {
        if isBackground {
            if let idx = bgThumbWaiters.firstIndex(where: { $0.id == id }) {
                let waiter = bgThumbWaiters.remove(at: idx)
                waiter.continuation.resume(throwing: CancellationError())
                return
            }
        } else {
            if let idx = fgThumbWaiters.firstIndex(where: { $0.id == id }) {
                let waiter = fgThumbWaiters.remove(at: idx)
                waiter.continuation.resume(throwing: CancellationError())
                return
            }
        }
        cancelledWaiterIds.insert(id)
    }

    internal func acquireBgOriginalSlot() async throws {
        try Task.checkCancellation()
        if activeBgOriginalCount < Self.maxBackgroundOriginalConcurrency {
            activeBgOriginalCount += 1
            return
        }
        let waiterId = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                if Task.isCancelled || cancelledWaiterIds.remove(waiterId) != nil {
                    continuation.resume(throwing: CancellationError())
                    return
                }
                bgOriginalWaiters.append(SlotWaiter(id: waiterId, continuation: continuation))
            }
        } onCancel: {
            Task { await self.cancelBgOriginalWaiter(id: waiterId) }
        }
    }

    internal func releaseBgOriginalSlot() {
        activeBgOriginalCount = max(0, activeBgOriginalCount - 1)
        if !bgOriginalWaiters.isEmpty && activeBgOriginalCount < Self.maxBackgroundOriginalConcurrency {
            let next = bgOriginalWaiters.removeFirst()
            activeBgOriginalCount += 1
            next.continuation.resume()
        }
    }

    private func cancelBgOriginalWaiter(id: UUID) {
        if let idx = bgOriginalWaiters.firstIndex(where: { $0.id == id }) {
            let waiter = bgOriginalWaiters.remove(at: idx)
            waiter.continuation.resume(throwing: CancellationError())
            return
        }
        cancelledWaiterIds.insert(id)
    }

    internal func clearBackgroundTask(key: String, token: UUID) {
        if inFlightBackgroundTasks[key]?.token == token {
            inFlightBackgroundTasks.removeValue(forKey: key)
        }
    }

    internal func clearHotSyncTask(key: String, token: UUID) {
        if inFlightHotSyncTasks[key]?.token == token {
            inFlightHotSyncTasks.removeValue(forKey: key)
        }
    }

    internal static func isThumbnailQueueBusy(_ error: Error) -> Bool {
        if case RelayClientConnectorError.httpError(_, let message) = error {
            return message?.en.localizedCaseInsensitiveContains("thumbnail queue busy") == true
        }
        if case RelayClientConnectorError.rateLimited = error {
            return true
        }
        return String(describing: error).localizedCaseInsensitiveContains("thumbnail queue busy")
    }

    internal static func mergeThreadSnapshot(
        existing: CachedThreadSnapshot?,
        reply: RelayThreadSnapshotReply,
        threadId: String,
        nowMs: UInt64
    ) -> CachedThreadSnapshot {
        let nextSeq = max(existing?.seq ?? 0, reply.seq)
        if reply.unchanged == true, let existing {
            return CachedThreadSnapshot(
                threadId: threadId,
                seq: nextSeq,
                approvalVersion: reply.approvalVersion ?? existing.approvalVersion,
                running: reply.running ?? existing.running,
                historyCursor: existing.historyCursor,
                messages: existing.messages,
                turnItems: existing.turnItems,
                cards: existing.cards,
                queuedMessages: existing.queuedMessages,
                hostApprovals: existing.hostApprovals,
                childThreads: existing.childThreads,
                model: reply.model ?? existing.model,
                coordinator: reply.coordinator ?? existing.coordinator,
                runtimeMode: reply.runtimeMode ?? existing.runtimeMode,
                updatedAtMs: nowMs
            )
        }

        let mergedMessages: [RelayThreadMessageItem]
        if let incoming = reply.messages {
            if reply.delta == true, let prev = existing?.messages {
                var byId = prev
                var indexById: [String: Int] = [:]
                for (idx, msg) in byId.enumerated() { indexById[msg.id] = idx }
                for item in incoming {
                    if let idx = indexById[item.id] {
                        byId[idx] = item
                    } else {
                        indexById[item.id] = byId.count
                        byId.append(item)
                    }
                }
                mergedMessages = byId
            } else {
                mergedMessages = incoming
            }
        } else {
            mergedMessages = existing?.messages ?? []
        }

        return CachedThreadSnapshot(
            threadId: threadId,
            seq: nextSeq,
            approvalVersion: reply.approvalVersion ?? existing?.approvalVersion,
            running: reply.running ?? existing?.running ?? false,
            historyCursor: reply.delta == true ? existing?.historyCursor : (reply.historyCursor ?? existing?.historyCursor),
            messages: mergedMessages,
            turnItems: reply.turnItems ?? existing?.turnItems,
            cards: reply.cards ?? existing?.cards ?? [],
            queuedMessages: reply.queuedMessages ?? existing?.queuedMessages,
            hostApprovals: reply.hostApprovals ?? existing?.hostApprovals ?? [],
            childThreads: reply.childThreads ?? existing?.childThreads ?? [],
            model: reply.model ?? existing?.model,
            coordinator: reply.coordinator ?? existing?.coordinator,
            runtimeMode: reply.runtimeMode ?? existing?.runtimeMode,
            updatedAtMs: nowMs
        )
    }
}
