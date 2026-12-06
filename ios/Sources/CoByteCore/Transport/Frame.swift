import Foundation

/// Generic tagged frame with a one-byte discriminator and opaque payload.
public struct Frame: Equatable, Sendable {
    public enum Tag: UInt8, Equatable, Sendable {
        case request = 0xc1
        case reply = 0xc2
    }

    public let tag: Tag
    public let payload: Data

    public init(tag: Tag, payload: Data) {
        self.tag = tag
        self.payload = Data(payload)
    }
}

/// Binary `0xc1` request frame matching `packages/surface-bridge/src/transport.ts`:
/// `1B tag (0xc1) | 36B UTF-8 UUID | 8B BE u64 ms | 12B nonce | 64B raw P-256 PoP | >=16B payload`.
public struct RequestFrame: Equatable, Sendable {
    public static let tag: Frame.Tag = .request
    public static let deviceIdByteCount = DeviceUUID.utf8ByteCount
    public static let timestampByteCount = 8
    public static let nonceByteCount = Nonce.byteCount
    public static let popByteCount = 64
    public static let minimumPayloadByteCount = 16
    public static let headerByteCount = 1 + deviceIdByteCount + timestampByteCount + nonceByteCount + popByteCount
    public static let minimumFrameByteCount = headerByteCount + minimumPayloadByteCount

    public let deviceId: DeviceUUID
    public let timestampMs: UInt64
    public let nonce: Nonce
    public let pop: Data
    public let payload: Data

    public init(
        deviceId: DeviceUUID,
        timestampMs: UInt64,
        nonce: Nonce,
        pop: Data,
        payload: Data
    ) throws {
        guard pop.count == Self.popByteCount else {
            throw FrameValidationError.invalidProofLength(expected: Self.popByteCount, actual: pop.count)
        }
        guard payload.count >= Self.minimumPayloadByteCount else {
            throw FrameValidationError.payloadTooShort(
                minimum: Self.minimumPayloadByteCount,
                actual: payload.count
            )
        }
        self.deviceId = deviceId
        self.timestampMs = timestampMs
        self.nonce = nonce
        self.pop = Data(pop)
        self.payload = Data(payload)
    }

    /// Builds a validated `0xc1` frame from a JSON wire `RemoteRequest`.
    public init(request: RemoteRequest) throws {
        guard let deviceId = DeviceUUID(rawValue: request.deviceId) else {
            throw FrameValidationError.invalidDeviceId
        }
        guard let nonce = Nonce(base64URLEncoded: request.nonce) else {
            throw FrameValidationError.invalidNonce
        }
        guard let pop = Data(base64URLEncoded: request.proof),
              let payload = Data(base64URLEncoded: request.body)
        else {
            throw FrameValidationError.invalidBase64URL
        }
        try self.init(
            deviceId: deviceId,
            timestampMs: request.time,
            nonce: nonce,
            pop: pop,
            payload: payload
        )
    }

    public func toRemoteRequest() -> RemoteRequest {
        RemoteRequest(
            deviceId: deviceId,
            nonce: nonce,
            timestampMs: timestampMs,
            body: payload,
            proof: pop
        )
    }
}

/// Binary `0xc2` reply frame matching `packages/surface-bridge/src/transport.ts`:
/// `1B tag (0xc2) | 12B IV | >=16B payload`.
public struct ReplyFrame: Equatable, Sendable {
    public static let tag: Frame.Tag = .reply
    public static let nonceByteCount = Nonce.byteCount
    public static let minimumPayloadByteCount = 16
    public static let headerByteCount = 1 + nonceByteCount
    public static let minimumFrameByteCount = headerByteCount + minimumPayloadByteCount

    public let nonce: Nonce
    public let payload: Data

    public init(nonce: Nonce, payload: Data) throws {
        guard payload.count >= Self.minimumPayloadByteCount else {
            throw FrameValidationError.payloadTooShort(
                minimum: Self.minimumPayloadByteCount,
                actual: payload.count
            )
        }
        self.nonce = nonce
        self.payload = Data(payload)
    }

    /// Builds a validated `0xc2` frame from a JSON wire `RemoteReply`.
    public init(reply: RemoteReply) throws {
        guard let nonce = Nonce(base64URLEncoded: reply.iv) else {
            throw FrameValidationError.invalidNonce
        }
        guard let payload = Data(base64URLEncoded: reply.body) else {
            throw FrameValidationError.invalidBase64URL
        }
        try self.init(nonce: nonce, payload: payload)
    }

    public func toRemoteReply() -> RemoteReply {
        RemoteReply(nonce: nonce, body: payload)
    }
}
