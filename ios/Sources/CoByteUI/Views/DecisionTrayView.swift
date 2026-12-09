import CoByteCore
import Foundation
import SwiftUI

/// Unified item wrapper for all 4 pending decision types surfaced in `DecisionTrayView`.
public enum CockpitPendingDecision: Identifiable, Equatable, Sendable {
    case toolApproval(RelayPendingCard)
    case question(RelayPendingCard)
    case secret(RelayPendingCard)
    case hostApproval(RelayHostApprovalItem)

    public var id: String {
        switch self {
        case .toolApproval(let c): return "approval:\(c.id)"
        case .question(let c): return "question:\(c.id)"
        case .secret(let c): return "secret:\(c.id)"
        case .hostApproval(let h): return "host:\(h.requestId)"
        }
    }

    public var rawRequestId: String {
        switch self {
        case .toolApproval(let c), .question(let c), .secret(let c):
            return c.id
        case .hostApproval(let h):
            return h.requestId
        }
    }

    public var expiresAtMs: UInt64? {
        switch self {
        case .toolApproval(let c), .question(let c), .secret(let c):
            return c.expiresAtMs
        case .hostApproval(let h):
            return h.expiresAtMs
        }
    }
}

/// Mutually exclusive Pending Decision Tray supporting 100% of CoByte's interactive prompts:
/// 1. Tool Approvals (`approval`) with command/file/diff & TTL countdown,
/// 2. Interactive Questions (`question` / `ask_question`) with single/multi-select >=44pt rows + custom Other input,
/// 3. Secret Prompts (`secret` / `request_secret`) with ephemeral masked `SecureField` inputs (zero persistence),
/// 4. High-risk Control-Plane Host Approvals (`hostApprovals`) gated behind FaceID / Device Passcode.
public struct DecisionTrayView: View {
    @ObservedObject private var language = AppLanguageController.shared

    public let cards: [RelayPendingCard]
    public let hostApprovals: [RelayHostApprovalItem]
    public let resolvingIds: Set<String>
    public let isCollapsedForKeyboard: Bool
    public let onRequestExpand: () -> Void
    public let onRespondApproval: (RelayPendingCard, Bool) -> Void
    public let onRespondQuestion: (RelayPendingCard, [String: String]) -> Void
    public let onRespondSecret: (RelayPendingCard, [String: String], Bool) -> Void
    public let onRespondHostApproval: (RelayHostApprovalItem, Bool) -> Void

    @State private var activeIndex: Int = 0
    @State private var expandedDiffIds: Set<String> = []
    @State private var warnedUrgentIds: Set<String> = []
    @State private var biometricErrorMessage: LocalizedBannerMessage?

    // Ephemeral question & secret form states (never written to disk or UserDefaults)
    @State private var singleSelections: [String: String] = [:]
    @State private var multiSelections: [String: Set<String>] = [:]
    @State private var customOtherText: [String: String] = [:]
    @State private var secretFieldValues: [String: String] = [:]

    public init(
        cards: [RelayPendingCard],
        hostApprovals: [RelayHostApprovalItem],
        resolvingIds: Set<String> = [],
        isCollapsedForKeyboard: Bool,
        onRequestExpand: @escaping () -> Void,
        onRespondApproval: @escaping (RelayPendingCard, Bool) -> Void,
        onRespondQuestion: @escaping (RelayPendingCard, [String: String]) -> Void,
        onRespondSecret: @escaping (RelayPendingCard, [String: String], Bool) -> Void,
        onRespondHostApproval: @escaping (RelayHostApprovalItem, Bool) -> Void
    ) {
        self.cards = cards
        self.hostApprovals = hostApprovals
        self.resolvingIds = resolvingIds
        self.isCollapsedForKeyboard = isCollapsedForKeyboard
        self.onRequestExpand = onRequestExpand
        self.onRespondApproval = onRespondApproval
        self.onRespondQuestion = onRespondQuestion
        self.onRespondSecret = onRespondSecret
        self.onRespondHostApproval = onRespondHostApproval
    }

    private var decisions: [CockpitPendingDecision] {
        var result: [CockpitPendingDecision] = []
        for card in cards {
            switch card.kind.lowercased() {
            case "question", "ask_question":
                result.append(.question(card))
            case "secret", "request_secret":
                result.append(.secret(card))
            default:
                result.append(.toolApproval(card))
            }
        }
        for approval in hostApprovals where approval.status == "pending" {
            result.append(.hostApproval(approval))
        }
        return result
    }

    private var clampedIndex: Int {
        guard !decisions.isEmpty else { return 0 }
        return min(max(0, activeIndex), decisions.count - 1)
    }

    private var earliestExpiryMs: UInt64? {
        decisions.compactMap(\.expiresAtMs).min()
    }

    public var body: some View {
        if decisions.isEmpty {
            EmptyView()
        } else if isCollapsedForKeyboard {
            collapsedKeyboardBanner
        } else {
            expandedTray
        }
    }

    // MARK: - 36pt Collapsed Banner (Keyboard Active)

    private var collapsedKeyboardBanner: some View {
        Button {
            CoByteHaptics.selection()
            onRequestExpand()
        } label: {
            TimelineView(.periodic(from: .now, by: 1.0)) { context in
                let nowMs = UInt64(max(0, context.date.timeIntervalSince1970 * 1000.0))
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(.orange)
                    Text(L10n.tr("\(decisions.count) Pending \(decisions.count == 1 ? "Decision" : "Decisions")", zh: "\(decisions.count) 项待处理决策"))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.primary)
                    if let earliest = earliestExpiryMs {
                        Text("· \(CoByteDateFormatters.shared.countdownString(untilMs: earliest, nowMs: nowMs))")
                            .font(.caption.monospacedDigit().weight(.semibold))
                            .foregroundStyle(.orange)
                    }
                    Spacer()
                    Text(L10n.tr("Tap to Review", zh: "点击处理"))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Color.accentColor)
                }
                .padding(.horizontal, 14)
                .frame(height: 36)
                .frame(maxWidth: .infinity)
                .background(Color.orange.opacity(0.12))
            }
        }
        .buttonStyle(.plain)
    }

    // MARK: - Expanded Decision Card

    private var expandedTray: some View {
        let current = decisions[clampedIndex]
        return VStack(alignment: .leading, spacing: 8) {
            if decisions.count > 1 {
                HStack(spacing: 8) {
                    Text(L10n.tr("Pending Decisions (\(clampedIndex + 1)/\(decisions.count))", zh: "待处理决策（\(clampedIndex + 1)/\(decisions.count)）"))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)
                    Spacer()
                    Button {
                        CoByteHaptics.selection()
                        activeIndex = max(0, clampedIndex - 1)
                    } label: {
                        Image(systemName: "chevron.left.circle.fill")
                    }
                    .disabled(clampedIndex == 0)
                    .accessibilityLabel(L10n.tr("Previous Decision", zh: "上一项决策"))

                    Button {
                        CoByteHaptics.selection()
                        activeIndex = min(decisions.count - 1, clampedIndex + 1)
                    } label: {
                        Image(systemName: "chevron.right.circle.fill")
                    }
                    .disabled(clampedIndex >= decisions.count - 1)
                    .accessibilityLabel(L10n.tr("Next Decision", zh: "下一项决策"))
                }
                .font(.subheadline)
                .foregroundStyle(.secondary)
            }

            if let biometricErrorMessage {
                Text(biometricErrorMessage.text(in: language.resolvedLocale))
                    .font(.caption2)
                    .foregroundStyle(.red)
            }

            switch current {
            case .toolApproval(let card):
                toolApprovalCard(card)
            case .question(let card):
                questionCard(card)
            case .secret(let card):
                secretCard(card)
            case .hostApproval(let item):
                hostApprovalCard(item)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(CoByteTheme.surfaceSecondary)
        .overlay(alignment: .top) {
            Divider()
        }
    }

    // MARK: - 1. Tool Approval Card

    private func toolApprovalCard(_ card: RelayPendingCard) -> some View {
        let isBusy = resolvingIds.contains(card.id)
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "hand.raised.fill")
                    .font(.caption)
                    .foregroundStyle(.orange)
                Text(L10n.tr("Permission Request", zh: "权限请求"))
                    .font(.caption.weight(.bold))
                    .foregroundStyle(.orange)
                Spacer()
                if let exp = card.expiresAtMs {
                    ttlPill(id: card.id, expiresAtMs: exp)
                }
            }

            Text(card.text)
                .font(.subheadline.weight(.medium))
                .fixedSize(horizontal: false, vertical: true)

            if let command = card.command, !command.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    Text(command)
                        .font(.system(size: 12, design: .monospaced))
                        .padding(8)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(CoByteTheme.codeSurface, in: RoundedRectangle(cornerRadius: 8))
            }

            if let filePath = card.filePath, !filePath.isEmpty {
                Label(filePath, systemImage: "doc.text")
                    .font(.caption2.monospaced())
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }

            if let diff = card.diffPreview, !diff.isEmpty {
                DisclosureGroup(
                    isExpanded: Binding(
                        get: { expandedDiffIds.contains(card.id) },
                        set: { expanded in
                            if expanded {
                                expandedDiffIds.insert(card.id)
                            } else {
                                expandedDiffIds.remove(card.id)
                            }
                        }
                    )
                ) {
                    ScrollView([.horizontal, .vertical]) {
                        Text(diff)
                            .font(.system(size: 11, design: .monospaced))
                            .padding(8)
                    }
                    .frame(maxHeight: 140)
                    .background(CoByteTheme.codeSurface, in: RoundedRectangle(cornerRadius: 8))
                } label: {
                    Text(L10n.tr("Diff Preview", zh: "差异预览"))
                        .font(.caption.weight(.semibold))
                }
            }

            HStack(spacing: 10) {
                Button(role: .destructive) {
                    CoByteHaptics.rigidError()
                    onRespondApproval(card, false)
                } label: {
                    Text(L10n.tr("Deny", zh: "拒绝"))
                        .font(.subheadline.weight(.semibold))
                        .frame(maxWidth: .infinity)
                        .frame(minHeight: 44)
                }
                .buttonStyle(.bordered)
                .disabled(isBusy)

                Button {
                    CoByteHaptics.success()
                    onRespondApproval(card, true)
                } label: {
                    HStack(spacing: 6) {
                        if isBusy {
                            ProgressView().controlSize(.small)
                        }
                        Text(L10n.tr("Approve", zh: "批准"))
                            .font(.subheadline.weight(.semibold))
                    }
                    .frame(maxWidth: .infinity)
                    .frame(minHeight: 44)
                }
                .buttonStyle(.borderedProminent)
                .disabled(isBusy)
            }
        }
    }

    // MARK: - 2. Interactive Question Card (`ask_question`)

    private func questionCard(_ card: RelayPendingCard) -> some View {
        let isBusy = resolvingIds.contains(card.id)
        let prompts: [RelayQuestionPrompt] = {
            if let list = card.questions, !list.isEmpty {
                return list
            }
            return [RelayQuestionPrompt(id: "default", question: card.text, options: [], isMultiSelect: false)]
        }()

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "questionmark.bubble.fill")
                    .font(.caption)
                    .foregroundStyle(.blue)
                Text(L10n.tr("Question from Agent", zh: "代理提问"))
                    .font(.caption.weight(.bold))
                    .foregroundStyle(.blue)
                Spacer()
                if let exp = card.expiresAtMs {
                    ttlPill(id: card.id, expiresAtMs: exp)
                }
            }

            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    ForEach(prompts, id: \.stableId) { prompt in
                        questionPromptSection(cardId: card.id, prompt: prompt)
                    }
                }
            }
            .frame(maxHeight: 260)

            Button {
                let answers = buildQuestionAnswers(cardId: card.id, prompts: prompts)
                CoByteHaptics.success()
                onRespondQuestion(card, answers)
            } label: {
                HStack(spacing: 6) {
                    if isBusy {
                        ProgressView().controlSize(.small)
                    }
                    Text(L10n.tr("Submit Answer", zh: "提交回答"))
                        .font(.subheadline.weight(.semibold))
                }
                .frame(maxWidth: .infinity)
                .frame(minHeight: 44)
            }
            .buttonStyle(.borderedProminent)
            .disabled(isBusy || !canSubmitQuestion(cardId: card.id, prompts: prompts))
        }
    }

    private func questionPromptSection(cardId: String, prompt: RelayQuestionPrompt) -> some View {
        let key = "\(cardId)::\(prompt.stableId)"
        let isMulti = prompt.isMultiSelect == true

        return VStack(alignment: .leading, spacing: 8) {
            Text(prompt.question)
                .font(.subheadline.weight(.semibold))
                .fixedSize(horizontal: false, vertical: true)

            ForEach(prompt.options, id: \.self) { option in
                let isSelected: Bool = isMulti
                    ? (multiSelections[key]?.contains(option) ?? false)
                    : (singleSelections[key] == option)

                Button {
                    CoByteHaptics.selection()
                    if isMulti {
                        var set = multiSelections[key] ?? []
                        if set.contains(option) {
                            set.remove(option)
                        } else {
                            set.insert(option)
                        }
                        multiSelections[key] = set
                    } else {
                        singleSelections[key] = option
                    }
                } label: {
                    HStack(spacing: 10) {
                        Image(
                            systemName: isMulti
                                ? (isSelected ? "checkmark.square.fill" : "square")
                                : (isSelected ? "largecircle.fill.circle" : "circle")
                        )
                        .font(.body)
                        .foregroundStyle(isSelected ? Color.accentColor : .secondary)

                        Text(option)
                            .font(.subheadline)
                            .foregroundStyle(.primary)
                            .multilineTextAlignment(.leading)
                        Spacer()
                    }
                    .padding(.horizontal, 12)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: 10)
                            .fill(isSelected ? Color.accentColor.opacity(0.14) : CoByteTheme.surfacePrimary)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 10)
                            .strokeBorder(
                                isSelected ? Color.accentColor : CoByteTheme.separator.opacity(0.55),
                                lineWidth: 1
                            )
                    )
                }
                .buttonStyle(.plain)
            }

            TextField(
                prompt.options.isEmpty
                    ? L10n.tr("Type your answer...", zh: "请输入你的回答...")
                    : L10n.tr("Other (custom answer)...", zh: "其他（自定义回答）..."),
                text: Binding(
                    get: { customOtherText[key] ?? "" },
                    set: { customOtherText[key] = $0 }
                )
            )
            .textFieldStyle(.roundedBorder)
        }
    }

    private func canSubmitQuestion(cardId: String, prompts: [RelayQuestionPrompt]) -> Bool {
        for prompt in prompts {
            let key = "\(cardId)::\(prompt.stableId)"
            let other = (customOtherText[key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if prompt.isMultiSelect == true {
                let selected = multiSelections[key] ?? []
                if selected.isEmpty && other.isEmpty {
                    return false
                }
            } else {
                let selected = singleSelections[key] ?? ""
                if selected.isEmpty && other.isEmpty {
                    return false
                }
            }
        }
        return !prompts.isEmpty
    }

    private func buildQuestionAnswers(cardId: String, prompts: [RelayQuestionPrompt]) -> [String: String] {
        var answers: [String: String] = [:]
        for prompt in prompts {
            let key = "\(cardId)::\(prompt.stableId)"
            let answerKey = prompt.id?.isEmpty == false ? prompt.id! : prompt.question
            let other = (customOtherText[key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if prompt.isMultiSelect == true {
                var chosen = prompt.options.filter { multiSelections[key]?.contains($0) == true }
                if !other.isEmpty {
                    chosen.append(other)
                }
                answers[answerKey] = chosen.joined(separator: ", ")
            } else if !other.isEmpty {
                answers[answerKey] = other
            } else if let selected = singleSelections[key] {
                answers[answerKey] = selected
            }
        }
        return answers
    }

    // MARK: - 3. Ephemeral Secret Card (`request_secret`)

    private func secretCard(_ card: RelayPendingCard) -> some View {
        let isBusy = resolvingIds.contains(card.id)
        let fields: [RelaySecretField] = {
            if let list = card.secretFields, !list.isEmpty {
                return list
            }
            return [
                RelaySecretField(
                    name: "secret",
                    label: L10n.tr("Secret Value", zh: "密钥内容"),
                    placeholder: L10n.tr("Enter secret", zh: "请输入密钥")
                )
            ]
        }()

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "lock.shield.fill")
                    .font(.caption)
                    .foregroundStyle(.purple)
                Text(L10n.tr("Private Secret Request", zh: "私密凭据请求"))
                    .font(.caption.weight(.bold))
                    .foregroundStyle(.purple)
                Spacer()
                if let exp = card.expiresAtMs {
                    ttlPill(id: card.id, expiresAtMs: exp)
                }
            }

            Text(card.text)
                .font(.subheadline)
                .fixedSize(horizontal: false, vertical: true)

            Text(L10n.tr("Encrypted directly to host. Never saved to disk, outbox, or chat history.", zh: "直接加密发送至主机，不会保存到本地磁盘、发件箱或聊天记录。"))
                .font(.caption2)
                .foregroundStyle(.secondary)

            ForEach(fields) { field in
                let fieldKey = "\(card.id)::\(field.name)"
                VStack(alignment: .leading, spacing: 4) {
                    Text(field.label)
                        .font(.caption.weight(.semibold))
                    SecureField(
                        field.placeholder ?? L10n.tr("Enter \(field.label)", zh: "请输入\(field.label)"),
                        text: Binding(
                            get: { secretFieldValues[fieldKey] ?? "" },
                            set: { secretFieldValues[fieldKey] = $0 }
                        )
                    )
                    .textFieldStyle(.roundedBorder)
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    #endif
                }
            }

            HStack(spacing: 10) {
                Button(role: .cancel) {
                    clearSecretFields(cardId: card.id, fields: fields)
                    CoByteHaptics.warning()
                    onRespondSecret(card, [:], true)
                } label: {
                    Text(L10n.tr("Cancel", zh: "取消"))
                        .font(.subheadline.weight(.semibold))
                        .frame(maxWidth: .infinity)
                        .frame(minHeight: 44)
                }
                .buttonStyle(.bordered)
                .disabled(isBusy)

                Button {
                    var payload: [String: String] = [:]
                    for field in fields {
                        let key = "\(card.id)::\(field.name)"
                        payload[field.name] = secretFieldValues[key] ?? ""
                    }
                    clearSecretFields(cardId: card.id, fields: fields)
                    CoByteHaptics.success()
                    onRespondSecret(card, payload, false)
                } label: {
                    HStack(spacing: 6) {
                        if isBusy {
                            ProgressView().controlSize(.small)
                        }
                        Text(L10n.tr("Send Securely", zh: "安全发送"))
                            .font(.subheadline.weight(.semibold))
                    }
                    .frame(maxWidth: .infinity)
                    .frame(minHeight: 44)
                }
                .buttonStyle(.borderedProminent)
                .disabled(isBusy || fields.allSatisfy { (secretFieldValues["\(card.id)::\($0.name)"] ?? "").isEmpty })
            }
        }
    }

    private func clearSecretFields(cardId: String, fields: [RelaySecretField]) {
        for field in fields {
            secretFieldValues.removeValue(forKey: "\(cardId)::\(field.name)")
        }
    }

    // MARK: - 4. High-Risk Control-Plane Host Approval (FaceID / Passcode Gated)

    private func hostApprovalCard(_ item: RelayHostApprovalItem) -> some View {
        let isBusy = resolvingIds.contains(item.requestId)
        let riskColor = CoByteTheme.riskColor(for: item.riskLevel)

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "faceid")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(riskColor)
                Text(L10n.tr("Control-Plane Approval", zh: "控制面审批"))
                    .font(.caption.weight(.bold))
                    .foregroundStyle(riskColor)
                Text(localizedRiskLevel(item.riskLevel))
                    .font(.caption2.weight(.bold))
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Capsule().fill(riskColor.opacity(0.16)))
                    .foregroundStyle(riskColor)
                Spacer()
                if let exp = item.expiresAtMs {
                    ttlPill(id: item.requestId, expiresAtMs: exp)
                }
            }

            Text(item.summary)
                .font(.subheadline.weight(.semibold))
                .fixedSize(horizontal: false, vertical: true)

            if let reasons = item.reasons, !reasons.isEmpty {
                VStack(alignment: .leading, spacing: 3) {
                    ForEach(reasons, id: \.self) { reason in
                        Text("• \(reason)")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
            }

            if let diff = item.diffPreview, !diff.isEmpty {
                DisclosureGroup(
                    isExpanded: Binding(
                        get: { expandedDiffIds.contains(item.requestId) },
                        set: { expanded in
                            if expanded {
                                expandedDiffIds.insert(item.requestId)
                            } else {
                                expandedDiffIds.remove(item.requestId)
                            }
                        }
                    )
                ) {
                    ScrollView([.horizontal, .vertical]) {
                        Text(diff)
                            .font(.system(size: 11, design: .monospaced))
                            .padding(8)
                    }
                    .frame(maxHeight: 140)
                    .background(CoByteTheme.codeSurface, in: RoundedRectangle(cornerRadius: 8))
                } label: {
                    Text(L10n.tr("Review Policy Diff", zh: "查看策略变更"))
                        .font(.caption.weight(.semibold))
                }
            }

            HStack(spacing: 10) {
                Button(role: .destructive) {
                    biometricErrorMessage = nil
                    CoByteHaptics.rigidError()
                    onRespondHostApproval(item, false)
                } label: {
                    Text(L10n.tr("Reject", zh: "拒绝"))
                        .font(.subheadline.weight(.semibold))
                        .frame(maxWidth: .infinity)
                        .frame(minHeight: 44)
                }
                .buttonStyle(.bordered)
                .disabled(isBusy)

                Button {
                    Task { @MainActor in
                        biometricErrorMessage = nil
                        let outcome = await BiometricAuthGate.authenticate(
                            reason: L10n.tr(
                                "Authorize high-risk host action: \(item.summary)",
                                zh: "授权高风险主机操作：\(item.summary)"
                            )
                        )
                        switch outcome {
                        case .authenticated:
                            CoByteHaptics.success()
                            onRespondHostApproval(item, true)
                        case .cancelled:
                            break
                        case .failed(let reason):
                            biometricErrorMessage = reason
                            CoByteHaptics.rigidError()
                        }
                    }
                } label: {
                    HStack(spacing: 6) {
                        if isBusy {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: "faceid")
                        }
                        Text(L10n.tr("Verify & Approve", zh: "验证并批准"))
                            .font(.subheadline.weight(.semibold))
                    }
                    .frame(maxWidth: .infinity)
                    .frame(minHeight: 44)
                }
                .buttonStyle(.borderedProminent)
                .tint(riskColor)
                .disabled(isBusy)
            }
        }
    }

    private func localizedRiskLevel(_ raw: String) -> String {
        switch raw.lowercased() {
        case "low":
            return L10n.tr("LOW", zh: "低风险")
        case "medium":
            return L10n.tr("MEDIUM", zh: "中风险")
        case "high":
            return L10n.tr("HIGH", zh: "高风险")
        case "critical":
            return L10n.tr("CRITICAL", zh: "极高风险")
        default:
            return raw.uppercased()
        }
    }

    // MARK: - Live TTL Countdown Pill

    private func ttlPill(id: String, expiresAtMs: UInt64) -> some View {
        TimelineView(.periodic(from: .now, by: 1.0)) { context in
            let nowMs = UInt64(max(0, context.date.timeIntervalSince1970 * 1000.0))
            let remaining = CoByteDateFormatters.shared.countdownString(untilMs: expiresAtMs, nowMs: nowMs)
            let isUrgent = expiresAtMs <= nowMs || (expiresAtMs - nowMs) < 60_000

            HStack(spacing: 3) {
                Image(systemName: "timer")
                Text(remaining)
                    .monospacedDigit()
            }
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(Capsule().fill((isUrgent ? Color.red : Color.orange).opacity(0.16)))
            .foregroundStyle(isUrgent ? .red : .orange)
            .onChange(of: isUrgent) { _, urgentNow in
                if urgentNow, !warnedUrgentIds.contains(id) {
                    warnedUrgentIds.insert(id)
                    CoByteHaptics.warning()
                }
            }
        }
    }
}
