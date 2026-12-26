package com.armacommander.client

import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.security.SecureRandom
import java.security.cert.X509Certificate
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager
import kotlin.concurrent.thread

class ArmaBackgroundService : Service() {

    private val running = AtomicBoolean(false)
    private val recentAlertTimestamps = ConcurrentHashMap<String, Long>()
    @Volatile
    private var activeConnection: HttpURLConnection? = null
    @Volatile
    private var workerThread: Thread? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        ArmaNotificationHelper.ensureChannels(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action ?: ACTION_START
        if (action == ACTION_STOP) {
            stopMonitoring()
            stopSelf()
            return START_NOT_STICKY
        }

        val cfg = ArmaNativeConfig.load(this)
        if (!cfg.backgroundServiceEnabled || cfg.serverUrl.isBlank()) {
            stopMonitoring()
            stopSelf()
            return START_NOT_STICKY
        }

        startInForeground("Подключение к серверу...")
        ArmaAppState.isServiceRunning.set(true)

        if (action == ACTION_RELOAD) {
            try {
                activeConnection?.disconnect()
            } catch (_: Throwable) {
            }
        }

        if (running.compareAndSet(false, true)) {
            workerThread = thread(start = true, isDaemon = true, name = "ArmaSseBgThread") {
                runSseLoop()
            }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        stopMonitoring()
        super.onDestroy()
    }

    // Android 14/15+ foreground service timeout hook (1-arg signature compiles on compileSdk 34 & 35+)
    override fun onTimeout(startId: Int) {
        stopMonitoring()
        stopSelf()
    }

    private fun startInForeground(status: String) {
        val notif = ArmaNotificationHelper.buildServiceNotification(this, status)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                    ArmaNotificationHelper.SERVICE_NOTIFICATION_ID,
                    notif,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
                )
            } else {
                startForeground(ArmaNotificationHelper.SERVICE_NOTIFICATION_ID, notif)
            }
        } catch (_: Throwable) {
            try {
                startForeground(ArmaNotificationHelper.SERVICE_NOTIFICATION_ID, notif)
            } catch (_: Throwable) {
            }
        }
    }

    private fun updateForegroundStatus(status: String) {
        try {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val notif = ArmaNotificationHelper.buildServiceNotification(this, status)
            nm.notify(ArmaNotificationHelper.SERVICE_NOTIFICATION_ID, notif)
        } catch (_: Throwable) {
        }
    }

    private fun stopMonitoring() {
        running.set(false)
        ArmaAppState.isServiceRunning.set(false)
        ArmaAppState.isSseConnected.set(false)
        try {
            activeConnection?.disconnect()
        } catch (_: Throwable) {
        }
        activeConnection = null
        try {
            workerThread?.interrupt()
        } catch (_: Throwable) {
        }
        workerThread = null
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE)
            } else {
                @Suppress("DEPRECATION")
                stopForeground(true)
            }
        } catch (_: Throwable) {
        }
    }

    private fun configureTrustSelfSignedIfHttps(conn: HttpURLConnection) {
        if (conn !is HttpsURLConnection) return
        try {
            val trustAll = arrayOf<TrustManager>(object : X509TrustManager {
                override fun checkClientTrusted(chain: Array<X509Certificate>?, authType: String?) {}
                override fun checkServerTrusted(chain: Array<X509Certificate>?, authType: String?) {}
                override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
            })
            val sc = SSLContext.getInstance("TLS")
            sc.init(null, trustAll, SecureRandom())
            conn.sslSocketFactory = sc.socketFactory
            conn.hostnameVerifier = HostnameVerifier { _, _ -> true }
        } catch (_: Throwable) {
        }
    }

    private fun runSseLoop() {
        var backoffMs = 3000L
        while (running.get()) {
            val cfg = ArmaNativeConfig.load(this)
            val baseUrl = cfg.serverUrl.trim().trimEnd('/')
            if (!cfg.backgroundServiceEnabled || baseUrl.isBlank() || baseUrl.contains("tauri.localhost", ignoreCase = true)) {
                ArmaAppState.isSseConnected.set(false)
                updateForegroundStatus("Ожидание адреса сервера...")
                try {
                    Thread.sleep(5000L)
                } catch (_: InterruptedException) {
                    if (!running.get()) break
                }
                continue
            }
            val tokenParam = if (cfg.authToken.isNotBlank()) {
                "?token=" + URLEncoder.encode(cfg.authToken, "UTF-8")
            } else {
                ""
            }
            val streamUrl = "$baseUrl/api/events/stream$tokenParam"
            var conn: HttpURLConnection? = null
            try {
                conn = (URL(streamUrl).openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    connectTimeout = 12_000
                    readTimeout = 65_000
                    setRequestProperty("Accept", "text/event-stream")
                    setRequestProperty("Cache-Control", "no-cache")
                    setRequestProperty("Connection", "keep-alive")
                    if (cfg.authToken.isNotBlank()) {
                        setRequestProperty("Authorization", "Bearer ${cfg.authToken}")
                        setRequestProperty("X-Admin-Token", cfg.authToken)
                    }
                    useCaches = false
                }
                configureTrustSelfSignedIfHttps(conn)
                activeConnection = conn

                val code = conn.responseCode
                if (code in 200..299) {
                    backoffMs = 3000L
                    ArmaAppState.isSseConnected.set(true)
                    ArmaAppState.lastEventSummary.set("Подключено к $baseUrl")
                    updateForegroundStatus("Онлайн • Мониторинг активен в фоне")
                    BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { reader ->
                        val dataBuf = StringBuilder()
                        while (running.get()) {
                            val line = reader.readLine() ?: break
                            if (line.isEmpty()) {
                                if (dataBuf.isNotEmpty()) {
                                    val payloadStr = dataBuf.toString().trim()
                                    dataBuf.setLength(0)
                                    handleIncomingSseEvent(payloadStr)
                                }
                            } else if (line.startsWith("data:")) {
                                dataBuf.append(line.removePrefix("data:").trim()).append('\n')
                            }
                        }
                    }
                } else {
                    ArmaAppState.isSseConnected.set(false)
                    val msg = if (code == 401 || code == 403) {
                        "Нужен повторный вход (HTTP $code)"
                    } else {
                        "Ожидание сервера (HTTP $code)..."
                    }
                    ArmaAppState.lastEventSummary.set(msg)
                    updateForegroundStatus(msg)
                }
            } catch (err: Throwable) {
                ArmaAppState.isSseConnected.set(false)
                if (running.get()) {
                    val reason = (err.message ?: err.javaClass.simpleName ?: "сеть").take(48)
                    ArmaAppState.lastEventSummary.set("Ошибка: $reason")
                    updateForegroundStatus("Переподключение... ($reason)")
                }
            } finally {
                try {
                    conn?.disconnect()
                } catch (_: Throwable) {
                }
                activeConnection = null
            }

            if (!running.get()) break
            try {
                Thread.sleep(backoffMs)
            } catch (_: InterruptedException) {
                if (!running.get()) break
            }
            backoffMs = (backoffMs + 2500L).coerceAtMost(15_000L)
        }
        ArmaAppState.isSseConnected.set(false)
        ArmaAppState.isServiceRunning.set(false)
    }

    private fun handleIncomingSseEvent(rawJson: String) {
        if (rawJson.isBlank()) return
        val cfg = ArmaNativeConfig.load(this)
        if (!cfg.masterEnabled) return

        val envelope = try {
            JSONObject(rawJson)
        } catch (_: Throwable) {
            return
        }

        val eventType = envelope.optString("eventType", envelope.optString("type", "")).trim()
        val data = envelope.optJSONObject("data") ?: JSONObject()
        val meta = envelope.optJSONObject("meta") ?: JSONObject()

        val actorAdmin = meta.optString("admin", "").trim()
        val selfNick = cfg.adminNickname.trim()
        val isSelfAction = selfNick.isNotEmpty() && actorAdmin.equals(selfNick, ignoreCase = true)

        var mappedKey: String? = null
        var title = ""
        var body = ""
        var isCritical = false

        when (eventType) {
            "player:report" -> {
                mappedKey = "playerReport"
                isCritical = true
                val srv = data.optString("serverName", "Сервер")
                val sender = data.optString("senderName", "Игрок")
                val msg = data.optString("message", "")
                title = "🚨 Жалоба игрока • $srv"
                body = "$sender: $msg"
            }
            "server:status_changed" -> {
                mappedKey = "serverOffline"
                isCritical = true
                val srv = data.optString("serverName", "Сервер")
                val online = data.optBoolean("online", false)
                val details = data.optString("details", "")
                title = if (online) "🟢 Сервер восстановлен: $srv" else "🔴 Сервер ОФФЛАЙН: $srv"
                body = details.ifBlank { if (online) "Сервер снова доступен" else "Сервер перестал отвечать" }
            }
            "server:fps_watchdog" -> {
                mappedKey = "moderationAlert"
                isCritical = true
                val srv = data.optString("serverName", "Сервер")
                val fps = data.optInt("fps", 0)
                title = "⚠️ Просадка FPS • $srv"
                body = "Зафиксирован низкий FPS сервера: $fps FPS"
            }
            "moderation:audit_entry" -> {
                mappedKey = "moderationAlert"
                val srv = data.optString("serverName", data.optString("serverId", "Сервер"))
                val summary = data.optString("summary", "Сработала автоматическая BattlEye-модерация")
                title = "🛡️ BattlEye модерация • $srv"
                body = summary
            }
            "admin_chat:message" -> {
                val sender = data.optString("senderName", actorAdmin.ifBlank { "Админ" })
                if (cfg.onlyOtherAdmins && selfNick.isNotEmpty() && sender.equals(selfNick, ignoreCase = true)) {
                    return
                }
                mappedKey = "adminChatMessage"
                val ch = data.optString("channel", "admin_team")
                val msg = data.optString("message", "")
                title = if (ch == "admin_dm") "✉️ Личное сообщение (Админ)" else "💬 Чат администраторов"
                body = "$sender: $msg"
            }
            "chat:message" -> {
                val ch = data.optString("channel", "").lowercase()
                val sender = data.optString("senderName", "Игрок")
                val msg = data.optString("message", "")
                val srv = data.optString("serverName", "Сервер")
                if (ch == "admin_team" || ch == "admin_dm") {
                    if (cfg.onlyOtherAdmins && selfNick.isNotEmpty() && sender.equals(selfNick, ignoreCase = true)) {
                        return
                    }
                    mappedKey = "adminChatMessage"
                    title = if (ch == "admin_dm") "✉️ ЛС админу" else "💬 Чат администраторов"
                    body = "$sender: $msg"
                } else if (cfg.watchlistEnabled && ch != "system" && ch != "auto_dispatch") {
                    val msgLow = msg.lowercase()
                    val matched = cfg.watchlistKeywords.firstOrNull { kw ->
                        kw.isNotBlank() && msgLow.contains(kw.lowercase())
                    } ?: if (selfNick.length >= 3 && msgLow.contains(selfNick.lowercase())) selfNick else null
                    if (matched != null) {
                        mappedKey = "watchlistMatch"
                        isCritical = true
                        title = "👁 Watchlist («$matched») • $srv"
                        body = "$sender: $msg"
                    }
                }
            }
            "ban:mutation" -> {
                if (cfg.onlyOtherAdmins && isSelfAction) return
                val act = data.optString("action", "")
                val ban = data.optJSONObject("ban") ?: JSONObject()
                val pName = ban.optString("playerName", ban.optString("targetName", "Игрок"))
                val reason = ban.optString("reason", "")
                if (act == "save") {
                    mappedKey = "playerBanned"
                    title = "🔨 Выдан бан: $pName"
                    body = listOfNotNull(
                        actorAdmin.takeIf { it.isNotBlank() }?.let { "Админ: $it" },
                        reason.takeIf { it.isNotBlank() }?.let { "Причина: $it" }
                    ).joinToString(" • ").ifBlank { "Игрок заблокирован" }
                } else if (act == "unban") {
                    mappedKey = "playerUnbanned"
                    title = "✅ Снят бан: $pName"
                    body = if (actorAdmin.isNotBlank()) "Разбанил: $actorAdmin" else "Блокировка снята"
                }
            }
            "player:kick" -> {
                mappedKey = "playerKicked"
                val srv = data.optString("serverName", "Сервер")
                val pName = data.optString("playerName", "Игрок")
                title = "⚡ Кик игрока • $srv"
                body = "$pName отключён с сервера"
            }
            "comment:mutation" -> {
                if (cfg.onlyOtherAdmins && isSelfAction) return
                val act = data.optString("action", "")
                if (act == "save") {
                    mappedKey = "playerCommentAdded"
                    val comment = data.optJSONObject("comment") ?: JSONObject()
                    val pName = comment.optString("playerName", "Игрок")
                    val txt = comment.optString("text", comment.optString("content", ""))
                    title = "📝 Новая заметка: $pName"
                    body = if (actorAdmin.isNotBlank()) "$actorAdmin: $txt" else txt
                }
            }
            "player:connect" -> {
                mappedKey = "playerJoinLeave"
                val srv = data.optString("serverName", "Сервер")
                val pName = data.optString("playerName", "Игрок")
                title = "🟢 Вход игрока • $srv"
                body = "$pName подключился к серверу"
            }
            "player:disconnect" -> {
                mappedKey = "playerJoinLeave"
                val srv = data.optString("serverName", "Сервер")
                val pName = data.optString("playerName", "Игрок")
                title = "⚪ Выход игрока • $srv"
                body = "$pName покинул сервер"
            }
        }

        val eventKey = mappedKey ?: return
        val rule = cfg.ruleFor(eventKey)
        if (!rule.shade && !rule.vibrate) return

        // Quiet hours check
        if (cfg.isInQuietHoursNow() && !(cfg.quietAllowCritical && isCritical)) {
            return
        }

        val inForeground = ArmaAppState.isForeground.get()
        val shouldShowShade = cfg.shadeEnabled && rule.shade && (!cfg.shadeOnlyWhenBackground || !inForeground)
        val shouldVibrate = cfg.vibrationEnabled && rule.vibrate
        if (!shouldShowShade && !shouldVibrate) return

        // 5-second deduplication guard so reconnections or dual-broadcasts never double-alert
        val nowMs = System.currentTimeMillis()
        val dedupeKey = "$eventKey|$title|${body.take(80)}"
        val prevMs = recentAlertTimestamps[dedupeKey]
        if (prevMs != null && nowMs - prevMs < 5_000L) {
            return
        }
        recentAlertTimestamps[dedupeKey] = nowMs
        if (recentAlertTimestamps.size > 64) {
            val cutoff = nowMs - 30_000L
            recentAlertTimestamps.entries.removeIf { it.value < cutoff }
        }

        val pattern = rule.pattern.ifBlank { cfg.defaultVibrationPattern }
        ArmaAppState.lastEventSummary.set(title)

        // Acquire brief WakeLock so vibration & shade alert fire cleanly even in Doze
        var wl: PowerManager.WakeLock? = null
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            wl = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "ArmaCommander:AlertWake")
            wl.acquire(3_000L)
        } catch (_: Throwable) {
        }

        try {
            if (shouldShowShade) {
                ArmaNotificationHelper.showEventNotification(
                    context = this,
                    eventKey = eventKey,
                    title = title,
                    body = body,
                    patternId = pattern,
                    vibrateNow = shouldVibrate,
                    intensity = cfg.vibrationIntensity,
                    headsUp = cfg.shadeHeadsUp
                )
            } else if (shouldVibrate) {
                ArmaNotificationHelper.vibrate(this, pattern, cfg.vibrationIntensity)
            }
        } finally {
            try {
                if (wl != null && wl.isHeld) wl.release()
            } catch (_: Throwable) {
            }
        }
    }

    companion object {
        const val ACTION_START = "com.armacommander.client.BG_START"
        const val ACTION_RELOAD = "com.armacommander.client.BG_RELOAD"
        const val ACTION_STOP = "com.armacommander.client.BG_STOP"

        fun startOrReload(context: Context, reload: Boolean = false) {
            val cfg = ArmaNativeConfig.load(context)
            if (!cfg.backgroundServiceEnabled || cfg.serverUrl.isBlank()) {
                stop(context)
                return
            }
            val intent = Intent(context, ArmaBackgroundService::class.java).apply {
                action = if (reload) ACTION_RELOAD else ACTION_START
            }
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    context.startForegroundService(intent)
                } else {
                    context.startService(intent)
                }
            } catch (_: Throwable) {
            }
        }

        fun stop(context: Context) {
            try {
                val intent = Intent(context, ArmaBackgroundService::class.java).apply {
                    action = ACTION_STOP
                }
                context.startService(intent)
            } catch (_: Throwable) {
                try {
                    context.stopService(Intent(context, ArmaBackgroundService::class.java))
                } catch (_: Throwable) {
                }
            }
        }
    }
}
