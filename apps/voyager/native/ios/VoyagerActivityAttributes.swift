import ActivityKit
import Foundation

@available(iOS 16.2, *)
struct VoyagerActivityAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {}

    static let groupsURL = URL(string: "blackhole-voyager://groups")
}
