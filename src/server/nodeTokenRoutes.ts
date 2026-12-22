/**
 * NODE TOKEN REGISTRATION & MANAGEMENT API ROUTES (Регистрация нод через токены)
 *
 * - POST /api/nodes/create-token — (только для Мастер-Администратора) принимает { name },
 *   генерирует nodeId (UUID) и token (crypto.randomBytes(32).toString('hex')),
 *   сохраняет SHA-256 хеш токена в БД MySQL (`node_tokens`) и локальный реестр (`.node-tokens.json`),
 *   возвращает { nodeId, token, serverUrl } один раз.
 */

import fs from 'fs';
import path from 'path';
import { Router, Request, Response } from 'express';
import * as crypto from 'crypto';
import { getMariaConnection, verifyAdminPermission } from '../../electron/rconEngine.cjs';

export interface RegisteredNodeTokenRecord {
  nodeId: string;
  name: string;
  tokenHash: string;
  createdBy?: string;
  createdAt: string;
}

const TOKEN_REGISTRY_FILE = path.resolve(process.cwd(), '.node-tokens.json');
const inMemoryTokenRegistry = new Map<string, RegisteredNodeTokenRecord>();

function loadTokenRegistryFromDisk(): void {
  try {
    if (fs.existsSync(TOKEN_REGISTRY_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(TOKEN_REGISTRY_FILE, 'utf8'));
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && item.nodeId && item.tokenHash) {
            inMemoryTokenRegistry.set(String(item.nodeId), {
              nodeId: String(item.nodeId),
              name: String(item.name || item.nodeId),
              tokenHash: String(item.tokenHash),
              createdBy: item.createdBy ? String(item.createdBy) : undefined,
              createdAt: String(item.createdAt || new Date().toISOString()),
            });
          }
        }
      }
    }
  } catch {
    // ignore corrupt cache
  }
}

function saveTokenRegistryToDisk(): void {
  try {
    fs.writeFileSync(
      TOKEN_REGISTRY_FILE,
      JSON.stringify(Array.from(inMemoryTokenRegistry.values()), null, 2),
      'utf8'
    );
  } catch {
    // ignore write errors
  }
}

loadTokenRegistryFromDisk();

export function listRegisteredTokenNodes(): RegisteredNodeTokenRecord[] {
  loadTokenRegistryFromDisk();
  return Array.from(inMemoryTokenRegistry.values());
}

export async function verifyNodeRegistrationToken(nodeId: string, token: string): Promise<boolean> {
  const cleanNodeId = String(nodeId || '').trim();
  const cleanToken = String(token || '').trim();
  if (!cleanNodeId) return false;

  const providedHash = cleanToken
    ? crypto.createHash('sha256').update(cleanToken).digest('hex')
    : '';

  if (!inMemoryTokenRegistry.has(cleanNodeId)) {
    loadTokenRegistryFromDisk();
  }
  const localRec = inMemoryTokenRegistry.get(cleanNodeId);
  if (localRec?.tokenHash) {
    return Boolean(providedHash) && providedHash === localRec.tokenHash;
  }

  try {
    const pool = await getMariaConnection().catch(() => null);
    if (pool) {
      const [rows]: any = await pool
        .execute('SELECT `token_hash` FROM `node_tokens` WHERE `node_id` = ? LIMIT 1', [
          cleanNodeId,
        ])
        .catch(() => [[]]);
      if (Array.isArray(rows) && rows.length > 0 && rows[0]?.token_hash) {
        return Boolean(providedHash) && providedHash === String(rows[0].token_hash);
      }
    }
  } catch {
    // ignore DB lookup error
  }

  // Legacy nodes registered before token enforcement remain allowed if no token hash was issued for this nodeId
  return true;
}

export interface NodeTokenRouterDeps {
  getCloudState?: () => any;
}

export function createNodeTokenRouter(_deps: NodeTokenRouterDeps = {}): Router {
  const router = Router();

  router.post('/create-token', async (req: Request, res: Response) => {
    try {
      const { name } = req.body || {};
      const nodeName = String(name || 'Arma Node').trim() || 'Arma Node';

      const authCheck = await verifyAdminPermission(req, req.body || {}, 'canManageNodeConfig');
      if (!authCheck.authorized) {
        res.status(403).json({
          success: false,
          error: authCheck.error || 'Forbidden: Insufficient permissions to generate node tokens',
          message:
            authCheck.error ||
            'Доступ запрещен: нет прав на настройку нод и генерацию токенов.',
        });
        return;
      }
      const resolvedCreator = String(authCheck.admin?.login || authCheck.admin?.id || 'master');

      let pool: any = null;
      try {
        pool = await getMariaConnection();
      } catch {
        pool = null;
      }

      // Генерируем nodeId (<= 50 символов для VARCHAR(50)) и секретный token
      const nodeId = `node-${crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(12).toString('hex')}`;
      const token = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
      const createdAtIso = new Date().toISOString();

      // Сохраняем в локальный реестр на диске (работает даже при offline/failover MySQL)
      loadTokenRegistryFromDisk();
      inMemoryTokenRegistry.set(nodeId, {
        nodeId,
        name: nodeName,
        tokenHash,
        createdBy: resolvedCreator,
        createdAt: createdAtIso,
      });
      saveTokenRegistryToDisk();

      // Сохраняем в MySQL (отдельная таблица node_tokens + безопасная регистрация в node_settings без порчи steam_credentials_json)
      if (pool) {
        try {
          await pool.query(`
            CREATE TABLE IF NOT EXISTS \`node_tokens\` (
              \`node_id\` VARCHAR(64) PRIMARY KEY,
              \`node_name\` VARCHAR(255) NOT NULL DEFAULT '',
              \`token_hash\` VARCHAR(128) NOT NULL,
              \`created_by\` VARCHAR(128) NULL,
              \`created_at\` DATETIME DEFAULT CURRENT_TIMESTAMP
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
          `);
          await pool.execute(
            `INSERT INTO \`node_tokens\` (\`node_id\`, \`node_name\`, \`token_hash\`, \`created_by\`)
             VALUES (?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE \`node_name\` = VALUES(\`node_name\`), \`token_hash\` = VALUES(\`token_hash\`)`,
            [nodeId, nodeName, tokenHash, resolvedCreator]
          );
          await pool
            .execute(
              `INSERT IGNORE INTO \`node_settings\` (\`node_id\`, \`steam_credentials_json\`, \`last_heartbeat\`)
               VALUES (?, NULL, NOW())`,
              [nodeId]
            )
            .catch(() => {});
        } catch (dbErr: any) {
          console.warn('[Nodes API] MySQL persist warning (kept in local token registry):', dbErr?.message || dbErr);
        }
      }

      const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
      const proto = forwardedProto || req.protocol || 'http';
      const host = String(req.headers['x-forwarded-host'] || req.get('host') || '127.0.0.1:3000')
        .split(',')[0]
        .trim();
      const serverUrl = `${proto}://${host}`;

      res.json({
        success: true,
        nodeId,
        name: nodeName,
        token,
        serverUrl,
        message: 'Токен ноды успешно сгенерирован. Сохраните его сейчас — он больше не будет показан!',
      });
    } catch (err: any) {
      console.error('[Nodes API] create-token error:', err);
      res.status(500).json({
        success: false,
        error: err?.message || 'Не удалось сгенерировать токен ноды',
      });
    }
  });

  return router;
}

