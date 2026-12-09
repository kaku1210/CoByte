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
    @ObservedObject private var language = AppLanguageController.shared
    public let snapshotCache: LocalSnapshotCache
    public let cacheScope: String
    public let pushPreferences: PushNotificationPreferences
    public let onTogglePushNotifications: ((Bool) async -> PushToggleOutcome)?
    public let onOpenWorkbenchTab: (CoByteWorkbenchTab) -> Void
    public let onUnpair: () -> Void

    @State private var pushNotificationsEnabled: Bool
    @State private var isUpdatingPushSetting = false
    @State private var pushSystemPermissionDenied = false
    @State private var pushStatusNotice: LocalizedBannerMessage?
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

    private var languageSectionFooter: String {
        switch language.setting {
        case .system:
            let resolvedEn = language.resolvedLocale == .zhHans ? "Simplified Chinese" : "English"
            let resolvedZh = language.resolvedLocale == .zhHans ? "简体中文" : "English"
            return L10n.tr(
                "Follows iOS system language (currently \(resolvedEn)).",
                zh: "跟随 iOS 系统语言设置（当前为\(resolvedZh)）。"
            )
        case .zhHans:
            return L10n.tr(
                "CoByte interface and embedded workbench are set to Simplified Chinese.",
                zh: "CoByte 界面与内置工作台已固定为简体中文。"
            )
        case .en:
            return L10n.tr(
                "CoByte interface and embedded workbench are set to English.",
                zh: "CoByte 界面与内置工作台已固定为 English。"
            )
        }
    }

    public var body: some View {
        List {
            Section {
                Picker(selection: $language.setting) {
                    ForEach(AppLanguageSetting.allCases) { option in
                        Text(option.displayName(in: language.resolvedLocale)).tag(option)
                    }
                } label: {
                    Label(L10n.tr("App Language", zh: "应用语言"), systemImage: "globe")
                }
            } header: {
                Text(L10n.tr("Language", zh: "界面语言"))
            } footer: {
                Text(languageSectionFooter)
            }

            Section(L10n.tr("Host Workbench", zh: "主机工作台")) {
                Button {
                    CoByteHaptics.detentSnap()
                    onOpenWorkbenchTab(.controlCenter)
                } label: {
                    HStack {
                        Label(L10n.tr("Control Center & Plugins", zh: "控制中心与插件"), systemImage: "slider.horizontal.3")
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
                        Label(L10n.tr("Server Settings", zh: "服务端设置"), systemImage: "gearshape.2")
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
                        Label(L10n.tr("Push Notifications", zh: "推送通知"), systemImage: "bell.badge")
                        if isUpdatingPushSetting {
                            ProgressView().controlSize(.small)
                        }
                    }
                }
                .disabled(isUpdatingPushSetting)

                if pushSystemPermissionDenied {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(L10n.tr("Notifications are turned off for CoByte in iOS System Settings.", zh: "iOS 系统设置中已关闭 CoByte 通知权限。"))
                            .font(.footnote)
                            .foregroundStyle(.orange)
                        #if canImport(UIKit) && os(iOS)
                        Button(L10n.tr("Open iOS Settings", zh: "打开 iOS 设置")) {
                            if let url = URL(string: UIApplication.openSettingsURLString) {
                                UIApplication.shared.open(url)
                            }
                        }
                        .font(.footnote)
                        #endif
                    }
                } else if let pushStatusNotice, !pushStatusNotice.isEmpty {
                    Text(pushStatusNotice.text(in: language.resolvedLocale))
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            } header: {
                Text(L10n.tr("Notifications", zh: "通知"))
            } footer: {
                Text(
                    pushNotificationsEnabled
                        ? L10n.tr(
                            "Encrypted alerts arrive when tasks finish or need approval. The currently visible conversation is muted automatically.",
                            zh: "任务完成或需要审批时将收到加密通知；当前正在查看的对话会自动静音。"
                        )
                        : L10n.tr(
                            "Push notifications are paused and APNs tokens on the desktop host are revoked.",
                            zh: "推送通知已暂停，桌面主机上的 APNs 令牌已吊销。"
                        )
                )
            }

            Section(L10n.tr("Networking & Storage", zh: "网络与存储")) {
                Toggle(
                    isOn: Binding(
                        get: { connectionManager.lanDirectEnabled },
                        set: { next in
                            CoByteHaptics.selection()
                            Task { await connectionManager.setLanDirectEnabled(next) }
                        }
                    )
                ) {
                    Label(L10n.tr("Private LAN Direct", zh: "局域网直连优先"), systemImage: "wifi")
                }

                Button {
                    CoByteHaptics.selection()
                    Task {
                        await snapshotCache.clearAsync(scope: cacheScope)
                        cacheClearedNotice = true
                    }
                } label: {
                    HStack {
                        Label(L10n.tr("Clear Local Snapshot Cache", zh: "清除本地快照缓存"), systemImage: "arrow.triangle.2.circlepath")
                        Spacer()
                        if cacheClearedNotice {
                            Text(L10n.tr("Cleared", zh: "已清除"))
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
            }

            Section(L10n.tr("Active Session", zh: "当前会话")) {
                LabeledContent(L10n.tr("Status", zh: "状态"), value: connectionManager.transportStatusLabel)
                if let host = connectionManager.activeHost {
                    LabeledContent(L10n.tr("Host", zh: "主机"), value: host.label)
                    LabeledContent(
                        connectionManager.isCloudDirectHost ? L10n.tr("Server", zh: "服务器") : L10n.tr("Relay", zh: "中继"),
                        value: host.relayURL.host ?? host.relayURL.absoluteString
                    )
                }
                if let access = shellStore.deviceAccess, !access.isEmpty {
                    LabeledContent(L10n.tr("Scope", zh: "权限范围"), value: Self.accessLabel(access))
                }
            }

            Section {
                Button(L10n.tr("Disconnect & Unpair Active Host", zh: "断开并取消配对当前主机"), role: .destructive) {
                    isConfirmingUnpair = true
                }
            } footer: {
                Text(
                    L10n.tr(
                        "Removes the active host's E2EE session keys, local cache, and APNs registration from this device.",
                        zh: "将从此设备移除当前主机的端到端加密会话密钥、本地缓存与 APNs 推送注册。"
                    )
                )
            }
            .alert(L10n.tr("Disconnect from Host?", zh: "断开与主机的连接？"), isPresented: $isConfirmingUnpair) {
                Button(L10n.tr("Cancel", zh: "取消"), role: .cancel) {}
                Button(L10n.tr("Disconnect", zh: "断开连接"), role: .destructive) {
                    CoByteHaptics.warning()
                    onUnpair()
                }
            } message: {
                Text(
                    L10n.tr(
                        "You will need to scan a new pairing QR code on your PC to reconnect this host.",
                        zh: "重新连接此主机时，需要在电脑端重新配对或扫描新的配对二维码。"
                    )
                )
            }
        }
        .navigationTitle(L10n.tr("Settings", zh: "设置"))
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
                pushStatusNotice = enabled
                    ? LocalizedBannerMessage("Push notifications enabled.", zh: "推送通知已开启。")
                    : LocalizedBannerMessage("Push notifications turned off.", zh: "推送通知已关闭。")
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
        case "full": return L10n.tr("Full Control", zh: "完全控制")
        case "read": return L10n.tr("Read Only", zh: "仅查看")
        default: return L10n.tr("Supervised Chat", zh: "受控对话")
        }
    }
}
