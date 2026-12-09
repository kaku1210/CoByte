import CoByteCore
import Foundation
import SwiftUI

#if os(iOS) && canImport(UIKit)
import UIKit
#elseif os(macOS) && canImport(AppKit)
import AppKit
#endif

/// Thread-safe box that cancels its held task automatically when its owner is deallocated (Swift 5.9 strict concurrency safe).
private final class TerminalPollTaskBox: @unchecked Sendable {
    private let lock = NSLock()
    private var task: Task<Void, Never>?

    var hasActiveTask: Bool {
        lock.lock()
        defer { lock.unlock() }
        return task != nil
    }

    func replace(with newTask: Task<Void, Never>?) {
        lock.lock()
        let previous = task
        task = newTask
        lock.unlock()
        previous?.cancel()
    }

    func cancel() {
        replace(with: nil)
    }

    deinit {
        cancel()
    }
}

/// Observable lifecycle controller for a live remote PTY session backed by `RelayClientConnector.terminalSession`.
/// Survives detent transitions (`.peek` <-> `.half` <-> `.large`) and tab switches without killing the active PTY process.
@MainActor
public final class NativeTerminalSessionController: ObservableObject {
    @Published public private(set) var lines: [TerminalLine] = [TerminalLine(id: 1, runs: [])]
    @Published public private(set) var lastTwoNonEmptyLines: [String] = []
    @Published public private(set) var windowTitle: String?
    @Published public private(set) var sessionId: String?
    @Published public private(set) var sessionCwd: String?
    @Published public private(set) var isRunning: Bool = false
    @Published public private(set) var exitCode: Int?
    @Published public private(set) var isConnecting: Bool = false
    @Published public private(set) var errorMessage: LocalizedBannerMessage?
    @Published public private(set) var outputRevision: UInt64 = 0

    @Published public var ctrlState: TerminalModifierKeyState = .off
    @Published public var altState: TerminalModifierKeyState = .off

    private var emulator = ANSITerminalEmulator(maxLines: 2_000)
    private var nextCursor: Int = 0
    private let pollTaskBox = TerminalPollTaskBox()
    private var boundProjectId: String?
    private var boundWorktreePath: String?
    private var currentCols: Int = 100
    private var currentRows: Int = 30

    nonisolated public init() {}

    /// Opens a PTY session if none is active for the given workspace context, and keeps polling in the background.
    public func ensureSessionOpen(
        connectionManager: AppConnectionManager,
        context: CoByteWorkbenchContext
    ) async {
        if let existingId = sessionId, !existingId.isEmpty {
            let workspaceMatches = boundProjectId == context.projectId
                && boundWorktreePath == context.worktreePath
            if workspaceMatches {
                if !pollTaskBox.hasActiveTask && isRunning {
                    startPollingLoop(connectionManager: connectionManager, sessionId: existingId)
                }
                return
            }
            if context.projectId != nil {
                await restartSession(connectionManager: connectionManager, context: context)
                return
            }
            return
        }

        await openNewSession(connectionManager: connectionManager, context: context)
    }

    /// Closes any existing session (if active), clears output, and opens a fresh PTY session.
    public func restartSession(
        connectionManager: AppConnectionManager,
        context: CoByteWorkbenchContext
    ) async {
        await closeSession(connectionManager: connectionManager)
        emulator.clear()
        nextCursor = 0
        syncFromEmulator()
        await openNewSession(connectionManager: connectionManager, context: context)
    }

    /// Opens a fresh remote PTY session using `context.projectId` / `context.threadId` / `context.worktreePath`.
    public func openNewSession(
        connectionManager: AppConnectionManager,
        context: CoByteWorkbenchContext
    ) async {
        guard !isConnecting else { return }
        guard let connector = connectionManager.connector else {
            errorMessage = LocalizedBannerMessage("Not connected to a CoByte host.", zh: "尚未连接到 CoByte 主机。")
            return
        }
        guard context.projectId != nil || context.threadId != nil else {
            errorMessage = LocalizedBannerMessage(
                "Open a project or thread to start a terminal session.",
                zh: "请先打开一个项目或会话，以启动终端。"
            )
            return
        }

        isConnecting = true
        errorMessage = nil
        pollTaskBox.cancel()

        do {
            let reply = try await connector.terminalSession(
                action: .open,
                projectId: context.projectId,
                threadId: context.threadId,
                cwd: context.worktreePath,
                cols: currentCols,
                rows: currentRows
            )
            boundProjectId = context.projectId
            boundWorktreePath = context.worktreePath
            applyReply(reply)
            isConnecting = false
            if reply.running {
                startPollingLoop(connectionManager: connectionManager, sessionId: reply.sessionId)
            }
        } catch is CancellationError {
            isConnecting = false
        } catch {
            isConnecting = false
            isRunning = false
            errorMessage = LocalizedBannerMessage(error: error)
        }
    }

    /// Sends raw UTF-8 text or modified keystrokes to the active PTY session.
    public func sendInput(
        _ rawText: String,
        connectionManager: AppConnectionManager,
        context: CoByteWorkbenchContext,
        applyModifiers: Bool = true
    ) async {
        guard !rawText.isEmpty else { return }
        let payload: String
        if applyModifiers {
            payload = TerminalKeyEncoder.encodeInput(
                rawText,
                ctrl: ctrlState.isActive,
                alt: altState.isActive
            )
            ctrlState.consumeIfArmed()
            altState.consumeIfArmed()
        } else {
            payload = rawText
        }

        await ensureActiveSessionForWrite(connectionManager: connectionManager, context: context)
        guard let connector = connectionManager.connector, let activeId = sessionId else { return }

        do {
            let reply = try await connector.terminalSession(
                action: .write,
                sessionId: activeId,
                data: payload,
                cursor: nextCursor
            )
            applyReply(reply)
        } catch {
            errorMessage = LocalizedBannerMessage(error: error)
        }
    }

    /// Encodes and dispatches a special key (Escape, Tab, Arrows, Enter, Backspace) with active modifiers.
    public func sendSpecialKey(
        _ key: TerminalSpecialKey,
        connectionManager: AppConnectionManager,
        context: CoByteWorkbenchContext
    ) async {
        let payload = TerminalKeyEncoder.encodeSpecial(
            key,
            ctrl: ctrlState.isActive,
            alt: altState.isActive
        )
        ctrlState.consumeIfArmed()
        altState.consumeIfArmed()
        await sendInput(payload, connectionManager: connectionManager, context: context, applyModifiers: false)
    }

    /// Executes a one-tap quick command (`command + "\n"`).
    public func sendQuickCommand(
        _ command: String,
        connectionManager: AppConnectionManager,
        context: CoByteWorkbenchContext
    ) async {
        let trimmed = command.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let payload = trimmed.hasSuffix("\n") ? trimmed : "\(trimmed)\n"
        await sendInput(payload, connectionManager: connectionManager, context: context, applyModifiers: false)
    }

    /// Sends `SIGINT` (`^C`) to the active PTY process.
    public func sendInterrupt(connectionManager: AppConnectionManager) async {
        guard let connector = connectionManager.connector, let activeId = sessionId else { return }
        do {
            let reply = try await connector.terminalSession(
                action: .signal,
                sessionId: activeId,
                signal: "SIGINT",
                cursor: nextCursor
            )
            applyReply(reply)
        } catch {
            // Fall back to writing ASCII ETX (\u{03}) if the signal RPC was rejected.
            if let reply = try? await connector.terminalSession(
                action: .write,
                sessionId: activeId,
                data: "\u{03}",
                cursor: nextCursor
            ) {
                applyReply(reply)
            } else {
                errorMessage = LocalizedBannerMessage(error: error)
            }
        }
    }

    /// Updates remote PTY dimensions when viewport geometry changes significantly.
    public func resize(
        cols: Int,
        rows: Int,
        connectionManager: AppConnectionManager
    ) async {
        let clampedCols = min(400, max(20, cols))
        let clampedRows = min(200, max(5, rows))
        guard abs(clampedCols - currentCols) >= 2 || abs(clampedRows - currentRows) >= 2 else {
            return
        }
        currentCols = clampedCols
        currentRows = clampedRows
        guard let connector = connectionManager.connector, let activeId = sessionId, isRunning else {
            return
        }
        if let reply = try? await connector.terminalSession(
            action: .resize,
            sessionId: activeId,
            cols: clampedCols,
            rows: clampedRows,
            cursor: nextCursor
        ) {
            applyReply(reply)
        }
    }

    /// Explicitly terminates the remote PTY session and cancels background polling.
    public func closeSession(connectionManager: AppConnectionManager) async {
        pollTaskBox.cancel()
        let closingId = sessionId
        sessionId = nil
        isRunning = false
        if let closingId, let connector = connectionManager.connector {
            _ = try? await connector.terminalSession(
                action: .close,
                sessionId: closingId,
                cursor: nextCursor
            )
        }
    }

    /// Clears the local scrollback display without terminating the active PTY shell.
    public func clearOutput() {
        emulator.clear()
        syncFromEmulator()
    }

    /// Returns the full plain-text scrollback snapshot and copies it to the system clipboard.
    @discardableResult
    public func copyAllOutput() -> String {
        let text = emulator.plainTextSnapshot
        #if os(iOS) && canImport(UIKit)
        UIPasteboard.general.string = text
        #elseif os(macOS) && canImport(AppKit)
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString(text, forType: .string)
        #endif
        return text
    }

    // MARK: - Private Polling & Emulator Sync

    private func ensureActiveSessionForWrite(
        connectionManager: AppConnectionManager,
        context: CoByteWorkbenchContext
    ) async {
        if sessionId == nil || !isRunning {
            await openNewSession(connectionManager: connectionManager, context: context)
        }
    }

    private func startPollingLoop(
        connectionManager: AppConnectionManager,
        sessionId targetSessionId: String
    ) {
        let nextTask = Task { @MainActor [weak self] in
            var idleCycles = 0
            while !Task.isCancelled {
                guard let self, self.sessionId == targetSessionId else { return }
                let delayMs: UInt64 = idleCycles < 6 ? 350 : 900
                try? await Task.sleep(nanoseconds: delayMs * 1_000_000)
                guard !Task.isCancelled, self.sessionId == targetSessionId else { return }

                guard let connector = connectionManager.connector else {
                    idleCycles += 1
                    continue
                }

                do {
                    let reply = try await connector.terminalSession(
                        action: .poll,
                        sessionId: targetSessionId,
                        cursor: self.nextCursor
                    )
                    let hadOutput = !reply.outputChunk.isEmpty
                    self.applyReply(reply)
                    idleCycles = hadOutput ? 0 : min(idleCycles + 1, 20)
                    if !reply.running {
                        self.pollTaskBox.cancel()
                        return
                    }
                } catch is CancellationError {
                    return
                } catch {
                    if case RelayClientConnectorError.httpError(let status, _) = error, status == 404 {
                        self.isRunning = false
                        self.sessionId = nil
                        self.errorMessage = LocalizedBannerMessage(
                            "Terminal session expired on host.",
                            zh: "主机上的终端会话已过期。"
                        )
                        self.pollTaskBox.cancel()
                        return
                    }
                    idleCycles = min(idleCycles + 2, 20)
                }
            }
        }
        pollTaskBox.replace(with: nextTask)
    }

    private func applyReply(_ reply: RelayTerminalSessionReply) {
        sessionId = reply.sessionId
        if let cwd = reply.cwd, !cwd.isEmpty {
            sessionCwd = cwd
        }
        isRunning = reply.running
        exitCode = reply.exitCode
        if reply.nextCursor >= nextCursor {
            nextCursor = reply.nextCursor
        }
        errorMessage = nil
        if !reply.outputChunk.isEmpty {
            emulator.feed(reply.outputChunk)
            syncFromEmulator()
        }
    }

    private func syncFromEmulator() {
        lines = emulator.lines
        lastTwoNonEmptyLines = emulator.lastTwoNonEmptyLines
        windowTitle = emulator.windowTitle
        outputRevision &+= 1
    }
}

/// 100% Native Interactive PTY Terminal Workbench view supporting `.peek` (~110pt live strip)
/// and `.half` / `.large` full ANSI scrollback with `<80pt` auto-follow and 2-row 44pt Touch Accessory Bar.
public struct NativeTerminalWorkbenchView: View {
    @ObservedObject private var connectionManager: AppConnectionManager
    @ObservedObject private var controller: NativeTerminalSessionController
    @ObservedObject private var language = AppLanguageController.shared
    private let context: CoByteWorkbenchContext
    @Binding private var detentLevel: CoByteSheetDetentLevel
    private let onClose: () -> Void

    @State private var inputDraft: String = ""
    @State private var isPinnedToBottom: Bool = true
    @State private var copiedFeedback: Bool = false
    @FocusState private var isInputFocused: Bool

    private static let bottomAnchorId = "cobyte-terminal-bottom-anchor"
    private static let terminalBackground = Color(red: 0.05, green: 0.07, blue: 0.09)

    public init(
        connectionManager: AppConnectionManager,
        controller: NativeTerminalSessionController,
        context: CoByteWorkbenchContext,
        detentLevel: Binding<CoByteSheetDetentLevel>,
        onClose: @escaping () -> Void = {}
    ) {
        self.connectionManager = connectionManager
        self.controller = controller
        self.context = context
        self._detentLevel = detentLevel
        self.onClose = onClose
    }

    public var body: some View {
        Group {
            if detentLevel == .peek {
                peekStripView
            } else {
                expandedTerminalView
            }
        }
        .background(Self.terminalBackground)
        .task(id: "\(context.projectId ?? ""):\(context.threadId ?? ""):\(connectionManager.status.isOnline)") {
            if connectionManager.connector != nil {
                await controller.ensureSessionOpen(
                    connectionManager: connectionManager,
                    context: context
                )
            }
        }
    }

    // MARK: - 110pt Peek Mode

    private var peekStripView: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Circle()
                    .fill(statusDotColor)
                    .frame(width: 8, height: 8)

                Text(shortCwdLabel)
                    .font(.system(size: 12, weight: .semibold, design: .monospaced))
                    .foregroundStyle(Color.white.opacity(0.92))
                    .lineLimit(1)
                    .truncationMode(.head)

                if let exitCode = controller.exitCode, !controller.isRunning {
                    Text(L10n.tr("exit \(exitCode)", zh: "退出 \(exitCode)"))
                        .font(.system(size: 10, weight: .semibold, design: .monospaced))
                        .foregroundStyle(exitCode == 0 ? Color.green : Color.red)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(Color.white.opacity(0.08)))
                }

                Spacer(minLength: 4)

                if controller.isRunning {
                    Button {
                        Task { await controller.sendInterrupt(connectionManager: connectionManager) }
                    } label: {
                        Text("^C")
                            .font(.system(size: 11, weight: .bold, design: .monospaced))
                            .foregroundStyle(Color(red: 1.0, green: 0.48, blue: 0.45))
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(Capsule().fill(Color.red.opacity(0.22)))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(L10n.tr("Send Ctrl+C Interrupt", zh: "发送 Ctrl+C 中断信号"))
                }

                Button {
                    withAnimation(.spring(response: 0.28, dampingFraction: 0.85)) {
                        detentLevel = .large
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "arrow.up.left.and.arrow.down.right")
                            .font(.system(size: 10, weight: .bold))
                        Text(L10n.tr("Expand", zh: "展开"))
                            .font(.system(size: 11, weight: .semibold))
                    }
                    .foregroundStyle(.white)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 4)
                    .background(Capsule().fill(Color.accentColor.opacity(0.85)))
                }
                .buttonStyle(.plain)

                Button(action: onClose) {
                    Image(systemName: "xmark")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(Color.white.opacity(0.65))
                        .frame(width: 24, height: 24)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.tr("Close Workbench", zh: "关闭工作台"))
            }

            VStack(alignment: .leading, spacing: 2) {
                let tailLines = controller.lastTwoNonEmptyLines
                if tailLines.isEmpty {
                    Text(
                        controller.errorMessage?.text(in: language.resolvedLocale) ?? (
                            controller.isConnecting
                                ? L10n.tr("Opening remote PTY session...", zh: "正在打开远程终端会话…")
                                : L10n.tr("Terminal ready — tap Expand to interact", zh: "终端已就绪 — 轻点展开以交互")
                        )
                    )
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(controller.errorMessage != nil ? Color.orange : Color.white.opacity(0.5))
                        .lineLimit(2)
                } else {
                    ForEach(Array(tailLines.enumerated()), id: \.offset) { _, line in
                        Text(line)
                            .font(.system(size: 12, design: .monospaced))
                            .foregroundStyle(Color(red: 0.86, green: 0.91, blue: 0.96))
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .contentShape(Rectangle())
        .onTapGesture {
            withAnimation(.spring(response: 0.28, dampingFraction: 0.85)) {
                detentLevel = .large
            }
        }
    }

    // MARK: - Expanded Half / Large Terminal Mode

    private var expandedTerminalView: some View {
        VStack(spacing: 0) {
            terminalActionToolbar
            Divider().overlay(Color.white.opacity(0.10))

            ZStack(alignment: .bottomTrailing) {
                terminalScrollbackCanvas

                if !isPinnedToBottom {
                    Button {
                        isPinnedToBottom = true
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "arrow.down")
                                .font(.system(size: 11, weight: .bold))
                            Text(L10n.tr("Live", zh: "实时"))
                                .font(.system(size: 12, weight: .semibold))
                        }
                        .foregroundStyle(.white)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .background(Capsule().fill(Color.accentColor))
                        .shadow(color: .black.opacity(0.4), radius: 6, y: 2)
                    }
                    .buttonStyle(.plain)
                    .padding(.trailing, 14)
                    .padding(.bottom, 12)
                    .transition(.scale.combined(with: .opacity))
                }
            }

            if let errorMessage = controller.errorMessage {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 11))
                        .foregroundStyle(.orange)
                    Text(errorMessage.text(in: language.resolvedLocale))
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(Color.orange.opacity(0.95))
                        .lineLimit(2)
                    Spacer()
                    Button(L10n.tr("Retry", zh: "重试")) {
                        Task {
                            await controller.restartSession(
                                connectionManager: connectionManager,
                                context: context
                            )
                        }
                    }
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.white)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(Color.orange.opacity(0.14))
            }

            keyboardInputStrip

            TerminalAccessoryBar(
                ctrlState: $controller.ctrlState,
                altState: $controller.altState,
                quickCommands: context.quickCommands,
                isRunning: controller.isRunning,
                onSpecialKey: { key in
                    Task {
                        await controller.sendSpecialKey(
                            key,
                            connectionManager: connectionManager,
                            context: context
                        )
                    }
                },
                onLiteralKey: { literal in
                    Task {
                        await controller.sendInput(
                            literal,
                            connectionManager: connectionManager,
                            context: context,
                            applyModifiers: true
                        )
                    }
                },
                onInterrupt: {
                    Task {
                        await controller.sendInterrupt(connectionManager: connectionManager)
                    }
                },
                onPaste: { pastedText in
                    Task {
                        await controller.sendInput(
                            pastedText,
                            connectionManager: connectionManager,
                            context: context,
                            applyModifiers: false
                        )
                    }
                },
                onQuickCommand: { command in
                    Task {
                        await controller.sendQuickCommand(
                            command,
                            connectionManager: connectionManager,
                            context: context
                        )
                    }
                }
            )
        }
    }

    private var terminalActionToolbar: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(statusDotColor)
                .frame(width: 8, height: 8)

            Text(controller.windowTitle ?? shortCwdLabel)
                .font(.system(size: 12, weight: .medium, design: .monospaced))
                .foregroundStyle(Color.white.opacity(0.85))
                .lineLimit(1)
                .truncationMode(.head)

            if let exitCode = controller.exitCode, !controller.isRunning {
                Text(L10n.tr("exit \(exitCode)", zh: "退出 \(exitCode)"))
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    .foregroundStyle(exitCode == 0 ? .green : .red)
            }

            Spacer(minLength: 4)

            toolbarIconButton(
                title: copiedFeedback
                    ? L10n.tr("Copied", zh: "已复制")
                    : L10n.tr("Copy", zh: "复制"),
                systemImage: copiedFeedback ? "checkmark" : "doc.on.doc"
            ) {
                controller.copyAllOutput()
                copiedFeedback = true
                Task { @MainActor in
                    try? await Task.sleep(nanoseconds: 1_500_000_000)
                    copiedFeedback = false
                }
            }

            toolbarIconButton(title: L10n.tr("Clear", zh: "清屏"), systemImage: "trash") {
                controller.clearOutput()
            }

            toolbarIconButton(title: L10n.tr("Restart", zh: "重启"), systemImage: "arrow.clockwise") {
                Task {
                    await controller.restartSession(
                        connectionManager: connectionManager,
                        context: context
                    )
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(Color(red: 0.08, green: 0.10, blue: 0.13))
    }

    private func toolbarIconButton(
        title: String,
        systemImage: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 4) {
                Image(systemName: systemImage)
                    .font(.system(size: 11, weight: .semibold))
                Text(title)
                    .font(.system(size: 11, weight: .medium))
            }
            .foregroundStyle(Color.white.opacity(0.82))
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(Color.white.opacity(0.08))
            )
        }
        .buttonStyle(.plain)
    }

    private var terminalScrollbackCanvas: some View {
        GeometryReader { viewportGeo in
            ScrollViewReader { proxy in
                ScrollView([.vertical, .horizontal], showsIndicators: true) {
                    LazyVStack(alignment: .leading, spacing: 2) {
                        ForEach(controller.lines) { line in
                            Text(Self.attributedLine(line))
                                .font(.system(size: 13, design: .monospaced))
                                .fixedSize(horizontal: true, vertical: false)
                                .textSelection(.enabled)
                                .frame(minWidth: max(0, viewportGeo.size.width - 20), alignment: .leading)
                        }

                        Color.clear
                            .frame(height: 1)
                            .id(Self.bottomAnchorId)
                            .background(
                                GeometryReader { anchorGeo in
                                    Color.clear.preference(
                                        key: TerminalBottomAnchorMaxYKey.self,
                                        value: anchorGeo.frame(in: .named("cobyte-terminal-scroll")).maxY
                                    )
                                }
                            )
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                }
                .coordinateSpace(name: "cobyte-terminal-scroll")
                .onPreferenceChange(TerminalBottomAnchorMaxYKey.self) { bottomMaxY in
                    let height = viewportGeo.size.height
                    guard height > 0 else { return }
                    let distanceFromBottom = bottomMaxY - height
                    let pinned = distanceFromBottom <= 80.0
                    if pinned != isPinnedToBottom {
                        isPinnedToBottom = pinned
                    }
                }
                .onChange(of: controller.outputRevision) { _, _ in
                    if isPinnedToBottom {
                        proxy.scrollTo(Self.bottomAnchorId, anchor: .bottom)
                    }
                }
                .onChange(of: isPinnedToBottom) { _, pinned in
                    if pinned {
                        withAnimation(.easeOut(duration: 0.16)) {
                            proxy.scrollTo(Self.bottomAnchorId, anchor: .bottom)
                        }
                    }
                }
                .onAppear {
                    updateEstimatedPTYSize(viewportGeo.size)
                }
                .onChange(of: viewportGeo.size) { _, newSize in
                    updateEstimatedPTYSize(newSize)
                }
            }
        }
        .background(Self.terminalBackground)
    }

    private var keyboardInputStrip: some View {
        HStack(spacing: 8) {
            Text("$")
                .font(.system(size: 13, weight: .bold, design: .monospaced))
                .foregroundStyle(Color(red: 0.35, green: 0.80, blue: 0.45))

            TextField(L10n.tr("Type command or key...", zh: "输入命令或按键…"), text: $inputDraft)
                .font(.system(size: 13, design: .monospaced))
                .foregroundStyle(.white)
                .autocorrectionDisabled(true)
                #if os(iOS)
                .textInputAutocapitalization(.never)
                .keyboardType(.asciiCapable)
                .submitLabel(.send)
                #endif
                .focused($isInputFocused)
                .onChange(of: inputDraft) { oldValue, newValue in
                    // Intercept single character input immediately when Ctrl or Alt modifier is armed/locked.
                    guard controller.ctrlState.isActive || controller.altState.isActive else { return }
                    guard newValue.count == oldValue.count + 1, let typedChar = newValue.last else { return }
                    inputDraft = oldValue
                    Task {
                        await controller.sendInput(
                            String(typedChar),
                            connectionManager: connectionManager,
                            context: context,
                            applyModifiers: true
                        )
                    }
                }
                .onSubmit {
                    submitInputDraft()
                }

            Button {
                submitInputDraft()
            } label: {
                Image(systemName: "return")
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(.white)
                    .frame(width: 32, height: 28)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(Color.accentColor.opacity(0.85))
                    )
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L10n.tr("Send Command", zh: "发送命令"))
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(Color(red: 0.09, green: 0.11, blue: 0.15))
    }

    // MARK: - Helpers

    private var statusDotColor: Color {
        if controller.isRunning {
            return Color(red: 0.25, green: 0.82, blue: 0.42)
        }
        if controller.isConnecting {
            return Color.orange
        }
        if let code = controller.exitCode, code != 0 {
            return Color.red
        }
        return Color.gray
    }

    private var shortCwdLabel: String {
        let fallback = L10n.tr("Terminal", zh: "终端")
        let raw = controller.sessionCwd ?? context.worktreePath ?? context.projectTitle ?? fallback
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return fallback }
        let components = trimmed.split(whereSeparator: { $0 == "/" || $0 == "\\" })
        if components.count >= 2 {
            return components.suffix(2).joined(separator: "/")
        }
        return trimmed
    }

    private func submitInputDraft() {
        let draft = inputDraft
        inputDraft = ""
        Task {
            if draft.isEmpty {
                await controller.sendSpecialKey(
                    .enter,
                    connectionManager: connectionManager,
                    context: context
                )
            } else {
                await controller.sendInput(
                    "\(draft)\n",
                    connectionManager: connectionManager,
                    context: context,
                    applyModifiers: false
                )
            }
        }
    }

    private func updateEstimatedPTYSize(_ size: CGSize) {
        guard size.width > 80, size.height > 80 else { return }
        // Approximate 13pt SF Mono metrics (~7.8pt advance width, ~17pt line height).
        let estimatedCols = max(40, Int((size.width - 20) / 7.8))
        let estimatedRows = max(10, Int((size.height - 16) / 17.0))
        Task {
            await controller.resize(
                cols: estimatedCols,
                rows: estimatedRows,
                connectionManager: connectionManager
            )
        }
    }

    private static func attributedLine(_ line: TerminalLine) -> AttributedString {
        guard !line.runs.isEmpty else {
            return AttributedString(" ")
        }
        var combined = AttributedString()
        for run in line.runs {
            var segment = AttributedString(run.text)
            let fg = run.style.effectiveForeground.rgbComponents
            let opacity = run.style.isDim ? 0.62 : 1.0
            segment.foregroundColor = Color(red: fg.r, green: fg.g, blue: fg.b).opacity(opacity)

            if let bgColor = run.style.effectiveBackground {
                let bg = bgColor.rgbComponents
                segment.backgroundColor = Color(red: bg.r, green: bg.g, blue: bg.b)
            }
            if run.style.isBold {
                segment.inlinePresentationIntent = .stronglyEmphasized
            }
            if run.style.isItalic {
                if let existing = segment.inlinePresentationIntent {
                    segment.inlinePresentationIntent = existing.union(.emphasized)
                } else {
                    segment.inlinePresentationIntent = .emphasized
                }
            }
            if run.style.isUnderline {
                segment.underlineStyle = .single
            }
            combined.append(segment)
        }
        return combined
    }
}

private struct TerminalBottomAnchorMaxYKey: PreferenceKey {
    static var defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = nextValue()
    }
}
