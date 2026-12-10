import CryptoKit
import Foundation

/// Wire encoding preference for authenticated `/v1/remote/*` requests.
public enum RelayTransportMode: String, Equatable, Sendable {
    case json
    case binary
}

/// Exponential backoff with jitter policy used for SSE reconnects and transient retries.
public struct RelayReconnectPolicy: Equatable, Sendable {
    public let initialDelay: TimeInterval
    public let maxDelay: TimeInterval
    public let multiplier: Double
    public let jitterFactor: Double
    public let maxAttempts: Int?

    public init(
        initialDelay: TimeInterval = 0.5,
        maxDelay: TimeInterval = 30.0,
        multiplier: Double = 2.0,
        jitterFactor: Double = 0.2,
        maxAttempts: Int? = nil
    ) {
        self.initialDelay = initialDelay
        self.maxDelay = maxDelay
        self.multiplier = multiplier
        self.jitterFactor = jitterFactor
        self.maxAttempts = maxAttempts
    }

    /// Computes jittered exponential backoff for a zero-based retry attempt.
    public func delay(forAttempt attempt: Int, randomUnit: Double) -> TimeInterval {
        let clampedAttempt = max(0, attempt)
        let scaled = initialDelay * pow(multiplier, Double(clampedAttempt))
        let baseDelay = min(maxDelay, scaled.isFinite ? scaled : maxDelay)
        let unit = min(1.0, max(0.0, randomUnit))
        guard jitterFactor > 0 else {
            return max(0.0, baseDelay)
        }
        let span = baseDelay * jitterFactor
        let lower = max(0.0, baseDelay - span)
        let upper = min(maxDelay, baseDelay + span)
        return lower + (upper - lower) * unit
    }

    public func validate() throws {
        guard initialDelay >= 0, initialDelay.isFinite else {
            throw RelayClientConnectorError.invalidConfiguration(
                LocalizedText("initialDelay must be finite and >= 0.", zh: "initialDelay 必须为有限数值且 >= 0。")
            )
        }
        guard maxDelay >= initialDelay, maxDelay.isFinite else {
            throw RelayClientConnectorError.invalidConfiguration(
                LocalizedText("maxDelay must be finite and >= initialDelay.", zh: "maxDelay 必须为有限数值且 >= initialDelay。")
            )
        }
        guard multiplier >= 1.0, multiplier.isFinite else {
            throw RelayClientConnectorError.invalidConfiguration(
                LocalizedText("multiplier must be finite and >= 1.0.", zh: "multiplier 必须为有限数值且 >= 1.0。")
            )
        }
        guard jitterFactor >= 0.0, jitterFactor <= 1.0, jitterFactor.isFinite else {
            throw RelayClientConnectorError.invalidConfiguration(
                LocalizedText("jitterFactor must be within 0...1.", zh: "jitterFactor 必须在 0...1 范围内。")
            )
        }
        if let maxAttempts, maxAttempts < 0 {
            throw RelayClientConnectorError.invalidConfiguration(
                LocalizedText("maxAttempts must be >= 0 when specified.", zh: "指定 maxAttempts 时必须 >= 0。")
            )
        }
    }
}

/// Connection configuration for `RelayClientConnector`.
public struct RelayClientConfiguration: Equatable, Sendable {
    public static let pairPath = "/v1/remote/pair"
    public static let exchangePath = "/v1/remote/exchange"
    public static let eventsPath = "/v1/remote/events"
    public static let maxRouteTokenByteCount = 256
    public static let maxDeviceTokenByteCount = 96
    public static let defaultMaxEventBufferSize = 256
    public static let defaultMaxOutboxEntries = 100

    public let baseURL: URL
    public let routeToken: String
    public let deviceToken: String?
    public let requestTimeout: TimeInterval
    public let streamConnectTimeout: TimeInterval
    public let streamIdleTimeout: TimeInterval
    public let preferBinaryTransport: Bool
    public let reconnectPolicy: RelayReconnectPolicy
    public let maxRequestRetries: Int
    public let maxEventBufferSize: Int
    public let maxOutboxEntries: Int
    /// Permits cleartext `http://` ONLY for private RFC1918 / Tailscale CGNAT / ULA / loopback hosts
    /// that have been explicitly validated as private LAN/direct endpoints. Public `http://` remains forbidden.
    public let allowVerifiedPrivateLanHTTP: Bool

    public init(
        baseURL: URL,
        routeToken: String = "",
        deviceToken: String? = nil,
        requestTimeout: TimeInterval = 12.0,
        streamConnectTimeout: TimeInterval = 15.0,
        streamIdleTimeout: TimeInterval = 25.0,
        preferBinaryTransport: Bool = true,
        reconnectPolicy: RelayReconnectPolicy = RelayReconnectPolicy(),
        maxRequestRetries: Int = 2,
        maxEventBufferSize: Int = defaultMaxEventBufferSize,
        maxOutboxEntries: Int = defaultMaxOutboxEntries,
        allowVerifiedPrivateLanHTTP: Bool = false
    ) {
        self.baseURL = baseURL
        self.routeToken = routeToken
        self.deviceToken = deviceToken
        self.requestTimeout = requestTimeout
        self.streamConnectTimeout = streamConnectTimeout
        self.streamIdleTimeout = streamIdleTimeout
        self.preferBinaryTransport = preferBinaryTransport
        self.reconnectPolicy = reconnectPolicy
        self.maxRequestRetries = maxRequestRetries
        self.maxEventBufferSize = maxEventBufferSize
        self.maxOutboxEntries = maxOutboxEntries
        self.allowVerifiedPrivateLanHTTP = allowVerifiedPrivateLanHTTP
    }

    /// Unpadded base64url SHA-256 digest of `routeToken` sent in `X-CoByte-Route`.
    public var routeHeaderValue: String {
        Data(SHA256.hash(data: Data(routeToken.utf8))).base64URLEncodedString()
    }

    /// Resolved `/v1/remote/pair` 1-step pairing endpoint URL with no query or fragment.
    public var pairURL: URL {
        endpointURL(path: Self.pairPath)
    }

    /// Resolved `/v1/remote/exchange` endpoint URL with no query or fragment.
    public var exchangeURL: URL {
        endpointURL(path: Self.exchangePath)
    }

    /// Resolved `/v1/remote/events` SSE endpoint URL with no query or fragment.
    public var eventsURL: URL {
        endpointURL(path: Self.eventsPath)
    }

    /// Builds standard headers for `/v1/remote/*` requests, omitting relay route headers for direct/cloud URLs.
    public func authorizationHeaders(
        contentType: String,
        accept: String? = nil
    ) -> [String: String] {
        var headers: [String: String] = [
            "Content-Type": contentType,
            "Cache-Control": "no-store",
        ]
        if !routeToken.isEmpty {
            headers["Authorization"] = "Bearer \(routeToken)"
            headers["X-CoByte-Route"] = routeHeaderValue
        }
        if let deviceToken, !deviceToken.isEmpty {
            headers["X-CoByte-Device"] = deviceToken
        }
        if let accept {
            headers["Accept"] = accept
        }
        return headers
    }

    public func validate() throws {
        guard let components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false),
              let scheme = components.scheme?.lowercased(),
              let host = components.host?.lowercased(),
              !host.isEmpty
        else {
            throw RelayClientConnectorError.invalidConfiguration(
                LocalizedText(
                    "baseURL must include a valid scheme and host.",
                    zh: "服务器地址必须包含有效的协议和主机名。"
                )
            )
        }
        guard components.user == nil, components.password == nil else {
            throw RelayClientConnectorError.invalidConfiguration(
                LocalizedText(
                    "baseURL must not embed credentials.",
                    zh: "服务器地址不能内嵌账号密码。"
                )
            )
        }
        guard components.query == nil, components.fragment == nil else {
            throw RelayClientConnectorError.invalidConfiguration(
                LocalizedText(
                    "baseURL must not contain query parameters or fragments.",
                    zh: "服务器地址不能包含查询参数或片段标识。"
                )
            )
        }
        let isLoopback = host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]"
        let isVerifiedPrivateLan = allowVerifiedPrivateLanHTTP && LanDirectController.isPrivateLanAddress(host)
        guard scheme == "https" || (scheme == "http" && (isLoopback || isVerifiedPrivateLan)) else {
            throw RelayClientConnectorError.invalidConfiguration(
                LocalizedText(
                    "baseURL must use https://, loopback http://, or a verified private LAN http:// candidate.",
                    zh: "服务器地址必须使用 https://、本地回环 http:// 或已验证的私网局域网 http://。"
                )
            )
        }
        guard routeToken.utf8.count <= Self.maxRouteTokenByteCount else {
            throw RelayClientConnectorError.invalidConfiguration(
                LocalizedText(
                    "routeToken must be <= \(Self.maxRouteTokenByteCount) UTF-8 bytes.",
                    zh: "路由令牌长度不能超过 \(Self.maxRouteTokenByteCount) 字节（UTF-8）。"
                )
            )
        }
        guard !routeToken.contains("\r"), !routeToken.contains("\n") else {
            throw RelayClientConnectorError.invalidConfiguration(
                LocalizedText(
                    "routeToken must not contain CR/LF characters.",
                    zh: "路由令牌不能包含换行符。"
                )
            )
        }
        if let deviceToken {
            guard deviceToken.utf8.count <= Self.maxDeviceTokenByteCount else {
                throw RelayClientConnectorError.invalidConfiguration(
                    LocalizedText(
                        "deviceToken must be <= \(Self.maxDeviceTokenByteCount) UTF-8 bytes.",
                        zh: "设备令牌长度不能超过 \(Self.maxDeviceTokenByteCount) 字节（UTF-8）。"
                    )
                )
            }
            guard !deviceToken.contains("\r"), !deviceToken.contains("\n") else {
                throw RelayClientConnectorError.invalidConfiguration(
                    LocalizedText(
                        "deviceToken must not contain CR/LF characters.",
                        zh: "设备令牌不能包含换行符。"
                    )
                )
            }
        }
        guard requestTimeout > 0, requestTimeout.isFinite else {
            throw RelayClientConnectorError.invalidConfiguration(
                LocalizedText("requestTimeout must be finite and > 0.", zh: "requestTimeout 必须为有限数值且 > 0。")
            )
        }
        guard streamConnectTimeout > 0, streamConnectTimeout.isFinite else {
            throw RelayClientConnectorError.invalidConfiguration(
                LocalizedText("streamConnectTimeout must be finite and > 0.", zh: "streamConnectTimeout 必须为有限数值且 > 0。")
            )
        }
        guard streamIdleTimeout > 0, streamIdleTimeout.isFinite else {
            throw RelayClientConnectorError.invalidConfiguration(
                LocalizedText("streamIdleTimeout must be finite and > 0.", zh: "streamIdleTimeout 必须为有限数值且 > 0。")
            )
        }
        guard maxRequestRetries >= 0 else {
            throw RelayClientConnectorError.invalidConfiguration(
                LocalizedText("maxRequestRetries must be >= 0.", zh: "maxRequestRetries 必须 >= 0。")
            )
        }
        guard maxEventBufferSize > 0 else {
            throw RelayClientConnectorError.invalidConfiguration(
                LocalizedText("maxEventBufferSize must be > 0.", zh: "maxEventBufferSize 必须 > 0。")
            )
        }
        guard maxOutboxEntries > 0 else {
            throw RelayClientConnectorError.invalidConfiguration(
                LocalizedText("maxOutboxEntries must be > 0.", zh: "maxOutboxEntries 必须 > 0。")
            )
        }
        try reconnectPolicy.validate()
    }

    private func endpointURL(path: String) -> URL {
        var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) ?? URLComponents()
        let basePath = components.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        components.path = basePath.isEmpty ? path : "/\(basePath)\(path)"
        components.query = nil
        components.fragment = nil
        return components.url ?? baseURL.appendingPathComponent(String(path.dropFirst()))
    }
}
