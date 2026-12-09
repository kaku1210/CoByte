import CoByteCore
import CoBytePluginUI
import Foundation
import SwiftUI
#if canImport(UIKit) && os(iOS)
import UIKit
#endif

/// Dedicated `Settings` dock surface providing quick entry into Workbench Control Center &
/// Server Settings, local APNs push preferences, LAN Direct controls, cache management, and unpairing.
public struct SettingsHubView: View {
    @ObservedObject public var connectionManager: AppConnectionManager
    @ObservedObject public var shellStore: CockpitShellStore
    public let snapshotCache: LocalSnapshotCache
    public let cacheScope: String
    public let pushPreferences: PushNotificationPreferences
    public let onTogglePushNotifications: ((Bool) async -> PushToggleOutcome)?
    public let onOpenWorkbenchTab: (CoByteWorkbenchTab) -> Void
    public let onUnpair: () -> Void

    @State private var pushNotificationsEnabled: Bool
    @State private var isUpdatingPushSetting = false
    @State private var pushSystemPermissionDenied = false
    @State private var pushStatusNotice: String?
    @State private var cacheClearedNotice = false
    @State private var isConfirmingUnpair = false

    public init(
        connectionManager: AppConnectionManager,
        shellStore: CockpitShellStore,
        snapshotCache: LocalSnapshotCache,
        cacheScope: String,
        pushPreferences: PushNotificationPreferences,
        onTogglePushNotifications: ((Bool) async -> PushToggleOutcome)? = nil,
        onOpenWorkbenchTab: @escaping (CoByteWorkbenchTab) -> Void,
        onUnpair: @escaping () -> Void
    ) {
        self.connectionManager = connectionManager
        self.shellStore = shellStore
        self.snapshotCache = snapshotCache
        self.cacheScope = cacheScope
        self.pushPreferences = pushPreferences
        self.onTogglePushNotifications = onTogglePushNotifications
        self.onOpenWorkbenchTab = onOpenWorkbenchTab
        self.onUnpair = onUnpair
        _pushNotificationsEnabled = State(initialValue: pushPreferences.isPushEnabled)
    }

    public var body: some View {
        List {
            Section("Host Workbench") {
                Button {
                    CoByteHaptics.detentSnap()
                    onOpenWorkbenchTab(.controlCenter)
                } label: {
                    HStack {
                        Label("Control Center & Plugins", systemImage: "slider.horizontal.3")
                        Spacer()
                        Image(systemName: "arrow.up.right.square")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }

                Button {
                    CoByteHaptics.detentSnap()
                    onOpenWorkbenchTab(.serverSettings)
                } label: {
                    HStack {
                        Label("Server Settings", systemImage: "gearshape.2")
                        Spacer()
                        Image(systemName: "arrow.up.right.square")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
            }

            Section {
                Toggle(
                    isOn: Binding(
                        get: { pushNotificationsEnabled },
                        set: { handlePushToggleChanged($0) }
                    )
                ) {
                    HStack(spacing: 8) {
                        Label("Push Notifications", systemImage: "bell.badge")
                        if isUpdatingPushSetting {
                            ProgressView().controlSize(.small)
                        }
                    }
                }
                .disabled(isUpdatingPushSetting)

                if pushSystemPermissionDenied {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Notifications are turned off for CoByte in iOS System Settings.")
                            .font(.footnote)
                            .foregroundStyle(.orange)
                        #if canImport(UIKit) && os(iOS)
                        Button("Open iOS Settings") {
                            if let url = URL(string: UIApplication.openSettingsURLString) {
                                UIApplication.shared.open(url)
                            }
                        }
                        .font(.footnote)
                        #endif
                    }
                } else if let pushStatusNotice, !pushStatusNotice.isEmpty {
                    Text(pushStatusNotice)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            } header: {
                Text("Notifications")
            } footer: {
                Text(
                    pushNotificationsEnabled
                        ? "Encrypted alerts arrive when tasks finish or need approval. The currently visible conversation is muted automatically."
                        : "Push notifications are paused and APNs tokens on the desktop host are revoked."
                )
            }

            Section("Networking & Storage") {
                Toggle(
                    isOn: Binding(
                        get: { connectionManager.lanDirectEnabled },
                        set: { next in
                            CoByteHaptics.selection()
                            Task { await connectionManager.setLanDirectEnabled(next) }
                        }
                    )
                ) {
                    Label("Private LAN Direct", systemImage: "wifi")
                }

                Button {
                    CoByteHaptics.selection()
                    Task {
                        await snapshotCache.clearAsync(scope: cacheScope)
                        cacheClearedNotice = true
                    }
                } label: {
                    HStack {
                        Label("Clear Local Snapshot Cache", systemImage: "arrow.triangle.2.circlepath")
                        Spacer()
                        if cacheClearedNotice {
                            Text("Cleared")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
            }

            Section("Active Session") {
                LabeledContent("Status", value: connectionManager.transportStatusLabel)
                if let host = connectionManager.activeHost {
                    LabeledContent("Host", value: host.label)
                    LabeledContent(
                        connectionManager.isCloudDirectHost ? "Server" : "Relay",
                        value: host.relayURL.host ?? host.relayURL.absoluteString
                    )
                }
                if let access = shellStore.deviceAccess, !access.isEmpty {
                    LabeledContent("Scope", value: Self.accessLabel(access))
                }
            }

            Section {
                Button("Disconnect & Unpair Active Host", role: .destructive) {
                    isConfirmingUnpair = true
                }
            } footer: {
                Text("Removes the active host's E2EE session keys, local cache, and APNs registration from this device.")
            }
            .alert("Disconnect from Host?", isPresented: $isConfirmingUnpair) {
                Button("Cancel", role: .cancel) {}
                Button("Disconnect", role: .destructive) {
                    CoByteHaptics.warning()
                    onUnpair()
                }
            } message: {
                Text("You will need to scan a new pairing QR code on your PC to reconnect this host.")
            }
        }
        .navigationTitle("Settings")
        .onAppear {
            pushNotificationsEnabled = pushPreferences.isPushEnabled
        }
    }

    private func handlePushToggleChanged(_ nextEnabled: Bool) {
        guard !isUpdatingPushSetting else { return }
        pushNotificationsEnabled = nextEnabled
        pushSystemPermissionDenied = false
        pushStatusNotice = nil

        guard let onTogglePushNotifications else {
            pushPreferences.isPushEnabled = nextEnabled
            return
        }

        isUpdatingPushSetting = true
        Task { @MainActor in
            defer { isUpdatingPushSetting = false }
            let outcome = await onTogglePushNotifications(nextEnabled)
            switch outcome {
            case .updated(let enabled):
                pushNotificationsEnabled = enabled
                pushStatusNotice = enabled ? "Push notifications enabled." : "Push notifications turned off."
                CoByteHaptics.success()
            case .systemPermissionDenied:
                pushNotificationsEnabled = false
                pushSystemPermissionDenied = true
                CoByteHaptics.warning()
            case .failed(let reason):
                pushNotificationsEnabled = pushPreferences.isPushEnabled
                pushStatusNotice = reason
                CoByteHaptics.rigidError()
            }
        }
    }

    private static func accessLabel(_ raw: String) -> String {
        switch raw {
        case "full": return "Full Control"
        case "read": return "Read Only"
        default: return "Supervised Chat"
        }
    }
}
