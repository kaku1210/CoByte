import CryptoKit
import Foundation

// RemoteSession and PairResult only hold immutable value/CryptoKit properties.
extension RemoteSession: @unchecked Sendable {}
extension KeyDerivation.PairResult: @unchecked Sendable {}

/// Sendable JSON value used to construct typed `RemoteRequest` operation parameter payloads.
public enum RelayJSONValue: Equatable, Hashable, Sendable {
    case null
    case bool(Bool)
    case int(Int64)
    case uint(UInt64)
    case double(Double)
    case string(String)
    case array([RelayJSONValue])
    case object([String: RelayJSONValue])
}

extension RelayJSONValue: Codable {
    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let boolValue = try? container.decode(Bool.self) {
            self = .bool(boolValue)
        } else if let uintValue = try? container.decode(UInt64.self) {
            self = .uint(uintValue)
        } else if let intValue = try? container.decode(Int64.self) {
            self = .int(intValue)
        } else if let doubleValue = try? container.decode(Double.self) {
            self = .double(doubleValue)
        } else if let stringValue = try? container.decode(String.self) {
            self = .string(stringValue)
        } else if let arrayValue = try? container.decode([RelayJSONValue].self) {
            self = .array(arrayValue)
        } else if let objectValue = try? container.decode([String: RelayJSONValue].self) {
            self = .object(objectValue)
        } else {
            throw DecodingError.dataCorruptedError(
                in: container,
                debugDescription: "Unsupported JSON value in RelayJSONValue."
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null:
            try container.encodeNil()
        case .bool(let value):
            try container.encode(value)
        case .int(let value):
            try container.encode(value)
        case .uint(let value):
            try container.encode(value)
        case .double(let value):
            try container.encode(value)
        case .string(let value):
            try container.encode(value)
        case .array(let value):
            try container.encode(value)
        case .object(let value):
            try container.encode(value)
        }
    }
}

/// Decrypted incremental event emitted from `/v1/remote/events` keyed by monotonic `seq`.
public struct RelayStreamEvent: Equatable, Sendable {
    public let threadId: String
    public let seq: UInt64
    public let payload: Data

    public init(threadId: String, seq: UInt64, payload: Data) {
        self.threadId = threadId
        self.seq = seq
        self.payload = payload
    }

    /// Decodes the event payload as a `RelayStreamEventPayload` (supports both delta and snapshot frames).
    public func decodedPayload() -> RelayStreamEventPayload? {
        try? JSONDecoder().decode(RelayStreamEventPayload.self, from: payload)
    }

    /// Decodes the event payload as an incremental text delta when `kind == "delta"`.
    public func decodedDelta() -> RelayStreamDeltaPayload? {
        guard let decoded = try? JSONDecoder().decode(RelayStreamDeltaPayload.self, from: payload),
              decoded.kind == "delta"
        else {
            return nil
        }
        return decoded
    }

    /// True when this event carries an incremental token/text delta frame (`kind == "delta"`).
    public var isDelta: Bool {
        decodedDelta() != nil
    }

    /// Decodes the event into either an incremental `.delta` or a structural `.snapshot` frame.
    public func decodedFrame() -> RelayDecodedStreamFrame? {
        if let delta = decodedDelta() {
            return .delta(delta)
        }
        if let snapshot = decodedPayload() {
            return .snapshot(snapshot)
        }
        return nil
    }
}

/// Decrypted reply payload returned by the `hb` heartbeat operation.
public struct RelayHeartbeatReply: Codable, Equatable, Sendable {
    public let seq: UInt64
    public let approvalVersion: UInt64?

    enum CodingKeys: String, CodingKey {
        case seq
        case approvalVersion = "av"
    }

    public init(seq: UInt64, approvalVersion: UInt64? = nil) {
        self.seq = seq
        self.approvalVersion = approvalVersion
    }
}

/// Lifecycle state of the connector's paired session.
public enum RelayConnectionState: Equatable, Sendable {
    case unpaired
    case pendingConfirmation(deviceId: String, sas: String)
    case paired(deviceId: String)
}

/// Snapshot of the connector's in-memory command deduplication outbox.
public struct RelayOutboxStats: Equatable, Sendable {
    public let inFlightCount: Int
    public let completedCount: Int

    public init(inFlightCount: Int, completedCount: Int) {
        self.inFlightCount = inFlightCount
        self.completedCount = completedCount
    }
}

/// Transport-level POST request sent to `/v1/remote/exchange` or `/v1/remote/events`.
public struct RelayHTTPRequest: Equatable, Sendable {
    public let url: URL
    public let headers: [String: String]
    public let body: Data
    public let timeout: TimeInterval

    public init(
        url: URL,
        headers: [String: String],
        body: Data,
        timeout: TimeInterval
    ) {
        self.url = url
        self.headers = headers
        self.body = body
        self.timeout = timeout
    }
}

/// Transport-level HTTP response returned from `/v1/remote/exchange`.
public struct RelayHTTPResponse: Equatable, Sendable {
    public let statusCode: Int
    public let headers: [String: String]
    public let body: Data

    public init(statusCode: Int, headers: [String: String] = [:], body: Data) {
        self.statusCode = statusCode
        self.headers = headers
        self.body = body
    }
}

/// Abstraction over `URLSession` / `URLSessionStreamTask` so connectors can be tested deterministically.
public protocol RelayTransport: Sendable {
    func send(_ request: RelayHTTPRequest) async throws -> RelayHTTPResponse
    func openEventStream(
        _ request: RelayHTTPRequest,
        idleTimeout: TimeInterval
    ) async throws -> AsyncThrowingStream<Data, Swift.Error>
}

// MARK: - HTTP/1.1 & SSE Framing Helpers

internal struct HTTPResponseHead: Equatable, Sendable {
    let statusCode: Int
    let headers: [String: String]
    let initialBody: Data
}

internal struct HTTPResponseHeadParser: Sendable {
    static let defaultMaxHeaderBytes = 16_384
    private static let headerDelimiter = Data([0x0D, 0x0A, 0x0D, 0x0A])

    private let maxHeaderBytes: Int
    private var buffer = Data()

    init(maxHeaderBytes: Int = defaultMaxHeaderBytes) {
        self.maxHeaderBytes = maxHeaderBytes
    }

    mutating func append(_ chunk: Data) throws -> HTTPResponseHead? {
        buffer.append(chunk)
        if let delimiterRange = buffer.range(of: Self.headerDelimiter) {
            let headerBytes = Data(buffer[buffer.startIndex..<delimiterRange.lowerBound])
            guard headerBytes.count <= maxHeaderBytes else {
                throw RelayClientConnectorError.malformedResponse(
                    LocalizedText("HTTP response headers exceed limit.", zh: "HTTP 响应头超出大小上限。")
                )
            }
            let initialBody = Data(buffer[delimiterRange.upperBound..<buffer.endIndex])
            buffer.removeAll(keepingCapacity: false)
            return try Self.parseHead(headerBytes: headerBytes, initialBody: initialBody)
        }
        guard buffer.count <= maxHeaderBytes else {
            throw RelayClientConnectorError.malformedResponse(
                LocalizedText("HTTP response headers exceed limit.", zh: "HTTP 响应头超出大小上限。")
            )
        }
        return nil
    }

    private static func parseHead(headerBytes: Data, initialBody: Data) throws -> HTTPResponseHead {
        guard let headText = String(data: headerBytes, encoding: .utf8) else {
            throw RelayClientConnectorError.malformedResponse(
                LocalizedText("HTTP response headers are not valid UTF-8.", zh: "HTTP 响应头不是有效的 UTF-8 编码。")
            )
        }
        let lines = headText.components(separatedBy: "\r\n")
        guard let statusLine = lines.first, !statusLine.isEmpty else {
            throw RelayClientConnectorError.malformedResponse(
                LocalizedText("Missing HTTP status line.", zh: "缺少 HTTP 状态行。")
            )
        }
        let statusParts = statusLine.split(separator: " ", maxSplits: 2, omittingEmptySubsequences: true)
        guard statusParts.count >= 2,
              statusParts[0].hasPrefix("HTTP/1."),
              let statusCode = Int(statusParts[1]),
              (100...599).contains(statusCode)
        else {
            throw RelayClientConnectorError.malformedResponse(
                LocalizedText("Invalid HTTP status line: \(statusLine)", zh: "无效的 HTTP 状态行：\(statusLine)")
            )
        }

        var headers: [String: String] = [:]
        for line in lines.dropFirst() where !line.isEmpty {
            guard let colonIndex = line.firstIndex(of: ":") else {
                throw RelayClientConnectorError.malformedResponse(
                    LocalizedText("Malformed HTTP header line.", zh: "HTTP 响应头行格式无效。")
                )
            }
            let name = line[..<colonIndex].trimmingCharacters(in: .whitespaces).lowercased()
            let value = line[line.index(after: colonIndex)...].trimmingCharacters(in: .whitespaces)
            if let existing = headers[name] {
                headers[name] = "\(existing), \(value)"
            } else {
                headers[name] = value
            }
        }
        return HTTPResponseHead(statusCode: statusCode, headers: headers, initialBody: initialBody)
    }
}

internal struct HTTPChunkedBodyDecoder: Sendable {
    private static let crlf = Data([0x0D, 0x0A])
    private static let doubleCRLF = Data([0x0D, 0x0A, 0x0D, 0x0A])
    private static let maxSizeLineBytes = 1024

    private enum State: Sendable {
        case readingSizeLine
        case readingChunkData(remaining: Int)
        case readingTrailers
        case finished
    }

    private var state: State = .readingSizeLine
    private var buffer = Data()

    var isFinished: Bool {
        if case .finished = state {
            return true
        }
        return false
    }

    mutating func decode(_ input: Data) throws -> Data {
        guard !isFinished else { return Data() }
        if !input.isEmpty {
            buffer.append(input)
        }
        var output = Data()

        loop: while true {
            switch state {
            case .readingSizeLine:
                guard let lineEnd = buffer.range(of: Self.crlf) else {
                    if buffer.count > Self.maxSizeLineBytes {
                        throw RelayClientConnectorError.malformedResponse(
                            LocalizedText("HTTP chunk size line too large.", zh: "HTTP 分块大小行过长。")
                        )
                    }
                    break loop
                }
                let lineData = Data(buffer[buffer.startIndex..<lineEnd.lowerBound])
                buffer = Data(buffer[lineEnd.upperBound..<buffer.endIndex])
                guard let lineText = String(data: lineData, encoding: .ascii) else {
                    throw RelayClientConnectorError.malformedResponse(
                        LocalizedText("Invalid HTTP chunk size encoding.", zh: "HTTP 分块大小编码无效。")
                    )
                }
                let sizeToken = lineText
                    .split(separator: ";", maxSplits: 1, omittingEmptySubsequences: false)
                    .first?
                    .trimmingCharacters(in: .whitespaces) ?? ""
                guard !sizeToken.isEmpty, let chunkSize = Int(sizeToken, radix: 16), chunkSize >= 0 else {
                    throw RelayClientConnectorError.malformedResponse(
                        LocalizedText("Invalid HTTP chunk size: \(sizeToken)", zh: "无效的 HTTP 分块大小：\(sizeToken)")
                    )
                }
                if chunkSize == 0 {
                    state = .readingTrailers
                } else {
                    state = .readingChunkData(remaining: chunkSize)
                }

            case .readingChunkData(let remaining):
                guard buffer.count >= remaining + 2 else {
                    break loop
                }
                let payloadEnd = buffer.index(buffer.startIndex, offsetBy: remaining)
                let crlfEnd = buffer.index(payloadEnd, offsetBy: 2)
                guard buffer[payloadEnd] == 0x0D, buffer[buffer.index(after: payloadEnd)] == 0x0A else {
                    throw RelayClientConnectorError.malformedResponse(
                        LocalizedText("Missing CRLF after HTTP chunk payload.", zh: "HTTP 分块数据后缺少 CRLF 结束符。")
                    )
                }
                output.append(contentsOf: buffer[buffer.startIndex..<payloadEnd])
                buffer = Data(buffer[crlfEnd..<buffer.endIndex])
                state = .readingSizeLine

            case .readingTrailers:
                if buffer.count >= 2, buffer[buffer.startIndex] == 0x0D,
                   buffer[buffer.index(after: buffer.startIndex)] == 0x0A
                {
                    let next = buffer.index(buffer.startIndex, offsetBy: 2)
                    buffer = Data(buffer[next..<buffer.endIndex])
                    state = .finished
                    break loop
                }
                if let endOfTrailers = buffer.range(of: Self.doubleCRLF) {
                    buffer = Data(buffer[endOfTrailers.upperBound..<buffer.endIndex])
                    state = .finished
                    break loop
                }
                if buffer.count > HTTPResponseHeadParser.defaultMaxHeaderBytes {
                    throw RelayClientConnectorError.malformedResponse(
                        LocalizedText("HTTP chunk trailers exceed limit.", zh: "HTTP 分块尾部头超出大小上限。")
                    )
                }
                break loop

            case .finished:
                break loop
            }
        }

        return output
    }
}

internal struct SSEEventParser: Sendable {
    static let defaultMaxFrameBytes = 1_048_576

    private let maxFrameBytes: Int
    private var byteBuffer = Data()
    private var dataLines: [String] = []
    private var accumulatedDataBytes = 0

    init(maxFrameBytes: Int = defaultMaxFrameBytes) {
        self.maxFrameBytes = maxFrameBytes
    }

    mutating func push(_ chunk: Data) throws -> [Data] {
        guard !chunk.isEmpty else { return [] }
        byteBuffer.append(chunk)
        guard byteBuffer.count <= maxFrameBytes else {
            throw RelayClientConnectorError.streamFrameTooLarge(limit: maxFrameBytes)
        }

        var events: [Data] = []
        var cursor = byteBuffer.startIndex
        while let newlineIndex = byteBuffer[cursor..<byteBuffer.endIndex].firstIndex(of: 0x0A) {
            var lineEnd = newlineIndex
            if lineEnd > cursor, byteBuffer[byteBuffer.index(before: lineEnd)] == 0x0D {
                lineEnd = byteBuffer.index(before: lineEnd)
            }
            let lineData = Data(byteBuffer[cursor..<lineEnd])
            cursor = byteBuffer.index(after: newlineIndex)
            if let event = try consumeLine(lineData) {
                events.append(event)
            }
        }
        if cursor > byteBuffer.startIndex {
            byteBuffer = Data(byteBuffer[cursor..<byteBuffer.endIndex])
        }
        return events
    }

    mutating func finish() throws -> [Data] {
        var events: [Data] = []
        if !byteBuffer.isEmpty {
            var lineEnd = byteBuffer.endIndex
            if lineEnd > byteBuffer.startIndex, byteBuffer[byteBuffer.index(before: lineEnd)] == 0x0D {
                lineEnd = byteBuffer.index(before: lineEnd)
            }
            let lineData = Data(byteBuffer[byteBuffer.startIndex..<lineEnd])
            byteBuffer.removeAll(keepingCapacity: false)
            if let event = try consumeLine(lineData) {
                events.append(event)
            }
        }
        if !dataLines.isEmpty {
            let joined = dataLines.joined(separator: "\n")
            dataLines.removeAll(keepingCapacity: false)
            accumulatedDataBytes = 0
            events.append(Data(joined.utf8))
        }
        return events
    }

    private mutating func consumeLine(_ lineData: Data) throws -> Data? {
        guard let line = String(data: lineData, encoding: .utf8) else {
            throw RelayClientConnectorError.invalidStreamEvent(
                LocalizedText("SSE line is not valid UTF-8.", zh: "SSE 事件流数据行不是有效的 UTF-8 编码。")
            )
        }
        if line.isEmpty {
            guard !dataLines.isEmpty else { return nil }
            let joined = dataLines.joined(separator: "\n")
            dataLines.removeAll(keepingCapacity: true)
            accumulatedDataBytes = 0
            return Data(joined.utf8)
        }
        if line.hasPrefix(":") {
            return nil
        }
        if line.hasPrefix("data:") {
            var value = line.dropFirst(5)
            if value.first == " " {
                value = value.dropFirst()
            }
            let valueString = String(value)
            accumulatedDataBytes += valueString.utf8.count
            guard accumulatedDataBytes <= maxFrameBytes else {
                throw RelayClientConnectorError.streamFrameTooLarge(limit: maxFrameBytes)
            }
            dataLines.append(valueString)
        }
        return nil
    }
}

// MARK: - Default HTTP/2 URLSession.bytes Transport

/// Delegate blocking HTTP redirects so bearer route credentials are never forwarded across origins.
internal final class RelayRedirectBlockingDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        // Relay routes never follow HTTP redirects to protect bearer credentials.
        completionHandler(nil)
    }
}

/// Thread-safe idle keepalive watchdog that aborts a stalled HTTP/2 SSE `URLSession.AsyncBytes` stream
/// when no bytes (including `: keepalive` comments) arrive within `idleTimeout`.
private final class StreamIdleWatchdog: @unchecked Sendable {
    private let lock = NSLock()
    private var timerTask: Task<Void, Never>?
    private var idleTimedOut = false
    private var cancelled = false

    var didTimeOut: Bool {
        lock.lock()
        defer { lock.unlock() }
        return idleTimedOut
    }

    func arm(timeout: TimeInterval, onTimeout: @escaping @Sendable () -> Void) {
        let clamped = max(0.05, min(timeout, 3600.0))
        let delayNs = UInt64(clamped * 1_000_000_000.0)
        lock.lock()
        if cancelled {
            lock.unlock()
            return
        }
        let previous = timerTask
        let next = Task.detached { [weak self] in
            do {
                try await Task.sleep(nanoseconds: delayNs)
            } catch {
                return
            }
            guard let self else { return }
            self.triggerTimeout(onTimeout: onTimeout)
        }
        timerTask = next
        lock.unlock()
        previous?.cancel()
    }

    func invalidate() {
        lock.lock()
        cancelled = true
        let previous = timerTask
        timerTask = nil
        lock.unlock()
        previous?.cancel()
    }

    private func triggerTimeout(onTimeout: @Sendable () -> Void) {
        lock.lock()
        guard !cancelled, !idleTimedOut else {
            lock.unlock()
            return
        }
        idleTimedOut = true
        timerTask = nil
        lock.unlock()
        onTimeout()
    }
}

private struct UncheckedBytesResponseBox: @unchecked Sendable {
    let bytes: URLSession.AsyncBytes
    let response: URLResponse
}

private struct UncheckedBytesStreamBox: @unchecked Sendable {
    let bytes: URLSession.AsyncBytes
}

/// Default `RelayTransport` using `URLSession` for `/v1/remote/exchange` and HTTP/2-capable
/// `URLSession.bytes(for:)` with explicit idle-keepalive detection for `/v1/remote/events`.
public final class URLSessionRelayTransport: RelayTransport, @unchecked Sendable {
    private static let maxErrorBodyBytes = 4096
    private static let sseFlushChunkBytes = 4096

    private let session: URLSession
    private let delegate: RelayRedirectBlockingDelegate?
    private let ownsSession: Bool

    public init(session: URLSession? = nil) {
        if let session {
            self.session = session
            self.delegate = session.delegate as? RelayRedirectBlockingDelegate
            self.ownsSession = false
        } else {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.waitsForConnectivity = false
            configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
            configuration.urlCache = nil
            configuration.httpCookieStorage = nil
            configuration.httpShouldSetCookies = false
            configuration.timeoutIntervalForRequest = 30.0
            configuration.timeoutIntervalForResource = 0
            let delegate = RelayRedirectBlockingDelegate()
            self.delegate = delegate
            self.session = URLSession(configuration: configuration, delegate: delegate, delegateQueue: nil)
            self.ownsSession = true
        }
    }

    deinit {
        if ownsSession {
            session.invalidateAndCancel()
        }
    }

    public func send(_ request: RelayHTTPRequest) async throws -> RelayHTTPResponse {
        let urlRequest = Self.buildURLRequest(from: request)
        let (data, response) = try await session.data(for: urlRequest)
        guard let httpResponse = response as? HTTPURLResponse else {
            throw RelayClientConnectorError.malformedResponse(
                LocalizedText("Expected HTTPURLResponse from URLSession.", zh: "URLSession 未返回有效的 HTTP 响应。")
            )
        }
        return RelayHTTPResponse(
            statusCode: httpResponse.statusCode,
            headers: Self.normalizeHeaders(httpResponse),
            body: data
        )
    }

    public func openEventStream(
        _ request: RelayHTTPRequest,
        idleTimeout: TimeInterval
    ) async throws -> AsyncThrowingStream<Data, Swift.Error> {
        guard let components = URLComponents(url: request.url, resolvingAgainstBaseURL: false),
              let scheme = components.scheme?.lowercased(),
              (scheme == "https" || scheme == "http"),
              let host = components.host,
              !host.isEmpty
        else {
            throw RelayClientConnectorError.invalidConfiguration(
                LocalizedText("Invalid SSE stream URL.", zh: "无效的 SSE 事件流地址。")
            )
        }

        let urlRequest = Self.buildURLRequest(from: request)
        let (asyncBytes, response) = try await openBytesWithConnectTimeout(
            urlRequest,
            timeout: request.timeout
        )

        guard let httpResponse = response as? HTTPURLResponse else {
            asyncBytes.task.cancel()
            throw RelayClientConnectorError.malformedResponse(
                LocalizedText("Expected HTTPURLResponse for SSE stream.", zh: "SSE 事件流未返回有效的 HTTP 响应。")
            )
        }

        let normalizedHeaders = Self.normalizeHeaders(httpResponse)
        guard httpResponse.statusCode == 200 else {
            let errorBody = await Self.readBoundedErrorBody(
                from: asyncBytes,
                maxBytes: Self.maxErrorBodyBytes,
                timeout: min(request.timeout, 2.0)
            )
            asyncBytes.task.cancel()
            throw RelayClientConnector.mapHTTPStatusError(
                statusCode: httpResponse.statusCode,
                headers: normalizedHeaders,
                body: errorBody
            )
        }

        if let contentType = normalizedHeaders["content-type"],
           !contentType.lowercased().hasPrefix("text/event-stream")
        {
            asyncBytes.task.cancel()
            throw RelayClientConnectorError.malformedResponse(
                LocalizedText(
                    "Expected text/event-stream, got \(contentType).",
                    zh: "期望响应类型为 text/event-stream，实际收到 \(contentType)。"
                )
            )
        }

        let effectiveIdleTimeout = max(0.1, idleTimeout)
        let bytesBox = UncheckedBytesStreamBox(bytes: asyncBytes)

        return AsyncThrowingStream { continuation in
            let watchdog = StreamIdleWatchdog()
            let readerTask = Task {
                defer {
                    watchdog.invalidate()
                    bytesBox.bytes.task.cancel()
                }
                let abortOnIdle: @Sendable () -> Void = {
                    bytesBox.bytes.task.cancel()
                }
                watchdog.arm(timeout: effectiveIdleTimeout, onTimeout: abortOnIdle)

                var buffer: [UInt8] = []
                buffer.reserveCapacity(1024)
                do {
                    for try await byte in bytesBox.bytes {
                        if Task.isCancelled {
                            continuation.finish()
                            return
                        }
                        buffer.append(byte)
                        if byte == 0x0A || buffer.count >= Self.sseFlushChunkBytes {
                            watchdog.arm(timeout: effectiveIdleTimeout, onTimeout: abortOnIdle)
                            continuation.yield(Data(buffer))
                            buffer.removeAll(keepingCapacity: true)
                        }
                    }
                    if !buffer.isEmpty {
                        continuation.yield(Data(buffer))
                        buffer.removeAll(keepingCapacity: false)
                    }
                    if watchdog.didTimeOut {
                        continuation.finish(
                            throwing: RelayClientConnectorError.streamDisconnected(
                                LocalizedText(
                                    "SSE stream idle timeout exceeded (\(effectiveIdleTimeout)s).",
                                    zh: "SSE 事件流空闲超时（超过 \(effectiveIdleTimeout) 秒）。"
                                )
                            )
                        )
                    } else {
                        continuation.finish()
                    }
                } catch {
                    if watchdog.didTimeOut {
                        continuation.finish(
                            throwing: RelayClientConnectorError.streamDisconnected(
                                LocalizedText(
                                    "SSE stream idle timeout exceeded (\(effectiveIdleTimeout)s).",
                                    zh: "SSE 事件流空闲超时（超过 \(effectiveIdleTimeout) 秒）。"
                                )
                            )
                        )
                    } else if Task.isCancelled || error is CancellationError {
                        continuation.finish()
                    } else if let connectorError = error as? RelayClientConnectorError {
                        continuation.finish(throwing: connectorError)
                    } else {
                        continuation.finish(
                            throwing: RelayClientConnectorError.streamDisconnected(.fromError(error))
                        )
                    }
                }
            }

            continuation.onTermination = { _ in
                watchdog.invalidate()
                readerTask.cancel()
                bytesBox.bytes.task.cancel()
            }
        }
    }

    private func openBytesWithConnectTimeout(
        _ urlRequest: URLRequest,
        timeout: TimeInterval
    ) async throws -> (URLSession.AsyncBytes, URLResponse) {
        let clampedTimeout = max(0.1, timeout)
        let delayNs = UInt64(clampedTimeout * 1_000_000_000.0)
        let sessionRef = self.session
        let boxed = try await withThrowingTaskGroup(of: UncheckedBytesResponseBox.self) { group in
            group.addTask {
                let (bytes, response) = try await sessionRef.bytes(for: urlRequest)
                return UncheckedBytesResponseBox(bytes: bytes, response: response)
            }
            group.addTask {
                try await Task.sleep(nanoseconds: delayNs)
                throw RelayClientConnectorError.streamDisconnected(
                    LocalizedText(
                        "SSE connect timeout exceeded (\(clampedTimeout)s).",
                        zh: "SSE 事件流连接超时（超过 \(clampedTimeout) 秒）。"
                    )
                )
            }
            guard let result = try await group.next() else {
                throw RelayClientConnectorError.streamDisconnected(
                    LocalizedText(
                        "SSE stream terminated before response.",
                        zh: "SSE 事件流在收到响应前已终止。"
                    )
                )
            }
            group.cancelAll()
            return result
        }
        return (boxed.bytes, boxed.response)
    }

    private static func buildURLRequest(from request: RelayHTTPRequest) -> URLRequest {
        var urlRequest = URLRequest(
            url: request.url,
            cachePolicy: .reloadIgnoringLocalCacheData,
            timeoutInterval: request.timeout
        )
        urlRequest.httpMethod = "POST"
        urlRequest.httpBody = request.body
        for (name, value) in request.headers {
            urlRequest.setValue(value, forHTTPHeaderField: name)
        }
        return urlRequest
    }

    private static func normalizeHeaders(_ httpResponse: HTTPURLResponse) -> [String: String] {
        var normalizedHeaders: [String: String] = [:]
        for (key, value) in httpResponse.allHeaderFields {
            if let keyString = key as? String, let valueString = value as? String {
                normalizedHeaders[keyString.lowercased()] = valueString
            }
        }
        return normalizedHeaders
    }

    private static func readBoundedErrorBody(
        from asyncBytes: URLSession.AsyncBytes,
        maxBytes: Int,
        timeout: TimeInterval
    ) async -> Data {
        let delayNs = UInt64(max(0.1, timeout) * 1_000_000_000.0)
        let bytesBox = UncheckedBytesStreamBox(bytes: asyncBytes)
        return await withTaskGroup(of: Data?.self) { group in
            group.addTask {
                var bytes: [UInt8] = []
                bytes.reserveCapacity(min(maxBytes, 1024))
                do {
                    for try await byte in bytesBox.bytes {
                        bytes.append(byte)
                        if bytes.count >= maxBytes {
                            break
                        }
                    }
                } catch {
                    // Return whatever partial error payload was collected.
                }
                return Data(bytes)
            }
            group.addTask {
                try? await Task.sleep(nanoseconds: delayNs)
                bytesBox.bytes.task.cancel()
                return nil
            }
            let first = await group.next() ?? nil
            group.cancelAll()
            return first ?? Data()
        }
    }
}

/// An unacknowledged server-code exchange can only be recovered with its original private keys.
struct PendingServerPair: Sendable {
    struct Key: Hashable, Sendable {
        let url: URL
        let code: String
    }

    let key: Key
    let exchangeKey: P256.KeyAgreement.PrivateKey
    let identityKey: P256.Signing.PrivateKey
    let id = UUID()
}

struct ServerPairAttempts: Sendable {
    private var entries: [PendingServerPair.Key: PendingServerPair] = [:]
    private var recency: [PendingServerPair.Key] = []
    // A late reply must not replace the active connector selected by a newer request.
    private(set) var latestID: UUID?

    mutating func prepare(
        url: URL, code: String,
        exchangeKey: P256.KeyAgreement.PrivateKey? = nil,
        identityKey: P256.Signing.PrivateKey? = nil
    ) throws -> PendingServerPair {
        let normalized = try ServerURLAndCodeParser.normalizeServerURL(url.absoluteString)
        var parts = URLComponents(url: normalized, resolvingAgainstBaseURL: false)
        parts?.host = normalized.host?.lowercased()
        parts?.scheme = normalized.scheme?.lowercased()
        if (parts?.scheme == "https" && parts?.port == 443) || (parts?.scheme == "http" && parts?.port == 80) {
            parts?.port = nil
        }
        let endpoint = parts?.url ?? normalized
        let trimmed = code.trimmingCharacters(in: .whitespacesAndNewlines)
        let key = PendingServerPair.Key(url: endpoint, code: trimmed)
        let attempt = entries[key] ?? PendingServerPair(
            key: key, exchangeKey: exchangeKey ?? .init(), identityKey: identityKey ?? .init()
        )
        entries[key] = attempt
        recency.removeAll { $0 == key }
        recency.append(key)
        if recency.count > 32 {
            entries.removeValue(forKey: recency.removeFirst())
        }
        latestID = attempt.id
        return attempt
    }

    @discardableResult
    mutating func finish(_ attempt: PendingServerPair) -> Bool {
        guard entries[attempt.key]?.id == attempt.id else { return false }
        entries.removeValue(forKey: attempt.key)
        recency.removeAll { $0 == attempt.key }
        if latestID == attempt.id { latestID = nil }
        return true
    }
}

/// Retains retry keys across pairing screens until the local session has been saved.
public actor PendingServerPairs {
    public static let shared = PendingServerPairs()
    private var attempts = ServerPairAttempts()

    public init() {}

    func prepare(
        url: URL, code: String,
        exchangeKey: P256.KeyAgreement.PrivateKey? = nil,
        identityKey: P256.Signing.PrivateKey? = nil
    ) throws -> PendingServerPair {
        try attempts.prepare(url: url, code: code, exchangeKey: exchangeKey, identityKey: identityKey)
    }

    func finish<T: Sendable>(
        _ attempt: PendingServerPair, requireLatest: Bool = false,
        saving: @Sendable () throws -> T
    ) throws -> T {
        guard !requireLatest || attempts.latestID == attempt.id else { throw RelayClientConnectorError.cancelled }
        var completed = attempts
        guard completed.finish(attempt) else { throw RelayClientConnectorError.cancelled }
        let result = try saving()
        attempts = completed
        return result
    }
}

// MARK: - RelayClientConnector

/// JSON response returned by `POST /v1/remote/pair` for 1-step Cloud Server URL + Pairing Code pairing.
public struct ServerCodePairResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let deviceId: String
    public let hostKey: String
    public let signingKey: String
    public let code: String
    public let access: String
    public let environmentId: String?
    public let hostLabel: String?

    public init(
        ok: Bool,
        deviceId: String,
        hostKey: String,
        signingKey: String,
        code: String,
        access: String,
        environmentId: String? = nil,
        hostLabel: String? = nil
    ) {
        self.ok = ok
        self.deviceId = deviceId
        self.hostKey = hostKey
        self.signingKey = signingKey
        self.code = code
        self.access = access
        self.environmentId = environmentId
        self.hostLabel = hostLabel
    }
}

/// Completed 1-step pairing result containing the derived E2EE `RemoteSession` and host metadata.
public struct ServerCodePairResult: Sendable {
    public let session: RemoteSession
    public let serverURL: URL
    public let deviceId: String
    public let access: String
    public let environmentId: String?
    public let hostLabel: String?
    public let invite: RemoteInvite

    public init(
        session: RemoteSession,
        serverURL: URL,
        deviceId: String,
        access: String,
        environmentId: String?,
        hostLabel: String?,
        invite: RemoteInvite
    ) {
        self.session = session
        self.serverURL = serverURL
        self.deviceId = deviceId
        self.access = access
        self.environmentId = environmentId
        self.hostLabel = hostLabel
        self.invite = invite
    }
}

/// Authenticated E2EE client connector for CoByte Relay (`/v1/remote/exchange` and `/v1/remote/events`).
public actor RelayClientConnector {
    private enum OutboxEntry {
        case inFlight(Task<Data, Swift.Error>)
        case completed(Data)
    }

    private struct PairAckResponse: Decodable {
        let ok: Bool
    }

    private var latestPairRequest: UUID?

    private struct ClientProof: Encodable {
        let timestamp: UInt64
        let nonce: String
        let signature: String
    }

    private struct ServerCodePairRequestBody: Encodable {
        let pairingCode: String
        let clientPublicKey: String
        let clientSigningKey: String
        let clientProof: ClientProof
        let clientLabel: String?
    }

    private struct PairErrorEnvelope: Decodable {
        let error: String?
    }

    private static let ed25519SPKIPrefix = Data([
        0x30, 0x2A, 0x30, 0x05, 0x06, 0x03, 0x2B, 0x65, 0x70, 0x03, 0x21, 0x00,
    ])

    private struct WireOperationPayload: Encodable {
        let op: String
        let params: [String: RelayJSONValue]
    }

    private struct StreamSequenceEnvelope: Decodable {
        let seq: UInt64
    }

    private final class IdleDrainCoordinator: @unchecked Sendable {
        private let lock = NSLock()
        private var idleTriggered = false
        private var timerTask: Task<Void, Never>?
        private var targetTask: Task<Void, Swift.Error>?

        func bindTarget(_ task: Task<Void, Swift.Error>) {
            lock.lock()
            let alreadyIdle = idleTriggered
            targetTask = task
            lock.unlock()
            if alreadyIdle {
                task.cancel()
            }
        }

        func triggerIdle() {
            lock.lock()
            idleTriggered = true
            let target = targetTask
            lock.unlock()
            target?.cancel()
        }

        var isIdleTriggered: Bool {
            lock.lock()
            defer { lock.unlock() }
            return idleTriggered
        }

        func replaceTimer(_ task: Task<Void, Never>?) {
            lock.lock()
            let previous = timerTask
            timerTask = task
            lock.unlock()
            previous?.cancel()
        }
    }

    public let configuration: RelayClientConfiguration

    private let transport: any RelayTransport
    private let nowMs: @Sendable () -> UInt64
    private let nonceProvider: @Sendable () -> Nonce
    private let sleep: @Sendable (TimeInterval) async throws -> Void
    private let jitterProvider: @Sendable () -> Double

    private var session: RemoteSession?
    private var pairingConfirmed: Bool
    private var pendingSAS: String?
    private var lanController: LanDirectController?
    private var outbox: [String: OutboxEntry] = [:]
    private var outboxOrder: [String] = []
    private var lastSequenceByThread: [String: UInt64] = [:]

    public init(
        configuration: RelayClientConfiguration,
        session: RemoteSession? = nil,
        transport: (any RelayTransport)? = nil,
        lanController: LanDirectController? = nil,
        nowMs: @escaping @Sendable () -> UInt64 = {
            UInt64(max(0, Date().timeIntervalSince1970 * 1000.0))
        },
        nonceProvider: @escaping @Sendable () -> Nonce = { .random() },
        sleep: @escaping @Sendable (TimeInterval) async throws -> Void = { seconds in
            guard seconds > 0 else { return }
            let clamped = min(seconds, 3600.0)
            try await Task.sleep(nanoseconds: UInt64(clamped * 1_000_000_000.0))
        },
        jitterProvider: @escaping @Sendable () -> Double = { Double.random(in: 0.0...1.0) }
    ) throws {
        try configuration.validate()
        self.configuration = configuration
        self.session = session
        self.pairingConfirmed = session != nil
        self.transport = transport ?? URLSessionRelayTransport()
        self.lanController = lanController
        self.nowMs = nowMs
        self.nonceProvider = nonceProvider
        self.sleep = sleep
        self.jitterProvider = jitterProvider
    }

    // MARK: - Session, LAN Direct & Cursor State

    public func setLanDirectController(_ controller: LanDirectController?) {
        self.lanController = controller
    }

    public func currentLanDirectController() -> LanDirectController? {
        lanController
    }

    public func currentSession() -> RemoteSession? {
        session
    }

    public func connectionState() -> RelayConnectionState {
        guard let session else { return .unpaired }
        if pairingConfirmed {
            return .paired(deviceId: session.deviceId)
        }
        return .pendingConfirmation(deviceId: session.deviceId, sas: pendingSAS ?? "")
    }

    public func setSession(_ newSession: RemoteSession?, confirmed: Bool = true) {
        self.session = newSession
        self.pairingConfirmed = newSession != nil && confirmed
        if newSession == nil || confirmed {
            self.pendingSAS = nil
        }
    }

    public func lastSeenSequence(for threadId: String) -> UInt64 {
        lastSequenceByThread[threadId] ?? 0
    }

    public func setLastSeenSequence(_ sequence: UInt64, for threadId: String) {
        lastSequenceByThread[threadId] = sequence
    }

    public func outboxStats() -> RelayOutboxStats {
        var inFlight = 0
        var completed = 0
        for entry in outbox.values {
            switch entry {
            case .inFlight:
                inFlight += 1
            case .completed:
                completed += 1
            }
        }
        return RelayOutboxStats(inFlightCount: inFlight, completedCount: completed)
    }

    public func clearOutbox() {
        for entry in outbox.values {
            if case .inFlight(let task) = entry {
                task.cancel()
            }
        }
        outbox.removeAll(keepingCapacity: false)
        outboxOrder.removeAll(keepingCapacity: false)
    }

    // MARK: - Pairing Handshake

    /// Derives directional session keys from an invite and sends `PairHello` via JSON transport.
    public func pair(
        invite: RemoteInvite,
        deviceId: DeviceUUID = DeviceUUID(),
        exchangeKey: P256.KeyAgreement.PrivateKey = P256.KeyAgreement.PrivateKey(),
        identityKey: P256.Signing.PrivateKey = P256.Signing.PrivateKey(),
        proofNonce: Nonce = .random()
    ) async throws -> KeyDerivation.PairResult {
        let pairResult = try KeyDerivation.beginPair(
            invite: invite,
            deviceId: deviceId,
            exchangeKey: exchangeKey,
            identityKey: identityKey,
            proofNonce: proofNonce
        )
        let body = try JSONEncoder().encode(pairResult.hello)
        let request = RelayHTTPRequest(
            url: configuration.exchangeURL,
            headers: configuration.authorizationHeaders(contentType: "application/json"),
            body: body,
            timeout: configuration.requestTimeout
        )
        let response = try await transport.send(request)
        guard (200...299).contains(response.statusCode) else {
            throw Self.mapHTTPStatusError(
                statusCode: response.statusCode,
                headers: response.headers,
                body: response.body
            )
        }
        let ack: PairAckResponse
        do {
            ack = try JSONDecoder().decode(PairAckResponse.self, from: response.body)
        } catch {
            throw RelayClientConnectorError.pairingRejected(
                LocalizedText(
                    "Host did not return a valid PairHello acknowledgment.",
                    zh: "主机未返回有效的配对握手（PairHello）确认响应。"
                )
            )
        }
        guard ack.ok else {
            throw RelayClientConnectorError.pairingRejected(
                LocalizedText(
                    "Host returned ok=false for PairHello.",
                    zh: "主机拒绝了配对握手（PairHello 返回 ok=false）。"
                )
            )
        }

        self.session = pairResult.session
        self.pairingConfirmed = false
        self.pendingSAS = pairResult.sas
        return pairResult
    }

    /// Confirms the 6-digit SAS on the host using an authenticated `pair.confirm` `RemoteRequest`.
    public func confirmPairing(
        sas: String? = nil,
        transport mode: RelayTransportMode? = nil,
        timestampMs: UInt64? = nil,
        nonce: Nonce? = nil
    ) async throws {
        guard session != nil else {
            throw RelayClientConnectorError.notPaired
        }
        guard let resolvedSAS = sas ?? pendingSAS, !resolvedSAS.isEmpty else {
            throw RelayClientConnectorError.pairingRejected(
                LocalizedText(
                    "SAS code is required to confirm pairing.",
                    zh: "确认配对需要提供 SAS 验证码。"
                )
            )
        }
        let replyData = try await sendRequest(
            op: "pair.confirm",
            params: ["sas": .string(resolvedSAS)],
            transport: mode,
            timestampMs: timestampMs,
            nonce: nonce
        )
        let ack: PairAckResponse
        do {
            ack = try JSONDecoder().decode(PairAckResponse.self, from: replyData)
        } catch {
            throw RelayClientConnectorError.pairingRejected(
                LocalizedText(
                    "Invalid pair.confirm reply payload.",
                    zh: "配对确认（pair.confirm）响应负载无效。"
                )
            )
        }
        guard ack.ok else {
            throw RelayClientConnectorError.pairingRejected(
                LocalizedText(
                    "Host rejected pair.confirm.",
                    zh: "主机拒绝了配对确认请求（pair.confirm）。"
                )
            )
        }
        self.pairingConfirmed = true
        self.pendingSAS = nil
    }

    /// Performs 1-step authenticated pairing via `POST /v1/remote/pair` using a Cloud Server URL
    /// and a one-time pairing code from `Settings -> Sharing & access`, deriving directional E2EE
    /// session keys identically to `cobyte.pair.v1` with zero manual SAS confirmation.
    /// Retry keys remain available across connectors until the supplied save callback succeeds.
    public func pairWithServerCode(
        pairingCode: String,
        clientLabel: String? = nil,
        exchangeKey: P256.KeyAgreement.PrivateKey? = nil,
        identityKey: P256.Signing.PrivateKey? = nil,
        pendingPairs: PendingServerPairs = .shared,
        save: (@Sendable (ServerCodePairResult) throws -> Void)? = nil
    ) async throws -> ServerCodePairResult {
        try Self.validatePairingURL(configuration.baseURL)
        let attempt = try await pendingPairs.prepare(
            url: configuration.baseURL, code: pairingCode, exchangeKey: exchangeKey, identityKey: identityKey
        )
        let result = try await exchangeServerCode(attempt, clientLabel: clientLabel)
        if let save {
            try await pendingPairs.finish(attempt) { try save(result) }
        }
        return result
    }

    /// Performs the network handshake while the caller retains ownership of the pending save.
    func exchangeServerCode(_ attempt: PendingServerPair, clientLabel: String?) async throws -> ServerCodePairResult {
        try Self.validatePairingURL(configuration.baseURL)
        let requestID = UUID()
        latestPairRequest = requestID
        let trimmedCode = attempt.key.code
        guard !trimmedCode.isEmpty else {
            throw RelayClientConnectorError.pairingRejected(
                LocalizedText("Pairing code is required.", zh: "需要提供配对码。")
            )
        }
        let trimmedLabel = clientLabel?.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedLabel = (trimmedLabel?.isEmpty == false) ? trimmedLabel : nil

        let exchangeKey = attempt.exchangeKey
        let identityKey = attempt.identityKey
        let clientPublicKey = KeyDerivation.spkiBase64URL(for: exchangeKey.publicKey)
        let clientSigningKey = KeyDerivation.spkiBase64URL(for: identityKey.publicKey)

        let timestamp = nowMs()
        let nonce = UUID().uuidString
        let message = ["cobyte.bootstrap.pair.v1", clientPublicKey, clientSigningKey, String(timestamp), nonce].joined(separator: "\n")
        let signature = try identityKey.signature(for: Data(message.utf8)).rawRepresentation.base64URLEncodedString()
        let payload = ServerCodePairRequestBody(
            pairingCode: trimmedCode,
            clientPublicKey: clientPublicKey,
            clientSigningKey: clientSigningKey,
            clientProof: ClientProof(timestamp: timestamp, nonce: nonce, signature: signature),
            clientLabel: normalizedLabel
        )
        let body = try JSONEncoder().encode(payload)
        let request = RelayHTTPRequest(
            url: configuration.pairURL,
            headers: [
                "Content-Type": "application/json",
                "Cache-Control": "no-store",
            ],
            body: body,
            timeout: configuration.requestTimeout
        )
        let response = try await transport.send(request)
        guard (200...299).contains(response.statusCode) else {
            if let envelope = try? JSONDecoder().decode(PairErrorEnvelope.self, from: response.body),
               let message = envelope.error?.trimmingCharacters(in: .whitespacesAndNewlines),
               !message.isEmpty
            {
                if response.statusCode == 400 || response.statusCode == 401 || response.statusCode == 403 {
                    throw RelayClientConnectorError.pairingRejected(
                        RelayClientConnectorError.localizeServerDetail(message)
                    )
                }
            }
            if response.statusCode == 401 {
                throw RelayClientConnectorError.pairingRejected(
                    LocalizedText("Invalid or expired pairing code.", zh: "配对码无效或已过期。")
                )
            }
            throw Self.mapHTTPStatusError(
                statusCode: response.statusCode,
                headers: response.headers,
                body: response.body
            )
        }

        let reply: ServerCodePairResponse
        do {
            reply = try JSONDecoder().decode(ServerCodePairResponse.self, from: response.body)
        } catch {
            throw RelayClientConnectorError.pairingRejected(
                LocalizedText(
                    "Host did not return a valid /v1/remote/pair response.",
                    zh: "主机未返回有效的 /v1/remote/pair 配对响应。"
                )
            )
        }
        guard reply.ok else {
            throw RelayClientConnectorError.pairingRejected(
                LocalizedText(
                    "Host returned ok=false for /v1/remote/pair.",
                    zh: "主机拒绝了配对请求（/v1/remote/pair 返回 ok=false）。"
                )
            )
        }
        guard Self.isValidUUIDv4(reply.deviceId) else {
            throw RelayClientConnectorError.pairingRejected(
                LocalizedText(
                    "Host returned an invalid deviceId.",
                    zh: "主机返回的设备 ID（deviceId）无效。"
                )
            )
        }
        let inviteCode = reply.code.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !inviteCode.isEmpty else {
            throw RelayClientConnectorError.pairingRejected(
                LocalizedText(
                    "Host response is missing pairing salt code.",
                    zh: "主机响应缺少配对盐值代码。"
                )
            )
        }

        // Validate host ECDH P-256 key and host signing key (Ed25519 SPKI or P-256 SPKI).
        _ = try KeyDerivation.keyAgreementPublicKey(spkiBase64URL: reply.hostKey)
        try Self.validateHostSigningKey(reply.signingKey)

        let invite = RemoteInvite(
            code: inviteCode,
            hostKey: reply.hostKey,
            signingKey: reply.signingKey,
            expiresAt: nowMs() &+ 60_000
        )
        let derived = try KeyDerivation.derivePairKeys(
            invite: invite,
            clientKey: clientPublicKey,
            deviceKey: clientSigningKey,
            deviceId: reply.deviceId,
            localPrivateKey: exchangeKey,
            remotePublicKeySPKI: reply.hostKey
        )
        let newSession = RemoteSession(
            deviceId: reply.deviceId,
            signingKey: reply.signingKey,
            writeKey: derived.requestKey,
            readKey: derived.replyKey,
            identity: identityKey
        )

        guard latestPairRequest == requestID else { throw RelayClientConnectorError.cancelled }
        self.session = newSession
        self.pairingConfirmed = true
        self.pendingSAS = nil

        return ServerCodePairResult(
            session: newSession,
            serverURL: configuration.baseURL,
            deviceId: reply.deviceId,
            access: reply.access,
            environmentId: reply.environmentId,
            hostLabel: reply.hostLabel,
            invite: invite
        )
    }

    /// Creates a paired connector and retains the retry keys until the supplied save callback succeeds.
    public static func pairWithServerCode(
        serverURL: URL,
        pairingCode: String,
        clientLabel: String? = nil,
        transport: (any RelayTransport)? = nil,
        lanController: LanDirectController? = nil,
        exchangeKey: P256.KeyAgreement.PrivateKey? = nil,
        identityKey: P256.Signing.PrivateKey? = nil,
        pendingPairs: PendingServerPairs = .shared,
        makeConnector: (@Sendable (RelayClientConfiguration) throws -> RelayClientConnector)? = nil,
        save: (@Sendable (ServerCodePairResult) throws -> Void)? = nil
    ) async throws -> (connector: RelayClientConnector, result: ServerCodePairResult) {
        try validatePairingURL(serverURL)
        let attempt = try await pendingPairs.prepare(
            url: serverURL, code: pairingCode, exchangeKey: exchangeKey, identityKey: identityKey
        )
        let config = RelayClientConfiguration(
            baseURL: attempt.key.url,
            routeToken: "",
            allowVerifiedPrivateLanHTTP: false
        )
        let connector = try makeConnector?(config) ?? RelayClientConnector(
            configuration: config,
            transport: transport,
            lanController: lanController
        )
        let result = try await connector.exchangeServerCode(attempt, clientLabel: clientLabel)
        if let save {
            try await pendingPairs.finish(attempt) { try save(result) }
        }
        return (connector, result)
    }

    private static func validatePairingURL(_ serverURL: URL) throws {
        let scheme = serverURL.scheme?.lowercased()
        let host = serverURL.host ?? ""
        guard scheme == "https"
            || (scheme == "http" && ServerURLAndCodeParser.isStrictLoopbackHost(host))
        else {
            throw RelayClientConnectorError.invalidConfiguration(
                LocalizedText(
                    "Pairing requires https:// (http:// is only allowed for local loopback localhost, 127.0.0.1, or [::1]).",
                    zh: "配对必须使用 https://（仅本地回环 localhost、127.0.0.1 或 [::1] 允许使用 http://）。"
                )
            )
        }
    }

    private static func validateHostSigningKey(_ spkiBase64URL: String) throws {
        guard let der = Data(base64URLEncoded: spkiBase64URL) else {
            throw RelayClientConnectorError.pairingRejected(
                LocalizedText("Host signingKey is not valid base64url.", zh: "主机签名公钥（signingKey）不是有效的 base64url。")
            )
        }
        if der.count == ed25519SPKIPrefix.count + 32, der.starts(with: ed25519SPKIPrefix) {
            do {
                _ = try Curve25519.Signing.PublicKey(rawRepresentation: der.suffix(32))
                return
            } catch {
                throw RelayClientConnectorError.pairingRejected(
                    LocalizedText("Host Ed25519 signingKey is invalid.", zh: "主机 Ed25519 签名公钥无效。")
                )
            }
        }
        do {
            _ = try P256.Signing.PublicKey(derRepresentation: der)
        } catch {
            throw RelayClientConnectorError.pairingRejected(
                LocalizedText(
                    "Host signingKey is not a valid Ed25519 or P-256 SPKI key.",
                    zh: "主机签名公钥不是有效的 Ed25519 或 P-256 SPKI 密钥。"
                )
            )
        }
    }

    // MARK: - Authenticated Requests & Outbox Deduplication

    /// Sends a heartbeat (`hb`) request and returns the host's latest event sequence.
    public func heartbeat(
        transport mode: RelayTransportMode? = nil
    ) async throws -> RelayHeartbeatReply {
        try await sendRequest(op: "hb", params: [:], transport: mode, as: RelayHeartbeatReply.self)
    }

    /// Fetches project and thread summaries (`sync.shell`), optionally incrementally from `afterSequence`.
    public func fetchShellSnapshot(
        afterSequence: UInt64? = nil,
        afterApprovalVersion: UInt64? = nil,
        omitCatalog: Bool = false,
        includeCatalog: Bool = false,
        transport mode: RelayTransportMode? = nil
    ) async throws -> RelayShellSnapshotReply {
        var params: [String: RelayJSONValue] = [:]
        if let afterApprovalVersion {
            params["afterApprovalVersion"] = .uint(afterApprovalVersion)
        }
        if omitCatalog {
            params["omitCatalog"] = .bool(true)
        }
        if includeCatalog {
            params["includeCatalog"] = .bool(true)
        }
        return try await sendRequest(
            op: "sync.shell",
            params: params,
            afterSequence: afterSequence,
            transport: mode,
            as: RelayShellSnapshotReply.self
        )
    }

    /// Fetches messages and pending approval cards for a thread (`sync.thread`).
    public func fetchThreadSnapshot(
        threadId: String,
        afterSequence: UInt64? = nil,
        afterApprovalVersion: UInt64? = nil,
        includeChildren: Bool = false,
        omitCatalog: Bool = false,
        historyCursor: String? = nil,
        transport mode: RelayTransportMode? = nil
    ) async throws -> RelayThreadSnapshotReply {
        var params: [String: RelayJSONValue] = ["threadId": .string(threadId)]
        if let afterApprovalVersion {
            params["afterApprovalVersion"] = .uint(afterApprovalVersion)
        }
        if includeChildren {
            params["includeChildren"] = .bool(true)
        }
        if omitCatalog {
            params["omitCatalog"] = .bool(true)
        }
        if let historyCursor = historyCursor?.trimmingCharacters(in: .whitespacesAndNewlines),
           !historyCursor.isEmpty
        {
            params["historyCursor"] = .string(historyCursor)
        }
        return try await sendRequest(
            op: "sync.thread",
            params: params,
            afterSequence: historyCursor == nil ? afterSequence : nil,
            transport: mode,
            as: RelayThreadSnapshotReply.self
        )
    }

    /// Stops an active run on a remote thread (`thread.stop`).
    @discardableResult
    public func stopThread(
        threadId: String,
        commandId: String = Foundation.UUID().uuidString.lowercased(),
        transport mode: RelayTransportMode? = nil
    ) async throws -> Data {
        try await sendCommand(
            op: "thread.stop",
            params: [
                "threadId": .string(threadId),
            ],
            commandId: commandId,
            transport: mode
        )
    }

    /// Creates a new conversation thread (`thread.create`). When `projectId` is omitted, the host picks the most recently active project.
    public func createThread(
        projectId: String? = nil,
        title: String? = nil,
        runtimeMode: String? = nil,
        branch: String? = nil,
        worktreeMode: String? = nil,
        providerInstanceId: String? = nil,
        model: String? = nil,
        reasoningEffort: String? = nil,
        commandId: String = Foundation.UUID().uuidString.lowercased(),
        transport mode: RelayTransportMode? = nil
    ) async throws -> RelayCreateThreadReply {
        var params: [String: RelayJSONValue] = [
            "source": .string("mobile"),
        ]
        if let projectId = projectId?.trimmingCharacters(in: .whitespacesAndNewlines), !projectId.isEmpty {
            params["projectId"] = .string(projectId)
        }
        if let title = title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            params["title"] = .string(title)
        }
        if let runtimeMode = runtimeMode?.trimmingCharacters(in: .whitespacesAndNewlines), !runtimeMode.isEmpty {
            params["runtimeMode"] = .string(runtimeMode)
        }
        if let branch = branch?.trimmingCharacters(in: .whitespacesAndNewlines), !branch.isEmpty {
            params["branch"] = .string(branch)
        }
        if let worktreeMode = worktreeMode?.trimmingCharacters(in: .whitespacesAndNewlines), !worktreeMode.isEmpty {
            params["worktreeMode"] = .string(worktreeMode)
        }
        if let providerInstanceId = providerInstanceId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !providerInstanceId.isEmpty
        {
            params["providerInstanceId"] = .string(providerInstanceId)
        }
        if let model = model?.trimmingCharacters(in: .whitespacesAndNewlines), !model.isEmpty {
            params["model"] = .string(model)
        }
        if let reasoningEffort = reasoningEffort?.trimmingCharacters(in: .whitespacesAndNewlines),
           !reasoningEffort.isEmpty
        {
            params["reasoningEffort"] = .string(reasoningEffort)
        }
        let data = try await sendCommand(
            op: "thread.create",
            params: params,
            commandId: commandId,
            transport: mode
        )
        return try JSONDecoder().decode(RelayCreateThreadReply.self, from: data)
    }

    /// Updates a thread's runtime permission mode (`thread.runtime-mode.set`).
    @discardableResult
    public func setThreadRuntimeMode(
        threadId: String,
        runtimeMode: String,
        commandId: String = Foundation.UUID().uuidString.lowercased(),
        transport mode: RelayTransportMode? = nil
    ) async throws -> Data {
        try await sendCommand(
            op: "thread.runtime-mode.set",
            params: [
                "threadId": .string(threadId),
                "runtimeMode": .string(runtimeMode),
            ],
            commandId: commandId,
            transport: mode
        )
    }

    /// Updates a thread's model and optional reasoning/thinking effort (`thread.model.set`).
    @discardableResult
    public func setThreadModel(
        threadId: String,
        providerInstanceId: String? = nil,
        model: String,
        reasoningOptionId: String? = nil,
        reasoningEffort: String? = nil,
        commandId: String = Foundation.UUID().uuidString.lowercased(),
        transport mode: RelayTransportMode? = nil
    ) async throws -> Data {
        var params: [String: RelayJSONValue] = [
            "threadId": .string(threadId),
            "model": .string(model),
        ]
        if let providerInstanceId = providerInstanceId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !providerInstanceId.isEmpty
        {
            params["providerInstanceId"] = .string(providerInstanceId)
        }
        if let reasoningOptionId = reasoningOptionId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !reasoningOptionId.isEmpty
        {
            params["reasoningOptionId"] = .string(reasoningOptionId)
        }
        if let reasoningEffort {
            params["reasoningEffort"] = .string(reasoningEffort)
        }
        return try await sendCommand(
            op: "thread.model.set",
            params: params,
            commandId: commandId,
            transport: mode
        )
    }

    /// Updates a thread's coordinator auto-collaboration mode (`thread.coordinator.set`).
    @discardableResult
    public func setThreadCoordinator(
        threadId: String,
        enabled: Bool,
        strategy: String? = nil,
        templateId: String? = nil,
        childRuntimeMode: String? = nil,
        planReview: String? = nil,
        deliveryReview: String? = nil,
        preferredLocale: String? = nil,
        commandId: String = Foundation.UUID().uuidString.lowercased(),
        transport mode: RelayTransportMode? = nil
    ) async throws -> Data {
        var params: [String: RelayJSONValue] = [
            "threadId": .string(threadId),
            "enabled": .bool(enabled),
        ]
        if let strategy = strategy?.trimmingCharacters(in: .whitespacesAndNewlines), !strategy.isEmpty {
            params["strategy"] = .string(strategy)
        }
        if let templateId = templateId?.trimmingCharacters(in: .whitespacesAndNewlines), !templateId.isEmpty {
            params["templateId"] = .string(templateId)
        }
        if let childRuntimeMode = childRuntimeMode?.trimmingCharacters(in: .whitespacesAndNewlines),
           !childRuntimeMode.isEmpty
        {
            params["childRuntimeMode"] = .string(childRuntimeMode)
        }
        if let planReview = planReview?.trimmingCharacters(in: .whitespacesAndNewlines), !planReview.isEmpty {
            params["planReview"] = .string(planReview)
        }
        if let deliveryReview = deliveryReview?.trimmingCharacters(in: .whitespacesAndNewlines),
           !deliveryReview.isEmpty
        {
            params["deliveryReview"] = .string(deliveryReview)
        }
        if let preferredLocale = preferredLocale?.trimmingCharacters(in: .whitespacesAndNewlines),
           !preferredLocale.isEmpty
        {
            params["preferredLocale"] = .string(preferredLocale)
        }
        return try await sendCommand(
            op: "thread.coordinator.set",
            params: params,
            commandId: commandId,
            transport: mode
        )
    }

    /// Dispatches a user message (`message.send`) via idempotent Outbox `sendCommand`.
    @discardableResult
    public func sendMessage(
        threadId: String,
        text: String,
        attachmentIds: [String]? = nil,
        steer: Bool? = nil,
        commandId: String = Foundation.UUID().uuidString.lowercased(),
        transport mode: RelayTransportMode? = nil
    ) async throws -> Data {
        var params: [String: RelayJSONValue] = [
            "threadId": .string(threadId),
            "text": .string(text),
            "source": .string("mobile"),
        ]
        if let attachmentIds, !attachmentIds.isEmpty {
            params["attachmentIds"] = .array(attachmentIds.map { .string($0) })
        }
        if let steer {
            params["steer"] = .bool(steer)
        }
        return try await sendCommand(
            op: "message.send",
            params: params,
            commandId: commandId,
            transport: mode
        )
    }

    /// Responds to a thread runtime approval prompt (`approval.respond`) via idempotent `sendCommand`.
    @discardableResult
    public func respondToApproval(
        threadId: String,
        requestId: String,
        allow: Bool,
        commandId: String = Foundation.UUID().uuidString.lowercased(),
        transport mode: RelayTransportMode? = nil
    ) async throws -> Data {
        try await sendCommand(
            op: "approval.respond",
            params: [
                "threadId": .string(threadId),
                "requestId": .string(requestId),
                "decision": .string(allow ? "allow" : "deny"),
            ],
            commandId: commandId,
            transport: mode
        )
    }

    /// Responds to a host control-plane approval (`host.approval.respond`) via idempotent `sendCommand`.
    @discardableResult
    public func respondToHostApproval(
        requestId: String,
        approve: Bool,
        note: String? = nil,
        commandId: String = Foundation.UUID().uuidString.lowercased(),
        transport mode: RelayTransportMode? = nil
    ) async throws -> Data {
        var params: [String: RelayJSONValue] = [
            "requestId": .string(requestId),
            "decision": .string(approve ? "approve" : "reject"),
        ]
        if let note = note?.trimmingCharacters(in: .whitespacesAndNewlines), !note.isEmpty {
            params["note"] = .string(note)
        }
        return try await sendCommand(
            op: "host.approval.respond",
            params: params,
            commandId: commandId,
            transport: mode
        )
    }

    /// Sends an idempotent command guaranteed to carry a UUIDv4 `commandId` deduplicated in the in-memory Outbox.
    public func sendCommand(
        op: String,
        params: [String: RelayJSONValue] = [:],
        commandId: String = Foundation.UUID().uuidString.lowercased(),
        afterSequence: UInt64? = nil,
        transport mode: RelayTransportMode? = nil
    ) async throws -> Data {
        try await sendRequest(
            op: op,
            params: params,
            commandId: commandId,
            afterSequence: afterSequence,
            transport: mode
        )
    }

    /// Sends an encrypted, PoP-signed `RemoteRequest` carrying `op` and `params`.
    /// When `commandId` is provided, duplicate calls share the in-memory Outbox completion future.
    public func sendRequest(
        op: String,
        params: [String: RelayJSONValue] = [:],
        commandId: String? = nil,
        afterSequence: UInt64? = nil,
        transport mode: RelayTransportMode? = nil,
        timestampMs: UInt64? = nil,
        nonce: Nonce? = nil
    ) async throws -> Data {
        var mergedParams = params
        var normalizedCommandId: String?
        if let commandId {
            let candidate = commandId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard Self.isValidUUIDv4(candidate) else {
                throw RelayClientConnectorError.invalidCommandId(commandId)
            }
            normalizedCommandId = candidate
            mergedParams["commandId"] = .string(candidate)
        }
        if let afterSequence {
            mergedParams["afterSequence"] = .uint(afterSequence)
        }

        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let plaintext = try encoder.encode(WireOperationPayload(op: op, params: mergedParams))
        return try await sendPlaintext(
            plaintext,
            commandId: normalizedCommandId,
            transport: mode,
            timestampMs: timestampMs,
            nonce: nonce
        )
    }

    /// Typed convenience overload decoding the decrypted JSON reply into `Response`.
    public func sendRequest<Response: Decodable & Sendable>(
        op: String,
        params: [String: RelayJSONValue] = [:],
        commandId: String? = nil,
        afterSequence: UInt64? = nil,
        transport mode: RelayTransportMode? = nil,
        timestampMs: UInt64? = nil,
        nonce: Nonce? = nil,
        as responseType: Response.Type = Response.self
    ) async throws -> Response {
        let data = try await sendRequest(
            op: op,
            params: params,
            commandId: commandId,
            afterSequence: afterSequence,
            transport: mode,
            timestampMs: timestampMs,
            nonce: nonce
        )
        do {
            return try JSONDecoder().decode(responseType, from: data)
        } catch {
            let reason = LocalizedText.fromError(error)
            throw RelayClientConnectorError.malformedResponse(
                LocalizedText(
                    "Failed to decode \(responseType): \(reason.en)",
                    zh: "解码 \(responseType) 失败：\(reason.zh)"
                )
            )
        }
    }

    /// Seals and sends raw plaintext bytes as a `RemoteRequest` (binary `0xc1` by default, or JSON).
    public func sendPlaintext(
        _ plaintext: Data,
        commandId: String? = nil,
        transport mode: RelayTransportMode? = nil,
        timestampMs: UInt64? = nil,
        nonce: Nonce? = nil
    ) async throws -> Data {
        guard session != nil else {
            throw RelayClientConnectorError.notPaired
        }
        let resolvedMode = mode ?? (configuration.preferBinaryTransport ? .binary : .json)

        guard let rawCommandId = commandId else {
            return try await executeSealedExchangeWithRetry(
                plaintext: plaintext,
                transportMode: resolvedMode,
                timestampMs: timestampMs,
                nonce: nonce
            )
        }

        let normalizedId = rawCommandId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard Self.isValidUUIDv4(normalizedId) else {
            throw RelayClientConnectorError.invalidCommandId(rawCommandId)
        }

        if let existing = outbox[normalizedId] {
            switch existing {
            case .completed(let cached):
                return cached
            case .inFlight(let existingTask):
                return try await existingTask.value
            }
        }

        try ensureOutboxCapacity()

        let task = Task<Data, Swift.Error> {
            do {
                let result = try await self.executeSealedExchangeWithRetry(
                    plaintext: plaintext,
                    transportMode: resolvedMode,
                    timestampMs: timestampMs,
                    nonce: nonce
                )
                self.markOutboxCompleted(commandId: normalizedId, result: result)
                return result
            } catch {
                self.removeOutboxEntry(commandId: normalizedId)
                throw error
            }
        }
        outbox[normalizedId] = .inFlight(task)
        outboxOrder.append(normalizedId)
        return try await task.value
    }

    // MARK: - SSE Event Stream & Incremental Recovery

    /// Opens an encrypted SSE stream on `/v1/remote/events` (`stream.thread`) with bounded buffering,
    /// opening-stream AAD decryption, exponential backoff + jitter reconnect, and `afterSequence` recovery.
    public func streamThreadEvents(
        threadId: String,
        afterSequence: UInt64? = nil,
        watch: Bool = false,
        deltaMode: String? = nil,
        transport mode: RelayTransportMode? = nil,
        reconnectOnCleanEOF: Bool = false
    ) throws -> AsyncThrowingStream<RelayStreamEvent, Swift.Error> {
        guard session != nil else {
            throw RelayClientConnectorError.notPaired
        }
        let trimmedThreadId = threadId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedThreadId.isEmpty else {
            throw RelayClientConnectorError.invalidConfiguration(
                LocalizedText("threadId must not be empty.", zh: "threadId 不能为空。")
            )
        }

        let resolvedMode = mode ?? (configuration.preferBinaryTransport ? .binary : .json)
        let initialCursor = afterSequence ?? lastSequenceByThread[trimmedThreadId] ?? 0
        let bufferLimit = configuration.maxEventBufferSize
        let idleTimeout = configuration.streamIdleTimeout
        let reconnectPolicy = configuration.reconnectPolicy
        let transportRef = self.transport
        let sleepFn = self.sleep
        let jitterFn = self.jitterProvider
        let bufferingPolicy: AsyncThrowingStream<RelayStreamEvent, Swift.Error>.Continuation.BufferingPolicy =
            watch ? .bufferingNewest(bufferLimit) : .bufferingOldest(bufferLimit)

        return AsyncThrowingStream(bufferingPolicy: bufferingPolicy) { continuation in
            let producerTask = Task.detached { [weak self] in
                var cursor = initialCursor
                var reconnectAttempt = 0

                while !Task.isCancelled {
                    guard let self else {
                        continuation.finish()
                        return
                    }
                    var openingLanRouteId: UInt64?
                    do {
                        let opening = try await self.buildStreamOpeningRequest(
                            threadId: trimmedThreadId,
                            afterSequence: cursor,
                            watch: watch,
                            deltaMode: deltaMode,
                            transportMode: resolvedMode
                        )
                        openingLanRouteId = opening.lanRouteId
                        let rawChunks = try await transportRef.openEventStream(
                            opening.httpRequest,
                            idleTimeout: idleTimeout
                        )
                        var parser = SSEEventParser()

                        for try await chunk in rawChunks {
                            if Task.isCancelled {
                                continuation.finish()
                                return
                            }
                            let frames = try parser.push(chunk)
                            for frame in frames {
                                let event = try Self.decryptStreamFrame(
                                    frame,
                                    threadId: trimmedThreadId,
                                    session: opening.session,
                                    openingRequest: opening.wireRequest
                                )
                                reconnectAttempt = 0
                                if event.seq > cursor {
                                    cursor = event.seq
                                    await self.recordLastSeenSequence(event.seq, for: trimmedThreadId)
                                    continuation.yield(event)
                                }
                            }
                        }

                        let trailingFrames = try parser.finish()
                        for frame in trailingFrames {
                            let event = try Self.decryptStreamFrame(
                                frame,
                                threadId: trimmedThreadId,
                                session: opening.session,
                                openingRequest: opening.wireRequest
                            )
                            reconnectAttempt = 0
                            if event.seq > cursor {
                                cursor = event.seq
                                await self.recordLastSeenSequence(event.seq, for: trimmedThreadId)
                                continuation.yield(event)
                            }
                        }

                        if !reconnectOnCleanEOF {
                            continuation.finish()
                            return
                        }
                    } catch {
                        if Task.isCancelled || error is CancellationError {
                            continuation.finish()
                            return
                        }
                        if let routeId = openingLanRouteId {
                            await self.fallbackLanRouteToRelay(
                                reason: "lan_stream_failed",
                                routeId: routeId
                            )
                            continue
                        }
                        // Non-retryable 401 PoP security errors (nonce_expired, invalid_signature,
                        // pop_nonce_expired) fail immediately; transient 401s backoff and reconnect.
                        if !Self.shouldRetry(error: error) {
                            continuation.finish(throwing: error)
                            return
                        }
                        if let maxAttempts = reconnectPolicy.maxAttempts, reconnectAttempt >= maxAttempts {
                            continuation.finish(
                                throwing: RelayClientConnectorError.reconnectExhausted(
                                    attempts: reconnectAttempt,
                                    lastReason: .fromError(error)
                                )
                            )
                            return
                        }

                        let baseDelay = reconnectPolicy.delay(
                            forAttempt: reconnectAttempt,
                            randomUnit: jitterFn()
                        )
                        let delay = Self.effectiveRetryDelay(baseDelay: baseDelay, error: error)
                        reconnectAttempt += 1
                        do {
                            try await sleepFn(delay)
                        } catch {
                            continuation.finish()
                            return
                        }
                        continue
                    }

                    // Reconnect path when `reconnectOnCleanEOF == true`.
                    if let maxAttempts = reconnectPolicy.maxAttempts, reconnectAttempt >= maxAttempts {
                        continuation.finish()
                        return
                    }
                    let delay = reconnectPolicy.delay(
                        forAttempt: reconnectAttempt,
                        randomUnit: jitterFn()
                    )
                    reconnectAttempt += 1
                    do {
                        try await sleepFn(delay)
                    } catch {
                        continuation.finish()
                        return
                    }
                }
                continuation.finish()
            }

            continuation.onTermination = { _ in
                producerTask.cancel()
            }
        }
    }

    /// Replays incremental events from `afterSequence` (or last seen sequence) into a bounded buffer
    /// until the stream drains cleanly to idle or `idleTimeout` elapses with no new events.
    public func drainThreadEventsUntilIdle(
        threadId: String,
        afterSequence: UInt64? = nil,
        maxEvents: Int? = nil,
        idleTimeout: TimeInterval? = nil,
        transport mode: RelayTransportMode? = nil
    ) async throws -> [RelayStreamEvent] {
        let limit = min(maxEvents ?? configuration.maxEventBufferSize, configuration.maxEventBufferSize)
        guard limit > 0 else { return [] }

        let stream = try streamThreadEvents(
            threadId: threadId,
            afterSequence: afterSequence,
            transport: mode,
            reconnectOnCleanEOF: false
        )

        guard let idleTimeout, idleTimeout > 0 else {
            var collected: [RelayStreamEvent] = []
            collected.reserveCapacity(min(limit, 64))
            for try await event in stream {
                collected.append(event)
                if collected.count >= limit {
                    break
                }
            }
            return collected
        }

        let coordinator = IdleDrainCoordinator()
        let sleepFn = self.sleep
        let collectedBox = LockedEventBuffer(capacity: limit)

        let consumerTask: Task<Void, Swift.Error> = Task.detached {
            for try await event in stream {
                let reachedLimit = collectedBox.append(event)
                if reachedLimit {
                    break
                }
                let nextTimer: Task<Void, Never> = Task.detached {
                    do {
                        try await sleepFn(idleTimeout)
                        coordinator.triggerIdle()
                    } catch {
                        return
                    }
                }
                coordinator.replaceTimer(nextTimer)
            }
        }
        coordinator.bindTarget(consumerTask)

        let initialTimer: Task<Void, Never> = Task.detached {
            do {
                try await sleepFn(idleTimeout)
                coordinator.triggerIdle()
            } catch {
                return
            }
        }
        coordinator.replaceTimer(initialTimer)

        defer {
            coordinator.replaceTimer(nil)
            consumerTask.cancel()
        }

        do {
            try await consumerTask.value
        } catch {
            if !coordinator.isIdleTriggered {
                throw error
            }
        }
        return collectedBox.snapshot()
    }

    // MARK: - Internal Helpers

    private struct StreamOpeningContext: Sendable {
        let session: RemoteSession
        let wireRequest: RemoteRequest
        let httpRequest: RelayHTTPRequest
        let lanRouteId: UInt64?
    }

    private func fallbackLanRouteToRelay(reason: String, routeId: UInt64) async {
        _ = await lanController?.fallbackPublishedRouteToRelay(reason: reason, routeId: routeId)
    }

    private final class LockedEventBuffer: @unchecked Sendable {
        private let lock = NSLock()
        private let capacity: Int
        private var events: [RelayStreamEvent] = []

        init(capacity: Int) {
            self.capacity = capacity
        }

        func append(_ event: RelayStreamEvent) -> Bool {
            lock.lock()
            defer { lock.unlock() }
            if events.count < capacity {
                events.append(event)
            }
            return events.count >= capacity
        }

        func snapshot() -> [RelayStreamEvent] {
            lock.lock()
            defer { lock.unlock() }
            return events
        }
    }

    private func buildStreamOpeningRequest(
        threadId: String,
        afterSequence: UInt64,
        watch: Bool = false,
        deltaMode: String? = nil,
        transportMode: RelayTransportMode
    ) async throws -> StreamOpeningContext {
        guard let activeSession = session else {
            throw RelayClientConnectorError.notPaired
        }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        var streamParams: [String: RelayJSONValue] = [
            "threadId": .string(threadId),
            "afterSequence": .uint(afterSequence),
        ]
        if watch {
            streamParams["watch"] = .bool(true)
        }
        if let deltaMode = deltaMode?.trimmingCharacters(in: .whitespacesAndNewlines), !deltaMode.isEmpty {
            streamParams["deltaMode"] = .string(deltaMode)
        }
        let payload = try encoder.encode(
            WireOperationPayload(
                op: "stream.thread",
                params: streamParams
            )
        )
        let wireRequest = try Envelope.sealRequest(
            session: activeSession,
            plaintext: payload,
            timestampMs: nowMs(),
            nonce: nonceProvider()
        )
        let (body, contentType) = try Self.encodeWireRequest(wireRequest, mode: transportMode)
        let targetURL: URL
        let lanRouteId: UInt64?
        if let lanController, let lanEndpoint = await lanController.activeLanEndpointWithRouteId() {
            lanRouteId = lanEndpoint.routeId
            targetURL = lanEndpoint.url
                .appendingPathComponent("v1")
                .appendingPathComponent("remote")
                .appendingPathComponent("events")
        } else {
            lanRouteId = nil
            targetURL = configuration.eventsURL
        }
        let connectTimeout = lanRouteId != nil
            ? min(configuration.streamConnectTimeout, LanDirectController.defaultProbeTimeout)
            : configuration.streamConnectTimeout
        let httpRequest = RelayHTTPRequest(
            url: targetURL,
            headers: configuration.authorizationHeaders(
                contentType: contentType,
                accept: "text/event-stream"
            ),
            body: body,
            timeout: connectTimeout
        )
        return StreamOpeningContext(
            session: activeSession,
            wireRequest: wireRequest,
            httpRequest: httpRequest,
            lanRouteId: lanRouteId
        )
    }

    private func recordLastSeenSequence(_ sequence: UInt64, for threadId: String) {
        let current = lastSequenceByThread[threadId] ?? 0
        if sequence > current {
            lastSequenceByThread[threadId] = sequence
        }
    }

    private func executeSealedExchangeWithRetry(
        plaintext: Data,
        transportMode: RelayTransportMode,
        timestampMs: UInt64?,
        nonce: Nonce?
    ) async throws -> Data {
        var attempt = 0
        while true {
            do {
                return try await executeSingleSealedExchange(
                    plaintext: plaintext,
                    transportMode: transportMode,
                    timestampMs: attempt == 0 ? timestampMs : nil,
                    nonce: attempt == 0 ? nonce : nil
                )
            } catch {
                if Task.isCancelled || error is CancellationError {
                    throw RelayClientConnectorError.cancelled
                }
                // Stop retrying immediately on non-retryable 401 PoP security rejections;
                // retry transient 401 route/session errors with exponential backoff and fresh PoP.
                guard Self.shouldRetry(error: error), attempt < configuration.maxRequestRetries else {
                    throw error
                }
                let baseDelay = configuration.reconnectPolicy.delay(
                    forAttempt: attempt,
                    randomUnit: jitterProvider()
                )
                let delay = Self.effectiveRetryDelay(baseDelay: baseDelay, error: error)
                attempt += 1
                try await sleep(delay)
            }
        }
    }

    private func executeSingleSealedExchange(
        plaintext: Data,
        transportMode: RelayTransportMode,
        timestampMs: UInt64?,
        nonce: Nonce?
    ) async throws -> Data {
        guard let activeSession = session else {
            throw RelayClientConnectorError.notPaired
        }
        let resolvedURL: URL
        let lanRouteId: UInt64?
        if let lanController, let lanEndpoint = await lanController.activeLanEndpointWithRouteId() {
            lanRouteId = lanEndpoint.routeId
            resolvedURL = lanEndpoint.url
                .appendingPathComponent("v1")
                .appendingPathComponent("remote")
                .appendingPathComponent("exchange")
        } else {
            lanRouteId = nil
            resolvedURL = configuration.exchangeURL
        }

        do {
            return try await performSingleSealedExchange(
                session: activeSession,
                plaintext: plaintext,
                transportMode: transportMode,
                url: resolvedURL,
                timeout: lanRouteId != nil
                    ? min(configuration.requestTimeout, LanDirectController.defaultProbeTimeout)
                    : configuration.requestTimeout,
                timestampMs: timestampMs,
                nonce: nonce
            )
        } catch {
            if let routeId = lanRouteId, !(error is CancellationError), !Task.isCancelled {
                await fallbackLanRouteToRelay(reason: "lan_exchange_failed", routeId: routeId)
                return try await performSingleSealedExchange(
                    session: activeSession,
                    plaintext: plaintext,
                    transportMode: transportMode,
                    url: configuration.exchangeURL,
                    timeout: configuration.requestTimeout,
                    timestampMs: nil,
                    nonce: nil
                )
            }
            throw error
        }
    }

    private func performSingleSealedExchange(
        session activeSession: RemoteSession,
        plaintext: Data,
        transportMode: RelayTransportMode,
        url: URL,
        timeout: TimeInterval,
        timestampMs: UInt64?,
        nonce: Nonce?
    ) async throws -> Data {
        let wireRequest = try Envelope.sealRequest(
            session: activeSession,
            plaintext: plaintext,
            timestampMs: timestampMs ?? nowMs(),
            nonce: nonce ?? nonceProvider()
        )
        let (encodedBody, contentType) = try Self.encodeWireRequest(wireRequest, mode: transportMode)
        let httpRequest = RelayHTTPRequest(
            url: url,
            headers: configuration.authorizationHeaders(contentType: contentType),
            body: encodedBody,
            timeout: timeout
        )
        let response = try await transport.send(httpRequest)
        guard (200...299).contains(response.statusCode) else {
            throw Self.mapHTTPStatusError(
                statusCode: response.statusCode,
                headers: response.headers,
                body: response.body
            )
        }
        let remoteReply = try Self.decodeRemoteReply(from: response.body)
        do {
            return try Envelope.openReply(
                session: activeSession,
                request: wireRequest,
                reply: remoteReply
            )
        } catch {
            throw RelayClientConnectorError.invalidReplyEnvelope
        }
    }

    private func ensureOutboxCapacity() throws {
        while outbox.count >= configuration.maxOutboxEntries {
            guard let evictIndex = outboxOrder.firstIndex(where: { key in
                if case .completed = outbox[key] {
                    return true
                }
                return false
            }) else {
                throw RelayClientConnectorError.outboxFull(limit: configuration.maxOutboxEntries)
            }
            let evictedKey = outboxOrder.remove(at: evictIndex)
            outbox.removeValue(forKey: evictedKey)
        }
    }

    private func markOutboxCompleted(commandId: String, result: Data) {
        guard outbox[commandId] != nil else { return }
        outbox[commandId] = .completed(result)
    }

    private func removeOutboxEntry(commandId: String) {
        outbox.removeValue(forKey: commandId)
        outboxOrder.removeAll { $0 == commandId }
    }

    private static func encodeWireRequest(
        _ request: RemoteRequest,
        mode: RelayTransportMode
    ) throws -> (body: Data, contentType: String) {
        switch mode {
        case .binary:
            let frame = try RequestFrame(request: request)
            return (FrameEncoder.encode(frame), "application/octet-stream")
        case .json:
            return (try JSONEncoder().encode(request), "application/json")
        }
    }

    private static func decodeRemoteReply(from data: Data) throws -> RemoteReply {
        if data.first == ReplyFrame.tag.rawValue {
            do {
                let frame = try FrameDecoder.decodeReplyFrame(from: data)
                return frame.toRemoteReply()
            } catch {
                throw RelayClientConnectorError.invalidReplyEnvelope
            }
        }
        do {
            return try JSONDecoder().decode(RemoteReply.self, from: data)
        } catch {
            throw RelayClientConnectorError.invalidReplyEnvelope
        }
    }

    private static func decryptStreamFrame(
        _ frameData: Data,
        threadId: String,
        session: RemoteSession,
        openingRequest: RemoteRequest
    ) throws -> RelayStreamEvent {
        let reply: RemoteReply
        do {
            reply = try JSONDecoder().decode(RemoteReply.self, from: frameData)
        } catch {
            throw RelayClientConnectorError.invalidStreamEvent(
                LocalizedText("SSE frame is not a valid {iv,body} envelope.", zh: "SSE 数据帧不是有效的 {iv,body} 加密信封。")
            )
        }
        let plaintext: Data
        do {
            plaintext = try Envelope.openReply(
                session: session,
                request: openingRequest,
                reply: reply
            )
        } catch {
            throw RelayClientConnectorError.invalidReplyEnvelope
        }
        let envelope: StreamSequenceEnvelope
        do {
            envelope = try JSONDecoder().decode(StreamSequenceEnvelope.self, from: plaintext)
        } catch {
            throw RelayClientConnectorError.invalidStreamEvent(
                LocalizedText("Decrypted SSE payload is missing integer seq.", zh: "解密后的 SSE 负载缺少整数序列号 seq。")
            )
        }
        return RelayStreamEvent(threadId: threadId, seq: envelope.seq, payload: plaintext)
    }

    private static let popSecuritySignalCodes: [String] = [
        "pop_nonce_expired",
        "nonce_expired",
        "nonce_replayed",
        "invalid_signature",
        "invalid_pop",
        "pop_invalid",
        "invalid_proof",
        "proof_expired",
        "clock_skew",
    ]

    private static let popSecuritySignalPhrases: [(phrase: String, code: String)] = [
        ("invalid device signature", "invalid_signature"),
        ("invalid proof", "invalid_proof"),
        ("nonce expired", "nonce_expired"),
        ("nonce replayed", "nonce_replayed"),
    ]

    /// Inspects HTTP 401 headers and body for non-retryable PoP security rejections.
    /// Returns `nil` when the 401 appears to be a transient route/session failure safe to retry.
    internal static func detectPoPSecurityRejection(
        headers: [String: String],
        body: Data
    ) -> (code: String, detail: String?)? {
        var normalizedHeaders: [String: String] = [:]
        for (key, value) in headers {
            normalizedHeaders[key.lowercased()] = value
        }

        let priorityHeaderKeys = [
            "x-cobyte-error",
            "x-cobyte-auth-error",
            "x-error-code",
            "www-authenticate",
        ]
        for key in priorityHeaderKeys {
            if let value = normalizedHeaders[key],
               let matchedCode = matchPoPSecuritySignal(in: value)
            {
                return (matchedCode, value.trimmingCharacters(in: .whitespacesAndNewlines))
            }
        }
        for (key, value) in normalizedHeaders where !priorityHeaderKeys.contains(key) {
            if let matchedCode = matchPoPSecuritySignal(in: value) {
                return (matchedCode, value.trimmingCharacters(in: .whitespacesAndNewlines))
            }
        }

        if !body.isEmpty,
           let json = try? JSONSerialization.jsonObject(with: body) as? [String: Any]
        {
            if let errorObject = json["error"] as? [String: Any] {
                if let rawCode = errorObject["code"] as? String {
                    let normalized = rawCode.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    if let matched = matchPoPSecuritySignal(in: normalized) ?? (normalized.hasPrefix("pop_") ? normalized : nil) {
                        let detail = (errorObject["message"] as? String)
                            ?? (errorObject["detail"] as? String)
                            ?? (json["message"] as? String)
                        return (matched, detail?.trimmingCharacters(in: .whitespacesAndNewlines))
                    }
                }
                for key in ["message", "reason", "detail"] {
                    if let text = errorObject[key] as? String,
                       let matched = matchPoPSecuritySignal(in: text)
                    {
                        return (matched, text.trimmingCharacters(in: .whitespacesAndNewlines))
                    }
                }
            }
            if let rawCode = json["code"] as? String {
                let normalized = rawCode.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                if let matched = matchPoPSecuritySignal(in: normalized) ?? (normalized.hasPrefix("pop_") ? normalized : nil) {
                    let detail = (json["message"] as? String)
                        ?? (json["error"] as? String)
                        ?? (json["detail"] as? String)
                    return (matched, detail?.trimmingCharacters(in: .whitespacesAndNewlines))
                }
            }
            for key in ["error", "reason", "message", "detail"] {
                if let text = json[key] as? String,
                   let matched = matchPoPSecuritySignal(in: text)
                {
                    return (matched, text.trimmingCharacters(in: .whitespacesAndNewlines))
                }
            }
        }

        if let bodyText = String(data: body, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !bodyText.isEmpty,
           let matched = matchPoPSecuritySignal(in: bodyText)
        {
            return (matched, bodyText)
        }

        return nil
    }

    private static func matchPoPSecuritySignal(in text: String) -> String? {
        let lowercased = text.lowercased()
        for code in popSecuritySignalCodes where lowercased.contains(code) {
            return code
        }
        for entry in popSecuritySignalPhrases where lowercased.contains(entry.phrase) {
            return entry.code
        }
        return nil
    }

    internal static func mapHTTPStatusError(
        statusCode: Int,
        headers: [String: String],
        body: Data
    ) -> RelayClientConnectorError {
        let bodyText = String(data: body, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
        switch statusCode {
        case 401:
            if let rejection = detectPoPSecurityRejection(headers: headers, body: body) {
                let localizedDetail = rejection.detail.flatMap { text -> LocalizedText? in
                    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                    return trimmed.isEmpty ? nil : RelayClientConnectorError.localizeServerDetail(trimmed)
                }
                return .popSecurityRejection(code: rejection.code, detail: localizedDetail)
            }
            return .unauthorized
        case 403:
            return .forbidden
        case 409:
            let conflictDetail = (bodyText?.isEmpty == false)
                ? RelayClientConnectorError.localizeServerDetail(bodyText!)
                : LocalizedText("Host confirmation required.", zh: "需要主机端确认。")
            return .conflict(conflictDetail)
        case 429:
            let retryAfter = headers["retry-after"].flatMap { TimeInterval($0.trimmingCharacters(in: .whitespaces)) }
            return .rateLimited(retryAfterSeconds: retryAfter)
        default:
            let localizedMessage = (bodyText?.isEmpty == false)
                ? RelayClientConnectorError.localizeServerDetail(bodyText!)
                : nil
            return .httpError(statusCode: statusCode, message: localizedMessage)
        }
    }

    private static func shouldRetry(error: Swift.Error) -> Bool {
        if let connectorError = error as? RelayClientConnectorError {
            return connectorError.isRetryable
        }
        if let urlError = error as? URLError {
            return urlError.code != .cancelled
        }
        return false
    }

    private static func effectiveRetryDelay(baseDelay: TimeInterval, error: Swift.Error) -> TimeInterval {
        if case RelayClientConnectorError.rateLimited(let retryAfter?) = error, retryAfter > baseDelay {
            return retryAfter
        }
        return baseDelay
    }

    /// Validates RFC 4122 UUIDv4 format matching `RemoteOrchestration.ts`.
    internal static func isValidUUIDv4(_ value: String) -> Bool {
        let bytes = Array(value.utf8)
        guard bytes.count == 36 else { return false }
        for (index, byte) in bytes.enumerated() {
            switch index {
            case 8, 13, 18, 23:
                guard byte == 0x2D else { return false }
            case 14:
                guard byte == 0x34 else { return false }
            case 19:
                let isVariant = byte == 0x38 || byte == 0x39
                    || byte == 0x61 || byte == 0x62
                    || byte == 0x41 || byte == 0x42
                guard isVariant else { return false }
            default:
                let isHex = (byte >= 0x30 && byte <= 0x39)
                    || (byte >= 0x61 && byte <= 0x66)
                    || (byte >= 0x41 && byte <= 0x46)
                guard isHex else { return false }
            }
        }
        return true
    }
}
