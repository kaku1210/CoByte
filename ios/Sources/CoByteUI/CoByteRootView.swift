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
    @State private var syncedThreads: [ThreadSummary] = []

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
        if hasActiveSession && startInMessageStream {
            initialPath = Self.defaultMessagePath(projects: projects, threads: threads)
        } else {
            initialPath = []
        }
        _navigationPath = State(initialValue: initialPath)
    }

    public var body: some View {
        NavigationStack(path: $navigationPath) {
            Group {
                if hasActiveSession {
                    ProjectsListView(
                        projects: projects,
                        connector: connector,
                        onShellSynced: { _, updatedThreads in
                            syncedThreads = updatedThreads
                        },
                        onUnpair: onUnpair,
                        onSelectProject: { project in
                            navigationPath.append(.threads(project))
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
                        threads: threadsForProject(project),
                        connector: connector
                    ) { thread in
                        navigationPath.append(.messages(thread))
                    }
                case .messages(let thread):
                    MessageStreamView(
                        threadId: thread.id,
                        threadTitle: thread.title,
                        messages: messages,
                        connector: connector,
                        onSendMessage: { text in
                            onSendMessage(thread, text)
                        },
                        onUnpair: onUnpair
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
                navigationPath = startInMessageStream
                    ? Self.defaultMessagePath(projects: projects, threads: activeThreads)
                    : []
            } else {
                syncedThreads = []
                navigationPath = []
            }
        }
    }

    private var activeThreads: [ThreadSummary] {
        syncedThreads.isEmpty ? threads : syncedThreads
    }

    private func threadsForProject(_ project: ProjectSummary) -> [ThreadSummary] {
        activeThreads.filter { $0.projectId == project.id }
    }

    private static func defaultMessagePath(
        projects: [ProjectSummary],
        threads: [ThreadSummary]
    ) -> [CoByteRoute] {
        guard let project = projects.first else {
            return []
        }
        let matchingThread = threads.first { $0.projectId == project.id } ?? threads.first
        guard let thread = matchingThread else {
            return [.threads(project)]
        }
        return [.threads(project), .messages(thread)]
    }
}
