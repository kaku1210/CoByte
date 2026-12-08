import SwiftUI
import WidgetKit

@main
struct CoByteWidgetBundle: WidgetBundle {
    var body: some Widget {
        CoByteCockpitStatusWidget()
        #if canImport(ActivityKit)
        CoByteRunLiveActivityWidget()
        #endif
    }
}
