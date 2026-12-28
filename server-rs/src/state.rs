use arma_moderation_core::{ModerationProfile, ModerationRuntimeEngine};
use arma_rcon_core::PersistentBattlEyeSession;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::MySqlPool;
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::{broadcast, RwLock};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlConnectionConfig {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub password: String,
    pub database: String,
    #[serde(default)]
    pub ssl: bool,
    #[serde(default)]
    pub allow_local_offline_mode: bool,
    #[serde(default)]
    pub force_local_offline_mode: bool,
    #[serde(default)]
    pub update_source_type: String,
    #[serde(default)]
    pub github_release_url: String,
    #[serde(default)]
    pub update_server_url: String,
}

impl Default for SqlConnectionConfig {
    fn default() -> Self {
        Self {
            host: String::new(),
            port: 3306,
            user: String::new(),
            password: String::new(),
            database: "arma_commander".to_string(),
            ssl: false,
            allow_local_offline_mode: true,
            force_local_offline_mode: false,
            update_source_type: "server".to_string(),
            github_release_url: "https://github.com/Positive-admin/arma-commander-rcon/releases"
                .to_string(),
            update_server_url: String::new(),
        }
    }
}

impl SqlConnectionConfig {
    pub fn to_mysql_url(&self) -> Option<String> {
        let host = self.host.trim();
        let user = self.user.trim();
        let db = self.database.trim();
        if host.is_empty() || user.is_empty() || db.is_empty() {
            return None;
        }
        let port = if self.port == 0 { 3306 } else { self.port };
        let enc_user = percent_encode_userinfo(user);
        let enc_pass = percent_encode_userinfo(&self.password);
        Some(format!("mysql://{enc_user}:{enc_pass}@{host}:{port}/{db}"))
    }
}

fn percent_encode_userinfo(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for b in raw.bytes() {
        let keep = b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~');
        if keep {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminAccountRecord {
    pub id: String,
    pub login: String,
    #[serde(default)]
    pub password_hash: String,
    pub nickname: String,
    pub role: String,
    #[serde(default = "default_true")]
    pub is_active: bool,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub last_login: String,
    #[serde(default)]
    pub last_active_at: String,
    #[serde(default)]
    pub must_change_credentials: bool,
    #[serde(default)]
    pub can_manage_servers: bool,
    #[serde(default)]
    pub remember_token: Option<String>,
    #[serde(default)]
    pub last_login_ip: Option<String>,
    #[serde(default)]
    pub last_login_device: Option<String>,
    #[serde(default)]
    pub permissions: serde_json::Value,
}

fn default_true() -> bool {
    true
}

impl AdminAccountRecord {
    pub fn sanitize_for_client(&self) -> serde_json::Value {
        let mut obj = serde_json::json!({
            "id": self.id,
            "login": self.login,
            "nickname": self.nickname,
            "role": self.role,
            "isActive": self.is_active,
            "createdAt": self.created_at,
            "lastLogin": self.last_login,
            "lastActiveAt": self.last_active_at,
            "mustChangeCredentials": self.must_change_credentials,
            "canManageServers": self.can_manage_servers || self.role == "master" || self.role == "senior",
            "lastLoginIp": self.last_login_ip,
            "lastLoginDevice": self.last_login_device,
        });
        if let (Some(map), Some(perms)) = (obj.as_object_mut(), self.permissions.as_object()) {
            for (k, v) in perms {
                if !map.contains_key(k) {
                    map.insert(k.clone(), v.clone());
                }
            }
        }
        obj
    }

    pub fn is_master(&self) -> bool {
        self.role.eq_ignore_ascii_case("master")
    }

    pub fn is_master_or_senior(&self) -> bool {
        self.role.eq_ignore_ascii_case("master") || self.role.eq_ignore_ascii_case("senior")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveRconSessionSnapshot {
    pub key: String,
    pub server_id: String,
    pub server_name: String,
    pub ip: String,
    pub rcon_port: u16,
    pub has_rcon_port: bool,
    pub authenticated: bool,
    pub last_player_event_at: i64,
    pub last_message_at: i64,
    pub last_players_updated_at: i64,
    pub pending_player_events_count: usize,
    pub pending_messages_count: usize,
    pub known_players_count: usize,
    pub players: Vec<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RealtimeEventEnvelope {
    pub id: String,
    #[serde(rename = "type")]
    pub event_type: String,
    pub data: serde_json::Value,
    pub meta: serde_json::Value,
    pub timestamp: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminAuditLogRecord {
    pub id: String,
    pub timestamp: i64,
    pub created_at: String,
    pub admin_id: String,
    pub admin_login: String,
    pub admin_name: String,
    pub admin_role: String,
    pub action: String,
    pub target_type: String,
    pub target_id: String,
    pub target_label: String,
    pub details: String,
    pub client_ip: String,
}

#[derive(Debug, Default)]
pub struct LoginRateLimiter {
    failures: HashMap<String, (u32, i64)>,
}

impl LoginRateLimiter {
    pub fn check(&mut self, key: &str) -> Result<(), u64> {
        let now = Utc::now().timestamp();
        if let Some((count, first_ts)) = self.failures.get(key).copied() {
            if now - first_ts > 300 {
                self.failures.remove(key);
                return Ok(());
            }
            if count >= 8 {
                let wait = (300 - (now - first_ts)).max(1) as u64;
                return Err(wait);
            }
        }
        Ok(())
    }

    pub fn record_failure(&mut self, key: &str) {
        let now = Utc::now().timestamp();
        let entry = self.failures.entry(key.to_string()).or_insert((0, now));
        if now - entry.1 > 300 {
            *entry = (1, now);
        } else {
            entry.0 += 1;
        }
    }

    pub fn record_success(&mut self, key: &str) {
        self.failures.remove(key);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UpnpMappingEntry {
    pub protocol: String,
    pub internal_port: u16,
    pub external_port: u16,
    pub description: String,
    pub lease_ttl_sec: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UpnpState {
    pub enabled: bool,
    pub mapped: bool,
    pub protocol: String,
    pub internal_port: u16,
    pub external_port: u16,
    pub local_ip: String,
    pub external_ip: String,
    pub port: u16,
    pub gateway: String,
    pub gateway_control_url: String,
    pub udp_mapped: bool,
    pub description: String,
    pub lease_ttl_sec: u32,
    pub active_mappings: Vec<UpnpMappingEntry>,
    pub error: Option<String>,
    pub last_error: String,
    pub nat_pmp_error: Option<String>,
    pub connect_url_external: String,
    pub connect_url_local: String,
    pub last_attempt_at: Option<i64>,
    pub last_success_at: Option<i64>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default)]
pub struct ServerStatusAlertState {
    pub confirmed_online: Option<bool>,
    pub consecutive_failures: u32,
    pub first_failure_at_ms: Option<i64>,
    pub consecutive_successes: u32,
    pub last_down_alert_at_ms: i64,
    pub last_up_alert_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct HaLeaderStatus {
    pub is_leader: bool,
    pub role: String, // "ACTIVE_LEADER" | "HOT_STANDBY"
    pub self_instance_id: String,
    pub self_host: String,
    pub active_leader_id: String,
    pub active_leader_host: String,
    pub lease_ttl_sec: u64,
    pub last_checked_at: String,
}

#[derive(Clone)]
pub struct AppState {
    pub started_at: DateTime<Utc>,
    pub listening_port: u16,
    pub instance_id: Arc<String>,
    pub host_label: Arc<String>,
    pub ha_leader_status: Arc<RwLock<HaLeaderStatus>>,
    pub cached_cluster_peers: Arc<RwLock<Vec<serde_json::Value>>>,
    pub data_dir: PathBuf,
    pub updates_dir: PathBuf,
    pub session_secret: Arc<RwLock<String>>,
    pub http_client: reqwest::Client,
    pub sql_config: Arc<RwLock<SqlConnectionConfig>>,
    pub db_pool: Arc<RwLock<Option<MySqlPool>>>,
    pub last_mysql_error: Arc<RwLock<Option<String>>>,
    pub cached_admins: Arc<RwLock<Vec<AdminAccountRecord>>>,
    pub moderation_config_json: Arc<RwLock<serde_json::Value>>,
    pub moderation_profiles: Arc<RwLock<HashMap<String, ModerationProfile>>>,
    pub server_runtime_json: Arc<RwLock<serde_json::Value>>,
    pub moderation_engine: Arc<RwLock<ModerationRuntimeEngine>>,
    pub persistent_rcon: Arc<RwLock<HashMap<String, Arc<PersistentBattlEyeSession>>>>,
    pub rcon_connect_locks: Arc<RwLock<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>,
    pub rcon_inspect_locks: Arc<RwLock<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>,
    pub rcon_inspect_cache: Arc<RwLock<HashMap<String, (i64, serde_json::Value)>>>,
    pub rcon_known_ports: Arc<RwLock<HashMap<String, u16>>>,
    pub a2s_known_ports: Arc<RwLock<HashMap<String, u16>>>,
    pub rcon_slot_ips: Arc<RwLock<HashMap<String, HashMap<u32, (String, String, i64)>>>>,
    pub live_sessions: Arc<RwLock<HashMap<String, LiveRconSessionSnapshot>>>,
    pub recent_events: Arc<RwLock<VecDeque<RealtimeEventEnvelope>>>,
    pub audit_logs: Arc<RwLock<VecDeque<AdminAuditLogRecord>>>,
    pub rate_limiter: Arc<RwLock<LoginRateLimiter>>,
    pub geoip_cache: Arc<RwLock<HashMap<String, serde_json::Value>>>,
    pub upnp_state: Arc<RwLock<UpnpState>>,
    pub webhook_config: Arc<RwLock<crate::webhooks::WebhookConfig>>,
    pub last_online_state: Arc<RwLock<HashMap<String, ServerStatusAlertState>>>,
    pub presence_map: Arc<RwLock<HashMap<String, crate::team_ops::AdminPresenceEntry>>>,
    pub low_fps_tracker: Arc<RwLock<HashMap<String, (u32, i64)>>>,
    pub sse_tx: broadcast::Sender<String>,
}

impl AppState {
    pub fn load_persisted_sql_config(data_dir: &PathBuf) -> SqlConnectionConfig {
        let mut candidates = vec![data_dir.join("server-sql-config.json")];
        if let Ok(exe_path) = std::env::current_exe() {
            if let Some(exe_dir) = exe_path.parent() {
                candidates.push(exe_dir.join("server-sql-config.json"));
            }
        }
        for path in candidates {
            if let Ok(raw) = std::fs::read_to_string(&path) {
                if let Ok(cfg) = serde_json::from_str::<SqlConnectionConfig>(&raw) {
                    if !cfg.host.trim().is_empty() || !cfg.user.trim().is_empty() {
                        return cfg;
                    }
                }
            }
        }
        SqlConnectionConfig::default()
    }

    pub fn save_persisted_sql_config(&self, cfg: &SqlConnectionConfig) {
        let _ = std::fs::create_dir_all(&self.data_dir);
        let path = self.data_dir.join("server-sql-config.json");
        if let Ok(json) = serde_json::to_string_pretty(cfg) {
            let _ = std::fs::write(path, json);
        }
    }

    pub fn default_runtime_json(port: u16) -> serde_json::Value {
        serde_json::json!({
            "port": port,
            "listenPort": port,
            "bindHost": "0.0.0.0",
            "engine": "rust-native-v2",
            "upnpEnabled": false,
            "upnpAutoRenew": true,
            "upnpTcpEnabled": true,
            "upnpUdpEnabled": false,
            "upnpLeaseTtlSec": 3600,
            "upnpDescription": "Arma Commander 2.0 Server",
            "upnpAdditionalPorts": [],
            "rconPollTimeoutMs": 4000,
            "rconMaintainerIntervalMs": 3000,
            "sqlRefreshIntervalMs": 5000,
            "allowRemoteClients": true,
            "requireTrustedDeviceForAutoLogin": false,
            "autoCloudBackupEnabled": true,
        })
    }

    pub fn load_persisted_runtime_config(data_dir: &PathBuf, port: u16) -> serde_json::Value {
        let mut base = Self::default_runtime_json(port);
        let path = data_dir.join("server-runtime-config.json");
        if let Ok(raw) = std::fs::read_to_string(&path) {
            if let Ok(serde_json::Value::Object(saved)) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(base_obj) = base.as_object_mut() {
                    for (k, v) in saved {
                        base_obj.insert(k, v);
                    }
                    base_obj.insert("port".into(), serde_json::json!(port));
                    base_obj.insert("engine".into(), serde_json::json!("rust-native-v2"));
                }
            }
        }
        base
    }

    pub fn save_persisted_runtime_config(&self, cfg: &serde_json::Value) {
        let _ = std::fs::create_dir_all(&self.data_dir);
        let path = self.data_dir.join("server-runtime-config.json");
        if let Ok(json) = serde_json::to_string_pretty(cfg) {
            let _ = std::fs::write(path, json);
        }
    }

    pub async fn is_ha_leader(&self) -> bool {
        self.ha_leader_status.read().await.is_leader
    }

    pub async fn rcon_connect_lock(&self, server_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        if let Some(lock) = self.rcon_connect_locks.read().await.get(server_id).cloned() {
            return lock;
        }
        let mut guard = self.rcon_connect_locks.write().await;
        guard
            .entry(server_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    pub async fn rcon_inspect_lock(&self, server_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        if let Some(lock) = self.rcon_inspect_locks.read().await.get(server_id).cloned() {
            return lock;
        }
        let mut guard = self.rcon_inspect_locks.write().await;
        guard
            .entry(server_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    pub async fn session_secret_str(&self) -> String {
        self.session_secret.read().await.clone()
    }

    pub fn load_or_create_session_secret(data_dir: &PathBuf) -> String {
        let _ = std::fs::create_dir_all(data_dir);
        let path = data_dir.join(".session-secret");
        if let Ok(existing) = std::fs::read_to_string(&path) {
            let trimmed = existing.trim();
            if trimmed.len() >= 32 {
                return trimmed.to_string();
            }
        }
        let mut bytes = [0u8; 32];
        rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut bytes);
        let secret = hex::encode(bytes);
        let _ = std::fs::write(&path, &secret);
        secret
    }

    pub async fn broadcast_event(
        &self,
        event_type: &str,
        data: serde_json::Value,
        meta: serde_json::Value,
    ) {
        let now_ms = Utc::now().timestamp_millis();
        let envelope = RealtimeEventEnvelope {
            id: format!("ev-{now_ms}-{}", rand::random::<u32>()),
            event_type: event_type.to_string(),
            data,
            meta,
            timestamp: now_ms,
        };
        if let Ok(serialized) = serde_json::to_string(&envelope) {
            let _ = self.sse_tx.send(serialized);
        }
        let mut guard = self.recent_events.write().await;
        guard.push_back(envelope);
        while guard.len() > 200 {
            guard.pop_front();
        }
    }

    pub async fn record_audit(
        &self,
        admin: Option<&AdminAccountRecord>,
        action: &str,
        target_type: &str,
        target_id: &str,
        target_label: &str,
        details: &str,
        client_ip: &str,
    ) {
        let now = Utc::now();
        let entry = AdminAuditLogRecord {
            id: format!("aud-{}-{}", now.timestamp_millis(), rand::random::<u16>()),
            timestamp: now.timestamp_millis(),
            created_at: now.to_rfc3339(),
            admin_id: admin.map(|a| a.id.clone()).unwrap_or_default(),
            admin_login: admin.map(|a| a.login.clone()).unwrap_or_default(),
            admin_name: admin.map(|a| a.nickname.clone()).unwrap_or_default(),
            admin_role: admin.map(|a| a.role.clone()).unwrap_or_default(),
            action: action.to_string(),
            target_type: target_type.to_string(),
            target_id: target_id.to_string(),
            target_label: target_label.to_string(),
            details: details.to_string(),
            client_ip: client_ip.to_string(),
        };
        let mut guard = self.audit_logs.write().await;
        guard.push_front(entry);
        while guard.len() > 1000 {
            guard.pop_back();
        }
    }
}
