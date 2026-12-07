import CryptoKit
import Foundation
import Security

/// Minimal Keychain storage abstraction backing `SessionKeychain`.
public protocol KeychainStorage: Sendable {
    func save(data: Data, service: String, account: String, accessible: String) throws
    func load(service: String, account: String) throws -> Data?
    func delete(service: String, account: String) throws
}

/// Default Apple `Security` framework Keychain backend (`kSecClassGenericPassword`).
public struct SecurityKeychainStorage: KeychainStorage {
    public let accessGroup: String?

    public init(accessGroup: String? = nil) {
        let trimmed = accessGroup?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.accessGroup = (trimmed?.isEmpty == false) ? trimmed : nil
    }

    private func baseQuery(service: String, account: String) -> [String: Any] {
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        if let accessGroup {
            query[kSecAttrAccessGroup as String] = accessGroup
        }
        return query
    }

    public func save(data: Data, service: String, account: String, accessible: String) throws {
        let query = baseQuery(service: service, account: account)
        var attributes = query
        attributes[kSecValueData as String] = data
        attributes[kSecAttrAccessible as String] = accessible as CFString

        let addStatus = SecItemAdd(attributes as CFDictionary, nil)
        if addStatus == errSecSuccess {
            return
        }
        if addStatus == errSecDuplicateItem {
            let updateAttributes: [String: Any] = [
                kSecValueData as String: data,
                kSecAttrAccessible as String: accessible as CFString,
            ]
            let updateStatus = SecItemUpdate(query as CFDictionary, updateAttributes as CFDictionary)
            guard updateStatus == errSecSuccess else {
                throw SessionKeychainError.unhandledStatus(updateStatus)
            }
            return
        }
        throw SessionKeychainError.unhandledStatus(addStatus)
    }

    public func load(service: String, account: String) throws -> Data? {
        var query = baseQuery(service: service, account: account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne

        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound {
            return nil
        }
        guard status == errSecSuccess else {
            throw SessionKeychainError.unhandledStatus(status)
        }
        guard let data = item as? Data else {
            throw SessionKeychainError.unexpectedItemFormat
        }
        return data
    }

    public func delete(service: String, account: String) throws {
        let query = baseQuery(service: service, account: account)
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw SessionKeychainError.unhandledStatus(status)
        }
    }
}

/// Persisted Relay endpoint and route token stored in Keychain alongside the paired `RemoteSession`.
public struct RelayConnectionMetadata: Codable, Equatable, Sendable {
    public let baseURL: URL
    public let routeToken: String
    public let deviceToken: String?
    public let hostLabel: String?
    public let environmentId: String?

    public init(
        baseURL: URL,
        routeToken: String,
        deviceToken: String? = nil,
        hostLabel: String? = nil,
        environmentId: String? = nil
    ) {
        self.baseURL = baseURL
        self.routeToken = routeToken
        self.deviceToken = deviceToken
        self.hostLabel = hostLabel
        self.environmentId = environmentId
    }

    public func makeConfiguration() -> RelayClientConfiguration {
        RelayClientConfiguration(
            baseURL: baseURL,
            routeToken: routeToken,
            deviceToken: deviceToken
        )
    }
}

/// Keychain-backed persistence for paired `RemoteSession` credentials.
public struct SessionKeychain: Sendable {
    public static let defaultService = "com.cobyte.ios.remote-session"
    public static let defaultAccessibility: String = kSecAttrAccessibleWhenUnlockedThisDeviceOnly as String
    /// Required so the Notification Service Extension can decrypt APNs `c.d` while the iPhone is locked.
    public static let lockScreenAccessibility: String =
        kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String

    private static let currentSessionPointerAccount = "session.current"
    private static let currentConnectionMetadataAccount = "session.current.connection"
    private static let payloadVersion = 1

    private struct StoredSessionPayload: Codable {
        let version: Int
        let deviceId: String
        let signingKey: String
        let writeKeyData: Data
        let readKeyData: Data
        let identityRawRepresentation: Data
    }

    public let service: String
    public let accessibility: String
    private let storage: any KeychainStorage

    public init(
        service: String = SessionKeychain.defaultService,
        accessibility: String = SessionKeychain.defaultAccessibility,
        storage: any KeychainStorage = SecurityKeychainStorage()
    ) {
        self.service = service
        self.accessibility = accessibility
        self.storage = storage
    }

    public init(
        service: String = SessionKeychain.defaultService,
        accessibility: String = SessionKeychain.lockScreenAccessibility,
        accessGroup: String?
    ) {
        self.init(
            service: service,
            accessibility: accessibility,
            storage: SecurityKeychainStorage(accessGroup: accessGroup)
        )
    }

    /// Builds a stable Keychain account key scoped to device and optional invite identifier.
    public static func accountKey(deviceId: String, inviteId: String? = nil) throws -> String {
        let trimmedDeviceId = deviceId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedDeviceId.isEmpty else {
            throw SessionKeychainError.invalidAccountKey
        }
        if let inviteId {
            let trimmedInviteId = inviteId.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmedInviteId.isEmpty {
                return "session.\(trimmedInviteId).\(trimmedDeviceId)"
            }
        }
        return "session.\(trimmedDeviceId)"
    }

    /// Persists a `RemoteSession` under a stable key tied to its device and optional invite ID.
    @discardableResult
    public func save(
        _ session: RemoteSession,
        inviteId: String? = nil,
        markAsCurrent: Bool = true
    ) throws -> String {
        let key = try Self.accountKey(deviceId: session.deviceId, inviteId: inviteId)
        try save(session, accountKey: key, markAsCurrent: markAsCurrent)
        return key
    }

    /// Persists a `RemoteSession` under an explicit Keychain account key.
    public func save(
        _ session: RemoteSession,
        accountKey: String,
        markAsCurrent: Bool = true
    ) throws {
        let normalizedKey = try validateAccountKey(accountKey)
        let data = try encode(session)
        try storage.save(
            data: data,
            service: service,
            account: normalizedKey,
            accessible: accessibility
        )
        if markAsCurrent {
            try storage.save(
                data: Data(normalizedKey.utf8),
                service: service,
                account: Self.currentSessionPointerAccount,
                accessible: accessibility
            )
        }
    }

    /// Loads a `RemoteSession` by device and optional invite ID, or returns `nil` if absent.
    public func load(deviceId: String, inviteId: String? = nil) throws -> RemoteSession? {
        let key = try Self.accountKey(deviceId: deviceId, inviteId: inviteId)
        return try load(accountKey: key)
    }

    /// Loads a `RemoteSession` by explicit account key, or returns `nil` if absent.
    public func load(accountKey: String) throws -> RemoteSession? {
        let normalizedKey = try validateAccountKey(accountKey)
        guard let data = try storage.load(service: service, account: normalizedKey) else {
            return nil
        }
        return try decode(data)
    }

    /// Loads the currently active persisted `RemoteSession`, or returns `nil` when unpaired.
    public func loadCurrentSession() throws -> RemoteSession? {
        guard let accountKey = try loadCurrentAccountKey() else {
            return nil
        }
        return try load(accountKey: accountKey)
    }

    /// Deletes a persisted `RemoteSession` by device and optional invite ID.
    public func delete(deviceId: String, inviteId: String? = nil) throws {
        let key = try Self.accountKey(deviceId: deviceId, inviteId: inviteId)
        try delete(accountKey: key)
    }

    /// Deletes a persisted `RemoteSession` by explicit account key.
    public func delete(accountKey: String) throws {
        let normalizedKey = try validateAccountKey(accountKey)
        try storage.delete(service: service, account: normalizedKey)
        if try loadCurrentAccountKey() == normalizedKey {
            try storage.delete(service: service, account: Self.currentSessionPointerAccount)
        }
    }

    /// Deletes the currently active `RemoteSession` and clears the current-session pointer and connection metadata.
    public func deleteCurrentSession() throws {
        if let accountKey = try loadCurrentAccountKey() {
            try storage.delete(service: service, account: accountKey)
        }
        try storage.delete(service: service, account: Self.currentSessionPointerAccount)
        try storage.delete(service: service, account: Self.currentConnectionMetadataAccount)
    }

    /// Persists Relay endpoint URL and route token for the active paired session in Keychain.
    public func saveConnectionMetadata(_ metadata: RelayConnectionMetadata) throws {
        let data: Data
        do {
            data = try JSONEncoder().encode(metadata)
        } catch {
            throw SessionKeychainError.encodingFailed
        }
        try storage.save(
            data: data,
            service: service,
            account: Self.currentConnectionMetadataAccount,
            accessible: accessibility
        )
    }

    /// Loads persisted Relay endpoint metadata for the active session, or returns `nil` when absent.
    public func loadConnectionMetadata() throws -> RelayConnectionMetadata? {
        guard let data = try storage.load(
            service: service,
            account: Self.currentConnectionMetadataAccount
        ) else {
            return nil
        }
        do {
            return try JSONDecoder().decode(RelayConnectionMetadata.self, from: data)
        } catch {
            throw SessionKeychainError.decodingFailed
        }
    }

    /// Deletes persisted Relay connection metadata for the active session.
    public func deleteConnectionMetadata() throws {
        try storage.delete(service: service, account: Self.currentConnectionMetadataAccount)
    }

    private func loadCurrentAccountKey() throws -> String? {
        guard let pointerData = try storage.load(
            service: service,
            account: Self.currentSessionPointerAccount
        ) else {
            return nil
        }
        guard let key = String(data: pointerData, encoding: .utf8), !key.isEmpty else {
            throw SessionKeychainError.decodingFailed
        }
        return key
    }

    private func validateAccountKey(_ accountKey: String) throws -> String {
        let trimmed = accountKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed != Self.currentSessionPointerAccount,
              trimmed != Self.currentConnectionMetadataAccount
        else {
            throw SessionKeychainError.invalidAccountKey
        }
        return trimmed
    }

    private func encode(_ session: RemoteSession) throws -> Data {
        let writeKeyData = session.writeKey.withUnsafeBytes { Data($0) }
        let readKeyData = session.readKey.withUnsafeBytes { Data($0) }
        guard writeKeyData.count == KeyDerivation.aes256KeyByteCount,
              readKeyData.count == KeyDerivation.aes256KeyByteCount
        else {
            throw SessionKeychainError.invalidKeyMaterial
        }
        let payload = StoredSessionPayload(
            version: Self.payloadVersion,
            deviceId: session.deviceId,
            signingKey: session.signingKey,
            writeKeyData: writeKeyData,
            readKeyData: readKeyData,
            identityRawRepresentation: session.identity.rawRepresentation
        )
        do {
            return try JSONEncoder().encode(payload)
        } catch {
            throw SessionKeychainError.encodingFailed
        }
    }

    private func decode(_ data: Data) throws -> RemoteSession {
        let payload: StoredSessionPayload
        do {
            payload = try JSONDecoder().decode(StoredSessionPayload.self, from: data)
        } catch {
            throw SessionKeychainError.decodingFailed
        }
        guard payload.version == Self.payloadVersion,
              payload.writeKeyData.count == KeyDerivation.aes256KeyByteCount,
              payload.readKeyData.count == KeyDerivation.aes256KeyByteCount
        else {
            throw SessionKeychainError.invalidKeyMaterial
        }
        let identity: P256.Signing.PrivateKey
        do {
            identity = try P256.Signing.PrivateKey(rawRepresentation: payload.identityRawRepresentation)
        } catch {
            throw SessionKeychainError.invalidKeyMaterial
        }
        return RemoteSession(
            deviceId: payload.deviceId,
            signingKey: payload.signingKey,
            writeKey: SymmetricKey(data: payload.writeKeyData),
            readKey: SymmetricKey(data: payload.readKeyData),
            identity: identity
        )
    }
}
