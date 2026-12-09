import CryptoKit
import Foundation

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

    public init(
        eventType: APNsPushEventType,
        threadId: String? = nil,
        projectId: String? = nil,
        requestId: String? = nil,
        summary: String? = nil
    ) {
        self.eventType = eventType
        self.threadId = threadId
        self.projectId = projectId
        self.requestId = requestId
        self.summary = summary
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

    public init(
        title: String,
        body: String,
        eventId: String,
        eventType: String,
        detail: APNsPushDetail?,
        actionToken: String?,
        didDecrypt: Bool
    ) {
        self.title = title
        self.body = body
        self.eventId = eventId
        self.eventType = eventType
        self.detail = detail
        self.actionToken = actionToken
        self.didDecrypt = didDecrypt
    }
}

/// E2EE payload decryptor for Apple APNs `c.d` ciphertexts (`cobyte.push.v1`),
/// byte-for-byte compatible with `sealPushDetail` / `openPushDetail` in `plugins/plugin-remote-gateway/src/apns.ts`.
public enum APNsPayloadDecryptor {
    public static let cipherVersion = "cobyte.push.v1"

    public enum Error: Swift.Error, Equatable, Sendable {
        case unsupportedVersion(Int)
        case invalidBase64URL
        case ciphertextTooShort
        case invalidPayloadJSON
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

    /// Fail-safe NSE notification processor: decrypts `c.d` when a valid paired session is present,
    /// and preserves the redacted `aps.alert` title/body without leaking errors if decryption fails.
    public static func processNotification(
        payload: APNsWirePayload,
        session: RemoteSession?
    ) -> DecryptedPushNotification {
        AppLanguagePreferences.shared.refreshResolvedLocale()
        let rawTitle = payload.aps.alert.title
        let rawBody = payload.aps.alert.body
        let redactedTitle = rawTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? (APNsPushEventType(rawValue: payload.c.eventType)?.localizedFallbackTitle ?? "CoByte")
            : rawTitle
        let redactedBody = rawBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? L10n.tr("Open CoByte to view details.", zh: "打开 CoByte 查看详情。")
            : rawBody

        guard
            let session,
            payload.c.v == 1,
            let detail = try? decryptDetail(
                ciphertextBase64URL: payload.c.d,
                using: session.readKey,
                deviceId: session.deviceId,
                eventId: payload.c.eventId
            )
        else {
            return DecryptedPushNotification(
                title: redactedTitle,
                body: redactedBody,
                eventId: payload.c.eventId,
                eventType: payload.c.eventType,
                detail: nil,
                actionToken: payload.c.actionToken,
                didDecrypt: false
            )
        }

        let resolvedBody: String
        if let summary = detail.summary?.trimmingCharacters(in: .whitespacesAndNewlines),
           !summary.isEmpty
        {
            resolvedBody = summary
        } else {
            resolvedBody = redactedBody
        }

        return DecryptedPushNotification(
            title: redactedTitle,
            body: resolvedBody,
            eventId: payload.c.eventId,
            eventType: detail.eventType.rawValue,
            detail: detail,
            actionToken: payload.c.actionToken,
            didDecrypt: true
        )
    }

    /// Fail-safe multi-host NSE notification processor: attempts decryption across candidate sessions
    /// in priority order and falls back to the redacted alert when none match.
    public static func processNotification(
        payload: APNsWirePayload,
        sessions: [RemoteSession]
    ) -> DecryptedPushNotification {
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
        let resolvedFallbackTitle = (fallbackTitle?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? fallbackTitle!
            : "CoByte"
        let resolvedFallbackBody = (fallbackBody?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? fallbackBody!
            : L10n.tr("New notification", zh: "新通知")

        guard let payload = decodeWirePayload(from: userInfo) else {
            return DecryptedPushNotification(
                title: resolvedFallbackTitle,
                body: resolvedFallbackBody,
                eventId: "",
                eventType: "unknown",
                detail: nil,
                actionToken: nil,
                didDecrypt: false
            )
        }

        var candidates: [RemoteSession] = []
        var seenDeviceIds: Set<String> = []
        func appendIfUnique(_ session: RemoteSession?) {
            guard let session, seenDeviceIds.insert(session.deviceId).inserted else { return }
            candidates.append(session)
        }

        if let hostId = payload.c.hostId, !hostId.isEmpty {
            appendIfUnique(try? keychain.loadSession(forHostId: hostId))
        }
        if let deviceId = payload.c.deviceId, !deviceId.isEmpty {
            appendIfUnique(try? keychain.loadSession(forDeviceId: deviceId))
        }
        appendIfUnique(try? keychain.loadCurrentSession())
        if let allSessions = try? keychain.loadAllSessions() {
            for session in allSessions {
                appendIfUnique(session)
            }
        }
        return processNotification(payload: payload, sessions: candidates)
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
        let resolvedFallbackTitle = (fallbackTitle?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? fallbackTitle!
            : "CoByte"
        let resolvedFallbackBody = (fallbackBody?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? fallbackBody!
            : L10n.tr("New notification", zh: "新通知")

        guard let payload = decodeWirePayload(from: userInfo) else {
            return DecryptedPushNotification(
                title: resolvedFallbackTitle,
                body: resolvedFallbackBody,
                eventId: "",
                eventType: "unknown",
                detail: nil,
                actionToken: nil,
                didDecrypt: false
            )
        }
        return processNotification(payload: payload, session: session)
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
