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

async fn health_handler(State(state): State<AppState>) -> Json<Value> {
    let mysql_ok = state.db_pool.read().await.is_some();
    let cfg = state.sql_config.read().await.clone();
    let upnp = state.upnp_state.read().await.clone();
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
    }))
}

async fn server_status_handler(State(state): State<AppState>) -> Json<Value> {
    let mysql_ok = state.db_pool.read().await.is_some();
    let last_err = state.last_mysql_error.read().await.clone();
    let sessions_count = state.live_sessions.read().await.len();
    let persistent_count = state.persistent_rcon.read().await.len();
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

async fn get_server_config_handler(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, Some("master_or_senior")).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let cfg = state.sql_config.read().await.clone();
    let sessions = state.live_sessions.read().await.len();
    let upnp = state.upnp_state.read().await.clone();
    Json(json!({
        "success": true,
        "runtime": {
            "port": state.listening_port,
            "listenPort": state.listening_port,
            "engine": "rust-native-v2",
            "upnpAdditionalPorts": [],
        },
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
        "metrics": {
            "version": env!("CARGO_PKG_VERSION"),
            "pid": std::process::id(),
            "platform": std::env::consts::OS,
            "uptimeSec": (Utc::now() - state.started_at).num_seconds(),
            "listeningPort": state.listening_port,
            "localIp": upnp.local_ip,
            "externalIp": upnp.external_ip,
            "activeSessions": sessions,
        }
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

    let mut mysql_connected = false;
    let mut mysql_err = None;
    match connect_mysql_pool(&cfg).await {
        Ok(pool) => {
            if let Ok(admins) = load_admins_from_sql(&pool).await {
                *state.cached_admins.write().await = admins;
            }
            if let Some(mod_val) = load_kv_json(&pool, "battleye_moderation_config").await {
                let raw_p = mod_val
                    .get("profiles")
                    .or_else(|| mod_val.pointer("/config/profiles"))
                    .cloned()
                    .unwrap_or(mod_val);
                if let Ok(parsed) = serde_json::from_value::<HashMap<String, ModerationProfile>>(raw_p) {
                    *state.moderation_profiles.write().await = parsed;
                }
            }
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

    let upnp = state.upnp_state.read().await.clone();
    let sessions = state.live_sessions.read().await.len();
    let extra_ports = body
        .pointer("/runtime/upnpAdditionalPorts")
        .cloned()
        .unwrap_or_else(|| json!([]));

    Json(json!({
        "success": true,
        "mysqlConnected": mysql_connected,
        "mysqlError": mysql_err,
        "runtime": {
            "port": state.listening_port,
            "listenPort": state.listening_port,
            "engine": "rust-native-v2",
            "upnpAdditionalPorts": extra_ports,
        },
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
        "metrics": {
            "version": env!("CARGO_PKG_VERSION"),
            "pid": std::process::id(),
            "platform": std::env::consts::OS,
            "uptimeSec": (Utc::now() - state.started_at).num_seconds(),
            "listeningPort": state.listening_port,
            "localIp": upnp.local_ip,
            "externalIp": upnp.external_ip,
            "activeSessions": sessions,
        }
    }))
    .into_response()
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
        let session_token = issue_session_token(&master, &state.session_secret);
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
    let session_token = issue_session_token(&found, &state.session_secret);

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
    let session_token = issue_session_token(&updated, &state.session_secret);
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
    if let Some(tok) = extract_token_from_headers(&headers)
        .or_else(|| body.get("sessionToken").and_then(|v| v.as_str()).map(|s| s.to_string()))
    {
        if let Some((aid, _, _)) = verify_session_token(&tok, &state.session_secret) {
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
                let session_token = issue_session_token(&acc, &state.session_secret);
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
    if !is_local && key_provided != state.session_secret.as_str() {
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
        } else if action == "unbanPlayer" {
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
            let text = payload.get("text").and_then(|v| v.as_str()).unwrap_or("");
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
    Json(mutate_mariadb(&state, "saveServer", &body, &admin).await).into_response()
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
    Json(mutate_mariadb(&state, "saveServer", &body, &admin).await).into_response()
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
    state.live_sessions.write().await.remove(&server_id);
    Json(mutate_mariadb(&state, "deleteServer", &json!({ "id": server_id }), &admin).await)
        .into_response()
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
    Json(mutate_mariadb(&state, "saveServerOrder", &body, &admin).await).into_response()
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

    let target = srv_from_db.unwrap_or_else(|| FullServerRecord {
        id: srv_id,
        name: body.get("serverName").or_else(|| body.get("name")).and_then(|v| v.as_str()).unwrap_or("").into(),
        ip: body.get("ip").and_then(|v| v.as_str()).unwrap_or("").into(),
        port: body.get("port").and_then(|v| v.as_u64()).unwrap_or(2302) as u16,
        rcon_port: body.get("rconPort").and_then(|v| v.as_u64()).unwrap_or(2306) as u16,
        rcon_password: body.get("rconPassword").or_else(|| body.get("password")).and_then(|v| v.as_str()).unwrap_or("").into(),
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
    });

    Json(rcon_manager::inspect_server_once(&state, &target).await).into_response()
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
    let cmd_str = body
        .get("command")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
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

    let target = srv_from_db.unwrap_or_else(|| FullServerRecord {
        id: srv_id.to_string(),
        name: body.get("serverName").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        ip: body.get("ip").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        port: body.get("port").and_then(|v| v.as_u64()).unwrap_or(2302) as u16,
        rcon_port: body.get("rconPort").and_then(|v| v.as_u64()).unwrap_or(2306) as u16,
        rcon_password: body.get("rconPassword").or_else(|| body.get("password")).and_then(|v| v.as_str()).unwrap_or("").to_string(),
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
    });

    match rcon_manager::execute_rcon_on_server(&state, &target, &cmd_str).await {
        Ok(out) => {
            state
                .record_audit(
                    Some(&admin),
                    "rcon:command",
                    "arma_server",
                    srv_id,
                    &target.name,
                    &cmd_str,
                    &client_ip_from_headers(&headers),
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
            Json(json!({
                "success": true,
                "authenticated": true,
                "output": out,
            }))
            .into_response()
        }
        Err(e) => Json(json!({ "success": false, "authenticated": false, "error": e })).into_response(),
    }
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

async fn get_moderation_config_handler(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, None).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let profiles = state.moderation_profiles.read().await.clone();
    let audit_logs = state.moderation_engine.read().await.audit_logs();
    Json(json!({
        "success": true,
        "config": { "profiles": profiles },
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
    if let Err((c, m)) = require_admin(&state, &headers, None).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let raw_profiles = body.get("profiles").cloned().unwrap_or_else(|| {
        body.pointer("/config/profiles").cloned().unwrap_or(body.clone())
    });
    if let Ok(parsed) = serde_json::from_value::<HashMap<String, ModerationProfile>>(raw_profiles.clone()) {
        *state.moderation_profiles.write().await = parsed;
    }
    if let Some(pool) = state.db_pool.read().await.clone() {
        let _ = save_kv_json(&pool, "battleye_moderation_config", &body).await;
    }
    state
        .broadcast_event("moderation:config_updated", json!({ "config": body }), json!({}))
        .await;
    Json(json!({ "success": true })).into_response()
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
    let url = body.get("url").and_then(|v| v.as_str()).unwrap_or("").trim();
    if url.is_empty() {
        return Json(json!({ "success": false, "error": "Укажите URL RSS-ленты" })).into_response();
    }
    match state.http_client.get(url).send().await {
        Ok(resp) if resp.status().is_success() => {
            let text = resp.text().await.unwrap_or_default();
            let title_re = regex::Regex::new(r"(?s)<title>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?</title>").unwrap();
            let titles: Vec<String> = title_re
                .captures_iter(&text)
                .filter_map(|c| c.get(1).map(|m| m.as_str().trim().to_string()))
                .filter(|s| !s.is_empty())
                .take(8)
                .collect();
            Json(json!({ "success": true, "items": titles, "count": titles.len() })).into_response()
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

async fn sse_events_handler(
    State(state): State<AppState>,
) -> Sse<impl tokio_stream::Stream<Item = Result<Event, Infallible>>> {
    let rx = state.sse_tx.subscribe();
    let stream = BroadcastStream::new(rx).filter_map(|msg| match msg {
        Ok(data) => Some(Ok(Event::default().data(data))),
        Err(_) => None,
    });
    Sse::new(stream).keep_alive(KeepAlive::default())
}

async fn ws_handler(State(state): State<AppState>, ws: WebSocketUpgrade) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_ws_client(state, socket))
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

pub async fn run_server_with_shutdown(
    opts: ServerLaunchOptions,
    mut shutdown_rx: tokio::sync::watch::Receiver<bool>,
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

    let session_secret = AppState::load_or_create_session_secret(&data_dir);
    let mut sql_cfg = AppState::load_persisted_sql_config(&data_dir);
    let http_client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(6))
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .unwrap_or_default();

    let mut initial_pool = None;
    let mut initial_admins = Vec::new();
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
                        let raw_p = mod_val
                            .get("profiles")
                            .or_else(|| mod_val.pointer("/config/profiles"))
                            .cloned()
                            .unwrap_or(mod_val);
                        if let Ok(parsed) = serde_json::from_value(raw_p) {
                            initial_moderation_profiles = parsed;
                        }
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
                    let raw_p = mod_val
                        .get("profiles")
                        .or_else(|| mod_val.pointer("/config/profiles"))
                        .cloned()
                        .unwrap_or(mod_val);
                    if let Ok(parsed) = serde_json::from_value(raw_p) {
                        initial_moderation_profiles = parsed;
                    }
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

    let state = AppState {
        started_at: Utc::now(),
        listening_port: port,
        data_dir,
        updates_dir,
        session_secret: Arc::new(session_secret),
        http_client,
        sql_config: Arc::new(RwLock::new(sql_cfg)),
        db_pool: Arc::new(RwLock::new(initial_pool)),
        last_mysql_error: Arc::new(RwLock::new(initial_err)),
        cached_admins: Arc::new(RwLock::new(initial_admins)),
        moderation_profiles: Arc::new(RwLock::new(initial_moderation_profiles)),
        moderation_engine: Arc::new(RwLock::new(ModerationRuntimeEngine::default())),
        persistent_rcon: Arc::new(RwLock::new(HashMap::new())),
        live_sessions: Arc::new(RwLock::new(HashMap::new())),
        recent_events: Arc::new(RwLock::new(VecDeque::with_capacity(200))),
        audit_logs: Arc::new(RwLock::new(VecDeque::with_capacity(1000))),
        rate_limiter: Arc::new(RwLock::new(LoginRateLimiter::default())),
        geoip_cache: Arc::new(RwLock::new(HashMap::new())),
        upnp_state: Arc::new(RwLock::new(UpnpState {
            mapped: false,
            local_ip,
            external_ip: String::new(),
            port,
            gateway_control_url: String::new(),
            last_error: String::new(),
            updated_at: Utc::now().to_rfc3339(),
        })),
        webhook_config: Arc::new(RwLock::new(initial_webhook_cfg)),
        last_online_state: Arc::new(RwLock::new(HashMap::new())),
        presence_map: Arc::new(RwLock::new(HashMap::new())),
        low_fps_tracker: Arc::new(RwLock::new(HashMap::new())),
        sse_tx,
    };

    // Start 24/7 persistent RCON/A2S/Moderation poller + server-side scheduled tasks runner
    rcon_manager::spawn_background_poller(state.clone());
    scheduler::spawn_scheduled_tasks_runner(state.clone());

    let app = Router::new()
        .route("/api/health", get(health_handler))
        .route("/api/server/status", get(server_status_handler))
        .route("/api/server/telemetry", get(server_telemetry_handler))
        .route("/api/server/restart-services", post(restart_services_handler))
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
        .route("/api/moderation/config", get(get_moderation_config_handler).post(update_moderation_config_handler))
        .route("/api/moderation/audit-logs/clear", post(clear_moderation_audit_logs_handler))
        .route("/api/moderation/test-rss", post(moderation_test_rss_handler))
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

    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            let _ = shutdown_rx.changed().await;
        })
        .await
        .map_err(|e| format!("Server error: {e}"))?;

    append_server_log(&log_dir_final, "Server stopped gracefully");
    Ok(())
}
