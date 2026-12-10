import Foundation

/// Event-driven, zero-timer tracker identifying up to 4 active ("HotSet") threads per host scope
/// based on foreground presence, dwell time, recent opens, user interactions, and active runs.
public final class HotThreadTracker: @unchecked Sendable {
    public static let shared = HotThreadTracker()

    public static let maxTrackedThreadsPerScope = 64
    public static let defaultHotSetMaxCount = 4
    public static let dwellWindowMs: UInt64 = 30 * 60 * 1000
    public static let dwellThresholdMs: UInt64 = 20_000
    public static let openWindowMs: UInt64 = 15 * 60 * 1000
    public static let openThresholdCount = 2
    public static let userActionWindowMs: UInt64 = 45 * 60 * 1000
    public static let touchedOnDeviceWindowMs: UInt64 = 24 * 3600 * 1000
    public static let completedRecentlyWindowMs: UInt64 = 10 * 60 * 1000

    private struct DwellSegment {
        let startMs: UInt64
        let endMs: UInt64
    }

    private struct ThreadActivityRecord {
        let threadId: String
        var activeEnteredAtMs: UInt64?
        var dwellSegments: [DwellSegment] = []
        var openTimestampsMs: [UInt64] = []
        var lastOpenOrDwellAtMs: UInt64?
        var lastUserActionAtMs: UInt64?
        var lastTouchedOnDeviceAtMs: UInt64?
        var isRunning: Bool = false
        var isArchived: Bool = false
        var lastTurnCompletedAtMs: UInt64?

        mutating func pruneWindows(nowMs: UInt64) {
            let dwellFloor = nowMs > HotThreadTracker.dwellWindowMs ? nowMs - HotThreadTracker.dwellWindowMs : 0
            dwellSegments.removeAll { $0.endMs <= dwellFloor }
            let openFloor = nowMs > HotThreadTracker.openWindowMs ? nowMs - HotThreadTracker.openWindowMs : 0
            openTimestampsMs.removeAll { $0 < openFloor }
        }

        func rollingDwellMs(nowMs: UInt64, isForeground: Bool) -> UInt64 {
            let dwellFloor = nowMs > HotThreadTracker.dwellWindowMs ? nowMs - HotThreadTracker.dwellWindowMs : 0
            var total: UInt64 = 0
            for seg in dwellSegments {
                guard seg.endMs > dwellFloor, seg.endMs > seg.startMs else { continue }
                let clippedStart = max(seg.startMs, dwellFloor)
                let clippedEnd = min(seg.endMs, nowMs)
                if clippedEnd > clippedStart {
                    total += clippedEnd - clippedStart
                }
            }
            if isForeground, let entered = activeEnteredAtMs, nowMs > entered {
                let clippedStart = max(entered, dwellFloor)
                if nowMs > clippedStart {
                    total += nowMs - clippedStart
                }
            }
            return total
        }

        func recentOpenCount(nowMs: UInt64) -> Int {
            let openFloor = nowMs > HotThreadTracker.openWindowMs ? nowMs - HotThreadTracker.openWindowMs : 0
            return openTimestampsMs.reduce(0) { count, ts in
                (ts >= openFloor && ts <= nowMs) ? count + 1 : count
            }
        }

        var recencyTimestampMs: UInt64 {
            max(lastUserActionAtMs ?? 0, lastOpenOrDwellAtMs ?? 0, lastTurnCompletedAtMs ?? 0)
        }
    }

    private struct ScopeState {
        var activeForegroundThreadId: String?
        var foregroundRecentAttachmentIds: Set<String> = []
        var records: [String: ThreadActivityRecord] = [:]
    }

    private let lock = NSLock()
    private var scopes: [String: ScopeState] = [:]

    public init() {}

    // MARK: - Event Recording

    public func recordThreadEnter(
        scope: String,
        threadId: String,
        nowMs: UInt64 = LocalMediaCache.currentNowMs()
    ) {
        guard !threadId.isEmpty else { return }
        let normalizedScope = Self.normalizeScope(scope)
        lock.lock()
        defer { lock.unlock() }

        var state = scopes[normalizedScope] ?? ScopeState()
        let isSameActiveThread = (state.activeForegroundThreadId == threadId)
        if let previousId = state.activeForegroundThreadId, previousId != threadId {
            recordLeaveLocked(state: &state, threadId: previousId, nowMs: nowMs)
            state.foregroundRecentAttachmentIds.removeAll()
        }

        var record = state.records[threadId] ?? ThreadActivityRecord(threadId: threadId)
        record.pruneWindows(nowMs: nowMs)
        if !isSameActiveThread || record.activeEnteredAtMs == nil {
            record.activeEnteredAtMs = nowMs
            record.openTimestampsMs.append(nowMs)
        }
        record.lastOpenOrDwellAtMs = max(record.lastOpenOrDwellAtMs ?? 0, nowMs)
        record.lastTouchedOnDeviceAtMs = max(record.lastTouchedOnDeviceAtMs ?? 0, nowMs)
        state.records[threadId] = record
        state.activeForegroundThreadId = threadId
        pruneCapacityLocked(state: &state)
        scopes[normalizedScope] = state
    }

    public func recordThreadLeave(
        scope: String,
        threadId: String,
        nowMs: UInt64 = LocalMediaCache.currentNowMs()
    ) {
        guard !threadId.isEmpty else { return }
        let normalizedScope = Self.normalizeScope(scope)
        lock.lock()
        defer { lock.unlock() }

        guard var state = scopes[normalizedScope] else { return }
        recordLeaveLocked(state: &state, threadId: threadId, nowMs: nowMs)
        if state.activeForegroundThreadId == threadId {
            state.activeForegroundThreadId = nil
            state.foregroundRecentAttachmentIds.removeAll()
        }
        scopes[normalizedScope] = state
    }

    public func recordUserInteraction(
        scope: String,
        threadId: String,
        nowMs: UInt64 = LocalMediaCache.currentNowMs()
    ) {
        guard !threadId.isEmpty else { return }
        let normalizedScope = Self.normalizeScope(scope)
        lock.lock()
        defer { lock.unlock() }

        var state = scopes[normalizedScope] ?? ScopeState()
        var record = state.records[threadId] ?? ThreadActivityRecord(threadId: threadId)
        record.pruneWindows(nowMs: nowMs)
        record.lastUserActionAtMs = max(record.lastUserActionAtMs ?? 0, nowMs)
        record.lastTouchedOnDeviceAtMs = max(record.lastTouchedOnDeviceAtMs ?? 0, nowMs)
        state.records[threadId] = record
        pruneCapacityLocked(state: &state)
        scopes[normalizedScope] = state
    }

    /// Updates host-reported running & archived flags without marking untouched PC threads as touched on this device.
    public func recordShellThreadState(
        scope: String,
        threadId: String,
        isRunning: Bool,
        isArchived: Bool,
        nowMs: UInt64 = LocalMediaCache.currentNowMs()
    ) {
        guard !threadId.isEmpty else { return }
        let normalizedScope = Self.normalizeScope(scope)
        lock.lock()
        defer { lock.unlock() }

        var state = scopes[normalizedScope] ?? ScopeState()
        var record = state.records[threadId] ?? ThreadActivityRecord(threadId: threadId)
        if record.isRunning && !isRunning {
            record.lastTurnCompletedAtMs = nowMs
        }
        record.isRunning = isRunning
        record.isArchived = isArchived
        if isArchived && state.activeForegroundThreadId == threadId {
            state.activeForegroundThreadId = nil
            state.foregroundRecentAttachmentIds.removeAll()
            record.activeEnteredAtMs = nil
        }
        state.records[threadId] = record
        pruneCapacityLocked(state: &state)
        scopes[normalizedScope] = state
    }

    /// Records attachment IDs present in the latest 3 messages of the currently visible foreground thread.
    public func setForegroundRecentAttachmentIds(
        scope: String,
        threadId: String,
        attachmentIds: Set<String>
    ) {
        guard !threadId.isEmpty else { return }
        let normalizedScope = Self.normalizeScope(scope)
        lock.lock()
        defer { lock.unlock() }

        var state = scopes[normalizedScope] ?? ScopeState()
        if state.activeForegroundThreadId == threadId || state.activeForegroundThreadId == nil {
            state.foregroundRecentAttachmentIds = attachmentIds
            scopes[normalizedScope] = state
        }
    }

    public func removeThreads(scope: String, threadIds: [String]) {
        guard !threadIds.isEmpty else { return }
        let normalizedScope = Self.normalizeScope(scope)
        lock.lock()
        defer { lock.unlock() }

        guard var state = scopes[normalizedScope] else { return }
        let removed = Set(threadIds)
        for id in removed {
            state.records.removeValue(forKey: id)
        }
        if let active = state.activeForegroundThreadId, removed.contains(active) {
            state.activeForegroundThreadId = nil
            state.foregroundRecentAttachmentIds.removeAll()
        }
        scopes[normalizedScope] = state
    }

    public func clearScope(_ scope: String) {
        let normalizedScope = Self.normalizeScope(scope)
        lock.lock()
        scopes.removeValue(forKey: normalizedScope)
        lock.unlock()
    }

    public func clearAll() {
        lock.lock()
        scopes.removeAll()
        lock.unlock()
    }

    // MARK: - Queries

    public func foregroundThreadId(scope: String) -> String? {
        let normalizedScope = Self.normalizeScope(scope)
        lock.lock()
        defer { lock.unlock() }
        return scopes[normalizedScope]?.activeForegroundThreadId
    }

    public func foregroundRecentAttachmentIds(scope: String) -> Set<String> {
        let normalizedScope = Self.normalizeScope(scope)
        lock.lock()
        defer { lock.unlock() }
        return scopes[normalizedScope]?.foregroundRecentAttachmentIds ?? []
    }

    public func hotThreadIds(
        scope: String,
        nowMs: UInt64 = LocalMediaCache.currentNowMs(),
        maxCount: Int = HotThreadTracker.defaultHotSetMaxCount
    ) -> [String] {
        guard maxCount > 0 else { return [] }
        let normalizedScope = Self.normalizeScope(scope)
        lock.lock()
        defer { lock.unlock() }

        guard let state = scopes[normalizedScope] else { return [] }
        let fgId = state.activeForegroundThreadId

        let candidates = state.records.values.filter { record in
            guard !record.isArchived else { return false }
            let isForeground = (fgId == record.threadId)
            if let actionMs = record.lastUserActionAtMs,
               nowMs >= actionMs,
               (nowMs - actionMs) <= Self.userActionWindowMs
            {
                return true
            }
            if record.rollingDwellMs(nowMs: nowMs, isForeground: isForeground) >= Self.dwellThresholdMs {
                return true
            }
            if record.recentOpenCount(nowMs: nowMs) >= Self.openThresholdCount {
                return true
            }
            if let touchedMs = record.lastTouchedOnDeviceAtMs,
               nowMs >= touchedMs,
               (nowMs - touchedMs) <= Self.touchedOnDeviceWindowMs
            {
                if record.isRunning {
                    return true
                }
                if let completedMs = record.lastTurnCompletedAtMs,
                   nowMs >= completedMs,
                   (nowMs - completedMs) <= Self.completedRecentlyWindowMs
                {
                    return true
                }
            }
            return false
        }

        let sorted = candidates.sorted { lhs, rhs in
            let lFg = (lhs.threadId == fgId) ? 1 : 0
            let rFg = (rhs.threadId == fgId) ? 1 : 0
            if lFg != rFg { return lFg > rFg }
            let lRecency = lhs.recencyTimestampMs
            let rRecency = rhs.recencyTimestampMs
            if lRecency != rRecency { return lRecency > rRecency }
            return lhs.threadId < rhs.threadId
        }
        return Array(sorted.prefix(maxCount).map(\.threadId))
    }

    public func isHot(
        scope: String,
        threadId: String,
        nowMs: UInt64 = LocalMediaCache.currentNowMs(),
        maxCount: Int = HotThreadTracker.defaultHotSetMaxCount
    ) -> Bool {
        hotThreadIds(scope: scope, nowMs: nowMs, maxCount: maxCount).contains(threadId)
    }

    public func evictionContext(
        scope: String,
        maxCacheBytes: Int64,
        nowMs: UInt64 = LocalMediaCache.currentNowMs()
    ) -> MediaEvictionContext {
        let hot = Set(hotThreadIds(scope: scope, nowMs: nowMs))
        let normalizedScope = Self.normalizeScope(scope)
        lock.lock()
        let fgId = scopes[normalizedScope]?.activeForegroundThreadId
        let fgRecent = scopes[normalizedScope]?.foregroundRecentAttachmentIds ?? []
        lock.unlock()
        return MediaEvictionContext(
            hotThreadIds: hot,
            foregroundThreadId: fgId,
            foregroundRecentAttachmentIds: fgRecent,
            maxCacheBytes: maxCacheBytes,
            nowMs: nowMs
        )
    }

    // MARK: - Internal Helpers

    private func recordLeaveLocked(state: inout ScopeState, threadId: String, nowMs: UInt64) {
        var record = state.records[threadId] ?? ThreadActivityRecord(threadId: threadId)
        if let entered = record.activeEnteredAtMs {
            if nowMs > entered {
                record.dwellSegments.append(DwellSegment(startMs: entered, endMs: nowMs))
            }
            record.activeEnteredAtMs = nil
        }
        record.lastOpenOrDwellAtMs = max(record.lastOpenOrDwellAtMs ?? 0, nowMs)
        record.lastTouchedOnDeviceAtMs = max(record.lastTouchedOnDeviceAtMs ?? 0, nowMs)
        record.pruneWindows(nowMs: nowMs)
        state.records[threadId] = record
    }

    private func pruneCapacityLocked(state: inout ScopeState) {
        guard state.records.count > Self.maxTrackedThreadsPerScope else { return }
        let fgId = state.activeForegroundThreadId
        let overflow = state.records.count - Self.maxTrackedThreadsPerScope
        let evictable = state.records.values
            .filter { $0.threadId != fgId }
            .sorted { lhs, rhs in
                let lTs = max(lhs.lastTouchedOnDeviceAtMs ?? 0, lhs.lastTurnCompletedAtMs ?? 0)
                let rTs = max(rhs.lastTouchedOnDeviceAtMs ?? 0, rhs.lastTurnCompletedAtMs ?? 0)
                if lTs != rTs { return lTs < rTs }
                return lhs.threadId < rhs.threadId
            }
            .prefix(overflow)
        for record in evictable {
            state.records.removeValue(forKey: record.threadId)
        }
    }

    private static func normalizeScope(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "default" : trimmed
    }
}
