import Foundation
#if canImport(Network)
import Network
#endif

/// Primary network interface classification reported by `NetworkPathObserving`.
public enum NetworkInterfaceKind: String, Codable, Equatable, Hashable, Sendable {
    case wifi
    case cellular
    case wiredEthernet
    case loopback
    case other
    case none
}

/// Immutable snapshot of the device's current network path state.
public struct NetworkPathSnapshot: Equatable, Hashable, Sendable {
    public let isSatisfied: Bool
    public let interfaceKind: NetworkInterfaceKind
    public let isExpensive: Bool
    public let isConstrained: Bool
    public let timestampMs: UInt64

    public init(
        isSatisfied: Bool = true,
        interfaceKind: NetworkInterfaceKind = .wifi,
        isExpensive: Bool = false,
        isConstrained: Bool = false,
        timestampMs: UInt64 = UInt64(max(0, Date().timeIntervalSince1970 * 1000.0))
    ) {
        self.isSatisfied = isSatisfied
        self.interfaceKind = interfaceKind
        self.isExpensive = isExpensive
        self.isConstrained = isConstrained
        self.timestampMs = timestampMs
    }

    /// True when the interface can reach private RFC1918/ULA LAN peers directly.
    public var supportsLanDirect: Bool {
        guard isSatisfied else { return false }
        switch interfaceKind {
        case .wifi, .wiredEthernet, .loopback:
            return true
        case .cellular, .other, .none:
            return false
        }
    }
}

/// Protocol abstracting Apple `NWPathMonitor` so `AppConnectionManager` can be tested deterministically.
public protocol NetworkPathObserving: Sendable {
    var currentSnapshot: NetworkPathSnapshot { get }
    func start(onChange: @escaping @Sendable (NetworkPathSnapshot) -> Void)
    func stop()
}

/// Default `Network.NWPathMonitor`-backed path observer detecting Wi-Fi <-> Cellular transitions in milliseconds.
public final class SystemNetworkPathMonitor: NetworkPathObserving, @unchecked Sendable {
    private let lock = NSLock()
    private var snapshot = NetworkPathSnapshot(
        isSatisfied: true,
        interfaceKind: .other,
        isExpensive: false,
        isConstrained: false
    )
    private var isStarted = false
    #if canImport(Network)
    private var monitor: NWPathMonitor?
    private let queue = DispatchQueue(label: "eat.didyou.cobyte.network-path-monitor", qos: .utility)
    #endif

    public init() {}

    deinit {
        stop()
    }

    public var currentSnapshot: NetworkPathSnapshot {
        lock.lock()
        defer { lock.unlock() }
        return snapshot
    }

    public func start(onChange: @escaping @Sendable (NetworkPathSnapshot) -> Void) {
        #if canImport(Network)
        lock.lock()
        if isStarted {
            lock.unlock()
            return
        }
        isStarted = true
        let nwMonitor = NWPathMonitor()
        self.monitor = nwMonitor
        lock.unlock()

        nwMonitor.pathUpdateHandler = { [weak self] path in
            let next = Self.mapPath(path)
            guard let self else { return }
            self.lock.lock()
            let previous = self.snapshot
            self.snapshot = next
            self.lock.unlock()
            if previous.isSatisfied != next.isSatisfied
                || previous.interfaceKind != next.interfaceKind
                || previous.isExpensive != next.isExpensive
                || previous.isConstrained != next.isConstrained
            {
                onChange(next)
            }
        }
        nwMonitor.start(queue: queue)
        #else
        lock.lock()
        isStarted = true
        lock.unlock()
        _ = onChange
        #endif
    }

    public func stop() {
        #if canImport(Network)
        lock.lock()
        let active = monitor
        monitor = nil
        isStarted = false
        lock.unlock()
        active?.cancel()
        #else
        lock.lock()
        isStarted = false
        lock.unlock()
        #endif
    }

    #if canImport(Network)
    private static func mapPath(_ path: NWPath) -> NetworkPathSnapshot {
        let isSatisfied = path.status == .satisfied
        let kind: NetworkInterfaceKind
        if !isSatisfied {
            kind = .none
        } else if path.usesInterfaceType(.wifi) {
            kind = .wifi
        } else if path.usesInterfaceType(.wiredEthernet) {
            kind = .wiredEthernet
        } else if path.usesInterfaceType(.cellular) {
            kind = .cellular
        } else if path.usesInterfaceType(.loopback) {
            kind = .loopback
        } else {
            kind = .other
        }
        return NetworkPathSnapshot(
            isSatisfied: isSatisfied,
            interfaceKind: kind,
            isExpensive: path.isExpensive,
            isConstrained: path.isConstrained
        )
    }
    #endif
}
