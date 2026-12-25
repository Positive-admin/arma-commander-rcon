package com.armacommander.client

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.os.Build
import android.os.VibrationAttributes
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import java.util.concurrent.atomic.AtomicInteger

object ArmaNotificationHelper {
    const val CHANNEL_BG_SERVICE = "arma_bg_monitoring_v1"
    const val CHANNEL_ALERTS_HEADS_UP = "arma_alerts_headsup_v1"
    const val CHANNEL_ALERTS_SHADE = "arma_alerts_shade_v1"
    const val SERVICE_NOTIFICATION_ID = 41001

    private val nextAlertId = AtomicInteger(42000)

    fun ensureChannels(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        try {
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

            val bgChannel = NotificationChannel(
                CHANNEL_BG_SERVICE,
                "Фоновый мониторинг серверов",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Постоянное подключение к Управляющему Серверу Arma Commander в фоне"
                setShowBadge(false)
                enableVibration(false)
                setSound(null, null)
            }
            nm.createNotificationChannel(bgChannel)

            val soundUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
            val audioAttr = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()

            val headsUpChannel = NotificationChannel(
                CHANNEL_ALERTS_HEADS_UP,
                "Важные события (всплывающие)",
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = "Всплывающие уведомления в шторке Android о жалобах, банах, падении серверов и чате"
                enableLights(true)
                enableVibration(false) // Managed directly by custom vibration pattern engine
                setSound(soundUri, audioAttr)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            }
            nm.createNotificationChannel(headsUpChannel)

            val shadeChannel = NotificationChannel(
                CHANNEL_ALERTS_SHADE,
                "События в шторке (без баннера)",
                NotificationManager.IMPORTANCE_DEFAULT
            ).apply {
                description = "Тихие уведомления в шторке Android без всплывающего баннера поверх экрана"
                enableVibration(false)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            }
            nm.createNotificationChannel(shadeChannel)
        } catch (_: Throwable) {
        }
    }

    fun buildServiceNotification(context: Context, statusText: String): Notification {
        ensureChannels(context)
        val launchIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        } else {
            PendingIntent.FLAG_UPDATE_CURRENT
        }
        val pi = PendingIntent.getActivity(context, 100, launchIntent, flags)
        val iconRes = if (context.applicationInfo.icon != 0) {
            context.applicationInfo.icon
        } else {
            android.R.drawable.ic_dialog_info
        }

        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(context, CHANNEL_BG_SERVICE)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(context)
        }

        builder
            .setSmallIcon(iconRes)
            .setContentTitle("Arma Commander • Мониторинг 24/7")
            .setContentText(statusText)
            .setContentIntent(pi)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_SERVICE)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
        }

        return builder.build()
    }

    fun getPatternTimings(patternId: String): LongArray {
        return when (patternId) {
            "short" -> longArrayOf(0, 75)
            "double" -> longArrayOf(0, 95, 75, 95)
            "triple" -> longArrayOf(0, 85, 65, 85, 65, 115)
            "long" -> longArrayOf(0, 360)
            "tactical_pulse" -> longArrayOf(0, 65, 55, 65, 55, 190)
            "urgent_burst" -> longArrayOf(0, 170, 75, 170, 75, 270)
            "heartbeat" -> longArrayOf(0, 95, 90, 170, 210, 95, 90, 170)
            "sos" -> longArrayOf(0, 100, 70, 100, 70, 100, 140, 250, 80, 250, 80, 250)
            else -> longArrayOf(0, 95, 75, 95)
        }
    }

    fun vibrate(context: Context, patternId: String, intensity: String = "medium") {
        try {
            val vibrator: Vibrator? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val vm = context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager
                vm?.defaultVibrator
            } else {
                @Suppress("DEPRECATION")
                context.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
            }
            if (vibrator == null || !vibrator.hasVibrator()) return

            val baseTimings = getPatternTimings(patternId)
            val amp = when (intensity) {
                "light" -> 95
                "strong" -> 255
                else -> 185
            }
            val scale = when (intensity) {
                "light" -> 0.72
                "strong" -> 1.25
                else -> 1.0
            }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val effect = if (vibrator.hasAmplitudeControl()) {
                    val amps = IntArray(baseTimings.size) { idx -> if (idx % 2 == 1) amp else 0 }
                    VibrationEffect.createWaveform(baseTimings, amps, -1)
                } else {
                    val scaled = LongArray(baseTimings.size) { idx ->
                        if (idx % 2 == 1) (baseTimings[idx] * scale).toLong().coerceAtLeast(35L) else baseTimings[idx]
                    }
                    VibrationEffect.createWaveform(scaled, -1)
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    val attrs = VibrationAttributes.Builder()
                        .setUsage(VibrationAttributes.USAGE_NOTIFICATION)
                        .build()
                    vibrator.vibrate(effect, attrs)
                } else {
                    vibrator.vibrate(effect)
                }
            } else {
                val scaled = LongArray(baseTimings.size) { idx ->
                    if (idx % 2 == 1) (baseTimings[idx] * scale).toLong().coerceAtLeast(35L) else baseTimings[idx]
                }
                @Suppress("DEPRECATION")
                vibrator.vibrate(scaled, -1)
            }
        } catch (_: Throwable) {
        }
    }

    fun showEventNotification(
        context: Context,
        eventKey: String,
        title: String,
        body: String,
        patternId: String,
        vibrateNow: Boolean,
        intensity: String,
        headsUp: Boolean
    ) {
        try {
            ensureChannels(context)
            if (vibrateNow) {
                vibrate(context, patternId, intensity)
            }

            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val launchIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra("arma_event_key", eventKey)
            }
            val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            } else {
                PendingIntent.FLAG_UPDATE_CURRENT
            }
            val pi = PendingIntent.getActivity(context, nextAlertId.get() and 0x7FFF, launchIntent, flags)
            val iconRes = if (context.applicationInfo.icon != 0) {
                context.applicationInfo.icon
            } else {
                android.R.drawable.ic_dialog_info
            }

            val channelId = if (headsUp) CHANNEL_ALERTS_HEADS_UP else CHANNEL_ALERTS_SHADE
            val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                Notification.Builder(context, channelId)
            } else {
                @Suppress("DEPRECATION")
                Notification.Builder(context)
            }

            builder
                .setSmallIcon(iconRes)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(Notification.BigTextStyle().bigText(body))
                .setContentIntent(pi)
                .setAutoCancel(true)
                .setShowWhen(true)
                .setWhen(System.currentTimeMillis())
                .setCategory(Notification.CATEGORY_MESSAGE)

            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
                @Suppress("DEPRECATION")
                builder.setPriority(if (headsUp) Notification.PRIORITY_HIGH else Notification.PRIORITY_DEFAULT)
            }

            val notifId = nextAlertId.incrementAndGet()
            nm.notify(notifId, builder.build())
        } catch (_: Throwable) {
        }
    }
}
