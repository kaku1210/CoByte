import CryptoKit
import Foundation
import XCTest
@testable import CoByteCore

enum RFC5869Vector {
    /// The public SHA-256 inputs from RFC 5869, Appendix A.1.
    static func deriveKey() -> SymmetricKey {
        KeyDerivation.deriveAES256Key(
            from: SymmetricKey(data: Data(repeating: 0x0b, count: 22)),
            salt: Data(0x00...0x0c),
            info: Data(0xf0...0xf9)
        )
    }
}

final class KeyDerivationTests: XCTestCase {
    func testDerivesFirst32BytesOfRFC5869Vector() {
        let expected = Data([
            0x3c, 0xb2, 0x5f, 0x25, 0xfa, 0xac, 0xd5, 0x7a,
            0x90, 0x43, 0x4f, 0x64, 0xd0, 0x36, 0x2f, 0x2a,
            0x2d, 0x2d, 0x0a, 0x90, 0xcf, 0x1a, 0x5a, 0x4c,
            0x5d, 0xb0, 0x2d, 0x56, 0xec, 0xc4, 0xc5, 0xbf,
        ])
        let key = RFC5869Vector.deriveKey()
        XCTAssertEqual(key.bitCount, 256)
        XCTAssertEqual(key.withUnsafeBytes { Data($0) }, expected)
    }

    func testTrack0GoldenPairDerivationAndSAS() throws {
        let hostPrivate = try P256.KeyAgreement.PrivateKey(rawRepresentation: GoldenVector.hostPrivateScalar)
        let clientPrivate = try P256.KeyAgreement.PrivateKey(rawRepresentation: GoldenVector.clientPrivateScalar)
        let identityPrivate = try P256.Signing.PrivateKey(rawRepresentation: GoldenVector.identityPrivateScalar)

        XCTAssertEqual(KeyDerivation.spkiBase64URL(for: hostPrivate.publicKey), GoldenVector.hostKey)
        XCTAssertEqual(KeyDerivation.spkiBase64URL(for: clientPrivate.publicKey), GoldenVector.clientKey)
        XCTAssertEqual(KeyDerivation.spkiBase64URL(for: identityPrivate.publicKey), GoldenVector.deviceKey)

        let secret = try KeyDerivation.sharedSecret(
            privateKey: clientPrivate,
            remoteSPKIBase64URL: GoldenVector.hostKey
        )
        let secretBytes = secret.withUnsafeBytes { Data($0) }
        XCTAssertEqual(GoldenVector.dataToHex(secretBytes), GoldenVector.sharedSecretHex)

        let transcript = KeyDerivation.pairTranscript(
            hostKey: GoldenVector.hostKey,
            signingKey: GoldenVector.signingKey,
            clientKey: GoldenVector.clientKey,
            deviceKey: GoldenVector.deviceKey,
            deviceId: GoldenVector.deviceId
        )
        let transcriptDigest = Data(SHA256.hash(data: transcript))
        XCTAssertEqual(GoldenVector.dataToHex(transcriptDigest), GoldenVector.transcriptDigestHex)

        let salt = KeyDerivation.pairSalt(inviteCode: GoldenVector.inviteCode, transcript: transcript)
        XCTAssertEqual(GoldenVector.dataToHex(salt), GoldenVector.saltHex)

        let requestKey = KeyDerivation.deriveRequestKey(from: secret, salt: salt)
        let replyKey = KeyDerivation.deriveReplyKey(from: secret, salt: salt)
        let sasBytes = KeyDerivation.deriveSASBytes(from: secret, salt: salt)
        let sas = KeyDerivation.deriveSAS(from: secret, salt: salt)

        XCTAssertEqual(requestKey.bitCount, 256)
        XCTAssertEqual(replyKey.bitCount, 256)
        XCTAssertEqual(sasBytes.count, 4)
        XCTAssertEqual(GoldenVector.dataToHex(requestKey.withUnsafeBytes { Data($0) }), GoldenVector.toHostHex)
        XCTAssertEqual(GoldenVector.dataToHex(replyKey.withUnsafeBytes { Data($0) }), GoldenVector.toClientHex)
        XCTAssertEqual(GoldenVector.dataToHex(sasBytes), GoldenVector.sasBitsHex)
        XCTAssertEqual(sas, GoldenVector.sas)

        let pairResult = try KeyDerivation.beginPair(
            invite: GoldenVector.invite,
            deviceId: try XCTUnwrap(DeviceUUID(rawValue: GoldenVector.deviceId)),
            exchangeKey: clientPrivate,
            identityKey: identityPrivate,
            proofNonce: try XCTUnwrap(Nonce(rawValue: GoldenVector.pairProofIv))
        )
        XCTAssertEqual(pairResult.sas, GoldenVector.sas)
        XCTAssertEqual(pairResult.hello.clientKey, GoldenVector.clientKey)
        XCTAssertEqual(pairResult.hello.deviceKey, GoldenVector.deviceKey)
        XCTAssertEqual(pairResult.hello.deviceId, GoldenVector.deviceId)
        XCTAssertEqual(pairResult.hello.proof, GoldenVector.pairProof)

        let hostDerived = try KeyDerivation.derivePairKeys(
            invite: GoldenVector.invite,
            clientKey: pairResult.hello.clientKey,
            deviceKey: pairResult.hello.deviceKey,
            deviceId: pairResult.hello.deviceId,
            localPrivateKey: hostPrivate,
            remotePublicKeySPKI: pairResult.hello.clientKey
        )
        XCTAssertEqual(hostDerived.sas, GoldenVector.sas)
        XCTAssertNoThrow(
            try KeyDerivation.verifyPairProof(
                pairResult.hello.proof,
                using: hostDerived.requestKey,
                transcript: hostDerived.transcript
            )
        )
        XCTAssertThrowsError(
            try KeyDerivation.verifyPairProof(
                "AAAA",
                using: hostDerived.requestKey,
                transcript: hostDerived.transcript
            )
        )
    }

    func testFormatSASZeroPadsShortValues() {
        XCTAssertEqual(KeyDerivation.formatSAS(from: Data([0x00, 0x00, 0x00, 0x07])), "000007")
        XCTAssertEqual(KeyDerivation.formatSAS(from: Data([0x00, 0x00, 0x00, 0x00])), "000000")
    }
}
