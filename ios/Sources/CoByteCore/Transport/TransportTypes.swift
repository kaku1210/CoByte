import CryptoKit
import Foundation

/// Canonical 36-byte UTF-8 UUID string matching `transport.ts` request framing.
public struct DeviceUUID: RawRepresentable, Hashable, Codable, Sendable {
    public static let utf8ByteCount = 36

    public let rawValue: String

    /// Generates a canonical lowercase 36-character UUID string matching WebCrypto `crypto.randomUUID()`.
    public init(uuid: Foundation.UUID = Foundation.UUID()) {
        self.rawValue = uuid.uuidString.lowercased()
    }

    public init?(rawValue: String) {
        guard rawValue.utf8.count == Self.utf8ByteCount else { return nil }
        self.rawValue = rawValue
    }

    public var utf8Data: Data {
        Data(rawValue.utf8)
    }
}

/// 12-byte AES-GCM IV / request nonce matching `remote.ts` and `transport.ts`.
public struct Nonce: RawRepresentable, Hashable, Codable, Sendable {
    public static let byteCount = 12

    public let rawValue: Data

    public init?(rawValue: Data) {
        guard rawValue.count == Self.byteCount else { return nil }
        self.rawValue = Data(rawValue)
    }

    public init?(base64URLEncoded string: String) {
        guard let decoded = Data(base64URLEncoded: string) else { return nil }
        self.init(rawValue: decoded)
    }

    private init(unchecked data: Data) {
        self.rawValue = data
    }

    /// Generates a cryptographically secure random 12-byte GCM nonce.
    public static func random() -> Nonce {
        Nonce(unchecked: Data(AES.GCM.Nonce()))
    }

    public var base64URLEncodedString: String {
        rawValue.base64URLEncodedString()
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let encoded = try container.decode(String.self)
        guard let nonce = Nonce(base64URLEncoded: encoded) else {
            throw DecodingError.dataCorruptedError(
                in: container,
                debugDescription: "Expected base64url-encoded 12-byte nonce."
            )
        }
        self = nonce
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(base64URLEncodedString)
    }
}

/// Validation errors raised when constructing binary transport frames.
public enum FrameValidationError: Swift.Error, Equatable, Sendable, CoByteLocalizableError {
    case invalidDeviceId
    case invalidNonce
    case invalidProofLength(expected: Int, actual: Int)
    case payloadTooShort(minimum: Int, actual: Int)
    case invalidBase64URL

    public func errorDescription(in locale: ResolvedAppLocale) -> String {
        switch self {
        case .invalidDeviceId:
            return L10n.tr(
                "Invalid device identifier in transport frame.",
                zh: "传输帧中的设备标识无效。",
                locale: locale
            )
        case .invalidNonce:
            return L10n.tr(
                "Invalid nonce in transport frame.",
                zh: "传输帧中的随机数（nonce）无效。",
                locale: locale
            )
        case .invalidProofLength(let expected, let actual):
            return L10n.tr(
                "Invalid signature proof length (expected \(expected) bytes, got \(actual)).",
                zh: "签名证明长度无效（期望 \(expected) 字节，实际 \(actual) 字节）。",
                locale: locale
            )
        case .payloadTooShort(let minimum, let actual):
            return L10n.tr(
                "Transport payload is too short (minimum \(minimum) bytes, got \(actual)).",
                zh: "传输负载长度不足（至少需要 \(minimum) 字节，实际 \(actual) 字节）。",
                locale: locale
            )
        case .invalidBase64URL:
            return L10n.tr(
                "Invalid base64url data in transport frame.",
                zh: "传输帧包含无效的 base64url 数据。",
                locale: locale
            )
        }
    }
}
