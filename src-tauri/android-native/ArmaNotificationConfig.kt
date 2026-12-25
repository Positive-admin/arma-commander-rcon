package com.armacommander.client

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.util.Calendar
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

object ArmaAppState {
    val isForeground = AtomicBoolean(false)
    val isServiceRunning = AtomicBoolean(false)
    val isSseConnected = AtomicBoolean(false)
    val lastEventSummary = AtomicReference("Ожидание событий...")
}

data class ArmaEventAlertRule(
    val shade: Boolean = false,
    val vibrate: Boolean = false,
    val pattern: String = "short"
)

data class ArmaNativeConfig(
    val serverUrl: String = "",
    val authToken: String = "",
    val adminNickname: String = "",
    val backgroundServiceEnabled: Boolean = true,
    val masterEnabled: Boolean = true,
    val shadeEnabled: Boolean = true,
    val shadeOnlyWhenBackground: Boolean = false,
    val shadeHeadsUp: Boolean = true,
    val vibrationEnabled: Boolean = true,
    val vibrationIntensity: String = "medium",
    val defaultVibrationPattern: String = "double",
    val onlyOtherAdmins: Boolean = true,
    val quietHoursEnabled: Boolean = false,
    val quietStart: String = "23:00",
    val quietEnd: String = "08:00",
    val quietAllowCritical: Boolean = true,
    val watchlistEnabled: Boolean = true,
    val watchlistKeywords: List<String> = listOf("админ", "читер", "тимкилл", "!report", "!admin"),
    val events: Map<String, ArmaEventAlertRule> = defaultEvents()
) {
    fun ruleFor(eventKey: String): ArmaEventAlertRule {
        return events[eventKey] ?: defaultEvents()[eventKey] ?: ArmaEventAlertRule()
    }

    fun isInQuietHoursNow(): Boolean {
        if (!quietHoursEnabled) return false
        val startMin = parseHhMm(quietStart) ?: return false
        val endMin = parseHhMm(quietEnd) ?: return false
        if (startMin == endMin) return false
        val cal = Calendar.getInstance()
        val nowMin = cal.get(Calendar.HOUR_OF_DAY) * 60 + cal.get(Calendar.MINUTE)
        return if (startMin < endMin) {
            nowMin in startMin until endMin
        } else {
            nowMin >= startMin || nowMin < endMin
        }
    }

    companion object {
        private const val PREFS_NAME = "arma_commander_native_bg_v1"
        private const val KEY_CONFIG_JSON = "config_json"

        private fun parseHhMm(s: String): Int? {
            val parts = s.trim().split(":")
            if (parts.size != 2) return null
            val h = parts[0].toIntOrNull() ?: return null
            val m = parts[1].toIntOrNull() ?: return null
            if (h !in 0..23 || m !in 0..59) return null
            return h * 60 + m
        }

        fun defaultEvents(): Map<String, ArmaEventAlertRule> = mapOf(
            "playerReport" to ArmaEventAlertRule(shade = true, vibrate = true, pattern = "urgent_burst"),
            "serverOffline" to ArmaEventAlertRule(shade = true, vibrate = true, pattern = "sos"),
            "watchlistMatch" to ArmaEventAlertRule(shade = true, vibrate = true, pattern = "double"),
            "adminChatMessage" to ArmaEventAlertRule(shade = true, vibrate = true, pattern = "tactical_pulse"),
            "playerBanned" to ArmaEventAlertRule(shade = true, vibrate = true, pattern = "triple"),
            "playerUnbanned" to ArmaEventAlertRule(shade = false, vibrate = false, pattern = "short"),
            "playerKicked" to ArmaEventAlertRule(shade = false, vibrate = false, pattern = "short"),
            "moderationAlert" to ArmaEventAlertRule(shade = true, vibrate = true, pattern = "double"),
            "playerCommentAdded" to ArmaEventAlertRule(shade = false, vibrate = false, pattern = "short"),
            "playerJoinLeave" to ArmaEventAlertRule(shade = false, vibrate = false, pattern = "short")
        )

        fun saveRaw(context: Context, rawJson: String) {
            try {
                context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .edit()
                    .putString(KEY_CONFIG_JSON, rawJson)
                    .apply()
            } catch (_: Throwable) {
            }
        }

        fun load(context: Context): ArmaNativeConfig {
            val raw = try {
                context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .getString(KEY_CONFIG_JSON, null)
            } catch (_: Throwable) {
                null
            }
            if (raw.isNullOrBlank()) return ArmaNativeConfig()
            return fromJson(raw)
        }

        fun fromJson(raw: String): ArmaNativeConfig {
            return try {
                val obj = JSONObject(raw)
                val defaults = defaultEvents().toMutableMap()
                val evObj = obj.optJSONObject("events")
                if (evObj != null) {
                    val keys = evObj.keys()
                    while (keys.hasNext()) {
                        val k = keys.next()
                        val item = evObj.optJSONObject(k) ?: continue
                        val base = defaults[k] ?: ArmaEventAlertRule()
                        defaults[k] = ArmaEventAlertRule(
                            shade = item.optBoolean("shade", base.shade),
                            vibrate = item.optBoolean("vibrate", base.vibrate),
                            pattern = item.optString("pattern", base.pattern).ifBlank { base.pattern }
                        )
                    }
                }
                val kwList = mutableListOf<String>()
                val kwArr: JSONArray? = obj.optJSONArray("watchlistKeywords")
                if (kwArr != null) {
                    for (i in 0 until kwArr.length()) {
                        val s = kwArr.optString(i, "").trim()
                        if (s.isNotEmpty()) kwList.add(s)
                    }
                }
                ArmaNativeConfig(
                    serverUrl = obj.optString("serverUrl", "").trim().trimEnd('/'),
                    authToken = obj.optString("authToken", "").trim(),
                    adminNickname = obj.optString("adminNickname", "").trim(),
                    backgroundServiceEnabled = obj.optBoolean("backgroundServiceEnabled", true),
                    masterEnabled = obj.optBoolean("masterEnabled", true),
                    shadeEnabled = obj.optBoolean("shadeEnabled", true),
                    shadeOnlyWhenBackground = obj.optBoolean("shadeOnlyWhenBackground", false),
                    shadeHeadsUp = obj.optBoolean("shadeHeadsUp", true),
                    vibrationEnabled = obj.optBoolean("vibrationEnabled", true),
                    vibrationIntensity = obj.optString("vibrationIntensity", "medium").ifBlank { "medium" },
                    defaultVibrationPattern = obj.optString("defaultVibrationPattern", "double").ifBlank { "double" },
                    onlyOtherAdmins = obj.optBoolean("onlyOtherAdmins", true),
                    quietHoursEnabled = obj.optBoolean("quietHoursEnabled", false),
                    quietStart = obj.optString("quietStart", "23:00").ifBlank { "23:00" },
                    quietEnd = obj.optString("quietEnd", "08:00").ifBlank { "08:00" },
                    quietAllowCritical = obj.optBoolean("quietAllowCritical", true),
                    watchlistEnabled = obj.optBoolean("watchlistEnabled", true),
                    watchlistKeywords = if (kwList.isEmpty()) listOf("админ", "читер", "тимкилл", "!report", "!admin") else kwList,
                    events = defaults
                )
            } catch (_: Throwable) {
                ArmaNativeConfig()
            }
        }
    }
}
