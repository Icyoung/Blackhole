package dev.icyou.blackhole.voyager

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Intent
import android.net.VpnService
import android.os.Build
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetSocketAddress
import java.text.SimpleDateFormat
import java.util.Locale
import java.util.TimeZone
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

class BlackholeVpnService : VpnService() {

    companion object {
        private const val TAG = "BlackholeVPN"
        private const val NOTIFICATION_ID = 1
        private const val CHANNEL_ID = "vpn_service"
        private const val HANDSHAKE_TOTAL_BUDGET_MS = 30_000L
        private const val HANDSHAKE_REGEN_MS = 5_000L
        private const val PROBE_INTERVAL_MS = 1_000L
        private const val NETCHECK_RETRY_INTERVAL_MS = 1_500L

        @Volatile var instance: BlackholeVpnService? = null
            private set

        @Volatile var statusListener: (() -> Unit)? = null

        @Volatile var startError: String? = null
            private set
        @Volatile private var lastStatusPayload: Map<String, Any?>? = null
        private val startMutex = Any()
        @Volatile private var startGeneration = 0
        @Volatile private var startLatch: CountDownLatch? = null

        private val disconnectedPayload: Map<String, Any?> = mapOf(
            "status" to "disconnected",
            "connectionMode" to "unknown",
            "directSessionReady" to false,
            "udpPacketsIn" to 0L,
            "tunPacketsIn" to 0L,
            "wgRxBytes" to 0L,
            "timeSinceLastHandshakeSecs" to -1L,
        )

        private val connectingPayload: Map<String, Any?> = mapOf(
            "status" to "connecting",
            "connectionMode" to "direct",
            "directSessionReady" to false,
            "udpPacketsIn" to 0L,
            "tunPacketsIn" to 0L,
            "wgRxBytes" to 0L,
            "timeSinceLastHandshakeSecs" to -1L,
        )

        fun prepareStart(): Pair<CountDownLatch, Int> {
            synchronized(startMutex) {
                startGeneration += 1
                startError = null
                lastStatusPayload = connectingPayload
                val latch = CountDownLatch(1)
                startLatch = latch
                return latch to startGeneration
            }
        }

        fun completeStart(generation: Int, error: String?) {
            synchronized(startMutex) {
                if (generation != startGeneration) return
                startError = error
                startLatch?.countDown()
            }
        }

        fun currentStatusPayload(): Map<String, Any?> {
            return instance?.getStatusPayload() ?: lastStatusPayload ?: disconnectedPayload
        }

        fun rememberStatusPayload(payload: Map<String, Any?>) {
            lastStatusPayload = payload
        }
    }

    private var tunFd: ParcelFileDescriptor? = null
    private var tunOutput: FileOutputStream? = null
    private val tunnelHandle = AtomicLong(0)
    private var udpSocket: DatagramSocket? = null
    private val destLock = Any()
    @Volatile private var peerAddress: InetSocketAddress? = null
    private val candidateAddresses = ArrayList<InetSocketAddress>()
    private var cachedInitiation: ByteArray? = null
    private var cachedInitiationAtMs: Long = 0L
    private var lastProbeSentAtMs: Long = 0L
    private val isActive = AtomicBoolean(false)
    private var activeConfig: JSONObject? = null
    @Volatile private var lastError: String? = null
    @Volatile private var startedAtElapsedMs: Long = 0L
    @Volatile private var announcedConnected = false

    private val netcheckLock = Any()
    private var netcheckPrimaryDest: InetSocketAddress? = null
    private var netcheckAltDest: InetSocketAddress? = null
    private var netcheckPrimaryNonce: String? = null
    private var netcheckAltNonce: String? = null
    private var netcheckPrimaryResult: Pair<String, Int>? = null
    private var netcheckAltResult: Pair<String, Int>? = null
    private var netcheckRetriesRemaining: Int = 0
    private var lastNetcheckSentAtMs: Long = 0L
    @Volatile private var observedCandidates: JSONArray? = null
    @Volatile private var natMappingBehavior: String? = null
    @Volatile private var portDelta: Int? = null

    val tunPacketsOut = AtomicLong(0)
    val tunPacketsIn = AtomicLong(0)
    val udpPacketsOut = AtomicLong(0)
    val udpPacketsIn = AtomicLong(0)

    private var tunReadThread: Thread? = null
    private var udpReadThread: Thread? = null
    private val scheduler = Executors.newSingleThreadScheduledExecutor()
    private var timerFuture: ScheduledFuture<*>? = null
    private val wgLock = Any()

    override fun onCreate() {
        super.onCreate()
        instance = this
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val generation = intent?.getIntExtra("startGeneration", -1) ?: -1
        val configJson = intent?.getStringExtra("config")
        if (configJson == null) {
            completeStart(generation, "Missing VPN config")
            stopSelf()
            return START_NOT_STICKY
        }

        startForeground(NOTIFICATION_ID, createNotification("Connecting..."))

        scheduler.execute {
            try {
                startTunnel(JSONObject(configJson))
                completeStart(generation, null)
            } catch (t: Throwable) {
                recordFatalError("Failed to start tunnel", t)
                completeStart(generation, t.message ?: "Failed to start tunnel")
            }
        }

        return START_NOT_STICKY
    }

    private fun startTunnel(config: JSONObject) {
        if (isActive.get()) stopTunnel()
        lastError = null

        val privateKey = config.getString("privateKey")
        val peerPublicKey = config.getString("peerPublicKey")
        val serverAddr = config.getString("serverAddr")
        val serverPort = config.getInt("serverPort")
        val clientIp = config.optString("clientIp", "10.13.37.2")
        val subnet = config.optString("subnet", "10.13.37.0/24")
        val mtu = config.optInt("mtu", 1280)

        activeConfig = config
        tunPacketsOut.set(0)
        tunPacketsIn.set(0)
        udpPacketsOut.set(0)
        udpPacketsIn.set(0)
        announcedConnected = false
        clearNetcheckState()
        synchronized(destLock) {
            candidateAddresses.clear()
            peerAddress = null
            cachedInitiation = null
            cachedInitiationAtMs = 0L
            lastProbeSentAtMs = 0L
        }

        // 1. Create WG tunnel handle
        val wgConfig = JSONObject().apply {
            put("private_key", privateKey)
            put("peer_public_key", peerPublicKey)
            if (config.has("presharedKey")) put("preshared_key", config.getString("presharedKey"))
            if (config.has("keepaliveSecs")) put("keepalive_secs", config.getInt("keepaliveSecs"))
        }
        val handle = TunnelJni.bhWgTunnelNew(wgConfig.toString())
        if (handle == 0L) {
            throw RuntimeException("Failed to create WG tunnel")
        }
        tunnelHandle.set(handle)
        Log.i(TAG, "WG tunnel created")

        val localPort = config.optInt("localPort", 0)
        val socket = DatagramSocket(null)
        socket.reuseAddress = true
        socket.bind(InetSocketAddress(localPort))
        // protect() before establish() so WG UDP is not routed into the TUN.
        if (!protect(socket)) {
            socket.close()
            throw RuntimeException("Failed to protect VPN UDP socket")
        }
        udpSocket = socket
        configureNetcheckDests(config)
        val parsedCandidates = parseDirectCandidates(config, serverAddr, serverPort)
        synchronized(destLock) {
            candidateAddresses.clear()
            candidateAddresses.addAll(parsedCandidates)
            peerAddress = candidateAddresses.firstOrNull() ?: InetSocketAddress(serverAddr, serverPort)
        }
        Log.i(TAG, "UDP bound localPort=${socket.localPort} candidates=${parsedCandidates.size}")

        // 3. Create TUN interface
        val prefixLen = subnet.substringAfter("/", "24").toInt()
        val builder = Builder()
            .setSession("Blackhole VPN")
            .setMtu(mtu)
            .addAddress(clientIp, prefixLen)

        val subnetAddr = subnet.substringBefore("/")
        builder.addRoute(subnetAddr, prefixLen)

        val routes = config.optJSONArray("internalRoutes")
        if (routes != null) {
            for (i in 0 until routes.length()) {
                val route = routes.getString(i)
                val addr = route.substringBefore("/")
                val prefix = route.substringAfter("/", "32").toInt()
                builder.addRoute(addr, prefix)
            }
        }

        val dns = config.optJSONArray("dns")
        if (dns != null) {
            for (i in 0 until dns.length()) {
                builder.addDnsServer(dns.getString(i))
            }
        }

        val fd = builder.establish() ?: throw RuntimeException("VPN TUN interface missing")
        tunFd = fd
        tunOutput = FileOutputStream(fd.fileDescriptor)
        Log.i(TAG, "TUN interface created")

        isActive.set(true)
        startedAtElapsedMs = SystemClock.elapsedRealtime()

        startUdpReadThread()
        startTunReadThread()
        sendNetcheckProbes()
        startTimerLoop()
        sendHandshakeToAllCandidates()

        updateNotification("Connecting...")
        statusListener?.invoke()
    }

    fun setActiveCandidate(addr: String, port: Int): Boolean {
        if (tunnelHandle.get() == 0L) {
            return false
        }
        if (currentWireGuardStats().handshakeAgeSecs >= 0) {
            return true
        }
        scheduler.execute {
            if (!isActive.get() || tunnelHandle.get() == 0L) return@execute
            if (currentWireGuardStats().handshakeAgeSecs >= 0) return@execute
            val dest = try {
                InetSocketAddress(addr, port)
            } catch (e: Exception) {
                Log.w(TAG, "Ignoring unresolvable active candidate $addr:$port", e)
                return@execute
            }
            synchronized(destLock) {
                peerAddress = dest
                addUniqueCandidateLocked(dest)
            }
            Log.i(TAG, "Active candidate set to $addr:$port")
            sendHandshakeToAllCandidates()
            statusListener?.invoke()
        }
        return true
    }

    fun failTunnel(message: String) {
        lastError = message
        stopTunnel(clearError = false)
        stopSelf()
    }

    private fun startTunReadThread() {
        val fd = tunFd ?: return
        tunReadThread = Thread({
            val input = FileInputStream(fd.fileDescriptor)
            val buf = ByteArray(2048)
            while (isActive.get()) {
                try {
                    val n = input.read(buf)
                    if (n <= 0) continue
                    tunPacketsOut.incrementAndGet()

                    val handle = tunnelHandle.get()
                    if (handle == 0L) continue

                    val enc = ByteArray(n + 80)
                    val encLen = intArrayOf(enc.size)
                    val r = synchronized(wgLock) {
                        TunnelJni.bhWgEncapsulate(handle, buf, n, enc, encLen)
                    }
                    if (r == TunnelJni.WG_WRITE_TO_NET && encLen[0] > 0) {
                        sendUdp(enc, encLen[0])
                    }
                } catch (e: Exception) {
                    if (!isActive.get()) break
                    Log.e(TAG, "TUN read error", e)
                }
            }
        }, "BlackholeVPN.tunRead").also { it.start() }
    }

    private fun startUdpReadThread() {
        val socket = udpSocket ?: return
        udpReadThread = Thread({
            val buf = ByteArray(2048)
            val packet = DatagramPacket(buf, buf.size)
            while (isActive.get()) {
                try {
                    packet.length = buf.size
                    socket.receive(packet)
                    val n = packet.length
                    if (n <= 0) continue
                    if (maybeHandleNetcheck(buf, n)) continue
                    val src = packet.socketAddress as? InetSocketAddress
                    udpPacketsIn.incrementAndGet()
                    handleIncomingUdp(buf, n, src)
                } catch (e: Exception) {
                    if (!isActive.get()) break
                    Log.e(TAG, "UDP read error", e)
                }
            }
        }, "BlackholeVPN.udpRead").also { it.start() }
    }

    private fun handleIncomingUdp(data: ByteArray, len: Int, src: InetSocketAddress?) {
        val handle = tunnelHandle.get()
        if (handle == 0L) return

        val dst = ByteArray(len + 80)
        val dstLen = intArrayOf(dst.size)

        val r = synchronized(wgLock) {
            TunnelJni.bhWgDecapsulate(handle, data, len, dst, dstLen)
        }

        if ((r == TunnelJni.WG_WRITE_TO_TUN || r == TunnelJni.WG_WRITE_TO_NET) && src != null) {
            roamPeerEndpointIfNeeded(src)
        }

        when (r) {
            TunnelJni.WG_WRITE_TO_TUN -> {
                if (dstLen[0] > 0) {
                    tunPacketsIn.incrementAndGet()
                    writeToTun(dst, dstLen[0])
                }
            }
            TunnelJni.WG_WRITE_TO_NET -> {
                if (dstLen[0] > 0) sendUdp(dst, dstLen[0])
                drainTunnel()
            }
        }
        statusListener?.invoke()
    }

    private fun roamPeerEndpointIfNeeded(src: InetSocketAddress) {
        val changed = synchronized(destLock) {
            val prev = peerAddress
            val same = prev != null &&
                prev.port == src.port &&
                prev.address?.hostAddress == src.address?.hostAddress
            if (!same) {
                peerAddress = src
                addUniqueCandidateLocked(src)
            }
            cachedInitiation = null
            cachedInitiationAtMs = 0L
            !same
        }
        if (changed) {
            Log.i(TAG, "WireGuard peer endpoint roamed to ${src.address?.hostAddress ?: src.hostString}:${src.port}")
        }
    }

    private fun drainTunnel() {
        while (true) {
            val handle = tunnelHandle.get()
            if (handle == 0L) return

            val dst = ByteArray(2048)
            val dstLen = intArrayOf(dst.size)
            val r = synchronized(wgLock) {
                TunnelJni.bhWgDecapsulate(handle, null, 0, dst, dstLen)
            }
            when (r) {
                TunnelJni.WG_WRITE_TO_TUN -> {
                    if (dstLen[0] > 0) {
                        tunPacketsIn.incrementAndGet()
                        writeToTun(dst, dstLen[0])
                    }
                }
                TunnelJni.WG_WRITE_TO_NET -> {
                    if (dstLen[0] > 0) sendUdp(dst, dstLen[0])
                }
                else -> return
            }
        }
    }

    private fun writeToTun(data: ByteArray, len: Int) {
        try {
            tunOutput?.write(data, 0, len)
        } catch (e: Exception) {
            Log.e(TAG, "TUN write error", e)
        }
    }

    private fun parseDirectCandidates(
        config: JSONObject,
        serverAddr: String,
        serverPort: Int,
    ): List<InetSocketAddress> {
        val out = ArrayList<InetSocketAddress>()
        fun addUnique(host: String, port: Int) {
            if (host.isEmpty() || port <= 0) return
            try {
                val dest = InetSocketAddress(host, port)
                val hostKey = dest.address?.hostAddress ?: dest.hostString
                if (out.none { (it.address?.hostAddress ?: it.hostString) == hostKey && it.port == dest.port }) {
                    out.add(dest)
                }
            } catch (e: Exception) {
                Log.w(TAG, "Ignoring unresolvable candidate $host:$port", e)
            }
        }

        val raw = config.optJSONArray("directCandidates")
        if (raw != null) {
            for (i in 0 until raw.length()) {
                val obj = raw.optJSONObject(i) ?: continue
                val host = obj.optString("addr").ifEmpty { obj.optString("host") }.trim()
                val port = obj.optInt("port", 0)
                addUnique(host, port)
            }
        }
        addUnique(serverAddr.trim(), serverPort)
        return out
    }

    private fun addUniqueCandidateLocked(dest: InetSocketAddress) {
        val hostKey = dest.address?.hostAddress ?: dest.hostString
        if (candidateAddresses.none { (it.address?.hostAddress ?: it.hostString) == hostKey && it.port == dest.port }) {
            candidateAddresses.add(dest)
        }
    }

    private fun sendUdpTo(data: ByteArray, len: Int, dest: InetSocketAddress) {
        val socket = udpSocket ?: return
        udpPacketsOut.incrementAndGet()
        try {
            socket.send(DatagramPacket(data, len, dest))
        } catch (e: Exception) {
            Log.e(TAG, "UDP send error to ${dest.hostString}:${dest.port}", e)
        }
    }

    private fun sendUdp(data: ByteArray, len: Int) {
        val dest = synchronized(destLock) { peerAddress } ?: return
        sendUdpTo(data, len, dest)
    }

    private fun obtainCachedHandshakeInitiation(): ByteArray? {
        val now = SystemClock.elapsedRealtime()
        synchronized(destLock) {
            val cached = cachedInitiation
            if (cached != null && now - cachedInitiationAtMs < HANDSHAKE_REGEN_MS) {
                return cached
            }
        }
        val handle = tunnelHandle.get()
        if (handle == 0L) return null
        val dst = ByteArray(2048)
        val dstLen = intArrayOf(dst.size)
        val r = synchronized(wgLock) {
            TunnelJni.bhWgForceHandshake(handle, dst, dstLen)
        }
        if (r != TunnelJni.WG_WRITE_TO_NET || dstLen[0] <= 0) {
            return null
        }
        val packet = dst.copyOf(dstLen[0])
        synchronized(destLock) {
            cachedInitiation = packet
            cachedInitiationAtMs = now
        }
        return packet
    }

    private fun sendHandshakeToAllCandidates() {
        val packet = obtainCachedHandshakeInitiation() ?: return
        val targets = synchronized(destLock) {
            val list = ArrayList<InetSocketAddress>(candidateAddresses)
            val currentPeer = peerAddress
            if (currentPeer != null) {
                val hostKey = currentPeer.address?.hostAddress ?: currentPeer.hostString
                if (list.none { (it.address?.hostAddress ?: it.hostString) == hostKey && it.port == currentPeer.port }) {
                    list.add(currentPeer)
                }
            }
            lastProbeSentAtMs = SystemClock.elapsedRealtime()
            list
        }
        for (target in targets) {
            sendUdpTo(packet, packet.size, target)
        }
    }

    private fun clearNetcheckState() {
        synchronized(netcheckLock) {
            netcheckPrimaryDest = null
            netcheckAltDest = null
            netcheckPrimaryNonce = null
            netcheckAltNonce = null
            netcheckPrimaryResult = null
            netcheckAltResult = null
            netcheckRetriesRemaining = 0
            lastNetcheckSentAtMs = 0L
        }
        observedCandidates = null
        natMappingBehavior = null
        portDelta = null
    }

    private fun configureNetcheckDests(config: JSONObject) {
        val host = config.optString("netcheckHost").trim()
        val port = config.optInt("netcheckPort", 0)
        if (host.isEmpty() || port <= 0) return
        val primary = try {
            InetSocketAddress(host, port)
        } catch (e: Exception) {
            Log.w(TAG, "UDP netcheck resolve failed", e)
            return
        }
        val altPort = config.optInt("netcheckAltPort", 0)
        val alt = if (altPort > 0 && altPort != port) {
            try {
                InetSocketAddress(host, altPort)
            } catch (_: Exception) {
                null
            }
        } else {
            null
        }
        synchronized(netcheckLock) {
            netcheckPrimaryDest = primary
            netcheckAltDest = alt
            netcheckRetriesRemaining = 3
        }
    }

    private data class NetcheckSendPlan(
        val primaryDest: InetSocketAddress,
        val altDest: InetSocketAddress?,
        val primaryNonce: String,
        val altNonce: String?,
    )

    private fun sendNetcheckProbes() {
        val plan = synchronized(netcheckLock) {
            val p = netcheckPrimaryDest ?: return
            val a = netcheckAltDest
            val pn = netcheckPrimaryNonce ?: "nc-p-${UUID.randomUUID()}"
            val an = if (a != null) (netcheckAltNonce ?: "nc-a-${UUID.randomUUID()}") else null
            netcheckPrimaryNonce = pn
            netcheckAltNonce = an
            lastNetcheckSentAtMs = SystemClock.elapsedRealtime()
            if (netcheckRetriesRemaining > 0) {
                netcheckRetriesRemaining -= 1
            }
            NetcheckSendPlan(p, a, pn, an)
        }
        sendNetcheckDatagram(plan.primaryNonce, plan.primaryDest)
        if (plan.altDest != null && plan.altNonce != null) {
            sendNetcheckDatagram(plan.altNonce, plan.altDest)
        }
    }

    private fun sendNetcheckDatagram(nonce: String, dest: InetSocketAddress) {
        val payload = """{"type":"netcheck","nonce":"$nonce"}""".toByteArray(Charsets.UTF_8)
        sendUdpTo(payload, payload.size, dest)
    }

    private fun maybeHandleNetcheck(data: ByteArray, len: Int): Boolean {
        val text = try {
            String(data, 0, len, Charsets.UTF_8)
        } catch (_: Exception) {
            return false
        }
        if (!text.contains("observedAddr")) return false
        return try {
            val obj = JSONObject(text)
            val respNonce = obj.optString("nonce")
            val addr = obj.optString("observedAddr").trim()
            val port = obj.optInt("observedPort", 0)
            if (respNonce.isEmpty() || addr.isEmpty() || port <= 0) return false

            var matched = false
            synchronized(netcheckLock) {
                when (respNonce) {
                    netcheckPrimaryNonce -> {
                        netcheckPrimaryResult = addr to port
                        matched = true
                    }
                    netcheckAltNonce -> {
                        netcheckAltResult = addr to port
                        matched = true
                    }
                }
                if (!matched) return false

                val primary = netcheckPrimaryResult
                val alt = netcheckAltResult
                val best = primary ?: alt
                if (best != null) {
                    observedCandidates = JSONArray().put(
                        JSONObject().apply {
                            put("addr", best.first)
                            put("port", best.second)
                            put("scope", "public_observed")
                            put("priority", 180)
                            put("source", "wormhole_netcheck")
                        },
                    )
                }
                if (primary != null && alt != null) {
                    if (primary.first != alt.first) {
                        natMappingBehavior = "endpoint_variant"
                        portDelta = null
                    } else if (primary.second != alt.second) {
                        natMappingBehavior = "port_variant"
                        portDelta = alt.second - primary.second
                    } else {
                        natMappingBehavior = "stable"
                        portDelta = 0
                    }
                    netcheckRetriesRemaining = 0
                }
            }
            statusListener?.invoke()
            true
        } catch (_: Exception) {
            false
        }
    }

    private fun startTimerLoop() {
        timerFuture = scheduler.scheduleAtFixedRate({
            if (!isActive.get()) return@scheduleAtFixedRate
            try {
                val handle = tunnelHandle.get()
                if (handle == 0L) return@scheduleAtFixedRate
                val dst = ByteArray(2048)
                val dstLen = intArrayOf(dst.size)
                val r = synchronized(wgLock) {
                    TunnelJni.bhWgUpdateTimers(handle, dst, dstLen)
                }
                if (r == TunnelJni.WG_WRITE_TO_NET && dstLen[0] > 0) {
                    sendUdp(dst, dstLen[0])
                }
                val stats = currentWireGuardStats()
                if (stats.handshakeAgeSecs >= 0 && !announcedConnected) {
                    announcedConnected = true
                    updateNotification("Connected")
                    statusListener?.invoke()
                } else if (stats.handshakeAgeSecs < 0) {
                    val now = SystemClock.elapsedRealtime()
                    val shouldRetryNetcheck = synchronized(netcheckLock) {
                        netcheckRetriesRemaining > 0 &&
                            netcheckPrimaryResult == null &&
                            now - lastNetcheckSentAtMs >= NETCHECK_RETRY_INTERVAL_MS
                    }
                    if (shouldRetryNetcheck) {
                        sendNetcheckProbes()
                    }
                    val shouldProbe = synchronized(destLock) {
                        now - lastProbeSentAtMs >= PROBE_INTERVAL_MS
                    }
                    if (shouldProbe) {
                        sendHandshakeToAllCandidates()
                    }
                    if (now - startedAtElapsedMs >= HANDSHAKE_TOTAL_BUDGET_MS) {
                        recordFatalError(
                            "WireGuard handshake timed out",
                            RuntimeException("WireGuard handshake timed out"),
                        )
                    }
                }
            } catch (t: Throwable) {
                recordFatalError("VPN timer loop failed", t)
            }
        }, 250, 250, TimeUnit.MILLISECONDS)
    }

    fun stopTunnel(clearError: Boolean = false) {
        isActive.set(false)
        timerFuture?.cancel(false)
        timerFuture = null

        tunReadThread?.interrupt()
        tunReadThread = null
        udpReadThread?.interrupt()
        udpReadThread = null

        udpSocket?.close()
        udpSocket = null
        synchronized(destLock) {
            peerAddress = null
            candidateAddresses.clear()
            cachedInitiation = null
            cachedInitiationAtMs = 0L
            lastProbeSentAtMs = 0L
        }
        clearNetcheckState()
        tunOutput = null
        tunFd?.close()
        tunFd = null

        val handle = tunnelHandle.getAndSet(0)
        if (handle != 0L) {
            synchronized(wgLock) {
                TunnelJni.bhWgTunnelFree(handle)
            }
        }
        if (clearError) {
            lastError = null
        }

        statusListener?.invoke()
    }

    fun getStatusPayload(): Map<String, Any?> {
        val result = mutableMapOf<String, Any?>()
        val handle = tunnelHandle.get()
        val stats = currentWireGuardStats()
        val handshakeReady = stats.handshakeAgeSecs >= 0
        if (lastError != null && handle == 0L) {
            result["status"] = "error"
            result["connectionMode"] = "direct"
        } else if (isActive.get() && handshakeReady) {
            result["status"] = "connected"
            result["connectionMode"] = "direct"
        } else if (handle != 0L || isActive.get()) {
            result["status"] = "connecting"
            result["connectionMode"] = "direct"
        } else {
            result["status"] = "disconnected"
            result["connectionMode"] = "unknown"
        }
        result["timestamp"] = currentTimestamp()
        result["clientIp"] = activeConfig?.optString("clientIp")
        result["serverIp"] = activeConfig?.optString("serverIp")
        result["lanPort"] = activeConfig?.optInt("lanPort", 9527)
        result["tunPacketsOut"] = tunPacketsOut.get()
        result["tunPacketsIn"] = tunPacketsIn.get()
        result["udpPacketsOut"] = udpPacketsOut.get()
        result["udpPacketsIn"] = udpPacketsIn.get()
        result["wgTxBytes"] = stats.txBytes
        result["wgRxBytes"] = stats.rxBytes
        result["timeSinceLastHandshakeSecs"] = stats.handshakeAgeSecs
        result["directSessionReady"] = handshakeReady
        result["error"] = lastError
        observedCandidates?.let { result["observedCandidates"] = jsonArrayToList(it) }
        natMappingBehavior?.let { result["natMappingBehavior"] = it }
        portDelta?.let { result["portDelta"] = it }
        val dest = synchronized(destLock) { peerAddress }
        if (dest != null) {
            result["activeDirectCandidate"] = mapOf(
                "addr" to dest.hostString,
                "port" to dest.port,
            )
        }
        rememberStatusPayload(result)
        return result
    }

    private data class WireGuardStats(
        val handshakeAgeSecs: Long,
        val txBytes: Long,
        val rxBytes: Long,
    )

    private fun currentWireGuardStats(): WireGuardStats {
        val handle = tunnelHandle.get()
        if (handle == 0L) {
            return WireGuardStats(handshakeAgeSecs = -1, txBytes = 0, rxBytes = 0)
        }
        val stats = LongArray(5)
        return try {
            val ok = synchronized(wgLock) { TunnelJni.bhWgGetStats(handle, stats) == 1 }
            if (ok) {
                WireGuardStats(
                    handshakeAgeSecs = stats[0],
                    txBytes = stats[1],
                    rxBytes = stats[2],
                )
            } else {
                WireGuardStats(handshakeAgeSecs = -1, txBytes = 0, rxBytes = 0)
            }
        } catch (t: Throwable) {
            Log.e(TAG, "Failed to read WireGuard stats", t)
            WireGuardStats(handshakeAgeSecs = -1, txBytes = 0, rxBytes = 0)
        }
    }

    private fun jsonArrayToList(array: JSONArray): List<Map<String, Any?>> {
        val out = ArrayList<Map<String, Any?>>(array.length())
        for (i in 0 until array.length()) {
            val obj = array.optJSONObject(i) ?: continue
            val map = mutableMapOf<String, Any?>()
            obj.keys().forEach { key -> map[key] = obj.opt(key) }
            out.add(map)
        }
        return out
    }

    override fun onRevoke() {
        Log.i(TAG, "VPN permission revoked")
        stopTunnel(clearError = true)
        stopSelf()
    }

    override fun onDestroy() {
        stopTunnel(clearError = false)
        instance = null
        super.onDestroy()
    }

    private fun createNotification(text: String): Notification {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(CHANNEL_ID, "VPN Service", NotificationManager.IMPORTANCE_LOW)
            getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
            return Notification.Builder(this, CHANNEL_ID)
                .setContentTitle("Blackhole VPN")
                .setContentText(text)
                .setSmallIcon(R.drawable.ic_vpn_notification)
                .setOngoing(true)
                .build()
        }
        return Notification.Builder(this)
            .setContentTitle("Blackhole VPN")
            .setContentText(text)
            .setSmallIcon(R.drawable.ic_vpn_notification)
            .setOngoing(true)
            .build()
    }

    private fun updateNotification(text: String) {
        val nm = getSystemService(NotificationManager::class.java)
        nm.notify(NOTIFICATION_ID, createNotification(text))
    }

    private fun currentTimestamp(): String {
        val formatter = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
        formatter.timeZone = TimeZone.getTimeZone("UTC")
        return formatter.format(System.currentTimeMillis())
    }

    private fun recordFatalError(summary: String, error: Throwable) {
        Log.e(TAG, summary, error)
        lastError = error.message ?: summary
        stopTunnel(clearError = false)
        stopSelf()
    }
}
