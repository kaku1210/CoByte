import CryptoKit
import Foundation
import XCTest
@testable import CoByteCore

final class EnvelopeTests: XCTestCase {
    private let timestampMs: UInt64 = GoldenVector.reqTime
    private let deviceId = GoldenVector.deviceId

    func testRequestAndReplyAADMatchTrack0GoldenVectors() throws {
        let reqNonce = try XCTUnwrap(Nonce(rawValue: GoldenVector.reqIv))
        XCTAssertEqual(reqNonce.base64URLEncodedString, GoldenVector.reqNonce)

        let reqAad = Envelope.requestAssociatedData(
            deviceId: deviceId,
            nonce: reqNonce,
            timestampMs: timestampMs
        )
        XCTAssertEqual(String(decoding: reqAad, as: UTF8.self), GoldenVector.reqAadJson)
        XCTAssertEqual(GoldenVector.dataToHex(reqAad), GoldenVector.reqAadHex)

        let replyAad = Envelope.replyAssociatedData(
            deviceId: deviceId,
            nonce: reqNonce,
            timestampMs: timestampMs
        )
        XCTAssertEqual(String(decoding: replyAad, as: UTF8.self), GoldenVector.replyAadJson)
        XCTAssertEqual(GoldenVector.dataToHex(replyAad), GoldenVector.replyAadHex)
    }

    func testAES256RoundTripAuthenticatesHeaderAndBody() throws {
        let nonce = Nonce.random()
        let aad = Envelope.requestAssociatedData(
            deviceId: deviceId,
            nonce: nonce,
            timestampMs: timestampMs
        )
        let key = SymmetricKey(size: .bits256)
        let plaintext = Data("CoByte".utf8)
        let combined = try Envelope.encrypt(plaintext, using: key, authenticating: aad)

        XCTAssertEqual(combined.count, 12 + plaintext.count + 16)
        XCTAssertEqual(try Envelope.decrypt(combined, using: key, authenticating: aad), plaintext)

        let otherHeaders = [
            Envelope.requestAssociatedData(deviceId: "other-device", nonce: nonce, timestampMs: timestampMs),
            Envelope.requestAssociatedData(deviceId: deviceId, nonce: Nonce.random(), timestampMs: timestampMs),
            Envelope.requestAssociatedData(deviceId: deviceId, nonce: nonce, timestampMs: timestampMs + 1),
            Envelope.replyAssociatedData(deviceId: deviceId, nonce: nonce, timestampMs: timestampMs),
        ]
        for otherHeader in otherHeaders {
            XCTAssertThrowsError(try Envelope.decrypt(combined, using: key, authenticating: otherHeader))
        }

        var tamperedBody = combined
        tamperedBody[combined.count - 1] ^= 1
        XCTAssertThrowsError(try Envelope.decrypt(tamperedBody, using: key, authenticating: aad))
    }

    func testGoldenDetachedRequestAndReplyVectors() throws {
        let toHostKey = SymmetricKey(data: GoldenVector.hexToData(GoldenVector.toHostHex))
        let toClientKey = SymmetricKey(data: GoldenVector.hexToData(GoldenVector.toClientHex))
        let identityKey = try P256.Signing.PrivateKey(rawRepresentation: GoldenVector.identityPrivateScalar)
        let reqNonce = try XCTUnwrap(Nonce(rawValue: GoldenVector.reqIv))
        let replyNonce = try XCTUnwrap(Nonce(rawValue: GoldenVector.replyIv))

        let reqAad = Envelope.requestAssociatedData(
            deviceId: GoldenVector.deviceId,
            nonce: reqNonce,
            timestampMs: GoldenVector.reqTime
        )
        let encryptedReq = try Envelope.encryptDetached(
            GoldenVector.reqPlaintext,
            using: toHostKey,
            nonce: reqNonce,
            authenticating: reqAad
        )
        XCTAssertEqual(encryptedReq.base64URLEncodedString(), GoldenVector.reqBody)

        let openedReq = try Envelope.openRequest(
            readKey: toHostKey,
            identityPublicKey: identityKey.publicKey,
            request: GoldenVector.wireRequest
        )
        XCTAssertEqual(openedReq, GoldenVector.reqPlaintext)

        let replyAad = Envelope.replyAssociatedData(
            deviceId: GoldenVector.deviceId,
            nonce: reqNonce,
            timestampMs: GoldenVector.reqTime
        )
        let encryptedReply = try Envelope.encryptDetached(
            GoldenVector.replyPlaintext,
            using: toClientKey,
            nonce: replyNonce,
            authenticating: replyAad
        )
        XCTAssertEqual(encryptedReply.base64URLEncodedString(), GoldenVector.replyBody)

        let session = RemoteSession(
            deviceId: GoldenVector.deviceId,
            signingKey: GoldenVector.signingKey,
            writeKey: toHostKey,
            readKey: toClientKey,
            identity: identityKey
        )
        let openedReply = try Envelope.openReply(
            session: session,
            request: GoldenVector.wireRequest,
            reply: GoldenVector.wireReply
        )
        XCTAssertEqual(openedReply, GoldenVector.replyPlaintext)

        let liveSealedReq = try Envelope.sealRequest(
            session: session,
            plaintext: GoldenVector.reqPlaintext,
            timestampMs: GoldenVector.reqTime
        )
        XCTAssertEqual(
            try Envelope.openRequest(
                readKey: toHostKey,
                identityPublicKey: identityKey.publicKey,
                request: liveSealedReq
            ),
            GoldenVector.reqPlaintext
        )

        let liveSealedReply = try Envelope.sealReply(
            writeKey: toClientKey,
            request: liveSealedReq,
            plaintext: GoldenVector.replyPlaintext
        )
        XCTAssertEqual(
            try Envelope.openReply(
                session: session,
                request: liveSealedReq,
                reply: liveSealedReply
            ),
            GoldenVector.replyPlaintext
        )
    }

    func testEnvelopeRequires256BitKey() throws {
        let key = SymmetricKey(size: .bits128)
        let nonce = Nonce.random()
        let aad = Envelope.requestAssociatedData(
            deviceId: deviceId,
            nonce: nonce,
            timestampMs: timestampMs
        )
        XCTAssertThrowsError(try Envelope.encrypt(Data(), using: key, authenticating: aad))
        XCTAssertThrowsError(try Envelope.decrypt(Data(repeating: 0, count: 28), using: key, authenticating: aad))
        XCTAssertThrowsError(try Envelope.encryptDetached(Data(), using: key, nonce: nonce, authenticating: aad))
        XCTAssertThrowsError(try Envelope.decryptDetached(Data(repeating: 0, count: 16), using: key, nonce: nonce, authenticating: aad))
    }

    func testProofVerifiesGoldenVectorAndRejectsTampering() throws {
        let goldenIdentity = try P256.Signing.PrivateKey(rawRepresentation: GoldenVector.identityPrivateScalar)
        XCTAssertTrue(PoP.verify(GoldenVector.wireRequest, using: goldenIdentity.publicKey))

        let key = P256.Signing.PrivateKey()
        let nonce = Nonce.random()
        let body = Data(repeating: 0x2a, count: 24)
        let proof = try PoP.sign(
            deviceId: deviceId,
            nonce: nonce,
            timestampMs: timestampMs,
            body: body,
            using: key
        )
        let signed = RemoteRequest(
            deviceId: try XCTUnwrap(DeviceUUID(rawValue: deviceId)),
            nonce: nonce,
            timestampMs: timestampMs,
            body: body,
            proof: proof
        )
        let unsigned = RemoteRequest(
            kind: "req",
            deviceId: deviceId,
            nonce: nonce.base64URLEncodedString,
            time: timestampMs,
            body: body.base64URLEncodedString(),
            proof: ""
        )
        let tamperedBody = RemoteRequest(
            deviceId: try XCTUnwrap(DeviceUUID(rawValue: deviceId)),
            nonce: nonce,
            timestampMs: timestampMs,
            body: Data(repeating: 0x2b, count: 24),
            proof: proof
        )

        XCTAssertEqual(proof.count, 64)
        XCTAssertTrue(PoP.verify(signed, using: key.publicKey))
        XCTAssertFalse(PoP.verify(signed, using: P256.Signing.PrivateKey().publicKey))
        XCTAssertFalse(PoP.verify(tamperedBody, using: key.publicKey))
        XCTAssertFalse(PoP.verify(unsigned, using: key.publicKey))

        let replyProof = try PoP.signReply(
            deviceId: deviceId,
            nonce: nonce,
            timestampMs: timestampMs,
            body: body,
            using: key
        )
        XCTAssertEqual(replyProof.count, 64)
        XCTAssertTrue(
            PoP.verifyReply(
                deviceId: deviceId,
                nonce: nonce,
                timestampMs: timestampMs,
                body: body,
                proof: replyProof,
                using: key.publicKey
            )
        )
        XCTAssertFalse(
            PoP.verifyReply(
                deviceId: deviceId,
                nonce: nonce,
                timestampMs: timestampMs,
                body: body,
                proof: proof,
                using: key.publicKey
            )
        )
        XCTAssertFalse(
            PoP.verifyReply(
                deviceId: deviceId,
                nonce: nonce,
                timestampMs: timestampMs,
                body: Data(repeating: 0x00, count: 24),
                proof: replyProof,
                using: key.publicKey
            )
        )
    }
}
