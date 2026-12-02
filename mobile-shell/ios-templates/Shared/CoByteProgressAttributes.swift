#if canImport(ActivityKit)
import ActivityKit
import Foundation

/// The single generic progress-capsule Live Activity template.
@available(iOS 16.2, *)
public struct CoByteProgressAttributes: ActivityAttributes {
    public struct ContentState: Codable, Hashable {
        public var title: String
        public var badge: String
        public var progress: Double
        public var stepText: String
        public var deepLink: String?

        public init(title: String, badge: String, progress: Double, stepText: String, deepLink: String?) {
            self.title = title
            self.badge = badge
            self.progress = progress
            self.stepText = stepText
            self.deepLink = deepLink
        }
    }

    public init() {}
}
#endif
