package com.armacommander.client

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

class ArmaBootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        if (intent?.action == Intent.ACTION_BOOT_COMPLETED) {
            val cfg = ArmaNativeConfig.load(context)
            if (cfg.backgroundServiceEnabled && cfg.serverUrl.isNotBlank()) {
                try {
                    ArmaBackgroundService.startOrReload(context, reload = false)
                } catch (_: Throwable) {
                    // Android 15+ may restrict starting dataSync FGS from BOOT_COMPLETED; ignore gracefully
                }
            }
        }
    }
}
