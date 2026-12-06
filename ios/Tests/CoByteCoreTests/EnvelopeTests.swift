import CryptoKit
import Foundation
import XCTest
@testable import CoByteCore

final class EnvelopeTests: XCTestCase {
    private let time = Date(timeIntervalSinceReferenceDate: 1)
    private let deviceId = "device-01"

    func testAES256RoundTripAuthenticatesHeaderAndBody() throws {
        let nonce = UUID()
        let aad = Envelope.associatedData(deviceId: deviceId, nonce: nonce, time: time)
        let key = SymmetricKey(size: .bits256)
        let plaintext = Data("CoByte".utf8)
        let body = try Envelope.encrypt(plaintext, using: key, authenticating: aad)

        XCTAssertEqual(body.count, 12 + plaintext.count + 16)
        XCTAssertEqual(try Envelope.decrypt(body, using: key, authenticating: aad), plaintext)

        let otherHeaders = [
            Envelope.associatedData(deviceId: "other-device", nonce: nonce, time: time),
            Envelope.associatedData(deviceId: deviceId, nonce: UUID(), time: time),
            Envelope.associatedData(deviceId: deviceId, nonce: nonce, time: time.addingTimeInterval(1)),
        ]
        for otherHeader in otherHeaders {
            XCTAssertThrowsError(try Envelope.decrypt(body, using: key, authenticating: otherHeader))
        }

        var tamperedBody = body
        tamperedBody[body.count - 1] ^= 1
        XCTAssertThrowsError(try Envelope.decrypt(tamperedBody, using: key, authenticating: aad))
    }

    func testEnvelopeRequires256BitKey() {
        let key = SymmetricKey(size: .bits128)
        let aad = Envelope.associatedData(deviceId: deviceId, nonce: UUID(), time: time)
        XCTAssertThrowsError(try Envelope.encrypt(Data(), using: key, authenticating: aad))
        XCTAssertThrowsError(try Envelope.decrypt(Data(repeating: 0, count: 28), using: key, authenticating: aad))
    }

    func testProofRejectsDifferentKeyAndTamperedRequest() throws {
        let key = P256.Signing.PrivateKey()
        let nonce = UUID()
        let body = Data([0x10, 0x20, 0x30])
        let request = RemoteRequest(deviceId: deviceId, nonce: nonce, time: time, body: body, proof: Data())
        let proof = try PoP.sign(request, using: key)
        let signed = RemoteRequest(deviceId: deviceId, nonce: nonce, time: time, body: body, proof: proof)
        let tampered = RemoteRequest(deviceId: deviceId, nonce: nonce, time: time, body: Data([0x10]), proof: proof)

        XCTAssertEqual(proof.count, 64)
        XCTAssertTrue(PoP.verify(signed, using: key.publicKey))
        XCTAssertFalse(PoP.verify(signed, using: P256.Signing.PrivateKey().publicKey))
        XCTAssertFalse(PoP.verify(tampered, using: key.publicKey))
        XCTAssertFalse(PoP.verify(request, using: key.publicKey))
    }
}
