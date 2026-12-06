import CryptoKit
import Foundation
import XCTest
@testable import CoByteCore

enum RFC5869Vector {
    /// The public SHA-256 inputs from RFC 5869, Appendix A.1.
    static func deriveKey() -> SymmetricKey {
        KeyDerivation.deriveAES256Key(
            from: SymmetricKey(data: Data(repeating: 0x0b, count: 22)),
            salt: Data(0x00...0x0c),
            info: Data(0xf0...0xf9)
        )
    }
}

final class KeyDerivationTests: XCTestCase {
    func testDerivesFirst32BytesOfRFC5869Vector() {
        let expected = Data([
            0x3c, 0xb2, 0x5f, 0x25, 0xfa, 0xac, 0xd5, 0x7a,
            0x90, 0x43, 0x4f, 0x64, 0xd0, 0x36, 0x2f, 0x2a,
            0x2d, 0x2d, 0x0a, 0x90, 0xcf, 0x1a, 0x5a, 0x4c,
            0x5d, 0xb0, 0x2d, 0x56, 0xec, 0xc4, 0xc5, 0xbf,
        ])
        let key = RFC5869Vector.deriveKey()
        XCTAssertEqual(key.bitCount, 256)
        XCTAssertEqual(key.withUnsafeBytes { Data($0) }, expected)
    }
}
