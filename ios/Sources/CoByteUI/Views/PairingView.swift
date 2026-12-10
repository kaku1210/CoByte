import CoByteCore
import Foundation
import SwiftUI

public enum PairingInviteError: Error, Equatable, Sendable, CoByteLocalizableError {
    case emptyInput
    case missingFragment
    case incompleteInvite
    case sasMismatch

    public func errorDescription(in locale: ResolvedAppLocale) -> String {
        switch self {
        case .emptyInput:
            return L10n.tr("Pairing link is empty.", zh: "配对链接为空。", locale: locale)
        case .missingFragment:
            return L10n.tr("Pairing link is missing its invite parameters.", zh: "配对链接缺少邀请参数。", locale: locale)
        case .incompleteInvite:
            return L10n.tr("Pairing link is missing required invite fields.", zh: "配对链接缺少必需的邀请字段。", locale: locale)
        case .sasMismatch:
            return L10n.tr(
                "Entered SAS does not match the pairing code derived from the host.",
                zh: "输入的 SAS 验证码与主机派生的配对码不一致。",
                locale: locale
            )
        }
    }
}

public enum PairingMode: Int, CaseIterable, Hashable, Sendable {
    case cloudURLAndCode = 0
    case qrOrRelayInvite = 1
}

fileprivate enum PairingStatusBanner: Equatable {
    case filledFromClipboard
    case connectedAndSavedSession
    case pairHelloAccepted(hostTarget: String)
    case pairingConfirmedAndSaved

    func text(in locale: ResolvedAppLocale) -> String {
        switch self {
        case .filledFromClipboard:
            return L10n.tr(
                "Filled Server URL and Pairing Code from clipboard.",
                zh: "已从剪贴板自动填入服务器地址与配对码。",
                locale: locale
            )
        case .connectedAndSavedSession:
            return L10n.tr(
                "Connected and saved encrypted E2EE session.",
                zh: "已连接并保存端到端加密会话。",
                locale: locale
            )
        case .pairHelloAccepted(let hostTarget):
            return L10n.tr(
                "PairHello accepted by \(hostTarget). Approve the matching SAS on the host, then confirm below.",
                zh: "\(hostTarget) 已接受配对握手。请在主机端批准一致的 SAS 验证码，然后点击下方确认。",
                locale: locale
            )
        case .pairingConfirmedAndSaved:
            return L10n.tr(
                "Pairing confirmed and saved to encrypted Keychain vault.",
                zh: "配对已确认，并安全保存至加密钥匙串。",
                locale: locale
            )
        }
    }
}

fileprivate enum PairingErrorContext: Equatable {
    case connectionFailed
    case pairingFailed
    case confirmationFailed

    func label(in locale: ResolvedAppLocale) -> String {
        switch self {
        case .connectionFailed:
            return L10n.tr("Connection failed", zh: "连接失败", locale: locale)
        case .pairingFailed:
            return L10n.tr("Pairing failed", zh: "配对失败", locale: locale)
        case .confirmationFailed:
            return L10n.tr("Confirmation failed", zh: "确认失败", locale: locale)
        }
    }
}

fileprivate enum PairingErrorBanner {
    case clipboardEmpty
    case clipboardMissingPairingLink
    case originConflict(expectedOrigin: String, actualOrigin: String)
    case sasMismatch
    case confirmSASOnHostFirst
    case contextualError(context: PairingErrorContext, error: Error)

    var isOriginConflict: Bool {
        if case .originConflict = self { return true }
        return false
    }

    func text(in locale: ResolvedAppLocale) -> String {
        switch self {
        case .clipboardEmpty:
            return L10n.tr("Clipboard is empty.", zh: "剪贴板为空。", locale: locale)
        case .clipboardMissingPairingLink:
            return L10n.tr("Clipboard does not contain a pairing link.", zh: "剪贴板中不包含配对链接。", locale: locale)
        case .originConflict(let expectedOrigin, let actualOrigin):
            return L10n.tr(
                "Pairing code belongs to \(expectedOrigin). Paste a matching code for \(actualOrigin).",
                zh: "该配对码属于 \(expectedOrigin)，请粘贴与 \(actualOrigin) 匹配的配对码。",
                locale: locale
            )
        case .sasMismatch:
            return L10n.tr(
                "Entered SAS does not match the pairing code derived from the host.",
                zh: "输入的 SAS 验证码与主机派生的配对码不一致。",
                locale: locale
            )
        case .confirmSASOnHostFirst:
            return L10n.tr(
                "Confirm the matching 6-digit SAS on the host PC first, then tap Confirm Pairing again.",
                zh: "请先在电脑主机端确认一致的 6 位 SAS 验证码，然后再点击「确认配对」。",
                locale: locale
            )
        case .contextualError(let context, let error):
            return PairingView.describeError(error, context: context, locale: locale)
        }
    }
}

public struct PairingView: View {
    public let sessionKeychain: SessionKeychain
    public let connectionManager: AppConnectionManager?
    public let isAddingAdditionalHost: Bool
    public let makeConnector: @Sendable (RelayClientConfiguration) throws -> RelayClientConnector
    public let onCompletePairing: (RemoteSession, RemoteInvite) -> Void
    public let onRelaySessionEstablished: ((RelayClientConnector, RemoteSession, RelayPairingLink) -> Void)?
    public let onDismiss: (() -> Void)?

    @ObservedObject private var language = AppLanguageController.shared
    @State private var selectedMode: PairingMode = .cloudURLAndCode
    @State private var cloudForm = CloudServerPairingFormState()
    @State private var inviteLinkInput = ""
    @State private var manualSASInput = ""
    @State private var parsedLink: RelayPairingLink?
    @State private var activeConnector: RelayClientConnector?
    @State private var pendingPair: KeyDerivation.PairResult?
    @State private var isPairing = false
    @State private var isConfirming = false
    @State private var isScannerPresented = false
    @State private var statusBanner: PairingStatusBanner?
    @State private var errorBanner: PairingErrorBanner?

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

                Picker(L10n.tr("Pairing Method", zh: "配对方式"), selection: $selectedMode) {
                    Text(L10n.tr("Cloud URL + Code", zh: "云端地址 + 配对码")).tag(PairingMode.cloudURLAndCode)
                    Text(L10n.tr("QR / Relay Invite", zh: "扫码 / 中继邀请")).tag(PairingMode.qrOrRelayInvite)
                }
                .pickerStyle(.segmented)
                .disabled(isPairing || isConfirming)

                if selectedMode == .cloudURLAndCode {
                    cloudURLAndCodeCard
                } else {
                    inviteStepCard
                    sasConfirmationCard
                }

                if let statusBanner {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "info.circle.fill")
                            .foregroundStyle(.blue)
                        Text(statusBanner.text(in: language.resolvedLocale))
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(CoByteTheme.surfaceSecondary, in: RoundedRectangle(cornerRadius: 12))
                }

                if let errorBanner {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(.red)
                        Text(errorBanner.text(in: language.resolvedLocale))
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
        .navigationTitle(isAddingAdditionalHost ? L10n.tr("Add Host", zh: "添加主机") : L10n.tr("Pair Device", zh: "配对设备"))
        .toolbar {
            if let onDismiss {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.tr("Close", zh: "关闭")) {
                        onDismiss()
                    }
                }
            }
            #if os(iOS)
            ToolbarItem(placement: .topBarTrailing) {
                languageSwitcherMenu
            }
            #else
            ToolbarItem(placement: .primaryAction) {
                languageSwitcherMenu
            }
            #endif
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

    private var languageSwitcherMenu: some View {
        Menu {
            Picker(L10n.tr("Language", zh: "界面语言"), selection: $language.setting) {
                ForEach(AppLanguageSetting.allCases) { option in
                    Text(option.displayName(in: language.resolvedLocale)).tag(option)
                }
            }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: "globe")
                Text(language.resolvedLocale.shortBadgeTitle)
                    .font(.caption.weight(.semibold))
            }
        }
        .accessibilityLabel(L10n.tr("Switch Language", zh: "切换语言"))
    }

    private var headerHero: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 10) {
                Image(systemName: selectedMode == .cloudURLAndCode ? "link.badge.plus" : "qrcode.viewfinder")
                    .font(.title2.weight(.semibold))
                    .foregroundStyle(Color.accentColor)
                VStack(alignment: .leading, spacing: 2) {
                    Text(
                        isAddingAdditionalHost
                            ? L10n.tr("Pair Another CoByte PC", zh: "配对另一台 CoByte 电脑")
                            : L10n.tr("Connect to CoByte Desktop", zh: "连接至 CoByte 桌面端")
                    )
                        .font(.headline)
                    Text(
                        selectedMode == .cloudURLAndCode
                            ? L10n.tr("1-step E2EE pairing with your Cloud Server URL & Pairing Code.", zh: "使用云端服务器地址与配对码一步完成端到端加密配对。")
                            : L10n.tr("End-to-end encrypted relay & private LAN direct pairing.", zh: "端到端加密中继与局域网直连配对。")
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
                Text(L10n.tr("Cloud Server URL & Pairing Code", zh: "云端服务器地址与配对码"))
                    .font(.subheadline.weight(.semibold))
                Spacer()
                Button {
                    pasteCloudPairingLink()
                } label: {
                    Label(L10n.tr("Paste Pairing Link", zh: "粘贴配对链接"), systemImage: "doc.on.clipboard")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(isPairing || isConfirming)
            }

            VStack(alignment: .leading, spacing: 6) {
                Text(L10n.tr("Server URL", zh: "服务器地址"))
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
                Text(L10n.tr("Pairing Code", zh: "配对码"))
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.secondary)
                TextField(
                    L10n.tr("Paste pairing code or full /pair#token=... link", zh: "粘贴配对码或完整的 /pair#token=... 链接"),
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
                    Text(L10n.tr("Connect with URL & Code", zh: "使用地址与配对码连接"))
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
                Text(
                    L10n.tr(
                        "Uses LAN Direct automatically on the same network and falls back to your Cloud URL remotely.",
                        zh: "同一局域网下自动优先直连，外出时自动回退至云端服务器地址。"
                    )
                )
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
                Text(L10n.tr("1. Scan QR or Paste Invite Link", zh: "1. 扫描二维码或粘贴邀请链接"))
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
                    Label(L10n.tr("Scan QR Code", zh: "扫描二维码"), systemImage: "camera.viewfinder")
                        .font(.subheadline.weight(.semibold))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 6)
                }
                .buttonStyle(.borderedProminent)
                .disabled(isPairing || isConfirming)

                Button {
                    pasteFromClipboard()
                } label: {
                    Label(L10n.tr("Paste", zh: "粘贴"), systemImage: "doc.on.clipboard")
                        .font(.subheadline.weight(.semibold))
                        .padding(.vertical, 6)
                }
                .buttonStyle(.bordered)
                .disabled(isPairing || isConfirming)
            }

            TextField(
                L10n.tr("cobyte-relay://pair?endpoint=... or https://...#code=...", zh: "cobyte-relay://pair?endpoint=... 或 https://...#code=..."),
                text: $inviteLinkInput
            )
            .textFieldStyle(.roundedBorder)
            .autocorrectionDisabled()
            #if os(iOS)
            .textInputAutocapitalization(.never)
            #endif

            HStack(spacing: 12) {
                Button(L10n.tr("Connect & Send PairHello", zh: "连接并发送配对握手")) {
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
                        Text(L10n.tr("Host: \(label)", zh: "主机：\(label)"))
                            .font(.caption.weight(.medium))
                    }
                    Text(L10n.tr("Endpoint: \(parsedLink.endpointURL.absoluteString)", zh: "端点：\(parsedLink.endpointURL.absoluteString)"))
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
            Text(L10n.tr("2. Verify 6-Digit SAS Code", zh: "2. 核对 6 位 SAS 验证码"))
                .font(.subheadline.weight(.semibold))

            Text(L10n.tr("Confirm this fingerprint matches the prompt on your CoByte desktop host:", zh: "请确认以下验证码与 CoByte 桌面主机上的提示一致："))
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
                Text(L10n.tr("Awaiting PairHello handshake...", zh: "等待配对握手响应…"))
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .center)
                    .padding(.vertical, 14)
            }

            TextField(L10n.tr("Optional: type 6-digit SAS, Base32, or Base64", zh: "可选：输入 6 位 SAS、Base32 或 Base64"), text: $manualSASInput)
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
                        Text(L10n.tr("Codes Match — Confirm Pairing", zh: "验证码一致 — 确认配对"))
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
            if errorBanner?.isOriginConflict == true {
                errorBanner = nil
            }
            selectedMode = .qrOrRelayInvite
            inviteLinkInput = rawInvite
        case .originConflict(let expectedOrigin, let actualOrigin):
            errorBanner = .originConflict(expectedOrigin: expectedOrigin, actualOrigin: actualOrigin)
        case .updated:
            if let conflict = cloudForm.originConflict {
                errorBanner = .originConflict(
                    expectedOrigin: conflict.expectedOrigin,
                    actualOrigin: conflict.actualOrigin
                )
            } else if errorBanner?.isOriginConflict == true {
                errorBanner = nil
            }
        }
    }

    private func pasteCloudPairingLink() {
        guard let raw = CoByteClipboard.readString()?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty
        else {
            errorBanner = .clipboardEmpty
            CoByteHaptics.warning()
            return
        }
        errorBanner = nil
        statusBanner = nil
        CoByteHaptics.selection()

        switch cloudForm.applyClipboardText(raw) {
        case .empty:
            errorBanner = .clipboardEmpty
            CoByteHaptics.warning()
        case .switchedToRelayInvite(let rawInvite):
            selectedMode = .qrOrRelayInvite
            inviteLinkInput = rawInvite
            Task {
                await startPairing()
            }
        case .filledURLAndCode:
            statusBanner = .filledFromClipboard
        case .filledServerURL:
            if errorBanner?.isOriginConflict == true {
                errorBanner = nil
            }
        case .filledPairingCode:
            if errorBanner?.isOriginConflict == true {
                errorBanner = nil
            }
        case .originConflict(let expectedOrigin, let actualOrigin):
            errorBanner = .originConflict(expectedOrigin: expectedOrigin, actualOrigin: actualOrigin)
        }
    }

    @MainActor
    private func connectWithServerURLAndCode() async {
        isPairing = true
        errorBanner = nil
        statusBanner = nil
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
                let outcome = try await RelayClientConnector.pairWithServerCode(
                    serverURL: serverURL, pairingCode: pairingCode, makeConnector: makeConnector
                ) { [sessionKeychain] result in
                    let hostId = result.environmentId?.trimmingCharacters(in: .whitespacesAndNewlines)
                    let resolvedHostId = (hostId?.isEmpty == false) ? hostId! : "host-\(result.deviceId)"
                    let resolvedLabel = (result.hostLabel?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
                        ? result.hostLabel!
                        : (serverURL.host ?? L10n.tr("CoByte Host", zh: "CoByte 主机"))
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
                }
                establishedConnector = outcome.connector
                pairResult = outcome.result
            }

            let syntheticLink = RelayPairingLink(
                endpointURL: pairResult.serverURL,
                routeToken: "",
                invite: pairResult.invite,
                hostLabel: pairResult.hostLabel,
                environmentId: pairResult.environmentId
            )
            errorBanner = nil
            statusBanner = .connectedAndSavedSession
            CoByteHaptics.success()
            onRelaySessionEstablished?(establishedConnector, pairResult.session, syntheticLink)
            onCompletePairing(pairResult.session, pairResult.invite)
            onDismiss?()
        } catch {
            statusBanner = nil
            errorBanner = .contextualError(context: .connectionFailed, error: error)
            CoByteHaptics.rigidError()
        }
    }

    private func pasteFromClipboard() {
        guard let raw = CoByteClipboard.readString()?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty
        else {
            errorBanner = .clipboardMissingPairingLink
            CoByteHaptics.warning()
            return
        }
        inviteLinkInput = raw
        errorBanner = nil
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
        errorBanner = nil
        statusBanner = nil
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
            errorBanner = nil
            CoByteHaptics.lightImpact()
            let hostTarget = link.hostLabel ?? link.endpointURL.host ?? link.endpointURL.absoluteString
            statusBanner = .pairHelloAccepted(hostTarget: hostTarget)
        } catch {
            parsedLink = nil
            activeConnector = nil
            pendingPair = nil
            statusBanner = nil
            errorBanner = .contextualError(context: .pairingFailed, error: error)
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
            errorBanner = .sasMismatch
            CoByteHaptics.rigidError()
            return
        }

        isConfirming = true
        errorBanner = nil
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
                ?? L10n.tr("CoByte Host", zh: "CoByte 主机")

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

            errorBanner = nil
            statusBanner = .pairingConfirmedAndSaved
            CoByteHaptics.success()
            onRelaySessionEstablished?(connector, pendingPair.session, parsedLink)
            onCompletePairing(pendingPair.session, parsedLink.invite)
            onDismiss?()
        } catch RelayClientConnectorError.conflict(_) {
            errorBanner = .confirmSASOnHostFirst
            CoByteHaptics.warning()
        } catch {
            errorBanner = .contextualError(context: .confirmationFailed, error: error)
            CoByteHaptics.rigidError()
        }
    }

    fileprivate static func describeError(
        _ error: Error,
        context: PairingErrorContext,
        locale: ResolvedAppLocale
    ) -> String {
        let contextLabel = context.label(in: locale)
        if let urlError = error as? URLError, urlError.code == .timedOut {
            return L10n.tr(
                "\(contextLabel): request timed out while contacting the relay.",
                zh: "\(contextLabel)：连接中继服务器超时。",
                locale: locale
            )
        }
        if let localizable = error as? CoByteLocalizableError {
            let description = localizable.errorDescription(in: locale)
            if !description.isEmpty {
                return L10n.tr("\(contextLabel): \(description)", zh: "\(contextLabel)：\(description)", locale: locale)
            }
        }
        if let localized = error as? LocalizedError, let description = localized.errorDescription, !description.isEmpty {
            return L10n.tr("\(contextLabel): \(description)", zh: "\(contextLabel)：\(description)", locale: locale)
        }
        return L10n.tr(
            "\(contextLabel): \(error.localizedDescription)",
            zh: "\(contextLabel)：\(error.localizedDescription)",
            locale: locale
        )
    }
}
