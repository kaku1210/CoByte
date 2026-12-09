import CryptoKit
import Foundation

public enum KeyDerivation {
    public enum Error: Swift.Error, Equatable, Sendable, CoByteLocalizableError {
        case invalidPublicKeyEncoding
        case invalidPairProof

        public func errorDescription(in locale: ResolvedAppLocale) -> String {
            switch self {
            case .invalidPublicKeyEncoding:
                return L10n.tr(
                    "Invalid public key encoding during pairing handshake.",
                    zh: "配对握手期间的公钥编码无效。",
                    locale: locale
                )
            case .invalidPairProof:
                return L10n.tr(
                    "Invalid cryptographic pairing proof.",
                    zh: "加密配对证明无效。",
                    locale: locale
                )
            }
        }
    }

    public static let requestInfo = Data("request".utf8)
    public static let replyInfo = Data("reply".utf8)
    public static let sasInfo = Data("sas".utf8)
    public static let aes256KeyByteCount = 32
    public static let sasByteCount = 4

    /// Directional keys and SAS produced by a `cobyte.pair.v1` handshake.
    public struct PairKeys {
        public let requestKey: SymmetricKey
        public let replyKey: SymmetricKey
        public let sasBytes: Data
        public let sas: String
        public let transcript: Data
        public let salt: Data

        public init(
            requestKey: SymmetricKey,
            replyKey: SymmetricKey,
            sasBytes: Data,
            sas: String,
            transcript: Data,
            salt: Data
        ) {
            self.requestKey = requestKey
            self.replyKey = replyKey
            self.sasBytes = sasBytes
            self.sas = sas
            self.transcript = transcript
            self.salt = salt
        }
    }

    /// Client-side output of `beginPair`, matching `remote.ts`.
    public struct PairResult {
        public let session: RemoteSession
        public let hello: PairHello
        public let sas: String
        public let sasBytes: Data
        public let transcript: Data
        public let salt: Data

        /// Human-readable RFC 4648 unpadded Base32 representation of `sasBytes`.
        public var sasBase32: String {
            KeyDerivation.formatSASBase32(from: sasBytes)
        }

        /// Human-readable Base64 representation of `sasBytes`.
        public var sasBase64: String {
            sasBytes.base64EncodedString()
        }

        public init(
            session: RemoteSession,
            hello: PairHello,
            sas: String,
            sasBytes: Data,
            transcript: Data,
            salt: Data
        ) {
            self.session = session
            self.hello = hello
            self.sas = sas
            self.sasBytes = sasBytes
            self.transcript = transcript
            self.salt = salt
        }
    }

    /// Generates an ephemeral P-256 ECDH private key.
    public static func generateKeyAgreementPrivateKey() -> P256.KeyAgreement.PrivateKey {
        P256.KeyAgreement.PrivateKey()
    }

    /// Exports a P-256 key-agreement public key as unpadded base64url SPKI DER (`exportKey("spki")`).
    public static func spkiBase64URL(for publicKey: P256.KeyAgreement.PublicKey) -> String {
        publicKey.derRepresentation.base64URLEncodedString()
    }

    /// Exports a P-256 signing public key as unpadded base64url SPKI DER (`exportKey("spki")`).
    public static func spkiBase64URL(for publicKey: P256.Signing.PublicKey) -> String {
        publicKey.derRepresentation.base64URLEncodedString()
    }

    /// Imports a P-256 key-agreement public key from unpadded base64url SPKI DER.
    public static func keyAgreementPublicKey(spkiBase64URL: String) throws -> P256.KeyAgreement.PublicKey {
        guard let der = Data(base64URLEncoded: spkiBase64URL) else {
            throw Error.invalidPublicKeyEncoding
        }
        return try P256.KeyAgreement.PublicKey(derRepresentation: der)
    }

    /// Imports a P-256 signing public key from unpadded base64url SPKI DER.
    public static func signingPublicKey(spkiBase64URL: String) throws -> P256.Signing.PublicKey {
        guard let der = Data(base64URLEncoded: spkiBase64URL) else {
            throw Error.invalidPublicKeyEncoding
        }
        return try P256.Signing.PublicKey(derRepresentation: der)
    }

    /// Performs ECDH P-256 key agreement.
    public static func sharedSecret(
        privateKey: P256.KeyAgreement.PrivateKey,
        publicKey: P256.KeyAgreement.PublicKey
    ) throws -> SharedSecret {
        try privateKey.sharedSecretFromKeyAgreement(with: publicKey)
    }

    /// Performs ECDH P-256 key agreement using a remote base64url SPKI public key.
    public static func sharedSecret(
        privateKey: P256.KeyAgreement.PrivateKey,
        remoteSPKIBase64URL: String
    ) throws -> SharedSecret {
        let remotePublicKey = try keyAgreementPublicKey(spkiBase64URL: remoteSPKIBase64URL)
        return try sharedSecret(privateKey: privateKey, publicKey: remotePublicKey)
    }

    /// Derives `outputByteCount` bytes using HKDF-SHA256 with the supplied salt and info.
    public static func deriveKey(
        from material: SymmetricKey,
        salt: Data,
        info: Data,
        outputByteCount: Int
    ) -> SymmetricKey {
        HKDF<SHA256>.deriveKey(
            inputKeyMaterial: material,
            salt: salt,
            info: info,
            outputByteCount: outputByteCount
        )
    }

    /// Derives 32 bytes from caller-supplied key material, salt, and context.
    public static func deriveAES256Key(
        from material: SymmetricKey,
        salt: Data,
        info: Data
    ) -> SymmetricKey {
        deriveKey(from: material, salt: salt, info: info, outputByteCount: aes256KeyByteCount)
    }

    /// Derives the 32-byte `toHost` AES-256-GCM key (`info = "request"`) from an ECDH shared secret.
    public static func deriveRequestKey(from sharedSecret: SharedSecret, salt: Data) -> SymmetricKey {
        sharedSecret.hkdfDerivedSymmetricKey(
            using: SHA256.self,
            salt: salt,
            sharedInfo: requestInfo,
            outputByteCount: aes256KeyByteCount
        )
    }

    /// Derives the 32-byte `toHost` AES-256-GCM key (`info = "request"`) from raw key material.
    public static func deriveRequestKey(from material: SymmetricKey, salt: Data) -> SymmetricKey {
        deriveAES256Key(from: material, salt: salt, info: requestInfo)
    }

    /// Derives the 32-byte `toClient` AES-256-GCM key (`info = "reply"`) from an ECDH shared secret.
    public static func deriveReplyKey(from sharedSecret: SharedSecret, salt: Data) -> SymmetricKey {
        sharedSecret.hkdfDerivedSymmetricKey(
            using: SHA256.self,
            salt: salt,
            sharedInfo: replyInfo,
            outputByteCount: aes256KeyByteCount
        )
    }

    /// Derives the 32-byte `toClient` AES-256-GCM key (`info = "reply"`) from raw key material.
    public static func deriveReplyKey(from material: SymmetricKey, salt: Data) -> SymmetricKey {
        deriveAES256Key(from: material, salt: salt, info: replyInfo)
    }

    /// Derives the 4-byte SAS code bytes (`info = "sas"`) from an ECDH shared secret.
    public static func deriveSASBytes(from sharedSecret: SharedSecret, salt: Data) -> Data {
        let key = sharedSecret.hkdfDerivedSymmetricKey(
            using: SHA256.self,
            salt: salt,
            sharedInfo: sasInfo,
            outputByteCount: sasByteCount
        )
        return key.withUnsafeBytes { Data($0) }
    }

    /// Derives the 4-byte SAS code bytes (`info = "sas"`) from raw key material.
    public static func deriveSASBytes(from material: SymmetricKey, salt: Data) -> Data {
        let key = deriveKey(from: material, salt: salt, info: sasInfo, outputByteCount: sasByteCount)
        return key.withUnsafeBytes { Data($0) }
    }

    /// Derives the 6-digit zero-padded SAS string from an ECDH shared secret.
    public static func deriveSAS(from sharedSecret: SharedSecret, salt: Data) -> String {
        formatSAS(from: deriveSASBytes(from: sharedSecret, salt: salt))
    }

    /// Derives the 6-digit zero-padded SAS string from raw key material.
    public static func deriveSAS(from material: SymmetricKey, salt: Data) -> String {
        formatSAS(from: deriveSASBytes(from: material, salt: salt))
    }

    /// Converts 4 big-endian bytes into the 6-digit zero-padded SAS decimal string (`u32be % 1_000_000`).
    public static func formatSAS(from bytes: Data) -> String {
        precondition(bytes.count >= sasByteCount, "SAS formatting requires at least 4 bytes")
        let base = bytes.startIndex
        let value =
            (UInt32(bytes[base]) << 24)
            | (UInt32(bytes[base + 1]) << 16)
            | (UInt32(bytes[base + 2]) << 8)
            | UInt32(bytes[base + 3])
        let code = value % 1_000_000
        let digits = String(code)
        if digits.count >= 6 {
            return digits
        }
        return String(repeating: "0", count: 6 - digits.count) + digits
    }

    /// Encodes raw SAS bytes as RFC 4648 unpadded uppercase Base32 (`A-Z`, `2-7`).
    public static func formatSASBase32(from bytes: Data) -> String {
        guard !bytes.isEmpty else { return "" }
        let alphabet = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")
        var output = ""
        output.reserveCapacity((bytes.count * 8 + 4) / 5)
        var buffer: UInt32 = 0
        var bitsLeft = 0
        for byte in bytes {
            buffer = ((buffer & 0x0F) << 8) | UInt32(byte)
            bitsLeft += 8
            while bitsLeft >= 5 {
                bitsLeft -= 5
                let index = Int((buffer >> bitsLeft) & 0x1F)
                output.append(alphabet[index])
            }
        }
        if bitsLeft > 0 {
            let index = Int((buffer << (5 - bitsLeft)) & 0x1F)
            output.append(alphabet[index])
        }
        return output
    }

    /// Encodes raw SAS bytes as standard Base64.
    public static func formatSASBase64(from bytes: Data) -> String {
        bytes.base64EncodedString()
    }

    /// Builds canonical `cobyte.pair.v1` transcript JSON bytes matching `remote.ts`:
    /// `["cobyte.pair.v1", hostKey, signingKey, clientKey, deviceKey, deviceId]`.
    public static func pairTranscript(
        hostKey: String,
        signingKey: String,
        clientKey: String,
        deviceKey: String,
        deviceId: String
    ) -> Data {
        CanonicalJSON.encodeArray([
            .string("cobyte.pair.v1"),
            .string(hostKey),
            .string(signingKey),
            .string(clientKey),
            .string(deviceKey),
            .string(deviceId),
        ])
    }

    /// Computes the 32-byte pairing HKDF salt matching `remote.ts`:
    /// `SHA256(UTF8(JSON([inviteCode, base64url(SHA256(transcript))])))`.
    public static func pairSalt(inviteCode: String, transcript: Data) -> Data {
        let transcriptDigest = Data(SHA256.hash(data: transcript))
        let saltInput = CanonicalJSON.encodeArray([
            .string(inviteCode),
            .string(transcriptDigest.base64URLEncodedString()),
        ])
        return Data(SHA256.hash(data: saltInput))
    }

    /// Derives `toHost` (`request`), `toClient` (`reply`), and 6-digit SAS for a `cobyte.pair.v1` handshake.
    public static func derivePairKeys(
        invite: RemoteInvite,
        clientKey: String,
        deviceKey: String,
        deviceId: String,
        localPrivateKey: P256.KeyAgreement.PrivateKey,
        remotePublicKeySPKI: String
    ) throws -> PairKeys {
        let secret = try sharedSecret(
            privateKey: localPrivateKey,
            remoteSPKIBase64URL: remotePublicKeySPKI
        )
        let transcript = pairTranscript(
            hostKey: invite.hostKey,
            signingKey: invite.signingKey,
            clientKey: clientKey,
            deviceKey: deviceKey,
            deviceId: deviceId
        )
        let salt = pairSalt(inviteCode: invite.code, transcript: transcript)
        let requestKey = deriveRequestKey(from: secret, salt: salt)
        let replyKey = deriveReplyKey(from: secret, salt: salt)
        let sasBytes = deriveSASBytes(from: secret, salt: salt)
        let sas = formatSAS(from: sasBytes)
        return PairKeys(
            requestKey: requestKey,
            replyKey: replyKey,
            sasBytes: sasBytes,
            sas: sas,
            transcript: transcript,
            salt: salt
        )
    }

    /// Performs client-side pairing matching `beginPair` in `remote.ts`.
    public static func beginPair(
        invite: RemoteInvite,
        deviceId: DeviceUUID = DeviceUUID(),
        exchangeKey: P256.KeyAgreement.PrivateKey = P256.KeyAgreement.PrivateKey(),
        identityKey: P256.Signing.PrivateKey = P256.Signing.PrivateKey(),
        proofNonce: Nonce = .random()
    ) throws -> PairResult {
        let clientKey = spkiBase64URL(for: exchangeKey.publicKey)
        let deviceKey = spkiBase64URL(for: identityKey.publicKey)
        let derived = try derivePairKeys(
            invite: invite,
            clientKey: clientKey,
            deviceKey: deviceKey,
            deviceId: deviceId.rawValue,
            localPrivateKey: exchangeKey,
            remotePublicKeySPKI: invite.hostKey
        )
        let proofBytes = try Envelope.encrypt(
            Data(),
            using: derived.requestKey,
            nonce: proofNonce,
            authenticating: derived.transcript
        )
        let hello = PairHello(
            kind: "hello",
            clientKey: clientKey,
            deviceKey: deviceKey,
            deviceId: deviceId.rawValue,
            proof: proofBytes.base64URLEncodedString()
        )
        let session = RemoteSession(
            deviceId: deviceId.rawValue,
            signingKey: invite.signingKey,
            writeKey: derived.requestKey,
            readKey: derived.replyKey,
            identity: identityKey
        )
        return PairResult(
            session: session,
            hello: hello,
            sas: derived.sas,
            sasBytes: derived.sasBytes,
            transcript: derived.transcript,
            salt: derived.salt
        )
    }

    /// Verifies a 28-byte pairing proof (`12B IV || 16B tag` over empty plaintext, AAD = transcript).
    public static func verifyPairProof(
        _ proofBase64URL: String,
        using requestKey: SymmetricKey,
        transcript: Data
    ) throws {
        guard let proofBytes = Data(base64URLEncoded: proofBase64URL),
              proofBytes.count == Envelope.nonceByteCount + Envelope.tagByteCount
        else {
            throw Error.invalidPairProof
        }
        let plaintext = try Envelope.decrypt(proofBytes, using: requestKey, authenticating: transcript)
        guard plaintext.isEmpty else {
            throw Error.invalidPairProof
        }
    }
}
