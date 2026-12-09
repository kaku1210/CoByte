import Foundation

/// Cryptographically authenticated push notification bound to its matched paired host record.
public struct AuthenticatedPushAction: Equatable, Sendable {
    public let decrypted: DecryptedPushNotification
    public let host: VaultHostRecord

    public init(decrypted: DecryptedPushNotification, host: VaultHostRecord) {
        self.decrypted = decrypted
        self.host = host
    }
}

/// Plan computed for an incoming foreground push notification before posting internal UI events or presenting a banner.
public struct ForegroundPushHandlingPlan: Equatable, Sendable {
    public let postedUserInfo: [String: String]?
    public let shouldPresentBanner: Bool

    public init(postedUserInfo: [String: String]?, shouldPresentBanner: Bool) {
        self.postedUserInfo = postedUserInfo
        self.shouldPresentBanner = shouldPresentBanner
    }
}

/// Authenticated result produced when dispatching a lock-screen push notification quick action (`Allow` / `Deny`).
public struct PushQuickActionDispatchResult: Equatable, Sendable {
    public let hostId: String?
    public let deviceId: String
    public let eventId: String
    public let threadId: String?
    public let usedActiveConnector: Bool
    public let responseData: Data

    public init(
        hostId: String?,
        deviceId: String,
        eventId: String,
        threadId: String?,
        usedActiveConnector: Bool,
        responseData: Data
    ) {
        self.hostId = hostId
        self.deviceId = deviceId
        self.eventId = eventId
        self.threadId = threadId
        self.usedActiveConnector = usedActiveConnector
        self.responseData = responseData
    }
}

/// Routes lock-screen quick-approval actions strictly to the cryptographically matched paired host,
/// never forwarding one host's one-time `actionToken` to another active host's connector.
public enum PushNotificationActionRouter {
    public typealias TransportFactory = @Sendable () -> any RelayTransport

    /// Authenticates an incoming notification `userInfo` against `SessionKeychain` and resolves
    /// the exact paired `VaultHostRecord` whose E2EE session decrypted `c.d`.
    public static func resolveAuthenticatedHost(
        userInfo: [AnyHashable: Any],
        keychain: SessionKeychain
    ) -> AuthenticatedPushAction? {
        let decrypted = APNsPayloadDecryptor.processNotification(
            userInfo: userInfo,
            keychain: keychain
        )
        guard decrypted.didDecrypt,
              let matchedDeviceId = decrypted.matchedDeviceId?.trimmingCharacters(in: .whitespacesAndNewlines),
              !matchedDeviceId.isEmpty
        else {
            return nil
        }

        if let matchedHostId = decrypted.matchedHostId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !matchedHostId.isEmpty,
           let host = try? keychain.loadHost(hostId: matchedHostId),
           host.session.deviceId == matchedDeviceId
        {
            return AuthenticatedPushAction(decrypted: decrypted, host: host)
        }

        if let host = try? keychain.loadHost(forDeviceId: matchedDeviceId),
           host.session.deviceId == matchedDeviceId
        {
            return AuthenticatedPushAction(decrypted: decrypted, host: host)
        }

        return nil
    }

    /// Resolves foreground notification handling strictly after authenticated decryption and paired-host lookup.
    /// Unauthenticated notifications never emit an internal UI refresh event and never suppress active-thread banners.
    public static func resolveForegroundNotificationPlan(
        userInfo: [AnyHashable: Any],
        keychain: SessionKeychain,
        preferences: PushNotificationPreferences = .shared
    ) -> ForegroundPushHandlingPlan {
        guard let authenticated = resolveAuthenticatedHost(userInfo: userInfo, keychain: keychain) else {
            return ForegroundPushHandlingPlan(
                postedUserInfo: nil,
                shouldPresentBanner: preferences.isPushEnabled
            )
        }
        var posted: [String: String] = [
            "hostId": authenticated.host.hostId,
            "deviceId": authenticated.host.session.deviceId,
        ]
        let targetThreadId = authenticated.decrypted.detail?.threadId?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if let targetThreadId, !targetThreadId.isEmpty {
            posted["threadId"] = targetThreadId
        }
        let shouldPresentBanner = preferences.shouldPresentForegroundAlert(
            forThreadId: (targetThreadId?.isEmpty == false) ? targetThreadId : nil,
            hostId: authenticated.host.hostId,
            deviceId: authenticated.host.session.deviceId
        )
        return ForegroundPushHandlingPlan(
            postedUserInfo: posted,
            shouldPresentBanner: shouldPresentBanner
        )
    }

    /// Resolves tap-routing `userInfo` strictly after authenticated decryption and paired-host lookup.
    /// Returns `nil` when decryption fails or no paired host matches.
    public static func resolveNotificationTapUserInfo(
        userInfo: [AnyHashable: Any],
        keychain: SessionKeychain
    ) -> [String: String]? {
        guard let authenticated = resolveAuthenticatedHost(userInfo: userInfo, keychain: keychain) else {
            return nil
        }
        var posted: [String: String] = [
            "hostId": authenticated.host.hostId,
            "deviceId": authenticated.host.session.deviceId,
        ]
        let targetThreadId = authenticated.decrypted.detail?.threadId?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if let targetThreadId, !targetThreadId.isEmpty {
            posted["threadId"] = targetThreadId
        }
        return posted
    }

    /// Strict active-host matcher for internal push notification events.
    /// Returns `false` whenever both incoming `hostId` and `deviceId` are missing or empty.
    public static func notificationMatchesActiveHost(
        userInfo: [AnyHashable: Any]?,
        activeHostId: String?,
        activeDeviceId: String?
    ) -> Bool {
        guard let userInfo else { return false }
        let targetHostId = (userInfo["hostId"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let targetDeviceId = (userInfo["deviceId"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let hasHostId = targetHostId?.isEmpty == false
        let hasDeviceId = targetDeviceId?.isEmpty == false
        guard hasHostId || hasDeviceId else {
            return false
        }
        if let targetHostId, !targetHostId.isEmpty {
            let normalizedActiveHostId = activeHostId?.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let normalizedActiveHostId, !normalizedActiveHostId.isEmpty, normalizedActiveHostId == targetHostId else {
                return false
            }
        }
        if let targetDeviceId, !targetDeviceId.isEmpty {
            let normalizedActiveDeviceId = activeDeviceId?.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let normalizedActiveDeviceId, !normalizedActiveDeviceId.isEmpty, normalizedActiveDeviceId == targetDeviceId else {
                return false
            }
        }
        return true
    }

    /// Dispatches a lock-screen quick approval (`Allow` / `Deny`) strictly to the matched paired host.
    /// Returns `nil` without performing any network request if decryption fails, no paired host matches,
    /// or `eventId` / `actionToken` is missing.
    @discardableResult
    public static func dispatchLockScreenAction(
        userInfo: [AnyHashable: Any],
        decision: PushActionDecision,
        text: String? = nil,
        keychain: SessionKeychain,
        activeConnector: RelayClientConnector? = nil,
        activeHostId: String? = nil,
        actionStore: ActionTokenStore? = nil,
        transportFactory: TransportFactory = { URLSessionRelayTransport() }
    ) async throws -> PushQuickActionDispatchResult? {
        guard let authenticated = resolveAuthenticatedHost(userInfo: userInfo, keychain: keychain) else {
            return nil
        }
        return try await dispatchLockScreenAction(
            authenticated: authenticated,
            decision: decision,
            text: text,
            activeConnector: activeConnector,
            activeHostId: activeHostId,
            actionStore: actionStore,
            transportFactory: transportFactory
        )
    }

    /// Dispatches a pre-authenticated lock-screen quick approval strictly to its matched paired host.
    @discardableResult
    public static func dispatchLockScreenAction(
        authenticated: AuthenticatedPushAction,
        decision: PushActionDecision,
        text: String? = nil,
        activeConnector: RelayClientConnector? = nil,
        activeHostId: String? = nil,
        actionStore: ActionTokenStore? = nil,
        transportFactory: TransportFactory = { URLSessionRelayTransport() }
    ) async throws -> PushQuickActionDispatchResult? {
        let decrypted = authenticated.decrypted
        let matchedHost = authenticated.host
        guard decrypted.didDecrypt,
              decrypted.detail?.eventType == .approvalRequest
        else {
            return nil
        }
        let eventId = decrypted.eventId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !eventId.isEmpty,
              eventId.count <= 128,
              let actionToken = decrypted.actionToken?.trimmingCharacters(in: .whitespacesAndNewlines),
              APNsPayloadDecryptor.isValidActionTokenFormat(actionToken)
        else {
            return nil
        }
        if let actionStore, await actionStore.hasConsumed(eventId: eventId, actionToken: actionToken) {
            throw PushActionTokenError.alreadyConsumed(eventId: eventId)
        }

        let targetConnector: RelayClientConnector
        let usedActiveConnector: Bool

        if let activeConnector,
           let activeSession = await activeConnector.currentSession(),
           activeSession.deviceId == matchedHost.session.deviceId,
           activeConnector.configuration.baseURL == matchedHost.relayURL,
           activeConnector.configuration.routeToken == matchedHost.routeToken,
           activeHostId == nil || activeHostId == matchedHost.hostId
        {
            targetConnector = activeConnector
            usedActiveConnector = true
        } else {
            targetConnector = try RelayClientConnector(
                configuration: matchedHost.makeConfiguration(),
                session: matchedHost.session,
                transport: transportFactory()
            )
            usedActiveConnector = false
        }

        let responseData = try await targetConnector.consumePushAction(
            eventId: eventId,
            actionToken: actionToken,
            decision: decision,
            text: text,
            store: actionStore
        )

        return PushQuickActionDispatchResult(
            hostId: matchedHost.hostId,
            deviceId: matchedHost.session.deviceId,
            eventId: eventId,
            threadId: decrypted.detail?.threadId,
            usedActiveConnector: usedActiveConnector,
            responseData: responseData
        )
    }
}
