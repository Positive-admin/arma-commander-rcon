/**
 * BOOTSTRAP LOGIC & BOOT STATE DETERMINATION (Серверный модуль инициализации)
 * 
 * Проверяет наличие и валидность файла конфигурации db-config.vault (расшифровка AES-256-GCM),
 * проверяет подключение к MySQL/MariaDB через mysql2/promise и состояние таблиц/мастер-админов,
 * а также поддерживает автоматическую настройку по переменным окружения (ARMA_DB_* / ARMA_MASTER_*).
 */

import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import mysql from 'mysql2/promise';

export type BootMode = 'setup_db' | 'setup_migrations' | 'setup_admin' | 'normal';

export interface BootStateResult {
  mode: BootMode;
  dbConfig?: {
    host: string;
    port: number;
    user: string;
    password?: string;
    database: string;
  };
  error?: string;
  message?: string;
}

const DEFAULT_VAULT_FILENAME = 'db-config.vault';
const DEFAULT_VAULT_KEY_FILENAME = '.vault-key';
const ENCRYPTION_ALGORITHM = 'aes-256-gcm';
const LEGACY_FIXED_SALT_KEY = 'ArmaCommanderMasterVaultSecretSalt2026';

/**
 * Resolves the active vault secret in strict priority order:
 * 1. ARMA_VAULT_SECRET or ARMA_VAULT_SECRET_KEY environment variable
 * 2. Per-installation auto-generated 256-bit key stored in `<baseDir>/.vault-key` (chmod 0600)
 */
export function resolveOrCreateVaultSecret(baseDir: string): string {
  const envSecret = String(process.env.ARMA_VAULT_SECRET || process.env.ARMA_VAULT_SECRET_KEY || '').trim();
  if (envSecret && envSecret !== 'CHANGE_ME_AES256_VAULT_KEY') {
    return envSecret;
  }
  const keyFilePath = path.join(baseDir, DEFAULT_VAULT_KEY_FILENAME);
  try {
    if (fs.existsSync(keyFilePath)) {
      const existing = fs.readFileSync(keyFilePath, 'utf8').trim();
      if (existing.length >= 32) {
        return existing;
      }
    }
  } catch (err) {
    console.warn('[Bootstrap] Could not read existing .vault-key, regenerating:', err);
  }

  const generated = crypto.randomBytes(32).toString('hex');
  try {
    if (!fs.existsSync(baseDir)) {
      fs.mkdirSync(baseDir, { recursive: true });
    }
    const tmpPath = `${keyFilePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, generated, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, keyFilePath);
    try {
      fs.chmodSync(keyFilePath, 0o600);
    } catch {}
  } catch (err) {
    console.error('[Bootstrap] Failed to persist auto-generated .vault-key:', err);
  }
  return generated;
}

function deriveVaultKeyFromSecret(secret: string): Buffer {
  return crypto.scryptSync(secret, 'arma-commander-salt-v1', 32);
}

function decryptPayloadWithKey(data: { iv: string; authTag: string; ciphertext: string }, key: Buffer): any {
  const iv = Buffer.from(data.iv, 'hex');
  const authTag = Buffer.from(data.authTag, 'hex');
  const decipher = crypto.createDecipheriv(ENCRYPTION_ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);
  let decrypted = decipher.update(data.ciphertext, 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  return JSON.parse(decrypted);
}

export function hashPasswordScrypt(password: string): string {
  const raw = String(password || '');
  if (!raw) return '';
  if (raw.startsWith('scrypt$v1$')) return raw;
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(raw, salt, 32, { N: 16384, r: 8, p: 1 }).toString('hex');
  return `scrypt$v1$${salt}$${derived}`;
}

/**
 * Расшифровать зашифрованный файл хранилища db-config.vault с помощью AES-256-GCM.
 * При обнаружении файла, зашифрованного старым статическим ключом, прозрачно перешифровывает его уникальным ключом сервера.
 */
export function decryptVaultFile(vaultPath: string): any {
  try {
    if (!fs.existsSync(vaultPath)) return null;
    const raw = fs.readFileSync(vaultPath, 'utf8');
    const data = JSON.parse(raw);
    if (!data || !data.iv || !data.authTag || !data.ciphertext) return null;

    const baseDir = path.dirname(vaultPath);
    const activeSecret = resolveOrCreateVaultSecret(baseDir);
    const activeKey = deriveVaultKeyFromSecret(activeSecret);

    try {
      return decryptPayloadWithKey(data, activeKey);
    } catch {
      // Transparent one-time migration from legacy fixed-salt vault format
      const legacyKey = deriveVaultKeyFromSecret(LEGACY_FIXED_SALT_KEY);
      const migratedObj = decryptPayloadWithKey(data, legacyKey);
      if (migratedObj && typeof migratedObj === 'object') {
        encryptAndSaveVaultFile(vaultPath, migratedObj);
        console.log('[Bootstrap] Migrated legacy db-config.vault to unique server key (.vault-key / env).');
      }
      return migratedObj;
    }
  } catch (err) {
    console.error('[Bootstrap] Failed to decrypt vault file:', err);
    return null;
  }
}

/**
 * Зашифровать и сохранить конфигурацию БД в db-config.vault
 */
export function encryptAndSaveVaultFile(vaultPath: string, configObj: any): boolean {
  try {
    const dir = path.dirname(vaultPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const activeSecret = resolveOrCreateVaultSecret(dir);
    const key = deriveVaultKeyFromSecret(activeSecret);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv(ENCRYPTION_ALGORITHM, key, iv);

    const plaintext = JSON.stringify(configObj);
    let ciphertext = cipher.update(plaintext, 'utf8', 'hex');
    ciphertext += cipher.final('hex');
    const authTag = cipher.getAuthTag().toString('hex');

    const vaultPayload = {
      keyVersion: 2,
      iv: iv.toString('hex'),
      authTag,
      ciphertext,
      updatedAt: new Date().toISOString(),
    };

    const tmpPath = `${vaultPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(vaultPayload, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, vaultPath);
    return true;
  } catch (err) {
    console.error('[Bootstrap] Failed to save vault file:', err);
    return false;
  }
}

/**
 * Главная функция определения состояния загрузки (determineBootState)
 */
export async function determineBootState(userDataDir?: string): Promise<BootStateResult> {
  const baseDir = userDataDir || process.env.ARMA_DATA_DIR || process.cwd();
  const vaultPath = path.join(baseDir, DEFAULT_VAULT_FILENAME);

  // 1. Проверяем переменные окружения ARMA_DB_*
  let dbCreds = {
    host: process.env.ARMA_DB_HOST || '',
    port: Number(process.env.ARMA_DB_PORT) || 3306,
    user: process.env.ARMA_DB_USER || '',
    password: process.env.ARMA_DB_PASSWORD || '',
    database: process.env.ARMA_DB_NAME || 'arma_commander',
  };

  let hasEnvConfig = Boolean(dbCreds.host && dbCreds.user && dbCreds.database);

  // 2. Если переменных окружения нет, пробуем прочитать и расшифровать db-config.vault
  if (!hasEnvConfig) {
    const vaultConfig = decryptVaultFile(vaultPath);
    if (vaultConfig && vaultConfig.host && vaultConfig.user && vaultConfig.database) {
      dbCreds = {
        host: String(vaultConfig.host),
        port: Number(vaultConfig.port) || 3306,
        user: String(vaultConfig.user),
        password: String(vaultConfig.password || ''),
        database: String(vaultConfig.database),
      };
      hasEnvConfig = true;
    }
  }

  // Если конфигурация БД не найдена ни в env, ни в ваулте -> требуется настройка БД
  if (!hasEnvConfig) {
    return {
      mode: 'setup_db',
      message: 'Конфигурация базы данных не обнаружена. Требуется настройка подключения (Setup Wizard).',
    };
  }

  // 3. Пробуем подключиться к MySQL через mysql2/promise
  let connection: mysql.Connection | null = null;
  try {
    connection = await mysql.createConnection({
      host: dbCreds.host,
      port: dbCreds.port,
      user: dbCreds.user,
      password: dbCreds.password,
      database: dbCreds.database,
      connectTimeout: 5000,
    });
  } catch (err: any) {
    console.error('[Bootstrap] MySQL connection error:', err?.message);
    return {
      mode: 'setup_db',
      dbConfig: dbCreds,
      error: err?.message || 'Не удалось подключиться к базе данных MySQL',
      message: `Ошибка подключения к MySQL: ${err?.message || 'Connection refused'}. Требуется перенастройка.`
    };
  }

  try {
    // 4. Проверяем наличие таблицы admin_accounts и количество мастер-админов
    let masterCount = 0;
    try {
      const [rows]: any = await connection.execute(
        'SELECT COUNT(*) as cnt FROM `admin_accounts` WHERE `is_master` = 1'
      );
      if (rows && rows[0]) {
        masterCount = Number(rows[0].cnt) || 0;
      }
    } catch (queryErr: any) {
      const errCode = queryErr?.code || '';
      const errMsg = String(queryErr?.message || '');
      // Если таблица admin_accounts не найдена (ER_NO_SUCH_TABLE)
      if (
        errCode === 'ER_NO_SUCH_TABLE' ||
        errMsg.includes('doesn\'t exist') ||
        errMsg.includes('Table') ||
        errMsg.includes('not found')
      ) {
        await connection.end();
        return {
          mode: 'setup_migrations',
          dbConfig: dbCreds,
          message: 'Таблицы базы данных отсутствуют или требуют создания/миграции.',
        };
      }
      throw queryErr;
    }

    // 5. Если таблица есть, но мастер-админов 0
    if (masterCount === 0) {
      // Проверяем, задан ли мастер-админ через переменные окружения ARMA_MASTER_*
      const masterNickname = process.env.ARMA_MASTER_NICKNAME || process.env.ARMA_MASTER_USER;
      const masterPassword = process.env.ARMA_MASTER_PASSWORD;

      if (masterNickname && masterPassword) {
        try {
          const hashPassword = hashPasswordScrypt(masterPassword);
          const masterGuid = process.env.ARMA_MASTER_GUID || 'MASTER-ENV-GUID-00000000';
          const masterId = process.env.ARMA_MASTER_ID || 'master-admin-env-1';

          await connection.execute(
            `INSERT INTO \`admin_accounts\` (\`id\`, \`nickname\`, \`password_hash\`, \`role\`, \`is_master\`, \`steam_guid\`, \`created_at\`)
             VALUES (?, ?, ?, 'master', 1, ?, NOW())
             ON DUPLICATE KEY UPDATE \`password_hash\` = VALUES(\`password_hash\`), \`is_master\` = 1`,
            [masterId, masterNickname, hashPassword, masterGuid]
          );
          await connection.end();
          return {
            mode: 'normal',
            dbConfig: dbCreds,
            message: 'Мастер-админ успешно создан из переменных окружения (ARMA_MASTER_*).',
          };
        } catch (envAdminErr: any) {
          console.error('[Bootstrap] Failed to create env master admin:', envAdminErr);
        }
      }

      await connection.end();
      return {
        mode: 'setup_admin',
        dbConfig: dbCreds,
        message: 'База данных подключена, но в таблице admin_accounts нет мастер-администратора. Требуется регистрация.',
      };
    }

    // 6. Всё готово — штатный нормальный режим
    await connection.end();
    return {
      mode: 'normal',
      dbConfig: dbCreds,
      message: 'Система инициализирована. Штатный режим работы.',
    };
  } catch (err: any) {
    if (connection) {
      try {
        await connection.end();
      } catch {}
    }
    console.error('[Bootstrap] Unexpected error during boot state check:', err);
    return {
      mode: 'setup_db',
      dbConfig: dbCreds,
      error: err?.message || String(err),
      message: `Произошла ошибка проверки состояния БД: ${err?.message || String(err)}`,
    };
  }
}
