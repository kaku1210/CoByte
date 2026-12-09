import Foundation
#if canImport(UIKit) && os(iOS)
import UIKit
#elseif canImport(AppKit) && os(macOS)
import AppKit
#endif

/// Graded tactile feedback matching the 4-layer CoByte Cockpit interaction model.
/// Never fires per streaming token; reserved for discrete user gestures, detents, and decision outcomes.
@MainActor
public enum CoByteHaptics {
    /// Subtle selection tick for dock tabs, filter chips, citations, and picker rows.
    public static func selection() {
        #if canImport(UIKit) && os(iOS)
        let generator = UISelectionFeedbackGenerator()
        generator.prepare()
        generator.selectionChanged()
        #endif
    }

    /// Medium physical thud when snapping an L3 Workbench Sheet detent or toggling a major control.
    public static func detentSnap() {
        #if canImport(UIKit) && os(iOS)
        let generator = UIImpactFeedbackGenerator(style: .medium)
        generator.prepare()
        generator.impactOccurred()
        #endif
    }

    /// Light impact for secondary confirmations such as quoting a message or copying code.
    public static func lightImpact() {
        #if canImport(UIKit) && os(iOS)
        let generator = UIImpactFeedbackGenerator(style: .light)
        generator.prepare()
        generator.impactOccurred()
        #endif
    }

    /// Positive notification when approving a tool, sending a message, or completing QR pairing.
    public static func success() {
        #if canImport(UIKit) && os(iOS)
        let generator = UINotificationFeedbackGenerator()
        generator.prepare()
        generator.notificationOccurred(.success)
        #endif
    }

    /// Warning pulse when an approval TTL drops below 60 seconds or a non-fatal notice appears.
    public static func warning() {
        #if canImport(UIKit) && os(iOS)
        let generator = UINotificationFeedbackGenerator()
        generator.prepare()
        generator.notificationOccurred(.warning)
        #endif
    }

    /// Rigid/error impulse when denying a request, hitting an error, or failing biometric auth.
    public static func rigidError() {
        #if canImport(UIKit) && os(iOS)
        let generator = UIImpactFeedbackGenerator(style: .rigid)
        generator.prepare()
        generator.impactOccurred()
        #endif
    }
}

/// Cross-platform clipboard bridge so `CoByteUI` compiles cleanly on both iOS 17+ and macOS 14+.
@MainActor
public enum CoByteClipboard {
    public static func copy(_ text: String) {
        #if canImport(UIKit) && os(iOS)
        UIPasteboard.general.string = text
        #elseif canImport(AppKit) && os(macOS)
        let pasteboard = NSPasteboard.general
        pasteboard.clearContents()
        pasteboard.setString(text, forType: .string)
        #endif
    }

    public static func readString() -> String? {
        #if canImport(UIKit) && os(iOS)
        return UIPasteboard.general.string
        #elseif canImport(AppKit) && os(macOS)
        return NSPasteboard.general.string(forType: .string)
        #else
        return nil
        #endif
    }

    public static func dismissKeyboard() {
        #if canImport(UIKit) && os(iOS)
        UIApplication.shared.sendAction(
            #selector(UIResponder.resignFirstResponder),
            to: nil,
            from: nil,
            for: nil
        )
        #endif
    }
}
