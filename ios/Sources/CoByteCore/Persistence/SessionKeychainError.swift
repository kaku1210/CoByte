import Foundation
import Security

/// Errors raised when persisting or retrieving a paired `RemoteSession` in the Keychain.
public enum SessionKeychainError: Error, Equatable, Sendable {
    case invalidAccountKey
    case encodingFailed
    case decodingFailed
    case invalidKeyMaterial
    case unexpectedItemFormat
    case unhandledStatus(OSStatus)
}
