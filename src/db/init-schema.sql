-- ============================================================================
-- Arma Commander RCON — Полная схема базы данных (установка с нуля)
-- СУБД: MariaDB 10.6+ / MySQL 8.0+ (InnoDB, utf8mb4_unicode_ci)
--
-- ПРИМЕЧАНИЕ:
--   При первом подключении к базе данных Управляющий Сервер автоматически
--   создаёт саму БД (при наличии прав) и все таблицы ниже через встроенные
--   миграции (ensureMariaDbSchema). Этот файл предназначен для ручного
--   развёртывания, аудита схемы или создания БД на сервере с ограниченными
--   правами пользователя.
--
-- Пример создания БД и отдельного пользователя (выполните от root в MariaDB/MySQL):
--   CREATE DATABASE IF NOT EXISTS `arma_commander`
--     CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
--   CREATE USER IF NOT EXISTS 'arma_user'@'localhost' IDENTIFIED BY 'CHANGE_ME_STRONG_PASSWORD';
--   GRANT ALL PRIVILEGES ON `arma_commander`.* TO 'arma_user'@'localhost';
--   FLUSH PRIVILEGES;
--
-- Применение файла вручную:
--   mysql -u arma_user -p arma_commander < src/db/init-schema.sql
-- ============================================================================

CREATE DATABASE IF NOT EXISTS `arma_commander`
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE `arma_commander`;

-- 1. Учётные записи администраторов панели (пароли хранятся в хеше scrypt$v1$)
CREATE TABLE IF NOT EXISTS `arma_admins` (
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 2. Игровые серверы Arma (Arma 2, Arma 3, Arma Reforger, DayZ) и привязка к нодам
CREATE TABLE IF NOT EXISTS `arma_servers` (
  `id` VARCHAR(64) PRIMARY KEY,
  `name` VARCHAR(255) NOT NULL,
  `ip` VARCHAR(128) NOT NULL,
  `port` INT NOT NULL DEFAULT 2302,
  `query_port` INT NOT NULL DEFAULT 0,
  `rcon_port` INT NOT NULL DEFAULT 2306,
  `rcon_password` VARCHAR(512) DEFAULT '',
  `encrypted_credentials` LONGTEXT NULL,
  `node_id` VARCHAR(50) NULL DEFAULT NULL,
  `install_path` VARCHAR(255) NULL DEFAULT NULL,
  `mods_path` VARCHAR(255) NULL DEFAULT NULL,
  `game_type` VARCHAR(20) DEFAULT 'arma3',
  `is_auto_start` BOOLEAN NOT NULL DEFAULT TRUE,
  `config` LONGTEXT NULL DEFAULT NULL,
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
  `last_map_change` VARCHAR(64) DEFAULT '',
  `order_index` INT DEFAULT 0,
  `enabled` TINYINT(1) NOT NULL DEFAULT 1,
  `updated_at` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX `idx_arma_servers_node_id` (`node_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Единое досье игроков (GUID, SteamID64, все никнеймы, IP-адреса и статистика)
CREATE TABLE IF NOT EXISTS `arma_player_dossiers` (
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
  `updated_at` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE INDEX `idx_unique_player_guid` (`player_guid`),
  INDEX `idx_dossier_last_seen` (`last_seen`),
  INDEX `idx_dossier_updated_at` (`updated_at`),
  INDEX `idx_dossier_online_seen` (`is_online`, `last_seen`),
  INDEX `idx_dossier_last_ip` (`last_ip`),
  INDEX `idx_dossier_steam_id` (`steam_id`),
  INDEX `idx_dossier_nickname` (`current_nickname`),
  INDEX `idx_dossier_server_id` (`server_id`),
  INDEX `idx_dossier_server_lastseen` (`server_id`, `last_seen`),
  INDEX `idx_dossier_server_online` (`server_id`, `is_online`, `last_seen`),
  INDEX `idx_dossier_bans_seen` (`total_bans`, `last_seen`),
  INDEX `idx_dossier_playtime` (`total_play_minutes`, `last_seen`),
  INDEX `idx_dossier_sessions` (`total_sessions`, `last_seen`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 4. Реляционная история никнеймов игроков
CREATE TABLE IF NOT EXISTS `arma_player_aliases` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `player_guid` VARCHAR(64) NOT NULL,
  `nickname` VARCHAR(128) NOT NULL,
  `last_used` DATETIME DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_alias_guid` (`player_guid`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 5. Реляционная история IP-адресов игроков
CREATE TABLE IF NOT EXISTS `arma_player_ips` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `player_guid` VARCHAR(64) NOT NULL,
  `ip_address` VARCHAR(64) NOT NULL,
  `country` VARCHAR(64) DEFAULT '',
  `last_used` DATETIME DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_ip_guid` (`player_guid`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 6. Заметки (комментарии) администраторов к профилям игроков
CREATE TABLE IF NOT EXISTS `player_comments` (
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
  `updated_at` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX `idx_comments_guid` (`player_guid`),
  INDEX `idx_comments_created` (`created_at`),
  INDEX `idx_comments_cursor` (`created_at`, `id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 7. Централизованный реестр банов (GUID / IP / GUID+IP) и история снятий
CREATE TABLE IF NOT EXISTS `player_bans` (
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
  `unbanned_at` VARCHAR(64) DEFAULT '',
  INDEX `idx_bans_target_guid` (`target_guid`),
  INDEX `idx_bans_player_guid` (`player_guid`),
  INDEX `idx_bans_target_ip` (`target_ip`),
  INDEX `idx_bans_active_banned` (`active`, `banned_at`),
  INDEX `idx_bans_cursor` (`banned_at`, `id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 8. История внутриигрового чата и RCON-событий
CREATE TABLE IF NOT EXISTS `game_chat_logs` (
  `id` VARCHAR(64) PRIMARY KEY,
  `server_id` VARCHAR(64) NOT NULL,
  `server_name` VARCHAR(255) DEFAULT '',
  `channel` VARCHAR(32) NOT NULL DEFAULT 'global',
  `sender_name` VARCHAR(128) NOT NULL,
  `sender_guid` VARCHAR(64) NOT NULL,
  `message` TEXT NOT NULL,
  `timestamp_ms` BIGINT NOT NULL DEFAULT 0,
  `created_at` DATETIME DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_chat_server_ts` (`server_id`, `timestamp_ms`),
  INDEX `idx_chat_ts` (`timestamp_ms`),
  INDEX `idx_chat_server_channel_ts` (`server_id`, `channel`, `timestamp_ms`),
  INDEX `idx_chat_channel_ts` (`channel`, `timestamp_ms`),
  INDEX `idx_chat_sender_guid_ts` (`sender_guid`, `timestamp_ms`),
  INDEX `idx_chat_sender_name_ts` (`sender_name`(32), `timestamp_ms`),
  FULLTEXT INDEX `idx_chat_fulltext` (`message`, `sender_name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 9. Плановые автосообщения и RCON-команды по расписанию
CREATE TABLE IF NOT EXISTS `scheduled_rcon_tasks` (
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 10. Телеметрия серверов (онлайн, FPS, пинг, карты) для графиков аналитики
CREATE TABLE IF NOT EXISTS `arma_server_telemetry` (
  `id` VARCHAR(96) PRIMARY KEY,
  `server_id` VARCHAR(64) NOT NULL,
  `timestamp_ms` BIGINT NOT NULL,
  `players_online` INT DEFAULT 0,
  `max_players` INT DEFAULT 64,
  `server_fps` INT DEFAULT 50,
  `latency_ms` INT DEFAULT 0,
  `is_online` TINYINT(1) DEFAULT 1,
  `current_map` VARCHAR(128) DEFAULT '',
  `created_at` DATETIME DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_telemetry_server_time` (`server_id`, `timestamp_ms`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 11. Резервные базы данных MySQL / MariaDB (логин и пароль шифруются AES-256-GCM)
CREATE TABLE IF NOT EXISTS `arma_backup_databases` (
  `id` VARCHAR(64) PRIMARY KEY,
  `name` VARCHAR(128) NOT NULL,
  `host` VARCHAR(128) NOT NULL,
  `port` INT NOT NULL DEFAULT 3306,
  `user` VARCHAR(128) NOT NULL DEFAULT '',
  `encrypted_user` TEXT NULL,
  `password` VARCHAR(255) DEFAULT '',
  `encrypted_password` TEXT NULL,
  `database` VARCHAR(128) NOT NULL DEFAULT 'arma_commander',
  `priority` INT NOT NULL DEFAULT 1,
  `enabled` TINYINT(1) DEFAULT 1,
  `is_online` TINYINT(1) DEFAULT 0,
  `latency_ms` INT DEFAULT 0,
  `version` VARCHAR(128) DEFAULT '',
  `created_by` VARCHAR(128) DEFAULT '',
  `updated_at` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 12. Общее JSON-хранилище состояния (анонсы версий, запрещённые ники, tombstones)
CREATE TABLE IF NOT EXISTS `ai_bot_state_store` (
  `store_key` VARCHAR(64) PRIMARY KEY,
  `payload_json` LONGTEXT NULL,
  `updated_at` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 13. Ключ-значение настроек модерации (BattlEye-движок, анти-мат, анти-реклама, RSS)
CREATE TABLE IF NOT EXISTS `arma_kv_settings` (
  `setting_key` VARCHAR(128) NOT NULL PRIMARY KEY,
  `setting_value` LONGTEXT NOT NULL,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 14. Реестр узлов P2P Mesh / Worker / Relay
CREATE TABLE IF NOT EXISTS `system_nodes` (
  `id` VARCHAR(96) PRIMARY KEY,
  `name` VARCHAR(128) NOT NULL DEFAULT '',
  `local_ip` VARCHAR(64) NOT NULL DEFAULT '127.0.0.1',
  `external_ip` VARCHAR(64) DEFAULT '',
  `port` INT NOT NULL DEFAULT 19845,
  `ws_endpoint` VARCHAR(255) NOT NULL DEFAULT '',
  `http_endpoint` VARCHAR(255) NOT NULL DEFAULT '',
  `role` VARCHAR(32) NOT NULL DEFAULT 'worker',
  `status` VARCHAR(32) NOT NULL DEFAULT 'online',
  `nat_method` VARCHAR(32) DEFAULT 'NONE',
  `upnp_mapped` TINYINT(1) DEFAULT 0,
  `latency_ms` INT DEFAULT 0,
  `peers_json` LONGTEXT NULL,
  `capabilities_json` LONGTEXT NULL,
  `last_seen_ms` BIGINT NOT NULL DEFAULT 0,
  `updated_at` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX `idx_system_nodes_seen` (`last_seen_ms`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 15. Резервные управляющие серверы кластера (Failover Primary / Standby)
CREATE TABLE IF NOT EXISTS `backup_nodes` (
  `id` VARCHAR(96) PRIMARY KEY,
  `name` VARCHAR(128) NOT NULL DEFAULT '',
  `endpoint` VARCHAR(255) NOT NULL DEFAULT '',
  `ws_endpoint` VARCHAR(255) NOT NULL DEFAULT '',
  `priority` INT NOT NULL DEFAULT 1,
  `is_active` TINYINT(1) DEFAULT 1,
  `status` VARCHAR(32) NOT NULL DEFAULT 'standby',
  `latency_ms` INT DEFAULT 0,
  `last_checked_ms` BIGINT NOT NULL DEFAULT 0,
  `updated_at` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 16. Настройки удалённых нод (зашифрованные SteamCMD учётные данные и heartbeat)
CREATE TABLE IF NOT EXISTS `node_settings` (
  `node_id` VARCHAR(50) PRIMARY KEY,
  `steam_credentials_json` LONGTEXT NULL DEFAULT NULL,
  `last_heartbeat` DATETIME NULL DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 17. Токены авторизации удалённых нод (хранятся только криптографические хеши)
CREATE TABLE IF NOT EXISTS `node_tokens` (
  `node_id` VARCHAR(64) PRIMARY KEY,
  `node_name` VARCHAR(128) DEFAULT '',
  `token_hash` VARCHAR(128) NOT NULL,
  `created_by` VARCHAR(128) DEFAULT '',
  `created_at` DATETIME DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 18. Реестр модов Steam Workshop и отслеживание обновлений
CREATE TABLE IF NOT EXISTS `arma_mods` (
  `id` VARCHAR(64) PRIMARY KEY,
  `name` VARCHAR(255) NOT NULL,
  `mod_type` VARCHAR(20) NOT NULL DEFAULT 'workshop',
  `workshop_id` VARCHAR(64) NULL DEFAULT NULL,
  `last_steam_update` BIGINT UNSIGNED NOT NULL DEFAULT 0,
  `is_update_available` BOOLEAN NOT NULL DEFAULT FALSE,
  `updated_at` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX `idx_arma_mods_workshop` (`mod_type`, `workshop_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 19. Централизованный журнал аудита действий администраторов
CREATE TABLE IF NOT EXISTS `admin_audit_log` (
  `id` VARCHAR(64) PRIMARY KEY,
  `timestamp_ms` BIGINT NOT NULL,
  `admin_id` VARCHAR(64) DEFAULT '',
  `admin_login` VARCHAR(64) DEFAULT '',
  `admin_nickname` VARCHAR(128) DEFAULT '',
  `admin_role` VARCHAR(32) DEFAULT '',
  `action` VARCHAR(64) NOT NULL,
  `target_type` VARCHAR(64) DEFAULT '',
  `target_id` VARCHAR(128) DEFAULT '',
  `target_label` VARCHAR(255) DEFAULT '',
  `details` TEXT NULL,
  `ip_address` VARCHAR(64) DEFAULT '',
  `created_at` DATETIME DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_audit_ts` (`timestamp_ms`),
  INDEX `idx_audit_admin` (`admin_id`, `timestamp_ms`),
  INDEX `idx_audit_action` (`action`, `timestamp_ms`),
  INDEX `idx_audit_cursor` (`timestamp_ms`, `id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 20. Реестр отозванных сессий администраторов (переживает перезапуск сервера)
CREATE TABLE IF NOT EXISTS `admin_revoked_sessions` (
  `token_jti` VARCHAR(96) PRIMARY KEY,
  `admin_id` VARCHAR(64) NOT NULL DEFAULT '',
  `invalid_before_ms` BIGINT NOT NULL DEFAULT 0,
  `expires_at_ms` BIGINT NOT NULL DEFAULT 0,
  `created_at` DATETIME DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_revoked_admin` (`admin_id`),
  INDEX `idx_revoked_exp` (`expires_at_ms`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 21. Кластерная аренда лидера HA Active/Standby (гарантирует 1 активного RCON-бота и планировщика)
CREATE TABLE IF NOT EXISTS `arma_scheduler_leader_lease` (
  `lease_key` VARCHAR(64) PRIMARY KEY,
  `leader_id` VARCHAR(128) NOT NULL,
  `leader_host` VARCHAR(255) NOT NULL DEFAULT '',
  `lease_until` DATETIME NOT NULL,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 22. Атомарная дедупликация слотов выполнения автосообщений и RCON-команд при переключении лидера
CREATE TABLE IF NOT EXISTS `scheduled_task_claims` (
  `task_id` VARCHAR(64) NOT NULL,
  `slot_key` VARCHAR(64) NOT NULL,
  `claimed_by` VARCHAR(128) NOT NULL DEFAULT '',
  `claimed_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`task_id`, `slot_key`),
  INDEX `idx_task_claims_time` (`claimed_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
