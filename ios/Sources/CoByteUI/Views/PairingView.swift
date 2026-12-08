import CoByteCore
import Foundation
import SwiftUI

public enum PairingInviteError: Error, Equatable, Sendable, LocalizedError {
    case emptyInput
    case missingFragment
    case incompleteInvite
    case sasMismatch

    public var errorDescription: String? {
        switch self {
        case .emptyInput:
            return "Pairing link is empty."
        case .missingFragment:
            return "Pairing link is missing its invite parameters."
        case .incompleteInvite:
            return "Pairing link is missing required invite fields."
        case .sasMismatch:
            return "Entered SAS does not match the pairing code derived from the host."
        }
    }
}

public enum PairingMode: Int, CaseIterable, Hashable, Sendable {
    case cloudURLAndCode = 0
    case qrOrRelayInvite = 1
}

public struct PairingView: View {
    public let sessionKeychain: SessionKeychain
    public let connectionManager: AppConnectionManager?
    public let isAddingAdditionalHost: Bool
    public let makeConnector: @Sendable (RelayClientConfiguration) throws -> RelayClientConnector
    public let onCompletePairing: (RemoteSession, RemoteInvite) -> Void
    public let onRelaySessionEstablished: ((RelayClientConnector, RemoteSession, RelayPairingLink) -> Void)?
    public let onDismiss: (() -> Void)?

    @State private var selectedMode: PairingMode = .cloudURLAndCode
    @State private var cloudForm = CloudServerPairingFormState()
    @State private var inviteLinkInput = ""
    @State private var manualSASInput = ""
    @State private var parsedLink: RelayPairingLink?
    @State private var pendingCloudConnector: (url: URL, connector: RelayClientConnector)?
    @State private var activeConnector: RelayClientConnector?
    @State private var pendingPair: KeyDerivation.PairResult?
    @State private var isPairing = false
    @State private var isConfirming = false
    @State private var isScannerPresented = false
    @State private var statusMessage: String?
    @State private var errorMessage: String?

    public init(
        sessionKeychain: SessionKeychain = SessionKeychain(),
        connectionManager: AppConnectionManager? = nil,
        isAddingAdditionalHost: Bool = false,
        makeConnector: @escaping @Sendable (RelayClientConfiguration) throws -> RelayClientConnector = { config in
            try RelayClientConnector(configuration: config)
        },
        onCompletePairing: @escaping (RemoteSession, RemoteInvite) -> Void = { _, _ in },
        onRelaySessionEstablished: ((RelayClientConnector, RemoteSession, RelayPairingLink) -> Void)? = nil,
        onDismiss: (() -> Void)? = nil
    ) {
        self.sessionKeychain = sessionKeychain
        self.connectionManager = connectionManager
        self.isAddingAdditionalHost = isAddingAdditionalHost
        self.makeConnector = makeConnector
        self.onCompletePairing = onCompletePairing
        self.onRelaySessionEstablished = onRelaySessionEstablished
        self.onDismiss = onDismiss
    }

    public var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                headerHero

                Picker("Pairing Method", selection: $selectedMode) {
                    Text("Cloud URL + Code").tag(PairingMode.cloudURLAndCode)
                    Text("QR / Relay Invite").tag(PairingMode.qrOrRelayInvite)
                }
                .pickerStyle(.segmented)
                .disabled(isPairing || isConfirming)

                if selectedMode == .cloudURLAndCode {
                    cloudURLAndCodeCard
                } else {
                    inviteStepCard
                    sasConfirmationCard
                }

                if let statusMessage {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "info.circle.fill")
                            .foregroundStyle(.blue)
                        Text(statusMessage)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(CoByteTheme.surfaceSecondary, in: RoundedRectangle(cornerRadius: 12))
                }

                if let errorMessage {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(.red)
                        Text(errorMessage)
                            .font(.footnote)
                            .foregroundStyle(.red)
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.red.opacity(0.08), in: RoundedRectangle(cornerRadius: 12))
                }
            }
            .padding(16)
        }
        .navigationTitle(isAddingAdditionalHost ? "Add Host" : "Pair Device")
        .toolbar {
            if let onDismiss {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") {
                        onDismiss()
                    }
                }
            }
        }
        .sheet(isPresented: $isScannerPresented) {
            QRScannerSheetView(
                onScannedLink: { scanned in
                    isScannerPresented = false
                    selectedMode = .qrOrRelayInvite
                    inviteLinkInput = scanned
                    Task {
                        await startPairing()
                    }
                },
                onCancel: {
                    isScannerPresented = false
                }
            )
        }
    }

    private var headerHero: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 10) {
                Image(systemName: selectedMode == .cloudURLAndCode ? "link.badge.plus" : "qrcode.viewfinder")
                    .font(.title2.weight(.semibold))
                    .foregroundStyle(Color.accentColor)
                VStack(alignment: .leading, spacing: 2) {
                    Text(isAddingAdditionalHost ? "Pair Another CoByte PC" : "Connect to CoByte Desktop")
                        .font(.headline)
                    Text(
                        selectedMode == .cloudURLAndCode
                            ? "1-step E2EE pairing with your Cloud Server URL & Pairing Code."
                            : "End-to-end encrypted relay & private LAN direct pairing."
                    )
                    .font(.caption)
                    .foregroundStyle(.secondary)
                }
            }
        }
    }

    private var cloudURLAndCodeCard: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("Cloud Server URL & Pairing Code")
                    .font(.subheadline.weight(.semibold))
                Spacer()
                Button {
                    pasteCloudPairingLink()
                } label: {
                    Label("Paste Pairing Link", systemImage: "doc.on.clipboard")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(isPairing || isConfirming)
            }

            VStack(alignment: .leading, spacing: 6) {
                Text("Server URL")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.secondary)
                TextField("https://your-server.example.com", text: serverURLBinding)
                    .textFieldStyle(.roundedBorder)
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    #endif
            }

            VStack(alignment: .leading, spacing: 6) {
                Text("Pairing Code")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.secondary)
                TextField(
                    "Paste pairing code or full /pair#token=... link",
                    text: pairingCodeBinding
                )
                .font(.system(.body, design: .monospaced))
                .textFieldStyle(.roundedBorder)
                .autocorrectionDisabled()
                #if os(iOS)
                .textInputAutocapitalization(.never)
                #endif
            }

            Button {
                Task {
                    await connectWithServerURLAndCode()
                }
            } label: {
                HStack(spacing: 8) {
                    if isPairing {
                        ProgressView()
                            .controlSize(.small)
                    } else {
                        Image(systemName: "bolt.shield.fill")
                    }
                    Text("Connect with URL & Code")
                        .font(.subheadline.weight(.semibold))
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 6)
            }
            .buttonStyle(.borderedProminent)
            .disabled(isPairing || isConfirming || cloudForm.isEmpty)

            HStack(alignment: .top, spacing: 6) {
                Image(systemName: "wifi")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .padding(.top, 1)
                Text("Uses LAN Direct automatically on the same network and falls back to your Cloud URL remotely.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(14)
        .background(CoByteTheme.surfaceSecondary, in: RoundedRectangle(cornerRadius: 14))
    }

    private var inviteStepCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("1. Scan QR or Paste Invite Link")
                    .font(.subheadline.weight(.semibold))
                Spacer()
                if let parsedLink {
                    inviteCountdownBadge(expiresAtMs: parsedLink.invite.expiresAt)
                }
            }

            HStack(spacing: 10) {
                Button {
                    CoByteHaptics.selection()
                    isScannerPresented = true
                } label: {
                    Label("Scan QR Code", systemImage: "camera.viewfinder")
                        .font(.subheadline.weight(.semibold))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 6)
                }
                .buttonStyle(.borderedProminent)
                .disabled(isPairing || isConfirming)

                Button {
                    pasteFromClipboard()
                } label: {
                    Label("Paste", systemImage: "doc.on.clipboard")
                        .font(.subheadline.weight(.semibold))
                        .padding(.vertical, 6)
                }
                .buttonStyle(.bordered)
                .disabled(isPairing || isConfirming)
            }

            TextField(
                "cobyte-relay://pair?endpoint=... or https://...#code=...",
                text: $inviteLinkInput
            )
            .textFieldStyle(.roundedBorder)
            .autocorrectionDisabled()
            #if os(iOS)
            .textInputAutocapitalization(.never)
            #endif

            HStack(spacing: 12) {
                Button("Connect & Send PairHello") {
                    Task {
                        await startPairing()
                    }
                }
                .buttonStyle(.bordered)
                .disabled(
                    isPairing
                        || isConfirming
                        || inviteLinkInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                )

                if isPairing {
                    ProgressView()
                        .controlSize(.small)
                }
            }

            if let parsedLink {
                VStack(alignment: .leading, spacing: 3) {
                    if let label = parsedLink.hostLabel, !label.isEmpty {
                        Text("Host: \(label)")
                            .font(.caption.weight(.medium))
                    }
                    Text("Endpoint: \(parsedLink.endpointURL.absoluteString)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
        }
        .padding(14)
        .background(CoByteTheme.surfaceSecondary, in: RoundedRectangle(cornerRadius: 14))
    }

    private var sasConfirmationCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("2. Verify 6-Digit SAS Code")
                .font(.subheadline.weight(.semibold))

            Text("Confirm this fingerprint matches the prompt on your CoByte desktop host:")
                .font(.caption)
                .foregroundStyle(.secondary)

            if let pendingPair {
                VStack(spacing: 6) {
                    Text(pendingPair.sas)
                        .font(.system(size: 34, weight: .bold, design: .monospaced))
                        .tracking(4)
                        .textSelection(.enabled)

                    Text("Base32: \(pendingPair.sasBase32)")
                        .font(.system(.caption2, design: .monospaced))
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)

                    Text("Base64: \(pendingPair.sasBase64)")
                        .font(.system(.caption2, design: .monospaced))
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 10)
                .background(CoByteTheme.surfacePrimary, in: RoundedRectangle(cornerRadius: 10))
            } else {
                Text("Awaiting PairHello handshake...")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .center)
                    .padding(.vertical, 14)
            }

            TextField("Optional: type 6-digit SAS, Base32, or Base64", text: $manualSASInput)
                .textFieldStyle(.roundedBorder)
                .autocorrectionDisabled()
                #if os(iOS)
                .textInputAutocapitalization(.never)
                #endif

            HStack(spacing: 12) {
                Button {
                    if let pendingPair,
                       manualSASInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    {
                        manualSASInput = pendingPair.sas
                    }
                    Task {
                        await confirmSAS()
                    }
                } label: {
                    HStack(spacing: 6) {
                        if isConfirming {
                            ProgressView()
                                .controlSize(.small)
                        }
                        Text("Codes Match — Confirm Pairing")
                            .font(.subheadline.weight(.semibold))
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 4)
                }
                .buttonStyle(.borderedProminent)
                .disabled(
                    pendingPair == nil
                        || activeConnector == nil
                        || isPairing
                        || isConfirming
                )
            }
        }
        .padding(14)
        .background(CoByteTheme.surfaceSecondary, in: RoundedRectangle(cornerRadius: 14))
    }

    private func inviteCountdownBadge(expiresAtMs: UInt64) -> some View {
        TimelineView(.periodic(from: .now, by: 1.0)) { context in
            let nowMs = UInt64(max(0, context.date.timeIntervalSince1970 * 1000.0))
            let remaining = CoByteDateFormatters.shared.countdownString(untilMs: expiresAtMs, nowMs: nowMs)
            let isUrgent = expiresAtMs <= nowMs || (expiresAtMs - nowMs) < 60_000
            HStack(spacing: 4) {
                Image(systemName: "timer")
                Text(remaining)
                    .monospacedDigit()
            }
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(
                Capsule()
                    .fill((isUrgent ? Color.orange : Color.accentColor).opacity(0.16))
            )
            .foregroundStyle(isUrgent ? .orange : Color.accentColor)
        }
    }

    private var serverURLBinding: Binding<String> {
        Binding(
            get: { cloudForm.serverURLInput },
            set: { next in
                handleCloudFieldOutcome(cloudForm.applyServerURLInput(next))
            }
        )
    }

    private var pairingCodeBinding: Binding<String> {
        Binding(
            get: { cloudForm.pairingCodeInput },
            set: { next in
                handleCloudFieldOutcome(cloudForm.applyPairingCodeInput(next))
            }
        )
    }

    private func handleCloudFieldOutcome(_ outcome: CloudFormFieldEditOutcome) {
        switch outcome {
        case .switchedToRelayInvite(let rawInvite):
            selectedMode = .qrOrRelayInvite
            inviteLinkInput = rawInvite
        case .originConflict(let expectedOrigin, let actualOrigin):
            errorMessage = RelayPairingLinkError.conflictingServerOrigin(
                expectedOrigin: expectedOrigin,
                actualOrigin: actualOrigin
            ).localizedDescription
        case .updated:
            if let conflict = cloudForm.originConflict {
                errorMessage = RelayPairingLinkError.conflictingServerOrigin(
                    expectedOrigin: conflict.expectedOrigin,
                    actualOrigin: conflict.actualOrigin
                ).localizedDescription
            } else if errorMessage?.hasPrefix("Pairing code belongs to ") == true {
                errorMessage = nil
            }
        }
    }

    private func pasteCloudPairingLink() {
        guard let raw = CoByteClipboard.readString()?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty
        else {
            errorMessage = "Clipboard is empty."
            CoByteHaptics.warning()
            return
        }
        errorMessage = nil
        statusMessage = nil
        CoByteHaptics.selection()

        switch cloudForm.applyClipboardText(raw) {
        case .empty:
            errorMessage = "Clipboard is empty."
            CoByteHaptics.warning()
        case .switchedToRelayInvite(let rawInvite):
            selectedMode = .qrOrRelayInvite
            inviteLinkInput = rawInvite
            Task {
                await startPairing()
            }
        case .filledURLAndCode:
            statusMessage = "Filled Server URL and Pairing Code from clipboard."
        case .filledServerURL:
            if errorMessage?.hasPrefix("Pairing code belongs to ") == true {
                errorMessage = nil
            }
        case .filledPairingCode:
            if errorMessage?.hasPrefix("Pairing code belongs to ") == true {
                errorMessage = nil
            }
        case .originConflict(let expectedOrigin, let actualOrigin):
            errorMessage = RelayPairingLinkError.conflictingServerOrigin(
                expectedOrigin: expectedOrigin,
                actualOrigin: actualOrigin
            ).localizedDescription
        }
    }

    @MainActor
    private func connectWithServerURLAndCode() async {
        isPairing = true
        errorMessage = nil
        statusMessage = nil
        defer { isPairing = false }

        do {
            let trimmedURL = cloudForm.serverURLInput.trimmingCharacters(in: .whitespacesAndNewlines)
            let trimmedCode = cloudForm.pairingCodeInput.trimmingCharacters(in: .whitespacesAndNewlines)
            if ServerURLAndCodeParser.tryDetectRelayInvite(trimmedURL) != nil {
                selectedMode = .qrOrRelayInvite
                inviteLinkInput = trimmedURL
                isPairing = false
                await startPairing()
                return
            }
            if ServerURLAndCodeParser.tryDetectRelayInvite(trimmedCode) != nil {
                selectedMode = .qrOrRelayInvite
                inviteLinkInput = trimmedCode
                isPairing = false
                await startPairing()
                return
            }

            let submission = try cloudForm.prepareSubmission()
            let serverURL = submission.serverURL
            let pairingCode = submission.pairingCode

            let establishedConnector: RelayClientConnector
            let pairResult: ServerCodePairResult

            if let connectionManager {
                let outcome = try await connectionManager.pairWithServerCode(
                    serverURL: serverURL,
                    pairingCode: pairingCode
                )
                establishedConnector = outcome.connector
                pairResult = outcome.result
            } else {
                let config = RelayClientConfiguration(
                    baseURL: serverURL,
                    routeToken: "",
                    allowVerifiedPrivateLanHTTP: false
                )
                let connector: RelayClientConnector
                if let pending = pendingCloudConnector, pending.url == serverURL {
                    connector = pending.connector
                } else {
                    connector = try makeConnector(config)
                    pendingCloudConnector = (serverURL, connector)
                }
                let result = try await connector.pairWithServerCode(pairingCode: pairingCode)
                let hostId = result.environmentId?.trimmingCharacters(in: .whitespacesAndNewlines)
                let resolvedHostId = (hostId?.isEmpty == false) ? hostId! : "host-\(result.deviceId)"
                let resolvedLabel = (result.hostLabel?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
                    ? result.hostLabel!
                    : (serverURL.host ?? "CoByte Host")
                let record = VaultHostRecord(
                    hostId: resolvedHostId,
                    label: resolvedLabel,
                    environmentId: result.environmentId,
                    relayURL: serverURL,
                    routeToken: "",
                    deviceAccess: result.access,
                    session: result.session
                )
                try sessionKeychain.saveHost(record, makeActive: true)
                pendingCloudConnector = nil
                establishedConnector = connector
                pairResult = result
            }

            let syntheticLink = RelayPairingLink(
                endpointURL: pairResult.serverURL,
                routeToken: "",
                invite: pairResult.invite,
                hostLabel: pairResult.hostLabel,
                environmentId: pairResult.environmentId
            )
            errorMessage = nil
            statusMessage = "Connected and saved encrypted E2EE session."
            CoByteHaptics.success()
            onRelaySessionEstablished?(establishedConnector, pairResult.session, syntheticLink)
            onCompletePairing(pairResult.session, pairResult.invite)
            onDismiss?()
        } catch {
            statusMessage = nil
            errorMessage = Self.describeError(error, context: "Connection failed")
            CoByteHaptics.rigidError()
        }
    }

    private func pasteFromClipboard() {
        guard let raw = CoByteClipboard.readString()?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty
        else {
            errorMessage = "Clipboard does not contain a pairing link."
            CoByteHaptics.warning()
            return
        }
        inviteLinkInput = raw
        errorMessage = nil
        CoByteHaptics.selection()
        if QRScannerSheetView.looksLikePairingLink(raw) {
            Task {
                await startPairing()
            }
        }
    }

    /// Parses a full CoByte Relay pairing link (`cobyte-relay://pair?endpoint=...&token=...` or `https://...#...`).
    public static func parsePairingLink(_ rawInput: String) throws -> RelayPairingLink {
        try RelayPairingLink.parse(rawInput)
    }

    /// Parses a CoByte remote pairing URL or fragment into a `RemoteInvite`.
    public static func parseInviteLink(_ rawInput: String) throws -> RemoteInvite {
        do {
            return try RelayPairingLink.parseInviteOnly(rawInput)
        } catch RelayPairingLinkError.emptyInput {
            throw PairingInviteError.emptyInput
        } catch RelayPairingLinkError.invalidURL {
            throw PairingInviteError.missingFragment
        } catch {
            throw PairingInviteError.incompleteInvite
        }
    }

    @MainActor
    private func startPairing() async {
        isPairing = true
        errorMessage = nil
        statusMessage = nil
        defer { isPairing = false }

        do {
            let link = try RelayPairingLink.parse(inviteLinkInput)
            guard !link.isExpired() else {
                throw RelayPairingLinkError.expiredInvite
            }
            let connector = try makeConnector(link.makeConfiguration())
            let result = try await connector.pair(invite: link.invite)

            parsedLink = link
            activeConnector = connector
            pendingPair = result
            manualSASInput = ""
            errorMessage = nil
            CoByteHaptics.lightImpact()
            let hostTarget = link.hostLabel ?? link.endpointURL.host ?? link.endpointURL.absoluteString
            statusMessage = "PairHello accepted by \(hostTarget). Approve the matching SAS on the host, then confirm below."
        } catch {
            parsedLink = nil
            activeConnector = nil
            pendingPair = nil
            statusMessage = nil
            errorMessage = Self.describeError(error, context: "Pairing failed")
            CoByteHaptics.rigidError()
        }
    }

    @MainActor
    private func confirmSAS() async {
        guard let pendingPair, let connector = activeConnector, let parsedLink else { return }

        let entered = manualSASInput.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedSAS: String
        if entered == pendingPair.sas {
            resolvedSAS = pendingPair.sas
        } else if entered.uppercased() == pendingPair.sasBase32 || entered == pendingPair.sasBase64 {
            resolvedSAS = pendingPair.sas
        } else {
            errorMessage = PairingInviteError.sasMismatch.localizedDescription
            CoByteHaptics.rigidError()
            return
        }

        isConfirming = true
        errorMessage = nil
        defer { isConfirming = false }

        do {
            try await connector.confirmPairing(sas: resolvedSAS)

            let hostId: String
            if let envId = parsedLink.environmentId?.trimmingCharacters(in: .whitespacesAndNewlines),
               !envId.isEmpty
            {
                hostId = envId
            } else {
                hostId = "host-\(pendingPair.session.deviceId)"
            }
            let hostLabel = parsedLink.hostLabel
                ?? parsedLink.endpointURL.host
                ?? "CoByte Host"

            let record = VaultHostRecord(
                hostId: hostId,
                label: hostLabel,
                environmentId: parsedLink.environmentId,
                relayURL: parsedLink.endpointURL,
                routeToken: parsedLink.routeToken,
                deviceToken: parsedLink.deviceToken,
                session: pendingPair.session
            )

            if let connectionManager {
                try await connectionManager.saveAndActivateHost(record, makeActive: true)
            } else {
                try sessionKeychain.saveHost(record, makeActive: true)
            }

            errorMessage = nil
            statusMessage = "Pairing confirmed and saved to encrypted Keychain vault."
            CoByteHaptics.success()
            onRelaySessionEstablished?(connector, pendingPair.session, parsedLink)
            onCompletePairing(pendingPair.session, parsedLink.invite)
            onDismiss?()
        } catch RelayClientConnectorError.conflict(_) {
            errorMessage = "Confirm the matching 6-digit SAS on the host PC first, then tap Confirm Pairing again."
            CoByteHaptics.warning()
        } catch {
            errorMessage = Self.describeError(error, context: "Confirmation failed")
            CoByteHaptics.rigidError()
        }
    }

    private static func describeError(_ error: Error, context: String) -> String {
        if let urlError = error as? URLError, urlError.code == .timedOut {
            return "\(context): request timed out while contacting the relay."
        }
        if let localized = error as? LocalizedError, let description = localized.errorDescription, !description.isEmpty {
            return "\(context): \(description)"
        }
        return "\(context): \(error.localizedDescription)"
    }
}
