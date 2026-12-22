-- ============================================================================
-- Миграция: Распределенная архитектура Управляющий Сервер (Hub) <-> Агент (Node)
-- СУБД: MySQL / MariaDB
-- ============================================================================

-- 1. Расширение таблицы arma_servers полями привязки к узлу (Node), локальными путями и автостартом
ALTER TABLE `arma_servers`
  ADD COLUMN `node_id` VARCHAR(50) NULL DEFAULT NULL,
  ADD COLUMN `install_path` VARCHAR(255) NULL DEFAULT NULL,
  ADD COLUMN `mods_path` VARCHAR(255) NULL DEFAULT NULL,
  ADD COLUMN `game_type` VARCHAR(20) NOT NULL DEFAULT 'arma3',
  ADD COLUMN `is_auto_start` BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN `config` LONGTEXT NULL DEFAULT NULL,
  ADD INDEX `idx_arma_servers_node_id` (`node_id`);

-- 2. Создание таблицы настроек узлов (node_settings) для хранения AES-256-GCM Steam-ключей и пульса
CREATE TABLE IF NOT EXISTS `node_settings` (
  `node_id` VARCHAR(50) NOT NULL,
  `steam_credentials_json` LONGTEXT NULL,
  `last_heartbeat` DATETIME NULL DEFAULT NULL,
  PRIMARY KEY (`node_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Создание таблицы модов (arma_mods) для отслеживания обновлений Steam Workshop
CREATE TABLE IF NOT EXISTS `arma_mods` (
  `id` VARCHAR(64) NOT NULL,
  `name` VARCHAR(255) NOT NULL,
  `mod_type` VARCHAR(20) NOT NULL DEFAULT 'workshop',
  `workshop_id` VARCHAR(64) NULL DEFAULT NULL,
  `last_steam_update` BIGINT UNSIGNED NOT NULL DEFAULT 0,
  `is_update_available` BOOLEAN NOT NULL DEFAULT FALSE,
  `updated_at` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  INDEX `idx_arma_mods_workshop` (`mod_type`, `workshop_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
