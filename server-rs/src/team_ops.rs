use crate::auth::require_admin;
use crate::db::{load_kv_json, load_servers_from_sql, save_kv_json};
use crate::rcon_manager::execute_rcon_on_server;
use crate::state::AppState;
use crate::webhooks::{dispatch_webhook_event, WebhookEventKind};
use axum::{
    extract::{Path as AxumPath, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
    Json,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::Row;
use std::collections::HashMap;

pub const KV_KEY_REPORTS: &str = "team_player_reports";
pub const KV_KEY_PINBOARD: &str = "team_shift_pinboard";
pub const KV_KEY_WARNINGS: &str = "team_player_warnings";
pub const KV_KEY_EVENTS: &str = "team_countdown_events";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerReportTicket {
    pub id: String,
    pub server_id: String,
    pub server_name: String,
    pub sender_name: String,
    pub sender_guid: String,
    #[serde(default)]
    pub sender_slot: i32,
    pub message: String,
    pub created_at_ms: i64,
    pub status: String, // "open" | "claimed" | "resolved"
    #[serde(default)]
    pub claimed_by: Option<String>,
    #[serde(default)]
    pub resolved_by: Option<String>,
    #[serde(default)]
    pub resolution_note: Option<String>,
    #[serde(default)]
    pub resolved_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamPinNote {
    pub id: String,
    pub title: String,
    pub content: String,
    pub priority: String, // "normal" | "important" | "urgent"
    pub author_name: String,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminPresenceEntry {
    pub admin_id: String,
    pub admin_nickname: String,
    pub target_guid: String,
    pub target_name: String,
    pub action: String,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerWarningRecord {
    pub id: String,
    pub player_guid: String,
    pub player_name: String,
    pub server_id: String,
    pub server_name: String,
    pub reason: String,
    pub issued_by: String,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CountdownEvent {
    pub id: String,
    pub title: String,
    pub message: String,
    pub server_id: String, // "all" or specific server id
    pub target_timestamp_ms: i64,
    #[serde(default)]
    pub sent_marks: Vec<i64>, // e.g. [30, 15, 5, 1, 0]
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub created_by: String,
    pub created_at_ms: i64,
}

fn default_true() -> bool {
    true
}

async fn load_vec_kv<T: for<'de> Deserialize<'de>>(state: &AppState, key: &str) -> Vec<T> {
    if let Some(pool) = state.db_pool.read().await.clone() {
        if let Some(val) = load_kv_json(&pool, key).await {
            if let Ok(list) = serde_json::from_value::<Vec<T>>(val) {
                return list;
            }
        }
    }
    Vec::new()
}

async fn save_vec_kv<T: Serialize>(state: &AppState, key: &str, items: &[T]) {
    if let Some(pool) = state.db_pool.read().await.clone() {
        if let Ok(val) = serde_json::to_value(items) {
            let _ = save_kv_json(&pool, key, &val).await;
        }
    }
}

/// Automatically creates a live report ticket when a player writes `!report` / `!admin` / `!жалоба` in game chat.
pub async fn create_report_ticket_internal(
    state: &AppState,
    server_id: &str,
    server_name: &str,
    sender_name: &str,
    sender_guid: &str,
    sender_slot: i32,
    message: &str,
) -> PlayerReportTicket {
    let now_ms = Utc::now().timestamp_millis();
    let ticket = PlayerReportTicket {
        id: format!("rep-{now_ms}-{}", rand::random::<u16>()),
        server_id: server_id.to_string(),
        server_name: server_name.to_string(),
        sender_name: sender_name.to_string(),
        sender_guid: sender_guid.to_string(),
        sender_slot,
        message: message.to_string(),
        created_at_ms: now_ms,
        status: "open".to_string(),
        claimed_by: None,
        resolved_by: None,
        resolution_note: None,
        resolved_at_ms: None,
    };
    let mut list: Vec<PlayerReportTicket> = load_vec_kv(state, KV_KEY_REPORTS).await;
    list.insert(0, ticket.clone());
    list.truncate(150);
    save_vec_kv(state, KV_KEY_REPORTS, &list).await;
    state
        .broadcast_event("team:reports_updated", json!({ "ticket": ticket }), json!({}))
        .await;
    ticket
}

// ============================================================================
// 1. PLAYER REPORT TICKETS (!report / !admin)
// ============================================================================

pub async fn list_reports_handler(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, None).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let items: Vec<PlayerReportTicket> = load_vec_kv(&state, KV_KEY_REPORTS).await;
    Json(json!({ "success": true, "items": items })).into_response()
}

pub async fn claim_report_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Response {
    let admin = match require_admin(&state, &headers, None).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };
    let mut items: Vec<PlayerReportTicket> = load_vec_kv(&state, KV_KEY_REPORTS).await;
    if let Some(t) = items.iter_mut().find(|x| x.id == id) {
        t.status = "claimed".to_string();
        t.claimed_by = Some(admin.nickname.clone());
    }
    save_vec_kv(&state, KV_KEY_REPORTS, &items).await;
    state
        .broadcast_event(
            "team:reports_updated",
            json!({ "id": id, "claimedBy": admin.nickname }),
            json!({}),
        )
        .await;
    Json(json!({ "success": true, "items": items })).into_response()
}

pub async fn resolve_report_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<Value>,
) -> Response {
    let admin = match require_admin(&state, &headers, None).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };
    let note = body
        .get("note")
        .and_then(|v| v.as_str())
        .unwrap_or("Разобрано администратором")
        .trim()
        .to_string();
    let reply_to_player = body
        .get("replyMessage")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();

    let mut items: Vec<PlayerReportTicket> = load_vec_kv(&state, KV_KEY_REPORTS).await;
    let mut reply_target: Option<(String, i32)> = None;
    if let Some(t) = items.iter_mut().find(|x| x.id == id) {
        t.status = "resolved".to_string();
        t.resolved_by = Some(admin.nickname.clone());
        t.resolution_note = Some(note.clone());
        t.resolved_at_ms = Some(Utc::now().timestamp_millis());
        if !reply_to_player.is_empty() {
            reply_target = Some((t.server_id.clone(), t.sender_slot));
        }
    }
    save_vec_kv(&state, KV_KEY_REPORTS, &items).await;

    if let Some((srv_id, slot)) = reply_target {
        if let Some(pool) = state.db_pool.read().await.clone() {
            if let Ok(srvs) = load_servers_from_sql(&pool).await {
                if let Some(srv) = srvs.into_iter().find(|s| s.id == srv_id) {
                    let cmd = format!("say {slot} [Ответ админа {}]: {reply_to_player}", admin.nickname);
                    let _ = execute_rcon_on_server(&state, &srv, &cmd).await;
                }
            }
        }
    }

    state
        .broadcast_event(
            "team:reports_updated",
            json!({ "id": id, "resolvedBy": admin.nickname }),
            json!({}),
        )
        .await;
    Json(json!({ "success": true, "items": items })).into_response()
}

pub async fn delete_report_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, None).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let mut items: Vec<PlayerReportTicket> = load_vec_kv(&state, KV_KEY_REPORTS).await;
    items.retain(|x| x.id != id);
    save_vec_kv(&state, KV_KEY_REPORTS, &items).await;
    Json(json!({ "success": true, "items": items })).into_response()
}

// ============================================================================
// 2. SHIFT HANDOVER PINBOARD (ЗАКРЕПЛЁННЫЕ ЗАМЕТКИ КОМАНДЫ)
// ============================================================================

pub async fn list_pinboard_handler(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, None).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let items: Vec<TeamPinNote> = load_vec_kv(&state, KV_KEY_PINBOARD).await;
    Json(json!({ "success": true, "items": items })).into_response()
}

pub async fn add_pinboard_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let admin = match require_admin(&state, &headers, None).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };
    let title = body.get("title").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let content = body.get("content").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let priority = body.get("priority").and_then(|v| v.as_str()).unwrap_or("normal").to_string();
    if title.is_empty() && content.is_empty() {
        return Json(json!({ "success": false, "error": "Заполните текст заметки" })).into_response();
    }
    let now_ms = Utc::now().timestamp_millis();
    let note = TeamPinNote {
        id: format!("pin-{now_ms}-{}", rand::random::<u16>()),
        title: if title.is_empty() { "Заметка смены".into() } else { title },
        content,
        priority,
        author_name: admin.nickname.clone(),
        created_at_ms: now_ms,
    };
    let mut items: Vec<TeamPinNote> = load_vec_kv(&state, KV_KEY_PINBOARD).await;
    items.insert(0, note);
    items.truncate(40);
    save_vec_kv(&state, KV_KEY_PINBOARD, &items).await;
    state
        .broadcast_event("team:pinboard_updated", json!({ "items": items }), json!({}))
        .await;
    Json(json!({ "success": true, "items": items })).into_response()
}

pub async fn delete_pinboard_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, None).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let mut items: Vec<TeamPinNote> = load_vec_kv(&state, KV_KEY_PINBOARD).await;
    items.retain(|x| x.id != id);
    save_vec_kv(&state, KV_KEY_PINBOARD, &items).await;
    state
        .broadcast_event("team:pinboard_updated", json!({ "items": items }), json!({}))
        .await;
    Json(json!({ "success": true, "items": items })).into_response()
}

// ============================================================================
// 3. ANTI-COLLISION PRESENCE (КТО СЕЙЧАС СМОТРИТ ИГРОКА)
// ============================================================================

pub async fn update_presence_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let admin = match require_admin(&state, &headers, None).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };
    let target_guid = body.get("targetGuid").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let target_name = body.get("targetName").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let action = body.get("action").and_then(|v| v.as_str()).unwrap_or("viewing").to_string();
    let now_ms = Utc::now().timestamp_millis();

    let active_list: Vec<AdminPresenceEntry> = {
        let mut map = state.presence_map.write().await;
        if target_guid.is_empty() && target_name.is_empty() {
            map.remove(&admin.id);
        } else {
            map.insert(
                admin.id.clone(),
                AdminPresenceEntry {
                    admin_id: admin.id.clone(),
                    admin_nickname: admin.nickname.clone(),
                    target_guid,
                    target_name,
                    action,
                    updated_at_ms: now_ms,
                },
            );
        }
        map.retain(|_, v| now_ms - v.updated_at_ms <= 45_000);
        map.values().cloned().collect()
    };

    Json(json!({ "success": true, "items": active_list })).into_response()
}

pub async fn get_presence_handler(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, None).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let now_ms = Utc::now().timestamp_millis();
    let items: Vec<AdminPresenceEntry> = {
        let mut map = state.presence_map.write().await;
        map.retain(|_, v| now_ms - v.updated_at_ms <= 45_000);
        map.values().cloned().collect()
    };
    Json(json!({ "success": true, "items": items })).into_response()
}

// ============================================================================
// 4. PLAYER WARNINGS & REPUTATION (1/3 -> KICK/BAN)
// ============================================================================

pub async fn list_warnings_handler(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, None).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let items: Vec<PlayerWarningRecord> = load_vec_kv(&state, KV_KEY_WARNINGS).await;
    Json(json!({ "success": true, "items": items })).into_response()
}

pub async fn add_warning_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let admin = match require_admin(&state, &headers, None).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };
    let player_guid = body.get("playerGuid").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let player_name = body.get("playerName").and_then(|v| v.as_str()).unwrap_or("Игрок").trim().to_string();
    let server_id = body.get("serverId").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let server_name = body.get("serverName").and_then(|v| v.as_str()).unwrap_or("Сервер").to_string();
    let reason = body.get("reason").and_then(|v| v.as_str()).unwrap_or("Нарушение правил").trim().to_string();
    let slot_id = body.get("slotId").and_then(|v| v.as_i64());

    let now_ms = Utc::now().timestamp_millis();
    let rec = PlayerWarningRecord {
        id: format!("warn-{now_ms}-{}", rand::random::<u16>()),
        player_guid: player_guid.clone(),
        player_name: player_name.clone(),
        server_id: server_id.clone(),
        server_name: server_name.clone(),
        reason: reason.clone(),
        issued_by: admin.nickname.clone(),
        created_at_ms: now_ms,
    };

    let mut items: Vec<PlayerWarningRecord> = load_vec_kv(&state, KV_KEY_WARNINGS).await;
    items.insert(0, rec.clone());
    items.truncate(500);
    save_vec_kv(&state, KV_KEY_WARNINGS, &items).await;

    let count_for_player = items
        .iter()
        .filter(|w| {
            (!player_guid.is_empty() && w.player_guid.eq_ignore_ascii_case(&player_guid))
                || (player_guid.is_empty() && w.player_name.eq_ignore_ascii_case(&player_name))
        })
        .count();

    if let Some(slot) = slot_id {
        if slot >= 0 && !server_id.is_empty() {
            if let Some(pool) = state.db_pool.read().await.clone() {
                if let Ok(srvs) = load_servers_from_sql(&pool).await {
                    if let Some(srv) = srvs.into_iter().find(|s| s.id == server_id) {
                        let cmd = format!(
                            "say {slot} [ПРЕДУПРЕЖДЕНИЕ {count_for_player}/3 от {}]: {reason}",
                            admin.nickname
                        );
                        let _ = execute_rcon_on_server(&state, &srv, &cmd).await;
                    }
                }
            }
        }
    }

    dispatch_webhook_event(
        state.clone(),
        WebhookEventKind::Moderation,
        format!("⚠️ Предупреждение ({count_for_player}/3): {player_name}"),
        format!("Сервер: {server_name}\nПричина: {reason}\nВыдал: {}", admin.nickname),
        0xF59E0B,
    );

    Json(json!({
        "success": true,
        "warning": rec,
        "playerWarningCount": count_for_player,
        "items": items
    }))
    .into_response()
}

// ============================================================================
// 5. EVENT COUNTDOWN PLANNER (30 / 15 / 5 / 1 MIN AUTO-ANNOUNCEMENTS)
// ============================================================================

pub async fn list_events_handler(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, None).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let items: Vec<CountdownEvent> = load_vec_kv(&state, KV_KEY_EVENTS).await;
    Json(json!({ "success": true, "items": items })).into_response()
}

pub async fn add_event_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let admin = match require_admin(&state, &headers, None).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };
    let title = body.get("title").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let message = body.get("message").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let server_id = body.get("serverId").and_then(|v| v.as_str()).unwrap_or("all").to_string();
    let target_ts = body.get("targetTimestampMs").and_then(|v| v.as_i64()).unwrap_or(0);
    if title.is_empty() || target_ts <= Utc::now().timestamp_millis() {
        return Json(json!({ "success": false, "error": "Укажите название и будущее время ивента" })).into_response();
    }
    let now_ms = Utc::now().timestamp_millis();
    let ev = CountdownEvent {
        id: format!("evt-{now_ms}-{}", rand::random::<u16>()),
        title,
        message,
        server_id,
        target_timestamp_ms: target_ts,
        sent_marks: Vec::new(),
        enabled: true,
        created_by: admin.nickname.clone(),
        created_at_ms: now_ms,
    };
    let mut items: Vec<CountdownEvent> = load_vec_kv(&state, KV_KEY_EVENTS).await;
    items.insert(0, ev);
    items.truncate(30);
    save_vec_kv(&state, KV_KEY_EVENTS, &items).await;
    Json(json!({ "success": true, "items": items })).into_response()
}

pub async fn delete_event_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, None).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let mut items: Vec<CountdownEvent> = load_vec_kv(&state, KV_KEY_EVENTS).await;
    items.retain(|x| x.id != id);
    save_vec_kv(&state, KV_KEY_EVENTS, &items).await;
    Json(json!({ "success": true, "items": items })).into_response()
}

pub async fn tick_countdown_events(state: &AppState) {
    let mut items: Vec<CountdownEvent> = load_vec_kv(state, KV_KEY_EVENTS).await;
    if items.is_empty() {
        return;
    }
    let now_ms = Utc::now().timestamp_millis();
    let mut changed = false;
    let marks: [i64; 5] = [30, 15, 5, 1, 0];

    let all_servers = if let Some(pool) = state.db_pool.read().await.clone() {
        load_servers_from_sql(&pool).await.unwrap_or_default()
    } else {
        Vec::new()
    };

    for ev in &mut items {
        if !ev.enabled {
            continue;
        }
        let remaining_ms = ev.target_timestamp_ms - now_ms;
        if remaining_ms < -120_000 {
            ev.enabled = false;
            changed = true;
            continue;
        }
        let rem_min = (remaining_ms + 30_000) / 60_000;
        for &m in &marks {
            if rem_min <= m && rem_min >= m - 1 && !ev.sent_marks.contains(&m) {
                ev.sent_marks.push(m);
                changed = true;
                let suffix = if m == 0 {
                    format!("НАЧИНАЕТСЯ ПРЯМО СЕЙЧАС! {}", ev.message)
                } else {
                    format!("через {m} мин.! {}", ev.message)
                };
                let cmd = format!("say -1 [ИВЕНТ] {} — {}", ev.title, suffix.trim());
                for srv in &all_servers {
                    if !srv.enabled {
                        continue;
                    }
                    if ev.server_id != "all" && srv.id != ev.server_id {
                        continue;
                    }
                    let _ = execute_rcon_on_server(state, srv, &cmd).await;
                }
                if m == 0 {
                    ev.enabled = false;
                }
                break;
            }
        }
    }

    if changed {
        save_vec_kv(state, KV_KEY_EVENTS, &items).await;
    }
}

// ============================================================================
// 6. ADMIN KPI STATS (FOR MASTER-ADMIN)
// ============================================================================

pub async fn admin_kpi_handler(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, None).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let admins = state.cached_admins.read().await.clone();
    let reports: Vec<PlayerReportTicket> = load_vec_kv(&state, KV_KEY_REPORTS).await;
    let warnings: Vec<PlayerWarningRecord> = load_vec_kv(&state, KV_KEY_WARNINGS).await;

    let mut bans_by_admin: HashMap<String, i64> = HashMap::new();
    let mut comments_by_admin: HashMap<String, i64> = HashMap::new();

    if let Some(pool) = state.db_pool.read().await.clone() {
        if let Ok(rows) = sqlx::query(
            "SELECT `banned_by`, COUNT(*) AS cnt FROM `player_bans` GROUP BY `banned_by`",
        )
        .fetch_all(&pool)
        .await
        {
            for r in rows {
                let name: String = r.try_get("banned_by").unwrap_or_default();
                let cnt: i64 = r.try_get("cnt").unwrap_or(0);
                bans_by_admin.insert(name.to_lowercase(), cnt);
            }
        }
        if let Ok(rows) = sqlx::query(
            "SELECT `author_name`, COUNT(*) AS cnt FROM `player_comments` GROUP BY `author_name`",
        )
        .fetch_all(&pool)
        .await
        {
            for r in rows {
                let name: String = r.try_get("author_name").unwrap_or_default();
                let cnt: i64 = r.try_get("cnt").unwrap_or(0);
                comments_by_admin.insert(name.to_lowercase(), cnt);
            }
        }
    }

    let kpi: Vec<Value> = admins
        .iter()
        .map(|a| {
            let key = a.nickname.to_lowercase();
            let bans = bans_by_admin.get(&key).copied().unwrap_or(0);
            let comments = comments_by_admin.get(&key).copied().unwrap_or(0);
            let warns = warnings
                .iter()
                .filter(|w| w.issued_by.eq_ignore_ascii_case(&a.nickname))
                .count() as i64;
            let resolved = reports
                .iter()
                .filter(|r| {
                    r.resolved_by
                        .as_deref()
                        .map(|n| n.eq_ignore_ascii_case(&a.nickname))
                        .unwrap_or(false)
                })
                .count() as i64;
            json!({
                "id": a.id,
                "nickname": a.nickname,
                "role": a.role,
                "lastActiveAt": a.last_active_at,
                "bansCount": bans,
                "commentsCount": comments,
                "warningsCount": warns,
                "reportsResolved": resolved,
                "totalScore": bans * 3 + resolved * 4 + warns * 2 + comments,
            })
        })
        .collect();

    Json(json!({ "success": true, "items": kpi })).into_response()
}

// ============================================================================
// 7. GLOBAL BAN SYNC ACROSS ALL ACTIVE SERVERS
// ============================================================================

pub async fn global_ban_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let admin = match require_admin(&state, &headers, None).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };
    let guid = body.get("guid").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let minutes = body.get("minutes").and_then(|v| v.as_i64()).unwrap_or(0).max(0);
    let reason = body.get("reason").and_then(|v| v.as_str()).unwrap_or("Глобальный бан").trim().to_string();
    if guid.is_empty() {
        return Json(json!({ "success": false, "error": "GUID обязателен для глобального бана" })).into_response();
    }

    let servers = if let Some(pool) = state.db_pool.read().await.clone() {
        load_servers_from_sql(&pool).await.unwrap_or_default()
    } else {
        Vec::new()
    };

    let cmd = format!("addBan {guid} {minutes} {reason}");
    let mut results = Vec::new();
    let mut ok_count = 0usize;
    for srv in servers.into_iter().filter(|s| s.enabled && s.rcon_port > 0) {
        match execute_rcon_on_server(&state, &srv, &cmd).await {
            Ok(out) => {
                ok_count += 1;
                results.push(json!({ "serverId": srv.id, "serverName": srv.name, "ok": true, "output": out }));
            }
            Err(e) => {
                results.push(json!({ "serverId": srv.id, "serverName": srv.name, "ok": false, "error": e }));
            }
        }
    }

    dispatch_webhook_event(
        state.clone(),
        WebhookEventKind::Ban,
        format!("🌐 Глобальный бан на все серверы ({ok_count} шт.)"),
        format!("GUID: {guid}\nПричина: {reason}\nВыдал: {}", admin.nickname),
        0xDC2626,
    );

    Json(json!({
        "success": ok_count > 0,
        "syncedCount": ok_count,
        "results": results
    }))
    .into_response()
}
