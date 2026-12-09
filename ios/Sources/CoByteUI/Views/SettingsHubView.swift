import CoByteCore
import CoBytePluginUI
import Foundation
import SwiftUI
#if canImport(UIKit) && os(iOS)
import UIKit
#endif

/// Dedicated `Settings` dock surface providing quick entry into Workbench Control Center &
/// Server Settings, local APNs push preferences, LAN Direct controls, media cache controls, and unpairing.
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

    @State private var mediaStats: MediaCacheScopeStats = .empty
    @State private var mediaCacheCap: MediaCacheCapOption = MediaCachePreferences.shared.maxCacheOption
    @State private var cellularPrefetchCap: CellularPrefetchCapOption = MediaCachePreferences.shared.cellularPrefetchOption
    @State private var mediaCacheBanner: LocalizedBannerMessage?
    @State private var isTrimmingMediaCache = false
    @State private var isCustomTrimAlertPresented = false
    @State private var customTrimMegabytesText = "100"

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

    private var mediaCacheUsedValueText: String {
        let used = MediaCacheFormatting.formatMegabytes(mediaStats.totalBytes)
        let cap = mediaCacheCap.shortCapLabel(in: language.resolvedLocale)
        return "\(used) / \(cap)"
    }

    private var cellularUsageValueText: String {
        if cellularPrefetchCap == .thumbnailsOnly {
            return cellularPrefetchCap.localizedTitle(in: language.resolvedLocale)
        }
        let used = MediaCacheFormatting.formatMegabytes(mediaStats.cellularPrefetchUsed24hBytes)
        let cap = cellularPrefetchCap.shortCapLabel(in: language.resolvedLocale)
        return "\(used) / \(cap)"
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

            Section(L10n.tr("Networking", zh: "网络连接")) {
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
            }

            Section(L10n.tr("Storage & Media Cache", zh: "存储与媒体缓存")) {
                VStack(alignment: .leading, spacing: 4) {
                    LabeledContent {
                        Text(mediaCacheUsedValueText)
                            .font(.callout.monospacedDigit())
                    } label: {
                        Label(L10n.tr("Media Cache Used", zh: "已用附件缓存"), systemImage: "internaldrive")
                    }
                    let origStr = MediaCacheFormatting.formatMegabytes(mediaStats.originalsBytes)
                    let thumbStr = MediaCacheFormatting.formatMegabytes(mediaStats.thumbnailsBytes)
                    Text(
                        L10n.tr(
                            "Originals \(origStr) · Thumbnails \(thumbStr)",
                            zh: "原件 \(origStr) · 缩略图 \(thumbStr)"
                        )
                    )
                    .font(.caption)
                    .foregroundStyle(.secondary)
                }

                LabeledContent {
                    Text(cellularUsageValueText)
                        .font(.callout.monospacedDigit())
                } label: {
                    Label(
                        L10n.tr("Cellular Auto-Prefetch (24h)", zh: "蜂窝自动预取（24 小时）"),
                        systemImage: "antenna.radiowaves.left.and.right"
                    )
                }

                Picker(
                    selection: Binding(
                        get: { mediaCacheCap },
                        set: { handleCacheCapChanged($0) }
                    )
                ) {
                    ForEach(MediaCacheCapOption.allCases) { option in
                        Text(option.localizedTitle(in: language.resolvedLocale)).tag(option)
                    }
                } label: {
                    Label(L10n.tr("Cache Limit", zh: "附件缓存上限"), systemImage: "externaldrive.badge.timemachine")
                }

                Picker(
                    selection: Binding(
                        get: { cellularPrefetchCap },
                        set: { handleCellularCapChanged($0) }
                    )
                ) {
                    ForEach(CellularPrefetchCapOption.allCases) { option in
                        Text(option.localizedTitle(in: language.resolvedLocale)).tag(option)
                    }
                } label: {
                    Label(L10n.tr("Cellular Prefetch Cap", zh: "蜂窝活跃预取上限"), systemImage: "cellularbars")
                }

                Menu {
                    Button("50 MB") {
                        Task { await trimMediaCache(toMegabytes: 50) }
                    }
                    Button("100 MB") {
                        Task { await trimMediaCache(toMegabytes: 100) }
                    }
                    Button("200 MB") {
                        Task { await trimMediaCache(toMegabytes: 200) }
                    }
                    Divider()
                    Button(L10n.tr("Custom Size (MB)…", zh: "自定义保留容量 (MB)…")) {
                        customTrimMegabytesText = "100"
                        isCustomTrimAlertPresented = true
                    }
                } label: {
                    HStack {
                        Label(
                            L10n.tr("Trim Cache to Target Size…", zh: "按最近访问清理至指定容量…"),
                            systemImage: "scissors"
                        )
                        Spacer()
                        if isTrimmingMediaCache {
                            ProgressView().controlSize(.small)
                        }
                    }
                }
                .disabled(isTrimmingMediaCache)

                if let mediaCacheBanner, !mediaCacheBanner.isEmpty {
                    Text(mediaCacheBanner.text(in: language.resolvedLocale))
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }

                Button(role: .destructive) {
                    CoByteHaptics.warning()
                    Task { await trimMediaCache(toMegabytes: 0) }
                } label: {
                    Label(
                        L10n.tr("Clear All Media Cache (0 MB)", zh: "清空全部附件缓存（0 MB）"),
                        systemImage: "trash"
                    )
                }
                .disabled(isTrimmingMediaCache)

                Button {
                    CoByteHaptics.selection()
                    Task {
                        await snapshotCache.clearAsync(scope: cacheScope)
                        cacheClearedNotice = true
                    }
                } label: {
                    HStack {
                        Label(
                            L10n.tr("Clear Local Snapshot Cache", zh: "清除本地会话文本快照"),
                            systemImage: "arrow.triangle.2.circlepath"
                        )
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
        .alert(
            L10n.tr("Trim Cache to Target Size", zh: "清理缓存至指定容量"),
            isPresented: $isCustomTrimAlertPresented
        ) {
            TextField(L10n.tr("Target MB (e.g. 100)", zh: "目标容量 MB（例如 100）"), text: $customTrimMegabytesText)
                #if os(iOS)
                .keyboardType(.numberPad)
                #endif
            Button(L10n.tr("Cancel", zh: "取消"), role: .cancel) {}
            Button(L10n.tr("Trim", zh: "开始清理")) {
                let parsed = Int64(customTrimMegabytesText.trimmingCharacters(in: .whitespacesAndNewlines)) ?? -1
                if parsed >= 0 {
                    Task { await trimMediaCache(toMegabytes: parsed) }
                } else {
                    mediaCacheBanner = LocalizedBannerMessage(
                        "Enter a non-negative integer in MB.",
                        zh: "请输入大于或等于 0 的整数（MB）。"
                    )
                }
            }
        } message: {
            Text(
                L10n.tr(
                    "Oldest least-recently-used attachments will be evicted first while preserving active conversations and thumbnails when possible.",
                    zh: "将按最近访问时间优先清理冷会话旧附件，尽可能保留当前活跃会话与缩略图。"
                )
            )
        }
        .onAppear {
            pushNotificationsEnabled = pushPreferences.isPushEnabled
            mediaCacheCap = MediaCachePreferences.shared.maxCacheOption
            cellularPrefetchCap = MediaCachePreferences.shared.cellularPrefetchOption
        }
        .task(id: cacheScope) {
            await refreshMediaStats()
        }
    }

    // MARK: - Media Cache Actions

    @MainActor
    private func refreshMediaStats() async {
        mediaStats = await connectionManager.mediaCache.stats(scope: cacheScope)
    }

    private func handleCacheCapChanged(_ next: MediaCacheCapOption) {
        CoByteHaptics.selection()
        mediaCacheCap = next
        MediaCachePreferences.shared.maxCacheOption = next
        Task { @MainActor in
            let currentStats = await connectionManager.mediaCache.stats(scope: cacheScope)
            if currentStats.totalBytes > next.bytes {
                await trimMediaCache(toTargetBytes: next.bytes)
            } else {
                mediaStats = currentStats
            }
        }
    }

    private func handleCellularCapChanged(_ next: CellularPrefetchCapOption) {
        CoByteHaptics.selection()
        cellularPrefetchCap = next
        MediaCachePreferences.shared.cellularPrefetchOption = next
    }

    @MainActor
    private func trimMediaCache(toMegabytes megabytes: Int64) async {
        let clampedMB = max(0, min(megabytes, 100_000))
        await trimMediaCache(toTargetBytes: clampedMB * 1024 * 1024)
    }

    @MainActor
    private func trimMediaCache(toTargetBytes targetBytes: Int64) async {
        guard !isTrimmingMediaCache else { return }
        isTrimmingMediaCache = true
        defer { isTrimmingMediaCache = false }

        let context = connectionManager.hotThreadTracker.evictionContext(
            scope: cacheScope,
            maxCacheBytes: MediaCachePreferences.shared.maxCacheBytes
        )
        let result = await connectionManager.mediaCache.trim(
            scope: cacheScope,
            toTargetBytes: targetBytes,
            context: context
        )
        mediaStats = await connectionManager.mediaCache.stats(scope: cacheScope)
        mediaCacheBanner = MediaCacheFormatting.trimBannerMessage(result: result, targetBytes: targetBytes)
        CoByteHaptics.success()
    }

    // MARK: - Push Notification Toggle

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
