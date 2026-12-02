import SwiftUI
import WidgetKit

@main
struct CoByteWidgetBundle: WidgetBundle {
    var body: some Widget {
        StatusSummaryWidget()
        PendingApprovalsWidget()
        QuickActionsWidget()
        if #available(iOS 16.2, *) {
            ProgressCapsuleWidget()
        }
    }
}
