import CoByteCore
import SwiftUI

/// Unified workbench host view mounting either the native interactive PTY terminal or the pre-warmed sandboxed WebCore surfaces.
public struct CoByteWorkbenchHostView: View {
    @ObservedObject private var connectionManager: AppConnectionManager
    @ObservedObject private var language = AppLanguageController.shared
    private let context: CoByteWorkbenchContext
    @Binding private var activeTab: CoByteWorkbenchTab
    @Binding private var detentLevel: CoByteSheetDetentLevel
    private let onInsertCitation: (CoByteWorkbenchCitation) -> Void
    private let onClose: () -> Void

    @StateObject private var terminalController = NativeTerminalSessionController()
    @StateObject private var webCoreCoordinator = WebCoreBridgeCoordinator()
    @StateObject private var quickLookCoordinator = NativeQuickLookCoordinator()

    public init(
        connectionManager: AppConnectionManager,
        context: CoByteWorkbenchContext,
        activeTab: Binding<CoByteWorkbenchTab>,
        detentLevel: Binding<CoByteSheetDetentLevel>,
        onInsertCitation: @escaping (CoByteWorkbenchCitation) -> Void = { _ in },
        onClose: @escaping () -> Void = {}
    ) {
        self.connectionManager = connectionManager
        self.context = context
        self._activeTab = activeTab
        self._detentLevel = detentLevel
        self.onInsertCitation = onInsertCitation
        self.onClose = onClose
    }

    private var visibleTabs: [CoByteWorkbenchTab] {
        CoByteWorkbenchTab.allCases.filter { tab in
            if tab == .htmlArtifact {
                return context.initialHtmlPayload != nil || activeTab == .htmlArtifact
            }
            return true
        }
    }

    private var shouldSuppressEdgeSwipeBack: Bool {
        activeTab.suppressesEdgeSwipeBack && detentLevel != .peek
    }

    public var body: some View {
        VStack(spacing: 0) {
            if detentLevel == .peek {
                if activeTab != .terminal {
                    compactPeekHeader
                }
            } else {
                fullWorkbenchHeader
                Divider()
                    .overlay(Color.primary.opacity(0.10))
            }

            ZStack {
                if activeTab == .terminal {
                    NativeTerminalWorkbenchView(
                        connectionManager: connectionManager,
                        controller: terminalController,
                        context: context,
                        detentLevel: $detentLevel,
                        onClose: handleClose
                    )
                } else if detentLevel == .peek {
                    nonTerminalPeekBody
                } else {
                    PrewarmedWebCoreSurfaceView(
                        engine: PrewarmedWebCoreEngine.shared,
                        connectionManager: connectionManager,
                        coordinator: webCoreCoordinator,
                        context: context,
                        activeTab: $activeTab,
                        detentLevel: $detentLevel,
                        onInsertCitation: onInsertCitation,
                        onQuickLook: { request in
                            Task {
                                await quickLookCoordinator.openPreview(
                                    request: request,
                                    context: context,
                                    connectionManager: connectionManager
                                )
                            }
                        },
                        onClose: handleClose
                    )
                }

                if quickLookCoordinator.isLoading {
                    quickLookLoadingOverlay
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)

            if let quickLookError = quickLookCoordinator.errorMessage {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(.orange)
                    Text(quickLookError.text(in: language.resolvedLocale))
                        .font(.caption)
                        .lineLimit(2)
                    Spacer()
                    Button(L10n.tr("Dismiss", zh: "关闭")) {
                        quickLookCoordinator.errorMessage = nil
                    }
                    .font(.caption.weight(.semibold))
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(.ultraThinMaterial)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .suppressEdgeSwipeBack(shouldSuppressEdgeSwipeBack)
        .sheet(item: $quickLookCoordinator.activeItem, onDismiss: {
            quickLookCoordinator.dismissAndCleanup()
        }) { item in
            NativeQuickLookSheetView(item: item) {
                quickLookCoordinator.dismissAndCleanup()
            }
        }
        .onAppear {
            PrewarmedWebCoreEngine.shared.prewarmIfNeeded()
        }
    }

    // MARK: - Workbench Chrome Headers

    private var fullWorkbenchHeader: some View {
        VStack(spacing: 6) {
            HStack(spacing: 8) {
                connectionStatusBadge

                if let branch = context.branch, !branch.isEmpty {
                    HStack(spacing: 4) {
                        Image(systemName: "arrow.triangle.branch")
                            .font(.system(size: 10, weight: .semibold))
                        Text(branch)
                            .font(.system(size: 11, weight: .medium, design: .monospaced))
                            .lineLimit(1)
                    }
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(Capsule().fill(Color.primary.opacity(0.06)))
                }

                Spacer(minLength: 4)

                Button {
                    withAnimation(.spring(response: 0.28, dampingFraction: 0.85)) {
                        detentLevel = nextDetentLevel(from: detentLevel)
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: detentToggleSymbol)
                            .font(.system(size: 11, weight: .semibold))
                        Text(detentLabel)
                            .font(.system(size: 11, weight: .semibold))
                    }
                    .foregroundStyle(.primary)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(Capsule().fill(Color.primary.opacity(0.08)))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.tr("Switch Workbench Detent Size", zh: "切换工作台展开尺寸"))

                Button(action: handleClose) {
                    Image(systemName: "xmark")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(.secondary)
                        .frame(width: 28, height: 28)
                        .background(Circle().fill(Color.primary.opacity(0.08)))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.tr("Close Workbench", zh: "关闭工作台"))
            }
            .padding(.horizontal, 12)
            .padding(.top, 8)

            ScrollViewReader { proxy in
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(visibleTabs) { tab in
                            let isSelected = (tab == activeTab)
                            Button {
                                activeTab = tab
                            } label: {
                                HStack(spacing: 5) {
                                    Image(systemName: tab.systemImage)
                                        .font(.system(size: 11, weight: .semibold))
                                    Text(tab.title)
                                        .font(.system(size: 12, weight: isSelected ? .semibold : .medium))
                                        .lineLimit(1)
                                }
                                .foregroundStyle(isSelected ? Color.white : Color.primary.opacity(0.82))
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(
                                    Capsule()
                                        .fill(isSelected ? Color.accentColor : Color.primary.opacity(0.07))
                                )
                            }
                            .buttonStyle(.plain)
                            .id(tab)
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.bottom, 8)
                }
                .onChange(of: activeTab) { _, nextTab in
                    withAnimation(.easeOut(duration: 0.2)) {
                        proxy.scrollTo(nextTab, anchor: .center)
                    }
                }
            }
        }
        .background(.bar)
    }

    private var compactPeekHeader: some View {
        HStack(spacing: 8) {
            Image(systemName: activeTab.systemImage)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(Color.accentColor)

            Text(activeTab.title)
                .font(.system(size: 13, weight: .semibold))
                .lineLimit(1)

            connectionStatusBadge

            Spacer(minLength: 4)

            Button {
                withAnimation(.spring(response: 0.28, dampingFraction: 0.85)) {
                    detentLevel = .half
                }
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "arrow.up.left.and.arrow.down.right")
                        .font(.system(size: 10, weight: .bold))
                    Text(L10n.tr("Expand", zh: "展开"))
                        .font(.system(size: 11, weight: .semibold))
                }
                .foregroundStyle(.white)
                .padding(.horizontal, 9)
                .padding(.vertical, 4)
                .background(Capsule().fill(Color.accentColor))
            }
            .buttonStyle(.plain)

            Button(action: handleClose) {
                Image(systemName: "xmark")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .frame(width: 24, height: 24)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L10n.tr("Close Workbench", zh: "关闭工作台"))
        }
        .padding(.horizontal, 12)
        .padding(.top, 10)
        .padding(.bottom, 4)
    }

    private var nonTerminalPeekBody: some View {
        HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 3) {
                Text(peekSummaryPrimaryText)
                    .font(.system(size: 12, weight: .medium, design: .monospaced))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Text(peekSummarySecondaryText)
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer(minLength: 8)
            Button {
                activeTab = .terminal
            } label: {
                Label(L10n.tr("Terminal", zh: "终端"), systemImage: "terminal")
                    .font(.system(size: 11, weight: .medium))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(Capsule().fill(Color.primary.opacity(0.08)))
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 12)
        .padding(.bottom, 10)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .center)
        .contentShape(Rectangle())
        .onTapGesture {
            withAnimation(.spring(response: 0.28, dampingFraction: 0.85)) {
                detentLevel = .half
            }
        }
    }

    private var connectionStatusBadge: some View {
        HStack(spacing: 5) {
            Circle()
                .fill(connectionStatusColor)
                .frame(width: 7, height: 7)
            Text(connectionManager.status.shortLabel)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(.secondary)
                .lineLimit(1)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(Capsule().fill(Color.primary.opacity(0.06)))
    }

    private var quickLookLoadingOverlay: some View {
        HStack(spacing: 8) {
            ProgressView()
                .controlSize(.small)
            Text(L10n.tr("Preparing Quick Look...", zh: "正在准备快速查看…"))
                .font(.caption.weight(.medium))
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(.ultraThinMaterial, in: Capsule())
        .shadow(color: .black.opacity(0.2), radius: 8, y: 2)
    }

    // MARK: - Helpers

    private var connectionStatusColor: Color {
        switch connectionManager.status {
        case .onlineLan:
            return .green
        case .onlineRelay:
            return .blue
        case .reconnecting:
            return .orange
        case .offlineCached, .backgroundPaused:
            return .gray
        }
    }

    private var detentToggleSymbol: String {
        switch detentLevel {
        case .peek:
            return "rectangle.bottomhalf.filled"
        case .half:
            return "arrow.up.left.and.arrow.down.right"
        case .large:
            return "arrow.down.right.and.arrow.up.left"
        }
    }

    private var detentLabel: String {
        switch detentLevel {
        case .peek:
            return L10n.tr("Peek", zh: "精简")
        case .half:
            return L10n.tr("Full", zh: "全屏")
        case .large:
            return L10n.tr("Peek", zh: "精简")
        }
    }

    private func nextDetentLevel(from current: CoByteSheetDetentLevel) -> CoByteSheetDetentLevel {
        switch current {
        case .peek:
            return .half
        case .half:
            return .large
        case .large:
            return .peek
        }
    }

    private var peekSummaryPrimaryText: String {
        if let filePath = context.initialFilePath, !filePath.isEmpty {
            return filePath
        }
        if let branch = context.branch, !branch.isEmpty {
            return "\(context.projectTitle ?? L10n.tr("Workspace", zh: "工作区")) · \(branch)"
        }
        return context.projectTitle ?? context.worktreePath ?? activeTab.title
    }

    private var peekSummarySecondaryText: String {
        L10n.tr("Tap to expand \(activeTab.title)", zh: "轻点展开\(activeTab.title)")
    }

    private func handleClose() {
        onClose()
    }
}
