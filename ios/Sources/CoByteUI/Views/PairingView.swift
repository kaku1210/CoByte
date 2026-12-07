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

public struct PairingView: View {
    public let sessionKeychain: SessionKeychain
    public let makeConnector: @Sendable (RelayClientConfiguration) throws -> RelayClientConnector
    public let onCompletePairing: (RemoteSession, RemoteInvite) -> Void
    public let onRelaySessionEstablished: ((RelayClientConnector, RemoteSession, RelayPairingLink) -> Void)?

    @State private var inviteLinkInput = ""
    @State private var manualSASInput = ""
    @State private var parsedLink: RelayPairingLink?
    @State private var activeConnector: RelayClientConnector?
    @State private var pendingPair: KeyDerivation.PairResult?
    @State private var isPairing = false
    @State private var isConfirming = false
    @State private var statusMessage: String?
    @State private var errorMessage: String?

    public init(
        sessionKeychain: SessionKeychain = SessionKeychain(),
        makeConnector: @escaping @Sendable (RelayClientConfiguration) throws -> RelayClientConnector = { config in
            try RelayClientConnector(configuration: config)
        },
        onCompletePairing: @escaping (RemoteSession, RemoteInvite) -> Void = { _, _ in },
        onRelaySessionEstablished: ((RelayClientConnector, RemoteSession, RelayPairingLink) -> Void)? = nil
    ) {
        self.sessionKeychain = sessionKeychain
        self.makeConnector = makeConnector
        self.onCompletePairing = onCompletePairing
        self.onRelaySessionEstablished = onRelaySessionEstablished
    }

    public var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                GroupBox("1. Pairing Invite Link") {
                    VStack(alignment: .leading, spacing: 10) {
                        TextField(
                            "Paste cobyte-relay://pair?endpoint=...&token=... or https://... invite URL",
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
                            .buttonStyle(.borderedProminent)
                            .disabled(
                                isPairing
                                    || isConfirming
                                    || inviteLinkInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            )

                            if isPairing {
                                ProgressView()
                            }
                        }

                        if let parsedLink {
                            Text("Endpoint: \(parsedLink.endpointURL.absoluteString)")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .padding(.top, 4)
                }

                GroupBox("2. SAS Confirmation") {
                    VStack(alignment: .leading, spacing: 10) {
                        Text("Verify this pairing fingerprint matches the host:")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)

                        if let pendingPair {
                            VStack(spacing: 6) {
                                Text(pendingPair.sas)
                                    .font(.system(.largeTitle, design: .monospaced))
                                    .bold()
                                    .textSelection(.enabled)

                                Text("Base32: \(pendingPair.sasBase32)")
                                    .font(.system(.caption, design: .monospaced))
                                    .foregroundStyle(.secondary)
                                    .textSelection(.enabled)

                                Text("Base64: \(pendingPair.sasBase64)")
                                    .font(.system(.caption, design: .monospaced))
                                    .foregroundStyle(.secondary)
                                    .textSelection(.enabled)
                            }
                            .frame(maxWidth: .infinity, alignment: .center)
                            .padding(.vertical, 8)
                        } else {
                            Text("Awaiting PairHello handshake...")
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                                .frame(maxWidth: .infinity, alignment: .center)
                                .padding(.vertical, 12)
                        }

                        TextField("Enter 6-digit SAS, Base32, or Base64", text: $manualSASInput)
                            .textFieldStyle(.roundedBorder)
                            .autocorrectionDisabled()
                            #if os(iOS)
                            .textInputAutocapitalization(.never)
                            #endif

                        HStack(spacing: 12) {
                            Button("Codes Match — Confirm Pairing") {
                                if let pendingPair,
                                   manualSASInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                                {
                                    manualSASInput = pendingPair.sas
                                }
                                Task {
                                    await confirmSAS()
                                }
                            }
                            .buttonStyle(.borderedProminent)
                            .disabled(
                                pendingPair == nil
                                    || activeConnector == nil
                                    || isPairing
                                    || isConfirming
                            )

                            if isConfirming {
                                ProgressView()
                            }
                        }
                    }
                    .padding(.top, 4)
                }

                if let statusMessage {
                    Text(statusMessage)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }

                if let errorMessage {
                    Text(errorMessage)
                        .font(.footnote)
                        .foregroundStyle(.red)
                }
            }
            .padding()
        }
        .navigationTitle("Pair Device")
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
            let hostTarget = link.hostLabel ?? link.endpointURL.host ?? link.endpointURL.absoluteString
            statusMessage = "PairHello accepted by \(hostTarget). Approve the matching SAS on the host, then confirm below."
        } catch {
            parsedLink = nil
            activeConnector = nil
            pendingPair = nil
            statusMessage = nil
            errorMessage = Self.describeError(error, context: "Pairing failed")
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
            return
        }

        isConfirming = true
        errorMessage = nil
        defer { isConfirming = false }

        do {
            try await connector.confirmPairing(sas: resolvedSAS)
            try sessionKeychain.save(pendingPair.session, inviteId: parsedLink.invite.code)
            try sessionKeychain.saveConnectionMetadata(
                RelayConnectionMetadata(
                    baseURL: parsedLink.endpointURL,
                    routeToken: parsedLink.routeToken,
                    deviceToken: parsedLink.deviceToken,
                    hostLabel: parsedLink.hostLabel,
                    environmentId: parsedLink.environmentId
                )
            )
            errorMessage = nil
            statusMessage = "Pairing confirmed and session saved to Keychain."
            onRelaySessionEstablished?(connector, pendingPair.session, parsedLink)
            onCompletePairing(pendingPair.session, parsedLink.invite)
        } catch RelayClientConnectorError.conflict(_) {
            errorMessage = "Confirm the matching 6-digit SAS on the host PC first, then tap Confirm Pairing again."
        } catch {
            errorMessage = Self.describeError(error, context: "Confirmation failed")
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
