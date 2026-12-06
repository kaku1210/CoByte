import Foundation

enum FrameEncoder {
    static func encode(_ frame: Frame) -> Data {
        Data([frame.tag.rawValue]) + frame.payload
    }
}
