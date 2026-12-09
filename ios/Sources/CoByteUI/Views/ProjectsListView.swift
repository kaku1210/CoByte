import CoByteCore
import CoBytePluginUI
import Combine
import Foundation
import SwiftUI

public struct ProjectSummary: Identifiable, Hashable, Sendable {
    public let id: String
    public let title: String
    public let subtitle: String

    public init(id: String, title: String, subtitle: String = "") {
        self.id = id
        self.title = title
        self.subtitle = subtitle
    }

    public init(from item: RelayProjectItem) {
        self.init(id: item.id, title: item.title, subtitle: item.subtitle ?? "")
    }
}

public struct ProjectsListView: View {
    public let projects: [ProjectSummary]
    public let connector: RelayClientConnector?
    public let shellStore: CockpitShellStore?
    public let onShellSynced: (([ProjectSummary], [ThreadSummary]) -> Void)?
    public let onUnpair: (() -> Void)?
    public let onOpenWorkbench: ((CoByteWorkbenchTab, ProjectSummary, String?) -> Void)?
    public let onSelectProject: (ProjectSummary) -> Void

    @ObservedObject private var language = AppLanguageController.shared
    @State private var syncedProjects: [ProjectSummary] = []
    @State private var syncedThreads: [ThreadSummary] = []
    @State private var projectDetails: [String: RelayProjectDetailReply] = [:]
    @State private var expandedProjectIds: Set<String> = []
    @State private var loadingDetailIds: Set<String> = []
    @State private var lastShellSequence: UInt64 = 0
    @State private var isLoading = false
    @State private var errorMessage: LocalizedBannerMessage?
    @State private var shellRevision: UInt64 = 0

    public init(
        projects: [ProjectSummary] = [],
        connector: RelayClientConnector? = nil,
        shellStore: CockpitShellStore? = nil,
        onShellSynced: (([ProjectSummary], [ThreadSummary]) -> Void)? = nil,
        onUnpair: (() -> Void)? = nil,
        onOpenWorkbench: ((CoByteWorkbenchTab, ProjectSummary, String?) -> Void)? = nil,
        onSelectProject: @escaping (ProjectSummary) -> Void = { _ in }
    ) {
        self.projects = projects
        self.connector = connector
        self.shellStore = shellStore
        self.onShellSynced = onShellSynced
        self.onUnpair = onUnpair
        self.onOpenWorkbench = onOpenWorkbench
        self.onSelectProject = onSelectProject
    }

    private var displayedProjects: [ProjectSummary] {
        if let shellStore, !shellStore.projects.isEmpty {
            return shellStore.projects
        }
        return connector != nil && !syncedProjects.isEmpty ? syncedProjects : projects
    }

    private var taskKey: String {
        connector.map { String(describing: ObjectIdentifier($0)) } ?? "static"
    }

    public var body: some View {
        let _ = shellRevision
        List {
            if let errorMessage {
                Section {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(errorMessage.text(in: language.resolvedLocale))
                            .font(.footnote)
                            .foregroundStyle(.red)
                        Button(L10n.tr("Retry", zh: "重试")) {
                            Task { _ = await refreshShellSnapshot() }
                        }
                        .buttonStyle(.bordered)
                    }
                    .padding(.vertical, 4)
                }
            }

            if isLoading && displayedProjects.isEmpty {
                HStack(spacing: 10) {
                    ProgressView()
                    Text(L10n.tr("Loading projects...", zh: "正在加载项目…"))
                        .foregroundStyle(.secondary)
                }
                .padding(.vertical, 8)
            } else if displayedProjects.isEmpty {
                Text(L10n.tr("No projects available on the paired host.", zh: "已配对主机上暂无可用项目。"))
                    .foregroundStyle(.secondary)
                    .padding(.vertical, 8)
            } else {
                ForEach(displayedProjects) { project in
                    projectSection(project)
                }
            }
        }
        .navigationTitle(L10n.tr("Projects", zh: "项目"))
        .toolbar {
            if let onUnpair {
                ToolbarItem(placement: .automatic) {
                    Button(L10n.tr("Unpair", zh: "取消配对"), role: .destructive, action: onUnpair)
                }
            }
        }
        .refreshable {
            _ = await refreshShellSnapshot()
        }
        .onReceive(
            shellStore?.objectWillChange.eraseToAnyPublisher()
                ?? Empty<Void, Never>().eraseToAnyPublisher()
        ) { _ in
            shellRevision &+= 1
        }
        .task(id: taskKey) {
            if shellStore == nil {
                _ = await refreshShellSnapshot()
            }
        }
    }

    @ViewBuilder
    private func projectSection(_ project: ProjectSummary) -> some View {
        let isExpanded = expandedProjectIds.contains(project.id)
        let detail = shellStore?.projectDetailsById[project.id] ?? projectDetails[project.id]

        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 10) {
                Button {
                    CoByteHaptics.selection()
                    onSelectProject(project)
                } label: {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 6) {
                            Image(systemName: "folder.fill")
                                .foregroundStyle(Color.accentColor)
                            Text(project.title)
                                .font(.headline)
                                .foregroundStyle(.primary)
                            if let branch = detail?.currentBranch, !branch.isEmpty {
                                Text(branch)
                                    .font(.caption2.monospaced())
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(Capsule().fill(Color.accentColor.opacity(0.14)))
                                    .foregroundStyle(Color.accentColor)
                            }
                        }
                        if !project.subtitle.isEmpty {
                            Text(project.subtitle)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .buttonStyle(.plain)

                if connector != nil {
                    Button {
                        toggleProjectDetail(project)
                    } label: {
                        if loadingDetailIds.contains(project.id) {
                            ProgressView()
                                .controlSize(.small)
                        } else {
                            Image(systemName: isExpanded ? "chevron.up.circle" : "chevron.down.circle")
                                .foregroundStyle(.secondary)
                        }
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(
                        isExpanded
                            ? L10n.tr("Hide Project Details", zh: "收起项目详情")
                            : L10n.tr("Show Project Details", zh: "展开项目详情")
                    )
                }
            }

            if isExpanded, let detail {
                VStack(alignment: .leading, spacing: 8) {
                    if let worktrees = detail.worktrees, !worktrees.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(L10n.tr("Worktrees", zh: "工作树"))
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.secondary)
                            ForEach(worktrees) { wt in
                                HStack(spacing: 6) {
                                    Image(systemName: wt.isMain == true ? "house" : "arrow.triangle.branch")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                    Text(wt.branch ?? URL(fileURLWithPath: wt.path).lastPathComponent)
                                        .font(.caption.monospaced())
                                    Spacer()
                                    if onOpenWorkbench != nil {
                                        Button(L10n.tr("Diff", zh: "变更")) {
                                            onOpenWorkbench?(.gitDiff, project, wt.path)
                                        }
                                        .font(.caption2)
                                        .buttonStyle(.bordered)
                                        .controlSize(.mini)
                                    }
                                }
                            }
                        }
                    }

                    if let scripts = detail.scripts, !scripts.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(L10n.tr("Scripts", zh: "脚本"))
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.secondary)
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 6) {
                                    ForEach(scripts) { script in
                                        Button {
                                            CoByteHaptics.selection()
                                            onOpenWorkbench?(.terminal, project, detail.workspaceRoot)
                                        } label: {
                                            Label(script.name, systemImage: "terminal")
                                                .font(.caption2.weight(.medium))
                                                .padding(.horizontal, 8)
                                                .padding(.vertical, 4)
                                                .background(Capsule().fill(CoByteTheme.surfaceSecondary))
                                        }
                                        .buttonStyle(.plain)
                                    }
                                }
                            }
                        }
                    }
                }
                .padding(.top, 4)
                .padding(.leading, 4)
            }
        }
        .padding(.vertical, 4)
    }

    private func toggleProjectDetail(_ project: ProjectSummary) {
        if expandedProjectIds.contains(project.id) {
            expandedProjectIds.remove(project.id)
            return
        }
        expandedProjectIds.insert(project.id)
        CoByteHaptics.selection()
        Task { @MainActor in
            loadingDetailIds.insert(project.id)
            defer { loadingDetailIds.remove(project.id) }
            if let shellStore {
                _ = await shellStore.loadProjectDetail(projectId: project.id, connector: connector)
            } else if let connector,
                      let detail = try? await connector.fetchProjectDetail(projectId: project.id)
            {
                projectDetails[project.id] = detail
            }
        }
    }

    @MainActor
    @discardableResult
    private func refreshShellSnapshot() async -> Bool {
        guard let connector else { return false }
        isLoading = true
        defer { isLoading = false }
        do {
            let afterSeq: UInt64? = lastShellSequence > 0 ? lastShellSequence : nil
            let snapshot = try await connector.fetchShellSnapshot(afterSequence: afterSeq)
            lastShellSequence = max(lastShellSequence, snapshot.seq)
            if snapshot.unchanged != true {
                if let rawProjects = snapshot.projects {
                    syncedProjects = rawProjects.map(ProjectSummary.init(from:))
                }
                if let rawThreads = snapshot.threads {
                    syncedThreads = rawThreads.map(ThreadSummary.init(from:))
                }
                onShellSynced?(syncedProjects, syncedThreads)
            }
            errorMessage = nil
            return true
        } catch is CancellationError {
            return false
        } catch RelayClientConnectorError.cancelled {
            return false
        } catch {
            errorMessage = LocalizedBannerMessage(error: error)
            return false
        }
    }
}
