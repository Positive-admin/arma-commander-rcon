import express, { type Request, type Response, type Router } from 'express';
import type { ServerModerationEngine } from '../services/serverModerationEngine';
import type { NodeOrchestrator } from '../services/nodeOrchestrator';
import { verifyAdminPermission } from '../../electron/rconEngine.cjs';
import { sanitizeModerationConfigForClient } from '../../electron/modules/securityUtils.cjs';

export interface ServerModerationRouterDependencies {
  serverModerationEngine: ServerModerationEngine;
  orchestrator: NodeOrchestrator;
  getServers: () => Promise<any[]>;
  getCloudState: () => any;
}

export function createServerModerationRouter(deps: ServerModerationRouterDependencies): Router {
  const router = express.Router();

  router.use(async (req: Request, res: Response, next) => {
    const p = req.path || '';
    if (!p.startsWith('/api/server-moderation') && !p.startsWith('/api/bec')) {
      return next();
    }
    if (req.method === 'OPTIONS') {
      return next();
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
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
          error: err instanceof Error ? err.message : 'Ошибка проверки прав доступа.',
        });
      }
    }
    const isConfigOrClearMutation =
      p.endsWith('/config') ||
      p.endsWith('/audit-logs/clear') ||
      p.endsWith('/export-native');
    const requiredPerms = isConfigOrClearMutation
      ? ['master_or_senior', 'canManageServers', 'canManageTasks', 'canManageNodeConfig', 'canBanPlayers']
      : ['master_or_senior', 'canManageServers', 'canManageTasks', 'canManageNodeConfig', 'canBanPlayers', 'canKickPlayers', 'canControlNodes', 'canSendRconCommands'];
    const targetServerId = String(req.body?.serverId || req.params?.serverId || '').trim();
    try {
      const check = await verifyAdminPermission(req, req.body || {}, requiredPerms, targetServerId);
      if (!check.authorized) {
        return res.status(check.statusCode || 403).json({
          success: false,
          error: check.error || 'Недостаточно прав для изменения модерации сервера.',
          message: check.error || 'Недостаточно прав для изменения модерации сервера.',
        });
      }
      return next();
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err instanceof Error ? err.message : 'Ошибка проверки прав доступа.',
      });
    }
  });

  // 1. Получить полную конфигурацию модерации + последние записи аудита
  const getConfigHandler = (_req: Request, res: Response) => {
    try {
      return res.json({
        success: true,
        config: sanitizeModerationConfigForClient(deps.serverModerationEngine.getConfig()),
        auditLogs: deps.serverModerationEngine.getAuditLogs(),
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err instanceof Error ? err.message : 'Ошибка чтения конфигурации модерации сервера.',
      });
    }
  };
  router.get('/api/server-moderation/config', getConfigHandler);
  router.get('/api/bec/config', getConfigHandler);

  // 2. Обновить и сохранить конфигурацию модерации
  const updateConfigHandler = async (req: Request, res: Response) => {
    try {
      const updatedBy = String(req.body?.updatedBy || 'Admin');
      const nextCfg = req.body?.config || req.body;
      const saved = await deps.serverModerationEngine.updateConfig(nextCfg, updatedBy);
      return res.json({
        success: true,
        message: 'Конфигурация модерации сохранена на сервере и синхронизирована с клиентами.',
        config: sanitizeModerationConfigForClient(saved),
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err instanceof Error ? err.message : 'Ошибка сохранения конфигурации модерации.',
      });
    }
  };
  router.put('/api/server-moderation/config', updateConfigHandler);
  router.put('/api/bec/config', updateConfigHandler);

  // 3. Получить / очистить журнал аудита
  const getAuditHandler = (_req: Request, res: Response) => {
    return res.json({
      success: true,
      auditLogs: deps.serverModerationEngine.getAuditLogs(),
    });
  };
  router.get('/api/server-moderation/audit-logs', getAuditHandler);
  router.get('/api/bec/audit-logs', getAuditHandler);

  const clearAuditHandler = (_req: Request, res: Response) => {
    deps.serverModerationEngine.clearAuditLogs();
    return res.json({
      success: true,
      message: 'Журнал событий очищен.',
    });
  };
  router.post('/api/server-moderation/audit-logs/clear', clearAuditHandler);
  router.post('/api/bec/audit-logs/clear', clearAuditHandler);

  // 4. Тест подключения TeamSpeak 3 ServerQuery
  const testTs3Handler = async (req: Request, res: Response) => {
    try {
      const storedTs3 = deps.serverModerationEngine.getConfig().global.ts3;
      const incomingTs3 = req.body?.ts3 || {};
      const ts3Cfg = {
        ...storedTs3,
        ...incomingTs3,
        username: incomingTs3.username ? incomingTs3.username : storedTs3.username,
        password: incomingTs3.password ? incomingTs3.password : storedTs3.password,
      };
      const testMsg = String(
        req.body?.message ||
          '[Arma Commander Server] Тестовое уведомление TeamSpeak 3 ServerQuery прошло успешно!'
      );
      const result = await deps.serverModerationEngine.sendTs3Notification(ts3Cfg, testMsg);
      return res.status(result.success ? 200 : 400).json({
        success: result.success,
        message: result.log,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка проверки TS3 ServerQuery.',
      });
    }
  };
  router.post('/api/server-moderation/test-ts3', testTs3Handler);
  router.post('/api/bec/test-ts3', testTs3Handler);

  // 5. Тест / превью RSS-ленты новостей для чата
  const testRssHandler = async (req: Request, res: Response) => {
    try {
      const feedUrl = String(
        req.body?.feedUrl || deps.serverModerationEngine.getConfig().global.rss.feedUrl || ''
      );
      const result = await deps.serverModerationEngine.fetchRssHeadlines(feedUrl, 5);
      return res.status(result.success ? 200 : 400).json({
        success: result.success,
        message: result.success
          ? `Загружено записей RSS: ${result.items.length}`
          : result.error || 'Не удалось загрузить RSS-ленту.',
        items: result.items,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка чтения RSS.',
      });
    }
  };
  router.post('/api/server-moderation/test-rss', testRssHandler);
  router.post('/api/bec/test-rss', testRssHandler);

  // 6. Сканирование и чтение фильтр-логов (scripts.log, remoteexec.log, bans.txt и т.д.) на ноде
  const scanFiltersHandler = async (req: Request, res: Response) => {
    try {
      const serverId = String(req.params.serverId || '').trim();
      const servers = await deps.getServers();
      const srv = servers.find((s) => String(s.id) === serverId);

      const nodeId = String(
        req.body?.nodeId ?? srv?.nodeId ?? srv?.node_id ?? ''
      ).trim();
      if (!nodeId) {
        return res.status(400).json({
          success: false,
          message: `Для сервера "${serverId}" не привязана нода (nodeId).`,
        });
      }

      const result = await deps.orchestrator.sendCommandToNode(
        nodeId,
        'scan_be_filter_logs',
        {
          serverId,
          installPath: String(
            req.body?.installPath ?? srv?.nodeConfig?.installPath ?? srv?.installPath ?? ''
          ).trim(),
          bePath: String(
            req.body?.bePath ?? srv?.nodeConfig?.bePath ?? 'battleye'
          ).trim(),
          filePath: req.body?.filePath ? String(req.body.filePath).trim() : undefined,
          tailLines: req.body?.tailLines ? Number(req.body.tailLines) : 500,
        }
      );

      return res.status(result.success ? 200 : 400).json({
        success: result.success,
        message: result.message || 'Операция чтения фильтр-логов завершена.',
        data: result.data ?? null,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message:
          err instanceof Error
            ? err.message
            : 'Ошибка запроса фильтр-логов с ноды.',
      });
    }
  };
  router.post('/api/server-moderation/scan-be-filters/:serverId', scanFiltersHandler);
  router.post('/api/bec/scan-be-filters/:serverId', scanFiltersHandler);

  // 7. Генерация / экспорт нативных конфигурационных файлов модерации
  const exportNativeHandler = async (req: Request, res: Response) => {
    try {
      const serverId = req.body?.serverId ? String(req.body.serverId) : undefined;
      const servers = await deps.getServers();
      const srv = serverId
        ? servers.find((s) => String(s.id) === serverId)
        : servers[0];
      const state = deps.getCloudState();
      const forbiddenPatterns = Array.isArray(
        state?.forbiddenNicknamesConfig?.rules
      )
        ? state.forbiddenNicknamesConfig.rules
            .filter((r: any) => r && r.enabled !== false && r.pattern)
            .map((r: any) => String(r.pattern))
        : [];

      const files = deps.serverModerationEngine.exportNativeBecFiles({
        server: srv,
        forbiddenNickPatterns: forbiddenPatterns,
      });

      return res.json({
        success: true,
        files,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err instanceof Error ? err.message : 'Ошибка генерации файлов конфигурации.',
      });
    }
  };
  router.post('/api/server-moderation/export-native', exportNativeHandler);
  router.post('/api/bec/export-native', exportNativeHandler);

  // 8. Тестовое выполнение !-команды администратором из панели
  const executeCmdHandler = async (req: Request, res: Response) => {
    try {
      const serverId = String(req.body?.serverId || '').trim();
      const command = String(req.body?.command || '').trim();
      const senderName = String(req.body?.senderName || 'AdminConsole').trim();
      const senderGuid = String(req.body?.senderGuid || '').trim();
      if (!command.startsWith('!')) {
        return res.status(400).json({
          success: false,
          message: 'Команда должна начинаться с символа "!".',
        });
      }

      const servers = await deps.getServers();
      const srv =
        servers.find((s) => String(s.id) === serverId) || servers[0] || { id: serverId || 'default', name: 'Arma Server', maxPlayers: 64 };
      const profile = deps.serverModerationEngine.getEffectiveProfile(String(srv.id));
      const state = deps.getCloudState();
      const adminAccounts = Array.isArray(state?.adminAccounts)
        ? state.adminAccounts
        : [];

      const handled = await deps.serverModerationEngine.tryExecuteChatCommand({
        server: srv,
        session: null,
        profile,
        senderName,
        senderGuid,
        slotId: -1,
        rawMessage: command,
        accessLevel: 0,
        livePlayers: [],
        adminAccounts,
      });

      return res.json({
        success: handled,
        message: handled
          ? `Команда "${command}" выполнена успешно.`
          : `Команда "${command}" не найдена или отключена.`,
        auditLogs: deps.serverModerationEngine.getAuditLogs().slice(0, 5),
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка выполнения команды.',
      });
    }
  };
  router.post('/api/server-moderation/execute-command-test', executeCmdHandler);
  router.post('/api/bec/execute-command-test', executeCmdHandler);

  return router;
}
