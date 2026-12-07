import CoByteCore
import Foundation
import SwiftUI

public enum CoByteUINotifications {
    public static let pushNotificationOpened = Notification.Name("CoBytePushNotificationOpened")
    public static let pushNotificationReceived = Notification.Name("CoBytePushNotificationReceived")
    public static let threadIdUserInfoKey = "threadId"
}

public enum PushToggleOutcome: Equatable, Sendable {
    case updated(enabled: Bool)
    case systemPermissionDenied
    case failed(String)
}

public enum CoByteRoute: Hashable, Sendable {
    case threads(ProjectSummary)
    case messages(ThreadSummary)
}

public struct CoByteRootView: View {
    public let hasActiveSession: Bool
    public let startInMessageStream: Bool
    public let projects: [ProjectSummary]
    public let threads: [ThreadSummary]
    public let messages: [StreamMessage]
    public let connector: RelayClientConnector?
    public let sessionKeychain: SessionKeychain
    public let snapshotCache: LocalSnapshotCache
    public let cacheScope: String?
    public let pushPreferences: PushNotificationPreferences
    public let statusBanner: String?
    public let onCompletePairing: (RemoteSession, RemoteInvite) -> Void
    public let onRelaySessionEstablished: ((RelayClientConnector, RemoteSession, RelayPairingLink) -> Void)?
    public let onSendMessage: (ThreadSummary, String) -> Void
    public let onTogglePushNotifications: ((Bool) async -> PushToggleOutcome)?
    public let onUnpair: () -> Void

    @State private var navigationPath: [CoByteRoute]
    @State private var availableModels: [RelayAvailableModel]
    @State private var coordinatorTemplates: [RelayCoordinatorTemplateItem]
    @State private var allSyncedThreads: [ThreadSummary]
    @State private var deviceAccess: String?

    public init(
        hasActiveSession: Bool = true,
        startInMessageStream: Bool = false,
        projects: [ProjectSummary] = [],
        threads: [ThreadSummary] = [],
        messages: [StreamMessage] = [],
        connector: RelayClientConnector? = nil,
        sessionKeychain: SessionKeychain = SessionKeychain(),
        snapshotCache: LocalSnapshotCache = .shared,
        cacheScope: String? = nil,
        pushPreferences: PushNotificationPreferences = .shared,
        statusBanner: String? = nil,
        onCompletePairing: @escaping (RemoteSession, RemoteInvite) -> Void = { _, _ in },
        onRelaySessionEstablished: ((RelayClientConnector, RemoteSession, RelayPairingLink) -> Void)? = nil,
        onSendMessage: @escaping (ThreadSummary, String) -> Void = { _, _ in },
        onTogglePushNotifications: ((Bool) async -> PushToggleOutcome)? = nil,
        onUnpair: @escaping () -> Void = {}
    ) {
        self.hasActiveSession = hasActiveSession
        self.startInMessageStream = startInMessageStream
        self.projects = projects
        self.threads = threads
        self.messages = messages
        self.connector = connector
        self.sessionKeychain = sessionKeychain
        self.snapshotCache = snapshotCache
        self.cacheScope = cacheScope
        self.pushPreferences = pushPreferences
        self.statusBanner = statusBanner
        self.onCompletePairing = onCompletePairing
        self.onRelaySessionEstablished = onRelaySessionEstablished
        self.onSendMessage = onSendMessage
        self.onTogglePushNotifications = onTogglePushNotifications
        self.onUnpair = onUnpair

        let metadata = try? sessionKeychain.loadConnectionMetadata()
        let resolvedScope = Self.resolveScope(
            explicitScope: cacheScope,
            metadata: metadata
        )
        let cachedShell = (hasActiveSession && connector != nil)
            ? snapshotCache.loadShell(scope: resolvedScope)
            : nil
        let initialThreads = cachedShell?.threads.map(ThreadSummary.init(from:)) ?? []

        let initialPath: [CoByteRoute]
        if hasActiveSession && startInMessageStream, let firstThread = (initialThreads.first ?? threads.first) {
            initialPath = [.messages(firstThread)]
        } else {
            initialPath = []
        }
        _navigationPath = State(initialValue: initialPath)
        _availableModels = State(initialValue: cachedShell?.availableModels ?? [])
        _coordinatorTemplates = State(initialValue: cachedShell?.coordinatorTemplates ?? [])
        _allSyncedThreads = State(initialValue: initialThreads)
        _deviceAccess = State(initialValue: cachedShell?.deviceAccess)
    }

    public var body: some View {
        let metadata = try? sessionKeychain.loadConnectionMetadata()
        let resolvedScope = Self.resolveScope(
            explicitScope: cacheScope,
            metadata: metadata
        )

        NavigationStack(path: $navigationPath) {
            Group {
                if hasActiveSession {
                    ThreadsListView(
                        projectId: nil,
                        projectTitle: "CoByte",
                        threads: threads,
                        connector: connector,
                        snapshotCache: snapshotCache,
                        cacheScope: resolvedScope,
                        pushPreferences: pushPreferences,
                        hostLabel: metadata?.hostLabel,
                        relayEndpoint: metadata?.baseURL.absoluteString,
                        onShellSynced: { models, templates, access in
                            if !models.isEmpty {
                                availableModels = models
                            }
                            if !templates.isEmpty {
                                coordinatorTemplates = templates
                            }
                            if let access {
                                deviceAccess = access
                            }
                        },
                        onThreadsUpdated: { updated in
                            allSyncedThreads = updated
                        },
                        onTogglePushNotifications: onTogglePushNotifications,
                        onUnpair: onUnpair,
                        onSelectThread: { thread in
                            navigationPath.append(.messages(thread))
                        }
                    )
                } else {
                    PairingView(
                        sessionKeychain: sessionKeychain,
                        onCompletePairing: onCompletePairing,
                        onRelaySessionEstablished: onRelaySessionEstablished
                    )
                }
            }
            .navigationDestination(for: CoByteRoute.self) { route in
                switch route {
                case .threads(let project):
                    ThreadsListView(
                        projectId: project.id,
                        projectTitle: project.title,
                        threads: threads.filter { $0.projectId == project.id },
                        connector: connector,
                        snapshotCache: snapshotCache,
                        cacheScope: resolvedScope,
                        pushPreferences: pushPreferences,
                        hostLabel: metadata?.hostLabel,
                        relayEndpoint: metadata?.baseURL.absoluteString,
                        onShellSynced: { models, templates, access in
                            if !models.isEmpty {
                                availableModels = models
                            }
                            if !templates.isEmpty {
                                coordinatorTemplates = templates
                            }
                            if let access {
                                deviceAccess = access
                            }
                        },
                        onThreadsUpdated: { updated in
                            allSyncedThreads = updated
                        },
                        onTogglePushNotifications: onTogglePushNotifications,
                        onUnpair: onUnpair
                    ) { thread in
                        navigationPath.append(.messages(thread))
                    }
                case .messages(let thread):
                    let sourceThreads = allSyncedThreads.isEmpty ? threads : allSyncedThreads
                    let latestThread = sourceThreads.first(where: { $0.id == thread.id }) ?? thread
                    MessageStreamView(
                        threadId: latestThread.id,
                        threadTitle: latestThread.title,
                        messages: messages,
                        initialRuntimeMode: latestThread.runtimeMode,
                        initialModel: latestThread.model,
                        initialCoordinator: latestThread.coordinator,
                        availableModels: availableModels,
                        coordinatorTemplates: coordinatorTemplates,
                        deviceAccess: deviceAccess,
                        childThreads: ThreadSummary.childThreads(of: latestThread.id, in: sourceThreads),
                        isChildThread: latestThread.isChildThread,
                        connector: connector,
                        snapshotCache: snapshotCache,
                        cacheScope: resolvedScope,
                        pushPreferences: pushPreferences,
                        onSendMessage: { text in
                            onSendMessage(latestThread, text)
                        },
                        onSelectChildThread: { child in
                            navigationPath.append(.messages(child))
                        },
                        onThreadsUpdated: { updated in
                            allSyncedThreads = Self.mergeThreadPools(existing: allSyncedThreads, incoming: updated)
                        },
                        onCatalogSynced: { models, templates in
                            if !models.isEmpty {
                                availableModels = models
                            }
                            if !templates.isEmpty {
                                coordinatorTemplates = templates
                            }
                        }
                    )
                }
            }
            .safeAreaInset(edge: .top) {
                if let statusBanner, !statusBanner.isEmpty {
                    Text(statusBanner)
                        .font(.footnote)
                        .foregroundStyle(.red)
                        .padding(.horizontal)
                        .padding(.vertical, 6)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color.red.opacity(0.1))
                }
            }
        }
        .onChange(of: hasActiveSession) { _, isActive in
            if isActive {
                let cached = snapshotCache.loadShell(scope: resolvedScope)
                if let cached {
                    allSyncedThreads = cached.threads.map(ThreadSummary.init(from:))
                    availableModels = cached.availableModels
                    coordinatorTemplates = cached.coordinatorTemplates
                    deviceAccess = cached.deviceAccess
                }
                if startInMessageStream, let firstThread = (allSyncedThreads.first ?? threads.first) {
                    navigationPath = [.messages(firstThread)]
                } else {
                    navigationPath = []
                }
            } else {
                availableModels = []
                coordinatorTemplates = []
                allSyncedThreads = []
                deviceAccess = nil
                navigationPath = []
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: CoByteUINotifications.pushNotificationOpened)) { notification in
            guard hasActiveSession else { return }
            guard let targetThreadId = notification.userInfo?[CoByteUINotifications.threadIdUserInfoKey] as? String,
                  !targetThreadId.isEmpty
            else {
                return
            }
            if case .messages(let activeThread) = navigationPath.last, activeThread.id == targetThreadId {
                return
            }
            let currentPool = allSyncedThreads.isEmpty ? threads : allSyncedThreads
            if let matched = currentPool.first(where: { $0.id == targetThreadId }) {
                navigationPath = [.messages(matched)]
                return
            }
            guard let connector else { return }
            Task { @MainActor in
                if let shell = try? await connector.fetchShellSnapshot(
                    afterSequence: nil,
                    omitCatalog: !availableModels.isEmpty
                ), let rawThreads = shell.threads {
                    let mapped = rawThreads.map(ThreadSummary.init(from:))
                    allSyncedThreads = mapped
                    if let matched = mapped.first(where: { $0.id == targetThreadId }) {
                        navigationPath = [.messages(matched)]
                    }
                }
            }
        }
    }

    private static func resolveScope(
        explicitScope: String?,
        metadata: RelayConnectionMetadata?
    ) -> String {
        if let explicitScope, !explicitScope.isEmpty {
            return explicitScope
        }
        if let envId = metadata?.environmentId, !envId.isEmpty {
            return "\(metadata?.baseURL.absoluteString ?? "relay")::\(envId)"
        }
        return metadata?.baseURL.absoluteString ?? "default"
    }

    private static func mergeThreadPools(
        existing: [ThreadSummary],
        incoming: [ThreadSummary]
    ) -> [ThreadSummary] {
        guard !existing.isEmpty else { return incoming }
        var byId: [String: ThreadSummary] = [:]
        for item in existing {
            byId[item.id] = item
        }
        for item in incoming {
            byId[item.id] = item
        }
        return Array(byId.values)
    }
}
