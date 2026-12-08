import CoByteCore
@testable import CoBytePluginUI
import XCTest

final class WebCoreBridgeProtocolTests: XCTestCase {
    func testParseBridgeReady() throws {
        let fromDict = try WebCoreBridgeProtocol.parseInboundMessage(from: ["type": "bridge.ready"])
        XCTAssertEqual(fromDict, .bridgeReady)

        let fromJSON = try WebCoreBridgeProtocol.parseInboundMessage(from: Data("{\"type\":\"bridge.ready\"}".utf8))
        XCTAssertEqual(fromJSON, .bridgeReady)
    }

    func testParseGatewayOpWithTypedParamsAndCommandId() throws {
        let validUUID = "550e8400-e29b-41d4-a716-446655440000"
        let rawBody: [String: Any] = [
            "type": "gateway.op",
            "requestId": "req-42",
            "op": "git.ops",
            "params": [
                "action": "status",
                "projectId": "proj-1",
                "staged": true,
                "limit": 50,
                "paths": ["ios/Package.swift"],
                "commandId": validUUID,
                "afterSequence": 128,
            ] as [String: Any],
        ]

        let message = try WebCoreBridgeProtocol.parseInboundMessage(from: rawBody)
        guard case .gatewayOp(let request) = message else {
            XCTFail("Expected .gatewayOp message")
            return
        }
        XCTAssertEqual(request.requestId, "req-42")
        XCTAssertEqual(request.op, "git.ops")
        XCTAssertEqual(request.commandId, validUUID)
        XCTAssertEqual(request.afterSequence, 128)
        XCTAssertEqual(request.params["action"], .string("status"))
        XCTAssertEqual(request.params["projectId"], .string("proj-1"))
        XCTAssertEqual(request.params["staged"], .bool(true))
        XCTAssertEqual(request.params["limit"], .int(50))
        XCTAssertEqual(request.params["paths"], .array([.string("ios/Package.swift")]))
        XCTAssertNil(request.params["commandId"])
        XCTAssertNil(request.params["afterSequence"])
    }

    func testParseWorkbenchCite() throws {
        let rawBody: [String: Any] = [
            "type": "workbench.cite",
            "filePath": "ios/Sources/CoBytePluginUI/CoBytePluginUI.swift",
            "startLine": 12,
            "endLine": 28,
            "snippet": "public struct CoByteWorkbenchHostView: View",
        ]

        let message = try WebCoreBridgeProtocol.parseInboundMessage(from: rawBody)
        XCTAssertEqual(
            message,
            .cite(
                CoByteWorkbenchCitation(
                    filePath: "ios/Sources/CoBytePluginUI/CoBytePluginUI.swift",
                    startLine: 12,
                    endLine: 28,
                    snippet: "public struct CoByteWorkbenchHostView: View"
                )
            )
        )
    }

    func testParseWorkbenchQuickLookAndRejectEmptyTarget() throws {
        let validBody: [String: Any] = [
            "type": "workbench.quickLook",
            "projectId": "proj-1",
            "worktreePath": "/Users/dev/repo",
            "filePath": "docs/spec.pdf",
            "fileName": "spec.pdf",
            "mimeType": "application/pdf",
        ]
        let parsed = try WebCoreBridgeProtocol.parseInboundMessage(from: validBody)
        XCTAssertEqual(
            parsed,
            .quickLook(
                WebCoreQuickLookRequest(
                    projectId: "proj-1",
                    worktreePath: "/Users/dev/repo",
                    filePath: "docs/spec.pdf",
                    attachmentId: nil,
                    fileName: "spec.pdf",
                    mimeType: "application/pdf"
                )
            )
        )

        XCTAssertThrowsError(
            try WebCoreBridgeProtocol.parseInboundMessage(from: ["type": "workbench.quickLook", "fileName": "empty.pdf"])
        )
    }

    func testParseSetDetentAndClose() throws {
        let detent = try WebCoreBridgeProtocol.parseInboundMessage(from: [
            "type": "workbench.setDetent",
            "detentLevel": "large",
        ])
        XCTAssertEqual(detent, .setDetent(.large))

        let close = try WebCoreBridgeProtocol.parseInboundMessage(from: ["type": "workbench.close"])
        XCTAssertEqual(close, .close)

        XCTAssertThrowsError(
            try WebCoreBridgeProtocol.parseInboundMessage(from: [
                "type": "workbench.setDetent",
                "detentLevel": "fullscreen",
            ])
        )
    }

    func testEncodeContextUpdateRoundTrip() throws {
        let context = CoByteWorkbenchContext(
            projectId: "proj-1",
            projectTitle: "CoByte",
            worktreePath: "/Users/dev/cobyte",
            branch: "feat/ios-full-cockpit",
            threadId: "thread-99",
            initialFilePath: "README.md",
            initialHtmlPayload: "<h1>Hello</h1>"
        )
        let payload = WebCoreContextUpdatePayload(
            activeTab: .gitDiff,
            detentLevel: .half,
            context: context,
            connectionLabel: "LAN 4ms",
            isOnline: true
        )

        let data = try WebCoreBridgeProtocol.encodeContextUpdate(payload)
        let decoded = try JSONDecoder().decode(WebCoreContextUpdatePayload.self, from: data)
        XCTAssertEqual(decoded.type, "context.update")
        XCTAssertEqual(decoded.activeTab, "gitDiff")
        XCTAssertEqual(decoded.detentLevel, "half")
        XCTAssertEqual(decoded.projectId, "proj-1")
        XCTAssertEqual(decoded.projectTitle, "CoByte")
        XCTAssertEqual(decoded.worktreePath, "/Users/dev/cobyte")
        XCTAssertEqual(decoded.branch, "feat/ios-full-cockpit")
        XCTAssertEqual(decoded.threadId, "thread-99")
        XCTAssertEqual(decoded.initialFilePath, "README.md")
        XCTAssertEqual(decoded.initialHtmlPayload, "<h1>Hello</h1>")
        XCTAssertEqual(decoded.connectionLabel, "LAN 4ms")
        XCTAssertTrue(decoded.isOnline)

        // Verify nil optionals serialize as explicit JSON null so WebCore clears stale context fields.
        let clearedPayload = WebCoreContextUpdatePayload(
            activeTab: .files,
            detentLevel: .large,
            context: CoByteWorkbenchContext(projectId: "proj-2"),
            connectionLabel: "Relay 24ms",
            isOnline: true
        )
        let clearedData = try WebCoreBridgeProtocol.encodeContextUpdate(clearedPayload)
        let clearedJSON = try XCTUnwrap(String(data: clearedData, encoding: .utf8))
        XCTAssertTrue(clearedJSON.contains("\"initialHtmlPayload\":null"))
        XCTAssertTrue(clearedJSON.contains("\"initialFilePath\":null"))
        XCTAssertTrue(clearedJSON.contains("\"branch\":null"))
    }

    func testEncodeBridgeSuccessAndErrorRepliesAndReceiveScript() throws {
        let rawGatewayJSON = Data("{\"ok\":true,\"branch\":\"main\",\"ahead\":2,\"files\":[{\"path\":\"a.swift\"}]}".utf8)
        let successData = try WebCoreBridgeProtocol.encodeBridgeSuccessReply(
            requestId: "req-7",
            rawResultData: rawGatewayJSON
        )
        let decodedSuccess = try JSONDecoder().decode(WebCoreBridgeReplyPayload.self, from: successData)
        XCTAssertEqual(decodedSuccess.type, "bridge.reply")
        XCTAssertEqual(decodedSuccess.requestId, "req-7")
        XCTAssertTrue(decodedSuccess.ok)
        XCTAssertNil(decodedSuccess.error)
        guard case .object(let resultMap)? = decodedSuccess.result else {
            XCTFail("Expected object result")
            return
        }
        XCTAssertEqual(resultMap["branch"], .string("main"))
        XCTAssertEqual(resultMap["ahead"], .uint(2))

        let errorData = try WebCoreBridgeProtocol.encodeBridgeErrorReply(
            requestId: "req-8",
            error: "Connection dropped\u{2028}please retry"
        )
        let decodedError = try JSONDecoder().decode(WebCoreBridgeReplyPayload.self, from: errorData)
        XCTAssertEqual(decodedError.type, "bridge.reply")
        XCTAssertEqual(decodedError.requestId, "req-8")
        XCTAssertFalse(decodedError.ok)
        XCTAssertNil(decodedError.result)
        XCTAssertEqual(decodedError.error, "Connection dropped\u{2028}please retry")

        let script = try WebCoreBridgeProtocol.makeReceiveScript(jsonData: errorData)
        XCTAssertTrue(script.hasPrefix("window.__COBYTE_IOS_RECEIVE__ && window.__COBYTE_IOS_RECEIVE__("))
        XCTAssertFalse(script.contains("\u{2028}"))
        XCTAssertTrue(script.contains("\\u2028"))
    }

    func testNavigationSandboxPolicyAndQuickLookFileSanitization() {
        let root = URL(fileURLWithPath: "/Bundle/Resources/WebCore", isDirectory: true)
        let validIndex = URL(fileURLWithPath: "/Bundle/Resources/WebCore/ios-embed.html")
        let validNestedAsset = URL(fileURLWithPath: "/Bundle/Resources/WebCore/assets/app.js")
        let traversalEscape = URL(fileURLWithPath: "/Bundle/Resources/WebCore/../secret.txt")
        let siblingPrefixTrick = URL(fileURLWithPath: "/Bundle/Resources/WebCore-evil/index.html")
        let externalURL = URL(string: "https://example.com")!

        XCTAssertTrue(WebCoreNavigationPolicy.isAllowedLocalURL(validIndex, allowedRoot: root))
        XCTAssertTrue(WebCoreNavigationPolicy.isAllowedLocalURL(validNestedAsset, allowedRoot: root))
        XCTAssertTrue(WebCoreNavigationPolicy.isAllowedLocalURL(URL(string: "about:blank"), allowedRoot: root))
        XCTAssertTrue(WebCoreNavigationPolicy.isAllowedLocalURL(URL(string: "about:srcdoc"), allowedRoot: root))

        XCTAssertFalse(WebCoreNavigationPolicy.isAllowedLocalURL(traversalEscape, allowedRoot: root))
        XCTAssertFalse(WebCoreNavigationPolicy.isAllowedLocalURL(siblingPrefixTrick, allowedRoot: root))
        XCTAssertFalse(WebCoreNavigationPolicy.isAllowedLocalURL(externalURL, allowedRoot: root))
        XCTAssertTrue(WebCoreNavigationPolicy.isExternalBrowserURL(externalURL))

        XCTAssertEqual(
            NativeQuickLookCoordinator.sanitizeFileName("../../report", mimeType: "application/pdf"),
            "report.pdf"
        )
        XCTAssertEqual(
            NativeQuickLookCoordinator.sanitizeFileName("diagram.png", mimeType: "image/png"),
            "diagram.png"
        )
    }
}
