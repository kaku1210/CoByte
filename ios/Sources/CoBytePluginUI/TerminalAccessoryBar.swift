import CoByteCore
import SwiftUI

#if os(iOS) && canImport(UIKit)
import UIKit
#elseif os(macOS) && canImport(AppKit)
import AppKit
#endif

/// Modifier key latch state for Touch Accessory Bar (`Ctrl` and `Alt`).
public enum TerminalModifierKeyState: Equatable, Hashable, Sendable {
    case off
    /// One-shot armed state: applies to the next key press, then resets to `.off`.
    case armed
    /// Locked via long-press: stays highlighted and active until tapped again.
    case locked

    public var isActive: Bool {
        self != .off
    }

    public mutating func toggleTap() {
        switch self {
        case .off:
            self = .armed
        case .armed, .locked:
            self = .off
        }
    }

    public mutating func toggleLock() {
        switch self {
        case .locked:
            self = .off
        case .off, .armed:
            self = .locked
        }
    }

    public mutating func consumeIfArmed() {
        if self == .armed {
            self = .off
        }
    }
}

/// Two-row 44pt touch accessory bar for the native interactive PTY terminal.
/// - Row 1: Modifier & control keys (`Esc`, `Ctrl`, `Alt`, `Tab`, arrows with hold auto-repeat, `^C`, `|`, `/`, `-`, `Paste`).
/// - Row 2: Project script quick-command chips + built-in presets, automatically collapsing when the software keyboard rises.
internal struct TerminalAccessoryBar: View {
    @ObservedObject private var language = AppLanguageController.shared
    @Binding var ctrlState: TerminalModifierKeyState
    @Binding var altState: TerminalModifierKeyState
    let quickCommands: [CoByteQuickCommandItem]
    let isRunning: Bool
    let onSpecialKey: (TerminalSpecialKey) -> Void
    let onLiteralKey: (String) -> Void
    let onInterrupt: () -> Void
    let onPaste: (String) -> Void
    let onQuickCommand: (String) -> Void

    @State private var isSoftwareKeyboardVisible: Bool = false

    private static let builtInQuickCommands: [CoByteQuickCommandItem] = [
        CoByteQuickCommandItem(id: "builtin-git-status", name: "git status", command: "git status", icon: "arrow.triangle.branch"),
        CoByteQuickCommandItem(id: "builtin-vp-test", name: "vp test", command: "vp test", icon: "checkmark.circle"),
        CoByteQuickCommandItem(id: "builtin-clear", name: "clear", command: "clear", icon: "eraser"),
    ]

    private var mergedQuickCommands: [CoByteQuickCommandItem] {
        var seen: Set<String> = []
        var result: [CoByteQuickCommandItem] = []
        for item in quickCommands + Self.builtInQuickCommands {
            let normalized = item.command.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !normalized.isEmpty, seen.insert(normalized).inserted else { continue }
            result.append(item)
        }
        return result
    }

    var body: some View {
        VStack(spacing: 0) {
            Divider()
                .overlay(Color.white.opacity(0.12))

            // Row 1: 44pt Modifier & Control Keys
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    keyCapButton(title: "Esc") {
                        onSpecialKey(.escape)
                    }

                    modifierKeyCap(
                        title: "Ctrl",
                        state: $ctrlState
                    )

                    modifierKeyCap(
                        title: "Alt",
                        state: $altState
                    )

                    keyCapButton(title: "Tab") {
                        onSpecialKey(.tab)
                    }

                    RepeatingArrowKeyButton(symbol: "arrow.up", accessibilityLabel: L10n.tr("Up Arrow", zh: "向上方向键")) {
                        onSpecialKey(.arrowUp)
                    }
                    RepeatingArrowKeyButton(symbol: "arrow.down", accessibilityLabel: L10n.tr("Down Arrow", zh: "向下方向键")) {
                        onSpecialKey(.arrowDown)
                    }
                    RepeatingArrowKeyButton(symbol: "arrow.left", accessibilityLabel: L10n.tr("Left Arrow", zh: "向左方向键")) {
                        onSpecialKey(.arrowLeft)
                    }
                    RepeatingArrowKeyButton(symbol: "arrow.right", accessibilityLabel: L10n.tr("Right Arrow", zh: "向右方向键")) {
                        onSpecialKey(.arrowRight)
                    }

                    keyCapButton(
                        title: "^C",
                        tint: isRunning ? Color.red.opacity(0.28) : Color.white.opacity(0.08),
                        foreground: isRunning ? Color(red: 1.0, green: 0.48, blue: 0.45) : .white.opacity(0.7)
                    ) {
                        onInterrupt()
                    }

                    keyCapButton(title: "|") { onLiteralKey("|") }
                    keyCapButton(title: "/") { onLiteralKey("/") }
                    keyCapButton(title: "-") { onLiteralKey("-") }

                    keyCapButton(title: L10n.tr("Paste", zh: "粘贴"), systemImage: "doc.on.clipboard") {
                        if let text = readSystemClipboard(), !text.isEmpty {
                            onPaste(text)
                        }
                    }
                }
                .padding(.horizontal, 10)
            }
            .frame(height: 44)
            .background(Color(red: 0.08, green: 0.10, blue: 0.13))

            // Row 2: Quick Command Chips (collapses cleanly when software keyboard rises)
            if !isSoftwareKeyboardVisible && !mergedQuickCommands.isEmpty {
                Divider()
                    .overlay(Color.white.opacity(0.08))

                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(mergedQuickCommands) { item in
                            Button {
                                triggerLightHaptic()
                                onQuickCommand(item.command)
                            } label: {
                                HStack(spacing: 5) {
                                    Image(systemName: safeSymbolName(item.icon))
                                        .font(.system(size: 11, weight: .semibold))
                                        .foregroundStyle(Color(red: 0.35, green: 0.65, blue: 1.0))
                                    Text(item.name)
                                        .font(.system(size: 12, weight: .medium, design: .monospaced))
                                        .foregroundStyle(Color.white.opacity(0.92))
                                        .lineLimit(1)
                                }
                                .padding(.horizontal, 10)
                                .frame(minHeight: 32)
                                .background(
                                    Capsule()
                                        .fill(Color.white.opacity(0.09))
                                )
                                .overlay(
                                    Capsule()
                                        .strokeBorder(Color.white.opacity(0.14), lineWidth: 0.5)
                                )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 10)
                }
                .frame(height: 44)
                .background(Color(red: 0.06, green: 0.08, blue: 0.11))
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(.easeOut(duration: 0.18), value: isSoftwareKeyboardVisible)
        #if os(iOS) && canImport(UIKit)
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in
            isSoftwareKeyboardVisible = true
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
            isSoftwareKeyboardVisible = false
        }
        #endif
    }

    // MARK: - Subviews

    private func keyCapButton(
        title: String,
        systemImage: String? = nil,
        tint: Color = Color.white.opacity(0.10),
        foreground: Color = Color.white.opacity(0.92),
        action: @escaping () -> Void
    ) -> some View {
        Button {
            triggerLightHaptic()
            action()
        } label: {
            HStack(spacing: 4) {
                if let systemImage {
                    Image(systemName: systemImage)
                        .font(.system(size: 11, weight: .semibold))
                }
                Text(title)
                    .font(.system(size: 12, weight: .semibold, design: .monospaced))
            }
            .foregroundStyle(foreground)
            .padding(.horizontal, 10)
            .frame(minWidth: 36, minHeight: 34)
            .background(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(tint)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .strokeBorder(Color.white.opacity(0.12), lineWidth: 0.5)
            )
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func modifierKeyCap(
        title: String,
        state: Binding<TerminalModifierKeyState>
    ) -> some View {
        let current = state.wrappedValue
        let bgColor: Color
        let borderColor: Color
        let fgColor: Color
        switch current {
        case .off:
            bgColor = Color.white.opacity(0.10)
            borderColor = Color.white.opacity(0.12)
            fgColor = Color.white.opacity(0.92)
        case .armed:
            bgColor = Color.accentColor.opacity(0.32)
            borderColor = Color.accentColor
            fgColor = .white
        case .locked:
            bgColor = Color.accentColor
            borderColor = Color.white.opacity(0.6)
            fgColor = .white
        }

        return HStack(spacing: 4) {
            Text(title)
                .font(.system(size: 12, weight: .semibold, design: .monospaced))
            if current == .locked {
                Image(systemName: "lock.fill")
                    .font(.system(size: 9, weight: .bold))
            } else if current == .armed {
                Circle()
                    .fill(Color.white)
                    .frame(width: 5, height: 5)
            }
        }
        .foregroundStyle(fgColor)
        .padding(.horizontal, 10)
        .frame(minWidth: 44, minHeight: 34)
        .background(
            RoundedRectangle(cornerRadius: 7, style: .continuous)
                .fill(bgColor)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 7, style: .continuous)
                .strokeBorder(borderColor, lineWidth: current == .off ? 0.5 : 1.2)
        )
        .frame(minHeight: 44)
        .contentShape(Rectangle())
        .onTapGesture {
            triggerLightHaptic()
            state.wrappedValue.toggleTap()
        }
        .onLongPressGesture(minimumDuration: 0.35) {
            triggerMediumHaptic()
            state.wrappedValue.toggleLock()
        }
        .accessibilityLabel(
            L10n.tr(
                "\(title) modifier, \(current == .locked ? "locked" : current == .armed ? "armed" : "off")",
                zh: "\(title) 修饰键，\(current == .locked ? "已锁定" : current == .armed ? "已激活" : "已关闭")"
            )
        )
    }

    // MARK: - Platform Helpers

    private func safeSymbolName(_ candidate: String?) -> String {
        guard let candidate, !candidate.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return "play.fill"
        }
        return candidate
    }

    private func readSystemClipboard() -> String? {
        #if os(iOS) && canImport(UIKit)
        return UIPasteboard.general.string
        #elseif os(macOS) && canImport(AppKit)
        return NSPasteboard.general.string(forType: .string)
        #else
        return nil
        #endif
    }

    private func triggerLightHaptic() {
        #if os(iOS) && canImport(UIKit)
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        #endif
    }

    private func triggerMediumHaptic() {
        #if os(iOS) && canImport(UIKit)
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        #endif
    }
}

/// Touch arrow keycap that fires immediately on press and auto-repeats smoothly while held down.
private struct RepeatingArrowKeyButton: View {
    let symbol: String
    let accessibilityLabel: String
    let onFire: () -> Void

    @State private var isPressed: Bool = false
    @State private var repeatTask: Task<Void, Never>?

    var body: some View {
        Image(systemName: symbol)
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(Color.white.opacity(0.92))
            .frame(minWidth: 36, minHeight: 34)
            .background(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(isPressed ? Color.accentColor.opacity(0.35) : Color.white.opacity(0.10))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .strokeBorder(Color.white.opacity(0.12), lineWidth: 0.5)
            )
            .frame(minHeight: 44)
            .contentShape(Rectangle())
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { _ in
                        guard !isPressed else { return }
                        isPressed = true
                        startRepeating()
                    }
                    .onEnded { _ in
                        stopRepeating()
                    }
            )
            .onDisappear {
                stopRepeating()
            }
            .accessibilityLabel(accessibilityLabel)
            .accessibilityAddTraits(.isButton)
    }

    private func startRepeating() {
        repeatTask?.cancel()
        onFire()
        repeatTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 350_000_000)
            while !Task.isCancelled {
                onFire()
                try? await Task.sleep(nanoseconds: 85_000_000)
            }
        }
    }

    private func stopRepeating() {
        isPressed = false
        repeatTask?.cancel()
        repeatTask = nil
    }
}
