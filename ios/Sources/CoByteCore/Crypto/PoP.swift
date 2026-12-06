import CryptoKit
import Foundation

public enum PoP {
    public static let signatureByteCount = 64

    /// Builds canonical UTF-8 JSON bytes signed for `cobyte.req.v1` PoP matching `remote.ts`:
    /// `["cobyte.req.v1", deviceId, base64url(nonce), timestampMs, base64url(body)]`.
    public static func requestSigningInput(
        deviceId: String,
        nonceBase64URL: String,
        timestampMs: UInt64,
        bodyBase64URL: String
    ) -> Data {
        CanonicalJSON.encodeArray([
            .string("cobyte.req.v1"),
            .string(deviceId),
            .string(nonceBase64URL),
            .uint64(timestampMs),
            .string(bodyBase64URL),
        ])
    }

    public static func requestSigningInput(
        deviceId: String,
        nonce: Nonce,
        timestampMs: UInt64,
        body: Data
    ) -> Data {
        requestSigningInput(
            deviceId: deviceId,
            nonceBase64URL: nonce.base64URLEncodedString,
            timestampMs: timestampMs,
            bodyBase64URL: body.base64URLEncodedString()
        )
    }

    /// Builds canonical UTF-8 JSON bytes for reply PoP verification bound to the request header:
    /// `["cobyte.reply.v1", "cobyte.req.v1", deviceId, base64url(nonce), timestampMs, base64url(body)]`.
    public static func replySigningInput(
        deviceId: String,
        nonceBase64URL: String,
        timestampMs: UInt64,
        bodyBase64URL: String
    ) -> Data {
        CanonicalJSON.encodeArray([
            .string("cobyte.reply.v1"),
            .string("cobyte.req.v1"),
            .string(deviceId),
            .string(nonceBase64URL),
            .uint64(timestampMs),
            .string(bodyBase64URL),
        ])
    }

    public static func replySigningInput(
        deviceId: String,
        nonce: Nonce,
        timestampMs: UInt64,
        body: Data
    ) -> Data {
        replySigningInput(
            deviceId: deviceId,
            nonceBase64URL: nonce.base64URLEncodedString,
            timestampMs: timestampMs,
            bodyBase64URL: body.base64URLEncodedString()
        )
    }

    /// Signs `["cobyte.req.v1", deviceId, base64url(nonce), timestampMs, base64url(body)]`
    /// using ECDSA P-256 SHA-256 and returns IEEE P1363 raw 64-byte `r || s`.
    public static func sign(
        deviceId: String,
        nonce: Nonce,
        timestampMs: UInt64,
        body: Data,
        using key: P256.Signing.PrivateKey
    ) throws -> Data {
        let input = requestSigningInput(
            deviceId: deviceId,
            nonce: nonce,
            timestampMs: timestampMs,
            body: body
        )
        return try key.signature(for: input).rawRepresentation
    }

    /// Signs a wire `RemoteRequest` and returns IEEE P1363 raw 64-byte `r || s`.
    public static func sign(
        _ request: RemoteRequest,
        using key: P256.Signing.PrivateKey
    ) throws -> Data {
        let input = requestSigningInput(
            deviceId: request.deviceId,
            nonceBase64URL: request.nonce,
            timestampMs: request.time,
            bodyBase64URL: request.body
        )
        return try key.signature(for: input).rawRepresentation
    }

    /// Verifies a raw 64-byte IEEE P1363 ECDSA P-256 PoP for request fields.
    public static func verify(
        deviceId: String,
        nonce: Nonce,
        timestampMs: UInt64,
        body: Data,
        proof: Data,
        using key: P256.Signing.PublicKey
    ) -> Bool {
        guard proof.count == signatureByteCount,
              let signature = try? P256.Signing.ECDSASignature(rawRepresentation: proof)
        else {
            return false
        }
        let input = requestSigningInput(
            deviceId: deviceId,
            nonce: nonce,
            timestampMs: timestampMs,
            body: body
        )
        return key.isValidSignature(signature, for: input)
    }

    /// Verifies the base64url-encoded 64-byte PoP attached to a `RemoteRequest`.
    public static func verify(
        _ request: RemoteRequest,
        using key: P256.Signing.PublicKey
    ) -> Bool {
        guard let proof = Data(base64URLEncoded: request.proof),
              proof.count == signatureByteCount,
              let signature = try? P256.Signing.ECDSASignature(rawRepresentation: proof)
        else {
            return false
        }
        let input = requestSigningInput(
            deviceId: request.deviceId,
            nonceBase64URL: request.nonce,
            timestampMs: request.time,
            bodyBase64URL: request.body
        )
        return key.isValidSignature(signature, for: input)
    }

    /// Verifies the 64-byte PoP carried in a decoded `0xc1` `RequestFrame`.
    public static func verify(
        _ frame: RequestFrame,
        using key: P256.Signing.PublicKey
    ) -> Bool {
        verify(
            deviceId: frame.deviceId.rawValue,
            nonce: frame.nonce,
            timestampMs: frame.timestampMs,
            body: frame.payload,
            proof: frame.pop,
            using: key
        )
    }

    /// Signs a reply payload bound to its originating request header, returning 64-byte raw `r || s`.
    public static func signReply(
        deviceId: String,
        nonce: Nonce,
        timestampMs: UInt64,
        body: Data,
        using key: P256.Signing.PrivateKey
    ) throws -> Data {
        let input = replySigningInput(
            deviceId: deviceId,
            nonce: nonce,
            timestampMs: timestampMs,
            body: body
        )
        return try key.signature(for: input).rawRepresentation
    }

    /// Verifies a raw 64-byte IEEE P1363 ECDSA P-256 reply PoP bound to its originating request header.
    public static func verifyReply(
        deviceId: String,
        nonce: Nonce,
        timestampMs: UInt64,
        body: Data,
        proof: Data,
        using key: P256.Signing.PublicKey
    ) -> Bool {
        guard proof.count == signatureByteCount,
              let signature = try? P256.Signing.ECDSASignature(rawRepresentation: proof)
        else {
            return false
        }
        let input = replySigningInput(
            deviceId: deviceId,
            nonce: nonce,
            timestampMs: timestampMs,
            body: body
        )
        return key.isValidSignature(signature, for: input)
    }

    /// Verifies a base64url-encoded 64-byte reply PoP bound to a `RemoteRequest`.
    public static func verifyReply(
        request: RemoteRequest,
        bodyBase64URL: String,
        proofBase64URL: String,
        using key: P256.Signing.PublicKey
    ) -> Bool {
        guard let proof = Data(base64URLEncoded: proofBase64URL),
              proof.count == signatureByteCount,
              let signature = try? P256.Signing.ECDSASignature(rawRepresentation: proof)
        else {
            return false
        }
        let input = replySigningInput(
            deviceId: request.deviceId,
            nonceBase64URL: request.nonce,
            timestampMs: request.time,
            bodyBase64URL: bodyBase64URL
        )
        return key.isValidSignature(signature, for: input)
    }
}
