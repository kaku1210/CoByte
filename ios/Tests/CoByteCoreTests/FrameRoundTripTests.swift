import CryptoKit
import Foundation
import XCTest
@testable import CoByteCore

final class FrameRoundTripTests: XCTestCase {
    func testRequestFrame0xc1EncodeDecodeGoldenRoundTrip() throws {
        let frame = try RequestFrame(request: GoldenVector.wireRequest)
        let encoded = FrameEncoder.encode(frame)

        XCTAssertEqual(encoded.first, 0xc1)
        XCTAssertEqual(encoded.count, 169)
        XCTAssertEqual(GoldenVector.dataToHex(Data(encoded[37..<45])), GoldenVector.reqTimeBeHex)
        XCTAssertEqual(GoldenVector.dataToHex(encoded), GoldenVector.frameC1Hex)

        let decoded = try FrameDecoder.decodeRequestFrame(from: encoded)
        XCTAssertEqual(decoded, frame)
        XCTAssertEqual(decoded.toRemoteRequest(), GoldenVector.wireRequest)

        // Verify non-zero startIndex Data slices decode cleanly.
        let prefixed = Data([0xff, 0xfe]) + encoded
        let sliced = prefixed.dropFirst(2)
        XCTAssertEqual(try FrameDecoder.decodeRequestFrame(from: sliced), frame)

        // Verify decoded frame authenticates and decrypts with Track 0 golden keys.
        let toHostKey = SymmetricKey(data: GoldenVector.hexToData(GoldenVector.toHostHex))
        let identityKey = try P256.Signing.PrivateKey(rawRepresentation: GoldenVector.identityPrivateScalar)
        XCTAssertTrue(PoP.verify(decoded, using: identityKey.publicKey))
        let plaintext = try Envelope.openRequest(
            readKey: toHostKey,
            identityPublicKey: identityKey.publicKey,
            request: decoded.toRemoteRequest()
        )
        XCTAssertEqual(plaintext, GoldenVector.reqPlaintext)
    }

    func testReplyFrame0xc2EncodeDecodeGoldenRoundTrip() throws {
        let frame = try ReplyFrame(reply: GoldenVector.wireReply)
        let encoded = FrameEncoder.encode(frame)

        XCTAssertEqual(encoded.first, 0xc2)
        XCTAssertEqual(encoded.count, 48)
        XCTAssertEqual(GoldenVector.dataToHex(encoded), GoldenVector.frameC2Hex)

        let decoded = try FrameDecoder.decodeReplyFrame(from: encoded)
        XCTAssertEqual(decoded, frame)
        XCTAssertEqual(decoded.toRemoteReply(), GoldenVector.wireReply)

        // Verify non-zero startIndex Data slices decode cleanly.
        let prefixed = Data([0xaa, 0xbb, 0xcc]) + encoded
        let sliced = prefixed.dropFirst(3)
        XCTAssertEqual(try FrameDecoder.decodeReplyFrame(from: sliced), frame)

        let toClientKey = SymmetricKey(data: GoldenVector.hexToData(GoldenVector.toClientHex))
        let plaintext = try Envelope.openReply(
            readKey: toClientKey,
            request: GoldenVector.wireRequest,
            reply: decoded.toRemoteReply()
        )
        XCTAssertEqual(plaintext, GoldenVector.replyPlaintext)
    }

    func testGenericTaggedFrameRoundTrip() throws {
        let reply = Frame(tag: .reply, payload: Data([0x00, 0xff, 0xc1]))
        let goldenReply = Data([0xc2, 0x00, 0xff, 0xc1])
        XCTAssertEqual(FrameEncoder.encode(reply), goldenReply)
        XCTAssertEqual(try FrameDecoder.decode(goldenReply), reply)
        XCTAssertEqual(try FrameDecoder.decode(Data([0xc2])), Frame(tag: .reply, payload: Data()))
    }

    func testRejectsInvalidTagsAndMalformedFrames() throws {
        XCTAssertThrowsError(try FrameDecoder.decode(Data())) { error in
            XCTAssertEqual(error as? FrameDecoder.Error, .missingTag)
        }
        XCTAssertThrowsError(try FrameDecoder.decode(Data([0xcf, 0x01]))) { error in
            XCTAssertEqual(error as? FrameDecoder.Error, .unknownTag(0xcf))
        }

        XCTAssertThrowsError(try FrameDecoder.decodeRequestFrame(from: Data())) { error in
            XCTAssertEqual(error as? FrameDecoder.Error, .missingTag)
        }
        XCTAssertThrowsError(try FrameDecoder.decodeRequestFrame(from: Data([0xcf]))) { error in
            XCTAssertEqual(error as? FrameDecoder.Error, .unknownTag(0xcf))
        }
        XCTAssertThrowsError(try FrameDecoder.decodeRequestFrame(from: GoldenVector.hexToData(GoldenVector.frameC2Hex))) { error in
            XCTAssertEqual(error as? FrameDecoder.Error, .unexpectedTag(expected: .request, actual: .reply))
        }
        XCTAssertThrowsError(try FrameDecoder.decodeRequestFrame(from: Data(repeating: 0xc1, count: 136))) { error in
            XCTAssertEqual(
                error as? FrameDecoder.Error,
                .truncatedFrame(expectedMinimum: RequestFrame.minimumFrameByteCount, actual: 136)
            )
        }

        XCTAssertThrowsError(try FrameDecoder.decodeReplyFrame(from: Data())) { error in
            XCTAssertEqual(error as? FrameDecoder.Error, .missingTag)
        }
        XCTAssertThrowsError(try FrameDecoder.decodeReplyFrame(from: Data([0xc0]))) { error in
            XCTAssertEqual(error as? FrameDecoder.Error, .unknownTag(0xc0))
        }
        XCTAssertThrowsError(try FrameDecoder.decodeReplyFrame(from: GoldenVector.hexToData(GoldenVector.frameC1Hex))) { error in
            XCTAssertEqual(error as? FrameDecoder.Error, .unexpectedTag(expected: .reply, actual: .request))
        }
        XCTAssertThrowsError(try FrameDecoder.decodeReplyFrame(from: Data(repeating: 0xc2, count: 28))) { error in
            XCTAssertEqual(
                error as? FrameDecoder.Error,
                .truncatedFrame(expectedMinimum: ReplyFrame.minimumFrameByteCount, actual: 28)
            )
        }

        var invalidUTF8Frame = GoldenVector.hexToData(GoldenVector.frameC1Hex)
        invalidUTF8Frame[1] = 0xff
        invalidUTF8Frame[2] = 0xfe
        XCTAssertThrowsError(try FrameDecoder.decodeRequestFrame(from: invalidUTF8Frame)) { error in
            XCTAssertEqual(error as? FrameDecoder.Error, .invalidDeviceId)
        }

        let deviceId = try XCTUnwrap(DeviceUUID(rawValue: GoldenVector.deviceId))
        let nonce = try XCTUnwrap(Nonce(rawValue: GoldenVector.reqIv))
        XCTAssertThrowsError(
            try RequestFrame(
                deviceId: deviceId,
                timestampMs: GoldenVector.reqTime,
                nonce: nonce,
                pop: Data(repeating: 0, count: 63),
                payload: Data(repeating: 0, count: 16)
            )
        ) { error in
            XCTAssertEqual(error as? FrameValidationError, .invalidProofLength(expected: 64, actual: 63))
        }
        XCTAssertThrowsError(
            try ReplyFrame(nonce: nonce, payload: Data(repeating: 0, count: 15))
        ) { error in
            XCTAssertEqual(error as? FrameValidationError, .payloadTooShort(minimum: 16, actual: 15))
        }
    }
}
