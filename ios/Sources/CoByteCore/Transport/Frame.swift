import Foundation

/// A Phase 0 frame with an opaque payload and a one-byte discriminator.
struct Frame: Equatable {
    enum Tag: UInt8 {
        case request = 0xc1
        case reply = 0xc2
    }

    let tag: Tag
    let payload: Data
}
