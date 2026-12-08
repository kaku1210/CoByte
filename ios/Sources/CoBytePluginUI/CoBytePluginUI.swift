import CoByteCore
import SwiftUI

/// Unified workbench host view mounting either the native interactive PTY terminal or the pre-warmed sandboxed WebCore surfaces.
public struct CoByteWorkbenchHostView: View {
    @ObservedObject private var connectionManager: AppConnectionManager
    private let context: CoByteWorkbenchContext
    @Binding private var activeTab: CoByteWorkbenchTab
    @Binding private var detentLevel: CoByteSheetDetentLevel
    private let onInsertCitation: (CoByteWorkbenchCitation) -> Void
    private let onClose: () -> Void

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

    public var body: some View {
        VStack(spacing: 8) {
            Text(activeTab.title)
                .font(.headline)
            Text(connectionManager.status.shortLabel)
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
