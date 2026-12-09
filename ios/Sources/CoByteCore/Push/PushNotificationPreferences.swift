import Foundation

/// Persists user push notification preferences across the main iOS app and Notification Service Extension,
/// and tracks the currently visible foreground conversation so active chats do not trigger redundant banners.
public final class PushNotificationPreferences: @unchecked Sendable {
    public static let defaultAppGroupIdentifier = "group.eat.didyou.cobyte"
    private static let pushEnabledStorageKey = "cobyte.push.notificationsEnabled"

    public static let shared = PushNotificationPreferences()

    private let defaults: UserDefaults
    private let lock = NSLock()
    private var _activeForegroundThreadId: String?
    private var _activeForegroundHostId: String?
    private var _activeForegroundDeviceId: String?

    public init(defaults: UserDefaults? = nil, appGroupIdentifier: String? = defaultAppGroupIdentifier) {
        if let defaults {
            self.defaults = defaults
        } else if let group = appGroupIdentifier, !group.isEmpty, let sharedDefaults = UserDefaults(suiteName: group) {
            self.defaults = sharedDefaults
        } else {
            self.defaults = .standard
        }
    }

    /// Whether CoByte push notifications are enabled in app settings (defaults to `true`).
    public var isPushEnabled: Bool {
        get {
            lock.lock()
            defer { lock.unlock() }
            if defaults.object(forKey: Self.pushEnabledStorageKey) == nil {
                return true
            }
            return defaults.bool(forKey: Self.pushEnabledStorageKey)
        }
        set {
            lock.lock()
            defaults.set(newValue, forKey: Self.pushEnabledStorageKey)
            lock.unlock()
        }
    }

    /// Currently visible conversation `threadId` while the app is active in foreground, or `nil`.
    public var activeForegroundThreadId: String? {
        get {
            lock.lock()
            defer { lock.unlock() }
            return _activeForegroundThreadId
        }
        set {
            let trimmed = newValue?.trimmingCharacters(in: .whitespacesAndNewlines)
            lock.lock()
            _activeForegroundThreadId = (trimmed?.isEmpty == false) ? trimmed : nil
            lock.unlock()
        }
    }

    /// Currently active paired `hostId` while the app is in foreground, or `nil`.
    public var activeForegroundHostId: String? {
        get {
            lock.lock()
            defer { lock.unlock() }
            return _activeForegroundHostId
        }
        set {
            let trimmed = newValue?.trimmingCharacters(in: .whitespacesAndNewlines)
            lock.lock()
            _activeForegroundHostId = (trimmed?.isEmpty == false) ? trimmed : nil
            lock.unlock()
        }
    }

    /// Currently active paired `deviceId` while the app is in foreground, or `nil`.
    public var activeForegroundDeviceId: String? {
        get {
            lock.lock()
            defer { lock.unlock() }
            return _activeForegroundDeviceId
        }
        set {
            let trimmed = newValue?.trimmingCharacters(in: .whitespacesAndNewlines)
            lock.lock()
            _activeForegroundDeviceId = (trimmed?.isEmpty == false) ? trimmed : nil
            lock.unlock()
        }
    }

    /// Atomically updates the active foreground thread and paired host identity.
    public func setActiveForegroundContext(
        threadId: String?,
        hostId: String? = nil,
        deviceId: String? = nil
    ) {
        let trimmedThread = threadId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedHost = hostId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedDevice = deviceId?.trimmingCharacters(in: .whitespacesAndNewlines)
        lock.lock()
        _activeForegroundThreadId = (trimmedThread?.isEmpty == false) ? trimmedThread : nil
        if let trimmedHost, !trimmedHost.isEmpty {
            _activeForegroundHostId = trimmedHost
        }
        if let trimmedDevice, !trimmedDevice.isEmpty {
            _activeForegroundDeviceId = trimmedDevice
        }
        lock.unlock()
    }

    /// Clears the active foreground thread if it still matches `threadId`.
    public func clearActiveForegroundContext(ifThreadId threadId: String) {
        let trimmed = threadId.trimmingCharacters(in: .whitespacesAndNewlines)
        lock.lock()
        if _activeForegroundThreadId == trimmed {
            _activeForegroundThreadId = nil
        }
        lock.unlock()
    }

    /// Determines whether an incoming foreground notification should display a system banner & sound.
    /// When `hostId` or `deviceId` is provided, suppression requires both the thread AND the active host/device to match.
    public func shouldPresentForegroundAlert(
        forThreadId threadId: String?,
        hostId: String? = nil,
        deviceId: String? = nil
    ) -> Bool {
        guard isPushEnabled else {
            return false
        }
        let targetThread = threadId?.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let targetThread, !targetThread.isEmpty else {
            return true
        }

        lock.lock()
        let currentThread = _activeForegroundThreadId
        let currentHost = _activeForegroundHostId
        let currentDevice = _activeForegroundDeviceId
        lock.unlock()

        guard targetThread == currentThread else {
            return true
        }

        let targetHost = hostId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let targetDevice = deviceId?.trimmingCharacters(in: .whitespacesAndNewlines)

        let hasHost = targetHost?.isEmpty == false
        let hasDevice = targetDevice?.isEmpty == false
        guard hasHost || hasDevice else {
            return true
        }

        if let targetHost, !targetHost.isEmpty {
            guard let currentHost, !currentHost.isEmpty, currentHost == targetHost else {
                return true
            }
        }
        if let targetDevice, !targetDevice.isEmpty {
            guard let currentDevice, !currentDevice.isEmpty, currentDevice == targetDevice else {
                return true
            }
        }
        return false
    }
}
