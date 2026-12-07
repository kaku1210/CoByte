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

        static let all: [StrategyOption] = [
            StrategyOption(
                id: "off",
                enabled: false,
                strategy: "off",
                label: "Off",
                summary: "Run a single model directly on this thread."
            ),
            StrategyOption(
                id: "auto",
                enabled: true,
                strategy: "auto",
                label: "Auto",
                summary: "L0 coordinator plans, delegates subtasks when helpful, and synthesizes replies."
            ),
            StrategyOption(
                id: "background_split",
                enabled: true,
                strategy: "background_split",
                label: "Parallel Split",
                summary: "Split independent work across parallel specialist subtasks."
            ),
        ]
    }

    struct RuntimePermissionOption: Identifiable, Hashable {
        let id: String
        let label: String
        let rank: Int

        static let threadOptions: [RuntimePermissionOption] = [
            RuntimePermissionOption(id: "approval-required", label: "Approval", rank: 0),
            RuntimePermissionOption(id: "auto-accept-edits", label: "Auto Edits", rank: 1),
            RuntimePermissionOption(id: "auto", label: "Auto", rank: 2),
            RuntimePermissionOption(id: "full-access", label: "Full Access", rank: 3),
        ]

        static let childOptions: [RuntimePermissionOption] = [
            RuntimePermissionOption(id: "inherit", label: "Inherit Thread", rank: -1),
            RuntimePermissionOption(id: "approval-required", label: "Approval", rank: 0),
            RuntimePermissionOption(id: "auto-accept-edits", label: "Auto Edits", rank: 1),
            RuntimePermissionOption(id: "auto", label: "Auto", rank: 2),
            RuntimePermissionOption(id: "full-access", label: "Full Access", rank: 3),
        ]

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

        static let all: [ReviewOption] = [
            ReviewOption(id: "auto", label: "Auto"),
            ReviewOption(id: "off", label: "Off"),
            ReviewOption(id: "single_turn", label: "Single Pass"),
            ReviewOption(id: "deep", label: "Deep Review"),
        ]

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
            return "Collab: Off"
        case "background_split":
            return "Collab: Split"
        default:
            return "Collab: Auto"
        }
    }
}

struct CollaborationSheetView: View {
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
                Section("Collaboration Mode") {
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
                        Picker("Role Template", selection: $selectedTemplateId) {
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
                        Text("Role Template")
                    } footer: {
                        Text("Switching role templates automatically syncs this thread's L0 coordinator model when pinned on desktop.")
                    }

                    Section {
                        Picker("Subtask Permission", selection: $selectedChildRuntimeMode) {
                            ForEach(CollaborationPolicy.RuntimePermissionOption.childOptions) { option in
                                let allowed = CollaborationPolicy.isChildRuntimeModeAllowed(
                                    option.id,
                                    parentRuntimeMode: parentRuntimeMode,
                                    deviceAccess: deviceAccess
                                )
                                Text(allowed ? option.label : "\(option.label) (Locked)")
                                    .tag(option.id)
                                    .disabled(!allowed)
                            }
                        }

                        Picker("Plan Review", selection: $selectedPlanReview) {
                            ForEach(CollaborationPolicy.ReviewOption.all) { option in
                                Text(option.label).tag(option.id)
                            }
                        }

                        Picker("Delivery Review", selection: $selectedDeliveryReview) {
                            ForEach(CollaborationPolicy.ReviewOption.all) { option in
                                Text(option.label).tag(option.id)
                            }
                        }
                    } header: {
                        Text("Subtasks & AI Review")
                    } footer: {
                        Text("Subtask permissions cannot exceed the parent thread permission (\(CollaborationPolicy.RuntimePermissionOption.threadLabel(for: parentRuntimeMode))) or this device's pairing scope.")
                    }
                }

                if let tiers = currentCoordinator?.tiers, !tiers.isEmpty {
                    Section("Resolved Model Tiers") {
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
                            LabeledContent("Active Route", value: activeRoute)
                                .font(.footnote)
                        }
                    }
                }

                if let onOpenSubagents {
                    Section("Delegated Subtasks") {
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
                                        ? "View Subagents & Subtasks (\(childThreadCount))"
                                        : "View Subagents & Subtasks",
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
            .navigationTitle("Collaboration")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        onCancel()
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Apply") {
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
                    name: current?.templateName ?? "Default Coordinator"
                ),
            ]
        }
        return [
            RelayCoordinatorTemplateItem(
                id: "default-coordinator",
                name: "Default Coordinator",
                description: "Balanced L0 planning, L1 subtask execution, and synthesis."
            ),
        ]
    }
}
