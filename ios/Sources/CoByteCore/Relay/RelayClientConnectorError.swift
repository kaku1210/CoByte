import Foundation

/// Errors raised by `RelayClientConnector` and its HTTP/SSE transport layer.
public enum RelayClientConnectorError: Swift.Error, Equatable, Sendable, LocalizedError {
    case invalidConfiguration(String)
    case notPaired
    case invalidCommandId(String)
    case pairingRejected(String)
    /// Transient HTTP 401 (for example relay route temporarily offline/draining); safe to retry with fresh PoP.
    case unauthorized
    /// Non-retryable HTTP 401 security rejection (for example `pop_nonce_expired`, `nonce_expired`, or `invalid_signature`).
    case popSecurityRejection(code: String, detail: String?)
    case forbidden
    case conflict(String)
    case rateLimited(retryAfterSeconds: TimeInterval?)
    case httpError(statusCode: Int, message: String?)
    case malformedResponse(String)
    case invalidReplyEnvelope
    case invalidStreamEvent(String)
    case streamFrameTooLarge(limit: Int)
    case streamDisconnected(String)
    case reconnectExhausted(attempts: Int, lastReason: String)
    case outboxFull(limit: Int)
    case cancelled

    /// Indicates whether the failure is transient and safe to retry with backoff.
    public var isRetryable: Bool {
        switch self {
        case .unauthorized, .rateLimited, .streamDisconnected:
            return true
        case .httpError(let statusCode, _):
            return statusCode == 408 || statusCode == 429 || statusCode >= 500
        case .invalidConfiguration,
             .notPaired,
             .invalidCommandId,
             .pairingRejected,
             .popSecurityRejection,
             .forbidden,
             .conflict,
             .malformedResponse,
             .invalidReplyEnvelope,
             .invalidStreamEvent,
             .streamFrameTooLarge,
             .reconnectExhausted,
             .outboxFull,
             .cancelled:
            return false
        }
    }

    public var errorDescription: String? {
        switch self {
        case .invalidConfiguration(let detail):
            return "Invalid relay client configuration: \(detail)"
        case .notPaired:
            return "Relay client has no active paired session."
        case .invalidCommandId(let commandId):
            return "Invalid UUIDv4 commandId: \(commandId)"
        case .pairingRejected(let detail):
            return "Relay pairing rejected: \(detail)"
        case .unauthorized:
            return "Relay route or session temporarily unauthorized (HTTP 401)."
        case .popSecurityRejection(let code, let detail):
            if let detail, !detail.isEmpty {
                return "Relay rejected device proof (\(code)): \(detail)"
            }
            return "Relay rejected device proof (\(code), HTTP 401)."
        case .forbidden:
            return "Relay denied access or required permission (HTTP 403)."
        case .conflict(let detail):
            return "Relay conflict (HTTP 409): \(detail)"
        case .rateLimited(let retryAfter):
            if let retryAfter {
                return "Relay rate-limited request (HTTP 429, retry after \(retryAfter)s)."
            }
            return "Relay rate-limited request (HTTP 429)."
        case .httpError(let statusCode, let message):
            if let message, !message.isEmpty {
                return "Relay returned HTTP \(statusCode): \(message)"
            }
            return "Relay returned HTTP \(statusCode)."
        case .malformedResponse(let detail):
            return "Malformed relay response: \(detail)"
        case .invalidReplyEnvelope:
            return "Failed to decode or authenticate encrypted relay reply."
        case .invalidStreamEvent(let detail):
            return "Malformed SSE event payload: \(detail)"
        case .streamFrameTooLarge(let limit):
            return "SSE stream frame exceeded \(limit) bytes."
        case .streamDisconnected(let detail):
            return "SSE event stream disconnected: \(detail)"
        case .reconnectExhausted(let attempts, let lastReason):
            return "SSE reconnect exhausted after \(attempts) attempts: \(lastReason)"
        case .outboxFull(let limit):
            return "In-memory command outbox reached its \(limit)-entry limit."
        case .cancelled:
            return "Relay operation was cancelled."
        }
    }
}
