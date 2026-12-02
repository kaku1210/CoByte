import SwiftUI
import WidgetKit

struct SlotEntry: TimelineEntry {
    let date: Date
    let slot: WidgetSlot
}

/// Reads the slot JSON the app wrote to the App Group; the widget itself holds no business logic.
struct SlotProvider: TimelineProvider {
    let kind: WidgetSlot.Kind

    func placeholder(in context: Context) -> SlotEntry {
        SlotEntry(date: Date(), slot: WidgetSlot(kind: kind, title: "CoByte", value: "--"))
    }

    func getSnapshot(in context: Context, completion: @escaping (SlotEntry) -> Void) {
        completion(SlotEntry(date: Date(), slot: WidgetSlotStore.load(kind)))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<SlotEntry>) -> Void) {
        completion(Timeline(entries: [SlotEntry(date: Date(), slot: WidgetSlotStore.load(kind))], policy: .never))
    }
}

struct SlotView: View {
    let entry: SlotEntry

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(entry.slot.title).font(.caption).foregroundStyle(.secondary)
            Text(entry.slot.value).font(.title2).bold().minimumScaleFactor(0.6)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .padding()
        .widgetURL(entry.slot.deepLink.flatMap(URL.init(string:)))
        .containerBackgroundIfAvailable()
    }
}

extension View {
    @ViewBuilder
    func containerBackgroundIfAvailable() -> some View {
        if #available(iOS 17.0, *) {
            containerBackground(.fill.tertiary, for: .widget)
        } else {
            self
        }
    }
}

struct StatusSummaryWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "CoByteStatusSummary", provider: SlotProvider(kind: .statusSummary)) {
            SlotView(entry: $0)
        }
        .configurationDisplayName("Status")
        .description("Running tasks summary.")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}

struct PendingApprovalsWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "CoByteApprovals", provider: SlotProvider(kind: .pendingApprovals)) {
            SlotView(entry: $0)
        }
        .configurationDisplayName("Approvals")
        .description("Pending approvals.")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}

struct QuickActionsWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "CoByteQuickActions", provider: SlotProvider(kind: .quickActions)) {
            SlotView(entry: $0)
        }
        .configurationDisplayName("Quick action")
        .description("Open a host-defined shortcut.")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}
