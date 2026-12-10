import Foundation
import Security

/// Errors raised when persisting or retrieving a paired `RemoteSession` in the Keychain.
public enum SessionKeychainError: Error, Equatable, Sendable, CoByteLocalizableError {
    case invalidAccountKey
    case encodingFailed
    case decodingFailed
    case invalidKeyMaterial
    case unexpectedItemFormat
    case unhandledStatus(OSStatus)

    public func errorDescription(in locale: ResolvedAppLocale) -> String {
        switch self {
        case .invalidAccountKey:
            return L10n.tr("Invalid Keychain account identifier.", zh: "无效的钥匙串账户标识。", locale: locale)
        case .encodingFailed:
            return L10n.tr("Failed to encode session data for Keychain.", zh: "编码钥匙串会话数据失败。", locale: locale)
        case .decodingFailed:
            return L10n.tr("Failed to decode saved session from Keychain.", zh: "解码钥匙串中保存的会话失败。", locale: locale)
        case .invalidKeyMaterial:
            return L10n.tr("Saved Keychain key material is invalid.", zh: "钥匙串中保存的密钥材料无效。", locale: locale)
        case .unexpectedItemFormat:
            return L10n.tr("Unexpected Keychain item format.", zh: "钥匙串条目格式异常。", locale: locale)
        case .unhandledStatus(let status):
            return L10n.tr("Keychain operation failed (status \(status)).", zh: "钥匙串操作失败（状态码 \(status)）。", locale: locale)
        }
    }
}
