import Capacitor
import Foundation
import WidgetKit
#if canImport(ActivityKit)
import ActivityKit
#endif

/// Writes generic widget slots and drives the single Live Activity template. No business logic.
@objc(CoByteSurfacePlugin)
public class CoByteSurfacePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "CoByteSurfacePlugin"
    public let jsName = "CoByteSurface"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "setWidgetSlot", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startLiveActivity", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "updateLiveActivity", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "endLiveActivity", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "consumeSharedItems", returnType: CAPPluginReturnPromise),
    ]

    @objc func setWidgetSlot(_ call: CAPPluginCall) {
        guard let raw = call.getString("kind"), let kind = WidgetSlot.Kind(rawValue: raw),
              let title = call.getString("title"), let value = call.getString("value") else {
            return call.reject("kind, title and value are required")
        }
        WidgetSlotStore.save(WidgetSlot(kind: kind, title: title, value: value, deepLink: call.getString("deepLink")))
        WidgetCenter.shared.reloadAllTimelines()
        call.resolve()
    }

    @objc func consumeSharedItems(_ call: CAPPluginCall) {
        call.resolve(["items": ShareInbox.drain().map { ["kind": $0.kind, "value": $0.value] }])
    }

    #if canImport(ActivityKit)
    @available(iOS 16.2, *)
    private func state(_ call: CAPPluginCall, payload: JSObject?) -> CoByteProgressAttributes.ContentState? {
        guard let payload, let title = payload["title"] as? String, let badge = payload["badge"] as? String,
              let progress = payload["progress"] as? Double, let step = payload["stepText"] as? String else {
            return nil
        }
        return .init(title: title, badge: badge, progress: min(max(progress, 0), 1), stepText: step,
                     deepLink: payload["deepLink"] as? String)
    }
    #endif

    @objc func startLiveActivity(_ call: CAPPluginCall) {
        #if canImport(ActivityKit)
        guard #available(iOS 16.2, *), ActivityAuthorizationInfo().areActivitiesEnabled,
              let content = state(call, payload: call.jsObjectRepresentation) else {
            return call.reject("Live Activities unavailable or payload invalid")
        }
        do {
            let activity = try Activity.request(
                attributes: CoByteProgressAttributes(),
                content: .init(state: content, staleDate: nil), pushType: nil)
            call.resolve(["activityId": activity.id])
        } catch {
            call.reject("Live Activity failed: \(error.localizedDescription)")
        }
        #else
        call.reject("ActivityKit unavailable")
        #endif
    }

    @objc func updateLiveActivity(_ call: CAPPluginCall) {
        #if canImport(ActivityKit)
        guard #available(iOS 16.2, *), let id = call.getString("activityId"),
              let content = state(call, payload: call.getObject("payload")),
              let activity = Activity<CoByteProgressAttributes>.activities.first(where: { $0.id == id }) else {
            return call.reject("Activity not found or payload invalid")
        }
        Task { await activity.update(.init(state: content, staleDate: nil)); call.resolve() }
        #else
        call.reject("ActivityKit unavailable")
        #endif
    }

    @objc func endLiveActivity(_ call: CAPPluginCall) {
        #if canImport(ActivityKit)
        guard #available(iOS 16.2, *), let id = call.getString("activityId") else {
            return call.reject("activityId is required")
        }
        Task {
            for activity in Activity<CoByteProgressAttributes>.activities where activity.id == id {
                await activity.end(nil, dismissalPolicy: .immediate)
            }
            call.resolve()
        }
        #else
        call.reject("ActivityKit unavailable")
        #endif
    }
}

