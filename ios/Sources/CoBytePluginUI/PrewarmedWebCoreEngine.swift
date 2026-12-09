import CoByteCore
import Combine
import Foundation

#if canImport(WebKit)
import WebKit
#endif

#if os(iOS) && canImport(UIKit)
import UIKit
#elseif os(macOS) && canImport(AppKit)
import AppKit
#endif

/// Pure navigation sandbox helper usable on all platforms (and unit-testable without a live WKWebView).
public enum WebCoreNavigationPolicy {
    /// Returns `true` only for `about:blank`, `about:srcdoc`, or `file://` URLs contained within `allowedRoot`.
    public static func isAllowedLocalURL(_ url: URL?, allowedRoot: URL?) -> Bool {
        guard let url else { return false }
        let scheme = url.scheme?.lowercased()
        if scheme == "about" {
            let lower = url.absoluteString.lowercased()
            return lower == "about:blank" || lower == "about:srcdoc"
        }
        guard scheme == "file", let allowedRoot else {
            return false
        }
        let targetPath = url.standardizedFileURL.path
        let rootPath = allowedRoot.standardizedFileURL.path
        if targetPath == rootPath {
            return true
        }
        let normalizedPrefix = rootPath.hasSuffix("/") ? rootPath : rootPath + "/"
        return targetPath.hasPrefix(normalizedPrefix)
    }

    /// Returns `true` for external `http://` or `https://` links permitted to open in the system browser on explicit user tap.
    public static func isExternalBrowserURL(_ url: URL?) -> Bool {
        guard let scheme = url?.scheme?.lowercased() else { return false }
        return scheme == "http" || scheme == "https"
    }
}

#if canImport(WebKit)

/// Weak forwarding proxy preventing `WKUserContentController` from retaining `PrewarmedWebCoreEngine`.
@MainActor
private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: (any WKScriptMessageHandler)?

    init(target: any WKScriptMessageHandler) {
        self.target = target
        super.init()
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

/// Process-wide pre-warmed sandboxed `WKWebView` engine hosting the bundled CoByte WebCore surfaces
/// (`Git & Diff`, `Files`, `PRs & Issues`, `Preview`, `Control Center`, `Server Settings`, `Artifact`).
@MainActor
public final class PrewarmedWebCoreEngine: NSObject, ObservableObject, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
    public static let shared = PrewarmedWebCoreEngine()

    @Published public private(set) var isPrewarmed: Bool = false
    @Published public private(set) var isBridgeReady: Bool = false
    @Published public private(set) var loadError: LocalizedBannerMessage?

    private var cachedWebView: WKWebView?
    private var loadedEntryURL: URL?
    private var allowedReadAccessRoot: URL?
    private var lastContextPayload: WebCoreContextUpdatePayload?
    private var activeOwnerId: UUID?
    private var inboundHandler: ((WebCoreInboundMessage) -> Void)?
    private var cancellables = Set<AnyCancellable>()

    private override init() {
        super.init()
        NotificationCenter.default.publisher(for: .cobyteLanguageDidChange)
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in
                guard let self, let lastPayload = self.lastContextPayload else { return }
                let resolvedLocale = AppLanguagePreferences.shared.resolvedLocale.rawValue
                self.sendContextUpdate(lastPayload.withLocale(resolvedLocale))
            }
            .store(in: &cancellables)
    }

    /// Returns the shared pre-warmed `WKWebView`, constructing and loading the local bundle if needed.
    public var webView: WKWebView {
        if let existing = cachedWebView {
            return existing
        }
        prewarmIfNeeded()
        return cachedWebView!
    }

    /// Resolves `ios-embed.html` from `Bundle.module` (when `bundle` is `nil`), checking both
    /// `subdirectory: "WebCore"` and root fallback so SwiftPM `.process("Resources")` and XcodeGen
    /// bundle layouts both resolve cleanly.
    nonisolated public static func resolveBundleEntryURL(
        in bundle: Bundle? = nil
    ) -> (entryURL: URL, readAccessURL: URL)? {
        let targetBundle = bundle ?? .module
        let candidateURL = targetBundle.url(
            forResource: "ios-embed",
            withExtension: "html",
            subdirectory: "WebCore"
        ) ?? targetBundle.url(
            forResource: "ios-embed",
            withExtension: "html"
        )

        guard let entryURL = candidateURL else {
            return nil
        }

        let standardizedEntry = entryURL.standardizedFileURL
        let parentDirectory = standardizedEntry.deletingLastPathComponent()
        if let resourceRoot = targetBundle.resourceURL?.standardizedFileURL {
            let rootPrefix = resourceRoot.path.hasSuffix("/") ? resourceRoot.path : resourceRoot.path + "/"
            if standardizedEntry.path.hasPrefix(rootPrefix) {
                return (standardizedEntry, resourceRoot)
            }
        }
        return (standardizedEntry, parentDirectory)
    }

    /// Pre-warms the sandboxed `WKWebView` and loads the local WebCore bundle once.
    public func prewarmIfNeeded() {
        if cachedWebView == nil {
            let configuration = WKWebViewConfiguration()
            let contentController = WKUserContentController()

            let envScript = WKUserScript(
                source: WebCoreBridgeProtocol.makeEnvBootstrapScript(
                    locale: AppLanguagePreferences.shared.resolvedLocale.rawValue
                ),
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            )
            contentController.addUserScript(envScript)
            contentController.add(
                WeakScriptMessageHandler(target: self),
                name: WebCoreBridgeProtocol.messageHandlerName
            )
            configuration.userContentController = contentController

            #if os(iOS)
            configuration.allowsInlineMediaPlayback = true
            configuration.mediaTypesRequiringUserActionForPlayback = []
            #endif

            let created = WKWebView(frame: .zero, configuration: configuration)
            created.navigationDelegate = self
            created.uiDelegate = self

            #if os(iOS) && canImport(UIKit)
            created.isOpaque = false
            created.backgroundColor = .clear
            created.scrollView.backgroundColor = .clear
            created.scrollView.contentInsetAdjustmentBehavior = .never
            #endif

            cachedWebView = created
        }

        guard !isPrewarmed else { return }
        isPrewarmed = true
        loadLocalEntryBundle()
    }

    /// Forces a reload of the bundled `ios-embed.html` (e.g. after WebContent process termination or recovery).
    public func reloadBundle() {
        isBridgeReady = false
        loadLocalEntryBundle()
    }

    /// Binds an active coordinator as the receiver for inbound `cobyteBridge` messages.
    internal func bindOwner(
        id: UUID,
        handler: @escaping (WebCoreInboundMessage) -> Void
    ) {
        activeOwnerId = id
        inboundHandler = handler
        prewarmIfNeeded()
    }

    /// Unbinds a coordinator only if it is still the active owner.
    internal func unbindOwner(id: UUID) {
        guard activeOwnerId == id else { return }
        activeOwnerId = nil
        inboundHandler = nil
    }

    /// Stores the latest workbench context and pushes `context.update` to WebCore immediately if ready.
    public func sendContextUpdate(_ payload: WebCoreContextUpdatePayload) {
        let resolvedPayload = payload.locale == nil
            ? payload.withLocale(AppLanguagePreferences.shared.resolvedLocale.rawValue)
            : payload
        lastContextPayload = resolvedPayload
        guard isBridgeReady else { return }
        if let jsonData = try? WebCoreBridgeProtocol.encodeContextUpdate(resolvedPayload) {
            evaluateReceivePayload(jsonData)
        }
    }

    /// Evaluates `window.__COBYTE_IOS_RECEIVE__(<json>)` on the pre-warmed `WKWebView`.
    public func evaluateReceivePayload(_ jsonData: Data) {
        guard let webView = cachedWebView else { return }
        guard let script = try? WebCoreBridgeProtocol.makeReceiveScript(jsonData: jsonData) else {
            return
        }
        webView.evaluateJavaScript(script, completionHandler: nil)
    }

    // MARK: - Private Bundle Loading

    private func loadLocalEntryBundle() {
        guard let webView = cachedWebView else { return }
        if let resolved = Self.resolveBundleEntryURL() {
            loadedEntryURL = resolved.entryURL
            allowedReadAccessRoot = resolved.readAccessURL
            loadError = nil
            webView.loadFileURL(resolved.entryURL, allowingReadAccessTo: resolved.readAccessURL)
        } else {
            loadedEntryURL = nil
            allowedReadAccessRoot = nil
            loadError = LocalizedBannerMessage(
                "Bundled WebCore asset (ios-embed.html) was not found in CoBytePluginUI resources.",
                zh: "在 CoBytePluginUI 资源中未找到内置的 WebCore 资源（ios-embed.html）。"
            )
            let htmlLang = AppLanguagePreferences.shared.resolvedLocale.rawValue
            let fallbackTitle = L10n.tr("CoByte Workbench Unavailable", zh: "CoByte 工作台不可用")
            let fallbackBody = L10n.tr(
                "Bundled WebCore assets (ios-embed.html) are missing from this build.",
                zh: "当前构建缺少内置的 WebCore 资源（ios-embed.html）。"
            )
            let fallbackHTML = """
            <!doctype html>
            <html lang="\(htmlLang)">
            <head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
            <body style="margin:0;padding:24px;background:#0d1117;color:#c9d1d9;font-family:-apple-system,sans-serif;">
            <h3 style="margin-top:0;">\(fallbackTitle)</h3>
            <p style="opacity:0.75;font-size:14px;">\(fallbackBody)</p>
            </body>
            </html>
            """
            webView.loadHTMLString(fallbackHTML, baseURL: nil)
        }
    }

    // MARK: - WKScriptMessageHandler

    public func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        guard message.name == WebCoreBridgeProtocol.messageHandlerName else { return }
        guard let activeWebView = cachedWebView, message.webView === activeWebView else { return }
        let frameURL = message.frameInfo.request.url ?? (message.frameInfo.isMainFrame ? message.webView?.url : nil)
        guard Self.isTrustedBridgeFrame(
            isMainFrame: message.frameInfo.isMainFrame,
            frameSecurityOriginProtocol: message.frameInfo.securityOrigin.protocol,
            frameURL: frameURL,
            trustedEntryURL: loadedEntryURL
        ) else {
            return
        }
        do {
            let parsed = try WebCoreBridgeProtocol.parseInboundMessage(from: message.body)
            if case .bridgeReady = parsed {
                isBridgeReady = true
                if let lastContextPayload,
                   let data = try? WebCoreBridgeProtocol.encodeContextUpdate(lastContextPayload)
                {
                    evaluateReceivePayload(data)
                }
            }
            inboundHandler?(parsed)
        } catch {
            // If JS sent a malformed gateway.op with a requestId, return a structured bridge.reply error.
            if let dict = message.body as? [String: Any],
               let requestId = dict["requestId"] as? String,
               !requestId.isEmpty,
               let errorData = try? WebCoreBridgeProtocol.encodeBridgeErrorReply(
                   requestId: requestId,
                   error: error.localizedDescription
               )
            {
                evaluateReceivePayload(errorData)
            }
        }
    }

    // MARK: - WKNavigationDelegate (Strict Local Sandbox)

    public func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        let url = navigationAction.request.url
        if WebCoreNavigationPolicy.isAllowedLocalURL(url, allowedRoot: allowedReadAccessRoot) {
            decisionHandler(.allow)
            return
        }

        // Open external http(s) URLs in the system browser only on explicit user link activation.
        if navigationAction.navigationType == .linkActivated,
           WebCoreNavigationPolicy.isExternalBrowserURL(url),
           let externalURL = url
        {
            openExternally(externalURL)
        }
        decisionHandler(.cancel)
    }

    public func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Swift.Error) {
        loadError = LocalizedBannerMessage(error: error)
    }

    public func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Swift.Error) {
        loadError = LocalizedBannerMessage(error: error)
    }

    public func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        loadError = nil
    }

    public func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        // Recover seamlessly if iOS jetsam terminates the background WebContent process.
        isBridgeReady = false
        loadLocalEntryBundle()
    }

    // MARK: - WKUIDelegate

    public func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if navigationAction.navigationType == .linkActivated,
           WebCoreNavigationPolicy.isExternalBrowserURL(navigationAction.request.url),
           let externalURL = navigationAction.request.url
        {
            openExternally(externalURL)
        }
        return nil
    }

    private func openExternally(_ url: URL) {
        #if os(iOS) && canImport(UIKit)
        UIApplication.shared.open(url, options: [:], completionHandler: nil)
        #elseif os(macOS) && canImport(AppKit)
        NSWorkspace.shared.open(url)
        #endif
    }
}

#else

/// Fallback stub when `WebKit` is unavailable on a build target.
@MainActor
public final class PrewarmedWebCoreEngine: ObservableObject {
    public static let shared = PrewarmedWebCoreEngine()
    @Published public private(set) var isPrewarmed: Bool = false
    @Published public private(set) var isBridgeReady: Bool = false
    @Published public private(set) var loadError: LocalizedBannerMessage? = LocalizedBannerMessage(
        "WebKit is unavailable on this platform.",
        zh: "当前平台不支持 WebKit。"
    )

    private init() {}
    public func prewarmIfNeeded() {}
    public func reloadBundle() {}
    public func sendContextUpdate(_ payload: WebCoreContextUpdatePayload) {}
    public func evaluateReceivePayload(_ jsonData: Data) {}
}

#endif

extension PrewarmedWebCoreEngine {
    /// Authoritative frame-origin gate for `cobyteBridge` script messages.
    /// Accepts only top-level messages originating from the exact bundled `file://` entry document,
    /// dropping sandboxed `about:srcdoc` child iframes and any untrusted URLs or origins.
    nonisolated public static func isTrustedBridgeFrame(
        isMainFrame: Bool,
        frameSecurityOriginProtocol: String?,
        frameURL: URL?,
        trustedEntryURL: URL?
    ) -> Bool {
        guard isMainFrame else { return false }
        if let rawProtocol = frameSecurityOriginProtocol?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           !rawProtocol.isEmpty,
           rawProtocol != "file"
        {
            return false
        }
        guard let trustedEntryURL, trustedEntryURL.isFileURL,
              let frameURL, frameURL.isFileURL
        else {
            return false
        }
        return frameURL.standardizedFileURL.path == trustedEntryURL.standardizedFileURL.path
    }
}
