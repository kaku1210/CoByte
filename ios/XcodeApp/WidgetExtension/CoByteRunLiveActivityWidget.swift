#if canImport(ActivityKit)
import ActivityKit
import CoByteCore
import Foundation
import SwiftUI
import WidgetKit

struct CoByteRunLiveActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: CoByteRunActivityAttributes.self) { context in
            let _ = AppLanguagePreferences.shared.refreshResolvedLocale()
            CoByteLockScreenLiveActivityView(
                attributes: context.attributes,
                state: context.state
            )
            .widgetURL(Self.threadDeepLinkURL(for: context.attributes.threadId))
            .activityBackgroundTint(Color(red: 0.07, green: 0.09, blue: 0.12))
            .activitySystemActionForegroundColor(.white)
        } dynamicIsland: { context in
            let _ = AppLanguagePreferences.shared.refreshResolvedLocale()
            let accent = Self.phaseColor(for: context.state)
            let deepLink = Self.threadDeepLinkURL(for: context.attributes.threadId)

            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 6) {
                        Image(systemName: Self.phaseSymbol(for: context.state))
                            .font(.caption.weight(.bold))
                            .foregroundStyle(accent)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(context.attributes.hostLabel)
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.white)
                                .lineLimit(1)
                            Text(Self.localizedTransportBadge(context.state.transportBadge))
                                .font(.system(size: 9, weight: .semibold, design: .monospaced))
                                .foregroundStyle(.white.opacity(0.65))
                        }
                    }
                }

                DynamicIslandExpandedRegion(.trailing) {
                    if context.state.pendingDecisions > 0 {
                        HStack(spacing: 3) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .font(.caption2.weight(.bold))
                            Text("\(context.state.pendingDecisions)")
                                .font(.caption2.weight(.bold).monospacedDigit())
                        }
                        .foregroundStyle(Color(red: 1.0, green: 0.78, blue: 0.24))
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(
                            Capsule().fill(Color(red: 1.0, green: 0.62, blue: 0.14).opacity(0.24))
                        )
                    } else if context.state.totalSteps > 0 {
                        Text("\(context.state.completedSteps)/\(context.state.totalSteps)")
                            .font(.caption.weight(.bold).monospacedDigit())
                            .foregroundStyle(accent)
                    } else {
                        Text(Self.shortPhaseLabel(for: context.state))
                            .font(.system(size: 10, weight: .bold, design: .monospaced))
                            .foregroundStyle(accent)
                    }
                }

                DynamicIslandExpandedRegion(.center) {
                    Text(context.state.threadTitle)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.white)
                        .lineLimit(1)
                }

                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 6) {
                            Text(context.state.statusLine)
                                .font(.caption2)
                                .foregroundStyle(.white.opacity(0.8))
                                .lineLimit(1)
                            Spacer(minLength: 4)
                            if Self.needsAction(context.state) {
                                Text(L10n.tr("Action Needed", zh: "需要处理"))
                                    .font(.system(size: 10, weight: .bold))
                                    .foregroundStyle(Color(red: 1.0, green: 0.78, blue: 0.24))
                            }
                        }

                        if context.state.totalSteps > 0 {
                            ProgressView(
                                value: Double(min(context.state.completedSteps, context.state.totalSteps)),
                                total: Double(max(1, context.state.totalSteps))
                            )
                            .tint(accent)
                        }
                    }
                    .padding(.top, 2)
                }
            } compactLeading: {
                HStack(spacing: 4) {
                    Image(systemName: Self.phaseSymbol(for: context.state))
                        .font(.system(size: 11, weight: .bold))
                        .foregroundStyle(accent)
                    Text(context.attributes.hostLabel)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.white)
                        .lineLimit(1)
                        .frame(maxWidth: 56, alignment: .leading)
                }
            } compactTrailing: {
                if context.state.pendingDecisions > 0 {
                    Text("⚠ \(context.state.pendingDecisions)")
                        .font(.caption2.weight(.bold).monospacedDigit())
                        .foregroundStyle(Color(red: 1.0, green: 0.78, blue: 0.24))
                } else if context.state.totalSteps > 0 {
                    Text("\(context.state.completedSteps)/\(context.state.totalSteps)")
                        .font(.caption2.weight(.bold).monospacedDigit())
                        .foregroundStyle(accent)
                } else {
                    Text(Self.shortPhaseLabel(for: context.state))
                        .font(.system(size: 10, weight: .bold, design: .monospaced))
                        .foregroundStyle(accent)
                }
            } minimal: {
                Image(systemName: Self.phaseSymbol(for: context.state))
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(accent)
            }
            .widgetURL(deepLink)
            .keylineTint(accent)
        }
    }

    static func needsAction(_ state: CoByteRunActivityAttributes.ContentState) -> Bool {
        state.phase == CoByteRunActivityPhase.waitingDecision.rawValue || state.pendingDecisions > 0
    }

    static func phaseColor(for state: CoByteRunActivityAttributes.ContentState) -> Color {
        if needsAction(state) {
            return Color(red: 1.0, green: 0.74, blue: 0.20)
        }
        switch state.phase {
        case CoByteRunActivityPhase.running.rawValue:
            return Color(red: 0.24, green: 0.86, blue: 0.56)
        case CoByteRunActivityPhase.completed.rawValue:
            return Color(red: 0.36, green: 0.68, blue: 1.0)
        case CoByteRunActivityPhase.failed.rawValue:
            return Color(red: 0.96, green: 0.36, blue: 0.36)
        default:
            return Color(red: 0.24, green: 0.86, blue: 0.56)
        }
    }

    static func phaseSymbol(for state: CoByteRunActivityAttributes.ContentState) -> String {
        if needsAction(state) {
            return "exclamationmark.triangle.fill"
        }
        switch state.phase {
        case CoByteRunActivityPhase.running.rawValue:
            return "bolt.fill"
        case CoByteRunActivityPhase.completed.rawValue:
            return "checkmark.circle.fill"
        case CoByteRunActivityPhase.failed.rawValue:
            return "xmark.octagon.fill"
        default:
            return "bolt.fill"
        }
    }

    static func shortPhaseLabel(for state: CoByteRunActivityAttributes.ContentState) -> String {
        if needsAction(state) {
            return L10n.tr("ACT", zh: "待办")
        }
        switch state.phase {
        case CoByteRunActivityPhase.running.rawValue:
            return L10n.tr("RUN", zh: "运行")
        case CoByteRunActivityPhase.completed.rawValue:
            return L10n.tr("DONE", zh: "完成")
        case CoByteRunActivityPhase.failed.rawValue:
            return L10n.tr("ERR", zh: "失败")
        default:
            return L10n.tr("RUN", zh: "运行")
        }
    }

    static func localizedTransportBadge(_ raw: String) -> String {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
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
            return raw
        }
    }

    static func threadDeepLinkURL(for threadId: String) -> URL {
        let encoded = threadId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? threadId
        return URL(string: "cobyte://thread/\(encoded)") ?? URL(string: "cobyte://threads")!
    }
}

private struct CoByteLockScreenLiveActivityView: View {
    let attributes: CoByteRunActivityAttributes
    let state: CoByteRunActivityAttributes.ContentState

    private var accent: Color {
        CoByteRunLiveActivityWidget.phaseColor(for: state)
    }

    private var needsAction: Bool {
        CoByteRunLiveActivityWidget.needsAction(state)
    }

    var body: some View {
        let _ = AppLanguagePreferences.shared.refreshResolvedLocale()
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                HStack(spacing: 4) {
                    Circle()
                        .fill(accent)
                        .frame(width: 7, height: 7)
                    Text("\(attributes.hostLabel) · \(attributes.projectTitle)")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.white.opacity(0.8))
                        .lineLimit(1)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(Capsule().fill(Color.white.opacity(0.08)))

                Text(CoByteRunLiveActivityWidget.localizedTransportBadge(state.transportBadge))
                    .font(.system(size: 9, weight: .bold, design: .monospaced))
                    .foregroundStyle(.white.opacity(0.75))
                    .padding(.horizontal, 6)
                    .padding(.vertical, 3)
                    .background(Capsule().fill(Color.white.opacity(0.08)))

                Spacer(minLength: 4)

                if needsAction {
                    Text(L10n.tr("⚠ Action Needed", zh: "⚠ 需要处理"))
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(Color(red: 1.0, green: 0.80, blue: 0.26))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(
                            Capsule().fill(Color(red: 1.0, green: 0.62, blue: 0.14).opacity(0.24))
                        )
                } else {
                    Text(CoByteRunLiveActivityWidget.shortPhaseLabel(for: state))
                        .font(.system(size: 10, weight: .bold, design: .monospaced))
                        .foregroundStyle(accent)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(Capsule().fill(accent.opacity(0.18)))
                }
            }

            VStack(alignment: .leading, spacing: 2) {
                Text(state.threadTitle)
                    .font(.headline)
                    .foregroundStyle(.white)
                    .lineLimit(1)
                Text(state.statusLine)
                    .font(.caption)
                    .foregroundStyle(.white.opacity(0.72))
                    .lineLimit(1)
            }

            if state.totalSteps > 0 {
                HStack(spacing: 8) {
                    ProgressView(
                        value: Double(min(state.completedSteps, state.totalSteps)),
                        total: Double(max(1, state.totalSteps))
                    )
                    .tint(accent)

                    Text("\(state.completedSteps)/\(state.totalSteps)")
                        .font(.caption2.weight(.semibold).monospacedDigit())
                        .foregroundStyle(.white.opacity(0.75))
                }
            }
        }
        .padding(14)
    }
}
#endif
