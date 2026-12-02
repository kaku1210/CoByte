import Foundation

/// App Group shared by the app, widget and share extensions. Must match the entitlements.
public enum CoByteShared {
    public static let appGroup = "group.dev.cobyte.mobile"
    public static let urlScheme = "cobyte"

    public static var defaults: UserDefaults {
        UserDefaults(suiteName: appGroup) ?? .standard
    }
}

/// One of the three generic WidgetKit templates. Content is JSON-driven by the host/plugins.
public struct WidgetSlot: Codable, Equatable {
    public enum Kind: String, Codable, CaseIterable {
        case statusSummary, pendingApprovals, quickActions
    }

    public var kind: Kind
    public var title: String
    public var value: String
    public var deepLink: String?

    public init(kind: Kind, title: String, value: String, deepLink: String? = nil) {
        self.kind = kind
        self.title = title
        self.value = value
        self.deepLink = deepLink
    }
}

public enum WidgetSlotStore {
    private static func key(_ kind: WidgetSlot.Kind) -> String { "widgetSlot.\(kind.rawValue)" }

    public static func save(_ slot: WidgetSlot) {
        guard let data = try? JSONEncoder().encode(slot) else { return }
        CoByteShared.defaults.set(data, forKey: key(slot.kind))
    }

    public static func load(_ kind: WidgetSlot.Kind) -> WidgetSlot {
        if let data = CoByteShared.defaults.data(forKey: key(kind)),
           let slot = try? JSONDecoder().decode(WidgetSlot.self, from: data) {
            return slot
        }
        return WidgetSlot(kind: kind, title: "CoByte", value: "--")
    }
}

/// Items the Share Extension leaves for the main app to deliver to a thread.
public struct SharedItem: Codable, Equatable {
    public var kind: String // "text" | "url" | "image"
    public var value: String

    public init(kind: String, value: String) {
        self.kind = kind
        self.value = value
    }
}

public enum ShareInbox {
    private static let key = "shareInbox"

    public static func append(_ item: SharedItem) {
        var items = peek()
        items.append(item)
        if let data = try? JSONEncoder().encode(items) {
            CoByteShared.defaults.set(data, forKey: key)
        }
    }

    public static func peek() -> [SharedItem] {
        guard let data = CoByteShared.defaults.data(forKey: key) else { return [] }
        return (try? JSONDecoder().decode([SharedItem].self, from: data)) ?? []
    }

    public static func drain() -> [SharedItem] {
        let items = peek()
        CoByteShared.defaults.removeObject(forKey: key)
        return items
    }
}
