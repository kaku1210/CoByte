import CoByteCore
import CoByteUI
import Foundation
import SwiftUI
import UIKit
import UserNotifications

enum CoBytePushConstants {
    static let allowActionIdentifier = "cobyte.action.allow"
    static let denyActionIdentifier = "cobyte.action.deny"
    static let defaultBundleId = "eat.didyou.cobyte"

    static func keychainAccessGroup() -> String? {
        let raw = Bundle.main.object(forInfoDictionaryKey: "CoByteKeychainAccessGroup") as? String
        let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let trimmed, !trimmed.isEmpty, !trimmed.contains("$(") else {
            return nil
        }
        return trimmed
    }

    static func makeSharedKeychain() -> SessionKeychain {
        SessionKeychain(
            accessibility: SessionKeychain.lockScreenAccessibility,
            accessGroup: keychainAccessGroup()
        )
    }

    static func bundleIdentifier() -> String {
        Bundle.main.bundleIdentifier ?? defaultBundleId
    }
}

/// Bridges APNs device token updates and lock-screen quick actions to the active `RelayClientConnector`.
actor CoBytePushCoordinator {
    static let shared = CoBytePushCoordinator()

    private var activeConnector: RelayClientConnector?
    private var latestDeviceToken: Data?
    private let actionStore = ActionTokenStore()

    func updateConnector(_ connector: RelayClientConnector?) async {
        activeConnector = connector
        await registerLatestTokenIfPossible()
    }

    func updateDeviceToken(_ tokenData: Data) async {
        latestDeviceToken = tokenData
        await registerLatestTokenIfPossible()
    }

    func revokeAndDetach() async {
        let connector = activeConnector
        activeConnector = nil
        if let connector {
            _ = try? await connector.revokeAPNsToken()
        }
    }

    func handleLockScreenAction(
        eventId: String,
        actionToken: String,
        decision: PushActionDecision
    ) async {
        let connector: RelayClientConnector?
        if let activeConnector {
            connector = activeConnector
        } else {
            connector = Self.restoreConnectorFromKeychain()
        }
        guard let connector else { return }
        _ = try? await connector.consumePushAction(
            eventId: eventId,
            actionToken: actionToken,
            decision: decision,
            store: actionStore
        )
    }

    private func registerLatestTokenIfPossible() async {
        guard let connector = activeConnector, let tokenData = latestDeviceToken else {
            return
        }
        #if DEBUG
        let apnsEnv: APNsEnvironment = .sandbox
        #else
        let apnsEnv: APNsEnvironment = .production
        #endif
        _ = try? await connector.registerAPNsToken(
            tokenData,
            environment: apnsEnv,
            bundleId: CoBytePushConstants.bundleIdentifier()
        )
    }

    private static func restoreConnectorFromKeychain() -> RelayClientConnector? {
        let keychain = CoBytePushConstants.makeSharedKeychain()
        guard
            let session = try? keychain.loadCurrentSession(),
            let metadata = try? keychain.loadConnectionMetadata()
        else {
            return nil
        }
        return try? RelayClientConnector(
            configuration: metadata.makeConfiguration(),
            session: session
        )
    }
}

final class CoByteAppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        registerNotificationCategories(center: center)
        center.requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
            guard granted else { return }
            DispatchQueue.main.async {
                application.registerForRemoteNotifications()
            }
        }
        return true
    }

    func application(
        _ application: UIApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        Task {
            await CoBytePushCoordinator.shared.updateDeviceToken(deviceToken)
        }
    }

    func application(
        _ application: UIApplication,
        didFailToRegisterForRemoteNotificationsWithError error: Error
    ) {
        // Simulator or denied APNs entitlement; pairing and Relay/LAN remain usable.
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        DispatchQueue.main.async {
            NotificationCenter.default.post(
                name: CoByteUINotifications.pushNotificationOpened,
                object: nil
            )
        }
        completionHandler([.banner, .list, .sound])
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let decision: PushActionDecision?
        switch response.actionIdentifier {
        case CoBytePushConstants.allowActionIdentifier:
            decision = .allow
        case CoBytePushConstants.denyActionIdentifier:
            decision = .deny
        default:
            decision = nil
        }

        if let decision,
           let custom = response.notification.request.content.userInfo["c"] as? [AnyHashable: Any],
           let eventId = custom["eventId"] as? String,
           let actionToken = custom["actionToken"] as? String
        {
            Task {
                await CoBytePushCoordinator.shared.handleLockScreenAction(
                    eventId: eventId,
                    actionToken: actionToken,
                    decision: decision
                )
                DispatchQueue.main.async {
                    NotificationCenter.default.post(
                        name: CoByteUINotifications.pushNotificationOpened,
                        object: nil
                    )
                }
                completionHandler()
            }
            return
        }

        let content = response.notification.request.content
        let session = try? CoBytePushConstants.makeSharedKeychain().loadCurrentSession()
        let decrypted = APNsPayloadDecryptor.processNotification(
            userInfo: content.userInfo,
            session: session,
            fallbackTitle: content.title,
            fallbackBody: content.body
        )
        let targetThreadId = decrypted.detail?.threadId
        DispatchQueue.main.async {
            var userInfo: [AnyHashable: Any] = [:]
            if let targetThreadId, !targetThreadId.isEmpty {
                userInfo[CoByteUINotifications.threadIdUserInfoKey] = targetThreadId
            }
            NotificationCenter.default.post(
                name: CoByteUINotifications.pushNotificationOpened,
                object: nil,
                userInfo: userInfo
            )
        }
        completionHandler()
    }

    private func registerNotificationCategories(center: UNUserNotificationCenter) {
        let allowAction = UNNotificationAction(
            identifier: CoBytePushConstants.allowActionIdentifier,
            title: "Allow",
            options: [.authenticationRequired]
        )
        let denyAction = UNNotificationAction(
            identifier: CoBytePushConstants.denyActionIdentifier,
            title: "Deny",
            options: [.authenticationRequired, .destructive]
        )
        let approvalCategory = UNNotificationCategory(
            identifier: APNsPushEventType.approvalRequest.rawValue,
            actions: [allowAction, denyAction],
            intentIdentifiers: [],
            options: []
        )
        let questionCategory = UNNotificationCategory(
            identifier: APNsPushEventType.questionPending.rawValue,
            actions: [allowAction, denyAction],
            intentIdentifiers: [],
            options: []
        )
        center.setNotificationCategories([approvalCategory, questionCategory])
    }
}

@main
struct CoByteiOSApp: App {
    @UIApplicationDelegateAdaptor(CoByteAppDelegate.self) private var appDelegate

    private let keychain: SessionKeychain

    @State private var activeSession: RemoteSession?
    @State private var connector: RelayClientConnector?
    @State private var messages: [StreamMessage] = []
    @State private var persistenceError: String?

    init() {
        let store = CoBytePushConstants.makeSharedKeychain()
        self.keychain = store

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
            .task(id: activeSession?.deviceId) {
                await CoBytePushCoordinator.shared.updateConnector(connector)
            }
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
        Task {
            await CoBytePushCoordinator.shared.updateConnector(establishedConnector)
        }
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
            let currentConnector = connector
            Task {
                await CoBytePushCoordinator.shared.updateConnector(currentConnector)
            }
        } catch {
            persistenceError = "Failed to save session to Keychain: \(error.localizedDescription)"
        }
    }

    private func handleSendMessage(_ thread: ThreadSummary, _ text: String) {
        messages.append(StreamMessage(role: .user, text: text))
    }

    private func handleUnpair() {
        Task {
            await CoBytePushCoordinator.shared.revokeAndDetach()
        }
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
