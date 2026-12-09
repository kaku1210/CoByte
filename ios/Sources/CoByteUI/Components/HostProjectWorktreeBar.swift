import CoByteCore
import Foundation
import SwiftUI

/// Compact 24pt live Connection & Context Strip displaying transport status (`LAN <ms>` / `Relay <ms>`),
/// active Host label, active Project, and current Git branch/worktree.
/// Tapping opens a 1-step `Host -> Project -> Branch/Worktree` quick switcher sheet.
public struct HostProjectWorktreeBar: View {
    @ObservedObject public var connectionManager: AppConnectionManager
    @ObservedObject public var shellStore: CockpitShellStore
    @ObservedObject private var language = AppLanguageController.shared
    public let activeThreadBranch: String?
    public let fallbackHostLabel: String?
    public let onContextSwitched: () -> Void

    @State private var isSwitcherPresented = false

    public init(
        connectionManager: AppConnectionManager,
        shellStore: CockpitShellStore,
        activeThreadBranch: String? = nil,
        fallbackHostLabel: String? = nil,
        onContextSwitched: @escaping () -> Void = {}
    ) {
        self.connectionManager = connectionManager
        self.shellStore = shellStore
        self.activeThreadBranch = activeThreadBranch
        self.fallbackHostLabel = fallbackHostLabel
        self.onContextSwitched = onContextSwitched
    }

    private var hostTitle: String {
        connectionManager.activeHost?.label
            ?? fallbackHostLabel
            ?? L10n.tr("CoByte Host", zh: "CoByte 主机")
    }

    private var projectTitle: String {
        shellStore.activeProject?.title ?? L10n.tr("All Projects", zh: "全部项目")
    }

    private var branchTitle: String? {
        if let activeThreadBranch, !activeThreadBranch.isEmpty {
            return activeThreadBranch
        }
        return shellStore.activeBranch(for: shellStore.activeProjectId)
    }

    public var body: some View {
        Button {
            CoByteHaptics.selection()
            isSwitcherPresented = true
        } label: {
            HStack(spacing: 6) {
                Circle()
                    .fill(CoByteTheme.connectionDotColor(for: connectionManager.status))
                    .frame(width: 7, height: 7)

                Text(connectionManager.transportStatusLabel)
                    .font(.caption2.monospacedDigit().weight(.semibold))
                    .foregroundStyle(CoByteTheme.connectionDotColor(for: connectionManager.status))

                Text("·")
                    .font(.caption2)
                    .foregroundStyle(.tertiary)

                Text(hostTitle)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.primary)
                    .lineLimit(1)

                Text("/")
                    .font(.caption2)
                    .foregroundStyle(.tertiary)

                Text(projectTitle)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)

                if let branchTitle, !branchTitle.isEmpty {
                    HStack(spacing: 2) {
                        Image(systemName: "arrow.triangle.branch")
                            .font(.system(size: 9))
                        Text(branchTitle)
                            .font(.caption2.monospaced())
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .background(Capsule().fill(Color.accentColor.opacity(0.14)))
                    .foregroundStyle(Color.accentColor)
                }

                Spacer(minLength: 4)

                Image(systemName: "chevron.down")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 14)
            .frame(height: 26)
            .frame(maxWidth: .infinity)
            .background(CoByteTheme.surfaceSecondary.opacity(0.9))
            .overlay(alignment: .bottom) {
                Divider()
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(L10n.tr("Switch Host, Project, or Branch", zh: "切换主机、项目或分支"))
        .sheet(isPresented: $isSwitcherPresented) {
            ContextQuickSwitcherSheet(
                connectionManager: connectionManager,
                shellStore: shellStore,
                onDismiss: {
                    isSwitcherPresented = false
                    onContextSwitched()
                }
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
    }
}

/// 1-step `Host -> Project -> Branch/Worktree` quick switcher sheet.
private struct ContextQuickSwitcherSheet: View {
    @ObservedObject var connectionManager: AppConnectionManager
    @ObservedObject var shellStore: CockpitShellStore
    @ObservedObject private var language = AppLanguageController.shared
    let onDismiss: () -> Void

    @State private var isSwitchingHostId: String?
    @State private var isCheckingOutBranch: String?
    @State private var statusError: LocalizedBannerMessage?

    var body: some View {
        NavigationStack {
            List {
                if let statusError {
                    Section {
                        Text(statusError.text(in: language.resolvedLocale))
                            .font(.caption)
                            .foregroundStyle(.red)
                    }
                }

                // Step 1: Host
                if !connectionManager.pairedHosts.isEmpty {
                    Section(L10n.tr("1. Active Host", zh: "1. 当前主机")) {
                        ForEach(connectionManager.pairedHosts) { host in
                            let isActive = connectionManager.activeHost?.hostId == host.hostId
                            Button {
                                guard !isActive else { return }
                                Task { await switchHost(host) }
                            } label: {
                                HStack(spacing: 8) {
                                    Circle()
                                        .fill(
                                            isActive
                                                ? CoByteTheme.connectionDotColor(for: connectionManager.status)
                                                : Color.secondary.opacity(0.3)
                                        )
                                        .frame(width: 8, height: 8)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(host.label)
                                            .font(.subheadline.weight(.medium))
                                            .foregroundStyle(.primary)
                                        Text(isActive ? connectionManager.transportStatusLabel : (host.relayURL.host ?? ""))
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                    }
                                    Spacer()
                                    if isSwitchingHostId == host.hostId {
                                        ProgressView().controlSize(.small)
                                    } else if isActive {
                                        Image(systemName: "checkmark")
                                            .foregroundStyle(Color.accentColor)
                                    }
                                }
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }

                // Step 2: Project
                Section(L10n.tr("2. Project Scope", zh: "2. 项目范围")) {
                    Button {
                        CoByteHaptics.selection()
                        shellStore.activeProjectId = nil
                        onDismiss()
                    } label: {
                        HStack {
                            Label(L10n.tr("All Projects", zh: "全部项目"), systemImage: "square.grid.2x2")
                                .foregroundStyle(.primary)
                            Spacer()
                            if shellStore.activeProjectId == nil {
                                Image(systemName: "checkmark")
                                    .foregroundStyle(Color.accentColor)
                            }
                        }
                    }
                    .buttonStyle(.plain)

                    ForEach(shellStore.projects) { project in
                        let isSelected = shellStore.activeProjectId == project.id
                        Button {
                            CoByteHaptics.selection()
                            shellStore.activeProjectId = project.id
                            Task {
                                _ = await shellStore.loadProjectDetail(
                                    projectId: project.id,
                                    connector: connectionManager.connector
                                )
                            }
                        } label: {
                            HStack {
                                Label(project.title, systemImage: "folder")
                                    .foregroundStyle(.primary)
                                Spacer()
                                if isSelected {
                                    Image(systemName: "checkmark")
                                        .foregroundStyle(Color.accentColor)
                                }
                            }
                        }
                        .buttonStyle(.plain)
                    }
                }

                // Step 3: Branch & Worktree (for active project)
                if let activeProjectId = shellStore.activeProjectId,
                   let detail = shellStore.projectDetailsById[activeProjectId]
                {
                    if let worktrees = detail.worktrees, !worktrees.isEmpty {
                        Section(L10n.tr("3. Worktrees", zh: "3. 工作树")) {
                            ForEach(worktrees) { wt in
                                let isSelected = shellStore.activeWorktreePath(for: activeProjectId) == wt.path
                                Button {
                                    CoByteHaptics.selection()
                                    shellStore.selectedWorktreeByProject[activeProjectId] = wt.path
                                    if let branch = wt.branch, !branch.isEmpty {
                                        shellStore.selectedBranchByProject[activeProjectId] = branch
                                    }
                                    onDismiss()
                                } label: {
                                    HStack {
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(wt.branch ?? URL(fileURLWithPath: wt.path).lastPathComponent)
                                                .font(.subheadline.monospaced())
                                                .foregroundStyle(.primary)
                                            Text(wt.path)
                                                .font(.caption2)
                                                .foregroundStyle(.secondary)
                                                .lineLimit(1)
                                        }
                                        Spacer()
                                        if isSelected {
                                            Image(systemName: "checkmark")
                                                .foregroundStyle(Color.accentColor)
                                        }
                                    }
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }

                    if let branches = detail.branches, !branches.isEmpty {
                        Section(L10n.tr("Git Branches", zh: "Git 分支")) {
                            ForEach(branches, id: \.self) { branch in
                                let isCurrent = shellStore.activeBranch(for: activeProjectId) == branch
                                Button {
                                    guard !isCurrent else { return }
                                    Task { await checkoutBranch(branch, projectId: activeProjectId) }
                                } label: {
                                    HStack {
                                        Label(branch, systemImage: "arrow.triangle.branch")
                                            .font(.subheadline.monospaced())
                                            .foregroundStyle(.primary)
                                        Spacer()
                                        if isCheckingOutBranch == branch {
                                            ProgressView().controlSize(.small)
                                        } else if isCurrent {
                                            Image(systemName: "checkmark")
                                                .foregroundStyle(Color.accentColor)
                                        }
                                    }
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                }
            }
            .navigationTitle(L10n.tr("Switch Context", zh: "切换上下文"))
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.tr("Done", zh: "完成")) { onDismiss() }
                }
            }
            .task(id: shellStore.activeProjectId) {
                if let activeProjectId = shellStore.activeProjectId {
                    _ = await shellStore.loadProjectDetail(
                        projectId: activeProjectId,
                        connector: connectionManager.connector
                    )
                }
            }
        }
    }

    @MainActor
    private func switchHost(_ host: VaultHostSummary) async {
        isSwitchingHostId = host.hostId
        statusError = nil
        defer { isSwitchingHostId = nil }
        do {
            try await connectionManager.switchHost(hostId: host.hostId)
            CoByteHaptics.success()
            onDismiss()
        } catch {
            statusError = LocalizedBannerMessage(prefix: "Failed to switch host", zh: "切换主机失败", error: error)
            CoByteHaptics.rigidError()
        }
    }

    @MainActor
    private func checkoutBranch(_ branch: String, projectId: String) async {
        guard let connector = connectionManager.connector else { return }
        isCheckingOutBranch = branch
        statusError = nil
        defer { isCheckingOutBranch = nil }
        do {
            _ = try await connector.gitOps(
                action: "checkout",
                projectId: projectId,
                worktreePath: shellStore.activeWorktreePath(for: projectId),
                branch: branch
            )
            shellStore.selectedBranchByProject[projectId] = branch
            _ = await shellStore.loadProjectDetail(projectId: projectId, connector: connector)
            CoByteHaptics.success()
            onDismiss()
        } catch {
            statusError = LocalizedBannerMessage(prefix: "Branch checkout failed", zh: "切换分支失败", error: error)
            CoByteHaptics.rigidError()
        }
    }
}
