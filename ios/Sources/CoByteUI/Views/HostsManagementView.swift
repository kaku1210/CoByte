import CoByteCore
import Foundation
import SwiftUI

/// Multi-host vault manager allowing 1-tap switching across paired CoByte PCs,
/// LAN Direct preference toggles, live latency inspection, and pairing additional hosts.
public struct HostsManagementView: View {
    @ObservedObject private var connectionManager: AppConnectionManager
    private let sessionKeychain: SessionKeychain
    private let onHostSwitched: ((VaultHostSummary) -> Void)?
    private let onAddedHost: ((RelayClientConnector, RemoteSession, RelayPairingLink) -> Void)?
    private let onAllHostsRemoved: (() -> Void)?

    @State private var isAddHostSheetPresented = false
    @State private var isSwitchingHostId: String?
    @State private var isProbingLan = false
    @State private var hostPendingRemoval: VaultHostSummary?
    @State private var errorMessage: String?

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
                    Text(errorMessage)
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
                        Text(connectionManager.activeHost?.label ?? "No Active Host")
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
                                Label("Probe LAN", systemImage: "wifi")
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
                    Label("Prefer Private LAN Direct", systemImage: "bonjour")
                }
            } header: {
                Text("Transport")
            } footer: {
                Text("When on the same Wi-Fi, CoByte probes your host's pinned private LAN endpoint for sub-10ms latency and falls back to E2EE Relay automatically.")
            }

            Section("Paired Hosts (\(connectionManager.pairedHosts.count))") {
                if connectionManager.pairedHosts.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("No paired hosts in your Keychain vault yet.")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                        Button {
                            isAddHostSheetPresented = true
                        } label: {
                            Label("Pair a Host", systemImage: "qrcode.viewfinder")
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
                    Label("Add Another CoByte PC", systemImage: "plus.circle.fill")
                        .font(.body.weight(.medium))
                }
            } footer: {
                Text("Pairing a new PC adds it to your Keychain vault without overwriting existing hosts.")
            }
        }
        .navigationTitle("Hosts")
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
            "Unpair Host?",
            isPresented: Binding(
                get: { hostPendingRemoval != nil },
                set: { if !$0 { hostPendingRemoval = nil } }
            ),
            presenting: hostPendingRemoval
        ) { target in
            Button("Cancel", role: .cancel) {
                hostPendingRemoval = nil
            }
            Button("Unpair", role: .destructive) {
                hostPendingRemoval = nil
                Task { await removeHost(target) }
            }
        } message: { target in
            Text("Removes \(target.label) and its local outbox/session keys from this device.")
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
                            Label(lanURL.host ?? "LAN", systemImage: "wifi")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                        if let connectedAt = host.lastConnectedAtMs, connectedAt > 0 {
                            Text("Seen \(CoByteDateFormatters.shared.relativeTime(fromMs: connectedAt))")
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
                Label("Unpair", systemImage: "trash")
            }
        }
        .contextMenu {
            if !isActive {
                Button {
                    Task { await switchToHost(host) }
                } label: {
                    Label("Switch to Host", systemImage: "arrow.left.arrow.right")
                }
            }
            Button(role: .destructive) {
                hostPendingRemoval = host
            } label: {
                Label("Unpair Host", systemImage: "trash")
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
            errorMessage = "Failed to switch host: \(error.localizedDescription)"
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
            errorMessage = "Failed to unpair host: \(error.localizedDescription)"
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
