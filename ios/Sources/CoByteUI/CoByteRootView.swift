import CoByteCore
import SwiftUI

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
    public let statusBanner: String?
    public let onCompletePairing: (RemoteSession, RemoteInvite) -> Void
    public let onRelaySessionEstablished: ((RelayClientConnector, RemoteSession, RelayPairingLink) -> Void)?
    public let onSendMessage: (ThreadSummary, String) -> Void
    public let onUnpair: () -> Void

    @State private var navigationPath: [CoByteRoute]
    @State private var availableModels: [RelayAvailableModel] = []
    @State private var allSyncedThreads: [ThreadSummary] = []
    @State private var deviceAccess: String?

    public init(
        hasActiveSession: Bool = true,
        startInMessageStream: Bool = false,
        projects: [ProjectSummary] = [],
        threads: [ThreadSummary] = [],
        messages: [StreamMessage] = [],
        connector: RelayClientConnector? = nil,
        sessionKeychain: SessionKeychain = SessionKeychain(),
        statusBanner: String? = nil,
        onCompletePairing: @escaping (RemoteSession, RemoteInvite) -> Void = { _, _ in },
        onRelaySessionEstablished: ((RelayClientConnector, RemoteSession, RelayPairingLink) -> Void)? = nil,
        onSendMessage: @escaping (ThreadSummary, String) -> Void = { _, _ in },
        onUnpair: @escaping () -> Void = {}
    ) {
        self.hasActiveSession = hasActiveSession
        self.startInMessageStream = startInMessageStream
        self.projects = projects
        self.threads = threads
        self.messages = messages
        self.connector = connector
        self.sessionKeychain = sessionKeychain
        self.statusBanner = statusBanner
        self.onCompletePairing = onCompletePairing
        self.onRelaySessionEstablished = onRelaySessionEstablished
        self.onSendMessage = onSendMessage
        self.onUnpair = onUnpair

        let initialPath: [CoByteRoute]
        if hasActiveSession && startInMessageStream, let firstThread = threads.first {
            initialPath = [.messages(firstThread)]
        } else {
            initialPath = []
        }
        _navigationPath = State(initialValue: initialPath)
    }

    public var body: some View {
        let metadata = try? sessionKeychain.loadConnectionMetadata()
        NavigationStack(path: $navigationPath) {
            Group {
                if hasActiveSession {
                    ThreadsListView(
                        projectId: nil,
                        projectTitle: "CoByte",
                        threads: threads,
                        connector: connector,
                        hostLabel: metadata?.hostLabel,
                        relayEndpoint: metadata?.baseURL.absoluteString,
                        onShellSynced: { models, access in
                            if !models.isEmpty {
                                availableModels = models
                            }
                            if let access {
                                deviceAccess = access
                            }
                        },
                        onThreadsUpdated: { updated in
                            allSyncedThreads = updated
                        },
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
                        hostLabel: metadata?.hostLabel,
                        relayEndpoint: metadata?.baseURL.absoluteString,
                        onShellSynced: { models, access in
                            if !models.isEmpty {
                                availableModels = models
                            }
                            if let access {
                                deviceAccess = access
                            }
                        },
                        onThreadsUpdated: { updated in
                            allSyncedThreads = updated
                        },
                        onUnpair: onUnpair
                    ) { thread in
                        navigationPath.append(.messages(thread))
                    }
                case .messages(let thread):
                    let sourceThreads = allSyncedThreads.isEmpty ? threads : allSyncedThreads
                    MessageStreamView(
                        threadId: thread.id,
                        threadTitle: thread.title,
                        messages: messages,
                        initialRuntimeMode: thread.runtimeMode,
                        initialModel: thread.model,
                        initialCoordinator: thread.coordinator,
                        availableModels: availableModels,
                        deviceAccess: deviceAccess,
                        childThreads: ThreadSummary.childThreads(of: thread.id, in: sourceThreads),
                        isChildThread: thread.isChildThread,
                        connector: connector,
                        onSendMessage: { text in
                            onSendMessage(thread, text)
                        },
                        onSelectChildThread: { child in
                            navigationPath.append(.messages(child))
                        },
                        onThreadsUpdated: { updated in
                            allSyncedThreads = updated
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
                if startInMessageStream, let firstThread = threads.first {
                    navigationPath = [.messages(firstThread)]
                } else {
                    navigationPath = []
                }
            } else {
                availableModels = []
                allSyncedThreads = []
                deviceAccess = nil
                navigationPath = []
            }
        }
    }
}
