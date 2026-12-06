import CryptoKit
import Foundation

enum PoP {
    /// Signs the canonical request header followed by the encrypted body.
    /// The returned proof is CryptoKit's raw 64-byte P-256 signature.
    static func sign(_ request: RemoteRequest, using key: P256.Signing.PrivateKey) throws -> Data {
        try key.signature(for: signedBytes(request)).rawRepresentation
    }

    static func verify(_ request: RemoteRequest, using key: P256.Signing.PublicKey) -> Bool {
        guard let signature = try? P256.Signing.ECDSASignature(rawRepresentation: request.proof) else {
            return false
        }
        return key.isValidSignature(signature, for: signedBytes(request))
    }

    private static func signedBytes(_ request: RemoteRequest) -> Data {
        Envelope.associatedData(deviceId: request.deviceId, nonce: request.nonce, time: request.time)
            + request.body
    }
}
