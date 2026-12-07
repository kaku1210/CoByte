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

    /// Determines whether an incoming foreground notification should display a system banner & sound.
    public func shouldPresentForegroundAlert(forThreadId threadId: String?) -> Bool {
        guard isPushEnabled else {
            return false
        }
        let target = threadId?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let target, !target.isEmpty, target == activeForegroundThreadId {
            return false
        }
        return true
    }
}
