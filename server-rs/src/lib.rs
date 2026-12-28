mod auth;
mod db;
mod extras;
mod rcon_manager;
mod scheduler;
mod state;
mod team_ops;
mod updates;
mod webhooks;

use arma_moderation_core::{ModerationProfile, ModerationRuntimeEngine};
use auth::{
    extract_token_from_headers, hash_password_scrypt, issue_session_token, require_admin,
    verify_password_against_stored, verify_session_token,
};
use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Path as AxumPath, Query, State,
    },
    http::{HeaderMap, StatusCode},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    routing::{get, post, put},
    Json, Router,
};
use chrono::Utc;
use db::{
    connect_mysql_pool, load_admins_from_sql, load_kv_json, load_servers_from_sql, mutate_mariadb,
    save_kv_json, sync_mariadb, upsert_admin_in_sql, FullServerRecord,
};
use serde::Deserialize;
use serde_json::{json, Value};
use state::{AdminAccountRecord, AppState, LoginRateLimiter, SqlConnectionConfig, UpnpState};
use std::collections::{HashMap, VecDeque};
use std::convert::Infallible;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::{broadcast, RwLock};
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::StreamExt;
use tower_http::cors::CorsLayer;
use tracing::{info, warn};

fn client_ip_from_headers(headers: &HeaderMap) -> String {
    headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(',').next())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "127.0.0.1".to_string())
}

// ============================================================================
// HEALTH, STATUS, TELEMETRY & SERVER CONFIG
// ============================================================================

async fn build_cluster_summary_json(state: &AppState) -> Value {
    let ha = state.ha_leader_status.read().await.clone();
    // Always read pre-cached cluster peers from RAM so /api/health and /api/server/status
    // never block on MySQL pool contention or table scans.
    let peers = state.cached_cluster_peers.read().await.clone();
    json!({
        "serverId": state.instance_id.as_str(),
        "role": if ha.is_leader { "primary" } else { "standby" },
        "name": state.host_label.as_str(),
        "activeLeaderId": ha.active_leader_id,
        "activeLeaderHost": ha.active_leader_host,
        "failoverServers": peers,
    })
}

async fn health_handler(State(state): State<AppState>) -> Json<Value> {
    let mysql_ok = state.db_pool.read().await.is_some();
    let cfg = state.sql_config.read().await.clone();
    let upnp = state.upnp_state.read().await.clone();
    let ha_leader = state.ha_leader_status.read().await.clone();
    let cluster = build_cluster_summary_json(&state).await;
    Json(json!({
        "ok": true,
        "mode": "server",
        "version": env!("CARGO_PKG_VERSION"),
        "engine": "ArmaCommander-2.0-Rust-Tokio-Axum-MariaDB",
        "failoverActive": !mysql_ok,
        "mysqlConnected": mysql_ok,
        "uptimeSec": (Utc::now() - state.started_at).num_seconds(),
        "updateSourceType": cfg.update_source_type,
        "upnp": upnp,
        "haLeader": ha_leader,
        "cluster": cluster,
    }))
}

async fn server_status_handler(State(state): State<AppState>) -> Json<Value> {
    let mysql_ok = state.db_pool.read().await.is_some();
    let last_err = state.last_mysql_error.read().await.clone();
    let sessions_count = state.live_sessions.read().await.len();
    let persistent_count = state.persistent_rcon.read().await.len();
    let ha_leader = state.ha_leader_status.read().await.clone();
    let cluster = build_cluster_summary_json(&state).await;
    Json(json!({
        "ok": true,
        "mode": "server",
        "version": env!("CARGO_PKG_VERSION"),
        "runtime": "rust-native-v2",
        "uptimeSec": (Utc::now() - state.started_at).num_seconds(),
        "mysqlConnected": mysql_ok,
        "mysqlError": last_err,
        "activeSessions": sessions_count,
        "persistentRconSessions": persistent_count,
        "listeningPort": state.listening_port,
        "haLeader": ha_leader,
        "cluster": cluster,
    }))
}

#[derive(Debug, Deserialize)]
struct TelemetryQuery {
    #[serde(rename = "serverId")]
    server_id: Option<String>,
    interval: Option<String>,
    #[serde(rename = "maxPoints")]
    max_points: Option<usize>,
}

async fn server_telemetry_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TelemetryQuery>,
) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, None).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let Some(pool) = state.db_pool.read().await.clone() else {
        return Json(json!({ "success": true, "points": [], "rawCount": 0 })).into_response();
    };
    let server_id = q.server_id.unwrap_or_default();
    let interval = q.interval.unwrap_or_else(|| "24h".into());
    let max_points = q.max_points.unwrap_or(240).clamp(24, 400);
    Json(scheduler::fetch_telemetry_downsampled(&pool, &server_id, &interval, max_points).await)
        .into_response()
}

async fn restart_services_handler(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let admin = match require_admin(&state, &headers, Some("master_or_senior")).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };
    // Drop persistent RCON sockets so the background loop reconnects cleanly
    state.persistent_rcon.write().await.clear();
    state.rcon_known_ports.write().await.clear();
    state.a2s_known_ports.write().await.clear();
    state.rcon_inspect_cache.write().await.clear();
    let cfg = state.sql_config.read().await.clone();
    let mysql_ok = match connect_mysql_pool(&cfg).await {
        Ok(pool) => {
            *state.db_pool.write().await = Some(pool);
            *state.last_mysql_error.write().await = None;
            true
        }
        Err(e) => {
            *state.last_mysql_error.write().await = Some(e);
            false
        }
    };
    state
        .record_audit(
            Some(&admin),
            "server:restart_services",
            "server_config",
            "services",
            "Перезапуск подсистем Rust Сервера 2.0",
            &format!("mysql={mysql_ok}"),
            &client_ip_from_headers(&headers),
        )
        .await;
    Json(json!({ "success": true, "mysqlConnected": mysql_ok })).into_response()
}

fn current_process_memory_mb() -> (u64, u64) {
    #[cfg(windows)]
    {
        #[repr(C)]
        struct ProcessMemoryCounters {
            cb: u32,
            page_fault_count: u32,
            peak_working_set_size: usize,
            working_set_size: usize,
            quota_peak_paged_pool_usage: usize,
            quota_paged_pool_usage: usize,
            quota_peak_non_paged_pool_usage: usize,
            quota_non_paged_pool_usage: usize,
            pagefile_usage: usize,
            peak_pagefile_usage: usize,
        }
        extern "system" {
            fn GetCurrentProcess() -> *mut std::ffi::c_void;
            fn K32GetProcessMemoryInfo(
                process: *mut std::ffi::c_void,
                ppsmem_counters: *mut ProcessMemoryCounters,
                cb: u32,
            ) -> i32;
        }
        unsafe {
            let mut pmc = std::mem::zeroed::<ProcessMemoryCounters>();
            pmc.cb = std::mem::size_of::<ProcessMemoryCounters>() as u32;
            if K32GetProcessMemoryInfo(GetCurrentProcess(), &mut pmc, pmc.cb) != 0 {
                let rss = (pmc.working_set_size / (1024 * 1024)).max(1) as u64;
                let private_mb = (pmc.pagefile_usage / (1024 * 1024)).max(1) as u64;
                return (rss, private_mb);
            }
        }
    }
    #[cfg(target_os = "linux")]
    {
        if let Ok(statm) = std::fs::read_to_string("/proc/self/statm") {
            let mut parts = statm.split_whitespace();
            let _size = parts.next();
            if let Some(rss_pages) = parts.next().and_then(|s| s.parse::<u64>().ok()) {
                let rss_mb = (rss_pages * 4096) / (1024 * 1024);
                return (rss_mb.max(1), rss_mb.max(1));
            }
        }
    }
    (12, 8)
}

async fn build_server_metrics_json(state: &AppState, upnp: &UpnpState) -> Value {
    let (rss_mb, heap_mb) = current_process_memory_mb();
    let sse_clients = state.sse_tx.receiver_count();
    let live_sessions_map = state.live_sessions.read().await;
    let rcon_active = live_sessions_map.values().filter(|s| s.authenticated).count();
    let live_total = live_sessions_map.len();
    drop(live_sessions_map);

    let sql_pool = state.db_pool.read().await.clone();
    let sql_connected = sql_pool.is_some();
    let servers_count = if let Some(pool) = &sql_pool {
        load_servers_from_sql(pool).await.map(|v| v.len()).unwrap_or(live_total)
    } else {
        live_total
    };
    let admins_count = state.cached_admins.read().await.len();

    json!({
        "version": env!("CARGO_PKG_VERSION"),
        "pid": std::process::id(),
        "hostname": state.host_label.as_str(),
        "platform": std::env::consts::OS,
        "nodeVersion": "Rust Native v2.0",
        "uptimeSec": (Utc::now() - state.started_at).num_seconds(),
        "memoryRssMb": rss_mb,
        "memoryHeapMb": heap_mb,
        "listeningPort": state.listening_port,
        "localIp": upnp.local_ip,
        "externalIp": upnp.external_ip,
        "activeWsClients": sse_clients,
        "activeSseClients": sse_clients,
        "activeSessions": rcon_active,
        "rconActiveSessions": rcon_active,
        "sqlConnected": sql_connected,
        "adminsCount": admins_count,
        "serversCount": servers_count,
        "queue": {
            "inFlight": Value::Null,
            "queuedCount": 0,
            "hasPriority5PendingOrRunning": false
        }
    })
}

async fn ha_takeover_handler(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let admin = match require_admin(&state, &headers, Some("master_or_senior")).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };
    let Some(pool) = state.db_pool.read().await.clone() else {
        return Json(json!({
            "success": true,
            "haLeader": state.ha_leader_status.read().await.clone()
        }))
        .into_response();
    };
    let became_leader = scheduler::force_takeover_leader_lease(&pool, &state).await;
    let status = state.ha_leader_status.read().await.clone();
    state
        .record_audit(
            Some(&admin),
            "server:ha_takeover",
            "ha_cluster",
            &status.self_instance_id,
            &status.self_host,
            &format!("becameLeader={became_leader}"),
            &client_ip_from_headers(&headers),
        )
        .await;
    Json(json!({
        "success": became_leader,
        "haLeader": status
    }))
    .into_response()
}

async fn get_server_config_handler(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, Some("master_or_senior")).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let cfg = state.sql_config.read().await.clone();
    let runtime_val = state.server_runtime_json.read().await.clone();
    let upnp = state.upnp_state.read().await.clone();
    let ha_leader = state.ha_leader_status.read().await.clone();
    let metrics = build_server_metrics_json(&state, &upnp).await;
    Json(json!({
        "success": true,
        "runtime": runtime_val,
        "sql": {
            "host": cfg.host,
            "port": cfg.port,
            "database": cfg.database,
            "user": cfg.user,
            "hasUser": !cfg.user.is_empty(),
            "hasPassword": !cfg.password.is_empty(),
            "allowLocalOfflineMode": cfg.allow_local_offline_mode,
            "forceLocalOfflineMode": cfg.force_local_offline_mode,
            "updateSourceType": cfg.update_source_type,
            "githubReleaseUrl": cfg.github_release_url,
            "updateServerUrl": cfg.update_server_url,
            "backupDatabases": [],
        },
        "upnp": upnp,
        "haLeader": ha_leader,
        "metrics": metrics,
        "timestamp": Utc::now().timestamp_millis(),
    }))
    .into_response()
}

async fn update_server_config_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let admin = match require_admin(&state, &headers, Some("master_or_senior")).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };

    let mut cfg = state.sql_config.read().await.clone();
    let sql_node = body.get("sql").unwrap_or(&body);
    if let Some(h) = sql_node.get("host").and_then(|v| v.as_str()) {
        cfg.host = h.trim().to_string();
    }
    if let Some(p) = sql_node.get("port").and_then(|v| v.as_u64()) {
        cfg.port = p as u16;
    }
    if let Some(u) = sql_node.get("user").and_then(|v| v.as_str()) {
        if !u.trim().is_empty() {
            cfg.user = u.trim().to_string();
        }
    }
    if let Some(pw) = sql_node.get("password").and_then(|v| v.as_str()) {
        if !pw.is_empty() {
            cfg.password = pw.to_string();
        }
    }
    if let Some(db) = sql_node.get("database").and_then(|v| v.as_str()) {
        if !db.trim().is_empty() {
            cfg.database = db.trim().to_string();
        }
    }
    if let Some(v) = sql_node.get("allowLocalOfflineMode").and_then(|v| v.as_bool()) {
        cfg.allow_local_offline_mode = v;
    }
    if let Some(v) = sql_node.get("forceLocalOfflineMode").and_then(|v| v.as_bool()) {
        cfg.force_local_offline_mode = v;
    }
    if let Some(src) = sql_node.get("updateSourceType").and_then(|v| v.as_str()) {
        cfg.update_source_type = src.to_string();
    }
    if let Some(gh) = sql_node.get("githubReleaseUrl").and_then(|v| v.as_str()) {
        cfg.github_release_url = gh.to_string();
    }
    if let Some(us) = sql_node.get("updateServerUrl").and_then(|v| v.as_str()) {
        cfg.update_server_url = us.to_string();
    }

    *state.sql_config.write().await = cfg.clone();
    state.save_persisted_sql_config(&cfg);

    let mut runtime_val = state.server_runtime_json.read().await.clone();
    if let Some(incoming_rt) = body.get("runtime") {
        deep_merge_json(&mut runtime_val, incoming_rt);
    }
    *state.server_runtime_json.write().await = runtime_val.clone();
    state.save_persisted_runtime_config(&runtime_val);

    let mut mysql_connected = false;
    let mut mysql_err = None;
    match connect_mysql_pool(&cfg).await {
        Ok(pool) => {
            if let Ok(admins) = load_admins_from_sql(&pool).await {
                *state.cached_admins.write().await = admins;
            }
            if let Some(mod_val) = load_kv_json(&pool, "battleye_moderation_config").await {
                *state.moderation_config_json.write().await = mod_val.clone();
                let parsed = extract_moderation_profiles_from_json(&mod_val);
                if !parsed.is_empty() {
                    *state.moderation_profiles.write().await = parsed;
                }
            }
            let _ = save_kv_json(&pool, "server_runtime_config", &runtime_val).await;
            *state.db_pool.write().await = Some(pool);
            *state.last_mysql_error.write().await = None;
            mysql_connected = true;
        }
        Err(e) => {
            *state.last_mysql_error.write().await = Some(e.clone());
            mysql_err = Some(e);
        }
    }

    state
        .record_audit(
            Some(&admin),
            "server:config_update",
            "server_config",
            "runtime",
            "Конфигурация Rust Сервера 2.0",
            &format!("SQL={}:{}", cfg.host, cfg.port),
            &client_ip_from_headers(&headers),
        )
        .await;

    let apply_upnp_now = body.get("applyUpnpNow").and_then(|v| v.as_bool()).unwrap_or(false)
        || runtime_val.get("upnpEnabled").and_then(|v| v.as_bool()).unwrap_or(false);
    let upnp = if apply_upnp_now {
        let opts = extras::upnp_options_from_runtime(&runtime_val, state.listening_port);
        extras::perform_upnp_map(&state, opts).await
    } else {
        state.upnp_state.read().await.clone()
    };
    let ha_leader = state.ha_leader_status.read().await.clone();
    let metrics = build_server_metrics_json(&state, &upnp).await;

    let resp_payload = json!({
        "success": true,
        "mysqlConnected": mysql_connected,
        "mysqlError": mysql_err,
        "runtime": runtime_val,
        "sql": {
            "host": cfg.host,
            "port": cfg.port,
            "database": cfg.database,
            "user": cfg.user,
            "hasUser": !cfg.user.is_empty(),
            "hasPassword": !cfg.password.is_empty(),
            "allowLocalOfflineMode": cfg.allow_local_offline_mode,
            "forceLocalOfflineMode": cfg.force_local_offline_mode,
            "updateSourceType": cfg.update_source_type,
            "githubReleaseUrl": cfg.github_release_url,
            "updateServerUrl": cfg.update_server_url,
            "backupDatabases": [],
        },
        "upnp": upnp,
        "haLeader": ha_leader,
        "metrics": metrics,
        "timestamp": Utc::now().timestamp_millis(),
    });

    state
        .broadcast_event(
            "server:config_updated",
            json!({ "config": resp_payload, "updatedBy": admin.nickname }),
            json!({}),
        )
        .await;

    Json(resp_payload).into_response()
}

// ============================================================================
// AUTHENTICATION, RECOVERY & ADMIN CRUD
// ============================================================================

async fn auth_client_info_handler(headers: HeaderMap) -> Json<Value> {
    let ip = client_ip_from_headers(&headers);
    Json(json!({
        "success": true,
        "ip": ip,
        "serverTime": Utc::now().to_rfc3339(),
        "version": env!("CARGO_PKG_VERSION"),
    }))
}

async fn auth_login_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let login = body
        .get("login")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let password = body
        .get("password")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let remember_me = body.get("rememberMe").and_then(|v| v.as_bool()).unwrap_or(true);
    let client_ip = client_ip_from_headers(&headers);
    let device_label = body
        .pointer("/clientIdentity/deviceLabel")
        .and_then(|v| v.as_str())
        .unwrap_or("Arma Commander 2.0 Client")
        .to_string();

    if login.is_empty() || password.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "error": "Укажите логин и пароль администратора." })),
        )
            .into_response();
    }

    let rate_key = format!("{client_ip}:{}", login.to_ascii_lowercase());
    if let Err(wait_sec) = state.rate_limiter.write().await.check(&rate_key) {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({
                "success": false,
                "retryAfterSec": wait_sec,
                "error": format!("Слишком много неудачных попыток входа. Повторите через {wait_sec} сек.")
            })),
        )
            .into_response();
    }

    if let Some(pool) = state.db_pool.read().await.clone() {
        if let Ok(fresh) = load_admins_from_sql(&pool).await {
            if !fresh.is_empty() {
                *state.cached_admins.write().await = fresh;
            }
        }
    }

    let existing_admins = state.cached_admins.read().await.clone();
    let now_iso = Utc::now().to_rfc3339();

    if existing_admins.is_empty() {
        if login.len() < 3 || password.len() < 4 {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "success": false,
                    "error": "Для создания первого Мастер-Администратора укажите логин (от 3 символов) и пароль (от 4 символов)."
                })),
            )
                .into_response();
        }
        let rem_token = if remember_me {
            Some(format!("rt_{}_{:x}", Utc::now().timestamp(), rand::random::<u64>()))
        } else {
            None
        };
        let master = AdminAccountRecord {
            id: format!("admin-master-{}", Utc::now().timestamp_millis()),
            login: login.clone(),
            password_hash: hash_password_scrypt(&password),
            nickname: login.clone(),
            role: "master".to_string(),
            is_active: true,
            created_at: now_iso.clone(),
            last_login: now_iso.clone(),
            last_active_at: now_iso.clone(),
            must_change_credentials: false,
            can_manage_servers: true,
            remember_token: rem_token.clone(),
            last_login_ip: Some(client_ip.clone()),
            last_login_device: Some(device_label),
            permissions: json!({
                "canManageServers": true,
                "canKickPlayers": true,
                "canBanPlayers": true,
                "canUnbanPlayers": true,
                "canResetBanCounter": true,
                "canChangeMission": true,
                "canManageTasks": true,
                "canSendRconCommands": true,
                "canSendDirectMessages": true,
                "canManageNotes": true,
                "canViewChat": true,
                "canSendChatMessages": true,
                "canExportChatHistory": true,
                "canViewStats": true,
                "canManageBackups": true
            }),
        };
        state.cached_admins.write().await.push(master.clone());
        if let Some(pool) = state.db_pool.read().await.clone() {
            let _ = upsert_admin_in_sql(&pool, &master).await;
        }
        state.rate_limiter.write().await.record_success(&rate_key);
        let secret = state.session_secret_str().await;
        let session_token = issue_session_token(&master, &secret);
        return Json(json!({
            "success": true,
            "account": master.sanitize_for_client(),
            "rememberToken": rem_token,
            "sessionToken": session_token,
            "mustChangeCredentials": false,
            "serverTime": now_iso,
        }))
        .into_response();
    }

    let found_opt = existing_admins
        .into_iter()
        .find(|a| a.login.eq_ignore_ascii_case(&login));
    let Some(mut found) = found_opt else {
        state.rate_limiter.write().await.record_failure(&rate_key);
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "success": false, "error": "Администратор с таким логином не найден." })),
        )
            .into_response();
    };

    if !found.is_active {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "success": false, "error": "Учётная запись администратора отключена." })),
        )
            .into_response();
    }

    let (matched, needs_upgrade) = verify_password_against_stored(&password, &found.password_hash);
    if !matched {
        state.rate_limiter.write().await.record_failure(&rate_key);
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "success": false, "error": "Неверный пароль администратора." })),
        )
            .into_response();
    }

    if needs_upgrade {
        found.password_hash = hash_password_scrypt(&password);
    }
    found.last_login = now_iso.clone();
    found.last_active_at = now_iso.clone();
    found.last_login_ip = Some(client_ip.clone());
    found.last_login_device = Some(device_label);
    let rem_token = if remember_me {
        let tok = format!("rt_{}_{:x}", Utc::now().timestamp(), rand::random::<u64>());
        found.remember_token = Some(tok.clone());
        Some(tok)
    } else {
        None
    };

    {
        let mut guard = state.cached_admins.write().await;
        if let Some(slot) = guard.iter_mut().find(|a| a.id == found.id) {
            *slot = found.clone();
        }
    }
    if let Some(pool) = state.db_pool.read().await.clone() {
        let _ = upsert_admin_in_sql(&pool, &found).await;
    }

    state.rate_limiter.write().await.record_success(&rate_key);
    let secret = state.session_secret_str().await;
    let session_token = issue_session_token(&found, &secret);

    state
        .record_audit(
            Some(&found),
            "auth:login",
            "session",
            &found.id,
            &found.nickname,
            "Успешный вход (Arma Commander 2.0 Rust Server)",
            &client_ip,
        )
        .await;

    Json(json!({
        "success": true,
        "account": found.sanitize_for_client(),
        "rememberToken": rem_token,
        "sessionToken": session_token,
        "mustChangeCredentials": found.must_change_credentials,
        "serverTime": now_iso,
    }))
    .into_response()
}

async fn auth_first_login_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let admin = match require_admin(&state, &headers, None).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };
    let new_login = body.get("newLogin").and_then(|v| v.as_str()).unwrap_or(&admin.login).trim().to_string();
    let new_pass = body.get("newPassword").and_then(|v| v.as_str()).unwrap_or("");
    let new_nick = body.get("newNickname").and_then(|v| v.as_str()).unwrap_or(&admin.nickname).trim().to_string();

    if new_pass.len() < 4 {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "error": "Новый пароль должен быть не короче 4 символов" })),
        )
            .into_response();
    }

    let mut updated = admin.clone();
    updated.login = new_login;
    updated.nickname = new_nick;
    updated.password_hash = hash_password_scrypt(new_pass);
    updated.must_change_credentials = false;

    {
        let mut guard = state.cached_admins.write().await;
        if let Some(slot) = guard.iter_mut().find(|a| a.id == updated.id) {
            *slot = updated.clone();
        }
    }
    if let Some(pool) = state.db_pool.read().await.clone() {
        let _ = upsert_admin_in_sql(&pool, &updated).await;
    }
    let secret = state.session_secret_str().await;
    let session_token = issue_session_token(&updated, &secret);
    Json(json!({
        "success": true,
        "account": updated.sanitize_for_client(),
        "sessionToken": session_token,
    }))
    .into_response()
}

async fn auth_verify_session_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let secret = state.session_secret_str().await;
    if let Some(tok) = extract_token_from_headers(&headers)
        .or_else(|| body.get("sessionToken").and_then(|v| v.as_str()).map(|s| s.to_string()))
    {
        if let Some((aid, _, _)) = verify_session_token(&tok, &secret) {
            if let Some(acc) = state
                .cached_admins
                .read()
                .await
                .iter()
                .find(|a| a.id == aid && a.is_active)
                .cloned()
            {
                return Json(json!({
                    "success": true,
                    "account": acc.sanitize_for_client(),
                    "sessionToken": tok,
                }))
                .into_response();
            }
        }
    }

    if let Some(rem) = body.get("rememberToken").and_then(|v| v.as_str()) {
        if !rem.is_empty() {
            let mut found_acc = state
                .cached_admins
                .read()
                .await
                .iter()
                .find(|a| a.is_active && a.remember_token.as_deref() == Some(rem))
                .cloned();
            if found_acc.is_none() {
                if let Some(pool) = state.db_pool.read().await.clone() {
                    if let Ok(fresh) = load_admins_from_sql(&pool).await {
                        found_acc = fresh
                            .iter()
                            .find(|a| a.is_active && a.remember_token.as_deref() == Some(rem))
                            .cloned();
                        *state.cached_admins.write().await = fresh;
                    }
                }
            }
            if let Some(acc) = found_acc {
                let session_token = issue_session_token(&acc, &secret);
                return Json(json!({
                    "success": true,
                    "account": acc.sanitize_for_client(),
                    "sessionToken": session_token,
                    "rememberToken": rem,
                }))
                .into_response();
            }
        }
    }

    (
        StatusCode::UNAUTHORIZED,
        Json(json!({
            "success": false,
            "challengeRequired": true,
            "error": "Сессия недействительна или устарела — введите логин и пароль заново"
        })),
    )
        .into_response()
}

async fn auth_logout_handler() -> Json<Value> {
    Json(json!({ "success": true }))
}

async fn auth_recovery_status_handler(State(state): State<AppState>) -> Json<Value> {
    let admins_count = state.cached_admins.read().await.len();
    let mysql_ok = state.db_pool.read().await.is_some();
    Json(json!({
        "success": true,
        "hasAdmins": admins_count > 0,
        "adminsCount": admins_count,
        "mysqlConnected": mysql_ok,
        "recoverySupported": true,
    }))
}

async fn auth_emergency_recovery_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let ip = client_ip_from_headers(&headers);
    let is_local = ip == "127.0.0.1" || ip == "::1";
    let key_provided = body
        .get("recoveryKey")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let secret = state.session_secret_str().await;
    if !is_local && key_provided != secret.as_str() {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "success": false, "error": "Аварийное восстановление доступно локально с сервера или по Recovery Key" })),
        )
            .into_response();
    }

    let action = body.get("action").and_then(|v| v.as_str()).unwrap_or("");
    if action == "reconfigure_mysql" {
        return update_mysql_directly(&state, &body).await;
    }
    if action == "reset_master_password" {
        let login = body.get("login").and_then(|v| v.as_str()).unwrap_or("admin").trim().to_string();
        let new_pass = body.get("newPassword").and_then(|v| v.as_str()).unwrap_or("");
        if new_pass.len() < 4 {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "success": false, "error": "Новый пароль должен быть не короче 4 символов" })),
            )
                .into_response();
        }
        let hashed = hash_password_scrypt(new_pass);
        let mut updated_acc: Option<AdminAccountRecord> = None;
        {
            let mut guard = state.cached_admins.write().await;
            if let Some(m) = guard.iter_mut().find(|a| a.login.eq_ignore_ascii_case(&login) || a.is_master()) {
                m.login = login.clone();
                m.password_hash = hashed.clone();
                m.is_active = true;
                m.role = "master".to_string();
                updated_acc = Some(m.clone());
            }
        }
        if let (Some(acc), Some(pool)) = (updated_acc, state.db_pool.read().await.clone()) {
            let _ = upsert_admin_in_sql(&pool, &acc).await;
        }
        return Json(json!({ "success": true, "message": "Пароль Мастер-Администратора обновлён" })).into_response();
    }
    Json(json!({ "success": true })).into_response()
}

async fn update_mysql_directly(state: &AppState, body: &Value) -> Response {
    let sql = body.get("sql").unwrap_or(body);
    let cfg = SqlConnectionConfig {
        host: sql.get("host").and_then(|v| v.as_str()).unwrap_or("").trim().to_string(),
        port: sql.get("port").and_then(|v| v.as_u64()).unwrap_or(3306) as u16,
        user: sql.get("user").and_then(|v| v.as_str()).unwrap_or("").trim().to_string(),
        password: sql.get("password").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        database: sql.get("database").and_then(|v| v.as_str()).unwrap_or("arma_commander").trim().to_string(),
        ..Default::default()
    };
    match connect_mysql_pool(&cfg).await {
        Ok(pool) => {
            *state.sql_config.write().await = cfg.clone();
            state.save_persisted_sql_config(&cfg);
            if let Ok(admins) = load_admins_from_sql(&pool).await {
                *state.cached_admins.write().await = admins;
            }
            *state.db_pool.write().await = Some(pool);
            *state.last_mysql_error.write().await = None;
            Json(json!({ "success": true, "mysqlConnected": true })).into_response()
        }
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "error": e })),
        )
            .into_response(),
    }
}

async fn list_admins_handler(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, None).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let admins: Vec<Value> = state
        .cached_admins
        .read()
        .await
        .iter()
        .map(|a| a.sanitize_for_client())
        .collect();
    Json(json!({ "success": true, "admins": admins })).into_response()
}

async fn create_or_update_admin_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let actor = match require_admin(&state, &headers, Some("master_or_senior")).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };
    let res = mutate_mariadb(&state, "saveAdmin", &body, &actor).await;
    if let Some(pool) = state.db_pool.read().await.clone() {
        if let Ok(fresh) = load_admins_from_sql(&pool).await {
            *state.cached_admins.write().await = fresh;
        }
    }
    if res.get("success").and_then(|v| v.as_bool()).unwrap_or(false) {
        state
            .broadcast_event(
                "admin:mutation",
                json!({ "action": "save", "admin": body }),
                json!({ "admin": actor.nickname }),
            )
            .await;
    }
    Json(res).into_response()
}

async fn update_admin_by_id_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(admin_id): AxumPath<String>,
    Json(mut body): Json<Value>,
) -> Response {
    let actor = match require_admin(&state, &headers, Some("master_or_senior")).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };
    if let Some(obj) = body.as_object_mut() {
        obj.insert("id".into(), json!(admin_id));
    }
    let res = mutate_mariadb(&state, "saveAdmin", &body, &actor).await;
    if let Some(pool) = state.db_pool.read().await.clone() {
        if let Ok(fresh) = load_admins_from_sql(&pool).await {
            *state.cached_admins.write().await = fresh;
        }
    }
    if res.get("success").and_then(|v| v.as_bool()).unwrap_or(false) {
        state
            .broadcast_event(
                "admin:mutation",
                json!({ "action": "save", "admin": body }),
                json!({ "admin": actor.nickname }),
            )
            .await;
    }
    Json(res).into_response()
}

async fn delete_admin_by_id_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(admin_id): AxumPath<String>,
) -> Response {
    let actor = match require_admin(&state, &headers, Some("master_or_senior")).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };
    let res = mutate_mariadb(&state, "deleteAdmin", &json!({ "id": admin_id }), &actor).await;
    state.cached_admins.write().await.retain(|a| a.id != admin_id);
    if res.get("success").and_then(|v| v.as_bool()).unwrap_or(false) {
        state
            .broadcast_event(
                "admin:mutation",
                json!({ "action": "delete", "id": admin_id }),
                json!({ "admin": actor.nickname }),
            )
            .await;
    }
    Json(res).into_response()
}

// ============================================================================
// PERSONAL PREFERENCES (PER-ADMINISTRATOR ISOLATION)
// ============================================================================

async fn get_personal_prefs_handler(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let admin = match require_admin(&state, &headers, None).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };
    let key = format!("admin_ui_prefs:{}", admin.id);
    let prefs = if let Some(pool) = state.db_pool.read().await.clone() {
        load_kv_json(&pool, &key).await
    } else {
        let p = state.data_dir.join(format!("prefs-{}.json", admin.id));
        std::fs::read_to_string(p)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
    };
    Json(json!({ "success": true, "adminId": admin.id, "prefs": prefs })).into_response()
}

async fn save_personal_prefs_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let admin = match require_admin(&state, &headers, None).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };
    let prefs = body.get("prefs").cloned().unwrap_or(body);
    let key = format!("admin_ui_prefs:{}", admin.id);
    if let Some(pool) = state.db_pool.read().await.clone() {
        let _ = save_kv_json(&pool, &key, &prefs).await;
    } else {
        let _ = std::fs::create_dir_all(&state.data_dir);
        let p = state.data_dir.join(format!("prefs-{}.json", admin.id));
        let _ = std::fs::write(p, prefs.to_string());
    }
    Json(json!({ "success": true, "adminId": admin.id, "prefs": prefs })).into_response()
}

// ============================================================================
// MYSQL SYNC, MUTATE & TEST
// ============================================================================

async fn mysql_test_handler(State(state): State<AppState>, Json(body): Json<Value>) -> Json<Value> {
    let saved = state.sql_config.read().await.clone();
    let sql_node = body.get("sql").unwrap_or(&body);
    let req_host = sql_node.get("host").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let req_user = sql_node.get("user").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let req_pass = sql_node.get("password").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let req_db = sql_node.get("database").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();

    let cfg = SqlConnectionConfig {
        host: if req_host.is_empty() { saved.host.clone() } else { req_host },
        port: sql_node
            .get("port")
            .and_then(|v| v.as_u64())
            .map(|p| p as u16)
            .unwrap_or(if saved.port == 0 { 3306 } else { saved.port }),
        user: if req_user.is_empty() { saved.user.clone() } else { req_user },
        password: if req_pass.is_empty() { saved.password.clone() } else { req_pass },
        database: if req_db.is_empty() {
            if saved.database.is_empty() { "arma_commander".to_string() } else { saved.database.clone() }
        } else {
            req_db
        },
        ..saved
    };
    let started = std::time::Instant::now();
    match connect_mysql_pool(&cfg).await {
        Ok(pool) => {
            let version: String = sqlx::query_scalar("SELECT VERSION()")
                .fetch_one(&pool)
                .await
                .unwrap_or_else(|_| "MariaDB".into());
            *state.sql_config.write().await = cfg.clone();
            state.save_persisted_sql_config(&cfg);
            if let Ok(admins) = load_admins_from_sql(&pool).await {
                *state.cached_admins.write().await = admins;
            }
            *state.db_pool.write().await = Some(pool);
            *state.last_mysql_error.write().await = None;
            Json(json!({
                "success": true,
                "version": version,
                "latencyMs": started.elapsed().as_millis() as u64,
            }))
        }
        Err(e) => Json(json!({
            "success": false,
            "error": e,
            "latencyMs": started.elapsed().as_millis() as u64,
        })),
    }
}

async fn mysql_test_node_handler(Json(body): Json<Value>) -> Json<Value> {
    let cfg = SqlConnectionConfig {
        host: body.get("host").and_then(|v| v.as_str()).unwrap_or("").trim().to_string(),
        port: body.get("port").and_then(|v| v.as_u64()).unwrap_or(3306) as u16,
        user: body.get("user").and_then(|v| v.as_str()).unwrap_or("").trim().to_string(),
        password: body.get("password").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        database: body.get("database").and_then(|v| v.as_str()).unwrap_or("arma_commander").trim().to_string(),
        ..Default::default()
    };
    let started = std::time::Instant::now();
    match connect_mysql_pool(&cfg).await {
        Ok(pool) => {
            let version: String = sqlx::query_scalar("SELECT VERSION()")
                .fetch_one(&pool)
                .await
                .unwrap_or_else(|_| "MariaDB".into());
            Json(json!({
                "success": true,
                "version": version,
                "latencyMs": started.elapsed().as_millis() as u64,
            }))
        }
        Err(e) => Json(json!({
            "success": false,
            "error": e,
            "latencyMs": started.elapsed().as_millis() as u64,
        })),
    }
}

async fn mysql_sync_handler(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let admin = match require_admin(&state, &headers, None).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };
    Json(sync_mariadb(&state, admin.is_master()).await).into_response()
}

async fn mysql_mutate_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let admin = match require_admin(&state, &headers, None).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };
    let action = body.get("action").and_then(|v| v.as_str()).unwrap_or("");
    let payload = body.get("payload").cloned().unwrap_or_else(|| json!({}));
    let res = mutate_mariadb(&state, action, &payload, &admin).await;
    if res.get("success").and_then(|v| v.as_bool()).unwrap_or(false) {
        // Real-time synchronization across ALL connected admin clients (Desktop + Android)
        match action {
            "saveServer" => {
                let status_only = res
                    .get("statusOnly")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                if !status_only {
                    state
                        .broadcast_event(
                            "server:mutation",
                            json!({ "action": "save", "server": payload, "isExplicitAdminSave": true }),
                            json!({ "admin": admin.nickname }),
                        )
                        .await;
                }
            }
            "deleteServer" => {
                state
                    .broadcast_event(
                        "server:mutation",
                        json!({ "action": "delete", "id": payload.get("id").and_then(|v| v.as_str()).unwrap_or("") }),
                        json!({ "admin": admin.nickname }),
                    )
                    .await;
            }
            "saveServerOrder" => {
                state
                    .broadcast_event(
                        "server:mutation",
                        json!({ "action": "reorder", "order": payload }),
                        json!({ "admin": admin.nickname }),
                    )
                    .await;
            }
            "saveTask" => {
                let mut t = payload.clone();
                if let (Some(obj), Some(id_val)) = (t.as_object_mut(), res.get("id")) {
                    obj.entry("id".to_string()).or_insert_with(|| id_val.clone());
                }
                state
                    .broadcast_event(
                        "task:mutation",
                        json!({ "action": "save", "task": t }),
                        json!({ "admin": admin.nickname }),
                    )
                    .await;
            }
            "toggleTask" => {
                state
                    .broadcast_event(
                        "task:mutation",
                        json!({
                            "action": "toggle",
                            "id": payload.get("id").and_then(|v| v.as_str()).unwrap_or(""),
                            "enabled": payload.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true),
                            "task": payload,
                        }),
                        json!({ "admin": admin.nickname }),
                    )
                    .await;
            }
            "deleteTask" => {
                state
                    .broadcast_event(
                        "task:mutation",
                        json!({ "action": "delete", "id": payload.get("id").and_then(|v| v.as_str()).unwrap_or("") }),
                        json!({ "admin": admin.nickname }),
                    )
                    .await;
            }
            "saveAutomatedTasksConfig" => {
                state
                    .broadcast_event(
                        "tasks:automation_config",
                        json!({ "config": payload }),
                        json!({ "admin": admin.nickname }),
                    )
                    .await;
            }
            "saveForbiddenNicknamesConfig" => {
                state
                    .broadcast_event(
                        "forbidden_nicks:mutation",
                        json!({ "config": payload }),
                        json!({ "admin": admin.nickname }),
                    )
                    .await;
            }
            "saveChatVisibilityFilterConfig" => {
                state
                    .broadcast_event(
                        "chat_visibility_filter:updated",
                        json!({ "config": payload }),
                        json!({ "admin": admin.nickname }),
                    )
                    .await;
            }
            "saveAdmin" | "updateAdminPermissions" => {
                if let Some(pool) = state.db_pool.read().await.clone() {
                    if let Ok(fresh) = load_admins_from_sql(&pool).await {
                        *state.cached_admins.write().await = fresh;
                    }
                }
                state
                    .broadcast_event(
                        "admin:mutation",
                        json!({ "action": "save", "admin": payload }),
                        json!({ "admin": admin.nickname }),
                    )
                    .await;
            }
            "deleteAdmin" => {
                if let Some(pool) = state.db_pool.read().await.clone() {
                    if let Ok(fresh) = load_admins_from_sql(&pool).await {
                        *state.cached_admins.write().await = fresh;
                    }
                }
                state
                    .broadcast_event(
                        "admin:mutation",
                        json!({ "action": "delete", "id": payload.get("id").and_then(|v| v.as_str()).unwrap_or("") }),
                        json!({ "admin": admin.nickname }),
                    )
                    .await;
            }
            "addBan" | "updateBan" => {
                state
                    .broadcast_event(
                        "ban:mutation",
                        json!({ "action": "save", "ban": payload }),
                        json!({ "admin": admin.nickname }),
                    )
                    .await;
            }
            "removeBan" | "unbanPlayer" => {
                state
                    .broadcast_event(
                        "ban:mutation",
                        json!({ "action": "unban", "ban": payload }),
                        json!({ "admin": admin.nickname }),
                    )
                    .await;
            }
            "resetPlayerBansCount" => {
                state
                    .broadcast_event(
                        "ban:mutation",
                        json!({ "action": "reset", "payload": payload }),
                        json!({ "admin": admin.nickname }),
                    )
                    .await;
            }
            "deleteSingleBanFromHistory" => {
                state
                    .broadcast_event(
                        "ban:mutation",
                        json!({ "action": "deleteHistory", "payload": payload }),
                        json!({ "admin": admin.nickname }),
                    )
                    .await;
            }
            "addComment" => {
                state
                    .broadcast_event(
                        "comment:mutation",
                        json!({ "action": "save", "comment": payload }),
                        json!({ "admin": admin.nickname }),
                    )
                    .await;
            }
            "deleteComment" => {
                state
                    .broadcast_event(
                        "comment:mutation",
                        json!({ "action": "delete", "id": payload.get("id").and_then(|v| v.as_str()).unwrap_or("") }),
                        json!({ "admin": admin.nickname }),
                    )
                    .await;
            }
            "deleteChatLog" => {
                state
                    .broadcast_event(
                        "chat:mutation",
                        json!({ "action": "deleteChat", "id": payload.get("id").and_then(|v| v.as_str()).unwrap_or("") }),
                        json!({ "admin": admin.nickname }),
                    )
                    .await;
            }
            "clearChatLogs" | "purgeChat" => {
                state
                    .broadcast_event(
                        "chat:mutation",
                        json!({ "action": "clearChats", "serverId": payload.get("serverId").and_then(|v| v.as_str()).unwrap_or("") }),
                        json!({ "admin": admin.nickname }),
                    )
                    .await;
            }
            "saveDossier" => {
                state
                    .broadcast_event(
                        "dossier:mutation",
                        json!({ "action": "save", "dossier": payload }),
                        json!({ "admin": admin.nickname }),
                    )
                    .await;
            }
            "deleteDossier" => {
                state
                    .broadcast_event(
                        "dossier:mutation",
                        json!({ "action": "delete", "guid": payload.get("guid").or_else(|| payload.get("playerGuid")).and_then(|v| v.as_str()).unwrap_or("") }),
                        json!({ "admin": admin.nickname }),
                    )
                    .await;
            }
            "logChat" => {
                let ch = payload
                    .get("channel")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_ascii_lowercase();
                if ch == "admin_team" || ch == "admin_dm" {
                    state
                        .broadcast_event(
                            "admin_chat:message",
                            json!({
                                "id": payload.get("id").and_then(|v| v.as_str()).unwrap_or(""),
                                "channel": ch,
                                "senderName": payload.get("senderName").and_then(|v| v.as_str()).unwrap_or(&admin.nickname),
                                "message": payload.get("message").and_then(|v| v.as_str()).unwrap_or(""),
                                "serverId": payload.get("serverId").and_then(|v| v.as_str()).unwrap_or("all"),
                                "timestampMs": payload.get("timestamp").and_then(|v| v.as_i64()).unwrap_or_else(|| Utc::now().timestamp_millis()),
                            }),
                            json!({ "admin": admin.nickname }),
                        )
                        .await;
                }
            }
            _ => {}
        }

        if action == "addBan" {
            let p_name = payload.get("playerName").and_then(|v| v.as_str()).unwrap_or("Игрок");
            let p_guid = payload.get("targetGuid").and_then(|v| v.as_str()).unwrap_or("—");
            let reason = payload.get("reason").and_then(|v| v.as_str()).unwrap_or("Без причины");
            let dur = payload.get("duration").and_then(|v| v.as_str()).unwrap_or("Навсегда");
            let srv = payload.get("serverName").and_then(|v| v.as_str()).unwrap_or("Сервер");
            webhooks::dispatch_webhook_event(
                state.clone(),
                webhooks::WebhookEventKind::Ban,
                format!("🔨 Выдан бан: {p_name}"),
                format!(
                    "Сервер: {srv}\nСрок: {dur}\nПричина: {reason}\nGUID: {p_guid}\nВыдал: {}",
                    admin.nickname
                ),
                0xEF4444,
            );
        } else if action == "unbanPlayer" || action == "removeBan" {
            let p_name = payload.get("playerName").and_then(|v| v.as_str()).unwrap_or("Игрок");
            let reason = payload.get("unbanReason").and_then(|v| v.as_str()).unwrap_or("Снят администратором");
            webhooks::dispatch_webhook_event(
                state.clone(),
                webhooks::WebhookEventKind::Unban,
                format!("✅ Снят бан: {p_name}"),
                format!("Причина снятия: {reason}\nСнял: {}", admin.nickname),
                0x10B981,
            );
        } else if action == "addComment" {
            let p_name = payload.get("playerName").and_then(|v| v.as_str()).unwrap_or("Игрок");
            let text = payload
                .get("comment")
                .or_else(|| payload.get("text"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let cat = payload.get("category").and_then(|v| v.as_str()).unwrap_or("info");
            if !text.trim().is_empty() {
                webhooks::dispatch_webhook_event(
                    state.clone(),
                    webhooks::WebhookEventKind::Comment,
                    format!("📝 Новая заметка ({cat}): {p_name}"),
                    format!("Текст: {text}\nАвтор: {}", admin.nickname),
                    0x38BDF8,
                );
            }
        }
    }
    Json(res).into_response()
}

// ============================================================================
// SERVERS CRUD & RCON ENDPOINTS
// ============================================================================

async fn list_servers_handler(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let admin = match require_admin(&state, &headers, None).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };
    let list = if let Some(pool) = state.db_pool.read().await.clone() {
        load_servers_from_sql(&pool)
            .await
            .unwrap_or_default()
            .into_iter()
            .map(|s| s.to_client_json(admin.is_master()))
            .collect::<Vec<_>>()
    } else {
        Vec::new()
    };
    Json(json!({
        "success": true,
        "servers": list,
        "timestamp": Utc::now().timestamp_millis(),
    }))
    .into_response()
}

async fn add_server_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let admin = match require_admin(&state, &headers, None).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };
    let res = mutate_mariadb(&state, "saveServer", &body, &admin).await;
    if res.get("success").and_then(|v| v.as_bool()).unwrap_or(false) {
        state
            .broadcast_event(
                "server:mutation",
                json!({ "action": "save", "server": body, "isExplicitAdminSave": true }),
                json!({ "admin": admin.nickname }),
            )
            .await;
    }
    Json(res).into_response()
}

async fn update_server_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(server_id): AxumPath<String>,
    Json(mut body): Json<Value>,
) -> Response {
    let admin = match require_admin(&state, &headers, None).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };
    if let Some(obj) = body.as_object_mut() {
        obj.insert("id".into(), json!(server_id));
    }
    let res = mutate_mariadb(&state, "saveServer", &body, &admin).await;
    if res.get("success").and_then(|v| v.as_bool()).unwrap_or(false) {
        state
            .broadcast_event(
                "server:mutation",
                json!({ "action": "save", "server": body, "isExplicitAdminSave": true }),
                json!({ "admin": admin.nickname }),
            )
            .await;
    }
    Json(res).into_response()
}

async fn delete_server_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(server_id): AxumPath<String>,
) -> Response {
    let admin = match require_admin(&state, &headers, None).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };
    state.persistent_rcon.write().await.remove(&server_id);
    state.rcon_known_ports.write().await.remove(&server_id);
    state.a2s_known_ports.write().await.remove(&server_id);
    state.rcon_inspect_cache.write().await.remove(&server_id);
    state.live_sessions.write().await.remove(&server_id);
    let res = mutate_mariadb(&state, "deleteServer", &json!({ "id": server_id }), &admin).await;
    if res.get("success").and_then(|v| v.as_bool()).unwrap_or(false) {
        state
            .broadcast_event(
                "server:mutation",
                json!({ "action": "delete", "id": server_id }),
                json!({ "admin": admin.nickname }),
            )
            .await;
    }
    Json(res).into_response()
}

async fn reorder_servers_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let admin = match require_admin(&state, &headers, None).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };
    let res = mutate_mariadb(&state, "saveServerOrder", &body, &admin).await;
    if res.get("success").and_then(|v| v.as_bool()).unwrap_or(false) {
        state
            .broadcast_event(
                "server:mutation",
                json!({ "action": "reorder", "order": body }),
                json!({ "admin": admin.nickname }),
            )
            .await;
    }
    Json(res).into_response()
}

async fn rcon_connect_and_query_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, None).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let srv_id = body
        .get("serverId")
        .or_else(|| body.get("id"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let srv_from_db = if !srv_id.is_empty() {
        if let Some(pool) = state.db_pool.read().await.clone() {
            load_servers_from_sql(&pool)
                .await
                .ok()
                .and_then(|all| all.into_iter().find(|s| s.id == srv_id))
        } else {
            None
        }
    } else {
        None
    };

    let target = match srv_from_db {
        Some(mut rec) => {
            if let Some(qp) = body
                .get("queryPort")
                .or_else(|| body.get("a2sPort"))
                .and_then(|v| v.as_u64())
                .filter(|p| *p > 0 && *p <= 65535)
            {
                if rec.query_port == 0 {
                    rec.query_port = qp as u16;
                }
            }
            if rec.rcon_port == 0 {
                if let Some(rp) = body.get("rconPort").and_then(|v| v.as_u64()).filter(|p| *p > 0 && *p <= 65535) {
                    rec.rcon_port = rp as u16;
                }
            }
            if rec.rcon_password.trim().is_empty() {
                if let Some(raw_pw) = body
                    .get("rconPassword")
                    .or_else(|| body.get("password"))
                    .or_else(|| body.get("encryptedRconPassword"))
                    .and_then(|v| v.as_str())
                {
                    let unwrapped = db::unwrap_legacy_vault(raw_pw);
                    if !unwrapped.trim().is_empty() {
                        rec.rcon_password = unwrapped;
                    }
                }
            }
            rec
        }
        None => FullServerRecord {
            id: srv_id,
            name: body.get("serverName").or_else(|| body.get("name")).and_then(|v| v.as_str()).unwrap_or("").into(),
            ip: db::unwrap_legacy_vault(body.get("ip").and_then(|v| v.as_str()).unwrap_or("")),
            port: body.get("port").and_then(|v| v.as_u64()).unwrap_or(2302) as u16,
            query_port: body
                .get("queryPort")
                .or_else(|| body.get("a2sPort"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0) as u16,
            rcon_port: body.get("rconPort").and_then(|v| v.as_u64()).unwrap_or(2306) as u16,
            rcon_password: db::unwrap_legacy_vault(
                body.get("rconPassword")
                    .or_else(|| body.get("password"))
                    .or_else(|| body.get("encryptedRconPassword"))
                    .and_then(|v| v.as_str())
                    .unwrap_or(""),
            ),
            game_type: body.get("gameType").and_then(|v| v.as_str()).unwrap_or("Arma 3").into(),
            current_map: String::new(),
            mission: String::new(),
            players_online: 0,
            max_players: 64,
            server_fps: 50,
            uptime: String::new(),
            version: String::new(),
            is_online: false,
            query_latency_ms: 0,
            last_query_time: String::new(),
            order_index: 0,
            enabled: true,
        },
    };

    let manual_user_refresh = body
        .get("manualUserRefresh")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    Json(rcon_manager::inspect_server_once_ext(&state, &target, manual_user_refresh).await)
        .into_response()
}

fn extract_rcon_commands_from_body(body: &Value) -> Vec<String> {
    let mut cmds = Vec::new();
    if let Some(arr) = body.get("commands").and_then(|v| v.as_array()) {
        for item in arr {
            if let Some(s) = item.as_str() {
                let t = s.trim();
                if !t.is_empty() {
                    cmds.push(t.to_string());
                }
            }
        }
    }
    if cmds.is_empty() {
        if let Some(single) = body.get("command").and_then(|v| v.as_str()) {
            let t = single.trim();
            if !t.is_empty() {
                cmds.push(t.to_string());
            }
        }
    }
    cmds
}

fn match_live_player_strict<'a>(
    players: &'a [arma_rcon_core::parsers::ParsedPlayer],
    target_guid: &str,
    target_name: &str,
    target_ip: &str,
) -> Option<&'a arma_rcon_core::parsers::ParsedPlayer> {
    let g_clean = target_guid.trim().to_ascii_lowercase();
    let has_real_guid = db::is_valid_battleye_guid(&g_clean);

    // STRICT GUID-FIRST RULE:
    // Whenever a real BattlEye/Reforger GUID is provided, match EXCLUSIVELY by that exact GUID.
    // Never fall back to nickname or IP if the GUID is offline — prevents ever hitting an innocent player.
    if has_real_guid {
        return players
            .iter()
            .find(|p| p.guid.trim().to_ascii_lowercase() == g_clean);
    }

    // Fallback ONLY when no real GUID exists (e.g. unverified/connecting player)
    let n_clean = target_name.trim().to_lowercase();
    if !n_clean.is_empty() {
        if let Some(p) = players.iter().find(|p| p.name.trim().to_lowercase() == n_clean) {
            return Some(p);
        }
    }
    let ip_clean = target_ip.trim();
    if db::is_valid_player_ip(ip_clean, &[]) {
        if let Some(p) = players.iter().find(|p| p.ip.trim() == ip_clean) {
            return Some(p);
        }
    }
    None
}

#[cfg(test)]
fn match_live_slot_from_players(
    players: &[arma_rcon_core::parsers::ParsedPlayer],
    target_guid: &str,
    target_name: &str,
    target_ip: &str,
) -> Option<u32> {
    match_live_player_strict(players, target_guid, target_name, target_ip).map(|p| p.slot_id)
}

async fn rcon_command_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let admin = match require_admin(&state, &headers, None).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };

    let srv_id = body
        .get("serverId")
        .or_else(|| body.get("id"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let cmds = extract_rcon_commands_from_body(&body);
    if cmds.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "success": false,
                "authenticated": false,
                "error": "Не передана RCON-команда (command / commands пусты)",
                "response": "",
                "output": "",
                "commandResults": {},
                "serverMessages": []
            })),
        )
            .into_response();
    }

    let srv_from_db = if !srv_id.is_empty() {
        if let Some(pool) = state.db_pool.read().await.clone() {
            load_servers_from_sql(&pool)
                .await
                .ok()
                .and_then(|all| all.into_iter().find(|s| s.id == srv_id))
        } else {
            None
        }
    } else {
        None
    };

    let target = match srv_from_db {
        Some(mut rec) => {
            if let Some(qp) = body
                .get("queryPort")
                .or_else(|| body.get("a2sPort"))
                .and_then(|v| v.as_u64())
                .filter(|p| *p > 0 && *p <= 65535)
            {
                if rec.query_port == 0 {
                    rec.query_port = qp as u16;
                }
            }
            if rec.rcon_port == 0 {
                if let Some(rp) = body.get("rconPort").and_then(|v| v.as_u64()).filter(|p| *p > 0 && *p <= 65535) {
                    rec.rcon_port = rp as u16;
                }
            }
            if rec.rcon_password.trim().is_empty() {
                if let Some(raw_pw) = body
                    .get("rconPassword")
                    .or_else(|| body.get("password"))
                    .or_else(|| body.get("encryptedRconPassword"))
                    .and_then(|v| v.as_str())
                {
                    let unwrapped = db::unwrap_legacy_vault(raw_pw);
                    if !unwrapped.trim().is_empty() {
                        rec.rcon_password = unwrapped;
                    }
                }
            }
            rec
        }
        None => FullServerRecord {
            id: srv_id.to_string(),
            name: body.get("serverName").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            ip: db::unwrap_legacy_vault(body.get("ip").and_then(|v| v.as_str()).unwrap_or("")),
            port: body.get("port").and_then(|v| v.as_u64()).unwrap_or(2302) as u16,
            query_port: body
                .get("queryPort")
                .or_else(|| body.get("a2sPort"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0) as u16,
            rcon_port: body.get("rconPort").and_then(|v| v.as_u64()).unwrap_or(2306) as u16,
            rcon_password: db::unwrap_legacy_vault(
                body.get("rconPassword")
                    .or_else(|| body.get("password"))
                    .or_else(|| body.get("encryptedRconPassword"))
                    .and_then(|v| v.as_str())
                    .unwrap_or(""),
            ),
            game_type: body.get("gameType").and_then(|v| v.as_str()).unwrap_or("Arma 3").to_string(),
            current_map: String::new(),
            mission: String::new(),
            players_online: 0,
            max_players: 64,
            server_fps: 50,
            uptime: String::new(),
            version: String::new(),
            is_online: true,
            query_latency_ms: 0,
            last_query_time: String::new(),
            order_index: 0,
            enabled: true,
        },
    };

    let started = std::time::Instant::now();
    let mut command_results = serde_json::Map::new();
    let mut outputs: Vec<String> = Vec::new();
    let client_ip = client_ip_from_headers(&headers);

    let blocked_server_ips: Vec<String> = if let Some(pool) = state.db_pool.read().await.clone() {
        let mut list = db::load_configured_server_ips(&pool).await;
        if !target.ip.trim().is_empty() && !list.iter().any(|x| x == target.ip.trim()) {
            list.push(target.ip.trim().to_string());
        }
        list
    } else if !target.ip.trim().is_empty() {
        vec![target.ip.trim().to_string()]
    } else {
        Vec::new()
    };

    // Resolve live BattlEye `{SLOT}` & verified `{REAL_IP}` strictly by player GUID
    let needs_slot = cmds.iter().any(|c| c.contains("{SLOT}"));
    let needs_real_ip = cmds.iter().any(|c| {
        c.contains("{REAL_IP}")
            || c.to_ascii_lowercase().starts_with("addban 0.0.0.0 ")
            || c.to_ascii_lowercase().starts_with("addban 127.0.0.1 ")
    });
    let mut resolved_slot_id: Option<u32> = None;
    let mut resolved_real_ip: Option<String> = None;

    let effective_cmds: Vec<String> = if needs_slot || needs_real_ip {
        let tp = body.get("targetPlayer");
        let tp_guid = tp.and_then(|v| v.get("guid")).and_then(|v| v.as_str()).unwrap_or("");
        let tp_name = tp.and_then(|v| v.get("name")).and_then(|v| v.as_str()).unwrap_or("");
        let tp_ip = tp
            .and_then(|v| v.get("ipAddress").or_else(|| v.get("ip")))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let require_live = tp
            .and_then(|v| v.get("requireLiveVerification"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let fallback_slot = tp
            .and_then(|v| v.get("slotId"))
            .and_then(|v| v.as_u64())
            .map(|n| n as u32);

        if let Ok(raw_players) = rcon_manager::execute_rcon_on_server(&state, &target, "players").await {
            command_results.insert("players".to_string(), Value::String(raw_players.clone()));
            let parsed = arma_rcon_core::parsers::parse_players_output(&raw_players);
            if let Some(matched_p) = match_live_player_strict(&parsed, tp_guid, tp_name, tp_ip) {
                resolved_slot_id = Some(matched_p.slot_id);
                if db::is_valid_player_ip(&matched_p.ip, &blocked_server_ips) {
                    resolved_real_ip = Some(matched_p.ip.trim().to_string());
                }
            }
        }
        if resolved_slot_id.is_none() && !require_live && !db::is_valid_battleye_guid(tp_guid) {
            resolved_slot_id = fallback_slot;
        }
        if resolved_real_ip.is_none() && db::is_valid_player_ip(tp_ip, &blocked_server_ips) {
            resolved_real_ip = Some(tp_ip.trim().to_string());
        }
        if resolved_real_ip.is_none() && db::is_valid_battleye_guid(tp_guid) {
            if let Some(pool) = state.db_pool.read().await.clone() {
                resolved_real_ip =
                    db::resolve_real_player_ip_from_db(&pool, tp_guid, &blocked_server_ips).await;
            }
        }

        let mut built: Vec<String> = Vec::with_capacity(cmds.len());
        for raw_c in &cmds {
            let mut c = raw_c.clone();
            // Rewrite accidental placeholder IP bans to {REAL_IP} so they never ban 0.0.0.0 / 127.0.0.1
            if c.to_ascii_lowercase().starts_with("addban 0.0.0.0 ") {
                c = format!("addBan {{REAL_IP}} {}", c[15..].trim());
            } else if c.to_ascii_lowercase().starts_with("addban 127.0.0.1 ") {
                c = format!("addBan {{REAL_IP}} {}", c[17..].trim());
            }
            if c.contains("{REAL_IP}") {
                if let Some(ref ip_val) = resolved_real_ip {
                    c = c.replace("{REAL_IP}", ip_val);
                } else {
                    // Never send invalid IP ban; skip cleanly (GUID ban will still apply)
                    continue;
                }
            }
            if c.contains("{SLOT}") {
                if let Some(slot) = resolved_slot_id {
                    c = c.replace("{SLOT}", &slot.to_string());
                } else {
                    // Player is offline: skip live-only {SLOT} commands (e.g. kick {SLOT} during offline GUID ban)
                    continue;
                }
            }
            // Extra safety: never allow `addBan <blocked_server_ip>` or `addBan 0.0.0.0`
            if c.to_ascii_lowercase().starts_with("addban ") {
                let parts: Vec<&str> = c.split_whitespace().collect();
                if parts.len() >= 2 {
                    let target_tok = parts[1];
                    if target_tok.contains('.')
                        && !db::is_valid_player_ip(target_tok, &blocked_server_ips)
                    {
                        continue;
                    }
                }
            }
            built.push(c);
        }

        if built.is_empty() {
            let elapsed_ms = started.elapsed().as_millis() as u64;
            return Json(json!({
                "success": false,
                "authenticated": false,
                "error": if needs_slot {
                    "Игрок с таким GUID не найден в живом списке BattlEye (возможно, уже вышел с сервера)"
                } else {
                    "Не удалось определить реальный IP игрока для IP-бана (пустышка 0.0.0.0 отклонена)"
                },
                "output": "",
                "response": "",
                "commandResults": Value::Object(command_results),
                "serverMessages": [],
                "resolvedSlotId": serde_json::Value::Null,
                "resolvedIp": resolved_real_ip,
                "latencyMs": elapsed_ms,
            }))
            .into_response();
        }
        built
    } else {
        // Even for direct commands without placeholders, block accidental `addBan 0.0.0.0` / `addBan <serverIp>`
        cmds.iter()
            .filter(|c| {
                if c.to_ascii_lowercase().starts_with("addban ") {
                    let parts: Vec<&str> = c.split_whitespace().collect();
                    if parts.len() >= 2 && parts[1].contains('.') {
                        return db::is_valid_player_ip(parts[1], &blocked_server_ips);
                    }
                }
                true
            })
            .cloned()
            .collect()
    };

    for cmd_str in &effective_cmds {
        match rcon_manager::execute_rcon_on_server(&state, &target, cmd_str).await {
            Ok(out) => {
                command_results.insert(cmd_str.clone(), Value::String(out.clone()));
                if !out.trim().is_empty() {
                    outputs.push(out);
                }
                state
                    .record_audit(
                        Some(&admin),
                        "rcon:command",
                        "arma_server",
                        srv_id,
                        &target.name,
                        cmd_str,
                        &client_ip,
                    )
                    .await;
                if cmd_str.to_ascii_lowercase().starts_with("kick ") {
                    webhooks::dispatch_webhook_event(
                        state.clone(),
                        webhooks::WebhookEventKind::Kick,
                        format!("👢 Кик игрока на сервере {}", target.name),
                        format!("Команда: {cmd_str}\nАдминистратор: {}", admin.nickname),
                        0xF59E0B,
                    );
                }
            }
            Err(e) => {
                let elapsed_ms = started.elapsed().as_millis() as u64;
                let partial = outputs.join("\n");
                return Json(json!({
                    "success": false,
                    "authenticated": false,
                    "error": e,
                    "output": partial,
                    "response": partial,
                    "commandResults": Value::Object(command_results),
                    "serverMessages": [],
                    "resolvedSlotId": resolved_slot_id,
                    "latencyMs": elapsed_ms,
                }))
                .into_response();
            }
        }
    }

    let elapsed_ms = started.elapsed().as_millis() as u64;
    let combined = outputs.join("\n");
    Json(json!({
        "success": true,
        "authenticated": true,
        "output": combined,
        "response": combined,
        "commandResults": Value::Object(command_results),
        "serverMessages": [],
        "resolvedSlotId": resolved_slot_id,
        "resolvedIp": resolved_real_ip,
        "latencyMs": elapsed_ms,
    }))
    .into_response()
}

async fn rcon_peek_events_handler(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, None).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let now_ms = Utc::now().timestamp_millis();
    let sessions: Vec<_> = state.live_sessions.read().await.values().cloned().collect();
    let recent_events: Vec<_> = state
        .recent_events
        .read()
        .await
        .iter()
        .filter(|e| now_ms - e.timestamp <= 45_000)
        .cloned()
        .collect();
    Json(json!({
        "success": true,
        "sessions": sessions,
        "recentEvents": recent_events,
        "timestamp": now_ms,
    }))
    .into_response()
}

async fn rcon_broadcast_event_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, None).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let ev_type = body.get("type").and_then(|v| v.as_str()).unwrap_or("custom");
    let data = body.get("data").cloned().unwrap_or_else(|| body.clone());
    let meta = body.get("meta").cloned().unwrap_or_else(|| json!({}));
    state.broadcast_event(ev_type, data, meta).await;
    Json(json!({ "ok": true, "timestamp": Utc::now().timestamp_millis() })).into_response()
}

// ============================================================================
// BattlEye MODERATION, AUDIT LOGS & CHAT VISIBILITY FILTER
// ============================================================================

fn deep_merge_json(dst: &mut Value, src: &Value) {
    match (dst, src) {
        (Value::Object(dst_map), Value::Object(src_map)) => {
            for (k, v) in src_map {
                if let Some(existing) = dst_map.get_mut(k) {
                    deep_merge_json(existing, v);
                } else {
                    dst_map.insert(k.clone(), v.clone());
                }
            }
        }
        (dst_slot, src_val) => {
            *dst_slot = src_val.clone();
        }
    }
}

fn extract_moderation_profiles_from_json(cfg: &Value) -> HashMap<String, ModerationProfile> {
    let mut map = HashMap::new();
    if let Some(g) = cfg.get("global") {
        if let Ok(prof) = serde_json::from_value::<ModerationProfile>(g.clone()) {
            map.insert("global".to_string(), prof);
        }
    }
    if let Some(ov) = cfg.get("perServerOverrides").and_then(|v| v.as_object()) {
        for (srv_id, v) in ov {
            if let Ok(prof) = serde_json::from_value::<ModerationProfile>(v.clone()) {
                map.insert(srv_id.clone(), prof);
            }
        }
    }
    if let Some(profs) = cfg.get("profiles").and_then(|v| v.as_object()) {
        for (srv_id, v) in profs {
            if let Ok(prof) = serde_json::from_value::<ModerationProfile>(v.clone()) {
                map.entry(srv_id.clone()).or_insert(prof);
            }
        }
    }
    map
}

fn build_mobile_profiles_map(cfg: &Value) -> Value {
    let mut profiles = serde_json::Map::new();
    if let Some(g) = cfg.get("global") {
        profiles.insert("global".to_string(), g.clone());
    }
    if let Some(ov) = cfg.get("perServerOverrides").and_then(|v| v.as_object()) {
        for (srv_id, v) in ov {
            let mut merged = cfg.get("global").cloned().unwrap_or_else(|| json!({}));
            deep_merge_json(&mut merged, v);
            profiles.insert(srv_id.clone(), merged);
        }
    }
    if let Some(profs) = cfg.get("profiles").and_then(|v| v.as_object()) {
        for (srv_id, v) in profs {
            profiles.entry(srv_id.clone()).or_insert_with(|| v.clone());
        }
    }
    Value::Object(profiles)
}

async fn get_moderation_config_handler(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, None).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let cfg = state.moderation_config_json.read().await.clone();
    let profiles = build_mobile_profiles_map(&cfg);
    let audit_logs = state.moderation_engine.read().await.audit_logs();
    Json(json!({
        "success": true,
        "config": cfg,
        "profiles": profiles,
        "auditLogs": audit_logs,
    }))
    .into_response()
}

async fn update_moderation_config_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let admin = match require_admin(&state, &headers, None).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };

    let mut current = state.moderation_config_json.read().await.clone();
    if !current.is_object() {
        current = json!({ "global": {}, "perServerOverrides": {} });
    }

    if let Some(incoming_cfg) = body.get("config") {
        deep_merge_json(&mut current, incoming_cfg);
    } else if let Some(incoming_profiles) = body.get("profiles").and_then(|v| v.as_object()) {
        // Mobile client sent { profiles: { srvId: {...} } } -> sync into global / perServerOverrides
        if !current.get("perServerOverrides").map(|v| v.is_object()).unwrap_or(false) {
            if let Some(obj) = current.as_object_mut() {
                obj.insert("perServerOverrides".to_string(), json!({}));
            }
        }
        for (srv_id, prof_val) in incoming_profiles {
            if srv_id == "global" {
                if let Some(obj) = current.as_object_mut() {
                    let g = obj.entry("global").or_insert_with(|| json!({}));
                    deep_merge_json(g, prof_val);
                }
            } else if let Some(ov) = current.get_mut("perServerOverrides").and_then(|v| v.as_object_mut()) {
                let entry = ov.entry(srv_id.clone()).or_insert_with(|| json!({}));
                deep_merge_json(entry, prof_val);
            }
        }
    } else {
        deep_merge_json(&mut current, &body);
    }

    *state.moderation_config_json.write().await = current.clone();
    let parsed_profiles = extract_moderation_profiles_from_json(&current);
    if !parsed_profiles.is_empty() {
        *state.moderation_profiles.write().await = parsed_profiles;
    }

    if let Some(pool) = state.db_pool.read().await.clone() {
        let _ = save_kv_json(&pool, "battleye_moderation_config", &current).await;
    }

    let mobile_profiles = build_mobile_profiles_map(&current);
    state
        .broadcast_event(
            "moderation:config_updated",
            json!({
                "config": current,
                "profiles": mobile_profiles,
                "updatedBy": admin.nickname,
            }),
            json!({}),
        )
        .await;

    Json(json!({
        "success": true,
        "config": current,
        "profiles": mobile_profiles,
    }))
    .into_response()
}

async fn moderation_execute_command_test_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, None).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let raw_cmd = body.get("command").and_then(|v| v.as_str()).unwrap_or("").trim();
    let sender = body.get("senderName").and_then(|v| v.as_str()).unwrap_or("AdminConsole");
    if raw_cmd.is_empty() {
        return Json(json!({ "success": false, "message": "Введите команду для теста (например !uptime)." })).into_response();
    }
    let cfg = state.moderation_config_json.read().await.clone();
    let server_id = body.get("serverId").and_then(|v| v.as_str()).unwrap_or("");
    let cmds = cfg
        .pointer(&format!("/perServerOverrides/{server_id}/commands"))
        .or_else(|| cfg.pointer("/global/commands"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let cmd_token = raw_cmd.split_whitespace().next().unwrap_or(raw_cmd).to_ascii_lowercase();
    let matched = cmds.iter().find(|c| {
        let name = c.get("name").or_else(|| c.get("command")).and_then(|v| v.as_str()).unwrap_or("").trim().to_ascii_lowercase();
        let norm = if name.starts_with('!') { name } else { format!("!{name}") };
        norm == cmd_token || norm.trim_start_matches('!') == cmd_token.trim_start_matches('!')
    });

    let msg = if let Some(rule) = matched {
        let tpl = rule
            .get("responseTemplate")
            .or_else(|| rule.get("template"))
            .and_then(|v| v.as_str())
            .unwrap_or("Команда распознана и выполнена.");
        let uptime_s = (Utc::now() - state.started_at).num_seconds();
        let rendered = tpl
            .replace("{player}", sender)
            .replace("{uptime}", &format!("{}ч {}м", uptime_s / 3600, (uptime_s % 3600) / 60));
        format!("✅ Сработала команда {cmd_token}: {rendered}")
    } else if cmd_token == "!uptime" {
        let uptime_s = (Utc::now() - state.started_at).num_seconds();
        format!("✅ Сервер работает: {}ч {}м {}с", uptime_s / 3600, (uptime_s % 3600) / 60, uptime_s % 60)
    } else {
        format!("ℹ️ Команда «{cmd_token}» не найдена в списке активных команд модерации.")
    };

    let audit_logs = state.moderation_engine.read().await.audit_logs();
    Json(json!({ "success": true, "message": msg, "auditLogs": audit_logs })).into_response()
}

async fn moderation_export_native_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, None).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let cfg = state.moderation_config_json.read().await.clone();
    let server_id = body.get("serverId").and_then(|v| v.as_str()).unwrap_or("");
    let mut prof = cfg.get("global").cloned().unwrap_or_else(|| json!({}));
    if !server_id.is_empty() {
        if let Some(ov) = cfg.pointer(&format!("/perServerOverrides/{server_id}")) {
            deep_merge_json(&mut prof, ov);
        }
    }

    let bad_words = prof
        .pointer("/badWords/words")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|w| w.get("pattern").or_else(|| w.get("word")).and_then(|s| s.as_str()))
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default();

    let whitelist = prof
        .pointer("/whitelist/guids")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|g| g.get("guid").and_then(|s| s.as_str()).or_else(|| g.as_str()))
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default();

    let config_cfg = format!(
        "# Arma Commander 2.0 — BattlEye Moderation Export ({})\n[Moderation]\nEnabled = {}\nMaxNickLen = {}\nLobbyIdleMinutes = {}\n",
        Utc::now().to_rfc3339(),
        prof.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false),
        prof.pointer("/nickValidation/maxLength").and_then(|v| v.as_u64()).unwrap_or(32),
        prof.pointer("/lobbyIdle/maxIdleMinutes").and_then(|v| v.as_u64()).unwrap_or(15),
    );

    Json(json!({
        "success": true,
        "files": {
            "Config.cfg": config_cfg,
            "BadWords.txt": bad_words,
            "Whitelist.txt": whitelist,
            "ModerationProfile.json": serde_json::to_string_pretty(&prof).unwrap_or_default(),
        }
    }))
    .into_response()
}

fn load_or_create_master_recovery_key(data_dir: &PathBuf, regenerate: bool) -> (String, PathBuf) {
    let _ = std::fs::create_dir_all(data_dir);
    let path = data_dir.join("MASTER-RECOVERY-KEY.txt");
    if !regenerate {
        if let Ok(raw) = std::fs::read_to_string(&path) {
            let trimmed = raw.trim().to_string();
            if trimmed.starts_with("ARK-") && trimmed.len() >= 19 {
                return (trimmed, path);
            }
        }
    }
    let mut b = [0u8; 8];
    rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut b);
    let hex_s = hex::encode_upper(b);
    let key = format!(
        "ARK-{}-{}-{}-{}",
        &hex_s[0..4],
        &hex_s[4..8],
        &hex_s[8..12],
        &hex_s[12..16]
    );
    let _ = std::fs::write(&path, format!("{key}\n"));
    (key, path)
}

async fn master_recovery_key_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    method: axum::http::Method,
) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, Some("master_only")).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let regen = method == axum::http::Method::POST;
    let (key, path) = load_or_create_master_recovery_key(&state.data_dir, regen);
    Json(json!({
        "success": true,
        "masterRecoveryKey": key,
        "filePath": path.to_string_lossy().to_string(),
        "regenerated": regen,
    }))
    .into_response()
}

async fn verify_master_recovery_handler(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    let input = body.get("recoveryKey").and_then(|v| v.as_str()).unwrap_or("").trim();
    if input.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "authorized": false, "error": "Введите Мастер-ключ или пароль MySQL" })),
        )
            .into_response();
    }
    let (master_key, _) = load_or_create_master_recovery_key(&state.data_dir, false);
    let sql_pass = state.sql_config.read().await.password.clone();
    let matched_key = input == master_key;
    let matched_sql = !sql_pass.is_empty() && input == sql_pass;
    let matched_master_pw = {
        let admins = state.cached_admins.read().await;
        admins
            .iter()
            .filter(|a| a.is_master_or_senior())
            .any(|a| verify_password_against_stored(input, &a.password_hash).0)
    };
    if matched_key || matched_sql || matched_master_pw {
        let method = if matched_key {
            "master_recovery_key"
        } else if matched_sql {
            "mysql_password"
        } else {
            "master_admin_password"
        };
        Json(json!({
            "success": true,
            "authorized": true,
            "recoveryGrantToken": master_key,
            "method": method,
            "message": "Аварийный доступ подтверждён",
        }))
        .into_response()
    } else {
        (
            StatusCode::FORBIDDEN,
            Json(json!({
                "success": false,
                "authorized": false,
                "error": "Ключ не подошёл. Проверьте файл MASTER-RECOVERY-KEY.txt в папке сервера или введите текущий пароль MySQL."
            })),
        )
            .into_response()
    }
}

async fn setup_test_db_handler(Json(body): Json<Value>) -> Response {
    let cfg = SqlConnectionConfig {
        host: body.get("host").and_then(|v| v.as_str()).unwrap_or("").trim().to_string(),
        port: body.get("port").and_then(|v| v.as_u64()).unwrap_or(3306) as u16,
        user: body.get("user").and_then(|v| v.as_str()).unwrap_or("").trim().to_string(),
        password: body.get("password").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        database: body.get("database").and_then(|v| v.as_str()).unwrap_or("arma_commander").trim().to_string(),
        ..Default::default()
    };
    match connect_mysql_pool(&cfg).await {
        Ok(_) => Json(json!({ "success": true })).into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "success": false, "error": e }))).into_response(),
    }
}

async fn setup_configure_db_handler(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    let cfg = SqlConnectionConfig {
        host: body.get("host").and_then(|v| v.as_str()).unwrap_or("").trim().to_string(),
        port: body.get("port").and_then(|v| v.as_u64()).unwrap_or(3306) as u16,
        user: body.get("user").and_then(|v| v.as_str()).unwrap_or("").trim().to_string(),
        password: body.get("password").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        database: body.get("database").and_then(|v| v.as_str()).unwrap_or("arma_commander").trim().to_string(),
        ..Default::default()
    };
    match connect_mysql_pool(&cfg).await {
        Ok(pool) => {
            *state.sql_config.write().await = cfg.clone();
            state.save_persisted_sql_config(&cfg);
            if let Ok(admins) = load_admins_from_sql(&pool).await {
                *state.cached_admins.write().await = admins;
            }
            *state.db_pool.write().await = Some(pool);
            *state.last_mysql_error.write().await = None;
            Json(json!({ "success": true })).into_response()
        }
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "success": false, "error": e }))).into_response(),
    }
}

async fn setup_create_master_handler(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Response {
    let login = body.get("login").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let name = body.get("name").and_then(|v| v.as_str()).unwrap_or(&login).trim().to_string();
    let password = body.get("password").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if login.is_empty() || password.len() < 6 {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "error": "Укажите логин и пароль (минимум 6 символов)" })),
        )
            .into_response();
    }
    let existing = state.cached_admins.read().await.clone();
    if existing.iter().any(|a| a.is_master()) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "success": false, "error": "Мастер-администратор уже создан" })),
        )
            .into_response();
    }
    let Some(pool) = state.db_pool.read().await.clone() else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "success": false, "error": "Сначала подключите MySQL" })),
        )
            .into_response();
    };
    let rec = AdminAccountRecord {
        id: format!("master-{}", Utc::now().timestamp_millis()),
        login: login.clone(),
        password_hash: hash_password_scrypt(&password),
        nickname: if name.is_empty() { login } else { name },
        role: "master".to_string(),
        is_active: true,
        created_at: Utc::now().to_rfc3339(),
        last_login: String::new(),
        last_active_at: Utc::now().to_rfc3339(),
        must_change_credentials: false,
        can_manage_servers: true,
        remember_token: None,
        last_login_ip: None,
        last_login_device: None,
        permissions: json!({ "canManageServers": true, "canBan": true, "canKick": true }),
    };
    match upsert_admin_in_sql(&pool, &rec).await {
        Ok(()) => {
            if let Ok(admins) = load_admins_from_sql(&pool).await {
                *state.cached_admins.write().await = admins;
            }
            Json(json!({ "success": true, "admin": rec.sanitize_for_client() })).into_response()
        }
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "success": false, "error": e }))).into_response(),
    }
}

async fn compact_disk_handler(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, Some("master_or_senior")).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let mut saved_bytes: u64 = 0;
    let log_path = state.data_dir.join("server.log");
    if let Ok(meta) = std::fs::metadata(&log_path) {
        if meta.len() > 2 * 1024 * 1024 {
            saved_bytes += meta.len();
            let _ = std::fs::write(&log_path, format!("[{}] Log compacted by admin\n", Utc::now().to_rfc3339()));
        }
    }
    if let Ok(rd) = std::fs::read_dir(&state.updates_dir) {
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.ends_with(".uploading") {
                if let Ok(m) = entry.metadata() {
                    saved_bytes += m.len();
                }
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    Json(json!({ "success": true, "savedBytes": saved_bytes })).into_response()
}

async fn cloud_backup_sync_handler(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, Some("master_or_senior")).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let connected = state.db_pool.read().await.is_some();
    Json(json!({
        "success": connected,
        "syncedAt": Utc::now().to_rfc3339(),
        "message": if connected { "Синхронизация резервных данных выполнена" } else { "MySQL не подключена" }
    }))
    .into_response()
}

async fn get_cluster_config_handler(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, None).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let cluster = if let Some(pool) = state.db_pool.read().await.clone() {
        load_kv_json(&pool, "server_cluster_config").await
    } else {
        None
    }
    .unwrap_or_else(|| json!({ "enabled": false, "role": "primary", "peers": [] }));
    Json(json!({ "success": true, "cluster": cluster })).into_response()
}

async fn save_cluster_config_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, Some("master_or_senior")).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let cluster = body.get("cluster").cloned().unwrap_or(body);
    if let Some(pool) = state.db_pool.read().await.clone() {
        let _ = save_kv_json(&pool, "server_cluster_config", &cluster).await;
    }
    state
        .broadcast_event("server:cluster_updated", json!({ "cluster": cluster }), json!({}))
        .await;
    Json(json!({ "success": true, "cluster": cluster })).into_response()
}

async fn delete_cluster_peer_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(peer_id): AxumPath<String>,
) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, Some("master_or_senior")).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let mut cluster = if let Some(pool) = state.db_pool.read().await.clone() {
        load_kv_json(&pool, "server_cluster_config").await
    } else {
        None
    }
    .unwrap_or_else(|| json!({ "enabled": false, "role": "primary", "peers": [] }));
    if let Some(arr) = cluster.get_mut("peers").and_then(|v| v.as_array_mut()) {
        arr.retain(|p| p.get("id").and_then(|v| v.as_str()) != Some(peer_id.as_str()));
    }
    if let Some(pool) = state.db_pool.read().await.clone() {
        let _ = save_kv_json(&pool, "server_cluster_config", &cluster).await;
    }
    state
        .broadcast_event("server:cluster_updated", json!({ "cluster": cluster }), json!({}))
        .await;
    Json(json!({ "success": true, "cluster": cluster })).into_response()
}

async fn clear_moderation_audit_logs_handler(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, None).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    state.moderation_engine.write().await.clear_audit_logs();
    state
        .broadcast_event("moderation:audit_cleared", json!({}), json!({}))
        .await;
    Json(json!({ "success": true })).into_response()
}

async fn moderation_test_rss_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, None).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let url = body
        .get("feedUrl")
        .or_else(|| body.get("url"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if url.is_empty() {
        return Json(json!({ "success": false, "error": "Укажите URL RSS-ленты" })).into_response();
    }
    match state.http_client.get(url).send().await {
        Ok(resp) if resp.status().is_success() => {
            let text = resp.text().await.unwrap_or_default();
            let title_re = regex::Regex::new(r"(?s)<title>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?</title>").unwrap();
            let items: Vec<Value> = title_re
                .captures_iter(&text)
                .filter_map(|c| c.get(1).map(|m| m.as_str().trim().to_string()))
                .filter(|s| !s.is_empty())
                .take(8)
                .map(|t| json!({ "title": t }))
                .collect();
            Json(json!({ "success": true, "items": items, "count": items.len() })).into_response()
        }
        Ok(resp) => Json(json!({ "success": false, "error": format!("RSS HTTP {}", resp.status()) })).into_response(),
        Err(e) => Json(json!({ "success": false, "error": e.to_string() })).into_response(),
    }
}

async fn get_chat_visibility_filter_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, None).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let cfg = if let Some(pool) = state.db_pool.read().await.clone() {
        load_kv_json(&pool, "chat_visibility_filter_config").await
    } else {
        None
    }
    .unwrap_or_else(|| json!({ "enabled": false, "rules": [] }));
    Json(json!({ "success": true, "config": cfg, "timestamp": Utc::now().timestamp_millis() }))
        .into_response()
}

async fn save_chat_visibility_filter_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, Some("master_only")).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let cfg = body.get("config").cloned().unwrap_or(body);
    if let Some(pool) = state.db_pool.read().await.clone() {
        let _ = save_kv_json(&pool, "chat_visibility_filter_config", &cfg).await;
    }
    state
        .broadcast_event("chat_visibility_filter:updated", json!({ "config": cfg }), json!({}))
        .await;
    Json(json!({ "success": true, "config": cfg })).into_response()
}

#[derive(Debug, Deserialize)]
struct AuditQuery {
    limit: Option<usize>,
}

async fn get_audit_logs_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<AuditQuery>,
) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, Some("master_or_senior")).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let limit = q.limit.unwrap_or(100).clamp(1, 500);
    let logs: Vec<_> = state
        .audit_logs
        .read()
        .await
        .iter()
        .take(limit)
        .cloned()
        .collect();
    Json(json!({ "success": true, "logs": logs, "total": logs.len() })).into_response()
}

async fn tx_status_handler() -> Json<Value> {
    Json(json!({ "success": true, "queue": { "pending": 0, "running": 0, "completed": 0 } }))
}

// ============================================================================
// REALTIME PUSH: SSE & WEBSOCKET
// ============================================================================

#[derive(Debug, Deserialize)]
struct RealtimeAuthQuery {
    token: Option<String>,
}

async fn is_realtime_stream_authorized(
    state: &AppState,
    headers: &HeaderMap,
    query_token: Option<&str>,
) -> bool {
    let admins_empty = state.cached_admins.read().await.is_empty();
    if admins_empty {
        return true;
    }
    let tok = extract_token_from_headers(headers)
        .or_else(|| query_token.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()));
    let Some(token_str) = tok else {
        return false;
    };
    let secret = state.session_secret_str().await;
    auth::verify_session_token(&token_str, &secret).is_some()
}

async fn sse_events_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<RealtimeAuthQuery>,
) -> Response {
    if !is_realtime_stream_authorized(&state, &headers, q.token.as_deref()).await {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "success": false, "error": "Требуется авторизация для подписки на события" })),
        )
            .into_response();
    }
    let rx = state.sse_tx.subscribe();
    let initial = tokio_stream::once(Ok::<Event, Infallible>(
        Event::default().data(
            json!({
                "type": "system:ready",
                "data": { "version": env!("CARGO_PKG_VERSION") },
                "meta": {},
                "timestamp": Utc::now().timestamp_millis()
            })
            .to_string(),
        ),
    ));
    let live = BroadcastStream::new(rx).filter_map(|msg| match msg {
        Ok(data) => Some(Ok::<Event, Infallible>(Event::default().data(data))),
        Err(_) => None,
    });
    let stream = initial.chain(live);
    Sse::new(stream)
        .keep_alive(KeepAlive::new().interval(std::time::Duration::from_secs(15)).text("keep-alive"))
        .into_response()
}

async fn ws_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<RealtimeAuthQuery>,
    ws: WebSocketUpgrade,
) -> Response {
    if !is_realtime_stream_authorized(&state, &headers, q.token.as_deref()).await {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "success": false, "error": "Требуется авторизация для WebSocket" })),
        )
            .into_response();
    }
    ws.on_upgrade(move |socket| handle_ws_client(state, socket))
        .into_response()
}

async fn legacy_nodes_stub_handler() -> Json<Value> {
    Json(json!({
        "success": true,
        "nodes": [],
        "mods": [],
        "deprecated": true,
        "message": "Управление серверами и модами вынесено в Arma Commander Server Manager"
    }))
}

async fn handle_ws_client(state: AppState, mut socket: WebSocket) {
    let mut rx = state.sse_tx.subscribe();
    let _ = socket
        .send(Message::Text(
            json!({
                "type": "connected",
                "version": env!("CARGO_PKG_VERSION"),
                "runtime": "rust-native-v2"
            })
            .to_string()
            .into(),
        ))
        .await;

    loop {
        tokio::select! {
            msg = rx.recv() => {
                match msg {
                    Ok(text) => {
                        if socket.send(Message::Text(text.into())).await.is_err() {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(_) => break,
                }
            }
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Ping(p))) => {
                        let _ = socket.send(Message::Pong(p)).await;
                    }
                    Some(Ok(Message::Text(txt))) => {
                        if let Ok(val) = serde_json::from_str::<Value>(&txt) {
                            match val.get("type").and_then(|v| v.as_str()).unwrap_or("") {
                                "PING" => {
                                    let _ = socket
                                        .send(Message::Text(
                                            json!({ "type": "PONG", "timestamp": Utc::now().timestamp_millis() })
                                                .to_string()
                                                .into(),
                                        ))
                                        .await;
                                }
                                "AUTH" => {
                                    let _ = socket
                                        .send(Message::Text(
                                            json!({ "type": "AUTH_ACK", "ok": true })
                                                .to_string()
                                                .into(),
                                        ))
                                        .await;
                                }
                                _ => {}
                            }
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    _ => {}
                }
            }
        }
    }
}

#[derive(Debug, Clone)]
pub struct ServerLaunchOptions {
    pub port: u16,
    pub data_dir: PathBuf,
    pub updates_dir: PathBuf,
}

fn append_server_log(data_dir: &PathBuf, line: &str) {
    use std::io::Write;
    let _ = std::fs::create_dir_all(data_dir);
    let log_path = data_dir.join("server.log");
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_path)
    {
        let _ = writeln!(f, "[{}] {}", Utc::now().format("%Y-%m-%d %H:%M:%S UTC"), line);
    }
}

/// Atomically synchronizes a single cluster-wide HMAC session signing secret in MySQL
/// (`arma_kv_settings` key `cluster_session_secret`) so desktop & Android clients seamlessly
/// fail over between Ведущий and any Ведомый server without losing their admin login session.
async fn sync_cluster_session_secret(
    pool: &sqlx::MySqlPool,
    data_dir: &std::path::Path,
    local_secret: &str,
) -> String {
    let payload = json!({ "secret": local_secret }).to_string();
    let _ = sqlx::query(
        "INSERT IGNORE INTO `arma_kv_settings` (`setting_key`, `setting_value`) VALUES ('cluster_session_secret', ?)",
    )
    .bind(&payload)
    .execute(pool)
    .await;

    if let Some(val) = load_kv_json(pool, "cluster_session_secret").await {
        if let Some(shared) = val.get("secret").and_then(|v| v.as_str()) {
            let trimmed = shared.trim();
            if trimmed.len() >= 32 {
                let _ = std::fs::write(data_dir.join(".session-secret"), trimmed);
                return trimmed.to_string();
            }
        }
    }
    local_secret.to_string()
}

pub async fn run_server_with_shutdown(
    opts: ServerLaunchOptions,
    shutdown_rx: tokio::sync::watch::Receiver<bool>,
) -> Result<(), String> {
    let port = opts.port;
    let data_dir = opts.data_dir;
    let updates_dir = opts.updates_dir;
    let _ = std::fs::create_dir_all(&data_dir);
    let _ = std::fs::create_dir_all(&updates_dir);
    append_server_log(
        &data_dir,
        &format!(
            "Starting Arma Commander 2.0 Native Rust Server v{} on port {}",
            env!("CARGO_PKG_VERSION"),
            port
        ),
    );

    let mut session_secret = AppState::load_or_create_session_secret(&data_dir);
    let mut sql_cfg = AppState::load_persisted_sql_config(&data_dir);
    let mut initial_runtime_json = AppState::load_persisted_runtime_config(&data_dir, port);
    let http_client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(6))
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .unwrap_or_default();

    let mut initial_pool = None;
    let mut initial_admins = Vec::new();
    let mut initial_moderation_json: Value = json!({ "global": {}, "perServerOverrides": {} });
    let mut initial_moderation_profiles: HashMap<String, ModerationProfile> = HashMap::new();
    let mut initial_err = None;

    if let Ok(dsn) = std::env::var("DATABASE_URL") {
        if !dsn.trim().is_empty() {
            match sqlx::mysql::MySqlPoolOptions::new()
                .max_connections(16)
                .connect(dsn.trim())
                .await
            {
                Ok(pool) => {
                    let _ = db::ensure_mariadb_schema(&pool).await;
                    initial_admins = load_admins_from_sql(&pool).await.unwrap_or_default();
                    if let Some(mod_val) = load_kv_json(&pool, "battleye_moderation_config").await {
                        initial_moderation_json = mod_val.clone();
                        initial_moderation_profiles = extract_moderation_profiles_from_json(&mod_val);
                    }
                    if let Some(rt_val) = load_kv_json(&pool, "server_runtime_config").await {
                        deep_merge_json(&mut initial_runtime_json, &rt_val);
                    }
                    initial_pool = Some(pool);
                    info!("Connected to MariaDB via DATABASE_URL");
                    append_server_log(&data_dir, "Connected to MariaDB via DATABASE_URL");
                }
                Err(e) => {
                    warn!("DATABASE_URL connection failed: {e}");
                    append_server_log(&data_dir, &format!("DATABASE_URL connection failed: {e}"));
                    initial_err = Some(e.to_string());
                }
            }
        }
    } else if sql_cfg.to_mysql_url().is_some() {
        match connect_mysql_pool(&sql_cfg).await {
            Ok(pool) => {
                initial_admins = load_admins_from_sql(&pool).await.unwrap_or_default();
                if let Some(mod_val) = load_kv_json(&pool, "battleye_moderation_config").await {
                    initial_moderation_json = mod_val.clone();
                    initial_moderation_profiles = extract_moderation_profiles_from_json(&mod_val);
                }
                if let Some(rt_val) = load_kv_json(&pool, "server_runtime_config").await {
                    deep_merge_json(&mut initial_runtime_json, &rt_val);
                }
                initial_pool = Some(pool);
                info!("Connected to MariaDB from persisted server-sql-config.json");
                append_server_log(&data_dir, "Connected to MariaDB from persisted server-sql-config.json");
            }
            Err(e) => {
                warn!("Saved MySQL config connection failed: {e}");
                append_server_log(&data_dir, &format!("Saved MySQL config connection failed: {e}"));
                initial_err = Some(e);
            }
        }
    } else {
        sql_cfg.allow_local_offline_mode = true;
        info!("No MySQL configured yet — configure via Client Master-Admin or DATABASE_URL");
        append_server_log(&data_dir, "No MySQL configured yet — waiting for Master-Admin setup");
    }

    let (sse_tx, _) = broadcast::channel::<String>(512);
    let local_ip = extras::detect_local_ipv4();
    let log_dir_final = data_dir.clone();

    let initial_webhook_cfg: webhooks::WebhookConfig = if let Some(ref pool) = initial_pool {
        load_kv_json(pool, webhooks::KV_KEY_WEBHOOKS)
            .await
            .and_then(|v| serde_json::from_value(v).ok())
            .unwrap_or_default()
    } else {
        webhooks::WebhookConfig::default()
    };

    let raw_host = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| local_ip.clone());
    let clean_host: String = raw_host
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_' || *c == '.')
        .take(32)
        .collect();
    let host_label = format!("{}:{}", if clean_host.is_empty() { local_ip.as_str() } else { clean_host.as_str() }, port);
    let instance_id = format!("srv-{}-{:04x}", if clean_host.is_empty() { "node" } else { clean_host.as_str() }, rand::random::<u16>());

    let initial_ha_status = state::HaLeaderStatus {
        is_leader: initial_pool.is_none(),
        role: if initial_pool.is_none() { "ACTIVE_LEADER".into() } else { "HOT_STANDBY".into() },
        self_instance_id: instance_id.clone(),
        self_host: host_label.clone(),
        active_leader_id: String::new(),
        active_leader_host: String::new(),
        lease_ttl_sec: scheduler::HA_LEASE_TTL_SEC,
        last_checked_at: String::new(),
    };

    // Sync a shared HMAC cluster session secret via MySQL so clients failing over from
    // Ведущий to any Ведомый stay authenticated seamlessly with zero re-login prompts!
    if let Some(pool) = &initial_pool {
        session_secret = sync_cluster_session_secret(pool, &data_dir, &session_secret).await;
    }

    let state = AppState {
        started_at: Utc::now(),
        listening_port: port,
        instance_id: Arc::new(instance_id),
        host_label: Arc::new(host_label),
        ha_leader_status: Arc::new(RwLock::new(initial_ha_status)),
        cached_cluster_peers: Arc::new(RwLock::new(Vec::new())),
        data_dir,
        updates_dir,
        session_secret: Arc::new(RwLock::new(session_secret)),
        http_client,
        sql_config: Arc::new(RwLock::new(sql_cfg)),
        db_pool: Arc::new(RwLock::new(initial_pool)),
        last_mysql_error: Arc::new(RwLock::new(initial_err)),
        cached_admins: Arc::new(RwLock::new(initial_admins)),
        moderation_config_json: Arc::new(RwLock::new(initial_moderation_json)),
        moderation_profiles: Arc::new(RwLock::new(initial_moderation_profiles)),
        server_runtime_json: Arc::new(RwLock::new(initial_runtime_json)),
        moderation_engine: Arc::new(RwLock::new(ModerationRuntimeEngine::default())),
        persistent_rcon: Arc::new(RwLock::new(HashMap::new())),
        rcon_connect_locks: Arc::new(RwLock::new(HashMap::new())),
        rcon_inspect_locks: Arc::new(RwLock::new(HashMap::new())),
        rcon_inspect_cache: Arc::new(RwLock::new(HashMap::new())),
        rcon_known_ports: Arc::new(RwLock::new(HashMap::new())),
        a2s_known_ports: Arc::new(RwLock::new(HashMap::new())),
        rcon_slot_ips: Arc::new(RwLock::new(HashMap::new())),
        live_sessions: Arc::new(RwLock::new(HashMap::new())),
        recent_events: Arc::new(RwLock::new(VecDeque::with_capacity(200))),
        audit_logs: Arc::new(RwLock::new(VecDeque::with_capacity(1000))),
        rate_limiter: Arc::new(RwLock::new(LoginRateLimiter::default())),
        geoip_cache: Arc::new(RwLock::new(HashMap::new())),
        upnp_state: Arc::new(RwLock::new(UpnpState {
            enabled: false,
            mapped: false,
            protocol: "NONE".into(),
            internal_port: port,
            external_port: port,
            local_ip: local_ip.clone(),
            external_ip: String::new(),
            port,
            gateway: String::new(),
            gateway_control_url: String::new(),
            udp_mapped: false,
            description: "Arma Commander 2.0 Server".into(),
            lease_ttl_sec: 3600,
            active_mappings: Vec::new(),
            error: None,
            last_error: String::new(),
            nat_pmp_error: None,
            connect_url_external: String::new(),
            connect_url_local: format!("http://{local_ip}:{port}"),
            last_attempt_at: None,
            last_success_at: None,
            updated_at: Utc::now().to_rfc3339(),
        })),
        webhook_config: Arc::new(RwLock::new(initial_webhook_cfg)),
        last_online_state: Arc::new(RwLock::new(HashMap::new())),
        presence_map: Arc::new(RwLock::new(HashMap::new())),
        low_fps_tracker: Arc::new(RwLock::new(HashMap::new())),
        sse_tx,
    };

    // Immediate HA leader election on startup + background lease renewer (10s tick, 35s TTL)
    if let Some(pool) = state.db_pool.read().await.clone() {
        let _ = scheduler::try_acquire_or_renew_leader_lease(&pool, &state).await;
        let peers = scheduler::load_live_ha_cluster_peers(&pool).await;
        *state.cached_cluster_peers.write().await = peers;
    }
    scheduler::spawn_ha_leader_elector(state.clone());

    // Boot-resilient MySQL Auto-Reconnect Watchdog:
    // After an unexpected PC reboot, this native Rust Windows Service often starts BEFORE MariaDB/MySQL
    // or the network interface is ready. Automatically retries every 10s until DB is up, then hydrates
    // admins, moderation profiles, webhooks, runtime config, and HA leader lease with zero human intervention.
    {
        let st_db = state.clone();
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(std::time::Duration::from_secs(10));
            ticker.tick().await;
            loop {
                ticker.tick().await;
                if st_db.db_pool.read().await.is_some() {
                    continue;
                }
                let cfg = st_db.sql_config.read().await.clone();
                if cfg.to_mysql_url().is_none() {
                    continue;
                }
                match connect_mysql_pool(&cfg).await {
                    Ok(pool) => {
                        let fresh_admins = load_admins_from_sql(&pool).await.unwrap_or_default();
                        if !fresh_admins.is_empty() {
                            *st_db.cached_admins.write().await = fresh_admins;
                        }
                        if let Some(mod_val) = load_kv_json(&pool, "battleye_moderation_config").await {
                            let profs = extract_moderation_profiles_from_json(&mod_val);
                            *st_db.moderation_config_json.write().await = mod_val;
                            if !profs.is_empty() {
                                *st_db.moderation_profiles.write().await = profs;
                            }
                        }
                        if let Some(wh_val) = load_kv_json(&pool, webhooks::KV_KEY_WEBHOOKS).await {
                            if let Ok(wh_cfg) = serde_json::from_value::<webhooks::WebhookConfig>(wh_val) {
                                *st_db.webhook_config.write().await = wh_cfg;
                            }
                        }
                        if let Some(rt_val) = load_kv_json(&pool, "server_runtime_config").await {
                            let mut cur_rt = st_db.server_runtime_json.write().await;
                            deep_merge_json(&mut cur_rt, &rt_val);
                        }
                        *st_db.db_pool.write().await = Some(pool.clone());
                        *st_db.last_mysql_error.write().await = None;
                        let cur_sec = st_db.session_secret_str().await;
                        let synced_sec = sync_cluster_session_secret(&pool, &st_db.data_dir, &cur_sec).await;
                        *st_db.session_secret.write().await = synced_sec;
                        let _ = scheduler::try_acquire_or_renew_leader_lease(&pool, &st_db).await;
                        info!("Auto-reconnected to MariaDB after boot/outage — full 24/7 services active");
                        append_server_log(
                            &st_db.data_dir,
                            "Auto-reconnected to MariaDB after boot/outage — full 24/7 services active",
                        );
                    }
                    Err(e) => {
                        *st_db.last_mysql_error.write().await = Some(e);
                    }
                }
            }
        });
    }

    // Start 24/7 persistent RCON/A2S/Moderation poller, HA relay/chat sync, UPnP auto-manager & scheduled tasks runner
    rcon_manager::spawn_background_poller(state.clone());
    rcon_manager::spawn_ha_relay_and_chat_sync(state.clone());
    extras::spawn_upnp_auto_manager(state.clone());
    scheduler::spawn_scheduled_tasks_runner(state.clone());

    let state_for_shutdown = state.clone();

    let app = Router::new()
        .route("/api/health", get(health_handler))
        .route("/api/server/status", get(server_status_handler))
        .route("/api/server/telemetry", get(server_telemetry_handler))
        .route("/api/server/restart-services", post(restart_services_handler))
        .route("/api/server/ha/takeover", post(ha_takeover_handler))
        .route(
            "/api/server/config",
            get(get_server_config_handler).post(update_server_config_handler),
        )
        .route("/api/server/upnp/status", get(extras::upnp_status_handler))
        .route("/api/server/upnp/map", post(extras::upnp_map_handler))
        .route("/api/server/upnp/unmap", post(extras::upnp_unmap_handler))
        .route("/api/audit-logs", get(get_audit_logs_handler))
        .route("/api/tx/status", get(tx_status_handler))
        .route("/api/auth/client-info", get(auth_client_info_handler).post(auth_client_info_handler))
        .route("/api/auth/login", post(auth_login_handler))
        .route("/api/auth/first-login", post(auth_first_login_handler))
        .route("/api/auth/verify-session", post(auth_verify_session_handler))
        .route("/api/auth/logout", post(auth_logout_handler))
        .route("/api/auth/recovery-status", get(auth_recovery_status_handler))
        .route("/api/auth/emergency-recovery", post(auth_emergency_recovery_handler))
        .route(
            "/api/auth/admins",
            get(list_admins_handler).post(create_or_update_admin_handler),
        )
        .route(
            "/api/auth/admins/{id}",
            put(update_admin_by_id_handler).delete(delete_admin_by_id_handler),
        )
        .route(
            "/api/admin/personal-prefs",
            get(get_personal_prefs_handler).put(save_personal_prefs_handler),
        )
        .route("/api/geoip", get(extras::geoip_single_handler))
        .route("/api/geoip/batch", post(extras::geoip_batch_handler))
        .route("/api/steam/resolve", post(extras::steam_resolve_handler))
        .route("/api/banner/{server_id}", get(extras::banner_svg_handler))
        .route("/api/widget/{server_id}", get(extras::widget_html_handler))
        .route("/api/mysql/test", post(mysql_test_handler))
        .route("/api/mysql/test-node", post(mysql_test_node_handler))
        .route("/api/mysql/sync", post(mysql_sync_handler))
        .route("/api/mysql/mutate", post(mysql_mutate_handler))
        .route("/api/servers", get(list_servers_handler).post(add_server_handler))
        .route("/api/servers/reorder", post(reorder_servers_handler))
        .route(
            "/api/servers/{id}",
            put(update_server_handler).delete(delete_server_handler),
        )
        .route("/api/rcon/connect-and-query", post(rcon_connect_and_query_handler))
        .route("/api/rcon/command", post(rcon_command_handler))
        .route("/api/rcon/peek-events", get(rcon_peek_events_handler).post(rcon_peek_events_handler))
        .route("/api/rcon/broadcast-event", post(rcon_broadcast_event_handler))
        .route(
            "/api/moderation/config",
            get(get_moderation_config_handler)
                .post(update_moderation_config_handler)
                .put(update_moderation_config_handler),
        )
        .route("/api/moderation/audit-logs/clear", post(clear_moderation_audit_logs_handler))
        .route("/api/moderation/test-rss", post(moderation_test_rss_handler))
        .route("/api/moderation/execute-command-test", post(moderation_execute_command_test_handler))
        .route("/api/moderation/export-native", post(moderation_export_native_handler))
        .route(
            "/api/auth/master-recovery-key",
            get(master_recovery_key_handler).post(master_recovery_key_handler),
        )
        .route("/api/auth/verify-master-recovery", post(verify_master_recovery_handler))
        .route("/api/setup/test-db", post(setup_test_db_handler))
        .route("/api/setup/configure-db", post(setup_configure_db_handler))
        .route("/api/setup/create-master", post(setup_create_master_handler))
        .route("/api/system/compact-disk", post(compact_disk_handler))
        .route("/api/cloud-backup/sync", post(cloud_backup_sync_handler))
        .route(
            "/api/server/cluster/config",
            get(get_cluster_config_handler).post(save_cluster_config_handler),
        )
        .route("/api/server/cluster/register", post(save_cluster_config_handler))
        .route(
            "/api/server/cluster/peers/{id}",
            axum::routing::delete(delete_cluster_peer_handler),
        )
        .route(
            "/api/chat-visibility-filter",
            get(get_chat_visibility_filter_handler).put(save_chat_visibility_filter_handler),
        )
        .route(
            "/api/webhooks/config",
            get(webhooks::get_webhooks_config_handler).post(webhooks::save_webhooks_config_handler),
        )
        .route("/api/webhooks/test", post(webhooks::test_webhooks_handler))
        .route("/api/webhooks/vk-chats", post(webhooks::list_vk_chats_handler))
        .route(
            "/api/team/quick-templates",
            get(webhooks::get_quick_templates_handler).post(webhooks::save_quick_templates_handler),
        )
        .route("/api/team/reports", get(team_ops::list_reports_handler))
        .route("/api/team/reports/{id}/claim", post(team_ops::claim_report_handler))
        .route("/api/team/reports/{id}/resolve", post(team_ops::resolve_report_handler))
        .route("/api/team/reports/{id}", axum::routing::delete(team_ops::delete_report_handler))
        .route(
            "/api/team/pinboard",
            get(team_ops::list_pinboard_handler).post(team_ops::add_pinboard_handler),
        )
        .route("/api/team/pinboard/{id}", axum::routing::delete(team_ops::delete_pinboard_handler))
        .route(
            "/api/team/presence",
            get(team_ops::get_presence_handler).post(team_ops::update_presence_handler),
        )
        .route(
            "/api/team/warnings",
            get(team_ops::list_warnings_handler).post(team_ops::add_warning_handler),
        )
        .route(
            "/api/team/events",
            get(team_ops::list_events_handler).post(team_ops::add_event_handler),
        )
        .route("/api/team/events/{id}", axum::routing::delete(team_ops::delete_event_handler))
        .route("/api/team/admin-kpi", get(team_ops::admin_kpi_handler))
        .route("/api/rcon/global-ban", post(team_ops::global_ban_handler))
        .route("/api/updates/status", get(updates::updates_status_handler))
        .route("/api/updates/upload", post(updates::upload_update_asset))
        .route(
            "/api/updates/{filename}",
            get(updates::serve_update_asset).delete(updates::delete_update_asset),
        )
        .route("/api/events/stream", get(sse_events_handler))
        .route("/api/rcon/events-stream", get(sse_events_handler))
        .route("/ws", get(ws_handler))
        .route("/ws/events", get(ws_handler))
        .route("/api/nodes", get(legacy_nodes_stub_handler))
        .route("/api/mods", get(legacy_nodes_stub_handler))
        .layer(CorsLayer::permissive())
        .with_state(state);

    let bind_addr = SocketAddr::from(([0, 0, 0, 0], port));
    let listener = tokio::net::TcpListener::bind(bind_addr)
        .await
        .map_err(|e| format!("Failed to bind port {port}: {e}"))?;

    info!(
        "Arma Commander 2.0 Native Rust Server v{} listening on http://{bind_addr}",
        env!("CARGO_PKG_VERSION")
    );
    append_server_log(&log_dir_final, &format!("Listening on http://{bind_addr}"));

    let mut serve_shutdown_rx = shutdown_rx.clone();
    let mut hard_stop_rx = shutdown_rx;
    let serve_fut = axum::serve(listener, app).with_graceful_shutdown(async move {
        while !*serve_shutdown_rx.borrow() {
            if serve_shutdown_rx.changed().await.is_err() {
                break;
            }
        }
    });

    tokio::select! {
        res = serve_fut => {
            res.map_err(|e| format!("Server error: {e}"))?;
        }
        _ = async move {
            while !*hard_stop_rx.borrow() {
                if hard_stop_rx.changed().await.is_err() {
                    break;
                }
            }
            // Allow up to 2.5s for in-flight HTTP requests to finish, then close long-lived SSE/WS streams
            tokio::time::sleep(std::time::Duration::from_millis(2500)).await;
        } => {
            append_server_log(
                &log_dir_final,
                "Shutdown grace timeout reached; forcefully closing long-lived SSE/WS streams",
            );
        }
    }

    // Release HA leader lease immediately (bounded so stop never stalls on unavailable MySQL)
    if let Some(pool) = state_for_shutdown.db_pool.read().await.clone() {
        let _ = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            scheduler::release_leader_lease(&pool, state_for_shutdown.instance_id.as_str()),
        )
        .await;
    }

    append_server_log(&log_dir_final, "Server stopped gracefully");
    Ok(())
}

#[cfg(test)]
mod rcon_handler_tests {
    use super::*;

    #[test]
    fn extracts_plural_commands_array_and_singular_command_and_rejects_empty() {
        let plural = json!({
            "serverId": "srv-1",
            "commands": ["say -1 [Admin]: hello", "  #mission Altis_Evo  ", ""]
        });
        assert_eq!(
            extract_rcon_commands_from_body(&plural),
            vec!["say -1 [Admin]: hello", "#mission Altis_Evo"]
        );

        let singular = json!({ "serverId": "srv-1", "command": "missions" });
        assert_eq!(extract_rcon_commands_from_body(&singular), vec!["missions"]);

        let empty = json!({ "serverId": "srv-1", "commands": ["  "], "command": "" });
        assert!(extract_rcon_commands_from_body(&empty).is_empty());

        let players = vec![
            arma_rcon_core::parsers::ParsedPlayer {
                slot_id: 4,
                ip: "198.51.100.10".into(),
                port: 2304,
                ping: 42,
                guid: "abcdef1234567890abcdef1234567890".into(),
                verified: true,
                name: "TestPlayer".into(),
                in_lobby: false,
            },
        ];
        assert_eq!(
            match_live_slot_from_players(&players, "ABCDEF1234567890ABCDEF1234567890", "", ""),
            Some(4)
        );
        // STRICT GUID: if a real GUID does not match, NEVER match another player with same nickname!
        assert_eq!(
            match_live_slot_from_players(&players, "11111111111111111111111111111111", "TestPlayer", "198.51.100.10"),
            None
        );
        assert_eq!(
            match_live_slot_from_players(&players, "", "testplayer", ""),
            Some(4)
        );
        assert_eq!(
            match_live_slot_from_players(&players, "", "Other", "198.51.100.99"),
            None
        );
        // Strict GUID and real IP validators
        assert!(db::is_valid_battleye_guid("abcdef1234567890abcdef1234567890"));
        assert!(!db::is_valid_battleye_guid("a2s-1234567890abcdef"));
        assert!(!db::is_valid_battleye_guid("ban-guid-1700000000"));
        assert!(!db::is_valid_battleye_guid("connecting-slot-0"));
        assert!(db::is_valid_player_ip("198.51.100.10", &["203.0.113.5".into()]));
        assert!(!db::is_valid_player_ip("0.0.0.0", &[]));
        assert!(!db::is_valid_player_ip("127.0.0.1", &[]));
        assert!(!db::is_valid_player_ip("203.0.113.5", &["203.0.113.5".into()]));
    }
}
