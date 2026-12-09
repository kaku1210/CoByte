import Combine
import Foundation
#if os(iOS) && canImport(WidgetKit)
import WidgetKit
#endif

/// User-selectable language preference stored in the shared CoByte App Group container.
public enum AppLanguageSetting: String, CaseIterable, Codable, Sendable, Identifiable {
    case system = "system"
    case zhHans = "zh-Hans"
    case en = "en"

    public var id: String { rawValue }

    /// Native display title so users can always recognize their own language regardless of active UI locale.
    public func displayName(in locale: ResolvedAppLocale = AppLanguagePreferences.shared.resolvedLocale) -> String {
        switch self {
        case .system:
            return locale == .zhHans ? "跟随系统" : "Follow System"
        case .zhHans:
            return "简体中文"
        case .en:
            return "English"
        }
    }
}

/// Concrete supported UI locale resolved from `AppLanguageSetting` and system `Locale.preferredLanguages`.
public enum ResolvedAppLocale: String, CaseIterable, Codable, Sendable {
    case en = "en"
    case zhHans = "zh-Hans"

    public var locale: Locale {
        Locale(identifier: rawValue)
    }

    public var shortBadgeTitle: String {
        self == .zhHans ? "中文" : "EN"
    }

    public var speechLocaleIdentifier: String {
        self == .zhHans ? "zh-CN" : "en-US"
    }

    /// Walks system preferred language tags in priority order and returns the first supported match.
    public static func negotiate(from preferredLanguages: [String]) -> ResolvedAppLocale {
        for raw in preferredLanguages {
            let normalized = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if normalized.hasPrefix("zh") {
                return .zhHans
            }
            if normalized.hasPrefix("en") {
                return .en
            }
        }
        return .en
    }
}

public extension Notification.Name {
    static let cobyteLanguageDidChange = Notification.Name("eat.didyou.cobyte.languageDidChange")
}

/// Thread-safe language preference store shared across the main iOS app, Widget, Share, and Notification extensions.
public final class AppLanguagePreferences: @unchecked Sendable {
    public static let defaultAppGroupIdentifier = "group.eat.didyou.cobyte"
    public static let languageStorageKey = "cobyte.app.language"

    public static let shared = AppLanguagePreferences()

    private let defaults: UserDefaults
    private let isSharedInstance: Bool
    private let lock = NSLock()
    private var preferredLanguagesProvider: () -> [String]

    public init(
        defaults: UserDefaults? = nil,
        appGroupIdentifier: String? = defaultAppGroupIdentifier,
        preferredLanguagesProvider: (() -> [String])? = nil
    ) {
        let runningUnderXCTest =
            ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil ||
            NSClassFromString("XCTestCase") != nil

        if let defaults {
            self.defaults = defaults
            self.isSharedInstance = false
        } else if runningUnderXCTest {
            let testDefaults = UserDefaults(suiteName: "eat.didyou.cobyte.xctest.language") ?? .standard
            testDefaults.removeObject(forKey: Self.languageStorageKey)
            self.defaults = testDefaults
            self.isSharedInstance = true
        } else if let group = appGroupIdentifier, !group.isEmpty, let sharedDefaults = UserDefaults(suiteName: group) {
            self.defaults = sharedDefaults
            self.isSharedInstance = true
        } else {
            self.defaults = .standard
            self.isSharedInstance = true
        }

        if let preferredLanguagesProvider {
            self.preferredLanguagesProvider = preferredLanguagesProvider
        } else if runningUnderXCTest {
            self.preferredLanguagesProvider = { ["en"] }
        } else {
            self.preferredLanguagesProvider = { Locale.preferredLanguages }
        }
    }

    public var setting: AppLanguageSetting {
        get {
            lock.lock()
            defer { lock.unlock() }
            return readSettingLocked()
        }
        set {
            let resolved: ResolvedAppLocale
            let changed: Bool
            lock.lock()
            let previous = readSettingLocked()
            defaults.set(newValue.rawValue, forKey: Self.languageStorageKey)
            resolved = resolveLocked(for: newValue)
            changed = previous != newValue
            lock.unlock()

            guard changed || isSharedInstance else { return }
            if isSharedInstance {
                CoByteDateFormatters.shared.updateLocale(resolved.locale)
            }
            NotificationCenter.default.post(
                name: .cobyteLanguageDidChange,
                object: self,
                userInfo: [
                    "setting": newValue.rawValue,
                    "locale": resolved.rawValue,
                ]
            )
            #if os(iOS) && canImport(WidgetKit)
            if isSharedInstance, Bundle.main.bundlePath.hasSuffix(".app") {
                WidgetCenter.shared.reloadAllTimelines()
            }
            #endif
        }
    }

    public var resolvedLocale: ResolvedAppLocale {
        lock.lock()
        defer { lock.unlock() }
        return resolveLocked(for: readSettingLocked())
    }

    /// Re-reads App Group defaults (useful when an extension wakes or the app returns to foreground).
    @discardableResult
    public func refreshResolvedLocale() -> ResolvedAppLocale {
        let resolved = resolvedLocale
        if isSharedInstance {
            CoByteDateFormatters.shared.updateLocale(resolved.locale)
        }
        return resolved
    }

    private func readSettingLocked() -> AppLanguageSetting {
        guard let raw = defaults.string(forKey: Self.languageStorageKey),
              let parsed = AppLanguageSetting(rawValue: raw)
        else {
            return .system
        }
        return parsed
    }

    private func resolveLocked(for setting: AppLanguageSetting) -> ResolvedAppLocale {
        switch setting {
        case .en:
            return .en
        case .zhHans:
            return .zhHans
        case .system:
            return ResolvedAppLocale.negotiate(from: preferredLanguagesProvider())
        }
    }
}

/// Main-actor observable controller driving instant SwiftUI re-renders when the user switches language.
@MainActor
public final class AppLanguageController: ObservableObject {
    public static let shared = AppLanguageController()

    private let preferences: AppLanguagePreferences
    private var cancellables = Set<AnyCancellable>()
    private var isSynchronizing = false

    @Published public var setting: AppLanguageSetting {
        didSet {
            guard !isSynchronizing else { return }
            if preferences.setting != setting {
                preferences.setting = setting
            }
            let nextResolved = preferences.resolvedLocale
            if resolvedLocale != nextResolved {
                resolvedLocale = nextResolved
            }
        }
    }

    @Published public private(set) var resolvedLocale: ResolvedAppLocale

    public init(preferences: AppLanguagePreferences = .shared) {
        self.preferences = preferences
        let initialSetting = preferences.setting
        let initialLocale = preferences.refreshResolvedLocale()
        self.setting = initialSetting
        self.resolvedLocale = initialLocale

        NotificationCenter.default.publisher(for: .cobyteLanguageDidChange)
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in
                self?.syncFromPreferences()
            }
            .store(in: &cancellables)

        NotificationCenter.default.publisher(for: NSLocale.currentLocaleDidChangeNotification)
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in
                self?.syncFromPreferences()
            }
            .store(in: &cancellables)
    }

    public var swiftLocale: Locale {
        resolvedLocale.locale
    }

    public var isChinese: Bool {
        resolvedLocale == .zhHans
    }

    public func syncFromPreferences() {
        let latestSetting = preferences.setting
        let latestResolved = preferences.refreshResolvedLocale()
        isSynchronizing = true
        if setting != latestSetting {
            setting = latestSetting
        }
        if resolvedLocale != latestResolved {
            resolvedLocale = latestResolved
        }
        isSynchronizing = false
    }
}

/// Deferred bilingual text that resolves dynamically against the active UI locale on read,
/// preventing stale translations when errors or messages outlive a live language switch.
public struct LocalizedText: Equatable, Hashable, Sendable, ExpressibleByStringLiteral, ExpressibleByStringInterpolation, CustomStringConvertible {
    public let en: String
    public let zh: String

    public init(_ en: String, zh: String) {
        self.en = en
        self.zh = zh
    }

    public init(stringLiteral value: String) {
        self.en = value
        self.zh = value
    }

    public init(stringInterpolation: DefaultStringInterpolation) {
        let value = String(stringInterpolation: stringInterpolation)
        self.en = value
        self.zh = value
    }

    @inline(__always)
    public var isEmpty: Bool {
        en.isEmpty && zh.isEmpty
    }

    @inline(__always)
    public func contains(_ substring: String) -> Bool {
        localized.contains(substring)
    }

    public static func fromError(_ error: Swift.Error) -> LocalizedText {
        LocalizedText(
            L10n.errorText(error, locale: .en),
            zh: L10n.errorText(error, locale: .zhHans)
        )
    }

    @inline(__always)
    public var localized: String {
        L10n.tr(en, zh: zh)
    }

    @inline(__always)
    public func localized(in locale: ResolvedAppLocale) -> String {
        L10n.tr(en, zh: zh, locale: locale)
    }

    public var description: String {
        localized
    }
}

/// Deferred bilingual banner message for stored SwiftUI `@State` / `@Published` errors and status notices.
/// Resolves both optional prefix and detail at render time so displayed banners update across live EN/中文 toggles.
public struct LocalizedBannerMessage: Equatable, Hashable, Sendable {
    public let prefix: LocalizedText?
    public let detail: LocalizedText

    public init(prefix: LocalizedText? = nil, detail: LocalizedText) {
        self.prefix = prefix
        self.detail = detail
    }

    public init(_ message: LocalizedText) {
        self.prefix = nil
        self.detail = message
    }

    public init(_ en: String, zh: String) {
        self.prefix = nil
        self.detail = LocalizedText(en, zh: zh)
    }

    public init(error: any Error) {
        self.prefix = nil
        self.detail = LocalizedText(
            L10n.errorText(error, locale: .en),
            zh: L10n.errorText(error, locale: .zhHans)
        )
    }

    public init(prefix enPrefix: String, zh zhPrefix: String, error: any Error) {
        self.prefix = LocalizedText(enPrefix, zh: zhPrefix)
        self.detail = LocalizedText(
            L10n.errorText(error, locale: .en),
            zh: L10n.errorText(error, locale: .zhHans)
        )
    }

    public init(prefix enPrefix: String, zh zhPrefix: String, detail: LocalizedText) {
        self.prefix = LocalizedText(enPrefix, zh: zhPrefix)
        self.detail = detail
    }

    public var isEmpty: Bool {
        let prefixEmpty = prefix?.isEmpty ?? true
        return prefixEmpty && detail.isEmpty
    }

    public func text(in locale: ResolvedAppLocale = AppLanguagePreferences.shared.resolvedLocale) -> String {
        let renderedDetail = detail.localized(in: locale)
        guard let prefix, !prefix.isEmpty else {
            return renderedDetail
        }
        let renderedPrefix = prefix.localized(in: locale)
        if renderedDetail.isEmpty {
            return renderedPrefix
        }
        let separator = locale == .zhHans ? "：" : ": "
        return "\(renderedPrefix)\(separator)\(renderedDetail)"
    }
}

/// Error type whose localized message resolves dynamically for both explicit locales and `L10n.currentLocale`.
public protocol CoByteLocalizableError: LocalizedError {
    func errorDescription(in locale: ResolvedAppLocale) -> String
}

public extension CoByteLocalizableError {
    var errorDescription: String? {
        errorDescription(in: L10n.currentLocale)
    }
}

/// Compile-time-safe bilingual localization helper keeping English source strings alongside Simplified Chinese copy.
public enum L10n {
    @inline(__always)
    public static var currentLocale: ResolvedAppLocale {
        AppLanguagePreferences.shared.resolvedLocale
    }

    @inline(__always)
    public static var isChinese: Bool {
        AppLanguagePreferences.shared.resolvedLocale == .zhHans
    }

    @inline(__always)
    public static func tr(_ en: String, zh: String) -> String {
        AppLanguagePreferences.shared.resolvedLocale == .zhHans ? zh : en
    }

    @inline(__always)
    public static func tr(_ en: String, zh: String, locale: ResolvedAppLocale) -> String {
        locale == .zhHans ? zh : en
    }

    public static func errorText(_ error: any Error, locale: ResolvedAppLocale) -> String {
        if let localizable = error as? CoByteLocalizableError {
            return localizable.errorDescription(in: locale)
        }
        return error.localizedDescription
    }
}

/// Accumulates speech dictation transcript segments across live mid-dictation locale hot-switches
/// so previously dictated text is preserved when `SFSpeechRecognitionTask` restarts in a new locale.
public struct DictationTranscriptAccumulator: Equatable, Sendable {
    public private(set) var activeLocaleIdentifier: String
    public private(set) var committedSegments: [String]
    public private(set) var latestPartialSegment: String

    public init(locale: ResolvedAppLocale = AppLanguagePreferences.shared.resolvedLocale) {
        self.activeLocaleIdentifier = locale.speechLocaleIdentifier
        self.committedSegments = []
        self.latestPartialSegment = ""
    }

    public mutating func reset(for locale: ResolvedAppLocale = AppLanguagePreferences.shared.resolvedLocale) {
        activeLocaleIdentifier = locale.speechLocaleIdentifier
        committedSegments.removeAll()
        latestPartialSegment = ""
    }

    /// Commits any non-empty partial transcript before hot-switching to `locale`.
    /// Returns `true` when the speech recognizer locale changed and the active task should restart.
    @discardableResult
    public mutating func onLanguageSwitch(to locale: ResolvedAppLocale) -> Bool {
        let nextLocaleId = locale.speechLocaleIdentifier
        guard nextLocaleId != activeLocaleIdentifier else {
            return false
        }
        let trimmed = latestPartialSegment.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            committedSegments.append(trimmed)
        }
        latestPartialSegment = ""
        activeLocaleIdentifier = nextLocaleId
        return true
    }

    /// Records the latest recognition segment and returns the combined transcript across all segments.
    public mutating func combinedTranscript(currentSegment: String) -> String {
        latestPartialSegment = currentSegment
        return Self.joinSegments(committedSegments + [currentSegment])
    }

    public var currentCombinedTranscript: String {
        Self.joinSegments(committedSegments + [latestPartialSegment])
    }

    public static func joinSegments(_ segments: [String]) -> String {
        var result = ""
        for raw in segments {
            guard !raw.isEmpty else { continue }
            if result.isEmpty {
                result = raw
            } else if needsASCIISpace(between: result, and: raw) {
                result += " " + raw
            } else {
                result += raw
            }
        }
        return result
    }

    private static func needsASCIISpace(between lhs: String, and rhs: String) -> Bool {
        guard let lastScalar = lhs.unicodeScalars.last,
              let firstScalar = rhs.unicodeScalars.first
        else {
            return false
        }
        return isASCIIWordScalar(lastScalar) && isASCIIWordScalar(firstScalar)
    }

    private static func isASCIIWordScalar(_ scalar: UnicodeScalar) -> Bool {
        let value = scalar.value
        return (value >= 48 && value <= 57)
            || (value >= 65 && value <= 90)
            || (value >= 97 && value <= 122)
            || value == 95
    }
}
