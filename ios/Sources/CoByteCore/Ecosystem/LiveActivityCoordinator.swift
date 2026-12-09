import Foundation
#if canImport(ActivityKit) && os(iOS)
import ActivityKit
#endif

/// Canonical phase values displayed by the CoByte Lock Screen Live Activity and Dynamic Island.
public enum CoByteRunActivityPhase: String, Codable, Equatable, Hashable, Sendable {
    case running = "running"
    case waitingDecision = "waiting_decision"
    case completed = "completed"
    case failed = "failed"
}

/// Dismissal policy abstraction so callers remain cross-platform across iOS and macOS/SwiftPM builds.
public enum CoByteLiveActivityDismissal: Equatable, Sendable {
    case immediate
    case systemDefault
    case after(TimeInterval)
}

#if canImport(ActivityKit) && os(iOS)

/// ActivityKit attributes for a running or approval-gated CoByte agent thread.
public struct CoByteRunActivityAttributes: ActivityAttributes, Sendable {
    public struct ContentState: Codable, Hashable, Sendable {
        public let threadTitle: String
        /// `"running" | "waiting_decision" | "completed" | "failed"`
        public let phase: String
        public let statusLine: String
        public let completedSteps: Int
        public let totalSteps: Int
        public let pendingDecisions: Int
        public let transportBadge: String

        public init(
            threadTitle: String,
            phase: String,
            statusLine: String,
            completedSteps: Int = 0,
            totalSteps: Int = 0,
            pendingDecisions: Int = 0,
            transportBadge: String = "Relay"
        ) {
            self.threadTitle = threadTitle
            self.phase = phase
            self.statusLine = statusLine
            self.completedSteps = max(0, completedSteps)
            self.totalSteps = max(0, totalSteps)
            self.pendingDecisions = max(0, pendingDecisions)
            self.transportBadge = transportBadge
        }
    }

    public let threadId: String
    public let hostLabel: String
    public let projectTitle: String

    public init(threadId: String, hostLabel: String, projectTitle: String) {
        self.threadId = threadId
        self.hostLabel = hostLabel
        self.projectTitle = projectTitle
    }
}

#else

/// Cross-platform mirror of `CoByteRunActivityAttributes` for macOS and SwiftPM test builds.
public struct CoByteRunActivityAttributes: Codable, Hashable, Sendable {
    public struct ContentState: Codable, Hashable, Sendable {
        public let threadTitle: String
        /// `"running" | "waiting_decision" | "completed" | "failed"`
        public let phase: String
        public let statusLine: String
        public let completedSteps: Int
        public let totalSteps: Int
        public let pendingDecisions: Int
        public let transportBadge: String

        public init(
            threadTitle: String,
            phase: String,
            statusLine: String,
            completedSteps: Int = 0,
            totalSteps: Int = 0,
            pendingDecisions: Int = 0,
            transportBadge: String = "Relay"
        ) {
            self.threadTitle = threadTitle
            self.phase = phase
            self.statusLine = statusLine
            self.completedSteps = max(0, completedSteps)
            self.totalSteps = max(0, totalSteps)
            self.pendingDecisions = max(0, pendingDecisions)
            self.transportBadge = transportBadge
        }
    }

    public let threadId: String
    public let hostLabel: String
    public let projectTitle: String

    public init(threadId: String, hostLabel: String, projectTitle: String) {
        self.threadId = threadId
        self.hostLabel = hostLabel
        self.projectTitle = projectTitle
    }
}

#endif

/// Manages the active Lock Screen Live Activity & Dynamic Island lifecycle with throttled updates
/// and clean cross-platform no-op behavior on non-iOS builds.
@MainActor
public final class CoByteLiveActivityController {
    public static let shared = CoByteLiveActivityController()

    public private(set) var activeThreadId: String?
    public private(set) var lastContentState: CoByteRunActivityAttributes.ContentState?

    private let minUpdateInterval: TimeInterval
    private let staleDuration: TimeInterval
    private var lastUpdateDate: Date?
    private var pendingUpdateTask: Task<Void, Never>?

    public init(
        minUpdateInterval: TimeInterval = 1.5,
        staleDuration: TimeInterval = 600.0
    ) {
        self.minUpdateInterval = max(0.0, minUpdateInterval)
        self.staleDuration = max(60.0, staleDuration)
    }

    /// Starts or updates the active Live Activity for `attributes.threadId` with automatic throttling.
    public func syncActivity(
        attributes: CoByteRunActivityAttributes,
        state: CoByteRunActivityAttributes.ContentState
    ) async {
        #if canImport(ActivityKit) && os(iOS)
        guard ActivityAuthorizationInfo().areActivitiesEnabled else {
            await endActivity(dismissalPolicy: .immediate)
            return
        }

        let currentActivities = Activity<CoByteRunActivityAttributes>.activities
        let matchingActivities = currentActivities.filter { $0.attributes.threadId == attributes.threadId }
        let staleActivities = currentActivities.filter { $0.attributes.threadId != attributes.threadId }

        for stale in staleActivities {
            await stale.end(nil, dismissalPolicy: .immediate)
        }

        if let primary = matchingActivities.first {
            // End duplicate activities for the same thread if iOS restored more than one.
            for duplicate in matchingActivities.dropFirst() {
                await duplicate.end(nil, dismissalPolicy: .immediate)
            }

            let previous = lastContentState
            let isUrgentChange = previous == nil
                || previous?.phase != state.phase
                || previous?.pendingDecisions != state.pendingDecisions

            if previous == state && activeThreadId == attributes.threadId {
                return
            }

            let now = Date()
            if !isUrgentChange,
               let lastUpdateDate,
               now.timeIntervalSince(lastUpdateDate) < minUpdateInterval
            {
                let remaining = max(0.05, minUpdateInterval - now.timeIntervalSince(lastUpdateDate))
                scheduleThrottledUpdate(
                    activityId: primary.id,
                    threadId: attributes.threadId,
                    state: state,
                    delay: remaining
                )
                return
            }

            pendingUpdateTask?.cancel()
            pendingUpdateTask = nil
            let content = ActivityContent(
                state: state,
                staleDate: Date().addingTimeInterval(staleDuration)
            )
            await primary.update(content)
            activeThreadId = attributes.threadId
            lastContentState = state
            lastUpdateDate = Date()
            return
        }

        // Only start a brand-new Live Activity for active or approval-gated runs.
        guard state.phase == CoByteRunActivityPhase.running.rawValue
            || state.phase == CoByteRunActivityPhase.waitingDecision.rawValue
        else {
            activeThreadId = nil
            lastContentState = nil
            return
        }

        pendingUpdateTask?.cancel()
        pendingUpdateTask = nil
        let content = ActivityContent(
            state: state,
            staleDate: Date().addingTimeInterval(staleDuration)
        )
        do {
            _ = try Activity.request(
                attributes: attributes,
                content: content,
                pushType: nil
            )
            activeThreadId = attributes.threadId
            lastContentState = state
            lastUpdateDate = Date()
        } catch {
            // ActivityKit can reject starts when launched in background or restricted by system policy.
        }
        #else
        if state.phase == CoByteRunActivityPhase.running.rawValue
            || state.phase == CoByteRunActivityPhase.waitingDecision.rawValue
        {
            activeThreadId = attributes.threadId
            lastContentState = state
            lastUpdateDate = Date()
        } else if activeThreadId == attributes.threadId {
            activeThreadId = nil
            lastContentState = state
        }
        #endif
    }

    /// Ends the active Live Activity (or all Live Activities when `threadId` is `nil`).
    public func endActivity(
        threadId: String? = nil,
        finalState: CoByteRunActivityAttributes.ContentState? = nil,
        dismissalPolicy: CoByteLiveActivityDismissal = .after(90)
    ) async {
        pendingUpdateTask?.cancel()
        pendingUpdateTask = nil

        #if canImport(ActivityKit) && os(iOS)
        let targets = Activity<CoByteRunActivityAttributes>.activities.filter { activity in
            guard let threadId else { return true }
            return activity.attributes.threadId == threadId
        }
        let kitPolicy: ActivityUIDismissalPolicy
        switch dismissalPolicy {
        case .immediate:
            kitPolicy = .immediate
        case .systemDefault:
            kitPolicy = .default
        case .after(let seconds):
            kitPolicy = .after(Date().addingTimeInterval(max(0, seconds)))
        }
        let finalContent = finalState.map {
            ActivityContent(state: $0, staleDate: nil)
        }
        for activity in targets {
            await activity.end(finalContent, dismissalPolicy: kitPolicy)
        }
        #endif

        if threadId == nil || activeThreadId == threadId {
            activeThreadId = nil
            lastContentState = finalState
            lastUpdateDate = nil
        }
    }

    #if canImport(ActivityKit) && os(iOS)
    private func scheduleThrottledUpdate(
        activityId: String,
        threadId: String,
        state: CoByteRunActivityAttributes.ContentState,
        delay: TimeInterval
    ) {
        pendingUpdateTask?.cancel()
        pendingUpdateTask = Task { @MainActor [weak self] in
            let nanos = UInt64(max(0.05, delay) * 1_000_000_000.0)
            try? await Task.sleep(nanoseconds: nanos)
            guard let self, !Task.isCancelled else { return }
            guard let activity = Activity<CoByteRunActivityAttributes>.activities.first(where: { $0.id == activityId }) else {
                return
            }
            let content = ActivityContent(
                state: state,
                staleDate: Date().addingTimeInterval(self.staleDuration)
            )
            await activity.update(content)
            self.activeThreadId = threadId
            self.lastContentState = state
            self.lastUpdateDate = Date()
            self.pendingUpdateTask = nil
        }
    }
    #endif
}
