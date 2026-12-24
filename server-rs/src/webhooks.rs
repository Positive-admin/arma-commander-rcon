use crate::auth::require_admin;
use crate::db::{load_kv_json, save_kv_json};
use crate::state::AppState;
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tracing::warn;

pub const KV_KEY_WEBHOOKS: &str = "webhook_integrations_config";
pub const KV_KEY_QUICK_TEMPLATES: &str = "team_quick_templates";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub discord_webhook_url: String,
    #[serde(default)]
    pub telegram_bot_token: String,
    #[serde(default)]
    pub telegram_chat_id: String,
    #[serde(default)]
    pub vk_group_token: String,
    #[serde(default)]
    pub vk_peer_id: String,
    #[serde(default)]
    pub vk_wall_post_enabled: bool,
    #[serde(default)]
    pub vk_wall_group_id: String,
    #[serde(default)]
    pub vk_wall_token: String,
    #[serde(default = "default_true")]
    pub on_ban: bool,
    #[serde(default = "default_true")]
    pub on_unban: bool,
    #[serde(default = "default_true")]
    pub on_kick: bool,
    #[serde(default = "default_true")]
    pub on_comment: bool,
    #[serde(default = "default_true")]
    pub on_server_down: bool,
    #[serde(default = "default_true")]
    pub on_server_up: bool,
    #[serde(default = "default_true")]
    pub on_fps_drop: bool,
    #[serde(default = "default_true")]
    pub on_moderation: bool,
    #[serde(default = "default_true")]
    pub on_player_report: bool,
    #[serde(default = "default_report_keywords")]
    pub report_keywords: Vec<String>,
    #[serde(default = "default_down_fail_threshold")]
    pub server_down_fail_threshold: u32,
    #[serde(default = "default_down_min_sec")]
    pub server_down_min_sec: u64,
    #[serde(default = "default_status_cooldown_sec")]
    pub server_status_cooldown_sec: u64,
}

fn default_true() -> bool {
    true
}

fn default_down_fail_threshold() -> u32 {
    4
}

fn default_down_min_sec() -> u64 {
    45
}

fn default_status_cooldown_sec() -> u64 {
    120
}

fn default_report_keywords() -> Vec<String> {
    vec![
        "!report".to_string(),
        "!admin".to_string(),
        "!жалоба".to_string(),
    ]
}

impl Default for WebhookConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            discord_webhook_url: String::new(),
            telegram_bot_token: String::new(),
            telegram_chat_id: String::new(),
            vk_group_token: String::new(),
            vk_peer_id: String::new(),
            vk_wall_post_enabled: false,
            vk_wall_group_id: String::new(),
            vk_wall_token: String::new(),
            on_ban: true,
            on_unban: true,
            on_kick: true,
            on_comment: true,
            on_server_down: true,
            on_server_up: true,
            on_fps_drop: true,
            on_moderation: true,
            on_player_report: true,
            report_keywords: default_report_keywords(),
            server_down_fail_threshold: default_down_fail_threshold(),
            server_down_min_sec: default_down_min_sec(),
            server_status_cooldown_sec: default_status_cooldown_sec(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickTemplateItem {
    pub id: String,
    pub label: String,
    pub text: String,
    #[serde(default)]
    pub duration: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamQuickTemplates {
    pub ban_reasons: Vec<QuickTemplateItem>,
    pub kick_reasons: Vec<QuickTemplateItem>,
    pub chat_replies: Vec<QuickTemplateItem>,
}

impl Default for TeamQuickTemplates {
    fn default() -> Self {
        Self {
            ban_reasons: vec![
                QuickTemplateItem {
                    id: "ban-tk".into(),
                    label: "Тимкилл на базе".into(),
                    text: "Намеренный тимкилл на базе (нарушение правил)".into(),
                    duration: Some("24 часа".into()),
                },
                QuickTemplateItem {
                    id: "ban-insult".into(),
                    label: "Оскорбления".into(),
                    text: "Оскорбление игроков / администрации в чате".into(),
                    duration: Some("6 часов".into()),
                },
                QuickTemplateItem {
                    id: "ban-cheat".into(),
                    label: "Читы / скрипты".into(),
                    text: "Использование стороннего ПО / скриптов".into(),
                    duration: Some("Навсегда".into()),
                },
                QuickTemplateItem {
                    id: "ban-grief".into(),
                    label: "Гриферство".into(),
                    text: "Уничтожение союзной техники / саботаж".into(),
                    duration: Some("3 дня".into()),
                },
            ],
            kick_reasons: vec![
                QuickTemplateItem {
                    id: "kick-afk".into(),
                    label: "AFK / простой".into(),
                    text: "Длительный простой (AFK) в слоте".into(),
                    duration: None,
                },
                QuickTemplateItem {
                    id: "kick-nick".into(),
                    label: "Некорректный ник".into(),
                    text: "Смените никнейм согласно правилам сервера".into(),
                    duration: None,
                },
                QuickTemplateItem {
                    id: "kick-warn".into(),
                    label: "Предупреждение".into(),
                    text: "Предупреждение от администратора: соблюдайте правила!".into(),
                    duration: None,
                },
                QuickTemplateItem {
                    id: "kick-ping".into(),
                    label: "Высокий пинг".into(),
                    text: "Критический пинг / нестабильное соединение".into(),
                    duration: None,
                },
            ],
            chat_replies: vec![
                QuickTemplateItem {
                    id: "chat-restart5".into(),
                    label: "Рестарт 5 мин".into(),
                    text: "Внимание! Плановый перезапуск сервера через 5 минут.".into(),
                    duration: None,
                },
                QuickTemplateItem {
                    id: "chat-rules".into(),
                    label: "Правила".into(),
                    text: "Напоминаем: тимкилл на базе, оскорбления и саботаж запрещены!".into(),
                    duration: None,
                },
                QuickTemplateItem {
                    id: "chat-admin-here".into(),
                    label: "Админ на связи".into(),
                    text: "Администрация на связи — опишите проблему и укажите ник нарушителя.".into(),
                    duration: None,
                },
                QuickTemplateItem {
                    id: "chat-no-spam".into(),
                    label: "Без флуда".into(),
                    text: "Пожалуйста, не флудите в общем чате.".into(),
                    duration: None,
                },
            ],
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub enum WebhookEventKind {
    Ban,
    Unban,
    Kick,
    Comment,
    ServerDown,
    ServerUp,
    FpsDrop,
    Moderation,
    PlayerReport,
}

fn escape_html(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

pub fn dispatch_webhook_event(
    state: AppState,
    kind: WebhookEventKind,
    title: String,
    description: String,
    color_decimal: u32,
) {
    tokio::spawn(async move {
        let cfg = state.webhook_config.read().await.clone();
        if !cfg.enabled {
            return;
        }
        let allowed = match kind {
            WebhookEventKind::Ban => cfg.on_ban,
            WebhookEventKind::Unban => cfg.on_unban,
            WebhookEventKind::Kick => cfg.on_kick,
            WebhookEventKind::Comment => cfg.on_comment,
            WebhookEventKind::ServerDown => cfg.on_server_down,
            WebhookEventKind::ServerUp => cfg.on_server_up,
            WebhookEventKind::FpsDrop => cfg.on_fps_drop,
            WebhookEventKind::Moderation => cfg.on_moderation,
            WebhookEventKind::PlayerReport => cfg.on_player_report,
        };
        if !allowed {
            return;
        }
        let _ = send_webhook_payload(&state.http_client, &cfg, &title, &description, color_decimal)
            .await;
    });
}

async fn send_webhook_payload(
    client: &reqwest::Client,
    cfg: &WebhookConfig,
    title: &str,
    description: &str,
    color_decimal: u32,
) -> (Option<String>, Option<String>, Option<String>, Option<String>) {
    let mut discord_res: Option<String> = None;
    let mut tg_res: Option<String> = None;
    let mut vk_chat_res: Option<String> = None;
    let mut vk_wall_res: Option<String> = None;

    let discord_url = cfg.discord_webhook_url.trim();
    if discord_url.starts_with("https://") || discord_url.starts_with("http://") {
        let payload = json!({
            "username": "Arma Commander 24/7",
            "embeds": [{
                "title": title,
                "description": description,
                "color": color_decimal,
                "footer": { "text": "Arma Commander • Управляющий сервер 24/7" },
                "timestamp": Utc::now().to_rfc3339(),
            }]
        });
        match client.post(discord_url).json(&payload).send().await {
            Ok(resp) if resp.status().is_success() => {
                discord_res = Some("OK".to_string());
            }
            Ok(resp) => {
                let code = resp.status();
                warn!("Discord webhook returned HTTP {code}");
                discord_res = Some(format!("HTTP {code}"));
            }
            Err(e) => {
                warn!("Discord webhook send error: {e}");
                discord_res = Some(format!("ERR: {e}"));
            }
        }
    }

    let tg_token = cfg.telegram_bot_token.trim();
    let tg_chat = cfg.telegram_chat_id.trim();
    if !tg_token.is_empty() && !tg_chat.is_empty() {
        let tg_url = format!("https://api.telegram.org/bot{tg_token}/sendMessage");
        let html_text = format!(
            "<b>{}</b>\n{}\n<i>Arma Commander 24/7</i>",
            escape_html(title),
            escape_html(description)
        );
        let payload = json!({
            "chat_id": tg_chat,
            "text": html_text,
            "parse_mode": "HTML",
            "disable_web_page_preview": true,
        });
        match client.post(&tg_url).json(&payload).send().await {
            Ok(resp) if resp.status().is_success() => {
                tg_res = Some("OK".to_string());
            }
            Ok(resp) => {
                let code = resp.status();
                warn!("Telegram webhook returned HTTP {code}");
                tg_res = Some(format!("HTTP {code}"));
            }
            Err(e) => {
                warn!("Telegram webhook send error: {e}");
                tg_res = Some(format!("ERR: {e}"));
            }
        }
    }

    // VKontakte (VK API) — Admin group chat / DM (messages.send)
    let vk_token = cfg.vk_group_token.trim();
    let vk_peer = cfg.vk_peer_id.trim();
    if !vk_token.is_empty() && !vk_peer.is_empty() {
        let random_id: u32 = rand::random();
        let vk_text = format!("{title}\n{description}\n— Arma Commander 24/7");
        let form_params = [
            ("peer_id", vk_peer.to_string()),
            ("random_id", random_id.to_string()),
            ("message", vk_text),
            ("access_token", vk_token.to_string()),
            ("v", "5.199".to_string()),
        ];
        match client
            .post("https://api.vk.com/method/messages.send")
            .form(&form_params)
            .send()
            .await
        {
            Ok(resp) => {
                let body: Value = resp.json().await.unwrap_or_else(|_| json!({}));
                if body.get("error").is_some() {
                    let msg = body
                        .pointer("/error/error_msg")
                        .and_then(|v| v.as_str())
                        .unwrap_or("VK API error");
                    let code = body
                        .pointer("/error/error_code")
                        .and_then(|v| v.as_i64())
                        .unwrap_or(0);
                    warn!("VK messages.send error ({code}): {msg}");
                    let friendly = if msg.to_ascii_lowercase().contains("chat was disabled")
                        || code == 945
                        || code == 917
                    {
                        format!(
                            "VK ({code}): {msg} — проверьте Peer ID (нажмите «Найти беседы ВК») и убедитесь, что в группе ВК включены «Сообщения сообщества → Возможности ботов → Разрешить добавлять в беседы», а бот добавлен в беседу админов с правами администратора."
                        )
                    } else {
                        format!("VK ({code}): {msg}")
                    };
                    vk_chat_res = Some(friendly);
                } else {
                    vk_chat_res = Some("OK".to_string());
                }
            }
            Err(e) => {
                warn!("VK messages.send network error: {e}");
                vk_chat_res = Some(format!("ERR: {e}"));
            }
        }
    }

    // VKontakte (VK API) — Optional community group wall post (wall.post)
    let vk_wall_token = cfg.vk_wall_token.trim();
    let vk_wall_group = cfg.vk_wall_group_id.trim();
    if cfg.vk_wall_post_enabled && !vk_wall_token.is_empty() && !vk_wall_group.is_empty() {
        let owner_id = if vk_wall_group.starts_with('-') {
            vk_wall_group.to_string()
        } else {
            format!("-{vk_wall_group}")
        };
        let vk_text = format!("{title}\n{description}\n\n#ArmaCommander");
        let form_params = [
            ("owner_id", owner_id),
            ("from_group", "1".to_string()),
            ("message", vk_text),
            ("access_token", vk_wall_token.to_string()),
            ("v", "5.199".to_string()),
        ];
        match client
            .post("https://api.vk.com/method/wall.post")
            .form(&form_params)
            .send()
            .await
        {
            Ok(resp) => {
                let body: Value = resp.json().await.unwrap_or_else(|_| json!({}));
                if body.get("error").is_some() {
                    let msg = body
                        .pointer("/error/error_msg")
                        .and_then(|v| v.as_str())
                        .unwrap_or("VK Wall error");
                    vk_wall_res = Some(format!("VK Wall: {msg}"));
                } else {
                    vk_wall_res = Some("OK".to_string());
                }
            }
            Err(e) => {
                vk_wall_res = Some(format!("ERR: {e}"));
            }
        }
    }

    (discord_res, tg_res, vk_chat_res, vk_wall_res)
}

pub async fn get_webhooks_config_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Response {
    let admin = match require_admin(&state, &headers, None).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };
    if !admin.is_master_or_senior() {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "success": false, "error": "Только для Мастер-Администратора" })),
        )
            .into_response();
    }
    let cfg = state.webhook_config.read().await.clone();
    Json(json!({ "success": true, "config": cfg })).into_response()
}

pub async fn save_webhooks_config_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let admin = match require_admin(&state, &headers, None).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };
    if !admin.is_master_or_senior() {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "success": false, "error": "Только для Мастер-Администратора" })),
        )
            .into_response();
    }
    let raw = body.get("config").cloned().unwrap_or(body);
    let parsed: WebhookConfig = match serde_json::from_value(raw) {
        Ok(c) => c,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "success": false, "error": format!("Неверный формат: {e}") })),
            )
                .into_response();
        }
    };
    *state.webhook_config.write().await = parsed.clone();
    if let Some(pool) = state.db_pool.read().await.clone() {
        if let Ok(val) = serde_json::to_value(&parsed) {
            let _ = save_kv_json(&pool, KV_KEY_WEBHOOKS, &val).await;
        }
    }
    state
        .broadcast_event(
            "webhooks:config_updated",
            json!({ "config": parsed, "updatedBy": admin.nickname }),
            json!({}),
        )
        .await;
    Json(json!({ "success": true, "config": parsed })).into_response()
}

pub async fn test_webhooks_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let admin = match require_admin(&state, &headers, None).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };
    if !admin.is_master_or_senior() {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "success": false, "error": "Только для Мастер-Администратора" })),
        )
            .into_response();
    }
    let cfg: WebhookConfig = if let Some(raw) = body.get("config").cloned() {
        serde_json::from_value(raw).unwrap_or_else(|_| WebhookConfig::default())
    } else {
        state.webhook_config.read().await.clone()
    };

    let (discord_status, telegram_status, vk_status, vk_wall_status) = send_webhook_payload(
        &state.http_client,
        &cfg,
        "Тестовое уведомление Arma Commander",
        &format!(
            "Проверка связи от администратора {}. Интеграция уведомлений активна и готова к работе!",
            admin.nickname
        ),
        0x10B981,
    )
    .await;

    let any_sent = discord_status.is_some()
        || telegram_status.is_some()
        || vk_status.is_some()
        || vk_wall_status.is_some();
    let ok = any_sent
        && discord_status.as_deref().unwrap_or("OK") == "OK"
        && telegram_status.as_deref().unwrap_or("OK") == "OK"
        && vk_status.as_deref().unwrap_or("OK") == "OK"
        && vk_wall_status.as_deref().unwrap_or("OK") == "OK";

    Json(json!({
        "success": ok,
        "discord": discord_status,
        "telegram": telegram_status,
        "vk": vk_status,
        "vkWall": vk_wall_status,
        "error": if !any_sent {
            Some("Укажите Discord Webhook URL, Telegram Bot Token + Chat ID или ВКонтакте Token + Peer ID")
        } else {
            None
        }
    }))
    .into_response()
}

pub async fn list_vk_chats_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let admin = match require_admin(&state, &headers, None).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };
    if !admin.is_master_or_senior() {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "success": false, "error": "Только для Мастер-Администратора" })),
        )
            .into_response();
    }
    let token = body
        .get("vkGroupToken")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| String::new());
    let token = if token.is_empty() {
        state.webhook_config.read().await.vk_group_token.trim().to_string()
    } else {
        token
    };
    if token.is_empty() {
        return Json(json!({ "success": false, "error": "Сначала вставьте токен сообщества ВК" }))
            .into_response();
    }

    let mut chats: Vec<Value> = Vec::new();
    let mut last_err: Option<String> = None;

    // 1. Probe group chats via messages.getConversationsById (VK API does NOT return group chats in getConversations for community tokens)
    let peer_ids_csv = (1..=30)
        .map(|n| format!("{}", 2_000_000_000i64 + n))
        .collect::<Vec<_>>()
        .join(",");
    let by_id_params = [
        ("peer_ids", peer_ids_csv),
        ("access_token", token.clone()),
        ("v", "5.199".to_string()),
    ];
    if let Ok(resp) = state
        .http_client
        .post("https://api.vk.com/method/messages.getConversationsById")
        .form(&by_id_params)
        .send()
        .await
    {
        if let Ok(val) = resp.json::<Value>().await {
            if let Some(items) = val.pointer("/response/items").and_then(|v| v.as_array()) {
                for conv in items {
                    let Some(peer_id) = conv.pointer("/peer/id").and_then(|v| v.as_i64()) else {
                        continue;
                    };
                    let can_write = conv
                        .pointer("/can_write/allowed")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(true);
                    let title = conv
                        .pointer("/chat_settings/title")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| format!("Беседа #{peer_id}"));
                    chats.push(json!({
                        "peerId": peer_id.to_string(),
                        "type": "chat",
                        "title": title,
                        "canWrite": can_write,
                    }));
                }
            } else if let Some(err) = val.get("error") {
                let msg = err.get("error_msg").and_then(|v| v.as_str()).unwrap_or("VK API error");
                let code = err.get("error_code").and_then(|v| v.as_i64()).unwrap_or(0);
                last_err = Some(format!("VK ({code}): {msg}"));
            }
        }
    }

    // 2. Also include recent user DMs via messages.getConversations
    let form_params = [
        ("count", "10".to_string()),
        ("filter", "all".to_string()),
        ("access_token", token),
        ("v", "5.199".to_string()),
    ];
    match state
        .http_client
        .post("https://api.vk.com/method/messages.getConversations")
        .form(&form_params)
        .send()
        .await
    {
        Ok(resp) => {
            let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
            if let Some(err) = val.get("error") {
                if chats.is_empty() {
                    let msg = err
                        .get("error_msg")
                        .and_then(|v| v.as_str())
                        .unwrap_or("VK API error");
                    let code = err.get("error_code").and_then(|v| v.as_i64()).unwrap_or(0);
                    return Json(json!({
                        "success": false,
                        "error": format!("VK ({code}): {msg}")
                    }))
                    .into_response();
                }
            }
            if let Some(items) = val.pointer("/response/items").and_then(|v| v.as_array()) {
                for it in items {
                    let Some(conv) = it.get("conversation") else { continue };
                    let Some(peer_id) = conv.pointer("/peer/id").and_then(|v| v.as_i64()) else { continue };
                    let peer_str = peer_id.to_string();
                    if chats.iter().any(|c| c.get("peerId").and_then(|v| v.as_str()) == Some(&peer_str)) {
                        continue;
                    }
                    let peer_type = conv.pointer("/peer/type").and_then(|v| v.as_str()).unwrap_or("user");
                    let title = conv
                        .pointer("/chat_settings/title")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| {
                            if peer_type == "chat" {
                                format!("Беседа #{peer_id}")
                            } else {
                                format!("Диалог #{peer_id}")
                            }
                        });
                    let can_write = conv
                        .pointer("/can_write/allowed")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(true);
                    chats.push(json!({
                        "peerId": peer_str,
                        "type": peer_type,
                        "title": title,
                        "canWrite": can_write,
                    }));
                }
            }
            Json(json!({ "success": true, "chats": chats })).into_response()
        }
        Err(e) => {
            if !chats.is_empty() {
                Json(json!({ "success": true, "chats": chats })).into_response()
            } else {
                Json(json!({ "success": false, "error": last_err.unwrap_or_else(|| format!("Ошибка сети VK: {e}")) }))
                    .into_response()
            }
        }
    }
}

pub async fn get_quick_templates_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Response {
    if let Err((c, m)) = require_admin(&state, &headers, None).await {
        return (c, Json(json!({ "success": false, "error": m }))).into_response();
    }
    let templates = if let Some(pool) = state.db_pool.read().await.clone() {
        load_kv_json(&pool, KV_KEY_QUICK_TEMPLATES)
            .await
            .and_then(|v| serde_json::from_value::<TeamQuickTemplates>(v).ok())
            .unwrap_or_default()
    } else {
        TeamQuickTemplates::default()
    };
    Json(json!({ "success": true, "templates": templates })).into_response()
}

pub async fn save_quick_templates_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let admin = match require_admin(&state, &headers, None).await {
        Ok(a) => a,
        Err((c, m)) => return (c, Json(json!({ "success": false, "error": m }))).into_response(),
    };
    let raw = body.get("templates").cloned().unwrap_or(body);
    let parsed: TeamQuickTemplates = match serde_json::from_value(raw) {
        Ok(t) => t,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "success": false, "error": format!("Неверный формат шаблонов: {e}") })),
            )
                .into_response();
        }
    };
    if let Some(pool) = state.db_pool.read().await.clone() {
        if let Ok(val) = serde_json::to_value(&parsed) {
            let _ = save_kv_json(&pool, KV_KEY_QUICK_TEMPLATES, &val).await;
        }
    }
    state
        .broadcast_event(
            "team:templates_updated",
            json!({ "templates": parsed, "updatedBy": admin.nickname }),
            json!({}),
        )
        .await;
    Json(json!({ "success": true, "templates": parsed })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_templates_are_populated() {
        let t = TeamQuickTemplates::default();
        assert!(!t.ban_reasons.is_empty());
        assert!(!t.kick_reasons.is_empty());
        assert!(!t.chat_replies.is_empty());
    }

    #[test]
    fn html_escaping_sanitizes_telegram_text() {
        assert_eq!(escape_html("<script>&test>"), "&lt;script&gt;&amp;test&gt;");
    }
}
