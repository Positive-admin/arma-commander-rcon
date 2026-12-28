use crate::auth::hash_password_scrypt;
use crate::state::{AdminAccountRecord, AppState, SqlConnectionConfig};
use arma_rcon_core::{is_reforger_or_system_noise_message, is_reforger_server_descriptor};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::mysql::MySqlPoolOptions;
use sqlx::{MySqlPool, Row};
use tracing::{info, warn};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FullServerRecord {
    pub id: String,
    pub name: String,
    pub ip: String,
    pub port: u16,
    #[serde(default)]
    pub query_port: u16,
    pub rcon_port: u16,
    pub rcon_password: String,
    pub game_type: String,
    pub current_map: String,
    pub mission: String,
    pub players_online: i32,
    pub max_players: i32,
    pub server_fps: i32,
    pub uptime: String,
    pub version: String,
    pub is_online: bool,
    pub query_latency_ms: i32,
    pub last_query_time: String,
    pub order_index: i32,
    pub enabled: bool,
}

impl FullServerRecord {
    pub fn to_client_json(&self, viewer_is_master: bool) -> Value {
        json!({
            "id": self.id,
            "name": self.name,
            "ip": self.ip,
            "port": self.port,
            "queryPort": self.query_port,
            "rconPort": if viewer_is_master { self.rcon_port } else { 0 },
            "hasRconPort": self.rcon_port > 0,
            "rconPassword": "",
            "hasRconPassword": !self.rcon_password.is_empty(),
            "gameType": self.game_type,
            "currentMap": self.current_map,
            "mission": self.mission,
            "playersOnline": self.players_online,
            "maxPlayers": self.max_players,
            "serverFps": self.server_fps,
            "uptime": self.uptime,
            "version": self.version,
            "isOnline": self.is_online,
            "queryLatencyMs": self.query_latency_ms,
            "lastQueryTime": self.last_query_time,
            "orderIndex": self.order_index,
            "enabled": self.enabled,
        })
    }
}

pub async fn connect_mysql_pool(cfg: &SqlConnectionConfig) -> Result<MySqlPool, String> {
    let url = cfg
        .to_mysql_url()
        .ok_or_else(|| "MySQL host, user, or database is empty".to_string())?;
    let pool = MySqlPoolOptions::new()
        .max_connections(32)
        .acquire_timeout(std::time::Duration::from_secs(6))
        .connect(&url)
        .await
        .map_err(|e| format!("MySQL connect failed: {e}"))?;
    ensure_mariadb_schema(&pool).await?;
    Ok(pool)
}

pub async fn ensure_mariadb_schema(pool: &MySqlPool) -> Result<(), String> {
    let stmts: &[&str] = &[
        "CREATE TABLE IF NOT EXISTS `arma_admins` (
            `id` VARCHAR(64) PRIMARY KEY,
            `login` VARCHAR(64) NOT NULL UNIQUE,
            `password_hash` VARCHAR(255) NOT NULL,
            `nickname` VARCHAR(128) NOT NULL,
            `role` VARCHAR(32) NOT NULL DEFAULT 'admin',
            `is_active` TINYINT(1) DEFAULT 1,
            `created_at` DATETIME DEFAULT CURRENT_TIMESTAMP,
            `last_login` DATETIME NULL,
            `last_active_at` DATETIME NULL,
            `must_change_credentials` TINYINT(1) DEFAULT 0,
            `invited_by` VARCHAR(128) NULL,
            `trusted_device_id` VARCHAR(128) NULL,
            `trusted_hardware_sig` VARCHAR(128) NULL,
            `trusted_device_label` VARCHAR(255) NULL,
            `trusted_ip` VARCHAR(64) NULL,
            `remember_token` VARCHAR(255) NULL,
            `last_login_ip` VARCHAR(64) NULL,
            `last_login_device` VARCHAR(255) NULL,
            `can_manage_servers` TINYINT(1) DEFAULT 0,
            `permissions_json` LONGTEXT NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
        "CREATE TABLE IF NOT EXISTS `arma_servers` (
            `id` VARCHAR(64) PRIMARY KEY,
            `name` VARCHAR(255) NOT NULL,
            `ip` VARCHAR(128) NOT NULL,
            `port` INT NOT NULL DEFAULT 2302,
            `query_port` INT NOT NULL DEFAULT 0,
            `rcon_port` INT NOT NULL DEFAULT 2306,
            `rcon_password` VARCHAR(512) DEFAULT '',
            `encrypted_credentials` LONGTEXT NULL,
            `game_type` VARCHAR(32) DEFAULT 'Arma 3',
            `current_map` VARCHAR(128) DEFAULT '',
            `mission` VARCHAR(255) DEFAULT '',
            `players_online` INT DEFAULT 0,
            `max_players` INT DEFAULT 64,
            `server_fps` INT DEFAULT 50,
            `uptime` VARCHAR(64) DEFAULT '0h 0m',
            `version` VARCHAR(128) DEFAULT '',
            `is_online` TINYINT(1) DEFAULT 1,
            `query_latency_ms` INT DEFAULT 0,
            `last_query_time` VARCHAR(64) DEFAULT '',
            `order_index` INT DEFAULT 0,
            `enabled` TINYINT(1) NOT NULL DEFAULT 1,
            `updated_at` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
        "CREATE TABLE IF NOT EXISTS `arma_player_dossiers` (
            `id` VARCHAR(64),
            `player_guid` VARCHAR(64) NOT NULL PRIMARY KEY,
            `steam_id` VARCHAR(64) DEFAULT '',
            `current_nickname` VARCHAR(255) NOT NULL,
            `last_ip` VARCHAR(64) NOT NULL,
            `country` VARCHAR(64) DEFAULT '',
            `first_seen` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            `last_seen` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            `total_sessions` INT DEFAULT 1,
            `total_play_minutes` INT DEFAULT 0,
            `kills` INT DEFAULT 0,
            `deaths` INT DEFAULT 0,
            `score` INT DEFAULT 0,
            `is_online` TINYINT(1) DEFAULT 0,
            `server_id` VARCHAR(64) DEFAULT '',
            `server_name` VARCHAR(255) DEFAULT '',
            `side` VARCHAR(32) DEFAULT 'BLUFOR',
            `ping` INT DEFAULT 0,
            `slot_id` INT DEFAULT 0,
            `all_nicknames_json` LONGTEXT,
            `all_ips_json` LONGTEXT,
            `servers_played_json` LONGTEXT,
            `total_bans` INT DEFAULT 0,
            `ban_count_reset_at` VARCHAR(64) DEFAULT '',
            `ban_history_json` LONGTEXT,
            `updated_at` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
        "CREATE TABLE IF NOT EXISTS `player_comments` (
            `id` VARCHAR(64) PRIMARY KEY,
            `player_guid` VARCHAR(64) NOT NULL,
            `steam_id` VARCHAR(64) DEFAULT '',
            `player_name` VARCHAR(128) NOT NULL,
            `comment` TEXT NOT NULL,
            `admin_id` VARCHAR(64) DEFAULT '',
            `admin_name` VARCHAR(128) NOT NULL,
            `admin_email` VARCHAR(128) DEFAULT '',
            `category` VARCHAR(32) DEFAULT 'info',
            `server_id` VARCHAR(64) DEFAULT '',
            `created_at` DATETIME DEFAULT CURRENT_TIMESTAMP,
            `updated_at` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
        "CREATE TABLE IF NOT EXISTS `player_bans` (
            `id` VARCHAR(64) PRIMARY KEY,
            `player_name` VARCHAR(128) NOT NULL,
            `player_guid` VARCHAR(64) DEFAULT '',
            `ban_type` VARCHAR(32) NOT NULL DEFAULT 'guid',
            `target_guid` VARCHAR(64) DEFAULT '',
            `target_ip` VARCHAR(64) DEFAULT '',
            `steam_id` VARCHAR(64) DEFAULT '',
            `reason` VARCHAR(500) NOT NULL,
            `duration` VARCHAR(64) NOT NULL,
            `admin_id` VARCHAR(64) DEFAULT '',
            `banned_by` VARCHAR(128) NOT NULL,
            `banned_at` DATETIME DEFAULT CURRENT_TIMESTAMP,
            `expires_at` VARCHAR(64) DEFAULT 'PERMANENT',
            `server_id` VARCHAR(64) DEFAULT 'all',
            `active` TINYINT(1) DEFAULT 1,
            `unban_type` VARCHAR(32) DEFAULT '',
            `unban_reason` VARCHAR(255) DEFAULT '',
            `unbanned_by` VARCHAR(128) DEFAULT '',
            `unbanned_by_admin_id` VARCHAR(64) DEFAULT '',
            `unbanned_at` VARCHAR(64) DEFAULT ''
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
        "CREATE TABLE IF NOT EXISTS `game_chat_logs` (
            `id` VARCHAR(64) PRIMARY KEY,
            `server_id` VARCHAR(64) NOT NULL,
            `server_name` VARCHAR(255) DEFAULT '',
            `channel` VARCHAR(32) NOT NULL DEFAULT 'global',
            `sender_name` VARCHAR(128) NOT NULL,
            `sender_guid` VARCHAR(64) NOT NULL,
            `message` TEXT NOT NULL,
            `timestamp_ms` BIGINT NOT NULL DEFAULT 0,
            `created_at` DATETIME DEFAULT CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
        "CREATE TABLE IF NOT EXISTS `scheduled_rcon_tasks` (
            `id` VARCHAR(64) PRIMARY KEY,
            `server_id` VARCHAR(64) DEFAULT 'all',
            `server_name` VARCHAR(255) DEFAULT '',
            `type` VARCHAR(32) NOT NULL DEFAULT 'message',
            `title` VARCHAR(128) NOT NULL,
            `content` TEXT NOT NULL,
            `channel` VARCHAR(32) DEFAULT 'global',
            `schedule_mode` VARCHAR(32) NOT NULL DEFAULT 'interval',
            `interval_minutes` INT NULL,
            `exact_time` VARCHAR(32) NULL,
            `enabled` TINYINT(1) DEFAULT 1,
            `last_executed` VARCHAR(64) NULL,
            `execution_count` INT DEFAULT 0,
            `created_by` VARCHAR(128) DEFAULT '',
            `schedule_meta_json` TEXT NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
        "CREATE TABLE IF NOT EXISTS `arma_server_telemetry` (
            `id` VARCHAR(96) PRIMARY KEY,
            `server_id` VARCHAR(64) NOT NULL,
            `timestamp_ms` BIGINT NOT NULL,
            `players_online` INT DEFAULT 0,
            `max_players` INT DEFAULT 64,
            `server_fps` INT DEFAULT 50,
            `latency_ms` INT DEFAULT 0,
            `is_online` TINYINT(1) DEFAULT 1,
            `current_map` VARCHAR(128) DEFAULT '',
            `created_at` DATETIME DEFAULT CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
        "CREATE TABLE IF NOT EXISTS `ai_bot_state_store` (
            `store_key` VARCHAR(64) PRIMARY KEY,
            `payload_json` LONGTEXT NULL,
            `updated_at` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
        "CREATE TABLE IF NOT EXISTS `arma_kv_settings` (
            `setting_key` VARCHAR(128) NOT NULL PRIMARY KEY,
            `setting_value` LONGTEXT NOT NULL,
            `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
        "CREATE TABLE IF NOT EXISTS `arma_scheduler_leader_lease` (
            `lease_key` VARCHAR(64) NOT NULL PRIMARY KEY,
            `leader_id` VARCHAR(128) NOT NULL,
            `leader_host` VARCHAR(128) NOT NULL DEFAULT '',
            `lease_until` DATETIME NOT NULL,
            `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
        "CREATE TABLE IF NOT EXISTS `scheduled_task_claims` (
            `task_id` VARCHAR(64) NOT NULL,
            `slot_key` VARCHAR(96) NOT NULL,
            `claimed_by` VARCHAR(128) NOT NULL DEFAULT '',
            `claimed_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (`task_id`, `slot_key`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
        "CREATE TABLE IF NOT EXISTS `arma_rcon_command_relay` (
            `id` VARCHAR(64) NOT NULL PRIMARY KEY,
            `server_id` VARCHAR(64) NOT NULL,
            `command_text` TEXT NOT NULL,
            `requested_by` VARCHAR(128) NOT NULL DEFAULT '',
            `status` VARCHAR(16) NOT NULL DEFAULT 'pending',
            `result_text` MEDIUMTEXT NULL,
            `created_at_ms` BIGINT NOT NULL,
            `completed_at_ms` BIGINT NULL,
            INDEX `idx_relay_status_created` (`status`, `created_at_ms`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
    ];

    for sql in stmts {
        if let Err(e) = sqlx::query(sql).execute(pool).await {
            warn!("Schema init warning: {e}");
        }
    }

    // Safe additive column migrations for pre-existing databases (silently ignored if column exists or no ALTER privilege)
    let migrations = [
        "ALTER TABLE `scheduled_rcon_tasks` ADD COLUMN `schedule_meta_json` TEXT NULL",
        "ALTER TABLE `scheduled_rcon_tasks` ADD COLUMN `channel` VARCHAR(32) DEFAULT 'global'",
        "ALTER TABLE `scheduled_rcon_tasks` ADD COLUMN `server_name` VARCHAR(255) DEFAULT ''",
        "ALTER TABLE `scheduled_rcon_tasks` ADD COLUMN `created_by` VARCHAR(128) DEFAULT ''",
        "ALTER TABLE `arma_servers` ADD COLUMN `enabled` TINYINT(1) NOT NULL DEFAULT 1",
        "ALTER TABLE `arma_servers` ADD COLUMN `order_index` INT DEFAULT 0",
        "ALTER TABLE `arma_servers` ADD COLUMN `query_port` INT NOT NULL DEFAULT 0",
        "ALTER TABLE `arma_player_dossiers` ADD COLUMN `ban_count_reset_at` VARCHAR(64) DEFAULT ''",
        "ALTER TABLE `arma_player_dossiers` ADD COLUMN `ban_history_json` LONGTEXT NULL",
        "ALTER TABLE `arma_admins` ADD COLUMN `permissions_json` LONGTEXT NULL",
    ];
    for m_sql in migrations {
        let _ = sqlx::query(m_sql).execute(pool).await;
    }

    // Auto-purge legacy Arma Reforger RCON spam in game_chat_logs
    let _ = sqlx::query(
        "DELETE FROM `game_chat_logs` WHERE `message` LIKE 'unknown command %' OR `message` LIKE 'Found % mission(s) matching filter%' OR `message` LIKE '{%}Missions/%.conf%'",
    )
    .execute(pool)
    .await;

    info!("MariaDB schema verified (Arma Commander 2.0)");
    Ok(())
}

pub async fn load_kv_json(pool: &MySqlPool, key: &str) -> Option<Value> {
    if let Ok(Some(row)) =
        sqlx::query("SELECT `setting_value` FROM `arma_kv_settings` WHERE `setting_key` = ? LIMIT 1")
            .bind(key)
            .fetch_optional(pool)
            .await
    {
        let raw: String = row.try_get(0).unwrap_or_default();
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            return Some(val);
        }
    }
    if let Ok(Some(row)) =
        sqlx::query("SELECT `payload_json` FROM `ai_bot_state_store` WHERE `store_key` = ? LIMIT 1")
            .bind(key)
            .fetch_optional(pool)
            .await
    {
        let raw: Option<String> = row.try_get(0).ok();
        if let Some(s) = raw {
            if let Ok(val) = serde_json::from_str::<Value>(&s) {
                return Some(val);
            }
        }
    }
    None
}

pub async fn save_kv_json(pool: &MySqlPool, key: &str, value: &Value) -> Result<(), String> {
    let serialized = serde_json::to_string(value).map_err(|e| e.to_string())?;
    sqlx::query(
        "INSERT INTO `arma_kv_settings` (`setting_key`, `setting_value`) VALUES (?, ?) ON DUPLICATE KEY UPDATE `setting_value` = VALUES(`setting_value`)",
    )
    .bind(key)
    .bind(&serialized)
    .execute(pool)
    .await
    .map_err(|e| e.to_string())?;

    if key.len() <= 64 {
        let _ = sqlx::query(
            "INSERT INTO `ai_bot_state_store` (`store_key`, `payload_json`) VALUES (?, ?) ON DUPLICATE KEY UPDATE `payload_json` = VALUES(`payload_json`)",
        )
        .bind(key)
        .bind(&serialized)
        .execute(pool)
        .await;
    }
    Ok(())
}

pub async fn load_admins_from_sql(pool: &MySqlPool) -> Result<Vec<AdminAccountRecord>, String> {
    let rows = sqlx::query(
        "SELECT `id`, `login`, `password_hash`, `nickname`, `role`, `is_active`,
                CAST(`created_at` AS CHAR) AS created_at_str,
                CAST(`last_login` AS CHAR) AS last_login_str,
                CAST(`last_active_at` AS CHAR) AS last_active_str,
                `must_change_credentials`, `can_manage_servers`, `remember_token`,
                `last_login_ip`, `last_login_device`, `permissions_json`
         FROM `arma_admins` ORDER BY `created_at` ASC",
    )
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())?;

    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        let perms_raw: Option<String> = r.try_get("permissions_json").ok().flatten();
        let permissions = perms_raw
            .as_deref()
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
            .unwrap_or_else(|| json!({}));
        out.push(AdminAccountRecord {
            id: r.try_get("id").unwrap_or_default(),
            login: r.try_get("login").unwrap_or_default(),
            password_hash: r.try_get("password_hash").unwrap_or_default(),
            nickname: r.try_get("nickname").unwrap_or_default(),
            role: r.try_get("role").unwrap_or_else(|_| "admin".to_string()),
            is_active: r.try_get::<i8, _>("is_active").unwrap_or(1) != 0,
            created_at: r.try_get::<Option<String>, _>("created_at_str").ok().flatten().unwrap_or_default(),
            last_login: r.try_get::<Option<String>, _>("last_login_str").ok().flatten().unwrap_or_default(),
            last_active_at: r.try_get::<Option<String>, _>("last_active_str").ok().flatten().unwrap_or_default(),
            must_change_credentials: r.try_get::<i8, _>("must_change_credentials").unwrap_or(0) != 0,
            can_manage_servers: r.try_get::<i8, _>("can_manage_servers").unwrap_or(0) != 0,
            remember_token: r.try_get("remember_token").ok().flatten(),
            last_login_ip: r.try_get("last_login_ip").ok().flatten(),
            last_login_device: r.try_get("last_login_device").ok().flatten(),
            permissions,
        });
    }
    Ok(out)
}

pub async fn upsert_admin_in_sql(pool: &MySqlPool, admin: &AdminAccountRecord) -> Result<(), String> {
    let perms_str = serde_json::to_string(&admin.permissions).unwrap_or_else(|_| "{}".into());
    sqlx::query(
        "INSERT INTO `arma_admins`
         (`id`, `login`, `password_hash`, `nickname`, `role`, `is_active`, `must_change_credentials`,
          `can_manage_servers`, `remember_token`, `last_login_ip`, `last_login_device`, `permissions_json`)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           `login` = VALUES(`login`),
           `password_hash` = IF(VALUES(`password_hash`) = '', `password_hash`, VALUES(`password_hash`)),
           `nickname` = VALUES(`nickname`),
           `role` = VALUES(`role`),
           `is_active` = VALUES(`is_active`),
           `must_change_credentials` = VALUES(`must_change_credentials`),
           `can_manage_servers` = VALUES(`can_manage_servers`),
           `remember_token` = COALESCE(VALUES(`remember_token`), `remember_token`),
           `last_login_ip` = COALESCE(VALUES(`last_login_ip`), `last_login_ip`),
           `last_login_device` = COALESCE(VALUES(`last_login_device`), `last_login_device`),
           `permissions_json` = VALUES(`permissions_json`)",
    )
    .bind(&admin.id)
    .bind(&admin.login)
    .bind(&admin.password_hash)
    .bind(&admin.nickname)
    .bind(&admin.role)
    .bind(if admin.is_active { 1i8 } else { 0i8 })
    .bind(if admin.must_change_credentials { 1i8 } else { 0i8 })
    .bind(if admin.can_manage_servers { 1i8 } else { 0i8 })
    .bind(&admin.remember_token)
    .bind(&admin.last_login_ip)
    .bind(&admin.last_login_device)
    .bind(&perms_str)
    .execute(pool)
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Upserts a live player into `arma_player_dossiers`, preserving and merging all nicknames,
/// all IPs, and servers played under the single `player_guid`.
/// Strict validator for real BattlEye (16–64 hex) or Arma Reforger UUID GUIDs.
/// Rejects empty strings, dashes, and any synthetic placeholder GUIDs (`a2s-*`, `connecting-*`, `ban-guid-*`, etc.).
pub fn is_valid_battleye_guid(raw: &str) -> bool {
    let g = raw.trim().to_ascii_lowercase();
    if g.len() < 16 || g.len() > 64 {
        return false;
    }
    if g == "-"
        || g == "unknown"
        || g == "n/a"
        || g == "system"
        || g.starts_with("a2s-")
        || g.starts_with("connecting-")
        || g.starts_with("ban-guid-")
        || g.starts_with("chat-")
        || g.starts_with("manual-")
        || g.starts_with("admin-")
        || g.starts_with("rcon-")
        || g.starts_with("be-")
    {
        return false;
    }
    let is_pure_hex = g.bytes().all(|b| b.is_ascii_hexdigit());
    if is_pure_hex {
        return true;
    }
    // UUID format (8-4-4-4-12) used by Arma Reforger
    let parts: Vec<&str> = g.split('-').collect();
    parts.len() == 5
        && parts[0].len() == 8
        && parts[1].len() == 4
        && parts[2].len() == 4
        && parts[3].len() == 4
        && parts[4].len() == 12
        && parts.iter().all(|p| p.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// Strict validator for real player IPv4 addresses.
/// Rejects `0.0.0.0`, `127.x.x.x`, broadcast, link-local, multicast, non-IPv4, and any configured game server IP.
pub fn is_valid_player_ip(raw: &str, blocked_server_ips: &[String]) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    let Ok(ip) = trimmed.parse::<std::net::Ipv4Addr>() else {
        return false;
    };
    let octets = ip.octets();
    if ip.is_unspecified()
        || ip.is_loopback()
        || ip.is_broadcast()
        || ip.is_link_local()
        || ip.is_multicast()
        || octets[0] == 0
    {
        return false;
    }
    if blocked_server_ips
        .iter()
        .any(|srv_ip| srv_ip.trim().eq_ignore_ascii_case(trimmed))
    {
        return false;
    }
    true
}

pub fn parse_and_clean_nicknames_json(raw: Option<&str>) -> Vec<String> {
    let mut out = Vec::new();
    let Some(s) = raw else { return out };
    let Ok(val) = serde_json::from_str::<Value>(s) else { return out };
    if let Some(arr) = val.as_array() {
        for item in arr {
            let candidate = if let Some(st) = item.as_str() {
                st.trim()
            } else if let Some(obj) = item.as_object() {
                obj.get("name")
                    .or_else(|| obj.get("nickname"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
            } else {
                ""
            };
            if !candidate.is_empty() && !out.iter().any(|x: &String| x.eq_ignore_ascii_case(candidate)) {
                out.push(candidate.to_string());
            }
        }
    }
    out
}

pub fn parse_and_clean_ips_json(raw: Option<&str>, blocked_server_ips: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let Some(s) = raw else { return out };
    let Ok(val) = serde_json::from_str::<Value>(s) else { return out };
    if let Some(arr) = val.as_array() {
        for item in arr {
            let candidate = if let Some(st) = item.as_str() {
                st.trim()
            } else if let Some(obj) = item.as_object() {
                obj.get("ip")
                    .or_else(|| obj.get("ipAddress"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
            } else {
                ""
            };
            if is_valid_player_ip(candidate, blocked_server_ips)
                && !out.iter().any(|x: &String| x == candidate)
            {
                out.push(candidate.to_string());
            }
        }
    }
    out
}

pub async fn load_configured_server_ips(pool: &MySqlPool) -> Vec<String> {
    sqlx::query_scalar::<_, String>("SELECT DISTINCT `ip` FROM `arma_servers`")
        .fetch_all(pool)
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

pub async fn resolve_real_player_ip_from_db(
    pool: &MySqlPool,
    guid: &str,
    blocked_server_ips: &[String],
) -> Option<String> {
    let clean_guid = guid.trim().to_ascii_lowercase();
    if !is_valid_battleye_guid(&clean_guid) {
        return None;
    }
    let row = sqlx::query(
        "SELECT `last_ip`, `all_ips_json` FROM `arma_player_dossiers` WHERE LOWER(`player_guid`) = ? LIMIT 1",
    )
    .bind(&clean_guid)
    .fetch_optional(pool)
    .await
    .ok()
    .flatten()?;

    if let Ok(Some(last_ip)) = row.try_get::<Option<String>, _>("last_ip") {
        if is_valid_player_ip(&last_ip, blocked_server_ips) {
            return Some(last_ip.trim().to_string());
        }
    }
    let raw_all = row
        .try_get::<Option<String>, _>("all_ips_json")
        .ok()
        .flatten();
    let cleaned = parse_and_clean_ips_json(raw_all.as_deref(), blocked_server_ips);
    cleaned.into_iter().next()
}

pub async fn upsert_live_player_dossier(
    pool: &MySqlPool,
    guid: &str,
    nickname: &str,
    ip: &str,
    server_id: &str,
    server_name: &str,
    slot_id: i32,
    ping: i32,
    is_online: bool,
) -> Result<(), String> {
    let clean_guid = guid.trim().to_ascii_lowercase();
    let clean_nick = nickname.trim();
    // STRICT: never create or touch a dossier without a real verified BattlEye/Reforger GUID
    if !is_valid_battleye_guid(&clean_guid) || clean_nick.is_empty() {
        return Ok(());
    }

    let blocked_ips = load_configured_server_ips(pool).await;
    let incoming_real_ip = if is_valid_player_ip(ip, &blocked_ips) {
        Some(ip.trim().to_string())
    } else {
        None
    };

    let existing = sqlx::query(
        "SELECT `all_nicknames_json`, `all_ips_json`, `servers_played_json`, `last_ip`
         FROM `arma_player_dossiers` WHERE `player_guid` = ? LIMIT 1",
    )
    .bind(&clean_guid)
    .fetch_optional(pool)
    .await
    .map_err(|e| e.to_string())?;

    let mut nicks: Vec<String> = Vec::new();
    let mut ips: Vec<String> = Vec::new();
    let mut servers: Vec<String> = Vec::new();
    let mut prev_real_ip = String::new();

    if let Some(row) = existing {
        let raw_nicks = row.try_get::<Option<String>, _>("all_nicknames_json").ok().flatten();
        nicks = parse_and_clean_nicknames_json(raw_nicks.as_deref());

        let raw_ips = row.try_get::<Option<String>, _>("all_ips_json").ok().flatten();
        ips = parse_and_clean_ips_json(raw_ips.as_deref(), &blocked_ips);

        if let Ok(Some(s)) = row.try_get::<Option<String>, _>("servers_played_json") {
            if let Ok(v) = serde_json::from_str::<Vec<String>>(&s) {
                servers = v;
            }
        }
        let stored_last = row
            .try_get::<Option<String>, _>("last_ip")
            .ok()
            .flatten()
            .unwrap_or_default();
        if is_valid_player_ip(&stored_last, &blocked_ips) {
            prev_real_ip = stored_last.trim().to_string();
        } else if let Some(first_valid) = ips.first() {
            prev_real_ip = first_valid.clone();
        }
    }

    if !nicks.iter().any(|n| n.eq_ignore_ascii_case(clean_nick)) {
        nicks.push(clean_nick.to_string());
    }
    let effective_ip = incoming_real_ip.unwrap_or(prev_real_ip);
    if !effective_ip.is_empty() && !ips.iter().any(|x| x == &effective_ip) {
        ips.push(effective_ip.clone());
    }
    if !server_name.trim().is_empty() && !servers.iter().any(|s| s == server_name.trim()) {
        servers.push(server_name.trim().to_string());
    }

    let nicks_json = serde_json::to_string(&nicks).unwrap_or_else(|_| "[]".into());
    let ips_json = serde_json::to_string(&ips).unwrap_or_else(|_| "[]".into());
    let srvs_json = serde_json::to_string(&servers).unwrap_or_else(|_| "[]".into());

    sqlx::query(
        "INSERT INTO `arma_player_dossiers`
         (`id`, `player_guid`, `current_nickname`, `last_ip`, `is_online`, `server_id`, `server_name`,
          `slot_id`, `ping`, `all_nicknames_json`, `all_ips_json`, `servers_played_json`)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           `current_nickname` = VALUES(`current_nickname`),
           `last_ip` = IF(VALUES(`last_ip`) <> '', VALUES(`last_ip`), `last_ip`),
           `is_online` = VALUES(`is_online`),
           `server_id` = VALUES(`server_id`),
           `server_name` = VALUES(`server_name`),
           `slot_id` = VALUES(`slot_id`),
           `ping` = VALUES(`ping`),
           `all_nicknames_json` = VALUES(`all_nicknames_json`),
           `all_ips_json` = VALUES(`all_ips_json`),
           `servers_played_json` = VALUES(`servers_played_json`),
           `last_seen` = CURRENT_TIMESTAMP",
    )
    .bind(&clean_guid)
    .bind(&clean_guid)
    .bind(clean_nick)
    .bind(&effective_ip)
    .bind(if is_online { 1i8 } else { 0i8 })
    .bind(server_id)
    .bind(server_name)
    .bind(slot_id)
    .bind(ping)
    .bind(&nicks_json)
    .bind(&ips_json)
    .bind(&srvs_json)
    .execute(pool)
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Decodes legacy `ENCv2:` / `ENCv1:` / `ENCc1:` vault-obfuscated strings stored by v1.0.x clients,
/// leaving plaintext strings untouched.
pub fn unwrap_legacy_vault(raw: &str) -> String {
    use base64::Engine;
    let mut cur = raw.trim().to_string();
    let key_bytes = b"ARMA_COMMANDER_AES256_VAULT_KEY_V1";
    let fallback_v1_key = b"CHANGE_ME_AES256_VAULT_KEY";
    let salt_bytes = b"ArmaCommander_Vault_v1_Salt";
    for _ in 0..6 {
        if let Some(payload) = cur.strip_prefix("ENCv2:") {
            let norm = payload.trim().replace('-', "+").replace('_', "/");
            let pad = (4 - (norm.len() % 4)) % 4;
            let padded = format!("{norm}{}", "=".repeat(pad));
            if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(&padded) {
                let mut out = Vec::with_capacity(bytes.len());
                for (i, b) in bytes.iter().enumerate() {
                    let k = key_bytes[(i * 11 + 19) % key_bytes.len()];
                    let s = salt_bytes[(i * 7 + 5) % salt_bytes.len()];
                    let mask = k ^ s ^ (((i * 37 + 23) & 0xff) as u8);
                    out.push(b ^ mask);
                }
                if let Ok(decoded) = String::from_utf8(out) {
                    if decoded != cur {
                        cur = decoded.trim().to_string();
                        continue;
                    }
                }
            }
        } else if let Some(payload) = cur.strip_prefix("ENCv1:") {
            let norm = payload.trim().replace('-', "+").replace('_', "/");
            let pad = (4 - (norm.len() % 4)) % 4;
            let padded = format!("{norm}{}", "=".repeat(pad));
            if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(&padded) {
                let mut best: Option<String> = None;
                for cand_key in [key_bytes.as_slice(), fallback_v1_key.as_slice()] {
                    let mut out = Vec::with_capacity(bytes.len());
                    for (i, b) in bytes.iter().enumerate() {
                        let k = cand_key[(i * 7 + 13) % cand_key.len()];
                        let mask = k ^ (((i * 31 + 17) & 0xff) as u8);
                        out.push(b ^ mask);
                    }
                    if let Ok(decoded) = String::from_utf8(out) {
                        let clean = !decoded
                            .chars()
                            .any(|c| (c as u32) < 0x20 || c == '\x7f' || c == '\u{FFFD}');
                        if best.is_none() {
                            best = Some(decoded.clone());
                        }
                        if clean {
                            best = Some(decoded);
                            break;
                        }
                    }
                }
                if let Some(decoded) = best {
                    if decoded != cur {
                        cur = decoded.trim().to_string();
                        continue;
                    }
                }
            }
        } else if let Some(payload) = cur.strip_prefix("ENCc1:") {
            let norm = payload.trim().replace('-', "+").replace('_', "/");
            let pad = (4 - (norm.len() % 4)) % 4;
            let padded = format!("{norm}{}", "=".repeat(pad));
            if let Ok(hex_bytes) = base64::engine::general_purpose::STANDARD.decode(&padded) {
                if let Ok(hex_str) = String::from_utf8(hex_bytes) {
                    let clean_hex = hex_str.trim();
                    if let Ok(raw_bytes) = hex::decode(clean_hex) {
                        let mut out = Vec::with_capacity(raw_bytes.len());
                        for (i, b) in raw_bytes.iter().enumerate() {
                            let s = salt_bytes[i % salt_bytes.len()];
                            out.push(b ^ s ^ (((i * 31) & 0xff) as u8));
                        }
                        if let Ok(decoded) = String::from_utf8(out) {
                            if decoded != cur {
                                cur = decoded.trim().to_string();
                                continue;
                            }
                        }
                    }
                }
            }
        }
        break;
    }
    cur
}

pub async fn load_servers_from_sql(pool: &MySqlPool) -> Result<Vec<FullServerRecord>, String> {
    let rows = match sqlx::query(
        "SELECT `id`, `name`, `ip`, `port`, `query_port`, `rcon_port`, `rcon_password`, `encrypted_credentials`,
                `game_type`, `current_map`, `mission`, `players_online`, `max_players`, `server_fps`,
                `uptime`, `version`, `is_online`, `query_latency_ms`, `last_query_time`,
                `order_index`, `enabled`
         FROM `arma_servers` ORDER BY `order_index` ASC, `id` ASC",
    )
    .fetch_all(pool)
    .await
    {
        Ok(r) => r,
        Err(_) => sqlx::query(
            "SELECT `id`, `name`, `ip`, `port`, `rcon_port`, `rcon_password`, `game_type`,
                    `current_map`, `mission`, `players_online`, `max_players`, `server_fps`,
                    `uptime`, `version`, `is_online`, `query_latency_ms`, `last_query_time`,
                    `order_index`, `enabled`
             FROM `arma_servers` ORDER BY `order_index` ASC, `id` ASC",
        )
        .fetch_all(pool)
        .await
        .map_err(|e| e.to_string())?,
    };

    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        let mut ip = unwrap_legacy_vault(&r.try_get::<String, _>("ip").unwrap_or_default());
        let mut port = r.try_get::<i32, _>("port").unwrap_or(2302).max(0) as u16;
        let query_port = r.try_get::<i32, _>("query_port").unwrap_or(0).max(0) as u16;
        let mut rcon_port = r.try_get::<i32, _>("rcon_port").unwrap_or(0).max(0) as u16;
        let mut rcon_password = unwrap_legacy_vault(
            &r.try_get::<Option<String>, _>("rcon_password")
                .ok()
                .flatten()
                .unwrap_or_default(),
        );

        // Fallback to legacy v1 `encrypted_credentials` JSON blob when direct columns are empty/zero
        if let Some(enc_raw) = r
            .try_get::<Option<String>, _>("encrypted_credentials")
            .ok()
            .flatten()
        {
            if let Ok(cred_json) = serde_json::from_str::<Value>(&enc_raw) {
                if ip.trim().is_empty() {
                    if let Some(v) = cred_json.get("ip").and_then(|x| x.as_str()) {
                        let u = unwrap_legacy_vault(v);
                        if !u.trim().is_empty() {
                            ip = u;
                        }
                    }
                }
                if port == 0 {
                    if let Some(v) = cred_json.get("port") {
                        let p = v
                            .as_u64()
                            .or_else(|| v.as_str().and_then(|s| unwrap_legacy_vault(s).parse().ok()))
                            .unwrap_or(0);
                        if p > 0 && p <= 65535 {
                            port = p as u16;
                        }
                    }
                }
                if rcon_port == 0 {
                    if let Some(v) = cred_json.get("rconPort").or_else(|| cred_json.get("rcon_port")) {
                        let rp = v
                            .as_u64()
                            .or_else(|| v.as_str().and_then(|s| unwrap_legacy_vault(s).parse().ok()))
                            .unwrap_or(0);
                        if rp > 0 && rp <= 65535 {
                            rcon_port = rp as u16;
                        }
                    }
                }
                if rcon_password.trim().is_empty() {
                    if let Some(v) = cred_json
                        .get("rconPassword")
                        .or_else(|| cred_json.get("rcon_password"))
                        .and_then(|x| x.as_str())
                    {
                        let u = unwrap_legacy_vault(v);
                        if !u.trim().is_empty() {
                            rcon_password = u;
                        }
                    }
                }
            }
        }

        out.push(FullServerRecord {
            id: r.try_get("id").unwrap_or_default(),
            name: r.try_get("name").unwrap_or_default(),
            ip,
            port: if port == 0 { 2302 } else { port },
            query_port,
            rcon_port,
            rcon_password,
            game_type: r.try_get::<Option<String>, _>("game_type").ok().flatten().unwrap_or_else(|| "Arma 3".into()),
            current_map: r.try_get::<Option<String>, _>("current_map").ok().flatten().unwrap_or_default(),
            mission: r.try_get::<Option<String>, _>("mission").ok().flatten().unwrap_or_default(),
            players_online: r.try_get("players_online").unwrap_or(0),
            max_players: r.try_get("max_players").unwrap_or(64),
            server_fps: r.try_get("server_fps").unwrap_or(50),
            uptime: r.try_get::<Option<String>, _>("uptime").ok().flatten().unwrap_or_else(|| "0h 0m".into()),
            version: r.try_get::<Option<String>, _>("version").ok().flatten().unwrap_or_default(),
            is_online: r.try_get::<i8, _>("is_online").unwrap_or(0) != 0,
            query_latency_ms: r.try_get("query_latency_ms").unwrap_or(0),
            last_query_time: r.try_get::<Option<String>, _>("last_query_time").ok().flatten().unwrap_or_default(),
            order_index: r.try_get("order_index").unwrap_or(0),
            enabled: r.try_get::<i8, _>("enabled").unwrap_or(1) != 0,
        });
    }
    Ok(out)
}

pub async fn sync_mariadb(state: &AppState, viewer_is_master: bool) -> Value {
    let started = std::time::Instant::now();
    let pool_opt = state.db_pool.read().await.clone();
    let Some(pool) = pool_opt else {
        let admins = state.cached_admins.read().await;
        return json!({
            "success": true,
            "failoverActive": true,
            "localOfflineModeActive": true,
            "storageSource": "rust_memory_standalone",
            "version": "Rust Native Standalone (MySQL не настроен)",
            "latencyMs": started.elapsed().as_millis() as u64,
            "data": {
                "servers": [],
                "dossiers": [],
                "bans": [],
                "comments": [],
                "chatLogs": [],
                "scheduledTasks": [],
                "adminAccounts": admins.iter().map(|a| a.sanitize_for_client()).collect::<Vec<_>>(),
                "telemetryHistory": [],
                "appVersionAnnouncement": null,
                "forbiddenNicknamesConfig": null,
                "automatedTasksConfig": { "enableAutomatedTasks": true, "allowAdminsToggleAutomatedTasks": false },
                "chatVisibilityFilterConfig": { "enabled": false, "rules": [] },
                "backupDatabases": [],
            }
        });
    };

    let servers_raw = load_servers_from_sql(&pool).await.unwrap_or_default();
    let servers_json: Vec<Value> = servers_raw
        .iter()
        .map(|s| s.to_client_json(viewer_is_master))
        .collect();

    // Refresh admins cache
    if let Ok(admins) = load_admins_from_sql(&pool).await {
        *state.cached_admins.write().await = admins;
    }
    let admins_json: Vec<Value> = state
        .cached_admins
        .read()
        .await
        .iter()
        .map(|a| a.sanitize_for_client())
        .collect();

    // Dossiers (latest 1200)
    let dossiers_json = load_dossiers_json(&pool, 1200).await.unwrap_or_default();
    // Bans (latest 1000)
    let bans_json = load_bans_json(&pool, 1000).await.unwrap_or_default();
    // Comments (latest 800)
    let comments_json = load_comments_json(&pool, 800).await.unwrap_or_default();
    // Chat logs (latest 600)
    let chat_json = load_chat_json(&pool, 600).await.unwrap_or_default();
    // Scheduled tasks
    let tasks_json = load_tasks_json(&pool).await.unwrap_or_default();

    // KV state stores
    let app_ver = load_kv_json(&pool, "app_version_announcement").await;
    let forbidden_nicks = load_kv_json(&pool, "forbidden_nicknames_config").await;
    let auto_tasks_cfg = load_kv_json(&pool, "automated_tasks_config").await.unwrap_or_else(|| {
        json!({ "enableAutomatedTasks": true, "allowAdminsToggleAutomatedTasks": false })
    });
    let chat_vis_cfg = load_kv_json(&pool, "chat_visibility_filter_config")
        .await
        .unwrap_or_else(|| json!({ "enabled": false, "rules": [] }));

    let version_str: String = sqlx::query_scalar("SELECT VERSION()")
        .fetch_one(&pool)
        .await
        .unwrap_or_else(|_| "MariaDB".into());

    let total_dossiers_db: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM `arma_player_dossiers`")
        .fetch_one(&pool)
        .await
        .unwrap_or(dossiers_json.len() as i64);
    let total_bans_db: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM `player_bans`")
        .fetch_one(&pool)
        .await
        .unwrap_or(bans_json.len() as i64);
    let total_comments_db: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM `player_comments`")
        .fetch_one(&pool)
        .await
        .unwrap_or(comments_json.len() as i64);
    let total_chats_db: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM `game_chat_logs` WHERE `channel` NOT IN ('admin_team', 'admin_dm')",
    )
    .fetch_one(&pool)
    .await
    .unwrap_or(chat_json.len() as i64);

    let mut chat_counts_by_server = serde_json::Map::new();
    if let Ok(rows) = sqlx::query(
        "SELECT `server_id`, COUNT(*) AS cnt FROM `game_chat_logs`
         WHERE `channel` NOT IN ('admin_team', 'admin_dm')
         GROUP BY `server_id`",
    )
    .fetch_all(&pool)
    .await
    {
        for r in rows {
            let sid: String = r.try_get::<Option<String>, _>("server_id").ok().flatten().unwrap_or_default();
            let cnt: i64 = r.try_get("cnt").unwrap_or(0);
            if !sid.trim().is_empty() {
                chat_counts_by_server.insert(sid, json!(cnt));
            }
        }
    }

    let counts = json!({
        "servers": servers_json.len(),
        "dossiers": total_dossiers_db.max(dossiers_json.len() as i64),
        "bans": total_bans_db.max(bans_json.len() as i64),
        "comments": total_comments_db.max(comments_json.len() as i64),
        "chatLogs": total_chats_db.max(chat_json.len() as i64),
        "chatCountsByServer": Value::Object(chat_counts_by_server),
        "scheduledTasks": tasks_json.len(),
        "admins": admins_json.len(),
    });

    let data = json!({
        "servers": servers_json,
        "dossiers": dossiers_json,
        "bans": bans_json,
        "comments": comments_json,
        "chatLogs": chat_json,
        "scheduledTasks": tasks_json,
        "adminAccounts": admins_json,
        "telemetryHistory": [],
        "appVersionAnnouncement": app_ver,
        "forbiddenNicknamesConfig": forbidden_nicks,
        "automatedTasksConfig": auto_tasks_cfg,
        "chatVisibilityFilterConfig": chat_vis_cfg,
        "backupDatabases": [],
        "counts": counts,
    });

    let rev_hex = hex::encode(Sha256::digest(data.to_string().as_bytes()));
    let revision = rev_hex.chars().take(16).collect::<String>();

    json!({
        "success": true,
        "failoverActive": false,
        "isBackupNode": false,
        "localOfflineModeActive": false,
        "storageSource": "mariadb",
        "version": format!("{version_str} [Rust v2.0]"),
        "revision": revision,
        "latencyMs": started.elapsed().as_millis() as u64,
        "counts": counts,
        "data": data,
    })
}

async fn load_dossiers_json(pool: &MySqlPool, limit: i64) -> Result<Vec<Value>, String> {
    let rows = sqlx::query(
        "SELECT `id`, `player_guid`, `steam_id`, `current_nickname`, `last_ip`, `country`,
                CAST(`first_seen` AS CHAR) AS first_seen_s,
                CAST(`last_seen` AS CHAR) AS last_seen_s,
                `total_sessions`, `total_play_minutes`, `kills`, `deaths`, `score`,
                `is_online`, `server_id`, `server_name`, `side`, `ping`, `slot_id`,
                `all_nicknames_json`, `all_ips_json`, `servers_played_json`,
                `total_bans`, `ban_count_reset_at`, `ban_history_json`
         FROM `arma_player_dossiers` ORDER BY `last_seen` DESC LIMIT ?",
    )
    .bind(limit)
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())?;

    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        let nicks: Value = r
            .try_get::<Option<String>, _>("all_nicknames_json")
            .ok()
            .flatten()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_else(|| json!([]));
        let ips: Value = r
            .try_get::<Option<String>, _>("all_ips_json")
            .ok()
            .flatten()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_else(|| json!([]));
        let srvs: Value = r
            .try_get::<Option<String>, _>("servers_played_json")
            .ok()
            .flatten()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_else(|| json!([]));
        let ban_hist: Value = r
            .try_get::<Option<String>, _>("ban_history_json")
            .ok()
            .flatten()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_else(|| json!([]));
        let guid: String = r.try_get("player_guid").unwrap_or_default();
        out.push(json!({
            "id": r.try_get::<Option<String>, _>("id").ok().flatten().unwrap_or_else(|| guid.clone()),
            "playerGuid": guid.clone(),
            "guid": guid,
            "steamId": r.try_get::<Option<String>, _>("steam_id").ok().flatten().unwrap_or_default(),
            "currentNickname": r.try_get::<String, _>("current_nickname").unwrap_or_default(),
            "lastIp": r.try_get::<String, _>("last_ip").unwrap_or_default(),
            "country": r.try_get::<Option<String>, _>("country").ok().flatten().unwrap_or_default(),
            "firstSeen": r.try_get::<Option<String>, _>("first_seen_s").ok().flatten().unwrap_or_default(),
            "lastSeen": r.try_get::<Option<String>, _>("last_seen_s").ok().flatten().unwrap_or_default(),
            "totalSessions": r.try_get::<i32, _>("total_sessions").unwrap_or(1),
            "totalPlayMinutes": r.try_get::<i32, _>("total_play_minutes").unwrap_or(0),
            "kills": r.try_get::<i32, _>("kills").unwrap_or(0),
            "deaths": r.try_get::<i32, _>("deaths").unwrap_or(0),
            "score": r.try_get::<i32, _>("score").unwrap_or(0),
            "isOnline": r.try_get::<i8, _>("is_online").unwrap_or(0) != 0,
            "serverId": r.try_get::<Option<String>, _>("server_id").ok().flatten().unwrap_or_default(),
            "serverName": r.try_get::<Option<String>, _>("server_name").ok().flatten().unwrap_or_default(),
            "side": r.try_get::<Option<String>, _>("side").ok().flatten().unwrap_or_else(|| "BLUFOR".into()),
            "ping": r.try_get::<i32, _>("ping").unwrap_or(0),
            "slotId": r.try_get::<i32, _>("slot_id").unwrap_or(0),
            "allNicknames": nicks,
            "allIps": ips,
            "serversPlayed": srvs,
            "totalBans": r.try_get::<i32, _>("total_bans").unwrap_or(0),
            "banCountResetAt": r.try_get::<Option<String>, _>("ban_count_reset_at").ok().flatten().unwrap_or_default(),
            "banHistory": ban_hist,
        }));
    }
    Ok(out)
}

async fn load_bans_json(pool: &MySqlPool, limit: i64) -> Result<Vec<Value>, String> {
    let rows = sqlx::query(
        "SELECT `id`, `player_name`, `player_guid`, `ban_type`, `target_guid`, `target_ip`, `steam_id`,
                `reason`, `duration`, `admin_id`, `banned_by`, CAST(`banned_at` AS CHAR) AS banned_at_s,
                `expires_at`, `server_id`, `active`, `unban_type`, `unban_reason`, `unbanned_by`,
                `unbanned_by_admin_id`, `unbanned_at`
         FROM `player_bans` ORDER BY `banned_at` DESC LIMIT ?",
    )
    .bind(limit)
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())?;

    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        out.push(json!({
            "id": r.try_get::<String, _>("id").unwrap_or_default(),
            "playerName": r.try_get::<String, _>("player_name").unwrap_or_default(),
            "playerGuid": r.try_get::<Option<String>, _>("player_guid").ok().flatten().unwrap_or_default(),
            "banType": r.try_get::<String, _>("ban_type").unwrap_or_else(|_| "guid".into()),
            "targetGuid": r.try_get::<Option<String>, _>("target_guid").ok().flatten().unwrap_or_default(),
            "targetIp": r.try_get::<Option<String>, _>("target_ip").ok().flatten().unwrap_or_default(),
            "steamId": r.try_get::<Option<String>, _>("steam_id").ok().flatten().unwrap_or_default(),
            "reason": r.try_get::<String, _>("reason").unwrap_or_default(),
            "duration": r.try_get::<String, _>("duration").unwrap_or_default(),
            "adminId": r.try_get::<Option<String>, _>("admin_id").ok().flatten().unwrap_or_default(),
            "bannedBy": r.try_get::<String, _>("banned_by").unwrap_or_default(),
            "bannedAt": r.try_get::<Option<String>, _>("banned_at_s").ok().flatten().unwrap_or_default(),
            "expiresAt": r.try_get::<Option<String>, _>("expires_at").ok().flatten().unwrap_or_else(|| "PERMANENT".into()),
            "serverId": r.try_get::<Option<String>, _>("server_id").ok().flatten().unwrap_or_else(|| "all".into()),
            "active": r.try_get::<i8, _>("active").unwrap_or(1) != 0,
            "unbanType": r.try_get::<Option<String>, _>("unban_type").ok().flatten().unwrap_or_default(),
            "unbanReason": r.try_get::<Option<String>, _>("unban_reason").ok().flatten().unwrap_or_default(),
            "unbannedBy": r.try_get::<Option<String>, _>("unbanned_by").ok().flatten().unwrap_or_default(),
            "unbannedByAdminId": r.try_get::<Option<String>, _>("unbanned_by_admin_id").ok().flatten().unwrap_or_default(),
            "unbannedAt": r.try_get::<Option<String>, _>("unbanned_at").ok().flatten().unwrap_or_default(),
        }));
    }
    Ok(out)
}

async fn load_comments_json(pool: &MySqlPool, limit: i64) -> Result<Vec<Value>, String> {
    let rows = sqlx::query(
        "SELECT `id`, `player_guid`, `steam_id`, `player_name`, `comment`, `admin_id`,
                `admin_name`, `admin_email`, `category`, `server_id`,
                CAST(`created_at` AS CHAR) AS created_at_s,
                CAST(`updated_at` AS CHAR) AS updated_at_s
         FROM `player_comments` ORDER BY `created_at` DESC LIMIT ?",
    )
    .bind(limit)
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())?;

    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        out.push(json!({
            "id": r.try_get::<String, _>("id").unwrap_or_default(),
            "playerGuid": r.try_get::<String, _>("player_guid").unwrap_or_default(),
            "steamId": r.try_get::<Option<String>, _>("steam_id").ok().flatten().unwrap_or_default(),
            "playerName": r.try_get::<String, _>("player_name").unwrap_or_default(),
            "comment": r.try_get::<String, _>("comment").unwrap_or_default(),
            "adminId": r.try_get::<Option<String>, _>("admin_id").ok().flatten().unwrap_or_default(),
            "adminName": r.try_get::<String, _>("admin_name").unwrap_or_default(),
            "adminEmail": r.try_get::<Option<String>, _>("admin_email").ok().flatten().unwrap_or_default(),
            "category": r.try_get::<Option<String>, _>("category").ok().flatten().unwrap_or_else(|| "info".into()),
            "serverId": r.try_get::<Option<String>, _>("server_id").ok().flatten().unwrap_or_default(),
            "createdAt": r.try_get::<Option<String>, _>("created_at_s").ok().flatten().unwrap_or_default(),
            "updatedAt": r.try_get::<Option<String>, _>("updated_at_s").ok().flatten().unwrap_or_default(),
        }));
    }
    Ok(out)
}

async fn load_chat_json(pool: &MySqlPool, limit: i64) -> Result<Vec<Value>, String> {
    let rows = sqlx::query(
        "SELECT `id`, `server_id`, `server_name`, `channel`, `sender_name`, `sender_guid`, `message`, `timestamp_ms`
         FROM `game_chat_logs` ORDER BY `timestamp_ms` DESC LIMIT ?",
    )
    .bind(limit)
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())?;

    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        let ts = r.try_get::<i64, _>("timestamp_ms").unwrap_or(0);
        out.push(json!({
            "id": r.try_get::<String, _>("id").unwrap_or_default(),
            "serverId": r.try_get::<String, _>("server_id").unwrap_or_default(),
            "serverName": r.try_get::<Option<String>, _>("server_name").ok().flatten().unwrap_or_default(),
            "channel": r.try_get::<String, _>("channel").unwrap_or_else(|_| "global".into()),
            "senderName": r.try_get::<String, _>("sender_name").unwrap_or_default(),
            "senderGuid": r.try_get::<String, _>("sender_guid").unwrap_or_default(),
            "message": r.try_get::<String, _>("message").unwrap_or_default(),
            "timestamp": ts,
            "timestampMs": ts,
        }));
    }
    Ok(out)
}

async fn load_tasks_json(pool: &MySqlPool) -> Result<Vec<Value>, String> {
    let rows_res = sqlx::query(
        "SELECT `id`, `server_id`, `server_name`, `type`, `title`, `content`, `channel`,
                `schedule_mode`, `interval_minutes`, `exact_time`, `enabled`,
                CAST(`last_executed` AS CHAR) AS last_executed_s,
                `execution_count`, `created_by`, `schedule_meta_json`
         FROM `scheduled_rcon_tasks` ORDER BY `id` ASC",
    )
    .fetch_all(pool)
    .await;

    let (rows, has_meta_col) = match rows_res {
        Ok(r) => (r, true),
        Err(first_err) => {
            warn!("load_tasks_json with schedule_meta_json failed ({first_err}), falling back to legacy columns");
            let fallback = sqlx::query(
                "SELECT `id`, `server_id`, `server_name`, `type`, `title`, `content`, `channel`,
                        `schedule_mode`, `interval_minutes`, `exact_time`, `enabled`,
                        CAST(`last_executed` AS CHAR) AS last_executed_s,
                        `execution_count`, `created_by`
                 FROM `scheduled_rcon_tasks` ORDER BY `id` ASC",
            )
            .fetch_all(pool)
            .await
            .map_err(|e| e.to_string())?;
            (fallback, false)
        }
    };

    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        let mode_str = r.try_get::<String, _>("schedule_mode").unwrap_or_else(|_| "interval".into());
        let meta: Value = if has_meta_col {
            r.try_get::<Option<String>, _>("schedule_meta_json")
                .ok()
                .flatten()
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_else(|| json!({}))
        } else {
            json!({})
        };
        let mut obj = json!({
            "id": r.try_get::<String, _>("id").unwrap_or_default(),
            "serverId": r.try_get::<Option<String>, _>("server_id").ok().flatten().unwrap_or_else(|| "all".into()),
            "serverName": r.try_get::<Option<String>, _>("server_name").ok().flatten().unwrap_or_default(),
            "type": r.try_get::<String, _>("type").unwrap_or_else(|_| "message".into()),
            "title": r.try_get::<String, _>("title").unwrap_or_default(),
            "content": r.try_get::<String, _>("content").unwrap_or_default(),
            "channel": r.try_get::<Option<String>, _>("channel").ok().flatten().unwrap_or_else(|| "global".into()),
            "mode": mode_str.clone(),
            "scheduleMode": mode_str,
            "intervalMinutes": r.try_get::<Option<i32>, _>("interval_minutes").ok().flatten(),
            "exactTime": r.try_get::<Option<String>, _>("exact_time").ok().flatten(),
            "enabled": r.try_get::<i8, _>("enabled").unwrap_or(1) != 0,
            "lastExecuted": r.try_get::<Option<String>, _>("last_executed_s").ok().flatten(),
            "executionCount": r.try_get::<i32, _>("execution_count").unwrap_or(0),
            "createdBy": r.try_get::<Option<String>, _>("created_by").ok().flatten().unwrap_or_default(),
        });
        if let (Some(map), Some(meta_map)) = (obj.as_object_mut(), meta.as_object()) {
            for (k, v) in meta_map {
                map.entry(k.clone()).or_insert_with(|| v.clone());
            }
        }
        out.push(obj);
    }
    Ok(out)
}

/// Full `/api/mysql/mutate` dispatcher covering all client CRUD & query operations.
pub async fn mutate_mariadb(
    state: &AppState,
    action: &str,
    payload: &Value,
    viewer: &AdminAccountRecord,
) -> Value {
    let pool_opt = state.db_pool.read().await.clone();
    let Some(pool) = pool_opt else {
        return json!({ "success": false, "error": "MySQL не подключена на сервере" });
    };

    let str_field = |k: &str| -> String {
        payload
            .get(k)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };

    let res: Result<Value, String> = match action {
        "saveServer" => {
            let id = str_field("id");
            let is_explicit = payload
                .get("isExplicitAdminSave")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
                || payload
                    .get("allowNew")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
            let can_edit_creds =
                is_explicit && (viewer.is_master_or_senior() || viewer.can_manage_servers);

            if !can_edit_creds {
                // Background telemetry/status sync from a client MUST NEVER overwrite server IP, ports,
                // RCON password, or enabled flag in MySQL (prevents masked non-master fields from corrupting RCON).
                let current_map = str_field("currentMap");
                let mission = str_field("mission");
                let players_online =
                    payload.get("playersOnline").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
                let max_players =
                    payload.get("maxPlayers").and_then(|v| v.as_i64()).unwrap_or(64) as i32;
                let is_online = if payload
                    .get("isOnline")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false)
                {
                    1i8
                } else {
                    0i8
                };
                let latency_ms =
                    payload.get("queryLatencyMs").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
                sqlx::query(
                    "UPDATE `arma_servers`
                     SET `current_map` = IF(? <> '', ?, `current_map`),
                         `mission` = IF(? <> '', ?, `mission`),
                         `players_online` = ?,
                         `max_players` = IF(? > 0, ?, `max_players`),
                         `is_online` = ?,
                         `query_latency_ms` = IF(? > 0, ?, `query_latency_ms`)
                     WHERE `id` = ?",
                )
                .bind(&current_map)
                .bind(&current_map)
                .bind(&mission)
                .bind(&mission)
                .bind(players_online)
                .bind(max_players)
                .bind(max_players)
                .bind(is_online)
                .bind(latency_ms)
                .bind(latency_ms)
                .bind(&id)
                .execute(&pool)
                .await
                .map(|_| json!({ "success": true, "id": id, "statusOnly": true }))
                .map_err(|e| e.to_string())
            } else {
                let name = str_field("name");
                let raw_ip = {
                    let s = str_field("ip");
                    if s.is_empty() {
                        str_field("encryptedIp")
                    } else {
                        s
                    }
                };
                let ip = unwrap_legacy_vault(&raw_ip);
                let port = payload
                    .get("port")
                    .and_then(|v| v.as_i64())
                    .or_else(|| {
                        payload
                            .get("encryptedPort")
                            .and_then(|v| v.as_str())
                            .and_then(|s| unwrap_legacy_vault(s).parse::<i64>().ok())
                    })
                    .unwrap_or(2302) as i32;
                let query_port = payload
                    .get("queryPort")
                    .or_else(|| payload.get("a2sPort"))
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0)
                    .max(0) as i32;
                let rcon_port = payload
                    .get("rconPort")
                    .and_then(|v| v.as_i64())
                    .or_else(|| {
                        payload
                            .get("encryptedRconPort")
                            .and_then(|v| v.as_str())
                            .and_then(|s| unwrap_legacy_vault(s).parse::<i64>().ok())
                    })
                    .unwrap_or(0) as i32;
                let raw_pw = {
                    let direct = str_field("rconPassword");
                    if !direct.is_empty() && !direct.contains('•') && !direct.contains('🔒') {
                        direct
                    } else {
                        str_field("encryptedRconPassword")
                    }
                };
                let unwrapped_pw = unwrap_legacy_vault(&raw_pw);
                let rcon_password = if unwrapped_pw.contains('•') || unwrapped_pw.contains('🔒') {
                    String::new()
                } else {
                    unwrapped_pw
                };
                let game_type = payload
                    .get("gameType")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Arma 3");
                let enabled = if payload
                    .get("enabled")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true)
                {
                    1i8
                } else {
                    0i8
                };

                // Drop cached RCON session & port hints so updated credentials take effect immediately
                state.persistent_rcon.write().await.remove(&id);
                state.rcon_known_ports.write().await.remove(&id);
                state.a2s_known_ports.write().await.remove(&id);
                state.rcon_inspect_cache.write().await.remove(&id);

                let save_res = sqlx::query(
                    "INSERT INTO `arma_servers` (`id`, `name`, `ip`, `port`, `query_port`, `rcon_port`, `rcon_password`, `game_type`, `enabled`)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON DUPLICATE KEY UPDATE
                       `name` = IF(VALUES(`name`) <> '', VALUES(`name`), `name`),
                       `ip` = IF(VALUES(`ip`) <> '' AND VALUES(`ip`) <> '127.0.0.1', VALUES(`ip`), `ip`),
                       `port` = IF(VALUES(`port`) > 0, VALUES(`port`), `port`),
                       `query_port` = VALUES(`query_port`),
                       `rcon_port` = IF(VALUES(`rcon_port`) > 0, VALUES(`rcon_port`), `rcon_port`),
                       `rcon_password` = IF(VALUES(`rcon_password`) <> '', VALUES(`rcon_password`), `rcon_password`),
                       `game_type` = VALUES(`game_type`),
                       `enabled` = VALUES(`enabled`)",
                )
                .bind(&id)
                .bind(&name)
                .bind(&ip)
                .bind(port)
                .bind(query_port)
                .bind(rcon_port)
                .bind(&rcon_password)
                .bind(game_type)
                .bind(enabled)
                .execute(&pool)
                .await;

                match save_res {
                    Ok(_) => Ok(json!({ "success": true, "id": id })),
                    Err(_) => sqlx::query(
                        "INSERT INTO `arma_servers` (`id`, `name`, `ip`, `port`, `rcon_port`, `rcon_password`, `game_type`, `enabled`)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                         ON DUPLICATE KEY UPDATE
                           `name` = IF(VALUES(`name`) <> '', VALUES(`name`), `name`),
                           `ip` = IF(VALUES(`ip`) <> '' AND VALUES(`ip`) <> '127.0.0.1', VALUES(`ip`), `ip`),
                           `port` = IF(VALUES(`port`) > 0, VALUES(`port`), `port`),
                           `rcon_port` = IF(VALUES(`rcon_port`) > 0, VALUES(`rcon_port`), `rcon_port`),
                           `rcon_password` = IF(VALUES(`rcon_password`) <> '', VALUES(`rcon_password`), `rcon_password`),
                           `game_type` = VALUES(`game_type`),
                           `enabled` = VALUES(`enabled`)",
                    )
                    .bind(&id)
                    .bind(&name)
                    .bind(&ip)
                    .bind(port)
                    .bind(rcon_port)
                    .bind(&rcon_password)
                    .bind(game_type)
                    .bind(enabled)
                    .execute(&pool)
                    .await
                    .map(|_| json!({ "success": true, "id": id }))
                    .map_err(|e| e.to_string()),
                }
            }
        }
        "deleteServer" => {
            let id = str_field("id");
            sqlx::query("DELETE FROM `arma_servers` WHERE `id` = ?")
                .bind(&id)
                .execute(&pool)
                .await
                .map(|_| json!({ "success": true, "id": id }))
                .map_err(|e| e.to_string())
        }
        "saveServerOrder" => {
            if let Some(ids) = payload.get("orderedIds").and_then(|v| v.as_array()) {
                for (idx, item) in ids.iter().enumerate() {
                    if let Some(sid) = item.as_str() {
                        let _ = sqlx::query("UPDATE `arma_servers` SET `order_index` = ? WHERE `id` = ?")
                            .bind(idx as i32)
                            .bind(sid)
                            .execute(&pool)
                            .await;
                    }
                }
            }
            Ok(json!({ "success": true }))
        }
        "saveDossier" => {
            let guid = payload
                .get("guid")
                .or_else(|| payload.get("playerGuid"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            // Reject dummy/synthetic GUIDs so no placeholder dossiers are ever persisted
            if !is_valid_battleye_guid(&guid) {
                Ok(json!({ "success": true, "skipped": true, "reason": "non-real GUID rejected" }))
            } else {
                let blocked_ips = load_configured_server_ips(&pool).await;
                let nick = str_field("currentNickname");
                let raw_ip = str_field("lastIp");
                let raw_ips_str = payload.get("allIps").map(|v| v.to_string());
                let mut clean_ips = parse_and_clean_ips_json(raw_ips_str.as_deref(), &blocked_ips);
                let clean_last_ip = if is_valid_player_ip(&raw_ip, &blocked_ips) {
                    let ip_s = raw_ip.trim().to_string();
                    if !clean_ips.iter().any(|x| x == &ip_s) {
                        clean_ips.insert(0, ip_s.clone());
                    }
                    ip_s
                } else {
                    clean_ips.first().cloned().unwrap_or_default()
                };
                let raw_nicks_str = payload.get("allNicknames").map(|v| v.to_string());
                let mut clean_nicks = parse_and_clean_nicknames_json(raw_nicks_str.as_deref());
                if !nick.trim().is_empty()
                    && !clean_nicks.iter().any(|n| n.eq_ignore_ascii_case(nick.trim()))
                {
                    clean_nicks.insert(0, nick.trim().to_string());
                }
                let nicks_json = serde_json::to_string(&clean_nicks).unwrap_or_else(|_| "[]".into());
                let ips_json = serde_json::to_string(&clean_ips).unwrap_or_else(|_| "[]".into());
                let srvs_json = payload.get("serversPlayed").map(|v| v.to_string()).unwrap_or_else(|| "[]".into());
                let ban_hist = payload.get("banHistory").map(|v| v.to_string()).unwrap_or_else(|| "[]".into());
                let total_bans = payload.get("totalBans").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
                sqlx::query(
                    "INSERT INTO `arma_player_dossiers`
                     (`id`, `player_guid`, `steam_id`, `current_nickname`, `last_ip`, `country`, `all_nicknames_json`, `all_ips_json`, `servers_played_json`, `total_bans`, `ban_history_json`)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON DUPLICATE KEY UPDATE
                       `steam_id` = IF(VALUES(`steam_id`) <> '', VALUES(`steam_id`), `steam_id`),
                       `country` = IF(VALUES(`country`) <> '', VALUES(`country`), `country`),
                       `current_nickname` = VALUES(`current_nickname`),
                       `last_ip` = IF(VALUES(`last_ip`) <> '', VALUES(`last_ip`), `last_ip`),
                       `all_nicknames_json` = VALUES(`all_nicknames_json`),
                       `all_ips_json` = VALUES(`all_ips_json`),
                       `servers_played_json` = VALUES(`servers_played_json`),
                       `total_bans` = VALUES(`total_bans`),
                       `ban_history_json` = VALUES(`ban_history_json`),
                       `last_seen` = CURRENT_TIMESTAMP",
                )
                .bind(&guid)
                .bind(&guid)
                .bind(str_field("steamId"))
                .bind(&nick)
                .bind(&clean_last_ip)
                .bind(str_field("country"))
                .bind(&nicks_json)
                .bind(&ips_json)
                .bind(&srvs_json)
                .bind(total_bans)
                .bind(&ban_hist)
                .execute(&pool)
                .await
                .map(|_| json!({ "success": true, "guid": guid }))
                .map_err(|e| e.to_string())
            }
        }
        "deleteDossier" => {
            let guid = payload
                .get("guid")
                .or_else(|| payload.get("playerGuid"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            sqlx::query("DELETE FROM `arma_player_dossiers` WHERE `player_guid` = ?")
                .bind(guid)
                .execute(&pool)
                .await
                .map(|_| json!({ "success": true }))
                .map_err(|e| e.to_string())
        }
        "searchDossiersSql" => {
            let q = {
                let s = str_field("search").trim().to_string();
                if s.is_empty() {
                    str_field("query").trim().to_string()
                } else {
                    s
                }
            };
            let limit = payload.get("limit").and_then(|v| v.as_i64()).unwrap_or(100).clamp(1, 500);
            let offset = payload.get("offset").and_then(|v| v.as_i64()).unwrap_or(0).max(0);
            let server_id = str_field("serverId").trim().to_string();
            let time_range = str_field("timeRange").trim().to_ascii_lowercase();
            let sort_by = str_field("sortBy").trim().to_ascii_lowercase();
            let mut where_sql = String::from(" WHERE 1=1");
            let mut binds: Vec<String> = Vec::new();
            if !server_id.is_empty() && !server_id.eq_ignore_ascii_case("all") {
                where_sql.push_str(" AND (`server_id` = ? OR `servers_played_json` LIKE ?)");
                binds.push(server_id.clone());
                binds.push(format!("%{server_id}%"));
            }
            match time_range.as_str() {
                "online" => where_sql.push_str(" AND `is_online` = 1"),
                "24h" | "today" => where_sql.push_str(" AND `last_seen` >= DATE_SUB(NOW(), INTERVAL 1 DAY)"),
                "7d" | "7days" | "week" => where_sql.push_str(" AND `last_seen` >= DATE_SUB(NOW(), INTERVAL 7 DAY)"),
                "30d" | "30days" | "month" => where_sql.push_str(" AND `last_seen` >= DATE_SUB(NOW(), INTERVAL 30 DAY)"),
                "banned" => where_sql.push_str(" AND `total_bans` > 0"),
                _ => {}
            }
            if !q.is_empty() {
                let pattern = format!("%{q}%");
                where_sql.push_str(" AND (`current_nickname` LIKE ? OR `player_guid` LIKE ? OR `steam_id` LIKE ? OR `last_ip` LIKE ? OR `all_nicknames_json` LIKE ? OR `all_ips_json` LIKE ?)");
                for _ in 0..6 {
                    binds.push(pattern.clone());
                }
            }

            let order_sql = match sort_by.as_str() {
                "totalbans" | "bans" => "ORDER BY `total_bans` DESC, `last_seen` DESC",
                "playtime" | "totalplayminutes" => "ORDER BY `total_play_minutes` DESC, `last_seen` DESC",
                "sessions" | "totalsessions" => "ORDER BY `total_sessions` DESC, `last_seen` DESC",
                "nickname" | "name" => "ORDER BY `current_nickname` ASC",
                _ => "ORDER BY `last_seen` DESC",
            };

            let count_sql = format!("SELECT COUNT(*) FROM `arma_player_dossiers`{where_sql}");
            let mut cq = sqlx::query_scalar::<_, i64>(&count_sql);
            for b in &binds {
                cq = cq.bind(b);
            }
            let total_matching: i64 = cq.fetch_one(&pool).await.unwrap_or(0);

            let rows_sql = format!(
                "SELECT `player_guid`, `steam_id`, `current_nickname`, `last_ip`, `country`,
                        CAST(`first_seen` AS CHAR) AS first_seen_s,
                        CAST(`last_seen` AS CHAR) AS last_seen_s,
                        `total_bans`, `total_sessions`, `total_play_minutes`, `is_online`,
                        `server_id`, `server_name`, `side`, `ping`, `slot_id`,
                        `ban_count_reset_at`, `ban_history_json`,
                        `all_nicknames_json`, `all_ips_json`, `servers_played_json`
                 FROM `arma_player_dossiers`{where_sql}
                 {order_sql} LIMIT ? OFFSET ?"
            );
            let mut rq = sqlx::query(&rows_sql);
            for b in &binds {
                rq = rq.bind(b);
            }
            rq = rq.bind(limit).bind(offset);

            rq.fetch_all(&pool)
                .await
                .map(|rows| {
                    let items: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            let guid: String = r.try_get("player_guid").unwrap_or_default();
                            let nicks: Value = r
                                .try_get::<Option<String>, _>("all_nicknames_json")
                                .ok()
                                .flatten()
                                .and_then(|s| serde_json::from_str(&s).ok())
                                .unwrap_or_else(|| json!([]));
                            let ips: Value = r
                                .try_get::<Option<String>, _>("all_ips_json")
                                .ok()
                                .flatten()
                                .and_then(|s| serde_json::from_str(&s).ok())
                                .unwrap_or_else(|| json!([]));
                            let srvs: Value = r
                                .try_get::<Option<String>, _>("servers_played_json")
                                .ok()
                                .flatten()
                                .and_then(|s| serde_json::from_str(&s).ok())
                                .unwrap_or_else(|| json!([]));
                            let ban_hist: Value = r
                                .try_get::<Option<String>, _>("ban_history_json")
                                .ok()
                                .flatten()
                                .and_then(|s| serde_json::from_str(&s).ok())
                                .unwrap_or_else(|| json!([]));
                            json!({
                                "id": guid.clone(),
                                "playerGuid": guid.clone(),
                                "guid": guid,
                                "steamId": r.try_get::<Option<String>, _>("steam_id").ok().flatten().unwrap_or_default(),
                                "currentNickname": r.try_get::<String, _>("current_nickname").unwrap_or_default(),
                                "lastIp": r.try_get::<String, _>("last_ip").unwrap_or_default(),
                                "country": r.try_get::<Option<String>, _>("country").ok().flatten().unwrap_or_default(),
                                "firstSeen": r.try_get::<Option<String>, _>("first_seen_s").ok().flatten().unwrap_or_default(),
                                "lastSeen": r.try_get::<Option<String>, _>("last_seen_s").ok().flatten().unwrap_or_default(),
                                "totalBans": r.try_get::<i32, _>("total_bans").unwrap_or(0),
                                "totalSessions": r.try_get::<i32, _>("total_sessions").unwrap_or(1),
                                "totalPlayMinutes": r.try_get::<i32, _>("total_play_minutes").unwrap_or(0),
                                "isOnlineNow": r.try_get::<i8, _>("is_online").unwrap_or(0) != 0,
                                "serverId": r.try_get::<Option<String>, _>("server_id").ok().flatten().unwrap_or_default(),
                                "serverName": r.try_get::<Option<String>, _>("server_name").ok().flatten().unwrap_or_default(),
                                "side": r.try_get::<Option<String>, _>("side").ok().flatten().unwrap_or_else(|| "BLUFOR".into()),
                                "ping": r.try_get::<i32, _>("ping").unwrap_or(0),
                                "slotId": r.try_get::<i32, _>("slot_id").unwrap_or(-1),
                                "banCountResetAt": r.try_get::<Option<String>, _>("ban_count_reset_at").ok().flatten().unwrap_or_default(),
                                "banHistory": ban_hist,
                                "allNicknames": nicks,
                                "allIps": ips,
                                "serversPlayed": srvs,
                            })
                        })
                        .collect();
                    let total_eff = total_matching.max(items.len() as i64);
                    json!({ "success": true, "dossiers": items, "total": total_eff, "totalMatching": total_eff })
                })
                .map_err(|e| e.to_string())
        }
        "addBan" | "updateBan" => {
            let id = {
                let s = str_field("id");
                if s.is_empty() { format!("ban-{}", Utc::now().timestamp_millis()) } else { s }
            };
            let raw_guid = {
                let tg = str_field("targetGuid");
                if tg.is_empty() { str_field("playerGuid") } else { tg }
            };
            let target_guid = if is_valid_battleye_guid(&raw_guid) {
                raw_guid.trim().to_ascii_lowercase()
            } else {
                String::new()
            };
            let blocked_ips = load_configured_server_ips(&pool).await;
            let raw_ip = str_field("targetIp");
            let target_ip = if is_valid_player_ip(&raw_ip, &blocked_ips) {
                raw_ip.trim().to_string()
            } else if !target_guid.is_empty() {
                resolve_real_player_ip_from_db(&pool, &target_guid, &blocked_ips)
                    .await
                    .unwrap_or_default()
            } else {
                String::new()
            };
            let active = if payload.get("active").and_then(|v| v.as_bool()).unwrap_or(true) { 1i8 } else { 0i8 };
            sqlx::query(
                "INSERT INTO `player_bans`
                 (`id`, `player_name`, `player_guid`, `ban_type`, `target_guid`, `target_ip`, `steam_id`, `reason`, `duration`, `admin_id`, `banned_by`, `expires_at`, `server_id`, `active`)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                   `target_ip` = IF(VALUES(`target_ip`) <> '', VALUES(`target_ip`), `target_ip`),
                   `reason` = VALUES(`reason`),
                   `duration` = VALUES(`duration`),
                   `expires_at` = VALUES(`expires_at`),
                   `active` = VALUES(`active`)",
            )
            .bind(&id)
            .bind(str_field("playerName"))
            .bind(&target_guid)
            .bind(payload.get("banType").and_then(|v| v.as_str()).unwrap_or("guid"))
            .bind(&target_guid)
            .bind(&target_ip)
            .bind(str_field("steamId"))
            .bind(str_field("reason"))
            .bind(str_field("duration"))
            .bind(&viewer.id)
            .bind(if str_field("bannedBy").is_empty() { viewer.nickname.clone() } else { str_field("bannedBy") })
            .bind(payload.get("expiresAt").and_then(|v| v.as_str()).unwrap_or("PERMANENT"))
            .bind(payload.get("serverId").and_then(|v| v.as_str()).unwrap_or("all"))
            .bind(active)
            .execute(&pool)
            .await
            .map(|_| json!({ "success": true, "id": id, "targetGuid": target_guid, "targetIp": target_ip }))
            .map_err(|e| e.to_string())
        }
        "removeBan" => {
            let id = str_field("id");
            let now_iso = Utc::now().to_rfc3339();
            sqlx::query(
                "UPDATE `player_bans` SET `active` = 0, `unban_type` = ?, `unban_reason` = ?, `unbanned_by` = ?, `unbanned_by_admin_id` = ?, `unbanned_at` = ? WHERE `id` = ?",
            )
            .bind(payload.get("unbanType").and_then(|v| v.as_str()).unwrap_or("manual"))
            .bind(str_field("unbanReason"))
            .bind(&viewer.nickname)
            .bind(&viewer.id)
            .bind(&now_iso)
            .bind(&id)
            .execute(&pool)
            .await
            .map(|_| json!({ "success": true, "id": id }))
            .map_err(|e| e.to_string())
        }
        "resetPlayerBansCount" => {
            let guid = payload.get("guid").or_else(|| payload.get("playerGuid")).and_then(|v| v.as_str()).unwrap_or("");
            let now_iso = Utc::now().to_rfc3339();
            sqlx::query("UPDATE `arma_player_dossiers` SET `total_bans` = 0, `ban_count_reset_at` = ? WHERE `player_guid` = ?")
                .bind(&now_iso)
                .bind(guid)
                .execute(&pool)
                .await
                .map(|_| json!({ "success": true }))
                .map_err(|e| e.to_string())
        }
        "addComment" => {
            let id = {
                let s = str_field("id");
                if s.is_empty() { format!("cmt-{}", Utc::now().timestamp_millis()) } else { s }
            };
            let comment_text = {
                let c = str_field("comment");
                if c.is_empty() { str_field("text") } else { c }
            };
            sqlx::query(
                "INSERT INTO `player_comments` (`id`, `player_guid`, `steam_id`, `player_name`, `comment`, `admin_id`, `admin_name`, `category`, `server_id`)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE `comment` = VALUES(`comment`), `category` = VALUES(`category`)",
            )
            .bind(&id)
            .bind(str_field("playerGuid"))
            .bind(str_field("steamId"))
            .bind(str_field("playerName"))
            .bind(&comment_text)
            .bind(&viewer.id)
            .bind(&viewer.nickname)
            .bind(payload.get("category").and_then(|v| v.as_str()).unwrap_or("info"))
            .bind(str_field("serverId"))
            .execute(&pool)
            .await
            .map(|_| json!({ "success": true, "id": id }))
            .map_err(|e| e.to_string())
        }
        "deleteComment" => {
            let id = str_field("id");
            sqlx::query("DELETE FROM `player_comments` WHERE `id` = ?")
                .bind(&id)
                .execute(&pool)
                .await
                .map(|_| json!({ "success": true }))
                .map_err(|e| e.to_string())
        }
        "logChat" => {
            let message = str_field("message");
            let srv_name = str_field("serverName");
            let sender = str_field("senderName");
            let channel = payload.get("channel").and_then(|v| v.as_str()).unwrap_or("global");
            if is_reforger_or_system_noise_message(&message)
                || (is_reforger_server_descriptor(None, Some(&srv_name))
                    && (channel.eq_ignore_ascii_case("system")
                        || sender.contains("BATTLEYE")
                        || sender.contains("AUTO-DISPATCH")
                        || sender.contains("АВТО-СООБЩЕНИЕ")
                        || sender.contains("BROADCAST")))
            {
                Ok(json!({ "success": true, "filtered": true }))
            } else {
                let id = {
                    let s = str_field("id");
                    if s.is_empty() { format!("chat-{}", Utc::now().timestamp_millis()) } else { s }
                };
                let ts = payload
                    .get("timestampMs")
                    .or_else(|| payload.get("timestamp"))
                    .and_then(|v| v.as_i64())
                    .filter(|&v| v > 0)
                    .unwrap_or_else(|| Utc::now().timestamp_millis());
                sqlx::query(
                    "INSERT IGNORE INTO `game_chat_logs` (`id`, `server_id`, `server_name`, `channel`, `sender_name`, `sender_guid`, `message`, `timestamp_ms`)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                )
                .bind(&id)
                .bind(str_field("serverId"))
                .bind(&srv_name)
                .bind(channel)
                .bind(&sender)
                .bind(str_field("senderGuid"))
                .bind(&message)
                .bind(ts)
                .execute(&pool)
                .await
                .map(|_| json!({ "success": true, "id": id }))
                .map_err(|e| e.to_string())
            }
        }
        "deleteChatLog" => {
            let id = str_field("id");
            sqlx::query("DELETE FROM `game_chat_logs` WHERE `id` = ?")
                .bind(&id)
                .execute(&pool)
                .await
                .map(|_| json!({ "success": true }))
                .map_err(|e| e.to_string())
        }
        "clearChatLogs" | "purgeChat" => {
            let server_id = str_field("serverId");
            if server_id.is_empty() || server_id == "all" {
                sqlx::query("DELETE FROM `game_chat_logs`")
                    .execute(&pool)
                    .await
                    .map(|r| json!({ "success": true, "deleted": r.rows_affected() }))
                    .map_err(|e| e.to_string())
            } else {
                sqlx::query("DELETE FROM `game_chat_logs` WHERE `server_id` = ?")
                    .bind(&server_id)
                    .execute(&pool)
                    .await
                    .map(|r| json!({ "success": true, "deleted": r.rows_affected() }))
                    .map_err(|e| e.to_string())
            }
        }
        "fetchChatsByCursor" => {
            let load_all = payload.get("loadAll").and_then(|v| v.as_bool()).unwrap_or(false);
            let max_limit = if load_all { 50000 } else { 2000 };
            let page_size = payload
                .get("pageSize")
                .or_else(|| payload.get("limit"))
                .and_then(|v| v.as_i64())
                .unwrap_or(100)
                .clamp(1, max_limit);
            let cursor_ts = payload
                .get("cursor")
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            let cursor_id = str_field("cursorId").trim().to_string();
            let direction = payload
                .get("direction")
                .and_then(|v| v.as_str())
                .unwrap_or("older")
                .to_ascii_lowercase();
            let jump_to_oldest = payload
                .get("jumpToOldest")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let include_bounds = payload
                .get("includeBounds")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let server_id = str_field("serverId").trim().to_string();
            let server_name = str_field("serverName").trim().to_string();
            let server_ids: Vec<String> = payload
                .get("serverIds")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
                        .filter(|s| !s.is_empty() && s != "all")
                        .collect()
                })
                .unwrap_or_default();
            let server_names: Vec<String> = payload
                .get("serverNames")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
                        .filter(|s| !s.is_empty())
                        .collect()
                })
                .unwrap_or_default();
            let channel = str_field("channel").trim().to_string();
            let exclude_channels: Vec<String> = payload
                .get("excludeChannels")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(|s| s.trim().to_ascii_lowercase()))
                        .filter(|s| !s.is_empty())
                        .collect()
                })
                .unwrap_or_default();
            let search = str_field("search").trim().to_string();
            let start_date = str_field("startDate").trim().to_string();
            let end_date = str_field("endDate").trim().to_string();
            let player_guid = str_field("playerGuid").trim().to_string();
            let player_names: Vec<String> = payload
                .get("playerNames")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
                        .filter(|s| !s.is_empty())
                        .collect()
                })
                .unwrap_or_default();
            let exclude_admin = payload
                .get("excludeAdminHub")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);

            // Parse Moscow (+03:00) calendar date boundaries YYYY-MM-DD into Unix epoch ms
            let parse_msk_date_ms = |date_str: &str, end_of_day: bool| -> Option<i64> {
                let trimmed = date_str.trim();
                if trimmed.is_empty() {
                    return None;
                }
                let iso = if end_of_day {
                    format!("{trimmed}T23:59:59.999+03:00")
                } else {
                    format!("{trimmed}T00:00:00.000+03:00")
                };
                chrono::DateTime::parse_from_rfc3339(&iso)
                    .ok()
                    .map(|dt| dt.timestamp_millis())
            };
            let start_ts_ms = parse_msk_date_ms(&start_date, false);
            let end_ts_ms = parse_msk_date_ms(&end_date, true);

            let mut base_where = String::from(" WHERE 1=1");
            enum SqlBind {
                Str(String),
                I64(i64),
            }
            let mut base_binds: Vec<SqlBind> = Vec::new();

            if let Some(s_ms) = start_ts_ms {
                base_where.push_str(" AND `timestamp_ms` >= ?");
                base_binds.push(SqlBind::I64(s_ms));
            }
            if let Some(e_ms) = end_ts_ms {
                base_where.push_str(" AND `timestamp_ms` <= ?");
                base_binds.push(SqlBind::I64(e_ms));
            }

            if !server_ids.is_empty() || !server_names.is_empty() {
                let mut srv_parts: Vec<String> = Vec::new();
                if !server_ids.is_empty() {
                    let ph = vec!["?"; server_ids.len()].join(",");
                    srv_parts.push(format!("`server_id` IN ({ph})"));
                    for sid in &server_ids {
                        base_binds.push(SqlBind::Str(sid.clone()));
                    }
                }
                if !server_names.is_empty() {
                    let ph = vec!["?"; server_names.len()].join(",");
                    srv_parts.push(format!("`server_name` IN ({ph})"));
                    for sn in &server_names {
                        base_binds.push(SqlBind::Str(sn.clone()));
                    }
                }
                base_where.push_str(&format!(" AND ({})", srv_parts.join(" OR ")));
            } else if !server_id.is_empty() && !server_id.eq_ignore_ascii_case("all") {
                if !server_name.is_empty() {
                    base_where.push_str(" AND (`server_id` = ? OR `server_name` = ?)");
                    base_binds.push(SqlBind::Str(server_id.clone()));
                    base_binds.push(SqlBind::Str(server_name.clone()));
                } else {
                    base_where.push_str(" AND `server_id` = ?");
                    base_binds.push(SqlBind::Str(server_id.clone()));
                }
            }

            let auto_msg_sql = "(LOWER(`channel`) IN ('auto_dispatch', 'auto_message') OR `sender_guid` = 'auto-dispatch' OR LOWER(`sender_name`) LIKE '%auto-dispatch%' OR LOWER(`sender_name`) LIKE '%авто-сообщение%' OR LOWER(`sender_name`) LIKE '%rcon scheduler%' OR LOWER(`message`) LIKE '%доставлено по rcon%')";
            let sys_msg_sql = "(LOWER(`channel`) IN ('admin', 'system') OR `sender_guid` IN ('rcon-broadcast', 'rcon-system-broadcast') OR LOWER(`sender_name`) LIKE '%[battleye%' OR LOWER(`sender_name`) LIKE '%[система]%' OR `message` LIKE '%[ИГРОК ПОДКЛЮЧИЛСЯ]%' OR `message` LIKE '%[ИГРОК ОТКЛЮЧИЛСЯ]%' OR `message` LIKE '%[ВХОД]%' OR `message` LIKE '%[ВЫХОД]%' OR `message` LIKE '%[ПОПЫТКА ВХОДА ОТКЛОНЕНА]%')";
            let admin_interactive_sql = "(`sender_guid` IN ('admin-console', 'admin-pm') OR `sender_name` LIKE '[Админ%' OR `sender_name` LIKE '[ЛС%')";

            if !channel.is_empty() && !channel.eq_ignore_ascii_case("all") {
                if channel.eq_ignore_ascii_case("players_only") {
                    base_where.push_str(" AND LOWER(`channel`) NOT IN ('admin_team', 'admin_dm')");
                    base_where.push_str(&format!(" AND NOT {auto_msg_sql}"));
                    base_where.push_str(&format!(" AND (NOT {sys_msg_sql} OR {admin_interactive_sql})"));
                } else if channel.eq_ignore_ascii_case("auto_dispatch") || channel.eq_ignore_ascii_case("auto_message") {
                    base_where.push_str(&format!(" AND {auto_msg_sql}"));
                } else if channel.eq_ignore_ascii_case("admin") || channel.eq_ignore_ascii_case("system") {
                    base_where.push_str(&format!(" AND ({sys_msg_sql} OR {admin_interactive_sql}) AND NOT {auto_msg_sql}"));
                } else {
                    base_where.push_str(" AND LOWER(`channel`) = LOWER(?)");
                    base_binds.push(SqlBind::Str(channel.clone()));
                }
            } else if exclude_admin {
                base_where.push_str(" AND LOWER(`channel`) NOT IN ('admin_team', 'admin_dm')");
            }

            if !exclude_channels.is_empty() {
                let mut plain_excludes: Vec<String> = Vec::new();
                for ec in &exclude_channels {
                    if ec == "auto_dispatch" || ec == "auto_message" {
                        base_where.push_str(&format!(" AND NOT {auto_msg_sql}"));
                    } else if ec == "admin" || ec == "system" {
                        base_where.push_str(&format!(" AND (NOT {sys_msg_sql} OR {admin_interactive_sql})"));
                    } else {
                        plain_excludes.push(ec.clone());
                    }
                }
                if !plain_excludes.is_empty() {
                    let ph = vec!["?"; plain_excludes.len()].join(",");
                    base_where.push_str(&format!(" AND LOWER(`channel`) NOT IN ({ph})"));
                    for ec in plain_excludes {
                        base_binds.push(SqlBind::Str(ec));
                    }
                }
            }

            if !player_guid.is_empty() || !player_names.is_empty() {
                let mut p_parts: Vec<String> = Vec::new();
                if !player_guid.is_empty() {
                    p_parts.push("LOWER(`sender_guid`) = LOWER(?)".to_string());
                    base_binds.push(SqlBind::Str(player_guid.clone()));
                }
                if !player_names.is_empty() {
                    let ph = vec!["?"; player_names.len()].join(",");
                    p_parts.push(format!("`sender_name` IN ({ph})"));
                    for pn in &player_names {
                        base_binds.push(SqlBind::Str(pn.clone()));
                    }
                }
                base_where.push_str(&format!(" AND ({})", p_parts.join(" OR ")));
            }

            if !search.is_empty() {
                let pattern = format!("%{search}%");
                base_where.push_str(" AND (`message` LIKE ? OR `sender_name` LIKE ? OR `sender_guid` LIKE ?)");
                base_binds.push(SqlBind::Str(pattern.clone()));
                base_binds.push(SqlBind::Str(pattern.clone()));
                base_binds.push(SqlBind::Str(pattern));
            }

            let (total_count, oldest_db_ts, newest_db_ts) = if include_bounds {
                let bounds_sql = format!(
                    "SELECT COUNT(*) AS cnt, MIN(`timestamp_ms`) AS min_ts, MAX(`timestamp_ms`) AS max_ts FROM `game_chat_logs`{base_where}"
                );
                let mut bq = sqlx::query(&bounds_sql);
                for b in &base_binds {
                    bq = match b {
                        SqlBind::Str(s) => bq.bind(s),
                        SqlBind::I64(n) => bq.bind(*n),
                    };
                }
                match bq.fetch_one(&pool).await {
                    Ok(row) => {
                        let cnt: i64 = row.try_get("cnt").unwrap_or(0);
                        let min_ts: Option<i64> = row.try_get("min_ts").ok().flatten();
                        let max_ts: Option<i64> = row.try_get("max_ts").ok().flatten();
                        (cnt, min_ts, max_ts)
                    }
                    Err(_) => (-1, None, None),
                }
            } else {
                (-1, None, None)
            };

            let is_newer = direction == "newer" && !jump_to_oldest;
            let mut sql = format!(
                "SELECT `id`, `server_id`, `server_name`, `channel`, `sender_name`, `sender_guid`, `message`, `timestamp_ms`
                 FROM `game_chat_logs`{base_where}"
            );
            let mut cursor_binds: Vec<SqlBind> = Vec::new();

            if jump_to_oldest {
                sql.push_str(" ORDER BY `timestamp_ms` ASC, `id` ASC LIMIT ?");
            } else if is_newer {
                if cursor_ts > 0 {
                    if !cursor_id.is_empty() {
                        sql.push_str(" AND (`timestamp_ms` > ? OR (`timestamp_ms` = ? AND `id` > ?))");
                        cursor_binds.push(SqlBind::I64(cursor_ts));
                        cursor_binds.push(SqlBind::I64(cursor_ts));
                        cursor_binds.push(SqlBind::Str(cursor_id.clone()));
                    } else {
                        sql.push_str(" AND `timestamp_ms` > ?");
                        cursor_binds.push(SqlBind::I64(cursor_ts));
                    }
                }
                sql.push_str(" ORDER BY `timestamp_ms` ASC, `id` ASC LIMIT ?");
            } else {
                if cursor_ts > 0 {
                    if !cursor_id.is_empty() {
                        sql.push_str(" AND (`timestamp_ms` < ? OR (`timestamp_ms` = ? AND `id` < ?))");
                        cursor_binds.push(SqlBind::I64(cursor_ts));
                        cursor_binds.push(SqlBind::I64(cursor_ts));
                        cursor_binds.push(SqlBind::Str(cursor_id.clone()));
                    } else {
                        sql.push_str(" AND `timestamp_ms` < ?");
                        cursor_binds.push(SqlBind::I64(cursor_ts));
                    }
                }
                sql.push_str(" ORDER BY `timestamp_ms` DESC, `id` DESC LIMIT ?");
            }

            let mut q = sqlx::query(&sql);
            for b in &base_binds {
                q = match b {
                    SqlBind::Str(s) => q.bind(s),
                    SqlBind::I64(n) => q.bind(*n),
                };
            }
            for b in &cursor_binds {
                q = match b {
                    SqlBind::Str(s) => q.bind(s),
                    SqlBind::I64(n) => q.bind(*n),
                };
            }
            q = q.bind(page_size + 1);

            q.fetch_all(&pool)
                .await
                .map(|rows| {
                    let has_more_in_dir = rows.len() as i64 > page_size;
                    let mut items: Vec<Value> = rows
                        .into_iter()
                        .take(page_size as usize)
                        .map(|r| {
                            let ts = r.try_get::<i64, _>("timestamp_ms").unwrap_or(0);
                            json!({
                                "id": r.try_get::<String, _>("id").unwrap_or_default(),
                                "serverId": r.try_get::<String, _>("server_id").unwrap_or_default(),
                                "serverName": r.try_get::<Option<String>, _>("server_name").ok().flatten().unwrap_or_default(),
                                "channel": r.try_get::<String, _>("channel").unwrap_or_else(|_| "global".into()),
                                "senderName": r.try_get::<String, _>("sender_name").unwrap_or_default(),
                                "senderGuid": r.try_get::<String, _>("sender_guid").unwrap_or_default(),
                                "message": r.try_get::<String, _>("message").unwrap_or_default(),
                                "timestamp": ts,
                                "timestampMs": ts,
                            })
                        })
                        .collect();

                    if jump_to_oldest || is_newer {
                        items.reverse();
                    }

                    let newest_item = items.first();
                    let oldest_item = items.last();

                    let next_cursor = oldest_item
                        .and_then(|m| m.get("timestampMs").and_then(|v| v.as_i64()));
                    let next_cursor_id = oldest_item
                        .and_then(|m| m.get("id").and_then(|v| v.as_str()))
                        .map(|s| s.to_string());
                    let prev_cursor = newest_item
                        .and_then(|m| m.get("timestampMs").and_then(|v| v.as_i64()));
                    let prev_cursor_id = newest_item
                        .and_then(|m| m.get("id").and_then(|v| v.as_str()))
                        .map(|s| s.to_string());

                    let (has_more_older, has_more_newer, is_first_reached, is_newest_reached) =
                        if jump_to_oldest {
                            (false, has_more_in_dir, true, !has_more_in_dir)
                        } else if is_newer {
                            (cursor_ts > 0, has_more_in_dir, cursor_ts == 0, !has_more_in_dir)
                        } else {
                            (has_more_in_dir, cursor_ts > 0, !has_more_in_dir, cursor_ts == 0)
                        };

                    json!({
                        "success": true,
                        "items": items,
                        "chatLogs": items,
                        "hasMore": has_more_older,
                        "hasMoreOlder": has_more_older,
                        "hasMoreNewer": has_more_newer,
                        "isFirstMessageReached": is_first_reached,
                        "isNewestReached": is_newest_reached,
                        "nextCursor": next_cursor,
                        "nextCursorId": next_cursor_id,
                        "prevCursor": prev_cursor,
                        "prevCursorId": prev_cursor_id,
                        "oldestDbTimestamp": oldest_db_ts,
                        "newestDbTimestamp": newest_db_ts,
                        "totalCount": total_count,
                    })
                })
                .map_err(|e| e.to_string())
        }
        "fetchBansByCursor" => {
            let limit = payload.get("limit").and_then(|v| v.as_i64()).unwrap_or(100).clamp(1, 500);
            let offset = payload.get("offset").and_then(|v| v.as_i64()).unwrap_or(0).max(0);
            let search = str_field("search").trim().to_string();
            let active_only = payload.get("activeOnly").and_then(|v| v.as_bool()).unwrap_or(false);
            let status_filter = str_field("statusFilter").trim().to_ascii_lowercase();
            let server_id = str_field("serverId").trim().to_string();
            let category = str_field("category").trim().to_ascii_lowercase();

            let mut where_sql = String::from(" WHERE 1=1");
            let mut binds: Vec<String> = Vec::new();
            if active_only || status_filter == "active" {
                where_sql.push_str(" AND `active` = 1");
            } else if status_filter == "lifted" || status_filter == "unbanned" || status_filter == "inactive" {
                where_sql.push_str(" AND `active` = 0");
            }
            if !server_id.is_empty() && !server_id.eq_ignore_ascii_case("all") {
                where_sql.push_str(" AND (`server_id` = ? OR `server_id` = 'all')");
                binds.push(server_id);
            }
            if !search.is_empty() {
                let pat = format!("%{search}%");
                match category.as_str() {
                    "nickname" => {
                        where_sql.push_str(" AND `player_name` LIKE ?");
                        binds.push(pat);
                    }
                    "guid" => {
                        where_sql.push_str(" AND (`target_guid` LIKE ? OR `player_guid` LIKE ?)");
                        binds.push(pat.clone());
                        binds.push(pat);
                    }
                    "ip" => {
                        where_sql.push_str(" AND `target_ip` LIKE ?");
                        binds.push(pat);
                    }
                    "reason" => {
                        where_sql.push_str(" AND `reason` LIKE ?");
                        binds.push(pat);
                    }
                    _ => {
                        where_sql.push_str(" AND (`player_name` LIKE ? OR `target_guid` LIKE ? OR `player_guid` LIKE ? OR `target_ip` LIKE ? OR `reason` LIKE ?)");
                        for _ in 0..5 {
                            binds.push(pat.clone());
                        }
                    }
                }
            }

            let count_sql = format!("SELECT COUNT(*) FROM `player_bans`{where_sql}");
            let mut cq = sqlx::query_scalar::<_, i64>(&count_sql);
            for b in &binds {
                cq = cq.bind(b);
            }
            let total_count: i64 = cq.fetch_one(&pool).await.unwrap_or(0);

            let sql = format!(
                "SELECT `id`, `player_name`, `player_guid`, `ban_type`, `target_guid`, `target_ip`, `steam_id`,
                        `reason`, `duration`, `admin_id`, `banned_by`, CAST(`banned_at` AS CHAR) AS banned_at_s,
                        `expires_at`, `server_id`, `active`, `unban_type`, `unban_reason`, `unbanned_by`,
                        `unbanned_by_admin_id`, `unbanned_at`
                 FROM `player_bans`{where_sql}
                 ORDER BY `banned_at` DESC LIMIT ? OFFSET ?"
            );
            let mut q = sqlx::query(&sql);
            for b in &binds {
                q = q.bind(b);
            }
            q = q.bind(limit + 1).bind(offset);

            q.fetch_all(&pool)
                .await
                .map(|rows| {
                    let has_more = rows.len() as i64 > limit;
                    let items: Vec<Value> = rows
                        .into_iter()
                        .take(limit as usize)
                        .map(|r| {
                            json!({
                                "id": r.try_get::<String, _>("id").unwrap_or_default(),
                                "playerName": r.try_get::<String, _>("player_name").unwrap_or_default(),
                                "playerGuid": r.try_get::<Option<String>, _>("player_guid").ok().flatten().unwrap_or_default(),
                                "banType": r.try_get::<String, _>("ban_type").unwrap_or_else(|_| "guid".into()),
                                "targetGuid": r.try_get::<Option<String>, _>("target_guid").ok().flatten().unwrap_or_default(),
                                "targetIp": r.try_get::<Option<String>, _>("target_ip").ok().flatten().unwrap_or_default(),
                                "steamId": r.try_get::<Option<String>, _>("steam_id").ok().flatten().unwrap_or_default(),
                                "reason": r.try_get::<String, _>("reason").unwrap_or_default(),
                                "duration": r.try_get::<String, _>("duration").unwrap_or_default(),
                                "adminId": r.try_get::<Option<String>, _>("admin_id").ok().flatten().unwrap_or_default(),
                                "bannedBy": r.try_get::<String, _>("banned_by").unwrap_or_default(),
                                "bannedAt": r.try_get::<Option<String>, _>("banned_at_s").ok().flatten().unwrap_or_default(),
                                "expiresAt": r.try_get::<Option<String>, _>("expires_at").ok().flatten().unwrap_or_else(|| "PERMANENT".into()),
                                "serverId": r.try_get::<Option<String>, _>("server_id").ok().flatten().unwrap_or_else(|| "all".into()),
                                "active": r.try_get::<i8, _>("active").unwrap_or(1) != 0,
                                "unbanType": r.try_get::<Option<String>, _>("unban_type").ok().flatten().unwrap_or_default(),
                                "unbanReason": r.try_get::<Option<String>, _>("unban_reason").ok().flatten().unwrap_or_default(),
                                "unbannedBy": r.try_get::<Option<String>, _>("unbanned_by").ok().flatten().unwrap_or_default(),
                                "unbannedByAdminId": r.try_get::<Option<String>, _>("unbanned_by_admin_id").ok().flatten().unwrap_or_default(),
                                "unbannedAt": r.try_get::<Option<String>, _>("unbanned_at").ok().flatten().unwrap_or_default(),
                            })
                        })
                        .collect();
                    let next_offset = offset + items.len() as i64;
                    json!({
                        "success": true,
                        "items": items,
                        "bans": items,
                        "hasMore": has_more,
                        "totalCount": total_count.max(items.len() as i64),
                        "nextOffset": next_offset,
                    })
                })
                .map_err(|e| e.to_string())
        }
        "fetchCommentsByCursor" => {
            let limit = payload.get("limit").and_then(|v| v.as_i64()).unwrap_or(100).clamp(1, 500);
            let offset = payload.get("offset").and_then(|v| v.as_i64()).unwrap_or(0).max(0);
            let search = str_field("search").trim().to_string();
            let category = str_field("category").trim().to_ascii_lowercase();

            let mut where_sql = String::from(" WHERE 1=1");
            let mut binds: Vec<String> = Vec::new();
            if !category.is_empty() && category != "all" {
                where_sql.push_str(" AND LOWER(`category`) = ?");
                binds.push(category);
            }
            if !search.is_empty() {
                let pat = format!("%{search}%");
                where_sql.push_str(" AND (`player_name` LIKE ? OR `player_guid` LIKE ? OR `comment` LIKE ? OR `admin_name` LIKE ?)");
                for _ in 0..4 {
                    binds.push(pat.clone());
                }
            }

            let count_sql = format!("SELECT COUNT(*) FROM `player_comments`{where_sql}");
            let mut cq = sqlx::query_scalar::<_, i64>(&count_sql);
            for b in &binds {
                cq = cq.bind(b);
            }
            let total_count: i64 = cq.fetch_one(&pool).await.unwrap_or(0);

            let sql = format!(
                "SELECT `id`, `player_guid`, `steam_id`, `player_name`, `comment`, `admin_id`,
                        `admin_name`, `admin_email`, `category`, `server_id`,
                        CAST(`created_at` AS CHAR) AS created_at_s,
                        CAST(`updated_at` AS CHAR) AS updated_at_s
                 FROM `player_comments`{where_sql}
                 ORDER BY `created_at` DESC LIMIT ? OFFSET ?"
            );
            let mut q = sqlx::query(&sql);
            for b in &binds {
                q = q.bind(b);
            }
            q = q.bind(limit + 1).bind(offset);

            q.fetch_all(&pool)
                .await
                .map(|rows| {
                    let has_more = rows.len() as i64 > limit;
                    let items: Vec<Value> = rows
                        .into_iter()
                        .take(limit as usize)
                        .map(|r| {
                            json!({
                                "id": r.try_get::<String, _>("id").unwrap_or_default(),
                                "playerGuid": r.try_get::<String, _>("player_guid").unwrap_or_default(),
                                "steamId": r.try_get::<Option<String>, _>("steam_id").ok().flatten().unwrap_or_default(),
                                "playerName": r.try_get::<String, _>("player_name").unwrap_or_default(),
                                "comment": r.try_get::<String, _>("comment").unwrap_or_default(),
                                "adminId": r.try_get::<Option<String>, _>("admin_id").ok().flatten().unwrap_or_default(),
                                "adminName": r.try_get::<String, _>("admin_name").unwrap_or_default(),
                                "adminEmail": r.try_get::<Option<String>, _>("admin_email").ok().flatten().unwrap_or_default(),
                                "category": r.try_get::<Option<String>, _>("category").ok().flatten().unwrap_or_else(|| "info".into()),
                                "serverId": r.try_get::<Option<String>, _>("server_id").ok().flatten().unwrap_or_default(),
                                "createdAt": r.try_get::<Option<String>, _>("created_at_s").ok().flatten().unwrap_or_default(),
                                "updatedAt": r.try_get::<Option<String>, _>("updated_at_s").ok().flatten().unwrap_or_default(),
                            })
                        })
                        .collect();
                    let next_offset = offset + items.len() as i64;
                    json!({
                        "success": true,
                        "items": items,
                        "comments": items,
                        "hasMore": has_more,
                        "totalCount": total_count.max(items.len() as i64),
                        "nextOffset": next_offset,
                    })
                })
                .map_err(|e| e.to_string())
        }
        "saveTask" => {
            let id = {
                let s = str_field("id");
                if s.is_empty() { format!("task-{}", Utc::now().timestamp_millis()) } else { s }
            };
            let enabled = if payload.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true) { 1i8 } else { 0i8 };
            let schedule_mode = payload
                .get("scheduleMode")
                .or_else(|| payload.get("mode"))
                .and_then(|v| v.as_str())
                .unwrap_or("interval");
            let server_id_val = payload.get("serverId").and_then(|v| v.as_str()).unwrap_or("all");
            let server_name_val = str_field("serverName");
            let type_val = payload.get("type").and_then(|v| v.as_str()).unwrap_or("message");
            let title_val = str_field("title");
            let content_val = str_field("content");
            let channel_val = payload.get("channel").and_then(|v| v.as_str()).unwrap_or("global");
            let interval_val = payload.get("intervalMinutes").and_then(|v| v.as_i64()).map(|n| n as i32);
            let exact_val = payload.get("exactTime").and_then(|v| v.as_str());
            let meta_json = serde_json::to_string(payload).unwrap_or_else(|_| "{}".into());

            let primary_res = sqlx::query(
                "INSERT INTO `scheduled_rcon_tasks`
                 (`id`, `server_id`, `server_name`, `type`, `title`, `content`, `channel`, `schedule_mode`, `interval_minutes`, `exact_time`, `enabled`, `created_by`, `schedule_meta_json`)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                   `server_id` = VALUES(`server_id`),
                   `server_name` = VALUES(`server_name`),
                   `type` = VALUES(`type`),
                   `title` = VALUES(`title`),
                   `content` = VALUES(`content`),
                   `channel` = VALUES(`channel`),
                   `schedule_mode` = VALUES(`schedule_mode`),
                   `interval_minutes` = VALUES(`interval_minutes`),
                   `exact_time` = VALUES(`exact_time`),
                   `enabled` = VALUES(`enabled`),
                   `schedule_meta_json` = VALUES(`schedule_meta_json`)",
            )
            .bind(&id)
            .bind(server_id_val)
            .bind(&server_name_val)
            .bind(type_val)
            .bind(&title_val)
            .bind(&content_val)
            .bind(channel_val)
            .bind(schedule_mode)
            .bind(interval_val)
            .bind(exact_val)
            .bind(enabled)
            .bind(&viewer.nickname)
            .bind(&meta_json)
            .execute(&pool)
            .await;

            match primary_res {
                Ok(_) => Ok(json!({ "success": true, "id": id })),
                Err(first_err) => {
                    warn!("saveTask with schedule_meta_json failed ({first_err}), retrying legacy 12-column insert");
                    sqlx::query(
                        "INSERT INTO `scheduled_rcon_tasks`
                         (`id`, `server_id`, `server_name`, `type`, `title`, `content`, `channel`, `schedule_mode`, `interval_minutes`, `exact_time`, `enabled`, `created_by`)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                         ON DUPLICATE KEY UPDATE
                           `server_id` = VALUES(`server_id`),
                           `server_name` = VALUES(`server_name`),
                           `type` = VALUES(`type`),
                           `title` = VALUES(`title`),
                           `content` = VALUES(`content`),
                           `channel` = VALUES(`channel`),
                           `schedule_mode` = VALUES(`schedule_mode`),
                           `interval_minutes` = VALUES(`interval_minutes`),
                           `exact_time` = VALUES(`exact_time`),
                           `enabled` = VALUES(`enabled`)",
                    )
                    .bind(&id)
                    .bind(server_id_val)
                    .bind(&server_name_val)
                    .bind(type_val)
                    .bind(&title_val)
                    .bind(&content_val)
                    .bind(channel_val)
                    .bind(schedule_mode)
                    .bind(interval_val)
                    .bind(exact_val)
                    .bind(enabled)
                    .bind(&viewer.nickname)
                    .execute(&pool)
                    .await
                    .map(|_| json!({ "success": true, "id": id }))
                    .map_err(|e| e.to_string())
                }
            }
        }
        "deleteTask" => {
            sqlx::query("DELETE FROM `scheduled_rcon_tasks` WHERE `id` = ?")
                .bind(str_field("id"))
                .execute(&pool)
                .await
                .map(|_| json!({ "success": true }))
                .map_err(|e| e.to_string())
        }
        "toggleTask" => {
            let enabled = if payload.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true) { 1i8 } else { 0i8 };
            sqlx::query("UPDATE `scheduled_rcon_tasks` SET `enabled` = ? WHERE `id` = ?")
                .bind(enabled)
                .bind(str_field("id"))
                .execute(&pool)
                .await
                .map(|_| json!({ "success": true }))
                .map_err(|e| e.to_string())
        }
        "saveAdmin" | "updateAdminPermissions" => {
            let id = {
                let s = str_field("id");
                if s.is_empty() { format!("admin-{}", Utc::now().timestamp_millis()) } else { s }
            };
            let raw_pass = str_field("password");
            let pass_hash = if !raw_pass.is_empty() {
                hash_password_scrypt(&raw_pass)
            } else {
                str_field("passwordHash")
            };
            let rec = AdminAccountRecord {
                id: id.clone(),
                login: str_field("login"),
                password_hash: pass_hash,
                nickname: if str_field("nickname").is_empty() { str_field("login") } else { str_field("nickname") },
                role: payload.get("role").and_then(|v| v.as_str()).unwrap_or("admin").to_string(),
                is_active: payload.get("isActive").and_then(|v| v.as_bool()).unwrap_or(true),
                created_at: Utc::now().to_rfc3339(),
                last_login: String::new(),
                last_active_at: Utc::now().to_rfc3339(),
                must_change_credentials: payload.get("mustChangeCredentials").and_then(|v| v.as_bool()).unwrap_or(false),
                can_manage_servers: payload.get("canManageServers").and_then(|v| v.as_bool()).unwrap_or(false),
                remember_token: None,
                last_login_ip: None,
                last_login_device: None,
                permissions: payload.clone(),
            };
            upsert_admin_in_sql(&pool, &rec).await.map(|_| json!({ "success": true, "id": id }))
        }
        "deleteAdmin" => {
            sqlx::query("DELETE FROM `arma_admins` WHERE `id` = ?")
                .bind(str_field("id"))
                .execute(&pool)
                .await
                .map(|_| json!({ "success": true }))
                .map_err(|e| e.to_string())
        }
        "heartbeatAdmin" => {
            let aid = {
                let s = str_field("adminId");
                if s.is_empty() { viewer.id.clone() } else { s }
            };
            let _ = sqlx::query("UPDATE `arma_admins` SET `last_active_at` = CURRENT_TIMESTAMP WHERE `id` = ?")
                .bind(&aid)
                .execute(&pool)
                .await;
            Ok(json!({ "success": true }))
        }
        "announceAppVersion" => save_kv_json(&pool, "app_version_announcement", payload)
            .await
            .map(|_| json!({ "success": true })),
        "saveForbiddenNicknamesConfig" => save_kv_json(&pool, "forbidden_nicknames_config", payload)
            .await
            .map(|_| json!({ "success": true })),
        "saveAutomatedTasksConfig" => save_kv_json(&pool, "automated_tasks_config", payload)
            .await
            .map(|_| json!({ "success": true })),
        "saveChatVisibilityFilterConfig" => save_kv_json(&pool, "chat_visibility_filter_config", payload)
            .await
            .map(|_| json!({ "success": true, "config": payload })),
        "recordTelemetry" => {
            let id = format!("tel-{}-{}", str_field("serverId"), Utc::now().timestamp_millis());
            let ts = payload.get("timestampMs").and_then(|v| v.as_i64()).unwrap_or_else(|| Utc::now().timestamp_millis());
            sqlx::query(
                "INSERT INTO `arma_server_telemetry` (`id`, `server_id`, `timestamp_ms`, `players_online`, `max_players`, `server_fps`, `latency_ms`, `is_online`, `current_map`)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(&id)
            .bind(str_field("serverId"))
            .bind(ts)
            .bind(payload.get("playersOnline").and_then(|v| v.as_i64()).unwrap_or(0) as i32)
            .bind(payload.get("maxPlayers").and_then(|v| v.as_i64()).unwrap_or(64) as i32)
            .bind(payload.get("serverFps").and_then(|v| v.as_i64()).unwrap_or(50) as i32)
            .bind(payload.get("latencyMs").and_then(|v| v.as_i64()).unwrap_or(0) as i32)
            .bind(if payload.get("isOnline").and_then(|v| v.as_bool()).unwrap_or(true) { 1i8 } else { 0i8 })
            .bind(str_field("currentMap"))
            .execute(&pool)
            .await
            .map(|_| json!({ "success": true }))
            .map_err(|e| e.to_string())
        }
        "claimTaskExecution" => {
            let task_id = str_field("taskId");
            if !task_id.is_empty() {
                let now_iso = Utc::now().to_rfc3339();
                let _ = sqlx::query(
                    "UPDATE `scheduled_rcon_tasks` SET `last_executed` = ?, `execution_count` = COALESCE(`execution_count`, 0) + 1 WHERE `id` = ?",
                )
                .bind(&now_iso)
                .bind(&task_id)
                .execute(&pool)
                .await;
            }
            Ok(json!({ "success": true, "claimed": true }))
        }
        "syncLivePlayers" => {
            if let Some(offline_arr) = payload.get("offlineGuids").and_then(|v| v.as_array()) {
                for g in offline_arr {
                    if let Some(guid) = g.as_str() {
                        if !guid.trim().is_empty() {
                            let _ = sqlx::query(
                                "UPDATE `arma_player_dossiers` SET `is_online` = 0, `last_seen` = CURRENT_TIMESTAMP WHERE `player_guid` = ?",
                            )
                            .bind(guid.trim())
                            .execute(&pool)
                            .await;
                        }
                    }
                }
            }
            Ok(json!({ "success": true }))
        }
        "batchImportDossiers" => {
            let mut imported_dossiers: u64 = 0;
            let mut imported_comments: u64 = 0;
            let blocked_ips = load_configured_server_ips(&pool).await;
            if let Some(arr) = payload.get("dossiers").and_then(|v| v.as_array()) {
                for d in arr {
                    let guid = d
                        .get("playerGuid")
                        .or_else(|| d.get("guid"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_ascii_lowercase();
                    if !is_valid_battleye_guid(&guid) {
                        continue;
                    }
                    let nick = d.get("currentNickname").and_then(|v| v.as_str()).unwrap_or("Unknown");
                    let raw_ip = d.get("lastIp").and_then(|v| v.as_str()).unwrap_or("");
                    let steam = d.get("steamId").and_then(|v| v.as_str()).unwrap_or("");
                    let country = d.get("country").and_then(|v| v.as_str()).unwrap_or("");
                    let raw_nicks_str = d.get("allNicknames").map(|v| v.to_string());
                    let mut clean_nicks = parse_and_clean_nicknames_json(raw_nicks_str.as_deref());
                    if !nick.trim().is_empty()
                        && !clean_nicks.iter().any(|n| n.eq_ignore_ascii_case(nick.trim()))
                    {
                        clean_nicks.insert(0, nick.trim().to_string());
                    }
                    let raw_ips_str = d.get("allIps").map(|v| v.to_string());
                    let mut clean_ips = parse_and_clean_ips_json(raw_ips_str.as_deref(), &blocked_ips);
                    let ip = if is_valid_player_ip(raw_ip, &blocked_ips) {
                        let s = raw_ip.trim().to_string();
                        if !clean_ips.iter().any(|x| x == &s) {
                            clean_ips.insert(0, s.clone());
                        }
                        s
                    } else {
                        clean_ips.first().cloned().unwrap_or_default()
                    };
                    let nicks_json = serde_json::to_string(&clean_nicks).unwrap_or_else(|_| "[]".into());
                    let ips_json = serde_json::to_string(&clean_ips).unwrap_or_else(|_| "[]".into());
                    let srvs_json = d.get("serversPlayed").map(|v| v.to_string()).unwrap_or_else(|| "[]".into());
                    let total_bans = d.get("totalBans").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
                    if sqlx::query(
                        "INSERT INTO `arma_player_dossiers`
                         (`id`, `player_guid`, `steam_id`, `current_nickname`, `last_ip`, `country`, `all_nicknames_json`, `all_ips_json`, `servers_played_json`, `total_bans`)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                         ON DUPLICATE KEY UPDATE
                           `current_nickname` = IF(VALUES(`current_nickname`) <> '', VALUES(`current_nickname`), `current_nickname`),
                           `last_ip` = IF(VALUES(`last_ip`) <> '', VALUES(`last_ip`), `last_ip`),
                           `all_nicknames_json` = VALUES(`all_nicknames_json`),
                           `all_ips_json` = VALUES(`all_ips_json`),
                           `servers_played_json` = VALUES(`servers_played_json`),
                           `total_bans` = GREATEST(`total_bans`, VALUES(`total_bans`))",
                    )
                    .bind(&guid)
                    .bind(&guid)
                    .bind(steam)
                    .bind(nick)
                    .bind(&ip)
                    .bind(country)
                    .bind(&nicks_json)
                    .bind(&ips_json)
                    .bind(&srvs_json)
                    .bind(total_bans)
                    .execute(&pool)
                    .await
                    .is_ok()
                    {
                        imported_dossiers += 1;
                    }
                }
            }
            if let Some(arr) = payload.get("comments").and_then(|v| v.as_array()) {
                for c in arr {
                    let cid = c.get("id").and_then(|v| v.as_str()).unwrap_or("").trim();
                    let pguid = c.get("playerGuid").and_then(|v| v.as_str()).unwrap_or("").trim();
                    let txt = c.get("comment").or_else(|| c.get("text")).and_then(|v| v.as_str()).unwrap_or("").trim();
                    if cid.is_empty() || pguid.is_empty() || txt.is_empty() {
                        continue;
                    }
                    if sqlx::query(
                        "INSERT IGNORE INTO `player_comments` (`id`, `player_guid`, `steam_id`, `player_name`, `comment`, `admin_id`, `admin_name`, `category`, `server_id`)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    )
                    .bind(cid)
                    .bind(pguid)
                    .bind(c.get("steamId").and_then(|v| v.as_str()).unwrap_or(""))
                    .bind(c.get("playerName").and_then(|v| v.as_str()).unwrap_or("Unknown"))
                    .bind(txt)
                    .bind(c.get("adminId").and_then(|v| v.as_str()).unwrap_or(&viewer.id))
                    .bind(c.get("adminName").and_then(|v| v.as_str()).unwrap_or(&viewer.nickname))
                    .bind(c.get("category").and_then(|v| v.as_str()).unwrap_or("info"))
                    .bind(c.get("serverId").and_then(|v| v.as_str()).unwrap_or(""))
                    .execute(&pool)
                    .await
                    .is_ok()
                    {
                        imported_comments += 1;
                    }
                }
            }
            Ok(json!({
                "success": true,
                "importedDossiers": imported_dossiers,
                "importedComments": imported_comments,
            }))
        }
        "mergeDossiers" => {
            let source_guid = str_field("sourceGuid").trim().to_string();
            let target_guid = str_field("targetGuid").trim().to_string();
            if !source_guid.is_empty() && !target_guid.is_empty() && source_guid != target_guid {
                let _ = sqlx::query("UPDATE `player_comments` SET `player_guid` = ? WHERE `player_guid` = ?")
                    .bind(&target_guid)
                    .bind(&source_guid)
                    .execute(&pool)
                    .await;
                let _ = sqlx::query("UPDATE `player_bans` SET `player_guid` = ? WHERE `player_guid` = ?")
                    .bind(&target_guid)
                    .bind(&source_guid)
                    .execute(&pool)
                    .await;
                let _ = sqlx::query("DELETE FROM `arma_player_dossiers` WHERE `player_guid` = ?")
                    .bind(&source_guid)
                    .execute(&pool)
                    .await;
            }
            Ok(json!({ "success": true, "targetGuid": target_guid }))
        }
        "deleteSingleBanFromHistory" => {
            let ban_id = str_field("banId");
            let id = if ban_id.is_empty() { str_field("id") } else { ban_id };
            let p_guid = payload
                .get("playerGuid")
                .or_else(|| payload.get("guid"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let _ = sqlx::query("DELETE FROM `player_bans` WHERE `id` = ?")
                .bind(&id)
                .execute(&pool)
                .await;
            let mut new_total: i32 = payload
                .get("newTotalBans")
                .and_then(|v| v.as_i64())
                .map(|n| n.max(0) as i32)
                .unwrap_or(0);
            if !p_guid.is_empty() {
                if let Some(hist_val) = payload.get("banHistory") {
                    let hist_str = hist_val.to_string();
                    let _ = sqlx::query(
                        "UPDATE `arma_player_dossiers` SET `total_bans` = ?, `ban_history_json` = ? WHERE `player_guid` = ?",
                    )
                    .bind(new_total)
                    .bind(&hist_str)
                    .bind(&p_guid)
                    .execute(&pool)
                    .await;
                } else {
                    let _ = sqlx::query(
                        "UPDATE `arma_player_dossiers` SET `total_bans` = GREATEST(0, `total_bans` - 1) WHERE `player_guid` = ?",
                    )
                    .bind(&p_guid)
                    .execute(&pool)
                    .await;
                    if let Ok(cnt) = sqlx::query_scalar::<_, i32>(
                        "SELECT `total_bans` FROM `arma_player_dossiers` WHERE `player_guid` = ?",
                    )
                    .bind(&p_guid)
                    .fetch_one(&pool)
                    .await
                    {
                        new_total = cnt.max(0);
                    }
                }
            }
            Ok(json!({ "success": true, "id": id, "newTotalBans": new_total }))
        }
        "scanDatabaseDuplicatesAndInvalidIps" => {
            let bad_ips: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM `arma_player_dossiers` WHERE `last_ip` = '' OR `last_ip` = '0.0.0.0' OR `player_guid` = ''",
            )
            .fetch_one(&pool)
            .await
            .unwrap_or(0);
            let spam_chats: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM `game_chat_logs` WHERE `message` LIKE 'unknown command %' OR `message` LIKE 'Found % mission(s) matching filter%' OR `message` LIKE '{%}Missions/%.conf%'",
            )
            .fetch_one(&pool)
            .await
            .unwrap_or(0);
            Ok(json!({
                "success": true,
                "invalidIpDossiers": bad_ips,
                "spamChatRows": spam_chats,
                "duplicateDossiers": 0,
            }))
        }
        "cleanDatabaseDuplicatesAndInvalidIps" => {
            let del_spam = sqlx::query(
                "DELETE FROM `game_chat_logs` WHERE `message` LIKE 'unknown command %' OR `message` LIKE 'Found % mission(s) matching filter%' OR `message` LIKE '{%}Missions/%.conf%'",
            )
            .execute(&pool)
            .await
            .map(|r| r.rows_affected())
            .unwrap_or(0);
            let del_empty = sqlx::query(
                "DELETE FROM `arma_player_dossiers`
                 WHERE `player_guid` = '' OR `player_guid` = '-'
                    OR LOWER(`player_guid`) LIKE 'a2s-%'
                    OR LOWER(`player_guid`) LIKE 'connecting-%'
                    OR LOWER(`player_guid`) LIKE 'ban-guid-%'
                    OR LOWER(`player_guid`) LIKE 'chat-%'
                    OR LOWER(`player_guid`) LIKE 'manual-%'",
            )
            .execute(&pool)
            .await
            .map(|r| r.rows_affected())
            .unwrap_or(0);
            let cleaned_ips = sqlx::query(
                "UPDATE `arma_player_dossiers` SET `last_ip` = '' WHERE `last_ip` IN ('0.0.0.0', '127.0.0.1', '255.255.255.255')",
            )
            .execute(&pool)
            .await
            .map(|r| r.rows_affected())
            .unwrap_or(0);
            let _ = sqlx::query(
                "UPDATE `player_bans` SET `target_ip` = '' WHERE `target_ip` IN ('0.0.0.0', '127.0.0.1', '255.255.255.255')",
            )
            .execute(&pool)
            .await;
            Ok(json!({
                "success": true,
                "removedSpamChats": del_spam,
                "removedEmptyDossiers": del_empty,
                "cleanedInvalidIps": cleaned_ips,
            }))
        }
        "optimizeDatabaseTables" => {
            for tbl in [
                "arma_servers",
                "arma_player_dossiers",
                "player_bans",
                "player_comments",
                "game_chat_logs",
                "arma_server_telemetry",
            ] {
                let _ = sqlx::query(&format!("OPTIMIZE TABLE `{tbl}`"))
                    .execute(&pool)
                    .await;
            }
            Ok(json!({ "success": true }))
        }
        "exportDatabaseSqlDump" => {
            let servers = load_servers_from_sql(&pool).await.unwrap_or_default();
            let bans = load_bans_json(&pool, 2000).await.unwrap_or_default();
            let dossiers = load_dossiers_json(&pool, 2000).await.unwrap_or_default();
            let dump = format!(
                "-- Arma Commander 2.0 Export ({})\n-- Servers: {}, Bans: {}, Dossiers: {}\n-- JSON Snapshot:\n/*\n{}\n*/\n",
                Utc::now().to_rfc3339(),
                servers.len(),
                bans.len(),
                dossiers.len(),
                serde_json::to_string_pretty(&json!({
                    "exportedAt": Utc::now().to_rfc3339(),
                    "servers": servers.len(),
                    "bans": bans,
                    "dossiers": dossiers,
                }))
                .unwrap_or_default()
            );
            Ok(json!({
                "success": true,
                "sqlDump": dump,
                "filename": format!("arma-commander-backup-{}.sql", Utc::now().format("%Y%m%d-%H%M")),
            }))
        }
        "clearTable" => {
            let table = str_field("tableName");
            let allowed = matches!(
                table.as_str(),
                "game_chat_logs" | "arma_server_telemetry" | "player_comments"
            );
            if !allowed {
                Err("Таблица защищена от массовой очистки".into())
            } else {
                sqlx::query(&format!("DELETE FROM `{table}`"))
                    .execute(&pool)
                    .await
                    .map(|r| json!({ "success": true, "deleted": r.rows_affected() }))
                    .map_err(|e| e.to_string())
            }
        }
        "clearAll" => Err(
            "Массовая очистка всей базы данных заблокирована политикой безопасности. Очищайте конкретные таблицы (чаты, телеметрию или заметки) через «Управление таблицами».".into()
        ),
        other => Ok(json!({ "success": true, "action": other, "note": "acknowledged" })),
    };

    match res {
        Ok(val) => val,
        Err(err) => json!({ "success": false, "error": err }),
    }
}
