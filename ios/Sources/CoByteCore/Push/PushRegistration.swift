import Foundation

/// Apple APNs push environment matching `plugins/plugin-remote-gateway/src/apns.ts`.
public enum APNsEnvironment: String, Codable, Equatable, Hashable, Sendable {
    case production
    case sandbox
}

/// Device APNs token lifecycle state reported by the PC host gateway.
public enum PushTokenStatus: String, Codable, Equatable, Hashable, Sendable {
    case registered
    case pushTokenInvalid = "push_token_invalid"
    case none
}

/// Decrypted reply returned by `push.register` / `push.revoke` RPCs.
public struct PushRegistrationReply: Codable, Equatable, Sendable {
    public let ok: Bool
    public let status: PushTokenStatus?
    public let apnsEnv: APNsEnvironment?

    public init(
        ok: Bool,
        status: PushTokenStatus? = nil,
        apnsEnv: APNsEnvironment? = nil
    ) {
        self.ok = ok
        self.status = status
        self.apnsEnv = apnsEnv
    }
}

/// Validation errors raised when preparing APNs device token registration payloads.
public enum PushRegistrationError: Swift.Error, Equatable, Sendable, CoByteLocalizableError {
    case invalidDeviceToken
    case invalidBundleId

    public func errorDescription(in locale: ResolvedAppLocale) -> String {
        switch self {
        case .invalidDeviceToken:
            return L10n.tr(
                "Invalid APNs device token format.",
                zh: "APNs 设备令牌格式无效。",
                locale: locale
            )
        case .invalidBundleId:
            return L10n.tr(
                "Invalid application bundle identifier.",
                zh: "无效的应用 Bundle ID。",
                locale: locale
            )
        }
    }
}

/// Helpers for validating APNs device tokens and building `push.register` / `push.revoke` E2EE RPC params.
public enum PushRegistration {
    /// Encodes raw `deviceToken` bytes returned by `UIApplicationDelegate` as a lowercase hex string.
    public static func formatDeviceToken(_ data: Data) -> String {
        data.map { String(format: "%02x", $0) }.joined()
    }

    /// Validates and normalizes an APNs hex device token (even-length lowercase hex, 64–256 chars).
    public static func validateDeviceToken(_ raw: String) throws -> String {
        let normalized = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard normalized.count >= 64, normalized.count <= 256, normalized.count % 2 == 0 else {
            throw PushRegistrationError.invalidDeviceToken
        }
        for scalar in normalized.unicodeScalars {
            let v = scalar.value
            let isHex = (v >= 0x30 && v <= 0x39) || (v >= 0x61 && v <= 0x66)
            if !isHex {
                throw PushRegistrationError.invalidDeviceToken
            }
        }
        return normalized
    }

    /// Validates an Apple bundle identifier (`[A-Za-z0-9][A-Za-z0-9.-]*[A-Za-z0-9]`, 3–128 chars).
    public static func validateBundleId(_ raw: String) throws -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count >= 3, trimmed.count <= 128 else {
            throw PushRegistrationError.invalidBundleId
        }
        let scalars = Array(trimmed.unicodeScalars)
        guard let first = scalars.first, let last = scalars.last else {
            throw PushRegistrationError.invalidBundleId
        }
        let isAlphaNum: (UnicodeScalar) -> Bool = { scalar in
            let v = scalar.value
            return (v >= 0x30 && v <= 0x39)
                || (v >= 0x41 && v <= 0x5A)
                || (v >= 0x61 && v <= 0x7A)
        }
        guard isAlphaNum(first), isAlphaNum(last) else {
            throw PushRegistrationError.invalidBundleId
        }
        for scalar in scalars {
            let v = scalar.value
            let allowed = isAlphaNum(scalar) || v == 0x2E || v == 0x2D
            if !allowed {
                throw PushRegistrationError.invalidBundleId
            }
        }
        return trimmed
    }

    /// Builds `push.register` E2EE RPC parameters matching `plugins/plugin-remote-gateway/src/index.ts`.
    public static func registerParams(
        apnsToken: String,
        environment: APNsEnvironment,
        bundleId: String
    ) throws -> [String: RelayJSONValue] {
        let token = try validateDeviceToken(apnsToken)
        let validBundleId = try validateBundleId(bundleId)
        return [
            "apnsToken": .string(token),
            "apnsEnv": .string(environment.rawValue),
            "bundleId": .string(validBundleId),
        ]
    }

    /// Builds `push.revoke` E2EE RPC parameters.
    public static func revokeParams() -> [String: RelayJSONValue] {
        [:]
    }
}

public extension RelayClientConnector {
    /// Registers an APNs device token over the E2EE channel (`push.register`).
    func registerAPNsToken(
        _ tokenData: Data,
        environment: APNsEnvironment = .production,
        bundleId: String
    ) async throws -> PushRegistrationReply {
        let hexToken = PushRegistration.formatDeviceToken(tokenData)
        return try await registerAPNsToken(
            hexToken: hexToken,
            environment: environment,
            bundleId: bundleId
        )
    }

    /// Registers a hex-encoded APNs device token over the E2EE channel (`push.register`).
    func registerAPNsToken(
        hexToken: String,
        environment: APNsEnvironment = .production,
        bundleId: String
    ) async throws -> PushRegistrationReply {
        let params = try PushRegistration.registerParams(
            apnsToken: hexToken,
            environment: environment,
            bundleId: bundleId
        )
        return try await sendRequest(
            op: "push.register",
            params: params,
            as: PushRegistrationReply.self
        )
    }

    /// Revokes the current device's APNs token on the PC host (`push.revoke`).
    func revokeAPNsToken() async throws -> PushRegistrationReply {
        try await sendRequest(
            op: "push.revoke",
            params: PushRegistration.revokeParams(),
            as: PushRegistrationReply.self
        )
    }
}
