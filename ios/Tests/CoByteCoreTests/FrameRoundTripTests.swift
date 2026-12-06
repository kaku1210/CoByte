import Foundation
import XCTest
@testable import CoByteCore

final class FrameRoundTripTests: XCTestCase {
    func testGoldenRequestEnvelopeFrame() throws {
        // The fixed GCM IV and placeholder proof are local fixture bytes.
        let goldenBody = "AAECAwQFBgcICQoLQ49CkSjnRXxZG59WcBZ/FAofLftBHw=="
        let goldenJSON = #"{"body":"AAECAwQFBgcICQoLQ49CkSjnRXxZG59WcBZ/FAofLftBHw==","deviceId":"device-01","nonce":"00112233-4455-4677-8899-001122334455","proof":"AwQF","time":1}"#
        let goldenFrame = Data([0xc1]) + Data(goldenJSON.utf8)
        let request = RemoteRequest(
            deviceId: "device-01",
            nonce: try XCTUnwrap(UUID(uuidString: "00112233-4455-4677-8899-001122334455")),
            time: Date(timeIntervalSinceReferenceDate: 1),
            body: try XCTUnwrap(Data(base64Encoded: goldenBody)),
            proof: Data([3, 4, 5])
        )

        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let payload = try encoder.encode(request)
        XCTAssertEqual(FrameEncoder.encode(Frame(tag: .request, payload: payload)), goldenFrame)

        let decoded = try FrameDecoder.decode(goldenFrame)
        XCTAssertEqual(decoded.tag, .request)
        let unpacked = try JSONDecoder().decode(RemoteRequest.self, from: decoded.payload)
        XCTAssertEqual(unpacked, request)
        let aad = Envelope.associatedData(deviceId: unpacked.deviceId, nonce: unpacked.nonce, time: unpacked.time)
        let plaintext = try Envelope.decrypt(unpacked.body, using: RFC5869Vector.deriveKey(), authenticating: aad)
        XCTAssertEqual(plaintext, Data("CoByte".utf8))
    }

    func testGoldenReplyAndEmptyPayload() throws {
        let reply = Frame(tag: .reply, payload: Data([0x00, 0xff, 0xc1]))
        let goldenReply = Data([0xc2, 0x00, 0xff, 0xc1])
        XCTAssertEqual(FrameEncoder.encode(reply), goldenReply)
        XCTAssertEqual(try FrameDecoder.decode(goldenReply), reply)
        XCTAssertEqual(try FrameDecoder.decode(Data([0xc2])), Frame(tag: .reply, payload: Data()))
    }

    func testRejectsMissingAndUnknownTags() {
        XCTAssertThrowsError(try FrameDecoder.decode(Data())) { error in
            XCTAssertEqual(error as? FrameDecoder.Error, .missingTag)
        }
        XCTAssertThrowsError(try FrameDecoder.decode(Data([0xcf, 0x01]))) { error in
            XCTAssertEqual(error as? FrameDecoder.Error, .unknownTag(0xcf))
        }
    }
}
