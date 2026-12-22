import fs from 'fs';
import path from 'path';
import { Router, type Request, type Response } from 'express';
import { GAME_PROFILES, type GameProfileKey } from '../types/node-protocol';
import type { NodeOrchestrator } from '../services/nodeOrchestrator';
import type { SteamUpdateChecker } from '../services/steamUpdateChecker';
import type { AutomationScheduler } from '../services/automationScheduler';
import { fetchSteamWorkshopCollection, sendDiscordWebhook } from '../services/automationScheduler';
import type {
  MySqlExecutor,
  NodeSettingsService,
  SteamCredentials,
} from '../services/nodeSettingsService';
import { listRegisteredTokenNodes } from '../server/nodeTokenRoutes';
import { verifyAdminPermission } from '../../electron/rconEngine.cjs';
import {
  redactArmaCfgSecrets,
  sanitizeNodeConfigForClient,
  sanitizeServerForClient,
} from '../../electron/modules/securityUtils.cjs';

const discoveredNodeSecretsCache = new Map<
  string,
  { rconPort: number; rconPassword: string; cachedAt: number }
>();

/**
 * Запись игрового сервера из таблицы `arma_servers`
 */
export interface ArmaServerDbRecord {
  id: string;
  name?: string;
  ip?: string;
  port?: number;
  rcon_port?: number;
  rcon_password?: string;
  node_id: string | null;
  install_path: string | null;
  mods_path: string | null;
  game_type?: string;
  is_auto_start?: boolean;
  config?: string | Record<string, any> | null;
}

/**
 * Зависимости для инициализации маршрутов оркестратора узлов
 */
export interface NodeOrchestratorRouterDeps {
  orchestrator: NodeOrchestrator;
  settingsService: NodeSettingsService;
  steamUpdateChecker?: SteamUpdateChecker;
  automationScheduler?: AutomationScheduler;
  /** Пул или подключение к MySQL для чтения таблицы arma_servers */
  db?: MySqlExecutor;
  /** Опциональная функция получения сервера по ID (если используется кастомный репозиторий) */
  getServerById?: (serverId: string) => Promise<ArmaServerDbRecord | null>;
  /** Опциональная функция получения списка всех серверов */
  getAllServers?: () => Promise<ArmaServerDbRecord[]>;
  /** Опциональная функция сохранения расширенных параметров сервера (nodeConfig) */
  saveServerNodeConfig?: (serverId: string, payload: any) => Promise<any>;
}

/**
 * Создает Express-роутер для управления игровыми серверами и узлами через NodeOrchestrator.
 * Все маршруты возвращают строгий JSON формата `{ success: boolean, message?: string, data?: any }`.
 */
export function createNodeOrchestratorRouter(deps: NodeOrchestratorRouterDeps): Router {
  const router = Router();
  const {
    orchestrator,
    settingsService,
    steamUpdateChecker,
    automationScheduler,
    db,
    getServerById,
    getAllServers,
    saveServerNodeConfig,
  } = deps;

  // Единая проверка ролей и гранулярных прав на сервер/ноду для всех маршрутов оркестратора
  router.use(async (req: Request, res: Response, next) => {
    if (req.method === 'OPTIONS') {
      return next();
    }
    const p = req.path || '';
    if (req.method === 'GET' || req.method === 'HEAD') {
      const isOrchestratorGet =
        p === '/api/mods' ||
        p === '/api/nodes' ||
        p === '/api/faster/presets' ||
        p === '/api/automation/status' ||
        /^\/api\/nodes\/[^/]+\/steamcmd-logs$/.test(p);
      if (!isOrchestratorGet) {
        return next();
      }
      try {
        const check = await verifyAdminPermission(req, {}, null);
        if (!check.authorized) {
          return res.status(check.statusCode || 401).json({
            success: false,
            error: check.error || 'Требуется авторизация администратора',
            message: check.error || 'Требуется авторизация администратора',
          });
        }
        return next();
      } catch (err: any) {
        return res.status(500).json({
          success: false,
          message: err instanceof Error ? err.message : 'Ошибка проверки прав администратора.',
        });
      }
    }
    let requiredPerm: string | string[] | null = null;
    let targetServerId = '';

    const srvMatch = p.match(/^\/api\/servers\/([^/]+)\/(.+)$/);
    if (srvMatch) {
      targetServerId = decodeURIComponent(srvMatch[1]);
      const action = srvMatch[2];
      if (action === 'stop') {
        requiredPerm = 'master_only';
      } else if (
        action === 'node-config' ||
        action === 'validate-paths' ||
        action === 'update-game' ||
        action === 'mods/update' ||
        action === 'start-hc' ||
        action === 'apply-cfg' ||
        action === 'keys/sync' ||
        action === 'workshop/purge' ||
        action === 'logs/delete'
      ) {
        requiredPerm = 'canManageNodeConfig';
      } else if (action === 'test-discord') {
        requiredPerm = ['canManageNodeConfig', 'canManageTasks'];
      } else {
        requiredPerm = ['canControlNodes', 'canManageNodeConfig'];
      }
    } else if (p === '/api/nodes/sync-batch') {
      // Node-to-Hub batch sync authenticates using nodeId + token inside handleBatchSyncHttp
      return next();
    } else if (p === '/api/nodes/batch-command' || p === '/api/servers/batch-action') {
      requiredPerm = ['canControlNodes', 'canManageNodeConfig'];
    } else if (/^\/api\/nodes\/[^/]+\/(steam-credentials|steam-guard|firewall|attach-server|install-server)$/.test(p)) {
      requiredPerm = ['canManageNodeConfig', 'canManageServers'];
    } else if (/^\/api\/nodes\/[^/]+\/(diagnostics|discover-servers)$/.test(p)) {
      requiredPerm = ['canControlNodes', 'canManageNodeConfig', 'canManageServers'];
    } else if (p.startsWith('/api/mods') || p === '/api/workshop/collection') {
      requiredPerm = ['canControlNodes', 'canManageNodeConfig'];
    } else if (p.startsWith('/api/faster/presets')) {
      requiredPerm = ['canManageNodeConfig', 'canManageTasks'];
    }

    if (!requiredPerm) {
      return next();
    }

    try {
      const check = await verifyAdminPermission(req, req.body || {}, requiredPerm, targetServerId);
      if (!check.authorized) {
        return res.status(403).json({
          success: false,
          error:
            requiredPerm === 'master_only'
              ? 'Выключать и останавливать сервер может только Главный (Мастер) администратор.'
              : check.error || 'Недостаточно прав доступа',
          message:
            requiredPerm === 'master_only'
              ? 'Выключать и останавливать сервер может только Главный (Мастер) администратор.'
              : check.error || 'Недостаточно прав доступа для управления нодой или сервером.',
        });
      }
      return next();
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка проверки прав администратора.',
      });
    }
  });

  /** Резервное локальное хранилище модов и конфигов серверов при отсутствии активной БД */
  const inMemoryModsFallback = new Map<
    string,
    {
      id: string;
      name: string;
      modType: string;
      workshopId: string;
      lastSteamUpdate: number;
      is_update_available: boolean;
    }
  >();
  const inMemoryNodeConfigs = new Map<string, any>();
  const presetsFilePath = path.resolve(process.cwd(), '.server-presets.json');
  const inMemoryPresets = new Map<string, any>();

  // Загружаем сохраненные серверные пресеты с диска (чтобы не терялись при рестарте сервера)
  try {
    if (fs.existsSync(presetsFilePath)) {
      const parsedPresets = JSON.parse(fs.readFileSync(presetsFilePath, 'utf8'));
      if (Array.isArray(parsedPresets)) {
        for (const p of parsedPresets) {
          if (p && p.id) inMemoryPresets.set(String(p.id), p);
        }
      }
    }
  } catch {
    // ignore corrupt cache file
  }

  function persistPresetsToDisk(): void {
    try {
      fs.writeFileSync(
        presetsFilePath,
        JSON.stringify(Array.from(inMemoryPresets.values()), null, 2),
        'utf8'
      );
    } catch {
      // ignore write errors
    }
  }

  /**
   * Вспомогательная функция получения записи сервера из БД MySQL (`arma_servers`) по `id`.
   */
  async function resolveServerRecord(serverId: string): Promise<ArmaServerDbRecord | null> {
    const cleanId = serverId.trim();
    if (!cleanId) return null;

    if (typeof getServerById === 'function') {
      const customRecord = await getServerById(cleanId);
      if (customRecord) return customRecord;
    }

    if (!db) {
      return null;
    }

    try {
      const [rows] = await db.query<ArmaServerDbRecord[]>(
        `SELECT \`id\`, \`name\`, \`ip\`, \`port\`, \`rcon_port\`, \`rcon_password\`,
                \`node_id\`, \`install_path\`, \`mods_path\`, \`game_type\`, \`is_auto_start\`, \`config\`
         FROM \`arma_servers\`
         WHERE \`id\` = ?
         LIMIT 1`,
        [cleanId]
      );

      if (Array.isArray(rows) && rows.length > 0) {
        return rows[0];
      }
    } catch {
      // Fallback safely when SQL schema is not migrated yet or db stub is inactive
    }

    return null;
  }

  function extractMergedServerConfig(server: ArmaServerDbRecord | null): Record<string, any> {
    if (!server) return {};
    let parsedConfig: Record<string, any> = {};
    if (typeof server.config === 'string' && server.config.trim()) {
      try {
        parsedConfig = JSON.parse(server.config);
      } catch {
        parsedConfig = {};
      }
    } else if (server.config && typeof server.config === 'object') {
      parsedConfig = server.config;
    }
    const inMemCfg = inMemoryNodeConfigs.get(server.id) || {};
    return { ...parsedConfig, ...inMemCfg };
  }

  /**
   * 1. POST /api/servers/:id/start
   * Достает node_id сервера из БД и вызывает sendCommandToNode(node_id, 'start_server', serverConfig).
   */
  router.post('/api/servers/:id/start', async (req: Request, res: Response) => {
    try {
      const serverId = String(req.params.id || '').trim();
      const server = await resolveServerRecord(serverId);

      if (!server) {
        return res.status(404).json({
          success: false,
          message: `Сервер с ID "${serverId}" не найден в базе данных.`,
          data: null,
        });
      }

      const nodeId = String(server.node_id || req.body?.nodeId || '').trim();
      if (!nodeId) {
        return res.status(400).json({
          success: false,
          message: `Для сервера "${serverId}" не привязан узел (node_id).`,
          data: null,
        });
      }

      const mergedCfg = extractMergedServerConfig(server);

      const serverConfig = {
        serverId: server.id,
        id: server.id,
        name: server.name,
        ip: req.body?.ip ?? server.ip,
        port: req.body?.port ?? mergedCfg.port ?? server.port ?? 2302,
        queryPort: req.body?.queryPort ?? mergedCfg.queryPort,
        rconPort: req.body?.rconPort ?? mergedCfg.rconPort ?? server.rcon_port ?? 2306,
        rconPassword: req.body?.rconPassword ?? mergedCfg.rconPassword ?? server.rcon_password ?? '',
        installPath: req.body?.installPath ?? mergedCfg.installPath ?? server.install_path ?? '',
        modsPath: req.body?.modsPath ?? mergedCfg.modsPath ?? server.mods_path ?? '',
        gameType: req.body?.gameType ?? mergedCfg.gameType ?? server.game_type ?? 'arma3',
        configFile: req.body?.configFile ?? mergedCfg.configFile,
        basicCfgFile: req.body?.basicCfgFile ?? mergedCfg.basicCfgFile,
        profilesPath: req.body?.profilesPath ?? mergedCfg.profilesPath,
        bePath: req.body?.bePath ?? mergedCfg.bePath,
        mods: req.body?.mods ?? mergedCfg.mods ?? [],
        serverMods: req.body?.serverMods ?? mergedCfg.serverMods ?? [],
        extraArgs: req.body?.extraArgs ?? mergedCfg.extraArgs ?? [],
        creatorDlcs: req.body?.creatorDlcs ?? mergedCfg.creatorDlcs ?? [],
        processPriority: req.body?.processPriority ?? mergedCfg.processPriority,
        serverCpuAffinity: req.body?.serverCpuAffinity ?? mergedCfg.serverCpuAffinity,
        hcCpuAffinity: req.body?.hcCpuAffinity ?? mergedCfg.hcCpuAffinity,
        rawOverrides: req.body?.rawOverrides ?? mergedCfg.rawOverrides,
        scheduler: req.body?.scheduler ?? mergedCfg.scheduler,
        discordWebhook: req.body?.discordWebhook ?? mergedCfg.discordWebhook,
        detailedSettings: req.body?.detailedSettings ?? mergedCfg.detailedSettings,
        basicCfgSettings: req.body?.basicCfgSettings ?? mergedCfg.basicCfgSettings,
        difficultySettings: req.body?.difficultySettings ?? mergedCfg.difficultySettings,
        missions: req.body?.missions ?? mergedCfg.missions,
        cliFlags: req.body?.cliFlags ?? mergedCfg.cliFlags,
      };

      const result = await orchestrator.sendCommandToNode(
        nodeId,
        'start_server',
        serverConfig
      );

      return res.status(result.success ? 200 : 500).json({
        success: result.success,
        message: result.message || (result.success ? 'Сервер запущен.' : 'Ошибка запуска сервера.'),
        data: result.data ?? null,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Внутренняя ошибка при запуске сервера.',
        data: null,
      });
    }
  });

  /**
   * 2. POST /api/servers/:id/stop
   * Достает node_id сервера из БД и вызывает sendCommandToNode(node_id, 'stop_server', ...).
   */
  router.post('/api/servers/:id/stop', async (req: Request, res: Response) => {
    try {
      const serverId = String(req.params.id || '').trim();
      const server = await resolveServerRecord(serverId);

      if (!server) {
        return res.status(404).json({
          success: false,
          message: `Сервер с ID "${serverId}" не найден в базе данных.`,
          data: null,
        });
      }

      const nodeId = String(server.node_id || req.body?.nodeId || '').trim();
      if (!nodeId) {
        return res.status(400).json({
          success: false,
          message: `Для сервера "${serverId}" не привязан узел (node_id).`,
          data: null,
        });
      }

      const result = await orchestrator.sendCommandToNode(nodeId, 'stop_server', {
        serverId: server.id,
        id: server.id,
        ...req.body,
      });

      return res.status(result.success ? 200 : 500).json({
        success: result.success,
        message:
          result.message || (result.success ? 'Сервер остановлен.' : 'Ошибка остановки сервера.'),
        data: result.data ?? null,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Внутренняя ошибка при остановке сервера.',
        data: null,
      });
    }
  });

  /**
   * 2b. POST /api/servers/:id/restart
   * Достает node_id сервера из БД и вызывает sendCommandToNode(node_id, 'restart_server', ...).
   */
  router.post('/api/servers/:id/restart', async (req: Request, res: Response) => {
    try {
      const serverId = String(req.params.id || '').trim();
      const server = await resolveServerRecord(serverId);

      if (!server) {
        return res.status(404).json({
          success: false,
          message: `Сервер с ID "${serverId}" не найден в базе данных.`,
          data: null,
        });
      }

      const nodeId = String(server.node_id || req.body?.nodeId || '').trim();
      if (!nodeId) {
        return res.status(400).json({
          success: false,
          message: `Для сервера "${serverId}" не привязан узел (node_id).`,
          data: null,
        });
      }

      const mergedCfg = extractMergedServerConfig(server);

      const result = await orchestrator.sendCommandToNode(nodeId, 'restart_server', {
        serverId: server.id,
        id: server.id,
        name: server.name,
        ip: req.body?.ip ?? server.ip,
        port: req.body?.port ?? mergedCfg.port ?? server.port ?? 2302,
        queryPort: req.body?.queryPort ?? mergedCfg.queryPort,
        rconPort: req.body?.rconPort ?? mergedCfg.rconPort ?? server.rcon_port ?? 2306,
        rconPassword: req.body?.rconPassword ?? mergedCfg.rconPassword ?? server.rcon_password ?? '',
        installPath: req.body?.installPath ?? mergedCfg.installPath ?? server.install_path ?? '',
        modsPath: req.body?.modsPath ?? mergedCfg.modsPath ?? server.mods_path ?? '',
        gameType: req.body?.gameType ?? mergedCfg.gameType ?? server.game_type ?? 'arma3',
        configFile: req.body?.configFile ?? mergedCfg.configFile,
        basicCfgFile: req.body?.basicCfgFile ?? mergedCfg.basicCfgFile,
        profilesPath: req.body?.profilesPath ?? mergedCfg.profilesPath,
        bePath: req.body?.bePath ?? mergedCfg.bePath,
        mods: req.body?.mods ?? mergedCfg.mods ?? [],
        serverMods: req.body?.serverMods ?? mergedCfg.serverMods ?? [],
        extraArgs: req.body?.extraArgs ?? mergedCfg.extraArgs ?? [],
        creatorDlcs: req.body?.creatorDlcs ?? mergedCfg.creatorDlcs ?? [],
        processPriority: req.body?.processPriority ?? mergedCfg.processPriority,
        serverCpuAffinity: req.body?.serverCpuAffinity ?? mergedCfg.serverCpuAffinity,
        hcCpuAffinity: req.body?.hcCpuAffinity ?? mergedCfg.hcCpuAffinity,
        rawOverrides: req.body?.rawOverrides ?? mergedCfg.rawOverrides,
        scheduler: req.body?.scheduler ?? mergedCfg.scheduler,
        discordWebhook: req.body?.discordWebhook ?? mergedCfg.discordWebhook,
        detailedSettings: req.body?.detailedSettings ?? mergedCfg.detailedSettings,
        basicCfgSettings: req.body?.basicCfgSettings ?? mergedCfg.basicCfgSettings,
        difficultySettings: req.body?.difficultySettings ?? mergedCfg.difficultySettings,
        missions: req.body?.missions ?? mergedCfg.missions,
        cliFlags: req.body?.cliFlags ?? mergedCfg.cliFlags,
      });

      return res.status(result.success ? 200 : 500).json({
        success: result.success,
        message:
          result.message ||
          (result.success ? 'Сервер успешно перезапущен.' : 'Ошибка перезапуска сервера.'),
        data: result.data ?? null,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message:
          err instanceof Error ? err.message : 'Внутренняя ошибка при перезапуске сервера.',
        data: null,
      });
    }
  });

  /**
   * 3. POST /api/servers/:id/validate-paths
   * Принимает { installPath, modsPath } и отправляет команду validate_paths на ноду.
   */
  router.post('/api/servers/:id/validate-paths', async (req: Request, res: Response) => {
    try {
      const serverId = String(req.params.id || '').trim();
      const server = await resolveServerRecord(serverId);

      const nodeId = String(req.body?.nodeId ?? server?.node_id ?? '').trim();
      if (!nodeId) {
        return res.status(400).json({
          success: false,
          message: `Для сервера "${serverId}" не указан node_id.`,
          data: null,
        });
      }

      const installPath = String(req.body?.installPath ?? server?.install_path ?? '').trim();
      const modsPath = String(req.body?.modsPath ?? server?.mods_path ?? '').trim();
      const gameType = String(req.body?.gameType ?? server?.game_type ?? 'arma3').trim();

      if (!installPath) {
        return res.status(400).json({
          success: false,
          message: 'Необходимо передать installPath для проверки путей.',
          data: null,
        });
      }

      const result = await orchestrator.sendCommandToNode(nodeId, 'validate_paths', {
        serverId,
        installPath,
        modsPath,
        gameType,
      });

      return res.status(result.success ? 200 : 400).json({
        success: result.success,
        message:
          result.message ||
          (result.success ? 'Пути сервера валидны.' : 'Проверка путей не пройдена.'),
        data: result.data ?? null,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка валидации путей на узле.',
        data: null,
      });
    }
  });

  /**
   * 4. POST /api/servers/:id/mods/update
   * Отправляет команду update_mods на ноду (с подгрузкой зашифрованных учетных данных Steam из NodeSettingsService).
   */
  router.post('/api/servers/:id/mods/update', async (req: Request, res: Response) => {
    try {
      const serverId = String(req.params.id || '').trim();
      const server = await resolveServerRecord(serverId);

      if (!server && !req.body?.nodeId) {
        return res.status(404).json({
          success: false,
          message: `Сервер с ID "${serverId}" не найден в базе данных.`,
          data: null,
        });
      }

      const nodeId = String(server?.node_id ?? req.body?.nodeId ?? '').trim();
      if (!nodeId) {
        return res.status(400).json({
          success: false,
          message: `Для сервера "${serverId}" не привязан узел (node_id).`,
          data: null,
        });
      }

      // Получаем расшифрованные учетные данные SteamCMD из кэша Map или БД
      const steamCredentials = await settingsService.getCredentials(nodeId);
      const mergedCfg = extractMergedServerConfig(server);

      const updatePayload = {
        serverId,
        installPath: req.body?.installPath ?? mergedCfg.installPath ?? server?.install_path ?? '',
        modsPath: req.body?.modsPath ?? mergedCfg.modsPath ?? server?.mods_path ?? '',
        gameType: req.body?.gameType ?? mergedCfg.gameType ?? server?.game_type ?? 'arma3',
        mods: req.body?.mods ?? mergedCfg.mods ?? [],
        workshopIds: req.body?.workshopIds ?? [],
        linkMode: req.body?.linkMode ?? mergedCfg.modLinkMode ?? 'junction',
        cleanupUnusedKeys:
          req.body?.cleanupUnusedKeys !== undefined
            ? Boolean(req.body.cleanupUnusedKeys)
            : Boolean(mergedCfg.cleanupUnusedKeys),
        steamGuardCode: req.body?.steamGuardCode
          ? String(req.body.steamGuardCode).trim()
          : undefined,
        steamCredentials,
      };

      const result = await orchestrator.sendCommandToNode(
        nodeId,
        'update_mods',
        updatePayload
      );

      // После успешного обновления модов на ноде сбрасываем флаг is_update_available в БД
      if (result.success && db) {
        try {
          const modIds: string[] = Array.isArray(req.body?.modIds)
            ? req.body.modIds.map((id: any) => String(id).trim()).filter(Boolean)
            : [];
          if (modIds.length > 0) {
            const placeholders = modIds.map(() => '?').join(', ');
            await db.query(
              `UPDATE \`arma_mods\` SET \`is_update_available\` = FALSE WHERE \`id\` IN (${placeholders})`,
              modIds
            );
          } else {
            await db.query(`UPDATE \`arma_mods\` SET \`is_update_available\` = FALSE`);
          }
        } catch {
          // Игнорируем ошибку БД если таблица еще не создана
        }
      }

      return res.status(result.success ? 200 : 500).json({
        success: result.success,
        message:
          result.message ||
          (result.success ? 'Моды успешно обновлены.' : 'Ошибка обновления модов.'),
        data: result.data ?? null,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка отправки команды update_mods.',
        data: null,
      });
    }
  });

  /**
   * 4b. GET /api/mods
   * Возвращает список модов из БД arma_mods (включая статус is_update_available).
   */
  router.get('/api/mods', async (_req: Request, res: Response) => {
    try {
      if (!db) {
        return res.status(200).json({
          success: true,
          message: 'Список модов получен.',
          data: [],
        });
      }

      const rows =
        db
          ? await db
              .query<any[]>(
                `SELECT \`id\`, \`name\`, \`mod_type\`, \`workshop_id\`, \`last_steam_update\`, \`is_update_available\`
                 FROM \`arma_mods\`
                 ORDER BY \`is_update_available\` DESC, \`name\` ASC`
              )
              .then(([r]) => r)
              .catch(() => [])
          : [];

      const dbList = Array.isArray(rows)
        ? rows.map((row) => ({
            id: String(row.id),
            name: String(row.name || row.id),
            modType: String(row.mod_type || 'workshop'),
            workshopId: row.workshop_id ? String(row.workshop_id) : '',
            lastSteamUpdate: Number(row.last_steam_update || 0),
            is_update_available: Boolean(row.is_update_available),
          }))
        : [];

      const normalized =
        dbList.length > 0 ? dbList : Array.from(inMemoryModsFallback.values());

      return res.status(200).json({
        success: true,
        message: `Загружено модов: ${normalized.length}`,
        data: normalized,
      });
    } catch (err: any) {
      return res.status(200).json({
        success: true,
        message: 'Таблица модов пока не инициализирована.',
        data: Array.from(inMemoryModsFallback.values()),
      });
    }
  });

  /**
   * 5. POST /api/nodes/:nodeId/steam-credentials
   * Сохраняет логин, пароль и apiKey для SteamCMD через NodeSettingsService (AES-256-GCM + кэш Map).
   */
  router.post('/api/nodes/:nodeId/steam-credentials', async (req: Request, res: Response) => {
    try {
      const nodeId = String(req.params.nodeId || '').trim();
      if (!nodeId) {
        return res.status(400).json({
          success: false,
          message: 'Не указан идентификатор узла (nodeId).',
          data: null,
        });
      }

      const credentials: SteamCredentials = {
        login: String(req.body?.login ?? '').trim(),
        password: String(req.body?.password ?? ''),
        apiKey: String(req.body?.apiKey ?? '').trim(),
      };

      if (!credentials.login) {
        return res.status(400).json({
          success: false,
          message: 'Поле login обязательно для сохранения учетных данных SteamCMD.',
          data: null,
        });
      }

      await settingsService.saveCredentials(nodeId, credentials);

      return res.status(200).json({
        success: true,
        message: `Учетные данные SteamCMD для узла "${nodeId}" зашифрованы (AES-256-GCM) и сохранены.`,
        data: {
          nodeId,
          login: credentials.login,
          hasPassword: Boolean(credentials.password),
          hasApiKey: Boolean(credentials.apiKey),
        },
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message:
          err instanceof Error
            ? err.message
            : 'Ошибка сохранения учетных данных SteamCMD.',
        data: null,
      });
    }
  });

  /**
   * 6. GET /api/nodes
   * Возвращает список всех подключенных и известных узлов (нод) с телеметрией CPU/RAM/Uptime.
   */
  router.get('/api/nodes', async (_req: Request, res: Response) => {
    try {
      const connectedNodes = orchestrator.getConnectedNodesSummary();
      const nodesById = new Map<string, any>();

      for (const n of connectedNodes) {
        const creds = await settingsService.getCredentials(n.nodeId).catch(() => null);
        nodesById.set(n.nodeId, {
          nodeId: n.nodeId,
          connected: n.connected,
          cpuLoad: n.status?.cpuLoad ?? 0,
          ramUsage: n.status?.ramUsage ?? 0,
          uptime: n.status?.uptime ?? 0,
          activeServers: n.status?.activeServers ?? [],
          hasSteamCredentials: Boolean(creds?.login),
        });
      }

      const serversList = getAllServers ? await getAllServers().catch(() => []) : [];
      for (const srv of serversList) {
        const nId = String(srv.node_id || '').trim();
        if (nId && !nodesById.has(nId)) {
          const creds = await settingsService.getCredentials(nId).catch(() => null);
          nodesById.set(nId, {
            nodeId: nId,
            connected: orchestrator.isNodeConnected(nId),
            cpuLoad: 0,
            ramUsage: 0,
            uptime: 0,
            activeServers: [],
            hasSteamCredentials: Boolean(creds?.login),
          });
        }
      }

      if (db) {
        try {
          const [settingRows] = await db.query<any[]>(
            'SELECT `node_id` FROM `node_settings`'
          );
          if (Array.isArray(settingRows)) {
            for (const row of settingRows) {
              const nId = String(row.node_id || '').trim();
              if (nId && !nodesById.has(nId)) {
                const creds = await settingsService.getCredentials(nId).catch(() => null);
                nodesById.set(nId, {
                  nodeId: nId,
                  connected: orchestrator.isNodeConnected(nId),
                  cpuLoad: 0,
                  ramUsage: 0,
                  uptime: 0,
                  activeServers: [],
                  hasSteamCredentials: Boolean(creds?.login),
                });
              }
            }
          }
        } catch {
          // ignore if node_settings doesn't exist yet
        }
      }

      for (const reg of listRegisteredTokenNodes()) {
        if (reg.nodeId && !nodesById.has(reg.nodeId)) {
          const creds = await settingsService.getCredentials(reg.nodeId).catch(() => null);
          nodesById.set(reg.nodeId, {
            nodeId: reg.nodeId,
            connected: orchestrator.isNodeConnected(reg.nodeId),
            cpuLoad: 0,
            ramUsage: 0,
            uptime: 0,
            activeServers: [],
            hasSteamCredentials: Boolean(creds?.login),
            steamLogin: creds?.login || '',
          });
        }
      }

      return res.status(200).json({
        success: true,
        message: `Найдено узлов: ${nodesById.size}`,
        data: Array.from(nodesById.values()),
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка получения списка узлов.',
        data: [],
      });
    }
  });

  /**
   * 7. POST /api/servers/:id/check-game-updates
   * Проверяет актуальность версии игры на Steam и локальный билд на привязанной ноде.
   */
  router.post('/api/servers/:id/check-game-updates', async (req: Request, res: Response) => {
    try {
      const serverId = String(req.params.id || '').trim();
      const server = await resolveServerRecord(serverId);

      const rawGameType = String(
        req.body?.gameType ?? server?.game_type ?? 'arma3'
      ).toLowerCase();
      const profileKey: GameProfileKey = rawGameType.includes('arma2') || rawGameType.includes('arma 2')
        ? 'arma2oa'
        : 'arma3';
      const profile = GAME_PROFILES[profileKey];
      const nodeId = String(req.body?.nodeId ?? server?.node_id ?? '').trim();
      const installPath = String(req.body?.installPath ?? server?.install_path ?? '').trim();

      let steamApiCheck: any = null;
      try {
        const steamResp = await fetch(
          `https://api.steampowered.com/ISteamApps/UpToDateCheck/v1/?appid=${profile.steamAppId}&version=0`
        );
        if (steamResp.ok) {
          const steamJson = await steamResp.json();
          steamApiCheck = steamJson?.response ?? null;
        }
      } catch {
        // ignore external Steam timeout
      }

      let nodeCheck: any = null;
      const nodeOnline = Boolean(nodeId && orchestrator.isNodeConnected(nodeId));
      if (nodeOnline) {
        try {
          const cmdRes = await orchestrator.sendCommandToNode(nodeId, 'check_game_updates', {
            serverId,
            installPath,
            gameType: profileKey,
          });
          nodeCheck = cmdRes.data ?? { message: cmdRes.message };
        } catch (err: any) {
          nodeCheck = { error: err instanceof Error ? err.message : String(err) };
        }
      }

      return res.status(200).json({
        success: true,
        message: nodeOnline
          ? `Проверка обновлений игры (AppID ${profile.steamAppId}) выполнена через узел "${nodeId}" и Steam API.`
          : `Проверка Steam API для AppID ${profile.steamAppId} выполнена (узел "${nodeId || 'не указан'}" сейчас офлайн).`,
        data: {
          serverId,
          nodeId,
          nodeOnline,
          gameType: profileKey,
          steamAppId: profile.steamAppId,
          expectedExe: profile.serverExe,
          steamApi: steamApiCheck,
          nodeLocal: nodeCheck,
          checkedAt: new Date().toISOString(),
        },
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message:
          err instanceof Error
            ? err.message
            : 'Ошибка проверки обновлений игры.',
        data: null,
      });
    }
  });

  /**
   * 8. POST /api/mods/check-updates и POST /api/servers/:id/check-mods-updates
   * Запускает проверку обновлений Workshop-модов через SteamUpdateChecker и опрашивает ноду (если онлайн).
   */
  const handleCheckModsUpdates = async (req: Request, res: Response) => {
    try {
      const serverId = String(req.params.id || '').trim();
      const server = serverId ? await resolveServerRecord(serverId) : null;
      const nodeId = String(req.body?.nodeId ?? server?.node_id ?? '').trim();

      const summary = steamUpdateChecker
        ? await steamUpdateChecker.checkForUpdates()
        : { checkedCount: 0, updatedCount: 0, alertedMods: [], errors: [] };

      let nodeModsData: any = null;
      if (nodeId && orchestrator.isNodeConnected(nodeId)) {
        try {
          const nodeRes = await orchestrator.sendCommandToNode(nodeId, 'check_mods_updates', {
            serverId,
            installPath: req.body?.installPath ?? server?.install_path ?? '',
            modsPath: req.body?.modsPath ?? server?.mods_path ?? '',
          });
          nodeModsData = nodeRes.data ?? null;
        } catch {
          // ignore node offline race
        }
      }

      return res.status(200).json({
        success: true,
        message:
          summary.updatedCount > 0
            ? `Проверено модов: ${summary.checkedCount}. Обнаружено обновлений: ${summary.updatedCount}.`
            : `Проверено модов: ${summary.checkedCount}. Новых обновлений в Steam Workshop не обнаружено.`,
        data: {
          ...summary,
          nodeLocal: nodeModsData,
          checkedAt: new Date().toISOString(),
        },
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message:
          err instanceof Error ? err.message : 'Ошибка проверки обновлений модов.',
        data: null,
      });
    }
  };
  router.post('/api/mods/check-updates', handleCheckModsUpdates);
  router.post('/api/servers/:id/check-mods-updates', handleCheckModsUpdates);

  /**
   * 9. POST /api/servers/:id/update-game
   * Запускает обновление файлов игрового сервера через SteamCMD на ноде (для Старшего/Мастер администратора).
   */
  router.post('/api/servers/:id/update-game', async (req: Request, res: Response) => {
    try {
      const serverId = String(req.params.id || '').trim();
      const server = await resolveServerRecord(serverId);
      const nodeId = String(req.body?.nodeId ?? server?.node_id ?? '').trim();

      if (!nodeId) {
        return res.status(400).json({
          success: false,
          message: `Для сервера "${serverId}" не привязан узел (node_id).`,
          data: null,
        });
      }

      const installPath = String(req.body?.installPath ?? server?.install_path ?? '').trim();
      if (!installPath) {
        return res.status(400).json({
          success: false,
          message: 'Не указан путь установки сервера (installPath) для обновления через SteamCMD.',
          data: null,
        });
      }

      const steamCredentials = await settingsService.getCredentials(nodeId);
      const mergedCfg = extractMergedServerConfig(server);
      const result = await orchestrator.sendCommandToNode(nodeId, 'update_game', {
        serverId,
        installPath,
        gameType: req.body?.gameType ?? mergedCfg.gameType ?? server?.game_type ?? 'arma3',
        branch: req.body?.branch ?? mergedCfg.steamBranch ?? 'public',
        branchPassword: req.body?.branchPassword ?? mergedCfg.steamBranchPassword ?? undefined,
        validate:
          req.body?.validate !== undefined
            ? Boolean(req.body.validate)
            : mergedCfg.steamValidateFiles !== false,
        steamGuardCode: req.body?.steamGuardCode
          ? String(req.body.steamGuardCode).trim()
          : undefined,
        steamCredentials,
      });

      return res.status(result.success ? 200 : 500).json({
        success: result.success,
        message:
          result.message ||
          (result.success ? 'Файлы игрового сервера обновлены.' : 'Ошибка обновления сервера.'),
        data: result.data ?? null,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message:
          err instanceof Error ? err.message : 'Ошибка отправки команды обновления сервера.',
        data: null,
      });
    }
  });

  /**
   * 10. PUT /api/servers/:id/node-config
   * Сохраняет все параметры сервера и привязки к ноде (installPath, modsPath, порты, моды, extraArgs, HC, автостарт).
   */
  router.put('/api/servers/:id/node-config', async (req: Request, res: Response) => {
    try {
      const serverId = String(req.params.id || '').trim();
      if (!serverId) {
        return res.status(400).json({
          success: false,
          message: 'Не указан идентификатор сервера.',
          data: null,
        });
      }

      const server = await resolveServerRecord(serverId);
      const existingMerged = extractMergedServerConfig(server);

      const body = req.body || {};
      const nodeId = String(body.nodeId ?? existingMerged.nodeId ?? server?.node_id ?? '').trim();
      const installPath = String(body.installPath ?? existingMerged.installPath ?? server?.install_path ?? '').trim();
      const modsPath = String(body.modsPath ?? existingMerged.modsPath ?? server?.mods_path ?? '').trim();
      const gameType = String(body.gameType ?? existingMerged.gameType ?? server?.game_type ?? 'arma3').trim();
      const isAutoStart = body.isAutoStart !== undefined ? body.isAutoStart !== false : existingMerged.isAutoStart !== false;
      const detailedSettings =
        body.detailedSettings && typeof body.detailedSettings === 'object'
          ? body.detailedSettings
          : existingMerged.detailedSettings;

      const basicCfgSettings =
        body.basicCfgSettings && typeof body.basicCfgSettings === 'object'
          ? body.basicCfgSettings
          : existingMerged.basicCfgSettings;
      const difficultySettings =
        body.difficultySettings && typeof body.difficultySettings === 'object'
          ? body.difficultySettings
          : existingMerged.difficultySettings;
      const missions = Array.isArray(body.missions)
        ? body.missions
        : existingMerged.missions || [];
      const cliFlags =
        body.cliFlags && typeof body.cliFlags === 'object'
          ? body.cliFlags
          : existingMerged.cliFlags;

      const incomingRconPortNum = Number(body.rconPort);
      const resolvedRconPort =
        (incomingRconPortNum > 0 ? incomingRconPortNum : 0) ||
        (Number(existingMerged.rconPort) > 0 ? Number(existingMerged.rconPort) : 0) ||
        (Number(server?.rcon_port) > 0 ? Number(server?.rcon_port) : 0) ||
        2306;
      const incomingRconPassword =
        typeof body.rconPassword === 'string' && body.rconPassword.trim()
          ? String(body.rconPassword)
          : typeof detailedSettings?.rconPassword === 'string' && detailedSettings.rconPassword.trim()
          ? String(detailedSettings.rconPassword)
          : '';
      const resolvedRconPassword =
        incomingRconPassword || existingMerged.rconPassword || server?.rcon_password || undefined;

      // Preserve existing write-only passwords in detailedSettings when omitted by client
      if (detailedSettings && typeof detailedSettings === 'object' && existingMerged.detailedSettings) {
        for (const secretField of ['rconPassword', 'serverPassword', 'adminPassword', 'serverCommandPassword']) {
          if (!detailedSettings[secretField] && existingMerged.detailedSettings[secretField]) {
            detailedSettings[secretField] = existingMerged.detailedSettings[secretField];
          }
        }
      }

      const incomingRawOverrides =
        body.rawOverrides && typeof body.rawOverrides === 'object'
          ? { ...(existingMerged.rawOverrides || {}), ...body.rawOverrides }
          : existingMerged.rawOverrides;
      if (
        incomingRawOverrides &&
        typeof incomingRawOverrides.serverCfgText === 'string' &&
        incomingRawOverrides.serverCfgText.includes('***') &&
        existingMerged.rawOverrides?.serverCfgText
      ) {
        incomingRawOverrides.serverCfgText = existingMerged.rawOverrides.serverCfgText;
      }

      const incomingDiscordWebhook =
        body.discordWebhook && typeof body.discordWebhook === 'object'
          ? {
              ...(existingMerged.discordWebhook || {}),
              ...body.discordWebhook,
              webhookUrl:
                body.discordWebhook.webhookUrl ||
                existingMerged.discordWebhook?.webhookUrl ||
                '',
            }
          : existingMerged.discordWebhook;

      const configObject = {
        nodeId,
        gameType: gameType.toLowerCase().includes('arma2') ? 'arma2oa' : 'arma3',
        installPath,
        modsPath,
        port: Number(body.port ?? existingMerged.port ?? server?.port) || 2302,
        queryPort: body.queryPort ?? existingMerged.queryPort ? Number(body.queryPort ?? existingMerged.queryPort) : undefined,
        rconPort: resolvedRconPort,
        rconPassword: resolvedRconPassword,
        configFile: body.configFile !== undefined ? String(body.configFile).trim() : existingMerged.configFile || 'server.cfg',
        basicCfgFile: body.basicCfgFile !== undefined ? String(body.basicCfgFile).trim() : existingMerged.basicCfgFile || 'basic.cfg',
        profilesPath: body.profilesPath !== undefined ? String(body.profilesPath).trim() : existingMerged.profilesPath || 'profiles',
        bePath: body.bePath !== undefined ? String(body.bePath).trim() : existingMerged.bePath || 'battleye',
        mods: Array.isArray(body.mods) ? body.mods : existingMerged.mods || [],
        serverMods: Array.isArray(body.serverMods) ? body.serverMods : existingMerged.serverMods || [],
        extraArgs: Array.isArray(body.extraArgs) ? body.extraArgs : existingMerged.extraArgs || [],
        headlessClientsCount: Number(
          body.headlessClientsCount ??
            detailedSettings?.headlessClientsToLaunch ??
            existingMerged.headlessClientsCount ??
            0
        ),
        hcMods: Array.isArray(body.hcMods) ? body.hcMods : existingMerged.hcMods || [],
        isAutoStart,
        autoRestart: body.autoRestart !== undefined ? body.autoRestart !== false : existingMerged.autoRestart !== false,
        maxPlayers: Number(
          body.maxPlayers ??
            detailedSettings?.playerLimit ??
            existingMerged.maxPlayers ??
            64
        ),
        steamBranch: body.steamBranch ?? existingMerged.steamBranch ?? 'public',
        steamBranchPassword:
          body.steamBranchPassword || existingMerged.steamBranchPassword || '',
        steamValidateFiles: body.steamValidateFiles !== undefined ? body.steamValidateFiles !== false : existingMerged.steamValidateFiles !== false,
        additionalModPaths: Array.isArray(body.additionalModPaths)
          ? body.additionalModPaths
          : existingMerged.additionalModPaths || [],
        modLinkMode: body.modLinkMode === 'copy' ? 'copy' : existingMerged.modLinkMode || 'junction',
        cleanupUnusedKeys:
          body.cleanupUnusedKeys !== undefined
            ? Boolean(body.cleanupUnusedKeys)
            : Boolean(existingMerged.cleanupUnusedKeys),
        creatorDlcs: Array.isArray(body.creatorDlcs)
          ? body.creatorDlcs
          : existingMerged.creatorDlcs || [],
        processPriority: body.processPriority ?? existingMerged.processPriority ?? 'Normal',
        serverCpuAffinity:
          body.serverCpuAffinity !== undefined
            ? String(body.serverCpuAffinity)
            : existingMerged.serverCpuAffinity || '',
        hcCpuAffinity:
          body.hcCpuAffinity !== undefined
            ? String(body.hcCpuAffinity)
            : existingMerged.hcCpuAffinity || '',
        rawOverrides: incomingRawOverrides,
        scheduler:
          body.scheduler && typeof body.scheduler === 'object'
            ? body.scheduler
            : existingMerged.scheduler,
        discordWebhook: incomingDiscordWebhook,
        detailedSettings,
        basicCfgSettings,
        difficultySettings,
        missions,
        cliFlags,
      };

      inMemoryNodeConfigs.set(serverId, configObject);

      let sqlSaveError = '';
      if (db) {
        try {
          const [updateRes]: any = await db.query(
            `UPDATE \`arma_servers\`
             SET \`node_id\` = NULLIF(?, ''),
                 \`install_path\` = NULLIF(?, ''),
                 \`mods_path\` = NULLIF(?, ''),
                 \`game_type\` = ?,
                 \`is_auto_start\` = ?,
                 \`config\` = ?,
                 \`port\` = ?,
                 \`rcon_port\` = ?,
                 \`max_players\` = ?
             WHERE \`id\` = ?`,
            [
              nodeId || '',
              installPath || '',
              modsPath || '',
              configObject.gameType === 'arma2oa' ? 'Arma 2' : 'Arma 3',
              isAutoStart ? 1 : 0,
              JSON.stringify(configObject),
              configObject.port,
              configObject.rconPort,
              configObject.maxPlayers,
              serverId,
            ]
          );
          if (!updateRes || Number(updateRes.affectedRows || 0) === 0) {
            const fallbackIp = String(body.ip ?? server?.ip ?? '127.0.0.1').trim() || '127.0.0.1';
            const fallbackName = String(
              detailedSettings?.serverName ?? body.name ?? server?.name ?? `Server ${serverId}`
            ).trim();
            await db.query(
              `INSERT INTO \`arma_servers\`
               (\`id\`, \`name\`, \`ip\`, \`port\`, \`rcon_port\`, \`rcon_password\`, \`max_players\`, \`game_type\`, \`node_id\`, \`install_path\`, \`mods_path\`, \`is_auto_start\`, \`config\`, \`enabled\`)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULLIF(?, ''), NULLIF(?, ''), NULLIF(?, ''), ?, ?, 1)
               ON DUPLICATE KEY UPDATE
                 \`node_id\` = VALUES(\`node_id\`),
                 \`install_path\` = VALUES(\`install_path\`),
                 \`mods_path\` = VALUES(\`mods_path\`),
                 \`game_type\` = VALUES(\`game_type\`),
                 \`is_auto_start\` = VALUES(\`is_auto_start\`),
                 \`config\` = VALUES(\`config\`),
                 \`port\` = VALUES(\`port\`),
                 \`rcon_port\` = VALUES(\`rcon_port\`),
                 \`max_players\` = VALUES(\`max_players\`)`,
              [
                serverId,
                fallbackName,
                fallbackIp,
                configObject.port,
                configObject.rconPort,
                configObject.rconPassword || server?.rcon_password || '',
                configObject.maxPlayers,
                configObject.gameType === 'arma2oa' ? 'Arma 2' : 'Arma 3',
                nodeId || '',
                installPath || '',
                modsPath || '',
                isAutoStart ? 1 : 0,
                JSON.stringify(configObject),
              ]
            );
          }
        } catch (err: any) {
          sqlSaveError = err instanceof Error ? err.message : String(err);
        }
      }

      if (typeof saveServerNodeConfig === 'function') {
        const persistedRes = await saveServerNodeConfig(serverId, {
          name: detailedSettings?.serverName || body.name || server?.name,
          ip: body.ip ?? server?.ip ?? '127.0.0.1',
          port: configObject.port,
          rconPort: configObject.rconPort,
          rconPassword: configObject.rconPassword || server?.rcon_password || '',
          maxPlayers: configObject.maxPlayers,
          gameType: configObject.gameType === 'arma2oa' ? 'Arma 2' : 'Arma 3',
          nodeId,
          installPath,
          modsPath,
          isAutoStart,
          nodeConfig: configObject,
          skipRconProbe: true,
        });
        if (persistedRes && persistedRes.success === false && persistedRes.error) {
          throw new Error(persistedRes.error);
        }
      } else if (sqlSaveError) {
        throw new Error(sqlSaveError);
      }

      let appliedToNode = false;
      let applyNodeMessage = '';
      if (
        nodeId &&
        orchestrator.isNodeConnected(nodeId) &&
        body.applyToNode !== false &&
        detailedSettings &&
        detailedSettings.manageCfgs !== false &&
        installPath
      ) {
        try {
          const applyRes = await orchestrator.sendCommandToNode(nodeId, 'apply_server_cfg', {
            serverId,
            ip: body.ip ?? server?.ip,
            installPath,
            gameType: configObject.gameType,
            rconPort: configObject.rconPort,
            rconPassword: configObject.rconPassword,
            configFile: configObject.configFile,
            basicCfgFile: configObject.basicCfgFile,
            profilesPath: configObject.profilesPath,
            bePath: configObject.bePath,
            rawOverrides: configObject.rawOverrides,
            generatedServerCfgText:
              typeof body.generatedServerCfgText === 'string' ? body.generatedServerCfgText : undefined,
            generatedBasicCfgText:
              typeof body.generatedBasicCfgText === 'string' ? body.generatedBasicCfgText : undefined,
            generatedProfileCfgText:
              typeof body.generatedProfileCfgText === 'string' ? body.generatedProfileCfgText : undefined,
            detailedSettings,
            basicCfgSettings,
            difficultySettings,
            missions,
            cliFlags,
          });
          appliedToNode = Boolean(applyRes.success);
          applyNodeMessage = applyRes.message || '';
        } catch (err: any) {
          applyNodeMessage = err instanceof Error ? err.message : String(err);
        }
      }

      return res.status(200).json({
        success: true,
        message: appliedToNode
          ? `Конфигурация для сервера "${serverId}" сохранена и применена на ноде "${nodeId}" (server.cfg / basic.cfg / .Arma3Profile / BattlEye).`
          : `Конфигурация узла для сервера "${serverId}" сохранена.`,
        data: {
          serverId,
          nodeId,
          installPath,
          modsPath,
          isAutoStart,
          appliedToNode,
          applyNodeMessage,
          nodeConfig: sanitizeNodeConfigForClient(configObject),
        },
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message:
          err instanceof Error ? err.message : 'Ошибка сохранения конфигурации сервера.',
        data: null,
      });
    }
  });

  /**
   * 10b. POST /api/servers/:id/apply-cfg
   * Генерирует server.cfg, basic.cfg, .Arma3Profile и BEServer_x64.cfg прямо на подключенной ноде.
   */
  router.post('/api/servers/:id/apply-cfg', async (req: Request, res: Response) => {
    try {
      const serverId = String(req.params.id || '').trim();
      const server = await resolveServerRecord(serverId);
      const mergedCfg = extractMergedServerConfig(server);
      const nodeId = String(req.body?.nodeId ?? mergedCfg.nodeId ?? server?.node_id ?? '').trim();

      if (!nodeId) {
        return res.status(400).json({
          success: false,
          message: `Для сервера "${serverId}" не привязан узел (node_id).`,
          data: null,
        });
      }

      const installPath = String(
        req.body?.installPath ?? mergedCfg.installPath ?? server?.install_path ?? ''
      ).trim();

      const result = await orchestrator.sendCommandToNode(nodeId, 'apply_server_cfg', {
        serverId,
        ip: req.body?.ip ?? server?.ip,
        installPath,
        gameType: req.body?.gameType ?? mergedCfg.gameType ?? server?.game_type ?? 'arma3',
        rconPort: Number(req.body?.rconPort ?? mergedCfg.rconPort ?? server?.rcon_port) || 2306,
        rconPassword:
          req.body?.rconPassword ??
          mergedCfg.detailedSettings?.rconPassword ??
          mergedCfg.rconPassword ??
          server?.rcon_password ??
          '',
        configFile: req.body?.configFile ?? mergedCfg.configFile ?? 'server.cfg',
        basicCfgFile: req.body?.basicCfgFile ?? mergedCfg.basicCfgFile ?? 'basic.cfg',
        profilesPath: req.body?.profilesPath ?? mergedCfg.profilesPath ?? 'profiles',
        bePath: req.body?.bePath ?? mergedCfg.bePath ?? 'battleye',
        rawOverrides: req.body?.rawOverrides ?? mergedCfg.rawOverrides,
        detailedSettings: req.body?.detailedSettings ?? mergedCfg.detailedSettings,
        basicCfgSettings: req.body?.basicCfgSettings ?? mergedCfg.basicCfgSettings,
        difficultySettings: req.body?.difficultySettings ?? mergedCfg.difficultySettings,
        missions: req.body?.missions ?? mergedCfg.missions,
        cliFlags: req.body?.cliFlags ?? mergedCfg.cliFlags,
      });

      return res.status(result.success ? 200 : 500).json({
        success: result.success,
        message:
          result.message ||
          (result.success ? 'Файлы server.cfg и BattlEye записаны на ноде.' : 'Ошибка записи конфигов.'),
        data: result.data ?? null,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка применения конфигурации на ноде.',
        data: null,
      });
    }
  });

  /**
   * 10c. POST /api/servers/:id/read-cfg
   * Считывает параметры из существующих server.cfg, basic.cfg, BEServer*.cfg и запущенного процесса на ноде.
   */
  router.post('/api/servers/:id/read-cfg', async (req: Request, res: Response) => {
    try {
      const serverId = String(req.params.id || '').trim();
      const server = await resolveServerRecord(serverId);
      const mergedCfg = extractMergedServerConfig(server);
      const nodeId = String(req.body?.nodeId ?? mergedCfg.nodeId ?? server?.node_id ?? '').trim();

      if (!nodeId) {
        return res.status(400).json({
          success: false,
          message: `Для сервера "${serverId}" не привязан узел (node_id).`,
          data: null,
        });
      }

      const installPath = String(
        req.body?.installPath ?? mergedCfg.installPath ?? server?.install_path ?? ''
      ).trim();

      const result = await orchestrator.sendCommandToNode(nodeId, 'read_server_cfg', {
        serverId,
        port: Number(req.body?.port ?? mergedCfg.port ?? server?.port) || 2302,
        installPath,
        gameType: req.body?.gameType ?? mergedCfg.gameType ?? server?.game_type ?? 'arma3',
        configFile: req.body?.configFile ?? mergedCfg.configFile ?? 'server.cfg',
        basicCfgFile: req.body?.basicCfgFile ?? mergedCfg.basicCfgFile ?? 'basic.cfg',
        profilesPath: req.body?.profilesPath ?? mergedCfg.profilesPath ?? 'profiles',
        bePath: req.body?.bePath ?? mergedCfg.bePath ?? 'battleye',
      });

      let safeReadData = result.data ?? null;
      if (safeReadData && typeof safeReadData === 'object') {
        safeReadData = sanitizeNodeConfigForClient(safeReadData);
        if (typeof safeReadData.serverCfgText === 'string') {
          safeReadData.serverCfgText = redactArmaCfgSecrets(safeReadData.serverCfgText);
        }
      }
      return res.status(result.success ? 200 : 400).json({
        success: result.success,
        message:
          result.message ||
          (result.success
            ? 'Конфигурация сервера успешно считана с ноды.'
            : 'Не удалось считать файлы конфигурации с ноды.'),
        data: safeReadData,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка чтения конфигурации сервера с ноды.',
        data: null,
      });
    }
  });

  /**
   * 11. POST /api/servers/:id/start-hc
   * Запускает Headless Client (HC) экземпляры на ноде.
   */
  router.post('/api/servers/:id/start-hc', async (req: Request, res: Response) => {
    try {
      const serverId = String(req.params.id || '').trim();
      const server = await resolveServerRecord(serverId);
      const nodeId = String(req.body?.nodeId ?? server?.node_id ?? '').trim();

      if (!nodeId) {
        return res.status(400).json({
          success: false,
          message: `Для сервера "${serverId}" не указан node_id.`,
          data: null,
        });
      }

      const mergedCfg = extractMergedServerConfig(server);
      const result = await orchestrator.sendCommandToNode(nodeId, 'start_hc', {
        serverId,
        count: Number(req.body?.count ?? mergedCfg.headlessClientsCount ?? 1),
        installPath: req.body?.installPath ?? mergedCfg.installPath ?? server?.install_path ?? '',
        gameType: req.body?.gameType ?? mergedCfg.gameType ?? server?.game_type ?? 'arma3',
        port: Number(req.body?.port ?? mergedCfg.port ?? server?.port ?? 2302),
        password: req.body?.password,
        profilesPath: req.body?.profilesPath ?? mergedCfg.profilesPath,
        hcMods: Array.isArray(req.body?.hcMods) ? req.body.hcMods : mergedCfg.hcMods ?? [],
        processPriority: req.body?.processPriority ?? mergedCfg.processPriority,
        cpuAffinity:
          req.body?.hcCpuAffinity ?? req.body?.cpuAffinity ?? mergedCfg.hcCpuAffinity,
      });

      return res.status(result.success ? 200 : 500).json({
        success: result.success,
        message: result.message || 'Команда запуска Headless Client выполнена.',
        data: result.data ?? null,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка запуска Headless Client.',
        data: null,
      });
    }
  });

  /**
   * 12. POST /api/mods и DELETE /api/mods/:modId — управление списком отслеживаемых модов.
   */
  router.post('/api/mods', async (req: Request, res: Response) => {
    try {
      const name = String(req.body?.name ?? '').trim();
      const modType = String(req.body?.modType ?? 'workshop').trim().toLowerCase() === 'local' ? 'local' : 'workshop';
      const workshopId = String(req.body?.workshopId ?? '').trim();
      const id = String(req.body?.id || workshopId || name.replace(/[^a-zA-Z0-9_-]/g, '_')).trim();

      if (!name) {
        return res.status(400).json({
          success: false,
          message: 'Укажите название мода.',
          data: null,
        });
      }

      const item = {
        id,
        name,
        modType,
        workshopId,
        lastSteamUpdate: 0,
        is_update_available: false,
      };
      inMemoryModsFallback.set(id, item);

      if (db) {
        try {
          await db.query(
            `INSERT INTO \`arma_mods\` (\`id\`, \`name\`, \`mod_type\`, \`workshop_id\`, \`last_steam_update\`, \`is_update_available\`)
             VALUES (?, ?, ?, ?, 0, FALSE)
             ON DUPLICATE KEY UPDATE \`name\` = VALUES(\`name\`), \`mod_type\` = VALUES(\`mod_type\`), \`workshop_id\` = VALUES(\`workshop_id\`)`,
            [id, name, modType, workshopId || null]
          );
        } catch {
          // ignore if DB not connected
        }
      }

      return res.status(200).json({
        success: true,
        message: `Мод "${name}" добавлен в мониторинг.`,
        data: item,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка добавления мода.',
        data: null,
      });
    }
  });

  router.delete('/api/mods/:modId', async (req: Request, res: Response) => {
    try {
      const modId = String(req.params.modId || '').trim();
      inMemoryModsFallback.delete(modId);

      if (db) {
        try {
          await db.query('DELETE FROM `arma_mods` WHERE `id` = ?', [modId]);
        } catch {
          // ignore
        }
      }

      return res.status(200).json({
        success: true,
        message: `Мод "${modId}" удален.`,
        data: { id: modId },
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка удаления мода.',
        data: null,
      });
    }
  });

  /**
   * 13. POST /api/servers/:id/scan-missions
   * Сканирует папку mpmissions на подключенной ноде (FASTER Missions).
   */
  router.post('/api/servers/:id/scan-missions', async (req: Request, res: Response) => {
    try {
      const serverId = String(req.params.id || '').trim();
      const server = await resolveServerRecord(serverId);
      const mergedCfg = extractMergedServerConfig(server);
      const nodeId = String(req.body?.nodeId ?? mergedCfg.nodeId ?? server?.node_id ?? '').trim();

      if (!nodeId) {
        return res.status(400).json({
          success: false,
          message: `Для сервера "${serverId}" не указан узел (node_id).`,
          data: null,
        });
      }

      const installPath = String(
        req.body?.installPath ?? mergedCfg.installPath ?? server?.install_path ?? ''
      ).trim();

      const result = await orchestrator.sendCommandToNode(nodeId, 'scan_missions', {
        serverId,
        installPath,
      });

      return res.status(result.success ? 200 : 400).json({
        success: result.success,
        message: result.message || 'Сканирование миссий выполнено.',
        data: result.data ?? null,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка сканирования миссий на ноде.',
        data: null,
      });
    }
  });

  /**
   * 14. POST /api/servers/:id/logs
   * Сканирует список RPT/лог-файлов или читает хвост выбранного файла (FASTER Logs).
   */
  router.post('/api/servers/:id/logs', async (req: Request, res: Response) => {
    try {
      const serverId = String(req.params.id || '').trim();
      const server = await resolveServerRecord(serverId);
      const mergedCfg = extractMergedServerConfig(server);
      const nodeId = String(req.body?.nodeId ?? mergedCfg.nodeId ?? server?.node_id ?? '').trim();

      if (!nodeId) {
        return res.status(400).json({
          success: false,
          message: `Для сервера "${serverId}" не указан узел (node_id).`,
          data: null,
        });
      }

      const filePath = String(req.body?.filePath ?? '').trim();
      if (filePath) {
        const readRes = await orchestrator.sendCommandToNode(nodeId, 'read_rpt_log', {
          serverId,
          filePath,
          tailLines: Number(req.body?.tailLines) || 400,
        });
        return res.status(readRes.success ? 200 : 400).json({
          success: readRes.success,
          message: readRes.message || 'Лог прочитан.',
          data: readRes.data ?? null,
        });
      }

      const scanRes = await orchestrator.sendCommandToNode(nodeId, 'scan_rpt_logs', {
        serverId,
        installPath: req.body?.installPath ?? mergedCfg.installPath ?? server?.install_path ?? '',
        profilesPath: req.body?.profilesPath ?? mergedCfg.profilesPath ?? 'profiles',
      });

      return res.status(scanRes.success ? 200 : 400).json({
        success: scanRes.success,
        message: scanRes.message || 'Список RPT-логов получен.',
        data: scanRes.data ?? null,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка чтения логов сервера.',
        data: null,
      });
    }
  });

  /**
   * 15. CRUD профилей/пресетов FASTER (GET/POST/DELETE /api/faster/presets)
   */
  router.get('/api/faster/presets', async (_req: Request, res: Response) => {
    return res.status(200).json({
      success: true,
      message: `Загружено профилей серверов: ${inMemoryPresets.size}`,
      data: Array.from(inMemoryPresets.values()),
    });
  });

  router.post('/api/faster/presets', async (req: Request, res: Response) => {
    try {
      const name = String(req.body?.name ?? '').trim();
      if (!name) {
        return res.status(400).json({
          success: false,
          message: 'Укажите название профиля/пресета.',
          data: null,
        });
      }
      const id = String(req.body?.id || `preset_${Date.now()}`).trim();
      const preset = {
        id,
        name,
        description: String(req.body?.description ?? '').trim(),
        gameType: req.body?.gameType === 'arma2oa' ? 'arma2oa' : 'arma3',
        createdAt: new Date().toISOString(),
        nodeConfig: req.body?.nodeConfig || req.body?.config || {},
      };
      inMemoryPresets.set(id, preset);
      persistPresetsToDisk();
      return res.status(200).json({
        success: true,
        message: `Пресет "${name}" сохранен.`,
        data: preset,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка сохранения пресета.',
        data: null,
      });
    }
  });

  router.delete('/api/faster/presets/:presetId', async (req: Request, res: Response) => {
    const presetId = String(req.params.presetId || '').trim();
    inMemoryPresets.delete(presetId);
    persistPresetsToDisk();
    return res.status(200).json({
      success: true,
      message: `Пресет "${presetId}" удален.`,
      data: { id: presetId },
    });
  });

  /**
   * 16. GET /api/nodes/:nodeId/steamcmd-logs
   * Возвращает поток логов SteamCMD и активный запрос 2FA Steam Guard для ноды.
   */
  router.get('/api/nodes/:nodeId/steamcmd-logs', async (req: Request, res: Response) => {
    const nodeId = String(req.params.nodeId || '').trim();
    const state = orchestrator.getSteamCmdState(nodeId);
    return res.status(200).json({
      success: true,
      message: `Логов SteamCMD: ${state.logs.length}`,
      data: {
        ...state,
        lines: state.logs,
      },
    });
  });

  /**
   * 17. POST /api/nodes/:nodeId/steam-guard
   * Отправляет код Steam Guard (Email / Mobile Auth) в запущенный SteamCMD на ноде.
   */
  router.post('/api/nodes/:nodeId/steam-guard', async (req: Request, res: Response) => {
    try {
      const nodeId = String(req.params.nodeId || '').trim();
      const code = String(req.body?.code ?? '').trim();
      if (!nodeId || !code) {
        return res.status(400).json({
          success: false,
          message: 'Укажите nodeId и код подтверждения Steam Guard.',
          data: null,
        });
      }
      const result = await orchestrator.sendCommandToNode(nodeId, 'submit_steam_guard', { code });
      if (result.success) {
        orchestrator.clearSteamGuardPrompt(nodeId);
      }
      return res.status(result.success ? 200 : 400).json({
        success: result.success,
        message: result.message || 'Код Steam Guard отправлен.',
        data: result.data ?? null,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка отправки Steam Guard кода.',
        data: null,
      });
    }
  });

  /**
   * 18. POST /api/nodes/:nodeId/diagnostics
   * Проверяет среду на ноде: SteamCMD, VC++ Redistributable, DirectX, место на диске, CPU/RAM.
   */
  router.post('/api/nodes/:nodeId/diagnostics', async (req: Request, res: Response) => {
    try {
      const nodeId = String(req.params.nodeId || '').trim();
      const result = await orchestrator.sendCommandToNode(nodeId, 'check_environment', {
        installPath: req.body?.installPath ?? '',
        modsPath: req.body?.modsPath ?? '',
      });
      return res.status(result.success ? 200 : 400).json({
        success: result.success,
        message: result.message || 'Диагностика среды выполнена.',
        data: result.data ?? null,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка диагностики среды узла.',
        data: null,
      });
    }
  });

  /**
   * 19. POST /api/nodes/:nodeId/firewall
   * Открывает порты сервера (2302..2306 UDP + RCON) в Windows Firewall на ноде.
   */
  router.post('/api/nodes/:nodeId/firewall', async (req: Request, res: Response) => {
    try {
      const nodeId = String(req.params.nodeId || '').trim();
      const result = await orchestrator.sendCommandToNode(nodeId, 'configure_firewall', {
        serverId: req.body?.serverId ?? 'ArmaServer',
        port: Number(req.body?.port) || 2302,
        rconPort: Number(req.body?.rconPort) || 2306,
      });
      return res.status(result.success ? 200 : 400).json({
        success: result.success,
        message: result.message || 'Правила брандмауэра обновлены.',
        data: result.data ?? null,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка настройки Windows Firewall.',
        data: null,
      });
    }
  });

  /**
   * 20. POST /api/servers/:id/scan-local-mods
   * Сканирует modsPath, installPath и additionalModPaths на ноде.
   */
  router.post('/api/servers/:id/scan-local-mods', async (req: Request, res: Response) => {
    try {
      const serverId = String(req.params.id || '').trim();
      const server = await resolveServerRecord(serverId);
      const mergedCfg = extractMergedServerConfig(server);
      const nodeId = String(req.body?.nodeId ?? mergedCfg.nodeId ?? server?.node_id ?? '').trim();

      if (!nodeId) {
        return res.status(400).json({
          success: false,
          message: `Для сервера "${serverId}" не указан узел (node_id).`,
          data: null,
        });
      }

      const result = await orchestrator.sendCommandToNode(nodeId, 'scan_local_mods', {
        installPath: req.body?.installPath ?? mergedCfg.installPath ?? server?.install_path ?? '',
        modsPath: req.body?.modsPath ?? mergedCfg.modsPath ?? server?.mods_path ?? '',
        additionalModPaths:
          req.body?.additionalModPaths ?? mergedCfg.additionalModPaths ?? [],
      });

      return res.status(result.success ? 200 : 400).json({
        success: result.success,
        message: result.message || 'Сканирование локальных модов завершено.',
        data: result.data ?? null,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка сканирования локальных модов.',
        data: null,
      });
    }
  });

  /**
   * 21. POST /api/servers/:id/keys/sync
   * Строгая синхронизация .bikey ключей в keys/ (с удалением неиспользуемых).
   */
  router.post('/api/servers/:id/keys/sync', async (req: Request, res: Response) => {
    try {
      const serverId = String(req.params.id || '').trim();
      const server = await resolveServerRecord(serverId);
      const mergedCfg = extractMergedServerConfig(server);
      const nodeId = String(req.body?.nodeId ?? mergedCfg.nodeId ?? server?.node_id ?? '').trim();

      if (!nodeId) {
        return res.status(400).json({
          success: false,
          message: `Для сервера "${serverId}" не указан узел.`,
          data: null,
        });
      }

      const result = await orchestrator.sendCommandToNode(nodeId, 'sync_keys_strict', {
        installPath: req.body?.installPath ?? mergedCfg.installPath ?? server?.install_path ?? '',
        modsPath: req.body?.modsPath ?? mergedCfg.modsPath ?? server?.mods_path ?? '',
        mods: req.body?.mods ?? mergedCfg.mods ?? [],
        cleanupUnused: req.body?.cleanupUnused !== false,
      });

      return res.status(result.success ? 200 : 400).json({
        success: result.success,
        message: result.message || 'Ключи .bikey синхронизированы.',
        data: result.data ?? null,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка синхронизации ключей.',
        data: null,
      });
    }
  });

  /**
   * 22. POST /api/servers/:id/workshop/inspect & /purge
   */
  router.post('/api/servers/:id/workshop/inspect', async (req: Request, res: Response) => {
    try {
      const serverId = String(req.params.id || '').trim();
      const server = await resolveServerRecord(serverId);
      const mergedCfg = extractMergedServerConfig(server);
      const nodeId = String(req.body?.nodeId ?? mergedCfg.nodeId ?? server?.node_id ?? '').trim();
      if (!nodeId) {
        return res.status(400).json({ success: false, message: 'Не указан nodeId.', data: null });
      }
      const result = await orchestrator.sendCommandToNode(nodeId, 'inspect_workshop', {
        installPath: req.body?.installPath ?? mergedCfg.installPath ?? server?.install_path ?? '',
        modsPath: req.body?.modsPath ?? mergedCfg.modsPath ?? server?.mods_path ?? '',
      });
      return res.status(result.success ? 200 : 400).json({
        success: result.success,
        message: result.message || 'Диагностика кеша Workshop завершена.',
        data: result.data ?? null,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка инспекции Workshop.',
        data: null,
      });
    }
  });

  router.post('/api/servers/:id/workshop/purge', async (req: Request, res: Response) => {
    try {
      const serverId = String(req.params.id || '').trim();
      const server = await resolveServerRecord(serverId);
      const mergedCfg = extractMergedServerConfig(server);
      const nodeId = String(req.body?.nodeId ?? mergedCfg.nodeId ?? server?.node_id ?? '').trim();
      if (!nodeId) {
        return res.status(400).json({ success: false, message: 'Не указан nodeId.', data: null });
      }
      const result = await orchestrator.sendCommandToNode(nodeId, 'purge_mod_cache', {
        installPath: req.body?.installPath ?? mergedCfg.installPath ?? server?.install_path ?? '',
        modsPath: req.body?.modsPath ?? mergedCfg.modsPath ?? server?.mods_path ?? '',
        workshopId: req.body?.workshopId ?? '',
        folderName: req.body?.folderName ?? '',
      });
      return res.status(result.success ? 200 : 400).json({
        success: result.success,
        message: result.message || 'Кеш мода очищен.',
        data: result.data ?? null,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка очистки кеша мода.',
        data: null,
      });
    }
  });

  /**
   * 23. POST /api/workshop/collection
   * Импортирует полный список модов из коллекции Steam Workshop по ссылке/ID.
   */
  router.post('/api/workshop/collection', async (req: Request, res: Response) => {
    try {
      const input = String(req.body?.collectionUrl || req.body?.collectionId || '').trim();
      if (!input) {
        return res.status(400).json({
          success: false,
          message: 'Укажите ссылку или ID коллекции Steam Workshop.',
          data: null,
        });
      }
      const data = await fetchSteamWorkshopCollection(input);
      return res.status(200).json({
        success: true,
        message: `Загружено модов из коллекции: ${data.mods.length}`,
        data,
      });
    } catch (err: any) {
      return res.status(400).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка чтения коллекции Steam Workshop.',
        data: null,
      });
    }
  });

  /**
   * 24. POST /api/servers/:id/logs/delete & POST /api/servers/:id/crash-dumps
   */
  router.post('/api/servers/:id/logs/delete', async (req: Request, res: Response) => {
    try {
      const serverId = String(req.params.id || '').trim();
      const server = await resolveServerRecord(serverId);
      const mergedCfg = extractMergedServerConfig(server);
      const nodeId = String(req.body?.nodeId ?? mergedCfg.nodeId ?? server?.node_id ?? '').trim();
      if (!nodeId) {
        return res.status(400).json({ success: false, message: 'Не указан nodeId.', data: null });
      }
      const result = await orchestrator.sendCommandToNode(nodeId, 'delete_log_file', {
        filePath: req.body?.filePath ?? '',
      });
      return res.status(result.success ? 200 : 400).json({
        success: result.success,
        message: result.message || 'Файл удален.',
        data: result.data ?? null,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка удаления файла лога.',
        data: null,
      });
    }
  });

  router.post('/api/servers/:id/crash-dumps', async (req: Request, res: Response) => {
    try {
      const serverId = String(req.params.id || '').trim();
      const server = await resolveServerRecord(serverId);
      const mergedCfg = extractMergedServerConfig(server);
      const nodeId = String(req.body?.nodeId ?? mergedCfg.nodeId ?? server?.node_id ?? '').trim();
      if (!nodeId) {
        return res.status(400).json({ success: false, message: 'Не указан nodeId.', data: null });
      }
      const result = await orchestrator.sendCommandToNode(nodeId, 'collect_crash_dumps', {
        installPath: req.body?.installPath ?? mergedCfg.installPath ?? server?.install_path ?? '',
        profilesPath: req.body?.profilesPath ?? mergedCfg.profilesPath ?? 'profiles',
        filePath: req.body?.filePath ?? '',
      });
      return res.status(result.success ? 200 : 400).json({
        success: result.success,
        message: result.message || 'Сбор краш-дампов выполнен.',
        data: result.data ?? null,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка сбора краш-дампов.',
        data: null,
      });
    }
  });

  /**
   * 25. POST /api/servers/:id/test-discord & GET /api/automation/status
   */
  router.post('/api/servers/:id/test-discord', async (req: Request, res: Response) => {
    try {
      const webhookUrl = String(req.body?.webhookUrl ?? '').trim();
      const serverName = String(req.body?.serverName ?? req.params.id ?? 'Arma Server').trim();
      const result = await sendDiscordWebhook(webhookUrl, {
        title: `Тест Discord Webhook: ${serverName}`,
        description:
          'Связь с панелью Arma Commander установлена. Уведомления о рестартах, крашах и обновлениях модов активны.',
        color: 0x38bdf8,
        fields: [
          { name: 'Статус', value: 'Подключено', inline: true },
          { name: 'Источник', value: serverName, inline: true },
        ],
      });
      return res.status(result.ok ? 200 : 400).json({
        success: result.ok,
        message: result.ok
          ? 'Тестовое уведомление отправлено в Discord.'
          : result.error || 'Не удалось отправить сообщение в Discord.',
        data: null,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка теста Discord Webhook.',
        data: null,
      });
    }
  });

  router.get('/api/automation/status', async (_req: Request, res: Response) => {
    return res.status(200).json({
      success: true,
      message: 'Статус планировщика автоматизации получен.',
      data: automationScheduler ? automationScheduler.getStatus() : { running: false },
    });
  });

  /**
   * 26. POST /api/nodes/sync-batch
   * Пакетный обмен данными Нода <-> Сервер по HTTP API (единый запрос: телеметрия + результаты + события -> команды + адреса кластера).
   */
  router.post('/api/nodes/sync-batch', async (req: Request, res: Response) => {
    try {
      const syncRes = await orchestrator.handleBatchSyncHttp(req.body || {});
      const status = syncRes.statusCode || (syncRes.success ? 200 : 400);
      return res.status(status).json({
        success: syncRes.success,
        commands: syncRes.commands,
        cluster: syncRes.cluster,
        message: syncRes.message,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        commands: [],
        message: err instanceof Error ? err.message : 'Ошибка пакетной синхронизации ноды.',
      });
    }
  });

  /**
   * 27. POST /api/nodes/batch-command & POST /api/servers/batch-action
   * Пакетная отправка команд от Клиента -> Серверу -> Нодам за 1 HTTP-запрос (экономия трафика и памяти).
   */
  const handleBatchClientCommands = async (req: Request, res: Response) => {
    try {
      const items: Array<{
        serverId?: string;
        nodeId?: string;
        action: string;
        payload?: Record<string, any>;
      }> = Array.isArray(req.body?.items)
        ? req.body.items
        : Array.isArray(req.body?.commands)
        ? req.body.commands
        : [];

      if (items.length === 0) {
        return res.status(400).json({
          success: false,
          message: 'Передайте непустой массив команд в поле items или commands.',
          data: [],
        });
      }

      const cappedItems = items.slice(0, 25);
      const batchResults = await Promise.all(
        cappedItems.map(async (item) => {
          const serverId = String(item?.serverId || '').trim();
          const rawAction = String(item?.action || '').trim();
          const srv = serverId ? await resolveServerRecord(serverId) : null;
          const mergedCfg = extractMergedServerConfig(srv);
          const resolvedNodeId = String(
            item?.nodeId || mergedCfg.nodeId || srv?.node_id || ''
          ).trim();

          if (!resolvedNodeId) {
            return {
              serverId,
              nodeId: '',
              action: rawAction,
              success: false,
              message: `Для сервера "${serverId || 'unknown'}" не привязан nodeId.`,
            };
          }

          // Проверяем гранулярные права на конкретный сервер и тип операции
          const isStopAction = rawAction === 'stop' || rawAction === 'stop_server';
          const requiresManage = [
            'update_game',
            'update_mods',
            'apply_server_cfg',
            'configure_firewall',
            'delete_log_file',
            'purge_mod_cache',
          ].includes(rawAction);
          const permCheck = await verifyAdminPermission(
            req,
            req.body || {},
            isStopAction
              ? 'master_only'
              : requiresManage
              ? 'canManageNodeConfig'
              : ['canControlNodes', 'canManageNodeConfig'],
            serverId
          );
          if (!permCheck.authorized) {
            return {
              serverId,
              nodeId: resolvedNodeId,
              action: rawAction,
              success: false,
              message: isStopAction
                ? 'Выключать и останавливать сервер может только Главный (Мастер) администратор.'
                : permCheck.error || 'Недостаточно прав для данной операции.',
            };
          }

          const actionMap: Record<string, any> = {
            start: 'start_server',
            stop: 'stop_server',
            restart: 'restart_server',
            'validate-paths': 'validate_paths',
            'check-game-updates': 'check_game_updates',
            'check-mods-updates': 'check_mods_updates',
            'apply-cfg': 'apply_server_cfg',
            'read-cfg': 'read_server_cfg',
          };
          const nodeAction = actionMap[rawAction] || rawAction;

          try {
            const cmdPayload = {
              serverId: serverId || srv?.id,
              id: serverId || srv?.id,
              installPath: mergedCfg.installPath ?? srv?.install_path ?? '',
              modsPath: mergedCfg.modsPath ?? srv?.mods_path ?? '',
              gameType: mergedCfg.gameType ?? srv?.game_type ?? 'arma3',
              port: mergedCfg.port ?? srv?.port ?? 2302,
              rconPort: mergedCfg.rconPort ?? srv?.rcon_port ?? 2306,
              ...mergedCfg,
              ...(item.payload || {}),
            };
            const resCmd = await orchestrator.sendCommandToNode(
              resolvedNodeId,
              nodeAction,
              cmdPayload
            );
            let safeCmdData = resCmd.data;
            if (nodeAction === 'read_server_cfg' && safeCmdData && typeof safeCmdData === 'object') {
              safeCmdData = sanitizeNodeConfigForClient(safeCmdData);
              if (typeof safeCmdData.serverCfgText === 'string') {
                safeCmdData.serverCfgText = redactArmaCfgSecrets(safeCmdData.serverCfgText);
              }
            }
            return {
              serverId,
              nodeId: resolvedNodeId,
              action: nodeAction,
              success: resCmd.success,
              message: resCmd.message,
              data: safeCmdData,
            };
          } catch (e: any) {
            return {
              serverId,
              nodeId: resolvedNodeId,
              action: nodeAction,
              success: false,
              message: e instanceof Error ? e.message : String(e),
            };
          }
        })
      );

      const okCount = batchResults.filter((r) => r.success).length;
      return res.status(200).json({
        success: okCount > 0,
        message: `Пакет команд выполнен: успешно ${okCount} из ${batchResults.length}.`,
        data: batchResults,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка выполнения пакета команд.',
        data: [],
      });
    }
  };
  router.post('/api/nodes/batch-command', handleBatchClientCommands);
  router.post('/api/servers/batch-action', handleBatchClientCommands);

  /**
   * 28. POST /api/nodes/:nodeId/discover-servers
   * Обнаружение уже запущенных и установленных игровых серверов на ноде.
   */
  router.post('/api/nodes/:nodeId/discover-servers', async (req: Request, res: Response) => {
    try {
      const nodeId = decodeURIComponent(String(req.params.nodeId || '')).trim();
      if (!nodeId) {
        return res.status(400).json({ success: false, message: 'Не указан nodeId.', data: null });
      }
      const cmdRes = await orchestrator.sendCommandToNode(nodeId, 'discover_existing_servers' as any, {
        scanPaths: Array.isArray(req.body?.scanPaths) ? req.body.scanPaths : [],
        includeStoppedFolders: req.body?.includeStoppedFolders !== false,
      });
      if (!cmdRes.success) {
        return res.status(500).json({ success: false, message: cmdRes.message || 'Ошибка поиска серверов на ноде.', data: null });
      }
      const existingServers = getAllServers ? await getAllServers() : [];
      const discovered = Array.isArray(cmdRes.data?.servers) ? cmdRes.data.servers : [];
      const enriched = discovered.map((item: any) => {
        const itemPathNorm = String(item.installPath || '').replace(/[\\/]+$/, '').toLowerCase();
        const itemPort = Number(item.port) || 0;
        const discKey = `${nodeId}::${itemPathNorm}::${itemPort}`;
        if (Number(item.rconPort) > 0 || item.rconPassword) {
          discoveredNodeSecretsCache.set(discKey, {
            rconPort: Number(item.rconPort) || 0,
            rconPassword: typeof item.rconPassword === 'string' ? item.rconPassword : '',
            cachedAt: Date.now(),
          });
        }
        const matched = existingServers.find((s) => {
          const sNode = String(s.node_id || '').trim();
          const sPath = String(s.install_path || '').replace(/[\\/]+$/, '').toLowerCase();
          const sPort = Number(s.port) || 0;
          if (sNode === nodeId && itemPathNorm && sPath && sPath === itemPathNorm) return true;
          if (sNode === nodeId && itemPort > 0 && sPort === itemPort) return true;
          return false;
        });
        const safeCmdLine =
          typeof item.commandLine === 'string'
            ? item.commandLine.replace(/(-?(?:rconpassword|passwordadmin|password)\s*[=:]?\s*)("[^"]*"|\S+)/gi, '$1***')
            : item.commandLine;
        return {
          ...item,
          rconPort: 0,
          rconPassword: '',
          hasRconPort: Number(item.rconPort) > 0,
          hasRconPassword: Boolean(item.rconPassword),
          commandLine: safeCmdLine,
          linkedServerId: matched ? String(matched.id) : item.attachedServerId || null,
          linkedServerName: matched ? String(matched.name || matched.id) : null,
        };
      });
      return res.status(200).json({
        success: true,
        message: cmdRes.message || `Обнаружено серверов на ноде: ${enriched.length}`,
        data: { nodeId, servers: enriched, scannedAt: new Date().toISOString() },
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка обнаружения серверов на ноде.',
        data: null,
      });
    }
  });

  /**
   * 29. POST /api/nodes/:nodeId/attach-server
   * Подключение уже установленного/запущенного сервера к ноде БЕЗ перезапуска и перезаписи файлов.
   */
  router.post('/api/nodes/:nodeId/attach-server', async (req: Request, res: Response) => {
    try {
      const nodeId = decodeURIComponent(String(req.params.nodeId || '')).trim();
      const body = req.body || {};
      const requestedServerId = String(body.serverId || '').trim();
      const existingSrv =
        requestedServerId && getServerById
          ? await getServerById(requestedServerId).catch(() => null)
          : null;
      const existingCfg: Record<string, any> = existingSrv
        ? extractMergedServerConfig(existingSrv)
        : {};
      const srvId = requestedServerId || `server-node-${Date.now()}`;
      const requestedPid = Number(body.pid) || 0;
      const preserveExisting = Boolean(existingSrv && body.preserveExistingConnection !== false);
      const initialInstallPath = String(
        body.installPath || existingSrv?.install_path || existingCfg.installPath || ''
      ).trim();

      if (!nodeId || (!initialInstallPath && !requestedPid)) {
        return res.status(400).json({
          success: false,
          message: 'Укажите nodeId и путь к папке сервера (installPath) либо PID запущенного процесса.',
          data: null,
        });
      }

      const discKey = `${nodeId}::${initialInstallPath.replace(/[\\/]+$/, '').toLowerCase()}::${Number(body.port || existingSrv?.port) || 0}`;
      const cachedDisc = discoveredNodeSecretsCache.get(discKey);

      const attachRes = await orchestrator.sendCommandToNode(nodeId, 'attach_existing_server' as any, {
        ...body,
        serverId: srvId,
        pid: requestedPid || undefined,
        installPath: initialInstallPath,
        modsPath: String(body.modsPath || existingSrv?.mods_path || existingCfg.modsPath || initialInstallPath).trim(),
        port: Number(preserveExisting ? (existingSrv?.port || body.port) : (body.port || existingSrv?.port)) || 2302,
      });
      if (!attachRes.success) {
        return res.status(500).json({ success: false, message: attachRes.message || 'Ошибка подключения сервера.', data: null });
      }

      const resolvedInstallPath = String(
        attachRes.data?.installPath || initialInstallPath || existingSrv?.install_path || existingCfg.installPath || ''
      ).trim();
      const resolvedModsPath = String(
        body.modsPath || existingSrv?.mods_path || existingCfg.modsPath || resolvedInstallPath
      ).trim();
      const imported = attachRes.data?.importedConfig || {};
      const resolvedName = String(
        preserveExisting
          ? (existingSrv?.name || imported?.detailedSettings?.serverName || body.name || `Сервер ${nodeId}`)
          : (body.name || imported?.detailedSettings?.serverName || existingSrv?.name || `Сервер ${nodeId}`)
      ).trim();
      const resolvedPort = preserveExisting
        ? Number(existingSrv?.port || attachRes.data?.port || imported.port || body.port) || 2302
        : Number(body.port || attachRes.data?.port || imported.port || existingSrv?.port) || 2302;
      const resolvedRconPort = preserveExisting
        ? Number(existingSrv?.rcon_port || imported.rconPort || cachedDisc?.rconPort || body.rconPort) || 2306
        : Number(body.rconPort || imported.rconPort || cachedDisc?.rconPort || existingSrv?.rcon_port) || 2306;
      const resolvedRconPassword = preserveExisting
        ? String(existingSrv?.rcon_password || imported.rconPassword || cachedDisc?.rconPassword || body.rconPassword || '')
        : String(body.rconPassword || imported.rconPassword || cachedDisc?.rconPassword || existingSrv?.rcon_password || '');
      const resolvedIp = preserveExisting
        ? String(existingSrv?.ip || body.ip || '127.0.0.1')
        : String(body.ip || existingSrv?.ip || '127.0.0.1');

      const nextPayload = {
        ...body,
        id: srvId,
        serverId: srvId,
        nodeId,
        ip: resolvedIp,
        installPath: resolvedInstallPath,
        modsPath: resolvedModsPath,
        executable: String(body.executable || attachRes.data?.executable || existingCfg.executable || '').trim(),
        port: resolvedPort,
        rconPort: resolvedRconPort,
        rconPassword: resolvedRconPassword,
        name: resolvedName,
        applyToNode: false,
        skipRconProbe: true,
        detailedSettings: {
          ...(existingCfg.detailedSettings || {}),
          ...(imported.detailedSettings || {}),
          serverName: resolvedName,
          manageCfgs: false,
        },
      };
      if (saveServerNodeConfig) {
        await saveServerNodeConfig(srvId, nextPayload);
      }
      return res.status(200).json({
        success: true,
        message: attachRes.message || `Сервер "${nextPayload.name}" подключён к ноде "${nodeId}" без перезапуска.`,
        data: {
          serverId: srvId,
          server: sanitizeServerForClient(nextPayload),
          attachedPid: attachRes.data?.pid || null,
          importedConfig: sanitizeNodeConfigForClient(imported),
        },
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка подключения существующего сервера.',
        data: null,
      });
    }
  });

  /**
   * 30. POST /api/nodes/:nodeId/install-server
   * Полная чистая установка сервера с нуля через SteamCMD на развернутой ноде.
   */
  router.post('/api/nodes/:nodeId/install-server', async (req: Request, res: Response) => {
    try {
      const nodeId = decodeURIComponent(String(req.params.nodeId || '')).trim();
      const body = req.body || {};
      const srvId = String(body.serverId || `server-clean-${Date.now()}`).trim();
      const installPath = String(body.installPath || '').trim();
      if (!nodeId || !installPath) {
        return res.status(400).json({ success: false, message: 'Укажите nodeId и папку установки installPath.', data: null });
      }
      const savedCreds = await settingsService.getCredentials(nodeId).catch(() => null);
      const steamLogin = String(body.steamLogin || savedCreds?.login || 'anonymous').trim() || 'anonymous';
      const steamPassword = String(body.steamPassword || (steamLogin === savedCreds?.login ? savedCreds?.password || '' : ''));

      const installRes = await orchestrator.sendCommandToNode(
        nodeId,
        'install_clean_server' as any,
        {
          ...body,
          serverId: srvId,
          installPath,
          steamLogin,
          steamPassword,
        }
      );
      if (!installRes.success) {
        return res.status(500).json({ success: false, message: installRes.message || 'Ошибка установки сервера.', data: installRes.data });
      }
      const nextPayload = {
        ...body,
        id: srvId,
        serverId: srvId,
        nodeId,
        installPath,
        modsPath: String(body.modsPath || installPath),
        port: Number(body.port) || 2302,
        rconPort: Number(body.rconPort) || 2306,
        rconPassword: String(body.rconPassword || ''),
        name: String(body.name || 'Arma Server'),
        applyToNode: false,
      };
      if (saveServerNodeConfig) {
        await saveServerNodeConfig(srvId, nextPayload);
      }
      return res.status(200).json({
        success: true,
        message: installRes.message || `Сервер "${nextPayload.name}" установлен с нуля и добавлен в панель.`,
        data: {
          serverId: srvId,
          server: sanitizeServerForClient(nextPayload),
          install: installRes.data || null,
        },
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка чистой установки сервера.',
        data: null,
      });
    }
  });

  return router;
}
