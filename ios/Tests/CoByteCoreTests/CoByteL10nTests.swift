import Foundation
import XCTest
@testable import CoByteCore

final class CoByteL10nTests: XCTestCase {
    private var isolatedSuiteName: String!
    private var isolatedDefaults: UserDefaults!

    override func setUp() {
        super.setUp()
        isolatedSuiteName = "eat.didyou.cobyte.tests.l10n.\(UUID().uuidString)"
        isolatedDefaults = UserDefaults(suiteName: isolatedSuiteName)
        isolatedDefaults?.removePersistentDomain(forName: isolatedSuiteName)
        AppLanguagePreferences.shared.setting = .system
    }

    override func tearDown() {
        AppLanguagePreferences.shared.setting = .system
        if let suite = isolatedSuiteName {
            isolatedDefaults?.removePersistentDomain(forName: suite)
        }
        isolatedDefaults = nil
        isolatedSuiteName = nil
        super.tearDown()
    }

    func testNegotiatePreferredLanguagesPriority() {
        XCTAssertEqual(ResolvedAppLocale.negotiate(from: ["zh-Hans-CN", "en-US"]), .zhHans)
        XCTAssertEqual(ResolvedAppLocale.negotiate(from: ["zh-Hant-HK"]), .zhHans)
        XCTAssertEqual(ResolvedAppLocale.negotiate(from: ["en-US", "zh-Hans"]), .en)
        XCTAssertEqual(ResolvedAppLocale.negotiate(from: ["ja-JP", "zh-CN"]), .zhHans)
        XCTAssertEqual(ResolvedAppLocale.negotiate(from: ["fr-FR"]), .en)
        XCTAssertEqual(ResolvedAppLocale.negotiate(from: []), .en)
    }

    func testIsolatedPreferencesPersistenceAndSwitching() throws {
        let defaults = try XCTUnwrap(isolatedDefaults)

        let chineseSystemPrefs = AppLanguagePreferences(
            defaults: defaults,
            preferredLanguagesProvider: { ["zh-Hans-CN", "en-US"] }
        )
        XCTAssertEqual(chineseSystemPrefs.setting, .system)
        XCTAssertEqual(chineseSystemPrefs.resolvedLocale, .zhHans)

        chineseSystemPrefs.setting = .en
        XCTAssertEqual(chineseSystemPrefs.setting, .en)
        XCTAssertEqual(chineseSystemPrefs.resolvedLocale, .en)
        XCTAssertEqual(
            defaults.string(forKey: AppLanguagePreferences.languageStorageKey),
            AppLanguageSetting.en.rawValue
        )

        // New instance reading the same defaults suite preserves the persisted override.
        let reloadedPrefs = AppLanguagePreferences(
            defaults: defaults,
            preferredLanguagesProvider: { ["zh-Hans-CN", "en-US"] }
        )
        XCTAssertEqual(reloadedPrefs.setting, .en)
        XCTAssertEqual(reloadedPrefs.resolvedLocale, .en)

        reloadedPrefs.setting = .zhHans
        XCTAssertEqual(reloadedPrefs.setting, .zhHans)
        XCTAssertEqual(reloadedPrefs.resolvedLocale, .zhHans)
        XCTAssertEqual(
            defaults.string(forKey: AppLanguagePreferences.languageStorageKey),
            AppLanguageSetting.zhHans.rawValue
        )

        reloadedPrefs.setting = .system
        XCTAssertEqual(reloadedPrefs.setting, .system)
        XCTAssertEqual(reloadedPrefs.resolvedLocale, .zhHans)

        let englishSystemPrefs = AppLanguagePreferences(
            defaults: defaults,
            preferredLanguagesProvider: { ["en-US", "zh-Hans"] }
        )
        XCTAssertEqual(englishSystemPrefs.setting, .system)
        XCTAssertEqual(englishSystemPrefs.resolvedLocale, .en)
    }

    func testL10nExplicitLocaleAndSharedPreferencesSwitching() {
        XCTAssertEqual(L10n.tr("Settings", zh: "设置", locale: .en), "Settings")
        XCTAssertEqual(L10n.tr("Settings", zh: "设置", locale: .zhHans), "设置")
        XCTAssertEqual(AppLanguageSetting.system.displayName(in: .en), "Follow System")
        XCTAssertEqual(AppLanguageSetting.system.displayName(in: .zhHans), "跟随系统")

        // Under XCTest, `.system` defaults to English (`["en"]`).
        AppLanguagePreferences.shared.setting = .system
        XCTAssertEqual(L10n.currentLocale, .en)
        XCTAssertFalse(L10n.isChinese)
        XCTAssertEqual(L10n.tr("Settings", zh: "设置"), "Settings")
        XCTAssertEqual(AppConnectionStatus.onlineLan(latencyMs: 5).shortLabel, "LAN 5ms")

        AppLanguagePreferences.shared.setting = .zhHans
        XCTAssertEqual(L10n.currentLocale, .zhHans)
        XCTAssertTrue(L10n.isChinese)
        XCTAssertEqual(L10n.tr("Settings", zh: "设置"), "设置")
        XCTAssertEqual(AppConnectionStatus.onlineLan(latencyMs: 5).shortLabel, "局域网 5ms")

        let zhFallbackPush = APNsPayloadDecryptor.processNotification(
            userInfo: ["invalid": true],
            session: nil
        )
        XCTAssertEqual(zhFallbackPush.title, "CoByte")
        XCTAssertEqual(zhFallbackPush.body, "新通知")

        AppLanguagePreferences.shared.setting = .en
        XCTAssertEqual(L10n.currentLocale, .en)
        XCTAssertEqual(L10n.tr("Settings", zh: "设置"), "Settings")

        let enFallbackPush = APNsPayloadDecryptor.processNotification(
            userInfo: ["invalid": true],
            session: nil
        )
        XCTAssertEqual(enFallbackPush.title, "CoByte")
        XCTAssertEqual(enFallbackPush.body, "New notification")
    }
}
