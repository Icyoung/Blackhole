import Foundation
import Darwin

private typealias VPNResult = (Any?) -> Void
private struct VPNError {
    let code: String
    let message: String?
    let details: Any?
}
import CryptoKit
import os.log

class VpnPlugin: NSObject {
    private let log = OSLog(subsystem: "com.blackhole.voyager", category: "VPN")
    private var bridgePrivateKey: String?
    private var bridgeStarting = false

    // Userspace WG tunnel state
    private var udpFd: Int32 = -1
    private var isDualStackSocket = false
    private var tunnelHandle: UnsafeMutableRawPointer?
    private var tunFd: Int32 = -1
    private var helperSocket: Int32 = -1
    private var isActive = false
    private var helperReady = false
    private var activeConfig: [String: Any]?
    private var tunPacketsOut: UInt64 = 0
    private var tunPacketsIn: UInt64 = 0
    private var udpPacketsOut: UInt64 = 0
    private var udpPacketsIn: UInt64 = 0
    private var timerSource: DispatchSourceTimer?
    private var tunReadThread: Thread?
    private var udpReadThread: Thread?
    private let wgQueue = DispatchQueue(label: "com.blackhole.voyager.macOS.wg")
    private let destLock = NSLock()
    private var peerSockaddr = sockaddr_storage()
    private var hasPeer = false
    private var candidateSockaddrs: [sockaddr_storage] = []
    private var cachedInitiation: [UInt8]?
    private var cachedInitiationCreatedAt: Date?
    private var lastProbeSentAt: Date?
    private var lastError: String?
    private var tunnelStartedAt: Date?

    // Dual-port netcheck state
    private let netcheckLock = NSLock()
    private var netcheckPrimaryNonce: String?
    private var netcheckAltNonce: String?
    private var netcheckPrimaryResult: (addr: String, port: Int)?
    private var netcheckAltResult: (addr: String, port: Int)?
    private var netcheckPrimaryDest: sockaddr_storage?
    private var netcheckAltDest: sockaddr_storage?
    private var netcheckRetriesRemaining: Int = 0
    private var lastNetcheckSentAt: Date?
    private var observedCandidates: [[String: Any]] = []
    private var natMappingBehavior: String?
    private var portDelta: Int?

    private let handshakeTotalBudget: TimeInterval = 30
    private let handshakeRegenInterval: TimeInterval = 5.0
    private let netcheckTimeout: TimeInterval = 1.2

    private var helperSocketPath: String {
        let home = NSHomeDirectory()
        return "\(home)/.blackhole/voyager/vpn-helper.sock"
    }

    private var helperBundlePath: String? {
        let executable = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath()
        let path = executable.deletingLastPathComponent().appendingPathComponent("voyager-vpn-helper").path
        return FileManager.default.isExecutableFile(atPath: path) ? path : nil
    }


    // MARK: - Start VPN

    private func startVpn(args: [String: Any], result: @escaping VPNResult) {
        if isActive { stopTunnel() }
        lastError = nil

        guard let privateKey = args["privateKey"] as? String,
              let peerPublicKey = args["peerPublicKey"] as? String,
              let serverAddr = args["serverAddr"] as? String,
              let serverPort = args["serverPort"] as? Int else {
            failStart(code: "CONFIG", message: "Missing WG config fields", result: result)
            return
        }
        let clientIp = args["clientIp"] as? String ?? "10.13.37.2"
        let localPort = (args["localPort"] as? Int) ?? 0
        activeConfig = args.filter { $0.key != "privateKey" && $0.key != "presharedKey" }
        tunPacketsOut = 0; tunPacketsIn = 0; udpPacketsOut = 0; udpPacketsIn = 0
        helperReady = false
        clearNetcheckState()
        destLock.lock()
        candidateSockaddrs = []
        cachedInitiation = nil
        cachedInitiationCreatedAt = nil
        lastProbeSentAt = nil
        destLock.unlock()

        guard let configJson = try? JSONSerialization.data(withJSONObject: [
            "private_key": privateKey,
            "peer_public_key": peerPublicKey,
            "preshared_key": args["presharedKey"] as Any,
            "keepalive_secs": args["keepaliveSecs"] as Any,
        ]), let configStr = String(data: configJson, encoding: .utf8) else {
            failStart(code: "SERIALIZE", message: "Failed to serialize WG config", result: result)
            return
        }
        tunnelHandle = configStr.withCString { bh_wg_tunnel_new($0) }
        guard tunnelHandle != nil else {
            failStart(code: "WG_INIT", message: "Failed to create WG tunnel", result: result)
            return
        }

        guard let (sock, dualStack) = createBoundUDPSocket(localPort: localPort) else {
            failStart(code: "UDP", message: "socket/bind failed: \(errno)", result: result)
            return
        }
        udpFd = sock
        isDualStackSocket = dualStack

        // Populate all direct candidates (IPv4 + IPv6) plus fallback serverAddr:serverPort.
        var resolvedCandidates: [sockaddr_storage] = []
        if let rawCandidates = args["directCandidates"] as? [[String: Any]] {
            for entry in rawCandidates {
                let host = (entry["addr"] as? String) ?? (entry["host"] as? String) ?? ""
                let port = (entry["port"] as? NSNumber)?.intValue ?? (entry["port"] as? Int) ?? 0
                guard !host.isEmpty, port > 0 else { continue }
                if let resolved = resolveEndpoint(addr: host, port: port) {
                    appendUniqueEndpoint(resolved, to: &resolvedCandidates)
                }
            }
        }
        if let fallback = resolveEndpoint(addr: serverAddr, port: serverPort) {
            appendUniqueEndpoint(fallback, to: &resolvedCandidates)
        }
        guard let initialPeer = resolvedCandidates.first else {
            failStart(code: "UDP", message: "Failed to resolve \(serverAddr):\(serverPort)", result: result)
            return
        }

        destLock.lock()
        candidateSockaddrs = resolvedCandidates
        peerSockaddr = initialPeer
        hasPeer = true
        destLock.unlock()

        NSLog("[VpnPlugin] UDP bound localPort=\(localPort) dualStack=\(dualStack) candidates=\(resolvedCandidates.count) primary=\(describeEndpoint(initialPeer))")

        isActive = true
        tunnelStartedAt = Date()
        startUDPReceive()
        performNetcheck(args: args)

        // Start NAT punching and timer loop BEFORE blocking on the privileged
        // helper / osascript authorization prompt so the WireGuard handshake
        // can complete during Horizon's punch window even while the user approves.
        startTimerLoop()
        sendHandshakeToAllCandidates()

        do {
            try ensureHelperRunning()
        } catch {
            failStart(code: "HELPER", message: error.localizedDescription, result: result)
            return
        }
        guard isActive else {
            DispatchQueue.main.async { result(nil) }
            return
        }
        let hr = connectHelper(clientIp: clientIp)
        if let error = hr.error {
            failStart(code: "HELPER", message: error, result: result)
            return
        }
        guard isActive else {
            if let fd = hr.tunFd, fd >= 0 { close(fd) }
            DispatchQueue.main.async { result(nil) }
            return
        }
        guard let fd = hr.tunFd, fd >= 0 else {
            failStart(code: "TUN", message: "VPN helper did not return a TUN fd", result: result)
            return
        }
        tunFd = fd
        helperReady = true
        // Reset timeout budget once TUN is established so admin password entry
        // time does not consume the 30s handshake budget.
        tunnelStartedAt = Date()
        NSLog("[VpnPlugin] got TUN fd=\(fd)")
        startTUNReadLoop()
        if currentWireGuardStats().handshakeAgeSecs < 0 {
            sendHandshakeToAllCandidates()
        }

        DispatchQueue.main.async { result(nil) }
    }

    private func failStart(code: String, message: String, result: @escaping VPNResult) {
        lastError = message
        stopTunnel()
        DispatchQueue.main.async {
            result(VPNError(code: code, message: message, details: nil))
        }
    }

    // MARK: - Dual-stack UDP socket & sockaddr helpers

    private func createBoundUDPSocket(localPort: Int) -> (Int32, Bool)? {
        // Prefer dual-stack AF_INET6 (IPV6_V6ONLY = 0) so a single socket handles
        // both IPv4 and global IPv6 P2P candidates.
        let v6Sock = socket(AF_INET6, SOCK_DGRAM, 0)
        if v6Sock >= 0 {
            var reuse: Int32 = 1
            setsockopt(v6Sock, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size))
            var nosig: Int32 = 1
            setsockopt(v6Sock, SOL_SOCKET, SO_NOSIGPIPE, &nosig, socklen_t(MemoryLayout<Int32>.size))
            var v6Only: Int32 = 0
            let dualOk = setsockopt(v6Sock, IPPROTO_IPV6, IPV6_V6ONLY, &v6Only, socklen_t(MemoryLayout<Int32>.size)) == 0
            if dualOk {
                var local6 = sockaddr_in6()
                local6.sin6_len = UInt8(MemoryLayout<sockaddr_in6>.size)
                local6.sin6_family = sa_family_t(AF_INET6)
                local6.sin6_port = UInt16(localPort).bigEndian
                local6.sin6_addr = in6addr_any
                let bindOk = withUnsafePointer(to: &local6) { ptr in
                    ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                        Darwin.bind(v6Sock, $0, socklen_t(MemoryLayout<sockaddr_in6>.size))
                    }
                }
                if bindOk == 0 {
                    return (v6Sock, true)
                }
            }
            close(v6Sock)
        }

        // Fallback to IPv4-only socket.
        let v4Sock = socket(AF_INET, SOCK_DGRAM, 0)
        guard v4Sock >= 0 else { return nil }
        var reuse: Int32 = 1
        setsockopt(v4Sock, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size))
        var nosig: Int32 = 1
        setsockopt(v4Sock, SOL_SOCKET, SO_NOSIGPIPE, &nosig, socklen_t(MemoryLayout<Int32>.size))
        var local4 = sockaddr_in()
        local4.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        local4.sin_family = sa_family_t(AF_INET)
        local4.sin_port = UInt16(localPort).bigEndian
        local4.sin_addr = in_addr(s_addr: INADDR_ANY)
        let bindOk = withUnsafePointer(to: &local4) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(v4Sock, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bindOk == 0 else {
            close(v4Sock)
            return nil
        }
        return (v4Sock, false)
    }

    private func resolveEndpoint(addr: String, port: Int, preferIPv4: Bool = false) -> sockaddr_storage? {
        guard port > 0, port <= 65535 else { return nil }
        let trimmed = addr.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        // Direct IPv4 literal
        var sin4 = sockaddr_in()
        sin4.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        sin4.sin_family = sa_family_t(AF_INET)
        sin4.sin_port = UInt16(port).bigEndian
        if inet_pton(AF_INET, trimmed, &sin4.sin_addr) == 1 {
            return wrapSockaddrIn(sin4)
        }

        // Direct IPv6 literal
        if isDualStackSocket {
            var sin6 = sockaddr_in6()
            sin6.sin6_len = UInt8(MemoryLayout<sockaddr_in6>.size)
            sin6.sin6_family = sa_family_t(AF_INET6)
            sin6.sin6_port = UInt16(port).bigEndian
            if inet_pton(AF_INET6, trimmed, &sin6.sin6_addr) == 1 {
                return wrapSockaddrIn6(sin6)
            }
        }

        // Hostname lookup via getaddrinfo
        var hints = addrinfo()
        hints.ai_family = (preferIPv4 || !isDualStackSocket) ? AF_INET : AF_UNSPEC
        hints.ai_socktype = SOCK_DGRAM
        var res: UnsafeMutablePointer<addrinfo>?
        guard getaddrinfo(trimmed, nil, &hints, &res) == 0, let head = res else {
            return nil
        }
        defer { freeaddrinfo(res) }

        var ipv4Fallback: sockaddr_storage?
        var ipv6Fallback: sockaddr_storage?
        var cursor: UnsafeMutablePointer<addrinfo>? = head
        while let current = cursor {
            if let aiAddr = current.pointee.ai_addr {
                if current.pointee.ai_family == AF_INET, ipv4Fallback == nil {
                    var s = aiAddr.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee }
                    s.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
                    s.sin_family = sa_family_t(AF_INET)
                    s.sin_port = UInt16(port).bigEndian
                    ipv4Fallback = wrapSockaddrIn(s)
                } else if current.pointee.ai_family == AF_INET6, isDualStackSocket, ipv6Fallback == nil {
                    var s = aiAddr.withMemoryRebound(to: sockaddr_in6.self, capacity: 1) { $0.pointee }
                    s.sin6_len = UInt8(MemoryLayout<sockaddr_in6>.size)
                    s.sin6_family = sa_family_t(AF_INET6)
                    s.sin6_port = UInt16(port).bigEndian
                    ipv6Fallback = wrapSockaddrIn6(s)
                }
            }
            cursor = current.pointee.ai_next
        }
        return preferIPv4 ? (ipv4Fallback ?? ipv6Fallback) : (ipv4Fallback ?? ipv6Fallback)
    }

    private func wrapSockaddrIn(_ s: sockaddr_in) -> sockaddr_storage {
        var storage = sockaddr_storage()
        var copy = s
        withUnsafeMutableBytes(of: &storage) { dst in
            withUnsafeBytes(of: &copy) { src in
                dst.copyMemory(from: src)
            }
        }
        return storage
    }

    private func wrapSockaddrIn6(_ s: sockaddr_in6) -> sockaddr_storage {
        var storage = sockaddr_storage()
        var copy = s
        withUnsafeMutableBytes(of: &storage) { dst in
            withUnsafeBytes(of: &copy) { src in
                dst.copyMemory(from: src)
            }
        }
        return storage
    }

    /// Converts an endpoint to the exact wire sockaddr expected by `sendto()` on
    /// `udpFd` (on BSD/macOS, sending to an IPv4 peer on an AF_INET6 dual-stack
    /// socket requires an IPv4-mapped IPv6 address `::ffff:a.b.c.d`).
    private func toWireSockaddr(_ endpoint: sockaddr_storage) -> (sockaddr_storage, socklen_t)? {
        if endpoint.ss_family == sa_family_t(AF_INET) {
            var sin4 = sockaddr_in()
            var ep = endpoint
            withUnsafeBytes(of: &ep) { src in
                withUnsafeMutableBytes(of: &sin4) { dst in
                    dst.copyMemory(from: UnsafeRawBufferPointer(start: src.baseAddress, count: MemoryLayout<sockaddr_in>.size))
                }
            }
            if isDualStackSocket {
                var sin6 = sockaddr_in6()
                sin6.sin6_len = UInt8(MemoryLayout<sockaddr_in6>.size)
                sin6.sin6_family = sa_family_t(AF_INET6)
                sin6.sin6_port = sin4.sin_port
                var v4Bytes = sin4.sin_addr.s_addr
                withUnsafeMutableBytes(of: &sin6.sin6_addr) { dst in
                    dst[10] = 0xff
                    dst[11] = 0xff
                    withUnsafeBytes(of: &v4Bytes) { src in
                        dst[12] = src[0]
                        dst[13] = src[1]
                        dst[14] = src[2]
                        dst[15] = src[3]
                    }
                }
                return (wrapSockaddrIn6(sin6), socklen_t(MemoryLayout<sockaddr_in6>.size))
            }
            return (endpoint, socklen_t(MemoryLayout<sockaddr_in>.size))
        } else if endpoint.ss_family == sa_family_t(AF_INET6) {
            guard isDualStackSocket else { return nil }
            return (endpoint, socklen_t(MemoryLayout<sockaddr_in6>.size))
        }
        return nil
    }

    private func sockaddrToHostPort(_ endpoint: sockaddr_storage) -> (String, Int)? {
        var ep = endpoint
        if ep.ss_family == sa_family_t(AF_INET) {
            var sin4 = sockaddr_in()
            withUnsafeBytes(of: &ep) { src in
                withUnsafeMutableBytes(of: &sin4) { dst in
                    dst.copyMemory(from: UnsafeRawBufferPointer(start: src.baseAddress, count: MemoryLayout<sockaddr_in>.size))
                }
            }
            var buf = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
            guard inet_ntop(AF_INET, &sin4.sin_addr, &buf, socklen_t(INET_ADDRSTRLEN)) != nil else {
                return nil
            }
            return (String(cString: buf), Int(UInt16(bigEndian: sin4.sin_port)))
        } else if ep.ss_family == sa_family_t(AF_INET6) {
            var sin6 = sockaddr_in6()
            withUnsafeBytes(of: &ep) { src in
                withUnsafeMutableBytes(of: &sin6) { dst in
                    dst.copyMemory(from: UnsafeRawBufferPointer(start: src.baseAddress, count: MemoryLayout<sockaddr_in6>.size))
                }
            }
            let port = Int(UInt16(bigEndian: sin6.sin6_port))
            // Unwrap IPv4-mapped IPv6 (::ffff:a.b.c.d) to plain IPv4 string.
            let isV4Mapped = withUnsafeBytes(of: &sin6.sin6_addr) { bytes -> Bool in
                for i in 0..<10 { if bytes[i] != 0 { return false } }
                return bytes[10] == 0xff && bytes[11] == 0xff
            }
            if isV4Mapped {
                var v4 = in_addr()
                withUnsafeBytes(of: &sin6.sin6_addr) { src in
                    withUnsafeMutableBytes(of: &v4.s_addr) { dst in
                        dst[0] = src[12]; dst[1] = src[13]; dst[2] = src[14]; dst[3] = src[15]
                    }
                }
                var buf = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
                guard inet_ntop(AF_INET, &v4, &buf, socklen_t(INET_ADDRSTRLEN)) != nil else {
                    return nil
                }
                return (String(cString: buf), port)
            }
            var buf = [CChar](repeating: 0, count: Int(INET6_ADDRSTRLEN))
            guard inet_ntop(AF_INET6, &sin6.sin6_addr, &buf, socklen_t(INET6_ADDRSTRLEN)) != nil else {
                return nil
            }
            return (String(cString: buf), port)
        }
        return nil
    }

    private func describeEndpoint(_ endpoint: sockaddr_storage) -> String {
        guard let (host, port) = sockaddrToHostPort(endpoint) else { return "<unknown>" }
        return host.contains(":") ? "[\(host)]:\(port)" : "\(host):\(port)"
    }

    private func endpointsEqual(_ lhs: sockaddr_storage, _ rhs: sockaddr_storage) -> Bool {
        guard let a = sockaddrToHostPort(lhs), let b = sockaddrToHostPort(rhs) else { return false }
        return a.0 == b.0 && a.1 == b.1
    }

    private func appendUniqueEndpoint(_ endpoint: sockaddr_storage, to list: inout [sockaddr_storage]) {
        if !list.contains(where: { endpointsEqual($0, endpoint) }) {
            list.append(endpoint)
        }
    }

    // MARK: - Helper management

    private func connectHelperUnixSocket() -> Int32? {
        let sock = socket(AF_UNIX, SOCK_STREAM, 0)
        guard sock >= 0 else { return nil }

        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let pathBytes = helperSocketPath.utf8CString
        guard pathBytes.count <= MemoryLayout.size(ofValue: addr.sun_path) else {
            close(sock)
            return nil
        }
        withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
            ptr.withMemoryRebound(to: CChar.self, capacity: pathBytes.count) { dst in
                for (i, b) in pathBytes.enumerated() { dst[i] = b }
            }
        }
        let connectOk = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.connect(sock, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard connectOk == 0 else {
            close(sock)
            return nil
        }
        return sock
    }

    private func isHelperReachable() -> Bool {
        guard let sock = connectHelperUnixSocket() else { return false }
        close(sock)
        return true
    }

    private func sendHelperStop() {
        guard let sock = connectHelperUnixSocket() else { return }
        defer { close(sock) }
        var tv = timeval(tv_sec: 2, tv_usec: 0)
        setsockopt(sock, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        let request = "{\"type\":\"stop_vpn\",\"version\":1}\n"
        request.withCString { ptr in _ = Darwin.write(sock, ptr, strlen(ptr)) }
        var buf = [UInt8](repeating: 0, count: 1024)
        let n = Darwin.read(sock, &buf, buf.count)
        if n > 0, let resp = String(bytes: buf.prefix(n), encoding: .utf8) {
            NSLog("[VpnPlugin] helper stop_vpn response: \(resp.trimmingCharacters(in: .whitespacesAndNewlines))")
        }
    }

    private func ensureHelperRunning() throws {
        if isHelperReachable() { return }

        // Remove stale socket file left behind by a crashed helper process.
        if FileManager.default.fileExists(atPath: helperSocketPath) {
            try? FileManager.default.removeItem(atPath: helperSocketPath)
        }

        guard let helperPath = helperBundlePath else {
            throw NSError(
                domain: "VpnPlugin",
                code: 1,
                userInfo: [NSLocalizedDescriptionKey: "VPN helper binary not found in app bundle"]
            )
        }

        let dir = (helperSocketPath as NSString).deletingLastPathComponent
        try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
        proc.arguments = [
            "-e", "on run argv",
            "-e", #"do shell script ((quoted form of item 1 of argv) & " --socket " & (quoted form of item 2 of argv) & " --pid-file " & (quoted form of item 3 of argv) & " &") with administrator privileges"#,
            "-e", "end run", helperPath, helperSocketPath, "\(dir)/vpn-helper.pid"
        ]
        let stderrPipe = Pipe()
        proc.standardError = stderrPipe
        proc.standardOutput = FileHandle.nullDevice
        try proc.run()
        proc.waitUntilExit()
        let stderrData = stderrPipe.fileHandleForReading.readDataToEndOfFile()
        let stderr = String(data: stderrData, encoding: .utf8)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if proc.terminationStatus != 0 {
            throw NSError(
                domain: "VpnPlugin",
                code: Int(proc.terminationStatus),
                userInfo: [
                    NSLocalizedDescriptionKey: stderr.isEmpty
                        ? "Administrator command failed."
                        : stderr
                ]
            )
        }
        for _ in 0..<25 {
            if isHelperReachable() { return }
            Thread.sleep(forTimeInterval: 0.2)
        }
        throw NSError(
            domain: "VpnPlugin",
            code: 2,
            userInfo: [NSLocalizedDescriptionKey: "VPN helper failed to start"]
        )
    }

    // MARK: - Helper communication (Unix socket + SCM_RIGHTS)

    private func connectHelper(clientIp: String, allowResetRetry: Bool = true) -> (tunFd: Int32?, error: String?) {
        guard let sock = connectHelperUnixSocket() else {
            return (nil, "connect to helper failed: errno=\(errno)")
        }

        let request = "{\"type\":\"start_vpn\",\"version\":1,\"server_ip\":\"\(clientIp)\",\"subnet\":\"10.13.37.0/24\",\"netmask\":\"255.255.255.0\",\"app_port\":9527}\n"
        request.withCString { ptr in _ = Darwin.write(sock, ptr, strlen(ptr)) }

        let controlSize = MemoryLayout<cmsghdr>.size + MemoryLayout<Int32>.size + 16
        var responseBuf = [UInt8](repeating: 0, count: 4096)
        let controlBuf = UnsafeMutableRawPointer.allocate(byteCount: controlSize, alignment: MemoryLayout<cmsghdr>.alignment)
        defer { controlBuf.deallocate() }
        var msg = msghdr()
        msg.msg_control = controlBuf
        msg.msg_controllen = socklen_t(controlSize)

        let bytesRead: Int = responseBuf.withUnsafeMutableBytes { rawBuf in
            var iov = iovec(iov_base: rawBuf.baseAddress, iov_len: rawBuf.count)
            return withUnsafeMutablePointer(to: &iov) { iovPtr in
                msg.msg_iov = iovPtr
                msg.msg_iovlen = 1
                return recvmsg(sock, &msg, 0)
            }
        }
        guard bytesRead > 0 else {
            close(sock); return (nil, "recvmsg failed: errno=\(errno)")
        }

        let responseStr = String(bytes: responseBuf.prefix(bytesRead), encoding: .utf8) ?? ""
        NSLog("[VpnPlugin] helper response: \(responseStr.trimmingCharacters(in: .whitespacesAndNewlines))")
        if !responseStr.contains("\"started\"") {
            close(sock)
            if allowResetRetry && responseStr.lowercased().contains("already active") {
                NSLog("[VpnPlugin] helper reports already active; sending stop_vpn and retrying")
                sendHelperStop()
                return connectHelper(clientIp: clientIp, allowResetRetry: false)
            }
            return (nil, "helper error: \(responseStr)")
        }
        helperSocket = sock

        var receivedFd: Int32?
        if msg.msg_controllen > 0 {
            let cmsgPtr = controlBuf.assumingMemoryBound(to: cmsghdr.self)
            if cmsgPtr.pointee.cmsg_level == SOL_SOCKET && cmsgPtr.pointee.cmsg_type == SCM_RIGHTS {
                receivedFd = (controlBuf + MemoryLayout<cmsghdr>.size).load(as: Int32.self)
            }
        }
        guard let fd = receivedFd, fd >= 0 else {
            return (nil, "helper did not return a TUN fd")
        }
        return (fd, nil)
    }

    // MARK: - TUN read loop

    private func startTUNReadLoop() {
        guard tunFd >= 0 else { return }
        _ = fcntl(tunFd, F_SETFL, fcntl(tunFd, F_GETFL) & ~O_NONBLOCK)
        let fd = tunFd
        tunReadThread = Thread { self.tunReadLoop(fd: fd) }
        tunReadThread?.name = "VpnPlugin.tunRead"
        tunReadThread?.start()
    }

    private func tunReadLoop(fd: Int32) {
        var buf = [UInt8](repeating: 0, count: 2048 + 4)
        while isActive && tunFd >= 0 {
            let n = Darwin.read(fd, &buf, buf.count)
            if n <= 4 {
                if !isActive { break }
                if n < 0 && errno == EAGAIN { Thread.sleep(forTimeInterval: 0.001) }
                continue
            }
            let ipStart = 4
            let ipLen = n - 4
            tunPacketsOut &+= 1
            guard let handle = tunnelHandle else { continue }
            var enc = [UInt8](repeating: 0, count: ipLen + 80)
            var encLen = enc.count
            let r = buf.withUnsafeBufferPointer { bufPtr -> Int32 in
                wgQueue.sync {
                    bh_wg_encapsulate(handle, bufPtr.baseAddress! + ipStart, ipLen, &enc, &encLen)
                }
            }
            if r == BH_WG_WRITE_TO_NET && encLen > 0 {
                sendUDP(enc, count: encLen)
            }
        }
    }

    // MARK: - UDP

    private func startUDPReceive() {
        guard udpFd >= 0 else { return }
        let fd = udpFd
        udpReadThread = Thread {
            var buf = [UInt8](repeating: 0, count: 2048)
            while self.isActive && self.udpFd >= 0 {
                var src = sockaddr_storage()
                var srcLen = socklen_t(MemoryLayout<sockaddr_storage>.size)
                let n = withUnsafeMutablePointer(to: &src) { srcPtr -> Int in
                    srcPtr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                        Darwin.recvfrom(fd, &buf, buf.count, 0, $0, &srcLen)
                    }
                }
                if n <= 0 { continue }
                let datagram = Data(bytes: buf, count: n)
                if self.handleNetcheckResponse(datagram) { continue }
                self.udpPacketsIn &+= 1
                self.handleIncomingUDP(datagram, from: src)
            }
        }
        udpReadThread?.name = "VpnPlugin.udpRead"
        udpReadThread?.start()
    }

    private func handleIncomingUDP(_ datagram: Data, from src: sockaddr_storage) {
        guard let handle = tunnelHandle else { return }
        var dst = [UInt8](repeating: 0, count: datagram.count + 80)
        var dstLen = dst.count

        let r = datagram.withUnsafeBytes { srcPtr -> Int32 in
            wgQueue.sync {
                bh_wg_decapsulate(handle,
                    srcPtr.baseAddress?.assumingMemoryBound(to: UInt8.self),
                    srcPtr.count, &dst, &dstLen)
            }
        }

        if r == BH_WG_WRITE_TO_TUN || r == BH_WG_WRITE_TO_NET {
            roamPeerEndpointIfNeeded(to: src)
        }

        if r == BH_WG_WRITE_TO_TUN && dstLen > 0 {
            tunPacketsIn &+= 1
            writeToTUN(dst, count: dstLen)
        } else if r == BH_WG_WRITE_TO_NET && dstLen > 0 {
            sendUDP(dst, count: dstLen)
            drainTunnel()
        }
    }

    private func roamPeerEndpointIfNeeded(to src: sockaddr_storage) {
        destLock.lock()
        let changed = !hasPeer || !endpointsEqual(peerSockaddr, src)
        if changed {
            peerSockaddr = src
            hasPeer = true
            appendUniqueEndpoint(src, to: &candidateSockaddrs)
        }
        cachedInitiation = nil
        cachedInitiationCreatedAt = nil
        destLock.unlock()
        if changed {
            NSLog("[VpnPlugin] WireGuard peer endpoint roamed to \(describeEndpoint(src))")
        }
    }

    private func drainTunnel() {
        guard let handle = tunnelHandle else { return }
        var dst = [UInt8](repeating: 0, count: 2048)
        var dstLen = dst.count
        let r = wgQueue.sync { bh_wg_decapsulate(handle, nil, 0, &dst, &dstLen) }
        if r == BH_WG_WRITE_TO_TUN && dstLen > 0 {
            tunPacketsIn &+= 1
            writeToTUN(dst, count: dstLen)
            drainTunnel()
        } else if r == BH_WG_WRITE_TO_NET && dstLen > 0 {
            sendUDP(dst, count: dstLen)
            drainTunnel()
        }
    }

    /// Write raw IP packet to TUN fd, prepending 4-byte network-order AF header.
    private func writeToTUN(_ packet: UnsafePointer<UInt8>, count: Int) {
        guard tunFd >= 0, count > 0 else { return }
        let version = packet[0] >> 4
        var af: UInt32 = ((version == 6) ? UInt32(AF_INET6) : UInt32(AF_INET)).bigEndian
        withUnsafeMutableBytes(of: &af) { afBuf in
            var iovecs = [
                iovec(iov_base: afBuf.baseAddress, iov_len: 4),
                iovec(iov_base: UnsafeMutableRawPointer(mutating: packet), iov_len: count),
            ]
            _ = writev(tunFd, &iovecs, 2)
        }
    }

    @discardableResult
    private func setPeer(addr: String, port: Int) -> Bool {
        guard let resolved = resolveEndpoint(addr: addr, port: port) else { return false }
        destLock.lock()
        peerSockaddr = resolved
        hasPeer = true
        appendUniqueEndpoint(resolved, to: &candidateSockaddrs)
        destLock.unlock()
        return true
    }

    private func sendUDP(_ data: UnsafePointer<UInt8>, count: Int, to endpoint: sockaddr_storage) {
        guard udpFd >= 0 else { return }
        guard let (resolvedWireAddr, wireLen) = toWireSockaddr(endpoint) else { return }
        var wireAddr = resolvedWireAddr
        udpPacketsOut &+= 1
        _ = withUnsafePointer(to: &wireAddr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.sendto(udpFd, data, count, 0, $0, wireLen)
            }
        }
    }

    private func sendUDP(_ data: UnsafePointer<UInt8>, count: Int) {
        guard udpFd >= 0 else { return }
        destLock.lock()
        let dest = peerSockaddr
        let ready = hasPeer
        destLock.unlock()
        guard ready else { return }
        sendUDP(data, count: count, to: dest)
    }

    private func obtainCachedHandshakeInitiation() -> [UInt8]? {
        let now = Date()
        destLock.lock()
        if let cached = cachedInitiation,
           let createdAt = cachedInitiationCreatedAt,
           now.timeIntervalSince(createdAt) < handshakeRegenInterval {
            destLock.unlock()
            return cached
        }
        destLock.unlock()

        guard let handle = tunnelHandle else { return nil }
        var dst = [UInt8](repeating: 0, count: 2048)
        var dstLen = dst.count
        let r = wgQueue.sync { bh_wg_force_handshake(handle, &dst, &dstLen) }
        guard r == BH_WG_WRITE_TO_NET && dstLen > 0 else { return nil }
        let packet = Array(dst.prefix(dstLen))
        destLock.lock()
        cachedInitiation = packet
        cachedInitiationCreatedAt = now
        destLock.unlock()
        return packet
    }

    private func sendHandshakeToAllCandidates() {
        guard let packet = obtainCachedHandshakeInitiation() else { return }
        destLock.lock()
        var targets = candidateSockaddrs
        if hasPeer {
            appendUniqueEndpoint(peerSockaddr, to: &targets)
        }
        lastProbeSentAt = Date()
        destLock.unlock()

        packet.withUnsafeBufferPointer { buf in
            guard let base = buf.baseAddress else { return }
            for target in targets {
                sendUDP(base, count: packet.count, to: target)
            }
        }
    }

    // MARK: - Dual-port Netcheck

    private func clearNetcheckState() {
        netcheckLock.lock()
        netcheckPrimaryNonce = nil
        netcheckAltNonce = nil
        netcheckPrimaryResult = nil
        netcheckAltResult = nil
        netcheckPrimaryDest = nil
        netcheckAltDest = nil
        netcheckRetriesRemaining = 0
        lastNetcheckSentAt = nil
        observedCandidates = []
        natMappingBehavior = nil
        portDelta = nil
        netcheckLock.unlock()
    }

    private func performNetcheck(args: [String: Any]) {
        guard let host = args["netcheckHost"] as? String, !host.isEmpty,
              let port = (args["netcheckPort"] as? NSNumber)?.intValue ?? (args["netcheckPort"] as? Int),
              port > 0 else {
            return
        }
        guard let primaryDest = resolveEndpoint(addr: host, port: port, preferIPv4: true) else {
            NSLog("[VpnPlugin] netcheck resolve failed for \(host):\(port)")
            return
        }
        let altPort = (args["netcheckAltPort"] as? NSNumber)?.intValue ?? (args["netcheckAltPort"] as? Int)
        let altDest: sockaddr_storage? = (altPort != nil && altPort! > 0 && altPort! != port)
            ? resolveEndpoint(addr: host, port: altPort!, preferIPv4: true)
            : nil

        netcheckLock.lock()
        netcheckPrimaryDest = primaryDest
        netcheckAltDest = altDest
        netcheckRetriesRemaining = 3
        netcheckLock.unlock()

        sendNetcheckProbes()

        let deadline = Date().addingTimeInterval(netcheckTimeout)
        var primaryReceivedAt: Date?
        while Date() < deadline && isActive {
            netcheckLock.lock()
            let hasPrimary = netcheckPrimaryResult != nil
            let hasAlt = netcheckAltResult != nil
            let expectingAlt = netcheckAltDest != nil
            netcheckLock.unlock()
            if hasPrimary && (!expectingAlt || hasAlt) {
                break
            }
            if hasPrimary {
                if primaryReceivedAt == nil {
                    primaryReceivedAt = Date()
                } else if Date().timeIntervalSince(primaryReceivedAt!) >= 0.3 {
                    break
                }
            }
            Thread.sleep(forTimeInterval: 0.05)
        }
    }

    private func sendNetcheckProbes() {
        netcheckLock.lock()
        guard let primaryDest = netcheckPrimaryDest else {
            netcheckLock.unlock()
            return
        }
        let altDest = netcheckAltDest
        let pNonce = netcheckPrimaryNonce ?? "nc-p-\(UUID().uuidString)"
        let aNonce = altDest != nil ? (netcheckAltNonce ?? "nc-a-\(UUID().uuidString)") : nil
        netcheckPrimaryNonce = pNonce
        netcheckAltNonce = aNonce
        lastNetcheckSentAt = Date()
        if netcheckRetriesRemaining > 0 {
            netcheckRetriesRemaining -= 1
        }
        netcheckLock.unlock()

        sendNetcheckDatagram(nonce: pNonce, to: primaryDest)
        if let altDest, let aNonce {
            sendNetcheckDatagram(nonce: aNonce, to: altDest)
        }
    }

    private func sendNetcheckDatagram(nonce: String, to dest: sockaddr_storage) {
        let payload = "{\"type\":\"netcheck\",\"nonce\":\"\(nonce)\"}"
        guard let data = payload.data(using: .utf8) else { return }
        data.withUnsafeBytes { raw in
            guard let ptr = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return }
            sendUDP(ptr, count: data.count, to: dest)
        }
    }

    private func handleNetcheckResponse(_ datagram: Data) -> Bool {
        guard let object = try? JSONSerialization.jsonObject(with: datagram) as? [String: Any],
              (object["type"] as? String) == "netcheck_response" || object["observedAddr"] != nil else {
            return false
        }
        guard let respNonce = object["nonce"] as? String,
              let observedAddr = object["observedAddr"] as? String,
              !observedAddr.isEmpty else {
            return false
        }
        let observedPort: Int
        if let number = object["observedPort"] as? NSNumber {
            observedPort = number.intValue
        } else if let intPort = object["observedPort"] as? Int {
            observedPort = intPort
        } else {
            return false
        }
        guard observedPort > 0 else { return true }

        netcheckLock.lock()
        let matchesPrimary = (respNonce == netcheckPrimaryNonce)
        let matchesAlt = (respNonce == netcheckAltNonce)
        if !matchesPrimary && !matchesAlt {
            netcheckLock.unlock()
            return false
        }
        if matchesPrimary {
            netcheckPrimaryResult = (observedAddr, observedPort)
        } else if matchesAlt {
            netcheckAltResult = (observedAddr, observedPort)
        }
        let primary = netcheckPrimaryResult
        let alt = netcheckAltResult
        let best = primary ?? alt
        if let best {
            observedCandidates = [[
                "addr": best.addr,
                "port": best.port,
                "scope": "public_observed",
                "priority": 180,
                "source": "wormhole_netcheck",
            ]]
        }
        if let p = primary, let a = alt {
            if p.addr != a.addr {
                natMappingBehavior = "endpoint_variant"
                portDelta = nil
            } else if p.port != a.port {
                natMappingBehavior = "port_variant"
                portDelta = a.port - p.port
            } else {
                natMappingBehavior = "stable"
                portDelta = 0
            }
            netcheckRetriesRemaining = 0
        }
        netcheckLock.unlock()

        return true
    }

    private func startTimerLoop() {
        let timer = DispatchSource.makeTimerSource(queue: .global())
        timer.schedule(deadline: .now() + 0.25, repeating: 0.25)
        timer.setEventHandler { [weak self] in
            guard let self = self, self.isActive, let handle = self.tunnelHandle else { return }
            var dst = [UInt8](repeating: 0, count: 2048)
            var dstLen = dst.count
            let r = self.wgQueue.sync { bh_wg_update_timers(handle, &dst, &dstLen) }
            if r == BH_WG_WRITE_TO_NET && dstLen > 0 { self.sendUDP(dst, count: dstLen) }

            let stats = self.currentWireGuardStats()
            if stats.handshakeAgeSecs < 0 {
                let now = Date()
                // Retry netcheck if initial UDP probe was lost.
                self.netcheckLock.lock()
                let shouldRetryNetcheck = self.netcheckRetriesRemaining > 0 &&
                    self.netcheckPrimaryResult == nil &&
                    (self.lastNetcheckSentAt == nil || now.timeIntervalSince(self.lastNetcheckSentAt!) >= 2.0)
                self.netcheckLock.unlock()
                if shouldRetryNetcheck {
                    self.sendNetcheckProbes()
                }

                // Parallel cached handshake probing across all candidates every 1s.
                self.destLock.lock()
                let shouldProbe = self.lastProbeSentAt == nil || now.timeIntervalSince(self.lastProbeSentAt!) >= 1.0
                self.destLock.unlock()
                if shouldProbe {
                    self.sendHandshakeToAllCandidates()
                }

                if self.helperReady,
                   let startedAt = self.tunnelStartedAt,
                   now.timeIntervalSince(startedAt) >= self.handshakeTotalBudget {
                    self.lastError = "WireGuard handshake timed out"
                    self.stopTunnel()
                }
            }
        }
        timer.resume()
        timerSource = timer
    }

    private func setActiveCandidate(args: Any?, result: @escaping VPNResult) {
        guard let args = args as? [String: Any],
              let addr = args["addr"] as? String, !addr.isEmpty,
              let port = args["port"] as? Int, port > 0 else {
            result(VPNError(code: "INVALID_ARGS", message: "setActiveCandidate requires addr and port", details: nil))
            return
        }
        guard tunnelHandle != nil else {
            result(VPNError(code: "NO_VPN", message: "VPN is not running", details: nil))
            return
        }
        if currentWireGuardStats().handshakeAgeSecs >= 0 {
            result(nil)
            return
        }
        guard setPeer(addr: addr, port: port) else {
            result(VPNError(code: "RESOLVE", message: "Failed to resolve \(addr)", details: nil))
            return
        }
        NSLog("[VpnPlugin] Active candidate set to \(addr):\(port)")
        sendHandshakeToAllCandidates()
        result(nil)
    }

    private func failTunnel(args: Any?, result: @escaping VPNResult) {
        let message = (args as? [String: Any])?["error"] as? String ?? "WireGuard handshake timed out"
        lastError = message
        stopTunnel()
        result(nil)
    }

    // MARK: - Lifecycle

    private func stopTunnel() {
        let hadHelperTun = helperReady || tunFd >= 0 || helperSocket >= 0
        isActive = false
        helperReady = false
        tunReadThread = nil; udpReadThread = nil
        timerSource?.cancel(); timerSource = nil
        if udpFd >= 0 { close(udpFd); udpFd = -1 }
        if tunFd >= 0 { close(tunFd); tunFd = -1 }
        if helperSocket >= 0 { close(helperSocket); helperSocket = -1 }
        if hadHelperTun {
            sendHelperStop()
        }
        wgQueue.sync {
            if let h = tunnelHandle {
                bh_wg_tunnel_free(h)
                tunnelHandle = nil
            }
        }
        destLock.lock()
        hasPeer = false
        candidateSockaddrs = []
        cachedInitiation = nil
        cachedInitiationCreatedAt = nil
        lastProbeSentAt = nil
        destLock.unlock()
        clearNetcheckState()
    }

    private func stopVpn(result: @escaping VPNResult) {
        lastError = nil
        stopTunnel()
        result(nil)
    }

    private struct WireGuardStats {
        var handshakeAgeSecs: Int64
        var txBytes: UInt64
        var rxBytes: UInt64
    }

    private func currentWireGuardStats() -> WireGuardStats {
        var s = bh_wg_stats(
            time_since_last_handshake_secs: -1,
            tx_bytes: 0,
            rx_bytes: 0,
            estimated_loss: 0,
            estimated_rtt_ms: -1
        )
        let ok: Int32 = wgQueue.sync {
            guard let h = tunnelHandle else { return 0 }
            return withUnsafeMutablePointer(to: &s) { bh_wg_get_stats(h, $0) }
        }
        guard ok == 1 else {
            return WireGuardStats(handshakeAgeSecs: -1, txBytes: 0, rxBytes: 0)
        }
        return WireGuardStats(
            handshakeAgeSecs: s.time_since_last_handshake_secs,
            txBytes: s.tx_bytes,
            rxBytes: s.rx_bytes
        )
    }

    private func currentStatusPayload() -> [String: Any] {
        var r: [String: Any] = [:]
        let stats = currentWireGuardStats()
        let handshakeReady = stats.handshakeAgeSecs >= 0 && helperReady
        if let lastError, tunnelHandle == nil, !isActive {
            r["status"] = "error"
            r["connectionMode"] = "direct"
            r["error"] = lastError
        } else if isActive && handshakeReady {
            r["status"] = "connected"
            r["connectionMode"] = "direct"
        } else if isActive || tunnelHandle != nil {
            r["status"] = "connecting"
            r["connectionMode"] = "direct"
        } else {
            r["status"] = "disconnected"
            r["connectionMode"] = "unknown"
        }
        r["timestamp"] = ISO8601DateFormatter().string(from: Date())
        r["clientIp"] = activeConfig?["clientIp"] as? String
        r["serverIp"] = activeConfig?["serverIp"] as? String
        r["lanPort"] = activeConfig?["lanPort"] as? Int
        r["tunPacketsOut"] = Int64(tunPacketsOut)
        r["tunPacketsIn"] = Int64(tunPacketsIn)
        r["udpPacketsOut"] = Int64(udpPacketsOut)
        r["udpPacketsIn"] = Int64(udpPacketsIn)
        r["wgTxBytes"] = Int64(stats.txBytes)
        r["wgRxBytes"] = Int64(stats.rxBytes)
        r["timeSinceLastHandshakeSecs"] = stats.handshakeAgeSecs
        r["directSessionReady"] = handshakeReady
        destLock.lock()
        if hasPeer, let (host, port) = sockaddrToHostPort(peerSockaddr) {
            r["activeDirectCandidate"] = ["addr": host, "port": port]
        }
        destLock.unlock()
        netcheckLock.lock()
        if !observedCandidates.isEmpty {
            r["observedCandidates"] = observedCandidates
        }
        if let natMappingBehavior {
            r["natMappingBehavior"] = natMappingBehavior
        }
        if let portDelta {
            r["portDelta"] = portDelta
        }
        netcheckLock.unlock()
        return r
    }

    private func generateKeypair(result: @escaping VPNResult) {
        let pk = Curve25519.KeyAgreement.PrivateKey()
        result(["privateKey": pk.rawRepresentation.base64EncodedString(),
                "publicKey": pk.publicKey.rawRepresentation.base64EncodedString()])
    }

}

// MARK: - Native bridge

extension VpnPlugin {
    func bridgeRequest(_ method: String, args: [String: Any], reply: @escaping ([String: Any]) -> Void) {
        let result: VPNResult = { value in
            if let error = value as? VPNError {
                reply(["error": error.message ?? error.code])
            } else {
                reply(["result": value ?? NSNull()])
            }
        }
        switch method {
        case "prepare":
            let key = Curve25519.KeyAgreement.PrivateKey()
            bridgePrivateKey = key.rawRepresentation.base64EncodedString()
            let localPort = Int.random(in: 20000...39999)
            result(["publicKey": key.publicKey.rawRepresentation.base64EncodedString(),
                    "localPort": localPort,
                    "candidates": bridgeCandidates(port: localPort)])
        case "start":
            guard !bridgeStarting else {
                reply(["error": "The VPN runtime is waiting for a prior authorization"])
                return
            }
            guard let key = bridgePrivateKey else {
                reply(["error": "Prepare a WireGuard identity first"])
                return
            }
            bridgePrivateKey = nil
            bridgeStarting = true
            var config = args
            config["privateKey"] = key
            DispatchQueue.global(qos: .userInitiated).async { [self, config] in
                startVpn(args: config) { value in
                    self.bridgeStarting = false
                    result(value)
                }
            }
        case "status":
            result(currentStatusPayload())
        case "stop":
            bridgePrivateKey = nil
            stopVpn(result: result)
        default:
            reply(["error": "Unsupported VPN operation"])
        }
    }

    private func bridgeCandidates(port: Int) -> [[String: Any]] {
        var interfaces: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&interfaces) == 0, let first = interfaces else { return [] }
        defer { freeifaddrs(first) }
        var candidates: [[String: Any]] = []
        var entry: UnsafeMutablePointer<ifaddrs>? = first
        while let current = entry, candidates.count < 16 {
            let address = current.pointee.ifa_addr
            let flags = Int32(current.pointee.ifa_flags)
            let name = String(cString: current.pointee.ifa_name)
            entry = current.pointee.ifa_next
            guard flags & IFF_UP != 0, flags & IFF_LOOPBACK == 0,
                  !name.hasPrefix("utun"), !name.hasPrefix("awdl"),
                  let address, address.pointee.sa_family == AF_INET else { continue }
            var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            let result = getnameinfo(address, socklen_t(address.pointee.sa_len), &host,
                                     socklen_t(host.count), nil, 0, NI_NUMERICHOST)
            guard result == 0 else { continue }
            candidates.append(["addr": String(cString: host), "port": port, "scope": "lan",
                               "priority": 110, "source": "interface"])
        }
        return candidates
    }
}
