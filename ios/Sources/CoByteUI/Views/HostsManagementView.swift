import CoByteCore
import Foundation
import SwiftUI

/// Multi-host vault manager allowing 1-tap switching across paired CoByte PCs,
/// LAN Direct preference toggles, live latency inspection, and pairing additional hosts.
public struct HostsManagementView: View {
    @ObservedObject private var connectionManager: AppConnectionManager
    @ObservedObject private var language = AppLanguageController.shared
    private let sessionKeychain: SessionKeychain
    private let onHostSwitched: ((VaultHostSummary) -> Void)?
    private let onAddedHost: ((RelayClientConnector, RemoteSession, RelayPairingLink) -> Void)?
    private let onAllHostsRemoved: (() -> Void)?

    @State private var isAddHostSheetPresented = false
    @State private var isSwitchingHostId: String?
    @State private var isProbingLan = false
    @State private var hostPendingRemoval: VaultHostSummary?
    @State private var errorMessage: LocalizedBannerMessage?

    public init(
        connectionManager: AppConnectionManager,
        sessionKeychain: SessionKeychain = SessionKeychain(),
        onHostSwitched: ((VaultHostSummary) -> Void)? = nil,
        onAddedHost: ((RelayClientConnector, RemoteSession, RelayPairingLink) -> Void)? = nil,
        onAllHostsRemoved: (() -> Void)? = nil
    ) {
        self.connectionManager = connectionManager
        self.sessionKeychain = sessionKeychain
        self.onHostSwitched = onHostSwitched
        self.onAddedHost = onAddedHost
        self.onAllHostsRemoved = onAllHostsRemoved
    }

    public var body: some View {
        List {
            if let errorMessage {
                Section {
                    Text(errorMessage.text(in: language.resolvedLocale))
                        .font(.footnote)
                        .foregroundStyle(.red)
                }
            }

            Section {
                HStack(spacing: 10) {
                    Circle()
                        .fill(CoByteTheme.connectionDotColor(for: connectionManager.status))
                        .frame(width: 10, height: 10)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(connectionManager.activeHost?.label ?? L10n.tr("No Active Host", zh: "无活跃主机"))
                            .font(.headline)
                        Text(connectionManager.transportStatusLabel)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    if connectionManager.activeHost != nil {
                        Button {
                            Task { await probeLan() }
                        } label: {
                            if isProbingLan {
                                ProgressView()
                                    .controlSize(.small)
                            } else {
                                Label(L10n.tr("Probe LAN", zh: "探测局域网"), systemImage: "wifi")
                                    .font(.caption.weight(.semibold))
                            }
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(isProbingLan || !connectionManager.lanDirectEnabled)
                    }
                }

                Toggle(
                    isOn: Binding(
                        get: { connectionManager.lanDirectEnabled },
                        set: { next in
                            CoByteHaptics.selection()
                            Task {
                                await connectionManager.setLanDirectEnabled(next)
                            }
                        }
                    )
                ) {
                    Label(L10n.tr("Prefer Private LAN Direct", zh: "优先局域网直连"), systemImage: "bonjour")
                }
            } header: {
                Text(L10n.tr("Transport", zh: "连接通道"))
            } footer: {
                Text(
                    L10n.tr(
                        "When on the same Wi-Fi, CoByte probes your host's pinned private LAN endpoint for sub-10ms latency and falls back to E2EE Relay automatically.",
                        zh: "在同一 Wi-Fi 下，CoByte 会自动探测主机的局域网直连端点以实现低延迟通信，不可用时自动回退至端到端加密中继。"
                    )
                )
            }

            Section(L10n.tr("Paired Hosts (\(connectionManager.pairedHosts.count))", zh: "已配对主机（\(connectionManager.pairedHosts.count)）")) {
                if connectionManager.pairedHosts.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(L10n.tr("No paired hosts in your Keychain vault yet.", zh: "钥匙串中尚未保存已配对主机。"))
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                        Button {
                            isAddHostSheetPresented = true
                        } label: {
                            Label(L10n.tr("Pair a Host", zh: "配对主机"), systemImage: "qrcode.viewfinder")
                        }
                        .buttonStyle(.borderedProminent)
                    }
                    .padding(.vertical, 6)
                } else {
                    ForEach(connectionManager.pairedHosts) { host in
                        hostRow(host)
                    }
                }
            }

            Section {
                Button {
                    CoByteHaptics.selection()
                    isAddHostSheetPresented = true
                } label: {
                    Label(L10n.tr("Add Another CoByte PC", zh: "添加另一台 CoByte 电脑"), systemImage: "plus.circle.fill")
                        .font(.body.weight(.medium))
                }
            } footer: {
                Text(
                    L10n.tr(
                        "Pairing a new PC adds it to your Keychain vault without overwriting existing hosts.",
                        zh: "配对新电脑会将其添加到钥匙串中，不会覆盖已有主机。"
                    )
                )
            }
        }
        .navigationTitle(L10n.tr("Hosts", zh: "主机"))
        .sheet(isPresented: $isAddHostSheetPresented) {
            NavigationStack {
                PairingView(
                    sessionKeychain: sessionKeychain,
                    connectionManager: connectionManager,
                    isAddingAdditionalHost: true,
                    onRelaySessionEstablished: { connector, session, link in
                        onAddedHost?(connector, session, link)
                    },
                    onDismiss: {
                        isAddHostSheetPresented = false
                    }
                )
            }
        }
        .alert(
            L10n.tr("Unpair Host?", zh: "取消配对此主机？"),
            isPresented: Binding(
                get: { hostPendingRemoval != nil },
                set: { if !$0 { hostPendingRemoval = nil } }
            ),
            presenting: hostPendingRemoval
        ) { target in
            Button(L10n.tr("Cancel", zh: "取消"), role: .cancel) {
                hostPendingRemoval = nil
            }
            Button(L10n.tr("Unpair", zh: "取消配对"), role: .destructive) {
                hostPendingRemoval = nil
                Task { await removeHost(target) }
            }
        } message: { target in
            Text(
                L10n.tr(
                    "Removes \(target.label) and its local outbox/session keys from this device.",
                    zh: "将从此设备移除「\(target.label)」及其本地待发队列与会话密钥。"
                )
            )
        }
    }

    @ViewBuilder
    private func hostRow(_ host: VaultHostSummary) -> some View {
        let isActive = connectionManager.activeHost?.hostId == host.hostId
        let isSwitching = isSwitchingHostId == host.hostId

        Button {
            guard !isActive, isSwitchingHostId == nil else { return }
            Task { await switchToHost(host) }
        } label: {
            HStack(spacing: 12) {
                Image(systemName: isActive ? "desktopcomputer.and.arrow.down" : "desktopcomputer")
                    .font(.title3)
                    .foregroundStyle(isActive ? Color.accentColor : .secondary)
                    .frame(width: 28)

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(host.label)
                            .font(.headline)
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        if isActive {
                            Text(connectionManager.transportStatusLabel)
                                .font(.caption2.weight(.semibold))
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(
                                    Capsule()
                                        .fill(CoByteTheme.connectionDotColor(for: connectionManager.status).opacity(0.16))
                                )
                                .foregroundStyle(CoByteTheme.connectionDotColor(for: connectionManager.status))
                        }
                    }

                    Text(host.relayURL.host ?? host.relayURL.absoluteString)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)

                    HStack(spacing: 8) {
                        if let lanURL = host.lastKnownLanURL {
                            Label(lanURL.host ?? L10n.tr("LAN", zh: "局域网"), systemImage: "wifi")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                        if let connectedAt = host.lastConnectedAtMs, connectedAt > 0 {
                            let relative = CoByteDateFormatters.shared.relativeTime(fromMs: connectedAt)
                            Text(L10n.tr("Seen \(relative)", zh: "最近连接 \(relative)"))
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                    }
                }

                Spacer(minLength: 6)

                if isSwitching {
                    ProgressView()
                        .controlSize(.small)
                } else if isActive {
                    Image(systemName: "checkmark.circle.fill")
                        .foregroundStyle(Color.accentColor)
                }
            }
            .padding(.vertical, 4)
        }
        .buttonStyle(.plain)
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button(role: .destructive) {
                hostPendingRemoval = host
            } label: {
                Label(L10n.tr("Unpair", zh: "取消配对"), systemImage: "trash")
            }
        }
        .contextMenu {
            if !isActive {
                Button {
                    Task { await switchToHost(host) }
                } label: {
                    Label(L10n.tr("Switch to Host", zh: "切换至此主机"), systemImage: "arrow.left.arrow.right")
                }
            }
            Button(role: .destructive) {
                hostPendingRemoval = host
            } label: {
                Label(L10n.tr("Unpair Host", zh: "取消配对主机"), systemImage: "trash")
            }
        }
    }

    @MainActor
    private func switchToHost(_ host: VaultHostSummary) async {
        isSwitchingHostId = host.hostId
        errorMessage = nil
        defer { isSwitchingHostId = nil }
        do {
            try await connectionManager.switchHost(hostId: host.hostId)
            CoByteHaptics.success()
            onHostSwitched?(host)
        } catch {
            errorMessage = LocalizedBannerMessage(prefix: "Failed to switch host", zh: "切换主机失败", error: error)
            CoByteHaptics.rigidError()
        }
    }

    @MainActor
    private func removeHost(_ host: VaultHostSummary) async {
        errorMessage = nil
        do {
            try await connectionManager.removeHost(hostId: host.hostId)
            CoByteHaptics.warning()
            if connectionManager.pairedHosts.isEmpty {
                onAllHostsRemoved?()
            }
        } catch {
            errorMessage = LocalizedBannerMessage(prefix: "Failed to unpair host", zh: "取消配对主机失败", error: error)
            CoByteHaptics.rigidError()
        }
    }

    @MainActor
    private func probeLan() async {
        isProbingLan = true
        defer { isProbingLan = false }
        let route = await connectionManager.probeLanDirectIfEligible()
        if case .lanDirect = route {
            CoByteHaptics.success()
        } else {
            CoByteHaptics.selection()
        }
    }
}
