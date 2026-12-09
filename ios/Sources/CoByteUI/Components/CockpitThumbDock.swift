import CoByteCore
import Foundation
import SwiftUI

/// Primary navigation slots for the L2 Single-Handed Bottom Thumb Dock and iPad Sidebar.
public enum CockpitTab: String, CaseIterable, Hashable, Sendable, Identifiable {
    case threads
    case tasks
    case workbench
    case hosts
    case settings

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .threads: return L10n.tr("Threads", zh: "对话")
        case .tasks: return L10n.tr("Tasks", zh: "任务")
        case .workbench: return L10n.tr("Workbench", zh: "工作台")
        case .hosts: return L10n.tr("Hosts", zh: "主机")
        case .settings: return L10n.tr("Settings", zh: "设置")
        }
    }

    public var systemImage: String {
        switch self {
        case .threads: return "bubble.left.and.bubble.right"
        case .tasks: return "checklist"
        case .workbench: return "wrench.and.screwdriver"
        case .hosts: return "desktopcomputer"
        case .settings: return "gearshape"
        }
    }
}

/// L2 Ergonomic 62pt Bottom Thumb Dock for compact iPhone width.
/// Tapping `Workbench` pops the L3 Persistent Sheet Detent without losing tab context.
public struct CockpitThumbDock: View {
    @ObservedObject private var language = AppLanguageController.shared
    @Binding public var activeTab: CockpitTab
    public let tasksBadgeCount: Int
    public let connectionStatus: AppConnectionStatus
    public let isWorkbenchPresented: Bool
    public let onToggleWorkbench: () -> Void

    public init(
        activeTab: Binding<CockpitTab>,
        tasksBadgeCount: Int,
        connectionStatus: AppConnectionStatus,
        isWorkbenchPresented: Bool,
        onToggleWorkbench: @escaping () -> Void
    ) {
        self._activeTab = activeTab
        self.tasksBadgeCount = tasksBadgeCount
        self.connectionStatus = connectionStatus
        self.isWorkbenchPresented = isWorkbenchPresented
        self.onToggleWorkbench = onToggleWorkbench
    }

    public var body: some View {
        HStack(spacing: 0) {
            ForEach(CockpitTab.allCases) { tab in
                dockButton(for: tab)
            }
        }
        .frame(height: 62)
        .frame(maxWidth: .infinity)
        .background(CoByteTheme.surfacePrimary)
        .overlay(alignment: .top) {
            Divider()
        }
    }

    private func dockButton(for tab: CockpitTab) -> some View {
        let isSelected = (tab == .workbench) ? isWorkbenchPresented : (activeTab == tab)

        return Button {
            if tab == .workbench {
                CoByteHaptics.detentSnap()
                onToggleWorkbench()
            } else {
                CoByteHaptics.selection()
                activeTab = tab
            }
        } label: {
            VStack(spacing: 4) {
                ZStack(alignment: .topTrailing) {
                    Image(systemName: tab.systemImage)
                        .font(.system(size: 19, weight: isSelected ? .semibold : .regular))
                        .frame(width: 28, height: 24)

                    if tab == .tasks && tasksBadgeCount > 0 {
                        Text(tasksBadgeCount > 99 ? "99+" : "\(tasksBadgeCount)")
                            .font(.system(size: 9, weight: .bold).monospacedDigit())
                            .padding(.horizontal, 4)
                            .padding(.vertical, 1)
                            .background(Capsule().fill(Color.orange))
                            .foregroundStyle(.white)
                            .offset(x: 9, y: -4)
                    } else if tab == .hosts {
                        Circle()
                            .fill(CoByteTheme.connectionDotColor(for: connectionStatus))
                            .frame(width: 7, height: 7)
                            .offset(x: 5, y: -2)
                    }
                }

                Text(tab.title)
                    .font(.system(size: 10, weight: isSelected ? .semibold : .medium))
                    .lineLimit(1)
            }
            .foregroundStyle(isSelected ? Color.accentColor : .secondary)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(tab.title)
    }
}
