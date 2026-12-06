import CryptoKit
import Foundation

enum KeyDerivation {
    /// Derives 32 bytes from caller-supplied key material, salt, and context.
    static func deriveAES256Key(from material: SymmetricKey, salt: Data, info: Data) -> SymmetricKey {
        HKDF<SHA256>.deriveKey(inputKeyMaterial: material, salt: salt, info: info, outputByteCount: 32)
    }
}
