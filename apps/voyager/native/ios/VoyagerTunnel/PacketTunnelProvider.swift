import Darwin
import NetworkExtension
import os.log

private enum NativeTunnelConfig {
    static let appGroup = "group.dev.icyou.blackhole.voyager"
    static let statusNotification = "com.blackhole.voyager.vpn.status"
    static let statusDefaultsKey = "vpn_status_payload"
}

/// File-based debug log for PacketTunnelProvider (os_log not visible via idevicesyslog on iOS 18+).
private func tunnelDebugLog(_ message: String) {
    guard let containerURL = FileManager.default.containerURL(
        forSecurityApplicationGroupIdentifier: NativeTunnelConfig.appGroup
    ) else { return }
    let logURL = containerURL.appendingPathComponent("tunnel_debug.log")
    let timestamp = ISO8601DateFormatter().string(from: Date())
    let line = "[\(timestamp)] \(message)\n"
    if let data = line.data(using: .utf8) {
        if FileManager.default.fileExists(atPath: logURL.path) {
            if let handle = try? FileHandle(forWritingTo: logURL) {
                handle.seekToEndOfFile()
                handle.write(data)
                handle.closeFile()
            }
        } else {
            try? data.write(to: logURL, options: .atomic)
        }
    }
}

private extension TunnelRuntimeStatus {
    var tunnelStatus: TunnelStatus {
        switch self {
        case .disconnected:
            return .disconnected
        case .connecting:
            return .connecting
        case .connected:
            return .connected
        case .disconnecting:
            return .disconnecting
        case .error:
            return .error
        }
    }
}

private enum WireGuardIngressPath {
    case direct
}

class PacketTunnelProvider: NEPacketTunnelProvider {

    private let log = OSLog(subsystem: "com.blackhole.voyager.tunnel", category: "PacketTunnel")

    private var tunnelHandle: UnsafeMutableRawPointer?
    private var udpFd: Int32 = -1
    private var isDualStackSocket = false
    private var udpReadSource: DispatchSourceRead?
    private let udpReadQueue = DispatchQueue(label: "com.blackhole.voyager.tunnel.udp")
    private var isRunning = false
    private var activeConfig: TunnelConfig?
    private var tunnelConfigJson: String?
    private let wgQueue = DispatchQueue(label: "com.blackhole.voyager.tunnel.wg")
    private let destLock = NSLock()
    private var peerSockaddr = sockaddr_storage()
    private var hasPeer = false
    private var candidateSockaddrs: [sockaddr_storage] = []
    private var cachedInitiation: Data?
    private var cachedInitiationCreatedAt: Date?
    private let handshakeRegenInterval: TimeInterval = 5.0

    // Dual-port netcheck state (reuses the single persistent UDP socket)
    private let netcheckLock = NSLock()
    private var netcheckPrimaryDest: sockaddr_storage?
    private var netcheckAltDest: sockaddr_storage?
    private var netcheckPrimaryNonce: String?
    private var netcheckAltNonce: String?
    private var netcheckPrimaryResult: (addr: String, port: UInt16)?
    private var netcheckAltResult: (addr: String, port: UInt16)?
    private var netcheckRetriesRemaining: Int = 0
    private var lastNetcheckSentAt: Date?
    private var natMappingBehavior: String?
    private var portDelta: Int?

    private let runtime = TunnelRuntimeCoordinator()
    private let directDatapath = DirectDatapathCoordinator()
    private lazy var directPunchAttempt = DirectPunchAttemptCoordinator(
        retryWindow: runtime.handshakeTimeout
    )
    private var lastStatusSignature: String?
    private var tunPacketsOut: UInt64 = 0
    private var tunPacketsIn: UInt64 = 0
    private var udpPacketsOut: UInt64 = 0
    private var udpPacketsIn: UInt64 = 0
    private var directWriteAttempts: UInt64 = 0
    private var directWriteErrors: UInt64 = 0
    private var directHandshakePacketsPrepared: UInt64 = 0
    private var directHandshakePacketsSuppressed: UInt64 = 0
    private var directProbeWriteAttempts: UInt64 = 0
    private var lastDirectWriteLabel: String?
    private var lastDirectWriteError: String?
    private var directCandidates: [DirectCandidateConfig] = []
    private var observedCandidates: [DirectCandidateConfig] = []
    private var activeDirectCandidateIndex = 0
    private var directPunchTimer: DispatchSourceTimer?
    private var directSessionStateDescription: String?
    private var directSessionIsViable: Bool?

    private var activeDirectCandidate: DirectCandidateConfig? {
        guard directCandidates.indices.contains(activeDirectCandidateIndex) else {
            return nil
        }
        return directCandidates[activeDirectCandidateIndex]
    }

    override func startTunnel(options: [String: NSObject]?, completionHandler: @escaping (Error?) -> Void) {
        os_log("Starting tunnel", log: log, type: .info)

        guard let config = loadConfig(options: options) else {
            failStart(
                code: 1,
                message: "No VPN configuration found",
                completionHandler: completionHandler
            )
            return
        }
        activeConfig = config
        lastStatusSignature = nil
        tunPacketsOut = 0
        tunPacketsIn = 0
        udpPacketsOut = 0
        udpPacketsIn = 0
        directWriteAttempts = 0
        directWriteErrors = 0
        directHandshakePacketsPrepared = 0
        directHandshakePacketsSuppressed = 0
        directProbeWriteAttempts = 0
        lastDirectWriteLabel = nil
        lastDirectWriteError = nil
        directCandidates = []
        observedCandidates = []
        activeDirectCandidateIndex = 0
        clearNetcheckState()
        destLock.lock()
        hasPeer = false
        candidateSockaddrs = []
        cachedInitiation = nil
        cachedInitiationCreatedAt = nil
        destLock.unlock()
        directPunchAttempt.stop()
        directSessionStateDescription = nil
        directSessionIsViable = nil
        directDatapath.reset()
        runtime.start()
        applyRuntimeStatus(force: true)

        // Initialize blackhole_wg tunnel
        guard let configJson = try? JSONSerialization.data(withJSONObject: [
            "private_key": config.privateKey,
            "peer_public_key": config.peerPublicKey,
            "preshared_key": config.presharedKey as Any,
            "keepalive_secs": config.keepaliveSecs as Any,
        ]) else {
            failStart(
                code: 2,
                message: "Failed to serialize config",
                completionHandler: completionHandler
            )
            return
        }

        let configStr = String(data: configJson, encoding: .utf8)!
        tunnelConfigJson = configStr
        guard recreateTunnelHandle() else {
            failStart(
                code: 3,
                message: "Failed to create WG tunnel",
                completionHandler: completionHandler
            )
            return
        }

        // Configure network settings
        let tunnelSettings = NEPacketTunnelNetworkSettings(tunnelRemoteAddress: config.serverAddr)
        let (subnetAddress, subnetMask) = parseCIDR(config.subnet) ?? ("10.13.37.0", "255.255.255.0")

        let ipv4Settings = NEIPv4Settings(addresses: [config.clientIp], subnetMasks: [subnetMask])

        // Split tunnel: only route internal networks through VPN
        var includedRoutes: [NEIPv4Route] = []
        for route in config.internalRoutes {
            if let (destinationAddress, routeMask) = parseCIDR(route) {
                includedRoutes.append(
                    NEIPv4Route(destinationAddress: destinationAddress, subnetMask: routeMask)
                )
            }
        }
        // Always include the VPN subnet
        includedRoutes.append(
            NEIPv4Route(destinationAddress: subnetAddress, subnetMask: subnetMask)
        )
        ipv4Settings.includedRoutes = includedRoutes

        tunnelSettings.ipv4Settings = ipv4Settings
        tunnelSettings.mtu = NSNumber(value: config.mtu)

        // DNS settings
        let dnsSettings = NEDNSSettings(servers: config.dns)
        // Keep the VPN as a true split tunnel by default. If we set [""] here,
        // iOS routes all DNS lookups through the tunnel, which can interfere
        // with non-VPN control traffic such as the Wormhole websocket. Only
        // enable split-DNS when the config explicitly provides match domains.
        if !config.dnsMatchDomains.isEmpty {
            dnsSettings.matchDomains = config.dnsMatchDomains
        }
        tunnelSettings.dnsSettings = dnsSettings

        setTunnelNetworkSettings(tunnelSettings) { [weak self] error in
            if let error = error {
                os_log("Failed to set tunnel settings: %{public}@", log: self?.log ?? .default, type: .error, error.localizedDescription)
                self?.runtime.fail(error.localizedDescription)
                self?.applyRuntimeStatus(force: true)
                completionHandler(error)
                return
            }

            self?.isRunning = true
            self?.startPacketLoop(config: config)
            completionHandler(nil)
        }
    }

    override func stopTunnel(with reason: NEProviderStopReason, completionHandler: @escaping () -> Void) {
        os_log("Stopping tunnel: %{public}@", log: log, type: .info, String(describing: reason))
        runtime.beginDisconnecting()
        applyRuntimeStatus(force: true)
        isRunning = false

        stopDirectPunchTimer()
        closeUDPSocket()
        directSessionStateDescription = nil
        directSessionIsViable = nil
        directDatapath.reset()
        clearNetcheckState()
        destLock.lock()
        hasPeer = false
        candidateSockaddrs = []
        cachedInitiation = nil
        cachedInitiationCreatedAt = nil
        destLock.unlock()

        wgQueue.sync {
            if let handle = tunnelHandle {
                bh_wg_tunnel_free(handle)
                tunnelHandle = nil
            }
        }

        lastStatusSignature = nil
        runtime.stop()
        applyRuntimeStatus(force: true)
        activeConfig = nil
        tunnelConfigJson = nil
        completionHandler()
    }

    override func handleAppMessage(_ messageData: Data, completionHandler: ((Data?) -> Void)?) {
        if let message = String(data: messageData, encoding: .utf8) {
            os_log("App message: %{public}@", log: log, type: .info, message)
        }
        completionHandler?(nil)
    }

    // MARK: - Packet Loop

    private func startPacketLoop(config: TunnelConfig) {
        configureDirectCandidates(config: config)

        // Read packets from TUN and encapsulate
        readPacketsFromTUN()

        // Start timer for WG keepalives
        startTimerLoop()

        startInitialDirectFlow(config: config)
    }

    private func startInitialDirectFlow(config: TunnelConfig) {
        guard openAndStartUDPSocket(localPort: config.localPort) else {
            let errMsg = "Failed to bind direct UDP socket: errno=\(errno)"
            os_log("%{public}@", log: log, type: .error, errMsg)
            tunnelDebugLog(errMsg)
            runtime.fail(errMsg)
            applyRuntimeStatus(force: true)
            return
        }

        // Resolve all planned candidates (IPv4 + IPv6) now that socket family is known.
        var resolved: [sockaddr_storage] = []
        for candidate in directCandidates {
            if let ep = resolveEndpoint(addr: candidate.addr, port: Int(candidate.port)) {
                appendUniqueEndpoint(ep, to: &resolved)
            }
        }
        if let fallback = resolveEndpoint(addr: config.serverAddr, port: Int(config.serverPort)) {
            appendUniqueEndpoint(fallback, to: &resolved)
        }
        destLock.lock()
        candidateSockaddrs = resolved
        if let first = resolved.first {
            peerSockaddr = first
            hasPeer = true
        }
        destLock.unlock()

        _ = directDatapath.activateSession()
        directSessionStateDescription = "ready"
        directSessionIsViable = true
        let queued = directDatapath.markReady()
        applyRuntimeStatus(force: true)
        flushPendingDirectPackets(queued)

        // Perform dual-port netcheck on the SAME persistent UDP socket so NAT
        // port bindings remain intact when WireGuard packets flow immediately.
        configureAndSendNetcheck(config: config)

        // Activate initial candidate and begin parallel cached WG handshake
        // probing immediately across all candidates.
        activateDirectCandidate(index: activeDirectCandidateIndex)
    }

    // MARK: - Single Persistent Dual-Stack BSD UDP Socket

    private func openAndStartUDPSocket(localPort: UInt16?) -> Bool {
        closeUDPSocket()
        let port = Int(localPort ?? 0)
        guard let (fd, dualStack) = createBoundUDPSocket(localPort: port) else {
            return false
        }
        let flags = fcntl(fd, F_GETFL, 0)
        if flags >= 0 {
            _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK)
        }
        udpFd = fd
        isDualStackSocket = dualStack
        tunnelDebugLog("UDP socket bound fd=\(fd) localPort=\(port) dualStack=\(dualStack)")

        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: udpReadQueue)
        source.setEventHandler { [weak self] in
            self?.drainIncomingUDPSocket(fd: fd)
        }
        source.setCancelHandler {
            Darwin.close(fd)
        }
        udpReadSource = source
        source.resume()
        return true
    }

    private func closeUDPSocket() {
        if let source = udpReadSource {
            udpReadSource = nil
            udpFd = -1
            source.cancel()
        } else if udpFd >= 0 {
            let fd = udpFd
            udpFd = -1
            Darwin.close(fd)
        }
    }

    private func createBoundUDPSocket(localPort: Int) -> (Int32, Bool)? {
        let v6Sock = Darwin.socket(AF_INET6, SOCK_DGRAM, 0)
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
                // If explicit localPort is busy, retry with ephemeral port 0.
                if localPort != 0 {
                    local6.sin6_port = 0
                    let retryOk = withUnsafePointer(to: &local6) { ptr in
                        ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                            Darwin.bind(v6Sock, $0, socklen_t(MemoryLayout<sockaddr_in6>.size))
                        }
                    }
                    if retryOk == 0 {
                        return (v6Sock, true)
                    }
                }
            }
            Darwin.close(v6Sock)
        }

        let v4Sock = Darwin.socket(AF_INET, SOCK_DGRAM, 0)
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
        var bindOk = withUnsafePointer(to: &local4) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(v4Sock, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        if bindOk != 0 && localPort != 0 {
            local4.sin_port = 0
            bindOk = withUnsafePointer(to: &local4) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.bind(v4Sock, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
                }
            }
        }
        guard bindOk == 0 else {
            Darwin.close(v4Sock)
            return nil
        }
        return (v4Sock, false)
    }

    private func drainIncomingUDPSocket(fd: Int32) {
        var buf = [UInt8](repeating: 0, count: 2048)
        while isRunning && udpFd == fd {
            var src = sockaddr_storage()
            var srcLen = socklen_t(MemoryLayout<sockaddr_storage>.size)
            let n = withUnsafeMutablePointer(to: &src) { srcPtr -> Int in
                srcPtr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.recvfrom(fd, &buf, buf.count, 0, $0, &srcLen)
                }
            }
            if n < 0 {
                if errno == EAGAIN || errno == EWOULDBLOCK {
                    break
                }
                if errno == EINTR {
                    continue
                }
                break
            }
            if n == 0 {
                continue
            }
            let datagram = Data(bytes: buf, count: n)
            if handleNetcheckResponse(datagram) {
                continue
            }
            udpPacketsIn &+= 1
            decapsulateAndInject(datagram: datagram, from: src, ingressPath: .direct)
        }
    }

    private func resolveEndpoint(addr: String, port: Int, preferIPv4: Bool = false) -> sockaddr_storage? {
        guard port > 0, port <= 65535 else { return nil }
        let trimmed = addr.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        var sin4 = sockaddr_in()
        sin4.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        sin4.sin_family = sa_family_t(AF_INET)
        sin4.sin_port = UInt16(port).bigEndian
        if inet_pton(AF_INET, trimmed, &sin4.sin_addr) == 1 {
            return wrapSockaddrIn(sin4)
        }

        if isDualStackSocket {
            var sin6 = sockaddr_in6()
            sin6.sin6_len = UInt8(MemoryLayout<sockaddr_in6>.size)
            sin6.sin6_family = sa_family_t(AF_INET6)
            sin6.sin6_port = UInt16(port).bigEndian
            if inet_pton(AF_INET6, trimmed, &sin6.sin6_addr) == 1 {
                return wrapSockaddrIn6(sin6)
            }
        }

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
        return ipv4Fallback ?? ipv6Fallback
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

    // MARK: - WireGuard TUN / UDP Processing

    private func obtainCachedHandshakeInitiation() -> Data? {
        let now = Date()
        destLock.lock()
        if let cached = cachedInitiation,
           let createdAt = cachedInitiationCreatedAt,
           now.timeIntervalSince(createdAt) < handshakeRegenInterval {
            destLock.unlock()
            return cached
        }
        destLock.unlock()

        var dst = Data(count: 256)
        var dstLen = dst.count
        let result = wgQueue.sync { () -> Int32 in
            guard let handle = tunnelHandle else { return BH_WG_DONE }
            return dst.withUnsafeMutableBytes { dstPtr -> Int32 in
                bh_wg_force_handshake(
                    handle,
                    dstPtr.baseAddress?.assumingMemoryBound(to: UInt8.self),
                    &dstLen
                )
            }
        }
        guard result == BH_WG_WRITE_TO_NET, dstLen > 0 else {
            directHandshakePacketsSuppressed &+= 1
            return nil
        }
        let packet = Data(dst.prefix(dstLen))
        directHandshakePacketsPrepared &+= 1
        destLock.lock()
        cachedInitiation = packet
        cachedInitiationCreatedAt = now
        destLock.unlock()
        return packet
    }

    private func sendHandshakeToAllCandidates(label: StaticString = "Direct handshake probe") {
        guard let packet = obtainCachedHandshakeInitiation() else {
            applyRuntimeStatus(force: true)
            return
        }
        destLock.lock()
        var targets = candidateSockaddrs
        if hasPeer {
            appendUniqueEndpoint(peerSockaddr, to: &targets)
        }
        destLock.unlock()

        let labelText = String(describing: label)
        for target in targets {
            directProbeWriteAttempts &+= 1
            sendDatagram(packet, to: target, label: labelText, surfaceStatusOnSuccess: false)
        }
        applyRuntimeStatus(force: true)
    }

    private func readPacketsFromTUN() {
        packetFlow.readPackets { [weak self] packets, _ in
            guard let self = self, self.isRunning else { return }

            for packet in packets {
                self.tunPacketsOut &+= 1
                self.encapsulateAndSend(packet: packet)
            }

            // Continue reading
            self.readPacketsFromTUN()
        }
    }

    private func encapsulateAndSend(packet: Data) {
        var dst = Data(count: packet.count + 80) // WG overhead ~60 bytes + margin
        var dstLen = dst.count

        let result = wgQueue.sync { () -> Int32 in
            guard let handle = tunnelHandle else { return BH_WG_DONE }
            return packet.withUnsafeBytes { srcPtr -> Int32 in
                dst.withUnsafeMutableBytes { dstPtr -> Int32 in
                    bh_wg_encapsulate(
                        handle,
                        srcPtr.baseAddress?.assumingMemoryBound(to: UInt8.self),
                        srcPtr.count,
                        dstPtr.baseAddress?.assumingMemoryBound(to: UInt8.self),
                        &dstLen
                    )
                }
            }
        }

        if result == BH_WG_WRITE_TO_NET && dstLen > 0 {
            sendEncryptedPacket(Data(dst.prefix(dstLen)), label: "WireGuard packet")
        }
    }

    private func decapsulateAndInject(
        datagram: Data,
        from src: sockaddr_storage,
        ingressPath: WireGuardIngressPath = .direct
    ) {
        var dst = Data(count: datagram.count + 80)
        var dstLen = dst.count

        let result = wgQueue.sync { () -> Int32 in
            guard let handle = tunnelHandle else { return BH_WG_DONE }
            return datagram.withUnsafeBytes { srcPtr -> Int32 in
                dst.withUnsafeMutableBytes { dstPtr -> Int32 in
                    bh_wg_decapsulate(
                        handle,
                        srcPtr.baseAddress?.assumingMemoryBound(to: UInt8.self),
                        srcPtr.count,
                        dstPtr.baseAddress?.assumingMemoryBound(to: UInt8.self),
                        &dstLen
                    )
                }
            }
        }

        if result == BH_WG_WRITE_TO_TUN || result == BH_WG_WRITE_TO_NET {
            roamPeerEndpointIfNeeded(to: src)
        }

        let shouldPromoteReadyFromInboundDirectTraffic =
            ingressPath == .direct &&
            !directDatapath.isSessionReady &&
            (result == BH_WG_WRITE_TO_TUN || result == BH_WG_WRITE_TO_NET)

        if result == BH_WG_WRITE_TO_TUN && dstLen > 0 {
            let ipPacket = dst.prefix(dstLen)
            let version: NSNumber = ipPacket.first.map {
                ($0 >> 4) == 6 ? NSNumber(value: AF_INET6) : NSNumber(value: AF_INET)
            } ?? NSNumber(value: AF_INET)
            tunPacketsIn &+= 1
            packetFlow.writePackets([ipPacket], withProtocols: [version])
        } else if result == BH_WG_WRITE_TO_NET && dstLen > 0 {
            let preferDirectPath = ingressPath == .direct
            sendEncryptedPacket(
                Data(dst.prefix(dstLen)),
                label: "WireGuard response",
                preferDirectPath: preferDirectPath
            )
            drainTunnel(preferDirectPath: preferDirectPath)
        }

        if shouldPromoteReadyFromInboundDirectTraffic {
            let queuedPackets = directDatapath.markReady()
            os_log(
                "Direct UDP session became usable after inbound WireGuard traffic",
                log: log,
                type: .info
            )
            applyRuntimeStatus(force: true)
            flushPendingDirectPackets(queuedPackets)
        }

        refreshHandshakeStatus()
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
            if let (host, port) = sockaddrToHostPort(src),
               let matchedIdx = directCandidates.firstIndex(where: { $0.addr == host && Int($0.port) == port }) {
                activeDirectCandidateIndex = matchedIdx
            }
            let desc = describeEndpoint(src)
            os_log("WireGuard peer endpoint roamed to %{public}@", log: log, type: .info, desc)
            tunnelDebugLog("peer endpoint roamed to \(desc)")
        }
    }

    private func drainTunnel(preferDirectPath: Bool = false) {
        var dst = Data(count: 2048)
        var dstLen = dst.count

        let result = wgQueue.sync { () -> Int32 in
            guard let handle = tunnelHandle else { return BH_WG_DONE }
            return dst.withUnsafeMutableBytes { dstPtr -> Int32 in
                let emptyPtr: UnsafePointer<UInt8>? = nil
                return bh_wg_decapsulate(handle, emptyPtr, 0, dstPtr.baseAddress?.assumingMemoryBound(to: UInt8.self), &dstLen)
            }
        }

        if result == BH_WG_WRITE_TO_TUN && dstLen > 0 {
            let ipPacket = dst.prefix(dstLen)
            let version: NSNumber = ipPacket.first.map {
                ($0 >> 4) == 6 ? NSNumber(value: AF_INET6) : NSNumber(value: AF_INET)
            } ?? NSNumber(value: AF_INET)
            tunPacketsIn &+= 1
            packetFlow.writePackets([ipPacket], withProtocols: [version])
            drainTunnel(preferDirectPath: preferDirectPath)
        } else if result == BH_WG_WRITE_TO_NET && dstLen > 0 {
            sendEncryptedPacket(
                Data(dst.prefix(dstLen)),
                label: "WireGuard drain packet",
                preferDirectPath: preferDirectPath
            )
            drainTunnel(preferDirectPath: preferDirectPath)
        }
    }

    private func startTimerLoop() {
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.25) { [weak self] in
            guard let self = self, self.isRunning else { return }

            var dst = Data(count: 2048)
            var dstLen = dst.count

            let result = self.wgQueue.sync { () -> Int32 in
                guard let handle = self.tunnelHandle else { return BH_WG_DONE }
                return dst.withUnsafeMutableBytes { dstPtr -> Int32 in
                    bh_wg_update_timers(handle, dstPtr.baseAddress?.assumingMemoryBound(to: UInt8.self), &dstLen)
                }
            }

            if result == BH_WG_WRITE_TO_NET && dstLen > 0 {
                let packet = Data(dst.prefix(dstLen))
                self.sendEncryptedPacket(
                    packet,
                    label: "WireGuard timer packet"
                )
            }

            self.refreshHandshakeStatus()

            self.startTimerLoop()
        }
    }

    // MARK: - Config & Status

    private func loadConfig(options: [String: NSObject]?) -> TunnelConfig? {
        let persistedConfig = loadPersistedConfig()

        if let options,
           let config = decodeConfig(from: options) {
            return config.preferringPersistedDirectCandidates(persistedConfig)
        }

        if let providerConfig = (protocolConfiguration as? NETunnelProviderProtocol)?.providerConfiguration,
           let config = decodeConfig(from: providerConfig) {
            return config.preferringPersistedDirectCandidates(persistedConfig)
        }

        return persistedConfig
    }

    private func loadPersistedConfig() -> TunnelConfig? {
        guard let containerURL = FileManager.default.containerURL(
            forSecurityApplicationGroupIdentifier: NativeTunnelConfig.appGroup
        ) else { return nil }

        let configURL = containerURL.appendingPathComponent("vpn_config.json")
        guard let data = try? Data(contentsOf: configURL),
              let config = try? JSONDecoder().decode(TunnelConfig.self, from: data) else {
            return nil
        }
        return config
    }

    private func decodeConfig(from object: Any) -> TunnelConfig? {
        guard JSONSerialization.isValidJSONObject(object),
              let data = try? JSONSerialization.data(withJSONObject: object),
              let config = try? JSONDecoder().decode(TunnelConfig.self, from: data) else {
            return nil
        }
        return config
    }

    private func failStart(
        code: Int,
        message: String,
        completionHandler: @escaping (Error?) -> Void
    ) {
        runtime.fail(message)
        applyRuntimeStatus(force: true)
        wgQueue.sync {
            if let handle = tunnelHandle {
                bh_wg_tunnel_free(handle)
                tunnelHandle = nil
            }
        }
        activeConfig = nil
        completionHandler(
            NSError(
                domain: "VoyagerTunnel",
                code: code,
                userInfo: [NSLocalizedDescriptionKey: message]
            )
        )
    }

    private func applyRuntimeStatus(force: Bool = false) {
        updateStatus(
            runtime.snapshot.status.tunnelStatus,
            error: runtime.snapshot.error,
            force: force
        )
    }

    private func readWireGuardStats() -> (loaded: Bool, stats: bh_wg_stats) {
        var stats = bh_wg_stats(
            time_since_last_handshake_secs: -1,
            tx_bytes: 0,
            rx_bytes: 0,
            estimated_loss: 0,
            estimated_rtt_ms: -1
        )
        let ok: Bool = wgQueue.sync {
            guard let handle = tunnelHandle else { return false }
            return withUnsafeMutablePointer(to: &stats) { pointer in
                bh_wg_get_stats(handle, pointer) == 1
            }
        }
        return (ok, stats)
    }

    private func updateStatus(_ status: TunnelStatus, error: String? = nil, force: Bool = false) {
        let statusMode = activeConfig == nil ? nil : runtime.snapshot.connectionMode.rawValue
        let (didLoadStats, stats) = readWireGuardStats()

        let wgTxBytes = didLoadStats ? stats.tx_bytes : nil
        let wgRxBytes = didLoadStats ? stats.rx_bytes : nil

        netcheckLock.lock()
        let currentObserved = observedCandidates
        let currentNatBehavior = natMappingBehavior
        let currentPortDelta = portDelta
        netcheckLock.unlock()

        var signatureParts: [String] = []
        signatureParts.append(status.rawValue)
        signatureParts.append(statusMode ?? "")
        signatureParts.append(error ?? "")
        signatureParts.append(String(tunPacketsOut))
        signatureParts.append(String(tunPacketsIn))
        signatureParts.append(String(udpPacketsOut))
        signatureParts.append(String(udpPacketsIn))
        signatureParts.append(String(directWriteAttempts))
        signatureParts.append(String(directWriteErrors))
        signatureParts.append(String(directHandshakePacketsPrepared))
        signatureParts.append(String(directHandshakePacketsSuppressed))
        signatureParts.append(String(directProbeWriteAttempts))
        signatureParts.append(String(wgTxBytes ?? 0))
        signatureParts.append(String(wgRxBytes ?? 0))
        signatureParts.append(String(didLoadStats ? stats.time_since_last_handshake_secs : -1))
        signatureParts.append(directCandidates.map { "\($0.scope):\($0.addr):\($0.port):\($0.priority)" }.joined(separator: ","))
        signatureParts.append(currentObserved.map { "\($0.addr):\($0.port)" }.joined(separator: ","))
        signatureParts.append(currentNatBehavior ?? "")
        signatureParts.append(currentPortDelta.map(String.init) ?? "")
        signatureParts.append(String(activeDirectCandidateIndex))
        signatureParts.append(activeDirectCandidate?.addr ?? "")
        signatureParts.append(activeDirectCandidate?.scope ?? "")
        signatureParts.append(directSessionStateDescription ?? "")
        signatureParts.append(String(directSessionIsViable ?? false))
        signatureParts.append(String(directDatapath.isSessionReady))
        signatureParts.append(String(directDatapath.pendingPackets.count))
        signatureParts.append(lastDirectWriteLabel ?? "")
        signatureParts.append(lastDirectWriteError ?? "")
        let signature = signatureParts.joined(separator: "|")
        if !force && lastStatusSignature == signature {
            return
        }
        lastStatusSignature = signature

        let info = TunnelStatusInfo(
            status: status,
            timestamp: Date(),
            clientIp: activeConfig?.clientIp,
            serverIp: activeConfig?.serverIp,
            lanPort: activeConfig?.lanPort,
            connectionMode: statusMode,
            tunPacketsOut: tunPacketsOut,
            tunPacketsIn: tunPacketsIn,
            udpPacketsOut: udpPacketsOut,
            udpPacketsIn: udpPacketsIn,
            wgTxBytes: wgTxBytes,
            wgRxBytes: wgRxBytes,
            timeSinceLastHandshakeSecs: didLoadStats ? stats.time_since_last_handshake_secs : -1,
            plannedDirectCandidates: directCandidates.isEmpty ? nil : directCandidates,
            observedCandidates: currentObserved.isEmpty ? nil : currentObserved,
            natMappingBehavior: currentNatBehavior,
            portDelta: currentPortDelta,
            activeDirectCandidateIndex: activeDirectCandidate != nil ? activeDirectCandidateIndex : nil,
            activeDirectCandidate: activeDirectCandidate,
            directSessionState: directSessionStateDescription,
            directSessionViable: directSessionIsViable,
            directSessionReady: directDatapath.isSessionReady,
            pendingDirectQueueDepth: directDatapath.pendingPackets.count,
            directWriteAttempts: directWriteAttempts,
            directWriteErrors: directWriteErrors,
            directHandshakePacketsPrepared: directHandshakePacketsPrepared,
            directHandshakePacketsSuppressed: directHandshakePacketsSuppressed,
            directProbeWriteAttempts: directProbeWriteAttempts,
            lastDirectWriteLabel: lastDirectWriteLabel,
            lastDirectWriteError: lastDirectWriteError,
            error: error
        )
        let statusData = try? JSONEncoder().encode(info)
        if let defaults = UserDefaults(suiteName: NativeTunnelConfig.appGroup) {
            defaults.set(statusData, forKey: NativeTunnelConfig.statusDefaultsKey)
            defaults.synchronize()
        }
        if let containerURL = FileManager.default.containerURL(
            forSecurityApplicationGroupIdentifier: NativeTunnelConfig.appGroup
        ) {
            let statusURL = containerURL.appendingPathComponent("vpn_status.json")
            if let statusData {
                try? statusData.write(to: statusURL, options: .atomic)
            }
        }

        let center = CFNotificationCenterGetDarwinNotifyCenter()
        CFNotificationCenterPostNotification(center, CFNotificationName(NativeTunnelConfig.statusNotification as CFString), nil, nil, true)
    }

    private func refreshHandshakeStatus() {
        guard isRunning else { return }
        let (didLoadStats, stats) = readWireGuardStats()
        guard didLoadStats else { return }

        let previousSnapshot = runtime.snapshot
        let handshakeAgeSeconds = stats.time_since_last_handshake_secs >= 0
            ? stats.time_since_last_handshake_secs
            : nil
        let action = runtime.refresh(
            handshakeAgeSeconds: handshakeAgeSeconds,
            inboundWireGuardBytes: stats.rx_bytes,
            inboundUdpPackets: udpPacketsIn,
            availableDirectCandidateCount: max(directCandidates.count, 1)
        )

        if runtime.snapshot != previousSnapshot {
            switch (previousSnapshot.status, runtime.snapshot.status) {
            case (_, .connected):
                os_log(
                    "WireGuard handshake completed after %{public}llds",
                    log: log,
                    type: .info,
                    handshakeAgeSeconds ?? -1
                )
            case (_, .error):
                os_log("WireGuard handshake timed out", log: log, type: .error)
            default:
                break
            }
        }

        if !TunnelRetryTimerPolicy.shouldKeepDirectPunchRunning(
            snapshot: runtime.snapshot
        ) {
            stopDirectPunchTimer()
        }

        applyRuntimeStatus()

        switch action {
        case .none:
            break
        case .retryDirect(let index):
            os_log(
                "Direct WireGuard candidate %{public}d timed out, retrying next candidate",
                log: log,
                type: .info,
                index
            )
            activateDirectCandidate(index: index)
        }
    }

    private func recreateTunnelHandle() -> Bool {
        guard let tunnelConfigJson else { return false }

        return wgQueue.sync {
            if let handle = tunnelHandle {
                bh_wg_tunnel_free(handle)
                tunnelHandle = nil
            }
            tunnelHandle = tunnelConfigJson.withCString { ptr in
                bh_wg_tunnel_new(ptr)
            }
            return tunnelHandle != nil
        }
    }

    private func configureDirectCandidates(config: TunnelConfig) {
        directCandidates = DirectCandidatePlanner.plan(
            configured: config.directCandidates ?? [],
            fallbackAddr: config.serverAddr,
            fallbackPort: config.serverPort
        )
        activeDirectCandidateIndex = 0
    }

    // MARK: - Dual-port Netcheck (on the persistent UDP socket)

    private func clearNetcheckState() {
        netcheckLock.lock()
        netcheckPrimaryDest = nil
        netcheckAltDest = nil
        netcheckPrimaryNonce = nil
        netcheckAltNonce = nil
        netcheckPrimaryResult = nil
        netcheckAltResult = nil
        netcheckRetriesRemaining = 0
        lastNetcheckSentAt = nil
        natMappingBehavior = nil
        portDelta = nil
        observedCandidates = []
        netcheckLock.unlock()
    }

    private func configureAndSendNetcheck(config: TunnelConfig) {
        guard let host = config.netcheckHost,
              !host.isEmpty,
              let port = config.netcheckPort,
              port > 0 else {
            return
        }
        guard let primaryDest = resolveEndpoint(addr: host, port: Int(port), preferIPv4: true) else {
            os_log("UDP netcheck resolve failed for %{public}@:%{public}d", log: log, type: .error, host, Int(port))
            return
        }
        let altDest: sockaddr_storage?
        if let altPort = config.netcheckAltPort, altPort > 0, altPort != port {
            altDest = resolveEndpoint(addr: host, port: Int(altPort), preferIPv4: true)
        } else {
            altDest = nil
        }

        netcheckLock.lock()
        netcheckPrimaryDest = primaryDest
        netcheckAltDest = altDest
        netcheckRetriesRemaining = 3
        netcheckLock.unlock()

        sendNetcheckProbes()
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
        sendDatagram(data, to: dest, label: "UDP netcheck", surfaceStatusOnSuccess: false)
    }

    private func handleNetcheckResponse(_ datagram: Data) -> Bool {
        guard let object = try? JSONSerialization.jsonObject(with: datagram) as? [String: Any],
              (object["type"] as? String) == "netcheck_response" || object["observedAddr"] != nil else {
            return false
        }
        guard let responseNonce = object["nonce"] as? String,
              let observedAddr = object["observedAddr"] as? String,
              !observedAddr.isEmpty,
              let observedPortNumber = object["observedPort"] as? NSNumber else {
            return false
        }
        let observedPort = UInt16(truncating: observedPortNumber)
        guard observedPort > 0 else { return true }

        netcheckLock.lock()
        let matchesPrimary = (responseNonce == netcheckPrimaryNonce)
        let matchesAlt = (responseNonce == netcheckAltNonce)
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
            observedCandidates = [
                DirectCandidateConfig(
                    addr: best.addr,
                    port: best.port,
                    scope: "public_observed",
                    priority: 180,
                    source: "wormhole_netcheck"
                ),
            ]
        }
        if let p = primary, let a = alt {
            if p.addr != a.addr {
                natMappingBehavior = "endpoint_variant"
                portDelta = nil
            } else if p.port != a.port {
                natMappingBehavior = "port_variant"
                portDelta = Int(a.port) - Int(p.port)
            } else {
                natMappingBehavior = "stable"
                portDelta = 0
            }
            netcheckRetriesRemaining = 0
        }
        let natDesc = natMappingBehavior ?? "-"
        let deltaDesc = portDelta.map(String.init) ?? "-"
        netcheckLock.unlock()

        applyRuntimeStatus(force: true)
        os_log(
            "UDP netcheck observed %{public}@:%{public}d nat=%{public}@ delta=%{public}@",
            log: log,
            type: .info,
            observedAddr,
            Int(observedPort),
            natDesc,
            deltaDesc
        )
        return true
    }

    // MARK: - Candidate Activation & Parallel Probing

    private func activateDirectCandidate(index: Int) {
        guard isRunning else { return }
        guard !directCandidates.isEmpty else { return }

        let boundedIndex = min(max(index, 0), directCandidates.count - 1)
        activeDirectCandidateIndex = boundedIndex
        let candidate = directCandidates[boundedIndex]

        if let resolved = resolveEndpoint(addr: candidate.addr, port: Int(candidate.port)) {
            destLock.lock()
            peerSockaddr = resolved
            hasPeer = true
            appendUniqueEndpoint(resolved, to: &candidateSockaddrs)
            destLock.unlock()
        }

        tunnelDebugLog("activateDirectCandidate idx=\(boundedIndex) addr=\(candidate.addr):\(candidate.port) scope=\(candidate.scope) localPort=\(activeConfig?.localPort ?? 0) candidates=\(candidateSockaddrs.count)")
        os_log(
            "Activating direct candidate %{public}d %{public}@:%{public}d scope=%{public}@ source=%{public}@ localPort=%{public}d",
            log: log,
            type: .info,
            boundedIndex,
            candidate.addr,
            candidate.port,
            candidate.scope,
            candidate.source,
            Int(activeConfig?.localPort ?? 0)
        )
        applyRuntimeStatus(force: true)
        startDirectPunchTimer()
        sendHandshakeToAllCandidates(label: "Initial handshake")
    }

    private func startDirectPunchTimer() {
        stopDirectPunchTimer()

        let generation = directPunchAttempt.start()
        let timer = DispatchSource.makeTimerSource(queue: .global())
        timer.schedule(deadline: .now() + 1, repeating: 1)
        timer.setEventHandler { [weak self] in
            guard let self = self, self.isRunning else { return }
            guard TunnelRetryTimerPolicy.shouldKeepDirectPunchRunning(
                snapshot: self.runtime.snapshot
            ) else {
                self.stopDirectPunchTimer()
                return
            }
            guard self.directPunchAttempt.shouldSend(generation: generation) else {
                self.stopDirectPunchTimer()
                self.applyRuntimeStatus(force: true)
                return
            }

            // Retry UDP netcheck if initial probe didn't get a reply.
            let now = Date()
            self.netcheckLock.lock()
            let shouldRetryNetcheck = self.netcheckRetriesRemaining > 0 &&
                self.netcheckPrimaryResult == nil &&
                (self.lastNetcheckSentAt == nil || now.timeIntervalSince(self.lastNetcheckSentAt!) >= 1.5)
            self.netcheckLock.unlock()
            if shouldRetryNetcheck {
                self.sendNetcheckProbes()
            }

            // Send cached WireGuard Handshake Initiation in parallel across all
            // candidates (replaces 1-byte Data([0]) punch probes).
            self.sendHandshakeToAllCandidates(label: "Direct handshake probe")
        }
        directPunchTimer = timer
        timer.resume()
    }

    private func stopDirectPunchTimer() {
        directPunchAttempt.stop()
        directPunchTimer?.cancel()
        directPunchTimer = nil
    }

    private func sendDatagram(
        _ packet: Data,
        to endpoint: sockaddr_storage,
        label: String,
        surfaceStatusOnSuccess: Bool
    ) {
        guard udpFd >= 0 else { return }
        guard let (resolvedWireAddr, wireLen) = toWireSockaddr(endpoint) else { return }
        var wireAddr = resolvedWireAddr
        directWriteAttempts &+= 1
        lastDirectWriteLabel = label
        lastDirectWriteError = nil

        let sent = packet.withUnsafeBytes { raw -> Int in
            guard let base = raw.baseAddress else { return -1 }
            return withUnsafePointer(to: &wireAddr) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.sendto(udpFd, base, raw.count, 0, $0, wireLen)
                }
            }
        }
        if sent < 0 {
            let errCode = errno
            directWriteErrors &+= 1
            lastDirectWriteError = "sendto errno=\(errCode)"
            os_log(
                "%{public}@ sendto error errno=%{public}d dest=%{public}@",
                log: log,
                type: .error,
                label,
                errCode,
                describeEndpoint(endpoint)
            )
            applyRuntimeStatus(force: true)
        } else {
            udpPacketsOut &+= 1
            if surfaceStatusOnSuccess {
                applyRuntimeStatus(force: true)
            }
        }
    }

    private func sendDirectPacket(
        _ packet: Data,
        label: StaticString,
        kind: DirectDatapathPacketKind = .transport,
        surfaceStatusOnSuccess: Bool = false
    ) {
        let labelText = String(describing: label)
        let entry = DirectDatapathPacket(
            data: packet,
            label: labelText,
            kind: kind,
            surfaceStatusOnSuccess: surfaceStatusOnSuccess
        )

        destLock.lock()
        let dest = peerSockaddr
        let ready = hasPeer && udpFd >= 0 && directDatapath.isSessionReady
        destLock.unlock()

        guard ready else {
            _ = directDatapath.enqueue(entry)
            applyRuntimeStatus(force: true)
            return
        }
        sendDatagram(
            entry.data,
            to: dest,
            label: entry.label,
            surfaceStatusOnSuccess: entry.surfaceStatusOnSuccess
        )
    }

    private func flushPendingDirectPackets(_ queuedPackets: [DirectDatapathPacket]) {
        guard directDatapath.isSessionReady else { return }
        destLock.lock()
        let dest = peerSockaddr
        let ready = hasPeer && udpFd >= 0
        destLock.unlock()
        guard ready else { return }
        for entry in queuedPackets {
            sendDatagram(
                entry.data,
                to: dest,
                label: entry.label,
                surfaceStatusOnSuccess: entry.surfaceStatusOnSuccess
            )
        }
    }

    private func sendEncryptedPacket(
        _ packet: Data,
        label: StaticString,
        preferDirectPath: Bool = false
    ) {
        sendDirectPacket(packet, label: label)
    }

    // MARK: - Helpers

    private func cidrToMask(_ prefix: Int) -> String {
        let mask = prefix > 0 ? ~UInt32(0) << (32 - prefix) : 0
        return "\(mask >> 24 & 0xFF).\(mask >> 16 & 0xFF).\(mask >> 8 & 0xFF).\(mask & 0xFF)"
    }

    private func parseCIDR(_ cidr: String) -> (String, String)? {
        let parts = cidr.split(separator: "/")
        guard parts.count == 2 else { return nil }
        guard let prefix = Int(parts[1]), (0...32).contains(prefix) else { return nil }
        return (String(parts[0]), cidrToMask(prefix))
    }
}
