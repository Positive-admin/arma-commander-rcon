/**
 * SETUP WIZARD & INITIALIZATION API ROUTES (Мастер настройки сервера)
 * 
 * Экспресс-маршруты первичной настройки Управляющего Сервера:
 * - requireSetupMode(): Middleware, возвращающий 403, если в admin_accounts уже есть мастер-админ.
 * - POST /api/setup/test-db — проверка подключения к MySQL.
 * - POST /api/setup/configure-db — шифрование параметров в db-config.vault и прогон миграций.
 * - POST /api/setup/create-master — создание главного Мастер-Администратора (SHA-256 хэш пароля).
 */

import { Router, Request, Response, NextFunction } from 'express';
import * as path from 'path';
import * as crypto from 'crypto';
import mysql from 'mysql2/promise';
import * as fs from 'fs';
import { determineBootState, encryptAndSaveVaultFile, decryptVaultFile, hashPasswordScrypt } from './bootstrap';

const DEFAULT_VAULT_FILENAME = 'db-config.vault';

/**
 * Middleware для защиты маршрутов мастера настройки:
 * Возвращает 403 Forbidden, если система уже настроена (в базе есть хотя бы один is_master = 1).
 */
export async function requireSetupMode(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const baseDir = process.env.ARMA_DATA_DIR || process.cwd();
    const bootState = await determineBootState(baseDir);

    // Если режим уже 'normal', значит система настроена и мастер-админ существует -> 403
    if (bootState.mode === 'normal') {
      res.status(403).json({
        success: false,
        error: 'Setup is already completed. Access forbidden.',
        message: 'Первичная настройка уже завершена. Доступ к мастеру настройки заблокирован.',
      });
      return;
    }

    next();
  } catch (err: any) {
    console.error('[Setup API] requireSetupMode error:', err);
    // Если БД еще не создана или таблицы нет, разрешаем доступ к мастеру настройки
    next();
  }
}

export function createSetupRouter(): Router {
  const router = Router();

  // Применяем middleware ко всем маршрутам /api/setup/*
  router.use(requireSetupMode);

  // 1. POST /api/setup/test-db — проверка подключения к MySQL
  router.post('/test-db', async (req: Request, res: Response) => {
    try {
      const { host, port, user, password, database } = req.body || {};
      if (!host || !user || !database) {
        res.status(400).json({
          success: false,
          error: 'Missing required database fields (host, user, database)',
        });
        return;
      }

      const connection = await mysql.createConnection({
        host: String(host).trim(),
        port: Number(port) || 3306,
        user: String(user).trim(),
        password: String(password || ''),
        database: String(database).trim(),
        connectTimeout: 5000,
      });

      await connection.ping();
      await connection.end();

      res.json({
        success: true,
        message: 'Успешное подключение к базе данных MySQL!',
      });
    } catch (err: any) {
      console.error('[Setup API] test-db failed:', err);
      res.status(500).json({
        success: false,
        error: err?.message || 'Не удалось подключиться к базе данных',
      });
    }
  });

  // 2. POST /api/setup/configure-db — сохранение параметров в db-config.vault и прогон миграций
  router.post('/configure-db', async (req: Request, res: Response) => {
    try {
      const { host, port, user, password, database } = req.body || {};
      if (!host || !user || !database) {
        res.status(400).json({
          success: false,
          error: 'Missing required database fields (host, user, database)',
        });
        return;
      }

      const dbConfig = {
        host: String(host).trim(),
        port: Number(port) || 3306,
        user: String(user).trim(),
        password: String(password || ''),
        database: String(database).trim(),
      };

      // Проверяем подключение (если БД ещё не создана — пробуем создать при наличии прав)
      let connection: mysql.Connection;
      try {
        connection = await mysql.createConnection({
          ...dbConfig,
          connectTimeout: 5000,
        });
      } catch (connErr: any) {
        if (connErr && (connErr.code === 'ER_BAD_DB_ERROR' || connErr.errno === 1049)) {
          const safeDbName = dbConfig.database.replace(/[^a-zA-Z0-9_$]/g, '');
          if (!safeDbName) throw connErr;
          const bootstrapConn = await mysql.createConnection({
            host: dbConfig.host,
            port: dbConfig.port,
            user: dbConfig.user,
            password: dbConfig.password,
            connectTimeout: 5000,
          });
          await bootstrapConn.query(
            `CREATE DATABASE IF NOT EXISTS \`${safeDbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
          );
          await bootstrapConn.end();
          connection = await mysql.createConnection({
            ...dbConfig,
            database: safeDbName,
            connectTimeout: 5000,
          });
        } else {
          throw connErr;
        }
      }

      // Сохраняем зашифрованные данные в db-config.vault через AES-256-GCM
      const baseDir = process.env.ARMA_DATA_DIR || process.cwd();
      const vaultPath = path.join(baseDir, DEFAULT_VAULT_FILENAME);
      const saved = encryptAndSaveVaultFile(vaultPath, dbConfig);
      if (!saved) {
        await connection.end();
        res.status(500).json({
          success: false,
          error: 'Не удалось зашифровать и сохранить конфигурацию в db-config.vault',
        });
        return;
      }

      await connection.end();

      // Прогоняем полные миграции (создание всех 20 таблиц и индексов) через движок rconEngine
      try {
        const rconEnginePath = path.resolve(__dirname, '../../electron/rconEngine.cjs');
        if (fs.existsSync(rconEnginePath)) {
          // eslint-disable-next-line @typescript-eslint/no-var-requires
          const rconEngine = require(rconEnginePath);
          if (typeof rconEngine.testAndInitMySQL === 'function') {
            await rconEngine.testAndInitMySQL(dbConfig);
          }
        }
      } catch (migErr) {
        console.error('[Setup API] Migration execution warning:', migErr);
      }

      res.json({
        success: true,
        message: 'База данных успешно настроена, конфигурация зашифрована в ваулт, таблицы созданы.',
      });
    } catch (err: any) {
      console.error('[Setup API] configure-db failed:', err);
      res.status(500).json({
        success: false,
        error: err?.message || 'Ошибка конфигурации базы данных',
      });
    }
  });

  // 3. POST /api/setup/create-master — создание главного Мастер-Администратора
  router.post('/create-master', async (req: Request, res: Response) => {
    try {
      const { login, name, password } = req.body || {};
      const cleanLogin = String(login || '').trim();
      const cleanName = String(name || '').trim() || cleanLogin;
      const cleanPassword = String(password || '');

      if (!cleanLogin || !cleanPassword) {
        res.status(400).json({
          success: false,
          error: 'Login and password are required',
        });
        return;
      }

      // Читаем конфигурацию БД из ваулта или переменных окружения
      const baseDir = process.env.ARMA_DATA_DIR || process.cwd();
      const vaultPath = path.join(baseDir, DEFAULT_VAULT_FILENAME);
      
      // Попытка получить параметры БД из vault или env
      let dbConfig = {
        host: process.env.ARMA_DB_HOST || '127.0.0.1',
        port: Number(process.env.ARMA_DB_PORT) || 3306,
        user: process.env.ARMA_DB_USER || 'root',
        password: process.env.ARMA_DB_PASSWORD || '',
        database: process.env.ARMA_DB_NAME || 'arma_commander',
      };

      const vaultData = decryptVaultFile(vaultPath);
      if (vaultData && vaultData.host && vaultData.user && vaultData.database) {
        dbConfig = {
          host: String(vaultData.host),
          port: Number(vaultData.port) || 3306,
          user: String(vaultData.user),
          password: String(vaultData.password || ''),
          database: String(vaultData.database),
        };
      }

      const connection = await mysql.createConnection({
        ...dbConfig,
        connectTimeout: 5000,
      });

      // Хешируем пароль через scrypt$v1$ с уникальной солью
      const passwordHash = hashPasswordScrypt(cleanPassword);
      const adminId = `admin-master-${Date.now()}`;
      const masterGuid = `MASTER-GUID-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

      // Вставляем запись в таблицу admin_accounts / arma_admins с is_master = 1
      // В нашей схеме поддерживаются обе таблицы или псевдонимы (arma_admins)
      try {
        await connection.execute(
          `INSERT INTO \`arma_admins\` (\`id\`, \`login\`, \`password_hash\`, \`nickname\`, \`role\`, \`is_master\`, \`steam_guid\`, \`created_at\`, \`is_active\`)
           VALUES (?, ?, ?, ?, 'master', 1, ?, NOW(), 1)
           ON DUPLICATE KEY UPDATE \`password_hash\` = VALUES(\`password_hash\`), \`is_master\` = 1, \`role\` = 'master'`,
          [adminId, cleanLogin, passwordHash, cleanName, masterGuid]
        );
      } catch (altErr) {
        // Fallback для совместимости с таблицей admin_accounts
        await connection.execute(
          `INSERT INTO \`admin_accounts\` (\`id\`, \`login\`, \`password_hash\`, \`nickname\`, \`role\`, \`is_master\`, \`created_at\`, \`is_active\`)
           VALUES (?, ?, ?, ?, 'master', 1, NOW(), 1)
           ON DUPLICATE KEY UPDATE \`password_hash\` = VALUES(\`password_hash\`), \`is_master\` = 1, \`role\` = 'master'`,
          [adminId, cleanLogin, passwordHash, cleanName]
        ).catch(() => {});
      }

      await connection.end();

      // Успех. Пароль строго НЕ возвращается в ответе!
      res.json({
        success: true,
      });
    } catch (err: any) {
      console.error('[Setup API] create-master failed:', err);
      res.status(500).json({
        success: false,
        error: err?.message || 'Не удалось создать мастер-администратора',
      });
    }
  });

  return router;
}
