import Capacitor
import Foundation
import UIKit
import UserNotifications

/// APNs registration, actionable notification categories and lock-screen quick replies.
@objc(CoByteNotificationsPlugin)
public class CoByteNotificationsPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "CoByteNotificationsPlugin"
    public let jsName = "CoByteNotifications"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "requestAuthorization", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "registerForPush", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "consumePendingReplies", returnType: CAPPluginReturnPromise),
    ]

    static let approvalCategory = "COBYTE_APPROVAL"
    static let pendingKey = "pendingReplies"
    private var tokenCall: CAPPluginCall?

    override public func load() {
        UNUserNotificationCenter.current().delegate = self
        registerCategories()
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(didRegister(_:)), name: .capacitorDidRegisterForRemoteNotifications, object: nil)
        center.addObserver(self, selector: #selector(didFail(_:)), name: .capacitorDidFailToRegisterForRemoteNotifications, object: nil)
        center.addObserver(self, selector: #selector(openURL(_:)), name: .capacitorOpenURL, object: nil)
    }

    private func registerCategories() {
        let approve = UNNotificationAction(identifier: "approve", title: "Approve", options: [.authenticationRequired])
        let reject = UNNotificationAction(identifier: "reject", title: "Reject", options: [.destructive, .authenticationRequired])
        let reply = UNTextInputNotificationAction(
            identifier: "reply", title: "Reply", options: [.authenticationRequired],
            textInputButtonTitle: "Send", textInputPlaceholder: "Reply to the agent")
        let category = UNNotificationCategory(
            identifier: Self.approvalCategory, actions: [approve, reject, reply], intentIdentifiers: [], options: [])
        UNUserNotificationCenter.current().setNotificationCategories([category])
    }

    @objc func requestAuthorization(_ call: CAPPluginCall) {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge, .sound]) { granted, _ in
            call.resolve(["granted": granted])
        }
    }

    @objc func registerForPush(_ call: CAPPluginCall) {
        tokenCall = call
        DispatchQueue.main.async { UIApplication.shared.registerForRemoteNotifications() }
    }

    @objc func consumePendingReplies(_ call: CAPPluginCall) {
        let defaults = CoByteShared.defaults
        let replies = defaults.array(forKey: Self.pendingKey) as? [[String: Any]] ?? []
        defaults.removeObject(forKey: Self.pendingKey)
        call.resolve(["replies": replies])
    }

    @objc private func didRegister(_ notification: Notification) {
        guard let token = notification.object as? Data else { return }
        tokenCall?.resolve(["token": token.map { String(format: "%02x", $0) }.joined()])
        tokenCall = nil
    }

    @objc private func didFail(_ notification: Notification) {
        let error = notification.object as? Error
        tokenCall?.reject("APNs registration failed: \(error?.localizedDescription ?? "unknown")")
        tokenCall = nil
    }

    @objc private func openURL(_ notification: Notification) {
        guard let url = (notification.object as? [String: Any])?["url"] as? URL,
              url.scheme == CoByteShared.urlScheme else { return }
        notifyListeners("deepLink", data: ["url": url.absoluteString], retainUntilConsumed: true)
    }
}

extension CoByteNotificationsPlugin: UNUserNotificationCenterDelegate {
    public func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let info = response.notification.request.content.userInfo
        var event: [String: Any] = ["actionId": response.actionIdentifier == UNNotificationDefaultActionIdentifier ? "open" : response.actionIdentifier]
        if let id = info["requestId"] as? String { event["requestId"] = id }
        if let id = info["threadId"] as? String { event["threadId"] = id }
        if let text = (response as? UNTextInputNotificationResponse)?.userText { event["text"] = text }
        // Persist first: the web layer may not be running when the reply arrives.
        let defaults = CoByteShared.defaults
        defaults.set((defaults.array(forKey: Self.pendingKey) ?? []) + [event], forKey: Self.pendingKey)
        notifyListeners("notificationReply", data: event, retainUntilConsumed: true)
        completionHandler()
    }

    public func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound])
    }
}
