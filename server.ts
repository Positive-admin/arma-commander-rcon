import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import zlib from 'zlib';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import { NodeOrchestrator } from './src/services/nodeOrchestrator';
import { NodeSettingsService, type MySqlExecutor } from './src/services/nodeSettingsService';
import { createNodeOrchestratorRouter } from './src/routes/nodeOrchestratorRoutes';
import { SteamUpdateChecker } from './src/services/steamUpdateChecker';
import {
  AutomationScheduler,
  type ScheduledServerDescriptor,
} from './src/services/automationScheduler';
import { ServerModerationEngine } from './src/services/serverModerationEngine';
import { createServerModerationRouter } from './src/routes/serverModerationRoutes';
import {
  createNodeTokenRouter,
  verifyNodeRegistrationToken,
} from './src/server/nodeTokenRoutes';
import { createSetupRouter } from './src/server/setupRoutes';

const resolvedFilename =
  typeof import.meta?.url === 'string'
    ? fileURLToPath(import.meta.url)
    : typeof __filename === 'string'
      ? __filename
      : process.cwd();
const resolvedDirname = path.dirname(resolvedFilename);
const appRootDir = fs.existsSync(path.join(resolvedDirname, 'electron', 'rconEngine.cjs'))
  ? resolvedDirname
  : path.resolve(resolvedDirname, '..');
const requireCjs = typeof createRequire === 'function' && typeof import.meta?.url === 'string'
  ? createRequire(import.meta.url)
  : require;

const {
  sanitizeServerForClient,
} = requireCjs(path.join(appRootDir, 'electron', 'modules', 'securityUtils.cjs'));

const {
  getServerHealthStatus,
  getAuthoritativeServersList,
  manageServerOnServer,
  executeServerTransaction,
  serverTransactionQueue,
  executeDirectRconCommand,
  mutateMariaDB,
  resolveSteamProfile,
  openExternalUrlOnHost,
  getClientConnectionInfo,
  authenticateAdminOnServer,
  verifyAdminSessionOnServer,
  completeFirstLoginOnServer,
  logoutAdminOnServer,
  peekRconLiveEvents,
  startServerEngine,
  handleApiRequest,
  setServerListeningPort,
  performServerUpnpMapping,
  attachServerWebSocket,
  handleRconEventStreamSse,
  broadcastRealtimeRconEvent,
  connectedLiveEventWsClients,
  getMariaConnection,
  setBecRuntimeHooks,
  getCloudFailoverStateSnapshot,
  serverCluster,
  verifyAdminPermission,
} = requireCjs(path.join(appRootDir, 'electron', 'rconEngine.cjs'));

async function startServer() {
  if (typeof startServerEngine === 'function') {
    startServerEngine();
  }
  const app = express();
  const rawTrustProxy = String(process.env.ARMA_TRUST_PROXY || 'loopback,private').trim().toLowerCase();
  if (rawTrustProxy === 'false' || rawTrustProxy === '0' || rawTrustProxy === 'off' || rawTrustProxy === 'none') {
    app.set('trust proxy', false);
  } else if (rawTrustProxy === 'true' || rawTrustProxy === '1' || rawTrustProxy === '*') {
    app.set('trust proxy', true);
  } else {
    const mapped = rawTrustProxy
      .split(',')
      .map((t) => {
        const clean = t.trim();
        if (clean === 'private' || clean === 'lan') return 'uniquelocal';
        return clean;
      })
      .filter(Boolean);
    app.set('trust proxy', mapped.length > 0 ? mapped.join(', ') : 'loopback, linklocal, uniquelocal');
  }
  const httpServer = http.createServer(app);
  const PORT = Number(process.env.PORT) || 3000;

  // Адаптер MySQL поверх активного пула MariaDB из rconEngine
  const sharedMysqlExecutor: MySqlExecutor = {
    async query<T = any>(sql: string, values?: any[]): Promise<[T, any]> {
      if (typeof getMariaConnection !== 'function') {
        return [[] as unknown as T, undefined];
      }
      const pool = await getMariaConnection();
      return pool.query(sql, values);
    },
    async execute<T = any>(sql: string, values?: any[]): Promise<[T, any]> {
      if (typeof getMariaConnection !== 'function') {
        return [[] as unknown as T, undefined];
      }
      const pool = await getMariaConnection();
      return pool.execute(sql, values);
    },
  };

  const masterSalt = process.env.ARMA_MASTER_SALT || process.env.ARMA_VAULT_SECRET || 'CHANGE_ME_ARMA_MASTER_SALT';
  const nodeSettingsService = new NodeSettingsService(masterSalt, sharedMysqlExecutor);

  let automationScheduler: AutomationScheduler;
  let serverModerationEngine: ServerModerationEngine;

  const nodeOrchestrator = new NodeOrchestrator({
    server: httpServer,
    path: '/ws/node',
    db: sharedMysqlExecutor,
    authToken: verifyNodeRegistrationToken,
    getClusterEndpoints: () =>
      serverCluster && typeof serverCluster.getNodeFailoverEndpoints === 'function'
        ? serverCluster.getNodeFailoverEndpoints()
        : { primaryUrl: '', failoverUrls: [], revision: 1 },
    onNodeEvent: async (ev) => {
      // Отправляем событие реального времени (SteamCMD консоль, 2FA, краши) всем подключенным клиентам
      const serialized = JSON.stringify({
        ...ev,
        type: 'NODE_LIVE_EVENT',
      });
      for (const client of connectedLiveEventWsClients) {
        if (client && client.readyState === 1) {
          try {
            client.send(serialized);
          } catch {
            // ignore
          }
        }
      }

      if (ev.event === 'server_crash' && ev.serverId) {
        try {
          const servers = await getAuthoritativeServersList({ refreshFromSql: false });
          const srv = Array.isArray(servers)
            ? servers.find((s: any) => String(s.id) === ev.serverId)
            : null;
          if (srv?.nodeConfig?.discordWebhook) {
            await automationScheduler.notifyDiscord(srv.nodeConfig.discordWebhook, 'crash', {
              title: `Аварийное завершение: ${srv.name || ev.serverId}`,
              description: ev.message || 'Сервер упал, Watchdog выполняет автоперезапуск.',
              color: 0xef4444,
              fields: [
                { name: 'Нода', value: ev.nodeId, inline: true },
                { name: 'Сервер', value: String(srv.name || ev.serverId), inline: true },
              ],
            });
          }
          const ts3Cfg = serverModerationEngine?.getEffectiveProfile(ev.serverId)?.ts3;
          if (ts3Cfg?.enabled && ts3Cfg.notifyCrash) {
            await serverModerationEngine.sendTs3Notification(
              ts3Cfg,
              `[CRASH] Сервер ${srv?.name || ev.serverId} (нода ${ev.nodeId}) упал — автоперезапуск.`
            );
          }
        } catch {
          // ignore
        }
      }
    },
    getAutoStartServers: async (nodeId: string) => {
      const servers = await getAuthoritativeServersList({ refreshFromSql: true });
      if (!Array.isArray(servers)) return [];
      return servers
        .filter(
          (s: any) =>
            String(s.nodeId ?? s.node_id ?? '') === nodeId &&
            (s.isAutoStart ?? s.is_auto_start ?? true) !== false
        )
        .map((s: any) => ({
          ...(s.nodeConfig || {}),
          serverId: String(s.id),
          id: String(s.id),
          installPath: s.nodeConfig?.installPath ?? s.installPath ?? s.install_path ?? '',
          modsPath: s.nodeConfig?.modsPath ?? s.modsPath ?? s.mods_path ?? '',
          gameType: s.nodeConfig?.gameType ?? s.gameType ?? s.game_type ?? 'arma3',
          port: s.nodeConfig?.port ?? s.port ?? 2302,
          rconPort: s.nodeConfig?.rconPort ?? s.rconPort ?? s.rcon_port ?? 2306,
          rconPassword: s.nodeConfig?.rconPassword ?? s.rconPassword ?? s.rcon_password ?? '',
        }));
    },
  });

  automationScheduler = new AutomationScheduler({
    orchestrator: nodeOrchestrator,
    getServers: async (): Promise<ScheduledServerDescriptor[]> => {
      const list = await getAuthoritativeServersList({ refreshFromSql: false });
      if (!Array.isArray(list)) return [];
      return list.map((s: any) => ({
        id: String(s.id),
        name: String(s.name || s.id),
        nodeId: String(s.nodeConfig?.nodeId ?? s.nodeId ?? s.node_id ?? ''),
        installPath: String(s.nodeConfig?.installPath ?? s.installPath ?? s.install_path ?? ''),
        modsPath: String(s.nodeConfig?.modsPath ?? s.modsPath ?? s.mods_path ?? ''),
        port: Number(s.nodeConfig?.port ?? s.port) || 2302,
        rconPort: Number(s.nodeConfig?.rconPort ?? s.rconPort ?? s.rcon_port) || 2306,
        rconPassword: String(
          s.nodeConfig?.detailedSettings?.rconPassword ??
            s.nodeConfig?.rconPassword ??
            s.rconPassword ??
            s.rcon_password ??
            ''
        ),
        gameType: String(s.gameType || '').toLowerCase().includes('arma 2')
          ? 'arma2oa'
          : 'arma3',
        scheduler: s.nodeConfig?.scheduler,
        discordWebhook: s.nodeConfig?.discordWebhook,
        fullConfig: s.nodeConfig,
      }));
    },
    sendRconSay: async (srv, message) => {
      if (typeof executeDirectRconCommand === 'function') {
        await executeDirectRconCommand({
          serverId: srv.id,
          ip: '127.0.0.1',
          port: srv.rconPort,
          password: srv.rconPassword,
          command: `say -1 ${message}`,
        });
      }
    },
  });
  automationScheduler.start();

  // Ежечасный чекер обновлений модов Steam Workshop с рассылкой MOD_UPDATE_ALERT всем подключенным клиентам и Discord
  const steamUpdateChecker = new SteamUpdateChecker({
    db: sharedMysqlExecutor,
    clients: connectedLiveEventWsClients,
    broadcast: async (alert) => {
      try {
        const list = await getAuthoritativeServersList({ refreshFromSql: false });
        if (!Array.isArray(list)) return;
        for (const srv of list) {
          if (srv?.nodeConfig?.discordWebhook) {
            await automationScheduler.notifyDiscord(srv.nodeConfig.discordWebhook, 'mod_update', {
              title: `Обновление мода: ${alert.modName}`,
              description: `В Steam Workshop вышло обновление для мода **${alert.modName}** (ID: \`${alert.workshopId || alert.modId}\`). Рекомендуется обновить сервер.`,
              color: 0xf59e0b,
            });
          }
        }
      } catch {
        // ignore
      }
    },
  });
  steamUpdateChecker.start();

  // Встроенный серверный движок модерации: чат-команды, BadWords, FloodControl, Whitelist, SlotLimit, KickLobbyIdlers, TS3, RSS, Scheduler
  serverModerationEngine = new ServerModerationEngine({
    db: sharedMysqlExecutor,
    orchestrator: nodeOrchestrator,
    getServers: async () => {
      const list = await getAuthoritativeServersList({ refreshFromSql: false });
      return Array.isArray(list) ? list : [];
    },
    getCloudState: () =>
      typeof getCloudFailoverStateSnapshot === 'function'
        ? getCloudFailoverStateSnapshot()
        : {},
    executeRcon: async (params: any) => {
      if (typeof executeDirectRconCommand !== 'function') return null;
      return executeDirectRconCommand(params);
    },
    mutateDb: async (params: any) => {
      if (typeof mutateMariaDB !== 'function') return null;
      return mutateMariaDB(params);
    },
    broadcastEvent: (eventType: any, data: any, meta: any) => {
      if (typeof broadcastRealtimeRconEvent === 'function') {
        broadcastRealtimeRconEvent(eventType, data, meta);
      }
    },
  });
  await serverModerationEngine.init();
  if (typeof setBecRuntimeHooks === 'function') {
    setBecRuntimeHooks({
      onChatMessage: (ctx: any) => serverModerationEngine.handleChatMessage(ctx),
      onPlayersPoll: (ctx: any) => serverModerationEngine.handlePlayersPoll(ctx),
    });
  }


  const { resolveCorsOrigin } = requireCjs(path.join(appRootDir, 'electron', 'modules', 'securityUtils.cjs'));

  app.use((req, res, next) => {
    const isPublicWidget = /^\/api\/public\//i.test(req.path || '');
    const reqOrigin = String(req.headers.origin || '');
    res.setHeader('Access-Control-Allow-Origin', resolveCorsOrigin(reqOrigin, process.env.ARMA_ALLOWED_ORIGINS || '', isPublicWidget));
    res.setHeader('Vary', 'Origin, Accept-Encoding');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-Arma-Admin-Id, X-Admin-Login, X-Admin-Token, X-Cluster-Secret, X-Master-Recovery-Token, X-Master-Device-Id, X-Master-Hardware-Sig, X-Master-Remember-Token'
    );
    if (req.method === 'OPTIONS') {
      res.status(200).end();
      return;
    }
    const acceptEnc = String(req.headers['accept-encoding'] || '');
    if (/\bgzip\b/i.test(acceptEnc) && !req.path.includes('events-stream')) {
      const origJson = res.json.bind(res);
      res.json = (body: any) => {
        if (res.headersSent) return res;
        try {
          const rawBuf = Buffer.from(JSON.stringify(body), 'utf8');
          if (rawBuf.length > 1024) {
            zlib.gzip(rawBuf, { level: 4 }, (err, gz) => {
              if (res.headersSent || res.writableEnded) return;
              if (!err && gz) {
                res.setHeader('Content-Type', 'application/json; charset=utf-8');
                res.setHeader('Content-Encoding', 'gzip');
                res.send(gz);
              } else {
                origJson(body);
              }
            });
            return res;
          }
        } catch {
          // fallback to standard res.json
        }
        return origJson(body);
      };
    }
    next();
  });

  // Self-hosted differential updates (`/api/updates/*`) MUST be mounted BEFORE express.json()
  // so binary uploads (up to 400 MB) and HTTP Range (206) downloads stream untouched.
  app.all('/api/updates*', async (req, res) => {
    try {
      await handleApiRequest(req, res);
    } catch (err: any) {
      if (!res.headersSent) {
        res.status(500).json({ success: false, error: err?.message || 'Ошибка сервера обновлений' });
      }
    }
  });

  app.use(express.json({ limit: '50mb' }));


  // ... [Existing Endpoints]


  // Authoritative Server Health & Client-Server API Routes
  app.get('/api/server/status', (_req, res) => {
    try {
      res.json(getServerHealthStatus());
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || 'Ошибка статуса сервера' });
    }
  });

  app.get('/api/servers', async (req, res) => {
    try {
      const authCheck = await verifyAdminPermission(req, {}, null);
      if (!authCheck.authorized) {
        return res.status(authCheck.statusCode || 401).json({
          success: false,
          error: authCheck.error || 'Требуется авторизация администратора',
        });
      }
      const refreshFromSql = req.query.refresh !== '0';
      const servers = await getAuthoritativeServersList({ refreshFromSql });
      res.json({
        success: true,
        servers: Array.isArray(servers) ? servers.map(sanitizeServerForClient) : [],
        timestamp: Date.now(),
        queue: serverTransactionQueue.getSnapshot(),
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || 'Ошибка формирования списка серверов из SQL' });
    }
  });

  app.post('/api/tx/execute', async (req, res) => {
    try {
      await handleApiRequest(req, res);
    } catch (err: any) {
      if (!res.headersSent) {
        res.status(500).json({ success: false, error: err?.message || 'Ошибка транзакции сервера' });
      }
    }
  });

  app.post('/api/tx/cancel', async (req, res) => {
    try {
      const authCheck = await verifyAdminPermission(req, req.body || {}, null);
      if (!authCheck.authorized) {
        return res.status(authCheck.statusCode || 401).json({
          success: false,
          error: authCheck.error || 'Требуется авторизация администратора',
        });
      }
      const cancelled = await serverTransactionQueue.cancelTransaction(
        String(req.body?.txId || ''),
        String(req.body?.reason || 'Отменено клиентом')
      );
      res.json({ success: cancelled, txId: req.body?.txId || '' });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || 'Ошибка отмены транзакции' });
    }
  });

  app.get('/api/tx/status', async (req, res) => {
    const authCheck = await verifyAdminPermission(req, {}, null);
    if (!authCheck.authorized) {
      return res.status(authCheck.statusCode || 401).json({
        success: false,
        error: authCheck.error || 'Требуется авторизация администратора',
      });
    }
    res.json({ success: true, queue: serverTransactionQueue.getSnapshot() });
  });

  // Real BattlEye UDP RCON + Steam A2S_INFO Server Inspection (via Server Queue)
  app.post('/api/rcon/connect-and-query', async (req, res) => {
    try {
      await handleApiRequest(req, res);
    } catch (err: any) {
      if (!res.headersSent) {
        res.status(500).json({
          success: false,
          error: err?.message || 'Ошибка при опросе сервера по RCON / A2S',
        });
      }
    }
  });

  app.all('/api/rcon/peek-events', async (req, res) => {
    try {
      const authCheck = await verifyAdminPermission(req, req.body || {}, null);
      if (!authCheck.authorized) {
        return res.status(authCheck.statusCode || 401).json({
          success: false,
          error: authCheck.error || 'Требуется авторизация администратора',
        });
      }
      res.json(peekRconLiveEvents(authCheck.admin?.role === 'master'));
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err?.message || 'Ошибка чтения буфера событий RCON',
      });
    }
  });

  // Persistent Server-Sent Events (SSE) Stream for Instant Real-Time Push Delivery
  app.get(['/api/rcon/events-stream', '/api/events/stream'], (req, res) => {
    try {
      if (typeof handleRconEventStreamSse === 'function') {
        handleRconEventStreamSse(req, res);
      } else {
        res.status(503).json({ error: 'SSE Stream Handler not initialized' });
      }
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Ошибка запуска потока событий' });
    }
  });

  // Real-time Event Broadcast Proxy
  app.post('/api/rcon/broadcast-event', async (req, res) => {
    try {
      const body = req.body || {};
      const authCheck = await verifyAdminPermission(req, body, null);
      if (!authCheck.authorized) {
        return res.status(authCheck.statusCode || 401).json({
          success: false,
          error: authCheck.error || 'Требуется авторизация администратора',
        });
      }
      if (typeof broadcastRealtimeRconEvent === 'function') {
        broadcastRealtimeRconEvent(body.type || 'custom', body.data || body, body.meta || {});
      }
      res.json({ ok: true, timestamp: Date.now() });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Ошибка отправки события' });
    }
  });

  // Real BattlEye UDP RCON Command Execution (via Server Priority Queue)
  app.post('/api/rcon/command', async (req, res) => {
    try {
      await handleApiRequest(req, res);
    } catch (err: any) {
      if (!res.headersSent) {
        res.status(500).json({
          success: false,
          error: err?.message || 'Ошибка отправки RCON команды',
        });
      }
    }
  });

  // Real MariaDB 13.0.2 / MySQL 8.0+ TCP Connection Test & Schema Auto-Creation (delegated to guarded handleApiRequest)
  app.post('/api/mysql/test', async (req, res) => {
    try {
      await handleApiRequest(req, res);
    } catch (err: any) {
      if (!res.headersSent) {
        res.status(500).json({
          success: false,
          error: err?.message || 'Ошибка подключения к MariaDB/MySQL',
        });
      }
    }
  });

  // Full Bidirectional MariaDB 13.0.2 Synchronization (via Server Priority Queue)
  app.post('/api/mysql/sync', async (req, res) => {
    try {
      await handleApiRequest(req, res);
    } catch (err: any) {
      if (!res.headersSent) {
        res.status(500).json({
          success: false,
          error: err?.message || 'Ошибка синхронизации с MariaDB/MySQL',
        });
      }
    }
  });

  // Real-time MariaDB 13.0.2 Mutation (via Server Priority Queue)
  app.post('/api/mysql/mutate', async (req, res) => {
    try {
      await handleApiRequest(req, res);
    } catch (err: any) {
      if (!res.headersSent) {
        res.status(500).json({
          success: false,
          error: err?.message || 'Ошибка записи в MariaDB/MySQL',
        });
      }
    }
  });

  // Steam Profile & SteamID64 Resolver
  app.post('/api/steam/resolve', async (req, res) => {
    try {
      const authCheck = await verifyAdminPermission(req, req.body || {}, null);
      if (!authCheck.authorized) {
        return res.status(authCheck.statusCode || 401).json({
          success: false,
          error: authCheck.error || 'Требуется авторизация администратора',
        });
      }
      const result = await resolveSteamProfile(req.body || {});
      res.json(result);
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err?.message || 'Ошибка разрешения Steam профиля',
      });
    }
  });

  // System Open External URL helper (for Electron/Windows host)
  app.post('/api/system/open-url', async (req, res) => {
    const authCheck = await verifyAdminPermission(req, req.body || {}, null);
    if (!authCheck.authorized) {
      return res.status(authCheck.statusCode || 401).json({
        success: false,
        error: authCheck.error || 'Требуется авторизация администратора',
      });
    }
    const result = openExternalUrlOnHost(req.body?.url);
    res.json(result);
  });

  // Administrator Client Connection Identity (IP & Device Info)
  app.all('/api/auth/client-info', async (req, res) => {
    try {
      const result = await getClientConnectionInfo(req);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err?.message || 'Ошибка определения параметров подключения',
      });
    }
  });

  // Server-Side Administrator Authentication & Session Verification (Zero Client Credential Storage)
  app.post('/api/auth/login', async (req, res) => {
    try {
      const result = await authenticateAdminOnServer(req.body || {}, req);
      const status = result?.statusCode || (result?.success ? 200 : 401);
      res.status(status).json(result);
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err?.message || 'Ошибка авторизации на сервере',
      });
    }
  });

  app.post('/api/auth/verify-session', async (req, res) => {
    try {
      const result = await verifyAdminSessionOnServer(req.body || {}, req);
      const status = result?.statusCode || (result?.success ? 200 : 401);
      res.status(status).json(result);
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err?.message || 'Ошибка проверки сессии на сервере',
      });
    }
  });

  app.post('/api/auth/first-login', async (req, res) => {
    try {
      const result = await completeFirstLoginOnServer(req.body || {}, req);
      const status = result?.statusCode || (result?.success ? 200 : 400);
      res.status(status).json(result);
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err?.message || 'Ошибка смены первичных учётных данных на сервере',
      });
    }
  });

  app.post('/api/auth/logout', async (req, res) => {
    try {
      const result = await logoutAdminOnServer(req.body || {}, req);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({
        success: false,
        error: err?.message || 'Ошибка выхода на сервере',
      });
    }
  });

  // Setup Wizard routes (/api/setup/* — protected by requireSetupMode)
  app.use('/api/setup', createSetupRouter());

  // Dynamic Server Banner SVG & HTML Widget routes for external embed / integration
  app.get(['/api/banner/:serverId', '/api/widget/:serverId'], async (req, res) => {
    try {
      await handleApiRequest(req, res);
    } catch (err: any) {
      res.status(500).send(err?.message || 'Banner generation error');
    }
  });

  // Direct Client <-> Server architecture: no P2P cascade mesh routes

  // =========================================================================
  // HIGH-ACCURACY GEO-IP RESOLUTION & SERVER-SIDE BOUNDED LRU CACHE
  // =========================================================================
  const { BoundedLruMap } = requireCjs(path.join(appRootDir, 'electron', 'modules', 'realtimeSyncState.cjs'));
  const serverGeoIpCache: {
    get: (k: string) => { countryCode: string; countryName?: string; city?: string; region?: string; isp?: string } | undefined;
    set: (k: string, v: { countryCode: string; countryName?: string; city?: string; region?: string; isp?: string }) => any;
  } = new BoundedLruMap(5000);

  async function resolveSingleIpGeo(
    cleanIp: string
  ): Promise<{ countryCode: string; countryName?: string; city?: string; region?: string; isp?: string } | null> {
    if (!cleanIp || cleanIp === '0.0.0.0') return null;

    if (cleanIp === '127.0.0.1' || cleanIp === 'localhost' || cleanIp === '::1') {
      return { countryCode: 'LOCAL', countryName: 'Локальный сервер', city: 'Локальный узел' };
    }
    const parts = cleanIp.split('.').map(Number);
    if (
      parts.length === 4 &&
      (parts[0] === 10 ||
        (parts[0] === 192 && parts[1] === 168) ||
        (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
        (parts[0] === 169 && parts[1] === 254))
    ) {
      return { countryCode: 'LAN', countryName: 'Локальная сеть (LAN)', city: 'Внутренняя сеть' };
    }

    const cached = serverGeoIpCache.get(cleanIp);
    if (cached && cached.city) {
      return cached;
    }

    let resolvedCode = cached?.countryCode || '';
    let resolvedName = cached?.countryName || '';
    let resolvedCity = cached?.city || '';
    let resolvedRegion = cached?.region || '';
    let resolvedIsp = cached?.isp || '';

    // Provider 1: ip-api.com with Russian localization (returns city, regionName, country, isp)
    try {
      const ctrl = new AbortController();
      const tid = setTimeout(() => ctrl.abort(), 2200);
      const resp = await fetch(
        `http://ip-api.com/json/${encodeURIComponent(cleanIp)}?lang=ru&fields=status,countryCode,country,regionName,city,isp,org`,
        { signal: ctrl.signal }
      );
      clearTimeout(tid);
      if (resp.ok) {
        const data = (await resp.json()) as any;
        if (data && data.status === 'success' && typeof data.countryCode === 'string') {
          resolvedCode = data.countryCode.toUpperCase();
          resolvedName = data.country || '';
          resolvedCity = data.city || '';
          resolvedRegion = data.regionName || '';
          resolvedIsp = data.isp || data.org || '';
        }
      }
    } catch {}

    // Provider 2: ipwho.is with Russian localization (fallback if city or countryCode still missing)
    if (!resolvedCode || !resolvedCity) {
      try {
        const ctrl = new AbortController();
        const tid = setTimeout(() => ctrl.abort(), 2200);
        const resp = await fetch(`https://ipwho.is/${encodeURIComponent(cleanIp)}?lang=ru`, {
          signal: ctrl.signal,
        });
        clearTimeout(tid);
        if (resp.ok) {
          const data = (await resp.json()) as any;
          if (data && data.success !== false && typeof data.country_code === 'string') {
            resolvedCode = data.country_code.toUpperCase();
            resolvedName = data.country || resolvedName;
            resolvedCity = data.city || resolvedCity;
            resolvedRegion = data.region || resolvedRegion;
            resolvedIsp = (data.connection && (data.connection.isp || data.connection.org)) || resolvedIsp;
          }
        }
      } catch {}
    }

    // Provider 3: api.country.is (fast country-code fallback)
    if (!resolvedCode) {
      try {
        const ctrl = new AbortController();
        const tid = setTimeout(() => ctrl.abort(), 1800);
        const resp = await fetch(`https://api.country.is/${encodeURIComponent(cleanIp)}`, {
          signal: ctrl.signal,
        });
        clearTimeout(tid);
        if (resp.ok) {
          const data = (await resp.json()) as any;
          if (data && typeof data.country === 'string' && data.country.length === 2) {
            resolvedCode = data.country.toUpperCase();
          }
        }
      } catch {}
    }

    if (resolvedCode) {
      const resObj = {
        countryCode: resolvedCode,
        countryName: resolvedName,
        city: resolvedCity,
        region: resolvedRegion,
        isp: resolvedIsp,
      };
      serverGeoIpCache.set(cleanIp, resObj);
      return resObj;
    }

    return null;
  }

  app.get('/api/geoip', async (req, res) => {
    try {
      const authCheck = await verifyAdminPermission(req, {}, null);
      if (!authCheck.authorized) {
        return res.status(authCheck.statusCode || 401).json({
          success: false,
          error: authCheck.error || 'Требуется авторизация администратора',
        });
      }
      const rawIp = String(req.query.ip || '').trim();
      const cleanIp = rawIp.replace(/^::ffff:/i, '').split(':')[0].trim();
      const result = await resolveSingleIpGeo(cleanIp);
      if (result) {
        res.json({ success: true, ip: cleanIp, ...result });
      } else {
        res.status(404).json({ success: false, error: 'Could not resolve country for IP', ip: cleanIp });
      }
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || 'GeoIP lookup error' });
    }
  });

  app.post('/api/geoip/batch', async (req, res) => {
    try {
      const authCheck = await verifyAdminPermission(req, req.body || {}, null);
      if (!authCheck.authorized) {
        return res.status(authCheck.statusCode || 401).json({
          success: false,
          error: authCheck.error || 'Требуется авторизация администратора',
        });
      }
      const { ips = [] } = req.body || {};
      const results: Record<string, { countryCode: string; countryName?: string; city?: string }> = {};
      const uniqueIps = Array.from(
        new Set(
          (Array.isArray(ips) ? ips : [])
            .map((ip: any) => String(ip || '').replace(/^::ffff:/i, '').split(':')[0].trim())
            .filter((ip: string) => Boolean(ip) && ip !== '0.0.0.0')
        )
      ).slice(0, 100);

      // Process in small parallel chunks of 10
      const CHUNK_SIZE = 10;
      for (let i = 0; i < uniqueIps.length; i += CHUNK_SIZE) {
        const chunk = uniqueIps.slice(i, i + CHUNK_SIZE);
        const resolvedList = await Promise.all(chunk.map(ip => resolveSingleIpGeo(ip)));
        chunk.forEach((ip, idx) => {
          if (resolvedList[idx]) {
            results[ip] = resolvedList[idx]!;
          }
        });
      }

      res.json({ success: true, results });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || 'GeoIP batch error' });
    }
  });
  // Node Token Registration Route (/api/nodes/create-token)
  app.use(
    '/api/nodes',
    createNodeTokenRouter({
      getCloudState: () =>
        typeof getCloudFailoverStateSnapshot === 'function'
          ? getCloudFailoverStateSnapshot()
          : {},
    })
  );

  // Distributed Node Orchestrator Routes (/api/servers/:id/start, /stop, /validate-paths, /mods/update, /api/nodes, /api/servers/:id/node-config, etc.)
  app.use(
    createNodeOrchestratorRouter({
      orchestrator: nodeOrchestrator,
      settingsService: nodeSettingsService,
      steamUpdateChecker,
      automationScheduler,
      db: sharedMysqlExecutor,
      getServerById: async (serverId: string) => {
        const servers = await getAuthoritativeServersList({ refreshFromSql: true });
        if (!Array.isArray(servers)) return null;
        const found = servers.find((s: any) => String(s.id) === serverId);
        if (!found) return null;
        return {
          id: String(found.id),
          name: found.name,
          ip: found.ip,
          port: found.port,
          rcon_port: found.rconPort ?? found.rcon_port,
          rcon_password: found.rconPassword ?? found.rcon_password,
          node_id: found.nodeId ?? found.node_id ?? null,
          install_path: found.installPath ?? found.install_path ?? null,
          mods_path: found.modsPath ?? found.mods_path ?? null,
          game_type: found.gameType ?? found.game_type ?? 'arma3',
          is_auto_start:
            found.isAutoStart ?? found.is_auto_start ?? true,
          config: found.nodeConfig ?? found.config ?? null,
        };
      },
      getAllServers: async () => {
        const servers = await getAuthoritativeServersList({ refreshFromSql: false });
        if (!Array.isArray(servers)) return [];
        return servers.map((found: any) => ({
          id: String(found.id),
          name: found.name,
          ip: found.ip,
          port: found.port,
          rcon_port: found.rconPort ?? found.rcon_port,
          rcon_password: found.rconPassword ?? found.rcon_password,
          node_id: found.nodeId ?? found.node_id ?? null,
          install_path: found.installPath ?? found.install_path ?? null,
          mods_path: found.modsPath ?? found.mods_path ?? null,
          game_type: found.gameType ?? found.game_type ?? 'arma3',
          is_auto_start:
            found.isAutoStart ?? found.is_auto_start ?? true,
          config: found.nodeConfig ?? found.config ?? null,
        }));
      },
      saveServerNodeConfig: async (serverId: string, patch: any) => {
        const servers = await getAuthoritativeServersList({ refreshFromSql: false });
        const found = Array.isArray(servers)
          ? servers.find((s: any) => String(s.id) === serverId)
          : null;
        if (!found) {
          return manageServerOnServer('add', {
            ...patch,
            id: serverId,
            ip: patch?.ip || '127.0.0.1',
            allowNew: true,
            isExplicitAdminSave: true,
            skipRconProbe: true,
          });
        }
        return manageServerOnServer('update', {
          ...found,
          ...patch,
          id: serverId,
          isExplicitAdminSave: true,
          skipRconProbe: patch?.skipRconProbe !== undefined ? patch.skipRconProbe : true,
        });
      },
    })
  );

  // Integrated Server-Side Moderation Engine Routes (/api/server-moderation/* & /api/bec/*)
  app.use(
    createServerModerationRouter({
      serverModerationEngine,
      orchestrator: nodeOrchestrator,
      getServers: async () => {
        const list = await getAuthoritativeServersList({ refreshFromSql: false });
        return Array.isArray(list) ? list : [];
      },
      getCloudState: () =>
        typeof getCloudFailoverStateSnapshot === 'function'
          ? getCloudFailoverStateSnapshot()
          : {},
    })
  );

  // Routes to electron/rconEngine.cjs handleApiRequest (/api/health, /api/server/upnp/*, /api/server/config, /api/cloud-backup/*, etc.)
  // and guarantees non-HTML JSON 404/500 responses so clients never fail with unexpected '<' character.
  app.all('/api/*', async (req, res) => {
    try {
      await handleApiRequest(req, res);
      if (!res.headersSent) {
        res.status(404).json({
          success: false,
          error: `API endpoint '${req.path}' not found`,
          path: req.path,
        });
      }
    } catch (err: any) {
      if (!res.headersSent) {
        res.status(500).json({
          success: false,
          error: err?.message || 'Internal API Error',
          path: req.path,
        });
      }
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    process.env.DISABLE_HMR = 'true';

    // Serve a clean no-op ES module for /@vite/client so the browser never attempts a WebSocket connection on port 24678
    app.get('/@vite/client', (_req, res) => {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(`
export function createHotContext() {
  return {
    accept() {},
    acceptExports() {},
    dispose() {},
    prune() {},
    invalidate() {},
     decline() {},
    on() {},
    off() {},
    send() {},
    data: {}
  };
}
export function updateStyle(id, content) {
  if (typeof document === 'undefined') return;
  let style = document.querySelector(\`style[data-vite-dev-id="\${id}"]\`);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute('type', 'text/css');
    style.setAttribute('data-vite-dev-id', id);
    document.head.appendChild(style);
  }
  style.textContent = content;
}
export function removeStyle(id) {
  if (typeof document === 'undefined') return;
  const style = document.querySelector(\`style[data-vite-dev-id="\${id}"]\`);
  if (style) style.remove();
}
export function injectQuery(url) {
  return url;
}
`);
    });

    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        watch: null,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(appRootDir, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`[Arma Commander Server] Listening on http://0.0.0.0:${PORT}`);
    if (typeof setServerListeningPort === 'function') {
      setServerListeningPort(PORT);
    }
    if (typeof performServerUpnpMapping === 'function') {
      performServerUpnpMapping({ port: PORT, silent: true }).catch(() => {});
    }
  });

  if (typeof attachServerWebSocket === 'function') {
    attachServerWebSocket(httpServer);
  }
}

startServer();
