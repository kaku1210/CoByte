import CoByteCore
import Foundation
import SwiftUI

/// Half-sheet configuration panel for active conversation parameters:
/// Model & Reasoning Effort, Permission Mode (`runtimeMode`), Collaboration & Subagents,
/// and Queued Messages Manager with Edit, Cancel, Reorder, and 1-tap "Steer Now (Interrupt & Inject)".
public struct ComposerConfigSheetView: View {
    @ObservedObject private var language = AppLanguageController.shared

    public let threadId: String?
    public let currentRuntimeMode: String
    public let currentModel: RelayModelSummary?
    public let currentCoordinator: RelayCoordinatorSummary?
    public let availableModels: [RelayAvailableModel]
    public let deviceAccess: String?
    public let childThreadCount: Int
    public let hasRunningChildThread: Bool
    public let queuedMessages: [RelayQueuedMessageItem]
    public let isUpdatingControl: Bool
    public let onUpdateRuntimeMode: (String) -> Void
    public let onUpdateModel: (RelayAvailableModel, String) -> Void
    public let onOpenCollaboration: () -> Void
    public let onOpenSubagents: (() -> Void)?
    public let onManageQueue: (RelayQueueManageAction, RelayQueuedMessageItem, String?, String?) -> Void
    public let onClose: () -> Void

    @State private var selectedModelId: String
    @State private var selectedReasoningEffort: String
    @State private var editingQueuedItem: RelayQueuedMessageItem?
    @State private var editingQueuedText = ""

    public init(
        threadId: String?,
        currentRuntimeMode: String,
        currentModel: RelayModelSummary?,
        currentCoordinator: RelayCoordinatorSummary?,
        availableModels: [RelayAvailableModel],
        deviceAccess: String?,
        childThreadCount: Int,
        hasRunningChildThread: Bool,
        queuedMessages: [RelayQueuedMessageItem],
        isUpdatingControl: Bool,
        onUpdateRuntimeMode: @escaping (String) -> Void,
        onUpdateModel: @escaping (RelayAvailableModel, String) -> Void,
        onOpenCollaboration: @escaping () -> Void,
        onOpenSubagents: (() -> Void)? = nil,
        onManageQueue: @escaping (RelayQueueManageAction, RelayQueuedMessageItem, String?, String?) -> Void,
        onClose: @escaping () -> Void
    ) {
        self.threadId = threadId
        self.currentRuntimeMode = currentRuntimeMode
        self.currentModel = currentModel
        self.currentCoordinator = currentCoordinator
        self.availableModels = availableModels
        self.deviceAccess = deviceAccess
        self.childThreadCount = childThreadCount
        self.hasRunningChildThread = hasRunningChildThread
        self.queuedMessages = queuedMessages
        self.isUpdatingControl = isUpdatingControl
        self.onUpdateRuntimeMode = onUpdateRuntimeMode
        self.onUpdateModel = onUpdateModel
        self.onOpenCollaboration = onOpenCollaboration
        self.onOpenSubagents = onOpenSubagents
        self.onManageQueue = onManageQueue
        self.onClose = onClose

        let resolvedModelId: String
        if let providerId = currentModel?.providerInstanceId,
           let modelSlug = currentModel?.model,
           availableModels.contains(where: { $0.id == "\(providerId)::\(modelSlug)" })
        {
            resolvedModelId = "\(providerId)::\(modelSlug)"
        } else if let slug = currentModel?.model,
                  let match = availableModels.first(where: { $0.model == slug })
        {
            resolvedModelId = match.id
        } else {
            resolvedModelId = availableModels.first?.id ?? ""
        }
        _selectedModelId = State(initialValue: resolvedModelId)

        let chosen = availableModels.first(where: { $0.id == resolvedModelId })
        let effort = currentModel?.reasoningEffort?.isEmpty == false
            ? currentModel!.reasoningEffort!
            : (chosen?.defaultReasoning ?? chosen?.reasoningOptions?.first?.id ?? "")
        _selectedReasoningEffort = State(initialValue: effort)
    }

    private var selectedModelDescriptor: RelayAvailableModel? {
        availableModels.first(where: { $0.id == selectedModelId })
    }

    private var isReadOnly: Bool {
        deviceAccess == "read"
    }

    public var body: some View {
        NavigationStack {
            List {
                // 1. Queued Messages Manager & 1-Tap Steer
                if !queuedMessages.isEmpty {
                    Section {
                        ForEach(Array(queuedMessages.enumerated()), id: \.element.id) { idx, item in
                            queuedItemRow(item, index: idx)
                        }
                    } header: {
                        Text(L10n.tr("Queued Follow-ups (\(queuedMessages.count))", zh: "排队消息（\(queuedMessages.count)）"))
                    } footer: {
                        Text(L10n.tr("Use Steer Now to interrupt the current agent step and inject a queued instruction immediately.", zh: "点击「立即引导」可中断当前代理步骤，并立即注入一条排队指令。"))
                    }
                }

                // 2. Permission Mode
                Section(L10n.tr("Permission Mode", zh: "权限模式")) {
                    ForEach(CollaborationPolicy.RuntimePermissionOption.threadOptions) { option in
                        let allowed = CollaborationPolicy.isThreadRuntimeModeAllowed(
                            option.id,
                            deviceAccess: deviceAccess
                        )
                        Button {
                            guard allowed, !isUpdatingControl else { return }
                            CoByteHaptics.selection()
                            onUpdateRuntimeMode(option.id)
                        } label: {
                            HStack {
                                Text(option.label)
                                    .foregroundStyle(allowed ? .primary : .secondary)
                                Spacer()
                                if currentRuntimeMode == option.id {
                                    Image(systemName: "checkmark")
                                        .foregroundStyle(Color.accentColor)
                                } else if !allowed {
                                    Image(systemName: "lock.fill")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                            }
                        }
                        .disabled(!allowed || isUpdatingControl || isReadOnly)
                    }
                }

                // 3. Model & Reasoning Effort
                Section(L10n.tr("Model & Reasoning", zh: "模型与推理")) {
                    if availableModels.isEmpty {
                        Text(L10n.tr("No host models loaded yet.", zh: "尚未加载主机模型。"))
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    } else {
                        Picker(L10n.tr("Model", zh: "模型"), selection: $selectedModelId) {
                            ForEach(availableModels) { item in
                                Text("\(item.providerLabel) · \(item.name)").tag(item.id)
                            }
                        }
                        .disabled(isReadOnly)
                        .onChange(of: selectedModelId) { _, nextId in
                            if let nextModel = availableModels.first(where: { $0.id == nextId }) {
                                if let opts = nextModel.reasoningOptions, !opts.isEmpty {
                                    if !opts.contains(where: { $0.id == selectedReasoningEffort }) {
                                        selectedReasoningEffort = nextModel.defaultReasoning ?? opts.first?.id ?? ""
                                    }
                                } else {
                                    selectedReasoningEffort = ""
                                }
                            }
                        }

                        if let options = selectedModelDescriptor?.reasoningOptions, !options.isEmpty {
                            Picker(
                                selectedModelDescriptor?.reasoningLabel ?? L10n.tr("Thinking Effort", zh: "思考强度"),
                                selection: $selectedReasoningEffort
                            ) {
                                ForEach(options) { option in
                                    Text(option.label).tag(option.id)
                                }
                            }
                            .pickerStyle(.segmented)
                            .disabled(isReadOnly)
                        }

                        Button {
                            if let chosen = selectedModelDescriptor {
                                CoByteHaptics.success()
                                onUpdateModel(chosen, selectedReasoningEffort)
                            }
                        } label: {
                            HStack {
                                Spacer()
                                if isUpdatingControl {
                                    ProgressView().controlSize(.small)
                                }
                                Text(L10n.tr("Apply Model Settings", zh: "应用模型设置"))
                                    .font(.subheadline.weight(.semibold))
                                Spacer()
                            }
                        }
                        .disabled(selectedModelDescriptor == nil || isUpdatingControl || isReadOnly)
                    }
                }

                // 4. Collaboration & Subagents
                Section(L10n.tr("Collaboration", zh: "协作")) {
                    Button {
                        CoByteHaptics.selection()
                        onOpenCollaboration()
                    } label: {
                        HStack {
                            Label(
                                CollaborationPolicy.pillLabel(for: currentCoordinator),
                                systemImage: "person.2.wave.2"
                            )
                            Spacer()
                            Image(systemName: "chevron.right")
                                .font(.caption)
                                .foregroundStyle(.tertiary)
                        }
                    }

                    if let onOpenSubagents {
                        Button {
                            CoByteHaptics.selection()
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
                                        ? L10n.tr("Subagents (\(childThreadCount))", zh: "子代理（\(childThreadCount)）")
                                        : L10n.tr("Subagents", zh: "子代理"),
                                    systemImage: "square.stack.3d.up"
                                )
                                Spacer()
                                Image(systemName: "chevron.right")
                                    .font(.caption)
                                    .foregroundStyle(.tertiary)
                            }
                        }
                    }
                }
            }
            .navigationTitle(L10n.tr("Run Controls", zh: "运行控制"))
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.tr("Done", zh: "完成")) { onClose() }
                }
            }
            .alert(
                L10n.tr("Edit Queued Message", zh: "编辑排队消息"),
                isPresented: Binding(
                    get: { editingQueuedItem != nil },
                    set: { if !$0 { editingQueuedItem = nil } }
                ),
                presenting: editingQueuedItem
            ) { target in
                TextField(L10n.tr("Message", zh: "消息内容"), text: $editingQueuedText)
                Button(L10n.tr("Cancel", zh: "取消"), role: .cancel) { editingQueuedItem = nil }
                Button(L10n.tr("Save", zh: "保存")) {
                    let updated = editingQueuedText.trimmingCharacters(in: .whitespacesAndNewlines)
                    editingQueuedItem = nil
                    if !updated.isEmpty {
                        onManageQueue(.edit, target, updated, nil)
                    }
                }
            }
        }
    }

    private func queuedItemRow(_ item: RelayQueuedMessageItem, index: Int) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 6) {
                Text("#\(index + 1)")
                    .font(.caption2.monospacedDigit().weight(.bold))
                    .foregroundStyle(.secondary)
                Text(item.text)
                    .font(.subheadline)
                    .lineLimit(3)
                Spacer()
            }

            HStack(spacing: 8) {
                Button {
                    CoByteHaptics.detentSnap()
                    onManageQueue(.steer, item, nil, nil)
                } label: {
                    Label(L10n.tr("Steer Now", zh: "立即引导"), systemImage: "bolt.fill")
                        .font(.caption2.weight(.semibold))
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.mini)
                .disabled(isReadOnly)

                Button {
                    editingQueuedText = item.text
                    editingQueuedItem = item
                } label: {
                    Text(L10n.tr("Edit", zh: "编辑"))
                        .font(.caption2)
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)
                .disabled(isReadOnly)

                if index > 0 {
                    let prevRunId = queuedMessages[index - 1].runId ?? queuedMessages[index - 1].id
                    Button {
                        CoByteHaptics.selection()
                        onManageQueue(.reorder, item, nil, prevRunId)
                    } label: {
                        Image(systemName: "arrow.up")
                            .font(.caption2)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                    .disabled(isReadOnly)
                    .accessibilityLabel(L10n.tr("Move Up", zh: "上移"))
                }

                Spacer()

                Button(role: .destructive) {
                    CoByteHaptics.warning()
                    onManageQueue(.cancel, item, nil, nil)
                } label: {
                    Image(systemName: "trash")
                        .font(.caption2)
                }
                .buttonStyle(.plain)
                .foregroundStyle(.red)
                .disabled(isReadOnly)
                .accessibilityLabel(L10n.tr("Remove Queued Message", zh: "移除排队消息"))
            }
        }
        .padding(.vertical, 4)
    }
}
