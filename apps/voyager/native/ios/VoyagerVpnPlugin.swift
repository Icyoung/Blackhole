import ActivityKit
import Foundation
import Tauri
import UIKit
import WebKit

final class VoyagerVpnPlugin: Plugin {
    private let vpn = VpnPlugin()

    override func load(webview: WKWebView) {
        // Web content uses viewport-fit=cover and applies the safe areas itself.
        // UIKit's automatic insets would also reduce the WK viewport height.
        webview.scrollView.contentInsetAdjustmentBehavior = .never
        webview.scrollView.contentInset = .zero
    }

    @objc func copyTerminalText(_ invoke: Invoke) throws {
        struct Arguments: Decodable { let text: String }
        let args = try invoke.parseArgs(Arguments.self)
        DispatchQueue.main.async {
            UIPasteboard.general.string = args.text
            invoke.resolve()
        }
    }

    @objc func prepare(_ invoke: Invoke) {
        vpn.bridgePrepare { self.resolve($0, invoke) }
    }

    @objc func start(_ invoke: Invoke) throws {
        let data = Data(invoke.getRawArgs().utf8)
        guard let config = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            invoke.reject("Invalid WireGuard configuration")
            return
        }
        vpn.bridgeStart(config: config) { self.resolve($0, invoke) }
    }

    @objc func stop(_ invoke: Invoke) {
        vpn.bridgeStop { self.resolve($0, invoke) }
    }

    @objc func status(_ invoke: Invoke) {
        vpn.bridgeStatus { self.resolve($0, invoke) }
    }

    @objc func setLiveActivity(_ invoke: Invoke) throws {
        struct Arguments: Decodable { let connected: Bool }
        let args = try invoke.parseArgs(Arguments.self)
        guard #available(iOS 16.2, *) else {
            invoke.resolve()
            return
        }
        Task { @MainActor in
            let activities = Activity<VoyagerActivityAttributes>.activities
            if !args.connected {
                for activity in activities {
                    await activity.end(nil, dismissalPolicy: .immediate)
                }
                invoke.resolve()
                return
            }
            guard ActivityAuthorizationInfo().areActivitiesEnabled, activities.isEmpty else {
                invoke.resolve()
                return
            }
            do {
                let content = ActivityContent(state: VoyagerActivityAttributes.ContentState(), staleDate: nil)
                _ = try Activity.request(attributes: VoyagerActivityAttributes(), content: content, pushType: nil)
                invoke.resolve()
            } catch {
                invoke.reject(error.localizedDescription)
            }
        }
    }

    private func resolve(_ reply: [String: Any], _ invoke: Invoke) {
        if let error = reply["error"] as? String {
            invoke.reject(error)
        } else if let result = reply["result"] as? JsonObject {
            invoke.resolve(result)
        } else {
            invoke.resolve()
        }
    }
}

@_cdecl("init_plugin_voyager_vpn")
public func initVoyagerVpnPlugin() -> Plugin {
    VoyagerVpnPlugin()
}
