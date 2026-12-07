import CoByteCore
import Foundation
import UserNotifications

/// Notification Service Extension that decrypts E2EE `c.d` payloads on-device using the shared
/// Keychain `RemoteSession` key and falls back to the redacted alert on any failure.
final class NotificationService: UNNotificationServiceExtension {
    private var contentHandler: ((UNNotificationContent) -> Void)?
    private var bestAttemptContent: UNMutableNotificationContent?

    override func didReceive(
        _ request: UNNotificationRequest,
        withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
    ) {
        self.contentHandler = contentHandler
        let mutableContent = (request.content.mutableCopy() as? UNMutableNotificationContent)
            ?? UNMutableNotificationContent()
        self.bestAttemptContent = mutableContent

        if !PushNotificationPreferences.shared.isPushEnabled {
            mutableContent.sound = nil
            mutableContent.badge = nil
            contentHandler(mutableContent)
            return
        }

        let session = loadPairedSession()
        let processed = APNsPayloadDecryptor.processNotification(
            userInfo: request.content.userInfo,
            session: session,
            fallbackTitle: mutableContent.title,
            fallbackBody: mutableContent.body
        )

        if processed.didDecrypt {
            mutableContent.title = processed.title
            mutableContent.body = processed.body
        }

        contentHandler(mutableContent)
    }

    override func serviceExtensionTimeWillExpire() {
        if let contentHandler, let bestAttemptContent {
            contentHandler(bestAttemptContent)
        }
    }

    private func loadPairedSession() -> RemoteSession? {
        let rawGroup = Bundle.main.object(forInfoDictionaryKey: "CoByteKeychainAccessGroup") as? String
        let trimmed = rawGroup?.trimmingCharacters(in: .whitespacesAndNewlines)
        let accessGroup = (trimmed?.isEmpty == false && trimmed?.contains("$(") == false) ? trimmed : nil
        let keychain = SessionKeychain(
            accessibility: SessionKeychain.lockScreenAccessibility,
            accessGroup: accessGroup
        )
        return try? keychain.loadCurrentSession()
    }
}
