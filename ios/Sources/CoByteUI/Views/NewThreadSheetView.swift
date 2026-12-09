import CoByteCore
import Foundation
import SwiftUI

/// Full thread creation sheet supporting Project, Git Branch / Worktree isolation,
/// Provider/Model + Reasoning Effort, Permission Mode, and optional initial prompt.
public struct NewThreadSheetView: View {
    @ObservedObject private var language = AppLanguageController.shared

    public let projects: [ProjectSummary]
    public let defaultProjectId: String?
    public let availableModels: [RelayAvailableModel]
    public let deviceAccess: String?
    public let connector: RelayClientConnector?
    public let shellStore: CockpitShellStore?
    public let onThreadCreated: (ThreadSummary) -> Void
    public let onCancel: () -> Void

    @State private var selectedProjectId: String
    @State private var selectedWorktreeMode: String = "local"
    @State private var selectedBranch: String = ""
    @State private var selectedModelId: String = ""
    @State private var selectedReasoningEffort: String = ""
    @State private var selectedRuntimeMode: String = "approval-required"
    @State private var threadTitle: String = ""
    @State private var initialPrompt: String = ""

    @State private var projectDetail: RelayProjectDetailReply?
    @State private var isLoadingDetail = false
    @State private var isCreating = false
    @State private var errorMessage: LocalizedBannerMessage?

    public init(
        projects: [ProjectSummary],
        defaultProjectId: String? = nil,
        availableModels: [RelayAvailableModel] = [],
        deviceAccess: String? = nil,
        connector: RelayClientConnector?,
        shellStore: CockpitShellStore? = nil,
        onThreadCreated: @escaping (ThreadSummary) -> Void,
        onCancel: @escaping () -> Void
    ) {
        self.projects = projects
        self.defaultProjectId = defaultProjectId
        self.availableModels = availableModels
        self.deviceAccess = deviceAccess
        self.connector = connector
        self.shellStore = shellStore
        self.onThreadCreated = onThreadCreated
        self.onCancel = onCancel

        let initialProject = defaultProjectId ?? projects.first?.id ?? ""
        _selectedProjectId = State(initialValue: initialProject)
        let firstModel = availableModels.first
        _selectedModelId = State(initialValue: firstModel?.id ?? "")
        _selectedReasoningEffort = State(
            initialValue: firstModel?.defaultReasoning ?? firstModel?.reasoningOptions?.first?.id ?? ""
        )
        let defaultRuntime = CollaborationPolicy.isThreadRuntimeModeAllowed(
            "auto-accept-edits",
            deviceAccess: deviceAccess
        ) ? "auto-accept-edits" : "approval-required"
        _selectedRuntimeMode = State(initialValue: defaultRuntime)
    }

    private var selectedModelDescriptor: RelayAvailableModel? {
        availableModels.first(where: { $0.id == selectedModelId })
    }

    private var availableBranches: [String] {
        var list = projectDetail?.branches ?? []
        if let current = projectDetail?.currentBranch, !current.isEmpty, !list.contains(current) {
            list.insert(current, at: 0)
        }
        return list
    }

    public var body: some View {
        NavigationStack {
            Form {
                if let errorMessage {
                    Section {
                        Text(errorMessage.text(in: language.resolvedLocale))
                            .font(.footnote)
                            .foregroundStyle(.red)
                    }
                }

                Section(L10n.tr("Workspace", zh: "工作区")) {
                    if !projects.isEmpty {
                        Picker(L10n.tr("Project", zh: "项目"), selection: $selectedProjectId) {
                            ForEach(projects) { project in
                                Text(project.title).tag(project.id)
                            }
                        }
                    } else {
                        Text(L10n.tr("Default host project will be used.", zh: "将使用主机默认项目。"))
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }

                    Picker(L10n.tr("Workspace Mode", zh: "工作区模式"), selection: $selectedWorktreeMode) {
                        Text(L10n.tr("Local Checkout", zh: "本地工作区")).tag("local")
                        Text(L10n.tr("Isolated Git Worktree", zh: "独立 Git 工作树")).tag("worktree")
                    }
                    .pickerStyle(.segmented)

                    if isLoadingDetail {
                        HStack(spacing: 8) {
                            ProgressView()
                                .controlSize(.small)
                            Text(L10n.tr("Loading branches...", zh: "正在加载分支..."))
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    } else if !availableBranches.isEmpty {
                        Picker(L10n.tr("Git Branch", zh: "Git 分支"), selection: $selectedBranch) {
                            Text(L10n.tr("Current (\(projectDetail?.currentBranch ?? "HEAD"))", zh: "当前分支（\(projectDetail?.currentBranch ?? "HEAD")）")).tag("")
                            ForEach(availableBranches, id: \.self) { branch in
                                Text(branch).tag(branch)
                            }
                        }
                    } else {
                        TextField(L10n.tr("Branch name (optional)", zh: "分支名称（可选）"), text: $selectedBranch)
                            .autocorrectionDisabled()
                            #if os(iOS)
                            .textInputAutocapitalization(.never)
                            #endif
                    }
                }

                Section(L10n.tr("Agent & Permissions", zh: "代理与权限")) {
                    if !availableModels.isEmpty {
                        Picker(L10n.tr("Model", zh: "模型"), selection: $selectedModelId) {
                            ForEach(availableModels) { item in
                                Text("\(item.providerLabel) · \(item.name)").tag(item.id)
                            }
                        }
                        .onChange(of: selectedModelId) { _, nextId in
                            if let nextModel = availableModels.first(where: { $0.id == nextId }) {
                                selectedReasoningEffort = nextModel.defaultReasoning
                                    ?? nextModel.reasoningOptions?.first?.id
                                    ?? ""
                            }
                        }

                        if let reasoningOptions = selectedModelDescriptor?.reasoningOptions,
                           !reasoningOptions.isEmpty
                        {
                            Picker(
                                selectedModelDescriptor?.reasoningLabel ?? L10n.tr("Reasoning Effort", zh: "推理强度"),
                                selection: $selectedReasoningEffort
                            ) {
                                ForEach(reasoningOptions) { option in
                                    Text(option.label).tag(option.id)
                                }
                            }
                        }
                    }

                    Picker(L10n.tr("Permission Mode", zh: "权限模式"), selection: $selectedRuntimeMode) {
                        ForEach(CollaborationPolicy.RuntimePermissionOption.threadOptions) { option in
                            let allowed = CollaborationPolicy.isThreadRuntimeModeAllowed(
                                option.id,
                                deviceAccess: deviceAccess
                            )
                            Text(allowed ? option.label : L10n.tr("\(option.label) (Full Control Only)", zh: "\(option.label)（仅完全控制可用）"))
                                .tag(option.id)
                                .disabled(!allowed)
                        }
                    }
                }

                Section(L10n.tr("Title & Initial Prompt (Optional)", zh: "标题与初始提示词（可选）")) {
                    TextField(L10n.tr("Thread title (auto-generated if blank)", zh: "会话标题（留空则自动生成）"), text: $threadTitle)

                    TextField(L10n.tr("Start with a prompt right away...", zh: "立即输入提示词开始对话..."), text: $initialPrompt, axis: .vertical)
                        .lineLimit(3...6)
                }
            }
            .navigationTitle(L10n.tr("New Thread", zh: "新建会话"))
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.tr("Cancel", zh: "取消")) {
                        onCancel()
                    }
                    .disabled(isCreating)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        Task { await createThread() }
                    } label: {
                        if isCreating {
                            ProgressView()
                                .controlSize(.small)
                        } else {
                            Text(L10n.tr("Create", zh: "创建"))
                                .fontWeight(.semibold)
                        }
                    }
                    .disabled(isCreating || connector == nil || deviceAccess == "read")
                }
            }
            .task(id: selectedProjectId) {
                await fetchDetailForSelectedProject()
            }
        }
    }

    @MainActor
    private func fetchDetailForSelectedProject() async {
        guard !selectedProjectId.isEmpty else {
            projectDetail = nil
            return
        }
        isLoadingDetail = true
        defer { isLoadingDetail = false }
        if let shellStore {
            projectDetail = await shellStore.loadProjectDetail(
                projectId: selectedProjectId,
                connector: connector
            )
        } else if let connector {
            projectDetail = try? await connector.fetchProjectDetail(projectId: selectedProjectId)
        }
    }

    @MainActor
    private func createThread() async {
        guard let connector, !isCreating else { return }
        isCreating = true
        errorMessage = nil
        defer { isCreating = false }

        let chosenModel = selectedModelDescriptor
        let resolvedBranch = selectedBranch.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedTitle = threadTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedPrompt = initialPrompt.trimmingCharacters(in: .whitespacesAndNewlines)

        do {
            let reply = try await connector.createThread(
                projectId: selectedProjectId.isEmpty ? nil : selectedProjectId,
                title: resolvedTitle.isEmpty ? nil : resolvedTitle,
                runtimeMode: selectedRuntimeMode,
                branch: resolvedBranch.isEmpty ? nil : resolvedBranch,
                worktreeMode: selectedWorktreeMode,
                providerInstanceId: chosenModel?.providerInstanceId,
                model: chosenModel?.model,
                reasoningEffort: selectedReasoningEffort.isEmpty ? nil : selectedReasoningEffort
            )

            let created = ThreadSummary(
                id: reply.threadId,
                projectId: reply.projectId ?? selectedProjectId,
                title: reply.title ?? (resolvedTitle.isEmpty ? L10n.tr("New thread", zh: "新会话") : resolvedTitle),
                preview: resolvedPrompt,
                isRunning: !resolvedPrompt.isEmpty,
                updatedAtMs: UInt64(max(0, Date().timeIntervalSince1970 * 1000.0)),
                runtimeMode: reply.runtimeMode ?? selectedRuntimeMode,
                model: chosenModel.map {
                    RelayModelSummary(
                        providerInstanceId: $0.providerInstanceId,
                        providerLabel: $0.providerLabel,
                        model: $0.model,
                        reasoningOptionId: $0.reasoningOptionId,
                        reasoningEffort: selectedReasoningEffort.isEmpty ? nil : selectedReasoningEffort
                    )
                },
                branch: resolvedBranch.isEmpty ? projectDetail?.currentBranch : resolvedBranch
            )

            if !resolvedPrompt.isEmpty {
                _ = try? await connector.sendMessage(
                    threadId: reply.threadId,
                    text: resolvedPrompt
                )
            }

            CoByteHaptics.success()
            onThreadCreated(created)
        } catch {
            errorMessage = LocalizedBannerMessage(prefix: "Could not create thread", zh: "无法创建会话", error: error)
            CoByteHaptics.rigidError()
        }
    }
}
