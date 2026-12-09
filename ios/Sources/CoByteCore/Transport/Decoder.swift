import Foundation

public enum FrameDecoder {
    public enum Error: Swift.Error, Equatable, Sendable, CoByteLocalizableError {
        case missingTag
        case unknownTag(UInt8)
        case unexpectedTag(expected: Frame.Tag, actual: Frame.Tag)
        case truncatedFrame(expectedMinimum: Int, actual: Int)
        case invalidDeviceId

        public func errorDescription(in locale: ResolvedAppLocale) -> String {
            switch self {
            case .missingTag:
                return L10n.tr(
                    "Binary transport frame is missing its type tag.",
                    zh: "二进制传输帧缺少类型标记。",
                    locale: locale
                )
            case .unknownTag(let tag):
                return L10n.tr(
                    "Unknown binary transport frame tag (0x\(String(tag, radix: 16))).",
                    zh: "未知的二进制传输帧标记（0x\(String(tag, radix: 16))）。",
                    locale: locale
                )
            case .unexpectedTag(let expected, let actual):
                return L10n.tr(
                    "Unexpected binary frame tag (expected 0x\(String(expected.rawValue, radix: 16)), got 0x\(String(actual.rawValue, radix: 16))).",
                    zh: "二进制传输帧标记不匹配（期望 0x\(String(expected.rawValue, radix: 16))，实际 0x\(String(actual.rawValue, radix: 16))）。",
                    locale: locale
                )
            case .truncatedFrame(let expectedMinimum, let actual):
                return L10n.tr(
                    "Truncated binary frame (expected at least \(expectedMinimum) bytes, got \(actual)).",
                    zh: "二进制传输帧已截断（至少需要 \(expectedMinimum) 字节，实际仅 \(actual) 字节）。",
                    locale: locale
                )
            case .invalidDeviceId:
                return L10n.tr(
                    "Binary frame contains an invalid device identifier.",
                    zh: "二进制传输帧包含无效的设备标识。",
                    locale: locale
                )
            }
        }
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
