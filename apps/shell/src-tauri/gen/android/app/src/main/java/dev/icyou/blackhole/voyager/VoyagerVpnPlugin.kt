package dev.icyou.blackhole.voyager

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.graphics.Color
import android.net.VpnService
import android.os.Build
import android.util.Base64
import androidx.activity.result.ActivityResult
import androidx.core.view.WindowCompat
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import org.json.JSONObject
import java.net.Inet4Address
import java.net.NetworkInterface
import java.util.concurrent.TimeUnit
import kotlin.random.Random

@TauriPlugin
class VoyagerVpnPlugin(private val activity: Activity) : Plugin(activity) {
    private var privateKey: String? = null
    private var pendingStart: Pair<Long, String>? = null

    @Command
    fun copyTerminalText(invoke: Invoke) {
        val text = JSONObject(invoke.getRawArgs()).getString("text")
        activity.runOnUiThread {
            val clipboard = activity.getSystemService(ClipboardManager::class.java)
                ?: return@runOnUiThread invoke.reject("Clipboard is unavailable")
            clipboard.setPrimaryClip(ClipData.newPlainText("Terminal", text))
            invoke.resolve()
        }
    }

    @Command
    fun systemAppearance(invoke: Invoke) {
        val dark = JSONObject(invoke.getRawArgs()).optBoolean("dark")
        activity.runOnUiThread {
            val window = activity.window
            WindowCompat.getInsetsController(window, window.decorView).apply {
                isAppearanceLightStatusBars = !dark
                isAppearanceLightNavigationBars = !dark
            }
            activity.findViewById<android.view.View>(android.R.id.content)
                .setBackgroundColor(Color.parseColor(if (dark) "#171717" else "#f3f3f3"))
            invoke.resolve()
        }
    }

    @Command
    fun prepare(invoke: Invoke) {
        try {
            val publicBytes = ByteArray(32)
            val privateBytes = ByteArray(32)
            TunnelJni.bhWgGenerateKeypair(publicBytes, privateBytes)
            privateKey = Base64.encodeToString(privateBytes, Base64.NO_WRAP)
            privateBytes.fill(0)
            val port = Random.nextInt(20000, 40000)
            val candidates = runCatching {
                NetworkInterface.getNetworkInterfaces().toList()
                    .filter { it.isUp && !it.isLoopback && !it.isVirtual && !it.name.startsWith("tun") }
                    .flatMap { it.inetAddresses.toList() }
                    .filterIsInstance<Inet4Address>()
                    .take(16)
                    .map { mapOf("addr" to it.hostAddress, "port" to port, "scope" to "lan", "priority" to 110, "source" to "interface") }
            }.getOrDefault(emptyList())
            invoke.resolveObject(mapOf(
                "publicKey" to Base64.encodeToString(publicBytes, Base64.NO_WRAP),
                "localPort" to port,
                "candidates" to candidates,
            ))
        } catch (_: UnsatisfiedLinkError) {
            invoke.reject("Unable to load Voyager’s WireGuard runtime")
        } catch (error: Exception) {
            invoke.reject(error.message ?: "Unable to prepare WireGuard")
        }
    }

    @Command
    fun start(invoke: Invoke) {
        val secret = privateKey ?: return invoke.reject("Prepare a WireGuard identity first")
        if (pendingStart != null) return invoke.reject("VPN permission is already pending")
        privateKey = null
        val config = JSONObject(invoke.getRawArgs()).put("privateKey", secret).toString()
        try {
            val permission = VpnService.prepare(activity)
            if (permission == null) {
                launchService(config, invoke)
            } else {
                pendingStart = invoke.id to config
                startActivityForResult(invoke, permission, "vpnPermission")
            }
        } catch (error: Exception) {
            pendingStart = null
            invoke.reject(error.message ?: "Unable to request VPN permission")
        }
    }

    @ActivityCallback
    fun vpnPermission(invoke: Invoke, permission: ActivityResult) {
        val pending = pendingStart
        if (pending?.first != invoke.id) return invoke.reject("VPN request cancelled")
        pendingStart = null
        if (permission.resultCode == Activity.RESULT_OK) launchService(pending.second, invoke)
        else invoke.reject("User denied VPN permission")
    }

    private fun launchService(config: String, invoke: Invoke) {
        val context = activity.applicationContext
        val (latch, generation) = BlackholeVpnService.prepareStart()
        val intent = Intent(context, BlackholeVpnService::class.java).apply {
            putExtra("config", config)
            putExtra("startGeneration", generation)
        }
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) context.startForegroundService(intent)
            else context.startService(intent)
        } catch (error: Exception) {
            val message = error.message ?: "Unable to launch VPN service"
            BlackholeVpnService.completeStart(generation, message)
            invoke.reject(message)
            return
        }
        Thread({
            if (!latch.await(20, TimeUnit.SECONDS)) invoke.reject("Timed out waiting for VPN service")
            else BlackholeVpnService.startError?.let { invoke.reject(it) } ?: invoke.resolve()
        }, "VoyagerVpn.start").start()
    }

    @Command
    fun status(invoke: Invoke) {
        invoke.resolveObject(BlackholeVpnService.currentStatusPayload())
    }

    @Command
    fun stop(invoke: Invoke) {
        pendingStart = null
        privateKey = null
        BlackholeVpnService.instance?.stopTunnel(clearError = true)
        activity.stopService(Intent(activity, BlackholeVpnService::class.java))
        invoke.resolve()
    }
}
