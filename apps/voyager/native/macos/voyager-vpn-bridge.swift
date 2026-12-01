import Foundation

@main
enum VoyagerVpnBridge {
    static func main() {
        let vpn = VpnPlugin()
        let io = DispatchQueue(label: "dev.icyou.blackhole.voyager.vpn-bridge-io")
        func send(_ reply: [String: Any], id: Int) {
            var envelope = reply
            envelope["id"] = id
            guard var data = try? JSONSerialization.data(withJSONObject: envelope) else { return }
            data.append(10)
            let output = data
            io.sync { FileHandle.standardOutput.write(output) }
        }

        DispatchQueue.global(qos: .userInitiated).async {
            while let line = readLine() {
                guard line.utf8.count <= 65536, let data = line.data(using: .utf8),
                      let request = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let id = request["id"] as? Int, let method = request["method"] as? String else { continue }
                let arguments = request["arguments"] as? [String: Any] ?? [:]
                DispatchQueue.main.async {
                    vpn.bridgeRequest(method, args: arguments) { send($0, id: id) }
                }
            }
            DispatchQueue.main.async {
                vpn.bridgeRequest("stop", args: [:]) { _ in exit(0) }
            }
        }
        dispatchMain()
    }
}
