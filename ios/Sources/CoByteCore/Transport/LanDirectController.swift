import CryptoKit
import Foundation

/// Address family reported in LAN direct candidate offers (`plugins/plugin-remote-gateway/src/lan.ts`).
public enum LanAddressFamily: String, Codable, Equatable, Hashable, Sendable {
    case ipv4
    case ipv6
}

/// Transport URL scheme for LAN direct candidate endpoints.
public enum LanScheme: String, Codable, Equatable, Hashable, Sendable {
    case https
    case http
}

/// Single sanitized private LAN endpoint offered by the PC host during the bounded 60s window.
public struct LanCandidateEndpoint: Codable, Equatable, Hashable, Sendable {
    public let hostId: String
    public let family: LanAddressFamily
    public let address: String
    public let port: Int
    public let scheme: LanScheme
    public let fingerprint: String
    public let nonce: String
    public let expiresAt: UInt64

    public init(
        hostId: String,
        family: LanAddressFamily,
        address: String,
        port: Int,
        scheme: LanScheme,
        fingerprint: String,
        nonce: String,
        expiresAt: UInt64
    ) {
        self.hostId = hostId
        self.family = family
        self.address = address
        self.port = port
        self.scheme = scheme
        self.fingerprint = fingerprint
        self.nonce = nonce
        self.expiresAt = expiresAt
    }
}

/// Bounded 60-second LAN candidate offer returned by `lan.candidates`.
public struct LanCandidateExchangePayload: Codable, Equatable, Sendable {
    public let enabled: Bool
    public let hostId: String
    public let windowSeconds: Int
    public let issuedAt: UInt64
    public let expiresAt: UInt64
    public let nonce: String
    public let fingerprint: String
    public let candidates: [LanCandidateEndpoint]

    public init(
        enabled: Bool,
        hostId: String,
        windowSeconds: Int = LanDirectController.exchangeWindowSeconds,
        issuedAt: UInt64,
        expiresAt: UInt64,
        nonce: String,
        fingerprint: String,
        candidates: [LanCandidateEndpoint]
    ) {
        self.enabled = enabled
        self.hostId = hostId
        self.windowSeconds = windowSeconds
        self.issuedAt = issuedAt
        self.expiresAt = expiresAt
        self.nonce = nonce
        self.fingerprint = fingerprint
        self.candidates = candidates
    }
}

/// Authenticated E2EE reply returned by `lan.probe` on a LAN candidate endpoint.
public struct LanProbeReply: Codable, Equatable, Sendable {
    public let ok: Bool
    public let hostId: String
    public let fingerprint: String
    public let nonce: String
    public let echoedAt: UInt64

    public init(
        ok: Bool,
        hostId: String,
        fingerprint: String,
        nonce: String,
        echoedAt: UInt64
    ) {
        self.ok = ok
        self.hostId = hostId
        self.fingerprint = fingerprint
        self.nonce = nonce
        self.echoedAt = echoedAt
    }
}

/// Active transport route chosen by `LanDirectController`.
public enum TransportRouteMode: Equatable, Sendable {
    case relay
    case lanDirect(origin: URL, hostId: String)
}

/// Manages bounded 60s LAN direct candidate validation, SHA-256 fingerprint pinning,
/// max-3 probe attempts, a single monotonic 1.5s total fallback budget, and immediate cleanup on disable.
public actor LanDirectController {
    public static let exchangeWindowSeconds: Int = 60
    public static let exchangeWindowMs: UInt64 = 60_000
    public static let maxProbeRetries: Int = 3
    public static let fallbackBudgetMs: UInt64 = 1_500
    public static let totalFallbackBudget: Duration = .milliseconds(1_500)
    public static let defaultProbeTimeout: TimeInterval = 1.5

    public typealias ProbeHandler = @Sendable (
        _ candidate: LanCandidateEndpoint,
        _ origin: URL
    ) async throws -> LanProbeReply

    private let probeHandler: ProbeHandler
    private let probeTimeout: TimeInterval
    private var enabled: Bool = false
    private var route: TransportRouteMode = .relay
    private var cachedOffer: LanCandidateExchangePayload?
    private var probeAttemptCount: Int = 0
    private var fallbackReason: String?
    private var lastMeasuredLatencyMs: Int?
    private var attemptGeneration: UInt64 = 0

    public init(
        probeTimeout: TimeInterval = LanDirectController.defaultProbeTimeout,
        probeHandler: @escaping ProbeHandler
    ) {
        self.probeTimeout = max(0.1, probeTimeout)
        self.probeHandler = probeHandler
    }

    public func isEnabled() -> Bool {
        enabled
    }

    public func activeRoute() -> TransportRouteMode {
        route
    }

    public func activeOffer() -> LanCandidateExchangePayload? {
        cachedOffer
    }

    public func lastProbeAttemptCount() -> Int {
        probeAttemptCount
    }

    public func lastFallbackReason() -> String? {
        fallbackReason
    }

    public func lastLatencyMs() -> Int? {
        lastMeasuredLatencyMs
    }

    /// Toggles LAN direct support; disabling immediately tears down any active LAN route and clears cached offers.
    public func setEnabled(_ isEnabled: Bool) {
        enabled = isEnabled
        if !isEnabled {
            attemptGeneration &+= 1
            route = .relay
            cachedOffer = nil
            probeAttemptCount = 0
            lastMeasuredLatencyMs = nil
            fallbackReason = "lan_direct_disabled"
        }
    }

    /// Computes `sha256:<base64url(SHA256(UTF8(signingKey)))>`, matching `deriveHostKeyFingerprint` in `lan.ts`.
    public static func deriveHostKeyFingerprint(signingKeyBase64URL: String) -> String {
        let digest = Data(SHA256.hash(data: Data(signingKeyBase64URL.utf8)))
        return "sha256:\(digest.base64URLEncodedString())"
    }

    /// Accepts RFC1918 IPv4, Tailscale CGNAT (`100.64.0.0/10`), IPv4 loopback, IPv6 ULA (`fc00::/7`), `::1`, or `localhost`.
    /// Blocks public internet IPs and link-local / cloud metadata addresses (`169.254.169.254`, `fe80::/10`).
    public static func isPrivateLanAddress(_ raw: String) -> Bool {
        var host = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if host.hasPrefix("[") && host.hasSuffix("]") {
            host = String(host.dropFirst().dropLast())
        }
        guard !host.isEmpty else { return false }
        if host == "localhost" || host == "::1" {
            return true
        }
        let v4Candidate = host.hasPrefix("::ffff:") ? String(host.dropFirst(7)) : host
        let octets = v4Candidate.split(separator: ".", omittingEmptySubsequences: false)
        if octets.count == 4, let parsed = parseIPv4Octets(octets) {
            let a = parsed[0]
            let b = parsed[1]
            if a == 127 || a == 10 { return true }
            if a == 100 && b >= 64 && b <= 127 { return true }
            if a == 172 && b >= 16 && b <= 31 { return true }
            if a == 192 && b == 168 { return true }
            return false
        }
        if host.contains(":"), isValidIPv6Syntax(host) {
            return host.hasPrefix("fc") || host.hasPrefix("fd")
        }
        return false
    }

    /// Builds a validated private LAN origin URL (`<scheme>://<host>:<port>`) or returns `nil` if rejected.
    public static func candidateOriginURL(_ candidate: LanCandidateEndpoint) -> URL? {
        guard candidate.port >= 1 && candidate.port <= 65_535 else {
            return nil
        }
        var bare = candidate.address.trimmingCharacters(in: .whitespacesAndNewlines)
        if bare.hasPrefix("[") && bare.hasSuffix("]") {
            bare = String(bare.dropFirst().dropLast())
        }
        guard isPrivateLanAddress(bare) else {
            return nil
        }
        let hostPart = bare.contains(":") ? "[\(bare)]" : bare
        return URL(string: "\(candidate.scheme.rawValue)://\(hostPart):\(candidate.port)")
    }

    /// Validates a bounded 60s LAN candidate offer, pins the host signing-key SHA-256 fingerprint,
    /// probes at most `maxProbeRetries` (3) endpoints under a single monotonic `ContinuousClock` deadline,
    /// and falls back cleanly to Relay on any failure or budget exhaustion.
    public func evaluateOffer(
        _ offer: LanCandidateExchangePayload,
        expectedSigningKey: String,
        nowMs: UInt64 = UInt64(Date().timeIntervalSince1970 * 1000),
        deadline: ContinuousClock.Instant? = nil
    ) async -> TransportRouteMode {
        attemptGeneration &+= 1
        let generation = attemptGeneration
        let clock = ContinuousClock()
        let effectiveDeadline = deadline ?? (clock.now + Self.totalFallbackBudget)
        probeAttemptCount = 0
        guard enabled else {
            return finishFallbackIfCurrent(generation: generation, reason: "lan_direct_disabled")
        }
        guard offer.enabled else {
            return finishFallbackIfCurrent(generation: generation, reason: "offer_disabled")
        }
        guard offer.expiresAt > nowMs else {
            return finishFallbackIfCurrent(generation: generation, reason: "offer_expired")
        }
        guard offer.expiresAt <= offer.issuedAt &+ Self.exchangeWindowMs else {
            return finishFallbackIfCurrent(generation: generation, reason: "offer_window_exceeded")
        }

        let expectedFingerprint = Self.deriveHostKeyFingerprint(signingKeyBase64URL: expectedSigningKey)
        guard offer.fingerprint == expectedFingerprint else {
            return finishFallbackIfCurrent(generation: generation, reason: "fingerprint_mismatch")
        }

        let validCandidates = offer.candidates.filter { candidate in
            candidate.hostId == offer.hostId
                && candidate.fingerprint == expectedFingerprint
                && candidate.nonce == offer.nonce
                && candidate.expiresAt > nowMs
                && Self.candidateOriginURL(candidate) != nil
        }
        guard !validCandidates.isEmpty else {
            return finishFallbackIfCurrent(generation: generation, reason: "no_valid_private_candidates")
        }

        cachedOffer = offer
        var budgetExhausted = false
        for candidate in validCandidates.prefix(Self.maxProbeRetries) {
            guard !Task.isCancelled, enabled, attemptGeneration == generation else {
                return finishFallbackIfCurrent(
                    generation: generation,
                    reason: enabled ? "lan_probe_budget_exceeded" : "lan_direct_disabled"
                )
            }
            let loopNow = clock.now
            guard loopNow < effectiveDeadline else {
                budgetExhausted = true
                break
            }
            let remainingSeconds = Self.seconds(from: loopNow.duration(to: effectiveDeadline))
            guard remainingSeconds > 0 else {
                budgetExhausted = true
                break
            }
            let perProbeSeconds = min(probeTimeout, remainingSeconds)
            let probeDeadline = min(effectiveDeadline, loopNow + Self.duration(fromSeconds: perProbeSeconds))

            guard let origin = Self.candidateOriginURL(candidate) else {
                continue
            }
            probeAttemptCount += 1
            let start = clock.now
            do {
                let reply = try await Self.runWithDeadline(until: probeDeadline) { [probeHandler] in
                    try await probeHandler(candidate, origin)
                }
                guard !Task.isCancelled, enabled, attemptGeneration == generation else {
                    return finishFallbackIfCurrent(
                        generation: generation,
                        reason: enabled ? "lan_probe_budget_exceeded" : "lan_direct_disabled"
                    )
                }
                guard clock.now <= effectiveDeadline else {
                    budgetExhausted = true
                    break
                }
                if reply.ok
                    && reply.hostId == offer.hostId
                    && reply.fingerprint == expectedFingerprint
                    && reply.nonce == offer.nonce
                {
                    let elapsedSeconds = Self.seconds(from: start.duration(to: clock.now))
                    let elapsedMs = max(1, Int((elapsedSeconds * 1000.0).rounded()))
                    route = .lanDirect(origin: origin, hostId: offer.hostId)
                    lastMeasuredLatencyMs = elapsedMs
                    fallbackReason = nil
                    return route
                }
            } catch {
                if Task.isCancelled || clock.now >= effectiveDeadline {
                    budgetExhausted = true
                    break
                }
                // Probe failure falls through to next candidate or Relay fallback.
            }
        }

        return finishFallbackIfCurrent(
            generation: generation,
            reason: budgetExhausted ? "lan_probe_budget_exceeded" : "probe_failed"
        )
    }

    /// Alias for `evaluateOffer(_:expectedSigningKey:nowMs:deadline:)` kept for existing callers.
    public func acceptOffer(
        _ offer: LanCandidateExchangePayload,
        expectedSigningKey: String,
        nowMs: UInt64 = UInt64(Date().timeIntervalSince1970 * 1000),
        deadline: ContinuousClock.Instant? = nil
    ) async -> TransportRouteMode {
        await evaluateOffer(
            offer,
            expectedSigningKey: expectedSigningKey,
            nowMs: nowMs,
            deadline: deadline
        )
    }

    /// Immediately switches transport routing back to Relay without resetting Outbox or `afterSequence`.
    @discardableResult
    public func fallbackToRelay(reason: String) -> TransportRouteMode {
        attemptGeneration &+= 1
        route = .relay
        cachedOffer = nil
        lastMeasuredLatencyMs = nil
        fallbackReason = reason
        return .relay
    }

    private func finishFallbackIfCurrent(generation: UInt64, reason: String) -> TransportRouteMode {
        guard attemptGeneration == generation else {
            return route
        }
        route = .relay
        cachedOffer = nil
        lastMeasuredLatencyMs = nil
        fallbackReason = reason
        return .relay
    }

    /// Resolves the active `/v1/remote/exchange` endpoint URL (direct LAN origin or Relay URL).
    public func effectiveExchangeURL(relayExchangeURL: URL) -> URL {
        switch route {
        case .relay:
            return relayExchangeURL
        case .lanDirect(let origin, _):
            return origin
                .appendingPathComponent("v1")
                .appendingPathComponent("remote")
                .appendingPathComponent("exchange")
        }
    }

    /// Resolves the active `/v1/remote/events` SSE endpoint URL (direct LAN origin or Relay URL).
    public func effectiveEventsURL(relayEventsURL: URL) -> URL {
        switch route {
        case .relay:
            return relayEventsURL
        case .lanDirect(let origin, _):
            return origin
                .appendingPathComponent("v1")
                .appendingPathComponent("remote")
                .appendingPathComponent("events")
        }
    }

    /// Resolves the active `/v1/remote/ws-tunnel` endpoint URL (direct LAN origin or Relay URL).
    public func effectiveWebSocketTunnelURL(relayBaseURL: URL) -> URL {
        let base: URL
        switch route {
        case .relay:
            base = relayBaseURL
        case .lanDirect(let origin, _):
            base = origin
        }
        return base
            .appendingPathComponent("v1")
            .appendingPathComponent("remote")
            .appendingPathComponent("ws-tunnel")
    }

    /// Builds a live probe handler that verifies `lan.probe` over an isolated private-LAN HTTP/HTTPS
    /// `RelayClientConnector` with a tight timeout budget so unresponsive LAN candidates fall back cleanly.
    public static func makeLiveProbeHandler(
        configuration: RelayClientConfiguration,
        session: RemoteSession,
        transport: (any RelayTransport)? = nil,
        probeTimeout: TimeInterval = LanDirectController.defaultProbeTimeout
    ) -> ProbeHandler {
        let resolvedTimeout = max(0.2, probeTimeout)
        return { candidate, origin in
            let lanConfig = RelayClientConfiguration(
                baseURL: origin,
                routeToken: configuration.routeToken,
                deviceToken: configuration.deviceToken,
                requestTimeout: resolvedTimeout,
                streamConnectTimeout: resolvedTimeout,
                streamIdleTimeout: configuration.streamIdleTimeout,
                preferBinaryTransport: configuration.preferBinaryTransport,
                reconnectPolicy: configuration.reconnectPolicy,
                maxRequestRetries: 0,
                maxEventBufferSize: configuration.maxEventBufferSize,
                maxOutboxEntries: configuration.maxOutboxEntries,
                allowVerifiedPrivateLanHTTP: true
            )
            let probeConnector = try RelayClientConnector(
                configuration: lanConfig,
                session: session,
                transport: transport
            )
            return try await probeConnector.probeLanCandidate(
                nonce: candidate.nonce,
                fingerprint: candidate.fingerprint
            )
        }
    }

    private static func runWithDeadline<T: Sendable>(
        until deadline: ContinuousClock.Instant,
        operation: @escaping @Sendable () async throws -> T
    ) async throws -> T {
        let clock = ContinuousClock()
        guard clock.now < deadline else {
            throw URLError(.timedOut)
        }
        return try await withThrowingTaskGroup(of: T.self) { group in
            group.addTask {
                try await operation()
            }
            group.addTask {
                try await clock.sleep(until: deadline)
                throw URLError(.timedOut)
            }
            guard let first = try await group.next() else {
                throw URLError(.timedOut)
            }
            group.cancelAll()
            return first
        }
    }

    private static func seconds(from duration: Duration) -> TimeInterval {
        let (seconds, attoseconds) = duration.components
        return TimeInterval(seconds) + TimeInterval(attoseconds) / 1e18
    }

    private static func duration(fromSeconds seconds: TimeInterval) -> Duration {
        let clamped = max(0.0, seconds)
        let ms = Int64((clamped * 1_000.0).rounded(.down))
        return .milliseconds(max(1, ms))
    }

    private static func parseIPv4Octets(_ octets: [Substring]) -> [Int]? {
        var result: [Int] = []
        result.reserveCapacity(4)
        for part in octets {
            guard !part.isEmpty, part.count <= 3, let value = Int(part), value >= 0, value <= 255 else {
                return nil
            }
            result.append(value)
        }
        return result
    }

    private static func isValidIPv6Syntax(_ value: String) -> Bool {
        for scalar in value.unicodeScalars {
            let v = scalar.value
            let valid = (v >= 0x30 && v <= 0x39)
                || (v >= 0x61 && v <= 0x66)
                || v == 0x3A
            if !valid {
                return false
            }
        }
        return value.count >= 3 && value.count <= 45
    }
}

public extension RelayClientConnector {
    /// Requests a bounded 60-second LAN direct candidate offer over the E2EE channel (`lan.candidates`).
    func fetchLanCandidates() async throws -> LanCandidateExchangePayload {
        try await sendRequest(
            op: "lan.candidates",
            params: [:],
            as: LanCandidateExchangePayload.self
        )
    }

    /// Sends an authenticated E2EE `lan.probe` verification request against an offered nonce and fingerprint.
    func probeLanCandidate(nonce: String, fingerprint: String) async throws -> LanProbeReply {
        try await sendRequest(
            op: "lan.probe",
            params: [
                "nonce": .string(nonce),
                "fingerprint": .string(fingerprint),
            ],
            as: LanProbeReply.self
        )
    }
}
