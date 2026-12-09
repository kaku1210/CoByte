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
            summary: "Allow git push to origin/main",
            actionToken: "tok-one-time-secret"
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

    func testMultiHostKeychainAPNsDecryptionAndSanitizedFallback() throws {
        final class IsolatedMemoryKeychainStorage: KeychainStorage, @unchecked Sendable {
            private let lock = NSLock()
            private var store: [String: Data] = [:]

            func save(data: Data, service: String, account: String, accessible: String) throws {
                lock.lock()
                defer { lock.unlock() }
                store["\(service)::\(account)"] = data
            }

            func load(service: String, account: String) throws -> Data? {
                lock.lock()
                defer { lock.unlock() }
                return store["\(service)::\(account)"]
            }

            func delete(service: String, account: String) throws {
                lock.lock()
                defer { lock.unlock() }
                store.removeValue(forKey: "\(service)::\(account)")
            }
        }

        let storage = IsolatedMemoryKeychainStorage()
        let keychain = SessionKeychain(
            service: "eat.didyou.cobyte.tests.l10n.multihost.\(UUID().uuidString)",
            accessibility: SessionKeychain.lockScreenAccessibility,
            storage: storage
        )

        let keyA = SymmetricKey(data: Data(repeating: 0x1A, count: 32))
        let keyB = SymmetricKey(data: Data(repeating: 0x2B, count: 32))
        let sessionA = RemoteSession(
            deviceId: "device-host-a",
            signingKey: GoldenVector.signingKey,
            writeKey: keyA,
            readKey: keyA,
            identity: P256.Signing.PrivateKey()
        )
        let sessionB = RemoteSession(
            deviceId: "device-host-b",
            signingKey: GoldenVector.signingKey,
            writeKey: keyB,
            readKey: keyB,
            identity: P256.Signing.PrivateKey()
        )

        try keychain.saveHost(
            VaultHostRecord(
                hostId: "host-a",
                label: "Host A",
                relayURL: URL(string: "https://host-a.cobyte.test")!,
                routeToken: "cobyte-route-token-host-a-0123456789abcdef",
                session: sessionA
            ),
            makeActive: true
        )
        try keychain.saveHost(
            VaultHostRecord(
                hostId: "host-b",
                label: "Host B",
                relayURL: URL(string: "https://host-b.cobyte.test")!,
                routeToken: "cobyte-route-token-host-b-0123456789abcdef",
                session: sessionB
            ),
            makeActive: true
        )
        XCTAssertEqual(try keychain.loadCurrentSession()?.deviceId, sessionB.deviceId)

        let hostADetail = APNsPushDetail(
            eventType: .approvalRequest,
            threadId: "thr-host-a-99",
            projectId: "proj-host-a",
            requestId: "req-host-a-7",
            summary: "Host A requests permission to deploy",
            actionToken: "tok-host-a-secret"
        )
        let hostACiphertext = try APNsPayloadDecryptor.encryptDetail(
            hostADetail,
            using: keyA,
            deviceId: sessionA.deviceId,
            eventId: "evt-host-a-1"
        )

        func makeMultiHostContent(ciphertext: String) -> UNMutableNotificationContent {
            let content = UNMutableNotificationContent()
            content.title = "CoByte Update"
            content.body = "New activity on your CoByte host."
            content.categoryIdentifier = APNsPushEventType.approvalRequest.rawValue
            content.userInfo = [
                "aps": [
                    "alert": [
                        "title": "CoByte Update",
                        "body": "New activity on your CoByte host.",
                    ],
                    "mutable-content": 1,
                    "category": APNsPushEventType.approvalRequest.rawValue,
                ],
                "c": [
                    "v": 1,
                    "eventId": "evt-host-a-1",
                    "eventType": APNsPushEventType.approvalRequest.rawValue,
                    "d": ciphertext,
                    "actionToken": "tok-host-a-secret",
                ],
            ]
            return content
        }

        // 1) Notification from non-active Host A (with Host B active, no hostId/deviceId hints) decrypts via keychain scan,
        // localizes title, preserves c.d, and keeps Host A's threadId recoverable on tap in both locales.
        for (setting, expectedTitle) in [
            (AppLanguageSetting.en, "Approval Required"),
            (AppLanguageSetting.zhHans, "需要审批"),
        ] {
            AppLanguagePreferences.shared.setting = setting
            let content = makeMultiHostContent(ciphertext: hostACiphertext)
            let processed = APNsPayloadDecryptor.processNotification(
                userInfo: content.userInfo,
                keychain: keychain,
                fallbackTitle: content.title,
                fallbackBody: content.body
            )
            APNsPayloadDecryptor.apply(processed, to: content)

            XCTAssertTrue(processed.didDecrypt)
            XCTAssertEqual(processed.matchedHostId, "host-a")
            XCTAssertEqual(processed.matchedDeviceId, sessionA.deviceId)
            XCTAssertEqual(content.title, expectedTitle)
            XCTAssertEqual(content.body, "Host A requests permission to deploy")
            XCTAssertEqual(content.categoryIdentifier, APNsPushEventType.approvalRequest.rawValue)
            let custom = try XCTUnwrap(content.userInfo["c"] as? [AnyHashable: Any])
            XCTAssertEqual(custom["d"] as? String, hostACiphertext)
            XCTAssertEqual(custom["actionToken"] as? String, "tok-host-a-secret")
            XCTAssertEqual(custom["hostId"] as? String, "host-a")
            XCTAssertEqual(custom["deviceId"] as? String, sessionA.deviceId)

            // Simulates tapping the delivered notification in CoByteiOSApp with Host B still active.
            let reopened = APNsPayloadDecryptor.processNotification(
                userInfo: content.userInfo,
                keychain: keychain,
                fallbackTitle: content.title,
                fallbackBody: content.body
            )
            XCTAssertTrue(reopened.didDecrypt)
            XCTAssertEqual(reopened.matchedHostId, "host-a")
            XCTAssertEqual(reopened.matchedDeviceId, sessionA.deviceId)
            XCTAssertEqual(reopened.detail?.threadId, "thr-host-a-99")
        }

        // 2) Unmatched third-host key and corrupted ciphertext both fail across all stored sessions
        // and apply sanitized localized fallbacks while stripping categoryIdentifier, actionToken, host hints, and d.
        let unmatchedKey = SymmetricKey(data: Data(repeating: 0x3C, count: 32))
        let unmatchedCiphertext = try APNsPayloadDecryptor.encryptDetail(
            hostADetail,
            using: unmatchedKey,
            deviceId: "device-unknown-host",
            eventId: "evt-host-a-1"
        )
        let suffix = hostACiphertext.hasSuffix("AAAA") ? "BBBB" : "AAAA"
        let corruptedCiphertext = String(hostACiphertext.dropLast(4)) + suffix

        for ciphertext in [unmatchedCiphertext, corruptedCiphertext] {
            for (setting, expectedTitle, expectedBody) in [
                (AppLanguageSetting.en, "Approval Required", "New activity on your CoByte host."),
                (AppLanguageSetting.zhHans, "需要审批", "打开 CoByte 查看详情。"),
            ] {
                AppLanguagePreferences.shared.setting = setting
                let content = makeMultiHostContent(ciphertext: ciphertext)
                let processed = APNsPayloadDecryptor.processNotification(
                    userInfo: content.userInfo,
                    keychain: keychain,
                    fallbackTitle: content.title,
                    fallbackBody: content.body
                )
                APNsPayloadDecryptor.apply(processed, to: content)

                XCTAssertFalse(processed.didDecrypt)
                XCTAssertNil(processed.matchedHostId)
                XCTAssertNil(processed.matchedDeviceId)
                XCTAssertNil(processed.detail)
                XCTAssertNil(processed.actionToken)
                XCTAssertEqual(content.title, expectedTitle)
                XCTAssertEqual(content.body, expectedBody)
                XCTAssertEqual(content.categoryIdentifier, "")
                let custom = try XCTUnwrap(content.userInfo["c"] as? [AnyHashable: Any])
                XCTAssertNil(custom["actionToken"])
                XCTAssertNil(custom["d"])
                XCTAssertNil(custom["hostId"])
                XCTAssertNil(custom["deviceId"])
            }
        }
    }
    #endif

    @MainActor
    func testMultiHostPushQuickApprovalTapRoutingAndForegroundSuppression() async throws {
        final class MultiHostMemoryKeychainStorage: KeychainStorage, @unchecked Sendable {
            private let lock = NSLock()
            private var store: [String: Data] = [:]

            func save(data: Data, service: String, account: String, accessible: String) throws {
                lock.lock()
                defer { lock.unlock() }
                store["\(service)::\(account)"] = data
            }

            func load(service: String, account: String) throws -> Data? {
                lock.lock()
                defer { lock.unlock() }
                return store["\(service)::\(account)"]
            }

            func delete(service: String, account: String) throws {
                lock.lock()
                defer { lock.unlock() }
                store.removeValue(forKey: "\(service)::\(account)")
            }
        }

        final class StaticPathMonitor: NetworkPathObserving, @unchecked Sendable {
            let currentSnapshot = NetworkPathSnapshot(isSatisfied: true, interfaceKind: .cellular)
            func start(onChange: @escaping @Sendable (NetworkPathSnapshot) -> Void) {}
            func stop() {}
        }

        struct RecordedOp: Sendable {
            let host: String
            let deviceId: String
            let op: String
            let params: [String: String]
        }

        final class MultiHostMockTransport: RelayTransport, @unchecked Sendable {
            private let lock = NSLock()
            private let sessionsByHost: [String: RemoteSession]
            private var _ops: [RecordedOp] = []
            private var _rawRequests: [RelayHTTPRequest] = []

            init(sessionsByHost: [String: RemoteSession]) {
                self.sessionsByHost = sessionsByHost
            }

            var ops: [RecordedOp] {
                lock.lock()
                defer { lock.unlock() }
                return _ops
            }

            var rawRequests: [RelayHTTPRequest] {
                lock.lock()
                defer { lock.unlock() }
                return _rawRequests
            }

            func send(_ request: RelayHTTPRequest) async throws -> RelayHTTPResponse {
                let host = request.url.host ?? ""
                lock.lock()
                _rawRequests.append(request)
                lock.unlock()

                guard let session = sessionsByHost[host] else {
                    return RelayHTTPResponse(statusCode: 404, body: Data())
                }
                let wire: RemoteRequest
                let compact: Bool
                if request.body.first == RequestFrame.tag.rawValue {
                    wire = try FrameDecoder.decodeRequestFrame(from: request.body).toRemoteRequest()
                    compact = true
                } else {
                    wire = try JSONDecoder().decode(RemoteRequest.self, from: request.body)
                    compact = false
                }
                let plaintext = try Envelope.openRequest(
                    readKey: session.writeKey,
                    identityPublicKey: session.identity.publicKey,
                    request: wire
                )
                let json = (try? JSONSerialization.jsonObject(with: plaintext) as? [String: Any]) ?? [:]
                let op = json["op"] as? String ?? ""
                let rawParams = json["params"] as? [String: Any] ?? [:]
                var stringParams: [String: String] = [:]
                for (key, value) in rawParams {
                    if let str = value as? String {
                        stringParams[key] = str
                    }
                }
                lock.lock()
                _ops.append(RecordedOp(host: host, deviceId: wire.deviceId, op: op, params: stringParams))
                lock.unlock()

                let replyPlaintext: Data
                switch op {
                case "hb":
                    replyPlaintext = Data(#"{"seq":1}"#.utf8)
                case "push.action.consume":
                    replyPlaintext = Data(#"{"ok":true,"host":"\#(host)"}"#.utf8)
                case "sync.thread":
                    let tid = stringParams["threadId"] ?? ""
                    replyPlaintext = Data(
                        #"{"seq":12,"messages":[{"id":"msg-a-1","role":"assistant","text":"Loaded \#(tid) from \#(host)"}]}"#.utf8
                    )
                default:
                    replyPlaintext = Data(#"{"ok":true}"#.utf8)
                }

                let sealedReply = try Envelope.sealReply(
                    writeKey: session.readKey,
                    request: wire,
                    plaintext: replyPlaintext
                )
                let responseBody = compact
                    ? FrameEncoder.encode(try ReplyFrame(reply: sealedReply))
                    : try JSONEncoder().encode(sealedReply)
                return RelayHTTPResponse(
                    statusCode: 200,
                    headers: ["content-type": compact ? "application/octet-stream" : "application/json"],
                    body: responseBody
                )
            }

            func openEventStream(
                _ request: RelayHTTPRequest,
                idleTimeout: TimeInterval
            ) async throws -> AsyncThrowingStream<Data, Swift.Error> {
                AsyncThrowingStream { $0.finish() }
            }
        }

        let storage = MultiHostMemoryKeychainStorage()
        let keychain = SessionKeychain(
            service: "eat.didyou.cobyte.tests.l10n.multihost-routing.\(UUID().uuidString)",
            accessibility: SessionKeychain.lockScreenAccessibility,
            storage: storage
        )

        let keyA = SymmetricKey(data: Data(repeating: 0x51, count: 32))
        let keyB = SymmetricKey(data: Data(repeating: 0x62, count: 32))
        let sessionA = RemoteSession(
            deviceId: "11111111-1111-4111-8111-111111111111",
            signingKey: GoldenVector.signingKey,
            writeKey: keyA,
            readKey: keyA,
            identity: P256.Signing.PrivateKey()
        )
        let sessionB = RemoteSession(
            deviceId: "22222222-2222-4222-8222-222222222222",
            signingKey: GoldenVector.signingKey,
            writeKey: keyB,
            readKey: keyB,
            identity: P256.Signing.PrivateKey()
        )

        let recordA = VaultHostRecord(
            hostId: "host-a",
            label: "Host A",
            relayURL: URL(string: "https://host-a.cobyte.test")!,
            routeToken: "cobyte-route-token-host-a-0123456789abcdef",
            session: sessionA
        )
        let recordB = VaultHostRecord(
            hostId: "host-b",
            label: "Host B",
            relayURL: URL(string: "https://host-b.cobyte.test")!,
            routeToken: "cobyte-route-token-host-b-0123456789abcdef",
            session: sessionB
        )
        try keychain.saveHost(recordA, makeActive: true)
        try keychain.saveHost(recordB, makeActive: true)
        XCTAssertEqual(try keychain.activeHostId(), "host-b")

        let hostATransport = MultiHostMockTransport(sessionsByHost: ["host-a.cobyte.test": sessionA])
        let hostBTransport = MultiHostMockTransport(sessionsByHost: ["host-b.cobyte.test": sessionB])
        let activeHostBConnector = try RelayClientConnector(
            configuration: recordB.makeConfiguration(),
            session: sessionB,
            transport: hostBTransport
        )

        // 1) Quick approval on Host A notification while Host B is active routes strictly to Host A (0 requests to Host B).
        let hostAApprovalDetail = APNsPushDetail(
            eventType: .approvalRequest,
            threadId: "thr-host-a-approve",
            requestId: "req-a-1",
            summary: "Approve deploy on Host A",
            actionToken: "tok-host-a-only"
        )
        let hostAApprovalCiphertext = try APNsPayloadDecryptor.encryptDetail(
            hostAApprovalDetail,
            using: keyA,
            deviceId: sessionA.deviceId,
            eventId: "evt-host-a-approve"
        )
        // Include a spoofed hostId hint ("host-b") to verify cryptographic match overrides untrusted hints.
        let hostAApprovalUserInfo: [AnyHashable: Any] = [
            "aps": [
                "alert": ["title": "CoByte Update", "body": "New activity on your CoByte host."],
                "mutable-content": 1,
                "category": APNsPushEventType.approvalRequest.rawValue,
            ],
            "c": [
                "v": 1,
                "eventId": "evt-host-a-approve",
                "eventType": APNsPushEventType.approvalRequest.rawValue,
                "d": hostAApprovalCiphertext,
                "actionToken": "tok-host-a-only",
                "hostId": "host-b",
            ],
        ]

        let actionStore = ActionTokenStore()
        let quickActionResult = try await PushNotificationActionRouter.dispatchLockScreenAction(
            userInfo: hostAApprovalUserInfo,
            decision: .allow,
            keychain: keychain,
            activeConnector: activeHostBConnector,
            activeHostId: "host-b",
            actionStore: actionStore,
            transportFactory: { hostATransport }
        )
        let dispatched = try XCTUnwrap(quickActionResult)
        XCTAssertEqual(dispatched.hostId, "host-a")
        XCTAssertEqual(dispatched.deviceId, sessionA.deviceId)
        XCTAssertEqual(dispatched.eventId, "evt-host-a-approve")
        XCTAssertEqual(dispatched.threadId, "thr-host-a-approve")
        XCTAssertFalse(dispatched.usedActiveConnector)
        XCTAssertEqual(hostATransport.ops.count, 1)
        XCTAssertEqual(hostATransport.ops.first?.host, "host-a.cobyte.test")
        XCTAssertEqual(hostATransport.ops.first?.deviceId, sessionA.deviceId)
        XCTAssertEqual(hostATransport.ops.first?.op, "push.action.consume")
        XCTAssertEqual(hostATransport.ops.first?.params["actionToken"], "tok-host-a-only")
        XCTAssertEqual(hostATransport.ops.first?.params["decision"], "allow")
        XCTAssertEqual(hostBTransport.rawRequests.count, 0, "Host A actionToken must never be sent to active Host B")

        // 2) Thread notification encrypted with Host A's key activates Host A on AppConnectionManager and loads Host A's thread.
        let sharedTransport = MultiHostMockTransport(
            sessionsByHost: [
                "host-a.cobyte.test": sessionA,
                "host-b.cobyte.test": sessionB,
            ]
        )
        let outboxFile = FileManager.default.temporaryDirectory
            .appendingPathComponent("cobyte-l10n-multihost-outbox-\(UUID().uuidString).json")
        let manager = AppConnectionManager(
            keychain: keychain,
            outbox: PersistentOutbox(storageURL: outboxFile, keychainStorage: MultiHostMemoryKeychainStorage()),
            snapshotCache: LocalSnapshotCache(rootDirectory: FileManager.default.temporaryDirectory.appendingPathComponent("cobyte-cache-\(UUID().uuidString)")),
            pathMonitor: StaticPathMonitor(),
            transportFactory: { sharedTransport },
            lanDirectEnabled: false
        )
        defer { manager.shutdown() }

        await manager.bootstrap()
        XCTAssertEqual(manager.activeHost?.hostId, "host-b")
        XCTAssertEqual(manager.activeHost?.deviceId, sessionB.deviceId)

        let hostAThreadDetail = APNsPushDetail(
            eventType: .taskCompleted,
            threadId: "thr-host-a-99",
            summary: "Host A task completed"
        )
        let hostAThreadCiphertext = try APNsPayloadDecryptor.encryptDetail(
            hostAThreadDetail,
            using: keyA,
            deviceId: sessionA.deviceId,
            eventId: "evt-host-a-thread"
        )
        let hostAThreadUserInfo: [AnyHashable: Any] = [
            "aps": [
                "alert": ["title": "CoByte Update", "body": "New activity on your CoByte host."],
                "mutable-content": 1,
            ],
            "c": [
                "v": 1,
                "eventId": "evt-host-a-thread",
                "eventType": APNsPushEventType.taskCompleted.rawValue,
                "d": hostAThreadCiphertext,
            ],
        ]

        let routedTarget = try await manager.routeNotificationTap(userInfo: hostAThreadUserInfo)
        let navTarget = try XCTUnwrap(routedTarget)
        XCTAssertEqual(navTarget.hostId, "host-a")
        XCTAssertEqual(navTarget.deviceId, sessionA.deviceId)
        XCTAssertEqual(navTarget.threadId, "thr-host-a-99")
        XCTAssertTrue(navTarget.switchedHost)
        XCTAssertEqual(manager.activeHost?.hostId, "host-a")
        XCTAssertEqual(manager.activeHost?.deviceId, sessionA.deviceId)

        let activeHostAConnector = try XCTUnwrap(manager.connector)
        let snapshot = try await activeHostAConnector.fetchThreadSnapshot(threadId: "thr-host-a-99")
        XCTAssertEqual(snapshot.messages?.first?.text, "Loaded thr-host-a-99 from host-a.cobyte.test")
        let syncThreadOps = sharedTransport.ops.filter { $0.op == "sync.thread" }
        XCTAssertEqual(syncThreadOps.count, 1)
        XCTAssertEqual(syncThreadOps.first?.host, "host-a.cobyte.test")
        XCTAssertEqual(syncThreadOps.first?.deviceId, sessionA.deviceId)

        // 3) Foreground banner suppression checks both threadId AND matched host/device identity.
        let prefsDefaults = try XCTUnwrap(isolatedDefaults)
        let prefs = PushNotificationPreferences(defaults: prefsDefaults)
        prefs.isPushEnabled = true
        prefs.setActiveForegroundContext(threadId: "thr-shared", hostId: "host-b", deviceId: sessionB.deviceId)
        XCTAssertTrue(
            prefs.shouldPresentForegroundAlert(forThreadId: "thr-shared", hostId: "host-a", deviceId: sessionA.deviceId),
            "Viewing a thread on Host B must never suppress a foreground alert from Host A"
        )
        XCTAssertFalse(
            prefs.shouldPresentForegroundAlert(forThreadId: "thr-shared", hostId: "host-b", deviceId: sessionB.deviceId),
            "Viewing the same thread on the matched active Host B should suppress duplicate banner"
        )

        // 4) Unmatched/corrupt notification fails all candidates and sends 0 approval requests.
        let unmatchedKey = SymmetricKey(data: Data(repeating: 0x73, count: 32))
        let unmatchedCiphertext = try APNsPayloadDecryptor.encryptDetail(
            hostAApprovalDetail,
            using: unmatchedKey,
            deviceId: "33333333-3333-4333-8333-333333333333",
            eventId: "evt-unknown-1"
        )
        let unmatchedUserInfo: [AnyHashable: Any] = [
            "aps": [
                "alert": ["title": "CoByte Update", "body": "New activity on your CoByte host."],
                "mutable-content": 1,
                "category": APNsPushEventType.approvalRequest.rawValue,
            ],
            "c": [
                "v": 1,
                "eventId": "evt-unknown-1",
                "eventType": APNsPushEventType.approvalRequest.rawValue,
                "d": unmatchedCiphertext,
                "actionToken": "tok-should-never-send",
                "hostId": "host-b",
            ],
        ]
        let hostACountBefore = hostATransport.rawRequests.count
        let hostBCountBefore = hostBTransport.rawRequests.count
        let rejectedDispatch = try await PushNotificationActionRouter.dispatchLockScreenAction(
            userInfo: unmatchedUserInfo,
            decision: .allow,
            keychain: keychain,
            activeConnector: activeHostBConnector,
            activeHostId: "host-b",
            actionStore: actionStore,
            transportFactory: { hostATransport }
        )
        XCTAssertNil(rejectedDispatch)
        XCTAssertEqual(hostATransport.rawRequests.count, hostACountBefore)
        XCTAssertEqual(hostBTransport.rawRequests.count, hostBCountBefore)
    }

    func testRelayClientConnectorErrorsReLocalizePrefixAndDetailAcrossLiveLanguageToggles() async throws {
        final class FixedResponseTransport: RelayTransport, @unchecked Sendable {
            let statusCode: Int
            let headers: [String: String]
            let body: Data

            init(statusCode: Int, headers: [String: String] = [:], body: Data) {
                self.statusCode = statusCode
                self.headers = headers
                self.body = body
            }

            func send(_ request: RelayHTTPRequest) async throws -> RelayHTTPResponse {
                RelayHTTPResponse(statusCode: statusCode, headers: headers, body: body)
            }

            func openEventStream(
                _ request: RelayHTTPRequest,
                idleTimeout: TimeInterval
            ) async throws -> AsyncThrowingStream<Data, Swift.Error> {
                AsyncThrowingStream { $0.finish() }
            }
        }

        func assertDynamicBilingualSwitch(
            _ error: Error,
            enPrefix: String,
            enDetail: String,
            zhPrefix: String,
            zhDetail: String,
            file: StaticString = #filePath,
            line: UInt = #line
        ) throws {
            AppLanguagePreferences.shared.setting = .en
            let enText = try XCTUnwrap((error as? LocalizedError)?.errorDescription, file: file, line: line)
            XCTAssertEqual(error.localizedDescription, enText, file: file, line: line)
            XCTAssertTrue(enText.contains(enPrefix), "EN '\(enText)' missing prefix '\(enPrefix)'", file: file, line: line)
            XCTAssertTrue(enText.contains(enDetail), "EN '\(enText)' missing detail '\(enDetail)'", file: file, line: line)

            AppLanguagePreferences.shared.setting = .zhHans
            let zhText = try XCTUnwrap((error as? LocalizedError)?.errorDescription, file: file, line: line)
            XCTAssertEqual(error.localizedDescription, zhText, file: file, line: line)
            XCTAssertTrue(zhText.contains(zhPrefix), "ZH '\(zhText)' missing prefix '\(zhPrefix)'", file: file, line: line)
            XCTAssertTrue(zhText.contains(zhDetail), "ZH '\(zhText)' missing detail '\(zhDetail)'", file: file, line: line)
            XCTAssertFalse(zhText.contains(enDetail), "ZH '\(zhText)' leaked English detail '\(enDetail)'", file: file, line: line)

            AppLanguagePreferences.shared.setting = .en
            let enAgain = try XCTUnwrap((error as? LocalizedError)?.errorDescription, file: file, line: line)
            XCTAssertEqual(enAgain, enText, file: file, line: line)
            XCTAssertEqual(error.localizedDescription, enText, file: file, line: line)
        }

        // 1) PairHello malformed ack caught ONCE in EN, then toggled EN -> zh-Hans -> EN.
        AppLanguagePreferences.shared.setting = .en
        let badPairHelloConnector = try RelayClientConnector(
            configuration: RelayClientConfiguration(
                baseURL: URL(string: "https://relay.cobyte.test")!,
                routeToken: "cobyte-route-token-0123456789abcdef0123456789"
            ),
            transport: FixedResponseTransport(statusCode: 200, body: Data("not-json".utf8))
        )
        var pairHelloError: Error?
        do {
            _ = try await badPairHelloConnector.pair(invite: GoldenVector.invite)
            XCTFail("Expected invalid PairHello ack to throw pairingRejected")
        } catch {
            pairHelloError = error
        }
        try assertDynamicBilingualSwitch(
            try XCTUnwrap(pairHelloError),
            enPrefix: "Relay pairing rejected:",
            enDetail: "Host did not return a valid PairHello acknowledgment.",
            zhPrefix: "配对请求被拒绝：",
            zhDetail: "主机未返回有效的配对握手（PairHello）确认响应。"
        )

        // 2) confirmPairing with empty SAS caught ONCE in EN, then toggled EN -> zh-Hans -> EN.
        let pairedKey = SymmetricKey(data: Data(repeating: 0x11, count: 32))
        let pairedSession = RemoteSession(
            deviceId: GoldenVector.deviceId,
            signingKey: GoldenVector.signingKey,
            writeKey: pairedKey,
            readKey: pairedKey,
            identity: P256.Signing.PrivateKey()
        )
        let sasConnector = try RelayClientConnector(
            configuration: RelayClientConfiguration(
                baseURL: URL(string: "https://relay.cobyte.test")!,
                routeToken: "cobyte-route-token-0123456789abcdef0123456789"
            ),
            session: pairedSession,
            transport: FixedResponseTransport(statusCode: 200, body: Data())
        )
        var emptySASError: Error?
        do {
            try await sasConnector.confirmPairing(sas: "")
            XCTFail("Expected empty SAS to throw pairingRejected")
        } catch {
            emptySASError = error
        }
        try assertDynamicBilingualSwitch(
            try XCTUnwrap(emptySASError),
            enPrefix: "Relay pairing rejected:",
            enDetail: "SAS code is required to confirm pairing.",
            zhPrefix: "配对请求被拒绝：",
            zhDetail: "确认配对需要提供 SAS 验证码。"
        )

        // 3) Server-returned pairing errors mapped cleanly into bilingual LocalizedText.
        let serverErrorCases: [(raw: String, enDetail: String, zhDetail: String)] = [
            ("Invalid or expired pairing code.", "Invalid or expired pairing code.", "配对码无效或已过期。"),
            ("Remote gateway paused during pairing; please retry.", "Remote gateway paused during pairing; please retry.", "配对期间远程网关已暂停，请重试。"),
            ("Invalid bootstrap proof", "Invalid bootstrap proof", "无效的引导签名证明。"),
        ]
        for entry in serverErrorCases {
            let connector = try RelayClientConnector(
                configuration: RelayClientConfiguration(baseURL: URL(string: "https://cloud.cobyte.test")!),
                transport: FixedResponseTransport(
                    statusCode: 401,
                    body: Data(#"{"error":"\#(entry.raw)"}"#.utf8)
                )
            )
            var caught: Error?
            do {
                _ = try await connector.pairWithServerCode(
                    pairingCode: "CODE-\(UUID().uuidString.prefix(8))",
                    pendingPairs: PendingServerPairs()
                )
                XCTFail("Expected server pairing rejection for '\(entry.raw)'")
            } catch {
                caught = error
            }
            try assertDynamicBilingualSwitch(
                try XCTUnwrap(caught),
                enPrefix: "Relay pairing rejected:",
                enDetail: entry.enDetail,
                zhPrefix: "配对请求被拒绝：",
                zhDetail: entry.zhDetail
            )
        }

        // 4) Conflict (HTTP 409) and PoP rejection (HTTP 401) from mapHTTPStatusError re-localize both prefix and detail.
        let conflictError = RelayClientConnector.mapHTTPStatusError(statusCode: 409, headers: [:], body: Data())
        try assertDynamicBilingualSwitch(
            conflictError,
            enPrefix: "Relay conflict (HTTP 409):",
            enDetail: "Host confirmation required.",
            zhPrefix: "请求发生冲突（HTTP 409）：",
            zhDetail: "需要主机端确认。"
        )

        let popError = RelayClientConnector.mapHTTPStatusError(
            statusCode: 401,
            headers: [:],
            body: Data(#"{"error":"Invalid device signature"}"#.utf8)
        )
        try assertDynamicBilingualSwitch(
            popError,
            enPrefix: "Relay rejected device proof (invalid_signature):",
            enDetail: "Invalid device signature",
            zhPrefix: "主机拒绝了设备签名证明（invalid_signature）：",
            zhDetail: "设备签名无效。"
        )

        // 5) Remaining associated-detail RelayClientConnectorError cases switch both prefix AND detail dynamically.
        try assertDynamicBilingualSwitch(
            RelayClientConnectorError.httpError(
                statusCode: 503,
                message: RelayClientConnectorError.localizeServerDetail("Remote gateway paused during pairing; please retry.")
            ),
            enPrefix: "Relay returned HTTP 503:",
            enDetail: "Remote gateway paused during pairing; please retry.",
            zhPrefix: "服务返回 HTTP 503：",
            zhDetail: "配对期间远程网关已暂停，请重试。"
        )
        try assertDynamicBilingualSwitch(
            RelayClientConnectorError.malformedResponse(
                LocalizedText("Missing HTTP status line.", zh: "缺少 HTTP 状态行。")
            ),
            enPrefix: "Malformed relay response:",
            enDetail: "Missing HTTP status line.",
            zhPrefix: "服务端响应格式无效：",
            zhDetail: "缺少 HTTP 状态行。"
        )
        try assertDynamicBilingualSwitch(
            RelayClientConnectorError.invalidStreamEvent(
                LocalizedText("SSE line is not valid UTF-8.", zh: "SSE 事件流数据行不是有效的 UTF-8 编码。")
            ),
            enPrefix: "Malformed SSE event payload:",
            enDetail: "SSE line is not valid UTF-8.",
            zhPrefix: "实时事件流数据格式无效：",
            zhDetail: "SSE 事件流数据行不是有效的 UTF-8 编码。"
        )
        try assertDynamicBilingualSwitch(
            RelayClientConnectorError.streamDisconnected(
                LocalizedText("SSE stream terminated before response.", zh: "SSE 事件流在收到响应前已终止。")
            ),
            enPrefix: "SSE event stream disconnected:",
            enDetail: "SSE stream terminated before response.",
            zhPrefix: "实时事件流已断开：",
            zhDetail: "SSE 事件流在收到响应前已终止。"
        )
        try assertDynamicBilingualSwitch(
            RelayClientConnectorError.reconnectExhausted(
                attempts: 3,
                lastReason: .fromError(RelayClientConnectorError.unauthorized)
            ),
            enPrefix: "SSE reconnect exhausted after 3 attempts:",
            enDetail: "Relay route or session temporarily unauthorized (HTTP 401).",
            zhPrefix: "尝试重连 3 次后仍失败：",
            zhDetail: "中继路由或会话暂时未授权（HTTP 401）。"
        )
    }

    func testAllCoreErrorEnumsSupportDynamicRenderTimeLocalization() throws {
        let errors: [any CoByteLocalizableError] = [
            SessionKeychainError.invalidKeyMaterial,
            ShareInboxQueueError.emptyPayload,
            PersistentOutboxError.secretOperationNotPersistable,
            PushActionTokenError.alreadyConsumed(eventId: "evt-1"),
            PushRegistrationError.invalidDeviceToken,
            APNsPayloadDecryptor.Error.ciphertextTooShort,
            Envelope.Error.invalidSignature,
            KeyDerivation.Error.invalidPairProof,
            FrameDecoder.Error.missingTag,
            FrameValidationError.invalidNonce,
        ]

        for error in errors {
            AppLanguagePreferences.shared.setting = .en
            let enText = error.errorDescription(in: .en)
            XCTAssertEqual(error.localizedDescription, enText)
            XCTAssertFalse(enText.isEmpty)

            AppLanguagePreferences.shared.setting = .zhHans
            let zhText = error.errorDescription(in: .zhHans)
            XCTAssertEqual(error.localizedDescription, zhText)
            XCTAssertFalse(zhText.isEmpty)
            XCTAssertNotEqual(enText, zhText)

            AppLanguagePreferences.shared.setting = .en
            XCTAssertEqual(error.localizedDescription, enText)
        }
    }

    func testPairingErrorsReLocalizePrefixAndDetailAcrossLiveLanguageToggles() throws {
        // 1) Catch ServerURLAndCodeError.invalidServerURL ONCE while setting == .en, then toggle EN -> zh-Hans -> EN.
        AppLanguagePreferences.shared.setting = .en
        var caughtServerURLError: Error?
        do {
            _ = try ServerURLAndCodeParser.normalizeServerURL("http://example.com")
            XCTFail("Expected ServerURLAndCodeParser.normalizeServerURL to reject plaintext http://example.com")
        } catch {
            caughtServerURLError = error
        }
        let serverURLError = try XCTUnwrap(caughtServerURLError)

        let serverEnDescription = try XCTUnwrap((serverURLError as? LocalizedError)?.errorDescription)
        XCTAssertEqual(serverURLError.localizedDescription, serverEnDescription)
        XCTAssertTrue(serverEnDescription.contains("Invalid server URL:"))
        XCTAssertTrue(serverEnDescription.contains("Use https://"))

        AppLanguagePreferences.shared.setting = .zhHans
        let serverZhDescription = try XCTUnwrap((serverURLError as? LocalizedError)?.errorDescription)
        XCTAssertEqual(serverURLError.localizedDescription, serverZhDescription)
        XCTAssertTrue(serverZhDescription.contains("无效的服务器地址："))
        XCTAssertTrue(serverZhDescription.contains("请使用 https://"))
        XCTAssertFalse(serverZhDescription.contains("Use https://"))

        AppLanguagePreferences.shared.setting = .en
        let serverEnAgain = try XCTUnwrap((serverURLError as? LocalizedError)?.errorDescription)
        XCTAssertEqual(serverEnAgain, serverEnDescription)
        XCTAssertEqual(serverURLError.localizedDescription, serverEnDescription)

        // 2) Catch RelayPairingLinkError.invalidEndpoint ONCE while setting == .en, then toggle EN -> zh-Hans -> EN.
        var caughtRelayEndpointError: Error?
        do {
            _ = try RelayPairingLink.parse(
                "cobyte-relay://pair?endpoint=http%3A%2F%2Fexample.com&token=tok&code=c&hostKey=h&signingKey=s&expiresAt=9999999999999"
            )
            XCTFail("Expected RelayPairingLink.parse to reject non-loopback http:// endpoint")
        } catch {
            caughtRelayEndpointError = error
        }
        let relayEndpointError = try XCTUnwrap(caughtRelayEndpointError)

        let relayEnDescription = try XCTUnwrap((relayEndpointError as? LocalizedError)?.errorDescription)
        XCTAssertEqual(relayEndpointError.localizedDescription, relayEnDescription)
        XCTAssertTrue(relayEnDescription.contains("Invalid relay endpoint:"))
        XCTAssertTrue(relayEnDescription.contains("Endpoint must use https:// or loopback http://."))

        AppLanguagePreferences.shared.setting = .zhHans
        let relayZhDescription = try XCTUnwrap((relayEndpointError as? LocalizedError)?.errorDescription)
        XCTAssertEqual(relayEndpointError.localizedDescription, relayZhDescription)
        XCTAssertTrue(relayZhDescription.contains("无效的中继端点："))
        XCTAssertTrue(relayZhDescription.contains("端点地址必须使用 https:// 或本地回环 http://。"))
        XCTAssertFalse(relayZhDescription.contains("Endpoint must use https://"))

        AppLanguagePreferences.shared.setting = .en
        let relayEnAgain = try XCTUnwrap((relayEndpointError as? LocalizedError)?.errorDescription)
        XCTAssertEqual(relayEnAgain, relayEnDescription)
        XCTAssertEqual(relayEndpointError.localizedDescription, relayEnDescription)

        // 3) Catch RelayClientConnectorError.invalidConfiguration ONCE while setting == .en, then toggle EN -> zh-Hans -> EN.
        var caughtConfigError: Error?
        do {
            try RelayClientConfiguration(baseURL: URL(string: "http://example.com")!).validate()
            XCTFail("Expected RelayClientConfiguration.validate to reject non-loopback http:// baseURL")
        } catch {
            caughtConfigError = error
        }
        let configError = try XCTUnwrap(caughtConfigError)

        let configEnDescription = try XCTUnwrap((configError as? LocalizedError)?.errorDescription)
        XCTAssertEqual(configError.localizedDescription, configEnDescription)
        XCTAssertTrue(configEnDescription.contains("Invalid relay client configuration:"))
        XCTAssertTrue(configEnDescription.contains("baseURL must use https://"))

        AppLanguagePreferences.shared.setting = .zhHans
        let configZhDescription = try XCTUnwrap((configError as? LocalizedError)?.errorDescription)
        XCTAssertEqual(configError.localizedDescription, configZhDescription)
        XCTAssertTrue(configZhDescription.contains("中继客户端配置无效："))
        XCTAssertTrue(configZhDescription.contains("服务器地址必须使用 https://"))
        XCTAssertFalse(configZhDescription.contains("baseURL must use https://"))

        AppLanguagePreferences.shared.setting = .en
        XCTAssertEqual((configError as? LocalizedError)?.errorDescription, configEnDescription)
    }

    @MainActor
    func testForegroundAndTapNotificationGatingRequiresAuthenticatedDecryptionAndHostMatch() async throws {
        final class MemoryKeychainStorage: KeychainStorage, @unchecked Sendable {
            private let lock = NSLock()
            private var store: [String: Data] = [:]

            func save(data: Data, service: String, account: String, accessible: String) throws {
                lock.lock()
                defer { lock.unlock() }
                store["\(service)::\(account)"] = data
            }

            func load(service: String, account: String) throws -> Data? {
                lock.lock()
                defer { lock.unlock() }
                return store["\(service)::\(account)"]
            }

            func delete(service: String, account: String) throws {
                lock.lock()
                defer { lock.unlock() }
                store.removeValue(forKey: "\(service)::\(account)")
            }
        }

        final class StaticPathMonitor: NetworkPathObserving, @unchecked Sendable {
            let currentSnapshot = NetworkPathSnapshot(isSatisfied: true, interfaceKind: .wifi)
            func start(onChange: @escaping @Sendable (NetworkPathSnapshot) -> Void) {}
            func stop() {}
        }

        final class CountingTransport: RelayTransport, @unchecked Sendable {
            private let lock = NSLock()
            private let sessionsByHost: [String: RemoteSession]
            private var _hostsCalled: [String] = []
            private var _opsCalled: [(host: String, op: String, threadId: String?)] = []

            init(sessionsByHost: [String: RemoteSession]) {
                self.sessionsByHost = sessionsByHost
            }

            var hostsCalled: [String] {
                lock.lock()
                defer { lock.unlock() }
                return _hostsCalled
            }

            var opsCalled: [(host: String, op: String, threadId: String?)] {
                lock.lock()
                defer { lock.unlock() }
                return _opsCalled
            }

            func resetCounts() {
                lock.lock()
                _hostsCalled.removeAll()
                _opsCalled.removeAll()
                lock.unlock()
            }

            func send(_ request: RelayHTTPRequest) async throws -> RelayHTTPResponse {
                let host = request.url.host ?? ""
                lock.lock()
                _hostsCalled.append(host)
                lock.unlock()

                guard let session = sessionsByHost[host] else {
                    return RelayHTTPResponse(statusCode: 404, body: Data())
                }
                let wire: RemoteRequest
                let compact: Bool
                if request.body.first == RequestFrame.tag.rawValue {
                    wire = try FrameDecoder.decodeRequestFrame(from: request.body).toRemoteRequest()
                    compact = true
                } else {
                    wire = try JSONDecoder().decode(RemoteRequest.self, from: request.body)
                    compact = false
                }
                let plaintext = try Envelope.openRequest(
                    readKey: session.writeKey,
                    identityPublicKey: session.identity.publicKey,
                    request: wire
                )
                let json = (try? JSONSerialization.jsonObject(with: plaintext) as? [String: Any]) ?? [:]
                let op = json["op"] as? String ?? ""
                let rawParams = json["params"] as? [String: Any] ?? [:]
                let tid = rawParams["threadId"] as? String
                lock.lock()
                _opsCalled.append((host: host, op: op, threadId: tid))
                lock.unlock()

                let replyPlaintext: Data
                switch op {
                case "hb":
                    replyPlaintext = Data(#"{"seq":1}"#.utf8)
                case "sync.thread":
                    replyPlaintext = Data(#"{"seq":2,"messages":[{"id":"m1","role":"assistant","text":"ok"}]}"#.utf8)
                default:
                    replyPlaintext = Data(#"{"ok":true}"#.utf8)
                }

                let sealedReply = try Envelope.sealReply(
                    writeKey: session.readKey,
                    request: wire,
                    plaintext: replyPlaintext
                )
                let responseBody = compact
                    ? FrameEncoder.encode(try ReplyFrame(reply: sealedReply))
                    : try JSONEncoder().encode(sealedReply)
                return RelayHTTPResponse(
                    statusCode: 200,
                    headers: ["content-type": compact ? "application/octet-stream" : "application/json"],
                    body: responseBody
                )
            }

            func openEventStream(
                _ request: RelayHTTPRequest,
                idleTimeout: TimeInterval
            ) async throws -> AsyncThrowingStream<Data, Swift.Error> {
                AsyncThrowingStream { $0.finish() }
            }
        }

        let storage = MemoryKeychainStorage()
        let keychain = SessionKeychain(
            service: "eat.didyou.cobyte.tests.gating.\(UUID().uuidString)",
            accessibility: SessionKeychain.lockScreenAccessibility,
            storage: storage
        )

        let keyA = SymmetricKey(data: Data(repeating: 0xA1, count: 32))
        let keyB = SymmetricKey(data: Data(repeating: 0xB2, count: 32))
        let sessionA = RemoteSession(
            deviceId: "aaaa1111-1111-4111-8111-111111111111",
            signingKey: GoldenVector.signingKey,
            writeKey: keyA,
            readKey: keyA,
            identity: P256.Signing.PrivateKey()
        )
        let sessionB = RemoteSession(
            deviceId: "bbbb2222-2222-4222-8222-222222222222",
            signingKey: GoldenVector.signingKey,
            writeKey: keyB,
            readKey: keyB,
            identity: P256.Signing.PrivateKey()
        )
        let recordA = VaultHostRecord(
            hostId: "host-a",
            label: "Host A",
            relayURL: URL(string: "https://host-a.cobyte.test")!,
            routeToken: "cobyte-route-token-host-a-0123456789abcdef",
            session: sessionA
        )
        let recordB = VaultHostRecord(
            hostId: "host-b",
            label: "Host B",
            relayURL: URL(string: "https://host-b.cobyte.test")!,
            routeToken: "cobyte-route-token-host-b-0123456789abcdef",
            session: sessionB
        )
        try keychain.saveHost(recordA, makeActive: true)
        try keychain.saveHost(recordB, makeActive: true)

        let transport = CountingTransport(
            sessionsByHost: [
                "host-a.cobyte.test": sessionA,
                "host-b.cobyte.test": sessionB,
            ]
        )
        let outboxFile = FileManager.default.temporaryDirectory
            .appendingPathComponent("cobyte-gating-outbox-\(UUID().uuidString).json")
        let manager = AppConnectionManager(
            keychain: keychain,
            outbox: PersistentOutbox(storageURL: outboxFile, keychainStorage: MemoryKeychainStorage()),
            snapshotCache: LocalSnapshotCache(rootDirectory: FileManager.default.temporaryDirectory.appendingPathComponent("cobyte-gating-cache-\(UUID().uuidString)")),
            pathMonitor: StaticPathMonitor(),
            transportFactory: { transport },
            lanDirectEnabled: false
        )
        defer { manager.shutdown() }
        await manager.bootstrap()
        XCTAssertEqual(manager.activeHost?.hostId, "host-b")
        transport.resetCounts()

        let prefs = PushNotificationPreferences(defaults: try XCTUnwrap(isolatedDefaults))
        prefs.isPushEnabled = true
        prefs.setActiveForegroundContext(threadId: "thr-shared", hostId: "host-b", deviceId: sessionB.deviceId)

        // 1) Missing host identity in internal userInfo never matches active host or suppresses active thread.
        XCTAssertFalse(
            PushNotificationActionRouter.notificationMatchesActiveHost(
                userInfo: nil,
                activeHostId: "host-b",
                activeDeviceId: sessionB.deviceId
            )
        )
        XCTAssertFalse(
            PushNotificationActionRouter.notificationMatchesActiveHost(
                userInfo: ["threadId": "thr-shared"],
                activeHostId: "host-b",
                activeDeviceId: sessionB.deviceId
            )
        )
        XCTAssertFalse(
            PushNotificationActionRouter.notificationMatchesActiveHost(
                userInfo: ["hostId": "  ", "deviceId": ""],
                activeHostId: "host-b",
                activeDeviceId: sessionB.deviceId
            )
        )
        XCTAssertTrue(prefs.shouldPresentForegroundAlert(forThreadId: "thr-shared", hostId: nil, deviceId: nil))
        let emptyActivation = try await manager.activateHostMatching(hostId: nil, deviceId: nil)
        XCTAssertNil(emptyActivation)

        // 2) Undecryptable / wrong-key notification produces nil postedUserInfo, nil tap userInfo,
        // nil routeNotificationTap, 0 requests on both Host A and Host B, and leaves Host B active.
        let wrongKey = SymmetricKey(data: Data(repeating: 0xFE, count: 32))
        let wrongCiphertext = try APNsPayloadDecryptor.encryptDetail(
            APNsPushDetail(eventType: .taskCompleted, threadId: "thr-shared", summary: "Spoofed"),
            using: wrongKey,
            deviceId: "cccc3333-3333-4333-8333-333333333333",
            eventId: "evt-wrong-key"
        )
        let wrongUserInfo: [AnyHashable: Any] = [
            "aps": [
                "alert": ["title": "CoByte Update", "body": "New activity on your CoByte host."],
                "mutable-content": 1,
            ],
            "c": [
                "v": 1,
                "eventId": "evt-wrong-key",
                "eventType": APNsPushEventType.taskCompleted.rawValue,
                "d": wrongCiphertext,
                "hostId": "host-b",
                "deviceId": sessionB.deviceId,
            ],
        ]

        let wrongForegroundPlan = PushNotificationActionRouter.resolveForegroundNotificationPlan(
            userInfo: wrongUserInfo,
            keychain: keychain,
            preferences: prefs
        )
        XCTAssertNil(wrongForegroundPlan.postedUserInfo)
        XCTAssertTrue(wrongForegroundPlan.shouldPresentBanner)
        XCTAssertNil(PushNotificationActionRouter.resolveNotificationTapUserInfo(userInfo: wrongUserInfo, keychain: keychain))
        let wrongRoute = try await manager.routeNotificationTap(userInfo: wrongUserInfo)
        XCTAssertNil(wrongRoute)
        XCTAssertEqual(manager.activeHost?.hostId, "host-b")
        XCTAssertTrue(transport.hostsCalled.isEmpty, "Unauthenticated notification must send 0 requests to Host A and Host B")

        // 3) Authenticated Host A notification while Host B is active:
        // Foreground plan emits Host A identity (rejected by Host B active predicate -> 0 requests to Host B);
        // Tap switches to Host A and queries only Host A.
        let hostACiphertext = try APNsPayloadDecryptor.encryptDetail(
            APNsPushDetail(eventType: .taskCompleted, threadId: "thr-shared", summary: "Host A finished"),
            using: keyA,
            deviceId: sessionA.deviceId,
            eventId: "evt-host-a-fg"
        )
        let hostAUserInfo: [AnyHashable: Any] = [
            "aps": [
                "alert": ["title": "CoByte Update", "body": "New activity on your CoByte host."],
                "mutable-content": 1,
            ],
            "c": [
                "v": 1,
                "eventId": "evt-host-a-fg",
                "eventType": APNsPushEventType.taskCompleted.rawValue,
                "d": hostACiphertext,
            ],
        ]

        let hostAPlan = PushNotificationActionRouter.resolveForegroundNotificationPlan(
            userInfo: hostAUserInfo,
            keychain: keychain,
            preferences: prefs
        )
        XCTAssertEqual(
            hostAPlan.postedUserInfo,
            [
                "hostId": "host-a",
                "deviceId": sessionA.deviceId,
                "threadId": "thr-shared",
            ]
        )
        XCTAssertTrue(hostAPlan.shouldPresentBanner, "Host A alert must not be suppressed by active Host B thread")
        XCTAssertFalse(
            PushNotificationActionRouter.notificationMatchesActiveHost(
                userInfo: hostAPlan.postedUserInfo,
                activeHostId: manager.activeHost?.hostId,
                activeDeviceId: manager.activeHost?.deviceId
            ),
            "Host B view must reject Host A foreground event"
        )
        XCTAssertTrue(transport.hostsCalled.isEmpty)

        let tapUserInfo = PushNotificationActionRouter.resolveNotificationTapUserInfo(
            userInfo: hostAUserInfo,
            keychain: keychain
        )
        XCTAssertEqual(tapUserInfo?["hostId"], "host-a")
        XCTAssertEqual(tapUserInfo?["deviceId"], sessionA.deviceId)
        XCTAssertEqual(tapUserInfo?["threadId"], "thr-shared")

        let routed = try await manager.routeNotificationTap(userInfo: hostAUserInfo)
        XCTAssertEqual(routed?.hostId, "host-a")
        XCTAssertEqual(routed?.deviceId, sessionA.deviceId)
        XCTAssertEqual(routed?.threadId, "thr-shared")
        XCTAssertEqual(routed?.switchedHost, true)
        XCTAssertEqual(manager.activeHost?.hostId, "host-a")

        let hostAConnector = try XCTUnwrap(manager.connector)
        _ = try await hostAConnector.fetchThreadSnapshot(threadId: "thr-shared")
        XCTAssertFalse(transport.hostsCalled.contains("host-b.cobyte.test"), "Host B must receive 0 requests on Host A tap")
        XCTAssertTrue(transport.opsCalled.contains(where: { $0.host == "host-a.cobyte.test" && $0.op == "sync.thread" && $0.threadId == "thr-shared" }))
    }

    @MainActor
    func testActionTokenCryptographicIntegrityAndZeroOutboundRequestsOnTampering() async throws {
        final class MemoryKeychainStorage: KeychainStorage, @unchecked Sendable {
            private let lock = NSLock()
            private var store: [String: Data] = [:]

            func save(data: Data, service: String, account: String, accessible: String) throws {
                lock.lock()
                defer { lock.unlock() }
                store["\(service)::\(account)"] = data
            }

            func load(service: String, account: String) throws -> Data? {
                lock.lock()
                defer { lock.unlock() }
                return store["\(service)::\(account)"]
            }

            func delete(service: String, account: String) throws {
                lock.lock()
                defer { lock.unlock() }
                store.removeValue(forKey: "\(service)::\(account)")
            }
        }

        final class StaticPathMonitor: NetworkPathObserving, @unchecked Sendable {
            let currentSnapshot = NetworkPathSnapshot(isSatisfied: true, interfaceKind: .wifi)
            func start(onChange: @escaping @Sendable (NetworkPathSnapshot) -> Void) {}
            func stop() {}
        }

        final class RecordingTransport: RelayTransport, @unchecked Sendable {
            private let lock = NSLock()
            private let session: RemoteSession
            private var _ops: [(op: String, decision: String?, token: String?)] = []

            init(session: RemoteSession) {
                self.session = session
            }

            var ops: [(op: String, decision: String?, token: String?)] {
                lock.lock()
                defer { lock.unlock() }
                return _ops
            }

            func resetOps() {
                lock.lock()
                _ops.removeAll()
                lock.unlock()
            }

            func send(_ request: RelayHTTPRequest) async throws -> RelayHTTPResponse {
                let wire: RemoteRequest
                let compact: Bool
                if request.body.first == RequestFrame.tag.rawValue {
                    wire = try FrameDecoder.decodeRequestFrame(from: request.body).toRemoteRequest()
                    compact = true
                } else {
                    wire = try JSONDecoder().decode(RemoteRequest.self, from: request.body)
                    compact = false
                }
                let plaintext = try Envelope.openRequest(
                    readKey: session.writeKey,
                    identityPublicKey: session.identity.publicKey,
                    request: wire
                )
                let json = (try? JSONSerialization.jsonObject(with: plaintext) as? [String: Any]) ?? [:]
                let op = json["op"] as? String ?? ""
                let params = json["params"] as? [String: Any] ?? [:]
                lock.lock()
                _ops.append((op: op, decision: params["decision"] as? String, token: params["actionToken"] as? String))
                lock.unlock()

                let replyPlaintext: Data
                switch op {
                case "hb":
                    replyPlaintext = Data(#"{"seq":1}"#.utf8)
                case "sync.thread":
                    replyPlaintext = Data(#"{"seq":2,"messages":[{"id":"m1","role":"assistant","text":"ok"}]}"#.utf8)
                default:
                    replyPlaintext = Data(#"{"ok":true}"#.utf8)
                }

                let sealedReply = try Envelope.sealReply(
                    writeKey: session.readKey,
                    request: wire,
                    plaintext: replyPlaintext
                )
                let body = compact
                    ? FrameEncoder.encode(try ReplyFrame(reply: sealedReply))
                    : try JSONEncoder().encode(sealedReply)
                return RelayHTTPResponse(
                    statusCode: 200,
                    headers: ["content-type": compact ? "application/octet-stream" : "application/json"],
                    body: body
                )
            }

            func openEventStream(
                _ request: RelayHTTPRequest,
                idleTimeout: TimeInterval
            ) async throws -> AsyncThrowingStream<Data, Swift.Error> {
                AsyncThrowingStream { $0.finish() }
            }
        }

        final class DualHostRoutingTransport: RelayTransport, @unchecked Sendable {
            private let transportsByHost: [String: RecordingTransport]

            init(transportsByHost: [String: RecordingTransport]) {
                self.transportsByHost = transportsByHost
            }

            func send(_ request: RelayHTTPRequest) async throws -> RelayHTTPResponse {
                guard let host = request.url.host, let target = transportsByHost[host] else {
                    return RelayHTTPResponse(statusCode: 404, body: Data())
                }
                return try await target.send(request)
            }

            func openEventStream(
                _ request: RelayHTTPRequest,
                idleTimeout: TimeInterval
            ) async throws -> AsyncThrowingStream<Data, Swift.Error> {
                AsyncThrowingStream { $0.finish() }
            }
        }

        let storage = MemoryKeychainStorage()
        let keychain = SessionKeychain(
            service: "eat.didyou.cobyte.tests.token-integrity.\(UUID().uuidString)",
            accessibility: SessionKeychain.lockScreenAccessibility,
            storage: storage
        )

        let keyA = SymmetricKey(data: Data(repeating: 0x31, count: 32))
        let keyB = SymmetricKey(data: Data(repeating: 0x42, count: 32))
        let sessionA = RemoteSession(
            deviceId: "1111aaaa-1111-4111-8111-111111111111",
            signingKey: GoldenVector.signingKey,
            writeKey: keyA,
            readKey: keyA,
            identity: P256.Signing.PrivateKey()
        )
        let sessionB = RemoteSession(
            deviceId: "2222bbbb-2222-4222-8222-222222222222",
            signingKey: GoldenVector.signingKey,
            writeKey: keyB,
            readKey: keyB,
            identity: P256.Signing.PrivateKey()
        )
        let recordA = VaultHostRecord(
            hostId: "host-a",
            label: "Host A",
            relayURL: URL(string: "https://host-a.cobyte.test")!,
            routeToken: "cobyte-route-token-host-a-0123456789abcdef",
            session: sessionA
        )
        let recordB = VaultHostRecord(
            hostId: "host-b",
            label: "Host B",
            relayURL: URL(string: "https://host-b.cobyte.test")!,
            routeToken: "cobyte-route-token-host-b-0123456789abcdef",
            session: sessionB
        )
        try keychain.saveHost(recordA, makeActive: true)
        try keychain.saveHost(recordB, makeActive: true)

        let transportA = RecordingTransport(session: sessionA)
        let transportB = RecordingTransport(session: sessionB)
        let routingTransport = DualHostRoutingTransport(transportsByHost: [
            "host-a.cobyte.test": transportA,
            "host-b.cobyte.test": transportB,
        ])
        let outboxFile = FileManager.default.temporaryDirectory
            .appendingPathComponent("cobyte-tok-outbox-\(UUID().uuidString).json")
        let manager = AppConnectionManager(
            keychain: keychain,
            outbox: PersistentOutbox(storageURL: outboxFile, keychainStorage: MemoryKeychainStorage()),
            snapshotCache: LocalSnapshotCache(
                rootDirectory: FileManager.default.temporaryDirectory
                    .appendingPathComponent("cobyte-tok-cache-\(UUID().uuidString)")
            ),
            pathMonitor: StaticPathMonitor(),
            transportFactory: { routingTransport },
            lanDirectEnabled: false
        )
        defer { manager.shutdown() }
        await manager.bootstrap()
        XCTAssertEqual(manager.activeHost?.hostId, "host-b")
        transportA.resetOps()
        transportB.resetOps()

        let activeHostBConnector = try RelayClientConnector(
            configuration: recordB.makeConfiguration(),
            session: sessionB,
            transport: transportB
        )
        let actionStore = ActionTokenStore()
        let prefs = PushNotificationPreferences(defaults: try XCTUnwrap(isolatedDefaults))
        prefs.isPushEnabled = true

        // Case 1: Tampered outer payload.c.actionToken (valid ciphertext for Host A with sealed token).
        let sealedApprovalCiphertext = try APNsPayloadDecryptor.encryptDetail(
            APNsPushDetail(
                eventType: .approvalRequest,
                threadId: "thr-a-1",
                requestId: "req-a-1",
                summary: "Run migration",
                actionToken: "tok_sealed_host_a_12345"
            ),
            using: keyA,
            deviceId: sessionA.deviceId,
            eventId: "evt-tampered-tok"
        )
        let tamperedOuterTokenUserInfo: [AnyHashable: Any] = [
            "aps": [
                "alert": ["title": "CoByte Update", "body": "New activity on your CoByte host."],
                "mutable-content": 1,
                "category": APNsPushEventType.approvalRequest.rawValue,
            ],
            "c": [
                "v": 1,
                "eventId": "evt-tampered-tok",
                "eventType": APNsPushEventType.approvalRequest.rawValue,
                "d": sealedApprovalCiphertext,
                "actionToken": "tok_TAMPERED_outer_99999",
            ],
        ]
        let tamperedDecrypted = APNsPayloadDecryptor.processNotification(
            userInfo: tamperedOuterTokenUserInfo,
            keychain: keychain
        )
        XCTAssertFalse(tamperedDecrypted.didDecrypt)
        XCTAssertNil(tamperedDecrypted.detail)
        XCTAssertNil(tamperedDecrypted.actionToken)
        XCTAssertNil(tamperedDecrypted.matchedHostId)
        XCTAssertNil(tamperedDecrypted.matchedDeviceId)
        #if canImport(UserNotifications)
        let tamperedContent = UNMutableNotificationContent()
        tamperedContent.userInfo = tamperedOuterTokenUserInfo
        tamperedContent.categoryIdentifier = APNsPushEventType.approvalRequest.rawValue
        APNsPayloadDecryptor.apply(tamperedDecrypted, to: tamperedContent)
        XCTAssertEqual(tamperedContent.categoryIdentifier, "")
        XCTAssertNil((tamperedContent.userInfo["c"] as? [AnyHashable: Any])?["actionToken"])
        XCTAssertNil((tamperedContent.userInfo["c"] as? [AnyHashable: Any])?["d"])
        XCTAssertNil((tamperedContent.userInfo["c"] as? [AnyHashable: Any])?["hostId"])
        XCTAssertNil((tamperedContent.userInfo["c"] as? [AnyHashable: Any])?["deviceId"])
        #endif

        // Case 2: Injected outer actionToken when detail.actionToken == nil.
        let unsealedTokenCiphertext = try APNsPayloadDecryptor.encryptDetail(
            APNsPushDetail(
                eventType: .approvalRequest,
                threadId: "thr-a-2",
                requestId: "req-a-2",
                summary: "Approval without sealed token",
                actionToken: nil
            ),
            using: keyA,
            deviceId: sessionA.deviceId,
            eventId: "evt-injected-tok"
        )
        let injectedTokenUserInfo: [AnyHashable: Any] = [
            "aps": [
                "alert": ["title": "CoByte Update", "body": "New activity on your CoByte host."],
                "mutable-content": 1,
                "category": APNsPushEventType.approvalRequest.rawValue,
            ],
            "c": [
                "v": 1,
                "eventId": "evt-injected-tok",
                "eventType": APNsPushEventType.approvalRequest.rawValue,
                "d": unsealedTokenCiphertext,
                "actionToken": "tok_injected_outer_12345",
            ],
        ]
        let injectedDecrypted = APNsPayloadDecryptor.processNotification(
            userInfo: injectedTokenUserInfo,
            keychain: keychain
        )
        XCTAssertFalse(injectedDecrypted.didDecrypt)
        XCTAssertNil(injectedDecrypted.detail)
        XCTAssertNil(injectedDecrypted.actionToken)
        XCTAssertNil(injectedDecrypted.matchedHostId)
        XCTAssertNil(injectedDecrypted.matchedDeviceId)

        // Case 3: Stripped outer actionToken when detail.actionToken != nil (omitted and whitespace).
        let strippedOuterCiphertext = try APNsPayloadDecryptor.encryptDetail(
            APNsPushDetail(
                eventType: .approvalRequest,
                threadId: "thr-a-3",
                requestId: "req-a-3",
                summary: "Approval with stripped outer token",
                actionToken: "tok_sealed_present_12345"
            ),
            using: keyA,
            deviceId: sessionA.deviceId,
            eventId: "evt-stripped-tok"
        )
        let strippedOuterTokenUserInfo: [AnyHashable: Any] = [
            "aps": [
                "alert": ["title": "CoByte Update", "body": "New activity on your CoByte host."],
                "mutable-content": 1,
                "category": APNsPushEventType.approvalRequest.rawValue,
            ],
            "c": [
                "v": 1,
                "eventId": "evt-stripped-tok",
                "eventType": APNsPushEventType.approvalRequest.rawValue,
                "d": strippedOuterCiphertext,
            ],
        ]
        let strippedDecrypted = APNsPayloadDecryptor.processNotification(
            userInfo: strippedOuterTokenUserInfo,
            keychain: keychain
        )
        XCTAssertFalse(strippedDecrypted.didDecrypt)
        XCTAssertNil(strippedDecrypted.detail)
        XCTAssertNil(strippedDecrypted.actionToken)
        XCTAssertNil(strippedDecrypted.matchedHostId)
        XCTAssertNil(strippedDecrypted.matchedDeviceId)

        // Case 4: actionToken on task_completed (both matching outer/sealed token and outer-only injection).
        let taskWithTokenCiphertext = try APNsPayloadDecryptor.encryptDetail(
            APNsPushDetail(
                eventType: .taskCompleted,
                threadId: "thr-a-4",
                requestId: "req-a-4",
                summary: "Task done",
                actionToken: "tok_task_completed_12345"
            ),
            using: keyA,
            deviceId: sessionA.deviceId,
            eventId: "evt-task-with-tok"
        )
        let taskWithTokenUserInfo: [AnyHashable: Any] = [
            "aps": [
                "alert": ["title": "CoByte Update", "body": "New activity on your CoByte host."],
                "mutable-content": 1,
                "category": APNsPushEventType.taskCompleted.rawValue,
            ],
            "c": [
                "v": 1,
                "eventId": "evt-task-with-tok",
                "eventType": APNsPushEventType.taskCompleted.rawValue,
                "d": taskWithTokenCiphertext,
                "actionToken": "tok_task_completed_12345",
            ],
        ]
        let taskWithTokenDecrypted = APNsPayloadDecryptor.processNotification(
            userInfo: taskWithTokenUserInfo,
            keychain: keychain
        )
        XCTAssertFalse(taskWithTokenDecrypted.didDecrypt)
        XCTAssertNil(taskWithTokenDecrypted.detail)
        XCTAssertNil(taskWithTokenDecrypted.actionToken)
        XCTAssertNil(taskWithTokenDecrypted.matchedHostId)
        XCTAssertNil(taskWithTokenDecrypted.matchedDeviceId)

        // Case 5: eventType mismatch (task_completed ciphertext with outer approval_request + actionToken).
        let mismatchedTypeCiphertext = try APNsPayloadDecryptor.encryptDetail(
            APNsPushDetail(
                eventType: .taskCompleted,
                threadId: "thr-a-5",
                requestId: "req-a-5",
                summary: "Task done",
                actionToken: "tok_mismatch_type_12345"
            ),
            using: keyA,
            deviceId: sessionA.deviceId,
            eventId: "evt-type-mismatch"
        )
        let mismatchedTypeUserInfo: [AnyHashable: Any] = [
            "aps": [
                "alert": ["title": "CoByte Update", "body": "New activity on your CoByte host."],
                "mutable-content": 1,
                "category": APNsPushEventType.approvalRequest.rawValue,
            ],
            "c": [
                "v": 1,
                "eventId": "evt-type-mismatch",
                "eventType": APNsPushEventType.approvalRequest.rawValue,
                "d": mismatchedTypeCiphertext,
                "actionToken": "tok_mismatch_type_12345",
            ],
        ]
        let mismatchedDecrypted = APNsPayloadDecryptor.processNotification(
            userInfo: mismatchedTypeUserInfo,
            keychain: keychain
        )
        XCTAssertFalse(mismatchedDecrypted.didDecrypt)
        XCTAssertNil(mismatchedDecrypted.detail)
        XCTAssertNil(mismatchedDecrypted.actionToken)
        XCTAssertNil(mismatchedDecrypted.matchedHostId)
        XCTAssertNil(mismatchedDecrypted.matchedDeviceId)

        // Verify ALL 4 entry points reject every tampered notification with 0 outbound requests on BOTH Host A & Host B.
        let tamperedCases: [(threadId: String, userInfo: [AnyHashable: Any])] = [
            ("thr-a-1", tamperedOuterTokenUserInfo),
            ("thr-a-2", injectedTokenUserInfo),
            ("thr-a-3", strippedOuterTokenUserInfo),
            ("thr-a-4", taskWithTokenUserInfo),
            ("thr-a-5", mismatchedTypeUserInfo),
        ]
        for tamperedCase in tamperedCases {
            // Set active foreground context to Host A + tampered thread so suppression would fire if authentication wrongly passed.
            prefs.setActiveForegroundContext(
                threadId: tamperedCase.threadId,
                hostId: "host-a",
                deviceId: sessionA.deviceId
            )

            // Entry point 1: resolveForegroundNotificationPlan
            let fgPlan = PushNotificationActionRouter.resolveForegroundNotificationPlan(
                userInfo: tamperedCase.userInfo,
                keychain: keychain,
                preferences: prefs
            )
            XCTAssertNil(fgPlan.postedUserInfo)
            XCTAssertTrue(
                fgPlan.shouldPresentBanner,
                "Failed actionToken authentication must not match active-thread suppression"
            )

            // Entry point 2: resolveNotificationTapUserInfo + routeNotificationTap
            XCTAssertNil(
                PushNotificationActionRouter.resolveNotificationTapUserInfo(
                    userInfo: tamperedCase.userInfo,
                    keychain: keychain
                )
            )
            let routed = try await manager.routeNotificationTap(userInfo: tamperedCase.userInfo)
            XCTAssertNil(routed)
            XCTAssertEqual(manager.activeHost?.hostId, "host-b")

            // Entry point 3: dispatchLockScreenAction(.allow)
            let allowResult = try await PushNotificationActionRouter.dispatchLockScreenAction(
                userInfo: tamperedCase.userInfo,
                decision: .allow,
                keychain: keychain,
                activeConnector: activeHostBConnector,
                activeHostId: "host-b",
                actionStore: actionStore,
                transportFactory: { transportA }
            )
            XCTAssertNil(allowResult)

            // Entry point 4: dispatchLockScreenAction(.deny)
            let denyResult = try await PushNotificationActionRouter.dispatchLockScreenAction(
                userInfo: tamperedCase.userInfo,
                decision: .deny,
                keychain: keychain,
                activeConnector: activeHostBConnector,
                activeHostId: "host-b",
                actionStore: actionStore,
                transportFactory: { transportA }
            )
            XCTAssertNil(denyResult)
        }
        XCTAssertEqual(transportA.ops.count, 0)
        XCTAssertEqual(transportB.ops.count, 0)

        // Case 6: Valid tokenless notifications (task_completed and chat-scoped approval_request with nil/nil tokens)
        // still decrypt and route foreground/tap strictly to matched Host A.
        let tokenlessTaskCiphertext = try APNsPayloadDecryptor.encryptDetail(
            APNsPushDetail(
                eventType: .taskCompleted,
                threadId: "thr-a-tokenless-task",
                summary: "Build succeeded",
                actionToken: nil
            ),
            using: keyA,
            deviceId: sessionA.deviceId,
            eventId: "evt-tokenless-task"
        )
        let tokenlessTaskUserInfo: [AnyHashable: Any] = [
            "aps": [
                "alert": ["title": "CoByte Update", "body": "New activity on your CoByte host."],
                "mutable-content": 1,
                "category": APNsPushEventType.taskCompleted.rawValue,
            ],
            "c": [
                "v": 1,
                "eventId": "evt-tokenless-task",
                "eventType": APNsPushEventType.taskCompleted.rawValue,
                "d": tokenlessTaskCiphertext,
            ],
        ]
        let tokenlessApprovalCiphertext = try APNsPayloadDecryptor.encryptDetail(
            APNsPushDetail(
                eventType: .approvalRequest,
                threadId: "thr-a-tokenless-chat",
                requestId: "req-a-chat-1",
                summary: "Chat-scoped approval waiting",
                actionToken: nil
            ),
            using: keyA,
            deviceId: sessionA.deviceId,
            eventId: "evt-tokenless-approval"
        )
        let tokenlessApprovalUserInfo: [AnyHashable: Any] = [
            "aps": [
                "alert": ["title": "CoByte Update", "body": "New activity on your CoByte host."],
                "mutable-content": 1,
                "category": APNsPushEventType.approvalRequest.rawValue,
            ],
            "c": [
                "v": 1,
                "eventId": "evt-tokenless-approval",
                "eventType": APNsPushEventType.approvalRequest.rawValue,
                "d": tokenlessApprovalCiphertext,
            ],
        ]

        prefs.setActiveForegroundContext(threadId: "thr-b-active", hostId: "host-b", deviceId: sessionB.deviceId)
        for (expectedThreadId, userInfo) in [
            ("thr-a-tokenless-task", tokenlessTaskUserInfo),
            ("thr-a-tokenless-chat", tokenlessApprovalUserInfo),
        ] {
            let decrypted = APNsPayloadDecryptor.processNotification(userInfo: userInfo, keychain: keychain)
            XCTAssertTrue(decrypted.didDecrypt)
            XCTAssertNil(decrypted.actionToken)
            XCTAssertEqual(decrypted.matchedHostId, "host-a")
            XCTAssertEqual(decrypted.matchedDeviceId, sessionA.deviceId)

            let fgPlan = PushNotificationActionRouter.resolveForegroundNotificationPlan(
                userInfo: userInfo,
                keychain: keychain,
                preferences: prefs
            )
            XCTAssertEqual(
                fgPlan.postedUserInfo,
                [
                    "hostId": "host-a",
                    "deviceId": sessionA.deviceId,
                    "threadId": expectedThreadId,
                ]
            )
            XCTAssertTrue(fgPlan.shouldPresentBanner)

            let tapInfo = PushNotificationActionRouter.resolveNotificationTapUserInfo(
                userInfo: userInfo,
                keychain: keychain
            )
            XCTAssertEqual(tapInfo?["hostId"], "host-a")
            XCTAssertEqual(tapInfo?["deviceId"], sessionA.deviceId)
            XCTAssertEqual(tapInfo?["threadId"], expectedThreadId)
        }

        // Tap routing for tokenless Host A notification switches active host to Host A without hitting Host B.
        let routedTokenless = try await manager.routeNotificationTap(userInfo: tokenlessApprovalUserInfo)
        XCTAssertEqual(routedTokenless?.hostId, "host-a")
        XCTAssertEqual(routedTokenless?.deviceId, sessionA.deviceId)
        XCTAssertEqual(routedTokenless?.threadId, "thr-a-tokenless-chat")
        XCTAssertEqual(routedTokenless?.switchedHost, true)
        XCTAssertEqual(manager.activeHost?.hostId, "host-a")
        XCTAssertEqual(transportB.ops.count, 0)
        transportA.resetOps()

        // Case 7: Valid Allow and Deny with matching sealed actionToken dispatch strictly to Host A.
        for (index, decision) in [PushActionDecision.allow, PushActionDecision.deny].enumerated() {
            let eventId = "evt-valid-\(index)"
            let token = "tok_valid_host_a_\(index)_abcdef"
            let validCiphertext = try APNsPayloadDecryptor.encryptDetail(
                APNsPushDetail(
                    eventType: .approvalRequest,
                    threadId: "thr-a-valid",
                    requestId: "req-a-valid-\(index)",
                    summary: "Approve action \(index)",
                    actionToken: token
                ),
                using: keyA,
                deviceId: sessionA.deviceId,
                eventId: eventId
            )
            let validUserInfo: [AnyHashable: Any] = [
                "aps": [
                    "alert": ["title": "CoByte Update", "body": "New activity on your CoByte host."],
                    "mutable-content": 1,
                    "category": APNsPushEventType.approvalRequest.rawValue,
                ],
                "c": [
                    "v": 1,
                    "eventId": eventId,
                    "eventType": APNsPushEventType.approvalRequest.rawValue,
                    "d": validCiphertext,
                    "actionToken": token,
                ],
            ]
            let dispatched = try await PushNotificationActionRouter.dispatchLockScreenAction(
                userInfo: validUserInfo,
                decision: decision,
                keychain: keychain,
                activeConnector: activeHostBConnector,
                activeHostId: "host-b",
                actionStore: actionStore,
                transportFactory: { transportA }
            )
            let unwrapped = try XCTUnwrap(dispatched)
            XCTAssertEqual(unwrapped.hostId, "host-a")
            XCTAssertEqual(unwrapped.deviceId, sessionA.deviceId)
            XCTAssertFalse(unwrapped.usedActiveConnector)
        }

        XCTAssertEqual(transportA.ops.count, 2)
        XCTAssertEqual(transportA.ops[0].op, "push.action.consume")
        XCTAssertEqual(transportA.ops[0].decision, "allow")
        XCTAssertEqual(transportA.ops[1].op, "push.action.consume")
        XCTAssertEqual(transportA.ops[1].decision, "deny")
        XCTAssertEqual(transportB.ops.count, 0)
    }

    func testLocalizedBannerMessageSwitchesPrefixAndDetailAcrossLiveLanguageToggles() {
        // 1) Client-constructed RelayClientConnectorError wrapped once in LocalizedBannerMessage.
        AppLanguagePreferences.shared.setting = .en
        let clientBanner = LocalizedBannerMessage(
            prefix: "Failed to send message",
            zh: "消息发送失败",
            error: RelayClientConnectorError.unauthorized
        )

        let clientEn = clientBanner.text(in: .en)
        XCTAssertEqual(
            clientEn,
            "Failed to send message: Relay route or session temporarily unauthorized (HTTP 401)."
        )
        XCTAssertEqual(clientBanner.text(), clientEn)

        AppLanguagePreferences.shared.setting = .zhHans
        let clientZh = clientBanner.text(in: .zhHans)
        XCTAssertEqual(
            clientZh,
            "消息发送失败：中继路由或会话暂时未授权（HTTP 401）。"
        )
        XCTAssertEqual(clientBanner.text(), clientZh)
        XCTAssertFalse(clientZh.contains("Failed to send message"))
        XCTAssertFalse(clientZh.contains("temporarily unauthorized"))

        AppLanguagePreferences.shared.setting = .en
        XCTAssertEqual(clientBanner.text(), clientEn)

        // 2) Server-mapped RelayClientConnectorError wrapped once in LocalizedBannerMessage.
        let serverError = RelayClientConnector.mapHTTPStatusError(
            statusCode: 401,
            headers: [:],
            body: Data(#"{"error":"Invalid device signature"}"#.utf8)
        )
        let serverBanner = LocalizedBannerMessage(
            prefix: "Could not load attachment",
            zh: "无法加载附件",
            error: serverError
        )

        let serverEn = serverBanner.text(in: .en)
        XCTAssertTrue(serverEn.hasPrefix("Could not load attachment: "))
        XCTAssertTrue(serverEn.contains("Relay rejected device proof (invalid_signature): Invalid device signature"))

        AppLanguagePreferences.shared.setting = .zhHans
        let serverZh = serverBanner.text(in: .zhHans)
        XCTAssertTrue(serverZh.hasPrefix("无法加载附件："))
        XCTAssertTrue(serverZh.contains("主机拒绝了设备签名证明（invalid_signature）：设备签名无效。"))
        XCTAssertFalse(serverZh.contains("Could not load attachment"))
        XCTAssertFalse(serverZh.contains("Invalid device signature"))

        AppLanguagePreferences.shared.setting = .en
        XCTAssertEqual(serverBanner.text(), serverEn)
    }

    func testDictationTranscriptAccumulatorHotSwitchesLocalesPreservingSegmentsAndDraftPrefix() {
        // Simulate SuperComposerView's draft prefix composition across live en -> zhHans -> en switches.
        let baseDraft = "Review PR #42:"
        var composerDraft = baseDraft
        let applyToComposer: (String) -> Void = { partial in
            let prefix = baseDraft.isEmpty ? "" : "\(baseDraft) "
            composerDraft = prefix + partial
        }

        var accumulator = DictationTranscriptAccumulator(locale: .en)
        XCTAssertEqual(accumulator.activeLocaleIdentifier, "en-US")
        XCTAssertTrue(accumulator.committedSegments.isEmpty)

        // Same-locale notification is a no-op.
        XCTAssertFalse(accumulator.onLanguageSwitch(to: .en))

        // Dictate initial English partial segment.
        let enPartial1 = accumulator.combinedTranscript(currentSegment: "Hello")
        XCTAssertEqual(enPartial1, "Hello")
        let enPartial2 = accumulator.combinedTranscript(currentSegment: "Hello team")
        XCTAssertEqual(enPartial2, "Hello team")
        applyToComposer(enPartial2)
        XCTAssertEqual(composerDraft, "Review PR #42: Hello team")

        // Live mid-dictation switch en -> zhHans commits "Hello team" and hot-restarts in zh-CN.
        XCTAssertTrue(accumulator.onLanguageSwitch(to: .zhHans))
        XCTAssertEqual(accumulator.activeLocaleIdentifier, "zh-CN")
        XCTAssertEqual(accumulator.committedSegments, ["Hello team"])
        XCTAssertEqual(accumulator.latestPartialSegment, "")
        XCTAssertEqual(accumulator.currentCombinedTranscript, "Hello team")

        // Dictate Chinese segment: no extra space inserted adjacent to CJK characters.
        let zhPartial = accumulator.combinedTranscript(currentSegment: "请检查日志")
        XCTAssertEqual(zhPartial, "Hello team请检查日志")
        applyToComposer(zhPartial)
        XCTAssertEqual(composerDraft, "Review PR #42: Hello team请检查日志")

        // Live mid-dictation switch zhHans -> en commits Chinese segment and restarts in en-US.
        XCTAssertTrue(accumulator.onLanguageSwitch(to: .en))
        XCTAssertEqual(accumulator.activeLocaleIdentifier, "en-US")
        XCTAssertEqual(accumulator.committedSegments, ["Hello team", "请检查日志"])
        XCTAssertEqual(accumulator.latestPartialSegment, "")

        // Dictate trailing English segment: no extra space after CJK character.
        let enAfterZh = accumulator.combinedTranscript(currentSegment: "now")
        XCTAssertEqual(enAfterZh, "Hello team请检查日志now")
        applyToComposer(enAfterZh)
        XCTAssertEqual(composerDraft, "Review PR #42: Hello team请检查日志now")

        // ASCII-to-ASCII boundary across an empty intermediate locale switch inserts exactly one space.
        var asciiBoundaryAccumulator = DictationTranscriptAccumulator(locale: .en)
        _ = asciiBoundaryAccumulator.combinedTranscript(currentSegment: "Deploy")
        XCTAssertTrue(asciiBoundaryAccumulator.onLanguageSwitch(to: .zhHans))
        XCTAssertTrue(asciiBoundaryAccumulator.onLanguageSwitch(to: .en))
        XCTAssertEqual(asciiBoundaryAccumulator.committedSegments, ["Deploy"])
        let joinedAscii = asciiBoundaryAccumulator.combinedTranscript(currentSegment: "ready")
        XCTAssertEqual(joinedAscii, "Deploy ready")

        // Reset clears committed and partial segments for a fresh dictation session.
        accumulator.reset(for: .zhHans)
        XCTAssertEqual(accumulator.activeLocaleIdentifier, "zh-CN")
        XCTAssertTrue(accumulator.committedSegments.isEmpty)
        XCTAssertEqual(accumulator.latestPartialSegment, "")
        XCTAssertEqual(accumulator.currentCombinedTranscript, "")
    }
}
