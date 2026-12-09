import CoByteCore
import Foundation
import SwiftUI

/// Dedicated `Tasks` dock surface aggregating live running threads/subagents, threads awaiting
/// approval/question answers, and high-risk host control-plane approvals gated behind FaceID.
public struct TasksHubView: View {
    @ObservedObject public var connectionManager: AppConnectionManager
    @ObservedObject public var shellStore: CockpitShellStore
    @ObservedObject private var language = AppLanguageController.shared
    public let fallbackConnector: RelayClientConnector?
    public let onSelectThread: (ThreadSummary) -> Void
    public let onRefresh: () async -> Void

    @State private var resolvingIds: Set<String> = []
    @State private var errorMessage: LocalizedBannerMessage?

    public init(
        connectionManager: AppConnectionManager,
        shellStore: CockpitShellStore,
        fallbackConnector: RelayClientConnector? = nil,
        onSelectThread: @escaping (ThreadSummary) -> Void,
        onRefresh: @escaping () async -> Void
    ) {
        self.connectionManager = connectionManager
        self.shellStore = shellStore
        self.fallbackConnector = fallbackConnector
        self.onSelectThread = onSelectThread
        self.onRefresh = onRefresh
    }

    private var effectiveConnector: RelayClientConnector? {
        connectionManager.connector ?? fallbackConnector
    }

    private var attentionThreads: [ThreadSummary] {
        shellStore.threads.filter { !$0.archived && $0.pendingApprovalCount > 0 }
    }

    private var runningTopLevel: [ThreadSummary] {
        shellStore.runningThreads.filter { !$0.isChildThread }
    }

    private var runningSubagents: [ThreadSummary] {
        shellStore.runningThreads.filter(\.isChildThread)
    }

    public var body: some View {
        List {
            if let errorMessage {
                Section {
                    Text(errorMessage.text(in: language.resolvedLocale))
                        .font(.footnote)
                        .foregroundStyle(.red)
                }
            }

            if !shellStore.pendingHostApprovals.isEmpty {
                Section(L10n.tr("Control-Plane Approvals (\(shellStore.pendingHostApprovals.count))", zh: "控制面审批（\(shellStore.pendingHostApprovals.count)）")) {
                    ForEach(shellStore.pendingHostApprovals, id: \.requestId) { item in
                        hostApprovalRow(item)
                    }
                }
            }

            if !attentionThreads.isEmpty {
                Section(L10n.tr("Needs Your Input (\(attentionThreads.count))", zh: "等待处理（\(attentionThreads.count)）")) {
                    ForEach(attentionThreads) { thread in
                        taskThreadRow(thread, showStop: false)
                    }
                }
            }

            if !runningTopLevel.isEmpty {
                Section(L10n.tr("Running Threads (\(runningTopLevel.count))", zh: "运行中的对话（\(runningTopLevel.count)）")) {
                    ForEach(runningTopLevel) { thread in
                        taskThreadRow(thread, showStop: true)
                    }
                }
            }

            if !runningSubagents.isEmpty {
                Section(L10n.tr("Active Subagents (\(runningSubagents.count))", zh: "活跃子代理（\(runningSubagents.count)）")) {
                    ForEach(runningSubagents) { child in
                        taskThreadRow(child, showStop: true)
                    }
                }
            }

            if shellStore.pendingHostApprovals.isEmpty
                && attentionThreads.isEmpty
                && runningTopLevel.isEmpty
                && runningSubagents.isEmpty
            {
                Section {
                    VStack(spacing: 8) {
                        Image(systemName: "checkmark.seal")
                            .font(.largeTitle)
                            .foregroundStyle(.green)
                        Text(L10n.tr("All Clear", zh: "全部就绪"))
                            .font(.headline)
                        Text(L10n.tr("No agents are currently running or waiting for approval.", zh: "当前没有运行中或等待审批的智能体。"))
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 24)
                }
            }
        }
        .navigationTitle(L10n.tr("Tasks", zh: "任务"))
        .refreshable {
            await onRefresh()
        }
    }

    private func taskThreadRow(_ thread: ThreadSummary, showStop: Bool) -> some View {
        HStack(spacing: 10) {
            Button {
                CoByteHaptics.selection()
                onSelectThread(thread)
            } label: {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        if thread.isRunning {
                            Circle().fill(Color.green).frame(width: 8, height: 8)
                        }
                        Text(thread.title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        if thread.isChildThread {
                            Text(thread.childKindLabel)
                                .font(.caption2)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1)
                                .background(Capsule().fill(Color.accentColor.opacity(0.14)))
                                .foregroundStyle(Color.accentColor)
                        }
                    }
                    if !thread.preview.isEmpty {
                        Text(thread.preview)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(2)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .buttonStyle(.plain)

            if thread.pendingApprovalCount > 0 {
                Text("\(thread.pendingApprovalCount)")
                    .font(.caption2.weight(.bold).monospacedDigit())
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(Capsule().fill(Color.orange))
                    .foregroundStyle(.white)
            }

            if showStop, effectiveConnector != nil {
                Button(role: .destructive) {
                    Task { await stopThread(thread) }
                } label: {
                    Image(systemName: "stop.circle.fill")
                        .font(.title3)
                        .foregroundStyle(.red)
                }
                .buttonStyle(.plain)
                .disabled(resolvingIds.contains(thread.id))
                .accessibilityLabel(L10n.tr("Stop Thread", zh: "停止对话"))
            }
        }
        .padding(.vertical, 3)
    }

    private func hostApprovalRow(_ item: RelayHostApprovalItem) -> some View {
        let isBusy = resolvingIds.contains(item.requestId)
        let riskColor = CoByteTheme.riskColor(for: item.riskLevel)

        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(Self.localizedRiskLevel(item.riskLevel))
                    .font(.caption2.weight(.bold))
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Capsule().fill(riskColor.opacity(0.16)))
                    .foregroundStyle(riskColor)
                Text(item.pluginId)
                    .font(.caption2.monospaced())
                    .foregroundStyle(.secondary)
                Spacer()
                if let exp = item.expiresAtMs {
                    TimelineView(.periodic(from: .now, by: 1.0)) { ctx in
                        let nowMs = UInt64(max(0, ctx.date.timeIntervalSince1970 * 1000.0))
                        Text(CoByteDateFormatters.shared.countdownString(untilMs: exp, nowMs: nowMs))
                            .font(.caption2.monospacedDigit().weight(.semibold))
                            .foregroundStyle(.orange)
                    }
                }
            }

            Text(item.summary)
                .font(.subheadline.weight(.medium))

            HStack(spacing: 10) {
                Button(role: .destructive) {
                    Task { await respondHostApproval(item, approve: false) }
                } label: {
                    Text(L10n.tr("Reject", zh: "拒绝"))
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .disabled(isBusy)

                Button {
                    Task { await authenticateAndApproveHost(item) }
                } label: {
                    Label(L10n.tr("Approve", zh: "批准"), systemImage: "faceid")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .tint(riskColor)
                .disabled(isBusy)
            }
        }
        .padding(.vertical, 4)
    }

    @MainActor
    private func stopThread(_ thread: ThreadSummary) async {
        guard let connector = effectiveConnector else { return }
        resolvingIds.insert(thread.id)
        defer { resolvingIds.remove(thread.id) }
        do {
            _ = try await connector.stopThread(threadId: thread.id)
            CoByteHaptics.warning()
            await onRefresh()
        } catch {
            errorMessage = LocalizedBannerMessage(prefix: "Failed to stop thread", zh: "停止对话失败", error: error)
            CoByteHaptics.rigidError()
        }
    }

    @MainActor
    private func authenticateAndApproveHost(_ item: RelayHostApprovalItem) async {
        let outcome = await BiometricAuthGate.authenticate(
            reason: L10n.tr("Authorize control-plane action: \(item.summary)", zh: "授权控制面操作：\(item.summary)")
        )
        switch outcome {
        case .authenticated:
            await respondHostApproval(item, approve: true)
        case .cancelled:
            break
        case .failed(let reason):
            errorMessage = reason
            CoByteHaptics.rigidError()
        }
    }

    @MainActor
    private func respondHostApproval(_ item: RelayHostApprovalItem, approve: Bool) async {
        guard let connector = effectiveConnector else { return }
        resolvingIds.insert(item.requestId)
        defer { resolvingIds.remove(item.requestId) }
        do {
            _ = try await connector.respondToHostApproval(requestId: item.requestId, approve: approve)
            shellStore.removeHostApprovalLocally(requestId: item.requestId)
            CoByteHaptics.success()
            await onRefresh()
        } catch {
            errorMessage = LocalizedBannerMessage(prefix: "Host approval failed", zh: "主机审批失败", error: error)
            CoByteHaptics.rigidError()
        }
    }

    private static func localizedRiskLevel(_ raw: String) -> String {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "critical": return L10n.tr("CRITICAL", zh: "极高风险")
        case "high": return L10n.tr("HIGH", zh: "高风险")
        case "medium": return L10n.tr("MEDIUM", zh: "中风险")
        case "low": return L10n.tr("LOW", zh: "低风险")
        default: return raw.uppercased()
        }
    }
}
