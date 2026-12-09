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
        let isPrivateLanHTTP =
            baseURL.scheme?.lowercased() == "http"
            && LanDirectController.isPrivateLanAddress(baseURL.host ?? "")
        return RelayClientConfiguration(
            baseURL: baseURL,
            routeToken: routeToken,
            deviceToken: deviceToken,
            allowVerifiedPrivateLanHTTP: isPrivateLanHTTP
        )
    }
}

/// Codable representation of a paired client E2EE `RemoteSession` stored inside the Keychain vault.
public struct SerializedClientSession: Codable, Equatable, Sendable {
    public static let currentVersion = 1

    public let version: Int
    public let deviceId: String
    public let signingKey: String
    public let writeKeyData: Data
    public let readKeyData: Data
    public let identityRawRepresentation: Data

    public init(
        version: Int = SerializedClientSession.currentVersion,
        deviceId: String,
        signingKey: String,
        writeKeyData: Data,
        readKeyData: Data,
        identityRawRepresentation: Data
    ) {
        self.version = version
        self.deviceId = deviceId
        self.signingKey = signingKey
        self.writeKeyData = writeKeyData
        self.readKeyData = readKeyData
        self.identityRawRepresentation = identityRawRepresentation
    }

    public init(session: RemoteSession) throws {
        let writeKeyData = session.writeKey.withUnsafeBytes { Data($0) }
        let readKeyData = session.readKey.withUnsafeBytes { Data($0) }
        guard writeKeyData.count == KeyDerivation.aes256KeyByteCount,
              readKeyData.count == KeyDerivation.aes256KeyByteCount
        else {
            throw SessionKeychainError.invalidKeyMaterial
        }
        self.init(
            version: Self.currentVersion,
            deviceId: session.deviceId,
            signingKey: session.signingKey,
            writeKeyData: writeKeyData,
            readKeyData: readKeyData,
            identityRawRepresentation: session.identity.rawRepresentation
        )
    }

    public func toRemoteSession() throws -> RemoteSession {
        guard version == Self.currentVersion,
              writeKeyData.count == KeyDerivation.aes256KeyByteCount,
              readKeyData.count == KeyDerivation.aes256KeyByteCount
        else {
            throw SessionKeychainError.invalidKeyMaterial
        }
        let identity: P256.Signing.PrivateKey
        do {
            identity = try P256.Signing.PrivateKey(rawRepresentation: identityRawRepresentation)
        } catch {
            throw SessionKeychainError.invalidKeyMaterial
        }
        return RemoteSession(
            deviceId: deviceId,
            signingKey: signingKey,
            writeKey: SymmetricKey(data: writeKeyData),
            readKey: SymmetricKey(data: readKeyData),
            identity: identity
        )
    }
}

/// Non-secret summary of a paired CoByte host cached in memory and stored in `hosts.index`.
public struct VaultHostSummary: Codable, Equatable, Hashable, Sendable, Identifiable {
    public let hostId: String
    public let label: String
    public let environmentId: String?
    public let relayURL: URL
    public let lastKnownLanURL: URL?
    public let deviceAccess: String?
    public let deviceId: String
    public let pairedAtMs: UInt64
    public let lastConnectedAtMs: UInt64?

    public var id: String { hostId }

    public init(
        hostId: String,
        label: String,
        environmentId: String? = nil,
        relayURL: URL,
        lastKnownLanURL: URL? = nil,
        deviceAccess: String? = nil,
        deviceId: String,
        pairedAtMs: UInt64,
        lastConnectedAtMs: UInt64? = nil
    ) {
        self.hostId = hostId
        self.label = label
        self.environmentId = environmentId
        self.relayURL = relayURL
        self.lastKnownLanURL = lastKnownLanURL
        self.deviceAccess = deviceAccess
        self.deviceId = deviceId
        self.pairedAtMs = pairedAtMs
        self.lastConnectedAtMs = lastConnectedAtMs
    }
}

/// Complete multi-host Keychain record pairing a host's metadata with its E2EE `RemoteSession`.
public struct VaultHostRecord: Equatable, Sendable {
    public let hostId: String
    public let label: String
    public let environmentId: String?
    public let relayURL: URL
    public let routeToken: String
    public let deviceToken: String?
    public let lastKnownLanURL: URL?
    public let deviceAccess: String?
    public let pairedAtMs: UInt64
    public let lastConnectedAtMs: UInt64?
    public let session: RemoteSession

    public init(
        hostId: String,
        label: String,
        environmentId: String? = nil,
        relayURL: URL,
        routeToken: String,
        deviceToken: String? = nil,
        lastKnownLanURL: URL? = nil,
        deviceAccess: String? = nil,
        pairedAtMs: UInt64 = UInt64(max(0, Date().timeIntervalSince1970 * 1000.0)),
        lastConnectedAtMs: UInt64? = nil,
        session: RemoteSession
    ) {
        self.hostId = hostId
        self.label = label
        self.environmentId = environmentId
        self.relayURL = relayURL
        self.routeToken = routeToken
        self.deviceToken = deviceToken
        self.lastKnownLanURL = lastKnownLanURL
        self.deviceAccess = deviceAccess
        self.pairedAtMs = pairedAtMs
        self.lastConnectedAtMs = lastConnectedAtMs
        self.session = session
    }

    public var summary: VaultHostSummary {
        VaultHostSummary(
            hostId: hostId,
            label: label,
            environmentId: environmentId,
            relayURL: relayURL,
            lastKnownLanURL: lastKnownLanURL,
            deviceAccess: deviceAccess,
            deviceId: session.deviceId,
            pairedAtMs: pairedAtMs,
            lastConnectedAtMs: lastConnectedAtMs
        )
    }

    public func makeConnectionMetadata() -> RelayConnectionMetadata {
        RelayConnectionMetadata(
            baseURL: relayURL,
            routeToken: routeToken,
            deviceToken: deviceToken,
            hostLabel: label,
            environmentId: environmentId
        )
    }

    public func makeConfiguration() -> RelayClientConfiguration {
        let isPrivateLanHTTP =
            relayURL.scheme?.lowercased() == "http"
            && LanDirectController.isPrivateLanAddress(relayURL.host ?? "")
        return RelayClientConfiguration(
            baseURL: relayURL,
            routeToken: routeToken,
            deviceToken: deviceToken,
            allowVerifiedPrivateLanHTTP: isPrivateLanHTTP
        )
    }

    public static func == (lhs: VaultHostRecord, rhs: VaultHostRecord) -> Bool {
        lhs.hostId == rhs.hostId
            && lhs.label == rhs.label
            && lhs.environmentId == rhs.environmentId
            && lhs.relayURL == rhs.relayURL
            && lhs.routeToken == rhs.routeToken
            && lhs.deviceToken == rhs.deviceToken
            && lhs.lastKnownLanURL == rhs.lastKnownLanURL
            && lhs.deviceAccess == rhs.deviceAccess
            && lhs.pairedAtMs == rhs.pairedAtMs
            && lhs.lastConnectedAtMs == rhs.lastConnectedAtMs
            && lhs.session.deviceId == rhs.session.deviceId
            && lhs.session.signingKey == rhs.session.signingKey
            && lhs.session.writeKey.withUnsafeBytes { Data($0) } == rhs.session.writeKey.withUnsafeBytes { Data($0) }
            && lhs.session.readKey.withUnsafeBytes { Data($0) } == rhs.session.readKey.withUnsafeBytes { Data($0) }
            && lhs.session.identity.rawRepresentation == rhs.session.identity.rawRepresentation
    }
}

/// Keychain-backed persistence for single-host legacy sessions and the multi-host E2EE vault
/// (`hosts.index` + `session.<hostId>`).
public struct SessionKeychain: Sendable {
    public static let defaultService = "com.cobyte.ios.remote-session"
    public static let defaultAccessibility: String = kSecAttrAccessibleWhenUnlockedThisDeviceOnly as String
    /// Required so the Notification Service Extension can decrypt APNs `c.d` while the iPhone is locked.
    public static let lockScreenAccessibility: String =
        kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String

    private static let currentSessionPointerAccount = "session.current"
    private static let currentConnectionMetadataAccount = "session.current.connection"
    private static let hostsIndexAccount = "hosts.index"
    private static let vaultIndexVersion = 1
    private static let storedHostVersion = 1

    private struct VaultHostsIndex: Codable {
        var version: Int
        var activeHostId: String?
        var hosts: [VaultHostSummary]
    }

    private struct StoredHostRecord: Codable {
        let version: Int
        let hostId: String
        let label: String
        let environmentId: String?
        let relayURL: URL
        let routeToken: String
        let deviceToken: String?
        let lastKnownLanURL: URL?
        let deviceAccess: String?
        let pairedAtMs: UInt64
        let lastConnectedAtMs: UInt64?
        let session: SerializedClientSession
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

    // MARK: - Multi-Host Vault APIs

    /// Builds the Keychain account key for a multi-host vault record (`session.<hostId>`).
    public static func hostAccountKey(hostId: String) throws -> String {
        let trimmed = hostId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed != "current",
              trimmed != "current.connection"
        else {
            throw SessionKeychainError.invalidAccountKey
        }
        return "session.\(trimmed)"
    }

    /// Saves or updates a paired host in the multi-host Keychain vault.
    @discardableResult
    public func saveHost(
        _ record: VaultHostRecord,
        makeActive: Bool = true
    ) throws -> VaultHostSummary {
        let trimmedHostId = record.hostId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedHostId.isEmpty else {
            throw SessionKeychainError.invalidAccountKey
        }
        let accountKey = try Self.hostAccountKey(hostId: trimmedHostId)
        let serializedSession = try SerializedClientSession(session: record.session)
        let stored = StoredHostRecord(
            version: Self.storedHostVersion,
            hostId: trimmedHostId,
            label: record.label,
            environmentId: record.environmentId,
            relayURL: record.relayURL,
            routeToken: record.routeToken,
            deviceToken: record.deviceToken,
            lastKnownLanURL: record.lastKnownLanURL,
            deviceAccess: record.deviceAccess,
            pairedAtMs: record.pairedAtMs,
            lastConnectedAtMs: record.lastConnectedAtMs,
            session: serializedSession
        )
        let encodedHost: Data
        do {
            encodedHost = try JSONEncoder().encode(stored)
        } catch {
            throw SessionKeychainError.encodingFailed
        }
        try storage.save(
            data: encodedHost,
            service: service,
            account: accountKey,
            accessible: accessibility
        )

        var index = try loadOrMigrateIndex()
        let summary = VaultHostSummary(
            hostId: trimmedHostId,
            label: record.label,
            environmentId: record.environmentId,
            relayURL: record.relayURL,
            lastKnownLanURL: record.lastKnownLanURL,
            deviceAccess: record.deviceAccess,
            deviceId: record.session.deviceId,
            pairedAtMs: record.pairedAtMs,
            lastConnectedAtMs: record.lastConnectedAtMs
        )
        if let existingIdx = index.hosts.firstIndex(where: { $0.hostId == trimmedHostId }) {
            index.hosts[existingIdx] = summary
        } else {
            index.hosts.append(summary)
        }
        if makeActive || index.activeHostId == nil {
            index.activeHostId = trimmedHostId
        }
        try persistIndex(index)

        if index.activeHostId == trimmedHostId {
            try syncLegacyActivePointers(accountKey: accountKey, metadata: record.makeConnectionMetadata())
        }
        return summary
    }

    /// Lists all paired hosts stored in the vault, automatically migrating any legacy `session.current` record.
    public func listHosts() throws -> [VaultHostSummary] {
        try loadOrMigrateIndex().hosts
    }

    /// Returns the currently active `hostId` in the multi-host vault, or `nil` when unpaired.
    public func activeHostId() throws -> String? {
        try loadOrMigrateIndex().activeHostId
    }

    /// Switches the active host pointer and mirrors it to legacy current-session pointers for backward compatibility.
    @discardableResult
    public func setActiveHost(hostId: String) throws -> VaultHostRecord {
        let trimmed = hostId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw SessionKeychainError.invalidAccountKey
        }
        guard let record = try loadHost(hostId: trimmed) else {
            throw SessionKeychainError.invalidAccountKey
        }
        var index = try loadOrMigrateIndex()
        index.activeHostId = trimmed
        if !index.hosts.contains(where: { $0.hostId == trimmed }) {
            index.hosts.append(record.summary)
        }
        try persistIndex(index)

        let accountKey = try Self.hostAccountKey(hostId: trimmed)
        try syncLegacyActivePointers(accountKey: accountKey, metadata: record.makeConnectionMetadata())
        return record
    }

    /// Loads a full multi-host record by `hostId`, or `nil` when absent.
    public func loadHost(hostId: String) throws -> VaultHostRecord? {
        _ = try loadOrMigrateIndex()
        let accountKey = try Self.hostAccountKey(hostId: hostId)
        guard let data = try storage.load(service: service, account: accountKey) else {
            return nil
        }
        return try decodeStoredHostRecord(data)
    }

    /// Loads the currently active host record from the multi-host vault (migrating legacy state if needed).
    public func loadActiveHost() throws -> VaultHostRecord? {
        let index = try loadOrMigrateIndex()
        guard let activeId = index.activeHostId else {
            return nil
        }
        return try loadHost(hostId: activeId)
    }

    /// Loads a full multi-host record matching a `deviceId`, or `nil` when absent.
    public func loadHost(forDeviceId deviceId: String) throws -> VaultHostRecord? {
        let trimmed = deviceId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let index = try loadOrMigrateIndex()
        if let match = index.hosts.first(where: { $0.deviceId == trimmed }),
           let host = try loadHost(hostId: match.hostId)
        {
            return host
        }
        for summary in index.hosts {
            if let host = try? loadHost(hostId: summary.hostId), host.session.deviceId == trimmed {
                return host
            }
        }
        return nil
    }

    /// Loads all stored multi-host vault records (active host first).
    public func loadAllHosts() throws -> [VaultHostRecord] {
        let index = try loadOrMigrateIndex()
        var orderedIds: [String] = []
        if let activeId = index.activeHostId {
            orderedIds.append(activeId)
        }
        for summary in index.hosts where !orderedIds.contains(summary.hostId) {
            orderedIds.append(summary.hostId)
        }

        var records: [VaultHostRecord] = []
        var seenHostIds: Set<String> = []
        for hostId in orderedIds {
            if let host = try? loadHost(hostId: hostId),
               seenHostIds.insert(host.hostId).inserted
            {
                records.append(host)
            }
        }
        return records
    }

    /// Loads the E2EE `RemoteSession` for a specific `hostId` (used by multi-host switching & NSE decryption).
    public func loadSession(forHostId hostId: String) throws -> RemoteSession? {
        try loadHost(hostId: hostId)?.session
    }

    /// Loads the E2EE `RemoteSession` matching a `deviceId` across all hosts in the vault or legacy pointer.
    public func loadSession(forDeviceId deviceId: String) throws -> RemoteSession? {
        let trimmed = deviceId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let index = try loadOrMigrateIndex()
        if let match = index.hosts.first(where: { $0.deviceId == trimmed }),
           let host = try loadHost(hostId: match.hostId)
        {
            return host.session
        }
        if let current = try loadCurrentSession(), current.deviceId == trimmed {
            return current
        }
        return nil
    }

    /// Loads all stored `RemoteSession`s across every paired host (active host first) so the NSE can
    /// decrypt lock-screen APNs notifications arriving from any paired PC.
    public func loadAllSessions() throws -> [RemoteSession] {
        let index = try loadOrMigrateIndex()
        var orderedIds: [String] = []
        if let activeId = index.activeHostId {
            orderedIds.append(activeId)
        }
        for summary in index.hosts where !orderedIds.contains(summary.hostId) {
            orderedIds.append(summary.hostId)
        }

        var sessions: [RemoteSession] = []
        var seenDeviceIds: Set<String> = []
        for hostId in orderedIds {
            if let host = try? loadHost(hostId: hostId),
               seenDeviceIds.insert(host.session.deviceId).inserted
            {
                sessions.append(host.session)
            }
        }
        if let current = try? loadCurrentSession(),
           seenDeviceIds.insert(current.deviceId).inserted
        {
            sessions.append(current)
        }
        return sessions
    }

    /// Updates mutable host metadata (label, last known LAN URL, deviceAccess, lastConnectedAtMs) without rewriting E2EE keys.
    @discardableResult
    public func updateHostMetadata(
        hostId: String,
        label: String? = nil,
        lastKnownLanURL: URL?? = nil,
        deviceAccess: String?? = nil,
        lastConnectedAtMs: UInt64? = nil
    ) throws -> VaultHostSummary? {
        guard let existing = try loadHost(hostId: hostId) else {
            return nil
        }
        let updated = VaultHostRecord(
            hostId: existing.hostId,
            label: label ?? existing.label,
            environmentId: existing.environmentId,
            relayURL: existing.relayURL,
            routeToken: existing.routeToken,
            deviceToken: existing.deviceToken,
            lastKnownLanURL: lastKnownLanURL ?? existing.lastKnownLanURL,
            deviceAccess: deviceAccess ?? existing.deviceAccess,
            pairedAtMs: existing.pairedAtMs,
            lastConnectedAtMs: lastConnectedAtMs ?? existing.lastConnectedAtMs,
            session: existing.session
        )
        let isActive = (try activeHostId()) == existing.hostId
        return try saveHost(updated, makeActive: isActive)
    }

    /// Removes a paired host from the vault. If it was active, promotes the next paired host or clears legacy pointers.
    public func deleteHost(hostId: String) throws {
        var index = try loadOrMigrateIndex()
        let accountKey = try Self.hostAccountKey(hostId: hostId)
        try storage.delete(service: service, account: accountKey)
        index.hosts.removeAll { $0.hostId == hostId }

        if index.activeHostId == hostId {
            index.activeHostId = index.hosts.first?.hostId
            if let nextId = index.activeHostId, let nextHost = try loadHost(hostId: nextId) {
                let nextKey = try Self.hostAccountKey(hostId: nextId)
                try syncLegacyActivePointers(accountKey: nextKey, metadata: nextHost.makeConnectionMetadata())
            } else {
                try storage.delete(service: service, account: Self.currentSessionPointerAccount)
                try storage.delete(service: service, account: Self.currentConnectionMetadataAccount)
            }
        }
        try persistIndex(index)
    }

    // MARK: - Backward-Compatible Single-Host APIs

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
        if let accountKey = try loadCurrentAccountKey(),
           let session = try load(accountKey: accountKey)
        {
            return session
        }
        if let rawIndex = try loadRawIndexIfPresent(),
           let activeHostId = rawIndex.activeHostId,
           let host = try loadHost(hostId: activeHostId)
        {
            return host.session
        }
        return nil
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
        if let rawIndex = try loadRawIndexIfPresent(), let activeId = rawIndex.activeHostId {
            try deleteHost(hostId: activeId)
            return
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
        if let data = try storage.load(
            service: service,
            account: Self.currentConnectionMetadataAccount
        ) {
            do {
                return try JSONDecoder().decode(RelayConnectionMetadata.self, from: data)
            } catch {
                throw SessionKeychainError.decodingFailed
            }
        }
        if let rawIndex = try loadRawIndexIfPresent(),
           let activeHostId = rawIndex.activeHostId,
           let host = try loadHost(hostId: activeHostId)
        {
            return host.makeConnectionMetadata()
        }
        return nil
    }

    /// Deletes persisted Relay connection metadata for the active session.
    public func deleteConnectionMetadata() throws {
        try storage.delete(service: service, account: Self.currentConnectionMetadataAccount)
    }

    // MARK: - Internal Vault Helpers & Legacy Migration

    private func loadRawIndexIfPresent() throws -> VaultHostsIndex? {
        guard let data = try storage.load(service: service, account: Self.hostsIndexAccount) else {
            return nil
        }
        do {
            return try JSONDecoder().decode(VaultHostsIndex.self, from: data)
        } catch {
            throw SessionKeychainError.decodingFailed
        }
    }

    private func loadOrMigrateIndex() throws -> VaultHostsIndex {
        if let existing = try loadRawIndexIfPresent() {
            return existing
        }

        // Seamless one-time migration from legacy `session.current` + `session.current.connection`.
        if let legacyKey = try loadCurrentAccountKey(),
           let legacySession = try load(accountKey: legacyKey)
        {
            let legacyMeta = try? loadConnectionMetadata()
            let derivedHostId: String
            if let envId = legacyMeta?.environmentId?.trimmingCharacters(in: .whitespacesAndNewlines),
               !envId.isEmpty
            {
                derivedHostId = envId
            } else {
                derivedHostId = "legacy-\(legacySession.deviceId)"
            }
            let relayURL = legacyMeta?.baseURL ?? URL(string: "https://relay.cobyte.invalid")!
            let label = legacyMeta?.hostLabel
                ?? legacyMeta?.baseURL.host
                ?? "Paired Host"
            let nowMs = UInt64(max(0, Date().timeIntervalSince1970 * 1000.0))

            let migrated = VaultHostRecord(
                hostId: derivedHostId,
                label: label,
                environmentId: legacyMeta?.environmentId,
                relayURL: relayURL,
                routeToken: legacyMeta?.routeToken ?? "",
                deviceToken: legacyMeta?.deviceToken,
                lastKnownLanURL: nil,
                deviceAccess: nil,
                pairedAtMs: nowMs,
                lastConnectedAtMs: nowMs,
                session: legacySession
            )
            let hostKey = try Self.hostAccountKey(hostId: derivedHostId)
            let serialized = try SerializedClientSession(session: legacySession)
            let stored = StoredHostRecord(
                version: Self.storedHostVersion,
                hostId: migrated.hostId,
                label: migrated.label,
                environmentId: migrated.environmentId,
                relayURL: migrated.relayURL,
                routeToken: migrated.routeToken,
                deviceToken: migrated.deviceToken,
                lastKnownLanURL: migrated.lastKnownLanURL,
                deviceAccess: migrated.deviceAccess,
                pairedAtMs: migrated.pairedAtMs,
                lastConnectedAtMs: migrated.lastConnectedAtMs,
                session: serialized
            )
            let encodedHost: Data
            do {
                encodedHost = try JSONEncoder().encode(stored)
            } catch {
                throw SessionKeychainError.encodingFailed
            }
            try storage.save(
                data: encodedHost,
                service: service,
                account: hostKey,
                accessible: accessibility
            )

            let migratedIndex = VaultHostsIndex(
                version: Self.vaultIndexVersion,
                activeHostId: migrated.hostId,
                hosts: [migrated.summary]
            )
            try persistIndex(migratedIndex)
            return migratedIndex
        }

        return VaultHostsIndex(
            version: Self.vaultIndexVersion,
            activeHostId: nil,
            hosts: []
        )
    }

    private func persistIndex(_ index: VaultHostsIndex) throws {
        let data: Data
        do {
            data = try JSONEncoder().encode(index)
        } catch {
            throw SessionKeychainError.encodingFailed
        }
        try storage.save(
            data: data,
            service: service,
            account: Self.hostsIndexAccount,
            accessible: accessibility
        )
    }

    private func syncLegacyActivePointers(
        accountKey: String,
        metadata: RelayConnectionMetadata
    ) throws {
        try storage.save(
            data: Data(accountKey.utf8),
            service: service,
            account: Self.currentSessionPointerAccount,
            accessible: accessibility
        )
        if !metadata.routeToken.isEmpty {
            try saveConnectionMetadata(metadata)
        }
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
              trimmed != Self.currentConnectionMetadataAccount,
              trimmed != Self.hostsIndexAccount
        else {
            throw SessionKeychainError.invalidAccountKey
        }
        return trimmed
    }

    private func encode(_ session: RemoteSession) throws -> Data {
        let payload = try SerializedClientSession(session: session)
        do {
            return try JSONEncoder().encode(payload)
        } catch {
            throw SessionKeychainError.encodingFailed
        }
    }

    private func decode(_ data: Data) throws -> RemoteSession {
        if let hostRecord = try? JSONDecoder().decode(StoredHostRecord.self, from: data) {
            return try hostRecord.session.toRemoteSession()
        }
        let payload: SerializedClientSession
        do {
            payload = try JSONDecoder().decode(SerializedClientSession.self, from: data)
        } catch {
            throw SessionKeychainError.decodingFailed
        }
        return try payload.toRemoteSession()
    }

    private func decodeStoredHostRecord(_ data: Data) throws -> VaultHostRecord {
        let stored: StoredHostRecord
        do {
            stored = try JSONDecoder().decode(StoredHostRecord.self, from: data)
        } catch {
            throw SessionKeychainError.decodingFailed
        }
        let session = try stored.session.toRemoteSession()
        return VaultHostRecord(
            hostId: stored.hostId,
            label: stored.label,
            environmentId: stored.environmentId,
            relayURL: stored.relayURL,
            routeToken: stored.routeToken,
            deviceToken: stored.deviceToken,
            lastKnownLanURL: stored.lastKnownLanURL,
            deviceAccess: stored.deviceAccess,
            pairedAtMs: stored.pairedAtMs,
            lastConnectedAtMs: stored.lastConnectedAtMs,
            session: session
        )
    }
}
