import Foundation

/// Errors raised by `RelayClientConnector` and its HTTP/SSE transport layer.
public enum RelayClientConnectorError: Swift.Error, Equatable, Sendable, CoByteLocalizableError {
    case invalidConfiguration(LocalizedText)
    case notPaired
    case invalidCommandId(String)
    case pairingRejected(LocalizedText)
    /// Transient HTTP 401 (for example relay route temporarily offline/draining); safe to retry with fresh PoP.
    case unauthorized
    /// Non-retryable HTTP 401 security rejection (for example `pop_nonce_expired`, `nonce_expired`, or `invalid_signature`).
    case popSecurityRejection(code: String, detail: LocalizedText?)
    case forbidden
    case conflict(LocalizedText)
    case rateLimited(retryAfterSeconds: TimeInterval?)
    case httpError(statusCode: Int, message: LocalizedText?)
    case malformedResponse(LocalizedText)
    case invalidReplyEnvelope
    case invalidStreamEvent(LocalizedText)
    case streamFrameTooLarge(limit: Int)
    case streamDisconnected(LocalizedText)
    case reconnectExhausted(attempts: Int, lastReason: LocalizedText)
    case outboxFull(limit: Int)
    case cancelled

    /// Maps known server-returned pairing/gateway error phrases into bilingual `LocalizedText`
    /// while preserving unknown dynamic server strings verbatim.
    public static func localizeServerDetail(_ raw: String) -> LocalizedText {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return LocalizedText("", zh: "")
        }
        let lower = trimmed.lowercased()
        switch lower {
        case "invalid or expired pairing code.", "invalid or expired pairing code":
            return LocalizedText(
                "Invalid or expired pairing code.",
                zh: "配对码无效或已过期。"
            )
        case "remote gateway paused during pairing; please retry.",
             "remote gateway paused during pairing; please retry":
            return LocalizedText(
                "Remote gateway paused during pairing; please retry.",
                zh: "配对期间远程网关已暂停，请重试。"
            )
        case "invalid bootstrap proof.", "invalid bootstrap proof":
            return LocalizedText(
                trimmed,
                zh: "无效的引导签名证明。"
            )
        case "host confirmation required.", "host confirmation required":
            return LocalizedText(
                "Host confirmation required.",
                zh: "需要主机端确认。"
            )
        case "pairing code is required.", "pairing code is required":
            return LocalizedText(
                "Pairing code is required.",
                zh: "需要提供配对码。"
            )
        case "pairing code already used.", "pairing code already used":
            return LocalizedText(
                "Pairing code already used.",
                zh: "配对码已被使用。"
            )
        case "pairing code expired.", "pairing code expired":
            return LocalizedText(
                "Pairing code expired.",
                zh: "配对码已过期。"
            )
        case "invalid device signature.", "invalid device signature":
            return LocalizedText(
                trimmed,
                zh: "设备签名无效。"
            )
        case "invalid proof.", "invalid proof":
            return LocalizedText(
                trimmed,
                zh: "设备证明无效。"
            )
        case "nonce expired.", "nonce expired":
            return LocalizedText(
                trimmed,
                zh: "一次性随机数已过期。"
            )
        case "nonce replayed.", "nonce replayed":
            return LocalizedText(
                trimmed,
                zh: "检测到重复使用的一次性随机数。"
            )
        default:
            if lower.hasPrefix("invalid bootstrap proof") {
                return LocalizedText(trimmed, zh: "无效的引导签名证明（\(trimmed)）。")
            }
            if lower.contains("invalid or expired pairing code") {
                return LocalizedText(trimmed, zh: "配对码无效或已过期。")
            }
            if lower.contains("remote gateway paused during pairing") {
                return LocalizedText(trimmed, zh: "配对期间远程网关已暂停，请重试。")
            }
            return LocalizedText(trimmed, zh: trimmed)
        }
    }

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

    public func errorDescription(in locale: ResolvedAppLocale) -> String {
        switch self {
        case .invalidConfiguration(let detail):
            return L10n.tr(
                "Invalid relay client configuration: \(detail.en)",
                zh: "中继客户端配置无效：\(detail.zh)",
                locale: locale
            )
        case .notPaired:
            return L10n.tr(
                "Relay client has no active paired session.",
                zh: "当前没有已配对的活动主机连接。",
                locale: locale
            )
        case .invalidCommandId(let commandId):
            return L10n.tr(
                "Invalid UUIDv4 commandId: \(commandId)",
                zh: "无效的 UUIDv4 命令 ID：\(commandId)",
                locale: locale
            )
        case .pairingRejected(let detail):
            return L10n.tr(
                "Relay pairing rejected: \(detail.en)",
                zh: "配对请求被拒绝：\(detail.zh)",
                locale: locale
            )
        case .unauthorized:
            return L10n.tr(
                "Relay route or session temporarily unauthorized (HTTP 401).",
                zh: "中继路由或会话暂时未授权（HTTP 401）。",
                locale: locale
            )
        case .popSecurityRejection(let code, let detail):
            if let detail, !detail.isEmpty {
                return L10n.tr(
                    "Relay rejected device proof (\(code)): \(detail.en)",
                    zh: "主机拒绝了设备签名证明（\(code)）：\(detail.zh)",
                    locale: locale
                )
            }
            return L10n.tr(
                "Relay rejected device proof (\(code), HTTP 401).",
                zh: "主机拒绝了设备签名证明（\(code)，HTTP 401）。",
                locale: locale
            )
        case .forbidden:
            return L10n.tr(
                "Relay denied access or required permission (HTTP 403).",
                zh: "主机拒绝访问或缺少所需权限（HTTP 403）。",
                locale: locale
            )
        case .conflict(let detail):
            return L10n.tr(
                "Relay conflict (HTTP 409): \(detail.en)",
                zh: "请求发生冲突（HTTP 409）：\(detail.zh)",
                locale: locale
            )
        case .rateLimited(let retryAfter):
            if let retryAfter {
                return L10n.tr(
                    "Relay rate-limited request (HTTP 429, retry after \(retryAfter)s).",
                    zh: "请求过于频繁（HTTP 429，请在 \(retryAfter) 秒后重试）。",
                    locale: locale
                )
            }
            return L10n.tr(
                "Relay rate-limited request (HTTP 429).",
                zh: "请求过于频繁，已被限流（HTTP 429）。",
                locale: locale
            )
        case .httpError(let statusCode, let message):
            if let message, !message.isEmpty {
                return L10n.tr(
                    "Relay returned HTTP \(statusCode): \(message.en)",
                    zh: "服务返回 HTTP \(statusCode)：\(message.zh)",
                    locale: locale
                )
            }
            return L10n.tr(
                "Relay returned HTTP \(statusCode).",
                zh: "服务返回 HTTP \(statusCode)。",
                locale: locale
            )
        case .malformedResponse(let detail):
            return L10n.tr(
                "Malformed relay response: \(detail.en)",
                zh: "服务端响应格式无效：\(detail.zh)",
                locale: locale
            )
        case .invalidReplyEnvelope:
            return L10n.tr(
                "Failed to decode or authenticate encrypted relay reply.",
                zh: "解密或验签服务端回复失败。",
                locale: locale
            )
        case .invalidStreamEvent(let detail):
            return L10n.tr(
                "Malformed SSE event payload: \(detail.en)",
                zh: "实时事件流数据格式无效：\(detail.zh)",
                locale: locale
            )
        case .streamFrameTooLarge(let limit):
            return L10n.tr(
                "SSE stream frame exceeded \(limit) bytes.",
                zh: "实时事件流数据帧超过 \(limit) 字节上限。",
                locale: locale
            )
        case .streamDisconnected(let detail):
            return L10n.tr(
                "SSE event stream disconnected: \(detail.en)",
                zh: "实时事件流已断开：\(detail.zh)",
                locale: locale
            )
        case .reconnectExhausted(let attempts, let lastReason):
            return L10n.tr(
                "SSE reconnect exhausted after \(attempts) attempts: \(lastReason.en)",
                zh: "尝试重连 \(attempts) 次后仍失败：\(lastReason.zh)",
                locale: locale
            )
        case .outboxFull(let limit):
            return L10n.tr(
                "In-memory command outbox reached its \(limit)-entry limit.",
                zh: "内存命令队列已达到 \(limit) 条上限。",
                locale: locale
            )
        case .cancelled:
            return L10n.tr(
                "Relay operation was cancelled.",
                zh: "操作已取消。",
                locale: locale
            )
        }
    }
}
