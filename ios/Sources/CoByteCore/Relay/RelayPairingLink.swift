import Foundation

/// Errors raised while parsing and validating a CoByte Relay pairing link.
public enum RelayPairingLinkError: Swift.Error, Equatable, Sendable, CoByteLocalizableError {
    case emptyInput
    case invalidURL
    case missingEndpoint
    case invalidEndpoint(LocalizedText)
    case missingRouteToken
    case incompleteInvite
    case expiredInvite
    case conflictingServerOrigin(expectedOrigin: String, actualOrigin: String)

    public func errorDescription(in locale: ResolvedAppLocale) -> String {
        switch self {
        case .emptyInput:
            return L10n.tr("Pairing link is empty.", zh: "配对链接为空。", locale: locale)
        case .invalidURL:
            return L10n.tr("Pairing link is not a valid URL.", zh: "配对链接不是有效的 URL。", locale: locale)
        case .missingEndpoint:
            return L10n.tr("Pairing link is missing the relay endpoint URL.", zh: "配对链接缺少中继服务端点地址。", locale: locale)
        case .invalidEndpoint(let detail):
            return L10n.tr(
                "Invalid relay endpoint: \(detail.en)",
                zh: "无效的中继端点：\(detail.zh)",
                locale: locale
            )
        case .missingRouteToken:
            return L10n.tr("Pairing link is missing the relay route token.", zh: "配对链接缺少中继路由令牌。", locale: locale)
        case .incompleteInvite:
            return L10n.tr(
                "Pairing link is missing required invite fields (code, hostKey, signingKey, expiresAt).",
                zh: "配对链接缺少必填邀请字段（code、hostKey、signingKey、expiresAt）。",
                locale: locale
            )
        case .expiredInvite:
            return L10n.tr(
                "Pairing link has expired. Generate a new link on the host.",
                zh: "配对链接已过期，请在主机端重新生成。",
                locale: locale
            )
        case .conflictingServerOrigin(let expectedOrigin, let actualOrigin):
            return L10n.tr(
                "Pairing code belongs to \(expectedOrigin). Paste a matching code for \(actualOrigin).",
                zh: "该配对码属于 \(expectedOrigin)，请粘贴与 \(actualOrigin) 匹配的配对码。",
                locale: locale
            )
        }
    }
}

/// Parsed relay pairing invitation combining endpoint, route token, and `RemoteInvite` credentials.
public struct RelayPairingLink: Equatable, Sendable {
    public let endpointURL: URL
    public let routeToken: String
    public let invite: RemoteInvite
    public let deviceToken: String?
    public let hostLabel: String?
    public let environmentId: String?

    public init(
        endpointURL: URL,
        routeToken: String,
        invite: RemoteInvite,
        deviceToken: String? = nil,
        hostLabel: String? = nil,
        environmentId: String? = nil
    ) {
        self.endpointURL = endpointURL
        self.routeToken = routeToken
        self.invite = invite
        self.deviceToken = deviceToken
        self.hostLabel = hostLabel
        self.environmentId = environmentId
    }

    public func isExpired(
        nowMs: UInt64 = UInt64(max(0, Date().timeIntervalSince1970 * 1000.0))
    ) -> Bool {
        invite.expiresAt <= nowMs
    }

    public func makeConfiguration() -> RelayClientConfiguration {
        RelayClientConfiguration(
            baseURL: endpointURL,
            routeToken: routeToken,
            deviceToken: deviceToken
        )
    }

    /// Parses either `cobyte-relay://pair?endpoint=...&token=...` or `https://...#code=...&routeToken=...`.
    public static func parse(_ rawInput: String) throws -> RelayPairingLink {
        let trimmed = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw RelayPairingLinkError.emptyInput
        }
        guard let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased()
        else {
            throw RelayPairingLinkError.invalidURL
        }

        let params = mergedParameters(from: components)

        let rawEndpointURL: URL
        if scheme == "cobyte-relay" {
            guard let endpointValue = params["endpoint"] ?? params["url"] ?? params["relay"],
                  !endpointValue.isEmpty
            else {
                throw RelayPairingLinkError.missingEndpoint
            }
            guard let parsedEndpoint = URL(string: endpointValue) else {
                throw RelayPairingLinkError.invalidEndpoint(
                    LocalizedText("Malformed endpoint URL.", zh: "端点 URL 格式无效。")
                )
            }
            rawEndpointURL = try normalizeEndpointURL(parsedEndpoint, stripRemotePath: true)
        } else if scheme == "https" || scheme == "http" {
            if let explicitEndpoint = params["endpoint"], !explicitEndpoint.isEmpty {
                guard let parsedEndpoint = URL(string: explicitEndpoint) else {
                    throw RelayPairingLinkError.invalidEndpoint(
                        LocalizedText("Malformed endpoint URL.", zh: "端点 URL 格式无效。")
                    )
                }
                rawEndpointURL = try normalizeEndpointURL(parsedEndpoint, stripRemotePath: true)
            } else {
                guard let parsedURL = components.url else {
                    throw RelayPairingLinkError.invalidURL
                }
                rawEndpointURL = try normalizeEndpointURL(parsedURL, stripToOrigin: true)
            }
        } else {
            throw RelayPairingLinkError.invalidEndpoint(
                LocalizedText("Unsupported URL scheme '\(scheme)'.", zh: "不支持的 URL 协议“\(scheme)”。")
            )
        }

        let routeToken = (params["token"] ?? params["routeToken"] ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard routeToken.utf8.count <= RelayClientConfiguration.maxRouteTokenByteCount,
              !routeToken.contains("\r"),
              !routeToken.contains("\n")
        else {
            throw RelayPairingLinkError.invalidEndpoint(
                LocalizedText(
                    "Route token exceeds limits or contains invalid characters.",
                    zh: "路由令牌超出长度限制或包含无效字符。"
                )
            )
        }

        let invite = try extractInvite(from: params)
        let deviceToken = nonEmpty(params["deviceToken"])
        let hostLabel = nonEmpty(params["hostLabel"])
        let environmentId = nonEmpty(params["environmentId"])

        let link = RelayPairingLink(
            endpointURL: rawEndpointURL,
            routeToken: routeToken,
            invite: invite,
            deviceToken: deviceToken,
            hostLabel: hostLabel,
            environmentId: environmentId
        )
        // Re-verify against RelayClientConfiguration invariants before returning.
        do {
            try link.makeConfiguration().validate()
        } catch let error as RelayClientConnectorError {
            if case .invalidConfiguration(let detail) = error {
                throw RelayPairingLinkError.invalidEndpoint(detail)
            }
            throw RelayPairingLinkError.invalidEndpoint(
                LocalizedText(
                    error.errorDescription(in: .en),
                    zh: error.errorDescription(in: .zhHans)
                )
            )
        } catch let error as CoByteLocalizableError {
            throw RelayPairingLinkError.invalidEndpoint(
                LocalizedText(
                    error.errorDescription(in: .en),
                    zh: error.errorDescription(in: .zhHans)
                )
            )
        } catch {
            throw RelayPairingLinkError.invalidEndpoint(
                LocalizedText(error.localizedDescription, zh: error.localizedDescription)
            )
        }
        return link
    }

    /// Parses only the `RemoteInvite` payload from a full URL, `cobyte-relay://` link, or bare `#code=...` fragment.
    public static func parseInviteOnly(_ rawInput: String) throws -> RemoteInvite {
        let trimmed = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw RelayPairingLinkError.emptyInput
        }

        if trimmed.hasPrefix("#") || (!trimmed.contains("://") && trimmed.contains("code=")) {
            let fragment = trimmed.hasPrefix("#") ? String(trimmed.dropFirst()) : trimmed
            let params = parseEncodedKeyValuePairs(fragment)
            return try extractInvite(from: params)
        }

        guard let components = URLComponents(string: trimmed) else {
            throw RelayPairingLinkError.invalidURL
        }
        let params = mergedParameters(from: components)
        return try extractInvite(from: params)
    }

    private static func mergedParameters(from components: URLComponents) -> [String: String] {
        var params: [String: String] = [:]
        if let queryItems = components.queryItems {
            for item in queryItems {
                if let value = item.value {
                    params[item.name] = value.trimmingCharacters(in: .whitespacesAndNewlines)
                }
            }
        }
        if let encodedFragment = components.percentEncodedFragment, !encodedFragment.isEmpty {
            let fragmentParams = parseEncodedKeyValuePairs(encodedFragment)
            for (key, value) in fragmentParams {
                params[key] = value
            }
        }
        return params
    }

    private static func parseEncodedKeyValuePairs(_ encoded: String) -> [String: String] {
        var params: [String: String] = [:]
        for pair in encoded.split(separator: "&") {
            guard let eqIndex = pair.firstIndex(of: "=") else { continue }
            let rawKey = String(pair[..<eqIndex])
            let rawValue = String(pair[pair.index(after: eqIndex)...])
            let key = rawKey.removingPercentEncoding ?? rawKey
            let value = rawValue.removingPercentEncoding ?? rawValue
            params[key] = value.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return params
    }

    private static func extractInvite(from params: [String: String]) throws -> RemoteInvite {
        guard let code = params["code"], !code.isEmpty, code.count <= 256,
              let hostKey = params["hostKey"], !hostKey.isEmpty, hostKey.count <= 256,
              let signingKey = params["signingKey"], !signingKey.isEmpty, signingKey.count <= 256,
              let expiresAtText = params["expiresAt"],
              let expiresAt = UInt64(expiresAtText),
              expiresAt > 0
        else {
            throw RelayPairingLinkError.incompleteInvite
        }
        return RemoteInvite(
            code: code,
            hostKey: hostKey,
            signingKey: signingKey,
            expiresAt: expiresAt
        )
    }

    private static func normalizeEndpointURL(
        _ url: URL,
        stripToOrigin: Bool = false,
        stripRemotePath: Bool = false
    ) throws -> URL {
        guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let scheme = components.scheme?.lowercased(),
              let host = components.host?.lowercased(),
              !host.isEmpty
        else {
            throw RelayPairingLinkError.invalidEndpoint(
                LocalizedText("Endpoint must include scheme and host.", zh: "端点地址必须包含协议和主机名。")
            )
        }
        guard components.user == nil, components.password == nil else {
            throw RelayPairingLinkError.invalidEndpoint(
                LocalizedText("Endpoint must not embed credentials.", zh: "端点地址不能内嵌账号密码。")
            )
        }
        let isLoopback = host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]"
        guard scheme == "https" || (scheme == "http" && isLoopback) else {
            throw RelayPairingLinkError.invalidEndpoint(
                LocalizedText(
                    "Endpoint must use https:// or loopback http://.",
                    zh: "端点地址必须使用 https:// 或本地回环 http://。"
                )
            )
        }

        if stripToOrigin {
            components.path = ""
        } else if stripRemotePath {
            let trimmedPath = components.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            if trimmedPath.isEmpty || trimmedPath == "remote" {
                components.path = ""
            }
        }
        components.query = nil
        components.fragment = nil

        guard let normalized = components.url else {
            throw RelayPairingLinkError.invalidEndpoint(
                LocalizedText("Failed to normalize endpoint URL.", zh: "规范化端点 URL 失败。")
            )
        }
        return normalized
    }

    private static func nonEmpty(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty
        else {
            return nil
        }
        return trimmed
    }
}

/// Errors raised while parsing Cloud Server URL + Pairing Code inputs.
public enum ServerURLAndCodeError: Swift.Error, Equatable, Sendable, CoByteLocalizableError {
    case emptyServerURL
    case invalidServerURL(LocalizedText)
    case emptyPairingCode
    case invalidPairingCode

    public func errorDescription(in locale: ResolvedAppLocale) -> String {
        switch self {
        case .emptyServerURL:
            return L10n.tr(
                "Enter your CoByte server URL or paste a pairing link.",
                zh: "请输入 CoByte 服务器地址或粘贴配对链接。",
                locale: locale
            )
        case .invalidServerURL(let detail):
            return L10n.tr(
                "Invalid server URL: \(detail.en)",
                zh: "无效的服务器地址：\(detail.zh)",
                locale: locale
            )
        case .emptyPairingCode:
            return L10n.tr(
                "Enter your one-time pairing code from Settings → Sharing & access.",
                zh: "请输入来自“设置 → 共享与访问”的一次性配对码。",
                locale: locale
            )
        case .invalidPairingCode:
            return L10n.tr("Pairing code contains invalid characters.", zh: "配对码包含无效字符。", locale: locale)
        }
    }
}

/// Parsed result produced by `ServerURLAndCodeParser`, supporting both 1-step Cloud URL + Code
/// pairing and seamless detection of 4-parameter `cobyte-relay://` E2EE invites.
public enum ServerPairingInputKind: Equatable, Sendable {
    case serverURLAndCode(
        serverURL: URL,
        pairingCode: String,
        extractedFromFullLinkOrigin: URL?
    )
    case relayInvite(RelayPairingLink)
}

/// Flexible parser for Cloud Server URL + Pairing Code links, bare hosts, and pasted invites.
public enum ServerURLAndCodeParser {
    /// Returns true only for local loopback hosts (`localhost`, `127.0.0.1`, `::1`, `[::1]`).
    public static func isStrictLoopbackHost(_ raw: String) -> Bool {
        var host = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if host.hasPrefix("[") && host.hasSuffix("]") {
            host = String(host.dropFirst().dropLast())
        }
        return host == "localhost" || host == "127.0.0.1" || host == "::1"
    }

    /// Computes a canonical origin URL (`scheme://host[:nonDefaultPort]`) for origin binding checks.
    public static func normalizedOrigin(of url: URL) -> URL? {
        guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let scheme = components.scheme?.lowercased(),
              scheme == "https" || scheme == "http",
              let host = components.host?.lowercased(),
              !host.isEmpty
        else {
            return nil
        }
        let defaultPort = scheme == "https" ? 443 : 80
        components.scheme = scheme
        components.host = host
        if components.port == defaultPort {
            components.port = nil
        }
        components.user = nil
        components.password = nil
        components.path = ""
        components.query = nil
        components.fragment = nil
        return components.url
    }

    /// Compares two URLs by their normalized `scheme + host + effectivePort` origin.
    public static func originsMatch(_ lhs: URL, _ rhs: URL) -> Bool {
        guard let leftOrigin = normalizedOrigin(of: lhs),
              let rightOrigin = normalizedOrigin(of: rhs)
        else {
            return false
        }
        return leftOrigin == rightOrigin
    }

    /// Rejects submission when a full-link-extracted pairing code is sent to a different server origin.
    public static func validateBoundOrigin(
        serverURL: URL,
        pairingCode: String,
        boundOrigin: URL?,
        boundCode: String?
    ) throws {
        guard let boundOrigin,
              let boundCode,
              pairingCode.trimmingCharacters(in: .whitespacesAndNewlines) == boundCode
        else {
            return
        }
        guard originsMatch(boundOrigin, serverURL) else {
            let expected = (normalizedOrigin(of: boundOrigin) ?? boundOrigin).absoluteString
            let actual = (normalizedOrigin(of: serverURL) ?? serverURL).absoluteString
            throw RelayPairingLinkError.conflictingServerOrigin(
                expectedOrigin: expected,
                actualOrigin: actual
            )
        }
    }

    /// Parses separate Server URL and Pairing Code inputs (either of which may contain a full link).
    /// When `boundCodeOrigin` and `boundCodeValue` are supplied, rejects any origin mismatch before returning.
    public static func parse(
        serverURLInput: String,
        pairingCodeInput: String,
        boundCodeOrigin: URL? = nil,
        boundCodeValue: String? = nil
    ) throws -> ServerPairingInputKind {
        let trimmedURL = serverURLInput.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedCode = pairingCodeInput.trimmingCharacters(in: .whitespacesAndNewlines)

        if let inviteFromCode = tryDetectRelayInvite(trimmedCode) {
            if !trimmedURL.isEmpty, tryDetectRelayInvite(trimmedURL) == nil {
                let explicitURL = try parseServerURLField(trimmedURL).serverURL
                if !originsMatch(inviteFromCode.endpointURL, explicitURL) {
                    let expected = (normalizedOrigin(of: inviteFromCode.endpointURL) ?? inviteFromCode.endpointURL).absoluteString
                    let actual = (normalizedOrigin(of: explicitURL) ?? explicitURL).absoluteString
                    throw RelayPairingLinkError.conflictingServerOrigin(
                        expectedOrigin: expected,
                        actualOrigin: actual
                    )
                }
            }
            return .relayInvite(inviteFromCode)
        }
        if let inviteFromURL = tryDetectRelayInvite(trimmedURL) {
            return .relayInvite(inviteFromURL)
        }

        var resolvedURL: URL?
        var resolvedCode: String?
        var extractedFromFullLinkOrigin: URL?

        if !trimmedCode.isEmpty, trimmedCode.contains("://") {
            let extractedFromCode = try extractFromPairingLink(trimmedCode)
            let codeOrigin = normalizedOrigin(of: extractedFromCode.serverURL) ?? extractedFromCode.serverURL
            extractedFromFullLinkOrigin = codeOrigin
            resolvedCode = extractedFromCode.pairingCode

            if !trimmedURL.isEmpty {
                let explicitURL = try parseServerURLField(trimmedURL).serverURL
                guard originsMatch(codeOrigin, explicitURL) else {
                    let actual = (normalizedOrigin(of: explicitURL) ?? explicitURL).absoluteString
                    throw RelayPairingLinkError.conflictingServerOrigin(
                        expectedOrigin: codeOrigin.absoluteString,
                        actualOrigin: actual
                    )
                }
                resolvedURL = explicitURL
            } else {
                resolvedURL = extractedFromCode.serverURL
            }
        } else if !trimmedURL.isEmpty {
            let parsedURLField = try parseServerURLField(trimmedURL)
            resolvedURL = parsedURLField.serverURL
            if trimmedCode.isEmpty, let embeddedCode = parsedURLField.embeddedCode {
                resolvedCode = embeddedCode
                extractedFromFullLinkOrigin = normalizedOrigin(of: parsedURLField.serverURL) ?? parsedURLField.serverURL
            } else if !trimmedCode.isEmpty {
                resolvedCode = trimmedCode
            }
        } else if !trimmedCode.isEmpty {
            resolvedCode = trimmedCode
        }

        guard let finalURL = resolvedURL else {
            throw ServerURLAndCodeError.emptyServerURL
        }
        guard let finalCode = resolvedCode?.trimmingCharacters(in: .whitespacesAndNewlines),
              !finalCode.isEmpty
        else {
            throw ServerURLAndCodeError.emptyPairingCode
        }
        guard !finalCode.contains("\r"), !finalCode.contains("\n") else {
            throw ServerURLAndCodeError.invalidPairingCode
        }
        try validateBoundOrigin(
            serverURL: finalURL,
            pairingCode: finalCode,
            boundOrigin: boundCodeOrigin,
            boundCode: boundCodeValue
        )
        return .serverURLAndCode(
            serverURL: finalURL,
            pairingCode: finalCode,
            extractedFromFullLinkOrigin: extractedFromFullLinkOrigin
        )
    }

    /// Inspects a single pasted clipboard string to detect a 4-param E2EE relay invite,
    /// a full Cloud URL + Pairing Code link, or a bare server URL.
    public static func inspectPastedText(_ rawInput: String) -> ServerPairingInputKind? {
        let trimmed = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let invite = tryDetectRelayInvite(trimmed) {
            return .relayInvite(invite)
        }
        if let extracted = try? extractFromPairingLink(trimmed) {
            let origin = normalizedOrigin(of: extracted.serverURL) ?? extracted.serverURL
            return .serverURLAndCode(
                serverURL: extracted.serverURL,
                pairingCode: extracted.pairingCode,
                extractedFromFullLinkOrigin: origin
            )
        }
        return nil
    }

    /// Extracts `(serverURL, pairingCode)` from a full PC pairing URL such as:
    /// - `https://t3.didyou.eat/pair#token=ABC123`
    /// - `https://t3.didyou.eat/?token=ABC123`
    /// - `https://t3.didyou.eat#code=ABC123`
    /// - `cobyte://pair?url=https%3A%2F%2Ft3.didyou.eat&token=ABC123`
    public static func extractFromPairingLink(
        _ rawInput: String
    ) throws -> (serverURL: URL, pairingCode: String) {
        let trimmed = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.contains("://") else {
            throw ServerURLAndCodeError.invalidServerURL(
                LocalizedText("Input is not a pairing URL.", zh: "输入内容不是有效的配对链接。")
            )
        }
        guard let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased()
        else {
            throw ServerURLAndCodeError.invalidServerURL(
                LocalizedText("Malformed pairing URL.", zh: "配对链接格式无效。")
            )
        }

        let params = extractParameters(from: components)
        let pairingCode = (params["token"] ?? params["code"] ?? params["pairingCode"] ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !pairingCode.isEmpty,
              !pairingCode.contains("\r"),
              !pairingCode.contains("\n")
        else {
            throw ServerURLAndCodeError.emptyPairingCode
        }

        if scheme == "cobyte" {
            guard let targetRaw = params["url"] ?? params["server"] ?? params["endpoint"],
                  !targetRaw.isEmpty
            else {
                throw ServerURLAndCodeError.emptyServerURL
            }
            let normalized = try normalizeServerURL(targetRaw)
            return (normalized, pairingCode)
        }

        guard scheme == "https" || scheme == "http" else {
            throw ServerURLAndCodeError.invalidServerURL(
                LocalizedText("Unsupported URL scheme '\(scheme)'.", zh: "不支持的 URL 协议“\(scheme)”。")
            )
        }
        let normalized = try normalizeServerURL(trimmed)
        return (normalized, pairingCode)
    }

    /// Normalizes a server URL or bare host (`t3.didyou.eat`, `t3.didyou.eat:8443`,
    /// `https://t3.didyou.eat/pair`, or local loopback `localhost:3773`) into a clean base URL.
    /// Rejects plaintext `http://` and bare private LAN/Tailscale IPs so pairing codes are never
    /// transmitted over unauthenticated cleartext HTTP.
    public static func normalizeServerURL(_ rawInput: String) throws -> URL {
        let trimmed = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw ServerURLAndCodeError.emptyServerURL
        }
        guard !trimmed.contains("\r"), !trimmed.contains("\n"), !trimmed.contains(" ") else {
            throw ServerURLAndCodeError.invalidServerURL(
                LocalizedText("Server URL must not contain whitespace.", zh: "服务器地址不能包含空格或换行。")
            )
        }

        let candidateString: String
        if trimmed.contains("://") {
            candidateString = trimmed
        } else {
            let inferredHost = extractBareHost(from: trimmed)
            if isStrictLoopbackHost(inferredHost) {
                candidateString = "http://\(trimmed)"
            } else if LanDirectController.isPrivateLanAddress(inferredHost) {
                throw ServerURLAndCodeError.invalidServerURL(
                    LocalizedText(
                        "Use https:// for non-loopback servers. Plaintext private IP pairing is not allowed.",
                        zh: "非本机回环服务器请使用 https://，不允许通过明文私网 IP 配对。"
                    )
                )
            } else {
                candidateString = "https://\(trimmed)"
            }
        }

        guard var components = URLComponents(string: candidateString),
              let scheme = components.scheme?.lowercased(),
              let host = components.host?.lowercased(),
              !host.isEmpty
        else {
            throw ServerURLAndCodeError.invalidServerURL(
                LocalizedText("Enter a valid host or URL.", zh: "请输入有效的主机名或 URL。")
            )
        }
        guard components.user == nil, components.password == nil else {
            throw ServerURLAndCodeError.invalidServerURL(
                LocalizedText("Server URL must not embed credentials.", zh: "服务器地址不能内嵌账号密码。")
            )
        }
        let isLoopback = isStrictLoopbackHost(host)
        guard scheme == "https" || (scheme == "http" && isLoopback) else {
            throw ServerURLAndCodeError.invalidServerURL(
                LocalizedText(
                    "Use https:// (http:// is only allowed for local loopback localhost, 127.0.0.1, or [::1]).",
                    zh: "请使用 https://（仅本地回环 localhost、127.0.0.1 或 [::1] 允许使用 http://）。"
                )
            )
        }

        // Strip trailing `/pair` or `/remote` UI path segments while preserving reverse-proxy subpaths.
        var pathSegments = components.path
            .split(separator: "/", omittingEmptySubsequences: true)
            .map(String.init)
        while let last = pathSegments.last?.lowercased(), last == "pair" || last == "remote" {
            pathSegments.removeLast()
        }
        components.path = pathSegments.isEmpty ? "" : "/" + pathSegments.joined(separator: "/")
        components.query = nil
        components.fragment = nil

        guard let normalized = components.url else {
            throw ServerURLAndCodeError.invalidServerURL(
                LocalizedText("Failed to construct normalized server URL.", zh: "构造规范化的服务器地址失败。")
            )
        }
        return normalized
    }

    private static func parseServerURLField(
        _ rawInput: String
    ) throws -> (serverURL: URL, embeddedCode: String?) {
        if rawInput.contains("://") {
            do {
                let extracted = try extractFromPairingLink(rawInput)
                return (extracted.serverURL, extracted.pairingCode)
            } catch ServerURLAndCodeError.emptyPairingCode {
                return (try normalizeServerURL(rawInput), nil)
            }
        }
        return (try normalizeServerURL(rawInput), nil)
    }

    /// Returns a parsed `RelayPairingLink` only when the input looks like a 4-param E2EE relay invite.
    public static func tryDetectRelayInvite(_ rawInput: String) -> RelayPairingLink? {
        let trimmed = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let lower = trimmed.lowercased()
        let looksLikeFourParamInvite =
            lower.hasPrefix("cobyte-relay://")
            || (trimmed.contains("hostKey=") && trimmed.contains("signingKey=") && trimmed.contains("code="))
        guard looksLikeFourParamInvite else { return nil }
        return try? RelayPairingLink.parse(trimmed)
    }

    private static func extractBareHost(from bareInput: String) -> String {
        // Strip any path/query/fragment before inspecting host[:port] or [ipv6]:port.
        let authorityEnd = bareInput.firstIndex(where: { $0 == "/" || $0 == "?" || $0 == "#" }) ?? bareInput.endIndex
        let authority = String(bareInput[..<authorityEnd])
        if authority.hasPrefix("["), let closeBracket = authority.firstIndex(of: "]") {
            return String(authority[authority.index(after: authority.startIndex)..<closeBracket])
        }
        if let colon = authority.lastIndex(of: ":"),
           authority.firstIndex(of: ":") == colon
        {
            return String(authority[..<colon])
        }
        return authority
    }

    private static func extractParameters(from components: URLComponents) -> [String: String] {
        var params: [String: String] = [:]
        if let queryItems = components.queryItems {
            for item in queryItems {
                if let value = item.value {
                    params[item.name] = value.trimmingCharacters(in: .whitespacesAndNewlines)
                }
            }
        }
        if let encodedFragment = components.percentEncodedFragment, !encodedFragment.isEmpty {
            for pair in encodedFragment.split(separator: "&") {
                guard let eqIndex = pair.firstIndex(of: "=") else { continue }
                let rawKey = String(pair[..<eqIndex])
                let rawValue = String(pair[pair.index(after: eqIndex)...])
                let key = rawKey.removingPercentEncoding ?? rawKey
                let value = rawValue.removingPercentEncoding ?? rawValue
                params[key] = value.trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        return params
    }
}

/// Origin binding captured atomically when a pairing code is extracted from a full server pairing URL.
public struct ExtractedPairingCodeBinding: Sendable, Equatable {
    public let code: String
    public let origin: String

    public init(code: String, origin: String) {
        self.code = code
        self.origin = origin
    }

    public var originURL: URL? {
        URL(string: origin)
    }
}

/// Validated submission payload ready for `RelayClientConnector.pairWithServerCode`.
public struct ServerURLAndCode: Sendable, Equatable {
    public let serverURL: URL
    public let pairingCode: String
    public let extractedOrigin: URL?

    public init(serverURL: URL, pairingCode: String, extractedOrigin: URL? = nil) {
        self.serverURL = serverURL
        self.pairingCode = pairingCode
        self.extractedOrigin = extractedOrigin
    }
}

/// Outcome of pasting clipboard text into `CloudServerPairingFormState`.
public enum ClipboardPasteOutcome: Sendable, Equatable {
    case empty
    case switchedToRelayInvite(String)
    case filledURLAndCode(serverURL: URL, pairingCode: String)
    case filledServerURL(URL)
    case filledPairingCode(String)
    case originConflict(expectedOrigin: String, actualOrigin: String)
}

/// Outcome of editing a text field in `CloudServerPairingFormState`.
public enum CloudFormFieldEditOutcome: Sendable, Equatable {
    case updated
    case switchedToRelayInvite(String)
    case originConflict(expectedOrigin: String, actualOrigin: String)
}

/// Atomic Cloud URL + Pairing Code form state keeping `pairingCodeInput` and its
/// `extractedOriginBinding` coupled across field edits and Cloud <-> Relay mode switches.
public struct CloudServerPairingFormState: Sendable, Equatable {
    public var serverURLInput: String
    public var pairingCodeInput: String
    public private(set) var extractedOriginBinding: ExtractedPairingCodeBinding?

    public init(
        serverURLInput: String = "",
        pairingCodeInput: String = "",
        extractedOriginBinding: ExtractedPairingCodeBinding? = nil
    ) {
        self.serverURLInput = serverURLInput
        self.pairingCodeInput = pairingCodeInput
        self.extractedOriginBinding = extractedOriginBinding
    }

    public var isEmpty: Bool {
        serverURLInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && pairingCodeInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Clears both form inputs and any extracted origin binding together.
    public mutating func clear() {
        serverURLInput = ""
        pairingCodeInput = ""
        extractedOriginBinding = nil
    }

    /// Clears the pairing code and its extracted origin binding together.
    public mutating func clearPairingCode() {
        pairingCodeInput = ""
        extractedOriginBinding = nil
    }

    /// Live origin conflict details when `serverURLInput` disagrees with an active `extractedOriginBinding`.
    public var originConflict: (expectedOrigin: String, actualOrigin: String)? {
        guard let binding = extractedOriginBinding,
              pairingCodeInput.trimmingCharacters(in: .whitespacesAndNewlines) == binding.code,
              let boundOriginURL = binding.originURL
        else {
            return nil
        }
        let trimmedURL = serverURLInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedURL.isEmpty,
              let currentURL = try? ServerURLAndCodeParser.normalizeServerURL(trimmedURL),
              !ServerURLAndCodeParser.originsMatch(boundOriginURL, currentURL)
        else {
            return nil
        }
        let actual = (ServerURLAndCodeParser.normalizedOrigin(of: currentURL) ?? currentURL).absoluteString
        return (expectedOrigin: binding.origin, actualOrigin: actual)
    }

    /// Applies an edit to the Server URL field, auto-splitting full pairing links atomically.
    @discardableResult
    public mutating func applyServerURLInput(_ newValue: String) -> CloudFormFieldEditOutcome {
        let trimmed = newValue.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.contains("://") || trimmed.contains("hostKey="),
           let detected = ServerURLAndCodeParser.inspectPastedText(trimmed)
        {
            switch detected {
            case .relayInvite:
                // Never clear extractedOriginBinding while pairingCodeInput stays populated.
                return .switchedToRelayInvite(trimmed)
            case .serverURLAndCode(let serverURL, let pairingCode, let origin):
                let canonicalOrigin = (origin ?? ServerURLAndCodeParser.normalizedOrigin(of: serverURL) ?? serverURL)
                    .absoluteString
                serverURLInput = serverURL.absoluteString
                pairingCodeInput = pairingCode
                extractedOriginBinding = ExtractedPairingCodeBinding(
                    code: pairingCode,
                    origin: canonicalOrigin
                )
                return .updated
            }
        }

        serverURLInput = newValue
        if let conflict = originConflict {
            return .originConflict(
                expectedOrigin: conflict.expectedOrigin,
                actualOrigin: conflict.actualOrigin
            )
        }
        return .updated
    }

    /// Applies an edit to the Pairing Code field, binding origin for full links and preserving
    /// any existing binding across whitespace-only edits of the same extracted code.
    @discardableResult
    public mutating func applyPairingCodeInput(_ newValue: String) -> CloudFormFieldEditOutcome {
        let trimmed = newValue.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.contains("://") || trimmed.contains("hostKey="),
           let detected = ServerURLAndCodeParser.inspectPastedText(trimmed)
        {
            switch detected {
            case .relayInvite:
                return .switchedToRelayInvite(trimmed)
            case .serverURLAndCode(let serverURL, let pairingCode, let origin):
                let resolvedOrigin = origin ?? ServerURLAndCodeParser.normalizedOrigin(of: serverURL) ?? serverURL
                let canonicalOrigin = resolvedOrigin.absoluteString
                let existingServerText = serverURLInput.trimmingCharacters(in: .whitespacesAndNewlines)

                pairingCodeInput = pairingCode
                extractedOriginBinding = ExtractedPairingCodeBinding(
                    code: pairingCode,
                    origin: canonicalOrigin
                )
                if existingServerText.isEmpty {
                    serverURLInput = serverURL.absoluteString
                    return .updated
                }
                if let existingURL = try? ServerURLAndCodeParser.normalizeServerURL(existingServerText),
                   !ServerURLAndCodeParser.originsMatch(resolvedOrigin, existingURL)
                {
                    let actual = (ServerURLAndCodeParser.normalizedOrigin(of: existingURL) ?? existingURL)
                        .absoluteString
                    return .originConflict(expectedOrigin: canonicalOrigin, actualOrigin: actual)
                }
                return .updated
            }
        }

        pairingCodeInput = newValue
        if let binding = extractedOriginBinding, trimmed != binding.code {
            extractedOriginBinding = nil
        }
        return .updated
    }

    /// Applies pasted clipboard text without ever decoupling `extractedOriginBinding` from `pairingCodeInput`.
    @discardableResult
    public mutating func applyClipboardText(_ raw: String) -> ClipboardPasteOutcome {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return .empty
        }

        if let detected = ServerURLAndCodeParser.inspectPastedText(trimmed) {
            switch detected {
            case .relayInvite:
                // Switching to Relay invite mode preserves the Cloud form state intact as one unit.
                return .switchedToRelayInvite(trimmed)
            case .serverURLAndCode(let serverURL, let pairingCode, let origin):
                let canonicalOrigin = (origin ?? ServerURLAndCodeParser.normalizedOrigin(of: serverURL) ?? serverURL)
                    .absoluteString
                serverURLInput = serverURL.absoluteString
                pairingCodeInput = pairingCode
                extractedOriginBinding = ExtractedPairingCodeBinding(
                    code: pairingCode,
                    origin: canonicalOrigin
                )
                return .filledURLAndCode(serverURL: serverURL, pairingCode: pairingCode)
            }
        }

        if let normalizedURL = try? ServerURLAndCodeParser.normalizeServerURL(trimmed),
           trimmed.contains(".") || trimmed.lowercased().hasPrefix("http") || trimmed.lowercased().hasPrefix("localhost")
        {
            serverURLInput = normalizedURL.absoluteString
            if let conflict = originConflict {
                return .originConflict(
                    expectedOrigin: conflict.expectedOrigin,
                    actualOrigin: conflict.actualOrigin
                )
            }
            return .filledServerURL(normalizedURL)
        }

        pairingCodeInput = trimmed
        if let binding = extractedOriginBinding, trimmed != binding.code {
            extractedOriginBinding = nil
        }
        return .filledPairingCode(trimmed)
    }

    /// Validates both inputs and the bound origin invariant before any network request is made.
    public func prepareSubmission() throws -> ServerURLAndCode {
        let parsed = try ServerURLAndCodeParser.parse(
            serverURLInput: serverURLInput,
            pairingCodeInput: pairingCodeInput,
            boundCodeOrigin: extractedOriginBinding?.originURL,
            boundCodeValue: extractedOriginBinding?.code
        )
        switch parsed {
        case .relayInvite:
            throw ServerURLAndCodeError.invalidServerURL(
                LocalizedText(
                    "Input is a Relay invite link; switch to QR / Relay Invite mode.",
                    zh: "输入内容是中继邀请链接，请切换到「扫码 / 中继邀请」模式。"
                )
            )
        case .serverURLAndCode(let serverURL, let pairingCode, let extractedFromFullLinkOrigin):
            return ServerURLAndCode(
                serverURL: serverURL,
                pairingCode: pairingCode,
                extractedOrigin: extractedFromFullLinkOrigin ?? extractedOriginBinding?.originURL
            )
        }
    }
}
