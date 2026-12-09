import CryptoKit
import Foundation
#if canImport(UserNotifications)
import UserNotifications
#endif

/// Notification event categories emitted by the PC host direct APNs sender (`plugins/plugin-remote-gateway/src/apns.ts`).
public enum APNsPushEventType: String, Codable, Equatable, Hashable, Sendable {
    case approvalRequest = "approval_request"
    case taskCompleted = "task_completed"
    case taskFailed = "task_failed"
    case questionPending = "question_pending"
    case sessionMessage = "session_message"

    public var localizedFallbackTitle: String {
        switch self {
        case .approvalRequest:
            return L10n.tr("Approval Required", zh: "需要审批")
        case .taskCompleted:
            return L10n.tr("Task Finished", zh: "任务已完成")
        case .taskFailed:
            return L10n.tr("Task Failed", zh: "任务执行失败")
        case .questionPending:
            return L10n.tr("Question Pending", zh: "有待回答的问题")
        case .sessionMessage:
            return L10n.tr("New Message", zh: "新消息")
        }
    }
}

/// Sensitive notification details decrypted exclusively on the paired iOS device (`c.d`).
public struct APNsPushDetail: Codable, Equatable, Sendable {
    public let eventType: APNsPushEventType
    public let threadId: String?
    public let projectId: String?
    public let requestId: String?
    public let summary: String?
    public let actionToken: String?

    public init(
        eventType: APNsPushEventType,
        threadId: String? = nil,
        projectId: String? = nil,
        requestId: String? = nil,
        summary: String? = nil,
        actionToken: String? = nil
    ) {
        self.eventType = eventType
        self.threadId = threadId
        self.projectId = projectId
        self.requestId = requestId
        self.summary = summary
        self.actionToken = actionToken
    }
}

/// Redacted plaintext alert displayed when NSE decryption cannot run or fails.
public struct APNsWireAlert: Codable, Equatable, Sendable {
    public let title: String
    public let body: String

    public init(title: String, body: String) {
        self.title = title
        self.body = body
    }
}

/// Standard Apple `aps` dictionary fields used by CoByte notifications.
public struct APNsWireAPS: Codable, Equatable, Sendable {
    public let alert: APNsWireAlert
    public let mutableContent: Int?
    public let sound: String?
    public let category: String?

    enum CodingKeys: String, CodingKey {
        case alert
        case mutableContent = "mutable-content"
        case sound
        case category
    }

    public init(
        alert: APNsWireAlert,
        mutableContent: Int? = 1,
        sound: String? = "default",
        category: String? = nil
    ) {
        self.alert = alert
        self.mutableContent = mutableContent
        self.sound = sound
        self.category = category
    }
}

/// CoByte custom APNs `c` envelope holding the AES-256-GCM encrypted detail (`d`) and optional action token.
public struct APNsWireCustomPayload: Codable, Equatable, Sendable {
    public let v: Int
    public let eventId: String
    public let eventType: String
    public let d: String
    public let actionToken: String?
    public let hostId: String?
    public let deviceId: String?

    public init(
        v: Int = 1,
        eventId: String,
        eventType: String,
        d: String,
        actionToken: String? = nil,
        hostId: String? = nil,
        deviceId: String? = nil
    ) {
        self.v = v
        self.eventId = eventId
        self.eventType = eventType
        self.d = d
        self.actionToken = actionToken
        self.hostId = hostId
        self.deviceId = deviceId
    }
}

/// Full wire payload sent by PC host to Apple APNs HTTP/2 API.
public struct APNsWirePayload: Codable, Equatable, Sendable {
    public let aps: APNsWireAPS
    public let c: APNsWireCustomPayload

    public init(aps: APNsWireAPS, c: APNsWireCustomPayload) {
        self.aps = aps
        self.c = c
    }
}

/// Result produced by the Notification Service Extension (NSE) decryptor.
/// On decryption failure, `didDecrypt` is `false` and `title`/`body` preserve the original redacted alert.
public struct DecryptedPushNotification: Equatable, Sendable {
    public let title: String
    public let body: String
    public let eventId: String
    public let eventType: String
    public let detail: APNsPushDetail?
    public let actionToken: String?
    public let didDecrypt: Bool
    public let matchedHostId: String?
    public let matchedDeviceId: String?

    public init(
        title: String,
        body: String,
        eventId: String,
        eventType: String,
        detail: APNsPushDetail?,
        actionToken: String?,
        didDecrypt: Bool,
        matchedHostId: String? = nil,
        matchedDeviceId: String? = nil
    ) {
        self.title = title
        self.body = body
        self.eventId = eventId
        self.eventType = eventType
        self.detail = detail
        self.actionToken = actionToken
        self.didDecrypt = didDecrypt
        self.matchedHostId = matchedHostId
        self.matchedDeviceId = matchedDeviceId
    }
}

/// E2EE payload decryptor for Apple APNs `c.d` ciphertexts (`cobyte.push.v1`),
/// byte-for-byte compatible with `sealPushDetail` / `openPushDetail` in `plugins/plugin-remote-gateway/src/apns.ts`.
public enum APNsPayloadDecryptor {
    public static let cipherVersion = "cobyte.push.v1"

    public enum Error: Swift.Error, Equatable, Sendable, CoByteLocalizableError {
        case unsupportedVersion(Int)
        case invalidBase64URL
        case ciphertextTooShort
        case invalidPayloadJSON

        public func errorDescription(in locale: ResolvedAppLocale) -> String {
            switch self {
            case .unsupportedVersion(let version):
                return L10n.tr(
                    "Unsupported push payload version (\(version)).",
                    zh: "不支持的推送负载版本（\(version)）。",
                    locale: locale
                )
            case .invalidBase64URL:
                return L10n.tr(
                    "Push payload ciphertext is not valid base64url.",
                    zh: "推送负载密文不是有效的 base64url。",
                    locale: locale
                )
            case .ciphertextTooShort:
                return L10n.tr(
                    "Push payload ciphertext is too short.",
                    zh: "推送负载密文长度不足。",
                    locale: locale
                )
            case .invalidPayloadJSON:
                return L10n.tr(
                    "Decrypted push payload is not valid JSON.",
                    zh: "解密后的推送负载不是有效的 JSON。",
                    locale: locale
                )
            }
        }
    }

    /// Canonical UTF-8 JSON AAD matching `JSON.stringify(["cobyte.push.v1", deviceId, eventId])`.
    public static func associatedData(deviceId: String, eventId: String) -> Data {
        CanonicalJSON.encodeArray([
            .string(cipherVersion),
            .string(deviceId),
            .string(eventId),
        ])
    }

    /// Encrypts an `APNsPushDetail` into `base64url(iv(12B) || ciphertext || tag(16B))`.
    public static func encryptDetail(
        _ detail: APNsPushDetail,
        using toClientKey: SymmetricKey,
        deviceId: String,
        eventId: String,
        nonce: Nonce? = nil
    ) throws -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let plaintext = try encoder.encode(detail)
        let aad = associatedData(deviceId: deviceId, eventId: eventId)
        let combined = try Envelope.encrypt(
            plaintext,
            using: toClientKey,
            nonce: nonce,
            authenticating: aad
        )
        return combined.base64URLEncodedString()
    }

    /// Decrypts a `c.d` base64url ciphertext using the paired session's `toClient` (`readKey`) AES-256-GCM key.
    public static func decryptDetail(
        ciphertextBase64URL: String,
        using toClientKey: SymmetricKey,
        deviceId: String,
        eventId: String
    ) throws -> APNsPushDetail {
        guard let combined = Data(base64URLEncoded: ciphertextBase64URL) else {
            throw Error.invalidBase64URL
        }
        guard combined.count > Envelope.nonceByteCount + Envelope.tagByteCount else {
            throw Error.ciphertextTooShort
        }
        let aad = associatedData(deviceId: deviceId, eventId: eventId)
        let plaintext = try Envelope.decrypt(combined, using: toClientKey, authenticating: aad)
        do {
            return try JSONDecoder().decode(APNsPushDetail.self, from: plaintext)
        } catch {
            throw Error.invalidPayloadJSON
        }
    }

    /// Validates that a push action token is 8...128 ASCII base64url characters (`[A-Za-z0-9_-]`).
    public static func isValidActionTokenFormat(_ raw: String) -> Bool {
        let utf8 = raw.utf8
        guard utf8.count >= 8 && utf8.count <= 128 else {
            return false
        }
        for byte in utf8 {
            let isUpper = byte >= 65 && byte <= 90
            let isLower = byte >= 97 && byte <= 122
            let isDigit = byte >= 48 && byte <= 57
            let isDashOrUnderscore = byte == 45 || byte == 95
            if !(isUpper || isLower || isDigit || isDashOrUnderscore) {
                return false
            }
        }
        return true
    }

    private static func constantTimeEquals(_ lhs: String, _ rhs: String) -> Bool {
        let lhsBytes = Array(lhs.utf8)
        let rhsBytes = Array(rhs.utf8)
        guard lhsBytes.count == rhsBytes.count else {
            return false
        }
        var diff: UInt8 = 0
        for index in 0..<lhsBytes.count {
            diff |= lhsBytes[index] ^ rhsBytes[index]
        }
        return diff == 0
    }

    /// Fail-safe NSE notification processor: decrypts `c.d` when a valid paired session is present,
    /// and returns a sanitized localized fallback alert without leaking errors or action tokens if decryption fails.
    public static func processNotification(
        payload: APNsWirePayload,
        session: RemoteSession?,
        hostId: String? = nil
    ) -> DecryptedPushNotification {
        AppLanguagePreferences.shared.refreshResolvedLocale()
        let parsedEventType = APNsPushEventType(rawValue: payload.c.eventType)
        let rawTitle = payload.aps.alert.title
        let rawBody = payload.aps.alert.body

        func makeFailureResult() -> DecryptedPushNotification {
            let fallback = resolveFailureAlert(
                rawTitle: rawTitle,
                rawBody: rawBody,
                eventType: parsedEventType
            )
            return DecryptedPushNotification(
                title: fallback.title,
                body: fallback.body,
                eventId: payload.c.eventId,
                eventType: payload.c.eventType,
                detail: nil,
                actionToken: nil,
                didDecrypt: false,
                matchedHostId: nil,
                matchedDeviceId: nil
            )
        }

        guard
            let session,
            payload.c.v == 1,
            let detail = try? decryptDetail(
                ciphertextBase64URL: payload.c.d,
                using: session.readKey,
                deviceId: session.deviceId,
                eventId: payload.c.eventId
            ),
            payload.c.eventType == detail.eventType.rawValue
        else {
            return makeFailureResult()
        }

        let verifiedActionToken: String?
        if payload.c.actionToken == nil && detail.actionToken == nil {
            verifiedActionToken = nil
        } else {
            guard detail.eventType == .approvalRequest,
                  let requestId = detail.requestId?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !requestId.isEmpty,
                  let sealedToken = detail.actionToken?.trimmingCharacters(in: .whitespacesAndNewlines),
                  Self.isValidActionTokenFormat(sealedToken),
                  let outerToken = payload.c.actionToken?.trimmingCharacters(in: .whitespacesAndNewlines),
                  Self.isValidActionTokenFormat(outerToken),
                  Self.constantTimeEquals(outerToken, sealedToken)
            else {
                return makeFailureResult()
            }
            verifiedActionToken = sealedToken
        }

        let resolvedTitle = resolveDecryptedTitle(rawTitle: rawTitle, eventType: detail.eventType)
        let resolvedBody = resolveDecryptedBody(summary: detail.summary, rawBody: rawBody)
        let trimmedExplicitHostId = hostId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedPayloadHostId = payload.c.hostId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedHostId: String? =
            (trimmedExplicitHostId?.isEmpty == false)
                ? trimmedExplicitHostId
                : ((trimmedPayloadHostId?.isEmpty == false) ? trimmedPayloadHostId : nil)

        return DecryptedPushNotification(
            title: resolvedTitle,
            body: resolvedBody,
            eventId: payload.c.eventId,
            eventType: detail.eventType.rawValue,
            detail: detail,
            actionToken: verifiedActionToken,
            didDecrypt: true,
            matchedHostId: resolvedHostId,
            matchedDeviceId: session.deviceId
        )
    }

    /// Fail-safe multi-host NSE notification processor: attempts decryption across candidate sessions
    /// in priority order and falls back to the redacted alert when none match.
    public static func processNotification(
        payload: APNsWirePayload,
        sessions: [RemoteSession]
    ) -> DecryptedPushNotification {
        AppLanguagePreferences.shared.refreshResolvedLocale()
        for candidate in sessions {
            let result = processNotification(payload: payload, session: candidate)
            if result.didDecrypt {
                return result
            }
        }
        return processNotification(payload: payload, session: nil)
    }

    /// Parses an APNs `userInfo` dictionary and resolves the matching paired host session from
    /// the multi-host `SessionKeychain` vault (trying `hostId`, `deviceId`, active host, then all paired hosts).
    public static func processNotification(
        userInfo: [AnyHashable: Any],
        keychain: SessionKeychain,
        fallbackTitle: String? = nil,
        fallbackBody: String? = nil
    ) -> DecryptedPushNotification {
        AppLanguagePreferences.shared.refreshResolvedLocale()

        guard let payload = decodeWirePayload(from: userInfo) else {
            return malformedFallbackNotification(
                fallbackTitle: fallbackTitle,
                fallbackBody: fallbackBody
            )
        }

        var candidates: [(hostId: String?, session: RemoteSession)] = []
        var seenDeviceIds: Set<String> = []
        func appendIfUnique(hostId: String?, session: RemoteSession?) {
            guard let session, seenDeviceIds.insert(session.deviceId).inserted else { return }
            candidates.append((hostId: hostId, session: session))
        }
        func appendHostIfUnique(_ host: VaultHostRecord?) {
            guard let host else { return }
            appendIfUnique(hostId: host.hostId, session: host.session)
        }

        if let hostId = payload.c.hostId?.trimmingCharacters(in: .whitespacesAndNewlines), !hostId.isEmpty {
            if let host = try? keychain.loadHost(hostId: hostId) {
                appendHostIfUnique(host)
            } else {
                appendIfUnique(hostId: hostId, session: try? keychain.loadSession(forHostId: hostId))
            }
        }
        if let deviceId = payload.c.deviceId?.trimmingCharacters(in: .whitespacesAndNewlines), !deviceId.isEmpty {
            if let host = try? keychain.loadHost(forDeviceId: deviceId) {
                appendHostIfUnique(host)
            } else {
                appendIfUnique(hostId: nil, session: try? keychain.loadSession(forDeviceId: deviceId))
            }
        }
        appendHostIfUnique(try? keychain.loadActiveHost())
        if let allHosts = try? keychain.loadAllHosts() {
            for host in allHosts {
                appendHostIfUnique(host)
            }
        }
        appendIfUnique(hostId: nil, session: try? keychain.loadCurrentSession())
        if let allSessions = try? keychain.loadAllSessions() {
            for session in allSessions {
                appendIfUnique(hostId: nil, session: session)
            }
        }

        for candidate in candidates {
            let result = processNotification(
                payload: payload,
                session: candidate.session,
                hostId: candidate.hostId
            )
            if result.didDecrypt {
                return result
            }
        }
        return processNotification(payload: payload, session: nil)
    }

    /// Parses an APNs `userInfo` dictionary (e.g. from `UNNotificationRequest.content.userInfo`)
    /// and runs fail-safe decryption. Never throws or leaks internal diagnostics on malformed input.
    public static func processNotification(
        userInfo: [AnyHashable: Any],
        session: RemoteSession?,
        fallbackTitle: String? = nil,
        fallbackBody: String? = nil
    ) -> DecryptedPushNotification {
        AppLanguagePreferences.shared.refreshResolvedLocale()

        guard let payload = decodeWirePayload(from: userInfo) else {
            return malformedFallbackNotification(
                fallbackTitle: fallbackTitle,
                fallbackBody: fallbackBody
            )
        }
        return processNotification(payload: payload, session: session)
    }

    #if canImport(UserNotifications)
    /// Applies processed notification content to a `UNMutableNotificationContent`.
    /// Always updates `title` and `body` (including localized fallbacks when `didDecrypt == false`),
    /// while gating interactive categories and action tokens strictly on authenticated decryption.
    public static func apply(
        _ result: DecryptedPushNotification,
        to content: UNMutableNotificationContent
    ) {
        content.title = result.title
        content.body = result.body

        if result.didDecrypt {
            let resolvedEventType = result.detail?.eventType.rawValue ?? result.eventType
            let canAssignCategory = !resolvedEventType.isEmpty
                && resolvedEventType != "unknown"
                && (resolvedEventType != APNsPushEventType.approvalRequest.rawValue
                    || (result.actionToken?.isEmpty == false))
            content.categoryIdentifier = canAssignCategory ? resolvedEventType : ""
            var updatedUserInfo = content.userInfo
            if var custom = updatedUserInfo["c"] as? [AnyHashable: Any] {
                custom["eventId"] = result.eventId
                custom["eventType"] = resolvedEventType
                if let actionToken = result.actionToken, !actionToken.isEmpty {
                    custom["actionToken"] = actionToken
                } else {
                    custom.removeValue(forKey: "actionToken")
                }
                if let matchedDeviceId = result.matchedDeviceId, !matchedDeviceId.isEmpty {
                    custom["deviceId"] = matchedDeviceId
                }
                if let matchedHostId = result.matchedHostId, !matchedHostId.isEmpty {
                    custom["hostId"] = matchedHostId
                }
                updatedUserInfo["c"] = custom
                content.userInfo = updatedUserInfo
            }
        } else {
            // Strip interactive categories, action tokens, unverified host hints, and raw ciphertext when decryption fails.
            content.categoryIdentifier = ""
            var sanitizedUserInfo = content.userInfo
            if var custom = sanitizedUserInfo["c"] as? [AnyHashable: Any] {
                custom.removeValue(forKey: "actionToken")
                custom.removeValue(forKey: "d")
                custom.removeValue(forKey: "hostId")
                custom.removeValue(forKey: "deviceId")
                sanitizedUserInfo["c"] = custom
                content.userInfo = sanitizedUserInfo
            }
        }
    }
    #endif

    private static let explicitPlaceholderTitles: Set<String> = [
        "",
        "cobyte",
        "cobyte update",
        "cobyte notification",
    ]

    private static let genericWakeupTitles: Set<String> = [
        "",
        "cobyte",
        "cobyte update",
        "cobyte notification",
        "task finished",
        "task completed",
        "task failed",
        "approval required",
        "approval requested",
        "question pending",
        "new message",
        "new notification",
    ]

    private static let genericWakeupBodies: Set<String> = [
        "",
        "open cobyte to view details.",
        "open cobyte to view details",
        "new activity on your cobyte host.",
        "new activity on your cobyte host",
        "new notification",
        "notification",
        "task completed",
        "task finished",
        "task failed",
        "approval requested",
        "approval required",
        "question waiting for your reply",
        "question pending",
        "new message",
    ]

    private static func normalizedAlertText(_ raw: String) -> String {
        raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    private static func resolveFailureAlert(
        rawTitle: String,
        rawBody: String,
        eventType: APNsPushEventType?
    ) -> (title: String, body: String) {
        if L10n.isChinese {
            return (
                title: eventType?.localizedFallbackTitle ?? "CoByte 通知",
                body: "打开 CoByte 查看详情。"
            )
        }
        let normalizedTitle = normalizedAlertText(rawTitle)
        let title: String
        if explicitPlaceholderTitles.contains(normalizedTitle) {
            title = eventType?.localizedFallbackTitle ?? "CoByte"
        } else {
            title = rawTitle
        }
        let body = rawBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? "Open CoByte to view details."
            : rawBody
        return (title: title, body: body)
    }

    private static func resolveDecryptedTitle(
        rawTitle: String,
        eventType: APNsPushEventType
    ) -> String {
        let normalizedTitle = normalizedAlertText(rawTitle)
        if explicitPlaceholderTitles.contains(normalizedTitle) {
            return eventType.localizedFallbackTitle
        }
        if L10n.isChinese && genericWakeupTitles.contains(normalizedTitle) {
            return eventType.localizedFallbackTitle
        }
        return rawTitle
    }

    private static func resolveDecryptedBody(
        summary: String?,
        rawBody: String
    ) -> String {
        if let summary = summary?.trimmingCharacters(in: .whitespacesAndNewlines),
           !summary.isEmpty
        {
            return summary
        }
        let normalizedBody = normalizedAlertText(rawBody)
        if normalizedBody.isEmpty || (L10n.isChinese && genericWakeupBodies.contains(normalizedBody)) {
            return L10n.tr("Open CoByte to view details.", zh: "打开 CoByte 查看详情。")
        }
        return rawBody
    }

    private static func malformedFallbackNotification(
        fallbackTitle: String?,
        fallbackBody: String?
    ) -> DecryptedPushNotification {
        let resolvedTitle: String
        let resolvedBody: String
        if L10n.isChinese {
            resolvedTitle = "CoByte 通知"
            resolvedBody = "新通知"
        } else {
            resolvedTitle = (fallbackTitle?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
                ? fallbackTitle!
                : "CoByte"
            resolvedBody = (fallbackBody?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
                ? fallbackBody!
                : "New notification"
        }
        return DecryptedPushNotification(
            title: resolvedTitle,
            body: resolvedBody,
            eventId: "",
            eventType: "unknown",
            detail: nil,
            actionToken: nil,
            didDecrypt: false
        )
    }

    private static func decodeWirePayload(from userInfo: [AnyHashable: Any]) -> APNsWirePayload? {
        var jsonObject: [String: Any] = [:]
        for (key, value) in userInfo {
            if let stringKey = key as? String {
                jsonObject[stringKey] = value
            }
        }
        guard JSONSerialization.isValidJSONObject(jsonObject),
              let data = try? JSONSerialization.data(withJSONObject: jsonObject),
              let payload = try? JSONDecoder().decode(APNsWirePayload.self, from: data)
        else {
            return nil
        }
        return payload
    }
}
