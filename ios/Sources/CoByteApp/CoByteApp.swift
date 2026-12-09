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
                    initialError = L10n.tr(
                        "Saved session is missing relay endpoint metadata. Pair again to reconnect.",
                        zh: "已保存的会话缺少中继端点元数据，请重新配对以恢复连接。"
                    )
                }
            }
        } catch {
            restoredSession = nil
            restoredConnector = nil
            initialError = L10n.tr(
                "Failed to load saved session: \(error.localizedDescription)",
                zh: "加载已保存的会话失败：\(error.localizedDescription)"
            )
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
            persistenceError = L10n.tr(
                "Failed to save session to Keychain: \(error.localizedDescription)",
                zh: "保存会话到钥匙串失败：\(error.localizedDescription)"
            )
        }
    }

    private func handleSendMessage(_ thread: ThreadSummary, _ text: String) {
        if connector == nil {
            messages.append(StreamMessage(role: .user, text: text))
        }
    }

    private func handleUnpair() {
        do {
            try keychain.deleteCurrentSession()
            LocalSnapshotCache.shared.clearAll()
            connector = nil
            activeSession = nil
            messages = []
            persistenceError = nil
        } catch {
            persistenceError = L10n.tr(
                "Failed to delete session from Keychain: \(error.localizedDescription)",
                zh: "从钥匙串删除会话失败：\(error.localizedDescription)"
            )
        }
    }
}
