import ActivityKit
import SwiftUI
import WidgetKit

@available(iOS 16.2, *)
struct ProgressCapsuleWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: CoByteProgressAttributes.self) { context in
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text(context.state.title).font(.headline).lineLimit(1)
                    Spacer()
                    Text(context.state.badge).font(.caption).bold()
                }
                ProgressView(value: context.state.progress)
                Text(context.state.stepText).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            .padding()
            .widgetURL(context.state.deepLink.flatMap(URL.init(string:)))
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) { Text(context.state.badge).font(.caption).bold() }
                DynamicIslandExpandedRegion(.center) { Text(context.state.title).lineLimit(1) }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading) {
                        ProgressView(value: context.state.progress)
                        Text(context.state.stepText).font(.caption).lineLimit(1)
                    }
                }
            } compactLeading: {
                Text(context.state.badge).font(.caption2)
            } compactTrailing: {
                ProgressView(value: context.state.progress).progressViewStyle(.circular)
            } minimal: {
                ProgressView(value: context.state.progress).progressViewStyle(.circular)
            }
            .widgetURL(context.state.deepLink.flatMap(URL.init(string:)))
        }
    }
}
