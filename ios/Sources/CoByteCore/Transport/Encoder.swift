import Foundation

public enum FrameEncoder {
    public static func encode(_ frame: Frame) -> Data {
        Data([frame.tag.rawValue]) + frame.payload
    }

    /// Encodes a `0xc1` request frame matching `encodeRemoteRequest` in `transport.ts`.
    public static func encode(_ frame: RequestFrame) -> Data {
        var bytes = Data()
        bytes.reserveCapacity(RequestFrame.headerByteCount + frame.payload.count)
        bytes.append(RequestFrame.tag.rawValue)
        bytes.append(frame.deviceId.utf8Data)
        withUnsafeBytes(of: frame.timestampMs.bigEndian) { bytes.append(contentsOf: $0) }
        bytes.append(frame.nonce.rawValue)
        bytes.append(frame.pop)
        bytes.append(frame.payload)
        return bytes
    }

    /// Encodes a `0xc2` reply frame matching `encodeRemoteReply` in `transport.ts`.
    public static func encode(_ frame: ReplyFrame) -> Data {
        var bytes = Data()
        bytes.reserveCapacity(ReplyFrame.headerByteCount + frame.payload.count)
        bytes.append(ReplyFrame.tag.rawValue)
        bytes.append(frame.nonce.rawValue)
        bytes.append(frame.payload)
        return bytes
    }
}
