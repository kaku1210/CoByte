import CoByteCore
import Foundation
import SwiftUI

#if canImport(WebKit)
import WebKit
#endif

#if os(iOS) && canImport(UIKit)
import UIKit
#elseif os(macOS) && canImport(AppKit)
import AppKit
#endif

/// Bridges a mounted `CoByteWorkbenchHostView` to the process-wide `PrewarmedWebCoreEngine`:
/// - Routes `gateway.op` requests directly through `RelayClientConnector.sendRequest(op:params:...)` with lossless JSON replies,
/// - Pushes `context.update` whenever tab, detent, context, or connection status changes,
/// - Dispatches `workbench.cite`, `workbench.quickLook`, `workbench.setDetent`, and `workbench.close` back to SwiftUI.
@MainActor
public final class WebCoreBridgeCoordinator: ObservableObject {
    private let ownerId = UUID()
    private let engineOverride: PrewarmedWebCoreEngine?

    private var engine: PrewarmedWebCoreEngine {
        engineOverride ?? PrewarmedWebCoreEngine.shared
    }

    private var connectionManager: AppConnectionManager?
    private var latestContextPayload: WebCoreContextUpdatePayload?
    private var onInsertCitation: (CoByteWorkbenchCitation) -> Void = { _ in }
    private var onQuickLook: (WebCoreQuickLookRequest) -> Void = { _ in }
    private var onSetDetent: (CoByteSheetDetentLevel) -> Void = { _ in }
    private var onClose: () -> Void = {}

    nonisolated public init(engine: PrewarmedWebCoreEngine? = nil) {
        self.engineOverride = engine
    }

    /// Attaches live workbench callbacks and pushes the initial `context.update` payload.
    public func attach(
        connectionManager: AppConnectionManager,
        context: CoByteWorkbenchContext,
        activeTab: CoByteWorkbenchTab,
        detentLevel: CoByteSheetDetentLevel,
        onInsertCitation: @escaping (CoByteWorkbenchCitation) -> Void,
        onQuickLook: @escaping (WebCoreQuickLookRequest) -> Void,
        onSetDetent: @escaping (CoByteSheetDetentLevel) -> Void,
        onClose: @escaping () -> Void
    ) {
        self.connectionManager = connectionManager
        self.onInsertCitation = onInsertCitation
        self.onQuickLook = onQuickLook
        self.onSetDetent = onSetDetent
        self.onClose = onClose

        #if canImport(WebKit)
        engine.bindOwner(id: ownerId) { [weak self] message in
            self?.handleInboundMessage(message)
        }
        #endif

        pushContextUpdate(
            context: context,
            activeTab: activeTab,
            detentLevel: detentLevel,
            status: connectionManager.status
        )
    }

    /// Detaches callbacks when the host view disappears (without tearing down the pre-warmed `WKWebView`).
    public func detach() {
        #if canImport(WebKit)
        engine.unbindOwner(id: ownerId)
        #endif
    }

    /// Pushes an updated `context.update` payload into WebCore whenever workspace/tab/detent/connection state changes.
    public func pushContextUpdate(
        context: CoByteWorkbenchContext,
        activeTab: CoByteWorkbenchTab,
        detentLevel: CoByteSheetDetentLevel,
        status: AppConnectionStatus,
        locale: String? = nil
    ) {
        let payload = WebCoreContextUpdatePayload(
            activeTab: activeTab,
            detentLevel: detentLevel,
            context: context,
            connectionLabel: status.shortLabel,
            isOnline: status.isOnline,
            locale: locale ?? context.locale
        )
        latestContextPayload = payload
        engine.sendContextUpdate(payload)
    }

    // MARK: - Inbound Bridge Dispatch

    private func handleInboundMessage(_ message: WebCoreInboundMessage) {
        switch message {
        case .bridgeReady:
            if let latestContextPayload {
                engine.sendContextUpdate(latestContextPayload)
            }

        case .gatewayOp(let request):
            Task { @MainActor [weak self] in
                await self?.executeGatewayOp(request)
            }

        case .cite(let citation):
            onInsertCitation(citation)

        case .quickLook(let request):
            onQuickLook(request)

        case .setDetent(let level):
            onSetDetent(level)

        case .close:
            onClose()
        }
    }

    private func executeGatewayOp(_ request: WebCoreGatewayOpRequest) async {
        guard let connector = connectionManager?.connector else {
            if let errorData = try? WebCoreBridgeProtocol.encodeBridgeErrorReply(
                requestId: request.requestId,
                error: L10n.tr("Not connected to a CoByte host.", zh: "尚未连接到 CoByte 主机。")
            ) {
                engine.evaluateReceivePayload(errorData)
            }
            return
        }

        do {
            let rawReplyData: Data = try await connector.sendRequest(
                op: request.op,
                params: request.params,
                commandId: request.commandId,
                afterSequence: request.afterSequence
            )
            let replyData = try WebCoreBridgeProtocol.encodeBridgeSuccessReply(
                requestId: request.requestId,
                rawResultData: rawReplyData
            )
            engine.evaluateReceivePayload(replyData)
        } catch {
            if let errorData = try? WebCoreBridgeProtocol.encodeBridgeErrorReply(
                requestId: request.requestId,
                error: error.localizedDescription
            ) {
                engine.evaluateReceivePayload(errorData)
            }
        }
    }
}

/// SwiftUI view hosting the pre-warmed sandboxed `WKWebView` for all non-terminal workbench surfaces.
public struct PrewarmedWebCoreSurfaceView: View {
    @ObservedObject private var engine: PrewarmedWebCoreEngine
    @ObservedObject private var connectionManager: AppConnectionManager
    @ObservedObject private var coordinator: WebCoreBridgeCoordinator
    @ObservedObject private var language = AppLanguageController.shared
    private let context: CoByteWorkbenchContext
    @Binding private var activeTab: CoByteWorkbenchTab
    @Binding private var detentLevel: CoByteSheetDetentLevel
    private let onInsertCitation: (CoByteWorkbenchCitation) -> Void
    private let onQuickLook: (WebCoreQuickLookRequest) -> Void
    private let onClose: () -> Void

    @MainActor
    public init(
        engine: PrewarmedWebCoreEngine? = nil,
        connectionManager: AppConnectionManager,
        coordinator: WebCoreBridgeCoordinator,
        context: CoByteWorkbenchContext,
        activeTab: Binding<CoByteWorkbenchTab>,
        detentLevel: Binding<CoByteSheetDetentLevel>,
        onInsertCitation: @escaping (CoByteWorkbenchCitation) -> Void = { _ in },
        onQuickLook: @escaping (WebCoreQuickLookRequest) -> Void = { _ in },
        onClose: @escaping () -> Void = {}
    ) {
        self.engine = engine ?? PrewarmedWebCoreEngine.shared
        self.connectionManager = connectionManager
        self.coordinator = coordinator
        self.context = context
        self._activeTab = activeTab
        self._detentLevel = detentLevel
        self.onInsertCitation = onInsertCitation
        self.onQuickLook = onQuickLook
        self.onClose = onClose
    }

    public var body: some View {
        ZStack(alignment: .top) {
            #if canImport(WebKit)
            PrewarmedWKWebViewContainer(engine: engine)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            #else
            VStack(spacing: 8) {
                Image(systemName: "exclamationmark.triangle")
                    .font(.title3)
                    .foregroundStyle(.secondary)
                Text(L10n.tr("WebCore preview requires WebKit.", zh: "WebCore 预览需要 WebKit 支持。"))
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            #endif

            if let loadError = engine.loadError {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(.orange)
                    Text(loadError.text(in: language.resolvedLocale))
                        .font(.caption)
                        .lineLimit(2)
                    Spacer()
                    Button(L10n.tr("Reload", zh: "重新加载")) {
                        engine.reloadBundle()
                    }
                    .font(.caption.weight(.semibold))
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(.ultraThinMaterial)
            }
        }
        .onAppear {
            attachAndSync()
        }
        .onDisappear {
            coordinator.detach()
        }
        .onChange(of: activeTab) { _, _ in
            syncContext()
        }
        .onChange(of: detentLevel) { _, _ in
            syncContext()
        }
        .onChange(of: context) { _, _ in
            syncContext()
        }
        .onChange(of: connectionManager.status) { _, _ in
            syncContext()
        }
        .onChange(of: language.resolvedLocale) { _, nextLocale in
            coordinator.pushContextUpdate(
                context: context,
                activeTab: activeTab,
                detentLevel: detentLevel,
                status: connectionManager.status,
                locale: nextLocale.rawValue
            )
        }
    }

    private func attachAndSync() {
        coordinator.attach(
            connectionManager: connectionManager,
            context: context,
            activeTab: activeTab,
            detentLevel: detentLevel,
            onInsertCitation: onInsertCitation,
            onQuickLook: onQuickLook,
            onSetDetent: { nextDetent in
                withAnimation(.spring(response: 0.28, dampingFraction: 0.85)) {
                    detentLevel = nextDetent
                }
            },
            onClose: onClose
        )
    }

    private func syncContext() {
        coordinator.pushContextUpdate(
            context: context,
            activeTab: activeTab,
            detentLevel: detentLevel,
            status: connectionManager.status
        )
    }
}

#if canImport(WebKit) && os(iOS) && canImport(UIKit)
private struct PrewarmedWKWebViewContainer: UIViewRepresentable {
    let engine: PrewarmedWebCoreEngine

    func makeUIView(context: Context) -> UIView {
        let container = UIView(frame: .zero)
        container.backgroundColor = .clear
        attachWebView(to: container)
        return container
    }

    func updateUIView(_ uiView: UIView, context: Context) {
        attachWebView(to: uiView)
    }

    static func dismantleUIView(_ uiView: UIView, coordinator: ()) {
        for subview in uiView.subviews where subview is WKWebView {
            subview.removeFromSuperview()
        }
    }

    private func attachWebView(to container: UIView) {
        let webView = engine.webView
        guard webView.superview !== container else { return }
        webView.removeFromSuperview()
        webView.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(webView)
        NSLayoutConstraint.activate([
            webView.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            webView.topAnchor.constraint(equalTo: container.topAnchor),
            webView.bottomAnchor.constraint(equalTo: container.bottomAnchor),
        ])
    }
}
#elseif canImport(WebKit) && os(macOS) && canImport(AppKit)
private struct PrewarmedWKWebViewContainer: NSViewRepresentable {
    let engine: PrewarmedWebCoreEngine

    func makeNSView(context: Context) -> NSView {
        let container = NSView(frame: .zero)
        attachWebView(to: container)
        return container
    }

    func updateNSView(_ nsView: NSView, context: Context) {
        attachWebView(to: nsView)
    }

    static func dismantleNSView(_ nsView: NSView, coordinator: ()) {
        for subview in nsView.subviews where subview is WKWebView {
            subview.removeFromSuperview()
        }
    }

    private func attachWebView(to container: NSView) {
        let webView = engine.webView
        guard webView.superview !== container else { return }
        webView.removeFromSuperview()
        webView.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(webView)
        NSLayoutConstraint.activate([
            webView.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            webView.topAnchor.constraint(equalTo: container.topAnchor),
            webView.bottomAnchor.constraint(equalTo: container.bottomAnchor),
        ])
    }
}
#endif
