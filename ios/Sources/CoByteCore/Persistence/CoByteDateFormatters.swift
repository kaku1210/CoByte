import Foundation

/// Shared thread-safe cached date and relative-time formatters so SwiftUI list cells
/// never allocate expensive `RelativeDateTimeFormatter` / `DateFormatter` instances per row.
public final class CoByteDateFormatters: @unchecked Sendable {
    public static let shared = CoByteDateFormatters(locale: AppLanguagePreferences.shared.resolvedLocale.locale)

    private let lock = NSLock()
    private let abbreviatedRelativeFormatter: RelativeDateTimeFormatter
    private let shortRelativeFormatter: RelativeDateTimeFormatter
    private let shortTimeFormatter: DateFormatter
    private let shortDateTimeFormatter: DateFormatter
    private let iso8601WithFraction: ISO8601DateFormatter
    private let iso8601Basic: ISO8601DateFormatter

    public init(locale: Locale = .autoupdatingCurrent) {
        let abbrev = RelativeDateTimeFormatter()
        abbrev.locale = locale
        abbrev.unitsStyle = .abbreviated
        self.abbreviatedRelativeFormatter = abbrev

        let shortRel = RelativeDateTimeFormatter()
        shortRel.locale = locale
        shortRel.unitsStyle = .short
        self.shortRelativeFormatter = shortRel

        let timeFmt = DateFormatter()
        timeFmt.locale = locale
        timeFmt.dateStyle = .none
        timeFmt.timeStyle = .short
        self.shortTimeFormatter = timeFmt

        let dateTimeFmt = DateFormatter()
        dateTimeFmt.locale = locale
        dateTimeFmt.dateStyle = .short
        dateTimeFmt.timeStyle = .short
        self.shortDateTimeFormatter = dateTimeFmt

        let isoFraction = ISO8601DateFormatter()
        isoFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        self.iso8601WithFraction = isoFraction

        let isoBasic = ISO8601DateFormatter()
        isoBasic.formatOptions = [.withInternetDateTime]
        self.iso8601Basic = isoBasic
    }

    /// Updates cached formatters in place when the active app language changes.
    public func updateLocale(_ locale: Locale) {
        lock.lock()
        abbreviatedRelativeFormatter.locale = locale
        shortRelativeFormatter.locale = locale
        shortTimeFormatter.locale = locale
        shortDateTimeFormatter.locale = locale
        lock.unlock()
    }

    /// Formats a Unix millisecond timestamp as an abbreviated relative string (e.g. `"2m ago"`).
    public func relativeTime(
        fromMs timestampMs: UInt64,
        relativeTo referenceDate: Date = Date(),
        abbreviated: Bool = true
    ) -> String {
        guard timestampMs > 0 else { return "" }
        let date = Date(timeIntervalSince1970: TimeInterval(timestampMs) / 1000.0)
        lock.lock()
        defer { lock.unlock() }
        let formatter = abbreviated ? abbreviatedRelativeFormatter : shortRelativeFormatter
        return formatter.localizedString(for: date, relativeTo: referenceDate)
    }

    /// Formats a Unix millisecond timestamp as a localized short time string (e.g. `"14:32"`).
    public func shortTime(fromMs timestampMs: UInt64) -> String {
        guard timestampMs > 0 else { return "" }
        let date = Date(timeIntervalSince1970: TimeInterval(timestampMs) / 1000.0)
        lock.lock()
        defer { lock.unlock() }
        return shortTimeFormatter.string(from: date)
    }

    /// Formats a Unix millisecond timestamp as a localized short date + time string.
    public func shortDateTime(fromMs timestampMs: UInt64) -> String {
        guard timestampMs > 0 else { return "" }
        let date = Date(timeIntervalSince1970: TimeInterval(timestampMs) / 1000.0)
        lock.lock()
        defer { lock.unlock() }
        return shortDateTimeFormatter.string(from: date)
    }

    /// Formats a remaining approval/snooze TTL countdown (`MM:SS` or `"Expired"`).
    public func countdownString(
        untilMs expiresAtMs: UInt64,
        nowMs: UInt64 = UInt64(max(0, Date().timeIntervalSince1970 * 1000.0))
    ) -> String {
        guard expiresAtMs > nowMs else {
            return L10n.tr("Expired", zh: "已过期")
        }
        let remainingSeconds = Int((expiresAtMs - nowMs) / 1000)
        let minutes = remainingSeconds / 60
        let seconds = remainingSeconds % 60
        return String(format: "%02d:%02d", minutes, seconds)
    }

    /// Parses an ISO-8601 timestamp string (with or without fractional seconds) into a `Date`.
    public func parseISO8601(_ value: String) -> Date? {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        lock.lock()
        defer { lock.unlock() }
        return iso8601WithFraction.date(from: trimmed) ?? iso8601Basic.date(from: trimmed)
    }
}
