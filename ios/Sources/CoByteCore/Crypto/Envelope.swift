import CryptoKit
import Foundation

enum Envelope {
    enum Error: Swift.Error {
        case requiresAES256Key
    }

    /// Encodes the request domain, UInt64 UTF-8 byte count, device ID, UUID bytes,
    /// and Float64 seconds since the Foundation reference date. Numbers are big-endian.
    static func associatedData(deviceId: String, nonce: UUID, time: Date) -> Data {
        let device = Data(deviceId.utf8)
        var bytes = Data("cobyte-ios-phase0/request\0".utf8)
        withUnsafeBytes(of: UInt64(device.count).bigEndian) { bytes.append(contentsOf: $0) }
        bytes.append(device)
        withUnsafeBytes(of: nonce.uuid) { bytes.append(contentsOf: $0) }
        let timestamp = time.timeIntervalSinceReferenceDate.bitPattern.bigEndian
        withUnsafeBytes(of: timestamp) { bytes.append(contentsOf: $0) }
        return bytes
    }

    /// Returns the random 12-byte IV, ciphertext, and 16-byte authentication tag.
    static func encrypt(
        _ plaintext: Data, using key: SymmetricKey, authenticating aad: Data
    ) throws -> Data {
        guard key.bitCount == 256 else { throw Error.requiresAES256Key }
        let box = try AES.GCM.seal(plaintext, using: key, authenticating: aad)
        return Data(box.nonce) + box.ciphertext + box.tag
    }

    static func decrypt(
        _ body: Data, using key: SymmetricKey, authenticating aad: Data
    ) throws -> Data {
        guard key.bitCount == 256 else { throw Error.requiresAES256Key }
        let box = try AES.GCM.SealedBox(combined: body)
        return try AES.GCM.open(box, using: key, authenticating: aad)
    }
}
