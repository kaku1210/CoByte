import CoByteCore
import CoByteUI
import Foundation
import SwiftUI

@main
struct CoByteApp: App {
    private let keychain = SessionKeychain()

    @State private var activeSession: RemoteSession?
    @State private var connector: RelayClientConnector?
    @State private var messages: [StreamMessage] = []
    @State private var persistenceError: String?

    init() {
        let store = SessionKeychain()
        var restoredSession: RemoteSession?
        var restoredConnector: RelayClientConnector?
        var initialError: String?
        do {
            restoredSession = try store.loadCurrentSession()
            if let session = restoredSession {
                if let metadata = try store.loadConnectionMetadata() {
                    restoredConnector = try RelayClientConnector(
                        configuration: metadata.makeConfiguration(),
                        session: session
                    )
                } else {
                    restoredSession = nil
                    initialError = "Saved session is missing relay endpoint metadata. Pair again to reconnect."
                }
            }
        } catch {
            restoredSession = nil
            restoredConnector = nil
            initialError = "Failed to load saved session: \(error.localizedDescription)"
        }
        _activeSession = State(initialValue: restoredSession)
        _connector = State(initialValue: restoredConnector)
        _persistenceError = State(initialValue: initialError)
    }

    var body: some Scene {
        WindowGroup {
            CoByteRootView(
                hasActiveSession: activeSession != nil,
                startInMessageStream: false,
                messages: messages,
                connector: connector,
                sessionKeychain: keychain,
                statusBanner: persistenceError,
                onCompletePairing: handlePairingCompleted,
                onRelaySessionEstablished: handleRelaySessionEstablished,
                onSendMessage: handleSendMessage,
                onUnpair: handleUnpair
            )
        }
    }

    private func handleRelaySessionEstablished(
        _ establishedConnector: RelayClientConnector,
        _ session: RemoteSession,
        _ link: RelayPairingLink
    ) {
        connector = establishedConnector
        activeSession = session
        persistenceError = nil
    }

    private func handlePairingCompleted(_ session: RemoteSession, _ invite: RemoteInvite) {
        do {
            try keychain.save(session, inviteId: invite.code)
            if connector == nil, let metadata = try keychain.loadConnectionMetadata() {
                connector = try RelayClientConnector(
                    configuration: metadata.makeConfiguration(),
                    session: session
                )
            }
            activeSession = session
            persistenceError = nil
        } catch {
            persistenceError = "Failed to save session to Keychain: \(error.localizedDescription)"
        }
    }

    private func handleSendMessage(_ thread: ThreadSummary, _ text: String) {
        // MessageStreamView dispatches `message.send` via RelayClientConnector when connected;
        // mirror the sent message in app state without re-sending duplicates.
        messages.append(StreamMessage(role: .user, text: text))
    }

    private func handleUnpair() {
        do {
            try keychain.deleteCurrentSession()
            connector = nil
            activeSession = nil
            messages = []
            persistenceError = nil
        } catch {
            persistenceError = "Failed to delete session from Keychain: \(error.localizedDescription)"
        }
    }
}
