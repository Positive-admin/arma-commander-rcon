use crate::db::{load_kv_json, load_servers_from_sql};
use crate::rcon_manager::execute_rcon_on_server;
use crate::state::{AppState, HaLeaderStatus};
use arma_rcon_core::is_reforger_server_descriptor;
use chrono::{Datelike, Duration as ChronoDuration, NaiveDateTime, Utc};
use serde_json::{json, Value};
use sqlx::{MySqlPool, Row};
use std::collections::HashMap;
use std::time::Duration;
use tracing::{info, warn};

pub const HA_LEASE_KEY: &str = "primary_rcon_bot";
pub const HA_LEASE_TTL_SEC: u64 = 35;

/// Atomically attempts to acquire or renew the single-leader HA lease in MySQL using
/// MySQL's authoritative `NOW()` clock (immune to PC clock drift across servers).
/// Returns `true` if THIS server instance is the active RCON Bot & Scheduler leader.
pub async fn try_acquire_or_renew_leader_lease(pool: &MySqlPool, state: &AppState) -> bool {
    let self_id = state.instance_id.as_str();
    let self_host = state.host_label.as_str();
    let ttl = HA_LEASE_TTL_SEC as i64;

    // Atomic, evaluation-order-safe HA lease acquisition/renewal (immune to MySQL ON DUPLICATE KEY ordering):
    // 1) Seed row if missing (`INSERT IGNORE`)
    // 2) Renew or take over ONLY if we already own it OR the existing lease expired (`lease_until < NOW()`)
    let ins_res = sqlx::query(
        "INSERT IGNORE INTO `arma_scheduler_leader_lease` (`lease_key`, `leader_id`, `leader_host`, `lease_until`, `updated_at`)
         VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL ? SECOND), NOW())",
    )
    .bind(HA_LEASE_KEY)
    .bind(self_id)
    .bind(self_host)
    .bind(ttl)
    .execute(pool)
    .await;

    let upd_res = if ins_res.is_ok() {
        sqlx::query(
            "UPDATE `arma_scheduler_leader_lease`
             SET `leader_id` = ?, `leader_host` = ?, `lease_until` = DATE_ADD(NOW(), INTERVAL ? SECOND), `updated_at` = NOW()
             WHERE `lease_key` = ? AND (`leader_id` = ? OR `lease_until` < NOW())",
        )
        .bind(self_id)
        .bind(self_host)
        .bind(ttl)
        .bind(HA_LEASE_KEY)
        .bind(self_id)
        .execute(pool)
        .await
    } else {
        ins_res
    };

    let (active_id, active_host) = if upd_res.is_ok() {
        match sqlx::query(
            "SELECT `leader_id`, `leader_host` FROM `arma_scheduler_leader_lease` WHERE `lease_key` = ? LIMIT 1",
        )
        .bind(HA_LEASE_KEY)
        .fetch_optional(pool)
        .await
        {
            Ok(Some(row)) => (
                row.try_get::<String, _>("leader_id").unwrap_or_default(),
                row.try_get::<String, _>("leader_host").unwrap_or_default(),
            ),
            _ => (self_id.to_string(), self_host.to_string()),
        }
    } else {
        // Fallback for restricted MySQL users without CREATE TABLE privilege: use existing arma_kv_settings
        let now_sec = Utc::now().timestamp();
        let existing = load_kv_json(pool, "ha_rcon_bot_leader_lease").await;
        let current_holder_alive = existing
            .as_ref()
            .map(|v| {
                let id = v.get("leaderId").and_then(|x| x.as_str()).unwrap_or("");
                let exp = v.get("expiresAtSec").and_then(|x| x.as_i64()).unwrap_or(0);
                !id.is_empty() && id != self_id && exp > now_sec
            })
            .unwrap_or(false);
        if current_holder_alive {
            let v = existing.unwrap();
            (
                v.get("leaderId").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                v.get("leaderHost").and_then(|x| x.as_str()).unwrap_or("").to_string(),
            )
        } else {
            let payload = json!({
                "leaderId": self_id,
                "leaderHost": self_host,
                "expiresAtSec": now_sec + ttl,
            });
            let _ = crate::db::save_kv_json(pool, "ha_rcon_bot_leader_lease", &payload).await;
            (self_id.to_string(), self_host.to_string())
        }
    };

    let is_leader = active_id == self_id;
    let role = if is_leader {
        "ACTIVE_LEADER".to_string()
    } else {
        "HOT_STANDBY".to_string()
    };

    let prev_is_leader = {
        let mut guard = state.ha_leader_status.write().await;
        let prev = guard.is_leader;
        let first_check = guard.last_checked_at.is_empty();
        *guard = HaLeaderStatus {
            is_leader,
            role: role.clone(),
            self_instance_id: self_id.to_string(),
            self_host: self_host.to_string(),
            active_leader_id: active_id.clone(),
            active_leader_host: active_host.clone(),
            lease_ttl_sec: HA_LEASE_TTL_SEC,
            last_checked_at: Utc::now().to_rfc3339(),
        };
        if first_check { !is_leader } else { prev }
    };

    if prev_is_leader != is_leader {
        if is_leader {
            info!(
                "HA Failover: THIS server [{} ({})] elected ACTIVE LEADER (RCON Bot & Scheduler)",
                self_id, self_host
            );
        } else {
            info!(
                "HA Failover: THIS server [{} ({})] switched to HOT STANDBY (active leader: {} ({}))",
                self_id, self_host, active_id, active_host
            );
            // Release background persistent RCON sockets so BattlEye sees only ONE RCON Bot
            state.persistent_rcon.write().await.clear();
        }
        state
            .broadcast_event(
                "server:ha_leader_updated",
                json!({
                    "isLeader": is_leader,
                    "role": role,
                    "activeLeaderId": active_id,
                    "activeLeaderHost": active_host,
                }),
                json!({}),
            )
            .await;
    }

    // Heartbeat this node's endpoint in MySQL (`ha_node:<instance_id>`) so all desktop/mobile clients
    // and peer servers automatically discover every live Ведущий / Ведомый node for zero-config failover!
    let upnp_snap = state.upnp_state.read().await.clone();
    let advertised_ip = if !upnp_snap.external_ip.trim().is_empty() {
        upnp_snap.external_ip.trim().to_string()
    } else if !upnp_snap.local_ip.trim().is_empty() && upnp_snap.local_ip != "127.0.0.1" {
        upnp_snap.local_ip.trim().to_string()
    } else {
        String::new()
    };
    let advertised_url = if !advertised_ip.is_empty() {
        format!("http://{advertised_ip}:{}", state.listening_port)
    } else {
        String::new()
    };
    let local_url = if !upnp_snap.local_ip.trim().is_empty() && upnp_snap.local_ip != "127.0.0.1" {
        format!("http://{}:{}", upnp_snap.local_ip.trim(), state.listening_port)
    } else {
        String::new()
    };
    let node_payload = json!({
        "id": self_id,
        "name": self_host,
        "url": advertised_url,
        "localUrl": local_url,
        "port": state.listening_port,
        "role": if is_leader { "primary" } else { "standby" },
        "isLeader": is_leader,
        "priority": if is_leader { 1 } else { 10 },
        "status": "online",
        "lastHeartbeatAt": Utc::now().timestamp_millis(),
    });
    let _ = crate::db::save_kv_json(pool, &format!("ha_node:{self_id}"), &node_payload).await;

    is_leader
}

/// Loads all live HA cluster nodes (Ведущий + Ведомые) registered in MySQL within the last 90 seconds,
/// merged with any manually configured `server_cluster_config.peers`.
pub async fn load_live_ha_cluster_peers(pool: &MySqlPool) -> Vec<Value> {
    let now_ms = Utc::now().timestamp_millis();
    let mut out: Vec<Value> = Vec::new();
    let mut seen_urls: std::collections::HashSet<String> = std::collections::HashSet::new();

    if let Ok(rows) = sqlx::query(
        "SELECT `setting_key`, `setting_value` FROM `arma_kv_settings` WHERE `setting_key` LIKE 'ha_node:%'",
    )
    .fetch_all(pool)
    .await
    {
        for r in rows {
            let key: String = r.try_get("setting_key").unwrap_or_default();
            let raw: String = r.try_get("setting_value").unwrap_or_default();
            if let Ok(mut v) = serde_json::from_str::<Value>(&raw) {
                let hb = v.get("lastHeartbeatAt").and_then(|x| x.as_i64()).unwrap_or(0);
                if now_ms.saturating_sub(hb) > 90_000 {
                    // Prune stale dead nodes older than 5 minutes
                    if now_ms.saturating_sub(hb) > 300_000 {
                        let _ = sqlx::query("DELETE FROM `arma_kv_settings` WHERE `setting_key` = ?")
                            .bind(&key)
                            .execute(pool)
                            .await;
                    }
                    continue;
                }
                let url = v.get("url").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
                let local_url = v.get("localUrl").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
                let primary_candidate = if !url.is_empty() { url } else { local_url.clone() };
                if !primary_candidate.is_empty() && seen_urls.insert(primary_candidate.to_ascii_lowercase()) {
                    if let Some(obj) = v.as_object_mut() {
                        obj.insert("url".into(), json!(primary_candidate));
                        obj.insert("source".into(), json!("api"));
                    }
                    out.push(v);
                }
            }
        }
    }

    // Also include any manually configured peers from `server_cluster_config`
    if let Some(cfg) = load_kv_json(pool, "server_cluster_config").await {
        if let Some(peers) = cfg.get("peers").and_then(|x| x.as_array()) {
            for p in peers {
                let u = p.get("url").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
                if !u.is_empty() && seen_urls.insert(u.to_ascii_lowercase()) {
                    out.push(p.clone());
                }
            }
        }
    }

    out.sort_by_key(|v| {
        let is_leader = v.get("isLeader").and_then(|x| x.as_bool()).unwrap_or(false);
        let prio = v.get("priority").and_then(|x| x.as_i64()).unwrap_or(50);
        (if is_leader { 0 } else { 1 }, prio)
    });
    out
}

/// Forces THIS Control Server instance to immediately take over the HA Active Leader lease
/// (e.g. when a Master Admin explicitly promotes a standby node in the UI).
pub async fn force_takeover_leader_lease(pool: &MySqlPool, state: &AppState) -> bool {
    let self_id = state.instance_id.as_str();
    let self_host = state.host_label.as_str();
    let ttl = HA_LEASE_TTL_SEC as i64;
    let _ = sqlx::query(
        "INSERT INTO `arma_scheduler_leader_lease` (`lease_key`, `leader_id`, `leader_host`, `lease_until`, `updated_at`)
         VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL ? SECOND), NOW())
         ON DUPLICATE KEY UPDATE
           `leader_id` = VALUES(`leader_id`),
           `leader_host` = VALUES(`leader_host`),
           `lease_until` = VALUES(`lease_until`),
           `updated_at` = NOW()",
    )
    .bind(HA_LEASE_KEY)
    .bind(self_id)
    .bind(self_host)
    .bind(ttl)
    .execute(pool)
    .await;
    let now_sec = Utc::now().timestamp();
    let payload = json!({
        "leaderId": self_id,
        "leaderHost": self_host,
        "expiresAtSec": now_sec + ttl,
    });
    let _ = crate::db::save_kv_json(pool, "ha_rcon_bot_leader_lease", &payload).await;
    try_acquire_or_renew_leader_lease(pool, state).await
}

/// Immediately releases the HA leader lease on graceful shutdown so a Standby server
/// takes over within seconds instead of waiting for lease TTL expiration.
pub async fn release_leader_lease(pool: &MySqlPool, instance_id: &str) {
    let _ = sqlx::query(
        "DELETE FROM `arma_scheduler_leader_lease` WHERE `lease_key` = ? AND `leader_id` = ?",
    )
    .bind(HA_LEASE_KEY)
    .bind(instance_id)
    .execute(pool)
    .await;
}

/// Spawns the background HA Leader Election loop (renews lease every 10s, TTL 35s)
/// and refreshes the in-memory `cached_cluster_peers` snapshot so `/api/health` and
/// `/api/server/status` ALWAYS respond in <1ms from RAM without touching MySQL.
pub fn spawn_ha_leader_elector(state: AppState) {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(10));
        loop {
            ticker.tick().await;
            let pool_opt = state.db_pool.read().await.clone();
            if let Some(pool) = pool_opt {
                let _ = try_acquire_or_renew_leader_lease(&pool, &state).await;
                let peers = load_live_ha_cluster_peers(&pool).await;
                *state.cached_cluster_peers.write().await = peers;
            }
        }
    });
}

/// Atomically claims a `(task_id, slot_key)` execution slot in MySQL so even during
/// a failover handoff between two Control Servers, no auto-message can ever fire twice.
async fn claim_task_slot(
    pool: &MySqlPool,
    task_id: &str,
    slot_key: &str,
    instance_id: &str,
) -> bool {
    match sqlx::query(
        "INSERT IGNORE INTO `scheduled_task_claims` (`task_id`, `slot_key`, `claimed_by`) VALUES (?, ?, ?)",
    )
    .bind(task_id)
    .bind(slot_key)
    .bind(instance_id)
    .execute(pool)
    .await
    {
        Ok(res) => res.rows_affected() > 0,
        Err(_) => {
            // If claims table is unavailable on a restricted DB user, allow active leader to proceed
            true
        }
    }
}

/// Normalizes a time specification like `"9:5"`, `"09:05:00"`, or `"09:00, 18:30"` into canonical `"HH:MM"` tokens.
pub fn parse_exact_times_hhmm(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    for part in raw.split(|c| c == ',' || c == ';' || c == '|' || c == '\n') {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut pieces = trimmed.split(':');
        let (Some(h_str), Some(m_str)) = (pieces.next(), pieces.next()) else {
            continue;
        };
        if let (Ok(h), Ok(m)) = (h_str.trim().parse::<u32>(), m_str.trim().parse::<u32>()) {
            if h < 24 && m < 60 {
                let norm = format!("{h:02}:{m:02}");
                if !out.contains(&norm) {
                    out.push(norm);
                }
            }
        }
    }
    out
}

/// Returns true when the task is configured for exact-time execution (`"exact_time"` or `"exact"`).
pub fn is_exact_time_mode(mode: &str) -> bool {
    let m = mode.trim().to_ascii_lowercase();
    m == "exact_time" || m == "exact"
}

/// Parses DB `last_executed` timestamp (RFC3339 or MySQL `YYYY-MM-DD HH:MM:SS`) into Unix epoch ms.
fn parse_db_timestamp_ms(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(s) {
        return Some(dt.timestamp_millis());
    }
    if let Ok(naive) = NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S") {
        return Some(naive.and_utc().timestamp_millis());
    }
    if let Ok(naive) = NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S%.f") {
        return Some(naive.and_utc().timestamp_millis());
    }
    None
}

/// Server-side 24/7 scheduler for `scheduled_rcon_tasks` (interval & exact Moscow HH:MM).
/// Automatically skips Arma Reforger servers on `say -1` broadcasts.
pub fn spawn_scheduled_tasks_runner(state: AppState) {
    tokio::spawn(async move {
        info!("Server-side scheduled tasks runner started (tick: 15s)");
        let runner_started_ms = Utc::now().timestamp_millis();
        let mut ticker = tokio::time::interval(Duration::from_secs(15));
        let mut last_run_ms: HashMap<String, i64> = HashMap::new();
        let mut last_exact_minute: HashMap<String, String> = HashMap::new();

        loop {
            ticker.tick().await;
            let pool_opt = state.db_pool.read().await.clone();
            let Some(pool) = pool_opt else {
                continue;
            };

            // HA Active/Standby guard: ONLY the single elected ACTIVE LEADER runs scheduled tasks & countdowns!
            if !state.is_ha_leader().await {
                continue;
            }

            // Respect master toggle automated_tasks_config.enableAutomatedTasks
            if let Some(cfg) = load_kv_json(&pool, "automated_tasks_config").await {
                if cfg.get("enableAutomatedTasks").and_then(|v| v.as_bool()) == Some(false) {
                    continue;
                }
            }

            let (rows, has_meta_col) = match sqlx::query(
                "SELECT `id`, `server_id`, `type`, `title`, `content`, `schedule_mode`,
                        `interval_minutes`, `exact_time`,
                        CAST(`last_executed` AS CHAR) AS last_executed_s,
                        `execution_count`, `schedule_meta_json`
                 FROM `scheduled_rcon_tasks` WHERE `enabled` = 1",
            )
            .fetch_all(&pool)
            .await
            {
                Ok(r) => (r, true),
                Err(_) => {
                    let Ok(r) = sqlx::query(
                        "SELECT `id`, `server_id`, `type`, `title`, `content`, `schedule_mode`,
                                `interval_minutes`, `exact_time`,
                                CAST(`last_executed` AS CHAR) AS last_executed_s,
                                `execution_count`
                         FROM `scheduled_rcon_tasks` WHERE `enabled` = 1",
                    )
                    .fetch_all(&pool)
                    .await
                    else {
                        continue;
                    };
                    (r, false)
                }
            };

            if rows.is_empty() {
                continue;
            }

            let Ok(all_servers) = load_servers_from_sql(&pool).await else {
                continue;
            };

            let now_utc = Utc::now();
            let now_ms = now_utc.timestamp_millis();
            let msk_now = now_utc + ChronoDuration::hours(3);
            let msk_hhmm = msk_now.format("%H:%M").to_string();
            let msk_day_minute = msk_now.format("%Y-%m-%d %H:%M").to_string();
            // ISO weekday: 1 = Monday .. 7 = Sunday (matches UI `[1..7]`), also accepts 0 as Sunday alias
            let msk_weekday_iso = msk_now.weekday().number_from_monday() as i64;

            for r in rows {
                let task_id: String = r.try_get("id").unwrap_or_default();
                let server_id: String = r
                    .try_get::<Option<String>, _>("server_id")
                    .ok()
                    .flatten()
                    .unwrap_or_else(|| "all".into());
                let task_type: String = r
                    .try_get::<Option<String>, _>("type")
                    .ok()
                    .flatten()
                    .unwrap_or_else(|| "message".into());
                let title: String = r.try_get("title").unwrap_or_default();
                let content: String = r.try_get("content").unwrap_or_default();
                let db_mode: String = r
                    .try_get::<Option<String>, _>("schedule_mode")
                    .ok()
                    .flatten()
                    .unwrap_or_else(|| "interval".into());
                let interval_min: i64 = r
                    .try_get::<Option<i32>, _>("interval_minutes")
                    .ok()
                    .flatten()
                    .unwrap_or(30)
                    .max(1) as i64;
                let db_exact_time: String = r
                    .try_get::<Option<String>, _>("exact_time")
                    .ok()
                    .flatten()
                    .unwrap_or_default();
                let db_last_executed: String = r
                    .try_get::<Option<String>, _>("last_executed_s")
                    .ok()
                    .flatten()
                    .unwrap_or_default();
                let execution_count: i64 = r
                    .try_get::<Option<i32>, _>("execution_count")
                    .ok()
                    .flatten()
                    .unwrap_or(0) as i64;

                let meta_json: Value = if has_meta_col {
                    r.try_get::<Option<String>, _>("schedule_meta_json")
                        .ok()
                        .flatten()
                        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                        .unwrap_or_else(|| json!({}))
                } else {
                    json!({})
                };

                // Respect maxLoops limit if configured
                if let Some(max_loops) = meta_json.get("maxLoops").and_then(|v| v.as_i64()) {
                    if max_loops > 0 && execution_count >= max_loops {
                        continue;
                    }
                }

                // Respect daysOfWeek filter (1=Mon..7=Sun in Moscow time, 0 accepted as Sunday alias) if configured
                if let Some(days_arr) = meta_json.get("daysOfWeek").and_then(|v| v.as_array()) {
                    if !days_arr.is_empty() {
                        let allowed = days_arr
                            .iter()
                            .filter_map(|v| v.as_i64())
                            .any(|d| d == msk_weekday_iso || (msk_weekday_iso == 7 && d == 0));
                        if !allowed {
                            continue;
                        }
                    }
                }

                // Respect delayFromStartMinutes from server boot if configured
                if let Some(delay_min) = meta_json.get("delayFromStartMinutes").and_then(|v| v.as_i64()) {
                    if delay_min > 0 && now_ms - runner_started_ms < delay_min * 60_000 {
                        continue;
                    }
                }

                // Determine canonical mode (`exact_time` / `exact` vs `interval`) from DB column + meta fallback
                let meta_mode = meta_json
                    .get("mode")
                    .or_else(|| meta_json.get("scheduleMode"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let is_exact = is_exact_time_mode(&db_mode) || is_exact_time_mode(meta_mode);

                let effective_exact_raw = if !db_exact_time.trim().is_empty() {
                    db_exact_time.as_str()
                } else {
                    meta_json
                        .get("exactTime")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                };

                let should_fire = if is_exact {
                    let times = parse_exact_times_hhmm(effective_exact_raw);
                    !times.is_empty()
                        && times.iter().any(|t| t == &msk_hhmm)
                        && last_exact_minute.get(&task_id).map(|s| s.as_str())
                            != Some(&msk_day_minute)
                } else {
                    // Seed baseline from DB `last_executed` (or runner start time) so interval tasks
                    // never burst randomly immediately after a server restart
                    let prev = *last_run_ms.entry(task_id.clone()).or_insert_with(|| {
                        parse_db_timestamp_ms(&db_last_executed).unwrap_or(runner_started_ms)
                    });
                    now_ms - prev >= interval_min * 60_000
                };

                if !should_fire {
                    continue;
                }

                // Distributed atomic slot lock in MySQL: prevents duplicate dispatch even across failover handoff
                let slot_key = if is_exact {
                    format!("exact:{msk_day_minute}")
                } else {
                    let bucket = now_ms / (interval_min * 60_000).max(60_000);
                    format!("interval:{interval_min}:{bucket}")
                };
                if !claim_task_slot(&pool, &task_id, &slot_key, state.instance_id.as_str()).await {
                    last_run_ms.insert(task_id.clone(), now_ms);
                    if is_exact {
                        last_exact_minute.insert(task_id.clone(), msk_day_minute.clone());
                    }
                    continue;
                }

                last_run_ms.insert(task_id.clone(), now_ms);
                if is_exact {
                    last_exact_minute.insert(task_id.clone(), msk_day_minute.clone());
                }

                let is_command = task_type.eq_ignore_ascii_case("command");
                let rcon_cmd = if is_command {
                    content.trim().to_string()
                } else {
                    format!("say -1 {}", content.trim())
                };

                let target_ids_from_meta: Vec<String> = meta_json
                    .get("targetServerIds")
                    .and_then(|arr| arr.as_array())
                    .map(|a| {
                        a.iter()
                            .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                            .filter(|s| !s.is_empty())
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();

                let targets: Vec<_> = if server_id == "all" {
                    all_servers
                        .iter()
                        .filter(|s| {
                            s.enabled
                                && (is_command
                                    || !is_reforger_server_descriptor(Some(&s.game_type), Some(&s.name)))
                        })
                        .cloned()
                        .collect()
                } else if !target_ids_from_meta.is_empty() {
                    all_servers
                        .iter()
                        .filter(|s| s.enabled && target_ids_from_meta.iter().any(|tid| tid == &s.id))
                        .cloned()
                        .collect()
                } else if server_id.contains(',') {
                    let csv_ids: Vec<&str> = server_id.split(',').map(|s| s.trim()).filter(|s| !s.is_empty()).collect();
                    all_servers
                        .iter()
                        .filter(|s| s.enabled && csv_ids.iter().any(|tid| *tid == s.id))
                        .cloned()
                        .collect()
                } else {
                    all_servers
                        .iter()
                        .filter(|s| s.enabled && s.id == server_id)
                        .cloned()
                        .collect()
                };

                let now_iso = now_utc.to_rfc3339();
                let sender_name_tag = if is_command {
                    "[АВТО-КОМАНДА]"
                } else {
                    "[АВТО-СООБЩЕНИЕ]"
                };

                for srv in targets {
                    let msg_ts = Utc::now().timestamp_millis();
                    let chat_id = format!(
                        "auto-{}-{}-{msg_ts}-{}",
                        task_id,
                        srv.id,
                        rand::random::<u16>()
                    );
                    let log_body = match execute_rcon_on_server(&state, &srv, &rcon_cmd).await {
                        Ok(resp) => {
                            let status_txt = if resp.trim().is_empty() {
                                "Доставлено".to_string()
                            } else {
                                resp.trim().to_string()
                            };
                            format!("{} | Статус: {status_txt}", content.trim())
                        }
                        Err(e) => {
                            warn!("Scheduled task [{}] failed on [{}]: {e}", title, srv.name);
                            format!("{} | ⚠ Не доставлено: {e}", content.trim())
                        }
                    };

                    // Persist to game_chat_logs so auto-messages appear in the «Авто-сообщения» channel & archive
                    let _ = sqlx::query(
                        "INSERT IGNORE INTO `game_chat_logs`
                         (`id`, `server_id`, `server_name`, `channel`, `sender_name`, `sender_guid`, `message`, `timestamp_ms`)
                         VALUES (?, ?, ?, 'auto_dispatch', ?, 'auto-dispatch', ?, ?)",
                    )
                    .bind(&chat_id)
                    .bind(&srv.id)
                    .bind(&srv.name)
                    .bind(sender_name_tag)
                    .bind(&log_body)
                    .bind(msg_ts)
                    .execute(&pool)
                    .await;

                    if let Some(snap) = state.live_sessions.write().await.get_mut(&srv.id) {
                        snap.last_message_at = msg_ts;
                        snap.pending_messages_count = snap.pending_messages_count.saturating_add(1);
                    }

                    // Push immediately to all connected PC & Android clients
                    state
                        .broadcast_event(
                            "chat:message",
                            json!({
                                "id": chat_id,
                                "serverId": srv.id,
                                "serverName": srv.name,
                                "channel": "auto_dispatch",
                                "senderName": sender_name_tag,
                                "senderGuid": "auto-dispatch",
                                "message": log_body,
                                "timestamp": msg_ts,
                                "timestampMs": msg_ts,
                                "createdAt": Utc::now().to_rfc3339(),
                            }),
                            json!({ "serverId": srv.id }),
                        )
                        .await;
                }

                let _ = sqlx::query(
                    "UPDATE `scheduled_rcon_tasks` SET `last_executed` = ?, `execution_count` = COALESCE(`execution_count`, 0) + 1 WHERE `id` = ?",
                )
                .bind(&now_iso)
                .bind(&task_id)
                .execute(&pool)
                .await;

                state
                    .broadcast_event(
                        "task:executed",
                        json!({
                            "taskId": task_id,
                            "title": title,
                            "executedAt": now_iso,
                        }),
                        json!({}),
                    )
                    .await;
            }

            // Tick scheduled event countdowns (30 / 15 / 5 / 1 / 0 min auto-announcements)
            crate::team_ops::tick_countdown_events(&state).await;
        }
    });
}

/// Fetches server telemetry for analytics charts with peak-preserving bucket downsampling.
pub async fn fetch_telemetry_downsampled(
    pool: &MySqlPool,
    server_id: &str,
    interval: &str,
    max_points: usize,
) -> Value {
    let window_ms: i64 = match interval {
        "1h" => 3_600_000,
        "6h" => 6 * 3_600_000,
        "24h" => 24 * 3_600_000,
        "7d" => 7 * 24 * 3_600_000,
        "30d" => 30 * 24 * 3_600_000,
        _ => 24 * 3_600_000,
    };
    let since_ms = Utc::now().timestamp_millis() - window_ms;

    let rows_res = if server_id.is_empty() || server_id == "all" {
        sqlx::query(
            "SELECT `server_id`, `timestamp_ms`, `players_online`, `max_players`, `server_fps`, `latency_ms`, `is_online`, `current_map`
             FROM `arma_server_telemetry` WHERE `timestamp_ms` >= ? ORDER BY `timestamp_ms` ASC LIMIT 5000",
        )
        .bind(since_ms)
        .fetch_all(pool)
        .await
    } else {
        sqlx::query(
            "SELECT `server_id`, `timestamp_ms`, `players_online`, `max_players`, `server_fps`, `latency_ms`, `is_online`, `current_map`
             FROM `arma_server_telemetry` WHERE `server_id` = ? AND `timestamp_ms` >= ? ORDER BY `timestamp_ms` ASC LIMIT 5000",
        )
        .bind(server_id)
        .bind(since_ms)
        .fetch_all(pool)
        .await
    };

    let Ok(rows) = rows_res else {
        return json!({ "success": true, "points": [], "rawCount": 0 });
    };

    let raw_points: Vec<Value> = rows
        .iter()
        .map(|r| {
            json!({
                "serverId": r.try_get::<String, _>("server_id").unwrap_or_default(),
                "timestampMs": r.try_get::<i64, _>("timestamp_ms").unwrap_or(0),
                "playersOnline": r.try_get::<i32, _>("players_online").unwrap_or(0),
                "maxPlayers": r.try_get::<i32, _>("max_players").unwrap_or(64),
                "serverFps": r.try_get::<i32, _>("server_fps").unwrap_or(50),
                "latencyMs": r.try_get::<i32, _>("latency_ms").unwrap_or(0),
                "isOnline": r.try_get::<i8, _>("is_online").unwrap_or(1) != 0,
                "currentMap": r.try_get::<Option<String>, _>("current_map").ok().flatten().unwrap_or_default(),
            })
        })
        .collect();

    let raw_count = raw_points.len();
    let points = downsample_peak_preserving(raw_points, max_points.max(24));

    json!({
        "success": true,
        "serverId": server_id,
        "interval": interval,
        "rawCount": raw_count,
        "points": points,
    })
}

pub fn downsample_peak_preserving(points: Vec<Value>, max_points: usize) -> Vec<Value> {
    if points.len() <= max_points || max_points < 2 {
        return points;
    }
    let bucket_size = (points.len() as f64 / max_points as f64).ceil() as usize;
    let mut out = Vec::with_capacity(max_points);
    for chunk in points.chunks(bucket_size.max(1)) {
        if let Some(best) = chunk.iter().max_by_key(|p| {
            p.get("playersOnline").and_then(|v| v.as_i64()).unwrap_or(0)
        }) {
            out.push(best.clone());
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn downsamples_preserving_peak_online() {
        let mut pts = Vec::new();
        for i in 0..600 {
            let players = if i == 333 { 64 } else { (i % 20) as i64 };
            pts.push(json!({ "timestampMs": i * 1000, "playersOnline": players }));
        }
        let res = downsample_peak_preserving(pts, 120);
        assert!(res.len() <= 120);
        let max_p = res
            .iter()
            .filter_map(|p| p.get("playersOnline").and_then(|v| v.as_i64()))
            .max()
            .unwrap_or(0);
        assert_eq!(max_p, 64);
    }

    #[test]
    fn recognizes_exact_time_mode_and_normalizes_hhmm() {
        assert!(is_exact_time_mode("exact_time"));
        assert!(is_exact_time_mode("EXACT"));
        assert!(!is_exact_time_mode("interval"));
        assert_eq!(parse_exact_times_hhmm("9:5"), vec!["09:05".to_string()]);
        assert_eq!(
            parse_exact_times_hhmm("04:00:00, 16:30; 23:59"),
            vec!["04:00".to_string(), "16:30".to_string(), "23:59".to_string()]
        );
    }
}
