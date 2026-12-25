package com.armacommander.client

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONObject

class MainActivity : TauriActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        ArmaNotificationHelper.ensureChannels(this)
    }

    override fun onResume() {
        super.onResume()
        ArmaAppState.isForeground.set(true)
        // Auto-recover background service if Android 15 stopped it on 6h dataSync timeout
        try {
            val cfg = ArmaNativeConfig.load(this)
            if (cfg.backgroundServiceEnabled && cfg.serverUrl.isNotBlank() && !ArmaAppState.isServiceRunning.get()) {
                ArmaBackgroundService.startOrReload(this, reload = false)
            }
        } catch (_: Throwable) {
        }
    }

    override fun onPause() {
        ArmaAppState.isForeground.set(false)
        super.onPause()
    }

    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        webView.addJavascriptInterface(ArmaAndroidBridge(this), "ArmaAndroidNative")
    }

    fun isNotificationPermissionGranted(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        } else {
            true
        }
    }

    fun requestNotificationPermissionNow() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            runOnUiThread {
                try {
                    requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1001)
                } catch (_: Throwable) {
                }
            }
        }
    }

    fun isIgnoringBatteryOptimizationsNow(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            try {
                val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
                pm.isIgnoringBatteryOptimizations(packageName)
            } catch (_: Throwable) {
                false
            }
        } else {
            true
        }
    }

    fun requestIgnoreBatteryOptimizationsNow() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            runOnUiThread {
                try {
                    val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                        data = Uri.parse("package:$packageName")
                    }
                    startActivity(intent)
                } catch (_: Throwable) {
                    try {
                        startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
                    } catch (_: Throwable) {
                    }
                }
            }
        }
    }

    fun openSystemNotificationSettingsNow() {
        runOnUiThread {
            try {
                val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                        putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
                    }
                } else {
                    Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                        data = Uri.parse("package:$packageName")
                    }
                }
                startActivity(intent)
            } catch (_: Throwable) {
            }
        }
    }
}

class ArmaAndroidBridge(private val activity: MainActivity) {

    @JavascriptInterface
    fun isAvailable(): Boolean = true

    @JavascriptInterface
    fun getStatusJson(): String {
        return try {
            JSONObject().apply {
                put("available", true)
                put("isServiceRunning", ArmaAppState.isServiceRunning.get())
                put("isSseConnected", ArmaAppState.isSseConnected.get())
                put("notificationsGranted", activity.isNotificationPermissionGranted())
                put("ignoringBatteryOptimizations", activity.isIgnoringBatteryOptimizationsNow())
                put("androidSdkInt", Build.VERSION.SDK_INT)
                put("lastEventSummary", ArmaAppState.lastEventSummary.get() ?: "")
            }.toString()
        } catch (_: Throwable) {
            """{"available":true}"""
        }
    }

    @JavascriptInterface
    fun updateConfig(configJson: String): Boolean {
        return try {
            val prev = ArmaNativeConfig.load(activity)
            ArmaNativeConfig.saveRaw(activity, configJson)
            val next = ArmaNativeConfig.load(activity)
            if (next.backgroundServiceEnabled && next.serverUrl.isNotBlank()) {
                val needReload = prev.serverUrl != next.serverUrl || prev.authToken != next.authToken
                ArmaBackgroundService.startOrReload(activity, reload = needReload)
            } else {
                ArmaBackgroundService.stop(activity)
            }
            true
        } catch (_: Throwable) {
            false
        }
    }

    @JavascriptInterface
    fun startBackgroundService(): Boolean {
        return try {
            ArmaBackgroundService.startOrReload(activity, reload = false)
            true
        } catch (_: Throwable) {
            false
        }
    }

    @JavascriptInterface
    fun stopBackgroundService(): Boolean {
        return try {
            ArmaBackgroundService.stop(activity)
            true
        } catch (_: Throwable) {
            false
        }
    }

    @JavascriptInterface
    fun requestNotificationPermission(): Boolean {
        activity.requestNotificationPermissionNow()
        return true
    }

    @JavascriptInterface
    fun requestIgnoreBatteryOptimizations(): Boolean {
        activity.requestIgnoreBatteryOptimizationsNow()
        return true
    }

    @JavascriptInterface
    fun openSystemNotificationSettings(): Boolean {
        activity.openSystemNotificationSettingsNow()
        return true
    }

    @JavascriptInterface
    fun vibrate(patternId: String, intensity: String): Boolean {
        ArmaNotificationHelper.vibrate(activity, patternId, intensity)
        return true
    }

    @JavascriptInterface
    fun showNotification(
        eventKey: String,
        title: String,
        body: String,
        patternId: String,
        vibrateNow: Boolean,
        intensity: String,
        headsUp: Boolean
    ): Boolean {
        ArmaNotificationHelper.showEventNotification(
            context = activity,
            eventKey = eventKey,
            title = title,
            body = body,
            patternId = patternId,
            vibrateNow = vibrateNow,
            intensity = intensity,
            headsUp = headsUp
        )
        return true
    }
}
