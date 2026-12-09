import CryptoKit
import Foundation

public enum Envelope {
    public enum Error: Swift.Error, Equatable, Sendable, CoByteLocalizableError {
        case requiresAES256Key
        case invalidCiphertext
        case invalidNonce
        case invalidSignature
        case invalidReply

        public func errorDescription(in locale: ResolvedAppLocale) -> String {
            switch self {
            case .requiresAES256Key:
                return L10n.tr(
                    "Encryption requires a 256-bit AES key.",
                    zh: "加密操作需要 256 位 AES 密钥。",
                    locale: locale
                )
            case .invalidCiphertext:
                return L10n.tr(
                    "Encrypted envelope ciphertext is invalid.",
                    zh: "加密信封密文无效。",
                    locale: locale
                )
            case .invalidNonce:
                return L10n.tr(
                    "Encrypted envelope nonce is invalid.",
                    zh: "加密信封随机数（nonce）无效。",
                    locale: locale
                )
            case .invalidSignature:
                return L10n.tr(
                    "Encrypted envelope signature verification failed.",
                    zh: "加密信封签名验证失败。",
                    locale: locale
                )
            case .invalidReply:
                return L10n.tr(
                    "Encrypted reply envelope could not be authenticated.",
                    zh: "无法验证加密回复信封。",
                    locale: locale
                )
            }
        }
    }

    public static let nonceByteCount = Nonce.byteCount
    public static let tagByteCount = 16

    /// Builds canonical UTF-8 JSON AAD for `cobyte.req.v1` matching `remote.ts`:
    /// `["cobyte.req.v1", deviceId, base64url(nonce), timestampMs]`.
    public static func requestAssociatedData(
        deviceId: String,
        nonce: Nonce,
        timestampMs: UInt64
    ) -> Data {
        requestAssociatedData(
            deviceId: deviceId,
            nonceBase64URL: nonce.base64URLEncodedString,
            timestampMs: timestampMs
        )
    }

    /// Overload accepting a base64url-encoded 12-byte nonce string directly.
    public static func requestAssociatedData(
        deviceId: String,
        nonceBase64URL: String,
        timestampMs: UInt64
    ) -> Data {
        CanonicalJSON.encodeArray([
            .string("cobyte.req.v1"),
            .string(deviceId),
            .string(nonceBase64URL),
            .uint64(timestampMs),
        ])
    }

    /// Alias for `requestAssociatedData(deviceId:nonce:timestampMs:)`.
    public static func associatedData(
        deviceId: String,
        nonce: Nonce,
        timestampMs: UInt64
    ) -> Data {
        requestAssociatedData(deviceId: deviceId, nonce: nonce, timestampMs: timestampMs)
    }

    /// Builds canonical UTF-8 JSON AAD for `cobyte.reply.v1` matching `remote.ts`
    /// (`["cobyte.reply.v1", ...header(wire)]`):
    /// `["cobyte.reply.v1", "cobyte.req.v1", deviceId, base64url(nonce), timestampMs]`.
    public static func replyAssociatedData(
        deviceId: String,
        nonce: Nonce,
        timestampMs: UInt64
    ) -> Data {
        replyAssociatedData(
            deviceId: deviceId,
            nonceBase64URL: nonce.base64URLEncodedString,
            timestampMs: timestampMs
        )
    }

    /// Overload accepting the originating request's base64url-encoded nonce string directly.
    public static func replyAssociatedData(
        deviceId: String,
        nonceBase64URL: String,
        timestampMs: UInt64
    ) -> Data {
        CanonicalJSON.encodeArray([
            .string("cobyte.reply.v1"),
            .string("cobyte.req.v1"),
            .string(deviceId),
            .string(nonceBase64URL),
            .uint64(timestampMs),
        ])
    }

    /// Encrypts with AES-256-GCM and returns `12-byte IV || ciphertext || 16-byte tag`.
    public static func encrypt(
        _ plaintext: Data,
        using key: SymmetricKey,
        nonce: Nonce? = nil,
        authenticating aad: Data
    ) throws -> Data {
        guard key.bitCount == 256 else { throw Error.requiresAES256Key }
        let gcmNonce = try nonce.map { try AES.GCM.Nonce(data: $0.rawValue) }
        let box = try AES.GCM.seal(plaintext, using: key, nonce: gcmNonce, authenticating: aad)
        return Data(box.nonce) + box.ciphertext + box.tag
    }

    /// Decrypts combined `12-byte IV || ciphertext || 16-byte tag` with AES-256-GCM.
    public static func decrypt(
        _ body: Data,
        using key: SymmetricKey,
        authenticating aad: Data
    ) throws -> Data {
        guard key.bitCount == 256 else { throw Error.requiresAES256Key }
        guard body.count >= nonceByteCount + tagByteCount else { throw Error.invalidCiphertext }
        let box = try AES.GCM.SealedBox(combined: body)
        return try AES.GCM.open(box, using: key, authenticating: aad)
    }

    /// Encrypts with an explicit 12-byte IV and returns detached `ciphertext || 16-byte tag`
    /// matching `remote.ts` request/reply bodies and `0xc1`/`0xc2` frame payloads.
    public static func encryptDetached(
        _ plaintext: Data,
        using key: SymmetricKey,
        nonce: Nonce,
        authenticating aad: Data
    ) throws -> Data {
        guard key.bitCount == 256 else { throw Error.requiresAES256Key }
        let gcmNonce = try AES.GCM.Nonce(data: nonce.rawValue)
        let box = try AES.GCM.seal(plaintext, using: key, nonce: gcmNonce, authenticating: aad)
        return box.ciphertext + box.tag
    }

    /// Decrypts detached `ciphertext || 16-byte tag` with an explicit 12-byte IV.
    public static func decryptDetached(
        _ ciphertextAndTag: Data,
        using key: SymmetricKey,
        nonce: Nonce,
        authenticating aad: Data
    ) throws -> Data {
        guard key.bitCount == 256 else { throw Error.requiresAES256Key }
        guard ciphertextAndTag.count >= tagByteCount else { throw Error.invalidCiphertext }
        let gcmNonce = try AES.GCM.Nonce(data: nonce.rawValue)
        let splitIndex = ciphertextAndTag.index(ciphertextAndTag.endIndex, offsetBy: -tagByteCount)
        let ciphertext = ciphertextAndTag[ciphertextAndTag.startIndex..<splitIndex]
        let tag = ciphertextAndTag[splitIndex..<ciphertextAndTag.endIndex]
        let box = try AES.GCM.SealedBox(nonce: gcmNonce, ciphertext: ciphertext, tag: tag)
        return try AES.GCM.open(box, using: key, authenticating: aad)
    }

    /// Encrypts and signs a request matching `sealRequest` in `remote.ts`.
    public static func sealRequest(
        session: RemoteSession,
        plaintext: Data,
        timestampMs: UInt64,
        nonce: Nonce = .random()
    ) throws -> RemoteRequest {
        let aad = requestAssociatedData(
            deviceId: session.deviceId,
            nonce: nonce,
            timestampMs: timestampMs
        )
        let body = try encryptDetached(
            plaintext,
            using: session.writeKey,
            nonce: nonce,
            authenticating: aad
        )
        let proof = try PoP.sign(
            deviceId: session.deviceId,
            nonce: nonce,
            timestampMs: timestampMs,
            body: body,
            using: session.identity
        )
        return RemoteRequest(
            kind: "req",
            deviceId: session.deviceId,
            nonce: nonce.base64URLEncodedString,
            time: timestampMs,
            body: body.base64URLEncodedString(),
            proof: proof.base64URLEncodedString()
        )
    }

    /// Verifies PoP and decrypts a request matching `openRequest` in `remote.ts`.
    public static func openRequest(
        readKey: SymmetricKey,
        identityPublicKey: P256.Signing.PublicKey,
        request: RemoteRequest
    ) throws -> Data {
        guard PoP.verify(request, using: identityPublicKey) else {
            throw Error.invalidSignature
        }
        guard let nonce = Nonce(base64URLEncoded: request.nonce) else {
            throw Error.invalidNonce
        }
        guard let body = Data(base64URLEncoded: request.body) else {
            throw Error.invalidCiphertext
        }
        let aad = requestAssociatedData(
            deviceId: request.deviceId,
            nonceBase64URL: request.nonce,
            timestampMs: request.time
        )
        return try decryptDetached(body, using: readKey, nonce: nonce, authenticating: aad)
    }

    /// Encrypts a reply bound to its originating request matching `sealReply` in `remote.ts`.
    public static func sealReply(
        writeKey: SymmetricKey,
        request: RemoteRequest,
        plaintext: Data,
        iv: Nonce = .random()
    ) throws -> RemoteReply {
        let aad = replyAssociatedData(
            deviceId: request.deviceId,
            nonceBase64URL: request.nonce,
            timestampMs: request.time
        )
        let body = try encryptDetached(plaintext, using: writeKey, nonce: iv, authenticating: aad)
        return RemoteReply(nonce: iv, body: body)
    }

    /// Decrypts a reply bound to its originating request matching `openReply` in `remote.ts`.
    public static func openReply(
        readKey: SymmetricKey,
        request: RemoteRequest,
        reply: RemoteReply
    ) throws -> Data {
        guard let iv = Nonce(base64URLEncoded: reply.iv),
              let body = Data(base64URLEncoded: reply.body)
        else {
            throw Error.invalidReply
        }
        let aad = replyAssociatedData(
            deviceId: request.deviceId,
            nonceBase64URL: request.nonce,
            timestampMs: request.time
        )
        return try decryptDetached(body, using: readKey, nonce: iv, authenticating: aad)
    }

    /// Convenience overload decrypting a reply with a client `RemoteSession`.
    public static func openReply(
        session: RemoteSession,
        request: RemoteRequest,
        reply: RemoteReply
    ) throws -> Data {
        try openReply(readKey: session.readKey, request: request, reply: reply)
    }
}
