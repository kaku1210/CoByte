import CoByteCore
import Foundation
import SwiftUI

/// Dedicated `Tasks` dock surface aggregating live running threads/subagents, threads awaiting
/// approval/question answers, and high-risk host control-plane approvals gated behind FaceID.
public struct TasksHubView: View {
    @ObservedObject public var connectionManager: AppConnectionManager
    @ObservedObject public var shellStore: CockpitShellStore
    public let fallbackConnector: RelayClientConnector?
    public let onSelectThread: (ThreadSummary) -> Void
    public let onRefresh: () async -> Void

    @State private var resolvingIds: Set<String> = []
    @State private var errorMessage: String?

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
                    Text(errorMessage)
                        .font(.footnote)
                        .foregroundStyle(.red)
                }
            }

            if !shellStore.pendingHostApprovals.isEmpty {
                Section("Control-Plane Approvals (\(shellStore.pendingHostApprovals.count))") {
                    ForEach(shellStore.pendingHostApprovals, id: \.requestId) { item in
                        hostApprovalRow(item)
                    }
                }
            }

            if !attentionThreads.isEmpty {
                Section("Needs Your Input (\(attentionThreads.count))") {
                    ForEach(attentionThreads) { thread in
                        taskThreadRow(thread, showStop: false)
                    }
                }
            }

            if !runningTopLevel.isEmpty {
                Section("Running Threads (\(runningTopLevel.count))") {
                    ForEach(runningTopLevel) { thread in
                        taskThreadRow(thread, showStop: true)
                    }
                }
            }

            if !runningSubagents.isEmpty {
                Section("Active Subagents (\(runningSubagents.count))") {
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
                        Text("All Clear")
                            .font(.headline)
                        Text("No agents are currently running or waiting for approval.")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 24)
                }
            }
        }
        .navigationTitle("Tasks")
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
            }
        }
        .padding(.vertical, 3)
    }

    private func hostApprovalRow(_ item: RelayHostApprovalItem) -> some View {
        let isBusy = resolvingIds.contains(item.requestId)
        let riskColor = CoByteTheme.riskColor(for: item.riskLevel)

        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(item.riskLevel.uppercased())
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
                    Text("Reject")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .disabled(isBusy)

                Button {
                    Task { await authenticateAndApproveHost(item) }
                } label: {
                    Label("Approve", systemImage: "faceid")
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
            errorMessage = "Failed to stop thread: \(error.localizedDescription)"
            CoByteHaptics.rigidError()
        }
    }

    @MainActor
    private func authenticateAndApproveHost(_ item: RelayHostApprovalItem) async {
        let outcome = await BiometricAuthGate.authenticate(
            reason: "Authorize control-plane action: \(item.summary)"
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
            errorMessage = "Host approval failed: \(error.localizedDescription)"
            CoByteHaptics.rigidError()
        }
    }
}
