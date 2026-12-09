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
            return L10n.tr(
                "Invalid relay client configuration: \(detail)",
                zh: "中继客户端配置无效：\(detail)"
            )
        case .notPaired:
            return L10n.tr(
                "Relay client has no active paired session.",
                zh: "当前没有已配对的活动主机连接。"
            )
        case .invalidCommandId(let commandId):
            return L10n.tr(
                "Invalid UUIDv4 commandId: \(commandId)",
                zh: "无效的 UUIDv4 命令 ID：\(commandId)"
            )
        case .pairingRejected(let detail):
            return L10n.tr(
                "Relay pairing rejected: \(detail)",
                zh: "配对请求被拒绝：\(detail)"
            )
        case .unauthorized:
            return L10n.tr(
                "Relay route or session temporarily unauthorized (HTTP 401).",
                zh: "中继路由或会话暂时未授权（HTTP 401）。"
            )
        case .popSecurityRejection(let code, let detail):
            if let detail, !detail.isEmpty {
                return L10n.tr(
                    "Relay rejected device proof (\(code)): \(detail)",
                    zh: "主机拒绝了设备签名证明（\(code)）：\(detail)"
                )
            }
            return L10n.tr(
                "Relay rejected device proof (\(code), HTTP 401).",
                zh: "主机拒绝了设备签名证明（\(code)，HTTP 401）。"
            )
        case .forbidden:
            return L10n.tr(
                "Relay denied access or required permission (HTTP 403).",
                zh: "主机拒绝访问或缺少所需权限（HTTP 403）。"
            )
        case .conflict(let detail):
            return L10n.tr(
                "Relay conflict (HTTP 409): \(detail)",
                zh: "请求发生冲突（HTTP 409）：\(detail)"
            )
        case .rateLimited(let retryAfter):
            if let retryAfter {
                return L10n.tr(
                    "Relay rate-limited request (HTTP 429, retry after \(retryAfter)s).",
                    zh: "请求过于频繁（HTTP 429，请在 \(retryAfter) 秒后重试）。"
                )
            }
            return L10n.tr(
                "Relay rate-limited request (HTTP 429).",
                zh: "请求过于频繁，已被限流（HTTP 429）。"
            )
        case .httpError(let statusCode, let message):
            if let message, !message.isEmpty {
                return L10n.tr(
                    "Relay returned HTTP \(statusCode): \(message)",
                    zh: "服务返回 HTTP \(statusCode)：\(message)"
                )
            }
            return L10n.tr(
                "Relay returned HTTP \(statusCode).",
                zh: "服务返回 HTTP \(statusCode)。"
            )
        case .malformedResponse(let detail):
            return L10n.tr(
                "Malformed relay response: \(detail)",
                zh: "服务端响应格式无效：\(detail)"
            )
        case .invalidReplyEnvelope:
            return L10n.tr(
                "Failed to decode or authenticate encrypted relay reply.",
                zh: "解密或验签服务端回复失败。"
            )
        case .invalidStreamEvent(let detail):
            return L10n.tr(
                "Malformed SSE event payload: \(detail)",
                zh: "实时事件流数据格式无效：\(detail)"
            )
        case .streamFrameTooLarge(let limit):
            return L10n.tr(
                "SSE stream frame exceeded \(limit) bytes.",
                zh: "实时事件流数据帧超过 \(limit) 字节上限。"
            )
        case .streamDisconnected(let detail):
            return L10n.tr(
                "SSE event stream disconnected: \(detail)",
                zh: "实时事件流已断开：\(detail)"
            )
        case .reconnectExhausted(let attempts, let lastReason):
            return L10n.tr(
                "SSE reconnect exhausted after \(attempts) attempts: \(lastReason)",
                zh: "尝试重连 \(attempts) 次后仍失败：\(lastReason)"
            )
        case .outboxFull(let limit):
            return L10n.tr(
                "In-memory command outbox reached its \(limit)-entry limit.",
                zh: "内存命令队列已达到 \(limit) 条上限。"
            )
        case .cancelled:
            return L10n.tr(
                "Relay operation was cancelled.",
                zh: "操作已取消。"
            )
        }
    }
}
