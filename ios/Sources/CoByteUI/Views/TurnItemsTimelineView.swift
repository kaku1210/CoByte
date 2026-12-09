import CoByteCore
import CoBytePluginUI
import Foundation
import SwiftUI

/// Grouped representation of structured `RelayTurnItem` entries so consecutive read-only
/// tool calls collapse into a compact, expandable single line.
public enum TimelineTurnEntry: Identifiable, Equatable, Sendable {
    case readOnlyBatch(id: String, items: [RelayTurnItem])
    case single(RelayTurnItem)

    public var id: String {
        switch self {
        case .readOnlyBatch(let id, _):
            return id
        case .single(let item):
            return item.id
        }
    }
}

public enum TurnItemGrouping {
    private static let readOnlyToolMarkers: [String] = [
        "read", "search", "grep", "glob", "list", "find", "view",
        "inspect", "fetch", "stat", "ls", "cat", "git_status", "git_log",
    ]

    public static func isReadOnlyToolCall(_ item: RelayTurnItem) -> Bool {
        guard item.kind == "tool_call" else { return false }
        if item.diffPreview != nil && !(item.diffPreview ?? "").isEmpty {
            return false
        }
        let probe = "\(item.toolName ?? "") \(item.title)".lowercased()
        if probe.contains("write") || probe.contains("edit") || probe.contains("delete")
            || probe.contains("run") || probe.contains("exec") || probe.contains("shell")
            || probe.contains("bash") || probe.contains("command") || probe.contains("patch")
        {
            return false
        }
        return readOnlyToolMarkers.contains(where: { probe.contains($0) })
    }

    public static func isCommandToolCall(_ item: RelayTurnItem) -> Bool {
        guard item.kind == "tool_call" else { return false }
        let probe = "\(item.toolName ?? "") \(item.title)".lowercased()
        return probe.contains("command") || probe.contains("shell") || probe.contains("bash")
            || probe.contains("terminal") || probe.contains("exec") || probe.contains("run_")
    }

    public static func group(_ items: [RelayTurnItem]) -> [TimelineTurnEntry] {
        var result: [TimelineTurnEntry] = []
        var pendingReads: [RelayTurnItem] = []

        func flushPendingReads() {
            guard !pendingReads.isEmpty else { return }
            if pendingReads.count == 1 {
                result.append(.single(pendingReads[0]))
            } else {
                let batchId = "ro-batch-\(pendingReads.first?.id ?? UUID().uuidString)-\(pendingReads.count)"
                result.append(.readOnlyBatch(id: batchId, items: pendingReads))
            }
            pendingReads.removeAll(keepingCapacity: true)
        }

        for item in items {
            if isReadOnlyToolCall(item) {
                pendingReads.append(item)
            } else {
                flushPendingReads()
                result.append(.single(item))
            }
        }
        flushPendingReads()
        return result
    }

    public static func batchSummaryLabel(for items: [RelayTurnItem]) -> String {
        var readCount = 0
        var searchCount = 0
        var otherCount = 0
        var totalMs = 0

        for item in items {
            totalMs += item.durationMs ?? 0
            let probe = "\(item.toolName ?? "") \(item.title)".lowercased()
            if probe.contains("search") || probe.contains("grep") || probe.contains("find") || probe.contains("glob") {
                searchCount += 1
            } else if probe.contains("read") || probe.contains("view") || probe.contains("cat") || probe.contains("list") {
                readCount += 1
            } else {
                otherCount += 1
            }
        }

        var parts: [String] = []
        if readCount > 0 {
            parts.append(L10n.tr("Read \(readCount) \(readCount == 1 ? "file" : "files")", zh: "已读取 \(readCount) 个文件"))
        }
        if searchCount > 0 {
            parts.append(L10n.tr("Searched \(searchCount) \(searchCount == 1 ? "query" : "queries")", zh: "已搜索 \(searchCount) 次"))
        }
        if otherCount > 0 {
            parts.append(L10n.tr("Inspected \(otherCount)", zh: "已检查 \(otherCount) 项"))
        }
        if totalMs > 0 {
            let seconds = Double(totalMs) / 1000.0
            parts.append(seconds >= 1.0 ? String(format: "%.1fs", seconds) : "\(totalMs)ms")
        }
        return parts.joined(separator: " · ")
    }
}

/// Full-width transparent agent execution timeline rendering grouped read-only batches,
/// file edits, shell commands, reasoning blocks, task checklists, checkpoints, and HTML artifacts.
public struct TurnItemsTimelineView: View {
    @ObservedObject private var language = AppLanguageController.shared

    public let items: [RelayTurnItem]
    public let onOpenGitDiff: (String?) -> Void
    public let onOpenTerminal: () -> Void
    public let onOpenHtmlArtifact: (String) -> Void
    public let onRollbackCheckpoint: (RelayTurnItem) -> Void
    public let onQuoteText: (String) -> Void

    @State private var expandedIds: Set<String> = []

    public init(
        items: [RelayTurnItem],
        onOpenGitDiff: @escaping (String?) -> Void = { _ in },
        onOpenTerminal: @escaping () -> Void = {},
        onOpenHtmlArtifact: @escaping (String) -> Void = { _ in },
        onRollbackCheckpoint: @escaping (RelayTurnItem) -> Void = { _ in },
        onQuoteText: @escaping (String) -> Void = { _ in }
    ) {
        self.items = items
        self.onOpenGitDiff = onOpenGitDiff
        self.onOpenTerminal = onOpenTerminal
        self.onOpenHtmlArtifact = onOpenHtmlArtifact
        self.onRollbackCheckpoint = onRollbackCheckpoint
        self.onQuoteText = onQuoteText
    }

    public var body: some View {
        let grouped = TurnItemGrouping.group(items)
        VStack(alignment: .leading, spacing: 8) {
            ForEach(grouped) { entry in
                switch entry {
                case .readOnlyBatch(let id, let batch):
                    readOnlyBatchView(id: id, batch: batch)
                case .single(let item):
                    singleItemView(item)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func toggleExpanded(_ id: String) {
        CoByteHaptics.selection()
        withAnimation(.easeInOut(duration: 0.16)) {
            if expandedIds.contains(id) {
                expandedIds.remove(id)
            } else {
                expandedIds.insert(id)
            }
        }
    }

    // MARK: - Grouped Read-Only Batch

    private func readOnlyBatchView(id: String, batch: [RelayTurnItem]) -> some View {
        let isExpanded = expandedIds.contains(id)
        return VStack(alignment: .leading, spacing: 6) {
            Button {
                toggleExpanded(id)
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "doc.text.magnifyingglass")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Text(TurnItemGrouping.batchSummaryLabel(for: batch))
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                    Spacer()
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.tertiary)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(CoByteTheme.surfaceSecondary.opacity(0.7), in: RoundedRectangle(cornerRadius: 8))
            }
            .buttonStyle(.plain)

            if isExpanded {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(batch) { item in
                        compactToolRow(item)
                    }
                }
                .padding(.leading, 10)
            }
        }
    }

    private func compactToolRow(_ item: RelayTurnItem) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                statusDot(for: item.status)
                Text(item.title)
                    .font(.caption.weight(.medium))
                    .lineLimit(1)
                if let filePath = item.filePath, !filePath.isEmpty {
                    Text(filePath)
                        .font(.caption2.monospaced())
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer()
                if let duration = item.durationMs, duration > 0 {
                    Text("\(duration)ms")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(.tertiary)
                }
            }
            if let summary = item.summary, !summary.isEmpty {
                Text(summary)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
        }
        .padding(.vertical, 3)
    }

    // MARK: - Single Turn Item Views

    @ViewBuilder
    private func singleItemView(_ item: RelayTurnItem) -> some View {
        switch item.kind {
        case "reasoning":
            reasoningRow(item)
        case "task_list":
            taskListRow(item)
        case "checkpoint":
            checkpointRow(item)
        case "html_render":
            htmlArtifactCard(item)
        case "system":
            systemNoticeRow(item)
        default:
            toolCallCard(item)
        }
    }

    private func reasoningRow(_ item: RelayTurnItem) -> some View {
        let isExpanded = expandedIds.contains(item.id)
        return VStack(alignment: .leading, spacing: 6) {
            Button {
                toggleExpanded(item.id)
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "brain.head.profile")
                        .font(.caption)
                        .foregroundStyle(.purple)
                    Text(item.title.isEmpty ? L10n.tr("Reasoning", zh: "推理过程") : item.title)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.secondary)
                    if let duration = item.durationMs, duration > 0 {
                        Text(String(format: "%.1fs", Double(duration) / 1000.0))
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(.tertiary)
                    }
                    Spacer()
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.caption2)
                        .foregroundStyle(.tertiary)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(Color.purple.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
            }
            .buttonStyle(.plain)

            if isExpanded, let bodyText = item.detail ?? item.summary, !bodyText.isEmpty {
                Text(bodyText)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(CoByteTheme.surfaceSecondary.opacity(0.6), in: RoundedRectangle(cornerRadius: 8))
                    .textSelection(.enabled)
            }
        }
    }

    private func taskListRow(_ item: RelayTurnItem) -> some View {
        let steps = item.steps ?? []
        let completed = steps.filter { $0.status == "completed" || $0.status == "done" }.count
        let isExpanded = expandedIds.contains(item.id) || steps.count <= 4

        return VStack(alignment: .leading, spacing: 6) {
            Button {
                toggleExpanded(item.id)
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "checklist")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Color.accentColor)
                    Text(item.title.isEmpty ? L10n.tr("Plan Progress", zh: "计划进度") : item.title)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.primary)
                    Spacer()
                    if !steps.isEmpty {
                        Text("\(completed)/\(steps.count)")
                            .font(.caption2.weight(.bold).monospacedDigit())
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(Capsule().fill(Color.accentColor.opacity(0.14)))
                            .foregroundStyle(Color.accentColor)
                    }
                }
            }
            .buttonStyle(.plain)

            if isExpanded && !steps.isEmpty {
                VStack(alignment: .leading, spacing: 5) {
                    ForEach(steps) { step in
                        HStack(alignment: .top, spacing: 7) {
                            Image(systemName: taskStepIcon(for: step.status))
                                .font(.caption)
                                .foregroundStyle(taskStepColor(for: step.status))
                            Text(step.text)
                                .font(.caption)
                                .foregroundStyle(step.status == "completed" || step.status == "done" ? .secondary : .primary)
                                .strikethrough(step.status == "completed" || step.status == "done")
                        }
                    }
                }
                .padding(.top, 2)
            }
        }
        .padding(10)
        .background(CoByteTheme.surfaceSecondary, in: RoundedRectangle(cornerRadius: 10))
    }

    private func checkpointRow(_ item: RelayTurnItem) -> some View {
        ContextualSwipeRow(
            actionTitle: L10n.tr("Rollback", zh: "回滚"),
            actionIcon: "arrow.uturn.backward.circle.fill",
            actionTint: .orange,
            onAction: {
                CoByteHaptics.warning()
                onRollbackCheckpoint(item)
            }
        ) {
            HStack(spacing: 8) {
                Image(systemName: "flag.checkered")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.teal)
                VStack(alignment: .leading, spacing: 2) {
                    Text(item.title.isEmpty ? L10n.tr("Checkpoint", zh: "检查点") : item.title)
                        .font(.caption.weight(.semibold))
                    if let summary = item.summary, !summary.isEmpty {
                        Text(summary)
                            .font(.caption2.monospaced())
                            .foregroundStyle(.secondary)
                    }
                }
                Spacer()
                Button(L10n.tr("Rollback", zh: "回滚")) {
                    CoByteHaptics.warning()
                    onRollbackCheckpoint(item)
                }
                .font(.caption2.weight(.semibold))
                .buttonStyle(.bordered)
                .controlSize(.mini)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(Color.teal.opacity(0.1), in: RoundedRectangle(cornerRadius: 10))
        }
    }

    private func htmlArtifactCard(_ item: RelayTurnItem) -> some View {
        Button {
            if let html = item.html, !html.isEmpty {
                CoByteHaptics.detentSnap()
                onOpenHtmlArtifact(html)
            }
        } label: {
            HStack(spacing: 10) {
                Image(systemName: "doc.richtext.fill")
                    .font(.title3)
                    .foregroundStyle(Color.accentColor)
                VStack(alignment: .leading, spacing: 2) {
                    Text(item.title.isEmpty ? L10n.tr("Interactive HTML Artifact", zh: "交互式 HTML 产物") : item.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.primary)
                    Text(item.summary ?? L10n.tr("Tap to open in Workbench Preview", zh: "点击在工作台预览中打开"))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer()
                Image(systemName: "arrow.up.right.square")
                    .font(.subheadline)
                    .foregroundStyle(Color.accentColor)
            }
            .padding(12)
            .background(CoByteTheme.surfaceSecondary, in: RoundedRectangle(cornerRadius: 12))
            .overlay(
                RoundedRectangle(cornerRadius: 12)
                    .strokeBorder(Color.accentColor.opacity(0.3), lineWidth: 1)
            )
        }
        .buttonStyle(.plain)
    }

    private func systemNoticeRow(_ item: RelayTurnItem) -> some View {
        HStack(spacing: 6) {
            Image(systemName: "info.circle")
                .font(.caption2)
                .foregroundStyle(.secondary)
            Text(item.summary ?? item.title)
                .font(.caption)
                .foregroundStyle(.secondary)
            Spacer()
        }
        .padding(.vertical, 2)
    }

    private func toolCallCard(_ item: RelayTurnItem) -> some View {
        let isCommand = TurnItemGrouping.isCommandToolCall(item)
        let hasFile = (item.filePath?.isEmpty == false)
        let isExpanded = expandedIds.contains(item.id)

        let swipeTitle = hasFile
            ? L10n.tr("Diff", zh: "差异")
            : (isCommand ? L10n.tr("Terminal", zh: "终端") : L10n.tr("Quote", zh: "引用"))
        let swipeIcon = hasFile ? "arrow.triangle.branch" : (isCommand ? "terminal" : "quote.bubble")
        let swipeTint: Color = hasFile ? .blue : (isCommand ? .green : .accentColor)

        return ContextualSwipeRow(
            actionTitle: swipeTitle,
            actionIcon: swipeIcon,
            actionTint: swipeTint,
            onAction: {
                CoByteHaptics.detentSnap()
                if hasFile {
                    onOpenGitDiff(item.filePath)
                } else if isCommand {
                    onOpenTerminal()
                } else {
                    onQuoteText(item.summary ?? item.title)
                }
            }
        ) {
            VStack(alignment: .leading, spacing: 6) {
                Button {
                    toggleExpanded(item.id)
                } label: {
                    HStack(spacing: 7) {
                        statusDot(for: item.status)
                        Image(systemName: isCommand ? "terminal" : (hasFile ? "doc.badge.gearshape" : "wrench.and.screwdriver"))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        Text(item.title)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        Spacer()
                        if let duration = item.durationMs, duration > 0 {
                            Text(duration >= 1000 ? String(format: "%.1fs", Double(duration) / 1000.0) : "\(duration)ms")
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(.tertiary)
                        }
                        Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                            .font(.caption2)
                            .foregroundStyle(.tertiary)
                    }
                }
                .buttonStyle(.plain)

                if let filePath = item.filePath, !filePath.isEmpty {
                    HStack(spacing: 6) {
                        Text(filePath)
                            .font(.caption2.monospaced())
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                        Spacer()
                        Button(L10n.tr("Diff", zh: "差异")) {
                            CoByteHaptics.selection()
                            onOpenGitDiff(filePath)
                        }
                        .font(.caption2.weight(.semibold))
                        .buttonStyle(.plain)
                        .foregroundStyle(Color.accentColor)
                    }
                }

                if let summary = item.summary, !summary.isEmpty {
                    Text(summary)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(isExpanded ? nil : 2)
                }

                if isExpanded {
                    if let diff = item.diffPreview, !diff.isEmpty {
                        ScrollView(.horizontal, showsIndicators: true) {
                            Text(diff)
                                .font(.system(size: 11, design: .monospaced))
                                .padding(8)
                                .textSelection(.enabled)
                        }
                        .background(CoByteTheme.codeSurface, in: RoundedRectangle(cornerRadius: 6))
                    } else if let detail = item.detail, !detail.isEmpty {
                        ScrollView(.horizontal, showsIndicators: true) {
                            Text(detail)
                                .font(.system(size: 11, design: .monospaced))
                                .padding(8)
                                .textSelection(.enabled)
                        }
                        .background(CoByteTheme.codeSurface, in: RoundedRectangle(cornerRadius: 6))
                    }
                }
            }
            .padding(10)
            .background(CoByteTheme.surfaceSecondary, in: RoundedRectangle(cornerRadius: 10))
        }
    }

    private func statusDot(for status: String?) -> some View {
        let color: Color
        switch status?.lowercased() {
        case "running", "in_progress":
            color = .blue
        case "failed", "error":
            color = .red
        case "completed", "done", "succeeded":
            color = .green
        default:
            color = .secondary
        }
        return Circle()
            .fill(color)
            .frame(width: 6, height: 6)
    }

    private func taskStepIcon(for status: String) -> String {
        switch status.lowercased() {
        case "completed", "done":
            return "checkmark.circle.fill"
        case "running", "in_progress":
            return "clock.arrow.circlepath"
        case "failed":
            return "xmark.circle.fill"
        default:
            return "circle"
        }
    }

    private func taskStepColor(for status: String) -> Color {
        switch status.lowercased() {
        case "completed", "done":
            return .green
        case "running", "in_progress":
            return .blue
        case "failed":
            return .red
        default:
            return .secondary
        }
    }
}

/// Non-blocking contextual left-swipe row safe inside `ScrollView` + `LazyVStack`.
/// Only engages on decisive horizontal swipes (`|dx| > |dy| * 1.6`) so vertical scrolling stays 120Hz.
public struct ContextualSwipeRow<Content: View>: View {
    public let actionTitle: String
    public let actionIcon: String
    public let actionTint: Color
    public let onAction: () -> Void
    @ViewBuilder public let content: () -> Content

    @State private var offsetX: CGFloat = 0
    @State private var didTriggerHaptic = false

    private let triggerThreshold: CGFloat = 68

    public init(
        actionTitle: String,
        actionIcon: String,
        actionTint: Color,
        onAction: @escaping () -> Void,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.actionTitle = actionTitle
        self.actionIcon = actionIcon
        self.actionTint = actionTint
        self.onAction = onAction
        self.content = content
    }

    public var body: some View {
        ZStack(alignment: .trailing) {
            if offsetX < -10 {
                HStack(spacing: 4) {
                    Image(systemName: actionIcon)
                    Text(actionTitle)
                        .font(.caption.weight(.semibold))
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(Capsule().fill(actionTint))
                .foregroundStyle(.white)
                .opacity(min(1.0, Double(-offsetX / triggerThreshold)))
                .padding(.trailing, 4)
            }

            content()
                .offset(x: offsetX)
        }
        .simultaneousGesture(
            DragGesture(minimumDistance: 24, coordinateSpace: .local)
                .onChanged { value in
                    let dx = value.translation.width
                    let dy = value.translation.height
                    guard dx < -12, abs(dx) > abs(dy) * 1.6 else { return }
                    let clamped = max(-96, dx)
                    offsetX = clamped
                    if clamped <= -triggerThreshold, !didTriggerHaptic {
                        didTriggerHaptic = true
                        CoByteHaptics.selection()
                    }
                }
                .onEnded { value in
                    let shouldFire = offsetX <= -triggerThreshold
                    withAnimation(.spring(response: 0.24, dampingFraction: 0.8)) {
                        offsetX = 0
                    }
                    didTriggerHaptic = false
                    if shouldFire {
                        onAction()
                    }
                }
        )
        .contextMenu {
            Button {
                onAction()
            } label: {
                Label(actionTitle, systemImage: actionIcon)
            }
        }
    }
}
