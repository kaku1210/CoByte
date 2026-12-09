import CryptoKit
import Foundation

/// Lock-screen quick-action decision submitted to `push.action.consume`.
public enum PushActionDecision: String, Codable, Equatable, Hashable, Sendable {
    case allow
    case deny
}

/// Errors raised when validating or deduplicating a one-time lock-screen action token.
public enum PushActionTokenError: Swift.Error, Equatable, Sendable, CoByteLocalizableError {
    case invalidEventId
    case invalidActionToken
    case alreadyConsumed(eventId: String)

    public func errorDescription(in locale: ResolvedAppLocale) -> String {
        switch self {
        case .invalidEventId:
            return L10n.tr(
                "Invalid push notification event identifier.",
                zh: "无效的推送通知事件 ID。",
                locale: locale
            )
        case .invalidActionToken:
            return L10n.tr(
                "Invalid push notification action token.",
                zh: "无效的推送通知操作令牌。",
                locale: locale
            )
        case .alreadyConsumed(let eventId):
            return L10n.tr(
                "Push action for event \(eventId) has already been handled.",
                zh: "事件 \(eventId) 的推送操作已处理过。",
                locale: locale
            )
        }
    }
}

/// Client-side single-use guard for lock-screen notification quick actions (`push.action.consume`).
/// Stores only SHA-256 digests so raw action tokens are never retained after consumption.
public actor ActionTokenStore {
    private let maxEntries: Int
    private var consumedDigests: Set<String> = []
    private var insertionOrder: [String] = []

    public init(maxEntries: Int = 512) {
        self.maxEntries = max(16, maxEntries)
    }

    /// Validates `eventId`/`actionToken`, ensures single-use locally, and builds `push.action.consume` RPC params.
    public func prepareConsumeParams(
        eventId: String,
        actionToken: String,
        decision: PushActionDecision,
        text: String? = nil
    ) throws -> [String: RelayJSONValue] {
        let trimmedEvent = eventId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedEvent.isEmpty, trimmedEvent.count <= 128 else {
            throw PushActionTokenError.invalidEventId
        }
        let trimmedToken = actionToken.trimmingCharacters(in: .whitespacesAndNewlines)
        guard APNsPayloadDecryptor.isValidActionTokenFormat(trimmedToken) else {
            throw PushActionTokenError.invalidActionToken
        }

        let digest = Self.digest(eventId: trimmedEvent, actionToken: trimmedToken)
        if consumedDigests.contains(digest) {
            throw PushActionTokenError.alreadyConsumed(eventId: trimmedEvent)
        }
        recordConsumed(digest)

        var params: [String: RelayJSONValue] = [
            "eventId": .string(trimmedEvent),
            "actionToken": .string(trimmedToken),
            "decision": .string(decision.rawValue),
        ]
        if let text, !text.isEmpty {
            params["text"] = .string(text)
        }
        return params
    }

    public func hasConsumed(eventId: String, actionToken: String) -> Bool {
        let digest = Self.digest(
            eventId: eventId.trimmingCharacters(in: .whitespacesAndNewlines),
            actionToken: actionToken.trimmingCharacters(in: .whitespacesAndNewlines)
        )
        return consumedDigests.contains(digest)
    }

    public func clear() {
        consumedDigests.removeAll()
        insertionOrder.removeAll()
    }

    private func recordConsumed(_ digest: String) {
        if insertionOrder.count >= maxEntries, let oldest = insertionOrder.first {
            insertionOrder.removeFirst()
            consumedDigests.remove(oldest)
        }
        consumedDigests.insert(digest)
        insertionOrder.append(digest)
    }

    private static func digest(eventId: String, actionToken: String) -> String {
        let input = Data("\(eventId):\(actionToken)".utf8)
        return Data(SHA256.hash(data: input)).base64URLEncodedString()
    }
}

public extension RelayClientConnector {
    /// Consumes a one-time lock-screen push action token over E2EE (`push.action.consume`).
    func consumePushAction(
        eventId: String,
        actionToken: String,
        decision: PushActionDecision,
        text: String? = nil,
        store: ActionTokenStore? = nil
    ) async throws -> Data {
        let params: [String: RelayJSONValue]
        if let store {
            params = try await store.prepareConsumeParams(
                eventId: eventId,
                actionToken: actionToken,
                decision: decision,
                text: text
            )
        } else {
            let transientStore = ActionTokenStore(maxEntries: 16)
            params = try await transientStore.prepareConsumeParams(
                eventId: eventId,
                actionToken: actionToken,
                decision: decision,
                text: text
            )
        }
        return try await sendRequest(op: "push.action.consume", params: params)
    }
}
