import Foundation

/// Errors raised while parsing and validating a CoByte Relay pairing link.
public enum RelayPairingLinkError: Swift.Error, Equatable, Sendable, LocalizedError {
    case emptyInput
    case invalidURL
    case missingEndpoint
    case invalidEndpoint(String)
    case missingRouteToken
    case incompleteInvite
    case expiredInvite

    public var errorDescription: String? {
        switch self {
        case .emptyInput:
            return "Pairing link is empty."
        case .invalidURL:
            return "Pairing link is not a valid URL."
        case .missingEndpoint:
            return "Pairing link is missing the relay endpoint URL."
        case .invalidEndpoint(let detail):
            return "Invalid relay endpoint: \(detail)"
        case .missingRouteToken:
            return "Pairing link is missing the relay route token."
        case .incompleteInvite:
            return "Pairing link is missing required invite fields (code, hostKey, signingKey, expiresAt)."
        case .expiredInvite:
            return "Pairing link has expired. Generate a new link on the host."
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
                throw RelayPairingLinkError.invalidEndpoint("Malformed endpoint URL.")
            }
            rawEndpointURL = try normalizeEndpointURL(parsedEndpoint, stripRemotePath: true)
        } else if scheme == "https" || scheme == "http" {
            if let explicitEndpoint = params["endpoint"], !explicitEndpoint.isEmpty {
                guard let parsedEndpoint = URL(string: explicitEndpoint) else {
                    throw RelayPairingLinkError.invalidEndpoint("Malformed endpoint URL.")
                }
                rawEndpointURL = try normalizeEndpointURL(parsedEndpoint, stripRemotePath: true)
            } else {
                guard let parsedURL = components.url else {
                    throw RelayPairingLinkError.invalidURL
                }
                rawEndpointURL = try normalizeEndpointURL(parsedURL, stripToOrigin: true)
            }
        } else {
            throw RelayPairingLinkError.invalidEndpoint("Unsupported URL scheme '\(scheme)'.")
        }

        let routeToken = (params["token"] ?? params["routeToken"] ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !routeToken.isEmpty else {
            throw RelayPairingLinkError.missingRouteToken
        }
        guard routeToken.utf8.count <= RelayClientConfiguration.maxRouteTokenByteCount,
              !routeToken.contains("\r"),
              !routeToken.contains("\n")
        else {
            throw RelayPairingLinkError.invalidEndpoint("Route token exceeds limits or contains invalid characters.")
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
        } catch {
            throw RelayPairingLinkError.invalidEndpoint(error.localizedDescription)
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
            throw RelayPairingLinkError.invalidEndpoint("Endpoint must include scheme and host.")
        }
        guard components.user == nil, components.password == nil else {
            throw RelayPairingLinkError.invalidEndpoint("Endpoint must not embed credentials.")
        }
        let isLoopback = host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]"
        guard scheme == "https" || (scheme == "http" && isLoopback) else {
            throw RelayPairingLinkError.invalidEndpoint("Endpoint must use https:// or loopback http://.")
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
            throw RelayPairingLinkError.invalidEndpoint("Failed to normalize endpoint URL.")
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
