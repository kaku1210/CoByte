import CoByteCore
import Foundation
import SwiftUI
import WidgetKit

struct CoByteCockpitTimelineEntry: TimelineEntry {
    let date: Date
    let snapshot: WidgetCockpitSnapshot
}

struct CoByteCockpitTimelineProvider: TimelineProvider {
    func placeholder(in context: Context) -> CoByteCockpitTimelineEntry {
        CoByteCockpitTimelineEntry(date: Date(), snapshot: .placeholder)
    }

    func getSnapshot(
        in context: Context,
        completion: @escaping (CoByteCockpitTimelineEntry) -> Void
    ) {
        let snapshot = WidgetSnapshotStore.shared.read() ?? .placeholder
        completion(CoByteCockpitTimelineEntry(date: Date(), snapshot: snapshot))
    }

    func getTimeline(
        in context: Context,
        completion: @escaping (Timeline<CoByteCockpitTimelineEntry>) -> Void
    ) {
        let now = Date()
        let snapshot = WidgetSnapshotStore.shared.read() ?? .empty
        let entry = CoByteCockpitTimelineEntry(date: now, snapshot: snapshot)
        let nextRefresh = Calendar.current.date(byAdding: .minute, value: 15, to: now)
            ?? now.addingTimeInterval(900)
        completion(Timeline(entries: [entry], policy: .after(nextRefresh)))
    }
}

struct CoByteCockpitStatusWidget: Widget {
    static let kind = "CoByteCockpitStatusWidget"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: Self.kind, provider: CoByteCockpitTimelineProvider()) { entry in
            CoByteCockpitWidgetView(snapshot: entry.snapshot)
                .containerBackground(for: .widget) {
                    LinearGradient(
                        colors: [
                            Color(red: 0.06, green: 0.08, blue: 0.11),
                            Color(red: 0.09, green: 0.12, blue: 0.16),
                        ],
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    )
                }
        }
        .configurationDisplayName("CoByte Cockpit")
        .description("Monitor paired host connectivity, pending approvals, and active agent threads.")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}

private struct CoByteCockpitWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let snapshot: WidgetCockpitSnapshot

    private var transportColor: Color {
        switch snapshot.transportMode.lowercased() {
        case "lan":
            return Color(red: 0.20, green: 0.84, blue: 0.52)
        case "relay":
            return Color(red: 0.98, green: 0.64, blue: 0.22)
        default:
            return Color(red: 0.92, green: 0.34, blue: 0.34)
        }
    }

    private var transportLabel: String {
        if let latencyMs = snapshot.latencyMs, snapshot.transportMode != "Offline" {
            return "\(snapshot.transportMode) \(latencyMs)ms"
        }
        return snapshot.transportMode
    }

    private var primaryThreadURL: URL {
        if let first = snapshot.recentThreads.first {
            return Self.threadDeepLinkURL(for: first.id)
        }
        return URL(string: "cobyte://threads")!
    }

    var body: some View {
        switch family {
        case .systemMedium:
            mediumLayout
        default:
            smallLayout
                .widgetURL(primaryThreadURL)
        }
    }

    private var smallLayout: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Circle()
                    .fill(transportColor)
                    .frame(width: 8, height: 8)
                Text(transportLabel)
                    .font(.caption2.weight(.semibold).monospacedDigit())
                    .foregroundStyle(.white.opacity(0.92))
                    .lineLimit(1)
                Spacer(minLength: 0)
            }

            Text(snapshot.hostLabel ?? "Not Paired")
                .font(.caption.weight(.medium))
                .foregroundStyle(.white.opacity(0.62))
                .lineLimit(1)

            Spacer(minLength: 2)

            if snapshot.pendingDecisionCount > 0 {
                HStack(spacing: 5) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.caption.weight(.bold))
                    Text("\(snapshot.pendingDecisionCount) Pending")
                        .font(.caption.weight(.bold).monospacedDigit())
                }
                .foregroundStyle(Color(red: 1.0, green: 0.78, blue: 0.24))
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(
                    Capsule().fill(Color(red: 1.0, green: 0.62, blue: 0.14).opacity(0.22))
                )
            } else {
                HStack(alignment: .firstTextBaseline, spacing: 4) {
                    Text("\(snapshot.runningThreadCount)")
                        .font(.system(size: 26, weight: .bold, design: .rounded).monospacedDigit())
                        .foregroundStyle(.white)
                    Text(snapshot.runningThreadCount == 1 ? "active run" : "active runs")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(.white.opacity(0.65))
                }
            }

            if let top = snapshot.recentThreads.first {
                VStack(alignment: .leading, spacing: 2) {
                    Text(top.title)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.white)
                        .lineLimit(1)
                    Text(top.projectTitle)
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(.white.opacity(0.55))
                        .lineLimit(1)
                }
            } else {
                Text("Open CoByte to pair")
                    .font(.caption2)
                    .foregroundStyle(.white.opacity(0.55))
                    .lineLimit(1)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }

    private var mediumLayout: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                HStack(spacing: 5) {
                    Circle()
                        .fill(transportColor)
                        .frame(width: 8, height: 8)
                    Text(snapshot.hostLabel ?? "CoByte Host")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.white)
                        .lineLimit(1)
                }

                Text(transportLabel)
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    .foregroundStyle(transportColor)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Capsule().fill(transportColor.opacity(0.16)))

                Spacer(minLength: 4)

                if snapshot.pendingDecisionCount > 0 {
                    HStack(spacing: 3) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.system(size: 10, weight: .bold))
                        Text("\(snapshot.pendingDecisionCount)")
                            .font(.caption2.weight(.bold).monospacedDigit())
                    }
                    .foregroundStyle(Color(red: 1.0, green: 0.78, blue: 0.24))
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(
                        Capsule().fill(Color(red: 1.0, green: 0.62, blue: 0.14).opacity(0.24))
                    )
                } else if snapshot.runningThreadCount > 0 {
                    HStack(spacing: 3) {
                        Image(systemName: "bolt.fill")
                            .font(.system(size: 9, weight: .bold))
                        Text("\(snapshot.runningThreadCount) running")
                            .font(.caption2.weight(.semibold).monospacedDigit())
                    }
                    .foregroundStyle(Color(red: 0.34, green: 0.88, blue: 0.64))
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(
                        Capsule().fill(Color(red: 0.20, green: 0.84, blue: 0.52).opacity(0.18))
                    )
                }
            }

            Divider()
                .overlay(Color.white.opacity(0.10))

            if snapshot.recentThreads.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text(snapshot.hostLabel == nil ? "No Paired Host" : "No Recent Threads")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.white.opacity(0.88))
                    Text("Tap to open CoByte Cockpit and monitor your coding agents.")
                        .font(.caption2)
                        .foregroundStyle(.white.opacity(0.55))
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
                .widgetURL(URL(string: "cobyte://threads")!)
            } else {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(snapshot.recentThreads.prefix(3)) { thread in
                        Link(destination: Self.threadDeepLinkURL(for: thread.id)) {
                            HStack(spacing: 8) {
                                threadIndicator(for: thread)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(thread.title)
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(.white)
                                        .lineLimit(1)
                                    Text(thread.projectTitle)
                                        .font(.system(size: 10))
                                        .foregroundStyle(.white.opacity(0.55))
                                        .lineLimit(1)
                                }
                                Spacer(minLength: 4)
                                threadStatusPill(for: thread)
                            }
                            .padding(.vertical, 2)
                        }
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    @ViewBuilder
    private func threadIndicator(for thread: WidgetThreadEntry) -> some View {
        if thread.hasPendingDecision {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 11, weight: .bold))
                .foregroundStyle(Color(red: 1.0, green: 0.76, blue: 0.22))
                .frame(width: 14)
        } else if thread.isRunning {
            Circle()
                .fill(Color(red: 0.24, green: 0.86, blue: 0.56))
                .frame(width: 7, height: 7)
                .frame(width: 14)
        } else {
            Circle()
                .fill(Color.white.opacity(0.28))
                .frame(width: 6, height: 6)
                .frame(width: 14)
        }
    }

    @ViewBuilder
    private func threadStatusPill(for thread: WidgetThreadEntry) -> some View {
        if thread.hasPendingDecision {
            Text("ACTION")
                .font(.system(size: 9, weight: .bold, design: .monospaced))
                .foregroundStyle(Color(red: 1.0, green: 0.78, blue: 0.24))
                .padding(.horizontal, 5)
                .padding(.vertical, 2)
                .background(Capsule().fill(Color(red: 1.0, green: 0.62, blue: 0.14).opacity(0.22)))
        } else if thread.isRunning {
            Text("RUN")
                .font(.system(size: 9, weight: .bold, design: .monospaced))
                .foregroundStyle(Color(red: 0.34, green: 0.88, blue: 0.64))
                .padding(.horizontal, 5)
                .padding(.vertical, 2)
                .background(Capsule().fill(Color(red: 0.20, green: 0.84, blue: 0.52).opacity(0.18)))
        } else {
            Image(systemName: "chevron.right")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(.white.opacity(0.35))
        }
    }

    private static func threadDeepLinkURL(for id: String) -> URL {
        let encoded = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        return URL(string: "cobyte://thread/\(encoded)") ?? URL(string: "cobyte://threads")!
    }
}
