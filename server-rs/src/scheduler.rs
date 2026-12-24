use crate::db::{load_kv_json, load_servers_from_sql};
use crate::rcon_manager::execute_rcon_on_server;
use crate::state::AppState;
use arma_rcon_core::is_reforger_server_descriptor;
use chrono::{Duration as ChronoDuration, Utc};
use serde_json::{json, Value};
use sqlx::{MySqlPool, Row};
use std::collections::HashMap;
use std::time::Duration;
use tracing::{info, warn};

/// Server-side 24/7 scheduler for `scheduled_rcon_tasks` (interval & exact Moscow HH:MM).
/// Automatically skips Arma Reforger servers on `say -1` broadcasts.
pub fn spawn_scheduled_tasks_runner(state: AppState) {
    tokio::spawn(async move {
        info!("Server-side scheduled tasks runner started (tick: 20s)");
        let mut ticker = tokio::time::interval(Duration::from_secs(20));
        let mut last_run_ms: HashMap<String, i64> = HashMap::new();
        let mut last_exact_minute: HashMap<String, String> = HashMap::new();

        loop {
            ticker.tick().await;
            let pool_opt = state.db_pool.read().await.clone();
            let Some(pool) = pool_opt else {
                continue;
            };

            // Respect master toggle automated_tasks_config.enableAutomatedTasks
            if let Some(cfg) = load_kv_json(&pool, "automated_tasks_config").await {
                if cfg.get("enableAutomatedTasks").and_then(|v| v.as_bool()) == Some(false) {
                    continue;
                }
            }

            let (rows, has_meta_col) = match sqlx::query(
                "SELECT `id`, `server_id`, `type`, `title`, `content`, `schedule_mode`,
                        `interval_minutes`, `exact_time`, `last_executed`, `execution_count`, `schedule_meta_json`
                 FROM `scheduled_rcon_tasks` WHERE `enabled` = 1",
            )
            .fetch_all(&pool)
            .await
            {
                Ok(r) => (r, true),
                Err(_) => {
                    let Ok(r) = sqlx::query(
                        "SELECT `id`, `server_id`, `type`, `title`, `content`, `schedule_mode`,
                                `interval_minutes`, `exact_time`, `last_executed`, `execution_count`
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
                let mode: String = r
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
                let exact_time: String = r
                    .try_get::<Option<String>, _>("exact_time")
                    .ok()
                    .flatten()
                    .unwrap_or_default();

                let should_fire = if mode.eq_ignore_ascii_case("exact") {
                    !exact_time.trim().is_empty()
                        && exact_time.trim() == msk_hhmm
                        && last_exact_minute.get(&task_id).map(|s| s.as_str()) != Some(&msk_day_minute)
                } else {
                    let prev = last_run_ms.get(&task_id).copied().unwrap_or(0);
                    now_ms - prev >= interval_min * 60_000
                };

                if !should_fire {
                    continue;
                }

                last_run_ms.insert(task_id.clone(), now_ms);
                if mode.eq_ignore_ascii_case("exact") {
                    last_exact_minute.insert(task_id.clone(), msk_day_minute.clone());
                }

                let is_command = task_type.eq_ignore_ascii_case("command");
                let rcon_cmd = if is_command {
                    content.trim().to_string()
                } else {
                    format!("say -1 {}", content.trim())
                };

                let target_ids_from_meta: Vec<String> = if has_meta_col {
                    r.try_get::<Option<String>, _>("schedule_meta_json")
                        .ok()
                        .flatten()
                        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                        .and_then(|v| {
                            v.get("targetServerIds").and_then(|arr| arr.as_array()).map(|a| {
                                a.iter()
                                    .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                                    .filter(|s| !s.is_empty())
                                    .collect::<Vec<_>>()
                            })
                        })
                        .unwrap_or_default()
                } else {
                    Vec::new()
                };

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

                for srv in targets {
                    if let Err(e) = execute_rcon_on_server(&state, &srv, &rcon_cmd).await {
                        warn!("Scheduled task [{}] failed on [{}]: {e}", title, srv.name);
                    }
                }

                let now_iso = now_utc.to_rfc3339();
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
}
