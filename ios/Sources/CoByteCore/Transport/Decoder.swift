import Foundation

public enum FrameDecoder {
    public enum Error: Swift.Error, Equatable, Sendable {
        case missingTag
        case unknownTag(UInt8)
        case unexpectedTag(expected: Frame.Tag, actual: Frame.Tag)
        case truncatedFrame(expectedMinimum: Int, actual: Int)
        case invalidDeviceId
    }

    public static func decode(_ bytes: Data) throws -> Frame {
        guard let rawTag = bytes.first else { throw Error.missingTag }
        guard let tag = Frame.Tag(rawValue: rawTag) else { throw Error.unknownTag(rawTag) }
        return Frame(tag: tag, payload: Data(bytes.dropFirst()))
    }

    /// Parses a `0xc1` binary request frame matching `decodeRemoteBody` in `transport.ts`.
    public static func decodeRequestFrame(from bytes: Data) throws -> RequestFrame {
        guard let rawTag = bytes.first else { throw Error.missingTag }
        guard let tag = Frame.Tag(rawValue: rawTag) else { throw Error.unknownTag(rawTag) }
        guard tag == .request else {
            throw Error.unexpectedTag(expected: .request, actual: tag)
        }
        guard bytes.count >= RequestFrame.minimumFrameByteCount else {
            throw Error.truncatedFrame(
                expectedMinimum: RequestFrame.minimumFrameByteCount,
                actual: bytes.count
            )
        }

        let base = bytes.startIndex
        let timeOffset = base + 1 + RequestFrame.deviceIdByteCount
        let nonceOffset = timeOffset + RequestFrame.timestampByteCount
        let popOffset = nonceOffset + RequestFrame.nonceByteCount
        let payloadOffset = popOffset + RequestFrame.popByteCount

        guard let rawDeviceId = String(bytes: bytes[(base + 1)..<timeOffset], encoding: .utf8),
              let deviceId = DeviceUUID(rawValue: rawDeviceId)
        else {
            throw Error.invalidDeviceId
        }

        var timestampMs: UInt64 = 0
        for byte in bytes[timeOffset..<nonceOffset] {
            timestampMs = (timestampMs << 8) | UInt64(byte)
        }

        guard let nonce = Nonce(rawValue: Data(bytes[nonceOffset..<popOffset])) else {
            throw Error.truncatedFrame(
                expectedMinimum: RequestFrame.minimumFrameByteCount,
                actual: bytes.count
            )
        }

        let pop = Data(bytes[popOffset..<payloadOffset])
        let payload = Data(bytes[payloadOffset..<bytes.endIndex])
        return try RequestFrame(
            deviceId: deviceId,
            timestampMs: timestampMs,
            nonce: nonce,
            pop: pop,
            payload: payload
        )
    }

    /// Parses a `0xc2` binary reply frame matching `decodeRemoteReply` in `transport.ts`.
    public static func decodeReplyFrame(from bytes: Data) throws -> ReplyFrame {
        guard let rawTag = bytes.first else { throw Error.missingTag }
        guard let tag = Frame.Tag(rawValue: rawTag) else { throw Error.unknownTag(rawTag) }
        guard tag == .reply else {
            throw Error.unexpectedTag(expected: .reply, actual: tag)
        }
        guard bytes.count >= ReplyFrame.minimumFrameByteCount else {
            throw Error.truncatedFrame(
                expectedMinimum: ReplyFrame.minimumFrameByteCount,
                actual: bytes.count
            )
        }

        let base = bytes.startIndex
        let payloadOffset = base + 1 + ReplyFrame.nonceByteCount
        guard let nonce = Nonce(rawValue: Data(bytes[(base + 1)..<payloadOffset])) else {
            throw Error.truncatedFrame(
                expectedMinimum: ReplyFrame.minimumFrameByteCount,
                actual: bytes.count
            )
        }

        let payload = Data(bytes[payloadOffset..<bytes.endIndex])
        return try ReplyFrame(nonce: nonce, payload: payload)
    }
}
