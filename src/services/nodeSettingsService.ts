import crypto from 'crypto';

/**
 * Структура учетных данных Steam для узла (Node)
 */
export interface SteamCredentials {
  login: string;
  password: string;
  apiKey: string;
}

/**
 * Контейнер зашифрованных данных AES-256-GCM для хранения в поле steam_credentials_json
 */
export interface EncryptedSteamCredentialsPayload {
  v: 1;
  alg: 'aes-256-gcm';
  iv: string;      // 12 байт (96 бит) в base64
  authTag: string; // 16 байт (128 бит) в base64
  data: string;    // зашифрованный JSON в base64
}

/**
 * Строка таблицы node_settings в БД MySQL
 */
export interface NodeSettingsRow {
  node_id: string;
  steam_credentials_json: string | null;
  last_heartbeat: Date | string | null;
}

/**
 * Универсальный интерфейс подключения/пула MySQL (совместим с mysql2/promise)
 */
export interface MySqlExecutor {
  query<T = any>(sql: string, values?: any[]): Promise<[T, any]>;
  execute?<T = any>(sql: string, values?: any[]): Promise<[T, any]>;
}

/**
 * SQL-миграции для MySQL (ALTER TABLE arma_servers + CREATE TABLE node_settings)
 */
export const NODE_MYSQL_MIGRATIONS_SQL = `
ALTER TABLE \`arma_servers\`
  ADD COLUMN \`node_id\` VARCHAR(50) NULL DEFAULT NULL,
  ADD COLUMN \`install_path\` VARCHAR(255) NULL DEFAULT NULL,
  ADD COLUMN \`mods_path\` VARCHAR(255) NULL DEFAULT NULL,
  ADD COLUMN \`game_type\` VARCHAR(20) NOT NULL DEFAULT 'arma3',
  ADD COLUMN \`is_auto_start\` BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN \`config\` LONGTEXT NULL DEFAULT NULL,
  ADD INDEX \`idx_arma_servers_node_id\` (\`node_id\`);

CREATE TABLE IF NOT EXISTS \`node_settings\` (
  \`node_id\` VARCHAR(50) PRIMARY KEY,
  \`steam_credentials_json\` LONGTEXT,
  \`last_heartbeat\` DATETIME
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS \`arma_mods\` (
  \`id\` VARCHAR(64) PRIMARY KEY,
  \`name\` VARCHAR(255) NOT NULL,
  \`mod_type\` VARCHAR(20) NOT NULL DEFAULT 'workshop',
  \`workshop_id\` VARCHAR(64) NULL DEFAULT NULL,
  \`last_steam_update\` BIGINT UNSIGNED NOT NULL DEFAULT 0,
  \`is_update_available\` BOOLEAN NOT NULL DEFAULT FALSE,
  \`updated_at\` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX \`idx_arma_mods_workshop\` (\`mod_type\`, \`workshop_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
`.trim();

/**
 * Пошаговые идемпотентные SQL-команды миграции для безопасного накатывания на рабочую БД
 */
export const NODE_MYSQL_SAFE_MIGRATION_STATEMENTS: readonly string[] = [
  `ALTER TABLE \`arma_servers\` ADD COLUMN \`node_id\` VARCHAR(50) NULL DEFAULT NULL`,
  `ALTER TABLE \`arma_servers\` ADD INDEX \`idx_arma_servers_node_id\` (\`node_id\`)`,
  `ALTER TABLE \`arma_servers\` ADD COLUMN \`install_path\` VARCHAR(255) NULL DEFAULT NULL`,
  `ALTER TABLE \`arma_servers\` ADD COLUMN \`mods_path\` VARCHAR(255) NULL DEFAULT NULL`,
  `ALTER TABLE \`arma_servers\` ADD COLUMN \`game_type\` VARCHAR(20) NOT NULL DEFAULT 'arma3'`,
  `ALTER TABLE \`arma_servers\` ADD COLUMN \`is_auto_start\` BOOLEAN NOT NULL DEFAULT TRUE`,
  `ALTER TABLE \`arma_servers\` ADD COLUMN \`config\` LONGTEXT NULL DEFAULT NULL`,
  `CREATE TABLE IF NOT EXISTS \`node_settings\` (
    \`node_id\` VARCHAR(50) PRIMARY KEY,
    \`steam_credentials_json\` LONGTEXT,
    \`last_heartbeat\` DATETIME
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS \`arma_mods\` (
    \`id\` VARCHAR(64) PRIMARY KEY,
    \`name\` VARCHAR(255) NOT NULL,
    \`mod_type\` VARCHAR(20) NOT NULL DEFAULT 'workshop',
    \`workshop_id\` VARCHAR(64) NULL DEFAULT NULL,
    \`last_steam_update\` BIGINT UNSIGNED NOT NULL DEFAULT 0,
    \`is_update_available\` BOOLEAN NOT NULL DEFAULT FALSE,
    \`updated_at\` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX \`idx_arma_mods_workshop\` (\`mod_type\`, \`workshop_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

/**
 * Сервис Управляющего Сервера (Hub) для управления настройками узлов (Node),
 * шифрования Steam-учетных данных алгоритмом AES-256-GCM и кэширования в RAM (Map).
 */
export class NodeSettingsService {
  private static readonly ALGORITHM = 'aes-256-gcm' as const;
  private static readonly IV_LENGTH_BYTES = 12; // Рекомендуемый NIST размер IV для GCM (96 бит)
  private static readonly AUTH_TAG_LENGTH_BYTES = 16; // 128-битный тег аутентификации

  /**
   * 32-байтный ключ шифрования, сгенерированный через SHA-256 из мастер-соли
   */
  private readonly encryptionKey: Buffer;

  /**
   * Кэш расшифрованных учетных данных Steam в оперативной памяти (nodeId -> SteamCredentials),
   * исключающий повторные чтения и дешифрование из БД при каждом обращении
   */
  private readonly credentialsCache = new Map<string, SteamCredentials>();

  /**
   * Опциональный пул подключений к БД MySQL
   */
  private readonly db?: MySqlExecutor;

  /**
   * @param masterSalt Мастер-соль для генерации 256-битного ключа через SHA-256
   * @param db Опциональный пул/соединение mysql2/promise
   */
  constructor(masterSalt: string, db?: MySqlExecutor) {
    if (!masterSalt || typeof masterSalt !== 'string' || !masterSalt.trim()) {
      throw new Error('NodeSettingsService: masterSalt не может быть пустым.');
    }
    this.encryptionKey = crypto
      .createHash('sha256')
      .update(masterSalt, 'utf8')
      .digest();
    this.db = db;
  }

  /**
   * Шифрует объект { login, password, apiKey } с использованием AES-256-GCM.
   * Возвращает сериализованный JSON-пакет с IV, AuthTag и шифротекстом.
   */
  public encrypt(credentials: SteamCredentials): string {
    const normalized: SteamCredentials = {
      login: String(credentials.login ?? ''),
      password: String(credentials.password ?? ''),
      apiKey: String(credentials.apiKey ?? ''),
    };

    const iv = crypto.randomBytes(NodeSettingsService.IV_LENGTH_BYTES);
    const cipher = crypto.createCipheriv(
      NodeSettingsService.ALGORITHM,
      this.encryptionKey,
      iv,
      { authTagLength: NodeSettingsService.AUTH_TAG_LENGTH_BYTES }
    );

    const plaintext = JSON.stringify(normalized);
    const encryptedBuffer = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();

    const payload: EncryptedSteamCredentialsPayload = {
      v: 1,
      alg: NodeSettingsService.ALGORITHM,
      iv: iv.toString('base64'),
      authTag: authTag.toString('base64'),
      data: encryptedBuffer.toString('base64'),
    };

    return JSON.stringify(payload);
  }

  /**
   * Дешифрует строку из поля steam_credentials_json с проверкой целостности GCM AuthTag.
   */
  public decrypt(encryptedJson: string): SteamCredentials {
    let parsed: EncryptedSteamCredentialsPayload;
    try {
      parsed = JSON.parse(encryptedJson) as EncryptedSteamCredentialsPayload;
    } catch {
      throw new Error('NodeSettingsService: некорректный формат JSON зашифрованных данных.');
    }

    if (
      !parsed ||
      parsed.alg !== NodeSettingsService.ALGORITHM ||
      typeof parsed.iv !== 'string' ||
      typeof parsed.authTag !== 'string' ||
      typeof parsed.data !== 'string'
    ) {
      throw new Error('NodeSettingsService: поврежденная структура пакета AES-256-GCM.');
    }

    const iv = Buffer.from(parsed.iv, 'base64');
    const authTag = Buffer.from(parsed.authTag, 'base64');
    const encryptedData = Buffer.from(parsed.data, 'base64');

    if (iv.length !== NodeSettingsService.IV_LENGTH_BYTES) {
      throw new Error('NodeSettingsService: некорректная длина IV.');
    }
    if (authTag.length !== NodeSettingsService.AUTH_TAG_LENGTH_BYTES) {
      throw new Error('NodeSettingsService: некорректная длина AuthTag.');
    }

    const decipher = crypto.createDecipheriv(
      NodeSettingsService.ALGORITHM,
      this.encryptionKey,
      iv,
      { authTagLength: NodeSettingsService.AUTH_TAG_LENGTH_BYTES }
    );
    decipher.setAuthTag(authTag);

    const decryptedBuffer = Buffer.concat([
      decipher.update(encryptedData),
      decipher.final(),
    ]);

    const raw = JSON.parse(decryptedBuffer.toString('utf8')) as Partial<SteamCredentials>;
    return {
      login: typeof raw.login === 'string' ? raw.login : '',
      password: typeof raw.password === 'string' ? raw.password : '',
      apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
    };
  }

  /**
   * Возвращает расшифрованные данные Steam для узла nodeId.
   * Сначала проверяет кэш в оперативной памяти (Map); если в кэше нет — читает из БД,
   * расшифровывает и сохраняет в Map.
   */
  public async getCredentials(nodeId: string): Promise<SteamCredentials | null> {
    const normalizedNodeId = nodeId.trim();
    if (!normalizedNodeId) {
      return null;
    }

    // 1. Быстрое чтение из оперативной памяти (Map)
    const cached = this.credentialsCache.get(normalizedNodeId);
    if (cached) {
      return { ...cached };
    }

    // 2. Если в кэше нет — обращаемся к MySQL
    if (!this.db) {
      return null;
    }

    const [rows] = await this.db.query<NodeSettingsRow[]>(
      'SELECT `node_id`, `steam_credentials_json`, `last_heartbeat` FROM `node_settings` WHERE `node_id` = ? LIMIT 1',
      [normalizedNodeId]
    );

    const row = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
    if (!row || !row.steam_credentials_json) {
      return null;
    }

    const decrypted = this.decrypt(row.steam_credentials_json);
    this.credentialsCache.set(normalizedNodeId, decrypted);
    return { ...decrypted };
  }

  /**
   * Шифрует учетные данные Steam, сохраняет их в таблицу node_settings в БД
   * и синхронно обновляет кэш в оперативной памяти (Map).
   */
  public async saveCredentials(
    nodeId: string,
    credentials: SteamCredentials
  ): Promise<string> {
    const normalizedNodeId = nodeId.trim();
    if (!normalizedNodeId) {
      throw new Error('NodeSettingsService: nodeId обязателен.');
    }

    const cleanCredentials: SteamCredentials = {
      login: String(credentials.login ?? ''),
      password: String(credentials.password ?? ''),
      apiKey: String(credentials.apiKey ?? ''),
    };

    const encryptedJson = this.encrypt(cleanCredentials);

    if (this.db) {
      const sql = `
        INSERT INTO \`node_settings\` (\`node_id\`, \`steam_credentials_json\`, \`last_heartbeat\`)
        VALUES (?, ?, NOW())
        ON DUPLICATE KEY UPDATE
          \`steam_credentials_json\` = VALUES(\`steam_credentials_json\`),
          \`last_heartbeat\` = NOW()
      `;
      if (this.db.execute) {
        await this.db.execute(sql, [normalizedNodeId, encryptedJson]);
      } else {
        await this.db.query(sql, [normalizedNodeId, encryptedJson]);
      }
    }

    // Обновляем кэш в оперативной памяти
    this.credentialsCache.set(normalizedNodeId, cleanCredentials);
    return encryptedJson;
  }

  /**
   * Обновляет отметку времени last_heartbeat для узла в таблице node_settings.
   */
  public async updateHeartbeat(nodeId: string, timestamp: Date = new Date()): Promise<void> {
    const normalizedNodeId = nodeId.trim();
    if (!normalizedNodeId || !this.db) return;

    const sql = `
      INSERT INTO \`node_settings\` (\`node_id\`, \`steam_credentials_json\`, \`last_heartbeat\`)
      VALUES (?, NULL, ?)
      ON DUPLICATE KEY UPDATE
        \`last_heartbeat\` = VALUES(\`last_heartbeat\`)
    `;
    if (this.db.execute) {
      await this.db.execute(sql, [normalizedNodeId, timestamp]);
    } else {
      await this.db.query(sql, [normalizedNodeId, timestamp]);
    }
  }

  /**
   * Применяет SQL-миграции для таблиц arma_servers и node_settings.
   */
  public async runMigrations(): Promise<void> {
    if (!this.db) {
      throw new Error('NodeSettingsService: подключение к БД не передано.');
    }

    for (const statement of NODE_MYSQL_SAFE_MIGRATION_STATEMENTS) {
      try {
        await this.db.query(statement);
      } catch (err: any) {
        // Игнорируем ошибки дублирования колонки/индекса при повторном запуске миграции
        const code = String(err?.code || '');
        const errno = Number(err?.errno || 0);
        const isDuplicate =
          code === 'ER_DUP_FIELDNAME' ||
          code === 'ER_DUP_KEYNAME' ||
          errno === 1060 ||
          errno === 1061;
        if (!isDuplicate) {
          throw err;
        }
      }
    }
  }

  /**
   * Синхронное получение данных только из оперативного кэша Map (без обращения к БД).
   */
  public getCached(nodeId: string): SteamCredentials | undefined {
    const item = this.credentialsCache.get(nodeId.trim());
    return item ? { ...item } : undefined;
  }

  /**
   * Принудительная очистка кэша для конкретного узла или всей Map.
   */
  public invalidateCache(nodeId?: string): void {
    if (nodeId) {
      this.credentialsCache.delete(nodeId.trim());
    } else {
      this.credentialsCache.clear();
    }
  }
}
