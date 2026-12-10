import CoByteCore
import Foundation
import SwiftUI
#if canImport(LocalAuthentication)
import LocalAuthentication
#endif
#if canImport(UIKit) && os(iOS)
import UIKit
#elseif canImport(AppKit) && os(macOS)
import AppKit
#endif

/// Cross-platform surface and semantic color tokens for the Fable/Carbon 4-layer Cockpit.
/// Avoids continuous `Material` blur inside scrolling rows to preserve 120Hz frame pacing.
enum CoByteTheme {
    static var surfacePrimary: Color {
        #if canImport(UIKit) && os(iOS)
        Color(uiColor: .systemBackground)
        #elseif canImport(AppKit) && os(macOS)
        Color(nsColor: .windowBackgroundColor)
        #else
        Color.primary.opacity(0.02)
        #endif
    }

    static var surfaceSecondary: Color {
        #if canImport(UIKit) && os(iOS)
        Color(uiColor: .secondarySystemBackground)
        #elseif canImport(AppKit) && os(macOS)
        Color(nsColor: .controlBackgroundColor)
        #else
        Color.secondary.opacity(0.08)
        #endif
    }

    static var surfaceTertiary: Color {
        #if canImport(UIKit) && os(iOS)
        Color(uiColor: .tertiarySystemBackground)
        #elseif canImport(AppKit) && os(macOS)
        Color(nsColor: .underPageBackgroundColor)
        #else
        Color.secondary.opacity(0.14)
        #endif
    }

    static var separator: Color {
        #if canImport(UIKit) && os(iOS)
        Color(uiColor: .separator)
        #elseif canImport(AppKit) && os(macOS)
        Color(nsColor: .separatorColor)
        #else
        Color.secondary.opacity(0.25)
        #endif
    }

    static var codeSurface: Color {
        #if canImport(UIKit) && os(iOS)
        Color(uiColor: .secondarySystemGroupedBackground)
        #elseif canImport(AppKit) && os(macOS)
        Color(nsColor: .textBackgroundColor)
        #else
        Color.secondary.opacity(0.12)
        #endif
    }

    static func connectionDotColor(for status: AppConnectionStatus) -> Color {
        switch status {
        case .onlineLan:
            return .green
        case .onlineRelay:
            return .orange
        case .reconnecting:
            return .yellow
        case .offlineCached:
            return .red
        case .backgroundPaused:
            return .secondary
        }
    }

    static func riskColor(for level: String) -> Color {
        switch level.lowercased() {
        case "critical", "high":
            return .red
        case "medium", "elevated":
            return .orange
        default:
            return .blue
        }
    }
}

/// Outcome returned by biometric/passcode authentication for high-risk control-plane approvals.
public enum BiometricAuthOutcome: Equatable, Sendable {
    case authenticated
    case cancelled
    case failed(LocalizedBannerMessage)
}

/// Guards high-risk host control-plane approvals behind FaceID / TouchID / Device Passcode.
public enum BiometricAuthGate {
    public static func authenticate(reason: String) async -> BiometricAuthOutcome {
        #if canImport(LocalAuthentication)
        let context = LAContext()
        context.localizedCancelTitle = L10n.tr("Cancel", zh: "取消")
        var authError: NSError?
        let policy: LAPolicy = .deviceOwnerAuthentication
        guard context.canEvaluatePolicy(policy, error: &authError) else {
            #if targetEnvironment(simulator)
            // Simulator without enrolled passcode allows approval verification in dev builds.
            return .authenticated
            #else
            if let authError {
                return .failed(LocalizedBannerMessage(error: authError))
            }
            return .failed(
                LocalizedBannerMessage(
                    "Device authentication is unavailable.",
                    zh: "设备身份验证不可用。"
                )
            )
            #endif
        }

        return await withCheckedContinuation { continuation in
            context.evaluatePolicy(policy, localizedReason: reason) { success, error in
                if success {
                    continuation.resume(returning: .authenticated)
                    return
                }
                if let laError = error as? LAError,
                   laError.code == .userCancel || laError.code == .appCancel || laError.code == .systemCancel
                {
                    continuation.resume(returning: .cancelled)
                    return
                }
                if let error {
                    continuation.resume(returning: .failed(LocalizedBannerMessage(error: error)))
                } else {
                    continuation.resume(
                        returning: .failed(
                            LocalizedBannerMessage(
                                "Authentication failed.",
                                zh: "身份验证失败。"
                            )
                        )
                    )
                }
            }
        }
        #else
        return .authenticated
        #endif
    }
}
