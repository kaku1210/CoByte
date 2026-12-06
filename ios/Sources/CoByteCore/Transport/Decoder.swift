import Foundation

enum FrameDecoder {
    enum Error: Swift.Error, Equatable {
        case missingTag
        case unknownTag(UInt8)
    }

    static func decode(_ bytes: Data) throws -> Frame {
        guard let rawTag = bytes.first else { throw Error.missingTag }
        guard let tag = Frame.Tag(rawValue: rawTag) else { throw Error.unknownTag(rawTag) }
        return Frame(tag: tag, payload: Data(bytes.dropFirst()))
    }
}
