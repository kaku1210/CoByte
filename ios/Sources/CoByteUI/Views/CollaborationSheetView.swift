import CoByteCore
import Foundation
import SwiftUI

public struct CoordinatorConfigurationUpdate: Equatable, Sendable {
    public let enabled: Bool
    public let strategy: String
    public let templateId: String?
    public let childRuntimeMode: String
    public let planReview: String
    public let deliveryReview: String

    public init(
        enabled: Bool,
        strategy: String,
        templateId: String?,
        childRuntimeMode: String,
        planReview: String,
        deliveryReview: String
    ) {
        self.enabled = enabled
        self.strategy = strategy
        self.templateId = templateId
        self.childRuntimeMode = childRuntimeMode
        self.planReview = planReview
        self.deliveryReview = deliveryReview
    }
}

enum CollaborationPolicy {
    struct StrategyOption: Identifiable, Hashable {
        let id: String
        let enabled: Bool
        let strategy: String
        let label: String
        let summary: String

        static var all: [StrategyOption] {
            [
                StrategyOption(
                    id: "off",
                    enabled: false,
                    strategy: "off",
                    label: L10n.tr("Off", zh: "关闭"),
                    summary: L10n.tr("Run a single model directly on this thread.", zh: "在此会话中直接运行单个模型。")
                ),
                StrategyOption(
                    id: "auto",
                    enabled: true,
                    strategy: "auto",
                    label: L10n.tr("Auto", zh: "自动"),
                    summary: L10n.tr("L0 coordinator plans, delegates subtasks when helpful, and synthesizes replies.", zh: "由 L0 协调器规划任务，按需委派子任务并汇总回复。")
                ),
                StrategyOption(
                    id: "background_split",
                    enabled: true,
                    strategy: "background_split",
                    label: L10n.tr("Parallel Split", zh: "并行拆分"),
                    summary: L10n.tr("Split independent work across parallel specialist subtasks.", zh: "将独立工作拆分到多个并行专家子任务中执行。")
                ),
            ]
        }
    }

    struct RuntimePermissionOption: Identifiable, Hashable {
        let id: String
        let label: String
        let rank: Int

        static var threadOptions: [RuntimePermissionOption] {
            [
                RuntimePermissionOption(id: "approval-required", label: L10n.tr("Approval", zh: "需审批"), rank: 0),
                RuntimePermissionOption(id: "auto-accept-edits", label: L10n.tr("Auto Edits", zh: "自动编辑"), rank: 1),
                RuntimePermissionOption(id: "auto", label: L10n.tr("Auto", zh: "自动"), rank: 2),
                RuntimePermissionOption(id: "full-access", label: L10n.tr("Full Access", zh: "完全访问"), rank: 3),
            ]
        }

        static var childOptions: [RuntimePermissionOption] {
            [
                RuntimePermissionOption(id: "inherit", label: L10n.tr("Inherit Thread", zh: "继承会话"), rank: -1),
                RuntimePermissionOption(id: "approval-required", label: L10n.tr("Approval", zh: "需审批"), rank: 0),
                RuntimePermissionOption(id: "auto-accept-edits", label: L10n.tr("Auto Edits", zh: "自动编辑"), rank: 1),
                RuntimePermissionOption(id: "auto", label: L10n.tr("Auto", zh: "自动"), rank: 2),
                RuntimePermissionOption(id: "full-access", label: L10n.tr("Full Access", zh: "完全访问"), rank: 3),
            ]
        }

        static func threadLabel(for id: String) -> String {
            threadOptions.first(where: { $0.id == id })?.label ?? id
        }

        static func childLabel(for id: String?) -> String {
            let key = (id?.isEmpty == false) ? id! : "inherit"
            return childOptions.first(where: { $0.id == key })?.label ?? key
        }
    }

    struct ReviewOption: Identifiable, Hashable {
        let id: String
        let label: String

        static var all: [ReviewOption] {
            [
                ReviewOption(id: "auto", label: L10n.tr("Auto", zh: "自动")),
                ReviewOption(id: "off", label: L10n.tr("Off", zh: "关闭")),
                ReviewOption(id: "single_turn", label: L10n.tr("Single Pass", zh: "单轮评审")),
                ReviewOption(id: "deep", label: L10n.tr("Deep Review", zh: "深度评审")),
            ]
        }

        static func label(for id: String?) -> String {
            let key = (id?.isEmpty == false) ? id! : "auto"
            return all.first(where: { $0.id == key })?.label ?? key
        }
    }

    static func runtimeModeRank(_ mode: String) -> Int {
        RuntimePermissionOption.threadOptions.first(where: { $0.id == mode })?.rank ?? 0
    }

    static func maxRuntimeMode(forDeviceAccess access: String?) -> String? {
        switch access {
        case "read":
            return nil
        case "full", nil:
            return "full-access"
        default:
            return "approval-required"
        }
    }

    static func isRuntimeModeAbove(_ mode: String, ceiling: String) -> Bool {
        runtimeModeRank(mode) > runtimeModeRank(ceiling)
    }

    static func isThreadRuntimeModeAllowed(_ mode: String, deviceAccess: String?) -> Bool {
        guard let ceiling = maxRuntimeMode(forDeviceAccess: deviceAccess) else {
            return false
        }
        return !isRuntimeModeAbove(mode, ceiling: ceiling)
    }

    static func isChildRuntimeModeAllowed(
        _ childMode: String,
        parentRuntimeMode: String,
        deviceAccess: String?
    ) -> Bool {
        guard let deviceCeiling = maxRuntimeMode(forDeviceAccess: deviceAccess) else {
            return false
        }
        if childMode == "inherit" {
            return true
        }
        return !isRuntimeModeAbove(childMode, ceiling: deviceCeiling)
            && !isRuntimeModeAbove(childMode, ceiling: parentRuntimeMode)
    }

    static func normalizedStrategyId(enabled: Bool, rawStrategy: String?) -> String {
        guard enabled else { return "off" }
        switch rawStrategy {
        case "off":
            return "off"
        case "background_split", "split_and_relay":
            return "background_split"
        default:
            return "auto"
        }
    }

    static func pillLabel(for coordinator: RelayCoordinatorSummary?) -> String {
        let strategyId = normalizedStrategyId(
            enabled: coordinator?.enabled ?? false,
            rawStrategy: coordinator?.strategy
        )
        switch strategyId {
        case "off":
            return L10n.tr("Collab: Off", zh: "协作：关闭")
        case "background_split":
            return L10n.tr("Collab: Split", zh: "协作：并行拆分")
        default:
            return L10n.tr("Collab: Auto", zh: "协作：自动")
        }
    }
}

struct CollaborationSheetView: View {
    @ObservedObject private var language = AppLanguageController.shared

    let currentCoordinator: RelayCoordinatorSummary?
    let templates: [RelayCoordinatorTemplateItem]
    let parentRuntimeMode: String
    let deviceAccess: String?
    let childThreadCount: Int
    let hasRunningChildThread: Bool
    let isSaving: Bool
    let onApply: (CoordinatorConfigurationUpdate) -> Void
    let onOpenSubagents: (() -> Void)?
    let onCancel: () -> Void

    @State private var selectedStrategyId: String
    @State private var selectedTemplateId: String
    @State private var selectedChildRuntimeMode: String
    @State private var selectedPlanReview: String
    @State private var selectedDeliveryReview: String

    init(
        currentCoordinator: RelayCoordinatorSummary?,
        templates: [RelayCoordinatorTemplateItem],
        parentRuntimeMode: String,
        deviceAccess: String?,
        childThreadCount: Int,
        hasRunningChildThread: Bool,
        isSaving: Bool,
        onApply: @escaping (CoordinatorConfigurationUpdate) -> Void,
        onOpenSubagents: (() -> Void)?,
        onCancel: @escaping () -> Void
    ) {
        self.currentCoordinator = currentCoordinator
        self.templates = templates
        self.parentRuntimeMode = parentRuntimeMode
        self.deviceAccess = deviceAccess
        self.childThreadCount = childThreadCount
        self.hasRunningChildThread = hasRunningChildThread
        self.isSaving = isSaving
        self.onApply = onApply
        self.onOpenSubagents = onOpenSubagents
        self.onCancel = onCancel

        let initialStrategy = CollaborationPolicy.normalizedStrategyId(
            enabled: currentCoordinator?.enabled ?? false,
            rawStrategy: currentCoordinator?.strategy
        )
        let resolvedTemplates = Self.effectiveTemplates(from: templates, current: currentCoordinator)
        let initialTemplate = currentCoordinator?.templateId
            ?? resolvedTemplates.first?.id
            ?? "default-coordinator"
        let rawChildMode = currentCoordinator?.childRuntimeMode ?? "inherit"
        let safeChildMode = CollaborationPolicy.isChildRuntimeModeAllowed(
            rawChildMode,
            parentRuntimeMode: parentRuntimeMode,
            deviceAccess: deviceAccess
        ) ? rawChildMode : "inherit"

        _selectedStrategyId = State(initialValue: initialStrategy)
        _selectedTemplateId = State(initialValue: initialTemplate)
        _selectedChildRuntimeMode = State(initialValue: safeChildMode)
        _selectedPlanReview = State(initialValue: currentCoordinator?.planReview ?? "auto")
        _selectedDeliveryReview = State(initialValue: currentCoordinator?.deliveryReview ?? "auto")
    }

    private var resolvedTemplates: [RelayCoordinatorTemplateItem] {
        Self.effectiveTemplates(from: templates, current: currentCoordinator)
    }

    private var isCollaborationEnabled: Bool {
        selectedStrategyId != "off"
    }

    var body: some View {
        NavigationStack {
            List {
                Section(L10n.tr("Collaboration Mode", zh: "协作模式")) {
                    ForEach(CollaborationPolicy.StrategyOption.all) { option in
                        Button {
                            selectedStrategyId = option.id
                        } label: {
                            HStack(alignment: .top, spacing: 10) {
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(option.label)
                                        .font(.body)
                                        .foregroundStyle(.primary)
                                    Text(option.summary)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                                Spacer(minLength: 8)
                                if selectedStrategyId == option.id {
                                    Image(systemName: "checkmark")
                                        .foregroundStyle(Color.accentColor)
                                }
                            }
                            .padding(.vertical, 2)
                        }
                    }
                }

                if isCollaborationEnabled {
                    Section {
                        Picker(L10n.tr("Role Template", zh: "角色模板"), selection: $selectedTemplateId) {
                            ForEach(resolvedTemplates) { item in
                                Text(item.name).tag(item.id)
                            }
                        }
                        if let activeTemplate = resolvedTemplates.first(where: { $0.id == selectedTemplateId }),
                           let description = activeTemplate.description,
                           !description.isEmpty
                        {
                            Text(description)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    } header: {
                        Text(L10n.tr("Role Template", zh: "角色模板"))
                    } footer: {
                        Text(L10n.tr("Switching role templates automatically syncs this thread's L0 coordinator model when pinned on desktop.", zh: "切换角色模板时，若桌面端已固定模型，会自动同步此会话的 L0 协调器模型。"))
                    }

                    Section {
                        Picker(L10n.tr("Subtask Permission", zh: "子任务权限"), selection: $selectedChildRuntimeMode) {
                            ForEach(CollaborationPolicy.RuntimePermissionOption.childOptions) { option in
                                let allowed = CollaborationPolicy.isChildRuntimeModeAllowed(
                                    option.id,
                                    parentRuntimeMode: parentRuntimeMode,
                                    deviceAccess: deviceAccess
                                )
                                Text(allowed ? option.label : L10n.tr("\(option.label) (Locked)", zh: "\(option.label)（已锁定）"))
                                    .tag(option.id)
                                    .disabled(!allowed)
                            }
                        }

                        Picker(L10n.tr("Plan Review", zh: "方案评审"), selection: $selectedPlanReview) {
                            ForEach(CollaborationPolicy.ReviewOption.all) { option in
                                Text(option.label).tag(option.id)
                            }
                        }

                        Picker(L10n.tr("Delivery Review", zh: "交付评审"), selection: $selectedDeliveryReview) {
                            ForEach(CollaborationPolicy.ReviewOption.all) { option in
                                Text(option.label).tag(option.id)
                            }
                        }
                    } header: {
                        Text(L10n.tr("Subtasks & AI Review", zh: "子任务与 AI 评审"))
                    } footer: {
                        let parentLabel = CollaborationPolicy.RuntimePermissionOption.threadLabel(for: parentRuntimeMode)
                        Text(
                            L10n.tr(
                                "Subtask permissions cannot exceed the parent thread permission (\(parentLabel)) or this device's pairing scope.",
                                zh: "子任务权限不能超过父会话权限（\(parentLabel)）或当前设备的配对权限范围。"
                            )
                        )
                    }
                }

                if let tiers = currentCoordinator?.tiers, !tiers.isEmpty {
                    Section(L10n.tr("Resolved Model Tiers", zh: "模型层级分配")) {
                        ForEach(tiers) { tier in
                            HStack {
                                Text(tier.tier)
                                    .font(.caption.monospaced().bold())
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(
                                        Capsule()
                                            .fill(Color.accentColor.opacity(0.14))
                                    )
                                    .foregroundStyle(Color.accentColor)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(tier.model)
                                        .font(.subheadline)
                                    Text(
                                        tier.reasoningEffort.map { "\(tier.providerLabel) · \($0)" }
                                            ?? tier.providerLabel
                                    )
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                }
                                Spacer()
                            }
                        }
                        if let activeRoute = currentCoordinator?.activeRoute, !activeRoute.isEmpty {
                            LabeledContent(L10n.tr("Active Route", zh: "当前路由"), value: activeRoute)
                                .font(.footnote)
                        }
                    }
                }

                if let onOpenSubagents {
                    Section(L10n.tr("Delegated Subtasks", zh: "已委派子任务")) {
                        Button {
                            onOpenSubagents()
                        } label: {
                            HStack(spacing: 8) {
                                if hasRunningChildThread {
                                    Circle()
                                        .fill(Color.green)
                                        .frame(width: 8, height: 8)
                                }
                                Label(
                                    childThreadCount > 0
                                        ? L10n.tr("View Subagents & Subtasks (\(childThreadCount))", zh: "查看子代理与子任务（\(childThreadCount)）")
                                        : L10n.tr("View Subagents & Subtasks", zh: "查看子代理与子任务"),
                                    systemImage: "square.stack.3d.up"
                                )
                                Spacer()
                                Image(systemName: "chevron.right")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                }
            }
            .navigationTitle(L10n.tr("Collaboration", zh: "协作配置"))
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.tr("Cancel", zh: "取消")) {
                        onCancel()
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(L10n.tr("Apply", zh: "应用")) {
                        let enabled = selectedStrategyId != "off"
                        let safeChild = CollaborationPolicy.isChildRuntimeModeAllowed(
                            selectedChildRuntimeMode,
                            parentRuntimeMode: parentRuntimeMode,
                            deviceAccess: deviceAccess
                        ) ? selectedChildRuntimeMode : "inherit"
                        onApply(
                            CoordinatorConfigurationUpdate(
                                enabled: enabled,
                                strategy: enabled ? selectedStrategyId : "off",
                                templateId: enabled ? selectedTemplateId : nil,
                                childRuntimeMode: safeChild,
                                planReview: selectedPlanReview,
                                deliveryReview: selectedDeliveryReview
                            )
                        )
                    }
                    .disabled(isSaving || deviceAccess == "read")
                }
            }
        }
    }

    private static func effectiveTemplates(
        from templates: [RelayCoordinatorTemplateItem],
        current: RelayCoordinatorSummary?
    ) -> [RelayCoordinatorTemplateItem] {
        if !templates.isEmpty {
            if let currentId = current?.templateId,
               !currentId.isEmpty,
               !templates.contains(where: { $0.id == currentId })
            {
                return [
                    RelayCoordinatorTemplateItem(
                        id: currentId,
                        name: current?.templateName ?? currentId
                    ),
                ] + templates
            }
            return templates
        }
        if let currentId = current?.templateId, !currentId.isEmpty {
            return [
                RelayCoordinatorTemplateItem(
                    id: currentId,
                    name: current?.templateName ?? L10n.tr("Default Coordinator", zh: "默认协调器")
                ),
            ]
        }
        return [
            RelayCoordinatorTemplateItem(
                id: "default-coordinator",
                name: L10n.tr("Default Coordinator", zh: "默认协调器"),
                description: L10n.tr("Balanced L0 planning, L1 subtask execution, and synthesis.", zh: "均衡的 L0 规划、L1 子任务执行与汇总策略。")
            ),
        ]
    }
}
