import CoByteCore
import Foundation

#if canImport(CoreFoundation)
import CoreFoundation
#endif

/// Errors produced while parsing or encoding `cobyteBridge` WebCore messages.
public enum WebCoreBridgeProtocolError: Swift.Error, Equatable, Sendable, CoByteLocalizableError {
    case invalidEnvelope(LocalizedText)
    case invalidPayload(LocalizedText)
    case unsupportedMessageType(String)
    case missingField(String)
    case invalidDetentLevel(String)
    case encodingFailed(LocalizedText)

    public func errorDescription(in locale: ResolvedAppLocale) -> String {
        switch self {
        case .invalidEnvelope(let detail):
            return L10n.tr(
                "Invalid cobyteBridge message envelope: \(detail.en)",
                zh: "无效的 cobyteBridge 消息封装：\(detail.zh)",
                locale: locale
            )
        case .invalidPayload(let detail):
            return L10n.tr(
                "Invalid cobyteBridge payload: \(detail.en)",
                zh: "无效的 cobyteBridge 消息负载：\(detail.zh)",
                locale: locale
            )
        case .unsupportedMessageType(let type):
            return L10n.tr(
                "Unsupported cobyteBridge message type: \(type)",
                zh: "不支持的 cobyteBridge 消息类型：\(type)",
                locale: locale
            )
        case .missingField(let field):
            return L10n.tr(
                "Missing required cobyteBridge field: \(field)",
                zh: "缺少必填的 cobyteBridge 字段：\(field)",
                locale: locale
            )
        case .invalidDetentLevel(let raw):
            return L10n.tr(
                "Invalid detent level: \(raw)",
                zh: "无效的面板展开高度：\(raw)",
                locale: locale
            )
        case .encodingFailed(let detail):
            return L10n.tr(
                "Failed to encode cobyteBridge payload: \(detail.en)",
                zh: "编码 cobyteBridge 负载失败：\(detail.zh)",
                locale: locale
            )
        }
    }
}

/// Inbound `gateway.op` RPC request forwarded from the sandboxed WebCore bundle to `RelayClientConnector`.
public struct WebCoreGatewayOpRequest: Equatable, Sendable {
    public let requestId: String
    public let op: String
    public let params: [String: RelayJSONValue]
    public let commandId: String?
    public let afterSequence: UInt64?

    public init(
        requestId: String,
        op: String,
        params: [String: RelayJSONValue] = [:],
        commandId: String? = nil,
        afterSequence: UInt64? = nil
    ) {
        self.requestId = requestId
        self.op = op
        self.params = params
        self.commandId = commandId
        self.afterSequence = afterSequence
    }
}

/// Inbound `workbench.quickLook` request to open a workspace file or attachment in native Quick Look.
public struct WebCoreQuickLookRequest: Codable, Equatable, Hashable, Sendable {
    public let projectId: String?
    public let worktreePath: String?
    public let filePath: String?
    public let attachmentId: String?
    public let fileName: String?
    public let mimeType: String?

    public init(
        projectId: String? = nil,
        worktreePath: String? = nil,
        filePath: String? = nil,
        attachmentId: String? = nil,
        fileName: String? = nil,
        mimeType: String? = nil
    ) {
        self.projectId = projectId
        self.worktreePath = worktreePath
        self.filePath = filePath
        self.attachmentId = attachmentId
        self.fileName = fileName
        self.mimeType = mimeType
    }
}

/// Parsed inbound message posted by WebCore via `window.webkit.messageHandlers.cobyteBridge.postMessage(...)`.
public enum WebCoreInboundMessage: Equatable, Sendable {
    case bridgeReady
    case gatewayOp(WebCoreGatewayOpRequest)
    case cite(CoByteWorkbenchCitation)
    case quickLook(WebCoreQuickLookRequest)
    case setDetent(CoByteSheetDetentLevel)
    case close
}

/// Outbound `context.update` payload pushed to `window.__COBYTE_IOS_RECEIVE__(...)`.
public struct WebCoreContextUpdatePayload: Codable, Equatable, Sendable {
    public let type: String
    public let activeTab: String
    public let detentLevel: String
    public let projectId: String?
    public let projectTitle: String?
    public let worktreePath: String?
    public let branch: String?
    public let threadId: String?
    public let initialFilePath: String?
    public let initialHtmlPayload: String?
    public let connectionLabel: String
    public let isOnline: Bool
    public let locale: String?

    public init(
        activeTab: CoByteWorkbenchTab,
        detentLevel: CoByteSheetDetentLevel,
        context: CoByteWorkbenchContext,
        connectionLabel: String,
        isOnline: Bool,
        locale: String? = nil
    ) {
        self.type = "context.update"
        self.activeTab = activeTab.rawValue
        self.detentLevel = detentLevel.rawValue
        self.projectId = context.projectId
        self.projectTitle = context.projectTitle
        self.worktreePath = context.worktreePath
        self.branch = context.branch
        self.threadId = context.threadId
        self.initialFilePath = context.initialFilePath
        self.initialHtmlPayload = context.initialHtmlPayload
        self.connectionLabel = connectionLabel
        self.isOnline = isOnline
        self.locale = locale ?? context.locale
    }

    private init(
        type: String,
        activeTab: String,
        detentLevel: String,
        projectId: String?,
        projectTitle: String?,
        worktreePath: String?,
        branch: String?,
        threadId: String?,
        initialFilePath: String?,
        initialHtmlPayload: String?,
        connectionLabel: String,
        isOnline: Bool,
        locale: String?
    ) {
        self.type = type
        self.activeTab = activeTab
        self.detentLevel = detentLevel
        self.projectId = projectId
        self.projectTitle = projectTitle
        self.worktreePath = worktreePath
        self.branch = branch
        self.threadId = threadId
        self.initialFilePath = initialFilePath
        self.initialHtmlPayload = initialHtmlPayload
        self.connectionLabel = connectionLabel
        self.isOnline = isOnline
        self.locale = locale
    }

    public func withLocale(_ nextLocale: String) -> WebCoreContextUpdatePayload {
        WebCoreContextUpdatePayload(
            type: type,
            activeTab: activeTab,
            detentLevel: detentLevel,
            projectId: projectId,
            projectTitle: projectTitle,
            worktreePath: worktreePath,
            branch: branch,
            threadId: threadId,
            initialFilePath: initialFilePath,
            initialHtmlPayload: initialHtmlPayload,
            connectionLabel: connectionLabel,
            isOnline: isOnline,
            locale: nextLocale
        )
    }

    enum CodingKeys: String, CodingKey {
        case type
        case activeTab
        case detentLevel
        case projectId
        case projectTitle
        case worktreePath
        case branch
        case threadId
        case initialFilePath
        case initialHtmlPayload
        case connectionLabel
        case isOnline
        case locale
    }

    /// Encodes `nil` optional fields as explicit JSON `null` so WebCore `applyContextUpdate` clears stale values.
    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(type, forKey: .type)
        try container.encode(activeTab, forKey: .activeTab)
        try container.encode(detentLevel, forKey: .detentLevel)
        try container.encode(projectId, forKey: .projectId)
        try container.encode(projectTitle, forKey: .projectTitle)
        try container.encode(worktreePath, forKey: .worktreePath)
        try container.encode(branch, forKey: .branch)
        try container.encode(threadId, forKey: .threadId)
        try container.encode(initialFilePath, forKey: .initialFilePath)
        try container.encode(initialHtmlPayload, forKey: .initialHtmlPayload)
        try container.encode(connectionLabel, forKey: .connectionLabel)
        try container.encode(isOnline, forKey: .isOnline)
        try container.encode(locale, forKey: .locale)
    }
}

/// Outbound `bridge.reply` payload pushed to `window.__COBYTE_IOS_RECEIVE__(...)`.
public struct WebCoreBridgeReplyPayload: Codable, Equatable, Sendable {
    public let type: String
    public let requestId: String
    public let ok: Bool
    public let result: RelayJSONValue?
    public let error: String?

    public init(
        requestId: String,
        ok: Bool,
        result: RelayJSONValue? = nil,
        error: String? = nil
    ) {
        self.type = "bridge.reply"
        self.requestId = requestId
        self.ok = ok
        self.result = result
        self.error = error
    }
}

/// Codec and constants defining the exact JS <-> Swift `cobyteBridge` contract shared with Phase 3A WebCore.
public enum WebCoreBridgeProtocol {
    public static let messageHandlerName = "cobyteBridge"
    public static let receiveFunctionName = "__COBYTE_IOS_RECEIVE__"
    public static let envBootstrapScript =
        "window.__COBYTE_IOS_ENV__ = { platform: \"ios-native-cockpit\", version: \"1.0\" };"

    /// Builds the initial `window.__COBYTE_IOS_ENV__` bootstrap script including the active resolved app locale.
    public static func makeEnvBootstrapScript(locale: String) -> String {
        let escapedLocale = (try? encodeJSONStringFragment(locale)) ?? "\"en\""
        return "window.__COBYTE_IOS_ENV__ = { platform: \"ios-native-cockpit\", version: \"1.0\", locale: \(escapedLocale) };"
    }

    /// Parses a `WKScriptMessage.body` dictionary (or JSON string) into a strongly-typed `WebCoreInboundMessage`.
    public static func parseInboundMessage(from rawBody: Any) throws -> WebCoreInboundMessage {
        if let jsonString = rawBody as? String {
            return try parseInboundMessage(from: Data(jsonString.utf8))
        }
        guard let dictionary = rawBody as? [String: Any] else {
            throw WebCoreBridgeProtocolError.invalidEnvelope(
                LocalizedText("Expected JSON object dictionary.", zh: "期望 JSON 对象字典。")
            )
        }
        let jsonObject = convertDictionaryToRelayJSON(dictionary)
        return try parseInboundObject(jsonObject)
    }

    /// Parses UTF-8 JSON bytes into a strongly-typed `WebCoreInboundMessage`.
    public static func parseInboundMessage(from data: Data) throws -> WebCoreInboundMessage {
        let decoded: RelayJSONValue
        do {
            decoded = try JSONDecoder().decode(RelayJSONValue.self, from: data)
        } catch {
            throw WebCoreBridgeProtocolError.invalidEnvelope(.fromError(error))
        }
        guard case .object(let object) = decoded else {
            throw WebCoreBridgeProtocolError.invalidEnvelope(
                LocalizedText("Top-level payload must be a JSON object.", zh: "顶层负载必须是 JSON 对象。")
            )
        }
        return try parseInboundObject(object)
    }

    /// Parses a `RelayJSONValue` dictionary into a strongly-typed `WebCoreInboundMessage`.
    public static func parseInboundObject(
        _ object: [String: RelayJSONValue]
    ) throws -> WebCoreInboundMessage {
        guard let type = stringValue(object["type"]), !type.isEmpty else {
            throw WebCoreBridgeProtocolError.missingField("type")
        }

        switch type {
        case "bridge.ready":
            return .bridgeReady

        case "gateway.op":
            guard let requestId = stringValue(object["requestId"]), !requestId.isEmpty else {
                throw WebCoreBridgeProtocolError.missingField("requestId")
            }
            guard let op = stringValue(object["op"]), !op.isEmpty else {
                throw WebCoreBridgeProtocolError.missingField("op")
            }
            var params: [String: RelayJSONValue] = [:]
            if let rawParams = object["params"] {
                guard case .object(let map) = rawParams else {
                    throw WebCoreBridgeProtocolError.invalidEnvelope(
                        LocalizedText("gateway.op params must be an object.", zh: "gateway.op 的 params 必须是对象。")
                    )
                }
                params = map
            }

            // Extract optional commandId / afterSequence cleanly so RelayClientConnector validates & deduplicates.
            var resolvedCommandId = stringValue(object["commandId"])
            if resolvedCommandId == nil, let nested = stringValue(params["commandId"]) {
                resolvedCommandId = nested
                params.removeValue(forKey: "commandId")
            }
            if let candidate = resolvedCommandId, !isValidUUIDv4(candidate) {
                // Keep non-UUID custom strings inside params rather than throwing client-side invalidCommandId.
                params["commandId"] = .string(candidate)
                resolvedCommandId = nil
            }

            var resolvedAfterSequence: UInt64?
            if let rawAfterSequence = object["afterSequence"] {
                if rawAfterSequence != .null {
                    guard let parsed = uint64Value(rawAfterSequence) else {
                        throw WebCoreBridgeProtocolError.invalidPayload(
                            LocalizedText(
                                "gateway.op afterSequence must be an exact non-negative UInt64.",
                                zh: "gateway.op 的 afterSequence 必须是非负整数（UInt64）。"
                            )
                        )
                    }
                    resolvedAfterSequence = parsed
                }
            } else if let rawNestedAfterSequence = params["afterSequence"] {
                if rawNestedAfterSequence != .null {
                    guard let parsed = uint64Value(rawNestedAfterSequence) else {
                        throw WebCoreBridgeProtocolError.invalidPayload(
                            LocalizedText(
                                "gateway.op afterSequence must be an exact non-negative UInt64.",
                                zh: "gateway.op 的 afterSequence 必须是非负整数（UInt64）。"
                            )
                        )
                    }
                    resolvedAfterSequence = parsed
                }
                params.removeValue(forKey: "afterSequence")
            }

            return .gatewayOp(
                WebCoreGatewayOpRequest(
                    requestId: requestId,
                    op: op,
                    params: params,
                    commandId: resolvedCommandId,
                    afterSequence: resolvedAfterSequence
                )
            )

        case "workbench.cite":
            guard let filePath = stringValue(object["filePath"]), !filePath.isEmpty else {
                throw WebCoreBridgeProtocolError.missingField("filePath")
            }
            let startLine: Int?
            if let rawStartLine = object["startLine"], rawStartLine != .null {
                guard let parsed = intValue(rawStartLine), parsed >= 1 else {
                    throw WebCoreBridgeProtocolError.invalidPayload(
                        LocalizedText(
                            "workbench.cite startLine must be an exact integer >= 1.",
                            zh: "workbench.cite 的 startLine 必须是大于等于 1 的整数。"
                        )
                    )
                }
                startLine = parsed
            } else {
                startLine = nil
            }
            let endLine: Int?
            if let rawEndLine = object["endLine"], rawEndLine != .null {
                guard let parsed = intValue(rawEndLine), parsed >= 1 else {
                    throw WebCoreBridgeProtocolError.invalidPayload(
                        LocalizedText(
                            "workbench.cite endLine must be an exact integer >= 1.",
                            zh: "workbench.cite 的 endLine 必须是大于等于 1 的整数。"
                        )
                    )
                }
                endLine = parsed
            } else {
                endLine = nil
            }
            let snippet = stringValue(object["snippet"])
            return .cite(
                CoByteWorkbenchCitation(
                    filePath: filePath,
                    startLine: startLine,
                    endLine: endLine,
                    snippet: snippet
                )
            )

        case "workbench.quickLook":
            let request = WebCoreQuickLookRequest(
                projectId: nonEmptyStringValue(object["projectId"]),
                worktreePath: nonEmptyStringValue(object["worktreePath"]),
                filePath: nonEmptyStringValue(object["filePath"]),
                attachmentId: nonEmptyStringValue(object["attachmentId"]),
                fileName: nonEmptyStringValue(object["fileName"]),
                mimeType: nonEmptyStringValue(object["mimeType"])
            )
            guard request.filePath != nil || request.attachmentId != nil else {
                throw WebCoreBridgeProtocolError.missingField("filePath or attachmentId")
            }
            return .quickLook(request)

        case "workbench.setDetent":
            guard let rawLevel = nonEmptyStringValue(object["detentLevel"])
                ?? nonEmptyStringValue(object["detent"])
                ?? nonEmptyStringValue(object["level"])
            else {
                throw WebCoreBridgeProtocolError.missingField("detentLevel")
            }
            guard let level = CoByteSheetDetentLevel(rawValue: rawLevel) else {
                throw WebCoreBridgeProtocolError.invalidDetentLevel(rawLevel)
            }
            return .setDetent(level)

        case "workbench.close":
            return .close

        default:
            throw WebCoreBridgeProtocolError.unsupportedMessageType(type)
        }
    }

    /// Encodes a `context.update` payload into compact UTF-8 JSON bytes.
    public static func encodeContextUpdate(_ payload: WebCoreContextUpdatePayload) throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        do {
            return try encoder.encode(payload)
        } catch {
            throw WebCoreBridgeProtocolError.encodingFailed(.fromError(error))
        }
    }

    /// Encodes a successful `bridge.reply` embedding raw decrypted gateway JSON losslessly without re-decoding numbers/keys.
    public static func encodeBridgeSuccessReply(requestId: String, rawResultData: Data) throws -> Data {
        let escapedRequestId = try encodeJSONStringFragment(requestId)
        let resultFragment: String
        let trimmed = rawResultData.isEmpty
            ? ""
            : (String(data: rawResultData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "")

        if trimmed.isEmpty {
            resultFragment = "null"
        } else if (try? JSONSerialization.jsonObject(with: Data(trimmed.utf8), options: [.fragmentsAllowed])) != nil {
            resultFragment = trimmed
        } else {
            resultFragment = try encodeJSONStringFragment(trimmed)
        }

        let json = "{\"type\":\"bridge.reply\",\"requestId\":\(escapedRequestId),\"ok\":true,\"result\":\(resultFragment)}"
        return Data(json.utf8)
    }

    /// Encodes a failed `bridge.reply` payload (`ok: false`).
    public static func encodeBridgeErrorReply(requestId: String, error message: String) throws -> Data {
        let payload = WebCoreBridgeReplyPayload(
            requestId: requestId,
            ok: false,
            result: nil,
            error: message
        )
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        do {
            return try encoder.encode(payload)
        } catch {
            throw WebCoreBridgeProtocolError.encodingFailed(.fromError(error))
        }
    }

    /// Wraps UTF-8 JSON bytes into a safe `evaluateJavaScript` invocation targeting `window.__COBYTE_IOS_RECEIVE__`.
    public static func makeReceiveScript(jsonData: Data) throws -> String {
        guard var jsonString = String(data: jsonData, encoding: .utf8) else {
            throw WebCoreBridgeProtocolError.encodingFailed(
                LocalizedText("Payload is not valid UTF-8.", zh: "负载不是有效的 UTF-8 编码。")
            )
        }
        // Escape JS line/paragraph separators that are valid JSON but break older JS parsers inside inline literals.
        jsonString = jsonString
            .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
            .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
        return "window.\(receiveFunctionName) && window.\(receiveFunctionName)(\(jsonString));"
    }

    // MARK: - Foundation / Obj-C Dictionary <-> RelayJSONValue Conversion

    /// Converts an arbitrary Foundation/WKScriptMessage value into a `Sendable` `RelayJSONValue`.
    public static func convertToRelayJSONValue(_ raw: Any) -> RelayJSONValue {
        if raw is NSNull {
            return .null
        }
        if let string = raw as? String {
            return .string(string)
        }
        #if canImport(CoreFoundation)
        if let number = raw as? NSNumber {
            if CFGetTypeID(number) == CFBooleanGetTypeID() {
                return .bool(number.boolValue)
            }
            if CFNumberIsFloatType(number) {
                return .double(number.doubleValue)
            }
            let doubleVal = number.doubleValue
            if doubleVal >= 0 && doubleVal > Double(Int64.max) {
                return .uint(number.uint64Value)
            }
            return .int(number.int64Value)
        }
        #endif
        if let bool = raw as? Bool {
            return .bool(bool)
        }
        if let int = raw as? Int {
            return .int(Int64(int))
        }
        if let int64 = raw as? Int64 {
            return .int(int64)
        }
        if let uint64 = raw as? UInt64 {
            return .uint(uint64)
        }
        if let double = raw as? Double {
            return .double(double)
        }
        if let array = raw as? [Any] {
            return .array(array.map { convertToRelayJSONValue($0) })
        }
        if let dict = raw as? [String: Any] {
            return .object(convertDictionaryToRelayJSON(dict))
        }
        return .string(String(describing: raw))
    }

    public static func convertDictionaryToRelayJSON(_ dict: [String: Any]) -> [String: RelayJSONValue] {
        var result: [String: RelayJSONValue] = [:]
        result.reserveCapacity(dict.count)
        for (key, value) in dict {
            result[key] = convertToRelayJSONValue(value)
        }
        return result
    }

    // MARK: - Private Helpers

    private static func encodeJSONStringFragment(_ value: String) throws -> String {
        let data = try JSONEncoder().encode([value])
        guard let arrayJSON = String(data: data, encoding: .utf8),
              arrayJSON.hasPrefix("["),
              arrayJSON.hasSuffix("]")
        else {
            throw WebCoreBridgeProtocolError.encodingFailed(
                LocalizedText("Failed to encode string fragment.", zh: "编码字符串片段失败。")
            )
        }
        return String(arrayJSON.dropFirst().dropLast())
    }

    private static func stringValue(_ value: RelayJSONValue?) -> String? {
        guard case .string(let s) = value else { return nil }
        return s
    }

    private static func nonEmptyStringValue(_ value: RelayJSONValue?) -> String? {
        guard case .string(let s) = value else { return nil }
        let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private static func intValue(_ value: RelayJSONValue?) -> Int? {
        switch value {
        case .int(let n):
            return Int(exactly: n)
        case .uint(let n):
            return Int(exactly: n)
        case .double(let d):
            return Int(exactly: d)
        default:
            return nil
        }
    }

    private static func uint64Value(_ value: RelayJSONValue?) -> UInt64? {
        switch value {
        case .uint(let n):
            return n
        case .int(let n):
            return UInt64(exactly: n)
        case .double(let d):
            return UInt64(exactly: d)
        default:
            return nil
        }
    }

    private static func isValidUUIDv4(_ value: String) -> Bool {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let bytes = Array(trimmed.utf8)
        guard bytes.count == 36 else { return false }
        for (index, byte) in bytes.enumerated() {
            switch index {
            case 8, 13, 18, 23:
                guard byte == 0x2D else { return false }
            case 14:
                guard byte == 0x34 else { return false }
            case 19:
                let validVariant = byte == 0x38 || byte == 0x39 || byte == 0x61 || byte == 0x62
                guard validVariant else { return false }
            default:
                let isHex = (byte >= 0x30 && byte <= 0x39) || (byte >= 0x61 && byte <= 0x66)
                guard isHex else { return false }
            }
        }
        return true
    }
}
