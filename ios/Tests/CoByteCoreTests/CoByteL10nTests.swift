import CryptoKit
import Foundation
#if canImport(UserNotifications)
import UserNotifications
#endif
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
        XCTAssertEqual(zhFallbackPush.title, "CoByte 通知")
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

    #if canImport(UserNotifications)
    func testAPNsNotificationLocalizationAndContentApplication() throws {
        let key = SymmetricKey(data: Data(repeating: 0x3A, count: 32))
        let session = RemoteSession(
            deviceId: "device-l10n",
            signingKey: "host-signing-key",
            writeKey: key,
            readKey: key,
            identity: P256.Signing.PrivateKey()
        )
        let detail = APNsPushDetail(
            eventType: .approvalRequest,
            threadId: "thr-42",
            projectId: "proj-7",
            requestId: "req-9",
            summary: "Allow git push to origin/main"
        )
        let validCiphertext = try APNsPayloadDecryptor.encryptDetail(
            detail,
            using: key,
            deviceId: session.deviceId,
            eventId: "evt-l10n-1"
        )

        func makeMutableContent(
            title: String,
            body: String,
            eventType: String,
            ciphertext: String,
            actionToken: String? = "tok-one-time-secret"
        ) -> UNMutableNotificationContent {
            var custom: [String: Any] = [
                "v": 1,
                "eventId": "evt-l10n-1",
                "eventType": eventType,
                "d": ciphertext,
            ]
            if let actionToken {
                custom["actionToken"] = actionToken
            }
            let content = UNMutableNotificationContent()
            content.title = title
            content.body = body
            content.categoryIdentifier = eventType
            content.userInfo = [
                "aps": [
                    "alert": [
                        "title": title,
                        "body": body,
                    ],
                    "mutable-content": 1,
                    "category": eventType,
                ],
                "c": custom,
            ]
            return content
        }

        // 1) Valid ciphertext with generic outer English title/body -> localized title, preserved decrypted body, intact action metadata.
        for (setting, expectedTitle) in [
            (AppLanguageSetting.en, "Approval Required"),
            (AppLanguageSetting.zhHans, "需要审批"),
        ] {
            AppLanguagePreferences.shared.setting = setting
            let content = makeMutableContent(
                title: "CoByte Update",
                body: "New activity on your CoByte host.",
                eventType: APNsPushEventType.approvalRequest.rawValue,
                ciphertext: validCiphertext
            )
            let result = APNsPayloadDecryptor.processNotification(
                userInfo: content.userInfo,
                session: session,
                fallbackTitle: content.title,
                fallbackBody: content.body
            )
            APNsPayloadDecryptor.apply(result, to: content)

            XCTAssertTrue(result.didDecrypt)
            XCTAssertEqual(content.title, expectedTitle)
            XCTAssertEqual(content.body, "Allow git push to origin/main")
            XCTAssertEqual(content.categoryIdentifier, APNsPushEventType.approvalRequest.rawValue)
            let custom = try XCTUnwrap(content.userInfo["c"] as? [AnyHashable: Any])
            XCTAssertEqual(custom["eventId"] as? String, "evt-l10n-1")
            XCTAssertEqual(custom["eventType"] as? String, APNsPushEventType.approvalRequest.rawValue)
            XCTAssertEqual(custom["actionToken"] as? String, "tok-one-time-secret")
        }

        // 1b) Valid ciphertext with custom non-generic title preserves title verbatim in zh-Hans,
        // and empty decrypted summary falls back cleanly to Chinese body.
        let emptySummaryCiphertext = try APNsPayloadDecryptor.encryptDetail(
            APNsPushDetail(eventType: .taskCompleted, threadId: "thr-43", summary: nil),
            using: key,
            deviceId: session.deviceId,
            eventId: "evt-l10n-1"
        )
        AppLanguagePreferences.shared.setting = .zhHans
        let customTitleContent = makeMutableContent(
            title: "Deploy PR #42",
            body: "New activity on your CoByte host.",
            eventType: APNsPushEventType.taskCompleted.rawValue,
            ciphertext: emptySummaryCiphertext,
            actionToken: nil
        )
        let customTitleResult = APNsPayloadDecryptor.processNotification(
            userInfo: customTitleContent.userInfo,
            session: session,
            fallbackTitle: customTitleContent.title,
            fallbackBody: customTitleContent.body
        )
        APNsPayloadDecryptor.apply(customTitleResult, to: customTitleContent)
        XCTAssertTrue(customTitleResult.didDecrypt)
        XCTAssertEqual(customTitleContent.title, "Deploy PR #42")
        XCTAssertEqual(customTitleContent.body, "打开 CoByte 查看详情。")
        XCTAssertEqual(customTitleContent.categoryIdentifier, APNsPushEventType.taskCompleted.rawValue)

        // 2) Missing session with non-empty outer English alert -> apply updates content and sanitizes actions/ciphertext.
        for (setting, expectedTitle, expectedBody) in [
            (AppLanguageSetting.en, "Approval Required", "New activity on your CoByte host."),
            (AppLanguageSetting.zhHans, "需要审批", "打开 CoByte 查看详情。"),
        ] {
            AppLanguagePreferences.shared.setting = setting
            let content = makeMutableContent(
                title: "CoByte Update",
                body: "New activity on your CoByte host.",
                eventType: APNsPushEventType.approvalRequest.rawValue,
                ciphertext: validCiphertext
            )
            let result = APNsPayloadDecryptor.processNotification(
                userInfo: content.userInfo,
                session: nil,
                fallbackTitle: content.title,
                fallbackBody: content.body
            )
            APNsPayloadDecryptor.apply(result, to: content)

            XCTAssertFalse(result.didDecrypt)
            XCTAssertNil(result.actionToken)
            XCTAssertEqual(content.title, expectedTitle)
            XCTAssertEqual(content.body, expectedBody)
            XCTAssertEqual(content.categoryIdentifier, "")
            let custom = try XCTUnwrap(content.userInfo["c"] as? [AnyHashable: Any])
            XCTAssertEqual(custom["eventId"] as? String, "evt-l10n-1")
            XCTAssertNil(custom["actionToken"])
            XCTAssertNil(custom["d"])
        }

        // 3) Corrupted ciphertext (auth tag failure) with non-empty outer English alert -> sanitized localized fallback.
        let suffix = validCiphertext.hasSuffix("AAAA") ? "BBBB" : "AAAA"
        let tamperedCiphertext = String(validCiphertext.dropLast(4)) + suffix
        for (setting, expectedTitle, expectedBody) in [
            (AppLanguageSetting.en, "Task finished", "Open CoByte to view details."),
            (AppLanguageSetting.zhHans, "任务已完成", "打开 CoByte 查看详情。"),
        ] {
            AppLanguagePreferences.shared.setting = setting
            let content = makeMutableContent(
                title: "Task finished",
                body: "Open CoByte to view details.",
                eventType: APNsPushEventType.taskCompleted.rawValue,
                ciphertext: tamperedCiphertext
            )
            let result = APNsPayloadDecryptor.processNotification(
                userInfo: content.userInfo,
                session: session,
                fallbackTitle: content.title,
                fallbackBody: content.body
            )
            APNsPayloadDecryptor.apply(result, to: content)

            XCTAssertFalse(result.didDecrypt)
            XCTAssertNil(result.actionToken)
            XCTAssertEqual(content.title, expectedTitle)
            XCTAssertEqual(content.body, expectedBody)
            XCTAssertEqual(content.categoryIdentifier, "")
            let custom = try XCTUnwrap(content.userInfo["c"] as? [AnyHashable: Any])
            XCTAssertNil(custom["actionToken"])
            XCTAssertNil(custom["d"])
        }

        // 4) Unknown event type on failure in zh-Hans falls back to generic Chinese title/body.
        AppLanguagePreferences.shared.setting = .zhHans
        let unknownContent = makeMutableContent(
            title: "CoByte",
            body: "New activity on your CoByte host.",
            eventType: "custom_wakeup",
            ciphertext: "not-valid-base64!!!"
        )
        let unknownResult = APNsPayloadDecryptor.processNotification(
            userInfo: unknownContent.userInfo,
            session: session,
            fallbackTitle: unknownContent.title,
            fallbackBody: unknownContent.body
        )
        APNsPayloadDecryptor.apply(unknownResult, to: unknownContent)
        XCTAssertFalse(unknownResult.didDecrypt)
        XCTAssertEqual(unknownContent.title, "CoByte 通知")
        XCTAssertEqual(unknownContent.body, "打开 CoByte 查看详情。")
        XCTAssertEqual(unknownContent.categoryIdentifier, "")

        // 5) Malformed userInfo with non-empty English outer alert still localizes in zh-Hans.
        let malformedZh = APNsPayloadDecryptor.processNotification(
            userInfo: ["invalid": true],
            session: nil,
            fallbackTitle: "CoByte Update",
            fallbackBody: "New activity on your CoByte host."
        )
        XCTAssertFalse(malformedZh.didDecrypt)
        XCTAssertEqual(malformedZh.title, "CoByte 通知")
        XCTAssertEqual(malformedZh.body, "新通知")
    }
    #endif
}
