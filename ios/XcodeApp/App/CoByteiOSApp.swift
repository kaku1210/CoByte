import CoByteCore
import CoBytePluginUI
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

/// Bridges APNs device token updates, user notification toggle preferences, and lock-screen quick actions.
actor CoBytePushCoordinator {
    static let shared = CoBytePushCoordinator()

    private var activeConnector: RelayClientConnector?
    private var latestDeviceToken: Data?
    private var pendingHostRevoke = false
    private let actionStore = ActionTokenStore()
    private let preferences = PushNotificationPreferences.shared

    func updateConnector(_ connector: RelayClientConnector?) async {
        activeConnector = connector
        await syncRegistrationWithPreferences()
    }

    func updateDeviceToken(_ tokenData: Data) async {
        latestDeviceToken = tokenData
        await syncRegistrationWithPreferences()
    }

    func setPushEnabled(_ enabled: Bool) async -> PushToggleOutcome {
        if !enabled {
            preferences.isPushEnabled = false
            pendingHostRevoke = true
            let center = UNUserNotificationCenter.current()
            center.removeAllDeliveredNotifications()
            center.removeAllPendingNotificationRequests()
            await MainActor.run {
                UIApplication.shared.unregisterForRemoteNotifications()
            }
            if let connector = activeConnector ?? Self.restoreConnectorFromKeychain() {
                if (try? await connector.revokeAPNsToken()) != nil {
                    pendingHostRevoke = false
                }
            }
            return .updated(enabled: false)
        }

        let center = UNUserNotificationCenter.current()
        let settings = await center.notificationSettings()
        switch settings.authorizationStatus {
        case .notDetermined:
            let granted = (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) ?? false
            guard granted else {
                preferences.isPushEnabled = false
                return .systemPermissionDenied
            }
        case .denied:
            preferences.isPushEnabled = false
            return .systemPermissionDenied
        case .authorized, .provisional, .ephemeral:
            break
        @unknown default:
            break
        }

        preferences.isPushEnabled = true
        pendingHostRevoke = false
        await MainActor.run {
            UIApplication.shared.registerForRemoteNotifications()
        }
        await registerLatestTokenIfPossible()
        return .updated(enabled: true)
    }

    func revokeAndDetach() async {
        let connector = activeConnector
        activeConnector = nil
        pendingHostRevoke = false
        if let connector {
            _ = try? await connector.revokeAPNsToken()
        }
    }

    func handleLockScreenAction(
        authenticated: AuthenticatedPushAction,
        decision: PushActionDecision
    ) async -> PushQuickActionDispatchResult? {
        try? await PushNotificationActionRouter.dispatchLockScreenAction(
            authenticated: authenticated,
            decision: decision,
            activeConnector: activeConnector,
            actionStore: actionStore
        )
    }

    func syncRegistrationWithPreferences() async {
        if !preferences.isPushEnabled {
            if pendingHostRevoke, let connector = activeConnector {
                if (try? await connector.revokeAPNsToken()) != nil {
                    pendingHostRevoke = false
                }
            }
            return
        }
        await registerLatestTokenIfPossible()
    }

    private func registerLatestTokenIfPossible() async {
        guard preferences.isPushEnabled,
              let connector = activeConnector,
              let tokenData = latestDeviceToken
        else {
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
    private var languageObserver: NSObjectProtocol?

    deinit {
        if let languageObserver {
            NotificationCenter.default.removeObserver(languageObserver)
        }
    }

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        registerNotificationCategories(center: center)
        languageObserver = NotificationCenter.default.addObserver(
            forName: .cobyteLanguageDidChange,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.registerNotificationCategories(center: UNUserNotificationCenter.current())
        }
        if PushNotificationPreferences.shared.isPushEnabled {
            center.requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
                guard granted, PushNotificationPreferences.shared.isPushEnabled else { return }
                DispatchQueue.main.async {
                    application.registerForRemoteNotifications()
                }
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
        let content = notification.request.content
        let decrypted = APNsPayloadDecryptor.processNotification(
            userInfo: content.userInfo,
            keychain: CoBytePushConstants.makeSharedKeychain(),
            fallbackTitle: content.title,
            fallbackBody: content.body
        )
        let targetThreadId = decrypted.detail?.threadId
        let matchedHostId = decrypted.matchedHostId
        let matchedDeviceId = decrypted.matchedDeviceId
        DispatchQueue.main.async {
            var userInfo: [AnyHashable: Any] = [:]
            if let targetThreadId, !targetThreadId.isEmpty {
                userInfo[CoByteUINotifications.threadIdUserInfoKey] = targetThreadId
            }
            if let matchedHostId, !matchedHostId.isEmpty {
                userInfo[CoByteUINotifications.hostIdUserInfoKey] = matchedHostId
            }
            if let matchedDeviceId, !matchedDeviceId.isEmpty {
                userInfo[CoByteUINotifications.deviceIdUserInfoKey] = matchedDeviceId
            }
            NotificationCenter.default.post(
                name: CoByteUINotifications.pushNotificationReceived,
                object: nil,
                userInfo: userInfo
            )
        }

        if PushNotificationPreferences.shared.shouldPresentForegroundAlert(
            forThreadId: targetThreadId,
            hostId: matchedHostId,
            deviceId: matchedDeviceId
        ) {
            completionHandler([.banner, .list, .sound])
        } else {
            completionHandler([])
        }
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

        let content = response.notification.request.content
        if let decision {
            guard let authenticated = PushNotificationActionRouter.resolveAuthenticatedHost(
                userInfo: content.userInfo,
                keychain: CoBytePushConstants.makeSharedKeychain()
            ) else {
                completionHandler()
                return
            }
            Task {
                let result = await CoBytePushCoordinator.shared.handleLockScreenAction(
                    authenticated: authenticated,
                    decision: decision
                )
                if let result {
                    DispatchQueue.main.async {
                        var postedUserInfo: [AnyHashable: Any] = [:]
                        if let threadId = result.threadId, !threadId.isEmpty {
                            postedUserInfo[CoByteUINotifications.threadIdUserInfoKey] = threadId
                        }
                        if let hostId = result.hostId, !hostId.isEmpty {
                            postedUserInfo[CoByteUINotifications.hostIdUserInfoKey] = hostId
                        }
                        postedUserInfo[CoByteUINotifications.deviceIdUserInfoKey] = result.deviceId
                        NotificationCenter.default.post(
                            name: CoByteUINotifications.pushNotificationReceived,
                            object: nil,
                            userInfo: postedUserInfo
                        )
                    }
                }
                completionHandler()
            }
            return
        }

        let decrypted = APNsPayloadDecryptor.processNotification(
            userInfo: content.userInfo,
            keychain: CoBytePushConstants.makeSharedKeychain(),
            fallbackTitle: content.title,
            fallbackBody: content.body
        )
        let targetThreadId = decrypted.detail?.threadId
        let matchedHostId = decrypted.matchedHostId
        let matchedDeviceId = decrypted.matchedDeviceId
        DispatchQueue.main.async {
            var userInfo: [AnyHashable: Any] = [:]
            if let targetThreadId, !targetThreadId.isEmpty {
                userInfo[CoByteUINotifications.threadIdUserInfoKey] = targetThreadId
            }
            if let matchedHostId, !matchedHostId.isEmpty {
                userInfo[CoByteUINotifications.hostIdUserInfoKey] = matchedHostId
            }
            if let matchedDeviceId, !matchedDeviceId.isEmpty {
                userInfo[CoByteUINotifications.deviceIdUserInfoKey] = matchedDeviceId
            }
            NotificationCenter.default.post(
                name: CoByteUINotifications.pushNotificationOpened,
                object: nil,
                userInfo: userInfo
            )
        }
        completionHandler()
    }

    nonisolated private func registerNotificationCategories(center: UNUserNotificationCenter) {
        AppLanguagePreferences.shared.refreshResolvedLocale()
        let allowAction = UNNotificationAction(
            identifier: CoBytePushConstants.allowActionIdentifier,
            title: L10n.tr("Allow", zh: "允许"),
            options: [.authenticationRequired]
        )
        let denyAction = UNNotificationAction(
            identifier: CoBytePushConstants.denyActionIdentifier,
            title: L10n.tr("Deny", zh: "拒绝"),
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
                messages: [],
                connector: connector,
                sessionKeychain: keychain,
                snapshotCache: .shared,
                cacheScope: activeSession?.deviceId,
                pushPreferences: .shared,
                statusBanner: persistenceError,
                onCompletePairing: handlePairingCompleted,
                onRelaySessionEstablished: handleRelaySessionEstablished,
                onSendMessage: { _, _ in },
                onTogglePushNotifications: { enabled in
                    await CoBytePushCoordinator.shared.setPushEnabled(enabled)
                },
                onUnpair: handleUnpair
            )
            .task(id: activeSession?.deviceId) {
                await CoBytePushCoordinator.shared.updateConnector(connector)
            }
            .task {
                // Defer WebCore pre-warming past the first rendered frame so cold launch stays instant
                // while ensuring the embedded workbench opens in 0ms on first tap.
                try? await Task.sleep(nanoseconds: 150_000_000)
                PrewarmedWebCoreEngine.shared.prewarmIfNeeded()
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
            persistenceError = L10n.tr(
                "Failed to save session to Keychain: \(error.localizedDescription)",
                zh: "保存会话到钥匙串失败：\(error.localizedDescription)"
            )
        }
    }

    private func handleUnpair() {
        let previousDeviceId = activeSession?.deviceId
        Task {
            await CoBytePushCoordinator.shared.revokeAndDetach()
        }
        if let previousDeviceId {
            LocalSnapshotCache.shared.clear(scope: previousDeviceId)
        }
        LocalSnapshotCache.shared.clearAll()
        try? WidgetSnapshotStore.shared.clear()
        Task { @MainActor in
            await CoByteLiveActivityController.shared.endActivity(dismissalPolicy: .immediate)
        }
        do {
            try keychain.deleteCurrentSession()
            connector = nil
            activeSession = nil
            persistenceError = nil
        } catch {
            persistenceError = L10n.tr(
                "Failed to delete session from Keychain: \(error.localizedDescription)",
                zh: "从钥匙串删除会话失败：\(error.localizedDescription)"
            )
        }
    }
}
