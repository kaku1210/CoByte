import CryptoKit
import Foundation

public extension Data {
    /// Encodes bytes as unpadded base64url (`-` and `_`, no `=`), matching `packages/surface-bridge/src/remote.ts`.
    func base64URLEncodedString() -> String {
        base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    /// Decodes a non-empty unpadded base64url string matching `fromBase64url` in `remote.ts`.
    init?(base64URLEncoded string: String) {
        guard !string.isEmpty else { return nil }
        for scalar in string.unicodeScalars {
            let value = scalar.value
            let isValid =
                (value >= 0x41 && value <= 0x5A) // A-Z
                || (value >= 0x61 && value <= 0x7A) // a-z
                || (value >= 0x30 && value <= 0x39) // 0-9
                || value == 0x2D // -
                || value == 0x5F // _
            if !isValid {
                return nil
            }
        }
        let remainder = string.count % 4
        if remainder == 1 {
            return nil
        }
        var base64 = string
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        if remainder == 2 {
            base64.append("==")
        } else if remainder == 3 {
            base64.append("=")
        }
        guard let decoded = Data(base64Encoded: base64) else {
            return nil
        }
        self = decoded
    }
}

/// Deterministic compact JSON array serializer matching JavaScript `JSON.stringify`
/// (no whitespace, no escaped `/`, RFC 8259 control escapes, exact base-10 UInt64).
internal enum CanonicalJSON {
    enum Value {
        case string(String)
        case uint64(UInt64)
    }

    static func encodeArray(_ values: [Value]) -> Data {
        var output = "["
        for (index, value) in values.enumerated() {
            if index > 0 {
                output.append(",")
            }
            switch value {
            case .string(let text):
                encodeString(text, into: &output)
            case .uint64(let number):
                output.append(String(number))
            }
        }
        output.append("]")
        return Data(output.utf8)
    }

    private static func encodeString(_ text: String, into output: inout String) {
        output.append("\"")
        for scalar in text.unicodeScalars {
            switch scalar.value {
            case 0x22: output.append("\\\"")
            case 0x5C: output.append("\\\\")
            case 0x08: output.append("\\b")
            case 0x09: output.append("\\t")
            case 0x0A: output.append("\\n")
            case 0x0C: output.append("\\f")
            case 0x0D: output.append("\\r")
            case 0x00..<0x20:
                let hex = String(scalar.value, radix: 16, uppercase: false)
                output.append("\\u00")
                if hex.count < 2 {
                    output.append("0")
                }
                output.append(hex)
            default:
                output.unicodeScalars.append(scalar)
            }
        }
        output.append("\"")
    }
}

/// Pairing invitation extracted from a remote pairing URL fragment.
public struct RemoteInvite: Codable, Equatable, Sendable {
    public let code: String
    public let hostKey: String
    public let signingKey: String
    public let expiresAt: UInt64

    public init(code: String, hostKey: String, signingKey: String, expiresAt: UInt64) {
        self.code = code
        self.hostKey = hostKey
        self.signingKey = signingKey
        self.expiresAt = expiresAt
    }
}

/// Client-to-host pairing handshake message (`cobyte.pair.v1`).
public struct PairHello: Codable, Equatable, Sendable {
    public let kind: String
    public let clientKey: String
    public let deviceKey: String
    public let deviceId: String
    public let proof: String

    public init(
        kind: String = "hello",
        clientKey: String,
        deviceKey: String,
        deviceId: String,
        proof: String
    ) {
        self.kind = kind
        self.clientKey = clientKey
        self.deviceKey = deviceKey
        self.deviceId = deviceId
        self.proof = proof
    }
}

/// Paired client-side E2EE session holding directional AES-256-GCM keys and device identity.
public struct RemoteSession {
    public let deviceId: String
    public let signingKey: String
    public let writeKey: SymmetricKey
    public let readKey: SymmetricKey
    public let identity: P256.Signing.PrivateKey

    public init(
        deviceId: String,
        signingKey: String,
        writeKey: SymmetricKey,
        readKey: SymmetricKey,
        identity: P256.Signing.PrivateKey
    ) {
        self.deviceId = deviceId
        self.signingKey = signingKey
        self.writeKey = writeKey
        self.readKey = readKey
        self.identity = identity
    }
}

/// Wire JSON representation of a signed encrypted request (`cobyte.req.v1`).
public struct RemoteRequest: Codable, Equatable, Sendable {
    public let kind: String
    public let deviceId: String
    public let nonce: String
    public let time: UInt64
    public let body: String
    public let proof: String

    public init(
        kind: String = "req",
        deviceId: String,
        nonce: String,
        time: UInt64,
        body: String,
        proof: String
    ) {
        self.kind = kind
        self.deviceId = deviceId
        self.nonce = nonce
        self.time = time
        self.body = body
        self.proof = proof
    }

    public init(
        deviceId: DeviceUUID,
        nonce: Nonce,
        timestampMs: UInt64,
        body: Data,
        proof: Data
    ) {
        self.init(
            kind: "req",
            deviceId: deviceId.rawValue,
            nonce: nonce.base64URLEncodedString,
            time: timestampMs,
            body: body.base64URLEncodedString(),
            proof: proof.base64URLEncodedString()
        )
    }
}

/// Wire JSON representation of an encrypted reply (`cobyte.reply.v1`).
public struct RemoteReply: Codable, Equatable, Sendable {
    public let iv: String
    public let body: String

    public init(iv: String, body: String) {
        self.iv = iv
        self.body = body
    }

    public init(nonce: Nonce, body: Data) {
        self.init(iv: nonce.base64URLEncodedString, body: body.base64URLEncodedString())
    }
}
