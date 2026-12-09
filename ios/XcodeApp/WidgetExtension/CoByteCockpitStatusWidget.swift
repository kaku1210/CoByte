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
        AppLanguagePreferences.shared.refreshResolvedLocale()
        return CoByteCockpitTimelineEntry(date: Date(), snapshot: .placeholder)
    }

    func getSnapshot(
        in context: Context,
        completion: @escaping (CoByteCockpitTimelineEntry) -> Void
    ) {
        AppLanguagePreferences.shared.refreshResolvedLocale()
        let snapshot = WidgetSnapshotStore.shared.read() ?? .placeholder
        completion(CoByteCockpitTimelineEntry(date: Date(), snapshot: snapshot))
    }

    func getTimeline(
        in context: Context,
        completion: @escaping (Timeline<CoByteCockpitTimelineEntry>) -> Void
    ) {
        AppLanguagePreferences.shared.refreshResolvedLocale()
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
        let _ = AppLanguagePreferences.shared.refreshResolvedLocale()
        return StaticConfiguration(kind: Self.kind, provider: CoByteCockpitTimelineProvider()) { entry in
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
        .configurationDisplayName(L10n.tr("CoByte Cockpit", zh: "CoByte 驾驶舱"))
        .description(
            L10n.tr(
                "Monitor paired host connectivity, pending approvals, and active agent threads.",
                zh: "监控已配对主机连接状态、待处理审批与活跃智能体会话。"
            )
        )
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}

private struct CoByteCockpitWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let snapshot: WidgetCockpitSnapshot

    private var transportColor: Color {
        switch snapshot.transportMode.lowercased() {
        case "lan", "lan direct":
            return Color(red: 0.20, green: 0.84, blue: 0.52)
        case "cloud":
            return Color(red: 0.34, green: 0.72, blue: 1.0)
        case "relay":
            return Color(red: 0.98, green: 0.64, blue: 0.22)
        default:
            return Color(red: 0.92, green: 0.34, blue: 0.34)
        }
    }

    private var localizedTransportMode: String {
        switch snapshot.transportMode.lowercased() {
        case "lan":
            return L10n.tr("LAN", zh: "局域网")
        case "lan direct":
            return L10n.tr("LAN Direct", zh: "局域网直连")
        case "cloud":
            return L10n.tr("Cloud", zh: "云端直连")
        case "relay":
            return L10n.tr("Relay", zh: "中继")
        case "offline":
            return L10n.tr("Offline", zh: "离线")
        case "paused":
            return L10n.tr("Paused", zh: "已暂停")
        default:
            return snapshot.transportMode
        }
    }

    private var transportLabel: String {
        if let latencyMs = snapshot.latencyMs, snapshot.transportMode.lowercased() != "offline" {
            return "\(localizedTransportMode) \(latencyMs)ms"
        }
        return localizedTransportMode
    }

    private var primaryThreadURL: URL {
        if let first = snapshot.recentThreads.first {
            return Self.threadDeepLinkURL(for: first.id)
        }
        return URL(string: "cobyte://threads")!
    }

    var body: some View {
        let _ = AppLanguagePreferences.shared.refreshResolvedLocale()
        Group {
            switch family {
            case .systemMedium:
                mediumLayout
            default:
                smallLayout
                    .widgetURL(primaryThreadURL)
            }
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

            Text(snapshot.hostLabel ?? L10n.tr("Not Paired", zh: "未配对"))
                .font(.caption.weight(.medium))
                .foregroundStyle(.white.opacity(0.62))
                .lineLimit(1)

            Spacer(minLength: 2)

            if snapshot.pendingDecisionCount > 0 {
                HStack(spacing: 5) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.caption.weight(.bold))
                    Text(L10n.tr("\(snapshot.pendingDecisionCount) Pending", zh: "\(snapshot.pendingDecisionCount) 项待处理"))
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
                    Text(
                        L10n.tr(
                            snapshot.runningThreadCount == 1 ? "active run" : "active runs",
                            zh: "个运行中"
                        )
                    )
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
                Text(L10n.tr("Open CoByte to pair", zh: "打开 CoByte 进行配对"))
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
                    Text(snapshot.hostLabel ?? L10n.tr("CoByte Host", zh: "CoByte 主机"))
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
                        Text(L10n.tr("\(snapshot.runningThreadCount) running", zh: "\(snapshot.runningThreadCount) 个运行中"))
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
                    Text(
                        snapshot.hostLabel == nil
                            ? L10n.tr("No Paired Host", zh: "未配对主机")
                            : L10n.tr("No Recent Threads", zh: "暂无最近会话")
                    )
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.white.opacity(0.88))
                    Text(
                        L10n.tr(
                            "Tap to open CoByte Cockpit and monitor your coding agents.",
                            zh: "轻点打开 CoByte 驾驶舱以监控你的编程智能体。"
                        )
                    )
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
            Text(L10n.tr("ACTION", zh: "待处理"))
                .font(.system(size: 9, weight: .bold, design: .monospaced))
                .foregroundStyle(Color(red: 1.0, green: 0.78, blue: 0.24))
                .padding(.horizontal, 5)
                .padding(.vertical, 2)
                .background(Capsule().fill(Color(red: 1.0, green: 0.62, blue: 0.14).opacity(0.22)))
        } else if thread.isRunning {
            Text(L10n.tr("RUN", zh: "运行"))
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
